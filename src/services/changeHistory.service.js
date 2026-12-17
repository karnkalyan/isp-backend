const axios = require('axios');
const { runWithoutChangeLog } = require('../utils/requestContext');

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordHash',
  'secret',
  'secretKey',
  'apiKey',
  'api_key',
  'private_key_pem',
  'pfx_base64',
  'pfx_password',
  'token',
  'refreshToken',
  'accessToken',
]);

function sanitizeJson(val, depth = 0) {
  if (val === undefined || val === null) return null;
  if (depth > 4) return '[TRUNCATED]';
  if (typeof val === 'bigint') return val.toString();
  if (val instanceof Date) return val.toISOString();
  if (Array.isArray(val)) return val.slice(0, 50).map((v) => sanitizeJson(v, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (count++ > 80) break;
      if (SENSITIVE_KEYS.has(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeJson(v, depth + 1);
      }
    }
    return out;
  }
  if (typeof val === 'string' && val.length > 4000) {
    return val.slice(0, 4000) + '...';
  }
  return val;
}

function getModelDelegate(prisma, modelName) {
  if (!modelName) return null;
  if (prisma[modelName]) return prisma[modelName];
  const camel = modelName.charAt(0).toLowerCase() + modelName.slice(1);
  if (prisma[camel]) return prisma[camel];
  return null;
}

function extractScalarFields(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return {};
  const out = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === 'id' || k === 'createdAt' || k === 'updatedAt') continue;
    if (v === null || typeof v !== 'object' || v instanceof Date || Array.isArray(v)) {
      out[k] = v;
    } else if (!('id' in v)) {
      // Plain JSON column
      out[k] = v;
    }
  }
  return out;
}

async function recordChangeHistory(prisma, entry) {
  if (!prisma?.changeHistoryLog) return null;
  try {
    return await runWithoutChangeLog(() =>
      prisma.changeHistoryLog.create({
        data: {
          ispId: entry.ispId ? Number(entry.ispId) : null,
          userId: entry.userId ? Number(entry.userId) : null,
          source: String(entry.source || 'API').slice(0, 32),
          provider: entry.provider ? String(entry.provider).slice(0, 64) : null,
          method: entry.method ? String(entry.method).slice(0, 16) : null,
          endpoint: entry.endpoint ? String(entry.endpoint).slice(0, 500) : null,
          model: entry.model ? String(entry.model).slice(0, 80) : null,
          recordId: entry.recordId != null ? String(entry.recordId).slice(0, 80) : null,
          action: String(entry.action || 'UPDATE').slice(0, 32),
          beforeData: sanitizeJson(entry.beforeData),
          afterData: sanitizeJson(entry.afterData),
          requestPayload: sanitizeJson(entry.requestPayload),
          responsePayload: sanitizeJson(entry.responsePayload),
          statusCode: entry.statusCode != null ? Number(entry.statusCode) : null,
          success: entry.success !== false,
        },
      })
    );
  } catch (err) {
    // Non-blocking: never break main request if change log table is missing or busy
    return null;
  }
}

async function listChangeHistory(prisma, ispId, { source = 'ALL', search = '', page = 1, limit = 30 } = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const where = {
    ...(ispId ? { OR: [{ ispId: Number(ispId) }, { ispId: null }] } : {}),
    ...(source && source !== 'ALL' ? { source: String(source).toUpperCase() } : {}),
    ...(search && String(search).trim()
      ? {
          OR: [
            { endpoint: { contains: String(search).trim() } },
            { model: { contains: String(search).trim() } },
            { recordId: { contains: String(search).trim() } },
            { provider: { contains: String(search).trim() } },
            { action: { contains: String(search).trim() } },
          ],
        }
      : {}),
  };

  const [total, rows] = await Promise.all([
    prisma.changeHistoryLog.count({ where }),
    prisma.changeHistoryLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    }),
  ]);

  return {
    success: true,
    total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    data: rows,
  };
}

