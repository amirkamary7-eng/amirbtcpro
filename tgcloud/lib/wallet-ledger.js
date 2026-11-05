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
