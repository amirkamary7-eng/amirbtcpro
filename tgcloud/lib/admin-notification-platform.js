// ============================================================================
// Batch 2D-3 — Notification Platform Admin (`tgcloud/lib/admin-notification-platform.js`)
// ============================================================================
// Implements all 8 Notification Platform Admin handlers across 7 route patterns
// for Telegram Serverless (matching Worker `worker-proxy.js` /
// `src/controllers/notification_platform.js` & Admin UI `admin.js`):
//   1. GET    /api/admin/notifications/analytics                (broadcast)
//   2. GET    /api/admin/notifications/templates                (broadcast)
//   3. POST   /api/admin/notifications/templates                (broadcast)
//   4. PUT/PATCH /api/admin/notifications/templates/:id         (broadcast)
//   5. DELETE /api/admin/notifications/templates/:id            (broadcast)
//   6. GET    /api/admin/notifications/broadcasts               (broadcast)
//   7. POST   /api/admin/notifications/broadcasts               (broadcast)
//   8. POST   /api/admin/notifications/broadcasts/:id/send      (broadcast)
//
// Security & Runtime Invariants:
// - Pure V8 isolate compatibility (zero Node.js built-ins, zero host env globals,
//   zero binary buffers, zero outbound HTTP, zero host URL parsers).
// - Enforces `assertPublicDbProxyEnforced(ctx.db)` on every handler.
// - Enforces `broadcast` permission on every handler (defense-in-depth;
//   bidirectional RBAC in security-boundary.js maps `broadcast` <->
//   `notifications.send` / `notifications.manage`).
// - Parameterized SQLite SQL only (`:param`), zero PostgreSQL-only syntax.
// - `Asia/Tehran` Unix epoch boundaries in Analytics with `deleted_at IS NULL`
//   and mutually-exclusive queue status breakdown (pending, processing, sent,
//   failed, dead_letter, ambiguous).
// - Template UI compatibility: accepts `title`/`message` as fallbacks for
//   `title_fa`/`body_fa` and returns both multilingual + UI-compatible fields.
// - RISK-1 hardening: unconditionally strips `force_channel` & `target_all_users`
//   from metadata (object or JSON string) and never trusts them at delivery time.
// - Broadcast delivery: deterministic `bc_${broadcastId}_${uid}`, `INSERT OR IGNORE`,
//   strict mini_app vs Telegram `notification_queue` Outbox separation (zero
//   direct Bot API bulk calls in RPC), bounded V8-safe batching with
//   `last_processed_user_id` checkpoint, CAS claim (`rowsAffected === 1`) with
//   stale claim recovery, and R33 (`deleted_users` + `claim:acct_del:<uid>`) +
//   `ledger_maintenance_lock` writer fencing.
// - Audit logging to `admin_logs` with verified `ctx.user.id` and client IP.
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  hasAdminPermission,
} from "./security-boundary.js";

export const ALLOWED_ANALYTICS_RANGES = Object.freeze(["24h", "7d", "30d"]);
export const ALLOWED_ANALYTICS_RANGE_SET = Object.freeze(new Set(ALLOWED_ANALYTICS_RANGES));

export const ALLOWED_CATEGORIES = Object.freeze([
  "announcement",
  "announcements",
  "system",
  "market",
  "news",
  "breaking_news",
  "analysis",
  "price_alert",
  "calendar",
  "referral",
  "wallet",
  "wheel",
  "mission",
  "reward",
  "ticket",
  "tickets",
  "promotions",
  "challenges",
  "security",
  "marketing",
]);
export const ALLOWED_CATEGORY_SET = Object.freeze(new Set(ALLOWED_CATEGORIES));

export const ALLOWED_PRIORITIES = Object.freeze(["low", "medium", "high", "critical"]);
export const ALLOWED_PRIORITY_SET = Object.freeze(new Set(ALLOWED_PRIORITIES));

export const ALLOWED_CHANNELS = Object.freeze(["mini_app", "telegram", "both"]);
export const ALLOWED_CHANNEL_SET = Object.freeze(new Set(ALLOWED_CHANNELS));

export const ALLOWED_TARGET_TYPES = Object.freeze([
  "all",
  "active",
  "premium",
  "user",
  "users",
  "user_ids",
]);
export const ALLOWED_TARGET_TYPE_SET = Object.freeze(new Set(ALLOWED_TARGET_TYPES));

export const ALLOWED_BROADCAST_STATUSES = Object.freeze([
  "pending",
  "scheduled",
  "sending",
  "sent",
  "failed",
]);
export const ALLOWED_BROADCAST_STATUS_SET = Object.freeze(new Set(ALLOWED_BROADCAST_STATUSES));

export const RESERVED_BROADCAST_META_KEYS = Object.freeze([
  "force_channel",
  "target_all_users",
]);
const RESERVED_BROADCAST_META_KEY_SET = Object.freeze(
  new Set(RESERVED_BROADCAST_META_KEYS.map((k) => k.toLowerCase()))
);

const CATEGORY_CHANNEL_PREF_COLUMN = Object.freeze({
  referral: "ch_referral",
  wallet: "ch_wallet",
  wheel: "ch_wheel",
  mission: "ch_mission",
  reward: "ch_mission",
  market: "ch_market",
  news: "ch_news",
  breaking_news: "ch_breaking_news",
  calendar: "ch_calendar",
  security: "ch_security",
  system: "ch_system",
  announcement: "ch_announcements",
  announcements: "ch_announcements",
  price_alert: "ch_price_alert",
  analysis: "ch_analysis",
  promotions: "ch_promotions",
  marketing: "ch_promotions",
  challenges: "ch_challenges",
  ticket: "ch_tickets",
  tickets: "ch_tickets",
});

const DEFAULT_CHANNEL_PREF_BY_COLUMN = Object.freeze({
  ch_referral: "mini_app",
  ch_wallet: "both",
  ch_price_alert: "both",
  ch_analysis: "both",
  ch_breaking_news: "both",
  ch_announcements: "both",
  ch_promotions: "none",
  ch_challenges: "mini_app",
  ch_tickets: "both",
  ch_calendar: "both",
  ch_news: "both",
  ch_market: "both",
  ch_wheel: "mini_app",
  ch_mission: "both",
  ch_security: "both",
  ch_system: "both",
});

const TEMPLATE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TEMPLATE_VAR_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const NUMERIC_TG_ID_RE = /^\d{1,20}$/;

const DANGEROUS_TEXT_PATTERNS = Object.freeze([
  /<\s*script/i,
  /<\s*iframe/i,
  /<\s*object/i,
  /<\s*embed/i,
  /<\s*svg/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bon[a-z]+\s*=/i,
]);

const METADATA_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const METADATA_FORBIDDEN_KEYS = Object.freeze(new Set(["__proto__", "constructor", "prototype"]));
const MAX_METADATA_DEPTH = 8;
const MAX_METADATA_BYTES = 16384;

const DEFAULT_BROADCAST_BATCH_SIZE = 25;
const MAX_BROADCAST_BATCH_SIZE = 50;
const DEFAULT_MAX_USERS_PER_INVOCATION = 50;
const MAX_HARD_USERS_PER_INVOCATION = 100;
const DEFAULT_STALE_CLAIM_TTL_SEC = 300;
const MAX_TARGET_USER_IDS = 500;

const TEHRAN_TIMEZONE = "Asia/Tehran";
const tehranDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TEHRAN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

function getQueryParam(ctx, key) {
  const q = ctx?.query;
  if (!q) return null;
  if (typeof q.get === "function") {
    return q.get(key);
  }
  if (typeof q === "object" && hasOwn(q, key)) {
    return q[key];
  }
  return null;
}

export function sanitizeSec08Text(value, { allowNewlines = false, maxLength = 256 } = {}) {
  if (value === undefined || value === null) return "";
  const raw = String(value);
  const cleaned = allowNewlines
    ? raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    : raw.replace(/[\u0000-\u001F\u007F]/g, "");
  const trimmed = cleaned.trim();
  return maxLength > 0 && trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function hasDangerousText(str) {
  if (!str) return false;
  for (const pat of DANGEROUS_TEXT_PATTERNS) {
    if (pat.test(str)) return true;
  }
  return false;
}

// NOTE (M-3 Trust Boundary):
// `normalizeValidClientIp` and `extractClientIp` perform strict IPv4/IPv6 syntax
// validation and header prioritization ONLY. They do NOT establish source authenticity.
// In Telegram Serverless RPC (`POST /api/rpc`), `ctx.headers` originates from the
// untrusted client-supplied JSON envelope (`input.headers`), where `cf-connecting-ip`,
// `x-forwarded-for`, and `x-real-ip` can be forged by the caller. Therefore,
// `recordAuditLog` intentionally does NOT read `ctx.headers` and records `ip: null`
// unless a platform-verified IP source is explicitly provided by the runtime.
const CLIENT_IP_HEADER_PRIORITY = Object.freeze([
  "cf-connecting-ip",
  "x-forwarded-for",
  "x-real-ip",
]);

export function normalizeValidClientIp(rawCandidate) {
  if (typeof rawCandidate !== "string") return null;
  const trimmed = rawCandidate.trim();
  if (!trimmed || trimmed.length > 45) return null;
  if (
    trimmed.includes(",") ||
    trimmed.includes(" ") ||
    trimmed.includes("\t") ||
    trimmed.includes("\r") ||
    trimmed.includes("\n") ||
    trimmed.includes("/") ||
    trimmed.includes("%") ||
    trimmed.includes("[") ||
    trimmed.includes("]")
  ) {
    return null;
  }

  if (
    /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(
      trimmed
    )
  ) {
    const parts = trimmed.split(".");
    for (let i = 0; i < 4; i++) {
      const n = Number(parts[i]);
      if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    }
    return trimmed;
  }

  if (trimmed.includes(":")) {
    const groups = expandCanonicalIpv6Groups(trimmed);
    if (groups && groups.length === 8) {
      return trimmed.toLowerCase();
    }
  }

  return null;
}

export function extractClientIp(headers) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return null;

  const normalizedMap = new Map();
  const conflictedKeys = new Set();
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    const lowerKey = String(k).toLowerCase().trim();
    if (!CLIENT_IP_HEADER_PRIORITY.includes(lowerKey)) continue;
    const strVal = String(v).trim();
    if (!strVal) continue;
    if (normalizedMap.has(lowerKey) && normalizedMap.get(lowerKey) !== strVal) {
      conflictedKeys.add(lowerKey);
    } else {
      normalizedMap.set(lowerKey, strVal);
    }
  }

  for (const headerName of CLIENT_IP_HEADER_PRIORITY) {
    if (conflictedKeys.has(headerName)) {
      return null;
    }
    if (normalizedMap.has(headerName)) {
      return normalizeValidClientIp(normalizedMap.get(headerName));
    }
  }

  return null;
}

export function getTehranDateString(nowInput = Date.now()) {
  const ms = nowInput instanceof Date ? nowInput.getTime() : Number(nowInput);
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const d = new Date(safeMs);
  const parts = tehranDateFormatter.formatToParts(d);
  let y = "";
  let m = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") y = part.value;
    else if (part.type === "month") m = part.value;
    else if (part.type === "day") day = part.value;
  }
  if (y && m && day) return `${y}-${m}-${day}`;
  return tehranDateFormatter.format(d);
}

export function getTehranDateStartEpochSec(tehranDateStr) {
  const [year, month, day] = String(tehranDateStr).split("-").map(Number);
  const candidateMs = Date.UTC(year, month - 1, day, 0, 0, 0) - (3 * 3600 + 30 * 60) * 1000;
  if (
    getTehranDateString(candidateMs) === tehranDateStr &&
    getTehranDateString(candidateMs - 1000) !== tehranDateStr
  ) {
    return Math.floor(candidateMs / 1000);
  }
  const dstCandidateMs = Date.UTC(year, month - 1, day, 0, 0, 0) - (4 * 3600 + 30 * 60) * 1000;
  if (getTehranDateString(dstCandidateMs) === tehranDateStr) {
    return Math.floor(dstCandidateMs / 1000);
  }
  return Math.floor(candidateMs / 1000);
}

