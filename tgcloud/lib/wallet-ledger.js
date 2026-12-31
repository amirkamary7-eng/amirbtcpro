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

/**
 * Validates whether `dateStr` is a strictly valid YYYY-MM-DD Gregorian calendar date string.
 * Enforces leap-year rules and exact month day bounds. Rejects any non-string or malformed input.
 */
export function isValidGregorianDate(dateStr) {
  if (typeof dateStr !== "string") return false;
  const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (year < 1970 || year > 2100) return false;
  if (month < 1 || month > 12) return false;

  const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  const daysInMonth = [
    31,
    isLeap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];

  return day >= 1 && day <= daysInMonth[month - 1];
}

/**
 * Calculates the exact signed difference in calendar days (dateStr2 - dateStr1)
 * between two valid YYYY-MM-DD date strings based on UTC day boundaries.
 */
export function getCalendarDayDiff(dateStr1, dateStr2) {
  if (!isValidGregorianDate(dateStr1) || !isValidGregorianDate(dateStr2)) {
    throw new Error(`INVALID_DATE_DIFF_INPUT: Both dates must be valid YYYY-MM-DD Gregorian dates, got "${dateStr1}" and "${dateStr2}"`);
  }
  const [y1, m1, d1] = dateStr1.split("-").map(Number);
  const [y2, m2, d2] = dateStr2.split("-").map(Number);
  const ms1 = Date.UTC(y1, m1 - 1, d1);
  const ms2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((ms2 - ms1) / 86400000);
}

/**
 * Strictly parses and validates daily check-in metadata without coercion.
 * Enforces exact types: dayDate (valid YYYY-MM-DD), baseReward (= 10), bonusReward (0 or 40).
 * Rejects unexpected keys, arrays, nulls, negative numbers, numeric strings, and mismatched dates.
 */
export function validateCheckinMetadataStrict(rawMeta, expectedDate) {
  let meta = rawMeta;
  if (typeof rawMeta === "string") {
    try {
      meta = JSON.parse(rawMeta);
    } catch {
      throw new Error("LEDGER_METADATA_CORRUPTED: Metadata is malformed JSON string");
    }
  }

  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw new Error("LEDGER_METADATA_INVALID: Metadata must be a non-null plain object");
  }

  const proto = Object.getPrototypeOf(meta);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error("LEDGER_METADATA_INVALID: Metadata must be a plain object with Object.prototype or null prototype");
  }

  const ownKeys = Reflect.ownKeys(meta);
  const allowedKeys = ["baseReward", "bonusReward", "dayDate"];
  const allowedSet = new Set(allowedKeys);

  if (ownKeys.length !== allowedKeys.length || !ownKeys.every((k) => typeof k === "string" && allowedSet.has(k))) {
    const formatted = ownKeys.map((k) => (typeof k === "symbol" ? k.toString() : String(k))).join(", ");
    throw new Error(`LEDGER_METADATA_KEYS_VIOLATION: Metadata keys must be exactly [baseReward, bonusReward, dayDate], got [${formatted}]`);
  }

  for (const key of allowedKeys) {
    const desc = Object.getOwnPropertyDescriptor(meta, key);
    if (!desc) {
      throw new Error(`LEDGER_METADATA_DESCRIPTOR_INVALID: Missing property descriptor for key "${key}"`);
    }
    if (typeof desc.get !== "undefined" || typeof desc.set !== "undefined" || !("value" in desc)) {
      throw new Error(`LEDGER_METADATA_DESCRIPTOR_INVALID: Accessor properties (getters/setters) are forbidden in metadata for key "${key}"`);
    }
    if (!desc.enumerable) {
      throw new Error(`LEDGER_METADATA_DESCRIPTOR_INVALID: Metadata property "${key}" must be enumerable`);
    }
  }

  if (typeof meta.dayDate !== "string" || !isValidGregorianDate(meta.dayDate)) {
    throw new Error(`LEDGER_METADATA_DATE_INVALID: Invalid Gregorian dayDate in metadata: ${meta.dayDate}`);
  }

  if (expectedDate && meta.dayDate !== expectedDate) {
    throw new Error(`LEDGER_METADATA_DATE_MISMATCH: Metadata dayDate "${meta.dayDate}" does not match expected "${expectedDate}"`);
  }

  if (typeof meta.baseReward !== "number" || !Number.isSafeInteger(meta.baseReward) || meta.baseReward !== 10) {
    throw new Error(`LEDGER_METADATA_BASE_REWARD_INVALID: baseReward must be safe integer 10, got ${meta.baseReward}`);
  }

  if (
    typeof meta.bonusReward !== "number" ||
    !Number.isSafeInteger(meta.bonusReward) ||
    (meta.bonusReward !== 0 && meta.bonusReward !== 40)
  ) {
    throw new Error(`LEDGER_METADATA_BONUS_REWARD_INVALID: bonusReward must be safe integer 0 or 40, got ${meta.bonusReward}`);
  }

  return {
    dayDate: meta.dayDate,
    baseReward: meta.baseReward,
    bonusReward: meta.bonusReward,
  };
}

/**
 * Deterministically reconstructs check-in streak and cycle count exclusively from validated ledger history.
 * Requires expectedUserId and enforces strict row and ref_id user identity.
 * Orders records strictly by dayDate ASC, then id ASC.
 * Rejects corrupt records, duplicate dates, future dates, and invalid chain proofs (Fail-Closed).
 * Zero DB writes; pure deterministic state projection engine.
 *
 * CONTRACT NOTE ON ARBITRARY PARTIAL / TRUNCATED HISTORY:
 * The helper cannot detect arbitrary incomplete history without authoritative completeness evidence.
 * If the caller supplies a partial history slice (such as from a query with LIMIT or OFFSET) that
 * consists of consecutive days with bonusReward === 0, the engine CANNOT detect that older records
 * exist or were omitted, because a 2-day or 3-day consecutive slice with base rewards is mathematically
 * indistinguishable from a user whose entire history consists of 2 or 3 claims.
 * The helper only detects omissions when an inconsistency is created in the mathematical reward proof —
 * specifically when bonusReward === 40 appears without its 6 preceding consecutive days (DAY7_PROOF_VIOLATION),
 * or when 7 consecutive days lack the bonus (DAY7_INCONSISTENCY).
 * The helper does not guarantee detection of arbitrary truncated history, and callers must provide
 * complete ledger records to guarantee accurate streak state.
 */
function getRowOwnDataProperty(row, prop, errorCode) {
  const desc = Object.getOwnPropertyDescriptor(row, prop);
  if (!desc) {
    throw new Error(`${errorCode}: Check-in row missing own property "${prop}"`);
  }
  if (typeof desc.get !== "undefined" || typeof desc.set !== "undefined" || !("value" in desc)) {
    throw new Error(`${errorCode}: Check-in row property "${prop}" must be an own data property, accessor forbidden`);
  }
  return desc.value;
}

export function reconstructStreakFromLedger(records, currentTehranDate, expectedUserId) {
  if (typeof expectedUserId !== "string" || !/^[0-9]+$/.test(expectedUserId)) {
    throw new Error(`INVALID_EXPECTED_USER_ID: expectedUserId must be a non-empty numeric string, got "${expectedUserId}"`);
  }

  if (typeof currentTehranDate !== "string" || !isValidGregorianDate(currentTehranDate)) {
    throw new Error(`INVALID_TEHRAN_DATE: currentTehranDate must be a valid YYYY-MM-DD Gregorian date, got "${currentTehranDate}"`);
  }

  if (!Array.isArray(records)) {
    throw new Error(`INVALID_RECORDS_ARRAY: records must be an array, got ${records === null ? "null" : typeof records}`);
  }

  if (records.length === 0) {
    return {
      streak_day: 0,
      cycle_count: 0,
      last_claim_date: "1970-01-01",
      is_today_claimed: false,
      next_streak_day: 1,
      next_base_reward: 10,
      next_bonus_reward: 0,
      next_total_reward: 10,
      total_valid_records: 0,
    };
  }

  const cleanRecords = [];
  for (const row of records) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("LEDGER_RECORD_INVALID: Record row must be a non-null plain object");
    }
    const proto = Object.getPrototypeOf(row);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("LEDGER_RECORD_INVALID: Record row must have Object.prototype or null prototype");
    }

    const rowId = getRowOwnDataProperty(row, "id", "LEDGER_INVALID_ROW_ID");
    if (typeof rowId !== "number" || !Number.isSafeInteger(rowId) || rowId <= 0) {
      throw new Error(`LEDGER_INVALID_ROW_ID: Check-in row has invalid id=${rowId} (positive safe integer required)`);
    }

    const rowUserId = getRowOwnDataProperty(row, "user_id", "LEDGER_INVALID_USER_ID");
    if (typeof rowUserId !== "string" || !/^[0-9]+$/.test(rowUserId)) {
      throw new Error(`LEDGER_INVALID_USER_ID: Check-in row id=${rowId} has invalid user_id="${rowUserId}"`);
    }
    if (rowUserId !== expectedUserId) {
      throw new Error(`LEDGER_CROSS_USER_ROW: Check-in row id=${rowId} user_id="${rowUserId}" does not match expectedUserId="${expectedUserId}"`);
    }

    const rowStatus = getRowOwnDataProperty(row, "status", "LEDGER_UNSETTLED_TX_DETECTED");
    if (typeof rowStatus !== "string" || rowStatus !== "completed") {
      throw new Error(`LEDGER_UNSETTLED_TX_DETECTED: Check-in row id=${rowId} has status="${rowStatus}" (settlement required)`);
    }

    const rowTxType = getRowOwnDataProperty(row, "tx_type", "LEDGER_CORRUPTED_TX_TYPE");
    if (typeof rowTxType !== "string" || rowTxType !== "daily_checkin") {
      throw new Error(`LEDGER_CORRUPTED_TX_TYPE: Check-in row id=${rowId} has tx_type="${rowTxType}"`);
    }

    const rowSource = getRowOwnDataProperty(row, "source", "LEDGER_UNEXPECTED_SOURCE");
    if (typeof rowSource !== "string" || rowSource !== "daily_checkin") {
      throw new Error(`LEDGER_UNEXPECTED_SOURCE: Check-in row id=${rowId} has source="${rowSource}"`);
    }

    const rowRefId = getRowOwnDataProperty(row, "ref_id", "LEDGER_INVALID_REF_ID");
    if (typeof rowRefId !== "string") {
      throw new Error(`LEDGER_INVALID_REF_ID: Check-in row id=${rowId} has non-string ref_id="${rowRefId}"`);
    }
    const refMatch = rowRefId.match(/^checkin:([0-9]+):([0-9]{4}-[0-9]{2}-[0-9]{2})$/);
    if (!refMatch) {
      throw new Error(`LEDGER_INVALID_REF_ID: Check-in row id=${rowId} has invalid ref_id="${rowRefId}"`);
    }
    const refUid = refMatch[1];
    if (refUid !== expectedUserId) {
      throw new Error(`LEDGER_REF_USER_MISMATCH: Check-in row id=${rowId} ref_id user "${refUid}" does not match expectedUserId="${expectedUserId}"`);
    }
    if (rowUserId !== refUid) {
      throw new Error(`LEDGER_USER_REF_CORRUPTION: Check-in row id=${rowId} user_id="${rowUserId}" differs from ref_id user "${refUid}"`);
    }
    const refDate = refMatch[2];

    const rowMetadata = getRowOwnDataProperty(row, "metadata", "LEDGER_RECORD_INVALID");
    const meta = validateCheckinMetadataStrict(rowMetadata, refDate);

    if (meta.dayDate > currentTehranDate) {
      throw new Error(`LEDGER_FUTURE_DATE_REJECTED: Check-in row id=${rowId} claims future date "${meta.dayDate}" > "${currentTehranDate}"`);
    }

    const rowAmount = getRowOwnDataProperty(row, "amount", "LEDGER_AMOUNT_MATH_MISMATCH");
    const expectedTotal = meta.baseReward + meta.bonusReward;
    if (typeof rowAmount !== "number" || !Number.isSafeInteger(rowAmount) || rowAmount !== expectedTotal) {
      throw new Error(`LEDGER_AMOUNT_MATH_MISMATCH: Check-in row id=${rowId} amount=${rowAmount} != ${expectedTotal}`);
    }

    cleanRecords.push({
      id: rowId,
      dayDate: meta.dayDate,
      baseReward: meta.baseReward,
      bonusReward: meta.bonusReward,
    });
  }

  // Sort strictly by calendar date ASC, then id ASC
  cleanRecords.sort((a, b) => a.dayDate.localeCompare(b.dayDate) || a.id - b.id);

  let streakDay = 0;
  let cycleCount = 0;
  let lastDate = null;

  for (let i = 0; i < cleanRecords.length; i++) {
    const rec = cleanRecords[i];
    if (lastDate === null) {
      streakDay = 1;
      cycleCount = 0;
    } else {
      const diff = getCalendarDayDiff(lastDate, rec.dayDate);
      if (diff === 0) {
        throw new Error(`LEDGER_DUPLICATE_DATE: Multiple check-in claims for date "${rec.dayDate}"`);
      } else if (diff < 0) {
        throw new Error(`LEDGER_ORDER_INVARIANT_VIOLATED: Date "${rec.dayDate}" appears before previous "${lastDate}"`);
      } else if (diff === 1) {
        if (streakDay >= 7) {
          streakDay = 1;
          cycleCount++;
        } else {
          streakDay++;
        }
      } else {
        // Gap of > 1 day: streak resets to day 1, completed cycle_count is preserved
        streakDay = 1;
      }
    }

    // Mathematical Day 7 chain proof:
    if (rec.bonusReward === 40 && streakDay !== 7) {
      throw new Error(`DAY7_PROOF_VIOLATION: Bonus 40 awarded on streak_day ${streakDay} on date "${rec.dayDate}"`);
    }
    if (rec.bonusReward === 0 && streakDay === 7) {
      throw new Error(`DAY7_INCONSISTENCY: Streak reached day 7 without bonus 40 on date "${rec.dayDate}"`);
    }

    lastDate = rec.dayDate;
  }

  const isTodayClaimed = lastDate === currentTehranDate;
  let nextStreakDay = 1;

  if (isTodayClaimed) {
    nextStreakDay = streakDay;
  } else {
    const diffToToday = getCalendarDayDiff(lastDate, currentTehranDate);
    if (diffToToday === 1) {
      nextStreakDay = (streakDay % 7) + 1;
    } else {
      nextStreakDay = 1;
    }
  }

  const nextBaseReward = 10;
  const nextBonusReward = nextStreakDay === 7 ? 40 : 0;
  const nextTotalReward = nextBaseReward + nextBonusReward;

  return {
    streak_day: streakDay,
    cycle_count: cycleCount,
    last_claim_date: lastDate,
    is_today_claimed: isTodayClaimed,
    next_streak_day: nextStreakDay,
    next_base_reward: nextBaseReward,
    next_bonus_reward: nextBonusReward,
    next_total_reward: nextTotalReward,
    total_valid_records: cleanRecords.length,
  };
}

