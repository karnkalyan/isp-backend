const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { logAudit } = require('../utils/auditLogger');
const {
  PAYMENT_GATEWAY_JWT_SECRET,
  getClientIp,
  isIpAllowed
} = require('../middlewares/paymentGatewayAuth');
const {
  paymentInquiry,
  processPayment,
  checkStatus,
  getCustomerContext
} = require('./externalPayment.controller');
const { getRequestBaseUrl } = require('../utils/requestBaseUrl');

function decodeMaybeBase64(val) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded && Buffer.from(decoded, 'utf8').toString('base64') === trimmed) {
      return decoded;
    }
  } catch (_) {}
  return trimmed;
}

function generateRequestId(prefix = 'PG') {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `${prefix}-${datePart}-${rand}`;
}

async function issueGatewayTokens(prisma, credential) {
  const accessTokenExpiry = 86400; // 24 hours
  const refreshTokenExpiry = 604800; // 7 days

  const payloadBase = {
    credentialId: Number(credential.id),
    ispId: Number(credential.ispId),
    username: credential.username,
    gatewayName: credential.gatewayName,
    paymentMode: credential.paymentMode || 'EXTERNAL',
    service: 'PAYMENT_GATEWAY',
    iat: Math.floor(Date.now() / 1000)
  };

  const accessToken = jwt.sign({ ...payloadBase, type: 'access' }, PAYMENT_GATEWAY_JWT_SECRET, {
    expiresIn: accessTokenExpiry
  });
  const refreshToken = jwt.sign({ ...payloadBase, type: 'refresh' }, PAYMENT_GATEWAY_JWT_SECRET, {
    expiresIn: refreshTokenExpiry
  });

  const accessExp = new Date(Date.now() + accessTokenExpiry * 1000);
  const refreshExp = new Date(Date.now() + refreshTokenExpiry * 1000);

  await prisma.$executeRawUnsafe(
    'INSERT INTO `payment_gateway_tokens` (credentialId, ispId, token, type, expiresAt, isRevoked, createdAt) VALUES (?, ?, ?, \'access\', ?, 0, NOW(3))',
    Number(credential.id),
    Number(credential.ispId),
    accessToken,
    accessExp
  );
  await prisma.$executeRawUnsafe(
    'INSERT INTO `payment_gateway_tokens` (credentialId, ispId, token, type, expiresAt, isRevoked, createdAt) VALUES (?, ?, ?, \'refresh\', ?, 0, NOW(3))',
    Number(credential.id),
    Number(credential.ispId),
    refreshToken,
    refreshExp
  );

  await prisma
    .$executeRawUnsafe(
      'UPDATE `payment_gateway_credentials` SET lastUsedAt = NOW(3) WHERE id = ?',
      Number(credential.id)
    )
    .catch(() => {});

  return {
    accessToken,
    refreshToken,
    expiresIn: accessTokenExpiry,
    refreshExpiresIn: refreshTokenExpiry
  };
}

