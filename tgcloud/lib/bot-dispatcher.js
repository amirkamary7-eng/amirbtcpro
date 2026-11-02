// tgcloud/lib/bot-dispatcher.js
// Native Telegram Serverless Bot Dispatcher & Durable Update Lifecycle Engine (Phase 3.2.5-2).
//
// Designed for the isolated V8 Telegram Serverless runtime:
// - Uses native `sdk/db` and `sdk/api` (with dependency injection override via `ctx` for testing).
// - Zero Node.js built-ins, zero `process.env`, zero `Buffer`, zero npm packages.
// - Uses WebCrypto `crypto.getRandomValues` for unique `claim_token` generation.
// - Uses Unix Epoch Seconds (`Math.floor(Date.now() / 1000)` / `unixepoch()`) for all timestamps and leases.
// - Enforces strict `rowsAffected === 1` verification on atomic claims and fenced state transitions.

import { db as nativeDb } from "sdk/db";
import { api as nativeApi, BotApiError } from "sdk/api";
import { computeSha256Hex } from "./cascades.js";

export const DEFAULT_LEASE_TIMEOUT_SECONDS = 300;
export const DEFAULT_REQUIRED_CHANNEL = "@AmirBTC";
export const DEFAULT_WEBAPP_URL = "https://t.me/AmirBTCBot/app";

const AMBIGUOUS_ERROR_PREFIX = "AMBIGUOUS_TELEGRAM_DELIVERY:";
const TELEGRAM_API_ERROR_PREFIX = "TELEGRAM_API_ERROR:";
const DB_ERROR_PREFIX = "DB_ERROR:";

/**
 * Generates a cryptographically random hex token using standard WebCrypto `crypto.getRandomValues`.
 * Does not rely on `crypto.randomUUID` or Node.js `crypto`.
 */
export function generateClaimToken(nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("WEBCRYPTO_UNAVAILABLE: crypto.getRandomValues is required for claim_token generation");
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return `claim:${nowSec}:${hex}`;
}

/**
 * Sanitizes error messages before storing in `telegram_updates.error` so no tokens,
 * secrets, or sensitive credentials are ever persisted or leaked.
 */
export function sanitizeErrorMessage(err, maxLen = 300) {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error");
  const redacted = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "bot[REDACTED]")
    .replace(/app\d+:[A-Za-z0-9_-]+/gi, "app[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  return redacted.slice(0, maxLen);
}

/**
 * Determines whether a Telegram API failure occurred AFTER request transmission with an
 * ambiguous delivery outcome (e.g. network timeout, HTTP 502/504, connection reset).
 */