/**
 * Strictly validates full operation identity across all 10 contract fields on idempotent conflict.
 * All 10 fields are mandatory; zero skips, zero coercive conversions.
 * Throws IDEMPOTENCY_CONFLICT_MISMATCH on any deviation.
 */
export function validateIdempotentMatchStrict(existingTx, required) {
  const opName = (required && required.opName) || "claimDailyCheckin";

  if (!required || typeof required !== "object") {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required contract parameter object is mandatory`);
  }

  // 1. Mandatory verification of complete `required` contract fields without skips or coercion:
  if (typeof required.userId !== "string" || !/^[0-9]+$/.test(required.userId)) {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.userId must be a non-empty numeric string`);
  }
  if (typeof required.refId !== "string" || !/^checkin:[0-9]+:\d{4}-\d{2}-\d{2}$/.test(required.refId)) {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.refId must match checkin:UID:YYYY-MM-DD format`);
  }
  if (
    typeof required.expectedSignedAmount !== "number" ||
    !Number.isSafeInteger(required.expectedSignedAmount) ||
    (required.expectedSignedAmount !== 10 && required.expectedSignedAmount !== 50)
  ) {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.expectedSignedAmount must be safe integer 10 or 50`);
  }
  if (required.txType !== "daily_checkin") {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.txType must be "daily_checkin"`);
  }
  if (required.status !== "completed") {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.status must be "completed"`);
  }
  if (required.source !== "daily_checkin") {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.source must be "daily_checkin"`);
  }
  if (typeof required.description !== "string" || !required.description) {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.description must be a non-empty string`);
  }
  if (!required.metadata || typeof required.metadata !== "object" || Array.isArray(required.metadata)) {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.metadata must be a non-null plain object`);
  }

  // Validate required metadata strictly
  let reqMeta;
  try {
    reqMeta = validateCheckinMetadataStrict(required.metadata);
  } catch (err) {
    throw new Error(`IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: invalid required.metadata: ${err.message}`);
  }
  const expectedTotal = reqMeta.baseReward + reqMeta.bonusReward;
  if (required.expectedSignedAmount !== expectedTotal) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.expectedSignedAmount (${required.expectedSignedAmount}) != base+bonus (${expectedTotal})`
    );
  }
  const expectedRef = `checkin:${required.userId}:${reqMeta.dayDate}`;
  if (required.refId !== expectedRef) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.refId "${required.refId}" != expected "${expectedRef}"`
    );
  }
  const expectedDesc = `Daily check-in reward (${reqMeta.dayDate})`;
  if (required.description !== expectedDesc) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: required.description "${required.description}" != expected "${expectedDesc}"`
    );
  }

  // 2. Validate existingTx presence and structure
  if (!existingTx || typeof existingTx !== "object" || Array.isArray(existingTx)) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: ref_id "${required.refId}" triggered conflict but record was not found or invalid`
    );
  }

  const existingProto = Object.getPrototypeOf(existingTx);
  if (existingProto !== Object.prototype && existingProto !== null) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: existingTx must be a plain object with Object.prototype or null prototype`
    );
  }

  function getExistingTxOwnDataProperty(field) {
    const desc = Object.getOwnPropertyDescriptor(existingTx, field);
    if (!desc) {
      throw new Error(
        `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: existingTx missing own property "${field}"`
      );
    }
    if (typeof desc.get !== "undefined" || typeof desc.set !== "undefined" || !("value" in desc)) {
      throw new Error(
        `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: existingTx property "${field}" must be an own data property, accessor forbidden`
      );
    }
    return desc.value;
  }

  const existingUserId = getExistingTxOwnDataProperty("user_id");
  const existingRefId = getExistingTxOwnDataProperty("ref_id");
  const existingAmount = getExistingTxOwnDataProperty("amount");
  const existingTxType = getExistingTxOwnDataProperty("tx_type");
  const existingStatus = getExistingTxOwnDataProperty("status");
  const existingSource = getExistingTxOwnDataProperty("source");
  const existingDescription = getExistingTxOwnDataProperty("description");
  const existingMetadata = getExistingTxOwnDataProperty("metadata");

  // 3. Strict 10-field exact equality comparison without coercion
  if (existingUserId !== required.userId) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: user_id mismatch: existing="${existingUserId}", required="${required.userId}"`
    );
  }
  if (existingRefId !== required.refId) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: ref_id mismatch: existing="${existingRefId}", required="${required.refId}"`
    );
  }
  if (
    typeof existingAmount !== "number" ||
    !Number.isSafeInteger(existingAmount) ||
    existingAmount !== required.expectedSignedAmount
  ) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: amount mismatch or not safe integer: existing=${existingAmount}, required=${required.expectedSignedAmount}`
    );
  }
  if (existingTxType !== required.txType) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: tx_type mismatch: existing="${existingTxType}", required="${required.txType}"`
    );
  }
  if (existingStatus !== required.status) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: status mismatch: existing="${existingStatus}", required="${required.status}"`
    );
  }
  if (existingSource !== required.source) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: source mismatch: existing="${existingSource}", required="${required.source}"`
    );
  }
  if (existingDescription !== required.description) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: description mismatch: existing="${existingDescription}", required="${required.description}"`
    );
  }

  // Parse and compare existing metadata
  let existingMeta;
  try {
    existingMeta = validateCheckinMetadataStrict(existingMetadata, reqMeta.dayDate);
  } catch (err) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: ref_id "${required.refId}" has corrupt or mismatched existing metadata: ${err.message}`
    );
  }

  if (existingMeta.dayDate !== reqMeta.dayDate) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: metadata.dayDate mismatch: existing="${existingMeta.dayDate}", required="${reqMeta.dayDate}"`
    );
  }
  if (existingMeta.baseReward !== reqMeta.baseReward) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: metadata.baseReward mismatch: existing=${existingMeta.baseReward}, required=${reqMeta.baseReward}`
    );
  }
  if (existingMeta.bonusReward !== reqMeta.bonusReward) {
    throw new Error(
      `IDEMPOTENCY_CONFLICT_MISMATCH [${opName}]: metadata.bonusReward mismatch: existing=${existingMeta.bonusReward}, required=${reqMeta.bonusReward}`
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
/**
 * Inspects whether the central ledger maintenance lock is active in `app_content`.
 * Uses strictly verified existing schema: `id`, `title`, `sections`, `version`, `updated_at`, `updated_by`.
 */
function resolveWalletNowSec(payload, options) {
  const raw = options?.nowSec ?? payload?.nowSec;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) > 0) {
    return Math.floor(Number(raw));
  }
  return Math.floor(Date.now() / 1000);
}

export function buildWalletFenceWhereClause(p = "", uidParam = ":uid", nowParam = ":nowSec") {
  return `NOT EXISTS (
    SELECT 1 FROM ${p}app_content l
    WHERE l.id = 'ledger_maintenance_lock'
      AND UPPER(l.title) = 'LOCKED'
      AND (
        json_valid(l.sections) = 0
        OR json_extract(l.sections, '$.expires_at') IS NULL
        OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > ${nowParam}
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM ${p}app_content c
    WHERE c.id = 'claim:acct_del:' || ${uidParam}
      AND (
        UPPER(c.title) = 'LOCKED'
        OR (
          json_valid(c.sections) = 1
          AND json_extract(c.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
        )
      )
      AND (
        json_valid(c.sections) = 0
        OR json_extract(c.sections, '$.lease_until') IS NULL
        OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > ${nowParam}
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM ${p}deleted_users d
    WHERE d.telegram_id = ${uidParam}
      AND d.cooldown_until > ${nowParam}
  )`;
}

export async function isLedgerMaintenanceLocked(db, options = {}) {
  const p = validateTablePrefix(options.prefix || "");
  const row = await db.get(
    `SELECT id, title, sections, version, updated_at, updated_by
     FROM ${p}app_content
     WHERE id = 'ledger_maintenance_lock'`,
    {}
  );
  if (!row) {
    return { locked: false, title: "UNLOCKED", row: null, metadata: null };
  }
  let metadata = null;
  if (row.sections) {
    try {
      metadata = typeof row.sections === "string" ? JSON.parse(row.sections) : row.sections;
    } catch {
      metadata = { raw: row.sections };
    }
  }
  const nowSec = resolveWalletNowSec(null, options);
  const expiresAt = metadata && metadata.expires_at != null ? Number(metadata.expires_at) : null;
  const leaseValid = expiresAt === null || !Number.isFinite(expiresAt) || expiresAt > nowSec;
  const isLocked = String(row.title || "").toUpperCase() === "LOCKED" && leaseValid;
  return {
    locked: isLocked,
    title: row.title,
    row,
    metadata,
  };
}

/**
 * Acquires the central ledger maintenance lock by atomically setting title='LOCKED' in `app_content`.
 * Stores audit and target parameters in `sections` as JSON. Fail-closed.
 */
export async function acquireLedgerMaintenanceLock(
  db,
  { adminId, reason = "Ledger ETL maintenance", expectedSnapshotSha256 = null, targetTxCount = null, metadata = {}, nowSec: payloadNowSec } = {},
  options = {}
) {
  const p = validateTablePrefix(options.prefix || "");
  if (!adminId || (typeof adminId !== "string" && typeof adminId !== "number")) {
    throw new Error("ACQUIRE_LOCK_ADMIN_REQUIRED: A valid admin Telegram ID is mandatory to acquire ledger maintenance lock");
  }
  const cleanAdminId = String(adminId).trim();
  if (!/^\d{1,20}$/.test(cleanAdminId)) {
    throw new Error(`ACQUIRE_LOCK_INVALID_ADMIN: Expected positive numeric adminId, got "${cleanAdminId}"`);
  }

  const nowSec = resolveWalletNowSec({ nowSec: payloadNowSec }, options);
  const lockPayload = {
    reason: String(reason || "Ledger ETL maintenance"),
    lockedAt: nowSec,
    lockedBy: cleanAdminId,
    expectedSnapshotSha256: expectedSnapshotSha256 ? String(expectedSnapshotSha256) : null,
    targetTxCount: targetTxCount != null ? Number(targetTxCount) : null,
    ...metadata,
  };
  const sectionsJson = JSON.stringify(lockPayload);

  const sql = `INSERT INTO ${p}app_content (id, title, sections, version, updated_at, updated_by)
               SELECT 'ledger_maintenance_lock', 'LOCKED', :sections, '56', :nowSec, :adminId
               FROM (SELECT 1)
               WHERE NOT EXISTS (
                 SELECT 1 FROM ${p}app_content c
                 WHERE c.id LIKE 'claim:acct_del:%'
                   AND (
                     UPPER(c.title) = 'LOCKED'
                     OR (
                       json_valid(c.sections) = 1
                       AND json_extract(c.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
                     )
                   )
                   AND (
                     json_valid(c.sections) = 0
                     OR json_extract(c.sections, '$.lease_until') IS NULL
                     OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec
                   )
               )
               ON CONFLICT(id) DO UPDATE SET
                 title = 'LOCKED',
                 sections = :sections,
                 updated_at = :nowSec,
                 updated_by = :adminId
               WHERE NOT EXISTS (
                 SELECT 1 FROM ${p}app_content c
                 WHERE c.id LIKE 'claim:acct_del:%'
                   AND (
                     UPPER(c.title) = 'LOCKED'
                     OR (
                       json_valid(c.sections) = 1
                       AND json_extract(c.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
                     )
                   )
                   AND (
                     json_valid(c.sections) = 0
                     OR json_extract(c.sections, '$.lease_until') IS NULL
                     OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec
                   )
               )`;

  const res = await db.run(sql, { ":sections": sectionsJson, ":adminId": cleanAdminId, ":nowSec": nowSec });
  const affected = Number(res?.rowsAffected ?? res?.changes ?? (res?.rows ? res.rows.length : 0));
  if (affected === 0) {
    throw new Error("ACCOUNT_DELETION_CLAIM_ACTIVE: Cannot acquire ledger maintenance lock while an account deletion claim is active");
  }

  const row = (res?.rows && res.rows[0]) || (await db.get(`SELECT * FROM ${p}app_content WHERE id = 'ledger_maintenance_lock'`));
  return {
    ok: true,
    locked: true,
    lock: row,
    metadata: lockPayload,
  };
}

/**
 * Releases the central ledger maintenance lock by atomically setting title='UNLOCKED' in `app_content`.
 * Only transitions if current state is LOCKED (`WHERE id = 'ledger_maintenance_lock' AND title = 'LOCKED'`).
 */
export async function releaseLedgerMaintenanceLock(
  db,
  { adminId, reason = "ETL maintenance completed", verificationSnapshot = null, metadata = {} } = {},
  options = {}
) {
  const p = validateTablePrefix(options.prefix || "");
  if (!adminId || (typeof adminId !== "string" && typeof adminId !== "number")) {
    throw new Error("RELEASE_LOCK_ADMIN_REQUIRED: A valid admin Telegram ID is mandatory to release ledger maintenance lock");
  }
  const cleanAdminId = String(adminId).trim();
  if (!/^\d{1,20}$/.test(cleanAdminId)) {
    throw new Error(`RELEASE_LOCK_INVALID_ADMIN: Expected positive numeric adminId, got "${cleanAdminId}"`);
  }

  const releasePayload = {
    reason: String(reason || "ETL maintenance completed"),
    releasedAt: Math.floor(Date.now() / 1000),
    releasedBy: cleanAdminId,
    verificationSnapshot: verificationSnapshot
      ? {
          transactionCount: verificationSnapshot.transactionCount,
          balanceUserCount: verificationSnapshot.balanceUserCount,
          totalBalance: verificationSnapshot.totalBalance,
          totalSeq: verificationSnapshot.totalSeq,
          snapshotSha256: verificationSnapshot.snapshotSha256,
        }
      : null,
    ...metadata,
  };
  const sectionsJson = JSON.stringify(releasePayload);

  const sql = `UPDATE ${p}app_content
               SET title = 'UNLOCKED',
                   sections = :sections,
                   updated_at = unixepoch(),
                   updated_by = :adminId
               WHERE id = 'ledger_maintenance_lock' AND title = 'LOCKED'`;

  const res = await db.run(sql, { ":sections": sectionsJson, ":adminId": cleanAdminId });
  const affected = Number(res?.rowsAffected ?? res?.changes ?? (res?.rows ? res.rows.length : 0));
  const current = await db.get(`SELECT * FROM ${p}app_content WHERE id = 'ledger_maintenance_lock'`);

  if (affected === 0) {
    if (!current || current.title !== "LOCKED") {
      return {
        ok: true,
        released: false,
        alreadyUnlocked: true,
        lock: current,
        metadata: releasePayload,
      };
    }
    throw new Error("RELEASE_LOCK_FAILED: Failed to update lock status to UNLOCKED");
  }

  return {
    ok: true,
    released: true,
    lock: current,
    metadata: releasePayload,
  };
}

