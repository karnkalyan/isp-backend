const { matchesPermissionCandidate } = require('../utils/permissionHelper');

function isReadOnlyPermission(permissionName = '') {
    const p = String(permissionName || '').trim().toLowerCase();
    if (!p || p.startsWith('nav_') || p.startsWith('tab_')) return false;
    return (
        p.endsWith('_read') ||
        p.endsWith('_read_self') ||
        p.endsWith('_view') ||
        p.endsWith('_list') ||
        p === 'dashboard_view' ||
        p === 'reports_read' ||
        p === 'audit_log_read'
    );
}

module.exports = function checkPermission(permissionName) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(403).json({ message: 'Access denied: User authentication incomplete or invalid' });
        }

        const roleName = (req.user.role || '').toLowerCase();
        if (
            roleName === 'administrator' ||
            roleName === 'admin' ||
            roleName === 'super admin' ||
            roleName === 'superadmin' ||
            roleName === 'isp_admin' ||
            roleName === 'isp admin'
        ) {
            return next();
        }

        const userPermissions = Array.isArray(req.user.permissions) ? req.user.permissions : [];
        const deniedPermissions = Array.isArray(req.user.deniedPermissions) ? req.user.deniedPermissions : [];
        const isExplicitlyDenied = deniedPermissions.includes(permissionName) || deniedPermissions.includes(permissionName.toLowerCase());

        // System Setting: Default Read Permissions for all non-customer roles (unless explicitly revoked for this user)
        if (!isExplicitlyDenied && req.defaultReadPermissions === true && roleName !== 'customer' && isReadOnlyPermission(permissionName)) {
            return next();
        }

        const hasPermission = matchesPermissionCandidate(userPermissions, deniedPermissions, permissionName);

        if (!hasPermission) {
            console.warn(`[checkPermission] Access Denied (${req.method} ${req.originalUrl}) for ${req.user.email} (Role: ${req.user.role}). Required: ${permissionName}. User has:`, userPermissions);
            return res.status(403).json({
                message: `Access Denied: Missing required permission '${permissionName}'`,
                requiredPermission: permissionName
            });
        }

        next();
    };
};