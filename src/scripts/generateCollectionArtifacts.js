const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { formatRadiusExpiration } = require('../utils/radiusExpiration');
const { atPlanBoundary, parseAnyDate } = require('../utils/dateHelper');

const DEFAULT_EXCEL_PATH = path.resolve(
  __dirname,
  '../../../migrations/arrownet/collection-new-internet-2026-11-22 - 2026-12-02-1796209136.xlsx'
);
const OUTPUT_DIR = path.resolve(__dirname, '../../../migrations/arrownet');
const JSON_OUTPUT_PATH = path.join(
  OUTPUT_DIR,
  'collection-new-internet-2026-11-22 - 2026-12-02-1796209136.json'
);
const SQL_OUTPUT_PATH = path.join(OUTPUT_DIR, 'audit-and-sync-radius-and-manager.sql');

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

function toNepalYmd(dateVal) {
  if (!dateVal) return null;
  const d = dateVal instanceof Date ? dateVal : parseAnyDate(dateVal);
  if (!d || Number.isNaN(d.getTime())) return null;
  return NEPAL_YMD_FMT.format(d);
}

function toUtcMysqlDatetime(dateVal) {
  if (!dateVal) return null;
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 19).replace('T', ' ');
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

function sqlStr(v) {
  if (v === null || v === undefined) return 'NULL';
  const s = String(v)
    .replace(/\\/g, '\\\\')
    .replace(/\0/g, '\\0')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/'/g, "\\'");
  return `'${s}'`;
}

function buildStagingInserts(rows, tableName) {
  const chunks = [];
  const batchSize = 250;
  for (let i = 0; i < rows.length; i += batchSize) {
    const slice = rows.slice(i, i + batchSize);
    const values = slice
      .map((r) =>
        `(${sqlStr(r.username)}, ${sqlStr(r.customer)}, ${sqlStr(r.primary_mobile)}, ${sqlStr(r.package)}, ${sqlStr(r.package_slug)}, ${sqlStr(r.period)}, ${sqlStr(r.duration_norm)}, ${sqlStr(r.new_expiry_ymd)}, ${sqlStr(r.radius_expiration)}, ${sqlStr(r.plan_end_utc)}, ${sqlStr(r.created_date)}, ${sqlStr(r.order_date_utc)}, ${sqlStr(r.invoice_number)}, ${Number(r.invoice_amount || 0).toFixed(2)})`
      )
      .join(',\n');
    chunks.push(
      `INSERT INTO ${tableName} (username, customer_name, primary_mobile, package_name, package_slug, period, duration_norm, new_expiry_ymd, radius_expiration, plan_end_utc, created_date_nepal, order_date_utc, invoice_number, invoice_amount) VALUES\n${values};`
    );
  }
  return chunks.join('\n\n');
}