/**
 * Credits tokens to a user's wallet strictly through the immutable `token_transactions` ledger.
 * Validates full operation identity (`user_id`, `+amount`, `tx_type`, `status`) on idempotent retry.
 * Atomic conditional insert enforces that financial writes are rejected when maintenance lock or deletion fence is active.
 */
export async function creditTokens(
  db,
  { userId, amount, txType = "reward", description = "", refId, status = "completed", source = "system", metadata = {}, nowSec: payloadNowSec },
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
  const nowSec = resolveWalletNowSec({ nowSec: payloadNowSec }, options);
  const metaStr = typeof metadata === "string" ? metadata : JSON.stringify(metadata || {});
  const userExistsPred = options.requireActiveUser
    ? `EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid) AND `
    : "";

  const insertSql = `INSERT INTO ${p}token_transactions
     (user_id, amount, tx_type, description, ref_id, status, source, metadata)
     SELECT :uid, :amt, :type, :desc, :ref, 'completed', :src, :meta
     FROM (SELECT 1)
     WHERE ${userExistsPred}${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`;

  const bindParams = {
    ":uid": uid,
    ":amt": posAmount,
    ":type": cleanType,
    ":desc": String(description || ""),
    ":ref": cleanRefId,
    ":src": String(source || "system"),
    ":meta": metaStr,
    ":nowSec": nowSec,
  };

  try {
    const res = await db.run(insertSql, bindParams);
    const affected = Number(res?.rowsAffected ?? res?.changes ?? (res?.rows ? res.rows.length : 0));
    if (affected === 0) {
      throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
    }

    const tx =
      (res?.rows && res.rows[0]) ||
      (await db.get(
        `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref`,
        { ":ref": cleanRefId }
      ));
    if (!tx) {
      throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
    }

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
 * Atomic conditional insert enforces that financial writes are rejected when maintenance lock or deletion fence is active.
 */
export async function debitTokens(
  db,
  { userId, amount, txType = "spend", description = "", refId, status = "completed", source = "system", metadata = {}, nowSec: payloadNowSec },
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
  const nowSec = resolveWalletNowSec({ nowSec: payloadNowSec }, options);
  const metaStr = typeof metadata === "string" ? metadata : JSON.stringify(metadata || {});
  const userExistsPred = options.requireActiveUser
    ? `EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid) AND `
    : "";

  const insertSql = `INSERT INTO ${p}token_transactions
     (user_id, amount, tx_type, description, ref_id, status, source, metadata)
     SELECT :uid, :amt, :type, :desc, :ref, 'completed', :src, :meta
     FROM (SELECT 1)
     WHERE ${userExistsPred}${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`;

  const bindParams = {
    ":uid": uid,
    ":amt": negAmount,
    ":type": cleanType,
    ":desc": String(description || ""),
    ":ref": cleanRefId,
    ":src": String(source || "system"),
    ":meta": metaStr,
    ":nowSec": nowSec,
  };

  try {
    const res = await db.run(insertSql, bindParams);
    const affected = Number(res?.rowsAffected ?? res?.changes ?? (res?.rows ? res.rows.length : 0));
    if (affected === 0) {
      throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
    }

    const tx =
      (res?.rows && res.rows[0]) ||
      (await db.get(
        `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref`,
        { ":ref": cleanRefId }
      ));
    if (!tx) {
      throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
    }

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

function parseRefundMetadataSafe(rawMeta) {
  if (!rawMeta) return {};
  if (typeof rawMeta === "object" && !Array.isArray(rawMeta)) return rawMeta;
  if (typeof rawMeta === "string") {
    try {
      const parsed = JSON.parse(rawMeta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function hasPresentRefundMetaValue(val) {
  return val !== null && val !== undefined && String(val).trim() !== "";
}

function parseStrictPositiveRefundTxId(val) {
  if (typeof val === "boolean" || typeof val === "object") return null;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return null;
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num;
}

function buildRefundMatchPredicateInternal(
  tableAlias = "",
  candidateRefs = [],
  { origTxId = null, origRefId = "" } = {},
  paramPrefix = ":rFence"
) {
  const prefix = tableAlias ? `${tableAlias}.` : "";
  const numericTxId = hasPresentRefundMetaValue(origTxId) ? parseStrictPositiveRefundTxId(origTxId) : null;
  const cleanOrigRef = origRefId != null ? String(origRefId).trim() : "";
  const uniqueRefs = [...new Set((candidateRefs || []).map((r) => String(r || "").trim()).filter(Boolean))];

  const bindParams = {};
  const orParts = [];

  if (uniqueRefs.length > 0) {
    const candPlaceholders = [];
    for (let i = 0; i < uniqueRefs.length; i++) {
      const key = `${paramPrefix}Cand${i}`;
      candPlaceholders.push(key);
      bindParams[key] = uniqueRefs[i];
    }
    orParts.push(`${prefix}ref_id IN (${candPlaceholders.join(", ")})`);
  }

  const metaParts = [];
  if (numericTxId !== null) {
    bindParams[`${paramPrefix}TxIdStr`] = String(numericTxId);
    metaParts.push(`(
        json_type(${prefix}metadata, '$.refundedTxId') IN ('integer', 'text')
        AND CAST(json_extract(${prefix}metadata, '$.refundedTxId') AS TEXT) = ${paramPrefix}TxIdStr
      )`);
    metaParts.push(`(
        json_type(${prefix}metadata, '$.originalTxId') IN ('integer', 'text')
        AND CAST(json_extract(${prefix}metadata, '$.originalTxId') AS TEXT) = ${paramPrefix}TxIdStr
      )`);
  }
  if (cleanOrigRef !== "") {
    bindParams[`${paramPrefix}OrigRef`] = cleanOrigRef;
    metaParts.push(`(
        json_type(${prefix}metadata, '$.refundedRefId') = 'text'
        AND json_extract(${prefix}metadata, '$.refundedRefId') = ${paramPrefix}OrigRef
      )`);
  }

  if (metaParts.length > 0) {
    orParts.push(`(
    ${prefix}tx_type IN ('refund', 'marketplace_refund')
    AND json_valid(${prefix}metadata) = 1
    AND (
      ${metaParts.join("\n      OR ")}
    )
  )`);
  }

  if (orParts.length === 0) {
    return { predicateSql: "0 = 1", bindParams: {} };
  }

  return {
    predicateSql: `(${orParts.join(" OR ")})`,
    bindParams,
  };
}

/**
 * Builds a SQLite WHERE predicate matching any compensating refund row in `token_transactions`
 * for an original debit (`origTxId`, `origRefId`) across both candidate `ref_id` values and
 * structured refund metadata (`refundedTxId`, `originalTxId`, `refundedRefId`).
 */
export function buildRefundMatchPredicate(
  tableAlias = "",
  candidateRefs = [],
  origTxId,
  origRefId = "",
  paramPrefix = ":rFence"
) {
  const numericTxId = Number(origTxId);
  if (!Number.isSafeInteger(numericTxId) || numericTxId <= 0) {
    throw new Error(`WALLET_REFUND_INVALID_TARGET: Invalid originalTxId (${origTxId})`);
  }
  return buildRefundMatchPredicateInternal(
    tableAlias,
    candidateRefs,
    { origTxId: numericTxId, origRefId },
    paramPrefix
  );
}

/**
 * Builds a SQLite WHERE predicate matching archived refund rows in `token_transactions_archive`
 * using the same shared `ref_id` and metadata-link rules as live ledger lookups, while tolerating
 * missing `origTxId` or `origRefId` when the original debit row has already been archived.
 */
export function buildArchivedRefundMatchPredicate(
  tableAlias = "",
  candidateRefs = [],
  { origTxId = null, origRefId = "" } = {},
  paramPrefix = ":aFence"
) {
  return buildRefundMatchPredicateInternal(
    tableAlias,
    candidateRefs,
    { origTxId, origRefId },
    paramPrefix
  );
}

/**
 * Validates that an existing refund row matches the target original debit without conflicts.
 * Fails closed on user, amount, tx_type, status, or contradictory target metadata (including
 * simultaneous `refundedTxId` and `originalTxId` with differing or malformed values).
 */
export function validateRefundTxRecord(existingTx, { userId, refundAmount, origTxId = null, origRefId = "" }) {
  if (!existingTx) {
    return { ok: false, reason: "Missing existing refund transaction" };
  }
  const sameUser = String(existingTx.user_id) === String(userId);
  const sameAmount = Number(existingTx.amount) === Number(refundAmount);
  const validType = ["refund", "marketplace_refund"].includes(String(existingTx.tx_type));
  const isCompleted = String(existingTx.status) === "completed";
  if (!sameUser || !sameAmount || !validType || !isCompleted) {
    return {
      ok: false,
      reason: `Existing row bound to (user_id=${existingTx.user_id}, amount=${existingTx.amount}, tx_type=${existingTx.tx_type}, status=${existingTx.status})`,
    };
  }

  const meta = parseRefundMetadataSafe(existingTx.metadata);
  const hasRefundedTxId = hasPresentRefundMetaValue(meta.refundedTxId);
  const hasOriginalTxId = hasPresentRefundMetaValue(meta.originalTxId);
  const parsedRefundedTxId = hasRefundedTxId ? parseStrictPositiveRefundTxId(meta.refundedTxId) : null;
  const parsedOriginalTxId = hasOriginalTxId ? parseStrictPositiveRefundTxId(meta.originalTxId) : null;

  if (hasRefundedTxId && parsedRefundedTxId === null) {
    return {
      ok: false,
      reason: `Existing refund metadata contains invalid refundedTxId "${String(meta.refundedTxId)}"`,
    };
  }
  if (hasOriginalTxId && parsedOriginalTxId === null) {
    return {
      ok: false,
      reason: `Existing refund metadata contains invalid originalTxId "${String(meta.originalTxId)}"`,
    };
  }
  if (hasRefundedTxId && hasOriginalTxId && parsedRefundedTxId !== parsedOriginalTxId) {
    return {
      ok: false,
      reason: `Existing refund metadata has conflicting refundedTxId #${parsedRefundedTxId} and originalTxId #${parsedOriginalTxId}`,
    };
  }

  const hasTargetOrigTxId = hasPresentRefundMetaValue(origTxId);
  const targetOrigTxId = hasTargetOrigTxId ? Number(origTxId) : null;
  if (hasTargetOrigTxId) {
    if (hasRefundedTxId && parsedRefundedTxId !== targetOrigTxId) {
      return {
        ok: false,
        reason: `Existing refund metadata targets different tx #${parsedRefundedTxId} instead of #${origTxId}`,
      };
    }
    if (hasOriginalTxId && parsedOriginalTxId !== targetOrigTxId) {
      return {
        ok: false,
        reason: `Existing refund metadata targets different tx #${parsedOriginalTxId} instead of #${origTxId}`,
      };
    }
  }

  const cleanOrigRef = origRefId != null ? String(origRefId).trim() : "";
  const metaOrigRef = meta.refundedRefId != null ? String(meta.refundedRefId).trim() : "";
  if (cleanOrigRef && metaOrigRef && metaOrigRef !== cleanOrigRef) {
    return {
      ok: false,
      reason: `Existing refund metadata targets different ref "${metaOrigRef}" instead of "${cleanOrigRef}"`,
    };
  }

  return { ok: true };
}

/**
 * Refunds a previous debit transaction by appending a compensating credit entry to `token_transactions`.
 * Never mutates or deletes the original debit row. Enforces single-refund uniqueness at the SQLite
 * write-lock boundary (`INSERT ... SELECT ... WHERE NOT EXISTS (...)`) across canonical (`refund:tx:${id}`),
 * legacy (`${origRef}_refund`), and metadata-linked variants.
 */
export async function refundTransaction(
  db,
  { originalTxId, originalRefId, reason = "Automated refund", refId, source = "refund_engine", metadata = {}, nowSec: payloadNowSec },
  options = {}
) {
  const p = options.prefix || "";
  const nowSec = resolveWalletNowSec({ nowSec: payloadNowSec }, options);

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

  const refundAmount = assertPositiveInteger(Math.abs(Number(origTx.amount)), "refundTransaction");
  const canonicalRefId = `refund:tx:${origTx.id}`;
  const explicitRefId = refId != null ? String(refId).trim() : "";
  const deterministicRefId = assertValidRefId(explicitRefId || canonicalRefId, "refundTransaction");
  const origRefId = origTx.ref_id != null ? String(origTx.ref_id).trim() : "";
  const skipPendingSettlement = Boolean(options.skipPendingSettlement);

  // Split-ref reconciliation across all candidate refund refs + metadata linkage:
  // Handles callers using `${origRefId}_refund` vs `refund:tx:${origTx.id}` vs custom refs cleanly.
  const rawCandidateRefs = [
    deterministicRefId,
    canonicalRefId,
    origRefId ? `${origRefId}_refund` : null,
    ...(Array.isArray(options.extraCandidateRefs) ? options.extraCandidateRefs : []),
  ];
  const candidateRefs = [...new Set(rawCandidateRefs.map((r) => String(r || "").trim()).filter(Boolean))];
  const { predicateSql: selectMatchPredSql, bindParams: selectMatchParams } = buildRefundMatchPredicate(
    "",
    candidateRefs,
    origTx.id,
    origRefId,
    ":rSel"
  );
  const { predicateSql: fenceMatchPredSql, bindParams: fenceMatchParams } = buildRefundMatchPredicate(
    "prev",
    candidateRefs,
    origTx.id,
    origRefId,
    ":rFence"
  );

  async function findRefundMatches() {
    return (
      (await db.all(
        `SELECT * FROM ${p}token_transactions
         WHERE ${selectMatchPredSql}
         ORDER BY id ASC`,
        selectMatchParams
      )) || []
    );
  }

  async function settleMatchingPendingRefund(matchedReconciledRef = null) {
    if (skipPendingSettlement) return;
    // Priority 1: settle ONLY the exact matching pending_refunds row by unique refund_ref_id
    // (or matched split-ref when reconciled), rejecting any row whose non-empty original_ref_id
    // conflicts with origTx.ref_id.
    const origCompatClause = origRefId
      ? "AND (original_ref_id IS NULL OR TRIM(original_ref_id) = '' OR original_ref_id = :origRefId)"
      : "";
    const settleRefTargets = [deterministicRefId];
    if (matchedReconciledRef && matchedReconciledRef !== deterministicRefId) {
      settleRefTargets.push(matchedReconciledRef);
    }
    const primaryParams = {
      ":uid": origTx.user_id,
      ":amt": refundAmount,
      ":refundRefId0": settleRefTargets[0],
      ":nowSec": nowSec,
    };
    let refundRefClause = "AND refund_ref_id = :refundRefId0";
    if (settleRefTargets.length > 1) {
      primaryParams[":refundRefId1"] = settleRefTargets[1];
      refundRefClause = "AND refund_ref_id IN (:refundRefId0, :refundRefId1)";
    }
    if (origRefId) {
      primaryParams[":origRefId"] = origRefId;
    }

    const primarySettle = await db.run(
      `UPDATE ${p}pending_refunds
       SET status = 'completed',
           claim_token = NULL,
           claimed_at = NULL,
           next_retry_at = NULL,
           last_error = NULL,
           updated_at = :nowSec
       WHERE user_id = :uid
         AND status = 'pending'
         AND amount = :amt
         ${refundRefClause}
         ${origCompatClause}
         AND ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
      primaryParams
    );
    const primaryAffected = Number(primarySettle?.rowsAffected ?? primarySettle?.changes ?? 0);

    // Priority 2 (Fail-Closed fallback): only if Priority 1 affected 0 rows, caller did NOT pass
    // an explicit custom refund refId, origTx.ref_id is non-empty, AND there is EXACTLY ONE
    // pending row matching original_ref_id. Zero or >1 ambiguous rows settle 0 rows.
    if (primaryAffected === 0 && !explicitRefId && origRefId) {
      const candidates = await db.all(
        `SELECT id FROM ${p}pending_refunds
         WHERE user_id = :uid
           AND status = 'pending'
           AND amount = :amt
           AND original_ref_id = :origRefId
         LIMIT 2`,
        {
          ":uid": origTx.user_id,
          ":amt": refundAmount,
          ":origRefId": origRefId,
        }
      );
      if (Array.isArray(candidates) && candidates.length === 1 && candidates[0]?.id != null) {
        await db.run(
          `UPDATE ${p}pending_refunds
           SET status = 'completed',
               claim_token = NULL,
               claimed_at = NULL,
               next_retry_at = NULL,
               last_error = NULL,
               updated_at = :nowSec
           WHERE id = :targetId
             AND user_id = :uid
             AND status = 'pending'
             AND amount = :amt
             AND original_ref_id = :origRefId
             AND ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
          {
            ":targetId": candidates[0].id,
            ":uid": origTx.user_id,
            ":amt": refundAmount,
            ":origRefId": origRefId,
            ":nowSec": nowSec,
          }
        );
      }
    }
  }

  async function reconcileMatchedRefunds(matches, { checkFenceFirst = false } = {}) {
    if (matches.length > 1) {
      throw new Error(
        `REFUND_SPLIT_REF_CONFLICT [refundTransaction]: Multiple compensating refund transactions found for debit tx #${origTx.id}`
      );
    }
    if (matches.length === 1) {
      if (checkFenceFirst) {
        const fenceOk = await db.get(
          `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
          { ":uid": origTx.user_id, ":nowSec": nowSec }
        );
        if (!fenceOk) {
          throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
        }
      }
      const existingTx = matches[0];
      const check = validateRefundTxRecord(existingTx, {
        userId: origTx.user_id,
        refundAmount,
        origTxId: origTx.id,
        origRefId,
      });
      if (!check.ok) {
        throw new Error(
          `IDEMPOTENCY_CONFLICT_MISMATCH [refundTransaction]: ref_id "${existingTx.ref_id}" conflict (${check.reason}), cannot reuse for (user_id=${origTx.user_id}, amount=${refundAmount}, tx_type=refund)`
        );
      }
      await settleMatchingPendingRefund(String(existingTx.ref_id || ""));
      const bal = await getBalance(db, origTx.user_id, options);
      return {
        ok: true,
        idempotent: true,
        reconciled: String(existingTx.ref_id || "") !== deterministicRefId,
        transaction: existingTx,
        balance: bal.balance,
        seq: bal.seq,
        refundedTxId: origTx.id,
        refundAmount,
      };
    }
    return null;
  }

  // Fast-path pre-check before write
  const existingRefundMatches = await findRefundMatches();
  const preMatched = await reconcileMatchedRefunds(existingRefundMatches, { checkFenceFirst: true });
  if (preMatched) {
    return preMatched;
  }

  // Atomic SQLite write-lock guarded INSERT:
  // Enforces wallet fence + single-refund NOT EXISTS atomically inside the DB statement so
  // concurrent split-ref callers can never double-credit even if both passed the JS pre-check.
  const metaPayload =
    metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
  const metaStr = JSON.stringify({
    ...metaPayload,
    refundedTxId: origTx.id,
    refundedRefId: origTx.ref_id,
    reason,
  });
  const userExistsPred = options.requireActiveUser
    ? `EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid) AND `
    : "";

  const insertSql = `INSERT INTO ${p}token_transactions
     (user_id, amount, tx_type, description, ref_id, status, source, metadata)
     SELECT :uid, :amt, 'refund', :desc, :ref, 'completed', :src, :meta
     FROM (SELECT 1)
     WHERE ${userExistsPred}${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}
       AND NOT EXISTS (
         SELECT 1 FROM ${p}token_transactions prev
         WHERE ${fenceMatchPredSql}
       )`;

  const bindParams = {
    ":uid": String(origTx.user_id),
    ":amt": refundAmount,
    ":desc": `${reason} (Refund of tx #${origTx.id})`,
    ":ref": deterministicRefId,
    ":src": String(source || "refund_engine"),
    ":meta": metaStr,
    ":nowSec": nowSec,
    ...fenceMatchParams,
  };

  try {
    const res = await db.run(insertSql, bindParams);
    const affected = Number(res?.rowsAffected ?? res?.changes ?? (res?.rows ? res.rows.length : 0));

    if (affected === 0) {
      const postFenceOk = await db.get(
        `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
        { ":uid": origTx.user_id, ":nowSec": nowSec }
      );
      if (!postFenceOk) {
        throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
      }

      const racedMatches = await findRefundMatches();
      const racedResult = await reconcileMatchedRefunds(racedMatches, { checkFenceFirst: false });
      if (racedResult) {
        return racedResult;
      }

      throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
    }

    const tx =
      (res?.rows && res.rows[0]) ||
      (await db.get(
        `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref`,
        { ":ref": deterministicRefId }
      ));
    if (!tx) {
      throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
    }

    await settleMatchingPendingRefund(null);
    const bal = await getBalance(db, origTx.user_id, options);
    return {
      ok: true,
      idempotent: false,
      transaction: tx,
      balance: bal.balance,
      seq: bal.seq,
      refundedTxId: origTx.id,
      refundAmount,
    };
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes("UNIQUE constraint failed") && msg.includes("ref_id")) {
      const postFenceOk = await db.get(
        `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
        { ":uid": origTx.user_id, ":nowSec": nowSec }
      );
      if (!postFenceOk) {
        throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
      }
      const racedMatches = await findRefundMatches();
      const racedResult = await reconcileMatchedRefunds(racedMatches, { checkFenceFirst: false });
      if (racedResult) {
        return racedResult;
      }
      throw new Error(
        `IDEMPOTENCY_CONFLICT_MISMATCH [refundTransaction]: ref_id "${deterministicRefId}" triggered UNIQUE conflict but row was not found`
      );
    }
    throw err;
  }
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
  { userId, dayDate, claimDate, baseReward = 10, bonusReward = 0, nowSec: payloadNowSec },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const nowSec = resolveWalletNowSec({ nowSec: payloadNowSec }, options);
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
      nowSec,
    },
    { ...options, nowSec }
  );

  if (options.simulateFailBeforeStreakUpdate) {
    throw new Error("CHECKIN_INTERRUPTED_BEFORE_STREAK_UPDATE");
  }

  // Always run idempotent streak update guarded by `WHERE (last_claim_date IS NULL OR last_claim_date < :dt)` and wallet fence.
  await db.run(
    `INSERT INTO ${p}daily_checkin_streaks
     (user_id, streak_day, last_claim_date, cycle_count, updated_at)
     SELECT :uid, 1, :dt, 0, :nowSec
     FROM (SELECT 1)
     WHERE ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}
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
       updated_at = :nowSec
     WHERE (${p}daily_checkin_streaks.last_claim_date IS NULL
        OR ${p}daily_checkin_streaks.last_claim_date < :dt)
       AND ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
    { ":uid": uid, ":dt": dateStr, ":yesterday": yesterdayStr, ":nowSec": nowSec }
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
 * 1. Upsert mission_progress with `completed = 1` (without prematurely locking `rewarded = 1`), fenced by wallet fence.
 * 2. Credit tokens via immutable ledger (`creditTokens`).
 * 3. Mark `rewarded = 1` in `mission_progress`, fenced by wallet fence.
 * If interrupted at any step, retrying `claimMissionReward` neither loses the reward nor double-credits.
 */
export async function claimMissionReward(
  db,
  { userId, missionId, category = "general", amount, rewardAmount, dailyDate, weekStart, periodKey, targetCount = 1, nowSec: payloadNowSec },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const mid = String(missionId);
  const nowSec = resolveWalletNowSec({ nowSec: payloadNowSec }, options);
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

  // Step 1: Record completion without prematurely setting rewarded = 1 (fenced against maintenance lock and deletion claim)
  const step1Res = await db.run(
    `INSERT INTO ${p}mission_progress (user_id, mission_id, progress_count, target_count, completed, rewarded, daily_date, week_start, updated_at)
     SELECT :uid, :mid, :tc, :tc, 1, 0, :dt, :ws, :nowSec
     FROM (SELECT 1)
     WHERE ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}
     ON CONFLICT(user_id, mission_id, daily_date) DO UPDATE SET
       progress_count = :tc,
       target_count = :tc,
       completed = 1,
       week_start = COALESCE(excluded.week_start, ${p}mission_progress.week_start),
       updated_at = :nowSec
     WHERE ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
    {
      ":uid": uid,
      ":mid": mid,
      ":tc": cleanTargetCount,
      ":dt": periodDate,
      ":ws": cleanWeekStart,
      ":nowSec": nowSec,
    }
  );
  if (Number(step1Res?.rowsAffected ?? step1Res?.changes ?? 0) === 0) {
    throw new Error("LEDGER_MAINTENANCE_LOCKED: Financial operations are suspended during active maintenance");
  }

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
      nowSec,
    },
    { ...options, nowSec }
  );

  if (options.simulateFailBeforeMarkRewarded) {
    throw new Error("MISSION_INTERRUPTED_BEFORE_MARK_REWARDED");
  }

  // Step 3: Mark mission_progress as rewarded = 1 (fenced against maintenance lock and deletion claim)
  await db.run(
    `UPDATE ${p}mission_progress
     SET progress_count = :tc,
         target_count = :tc,
         completed = 1,
         rewarded = 1,
         week_start = COALESCE(:ws, week_start),
         updated_at = :nowSec
     WHERE user_id = :uid AND mission_id = :mid AND daily_date = :dt
       AND ${buildWalletFenceWhereClause(p, ":uid", ":nowSec")}`,
    {
      ":uid": uid,
      ":mid": mid,
      ":tc": cleanTargetCount,
      ":dt": periodDate,
      ":ws": cleanWeekStart,
      ":nowSec": nowSec,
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

// ============================================================================
// Phase 5K-A-R15 — Deterministic Ledger ETL Transformation & Idempotent Replay
// ============================================================================
// Implements Alternative B from Phase 5K-A-R14:
// 1. All 50 historical `daily_claim` rows: `daily_YYYY-MM-DD` -> `daily:<user_id>:YYYY-MM-DD`
//    with original reference preserved in `metadata.legacy_ref_id`.
// 2. Conflicting `bonus_reward` row ID 19: `wheel_831704732_2026-07-24_7` ->
//    `bonus:wheel_831704732_2026-07-24_7` with `metadata.legacy_ref_id`.
// 3. Row ID 21 (`wheel_reward`) and all other 293 rows (294 total) remain unchanged.
// 4. Never converts `daily_claim` to `daily_checkin`.
// 5. Never uses `INSERT OR IGNORE`; compares all persisted fields on existing `id`
//    and halts on any field mismatch or unexpected unique/check constraint collision.
// ============================================================================

export const R14_CONFLICTING_BONUS_TX_ID = 19;
export const R14_CONFLICTING_WHEEL_TX_ID = 21;
export const R14_CONFLICTING_WHEEL_USER_ID = "831704732";
export const R14_CONFLICTING_WHEEL_REF_ID = "wheel_831704732_2026-07-24_7";

export const R14_BASELINE_BALANCES = Object.freeze([
  Object.freeze({ user_id: "104171799", balance: 25, seq: 4, last_tx_id: 232 }),
  Object.freeze({ user_id: "439922435", balance: 5, seq: 1, last_tx_id: 314 }),
  Object.freeze({ user_id: "5223513516", balance: 93, seq: 19, last_tx_id: 325 }),
  Object.freeze({ user_id: "7027244823", balance: 5, seq: 1, last_tx_id: 96 }),
  Object.freeze({ user_id: "7402947645", balance: 20, seq: 3, last_tx_id: 226 }),
  Object.freeze({ user_id: "7489650456", balance: 215, seq: 48, last_tx_id: 332 }),
  Object.freeze({ user_id: "831704732", balance: 1485, seq: 214, last_tx_id: 346 }),
  Object.freeze({ user_id: "849372102", balance: 15, seq: 3, last_tx_id: 313 }),
  Object.freeze({ user_id: "8648062741", balance: 10, seq: 1, last_tx_id: 7 }),
  Object.freeze({ user_id: "8729901714", balance: 407, seq: 51, last_tx_id: 327 }),
]);

// Maximum accepted epoch seconds: 2100-12-31T23:59:59Z (4,133,980,799).
// Any numeric or numeric-string value above this threshold (such as a 13-digit
// millisecond timestamp like 1753660800000) is explicitly rejected with
// `ETL_EPOCH_MILLISECONDS_REJECTED` rather than silently reinterpreted or stored raw.
export const MAX_ETL_EPOCH_SECONDS = 4133980799;

/**
 * Normalizes a source timestamp (`created_at` or `updated_at`) to integer Unix epoch seconds.
 *
 * Accepted input contract:
 * 1. Non-negative safe integer epoch seconds in `[0, MAX_ETL_EPOCH_SECONDS]`.
 * 2. Numeric string of digits representing integer epoch seconds in `[0, MAX_ETL_EPOCH_SECONDS]`.
 * 3. `Date` instance whose UTC epoch seconds fall in `[0, MAX_ETL_EPOCH_SECONDS]`.
 * 4. ISO-8601 / RFC-2822 timestamp string (containing non-digit date delimiters such as `-`, `:`, `T`, `Z`)
 *    parseable by `Date.parse()` whose UTC epoch seconds fall in `[0, MAX_ETL_EPOCH_SECONDS]`.
 *
 * Millisecond safety invariant:
 * - Numeric or numeric-string values `> MAX_ETL_EPOCH_SECONDS` (e.g., 13-digit epoch milliseconds)
 *   are NEVER silently divided by 1000 or stored raw; they throw `ETL_EPOCH_MILLISECONDS_REJECTED`.
 */
export function normalizeEtlEpochTimestamp(val, fieldName, txId) {
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error(`ETL_INVALID_TIMESTAMP: tx id=${txId} has invalid numeric "${fieldName}": ${String(val)}`);
    }
    if (val > MAX_ETL_EPOCH_SECONDS) {
      throw new Error(
        `ETL_EPOCH_MILLISECONDS_REJECTED: tx id=${txId} "${fieldName}" value ${val} exceeds maximum epoch seconds (${MAX_ETL_EPOCH_SECONDS}); millisecond timestamps are forbidden`
      );
    }
    return val;
  }
  if (val instanceof Date) {
    const ms = val.getTime();
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`ETL_INVALID_TIMESTAMP: tx id=${txId} has invalid Date in "${fieldName}"`);
    }
    const sec = Math.floor(ms / 1000);
    if (sec > MAX_ETL_EPOCH_SECONDS) {
      throw new Error(
        `ETL_INVALID_TIMESTAMP: tx id=${txId} Date in "${fieldName}" exceeds maximum supported date (2100-12-31)`
      );
    }
    return sec;
  }
  if (typeof val === "string" && val.trim().length > 0) {
    const trimmed = val.trim();
    if (/^[+-]?[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) {
      if (!/^[0-9]+$/.test(trimmed)) {
        throw new Error(`ETL_INVALID_TIMESTAMP: tx id=${txId} has non-integer numeric string "${fieldName}": "${trimmed}"`);
      }
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new Error(`ETL_INVALID_TIMESTAMP: tx id=${txId} has unsafe numeric string "${fieldName}": "${trimmed}"`);
      }
      if (n > MAX_ETL_EPOCH_SECONDS) {
        throw new Error(
          `ETL_EPOCH_MILLISECONDS_REJECTED: tx id=${txId} "${fieldName}" numeric string "${trimmed}" exceeds maximum epoch seconds (${MAX_ETL_EPOCH_SECONDS}); millisecond timestamps are forbidden`
        );
      }
      return n;
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs) && parsedMs >= 0) {
      const sec = Math.floor(parsedMs / 1000);
      if (sec > MAX_ETL_EPOCH_SECONDS) {
        throw new Error(
          `ETL_INVALID_TIMESTAMP: tx id=${txId} ISO string in "${fieldName}" exceeds maximum supported date (2100-12-31)`
        );
      }
      return sec;
    }
  }
  throw new Error(`ETL_INVALID_TIMESTAMP: tx id=${txId} has invalid "${fieldName}": ${String(val)}`);
}

function parseEtlMetadataObject(rawMeta, txId) {
  if (rawMeta === undefined || rawMeta === null) {
    return {};
  }
  let parsed = rawMeta;
  if (typeof rawMeta === "string") {
    try {
      parsed = JSON.parse(rawMeta);
    } catch {
      throw new Error(`ETL_METADATA_CORRUPTED: tx id=${txId} has malformed JSON string metadata`);
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`ETL_METADATA_INVALID: tx id=${txId} metadata must be a plain JSON object`);
  }
  const proto = Object.getPrototypeOf(parsed);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`ETL_METADATA_INVALID: tx id=${txId} metadata must have Object.prototype or null prototype`);
  }
  const clone = {};
  for (const key of Object.keys(parsed)) {
    clone[key] = parsed[key];
  }
  return clone;
}

