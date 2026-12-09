// tgcloud/lib/bot-dispatcher.js
// Native Telegram Serverless Bot Dispatcher & Durable Update Lifecycle Engine (Phase 3.2.5-2P).
//
// Designed for the isolated V8 Telegram Serverless runtime:
// - Uses native `sdk/db` and `sdk/api` (with dependency injection override via `ctx` for testing).
// - Zero Node.js built-ins, zero `process.env`, zero `Buffer`, zero npm packages.
// - Uses WebCrypto `crypto.getRandomValues` for unique `claim_token` and audit ID generation.
// - Uses Unix Epoch Seconds (`Math.floor(Date.now() / 1000)` / `unixepoch()`) for all timestamps and leases.
// - Enforces strict `rowsAffected === 1` verification on atomic claims, pre-send fencing, and post-send transitions.

import { db as nativeDb } from "sdk/db";
import { api as nativeApi } from "sdk/api";
import { computeSha256Hex } from "./cascades.js";
import {
  resolveRuntimeStagingIdentity,
  isVerifiedStagingVaultIdentity,
} from "./security-boundary.js";
import {
  DEFAULT_REQUIRED_CHANNEL as STAGING_DEFAULT_REQUIRED_CHANNEL,
  TELEGRAM_TEST_WEBAPP_URL,
  normalizeRequiredChannelHandle as normalizeStagingChannelHandle,
  buildChannelJoinUrl,
  validateWebAppUrl,
  resolveStagingConfig,
} from "./staging-config.js";

export const DEFAULT_LEASE_TIMEOUT_SECONDS = 300;
export const DEFAULT_MAX_UPDATE_ATTEMPTS = 3;
export const DEFAULT_SWEEP_BATCH_LIMIT = 25;
export const MAX_SAFE_RETRY_AFTER_SECONDS = 31536000;
export const RATE_LIMIT_RETRY_AFTER_PREFIX = "TELEGRAM_API_RATE_LIMIT:429:retry_after=";
export const DEFAULT_REQUIRED_CHANNEL = STAGING_DEFAULT_REQUIRED_CHANNEL;
export const DEFAULT_WEBAPP_URL = TELEGRAM_TEST_WEBAPP_URL;
export const DEFAULT_MENU_BUTTON_TEXT = "OPEN App";

const AMBIGUOUS_ERROR_PREFIX = "AMBIGUOUS_TELEGRAM_DELIVERY:";
const PERMANENT_ERROR_PREFIX = "TELEGRAM_API_PERMANENT:";
const TRANSIENT_ERROR_PREFIX = "TELEGRAM_API_TRANSIENT:";
const RATE_LIMIT_INVALID_PREFIX = "TELEGRAM_API_RATE_LIMIT_INVALID:";
const DB_ERROR_PREFIX = "DB_ERROR:";

const SEND_IN_FLIGHT_MARKER = "AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT";
const SEND_IN_FLIGHT_EXPIRED_MARKER = "AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT_LEASE_EXPIRED";
const INVALID_LEASE_TIMESTAMP_MARKER = "INVALID_PROCESSING_LEASE_TIMESTAMP";
const MAX_ATTEMPTS_AFTER_EXPIRY_MARKER = "MAX_ATTEMPTS_EXHAUSTED_AFTER_LEASE_EXPIRY";
const PROCESSING_LEASE_EXPIRED_MARKER = "PROCESSING_LEASE_EXPIRED";

/**
 * Generates a cryptographically random hex string of `byteLength` bytes using WebCrypto.
 */
function generateRandomHex(byteLength = 16) {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("WEBCRYPTO_UNAVAILABLE: crypto.getRandomValues is required");
  }
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Generates a cryptographically random hex token using standard WebCrypto `crypto.getRandomValues`.
 * Does not rely on `crypto.randomUUID` or Node.js `crypto`.
 */
export function generateClaimToken(nowSec = Math.floor(Date.now() / 1000)) {
  return `claim:${nowSec}:${generateRandomHex(16)}`;
}

/**
 * Sanitizes error messages before storing in `telegram_updates.error` so no tokens,
 * secrets, PATs, or sensitive credentials are ever persisted or leaked.
 */
export function sanitizeErrorMessage(err, maxLen = 240) {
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
  return redacted.slice(0, maxLen);
}

/**
 * Determines whether a Telegram API failure has an ambiguous delivery outcome
 * (e.g. any HTTP 5xx [500/502/503/504] even with structured JSON, network timeout,
 * connection reset, abort, or socket hang up).
 */
export function isAmbiguousTelegramError(err) {
  if (!err) return false;
  if (err.ambiguousDelivery === true) return true;
  const code = Number(err.code ?? err.error_code ?? err.status ?? 0);
  if (code >= 500 && code < 600) return true;
  const msg = String(err.description || err.message || err).toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("gateway timeout") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("internal server error") ||
    msg.includes("aborted") ||
    msg.includes("network error") ||
    msg.includes("fetch failed") ||
    msg.includes("socket hang up") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("ambiguous")
  );
}

/**
 * Determines whether a structured 400/403/404 Telegram error represents a permanent
 * user/target rejection (e.g. bot blocked by user, user deactivated, chat not found)
 * vs. a bot/channel configuration or permission error.
 */