function main() {
  const inputPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_EXCEL_PATH;
  const wb = XLSX.readFile(inputPath);
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  const headerRowIdx = matrix.findIndex((r) =>
    Array.isArray(r) && r.some((cell) => normalizeStr(cell) === 'username')
  );
  if (headerRowIdx === -1) {
    throw new Error('Could not find username header row in Excel');
  }
  const headers = matrix[headerRowIdx].map((h) => String(h || '').trim());
  const rawRows = matrix
    .slice(headerRowIdx + 1)
    .map((cells, idx) => {
      const obj = { __excelRow: headerRowIdx + 2 + idx };
      headers.forEach((h, cIdx) => {
        if (h) obj[h] = cells[cIdx] ?? '';
      });
      return obj;
    })
    .filter((r) => String(r.username || '').trim() || String(r.primary_mobile || '').trim());

  const normalizedRows = rawRows.map((r) => {
    const username = String(r.username || '').trim();
    const customer = String(r.customer || '').trim();
    const primary_mobile = String(r.primary_mobile || '').trim();
    const pkg = String(r.Package || '').trim();
    const period = String(r.Period || '').trim();
    const parsedExpiry = parseExcelDateNepal(r.new_expiry_date);
    const targetExpiry = parsedExpiry ? atPlanBoundary(parsedExpiry) : null;
    const orderDate = parseExcelDateNepal(r.created_date);

    return {
      excelRow: r.__excelRow,
      created_date: String(r.created_date || '').trim(),
      order_date_utc: orderDate ? toUtcMysqlDatetime(orderDate) : null,
      customer,
      username,
      primary_mobile,
      organization: String(r.Organization || '').trim(),
      branch: String(r.Branch || '').trim(),
      invoice_number: String(r.invoice_number || '').trim(),
      package: pkg,
      package_slug: normalizePlanSlug(pkg),
      period,
      duration_norm: normalizeDuration(period || '1 month'),
      invoice_amount: Number(r.invoice_amount || 0),
      payment_mode: String(r.payment_mode || '').trim(),
      payment: String(r.payment || '').trim(),
      receipt_number: String(r.receipt_number || '').trim(),
      type: String(r.type || '').trim(),
      action_by: String(r.action_by || '').trim(),
      new_expiry_date: String(r.new_expiry_date || '').trim(),
      new_expiry_ymd: targetExpiry ? toNepalYmd(targetExpiry) : null,
      radius_expiration: targetExpiry ? formatRadiusExpiration(targetExpiry) : null,
      plan_end_utc: targetExpiry ? toUtcMysqlDatetime(targetExpiry) : null,
      remarks: String(r.remarks || '').trim()
    };
  });

  // Sort chronologically ASC
  const chronologicalRows = [...normalizedRows].sort((a, b) => {
    const tA = a.order_date_utc ? new Date(a.order_date_utc + 'Z').getTime() : 0;
    const tB = b.order_date_utc ? new Date(b.order_date_utc + 'Z').getTime() : 0;
    if (tA !== tB) return tA - tB;
    return b.excelRow - a.excelRow;
  });

  const allByUsername = new Map();
  const latestMap = new Map();
  for (const row of chronologicalRows) {
    const key = row.username.toLowerCase();
    if (!key) continue;
    if (!allByUsername.has(key)) allByUsername.set(key, []);
    allByUsername.get(key).push(row);

    const prev = latestMap.get(key);
    const curExp = row.new_expiry_ymd || '';
    const prevExp = prev?.new_expiry_ymd || '';
    if (
      !prev ||
      curExp > prevExp ||
      (curExp === prevExp && (row.order_date_utc || '') >= (prev.order_date_utc || ''))
    ) {
      latestMap.set(key, row);
    }
  }

  const latestRows = Array.from(latestMap.values());
  const duplicates = [];
  for (const [key, list] of allByUsername.entries()) {
    if (list.length > 1) {
      duplicates.push({
        username: list[0].username,
        count: list.length,
        chosenLatestExpiry: latestMap.get(key)?.new_expiry_ymd,
        rows: list.map((x) => ({
          excelRow: x.excelRow,
          created_date: x.created_date,
          package: x.package,
          period: x.period,
          new_expiry_ymd: x.new_expiry_ymd,
          invoice_number: x.invoice_number
        }))
      });
    }
  }

  const jsonPayload = {
    sourceFile: path.basename(inputPath),
    generatedAt: new Date().toISOString(),
    totalRows: normalizedRows.length,
    uniqueUsernames: latestRows.length,
    duplicateUsernameCount: duplicates.length,
    duplicateUsernames: duplicates,
    latestByUsername: latestRows,
    rows: chronologicalRows
  };

  fs.writeFileSync(JSON_OUTPUT_PATH, JSON.stringify(jsonPayload, null, 2), 'utf8');

  // Generate SQL file
  const stagingDdl = `CREATE TEMPORARY TABLE tmp_excel_collection_sync (
  username VARCHAR(191) NOT NULL PRIMARY KEY,
  customer_name VARCHAR(255) NULL,
  primary_mobile VARCHAR(64) NULL,
  package_name VARCHAR(191) NOT NULL,
  package_slug VARCHAR(191) NOT NULL,
  period VARCHAR(64) NOT NULL,
  duration_norm VARCHAR(64) NOT NULL,
  new_expiry_ymd VARCHAR(10) NOT NULL,
  radius_expiration VARCHAR(32) NOT NULL,
  plan_end_utc DATETIME NOT NULL,
  created_date_nepal VARCHAR(32) NULL,
  order_date_utc DATETIME NULL,
  invoice_number VARCHAR(64) NULL,
  invoice_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00
) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`;

  const insertsSql = buildStagingInserts(latestRows, 'tmp_excel_collection_sync');

  const sqlContent = `-- ============================================================================
-- Audit & Sync SQL generated from: ${path.basename(inputPath)}
-- Generated at: ${new Date().toISOString()}
-- Total raw rows: ${normalizedRows.length} | Unique usernames (latest expiry retained): ${latestRows.length}
-- Duplicate usernames resolved chronologically (keeping latest expiry): ${duplicates.length}
-- ============================================================================

-- ============================================================================
-- PART 1: RADIUS CLIENT DATABASE (FreeRADIUS: radcheck & radusergroup)
-- Replace \`radius\` / \`radiusclient\` below with your actual FreeRADIUS DB name.
-- ============================================================================
-- USE radius;

DROP TEMPORARY TABLE IF EXISTS tmp_excel_collection_sync;
${stagingDdl}

${insertsSql}

-- 1A. AUDIT FreeRADIUS (shows missing OR mismatched Expiration — skips exact matches)
SELECT
  t.username,
  t.customer_name,
  t.primary_mobile,
  t.package_name AS excel_package,
  t.period AS excel_period,
  t.radius_expiration AS expected_expiration,
  rc.id AS radcheck_exp_id,
  rc.value AS current_radcheck_expiration,
  rug.groupname AS current_radusergroup,
  CASE
    WHEN rc.id IS NULL THEN 'MISSING_EXPIRATION_IN_RADIUS'
    WHEN TRIM(rc.value) <> t.radius_expiration THEN 'MISMATCHED_EXPIRATION_IN_RADIUS'
    ELSE 'IN_SYNC'
  END AS audit_status
FROM tmp_excel_collection_sync t
LEFT JOIN radcheck rc
  ON LOWER(TRIM(rc.username)) = LOWER(t.username)
  AND LOWER(TRIM(rc.attribute)) = 'expiration'
LEFT JOIN radusergroup rug
  ON LOWER(TRIM(rug.username)) = LOWER(t.username)
WHERE rc.id IS NULL
   OR TRIM(rc.value) <> t.radius_expiration;

-- 1B. UPDATE existing Expiration rows in FreeRADIUS radcheck (skips same expiration)
UPDATE radcheck rc
INNER JOIN tmp_excel_collection_sync t
  ON LOWER(TRIM(rc.username)) = LOWER(t.username)
SET rc.op = ':=',
    rc.value = t.radius_expiration
WHERE LOWER(TRIM(rc.attribute)) = 'expiration'
  AND TRIM(rc.value) <> t.radius_expiration;

-- 1C. INSERT missing Expiration rows into FreeRADIUS radcheck
INSERT INTO radcheck (username, attribute, op, value)
SELECT
  t.username,
  'Expiration',
  ':=',
  t.radius_expiration
FROM tmp_excel_collection_sync t
LEFT JOIN radcheck rc
  ON LOWER(TRIM(rc.username)) = LOWER(t.username)
  AND LOWER(TRIM(rc.attribute)) = 'expiration'
WHERE rc.id IS NULL;

-- ============================================================================
-- PART 2: RADIUS_MANAGER DATABASE (CustomerSubscription & Customer)
-- Audit & sync only subscribers whose plan or Nepal expiration date differs!
-- ============================================================================
-- USE radius_manager;

DROP TEMPORARY TABLE IF EXISTS tmp_excel_collection_sync;
${stagingDdl}

${insertsSql}

-- 2A. Helper normalized package resolution table inside radius_manager
DROP TEMPORARY TABLE IF EXISTS tmp_resolved_collection;
CREATE TEMPORARY TABLE tmp_resolved_collection AS
SELECT
  t.*,
  cu.id AS connection_user_id,
  cu.customerId AS customer_id,
  cu.password AS pppoe_password,
  (
    SELECT pp.id
    FROM PackagePrice pp
    INNER JOIN PackagePlan pl ON pl.id = pp.planId
    WHERE pp.isDeleted = 0
      AND pl.isDeleted = 0
      AND (
        LOWER(REGEXP_REPLACE(COALESCE(pl.planName, ''), '[^a-zA-Z0-9]', '')) = t.package_slug
        OR LOWER(REGEXP_REPLACE(COALESCE(pl.planCode, ''), '[^a-zA-Z0-9]', '')) = t.package_slug
        OR LOWER(REGEXP_REPLACE(COALESCE(pp.packageName, ''), '[^a-zA-Z0-9]', '')) = t.package_slug
      )
    ORDER BY
      (LOWER(REGEXP_REPLACE(COALESCE(pp.packageDuration, ''), 's$', '')) = LOWER(REGEXP_REPLACE(t.duration_norm, 's$', ''))) DESC,
      pp.id ASC
    LIMIT 1
  ) AS matched_pkg_id,
  (
    SELECT COALESCE(NULLIF(TRIM(pl.planCode), ''), pl.planName)
    FROM PackagePrice pp
    INNER JOIN PackagePlan pl ON pl.id = pp.planId
    WHERE pp.isDeleted = 0
      AND pl.isDeleted = 0
      AND (
        LOWER(REGEXP_REPLACE(COALESCE(pl.planName, ''), '[^a-zA-Z0-9]', '')) = t.package_slug
        OR LOWER(REGEXP_REPLACE(COALESCE(pl.planCode, ''), '[^a-zA-Z0-9]', '')) = t.package_slug
        OR LOWER(REGEXP_REPLACE(COALESCE(pp.packageName, ''), '[^a-zA-Z0-9]', '')) = t.package_slug
      )
    ORDER BY
      (LOWER(REGEXP_REPLACE(COALESCE(pp.packageDuration, ''), 's$', '')) = LOWER(REGEXP_REPLACE(t.duration_norm, 's$', ''))) DESC,
      pp.id ASC
    LIMIT 1
  ) AS expected_plan_code
FROM tmp_excel_collection_sync t
LEFT JOIN ConnectionUser cu
  ON LOWER(TRIM(cu.username)) = LOWER(t.username)
  AND cu.isDeleted = 0;

-- 2B. AUDIT radius_manager (skips exact same package & Nepal expiration date)
SELECT
  r.username,
  r.customer_name,
  r.primary_mobile,
  r.customer_id,
  r.package_name AS excel_package,
  r.period AS excel_period,
  r.new_expiry_ymd AS excel_expiry_ymd,
  r.matched_pkg_id,
  r.expected_plan_code,
  c.subscribedPkgId AS current_customer_pkg_id,
  sub.id AS latest_sub_id,
  sub.package AS current_sub_pkg_id,
  DATE_FORMAT(CONVERT_TZ(sub.planEnd, '+00:00', '+05:45'), '%Y-%m-%d') AS current_sub_expiry_ymd,
  CASE
    WHEN r.customer_id IS NULL THEN 'CUSTOMER_NOT_FOUND'
    WHEN r.matched_pkg_id IS NULL THEN 'PACKAGE_NOT_MATCHED'
    WHEN sub.id IS NULL THEN 'MISSING_SUBSCRIPTION'
    WHEN sub.package <> r.matched_pkg_id
      OR DATE_FORMAT(CONVERT_TZ(sub.planEnd, '+00:00', '+05:45'), '%Y-%m-%d') <> r.new_expiry_ymd
      THEN 'OUT_OF_SYNC_IN_RADIUS_MANAGER'
    ELSE 'IN_SYNC'
  END AS rm_audit_status
FROM tmp_resolved_collection r
LEFT JOIN Customer c ON c.id = r.customer_id
LEFT JOIN CustomerSubscription sub
  ON sub.id = (
    SELECT cs.id
    FROM CustomerSubscription cs
    WHERE cs.customerId = r.customer_id
    ORDER BY cs.isActive DESC, cs.id DESC
    LIMIT 1
  )
WHERE r.customer_id IS NULL
   OR r.matched_pkg_id IS NULL
   OR sub.id IS NULL
   OR sub.package <> r.matched_pkg_id
   OR DATE_FORMAT(CONVERT_TZ(sub.planEnd, '+00:00', '+05:45'), '%Y-%m-%d') <> r.new_expiry_ymd;

-- 2C. UPDATE CustomerSubscription in radius_manager where plan or expiration differs
UPDATE CustomerSubscription sub
INNER JOIN (
  SELECT
    r.customer_id,
    r.matched_pkg_id,
    r.plan_end_utc,
    r.order_date_utc,
    r.new_expiry_ymd,
    (
      SELECT cs.id
      FROM CustomerSubscription cs
      WHERE cs.customerId = r.customer_id
      ORDER BY cs.isActive DESC, cs.id DESC
      LIMIT 1
    ) AS latest_sub_id
  FROM tmp_resolved_collection r
  WHERE r.customer_id IS NOT NULL
    AND r.matched_pkg_id IS NOT NULL
) target ON target.latest_sub_id = sub.id
SET sub.package = target.matched_pkg_id,
    sub.planEnd = target.plan_end_utc,
    sub.isActive = IF(target.plan_end_utc > UTC_TIMESTAMP(), 1, 0),
    sub.isTrial = 0,
    sub.graceDaysBalance = 0,
    sub.updatedAt = UTC_TIMESTAMP()
WHERE sub.package <> target.matched_pkg_id
   OR DATE_FORMAT(CONVERT_TZ(sub.planEnd, '+00:00', '+05:45'), '%Y-%m-%d') <> target.new_expiry_ymd;

-- 2D. UPDATE Customer.subscribedPkgId & status in radius_manager where out of sync
UPDATE Customer c
INNER JOIN tmp_resolved_collection r ON r.customer_id = c.id
SET c.subscribedPkgId = r.matched_pkg_id,
    c.status = IF(r.plan_end_utc > UTC_TIMESTAMP(), 'ACTIVE', 'INACTIVE'),
    c.isRechargeable = 1,
    c.updatedAt = UTC_TIMESTAMP()
WHERE r.matched_pkg_id IS NOT NULL
  AND (
    COALESCE(c.subscribedPkgId, 0) <> r.matched_pkg_id
    OR UPPER(COALESCE(c.status, '')) <> IF(r.plan_end_utc > UTC_TIMESTAMP(), 'ACTIVE', 'INACTIVE')
  );

-- ============================================================================
-- PART 3 (OPTIONAL): CROSS-DB SYNC IF BOTH DBs ARE ON THE SAME MYSQL SERVER
-- Replace \`radius\` below with your FreeRADIUS DB schema name if co-hosted.
-- Audits & syncs BOTH plan group (radusergroup) AND Expiration (radcheck)
-- + inserts missing Cleartext-Password from radius_manager.ConnectionUser.
-- ============================================================================
/*
-- Cross-DB Audit (shows ANY difference in plan or expiration across BOTH DBs)
SELECT
  r.username,
  r.expected_plan_code,
  r.radius_expiration AS expected_expiration,
  r.new_expiry_ymd AS expected_ymd,
  DATE_FORMAT(CONVERT_TZ(sub.planEnd, '+00:00', '+05:45'), '%Y-%m-%d') AS rm_expiry_ymd,
  sub.package AS rm_pkg_id,
  r.matched_pkg_id AS expected_pkg_id,
  rc_exp.value AS radius_expiration,
  rug.groupname AS radius_groupname
FROM tmp_resolved_collection r
LEFT JOIN CustomerSubscription sub
  ON sub.id = (SELECT cs.id FROM CustomerSubscription cs WHERE cs.customerId = r.customer_id ORDER BY cs.isActive DESC, cs.id DESC LIMIT 1)
LEFT JOIN radius.radcheck rc_exp
  ON LOWER(TRIM(rc_exp.username)) = LOWER(r.username) AND LOWER(TRIM(rc_exp.attribute)) = 'expiration'
LEFT JOIN radius.radusergroup rug
  ON LOWER(TRIM(rug.username)) = LOWER(r.username)
WHERE r.customer_id IS NOT NULL
  AND r.matched_pkg_id IS NOT NULL
  AND (
    sub.id IS NULL
    OR sub.package <> r.matched_pkg_id
    OR DATE_FORMAT(CONVERT_TZ(sub.planEnd, '+00:00', '+05:45'), '%Y-%m-%d') <> r.new_expiry_ymd
    OR rc_exp.id IS NULL
    OR TRIM(rc_exp.value) <> r.radius_expiration
    OR rug.id IS NULL
    OR LOWER(TRIM(rug.groupname)) <> LOWER(TRIM(r.expected_plan_code))
  );

-- Sync radusergroup.groupname where plan differs
UPDATE radius.radusergroup rug
INNER JOIN tmp_resolved_collection r ON LOWER(TRIM(rug.username)) = LOWER(r.username)
SET rug.groupname = r.expected_plan_code
WHERE r.expected_plan_code IS NOT NULL
  AND LOWER(TRIM(rug.groupname)) <> LOWER(TRIM(r.expected_plan_code));

INSERT INTO radius.radusergroup (username, groupname, priority)
SELECT r.username, r.expected_plan_code, 0
FROM tmp_resolved_collection r
LEFT JOIN radius.radusergroup rug ON LOWER(TRIM(rug.username)) = LOWER(r.username)
WHERE r.expected_plan_code IS NOT NULL
  AND rug.id IS NULL;

-- Insert missing Cleartext-Password & Simultaneous-Use from ConnectionUser if user is missing in radcheck
INSERT INTO radius.radcheck (username, attribute, op, value)
SELECT r.username, 'Cleartext-Password', ':=', r.pppoe_password
FROM tmp_resolved_collection r
LEFT JOIN radius.radcheck rc
  ON LOWER(TRIM(rc.username)) = LOWER(r.username) AND LOWER(TRIM(rc.attribute)) = 'cleartext-password'
WHERE r.pppoe_password IS NOT NULL
  AND rc.id IS NULL;
*/
`;

  fs.writeFileSync(SQL_OUTPUT_PATH, sqlContent, 'utf8');

  console.log(
    JSON.stringify(
      {
        jsonOutput: JSON_OUTPUT_PATH,
        sqlOutput: SQL_OUTPUT_PATH,
        totalRows: normalizedRows.length,
        uniqueUsernames: latestRows.length,
        duplicateUsernames: duplicates.length
      },
      null,
      2
    )
  );
}

main();