function deepEqualJsonValue(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (k !== keysB[i]) return false;
    if (!deepEqualJsonValue(a[k], b[k])) return false;
  }
  return true;
}

/**
 * Deterministically transforms a single source PostgreSQL `token_transactions` row
 * for target SQLite storage under Phase 5K-A-R15 (Alternative B):
 * - All `daily_claim` rows: `daily_YYYY-MM-DD` -> `daily:<user_id>:YYYY-MM-DD`, saving `metadata.legacy_ref_id`.
 * - Row ID 19 (`bonus_reward`): `wheel_831704732_2026-07-24_7` -> `bonus:wheel_831704732_2026-07-24_7`, saving `metadata.legacy_ref_id`.
 * - Row ID 21 (`wheel_reward`) and all other 293 rows remain unchanged.
 * - Preserves `id`, `user_id`, `tx_type`, `amount`, `created_at`, `updated_at`, `status`, `source`, `description`, and all original metadata keys.
 * - Never converts `daily_claim` to `daily_checkin`.
 */
export function transformLedgerTransactionForEtl(rawRow) {
  if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
    throw new Error("ETL_INVALID_ROW: Source transaction row must be a non-null plain object");
  }

  const id = Number(rawRow.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`ETL_INVALID_TX_ID: Transaction id must be a positive safe integer, got ${String(rawRow.id)}`);
  }

  const userId = typeof rawRow.user_id === "string" ? rawRow.user_id.trim() : String(rawRow.user_id ?? "");
  if (!/^[0-9]+$/.test(userId)) {
    throw new Error(`ETL_INVALID_USER_ID: tx id=${id} has invalid user_id="${userId}"`);
  }

  const amount = rawRow.amount;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount === 0) {
    throw new Error(`ETL_INVALID_AMOUNT: tx id=${id} must have a non-zero safe integer amount, got ${String(amount)}`);
  }

  const txType = typeof rawRow.tx_type === "string" ? rawRow.tx_type.trim() : "";
  if (!txType) {
    throw new Error(`ETL_INVALID_TX_TYPE: tx id=${id} must have a non-empty string tx_type`);
  }

  const status = typeof rawRow.status === "string" ? rawRow.status.trim() : "";
  if (status !== "completed") {
    throw new Error(`ETL_UNSETTLED_STATUS: tx id=${id} must have status="completed", got "${status}"`);
  }

  const source =
    rawRow.source === undefined || rawRow.source === null
      ? "system"
      : typeof rawRow.source === "string" && rawRow.source.trim().length > 0
      ? rawRow.source.trim()
      : "";
  if (!source) {
    throw new Error(`ETL_INVALID_SOURCE: tx id=${id} must have a non-empty source`);
  }

  const description =
    rawRow.description === undefined || rawRow.description === null
      ? null
      : String(rawRow.description);

  const originalRefId = typeof rawRow.ref_id === "string" ? rawRow.ref_id.trim() : "";
  if (!originalRefId) {
    throw new Error(`ETL_MISSING_REF_ID: tx id=${id} must have a non-empty string ref_id`);
  }

  const createdAt = normalizeEtlEpochTimestamp(rawRow.created_at, "created_at", id);
  const updatedAt =
    rawRow.updated_at === undefined || rawRow.updated_at === null
      ? createdAt
      : normalizeEtlEpochTimestamp(rawRow.updated_at, "updated_at", id);

  const metaObj = parseEtlMetadataObject(rawRow.metadata, id);

  let targetRefId = originalRefId;
  let transformed = false;
  let transformRule = "unchanged";

  if (txType === "daily_claim") {
    const match = originalRefId.match(/^daily_(\d{4}-\d{2}-\d{2})$/);
    if (!match || !isValidGregorianDate(match[1])) {
      throw new Error(
        `ETL_INVALID_DAILY_CLAIM_REF_ID: tx id=${id} (daily_claim) must have ref_id matching daily_YYYY-MM-DD, got "${originalRefId}"`
      );
    }
    const datePart = match[1];
    targetRefId = `daily:${userId}:${datePart}`;
    if (
      Object.prototype.hasOwnProperty.call(metaObj, "legacy_ref_id") &&
      metaObj.legacy_ref_id !== originalRefId
    ) {
      throw new Error(
        `ETL_LEGACY_REF_ID_CONFLICT: tx id=${id} already has conflicting metadata.legacy_ref_id="${String(metaObj.legacy_ref_id)}" vs "${originalRefId}"`
      );
    }
    metaObj.legacy_ref_id = originalRefId;
    transformed = true;
    transformRule = "daily_claim_user_scoped";
  } else if (id === R14_CONFLICTING_BONUS_TX_ID) {
    if (
      txType !== "bonus_reward" ||
      userId !== R14_CONFLICTING_WHEEL_USER_ID ||
      originalRefId !== R14_CONFLICTING_WHEEL_REF_ID
    ) {
      throw new Error(
        `ETL_ROW19_CONTRACT_MISMATCH: tx id=19 expected (user_id="${R14_CONFLICTING_WHEEL_USER_ID}", tx_type="bonus_reward", ref_id="${R14_CONFLICTING_WHEEL_REF_ID}"), got (user_id="${userId}", tx_type="${txType}", ref_id="${originalRefId}")`
      );
    }
    targetRefId = `bonus:${originalRefId}`;
    if (
      Object.prototype.hasOwnProperty.call(metaObj, "legacy_ref_id") &&
      metaObj.legacy_ref_id !== originalRefId
    ) {
      throw new Error(
        `ETL_LEGACY_REF_ID_CONFLICT: tx id=${id} already has conflicting metadata.legacy_ref_id="${String(metaObj.legacy_ref_id)}" vs "${originalRefId}"`
      );
    }
    metaObj.legacy_ref_id = originalRefId;
    transformed = true;
    transformRule = "bonus_reward_row_19_disambiguation";
  } else if (id === R14_CONFLICTING_WHEEL_TX_ID) {
    if (
      txType !== "wheel_reward" ||
      userId !== R14_CONFLICTING_WHEEL_USER_ID ||
      originalRefId !== R14_CONFLICTING_WHEEL_REF_ID
    ) {
      throw new Error(
        `ETL_ROW21_CONTRACT_MISMATCH: tx id=21 expected (user_id="${R14_CONFLICTING_WHEEL_USER_ID}", tx_type="wheel_reward", ref_id="${R14_CONFLICTING_WHEEL_REF_ID}"), got (user_id="${userId}", tx_type="${txType}", ref_id="${originalRefId}")`
      );
    }
  }

  // Mandatory guardrail: never convert daily_claim to daily_checkin
  if (rawRow.tx_type === "daily_claim" && txType !== "daily_claim") {
    throw new Error(`ETL_FORBIDDEN_TYPE_CONVERSION: tx id=${id} daily_claim must never be converted to ${txType}`);
  }

  const transformedRow = {
    id,
    user_id: userId,
    amount,
    tx_type: txType,
    description,
    ref_id: targetRefId,
    created_at: createdAt,
    status,
    source,
    metadata: JSON.stringify(metaObj),
    updated_at: updatedAt,
  };

  return {
    row: transformedRow,
    transformed,
    transformRule,
    originalRefId,
    targetRefId,
    metadataObject: metaObj,
  };
}

