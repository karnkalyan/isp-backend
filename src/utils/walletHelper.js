const { ensureFinanceSchemaOnce } = require('./ensureFinanceSchema');

function roundMoney(val) {
  return Math.round(Number(val || 0) * 100) / 100;
}

/**
 * Resolve which wallet (Sub-Branch, Parent Organization, or Company Main Account)
 * is responsible for a customer's recharge/payment, validate sufficient balance
 * with a row-level lock (`FOR UPDATE`), deduct the amount, and record a
 * `RECHARGE_DEDUCTION` ledger entry in `wallet_transactions`.
 *
 * MUST be called inside a Prisma interactive transaction (`tx`).
 */
async function validateAndDeductWalletForRecharge(tx, {
  ispId,
  customer,
  selectedBranchId = null,
  amount,
  paymentMethod = 'CASH',
  referenceNumber = null,
  notes = null,
  performedById = null,
  performedByName = 'System'
}) {
  const numericAmount = roundMoney(amount);
  if (isNaN(numericAmount) || numericAmount <= 0) {
    return { skipped: true, amount: 0 };
  }

  const numericIspId = Number(ispId);
  let effectiveBranchId = customer?.subBranchId
    ? Number(customer.subBranchId)
    : (customer?.branchId ? Number(customer.branchId) : null);

  // If customer only has parent organization set (subBranchId is null) and caller is scoped to a child sub-branch,
  // prefer the caller's active sub-branch when it belongs to that organization.
  if (!customer?.subBranchId && selectedBranchId && Number(selectedBranchId) !== effectiveBranchId) {
    const selRows = await tx.$queryRawUnsafe(
      'SELECT id, parentId FROM `branches` WHERE id = ? AND ispId = ? AND isDeleted = 0 LIMIT 1',
      Number(selectedBranchId),
      numericIspId
    );
    const sel = selRows?.[0];
    if (sel && sel.parentId && (!effectiveBranchId || Number(sel.parentId) === effectiveBranchId)) {
      effectiveBranchId = Number(sel.id);
    }
  }

  const methodCode = String(paymentMethod || 'CASH').trim().toUpperCase().slice(0, 60);
  const refStr = referenceNumber ? String(referenceNumber).trim().slice(0, 120) : null;
  const notesStr = notes ? String(notes).trim() : null;

  if (effectiveBranchId) {
    let branchRows = await tx.$queryRawUnsafe(
      'SELECT id, name, code, parentId, walletBalance FROM `branches` WHERE id = ? AND ispId = ? AND isDeleted = 0 FOR UPDATE',
      effectiveBranchId,
      numericIspId
    );
    let branch = branchRows?.[0];
    if (!branch) {
      throw Object.assign(
        new Error('Customer branch/organization not found for wallet validation.'),
        { statusCode: 404 }
      );
    }

    // If customer is linked only to a parent Organization whose own wallet is insufficient,
    // and that organization has a single active sub-branch (common when org & branch share the same name),
    // resolve to that sub-branch wallet automatically.
    if (!branch.parentId && !customer?.subBranchId && roundMoney(branch.walletBalance) < numericAmount) {
      const childRows = await tx.$queryRawUnsafe(
        'SELECT id, name, code, parentId, walletBalance FROM `branches` WHERE parentId = ? AND ispId = ? AND isDeleted = 0 FOR UPDATE',
        Number(branch.id),
        numericIspId
      );
      if (Array.isArray(childRows) && childRows.length === 1) {
        branch = childRows[0];
        effectiveBranchId = Number(branch.id);
      }
    }

    const isSubBranch = Boolean(branch.parentId);
    let parentName = null;
    if (isSubBranch) {
      const parentRows = await tx.$queryRawUnsafe(
        'SELECT name FROM `branches` WHERE id = ? AND ispId = ? LIMIT 1',
        Number(branch.parentId),
        numericIspId
      );
      parentName = parentRows?.[0]?.name || null;
    }

    const balanceBefore = roundMoney(branch.walletBalance);
    if (balanceBefore < numericAmount) {
      const entityWord = isSubBranch ? 'branch' : 'organization';
      const hint = isSubBranch
        ? `Please transfer funds from ${parentName ? `parent organization "${parentName}"` : 'its parent organization'} first.`
        : 'Please allocate funds from the Company Main Account first.';
      throw Object.assign(
        new Error(
          `Insufficient wallet balance in ${entityWord} "${branch.name}". Available: NPR ${balanceBefore.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, Required: NPR ${numericAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. ${hint}`
        ),
        { statusCode: 400 }
      );
    }

    const balanceAfter = roundMoney(balanceBefore - numericAmount);
    await tx.$executeRawUnsafe(
      'UPDATE `branches` SET walletBalance = ? WHERE id = ?',
      balanceAfter,
      effectiveBranchId
    );

    const fromEntityType = isSubBranch ? 'BRANCH' : 'ORGANIZATION';
    await tx.$executeRawUnsafe(
      `INSERT INTO \`wallet_transactions\`
        (ispId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
       VALUES (?, 'RECHARGE_DEDUCTION', ?, ?, 'CUSTOMER', NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NOW(3))`,
      numericIspId,
      fromEntityType,
      effectiveBranchId,
      numericAmount,
      methodCode,
      refStr,
      notesStr,
      balanceBefore,
      balanceAfter,
      performedById ? Number(performedById) : null,
      performedByName
    );

    return {
      skipped: false,
      entityType: fromEntityType,
      branchId: effectiveBranchId,
      entityName: branch.name,
      amount: numericAmount,
      balanceBefore,
      balanceAfter
    };
  }

  // Fallback for direct Company customers (no branch/organization assigned)
  const ispRows = await tx.$queryRawUnsafe(
    'SELECT id, companyName, walletBalance FROM `ISP` WHERE id = ? FOR UPDATE',
    numericIspId
  );
  const isp = ispRows?.[0];
  if (!isp) {
    throw Object.assign(new Error('Company account not found for wallet validation.'), { statusCode: 404 });
  }

  const balanceBefore = roundMoney(isp.walletBalance);
  if (balanceBefore < numericAmount) {
    throw Object.assign(
      new Error(
        `Insufficient Company Main Account wallet balance. Available: NPR ${balanceBefore.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, Required: NPR ${numericAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Please add funds to the Company Wallet first.`
      ),
      { statusCode: 400 }
    );
  }

  const balanceAfter = roundMoney(balanceBefore - numericAmount);
  await tx.$executeRawUnsafe(
    'UPDATE `ISP` SET walletBalance = ? WHERE id = ?',
    balanceAfter,
    numericIspId
  );

  await tx.$executeRawUnsafe(
    `INSERT INTO \`wallet_transactions\`
      (ispId, transactionType, fromEntityType, fromBranchId, toEntityType, toBranchId, amount, paymentMethod, referenceNumber, notes, fromBalanceBefore, fromBalanceAfter, toBalanceBefore, toBalanceAfter, performedById, performedByName, createdAt)
     VALUES (?, 'RECHARGE_DEDUCTION', 'COMPANY', NULL, 'CUSTOMER', NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NOW(3))`,
    numericIspId,
    numericAmount,
    methodCode,
    refStr,
    notesStr,
    balanceBefore,
    balanceAfter,
    performedById ? Number(performedById) : null,
    performedByName
  );

  return {
    skipped: false,
    entityType: 'COMPANY',
    branchId: null,
    entityName: isp.companyName || 'Company Main Account',
    amount: numericAmount,
    balanceBefore,
    balanceAfter
  };
}

