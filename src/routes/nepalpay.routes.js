const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const {
  getNepalPayStatus,
  generateDynamicQr,
  checkQrPaymentStatus,
  confirmPaymentWebhook,
  markQrPaymentPaid,
  listTransactions
} = require('../controllers/nepalpay.controller');

module.exports = (prisma) => {
  const router = express.Router();

  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  // NCHL NEPALPAY QR Payment Confirmation webhook
  router.post('/confirm-payment', confirmPaymentWebhook);

  // Authenticated customer & staff endpoints
  router.get('/status', isAuthenticated(prisma), getNepalPayStatus);
  router.post('/dynamic-qr', isAuthenticated(prisma), generateDynamicQr);
  router.get('/status/:traceId', isAuthenticated(prisma), checkQrPaymentStatus);

  // Staff endpoints
  router.post('/mark-paid', isAuthenticated(prisma), checkPermission('billing_update'), markQrPaymentPaid);
  router.get('/transactions', isAuthenticated(prisma), checkPermission('services_read'), listTransactions);

  return router;
};