export function isAmbiguousTelegramError(err) {
  if (!err) return false;
  if (err.ambiguousDelivery === true) return true;
  const code = Number(err.code || err.error_code || err.status || 0);
  if (code === 502 || code === 504) return true;
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("aborted") ||
    msg.includes("network error") ||
    msg.includes("socket hang up") ||
    msg.includes("econnreset") ||
    msg.includes("ambiguous")
  );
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
  if (!payload || typeof payload !== "object") {
    return { ok: false, code: "INVALID_UPDATE_PAYLOAD", message: "Update payload must be a non-null object" };
  }

  let updateIdRaw = payload.update_id !== undefined ? payload.update_id : ctx?.update_id;
  let messageObj = null;
  let callbackQueryObj = null;
  let detectedType = null;

  if (payload.message && typeof payload.message === "object") {
    detectedType = "message";
    messageObj = payload.message;
  } else if (payload.edited_message && typeof payload.edited_message === "object") {
    detectedType = "message";
    messageObj = payload.edited_message;
  } else if (payload.callback_query && typeof payload.callback_query === "object") {
    detectedType = "callback_query";
    callbackQueryObj = payload.callback_query;
  } else if (
    expectedType === "message" &&
    payload.from &&
    typeof payload.from === "object" &&
    payload.chat &&
    typeof payload.chat === "object" &&
    payload.data === undefined
  ) {
    detectedType = "message";
    messageObj = payload;
  } else if (
    expectedType === "callback_query" &&
    payload.from &&
    typeof payload.from === "object" &&
    (payload.data !== undefined || payload.message !== undefined)
  ) {
    detectedType = "callback_query";
    callbackQueryObj = payload;
  }

  if (!detectedType) {
    return { ok: false, code: "UNSUPPORTED_UPDATE_TYPE", message: "Update is neither message nor callback_query" };
  }

  if (expectedType && detectedType !== expectedType) {
    return {
      ok: false,
      code: "HANDLER_TYPE_MISMATCH",
      message: `Expected ${expectedType} update but received ${detectedType}`,
    };
  }

  const updateId = Number(updateIdRaw);
  if (!Number.isSafeInteger(updateId) || updateId <= 0) {
    return { ok: false, code: "INVALID_UPDATE_ID", message: "Missing or invalid positive integer update_id" };
  }

  const fromUser = detectedType === "message" ? messageObj?.from : callbackQueryObj?.from;
  if (!fromUser || typeof fromUser !== "object") {
    return { ok: false, code: "MISSING_SENDER_IDENTITY", message: "Telegram update is missing sender `from` object" };
  }

  if (fromUser.is_bot === true) {
    return { ok: false, code: "BOT_SENDER_IGNORED", message: "Updates authored by bots are ignored" };
  }

  const userIdStr = fromUser.id !== undefined && fromUser.id !== null ? String(fromUser.id).trim() : "";
  if (!/^\d+$/.test(userIdStr)) {
    return { ok: false, code: "INVALID_SENDER_ID", message: "Sender `from.id` must be a numeric Telegram user ID" };
  }

  if (detectedType === "message") {
    const chatId = messageObj?.chat?.id;
    if (chatId === undefined || chatId === null) {
      return { ok: false, code: "MISSING_CHAT_ID", message: "Message update is missing chat.id" };
    }
  } else if (detectedType === "callback_query") {
    const cbId = callbackQueryObj?.id;
    if (cbId === undefined || cbId === null || String(cbId).trim() === "") {
      return { ok: false, code: "MISSING_CALLBACK_ID", message: "Callback query is missing id" };
    }
  }

  const canonicalUpdate =
    payload.update_id !== undefined
      ? payload
      : detectedType === "message"
        ? { update_id: updateId, message: messageObj }
        : { update_id: updateId, callback_query: callbackQueryObj };

  return {
    ok: true,
    updateId,
    updateType: detectedType,
    userId: userIdStr,
    user: {
      id: userIdStr,
      username: fromUser.username ? String(fromUser.username).trim() : null,
      first_name: fromUser.first_name ? String(fromUser.first_name).trim() : null,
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
 * Checks whether the current execution still holds the active `claim_token` on `telegram_updates`.
 */
async function verifyActiveClaimOwnership(db, p, updateId, claimToken) {
  const row = await db.get(
    `SELECT status, claim_token, attempts FROM ${p}telegram_updates WHERE update_id = :uid`,
    { ":uid": updateId }
  );
  if (!row || row.status !== "processing" || row.claim_token !== claimToken) {
    return { owned: false, row: row || null };
  }
  return { owned: true, row };
}

/**
 * Upserts the authenticated Telegram user in `${p}users` following Phase 1/2 schema conventions,
 * returning `{ userRow, isNewUser }`.
 */
async function upsertTelegramUser(db, p, user, nowSec) {
  const existing = await db.get(
    `SELECT telegram_id, channel_joined FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": user.id }
  );
  const isNewUser = !existing;

  await db.run(
    `INSERT INTO ${p}users (telegram_id, username, first_name, last_name, lang, last_active_at, bot_joined_at, is_premium, created_at, updated_at)
     VALUES (:uid, :un, :fn, :ln, :lang, :now, :now, :prem, :now, :now)
     ON CONFLICT(telegram_id) DO UPDATE SET
       username = COALESCE(:un, ${p}users.username),
       first_name = COALESCE(:fn, ${p}users.first_name),
       last_name = COALESCE(:ln, ${p}users.last_name),
       last_active_at = :now,
       bot_joined_at = COALESCE(${p}users.bot_joined_at, :now),
       is_premium = :prem,
       updated_at = :now`,
    {
      ":uid": user.id,
      ":un": user.username,
      ":fn": user.first_name,
      ":ln": user.last_name,
      ":lang": user.language_code,
      ":now": nowSec,
      ":prem": user.is_premium ? 1 : 0,
    }
  );

  const userRow = await db.get(
    `SELECT telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, created_at, updated_at
     FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": user.id }
  );

  return { userRow, isNewUser };
}

/**
 * Attributes a `/start ref_<inviterId>` referral using the Phase 1/2 anti-abuse rules:
 * - Rejects self-referral (`inviterId === userId`).
 * - Requires inviter to exist in `users`.
 * - Rejects deleted/tombstoned accounts (`deleted_users`).
 * - Rejects previously claimed reciprocal/historical pairs (`claimed_referral_pairs` SHA-256 hash).
 * - Uses `INSERT OR IGNORE INTO referrals` (unique `invitee_id`).
 */
async function attributeStartReferralIfEligible(db, p, userId, startParam, isNewUser) {
  if (!startParam) return { attributed: false, reason: null };
  const match = /^ref_(\d+)$/i.exec(String(startParam).trim());
  if (!match) return { attributed: false, reason: "INVALID_REF_PARAM" };

  const inviterId = match[1];
  if (inviterId === userId) {
    return { attributed: false, reason: "SELF_REFERRAL_FORBIDDEN" };
  }

  const existingRefForInvitee = await db.get(
    `SELECT id FROM ${p}referrals WHERE invitee_id = :uid`,
    { ":uid": userId }
  );
  if (existingRefForInvitee) {
    return { attributed: false, reason: "ALREADY_REFERRED" };
  }

  if (!isNewUser) {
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
    `SELECT telegram_id FROM ${p}deleted_users WHERE telegram_id = :uid`,
    { ":uid": userId }
  );
  if (tombstone) {
    return { attributed: false, reason: "TOMBSTONE_COOLDOWN" };
  }

  const pairHashForward = await computeSha256Hex(`${inviterId}:${userId}`);
  const pairHashReverse = await computeSha256Hex(`${userId}:${inviterId}`);
  const pairAlreadyClaimed = await db.get(
    `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash IN (:f, :r) LIMIT 1`,
    { ":f": pairHashForward, ":r": pairHashReverse }
  );
  if (pairAlreadyClaimed) {
    return { attributed: false, reason: "PAIR_ALREADY_CLAIMED" };
  }

  const reciprocalExisting = await db.get(
    `SELECT id FROM ${p}referrals WHERE inviter_id = :uid AND invitee_id = :inv LIMIT 1`,
    { ":uid": userId, ":inv": inviterId }
  );
  if (reciprocalExisting) {
    return { attributed: false, reason: "RECIPROCAL_REFERRAL_FORBIDDEN" };
  }

  const ins = await db.run(
    `INSERT OR IGNORE INTO ${p}referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source)
     VALUES (:inv, :uid, 0, 0, 'pending', 'bot_start')`,
    { ":inv": inviterId, ":uid": userId }
  );

  const check = hasVerifiedSingleRowAffected(ins);
  return {
    attributed: check.verified && check.count === 1,
    inviterId,
    reason: check.verified && check.count === 1 ? "ATTRIBUTED" : "INSERT_IGNORED",
  };
}

/**
 * Helper to invoke a Telegram Bot API method via `sdk/api` (`api.sendMessage`, `api.answerCallbackQuery`, etc.)
 * and classify errors into deterministic API rejections vs ambiguous post-transmission errors.
 */
async function callTelegramBotApi(apiClient, method, params) {
  if (!apiClient || typeof apiClient[method] !== "function") {
    const err = new Error(`SDK_API_METHOD_MISSING: api.${method} is not available`);
    err.failureCategory = "TELEGRAM_API_REJECTED";
    throw err;
  }

  try {
    const res = await apiClient[method](params);
    if (res && typeof res === "object" && res.ok === false) {
      const apiErr = new Error(
        `api.${method} returned ok=false [${res.error_code ?? "?"}]: ${res.description ?? "unknown error"}`
      );
      apiErr.code = res.error_code;
      apiErr.failureCategory = isAmbiguousTelegramError(res)
        ? "TELEGRAM_API_AMBIGUOUS"
        : "TELEGRAM_API_REJECTED";
      throw apiErr;
    }
    return res;
  } catch (err) {
    if (err.failureCategory) throw err;
    const classified = new Error(sanitizeErrorMessage(err));
    classified.code = err.code || err.error_code || null;
    classified.failureCategory = isAmbiguousTelegramError(err)
      ? "TELEGRAM_API_AMBIGUOUS"
      : "TELEGRAM_API_REJECTED";
    throw classified;
  }
}

/**
 * Builds the `/start` inline keyboard and message payload matching AmirBTC's contract.
 */
function buildStartMessageParams({ chatId, firstName, isJoined, requiredChannel, webAppUrl, startParam }) {
  const cleanChannel = String(requiredChannel || DEFAULT_REQUIRED_CHANNEL).replace(/^@/, "");
  let targetWebAppUrl = String(webAppUrl || DEFAULT_WEBAPP_URL);
  if (startParam) {
    const sep = targetWebAppUrl.includes("?") ? "&" : "?";
    targetWebAppUrl = `${targetWebAppUrl}${sep}startapp=${encodeURIComponent(startParam)}`;
  }

  if (!isJoined) {
    return {
      chat_id: chatId,
      text: `👋 به دستیار هوشمند امیر بی‌تی‌سی خوش آمدید!\n\n📌 برای استفاده از امکانات برنامه، ابتدا در کانال رسمی @${cleanChannel} عضو شوید.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: "📢 عضویت در کانال", url: `https://t.me/${cleanChannel}` }],
          [{ text: "✅ عضو شدم — ورود به اپلیکیشن", callback_data: "check_join" }],
        ],
      },
    };
  }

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

/**
 * Executes the domain logic for a claimed `message` or `callback_query` update.
 * Enforces a pre-send fencing check right before invoking `sdk/api` so a stale worker
 * whose DB phase exceeded its lease never sends a duplicate Telegram message.
 */
async function executeClaimedUpdateLogic({
  normalized,
  db,
  apiClient,
  p,
  claimToken,
  nowSec,
  requiredChannel,
  webAppUrl,
}) {
  const { updateId, updateType, user, message, callbackQuery } = normalized;

  // ── Phase A: Database State Updates (wrapped as DB stage) ─────────────────
  let userRow;
  let isNewUser;
  let referralResult = { attributed: false, reason: null };
  let startParam = null;
  let command = null;

  try {
    const upserted = await upsertTelegramUser(db, p, user, nowSec);
    userRow = upserted.userRow;
    isNewUser = upserted.isNewUser;

    if (updateType === "message") {
      const text = String(message.text || "").trim();
      if (/^\/start(?:@\S+)?(?:\s|$)/i.test(text)) {
        command = "/start";
        const parts = text.split(/\s+/);
        startParam = parts[1] ? String(parts[1]).trim() : null;
        if (startParam && /^ref_\d+$/i.test(startParam)) {
          referralResult = await attributeStartReferralIfEligible(db, p, user.id, startParam, isNewUser);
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

  // ── Pre-Send Fencing Verification ─────────────────────────────────────────
  // Verify we still hold the active claim_token before making external Telegram Bot API calls.
  const preSendCheck = await verifyActiveClaimOwnership(db, p, updateId, claimToken);
  if (!preSendCheck.owned) {
    const staleErr = new Error("STALE_WORKER_ABORTED_BEFORE_SEND: Claim ownership lost before Telegram API call");
    staleErr.failureCategory = "STALE_CLAIM_LOST";
    throw staleErr;
  }

  // ── Phase B: Telegram Bot API Dispatch (`sdk/api`) ────────────────────────
  if (updateType === "message") {
    const chatId = message.chat.id;
    const isJoined = Number(userRow?.channel_joined || 0) === 1;

    if (command === "/start") {
      const msgParams = buildStartMessageParams({
        chatId,
        firstName: user.first_name,
        isJoined,
        requiredChannel,
        webAppUrl,
        startParam,
      });
      await callTelegramBotApi(apiClient, "sendMessage", msgParams);
      return {
        handled: true,
        updateType: "message",
        command: "/start",
        userId: user.id,
        channelJoined: isJoined,
        startParam,
        referralAttributed: referralResult.attributed,
      };
    }

    if (command === "/help") {
      await callTelegramBotApi(apiClient, "sendMessage", {
        chat_id: chatId,
        text: "📖 راهنمای دستیار هوشمند AmirBTC:\n\n• /start — راه‌اندازی و ورود به مینی‌اپ\n• /help — نمایش این راهنما\n• برای دریافت پاداش روزانه و مدیریت هشدارهای قیمت از دکمه مینی‌اپ استفاده کنید.",
        reply_markup: {
          inline_keyboard: [[{ text: "🚀 ورود به مینی‌اپ AmirBTC", web_app: { url: webAppUrl } }]],
        },
      });
      return {
        handled: true,
        updateType: "message",
        command: "/help",
        userId: user.id,
      };
    }

    return {
      handled: true,
      updateType: "message",
      command: "non_command_message",
      userId: user.id,
    };
  }

  // `callback_query` handling
  const cbId = String(callbackQuery.id);
  const cbData = String(callbackQuery.data || "").trim();
  const chatId = callbackQuery.message?.chat?.id ?? user.id;
  const messageId = callbackQuery.message?.message_id;

  if (cbData === "check_join") {
    let isMember = Number(userRow?.channel_joined || 0) === 1;
    if (!isMember && typeof apiClient?.getChatMember === "function") {
      try {
        const memberRes = await callTelegramBotApi(apiClient, "getChatMember", {
          chat_id: requiredChannel,
          user_id: Number(user.id),
        });
        const status = memberRes?.status || memberRes?.result?.status || "";
        if (["creator", "administrator", "member"].includes(status) || (status === "restricted" && (memberRes?.is_member || memberRes?.result?.is_member))) {
          isMember = true;
          await db.run(
            `UPDATE ${p}users SET channel_joined = 1, channel_verified_at = :now, updated_at = :now WHERE telegram_id = :uid`,
            { ":now": nowSec, ":uid": user.id }
          );
        }
      } catch {
        // Non-fatal getChatMember error; falls back to not-joined alert
      }
    }

    if (isMember) {
      await callTelegramBotApi(apiClient, "answerCallbackQuery", {
        callback_query_id: cbId,
        text: "✅ عضویت تأیید شد! مینی‌اپ را باز کنید.",
        show_alert: false,
      });
      let editedMarkup = false;
      if (messageId && typeof apiClient?.editMessageReplyMarkup === "function") {
        try {
          await callTelegramBotApi(apiClient, "editMessageReplyMarkup", {
            chat_id: chatId,
            message_id: messageId,
            reply_markup: {
              inline_keyboard: [[{ text: "🚀 باز کردن مینی‌اپ", web_app: { url: webAppUrl } }]],
            },
          });
          editedMarkup = true;
        } catch {
          editedMarkup = false;
        }
      }
      if (!editedMarkup) {
        await callTelegramBotApi(apiClient, "sendMessage", {
          chat_id: chatId,
          text: "✅ عضویت شما در کانال رسمی تأیید شد.",
          reply_markup: {
            inline_keyboard: [[{ text: "🚀 باز کردن مینی‌اپ", web_app: { url: webAppUrl } }]],
          },
        });
      }
    } else {
      await callTelegramBotApi(apiClient, "answerCallbackQuery", {
        callback_query_id: cbId,
        text: "❌ هنوز عضو کانال نشده‌اید. ابتدا عضو شوید و دوباره کلیک کنید.",
        show_alert: true,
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

  if (cbData === "nav_checkin") {
    await callTelegramBotApi(apiClient, "answerCallbackQuery", {
      callback_query_id: cbId,
      text: "🎁 بخش پاداش روزانه",
      show_alert: false,
    });
    await callTelegramBotApi(apiClient, "sendMessage", {
      chat_id: chatId,
      text: "🎁 برای دریافت پاداش حضور روزانه (AB Token)، مینی‌اپ AmirBTC را باز کنید:",
      reply_markup: {
        inline_keyboard: [[{ text: "💎 ورود به بخش پاداش روزانه", web_app: { url: webAppUrl } }]],
      },
    });
    return {
      handled: true,
      updateType: "callback_query",
      callbackData: cbData,
      userId: user.id,
    };
  }

  if (cbData === "nav_watchlist") {
    await callTelegramBotApi(apiClient, "answerCallbackQuery", {
      callback_query_id: cbId,
      text: "📊 واچ‌لیست بازار",
      show_alert: false,
    });
    await callTelegramBotApi(apiClient, "sendMessage", {
      chat_id: chatId,
      text: "📊 واچ‌لیست لحظه‌ای ارزهای دیجیتال در مینی‌اپ AmirBTC فعال است:",
      reply_markup: {
        inline_keyboard: [[{ text: "📊 مشاهده واچ‌لیست", web_app: { url: webAppUrl } }]],
      },
    });
    return {
      handled: true,
      updateType: "callback_query",
      callbackData: cbData,
      userId: user.id,
    };
  }

  // Default callback acknowledgement
  await callTelegramBotApi(apiClient, "answerCallbackQuery", {
    callback_query_id: cbId,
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
 *
 * Lifecycle states in `telegram_updates`:
 * - `pending`: newly persisted update awaiting claim.
 * - `processing`: claimed with unique `claim_token` and `claimed_at` (Unix Epoch Seconds).
 * - `completed`: successfully processed and fenced by `claim_token`.
 * - `failed`: failed with sanitized `error` (`DB_ERROR:...`, `TELEGRAM_API_ERROR:...`, or `AMBIGUOUS_TELEGRAM_DELIVERY:...`).
 */
export async function dispatchTelegramUpdate(payload, ctx = {}, options = {}) {
  const db = options.db || ctx?.db || nativeDb;
  const apiClient = options.api || ctx?.api || nativeApi;
  const p = options.prefix ?? ctx?.prefix ?? "";
  const leaseTimeoutSeconds = Number(
    options.leaseTimeoutSeconds ?? ctx?.leaseTimeoutSeconds ?? DEFAULT_LEASE_TIMEOUT_SECONDS
  );
  const nowSec =
    options.nowSec !== undefined
      ? Number(options.nowSec)
      : ctx?.nowSec !== undefined
        ? Number(ctx.nowSec)
        : Math.floor(Date.now() / 1000);
  const requiredChannel = options.requiredChannel || ctx?.requiredChannel || DEFAULT_REQUIRED_CHANNEL;
  const webAppUrl = options.webAppUrl || ctx?.webAppUrl || DEFAULT_WEBAPP_URL;
  const expectedType = options.expectedType || null;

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
      `SELECT update_id, status, claim_token, claimed_at, attempts, error FROM ${p}telegram_updates WHERE update_id = :uid`,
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

    if (existing?.status === "failed" && String(existing.error || "").startsWith(AMBIGUOUS_ERROR_PREFIX)) {
      return {
        ok: true,
        dispatched: false,
        quarantined: true,
        status: "failed",
        reason: "AMBIGUOUS_DELIVERY_QUARANTINED",
        updateId,
      };
    }
  }

  // Step 5 & 6: Atomic conditional claim with unique `claim_token`, `claimed_at` (Unix seconds),
  // and strict `rowsAffected === 1` check (no synthetic fallback).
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
           OR (status = 'failed' AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_TELEGRAM_DELIVERY:%'))
           OR (status = 'processing' AND claimed_at IS NOT NULL AND claimed_at <= :cutoff)
         )`,
      {
        ":token": claimToken,
        ":now": nowSec,
        ":uid": updateId,
        ":cutoff": staleCutoff,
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
      `SELECT status, error FROM ${p}telegram_updates WHERE update_id = :uid`,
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
    return {
      ok: true,
      dispatched: false,
      contested: true,
      status: current?.status || "unknown",
      reason: "CLAIM_NOT_ACQUIRED",
      updateId,
    };
  }

  // Verify claim ownership in DB
  const ownership = await verifyActiveClaimOwnership(db, p, updateId, claimToken);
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
      requiredChannel,
      webAppUrl,
    });

    if (typeof options.onBeforeComplete === "function") {
      await options.onBeforeComplete({ updateId, claimToken, nowSec });
    }

    const completeNowSec =
      options.completeNowSec !== undefined ? Number(options.completeNowSec) : Math.floor(Date.now() / 1000);

    const completeRes = await db.run(
      `UPDATE ${p}telegram_updates
       SET status = 'completed',
           claim_token = NULL,
           error = NULL,
           updated_at = :now
       WHERE update_id = :uid
         AND status = 'processing'
         AND claim_token = :token`,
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
      options.failNowSec !== undefined ? Number(options.failNowSec) : Math.floor(Date.now() / 1000);
    const category = execErr?.failureCategory || "DB_ERROR";
    const prefixTag =
      category === "TELEGRAM_API_AMBIGUOUS"
        ? AMBIGUOUS_ERROR_PREFIX
        : category === "TELEGRAM_API_REJECTED"
          ? TELEGRAM_API_ERROR_PREFIX
          : DB_ERROR_PREFIX;
    const sanitizedError = `${prefixTag} ${sanitizeErrorMessage(execErr)}`;

    let failFenced = false;
    try {
      const failRes = await db.run(
        `UPDATE ${p}telegram_updates
         SET status = 'failed',
             claim_token = NULL,
             error = :err,
             updated_at = :now
         WHERE update_id = :uid
           AND status = 'processing'
           AND claim_token = :token`,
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
