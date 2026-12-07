// tgcloud/lib/s2s-queue.js
// Atomic S2S Nonce Replay Protection (`_s2s_nonces`) & Lease-Recoverable Notification Queue
// (`notification_queue`) for AmirBTC on Telegram Serverless SQLite.
//
// AMBIGUOUS TELEGRAM DELIVERY OUTCOME POLICY (DOCUMENTED HONESTLY):
// Because Telegram Bot API `sendMessage` does not accept a client-supplied idempotency key,
// a network timeout or HTTP 502/504 after the request is transmitted leaves delivery state
// ambiguous (the user may or may not have received the message).
// - When a worker detects an ambiguous post-dispatch failure, it MUST call `recordAmbiguousDelivery`
//   (or `failNotification(..., { ambiguousDelivery: true })`), which parks the row in `status = "failed"`
//   with `error = "AMBIGUOUS_DELIVERY_OUTCOME: ..."` and `next_retry_at = NULL` so the worker never
//   blindly spams duplicate financial/alert messages.

import {
  normalizeS2sAction,
  normalizeS2sMethod,
  normalizeS2sNonce,
  normalizeS2sPath,
  parseStrictPositiveSafeInt,
} from "./secrets-vault.js";

export async function verifyAndClaimS2sNonce(
  db,
  { nonce, action = "s2s", method = "POST", path = null, pathname = null, timestamp, windowSeconds = 300, ttlSeconds = 600 },
  options = {}
) {
  const p = options.prefix || "";
  if (nonce === undefined || nonce === null || (typeof nonce === "string" && nonce.trim() === "")) {
    return { ok: false, error: "MISSING_NONCE" };
  }
  const cleanNonce = normalizeS2sNonce(nonce);
  if (!cleanNonce) {
    return { ok: false, error: "INVALID_NONCE" };
  }

  const normMethod = normalizeS2sMethod(method);
  if (!normMethod) {
    return { ok: false, error: "INVALID_METHOD" };
  }

  const cleanAction = normalizeS2sAction(action);
  if (!cleanAction) {
    return { ok: false, error: "INVALID_ACTION" };
  }

  const rawPath = path !== undefined && path !== null ? path : pathname;
  let normPath = "";
  if (rawPath !== undefined && rawPath !== null) {
    normPath = normalizeS2sPath(rawPath);
    if (!normPath) {
      return { ok: false, error: "INVALID_PATH" };
    }
  }

  let nowSec;
  if (options.nowSec !== undefined && options.nowSec !== null) {
    nowSec = parseStrictPositiveSafeInt(options.nowSec);
    if (nowSec === null) {
      return { ok: false, error: "INVALID_SERVER_TIME" };
    }
  } else {
    nowSec = Math.floor(Date.now() / 1000);
  }

  const ts = parseStrictPositiveSafeInt(timestamp);
  if (ts === null) {
    return {
      ok: false,
      error: "INVALID_TIMESTAMP",
      nowSec,
    };
  }

  const winSec = parseStrictPositiveSafeInt(windowSeconds);
  const ttlSec = parseStrictPositiveSafeInt(ttlSeconds);
  if (winSec === null || ttlSec === null) {
    return { ok: false, error: "INVALID_WINDOW_CONFIG" };
  }

  if (Math.abs(nowSec - ts) > winSec) {
    return {
      ok: false,
      error: "TIMESTAMP_OUT_OF_WINDOW",
      nowSec,
      receivedTimestamp: ts,
    };
  }

  // Only delete if this exact nonce is strictly past expires_at (expires_at < nowSec); avoids pre-insert full-table write lock and closes exact-second boundary replay
  await db.run(
    `DELETE FROM ${p}_s2s_nonces WHERE nonce = :nonce AND expires_at < :now`,
    { ":nonce": cleanNonce, ":now": nowSec }
  );

  const normAction = normPath ? `${normMethod}:${normPath}:${cleanAction}` : `${normMethod}:${cleanAction}`;

  try {
    await db.run(
      `INSERT INTO ${p}_s2s_nonces (nonce, action, expires_at, created_at)
       VALUES (:nonce, :act, :exp, :now)`,
      {
        ":nonce": cleanNonce,
        ":act": normAction,
        ":exp": nowSec + Math.max(ttlSec, winSec * 2),
        ":now": nowSec,
      }
    );
  } catch (err) {
    const msg = String(err?.message || err);
    const errCode = String(err?.code || "");
    if (
      msg.includes("UNIQUE constraint failed") ||
      msg.includes("PRIMARY KEY") ||
      errCode === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
      errCode === "SQLITE_CONSTRAINT_UNIQUE"
    ) {
      return {
        ok: false,
        error: "REPLAY_DETECTED",
        code: "S2S_NONCE_REPLAY_DETECTED",
        nonce: cleanNonce,
      };
    }
    throw err;
  }

  // Opportunistic post-claim cleanup of expired S2S nonces (preserve mission evidence records)
  if (options.pruneExpired !== false) {
    await db.run(
      `DELETE FROM ${p}_s2s_nonces WHERE expires_at < :now AND "action" NOT LIKE 'mission_evidence:%'`,
      { ":now": nowSec }
    );
  }

  return { ok: true, nonce: cleanNonce, action: normAction };
}