// =============================================================================
// 1. PUBLIC GATEWAY API: ACCESS TOKEN (eSewa-style + JSON + Refresh Token)
// =============================================================================
async function getAccessToken(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);

    const body = req.body || {};
    const grantType = String(body.grant_type || 'password').trim().toLowerCase();
    const clientIp = getClientIp(req);

    // Refresh Token Grant
    if (grantType === 'refresh_token') {
      const refreshToken = String(body.refresh_token || '').trim();
      if (!refreshToken) {
        return res.status(400).json({ response_code: 1, error: 'refresh_token is required' });
      }

      let decoded;
      try {
        decoded = jwt.verify(refreshToken, PAYMENT_GATEWAY_JWT_SECRET);
      } catch (err) {
        return res.status(401).json({ response_code: 1, error: 'Invalid or expired refresh_token' });
      }
      if (decoded.service !== 'PAYMENT_GATEWAY' || decoded.type !== 'refresh') {
        return res.status(401).json({ response_code: 1, error: 'Invalid refresh token type' });
      }

      const tokenRows = await prisma.$queryRawUnsafe(
        'SELECT id, credentialId, expiresAt, isRevoked FROM `payment_gateway_tokens` WHERE token = ? AND type = \'refresh\' LIMIT 1',
        refreshToken
      );
      const tokenRow = tokenRows?.[0];
      if (!tokenRow || Boolean(tokenRow.isRevoked) || new Date(tokenRow.expiresAt) < new Date()) {
        return res.status(401).json({ response_code: 1, error: 'Refresh token expired or revoked' });
      }

      const credRows = await prisma.$queryRawUnsafe(
        'SELECT * FROM `payment_gateway_credentials` WHERE id = ? LIMIT 1',
        Number(tokenRow.credentialId)
      );
      const credential = credRows?.[0];
      if (!credential) {
        return res.status(401).json({ response_code: 1, error: 'Credential not found' });
      }
      if (Boolean(credential.isBanned)) {
        return res.status(403).json({
          response_code: 1,
          error: credential.banReason ? `Credential is banned: ${credential.banReason}` : 'Credential is banned'
        });
      }
      if (!Boolean(credential.isActive)) {
        return res.status(401).json({ response_code: 1, error: 'Credential is disabled' });
      }
      if (!isIpAllowed(credential.allowedIps, clientIp)) {
        return res.status(403).json({ response_code: 1, error: `IP ${clientIp} is not allowed` });
      }

      await prisma.$executeRawUnsafe(
        'UPDATE `payment_gateway_tokens` SET isRevoked = 1 WHERE id = ?',
        Number(tokenRow.id)
      );

      const tokens = await issueGatewayTokens(prisma, credential);
      return res.json({
        response_code: 0,
        response_message: 'SUCCESS',
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
        refresh_token_expires_in: tokens.refreshExpiresIn,
        gateway_name: credential.gatewayName,
        payment_mode: credential.paymentMode
      });
    }

    // Password / Client Credentials Grant (also accepts Basic Auth header)
    let rawUsername = body.username || body.client_id || '';
    let rawPassword = body.password || '';
    const rawSecret = body.client_secret || '';

    if ((!rawUsername || !rawPassword) && req.headers.authorization?.startsWith('Basic ')) {
      try {
        const decodedBasic = Buffer.from(req.headers.authorization.substring(6).trim(), 'base64').toString('utf8');
        const idx = decodedBasic.indexOf(':');
        if (idx > 0) {
          rawUsername = rawUsername || decodedBasic.slice(0, idx);
          rawPassword = rawPassword || decodedBasic.slice(idx + 1);
        }
      } catch (_) {}
    }

    const cleanUsername = String(rawUsername || '').trim();
    const rawPasswordStr = String(rawPassword || '').trim();
    if (!cleanUsername || !rawPasswordStr) {
      return res.status(400).json({
        response_code: 1,
        error: 'username and password are required'
      });
    }

    const credRows = await prisma.$queryRawUnsafe(
      'SELECT * FROM `payment_gateway_credentials` WHERE username = ? LIMIT 1',
      cleanUsername
    );
    const credential = credRows?.[0];
    if (!credential) {
      return res.status(401).json({ response_code: 1, error: 'Invalid credentials' });
    }

    if (Boolean(credential.isBanned)) {
      return res.status(403).json({
        response_code: 1,
        response_message: 'CREDENTIAL_BANNED',
        error: credential.banReason ? `Credential is banned: ${credential.banReason}` : 'Credential is banned'
      });
    }

    if (!Boolean(credential.isActive)) {
      return res.status(401).json({
        response_code: 1,
        response_message: 'CREDENTIAL_DISABLED',
        error: 'Credential is disabled'
      });
    }

    if (!isIpAllowed(credential.allowedIps, clientIp)) {
      return res.status(403).json({
        response_code: 1,
        response_message: 'IP_NOT_ALLOWED',
        error: `IP (${clientIp}) is not allowed for this gateway credential`
      });
    }

    // Support both plain password and eSewa-style Base64-encoded password
    const maybeDecodedPassword = decodeMaybeBase64(rawPasswordStr);
    let isPasswordValid = await bcrypt.compare(rawPasswordStr, credential.passwordHash);
    if (!isPasswordValid && maybeDecodedPassword !== rawPasswordStr) {
      isPasswordValid = await bcrypt.compare(maybeDecodedPassword, credential.passwordHash);
    }
    if (!isPasswordValid) {
      return res.status(401).json({ response_code: 1, error: 'Invalid credentials' });
    }

    // If credential has client_secret configured, validate it (plain or Base64)
    if (credential.clientSecretHash) {
      if (!rawSecret) {
        return res.status(401).json({ response_code: 1, error: 'client_secret is required for this credential' });
      }
      const rawSecretStr = String(rawSecret).trim();
      const maybeDecodedSecret = decodeMaybeBase64(rawSecretStr);
      let isSecretValid = await bcrypt.compare(rawSecretStr, credential.clientSecretHash);
      if (!isSecretValid && maybeDecodedSecret !== rawSecretStr) {
        isSecretValid = await bcrypt.compare(maybeDecodedSecret, credential.clientSecretHash);
      }
      if (!isSecretValid) {
        return res.status(401).json({ response_code: 1, error: 'Invalid client_secret' });
      }
    }

    const tokens = await issueGatewayTokens(prisma, credential);

    return res.json({
      response_code: 0,
      response_message: 'SUCCESS',
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      refresh_token_expires_in: tokens.refreshExpiresIn,
      gateway_name: credential.gatewayName,
      payment_mode: credential.paymentMode
    });
  } catch (err) {
    console.error('[paymentGateway.getAccessToken] Error:', err);
    return res.status(500).json({ response_code: 1, error: err.message || 'Failed to generate access token' });
  }
}

// =============================================================================
// 2. PUBLIC GATEWAY API: INQUIRY (Auto-scoped to credential's ISP ID)
// =============================================================================
async function inquiry(req, res) {
  const originalJson = res.json.bind(res);
  res.json = (payload) => {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      payload.gateway_name = req.gatewayCredential?.gatewayName || payload.gateway_name;
      payload.payment_mode = req.gatewayCredential?.paymentMode || payload.payment_mode;
    }
    return originalJson(payload);
  };
  return paymentInquiry(req, res);
}

