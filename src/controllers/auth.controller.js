const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const prisma = require('../../prisma/client');
const { OAuth2Client } = require('google-auth-library');
const { sendMail } = require('../utils/mailHelper');
const { renderTemplate, textToHtml } = require('../utils/templateHelper');
const { getRequestBaseUrl } = require('../utils/requestBaseUrl');
const { enqueueJob } = require('../utils/backgroundQueue');
const { serializeAuthUser } = require('../utils/permissionHelper');
const createRateLimit = require('../middlewares/rateLimit');

const loginAttemptBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of loginAttemptBuckets.entries()) {
    if (b.resetAt <= now) loginAttemptBuckets.delete(k);
  }
}, 60000).unref?.();

function checkLoginRateLimit(key, maxAttempts = 5, windowMs = 60000) {
  const now = Date.now();
  const cur = loginAttemptBuckets.get(key);
  if (!cur || cur.resetAt <= now) {
    loginAttemptBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  cur.count += 1;
  return cur.count <= maxAttempts;
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const oct = Number(p);
    if (oct < 0 || oct > 255) return null;
    num = (num << 8) + oct;
  }
  return num >>> 0;
}

function isIpInCidrOrEntry(clientIp, entry) {
  const ip = String(clientIp || '').trim().replace(/^::ffff:/i, '');
  const rule = String(entry || '').trim().replace(/^::ffff:/i, '');
  if (!ip || !rule) return false;
  if (ip === rule) return true;

  // Wildcard prefix e.g. 10.10.100.*
  if (rule.includes('*')) {
    const escaped = rule.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(ip);
  }

  // CIDR e.g. 10.10.100.0/24
  if (rule.includes('/')) {
    const [netIp, prefixStr] = rule.split('/');
    const prefix = parseInt(prefixStr, 10);
    const ipInt = ipv4ToInt(ip);
    const netInt = ipv4ToInt(netIp);
    if (ipInt !== null && netInt !== null && !isNaN(prefix) && prefix >= 0 && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      return (ipInt & mask) === (netInt & mask);
    }
  }
  return false;
}

function isIpAllowedByWhitelist(clientIp, whitelistRaw) {
  const entries = String(whitelistRaw || '')
    .split(/[\s,;]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return false;
  return entries.some(entry => isIpInCidrOrEntry(clientIp, entry));
}

async function enforceLoginSecurityPolicies(req, res, user, identifier) {
  const clientIp = createRateLimit.getClientIp(req);
  const ispId = user?.ispId;

  const settingsRows = ispId
    ? await prisma.iSPSettings.findMany({
        where: {
          ispId: Number(ispId),
          key: { in: ['maxLoginAttempts', 'loginIpWhitelistEnabled', 'loginIpWhitelist'] }
        }
      }).catch(() => [])
    : [];
  const settingsMap = Object.fromEntries(settingsRows.map(r => [r.key, r.value]));

  // 1. Per-account + per-IP 1-minute rate limit
  const maxPerMin = Math.max(1, parseInt(settingsMap.maxLoginAttempts, 10) || 5);
  const acctKey = `acct:${ispId || 0}:${String(identifier || user?.email || '').trim().toLowerCase()}`;
  if (!checkLoginRateLimit(acctKey, maxPerMin, 60000)) {
    res.status(429).json({
      error: `Too many login attempts (${maxPerMin}/min limit). Please wait 1 minute and try again.`
    });
    return false;
  }

  // 2. IP / Network Whitelist (disabled by default -> allow all; when enabled -> allow whitelisted IPs/CIDRs only)
  const whitelistEnabled = String(settingsMap.loginIpWhitelistEnabled || 'false').toLowerCase() === 'true';
  if (whitelistEnabled) {
    if (!isIpAllowedByWhitelist(clientIp, settingsMap.loginIpWhitelist)) {
      console.warn(`[AUTH SECURITY] Blocked login from non-whitelisted IP ${clientIp} for ${user?.email}`);
      res.status(403).json({
        error: `Access denied: Your IP (${clientIp || 'unknown'}) is not in the allowed login IP/Network whitelist.`
      });
      return false;
    }
  }

  return true;
}

// --- CONFIGURATION ---
const ACCESS_SECRET = process.env.ACCESS_SECRET || 'IspMainAdminPanel123@!23';
const REFRESH_SECRET = process.env.REFRESH_SECRET || 'ispMainAdminPanelRefresh123';
const ACCESS_EXPIRES = '55m';
const REFRESH_EXPIRES = '30d';

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// --- JWT HELPER FUNCTIONS ---
function signAccessToken(userId, ispId) {
  return jwt.sign({ userId, ispId }, ACCESS_SECRET, { expiresIn: ACCESS_EXPIRES });
}

function signRefreshToken(userId) {
  return jwt.sign({ userId }, REFRESH_SECRET, { expiresIn: REFRESH_EXPIRES });
}

function generateTemporaryPassword() {
  return crypto.randomBytes(9).toString('base64url');
}

// --- REUSABLE LOGIN HELPER ---
async function issueTokensAndSetCookies(req, res, user, rememberMe = true) {
  // Update last login
  await prisma.user.update({
    where: { id: user.id },
    data: { lastLogin: new Date() }
  });

  const ispId = user.ispId;
  if (!ispId) return res.status(500).json({ error: 'User not associated with an ISP.' });

  const accessToken = signAccessToken(user.id, ispId);
  const refreshToken = signRefreshToken(user.id);

  const commonOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax',
    path: '/',
  };

  // Set access token
  res.cookie('access_token', accessToken, {
    ...commonOptions,
    maxAge: 1000 * 60 * 15 // 15 minutes
  });

  // Set refresh token
  const refreshTokenOptions = { ...commonOptions };
  if (rememberMe) {
    refreshTokenOptions.maxAge = 1000 * 60 * 60 * 24 * 30; // 30 days
  }
  res.cookie('refresh_token', refreshToken, refreshTokenOptions);

  const safeUser = serializeAuthUser(user);
  res.json({
    message: 'Logged in successfully',
    accessToken,
    user: { ...safeUser, ispId }
  });
}