export function isPermanentUserOrTargetTelegramError(code, description) {
  const numCode = Number(code || 0);
  const desc = String(description || "").toLowerCase();

  if (numCode === 404 && !desc.includes("method not found")) {
    return true;
  }

  if (numCode === 400 || numCode === 403) {
    // Bot/channel permission & configuration errors are NOT permanent user rejections
    if (
      desc.includes("have no rights to send a message") ||
      desc.includes("not enough rights") ||
      desc.includes("chat_write_forbidden") ||
      desc.includes("chat_admin_required") ||
      desc.includes("need administrator rights") ||
      desc.includes("bot is not a member of the") ||
      desc.includes("topic_closed") ||
      desc.includes("forum_closed")
    ) {
      return false;
    }

    if (
      desc.includes("bot was blocked by the user") ||
      desc.includes("user is deactivated") ||
      desc.includes("chat not found") ||
      desc.includes("peer_id_invalid") ||
      desc.includes("user_id_invalid") ||
      desc.includes("can't initiate conversation with a user") ||
      desc.includes("bot can't send messages to bots") ||
      desc.includes("chat_id is empty") ||
      desc.includes("group chat was upgraded to a supergroup chat")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Parses and validates a Telegram 429 `retry_after` value without ever shortening valid values.
 * Returns `{ valid: true, retryAfter: number }` for safe positive integers in `[1, 31536000]`,
 * or `{ valid: false, reason: string }` for missing, zero, negative, non-integer, or excessive values.
 */
export function parseTelegramRetryAfter(rawRetryAfter) {
  if (rawRetryAfter === undefined || rawRetryAfter === null) {
    return { valid: false, reason: "missing_retry_after" };
  }
  if (typeof rawRetryAfter !== "number" || !Number.isFinite(rawRetryAfter) || !Number.isSafeInteger(rawRetryAfter)) {
    return { valid: false, reason: "malformed_retry_after" };
  }
  if (rawRetryAfter <= 0) {
    return { valid: false, reason: "non_positive_retry_after" };
  }
  if (rawRetryAfter > MAX_SAFE_RETRY_AFTER_SECONDS) {
    return { valid: false, reason: `excessive_retry_after_${rawRetryAfter}` };
  }
  return { valid: true, retryAfter: rawRetryAfter };
}

/**
 * Method-aware classifier for side-effecting Telegram Bot API calls (`sendMessage`,
 * `answerCallbackQuery`, `editMessageReplyMarkup`).
 */
export function classifyTelegramApiError(err, method, options = {}) {
  const priorSideEffectExecuted = Boolean(options.priorSideEffectExecuted);
  const code = Number(err?.code ?? err?.error_code ?? err?.status ?? 0) || 0;
  const rawDesc = String(err?.description ?? err?.message ?? err ?? "unknown error");
  const descLower = rawDesc.toLowerCase();
  const safeDesc = sanitizeErrorMessage(rawDesc, 180);

  // 1. Benign deterministic 400s on answerCallbackQuery (stale callback query ID)
  if (
    method === "answerCallbackQuery" &&
    code === 400 &&
    (descLower.includes("query is too old") ||
      descLower.includes("response timeout expired") ||
      descLower.includes("query id is invalid"))
  ) {
    return {
      benignNoOp: true,
      failureCategory: null,
      formattedError: null,
      reason: "STALE_CALLBACK_QUERY_IGNORED",
    };
  }

  // 2. Benign deterministic 400s on editMessageReplyMarkup (markup already cleared or message uneditable)
  if (
    method === "editMessageReplyMarkup" &&
    code === 400 &&
    (descLower.includes("message is not modified") ||
      descLower.includes("message to edit not found") ||
      descLower.includes("message can't be edited") ||
      descLower.includes("message_id_invalid"))
  ) {
    return {
      benignNoOp: true,
      messageAlreadyModified: descLower.includes("message is not modified"),
      failureCategory: null,
      formattedError: null,
      reason: "BENIGN_MARKUP_EDIT_IGNORED",
    };
  }

  // 3. Any non-benign failure AFTER a prior side effect in the same attempt is quarantined
  // as partial-side-effect ambiguity so completed side effects are never repeated.
  if (priorSideEffectExecuted) {
    let detailSuffix = safeDesc;
    if (code === 429) {
      const parsed429 = parseTelegramRetryAfter(err?.parameters?.retry_after ?? err?.retry_after);
      detailSuffix = parsed429.valid
        ? `retry_after=${parsed429.retryAfter}`
        : `${parsed429.reason}`;
    }
    return {
      benignNoOp: false,
      ambiguousDelivery: true,
      failureCategory: "TELEGRAM_API_AMBIGUOUS",
      formattedError: `${AMBIGUOUS_ERROR_PREFIX}PARTIAL_SIDE_EFFECT:${method}:${code || "ERR"}:${detailSuffix}`,
    };
  }

  // 4. All HTTP 5xx (500/502/503/504, even with structured JSON), timeouts, and network errors
  if (isAmbiguousTelegramError(err)) {
    const is5xx = code >= 500 && code < 600;
    const isTimeout =
      code === 504 ||
      descLower.includes("timeout") ||
      descLower.includes("timed out") ||
      descLower.includes("etimedout") ||
      descLower.includes("aborted");
    const subtype = is5xx ? "HTTP_5XX" : isTimeout ? "TIMEOUT" : "NETWORK";
    return {
      benignNoOp: false,
      ambiguousDelivery: true,
      failureCategory: "TELEGRAM_API_AMBIGUOUS",
      formattedError: `${AMBIGUOUS_ERROR_PREFIX}${subtype}:${method}:${code || "NET"}:${safeDesc}`,
    };
  }

  // 5. HTTP 429 Too Many Requests before any side effect executed
  if (code === 429) {
    const parsed = parseTelegramRetryAfter(err?.parameters?.retry_after ?? err?.retry_after);
    if (parsed.valid) {
      return {
        benignNoOp: false,
        ambiguousDelivery: false,
        failureCategory: "TELEGRAM_API_RATE_LIMIT",
        retryAfter: parsed.retryAfter,
        formattedError: `${RATE_LIMIT_RETRY_AFTER_PREFIX}${parsed.retryAfter}:${method}`,
      };
    }
    return {
      benignNoOp: false,
      ambiguousDelivery: false,
      failureCategory: "TELEGRAM_API_RATE_LIMIT_INVALID",
      formattedError: `${RATE_LIMIT_INVALID_PREFIX}429:${parsed.reason}:${method}`,
    };
  }

  // 6. Permanent user/target rejection (400/403/404 blocked, deactivated, chat not found)
  if (isPermanentUserOrTargetTelegramError(code, rawDesc)) {
    return {
      benignNoOp: false,
      ambiguousDelivery: false,
      failureCategory: "TELEGRAM_API_PERMANENT",
      formattedError: `${PERMANENT_ERROR_PREFIX}${method}:${code || 400}:${safeDesc}`,
    };
  }

  // 7. Deterministic bot/channel permission or configuration error (retryable up to maxAttempts)
  return {
    benignNoOp: false,
    ambiguousDelivery: false,
    failureCategory: "TELEGRAM_API_REJECTED",
    formattedError: `${TRANSIENT_ERROR_PREFIX}${method}:${code || 400}:${safeDesc}`,
  };
}

/**
 * Validates that an SQLite `db.run` result explicitly confirms `rowsAffected === 1`.
 * Never falls back to synthetic defaults when `rowsAffected` is missing or non-numeric.
 */
export function hasVerifiedSingleRowAffected(runResult) {
  if (!runResult || typeof runResult !== "object") {
    return { verified: false, count: null };
  }
  if (typeof runResult.rowsAffected !== "number" || !Number.isInteger(runResult.rowsAffected)) {
    return { verified: false, count: null };
  }
  return {
    verified: true,
    count: runResult.rowsAffected,
  };
}

/**
 * Normalizes a native handler `(payload, ctx)` invocation into a canonical update descriptor:
 * `{ updateId, updateType, userId, user, message, callbackQuery, rawUpdate }`.
 *
 * Security Invariants:
 * - User identity is extracted ONLY from `message.from` (for messages) or `callback_query.from` (for callbacks).
 * - Arbitrary `payload.user_id`, `payload.telegram_id`, or `ctx.user` fields are ignored to prevent identity spoofing.
 * - Cross-type payloads (e.g. passing a `callback_query` into `message.js`) are rejected when `expectedType` is set.
 */
export function normalizeTelegramUpdate(payload, ctx = {}, expectedType = null) {
  let root = payload;
  if (typeof root === "string") {
    try {
      root = JSON.parse(root);
    } catch {
      return { ok: false, code: "INVALID_JSON_PAYLOAD", message: "Update payload is not valid JSON" };
    }
  }

  if (root && typeof root === "object" && !Array.isArray(root)) {
    if (
      root.update_id === undefined &&
      root.message === undefined &&
      root.callback_query === undefined &&
      root.body &&
      typeof root.body === "object"
    ) {
      root = root.body;
    }
  }

  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return { ok: false, code: "EMPTY_OR_INVALID_PAYLOAD", message: "Update payload must be a JSON object" };
  }

  let updateType = null;
  let messageObj = null;
  let callbackQueryObj = null;

  if (root.callback_query && typeof root.callback_query === "object") {
    // Standard wrapped envelope: { update_id, callback_query: { ... } }
    callbackQueryObj = root.callback_query;
    updateType = "callback_query";
  } else if (root.message && typeof root.message === "object" && root.id === undefined) {
    // Standard wrapped envelope: { update_id, message: { ... } }
    messageObj = root.message;
    updateType = "message";
  } else if (
    (expectedType === "callback_query" || expectedType === null) &&
    root.id !== undefined &&
    root.from &&
    typeof root.from === "object"
  ) {
    // Unwrapped CallbackQuery payload (Official Telegram Serverless handlers/callback_query contract)
    callbackQueryObj = root;
    updateType = "callback_query";
  } else if (
    (expectedType === "message" || expectedType === null) &&
    root.message_id !== undefined &&
    root.chat &&
    typeof root.chat === "object"
  ) {
    // Unwrapped Message payload (Official Telegram Serverless handlers/message contract)
    messageObj = root;
    updateType = "message";
  }

  if (expectedType === "message" && updateType !== "message") {
    return {
      ok: false,
      code: "HANDLER_TYPE_MISMATCH",
      message: "Native message handler only accepts message updates",
    };
  }
  if (expectedType === "callback_query" && updateType !== "callback_query") {
    return {
      ok: false,
      code: "HANDLER_TYPE_MISMATCH",
      message: "Native callback_query handler only accepts callback_query updates",
    };
  }
  if (!updateType) {
    return {
      ok: false,
      code: "UNSUPPORTED_UPDATE_TYPE",
      message: "Only message and callback_query updates are supported",
    };
  }

  const fromUser = messageObj ? messageObj.from : callbackQueryObj.from;

  const rawUpdateId = ctx?.update?.update_id ?? root.update_id ?? ctx?.update_id;
  const updateId = Number(rawUpdateId);
  if (!Number.isSafeInteger(updateId) || updateId <= 0) {
    return {
      ok: false,
      code: "INVALID_UPDATE_ID",
      message: "A positive integer update_id is required for durable deduplication",
    };
  }

  if (!fromUser || typeof fromUser !== "object") {
    return {
      ok: false,
      code: "MISSING_SENDER_IDENTITY",
      message: "Verified Telegram sender (from) is missing from update",
    };
  }

  if (fromUser.is_bot === true) {
    return {
      ok: false,
      code: "BOT_SENDER_IGNORED",
      message: "Updates originating from bot accounts are ignored",
    };
  }

  const userIdStr = String(fromUser.id ?? "").trim();
  if (!/^\d+$/.test(userIdStr)) {
    return {
      ok: false,
      code: "INVALID_SENDER_ID",
      message: "Sender Telegram ID must be a positive numeric identifier",
    };
  }

  if (updateType === "message") {
    const chatId = messageObj.chat?.id;
    if (chatId === undefined || chatId === null || String(chatId).trim() === "") {
      return {
        ok: false,
        code: "MISSING_CHAT_ID",
        message: "Message update is missing message.chat.id",
      };
    }
  } else if (updateType === "callback_query") {
    const cbId = callbackQueryObj.id;
    if (cbId === undefined || cbId === null || String(cbId).trim() === "") {
      return {
        ok: false,
        code: "MISSING_CALLBACK_ID",
        message: "Callback query update is missing callback_query.id",
      };
    }
  }

  const canonicalUpdate = {
    update_id: updateId,
    ...(messageObj ? { message: messageObj } : {}),
    ...(callbackQueryObj ? { callback_query: callbackQueryObj } : {}),
  };

  return {
    ok: true,
    updateId,
    updateType,
    userId: userIdStr,
    user: {
      id: userIdStr,
      username: fromUser.username ? String(fromUser.username).trim() : null,
      first_name: fromUser.first_name ? String(fromUser.first_name).trim() : "",
      last_name: fromUser.last_name ? String(fromUser.last_name).trim() : null,
      language_code: fromUser.language_code === "en" ? "en" : "fa",
      is_premium: Boolean(fromUser.is_premium),
    },
    message: messageObj,
    callbackQuery: callbackQueryObj,
    rawUpdate: canonicalUpdate,
  };
}

/**
 * Conservative two-step bounded sweep for expired or invalid-timestamp `processing` rows:
 * - Step 1 bounds the result count (`LIMIT 25`).
 * - Step 2 bounds rows updated (`<= 25` primary-key lookups via `WHERE update_id IN (...)`).
 * - Note: Target Telegram Serverless SQLite query-planner scan cost (`rows examined` in Step 1)
 *   is UNVERIFIED without target-runtime `EXPLAIN QUERY PLAN` evidence.
 * - Preserves `claim_token` and `claimed_at` ONLY when `error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT'`
 *   so that late Worker A completion can resolve its own exact lease while preventing any other worker
 *   or operator from reclaiming or resetting the ambiguous in-flight row.
 */
export async function sweepExpiredUnclaimableProcessingRows(
  db,
  p,
  nowSec,
  leaseTimeoutSeconds = DEFAULT_LEASE_TIMEOUT_SECONDS,
  maxAttempts = DEFAULT_MAX_UPDATE_ATTEMPTS,
  batchLimit = DEFAULT_SWEEP_BATCH_LIMIT
) {
  const cutoff = nowSec - Math.max(1, leaseTimeoutSeconds);
  const limit = Math.max(1, Math.min(100, Number(batchLimit) || DEFAULT_SWEEP_BATCH_LIMIT));

  const candidates = await db.all(
    `SELECT update_id
     FROM ${p}telegram_updates
     WHERE status = 'processing'
       AND (
         claimed_at IS NULL
         OR typeof(claimed_at) != 'integer'
         OR claimed_at <= :cutoff
       )
     ORDER BY
       CASE WHEN typeof(claimed_at) = 'integer' AND claimed_at > 0 THEN 1 ELSE 0 END ASC,
       claimed_at ASC,
       update_id ASC
     LIMIT ${limit}`,
    { ":cutoff": cutoff }
  );

  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { swept: 0, candidateCount: 0 };
  }

  const params = {
    ":now": nowSec,
    ":cutoff": cutoff,
    ":maxAttempts": maxAttempts,
  };
  const placeholders = [];
  for (let i = 0; i < candidates.length; i++) {
    const key = `:id${i}`;
    placeholders.push(key);
    params[key] = Number(candidates[i].update_id);
  }

  const res = await db.run(
    `UPDATE ${p}telegram_updates
     SET status = 'failed',
         claim_token = CASE
           WHEN error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT' THEN claim_token
           ELSE NULL
         END,
         claimed_at = CASE
           WHEN error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT' THEN claimed_at
           ELSE NULL
         END,
         error = CASE
           WHEN error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT'
             THEN 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT_LEASE_EXPIRED'
           WHEN claimed_at IS NULL OR typeof(claimed_at) != 'integer' OR claimed_at <= 0
             THEN 'INVALID_PROCESSING_LEASE_TIMESTAMP'
           WHEN attempts >= :maxAttempts
             THEN 'MAX_ATTEMPTS_EXHAUSTED_AFTER_LEASE_EXPIRY'
           ELSE 'PROCESSING_LEASE_EXPIRED'
         END,
         updated_at = :now
     WHERE update_id IN (${placeholders.join(", ")})
       AND status = 'processing'
       AND (
         claimed_at IS NULL
         OR typeof(claimed_at) != 'integer'
         OR claimed_at <= :cutoff
       )`,
    params
  );

  return {
    swept: Number(res?.rowsAffected ?? 0),
    candidateCount: candidates.length,
  };
}

/**
 * Checks whether the current execution still holds an active, unexpired `claim_token` on `telegram_updates`.
 */
async function verifyActiveClaimOwnership(
  db,
  p,
  updateId,
  claimToken,
  nowSec,
  leaseTimeoutSeconds = DEFAULT_LEASE_TIMEOUT_SECONDS
) {
  const cutoff = nowSec - Math.max(1, leaseTimeoutSeconds);
  const row = await db.get(
    `SELECT status, claim_token, claimed_at, attempts, error FROM ${p}telegram_updates WHERE update_id = :uid`,
    { ":uid": updateId }
  );
  if (
    !row ||
    row.status !== "processing" ||
    row.claim_token !== claimToken ||
    typeof row.claimed_at !== "number" ||
    !Number.isInteger(row.claimed_at) ||
    row.claimed_at <= 0 ||
    row.claimed_at <= cutoff
  ) {
    return { owned: false, row: row || null };
  }
  return { owned: true, row };
}

/**
 * Atomically verifies active ownership + unexpired lease and persists `AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT`
 * immediately before transmitting any mutating Telegram Bot API request.
 */
async function acquirePreSendFence(
  db,
  p,
  updateId,
  claimToken,
  checkNowSec,
  leaseTimeoutSeconds = DEFAULT_LEASE_TIMEOUT_SECONDS
) {
  const cutoff = checkNowSec - Math.max(1, leaseTimeoutSeconds);
  const fenceRes = await db.run(
    `UPDATE ${p}telegram_updates
     SET error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT',
        updated_at = :now
     WHERE update_id = :uid
       AND status = 'processing'
       AND claim_token = :token
       AND claimed_at IS NOT NULL
       AND typeof(claimed_at) = 'integer'
       AND claimed_at > 0
       AND claimed_at > :cutoff`,
    {
      ":now": checkNowSec,
      ":uid": updateId,
      ":token": claimToken,
      ":cutoff": cutoff,
    }
  );
  const check = hasVerifiedSingleRowAffected(fenceRes);
  return check.verified && check.count === 1;
}

/**
 * Upserts the authenticated Telegram user in `${p}users` following Phase 1/2/3.2.5-2P schema conventions:
 * - Persists `created_by_update_id = :updateId` when inserting a new user row.
 * - Never overwrites `created_by_update_id` on subsequent conflict updates.
 * - Returns `{ userRow, isNewUser, isEligibleForStartReferral }` where `isEligibleForStartReferral`
 *   remains true on retry attempts of the original `update_id` that created the user.
 */
async function upsertTelegramUser(db, p, user, nowSec, updateId) {
  const existing = await db.get(
    `SELECT telegram_id, channel_joined, created_by_update_id FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": user.id }
  );
  const isNewUser = !existing;

  const upsertRes = await db.run(
    `INSERT INTO ${p}users (telegram_id, username, first_name, last_name, lang, last_active_at, bot_joined_at, is_premium, created_at, updated_at, created_by_update_id)
     SELECT :uid, :un, :fn, :ln, :lang, :now, :now, :prem, :now, :now, :createdByUpdateId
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
           OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :now
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM ${p}app_content l
       WHERE l.id = 'ledger_maintenance_lock'
         AND UPPER(l.title) = 'LOCKED'
         AND (
           json_valid(l.sections) = 0
           OR json_extract(l.sections, '$.expires_at') IS NULL
           OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :now
         )
     )
     ON CONFLICT(telegram_id) DO UPDATE SET
       username = COALESCE(:un, ${p}users.username),
       first_name = COALESCE(:fn, ${p}users.first_name),
       last_name = COALESCE(:ln, ${p}users.last_name),
       last_active_at = :now,
       bot_joined_at = COALESCE(${p}users.bot_joined_at, :now),
       is_premium = :prem,
       updated_at = :now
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
           OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :now
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM ${p}app_content l
       WHERE l.id = 'ledger_maintenance_lock'
         AND UPPER(l.title) = 'LOCKED'
         AND (
           json_valid(l.sections) = 0
           OR json_extract(l.sections, '$.expires_at') IS NULL
           OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :now
         )
     )`,
    {
      ":uid": user.id,
      ":un": user.username,
      ":fn": user.first_name,
      ":ln": user.last_name,
      ":lang": user.language_code,
      ":now": nowSec,
      ":prem": user.is_premium ? 1 : 0,
      ":createdByUpdateId": updateId,
    }
  );
  if (Number(upsertRes?.rowsAffected ?? upsertRes?.changes ?? 0) === 0) {
    throw new Error("USER_UPSERT_FENCED: Active deletion claim or ledger maintenance lock blocked user upsert");
  }

  const userRow = await db.get(
    `SELECT telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, created_at, updated_at, created_by_update_id
     FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": user.id }
  );

  const isEligibleForStartReferral =
    isNewUser || Number(userRow?.created_by_update_id) === Number(updateId);

  return { userRow, isNewUser, isEligibleForStartReferral };
}

