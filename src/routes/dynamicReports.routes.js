const express = require('express');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkAnyPermission = require('../middlewares/checkAnyPermission');
const controller = require('../controllers/dynamicReports.controller');
const { getStoredCustomizationCached } = require('../controllers/platformCustomization.controller');

function checkCustomReportsAccess(prisma) {
  return async (req, res, next) => {
    if (req.user?.isPlatformSuperAdmin) return next();
    try {
      const cfg = await getStoredCustomizationCached(prisma, req.ispId);
      if (Array.isArray(cfg?.hiddenPages) && cfg.hiddenPages.includes('/reports/custom')) {
        return res.status(403).json({ error: 'Dynamic Custom Reports page has been disabled by Platform Setup.' });
      }
      const fmt = String(req.query?.format || '').toLowerCase();
      if (fmt && fmt !== 'json') {
        const disabledPerms = new Set((cfg?.disabledPermissions || []).map((p) => String(p).toLowerCase()));
        if (disabledPerms.has('export_data')) {
          return res.status(403).json({ error: 'Data export has been disabled by Platform Setup.' });
        }
      }
    } catch (_) {}
    return next();
  };
}

module.exports = (prisma) => {
  const router = express.Router();
  const auth = isAuthenticated(prisma);
  const canViewReports = checkAnyPermission(['nav_reports_general', 'nav_reports_invoices', 'nav_reports_collection', 'reports_read']);
  const guard = checkCustomReportsAccess(prisma);

  router.get('/metadata', auth, canViewReports, guard, controller.getMetadata);
  router.get('/templates', auth, canViewReports, guard, controller.listTemplates);
  router.post('/templates', auth, controller.createTemplate);
  router.put('/templates/:id', auth, controller.updateTemplate);
  router.delete('/templates/:id', auth, controller.deleteTemplate);
  router.post('/execute', auth, controller.executeAdHoc);
  router.get('/templates/:id/run', auth, canViewReports, guard, controller.runTemplate);

  return router;
};