// =============================================================================
// 3. PUBLIC GATEWAY API: INITIATE (Create validated session before confirm)
// =============================================================================
async function initiatePayment(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);
    const body = req.body || {};

    const lookupValue =
      body.username ||
      body.customer_username ||
      body.customerUsername ||
      body.customer_id ||
      body.customerId ||
      body.request_id ||
      body.phone ||
      body.mobile ||
      body.email ||
      body.subscriber_user;

    if (!lookupValue) {
      return res.status(400).json({
        response_code: 1,
        response_message: 'BAD_REQUEST',
        error: 'Customer identifier (username, customer_id, phone, or email) is required'
      });
    }

    const lookupType = body.lookup_type || body.lookupType || 'all';
    const packageId = body.package_id || body.packageId || null;
    const duration = body.duration || null;
    const requestedAmount = body.amount !== undefined && body.amount !== null && body.amount !== '' ? Number(body.amount) : null;
    const paymentMode = String(body.payment_mode || req.gatewayCredential?.paymentMode || 'EXTERNAL')
      .trim()
      .toUpperCase();

    const ctx = await getCustomerContext(prisma, req.ispId, lookupValue, packageId, duration, lookupType);
    const expectedAmount = Math.round(Number(ctx.totalAmount || 0) * 100) / 100;

    if (requestedAmount !== null && !isNaN(requestedAmount)) {
      if (Math.abs(requestedAmount - expectedAmount) > 0.5) {
        return res.status(400).json({
          response_code: 1,
          response_message: 'AMOUNT_MISMATCH',
          error: `Expected amount is NPR ${expectedAmount}, but received NPR ${requestedAmount}`,
          expected_amount: expectedAmount,
          received_amount: requestedAmount
        });
      }
    }

    const requestId = generateRequestId('PG');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
    const packageName = ctx.pkg?.packagePlanDetails?.planName || ctx.pkg?.packageName || 'Internet Package';
    const packageDuration = ctx.pkg?.packageDuration || duration || '1 Month';
    const metaPayload = JSON.stringify({
      externalReference: body.external_reference || body.reference_code || null,
      lookupValue: String(lookupValue),
      lookupType,
      customerUniqueId: ctx.customer.customerUniqueId || null,
      fullName: ctx.fullName
    });

    await prisma.$executeRawUnsafe(
      `INSERT INTO \`payment_gateway_sessions\`
        (requestId, ispId, credentialId, gatewayName, customerId, customerUsername, packageId, packageName, duration, amount, paymentMode, status, meta, expiresAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INITIATED', ?, ?, NOW(3), NOW(3))`,
      requestId,
      Number(req.ispId),
      Number(req.gatewayCredential.id),
      req.gatewayCredential.gatewayName,
      Number(ctx.customer.id),
      ctx.primaryConnectionUsername || String(lookupValue),
      ctx.pkg?.id ? Number(ctx.pkg.id) : null,
      packageName,
      packageDuration,
      expectedAmount,
      paymentMode,
      metaPayload,
      expiresAt
    );

    return res.status(201).json({
      response_code: 0,
      response_message: 'INITIATED',
      request_id: requestId,
      gateway_name: req.gatewayCredential.gatewayName,
      payment_mode: paymentMode,
      amount: expectedAmount,
      currency: 'NPR',
      expires_at: expiresAt.toISOString(),
      customer: {
        id: ctx.customer.id,
        customer_unique_id: ctx.customer.customerUniqueId,
        name: ctx.fullName,
        username: ctx.primaryConnectionUsername,
        phone: ctx.customer.lead?.phoneNumber || null
      },
      package: {
        package_id: ctx.pkg?.id || null,
        plan_name: packageName,
        duration: packageDuration,
        price: expectedAmount
      },
      items: ctx.aggregatedItems || []
    });
  } catch (err) {
    console.error('[paymentGateway.initiatePayment] Error:', err);
    return res.status(err.statusCode || 400).json({
      response_code: 1,
      response_message: 'INITIATE_FAILED',
      error: err.message || 'Failed to initiate payment'
    });
  }
}