/**
 * Attributes a `/start ref_<inviterId>` referral using Phase 1/2 anti-abuse rules and retry idempotency:
 * - Rejects self-referral (`inviterId === userId`).
 * - Preserves attribution across retries of the creating `update_id` (`isEligibleForStartReferral`).
 * - Requires inviter to exist in `users`.
 * - Rejects deleted/tombstoned accounts (`deleted_users`) and active deletion claims / maintenance locks for both users.
 * - Rejects previously claimed reciprocal/historical pairs (`claimed_referral_pairs` SHA-256 hash).
 * - Avoids broad `INSERT OR IGNORE` by catching only unique constraint conflicts on `referrals.invitee_id`.
 */
async function attributeStartReferralIfEligible(
  db,
  p,
  userId,
  startParam,
  isEligibleForStartReferral,
  nowSec = Math.floor(Date.now() / 1000)
) {
  if (!startParam) return { attributed: false, reason: null };
  const match = /^ref_(\d+)$/i.exec(String(startParam).trim());
  if (!match) return { attributed: false, reason: "INVALID_REF_PARAM" };

  const inviterId = match[1];
  if (inviterId === userId) {
    return { attributed: false, reason: "SELF_REFERRAL_FORBIDDEN" };
  }

  const existingRefForInvitee = await db.get(
    `SELECT id, inviter_id FROM ${p}referrals WHERE invitee_id = :uid`,
    { ":uid": userId }
  );
  if (existingRefForInvitee) {
    if (
      isEligibleForStartReferral &&
      String(existingRefForInvitee.inviter_id) === String(inviterId)
    ) {
      return {
        attributed: true,
        inviterId,
        reason: "ALREADY_ATTRIBUTED_BY_THIS_UPDATE",
        idempotentReplay: true,
      };
    }
    return { attributed: false, reason: "ALREADY_REFERRED" };
  }

  if (!isEligibleForStartReferral) {
    return { attributed: false, reason: "EXISTING_USER" };
  }

  const inviterRow = await db.get(
    `SELECT telegram_id FROM ${p}users WHERE telegram_id = :inv`,
    { ":inv": inviterId }
  );
  if (!inviterRow) {
    return { attributed: false, reason: "INVITER_NOT_FOUND" };
  }

  const tombstone = await db.get(
    `SELECT telegram_id FROM ${p}deleted_users WHERE telegram_id IN (:uid, :inv) AND cooldown_until > :now LIMIT 1`,
    { ":uid": userId, ":inv": inviterId, ":now": nowSec }
  );
  if (tombstone) {
    return { attributed: false, reason: "TOMBSTONE_COOLDOWN" };
  }

  const pairHashForward = await computeSha256Hex(`${inviterId}:${userId}`);
  const pairHashReverse = await computeSha256Hex(`${userId}:${inviterId}`);
  const inviteeHash = await computeSha256Hex(`INVITEE:${userId}`);
  const pairAlreadyClaimed = await db.get(
    `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash IN (:f, :r, :inv) LIMIT 1`,
    { ":f": pairHashForward, ":r": pairHashReverse, ":inv": inviteeHash }
  );
  if (pairAlreadyClaimed) {
    return {
      attributed: false,
      reason: String(pairAlreadyClaimed.pair_hash) === inviteeHash
        ? "INVITEE_ALREADY_REWARDED"
        : "PAIR_ALREADY_CLAIMED",
    };
  }

  const reciprocalExisting = await db.get(
    `SELECT id FROM ${p}referrals WHERE inviter_id = :uid AND invitee_id = :inv LIMIT 1`,
    { ":uid": userId, ":inv": inviterId }
  );
  if (reciprocalExisting) {
    return { attributed: false, reason: "RECIPROCAL_REFERRAL_FORBIDDEN" };
  }

  try {
    const ins = await db.run(
      `INSERT INTO ${p}referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source)
       SELECT :inv, :uid, 0, 0, 'pending', 'bot_start'
       FROM (SELECT 1)
       WHERE EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid)
         AND EXISTS (SELECT 1 FROM ${p}users u2 WHERE u2.telegram_id = :inv)
         AND NOT EXISTS (
           SELECT 1 FROM ${p}app_content c
           WHERE c.id IN ('claim:acct_del:' || :uid, 'claim:acct_del:' || :inv)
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
               OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :now
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM ${p}app_content l
           WHERE l.id = 'ledger_maintenance_lock'
             AND UPPER(l.title) = 'LOCKED'
             AND (
               json_valid(l.sections) = 0
               OR json_extract(l.sections, '$.expires_at') IS NULL
               OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :now
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM ${p}deleted_users d
           WHERE d.telegram_id IN (:uid, :inv)
             AND d.cooldown_until > :now
         )`,
      { ":inv": inviterId, ":uid": userId, ":now": nowSec }
    );
    const check = hasVerifiedSingleRowAffected(ins);
    if (!check.verified || check.count !== 1) {
      return { attributed: false, reason: "REFERRAL_ATTRIBUTION_FENCED" };
    }
    return {
      attributed: true,
      inviterId,
      reason: "ATTRIBUTED",
    };
  } catch (err) {
    const msg = String(err?.message || err);
    if (
      msg.includes("UNIQUE constraint failed") &&
      msg.includes("referrals")
    ) {
      const concurrentRef = await db.get(
        `SELECT id, inviter_id FROM ${p}referrals WHERE invitee_id = :uid`,
        { ":uid": userId }
      );
      if (
        concurrentRef &&
        isEligibleForStartReferral &&
        String(concurrentRef.inviter_id) === String(inviterId)
      ) {
        return {
          attributed: true,
          inviterId,
          reason: "ALREADY_ATTRIBUTED_BY_THIS_UPDATE",
          idempotentReplay: true,
        };
      }
      return { attributed: false, reason: "ALREADY_REFERRED" };
    }
    throw err;
  }
}

/**
 * Invokes a read-only Telegram Bot API query (`getChatMember`) without mutating `SEND_IN_FLIGHT`.
 */
async function callReadOnlyTelegramBotApi(apiClient, method, params) {
  if (!apiClient || typeof apiClient[method] !== "function") {
    throw new Error(`SDK_API_METHOD_MISSING: api.${method} is not available`);
  }
  const res = await apiClient[method](params);
  if (res && typeof res === "object" && res.ok === false) {
    const apiErr = new Error(
      `api.${method} returned ok=false [${res.error_code ?? "?"}]: ${res.description ?? "unknown error"}`
    );
    apiErr.code = res.error_code;
    apiErr.description = res.description;
    apiErr.parameters = res.parameters;
    throw apiErr;
  }
  return res;
}

/**
 * Invokes a side-effecting Telegram Bot API method (`sendMessage`, `answerCallbackQuery`,
 * `editMessageReplyMarkup`) after enforcing pre-send lease fencing and writing the
 * `AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT` marker.
 */
async function invokeFencedTelegramSideEffect({
  db,
  apiClient,
  p,
  updateId,
  claimToken,
  nowSec,
  leaseTimeoutSeconds,
  method,
  params,
  state,
  options,
}) {
  const preSendNowSec =
    options?.preSendNowSec !== undefined
      ? Number(options.preSendNowSec)
      : nowSec;

  const fenceAcquired = await acquirePreSendFence(
    db,
    p,
    updateId,
    claimToken,
    preSendNowSec,
    leaseTimeoutSeconds
  );

  if (!fenceAcquired) {
    if (state.priorSideEffectExecuted) {
      const partialLeaseErr = new Error(
        "LEASE_EXPIRED_AFTER_PARTIAL_SIDE_EFFECT: Lease lost before subsequent Telegram call"
      );
      partialLeaseErr.failureCategory = "TELEGRAM_API_AMBIGUOUS";
      partialLeaseErr.formattedError = `${AMBIGUOUS_ERROR_PREFIX}PARTIAL_SIDE_EFFECT:${method}:LEASE_LOST`;
      throw partialLeaseErr;
    }
    const staleErr = new Error(
      "STALE_WORKER_ABORTED_BEFORE_SEND: Claim ownership or lease lost before Telegram API call"
    );
    staleErr.failureCategory = "STALE_CLAIM_LOST";
    throw staleErr;
  }

  if (typeof options?.onDuringSend === "function") {
    await options.onDuringSend({ updateId, claimToken, method, params, nowSec: preSendNowSec });
  }

  if (!apiClient || typeof apiClient[method] !== "function") {
    const missingErr = new Error(`SDK_API_METHOD_MISSING: api.${method} is not available`);
    const classified = classifyTelegramApiError(missingErr, method, {
      priorSideEffectExecuted: state.priorSideEffectExecuted,
    });
    missingErr.failureCategory = classified.failureCategory;
    missingErr.formattedError = classified.formattedError;
    throw missingErr;
  }

  try {
    const res = await apiClient[method](params);
    if (res && typeof res === "object" && res.ok === false) {
      const envErr = new Error(
        `api.${method} returned ok=false [${res.error_code ?? "?"}]: ${res.description ?? "unknown error"}`
      );
      envErr.code = res.error_code;
      envErr.description = res.description;
      envErr.parameters = res.parameters;
      throw envErr;
    }
    state.priorSideEffectExecuted = true;
    return { ok: true, result: res, benignNoOp: false };
  } catch (rawErr) {
    const classified = classifyTelegramApiError(rawErr, method, {
      priorSideEffectExecuted: state.priorSideEffectExecuted,
    });

    if (classified.benignNoOp) {
      if (method === "editMessageReplyMarkup" && classified.messageAlreadyModified) {
        state.priorSideEffectExecuted = true;
      }
      return {
        ok: true,
        result: null,
        benignNoOp: true,
        messageAlreadyModified: Boolean(classified.messageAlreadyModified),
        reason: classified.reason,
      };
    }

    const wrapped = new Error(classified.formattedError);
    wrapped.code = rawErr?.code ?? rawErr?.error_code ?? null;
    wrapped.failureCategory = classified.failureCategory;
    wrapped.formattedError = classified.formattedError;
    wrapped.ambiguousDelivery = Boolean(classified.ambiguousDelivery);
    wrapped.retryAfter = classified.retryAfter ?? null;
    throw wrapped;
  }
}

