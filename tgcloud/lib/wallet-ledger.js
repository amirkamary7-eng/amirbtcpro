// tgcloud/lib/wallet-ledger.js
// Atomic Wallet & Immutable Financial Ledger Repository for AmirBTC on Telegram Serverless SQLite.
//
// Mandatory Invariants:
// 1. No repository may ever INSERT/UPDATE/DELETE `token_balances` directly; all mutations flow
//    through `token_transactions` -> `trg_token_tx_after_insert`.
// 2. Only `status = "completed"` settlement entries may enter `token_transactions` or affect balances.
// 3. Every financial mutation requires a non-empty `ref_id` for strict idempotency.
// 4. On `ref_id` collision, `user_id`, signed `amount`, `tx_type`, and `status` must match
//    the existing ledger row; any mismatch throws `IDEMPOTENCY_CONFLICT_MISMATCH`.

function assertPositiveInteger(amount, opName) {
  const n = Number(amount);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`WALLET_INVALID_AMOUNT [${opName}]: Amount must be a positive integer (> 0), got ${amount}`);
  }
  return n;
}

function assertValidRefId(refId, opName) {
  if (typeof refId !== "string" || refId.trim().length < 3) {
    throw new Error(`WALLET_MISSING_REF_ID [${opName}]: A unique idempotency refId (>= 3 chars) is mandatory`);
  }
  return refId.trim();
}

function validateIdempotentMatch(existingTx, { userId, expectedSignedAmount, txType, refId, opName }) {
  if (!existingTx) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: ref_id "${refId}" triggered UNIQUE conflict but row was not found`
    );
  }
  const sameUser = String(existingTx.user_id) === String(userId);
  const sameAmount = Number(existingTx.amount) === Number(expectedSignedAmount);
  const sameType = String(existingTx.tx_type) === String(txType);
  const isCompleted = String(existingTx.status) === "completed";

  if (!sameUser || !sameAmount || !sameType || !isCompleted) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: ref_id "${refId}" is already bound to (user_id=${existingTx.user_id}, amount=${existingTx.amount}, tx_type=${existingTx.tx_type}, status=${existingTx.status}), cannot reuse for (user_id=${userId}, amount=${expectedSignedAmount}, tx_type=${txType})`
    );
  }
}

export async function getBalance(db, userId, options = {}) {
  const p = options.prefix || "";
  const uid = String(userId);
  const row = await db.get(
    `SELECT user_id, balance, seq, last_tx_id, updated_at FROM ${p}token_balances WHERE user_id = :uid`,
    { ":uid": uid }
  );
  if (!row) {
    return {
      userId: uid,
      balance: 0,
      seq: 0,
      lastTxId: 0,
      last_tx_id: 0,
      exists: false,
    };
  }
  return {
    userId: row.user_id,
    balance: Number(row.balance),
    seq: Number(row.seq),
    lastTxId: Number(row.last_tx_id),
    last_tx_id: Number(row.last_tx_id),
    exists: true,
  };
}

/**
 * Credits tokens to a user's wallet strictly through the immutable `token_transactions` ledger.
 * Validates full operation identity (`user_id`, `+amount`, `tx_type`, `status`) on idempotent retry.
 */
