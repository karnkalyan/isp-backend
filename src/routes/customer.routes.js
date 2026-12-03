// src/routes/customerRoutes.js
const express = require('express');
const {
  createCustomer,
  provisionCustomer,
  listCustomers,
  getCustomerById,
  updateCustomer,
  deleteCustomer,
  subscribePackage,
  changeUsername,
  changePackage,
  resetMac,
  handleFileUpload,
  getCustomerDocuments,
  downloadDocument,
  deleteDocument,
  uploadCustomerDocuments,
  getCustomerByPhoneNumber,
  getCustomerStatusSummary,
  getCustomerProfile,
  uploadCustomerProfilePhoto,
  changeOwnPortalPassword,
  listOwnReferrals,
  createOwnReferral,
  assertCustomerOwnsSerial,
  updateCustomerDevice,
  updateCustomerProvisioningStatus,
  deleteCustomerDevice,
  getCustomerRadiusAuthLogs,
  bindCustomerRadiusMac,
  changePortalPassword,
  changeConnectionUserPassword,
  reprovisionRadius,
  reprovisionNettv,
  syncNettv,
  reprovisionAccount,
  disconnectRadiusSession,
  listNasDevices,
  listActiveSessions,
  getSessionInfoForUser,
  disconnectLatestSession,
  disconnectAllSessions,
  disconnectBranchSessions,
  disconnectPoolSessions,
  disconnectFilteredCustomerSessions,
  disconnectBySessionId,
  checkUsernameAvailability
} = require('../controllers/customer.controller');

const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const { ServiceController } = require('../controllers/services.controller');
const ticketController = require('../controllers/ticket.controller');

