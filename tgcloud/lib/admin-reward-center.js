// ============================================================================
// Batch 2D-2 — Reward Center Admin (`tgcloud/lib/admin-reward-center.js`)
// ============================================================================
// Implements all 26 Reward Center Admin handlers across 14 route patterns for
// Telegram Serverless (matching Worker `worker-proxy.js` / `reward_center.js`
// & Admin UI `admin.js`):
//   1. GET    /api/admin/reward-center/overview               (manage_rewards)
//   2. GET    /api/admin/reward-center/analytics              (manage_rewards)
//   3. GET    /api/admin/reward-center/wheel/config           (manage_rewards)
//   4. PUT/POST /api/admin/reward-center/wheel/config         (manage_rewards)
//   5. GET    /api/admin/reward-center/wheel/rewards          (manage_rewards)
//   6. POST   /api/admin/reward-center/wheel/rewards          (manage_rewards)
//   7. PUT/PATCH/DELETE /api/admin/reward-center/wheel/rewards/:id
//   8. GET    /api/admin/reward-center/library                (manage_rewards)
//   9. POST   /api/admin/reward-center/library                (manage_rewards)
//  10. PUT/PATCH/DELETE /api/admin/reward-center/library/:id
//  11. GET    /api/admin/reward-center/referral-tiers         (manage_rewards)
//  12. POST   /api/admin/reward-center/referral-tiers         (manage_rewards)
//  13. PUT/PATCH/DELETE /api/admin/reward-center/referral-tiers/:id
//  14. GET    /api/admin/reward-center/mission-rewards        (manage_rewards)
//  15. POST   /api/admin/reward-center/mission-rewards        (manage_rewards)
//  16. PUT/PATCH/DELETE /api/admin/reward-center/mission-rewards/:id
//  17. GET    /api/admin/reward-center/campaigns              (manage_rewards)
//  18. POST   /api/admin/reward-center/campaigns              (manage_rewards)
//  19. PUT/PATCH/DELETE /api/admin/reward-center/campaigns/:id
//  20. GET    /api/admin/reward-center/emergency              (manage_rewards)
//  21. PUT/POST /api/admin/reward-center/emergency            (manage_rewards)
//
// Security & Runtime Invariants:
// - Pure V8 isolate compatibility (zero Node.js built-ins, zero process.env,
//   zero Buffer, zero npm packages, zero global URL/URLSearchParams).
// - Enforces `assertPublicDbProxyEnforced(ctx.db)` on every handler.
// - Enforces `manage_rewards` permission on every handler (defense-in-depth;
//   bidirectional RBAC maps `manage_rewards` <-> `wallet.reward` / `referral.reward`).
// - Parameterized SQL queries only (`:param` bindings), zero RETURNING/NOW/INTERVAL.
// - `Asia/Tehran` timezone day/week/month boundaries on Unix epoch seconds.
// - R33 tombstone PII masking in `analytics.top_winners`.
// - Software FK cascade (`cascadeDeleteRewardLibraryItem`) on library delete.
// - Audit logging to `admin_logs` using verified `ctx.user.id` and client IP.
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  hasAdminPermission,
} from "./security-boundary.js";
import { cascadeDeleteRewardLibraryItem } from "./cascades.js";

export const ALLOWED_WHEEL_REWARD_TYPES = Object.freeze([
  "token",
  "tokens",
  "spin",
  "voucher",
  "nft",
  "premium",
  "coupon",
  "external",
  "no_reward",
]);
export const ALLOWED_WHEEL_REWARD_TYPE_SET = Object.freeze(new Set(ALLOWED_WHEEL_REWARD_TYPES));

export const ALLOWED_LIBRARY_REWARD_TYPES = Object.freeze([
  "token",
  "tokens",
  "spin",
  "voucher",
  "nft",
  "premium",
  "coupon",
  "avatar",
  "badge",
  "external",
]);
export const ALLOWED_LIBRARY_REWARD_TYPE_SET = Object.freeze(new Set(ALLOWED_LIBRARY_REWARD_TYPES));

export const ALLOWED_CAMPAIGN_STATUSES = Object.freeze([
  "active",
  "inactive",
  "paused",
  "draft",
  "ended",
  "archived",
]);
export const ALLOWED_CAMPAIGN_STATUS_SET = Object.freeze(new Set(ALLOWED_CAMPAIGN_STATUSES));

export const DEFAULT_WHEEL_CONFIG = Object.freeze({
  is_enabled: true,
  daily_spin_enabled: true,
  referral_spin_enabled: false,
  mission_spin_enabled: false,
  premium_spin_enabled: true,
  campaign_spin_enabled: true,
  maintenance_mode: false,
  segment_count: 8,
  version: "1.0.0",
  theme: "default",
  max_spins_per_user: 3,
  cooldown_seconds: 0,
  max_reward_per_day: 1000,
});

export const DEFAULT_EMERGENCY_CONTROLS = Object.freeze({
  disable_wheel: false,
  disable_referral_rewards: false,
  disable_mission_rewards: false,
  disable_campaigns: false,
  disable_reward_engine: false,
});

const CAMPAIGN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MISSION_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const INTERNAL_AD_IMAGE_URL_RE = /^\/api\/advertisements\/image\/[A-Za-z0-9_-]{8,40}$/;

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

const TEHRAN_TIMEZONE = "Asia/Tehran";
const tehranDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TEHRAN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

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

function extractClientIp(headers) {
  if (!headers || typeof headers !== "object") return null;
  const raw =
    headers["cf-connecting-ip"] ||
    headers["x-forwarded-for"] ||
    headers["x-real-ip"] ||
    null;
  if (!raw) return null;
  const first = String(raw).split(",")[0].trim();
  return sanitizeSec08Text(first, { maxLength: 64 }) || null;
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

export function getTehranWeekStartDateString(tehranDateStr) {
  const [year, month, day] = String(tehranDateStr).split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  const dayOfWeek = d.getUTCDay(); // 0 = Sun, ..., 6 = Sat
  const daysSinceSaturday = (dayOfWeek + 1) % 7;
  d.setUTCDate(d.getUTCDate() - daysSinceSaturday);
  return d.toISOString().slice(0, 10);
}

export function getTehranMonthStartDateString(tehranDateStr) {
  return `${String(tehranDateStr).slice(0, 7)}-01`;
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

function parseCampaignDateInput(rawVal) {
  if (rawVal === null || rawVal === undefined) return { ok: true, value: null };
  if (typeof rawVal === "string" && rawVal.trim() === "") return { ok: true, value: null };
  if (typeof rawVal === "boolean" || typeof rawVal === "object") {
    return { ok: false };
  }
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal) || rawVal < 0) return { ok: false };
    const sec = rawVal > 1e12 ? Math.floor(rawVal / 1000) : Math.floor(rawVal);
    return { ok: true, value: sec };
  }
  const s = sanitizeSec08Text(rawVal, { maxLength: 64 });
  if (!s) return { ok: true, value: null };
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 0) return { ok: false };
    return { ok: true, value: n > 1e12 ? Math.floor(n / 1000) : n };
  }
  // Handle HTML <input type="datetime-local"> (YYYY-MM-DDTHH:mm or YYYY-MM-DDTHH:mm:ss) in Asia/Tehran
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    const withSec = s.length === 16 ? `${s}:00` : s;
    const ms = Date.parse(`${withSec}+03:30`);
    if (Number.isFinite(ms)) return { ok: true, value: Math.floor(ms / 1000) };
    return { ok: false };
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return { ok: false };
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

const METADATA_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const METADATA_FORBIDDEN_KEYS = Object.freeze(new Set(["__proto__", "constructor", "prototype"]));
const MAX_METADATA_DEPTH = 8;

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
  // Unspecified (::) and Loopback (::1) and deprecated IPv4-compatible (::/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrReservedIpv4Octets([(g6 >>> 8) & 255, g6 & 255, (g7 >>> 8) & 255, g7 & 255]);
  }
  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0x0001) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4Octets([(g6 >>> 8) & 255, g6 & 255, (g7 >>> 8) & 255, g7 & 255]);
    }
  }
  // Unique Local (fc00::/7), Link-Local (fe80::/10), Site-Local (fec0::/10), Multicast (ff00::/8)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  // Documentation (2001:db8::/32) and Discard (100::/64)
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
  // Strip trailing DNS root dot(s) so `localhost.` cannot bypass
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

  // IPv6 literals (canonical expansion + fail-closed)
  if (host.includes(":")) {
    const groups = expandCanonicalIpv6Groups(host);
    if (!groups) return true;
    return isPrivateOrReservedIpv6Groups(groups);
  }

  // IPv4 literals — detect standard dotted-quad as well as shorthand/decimal/hex/octal forms
  const labels = host.split(".");
  const lastLabel = labels[labels.length - 1] || "";
  const looksNumericIp =
    /^(?:0x[0-9a-f]+|\d+)$/i.test(lastLabel) ||
    labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl));
  if (looksNumericIp) {
    // Reject non-canonical (shorthand/integer/hex/octal) IPv4 literals outright, and check canonical octets
    const isStandardDottedQuad =
      labels.length === 4 && labels.every((lbl) => /^(?:0|[1-9]\d{0,2})$/.test(lbl));
    const octets = parseCanonicalIpv4Octets(host);
    if (!octets || !isStandardDottedQuad) return true;
    return isPrivateOrReservedIpv4Octets(octets);
  }

  // Public DNS hostnames must be multi-label with valid DNS labels and non-numeric TLD (fail-closed)
  if (
    labels.length < 2 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host) ||
    !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(lastLabel)
  ) {
    return true;
  }

  return false;
}

