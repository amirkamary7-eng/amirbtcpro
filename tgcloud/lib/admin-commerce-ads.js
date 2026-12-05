// ============================================================================
// Batch 2C Phase 1 — Promo Campaigns Admin (`tgcloud/lib/admin-commerce-ads.js`)
// ============================================================================
// Implements all 9 Promo Campaigns Admin endpoints for Telegram Serverless:
//   1. GET    /api/admin/campaigns                         (campaigns.view)
//   2. POST   /api/admin/campaigns                         (campaigns.manage)
//   3. POST   /api/admin/campaigns/upload-image            (campaigns.manage)
//   4. GET    /api/admin/campaigns/:id                     (campaigns.view)
//   5. PUT    /api/admin/campaigns/:id  (+ PATCH alias)    (campaigns.manage)
//   6. PUT    /api/admin/campaigns/:id/status (+ POST)     (campaigns.manage)
//   7. DELETE /api/admin/campaigns/:id                     (campaigns.manage)
//   8. GET    /api/admin/campaigns/:id/registrations       (campaigns.view)
//   9. GET    /api/admin/campaigns/:id/registrations/export (campaigns.view)
//
// Security & Runtime Invariants:
// - Pure V8 isolate compatibility (zero Node.js built-ins, zero process.env,
//   zero Buffer, zero npm packages, zero global URL/URLSearchParams).
// - Enforces `assertPublicDbProxyEnforced(ctx.db)` on every handler.
// - Parameterized SQL queries only (`:param` bindings).
// - Strict SSRF-safe URL guards on `image_url` (HTTPS or internal adimg path)
//   and `registration_url` (HTTP/HTTPS public domain only).
// - Strict WebP-only binary + magic-bytes validation (<= 500 KB) stored under
//   `app_content` (`adimg:<id>`) compatible with `GET /api/advertisements/image/:id`.
// - SOFT delete only (`status = 'DELETED'`) preserving registration history.
// - R33 tombstone PII masking for deleted users in registration lists & CSV.
// - Audit logging to `admin_logs` for every campaign write operation.
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  evaluateAdminAuthorization,
  hasAdminPermission,
} from "./security-boundary.js";
import { refundTransaction } from "./wallet-ledger.js";

export const CAMPAIGN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function isValidCampaignId(rawId) {
  const s = String(rawId || "").trim();
  return CAMPAIGN_ID_RE.test(s) && s.toLowerCase() !== "upload-image";
}
export const VALID_CAMPAIGN_STATUSES = Object.freeze(["DRAFT", "PUBLISHED", "STOPPED", "DELETED"]);
export const VALID_CREATE_STATUSES = Object.freeze(["DRAFT", "PUBLISHED"]);
export const VALID_STATUS_TARGETS = Object.freeze(["PUBLISHED", "STOPPED"]);
export const VALID_REWARD_PURCHASE_STATUSES = Object.freeze([
  "pending",
  "fulfilled",
  "cancelled",
  "failed",
]);

export const AD_ENTITY_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
export function isValidAdEntityId(rawId) {
  if (typeof rawId !== "string") return false;
  const s = rawId.trim();
  return AD_ENTITY_ID_RE.test(s);
}

export const VALID_AD_CAMPAIGN_STATUSES = Object.freeze(
  new Set(["draft", "active", "paused", "archived"])
);
export const VALID_AD_DESTINATIONS = Object.freeze(
  new Set(["mini_app", "miniapp", "telegram", "both"])
);
export const VALID_AD_AUDIENCES = Object.freeze(
  new Set(["free", "premium", "all"])
);
export const ALLOWED_AD_UPLOAD_MIME_TYPES = Object.freeze(
  new Set(["image/webp", "image/png", "image/jpeg", "image/gif", "image/avif"])
);

const AD_CHANNEL_USERNAME_RE = /^[A-Za-z0-9_]{5,64}$/;
const AD_TELEGRAM_JOIN_URL_RE =
  /^https:\/\/(?:t|telegram)\.me\/(?:joinchat\/[A-Za-z0-9_-]{3,128}|\+[A-Za-z0-9_-]{3,128}|[A-Za-z0-9_]{5,64}(?:\/\d+)?)$/i;
const AD_ALLOWED_EXTERNAL_IMAGE_EXTS = Object.freeze([
  ".webp",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".avif",
]);
const AD_DANGEROUS_TEXT_PATTERNS = Object.freeze([
  /<\s*script/i,
  /<\s*iframe/i,
  /<\s*object/i,
  /<\s*embed/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bon\w+\s*=/i,
  /<\s*img[^>]+onerror/i,
  /<\s*svg/i,
  /<\s*a[^>]+href\s*=\s*["']?\s*javascript/i,
]);
const AD_MESSAGE_DELIVERY_COOLDOWN_SEC = 300; // 5 minutes

const MIN_VPN_LINK_LENGTH = 10;
const MAX_VPN_LINK_LENGTH = 2048;

export function escapeTelegramHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parsePositiveIntegerId(rawId) {
  if (rawId === null || rawId === undefined) return null;
  const s = String(rawId).trim();
  if (!/^[1-9]\d*$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

const MAX_TITLE = 200;
const MAX_SUMMARY = 500;
const MAX_BODY = 5000;
const MAX_SEARCH = 100;
const MAX_IMAGE_URL = 1024;
const MAX_REGISTRATION_URL = 2048;
const MAX_WEBP_IMAGE_BYTES = 500 * 1024; // 512,000 bytes (500 KB)
const MAX_IMAGE_BINARY_BYTES = MAX_WEBP_IMAGE_BYTES;

// Strict ISO-8601 with mandatory timezone (Z or ±HH:MM)
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const INTERNAL_AD_IMAGE_URL_RE = /^\/api\/advertisements\/image\/[A-Za-z0-9_-]{8,40}$/;

const ALLOWED_STATUS_TRANSITIONS = Object.freeze({
  DRAFT: Object.freeze(["PUBLISHED", "DELETED"]),
  PUBLISHED: Object.freeze(["STOPPED", "DELETED"]),
  STOPPED: Object.freeze(["PUBLISHED", "DELETED"]),
  DELETED: Object.freeze([]),
});

function sanitizeSec08Text(value, { allowNewlines = false, maxLength = 5000 } = {}) {
  if (value === undefined || value === null) return "";
  const raw = String(value);
  const cleaned = allowNewlines
    ? raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    : raw.replace(/[\u0000-\u001F\u007F]/g, "");
  const trimmed = cleaned.trim();
  return maxLength > 0 && trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function escapeSqlLikePattern(rawSearch) {
  return String(rawSearch || "")
    .toLowerCase()
    .replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseBoundedIntParam(query, name, defaultVal, min, max) {
  const raw = query?.get ? query.get(name) : null;
  if (raw === null || raw === undefined || String(raw).trim() === "") return defaultVal;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed)) return defaultVal;
  return Math.max(min, Math.min(max, parsed));
}

function parseEpochSeconds(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const s = String(val).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function formatEpochIso(val) {
  if (val === null || val === undefined || val === "") return null;
  const sec = parseEpochSeconds(val);
  if (sec === null) return null;
  const d = new Date(sec * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function computeCampaignEffectiveStatus(camp, nowSec) {
  const rawStatus = String(camp?.status || "").toUpperCase();
  if (rawStatus === "STOPPED") return "STOPPED";
  if (rawStatus === "DRAFT") return "DRAFT";
  if (rawStatus === "DELETED") return "DELETED";
  const startsSec = parseEpochSeconds(camp?.starts_at);
  if (startsSec !== null && nowSec < startsSec) return "UPCOMING";
  const endsSec = parseEpochSeconds(camp?.ends_at);
  if (endsSec !== null && nowSec >= endsSec) return "ENDED";
  return "ACTIVE";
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

function isIpv4OrNumericHost(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(host)) return true;
  const parts = host.split(".");
  if (parts.length >= 2 && parts.length <= 4 && parts.every((part) => /^(?:0[0-7]+|0x[0-9a-f]+|\d+)$/i.test(part))) {
    return true;
  }
  return false;
}

function isBlockedPrivateOrInternalHost(rawHost) {
  const host = String(rawHost || "").toLowerCase().trim();
  if (!host) return true;
  if (host.startsWith("[") || host.includes("]") || host.includes(":")) return true; // IPv6 literal
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".lan") ||
    host === "metadata.google.internal" ||
    host === "host.docker.internal"
  ) {
    return true;
  }
  if (isIpv4OrNumericHost(host)) return true;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,}$/i.test(host)) {
    return true;
  }
  return false;
}

function parseHttpUrlParts(rawUrl, allowedSchemes) {
  if (typeof rawUrl !== "string") return null;
  const s = rawUrl.trim();
  if (!s) return null;
  if (/[\u0000-\u001F\u007F\s\\]/.test(s)) return null;

  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]+)([/?#].*)?$/.exec(s);
  if (!match) return null;

  const scheme = match[1].toLowerCase();
  if (!allowedSchemes.has(scheme)) return null;

  const authority = match[2];
  if (!authority || authority.includes("@")) return null;

  const portMatch = /:(\d+)$/.exec(authority);
  let host = authority;
  if (portMatch) {
    const portNum = Number(portMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    host = authority.slice(0, -portMatch[0].length);
  }
  if (!host || isBlockedPrivateOrInternalHost(host)) return null;

  return {
    normalized: s,
    scheme,
    host: host.toLowerCase(),
    tail: match[3] || "",
  };
}

export function isValidCampaignImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const s = rawUrl.trim();
  if (!s || s.length > MAX_IMAGE_URL) return false;
  if (/[\u0000-\u001F\u007F\s\\]/.test(s)) return false;
  if (INTERNAL_AD_IMAGE_URL_RE.test(s)) return true;
  return parseHttpUrlParts(s, new Set(["https"])) !== null;
}

export function isValidCampaignRegistrationUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const s = rawUrl.trim();
  if (!s || s.length > MAX_REGISTRATION_URL) return false;
  return parseHttpUrlParts(s, new Set(["https", "http"])) !== null;
}

export function sanitizeAdPlainText(raw, maxLen = 500, { allowNewlines = false } = {}) {
  if (raw === null || raw === undefined || typeof raw !== "string") return "";
  let s = raw;
  // Strip executable tag blocks and all remaining HTML tags
  s = s.replace(/<(script|iframe|object|embed|style|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<[^>]*>/g, "");
  for (const pat of AD_DANGEROUS_TEXT_PATTERNS) {
    if (pat.test(s)) return "";
  }
  s = sanitizeSec08Text(s, { allowNewlines, maxLength: maxLen });
  for (const pat of AD_DANGEROUS_TEXT_PATTERNS) {
    if (pat.test(s)) return "";
  }
  return s;
}

export function isValidTelegramJoinUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const s = rawUrl.trim();
  if (!s || s.length > 500) return false;
  if (/[\u0000-\u001F\u007F\s\\]/.test(s)) return false;
  if (s.includes("..")) return false;
  return AD_TELEGRAM_JOIN_URL_RE.test(s);
}

export function isValidAdButtonUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const s = rawUrl.trim();
  if (!s || s.length > 500) return false;
  return parseHttpUrlParts(s, new Set(["https", "http"])) !== null;
}