/**
 * Recovers the exact original PostgreSQL `ref_id` from a transformed or persisted SQLite row.
 * Verifies bijective consistency between `ref_id` and `metadata.legacy_ref_id` for transformed rows.
 */
export function recoverOriginalLedgerRefId(row) {
  if (!row || typeof row !== "object") {
    throw new Error("ETL_INVALID_ROW: Cannot recover ref_id from null or non-object row");
  }
  const id = Number(row.id);
  const metaObj = parseEtlMetadataObject(row.metadata, id);
  const currentRefId = typeof row.ref_id === "string" ? row.ref_id.trim() : "";
  if (!currentRefId) {
    throw new Error(`ETL_MISSING_REF_ID: tx id=${id} has empty ref_id`);
  }

  const hasLegacyRef =
    Object.prototype.hasOwnProperty.call(metaObj, "legacy_ref_id") &&
    typeof metaObj.legacy_ref_id === "string" &&
    metaObj.legacy_ref_id.trim().length > 0;

  if (row.tx_type === "daily_claim") {
    if (!hasLegacyRef) {
      throw new Error(`ETL_UNRECOVERABLE_LEGACY_REF_ID: tx id=${id} (daily_claim) is missing metadata.legacy_ref_id`);
    }
    const legacy = metaObj.legacy_ref_id.trim();
    const m = legacy.match(/^daily_(\d{4}-\d{2}-\d{2})$/);
    if (!m || currentRefId !== `daily:${row.user_id}:${m[1]}`) {
      throw new Error(
        `ETL_UNRECOVERABLE_LEGACY_REF_ID: tx id=${id} ref_id="${currentRefId}" does not match metadata.legacy_ref_id="${legacy}"`
      );
    }
    return legacy;
  }

  if (id === R14_CONFLICTING_BONUS_TX_ID && row.tx_type === "bonus_reward") {
    if (!hasLegacyRef) {
      throw new Error(`ETL_UNRECOVERABLE_LEGACY_REF_ID: tx id=19 (bonus_reward) is missing metadata.legacy_ref_id`);
    }
    const legacy = metaObj.legacy_ref_id.trim();
    if (currentRefId !== `bonus:${legacy}`) {
      throw new Error(
        `ETL_UNRECOVERABLE_LEGACY_REF_ID: tx id=19 ref_id="${currentRefId}" does not match metadata.legacy_ref_id="${legacy}"`
      );
    }
    return legacy;
  }

  if (hasLegacyRef) {
    return metaObj.legacy_ref_id.trim();
  }

  return currentRefId;
}