/**
 * Ensure finance schema exists before entering a `$transaction` (since DDL causes implicit commits in MySQL).
 */
async function ensureWalletSchemaBeforeTx(prisma) {
  await ensureFinanceSchemaOnce(prisma);
}

async function getBranchCreditPolicy(prismaOrTx, { ispId, customer }) {
  await ensureFinanceSchemaOnce(prismaOrTx);
  const effectiveBranchId = customer?.subBranchId
    ? Number(customer.subBranchId)
    : (customer?.branchId ? Number(customer.branchId) : null);
  if (!effectiveBranchId) {
    return { allowCredit: true, deductBalanceOnCredit: true, allowTrialToActive: true, branchName: null };
  }
  const rows = await prismaOrTx.$queryRawUnsafe(
    'SELECT id, name, allowCredit, deductBalanceOnCredit, allowTrialToActive FROM `branches` WHERE id = ? AND ispId = ? AND isDeleted = 0 LIMIT 1',
    effectiveBranchId,
    Number(ispId)
  ).catch(() => []);
  const row = rows?.[0];
  if (!row) {
    return { allowCredit: true, deductBalanceOnCredit: true, allowTrialToActive: true, branchName: null };
  }
  return {
    allowCredit: row.allowCredit !== 0 && row.allowCredit !== false,
    deductBalanceOnCredit: row.deductBalanceOnCredit !== 0 && row.deductBalanceOnCredit !== false,
    allowTrialToActive: row.allowTrialToActive !== 0 && row.allowTrialToActive !== false,
    branchName: row.name || null
  };
}

async function hasCreditOrderWalletDeduction(tx, { ispId, orderId }) {
  if (!orderId) return false;
  const rows = await tx.$queryRawUnsafe(
    'SELECT id FROM `wallet_transactions` WHERE ispId = ? AND transactionType = ? AND referenceNumber = ? LIMIT 1',
    Number(ispId),
    'RECHARGE_DEDUCT',
    `CREDIT-ORD-${Number(orderId)}`
  ).catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

module.exports = {
  roundMoney,
  validateAndDeductWalletForRecharge,
  ensureWalletSchemaBeforeTx,
  getBranchCreditPolicy,
  hasCreditOrderWalletDeduction
};