/**
 * Checks whether an error string on an exhausted `failed` row is eligible for operator recovery
 * at timestamp `nowSec`.
 */
function evaluateOperatorRecoveryEligibility(row, nowSec, maxAttempts) {
  if (!row) {
    return { eligible: false, reason: "TARGET_UPDATE_NOT_FOUND" };
  }
  if (row.status !== "failed") {
    return { eligible: false, reason: `INVALID_STATUS_${row.status}` };
  }
  if (Number(row.attempts) < maxAttempts) {
    return { eligible: false, reason: "ATTEMPTS_NOT_EXHAUSTED" };
  }
  const errStr = String(row.error || "");
  if (!errStr) {
    return { eligible: false, reason: "MISSING_ERROR_CLASSIFICATION" };
  }
  if (errStr.startsWith(AMBIGUOUS_ERROR_PREFIX)) {
    return { eligible: false, reason: "AMBIGUOUS_DELIVERY_UNRECOVERABLE" };
  }
  if (errStr.startsWith(PERMANENT_ERROR_PREFIX)) {
    return { eligible: false, reason: "PERMANENT_FAILURE_UNRECOVERABLE" };
  }
  if (errStr.startsWith(RATE_LIMIT_INVALID_PREFIX)) {
    return { eligible: false, reason: "INVALID_RATE_LIMIT_UNRECOVERABLE" };
  }
  if (errStr === INVALID_LEASE_TIMESTAMP_MARKER) {
    return { eligible: false, reason: "INVALID_LEASE_TIMESTAMP_UNRECOVERABLE" };
  }

  if (errStr.startsWith("TELEGRAM_API_RATE_LIMIT:")) {
    if (!errStr.startsWith(RATE_LIMIT_RETRY_AFTER_PREFIX)) {
      return { eligible: false, reason: "MALFORMED_RATE_LIMIT_ERROR" };
    }
    const afterPrefix = errStr.slice(40); // 0-based index 40 === 1-based SQLite substr(error, 41)
    const colonIdx = afterPrefix.indexOf(":");
    if (colonIdx <= 0) {
      return { eligible: false, reason: "MALFORMED_RATE_LIMIT_DELIMITER" };
    }
    const numToken = afterPrefix.slice(0, colonIdx);
    if (!/^[1-9]\d*$/.test(numToken)) {
      return { eligible: false, reason: "MALFORMED_RATE_LIMIT_SECONDS" };
    }
    const retryAfterSec = Number(numToken);
    if (!Number.isSafeInteger(retryAfterSec) || retryAfterSec <= 0 || retryAfterSec > MAX_SAFE_RETRY_AFTER_SECONDS) {
      return { eligible: false, reason: "OUT_OF_RANGE_RATE_LIMIT_SECONDS" };
    }
    const deadline = Number(row.updated_at) + retryAfterSec;
    if (nowSec < deadline) {
      return {
        eligible: false,
        reason: `RATE_LIMIT_COOLDOWN_ACTIVE_UNTIL_${deadline}`,
      };
    }
    return { eligible: true, reason: "ELIGIBLE_RATE_LIMIT_EXHAUSTED" };
  }

  if (
    errStr.startsWith(DB_ERROR_PREFIX) ||
    errStr.startsWith(TRANSIENT_ERROR_PREFIX) ||
    errStr === MAX_ATTEMPTS_AFTER_EXPIRY_MARKER ||
    errStr === PROCESSING_LEASE_EXPIRED_MARKER
  ) {
    return { eligible: true, reason: "ELIGIBLE_EXHAUSTED_FAILURE" };
  }

  return { eligible: false, reason: "UNRECOGNIZED_ERROR_CATEGORY" };
}

/**
 * Executes the authenticated private-chat `/admin_recover_update <update_id> [reason]` command:
 * - Authenticates the operator strictly from the verified private-chat message sender (`user.id`)
 *   against active rows in `${p}admins`.
 * - Reconciles any incomplete (`status_after = 'ATTEMPTING'`) audit records without relying on
 *   coarse timestamps.
 * - Executes the 3-write recovery protocol (`Write 1: ATTEMPTING` -> `Write 2: conditional reset` ->
 *   `Write 3: RECOVERED_TO_PENDING / REJECTED_NOT_ELIGIBLE`).
 */
