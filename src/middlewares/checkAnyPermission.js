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

module.exports = function checkAnyPermission(permissionNames = []) {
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

        // System Setting: Default Read Permissions for all non-customer roles
        if (
            req.defaultReadPermissions === true &&
            roleName !== 'customer' &&
            permissionNames.some((permission) => isReadOnlyPermission(permission))
        ) {
            return next();
        }

        const userPermissions = Array.isArray(req.user.permissions) ? req.user.permissions : [];
        const hasPermission = permissionNames.some(permission => 
            userPermissions.includes(permission) || 
            userPermissions.includes(permission.toLowerCase()) ||
            userPermissions.includes(permission.replace(/s_/, '_')) ||
            userPermissions.includes(permission.replace(/_plans_/, '_plan_')) ||
            userPermissions.includes(permission.replace(/_packages_/, '_package_'))
        );

        if (!hasPermission) {
            console.warn(`[checkAnyPermission] Access Denied (${req.method} ${req.originalUrl}) for ${req.user.email} (Role: ${req.user.role}). Required one of: ${permissionNames.join(', ')}. User has:`, userPermissions);
            return res.status(403).json({
                message: `Access Denied: Missing one of required permissions [${permissionNames.join(', ')}]`,
                requiredPermissions: permissionNames
            });
        }

        next();
    };
};
