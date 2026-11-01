// tgcloud/lib/wallet-ledger.js
// Immutable Ledger-driven Wallet Engine for AmirBTC on Telegram Serverless SQLite.
//
// MANDATORY CONTROLS ENFORCED:
// 1. NEVER writes directly to `token_balances` (all balance updates happen via SQLite trigger `trg_token_tx_after_insert`).
// 2. NEVER executes UPDATE or DELETE on `token_transactions` (blocked by SQLite triggers `trg_token_tx_no_update` / `trg_token_tx_no_delete`).
// 3. Every financial mutation (credit, debit, refund, check-in, mission claim) requires a deterministic `refId`
//    enforced by `idx_token_transactions_ref_id_unique`.
// 4. Overdrafts (`balance < 0`) are atomically rejected by SQLite `CHECK (balance >= 0)` inside the same statement.

function assertValidRefId(refId, operationName) {
  if (typeof refId !== "string" || refId.trim().length === 0) {
    throw new Error(`WALLET_IDEMPOTENCY_REQUIRED: refId is mandatory for ${operationName}`);
  }
  return refId.trim();
}

function assertPositiveInteger(amount, operationName) {
  const n = Number(amount);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`WALLET_INVALID_AMOUNT: ${operationName} requires a positive integer amount (got ${amount})`);
  }
  return n;
}