// =============================================================================
// 4. PUBLIC GATEWAY API: CONFIRM / PAYMENT / RECHARGE / RENEW
//    Supports both two-step (using request_id from /initiate) and direct push!
// =============================================================================
async function confirmPayment(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);
    const body = req.body || {};
    const reqId = body.request_id || body.session_id || null;
    const referenceCode =
      body.reference_code ||
      body.transaction_code ||
      body.transaction_id ||
      body.txn_id ||
      generateRequestId('TXN');

    let session = null;
    if (reqId) {
      const rows = await prisma.$queryRawUnsafe(
        'SELECT * FROM `payment_gateway_sessions` WHERE requestId = ? AND ispId = ? LIMIT 1',
        String(reqId).trim(),
        Number(req.ispId)
      );
      session = rows?.[0] || null;
      if (!session) {
        return res.status(404).json({
          response_code: 1,
          response_message: 'SESSION_NOT_FOUND',
          error: `Initiated payment session "${reqId}" not found`
        });
      }

      if (Number(session.credentialId) !== Number(req.gatewayCredential.id)) {
        return res.status(403).json({
          response_code: 1,
          response_message: 'SESSION_CREDENTIAL_MISMATCH',
          error: 'This payment session was initiated by a different gateway credential'
        });
      }

      if (session.status === 'COMPLETED') {
        return res.json({
          response_code: 0,
          response_message: 'ALREADY_COMPLETED',
          status: 'COMPLETED',
          request_id: session.requestId,
          reference_code: session.referenceCode,
          amount: Number(session.amount),
          order_id: session.orderId,
          subscription_id: session.subscriptionId,
          gateway_name: session.gatewayName,
          payment_mode: session.paymentMode,
          completed_at: session.completedAt
        });
      }

      if (new Date(session.expiresAt) < new Date()) {
        await prisma
          .$executeRawUnsafe(
            'UPDATE `payment_gateway_sessions` SET status = \'EXPIRED\', updatedAt = NOW(3) WHERE id = ?',
            Number(session.id)
          )
          .catch(() => {});
        return res.status(400).json({
          response_code: 1,
          response_message: 'SESSION_EXPIRED',
          error: 'Initiated payment session has expired. Please call /initiate again.'
        });
      }

      if (body.amount !== undefined && body.amount !== null && body.amount !== '') {
        const providedAmt = Number(body.amount);
        if (!isNaN(providedAmt) && Math.abs(providedAmt - Number(session.amount)) > 0.5) {
          return res.status(400).json({
            response_code: 1,
            response_message: 'AMOUNT_MISMATCH',
            error: `Initiated amount is NPR ${session.amount}, but received NPR ${providedAmt}`
          });
        }
      }

      // Hydrate req.body for processPayment from the validated session
      req.body = {
        ...body,
        username: body.username || session.customerUsername,
        customer_id: body.customer_id || session.customerId,
        package_id: body.package_id || session.packageId,
        duration: body.duration || session.duration,
        amount: Number(session.amount),
        payment_mode: body.payment_mode || session.paymentMode || req.gatewayCredential.paymentMode,
        transaction_code: String(referenceCode),
        reference_code: String(referenceCode),
        request_id: session.requestId
      };
    } else {
      // Direct push recharge/renew without prior /initiate
      req.body = {
        ...body,
        payment_mode: body.payment_mode || req.gatewayCredential.paymentMode || 'EXTERNAL',
        transaction_code: String(referenceCode),
        reference_code: String(referenceCode)
      };
    }

    // Capture processPayment output so we can update payment_gateway_sessions cleanly
    let capturedStatusCode = 200;
    let capturedPayload = null;
    const proxyRes = {
      status(code) {
        capturedStatusCode = code;
        return this;
      },
      json(data) {
        capturedPayload = data;
        return this;
      },
      send(data) {
        capturedPayload = data;
        return this;
      }
    };

    await processPayment(req, proxyRes);

    const isSuccess =
      capturedStatusCode >= 200 &&
      capturedStatusCode < 300 &&
      (capturedPayload?.response_code === 0 || capturedPayload?.response_code === '0' || capturedPayload?.success === true);

    if (session) {
      if (isSuccess) {
        const orderId = capturedPayload?.order_id || capturedPayload?.data?.orderId || null;
        const subId = capturedPayload?.subscription_id || capturedPayload?.data?.subscriptionId || null;
        await prisma
          .$executeRawUnsafe(
            'UPDATE `payment_gateway_sessions` SET status = \'COMPLETED\', referenceCode = ?, orderId = ?, subscriptionId = ?, completedAt = NOW(3), updatedAt = NOW(3) WHERE id = ?',
            String(referenceCode),
            orderId ? Number(orderId) : null,
            subId ? Number(subId) : null,
            Number(session.id)
          )
          .catch(() => {});
      } else {
        await prisma
          .$executeRawUnsafe(
            'UPDATE `payment_gateway_sessions` SET status = \'FAILED\', referenceCode = ?, updatedAt = NOW(3) WHERE id = ?',
            String(referenceCode),
            Number(session.id)
          )
          .catch(() => {});
      }
    } else if (isSuccess) {
      // Also record direct recharge/renew in payment_gateway_sessions for unified per-credential tracking
      const directReqId = generateRequestId('PGD');
      const custId = capturedPayload?.customer_id || capturedPayload?.customer?.id || 0;
      const custUser = capturedPayload?.username || req.body.username || null;
      const pkgId = capturedPayload?.package_id || req.body.package_id || null;
      const pkgName = capturedPayload?.package_name || capturedPayload?.plan_name || null;
      const amt = Number(capturedPayload?.amount ?? req.body.amount ?? 0);
      const ordId = capturedPayload?.order_id || capturedPayload?.data?.orderId || null;
      await prisma
        .$executeRawUnsafe(
          `INSERT INTO \`payment_gateway_sessions\`
            (requestId, ispId, credentialId, gatewayName, customerId, customerUsername, packageId, packageName, duration, amount, paymentMode, status, referenceCode, orderId, expiresAt, completedAt, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, NOW(3), NOW(3), NOW(3), NOW(3))`,
          directReqId,
          Number(req.ispId),
          Number(req.gatewayCredential.id),
          req.gatewayCredential.gatewayName,
          Number(custId) || 0,
          custUser,
          pkgId ? Number(pkgId) : null,
          pkgName,
          req.body.duration || null,
          isNaN(amt) ? 0 : amt,
          String(req.body.payment_mode || req.gatewayCredential.paymentMode || 'EXTERNAL'),
          String(referenceCode),
          ordId ? Number(ordId) : null
        )
        .catch(() => {});
    }

    if (capturedPayload && typeof capturedPayload === 'object') {
      capturedPayload.gateway_name = req.gatewayCredential.gatewayName;
      capturedPayload.payment_mode = req.body.payment_mode || req.gatewayCredential.paymentMode;
      if (session) capturedPayload.request_id = session.requestId;
      if (!capturedPayload.reference_code) capturedPayload.reference_code = String(referenceCode);
    }

    return res.status(capturedStatusCode).json(capturedPayload || { response_code: 1, error: 'Payment processing failed' });
  } catch (err) {
    console.error('[paymentGateway.confirmPayment] Error:', err);
    return res.status(err.statusCode || 500).json({
      response_code: 1,
      response_message: 'CONFIRM_FAILED',
      error: err.message || 'Payment confirmation failed'
    });
  }
}

// =============================================================================
// 5. PUBLIC GATEWAY API: STATUS / VALIDATE
// =============================================================================
async function validateOrCheckStatus(req, res) {
  const prisma = req.prisma;
  try {
    await ensureFinanceSchemaOnce(prisma);
    const lookup =
      req.params.reference_code ||
      req.body?.request_id ||
      req.body?.reference_code ||
      req.body?.transaction_code ||
      req.body?.transaction_id ||
      req.query?.request_id ||
      req.query?.reference_code;

    if (!lookup) {
      return res.status(400).json({
        response_code: 1,
        error: 'request_id or reference_code is required'
      });
    }

    const cleanLookup = String(lookup).trim();
    const sessionRows = await prisma.$queryRawUnsafe(
      'SELECT * FROM `payment_gateway_sessions` WHERE ispId = ? AND (requestId = ? OR referenceCode = ?) ORDER BY id DESC LIMIT 1',
      Number(req.ispId),
      cleanLookup,
      cleanLookup
    );
    const session = sessionRows?.[0];
    if (session) {
      return res.json({
        response_code: session.status === 'COMPLETED' ? 0 : 1,
        response_message: session.status,
        status: session.status,
        request_id: session.requestId,
        reference_code: session.referenceCode,
        gateway_name: session.gatewayName,
        payment_mode: session.paymentMode,
        customer_id: Number(session.customerId),
        customer_username: session.customerUsername,
        package_id: session.packageId ? Number(session.packageId) : null,
        package_name: session.packageName,
        duration: session.duration,
        amount: Number(session.amount),
        order_id: session.orderId ? Number(session.orderId) : null,
        completed_at: session.completedAt,
        created_at: session.createdAt
      });
    }

    // Fallback to ExternalPayment transaction status check
    req.params.transaction_code = cleanLookup;
    return checkStatus(req, res);
  } catch (err) {
    console.error('[paymentGateway.validateOrCheckStatus] Error:', err);
    return res.status(500).json({ response_code: 1, error: err.message || 'Status lookup failed' });
  }
}

