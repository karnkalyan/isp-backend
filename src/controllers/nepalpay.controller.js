const { NepalPayQrClient } = require('../services/nepalpay.service');
const { radiusSync } = require('./customer.controller');
const { calculateExpiryWithGraceDeduction } = require('../utils/dateHelper');

let schemaReady = false;
async function ensureNepalPaySchema(prisma) {
  if (schemaReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS \`nepalpay_qr_transactions\` (
      \`id\` INT NOT NULL AUTO_INCREMENT,
      \`ispId\` INT NOT NULL,
      \`customerId\` INT NOT NULL,
      \`orderId\` INT NULL,
      \`packagePriceId\` INT NULL,
      \`traceId\` VARCHAR(80) NOT NULL,
      \`billNumber\` VARCHAR(80) NOT NULL,
      \`amount\` DECIMAL(12,2) NOT NULL,
      \`status\` VARCHAR(32) NOT NULL DEFAULT 'PENDING',
      \`paymentRef\` VARCHAR(120) NULL,
      \`payerMobile\` VARCHAR(32) NULL,
      \`qrString\` TEXT NULL,
      \`rawPayload\` LONGTEXT NULL,
      \`completedOrderId\` INT NULL,
      \`createdById\` INT NULL,
      \`paidAt\` DATETIME(3) NULL,
      \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      \`updatedAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`uniq_nepalpay_traceId\` (\`traceId\`),
      KEY \`idx_nepalpay_isp_cust\` (\`ispId\`, \`customerId\`),
      KEY \`idx_nepalpay_bill\` (\`billNumber\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  schemaReady = true;
}

async function resolveFiscalYearId(prisma, ispId) {
  const now = new Date();
  const active = await prisma.fiscalYear.findFirst({
    where: {
      ispId: Number(ispId),
      isDeleted: false,
      startDate: { lte: now },
      endDate: { gte: now }
    },
    orderBy: [{ isActive: 'desc' }, { startDate: 'desc' }]
  });
  if (active) return active.id;
  const fallback = await prisma.fiscalYear.findFirst({
    where: { ispId: Number(ispId), isDeleted: false },
    orderBy: [{ isActive: 'desc' }, { startDate: 'desc' }]
  });
  return fallback?.id || null;
}

async function resolveNepalPayMethodId(prisma, ispId) {
  const existing = await prisma.paymentMethod.findFirst({
    where: {
      ispId: Number(ispId),
      isDeleted: false,
      code: { in: ['NEPALPAY_QR', 'NEPALPAY', 'CONNECTIPS'] }
    }
  });
  return existing?.id || null;
}

async function finalizeNepalPayTransaction(prisma, txnRow, { paymentRef = null, payerMobile = null, rawPayload = null } = {}) {
  const ispId = Number(txnRow.ispId);
  const customerId = Number(txnRow.customerId);
  const amount = Number(txnRow.amount || 0);

  if (String(txnRow.status).toUpperCase() === 'SUCCESS' && txnRow.completedOrderId) {
    return { alreadyCompleted: true, orderId: txnRow.completedOrderId };
  }

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    include: {
      customerSubscriptions: {
        where: { isActive: true },
        orderBy: { createdAt: 'desc' },
        take: 1
      }
    }
  });

  if (!customer) {
    throw new Error('Customer not found for NEPALPAY QR completion.');
  }

  let completedOrderId = txnRow.orderId ? Number(txnRow.orderId) : null;
  const paymentMethodId = await resolveNepalPayMethodId(prisma, ispId);

  if (completedOrderId) {
    // Pay existing unpaid order
    const order = await prisma.order.findUnique({ where: { id: completedOrderId } });
    if (order && !order.isPaid) {
      await prisma.order.update({
        where: { id: completedOrderId },
        data: {
          isPaid: true,
          paymentId: paymentRef || txnRow.traceId,
          paymentMethodId: paymentMethodId || order.paymentMethodId,
          paymentStatus: 'paid',
          updatedAt: new Date()
        }
      });
    }
  } else {
    // Renewal / Package payment
    const pkgId = txnRow.packagePriceId ? Number(txnRow.packagePriceId) : (customer.subscribedPkgId || customer.packagePriceId);
    const pkgPrice = pkgId
      ? await prisma.packagePrice.findUnique({
          where: { id: pkgId },
          include: { packagePlanDetails: { select: { planName: true } } }
        })
      : null;

    if (pkgPrice) {
      const currentSub = customer.customerSubscriptions?.[0] || null;
      const now = new Date();
      const baseStart = currentSub?.planEnd && new Date(currentSub.planEnd) > now
        ? new Date(currentSub.planEnd)
        : now;
      const { newEndDate, deductedGraceDays } = calculateExpiryWithGraceDeduction(
        baseStart,
        pkgPrice.packageDuration || '1 month',
        currentSub?.graceDays || 0,
        now
      );

      const fiscalYearId = await resolveFiscalYearId(prisma, ispId);
      const planTitle = pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName || 'Internet Package';
      const order = await prisma.order.create({
        data: {
          ispId,
          customerId,
          package: pkgPrice.id,
          fiscalYearId: fiscalYearId || undefined,
          totalAmount: amount,
          discountAmount: 0,
          isPaid: true,
          paymentId: paymentRef || txnRow.traceId,
          paymentMethodId: paymentMethodId || undefined,
          paymentStatus: 'paid',
          orderDate: now,
          packageStart: baseStart,
          packageEnd: newEndDate,
          items: {
            create: [
              {
                itemName: `${planTitle} (${pkgPrice.packageDuration || '1 Month'}) - NEPALPAY QR`,
                referenceId: pkgPrice.referenceId || `NPQR-${pkgPrice.id}`,
                quantity: 1,
                itemPrice: amount
              }
            ]
          }
        }
      });
      completedOrderId = order.id;

      if (currentSub) {
        await prisma.customerSubscription.update({
          where: { id: currentSub.id },
          data: {
            packagePriceId: pkgPrice.id,
            planStart: baseStart,
            planEnd: newEndDate,
            isActive: true,
            isTrial: false,
            isGrace: false,
            graceDays: Math.max(0, Number(currentSub.graceDays || 0) - Number(deductedGraceDays || 0)),
            status: 'ACTIVE',
            updatedAt: now
          }
        });
      } else {
        await prisma.customerSubscription.create({
          data: {
            customerId,
            packagePriceId: pkgPrice.id,
            planStart: baseStart,
            planEnd: newEndDate,
            isActive: true,
            isTrial: false,
            status: 'ACTIVE'
          }
        });
      }

      await prisma.customer.update({
        where: { id: customerId },
        data: {
          status: 'ACTIVE',
          subscribedPkgId: pkgPrice.id,
          packagePriceId: pkgPrice.id,
          isRechargeable: true
        }
      });

      await radiusSync(prisma, customerId, { forceEnable: true }).catch((e) => {
        console.warn('[NEPALPAY_QR] radiusSync warning:', e.message);
      });
    }
  }

  await prisma.$executeRawUnsafe(
    `UPDATE \`nepalpay_qr_transactions\`
     SET status = 'SUCCESS', paymentRef = ?, payerMobile = ?, rawPayload = ?, completedOrderId = ?, paidAt = NOW(3)
     WHERE id = ?`,
    paymentRef || txnRow.traceId,
    payerMobile || null,
    rawPayload ? JSON.stringify(rawPayload) : null,
    completedOrderId,
    Number(txnRow.id)
  );

  return { alreadyCompleted: false, orderId: completedOrderId };
}

