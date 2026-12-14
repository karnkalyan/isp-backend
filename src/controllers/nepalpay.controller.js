const { NepalPayQrClient } = require('../services/nepalpay.service');
const { syncCustomerRadius: radiusSync } = require('../utils/customerRadiusHelper');
const { calculateExpiryWithGraceDeduction } = require('../utils/dateHelper');
const { allocateNextBranchInvoiceNumber } = require('../utils/invoiceNumberHelper');

// Table nepalpay_qr_transactions is managed declaratively via prisma/schema.prisma (NepalPayQrTransaction)

async function resolveFiscalYearId(prisma, ispId) {
  const now = new Date();
  const active = await prisma.fiscalYear.findFirst({
    where: {
      ispId: Number(ispId),
      isEnabled: true,
      startDate: { lte: now },
      endDate: { gte: now }
    },
    orderBy: [{ startDate: 'desc' }]
  });
  if (active) return active.id;
  const fallback = await prisma.fiscalYear.findFirst({
    where: { ispId: Number(ispId), isEnabled: true },
    orderBy: [{ startDate: 'desc' }]
  });
  return fallback?.id || null;
}

async function resolveNepalPayMethodId(prisma, ispId) {
  const existing = await prisma.billingPaymentMethod.findFirst({
    where: {
      ispId: Number(ispId),
      isEnabled: true,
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
    const order = await prisma.customerOrderManagement.findUnique({ where: { id: completedOrderId } });
    if (order && !order.isPaid) {
      await prisma.customerOrderManagement.update({
        where: { id: completedOrderId },
        data: {
          isPaid: true,
          paymentId: paymentRef || txnRow.traceId,
          paymentMethodId: paymentMethodId || order.paymentMethodId,
          updatedAt: new Date()
        }
      });
    }
  } else {
    // Renewal / Package payment
    const pkgId = txnRow.packagePriceId ? Number(txnRow.packagePriceId) : (customer.subscribedPkgId || customer.assignedPkg);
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
        currentSub?.graceDaysBalance || 0,
        now
      );

      let activeSubId;
      if (currentSub) {
        await prisma.customerSubscription.update({
          where: { id: currentSub.id },
          data: {
            package: pkgPrice.id,
            planStart: baseStart,
            planEnd: newEndDate,
            isActive: true,
            isTrial: false,
            graceDaysBalance: Math.max(0, Number(currentSub.graceDaysBalance || 0) - Number(deductedGraceDays || 0))
          }
        });
        activeSubId = currentSub.id;
      } else {
        const createdSub = await prisma.customerSubscription.create({
          data: {
            customerId,
            package: pkgPrice.id,
            planStart: baseStart,
            planEnd: newEndDate,
            isActive: true,
            isTrial: false,
            isInvoicing: true
          }
        });
        activeSubId = createdSub.id;
      }

      const fiscalYearId = await resolveFiscalYearId(prisma, ispId);
      const allocated = await allocateNextBranchInvoiceNumber(prisma, {
        ispId,
        customerId,
        fiscalYearId
      });
      const planTitle = pkgPrice.packagePlanDetails?.planName || pkgPrice.packageName || 'Internet Package';
      const order = await prisma.customerOrderManagement.create({
        data: {
          customerId,
          subscriptionId: activeSubId,
          package: pkgPrice.id,
          fiscalYearId: allocated.fiscalYearId || fiscalYearId || undefined,
          ...(allocated.invoiceId ? { invoiceId: allocated.invoiceId } : {}),
          totalAmount: amount,
          isPaid: true,
          isActive: true,
          paymentId: paymentRef || txnRow.traceId,
          paymentMethodId: paymentMethodId || undefined,
          orderDate: now,
          packageStart: baseStart,
          packageEnd: newEndDate,
          items: {
            create: [
              {
                itemName: `Internet (${planTitle} - ${pkgPrice.packageDuration || '1 Month'})`,
                referenceId: pkgPrice.referenceId || 'INT-INT',
                itemPrice: amount
              }
            ]
          }
        }
      });
      completedOrderId = order.id;

      await prisma.customer.update({
        where: { id: customerId },
        data: {
          status: 'ACTIVE',
          subscribedPkgId: pkgPrice.id,
          isRechargeable: true
        }
      });

      await radiusSync(prisma, customerId, { forceEnable: true }).catch((e) => {
        console.warn('[NEPALPAY_QR] radiusSync warning:', e.message);
      });
    }
  }

  await prisma.nepalPayQrTransaction.update({
    where: { id: Number(txnRow.id) },
    data: {
      status: 'SUCCESS',
      paymentRef: paymentRef || txnRow.traceId,
      payerMobile: payerMobile || null,
      rawPayload: rawPayload ? JSON.stringify(rawPayload) : null,
      completedOrderId,
      paidAt: new Date()
    }
  });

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
      const order = await prisma.customerOrderManagement.findFirst({
        where: { id: resolvedOrderId, customerId, isDeleted: false }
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

    await prisma.nepalPayQrTransaction.create({
      data: {
        ispId,
        customerId,
        orderId: resolvedOrderId,
        packagePriceId: resolvedPackageId,
        traceId: qrResult.traceId,
        billNumber,
        amount: qrResult.amount,
        status: 'PENDING',
        qrString: qrResult.qrString,
        createdById: req.user?.id ? Number(req.user.id) : null
      }
    });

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
    const ispId = Number(req.ispId);
    const traceId = String(req.params.traceId || req.query.traceId || '').trim();
    if (!traceId) {
      return res.status(400).json({ success: false, error: 'traceId is required.' });
    }

    const txn = await prisma.nepalPayQrTransaction.findFirst({
      where: { traceId, ispId }
    });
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
    const payload = req.body || {};
    const traceId = String(
      payload.validationTraceId || payload.traceId || payload.paymentRef || payload.request_id || ''
    ).trim();
    const billNo = String(payload.merchantBillNo || '').trim();

    let txn = null;
    if (traceId) {
      txn = await prisma.nepalPayQrTransaction.findUnique({ where: { traceId } });
    }
    if (!txn && billNo) {
      txn = await prisma.nepalPayQrTransaction.findFirst({
        where: { billNumber: billNo },
        orderBy: { id: 'desc' }
      });
    }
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
    const ispId = Number(req.ispId);
    const { traceId, paymentRef } = req.body || {};
    if (!traceId) {
      return res.status(400).json({ success: false, error: 'traceId is required.' });
    }

    const txn = await prisma.nepalPayQrTransaction.findFirst({
      where: { traceId: String(traceId).trim(), ispId }
    });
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
    const ispId = Number(req.ispId);
    const txns = await prisma.nepalPayQrTransaction.findMany({
      where: { ispId },
      orderBy: { id: 'desc' },
      take: 200
    });
    const custIds = [...new Set(txns.map((t) => t.customerId).filter(Boolean))];
    const customers = custIds.length
      ? await prisma.customer.findMany({
          where: { id: { in: custIds } },
          select: { id: true, customerUniqueId: true, lead: { select: { firstName: true, lastName: true } } }
        })
      : [];
    const custMap = new Map(customers.map((c) => [c.id, c]));
    const data = txns.map((t) => {
      const c = custMap.get(t.customerId);
      return {
        ...t,
        amount: Number(t.amount || 0),
        customerUniqueId: c?.customerUniqueId || null,
        firstName: c?.lead?.firstName || null,
        lastName: c?.lead?.lastName || null
      };
    });
    return res.json({ success: true, data });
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