// =============================================================================
// 6. PORTAL MANAGEMENT APIs: MULTI-CREDENTIAL CRUD + BAN / UNBAN / DELETE
// =============================================================================
async function listCredentials(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  try {
    await ensureFinanceSchemaOnce(prisma);

    const [credRows, statsRows] = await Promise.all([
      prisma.$queryRawUnsafe(
        `SELECT id, ispId, gatewayName, paymentMode, username,
                (clientSecretHash IS NOT NULL) AS clientSecretConfigured,
                description, allowedIps, isActive, isBanned, banReason, bannedAt, lastUsedAt, createdAt, updatedAt
         FROM \`payment_gateway_credentials\`
         WHERE ispId = ?
         ORDER BY createdAt DESC, id DESC`,
        ispId
      ),
      prisma
        .$queryRawUnsafe(
          `SELECT credentialId,
                  COUNT(*) AS totalCount,
                  SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completedCount,
                  COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN amount ELSE 0 END), 0) AS completedVolume
           FROM \`payment_gateway_sessions\`
           WHERE ispId = ?
           GROUP BY credentialId`,
          ispId
        )
        .catch(() => [])
    ]);

    const statsMap = new Map();
    for (const s of Array.isArray(statsRows) ? statsRows : []) {
      statsMap.set(Number(s.credentialId), {
        totalCount: Number(s.totalCount || 0),
        completedCount: Number(s.completedCount || 0),
        completedVolume: Math.round(Number(s.completedVolume || 0) * 100) / 100
      });
    }

    const credentials = (Array.isArray(credRows) ? credRows : []).map((c) => ({
      id: Number(c.id),
      ispId: Number(c.ispId),
      gatewayName: c.gatewayName,
      paymentMode: c.paymentMode,
      username: c.username,
      clientSecretConfigured: Boolean(c.clientSecretConfigured),
      description: c.description || '',
      allowedIps: c.allowedIps || '',
      isActive: Boolean(c.isActive),
      isBanned: Boolean(c.isBanned),
      banReason: c.banReason || null,
      bannedAt: c.bannedAt || null,
      lastUsedAt: c.lastUsedAt || null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      stats: statsMap.get(Number(c.id)) || { totalCount: 0, completedCount: 0, completedVolume: 0 }
    }));

    return res.json({
      success: true,
      ispId,
      data: credentials
    });
  } catch (err) {
    return next(err);
  }
}

async function createCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const {
    gatewayName,
    paymentMode = 'EXTERNAL',
    username,
    password,
    clientSecret = '',
    description = '',
    allowedIps = '',
    isActive = true
  } = req.body || {};

  try {
    await ensureFinanceSchemaOnce(prisma);

    const cleanName = String(gatewayName || '').trim();
    const cleanUser = String(username || '').trim();
    const cleanPass = String(password || '').trim();
    const cleanMode = String(paymentMode || 'EXTERNAL').trim().toUpperCase().slice(0, 60);

    if (!cleanName) return res.status(400).json({ error: 'Gateway name is required (e.g. IME Pay, ConnectIPS, Fonepay)' });
    if (!cleanUser || cleanUser.length < 3) return res.status(400).json({ error: 'Username must be at least 3 characters' });
    if (!/^[a-zA-Z0-9._@-]+$/.test(cleanUser)) {
      return res.status(400).json({ error: 'Username may only contain letters, numbers, dots, underscores, @, and hyphens' });
    }
    if (!cleanPass || cleanPass.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

    // Globally unique username so login auto-resolves ispId unambiguously!
    const existing = await prisma.$queryRawUnsafe(
      'SELECT id FROM `payment_gateway_credentials` WHERE username = ? LIMIT 1',
      cleanUser
    );
    if (existing?.length > 0) {
      return res.status(409).json({ error: `Username "${cleanUser}" is already in use. Please choose another unique username.` });
    }

    const passwordHash = await bcrypt.hash(cleanPass, 10);
    const clientSecretHash = clientSecret && String(clientSecret).trim()
      ? await bcrypt.hash(String(clientSecret).trim(), 10)
      : null;

    await prisma.$executeRawUnsafe(
      `INSERT INTO \`payment_gateway_credentials\`
        (ispId, gatewayName, paymentMode, username, passwordHash, clientSecretHash, description, allowedIps, isActive, isBanned, createdById, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NOW(3), NOW(3))`,
      ispId,
      cleanName.slice(0, 120),
      cleanMode,
      cleanUser.slice(0, 120),
      passwordHash,
      clientSecretHash,
      description ? String(description).trim() : null,
      allowedIps ? String(allowedIps).trim() : null,
      isActive ? 1 : 0,
      req.user?.id ? Number(req.user.id) : null
    );

    const createdRows = await prisma.$queryRawUnsafe(
      'SELECT id, ispId, gatewayName, paymentMode, username, description, allowedIps, isActive, isBanned, createdAt FROM `payment_gateway_credentials` WHERE username = ? LIMIT 1',
      cleanUser
    );

    await logAudit(prisma, req.user?.id, 'PAYMENT_GATEWAY_CREDENTIAL_CREATED', {
      ispId,
      gatewayName: cleanName,
      username: cleanUser,
      paymentMode: cleanMode
    }, req).catch(() => {});

    return res.status(201).json({
      success: true,
      message: `Credential "${cleanUser}" created and automatically mapped to ISP #${ispId}.`,
      data: createdRows?.[0] || null
    });
  } catch (err) {
    return next(err);
  }
}