async function redoChangeHistory(prisma, ispId, logId, actorUserId, reqHeaders = {}) {
  const log = await prisma.changeHistoryLog.findFirst({
    where: { id: Number(logId), ...(ispId ? { OR: [{ ispId: Number(ispId) }, { ispId: null }] } : {}) },
  });
  if (!log) throw new Error('Change history log not found');

  if (log.source === 'ACCOUNTING' && log.endpoint) {
    const { getEnabledAccountingClient } = require('./accountingInvoice.service');
    const svc = await getEnabledAccountingClient(prisma, ispId);
    const method = String(log.method || 'POST').toUpperCase();
    let apiRes;
    if (typeof svc.client.requestRaw === 'function') {
      apiRes = await svc.client.requestRaw(method, log.endpoint, log.requestPayload || log.afterData || {});
    } else if (log.endpoint.includes('/customer') && log.recordId && svc.client?.customer?.update) {
      apiRes = await svc.client.customer.update(log.recordId, log.requestPayload || log.afterData || {}, method);
    } else {
      throw new Error(`Accounting redo not supported for ${svc.code}`);
    }
    await recordChangeHistory(prisma, {
      ispId,
      userId: actorUserId,
      source: 'ACCOUNTING',
      provider: svc.code,
      method,
      endpoint: log.endpoint,
      model: log.model,
      recordId: log.recordId,
      action: 'REDO',
      beforeData: log.beforeData,
      afterData: log.afterData,
      requestPayload: log.requestPayload,
      responsePayload: apiRes,
      statusCode: 200,
      success: true,
    });
    return { success: true, mode: 'ACCOUNTING', response: apiRes };
  }

  if (log.source === 'DB' && log.model && log.recordId && log.afterData && log.action !== 'DELETE') {
    const delegate = getModelDelegate(prisma, log.model);
    if (!delegate) throw new Error(`Unsupported model ${log.model}`);
    const idVal = /^\d+$/.test(String(log.recordId)) ? Number(log.recordId) : log.recordId;
    const data = extractScalarFields(log.afterData);
    const updated = await runWithoutChangeLog(() =>
      delegate.update({ where: { id: idVal }, data })
    );
    await recordChangeHistory(prisma, {
      ispId,
      userId: actorUserId,
      source: 'DB',
      provider: 'INTERNAL',
      model: log.model,
      recordId: log.recordId,
      action: 'REDO',
      beforeData: log.beforeData,
      afterData: updated,
      statusCode: 200,
      success: true,
    });
    return { success: true, mode: 'DB', record: updated };
  }

  // Fallback for API / NETTV / SERVICE: replay internal HTTP endpoint if recorded
  if (log.endpoint && log.method && log.endpoint.startsWith('/')) {
    const port = process.env.PORT || 5000;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = { 'Content-Type': 'application/json' };
    if (reqHeaders.authorization) headers.Authorization = reqHeaders.authorization;
    if (reqHeaders.cookie) headers.Cookie = reqHeaders.cookie;
    const resp = await axios({
      method: log.method,
      url: `${baseUrl}${log.endpoint}`,
      data: log.requestPayload || undefined,
      headers,
      timeout: 30000,
      validateStatus: () => true,
    });
    return {
      success: resp.status < 400,
      mode: 'API',
      statusCode: resp.status,
      response: resp.data,
    };
  }

  throw new Error('This log entry does not contain replayable data');
}

async function revertChangeHistory(prisma, ispId, logId, actorUserId) {
  const log = await prisma.changeHistoryLog.findFirst({
    where: { id: Number(logId), ...(ispId ? { OR: [{ ispId: Number(ispId) }, { ispId: null }] } : {}) },
  });
  if (!log) throw new Error('Change history log not found');
  if (log.isReverted) throw new Error('This change has already been reverted');

  let revertResult = null;

  if (log.source === 'ACCOUNTING' && log.endpoint) {
    if (!log.beforeData) {
      throw new Error('No previous snapshot stored for this Accounting request');
    }
    const { getEnabledAccountingClient } = require('./accountingInvoice.service');
    const svc = await getEnabledAccountingClient(prisma, ispId);
    const method = String(log.method || 'POST').toUpperCase();
    if (typeof svc.client.requestRaw === 'function') {
      revertResult = await svc.client.requestRaw(method, log.endpoint, log.beforeData);
    } else if (log.endpoint.includes('/customer') && log.recordId && svc.client?.customer?.update) {
      revertResult = await svc.client.customer.update(log.recordId, log.beforeData, method);
    } else {
      throw new Error(`Accounting revert not supported for ${svc.code}`);
    }
  } else if (log.source === 'DB' && log.model && log.recordId) {
    const delegate = getModelDelegate(prisma, log.model);
    if (!delegate) throw new Error(`Unsupported model ${log.model}`);
    const idVal = /^\d+$/.test(String(log.recordId)) ? Number(log.recordId) : log.recordId;

    if (log.action === 'UPDATE' && log.beforeData) {
      const data = extractScalarFields(log.beforeData);
      revertResult = await runWithoutChangeLog(() =>
        delegate.update({ where: { id: idVal }, data })
      );
    } else if (log.action === 'CREATE') {
      const after = log.afterData || {};
      if ('isDeleted' in after) {
        revertResult = await runWithoutChangeLog(() =>
          delegate.update({ where: { id: idVal }, data: { isDeleted: true } })
        );
      } else {
        revertResult = await runWithoutChangeLog(() =>
          delegate.delete({ where: { id: idVal } })
        );
      }
    } else if (log.action === 'DELETE' && log.beforeData) {
      const data = extractScalarFields(log.beforeData);
      if ('isDeleted' in data) data.isDeleted = false;
      revertResult = await runWithoutChangeLog(() =>
        delegate.upsert({
          where: { id: idVal },
          update: data,
          create: { id: idVal, ...data },
        })
      );
    } else {
      throw new Error('Cannot revert this DB action (missing beforeData)');
    }
  } else {
    throw new Error('Revert is only supported for records with a saved before-snapshot (DB / Accounting / NetTV)');
  }

  await runWithoutChangeLog(() =>
    prisma.changeHistoryLog.update({
      where: { id: log.id },
      data: { isReverted: true, revertedAt: new Date(), revertedById: actorUserId ? Number(actorUserId) : null },
    })
  );

  await recordChangeHistory(prisma, {
    ispId,
    userId: actorUserId,
    source: log.source,
    provider: log.provider,
    method: log.method,
    endpoint: log.endpoint,
    model: log.model,
    recordId: log.recordId,
    action: 'REVERT',
    beforeData: log.afterData,
    afterData: revertResult,
    statusCode: 200,
    success: true,
  });

  return { success: true, revertedId: log.id, result: revertResult };
}

module.exports = {
  recordChangeHistory,
  listChangeHistory,
  redoChangeHistory,
  revertChangeHistory,
};