export async function enqueueNotification(
  db,
  {
    userId,
    type = "general",
    message,
    payload = null,
    dedupKey = null,
    channel = "mini_app",
    priority = "medium",
    maxAttempts = 3,
    maxRetries = null,
    nextRetryAt = null,
    nowSec = null,
  },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const effectiveNowSec = Number.isFinite(Number(nowSec)) && Number(nowSec) > 0
    ? Math.floor(Number(nowSec))
    : Math.floor(Date.now() / 1000);
  const notifId = dedupKey
    ? String(dedupKey).trim()
    : `notif:${effectiveNowSec}:${Math.random().toString(36).slice(2, 8)}`;
  const effectiveMaxAttempts = Number(maxAttempts ?? maxRetries ?? 3);
  const payloadStr =
    payload !== null && payload !== undefined
      ? typeof payload === "string"
        ? payload
        : JSON.stringify(payload)
      : JSON.stringify({ type, message: String(message || "") });

  const res = await db.run(
    `INSERT OR IGNORE INTO ${p}notification_queue
     (notification_id, user_id, channel, priority, status, attempts, max_attempts, next_retry_at, payload, created_at)
     SELECT :nid, :uid, :ch, :pri, 'pending', 0, :maxA, :nextR, :pay, :nowSec
     FROM (SELECT 1)
     WHERE EXISTS (
       SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid
     )
     AND NOT EXISTS (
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
           OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM ${p}app_content l
       WHERE l.id = 'ledger_maintenance_lock'
         AND UPPER(l.title) = 'LOCKED'
         AND (
           json_valid(l.sections) = 0
           OR json_extract(l.sections, '$.expires_at') IS NULL
           OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM ${p}deleted_users d
       WHERE d.telegram_id = :uid
         AND d.cooldown_until > :nowSec
     )`,
    {
      ":nid": notifId,
      ":uid": uid,
      ":ch": String(channel),
      ":pri": String(priority),
      ":maxA": effectiveMaxAttempts,
      ":nextR": nextRetryAt != null ? Number(nextRetryAt) : null,
      ":pay": payloadStr,
      ":nowSec": effectiveNowSec,
    }
  );

  if (res && Array.isArray(res.rows) && res.rows.length > 0) {
    return {
      ok: true,
      id: res.rows[0]?.id ?? null,
      deduplicated: false,
      item: res.rows[0],
    };
  }

  const existing = await db.get(
    `SELECT * FROM ${p}notification_queue WHERE notification_id = :nid AND user_id = :uid`,
    { ":nid": notifId, ":uid": uid }
  );

  if (!existing) {
    return {
      ok: false,
      fenced: true,
      id: null,
      deduplicated: false,
      item: null,
      error: "NOTIFICATION_NOT_PERSISTED",
    };
  }

  const insertedCount = Number(res?.rowsAffected ?? res?.changes ?? 0);
  const deduplicated = insertedCount === 0;

  return {
    ok: true,
    id: existing.id ?? null,
    deduplicated,
    item: existing,
  };
}

/**
 * Redacts tokens, secrets, PATs, and credentials before persisting queue errors.
 */