export async function getBalance(db, userId, options = {}) {
  const p = options.prefix || "";
  const uid = String(userId);
  const row = await db.get(
    `SELECT user_id, balance, seq, last_tx_id, created_at, updated_at
     FROM ${p}token_balances
     WHERE user_id = :uid`,
    { ":uid": uid }
  );
  if (!row) {
    return {
      user_id: uid,
      balance: 0,
      seq: 0,
      last_tx_id: 0,
    };
  }
  return {
    user_id: row.user_id,
    balance: Number(row.balance),
    seq: Number(row.seq),
    last_tx_id: Number(row.last_tx_id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Credits tokens to a user's wallet strictly through the immutable `token_transactions` ledger.
 */
export async function creditTokens(
  db,
  { userId, amount, txType = "reward", description = "", refId, source = "system", metadata = {} },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const posAmount = assertPositiveInteger(amount, "creditTokens");
  const cleanRefId = assertValidRefId(refId, "creditTokens");
  const metaStr = typeof metadata === "string" ? metadata : JSON.stringify(metadata || {});

  try {
    const res = await db.run(
      `INSERT INTO ${p}token_transactions
       (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, :amt, :type, :desc, :ref, 'completed', :src, :meta)
       RETURNING *`,
      {
        ":uid": uid,
        ":amt": posAmount,
        ":type": String(txType),
        ":desc": String(description || ""),
        ":ref": cleanRefId,
        ":src": String(source || "system"),
        ":meta": metaStr,
      }
    );

    const tx = res.rows && res.rows[0] ? res.rows[0] : null;
    const bal = await getBalance(db, uid, options);
    return {
      ok: true,
      idempotent: false,
      transaction: tx,
      balance: bal.balance,
      seq: bal.seq,
    };
  } catch (err) {
    const msg = String(err.message || err);
    if (msg.includes("UNIQUE constraint failed") && msg.includes("ref_id")) {
      const existingTx = await db.get(
        `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref`,
        { ":ref": cleanRefId }
      );
      const bal = await getBalance(db, uid, options);
      return {
        ok: true,
        idempotent: true,
        transaction: existingTx,
        balance: bal.balance,
        seq: bal.seq,
      };
    }
    throw err;
  }
}

/**
 * Debits tokens from a user's wallet strictly through the immutable `token_transactions` ledger.
 * Atomic overdraft protection is enforced by `trg_token_tx_after_insert` + `CHECK (balance >= 0)`.
 */
export async function debitTokens(
  db,
  { userId, amount, txType = "spend", description = "", refId, source = "system", metadata = {} },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const posAmount = assertPositiveInteger(amount, "debitTokens");
  const negAmount = -posAmount;
  const cleanRefId = assertValidRefId(refId, "debitTokens");
  const metaStr = typeof metadata === "string" ? metadata : JSON.stringify(metadata || {});

  try {
    const res = await db.run(
      `INSERT INTO ${p}token_transactions
       (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, :amt, :type, :desc, :ref, 'completed', :src, :meta)
       RETURNING *`,
      {
        ":uid": uid,
        ":amt": negAmount,
        ":type": String(txType),
        ":desc": String(description || ""),
        ":ref": cleanRefId,
        ":src": String(source || "system"),
        ":meta": metaStr,
      }
    );

    const tx = res.rows && res.rows[0] ? res.rows[0] : null;
    const bal = await getBalance(db, uid, options);
    return {
      ok: true,
      idempotent: false,
      transaction: tx,
      balance: bal.balance,
      seq: bal.seq,
    };
  } catch (err) {
    const msg = String(err.message || err);
    if (msg.includes("UNIQUE constraint failed") && msg.includes("ref_id")) {
      const existingTx = await db.get(
        `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref`,
        { ":ref": cleanRefId }
      );
      const bal = await getBalance(db, uid, options);
      return {
        ok: true,
        idempotent: true,
        transaction: existingTx,
        balance: bal.balance,
        seq: bal.seq,
      };
    }
    if (msg.includes("CHECK constraint failed") && msg.includes("balance >= 0")) {
      const bal = await getBalance(db, uid, options);
      return {
        ok: false,
        error: "INSUFFICIENT_BALANCE",
        requestedDebit: posAmount,
        balance: bal.balance,
        seq: bal.seq,
      };
    }
    throw err;
  }
}

/**
 * Refunds a previous debit transaction by appending a compensating credit entry to `token_transactions`.
 * Never mutates or deletes the original debit row. Guaranteed idempotent via `refund:${originalTx.id}`.
 */
export async function refundTransaction(
  db,
  { originalTxId, originalRefId, reason = "Automated refund", refId, source = "refund_engine", metadata = {} },
  options = {}
) {
  const p = options.prefix || "";
  let origTx = null;
  if (originalTxId != null) {
    origTx = await db.get(
      `SELECT * FROM ${p}token_transactions WHERE id = :id`,
      { ":id": Number(originalTxId) }
    );
  } else if (originalRefId) {
    origTx = await db.get(
      `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref`,
      { ":ref": String(originalRefId) }
    );
  }

  if (!origTx) {
    throw new Error("WALLET_REFUND_TARGET_NOT_FOUND: Original debit transaction does not exist");
  }
  if (Number(origTx.amount) >= 0) {
    throw new Error(
      `WALLET_REFUND_INVALID_TARGET: Transaction id=${origTx.id} has positive amount (${origTx.amount}) and cannot be refunded`
    );
  }

  const refundAmount = Math.abs(Number(origTx.amount));
  const deterministicRefId = refId ? String(refId).trim() : `refund:tx:${origTx.id}`;

  const creditRes = await creditTokens(
    db,
    {
      userId: origTx.user_id,
      amount: refundAmount,
      txType: "refund",
      description: `${reason} (Refund of tx #${origTx.id})`,
      refId: deterministicRefId,
      source,
      metadata: {
        ...metadata,
        refundedTxId: origTx.id,
        refundedRefId: origTx.ref_id,
        reason,
      },
    },
    options
  );

  // If there is a tracking row in pending_refunds, mark it settled
  await db.run(
    `UPDATE ${p}pending_refunds
     SET status = 'completed', updated_at = unixepoch()
     WHERE user_id = :uid AND status = 'pending' AND amount = :amt`,
    { ":uid": origTx.user_id, ":amt": refundAmount }
  );

  return {
    ...creditRes,
    refundedTxId: origTx.id,
    refundAmount,
  };
}

/**
 * Replaces PostgreSQL `claim_daily_checkin` stored function with Ledger idempotency.
 */
export async function claimDailyCheckin(
  db,
  { userId, dayDate, baseReward = 10, bonusReward = 0 },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const dateStr = dayDate || new Date().toISOString().slice(0, 10);
  const totalReward = assertPositiveInteger(Number(baseReward) + Number(bonusReward), "claimDailyCheckin");
  const refId = `checkin:${uid}:${dateStr}`;

  const creditRes = await creditTokens(
    db,
    {
      userId: uid,
      amount: totalReward,
      txType: "daily_checkin",
      description: `Daily check-in reward (${dateStr})`,
      refId,
      source: "daily_checkin",
      metadata: { dayDate: dateStr, baseReward, bonusReward },
    },
    options
  );

  if (!creditRes.idempotent) {
    await db.run(
      `INSERT INTO ${p}daily_checkin_streaks
       (user_id, streak_day, last_claim_date, cycle_count, updated_at)
       VALUES (:uid, 1, :dt, 0, unixepoch())
       ON CONFLICT(user_id) DO UPDATE SET
         streak_day = (${p}daily_checkin_streaks.streak_day % 7) + 1,
         last_claim_date = :dt,
         cycle_count = CASE WHEN ${p}daily_checkin_streaks.streak_day >= 7 THEN ${p}daily_checkin_streaks.cycle_count + 1 ELSE ${p}daily_checkin_streaks.cycle_count END,
         updated_at = unixepoch()`,
      { ":uid": uid, ":dt": dateStr }
    );
  }

  return creditRes;
}

/**
 * Replaces PostgreSQL `claim_mission_reward` stored function with unique constraint + Ledger idempotency.
 */
export async function claimMissionReward(
  db,
  { userId, missionId, category = "general", amount },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const mid = String(missionId);
  const rewardAmount = assertPositiveInteger(amount, "claimMissionReward");
  const refId = `mission:${uid}:${mid}`;

  const todayStr = new Date().toISOString().slice(0, 10);
  await db.run(
    `INSERT INTO ${p}mission_progress (user_id, mission_id, progress_count, target_count, completed, rewarded, daily_date, updated_at)
     VALUES (:uid, :mid, 1, 1, 1, 1, :dt, unixepoch())
     ON CONFLICT(user_id, mission_id, daily_date) DO UPDATE SET
       completed = 1,
       rewarded = 1,
       updated_at = unixepoch()`,
    { ":uid": uid, ":mid": mid, ":dt": todayStr }
  );

  return await creditTokens(
    db,
    {
      userId: uid,
      amount: rewardAmount,
      txType: "mission_reward",
      description: `Mission reward: ${mid}`,
      refId,
      source: "mission_engine",
      metadata: { missionId: mid, category },
    },
    options
  );
}

/**
 * Verifies 100% mathematical parity between `token_transactions` and `token_balances` for a user.
 */
export async function verifyUserLedgerParity(db, userId, options = {}) {
  const p = options.prefix || "";
  const uid = String(userId);
  const ledgerAgg = await db.get(
    `SELECT COALESCE(SUM(amount), 0) AS ledger_sum,
            COUNT(*) AS tx_count,
            COALESCE(MAX(id), 0) AS max_tx_id
     FROM ${p}token_transactions
     WHERE user_id = :uid`,
    { ":uid": uid }
  );
  const bal = await getBalance(db, uid, options);

  const ledgerSum = Number(ledgerAgg.ledger_sum);
  const txCount = Number(ledgerAgg.tx_count);
  const maxTxId = Number(ledgerAgg.max_tx_id);

  const parityOk =
    bal.balance === ledgerSum &&
    bal.seq === txCount &&
    bal.last_tx_id === maxTxId;

  return {
    parityOk,
    userId: uid,
    balanceTable: bal,
    ledgerAggregate: {
      ledgerSum,
      txCount,
      maxTxId,
    },
  };
}
