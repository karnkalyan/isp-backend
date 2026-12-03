const { RadiusClient } = require('../services/radiusClient');

/**
 * Sync a customer's active connection user(s) to FreeRADIUS (group + expiration + optional disconnect).
 * Shared by collection Excel import, NepalPay QR fulfillment, and customer controller helpers.
 */
async function syncCustomerRadius(prisma, customerId, options = {}) {
  const id = Number(customerId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('Invalid customerId for RADIUS sync');
  }

  const customer = await prisma.customer.findUnique({
    where: { id },
    include: {
      connectionUsers: { where: { isDeleted: false } },
      customerSubscriptions: {
        orderBy: [{ isActive: 'desc' }, { id: 'desc' }],
        take: 1,
        include: {
          packagePrice: {
            include: { packagePlanDetails: { select: { planCode: true, planName: true } } }
          }
        }
      }
    }
  });

  if (!customer) throw new Error(`Customer #${id} not found`);

  const activeUsers = (customer.connectionUsers || []).filter(
    (u) => u?.username && u.isDeleted !== true && u.isActive !== false
  );
  if (activeUsers.length === 0) {
    return { synced: false, updatedUsers: 0, reason: 'No active connection user' };
  }

  const latestSub = customer.customerSubscriptions?.[0] || null;
  let planCode =
    options.planCode ||
    latestSub?.packagePrice?.packagePlanDetails?.planCode ||
    latestSub?.packagePrice?.packagePlanDetails?.planName ||
    null;

  if (!planCode && customer.subscribedPkgId) {
    const pkg = await prisma.packagePrice.findUnique({
      where: { id: Number(customer.subscribedPkgId) },
      include: { packagePlanDetails: { select: { planCode: true, planName: true } } }
    }).catch(() => null);
    planCode = pkg?.packagePlanDetails?.planCode || pkg?.packagePlanDetails?.planName || null;
  }

  const targetExpiration = options.expiration || latestSub?.planEnd || null;
  const radius = options.radiusClient || (await RadiusClient.create(customer.ispId));

  let updatedUsers = 0;
  for (const user of activeUsers) {
    const uname = String(user.username).trim();
    const unameKey = uname.toLowerCase();
    const snapshot = options.bulkSnapshot || null;

    if (snapshot) {
      const existingExpEntries = snapshot.expirationByUser?.get(unameKey) || [];
      const existingGroupEntries = snapshot.groupByUser?.get(unameKey) || [];
      const hasAnyRadcheck = snapshot.radcheckUsersSet?.has(unameKey);

      const syncTasks = [];
      if (!hasAnyRadcheck && user.password) {
        syncTasks.push(
          radius.createRadcheck({
            username: uname,
            attribute: 'Cleartext-Password',
            op: ':=',
            value: String(user.password)
          })
        );
        syncTasks.push(
          radius.createRadcheck({
            username: uname,
            attribute: 'Simultaneous-Use',
            op: ':=',
            value: '1'
          })
        );
      }
      if (planCode) {
        syncTasks.push(radius.upsertUserGroupDirect(uname, planCode, existingGroupEntries));
      }
      if (targetExpiration) {
        syncTasks.push(radius.upsertExpirationDirect(uname, targetExpiration, existingExpEntries));
      }
      if (syncTasks.length > 0) {
        await Promise.all(syncTasks);
      }
    } else {
      const syncTasks = [];
      if (planCode) {
        syncTasks.push(radius.updateUserGroup(uname, planCode));
      }
      if (targetExpiration) {
        syncTasks.push(radius.updateExpiration(uname, targetExpiration));
      }
      if (syncTasks.length > 0) {
        await Promise.all(syncTasks);
      }
    }
    if (options.disconnect !== false) {
      const disconnectFn =
        typeof radius.disconnectUserSession === 'function'
          ? () => radius.disconnectUserSession(uname)
          : () => radius.disconnectAllSessions(uname);
      await disconnectFn().catch(() => {});
    }
    updatedUsers++;
  }

  return { synced: updatedUsers > 0, updatedUsers };
}

module.exports = { syncCustomerRadius };
