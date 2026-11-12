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

export async function verifyAndClaimS2sNonce(
  db,
  { nonce, action = "s2s", method = "POST", timestamp, windowSeconds = 300, ttlSeconds = 600 },
  options = {}
) {
  const p = options.prefix || "";
  const cleanNonce = String(nonce || "").trim();
  if (!cleanNonce) {
    return { ok: false, error: "MISSING_NONCE" };
  }

  const nowSec = options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > windowSeconds) {
    return {
      ok: false,
      error: "TIMESTAMP_OUT_OF_WINDOW",
      nowSec,
      receivedTimestamp: ts,
    };
  }

  // Only delete if this exact nonce already expired in the past; avoids pre-insert full-table write lock
  await db.run(
    `DELETE FROM ${p}_s2s_nonces WHERE nonce = :nonce AND expires_at <= :now`,
    { ":nonce": cleanNonce, ":now": nowSec }
  );

  const normAction = `${String(method || "POST").trim().toUpperCase()}:${String(action)}`;

  try {
    await db.run(
      `INSERT INTO ${p}_s2s_nonces (nonce, action, expires_at, created_at)
       VALUES (:nonce, :act, :exp, :now)`,
      {
        ":nonce": cleanNonce,
        ":act": normAction,
        ":exp": nowSec + Math.max(Number(ttlSeconds), Number(windowSeconds) * 2),
        ":now": nowSec,
      }
    );
  } catch (err) {
    const msg = String(err.message || err);
    if (msg.includes("UNIQUE constraint failed") || msg.includes("PRIMARY KEY")) {
      return { ok: false, error: "REPLAY_DETECTED", nonce: cleanNonce };
    }
    throw err;
  }

  // Opportunistic post-claim cleanup of expired nonces
  if (options.pruneExpired !== false) {
    await db.run(
      `DELETE FROM ${p}_s2s_nonces WHERE expires_at <= :now`,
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
 * Atomically claims a batch of notifications for delivery, including automatic recovery of
 * expired `processing` leases (`claimed_at <= nowSec - leaseTimeoutSeconds`).
 * Stale rows that have already exhausted `max_attempts` are transitioned to `status = "failed"`.
 */
export async function claimNotificationBatch(
  db,
  { workerId = "worker", batchSize = 20, leaseTimeoutSeconds = 120 },
  options = {}
) {
  const p = options.prefix || "";
  const nowSec = options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const staleCutoff = nowSec - Math.max(1, Number(leaseTimeoutSeconds) || 120);

  const randHex = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const claimToken = `${workerId}:${nowSec}:${randHex}`;

  // 1. Fail stale processing rows that have already exhausted max_attempts
  const expiredExhausted = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'failed',
         claim_token = NULL,
         error = 'LEASE_EXPIRED_MAX_ATTEMPTS',
         next_retry_at = NULL
     WHERE status = 'processing'
       AND claimed_at IS NOT NULL
       AND claimed_at <= :cutoff
       AND attempts >= max_attempts`,
    { ":cutoff": staleCutoff }
  );

  // 2. Atomically claim eligible pending rows AND recoverable stale processing rows
  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'processing',
         claim_token = :token,
         claimed_at = :now,
         attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM ${p}notification_queue
       WHERE (
         status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= :now)
       ) OR (
         status = 'processing'
         AND claimed_at IS NOT NULL
         AND claimed_at <= :cutoff
         AND attempts < max_attempts
       )
       ORDER BY created_at ASC, id ASC
       LIMIT :lim
     )
     RETURNING *`,
    {
      ":token": claimToken,
      ":now": nowSec,
      ":cutoff": staleCutoff,
      ":lim": Math.max(1, Number(batchSize) || 20),
    }
  );

  const verifiedItems = (res.rows || []).filter(
    (row) => String(row.claim_token) === claimToken && String(row.status) === "processing"
  );

  return {
    claimToken,
    nowSec,
    staleCutoff,
    expiredExhaustedCount: expiredExhausted.rowsAffected || 0,
    items: verifiedItems,
  };
}

export async function ackNotification(db, { id, claimToken }, options = {}) {
  const p = options.prefix || "";
  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'sent',
         processed_at = unixepoch(),
         claim_token = NULL,
         error = NULL
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    { ":id": Number(id), ":token": String(claimToken) }
  );
  return { ok: (res.rowsAffected || 0) === 1 };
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
  const errTag = `AMBIGUOUS_DELIVERY_OUTCOME: ${String(errorText)}`;
  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'failed',
         claim_token = NULL,
         error = :err,
         next_retry_at = NULL,
         processed_at = unixepoch()
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    {
      ":id": Number(id),
      ":token": String(claimToken),
      ":err": errTag,
    }
  );
  if ((res.rowsAffected || 0) !== 1) {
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

  const upd = await db.run(
    `UPDATE ${p}notification_queue
     SET status = :st,
         claim_token = NULL,
         error = :err,
         next_retry_at = :nextR
     WHERE id = :id AND claim_token = :token AND status = 'processing'`,
    {
      ":st": nextStatus,
      ":err": String(errorText),
      ":nextR": nextRetry,
      ":id": Number(id),
      ":token": String(claimToken),
    }
  );
  if ((upd.rowsAffected || 0) !== 1) {
    return { ok: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }

  return {
    ok: true,
    status: nextStatus,
    exhausted,
    nextRetryAt: nextRetry,
  };
}
