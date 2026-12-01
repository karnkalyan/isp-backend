const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const { paymentGatewayAuth } = require('../middlewares/paymentGatewayAuth');
const {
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
  downloadPostmanCollection
} = require('../controllers/paymentGateway.controller');

module.exports = (prisma) => {
  const router = express.Router();

  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  // =========================================================================
  // A. UNIFIED EXTERNAL PAYMENT GATEWAY ROUTES (Same URL for all gateways!)
  //    Credential username automatically resolves ISP ID.
  // =========================================================================

  // 1. Access Token (eSewa-style + JSON + Refresh Token)
  router.post('/access-token', getAccessToken);
  router.post('/token', getAccessToken);
  router.post('/login', getAccessToken);

  // 2. Customer & Online Package Inquiry
  router.get('/inquiry/:request_id', paymentGatewayAuth, inquiry);
  router.post('/inquiry', paymentGatewayAuth, inquiry);

  // 3. Initiate Payment Session
  router.post('/initiate', paymentGatewayAuth, initiatePayment);

  // 4. Confirm / Validate / Execute Recharge & Renew
  router.post('/confirm', paymentGatewayAuth, confirmPayment);
  router.post('/payment', paymentGatewayAuth, confirmPayment);
  router.post('/recharge', paymentGatewayAuth, confirmPayment);
  router.post('/renew', paymentGatewayAuth, confirmPayment);

  // 5. Status Check & Validation
  router.post('/validate', paymentGatewayAuth, validateOrCheckStatus);
  router.post('/status', paymentGatewayAuth, validateOrCheckStatus);
  router.get('/status/:reference_code', paymentGatewayAuth, validateOrCheckStatus);

  // =========================================================================
  // B. PORTAL MULTI-CREDENTIAL MANAGEMENT ROUTES (Authenticated ISP Portal)
  // =========================================================================
  const portalRead = [isAuthenticated(prisma), checkAnyPermission(['services_read', 'settings_read', 'billing_read'])];
  const portalManage = [isAuthenticated(prisma), checkAnyPermission(['services_manage', 'settings_update', 'billing_update'])];

  router.get('/credentials', ...portalRead, listCredentials);
  router.post('/credentials', ...portalManage, createCredential);
  router.put('/credentials/:id', ...portalManage, updateCredential);
  router.post('/credentials/:id/ban', ...portalManage, banCredential);
  router.post('/credentials/:id/unban', ...portalManage, unbanCredential);
  router.delete('/credentials/:id', ...portalManage, deleteCredential);
  router.get('/transactions', ...portalRead, listGatewaySessions);
  router.get('/postman', ...portalRead, downloadPostmanCollection);

  return router;
};