function shiftCalendarDate(dateStr, deltaDays) {
  const [year, month, day] = String(dateStr).split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function parseEpochSeconds(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const s = String(val).trim();
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0) return null;
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function formatEpochIso(val) {
  const sec = parseEpochSeconds(val);
  if (sec === null) return null;
  const d = new Date(sec * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function parseScheduledAtInput(rawVal) {
  if (rawVal === null || rawVal === undefined) return { ok: true, value: null };
  if (typeof rawVal === "string" && rawVal.trim() === "") return { ok: true, value: null };
  if (typeof rawVal === "boolean" || typeof rawVal === "object") {
    return { ok: false, message: "scheduled_at must be an ISO timestamp or Unix epoch" };
  }
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal) || rawVal <= 0) {
      return { ok: false, message: "scheduled_at must be a positive timestamp" };
    }
    const sec = rawVal > 1e12 ? Math.floor(rawVal / 1000) : Math.floor(rawVal);
    return { ok: true, value: sec };
  }
  const s = sanitizeSec08Text(rawVal, { maxLength: 64 });
  if (!s) return { ok: true, value: null };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n <= 0) {
      return { ok: false, message: "scheduled_at must be a positive timestamp" };
    }
    return { ok: true, value: n > 1e12 ? Math.floor(n / 1000) : n };
  }
  // HTML datetime-local without timezone interpreted as Asia/Tehran (+03:30)
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    const withSec = s.length === 16 ? `${s}:00` : s;
    const ms = Date.parse(`${withSec}+03:30`);
    if (Number.isFinite(ms)) return { ok: true, value: Math.floor(ms / 1000) };
    return { ok: false, message: "scheduled_at is not a valid date" };
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    return { ok: false, message: "scheduled_at is not a valid ISO timestamp" };
  }
  return { ok: true, value: Math.floor(ms / 1000) };
}

function parsePositiveIntegerId(rawId) {
  if (rawId === null || rawId === undefined) return null;
  const s = String(rawId).trim();
  if (!/^[1-9]\d*$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

function parseBoundedInt(rawVal, min, max) {
  if (
    rawVal === null ||
    rawVal === undefined ||
    typeof rawVal === "boolean" ||
    typeof rawVal === "object" ||
    (typeof rawVal === "string" && rawVal.trim() === "")
  ) {
    return null;
  }
  const n = Number(rawVal);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return null;
  }
  return n;
}

function parseBooleanFlag(rawVal) {
  if (typeof rawVal === "boolean") return rawVal;
  if (rawVal === 1 || rawVal === "1" || rawVal === "true") return true;
  if (rawVal === 0 || rawVal === "0" || rawVal === "false") return false;
  return null;
}

function normalizeSqlBool(rawVal, fallback = false) {
  if (rawVal === undefined || rawVal === null) return fallback;
  return Number(rawVal) === 1 || rawVal === true;
}

function safeParseJsonObject(raw, fallback = {}) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function safeParseJsonArray(raw, fallback = []) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// ── SSRF / Safe URL Validation (Zero global URL dependency) ─────────────────

function parseIpv4PartNumber(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const n = parseInt(part.slice(2), 16);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const n = parseInt(part, 8);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (/^(?:0|[1-9]\d*)$/.test(part)) {
    const n = Number(part);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function parseCanonicalIpv4Octets(host) {
  const parts = String(host || "").split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    const n = parseIpv4PartNumber(part);
    if (n === null) return null;
    nums.push(n);
  }
  if (nums.length === 1) {
    const v = nums[0];
    if (v > 0xffffffff) return null;
    return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  }
  if (nums.length === 2) {
    const [a, rest] = nums;
    if (a > 255 || rest > 0xffffff) return null;
    return [a, (rest >>> 16) & 255, (rest >>> 8) & 255, rest & 255];
  }
  if (nums.length === 3) {
    const [a, b, rest] = nums;
    if (a > 255 || b > 255 || rest > 0xffff) return null;
    return [a, b, (rest >>> 8) & 255, rest & 255];
  }
  if (nums.some((n) => n > 255)) return null;
  return nums;
}

function isPrivateOrReservedIpv4Octets(octets) {
  if (!Array.isArray(octets) || octets.length !== 4) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function expandCanonicalIpv6Groups(rawIpv6) {
  const s = String(rawIpv6 || "").trim().toLowerCase();
  if (!s || s.includes("%")) return null;
  const doubleColonParts = s.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segStr, allowEmbeddedIpv4) => {
    if (!segStr) return [];
    const tokens = segStr.split(":");
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (!allowEmbeddedIpv4 || i !== tokens.length - 1) return null;
        const ipv4Labels = tok.split(".");
        if (
          ipv4Labels.length !== 4 ||
          !ipv4Labels.every((lbl) => /^(?:0|[1-9]\d{0,2})$/.test(lbl))
        ) {
          return null;
        }
        const octets = parseCanonicalIpv4Octets(tok);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1]);
        groups.push((octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0], true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0], false);
  const tail = parseSegmentList(doubleColonParts[1], true);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

function isPrivateOrReservedIpv6Groups(groups) {
  if (!Array.isArray(groups) || groups.length !== 8) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIpv4Octets([(g6 >>> 8) & 255, g6 & 255, (g7 >>> 8) & 255, g7 & 255]);
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4Octets([(g6 >>> 8) & 255, g6 & 255, (g7 >>> 8) & 255, g7 & 255]);
    }
  }
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  return false;
}

function extractCanonicalAuthorityHost(authority) {
  const raw = String(authority || "").trim();
  if (!raw || raw.includes("@") || raw.includes("\\")) return null;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx <= 1) return null;
    const hostPart = raw.slice(1, closeIdx);
    const portPart = raw.slice(closeIdx + 1);
    if (portPart !== "") {
      if (!/^:\d{1,5}$/.test(portPart)) return null;
      const port = Number(portPart.slice(1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    if (!hostPart.includes(":")) return null;
    return hostPart;
  }
  if (raw.includes("[") || raw.includes("]")) return null;
  const firstColon = raw.indexOf(":");
  if (firstColon !== -1) {
    if (raw.indexOf(":", firstColon + 1) !== -1) return null;
    const hostPart = raw.slice(0, firstColon);
    const portStr = raw.slice(firstColon + 1);
    if (!hostPart || !/^\d{1,5}$/.test(portStr)) return null;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return hostPart;
  }
  return raw;
}

function isPrivateOrLocalHostname(rawHost) {
  let host = String(rawHost || "").trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith("[")) {
    const extracted = extractCanonicalAuthorityHost(host);
    if (!extracted) return true;
    host = extracted.toLowerCase();
  }
  host = host.replace(/\.+$/, "");
  if (!host) return true;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }

  if (host.includes(":")) {
    const groups = expandCanonicalIpv6Groups(host);
    if (!groups) return true;
    return isPrivateOrReservedIpv6Groups(groups);
  }

  const labels = host.split(".");
  const lastLabel = labels[labels.length - 1] || "";
  const looksNumericIp =
    /^(?:0x[0-9a-f]+|\d+)$/i.test(lastLabel) ||
    labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl));
  if (looksNumericIp) {
    const isStandardDottedQuad =
      labels.length === 4 && labels.every((lbl) => /^(?:0|[1-9]\d{0,2})$/.test(lbl));
    const octets = parseCanonicalIpv4Octets(host);
    if (!octets || !isStandardDottedQuad) return true;
    return isPrivateOrReservedIpv4Octets(octets);
  }

  if (
    labels.length < 2 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host) ||
    !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(lastLabel)
  ) {
    return true;
  }

  return false;
}

export function validateSafeActionUrl(rawUrl) {
  if (rawUrl === null || rawUrl === undefined) return { ok: true, value: null };
  if (typeof rawUrl !== "string") {
    return { ok: false, message: "action_url must be a string" };
  }
  const cleaned = sanitizeSec08Text(rawUrl, { maxLength: 512 });
  if (!cleaned) return { ok: true, value: null };
  if (hasDangerousText(cleaned) || cleaned.includes("\\")) {
    return { ok: false, message: "action_url contains disallowed markup or script content" };
  }
  // Safe internal Mini App route (single leading slash, not protocol-relative `//`)
  if (cleaned.startsWith("/")) {
    if (cleaned.startsWith("//") || /\s/.test(cleaned) || cleaned.includes("..")) {
      return { ok: false, message: "action_url internal path is invalid" };
    }
    return { ok: true, value: cleaned };
  }
  // Public HTTPS URL only
  if (!/^https:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/i.test(cleaned)) {
    return { ok: false, message: "action_url must be a safe internal /path or public https:// URL" };
  }
  const afterProto = cleaned.slice(8);
  const slashIdx = afterProto.search(/[/?#]/);
  const authority = slashIdx === -1 ? afterProto : afterProto.slice(0, slashIdx);
  const host = extractCanonicalAuthorityHost(authority);
  if (!host || isPrivateOrLocalHostname(host)) {
    return { ok: false, message: "action_url host is not allowed" };
  }
  return { ok: true, value: cleaned };
}

// ── Metadata Validation & RISK-1 Reserved Flag Stripping ────────────────────

function sanitizeMetadataNode(node, depth, { stripReserved = false } = {}) {
  if (depth > MAX_METADATA_DEPTH) {
    return { ok: false, message: `metadata exceeds maximum nesting depth (${MAX_METADATA_DEPTH})` };
  }
  if (node === null || typeof node === "number" || typeof node === "boolean") {
    if (typeof node === "number" && !Number.isFinite(node)) {
      return { ok: false, message: "metadata contains non-finite number" };
    }
    return { ok: true, value: node };
  }
  if (typeof node === "string") {
    if (METADATA_CONTROL_CHAR_RE.test(node) || hasDangerousText(node)) {
      return { ok: false, message: "metadata contains disallowed markup or control characters" };
    }
    return { ok: true, value: node };
  }
  if (Array.isArray(node)) {
    const out = [];
    for (let i = 0; i < node.length; i++) {
      const check = sanitizeMetadataNode(node[i], depth + 1, { stripReserved });
      if (!check.ok) return check;
      out.push(check.value);
    }
    return { ok: true, value: out };
  }
  if (typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (
        METADATA_FORBIDDEN_KEYS.has(k) ||
        METADATA_CONTROL_CHAR_RE.test(k) ||
        hasDangerousText(k)
      ) {
        return { ok: false, message: "metadata contains disallowed key" };
      }
      if (stripReserved && RESERVED_BROADCAST_META_KEY_SET.has(k.toLowerCase())) {
        continue;
      }
      const check = sanitizeMetadataNode(v, depth + 1, { stripReserved });
      if (!check.ok) return check;
      out[k] = check.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false, message: "metadata contains unsupported value type" };
}

/**
 * RISK-1 hardening for public/admin broadcast creation:
 * Accepts plain object or JSON-stringified object, validates against XSS/control
 * chars/prototype pollution/depth/size limits, and unconditionally strips
 * reserved keys (`force_channel`, `target_all_users`) without mutating input.
 */
export function stripReservedBroadcastMetadata(rawMeta) {
  if (rawMeta === undefined || rawMeta === null || rawMeta === "") {
    return { ok: true, value: {} };
  }

  let candidate = rawMeta;
  if (typeof rawMeta === "string") {
    const trimmed = rawMeta.trim();
    if (!trimmed) return { ok: true, value: {} };
    if (trimmed.length > MAX_METADATA_BYTES) {
      return { ok: false, message: "metadata exceeds 16KB limit" };
    }
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: "metadata string must be valid JSON object" };
    }
  }

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { ok: false, message: "metadata must be a plain JSON object" };
  }

  let serialized = "{}";
  try {
    serialized = JSON.stringify(candidate);
  } catch {
    return { ok: false, message: "metadata must be JSON serializable" };
  }
  if (serialized.length > MAX_METADATA_BYTES) {
    return { ok: false, message: "metadata exceeds 16KB limit" };
  }

  // Reject raw dangerous prototype keys before JSON round-trip strips `__proto__`
  const rawKeyCheck = validateRawObjectKeys(candidate, 0);
  if (!rawKeyCheck.ok) return rawKeyCheck;

  const cloned = JSON.parse(serialized);
  return sanitizeMetadataNode(cloned, 0, { stripReserved: true });
}