/**
 * Runs a full read-only dry-run preview of the Ledger ETL Transformation across all source rows.
 * Enforces deterministic `id ASC` replay ordering, global target `ref_id` uniqueness,
 * bijective reference recoverability, and exact ID/amount preservation.
 */
export function previewLedgerEtlTransformation(sourceRows, options = {}) {
  if (!Array.isArray(sourceRows)) {
    throw new Error("ETL_INVALID_SOURCE_BATCH: sourceRows must be an array");
  }

  const seenIds = new Set();
  for (let i = 0; i < sourceRows.length; i++) {
    const r = sourceRows[i];
    if (!r || typeof r !== "object") {
      throw new Error(`ETL_INVALID_ROW: Row at index ${i} is not an object`);
    }
    const id = Number(r.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error(`ETL_INVALID_TX_ID: Row at index ${i} has invalid id=${String(r.id)}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`ETL_DUPLICATE_TX_ID: Duplicate transaction id=${id} in source batch`);
    }
    seenIds.add(id);
    if (options.enforceInputSorted === true && i > 0 && id <= Number(sourceRows[i - 1].id)) {
      throw new Error(
        `ETL_INPUT_ORDER_VIOLATION: Source rows are not ordered by id ASC at index ${i} (id=${id} after id=${sourceRows[i - 1].id})`
      );
    }
  }

  const sortedSource = [...sourceRows].sort((a, b) => Number(a.id) - Number(b.id));
  const details = [];
  const transformedRows = [];
  const transformedIds = [];
  const seenTargetRefIds = new Map();

  let dailyClaimTransformedCount = 0;
  let bonusRewardTransformedCount = 0;
  let unchangedCount = 0;

  for (let i = 0; i < sortedSource.length; i++) {
    const raw = sortedSource[i];
    const item = transformLedgerTransactionForEtl(raw);
    const { row, transformed, transformRule, originalRefId, targetRefId } = item;

    if (i > 0 && row.id <= transformedRows[i - 1].id) {
      throw new Error(`ETL_ORDER_INVARIANT_VIOLATED: Non-ascending id=${row.id} after id=${transformedRows[i - 1].id}`);
    }

    if (row.id !== Number(raw.id) || row.amount !== Number(raw.amount)) {
      throw new Error(`ETL_INVARIANT_VIOLATION: id or amount mutated on tx id=${row.id}`);
    }

    if (seenTargetRefIds.has(targetRefId)) {
      const firstId = seenTargetRefIds.get(targetRefId);
      throw new Error(
        `ETL_TARGET_REF_ID_COLLISION: Duplicate target ref_id="${targetRefId}" between tx id=${firstId} and tx id=${row.id}`
      );
    }
    seenTargetRefIds.set(targetRefId, row.id);

    const recovered = recoverOriginalLedgerRefId(row);
    if (recovered !== originalRefId) {
      throw new Error(
        `ETL_RECOVERY_MISMATCH: tx id=${row.id} recovered ref_id="${recovered}" != original "${originalRefId}"`
      );
    }

    if (transformed) {
      transformedIds.push(row.id);
      if (transformRule === "daily_claim_user_scoped") {
        dailyClaimTransformedCount++;
      } else if (transformRule === "bonus_reward_row_19_disambiguation") {
        bonusRewardTransformedCount++;
      }
    } else {
      unchangedCount++;
    }

    transformedRows.push(row);
    details.push(item);
  }

  return {
    ok: true,
    totalRows: transformedRows.length,
    transformedCount: transformedIds.length,
    dailyClaimTransformedCount,
    bonusRewardTransformedCount,
    unchangedCount,
    uniqueTargetRefIds: seenTargetRefIds.size,
    replayOrderIds: transformedRows.map((r) => r.id),
    transformedIds,
    rows: transformedRows,
    details,
  };
}

/**
 * Compares all 11 persisted columns of an existing SQLite `token_transactions` row
 * against the expected transformed row. Throws `ETL_IDEMPOTENCY_CONFLICT_MISMATCH`
 * on any discrepancy.
 */
export function assertLedgerEtlRowMatchesExisting(existingRow, expectedRow) {
  if (!existingRow || typeof existingRow !== "object") {
    throw new Error("ETL_IDEMPOTENCY_CONFLICT_MISMATCH: existingRow is null or invalid");
  }
  if (!expectedRow || typeof expectedRow !== "object") {
    throw new Error("ETL_IDEMPOTENCY_CONFLICT_MISMATCH: expectedRow is null or invalid");
  }

  const id = Number(expectedRow.id);

  if (Number(existingRow.id) !== id) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "id" differs (existing=${existingRow.id}, expected=${id})`
    );
  }
  if (String(existingRow.user_id) !== String(expectedRow.user_id)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "user_id" differs (existing="${existingRow.user_id}", expected="${expectedRow.user_id}")`
    );
  }
  if (Number(existingRow.amount) !== Number(expectedRow.amount)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "amount" differs (existing=${existingRow.amount}, expected=${expectedRow.amount})`
    );
  }
  if (String(existingRow.tx_type) !== String(expectedRow.tx_type)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "tx_type" differs (existing="${existingRow.tx_type}", expected="${expectedRow.tx_type}")`
    );
  }

  const existingDesc = existingRow.description === undefined ? null : existingRow.description;
  const expectedDesc = expectedRow.description === undefined ? null : expectedRow.description;
  if (existingDesc !== expectedDesc) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "description" differs (existing=${JSON.stringify(existingDesc)}, expected=${JSON.stringify(expectedDesc)})`
    );
  }

  const existingRef = existingRow.ref_id === undefined ? null : existingRow.ref_id;
  const expectedRef = expectedRow.ref_id === undefined ? null : expectedRow.ref_id;
  if (existingRef !== expectedRef) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "ref_id" differs (existing=${JSON.stringify(existingRef)}, expected=${JSON.stringify(expectedRef)})`
    );
  }

  if (Number(existingRow.created_at) !== Number(expectedRow.created_at)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "created_at" differs (existing=${existingRow.created_at}, expected=${expectedRow.created_at})`
    );
  }

  if (String(existingRow.status) !== String(expectedRow.status)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "status" differs (existing="${existingRow.status}", expected="${expectedRow.status}")`
    );
  }

  if (String(existingRow.source) !== String(expectedRow.source)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "source" differs (existing="${existingRow.source}", expected="${expectedRow.source}")`
    );
  }

  if (Number(existingRow.updated_at) !== Number(expectedRow.updated_at)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "updated_at" differs (existing=${existingRow.updated_at}, expected=${expectedRow.updated_at})`
    );
  }

  let existingMetaObj;
  let expectedMetaObj;
  try {
    existingMetaObj = parseEtlMetadataObject(existingRow.metadata, id);
    expectedMetaObj = parseEtlMetadataObject(expectedRow.metadata, id);
  } catch (err) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "metadata" invalid JSON (${err.message})`
    );
  }

  if (!deepEqualJsonValue(existingMetaObj, expectedMetaObj)) {
    throw new Error(
      `ETL_IDEMPOTENCY_CONFLICT_MISMATCH [tx id=${id}]: field "metadata" differs (existing=${JSON.stringify(existingMetaObj)}, expected=${JSON.stringify(expectedMetaObj)})`
    );
  }

  return true;
}

/**
 * Pure-JavaScript FIPS 180-4 SHA-256 implementation (zero Node.js built-ins;
 * 100% compatible with Telegram Serverless V8 isolates).
 */
const SHA256_K = Object.freeze([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function encodeUtf8Bytes(str) {
  const s = String(str ?? "");
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(s);
  }
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        c = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
        out.push(
          0xf0 | (c >> 18),
          0x80 | ((c >> 12) & 0x3f),
          0x80 | ((c >> 6) & 0x3f),
          0x80 | (c & 0x3f)
        );
        i++;
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n));
}

export function computeLedgerSha256Hex(input) {
  if (typeof input !== "string") {
    throw new Error("ETL_SHA256_INVALID_INPUT: input must be a string");
  }
  const bytes = encodeUtf8Bytes(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;

  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

function canonicalizeJsonValue(val) {
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(canonicalizeJsonValue);
  }
  const sortedKeys = Object.keys(val).sort();
  const out = {};
  for (const k of sortedKeys) {
    out[k] = canonicalizeJsonValue(val[k]);
  }
  return out;
}

function canonicalizePersistedTxRow(row) {
  const metaObj = parseEtlMetadataObject(row.metadata, row.id);
  return {
    id: Number(row.id),
    user_id: String(row.user_id),
    amount: Number(row.amount),
    tx_type: String(row.tx_type),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    ref_id: row.ref_id === null || row.ref_id === undefined ? null : String(row.ref_id),
    created_at: Number(row.created_at),
    status: String(row.status),
    source: String(row.source),
    metadata: JSON.stringify(canonicalizeJsonValue(metaObj)),
    updated_at: Number(row.updated_at),
  };
}

function validateTablePrefix(prefix = "") {
  const p = String(prefix || "");
  if (p && !/^[a-zA-Z0-9_]+$/.test(p)) {
    throw new Error(`INVALID_TABLE_PREFIX: "${p}"`);
  }
  return p;
}

async function safeExecLedgerDDL(db, sqlStmt) {
  try {
    return await db.run(sqlStmt);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes("Write query looks like a read one")) {
      return await db.all(sqlStmt);
    }
    throw err;
  }
}

/**
 * Exports a deterministic logical snapshot of the destination SQLite ledger tables
 * (`token_transactions`, `token_balances`, and `_immutable_guard`) with SHA-256 digests.
 */
export async function exportDestinationLedgerSnapshot(db, options = {}) {
  const p = validateTablePrefix(options.prefix || "");

  const txRows = await db.all(
    `SELECT id, user_id, amount, tx_type, description, ref_id, created_at, status, source, metadata, updated_at
     FROM ${p}token_transactions
     ORDER BY id ASC`
  );

  const balRows = await db.all(
    `SELECT user_id, balance, seq, last_tx_id, created_at, updated_at
     FROM ${p}token_balances
     ORDER BY user_id ASC`
  );

  let guardRows = [];
  try {
    guardRows = await db.all(
      `SELECT id, ledger_immutable, balance_direct_write_forbidden, ledger_trigger_depth
       FROM ${p}_immutable_guard
       ORDER BY id ASC`
    );
  } catch (err) {
    if (options.allowMissingGuardTable !== true) {
      throw new Error(`ETL_IMMUTABLE_GUARD_QUERY_FAILED: Failed to query ${p}_immutable_guard: ${err.message}`);
    }
    guardRows = [];
  }

  const canonicalTransactions = txRows.map(canonicalizePersistedTxRow);
  const canonicalBalances = balRows.map((r) => ({
    user_id: String(r.user_id),
    balance: Number(r.balance),
    seq: Number(r.seq),
    last_tx_id: Number(r.last_tx_id),
  }));
  const balanceTimestamps = balRows.map((r) => ({
    user_id: String(r.user_id),
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
  }));
  const canonicalGuards = guardRows.map((g) => ({
    id: Number(g.id),
    ledger_immutable: Number(g.ledger_immutable),
    balance_direct_write_forbidden: Number(g.balance_direct_write_forbidden),
    ledger_trigger_depth: Number(g.ledger_trigger_depth),
  }));

  let totalBalance = 0;
  let totalSeq = 0;
  for (const b of canonicalBalances) {
    totalBalance += b.balance;
    totalSeq += b.seq;
  }

  const minTxId = canonicalTransactions.length > 0 ? canonicalTransactions[0].id : null;
  const maxTxId =
    canonicalTransactions.length > 0
      ? canonicalTransactions[canonicalTransactions.length - 1].id
      : null;

  const transactionsSha256 = computeLedgerSha256Hex(JSON.stringify(canonicalTransactions));
  const balancesSha256 = computeLedgerSha256Hex(JSON.stringify(canonicalBalances));
  const snapshotSha256 = computeLedgerSha256Hex(
    JSON.stringify({
      transactions: canonicalTransactions,
      balances: canonicalBalances,
      immutableGuard: canonicalGuards,
    })
  );

  return {
    ok: true,
    transactionCount: canonicalTransactions.length,
    balanceUserCount: canonicalBalances.length,
    totalBalance,
    totalSeq,
    minTxId,
    maxTxId,
    transactionsSha256,
    balancesSha256,
    snapshotSha256,
    transactions: canonicalTransactions,
    balances: canonicalBalances,
    balanceTimestamps,
    immutableGuard: canonicalGuards,
  };
}

/**
 * Validates that the destination SQLite ledger state is either:
 * - "EMPTY" (0 transactions and 0 balances),
 * - "VALID_PREFIX" (1..N-1 contiguous rows matching the transformed canonical source across all 11 columns
 *   with valid per-user ledger-to-balance trigger parity), or
 * - "COMPLETE" (all N rows matching across all 11 columns with valid per-user parity).
 * Throws an explicit error if any gap, disjoint row, column mismatch, or orphan balance exists.
 */