module.exports = (prisma) => {
  const router = express.Router();
  const serviceController = new ServiceController(prisma);

  // Attach prisma client to req
  router.use((req, res, next) => {
    req.prisma = prisma;
    next();
  });

  // Apply isAuthenticated globally for customer routes
  router.use(isAuthenticated(prisma));

  router.get('/profile', getCustomerProfile);
  router.post('/profile/photo', handleFileUpload, uploadCustomerProfilePhoto);
  router.put('/profile/password', changeOwnPortalPassword);
  router.get('/profile/referrals', listOwnReferrals);
  router.post('/profile/referrals', createOwnReferral);

  router.get('/profile/genieacs/:serialNumber/deviceinfo', assertCustomerOwnsSerial, (req, res) => {
    res.set('Cache-Control', 'no-store');
    return serviceController.getGenieACSDeviceInfo(req, res);
  });
  router.get('/profile/genieacs/:serialNumber/waninfo', assertCustomerOwnsSerial, (req, res) => {
    res.set('Cache-Control', 'no-store');
    return serviceController.getGenieACSDeviceWanInfo(req, res);
  });
  router.get('/profile/genieacs/:serialNumber/wlaninfo', assertCustomerOwnsSerial, (req, res) => {
    res.set('Cache-Control', 'no-store');
    return serviceController.getGenieACSDeviceWlanInfo(req, res);
  });
  router.get('/profile/genieacs/:serialNumber/laninfo', assertCustomerOwnsSerial, (req, res) => {
    res.set('Cache-Control', 'no-store');
    return serviceController.getGenieACSDeviceLANInfo(req, res);
  });
  router.get('/profile/genieacs/:serialNumber/connected-devices-info', assertCustomerOwnsSerial, (req, res) => {
    res.set('Cache-Control', 'no-store');
    return serviceController.getGenieACSDeviceConnectedDevicesInfo(req, res);
  });
  router.post('/profile/genieacs/:serialNumber/update-wifi', assertCustomerOwnsSerial, (req, res) => {
    return serviceController.updateSpecificSSID(req, res);
  });
  router.post('/profile/genieacs/:serialNumber/ssid-operations', assertCustomerOwnsSerial, (req, res) => {
    return serviceController.enableDisableSSID(req, res);
  });
  router.post('/profile/genieacs/:serialNumber/reboot', assertCustomerOwnsSerial, (req, res) => {
    return serviceController.rebootGenieACSDevice(req, res);
  });
  router.get('/profile/radius/usage', (req, res) => {
    res.set('Cache-Control', 'no-store');
    return serviceController.getCustomerRadiusUsage(req, res);
  });
  router.post('/profile/tickets', ticketController.createTicket);

  // Customer CRUD endpoints
  router.post('/',
    checkAnyPermission(['customers_create', 'customer_create']),
    handleFileUpload,
    createCustomer
  );

  // New provision endpoint
  router.post('/:id/provision',
    checkPermission('customer_provision_services'),
    provisionCustomer
  );
  router.patch('/:id/provisioning-status', checkPermission('customer_provision_services'), updateCustomerProvisioningStatus);

  router.get('/', checkAnyPermission(['customer_read', 'customers_list', 'tasks_read_self', 'tasks_update']), listCustomers);
  router.get('/check-username', checkAnyPermission(['customer_create', 'customers_create', 'customer_read', 'customers_list', 'customer_change_username', 'customer_edit_profile', 'customer_provision_services']), checkUsernameAvailability);
  router.get('/summary', checkAnyPermission(['customer_read', 'customers_list']), getCustomerStatusSummary); // New endpoint
  router.post('/by-phone',
    checkAnyPermission(['customer_read', 'customers_list']),
    getCustomerByPhoneNumber
  );
  // Disconnect & Sessions Features must be declared before /:id.
  router.get('/nas-devices', checkAnyPermission(['nas_read', 'radius_disconnect']), listNasDevices);
  router.get('/sessions', checkAnyPermission(['customer_read', 'radius_disconnect']), listActiveSessions);
  router.get('/sessions/:username', checkAnyPermission(['customer_read', 'radius_disconnect']), getSessionInfoForUser);
  router.post('/disconnect/branch/:branchId/all', checkPermission('radius_disconnect'), disconnectBranchSessions);
  router.post('/disconnect/pool/:poolValue/all', checkPermission('radius_disconnect'), disconnectPoolSessions);
  router.post('/disconnect/filter/customers', checkPermission('radius_disconnect'), disconnectFilteredCustomerSessions);
  router.post('/disconnect/session/:sessionId', checkPermission('radius_disconnect'), disconnectBySessionId);
  router.post('/disconnect/:username/all', checkPermission('radius_disconnect'), disconnectAllSessions);
  router.post('/disconnect/:username', checkPermission('radius_disconnect'), disconnectLatestSession);
  router.get('/:id', checkAnyPermission(['customer_read', 'customers_list']), getCustomerById);
  router.get('/:id/radius/auth-logs', checkAnyPermission(['customer_read', 'customers_list', 'tab_customer_radius']), getCustomerRadiusAuthLogs);
  router.put('/:id/radius/bind-mac', checkPermission('customer_mac_reset'), bindCustomerRadiusMac);
  router.put('/:id', checkAnyPermission(['customer_edit_profile', 'customer_update', 'customer_change_branch']), updateCustomer);
  router.delete('/:id', checkPermission('customer_delete'), deleteCustomer);
  // Action endpoints
  router.put('/:id/username', checkPermission('customer_change_username'), changeUsername);
  router.put('/:id/portal-password', checkAnyPermission(['customer_change_radius_password', 'customer_edit_profile']), changePortalPassword);
  router.put('/:id/connection-users/:connectionUserId/password', checkPermission('customer_change_radius_password'), changeConnectionUserPassword);
  router.put('/:id/package', checkPermission('sub_quick_package_change'), changePackage);
  router.put('/:id/mac', checkPermission('customer_mac_reset'), resetMac);
  router.post('/:id/reprovision/radius', checkPermission('customer_reprovision_radius'), reprovisionRadius);
  router.post('/:id/reprovision/nettv', checkPermission('customer_reprovision_nettv'), reprovisionNettv);
  router.post('/:id/sync/nettv', checkPermission('customer_reprovision_nettv'), syncNettv);
  router.post('/:id/reprovision/account', checkPermission('customer_reprovision_account'), reprovisionAccount);
  router.post('/:id/disconnect-session', checkPermission('radius_disconnect'), disconnectRadiusSession);

  // Device endpoints
  router.put('/:id/devices/:deviceId', checkAnyPermission(['customer_edit_profile', 'customer_update']), updateCustomerDevice);
  router.delete('/:id/devices/:deviceId', checkAnyPermission(['customer_edit_profile', 'customer_update']), deleteCustomerDevice);

  // Package subscription
  router.post('/subscribe', checkAnyPermission(['sub_renew', 'customers_create', 'customer_create']), subscribePackage);

  // Document endpoints
  router.get('/:id/documents', checkPermission('customer_read'), getCustomerDocuments);
  router.post('/:id/documents',
    checkPermission('customer_update'),
    handleFileUpload,
    uploadCustomerDocuments
  );
  router.get('/:id/documents/:documentId/download',
    checkPermission('customer_read'),
    downloadDocument
  );
  router.delete('/:id/documents/:documentId',
    checkPermission('customer_delete'),
    deleteDocument
  );

  return router;
};