async function handleAdminRecoverUpdateCommand({
  db,
  apiClient,
  p,
  updateId,
  claimToken,
  nowSec,
  leaseTimeoutSeconds,
  maxAttempts,
  user,
  message,
  rawArgsText,
  state,
  options,
}) {
  const chatId = message.chat?.id;
  const chatType = message.chat?.type;

  // 1. Require private chat where chat.id matches the authenticated message.from.id
  if (chatType !== "private" || String(chatId) !== String(user.id)) {
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: "⛔ دستور بازیابی فقط در چت خصوصی با ربات مجاز است.",
      },
      state,
      options,
    });
    return {
      handled: true,
      updateType: "message",
      command: "/admin_recover_update",
      authorized: false,
      recovered: false,
      reason: "NON_PRIVATE_CHAT_REJECTED",
    };
  }

  // 2. Verify active administrator status in `${p}admins` using ONLY verified `user.id`
  let adminRow;
  try {
    adminRow = await db.get(
      `SELECT id, telegram_id, role, active
       FROM ${p}admins
       WHERE telegram_id = :senderId
         AND active = 1
         AND role IN ('admin', 'super_admin', 'superadmin')
       LIMIT 1`,
      { ":senderId": user.id }
    );
  } catch (dbErr) {
    const tagged = new Error(sanitizeErrorMessage(dbErr));
    tagged.failureCategory = "DB_ERROR";
    throw tagged;
  }

  if (!adminRow) {
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: "⛔ دسترسی غیرمجاز: شما مجوز مدیریت برای بازیابی آپدیت را ندارید.",
      },
      state,
      options,
    });
    return {
      handled: true,
      updateType: "message",
      command: "/admin_recover_update",
      authorized: false,
      recovered: false,
      reason: "UNAUTHORIZED_OPERATOR",
    };
  }

  // 3. Validate command arguments: `/admin_recover_update <targetUpdateId> [reason]`
  const trimmedArgs = String(rawArgsText || "").trim();
  const argMatch = /^(\d+)(?:\s+([\s\S]+))?$/.exec(trimmedArgs);
  if (!argMatch) {
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: "⚠️ فرمت صحیح: /admin_recover_update <update_id> [reason]",
      },
      state,
      options,
    });
    return {
      handled: true,
      updateType: "message",
      command: "/admin_recover_update",
      authorized: true,
      recovered: false,
      reason: "INVALID_COMMAND_ARGUMENTS",
    };
  }

  const targetUpdateId = Number(argMatch[1]);
  const operatorReason = argMatch[2] ? String(argMatch[2]).trim().slice(0, 200) : "manual_admin_recovery";
  if (!Number.isSafeInteger(targetUpdateId) || targetUpdateId <= 0 || targetUpdateId === updateId) {
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: "⚠️ شناسه آپدیت هدف معتبر نیست.",
      },
      state,
      options,
    });
    return {
      handled: true,
      updateType: "message",
      command: "/admin_recover_update",
      authorized: true,
      recovered: false,
      reason: "INVALID_TARGET_UPDATE_ID",
    };
  }

  const targetIdStr = String(targetUpdateId);
  const reconciledNotices = [];

  // 4. Reconcile any prior incomplete (`status_after = 'ATTEMPTING'`) audit records for targetUpdateId
  // without relying on coarse timestamps.
  try {
    const incompleteAudits = await db.all(
      `SELECT id, admin_id, status_before, detail, created_at
       FROM ${p}membership_audit_logs
       WHERE action = 'TELEGRAM_UPDATE_RECOVERY'
         AND request_id = :reqId
         AND status_after = 'ATTEMPTING'
       ORDER BY id ASC`,
      { ":reqId": targetIdStr }
    );

    if (Array.isArray(incompleteAudits) && incompleteAudits.length > 0) {
      const currentTarget = await db.get(
        `SELECT update_id, user_id, status, attempts, error, updated_at
         FROM ${p}telegram_updates
         WHERE update_id = :targetId`,
        { ":targetId": targetUpdateId }
      );

      const currentErr = String(currentTarget?.error || "");
      const matchingWinnerAudit = incompleteAudits.find(
        (a) => currentErr === `RECOVERED_BY_ADMIN:${a.id}`
      );

      for (const auditRow of incompleteAudits) {
        let parsedDetail = {};
        try {
          parsedDetail = auditRow.detail ? JSON.parse(auditRow.detail) : {};
        } catch {
          parsedDetail = {};
        }

        let reconciledStatus;
        if (matchingWinnerAudit && auditRow.id === matchingWinnerAudit.id) {
          reconciledStatus = "RECOVERED_TO_PENDING";
        } else if (matchingWinnerAudit && auditRow.id !== matchingWinnerAudit.id) {
          reconciledStatus = "UNRESOLVED_AMBIGUOUS_MULTIPLE_ATTEMPTS";
        } else if (
          !currentTarget ||
          currentTarget.status !== "failed" ||
          Number(currentTarget.attempts) < maxAttempts ||
          (parsedDetail.preError !== undefined && currentTarget.error !== parsedDetail.preError)
        ) {
          reconciledStatus = "UNRESOLVED_PROGRESSED_MARKER_OVERWRITTEN";
        } else {
          reconciledStatus = "UNRESOLVED_INCOMPLETE_ATTEMPT";
        }

        const updatedDetail = JSON.stringify({
          ...parsedDetail,
          reconciledByAdminId: user.id,
          reconciledByUpdateId: updateId,
          reconciledAt: nowSec,
          reconciledStatus,
          observedTargetStatus: currentTarget?.status ?? "missing",
          observedTargetAttempts: currentTarget?.attempts ?? null,
          observedTargetError: currentTarget?.error ?? null,
        });

        const recRes = await db.run(
          `UPDATE ${p}membership_audit_logs
           SET status_after = :statusAfter,
               detail = :detail
           WHERE id = :id
             AND status_after = 'ATTEMPTING'`,
          {
            ":statusAfter": reconciledStatus,
            ":detail": updatedDetail,
            ":id": auditRow.id,
          }
        );
        const recCheck = hasVerifiedSingleRowAffected(recRes);
        if (!recCheck.verified || recCheck.count !== 1) {
          throw new Error(`AUDIT_RECONCILIATION_WRITE_FAILED:${auditRow.id}`);
        }
        reconciledNotices.push({ id: auditRow.id, status: reconciledStatus });
      }
    }
  } catch (recErr) {
    const tagged = new Error(`AUDIT_RECONCILIATION_ERROR: ${sanitizeErrorMessage(recErr)}`);
    tagged.failureCategory = "DB_ERROR";
    throw tagged;
  }

  // 5. Inspect current target update state after reconciliation
  let targetRow;
  try {
    targetRow = await db.get(
      `SELECT update_id, user_id, status, attempts, error, updated_at
       FROM ${p}telegram_updates
       WHERE update_id = :targetId`,
      { ":targetId": targetUpdateId }
    );
  } catch (dbErr) {
    const tagged = new Error(sanitizeErrorMessage(dbErr));
    tagged.failureCategory = "DB_ERROR";
    throw tagged;
  }

  const eligibility = evaluateOperatorRecoveryEligibility(targetRow, nowSec, maxAttempts);
  const recoveryId = `rec:${targetUpdateId}:${updateId}:${generateRandomHex(6)}`;
  const recoveryMarker = `RECOVERED_BY_ADMIN:${recoveryId}`;

  // 6. Write 1: Pre-recovery audit intent (`status_after = 'ATTEMPTING'`)
  const initialDetail = {
    targetUpdateId,
    operatorTelegramId: user.id,
    operatorUpdateId: updateId,
    reason: operatorReason,
    preStatus: targetRow?.status ?? "missing",
    preAttempts: targetRow?.attempts ?? null,
    preError: targetRow?.error ?? null,
    eligibilityReason: eligibility.reason,
    reconciledPriorAudits: reconciledNotices,
  };

  try {
    const write1Res = await db.run(
      `INSERT INTO ${p}membership_audit_logs
       (id, admin_id, admin_username, target_telegram_id, request_id, action, status_before, status_after, detail, created_at)
       VALUES (:id, :adminId, :adminUn, :targetUserId, :reqId, 'TELEGRAM_UPDATE_RECOVERY', :statusBefore, 'ATTEMPTING', :detail, :now)`,
      {
        ":id": recoveryId,
        ":adminId": user.id,
        ":adminUn": user.username || null,
        ":targetUserId": targetRow?.user_id || null,
        ":reqId": targetIdStr,
        ":statusBefore": targetRow?.status || "missing",
        ":detail": JSON.stringify(initialDetail),
        ":now": nowSec,
      }
    );
    const write1Check = hasVerifiedSingleRowAffected(write1Res);
    if (!write1Check.verified || write1Check.count !== 1) {
      throw new Error("AUDIT_WRITE1_UNVERIFIED_ROWS_AFFECTED");
    }
  } catch (w1Err) {
    const tagged = new Error(`RECOVERY_AUDIT_WRITE1_FAILED: ${sanitizeErrorMessage(w1Err)}`);
    tagged.failureCategory = "DB_ERROR";
    throw tagged;
  }

  if (typeof options?.onAfterRecoveryAuditWrite1 === "function") {
    await options.onAfterRecoveryAuditWrite1({
      recoveryId,
      targetUpdateId,
      operatorUpdateId: updateId,
    });
  }

  // 7. Write 2: Conditional update reset on `telegram_updates` (only if eligible)
  let resetApplied = false;
  let resetReason = eligibility.reason;

  if (eligibility.eligible) {
    try {
      const write2Res = await db.run(
        `UPDATE ${p}telegram_updates
         SET status = 'pending',
             attempts = 0,
             claim_token = NULL,
             claimed_at = NULL,
             error = :recoveryMarker,
             updated_at = :now
         WHERE update_id = :targetId
           AND status = 'failed'
           AND attempts >= :maxAttempts
           AND error IS NOT NULL
           AND error NOT LIKE 'AMBIGUOUS_TELEGRAM_DELIVERY:%'
           AND error NOT LIKE 'TELEGRAM_API_PERMANENT:%'
           AND error NOT LIKE 'TELEGRAM_API_RATE_LIMIT_INVALID:%'
           AND error != 'INVALID_PROCESSING_LEASE_TIMESTAMP'
           AND (
             error LIKE 'DB_ERROR:%'
             OR error LIKE 'TELEGRAM_API_TRANSIENT:%'
             OR (
               error LIKE 'TELEGRAM_API_RATE_LIMIT:429:retry_after=%:%'
               AND instr(substr(error, 41), ':') > 1
               AND substr(error, 41, instr(substr(error, 41), ':') - 1) GLOB '[1-9]*'
               AND substr(error, 41, instr(substr(error, 41), ':') - 1) NOT GLOB '*[^0-9]*'
               AND :now >= updated_at + CAST(substr(error, 41, instr(substr(error, 41), ':') - 1) AS INTEGER)
             )
             OR error = 'MAX_ATTEMPTS_EXHAUSTED_AFTER_LEASE_EXPIRY'
             OR error = 'PROCESSING_LEASE_EXPIRED'
           )`,
        {
          ":recoveryMarker": recoveryMarker,
          ":now": nowSec,
          ":targetId": targetUpdateId,
          ":maxAttempts": maxAttempts,
        }
      );
      const write2Check = hasVerifiedSingleRowAffected(write2Res);
      if (!write2Check.verified) {
        throw new Error("RECOVERY_WRITE2_UNVERIFIED_ROWS_AFFECTED");
      }
      if (write2Check.count === 1) {
        resetApplied = true;
        resetReason = "RECOVERED_TO_PENDING";
      } else {
        resetApplied = false;
        resetReason = "CONCURRENT_STATE_CHANGE_OR_NOT_ELIGIBLE";
      }
    } catch (w2Err) {
      const tagged = new Error(`RECOVERY_WRITE2_FAILED: ${sanitizeErrorMessage(w2Err)}`);
      tagged.failureCategory = "DB_ERROR";
      throw tagged;
    }
  }

  if (typeof options?.onAfterRecoveryWrite2 === "function") {
    await options.onAfterRecoveryWrite2({
      recoveryId,
      targetUpdateId,
      resetApplied,
    });
  }

  // 8. Write 3: Finalize audit record (`RECOVERED_TO_PENDING` or `REJECTED_NOT_ELIGIBLE`)
  const finalAuditStatus = resetApplied ? "RECOVERED_TO_PENDING" : "REJECTED_NOT_ELIGIBLE";
  const finalDetail = {
    ...initialDetail,
    finalStatus: finalAuditStatus,
    resetApplied,
    resetReason,
    completedAt: nowSec,
  };

  try {
    const write3Res = await db.run(
      `UPDATE ${p}membership_audit_logs
       SET status_after = :statusAfter,
           detail = :detail
       WHERE id = :id
         AND status_after = 'ATTEMPTING'`,
      {
        ":statusAfter": finalAuditStatus,
        ":detail": JSON.stringify(finalDetail),
        ":id": recoveryId,
      }
    );
    const write3Check = hasVerifiedSingleRowAffected(write3Res);
    if (!write3Check.verified || write3Check.count !== 1) {
      throw new Error("AUDIT_WRITE3_UNVERIFIED_ROWS_AFFECTED");
    }
  } catch (w3Err) {
    const tagged = new Error(`RECOVERY_AUDIT_WRITE3_FAILED: ${sanitizeErrorMessage(w3Err)}`);
    tagged.failureCategory = "DB_ERROR";
    throw tagged;
  }

  const unresolvedPrior = reconciledNotices.filter((n) => n.status.startsWith("UNRESOLVED_"));
  const auditNoticeSuffix =
    unresolvedPrior.length > 0
      ? `\n⚠️ AUDIT RECONCILIATION NOTICE: ${unresolvedPrior.map((n) => `${n.id}=${n.status}`).join(", ")}`
      : "";

  const replyText = resetApplied
    ? `✅ آپدیت ${targetUpdateId} با موفقیت به وضعیت pending بازگردانی شد (شناسه ممیزی: ${recoveryId}).${auditNoticeSuffix}`
    : `❌ آپدیت ${targetUpdateId} واجد شرایط بازیابی نیست (${resetReason}).${auditNoticeSuffix}`;

  await invokeFencedTelegramSideEffect({
    db,
    apiClient,
    p,
    updateId,
    claimToken,
    nowSec,
    leaseTimeoutSeconds,
    method: "sendMessage",
    params: {
      chat_id: chatId,
      text: replyText,
    },
    state,
    options,
  });

  return {
    handled: true,
    updateType: "message",
    command: "/admin_recover_update",
    authorized: true,
    recovered: resetApplied,
    recoveryId,
    targetUpdateId,
    reason: resetReason,
    reconciledPriorAudits: reconciledNotices,
  };
}

/**
 * Normalizes a required Telegram channel identifier to `@username` (or numeric chat_id).
 */
export function normalizeRequiredChannelHandle(requiredChannel = DEFAULT_REQUIRED_CHANNEL) {
  return normalizeStagingChannelHandle(requiredChannel);
}

/**
 * Builds the mandatory channel join-gate inline keyboard (`https://t.me/<channel>` + `check_join`).
 * Returns null if no valid required channel is configured.
 * Numeric chat IDs never produce invalid `https://t.me/-100...` links.
 */
export function buildJoinGateReplyMarkup(requiredChannel = DEFAULT_REQUIRED_CHANNEL) {
  const normalized = normalizeRequiredChannelHandle(requiredChannel);
  if (!normalized) return null;
  const rows = [];
  const joinUrl = buildChannelJoinUrl(normalized);
  if (joinUrl) {
    rows.push([{ text: "📢 عضویت در کانال", url: joinUrl }]);
  }
  rows.push([{ text: "✅ عضو شدم — ورود به اپلیکیشن", callback_data: "check_join" }]);
  return {
    inline_keyboard: rows,
  };
}

/**
 * Configures Telegram's native persistent Mini App launch button (`MenuButtonWebApp`)
 * via `setChatMenuButton` without exposing the bot token.
 * Best-effort and idempotent so it never interferes with update lease fencing.
 */
export async function syncMenuButton(
  apiClient = nativeApi,
  {
    webAppUrl = DEFAULT_WEBAPP_URL,
    text = DEFAULT_MENU_BUTTON_TEXT,
    chatId = undefined,
  } = {}
) {
  if (!apiClient || typeof apiClient.setChatMenuButton !== "function") {
    return { ok: false, skipped: true, reason: "METHOD_NOT_AVAILABLE" };
  }
  const targetUrl = validateWebAppUrl(webAppUrl);
  if (!targetUrl) {
    return { ok: false, skipped: true, reason: "WEBAPP_URL_NOT_CONFIGURED" };
  }
  const buttonText = String(text || DEFAULT_MENU_BUTTON_TEXT).trim();
  const params = {
    menu_button: {
      type: "web_app",
      text: buttonText,
      web_app: { url: targetUrl },
    },
  };
  if (chatId !== undefined && chatId !== null && String(chatId).trim() !== "") {
    params.chat_id = chatId;
  }
  try {
    const res = await apiClient.setChatMenuButton(params);
    if (res && typeof res === "object" && res.ok === false) {
      return { ok: false, error: res.description || "SET_MENU_BUTTON_FAILED" };
    }
    return { ok: true, result: res, menu_button: params.menu_button };
  } catch (err) {
    return { ok: false, error: sanitizeErrorMessage(err) };
  }
}

/**
 * Builds the `/start` inline keyboard and message payload matching AmirBTC's contract.
 */