function validateRawObjectKeys(node, depth) {
  if (depth > MAX_METADATA_DEPTH) {
    return { ok: false, message: `metadata exceeds maximum nesting depth (${MAX_METADATA_DEPTH})` };
  }
  if (!node || typeof node !== "object") return { ok: true };
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const r = validateRawObjectKeys(node[i], depth + 1);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  for (const k of Object.keys(node)) {
    if (METADATA_FORBIDDEN_KEYS.has(k)) {
      return { ok: false, message: "metadata contains disallowed key" };
    }
    const r = validateRawObjectKeys(node[k], depth + 1);
    if (!r.ok) return r;
  }
  return { ok: true };
}

function validateVariablesInput(rawVars) {
  if (rawVars === undefined) return { ok: true, provided: false, value: null };
  if (rawVars === null) return { ok: true, provided: true, value: [] };

  let arr = rawVars;
  if (typeof rawVars === "string") {
    const trimmed = rawVars.trim();
    if (!trimmed) return { ok: true, provided: true, value: [] };
    try {
      arr = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: "variables must be an array of variable names" };
    }
  }
  if (!Array.isArray(arr)) {
    return { ok: false, message: "variables must be an array of variable names" };
  }
  if (arr.length > 50) {
    return { ok: false, message: "variables cannot exceed 50 items" };
  }
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== "string") {
      return { ok: false, message: "Each variable name must be a string" };
    }
    const clean = sanitizeSec08Text(item, { maxLength: 64 });
    if (!TEMPLATE_VAR_NAME_RE.test(clean) || hasDangerousText(clean)) {
      return { ok: false, message: "Invalid variable name in variables list" };
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return { ok: true, provided: true, value: out };
}

function validateTargetValueInput(targetType, rawTargetValue) {
  if (rawTargetValue === undefined || rawTargetValue === null || rawTargetValue === "") {
    if (targetType === "user" || targetType === "users" || targetType === "user_ids") {
      return { ok: false, message: "target_value with valid user_id or user_ids is required for targeted broadcast" };
    }
    return { ok: true, value: {} };
  }

  let candidate = rawTargetValue;
  if (typeof rawTargetValue === "string") {
    const trimmed = rawTargetValue.trim();
    if (targetType === "user" && NUMERIC_TG_ID_RE.test(trimmed)) {
      return { ok: true, value: { user_id: trimmed } };
    }
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return { ok: false, message: "target_value must be a valid JSON object" };
    }
  }

  if (Array.isArray(candidate)) {
    if (targetType !== "users" && targetType !== "user_ids" && targetType !== "user") {
      return { ok: false, message: "target_value must be an object" };
    }
    candidate = { user_ids: candidate };
  }

  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { ok: false, message: "target_value must be a JSON object" };
  }

  const rawCheck = validateRawObjectKeys(candidate, 0);
  if (!rawCheck.ok) return rawCheck;
  const nodeCheck = sanitizeMetadataNode(candidate, 0, { stripReserved: true });
  if (!nodeCheck.ok) {
    return { ok: false, message: nodeCheck.message.replace(/^metadata/, "target_value") };
  }

  const sanitized = nodeCheck.value;
  if (targetType === "user" || targetType === "users" || targetType === "user_ids") {
    const rawIds = [];
    if (sanitized.user_id !== undefined && sanitized.user_id !== null) {
      rawIds.push(sanitized.user_id);
    }
    if (Array.isArray(sanitized.user_ids)) {
      rawIds.push(...sanitized.user_ids);
    }
    if (rawIds.length === 0) {
      return { ok: false, message: "target_value must contain user_id or non-empty user_ids array" };
    }
    if (rawIds.length > MAX_TARGET_USER_IDS) {
      return { ok: false, message: `target_value user_ids cannot exceed ${MAX_TARGET_USER_IDS} entries` };
    }
    const cleanIds = [];
    const seen = new Set();
    for (const idItem of rawIds) {
      const s = String(idItem ?? "").trim();
      if (!NUMERIC_TG_ID_RE.test(s) || Number(s) <= 0) {
        return { ok: false, message: "target_value contains an invalid numeric Telegram user ID" };
      }
      if (!seen.has(s)) {
        seen.add(s);
        cleanIds.push(s);
      }
    }
    cleanIds.sort();
    return {
      ok: true,
      value: targetType === "user" && cleanIds.length === 1
        ? { user_id: cleanIds[0] }
        : { user_ids: cleanIds },
    };
  }

  return { ok: true, value: sanitized };
}

function getChannelPrefColumn(category) {
  return CATEGORY_CHANNEL_PREF_COLUMN[String(category || "").toLowerCase()] || "ch_system";
}

function getDefaultChannelPref(channelPrefCol) {
  return DEFAULT_CHANNEL_PREF_BY_COLUMN[channelPrefCol] || "both";
}

function mapTemplateRow(r) {
  const titleFa = String(r.title_fa ?? "");
  const titleEn = String(r.title_en ?? "");
  const bodyFa = String(r.body_fa ?? "");
  const bodyEn = String(r.body_en ?? "");
  return {
    id: Number(r.id),
    key: String(r.key || ""),
    category: String(r.category || "system"),
    title_fa: titleFa,
    title_en: titleEn,
    body_fa: bodyFa,
    body_en: bodyEn,
    // Compatibility fields expected by Protected `admin.js` (editNpTemplate reads tpl.title & tpl.message)
    title: titleFa || titleEn,
    message: bodyFa || bodyEn,
    icon: r.icon ?? null,
    action_url: r.action_url ?? null,
    priority: String(r.priority || "medium"),
    channel: String(r.channel || "mini_app"),
    variables: safeParseJsonArray(r.variables, []),
    is_active: normalizeSqlBool(r.is_active, true),
    created_at: formatEpochIso(r.created_at),
    updated_at: formatEpochIso(r.updated_at),
  };
}

function mapBroadcastRow(r) {
  return {
    id: Number(r.id),
    admin_id: String(r.admin_id || ""),
    title: String(r.title || ""),
    message: String(r.message || ""),
    category: String(r.category || "announcement"),
    priority: String(r.priority || "medium"),
    channel: String(r.channel || "mini_app"),
    target_type: String(r.target_type || "all"),
    target_value: safeParseJsonObject(r.target_value, {}),
    scheduled_at: formatEpochIso(r.scheduled_at),
    sent_at: formatEpochIso(r.sent_at),
    status: String(r.status || "pending"),
    total_sent: Number(r.total_sent || 0),
    total_delivered: Number(r.total_delivered || 0),
    total_read: Number(r.total_read || 0),
    metadata: safeParseJsonObject(r.metadata, {}),
    last_processed_user_id: r.last_processed_user_id ?? null,
    batch_size: Number(r.batch_size || DEFAULT_BROADCAST_BATCH_SIZE),
    batch_delay_ms: Number(r.batch_delay_ms ?? 500),
    claimed_at: formatEpochIso(r.claimed_at),
    created_at: formatEpochIso(r.created_at),
  };
}

// ============================================================================
// Factory: createAdminNotificationPlatformHandlers
// ============================================================================