function validateSafeImageUrl(rawUrl) {
  if (rawUrl === null || rawUrl === undefined) return { ok: true, value: null };
  if (typeof rawUrl !== "string") return { ok: false, message: "image_url must be a string" };
  const cleaned = sanitizeSec08Text(rawUrl, { maxLength: 1024 });
  if (!cleaned) return { ok: true, value: null };
  if (hasDangerousText(cleaned) || cleaned.includes("\\")) {
    return { ok: false, message: "image_url contains disallowed markup or script content" };
  }
  if (INTERNAL_AD_IMAGE_URL_RE.test(cleaned)) {
    return { ok: true, value: cleaned };
  }
  if (!/^https:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/i.test(cleaned)) {
    return { ok: false, message: "image_url must use https:// or an internal /api/advertisements/image/ path" };
  }
  const afterProto = cleaned.slice(8);
  const slashIdx = afterProto.search(/[/?#]/);
  const authority = slashIdx === -1 ? afterProto : afterProto.slice(0, slashIdx);
  const host = extractCanonicalAuthorityHost(authority);
  if (!host) {
    return { ok: false, message: "image_url authority is invalid" };
  }
  if (isPrivateOrLocalHostname(host)) {
    return { ok: false, message: "image_url host is not allowed" };
  }
  return { ok: true, value: cleaned };
}

function validateMetadataNode(node, depth) {
  if (depth > MAX_METADATA_DEPTH) {
    return { ok: false, message: `metadata exceeds maximum nesting depth (${MAX_METADATA_DEPTH})` };
  }
  if (node === null || typeof node === "number" || typeof node === "boolean") {
    return { ok: true };
  }
  if (typeof node === "string") {
    if (METADATA_CONTROL_CHAR_RE.test(node) || hasDangerousText(node)) {
      return { ok: false, message: "metadata contains disallowed markup or control characters" };
    }
    return { ok: true };
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const check = validateMetadataNode(node[i], depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (
        METADATA_FORBIDDEN_KEYS.has(k) ||
        METADATA_CONTROL_CHAR_RE.test(k) ||
        hasDangerousText(k)
      ) {
        return { ok: false, message: "metadata contains disallowed key" };
      }
      const check = validateMetadataNode(v, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  return { ok: false, message: "metadata contains unsupported value type" };
}

function validateMetadataObject(rawMeta) {
  if (rawMeta === undefined || rawMeta === null) return { ok: true, value: {} };
  if (typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
    return { ok: false, message: "metadata must be a plain JSON object" };
  }
  let serialized = "{}";
  try {
    serialized = JSON.stringify(rawMeta);
  } catch {
    return { ok: false, message: "metadata must be JSON serializable" };
  }
  if (serialized.length > 16384) {
    return { ok: false, message: "metadata exceeds 16KB limit" };
  }
  const cloned = JSON.parse(serialized);
  const contentCheck = validateMetadataNode(cloned, 0);
  if (!contentCheck.ok) {
    return contentCheck;
  }
  return { ok: true, value: cloned };
}

function validateDecodedCampaignId(rawId) {
  let decoded = String(rawId ?? "");
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return null;
  }
  const clean = sanitizeSec08Text(decoded, { maxLength: 64 });
  if (!CAMPAIGN_ID_RE.test(clean)) return null;
  return clean;
}

function isRowUserTombstoned(row, nowSec) {
  if (row?.deleted_telegram_id) return true;
  if (!row?.del_claim_title) return false;
  const parsed = safeParseJsonObject(row.del_claim_sections, {});
  const claimState = String(parsed.state || "").toUpperCase();
  const leaseUntil = Number(parsed.lease_until || 0);
  const locked =
    String(row.del_claim_title || "").toUpperCase() === "LOCKED" ||
    ["PENDING", "BURNED", "ARCHIVED"].includes(claimState);
  return locked && (!leaseUntil || leaseUntil > nowSec);
}

function mapWheelConfigRow(r) {
  if (!r) return { ...DEFAULT_WHEEL_CONFIG };
  return {
    is_enabled: normalizeSqlBool(r.is_enabled, true),
    daily_spin_enabled: normalizeSqlBool(r.daily_spin_enabled, true),
    referral_spin_enabled: normalizeSqlBool(r.referral_spin_enabled, false),
    mission_spin_enabled: normalizeSqlBool(r.mission_spin_enabled, false),
    premium_spin_enabled: normalizeSqlBool(r.premium_spin_enabled, true),
    campaign_spin_enabled: normalizeSqlBool(r.campaign_spin_enabled, true),
    maintenance_mode: normalizeSqlBool(r.maintenance_mode, false),
    segment_count: Number(r.segment_count ?? DEFAULT_WHEEL_CONFIG.segment_count),
    version: String(r.version || DEFAULT_WHEEL_CONFIG.version),
    theme: String(r.theme || DEFAULT_WHEEL_CONFIG.theme),
    max_spins_per_user: Number(r.max_spins_per_user ?? DEFAULT_WHEEL_CONFIG.max_spins_per_user),
    cooldown_seconds: Number(r.cooldown_seconds ?? DEFAULT_WHEEL_CONFIG.cooldown_seconds),
    max_reward_per_day: Number(r.max_reward_per_day ?? DEFAULT_WHEEL_CONFIG.max_reward_per_day),
  };
}

function mapWheelRewardRow(r) {
  return {
    id: Number(r.id),
    reward_type: String(r.reward_type),
    reward_amount: Number(r.reward_amount || 0),
    reward_label: r.reward_label ?? null,
    weight: Number(r.weight || 1),
    is_active: normalizeSqlBool(r.is_active, true),
    campaign_id: r.campaign_id ?? null,
    metadata: safeParseJsonObject(r.metadata, {}),
  };
}

function mapLibraryItemRow(r) {
  return {
    id: Number(r.id),
    name: String(r.name),
    reward_type: String(r.reward_type || "token"),
    amount: Number(r.amount || 0),
    icon: r.icon ?? null,
    image_url: r.image_url ?? null,
    description: r.description ?? null,
    category: r.category ?? "general",
    is_active: normalizeSqlBool(r.is_active, true),
    metadata: safeParseJsonObject(r.metadata, {}),
    created_at: formatEpochIso(r.created_at),
  };
}

function mapReferralTierRow(r) {
  return {
    id: Number(r.id),
    invite_count: Number(r.invite_count),
    reward_library_id:
      r.reward_library_id !== null && r.reward_library_id !== undefined
        ? Number(r.reward_library_id)
        : null,
    token_amount: Number(r.token_amount || 0),
    bonus_spins: Number(r.bonus_spins || 0),
    campaign_id: r.campaign_id ?? null,
    is_enabled: normalizeSqlBool(r.is_enabled, true),
    sort_order: Number(r.sort_order || 0),
    metadata: safeParseJsonObject(r.metadata, {}),
    created_at: formatEpochIso(r.created_at),
  };
}

function mapMissionRewardRow(r) {
  return {
    id: Number(r.id),
    mission_id: String(r.mission_id),
    mission_name: String(r.mission_name),
    reward_library_id:
      r.reward_library_id !== null && r.reward_library_id !== undefined
        ? Number(r.reward_library_id)
        : null,
    token_amount: Number(r.token_amount || 0),
    bonus_spins: Number(r.bonus_spins || 0),
    campaign_id: r.campaign_id ?? null,
    is_enabled: normalizeSqlBool(r.is_enabled, true),
    sort_order: Number(r.sort_order || 0),
    metadata: safeParseJsonObject(r.metadata, {}),
    created_at: formatEpochIso(r.created_at),
  };
}

function mapCampaignRow(r) {
  return {
    id: String(r.id),
    name: String(r.name),
    description: r.description ?? null,
    start_date: formatEpochIso(r.start_date),
    end_date: formatEpochIso(r.end_date),
    status: String(r.status || "active"),
    priority: Number(r.priority || 0),
    applies_to_wheel: normalizeSqlBool(r.applies_to_wheel, false),
    applies_to_referral: normalizeSqlBool(r.applies_to_referral, false),
    applies_to_mission: normalizeSqlBool(r.applies_to_mission, false),
    metadata: safeParseJsonObject(r.metadata, {}),
    created_at: formatEpochIso(r.created_at),
  };
}

function mapEmergencyControlsRow(r) {
  if (!r) return { ...DEFAULT_EMERGENCY_CONTROLS };
  return {
    disable_wheel: normalizeSqlBool(r.disable_wheel, false),
    disable_referral_rewards: normalizeSqlBool(r.disable_referral_rewards, false),
    disable_mission_rewards: normalizeSqlBool(r.disable_mission_rewards, false),
    disable_campaigns: normalizeSqlBool(r.disable_campaigns, false),
    disable_reward_engine: normalizeSqlBool(r.disable_reward_engine, false),
  };
}

export function createAdminRewardCenterHandlers({
  prefix = "",
  nowMs = null,
} = {}) {
  const p = prefix || "";

  function resolveNowMs(ctx) {
    const raw = ctx?.nowMs ?? (typeof nowMs === "function" ? nowMs() : nowMs) ?? Date.now();
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : Date.now();
  }

  function enforceRewardCenterPermission(ctx) {
    if (!ctx?.isAdmin || !ctx?.user?.id) {
      return ctx.json(
        { status: "error", code: "FORBIDDEN_ADMIN_ONLY", message: "Administrator access required" },
        403
      );
    }
    if (ctx.isSuperAdmin === true && ctx.adminRole === "super_admin") {
      return null;
    }
    const allowed =
      typeof ctx.hasPermission === "function"
        ? ctx.hasPermission("manage_rewards")
        : hasAdminPermission(
            {
              isAdmin: ctx.isAdmin,
              isSuperAdmin: Boolean(ctx.isSuperAdmin),
              role: ctx.adminRole || "",
              permissions: Array.isArray(ctx.adminPermissions) ? ctx.adminPermissions : [],
            },
            "manage_rewards"
          );
    if (!allowed) {
      return ctx.json(
        {
          status: "error",
          code: "FORBIDDEN_ADMIN_ONLY",
          message: "Administrator permission 'manage_rewards' required",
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

  async function recordAuditLog(db, ctx, { action, targetType, targetId, details, nowSec }) {
    const safeAdminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";
    const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "reward_center_action";
    const safeTargetType = sanitizeSec08Text(targetType, { maxLength: 64 }) || "reward_center";
    const safeTargetId = sanitizeSec08Text(targetId, { maxLength: 64 });
    await db.run(
      `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
       VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
      {
        ":admin_id": safeAdminId,
        ":action": safeAction,
        ":target_type": safeTargetType,
        ":target_id": safeTargetId,
        ":details": JSON.stringify(details || {}),
        ":ip": extractClientIp(ctx?.headers),
        ":created_at": nowSec,
      }
    );
  }

  async function ensureWheelConfigRow(db, nowSec) {
    await db.run(
      `INSERT OR IGNORE INTO ${p}wheel_config
         (id, is_enabled, daily_spin_enabled, referral_spin_enabled, mission_spin_enabled,
          premium_spin_enabled, campaign_spin_enabled, maintenance_mode, segment_count,
          version, theme, max_spins_per_user, cooldown_seconds, max_reward_per_day, updated_at)
       VALUES (1, 1, 1, 0, 0, 1, 1, 0, 8, '1.0.0', 'default', 3, 0, 1000, :nowSec)`,
      { ":nowSec": nowSec }
    );
    return await db.get(`SELECT * FROM ${p}wheel_config WHERE id = 1 LIMIT 1`);
  }

  async function ensureEmergencyRow(db, nowSec) {
    await db.run(
      `INSERT OR IGNORE INTO ${p}reward_emergency_controls
         (id, disable_wheel, disable_referral_rewards, disable_mission_rewards,
          disable_campaigns, disable_reward_engine, updated_at)
       VALUES (1, 0, 0, 0, 0, 0, :nowSec)`,
      { ":nowSec": nowSec }
    );
    return await db.get(`SELECT * FROM ${p}reward_emergency_controls WHERE id = 1 LIMIT 1`);
  }

  async function assertRewardLibraryExistsIfProvided(db, rawLibraryId) {
    if (rawLibraryId === undefined) return { ok: true, provided: false, value: undefined };
    if (rawLibraryId === null || rawLibraryId === "") return { ok: true, provided: true, value: null };
    const libId = parsePositiveIntegerId(rawLibraryId);
    if (!libId) {
      return { ok: false, message: "reward_library_id must be a positive integer or null" };
    }
    const row = await db.get(
      `SELECT id FROM ${p}reward_library WHERE id = :id LIMIT 1`,
      { ":id": libId }
    );
    if (!row) {
      return { ok: false, message: "Referenced reward_library_id does not exist" };
    }
    return { ok: true, provided: true, value: libId };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. OVERVIEW & ANALYTICS
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleOverview(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/overview");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const currentMs = resolveNowMs(ctx);
    const nowSec = Math.floor(currentMs / 1000);
    const tehranToday = getTehranDateString(currentMs);
    const dayStartSec = getTehranDateStartEpochSec(tehranToday);
    const dayEndSec = dayStartSec + 86400;

    const [
      wheelCfgRow,
      todayStatsRow,
      activeCampaignsRow,
      activeWheelRewardsRow,
      activeTiersRow,
      activeMissionsRow,
      pendingRewardsRow,
      mostWonRow,
      highestRewardRow,
    ] = await Promise.all([
      ensureWheelConfigRow(ctx.db, nowSec),
      ctx.db.get(
        `SELECT COUNT(*) AS spins_today, COALESCE(SUM(reward_amount), 0) AS ab_today
         FROM ${p}wheel_history
         WHERE created_at >= :dayStart AND created_at < :dayEnd`,
        { ":dayStart": dayStartSec, ":dayEnd": dayEndSec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}campaigns
         WHERE status = 'active' AND (end_date IS NULL OR end_date > :nowSec)`,
        { ":nowSec": nowSec }
      ),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}wheel_rewards WHERE is_active = 1`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}referral_reward_tiers WHERE is_enabled = 1`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}mission_rewards WHERE is_enabled = 1`),
      ctx.db
        .get(`SELECT COUNT(*) AS cnt FROM ${p}rewards WHERE status = 'pending'`)
        .catch(() => ({ cnt: 0 })),
      ctx.db.get(
        `SELECT reward_label, reward_amount, COUNT(*) AS win_count
         FROM ${p}wheel_history
         WHERE reward_amount > 0
         GROUP BY reward_label, reward_amount
         ORDER BY win_count DESC, reward_amount DESC
         LIMIT 1`
      ),
      ctx.db.get(`SELECT COALESCE(MAX(reward_amount), 0) AS highest FROM ${p}wheel_history`),
    ]);

    const wheelCfg = mapWheelConfigRow(wheelCfgRow);
    const wheelStatus =
      wheelCfg.is_enabled && !wheelCfg.maintenance_mode
        ? "active"
        : wheelCfg.maintenance_mode
          ? "maintenance"
          : "disabled";
    const todaySpins = Number(todayStatsRow?.spins_today || 0);
    const totalDistributed = Number(todayStatsRow?.ab_today || 0);

    return ctx.json({
      status: "success",
      overview: {
        wheel_status: wheelStatus,
        total_spins_today: todaySpins,
        rewards_given_today: todaySpins,
        total_ab_distributed: totalDistributed,
        active_campaigns: Number(activeCampaignsRow?.cnt || 0),
        active_wheel_rewards: Number(activeWheelRewardsRow?.cnt || 0),
        active_referral_tiers: Number(activeTiersRow?.cnt || 0),
        active_missions: Number(activeMissionsRow?.cnt || 0),
        pending_rewards: Number(pendingRewardsRow?.cnt || 0),
        most_won_reward: mostWonRow
          ? {
              label: mostWonRow.reward_label ?? null,
              amount: Number(mostWonRow.reward_amount || 0),
              count: Number(mostWonRow.win_count || 0),
            }
          : null,
        highest_reward: Number(highestRewardRow?.highest || 0),
        wheel_version: wheelCfg.version || "1.0.0",
      },
    });
  }

  async function handleAnalytics(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/analytics");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rawRange = sanitizeSec08Text(ctx.query?.get("range") || "7d", { maxLength: 16 }).toLowerCase();
    const rangeDays = rawRange === "30d" ? 30 : rawRange === "90d" ? 90 : 7;

    const currentMs = resolveNowMs(ctx);
    const nowSec = Math.floor(currentMs / 1000);
    const tehranToday = getTehranDateString(currentMs);
    const dayStartSec = getTehranDateStartEpochSec(tehranToday);
    const dayEndSec = dayStartSec + 86400;
    const weekStartSec = getTehranDateStartEpochSec(getTehranWeekStartDateString(tehranToday));
    const monthStartSec = getTehranDateStartEpochSec(getTehranMonthStartDateString(tehranToday));
    const rangeStartSec = nowSec - rangeDays * 86400;

    const [
      todayRow,
      weekRow,
      monthRow,
      rangeSummaryRow,
      avgRow,
      mostWonRows,
      distRows,
      topWinnerRows,
      trendRawRows,
    ] = await Promise.all([
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}wheel_history
         WHERE created_at >= :dayStart AND created_at < :dayEnd`,
        { ":dayStart": dayStartSec, ":dayEnd": dayEndSec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}wheel_history
         WHERE created_at >= :weekStart`,
        { ":weekStart": weekStartSec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}wheel_history
         WHERE created_at >= :monthStart`,
        { ":monthStart": monthStartSec }
      ),
      ctx.db.get(
        `SELECT
           COUNT(*) AS total_spins,
           COALESCE(SUM(reward_amount), 0) AS total_tokens,
           COALESCE(MAX(reward_amount), 0) AS highest
         FROM ${p}wheel_history
         WHERE created_at >= :rangeStart`,
        { ":rangeStart": rangeStartSec }
      ),
      ctx.db.get(
        `SELECT COALESCE(AVG(reward_amount), 0) AS avg_amt
         FROM ${p}wheel_history
         WHERE created_at >= :rangeStart AND reward_amount > 0`,
        { ":rangeStart": rangeStartSec }
      ),
      ctx.db.all(
        `SELECT reward_label, COUNT(*) AS cnt
         FROM ${p}wheel_history
         WHERE created_at >= :rangeStart
         GROUP BY reward_label
         ORDER BY cnt DESC
         LIMIT 5`,
        { ":rangeStart": rangeStartSec }
      ),
      ctx.db.all(
        `SELECT reward_type, reward_label, COUNT(*) AS cnt, COALESCE(SUM(reward_amount), 0) AS total
         FROM ${p}wheel_history
         WHERE created_at >= :rangeStart
         GROUP BY reward_type, reward_label
         ORDER BY cnt DESC`,
        { ":rangeStart": rangeStartSec }
      ),
      ctx.db.all(
        `SELECT h.user_id,
                COUNT(*) AS spins,
                COALESCE(SUM(h.reward_amount), 0) AS total_won,
                u.username,
                u.first_name,
                du.telegram_id AS deleted_telegram_id,
                ac.title AS del_claim_title,
                ac.sections AS del_claim_sections
         FROM ${p}wheel_history h
         LEFT JOIN ${p}users u ON u.telegram_id = h.user_id
         LEFT JOIN ${p}deleted_users du ON du.telegram_id = h.user_id
         LEFT JOIN ${p}app_content ac ON ac.id = ('claim:acct_del:' || h.user_id)
         WHERE h.created_at >= :rangeStart
         GROUP BY h.user_id
         ORDER BY total_won DESC, spins DESC
         LIMIT 10`,
        { ":rangeStart": rangeStartSec }
      ),
      ctx.db.all(
        `SELECT created_at, reward_amount
         FROM ${p}wheel_history
         WHERE created_at >= :rangeStart
         ORDER BY created_at ASC`,
        { ":rangeStart": rangeStartSec }
      ),
    ]);

    // Bucket daily spin trend cleanly in Asia/Tehran local dates
    const trendByDate = new Map();
    for (const r of trendRawRows || []) {
      const sec = parseEpochSeconds(r.created_at);
      if (sec === null) continue;
      const dateKey = getTehranDateString(sec * 1000);
      const prev = trendByDate.get(dateKey) || { date: dateKey, spins: 0, tokens: 0 };
      prev.spins += 1;
      prev.tokens += Number(r.reward_amount || 0);
      trendByDate.set(dateKey, prev);
    }
    const spinTrend = Array.from(trendByDate.values()).sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : 0
    );

    const topWinners = (topWinnerRows || []).map((row) => {
      const tombstoned = isRowUserTombstoned(row, nowSec);
      const uid = String(row.user_id);
      const username = tombstoned ? null : row.username ?? null;
      const firstName = tombstoned ? null : row.first_name ?? null;
      return {
        user_id: uid,
        username,
        first_name: firstName,
        display_name: tombstoned ? "[deleted]" : firstName || username || uid,
        is_deleted: tombstoned,
        spins: Number(row.spins || 0),
        total_won: Number(row.total_won || 0),
      };
    });

    return ctx.json({
      status: "success",
      analytics: {
        today_spins: Number(todayRow?.cnt || 0),
        weekly_spins: Number(weekRow?.cnt || 0),
        monthly_spins: Number(monthRow?.cnt || 0),
        average_reward: Math.round(Number(avgRow?.avg_amt || 0) * 100) / 100,
        most_won: (mostWonRows || []).map((row) => ({
          label: row.reward_label ?? null,
          count: Number(row.cnt || 0),
        })),
        highest_reward: Number(rangeSummaryRow?.highest || 0),
        reward_distribution: (distRows || []).map((row) => ({
          type: String(row.reward_type),
          label: row.reward_label ?? null,
          count: Number(row.cnt || 0),
          total: Number(row.total || 0),
        })),
        total_tokens: Number(rangeSummaryRow?.total_tokens || 0),
        total_spins: Number(rangeSummaryRow?.total_spins || 0),
        top_winners: topWinners,
        spin_trend: spinTrend,
      },
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. WHEEL CONFIG
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleGetWheelConfig(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/wheel/config");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const row = await ensureWheelConfigRow(ctx.db, nowSec);
    return ctx.json({ status: "success", config: mapWheelConfigRow(row) });
  }

  async function handleUpdateWheelConfig(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/wheel/config");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const boolFields = [
      "is_enabled",
      "daily_spin_enabled",
      "referral_spin_enabled",
      "mission_spin_enabled",
      "premium_spin_enabled",
      "campaign_spin_enabled",
      "maintenance_mode",
    ];
    const validated = {};

    for (const f of boolFields) {
      if (Object.prototype.hasOwnProperty.call(body, f) && body[f] !== undefined) {
        const parsed = parseBooleanFlag(body[f]);
        if (parsed === null) {
          return validationError(ctx, `Invalid boolean value for ${f}`);
        }
        validated[f] = parsed;
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "segment_count") && body.segment_count !== undefined) {
      const seg = parseBoundedInt(body.segment_count, 4, 24);
      if (seg === null) {
        return validationError(ctx, "segment_count must be an integer between 4 and 24");
      }
      validated.segment_count = seg;
    }

    if (Object.prototype.hasOwnProperty.call(body, "max_spins_per_user") && body.max_spins_per_user !== undefined) {
      const msp = parseBoundedInt(body.max_spins_per_user, 1, 100);
      if (msp === null) {
        return validationError(ctx, "max_spins_per_user must be an integer between 1 and 100");
      }
      validated.max_spins_per_user = msp;
    }

    if (Object.prototype.hasOwnProperty.call(body, "cooldown_seconds") && body.cooldown_seconds !== undefined) {
      const cd = parseBoundedInt(body.cooldown_seconds, 0, 2592000);
      if (cd === null) {
        return validationError(ctx, "cooldown_seconds must be an integer between 0 and 2592000");
      }
      validated.cooldown_seconds = cd;
    }

    if (Object.prototype.hasOwnProperty.call(body, "max_reward_per_day") && body.max_reward_per_day !== undefined) {
      const mr = parseBoundedInt(body.max_reward_per_day, 0, 1000000);
      if (mr === null) {
        return validationError(ctx, "max_reward_per_day must be an integer between 0 and 1000000");
      }
      validated.max_reward_per_day = mr;
    }

    if (Object.prototype.hasOwnProperty.call(body, "version") && body.version !== undefined) {
      const ver = sanitizeSec08Text(body.version, { maxLength: 32 });
      if (!ver || hasDangerousText(ver)) {
        return validationError(ctx, "version must be a non-empty valid string (max 32 chars)");
      }
      validated.version = ver;
    }

    if (Object.prototype.hasOwnProperty.call(body, "theme") && body.theme !== undefined) {
      const theme = sanitizeSec08Text(body.theme, { maxLength: 32 });
      if (!theme || hasDangerousText(theme)) {
        return validationError(ctx, "theme must be a non-empty valid string (max 32 chars)");
      }
      validated.theme = theme;
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one valid wheel config field is required");
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const beforeRow = await ensureWheelConfigRow(ctx.db, nowSec);
    const beforeMapped = mapWheelConfigRow(beforeRow);

    const setClauses = [];
    const bindParams = { ":nowSec": nowSec };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      bindParams[`:${k}`] = typeof v === "boolean" ? (v ? 1 : 0) : v;
    }
    setClauses.push("updated_at = :nowSec");

    await ctx.db.run(
      `UPDATE ${p}wheel_config SET ${setClauses.join(", ")} WHERE id = 1`,
      bindParams
    );

    const afterRow = await ctx.db.get(`SELECT * FROM ${p}wheel_config WHERE id = 1 LIMIT 1`);
    const config = mapWheelConfigRow(afterRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_wheel_config",
      targetType: "wheel_config",
      targetId: "1",
      details: { before: beforeMapped, after: config, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", config });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. WHEEL REWARDS CRUD
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleListWheelRewards(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/wheel/rewards");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rawCampaignId = sanitizeSec08Text(ctx.query?.get("campaign_id") || "", { maxLength: 64 });
    const activeOnly = ctx.query?.get("active") === "true";
    const conditions = [];
    const params = {};

    if (rawCampaignId) {
      conditions.push("campaign_id = :campaign_id");
      params[":campaign_id"] = rawCampaignId;
    }
    if (activeOnly) {
      conditions.push("is_active = 1");
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await ctx.db.all(
      `SELECT * FROM ${p}wheel_rewards ${where} ORDER BY weight DESC, id ASC`,
      params
    );
    const rewards = (rows || []).map(mapWheelRewardRow);
    return ctx.json({ status: "success", rewards, total: rewards.length });
  }

  async function handleCreateWheelReward(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-center/wheel/rewards");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const rewardType = sanitizeSec08Text(body.reward_type ?? "token", { maxLength: 32 }).toLowerCase();
    if (!ALLOWED_WHEEL_REWARD_TYPE_SET.has(rewardType)) {
      return validationError(ctx, `reward_type must be one of: ${ALLOWED_WHEEL_REWARD_TYPES.join(", ")}`);
    }

    const rewardAmount =
      body.reward_amount !== undefined ? parseBoundedInt(body.reward_amount, 0, 1000000) : 0;
    if (rewardAmount === null) {
      return validationError(ctx, "reward_amount must be an integer between 0 and 1000000");
    }

    const weight = body.weight !== undefined ? parseBoundedInt(body.weight, 1, 100000) : 1;
    if (weight === null) {
      return validationError(ctx, "weight must be an integer between 1 and 100000");
    }

    let rewardLabel = null;
    if (body.reward_label !== undefined && body.reward_label !== null) {
      const cleanedLabel = sanitizeSec08Text(body.reward_label, { maxLength: 128 });
      if (hasDangerousText(cleanedLabel)) {
        return validationError(ctx, "reward_label contains disallowed content");
      }
      rewardLabel = cleanedLabel || null;
    }

    const isActive =
      body.is_active !== undefined ? parseBooleanFlag(body.is_active) : true;
    if (isActive === null) {
      return validationError(ctx, "is_active must be a boolean");
    }

    let campaignId = null;
    if (body.campaign_id !== undefined && body.campaign_id !== null && String(body.campaign_id).trim() !== "") {
      const cid = sanitizeSec08Text(body.campaign_id, { maxLength: 64 });
      if (!CAMPAIGN_ID_RE.test(cid)) {
        return validationError(ctx, "campaign_id must match ^[A-Za-z0-9_-]{1,64}$");
      }
      campaignId = cid;
    }

    const metaCheck = validateMetadataObject(body.metadata);
    if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const ins = await ctx.db.run(
      `INSERT INTO ${p}wheel_rewards
         (reward_type, reward_amount, reward_label, weight, is_active, campaign_id, metadata, created_at)
       VALUES (:reward_type, :reward_amount, :reward_label, :weight, :is_active, :campaign_id, :metadata, :nowSec)`,
      {
        ":reward_type": rewardType,
        ":reward_amount": rewardAmount,
        ":reward_label": rewardLabel,
        ":weight": weight,
        ":is_active": isActive ? 1 : 0,
        ":campaign_id": campaignId,
        ":metadata": JSON.stringify(metaCheck.value),
        ":nowSec": nowSec,
      }
    );

    const newId = Number(ins?.lastInsertRowid || 0);
    const createdRow = newId
      ? await ctx.db.get(`SELECT * FROM ${p}wheel_rewards WHERE id = :id LIMIT 1`, { ":id": newId })
      : await ctx.db.get(`SELECT * FROM ${p}wheel_rewards ORDER BY id DESC LIMIT 1`);
    const reward = createdRow ? mapWheelRewardRow(createdRow) : null;

    await recordAuditLog(ctx.db, ctx, {
      action: "create_wheel_reward",
      targetType: "wheel_reward",
      targetId: String(reward?.id || newId),
      details: { reward },
      nowSec,
    });

    return ctx.json({ status: "success", reward });
  }

  async function handleUpdateWheelReward(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/wheel/rewards/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rewardId = parsePositiveIntegerId(rawId);
    if (!rewardId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric wheel reward ID is required" },
        400
      );
    }

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const validated = {};
    if (Object.prototype.hasOwnProperty.call(body, "reward_type") && body.reward_type !== undefined) {
      const rt = sanitizeSec08Text(body.reward_type, { maxLength: 32 }).toLowerCase();
      if (!ALLOWED_WHEEL_REWARD_TYPE_SET.has(rt)) {
        return validationError(ctx, `reward_type must be one of: ${ALLOWED_WHEEL_REWARD_TYPES.join(", ")}`);
      }
      validated.reward_type = rt;
    }
    if (Object.prototype.hasOwnProperty.call(body, "reward_amount") && body.reward_amount !== undefined) {
      const amt = parseBoundedInt(body.reward_amount, 0, 1000000);
      if (amt === null) return validationError(ctx, "reward_amount must be an integer between 0 and 1000000");
      validated.reward_amount = amt;
    }
    if (Object.prototype.hasOwnProperty.call(body, "reward_label") && body.reward_label !== undefined) {
      if (body.reward_label === null) {
        validated.reward_label = null;
      } else {
        const lbl = sanitizeSec08Text(body.reward_label, { maxLength: 128 });
        if (hasDangerousText(lbl)) return validationError(ctx, "reward_label contains disallowed content");
        validated.reward_label = lbl || null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "weight") && body.weight !== undefined) {
      const w = parseBoundedInt(body.weight, 1, 100000);
      if (w === null) return validationError(ctx, "weight must be an integer between 1 and 100000");
      validated.weight = w;
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_active") && body.is_active !== undefined) {
      const active = parseBooleanFlag(body.is_active);
      if (active === null) return validationError(ctx, "is_active must be a boolean");
      validated.is_active = active;
    }
    if (Object.prototype.hasOwnProperty.call(body, "campaign_id") && body.campaign_id !== undefined) {
      if (body.campaign_id === null || String(body.campaign_id).trim() === "") {
        validated.campaign_id = null;
      } else {
        const cid = sanitizeSec08Text(body.campaign_id, { maxLength: 64 });
        if (!CAMPAIGN_ID_RE.test(cid)) return validationError(ctx, "campaign_id is invalid");
        validated.campaign_id = cid;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "metadata") && body.metadata !== undefined) {
      const metaCheck = validateMetadataObject(body.metadata);
      if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");
      validated.metadata = metaCheck.value;
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one valid updatable field is required");
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}wheel_rewards WHERE id = :id LIMIT 1`,
      { ":id": rewardId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Reward not found" }, 404);
    }

    const setClauses = [];
    const bindParams = { ":id": rewardId };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      if (k === "is_active") bindParams[`:${k}`] = v ? 1 : 0;
      else if (k === "metadata") bindParams[`:${k}`] = JSON.stringify(v);
      else bindParams[`:${k}`] = v;
    }

    await ctx.db.run(
      `UPDATE ${p}wheel_rewards SET ${setClauses.join(", ")} WHERE id = :id`,
      bindParams
    );

    const updatedRow = await ctx.db.get(
      `SELECT * FROM ${p}wheel_rewards WHERE id = :id LIMIT 1`,
      { ":id": rewardId }
    );
    const reward = mapWheelRewardRow(updatedRow);
    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_wheel_reward",
      targetType: "wheel_reward",
      targetId: String(rewardId),
      details: { before: mapWheelRewardRow(existing), after: reward, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", reward });
  }

  async function handleDeleteWheelReward(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/reward-center/wheel/rewards/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rewardId = parsePositiveIntegerId(rawId);
    if (!rewardId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric wheel reward ID is required" },
        400
      );
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}wheel_rewards WHERE id = :id LIMIT 1`,
      { ":id": rewardId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Reward not found" }, 404);
    }

    await ctx.db.run(`DELETE FROM ${p}wheel_rewards WHERE id = :id`, { ":id": rewardId });

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await recordAuditLog(ctx.db, ctx, {
      action: "delete_wheel_reward",
      targetType: "wheel_reward",
      targetId: String(rewardId),
      details: { deleted: mapWheelRewardRow(existing) },
      nowSec,
    });

    return ctx.json({ status: "success" });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. REWARD LIBRARY CRUD
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleListLibrary(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/library");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rawCategory = sanitizeSec08Text(ctx.query?.get("category") || "", { maxLength: 32 });
    const activeOnly = ctx.query?.get("active") === "true";
    const conditions = [];
    const params = {};

    if (rawCategory) {
      conditions.push("category = :category");
      params[":category"] = rawCategory;
    }
    if (activeOnly) {
      conditions.push("is_active = 1");
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await ctx.db.all(
      `SELECT * FROM ${p}reward_library ${where} ORDER BY category ASC, amount ASC, name ASC`,
      params
    );
    const library = (rows || []).map(mapLibraryItemRow);
    return ctx.json({ status: "success", library, total: library.length });
  }

  async function handleCreateLibraryItem(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-center/library");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const name = sanitizeSec08Text(body.name, { maxLength: 128 });
    if (!name || hasDangerousText(name)) {
      return validationError(ctx, "name is required (1..128 chars, valid text)");
    }

    const rewardType = sanitizeSec08Text(body.reward_type ?? "token", { maxLength: 32 }).toLowerCase();
    if (!ALLOWED_LIBRARY_REWARD_TYPE_SET.has(rewardType)) {
      return validationError(ctx, `reward_type must be one of: ${ALLOWED_LIBRARY_REWARD_TYPES.join(", ")}`);
    }

    const amount = body.amount !== undefined ? parseBoundedInt(body.amount, 0, 1000000) : 0;
    if (amount === null) {
      return validationError(ctx, "amount must be an integer between 0 and 1000000");
    }

    let icon = null;
    if (body.icon !== undefined && body.icon !== null) {
      const cleanedIcon = sanitizeSec08Text(body.icon, { maxLength: 64 });
      if (hasDangerousText(cleanedIcon)) return validationError(ctx, "icon contains disallowed content");
      icon = cleanedIcon || null;
    }

    const imgCheck = validateSafeImageUrl(body.image_url);
    if (!imgCheck.ok) return validationError(ctx, imgCheck.message);

    let description = null;
    if (body.description !== undefined && body.description !== null) {
      const cleanedDesc = sanitizeSec08Text(body.description, { allowNewlines: true, maxLength: 1000 });
      if (hasDangerousText(cleanedDesc)) return validationError(ctx, "description contains disallowed content");
      description = cleanedDesc || null;
    }

    const category =
      body.category !== undefined && body.category !== null && String(body.category).trim() !== ""
        ? sanitizeSec08Text(body.category, { maxLength: 32 })
        : "general";
    if (!category || hasDangerousText(category)) {
      return validationError(ctx, "category must be a valid string (max 32 chars)");
    }

    const isActive = body.is_active !== undefined ? parseBooleanFlag(body.is_active) : true;
    if (isActive === null) return validationError(ctx, "is_active must be a boolean");

    const metaCheck = validateMetadataObject(body.metadata);
    if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const ins = await ctx.db.run(
      `INSERT INTO ${p}reward_library
         (name, reward_type, amount, icon, image_url, description, category, is_active, metadata, created_at, updated_at)
       VALUES
         (:name, :reward_type, :amount, :icon, :image_url, :description, :category, :is_active, :metadata, :nowSec, :nowSec)`,
      {
        ":name": name,
        ":reward_type": rewardType,
        ":amount": amount,
        ":icon": icon,
        ":image_url": imgCheck.value,
        ":description": description,
        ":category": category,
        ":is_active": isActive ? 1 : 0,
        ":metadata": JSON.stringify(metaCheck.value),
        ":nowSec": nowSec,
      }
    );

    const newId = Number(ins?.lastInsertRowid || 0);
    const createdRow = newId
      ? await ctx.db.get(`SELECT * FROM ${p}reward_library WHERE id = :id LIMIT 1`, { ":id": newId })
      : await ctx.db.get(`SELECT * FROM ${p}reward_library ORDER BY id DESC LIMIT 1`);
    const item = createdRow ? mapLibraryItemRow(createdRow) : null;

    await recordAuditLog(ctx.db, ctx, {
      action: "create_library_item",
      targetType: "reward_library",
      targetId: String(item?.id || newId),
      details: { item },
      nowSec,
    });

    return ctx.json({ status: "success", item });
  }

  async function handleUpdateLibraryItem(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/library/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const itemId = parsePositiveIntegerId(rawId);
    if (!itemId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric library item ID is required" },
        400
      );
    }

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const validated = {};
    if (Object.prototype.hasOwnProperty.call(body, "name") && body.name !== undefined) {
      const name = sanitizeSec08Text(body.name, { maxLength: 128 });
      if (!name || hasDangerousText(name)) return validationError(ctx, "name must be non-empty valid text");
      validated.name = name;
    }
    if (Object.prototype.hasOwnProperty.call(body, "reward_type") && body.reward_type !== undefined) {
      const rt = sanitizeSec08Text(body.reward_type, { maxLength: 32 }).toLowerCase();
      if (!ALLOWED_LIBRARY_REWARD_TYPE_SET.has(rt)) {
        return validationError(ctx, `reward_type must be one of: ${ALLOWED_LIBRARY_REWARD_TYPES.join(", ")}`);
      }
      validated.reward_type = rt;
    }
    if (Object.prototype.hasOwnProperty.call(body, "amount") && body.amount !== undefined) {
      const amt = parseBoundedInt(body.amount, 0, 1000000);
      if (amt === null) return validationError(ctx, "amount must be an integer between 0 and 1000000");
      validated.amount = amt;
    }
    if (Object.prototype.hasOwnProperty.call(body, "icon") && body.icon !== undefined) {
      if (body.icon === null) {
        validated.icon = null;
      } else {
        const icon = sanitizeSec08Text(body.icon, { maxLength: 64 });
        if (hasDangerousText(icon)) return validationError(ctx, "icon contains disallowed content");
        validated.icon = icon || null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "image_url") && body.image_url !== undefined) {
      const imgCheck = validateSafeImageUrl(body.image_url);
      if (!imgCheck.ok) return validationError(ctx, imgCheck.message);
      validated.image_url = imgCheck.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, "description") && body.description !== undefined) {
      if (body.description === null) {
        validated.description = null;
      } else {
        const desc = sanitizeSec08Text(body.description, { allowNewlines: true, maxLength: 1000 });
        if (hasDangerousText(desc)) return validationError(ctx, "description contains disallowed content");
        validated.description = desc || null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "category") && body.category !== undefined) {
      const cat = sanitizeSec08Text(body.category, { maxLength: 32 });
      if (!cat || hasDangerousText(cat)) return validationError(ctx, "category must be valid text (max 32 chars)");
      validated.category = cat;
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_active") && body.is_active !== undefined) {
      const active = parseBooleanFlag(body.is_active);
      if (active === null) return validationError(ctx, "is_active must be a boolean");
      validated.is_active = active;
    }
    if (Object.prototype.hasOwnProperty.call(body, "metadata") && body.metadata !== undefined) {
      const metaCheck = validateMetadataObject(body.metadata);
      if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");
      validated.metadata = metaCheck.value;
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one valid updatable field is required");
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}reward_library WHERE id = :id LIMIT 1`,
      { ":id": itemId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Item not found" }, 404);
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const setClauses = [];
    const bindParams = { ":id": itemId, ":nowSec": nowSec };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      if (k === "is_active") bindParams[`:${k}`] = v ? 1 : 0;
      else if (k === "metadata") bindParams[`:${k}`] = JSON.stringify(v);
      else bindParams[`:${k}`] = v;
    }
    setClauses.push("updated_at = :nowSec");

    await ctx.db.run(
      `UPDATE ${p}reward_library SET ${setClauses.join(", ")} WHERE id = :id`,
      bindParams
    );

    const updatedRow = await ctx.db.get(
      `SELECT * FROM ${p}reward_library WHERE id = :id LIMIT 1`,
      { ":id": itemId }
    );
    const item = mapLibraryItemRow(updatedRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_library_item",
      targetType: "reward_library",
      targetId: String(itemId),
      details: { before: mapLibraryItemRow(existing), after: item, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", item });
  }

  async function handleDeleteLibraryItem(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/reward-center/library/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const itemId = parsePositiveIntegerId(rawId);
    if (!itemId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric library item ID is required" },
        400
      );
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}reward_library WHERE id = :id LIMIT 1`,
      { ":id": itemId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Item not found" }, 404);
    }

    const cascadeResult = await cascadeDeleteRewardLibraryItem(ctx.db, itemId, { prefix: p });

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await recordAuditLog(ctx.db, ctx, {
      action: "delete_library_item",
      targetType: "reward_library",
      targetId: String(itemId),
      details: {
        deleted: mapLibraryItemRow(existing),
        cascade: cascadeResult,
      },
      nowSec,
    });

    return ctx.json({ status: "success" });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. REFERRAL REWARD TIERS CRUD
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleListReferralTiers(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/referral-tiers");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rows = await ctx.db.all(
      `SELECT * FROM ${p}referral_reward_tiers ORDER BY invite_count ASC, id ASC`
    );
    const tiers = (rows || []).map(mapReferralTierRow);
    return ctx.json({ status: "success", tiers, total: tiers.length });
  }

  async function handleCreateReferralTier(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-center/referral-tiers");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const inviteCount = parseBoundedInt(body.invite_count, 1, 100000);
    if (inviteCount === null) {
      return validationError(ctx, "invite_count must be an integer between 1 and 100000");
    }

    const hasField = (k) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;

    const libCheck = await assertRewardLibraryExistsIfProvided(ctx.db, body.reward_library_id);
    if (!libCheck.ok) return validationError(ctx, libCheck.message);

    const tokenAmount = hasField("token_amount")
      ? parseBoundedInt(body.token_amount, 0, 1000000)
      : 0;
    if (tokenAmount === null) {
      return validationError(ctx, "token_amount must be an integer between 0 and 1000000");
    }

    const bonusSpins = hasField("bonus_spins")
      ? parseBoundedInt(body.bonus_spins, 0, 1000)
      : 0;
    if (bonusSpins === null) {
      return validationError(ctx, "bonus_spins must be an integer between 0 and 1000");
    }

    let campaignId = null;
    if (hasField("campaign_id") && body.campaign_id !== null && String(body.campaign_id).trim() !== "") {
      const cid = sanitizeSec08Text(body.campaign_id, { maxLength: 64 });
      if (!CAMPAIGN_ID_RE.test(cid)) return validationError(ctx, "campaign_id is invalid");
      campaignId = cid;
    }

    const isEnabled = hasField("is_enabled") ? parseBooleanFlag(body.is_enabled) : true;
    if (isEnabled === null) return validationError(ctx, "is_enabled must be a boolean");

    const sortOrder = hasField("sort_order")
      ? parseBoundedInt(body.sort_order, -10000, 100000)
      : inviteCount;
    if (sortOrder === null) {
      return validationError(ctx, "sort_order must be an integer between -10000 and 100000");
    }

    const metaCheck = hasField("metadata")
      ? validateMetadataObject(body.metadata)
      : { ok: true, value: {} };
    if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");

    // Preserve omitted optional fields on conflict (H-1); only explicitly provided fields overwrite existing values
    const conflictSetClauses = [];
    if (libCheck.provided) conflictSetClauses.push("reward_library_id = excluded.reward_library_id");
    if (hasField("token_amount")) conflictSetClauses.push("token_amount = excluded.token_amount");
    if (hasField("bonus_spins")) conflictSetClauses.push("bonus_spins = excluded.bonus_spins");
    if (hasField("campaign_id")) conflictSetClauses.push("campaign_id = excluded.campaign_id");
    if (hasField("is_enabled")) conflictSetClauses.push("is_enabled = excluded.is_enabled");
    if (hasField("sort_order")) conflictSetClauses.push("sort_order = excluded.sort_order");
    if (hasField("metadata")) conflictSetClauses.push("metadata = excluded.metadata");
    conflictSetClauses.push("updated_at = excluded.updated_at");

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await ctx.db.run(
      `INSERT INTO ${p}referral_reward_tiers
         (invite_count, reward_library_id, token_amount, bonus_spins, campaign_id,
          is_enabled, sort_order, metadata, created_at, updated_at)
       VALUES
         (:invite_count, :reward_library_id, :token_amount, :bonus_spins, :campaign_id,
          :is_enabled, :sort_order, :metadata, :nowSec, :nowSec)
       ON CONFLICT(invite_count) DO UPDATE SET
         ${conflictSetClauses.join(",\n         ")}`,
      {
        ":invite_count": inviteCount,
        ":reward_library_id": libCheck.provided ? libCheck.value : null,
        ":token_amount": tokenAmount,
        ":bonus_spins": bonusSpins,
        ":campaign_id": campaignId,
        ":is_enabled": isEnabled ? 1 : 0,
        ":sort_order": sortOrder,
        ":metadata": JSON.stringify(metaCheck.value),
        ":nowSec": nowSec,
      }
    );

    const row = await ctx.db.get(
      `SELECT * FROM ${p}referral_reward_tiers WHERE invite_count = :invite_count LIMIT 1`,
      { ":invite_count": inviteCount }
    );
    const tier = row ? mapReferralTierRow(row) : null;

    await recordAuditLog(ctx.db, ctx, {
      action: "create_referral_tier",
      targetType: "referral_tier",
      targetId: String(tier?.id || inviteCount),
      details: { tier },
      nowSec,
    });

    return ctx.json({ status: "success", tier });
  }

  async function handleUpdateReferralTier(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/referral-tiers/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const tierId = parsePositiveIntegerId(rawId);
    if (!tierId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric tier ID is required" },
        400
      );
    }

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const validated = {};
    if (Object.prototype.hasOwnProperty.call(body, "invite_count") && body.invite_count !== undefined) {
      const ic = parseBoundedInt(body.invite_count, 1, 100000);
      if (ic === null) return validationError(ctx, "invite_count must be an integer between 1 and 100000");
      validated.invite_count = ic;
    }
    if (Object.prototype.hasOwnProperty.call(body, "reward_library_id") && body.reward_library_id !== undefined) {
      const libCheck = await assertRewardLibraryExistsIfProvided(ctx.db, body.reward_library_id);
      if (!libCheck.ok) return validationError(ctx, libCheck.message);
      validated.reward_library_id = libCheck.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, "token_amount") && body.token_amount !== undefined) {
      const ta = parseBoundedInt(body.token_amount, 0, 1000000);
      if (ta === null) return validationError(ctx, "token_amount must be an integer between 0 and 1000000");
      validated.token_amount = ta;
    }
    if (Object.prototype.hasOwnProperty.call(body, "bonus_spins") && body.bonus_spins !== undefined) {
      const bs = parseBoundedInt(body.bonus_spins, 0, 1000);
      if (bs === null) return validationError(ctx, "bonus_spins must be an integer between 0 and 1000");
      validated.bonus_spins = bs;
    }
    if (Object.prototype.hasOwnProperty.call(body, "campaign_id") && body.campaign_id !== undefined) {
      if (body.campaign_id === null || String(body.campaign_id).trim() === "") {
        validated.campaign_id = null;
      } else {
        const cid = sanitizeSec08Text(body.campaign_id, { maxLength: 64 });
        if (!CAMPAIGN_ID_RE.test(cid)) return validationError(ctx, "campaign_id is invalid");
        validated.campaign_id = cid;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_enabled") && body.is_enabled !== undefined) {
      const en = parseBooleanFlag(body.is_enabled);
      if (en === null) return validationError(ctx, "is_enabled must be a boolean");
      validated.is_enabled = en;
    }
    if (Object.prototype.hasOwnProperty.call(body, "sort_order") && body.sort_order !== undefined) {
      const so = parseBoundedInt(body.sort_order, -10000, 100000);
      if (so === null) return validationError(ctx, "sort_order must be an integer between -10000 and 100000");
      validated.sort_order = so;
    }
    if (Object.prototype.hasOwnProperty.call(body, "metadata") && body.metadata !== undefined) {
      const metaCheck = validateMetadataObject(body.metadata);
      if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");
      validated.metadata = metaCheck.value;
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one valid updatable field is required");
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}referral_reward_tiers WHERE id = :id LIMIT 1`,
      { ":id": tierId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Tier not found" }, 404);
    }

    if (
      validated.invite_count !== undefined &&
      validated.invite_count !== Number(existing.invite_count)
    ) {
      const dup = await ctx.db.get(
        `SELECT id FROM ${p}referral_reward_tiers WHERE invite_count = :ic AND id != :id LIMIT 1`,
        { ":ic": validated.invite_count, ":id": tierId }
      );
      if (dup) {
        return ctx.json(
          { status: "error", code: "DUPLICATE_INVITE_COUNT", message: "Another tier already uses this invite_count" },
          409
        );
      }
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const setClauses = [];
    const bindParams = { ":id": tierId, ":nowSec": nowSec };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      if (k === "is_enabled") bindParams[`:${k}`] = v ? 1 : 0;
      else if (k === "metadata") bindParams[`:${k}`] = JSON.stringify(v);
      else bindParams[`:${k}`] = v;
    }
    setClauses.push("updated_at = :nowSec");

    await ctx.db.run(
      `UPDATE ${p}referral_reward_tiers SET ${setClauses.join(", ")} WHERE id = :id`,
      bindParams
    );

    const updatedRow = await ctx.db.get(
      `SELECT * FROM ${p}referral_reward_tiers WHERE id = :id LIMIT 1`,
      { ":id": tierId }
    );
    const tier = mapReferralTierRow(updatedRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_referral_tier",
      targetType: "referral_tier",
      targetId: String(tierId),
      details: { before: mapReferralTierRow(existing), after: tier, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", tier });
  }

  async function handleDeleteReferralTier(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/reward-center/referral-tiers/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const tierId = parsePositiveIntegerId(rawId);
    if (!tierId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric tier ID is required" },
        400
      );
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}referral_reward_tiers WHERE id = :id LIMIT 1`,
      { ":id": tierId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Tier not found" }, 404);
    }

    await ctx.db.run(`DELETE FROM ${p}referral_reward_tiers WHERE id = :id`, { ":id": tierId });

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await recordAuditLog(ctx.db, ctx, {
      action: "delete_referral_tier",
      targetType: "referral_tier",
      targetId: String(tierId),
      details: { deleted: mapReferralTierRow(existing) },
      nowSec,
    });

    return ctx.json({ status: "success" });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. MISSION REWARDS CRUD
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleListMissionRewards(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/mission-rewards");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const rows = await ctx.db.all(
      `SELECT * FROM ${p}mission_rewards ORDER BY sort_order ASC, id ASC`
    );
    const missions = (rows || []).map(mapMissionRewardRow);
    return ctx.json({ status: "success", missions, total: missions.length });
  }

  async function handleCreateMissionReward(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-center/mission-rewards");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const missionId = sanitizeSec08Text(body.mission_id, { maxLength: 64 });
    if (!MISSION_ID_RE.test(missionId)) {
      return validationError(ctx, "mission_id is required and must match ^[A-Za-z0-9_-]{2,64}$");
    }

    const missionName = sanitizeSec08Text(body.mission_name, { maxLength: 128 });
    if (!missionName || hasDangerousText(missionName)) {
      return validationError(ctx, "mission_name is required (1..128 chars, valid text)");
    }

    const hasField = (k) => Object.prototype.hasOwnProperty.call(body, k) && body[k] !== undefined;

    const libCheck = await assertRewardLibraryExistsIfProvided(ctx.db, body.reward_library_id);
    if (!libCheck.ok) return validationError(ctx, libCheck.message);

    const tokenAmount = hasField("token_amount")
      ? parseBoundedInt(body.token_amount, 0, 1000000)
      : 0;
    if (tokenAmount === null) {
      return validationError(ctx, "token_amount must be an integer between 0 and 1000000");
    }

    const bonusSpins = hasField("bonus_spins")
      ? parseBoundedInt(body.bonus_spins, 0, 1000)
      : 0;
    if (bonusSpins === null) {
      return validationError(ctx, "bonus_spins must be an integer between 0 and 1000");
    }

    let campaignId = null;
    if (hasField("campaign_id") && body.campaign_id !== null && String(body.campaign_id).trim() !== "") {
      const cid = sanitizeSec08Text(body.campaign_id, { maxLength: 64 });
      if (!CAMPAIGN_ID_RE.test(cid)) return validationError(ctx, "campaign_id is invalid");
      campaignId = cid;
    }

    const isEnabled = hasField("is_enabled") ? parseBooleanFlag(body.is_enabled) : true;
    if (isEnabled === null) return validationError(ctx, "is_enabled must be a boolean");

    const sortOrder = hasField("sort_order")
      ? parseBoundedInt(body.sort_order, -10000, 100000)
      : 0;
    if (sortOrder === null) {
      return validationError(ctx, "sort_order must be an integer between -10000 and 100000");
    }

    const metaCheck = hasField("metadata")
      ? validateMetadataObject(body.metadata)
      : { ok: true, value: {} };
    if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");
    if (
      hasField("metadata") &&
      metaCheck.value.target_count !== undefined &&
      parseBoundedInt(metaCheck.value.target_count, 1, 100000) === null
    ) {
      return validationError(ctx, "metadata.target_count must be an integer between 1 and 100000");
    }

    // Preserve omitted optional fields (including metadata.trigger/target_count) on conflict (H-2)
    const conflictSetClauses = ["mission_name = excluded.mission_name"];
    if (libCheck.provided) conflictSetClauses.push("reward_library_id = excluded.reward_library_id");
    if (hasField("token_amount")) conflictSetClauses.push("token_amount = excluded.token_amount");
    if (hasField("bonus_spins")) conflictSetClauses.push("bonus_spins = excluded.bonus_spins");
    if (hasField("campaign_id")) conflictSetClauses.push("campaign_id = excluded.campaign_id");
    if (hasField("is_enabled")) conflictSetClauses.push("is_enabled = excluded.is_enabled");
    if (hasField("sort_order")) conflictSetClauses.push("sort_order = excluded.sort_order");
    if (hasField("metadata")) conflictSetClauses.push("metadata = excluded.metadata");
    conflictSetClauses.push("updated_at = excluded.updated_at");

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await ctx.db.run(
      `INSERT INTO ${p}mission_rewards
         (mission_id, mission_name, reward_library_id, token_amount, bonus_spins,
          campaign_id, is_enabled, sort_order, metadata, created_at, updated_at)
       VALUES
         (:mission_id, :mission_name, :reward_library_id, :token_amount, :bonus_spins,
          :campaign_id, :is_enabled, :sort_order, :metadata, :nowSec, :nowSec)
       ON CONFLICT(mission_id) DO UPDATE SET
         ${conflictSetClauses.join(",\n         ")}`,
      {
        ":mission_id": missionId,
        ":mission_name": missionName,
        ":reward_library_id": libCheck.provided ? libCheck.value : null,
        ":token_amount": tokenAmount,
        ":bonus_spins": bonusSpins,
        ":campaign_id": campaignId,
        ":is_enabled": isEnabled ? 1 : 0,
        ":sort_order": sortOrder,
        ":metadata": JSON.stringify(metaCheck.value),
        ":nowSec": nowSec,
      }
    );

    const row = await ctx.db.get(
      `SELECT * FROM ${p}mission_rewards WHERE mission_id = :mission_id LIMIT 1`,
      { ":mission_id": missionId }
    );
    const mission = row ? mapMissionRewardRow(row) : null;

    await recordAuditLog(ctx.db, ctx, {
      action: "create_mission_reward",
      targetType: "mission_reward",
      targetId: String(mission?.id || missionId),
      details: { mission },
      nowSec,
    });

    return ctx.json({ status: "success", mission });
  }

  async function handleUpdateMissionReward(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/mission-rewards/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const recordId = parsePositiveIntegerId(rawId);
    if (!recordId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric mission reward ID is required" },
        400
      );
    }

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const validated = {};
    if (Object.prototype.hasOwnProperty.call(body, "mission_id") && body.mission_id !== undefined) {
      const mid = sanitizeSec08Text(body.mission_id, { maxLength: 64 });
      if (!MISSION_ID_RE.test(mid)) return validationError(ctx, "mission_id must match ^[A-Za-z0-9_-]{2,64}$");
      validated.mission_id = mid;
    }
    if (Object.prototype.hasOwnProperty.call(body, "mission_name") && body.mission_name !== undefined) {
      const mn = sanitizeSec08Text(body.mission_name, { maxLength: 128 });
      if (!mn || hasDangerousText(mn)) return validationError(ctx, "mission_name must be non-empty valid text");
      validated.mission_name = mn;
    }
    if (Object.prototype.hasOwnProperty.call(body, "reward_library_id") && body.reward_library_id !== undefined) {
      const libCheck = await assertRewardLibraryExistsIfProvided(ctx.db, body.reward_library_id);
      if (!libCheck.ok) return validationError(ctx, libCheck.message);
      validated.reward_library_id = libCheck.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, "token_amount") && body.token_amount !== undefined) {
      const ta = parseBoundedInt(body.token_amount, 0, 1000000);
      if (ta === null) return validationError(ctx, "token_amount must be an integer between 0 and 1000000");
      validated.token_amount = ta;
    }
    if (Object.prototype.hasOwnProperty.call(body, "bonus_spins") && body.bonus_spins !== undefined) {
      const bs = parseBoundedInt(body.bonus_spins, 0, 1000);
      if (bs === null) return validationError(ctx, "bonus_spins must be an integer between 0 and 1000");
      validated.bonus_spins = bs;
    }
    if (Object.prototype.hasOwnProperty.call(body, "campaign_id") && body.campaign_id !== undefined) {
      if (body.campaign_id === null || String(body.campaign_id).trim() === "") {
        validated.campaign_id = null;
      } else {
        const cid = sanitizeSec08Text(body.campaign_id, { maxLength: 64 });
        if (!CAMPAIGN_ID_RE.test(cid)) return validationError(ctx, "campaign_id is invalid");
        validated.campaign_id = cid;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_enabled") && body.is_enabled !== undefined) {
      const en = parseBooleanFlag(body.is_enabled);
      if (en === null) return validationError(ctx, "is_enabled must be a boolean");
      validated.is_enabled = en;
    }
    if (Object.prototype.hasOwnProperty.call(body, "sort_order") && body.sort_order !== undefined) {
      const so = parseBoundedInt(body.sort_order, -10000, 100000);
      if (so === null) return validationError(ctx, "sort_order must be an integer between -10000 and 100000");
      validated.sort_order = so;
    }
    if (Object.prototype.hasOwnProperty.call(body, "metadata") && body.metadata !== undefined) {
      const metaCheck = validateMetadataObject(body.metadata);
      if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");
      if (
        metaCheck.value.target_count !== undefined &&
        parseBoundedInt(metaCheck.value.target_count, 1, 100000) === null
      ) {
        return validationError(ctx, "metadata.target_count must be an integer between 1 and 100000");
      }
      validated.metadata = metaCheck.value;
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one valid updatable field is required");
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}mission_rewards WHERE id = :id LIMIT 1`,
      { ":id": recordId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Mission not found" }, 404);
    }

    if (validated.mission_id !== undefined && validated.mission_id !== String(existing.mission_id)) {
      const dup = await ctx.db.get(
        `SELECT id FROM ${p}mission_rewards WHERE mission_id = :mid AND id != :id LIMIT 1`,
        { ":mid": validated.mission_id, ":id": recordId }
      );
      if (dup) {
        return ctx.json(
          { status: "error", code: "DUPLICATE_MISSION_ID", message: "Another mission already uses this mission_id" },
          409
        );
      }
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const setClauses = [];
    const bindParams = { ":id": recordId, ":nowSec": nowSec };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      if (k === "is_enabled") bindParams[`:${k}`] = v ? 1 : 0;
      else if (k === "metadata") bindParams[`:${k}`] = JSON.stringify(v);
      else bindParams[`:${k}`] = v;
    }
    setClauses.push("updated_at = :nowSec");

    await ctx.db.run(
      `UPDATE ${p}mission_rewards SET ${setClauses.join(", ")} WHERE id = :id`,
      bindParams
    );

    const updatedRow = await ctx.db.get(
      `SELECT * FROM ${p}mission_rewards WHERE id = :id LIMIT 1`,
      { ":id": recordId }
    );
    const mission = mapMissionRewardRow(updatedRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_mission_reward",
      targetType: "mission_reward",
      targetId: String(recordId),
      details: { before: mapMissionRewardRow(existing), after: mission, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", mission });
  }

  async function handleDeleteMissionReward(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/reward-center/mission-rewards/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const recordId = parsePositiveIntegerId(rawId);
    if (!recordId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid positive numeric mission reward ID is required" },
        400
      );
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}mission_rewards WHERE id = :id LIMIT 1`,
      { ":id": recordId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Mission not found" }, 404);
    }

    await ctx.db.run(`DELETE FROM ${p}mission_rewards WHERE id = :id`, { ":id": recordId });

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await recordAuditLog(ctx.db, ctx, {
      action: "delete_mission_reward",
      targetType: "mission_reward",
      targetId: String(recordId),
      details: { deleted: mapMissionRewardRow(existing) },
      nowSec,
    });

    return ctx.json({ status: "success" });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 7. CAMPAIGNS CRUD
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleListCampaigns(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/campaigns");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const activeOnly = ctx.query?.get("active") === "true";
    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const where = activeOnly
      ? "WHERE status = 'active' AND (end_date IS NULL OR end_date > :nowSec)"
      : "";
    const params = activeOnly ? { ":nowSec": nowSec } : {};

    const rows = await ctx.db.all(
      `SELECT * FROM ${p}campaigns ${where} ORDER BY priority DESC, created_at DESC, id ASC`,
      params
    );
    const campaigns = (rows || []).map(mapCampaignRow);
    return ctx.json({ status: "success", campaigns, total: campaigns.length });
  }

  async function handleCreateCampaign(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-center/campaigns");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const currentMs = resolveNowMs(ctx);
    const nowSec = Math.floor(currentMs / 1000);

    let campaignId = "";
    if (body.id !== undefined && body.id !== null && String(body.id).trim() !== "") {
      campaignId = sanitizeSec08Text(body.id, { maxLength: 64 });
      if (!CAMPAIGN_ID_RE.test(campaignId)) {
        return validationError(ctx, "id must match ^[A-Za-z0-9_-]{1,64}$");
      }
      const existing = await ctx.db.get(
        `SELECT id FROM ${p}campaigns WHERE id = :id LIMIT 1`,
        { ":id": campaignId }
      );
      if (existing) {
        return ctx.json(
          { status: "error", code: "DUPLICATE_CAMPAIGN_ID", message: "Campaign with this id already exists" },
          409
        );
      }
    } else {
      campaignId = `camp_${currentMs}_${Math.floor(Math.random() * 100000)}`;
    }

    const name = sanitizeSec08Text(body.name, { maxLength: 128 });
    if (!name || hasDangerousText(name)) {
      return validationError(ctx, "name is required (1..128 chars, valid text)");
    }

    let description = null;
    if (body.description !== undefined && body.description !== null) {
      const cleanedDesc = sanitizeSec08Text(body.description, { allowNewlines: true, maxLength: 2000 });
      if (hasDangerousText(cleanedDesc)) return validationError(ctx, "description contains disallowed content");
      description = cleanedDesc || null;
    }

    const startParsed = parseCampaignDateInput(body.start_date);
    if (!startParsed.ok) return validationError(ctx, "start_date is not a valid date");
    const endParsed = parseCampaignDateInput(body.end_date);
    if (!endParsed.ok) return validationError(ctx, "end_date is not a valid date");

    if (startParsed.value !== null && endParsed.value !== null && endParsed.value < startParsed.value) {
      return validationError(ctx, "end_date must be greater than or equal to start_date", "INVALID_DATE_RANGE");
    }

    const status = sanitizeSec08Text(body.status ?? "active", { maxLength: 16 }).toLowerCase();
    if (!ALLOWED_CAMPAIGN_STATUS_SET.has(status)) {
      return validationError(ctx, `status must be one of: ${ALLOWED_CAMPAIGN_STATUSES.join(", ")}`);
    }

    const priority = body.priority !== undefined ? parseBoundedInt(body.priority, -1000, 10000) : 0;
    if (priority === null) {
      return validationError(ctx, "priority must be an integer between -1000 and 10000");
    }

    const appliesToWheel =
      body.applies_to_wheel !== undefined ? parseBooleanFlag(body.applies_to_wheel) : false;
    const appliesToReferral =
      body.applies_to_referral !== undefined ? parseBooleanFlag(body.applies_to_referral) : false;
    const appliesToMission =
      body.applies_to_mission !== undefined ? parseBooleanFlag(body.applies_to_mission) : false;
    if (appliesToWheel === null || appliesToReferral === null || appliesToMission === null) {
      return validationError(ctx, "applies_to_* flags must be booleans");
    }

    const metaCheck = validateMetadataObject(body.metadata);
    if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");

    await ctx.db.run(
      `INSERT INTO ${p}campaigns
         (id, name, description, start_date, end_date, status, priority,
          applies_to_wheel, applies_to_referral, applies_to_mission, metadata, created_at, updated_at)
       VALUES
         (:id, :name, :description, :start_date, :end_date, :status, :priority,
          :applies_to_wheel, :applies_to_referral, :applies_to_mission, :metadata, :nowSec, :nowSec)`,
      {
        ":id": campaignId,
        ":name": name,
        ":description": description,
        ":start_date": startParsed.value,
        ":end_date": endParsed.value,
        ":status": status,
        ":priority": priority,
        ":applies_to_wheel": appliesToWheel ? 1 : 0,
        ":applies_to_referral": appliesToReferral ? 1 : 0,
        ":applies_to_mission": appliesToMission ? 1 : 0,
        ":metadata": JSON.stringify(metaCheck.value),
        ":nowSec": nowSec,
      }
    );

    const createdRow = await ctx.db.get(
      `SELECT * FROM ${p}campaigns WHERE id = :id LIMIT 1`,
      { ":id": campaignId }
    );
    const campaign = createdRow ? mapCampaignRow(createdRow) : null;

    await recordAuditLog(ctx.db, ctx, {
      action: "create_campaign",
      targetType: "campaign",
      targetId: campaignId,
      details: { campaign },
      nowSec,
    });

    return ctx.json({ status: "success", campaign });
  }

  async function handleUpdateCampaign(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/campaigns/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const campaignId = validateDecodedCampaignId(rawId);
    if (!campaignId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid campaign ID is required" },
        400
      );
    }

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const validated = {};
    if (Object.prototype.hasOwnProperty.call(body, "name") && body.name !== undefined) {
      const name = sanitizeSec08Text(body.name, { maxLength: 128 });
      if (!name || hasDangerousText(name)) return validationError(ctx, "name must be non-empty valid text");
      validated.name = name;
    }
    if (Object.prototype.hasOwnProperty.call(body, "description") && body.description !== undefined) {
      if (body.description === null) {
        validated.description = null;
      } else {
        const desc = sanitizeSec08Text(body.description, { allowNewlines: true, maxLength: 2000 });
        if (hasDangerousText(desc)) return validationError(ctx, "description contains disallowed content");
        validated.description = desc || null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "start_date") && body.start_date !== undefined) {
      const sp = parseCampaignDateInput(body.start_date);
      if (!sp.ok) return validationError(ctx, "start_date is not a valid date");
      validated.start_date = sp.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, "end_date") && body.end_date !== undefined) {
      const ep = parseCampaignDateInput(body.end_date);
      if (!ep.ok) return validationError(ctx, "end_date is not a valid date");
      validated.end_date = ep.value;
    }
    if (Object.prototype.hasOwnProperty.call(body, "status") && body.status !== undefined) {
      const st = sanitizeSec08Text(body.status, { maxLength: 16 }).toLowerCase();
      if (!ALLOWED_CAMPAIGN_STATUS_SET.has(st)) {
        return validationError(ctx, `status must be one of: ${ALLOWED_CAMPAIGN_STATUSES.join(", ")}`);
      }
      validated.status = st;
    }
    if (Object.prototype.hasOwnProperty.call(body, "priority") && body.priority !== undefined) {
      const pr = parseBoundedInt(body.priority, -1000, 10000);
      if (pr === null) return validationError(ctx, "priority must be an integer between -1000 and 10000");
      validated.priority = pr;
    }
    for (const bf of ["applies_to_wheel", "applies_to_referral", "applies_to_mission"]) {
      if (Object.prototype.hasOwnProperty.call(body, bf) && body[bf] !== undefined) {
        const b = parseBooleanFlag(body[bf]);
        if (b === null) return validationError(ctx, `${bf} must be a boolean`);
        validated[bf] = b;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "metadata") && body.metadata !== undefined) {
      const metaCheck = validateMetadataObject(body.metadata);
      if (!metaCheck.ok) return validationError(ctx, metaCheck.message, "INVALID_METADATA");
      validated.metadata = metaCheck.value;
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one valid updatable field is required");
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}campaigns WHERE id = :id LIMIT 1`,
      { ":id": campaignId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Campaign not found" }, 404);
    }

    const effectiveStart = Object.prototype.hasOwnProperty.call(validated, "start_date")
      ? validated.start_date
      : parseEpochSeconds(existing.start_date);
    const effectiveEnd = Object.prototype.hasOwnProperty.call(validated, "end_date")
      ? validated.end_date
      : parseEpochSeconds(existing.end_date);
    if (effectiveStart !== null && effectiveEnd !== null && effectiveEnd < effectiveStart) {
      return validationError(ctx, "end_date must be greater than or equal to start_date", "INVALID_DATE_RANGE");
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const setClauses = [];
    const bindParams = { ":id": campaignId, ":nowSec": nowSec };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      if (k.startsWith("applies_to_")) bindParams[`:${k}`] = v ? 1 : 0;
      else if (k === "metadata") bindParams[`:${k}`] = JSON.stringify(v);
      else bindParams[`:${k}`] = v;
    }
    setClauses.push("updated_at = :nowSec");

    await ctx.db.run(
      `UPDATE ${p}campaigns SET ${setClauses.join(", ")} WHERE id = :id`,
      bindParams
    );

    const updatedRow = await ctx.db.get(
      `SELECT * FROM ${p}campaigns WHERE id = :id LIMIT 1`,
      { ":id": campaignId }
    );
    const campaign = mapCampaignRow(updatedRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_campaign",
      targetType: "campaign",
      targetId: campaignId,
      details: { before: mapCampaignRow(existing), after: campaign, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", campaign });
  }

  async function handleDeleteCampaign(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/reward-center/campaigns/:id");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const campaignId = validateDecodedCampaignId(rawId);
    if (!campaignId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", message: "Valid campaign ID is required" },
        400
      );
    }

    const existing = await ctx.db.get(
      `SELECT * FROM ${p}campaigns WHERE id = :id LIMIT 1`,
      { ":id": campaignId }
    );
    if (!existing) {
      return ctx.json({ status: "error", code: "NOT_FOUND", message: "Campaign not found" }, 404);
    }

    await ctx.db.run(`DELETE FROM ${p}campaigns WHERE id = :id`, { ":id": campaignId });

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await recordAuditLog(ctx.db, ctx, {
      action: "delete_campaign",
      targetType: "campaign",
      targetId: campaignId,
      details: { deleted: mapCampaignRow(existing) },
      nowSec,
    });

    return ctx.json({ status: "success" });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 8. EMERGENCY CONTROLS
  // ═══════════════════════════════════════════════════════════════════════════

  async function handleGetEmergencyControls(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-center/emergency");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const row = await ensureEmergencyRow(ctx.db, nowSec);
    return ctx.json({ status: "success", controls: mapEmergencyControlsRow(row) });
  }

  async function handleUpdateEmergencyControls(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/reward-center/emergency");
    const permErr = enforceRewardCenterPermission(ctx);
    if (permErr) return permErr;

    const bodyCheck = requireJsonObjectBody(ctx);
    if (!bodyCheck.ok) return bodyCheck.response;
    const body = bodyCheck.body;

    const fields = [
      "disable_wheel",
      "disable_referral_rewards",
      "disable_mission_rewards",
      "disable_campaigns",
      "disable_reward_engine",
    ];
    const validated = {};
    for (const f of fields) {
      if (Object.prototype.hasOwnProperty.call(body, f) && body[f] !== undefined) {
        const b = parseBooleanFlag(body[f]);
        if (b === null) return validationError(ctx, `Invalid boolean value for ${f}`);
        validated[f] = b;
      }
    }

    if (Object.keys(validated).length === 0) {
      return validationError(ctx, "At least one emergency control flag is required");
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const beforeRow = await ensureEmergencyRow(ctx.db, nowSec);
    const beforeMapped = mapEmergencyControlsRow(beforeRow);

    const setClauses = [];
    const bindParams = { ":nowSec": nowSec };
    for (const [k, v] of Object.entries(validated)) {
      setClauses.push(`${k} = :${k}`);
      bindParams[`:${k}`] = v ? 1 : 0;
    }
    setClauses.push("updated_at = :nowSec");

    await ctx.db.run(
      `UPDATE ${p}reward_emergency_controls SET ${setClauses.join(", ")} WHERE id = 1`,
      bindParams
    );

    const afterRow = await ctx.db.get(
      `SELECT * FROM ${p}reward_emergency_controls WHERE id = 1 LIMIT 1`
    );
    const controls = mapEmergencyControlsRow(afterRow);

    await recordAuditLog(ctx.db, ctx, {
      action: "update_emergency_controls",
      targetType: "emergency_controls",
      targetId: "1",
      details: { before: beforeMapped, after: controls, updated_fields: validated },
      nowSec,
    });

    return ctx.json({ status: "success", controls });
  }

  return Object.freeze({
    handleOverview,
    handleAnalytics,
    handleGetWheelConfig,
    handleUpdateWheelConfig,
    handleListWheelRewards,
    handleCreateWheelReward,
    handleUpdateWheelReward,
    handleDeleteWheelReward,
    handleListLibrary,
    handleCreateLibraryItem,
    handleUpdateLibraryItem,
    handleDeleteLibraryItem,
    handleListReferralTiers,
    handleCreateReferralTier,
    handleUpdateReferralTier,
    handleDeleteReferralTier,
    handleListMissionRewards,
    handleCreateMissionReward,
    handleUpdateMissionReward,
    handleDeleteMissionReward,
    handleListCampaigns,
    handleCreateCampaign,
    handleUpdateCampaign,
    handleDeleteCampaign,
    handleGetEmergencyControls,
    handleUpdateEmergencyControls,
  });
}