export async function validateDestinationLedgerPrefix(db, canonicalSourceRows, options = {}) {
  const p = validateTablePrefix(options.prefix || "");
  const preview = previewLedgerEtlTransformation(canonicalSourceRows, options);
  const expectedRows = preview.rows;
  if (expectedRows.length === 0) {
    throw new Error("ETL_EMPTY_SOURCE_BATCH: canonicalSourceRows must contain at least 1 row");
  }

  const snapshot = await exportDestinationLedgerSnapshot(db, { ...options, prefix: p });

  // Verify mandatory _immutable_guard singleton
  if (
    !Array.isArray(snapshot.immutableGuard) ||
    snapshot.immutableGuard.length !== 1 ||
    snapshot.immutableGuard[0].id !== 1 ||
    snapshot.immutableGuard[0].ledger_immutable !== 0 ||
    snapshot.immutableGuard[0].balance_direct_write_forbidden !== 0
  ) {
    throw new Error(
      `ETL_IMMUTABLE_GUARD_INVALID: _immutable_guard must contain singleton row (id=1, ledger_immutable=0, balance_direct_write_forbidden=0), found: ${JSON.stringify(snapshot.immutableGuard)}`
    );
  }

  if (snapshot.transactionCount > expectedRows.length) {
    throw new Error(
      `ETL_DESTINATION_PREFIX_INVALID: Destination has ${snapshot.transactionCount} rows, exceeding canonical source count ${expectedRows.length}`
    );
  }

  if (snapshot.transactionCount === 0) {
    if (snapshot.balanceUserCount > 0) {
      throw new Error(
        `ETL_DESTINATION_ORPHAN_BALANCES: Destination token_transactions is empty (0 rows) but token_balances has ${snapshot.balanceUserCount} rows`
      );
    }
    return {
      ok: true,
      validPrefix: true,
      state: "EMPTY",
      prefixCount: 0,
      remainingCount: expectedRows.length,
      nextIndexToInsert: 0,
      nextTxId: expectedRows[0].id,
      snapshot,
    };
  }

  // Fetch raw transactions from destination DB to validate persisted fields without any pre-canonicalization
  const rawTxRows = await db.all(
    `SELECT id, user_id, amount, tx_type, description, ref_id, created_at, status, source, metadata, updated_at
     FROM ${p}token_transactions
     ORDER BY id ASC`
  );

  const expectedUsersInPrefix = new Set();
  for (let i = 0; i < rawTxRows.length; i++) {
    const rawActual = rawTxRows[i];
    const expectedRow = expectedRows[i];

    if (Number(rawActual.id) !== expectedRow.id) {
      throw new Error(
        `ETL_DESTINATION_PREFIX_GAP_DETECTED: At prefix index=${i}, expected tx id=${expectedRow.id} but found tx id=${rawActual.id}`
      );
    }

    if (rawActual.metadata === null || rawActual.metadata === undefined) {
      throw new Error(`ETL_METADATA_INVALID: tx id=${rawActual.id} metadata must be a plain JSON object, got ${String(rawActual.metadata)}`);
    }

    assertLedgerEtlRowMatchesExisting(rawActual, expectedRow);

    const recoveredRef = recoverOriginalLedgerRefId(rawActual);
    if (!recoveredRef) {
      throw new Error(`ETL_UNRECOVERABLE_LEGACY_REF_ID: Failed to recover original ref_id for tx id=${rawActual.id}`);
    }

    expectedUsersInPrefix.add(String(rawActual.user_id));
  }

  if (snapshot.balanceUserCount !== expectedUsersInPrefix.size) {
    throw new Error(
      `ETL_DESTINATION_PARITY_MISMATCH: Expected ${expectedUsersInPrefix.size} users in token_balances for ${snapshot.transactionCount}-row prefix, found ${snapshot.balanceUserCount}`
    );
  }

  for (const uid of expectedUsersInPrefix) {
    const userParity = await verifyUserLedgerParity(db, uid, { ...options, prefix: p });
    if (!userParity.parityOk) {
      throw new Error(
        `ETL_DESTINATION_PARITY_MISMATCH: User "${uid}" failed internal ledger-to-balance parity on destination prefix`
      );
    }
  }

  const isComplete = snapshot.transactionCount === expectedRows.length;
  return {
    ok: true,
    validPrefix: true,
    state: isComplete ? "COMPLETE" : "VALID_PREFIX",
    prefixCount: snapshot.transactionCount,
    remainingCount: expectedRows.length - snapshot.transactionCount,
    nextIndexToInsert: snapshot.transactionCount,
    nextTxId: isComplete ? null : expectedRows[snapshot.transactionCount].id,
    snapshot,
  };
}

export const LEDGER_RECOVERY_CONFIRMATION_TOKEN = "CONFIRM_LEDGER_ETL_RECOVERY_RESET";

const REQUIRED_LEDGER_AND_GUARD_TRIGGERS = Object.freeze([
  "trg_immutable_guard_no_update",
  "trg_immutable_guard_no_delete",
  "trg_token_tx_only_completed",
  "trg_token_tx_after_insert",
  "trg_token_tx_no_update",
  "trg_token_tx_no_delete",
  "trg_token_balances_no_direct_insert",
  "trg_token_balances_no_direct_update",
  "trg_token_balances_no_nonzero_delete",
]);

function buildScopedLedgerImmutabilityTriggerSql(p) {
  return [
    {
      name: `${p}trg_token_tx_no_update`,
      sql: `CREATE TRIGGER IF NOT EXISTS ${p}trg_token_tx_no_update
BEFORE UPDATE ON ${p}token_transactions
BEGIN
  SELECT RAISE(ABORT, 'ledger_immutable = 0: UPDATE on token_transactions is forbidden');
END`,
    },
    {
      name: `${p}trg_token_tx_no_delete`,
      sql: `CREATE TRIGGER IF NOT EXISTS ${p}trg_token_tx_no_delete
BEFORE DELETE ON ${p}token_transactions
BEGIN
  SELECT RAISE(ABORT, 'ledger_immutable = 0: DELETE on token_transactions is forbidden');
END`,
    },
    {
      name: `${p}trg_token_balances_no_nonzero_delete`,
      sql: `CREATE TRIGGER IF NOT EXISTS ${p}trg_token_balances_no_nonzero_delete
BEFORE DELETE ON ${p}token_balances
WHEN OLD.balance != 0
  OR COALESCE((SELECT SUM(amount) FROM ${p}token_transactions WHERE user_id = OLD.user_id AND status = 'completed'), 0) != 0
  OR NOT EXISTS (SELECT 1 FROM ${p}deleted_users WHERE telegram_id = OLD.user_id)
BEGIN
  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct DELETE on token_balances is forbidden');
END`,
    },
  ];
}

/**
 * Confirmation-gated recovery reset strictly scoped to the two ledger tables
 * (`token_transactions` and `token_balances`):
 * 1. Verifies explicit confirmation (`confirm: "CONFIRM_LEDGER_ETL_RECOVERY_RESET"`).
 * 2. Exports a full pre-reset logical snapshot with SHA-256 digests.
 * 3. Temporarily drops ONLY the 3 ledger delete/update guard triggers
 *    (`trg_token_tx_no_update`, `trg_token_tx_no_delete`, `trg_token_balances_no_nonzero_delete`).
 * 4. Clears ONLY `token_transactions` and `token_balances` (preserving all other 55 tables).
 * 5. Unconditionally recreates the 3 triggers in a `finally` block and verifies all 9 ledger/guard
 *    triggers in `sqlite_master`.
 */
export async function resetLedgerTablesForEtlRecovery(db, options = {}) {
  const p = validateTablePrefix(options.prefix || "");
  if (options.confirm !== LEDGER_RECOVERY_CONFIRMATION_TOKEN) {
    throw new Error(
      `ETL_RECOVERY_CONFIRMATION_REQUIRED: Pass confirm: "${LEDGER_RECOVERY_CONFIRMATION_TOKEN}" to execute scoped ledger recovery reset`
    );
  }

  const preResetSnapshot = await exportDestinationLedgerSnapshot(db, { ...options, prefix: p });

  // Verify mandatory _immutable_guard singleton before recovery
  if (
    !Array.isArray(preResetSnapshot.immutableGuard) ||
    preResetSnapshot.immutableGuard.length !== 1 ||
    preResetSnapshot.immutableGuard[0].id !== 1 ||
    preResetSnapshot.immutableGuard[0].ledger_immutable !== 0 ||
    preResetSnapshot.immutableGuard[0].balance_direct_write_forbidden !== 0
  ) {
    throw new Error(
      `ETL_IMMUTABLE_GUARD_INVALID: _immutable_guard must contain singleton row (id=1, ledger_immutable=0, balance_direct_write_forbidden=0), found: ${JSON.stringify(preResetSnapshot.immutableGuard)}`
    );
  }

  const scopedTriggers = buildScopedLedgerImmutabilityTriggerSql(p);
  const tempCascadeTriggerName = `${p}trg_temp_etl_recovery_cascade`;
  let primaryError = null;

  try {
    // 1. Temporarily drop only the 3 ledger guard triggers using safeExecLedgerDDL
    for (const trg of scopedTriggers) {
      await safeExecLedgerDDL(db, `DROP TRIGGER IF EXISTS ${trg.name}`);
    }

    // 2. Install temporary trigger to clear token_balances atomically whenever token_transactions is deleted
    await safeExecLedgerDDL(
      db,
      `CREATE TRIGGER IF NOT EXISTS ${tempCascadeTriggerName}
       BEFORE DELETE ON ${p}token_transactions
       BEGIN
         DELETE FROM ${p}token_balances;
       END`
    );

    // 3. Atomically clear token_transactions and token_balances through single SQLite statement
    await db.run(`DELETE FROM ${p}token_transactions`);

    // In the edge case where token_transactions was already 0 rows but token_balances had orphan rows:
    await db.run(`DELETE FROM ${p}token_balances`);

    // 4. Reset sqlite_sequence for token_transactions and token_balances if table exists
    try {
      await db.run(
        `DELETE FROM sqlite_sequence WHERE name IN ('${p}token_transactions', '${p}token_balances')`
      );
    } catch {
      // Ignore if sqlite_sequence does not exist
    }
  } catch (err) {
    primaryError = err;
  } finally {
    // Always drop the temporary cascade trigger
    try {
      await safeExecLedgerDDL(db, `DROP TRIGGER IF EXISTS ${tempCascadeTriggerName}`);
    } catch {
      // Best-effort cleanup
    }

    // Attempt restoration of every required trigger independently and record all restoration errors
    const restoreErrors = [];
    for (const trg of scopedTriggers) {
      try {
        await safeExecLedgerDDL(db, trg.sql);
      } catch (rErr) {
        restoreErrors.push(`Failed to restore ${trg.name}: ${rErr.message}`);
      }
    }

    if (primaryError || restoreErrors.length > 0) {
      const messages = [];
      if (primaryError) messages.push(`Primary reset error: ${primaryError.message}`);
      if (restoreErrors.length > 0) messages.push(`Trigger restoration errors: ${restoreErrors.join("; ")}`);
      throw new Error(`ETL_RECOVERY_FAILED: ${messages.join(" | ")}`);
    }
  }

  // 5. Verify all 9 ledger triggers exist in sqlite_master
  const masterTriggers = await db.all(
    `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE :pat`,
    { ":pat": `${p}%` }
  );
  const activeTriggerNames = new Set(masterTriggers.map((r) => String(r.name)));
  const missingTriggers = REQUIRED_LEDGER_AND_GUARD_TRIGGERS
    .map((name) => `${p}${name}`)
    .filter((fullName) => !activeTriggerNames.has(fullName));

  if (missingTriggers.length > 0) {
    throw new Error(
      `ETL_RECOVERY_TRIGGER_RESTORE_FAILED: Missing required ledger triggers after recovery reset: ${missingTriggers.join(", ")}`
    );
  }

  // 6. Verify post-reset snapshot and _immutable_guard singleton
  const postResetSnapshot = await exportDestinationLedgerSnapshot(db, { ...options, prefix: p });
  if (postResetSnapshot.transactionCount !== 0 || postResetSnapshot.balanceUserCount !== 0) {
    throw new Error(
      `ETL_RECOVERY_RESET_INCOMPLETE: Expected 0 transactions and 0 balances after reset, got tx=${postResetSnapshot.transactionCount}, bal=${postResetSnapshot.balanceUserCount}`
    );
  }

  if (
    !Array.isArray(postResetSnapshot.immutableGuard) ||
    postResetSnapshot.immutableGuard.length !== 1 ||
    postResetSnapshot.immutableGuard[0].id !== 1 ||
    postResetSnapshot.immutableGuard[0].ledger_immutable !== 0 ||
    postResetSnapshot.immutableGuard[0].balance_direct_write_forbidden !== 0
  ) {
    throw new Error(
      `ETL_IMMUTABLE_GUARD_INVALID: _immutable_guard must contain singleton row after reset, found: ${JSON.stringify(postResetSnapshot.immutableGuard)}`
    );
  }

  return {
    ok: true,
    tablesCleared: [`${p}token_transactions`, `${p}token_balances`],
    triggersRestored: scopedTriggers.map((t) => t.name),
    verifiedTriggerCount: REQUIRED_LEDGER_AND_GUARD_TRIGGERS.length,
    preResetSnapshot,
    postResetSnapshot,
  };
}

const INTERNAL_ETL_CAPABILITY = Symbol("INTERNAL_ETL_CAPABILITY");

/**
 * Authorized server-side runner for Ledger ETL Migration.
 * Passes the unforgeable module-private `INTERNAL_ETL_CAPABILITY` Symbol to `replayLedgerTransactionsEtl`.
 * This runner remains dormant: it is not invoked during standard runtime or mapped to any public route.
 */
export async function runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, options = {}) {
  return await replayLedgerTransactionsEtl(db, canonicalSourceRows, {
    ...options,
    __capability: INTERNAL_ETL_CAPABILITY,
  });
}

/**
 * Replays transformed `token_transactions` rows into target SQLite in strict `id ASC` order
 * WITHOUT `INSERT OR IGNORE`:
 * - Enforces mandatory unforgeable in-memory `INTERNAL_ETL_CAPABILITY` Symbol.
 * - Supports bounded batch execution via `options.maxInserts` (stops cleanly after inserting `maxInserts`
 *   new rows while always scanning from the beginning of the canonical dataset).
 * - Deterministically blocks disjoint or incomplete slices (`ETL_DISJOINT_SLICE_FORBIDDEN`):
 *   if destination already has committed rows that are omitted from the leading prefix of `sourceRows`,
 *   or if `maxInserts` is used with a non-canonical start slice (`id !== 1`), halts before any write.
 * - If a row with `id` already exists, compares all 11 persisted columns via `assertLedgerEtlRowMatchesExisting`.
 *   Skips only when 100% identical (so triggers never double-fire on retry/resume); throws on any mismatch.
 * - If `id` does not exist, executes a standard `INSERT INTO token_transactions` so `trg_token_tx_after_insert`
 *   atomically updates `token_balances`. Any unique-index collision (`uq_token_tx_ref_id`) or constraint
 *   violation immediately halts the import with an explicit error.
 */
