const { logAudit } = require('../utils/auditLogger');

async function getRoles(req, res, next) {
  try {
    const roles = await req.prisma.role.findMany({
      select: {
        id: true,
        name: true,
        isActive: true,
        users: {
          where: {
            isDeleted: false,
          },
          select: {
            id: true,
          },
        },
        createdAt: true,
        updatedAt: true,
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    const result = roles.map(role => ({
      id: role.id,
      name: role.name,
      isActive: role.isActive,
      description: `${role.name} role with specific permissions`,
      totalUsers: role.users.length,
      isSystem: ['Administrator', 'Manager', 'Support Agent', 'Billing Clerk', 'Customer'].includes(role.name),
      createdAt: role.createdAt,
      updatedAt: role.updatedAt
    }));

    res.json(result);
  } catch (err) {
    next(err);
  }
}

async function createRole(req, res, next) {
  try {
    const { name } = req.body;

    // Validate input
    if (!name) {
      return res.status(400).json({ message: 'Role name is required' });
    }

    // Check if role already exists
    const existingRole = await req.prisma.role.findUnique({
      where: { name }
    });

    if (existingRole) {
      return res.status(400).json({ message: 'Role already exists' });
    }

    // Create role
    const role = await req.prisma.role.create({
      data: {
        name,
        isActive: true
      }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_CREATE', { id: role.id, name: role.name }, req);

    res.status(201).json({
      success: true,
      message: 'Role created successfully',
      data: {
        id: role.id,
        name: role.name,
        isActive: true,
        totalUsers: 0,
        isSystem: false
      }
    });
  } catch (err) {
    next(err);
  }
}

async function updateRole(req, res, next) {
  try {
    const { id } = req.params;
    const { name, isActive } = req.body;

    // Check if role exists
    const existingRole = await req.prisma.role.findUnique({
      where: { id: parseInt(id) }
    });

    if (!existingRole) {
      return res.status(404).json({ message: 'Role not found' });
    }

    // Check if name is being changed and if it already exists
    if (name && name !== existingRole.name) {
      const roleWithSameName = await req.prisma.role.findUnique({
        where: { name }
      });
      
      if (roleWithSameName) {
        return res.status(400).json({ message: 'Role name already exists' });
      }
    }

    // Update role
    const updatedRole = await req.prisma.role.update({
      where: { id: parseInt(id) },
      data: {
        name: name || existingRole.name,
        isActive: isActive !== undefined ? Boolean(isActive) : existingRole.isActive
      },
      include: {
        users: {
          select: {
            id: true
          }
        }
      }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_UPDATE', { id: updatedRole.id, name: updatedRole.name, isActive: updatedRole.isActive }, req);

    res.json({
      success: true,
      message: 'Role updated successfully',
      data: {
        id: updatedRole.id,
        name: updatedRole.name,
        isActive: updatedRole.isActive,
        description: `${updatedRole.name} role with specific permissions`,
        totalUsers: updatedRole.users.length
      }
    });
  } catch (err) {
    next(err);
  }
}

async function deleteRole(req, res, next) {
  try {
    const { id } = req.params;

    // Check if role exists
    const role = await req.prisma.role.findUnique({
      where: { id: parseInt(id) },
      include: {
        users: {
          where: {
            isDeleted: false
          }
        }
      }
    });

    if (!role) {
      return res.status(404).json({ message: 'Role not found' });
    }

    // Check if role is a system role
    const systemRoles = ['Administrator', 'Manager', 'Support Agent', 'Billing Clerk', 'Customer'];
    if (systemRoles.includes(role.name)) {
      return res.status(400).json({ 
        success: false,
        message: 'System roles cannot be deleted' 
      });
    }

    // Check if role has users assigned
    if (role.users.length > 0) {
      return res.status(400).json({ 
        success: false,
        message: 'Cannot delete role with assigned users. Please reassign users first.' 
      });
    }

    // Delete role
    await req.prisma.role.delete({
      where: { id: parseInt(id) }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_DELETE', { id, name: role.name }, req);

    res.json({ 
      success: true,
      message: 'Role deleted successfully' 
    });
  } catch (err) {
    next(err);
  }
}

const UI_PERMISSION_DEFINITIONS = [
  { name: 'dashboard_overview', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_realtime', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_settings', menuName: 'dashboard', legacy: ['settings_read'] },
  { name: 'dashboard_customer', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_finance', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_nas', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_today', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_main', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'dashboard_system_info', menuName: 'dashboard', legacy: ['dashboard_view'] },
  { name: 'customers_list', menuName: 'customers', legacy: ['customer_read'] },
  { name: 'customers_create', menuName: 'customers', legacy: ['customer_create'] },
  { name: 'leads_manage', menuName: 'leads', legacy: ['lead_read'] },
  { name: 'inventory_assigned', menuName: 'inventory', legacy: [] },
  { name: 'tasks_manage', menuName: 'tasks', legacy: ['tasks_read', 'tasks_read_self'] },
  { name: 'tickets_manage', menuName: 'tickets', legacy: ['tickets_read', 'tickets_read_self'] },
  { name: 'radius_disconnect', menuName: 'radius', legacy: ['settings_read', 'settings_update'] },
  { name: 'communication_messaging', menuName: 'communication', legacy: [] },
  { name: 'communication_notifications', menuName: 'communication', legacy: [] },
  { name: 'communication_sms_campaigns', menuName: 'communication', legacy: [] },
  { name: 'communication_notices', menuName: 'communication', legacy: [] },
  { name: 'communication_webmail', menuName: 'communication', legacy: [] },
  { name: 'customer_types_read', menuName: 'customer_types', legacy: ['settings_read'] },
  { name: 'customer_types_create', menuName: 'customer_types', legacy: ['settings_update'] },
  { name: 'customer_types_update', menuName: 'customer_types', legacy: ['settings_update'] },
  { name: 'customer_types_delete', menuName: 'customer_types', legacy: ['settings_update'] },
  { name: 'nav_yeastar', menuName: 'sidebar_visibility', legacy: [] },

  // Special Permissions - Customer Module
  { name: 'customer_detail_limited', menuName: 'special_customer', legacy: [] },
  { name: 'customer_display_activity_logs', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_hide_list_by_default', menuName: 'special_customer', legacy: [] },
  { name: 'customer_view_online_count', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_disable_excel_export_report', menuName: 'special_customer', legacy: [] },
  { name: 'customer_disable_excel_export_finance', menuName: 'special_customer', legacy: [] },
  { name: 'customer_disable_add', menuName: 'special_customer', legacy: [] },
  { name: 'customer_change_username', menuName: 'special_customer', legacy: ['customer_update'] },
  { name: 'customer_change_mobile', menuName: 'special_customer', legacy: ['customer_update'] },
  { name: 'customer_document_view', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_document_manage', menuName: 'special_customer', legacy: ['customer_update'] },
  { name: 'customer_mobile_export', menuName: 'special_customer', legacy: ['customer_read'] },
  { name: 'customer_convert_lead', menuName: 'special_customer', legacy: ['lead_update'] },

  // Special Permissions - Customer Technical & Subscription
  { name: 'customer_lock_mac1', menuName: 'special_technical', legacy: ['customer_update'] },
  { name: 'customer_lock_mac2', menuName: 'special_technical', legacy: ['customer_update'] },
  { name: 'customer_disable_network_edit', menuName: 'special_technical', legacy: [] },
  { name: 'customer_disable_add_olt', menuName: 'special_technical', legacy: [] },
  { name: 'customer_disable_delete_onu', menuName: 'special_technical', legacy: [] },
  { name: 'customer_make_nas_offline', menuName: 'special_technical', legacy: ['customer_update'] },
  { name: 'sub_renew', menuName: 'special_subscription', legacy: ['billing_update', 'customer_update'] },
  { name: 'sub_disable_renew', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_normal_grace', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_grace_topup', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_update_free_period', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_revert_cancel_invoice', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_change_end_date', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_quick_package_change', menuName: 'special_subscription', legacy: ['customer_update'] },
  { name: 'sub_add_bonus_days', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_hold_resume', menuName: 'special_subscription', legacy: ['customer_update'] },
  { name: 'sub_disable_update_invoice', menuName: 'special_subscription', legacy: [] },
  { name: 'sub_manual_invoice', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_update_receipt', menuName: 'special_subscription', legacy: ['billing_update'] },
  { name: 'sub_trial_period', menuName: 'special_subscription', legacy: ['customer_update'] },
  { name: 'sub_readonly', menuName: 'special_subscription', legacy: [] },

  // Special Permissions - Finance
  { name: 'finance_change_credit_to_paid', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_change_paid_to_credit', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_enable_discount_in_invoice', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_disable_remove_invoice_rows', menuName: 'special_finance', legacy: [] },
  { name: 'finance_adjust_amount', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_approve_for_gateway', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_add_payouts', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_approve_payouts', menuName: 'special_finance', legacy: ['billing_update'] },
  { name: 'finance_delete_payouts', menuName: 'special_finance', legacy: ['billing_delete'] },
  { name: 'finance_show_balance_header', menuName: 'special_finance', legacy: ['billing_read'] },
  { name: 'finance_request_approvals', menuName: 'special_finance', legacy: ['billing_update'] },

  // Special Permissions - Tickets, ACS, Inventory, Network, Workforce & Customer Tabs
  { name: 'ticket_read_write', menuName: 'special_tickets', legacy: ['tickets_manage'] },
  { name: 'ticket_delete', menuName: 'special_tickets', legacy: ['tickets_delete'] },
  { name: 'ticket_reassign', menuName: 'special_tickets', legacy: ['tickets_manage'] },
  { name: 'ticket_close', menuName: 'special_tickets', legacy: ['tickets_manage'] },
  { name: 'acs_readonly', menuName: 'special_acs', legacy: [] },
  { name: 'network_ssh_terminal', menuName: 'special_network', legacy: ['settings_update'] },
  { name: 'workforce_approve_ot', menuName: 'special_workforce', legacy: ['users_update'] },
  { name: 'workforce_view_ot', menuName: 'special_workforce', legacy: ['users_read'] },
  { name: 'tab_customer_overview', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_billing', menuName: 'customer_tabs', legacy: ['customer_read', 'billing_read'] },
  { name: 'tab_customer_devices', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_usage', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_realtime', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_documents', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_radius', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_nettv', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_support', menuName: 'customer_tabs', legacy: ['customer_read'] },
  { name: 'tab_customer_audit', menuName: 'customer_tabs', legacy: ['customer_read'] }
];

async function ensureUiPermissions(prisma) {
  const existing = await prisma.permission.findMany({
    where: { name: { in: UI_PERMISSION_DEFINITIONS.map(item => item.name) } },
    select: { name: true }
  });
  const existingNames = new Set(existing.map(item => item.name));
  const missing = UI_PERMISSION_DEFINITIONS.filter(item => !existingNames.has(item.name));
  if (missing.length === 0) return;

  await prisma.permission.createMany({
    data: missing.map(({ name, menuName }) => ({ name, menuName })),
    skipDuplicates: true
  });

  const createdPermissions = await prisma.permission.findMany({
    where: { name: { in: missing.map(item => item.name) } },
    select: { id: true, name: true }
  });
  const createdByName = new Map(createdPermissions.map(item => [item.name, item.id]));
  const roles = await prisma.role.findMany({
    include: { permissions: { select: { name: true } } }
  });

  for (const role of roles) {
    const legacyNames = new Set(role.permissions.map(permission => permission.name));
    const isAdministrator = role.name.toLowerCase().includes('administrator') || role.name.toLowerCase() === 'admin';
    const isFieldStaff = role.name.toLowerCase().includes('field staff');
    const permissionIds = missing
      .filter(definition =>
        isAdministrator ||
        definition.legacy.some(name => legacyNames.has(name)) ||
        (isFieldStaff && definition.name === 'inventory_assigned')
      )
      .map(definition => createdByName.get(definition.name))
      .filter(Boolean);

    if (permissionIds.length > 0) {
      await prisma.role.update({
        where: { id: role.id },
        data: { permissions: { connect: permissionIds.map(id => ({ id })) } }
      });
    }
  }
}

async function getPermissions(req, res, next) {
  try {
    await ensureUiPermissions(req.prisma);
    const permissions = await req.prisma.permission.findMany({
      select: {
        id: true,
        name: true,
        menuName: true,
        createdAt: true,
        updatedAt: true
      },
      orderBy: [
        { menuName: 'asc' },
        { name: 'asc' }
      ]
    });

    // Group permissions by menuName
    const groupedPermissions = permissions.reduce((acc, permission) => {
      const menuName = permission.menuName || 'Other';
      if (!acc[menuName]) {
        acc[menuName] = [];
      }
      acc[menuName].push({
        id: permission.id,
        name: permission.name,
        description: permission.name.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())
      });
      return acc;
    }, {});

    // Convert to array format
    const result = Object.keys(groupedPermissions).map(menuName => ({
      category: menuName,
      permissions: groupedPermissions[menuName]
    }));

    res.json({
      success: true,
      data: result
    });
  } catch (err) {
    next(err);
  }
}

async function getRolePermissions(req, res, next) {
  try {
    await ensureUiPermissions(req.prisma);
    const { id } = req.params;

    const role = await req.prisma.role.findUnique({
      where: { id: parseInt(id) },
      include: {
        permissions: {
          select: {
            id: true,
            name: true,
            menuName: true
          }
        }
      }
    });

    if (!role) {
      return res.status(404).json({ 
        success: false,
        message: 'Role not found' 
      });
    }

    // Return array of permission IDs for easy checking
    const permissionIds = role.permissions.map(p => p.id);
    
    // Also return grouped permissions for display
    const groupedPermissions = role.permissions.reduce((acc, permission) => {
      const menuName = permission.menuName || 'Other';
      if (!acc[menuName]) {
        acc[menuName] = [];
      }
      acc[menuName].push(permission);
      return acc;
    }, {});

    const categories = Object.keys(groupedPermissions).map(menuName => ({
      category: menuName,
      permissions: groupedPermissions[menuName]
    }));

    res.json({
      success: true,
      data: {
        roleId: role.id,
        roleName: role.name,
        permissions: role.permissions,
        permissionIds: permissionIds,
        categories: categories
      }
    });
  } catch (err) {
    next(err);
  }
}

async function updateRolePermissions(req, res, next) {
  try {
    const { id } = req.params;
    const { permissionIds } = req.body;

    if (!Array.isArray(permissionIds)) {
      return res.status(400).json({ 
        success: false,
        message: 'permissionIds must be an array' 
      });
    }

    // Check if role exists
    const role = await req.prisma.role.findUnique({
      where: { id: parseInt(id) }
    });

    if (!role) {
      return res.status(404).json({ 
        success: false,
        message: 'Role not found' 
      });
    }

    // Route-level UI permissions automatically include the underlying API
    // capabilities without coupling sibling sidebar selections together.
    const selected = await req.prisma.permission.findMany({
      where: { id: { in: permissionIds.map(pid => parseInt(pid)) } },
      select: { id: true, name: true }
    });
    const selectedNames = new Set(selected.map(permission => permission.name));
    const dependencyNames = UI_PERMISSION_DEFINITIONS
      .filter(definition => selectedNames.has(definition.name))
      .flatMap(definition => definition.legacy);
    const dependencies = dependencyNames.length
      ? await req.prisma.permission.findMany({
          where: { name: { in: [...new Set(dependencyNames)] } },
          select: { id: true }
        })
      : [];
    const expandedPermissionIds = [...new Set([
      ...permissionIds.map(pid => parseInt(pid)),
      ...dependencies.map(permission => permission.id)
    ])];

    // Update role permissions
    const updatedRole = await req.prisma.role.update({
      where: { id: parseInt(id) },
      data: {
        permissions: {
          set: expandedPermissionIds.map(pid => ({ id: pid }))
        }
      },
      include: {
        permissions: {
          select: {
            id: true,
            name: true,
            menuName: true
          }
        }
      }
    });

    await logAudit(req.prisma, req.user.id, 'ROLE_PERMISSIONS_UPDATE', { id, permissionIds: expandedPermissionIds }, req);

    const permissionIdsUpdated = updatedRole.permissions.map(p => p.id);

    res.json({
      success: true,
      message: 'Permissions updated successfully',
      data: {
        roleId: updatedRole.id,
        roleName: updatedRole.name,
        permissions: updatedRole.permissions,
        permissionIds: permissionIdsUpdated
      }
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getRoles,
  createRole,
  updateRole,
  deleteRole,
  getPermissions,
  getRolePermissions,
  updateRolePermissions
};