export async function creditTokens(
  db,
  { userId, amount, txType = "reward", description = "", refId, status = "completed", source = "system", metadata = {} },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const posAmount = assertPositiveInteger(amount, "creditTokens");
  const cleanRefId = assertValidRefId(refId, "creditTokens");
  const cleanType = String(txType);
  const cleanStatus = String(status || "completed");
  if (cleanStatus !== "completed") {
    throw new Error(`LEDGER_SETTLEMENT_REQUIRED [creditTokens]: Only completed settlements may enter token_transactions, got status="${cleanStatus}"`);
  }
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
        ":type": cleanType,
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
      validateIdempotentMatch(existingTx, {
        userId: uid,
        expectedSignedAmount: posAmount,
        txType: cleanType,
        refId: cleanRefId,
        opName: "creditTokens",
      });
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
 * Validates full operation identity (`user_id`, `-amount`, `tx_type`, `status`) on idempotent retry.
 */
export async function debitTokens(
  db,
  { userId, amount, txType = "spend", description = "", refId, status = "completed", source = "system", metadata = {} },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const posAmount = assertPositiveInteger(amount, "debitTokens");
  const negAmount = -posAmount;
  const cleanRefId = assertValidRefId(refId, "debitTokens");
  const cleanType = String(txType);
  const cleanStatus = String(status || "completed");
  if (cleanStatus !== "completed") {
    throw new Error(`LEDGER_SETTLEMENT_REQUIRED [debitTokens]: Only completed settlements may enter token_transactions, got status="${cleanStatus}"`);
  }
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
        ":type": cleanType,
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
      validateIdempotentMatch(existingTx, {
        userId: uid,
        expectedSignedAmount: negAmount,
        txType: cleanType,
        refId: cleanRefId,
        opName: "debitTokens",
      });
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
 * Never mutates or deletes the original debit row. Guaranteed idempotent via `refund:tx:${originalTx.id}`.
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

  // Idempotently settle any matching pending_refunds row (even on retry if prior run crashed before this step)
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

function getPreviousCalendarDateStr(dateStr) {
  const [year, month, day] = String(dateStr).split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Replaces PostgreSQL `claim_daily_checkin` stored function with crash-safe, idempotent
 * Ledger settlement + conditional streak update (`WHERE last_claim_date IS NULL OR last_claim_date < :dt`).
 */
export async function claimDailyCheckin(
  db,
  { userId, dayDate, claimDate, baseReward = 10, bonusReward = 0 },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const resolvedDate = String(dayDate || claimDate || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(resolvedDate)) {
    throw new Error(`LEDGER_VALIDATION_ERROR [claimDailyCheckin]: Valid YYYY-MM-DD dayDate is required (got: ${resolvedDate})`);
  }
  const dateStr = resolvedDate;
  const yesterdayStr = getPreviousCalendarDateStr(dateStr);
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

  if (options.simulateFailBeforeStreakUpdate) {
    throw new Error("CHECKIN_INTERRUPTED_BEFORE_STREAK_UPDATE");
  }

  // Always run idempotent streak update guarded by `WHERE last_claim_date IS NULL OR last_claim_date < :dt`.
  // Consecutive day (`last_claim_date = :yesterday`) advances `(streak_day % 7) + 1`;
  // non-consecutive gap (`last_claim_date < :yesterday`) resets `streak_day` to 1.
  // If a prior attempt crashed after creditTokens and before streak update, retrying
  // receives creditRes.idempotent === true and self-heals daily_checkin_streaks!
  await db.run(
    `INSERT INTO ${p}daily_checkin_streaks
     (user_id, streak_day, last_claim_date, cycle_count, updated_at)
     VALUES (:uid, 1, :dt, 0, unixepoch())
     ON CONFLICT(user_id) DO UPDATE SET
       streak_day = CASE
         WHEN ${p}daily_checkin_streaks.last_claim_date = :yesterday THEN (${p}daily_checkin_streaks.streak_day % 7) + 1
         ELSE 1
       END,
       last_claim_date = :dt,
       cycle_count = CASE
         WHEN ${p}daily_checkin_streaks.last_claim_date = :yesterday AND ${p}daily_checkin_streaks.streak_day >= 7 THEN ${p}daily_checkin_streaks.cycle_count + 1
         ELSE ${p}daily_checkin_streaks.cycle_count
       END,
       updated_at = unixepoch()
     WHERE ${p}daily_checkin_streaks.last_claim_date IS NULL
        OR ${p}daily_checkin_streaks.last_claim_date < :dt`,
    { ":uid": uid, ":dt": dateStr, ":yesterday": yesterdayStr }
  );

  const streakRow = await db.get(
    `SELECT streak_day, last_claim_date, cycle_count FROM ${p}daily_checkin_streaks WHERE user_id = :uid`,
    { ":uid": uid }
  );

  return {
    ...creditRes,
    claimDate: dateStr,
    streak: streakRow || { streak_day: 1, last_claim_date: dateStr, cycle_count: 0 },
  };
}

/**
 * Replaces PostgreSQL `claim_mission_reward` stored function with period-scoped `ref_id`
 * (`mission:${uid}:${mid}:${periodDate}`) and crash-safe recovery order:
 * 1. Upsert mission_progress with `completed = 1` (without prematurely locking `rewarded = 1`).
 * 2. Credit tokens via immutable ledger (`creditTokens`).
 * 3. Mark `rewarded = 1` in `mission_progress`.
 * If interrupted at any step, retrying `claimMissionReward` neither loses the reward nor double-credits.
 */
export async function claimMissionReward(
  db,
  { userId, missionId, category = "general", amount, rewardAmount, dailyDate, weekStart, periodKey, targetCount = 1 },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const mid = String(missionId);
  const rawAmt = amount !== undefined ? amount : rewardAmount;
  const cleanAmount = assertPositiveInteger(rawAmt, "claimMissionReward");
  const cleanWeekStart = weekStart ? String(weekStart).trim() : null;
  const cleanPeriodKey = periodKey
    ? String(periodKey).replace(/^(weekly|daily):/, "").trim()
    : null;
  const periodDate = String(
    cleanWeekStart || cleanPeriodKey || dailyDate || new Date().toISOString().slice(0, 10)
  ).trim();
  const cleanTargetCount = Math.max(1, Number(targetCount) || 1);
  const refId = `mission:${uid}:${mid}:${periodDate}`;

  // Step 1: Record completion without prematurely setting rewarded = 1
  await db.run(
    `INSERT INTO ${p}mission_progress (user_id, mission_id, progress_count, target_count, completed, rewarded, daily_date, week_start, updated_at)
     VALUES (:uid, :mid, :tc, :tc, 1, 0, :dt, :ws, unixepoch())
     ON CONFLICT(user_id, mission_id, daily_date) DO UPDATE SET
       progress_count = :tc,
       target_count = :tc,
       completed = 1,
       week_start = COALESCE(excluded.week_start, ${p}mission_progress.week_start),
       updated_at = unixepoch()`,
    {
      ":uid": uid,
      ":mid": mid,
      ":tc": cleanTargetCount,
      ":dt": periodDate,
      ":ws": cleanWeekStart,
    }
  );

  if (options.simulateFailBeforeCredit) {
    throw new Error("MISSION_INTERRUPTED_BEFORE_CREDIT");
  }

  // Step 2: Settle reward in immutable ledger (idempotent on refId)
  const creditRes = await creditTokens(
    db,
    {
      userId: uid,
      amount: cleanAmount,
      txType: "mission_reward",
      description: `Mission reward: ${mid} (${periodDate})`,
      refId,
      source: "mission_engine",
      metadata: {
        missionId: mid,
        category,
        dailyDate: periodDate,
        weekStart: cleanWeekStart,
        periodKey: periodKey || periodDate,
      },
    },
    options
  );

  if (options.simulateFailBeforeMarkRewarded) {
    throw new Error("MISSION_INTERRUPTED_BEFORE_MARK_REWARDED");
  }

  // Step 3: Mark mission_progress as rewarded = 1
  await db.run(
    `UPDATE ${p}mission_progress
     SET progress_count = :tc,
         target_count = :tc,
         completed = 1,
         rewarded = 1,
         week_start = COALESCE(:ws, week_start),
         updated_at = unixepoch()
     WHERE user_id = :uid AND mission_id = :mid AND daily_date = :dt`,
    {
      ":uid": uid,
      ":mid": mid,
      ":tc": cleanTargetCount,
      ":dt": periodDate,
      ":ws": cleanWeekStart,
    }
  );

  return {
    ...creditRes,
    missionId: mid,
    dailyDate: periodDate,
    weekStart: cleanWeekStart,
    periodKey: periodKey || periodDate,
    refId,
  };
}

/**
 * Verifies 100% mathematical parity between eligible (`status = "completed"`) `token_transactions`
 * and `token_balances` for a user.
 */
export async function verifyUserLedgerParity(db, userId, options = {}) {
  const p = options.prefix || "";
  const uid = String(userId);

  const ledgerAgg = await db.get(
    `SELECT COALESCE(SUM(amount), 0) AS ledger_sum,
            COUNT(*) AS tx_count,
            COALESCE(MAX(id), 0) AS max_tx_id
     FROM ${p}token_transactions
     WHERE user_id = :uid AND status = 'completed'`,
    { ":uid": uid }
  );

  const nonCompletedRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM ${p}token_transactions WHERE user_id = :uid AND status != 'completed'`,
    { ":uid": uid }
  );

  const bal = await getBalance(db, uid, options);
  const ledgerSum = Number(ledgerAgg.ledger_sum);
  const txCount = Number(ledgerAgg.tx_count);
  const maxTxId = Number(ledgerAgg.max_tx_id);
  const nonCompletedCount = Number(nonCompletedRow?.cnt || 0);

  const parityOk =
    bal.balance === ledgerSum &&
    bal.seq === txCount &&
    bal.lastTxId === maxTxId &&
    nonCompletedCount === 0;

  return {
    parityOk,
    userId: uid,
    balanceTable: bal,
    ledgerAggregate: {
      ledgerSum,
      txCount,
      maxTxId,
      nonCompletedCount,
    },
  };
}