async function getNepalPayStatus(req, res) {
  try {
    const status = await NepalPayQrClient.getServiceStatus(req.ispId);
    return res.json({ success: true, data: status });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

async function generateDynamicQr(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const {
      customerId: bodyCustomerId,
      packageId,
      orderId,
      amount: bodyAmount,
      billNumber: bodyBillNumber,
      description
    } = req.body || {};

    const isCustomerRole = String(req.user?.role || '').toLowerCase() === 'customer';
    const customerId = isCustomerRole
      ? Number(req.user?.customerId)
      : Number(bodyCustomerId || req.user?.customerId);

    if (!customerId) {
      return res.status(400).json({ success: false, error: 'Customer ID is required.' });
    }

    const customer = await prisma.customer.findFirst({
      where: { id: customerId, ispId, isDeleted: false },
      include: { lead: { select: { firstName: true, lastName: true } } }
    });
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found.' });
    }

    let resolvedAmount = Number(bodyAmount || 0);
    let resolvedPackageId = packageId ? Number(packageId) : null;
    let resolvedOrderId = orderId ? Number(orderId) : null;
    let resolvedDesc = description || '';

    if (resolvedOrderId) {
      const order = await prisma.order.findFirst({
        where: { id: resolvedOrderId, customerId, ispId, isDeleted: false }
      });
      if (!order) {
        return res.status(404).json({ success: false, error: 'Invoice/Order not found.' });
      }
      if (!resolvedAmount) {
        resolvedAmount = Number(order.totalAmount || 0);
      }
      resolvedDesc = resolvedDesc || `Invoice #${order.invoiceId || order.id}`;
    } else if (resolvedPackageId) {
      const pkg = await prisma.packagePrice.findFirst({
        where: { id: resolvedPackageId, ispId, isDeleted: false },
        include: { packagePlanDetails: { select: { planName: true } } }
      });
      if (!pkg) {
        return res.status(404).json({ success: false, error: 'Selected package not found.' });
      }
      if (!resolvedAmount) {
        const renewPrice = pkg.renewAmountWithTax !== null && pkg.renewAmountWithTax !== undefined
          ? Number(pkg.renewAmountWithTax)
          : Number(pkg.price || 0);
        const initialPrice = pkg.initialTotalWithTax !== null && pkg.initialTotalWithTax !== undefined
          ? Number(pkg.initialTotalWithTax)
          : Number(pkg.price || 0);
        resolvedAmount = customer.isRechargeable ? renewPrice : initialPrice;
      }
      resolvedDesc = resolvedDesc || `${pkg.packagePlanDetails?.planName || pkg.packageName || 'Package'} (${pkg.packageDuration || ''})`;
    }

    if (!resolvedAmount || resolvedAmount <= 0) {
      return res.status(400).json({ success: false, error: 'Payable amount must be greater than 0.' });
    }

    const client = await NepalPayQrClient.create(ispId);
    const traceId = `NPQR${ispId}${Date.now().toString(36).toUpperCase()}${Math.floor(100 + Math.random() * 900)}`;
    const billNumber = String(
      bodyBillNumber ||
      (resolvedOrderId ? `ORD-${resolvedOrderId}` : `CUST-${customer.customerUniqueId || customer.id}`)
    ).slice(0, 40);

    const qrResult = await client.generateDynamicQr({
      amount: resolvedAmount,
      billNumber,
      traceId,
      description: resolvedDesc
    });

    await prisma.$executeRawUnsafe(
      `INSERT INTO \`nepalpay_qr_transactions\`
        (ispId, customerId, orderId, packagePriceId, traceId, billNumber, amount, status, qrString, createdById)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      ispId,
      customerId,
      resolvedOrderId,
      resolvedPackageId,
      qrResult.traceId,
      billNumber,
      qrResult.amount,
      qrResult.qrString,
      req.user?.id ? Number(req.user.id) : null
    );

    return res.json({
      success: true,
      data: {
        ...qrResult,
        customerId,
        orderId: resolvedOrderId,
        packageId: resolvedPackageId,
        description: resolvedDesc,
        status: 'PENDING'
      }
    });
  } catch (error) {
    console.error('[NEPALPAY_QR] generateDynamicQr error:', error.message);
    return res.status(400).json({ success: false, error: error.message });
  }
}

async function checkQrPaymentStatus(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const traceId = String(req.params.traceId || req.query.traceId || '').trim();
    if (!traceId) {
      return res.status(400).json({ success: false, error: 'traceId is required.' });
    }

    const rows = await prisma.$queryRawUnsafe(
      'SELECT * FROM `nepalpay_qr_transactions` WHERE traceId = ? AND ispId = ? LIMIT 1',
      traceId,
      ispId
    );
    const txn = rows?.[0];
    if (!txn) {
      return res.status(404).json({ success: false, error: 'NEPALPAY QR transaction not found.' });
    }

    if (String(txn.status).toUpperCase() === 'SUCCESS') {
      return res.json({
        success: true,
        data: {
          traceId: txn.traceId,
          status: 'SUCCESS',
          paymentRef: txn.paymentRef,
          completedOrderId: txn.completedOrderId,
          amount: Number(txn.amount)
        }
      });
    }

    const client = await NepalPayQrClient.create(ispId).catch(() => null);
    if (client) {
      const remote = await client.checkTransactionStatus({ traceId: txn.traceId, billNumber: txn.billNumber });
      if (remote.status === 'SUCCESS') {
        const finalized = await finalizeNepalPayTransaction(prisma, txn, {
          paymentRef: remote.paymentRef,
          rawPayload: remote.raw
        });
        return res.json({
          success: true,
          data: {
            traceId: txn.traceId,
            status: 'SUCCESS',
            paymentRef: remote.paymentRef || txn.traceId,
            completedOrderId: finalized.orderId,
            amount: Number(txn.amount)
          }
        });
      }
    }

    return res.json({
      success: true,
      data: {
        traceId: txn.traceId,
        status: txn.status,
        amount: Number(txn.amount)
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

async function confirmPaymentWebhook(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const payload = req.body || {};
    const traceId = String(
      payload.validationTraceId || payload.traceId || payload.paymentRef || payload.request_id || ''
    ).trim();
    const billNo = String(payload.merchantBillNo || '').trim();

    let rows = [];
    if (traceId) {
      rows = await prisma.$queryRawUnsafe(
        'SELECT * FROM `nepalpay_qr_transactions` WHERE traceId = ? LIMIT 1',
        traceId
      );
    }
    if ((!rows || rows.length === 0) && billNo) {
      rows = await prisma.$queryRawUnsafe(
        'SELECT * FROM `nepalpay_qr_transactions` WHERE billNumber = ? ORDER BY id DESC LIMIT 1',
        billNo
      );
    }

    const txn = rows?.[0];
    if (!txn) {
      return res.status(404).json({ status: 'FAILED', message: 'Transaction not found' });
    }

    const finalized = await finalizeNepalPayTransaction(prisma, txn, {
      paymentRef: payload.paymentRef || payload.sessionNo || txn.traceId,
      payerMobile: payload.payerMobileNumber || null,
      rawPayload: payload
    });

    return res.json({
      status: 'SUCCESS',
      message: 'Payment confirmed',
      merchantBillNo: txn.billNumber,
      paymentRef: payload.paymentRef || txn.traceId,
      orderId: finalized.orderId
    });
  } catch (error) {
    console.error('[NEPALPAY_QR] confirmPaymentWebhook error:', error.message);
    return res.status(500).json({ status: 'FAILED', message: error.message });
  }
}

async function markQrPaymentPaid(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const { traceId, paymentRef } = req.body || {};
    if (!traceId) {
      return res.status(400).json({ success: false, error: 'traceId is required.' });
    }

    const rows = await prisma.$queryRawUnsafe(
      'SELECT * FROM `nepalpay_qr_transactions` WHERE traceId = ? AND ispId = ? LIMIT 1',
      String(traceId).trim(),
      ispId
    );
    const txn = rows?.[0];
    if (!txn) {
      return res.status(404).json({ success: false, error: 'Transaction not found.' });
    }

    const finalized = await finalizeNepalPayTransaction(prisma, txn, {
      paymentRef: paymentRef || `MANUAL-${txn.traceId}`,
      rawPayload: { manualConfirmedBy: req.user?.id || null }
    });

    return res.json({
      success: true,
      data: {
        traceId: txn.traceId,
        status: 'SUCCESS',
        completedOrderId: finalized.orderId
      }
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

async function listTransactions(req, res) {
  const prisma = req.prisma;
  try {
    await ensureNepalPaySchema(prisma);
    const ispId = Number(req.ispId);
    const rows = await prisma.$queryRawUnsafe(
      `SELECT t.id, t.customerId, t.orderId, t.packagePriceId, t.traceId, t.billNumber, t.amount, t.status, t.paymentRef, t.payerMobile, t.completedOrderId, t.paidAt, t.createdAt,
              c.customerUniqueId, c.firstName, c.lastName
       FROM \`nepalpay_qr_transactions\` t
       LEFT JOIN \`Customer\` c ON c.id = t.customerId
       WHERE t.ispId = ?
       ORDER BY t.id DESC
       LIMIT 200`,
      ispId
    );
    return res.json({ success: true, data: rows || [] });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
}

module.exports = {
  getNepalPayStatus,
  generateDynamicQr,
  checkQrPaymentStatus,
  confirmPaymentWebhook,
  markQrPaymentPaid,
  listTransactions
};
