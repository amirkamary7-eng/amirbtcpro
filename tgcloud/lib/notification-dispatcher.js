// ============================================================================
// Batch 3A — Telegram Outbox Dispatcher (`tgcloud/lib/notification-dispatcher.js`)
// ============================================================================
// Pure V8-isolate compatible Outbox Dispatcher for `notification_queue`:
// - Uses `sdk` exports (`api`, `InputFile`) with dependency injection for local testing.
// - Zero Node.js built-ins, zero `process.env`, zero `Buffer`.
// - Atomic commit point (`markNotificationSendInFlight`) checks ownership, unexpired lease,
//   R33 (`users`, `deleted_users`, `claim:acct_del:<uid>`), and maintenance locks before
//   transmitting any Telegram Bot API call.
// - Enforces At-Most-Once quarantine (`AMBIGUOUS_DELIVERY_OUTCOME`) after `SEND_IN_FLIGHT`
//   on timeouts (`Promise.race`), HTTP 5xx, network errors, or lease-expired crashes.
//   (Never claims Exactly-Once delivery because Telegram Bot API has no idempotency key.)
// ============================================================================

import * as sdkNamespace from "sdk";
import { api as nativeSdkApi } from "sdk/api";

const nativeApi = sdkNamespace.api || nativeSdkApi || null;
const NativeInputFile = sdkNamespace.InputFile || null;
import {
  claimNotificationBatch,
  markNotificationSendInFlight,
  ackNotification,
  releaseUnattemptedNotification,
  failNotification,
  markNotificationPermanentFailure,
  recordAmbiguousDelivery,
  sanitizeQueueErrorText,
} from "./s2s-queue.js";

export const DEFAULT_DISPATCH_BATCH_SIZE = 20;
export const DEFAULT_DISPATCH_LEASE_SECONDS = 120;
export const DEFAULT_SEND_TIMEOUT_MS = 8000;
export const MAX_SAFE_RETRY_AFTER_SECONDS = 31536000;
export const TELEGRAM_MESSAGE_MAX_LEN = 4096;
export const TELEGRAM_PHOTO_CAPTION_MAX_LEN = 1024;
export const MAX_AD_IMAGE_BYTES = 500 * 1024; // 500 KB