export function sanitizeQueueErrorText(err, maxLen = 240) {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error");
  const redacted = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "bot[REDACTED]")
    .replace(/app\d+:[A-Za-z0-9_-]+/gi, "app[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED_PAT]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, "[REDACTED_PAT]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, "[REDACTED_TOKEN]")
    .replace(
      /((?:token|secret|password|api_key|apikey|authorization|x-telegram-bot-api-secret-token)\s*[:=]\s*["']?)[^"'\s&,;]+/gi,
      "$1[REDACTED]"
    );
  const safeMax = Math.max(16, Number(maxLen) || 240);
  return redacted.slice(0, safeMax);
}

/**
 * Atomically claims a batch of notifications for delivery, including:
 * - Quarantine of expired `processing` rows already marked `AMBIGUOUS_DELIVERY_OUTCOME%`
 *   (so in-flight sends are never re-claimed or re-sent).
 * - Transitioning stale non-ambiguous rows that exhausted `max_attempts` to `failed`.
 * - Atomic claim + `attempts + 1` of ready `pending` rows and recoverable stale rows.
 */
export async function claimNotificationBatch(
  db,
  { workerId = "worker", batchSize = 20, leaseTimeoutSeconds = 120, channel = null },
  options = {}
) {
  const p = options.prefix || "";
  const nowSec = options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const staleCutoff = nowSec - Math.max(1, Number(leaseTimeoutSeconds) || 120);

  const randHex = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const claimToken = `${workerId}:${nowSec}:${randHex}`;

  // 0. Quarantine stale processing rows that were already marked SEND_IN_FLIGHT / ambiguous
  const expiredAmbiguous = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'failed',
         claim_token = NULL,
         error = 'AMBIGUOUS_DELIVERY_OUTCOME:SEND_IN_FLIGHT_LEASE_EXPIRED',
         next_retry_at = NULL,
         processed_at = :now
     WHERE status = 'processing'
       AND claimed_at IS NOT NULL
       AND claimed_at <= :cutoff
       AND error LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%'`,
    { ":cutoff": staleCutoff, ":now": nowSec }
  );

  // 1. Fail stale non-ambiguous processing rows that have already exhausted max_attempts
  const expiredExhausted = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'failed',
         claim_token = NULL,
         error = 'LEASE_EXPIRED_MAX_ATTEMPTS',
         next_retry_at = NULL
     WHERE status = 'processing'
       AND claimed_at IS NOT NULL
       AND claimed_at <= :cutoff
       AND attempts >= max_attempts
       AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%')`,
    { ":cutoff": staleCutoff }
  );

  const channelFilter =
    typeof channel === "string" && channel.trim()
      ? ` AND channel = :ch`
      : "";
  const claimBind = {
    ":token": claimToken,
    ":now": nowSec,
    ":cutoff": staleCutoff,
    ":lim": Math.max(1, Number(batchSize) || 20),
  };
  if (channelFilter) {
    claimBind[":ch"] = channel.trim();
  }

  // 2. Atomically claim eligible pending rows AND recoverable non-ambiguous stale processing rows
  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'processing',
         claim_token = :token,
         claimed_at = :now,
         attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM ${p}notification_queue
       WHERE (
         (
           status = 'pending'
           AND (next_retry_at IS NULL OR next_retry_at <= :now)
         ) OR (
           status = 'processing'
           AND claimed_at IS NOT NULL
           AND claimed_at <= :cutoff
           AND attempts < max_attempts
           AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%')
         )
       )${channelFilter}
       ORDER BY created_at ASC, id ASC
       LIMIT :lim
     )
     RETURNING *`,
    claimBind
  );

  const verifiedItems = (res.rows || []).filter(
    (row) => String(row.claim_token) === claimToken && String(row.status) === "processing"
  );

  return {
    claimToken,
    nowSec,
    staleCutoff,
    expiredAmbiguousCount: Number(expiredAmbiguous?.rowsAffected ?? expiredAmbiguous?.changes ?? 0),
    expiredExhaustedCount: Number(expiredExhausted?.rowsAffected ?? expiredExhausted?.changes ?? 0),
    items: verifiedItems,
  };
}

/**
 * Atomic commit point immediately prior to calling the Telegram Bot API.
 * Enforces in a single SQLite UPDATE:
 * - active claim ownership (`claim_token`, `status = 'processing'`, unexpired lease)
 * - not already marked `AMBIGUOUS_DELIVERY_OUTCOME%`
 * - R33 invariants (`users` exists, not in active `deleted_users` cooldown, no active `claim:acct_del:<uid>`)
 * - no active maintenance (`ledger_maintenance_lock` or `system_maintenance_state`)
 */
export async function markNotificationSendInFlight(
  db,
  { id, claimToken, leaseTimeoutSeconds = 120 },
  options = {}
) {
  const p = options.prefix || "";
  const nowSec = options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const cutoff = nowSec - Math.max(1, Number(leaseTimeoutSeconds) || 120);
  const numericId = Number(id);
  const cleanToken = String(claimToken || "");

  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET error = 'AMBIGUOUS_DELIVERY_OUTCOME:SEND_IN_FLIGHT'
     WHERE id = :id
       AND claim_token = :token
       AND status = 'processing'
       AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%')
       AND claimed_at IS NOT NULL
       AND claimed_at > :cutoff
       AND EXISTS (
         SELECT 1 FROM ${p}users u
         WHERE u.telegram_id = ${p}notification_queue.user_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM ${p}deleted_users d
         WHERE d.telegram_id = ${p}notification_queue.user_id
           AND d.cooldown_until > :nowSec
       )
       AND NOT EXISTS (
         SELECT 1 FROM ${p}app_content c
         WHERE c.id = ('claim:acct_del:' || ${p}notification_queue.user_id)
           AND (
             UPPER(c.title) IN ('LOCKED', 'IN_PROGRESS')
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
       AND NOT EXISTS (
         SELECT 1 FROM ${p}app_content l
         WHERE l.id = 'ledger_maintenance_lock'
           AND UPPER(l.title) = 'LOCKED'
           AND (
             json_valid(l.sections) = 0
             OR json_extract(l.sections, '$.expires_at') IS NULL
             OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM ${p}app_content m
         WHERE m.id = 'system_maintenance_state'
           AND json_valid(m.sections) = 1
           AND json_extract(m.sections, '$.enabled') = 1
       )`,
    {
      ":id": numericId,
      ":token": cleanToken,
      ":cutoff": cutoff,
      ":nowSec": nowSec,
    }
  );

  const affected = Number(res?.rowsAffected ?? res?.changes ?? 0);
  if (affected === 1) {
    return { ok: true, committed: true };
  }

  // Read-only diagnostics to determine exact block cause without mutating queue state
  const row = await db.get(
    `SELECT id, user_id, status, claim_token, claimed_at, error
     FROM ${p}notification_queue
     WHERE id = :id`,
    { ":id": numericId }
  );

  if (
    !row ||
    String(row.status) !== "processing" ||
    String(row.claim_token || "") !== cleanToken ||
    row.claimed_at == null ||
    !Number.isFinite(Number(row.claimed_at)) ||
    Number(row.claimed_at) <= cutoff
  ) {
    return {
      ok: false,
      committed: false,
      reason: "STALE_CLAIM_LOST",
      error: "NOTIFICATION_CLAIM_MISMATCH",
    };
  }

  if (String(row.error || "").startsWith("AMBIGUOUS_DELIVERY_OUTCOME")) {
    return {
      ok: false,
      committed: false,
      reason: "ALREADY_AMBIGUOUS",
      error: "ALREADY_AMBIGUOUS",
    };
  }

  const maintLock = await db.get(
    `SELECT id FROM ${p}app_content l
     WHERE (
       l.id = 'ledger_maintenance_lock'
       AND UPPER(l.title) = 'LOCKED'
       AND (
         json_valid(l.sections) = 0
         OR json_extract(l.sections, '$.expires_at') IS NULL
         OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
       )
     ) OR (
       l.id = 'system_maintenance_state'
       AND json_valid(l.sections) = 1
       AND json_extract(l.sections, '$.enabled') = 1
     )
     LIMIT 1`,
    { ":nowSec": nowSec }
  );
  if (maintLock) {
    return {
      ok: false,
      committed: false,
      maintenanceBlocked: true,
      reason: "MAINTENANCE_ACTIVE",
      error: "MAINTENANCE_ACTIVE",
    };
  }

  const uid = String(row.user_id || "");
  const delClaim = await db.get(
    `SELECT id FROM ${p}app_content c
     WHERE c.id = ('claim:acct_del:' || :uid)
       AND (
         UPPER(c.title) IN ('LOCKED', 'IN_PROGRESS')
         OR (
           json_valid(c.sections) = 1
           AND json_extract(c.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
         )
       )
       AND (
         json_valid(c.sections) = 0
         OR json_extract(c.sections, '$.lease_until') IS NULL
         OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec
       )`,
    { ":uid": uid, ":nowSec": nowSec }
  );
  if (delClaim) {
    return {
      ok: false,
      committed: false,
      r33Blocked: true,
      reason: "R33_DELETION_CLAIM_ACTIVE",
      error: "R33_DELETION_CLAIM_ACTIVE",
    };
  }

  const tombRow = await db.get(
    `SELECT telegram_id FROM ${p}deleted_users
     WHERE telegram_id = :uid AND cooldown_until > :nowSec`,
    { ":uid": uid, ":nowSec": nowSec }
  );
  if (tombRow) {
    return {
      ok: false,
      committed: false,
      r33Blocked: true,
      reason: "R33_USER_TOMBSTONED",
      error: "R33_USER_TOMBSTONED",
    };
  }

  const userRow = await db.get(
    `SELECT telegram_id FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": uid }
  );
  if (!userRow) {
    return {
      ok: false,
      committed: false,
      r33Blocked: true,
      reason: "R33_USER_NOT_FOUND",
      error: "R33_USER_NOT_FOUND",
    };
  }

  return {
    ok: false,
    committed: false,
    reason: "PRE_SEND_FENCE_BLOCKED",
    error: "PRE_SEND_FENCE_BLOCKED",
  };
}

export async function ackNotification(
  db,
  { id, claimToken, telegramMessageId = null },
  options = {}
) {
  const p = options.prefix || "";
  const hasExplicitNow = options.nowSec != null && Number.isFinite(Number(options.nowSec));
  const nowVal = hasExplicitNow ? Math.floor(Number(options.nowSec)) : null;
  const parsedMsgId =
    telegramMessageId != null &&
    Number.isSafeInteger(Number(telegramMessageId)) &&
    Number(telegramMessageId) > 0
      ? Number(telegramMessageId)
      : null;

  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'sent',
         processed_at = COALESCE(:nowSec, unixepoch()),
         claim_token = NULL,
         error = NULL,
         telegram_message_id = COALESCE(:msgId, telegram_message_id)
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    {
      ":id": Number(id),
      ":token": String(claimToken),
      ":nowSec": nowVal,
      ":msgId": parsedMsgId,
    }
  );
  return { ok: Number(res?.rowsAffected ?? res?.changes ?? 0) === 1 };
}

/**
 * Releases an item that was claimed in a batch but NEVER passed `markNotificationSendInFlight`
 * (e.g., batch paused due to active maintenance or an earlier 429 rate limit).
 * Restores `attempts` cleanly under strict `claim_token` ownership and refuses to release
 * any item already marked `AMBIGUOUS_DELIVERY_OUTCOME%`.
 */
export async function releaseUnattemptedNotification(
  db,
  { id, claimToken, nextRetryAt = null },
  options = {}
) {
  const p = options.prefix || "";
  const nextR =
    nextRetryAt != null && Number.isFinite(Number(nextRetryAt))
      ? Math.floor(Number(nextRetryAt))
      : null;

  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'pending',
         claim_token = NULL,
         claimed_at = NULL,
         next_retry_at = :nextR,
         attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
         error = NULL
     WHERE id = :id
       AND claim_token = :token
       AND status = 'processing'
       AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%')`,
    {
      ":id": Number(id),
      ":token": String(claimToken),
      ":nextR": nextR,
    }
  );

  const affected = Number(res?.rowsAffected ?? res?.changes ?? 0);
  if (affected !== 1) {
    return { ok: false, released: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }

  return {
    ok: true,
    released: true,
    status: "pending",
    nextRetryAt: nextR,
  };
}