export function buildStartMessageParams({
  chatId,
  firstName,
  isJoined,
  requiredChannel,
  webAppUrl,
  startParam,
  allowStagingPreview = false,
}) {
  const normalizedChannel = normalizeRequiredChannelHandle(requiredChannel);
  const cleanChannel = normalizedChannel && normalizedChannel.startsWith("@") ? normalizedChannel.slice(1) : null;
  const baseWebAppUrl = webAppUrl === undefined ? DEFAULT_WEBAPP_URL : validateWebAppUrl(webAppUrl);
  let targetWebAppUrl = baseWebAppUrl;
  if (targetWebAppUrl && startParam) {
    const sep = targetWebAppUrl.includes("?") ? "&" : "?";
    targetWebAppUrl = `${targetWebAppUrl}${sep}startapp=${encodeURIComponent(startParam)}`;
  }

  if (!isJoined) {
    if (!normalizedChannel) {
      if (allowStagingPreview && targetWebAppUrl) {
        return {
          chat_id: chatId,
          text: `👋 سلام ${firstName || "تریدر عزیز"}! به دستیار هوشمند AmirBTC خوش آمدید.\n\n🚀 برای شروع، مینی‌اپ را باز کنید:`,
          reply_markup: {
            inline_keyboard: [
              [{ text: "🚀 باز کردن مینی‌اپ AmirBTC", web_app: { url: targetWebAppUrl } }],
              [
                { text: "📊 واچ‌لیست بازار", callback_data: "nav_watchlist" },
                { text: "🎁 پاداش روزانه", callback_data: "nav_checkin" },
              ],
            ],
          },
        };
      }
      return {
        chat_id: chatId,
        text: "👋 به دستیار هوشمند امیر بی‌تی‌سی خوش آمدید!\n\n⚠️ تنظیمات کانال رسمی برای این محیط پیکربندی نشده است و بررسی عضویت در دسترس نیست.",
      };
    }
    return {
      chat_id: chatId,
      text: cleanChannel
        ? `👋 به دستیار هوشمند امیر بی‌تی‌سی خوش آمدید!\n\n📌 برای استفاده از امکانات برنامه، ابتدا در کانال رسمی @${cleanChannel} عضو شوید.`
        : "👋 به دستیار هوشمند امیر بی‌تی‌سی خوش آمدید!\n\n📌 برای استفاده از امکانات برنامه، ابتدا در کانال رسمی عضو شوید.",
      reply_markup: buildJoinGateReplyMarkup(normalizedChannel),
    };
  }

  const inlineKeyboard = [];
  if (targetWebAppUrl) {
    inlineKeyboard.push([{ text: "🚀 باز کردن مینی‌اپ AmirBTC", web_app: { url: targetWebAppUrl } }]);
  }
  inlineKeyboard.push([
    { text: "📊 واچ‌لیست بازار", callback_data: "nav_watchlist" },
    { text: "🎁 پاداش روزانه", callback_data: "nav_checkin" },
  ]);

  return {
    chat_id: chatId,
    text: `👋 سلام ${firstName || "تریدر عزیز"}! به دستیار هوشمند AmirBTC خوش آمدید.\n\n🚀 برای شروع، مینی‌اپ را باز کنید:`,
    reply_markup: {
      inline_keyboard: inlineKeyboard,
    },
  };
}

/**
 * Executes the domain logic for a claimed `message` or `callback_query` update.
 * Enforces pre-send lease + claim_token fencing and writes `AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT`
 * before invoking any mutating `sdk/api` method.
 */
async function executeClaimedUpdateLogic({
  normalized,
  db,
  apiClient,
  p,
  claimToken,
  nowSec,
  leaseTimeoutSeconds,
  maxAttempts,
  requiredChannel,
  webAppUrl,
  options,
}) {
  const { updateId, updateType, user, message, callbackQuery } = normalized;
  const state = { priorSideEffectExecuted: false };

  // ── Phase A: Database State Updates (wrapped as DB stage) ─────────────────
  let userRow;
  let isNewUser;
  let isEligibleForStartReferral;
  let referralResult = { attributed: false, reason: null };
  let startParam = null;
  let command = null;
  let adminRecoverArgs = null;

  try {
    const upserted = await upsertTelegramUser(db, p, user, nowSec, updateId);
    userRow = upserted.userRow;
    isNewUser = upserted.isNewUser;
    isEligibleForStartReferral = upserted.isEligibleForStartReferral;

    if (updateType === "message") {
      const text = String(message.text || "").trim();
      const recoverMatch = /^\/admin_recover_update(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(text);
      if (recoverMatch) {
        command = "/admin_recover_update";
        adminRecoverArgs = recoverMatch[1] || "";
      } else if (/^\/start(?:@\S+)?(?:\s|$)/i.test(text)) {
        command = "/start";
        const parts = text.split(/\s+/);
        startParam = parts[1] ? String(parts[1]).trim() : null;
        if (startParam && /^ref_\d+$/i.test(startParam)) {
          referralResult = await attributeStartReferralIfEligible(
            db,
            p,
            user.id,
            startParam,
            isEligibleForStartReferral,
            nowSec
          );
        }
      } else if (/^\/help(?:@\S+)?(?:\s|$)/i.test(text)) {
        command = "/help";
      } else {
        command = "message";
      }
    }
  } catch (dbErr) {
    const tagged = new Error(sanitizeErrorMessage(dbErr));
    tagged.failureCategory = "DB_ERROR";
    throw tagged;
  }

  // Handle authenticated operator recovery command
  if (updateType === "message" && command === "/admin_recover_update") {
    return await handleAdminRecoverUpdateCommand({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      maxAttempts,
      user,
      message,
      rawArgsText: adminRecoverArgs,
      state,
      options,
    });
  }

  // ── Phase B: Telegram Bot API Dispatch (`sdk/api`) ────────────────────────
  if (updateType === "message") {
    const chatId = message.chat.id;
    const normalizedChannel = normalizeRequiredChannelHandle(requiredChannel);
    const cleanChannel = normalizedChannel && normalizedChannel.startsWith("@") ? normalizedChannel.slice(1) : null;
    // Fail closed: if no valid requiredChannel is configured, DB channel_joined = 1 cannot override disabled verification
    const isJoined = Boolean(normalizedChannel) && Number(userRow?.channel_joined || 0) === 1;

    // Vault-only Staging provenance: NEVER trust payload, ctx, HTTP headers, or file-default.
    let isVerifiedStagingPreview = false;
    let stagingPreviewWebAppUrl = null;
    if (!normalizedChannel) {
      const vaultStagingIdentity = await resolveRuntimeStagingIdentity({ db, prefix: p });
      if (isVerifiedStagingVaultIdentity(vaultStagingIdentity)) {
        isVerifiedStagingPreview = true;
        stagingPreviewWebAppUrl = validateWebAppUrl(`${vaultStagingIdentity.webAppOrigin}/`);
      }
    }

    const effectiveWebAppUrl = normalizedChannel ? webAppUrl : stagingPreviewWebAppUrl;
    const showWebAppWithoutJoin = !isJoined && isVerifiedStagingPreview && Boolean(effectiveWebAppUrl);

    if (command === "/start") {
      const msgParams = buildStartMessageParams({
        chatId,
        firstName: user.first_name,
        isJoined,
        requiredChannel: normalizedChannel,
        webAppUrl: normalizedChannel ? webAppUrl : stagingPreviewWebAppUrl,
        startParam,
        allowStagingPreview: isVerifiedStagingPreview,
      });
      await invokeFencedTelegramSideEffect({
        db,
        apiClient,
        p,
        updateId,
        claimToken,
        nowSec,
        leaseTimeoutSeconds,
        method: "sendMessage",
        params: msgParams,
        state,
        options,
      });
      if ((isJoined || showWebAppWithoutJoin) && effectiveWebAppUrl) {
        await syncMenuButton(apiClient, { webAppUrl: effectiveWebAppUrl });
      }
      return {
        handled: true,
        updateType: "message",
        command: "/start",
        userId: user.id,
        channelJoined: isJoined,
        ...(isVerifiedStagingPreview ? { stagingPreview: true } : {}),
        ...(!normalizedChannel && !isVerifiedStagingPreview ? { disabled: true } : {}),
        startParam,
        referralAttributed: referralResult.attributed,
      };
    }

    if (command === "/help") {
      await invokeFencedTelegramSideEffect({
        db,
        apiClient,
        p,
        updateId,
        claimToken,
        nowSec,
        leaseTimeoutSeconds,
        method: "sendMessage",
        params: {
          chat_id: chatId,
          text: isJoined || showWebAppWithoutJoin
            ? "📖 راهنمای دستیار هوشمند AmirBTC:\n\n• /start — راه‌اندازی و ورود به مینی‌اپ\n• /help — نمایش این راهنما\n• برای دریافت پاداش روزانه و مدیریت هشدارهای قیمت از دکمه مینی‌اپ استفاده کنید."
            : normalizedChannel
              ? (cleanChannel
                  ? `📖 راهنمای دستیار هوشمند AmirBTC:\n\n• /start — راه‌اندازی و بررسی عضویت\n• /help — نمایش این راهنما\n📌 برای ورود به مینی‌اپ، ابتدا در کانال رسمی @${cleanChannel} عضو شوید.`
                  : "📖 راهنمای دستیار هوشمند AmirBTC:\n\n• /start — راه‌اندازی و بررسی عضویت\n• /help — نمایش این راهنما\n📌 برای ورود به مینی‌اپ، ابتدا در کانال رسمی عضو شوید.")
              : "📖 راهنمای دستیار هوشمند AmirBTC:\n\n• /start — راه‌اندازی و بررسی وضعیت\n• /help — نمایش این راهنما\n⚠️ تنظیمات کانال رسمی برای این محیط پیکربندی نشده است.",
          ...(isJoined || showWebAppWithoutJoin
            ? (effectiveWebAppUrl
                ? {
                    reply_markup: {
                      inline_keyboard: [[{ text: "🚀 ورود به مینی‌اپ AmirBTC", web_app: { url: effectiveWebAppUrl } }]],
                    },
                  }
                : {})
            : normalizedChannel
              ? { reply_markup: buildJoinGateReplyMarkup(normalizedChannel) }
              : {}),
        },
        state,
        options,
      });
      return {
        handled: true,
        updateType: "message",
        command: "/help",
        userId: user.id,
        channelJoined: isJoined,
        ...(isVerifiedStagingPreview ? { stagingPreview: true } : {}),
        ...(!normalizedChannel && !isVerifiedStagingPreview ? { disabled: true } : {}),
      };
    }

    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: isJoined || showWebAppWithoutJoin
          ? "🤖 برای استفاده از امکانات دستیار هوشمند AmirBTC، از دستور /start یا دکمه زیر استفاده کنید:"
          : normalizedChannel
            ? (cleanChannel
                ? `📌 برای استفاده از امکانات دستیار هوشمند AmirBTC، ابتدا در کانال رسمی @${cleanChannel} عضو شوید:`
                : "📌 برای استفاده از امکانات دستیار هوشمند AmirBTC، ابتدا در کانال رسمی عضو شوید:")
            : "⚠️ تنظیمات کانال رسمی برای این محیط پیکربندی نشده است و بررسی عضویت در دسترس نیست.",
        ...(isJoined || showWebAppWithoutJoin
          ? (effectiveWebAppUrl
              ? {
                  reply_markup: {
                    inline_keyboard: [[{ text: "🚀 باز کردن مینی‌اپ AmirBTC", web_app: { url: effectiveWebAppUrl } }]],
                  },
                }
              : {})
          : normalizedChannel
            ? { reply_markup: buildJoinGateReplyMarkup(normalizedChannel) }
            : {}),
      },
      state,
      options,
    });

    return {
      handled: true,
      updateType: "message",
      command: "non_command_message",
      userId: user.id,
      channelJoined: isJoined,
      ...(isVerifiedStagingPreview ? { stagingPreview: true } : {}),
      ...(!normalizedChannel && !isVerifiedStagingPreview ? { disabled: true } : {}),
    };
  }

  // `callback_query` handling
  const cbId = String(callbackQuery.id);
  const cbData = String(callbackQuery.data || "").trim();
  const chatId = callbackQuery.message?.chat?.id ?? user.id;
  const messageId = callbackQuery.message?.message_id;
  const targetChannel = normalizeRequiredChannelHandle(requiredChannel);

  if (cbData === "check_join") {
    // Fail closed: if no valid requiredChannel is configured, verification is always disabled regardless of DB state
    if (!targetChannel) {
      await invokeFencedTelegramSideEffect({
        db,
        apiClient,
        p,
        updateId,
        claimToken,
        nowSec,
        leaseTimeoutSeconds,
        method: "answerCallbackQuery",
        params: {
          callback_query_id: cbId,
          text: "⚠️ بررسی عضویت در حال حاضر غیرفعال است (کانال پیکربندی نشده است).",
          show_alert: true,
        },
        state,
        options,
      });
      return {
        handled: true,
        updateType: "callback_query",
        callbackData: cbData,
        userId: user.id,
        channelJoined: false,
        disabled: true,
      };
    }
    let isMember = Number(userRow?.channel_joined || 0) === 1;
    if (!isMember && typeof apiClient?.getChatMember === "function") {
      let apiConfirmedMember = false;
      try {
        const memberRes = await callReadOnlyTelegramBotApi(apiClient, "getChatMember", {
          chat_id: targetChannel,
          user_id: Number(user.id),
        });
        const status = memberRes?.status || memberRes?.result?.status || "";
        if (
          ["creator", "administrator", "member"].includes(status) ||
          (status === "restricted" && (memberRes?.is_member || memberRes?.result?.is_member))
        ) {
          apiConfirmedMember = true;
        }
      } catch {
        // Non-fatal read-only getChatMember error; falls back to not-joined alert
        apiConfirmedMember = false;
      }

      // Never report successful verification when the required database write fails
      if (apiConfirmedMember) {
        try {
          const updateJoinRes = await db.run(
            `UPDATE ${p}users
             SET channel_joined = 1, channel_verified_at = :now, updated_at = :now
             WHERE telegram_id = :uid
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
                     OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :now
                   )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM ${p}app_content l
                 WHERE l.id = 'ledger_maintenance_lock'
                   AND UPPER(l.title) = 'LOCKED'
                   AND (
                     json_valid(l.sections) = 0
                     OR json_extract(l.sections, '$.expires_at') IS NULL
                     OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :now
                   )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM ${p}deleted_users d
                 WHERE d.telegram_id = :uid
                   AND d.cooldown_until > :now
               )`,
            { ":now": nowSec, ":uid": user.id }
          );
          const joinWriteCheck = hasVerifiedSingleRowAffected(updateJoinRes);
          if (!joinWriteCheck.verified || joinWriteCheck.count !== 1) {
            throw new Error("MEMBERSHIP_DB_WRITE_UNVERIFIED: Failed to update users.channel_joined");
          }
          isMember = true;
        } catch (dbWriteErr) {
          const tagged = new Error(sanitizeErrorMessage(dbWriteErr));
          tagged.failureCategory = "DB_ERROR";
          throw tagged;
        }
      }
    }

    if (isMember) {
      await invokeFencedTelegramSideEffect({
        db,
        apiClient,
        p,
        updateId,
        claimToken,
        nowSec,
        leaseTimeoutSeconds,
        method: "answerCallbackQuery",
        params: {
          callback_query_id: cbId,
          text: "✅ عضویت تأیید شد! مینی‌اپ را باز کنید.",
          show_alert: false,
        },
        state,
        options,
      });

      let editedMarkup = false;
      if (messageId && typeof apiClient?.editMessageReplyMarkup === "function" && webAppUrl) {
        const editRes = await invokeFencedTelegramSideEffect({
          db,
          apiClient,
          p,
          updateId,
          claimToken,
          nowSec,
          leaseTimeoutSeconds,
          method: "editMessageReplyMarkup",
          params: {
            chat_id: chatId,
            message_id: messageId,
            reply_markup: {
              inline_keyboard: [[{ text: "🚀 باز کردن مینی‌اپ", web_app: { url: webAppUrl } }]],
            },
          },
          state,
          options,
        });
        editedMarkup = !editRes.benignNoOp || Boolean(editRes.messageAlreadyModified);
      }

      if (!editedMarkup) {
        await invokeFencedTelegramSideEffect({
          db,
          apiClient,
          p,
          updateId,
          claimToken,
          nowSec,
          leaseTimeoutSeconds,
          method: "sendMessage",
          params: {
            chat_id: chatId,
            text: "✅ عضویت شما در کانال رسمی تأیید شد.",
            ...(webAppUrl
              ? {
                  reply_markup: {
                    inline_keyboard: [[{ text: "🚀 باز کردن مینی‌اپ", web_app: { url: webAppUrl } }]],
                  },
                }
              : {}),
          },
          state,
          options,
        });
      }

      if (webAppUrl) {
        await syncMenuButton(apiClient, { webAppUrl });
      }
    } else {
      await invokeFencedTelegramSideEffect({
        db,
        apiClient,
        p,
        updateId,
        claimToken,
        nowSec,
        leaseTimeoutSeconds,
        method: "answerCallbackQuery",
        params: {
          callback_query_id: cbId,
          text: "❌ هنوز عضو کانال نشده‌اید. ابتدا عضو شوید و دوباره کلیک کنید.",
          show_alert: true,
        },
        state,
        options,
      });
    }

    return {
      handled: true,
      updateType: "callback_query",
      callbackData: cbData,
      userId: user.id,
      channelJoined: isMember,
    };
  }

  // Fail closed: if targetChannel is not configured, pre-existing channel_joined = 1 must not override disabled verification
  const isJoinedForCallback = Boolean(targetChannel) && Number(userRow?.channel_joined || 0) === 1;

  if (cbData === "nav_checkin") {
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "answerCallbackQuery",
      params: {
        callback_query_id: cbId,
        text: isJoinedForCallback
          ? "🎁 بخش پاداش روزانه"
          : targetChannel
            ? "❌ ابتدا عضو کانال رسمی شوید."
            : "⚠️ بررسی عضویت در حال حاضر غیرفعال است (کانال پیکربندی نشده است).",
        show_alert: !isJoinedForCallback,
      },
      state,
      options,
    });
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: isJoinedForCallback
          ? "🎁 برای دریافت پاداش حضور روزانه (AB Token)، مینی‌اپ AmirBTC را باز کنید:"
          : targetChannel
            ? (targetChannel.startsWith("@")
                ? `📌 برای دسترسی به بخش پاداش روزانه، ابتدا در کانال رسمی @${targetChannel.slice(1)} عضو شوید:`
                : "📌 برای دسترسی به بخش پاداش روزانه، ابتدا در کانال رسمی عضو شوید:")
            : "⚠️ تنظیمات کانال رسمی برای این محیط پیکربندی نشده است.",
        ...(isJoinedForCallback
          ? (webAppUrl
              ? {
                  reply_markup: {
                    inline_keyboard: [[{ text: "💎 ورود به بخش پاداش روزانه", web_app: { url: webAppUrl } }]],
                  },
                }
              : {})
          : targetChannel
            ? { reply_markup: buildJoinGateReplyMarkup(targetChannel) }
            : {}),
      },
      state,
      options,
    });
    return {
      handled: true,
      updateType: "callback_query",
      callbackData: cbData,
      userId: user.id,
      channelJoined: isJoinedForCallback,
      ...(targetChannel ? {} : { disabled: true }),
    };
  }

  if (cbData === "nav_watchlist") {
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "answerCallbackQuery",
      params: {
        callback_query_id: cbId,
        text: isJoinedForCallback
          ? "📊 واچ‌لیست بازار"
          : targetChannel
            ? "❌ ابتدا عضو کانال رسمی شوید."
            : "⚠️ بررسی عضویت در حال حاضر غیرفعال است (کانال پیکربندی نشده است).",
        show_alert: !isJoinedForCallback,
      },
      state,
      options,
    });
    await invokeFencedTelegramSideEffect({
      db,
      apiClient,
      p,
      updateId,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      method: "sendMessage",
      params: {
        chat_id: chatId,
        text: isJoinedForCallback
          ? "📊 واچ‌لیست لحظه‌ای ارزهای دیجیتال در مینی‌اپ AmirBTC فعال است:"
          : targetChannel
            ? (targetChannel.startsWith("@")
                ? `📌 برای مشاهده واچ‌لیست بازار، ابتدا در کانال رسمی @${targetChannel.slice(1)} عضو شوید:`
                : "📌 برای مشاهده واچ‌لیست بازار، ابتدا در کانال رسمی عضو شوید:")
            : "⚠️ تنظیمات کانال رسمی برای این محیط پیکربندی نشده است.",
        ...(isJoinedForCallback
          ? (webAppUrl
              ? {
                  reply_markup: {
                    inline_keyboard: [[{ text: "📊 مشاهده واچ‌لیست", web_app: { url: webAppUrl } }]],
                  },
                }
              : {})
          : targetChannel
            ? { reply_markup: buildJoinGateReplyMarkup(targetChannel) }
            : {}),
      },
      state,
      options,
    });
    return {
      handled: true,
      updateType: "callback_query",
      callbackData: cbData,
      userId: user.id,
      channelJoined: isJoinedForCallback,
      ...(targetChannel ? {} : { disabled: true }),
    };
  }

  // Default callback acknowledgement
  await invokeFencedTelegramSideEffect({
    db,
    apiClient,
    p,
    updateId,
    claimToken,
    nowSec,
    leaseTimeoutSeconds,
    method: "answerCallbackQuery",
    params: {
      callback_query_id: cbId,
    },
    state,
    options,
  });
  return {
    handled: true,
    updateType: "callback_query",
    callbackData: cbData,
    userId: user.id,
  };
}