async function updateCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT * FROM `payment_gateway_credentials` WHERE id = ? AND ispId = ? LIMIT 1',
      id,
      ispId
    );
    const existing = rows?.[0];
    if (!existing) return res.status(404).json({ error: 'Credential not found' });

    const {
      gatewayName,
      paymentMode,
      username,
      password,
      clientSecret,
      clearClientSecret,
      description,
      allowedIps,
      isActive
    } = req.body || {};

    const nextName = gatewayName !== undefined ? String(gatewayName).trim() : existing.gatewayName;
    const nextMode = paymentMode !== undefined ? String(paymentMode).trim().toUpperCase().slice(0, 60) : existing.paymentMode;
    const nextUser = username !== undefined ? String(username).trim() : existing.username;
    const nextDesc = description !== undefined ? (String(description).trim() || null) : existing.description;
    const nextIps = allowedIps !== undefined ? (String(allowedIps).trim() || null) : existing.allowedIps;
    const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : (existing.isActive ? 1 : 0);

    if (!nextName) return res.status(400).json({ error: 'Gateway name cannot be empty' });
    if (!nextUser || nextUser.length < 3 || !/^[a-zA-Z0-9._@-]+$/.test(nextUser)) {
      return res.status(400).json({ error: 'Valid username (min 3 alphanumeric/._@- chars) is required' });
    }

    if (nextUser !== existing.username) {
      const dup = await prisma.$queryRawUnsafe(
        'SELECT id FROM `payment_gateway_credentials` WHERE username = ? AND id <> ? LIMIT 1',
        nextUser,
        id
      );
      if (dup?.length > 0) {
        return res.status(409).json({ error: `Username "${nextUser}" is already in use.` });
      }
    }

    let nextPasswordHash = existing.passwordHash;
    let shouldRevokeTokens = false;
    if (password !== undefined && String(password).trim() !== '') {
      if (String(password).trim().length < 6) {
        return res.status(400).json({ error: 'New password must be at least 6 characters' });
      }
      nextPasswordHash = await bcrypt.hash(String(password).trim(), 10);
      shouldRevokeTokens = true;
    }

    let nextSecretHash = existing.clientSecretHash;
    if (clearClientSecret === true) {
      nextSecretHash = null;
    } else if (clientSecret !== undefined && String(clientSecret).trim() !== '') {
      nextSecretHash = await bcrypt.hash(String(clientSecret).trim(), 10);
    }

    if (!nextActive) shouldRevokeTokens = true;

    await prisma.$executeRawUnsafe(
      `UPDATE \`payment_gateway_credentials\`
       SET gatewayName = ?, paymentMode = ?, username = ?, passwordHash = ?, clientSecretHash = ?, description = ?, allowedIps = ?, isActive = ?, updatedAt = NOW(3)
       WHERE id = ? AND ispId = ?`,
      nextName.slice(0, 120),
      nextMode,
      nextUser.slice(0, 120),
      nextPasswordHash,
      nextSecretHash,
      nextDesc,
      nextIps,
      nextActive,
      id,
      ispId
    );

    if (shouldRevokeTokens) {
      await prisma
        .$executeRawUnsafe('UPDATE `payment_gateway_tokens` SET isRevoked = 1 WHERE credentialId = ?', id)
        .catch(() => {});
    }

    await logAudit(prisma, req.user?.id, 'PAYMENT_GATEWAY_CREDENTIAL_UPDATED', {
      credentialId: id,
      gatewayName: nextName,
      username: nextUser,
      isActive: Boolean(nextActive)
    }, req).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${nextUser}" updated successfully.`
    });
  } catch (err) {
    return next(err);
  }
}

async function banCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);
  const banReason = String(req.body?.reason || req.body?.banReason || 'Banned by administrator').trim().slice(0, 255);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, username, gatewayName FROM `payment_gateway_credentials` WHERE id = ? AND ispId = ? LIMIT 1',
      id,
      ispId
    );
    if (!rows?.length) return res.status(404).json({ error: 'Credential not found' });

    await prisma.$executeRawUnsafe(
      'UPDATE `payment_gateway_credentials` SET isBanned = 1, banReason = ?, bannedAt = NOW(3), updatedAt = NOW(3) WHERE id = ? AND ispId = ?',
      banReason,
      id,
      ispId
    );
    // Immediately revoke all existing access/refresh tokens
    await prisma.$executeRawUnsafe(
      'UPDATE `payment_gateway_tokens` SET isRevoked = 1 WHERE credentialId = ?',
      id
    );

    await logAudit(prisma, req.user?.id, 'PAYMENT_GATEWAY_CREDENTIAL_BANNED', {
      credentialId: id,
      username: rows[0].username,
      banReason
    }, req).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${rows[0].username}" has been banned and all active tokens were revoked.`
    });
  } catch (err) {
    return next(err);
  }
}