/**
 * Marks a claimed notification as permanently failed (no automatic retries),
 * used for R33 blocks, invalid payloads/media, and permanent Bot API rejections (403/400/404).
 */
export async function markNotificationPermanentFailure(
  db,
  { id, claimToken, errorText = "Permanent delivery failure" },
  options = {}
) {
  const p = options.prefix || "";
  const hasExplicitNow = options.nowSec != null && Number.isFinite(Number(options.nowSec));
  const nowVal = hasExplicitNow ? Math.floor(Number(options.nowSec)) : null;
  const safeErr = sanitizeQueueErrorText(errorText, 240);

  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'failed',
         claim_token = NULL,
         error = :err,
         next_retry_at = NULL,
         processed_at = COALESCE(:nowSec, unixepoch())
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    {
      ":id": Number(id),
      ":token": String(claimToken),
      ":err": safeErr,
      ":nowSec": nowVal,
    }
  );

  if (Number(res?.rowsAffected ?? res?.changes ?? 0) !== 1) {
    return { ok: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }

  return {
    ok: true,
    status: "failed",
    permanent: true,
    error: safeErr,
  };
}

/**
 * Parks a notification whose Telegram Bot API call timed out or returned an ambiguous transport
 * failure AFTER request transmission, preventing blind duplicate re-sends.
 */
