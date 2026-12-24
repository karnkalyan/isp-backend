const { ensureFinanceSchemaOnce } = require('../utils/ensureFinanceSchema');
const { logAudit } = require('../utils/auditLogger');

const DEFAULT_CONFIG = {
  hiddenMenus: [],
  hiddenSubmenus: [],
  hiddenPages: [],
  renamedMenus: {},
  renamedSubmenus: {},
  pageContentOverrides: {},
  serviceLabels: {},
  permittedPageItems: {}
};

function normalizeConfig(rawConfig, serviceNameOverride = null) {
  let parsed = {};
  if (rawConfig && typeof rawConfig === 'string') {
    try {
      parsed = JSON.parse(rawConfig);
    } catch {
      parsed = {};
    }
  } else if (rawConfig && typeof rawConfig === 'object') {
    parsed = rawConfig;
  }

  return {
    serviceNameOverride: serviceNameOverride ? String(serviceNameOverride).trim() : null,
    hiddenMenus: Array.isArray(parsed.hiddenMenus) ? [...new Set(parsed.hiddenMenus.map(String))] : [],
    hiddenSubmenus: Array.isArray(parsed.hiddenSubmenus) ? [...new Set(parsed.hiddenSubmenus.map(String))] : [],
    hiddenPages: Array.isArray(parsed.hiddenPages) ? [...new Set(parsed.hiddenPages.map(String))] : [],
    renamedMenus: parsed.renamedMenus && typeof parsed.renamedMenus === 'object' ? parsed.renamedMenus : {},
    renamedSubmenus: parsed.renamedSubmenus && typeof parsed.renamedSubmenus === 'object' ? parsed.renamedSubmenus : {},
    pageContentOverrides: parsed.pageContentOverrides && typeof parsed.pageContentOverrides === 'object' ? parsed.pageContentOverrides : {},
    serviceLabels: parsed.serviceLabels && typeof parsed.serviceLabels === 'object' ? parsed.serviceLabels : {},
    permittedPageItems: parsed.permittedPageItems && typeof parsed.permittedPageItems === 'object' ? parsed.permittedPageItems : {}
  };
}

async function getStoredCustomization(prisma, ispId) {
  await ensureFinanceSchemaOnce(prisma);
  if (!ispId) return normalizeConfig(DEFAULT_CONFIG, null);
  const row = await prisma.platformCustomization.findUnique({
    where: { ispId: Number(ispId) }
  }).catch(() => null);
  return normalizeConfig(row?.configJson, row?.serviceNameOverride || null);
}

/**
 * Public-to-authenticated-ISP endpoint: returns active UI/content customization rules for the current ISP.
 */
async function getActiveCustomization(req, res, next) {
  try {
    const config = await getStoredCustomization(req.prisma, req.ispId);
    return res.json({ success: true, data: config });
  } catch (err) {
    next(err);
  }
}

/**
 * Platform Super Admin setup payload (strictly hidden from regular Admins).
 */
async function getAdminCustomization(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({ error: 'Access denied: Platform Setup is restricted to Software Team Super Admin.' });
    }
    const targetIspId = Number(req.query.ispId || req.ispId);
    const [config, services, isps] = await Promise.all([
      getStoredCustomization(req.prisma, targetIspId),
      req.prisma.service.findMany({
        select: { id: true, code: true, name: true, category: true, isActive: true },
        orderBy: [{ category: 'asc' }, { name: 'asc' }]
      }),
      req.prisma.iSP.findMany({
        select: { id: true, companyName: true, masterEmail: true },
        orderBy: { id: 'asc' }
      })
    ]);

    return res.json({
      success: true,
      data: {
        ispId: targetIspId,
        config,
        services,
        isps
      }
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Saves Platform Setup (menus, submenus, pages, service names, content overrides, permitted page items).
 */
async function saveAdminCustomization(req, res, next) {
  try {
    if (!req.user?.isPlatformSuperAdmin) {
      return res.status(403).json({ error: 'Access denied: Platform Setup is restricted to Software Team Super Admin.' });
    }
    await ensureFinanceSchemaOnce(req.prisma);
    const targetIspId = Number(req.body?.ispId || req.ispId);
    if (!targetIspId) {
      return res.status(400).json({ error: 'ispId is required' });
    }

    const normalized = normalizeConfig(req.body?.config || req.body, req.body?.serviceNameOverride);
    const { serviceNameOverride, ...jsonBody } = normalized;

    const saved = await req.prisma.platformCustomization.upsert({
      where: { ispId: targetIspId },
      create: {
        ispId: targetIspId,
        serviceNameOverride,
        configJson: JSON.stringify(jsonBody),
        updatedById: Number(req.user.id)
      },
      update: {
        serviceNameOverride,
        configJson: JSON.stringify(jsonBody),
        updatedById: Number(req.user.id)
      }
    });

    await logAudit(req.prisma, req.user.id, 'PLATFORM_CUSTOMIZATION_UPDATE', {
      ispId: targetIspId,
      serviceNameOverride,
      hiddenMenusCount: normalized.hiddenMenus.length,
      hiddenPagesCount: normalized.hiddenPages.length
    }, req);

    return res.json({
      success: true,
      message: 'Platform customization saved successfully.',
      data: normalizeConfig(saved.configJson, saved.serviceNameOverride)
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getStoredCustomization,
  getActiveCustomization,
  getAdminCustomization,
  saveAdminCustomization
};
