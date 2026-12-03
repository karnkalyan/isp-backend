const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { syncCustomerRadius } = require('../utils/customerRadiusHelper');
const { RadiusClient } = require('../services/radiusClient');
const { formatRadiusExpiration } = require('../utils/radiusExpiration');
const { atPlanBoundary, parseAnyDate } = require('../utils/dateHelper');

const DEFAULT_EXCEL_PATH = path.resolve(
  __dirname,
  '../../../migrations/arrownet/collection-new-internet-2026-11-22 - 2026-12-02-1796209136.xlsx'
);

const NEPAL_YMD_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kathmandu',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function normalizeStr(v) {
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizePlanSlug(v) {
  return String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeDuration(v) {
  const s = normalizeStr(v);
  const m = s.match(/(\d+)\s*(day|month|year)/i);
  if (!m) return s;
  return `${Number(m[1])} ${m[2].toLowerCase()}`;
}

function normalizePhone10(v) {
  const digits = String(v ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function toNepalYmd(dateVal) {
  if (!dateVal) return null;
  const d = dateVal instanceof Date ? dateVal : parseAnyDate(dateVal);
  if (!d || Number.isNaN(d.getTime())) return null;
  return NEPAL_YMD_FMT.format(d);
}

function parseExcelDateNepal(val) {
  if (!val) return null;
  if (val instanceof Date && !Number.isNaN(val.getTime())) return val;
  if (typeof val === 'number') {
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed) {
      const y = String(parsed.y).padStart(4, '0');
      const m = String(parsed.m).padStart(2, '0');
      const d = String(parsed.d).padStart(2, '0');
      const hh = String(parsed.H || 0).padStart(2, '0');
      const mm = String(parsed.M || 0).padStart(2, '0');
      const ss = String(parsed.S || 0).padStart(2, '0');
      return new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}+05:45`);
    }
  }
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T00:00:00+05:45`);
  }
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(str)) {
    return new Date(`${str.replace(/\s+/, 'T')}+05:45`);
  }
  return parseAnyDate(str);
}

function parseRadiusExpirationToNepalYmd(val) {
  if (!val) return null;
  const str = String(val).trim();
  if (!str) return null;
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    // FreeRADIUS Expiration is stored as Nepal wall-clock string ("03 Mar 2027 00:00:00");
    // read local/UTC calendar components safely via parsed YMD string when formatted as DD MMM YYYY
    const m = str.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/);
    if (m) {
      const months = {
        jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
        jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
      };
      const mon = months[m[2].toLowerCase()];
      if (mon) return `${m[3]}-${mon}-${String(m[1]).padStart(2, '0')}`;
    }
    return toNepalYmd(d);
  }
  return toNepalYmd(parseAnyDate(str));
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const batchResults = await Promise.all(batch.map(fn));
    results.push(...batchResults);
  }
  return results;
}