export async function recordAmbiguousDelivery(
  db,
  { id, claimToken, errorText = "Telegram transport timeout after dispatch" },
  options = {}
) {
  const p = options.prefix || "";
  const hasExplicitNow = options.nowSec != null && Number.isFinite(Number(options.nowSec));
  const nowVal = hasExplicitNow ? Math.floor(Number(options.nowSec)) : null;
  const cleaned = sanitizeQueueErrorText(errorText, 210);
  const errTag = cleaned.startsWith("AMBIGUOUS_DELIVERY_OUTCOME:")
    ? sanitizeQueueErrorText(cleaned, 240)
    : sanitizeQueueErrorText(`AMBIGUOUS_DELIVERY_OUTCOME: ${cleaned}`, 240);

  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'failed',
         claim_token = NULL,
         error = :err,
         next_retry_at = NULL,
         processed_at = COALESCE(:nowSec, unixepoch())
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    {
      ":id": Number(id),
      ":token": String(claimToken),
      ":err": errTag,
      ":nowSec": nowVal,
    }
  );
  if (Number(res?.rowsAffected ?? res?.changes ?? 0) !== 1) {
    return { ok: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }
  return {
    ok: true,
    status: "failed",
    ambiguousDelivery: true,
    error: errTag,
  };
}

export async function failNotification(
  db,
  { id, claimToken, errorText = "Delivery failed", retryDelaySeconds = 60, ambiguousDelivery = false },
  options = {}
) {
  if (ambiguousDelivery) {
    return await recordAmbiguousDelivery(db, { id, claimToken, errorText }, options);
  }

  const p = options.prefix || "";
  const nowSec = options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const row = await db.get(
    `SELECT id, attempts, max_attempts FROM ${p}notification_queue WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    { ":id": Number(id), ":token": String(claimToken) }
  );
  if (!row) {
    return { ok: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }

  const exhausted = Number(row.attempts) >= Number(row.max_attempts);
  const nextStatus = exhausted ? "failed" : "pending";
  const nextRetry = exhausted ? null : nowSec + Number(retryDelaySeconds);
  const safeErr = sanitizeQueueErrorText(errorText, 240);

  const upd = await db.run(
    `UPDATE ${p}notification_queue
     SET status = :st,
         claim_token = NULL,
         error = :err,
         next_retry_at = :nextR
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    {
      ":st": nextStatus,
      ":err": safeErr,
      ":nextR": nextRetry,
      ":id": Number(id),
      ":token": String(claimToken),
    }
  );
  if (Number(upd?.rowsAffected ?? upd?.changes ?? 0) !== 1) {
    return { ok: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }

  return {
    ok: true,
    status: nextStatus,
    exhausted,
    nextRetryAt: nextRetry,
  };
}
