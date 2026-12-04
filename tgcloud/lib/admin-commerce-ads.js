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
    host === "metadata.google.internal" ||
    host === "host.docker.internal"
  ) {
    return true;
  }
  if (isIpv4OrNumericHost(host)) return true;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(host)) {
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

  return { normalized: s, scheme, host: host.toLowerCase() };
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
  };
}
