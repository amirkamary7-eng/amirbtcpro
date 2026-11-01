// tgcloud/lib/s2s-queue.js
// S2S Nonce Replay Protection (`_s2s_nonces`) & Notification Queue (`notification_queue`)
// for AmirBTC on Telegram Serverless SQLite.

export async function verifyAndClaimS2sNonce(
  db,
  { nonce, action = "s2s", timestamp, windowSeconds = 300, ttlSeconds = 600 },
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

  await db.run(
    `DELETE FROM ${p}_s2s_nonces WHERE expires_at < :now`,
    { ":now": nowSec }
  );

  try {
    await db.run(
      `INSERT INTO ${p}_s2s_nonces (nonce, action, expires_at, created_at)
       VALUES (:nonce, :act, :exp, :now)`,
      {
        ":nonce": cleanNonce,
        ":act": String(action),
        ":exp": nowSec + Number(ttlSeconds),
        ":now": nowSec,
      }
    );
    return { ok: true, nonce: cleanNonce };
  } catch (err) {
    const msg = String(err.message || err);
    if (msg.includes("UNIQUE constraint failed") || msg.includes("PRIMARY KEY")) {
      return { ok: false, error: "REPLAY_DETECTED", nonce: cleanNonce };
    }
    throw err;
  }
}

export async function enqueueNotification(
  db,
  { userId, type = "general", message, dedupKey = null, channel = "mini_app", priority = "medium", maxAttempts = 3, nextRetryAt = null },
  options = {}
) {
  const p = options.prefix || "";
  const uid = String(userId);
  const notifId = dedupKey ? String(dedupKey).trim() : `notif:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  const payloadStr = JSON.stringify({ type, message: String(message || "") });

  const res = await db.run(
    `INSERT OR IGNORE INTO ${p}notification_queue
     (notification_id, user_id, channel, priority, status, attempts, max_attempts, next_retry_at, payload, created_at)
     VALUES (:nid, :uid, :ch, :pri, 'pending', 0, :maxA, :nextR, :pay, unixepoch())
     RETURNING *`,
    {
      ":nid": notifId,
      ":uid": uid,
      ":ch": String(channel),
      ":pri": String(priority),
      ":maxA": Number(maxAttempts),
      ":nextR": nextRetryAt != null ? Number(nextRetryAt) : null,
      ":pay": payloadStr,
    }
  );

  if (res.rows && res.rows.length > 0) {
    return { ok: true, deduplicated: false, item: res.rows[0] };
  }

  const existing = await db.get(
    `SELECT * FROM ${p}notification_queue WHERE notification_id = :nid AND user_id = :uid`,
    { ":nid": notifId, ":uid": uid }
  );
  return { ok: true, deduplicated: true, item: existing };
}

export async function claimNotificationBatch(
  db,
  { workerId = "worker", batchSize = 20 },
  options = {}
) {
  const p = options.prefix || "";
  const randHex = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const claimToken = `${workerId}:${Date.now()}:${randHex}`;

  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'processing',
         claim_token = :token,
         claimed_at = unixepoch(),
         attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM ${p}notification_queue
       WHERE status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= unixepoch())
       ORDER BY created_at ASC, id ASC
       LIMIT :lim
     )
     RETURNING *`,
    {
      ":token": claimToken,
      ":lim": Math.max(1, Number(batchSize) || 20),
    }
  );

  return {
    claimToken,
    items: res.rows || [],
  };
}

export async function ackNotification(db, { id, claimToken }, options = {}) {
  const p = options.prefix || "";
  const res = await db.run(
    `UPDATE ${p}notification_queue
     SET status = 'sent',
         processed_at = unixepoch(),
         error = NULL
     WHERE id = :id AND claim_token = :token`,
    { ":id": Number(id), ":token": String(claimToken) }
  );
  return { ok: (res.rowsAffected || 0) === 1 };
}

export async function failNotification(
  db,
  { id, claimToken, errorText = "Delivery failed", retryDelaySeconds = 60 },
  options = {}
) {
  const p = options.prefix || "";
  const row = await db.get(
    `SELECT id, attempts, max_attempts FROM ${p}notification_queue WHERE id = :id AND claim_token = :token`,
    { ":id": Number(id), ":token": String(claimToken) }
  );
  if (!row) {
    return { ok: false, error: "NOTIFICATION_CLAIM_MISMATCH" };
  }

  const exhausted = Number(row.attempts) >= Number(row.max_attempts);
  const nextStatus = exhausted ? "failed" : "pending";
  const nextRetry = exhausted ? null : Math.floor(Date.now() / 1000) + Number(retryDelaySeconds);

  await db.run(
    `UPDATE ${p}notification_queue
     SET status = :st,
         claim_token = NULL,
         error = :err,
         next_retry_at = :nextR
     WHERE id = :id`,
    {
      ":st": nextStatus,
      ":err": String(errorText),
      ":nextR": nextRetry,
      ":id": Number(id),
    }
  );

  return {
    ok: true,
    status: nextStatus,
    exhausted,
    nextRetryAt: nextRetry,
  };
}