export async function replayLedgerTransactionsEtl(db, sourceRows, options = {}) {
  if (!options || options.__capability !== INTERNAL_ETL_CAPABILITY) {
    throw new Error("ETL_CAPABILITY_FORBIDDEN: Direct or unauthorized call to replayLedgerTransactionsEtl is strictly prohibited");
  }

  const p = validateTablePrefix(options.prefix || "");

  let maxInserts = null;
  if (options.maxInserts !== undefined && options.maxInserts !== null) {
    if (!Number.isSafeInteger(options.maxInserts) || options.maxInserts < 1) {
      throw new Error(
        `ETL_INVALID_MAX_INSERTS: options.maxInserts must be a positive safe integer >= 1 (got ${JSON.stringify(options.maxInserts)})`
      );
    }
    maxInserts = options.maxInserts;
  }

  const preview = previewLedgerEtlTransformation(sourceRows, options);
  const rowsToReplay = preview.rows;

  if (rowsToReplay.length === 0) {
    throw new Error("ETL_EMPTY_SOURCE_BATCH: sourceRows must contain at least 1 row");
  }

  if (options.expectedTotalRows !== undefined && options.expectedTotalRows !== null) {
    if (!Number.isSafeInteger(options.expectedTotalRows) || options.expectedTotalRows < 1) {
      throw new Error(
        `ETL_INVALID_EXPECTED_TOTAL_ROWS: options.expectedTotalRows must be a positive integer, got ${JSON.stringify(options.expectedTotalRows)}`
      );
    }
    if (rowsToReplay.length !== options.expectedTotalRows) {
      throw new Error(
        `ETL_TOTAL_ROWS_MISMATCH: Expected exactly ${options.expectedTotalRows} rows in replay input, got ${rowsToReplay.length}`
      );
    }
  }

  // 2. Inspect existing destination transaction IDs and ref_ids before any write:
  const existingDbRows = await db.all(
    `SELECT id, user_id, ref_id FROM ${p}token_transactions ORDER BY id ASC`
  );

  if (existingDbRows.length > 0 && options.allowDisjointSlice !== true) {
    const replayIdSet = new Set(rowsToReplay.map((r) => r.id));
    const existingRefSet = new Set(
      existingDbRows.map((r) => r.ref_id).filter((ref) => ref !== null && ref !== undefined)
    );

    // Check whether any existing DB row has a higher ID than a missing lower ID in `rowsToReplay`
    // for the same user (handled by `ETL_OUT_OF_ORDER_DB_STATE` inside the loop) or collides on `ref_id`
    // (handled by `ETL_UNIQUE_CONSTRAINT_COLLISION` inside the loop).
    // If existing DB rows have IDs strictly below `rowsToReplay[0].id` (or form a non-matching prefix)
    // WITHOUT a `ref_id` collision, the caller passed a disjoint slice `rows.slice(start, end)` omitting
    // the already-committed prefix rows, or the destination DB has a prefix gap.
    const hasMissingPrefixRows = existingDbRows.some((er) => !replayIdSet.has(Number(er.id)));
    if (hasMissingPrefixRows) {
      const hasRefCollisionWithUncommitted = rowsToReplay.some(
        (r) => !existingDbRows.some((er) => Number(er.id) === r.id) && existingRefSet.has(r.ref_id)
      );
      const hasUserOutOfOrder = rowsToReplay.some((r) =>
        existingDbRows.some(
          (er) => String(er.user_id) === r.user_id && Number(er.id) > r.id && !replayIdSet.has(Number(er.id))
        )
      );
      const isSingleNegativeFirstDebitForNewUser =
        rowsToReplay.length === 1 &&
        rowsToReplay[0].amount < 0 &&
        !existingDbRows.some((er) => String(er.user_id) === rowsToReplay[0].user_id);
      if (!hasRefCollisionWithUncommitted && !hasUserOutOfOrder && !isSingleNegativeFirstDebitForNewUser) {
        throw new Error(
          `ETL_DISJOINT_SLICE_FORBIDDEN: Destination token_transactions already contains ${existingDbRows.length} rows (id=${existingDbRows[0].id}..${existingDbRows[existingDbRows.length - 1].id}) that are missing from the replay input starting at id=${rowsToReplay[0].id}. Pass the full canonical dataset from the beginning instead of disjoint slices.`
        );
      }
    } else {
      // Every existing DB row ID is in `rowsToReplay`; verify they form a contiguous leading prefix
      // `rowsToReplay[0 .. existingDbRows.length - 1]` with no skipped gap!
      for (let j = 0; j < existingDbRows.length; j++) {
        const existingId = Number(existingDbRows[j].id);
        const expectedPrefixId = rowsToReplay[j].id;
        if (existingId !== expectedPrefixId) {
          // If an existing higher ID belongs to the same user as the missing lower ID `expectedPrefixId`,
          // let the loop throw `ETL_OUT_OF_ORDER_DB_STATE`; otherwise throw `ETL_DESTINATION_PREFIX_GAP_DETECTED`
          const sameUserHasHigher = existingDbRows.some(
            (er) =>
              String(er.user_id) === rowsToReplay[j].user_id && Number(er.id) > expectedPrefixId
          );
          if (!sameUserHasHigher) {
            throw new Error(
              `ETL_DESTINATION_PREFIX_GAP_DETECTED: Destination DB is missing expected prefix tx id=${expectedPrefixId} at index=${j} (found higher tx id=${existingId})`
            );
          }
        }
      }
    }
  }

  // Deterministic Anti-Disjoint-Slice & Prefix Contiguity Gate:
  // When bounded batch mode (`maxInserts`), `requireCanonicalPrefix`, or `enforceInputSorted` is active on an empty DB,
  // input must start at id=1 (unless `allowCustomStartId: true` is explicitly set).
  if (
    existingDbRows.length === 0 &&
    (maxInserts !== null || options.requireCanonicalPrefix === true || options.enforceInputSorted === true) &&
    options.allowCustomStartId !== true &&
    rowsToReplay[0].id !== 1
  ) {
    throw new Error(
      `ETL_DISJOINT_SLICE_FORBIDDEN: Bounded or canonical replay must start from the beginning of the dataset (expected first tx id=1, got id=${rowsToReplay[0].id})`
    );
  }

  let insertedCount = 0;
  let skippedCount = 0;
  let stoppedByMaxInserts = false;
  const replayedIds = [];

  for (let i = 0; i < rowsToReplay.length; i++) {
    const expected = rowsToReplay[i];

    const existingById = await db.get(
      `SELECT id, user_id, amount, tx_type, description, ref_id, created_at, status, source, metadata, updated_at
       FROM ${p}token_transactions
       WHERE id = :id`,
      { ":id": expected.id }
    );

    if (existingById) {
      assertLedgerEtlRowMatchesExisting(existingById, expected);
      skippedCount++;
      replayedIds.push(expected.id);
      continue;
    }

    if (maxInserts !== null && insertedCount >= maxInserts) {
      stoppedByMaxInserts = true;
      break;
    }

    if (
      options.interruptBeforeTxId !== undefined &&
      Number(options.interruptBeforeTxId) === expected.id
    ) {
      throw new Error(
        `ETL_REPLAY_INTERRUPTED: Simulated interruption before tx id=${expected.id} (inserted=${insertedCount}, skipped=${skippedCount})`
      );
    }

    if (
      options.interruptAfterInsertedCount !== undefined &&
      insertedCount >= Number(options.interruptAfterInsertedCount)
    ) {
      throw new Error(
        `ETL_REPLAY_INTERRUPTED: Simulated interruption after ${insertedCount} inserted rows before tx id=${expected.id}`
      );
    }

    // Verify no out-of-order higher transaction ID already exists for this user in target DB
    const maxExistingUserTx = await db.get(
      `SELECT COALESCE(MAX(id), 0) AS max_id FROM ${p}token_transactions WHERE user_id = :uid`,
      { ":uid": expected.user_id }
    );
    if (maxExistingUserTx && Number(maxExistingUserTx.max_id) >= expected.id) {
      throw new Error(
        `ETL_OUT_OF_ORDER_DB_STATE: Cannot insert tx id=${expected.id} for user_id="${expected.user_id}" because higher tx id=${maxExistingUserTx.max_id} already exists`
      );
    }

    // Verify no out-of-order higher transaction ID exists globally across all users when a lower ID is being inserted
    const maxExistingGlobalTx = await db.get(
      `SELECT COALESCE(MAX(id), 0) AS max_id FROM ${p}token_transactions`
    );
    if (maxExistingGlobalTx && Number(maxExistingGlobalTx.max_id) >= expected.id) {
      throw new Error(
        `ETL_OUT_OF_ORDER_DB_STATE: Cannot insert tx id=${expected.id} because higher global tx id=${maxExistingGlobalTx.max_id} already exists in token_transactions`
      );
    }

    try {
      const etlInsRes = await db.run(
        `INSERT INTO ${p}token_transactions
         (id, user_id, amount, tx_type, description, ref_id, created_at, status, source, metadata, updated_at)
         SELECT :id, :uid, :amt, :type, :desc, :ref, :cat, :st, :src, :meta, :uat
         FROM (SELECT 1)
         WHERE NOT EXISTS (
           SELECT 1 FROM ${p}app_content c
           WHERE c.id = 'claim:acct_del:' || :uid
             AND (
               UPPER(c.title) = 'LOCKED'
               OR (
                 json_valid(c.sections) = 1
                 AND json_extract(c.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
               )
             )
             AND (
               json_valid(c.sections) = 0
               OR json_extract(c.sections, '$.lease_until') IS NULL
               OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > unixepoch()
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM ${p}deleted_users d
           WHERE d.telegram_id = :uid
             AND d.cooldown_until > unixepoch()
         )`,
        {
          ":id": expected.id,
          ":uid": expected.user_id,
          ":amt": expected.amount,
          ":type": expected.tx_type,
          ":desc": expected.description,
          ":ref": expected.ref_id,
          ":cat": expected.created_at,
          ":st": expected.status,
          ":src": expected.source,
          ":meta": expected.metadata,
          ":uat": expected.updated_at,
        }
      );
      if (Number(etlInsRes?.rowsAffected ?? etlInsRes?.changes ?? 0) === 0) {
        throw new Error(
          `ETL_FENCE_REJECTED [tx id=${expected.id}, user_id="${expected.user_id}"]: Active account deletion claim or tombstone cooldown blocked ETL replay`
        );
      }
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes("ETL_FENCE_REJECTED")) {
        throw err;
      }
      if (msg.includes("UNIQUE constraint failed")) {
        throw new Error(
          `ETL_UNIQUE_CONSTRAINT_COLLISION [tx id=${expected.id}, ref_id="${expected.ref_id}"]: ${msg}`
        );
      }
      throw new Error(`ETL_CONSTRAINT_FAILURE [tx id=${expected.id}]: ${msg}`);
    }

    insertedCount++;
    replayedIds.push(expected.id);
  }

  const processedCount = insertedCount + skippedCount;
  const remainingCount = rowsToReplay.length - processedCount;
  const complete = remainingCount === 0;
  const nextTxId = complete ? null : rowsToReplay[processedCount].id;

  return {
    ok: true,
    complete,
    stoppedByMaxInserts,
    totalRows: rowsToReplay.length,
    insertedCount,
    skippedCount,
    remainingCount,
    nextTxId,
    transformedCount: preview.transformedCount,
    dailyClaimTransformedCount: preview.dailyClaimTransformedCount,
    bonusRewardTransformedCount: preview.bonusRewardTransformedCount,
    unchangedCount: preview.unchangedCount,
    uniqueTargetRefIds: preview.uniqueTargetRefIds,
    replayedIds,
  };
}

/**
 * Verifies that all user rows in `token_balances` match the expected baseline
 * (`R14_BASELINE_BALANCES` by default: 10 users, 345 total seq, 2,280 total balance)
 * and that every user satisfies `verifyUserLedgerParity`.
 */
export async function verifyLedgerEtlBalanceParity(
  db,
  expectedBalances = R14_BASELINE_BALANCES,
  options = {}
) {
  const p = validateTablePrefix(options.prefix || "");
  const actualRows = await db.all(
    `SELECT user_id, balance, seq, last_tx_id FROM ${p}token_balances ORDER BY user_id ASC`
  );

  const sortedExpected = [...expectedBalances].sort((a, b) =>
    String(a.user_id).localeCompare(String(b.user_id))
  );

  const mismatches = [];
  if (actualRows.length !== sortedExpected.length) {
    mismatches.push(
      `User count mismatch: actual=${actualRows.length}, expected=${sortedExpected.length}`
    );
  }

  const actualMap = new Map(actualRows.map((r) => [String(r.user_id), r]));
  let totalActualBalance = 0;
  let totalActualSeq = 0;

  for (const r of actualRows) {
    totalActualBalance += Number(r.balance);
    totalActualSeq += Number(r.seq);
  }

  for (const exp of sortedExpected) {
    const uid = String(exp.user_id);
    const act = actualMap.get(uid);
    if (!act) {
      mismatches.push(`Missing token_balances row for user_id="${uid}"`);
      continue;
    }
    if (
      Number(act.balance) !== Number(exp.balance) ||
      Number(act.seq) !== Number(exp.seq) ||
      Number(act.last_tx_id) !== Number(exp.last_tx_id)
    ) {
      mismatches.push(
        `User ${uid} mismatch: actual=(balance=${act.balance}, seq=${act.seq}, last_tx_id=${act.last_tx_id}) vs expected=(balance=${exp.balance}, seq=${exp.seq}, last_tx_id=${exp.last_tx_id})`
      );
    }

    const userParity = await verifyUserLedgerParity(db, uid, options);
    if (!userParity.parityOk) {
      mismatches.push(`User ${uid} failed internal ledger-to-balance trigger parity`);
    }
  }

  const expectedUserSet = new Set(sortedExpected.map((e) => String(e.user_id)));
  for (const r of actualRows) {
    const uid = String(r.user_id);
    if (!expectedUserSet.has(uid)) {
      mismatches.push(`Unexpected token_balances row for user_id="${uid}"`);
    }
  }

  const parityOk = mismatches.length === 0;
  if (!parityOk && options.throwOnMismatch !== false) {
    throw new Error(`ETL_BALANCE_PARITY_MISMATCH: ${mismatches.join("; ")}`);
  }

  return {
    parityOk,
    userCount: actualRows.length,
    totalBalance: totalActualBalance,
    totalSeq: totalActualSeq,
    mismatches,
    balances: actualRows.map((r) => ({
      user_id: String(r.user_id),
      balance: Number(r.balance),
      seq: Number(r.seq),
      last_tx_id: Number(r.last_tx_id),
    })),
  };
}


