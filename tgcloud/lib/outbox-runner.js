// ============================================================================
// Batch 3B / Phase 2B — Native Telegram Serverless Outbox Runner
// File: tgcloud/lib/outbox-runner.js
// ============================================================================
// Pure V8-isolate compatible helper for bounded opportunistic outbox dispatch
// and sanitized admin drain reporting over `notification_queue`:
// - Zero Node.js built-ins, zero `process.env`, zero `Buffer`, zero npm imports.
// - Always enforces `createPublicDbProxy(db)` so outbox execution never touches
//   `_system_secrets`, `_s2s_nonces`, `_immutable_guard`, or `sqlite_master`.
// - Fast-path read check avoids write locks and Bot API calls when queue is empty.
// - Preserves all Batch 3A invariants (`claimNotificationBatch`, atomic
//   `SEND_IN_FLIGHT` commit point, R33 fences, maintenance locks, and
//   `AMBIGUOUS_DELIVERY_OUTCOME` quarantine).
// - Sanitizes all returned summaries to aggregate counters only (zero user IDs,
//   zero chat IDs, zero message bodies, zero claim tokens, zero raw errors).
// ============================================================================

import { api as nativeApi } from "sdk/api";
import { createPublicDbProxy } from "./secrets-vault.js";
import { dispatchNotificationBatch } from "./notification-dispatcher.js";

export const OPPORTUNISTIC_DRAIN_DEFAULT_BATCH_SIZE = 3;
export const OPPORTUNISTIC_DRAIN_MAX_BATCH_SIZE = 5;
export const OPPORTUNISTIC_DRAIN_LEASE_SECONDS = 120;
export const OPPORTUNISTIC_DRAIN_SEND_TIMEOUT_MS = 4000;

export const ADMIN_DRAIN_DEFAULT_BATCH_SIZE = 10;
export const ADMIN_DRAIN_MAX_BATCH_SIZE = 20;
export const ADMIN_DRAIN_DEFAULT_LEASE_SECONDS = 120;
export const ADMIN_DRAIN_MIN_LEASE_SECONDS = 15;
export const ADMIN_DRAIN_MAX_LEASE_SECONDS = 300;
export const ADMIN_DRAIN_SEND_TIMEOUT_MS = 6000;

export const OUTBOX_DRAIN_REQUIRED_PERMISSION = "broadcast";

/**
 * Explicit allowlist of platform-authenticated Mini App RPC routes permitted to
 * trigger bounded opportunistic outbox drain after a successful primary response.
 * Bulk enqueue routes (`/api/admin/notifications/broadcasts*`,
 * `/api/admin/advertisements/messages/*\/send`) and unauthenticated public routes
 * are intentionally excluded.
 */
export const OPPORTUNISTIC_RPC_TRIGGER_ROUTES = Object.freeze([
  Object.freeze({ method: "POST", pathname: "/api/sessions/heartbeat" }),
  Object.freeze({ method: "GET", pathname: "/api/users/bootstrap" }),
  Object.freeze({ method: "GET", pathname: "/api/notifications/platform/unread-count" }),
  Object.freeze({ method: "GET", pathname: "/api/notifications/platform/list" }),
  Object.freeze({ method: "GET", pathname: "/api/notifications/unread-count" }),
]);

const SAFE_ERROR_CODES = Object.freeze(
  new Set([
    "UNSUPPORTED_DISPATCH_CHANNEL",
    "CLOCK_INVALID_RESOLVER",
    "CLOCK_ASYNC_UNSUPPORTED",
    "CLOCK_THREW",
    "CLOCK_INVALID_TYPE",
    "CLOCK_NON_FINITE",
    "CLOCK_NON_POSITIVE",
    "CLOCK_REGRESSION",
    "OPPORTUNISTIC_DRAIN_FAILED",
  ])
);

export function normalizeOutboxPrefix(rawPrefix = "") {
  const prefix = String(rawPrefix ?? "");
  if (prefix === "") return "";
  if (!/^[a-zA-Z0-9_]{1,32}$/.test(prefix)) {
    throw new Error("INVALID_PREFIX: Table prefix contains disallowed characters");
  }
  return prefix;
}

export function isCallableTelegramApiClient(apiClient) {
  return Boolean(
    apiClient &&
      typeof apiClient === "object" &&
      typeof apiClient.sendMessage === "function"
  );
}

function toNonNegativeSafeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function sanitizeWorkerSource(rawSource) {
  const clean = String(rawSource || "native")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]/g, "_")
    .slice(0, 40);
  return clean || "native";
}

function resolveBoundedNowSec(rawNowSec) {
  if (rawNowSec === undefined || rawNowSec === null) {
    return Math.floor(Date.now() / 1000);
  }
  if (typeof rawNowSec !== "number" || !Number.isFinite(rawNowSec)) {
    return null;
  }
  const floored = Math.floor(rawNowSec);
  if (!Number.isSafeInteger(floored) || floored <= 0) {
    return null;
  }
  return floored;
}

/**
 * Produces a strictly sanitized aggregate outbox drain summary.
 * Never exposes `details`, `claimToken`, `user_id`, `chat_id`, `notification_id`,
 * message text, or raw error strings.
 */
export function sanitizeOutboxDrainSummary(rawSummary) {
  const s = rawSummary && typeof rawSummary === "object" ? rawSummary : {};
  const retryAfterRaw = s.rateLimited?.retryAfter;
  const retryAfter =
    typeof retryAfterRaw === "number" &&
    Number.isFinite(retryAfterRaw) &&
    retryAfterRaw > 0
      ? Math.floor(retryAfterRaw)
      : null;

  const rawErrCode = typeof s.error === "string" ? s.error.trim() : null;
  const safeErrorCode = rawErrCode && SAFE_ERROR_CODES.has(rawErrCode)
    ? rawErrCode
    : s.ok === false
      ? "DISPATCH_ERROR"
      : null;

  return {
    ok: Boolean(s.ok),
    skippedMaintenance: Boolean(s.skippedMaintenance),
    channel: "telegram",
    metrics: {
      claimed: toNonNegativeSafeInt(s.claimed),
      sent: toNonNegativeSafeInt(s.sent),
      retried: toNonNegativeSafeInt(s.retried),
      failedPermanent: toNonNegativeSafeInt(s.failedPermanent),
      ambiguous: toNonNegativeSafeInt(s.ambiguous),
      released: toNonNegativeSafeInt(s.released),
      staleAborted: toNonNegativeSafeInt(s.staleAborted),
      expiredAmbiguousQuarantined: toNonNegativeSafeInt(s.expiredAmbiguousQuarantined),
      expiredExhaustedFailed: toNonNegativeSafeInt(s.expiredExhaustedFailed),
    },
    rateLimited: {
      hit: Boolean(s.rateLimited?.hit),
      retryAfter,
    },
    ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
  };
}

/**
 * Cheap read-only check for ready or lease-expired `channel = 'telegram'` work.
 * Prevents unnecessary write locks or dispatch overhead when the outbox is empty.
 */
export async function hasPendingTelegramOutboxWork(
  db,
  prefix = "",
  nowSec = Math.floor(Date.now() / 1000),
  leaseTimeoutSeconds = OPPORTUNISTIC_DRAIN_LEASE_SECONDS
) {
  const p = normalizeOutboxPrefix(prefix);
  const cutoff = nowSec - Math.max(5, Math.floor(Number(leaseTimeoutSeconds) || OPPORTUNISTIC_DRAIN_LEASE_SECONDS));
  const row = await db.get(
    `SELECT 1 AS has_work
     FROM ${p}notification_queue
     WHERE channel = 'telegram'
       AND (
         (
           status = 'pending'
           AND (next_retry_at IS NULL OR next_retry_at <= :now)
         )
         OR (
           status = 'processing'
           AND claimed_at IS NOT NULL
           AND claimed_at <= :cutoff
         )
       )
     LIMIT 1`,
    { ":now": nowSec, ":cutoff": cutoff }
  );
  return Boolean(row && Number(row.has_work) === 1);
}

/**
 * Determines whether a completed Mini App RPC call is permitted to trigger
 * bounded opportunistic outbox drain.
 */
export function shouldTriggerOpportunisticDrainForRpc({
  method,
  pathname,
  status,
  hasVerifiedPlatformUser,
  disableOpportunisticDrain = false,
} = {}) {
  if (disableOpportunisticDrain === true) return false;
  if (hasVerifiedPlatformUser !== true) return false;
  const numericStatus = Number(status);
  if (!Number.isFinite(numericStatus) || numericStatus < 200 || numericStatus >= 400) {
    return false;
  }
  const upperMethod = String(method || "").trim().toUpperCase();
  const cleanPath = String(pathname || "").trim();
  for (const route of OPPORTUNISTIC_RPC_TRIGGER_ROUTES) {
    if (route.method === upperMethod && route.pathname === cleanPath) {
      return true;
    }
  }
  return false;
}