// --- CONTROLLER FUNCTIONS ---

const LOGIN_USER_INCLUDE = {
  role: { include: { permissions: true } },
  userPermissions: { include: { permission: true } },
  userBranches: { include: { branch: true } },
  branch: true
};

function getPhoneLoginCandidates(identifier) {
  const digits = String(identifier || '').replace(/\D/g, '');
  if (digits.length < 7) return [];

  const localNumber = digits.length > 10 ? digits.slice(-10) : digits;
  return [...new Set([
    String(identifier).trim(),
    digits,
    localNumber,
    `977${localNumber}`,
    `+977${localNumber}`
  ])];
}

async function findUserByLoginIdentifier(identifier) {
  const normalized = String(identifier || '').trim().toLowerCase();
  if (!normalized) return null;

  const directEmails = [normalized];
  if (!normalized.includes('@')) directEmails.push(`${normalized.replace(/\s+/g, '')}@customer.local`);

  const directUser = await prisma.user.findFirst({
    where: { email: { in: [...new Set(directEmails)] }, isDeleted: false },
    include: LOGIN_USER_INCLUDE
  });
  if (directUser) return directUser;

  const phoneCandidates = getPhoneLoginCandidates(normalized);
  const customerAliases = [
    { connectionUsers: { some: { username: normalized, isDeleted: false } } }
  ];
  if (phoneCandidates.length) {
    customerAliases.push({ lead: { phoneNumber: { in: phoneCandidates } } });
    customerAliases.push({ lead: { secondaryContactNumber: { in: phoneCandidates } } });
  }

  const customers = await prisma.customer.findMany({
    where: { isDeleted: false, OR: customerAliases },
    select: { id: true }
  });
  if (!customers.length) return null;

  // Refuse ambiguous aliases (for example, a phone shared by multiple customers).
  const portalUsers = await prisma.user.findMany({
    where: {
      customerId: { in: customers.map(customer => customer.id) },
      isDeleted: false
    },
    include: LOGIN_USER_INCLUDE,
    take: 2
  });
  return portalUsers.length === 1 ? portalUsers[0] : null;
}

