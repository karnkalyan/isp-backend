// src/prisma/client.js
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const aliases = {
  Branch: 'branch',
  BranchSetting: 'branchSetting',
  ConnectionType: 'connectionType',
  ConnectionUser: 'connectionUser',
  CustomerDevice: 'customerDevice',
  customerDevice: 'customerDevice',
  CustomerDocument: 'customerDocument',
  customerDocument: 'customerDocument',
  CustomerOrderManagement: 'customerOrderManagement',
  customerOrderManagement: 'customerOrderManagement',
  CustomerServiceConnection: 'customerServiceConnection',
  customerServiceConnection: 'customerServiceConnection',
  CustomerSubscribedService: 'customerSubscribedService',
  customerSubscribedService: 'customerSubscribedService',
  CustomerSubscription: 'customerSubscription',
  customerSubscription: 'customerSubscription',
  Department: 'department',
  ISPSettings: 'iSPSettings',
  InventoryItem: 'inventoryItem',
  InventoryLog: 'inventoryLog',
  Lead: 'lead',
  MapFile: 'mapFile',
  MapFolder: 'mapFolder',
  OLT: 'oLT',
  ONT: 'oNT',
  ONTDetails: 'oNTDetails',
  OLTProfile: 'oLTProfile',
  OLTVLAN: 'oLTVLAN',
  PackagePlan: 'packagePlan',
  PackagePrice: 'packagePrice',
  PackagePlanBranch: 'packagePlanBranch',
  PackageOneTimeCharges: 'packageOneTimeCharge',
  packageOneTimeCharges: 'packageOneTimeCharge',
  packageonetimecharges: 'packageOneTimeCharge',
  OneTimeCharge: 'oneTimeCharge',
  ServiceBoard: 'serviceBoard',
  ServiceBoardPort: 'serviceBoardPort',
  ServiceCredential: 'serviceCredential',
  Splitter: 'splitter',
  splitter: 'splitter',
  TR069Device: 'tr069Device',
  Ticket: 'ticket',
  Vendor: 'vendor',
  vendor: 'vendor'
};

for (const [alias, delegate] of Object.entries(aliases)) {
  if (!prisma[alias] && prisma[delegate]) {
    prisma[alias] = prisma[delegate];
  }
}

const SKIP_CHANGE_LOG_MODELS = new Set([
  'ChangeHistoryLog',
  'SystemLog',
  'AuditLog',
  'AccountingApiLog',
  'ServiceLog',
  'CustomerNotificationLog',
  'SmsCampaignLog',
  'YeastarCallLog',
  'AsteriskCallLog',
  'TaskActivityLog',
  'InventoryLog',
  'UserSession',
  'RefreshToken',
]);

prisma.$use(async (params, next) => {
  const { getRequestContext, runWithoutChangeLog } = require('../src/utils/requestContext');
  const ctx = getRequestContext();
  if (!ctx || ctx.skipChangeLog || !params.model || SKIP_CHANGE_LOG_MODELS.has(params.model)) {
    return next(params);
  }
  const action = params.action;
  if (action !== 'create' && action !== 'update' && action !== 'delete') {
    return next(params);
  }

  let beforeData = null;
  if ((action === 'update' || action === 'delete') && params.args?.where) {
    try {
      const delegateName = params.model.charAt(0).toLowerCase() + params.model.slice(1);
      const delegate = prisma[delegateName] || prisma[params.model];
      if (delegate?.findUnique) {
        beforeData = await runWithoutChangeLog(() =>
          delegate.findUnique({ where: params.args.where })
        );
      }
    } catch (_) {
      beforeData = null;
    }
  }

  const result = await next(params);

  try {
    const { recordChangeHistory } = require('../src/services/changeHistory.service');
    ctx.hasDbChange = true;
    const recId = result?.id ?? beforeData?.id ?? params.args?.where?.id ?? null;
    void recordChangeHistory(prisma, {
      ispId: ctx.ispId,
      userId: ctx.userId,
      source: 'DB',
      provider: 'INTERNAL',
      method: ctx.method,
      endpoint: ctx.path,
      model: params.model,
      recordId: recId,
      action: action.toUpperCase(),
      beforeData,
      afterData: action === 'delete' ? null : result,
      requestPayload: ctx.body,
      statusCode: 200,
      success: true,
    });
  } catch (_) {
    // non-blocking
  }

  return result;
});

module.exports = prisma;
