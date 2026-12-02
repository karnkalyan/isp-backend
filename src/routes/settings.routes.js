const express = require('express');
const router = express.Router();
const settingsController = require('../controllers/settings.controller');
const isAuthenticated = require('../middlewares/isAuthenticated');
const checkPermission = require('../middlewares/checkPermission');
const {
    ensureNotificationEventSchema,
    seedDefaultRulesIfEmpty,
    runScheduledNotificationEvents
} = require('../services/notificationEvents.service');

module.exports = (prisma) => {
    const auth = isAuthenticated(prisma);

    router.get('/', auth, checkPermission('settings_read'), settingsController.getSettings);
    router.get('/notification-events', auth, checkPermission('settings_read'), async (req, res) => {
        try {
            await seedDefaultRulesIfEmpty(req.prisma, req.ispId);
            const rows = await req.prisma.$queryRawUnsafe(
                'SELECT * FROM `notification_event_rules` WHERE ispId = ? ORDER BY id ASC',
                Number(req.ispId)
            );
            res.json({ success: true, data: rows || [] });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.post('/notification-events', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            await ensureNotificationEventSchema(req.prisma);
            const { name, eventKey, daysOffset = 0, sendSms = true, sendEmail = false, smsTemplate = '', emailSubject = '', emailTemplate = '', isActive = true } = req.body || {};
            if (!name || !eventKey) return res.status(400).json({ success: false, error: 'name and eventKey are required' });
            await req.prisma.$executeRawUnsafe(
                `INSERT INTO \`notification_event_rules\` (ispId, name, eventKey, daysOffset, sendSms, sendEmail, smsTemplate, emailSubject, emailTemplate, isActive)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                Number(req.ispId), String(name).trim(), String(eventKey).trim(), Number(daysOffset) || 0,
                sendSms ? 1 : 0, sendEmail ? 1 : 0, smsTemplate, emailSubject, emailTemplate, isActive ? 1 : 0
            );
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.put('/notification-events/:id', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            await ensureNotificationEventSchema(req.prisma);
            const id = Number(req.params.id);
            const { name, eventKey, daysOffset = 0, sendSms = true, sendEmail = false, smsTemplate = '', emailSubject = '', emailTemplate = '', isActive = true } = req.body || {};
            await req.prisma.$executeRawUnsafe(
                `UPDATE \`notification_event_rules\`
                 SET name = ?, eventKey = ?, daysOffset = ?, sendSms = ?, sendEmail = ?, smsTemplate = ?, emailSubject = ?, emailTemplate = ?, isActive = ?
                 WHERE id = ? AND ispId = ?`,
                String(name).trim(), String(eventKey).trim(), Number(daysOffset) || 0,
                sendSms ? 1 : 0, sendEmail ? 1 : 0, smsTemplate, emailSubject, emailTemplate, isActive ? 1 : 0,
                id, Number(req.ispId)
            );
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.delete('/notification-events/:id', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            await ensureNotificationEventSchema(req.prisma);
            await req.prisma.$executeRawUnsafe(
                'DELETE FROM `notification_event_rules` WHERE id = ? AND ispId = ?',
                Number(req.params.id), Number(req.ispId)
            );
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.post('/notification-events/run', auth, checkPermission('settings_update'), async (req, res) => {
        try {
            const summary = await runScheduledNotificationEvents(req.prisma, req.ispId);
            res.json({ success: true, data: summary });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.get('/notification-events/logs', auth, checkPermission('settings_read'), async (req, res) => {
        try {
            await ensureNotificationEventSchema(req.prisma);
            const customerId = req.query.customerId ? Number(req.query.customerId) : null;
            const channel = req.query.channel ? String(req.query.channel).toUpperCase() : null;
            const params = [Number(req.ispId)];
            let where = 'l.ispId = ?';
            if (customerId) { where += ' AND l.customerId = ?'; params.push(customerId); }
            if (channel) { where += ' AND l.channel = ?'; params.push(channel); }
            const rows = await req.prisma.$queryRawUnsafe(
                `SELECT l.*, c.customerUniqueId, ld.firstName, ld.lastName
                 FROM \`customer_notification_logs\` l
                 LEFT JOIN \`Customer\` c ON c.id = l.customerId
                 LEFT JOIN \`Lead\` ld ON ld.id = c.leadId
                 WHERE ${where}
                 ORDER BY l.id DESC
                 LIMIT 200`,
                ...params
            );
            res.json({ success: true, data: rows || [] });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
    router.get('/radius-pools', auth, checkPermission('settings_read'), settingsController.listRadiusPools);
    router.post('/radius-pools', auth, checkPermission('settings_update'), settingsController.upsertRadiusPool);
    router.delete('/radius-pools/:value', auth, checkPermission('settings_update'), settingsController.deleteRadiusPool);
    router.post('/esewa/base64', auth, checkPermission('settings_update'), settingsController.generateEsewaBase64);
    router.get('/esewa/config', auth, checkPermission('settings_read'), settingsController.getEsewaConfiguration);
    router.put('/esewa/config', auth, checkPermission('settings_update'), settingsController.saveEsewaConfiguration);
    router.get('/khalti/config', auth, checkPermission('settings_read'), settingsController.getKhaltiConfiguration);
    router.put('/khalti/config', auth, checkPermission('settings_update'), settingsController.saveKhaltiConfiguration);
    router.get('/externalpayment/config', auth, checkPermission('settings_read'), settingsController.getExternalPaymentConfiguration);
    router.put('/externalpayment/config', auth, checkPermission('settings_update'), settingsController.saveExternalPaymentConfiguration);
    router.post('/', auth, checkPermission('settings_update'), settingsController.updateSetting);
    router.post('/batch', auth, checkPermission('settings_update'), settingsController.batchUpdateSettings);

    return router;
};