// Email, portal username, Radius username, or customer phone login.
async function login(req, res) {
  const { email, password, rememberMe } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Login identifier and password are required.' });

  const user = await findUserByLoginIdentifier(email);
  if (!user) return res.status(401).json({ error: 'Invalid credentials.' });

  const securityAllowed = await enforceLoginSecurityPolicies(req, res, user, email);
  if (!securityAllowed) return;

  const userStatus = String(user.status || '').toLowerCase();
  if (userStatus === 'inactive' || userStatus === 'disabled') {
    return res.status(403).json({ error: 'Your account is inactive or disabled. Please contact your administrator.' });
  }
  if (user.role && user.role.isActive === false) {
    return res.status(403).json({ error: 'Your role is currently deactivated. Please contact your administrator.' });
  }

  // Alias logins never use the ConnectionUser/Radius password.
  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials.' });

  return issueTokensAndSetCookies(req, res, user, rememberMe);
}

// Google OAuth login
async function googleLogin(req, res) {
  const { credential } = req.body;
  if (!credential) return res.status(400).json({ error: 'No Google credential provided.' });

  try {
    const ticket = await client.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();

    if (!payload || !payload.email) {
      return res.status(401).json({ error: 'Invalid Google token payload.' });
    }

    const email = payload.email;
    let user = await prisma.user.findUnique({ where: { email } });

    // SECURITY: Only allow existing users
    if (!user || user.isDeleted) {
      return res.status(403).json({ error: 'No account is associated with this Google email.' });
    }

    const securityAllowed = await enforceLoginSecurityPolicies(req, res, user, email);
    if (!securityAllowed) return;

    // Optional: Update user's name if changed
    if (payload.name && user.name !== payload.name) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { name: payload.name }
      });
    }

    // Default rememberMe to true for social logins
    return issueTokensAndSetCookies(req, res, user, true);

  } catch (error) {
    console.error('Google login verification error:', error);
    return res.status(401).json({ error: 'Invalid or expired Google credential.' });
  }
}

// Send a one-time reset link without revealing whether the account exists.
async function forgotPassword(req, res) {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  try {
    const user = await prisma.user.findUnique({
      where: { email },
      include: { isp: true }
    });

    // Do not reveal whether an email exists in the system.
    const successResponse = { message: 'If the email is registered, a password reset link has been sent.' };

    if (!user || user.isDeleted || !user.ispId) {
      return res.json(successResponse);
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const resetExpiresAt = new Date(Date.now() + 30 * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordResetTokenHash: resetTokenHash, passwordResetExpiresAt: resetExpiresAt }
    });

    const resetUrl = `${getRequestBaseUrl(req)}/reset-password?token=${encodeURIComponent(resetToken)}`;
    enqueueJob(`password reset email for user ${user.id}`, async () => {
      const rendered = await renderTemplate(user.ispId, 'EMAIL', 'password_reset', {
        userName: user.name || user.email,
        username: user.email,
        resetUrl,
        expiresIn: '30 minutes'
      }, {
        subject: `Reset your ${user.isp?.companyName || 'ISP'} password`,
        body: `Reset your password using this one-time link (valid for 30 minutes):\n${resetUrl}`
      }, prisma);
      await sendMail(user.ispId, {
        to: user.email,
        subject: rendered.subject,
        html: textToHtml(rendered.body)
      }, { ignoreNotificationSetting: true });
    });

    return res.json(successResponse);
  } catch (error) {
    console.error('Forgot password error:', error);
    return res.status(500).json({ error: 'Failed to process password reset request.' });
  }
}

async function resetPassword(req, res) {
  const { token, password } = req.body;
  if (!token || !password || String(password).length < 8) {
    return res.status(400).json({ error: 'A valid token and password of at least 8 characters are required.' });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
    const user = await prisma.user.findFirst({
      where: {
        passwordResetTokenHash: tokenHash,
        passwordResetExpiresAt: { gt: new Date() },
        isDeleted: false
      },
      select: { id: true }
    });
    if (!user) return res.status(400).json({ error: 'This reset link is invalid or has expired.' });

    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await bcrypt.hash(String(password), 10),
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null
      }
    });
    return res.json({ message: 'Password reset successfully. You can now sign in.' });
  } catch (error) {
    console.error('Reset password error:', error);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
}