export function isValidAdImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const s = rawUrl.trim();
  if (!s || s.length > MAX_IMAGE_URL) return false;
  if (/[\u0000-\u001F\u007F\s\\]/.test(s)) return false;
  if (INTERNAL_AD_IMAGE_URL_RE.test(s)) return true;
  const parsed = parseHttpUrlParts(s, new Set(["https"]));
  if (!parsed) return false;
  const pathOnly = parsed.tail.split(/[?#]/)[0].toLowerCase();
  if (!pathOnly) return false;
  const lastSlash = pathOnly.lastIndexOf("/");
  const lastSegment = lastSlash >= 0 ? pathOnly.slice(lastSlash + 1) : pathOnly;
  const lastDot = lastSegment.lastIndexOf(".");
  if (lastDot === -1) return false;
  const ext = lastSegment.slice(lastDot);
  return AD_ALLOWED_EXTERNAL_IMAGE_EXTS.includes(ext);
}

function verifyWebpMagicBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
  // "RIFF" (0..3) and "WEBP" (8..11)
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

export function verifyAdImageMagicBytes(mime, bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
  const ct = String(mime || "").trim().toLowerCase();
  if (ct === "image/webp") {
    return verifyWebpMagicBytes(bytes);
  }
  if (ct === "image/png") {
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
  if (ct === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (ct === "image/gif") {
    return (
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) &&
      bytes[5] === 0x61
    );
  }
  if (ct === "image/avif") {
    // ISOBMFF ftyp box: bytes 0-3 big-endian box size (must be >= 16, 4-byte aligned, reasonable header size),
    // bytes 4-7 must be 'ftyp', and bytes 8-11 major brand must be 'avif' or 'avis'.
    // Generic 'mif1' is rejected fail-closed (aligned with src/repositories/advertisements.js UP-2)
    // because HEIF/HEIC containers also use major_brand='mif1' and cannot be safely distinguished by magic bytes alone.
    const ftypBoxSize =
      ((bytes[0] << 24) >>> 0) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    if (ftypBoxSize < 16 || ftypBoxSize > 4096 || ftypBoxSize % 4 !== 0) {
      return false;
    }
    const isFtyp =
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70;
    if (!isFtyp) return false;
    const majorBrand =
      String.fromCharCode(bytes[8]) +
      String.fromCharCode(bytes[9]) +
      String.fromCharCode(bytes[10]) +
      String.fromCharCode(bytes[11]);
    return majorBrand === "avif" || majorBrand === "avis";
  }
  return false;
}

function generateSafeRandomId(prefixStr, nowSec) {
  const tsPart = Number(nowSec || 0).toString(36);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let rand = "";
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const arr = new Uint8Array(10);
    crypto.getRandomValues(arr);
    for (let i = 0; i < arr.length; i++) {
      rand += alphabet[arr[i] % alphabet.length];
    }
  } else {
    for (let i = 0; i < 10; i++) {
      rand += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
  }
  return `${prefixStr}${tsPart}_${rand}`;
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

function escapeCsvCell(val) {
  if (val === null || val === undefined) return "";
  let s = String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (s.includes('"')) s = s.replace(/"/g, '""');
  return /[",\n\r]/.test(s) ? `"${s}"` : s;
}

function serializeAdminCampaign(row, nowSec) {
  if (!row) return null;
  return {
    id: String(row.id),
    title_fa: row.title_fa || "",
    title_en: row.title_en || "",
    summary_fa: row.summary_fa || null,
    summary_en: row.summary_en || null,
    body_fa: row.body_fa || "",
    body_en: row.body_en || "",
    image_url: row.image_url || null,
    registration_url: row.registration_url || null,
    starts_at: formatEpochIso(row.starts_at),
    ends_at: row.ends_at !== null && row.ends_at !== undefined && row.ends_at !== "" ? formatEpochIso(row.ends_at) : null,
    status: String(row.status || "DRAFT"),
    effective_status: computeCampaignEffectiveStatus(row, nowSec),
    created_at: formatEpochIso(row.created_at),
    updated_at: formatEpochIso(row.updated_at),
    registration_count: Number(row.registration_count || 0),
  };
}

export function createAdminCommerceAdsHandlers({
  privilegedGateway,
  apiClient = null,
  prefix = "",
  webAppUrl = "https://app8755978320.tgcloud.ai",
  nowMs = null,
}) {
  void privilegedGateway;
  const p = prefix || "";

  function resolveNowSec(ctx) {
    const ms = ctx?.nowMs ?? (typeof nowMs === "function" ? nowMs() : nowMs) ?? Date.now();
    return Math.floor(Number(ms) / 1000);
  }

  function invalidIdResponse(ctx) {
    return ctx.json({ status: "error", code: "INVALID_CAMPAIGN_ID", message: "Invalid campaign id" }, 400);
  }

  function safeParseBody(ctx) {
    if (!ctx) return null;
    if (ctx.body && typeof ctx.body === "object" && !Array.isArray(ctx.body)) {
      return ctx.body;
    }
    if (typeof ctx.bodyRaw === "string" && ctx.bodyRaw.trim()) {
      try {
        const parsed = JSON.parse(ctx.bodyRaw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async function recordCampaignAuditLog(ctx, { action, targetId, details, nowSec }) {
    const adminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";
    const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "campaigns_admin.action";
    const safeTargetId = targetId !== undefined && targetId !== null ? sanitizeSec08Text(String(targetId), { maxLength: 128 }) : null;
    const ip = extractClientIp(ctx?.headers);
    await ctx.db.run(
      `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
       VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
      {
        ":admin_id": adminId,
        ":action": safeAction,
        ":target_type": "promo_campaign",
        ":target_id": safeTargetId,
        ":details": details ? JSON.stringify(details) : null,
        ":ip": ip,
        ":created_at": nowSec,
      }
    );
  }

  async function enforceRewardPurchasePermission(ctx, requiredPermission) {
    if (!ctx || !ctx.user || !ctx.user.id) {
      return ctx.json(
        { status: "error", code: "FORBIDDEN_ADMIN_ONLY", message: "Administrator access required" },
        403
      );
    }

    let hasPerm = false;
    if (
      ctx.isAdmin === true &&
      typeof ctx.hasPermission === "function" &&
      Array.isArray(ctx.adminPermissions)
    ) {
      const directEval = hasAdminPermission(
        {
          isAdmin: Boolean(ctx.isAdmin),
          isSuperAdmin: Boolean(ctx.isSuperAdmin),
          role: ctx.adminRole || "",
          permissions: ctx.adminPermissions,
        },
        requiredPermission
      );
      hasPerm = Boolean(ctx.hasPermission(requiredPermission) && directEval);
    } else {
      const row = await ctx.db.get(
        `SELECT id, telegram_id, role, permissions, active
         FROM ${p}admins
         WHERE telegram_id = :uid AND active = 1
         LIMIT 1`,
        { ":uid": String(ctx.user.id).trim() }
      );
      const authz = evaluateAdminAuthorization(row);
      if (authz.authorized) {
        hasPerm = hasAdminPermission(
          {
            isAdmin: true,
            isSuperAdmin: authz.isSuperAdmin,
            role: authz.role,
            permissions: authz.permissions,
          },
          requiredPermission
        );
      }
    }

    if (!hasPerm) {
      return ctx.json(
        {
          status: "error",
          code: "FORBIDDEN_ADMIN_ONLY",
          message: `Administrator permission '${requiredPermission}' required`,
        },
        403
      );
    }
    return null;
  }

  async function recordRewardPurchaseAuditLog(ctx, { action, targetId, details, nowSec }) {
    const adminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";
    const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "reward_purchase.action";
    const safeTargetId =
      targetId !== undefined && targetId !== null
        ? sanitizeSec08Text(String(targetId), { maxLength: 128 })
        : null;
    const ip = extractClientIp(ctx?.headers);
    await ctx.db.run(
      `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
       VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
      {
        ":admin_id": adminId,
        ":action": safeAction,
        ":target_type": "reward_purchase",
        ":target_id": safeTargetId,
        ":details": details ? JSON.stringify(details) : null,
        ":ip": ip,
        ":created_at": nowSec,
      }
    );
  }

  async function recordAdAdminAuditLog(ctx, { action, targetType, targetId, details, nowSec }) {
    const adminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";
    const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "ad_admin.action";
    const safeTargetType = sanitizeSec08Text(targetType, { maxLength: 64 }) || "ad_entity";
    const safeTargetId =
      targetId !== undefined && targetId !== null
        ? sanitizeSec08Text(String(targetId), { maxLength: 128 })
        : null;
    const ip = extractClientIp(ctx?.headers);
    try {
      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": adminId,
          ":action": safeAction,
          ":target_type": safeTargetType,
          ":target_id": safeTargetId,
          ":details": details ? JSON.stringify(details) : null,
          ":ip": ip,
          ":created_at": nowSec,
        }
      );
    } catch {
      // Non-fatal best-effort audit logging: never fail an already-committed primary ad mutation.
    }
  }

  function isRowUserTombstoned(row, nowSec) {
    if (!row) return false;
    if (row.deleted_telegram_id) return true;
    if (row.del_claim_title) {
      const parsed = safeParseJsonObject(row.del_claim_sections, {});
      const claimState = String(parsed.state || "").toUpperCase();
      const leaseUntil = Number(parsed.lease_until || 0);
      const locked =
        String(row.del_claim_title || "").toUpperCase() === "LOCKED" ||
        ["PENDING", "BURNED", "ARCHIVED"].includes(claimState);
      if (locked && (!leaseUntil || leaseUntil > nowSec)) {
        return true;
      }
    }
    return false;
  }

  async function fetchRewardPurchaseRowById(db, purchaseId) {
    return await db.get(
      `SELECT rp.id, rp.user_id, rp.reward_type, rp.plan_id, rp.plan_name,
              rp.vpn_gb, rp.cost_ab, rp.duration_days, rp.status, rp.tracking_id,
              rp.vpn_link, rp.tx_ref_id, rp.created_at, rp.fulfilled_at,
              rp.fulfilled_by, rp.expires_at, rp.updated_at,
              u.username, u.first_name, u.last_name,
              du.telegram_id AS deleted_telegram_id,
              ac.title AS del_claim_title,
              ac.sections AS del_claim_sections
       FROM ${p}reward_purchases rp
       LEFT JOIN ${p}users u ON u.telegram_id = rp.user_id
       LEFT JOIN ${p}deleted_users du ON du.telegram_id = rp.user_id
       LEFT JOIN ${p}app_content ac ON ac.id = ('claim:acct_del:' || rp.user_id)
       WHERE rp.id = :id
       LIMIT 1`,
      { ":id": Number(purchaseId) }
    );
  }

  function serializeRewardPurchaseRow(row, nowSec) {
    if (!row) return null;
    const isTombstoned = isRowUserTombstoned(row, nowSec);
    const uid = String(row.user_id);
    const username = isTombstoned ? null : row.username || null;
    const firstName = isTombstoned ? null : row.first_name || null;
    const lastName = isTombstoned ? null : row.last_name || null;
    const displayName = isTombstoned
      ? "[deleted]"
      : [firstName, lastName].filter(Boolean).join(" ") || username || uid;

    return {
      id: Number(row.id),
      user_id: uid,
      username,
      first_name: firstName,
      last_name: lastName,
      display_name: displayName,
      is_deleted: isTombstoned,
      reward_type: String(row.reward_type || "vpn"),
      plan_id: row.plan_id || null,
      plan_name: row.plan_name || null,
      vpn_gb: row.vpn_gb !== null && row.vpn_gb !== undefined ? Number(row.vpn_gb) : null,
      cost_ab: Number(row.cost_ab || 0),
      duration_days: Number(row.duration_days) || 7,
      status: String(row.status || "pending"),
      tracking_id: row.tracking_id || null,
      vpn_link: row.vpn_link || null,
      tx_ref_id: row.tx_ref_id || null,
      created_at: row.created_at,
      fulfilled_at: row.fulfilled_at ?? null,
      fulfilled_by: row.fulfilled_by ?? null,
      expires_at: row.expires_at ?? null,
    };
  }

  async function fetchCampaignRowById(db, campaignId) {
    return await db.get(
      `SELECT c.id, c.title_fa, c.title_en, c.summary_fa, c.summary_en,
              c.body_fa, c.body_en, c.image_url, c.registration_url,
              c.starts_at, c.ends_at, c.status, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id) AS registration_count
       FROM ${p}promo_campaigns c
       WHERE c.id = :cid
       LIMIT 1`,
      { ":cid": String(campaignId) }
    );
  }

  async function queryCampaignRegistrations(db, campaignId, { page, limit }, nowSec) {
    const pg = Math.max(1, Math.min(10000, Number(page) || 1));
    const lim = Math.max(1, Math.min(1000, Number(limit) || 20));
    const offset = (pg - 1) * lim;

    const countRow = await db.get(
      `SELECT COUNT(*) AS total FROM ${p}promo_campaign_registrations WHERE campaign_id = :cid`,
      { ":cid": String(campaignId) }
    );
    const rows = await db.all(
      `SELECT r.id, r.telegram_id, r.registered_at,
              u.username, u.first_name, u.last_name,
              du.telegram_id AS deleted_telegram_id,
              ac.title AS del_claim_title,
              ac.sections AS del_claim_sections
       FROM ${p}promo_campaign_registrations r
       LEFT JOIN ${p}users u ON u.telegram_id = r.telegram_id
       LEFT JOIN ${p}deleted_users du ON du.telegram_id = r.telegram_id
       LEFT JOIN ${p}app_content ac ON ac.id = ('claim:acct_del:' || r.telegram_id)
       WHERE r.campaign_id = :cid
       ORDER BY r.registered_at DESC, r.id DESC
       LIMIT :lim OFFSET :off`,
      { ":cid": String(campaignId), ":lim": lim, ":off": offset }
    );

    const items = (rows || []).map((row) => {
      let isTombstoned = Boolean(row.deleted_telegram_id);
      if (!isTombstoned && row.del_claim_title) {
        const parsed = safeParseJsonObject(row.del_claim_sections, {});
        const claimState = String(parsed.state || "").toUpperCase();
        const leaseUntil = Number(parsed.lease_until || 0);
        const locked =
          String(row.del_claim_title || "").toUpperCase() === "LOCKED" ||
          ["PENDING", "BURNED", "ARCHIVED"].includes(claimState);
        if (locked && (!leaseUntil || leaseUntil > nowSec)) {
          isTombstoned = true;
        }
      }

      return {
        id: row.id,
        telegram_id: String(row.telegram_id),
        username: isTombstoned ? null : row.username || null,
        first_name: isTombstoned ? null : row.first_name || null,
        last_name: isTombstoned ? null : row.last_name || null,
        registered_at: formatEpochIso(row.registered_at),
      };
    });

    const total = Number(countRow?.total || 0);
    return {
      items,
      total,
      page: pg,
      limit: lim,
      totalPages: Math.max(1, Math.ceil(total / lim)),
    };
  }

  function validateCampaignPayload(body, { partial = false, nowSec }) {
    const errors = [];
    const fields = {};

    const textSpecs = [
      { key: "title_fa", max: MAX_TITLE, required: true, allowNewlines: false },
      { key: "title_en", max: MAX_TITLE, required: true, allowNewlines: false },
      { key: "summary_fa", max: MAX_SUMMARY, required: false, allowNewlines: false },
      { key: "summary_en", max: MAX_SUMMARY, required: false, allowNewlines: false },
      { key: "body_fa", max: MAX_BODY, required: false, allowNewlines: true },
      { key: "body_en", max: MAX_BODY, required: false, allowNewlines: true },
    ];

    for (const spec of textSpecs) {
      if (!Object.prototype.hasOwnProperty.call(body, spec.key)) {
        if (!partial && spec.required) {
          errors.push({ field: spec.key, message: `${spec.key} is required` });
        }
        continue;
      }
      const raw = body[spec.key];
      if (raw === null || raw === undefined) {
        if (spec.required) {
          errors.push({ field: spec.key, message: `${spec.key} is required and cannot be null` });
        } else {
          fields[spec.key] = spec.key.startsWith("body_") ? "" : null;
        }
        continue;
      }
      if (typeof raw !== "string") {
        errors.push({ field: spec.key, message: `${spec.key} must be a string` });
        continue;
      }
      const cleaned = sanitizeSec08Text(raw, {
        allowNewlines: spec.allowNewlines,
        maxLength: spec.max + 10,
      });
      if (spec.required && cleaned === "") {
        errors.push({ field: spec.key, message: `${spec.key} is required` });
        continue;
      }
      if (cleaned.length > spec.max) {
        errors.push({ field: spec.key, message: `${spec.key} must be at most ${spec.max} characters` });
        continue;
      }
      fields[spec.key] = cleaned;
    }

    if (Object.prototype.hasOwnProperty.call(body, "image_url")) {
      const raw = body.image_url;
      if (raw === null || raw === undefined || raw === "") {
        fields.image_url = null;
      } else if (typeof raw !== "string") {
        errors.push({ field: "image_url", message: "image_url must be a string" });
      } else {
        const trimmed = raw.trim();
        if (!trimmed) {
          fields.image_url = null;
        } else if (!isValidCampaignImageUrl(trimmed)) {
          errors.push({ field: "image_url", message: "image_url must be a valid HTTPS image URL" });
        } else {
          fields.image_url = trimmed;
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "registration_url")) {
      const raw = body.registration_url;
      if (raw === null || raw === undefined || String(raw).trim() === "") {
        fields.registration_url = null;
      } else if (typeof raw !== "string") {
        errors.push({ field: "registration_url", message: "registration_url must be a string" });
      } else {
        const trimmed = raw.trim();
        if (!isValidCampaignRegistrationUrl(trimmed)) {
          errors.push({ field: "registration_url", message: "registration_url must be a valid http(s) URL" });
        } else {
          fields.registration_url = trimmed;
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "starts_at") || !partial) {
      const raw = body.starts_at;
      if (raw === null || raw === undefined || raw === "") {
        errors.push({ field: "starts_at", message: "starts_at is required (ISO 8601 with timezone)" });
      } else if (typeof raw !== "string" || !ISO_8601_RE.test(raw) || !Number.isFinite(Date.parse(raw))) {
        errors.push({ field: "starts_at", message: "starts_at must be a valid ISO 8601 timestamp with timezone" });
      } else {
        fields.starts_at = Math.floor(Date.parse(raw) / 1000);
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "ends_at")) {
      const raw = body.ends_at;
      if (raw === null || raw === undefined || raw === "") {
        fields.ends_at = null;
      } else if (typeof raw !== "string" || !ISO_8601_RE.test(raw) || !Number.isFinite(Date.parse(raw))) {
        errors.push({ field: "ends_at", message: "ends_at must be a valid ISO 8601 timestamp with timezone" });
      } else {
        fields.ends_at = Math.floor(Date.parse(raw) / 1000);
      }
    }

    return { errors, fields };
  }

  function validateWindow(mergedStartSec, mergedEndSec, errors) {
    if (mergedStartSec === null || mergedStartSec === undefined) return;
    if (mergedEndSec === null || mergedEndSec === undefined) return;
    if (Number(mergedEndSec) <= Number(mergedStartSec)) {
      errors.push({ field: "ends_at", message: "ends_at must be after starts_at" });
    }
  }

  return {
    // 1. GET /api/admin/campaigns
    async handleAdminListCampaigns(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/campaigns");
      const nowSec = resolveNowSec(ctx);

      const rawStatus = ctx.query?.get("status");
      const status = rawStatus !== null && rawStatus !== undefined && String(rawStatus).trim() !== ""
        ? String(rawStatus).trim()
        : null;
      if (status && !VALID_CAMPAIGN_STATUSES.includes(status)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_STATUS_FILTER",
            message: `status must be one of ${VALID_CAMPAIGN_STATUSES.join(", ")}`,
          },
          400
        );
      }

      const rawSearch = sanitizeSec08Text(ctx.query?.get("search") || "", { maxLength: MAX_SEARCH });
      const page = parseBoundedIntParam(ctx.query, "page", 1, 1, 10000);
      const limit = parseBoundedIntParam(ctx.query, "limit", 20, 1, 100);
      const offset = (page - 1) * limit;

      const whereParts = [];
      const params = {};
      if (status) {
        whereParts.push("c.status = :status");
        params[":status"] = status;
      }
      if (rawSearch) {
        whereParts.push("(LOWER(c.title_fa) LIKE :search ESCAPE '\\' OR LOWER(c.title_en) LIKE :search ESCAPE '\\')");
        params[":search"] = `%${escapeSqlLikePattern(rawSearch)}%`;
      }
      const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS total FROM ${p}promo_campaigns c ${whereClause}`,
        params
      );
      const rows = await ctx.db.all(
        `SELECT c.id, c.title_fa, c.title_en, c.summary_fa, c.summary_en,
                c.body_fa, c.body_en, c.image_url, c.registration_url,
                c.starts_at, c.ends_at, c.status, c.created_at, c.updated_at,
                (SELECT COUNT(*) FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id) AS registration_count
         FROM ${p}promo_campaigns c
         ${whereClause}
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT :lim OFFSET :off`,
        { ...params, ":lim": limit, ":off": offset }
      );

      const total = Number(countRow?.total || 0);
      return ctx.json({
        status: "success",
        items: (rows || []).map((row) => serializeAdminCampaign(row, nowSec)),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    },

    // 2. GET /api/admin/campaigns/:id
    async handleAdminGetCampaign(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/campaigns/:id");
      const cleanId = String(campaignId || "").trim();
      if (!isValidCampaignId(cleanId)) return invalidIdResponse(ctx);

      const nowSec = resolveNowSec(ctx);
      const row = await fetchCampaignRowById(ctx.db, cleanId);
      if (!row) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      return ctx.json({
        status: "success",
        campaign: serializeAdminCampaign(row, nowSec),
      });
    },

    // 3. POST /api/admin/campaigns
    async handleAdminCreateCampaign(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/campaigns");
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "INVALID_BODY", message: "Request body must be a JSON object" }, 400);
      }

      const nowSec = resolveNowSec(ctx);
      const { errors, fields } = validateCampaignPayload(body, { partial: false, nowSec });

      let campaignId;
      if (body.id !== undefined && body.id !== null && String(body.id).trim() !== "") {
        const candidateId = String(body.id).trim();
        if (!isValidCampaignId(candidateId)) {
          errors.push({ field: "id", message: "id must match ^[A-Za-z0-9_-]{1,64}$ and cannot be reserved" });
        } else {
          campaignId = candidateId;
        }
      } else {
        campaignId = generateSafeRandomId("camp_", nowSec);
      }

      let status = "DRAFT";
      if (body.status !== undefined && body.status !== null && body.status !== "") {
        if (typeof body.status !== "string" || !VALID_CREATE_STATUSES.includes(body.status)) {
          errors.push({ field: "status", message: "status must be DRAFT or PUBLISHED" });
        } else {
          status = body.status;
        }
      }

      validateWindow(fields.starts_at, fields.ends_at === undefined ? null : fields.ends_at, errors);

      if (errors.length > 0) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid campaign payload",
            errors,
          },
          400
        );
      }

      const existing = await ctx.db.get(
        `SELECT id FROM ${p}promo_campaigns WHERE id = :id LIMIT 1`,
        { ":id": campaignId }
      );
      if (existing) {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_ALREADY_EXISTS", message: "Campaign with this id already exists" },
          409
        );
      }

      await ctx.db.run(
        `INSERT INTO ${p}promo_campaigns (
           id, title_fa, title_en, summary_fa, summary_en,
           body_fa, body_en, image_url, registration_url,
           starts_at, ends_at, status, created_at, updated_at
         ) VALUES (
           :id, :tfa, :ten, :sfa, :sen,
           :bfa, :ben, :img, :rurl,
           :st, :et, :status, :nowSec, :nowSec
         )`,
        {
          ":id": campaignId,
          ":tfa": fields.title_fa,
          ":ten": fields.title_en,
          ":sfa": fields.summary_fa ?? null,
          ":sen": fields.summary_en ?? null,
          ":bfa": fields.body_fa ?? "",
          ":ben": fields.body_en ?? "",
          ":img": fields.image_url ?? null,
          ":rurl": fields.registration_url ?? null,
          ":st": fields.starts_at,
          ":et": fields.ends_at ?? null,
          ":status": status,
          ":nowSec": nowSec,
        }
      );

      const createdRow = await fetchCampaignRowById(ctx.db, campaignId);
      const campaign = serializeAdminCampaign(createdRow, nowSec);

      await recordCampaignAuditLog(ctx, {
        action: "campaigns_admin.create",
        targetId: campaign.id,
        details: {
          title_en: campaign.title_en,
          status: campaign.status,
          starts_at: campaign.starts_at,
          ends_at: campaign.ends_at,
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        campaign,
      });
    },

    // 4. PUT/PATCH /api/admin/campaigns/:id
    async handleAdminUpdateCampaign(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/campaigns/:id");
      const cleanId = String(campaignId || "").trim();
      if (!isValidCampaignId(cleanId)) return invalidIdResponse(ctx);

      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "INVALID_BODY", message: "Request body must be a JSON object" }, 400);
      }

      const nowSec = resolveNowSec(ctx);
      const { errors, fields } = validateCampaignPayload(body, { partial: true, nowSec });

      if (body.status !== undefined) {
        errors.push({ field: "status", message: "status cannot be changed here — use the status endpoint" });
      }
      if (Object.keys(fields).length === 0) {
        errors.push({ field: "body", message: "no updatable fields provided" });
      }

      const existingRow = await fetchCampaignRowById(ctx.db, cleanId);
      if (!existingRow) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      if (String(existingRow.status || "").toUpperCase() === "DELETED") {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_ALREADY_DELETED", message: "Campaign is deleted and cannot be modified" },
          409
        );
      }

      const mergedStart = fields.starts_at !== undefined ? fields.starts_at : parseEpochSeconds(existingRow.starts_at);
      const mergedEnd = fields.ends_at !== undefined ? fields.ends_at : parseEpochSeconds(existingRow.ends_at);
      validateWindow(mergedStart, mergedEnd, errors);

      if (errors.length > 0) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid campaign payload",
            errors,
          },
          400
        );
      }

      const UPDATABLE_COLUMNS = [
        "title_fa",
        "title_en",
        "summary_fa",
        "summary_en",
        "body_fa",
        "body_en",
        "image_url",
        "registration_url",
        "starts_at",
        "ends_at",
      ];
      const setClauses = [];
      const params = { ":id": cleanId, ":nowSec": nowSec };
      const updatedFields = [];

      for (const col of UPDATABLE_COLUMNS) {
        if (Object.prototype.hasOwnProperty.call(fields, col)) {
          setClauses.push(`${col} = :${col}`);
          params[`:${col}`] = fields[col];
          updatedFields.push(col);
        }
      }
      setClauses.push("updated_at = :nowSec");

      const updRes = await ctx.db.run(
        `UPDATE ${p}promo_campaigns
         SET ${setClauses.join(", ")}
         WHERE id = :id AND status <> 'DELETED'`,
        params
      );
      if (Number(updRes?.rowsAffected ?? updRes?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_STATE_CHANGED", message: "Campaign state changed, please retry" },
          409
        );
      }

      const updatedRow = await fetchCampaignRowById(ctx.db, cleanId);
      const campaign = serializeAdminCampaign(updatedRow, nowSec);

      await recordCampaignAuditLog(ctx, {
        action: "campaigns_admin.update",
        targetId: cleanId,
        details: {
          fields: updatedFields,
          title_en: campaign.title_en,
        },
        nowSec,
      });

      return ctx.json({ status: "success", campaign });
    },

    // 5. PUT/POST /api/admin/campaigns/:id/status
    async handleAdminSetCampaignStatus(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/campaigns/:id/status");
      const cleanId = String(campaignId || "").trim();
      if (!isValidCampaignId(cleanId)) return invalidIdResponse(ctx);

      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "INVALID_BODY", message: "Request body must be a JSON object" }, 400);
      }

      const target = body.status;
      if (typeof target !== "string" || !VALID_STATUS_TARGETS.includes(target)) {
        return ctx.json(
          { status: "error", code: "INVALID_STATUS", message: "status must be PUBLISHED or STOPPED" },
          400
        );
      }

      const nowSec = resolveNowSec(ctx);
      const existingRow = await fetchCampaignRowById(ctx.db, cleanId);
      if (!existingRow) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }

      const currentStatus = String(existingRow.status || "").toUpperCase();
      if (currentStatus === "DELETED") {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_ALREADY_DELETED", message: "Campaign is deleted and cannot be modified" },
          409
        );
      }
      if (currentStatus === target) {
        return ctx.json({
          status: "success",
          campaign: serializeAdminCampaign(existingRow, nowSec),
        });
      }

      const allowedTargets = ALLOWED_STATUS_TRANSITIONS[currentStatus] || [];
      if (!allowedTargets.includes(target)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_STATUS_TRANSITION",
            message: `cannot transition campaign from ${currentStatus} to ${target}`,
          },
          409
        );
      }

      const updRes = await ctx.db.run(
        `UPDATE ${p}promo_campaigns
         SET status = :status, updated_at = :nowSec
         WHERE id = :id AND status <> 'DELETED'`,
        { ":status": target, ":nowSec": nowSec, ":id": cleanId }
      );
      if (Number(updRes?.rowsAffected ?? updRes?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_STATE_CHANGED", message: "Campaign state changed, please retry" },
          409
        );
      }

      const updatedRow = await fetchCampaignRowById(ctx.db, cleanId);
      const campaign = serializeAdminCampaign(updatedRow, nowSec);

      await recordCampaignAuditLog(ctx, {
        action: "campaigns_admin.status",
        targetId: cleanId,
        details: { from: currentStatus, to: target },
        nowSec,
      });

      return ctx.json({ status: "success", campaign });
    },

    // 6. DELETE /api/admin/campaigns/:id (SOFT delete only)
    async handleAdminDeleteCampaign(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/campaigns/:id");
      const cleanId = String(campaignId || "").trim();
      if (!isValidCampaignId(cleanId)) return invalidIdResponse(ctx);

      const nowSec = resolveNowSec(ctx);
      const existingRow = await fetchCampaignRowById(ctx.db, cleanId);
      if (!existingRow) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      if (String(existingRow.status || "").toUpperCase() === "DELETED") {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_ALREADY_DELETED", message: "Campaign is already deleted" },
          409
        );
      }

      const delRes = await ctx.db.run(
        `UPDATE ${p}promo_campaigns
         SET status = 'DELETED', updated_at = :nowSec
         WHERE id = :id AND status <> 'DELETED'`,
        { ":nowSec": nowSec, ":id": cleanId }
      );
      if (Number(delRes?.rowsAffected ?? delRes?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "CAMPAIGN_STATE_CHANGED", message: "Campaign state changed, please retry" },
          409
        );
      }

      await recordCampaignAuditLog(ctx, {
        action: "campaigns_admin.delete",
        targetId: cleanId,
        details: {
          title_en: existingRow.title_en,
          registration_count: Number(existingRow.registration_count || 0),
        },
        nowSec,
      });

      return ctx.json({ status: "success", deleted: true, id: cleanId });
    },

    // 7. GET /api/admin/campaigns/:id/registrations
    async handleAdminListRegistrations(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/campaigns/:id/registrations");
      const cleanId = String(campaignId || "").trim();
      if (!isValidCampaignId(cleanId)) return invalidIdResponse(ctx);

      const nowSec = resolveNowSec(ctx);
      const existingRow = await fetchCampaignRowById(ctx.db, cleanId);
      if (!existingRow) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }

      const page = parseBoundedIntParam(ctx.query, "page", 1, 1, 10000);
      const limit = parseBoundedIntParam(ctx.query, "limit", 20, 1, 100);
      const result = await queryCampaignRegistrations(ctx.db, cleanId, { page, limit }, nowSec);

      return ctx.json({
        status: "success",
        campaign_id: cleanId,
        registration_count: Number(existingRow.registration_count || 0),
        ...result,
      });
    },

    // 8. GET /api/admin/campaigns/:id/registrations/export
    async handleAdminExportCampaignRegistrationsCsv(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/campaigns/:id/registrations/export");
      const cleanId = String(campaignId || "").trim();
      if (!isValidCampaignId(cleanId)) return invalidIdResponse(ctx);

      const nowSec = resolveNowSec(ctx);
      const existingRow = await fetchCampaignRowById(ctx.db, cleanId);
      if (!existingRow) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }

      const page = parseBoundedIntParam(ctx.query, "page", 1, 1, 10000);
      const limit = parseBoundedIntParam(ctx.query, "limit", 1000, 1, 1000);
      const result = await queryCampaignRegistrations(ctx.db, cleanId, { page, limit }, nowSec);

      const header = ["Registration ID", "Telegram ID", "Username", "First Name", "Last Name", "Registered At"].join(",");
      const csvRows = result.items.map((r) =>
        [r.id, r.telegram_id, r.username, r.first_name, r.last_name, r.registered_at].map(escapeCsvCell).join(",")
      );
      const csvText = `\uFEFF${[header, ...csvRows].join("\n")}`;
      const filename = `campaign-registrations-${cleanId}.csv`;

      if (ctx.csv) {
        return ctx.csv(csvText, filename);
      }
      return ctx.binary(csvText, 200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Content-Type-Options": "nosniff",
      });
    },

    // 9. POST /api/admin/campaigns/upload-image (WebP-only, <= 500 KB)
    async handleAdminUploadCampaignImage(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/campaigns/upload-image");
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "INVALID_BODY", message: "Request body must be a JSON object" }, 400);
      }

      const dataUri = body.data_uri ?? "";
      if (typeof dataUri !== "string" || !dataUri.trim()) {
        return ctx.json({ status: "error", code: "IMAGE_REQUIRED", message: "data_uri is required" }, 422);
      }

      const m = /^data:([^;]+);base64,([\s\S]+)$/i.exec(dataUri.trim());
      const declaredMime = m ? m[1].trim().toLowerCase() : "";
      if (declaredMime !== "image/webp") {
        return ctx.json(
          {
            status: "error",
            code: "WEBP_REQUIRED",
            message: "Campaign images must be uploaded as WebP (convert the image in the admin panel first)",
          },
          422
        );
      }

      const cleanB64 = String(m[2] || "").replace(/\s+/g, "");
      const maxB64Len = Math.ceil((MAX_WEBP_IMAGE_BYTES * 4) / 3) + 16;
      if (!cleanB64 || cleanB64.length > maxB64Len) {
        return ctx.json(
          { status: "error", code: "UPLOAD_FAILED", message: "Image exceeds maximum allowed 500 KB binary size" },
          422
        );
      }
      if (!/^[A-Za-z0-9+/]+=*$/.test(cleanB64) || cleanB64.length % 4 !== 0) {
        return ctx.json(
          { status: "error", code: "UPLOAD_FAILED", message: "Invalid base64 image payload" },
          422
        );
      }

      let binStr;
      try {
        binStr = atob(cleanB64);
      } catch {
        return ctx.json(
          { status: "error", code: "UPLOAD_FAILED", message: "Invalid base64 image payload" },
          422
        );
      }

      if (!binStr || binStr.length === 0 || binStr.length > MAX_WEBP_IMAGE_BYTES) {
        return ctx.json(
          { status: "error", code: "UPLOAD_FAILED", message: "Image exceeds maximum allowed 500 KB binary size" },
          422
        );
      }

      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) {
        bytes[i] = binStr.charCodeAt(i);
      }
      if (!verifyWebpMagicBytes(bytes)) {
        return ctx.json(
          {
            status: "error",
            code: "UPLOAD_FAILED",
            message: "Image content does not match declared WebP format (magic bytes mismatch)",
          },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const imgId = generateSafeRandomId("cmp_", nowSec);
      const url = `/api/advertisements/image/${imgId}`;

      await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, updated_at, updated_by)
         VALUES (:cid, :title, :sections, :updated_at, :updated_by)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           sections = excluded.sections,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        {
          ":cid": `adimg:${imgId}`,
          ":title": "image/webp",
          ":sections": JSON.stringify({ content_type: "image/webp", base64: cleanB64 }),
          ":updated_at": nowSec,
          ":updated_by": sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "admin",
        }
      );

      await recordCampaignAuditLog(ctx, {
        action: "campaigns_admin.upload_image",
        targetId: imgId,
        details: { url, bytes: bytes.length },
        nowSec,
      });

      return ctx.json({ status: "success", url });
    },

    // ========================================================================
    // Batch 2C Phase 2B — Admin Reward Purchases (Telegram-First Serverless)
    // ========================================================================

    // 10. GET /api/admin/reward-purchases (wallet.view)
    async handleAdminListRewardPurchases(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-purchases");
      const permErr = await enforceRewardPurchasePermission(ctx, "wallet.view");
      if (permErr) return permErr;

      const nowSec = resolveNowSec(ctx);

      const rawStatus = ctx.query?.get ? ctx.query.get("status") : null;
      const status =
        rawStatus !== null && rawStatus !== undefined && String(rawStatus).trim() !== ""
          ? String(rawStatus).trim().toLowerCase()
          : null;
      if (status && !VALID_REWARD_PURCHASE_STATUSES.includes(status)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_STATUS_FILTER",
            message: `status must be one of ${VALID_REWARD_PURCHASE_STATUSES.join(", ")}`,
          },
          400
        );
      }

      const rawLimit = ctx.query?.get ? ctx.query.get("limit") : null;
      const rawOffset = ctx.query?.get ? ctx.query.get("offset") : null;
      const rawPage = ctx.query?.get ? ctx.query.get("page") : null;

      let limit = 50;
      if (rawLimit !== null && rawLimit !== undefined && String(rawLimit).trim() !== "") {
        const s = String(rawLimit).trim();
        if (!/^[1-9]\d*$/.test(s)) {
          return ctx.json(
            { status: "error", code: "INVALID_PAGINATION", message: "limit must be a positive integer" },
            400
          );
        }
        limit = Math.min(100, Number(s));
      }

      let page = 1;
      if (rawPage !== null && rawPage !== undefined && String(rawPage).trim() !== "") {
        const s = String(rawPage).trim();
        if (!/^[1-9]\d*$/.test(s)) {
          return ctx.json(
            { status: "error", code: "INVALID_PAGINATION", message: "page must be a positive integer" },
            400
          );
        }
        page = Math.min(10000, Number(s));
      }

      let offset = (page - 1) * limit;
      if (rawOffset !== null && rawOffset !== undefined && String(rawOffset).trim() !== "") {
        const s = String(rawOffset).trim();
        if (!/^\d+$/.test(s)) {
          return ctx.json(
            { status: "error", code: "INVALID_PAGINATION", message: "offset must be a non-negative integer" },
            400
          );
        }
        offset = Math.min(1000000, Number(s));
        page = Math.floor(offset / limit) + 1;
      }

      const whereSql = status ? "WHERE rp.status = :status" : "";
      const filterParams = status ? { ":status": status } : {};

      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS total FROM ${p}reward_purchases rp ${whereSql}`,
        filterParams
      );
      const rows = await ctx.db.all(
        `SELECT rp.id, rp.user_id, rp.reward_type, rp.plan_id, rp.plan_name,
                rp.vpn_gb, rp.cost_ab, rp.duration_days, rp.status, rp.tracking_id,
                rp.vpn_link, rp.tx_ref_id, rp.created_at, rp.fulfilled_at,
                rp.fulfilled_by, rp.expires_at, rp.updated_at,
                u.username, u.first_name, u.last_name,
                du.telegram_id AS deleted_telegram_id,
                ac.title AS del_claim_title,
                ac.sections AS del_claim_sections
         FROM ${p}reward_purchases rp
         LEFT JOIN ${p}users u ON u.telegram_id = rp.user_id
         LEFT JOIN ${p}deleted_users du ON du.telegram_id = rp.user_id
         LEFT JOIN ${p}app_content ac ON ac.id = ('claim:acct_del:' || rp.user_id)
         ${whereSql}
         ORDER BY rp.created_at DESC, rp.id DESC
         LIMIT :lim OFFSET :off`,
        { ...filterParams, ":lim": limit, ":off": offset }
      );

      const total = Number(countRow?.total || 0);
      const purchases = (rows || []).map((row) => serializeRewardPurchaseRow(row, nowSec));

      return ctx.json({
        status: "success",
        total,
        page,
        limit,
        offset,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        purchases,
      });
    },

    // 11. GET /api/admin/reward-purchases/:id (wallet.view)
    async handleAdminGetRewardPurchase(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/reward-purchases/:id");
      const permErr = await enforceRewardPurchasePermission(ctx, "wallet.view");
      if (permErr) return permErr;

      const purchaseId = parsePositiveIntegerId(rawId);
      if (!purchaseId) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_PURCHASE_ID",
            message: "Valid positive integer purchase id required",
          },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const row = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
      if (!row) {
        return ctx.json(
          { status: "error", code: "NOT_FOUND", message: "Purchase not found" },
          404
        );
      }

      return ctx.json({
        status: "success",
        purchase: serializeRewardPurchaseRow(row, nowSec),
      });
    },

    // 12. POST /api/admin/reward-purchases/:id/fulfill (wallet.manage)
    async handleAdminFulfillRewardPurchase(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-purchases/:id/fulfill");
      const permErr = await enforceRewardPurchasePermission(ctx, "wallet.manage");
      if (permErr) return permErr;

      const purchaseId = parsePositiveIntegerId(rawId);
      if (!purchaseId) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_PURCHASE_ID",
            message: "Valid positive integer purchase id required",
          },
          422
        );
      }

      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json(
          { status: "error", code: "INVALID_BODY", message: "Request body must be a JSON object" },
          400
        );
      }

      const rawVpnLink = typeof body.vpn_link === "string" ? body.vpn_link : "";
      const vpnLink = rawVpnLink.replace(/[\u0000-\u001F\u007F]/g, "").trim();
      if (!vpnLink || vpnLink.length < MIN_VPN_LINK_LENGTH) {
        return ctx.json(
          {
            status: "error",
            code: "MISSING_VPN_LINK",
            message: "vpn_link required (minimum 10 characters)",
          },
          422
        );
      }
      if (vpnLink.length > MAX_VPN_LINK_LENGTH) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_VPN_LINK",
            message: `vpn_link must be at most ${MAX_VPN_LINK_LENGTH} characters`,
          },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const purchase = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
      if (!purchase) {
        return ctx.json(
          { status: "error", code: "NOT_FOUND", message: "Purchase not found" },
          404
        );
      }

      if (purchase.status !== "pending") {
        return ctx.json(
          {
            status: "error",
            code: "ALREADY_PROCESSED",
            message: `Purchase is already ${purchase.status}`,
          },
          409
        );
      }

      // R33 Tombstone Fence: refuse fulfillment for deleted or actively deleting accounts
      if (isRowUserTombstoned(purchase, nowSec)) {
        return ctx.json(
          {
            status: "error",
            code: "USER_TOMBSTONED",
            message: "Cannot fulfill reward purchase for a deleted account",
          },
          409
        );
      }

      // Verify no refund has been issued for this purchase's original debit
      const txRefId = typeof purchase.tx_ref_id === "string" ? purchase.tx_ref_id.trim() : "";
      let expectedRefundRefId = "";
      if (txRefId) {
        const origTx = await ctx.db.get(
          `SELECT id FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 1`,
          { ":ref": txRefId }
        );
        if (origTx && origTx.id != null) {
          expectedRefundRefId = `refund:tx:${origTx.id}`;
        }
        const existingRefund = await ctx.db.get(
          `SELECT id FROM ${p}token_transactions
           WHERE user_id = :uid
             AND tx_type = 'refund'
             AND (
               (:detRef != '' AND ref_id = :detRef)
               OR ref_id = :altRef
             )
           LIMIT 1`,
          {
            ":uid": String(purchase.user_id),
            ":detRef": expectedRefundRefId,
            ":altRef": `${txRefId}_refund`,
          }
        );
        if (existingRefund) {
          return ctx.json(
            {
              status: "error",
              code: "ALREADY_PROCESSED",
              message: "Purchase has already been refunded and cannot be fulfilled",
            },
            409
          );
        }
      }

      const durationDays = Number(purchase.duration_days) || 7;
      const durationLabel = durationDays >= 30 ? "۱ ماه" : "۷ روز";
      const safePlanName = escapeTelegramHtml(
        purchase.plan_name || `VPN ${purchase.vpn_gb || ""}GB`
      );
      const safeTrackingId = escapeTelegramHtml(purchase.tracking_id || "");
      const safeVpnLinkHtml = escapeTelegramHtml(vpnLink);
      const deliveryMsg = `🎉 اشتراک VPN شما آماده است\n\n📦 بسته: ${safePlanName}\n⏳ اعتبار: ${durationLabel}\n🆔 کد رهگیری: ${safeTrackingId}\n\n🔗 لینک دریافت:\n${safeVpnLinkHtml}\n\n💙 از همراهی شما با Amir BTC ممنونیم.`;

      // Send Telegram message FIRST before finalizing fulfilled status in DB
      const tgApi = ctx?.apiClient || apiClient || null;
      if (!tgApi || typeof tgApi.sendMessage !== "function") {
        return ctx.json(
          {
            status: "error",
            code: "TELEGRAM_SEND_FAILED",
            message: "Telegram message failed to send: Telegram API client is not configured. Purchase remains pending. Please try again.",
          },
          502
        );
      }

      let telegramSent = false;
      try {
        const sendRes = await tgApi.sendMessage({
          chat_id: String(purchase.user_id),
          text: deliveryMsg,
          parse_mode: "HTML",
        });
        if (sendRes && sendRes.ok === false) {
          throw new Error(sendRes.description || "Telegram send returned not-ok");
        }
        telegramSent = true;
      } catch (tgErr) {
        const errMsg = sanitizeSec08Text(tgErr?.message || tgErr || "Unknown Telegram error", {
          maxLength: 240,
        });
        return ctx.json(
          {
            status: "error",
            code: "TELEGRAM_SEND_FAILED",
            message: `Telegram message failed to send: ${errMsg}. Purchase remains pending. Please try again.`,
          },
          502
        );
      }

      const adminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "admin";
      const computedExpiresAt =
        purchase.expires_at !== null && purchase.expires_at !== undefined && purchase.expires_at !== ""
          ? purchase.expires_at
          : nowSec + durationDays * 86400;

      const upd = await ctx.db.run(
        `UPDATE ${p}reward_purchases
         SET status = 'fulfilled',
             fulfilled_at = :nowSec,
             fulfilled_by = :adminId,
             vpn_link = :vpnLink,
             expires_at = COALESCE(expires_at, :expiresAt),
             updated_at = :nowSec
         WHERE id = :id
           AND status = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM ${p}deleted_users du
             WHERE du.telegram_id = ${p}reward_purchases.user_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${p}token_transactions tt
             WHERE tt.user_id = ${p}reward_purchases.user_id
               AND tt.tx_type = 'refund'
               AND (
                 (:detRef != '' AND tt.ref_id = :detRef)
                 OR (:txRef != '' AND tt.ref_id = (:txRef || '_refund'))
               )
           )`,
        {
          ":nowSec": nowSec,
          ":adminId": adminId,
          ":vpnLink": vpnLink,
          ":expiresAt": computedExpiresAt,
          ":id": purchaseId,
          ":detRef": expectedRefundRefId,
          ":txRef": txRefId,
        }
      );

      const affected = Number(upd?.rowsAffected ?? upd?.changes ?? 0);
      if (affected === 0) {
        const latest = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
        if (latest && isRowUserTombstoned(latest, nowSec)) {
          return ctx.json(
            {
              status: "error",
              code: "USER_TOMBSTONED",
              message: "Cannot fulfill reward purchase for a deleted account",
            },
            409
          );
        }
        return ctx.json(
          {
            status: "error",
            code: "ALREADY_FULFILLED",
            message: "Purchase was already fulfilled by another admin",
          },
          409
        );
      }

      const fulfilledRow = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
      const fulfilled = serializeRewardPurchaseRow(fulfilledRow, nowSec);

      await recordRewardPurchaseAuditLog(ctx, {
        action: "reward_purchase.fulfill",
        targetId: String(purchaseId),
        details: {
          purchase_id: purchaseId,
          user_id: String(purchase.user_id),
          tracking_id: purchase.tracking_id || null,
          plan_id: purchase.plan_id || null,
          plan_name: purchase.plan_name || null,
          vpn_gb: purchase.vpn_gb != null ? Number(purchase.vpn_gb) : null,
          cost_ab: Number(purchase.cost_ab || 0),
          telegram_sent: telegramSent,
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        message: "VPN link sent to user successfully.",
        purchase: {
          id: fulfilled.id,
          user_id: fulfilled.user_id,
          tracking_id: fulfilled.tracking_id,
          plan_id: fulfilled.plan_id,
          plan_name: fulfilled.plan_name,
          vpn_gb: fulfilled.vpn_gb,
          cost_ab: fulfilled.cost_ab,
          duration_days: fulfilled.duration_days,
          vpn_link: fulfilled.vpn_link,
          status: fulfilled.status,
          fulfilled_at: fulfilled.fulfilled_at,
          fulfilled_by: fulfilled.fulfilled_by,
          expires_at: fulfilled.expires_at,
        },
        telegram_sent: telegramSent,
      });
    },

    // 13. POST /api/admin/reward-purchases/:id/cancel (wallet.manage)
    async handleAdminCancelRewardPurchase(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/reward-purchases/:id/cancel");
      const permErr = await enforceRewardPurchasePermission(ctx, "wallet.manage");
      if (permErr) return permErr;

      const purchaseId = parsePositiveIntegerId(rawId);
      if (!purchaseId) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_PURCHASE_ID",
            message: "Valid positive integer purchase id required",
          },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const purchase = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
      if (!purchase) {
        return ctx.json(
          { status: "error", code: "NOT_FOUND", message: "Purchase not found" },
          404
        );
      }

      if (purchase.status !== "pending" && purchase.status !== "cancelled") {
        return ctx.json(
          {
            status: "error",
            code: "ALREADY_PROCESSED",
            message: `Purchase is already ${purchase.status}`,
          },
          409
        );
      }

      if (isRowUserTombstoned(purchase, nowSec)) {
        return ctx.json(
          {
            status: "error",
            code: "USER_TOMBSTONED",
            message: "Cannot cancel and refund reward purchase for a deleted account",
          },
          409
        );
      }

      // Fail-Closed validation of original debit transaction (never trust client input)
      const txRefId = typeof purchase.tx_ref_id === "string" ? purchase.tx_ref_id.trim() : "";
      if (!txRefId || txRefId.length < 3) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_ORIGINAL_TRANSACTION",
            message: "Purchase is missing a valid original transaction reference (tx_ref_id)",
          },
          409
        );
      }

      const origRows = await ctx.db.all(
        `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 2`,
        { ":ref": txRefId }
      );
      if (!Array.isArray(origRows) || origRows.length === 0) {
        return ctx.json(
          {
            status: "error",
            code: "ORIGINAL_TRANSACTION_NOT_FOUND",
            message: "Original debit transaction not found in ledger",
          },
          409
        );
      }
      if (origRows.length > 1) {
        return ctx.json(
          {
            status: "error",
            code: "AMBIGUOUS_ORIGINAL_TRANSACTION",
            message: "Multiple transactions matched original reference",
          },
          409
        );
      }

      const origTx = origRows[0];
      if (String(origTx.user_id) !== String(purchase.user_id)) {
        return ctx.json(
          {
            status: "error",
            code: "ORIGINAL_TRANSACTION_MISMATCH",
            message: "Original transaction user_id does not match purchase user_id",
          },
          409
        );
      }
      if (String(origTx.status) !== "completed") {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_ORIGINAL_TRANSACTION",
            message: "Original transaction is not in completed status",
          },
          409
        );
      }

      const origSignedAmount = Number(origTx.amount);
      if (!Number.isSafeInteger(origSignedAmount) || origSignedAmount >= 0) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_ORIGINAL_TRANSACTION",
            message: "Original transaction must be a negative integer debit",
          },
          409
        );
      }

      const origTxType = String(origTx.tx_type || "").trim();
      const DISALLOWED_ORIG_TX_TYPES = new Set([
        "refund",
        "daily_checkin",
        "admin_credit",
        "referral_reward",
        "mission_reward",
        "wheel_prize",
      ]);
      if (!origTxType || DISALLOWED_ORIG_TX_TYPES.has(origTxType)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_ORIGINAL_TRANSACTION",
            message: `Original transaction type '${origTxType}' is not a valid purchase debit`,
          },
          409
        );
      }

      const exactDebitAmount = Math.abs(origSignedAmount);
      const recordedCostAb = Number(purchase.cost_ab);
      if (
        !Number.isSafeInteger(recordedCostAb) ||
        recordedCostAb <= 0 ||
        recordedCostAb !== exactDebitAmount
      ) {
        return ctx.json(
          {
            status: "error",
            code: "AMBIGUOUS_ORIGINAL_TRANSACTION",
            message: "Purchase cost_ab does not match original debit transaction amount",
          },
          409
        );
      }

      // Check for any conflicting/ambiguous refund entries before executing refundTransaction
      const deterministicRefundRefId = `refund:tx:${origTx.id}`;
      const existingRefundRows = await ctx.db.all(
        `SELECT id, user_id, amount, tx_type, status, ref_id
         FROM ${p}token_transactions
         WHERE (ref_id = :detRef OR ref_id = :altRef)
         LIMIT 2`,
        {
          ":detRef": deterministicRefundRefId,
          ":altRef": `${txRefId}_refund`,
        }
      );
      if (Array.isArray(existingRefundRows) && existingRefundRows.length > 0) {
        if (existingRefundRows.length > 1) {
          return ctx.json(
            {
              status: "error",
              code: "AMBIGUOUS_REFUND_STATE",
              message: "Multiple conflicting refund transactions exist for this purchase",
            },
            409
          );
        }
        const existingRefund = existingRefundRows[0];
        if (
          String(existingRefund.ref_id) !== deterministicRefundRefId ||
          String(existingRefund.user_id) !== String(purchase.user_id) ||
          Number(existingRefund.amount) !== exactDebitAmount ||
          String(existingRefund.tx_type) !== "refund" ||
          String(existingRefund.status) !== "completed"
        ) {
          return ctx.json(
            {
              status: "error",
              code: "REFUND_CONFLICT",
              message: "Existing refund record does not match original debit parameters",
            },
            409
          );
        }
      }

      // Re-verify purchase status immediately before refund settlement
      const freshPurchase = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
      if (!freshPurchase || (freshPurchase.status !== "pending" && freshPurchase.status !== "cancelled")) {
        return ctx.json(
          {
            status: "error",
            code: "ALREADY_PROCESSED",
            message: `Purchase is already ${freshPurchase?.status || "processed"}`,
          },
          409
        );
      }

      let refundRes;
      try {
        refundRes = await refundTransaction(
          ctx.db,
          {
            originalTxId: origTx.id,
            reason: `Admin cancelled reward purchase #${purchaseId}`,
            source: "admin_cancel_reward_purchase",
            metadata: {
              purchase_id: purchaseId,
              tracking_id: purchase.tracking_id || null,
              plan_id: purchase.plan_id || null,
              cancelled_by: String(ctx.user.id),
            },
            nowSec,
          },
          { prefix: p, nowSec }
        );
      } catch (refundErr) {
        const msg = String(refundErr?.message || refundErr);
        if (msg.includes("LEDGER_MAINTENANCE_LOCKED")) {
          const latestRow = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
          if (latestRow && isRowUserTombstoned(latestRow, nowSec)) {
            return ctx.json(
              {
                status: "error",
                code: "USER_TOMBSTONED",
                message: "Cannot cancel and refund reward purchase for a deleted account",
              },
              409
            );
          }
          return ctx.json(
            {
              status: "error",
              code: "LEDGER_MAINTENANCE_LOCKED",
              message: "Financial operations are suspended during active maintenance",
            },
            503
          );
        }
        if (msg.includes("IDEMPOTENCY_CONFLICT_MISMATCH") || msg.includes("WALLET_REFUND_")) {
          return ctx.json(
            {
              status: "error",
              code: "REFUND_CONFLICT",
              message: "Refund validation failed due to ledger conflict",
            },
            409
          );
        }
        throw refundErr;
      }

      let statusTransitioned = false;
      if (freshPurchase.status === "pending") {
        const upd = await ctx.db.run(
          `UPDATE ${p}reward_purchases
           SET status = 'cancelled',
               updated_at = :nowSec
           WHERE id = :id AND status = 'pending'`,
          { ":id": purchaseId, ":nowSec": nowSec }
        );
        statusTransitioned = Number(upd?.rowsAffected ?? upd?.changes ?? 0) > 0;
      }

      const finalPurchaseRow = await fetchRewardPurchaseRowById(ctx.db, purchaseId);
      if (!finalPurchaseRow || finalPurchaseRow.status !== "cancelled") {
        return ctx.json(
          {
            status: "error",
            code: "ALREADY_PROCESSED",
            message: `Purchase could not be cancelled (status: ${finalPurchaseRow?.status || "unknown"})`,
          },
          409
        );
      }

      const refundRefId = refundRes.transaction?.ref_id || deterministicRefundRefId;
      const refundTxId = refundRes.transaction?.id ?? null;
      const isIdempotentRetry = Boolean(refundRes.idempotent && !statusTransitioned);

      if (!isIdempotentRetry) {
        await recordRewardPurchaseAuditLog(ctx, {
          action: "reward_purchase.cancel",
          targetId: String(purchaseId),
          details: {
            purchase_id: purchaseId,
            user_id: String(purchase.user_id),
            tracking_id: purchase.tracking_id || null,
            plan_id: purchase.plan_id || null,
            original_tx_id: origTx.id,
            original_ref_id: txRefId,
            refund_tx_id: refundTxId,
            refund_ref_id: refundRefId,
            refund_amount: refundRes.refundAmount,
            refund_idempotent: Boolean(refundRes.idempotent),
          },
          nowSec,
        });
      }

      return ctx.json({
        status: "success",
        cancelled: true,
        idempotent: isIdempotentRetry,
        purchase_id: purchaseId,
        refund_ref_id: refundRefId,
        refund_tx_id: refundTxId,
        refund_amount: refundRes.refundAmount,
        balance: refundRes.balance,
        purchase: serializeRewardPurchaseRow(finalPurchaseRow, nowSec),
        refund: {
          refunded: true,
          idempotent: Boolean(refundRes.idempotent),
          amount: refundRes.refundAmount,
          refund_ref_id: refundRefId,
          refund_tx_id: refundTxId,
          original_tx_id: origTx.id,
          original_ref_id: txRefId,
          balance: refundRes.balance,
        },
      });
    },

    // ─────────────────────────────────────────────────────────────────────────
    // Batch 2C / Phase 2C — Admin Advertisements (17 Endpoints)
    // ─────────────────────────────────────────────────────────────────────────

    // 1. GET /api/admin/advertisements/channels
    async handleAdminListAdChannels(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminListAdChannels");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const rows = await ctx.db.all(
        `SELECT ch.id, ch.campaign_id, ch.channel_username, ch.channel_title,
                ch.join_url, ch.display_order, ch.is_active,
                ch.created_at, ch.updated_at,
                c.status AS campaign_status, c.title AS campaign_title,
                c.sort_order AS campaign_sort_order
         FROM ${p}ad_channels ch
         LEFT JOIN ${p}ad_campaigns c ON c.id = ch.campaign_id
         ORDER BY ch.display_order ASC, ch.created_at DESC`
      );

      const channels = (rows || []).map((row) => ({
        id: String(row.id),
        campaign_id: String(row.campaign_id),
        channel_username: row.channel_username || "",
        channel_title: row.channel_title || "",
        join_url: row.join_url || "",
        display_order: Number(row.display_order || 0),
        is_required: true,
        is_active: Boolean(row.is_active),
        status: row.campaign_status || "draft",
        campaign_status: row.campaign_status || "draft",
        campaign_title: row.campaign_title || row.channel_title || "",
        created_at: Number(row.created_at || 0),
        updated_at: Number(row.updated_at || 0),
      }));

      return ctx.json({ status: "success", channels });
    },

    // 2. POST /api/admin/advertisements/channels
    async handleAdminCreateAdChannel(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminCreateAdChannel");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const rawUsername = String(body.channel_username || "").trim().replace(/^@/, "");
      const channelTitle = sanitizeAdPlainText(body.channel_title, 200);
      const joinUrl = String(body.join_url || "").trim();
      const displayOrder = Math.max(0, Math.min(9999, parseInt(body.display_order, 10) || 0));
      const isRequired = body.is_required !== false;
      const isActive = body.is_active !== false;
      const status = VALID_AD_CAMPAIGN_STATUSES.has(body.status) ? body.status : "active";

      if (!rawUsername || !AD_CHANNEL_USERNAME_RE.test(rawUsername)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_CHANNEL_USERNAME",
            message: "Invalid channel username (5-64 alphanumeric characters or underscores)",
          },
          422
        );
      }
      if (!channelTitle) {
        return ctx.json(
          { status: "error", code: "CHANNEL_TITLE_REQUIRED", message: "Channel title is required" },
          422
        );
      }
      if (!joinUrl || !isValidTelegramJoinUrl(joinUrl)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_JOIN_URL",
            message: "Valid Telegram join URL required (https://t.me/...)",
          },
          422
        );
      }

      if (isActive) {
        const dup = await ctx.db.get(
          `SELECT id FROM ${p}ad_channels
           WHERE lower(channel_username) = lower(:username) AND is_active = 1
           LIMIT 1`,
          { ":username": rawUsername }
        );
        if (dup) {
          return ctx.json(
            {
              status: "error",
              code: "CHANNEL_ALREADY_EXISTS",
              message: "An active channel with this username already exists",
            },
            409
          );
        }
      }

      const nowSec = resolveNowSec(ctx);
      const campaignId = generateSafeRandomId("adc_", nowSec);
      const channelId = generateSafeRandomId("adch_", nowSec);
      const createdBy = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";

      await ctx.db.run(
        `INSERT INTO ${p}ad_campaigns (id, type, title, status, sort_order, created_at, updated_at)
         VALUES (:id, 'channel_join', :title, :status, :sort_order, :now, :now)`,
        {
          ":id": campaignId,
          ":title": channelTitle,
          ":status": status,
          ":sort_order": displayOrder,
          ":now": nowSec,
        }
      );

      try {
        await ctx.db.run(
          `INSERT INTO ${p}ad_channels (id, campaign_id, channel_username, channel_title, join_url, display_order, is_active, created_at, updated_at)
           VALUES (:id, :campaign_id, :channel_username, :channel_title, :join_url, :display_order, :is_active, :now, :now)`,
          {
            ":id": channelId,
            ":campaign_id": campaignId,
            ":channel_username": rawUsername,
            ":channel_title": channelTitle,
            ":join_url": joinUrl,
            ":display_order": displayOrder,
            ":is_active": isActive ? 1 : 0,
            ":now": nowSec,
          }
        );
      } catch (err) {
        await ctx.db.run(`DELETE FROM ${p}ad_campaigns WHERE id = :id`, { ":id": campaignId }).catch(() => {});
        const msg = String(err?.message || "");
        if (msg.includes("UNIQUE") || msg.includes("uq_ad_channels_username")) {
          return ctx.json(
            {
              status: "error",
              code: "CHANNEL_ALREADY_EXISTS",
              message: "An active channel with this username already exists",
            },
            409
          );
        }
        throw err;
      }

      const row = await ctx.db.get(
        `SELECT ch.id, ch.campaign_id, ch.channel_username, ch.channel_title,
                ch.join_url, ch.display_order, ch.is_active,
                ch.created_at, ch.updated_at,
                c.status AS campaign_status, c.title AS campaign_title
         FROM ${p}ad_channels ch
         LEFT JOIN ${p}ad_campaigns c ON c.id = ch.campaign_id
         WHERE ch.id = :id
         LIMIT 1`,
        { ":id": channelId }
      );

      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": createdBy,
          ":action": "ad_channel.create",
          ":target_type": "ad_channel",
          ":target_id": channelId,
          ":details": JSON.stringify({
            channel_id: channelId,
            campaign_id: campaignId,
            channel_username: rawUsername,
            status,
            is_active: isActive,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json(
        {
          status: "success",
          channel: row
            ? {
                id: String(row.id),
                campaign_id: String(row.campaign_id),
                channel_username: row.channel_username || "",
                channel_title: row.channel_title || "",
                join_url: row.join_url || "",
                display_order: Number(row.display_order || 0),
                is_required: Boolean(isRequired),
                is_active: Boolean(row.is_active),
                status: row.campaign_status || status,
                campaign_status: row.campaign_status || status,
                campaign_title: row.campaign_title || channelTitle,
                created_at: Number(row.created_at || nowSec),
                updated_at: Number(row.updated_at || nowSec),
              }
            : null,
        },
        201
      );
    },

    // 3. PUT /api/admin/advertisements/channels/:id
    async handleAdminUpdateAdChannel(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminUpdateAdChannel");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid channel ID" }, 400);
      }

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const existing = await ctx.db.get(
        `SELECT ch.id, ch.campaign_id, ch.channel_username, ch.channel_title,
                ch.join_url, ch.display_order, ch.is_active,
                c.status AS campaign_status
         FROM ${p}ad_channels ch
         LEFT JOIN ${p}ad_campaigns c ON c.id = ch.campaign_id
         WHERE ch.id = :id
         LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad channel not found" }, 404);
      }

      let nextUsername = existing.channel_username;
      if (body.channel_username !== undefined) {
        const rawUsername = String(body.channel_username || "").trim().replace(/^@/, "");
        if (!rawUsername || !AD_CHANNEL_USERNAME_RE.test(rawUsername)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_CHANNEL_USERNAME",
              message: "Invalid channel username",
            },
            422
          );
        }
        nextUsername = rawUsername;
      }

      let nextTitle = existing.channel_title;
      if (body.channel_title !== undefined) {
        const sanitizedTitle = sanitizeAdPlainText(body.channel_title, 200);
        if (!sanitizedTitle) {
          return ctx.json(
            { status: "error", code: "CHANNEL_TITLE_REQUIRED", message: "Channel title cannot be empty" },
            422
          );
        }
        nextTitle = sanitizedTitle;
      }

      let nextJoinUrl = existing.join_url;
      if (body.join_url !== undefined) {
        const joinUrl = String(body.join_url || "").trim();
        if (!joinUrl || !isValidTelegramJoinUrl(joinUrl)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_JOIN_URL",
              message: "Valid Telegram join URL required (https://t.me/...)",
            },
            422
          );
        }
        nextJoinUrl = joinUrl;
      }

      const nextDisplayOrder =
        body.display_order !== undefined
          ? Math.max(0, Math.min(9999, parseInt(body.display_order, 10) || 0))
          : Number(existing.display_order || 0);
      const nextIsRequired =
        body.is_required !== undefined ? Boolean(body.is_required) : true;
      const nextIsActive =
        body.is_active !== undefined ? Boolean(body.is_active) : Boolean(existing.is_active);

      let nextStatus = existing.campaign_status || "active";
      if (body.status !== undefined) {
        if (!VALID_AD_CAMPAIGN_STATUSES.has(body.status)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_STATUS",
              message: "Status must be one of: draft, active, paused, archived",
            },
            422
          );
        }
        nextStatus = body.status;
      }

      if (nextIsActive) {
        const dup = await ctx.db.get(
          `SELECT id FROM ${p}ad_channels
           WHERE lower(channel_username) = lower(:username)
             AND is_active = 1
             AND id != :id
           LIMIT 1`,
          { ":username": nextUsername, ":id": id }
        );
        if (dup) {
          return ctx.json(
            {
              status: "error",
              code: "CHANNEL_ALREADY_EXISTS",
              message: "An active channel with this username already exists",
            },
            409
          );
        }
      }

      const nowSec = resolveNowSec(ctx);

      try {
        await ctx.db.run(
          `UPDATE ${p}ad_channels
           SET channel_username = :channel_username,
               channel_title = :channel_title,
               join_url = :join_url,
               display_order = :display_order,
               is_active = :is_active,
               updated_at = :now
           WHERE id = :id`,
          {
            ":channel_username": nextUsername,
            ":channel_title": nextTitle,
            ":join_url": nextJoinUrl,
            ":display_order": nextDisplayOrder,
            ":is_active": nextIsActive ? 1 : 0,
            ":now": nowSec,
            ":id": id,
          }
        );
      } catch (err) {
        const msg = String(err?.message || "");
        if (msg.includes("UNIQUE") || msg.includes("uq_ad_channels_username")) {
          return ctx.json(
            {
              status: "error",
              code: "CHANNEL_ALREADY_EXISTS",
              message: "An active channel with this username already exists",
            },
            409
          );
        }
        throw err;
      }

      await ctx.db.run(
        `UPDATE ${p}ad_campaigns
         SET title = :title, status = :status, sort_order = :sort_order, updated_at = :now
         WHERE id = :campaign_id`,
        {
          ":title": nextTitle,
          ":status": nextStatus,
          ":sort_order": nextDisplayOrder,
          ":now": nowSec,
          ":campaign_id": existing.campaign_id,
        }
      );

      const updated = await ctx.db.get(
        `SELECT ch.id, ch.campaign_id, ch.channel_username, ch.channel_title,
                ch.join_url, ch.display_order, ch.is_active,
                ch.created_at, ch.updated_at,
                c.status AS campaign_status, c.title AS campaign_title
         FROM ${p}ad_channels ch
         LEFT JOIN ${p}ad_campaigns c ON c.id = ch.campaign_id
         WHERE ch.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      await recordAdAdminAuditLog(ctx, {
        action: "ad_channel.update",
        targetType: "ad_channel",
        targetId: id,
        details: {
          channel_id: id,
          campaign_id: existing.campaign_id,
          channel_username: nextUsername,
          status: nextStatus,
          is_active: nextIsActive,
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        channel: updated
          ? {
              id: String(updated.id),
              campaign_id: String(updated.campaign_id),
              channel_username: updated.channel_username || "",
              channel_title: updated.channel_title || "",
              join_url: updated.join_url || "",
              display_order: Number(updated.display_order || 0),
              is_required: nextIsRequired,
              is_active: Boolean(updated.is_active),
              status: updated.campaign_status || nextStatus,
              campaign_status: updated.campaign_status || nextStatus,
              campaign_title: updated.campaign_title || nextTitle,
              created_at: Number(updated.created_at || 0),
              updated_at: Number(updated.updated_at || nowSec),
            }
          : null,
      });
    },

    // 4. DELETE /api/admin/advertisements/channels/:id
    async handleAdminDeleteAdChannel(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminDeleteAdChannel");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid channel ID" }, 400);
      }

      const existing = await ctx.db.get(
        `SELECT id, campaign_id, channel_username FROM ${p}ad_channels WHERE id = :id LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad channel not found" }, 404);
      }

      await ctx.db.run(`DELETE FROM ${p}ad_channels WHERE id = :id`, { ":id": id });
      await ctx.db.run(`DELETE FROM ${p}ad_campaigns WHERE id = :campaign_id`, {
        ":campaign_id": existing.campaign_id,
      });

      const nowSec = resolveNowSec(ctx);
      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown",
          ":action": "ad_channel.delete",
          ":target_type": "ad_channel",
          ":target_id": id,
          ":details": JSON.stringify({
            channel_id: id,
            campaign_id: existing.campaign_id,
            channel_username: existing.channel_username,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json({ status: "success", deleted: true });
    },

    // 5. POST /api/admin/advertisements/channels/:id/status
    async handleAdminSetAdChannelStatus(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminSetAdChannelStatus");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid channel ID" }, 400);
      }

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const status = body.status;
      if (!VALID_AD_CAMPAIGN_STATUSES.has(status)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_STATUS",
            message: "Status must be one of: draft, active, paused, archived",
          },
          422
        );
      }

      const existing = await ctx.db.get(
        `SELECT id, campaign_id, channel_username, is_active FROM ${p}ad_channels WHERE id = :id LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad channel not found" }, 404);
      }

      const nowSec = resolveNowSec(ctx);

      if (status === "active") {
        const dup = await ctx.db.get(
          `SELECT id FROM ${p}ad_channels
           WHERE lower(channel_username) = lower(:username)
             AND is_active = 1
             AND id != :id
           LIMIT 1`,
          { ":username": existing.channel_username, ":id": id }
        );
        if (dup) {
          return ctx.json(
            {
              status: "error",
              code: "CHANNEL_ALREADY_EXISTS",
              message: "An active channel with this username already exists",
            },
            409
          );
        }
        await ctx.db.run(
          `UPDATE ${p}ad_channels SET is_active = 1, updated_at = :now WHERE id = :id`,
          { ":now": nowSec, ":id": id }
        );
      }

      await ctx.db.run(
        `UPDATE ${p}ad_campaigns SET status = :status, updated_at = :now WHERE id = :campaign_id`,
        { ":status": status, ":now": nowSec, ":campaign_id": existing.campaign_id }
      );

      const updated = await ctx.db.get(
        `SELECT ch.id, ch.campaign_id, ch.channel_username, ch.channel_title,
                ch.join_url, ch.display_order, ch.is_active,
                ch.created_at, ch.updated_at,
                c.status AS campaign_status, c.title AS campaign_title
         FROM ${p}ad_channels ch
         LEFT JOIN ${p}ad_campaigns c ON c.id = ch.campaign_id
         WHERE ch.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      await recordAdAdminAuditLog(ctx, {
        action: "ad_channel.status",
        targetType: "ad_channel",
        targetId: id,
        details: {
          channel_id: id,
          campaign_id: existing.campaign_id,
          status,
          is_active: updated ? Boolean(updated.is_active) : Boolean(status === "active" ? true : existing.is_active),
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        channel: updated
          ? {
              id: String(updated.id),
              campaign_id: String(updated.campaign_id),
              channel_username: updated.channel_username || "",
              channel_title: updated.channel_title || "",
              join_url: updated.join_url || "",
              display_order: Number(updated.display_order || 0),
              is_required: true,
              is_active: Boolean(updated.is_active),
              status: updated.campaign_status || status,
              campaign_status: updated.campaign_status || status,
              campaign_title: updated.campaign_title || "",
              created_at: Number(updated.created_at || 0),
              updated_at: Number(updated.updated_at || nowSec),
            }
          : null,
      });
    },

    // 6. GET /api/admin/advertisements/popups
    async handleAdminListAdPopups(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminListAdPopups");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const rows = await ctx.db.all(
        `SELECT p.id, p.campaign_id, p.title, p.body_text, p.image_url,
                p.button_label, p.button_url, p.display_order, p.cooldown_seconds, p.is_active,
                p.created_at, p.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_popups p
         LEFT JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         ORDER BY p.display_order ASC, p.created_at DESC`
      );

      const popups = (rows || []).map((row) => ({
        id: String(row.id),
        campaign_id: String(row.campaign_id),
        title: row.title || "",
        body_text: row.body_text || "",
        description: row.body_text || "",
        image_url: row.image_url || null,
        button_label: row.button_label || "",
        button_text: row.button_label || null,
        button_url: row.button_url || null,
        display_order: Number(row.display_order || 0),
        cooldown_seconds: Number(row.cooldown_seconds ?? 86400),
        target_audience: "all",
        show_once: Number(row.cooldown_seconds ?? 86400) > 0,
        is_active: Boolean(row.is_active),
        status: row.campaign_status || "draft",
        campaign_status: row.campaign_status || "draft",
        created_at: Number(row.created_at || 0),
        updated_at: Number(row.updated_at || 0),
      }));

      return ctx.json({ status: "success", popups });
    },

    // 7. POST /api/admin/advertisements/popups
    async handleAdminCreateAdPopup(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminCreateAdPopup");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const title = sanitizeAdPlainText(body.title, 200);
      const rawBodyText = body.body_text !== undefined ? body.body_text : body.description;
      const bodyText = sanitizeAdPlainText(rawBodyText, 2000, { allowNewlines: true });
      const imageUrl = body.image_url ? String(body.image_url).trim() : "";
      const rawButtonLabel = body.button_label !== undefined ? body.button_label : body.button_text;
      const buttonLabel =
        rawButtonLabel !== undefined && rawButtonLabel !== null
          ? sanitizeAdPlainText(rawButtonLabel, 100)
          : "";
      const buttonUrl = body.button_url ? String(body.button_url).trim() : "";
      const displayOrder = Math.max(0, Math.min(9999, parseInt(body.display_order, 10) || 0));
      const cooldownSeconds =
        body.cooldown_seconds !== undefined
          ? Math.max(0, Math.min(2592000, parseInt(body.cooldown_seconds, 10) || 0))
          : body.show_once === false
          ? 0
          : 86400;
      const isActive = body.is_active !== false;
      const status = VALID_AD_CAMPAIGN_STATUSES.has(body.status) ? body.status : "draft";
      const targetAudience = VALID_AD_AUDIENCES.has(body.target_audience) ? body.target_audience : "all";

      if (!title) {
        return ctx.json({ status: "error", code: "TITLE_REQUIRED", message: "Popup title is required" }, 422);
      }
      if (!bodyText) {
        return ctx.json(
          { status: "error", code: "DESCRIPTION_REQUIRED", message: "Popup body/description is required" },
          422
        );
      }
      if (imageUrl && !isValidAdImageUrl(imageUrl)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_IMAGE_URL",
            message:
              "Image URL must be an uploaded ad image path (/api/advertisements/image/<id>) or an HTTPS URL ending with .png, .jpg, .jpeg, .webp, .gif, or .avif",
          },
          422
        );
      }
      if (buttonUrl && !isValidAdButtonUrl(buttonUrl)) {
        return ctx.json(
          { status: "error", code: "INVALID_BUTTON_URL", message: "Button URL must use HTTP/HTTPS" },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const campaignId = generateSafeRandomId("adc_", nowSec);
      const popupId = generateSafeRandomId("adp_", nowSec);
      const createdBy = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";

      await ctx.db.run(
        `INSERT INTO ${p}ad_campaigns (id, type, title, status, sort_order, created_at, updated_at)
         VALUES (:id, 'popup', :title, :status, :sort_order, :now, :now)`,
        {
          ":id": campaignId,
          ":title": title,
          ":status": status,
          ":sort_order": displayOrder,
          ":now": nowSec,
        }
      );

      await ctx.db.run(
        `INSERT INTO ${p}ad_popups (id, campaign_id, title, body_text, button_label, button_url, image_url, display_order, is_active, cooldown_seconds, created_at, updated_at)
         VALUES (:id, :campaign_id, :title, :body_text, :button_label, :button_url, :image_url, :display_order, :is_active, :cooldown_seconds, :now, :now)`,
        {
          ":id": popupId,
          ":campaign_id": campaignId,
          ":title": title,
          ":body_text": bodyText,
          ":button_label": buttonLabel,
          ":button_url": buttonUrl,
          ":image_url": imageUrl,
          ":display_order": displayOrder,
          ":is_active": isActive ? 1 : 0,
          ":cooldown_seconds": cooldownSeconds,
          ":now": nowSec,
        }
      );

      const row = await ctx.db.get(
        `SELECT p.id, p.campaign_id, p.title, p.body_text, p.image_url,
                p.button_label, p.button_url, p.display_order, p.cooldown_seconds, p.is_active,
                p.created_at, p.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_popups p
         LEFT JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         WHERE p.id = :id
         LIMIT 1`,
        { ":id": popupId }
      );

      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": createdBy,
          ":action": "ad_popup.create",
          ":target_type": "ad_popup",
          ":target_id": popupId,
          ":details": JSON.stringify({
            popup_id: popupId,
            campaign_id: campaignId,
            status,
            cooldown_seconds: cooldownSeconds,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json(
        {
          status: "success",
          popup: row
            ? {
                id: String(row.id),
                campaign_id: String(row.campaign_id),
                title: row.title || "",
                body_text: row.body_text || "",
                description: row.body_text || "",
                image_url: row.image_url || null,
                button_label: row.button_label || "",
                button_text: row.button_label || null,
                button_url: row.button_url || null,
                display_order: Number(row.display_order || 0),
                cooldown_seconds: Number(row.cooldown_seconds ?? cooldownSeconds),
                target_audience: targetAudience,
                show_once: Number(row.cooldown_seconds ?? cooldownSeconds) > 0,
                is_active: Boolean(row.is_active),
                status: row.campaign_status || status,
                campaign_status: row.campaign_status || status,
                created_at: Number(row.created_at || nowSec),
                updated_at: Number(row.updated_at || nowSec),
              }
            : null,
        },
        201
      );
    },

    // 8. PUT /api/admin/advertisements/popups/:id
    async handleAdminUpdateAdPopup(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminUpdateAdPopup");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid popup ID" }, 400);
      }

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const existing = await ctx.db.get(
        `SELECT p.id, p.campaign_id, p.title, p.body_text, p.image_url,
                p.button_label, p.button_url, p.display_order, p.cooldown_seconds, p.is_active,
                c.status AS campaign_status
         FROM ${p}ad_popups p
         LEFT JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         WHERE p.id = :id
         LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad popup not found" }, 404);
      }

      let nextTitle = existing.title;
      if (body.title !== undefined) {
        const sanitized = sanitizeAdPlainText(body.title, 200);
        if (!sanitized) {
          return ctx.json({ status: "error", code: "TITLE_REQUIRED", message: "Popup title cannot be empty" }, 422);
        }
        nextTitle = sanitized;
      }

      let nextBodyText = existing.body_text;
      const incomingBody = body.body_text !== undefined ? body.body_text : body.description;
      if (incomingBody !== undefined) {
        const sanitized = sanitizeAdPlainText(incomingBody, 2000, { allowNewlines: true });
        if (!sanitized) {
          return ctx.json(
            { status: "error", code: "DESCRIPTION_REQUIRED", message: "Popup description cannot be empty" },
            422
          );
        }
        nextBodyText = sanitized;
      }

      let nextImageUrl = existing.image_url || "";
      if (body.image_url !== undefined) {
        const imageUrl = body.image_url ? String(body.image_url).trim() : "";
        if (imageUrl && !isValidAdImageUrl(imageUrl)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_IMAGE_URL",
              message:
                "Image URL must be an uploaded ad image path (/api/advertisements/image/<id>) or an HTTPS URL ending with .png, .jpg, .jpeg, .webp, .gif, or .avif",
            },
            422
          );
        }
        nextImageUrl = imageUrl;
      }

      let nextButtonLabel = existing.button_label || "";
      const incomingBtnLabel = body.button_label !== undefined ? body.button_label : body.button_text;
      if (incomingBtnLabel !== undefined) {
        nextButtonLabel = incomingBtnLabel ? sanitizeAdPlainText(incomingBtnLabel, 100) : "";
      }

      let nextButtonUrl = existing.button_url || "";
      if (body.button_url !== undefined) {
        const buttonUrl = body.button_url ? String(body.button_url).trim() : "";
        if (buttonUrl && !isValidAdButtonUrl(buttonUrl)) {
          return ctx.json(
            { status: "error", code: "INVALID_BUTTON_URL", message: "Button URL must use HTTP/HTTPS" },
            422
          );
        }
        nextButtonUrl = buttonUrl;
      }

      let nextTargetAudience = "all";
      if (body.target_audience !== undefined) {
        if (!VALID_AD_AUDIENCES.has(body.target_audience)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_AUDIENCE",
              message: "Target audience must be one of: all, free, premium",
            },
            422
          );
        }
        nextTargetAudience = body.target_audience;
      }

      const nextDisplayOrder =
        body.display_order !== undefined
          ? Math.max(0, Math.min(9999, parseInt(body.display_order, 10) || 0))
          : Number(existing.display_order || 0);
      const nextCooldownSeconds =
        body.cooldown_seconds !== undefined
          ? Math.max(0, Math.min(2592000, parseInt(body.cooldown_seconds, 10) || 0))
          : body.show_once !== undefined
          ? body.show_once
            ? 86400
            : 0
          : Number(existing.cooldown_seconds ?? 86400);
      const nextIsActive =
        body.is_active !== undefined ? Boolean(body.is_active) : Boolean(existing.is_active);

      let nextStatus = existing.campaign_status || "draft";
      if (body.status !== undefined) {
        if (!VALID_AD_CAMPAIGN_STATUSES.has(body.status)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_STATUS",
              message: "Status must be one of: draft, active, paused, archived",
            },
            422
          );
        }
        nextStatus = body.status;
      }

      const nowSec = resolveNowSec(ctx);

      await ctx.db.run(
        `UPDATE ${p}ad_popups
         SET title = :title,
             body_text = :body_text,
             image_url = :image_url,
             button_label = :button_label,
             button_url = :button_url,
             display_order = :display_order,
             cooldown_seconds = :cooldown_seconds,
             is_active = :is_active,
             updated_at = :now
         WHERE id = :id`,
        {
          ":title": nextTitle,
          ":body_text": nextBodyText,
          ":image_url": nextImageUrl,
          ":button_label": nextButtonLabel,
          ":button_url": nextButtonUrl,
          ":display_order": nextDisplayOrder,
          ":cooldown_seconds": nextCooldownSeconds,
          ":is_active": nextIsActive ? 1 : 0,
          ":now": nowSec,
          ":id": id,
        }
      );

      await ctx.db.run(
        `UPDATE ${p}ad_campaigns
         SET title = :title, status = :status, sort_order = :sort_order, updated_at = :now
         WHERE id = :campaign_id`,
        {
          ":title": nextTitle,
          ":status": nextStatus,
          ":sort_order": nextDisplayOrder,
          ":now": nowSec,
          ":campaign_id": existing.campaign_id,
        }
      );

      const updated = await ctx.db.get(
        `SELECT p.id, p.campaign_id, p.title, p.body_text, p.image_url,
                p.button_label, p.button_url, p.display_order, p.cooldown_seconds, p.is_active,
                p.created_at, p.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_popups p
         LEFT JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         WHERE p.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      await recordAdAdminAuditLog(ctx, {
        action: "ad_popup.update",
        targetType: "ad_popup",
        targetId: id,
        details: {
          popup_id: id,
          campaign_id: existing.campaign_id,
          status: nextStatus,
          cooldown_seconds: nextCooldownSeconds,
          is_active: nextIsActive,
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        popup: updated
          ? {
              id: String(updated.id),
              campaign_id: String(updated.campaign_id),
              title: updated.title || "",
              body_text: updated.body_text || "",
              description: updated.body_text || "",
              image_url: updated.image_url || null,
              button_label: updated.button_label || "",
              button_text: updated.button_label || null,
              button_url: updated.button_url || null,
              display_order: Number(updated.display_order || 0),
              cooldown_seconds: Number(updated.cooldown_seconds ?? nextCooldownSeconds),
              target_audience: nextTargetAudience,
              show_once: Number(updated.cooldown_seconds ?? nextCooldownSeconds) > 0,
              is_active: Boolean(updated.is_active),
              status: updated.campaign_status || nextStatus,
              campaign_status: updated.campaign_status || nextStatus,
              created_at: Number(updated.created_at || 0),
              updated_at: Number(updated.updated_at || nowSec),
            }
          : null,
      });
    },

    // 9. DELETE /api/admin/advertisements/popups/:id
    async handleAdminDeleteAdPopup(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminDeleteAdPopup");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid popup ID" }, 400);
      }

      const existing = await ctx.db.get(
        `SELECT id, campaign_id, title FROM ${p}ad_popups WHERE id = :id LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad popup not found" }, 404);
      }

      await ctx.db.run(`DELETE FROM ${p}ad_popups WHERE id = :id`, { ":id": id });
      await ctx.db.run(`DELETE FROM ${p}ad_campaigns WHERE id = :campaign_id`, {
        ":campaign_id": existing.campaign_id,
      });
      await ctx.db.run(
        `DELETE FROM ${p}app_content WHERE id LIKE :pattern`,
        { ":pattern": `adp_shown:%:${id}` }
      );

      const nowSec = resolveNowSec(ctx);
      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown",
          ":action": "ad_popup.delete",
          ":target_type": "ad_popup",
          ":target_id": id,
          ":details": JSON.stringify({
            popup_id: id,
            campaign_id: existing.campaign_id,
            title: existing.title,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json({ status: "success", deleted: true });
    },

    // 10. POST /api/admin/advertisements/popups/:id/status
    async handleAdminSetAdPopupStatus(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminSetAdPopupStatus");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid popup ID" }, 400);
      }

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const status = body.status;
      if (!VALID_AD_CAMPAIGN_STATUSES.has(status)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_STATUS",
            message: "Status must be one of: draft, active, paused, archived",
          },
          422
        );
      }

      const existing = await ctx.db.get(
        `SELECT id, campaign_id FROM ${p}ad_popups WHERE id = :id LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad popup not found" }, 404);
      }

      const nowSec = resolveNowSec(ctx);

      if (status === "active") {
        await ctx.db.run(
          `UPDATE ${p}ad_popups SET is_active = 1, updated_at = :now WHERE id = :id`,
          { ":now": nowSec, ":id": id }
        );
      }

      await ctx.db.run(
        `UPDATE ${p}ad_campaigns SET status = :status, updated_at = :now WHERE id = :campaign_id`,
        { ":status": status, ":now": nowSec, ":campaign_id": existing.campaign_id }
      );

      const updated = await ctx.db.get(
        `SELECT p.id, p.campaign_id, p.title, p.body_text, p.image_url,
                p.button_label, p.button_url, p.display_order, p.cooldown_seconds, p.is_active,
                p.created_at, p.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_popups p
         LEFT JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         WHERE p.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      await recordAdAdminAuditLog(ctx, {
        action: "ad_popup.status",
        targetType: "ad_popup",
        targetId: id,
        details: {
          popup_id: id,
          campaign_id: existing.campaign_id,
          status,
          is_active: updated ? Boolean(updated.is_active) : status === "active",
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        popup: updated
          ? {
              id: String(updated.id),
              campaign_id: String(updated.campaign_id),
              title: updated.title || "",
              body_text: updated.body_text || "",
              description: updated.body_text || "",
              image_url: updated.image_url || null,
              button_label: updated.button_label || "",
              button_text: updated.button_label || null,
              button_url: updated.button_url || null,
              display_order: Number(updated.display_order || 0),
              cooldown_seconds: Number(updated.cooldown_seconds ?? 86400),
              target_audience: "all",
              show_once: Number(updated.cooldown_seconds ?? 86400) > 0,
              is_active: Boolean(updated.is_active),
              status: updated.campaign_status || status,
              campaign_status: updated.campaign_status || status,
              created_at: Number(updated.created_at || 0),
              updated_at: Number(updated.updated_at || nowSec),
            }
          : null,
      });
    },

    // 11. GET /api/admin/advertisements/messages
    async handleAdminListAdMessages(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminListAdMessages");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const rows = await ctx.db.all(
        `SELECT m.id, m.campaign_id, m.title, m.body_text, m.image_url,
                m.button_label, m.button_url, m.destinations, m.target_audience, m.is_active,
                m.last_processed_at, m.broadcast_id, m.created_at, m.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_messages m
         LEFT JOIN ${p}ad_campaigns c ON c.id = m.campaign_id
         ORDER BY m.created_at DESC`
      );

      const messages = (rows || []).map((row) => ({
        id: String(row.id),
        campaign_id: String(row.campaign_id),
        title: row.title || "",
        body_text: row.body_text || "",
        image_url: row.image_url || null,
        button_label: row.button_label || "",
        button_text: row.button_label || null,
        button_url: row.button_url || null,
        destinations: row.destinations || "both",
        target_audience: row.target_audience || "all",
        is_active: Boolean(row.is_active),
        last_processed_at: row.last_processed_at ?? null,
        broadcast_id: row.broadcast_id ?? null,
        status: row.campaign_status || "draft",
        campaign_status: row.campaign_status || "draft",
        created_at: Number(row.created_at || 0),
        updated_at: Number(row.updated_at || 0),
      }));

      return ctx.json({ status: "success", messages });
    },

    // 12. POST /api/admin/advertisements/messages
    async handleAdminCreateAdMessage(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminCreateAdMessage");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const title = sanitizeAdPlainText(body.title, 200);
      const bodyText = sanitizeAdPlainText(body.body_text, 4000, { allowNewlines: true });
      const imageUrl = body.image_url ? String(body.image_url).trim() : "";
      const rawButtonLabel = body.button_label !== undefined ? body.button_label : body.button_text;
      const buttonLabel =
        rawButtonLabel !== undefined && rawButtonLabel !== null
          ? sanitizeAdPlainText(rawButtonLabel, 100)
          : "";
      const buttonUrl = body.button_url ? String(body.button_url).trim() : "";
      const rawDest = body.destinations === "miniapp" ? "mini_app" : body.destinations;
      const destinations = VALID_AD_DESTINATIONS.has(rawDest) ? rawDest : "both";
      const targetAudience = VALID_AD_AUDIENCES.has(body.target_audience) ? body.target_audience : "all";
      const isActive = body.is_active !== false;
      const status = VALID_AD_CAMPAIGN_STATUSES.has(body.status) ? body.status : "draft";

      if (!title) {
        return ctx.json({ status: "error", code: "TITLE_REQUIRED", message: "Message title is required" }, 422);
      }
      if (!bodyText) {
        return ctx.json({ status: "error", code: "BODY_REQUIRED", message: "Message body is required" }, 422);
      }
      if (imageUrl && !isValidAdImageUrl(imageUrl)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_IMAGE_URL",
            message:
              "Image URL must be an uploaded ad image path (/api/advertisements/image/<id>) or an HTTPS URL ending with .png, .jpg, .jpeg, .webp, .gif, or .avif",
          },
          422
        );
      }
      if (buttonUrl && !isValidAdButtonUrl(buttonUrl)) {
        return ctx.json(
          { status: "error", code: "INVALID_BUTTON_URL", message: "Button URL must use HTTP/HTTPS" },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const campaignId = generateSafeRandomId("adc_", nowSec);
      const messageId = generateSafeRandomId("adm_", nowSec);
      const createdBy = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";

      await ctx.db.run(
        `INSERT INTO ${p}ad_campaigns (id, type, title, status, sort_order, created_at, updated_at)
         VALUES (:id, 'message', :title, :status, 0, :now, :now)`,
        {
          ":id": campaignId,
          ":title": title,
          ":status": status,
          ":now": nowSec,
        }
      );

      await ctx.db.run(
        `INSERT INTO ${p}ad_messages (id, campaign_id, title, body_text, button_label, button_url, image_url, destinations, target_audience, is_active, created_at, updated_at)
         VALUES (:id, :campaign_id, :title, :body_text, :button_label, :button_url, :image_url, :destinations, :target_audience, :is_active, :now, :now)`,
        {
          ":id": messageId,
          ":campaign_id": campaignId,
          ":title": title,
          ":body_text": bodyText,
          ":button_label": buttonLabel,
          ":button_url": buttonUrl,
          ":image_url": imageUrl,
          ":destinations": destinations,
          ":target_audience": targetAudience,
          ":is_active": isActive ? 1 : 0,
          ":now": nowSec,
        }
      );

      const row = await ctx.db.get(
        `SELECT m.id, m.campaign_id, m.title, m.body_text, m.image_url,
                m.button_label, m.button_url, m.destinations, m.target_audience, m.is_active,
                m.last_processed_at, m.broadcast_id, m.created_at, m.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_messages m
         LEFT JOIN ${p}ad_campaigns c ON c.id = m.campaign_id
         WHERE m.id = :id
         LIMIT 1`,
        { ":id": messageId }
      );

      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": createdBy,
          ":action": "ad_message.create",
          ":target_type": "ad_message",
          ":target_id": messageId,
          ":details": JSON.stringify({
            message_id: messageId,
            campaign_id: campaignId,
            status,
            destinations,
            target_audience: targetAudience,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json(
        {
          status: "success",
          message: row
            ? {
                id: String(row.id),
                campaign_id: String(row.campaign_id),
                title: row.title || "",
                body_text: row.body_text || "",
                image_url: row.image_url || null,
                button_label: row.button_label || "",
                button_text: row.button_label || null,
                button_url: row.button_url || null,
                destinations: row.destinations || destinations,
                target_audience: row.target_audience || targetAudience,
                is_active: Boolean(row.is_active),
                last_processed_at: row.last_processed_at ?? null,
                broadcast_id: row.broadcast_id ?? null,
                status: row.campaign_status || status,
                campaign_status: row.campaign_status || status,
                created_at: Number(row.created_at || nowSec),
                updated_at: Number(row.updated_at || nowSec),
              }
            : null,
        },
        201
      );
    },

    // 13. PUT /api/admin/advertisements/messages/:id
    async handleAdminUpdateAdMessage(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminUpdateAdMessage");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid message ID" }, 400);
      }

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const existing = await ctx.db.get(
        `SELECT m.id, m.campaign_id, m.title, m.body_text, m.image_url,
                m.button_label, m.button_url, m.destinations, m.target_audience, m.is_active,
                c.status AS campaign_status
         FROM ${p}ad_messages m
         LEFT JOIN ${p}ad_campaigns c ON c.id = m.campaign_id
         WHERE m.id = :id
         LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad message not found" }, 404);
      }

      let nextTitle = existing.title;
      if (body.title !== undefined) {
        const sanitized = sanitizeAdPlainText(body.title, 200);
        if (!sanitized) {
          return ctx.json(
            { status: "error", code: "TITLE_REQUIRED", message: "Message title cannot be empty" },
            422
          );
        }
        nextTitle = sanitized;
      }

      let nextBodyText = existing.body_text;
      if (body.body_text !== undefined) {
        const sanitized = sanitizeAdPlainText(body.body_text, 4000, { allowNewlines: true });
        if (!sanitized) {
          return ctx.json(
            { status: "error", code: "BODY_REQUIRED", message: "Message body cannot be empty" },
            422
          );
        }
        nextBodyText = sanitized;
      }

      let nextImageUrl = existing.image_url || "";
      if (body.image_url !== undefined) {
        const imageUrl = body.image_url ? String(body.image_url).trim() : "";
        if (imageUrl && !isValidAdImageUrl(imageUrl)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_IMAGE_URL",
              message:
                "Image URL must be an uploaded ad image path (/api/advertisements/image/<id>) or an HTTPS URL ending with .png, .jpg, .jpeg, .webp, .gif, or .avif",
            },
            422
          );
        }
        nextImageUrl = imageUrl;
      }

      let nextButtonLabel = existing.button_label || "";
      const incomingBtnLabel = body.button_label !== undefined ? body.button_label : body.button_text;
      if (incomingBtnLabel !== undefined) {
        nextButtonLabel = incomingBtnLabel ? sanitizeAdPlainText(incomingBtnLabel, 100) : "";
      }

      let nextButtonUrl = existing.button_url || "";
      if (body.button_url !== undefined) {
        const buttonUrl = body.button_url ? String(body.button_url).trim() : "";
        if (buttonUrl && !isValidAdButtonUrl(buttonUrl)) {
          return ctx.json(
            { status: "error", code: "INVALID_BUTTON_URL", message: "Button URL must use HTTP/HTTPS" },
            422
          );
        }
        nextButtonUrl = buttonUrl;
      }

      let nextDestinations = existing.destinations || "both";
      if (body.destinations !== undefined) {
        const mappedDest = body.destinations === "miniapp" ? "mini_app" : body.destinations;
        if (!VALID_AD_DESTINATIONS.has(mappedDest)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_DESTINATIONS",
              message: "Destinations must be one of: telegram, mini_app, both",
            },
            422
          );
        }
        nextDestinations = mappedDest;
      }

      let nextTargetAudience = existing.target_audience || "all";
      if (body.target_audience !== undefined) {
        if (!VALID_AD_AUDIENCES.has(body.target_audience)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_AUDIENCE",
              message: "Target audience must be one of: all, free, premium",
            },
            422
          );
        }
        nextTargetAudience = body.target_audience;
      }

      const nextIsActive =
        body.is_active !== undefined ? Boolean(body.is_active) : Boolean(existing.is_active);

      let nextStatus = existing.campaign_status || "draft";
      if (body.status !== undefined) {
        if (!VALID_AD_CAMPAIGN_STATUSES.has(body.status)) {
          return ctx.json(
            {
              status: "error",
              code: "INVALID_STATUS",
              message: "Status must be one of: draft, active, paused, archived",
            },
            422
          );
        }
        nextStatus = body.status;
      }

      const nowSec = resolveNowSec(ctx);

      await ctx.db.run(
        `UPDATE ${p}ad_messages
         SET title = :title,
             body_text = :body_text,
             image_url = :image_url,
             button_label = :button_label,
             button_url = :button_url,
             destinations = :destinations,
             target_audience = :target_audience,
             is_active = :is_active,
             updated_at = :now
         WHERE id = :id`,
        {
          ":title": nextTitle,
          ":body_text": nextBodyText,
          ":image_url": nextImageUrl,
          ":button_label": nextButtonLabel,
          ":button_url": nextButtonUrl,
          ":destinations": nextDestinations,
          ":target_audience": nextTargetAudience,
          ":is_active": nextIsActive ? 1 : 0,
          ":now": nowSec,
          ":id": id,
        }
      );

      await ctx.db.run(
        `UPDATE ${p}ad_campaigns
         SET title = :title, status = :status, updated_at = :now
         WHERE id = :campaign_id`,
        {
          ":title": nextTitle,
          ":status": nextStatus,
          ":now": nowSec,
          ":campaign_id": existing.campaign_id,
        }
      );

      const updated = await ctx.db.get(
        `SELECT m.id, m.campaign_id, m.title, m.body_text, m.image_url,
                m.button_label, m.button_url, m.destinations, m.target_audience, m.is_active,
                m.last_processed_at, m.broadcast_id, m.created_at, m.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_messages m
         LEFT JOIN ${p}ad_campaigns c ON c.id = m.campaign_id
         WHERE m.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      await recordAdAdminAuditLog(ctx, {
        action: "ad_message.update",
        targetType: "ad_message",
        targetId: id,
        details: {
          message_id: id,
          campaign_id: existing.campaign_id,
          status: nextStatus,
          destinations: nextDestinations,
          target_audience: nextTargetAudience,
          is_active: nextIsActive,
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        message: updated
          ? {
              id: String(updated.id),
              campaign_id: String(updated.campaign_id),
              title: updated.title || "",
              body_text: updated.body_text || "",
              image_url: updated.image_url || null,
              button_label: updated.button_label || "",
              button_text: updated.button_label || null,
              button_url: updated.button_url || null,
              destinations: updated.destinations || nextDestinations,
              target_audience: updated.target_audience || nextTargetAudience,
              is_active: Boolean(updated.is_active),
              last_processed_at: updated.last_processed_at ?? null,
              broadcast_id: updated.broadcast_id ?? null,
              status: updated.campaign_status || nextStatus,
              campaign_status: updated.campaign_status || nextStatus,
              created_at: Number(updated.created_at || 0),
              updated_at: Number(updated.updated_at || nowSec),
            }
          : null,
      });
    },

    // 14. DELETE /api/admin/advertisements/messages/:id
    async handleAdminDeleteAdMessage(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminDeleteAdMessage");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid message ID" }, 400);
      }

      const existing = await ctx.db.get(
        `SELECT id, campaign_id, title FROM ${p}ad_messages WHERE id = :id LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad message not found" }, 404);
      }

      await ctx.db.run(`DELETE FROM ${p}ad_messages WHERE id = :id`, { ":id": id });
      await ctx.db.run(`DELETE FROM ${p}ad_campaigns WHERE id = :campaign_id`, {
        ":campaign_id": existing.campaign_id,
      });

      const nowSec = resolveNowSec(ctx);
      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown",
          ":action": "ad_message.delete",
          ":target_type": "ad_message",
          ":target_id": id,
          ":details": JSON.stringify({
            message_id: id,
            campaign_id: existing.campaign_id,
            title: existing.title,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json({ status: "success", deleted: true });
    },

    // 15. POST /api/admin/advertisements/messages/:id/status
    async handleAdminSetAdMessageStatus(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminSetAdMessageStatus");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid message ID" }, 400);
      }

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const status = body.status;
      if (!VALID_AD_CAMPAIGN_STATUSES.has(status)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_STATUS",
            message: "Status must be one of: draft, active, paused, archived",
          },
          422
        );
      }

      const existing = await ctx.db.get(
        `SELECT id, campaign_id FROM ${p}ad_messages WHERE id = :id LIMIT 1`,
        { ":id": id }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad message not found" }, 404);
      }

      const nowSec = resolveNowSec(ctx);

      if (status === "active") {
        await ctx.db.run(
          `UPDATE ${p}ad_messages SET is_active = 1, updated_at = :now WHERE id = :id`,
          { ":now": nowSec, ":id": id }
        );
      }

      await ctx.db.run(
        `UPDATE ${p}ad_campaigns SET status = :status, updated_at = :now WHERE id = :campaign_id`,
        { ":status": status, ":now": nowSec, ":campaign_id": existing.campaign_id }
      );

      const updated = await ctx.db.get(
        `SELECT m.id, m.campaign_id, m.title, m.body_text, m.image_url,
                m.button_label, m.button_url, m.destinations, m.target_audience, m.is_active,
                m.last_processed_at, m.broadcast_id, m.created_at, m.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_messages m
         LEFT JOIN ${p}ad_campaigns c ON c.id = m.campaign_id
         WHERE m.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      await recordAdAdminAuditLog(ctx, {
        action: "ad_message.status",
        targetType: "ad_message",
        targetId: id,
        details: {
          message_id: id,
          campaign_id: existing.campaign_id,
          status,
          is_active: updated ? Boolean(updated.is_active) : status === "active",
        },
        nowSec,
      });

      return ctx.json({
        status: "success",
        message: updated
          ? {
              id: String(updated.id),
              campaign_id: String(updated.campaign_id),
              title: updated.title || "",
              body_text: updated.body_text || "",
              image_url: updated.image_url || null,
              button_label: updated.button_label || "",
              button_text: updated.button_label || null,
              button_url: updated.button_url || null,
              destinations: updated.destinations || "both",
              target_audience: updated.target_audience || "all",
              is_active: Boolean(updated.is_active),
              last_processed_at: updated.last_processed_at ?? null,
              broadcast_id: updated.broadcast_id ?? null,
              status: updated.campaign_status || status,
              campaign_status: updated.campaign_status || status,
              created_at: Number(updated.created_at || 0),
              updated_at: Number(updated.updated_at || nowSec),
            }
          : null,
      });
    },

    // 16. POST /api/admin/advertisements/messages/:id/send
    async handleAdminSendAdMessage(ctx, rawId) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminSendAdMessage");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const id = String(rawId || "").trim();
      if (!isValidAdEntityId(id)) {
        return ctx.json({ status: "error", code: "INVALID_ID", message: "Invalid message ID" }, 400);
      }

      const row = await ctx.db.get(
        `SELECT m.id, m.campaign_id, m.title, m.body_text, m.image_url,
                m.button_label, m.button_url, m.destinations, m.target_audience, m.is_active,
                m.last_processed_at, m.created_at, m.updated_at,
                c.status AS campaign_status
         FROM ${p}ad_messages m
         LEFT JOIN ${p}ad_campaigns c ON c.id = m.campaign_id
         WHERE m.id = :id
         LIMIT 1`,
        { ":id": id }
      );

      if (!row) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Ad message not found" }, 404);
      }

      if (row.campaign_status !== "active" || !Boolean(row.is_active)) {
        return ctx.json(
          {
            status: "error",
            code: "CAMPAIGN_NOT_ACTIVE",
            message: "Campaign must be active before sending",
          },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const cutoffSec = nowSec - AD_MESSAGE_DELIVERY_COOLDOWN_SEC;
      const prevLastProcessedAt =
        row.last_processed_at !== null && row.last_processed_at !== undefined
          ? Number(row.last_processed_at)
          : null;

      const claimRes = await ctx.db.run(
        `UPDATE ${p}ad_messages
         SET last_processed_at = :now, updated_at = :now
         WHERE id = :id
           AND (last_processed_at IS NULL OR last_processed_at <= :cutoff)`,
        {
          ":now": nowSec,
          ":id": id,
          ":cutoff": cutoffSec,
        }
      );

      if (Number(claimRes?.rowsAffected ?? claimRes?.changes ?? 0) === 0) {
        return ctx.json(
          {
            status: "error",
            code: "CAMPAIGN_RECENTLY_SENT",
            message: `This message campaign was already sent or is currently being processed. Please wait ${Math.ceil(AD_MESSAGE_DELIVERY_COOLDOWN_SEC / 60)} minutes before resending.`,
            retry_after_seconds: AD_MESSAGE_DELIVERY_COOLDOWN_SEC,
          },
          409
        );
      }

      const releaseDeliveryClaim = async () => {
        await ctx.db.run(
          `UPDATE ${p}ad_messages
           SET last_processed_at = :prev, updated_at = :now
           WHERE id = :id AND last_processed_at = :claimed`,
          {
            ":prev": prevLastProcessedAt,
            ":now": resolveNowSec(ctx),
            ":id": id,
            ":claimed": nowSec,
          }
        );
      };

      const destinations = row.destinations || "both";
      const wantTelegram = destinations === "telegram" || destinations === "both";
      const wantMiniApp =
        destinations === "mini_app" || destinations === "miniapp" || destinations === "both";
      const audience = VALID_AD_AUDIENCES.has(row.target_audience) ? row.target_audience : "all";

      let delivered = 0;
      let skipped = 0;
      let failed = 0;
      let totalEligible = 0;
      let skippedNotPremium = 0;
      let skippedPromotionsNone = 0;
      let skippedChannelMismatch = 0;
      let deliveredTelegram = 0;
      let deliveredMiniapp = 0;

      const originBase = String(webAppUrl || "https://app8755978320.tgcloud.ai").replace(/\/$/, "");
      let resolvedImageUrl = row.image_url || null;
      if (resolvedImageUrl && resolvedImageUrl.startsWith("/")) {
        resolvedImageUrl = `${originBase}${resolvedImageUrl}`;
      }

      const btnLabel = row.button_label || null;
      const btnUrl = row.button_url || null;

      const adMetadata = {
        ad_message_id: String(row.id),
        campaign_id: String(row.campaign_id),
        image_url: row.image_url || null,
        button_label: btnLabel,
        button_text: btnLabel,
        button_url: btnUrl,
      };
      const metadataStr = JSON.stringify(adMetadata);

      const telegramExtra = { parse_mode: "HTML" };
      if (resolvedImageUrl) {
        telegramExtra.photoUrl = resolvedImageUrl;
        telegramExtra.photo = resolvedImageUrl;
      }
      if (btnLabel && btnUrl) {
        telegramExtra.buttonText = btnLabel;
        telegramExtra.buttonUrl = btnUrl;
        telegramExtra.reply_markup = {
          inline_keyboard: [[{ text: btnLabel, url: btnUrl }]],
        };
      }

      const BATCH_SIZE = 500;
      let offset = 0;

      try {
        while (true) {
          const users = await ctx.db.all(
            `SELECT u.telegram_id,
                    mu.membership_status AS m_status,
                    mu.membership_level AS m_level,
                    mu.expire_at AS m_expire_at
             FROM ${p}users u
             LEFT JOIN ${p}membership_users mu ON mu.telegram_id = u.telegram_id
             WHERE u.channel_joined = 1
               AND NOT EXISTS (
                 SELECT 1 FROM ${p}deleted_users d WHERE d.telegram_id = u.telegram_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM ${p}app_content ac
                 WHERE ac.id = ('claim:acct_del:' || u.telegram_id)
                   AND (
                     UPPER(ac.title) IN ('IN_PROGRESS', 'LOCKED')
                     OR (
                       json_valid(ac.sections) = 1
                       AND json_extract(ac.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
                     )
                   )
               )
             ORDER BY u.telegram_id ASC
             LIMIT :limit OFFSET :offset`,
            { ":limit": BATCH_SIZE, ":offset": offset }
          );

          if (!users || users.length === 0) break;

          const audienceFiltered = [];
          for (const u of users) {
            const uid = String(u.telegram_id || "").trim();
            if (!uid) continue;
            const statusUpper = String(u.m_status || "").toUpperCase();
            const levelUpper = String(u.m_level || "").toUpperCase();
            const isApproved = statusUpper === "APPROVED" || statusUpper === "ACTIVE";
            const isPremiumLevel =
              levelUpper === "VIP" || levelUpper === "PREMIUM" || levelUpper === "ELITE";
            const expireAtNum =
              u.m_expire_at !== null && u.m_expire_at !== undefined && u.m_expire_at !== ""
                ? Number(u.m_expire_at)
                : null;
            const notExpired =
              expireAtNum === null || (Number.isFinite(expireAtNum) && expireAtNum > nowSec);
            const isPrem = Boolean(isApproved && isPremiumLevel && notExpired);

            if (audience === "premium" && !isPrem) continue;
            if (audience === "free" && isPrem) continue;
            audienceFiltered.push({ uid, isPrem });
          }

          totalEligible += audienceFiltered.length;

          const prefMap = new Map();
          if (audienceFiltered.length > 0) {
            const bindParams = {};
            const placeholders = audienceFiltered.map((item, idx) => {
              const key = `:u${idx}`;
              bindParams[key] = item.uid;
              return key;
            });
            const prefRows = await ctx.db.all(
              `SELECT user_id, ch_promotions
               FROM ${p}notification_settings
               WHERE user_id IN (${placeholders.join(",")})`,
              bindParams
            );
            for (const pr of prefRows || []) {
              prefMap.set(String(pr.user_id), pr.ch_promotions);
            }
          }

          for (const { uid, isPrem } of audienceFiltered) {
            try {
              const storedPref = isPrem ? prefMap.get(uid) || "none" : "none";
              const effectivePref =
                !isPrem && (audience === "free" || audience === "all")
                  ? destinations
                  : storedPref;

              if (effectivePref === "none") {
                skipped++;
                if (!isPrem) {
                  skippedNotPremium++;
                } else {
                  skippedPromotionsNone++;
                }
                continue;
              }

              const deliverTelegram =
                wantTelegram && (effectivePref === "telegram" || effectivePref === "both");
              const deliverMiniApp =
                wantMiniApp &&
                (effectivePref === "mini_app" ||
                  effectivePref === "miniapp" ||
                  effectivePref === "both");

              if (!deliverTelegram && !deliverMiniApp) {
                skipped++;
                skippedChannelMismatch++;
                continue;
              }

              let userDeliveredAny = false;

              if (deliverMiniApp) {
                const notifId = generateSafeRandomId("ntf_ad_", nowSec);
                const insNotif = await ctx.db.run(
                  `INSERT INTO ${p}notifications (id, user_id, category, type, priority, title, message, metadata, read_status, created_at)
                   SELECT :id, :uid, 'promotions', 'promotion', 'high', :title, :msg, :meta, 0, :now
                   WHERE NOT EXISTS (SELECT 1 FROM ${p}deleted_users WHERE telegram_id = :uid)
                     AND NOT EXISTS (
                       SELECT 1 FROM ${p}app_content ac
                       WHERE ac.id = ('claim:acct_del:' || :uid)
                         AND (
                           UPPER(ac.title) IN ('IN_PROGRESS', 'LOCKED')
                           OR (
                             json_valid(ac.sections) = 1
                             AND json_extract(ac.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
                           )
                         )
                     )`,
                  {
                    ":id": notifId,
                    ":uid": uid,
                    ":title": row.title,
                    ":msg": row.body_text,
                    ":meta": metadataStr,
                    ":now": nowSec,
                  }
                );
                if (Number(insNotif?.rowsAffected ?? insNotif?.changes ?? 0) > 0) {
                  deliveredMiniapp++;
                  userDeliveredAny = true;
                }
              }

              if (deliverTelegram) {
                const payloadStr = JSON.stringify({
                  type: "promotion",
                  category: "promotions",
                  title: row.title,
                  message: row.body_text,
                  metadata: adMetadata,
                  telegramExtra,
                });
                const insQueue = await ctx.db.run(
                  `INSERT OR IGNORE INTO ${p}notification_queue (notification_id, user_id, channel, priority, payload, status, attempts, max_attempts, created_at)
                   SELECT :notif_id, :uid, 'telegram', 'high', :payload, 'pending', 0, 3, :now
                   WHERE NOT EXISTS (SELECT 1 FROM ${p}deleted_users WHERE telegram_id = :uid)
                     AND NOT EXISTS (
                       SELECT 1 FROM ${p}app_content ac
                       WHERE ac.id = ('claim:acct_del:' || :uid)
                         AND (
                           UPPER(ac.title) IN ('IN_PROGRESS', 'LOCKED')
                           OR (
                             json_valid(ac.sections) = 1
                             AND json_extract(ac.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
                           )
                         )
                     )`,
                  {
                    ":uid": uid,
                    ":notif_id": `ad_msg_${row.id}_${nowSec}_${uid}`,
                    ":payload": payloadStr,
                    ":now": nowSec,
                  }
                );
                if (Number(insQueue?.rowsAffected ?? insQueue?.changes ?? 0) > 0) {
                  deliveredTelegram++;
                  userDeliveredAny = true;
                }
              }

              if (userDeliveredAny) {
                delivered++;
              } else {
                skipped++;
              }
            } catch {
              failed++;
            }
          }

          if (users.length < BATCH_SIZE) break;
          offset += BATCH_SIZE;
        }
      } catch (err) {
        await releaseDeliveryClaim().catch(() => {});
        throw err;
      }

      let claimReleased = false;
      if (delivered === 0) {
        await releaseDeliveryClaim().catch(() => {});
        claimReleased = true;
      }

      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown",
          ":action": "ad_message.send",
          ":target_type": "ad_message",
          ":target_id": id,
          ":details": JSON.stringify({
            message_id: id,
            campaign_id: row.campaign_id,
            delivered,
            skipped,
            failed,
            total_eligible: totalEligible,
            claim_released: claimReleased,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json({
        status: "success",
        delivered,
        skipped,
        failed,
        total_eligible: totalEligible,
        skipped_not_premium: skippedNotPremium,
        skipped_promotions_none: skippedPromotionsNone,
        skipped_channel_mismatch: skippedChannelMismatch,
        skipped_no_channel: skippedChannelMismatch,
        delivered_telegram: deliveredTelegram,
        delivered_miniapp: deliveredMiniapp,
        claim_released: claimReleased,
      });
    },

    // 17. POST /api/admin/advertisements/upload-image
    async handleAdminUploadAdImage(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "handleAdminUploadAdImage");
      const permErr = await enforceRewardPurchasePermission(ctx, "ads.manage");
      if (permErr) return permErr;

      const body = safeParseBody(ctx);
      if (!body) {
        return ctx.json({ status: "error", code: "INVALID_JSON_BODY", message: "Invalid JSON body" }, 400);
      }

      const rawDataUri = typeof body.data_uri === "string"
        ? body.data_uri.trim()
        : typeof body.image === "string"
        ? body.image.trim()
        : "";
      const explicitContentType =
        typeof body.content_type === "string" ? body.content_type.trim().toLowerCase() : "";

      if (!rawDataUri) {
        return ctx.json(
          { status: "error", code: "IMAGE_REQUIRED", message: "Image data_uri is required" },
          422
        );
      }

      const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(rawDataUri);
      if (!match) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_IMAGE_FORMAT",
            message: "Image must be a valid base64 data URI",
          },
          422
        );
      }

      const mimeType = match[1].trim().toLowerCase();
      const base64Payload = match[2].replace(/[\r\n]/g, "");

      if (explicitContentType && explicitContentType !== mimeType) {
        return ctx.json(
          {
            status: "error",
            code: "CONTENT_TYPE_MISMATCH",
            message: "content_type does not match data_uri MIME type",
          },
          422
        );
      }

      if (!ALLOWED_AD_UPLOAD_MIME_TYPES.has(mimeType)) {
        return ctx.json(
          {
            status: "error",
            code: "UNSUPPORTED_IMAGE_TYPE",
            message: "Allowed image types: PNG, JPEG, WebP, GIF, AVIF",
          },
          422
        );
      }

      if (
        !base64Payload ||
        base64Payload.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(base64Payload)
      ) {
        return ctx.json(
          { status: "error", code: "INVALID_IMAGE_CONTENT", message: "Invalid base64 encoding" },
          422
        );
      }

      const paddingLen = base64Payload.endsWith("==") ? 2 : base64Payload.endsWith("=") ? 1 : 0;
      const decodedByteLen = Math.floor((base64Payload.length * 3) / 4) - paddingLen;
      if (decodedByteLen <= 0) {
        return ctx.json(
          { status: "error", code: "INVALID_IMAGE_CONTENT", message: "Invalid base64 image content" },
          422
        );
      }
      if (decodedByteLen > MAX_IMAGE_BINARY_BYTES) {
        return ctx.json(
          { status: "error", code: "IMAGE_TOO_LARGE", message: "Image size must not exceed 500 KB" },
          422
        );
      }

      let bytes;
      try {
        const binStr = atob(base64Payload);
        bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }
      } catch {
        return ctx.json(
          { status: "error", code: "INVALID_IMAGE_CONTENT", message: "Invalid base64 image content" },
          422
        );
      }

      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BINARY_BYTES) {
        return ctx.json(
          { status: "error", code: "IMAGE_TOO_LARGE", message: "Image size must not exceed 500 KB" },
          422
        );
      }

      if (!verifyAdImageMagicBytes(mimeType, bytes)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_IMAGE_CONTENT",
            message: "Image binary signature does not match declared MIME type",
          },
          422
        );
      }

      const nowSec = resolveNowSec(ctx);
      const imgId = generateSafeRandomId("img_", nowSec);

      await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, updated_at)
         VALUES (:id, :title, :sections, :now)`,
        {
          ":id": `adimg:${imgId}`,
          ":title": mimeType,
          ":sections": base64Payload,
          ":now": nowSec,
        }
      );

      const imageUrl = `/api/advertisements/image/${imgId}`;

      await ctx.db.run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
        {
          ":admin_id": sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown",
          ":action": "ad_image.upload",
          ":target_type": "ad_image",
          ":target_id": imgId,
          ":details": JSON.stringify({
            image_id: imgId,
            content_type: mimeType,
            size_bytes: bytes.byteLength,
          }),
          ":ip": extractClientIp(ctx?.headers),
          ":created_at": nowSec,
        }
      );

      return ctx.json(
        {
          status: "success",
          image_id: imgId,
          image_url: imageUrl,
          url: imageUrl,
          content_type: mimeType,
          size_bytes: bytes.byteLength,
        },
        201
      );
    },
  };
}