const AD_IMAGE_PATH_REGEX =
  /^(?:https?:\/\/[^/\s]+)?\/api\/advertisements\/image\/([A-Za-z0-9_-]{8,40})(?:[?#].*)?$/;
const AD_IMAGE_DIRECT_REGEX = /^adimg:([A-Za-z0-9_-]{8,40})$/;

const TELEGRAM_SUPPORTED_PHOTO_MIMES = Object.freeze(
  new Set(["image/jpeg", "image/png", "image/webp", "image/gif"])
);

const MIME_TO_EXT = Object.freeze({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
});

const TELEGRAM_HTML_STACK_TAGS = Object.freeze(
  new Set([
    "b",
    "strong",
    "i",
    "em",
    "u",
    "ins",
    "s",
    "strike",
    "del",
    "code",
    "pre",
    "a",
    "blockquote",
    "tg-spoiler",
    "span",
  ])
);

const AMBIGUOUS_PREFIX = "AMBIGUOUS_DELIVERY_OUTCOME:";
const PERMANENT_PREFIX = "TELEGRAM_API_PERMANENT:";
const TRANSIENT_PREFIX = "TELEGRAM_API_TRANSIENT:";
const RATE_LIMIT_PREFIX = "TELEGRAM_API_RATE_LIMIT:429:retry_after=";
const RATE_LIMIT_INVALID_PREFIX = "TELEGRAM_API_RATE_LIMIT_INVALID:";

export function escapeTelegramHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Validates Telegram 429 `retry_after` strictly without shortening valid values.
 */
export function parseTelegramRetryAfter(rawRetryAfter) {
  if (rawRetryAfter === undefined || rawRetryAfter === null) {
    return { valid: false, reason: "missing_retry_after" };
  }
  if (
    typeof rawRetryAfter !== "number" ||
    !Number.isFinite(rawRetryAfter) ||
    !Number.isSafeInteger(rawRetryAfter)
  ) {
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
 * Classifies a failed Telegram Bot API attempt after `SEND_IN_FLIGHT` was committed.
 */
export function classifyOutboxBotApiError(err, method = "sendMessage") {
  const code = Number(err?.code ?? err?.error_code ?? err?.status ?? 0) || 0;
  const rawDesc = String(err?.description ?? err?.message ?? err ?? "unknown error");
  const descLower = rawDesc.toLowerCase();
  const safeDesc = sanitizeQueueErrorText(rawDesc, 160);

  // 1. Ambiguous outcomes: timeouts, HTTP 5xx (even structured), network/abort failures
  const isTimeout =
    err?.isSendTimeout === true ||
    err?.name === "AbortError" ||
    code === 504 ||
    descLower.includes("timeout") ||
    descLower.includes("timed out") ||
    descLower.includes("etimedout") ||
    descLower.includes("aborted");

  const is5xx = code >= 500 && code < 600;
  const isNetwork =
    descLower.includes("fetch failed") ||
    descLower.includes("network error") ||
    descLower.includes("socket hang up") ||
    descLower.includes("econnreset") ||
    descLower.includes("econnrefused") ||
    descLower.includes("gateway timeout") ||
    descLower.includes("bad gateway") ||
    descLower.includes("service unavailable");

  if (err?.ambiguousDelivery === true || is5xx || isTimeout || isNetwork) {
    const subtype = isTimeout ? "TIMEOUT" : is5xx ? "HTTP_5XX" : "NETWORK";
    return {
      category: "AMBIGUOUS",
      ambiguousDelivery: true,
      permanent: false,
      retryable: false,
      formattedError: sanitizeQueueErrorText(
        `${AMBIGUOUS_PREFIX}${subtype}:${method}:${code || "NET"}:${safeDesc}`,
        240
      ),
    };
  }

  // 2. HTTP 429 Rate Limit
  if (code === 429) {
    const parsed = parseTelegramRetryAfter(err?.parameters?.retry_after ?? err?.retry_after);
    if (parsed.valid) {
      return {
        category: "RATE_LIMIT",
        ambiguousDelivery: false,
        permanent: false,
        retryable: true,
        retryAfter: parsed.retryAfter,
        formattedError: sanitizeQueueErrorText(
          `${RATE_LIMIT_PREFIX}${parsed.retryAfter}:${method}`,
          240
        ),
      };
    }
    return {
      category: "RATE_LIMIT_INVALID",
      ambiguousDelivery: false,
      permanent: false,
      retryable: true,
      retryAfter: null,
      formattedError: sanitizeQueueErrorText(
        `${RATE_LIMIT_INVALID_PREFIX}429:${parsed.reason}:${method}`,
        240
      ),
    };
  }

  // 3. Permanent rejections (user blocked/deleted/invalid chat, or deterministic 400 payload rejection)
  if (code === 404 && !descLower.includes("method not found")) {
    return {
      category: "PERMANENT",
      ambiguousDelivery: false,
      permanent: true,
      retryable: false,
      formattedError: sanitizeQueueErrorText(`${PERMANENT_PREFIX}${method}:404:${safeDesc}`, 240),
    };
  }

  if (code === 400 || code === 403) {
    const isPermissionIssue =
      descLower.includes("have no rights to send a message") ||
      descLower.includes("not enough rights") ||
      descLower.includes("chat_write_forbidden") ||
      descLower.includes("chat_admin_required") ||
      descLower.includes("need administrator rights") ||
      descLower.includes("bot is not a member of the");

    if (!isPermissionIssue) {
      const isPermanentTargetOrUser =
        descLower.includes("bot was blocked by the user") ||
        descLower.includes("user is deactivated") ||
        descLower.includes("chat not found") ||
        descLower.includes("peer_id_invalid") ||
        descLower.includes("user_id_invalid") ||
        descLower.includes("can't initiate conversation with a user") ||
        descLower.includes("bot can't send messages to bots") ||
        descLower.includes("chat_id is empty") ||
        descLower.includes("group chat was upgraded to a supergroup chat");

      const isPermanentPayload =
        code === 400 &&
        (descLower.includes("can't parse entities") ||
          descLower.includes("message is too long") ||
          descLower.includes("caption is too long") ||
          descLower.includes("wrong file identifier") ||
          descLower.includes("wrong type of the web page content") ||
          descLower.includes("button_url_invalid") ||
          descLower.includes("reply_markup") ||
          descLower.includes("inline keyboard") ||
          descLower.includes("text must be non-empty") ||
          descLower.includes("photo_invalid_dimensions"));

      if (isPermanentTargetOrUser || isPermanentPayload) {
        return {
          category: "PERMANENT",
          ambiguousDelivery: false,
          permanent: true,
          retryable: false,
          formattedError: sanitizeQueueErrorText(
            `${PERMANENT_PREFIX}${method}:${code}:${safeDesc}`,
            240
          ),
        };
      }
    }
  }

  // 4. Deterministic non-ambiguous, non-permanent rejection -> retryable with backoff
  return {
    category: "RETRYABLE",
    ambiguousDelivery: false,
    permanent: false,
    retryable: true,
    formattedError: sanitizeQueueErrorText(
      `${TRANSIENT_PREFIX}${method}:${code || "ERR"}:${safeDesc}`,
      240
    ),
  };
}

/**
 * Safely truncates plain text or Telegram HTML without breaking surrogate pairs,
 * HTML `<tags>`, `&entities;`, or leaving open formatting tags unclosed.
 */
export function truncateSafeTelegramText(rawText, maxLen, parseMode = null) {
  const s = String(rawText ?? "");
  const limit = Math.max(8, Number(maxLen) || TELEGRAM_MESSAGE_MAX_LEN);
  const mode = String(parseMode || "").toUpperCase();

  if (mode !== "HTML") {
    const cps = Array.from(s);
    if (cps.length <= limit && s.length <= limit) return s;
    let out = "";
    for (const cp of cps) {
      if (out.length + cp.length + 1 > limit) break;
      out += cp;
    }
    return `${out}…`;
  }

  if (s.length <= limit) {
    return s;
  }

  // Tokenize HTML into tags, entities, and single Unicode codepoints
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === "<") {
      const rest = s.slice(i);
      const tagMatch = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]*)?\/?>/.exec(rest);
      if (tagMatch) {
        const rawTag = tagMatch[0];
        const isClosing = rawTag.startsWith("</");
        const isSelfClosing = rawTag.endsWith("/>") || /^<br\b/i.test(rawTag);
        const nameMatch = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(rawTag);
        const tagName = nameMatch ? nameMatch[1].toLowerCase() : "";
        tokens.push({ kind: "tag", raw: rawTag, tagName, isClosing, isSelfClosing });
        i += rawTag.length;
        continue;
      }
    }
    if (s[i] === "&") {
      const rest = s.slice(i);
      const entMatch = /^&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/.exec(rest);
      if (entMatch) {
        tokens.push({ kind: "entity", raw: entMatch[0] });
        i += entMatch[0].length;
        continue;
      }
    }
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    tokens.push({ kind: "char", raw: ch });
    i += ch.length;
  }

  function closingSuffixLen(stack) {
    let total = 0;
    for (let idx = stack.length - 1; idx >= 0; idx--) {
      total += stack[idx].length + 3; // "</" + tag + ">"
    }
    return total;
  }

  const openStack = [];
  let out = "";
  let truncated = false;

  for (const tok of tokens) {
    const nextStack = openStack.slice();
    if (tok.kind === "tag") {
      if (tok.isClosing) {
        const popIdx = nextStack.lastIndexOf(tok.tagName);
        if (popIdx !== -1) {
          nextStack.splice(popIdx, 1);
        }
      } else if (!tok.isSelfClosing && TELEGRAM_HTML_STACK_TAGS.has(tok.tagName)) {
        nextStack.push(tok.tagName);
      }
    }

    const reserve = 1 + closingSuffixLen(nextStack); // "…" + closing tags
    if (out.length + tok.raw.length + reserve > limit) {
      truncated = true;
      break;
    }

    out += tok.raw;
    openStack.length = 0;
    for (const t of nextStack) openStack.push(t);
  }

  let closingSuffix = "";
  for (let idx = openStack.length - 1; idx >= 0; idx--) {
    closingSuffix += `</${openStack[idx]}>`;
  }

  if (truncated) {
    // Trim dangling whitespace before ellipsis if room exists
    out = out.replace(/\s+$/, "");
    while (out.length + 1 + closingSuffix.length > limit && out.length > 0) {
      out = out.slice(0, -1);
    }
    return `${out}…${closingSuffix}`;
  }

  return `${out}${closingSuffix}`;
}

function safeParseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function verifyAdImageMagicBytes(mime, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
  if (mime === "image/png") {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === "image/gif") {
    return (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    );
  }
  if (mime === "image/webp") {
    return (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

function decodeBase64ToUint8Array(rawMime, rawBase64) {
  const mime = String(rawMime || "").trim().toLowerCase().split(";")[0];
  if (mime === "image/avif") {
    return { ok: false, code: "AD_IMAGE_UNSUPPORTED_FOR_TELEGRAM" };
  }
  if (!TELEGRAM_SUPPORTED_PHOTO_MIMES.has(mime)) {
    return { ok: false, code: "AD_IMAGE_UNSUPPORTED_MEDIA_TYPE" };
  }
  const cleanB64 = String(rawBase64 || "").replace(/\s+/g, "");
  if (!cleanB64 || cleanB64.length > Math.ceil((MAX_AD_IMAGE_BYTES * 4) / 3) + 16) {
    return { ok: false, code: "AD_IMAGE_INVALID_SIZE" };
  }
  if (!/^[A-Za-z0-9+/]+=*$/.test(cleanB64)) {
    return { ok: false, code: "AD_IMAGE_INVALID_BASE64" };
  }
  let binStr;
  try {
    binStr = atob(cleanB64);
  } catch {
    return { ok: false, code: "AD_IMAGE_INVALID_BASE64" };
  }
  if (!binStr || binStr.length === 0 || binStr.length > MAX_AD_IMAGE_BYTES) {
    return { ok: false, code: "AD_IMAGE_INVALID_SIZE" };
  }
  const bytes = new Uint8Array(binStr.length);
  for (let idx = 0; idx < binStr.length; idx++) {
    bytes[idx] = binStr.charCodeAt(idx);
  }
  if (!verifyAdImageMagicBytes(mime, bytes)) {
    return { ok: false, code: "AD_IMAGE_MAGIC_BYTES_MISMATCH" };
  }
  return { ok: true, contentType: mime, bytes };
}

function extractInternalAdImageId(rawPhotoRef) {
  if (typeof rawPhotoRef !== "string") return null;
  const trimmed = rawPhotoRef.trim();
  const pathMatch = AD_IMAGE_PATH_REGEX.exec(trimmed);
  if (pathMatch) return pathMatch[1];
  const directMatch = AD_IMAGE_DIRECT_REGEX.exec(trimmed);
  if (directMatch) return directMatch[1];
  return null;
}

async function resolveTelegramPhotoParam(db, p, rawPhotoRef, InputFileClass) {
  if (!rawPhotoRef) return { ok: true, photo: null };
  if (typeof rawPhotoRef !== "string") {
    return { ok: false, code: "INVALID_PHOTO_URL" };
  }
  const trimmed = rawPhotoRef.trim();
  if (!trimmed) return { ok: true, photo: null };

  const adImgId = extractInternalAdImageId(trimmed);
  if (adImgId) {
    const row = await db.get(
      `SELECT title, sections FROM ${p}app_content WHERE id = :cid`,
      { ":cid": `adimg:${adImgId}` }
    );
    if (!row || !row.sections) {
      return { ok: false, code: "AD_IMAGE_NOT_FOUND" };
    }

    let rawMime = "";
    let rawBase64 = "";
    const secStr = String(row.sections || "");
    if (secStr.trim().startsWith("{")) {
      const parsed = safeParseJsonObject(secStr);
      if (!parsed) {
        return { ok: false, code: "AD_IMAGE_CORRUPT_METADATA" };
      }
      rawMime = String(parsed.content_type || parsed.contentType || row.title || "");
      rawBase64 = String(parsed.base64 || "");
    } else {
      const nlIdx = secStr.indexOf("\n");
      if (nlIdx > 0) {
        rawMime = secStr.slice(0, nlIdx).trim();
        rawBase64 = secStr.slice(nlIdx + 1).trim();
      } else {
        rawMime = String(row.title || "").trim();
        rawBase64 = secStr.trim();
      }
    }

    const decoded = decodeBase64ToUint8Array(rawMime, rawBase64);
    if (!decoded.ok) {
      return { ok: false, code: decoded.code };
    }

    if (typeof InputFileClass !== "function") {
      return { ok: false, code: "SDK_INPUT_FILE_UNAVAILABLE" };
    }
    const ext = MIME_TO_EXT[decoded.contentType] || "bin";
    const fileObj = new InputFileClass(decoded.bytes, `${adImgId}.${ext}`, {
      type: decoded.contentType,
    });
    return { ok: true, photo: fileObj, isInternalAdImage: true, contentType: decoded.contentType };
  }

  // External HTTPS image URL
  if (/^https:\/\/[^\s\u0000-\u001f\u007f]+$/i.test(trimmed) && !/^https:\/\/[^/]*@/.test(trimmed)) {
    return { ok: true, photo: trimmed, isInternalAdImage: false };
  }

  return { ok: false, code: "INVALID_PHOTO_URL" };
}

function buildReplyMarkup(payload, tx) {
  const rawMarkup = tx?.reply_markup ?? payload?.reply_markup ?? null;
  if (rawMarkup && typeof rawMarkup === "object" && !Array.isArray(rawMarkup)) {
    return rawMarkup;
  }
  const btnText = tx?.buttonText || payload?.metadata?.button_text || payload?.metadata?.button_label;
  const btnUrl = tx?.buttonUrl || payload?.metadata?.button_url;
  if (typeof btnText === "string" && btnText.trim() && typeof btnUrl === "string" && /^https?:\/\//i.test(btnUrl.trim())) {
    return {
      inline_keyboard: [[{ text: btnText.trim(), url: btnUrl.trim() }]],
    };
  }
  return null;
}

/**
 * Normalizes any of the 6 AmirBTC producers into a clean Bot API descriptor:
 * `{ ok: true, method: "sendMessage"|"sendPhoto", chatId, text, parseMode, replyMarkup, disableWebPagePreview, rawPhotoRef }`
 */
export function normalizeOutboxNotification(row) {
  const payload = safeParseJsonObject(row?.payload);
  if (!payload) {
    return { ok: false, code: "INVALID_PAYLOAD_JSON" };
  }

  const chatId = String(payload.chat_id || row?.user_id || "").trim();
  if (!chatId) {
    return { ok: false, code: "INVALID_PAYLOAD_CHAT_ID" };
  }

  const tx = safeParseJsonObject(payload.telegramExtra) || {};
  const rawParseMode = tx.parse_mode ?? payload.parse_mode ?? null;
  const parseModeUpper =
    typeof rawParseMode === "string" && rawParseMode.trim()
      ? rawParseMode.trim().toUpperCase()
      : null;
  const parseMode = parseModeUpper === "HTML" ? "HTML" : null;

  let bodyText = "";
  const type = String(payload.type || "");

  if (type === "price_alert_triggered" && !payload.text && !payload.message) {
    const sym = String(payload.symbol || "ASSET").trim();
    const targetPrice = payload.target_price != null ? String(payload.target_price) : "-";
    const triggerPrice = payload.trigger_price != null ? String(payload.trigger_price) : "-";
    bodyText = `🔔 هشدار قیمت ${sym}\nقیمت هدف: ${targetPrice}\nقیمت فعلی: ${triggerPrice}`;
  } else if (typeof payload.text === "string" && payload.text.trim()) {
    // Pre-formatted producers (/start and membership_welcome): keep intact without double-escaping
    bodyText = payload.text;
  } else {
    const title = payload.title != null ? String(payload.title).trim() : "";
    const message = payload.message != null ? String(payload.message) : "";

    if (parseMode === "HTML") {
      const alreadyEscaped = payload.html_escaped === true;
      const safeTitle = title ? (alreadyEscaped ? title : escapeTelegramHtml(title)) : "";
      const safeMessage = message ? (alreadyEscaped ? message : escapeTelegramHtml(message)) : "";
      if (safeTitle && safeMessage) {
        bodyText = `<b>${safeTitle}</b>\n\n${safeMessage}`;
      } else if (safeTitle) {
        bodyText = `<b>${safeTitle}</b>`;
      } else {
        bodyText = safeMessage;
      }
    } else {
      if (title && message) {
        bodyText = `${title}\n\n${message}`;
      } else if (title) {
        bodyText = title;
      } else {
        bodyText = message;
      }
    }
  }

  const rawPhotoRef =
    tx.photo || tx.photoUrl || payload.photo || payload.metadata?.image_url || null;
  const hasPhoto = typeof rawPhotoRef === "string" && rawPhotoRef.trim().length > 0;
  const method = hasPhoto ? "sendPhoto" : "sendMessage";

  if (!hasPhoto && !String(bodyText || "").trim()) {
    return { ok: false, code: "INVALID_PAYLOAD_EMPTY_TEXT" };
  }

  const maxLen = hasPhoto ? TELEGRAM_PHOTO_CAPTION_MAX_LEN : TELEGRAM_MESSAGE_MAX_LEN;
  const finalText = String(bodyText || "").trim()
    ? truncateSafeTelegramText(bodyText, maxLen, parseMode)
    : "";

  const replyMarkup = buildReplyMarkup(payload, tx);
  const disableWebPagePreview = hasPhoto
    ? undefined
    : tx.disable_web_page_preview !== undefined
      ? Boolean(tx.disable_web_page_preview)
      : payload.disable_web_page_preview !== undefined
        ? Boolean(payload.disable_web_page_preview)
        : true;

  return {
    ok: true,
    method,
    chatId,
    text: finalText,
    parseMode,
    replyMarkup,
    disableWebPagePreview,
    rawPhotoRef: hasPhoto ? String(rawPhotoRef).trim() : null,
  };
}

async function isOutboxMaintenanceActive(db, p, nowSec) {
  const row = await db.get(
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
  return Boolean(row);
}

async function invokeBotApiWithTimeout(apiClient, method, params, timeoutMs) {
  if (!apiClient || typeof apiClient[method] !== "function") {
    const missingErr = new Error(`SDK_API_METHOD_MISSING: api.${method} is unavailable`);
    missingErr.code = 500;
    missingErr.method = method;
    missingErr.ambiguousDelivery = false;
    throw missingErr;
  }

  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_SEND_TIMEOUT_MS);
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Telegram API ${method} timed out after ${effectiveTimeoutMs}ms`);
      err.isSendTimeout = true;
      err.code = 504;
      err.method = method;
      reject(err);
    }, effectiveTimeoutMs);
  });

  try {
    const res = await Promise.race([Promise.resolve().then(() => apiClient[method](params)), timeoutPromise]);
    if (res && typeof res === "object" && res.ok === false) {
      const envErr = new Error(
        `api.${method} failed [${res.error_code ?? "?"}]: ${res.description ?? "unknown error"}`
      );
      envErr.code = res.error_code;
      envErr.description = res.description;
      envErr.method = method;
      envErr.parameters = res.parameters;
      throw envErr;
    }
    return res;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function validateStrictClockCandidate(raw) {
  if (
    raw !== null &&
    raw !== undefined &&
    (typeof raw === "object" || typeof raw === "function") &&
    typeof raw.then === "function"
  ) {
    // Neutralize any rejected thenable/Promise so Node/V8 does not crash with UnhandledPromiseRejection
    try {
      raw.then(undefined, () => {});
    } catch {
      // Ignore sync throw while attaching noop handler
    }
    return { ok: false, code: "CLOCK_ASYNC_UNSUPPORTED" };
  }
  if (typeof raw !== "number") {
    return { ok: false, code: "CLOCK_INVALID_TYPE" };
  }
  if (!Number.isFinite(raw)) {
    return { ok: false, code: "CLOCK_NON_FINITE" };
  }
  const floored = Math.floor(raw);
  if (!Number.isSafeInteger(floored) || floored <= 0) {
    return { ok: false, code: "CLOCK_NON_POSITIVE" };
  }
  return { ok: true, value: floored };
}

/**
 * Claims and dispatches ready notifications from `notification_queue`.
 */
export async function dispatchNotificationBatch(db, options = {}) {
  const p = options.prefix || "";
  const apiClient = options.apiClient || nativeApi;
  const InputFileClass = options.InputFileClass || NativeInputFile;
  const workerId = String(options.workerId || "dispatcher");
  const batchSize = Math.max(1, Number(options.batchSize || DEFAULT_DISPATCH_BATCH_SIZE));
  const leaseTimeoutSeconds = Math.max(
    5,
    Number(options.leaseTimeoutSeconds || DEFAULT_DISPATCH_LEASE_SECONDS)
  );
  const sendTimeoutMs = Math.max(50, Number(options.sendTimeoutMs || DEFAULT_SEND_TIMEOUT_MS));

  // L-2: Explicit Telegram channel isolation — omitting channel defaults strictly to "telegram".
  // Unsupported / non-telegram channels are never claimed or auto-ACKed as sent.
  const rawChannelOpt = options.channel;
  const requestedChannel =
    rawChannelOpt === undefined ||
    rawChannelOpt === null ||
    (typeof rawChannelOpt === "string" && rawChannelOpt.trim() === "")
      ? "telegram"
      : String(rawChannelOpt).trim();

  if (requestedChannel !== "telegram") {
    return {
      ok: false,
      error: "UNSUPPORTED_DISPATCH_CHANNEL",
      channel: requestedChannel,
      skippedMaintenance: false,
      claimed: 0,
      expiredAmbiguousQuarantined: 0,
      expiredExhaustedFailed: 0,
      sent: 0,
      retried: 0,
      failedPermanent: 0,
      ambiguous: 0,
      released: 0,
      staleAborted: 0,
      rateLimited: { hit: false, retryAfter: null },
      clockError: null,
      clockErrors: [],
      details: [],
    };
  }

  // F-M1-01 / F-M1-02: Validate clock configuration and enforce strict monotonic positive seconds
  const hasResolveNowSec = options.resolveNowSec !== undefined && options.resolveNowSec !== null;
  if (hasResolveNowSec && typeof options.resolveNowSec !== "function") {
    const errInfo = { stage: "batch_init", code: "CLOCK_INVALID_RESOLVER" };
    return {
      ok: false,
      error: errInfo.code,
      channel: "telegram",
      skippedMaintenance: false,
      claimed: 0,
      expiredAmbiguousQuarantined: 0,
      expiredExhaustedFailed: 0,
      sent: 0,
      retried: 0,
      failedPermanent: 0,
      ambiguous: 0,
      released: 0,
      staleAborted: 0,
      rateLimited: { hit: false, retryAfter: null },
      clockError: errInfo,
      clockErrors: [errInfo],
      details: [],
    };
  }
  if (hasResolveNowSec && options.resolveNowSec.constructor?.name === "AsyncFunction") {
    const errInfo = { stage: "batch_init", code: "CLOCK_ASYNC_UNSUPPORTED" };
    return {
      ok: false,
      error: errInfo.code,
      channel: "telegram",
      skippedMaintenance: false,
      claimed: 0,
      expiredAmbiguousQuarantined: 0,
      expiredExhaustedFailed: 0,
      sent: 0,
      retried: 0,
      failedPermanent: 0,
      ambiguous: 0,
      released: 0,
      staleAborted: 0,
      rateLimited: { hit: false, retryAfter: null },
      clockError: errInfo,
      clockErrors: [errInfo],
      details: [],
    };
  }

  const hasFixedNowSec = options.nowSec !== undefined && options.nowSec !== null;
  let fixedNowSec = null;
  if (hasFixedNowSec) {
    const fixedCheck = validateStrictClockCandidate(options.nowSec);
    if (!fixedCheck.ok) {
      const errInfo = { stage: "batch_init", code: fixedCheck.code };
      return {
        ok: false,
        error: fixedCheck.code,
        channel: "telegram",
        skippedMaintenance: false,
        claimed: 0,
        expiredAmbiguousQuarantined: 0,
        expiredExhaustedFailed: 0,
        sent: 0,
        retried: 0,
        failedPermanent: 0,
        ambiguous: 0,
        released: 0,
        staleAborted: 0,
        rateLimited: { hit: false, retryAfter: null },
        clockError: errInfo,
        clockErrors: [errInfo],
        details: [],
      };
    }
    fixedNowSec = fixedCheck.value;
  }

  let lastValidNowSec = null;
  const clockErrors = [];

  function readEffectiveNowSec(stage) {
    if (hasResolveNowSec) {
      let raw;
      try {
        raw = options.resolveNowSec();
      } catch (err) {
        return {
          ok: false,
          stage,
          code: "CLOCK_RESOLVER_THREW",
          detail: sanitizeQueueErrorText(err, 120),
        };
      }
      const checked = validateStrictClockCandidate(raw);
      if (!checked.ok) {
        return { ok: false, stage, code: checked.code };
      }
      const effective =
        lastValidNowSec !== null ? Math.max(lastValidNowSec, checked.value) : checked.value;
      lastValidNowSec = effective;
      return { ok: true, nowSec: effective };
    }

    if (fixedNowSec !== null) {
      lastValidNowSec = fixedNowSec;
      return { ok: true, nowSec: fixedNowSec };
    }

    const wall = validateStrictClockCandidate(Math.floor(Date.now() / 1000));
    if (!wall.ok) {
      return { ok: false, stage, code: wall.code };
    }
    const effective =
      lastValidNowSec !== null ? Math.max(lastValidNowSec, wall.value) : wall.value;
    lastValidNowSec = effective;
    return { ok: true, nowSec: effective };
  }

  const startClock = readEffectiveNowSec("batch_start");
  if (!startClock.ok) {
    const errInfo = {
      stage: startClock.stage,
      code: startClock.code,
      ...(startClock.detail ? { detail: startClock.detail } : {}),
    };
    return {
      ok: false,
      error: startClock.code,
      channel: "telegram",
      skippedMaintenance: false,
      claimed: 0,
      expiredAmbiguousQuarantined: 0,
      expiredExhaustedFailed: 0,
      sent: 0,
      retried: 0,
      failedPermanent: 0,
      ambiguous: 0,
      released: 0,
      staleAborted: 0,
      rateLimited: { hit: false, retryAfter: null },
      clockError: errInfo,
      clockErrors: [errInfo],
      details: [],
    };
  }
  const nowSec = startClock.nowSec;

  if (await isOutboxMaintenanceActive(db, p, nowSec)) {
    return {
      ok: true,
      skippedMaintenance: true,
      channel: "telegram",
      claimed: 0,
      expiredAmbiguousQuarantined: 0,
      expiredExhaustedFailed: 0,
      sent: 0,
      retried: 0,
      failedPermanent: 0,
      ambiguous: 0,
      released: 0,
      staleAborted: 0,
      rateLimited: { hit: false, retryAfter: null },
      clockError: null,
      clockErrors: [],
      details: [],
    };
  }

  const claim = await claimNotificationBatch(
    db,
    {
      workerId,
      batchSize,
      leaseTimeoutSeconds,
      channel: "telegram",
    },
    { prefix: p, nowSec }
  );

  const summary = {
    ok: true,
    skippedMaintenance: false,
    channel: "telegram",
    claimToken: claim.claimToken,
    claimed: claim.items.length,
    expiredAmbiguousQuarantined: claim.expiredAmbiguousCount || 0,
    expiredExhaustedFailed: claim.expiredExhaustedCount || 0,
    sent: 0,
    retried: 0,
    failedPermanent: 0,
    ambiguous: 0,
    released: 0,
    staleAborted: 0,
    rateLimited: { hit: false, retryAfter: null },
    clockError: null,
    clockErrors,
    details: [],
  };

  async function releaseUnattemptedFromIndex(startIdx, clockFailure) {
    const errInfo = {
      itemId: claim.items[startIdx]?.id ?? null,
      stage: clockFailure.stage,
      code: clockFailure.code,
      ...(clockFailure.detail ? { detail: clockFailure.detail } : {}),
    };
    clockErrors.push(errInfo);
    summary.ok = false;
    summary.error = clockFailure.code;
    summary.clockError = errInfo;

    for (let rIdx = startIdx; rIdx < claim.items.length; rIdx++) {
      const rem = claim.items[rIdx];
      const rel = await releaseUnattemptedNotification(
        db,
        { id: rem.id, claimToken: claim.claimToken, nextRetryAt: null },
        { prefix: p }
      );
      if (rel.ok) {
        summary.released++;
        summary.details.push({
          id: rem.id,
          outcome: "released_clock_error",
          reason: clockFailure.code,
        });
      } else {
        summary.staleAborted++;
        summary.details.push({
          id: rem.id,
          outcome: "stale_release_mismatch",
          reason: clockFailure.code,
        });
      }
    }
  }

  for (let idx = 0; idx < claim.items.length; idx++) {
    const item = claim.items[idx];
    const itemStartClock = readEffectiveNowSec("item_start");
    if (!itemStartClock.ok) {
      await releaseUnattemptedFromIndex(idx, itemStartClock);
      break;
    }
    let currentNowSec = itemStartClock.nowSec;

    // L-2 defense-in-depth: never send or auto-ACK non-telegram rows if ever returned
    if (String(item.channel || "") !== "telegram") {
      const rel = await releaseUnattemptedNotification(
        db,
        { id: item.id, claimToken: claim.claimToken, nextRetryAt: null },
        { prefix: p }
      );
      if (rel.ok) {
        summary.released++;
        summary.details.push({
          id: item.id,
          outcome: "released_unsupported_channel",
          channel: item.channel ?? null,
        });
      } else {
        summary.staleAborted++;
        summary.details.push({ id: item.id, outcome: "stale_claim_lost" });
      }
      continue;
    }

    // Check maintenance before preparing payload/media (release remaining unattempted items cleanly)
    if (await isOutboxMaintenanceActive(db, p, currentNowSec)) {
      summary.skippedMaintenance = true;
      for (let rIdx = idx; rIdx < claim.items.length; rIdx++) {
        const rem = claim.items[rIdx];
        const rel = await releaseUnattemptedNotification(
          db,
          { id: rem.id, claimToken: claim.claimToken, nextRetryAt: null },
          { prefix: p }
        );
        if (rel.ok) {
          summary.released++;
          summary.details.push({ id: rem.id, outcome: "released_maintenance" });
        } else {
          summary.staleAborted++;
          summary.details.push({ id: rem.id, outcome: "stale_release_mismatch" });
        }
      }
      break;
    }

    const normalized = normalizeOutboxNotification(item);
    if (!normalized.ok) {
      const preFailClock = readEffectiveNowSec("pre_permanent_failure");
      if (!preFailClock.ok) {
        await releaseUnattemptedFromIndex(idx, preFailClock);
        break;
      }
      const perm = await markNotificationPermanentFailure(
        db,
        { id: item.id, claimToken: claim.claimToken, errorText: `${PERMANENT_PREFIX}${normalized.code}` },
        { prefix: p, nowSec: preFailClock.nowSec }
      );
      if (perm.ok) {
        summary.failedPermanent++;
        summary.details.push({ id: item.id, outcome: "failed_permanent", reason: normalized.code });
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    let photoValue = null;
    if (normalized.method === "sendPhoto") {
      const mediaRes = await resolveTelegramPhotoParam(
        db,
        p,
        normalized.rawPhotoRef,
        InputFileClass
      );
      if (!mediaRes.ok) {
        const preMediaFailClock = readEffectiveNowSec("pre_media_failure");
        if (!preMediaFailClock.ok) {
          await releaseUnattemptedFromIndex(idx, preMediaFailClock);
          break;
        }
        const perm = await markNotificationPermanentFailure(
          db,
          {
            id: item.id,
            claimToken: claim.claimToken,
            errorText: `${PERMANENT_PREFIX}${mediaRes.code}`,
          },
          { prefix: p, nowSec: preMediaFailClock.nowSec }
        );
        if (perm.ok) {
          summary.failedPermanent++;
          summary.details.push({ id: item.id, outcome: "failed_permanent", reason: mediaRes.code });
        } else {
          summary.staleAborted++;
        }
        continue;
      }
      photoValue = mediaRes.photo;
    }

    // Optional fault-injection hook strictly BEFORE commit point for deterministic concurrency tests
    if (typeof options.onBeforeSendInFlight === "function") {
      await options.onBeforeSendInFlight({ item, claimToken: claim.claimToken, nowSec: currentNowSec });
    }

    // M-1 / F-M1-01 / F-M1-02: Re-read & validate monotonic clock immediately before SEND_IN_FLIGHT.
    // If invalid or throwing here, fail closed BEFORE SEND_IN_FLIGHT and Bot API call, and release safely.
    const preSendClock = readEffectiveNowSec("pre_send");
    if (!preSendClock.ok) {
      await releaseUnattemptedFromIndex(idx, preSendClock);
      break;
    }
    currentNowSec = preSendClock.nowSec;

    // Atomic Commit Point: Ownership + Lease + R33 + Maintenance + SEND_IN_FLIGHT marker
    const commitRes = await markNotificationSendInFlight(
      db,
      {
        id: item.id,
        claimToken: claim.claimToken,
        leaseTimeoutSeconds,
      },
      { prefix: p, nowSec: currentNowSec }
    );

    if (!commitRes.ok) {
      if (commitRes.maintenanceBlocked) {
        summary.skippedMaintenance = true;
        for (let rIdx = idx; rIdx < claim.items.length; rIdx++) {
          const rem = claim.items[rIdx];
          const rel = await releaseUnattemptedNotification(
            db,
            { id: rem.id, claimToken: claim.claimToken, nextRetryAt: null },
            { prefix: p }
          );
          if (rel.ok) {
            summary.released++;
            summary.details.push({ id: rem.id, outcome: "released_maintenance" });
          } else {
            summary.staleAborted++;
          }
        }
        break;
      }

      if (commitRes.r33Blocked) {
        const perm = await markNotificationPermanentFailure(
          db,
          {
            id: item.id,
            claimToken: claim.claimToken,
            errorText: commitRes.reason || "R33_BLOCKED",
          },
          { prefix: p, nowSec: currentNowSec }
        );
        if (perm.ok) {
          summary.failedPermanent++;
          summary.details.push({ id: item.id, outcome: "failed_r33", reason: commitRes.reason });
        } else {
          summary.staleAborted++;
        }
        continue;
      }

      summary.staleAborted++;
      summary.details.push({ id: item.id, outcome: "stale_aborted", reason: commitRes.reason });
      continue;
    }

    // Build Bot API params
    const apiParams = { chat_id: normalized.chatId };
    if (normalized.method === "sendPhoto") {
      apiParams.photo = photoValue;
      if (normalized.text) apiParams.caption = normalized.text;
    } else {
      apiParams.text = normalized.text;
      if (normalized.disableWebPagePreview !== undefined) {
        apiParams.disable_web_page_preview = normalized.disableWebPagePreview;
      }
    }
    if (normalized.parseMode) {
      apiParams.parse_mode = normalized.parseMode;
    }
    if (normalized.replyMarkup) {
      apiParams.reply_markup = normalized.replyMarkup;
    }

    // Optional test hook AFTER SEND_IN_FLIGHT commit and BEFORE/DURING transport
    if (typeof options.onDuringSend === "function") {
      await options.onDuringSend({
        item,
        claimToken: claim.claimToken,
        method: normalized.method,
        params: apiParams,
      });
    }

    let apiRes;
    let botApiError = null;
    try {
      apiRes = await invokeBotApiWithTimeout(
        apiClient,
        normalized.method,
        apiParams,
        sendTimeoutMs
      );
    } catch (err) {
      botApiError = err;
    }

    if (!botApiError) {
      // Bot API send SUCCEEDED! Post-send clock errors MUST NOT skip ACK or enter Ambiguous path.
      const postSendClock = readEffectiveNowSec("post_send_success");
      let ackNowSec = currentNowSec;
      let postSendWarning = null;
      if (postSendClock.ok) {
        ackNowSec = postSendClock.nowSec;
      } else {
        postSendWarning = {
          itemId: item.id,
          stage: postSendClock.stage,
          code: postSendClock.code,
          fallbackNowSec: ackNowSec,
          ...(postSendClock.detail ? { detail: postSendClock.detail } : {}),
        };
        clockErrors.push(postSendWarning);
      }

      const tgMessageId = apiRes?.message_id ?? apiRes?.result?.message_id ?? null;
      const ackRes = await ackNotification(
        db,
        { id: item.id, claimToken: claim.claimToken, telegramMessageId: tgMessageId },
        { prefix: p, nowSec: ackNowSec }
      );
      if (ackRes.ok) {
        summary.sent++;
        summary.details.push({
          id: item.id,
          outcome: "sent",
          method: normalized.method,
          telegramMessageId: tgMessageId,
          ...(postSendWarning
            ? { clockWarning: postSendWarning.code, processedAtFallback: ackNowSec }
            : {}),
        });
      } else {
        summary.staleAborted++;
        summary.details.push({
          id: item.id,
          outcome: "ack_claim_mismatch",
          ...(postSendWarning ? { clockWarning: postSendWarning.code } : {}),
        });
      }
      continue;
    }

    // Bot API transport/HTTP failure path — isolated post-send clock fallback guarantees safe persistence
    const errClock = readEffectiveNowSec("post_send_error");
    let postErrNowSec = currentNowSec;
    if (errClock.ok) {
      postErrNowSec = errClock.nowSec;
    } else {
      clockErrors.push({
        itemId: item.id,
        stage: errClock.stage,
        code: errClock.code,
        fallbackNowSec: postErrNowSec,
        ...(errClock.detail ? { detail: errClock.detail } : {}),
      });
    }

    const classified = classifyOutboxBotApiError(botApiError, normalized.method);

    if (classified.ambiguousDelivery) {
      const ambRes = await recordAmbiguousDelivery(
        db,
        { id: item.id, claimToken: claim.claimToken, errorText: classified.formattedError },
        { prefix: p, nowSec: postErrNowSec }
      );
      if (ambRes.ok) {
        summary.ambiguous++;
        summary.details.push({
          id: item.id,
          outcome: "ambiguous",
          error: ambRes.error,
        });
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    if (classified.category === "RATE_LIMIT") {
      const retryAfter = classified.retryAfter;
      summary.rateLimited = { hit: true, retryAfter };
      const rlFail = await failNotification(
        db,
        {
          id: item.id,
          claimToken: claim.claimToken,
          errorText: classified.formattedError,
          retryDelaySeconds: retryAfter,
          ambiguousDelivery: false,
        },
        { prefix: p, nowSec: postErrNowSec }
      );
      if (rlFail.ok) {
        if (rlFail.exhausted) summary.failedPermanent++;
        else summary.retried++;
        summary.details.push({
          id: item.id,
          outcome: rlFail.exhausted ? "failed_rate_limit_exhausted" : "rate_limited_requeued",
          nextRetryAt: rlFail.nextRetryAt,
        });
      } else {
        summary.staleAborted++;
      }

      // Release remaining unattempted items in the batch without burning attempts
      const batchNextRetryAt = postErrNowSec + retryAfter;
      for (let rIdx = idx + 1; rIdx < claim.items.length; rIdx++) {
        const rem = claim.items[rIdx];
        const rel = await releaseUnattemptedNotification(
          db,
          { id: rem.id, claimToken: claim.claimToken, nextRetryAt: batchNextRetryAt },
          { prefix: p }
        );
        if (rel.ok) {
          summary.released++;
          summary.details.push({
            id: rem.id,
            outcome: "released_after_429",
            nextRetryAt: batchNextRetryAt,
          });
        } else {
          summary.staleAborted++;
        }
      }
      break;
    }

    if (classified.permanent) {
      const perm = await markNotificationPermanentFailure(
        db,
        {
          id: item.id,
          claimToken: claim.claimToken,
          errorText: classified.formattedError,
        },
        { prefix: p, nowSec: postErrNowSec }
      );
      if (perm.ok) {
        summary.failedPermanent++;
        summary.details.push({
          id: item.id,
          outcome: "failed_permanent",
          error: perm.error,
        });
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    // Deterministic retryable error (including RATE_LIMIT_INVALID with controlled backoff)
    const attemptNum = Math.max(1, Number(item.attempts || 1));
    const backoffSec = Math.min(300, 30 * Math.pow(2, attemptNum - 1));
    const failRes = await failNotification(
      db,
      {
        id: item.id,
        claimToken: claim.claimToken,
        errorText: classified.formattedError,
        retryDelaySeconds: backoffSec,
        ambiguousDelivery: false,
      },
      { prefix: p, nowSec: postErrNowSec }
    );
    if (failRes.ok) {
      if (failRes.exhausted) summary.failedPermanent++;
      else summary.retried++;
      summary.details.push({
        id: item.id,
        outcome: failRes.exhausted ? "failed_max_attempts" : "retried_with_backoff",
        nextRetryAt: failRes.nextRetryAt,
      });
    } else {
      summary.staleAborted++;
    }
  }

  return summary;
}