export function createAdminNotificationPlatformHandlers({
  prefix = "",
  nowMs = null,
  maxUsersPerInvocation = DEFAULT_MAX_USERS_PER_INVOCATION,
  defaultBatchSize = DEFAULT_BROADCAST_BATCH_SIZE,
  staleClaimTtlSec = DEFAULT_STALE_CLAIM_TTL_SEC,
} = {}) {
  const p = prefix || "";
  const configuredMaxUsers = Math.max(
    1,
    Math.min(Number(maxUsersPerInvocation) || DEFAULT_MAX_USERS_PER_INVOCATION, MAX_HARD_USERS_PER_INVOCATION)
  );
  const configuredBatchSize = Math.max(
    1,
    Math.min(Number(defaultBatchSize) || DEFAULT_BROADCAST_BATCH_SIZE, MAX_BROADCAST_BATCH_SIZE)
  );
  const configuredStaleTtlSec = Math.max(
    1,
    Math.min(Number(staleClaimTtlSec) || DEFAULT_STALE_CLAIM_TTL_SEC, 86400)
  );

  function getNowMs(ctx) {
    if (ctx && Number.isFinite(Number(ctx.nowMs)) && Number(ctx.nowMs) > 0) {
      return Number(ctx.nowMs);
    }
    if (typeof nowMs === "function") return Number(nowMs());
    if (Number.isFinite(Number(nowMs)) && Number(nowMs) > 0) return Number(nowMs);
    return Date.now();
  }

  function getNowSec(ctx) {
    return Math.floor(getNowMs(ctx) / 1000);
  }

  function requireBroadcastAdmin(ctx) {
    if (!ctx?.isAdmin || !ctx?.user?.id) {
      return ctx.json(
        {
          status: "error",
          code: "ADMIN_REQUIRED",
          message: "Administrator authorization required",
        },
        403
      );
    }
    let hasBroadcastPerm = false;
    if (ctx.admin && typeof ctx.admin === "object" && !Array.isArray(ctx.admin)) {
      hasBroadcastPerm = hasAdminPermission(ctx.admin, "broadcast");
    } else if (typeof ctx.hasPermission === "function") {
      hasBroadcastPerm = Boolean(ctx.hasPermission("broadcast"));
    } else if (
      (ctx.isSuperAdmin === true && ctx.adminRole === "super_admin") ||
      Array.isArray(ctx.adminPermissions)
    ) {
      hasBroadcastPerm = hasAdminPermission(
        {
          isAdmin: Boolean(ctx.isAdmin),
          isSuperAdmin: Boolean(ctx.isSuperAdmin),
          role: typeof ctx.adminRole === "string" ? ctx.adminRole : "",
          permissions: Array.isArray(ctx.adminPermissions) ? ctx.adminPermissions : [],
        },
        "broadcast"
      );
    }
    if (!hasBroadcastPerm) {
      return ctx.json(
        {
          status: "error",
          code: "ADMIN_PERMISSION_DENIED",
          message: "Missing required permission: broadcast",
        },
        403
      );
    }
    return null;
  }

  function requireJsonObjectBody(ctx) {
    const body = ctx?.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return {
        ok: false,
        response: ctx.json(
          {
            status: "error",
            code: "INVALID_JSON_BODY",
            message: "Request body must be a JSON object",
          },
          422
        ),
      };
    }
    return { ok: true, body };
  }

  function validationError(ctx, message, code = "VALIDATION_ERROR") {
    return ctx.json({ status: "error", code, message }, 422);
  }

  async function isLedgerMaintenanceLocked(db, nowSec) {
    const lockRow = await db.get(
      `SELECT id
       FROM ${p}app_content
       WHERE id = 'ledger_maintenance_lock'
         AND UPPER(title) = 'LOCKED'
         AND (
           json_valid(sections) = 0
           OR json_extract(sections, '$.expires_at') IS NULL
           OR CAST(json_extract(sections, '$.expires_at') AS INTEGER) > :nowSec
         )
       LIMIT 1`,
      { ":nowSec": nowSec }
    );
    return Boolean(lockRow);
  }

  async function recordAuditLog(db, ctx, { action, targetType, targetId, details, nowSec }) {
    const safeAdminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 });
    if (!safeAdminId) return;
    const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "notification_platform_action";
    const safeTargetType = sanitizeSec08Text(targetType, { maxLength: 64 }) || "notification_platform";
    const safeTargetId = sanitizeSec08Text(targetId, { maxLength: 64 });
    // M-3 Trust-Boundary Policy:
    // Do not trust ctx.headers ("cf-connecting-ip", "x-forwarded-for", "x-real-ip")
    // from the untrusted RPC Client Envelope (`input.headers`). Until an explicitly
    // platform-attested IP source exists, persist `null` in `admin_logs.ip`.
    const trustedClientIp = null;
    await db.run(
      `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
       VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
      {
        ":admin_id": safeAdminId,
        ":action": safeAction,
        ":target_type": safeTargetType,
        ":target_id": safeTargetId,
        ":details": JSON.stringify(details || {}),
        ":ip": trustedClientIp,
        ":created_at": nowSec,
      }
    );
  }

  function parseTemplateFields(body, { isCreate = false } = {}) {
    const out = {};
    let hasRecognizedInput = false;

    // Key
    if (isCreate || hasOwn(body, "key")) {
      hasRecognizedInput = true;
      if (typeof body.key !== "string") {
        return { ok: false, message: "Template key must be a non-empty string" };
      }
      const cleanKey = sanitizeSec08Text(body.key, { maxLength: 64 });
      if (!TEMPLATE_KEY_RE.test(cleanKey) || hasDangerousText(cleanKey)) {
        return { ok: false, message: "Template key must match ^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$" };
      }
      out.key = cleanKey;
    }

    // Category
    if (hasOwn(body, "category") && body.category !== undefined) {
      hasRecognizedInput = true;
      if (typeof body.category !== "string") {
        return { ok: false, message: "category must be a string" };
      }
      const cleanCat = sanitizeSec08Text(body.category, { maxLength: 32 }).toLowerCase();
      if (!ALLOWED_CATEGORY_SET.has(cleanCat)) {
        return { ok: false, message: `Unsupported category: ${cleanCat || "(empty)"}` };
      }
      out.category = cleanCat;
    }

    // Priority
    if (hasOwn(body, "priority") && body.priority !== undefined) {
      hasRecognizedInput = true;
      if (typeof body.priority !== "string") {
        return { ok: false, message: "priority must be a string" };
      }
      const cleanPri = sanitizeSec08Text(body.priority, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_PRIORITY_SET.has(cleanPri)) {
        return { ok: false, message: `Unsupported priority: ${cleanPri || "(empty)"}` };
      }
      out.priority = cleanPri;
    }

    // Channel
    if (hasOwn(body, "channel") && body.channel !== undefined) {
      hasRecognizedInput = true;
      if (typeof body.channel !== "string") {
        return { ok: false, message: "channel must be a string" };
      }
      const cleanCh = sanitizeSec08Text(body.channel, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_CHANNEL_SET.has(cleanCh)) {
        return { ok: false, message: `Unsupported channel: ${cleanCh || "(empty)"}` };
      }
      out.channel = cleanCh;
    }

    // Title (FA + UI fallback `title`: if title_fa is null/undefined, fall back to valid title alias;
    // if only null is provided without a valid alias, preserve existing DB value on upsert/update)
    const hasTitleFa = hasOwn(body, "title_fa") && body.title_fa !== undefined;
    const hasTitleAlias = hasOwn(body, "title") && body.title !== undefined;
    if (hasTitleFa || hasTitleAlias) {
      hasRecognizedInput = true;
      if (hasTitleFa && body.title_fa !== null && typeof body.title_fa !== "string") {
        return { ok: false, message: "title_fa must be a string or null" };
      }
      if (hasTitleAlias && body.title !== null && typeof body.title !== "string") {
        return { ok: false, message: "title must be a string or null" };
      }
      const rawTitle =
        hasTitleFa && body.title_fa !== null
          ? body.title_fa
          : hasTitleAlias && body.title !== null
            ? body.title
            : null;
      if (rawTitle !== null) {
        const cleanTitle = sanitizeSec08Text(rawTitle, { maxLength: 200 });
        if (hasDangerousText(cleanTitle)) {
          return { ok: false, message: "title contains disallowed markup or script content" };
        }
        out.title_fa = cleanTitle;
      }
    }

    // Title EN
    if (hasOwn(body, "title_en") && body.title_en !== undefined) {
      hasRecognizedInput = true;
      if (body.title_en !== null && typeof body.title_en !== "string") {
        return { ok: false, message: "title_en must be a string or null" };
      }
      if (body.title_en !== null) {
        const cleanTitleEn = sanitizeSec08Text(body.title_en, { maxLength: 200 });
        if (hasDangerousText(cleanTitleEn)) {
          return { ok: false, message: "title_en contains disallowed markup or script content" };
        }
        out.title_en = cleanTitleEn;
      }
    }

    // Body (FA + UI fallback `message`: if body_fa is null/undefined, fall back to valid message alias;
    // if only null is provided without a valid alias, preserve existing DB value on upsert/update)
    const hasBodyFa = hasOwn(body, "body_fa") && body.body_fa !== undefined;
    const hasMessageAlias = hasOwn(body, "message") && body.message !== undefined;
    if (hasBodyFa || hasMessageAlias) {
      hasRecognizedInput = true;
      if (hasBodyFa && body.body_fa !== null && typeof body.body_fa !== "string") {
        return { ok: false, message: "body_fa must be a string or null" };
      }
      if (hasMessageAlias && body.message !== null && typeof body.message !== "string") {
        return { ok: false, message: "message must be a string or null" };
      }
      const rawBody =
        hasBodyFa && body.body_fa !== null
          ? body.body_fa
          : hasMessageAlias && body.message !== null
            ? body.message
            : null;
      if (rawBody !== null) {
        const cleanBody = sanitizeSec08Text(rawBody, { allowNewlines: true, maxLength: 4000 });
        if (hasDangerousText(cleanBody)) {
          return { ok: false, message: "body/message contains disallowed markup or script content" };
        }
        out.body_fa = cleanBody;
      }
    }

    // Body EN
    if (hasOwn(body, "body_en") && body.body_en !== undefined) {
      hasRecognizedInput = true;
      if (body.body_en !== null && typeof body.body_en !== "string") {
        return { ok: false, message: "body_en must be a string or null" };
      }
      if (body.body_en !== null) {
        const cleanBodyEn = sanitizeSec08Text(body.body_en, { allowNewlines: true, maxLength: 4000 });
        if (hasDangerousText(cleanBodyEn)) {
          return { ok: false, message: "body_en contains disallowed markup or script content" };
        }
        out.body_en = cleanBodyEn;
      }
    }

    // Icon
    if (hasOwn(body, "icon") && body.icon !== undefined) {
      hasRecognizedInput = true;
      if (body.icon === null || body.icon === "") {
        out.icon = null;
      } else if (typeof body.icon !== "string") {
        return { ok: false, message: "icon must be a string or null" };
      } else {
        const cleanIcon = sanitizeSec08Text(body.icon, { maxLength: 64 });
        if (hasDangerousText(cleanIcon)) {
          return { ok: false, message: "icon contains disallowed markup" };
        }
        out.icon = cleanIcon || null;
      }
    }

    // Action URL
    if (hasOwn(body, "action_url") && body.action_url !== undefined) {
      hasRecognizedInput = true;
      const urlCheck = validateSafeActionUrl(body.action_url);
      if (!urlCheck.ok) return urlCheck;
      out.action_url = urlCheck.value;
    }

    // Variables
    if (hasOwn(body, "variables") && body.variables !== undefined) {
      hasRecognizedInput = true;
      const varsCheck = validateVariablesInput(body.variables);
      if (!varsCheck.ok) return varsCheck;
      out.variables = varsCheck.value;
    }

    // is_active
    if (hasOwn(body, "is_active") && body.is_active !== undefined) {
      hasRecognizedInput = true;
      const activeFlag = parseBooleanFlag(body.is_active);
      if (activeFlag === null) {
        return { ok: false, message: "is_active must be a boolean" };
      }
      out.is_active = activeFlag ? 1 : 0;
    }

    return { ok: true, fields: out, hasRecognizedInput };
  }

  // ── 1. GET /api/admin/notifications/analytics ─────────────────────────────
  async function handleAdminAnalytics(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/notifications/analytics");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const rawRangeParam = getQueryParam(ctx, "range");
    const rawRange =
      rawRangeParam !== null && rawRangeParam !== undefined && String(rawRangeParam).trim() !== ""
        ? sanitizeSec08Text(rawRangeParam, { maxLength: 16 }).toLowerCase()
        : "7d";
    if (!ALLOWED_ANALYTICS_RANGE_SET.has(rawRange)) {
      return validationError(ctx, "range must be one of: 24h, 7d, 30d", "INVALID_RANGE");
    }

    const nowMsVal = getNowMs(ctx);
    const nowSec = Math.floor(nowMsVal / 1000);
    const todayTehran = getTehranDateString(nowMsVal);
    const todayStartSec = getTehranDateStartEpochSec(todayTehran);
    const tomorrowTehran = shiftCalendarDate(todayTehran, 1);
    const todayEndSec = getTehranDateStartEpochSec(tomorrowTehran);

    const rangeDurationSec =
      rawRange === "24h" ? 86400 : rawRange === "30d" ? 30 * 86400 : 7 * 86400;
    const windowStartSec = nowSec - rangeDurationSec;

    const [
      totalSentRow,
      totalUnreadRow,
      todayCountRow,
      byCategoryRows,
      byPriorityRows,
      byChannelRows,
      queueRow,
      broadcastStatusRows,
    ] = await Promise.all([
      ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE deleted_at IS NULL
           AND created_at >= :windowStartSec`,
        { ":windowStartSec": windowStartSec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE deleted_at IS NULL
           AND read_status = 0
           AND created_at >= :windowStartSec`,
        { ":windowStartSec": windowStartSec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE deleted_at IS NULL
           AND created_at >= :todayStartSec
           AND created_at < :todayEndSec`,
        { ":todayStartSec": todayStartSec, ":todayEndSec": todayEndSec }
      ),
      ctx.db.all(
        `SELECT category, COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE deleted_at IS NULL
           AND created_at >= :windowStartSec
         GROUP BY category
         ORDER BY cnt DESC, category ASC`,
        { ":windowStartSec": windowStartSec }
      ),
      ctx.db.all(
        `SELECT priority, COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE deleted_at IS NULL
           AND created_at >= :windowStartSec
         GROUP BY priority
         ORDER BY cnt DESC, priority ASC`,
        { ":windowStartSec": windowStartSec }
      ),
      ctx.db.all(
        `SELECT channel, COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE deleted_at IS NULL
           AND created_at >= :windowStartSec
         GROUP BY channel
         ORDER BY cnt DESC, channel ASC`,
        { ":windowStartSec": windowStartSec }
      ),
      ctx.db.get(
        `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing_cnt,
           SUM(CASE WHEN status IN ('sent', 'processed', 'delivered') THEN 1 ELSE 0 END) AS sent_cnt,
           SUM(CASE WHEN status = 'ambiguous' OR (status = 'failed' AND error LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%') THEN 1 ELSE 0 END) AS ambiguous_cnt,
           SUM(CASE WHEN status = 'dead_letter' OR (status = 'failed' AND attempts >= max_attempts AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%')) THEN 1 ELSE 0 END) AS dead_letter_cnt,
           SUM(CASE WHEN status = 'failed' AND attempts < max_attempts AND (error IS NULL OR error NOT LIKE 'AMBIGUOUS_DELIVERY_OUTCOME%') THEN 1 ELSE 0 END) AS failed_cnt,
           COUNT(*) AS total_cnt
         FROM ${p}notification_queue`
      ),
      ctx.db.all(
        `SELECT status, COUNT(*) AS cnt
         FROM ${p}notification_broadcasts
         GROUP BY status`
      ),
    ]);

    const queue = {
      pending: Number(queueRow?.pending_cnt || 0),
      processing: Number(queueRow?.processing_cnt || 0),
      sent: Number(queueRow?.sent_cnt || 0),
      failed: Number(queueRow?.failed_cnt || 0),
      dead_letter: Number(queueRow?.dead_letter_cnt || 0),
      ambiguous: Number(queueRow?.ambiguous_cnt || 0),
      total: Number(queueRow?.total_cnt || 0),
    };

    const broadcastsByStatus = {
      pending: 0,
      scheduled: 0,
      sending: 0,
      sent: 0,
      failed: 0,
    };
    for (const row of broadcastStatusRows || []) {
      const st = String(row.status || "");
      if (hasOwn(broadcastsByStatus, st)) {
        broadcastsByStatus[st] = Number(row.cnt || 0);
      }
    }

    return ctx.json({
      status: "success",
      analytics: {
        range: rawRange,
        timezone: TEHRAN_TIMEZONE,
        today_date_tehran: todayTehran,
        window_start_sec: windowStartSec,
        today_start_sec: todayStartSec,
        today_end_sec: todayEndSec,
        total_sent: Number(totalSentRow?.cnt || 0),
        total_unread: Number(totalUnreadRow?.cnt || 0),
        today_count: Number(todayCountRow?.cnt || 0),
        by_category: (byCategoryRows || []).map((r) => ({
          category: String(r.category || "system"),
          count: Number(r.cnt || 0),
        })),
        by_priority: (byPriorityRows || []).map((r) => ({
          priority: String(r.priority || "medium"),
          count: Number(r.cnt || 0),
        })),
        by_channel: (byChannelRows || []).map((r) => ({
          channel: String(r.channel || "mini_app"),
          count: Number(r.cnt || 0),
        })),
        queue,
        broadcasts: broadcastsByStatus,
      },
    });
  }

  // ── 2. GET /api/admin/notifications/templates ─────────────────────────────
  async function handleListTemplates(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/notifications/templates");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const rows = await ctx.db.all(
      `SELECT *
       FROM ${p}notification_templates
       ORDER BY category ASC, key ASC, id ASC`
    );
    const templates = (rows || []).map(mapTemplateRow);
    return ctx.json({
      status: "success",
      templates,
      total: templates.length,
    });
  }

  // ── 3. POST /api/admin/notifications/templates ────────────────────────────
  async function handleCreateTemplate(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/notifications/templates");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;

    const nowSec = getNowSec(ctx);
    if (await isLedgerMaintenanceLocked(ctx.db, nowSec)) {
      return ctx.json(
        {
          status: "error",
          code: "LEDGER_MAINTENANCE_LOCKED",
          fenced: true,
          message: "Write operation blocked while ledger_maintenance_lock is active",
        },
        503
      );
    }

    const parsed = parseTemplateFields(bodyCheck.body, { isCreate: true });
    if (!parsed.ok) {
      return validationError(ctx, parsed.message);
    }
    const fields = parsed.fields;

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}notification_templates WHERE key = :key LIMIT 1`,
      { ":key": fields.key }
    );

    let savedRow = null;
    let wasUpsertUpdate = false;

    if (existing) {
      wasUpsertUpdate = true;
      savedRow = await applyPartialTemplateUpdate(ctx.db, existing.id, fields, nowSec, {
        skipKey: true,
      });
    } else {
      try {
        const insertRes = await ctx.db.run(
          `INSERT INTO ${p}notification_templates
             (key, category, title_fa, title_en, body_fa, body_en, icon, action_url,
              priority, channel, variables, is_active, created_at, updated_at)
           VALUES
             (:key, :category, :title_fa, :title_en, :body_fa, :body_en, :icon, :action_url,
              :priority, :channel, :variables, :is_active, :nowSec, :nowSec)`,
          {
            ":key": fields.key,
            ":category": fields.category ?? "system",
            ":title_fa": fields.title_fa ?? "",
            ":title_en": fields.title_en ?? "",
            ":body_fa": fields.body_fa ?? "",
            ":body_en": fields.body_en ?? "",
            ":icon": hasOwn(fields, "icon") ? fields.icon : null,
            ":action_url": hasOwn(fields, "action_url") ? fields.action_url : null,
            ":priority": fields.priority ?? "medium",
            ":channel": fields.channel ?? "mini_app",
            ":variables": JSON.stringify(hasOwn(fields, "variables") ? fields.variables : []),
            ":is_active": hasOwn(fields, "is_active") ? fields.is_active : 1,
            ":nowSec": nowSec,
          }
        );

        const insertedId = Number(insertRes?.lastInsertRowid ?? 0);
        if (insertedId > 0) {
          savedRow = await ctx.db.get(
            `SELECT * FROM ${p}notification_templates WHERE id = :id LIMIT 1`,
            { ":id": insertedId }
          );
        }
        if (!savedRow) {
          savedRow = await ctx.db.get(
            `SELECT * FROM ${p}notification_templates WHERE key = :key LIMIT 1`,
            { ":key": fields.key }
          );
        }
      } catch (err) {
        const errMsg = String(err?.message || err);
        if (errMsg.includes("UNIQUE constraint failed")) {
          const raced = await ctx.db.get(
            `SELECT * FROM ${p}notification_templates WHERE key = :key LIMIT 1`,
            { ":key": fields.key }
          );
          if (raced) {
            wasUpsertUpdate = true;
            savedRow = await applyPartialTemplateUpdate(ctx.db, raced.id, fields, nowSec, {
              skipKey: true,
            });
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
    }

    const mapped = mapTemplateRow(savedRow);
    await recordAuditLog(ctx.db, ctx, {
      action: wasUpsertUpdate ? "notification_template_upsert_update" : "notification_template_create",
      targetType: "notification_template",
      targetId: String(mapped.id),
      details: {
        key: mapped.key,
        category: mapped.category,
        priority: mapped.priority,
        channel: mapped.channel,
        is_active: mapped.is_active,
        updated_fields: Object.keys(fields),
      },
      nowSec,
    });

    return ctx.json(
      {
        status: "success",
        template: mapped,
        upserted: wasUpsertUpdate,
      },
      wasUpsertUpdate ? 200 : 201
    );
  }

  async function applyPartialTemplateUpdate(db, id, fields, nowSec, { skipKey = false } = {}) {
    const setClauses = ["updated_at = :nowSec"];
    const params = { ":id": id, ":nowSec": nowSec };

    const columnMap = [
      ["key", "key"],
      ["category", "category"],
      ["title_fa", "title_fa"],
      ["title_en", "title_en"],
      ["body_fa", "body_fa"],
      ["body_en", "body_en"],
      ["icon", "icon"],
      ["action_url", "action_url"],
      ["priority", "priority"],
      ["channel", "channel"],
      ["is_active", "is_active"],
    ];

    for (const [fieldName, colName] of columnMap) {
      if (skipKey && fieldName === "key") continue;
      if (hasOwn(fields, fieldName)) {
        setClauses.push(`${colName} = :${fieldName}`);
        params[`:${fieldName}`] = fields[fieldName];
      }
    }

    if (hasOwn(fields, "variables")) {
      setClauses.push("variables = :variables");
      params[":variables"] = JSON.stringify(fields.variables);
    }

    await db.run(
      `UPDATE ${p}notification_templates
       SET ${setClauses.join(", ")}
       WHERE id = :id`,
      params
    );

    return await db.get(
      `SELECT * FROM ${p}notification_templates WHERE id = :id LIMIT 1`,
      { ":id": id }
    );
  }

  // ── 4. PUT / PATCH /api/admin/notifications/templates/:id ─────────────────
  async function handleUpdateTemplate(ctx, templateId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/notifications/templates/:id");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const id = parsePositiveIntegerId(templateId);
    if (id === null) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_TEMPLATE_ID",
          message: "Template ID must be a positive integer",
        },
        400
      );
    }

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;

    const nowSec = getNowSec(ctx);
    if (await isLedgerMaintenanceLocked(ctx.db, nowSec)) {
      return ctx.json(
        {
          status: "error",
          code: "LEDGER_MAINTENANCE_LOCKED",
          fenced: true,
          message: "Write operation blocked while ledger_maintenance_lock is active",
        },
        503
      );
    }

    const parsed = parseTemplateFields(bodyCheck.body, { isCreate: false });
    if (!parsed.ok) {
      return validationError(ctx, parsed.message);
    }
    const fields = parsed.fields;
    if (Object.keys(fields).length === 0 && !parsed.hasRecognizedInput) {
      return validationError(ctx, "No valid updatable fields provided", "NO_UPDATABLE_FIELDS");
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}notification_templates WHERE id = :id LIMIT 1`,
      { ":id": id }
    );
    if (!existing) {
      return ctx.json(
        { status: "error", code: "TEMPLATE_NOT_FOUND", message: "Template not found" },
        404
      );
    }

    if (hasOwn(fields, "key") && fields.key !== existing.key) {
      const conflict = await ctx.db.get(
        `SELECT id FROM ${p}notification_templates WHERE key = :key AND id <> :id LIMIT 1`,
        { ":key": fields.key, ":id": id }
      );
      if (conflict) {
        return ctx.json(
          {
            status: "error",
            code: "TEMPLATE_KEY_CONFLICT",
            message: `Template key '${fields.key}' already exists`,
          },
          409
        );
      }
    }

    const updatedRow = await applyPartialTemplateUpdate(ctx.db, id, fields, nowSec);
    const mapped = mapTemplateRow(updatedRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "notification_template_update",
      targetType: "notification_template",
      targetId: String(id),
      details: {
        key: mapped.key,
        updated_fields: Object.keys(fields),
      },
      nowSec,
    });

    return ctx.json({
      status: "success",
      template: mapped,
    });
  }

  // ── 5. DELETE /api/admin/notifications/templates/:id ──────────────────────
  async function handleDeleteTemplate(ctx, templateId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/notifications/templates/:id");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const id = parsePositiveIntegerId(templateId);
    if (id === null) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_TEMPLATE_ID",
          message: "Template ID must be a positive integer",
        },
        400
      );
    }

    const nowSec = getNowSec(ctx);
    if (await isLedgerMaintenanceLocked(ctx.db, nowSec)) {
      return ctx.json(
        {
          status: "error",
          code: "LEDGER_MAINTENANCE_LOCKED",
          fenced: true,
          message: "Write operation blocked while ledger_maintenance_lock is active",
        },
        503
      );
    }

    const existing = await ctx.db.get(
      `SELECT id, key, category FROM ${p}notification_templates WHERE id = :id LIMIT 1`,
      { ":id": id }
    );
    if (!existing) {
      return ctx.json(
        { status: "error", code: "TEMPLATE_NOT_FOUND", message: "Template not found" },
        404
      );
    }

    const delRes = await ctx.db.run(
      `DELETE FROM ${p}notification_templates WHERE id = :id`,
      { ":id": id }
    );
    const deletedCount = Number(delRes?.rowsAffected ?? delRes?.changes ?? 0);
    if (deletedCount === 0) {
      return ctx.json(
        { status: "error", code: "TEMPLATE_NOT_FOUND", message: "Template not found" },
        404
      );
    }

    await recordAuditLog(ctx.db, ctx, {
      action: "notification_template_delete",
      targetType: "notification_template",
      targetId: String(id),
      details: {
        key: String(existing.key || ""),
        category: String(existing.category || ""),
      },
      nowSec,
    });

    return ctx.json({
      status: "success",
      deleted_id: id,
    });
  }

  // ── 6. GET /api/admin/notifications/broadcasts ────────────────────────────
  async function handleListBroadcasts(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/notifications/broadcasts");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    let limit = 20;
    const rawLimit = getQueryParam(ctx, "limit");
    if (rawLimit !== null && rawLimit !== undefined && String(rawLimit).trim() !== "") {
      const parsedLimit = parseBoundedInt(rawLimit, 1, 100);
      if (parsedLimit === null) {
        return validationError(ctx, "limit must be an integer between 1 and 100");
      }
      limit = parsedLimit;
    }

    let offset = 0;
    const rawOffset = getQueryParam(ctx, "offset");
    if (rawOffset !== null && rawOffset !== undefined && String(rawOffset).trim() !== "") {
      const parsedOffset = parseBoundedInt(rawOffset, 0, 100000);
      if (parsedOffset === null) {
        return validationError(ctx, "offset must be an integer between 0 and 100000");
      }
      offset = parsedOffset;
    }

    let statusFilter = null;
    const rawStatus = getQueryParam(ctx, "status");
    if (rawStatus !== null && rawStatus !== undefined && String(rawStatus).trim() !== "") {
      const cleanStatus = sanitizeSec08Text(rawStatus, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_BROADCAST_STATUS_SET.has(cleanStatus)) {
        return validationError(ctx, `Unsupported status filter: ${cleanStatus}`);
      }
      statusFilter = cleanStatus;
    }

    const whereSql = statusFilter ? "WHERE status = :status" : "";
    const countParams = statusFilter ? { ":status": statusFilter } : {};
    const listParams = statusFilter
      ? { ":status": statusFilter, ":limit": limit, ":offset": offset }
      : { ":limit": limit, ":offset": offset };

    const [countRow, rows] = await Promise.all([
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}notification_broadcasts ${whereSql}`, countParams),
      ctx.db.all(
        `SELECT *
         FROM ${p}notification_broadcasts
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT :limit OFFSET :offset`,
        listParams
      ),
    ]);

    return ctx.json({
      status: "success",
      broadcasts: (rows || []).map(mapBroadcastRow),
      total: Number(countRow?.cnt || 0),
      limit,
      offset,
    });
  }

  // ── Internal Broadcast Processing Engine (CAS + Batched + Outbox + R33) ───

  async function selectAudienceBatch(db, broadcast, checkpoint, limitCount, nowSec) {
    const targetType = String(broadcast.target_type || "all").toLowerCase();
    const targetValue = safeParseJsonObject(broadcast.target_value, {});

    const r33ExclusionSql = `
      AND NOT EXISTS (
        SELECT 1 FROM ${p}deleted_users du
        WHERE du.telegram_id = u.telegram_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${p}app_content c
        WHERE c.id = 'claim:acct_del:' || u.telegram_id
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
    `;

    if (targetType === "user" || targetType === "users" || targetType === "user_ids") {
      const candidateIds = [];
      if (targetValue.user_id !== undefined && targetValue.user_id !== null) {
        const s = String(targetValue.user_id).trim();
        if (NUMERIC_TG_ID_RE.test(s)) candidateIds.push(s);
      }
      if (Array.isArray(targetValue.user_ids)) {
        for (const item of targetValue.user_ids) {
          const s = String(item ?? "").trim();
          if (NUMERIC_TG_ID_RE.test(s)) candidateIds.push(s);
        }
      }
      const uniqueSorted = [...new Set(candidateIds)].sort();
      const afterCheckpoint = checkpoint
        ? uniqueSorted.filter((uid) => uid > checkpoint)
        : uniqueSorted;
      if (afterCheckpoint.length === 0) return [];

      // Query in chunks if large, up to limitCount eligible users
      const matched = [];
      const CHUNK = 50;
      for (let i = 0; i < afterCheckpoint.length && matched.length < limitCount; i += CHUNK) {
        const slice = afterCheckpoint.slice(i, i + CHUNK);
        const params = { ":nowSec": nowSec };
        const phs = [];
        for (let j = 0; j < slice.length; j++) {
          const k = `:uid_${j}`;
          phs.push(k);
          params[k] = slice[j];
        }
        const rows = await db.all(
          `SELECT u.telegram_id
           FROM ${p}users u
           WHERE u.telegram_id IN (${phs.join(", ")})
             ${r33ExclusionSql}
           ORDER BY u.telegram_id ASC`,
          params
        );
        for (const r of rows || []) {
          matched.push(String(r.telegram_id));
          if (matched.length >= limitCount) break;
        }
      }
      return matched;
    }

    const conditions = ["u.channel_joined = 1"];
    const params = { ":nowSec": nowSec, ":limit": limitCount };
    if (targetType === "premium") {
      conditions.push("u.is_premium = 1");
    }
    if (checkpoint) {
      conditions.push("u.telegram_id > :checkpoint");
      params[":checkpoint"] = String(checkpoint);
    }

    const rows = await db.all(
      `SELECT u.telegram_id
       FROM ${p}users u
       WHERE ${conditions.join(" AND ")}
         ${r33ExclusionSql}
       ORDER BY u.telegram_id ASC
       LIMIT :limit`,
      params
    );
    return (rows || []).map((r) => String(r.telegram_id));
  }

  async function loadUserPreferencesMap(db, userIds, channelPrefCol) {
    const prefMap = new Map();
    if (!Array.isArray(userIds) || userIds.length === 0) return prefMap;

    const params = {};
    const phs = [];
    for (let i = 0; i < userIds.length; i++) {
      const k = `:u_${i}`;
      phs.push(k);
      params[k] = userIds[i];
    }
    const rows = await db.all(
      `SELECT user_id, ${channelPrefCol} AS pref
       FROM ${p}notification_settings
       WHERE user_id IN (${phs.join(", ")})`,
      params
    );
    for (const r of rows || []) {
      if (r.pref) prefMap.set(String(r.user_id), String(r.pref).toLowerCase());
    }
    return prefMap;
  }

  async function executeBroadcastRun(ctx, broadcastId, nowSec, { maxUsersOverride = null } = {}) {
    const db = ctx.db;

    const existing = await db.get(
      `SELECT * FROM ${p}notification_broadcasts WHERE id = :id LIMIT 1`,
      { ":id": broadcastId }
    );
    if (!existing) {
      return { ok: false, status: 404, code: "BROADCAST_NOT_FOUND", message: "Broadcast not found" };
    }

    if (String(existing.status) === "sent") {
      return {
        ok: true,
        status: 200,
        payload: {
          status: "success",
          broadcast: mapBroadcastRow(existing),
          broadcastId,
          broadcast_status: "sent",
          already_sent: true,
          has_more: false,
          processed: 0,
          delivered: 0,
          sent: 0,
          mini_app_inserted: 0,
          telegram_queued: 0,
          deduplicated: 0,
          fenced: 0,
          skipped_by_pref: 0,
          failed: 0,
          last_processed_user_id: existing.last_processed_user_id ?? null,
        },
      };
    }

    if (await isLedgerMaintenanceLocked(db, nowSec)) {
      return {
        ok: false,
        status: 503,
        code: "LEDGER_MAINTENANCE_LOCKED",
        fenced: true,
        message: "Broadcast delivery blocked while ledger_maintenance_lock is active",
        broadcast: mapBroadcastRow(existing),
      };
    }

    const staleBeforeSec = nowSec - configuredStaleTtlSec;
    const wasStaleRecovery =
      String(existing.status) === "sending" &&
      existing.claimed_at !== null &&
      existing.claimed_at !== undefined &&
      Number(existing.claimed_at) <= staleBeforeSec;

    // Atomic CAS claim — prevents concurrent double-processing and allows safe
    // resume when claimed_at is NULL (bounded-batch handoff) or expired (stale claim).
    const claimRes = await db.run(
      `UPDATE ${p}notification_broadcasts
       SET status = 'sending',
           claimed_at = :nowSec
       WHERE id = :id
         AND (
           status IN ('pending', 'scheduled', 'failed')
           OR (
             status = 'sending'
             AND (claimed_at IS NULL OR claimed_at <= :staleBeforeSec)
           )
         )`,
      {
        ":id": broadcastId,
        ":nowSec": nowSec,
        ":staleBeforeSec": staleBeforeSec,
      }
    );

    const claimChanges = Number(claimRes?.rowsAffected ?? claimRes?.changes ?? 0);
    if (claimChanges !== 1) {
      const latest = await db.get(
        `SELECT * FROM ${p}notification_broadcasts WHERE id = :id LIMIT 1`,
        { ":id": broadcastId }
      );
      if (latest && String(latest.status) === "sent") {
        return {
          ok: true,
          status: 200,
          payload: {
            status: "success",
            broadcast: mapBroadcastRow(latest),
            broadcastId,
            broadcast_status: "sent",
            already_sent: true,
            has_more: false,
            processed: 0,
            delivered: 0,
            sent: 0,
            mini_app_inserted: 0,
            telegram_queued: 0,
            deduplicated: 0,
            fenced: 0,
            skipped_by_pref: 0,
            failed: 0,
            last_processed_user_id: latest.last_processed_user_id ?? null,
          },
        };
      }
      return {
        ok: false,
        status: 409,
        code: "BROADCAST_ALREADY_SENDING",
        message: "Broadcast is currently being processed by another invocation",
        broadcast: latest ? mapBroadcastRow(latest) : mapBroadcastRow(existing),
      };
    }

    // Re-read claimed broadcast row
    const broadcast = await db.get(
      `SELECT * FROM ${p}notification_broadcasts WHERE id = :id LIMIT 1`,
      { ":id": broadcastId }
    );

    // RISK-1 defense-in-depth: sanitize metadata on read too, never honoring
    // force_channel or target_all_users in this public/admin delivery path.
    const metaClean = stripReservedBroadcastMetadata(broadcast.metadata);
    const safeBroadcastMeta = metaClean.ok ? metaClean.value : {};

    const broadcastChannel = ALLOWED_CHANNEL_SET.has(String(broadcast.channel || "").toLowerCase())
      ? String(broadcast.channel).toLowerCase()
      : "mini_app";
    const category = String(broadcast.category || "announcement").toLowerCase();
    const priority = String(broadcast.priority || "medium").toLowerCase();
    const channelPrefCol = getChannelPrefColumn(category);
    const defaultPref = getDefaultChannelPref(channelPrefCol);

    const effectiveBatchSize = Math.max(
      1,
      Math.min(
        Number(broadcast.batch_size || configuredBatchSize),
        MAX_BROADCAST_BATCH_SIZE
      )
    );
    const invocationCap =
      maxUsersOverride !== null && Number.isInteger(maxUsersOverride)
        ? Math.max(1, Math.min(maxUsersOverride, configuredMaxUsers))
        : configuredMaxUsers;

    let checkpoint = broadcast.last_processed_user_id
      ? String(broadcast.last_processed_user_id)
      : null;

    let processed = 0;
    let delivered = 0;
    let miniAppInserted = 0;
    let telegramQueued = 0;
    let deduplicated = 0;
    let fenced = 0;
    let skippedByPref = 0;
    let failed = 0;
    let hasMore = false;
    let maintenanceInterrupted = false;
    let haltedByError = false;

    const channelResults = {
      mini_app: { delivered: 0, deduplicated: 0, fenced: 0, failed: 0 },
      telegram: { delivered: 0, deduplicated: 0, fenced: 0, failed: 0 },
    };

    const notifMetaJson = JSON.stringify({
      ...safeBroadcastMeta,
      broadcast_id: broadcastId,
    });
    const queuePayloadJson = JSON.stringify({
      type: "broadcast",
      broadcast_id: broadcastId,
      category,
      priority,
      title: String(broadcast.title || ""),
      message: String(broadcast.message || ""),
      metadata: safeBroadcastMeta,
    });

    try {
      while (processed < invocationCap) {
        if (await isLedgerMaintenanceLocked(db, nowSec)) {
          maintenanceInterrupted = true;
          hasMore = true;
          break;
        }

        const remainingBudget = invocationCap - processed;
        const fetchSize = Math.min(effectiveBatchSize, remainingBudget);
        // Fetch +1 to determine accurately if additional eligible users remain
        const fetched = await selectAudienceBatch(db, broadcast, checkpoint, fetchSize + 1, nowSec);
        if (fetched.length === 0) {
          hasMore = false;
          break;
        }

        const moreAfterThisBatch = fetched.length > fetchSize;
        const batchUserIds = moreAfterThisBatch ? fetched.slice(0, fetchSize) : fetched;
        const prefMap = await loadUserPreferencesMap(db, batchUserIds, channelPrefCol);

        let batchProcessed = 0;
        let batchDelivered = 0;
        let batchSafeCheckpoint = checkpoint;

        for (const uid of batchUserIds) {
          const userPref = prefMap.get(uid) || defaultPref;
          const allowMiniApp =
            (broadcastChannel === "mini_app" || broadcastChannel === "both") &&
            (userPref === "mini_app" || userPref === "both");
          const allowTelegram =
            (broadcastChannel === "telegram" || broadcastChannel === "both") &&
            (userPref === "telegram" || userPref === "both");

          if (!allowMiniApp && !allowTelegram) {
            if (await isLedgerMaintenanceLocked(db, nowSec)) {
              maintenanceInterrupted = true;
              hasMore = true;
              break;
            }
            skippedByPref += 1;
            batchProcessed += 1;
            batchSafeCheckpoint = uid;
            continue;
          }

          const notifId = `bc_${broadcastId}_${uid}`;
          const rowChannel =
            allowMiniApp && allowTelegram ? "both" : allowTelegram ? "telegram" : "mini_app";

          let miniAppOutcome = allowMiniApp ? "pending" : "disabled";
          let telegramOutcome = allowTelegram ? "pending" : "disabled";

          // 1. Mini App Notification Insert (strictly fenced & idempotent, tracked independently)
          if (allowMiniApp) {
            try {
              const insNotif = await db.run(
                `INSERT OR IGNORE INTO ${p}notifications
                   (id, user_id, type, title, message, metadata, read_status, created_at,
                    priority, category, channel, status, archived)
                 SELECT :id, :uid, 'broadcast', :title, :message, :metadata, 0, :nowSec,
                        :priority, :category, :channel, 'delivered', 0
                 FROM (SELECT 1)
                 WHERE EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid)
                   AND NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = :uid)
                   AND NOT EXISTS (
                     SELECT 1 FROM ${p}app_content c
                     WHERE c.id = 'claim:acct_del:' || :uid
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
                   )`,
                {
                  ":id": notifId,
                  ":uid": uid,
                  ":title": String(broadcast.title || ""),
                  ":message": String(broadcast.message || ""),
                  ":metadata": notifMetaJson,
                  ":nowSec": nowSec,
                  ":priority": priority,
                  ":category": category,
                  ":channel": rowChannel,
                }
              );

              const notifChanges = Number(insNotif?.rowsAffected ?? insNotif?.changes ?? 0);
              if (notifChanges > 0) {
                miniAppInserted += 1;
                channelResults.mini_app.delivered += 1;
                miniAppOutcome = "delivered";
              } else {
                const existsRow = await db.get(
                  `SELECT id FROM ${p}notifications WHERE id = :id LIMIT 1`,
                  { ":id": notifId }
                );
                if (existsRow) {
                  channelResults.mini_app.deduplicated += 1;
                  miniAppOutcome = "deduplicated";
                } else if (await isLedgerMaintenanceLocked(db, nowSec)) {
                  miniAppOutcome = "maint_fenced";
                } else {
                  channelResults.mini_app.fenced += 1;
                  miniAppOutcome = "r33_fenced";
                }
              }
            } catch {
              channelResults.mini_app.failed += 1;
              miniAppOutcome = "failed";
            }
          }

          if (miniAppOutcome === "maint_fenced") {
            maintenanceInterrupted = true;
            hasMore = true;
            break;
          }

          // 2. Telegram Outbox Queue Insert (NEVER calls Bot API directly in RPC, tracked independently)
          if (allowTelegram) {
            try {
              const insQueue = await db.run(
                `INSERT OR IGNORE INTO ${p}notification_queue
                   (notification_id, user_id, channel, priority, status, attempts,
                    max_attempts, next_retry_at, payload, created_at)
                 SELECT :nid, :uid, 'telegram', :priority, 'pending', 0,
                        3, NULL, :payload, :nowSec
                 FROM (SELECT 1)
                 WHERE EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid)
                   AND NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = :uid)
                   AND NOT EXISTS (
                     SELECT 1 FROM ${p}app_content c
                     WHERE c.id = 'claim:acct_del:' || :uid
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
                   )`,
                {
                  ":nid": notifId,
                  ":uid": uid,
                  ":priority": priority,
                  ":payload": queuePayloadJson,
                  ":nowSec": nowSec,
                }
              );

              const queueChanges = Number(insQueue?.rowsAffected ?? insQueue?.changes ?? 0);
              if (queueChanges > 0) {
                telegramQueued += 1;
                channelResults.telegram.delivered += 1;
                telegramOutcome = "delivered";
              } else {
                const existsQueue = await db.get(
                  `SELECT id FROM ${p}notification_queue
                   WHERE notification_id = :nid AND user_id = :uid
                   LIMIT 1`,
                  { ":nid": notifId, ":uid": uid }
                );
                if (existsQueue) {
                  channelResults.telegram.deduplicated += 1;
                  telegramOutcome = "deduplicated";
                } else if (await isLedgerMaintenanceLocked(db, nowSec)) {
                  telegramOutcome = "maint_fenced";
                } else {
                  channelResults.telegram.fenced += 1;
                  telegramOutcome = "r33_fenced";
                }
              }
            } catch {
              channelResults.telegram.failed += 1;
              telegramOutcome = "failed";
            }
          }

          if (telegramOutcome === "maint_fenced") {
            maintenanceInterrupted = true;
            hasMore = true;
            break;
          }

          const anyChannelFailed =
            miniAppOutcome === "failed" || telegramOutcome === "failed";
          const anyChannelR33Fenced =
            miniAppOutcome === "r33_fenced" || telegramOutcome === "r33_fenced";
          const anyChannelDelivered =
            miniAppOutcome === "delivered" || telegramOutcome === "delivered";
          const anyChannelDeduplicated =
            miniAppOutcome === "deduplicated" || telegramOutcome === "deduplicated";

          // H-1 & H-2: Any channel failure marks the user delivery as failed, never counts
          // partial delivery as full user delivery, and halts BEFORE advancing checkpoint
          // past this user so retry/resume recovers the failed channel without duplicates.
          if (anyChannelFailed) {
            failed += 1;
            if (anyChannelDeduplicated) {
              deduplicated += 1;
            }
            haltedByError = true;
            hasMore = true;
            break;
          }

          // Per-user R33 account-deletion fence: increment fenced and advance checkpoint
          // without halting the broadcast for remaining eligible users.
          if (anyChannelR33Fenced) {
            fenced += 1;
            batchProcessed += 1;
            batchSafeCheckpoint = uid;
            continue;
          }

          // All enabled channels succeeded ("delivered" or "deduplicated")
          if (anyChannelDeduplicated) {
            deduplicated += 1;
          }
          if (anyChannelDelivered) {
            batchDelivered += 1;
          }
          batchProcessed += 1;
          batchSafeCheckpoint = uid;
        }

        processed += batchProcessed;
        delivered += batchDelivered;

        // Only advance last_processed_user_id to the last safely settled user
        if (batchProcessed > 0 && batchSafeCheckpoint !== null) {
          checkpoint = batchSafeCheckpoint;
          await db.run(
            `UPDATE ${p}notification_broadcasts
             SET total_sent = total_sent + :batchProcessed,
                 total_delivered = total_delivered + :batchDelivered,
                 last_processed_user_id = :checkpoint,
                 claimed_at = :nowSec
             WHERE id = :id`,
            {
              ":batchProcessed": batchProcessed,
              ":batchDelivered": batchDelivered,
              ":checkpoint": checkpoint,
              ":nowSec": nowSec,
              ":id": broadcastId,
            }
          );
        }

        if (maintenanceInterrupted || haltedByError) {
          hasMore = true;
          break;
        }
        if (!moreAfterThisBatch) {
          hasMore = false;
          break;
        }
        if (processed >= invocationCap) {
          hasMore = true;
          break;
        }
      }
    } catch {
      haltedByError = true;
      hasMore = true;
      if (failed === 0) {
        failed += 1;
      }
    }

    let finalStatus = "sent";
    if (maintenanceInterrupted) {
      finalStatus = "sending";
      try {
        await db.run(
          `UPDATE ${p}notification_broadcasts
           SET status = 'sending', claimed_at = NULL
           WHERE id = :id`,
          { ":id": broadcastId }
        );
      } catch {
        // best-effort lease release
      }
    } else if (haltedByError || failed > 0) {
      finalStatus = "failed";
      try {
        await db.run(
          `UPDATE ${p}notification_broadcasts
           SET status = 'failed', claimed_at = NULL
           WHERE id = :id`,
          { ":id": broadcastId }
        );
      } catch {
        // best-effort lease release
      }
    } else if (hasMore) {
      // Bounded V8 slice finished; release active lease (`claimed_at = NULL`) while
      // keeping `status = 'sending'` and `last_processed_user_id` so the next
      // `/send` invocation can CAS-claim immediately and resume without duplicates.
      finalStatus = "sending";
      await db.run(
        `UPDATE ${p}notification_broadcasts
         SET status = 'sending', claimed_at = NULL
         WHERE id = :id`,
        { ":id": broadcastId }
      );
    } else {
      finalStatus = "sent";
      await db.run(
        `UPDATE ${p}notification_broadcasts
         SET status = 'sent',
             sent_at = :nowSec,
             claimed_at = NULL
         WHERE id = :id`,
        {
          ":nowSec": nowSec,
          ":id": broadcastId,
        }
      );
    }

    let updatedRow = null;
    try {
      updatedRow = await db.get(
        `SELECT * FROM ${p}notification_broadcasts WHERE id = :id LIMIT 1`,
        { ":id": broadcastId }
      );
    } catch {
      updatedRow = {
        ...broadcast,
        status: finalStatus,
        claimed_at: null,
        last_processed_user_id: checkpoint,
      };
    }
    const mappedBroadcast = mapBroadcastRow(updatedRow || broadcast);

    const isFailedRun = finalStatus === "failed";
    const isPartialFailure =
      isFailedRun &&
      (miniAppInserted > 0 ||
        telegramQueued > 0 ||
        delivered > 0 ||
        deduplicated > 0 ||
        Number(mappedBroadcast?.total_delivered || 0) > 0);

    try {
      await recordAuditLog(db, ctx, {
        action: "notification_broadcast_send",
        targetType: "notification_broadcast",
        targetId: String(broadcastId),
        details: {
          broadcast_status: finalStatus,
          partial_failure: isPartialFailure,
          has_more: hasMore,
          stale_recovery: wasStaleRecovery,
          maintenance_interrupted: maintenanceInterrupted,
          processed,
          delivered,
          mini_app_inserted: miniAppInserted,
          telegram_queued: telegramQueued,
          deduplicated,
          fenced,
          skipped_by_pref: skippedByPref,
          failed,
          channel_results: channelResults,
          last_processed_user_id: checkpoint,
        },
        nowSec,
      });
    } catch {
      // best-effort audit log when DB encountered transient failure
    }

    if (maintenanceInterrupted) {
      const maintPayload = {
        status: "error",
        code: "LEDGER_MAINTENANCE_LOCKED",
        fenced: true,
        fenced_count: fenced,
        maintenance_interrupted: true,
        message: "Broadcast delivery paused because ledger_maintenance_lock became active",
        broadcast: mappedBroadcast,
        broadcastId,
        broadcast_status: finalStatus,
        has_more: hasMore,
        stale_recovery: wasStaleRecovery,
        processed,
        delivered,
        sent: delivered,
        mini_app_inserted: miniAppInserted,
        telegram_queued: telegramQueued,
        deduplicated,
        skipped_by_pref: skippedByPref,
        failed,
        channel_results: channelResults,
        last_processed_user_id: checkpoint,
      };
      return {
        ok: false,
        status: 503,
        code: "LEDGER_MAINTENANCE_LOCKED",
        fenced: true,
        message: maintPayload.message,
        broadcast: mappedBroadcast,
        payload: maintPayload,
      };
    }

    return {
      ok: true,
      status: 200,
      payload: {
        status: isFailedRun ? "error" : "success",
        ...(isFailedRun
          ? {
              code: isPartialFailure ? "BROADCAST_PARTIAL_FAILURE" : "BROADCAST_DELIVERY_FAILED",
              message: isPartialFailure
                ? "Broadcast delivery partially failed; checkpoint preserved for safe resume"
                : "Broadcast delivery failed; checkpoint preserved for safe resume",
            }
          : {}),
        broadcast: mappedBroadcast,
        broadcastId,
        broadcast_status: finalStatus,
        partial_failure: isPartialFailure,
        has_more: hasMore,
        stale_recovery: wasStaleRecovery,
        processed,
        delivered,
        sent: delivered,
        mini_app_inserted: miniAppInserted,
        telegram_queued: telegramQueued,
        deduplicated,
        fenced,
        skipped_by_pref: skippedByPref,
        failed,
        channel_results: channelResults,
        last_processed_user_id: checkpoint,
      },
    };
  }

  // ── 7. POST /api/admin/notifications/broadcasts ───────────────────────────
  async function handleCreateBroadcast(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/notifications/broadcasts");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const nowSec = getNowSec(ctx);
    if (await isLedgerMaintenanceLocked(ctx.db, nowSec)) {
      return ctx.json(
        {
          status: "error",
          code: "LEDGER_MAINTENANCE_LOCKED",
          fenced: true,
          message: "Broadcast creation blocked while ledger_maintenance_lock is active",
        },
        503
      );
    }

    // Title
    if (typeof body.title !== "string") {
      return validationError(ctx, "title is required and must be a string");
    }
    const title = sanitizeSec08Text(body.title, { maxLength: 200 });
    if (!title) {
      return validationError(ctx, "title cannot be empty");
    }
    if (hasDangerousText(title)) {
      return validationError(ctx, "title contains disallowed markup or script content");
    }

    // Message
    if (typeof body.message !== "string") {
      return validationError(ctx, "message is required and must be a string");
    }
    const message = sanitizeSec08Text(body.message, { allowNewlines: true, maxLength: 4000 });
    if (!message) {
      return validationError(ctx, "message cannot be empty");
    }
    if (hasDangerousText(message)) {
      return validationError(ctx, "message contains disallowed markup or script content");
    }

    // Category
    let category = "announcement";
    if (hasOwn(body, "category") && body.category !== undefined && body.category !== null && body.category !== "") {
      if (typeof body.category !== "string") {
        return validationError(ctx, "category must be a string");
      }
      category = sanitizeSec08Text(body.category, { maxLength: 32 }).toLowerCase();
      if (!ALLOWED_CATEGORY_SET.has(category)) {
        return validationError(ctx, `Unsupported category: ${category}`);
      }
    }

    // Priority
    let priority = "medium";
    if (hasOwn(body, "priority") && body.priority !== undefined && body.priority !== null && body.priority !== "") {
      if (typeof body.priority !== "string") {
        return validationError(ctx, "priority must be a string");
      }
      priority = sanitizeSec08Text(body.priority, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_PRIORITY_SET.has(priority)) {
        return validationError(ctx, `Unsupported priority: ${priority}`);
      }
    }

    // Channel
    let channel = "mini_app";
    if (hasOwn(body, "channel") && body.channel !== undefined && body.channel !== null && body.channel !== "") {
      if (typeof body.channel !== "string") {
        return validationError(ctx, "channel must be a string");
      }
      channel = sanitizeSec08Text(body.channel, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_CHANNEL_SET.has(channel)) {
        return validationError(ctx, `Unsupported channel: ${channel}`);
      }
    }

    // Target type & target value
    let targetType = "all";
    if (hasOwn(body, "target_type") && body.target_type !== undefined && body.target_type !== null && body.target_type !== "") {
      if (typeof body.target_type !== "string") {
        return validationError(ctx, "target_type must be a string");
      }
      targetType = sanitizeSec08Text(body.target_type, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_TARGET_TYPE_SET.has(targetType)) {
        return validationError(ctx, `Unsupported target_type: ${targetType}`);
      }
    }

    const targetValCheck = validateTargetValueInput(targetType, body.target_value);
    if (!targetValCheck.ok) {
      return validationError(ctx, targetValCheck.message);
    }

    // scheduled_at
    const scheduledCheck = parseScheduledAtInput(body.scheduled_at);
    if (!scheduledCheck.ok) {
      return validationError(ctx, scheduledCheck.message);
    }
    const scheduledAtSec = scheduledCheck.value;

    // Optional bounded batch_size & batch_delay_ms
    let batchSize = configuredBatchSize;
    if (hasOwn(body, "batch_size") && body.batch_size !== undefined && body.batch_size !== null) {
      const parsedBatch = parseBoundedInt(body.batch_size, 1, MAX_BROADCAST_BATCH_SIZE);
      if (parsedBatch === null) {
        return validationError(ctx, `batch_size must be an integer between 1 and ${MAX_BROADCAST_BATCH_SIZE}`);
      }
      batchSize = parsedBatch;
    }

    let batchDelayMs = 500;
    if (hasOwn(body, "batch_delay_ms") && body.batch_delay_ms !== undefined && body.batch_delay_ms !== null) {
      const parsedDelay = parseBoundedInt(body.batch_delay_ms, 0, 5000);
      if (parsedDelay === null) {
        return validationError(ctx, "batch_delay_ms must be an integer between 0 and 5000");
      }
      batchDelayMs = parsedDelay;
    }

    // Optional bounded max_users for immediate execution (validate before INSERT)
    let maxUsersOverride = null;
    if (!scheduledAtSec && hasOwn(body, "max_users") && body.max_users !== undefined && body.max_users !== null) {
      const parsedCap = parseBoundedInt(body.max_users, 1, configuredMaxUsers);
      if (parsedCap === null) {
        return validationError(ctx, `max_users must be an integer between 1 and ${configuredMaxUsers}`);
      }
      maxUsersOverride = parsedCap;
    }

    // RISK-1: Sanitize metadata (Object or JSON string) and strip reserved flags
    const metaCheck = stripReservedBroadcastMetadata(body.metadata);
    if (!metaCheck.ok) {
      return validationError(ctx, metaCheck.message, "INVALID_METADATA");
    }
    const sanitizedMetadata = metaCheck.value;

    const initialStatus = scheduledAtSec ? "scheduled" : "pending";
    const adminId = String(ctx.user.id);

    const insertRes = await ctx.db.run(
      `INSERT INTO ${p}notification_broadcasts
         (admin_id, title, message, category, priority, channel, target_type, target_value,
          scheduled_at, sent_at, status, total_sent, total_delivered, total_read,
          metadata, created_at, last_processed_user_id, batch_size, batch_delay_ms, claimed_at)
       VALUES
         (:admin_id, :title, :message, :category, :priority, :channel, :target_type, :target_value,
          :scheduled_at, NULL, :status, 0, 0, 0,
          :metadata, :nowSec, NULL, :batch_size, :batch_delay_ms, NULL)`,
      {
        ":admin_id": adminId,
        ":title": title,
        ":message": message,
        ":category": category,
        ":priority": priority,
        ":channel": channel,
        ":target_type": targetType,
        ":target_value": JSON.stringify(targetValCheck.value),
        ":scheduled_at": scheduledAtSec,
        ":status": initialStatus,
        ":metadata": JSON.stringify(sanitizedMetadata),
        ":nowSec": nowSec,
        ":batch_size": batchSize,
        ":batch_delay_ms": batchDelayMs,
      }
    );

    let broadcastId = Number(insertRes?.lastInsertRowid ?? 0);
    if (!broadcastId) {
      const latest = await ctx.db.get(
        `SELECT id FROM ${p}notification_broadcasts
         WHERE admin_id = :admin_id
         ORDER BY id DESC LIMIT 1`,
        { ":admin_id": adminId }
      );
      broadcastId = Number(latest?.id ?? 0);
    }

    const createdRow = await ctx.db.get(
      `SELECT * FROM ${p}notification_broadcasts WHERE id = :id LIMIT 1`,
      { ":id": broadcastId }
    );
    const mappedCreated = mapBroadcastRow(createdRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "notification_broadcast_create",
      targetType: "notification_broadcast",
      targetId: String(broadcastId),
      details: {
        category,
        priority,
        channel,
        target_type: targetType,
        scheduled_at: mappedCreated.scheduled_at,
        status: initialStatus,
      },
      nowSec,
    });

    if (scheduledAtSec) {
      return ctx.json(
        {
          status: "success",
          broadcast: mappedCreated,
          broadcastId,
          broadcast_status: "scheduled",
          scheduled: true,
          sent: 0,
          delivered: 0,
          has_more: false,
        },
        201
      );
    }

    // Immediate bounded execution for non-scheduled broadcasts
    const runResult = await executeBroadcastRun(ctx, broadcastId, nowSec, { maxUsersOverride });
    if (!runResult.ok) {
      return ctx.json(
        runResult.payload || {
          status: "error",
          code: runResult.code,
          message: runResult.message,
          fenced: Boolean(runResult.fenced),
          broadcast: runResult.broadcast || mappedCreated,
        },
        runResult.status
      );
    }

    return ctx.json(runResult.payload, 201);
  }

  // ── 8. POST /api/admin/notifications/broadcasts/:id/send ──────────────────
  async function handleProcessBroadcast(ctx, broadcastIdParam) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/notifications/broadcasts/:id/send");
    const authErr = requireBroadcastAdmin(ctx);
    if (authErr) return authErr;

    const broadcastId = parsePositiveIntegerId(broadcastIdParam);
    if (broadcastId === null) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_BROADCAST_ID",
          message: "Broadcast ID must be a positive integer",
        },
        400
      );
    }

    let maxUsersOverride = null;
    if (ctx?.body && typeof ctx.body === "object" && !Array.isArray(ctx.body)) {
      if (hasOwn(ctx.body, "max_users") && ctx.body.max_users !== undefined && ctx.body.max_users !== null) {
        const parsedCap = parseBoundedInt(ctx.body.max_users, 1, configuredMaxUsers);
        if (parsedCap === null) {
          return validationError(ctx, `max_users must be an integer between 1 and ${configuredMaxUsers}`);
        }
        maxUsersOverride = parsedCap;
      }
    }

    const nowSec = getNowSec(ctx);
    const runResult = await executeBroadcastRun(ctx, broadcastId, nowSec, { maxUsersOverride });
    if (!runResult.ok) {
      return ctx.json(
        runResult.payload || {
          status: "error",
          code: runResult.code,
          message: runResult.message,
          fenced: Boolean(runResult.fenced),
          broadcast: runResult.broadcast,
        },
        runResult.status
      );
    }

    return ctx.json(runResult.payload, 200);
  }

  return Object.freeze({
    handleAdminAnalytics,
    handleListTemplates,
    handleCreateTemplate,
    handleUpdateTemplate,
    handleDeleteTemplate,
    handleListBroadcasts,
    handleCreateBroadcast,
    handleProcessBroadcast,
  });
}