async function unbanCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, username FROM `payment_gateway_credentials` WHERE id = ? AND ispId = ? LIMIT 1',
      id,
      ispId
    );
    if (!rows?.length) return res.status(404).json({ error: 'Credential not found' });

    await prisma.$executeRawUnsafe(
      'UPDATE `payment_gateway_credentials` SET isBanned = 0, banReason = NULL, bannedAt = NULL, updatedAt = NOW(3) WHERE id = ? AND ispId = ?',
      id,
      ispId
    );

    await logAudit(prisma, req.user?.id, 'PAYMENT_GATEWAY_CREDENTIAL_UNBANNED', {
      credentialId: id,
      username: rows[0].username
    }, req).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${rows[0].username}" has been unbanned.`
    });
  } catch (err) {
    return next(err);
  }
}

async function deleteCredential(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const id = Number(req.params.id);

  try {
    await ensureFinanceSchemaOnce(prisma);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid credential ID' });

    const rows = await prisma.$queryRawUnsafe(
      'SELECT id, username, gatewayName FROM `payment_gateway_credentials` WHERE id = ? AND ispId = ? LIMIT 1',
      id,
      ispId
    );
    if (!rows?.length) return res.status(404).json({ error: 'Credential not found' });

    await prisma.$executeRawUnsafe('DELETE FROM `payment_gateway_tokens` WHERE credentialId = ?', id);
    await prisma.$executeRawUnsafe('DELETE FROM `payment_gateway_credentials` WHERE id = ? AND ispId = ?', id, ispId);

    await logAudit(prisma, req.user?.id, 'PAYMENT_GATEWAY_CREDENTIAL_DELETED', {
      credentialId: id,
      username: rows[0].username,
      gatewayName: rows[0].gatewayName
    }, req).catch(() => {});

    return res.json({
      success: true,
      message: `Credential "${rows[0].username}" deleted permanently.`
    });
  } catch (err) {
    return next(err);
  }
}

async function listGatewaySessions(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const credentialId = req.query.credentialId ? Number(req.query.credentialId) : null;
  const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
  const limit = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 50));

  try {
    await ensureFinanceSchemaOnce(prisma);
    const rows = await prisma.$queryRawUnsafe(
      'SELECT * FROM `payment_gateway_sessions` WHERE ispId = ? ORDER BY createdAt DESC, id DESC LIMIT 500',
      ispId
    );

    const filtered = (Array.isArray(rows) ? rows : [])
      .filter((r) => {
        if (credentialId && !isNaN(credentialId) && Number(r.credentialId) !== credentialId) return false;
        if (status && status !== 'ALL' && String(r.status).toUpperCase() !== status) return false;
        return true;
      })
      .slice(0, limit)
      .map((r) => ({
        id: Number(r.id),
        requestId: r.requestId,
        credentialId: Number(r.credentialId),
        gatewayName: r.gatewayName,
        customerId: Number(r.customerId),
        customerUsername: r.customerUsername,
        packageId: r.packageId ? Number(r.packageId) : null,
        packageName: r.packageName,
        duration: r.duration,
        amount: Number(r.amount),
        paymentMode: r.paymentMode,
        status: r.status,
        referenceCode: r.referenceCode,
        orderId: r.orderId ? Number(r.orderId) : null,
        expiresAt: r.expiresAt,
        completedAt: r.completedAt,
        createdAt: r.createdAt
      }));

    return res.json({ success: true, data: filtered });
  } catch (err) {
    return next(err);
  }
}