// Refresh access token
async function refresh(req, res) {
  const token = req.cookies['refresh_token'];
  if (!token) return res.status(401).json({ error: 'No refresh token provided.' });

  let payload;
  try { payload = jwt.verify(token, REFRESH_SECRET); }
  catch { return res.status(401).json({ error: 'Invalid refresh token.' }); }

  const user = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!user || user.isDeleted) return res.status(401).json({ error: 'User not found.' });

  const newAccessToken = signAccessToken(user.id, user.ispId);

  res.cookie('access_token', newAccessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax',
    path: '/',
    maxAge: 1000 * 60 * 15
  });

  res.json({ accessToken: newAccessToken });
}

// Get current authenticated user profile
async function me(req, res) {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const userId = req.user.id;
    const { ensureUiPermissionsOnce } = require('./roles.controller');
    await ensureUiPermissionsOnce(prisma);

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: {
          include: {
            permissions: true
          }
        },
        userPermissions: {
          include: {
            permission: true
          }
        },
        userBranches: {
          include: {
            branch: true
          }
        },
        branch: true,
        isp: true,
        department: {
          select: { id: true, name: true }
        }
      }
    });

    if (!user || user.isDeleted) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const safeUser = serializeAuthUser(user);
    res.json({
      user: safeUser,
      impersonating: Boolean(req.cookies?.impersonator_token),
      defaultReadPermissions: Boolean(req.defaultReadPermissions)
    });
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Failed to fetch user profile.' });
  }
}

// Switch the user's active branch
async function switchBranch(req, res) {
  try {
    const userId = req.user.id;
    const { branchId } = req.body;

    if (!branchId) {
      return res.status(400).json({ error: 'Branch ID is required.' });
    }

    // Verify the user has access to this branch
    const roleName = typeof req.user.role === 'string' ? req.user.role : (req.user.role?.name || '');
    const isAdmin = roleName.toLowerCase() === 'admin' || 
                    roleName.toLowerCase() === 'administrator' || 
                    roleName.toLowerCase() === 'super admin' ||
                    roleName.toLowerCase() === 'isp_admin';
    
    const userWithBranches = await prisma.user.findUnique({
      where: { id: userId },
      include: { userBranches: true }
    });

    if (!isAdmin) {
      let hasAccess = userWithBranches.branchId === Number(branchId) ||
        userWithBranches.userBranches.some(ub => ub.branchId === Number(branchId));

      // If not directly assigned, check if it's a sub-branch of an assigned branch
      if (!hasAccess) {
        const assignedIds = new Set();
        if (userWithBranches.branchId) assignedIds.add(userWithBranches.branchId);
        userWithBranches.userBranches.forEach(ub => assignedIds.add(ub.branchId));
        
        const allBranches = await prisma.branch.findMany({ where: { ispId: userWithBranches.ispId, isDeleted: false } });
        const accessibleIds = new Set(assignedIds);
        
        let addedNew;
        do {
            addedNew = false;
            for (const branch of allBranches) {
                if (branch.parentId && accessibleIds.has(branch.parentId) && !accessibleIds.has(branch.id)) {
                    accessibleIds.add(branch.id);
                    addedNew = true;
                }
            }
        } while (addedNew);
        
        hasAccess = accessibleIds.has(Number(branchId));
      }

      if (!hasAccess) {
        return res.status(403).json({ error: 'You do not have access to this branch.' });
      }
    }

    const oldBranchId = userWithBranches?.branchId;

    // Update user's primary branch and preserve the old one
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { 
        branchId: Number(branchId),
        ...(oldBranchId && oldBranchId !== Number(branchId) && {
          userBranches: {
            connectOrCreate: {
              where: { userId_branchId: { userId, branchId: oldBranchId } },
              create: { branchId: oldBranchId }
            }
          }
        })
      },
      include: {
        role: {
          include: { permissions: true }
        },
        userPermissions: {
          include: { permission: true }
        },
        userBranches: {
          include: { branch: true }
        },
        branch: true
      }
    });

    const safeUser = serializeAuthUser(updated);
    res.json({ message: 'Branch switched successfully', user: safeUser });
  } catch (error) {
    console.error('Error switching branch:', error);
    res.status(500).json({ error: 'Failed to switch branch.' });
  }
}