/**
 * Runs a strictly bounded, fail-safe opportunistic Telegram outbox drain.
 * Guaranteed to never throw or fail the caller's primary request path.
 */
export async function runOpportunisticOutboxDrain(db, options = {}) {
  try {
    if (
      !db ||
      typeof db !== "object" ||
      typeof db.get !== "function" ||
      typeof db.all !== "function" ||
      typeof db.run !== "function"
    ) {
      return {
        attempted: false,
        ok: true,
        reason: "DB_UNAVAILABLE",
      };
    }

    const effectiveApi =
      options.apiClient !== undefined ? options.apiClient : nativeApi;
    if (!isCallableTelegramApiClient(effectiveApi)) {
      return {
        attempted: false,
        ok: true,
        reason: "NO_TELEGRAM_API_CLIENT",
      };
    }

    const p = normalizeOutboxPrefix(options.prefix || "");
    const publicDb =
      db.__isRestrictedPublicProxy === true ? db : createPublicDbProxy(db);

    const nowSec = resolveBoundedNowSec(options.nowSec);
    if (nowSec === null) {
      return {
        attempted: false,
        ok: false,
        reason: "INVALID_SERVER_TIME",
      };
    }

    const requestedBatch =
      options.batchSize === undefined || options.batchSize === null
        ? OPPORTUNISTIC_DRAIN_DEFAULT_BATCH_SIZE
        : Number(options.batchSize);
    const batchSize =
      Number.isFinite(requestedBatch) && requestedBatch >= 1
        ? Math.min(OPPORTUNISTIC_DRAIN_MAX_BATCH_SIZE, Math.floor(requestedBatch))
        : OPPORTUNISTIC_DRAIN_DEFAULT_BATCH_SIZE;

    const leaseTimeoutSeconds = Math.max(
      ADMIN_DRAIN_MIN_LEASE_SECONDS,
      Math.min(
        ADMIN_DRAIN_MAX_LEASE_SECONDS,
        Math.floor(Number(options.leaseTimeoutSeconds) || OPPORTUNISTIC_DRAIN_LEASE_SECONDS)
      )
    );

    const sendTimeoutMs = Math.max(
      100,
      Math.min(
        ADMIN_DRAIN_SEND_TIMEOUT_MS,
        Math.floor(Number(options.sendTimeoutMs) || OPPORTUNISTIC_DRAIN_SEND_TIMEOUT_MS)
      )
    );

    const hasWork = await hasPendingTelegramOutboxWork(
      publicDb,
      p,
      nowSec,
      leaseTimeoutSeconds
    );
    if (!hasWork) {
      return {
        attempted: false,
        ok: true,
        reason: "NO_PENDING_WORK",
      };
    }

    const workerId = `opportunistic:${sanitizeWorkerSource(options.source)}`;
    const dispatchOptions = {
      apiClient: effectiveApi,
      prefix: p,
      workerId,
      batchSize,
      leaseTimeoutSeconds,
      sendTimeoutMs,
      channel: "telegram",
      nowSec,
    };
    if (options.InputFileClass) {
      dispatchOptions.InputFileClass = options.InputFileClass;
    }
    if (typeof options.resolveNowSec === "function") {
      dispatchOptions.resolveNowSec = options.resolveNowSec;
    }

    const rawResult = await dispatchNotificationBatch(publicDb, dispatchOptions);
    return {
      attempted: true,
      ...sanitizeOutboxDrainSummary(rawResult),
    };
  } catch {
    return {
      attempted: true,
      ok: false,
      skippedMaintenance: false,
      channel: "telegram",
      errorCode: "OPPORTUNISTIC_DRAIN_FAILED",
      metrics: {
        claimed: 0,
        sent: 0,
        retried: 0,
        failedPermanent: 0,
        ambiguous: 0,
        released: 0,
        staleAborted: 0,
        expiredAmbiguousQuarantined: 0,
        expiredExhaustedFailed: 0,
      },
      rateLimited: {
        hit: false,
        retryAfter: null,
      },
    };
  }
}
