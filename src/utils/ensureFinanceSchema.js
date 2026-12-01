/**
 * Idempotent MySQL schema bootstrapper for:
 * - branches.invoiceNumberRequired (default true)
 * - branches.walletBalance (default 0)
 * - ISP.walletBalance (default 0)
 * - wallet_transactions table
 *
 * Ensures zero-downtime startup even before `prisma db push` is executed.
 */

let ensurePromise = null;

async function ensureColumnExists(prisma, tableName, columnName, alterSql) {
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      tableName,
      columnName
    );
    const count = Number(rows?.[0]?.cnt || 0);
    if (count === 0) {
      await prisma.$executeRawUnsafe(alterSql);
      console.log(`[FinanceSchema] Added column ${tableName}.${columnName}`);
    }
  } catch (err) {
    console.warn(`[FinanceSchema] Column check warning (${tableName}.${columnName}):`, err.message);
  }
}

async function runEnsureFinanceSchema(prisma) {
  if (!prisma) return;

  await ensureColumnExists(
    prisma,
    'branches',
    'invoiceNumberRequired',
    'ALTER TABLE `branches` ADD COLUMN `invoiceNumberRequired` BOOLEAN NOT NULL DEFAULT TRUE'
  );

  await ensureColumnExists(
    prisma,
    'branches',
    'walletBalance',
    'ALTER TABLE `branches` ADD COLUMN `walletBalance` DOUBLE NOT NULL DEFAULT 0'
  );

  await ensureColumnExists(
    prisma,
    'ISP',
    'walletBalance',
    'ALTER TABLE `ISP` ADD COLUMN `walletBalance` DOUBLE NOT NULL DEFAULT 0'
  );

  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`wallet_transactions\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`ispId\` INT NOT NULL,
        \`transactionType\` VARCHAR(50) NOT NULL,
        \`fromEntityType\` VARCHAR(30) NOT NULL,
        \`fromBranchId\` INT NULL,
        \`toEntityType\` VARCHAR(30) NOT NULL,
        \`toBranchId\` INT NULL,
        \`amount\` DOUBLE NOT NULL,
        \`paymentMethod\` VARCHAR(60) NOT NULL DEFAULT 'CASH',
        \`referenceNumber\` VARCHAR(120) NULL,
        \`notes\` TEXT NULL,
        \`fromBalanceBefore\` DOUBLE NULL,
        \`fromBalanceAfter\` DOUBLE NULL,
        \`toBalanceBefore\` DOUBLE NULL,
        \`toBalanceAfter\` DOUBLE NULL,
        \`performedById\` INT NULL,
        \`performedByName\` VARCHAR(150) NULL,
        \`createdAt\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        INDEX \`wallet_transactions_ispId_createdAt_idx\` (\`ispId\`, \`createdAt\`),
        INDEX \`wallet_transactions_ispId_transactionType_idx\` (\`ispId\`, \`transactionType\`),
        INDEX \`wallet_transactions_fromBranchId_idx\` (\`fromBranchId\`),
        INDEX \`wallet_transactions_toBranchId_idx\` (\`toBranchId\`)
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
  } catch (err) {
    console.warn('[FinanceSchema] Table check warning (wallet_transactions):', err.message);
  }
}

function ensureFinanceSchemaOnce(prisma) {
  if (!ensurePromise) {
    ensurePromise = runEnsureFinanceSchema(prisma).catch((err) => {
      ensurePromise = null;
      console.warn('[FinanceSchema] Bootstrap failed:', err.message);
    });
  }
  return ensurePromise;
}

module.exports = {
  ensureFinanceSchemaOnce,
  runEnsureFinanceSchema
};