// Admin User Switch (Impersonate / Revert without login page)
async function switchUser(req, res) {
  try {
    const { targetUserId, revertToAdmin } = req.body || {};
    const commonOptions = {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Lax',
      path: '/',
    };

    const impersonatorCookie = req.cookies?.impersonator_token;
    let impersonatorAdminId = null;
    if (impersonatorCookie) {
      try {
        const decoded = jwt.verify(impersonatorCookie, ACCESS_SECRET);
        impersonatorAdminId = decoded?.adminId || null;
      } catch {
        impersonatorAdminId = null;
      }
    }

    if (revertToAdmin) {
      if (!impersonatorAdminId) {
        return res.status(400).json({ error: 'No active admin impersonation session found' });
      }
      const adminUser = await prisma.user.findFirst({
        where: { id: Number(impersonatorAdminId), isDeleted: false },
        include: LOGIN_USER_INCLUDE
      });
      if (!adminUser) return res.status(404).json({ error: 'Original admin user not found' });
      res.clearCookie('impersonator_token', commonOptions);
      return issueTokensAndSetCookies(req, res, adminUser, true);
    }

    const roleName = String(typeof req.user?.role === 'string' ? req.user.role : req.user?.role?.name || '').toLowerCase();
    const isAdmin = ['admin', 'isp_admin', 'administrator', 'super_admin', 'global admin', 'global_admin'].includes(roleName);
    if (!isAdmin && !impersonatorAdminId) {
      return res.status(403).json({ error: 'Only administrators can switch users' });
    }

    if (!targetUserId) {
      return res.status(400).json({ error: 'targetUserId is required' });
    }

    const targetUser = await prisma.user.findFirst({
      where: {
        id: Number(targetUserId),
        ispId: req.ispId,
        isDeleted: false
      },
      include: LOGIN_USER_INCLUDE
    });
    if (!targetUser) {
      return res.status(404).json({ error: 'Target user not found' });
    }

    const originalAdminId = impersonatorAdminId || req.user.id;
    const impersonatorToken = jwt.sign({ adminId: originalAdminId, ispId: req.ispId }, ACCESS_SECRET, { expiresIn: '12h' });
    res.cookie('impersonator_token', impersonatorToken, {
      ...commonOptions,
      maxAge: 1000 * 60 * 60 * 12
    });

    return issueTokensAndSetCookies(req, res, targetUser, true);
  } catch (error) {
    console.error('Error switching user:', error);
    return res.status(500).json({ error: 'Failed to switch user.' });
  }
}

// Logout user
function logout(req, res) {
  const clearOptions = {
    path: '/',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'Lax'
  };

  res.clearCookie('access_token', clearOptions);
  res.clearCookie('refresh_token', clearOptions);
  res.clearCookie('impersonator_token', clearOptions);

  res.json({ message: 'Logged out successfully' });
}

// Update current user's profile (name, email, profilePicture)
async function updateMyProfile(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { name, email } = req.body || {};
    const updateData = {};
    if (name !== undefined && String(name).trim()) {
      updateData.name = String(name).trim();
    }
    if (email !== undefined && String(email).trim()) {
      const normalizedEmail = String(email).trim().toLowerCase();
      const existing = await prisma.user.findFirst({
        where: { email: normalizedEmail, id: { not: userId } }
      });
      if (existing) {
        return res.status(409).json({ error: 'Email is already in use by another account' });
      }
      updateData.email = normalizedEmail;
    }
    if (req.file) {
      updateData.profilePicture = `/uploads/${req.file.filename}`;
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: updateData,
      include: LOGIN_USER_INCLUDE
    });
    const safeUser = serializeAuthUser(updated);
    return res.json({ success: true, user: safeUser, message: 'Profile updated successfully' });
  } catch (error) {
    console.error('Error updating profile:', error);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
}

// Change current user's password
async function changeMyPassword(req, res) {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const isValid = await bcrypt.compare(String(currentPassword), user.passwordHash);
    if (!isValid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const hashed = await bcrypt.hash(String(newPassword), 10);
    await prisma.user.update({
      where: { id: userId },
      data: { passwordHash: hashed }
    });

    return res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Error changing password:', error);
    return res.status(500).json({ error: 'Failed to change password' });
  }
}

module.exports = {
  login,
  googleLogin,
  forgotPassword,
  resetPassword,
  refresh,
  logout,
  me,
  switchBranch,
  switchUser,
  updateMyProfile,
  changeMyPassword,
};