async function importTempCollectionExcel(req, res) {
  const prisma = req.prisma;
  const ispId = Number(req.ispId);
  const dryRun = String(req.body?.dryRun ?? req.query?.dryRun ?? 'false').toLowerCase() === 'true';
  const forceSyncAllRadius = String(req.body?.syncSkippedRadius ?? req.query?.syncSkippedRadius ?? 'false').toLowerCase() === 'true';

  try {
    let wb;
    if (req.file && req.file.buffer) {
      wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    } else {
      const targetPath = req.body?.filePath ? path.resolve(String(req.body.filePath)) : DEFAULT_EXCEL_PATH;
      if (!fs.existsSync(targetPath)) {
        return res.status(404).json({ success: false, error: `Excel file not found at: ${targetPath}` });
      }
      wb = XLSX.readFile(targetPath);
    }

    const sheet = wb.Sheets[wb.SheetNames[0]];
    const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    const headerRowIdx = matrix.findIndex((r) =>
      Array.isArray(r) && r.some((cell) => normalizeStr(cell) === 'username')
    );
    if (headerRowIdx === -1) {
      return res.status(400).json({ success: false, error: 'Could not find "username" header column in Excel sheet.' });
    }
    const headers = matrix[headerRowIdx].map((h) => String(h || '').trim());
    const rawRows = matrix
      .slice(headerRowIdx + 1)
      .map((cells, idx) => {
        const obj = { __excelRow: headerRowIdx + 2 + idx };
        headers.forEach((h, colIdx) => {
          if (h) obj[h] = cells[colIdx] ?? '';
        });
        return obj;
      })
      .filter((r) => String(r.username || '').trim() || String(r.primary_mobile || '').trim());

    // Preload packages, payment methods, fiscal year, and customers ONCE
    const [allPackages, paymentMethods, fiscalYear, allCustomers] = await Promise.all([
      prisma.packagePrice.findMany({
        where: { ispId, isDeleted: false },
        include: { packagePlanDetails: { select: { id: true, planName: true, planCode: true } } }
      }),
      prisma.billingPaymentMethod.findMany({
        where: { ispId, isEnabled: true }
      }),
      prisma.fiscalYear.findFirst({
        where: { ispId, isEnabled: true },
        orderBy: [{ startDate: 'desc' }]
      }),
      prisma.customer.findMany({
        where: { ispId, isDeleted: false },
        include: {
          lead: { select: { firstName: true, lastName: true, phoneNumber: true } },
          connectionUsers: { where: { isDeleted: false } },
          customerSubscriptions: { orderBy: [{ isActive: 'desc' }, { id: 'desc' }], take: 1 }
        }
      })
    ]);

    const pkgById = new Map();
    const pkgLookup = new Map();
    for (const p of allPackages) {
      pkgById.set(Number(p.id), p);
      const dur = normalizeDuration(p.packageDuration || '1 month');
      const names = [
        p.packagePlanDetails?.planName,
        p.packagePlanDetails?.planCode,
        p.packageName
      ].filter(Boolean);
      for (const n of names) {
        const clean = normalizeStr(n);
        const slug = normalizePlanSlug(n);
        pkgLookup.set(`${clean}|${dur}`, p);
        pkgLookup.set(`${slug}|${dur}`, p);
        if (!pkgLookup.has(clean)) pkgLookup.set(clean, p);
        if (!pkgLookup.has(slug)) pkgLookup.set(slug, p);
      }
    }

    const pmLookup = new Map();
    for (const pm of paymentMethods) {
      pmLookup.set(normalizeStr(pm.name), pm);
      pmLookup.set(normalizeStr(pm.code), pm);
    }

    const customerByUsername = new Map();
    const customerByMobile = new Map();
    for (const c of allCustomers) {
      for (const cu of c.connectionUsers || []) {
        const unameKey = normalizeStr(cu.username);
        if (unameKey && !customerByUsername.has(unameKey)) {
          customerByUsername.set(unameKey, c);
        }
      }
      const mob10 = normalizePhone10(c.lead?.phoneNumber);
      if (mob10 && !customerByMobile.has(mob10)) {
        customerByMobile.set(mob10, c);
      }
    }

    // Load FreeRADIUS bulk snapshot ONCE (used for BOTH Dry Run Audit & Live Sync)
    let radiusClient = null;
    let radiusSnapshot = null;
    let radiusInitError = null;
    try {
      radiusClient = await RadiusClient.create(ispId);
      radiusSnapshot = await radiusClient.getBulkSyncSnapshot();
    } catch (rInitErr) {
      radiusInitError = rInitErr.message;
      console.warn('[TEMP COLLECTION IMPORT] RADIUS audit/client warning:', rInitErr.message);
    }

    const summary = {
      dryRun,
      totalRows: rawRows.length,
      uniqueCustomersMatched: 0,
      imported: 0,
      radiusManagerUpdated: 0,
      ordersCreated: 0,
      radiusSynced: 0,
      skippedSamePlanAndExpiry: 0,
      outOfSyncBoth: 0,
      outOfSyncRadiusManagerOnly: 0,
      outOfSyncRadiusClientOnly: 0,
      missingInRadiusClient: 0,
      notFoundCustomers: 0,
      unmatchedPackages: 0,
      radiusSnapshotLoaded: Boolean(radiusSnapshot),
      radiusInitError,
      errors: [],
      auditDiscrepancies: [],
      sampleSkipped: [],
      sampleImported: []
    };

    // Sort chronologically ASC so earlier renewals are processed before later ones (never overwriting newer expiry!)
    const normalizedEntries = [];
    for (const row of rawRows) {
      const username = String(row.username || '').trim();
      const mobile = String(row.primary_mobile || '').trim();
      const pkgNameRaw = String(row.Package || '').trim();
      const periodRaw = String(row.Period || '').trim();
      const parsedExpiry = parseExcelDateNepal(row.new_expiry_date);
      const parsedOrderDate = parseExcelDateNepal(row.created_date) || new Date();

      const customer =
        (username ? customerByUsername.get(normalizeStr(username)) : null) ||
        (mobile ? customerByMobile.get(normalizePhone10(mobile)) : null) ||
        null;

      if (!customer) {
        summary.notFoundCustomers++;
        continue;
      }

      const planKey = normalizeStr(pkgNameRaw);
      const slugKey = normalizePlanSlug(pkgNameRaw);
      const durKey = normalizeDuration(periodRaw || '1 month');
      const matchedPkg =
        pkgLookup.get(`${planKey}|${durKey}`) ||
        pkgLookup.get(`${slugKey}|${durKey}`) ||
        pkgLookup.get(planKey) ||
        pkgLookup.get(slugKey) ||
        null;

      if (!matchedPkg) {
        summary.unmatchedPackages++;
        if (summary.errors.length < 50) {
          summary.errors.push(`Unmatched package for ${username}: "${pkgNameRaw}" (${periodRaw})`);
        }
        continue;
      }

      if (!parsedExpiry) continue;
      const targetExpiry = atPlanBoundary(parsedExpiry);
      const targetExpiryYmd = toNepalYmd(targetExpiry);

      normalizedEntries.push({
        excelRow: row.__excelRow,
        username,
        mobile,
        customer,
        matchedPkg,
        pkgNameRaw,
        periodRaw,
        targetExpiry,
        targetExpiryYmd,
        expectedRadiusExp: formatRadiusExpiration(targetExpiry),
        expectedPlanCode:
          matchedPkg.packagePlanDetails?.planCode ||
          matchedPkg.packagePlanDetails?.planName ||
          pkgNameRaw,
        orderDate: parsedOrderDate,
        amount: Number(row.invoice_amount || 0),
        invoiceNumber: String(row.invoice_number || '').trim(),
        receiptNumber: String(row.receipt_number || '').trim(),
        paymentMode: String(row.payment_mode || 'Cash').trim(),
        paymentStatus: String(row.payment || 'Paid').trim().toLowerCase()
      });
    }

    normalizedEntries.sort((a, b) => {
      const tDiff = a.orderDate.getTime() - b.orderDate.getTime();
      if (tDiff !== 0) return tDiff;
      const eDiff = a.targetExpiry.getTime() - b.targetExpiry.getTime();
      if (eDiff !== 0) return eDiff;
      return b.excelRow - a.excelRow;
    });

    // Deduplicate final state per customer.id (latest targetExpiry, tie-broken by latest orderDate)
    const latestByCustomer = new Map();
    const allOrdersByCustomer = new Map();
    for (const entry of normalizedEntries) {
      const cid = entry.customer.id;
      if (!allOrdersByCustomer.has(cid)) allOrdersByCustomer.set(cid, []);
      allOrdersByCustomer.get(cid).push(entry);

      const prev = latestByCustomer.get(cid);
      if (
        !prev ||
        entry.targetExpiry.getTime() > prev.targetExpiry.getTime() ||
        (entry.targetExpiry.getTime() === prev.targetExpiry.getTime() &&
          entry.orderDate.getTime() >= prev.orderDate.getTime())
      ) {
        latestByCustomer.set(cid, entry);
      }
    }

    summary.uniqueCustomersMatched = latestByCustomer.size;
    const now = new Date();
    const radiusSyncQueue = [];

    for (const [cid, entry] of latestByCustomer.entries()) {
      const { customer, matchedPkg, targetExpiry, targetExpiryYmd, expectedRadiusExp, expectedPlanCode } = entry;
      const latestSub = customer.customerSubscriptions?.[0] || null;
      const existingPkgId = latestSub?.package || customer.subscribedPkgId || null;
      const existingPkgObj = existingPkgId ? pkgById.get(Number(existingPkgId)) : null;
      const existingExpiryYmd = toNepalYmd(latestSub?.planEnd);

      const rmPlanMatch = Boolean(existingPkgId && Number(existingPkgId) === Number(matchedPkg.id));
      const rmExpiryMatch = Boolean(existingExpiryYmd && existingExpiryYmd === targetExpiryYmd);
      const rmInSync = rmPlanMatch && rmExpiryMatch;

      // Audit FreeRADIUS (`radiusclient`) across all active connection users on customer
      const activeConnUsers = (customer.connectionUsers || []).filter((u) => u?.username && u.isActive !== false);
      const checkUsernames = activeConnUsers.length > 0
        ? activeConnUsers.map((u) => u.username.trim())
        : (entry.username ? [entry.username] : []);

      let rcInSync = radiusSnapshot ? true : null;
      let missingInRc = false;
      let currentRadiusExpDisplay = null;
      let currentRadiusPlanDisplay = null;

      if (radiusSnapshot && checkUsernames.length > 0) {
        for (const uname of checkUsernames) {
          const unameKey = uname.toLowerCase();
          const expEntries = radiusSnapshot.expirationByUser.get(unameKey) || [];
          const grpEntries = radiusSnapshot.groupByUser.get(unameKey) || [];
          const hasAnyRadcheck = radiusSnapshot.radcheckUsersSet.has(unameKey);

          if (!hasAnyRadcheck && expEntries.length === 0) {
            missingInRc = true;
          }

          const rcExpVal = expEntries[0]?.value || null;
          const rcExpYmd = parseRadiusExpirationToNepalYmd(rcExpVal);
          const rcGrpVal = grpEntries[0]?.groupname || null;

          if (currentRadiusExpDisplay === null) currentRadiusExpDisplay = rcExpVal;
          if (currentRadiusPlanDisplay === null) currentRadiusPlanDisplay = rcGrpVal;

          const expMatches = expEntries.length === 1 && rcExpYmd === targetExpiryYmd;
          const grpMatches =
            !expectedPlanCode ||
            (grpEntries.length === 1 && normalizeStr(rcGrpVal) === normalizeStr(expectedPlanCode));

          if (!expMatches || !grpMatches || (!hasAnyRadcheck && activeConnUsers.some((u) => u.password))) {
            rcInSync = false;
          }
        }
      }

      const bothInSync = rmInSync && rcInSync === true;

      if (!bothInSync) {
        if (missingInRc) summary.missingInRadiusClient++;
        if (!rmInSync && rcInSync === false) summary.outOfSyncBoth++;
        else if (!rmInSync) summary.outOfSyncRadiusManagerOnly++;
        else if (rcInSync === false) summary.outOfSyncRadiusClientOnly++;

        if (summary.auditDiscrepancies.length < 250) {
          summary.auditDiscrepancies.push({
            username: checkUsernames[0] || entry.username,
            customerName: `${customer.lead?.firstName || ''} ${customer.lead?.lastName || ''}`.trim(),
            mobile: customer.lead?.phoneNumber || entry.mobile,
            excelPackage: `${entry.pkgNameRaw}${entry.periodRaw ? ` (${entry.periodRaw})` : ''}`,
            excelExpiry: targetExpiryYmd,
            expectedRadiusExpiration: expectedRadiusExp,
            rmPackage: existingPkgObj
              ? `${existingPkgObj.packagePlanDetails?.planName || existingPkgObj.packageName} (${existingPkgObj.packageDuration || ''})`
              : null,
            rmExpiry: existingExpiryYmd,
            radiusPackage: currentRadiusPlanDisplay,
            radiusExpiration: currentRadiusExpDisplay,
            rmInSync,
            rcInSync: rcInSync === null ? 'UNCHECKED' : rcInSync
          });
        }
      }

      if (bothInSync && !forceSyncAllRadius) {
        summary.skippedSamePlanAndExpiry++;
        if (summary.sampleSkipped.length < 15) {
          summary.sampleSkipped.push({
            username: checkUsernames[0] || entry.username,
            package: entry.pkgNameRaw,
            period: entry.periodRaw,
            expiry: targetExpiryYmd,
            reason: 'Matched plan & expiry in both radius_manager and radiusclient'
          });
        }
        continue;
      }

      if (!dryRun) {
        // 1. Update radius_manager only when out of sync or missing orders
        let activeSubId = latestSub?.id || null;
        if (!rmInSync || !latestSub) {
          if (latestSub) {
            await prisma.customerSubscription.update({
              where: { id: latestSub.id },
              data: {
                package: matchedPkg.id,
                planStart: entry.orderDate,
                planEnd: targetExpiry,
                isActive: targetExpiry > now,
                isTrial: false,
                graceDaysBalance: 0
              }
            });
            activeSubId = latestSub.id;
          } else {
            const createdSub = await prisma.customerSubscription.create({
              data: {
                customerId: cid,
                package: matchedPkg.id,
                planStart: entry.orderDate,
                planEnd: targetExpiry,
                isActive: targetExpiry > now,
                isTrial: false,
                isInvoicing: true
              }
            });
            activeSubId = createdSub.id;
          }

          await prisma.customer.update({
            where: { id: cid },
            data: {
              status: targetExpiry > now ? 'ACTIVE' : 'INACTIVE',
              subscribedPkgId: matchedPkg.id,
              isRechargeable: true
            }
          });
          summary.radiusManagerUpdated++;

          // Record any missing orders ONLY when radius_manager itself needed update (prevents duplicate invoices on re-runs)
          const customerRows = allOrdersByCustomer.get(cid) || [];
          const seenInvoices = new Set();
          for (const ordRow of customerRows) {
            if (!activeSubId) break;
            if (!ordRow.invoiceNumber) continue;
            if (seenInvoices.has(ordRow.invoiceNumber)) continue;
            seenInvoices.add(ordRow.invoiceNumber);

            const expiryStart = new Date(ordRow.targetExpiry.getTime() - 12 * 3600000);
            const expiryEnd = new Date(ordRow.targetExpiry.getTime() + 12 * 3600000);
            const existingOrder = await prisma.customerOrderManagement.findFirst({
              where: {
                customerId: cid,
                isDeleted: false,
                OR: [
                  { invoiceId: ordRow.invoiceNumber },
                  {
                    package: ordRow.matchedPkg.id,
                    totalAmount: ordRow.amount,
                    packageEnd: { gte: expiryStart, lte: expiryEnd }
                  }
                ]
              }
            });
            if (!existingOrder) {
              const pm = pmLookup.get(normalizeStr(ordRow.paymentMode)) || null;
              const planTitle = ordRow.matchedPkg.packagePlanDetails?.planName || ordRow.matchedPkg.packageName || ordRow.pkgNameRaw;
              const durationLabel = ordRow.matchedPkg.packageDuration || ordRow.periodRaw || '1 Month';
              await prisma.customerOrderManagement.create({
                data: {
                  customerId: cid,
                  subscriptionId: activeSubId,
                  package: ordRow.matchedPkg.id,
                  fiscalYearId: fiscalYear?.id || undefined,
                  invoiceId: ordRow.invoiceNumber,
                  totalAmount: ordRow.amount,
                  isPaid: ordRow.paymentStatus === 'paid',
                  isActive: true,
                  paymentId: ordRow.receiptNumber || ordRow.paymentMode,
                  paymentMethodId: pm?.id || undefined,
                  orderDate: ordRow.orderDate,
                  packageStart: ordRow.orderDate,
                  packageEnd: ordRow.targetExpiry,
                  items: {
                    create: [
                      {
                        itemName: `Internet (${planTitle} - ${durationLabel})`,
                        referenceId: ordRow.matchedPkg.referenceId || 'INT-INT',
                        itemPrice: ordRow.amount
                      }
                    ]
                  }
                }
              });
              summary.ordersCreated++;
            }
          }
        }

        // 2. Queue radiusclient update if out-of-sync or forced
        if ((rcInSync !== true || forceSyncAllRadius) && radiusClient) {
          radiusSyncQueue.push({
            customerId: cid,
            username: checkUsernames[0] || entry.username,
            planCode: expectedPlanCode,
            expiration: targetExpiry,
            disconnect: rcInSync === false && targetExpiry > now
          });
        }
      }

      summary.imported++;
      if (summary.sampleImported.length < 15) {
        summary.sampleImported.push({
          username: checkUsernames[0] || entry.username,
          package: entry.pkgNameRaw,
          period: entry.periodRaw,
          expiry: targetExpiryYmd,
          rmUpdated: !rmInSync,
          radiusNeedsUpdate: rcInSync !== true,
          amount: entry.amount
        });
      }
    }

    // Execute queued FreeRADIUS updates concurrently (batches of 10) for speed & zero timeout
    if (!dryRun && radiusClient && radiusSyncQueue.length > 0) {
      await runWithConcurrency(radiusSyncQueue, 10, async (item) => {
        try {
          const r = await syncCustomerRadius(prisma, item.customerId, {
            planCode: item.planCode,
            expiration: item.expiration,
            radiusClient,
            bulkSnapshot: radiusSnapshot,
            disconnect: item.disconnect
          });
          if (r?.synced) summary.radiusSynced++;
        } catch (err) {
          if (summary.errors.length < 50) {
            summary.errors.push(`RADIUS ${item.username}: ${err.message}`);
          }
        }
      });
    }

    return res.json({ success: true, data: summary });
  } catch (error) {
    console.error('[TEMP COLLECTION IMPORT ERROR]', error);
    return res.status(500).json({ success: false, error: error.message });
  }
}

module.exports = { importTempCollectionExcel };