// =============================================================================
// 7. DYNAMIC POSTMAN COLLECTION DOWNLOAD FOR /api/paymentgateway
// =============================================================================
function buildPostmanCollection({ baseUrl, ispName, ispId, username, gatewayName, paymentMode, sampleCustomer }) {
  return {
    info: {
      name: `${ispName || 'ISP'} - External Online Payment Gateway (${gatewayName || 'Unified API'})`,
      description: `Unified External Payment Gateway API collection.\n\nAll gateways use the SAME endpoint URLs (/api/paymentgateway/*). The credential username automatically resolves ISP #${ispId || 1} — no ISP ID header is required.\n\nFlow:\n1. Access Token (saves {{access_token}} & {{refresh_token}})\n2. Customer Inquiry (saves {{package_id}} & {{amount}})\n3. Initiate Payment (saves {{request_id}})\n4. Confirm & Validate Payment (executes recharge/renew)\n5. Direct One-Step Recharge / Renew (optional alternative)\n6. Check Status / Validate Transaction`,
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
    },
    variable: [
      { key: 'base_url', value: baseUrl || 'https://cms.arrownet.com.np' },
      { key: 'username', value: username || 'gateway_user_1' },
      { key: 'password', value: 'REPLACE_WITH_CREDENTIAL_PASSWORD' },
      { key: 'client_secret', value: '' },
      { key: 'access_token', value: '' },
      { key: 'refresh_token', value: '' },
      { key: 'customer_username', value: sampleCustomer || 'customer_pppoe_username' },
      { key: 'package_id', value: '' },
      { key: 'amount', value: '' },
      { key: 'payment_mode', value: paymentMode || 'EXTERNAL' },
      { key: 'request_id', value: '' },
      { key: 'reference_code', value: 'TXN-TEST-0001' }
    ],
    item: [
      {
        name: '1. Get Access Token (Auto ISP Resolve)',
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Status is 200 and access_token returned", function () {',
                '  pm.response.to.have.status(200);',
                '  pm.expect(res.access_token).to.be.a("string");',
                '});',
                'if (res.access_token) pm.collectionVariables.set("access_token", res.access_token);',
                'if (res.refresh_token) pm.collectionVariables.set("refresh_token", res.refresh_token);',
                'if (res.payment_mode) pm.collectionVariables.set("payment_mode", res.payment_mode);'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                grant_type: 'password',
                username: '{{username}}',
                password: '{{password}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/access-token',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'access-token']
          }
        }
      },
      {
        name: '1b. Refresh Access Token',
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'if (res.access_token) pm.collectionVariables.set("access_token", res.access_token);',
                'if (res.refresh_token) pm.collectionVariables.set("refresh_token", res.refresh_token);'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [{ key: 'Content-Type', value: 'application/json' }],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                grant_type: 'refresh_token',
                refresh_token: '{{refresh_token}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/access-token',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'access-token']
          }
        }
      },
      {
        name: '2. Customer Inquiry (Returns Online Packages)',
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Customer found", function () {',
                '  pm.response.to.have.status(200);',
                '});',
                'const pkgs = res.available_packages || res.packages || res.properties?.available_packages || [];',
                'if (pkgs.length > 0) {',
                '  pm.collectionVariables.set("package_id", String(pkgs[0].package_id || pkgs[0].id || ""));',
                '  pm.collectionVariables.set("amount", String(pkgs[0].price || pkgs[0].amount || res.amount || ""));',
                '} else if (res.amount !== undefined) {',
                '  pm.collectionVariables.set("amount", String(res.amount));',
                '}'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                username: '{{customer_username}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/inquiry',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'inquiry']
          }
        }
      },
      {
        name: '3. Initiate Payment / Recharge Session',
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Payment initiated", function () {',
                '  pm.response.to.have.status(201);',
                '  pm.expect(res.request_id).to.be.a("string");',
                '});',
                'if (res.request_id) pm.collectionVariables.set("request_id", res.request_id);',
                'if (res.amount !== undefined) pm.collectionVariables.set("amount", String(res.amount));',
                'pm.collectionVariables.set("reference_code", "TXN-" + Date.now());'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                username: '{{customer_username}}',
                package_id: '{{package_id}}',
                payment_mode: '{{payment_mode}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/initiate',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'initiate']
          }
        }
      },
      {
        name: '4. Confirm & Validate Payment (Complete Recharge/Renew)',
        event: [
          {
            listen: 'test',
            script: {
              type: 'text/javascript',
              exec: [
                'const res = pm.response.json();',
                'pm.test("Payment confirmed and recharged", function () {',
                '  pm.response.to.have.status(200);',
                '  pm.expect(Number(res.response_code)).to.eql(0);',
                '});'
              ]
            }
          }
        ],
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                request_id: '{{request_id}}',
                reference_code: '{{reference_code}}',
                amount: '{{amount}}',
                payment_mode: '{{payment_mode}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/confirm',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'confirm']
          }
        }
      },
      {
        name: '5. Direct One-Step Recharge / Renew (Without Initiate)',
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                username: '{{customer_username}}',
                package_id: '{{package_id}}',
                amount: '{{amount}}',
                reference_code: 'DIRECT-{{$timestamp}}',
                payment_mode: '{{payment_mode}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/recharge',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'recharge']
          }
        }
      },
      {
        name: '6. Validate / Check Transaction Status',
        request: {
          method: 'POST',
          header: [
            { key: 'Content-Type', value: 'application/json' },
            { key: 'Authorization', value: 'Bearer {{access_token}}' }
          ],
          body: {
            mode: 'raw',
            raw: JSON.stringify(
              {
                request_id: '{{request_id}}',
                reference_code: '{{reference_code}}'
              },
              null,
              2
            )
          },
          url: {
            raw: '{{base_url}}/api/paymentgateway/validate',
            host: ['{{base_url}}'],
            path: ['api', 'paymentgateway', 'validate']
          }
        }
      }
    ]
  };
}

async function downloadPostmanCollection(req, res, next) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const credentialId = req.query.credentialId ? Number(req.query.credentialId) : null;

  try {
    await ensureFinanceSchemaOnce(prisma);
    const baseUrl = getRequestBaseUrl(req).replace(/\/+$/, '');

    const [isp, sampleConn, credRows] = await Promise.all([
      prisma.iSP.findUnique({ where: { id: ispId }, select: { companyName: true } }),
      prisma.connectionUser.findFirst({
        where: { ispId, isDeleted: false, isActive: true },
        select: { username: true }
      }),
      credentialId
        ? prisma.$queryRawUnsafe(
            'SELECT username, gatewayName, paymentMode FROM `payment_gateway_credentials` WHERE id = ? AND ispId = ? LIMIT 1',
            credentialId,
            ispId
          )
        : prisma.$queryRawUnsafe(
            'SELECT username, gatewayName, paymentMode FROM `payment_gateway_credentials` WHERE ispId = ? ORDER BY id DESC LIMIT 1',
            ispId
          )
    ]);

    const cred = credRows?.[0] || null;
    const collection = buildPostmanCollection({
      baseUrl,
      ispName: isp?.companyName || `ISP #${ispId}`,
      ispId,
      username: cred?.username || `gateway_isp${ispId}`,
      gatewayName: cred?.gatewayName || 'External Payment Gateway',
      paymentMode: cred?.paymentMode || 'EXTERNAL',
      sampleCustomer: sampleConn?.username || 'customer_username'
    });

    const safeFileName = `${(cred?.gatewayName || 'External_Payment_Gateway').replace(/[^a-zA-Z0-9_-]+/g, '_')}_Postman_Collection.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
    return res.send(JSON.stringify(collection, null, 2));
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  getAccessToken,
  inquiry,
  initiatePayment,
  confirmPayment,
  validateOrCheckStatus,
  listCredentials,
  createCredential,
  updateCredential,
  banCredential,
  unbanCredential,
  deleteCredential,
  listGatewaySessions,
  downloadPostmanCollection,
  buildPostmanCollection
};