/**
 * Primary durable update lifecycle and dispatcher for Telegram Serverless native handlers.
 */
export async function dispatchTelegramUpdate(payload, ctx = {}, options = {}) {
  const db = options.db || ctx?.db || nativeDb;
  const apiClient = options.api || ctx?.api || nativeApi;
  const p = options.prefix ?? ctx?.prefix ?? "";
  const leaseTimeoutSeconds = Number(
    options.leaseTimeoutSeconds ?? ctx?.leaseTimeoutSeconds ?? DEFAULT_LEASE_TIMEOUT_SECONDS
  );
  const maxAttempts = Number(
    options.maxAttempts ?? ctx?.maxAttempts ?? DEFAULT_MAX_UPDATE_ATTEMPTS
  );
  const nowSec =
    options.nowSec !== undefined
      ? Number(options.nowSec)
      : ctx?.nowSec !== undefined
        ? Number(ctx.nowSec)
        : Math.floor(Date.now() / 1000);
  const stagingConfig = resolveStagingConfig(options, ctx);
  const requiredChannel = stagingConfig.requiredChannel;
  const webAppUrl = stagingConfig.webAppUrl;
  const expectedType = options.expectedType || null;

  if (!Number.isSafeInteger(nowSec) || nowSec <= 0) {
    return {
      ok: false,
      dispatched: false,
      code: "INVALID_TIMESTAMP",
      message: "nowSec must be a positive safe integer Unix timestamp",
    };
  }

  // Step 1 & 2: Validate and extract update_id, update_type, and verified sender identity
  const normalized = normalizeTelegramUpdate(payload, ctx, expectedType);
  if (!normalized.ok) {
    return {
      ok: false,
      dispatched: false,
      code: normalized.code,
      message: normalized.message,
    };
  }

  const { updateId, updateType, userId, rawUpdate } = normalized;
  const payloadJson = JSON.stringify(rawUpdate);

  // Opportunistic bounded two-step sweep of expired processing leases
  if (options.disableSweep !== true) {
    try {
      await sweepExpiredUnclaimableProcessingRows(
        db,
        p,
        nowSec,
        leaseTimeoutSeconds,
        maxAttempts,
        options.sweepBatchLimit ?? DEFAULT_SWEEP_BATCH_LIMIT
      );
    } catch {
      // Non-fatal opportunistic sweep error; primary claim path still enforces all safety predicates
    }
  }

  // Step 3 & 4: Durable persistence in `telegram_updates` & duplicate check
  try {
    await db.run(
      `INSERT INTO ${p}telegram_updates
       (update_id, update_type, user_id, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
       VALUES (:uid, :utype, :userId, 'pending', NULL, NULL, 0, :payload, NULL, :now, :now)`,
      {
        ":uid": updateId,
        ":utype": updateType,
        ":userId": userId,
        ":payload": payloadJson,
        ":now": nowSec,
      }
    );
  } catch (insertErr) {
    const msg = String(insertErr?.message || insertErr);
    const isDuplicateKey =
      msg.includes("UNIQUE constraint failed") ||
      msg.includes("PRIMARY KEY") ||
      msg.includes("constraint failed");

    if (!isDuplicateKey) {
      return {
        ok: false,
        dispatched: false,
        code: "PERSISTENCE_ERROR",
        message: "Failed to persist Telegram update",
        error: sanitizeErrorMessage(insertErr),
        updateId,
      };
    }

    const existing = await db.get(
      `SELECT update_id, status, claim_token, claimed_at, attempts, error, updated_at FROM ${p}telegram_updates WHERE update_id = :uid`,
      { ":uid": updateId }
    );

    if (existing?.status === "completed") {
      return {
        ok: true,
        dispatched: false,
        duplicate: true,
        status: "completed",
        updateId,
      };
    }

    const existingErr = String(existing?.error || "");
    if (
      existing?.status === "failed" &&
      (existingErr.startsWith(AMBIGUOUS_ERROR_PREFIX) ||
        existingErr.startsWith(PERMANENT_ERROR_PREFIX) ||
        existingErr.startsWith(RATE_LIMIT_INVALID_PREFIX) ||
        existingErr === INVALID_LEASE_TIMESTAMP_MARKER)
    ) {
      return {
        ok: true,
        dispatched: false,
        quarantined: true,
        status: "failed",
        reason: existingErr.startsWith(AMBIGUOUS_ERROR_PREFIX)
          ? "AMBIGUOUS_DELIVERY_QUARANTINED"
          : "PERMANENT_OR_INVALID_QUARANTINED",
        error: existingErr,
        attempts: Number(existing.attempts),
        updateId,
      };
    }
  }

  // Step 5 & 6: Atomic conditional claim with unique `claim_token`, `claimed_at` (Unix seconds),
  // attempt cap (`attempts < :maxAttempts`), and 429 `retry_after` cooldown at SQLite offset 41.
  const claimToken = options.claimTokenOverride || generateClaimToken(nowSec);
  const staleCutoff = nowSec - Math.max(1, leaseTimeoutSeconds);

  let claimRes;
  try {
    claimRes = await db.run(
      `UPDATE ${p}telegram_updates
       SET status = 'processing',
           claim_token = :token,
           claimed_at = :now,
           attempts = attempts + 1,
           updated_at = :now
       WHERE update_id = :uid
         AND (
           status = 'pending'
           OR (
             status = 'failed'
             AND attempts < :maxAttempts
             AND error IS NOT NULL
             AND error NOT LIKE 'AMBIGUOUS_TELEGRAM_DELIVERY:%'
             AND error NOT LIKE 'TELEGRAM_API_PERMANENT:%'
             AND error NOT LIKE 'TELEGRAM_API_RATE_LIMIT_INVALID:%'
             AND error != 'INVALID_PROCESSING_LEASE_TIMESTAMP'
             AND (
               error NOT LIKE 'TELEGRAM_API_RATE_LIMIT:%'
               OR (
                 error LIKE 'TELEGRAM_API_RATE_LIMIT:429:retry_after=%:%'
                 AND instr(substr(error, 41), ':') > 1
                 AND substr(error, 41, instr(substr(error, 41), ':') - 1) GLOB '[1-9]*'
                 AND substr(error, 41, instr(substr(error, 41), ':') - 1) NOT GLOB '*[^0-9]*'
                 AND :now >= updated_at + CAST(substr(error, 41, instr(substr(error, 41), ':') - 1) AS INTEGER)
               )
             )
           )
           OR (
             status = 'processing'
             AND attempts < :maxAttempts
             AND claimed_at IS NOT NULL
             AND typeof(claimed_at) = 'integer'
             AND claimed_at > 0
             AND claimed_at <= :cutoff
             AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_TELEGRAM_DELIVERY:%')
           )
         )`,
      {
        ":token": claimToken,
        ":now": nowSec,
        ":uid": updateId,
        ":cutoff": staleCutoff,
        ":maxAttempts": maxAttempts,
      }
    );
  } catch (claimErr) {
    return {
      ok: false,
      dispatched: false,
      code: "CLAIM_QUERY_ERROR",
      error: sanitizeErrorMessage(claimErr),
      updateId,
    };
  }

  const affectedCheck = hasVerifiedSingleRowAffected(claimRes);
  if (!affectedCheck.verified) {
    return {
      ok: false,
      dispatched: false,
      code: "UNVERIFIED_ROWS_AFFECTED",
      message: "Adapter did not return a verified numeric rowsAffected count; aborting dispatch",
      updateId,
    };
  }

  if (affectedCheck.count !== 1) {
    const current = await db.get(
      `SELECT status, attempts, error, updated_at FROM ${p}telegram_updates WHERE update_id = :uid`,
      { ":uid": updateId }
    );
    if (current?.status === "completed") {
      return {
        ok: true,
        dispatched: false,
        duplicate: true,
        status: "completed",
        updateId,
      };
    }
    const currErr = String(current?.error || "");
    if (current?.status === "failed") {
      if (
        currErr.startsWith(AMBIGUOUS_ERROR_PREFIX) ||
        currErr.startsWith(PERMANENT_ERROR_PREFIX) ||
        currErr.startsWith(RATE_LIMIT_INVALID_PREFIX) ||
        currErr === INVALID_LEASE_TIMESTAMP_MARKER ||
        (currErr.startsWith("TELEGRAM_API_RATE_LIMIT:") && !currErr.startsWith(RATE_LIMIT_RETRY_AFTER_PREFIX))
      ) {
        return {
          ok: true,
          dispatched: false,
          quarantined: true,
          status: "failed",
          reason: "QUARANTINED_NON_RETRYABLE",
          error: currErr,
          attempts: Number(current.attempts),
          updateId,
        };
      }
      if (Number(current.attempts) >= maxAttempts) {
        return {
          ok: true,
          dispatched: false,
          exhausted: true,
          status: "failed",
          reason: "MAX_ATTEMPTS_EXHAUSTED",
          error: currErr,
          attempts: Number(current.attempts),
          updateId,
        };
      }
      if (currErr.startsWith(RATE_LIMIT_RETRY_AFTER_PREFIX)) {
        const afterPrefix = currErr.slice(40);
        const colonIdx = afterPrefix.indexOf(":");
        const retryAfterSeconds = colonIdx > 0 ? Number(afterPrefix.slice(0, colonIdx)) : null;
        const retryAvailableAt =
          retryAfterSeconds && Number.isInteger(current.updated_at)
            ? Number(current.updated_at) + retryAfterSeconds
            : null;
        return {
          ok: false,
          dispatched: false,
          rateLimited: true,
          status: "failed",
          reason: "RATE_LIMIT_COOLDOWN_ACTIVE",
          retryAfterSeconds,
          retryAvailableAt,
          error: currErr,
          attempts: Number(current.attempts),
          updateId,
        };
      }
    }
    return {
      ok: true,
      dispatched: false,
      contested: true,
      status: current?.status || "unknown",
      reason: "CLAIM_NOT_ACQUIRED",
      updateId,
    };
  }

  // Verify claim ownership and unexpired lease in DB
  const ownership = await verifyActiveClaimOwnership(
    db,
    p,
    updateId,
    claimToken,
    nowSec,
    leaseTimeoutSeconds
  );
  if (!ownership.owned) {
    return {
      ok: true,
      dispatched: false,
      contested: true,
      reason: "CLAIM_OWNERSHIP_LOST",
      updateId,
    };
  }

  // Optional test hook to simulate slow execution / lease expiration before or after handler logic
  if (typeof options.onAfterClaim === "function") {
    await options.onAfterClaim({ updateId, claimToken, nowSec });
  }

  // Step 7 & 8: Execute handler logic and transition to `completed` or `failed` conditional on `claim_token`
  try {
    const dispatchResult = await executeClaimedUpdateLogic({
      normalized,
      db,
      apiClient,
      p,
      claimToken,
      nowSec,
      leaseTimeoutSeconds,
      maxAttempts,
      requiredChannel,
      webAppUrl,
      options,
    });

    if (typeof options.onBeforeComplete === "function") {
      await options.onBeforeComplete({ updateId, claimToken, nowSec });
    }

    const completeNowSec =
      options.completeNowSec !== undefined
        ? Number(options.completeNowSec)
        : options.nowSec !== undefined || ctx?.nowSec !== undefined
          ? nowSec
          : Math.floor(Date.now() / 1000);

    const completeRes = await db.run(
      `UPDATE ${p}telegram_updates
       SET status = 'completed',
           claim_token = NULL,
           claimed_at = NULL,
           error = NULL,
           updated_at = :now
       WHERE update_id = :uid
         AND claim_token = :token
         AND (
           status = 'processing'
           OR (
             status = 'failed'
             AND error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT_LEASE_EXPIRED'
           )
         )`,
      {
        ":now": completeNowSec,
        ":uid": updateId,
        ":token": claimToken,
      }
    );

    const completeCheck = hasVerifiedSingleRowAffected(completeRes);
    if (!completeCheck.verified || completeCheck.count !== 1) {
      return {
        ok: false,
        dispatched: true,
        completionFencedOut: true,
        code: "STALE_CLAIM_TOKEN_REJECTED",
        message: "Completion rejected because claim_token was superseded by a newer lease",
        updateId,
        claimToken,
      };
    }

    return {
      ok: true,
      dispatched: true,
      status: "completed",
      updateId,
      claimToken,
      attempts: Number(ownership.row.attempts),
      result: dispatchResult,
    };
  } catch (execErr) {
    if (execErr?.failureCategory === "STALE_CLAIM_LOST") {
      return {
        ok: false,
        dispatched: false,
        completionFencedOut: true,
        code: "STALE_WORKER_ABORTED_BEFORE_SEND",
        message: execErr.message,
        updateId,
        claimToken,
      };
    }

    const failNowSec =
      options.failNowSec !== undefined
        ? Number(options.failNowSec)
        : options.nowSec !== undefined || ctx?.nowSec !== undefined
          ? nowSec
          : Math.floor(Date.now() / 1000);
    const category = execErr?.failureCategory || "DB_ERROR";

    let sanitizedError;
    if (typeof execErr?.formattedError === "string" && execErr.formattedError.length > 0) {
      sanitizedError = execErr.formattedError;
    } else if (category === "TELEGRAM_API_AMBIGUOUS") {
      sanitizedError = `${AMBIGUOUS_ERROR_PREFIX}${sanitizeErrorMessage(execErr)}`;
    } else if (category === "TELEGRAM_API_PERMANENT") {
      sanitizedError = `${PERMANENT_ERROR_PREFIX}${sanitizeErrorMessage(execErr)}`;
    } else if (category === "TELEGRAM_API_REJECTED") {
      sanitizedError = `${TRANSIENT_ERROR_PREFIX}${sanitizeErrorMessage(execErr)}`;
    } else {
      sanitizedError = `${DB_ERROR_PREFIX} ${sanitizeErrorMessage(execErr)}`;
    }

    let failFenced = false;
    try {
      const failRes = await db.run(
        `UPDATE ${p}telegram_updates
         SET status = 'failed',
             claim_token = NULL,
             claimed_at = NULL,
             error = :err,
             updated_at = :now
         WHERE update_id = :uid
           AND claim_token = :token
           AND (
             status = 'processing'
             OR (
               status = 'failed'
               AND error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT_LEASE_EXPIRED'
             )
           )`,
        {
          ":err": sanitizedError,
          ":now": failNowSec,
          ":uid": updateId,
          ":token": claimToken,
        }
      );
      const failCheck = hasVerifiedSingleRowAffected(failRes);
      failFenced = !failCheck.verified || failCheck.count !== 1;
    } catch {
      failFenced = true;
    }

    return {
      ok: false,
      dispatched: false,
      status: "failed",
      failureCategory: category,
      ambiguousDelivery: category === "TELEGRAM_API_AMBIGUOUS",
      retryAfterSeconds: execErr?.retryAfter ?? null,
      fencedOutOnFail: failFenced,
      error: sanitizedError,
      updateId,
      claimToken,
    };
  }
}

export async function handleNativeMessageUpdate(payload, ctx = {}, options = {}) {
  return await dispatchTelegramUpdate(payload, ctx, {
    ...options,
    expectedType: "message",
  });
}

export async function handleNativeCallbackQueryUpdate(payload, ctx = {}, options = {}) {
  return await dispatchTelegramUpdate(payload, ctx, {
    ...options,
    expectedType: "callback_query",
  });
}
