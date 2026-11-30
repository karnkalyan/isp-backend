// src/middleware/authenticate.js
const jwt = require('jsonwebtoken');

if (!process.env.ACCESS_SECRET) {
  throw new Error('ACCESS_SECRET is not defined');
}

const ACCESS_SECRET = process.env.ACCESS_SECRET;

module.exports = (prisma) => {
  return async (req, res, next) => {
    req.prisma = prisma;

    // 1) Get token (cookie > header)
    let token = req.cookies?.access_token;

    if (!token && req.headers.authorization?.startsWith('Bearer ')) {
      token = req.headers.authorization.slice(7).trim();
    }

    if (!token) {
      return res.status(401).json({ error: 'Unauthorized: No token provided' });
    }

    // 2) Verify token
    let payload;
    try {
      payload = jwt.verify(token, ACCESS_SECRET);
    } catch (err) {
      console.error('JWT verification failed:', err.message);
      return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
    }

    // 3) Load user + role + permissions (MINIMAL & CORRECT)
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        email: true,
        ispId: true,
        branchId: true,
        isDeleted: true,
        yeastarExt: true,
        customerId: true,
        branch: {
          select: { id: true, parentId: true }
        },
        userBranches: {
          select: { branchId: true }
        },
        role: {
          select: {
            name: true,
            isActive: true,
            permissions: {
              select: { name: true }
            }
          }
        }
      }
    });

    if (!user || user.isDeleted) {
      return res.status(401).json({ error: 'Unauthorized: User not found or deleted' });
    }

    if (user.role && user.role.isActive === false) {
      return res.status(403).json({ error: 'Unauthorized: Your role is currently deactivated' });
    }

    // 4) Branch Validation & Isolation
    const headerBranchId = req.headers['x-selected-branch-id'] || req.headers['x-branch-id'];
    const parsedHeaderBranchId = headerBranchId && String(headerBranchId).toLowerCase() !== 'all' ? parseInt(headerBranchId) : null;
    let selectedBranchId = !isNaN(parsedHeaderBranchId) && parsedHeaderBranchId ? parsedHeaderBranchId : user.branchId;

    // Only global roles bypass branch restrictions; non-global roles (e.g. Branch Support) are always branch-scoped
    const roleName = user.role?.name?.toLowerCase() || '';
    const isGlobal = roleName === 'administrator' || roleName === 'admin' || roleName === 'isp_admin' || roleName === 'global manager' || roleName.startsWith('global ');
    const isAllAccess = isGlobal;
    let hasAccess = isAllAccess || 
                     user.branchId === selectedBranchId || 
                     user.userBranches.some(ub => ub.branchId === selectedBranchId);

    // Fast bottom-up parent check for sub-branches
    if (selectedBranchId && !hasAccess) {
      const assignedIds = new Set();
      if (user.branchId) assignedIds.add(user.branchId);
      user.userBranches.forEach(ub => assignedIds.add(ub.branchId));

      let currentBranchId = selectedBranchId;
      while (currentBranchId && !hasAccess) {
        if (assignedIds.has(currentBranchId)) {
          hasAccess = true;
          break;
        }
        const b = await prisma.branch.findUnique({ where: { id: currentBranchId }, select: { parentId: true } });
        currentBranchId = b ? b.parentId : null;
      }
    }

    // Check if an Admin impersonation session is active
    let isImpersonatingAdmin = false;
    const impersonatorCookie = req.cookies?.impersonator_token;
    if (impersonatorCookie) {
      try {
        const impDecoded = jwt.verify(impersonatorCookie, ACCESS_SECRET);
        if (impDecoded?.adminId) isImpersonatingAdmin = true;
      } catch (_) {}
    }

    const isAuthControlRoute = /^\/api\/auth\/(me|switch-user|switch-branch|logout)/i.test(req.originalUrl || req.url || '');

    if (selectedBranchId && !hasAccess) {
      // If switching/reverting auth or impersonating with a stale header branch from the previous user,
      // fall back to the target user's primary branch instead of blocking with 403.
      if (isAuthControlRoute || (isImpersonatingAdmin && parsedHeaderBranchId)) {
        selectedBranchId = user.branchId || null;
      } else {
        console.error(`[Auth] Access Denied (${req.method} ${req.originalUrl}): User ${user.email} (Role: ${user.role?.name}, Primary: ${user.branchId}) tried to access branch ${selectedBranchId}. userBranches:`, user.userBranches);
        return res.status(403).json({
          error: 'Access denied: You do not have permission for this branch',
          branchId: selectedBranchId,
          primaryBranchId: user.branchId
        });
      }
    }

    // 5) Attach normalized auth context
    req.user = {
      id: user.id,
      email: user.email,
      role: user.role?.name ?? null,
      permissions: user.role?.permissions.map(p => p.name) ?? [],
      ispId: user.ispId,
      branchId: user.branchId, // User's primary branch
      userBranches: user.userBranches || [],
      selectedBranchId: selectedBranchId, // Current context branch
      extId: user.yeastarExt,
      customerId: user.customerId
    };

    req.ispId = user.ispId;
    req.selectedBranchId = selectedBranchId;
    req.branchId = isAllAccess ? null : selectedBranchId; // Only global roles see all; branch roles are strictly scoped
    req.extId = user.yeastarExt;

    next();
  };
};
