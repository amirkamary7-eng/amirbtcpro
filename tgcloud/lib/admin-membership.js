// ============================================================================
// Sub-batch 2B — Admin Membership Endpoints (`tgcloud/lib/admin-membership.js`)
// ============================================================================
// Implements all 22 Admin Membership routes for Telegram Serverless:
//   1. GET  /api/admin/membership/stats
//   2. GET  /api/admin/membership/requests
//   3. GET  /api/admin/membership/requests/export
//   4. GET  /api/admin/membership/request/:id
//   5. POST /api/admin/membership/approve
//   6. POST /api/admin/membership/reject
//   7. POST /api/admin/membership/suspend
//   8. POST /api/admin/membership/reactivate
//   9. POST /api/admin/membership/requests/bulk-approve
//  10. POST /api/admin/membership/requests/bulk-reject
//  11. GET  /api/admin/membership/users
//  12. GET  /api/admin/membership/users/export
//  13. GET  /api/admin/membership/users/:telegramId
//  14. POST /api/admin/membership/users/suspend
//  15. POST /api/admin/membership/users/reactivate
//  16. POST /api/admin/membership/users/expire
//  17. POST /api/admin/membership/users/set-level
//  18. GET  /api/admin/membership/logs
//  19. GET  /api/admin/membership/logs/export
//  20. GET  /api/admin/membership/requirements
//  21. POST /api/admin/membership/requirements
//  22. POST /api/admin/membership/requirements/activate
//
// Security & Runtime Invariants:
// - Pure V8 isolate compatibility (zero Node.js built-ins, zero process.env,
//   zero Buffer, zero npm packages, zero global URL/URLSearchParams).
// - Enforces `assertPublicDbProxyEnforced(ctx.db)` on every handler.
// - Parameterized SQL queries only (`:param` bindings).
// - Enforces R33 account deletion tombstones (`deleted_users`) and maintenance
//   fences on all user-targeted membership mutations.
// - Enforces SEC-08 scheme allowlist (`http:` / `https:`) on `exchange_register_url`
//   and control-character stripping on all input strings.
// - Enforces state machine (`ALLOWED_TRANSITIONS`) on all status transitions.
// - Emits UTF-8 BOM (`\ufeff`) + CSV formula neutralization + strict security
//   headers (`no-store, no-cache, must-revalidate`, `nosniff`) on CSV exports.
// ============================================================================

import { assertPublicDbProxyEnforced } from "./security-boundary.js";
import { sanitizeSec08Text } from "./admin-core.js";
import { enqueueNotification } from "./s2s-queue.js";

export const VALID_MEMBERSHIP_LEVELS = Object.freeze([
  "FREE",
  "VIP",
  "PREMIUM",
  "ELITE",
]);

export const VALID_MEMBERSHIP_STATUSES = Object.freeze([
  "INACTIVE",
  "PENDING",
  "APPROVED",
  "REJECTED",
  "SUSPENDED",
  "EXPIRED",
]);

export const ALLOWED_MEMBERSHIP_TRANSITIONS = Object.freeze({
  INACTIVE: Object.freeze(["PENDING"]),
  PENDING: Object.freeze(["APPROVED", "REJECTED"]),
  APPROVED: Object.freeze(["SUSPENDED", "EXPIRED"]),
  REJECTED: Object.freeze(["PENDING"]),
  SUSPENDED: Object.freeze(["APPROVED"]),
  EXPIRED: Object.freeze(["PENDING"]),
});

const MAX_PAGE_SIZE = 20;
const EXCHANGE_REGISTER_URL_MAX_LENGTH = 2048;

export function canMembershipTransition(fromStatus, toStatus) {
  const from = String(fromStatus || "INACTIVE").toUpperCase();
  const normalizedFrom = from === "NONE" ? "INACTIVE" : from;
  const to = String(toStatus || "").toUpperCase();
  const allowed = ALLOWED_MEMBERSHIP_TRANSITIONS[normalizedFrom] || [];
  return allowed.includes(to);
}

/**
 * SEC-08: Strict allowlist for `exchange_register_url` (write & read paths).
 * Allows only absolute `http://` or `https://` URLs with valid authority/host,
 * max 2048 chars, no control chars, no whitespace, no userinfo (`@`), no backslashes.
 * Pure regex/string parser — zero global `new URL()` dependency for V8 isolate safety.
 */
export function isValidExchangeRegisterUrl(rawUrl) {
  if (rawUrl === null || rawUrl === undefined) return false;
  const s = String(rawUrl).trim();
  if (!s || s.length > EXCHANGE_REGISTER_URL_MAX_LENGTH) return false;
  if (/[\x00-\x1f\x7f\s\\]/.test(s)) return false;
  const match = /^(https?):\/\/([^\/?#]+)([\/?#].*)?$/i.exec(s);
  if (!match) return false;
  const authority = match[2];
  if (!authority || authority.includes("@")) return false;
  const host = authority.replace(/:\d+$/, "");
  if (!host) return false;
  if (
    host !== "localhost" &&
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(host)
  ) {
    return false;
  }
  return true;
}

export function sanitizeExchangeRegisterUrl(rawUrl) {
  if (!isValidExchangeRegisterUrl(rawUrl)) return null;
  return String(rawUrl).trim();
}

function parseTimestampSec(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const s = String(val).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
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

function escapeSqlLikePattern(rawSearch) {
  return String(rawSearch || "")
    .toLowerCase()
    .replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseMembershipPagination(query, maxPageSize = MAX_PAGE_SIZE) {
  const rawPage = parseInt(query?.get("page") || "1", 10);
  const rawPageSize = parseInt(query?.get("pageSize") || query?.get("limit") || "20", 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const pageSize = Number.isFinite(rawPageSize) && rawPageSize >= 1
    ? Math.min(maxPageSize, rawPageSize)
    : Math.min(maxPageSize, 20);
  const searchRaw = query?.get("search");
  const search = searchRaw ? sanitizeSec08Text(searchRaw, { maxLength: 128 }) : undefined;
  const sort = sanitizeSec08Text(query?.get("sort") || "newest", { maxLength: 32 }) || "newest";
  return { page, pageSize, offset: (page - 1) * pageSize, search: search || undefined, sort };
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
  const s = String(val);
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  const escaped = neutralized.replace(/"/g, '""');
  return /[",\r\n]/.test(escaped) ? `"${escaped}"` : escaped;
}

function formatUtcDateYmd(sec) {
  const d = new Date(Number(sec) * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function createAdminMembershipHandlers({
  privilegedGateway,
  apiClient = null,
  webAppUrl = "",
  prefix = "",
  nowMs = null,
}) {
  void privilegedGateway;
  const p = prefix || "";

  function resolveNowSec(ctx) {
    const ms = ctx?.nowMs ?? (typeof nowMs === "function" ? nowMs() : nowMs) ?? Date.now();
    return Math.floor(Number(ms) / 1000);
  }

  function buildCsvResponse(ctx, csvContent, filename) {
    return ctx.binary(csvContent, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": "*",
    });
  }

  async function isUserTombstonedOrFenced(db, telegramId, nowSec) {
    const uid = String(telegramId ?? "").trim();
    if (!uid) return { blocked: true, reason: "INVALID_USER_ID" };

    const tombstone = await db.get(
      `SELECT telegram_id, cooldown_until FROM ${p}deleted_users WHERE telegram_id = :uid LIMIT 1`,
      { ":uid": uid }
    );
    if (tombstone && tombstone.telegram_id) {
      return { blocked: true, reason: "USER_TOMBSTONED" };
    }

    const activeDelClaim = await db
      .get(
        `SELECT title, sections FROM ${p}app_content WHERE id = :cid LIMIT 1`,
        { ":cid": `claim:acct_del:${uid}` }
      )
      .catch(() => null);
    if (activeDelClaim) {
      const parsed = safeParseJsonObject(activeDelClaim.sections, {});
      const state = String(parsed.state || "").toUpperCase();
      const leaseUntil = Number(parsed.lease_until || 0);
      const isLocked =
        String(activeDelClaim.title || "").toUpperCase() === "LOCKED" ||
        ["PENDING", "BURNED", "ARCHIVED"].includes(state);
      if (isLocked && (!leaseUntil || leaseUntil > nowSec)) {
        return { blocked: true, reason: "ACCOUNT_DELETION_IN_PROGRESS" };
      }
    }

    const maintLock = await db
      .get(
        `SELECT title, sections FROM ${p}app_content WHERE id = 'ledger_maintenance_lock' LIMIT 1`
      )
      .catch(() => null);
    if (maintLock && String(maintLock.title || "").toUpperCase() === "LOCKED") {
      const parsed = safeParseJsonObject(maintLock.sections, {});
      const expiresAt = Number(parsed.expires_at || 0);
      if (!expiresAt || expiresAt > nowSec) {
        return { blocked: true, reason: "MAINTENANCE_LOCKED" };
      }
    }

    return { blocked: false, reason: null };
  }

  async function recordMembershipAudit(
    db,
    {
      adminId,
      adminUsername = null,
      targetTelegramId = null,
      requestId = null,
      action,
      levelBefore = null,
      levelAfter = null,
      statusBefore = null,
      statusAfter = null,
      detail = null,
      ip = null,
      requirementId = null,
      nowSec,
    }
  ) {
    const ts = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);
    const id = `mal_${String(adminId || "sys")}_${ts}_${Math.random().toString(36).slice(2, 9)}`;
    await db.run(
      `INSERT INTO ${p}membership_audit_logs
         (id, admin_id, admin_username, target_telegram_id, request_id, action,
          level_before, level_after, status_before, status_after, detail, ip, requirement_id, created_at)
       VALUES
         (:id, :admin_id, :admin_username, :target_tg, :req_id, :action,
          :l_before, :l_after, :s_before, :s_after, :detail, :ip, :req_ref, :now)`,
      {
        ":id": id,
        ":admin_id": sanitizeSec08Text(adminId, { maxLength: 64 }) || "system",
        ":admin_username": adminUsername ? sanitizeSec08Text(adminUsername, { maxLength: 64 }) : null,
        ":target_tg": targetTelegramId ? sanitizeSec08Text(targetTelegramId, { maxLength: 64 }) : null,
        ":req_id": requestId ? sanitizeSec08Text(requestId, { maxLength: 128 }) : null,
        ":action": sanitizeSec08Text(action, { maxLength: 64 }) || "ACTION",
        ":l_before": levelBefore ? sanitizeSec08Text(levelBefore, { maxLength: 32 }) : null,
        ":l_after": levelAfter ? sanitizeSec08Text(levelAfter, { maxLength: 32 }) : null,
        ":s_before": statusBefore ? sanitizeSec08Text(statusBefore, { maxLength: 32 }) : null,
        ":s_after": statusAfter ? sanitizeSec08Text(statusAfter, { maxLength: 32 }) : null,
        ":detail": detail !== null && detail !== undefined ? sanitizeSec08Text(String(detail), { maxLength: 1000 }) : null,
        ":ip": ip ? sanitizeSec08Text(ip, { maxLength: 64 }) : null,
        ":req_ref": requirementId ? sanitizeSec08Text(requirementId, { maxLength: 128 }) : null,
        ":now": ts,
      }
    );

    await db
      .run(
        `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
         VALUES (:admin_id, :action, 'membership', :target_id, :details, :ip, :now)`,
        {
          ":admin_id": sanitizeSec08Text(adminId, { maxLength: 64 }) || "system",
          ":action": `membership_${String(action || "").toLowerCase()}`,
          ":target_id": targetTelegramId || requestId || requirementId || null,
          ":details": JSON.stringify({
            request_id: requestId,
            target_telegram_id: targetTelegramId,
            level_before: levelBefore,
            level_after: levelAfter,
            status_before: statusBefore,
            status_after: statusAfter,
            detail,
          }),
          ":ip": ip || null,
          ":now": ts,
        }
      )
      .catch(() => {});
  }

  async function dispatchPremiumWelcomeNotification(db, { telegramId, level = "VIP", nowSec }) {
    const uid = String(telegramId || "").trim();
    if (!uid) return;
    const dedupKey = `premium_${uid}`;
    const levelLabel = { VIP: "VIP", PREMIUM: "Premium", ELITE: "Elite" }[level] || "VIP";
    const title = "🎉 عضویت Premium فعال شد";
    const inAppMessage =
      "تبریک! عضویت ویژه شما با موفقیت فعال شد. تمام امکانات اختصاصی اکنون در دسترس شماست. Mini App را باز کنید و از تجربه Premium لذت ببرید.";
    const telegramMessage = [
      `🎉 تبریک! عضویت ${levelLabel} شما فعال شد.`,
      "",
      "✨ مزایای عضویت ویژه شما:",
      "• دسترسی به چارت‌ها و تحلیل‌های اختصاصی",
      "• نشان Premium در پروفایل شما",
      "• اولویت در دریافت قابلیت‌های جدید",
      "• شرکت در کمپین‌ها و جوایز ویژه",
      "",
      "🚀 برای استفاده از تمام امکانات، Mini App را باز کنید:",
    ].join("\n");

    const metadataStr = JSON.stringify({
      level,
      approvedAt: nowSec,
      source: "exchange",
      dedupKey,
    });

    // 1. Idempotent in-app notification row (`id = 'premium_' + telegram_id`)
    await db
      .run(
        `INSERT OR IGNORE INTO ${p}notifications
           (id, user_id, type, title, message, metadata, read_status, priority, category, channel, status, created_at)
         SELECT :id, :uid, 'membership_approved', :title, :msg, :meta, 0, 'high', 'membership', 'both', 'delivered', :now
         FROM (SELECT 1)
         WHERE NOT EXISTS (
           SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = :uid
         )`,
        {
          ":id": dedupKey,
          ":uid": uid,
          ":title": title,
          ":msg": inAppMessage,
          ":meta": metadataStr,
          ":now": nowSec,
        }
      )
      .catch(() => {});

    // 2. Idempotent Telegram delivery queue entry (`uq_notification_queue_dedup` on `(notification_id, user_id)`)
    const telegramPayload = {
      type: "membership_welcome",
      chat_id: uid,
      text: telegramMessage,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(webAppUrl
        ? {
            reply_markup: {
              inline_keyboard: [[{ text: "📱 باز کردن Mini App", web_app: { url: webAppUrl } }]],
            },
          }
        : {}),
    };

    const queued = await enqueueNotification(
      db,
      {
        userId: uid,
        type: "membership_welcome",
        message: telegramMessage,
        dedupKey,
        channel: "telegram",
        priority: "high",
        nowSec,
        payload: telegramPayload,
      },
      { prefix: p }
    ).catch(() => null);

    // Best-effort direct send if apiClient is provided and notification was not deduplicated
    if (queued && queued.ok && !queued.deduplicated && apiClient && typeof apiClient.sendMessage === "function") {
      await apiClient
        .sendMessage({
          chat_id: uid,
          text: telegramMessage,
          parse_mode: "HTML",
        })
        .catch(() => {});
    }
  }

  // ── 1. GET /api/admin/membership/stats ──────────────────────────────────────
  async function handleGetStats(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/stats");
    const nowSec = resolveNowSec(ctx);
    const last7Sec = nowSec - 7 * 86400;
    const prev7Sec = nowSec - 14 * 86400;
    const sixDaysAgoSec = nowSec - 6 * 86400;

    const [
      uCountsRow,
      rCountsRow,
      byExchangeRows,
      recentRequestsRows,
      levelDistRows,
      req7dRow,
      reqPrev7dRow,
      appr7dRow,
      apprPrev7dRow,
      newU7dRow,
      newUPrev7dRow,
      avgHrsRow,
    ] = await Promise.all([
      ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN mu.membership_status = 'APPROVED' AND (mu.expire_at IS NULL OR mu.expire_at > :now) THEN 1 ELSE 0 END) AS approved,
           SUM(CASE WHEN mu.membership_level IN ('VIP', 'PREMIUM', 'ELITE') AND mu.membership_status = 'APPROVED' AND (mu.expire_at IS NULL OR mu.expire_at > :now) THEN 1 ELSE 0 END) AS vip,
           SUM(CASE WHEN mu.membership_status = 'SUSPENDED' THEN 1 ELSE 0 END) AS suspended
         FROM ${p}membership_users mu
         WHERE NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = mu.telegram_id)`,
        { ":now": nowSec }
      ),
      ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected
         FROM ${p}membership_requests mr
         WHERE NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = mr.telegram_id)`
      ),
      ctx.db.all(
        `SELECT exchange_name AS exchange, COUNT(*) AS count
         FROM ${p}membership_requests mr
         WHERE NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = mr.telegram_id)
         GROUP BY exchange_name
         ORDER BY count DESC, exchange_name ASC`
      ),
      ctx.db.all(
        `SELECT submitted_at, status, reviewed_at
         FROM ${p}membership_requests mr
         WHERE submitted_at >= :sixDaysAgo
           AND NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = mr.telegram_id)
         ORDER BY submitted_at ASC`,
        { ":sixDaysAgo": sixDaysAgoSec }
      ),
      ctx.db.all(
        `SELECT membership_level AS level, COUNT(*) AS count
         FROM ${p}membership_users mu
         WHERE mu.membership_status = 'APPROVED'
           AND (mu.expire_at IS NULL OR mu.expire_at > :now)
           AND NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = mu.telegram_id)
         GROUP BY membership_level`,
        { ":now": nowSec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS c FROM ${p}membership_requests WHERE submitted_at >= :since`,
        { ":since": last7Sec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS c FROM ${p}membership_requests WHERE submitted_at >= :since`,
        { ":since": prev7Sec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS c FROM ${p}membership_requests WHERE status = 'APPROVED' AND reviewed_at >= :since`,
        { ":since": last7Sec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS c FROM ${p}membership_requests WHERE status = 'APPROVED' AND reviewed_at >= :since`,
        { ":since": prev7Sec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS c FROM ${p}membership_users WHERE created_at >= :since`,
        { ":since": last7Sec }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS c FROM ${p}membership_users WHERE created_at >= :since`,
        { ":since": prev7Sec }
      ),
      ctx.db.get(
        `SELECT AVG(CAST(reviewed_at - submitted_at AS REAL) / 3600.0) AS avg_hrs
         FROM ${p}membership_requests
         WHERE status = 'APPROVED' AND reviewed_at IS NOT NULL AND reviewed_at >= submitted_at`
      ),
    ]);

    const totalUsers = Number(uCountsRow?.total || 0);
    const approvedUsers = Number(uCountsRow?.approved || 0);
    const vipUsers = Number(uCountsRow?.vip || 0);
    const suspendedUsers = Number(uCountsRow?.suspended || 0);

    const totalRequests = Number(rCountsRow?.total || 0);
    const pendingRequests = Number(rCountsRow?.pending || 0);
    const rejectedRequests = Number(rCountsRow?.rejected || 0);

    const byExchange = (byExchangeRows || []).map((r) => ({
      exchange: r.exchange,
      count: Number(r.count || 0),
    }));

    const dayBuckets = new Map();
    for (const r of recentRequestsRows || []) {
      const subSec = parseTimestampSec(r.submitted_at);
      if (subSec === null) continue;
      const dateStr = formatUtcDateYmd(subSec);
      if (!dayBuckets.has(dateStr)) {
        dayBuckets.set(dateStr, { date: dateStr, requests: 0, approvals: 0 });
      }
      const bucket = dayBuckets.get(dateStr);
      bucket.requests += 1;
      if (r.status === "APPROVED" && r.reviewed_at !== null && r.reviewed_at !== undefined) {
        bucket.approvals += 1;
      }
    }
    const last7Days = Array.from(dayBuckets.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const distTotal = (levelDistRows || []).reduce((acc, r) => acc + Number(r.count || 0), 0);
    const levelDistribution = (levelDistRows || []).map((r) => {
      const count = Number(r.count || 0);
      return {
        level: r.level,
        count,
        percent: distTotal > 0 ? Math.round((count / distTotal) * 1000) / 10 : 0,
      };
    });

    const pct = (n) => (totalUsers > 0 ? Math.round((n / totalUsers) * 1000) / 10 : 0);
    const funnel = [
      { stage: "TOTAL_USERS", label: "کل کاربران", count: totalUsers, percent: 100 },
      { stage: "SUBMITTED_REQUEST", label: "ثبت درخواست", count: totalRequests, percent: pct(totalRequests) },
      { stage: "PENDING", label: "در انتظار", count: pendingRequests, percent: pct(pendingRequests) },
      { stage: "APPROVED", label: "تأیید شده", count: approvedUsers, percent: pct(approvedUsers) },
      { stage: "VIP", label: "VIP+", count: vipUsers, percent: pct(vipUsers) },
    ];

    const buildTrend = (curRaw, prevRaw) => {
      const cur = Number(curRaw || 0);
      const prev = Number(prevRaw || 0);
      if (prev === 0) {
        return {
          current: cur,
          previous: prev,
          deltaPercent: cur > 0 ? 100 : null,
          direction: cur > 0 ? "up" : "flat",
        };
      }
      const d = Math.round(((cur - prev) / prev) * 1000) / 10;
      return {
        current: cur,
        previous: prev,
        deltaPercent: d,
        direction: d > 0 ? "up" : d < 0 ? "down" : "flat",
      };
    };

    const avgApprovalHours =
      avgHrsRow && avgHrsRow.avg_hrs !== null && avgHrsRow.avg_hrs !== undefined
        ? Math.round(Number(avgHrsRow.avg_hrs) * 10) / 10
        : null;

    const dto = {
      totalUsers,
      totalRequests,
      pendingRequests,
      approvedUsers,
      vipUsers,
      suspendedUsers,
      rejectedRequests,
      byExchange,
      last7Days,
      funnel,
      levelDistribution,
      trends: {
        requests7d: buildTrend(req7dRow?.c, reqPrev7dRow?.c),
        approvals7d: buildTrend(appr7dRow?.c, apprPrev7dRow?.c),
        newUsers7d: buildTrend(newU7dRow?.c, newUPrev7dRow?.c),
      },
      avgApprovalHours,
    };

    return ctx.json({ ok: true, status: "success", data: dto });
  }

  // ── Shared query helper: List Requests With User ────────────────────────────
  async function queryRequestsWithUser(db, params) {
    const where = [];
    const bind = {};

    if (params.status) {
      where.push("mr.status = :status");
      bind[":status"] = String(params.status).toUpperCase();
    }
    if (params.exchange) {
      where.push("LOWER(mr.exchange_name) = LOWER(:exchange)");
      bind[":exchange"] = String(params.exchange).trim();
    }
    if (params.search) {
      where.push(`(
        LOWER(COALESCE(mr.telegram_id, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mr.exchange_uid, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mr.exchange_name, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mr.note, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mu.username, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mu.first_name, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mu.last_name, '')) LIKE :search ESCAPE '\\'
      )`);
      bind[":search"] = `%${escapeSqlLikePattern(params.search)}%`;
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderDir = params.sort === "oldest" ? "ASC" : "DESC";

    const countRow = await db.get(
      `SELECT COUNT(*) AS total
       FROM ${p}membership_requests mr
       LEFT JOIN ${p}membership_users mu ON mu.telegram_id = mr.telegram_id
       ${whereClause}`,
      bind
    );
    const total = Number(countRow?.total || 0);

    const rows = await db.all(
      `SELECT mr.*,
              mu.username,
              mu.first_name,
              mu.last_name,
              COALESCE(mu.membership_level, 'FREE') AS membership_level,
              COALESCE(mu.membership_status, 'INACTIVE') AS membership_status
       FROM ${p}membership_requests mr
       LEFT JOIN ${p}membership_users mu ON mu.telegram_id = mr.telegram_id
       ${whereClause}
       ORDER BY mr.submitted_at ${orderDir}, mr.created_at ${orderDir}, mr.id ${orderDir}
       LIMIT :lim OFFSET :off`,
      {
        ...bind,
        ":lim": params.pageSize,
        ":off": params.offset,
      }
    );

    return {
      items: rows || [],
      page: params.page,
      pageSize: params.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.pageSize)),
    };
  }

  // ── 2. GET /api/admin/membership/requests ───────────────────────────────────
  async function handleListRequests(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/requests");
    const pagination = parseMembershipPagination(ctx.query, MAX_PAGE_SIZE);
    const status = sanitizeSec08Text(ctx.query?.get("status") || "", { maxLength: 32 }) || undefined;
    const exchange = sanitizeSec08Text(ctx.query?.get("exchange") || "", { maxLength: 64 }) || undefined;

    const result = await queryRequestsWithUser(ctx.db, {
      ...pagination,
      status,
      exchange,
    });
    return ctx.json({ ok: true, status: "success", data: result });
  }

  // ── 3. GET /api/admin/membership/requests/export ────────────────────────────
  async function handleExportRequests(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/requests/export");
    const pagination = parseMembershipPagination(ctx.query, 1000);
    const status = sanitizeSec08Text(ctx.query?.get("status") || "", { maxLength: 32 }) || undefined;
    const exchange = sanitizeSec08Text(ctx.query?.get("exchange") || "", { maxLength: 64 }) || undefined;

    const result = await queryRequestsWithUser(ctx.db, {
      ...pagination,
      page: 1,
      pageSize: 1000,
      offset: 0,
      status,
      exchange,
    });

    const header = [
      "ID",
      "Telegram ID",
      "Username",
      "Name",
      "Exchange",
      "Exchange UID",
      "Status",
      "Level",
      "Submitted At",
      "Reviewed At",
      "Reviewed By",
      "Note",
      "Admin Note",
    ].join(",");

    const rows = (result.items || []).map((r) =>
      [
        r.id,
        r.telegram_id,
        r.username,
        [r.first_name, r.last_name].filter(Boolean).join(" "),
        r.exchange_name,
        r.exchange_uid,
        r.status,
        r.membership_level,
        r.submitted_at,
        r.reviewed_at,
        r.reviewed_by,
        r.note,
        r.admin_note,
      ]
        .map(escapeCsvCell)
        .join(",")
    );

    const csv = "\ufeff" + [header, ...rows].join("\n");
    return buildCsvResponse(ctx, csv, "membership-requests.csv");
  }

  // ── 4. GET /api/admin/membership/request/:id ────────────────────────────────
  async function handleGetRequest(ctx, requestId) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/request/:id");
    const cleanId = sanitizeSec08Text(requestId, { maxLength: 128 });
    if (!cleanId) {
      return ctx.json({ ok: false, status: "error", error: "Not found", code: "NOT_FOUND" }, 404);
    }

    const req = await ctx.db.get(
      `SELECT * FROM ${p}membership_requests WHERE id = :id LIMIT 1`,
      { ":id": cleanId }
    );
    if (!req) {
      return ctx.json({ ok: false, status: "error", error: "Not found", code: "NOT_FOUND" }, 404);
    }

    const [user, auditLogs, previousRequests] = await Promise.all([
      ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid LIMIT 1`,
        { ":uid": String(req.telegram_id) }
      ),
      ctx.db.all(
        `SELECT * FROM ${p}membership_audit_logs WHERE request_id = :rid OR target_telegram_id = :uid ORDER BY created_at DESC LIMIT 20`,
        { ":rid": cleanId, ":uid": String(req.telegram_id) }
      ),
      ctx.db.all(
        `SELECT * FROM ${p}membership_requests WHERE telegram_id = :uid AND id != :rid ORDER BY submitted_at DESC, created_at DESC LIMIT 10`,
        { ":uid": String(req.telegram_id), ":rid": cleanId }
      ),
    ]);

    return ctx.json({
      ok: true,
      status: "success",
      data: {
        ...req,
        request: req,
        auditLogs: auditLogs || [],
        previousRequests: previousRequests || [],
        user: user
          ? {
              username: user.username,
              first_name: user.first_name,
              last_name: user.last_name,
              membership_level: user.membership_level,
              membership_status: user.membership_status,
              membership_source: user.membership_source,
              approved_at: user.approved_at,
              expire_at: user.expire_at,
            }
          : null,
      },
    });
  }

  // ── 5-8. Request Actions: approve, reject, suspend, reactivate ──────────────
  function makeRequestActionHandler(action, newStatus, newLevel, newSource) {
    return async function handleRequestAction(ctx, paramRequestId = null) {
      assertPublicDbProxyEnforced(ctx.db, `POST /api/admin/membership/${action}`);
      const nowSec = resolveNowSec(ctx);
      const body = ctx.body || {};
      const requestId = sanitizeSec08Text(paramRequestId ?? body.requestId ?? body.request_id, { maxLength: 128 });
      const rawNote = body.adminNote ?? body.admin_note ?? body.note;
      const adminNote = rawNote !== undefined && rawNote !== null
        ? sanitizeSec08Text(rawNote, { maxLength: 500 }) || null
        : null;
      const requestedBodyLevel = body.level !== undefined && body.level !== null
        ? sanitizeSec08Text(body.level, { maxLength: 32 }).toUpperCase()
        : "";

      if (!requestId) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "VALIDATION_ERROR",
            error: "requestId is required",
            errors: [{ field: "requestId", message: "Required" }],
          },
          400
        );
      }

      const req = await ctx.db.get(
        `SELECT * FROM ${p}membership_requests WHERE id = :id LIMIT 1`,
        { ":id": requestId }
      );
      if (!req) {
        return ctx.json({ ok: false, status: "error", error: "Not found", code: "NOT_FOUND" }, 404);
      }

      const targetUid = String(req.telegram_id);
      const r33Check = await isUserTombstonedOrFenced(ctx.db, targetUid, nowSec);
      if (r33Check.blocked) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: r33Check.reason === "USER_TOMBSTONED" ? "USER_TOMBSTONED" : "MEMBERSHIP_ACTION_FENCED",
            error: "Cannot mutate membership for a deleted or fenced user account",
            message: "Target user account is deleted or under active maintenance fence",
          },
          r33Check.reason === "USER_TOMBSTONED" ? 409 : 503
        );
      }

      const user = await ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid LIMIT 1`,
        { ":uid": targetUid }
      );
      const statusBefore = user ? String(user.membership_status || "INACTIVE").toUpperCase() : "INACTIVE";
      const levelBefore = user ? String(user.membership_level || "FREE").toUpperCase() : "FREE";

      if ((action === "approve" || action === "reject") && String(req.status).toUpperCase() !== "PENDING") {
        return ctx.json(
          {
            ok: false,
            status: "error",
            error: `Request is ${req.status}, not PENDING`,
            code: "INVALID_TRANSITION",
            details: { from: req.status, to: newStatus },
          },
          409
        );
      }

      if (action === "suspend" && !canMembershipTransition(statusBefore, "SUSPENDED")) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            error: "Invalid state transition",
            code: "INVALID_TRANSITION",
            details: { from: statusBefore, to: "SUSPENDED" },
          },
          409
        );
      }

      if (action === "reactivate" && !canMembershipTransition(statusBefore, "APPROVED")) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            error: "Invalid state transition",
            code: "INVALID_TRANSITION",
            details: { from: statusBefore, to: "APPROVED" },
          },
          409
        );
      }

      const finalLevel =
        (action === "approve" || action === "reactivate") && VALID_MEMBERSHIP_LEVELS.includes(requestedBodyLevel) && requestedBodyLevel !== "FREE"
          ? requestedBodyLevel
          : newLevel || levelBefore;
      const finalSource = newSource || user?.membership_source || "MANUAL";
      const muId = user?.id || `mu_${targetUid}`;

      if (action === "approve") {
        await ctx.db.run(
          `INSERT INTO ${p}membership_users
             (id, telegram_id, membership_level, membership_status, membership_source,
              approved_by, approved_at, expire_at, welcome_shown, created_at, updated_at)
           VALUES
             (:id, :uid, :lvl, :st, :src, :admin_id, :now, NULL, 0, :now, :now)
           ON CONFLICT(telegram_id) DO UPDATE SET
             membership_source = :src,
             membership_level = :lvl,
             membership_status = :st,
             approved_by = :admin_id,
             approved_at = :now,
             expire_at = NULL,
             welcome_shown = 0,
             updated_at = :now`,
          {
            ":id": muId,
            ":uid": targetUid,
            ":lvl": finalLevel,
            ":st": newStatus,
            ":src": finalSource,
            ":admin_id": String(ctx.user.id),
            ":now": nowSec,
          }
        );
      } else {
        await ctx.db.run(
          `INSERT INTO ${p}membership_users
             (id, telegram_id, membership_level, membership_status, membership_source, created_at, updated_at)
           VALUES
             (:id, :uid, :lvl, :st, :src, :now, :now)
           ON CONFLICT(telegram_id) DO UPDATE SET
             membership_level = :lvl,
             membership_status = :st,
             updated_at = :now`,
          {
            ":id": muId,
            ":uid": targetUid,
            ":lvl": finalLevel,
            ":st": newStatus,
            ":src": finalSource,
            ":now": nowSec,
          }
        );
      }

      if (action === "approve" || action === "reject") {
        await ctx.db.run(
          `UPDATE ${p}membership_requests
           SET status = :st,
               admin_note = :note,
               reviewed_at = :now,
               reviewed_by = :admin_id,
               updated_at = :now
           WHERE id = :id`,
          {
            ":st": newStatus === "APPROVED" ? "APPROVED" : "REJECTED",
            ":note": adminNote,
            ":now": nowSec,
            ":admin_id": String(ctx.user.id),
            ":id": req.id,
          }
        );
      }

      const ip = extractClientIp(ctx.headers);
      await recordMembershipAudit(ctx.db, {
        adminId: ctx.user.id,
        adminUsername: ctx.user.username || null,
        targetTelegramId: targetUid,
        requestId: req.id,
        action: action.toUpperCase(),
        levelBefore,
        levelAfter: finalLevel,
        statusBefore,
        statusAfter: newStatus,
        detail: adminNote,
        ip,
        nowSec,
      });

      if (action === "approve") {
        await dispatchPremiumWelcomeNotification(ctx.db, {
          telegramId: targetUid,
          level: finalLevel,
          nowSec,
        });
      }

      return ctx.json({
        ok: true,
        status: "success",
        data: {
          ok: true,
          requestId: req.id,
          telegramId: targetUid,
          status: newStatus,
          level: finalLevel,
        },
      });
    };
  }

  const handleApprove = makeRequestActionHandler("approve", "APPROVED", "VIP", "EXCHANGE");
  const handleReject = makeRequestActionHandler("reject", "REJECTED", null, null);
  const handleSuspend = makeRequestActionHandler("suspend", "SUSPENDED", null, null);
  const handleReactivate = makeRequestActionHandler("reactivate", "APPROVED", null, null);

  // ── 9-10. Bulk Request Actions: bulk-approve, bulk-reject ───────────────────
  function makeBulkRequestHandler(action) {
    return async function handleBulkAction(ctx) {
      assertPublicDbProxyEnforced(ctx.db, `POST /api/admin/membership/requests/bulk-${action}`);
      const nowSec = resolveNowSec(ctx);
      const body = ctx.body || {};
      const ids = body.requestIds ?? body.request_ids ?? body.ids;
      const adminNote = sanitizeSec08Text(
        body.adminNote ?? body.admin_note ?? body.note ?? (action === "approve" ? "Bulk approve" : "Bulk reject"),
        { maxLength: 500 }
      );

      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "VALIDATION_ERROR",
            error: "1-50 requestIds required",
            errors: [{ field: "requestIds", message: "1-50 IDs required" }],
          },
          400
        );
      }

      const cleanIds = ids.map((id) => sanitizeSec08Text(id, { maxLength: 128 })).filter(Boolean);
      if (cleanIds.length === 0 || cleanIds.length !== ids.length) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "VALIDATION_ERROR",
            error: "Invalid requestIds",
            errors: [{ field: "requestIds", message: "1-50 valid IDs required" }],
          },
          400
        );
      }

      const placeholders = cleanIds.map((_, i) => `:id_${i}`).join(", ");
      const bindParams = {};
      cleanIds.forEach((id, i) => {
        bindParams[`:id_${i}`] = id;
      });

      const reqs = await ctx.db.all(
        `SELECT * FROM ${p}membership_requests WHERE id IN (${placeholders})`,
        bindParams
      );
      const reqById = new Map((reqs || []).map((r) => [String(r.id), r]));

      const succeeded = [];
      const failed = [];
      const ip = extractClientIp(ctx.headers);

      for (const reqId of cleanIds) {
        const req = reqById.get(String(reqId));
        if (!req) {
          failed.push({ requestId: reqId, reason: "Not found", code: "NOT_FOUND" });
          continue;
        }
        if (String(req.status).toUpperCase() !== "PENDING") {
          failed.push({
            requestId: req.id,
            reason: `Request is ${req.status}`,
            code: "INVALID_STATE",
          });
          continue;
        }

        const targetUid = String(req.telegram_id);
        const r33Check = await isUserTombstonedOrFenced(ctx.db, targetUid, nowSec);
        if (r33Check.blocked) {
          failed.push({
            requestId: req.id,
            reason: r33Check.reason || "User account is tombstoned or fenced",
            code: r33Check.reason === "USER_TOMBSTONED" ? "USER_TOMBSTONED" : "FENCED",
          });
          continue;
        }

        try {
          const user = await ctx.db.get(
            `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid LIMIT 1`,
            { ":uid": targetUid }
          );
          const statusBefore = user ? String(user.membership_status || "INACTIVE").toUpperCase() : "INACTIVE";
          const levelBefore = user ? String(user.membership_level || "FREE").toUpperCase() : "FREE";
          const newStatus = action === "approve" ? "APPROVED" : "REJECTED";
          const newLevel = action === "approve" ? "VIP" : levelBefore;
          const newSource = action === "approve" ? "EXCHANGE" : user?.membership_source || "MANUAL";
          const muId = user?.id || `mu_${targetUid}`;

          if (action === "approve") {
            await ctx.db.run(
              `INSERT INTO ${p}membership_users
                 (id, telegram_id, membership_level, membership_status, membership_source,
                  approved_by, approved_at, expire_at, welcome_shown, created_at, updated_at)
               VALUES
                 (:id, :uid, :lvl, :st, :src, :admin_id, :now, NULL, 0, :now, :now)
               ON CONFLICT(telegram_id) DO UPDATE SET
                 membership_source = :src,
                 membership_level = :lvl,
                 membership_status = :st,
                 approved_by = :admin_id,
                 approved_at = :now,
                 expire_at = NULL,
                 welcome_shown = 0,
                 updated_at = :now`,
              {
                ":id": muId,
                ":uid": targetUid,
                ":lvl": newLevel,
                ":st": newStatus,
                ":src": newSource,
                ":admin_id": String(ctx.user.id),
                ":now": nowSec,
              }
            );
          } else {
            await ctx.db.run(
              `INSERT INTO ${p}membership_users
                 (id, telegram_id, membership_level, membership_status, membership_source, created_at, updated_at)
               VALUES
                 (:id, :uid, :lvl, :st, :src, :now, :now)
               ON CONFLICT(telegram_id) DO UPDATE SET
                 membership_status = :st,
                 updated_at = :now`,
              {
                ":id": muId,
                ":uid": targetUid,
                ":lvl": newLevel,
                ":st": newStatus,
                ":src": newSource,
                ":now": nowSec,
              }
            );
          }

          await ctx.db.run(
            `UPDATE ${p}membership_requests
             SET status = :st,
                 admin_note = :note,
                 reviewed_at = :now,
                 reviewed_by = :admin_id,
                 updated_at = :now
             WHERE id = :id`,
            {
              ":st": newStatus,
              ":note": adminNote,
              ":now": nowSec,
              ":admin_id": String(ctx.user.id),
              ":id": req.id,
            }
          );

          await recordMembershipAudit(ctx.db, {
            adminId: ctx.user.id,
            adminUsername: ctx.user.username || null,
            targetTelegramId: targetUid,
            requestId: req.id,
            action: action.toUpperCase(),
            levelBefore,
            levelAfter: newLevel,
            statusBefore,
            statusAfter: newStatus,
            detail: adminNote,
            ip,
            nowSec,
          });

          if (action === "approve") {
            await dispatchPremiumWelcomeNotification(ctx.db, {
              telegramId: targetUid,
              level: newLevel,
              nowSec,
            });
          }

          succeeded.push({ requestId: req.id });
        } catch (err) {
          failed.push({
            requestId: req.id,
            reason: sanitizeSec08Text(err?.message || "Error", { maxLength: 120 }),
            code: "ERROR",
          });
        }
      }

      return ctx.json({
        ok: true,
        status: "success",
        data: { succeeded, failed },
      });
    };
  }

  const handleBulkApprove = makeBulkRequestHandler("approve");
  const handleBulkReject = makeBulkRequestHandler("reject");

  // ── Shared query helper: List Membership Users ──────────────────────────────
  async function queryMembershipUsers(db, params) {
    const where = [];
    const bind = {};

    if (params.level) {
      where.push("mu.membership_level = :level");
      bind[":level"] = String(params.level).toUpperCase();
    }
    if (params.status) {
      where.push("mu.membership_status = :status");
      bind[":status"] = String(params.status).toUpperCase();
    }
    if (params.source) {
      where.push("mu.membership_source = :source");
      bind[":source"] = String(params.source).toUpperCase();
    }
    if (params.search) {
      where.push(`(
        LOWER(COALESCE(mu.telegram_id, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mu.username, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mu.first_name, '')) LIKE :search ESCAPE '\\' OR
        LOWER(COALESCE(mu.last_name, '')) LIKE :search ESCAPE '\\'
      )`);
      bind[":search"] = `%${escapeSqlLikePattern(params.search)}%`;
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const orderBy =
      params.sort === "oldest"
        ? "mu.created_at ASC, mu.telegram_id ASC"
        : params.sort === "level-desc"
          ? "mu.membership_level DESC, mu.created_at DESC"
          : params.sort === "level-asc"
            ? "mu.membership_level ASC, mu.created_at DESC"
            : "mu.created_at DESC, mu.telegram_id DESC";

    const countRow = await db.get(
      `SELECT COUNT(*) AS total FROM ${p}membership_users mu ${whereClause}`,
      bind
    );
    const total = Number(countRow?.total || 0);

    const rows = await db.all(
      `SELECT mu.*,
              (SELECT COUNT(*) FROM ${p}membership_requests mr WHERE mr.telegram_id = mu.telegram_id) AS request_count,
              (SELECT mr2.status FROM ${p}membership_requests mr2 WHERE mr2.telegram_id = mu.telegram_id ORDER BY mr2.submitted_at DESC, mr2.created_at DESC LIMIT 1) AS last_request_status
       FROM ${p}membership_users mu
       ${whereClause}
       ORDER BY ${orderBy}
       LIMIT :lim OFFSET :off`,
      {
        ...bind,
        ":lim": params.pageSize,
        ":off": params.offset,
      }
    );

    const items = (rows || []).map((r) => ({
      ...r,
      request_count: Number(r.request_count || 0),
      last_request_status: r.last_request_status || null,
      welcome_shown: Boolean(Number(r.welcome_shown || 0) === 1),
    }));

    return {
      items,
      page: params.page,
      pageSize: params.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.pageSize)),
    };
  }

  // ── 11. GET /api/admin/membership/users ─────────────────────────────────────
  async function handleListUsers(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/users");
    const pagination = parseMembershipPagination(ctx.query, MAX_PAGE_SIZE);
    const level = sanitizeSec08Text(ctx.query?.get("level") || "", { maxLength: 32 }) || undefined;
    const status = sanitizeSec08Text(ctx.query?.get("status") || "", { maxLength: 32 }) || undefined;
    const source = sanitizeSec08Text(ctx.query?.get("source") || "", { maxLength: 32 }) || undefined;

    const result = await queryMembershipUsers(ctx.db, {
      ...pagination,
      level,
      status,
      source,
    });
    return ctx.json({ ok: true, status: "success", data: result });
  }

  // ── 12. GET /api/admin/membership/users/export ──────────────────────────────
  async function handleExportUsers(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/users/export");
    const pagination = parseMembershipPagination(ctx.query, 1000);
    const level = sanitizeSec08Text(ctx.query?.get("level") || "", { maxLength: 32 }) || undefined;
    const status = sanitizeSec08Text(ctx.query?.get("status") || "", { maxLength: 32 }) || undefined;
    const source = sanitizeSec08Text(ctx.query?.get("source") || "", { maxLength: 32 }) || undefined;

    const result = await queryMembershipUsers(ctx.db, {
      ...pagination,
      page: 1,
      pageSize: 1000,
      offset: 0,
      level,
      status,
      source,
    });

    const header = [
      "ID",
      "Telegram ID",
      "Username",
      "First Name",
      "Last Name",
      "Level",
      "Status",
      "Source",
      "Approved At",
      "Expire At",
      "Created At",
      "Request Count",
    ].join(",");

    const rows = (result.items || []).map((u) =>
      [
        u.id,
        u.telegram_id,
        u.username,
        u.first_name,
        u.last_name,
        u.membership_level,
        u.membership_status,
        u.membership_source,
        u.approved_at,
        u.expire_at,
        u.created_at,
        u.request_count,
      ]
        .map(escapeCsvCell)
        .join(",")
    );

    const csv = "\ufeff" + [header, ...rows].join("\n");
    return buildCsvResponse(ctx, csv, "membership-users.csv");
  }

  // ── 13. GET /api/admin/membership/users/:telegramId ─────────────────────────
  async function handleGetUserDetail(ctx, telegramId) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/users/:telegramId");
    const tgId = sanitizeSec08Text(telegramId, { maxLength: 64 });
    if (!tgId) {
      return ctx.json({ ok: false, status: "error", error: "Not found", code: "NOT_FOUND" }, 404);
    }

    const [user, requests, recentAudit] = await Promise.all([
      ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid LIMIT 1`,
        { ":uid": tgId }
      ),
      ctx.db.all(
        `SELECT * FROM ${p}membership_requests WHERE telegram_id = :uid ORDER BY submitted_at DESC, created_at DESC LIMIT 20`,
        { ":uid": tgId }
      ),
      ctx.db.all(
        `SELECT * FROM ${p}membership_audit_logs WHERE target_telegram_id = :uid OR admin_id = :uid ORDER BY created_at DESC LIMIT 10`,
        { ":uid": tgId }
      ),
    ]);

    if (!user) {
      return ctx.json({ ok: false, status: "error", error: "Not found", code: "NOT_FOUND" }, 404);
    }

    return ctx.json({
      ok: true,
      status: "success",
      data: {
        user: {
          ...user,
          welcome_shown: Boolean(Number(user.welcome_shown || 0) === 1),
        },
        requests: requests || [],
        recentAudit: recentAudit || [],
        auditLogs: recentAudit || [],
      },
    });
  }

  // ── 14-17. Manual User Actions: suspend, reactivate, expire, set-level ──────
  function makeManualUserActionHandler(action) {
    return async function handleManualUserAction(ctx, paramTelegramId = null) {
      assertPublicDbProxyEnforced(ctx.db, `POST /api/admin/membership/users/${action}`);
      const nowSec = resolveNowSec(ctx);
      const body = ctx.body || {};
      const tgId = sanitizeSec08Text(paramTelegramId ?? body.telegramId ?? body.telegram_id, { maxLength: 64 });
      const rawNote = body.adminNote ?? body.admin_note ?? body.note;
      const adminNote = rawNote !== undefined && rawNote !== null
        ? sanitizeSec08Text(rawNote, { maxLength: 500 }) || null
        : null;
      const requestedLevel = body.level !== undefined && body.level !== null
        ? sanitizeSec08Text(body.level, { maxLength: 32 }).toUpperCase()
        : "";

      if (!tgId) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "VALIDATION_ERROR",
            error: "telegramId is required",
            errors: [{ field: "telegramId", message: "Required" }],
          },
          400
        );
      }

      if (action === "set-level" && !VALID_MEMBERSHIP_LEVELS.includes(requestedLevel)) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "VALIDATION_ERROR",
            error: "Invalid level",
            errors: [{ field: "level", message: "Invalid level" }],
          },
          400
        );
      }

      const r33Check = await isUserTombstonedOrFenced(ctx.db, tgId, nowSec);
      if (r33Check.blocked) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: r33Check.reason === "USER_TOMBSTONED" ? "USER_TOMBSTONED" : "MEMBERSHIP_ACTION_FENCED",
            error: "Cannot mutate membership for a deleted or fenced user account",
            message: "Target user account is deleted or under active maintenance fence",
          },
          r33Check.reason === "USER_TOMBSTONED" ? 409 : 503
        );
      }

      const user = await ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid LIMIT 1`,
        { ":uid": tgId }
      );
      if (!user) {
        return ctx.json({ ok: false, status: "error", error: "Not found", code: "NOT_FOUND" }, 404);
      }

      const statusBefore = String(user.membership_status || "INACTIVE").toUpperCase();
      const levelBefore = String(user.membership_level || "FREE").toUpperCase();

      let newStatus = statusBefore;
      let finalLevel = levelBefore;

      if (action === "suspend") {
        newStatus = "SUSPENDED";
        if (!canMembershipTransition(statusBefore, "SUSPENDED")) {
          return ctx.json(
            {
              ok: false,
              status: "error",
              error: "Invalid transition",
              code: "INVALID_TRANSITION",
              details: { from: statusBefore, to: "SUSPENDED" },
            },
            409
          );
        }
      } else if (action === "reactivate") {
        newStatus = "APPROVED";
        if (!canMembershipTransition(statusBefore, "APPROVED")) {
          return ctx.json(
            {
              ok: false,
              status: "error",
              error: "Invalid transition",
              code: "INVALID_TRANSITION",
              details: { from: statusBefore, to: "APPROVED" },
            },
            409
          );
        }
      } else if (action === "expire") {
        newStatus = "EXPIRED";
        finalLevel = "FREE";
        if (!canMembershipTransition(statusBefore, "EXPIRED")) {
          return ctx.json(
            {
              ok: false,
              status: "error",
              error: "Invalid transition",
              code: "INVALID_TRANSITION",
              details: { from: statusBefore, to: "EXPIRED" },
            },
            409
          );
        }
      } else if (action === "set-level") {
        finalLevel = requestedLevel;
        newStatus = requestedLevel === "FREE" ? "INACTIVE" : "APPROVED";
      }

      if (action === "set-level") {
        const shouldSetApprovedAt = levelBefore === "FREE" && finalLevel !== "FREE";
        const newExpireAt = finalLevel === "FREE" ? nowSec : null;
        await ctx.db.run(
          `UPDATE ${p}membership_users
           SET membership_status = :st,
               membership_level = :lvl,
               approved_by = :admin_id,
               approved_at = CASE WHEN :set_appr = 1 THEN :now ELSE approved_at END,
               expire_at = :exp,
               updated_at = :now
           WHERE telegram_id = :uid`,
          {
            ":st": newStatus,
            ":lvl": finalLevel,
            ":admin_id": String(ctx.user.id),
            ":set_appr": shouldSetApprovedAt ? 1 : 0,
            ":exp": newExpireAt,
            ":now": nowSec,
            ":uid": tgId,
          }
        );
      } else if (action === "expire") {
        await ctx.db.run(
          `UPDATE ${p}membership_users
           SET membership_status = :st,
               membership_level = :lvl,
               expire_at = :now,
               updated_at = :now
           WHERE telegram_id = :uid`,
          {
            ":st": newStatus,
            ":lvl": finalLevel,
            ":now": nowSec,
            ":uid": tgId,
          }
        );
      } else {
        await ctx.db.run(
          `UPDATE ${p}membership_users
           SET membership_status = :st,
               membership_level = :lvl,
               updated_at = :now
           WHERE telegram_id = :uid`,
          {
            ":st": newStatus,
            ":lvl": finalLevel,
            ":now": nowSec,
            ":uid": tgId,
          }
        );
      }

      const ip = extractClientIp(ctx.headers);
      await recordMembershipAudit(ctx.db, {
        adminId: ctx.user.id,
        adminUsername: ctx.user.username || null,
        targetTelegramId: tgId,
        action: action.toUpperCase(),
        levelBefore,
        levelAfter: finalLevel,
        statusBefore,
        statusAfter: newStatus,
        detail: adminNote || `Manual ${action}`,
        ip,
        nowSec,
      });

      return ctx.json({
        ok: true,
        status: "success",
        data: { ok: true, telegramId: tgId, level: finalLevel, status: newStatus },
      });
    };
  }

  const handleManualSuspend = makeManualUserActionHandler("suspend");
  const handleManualReactivate = makeManualUserActionHandler("reactivate");
  const handleManualExpire = makeManualUserActionHandler("expire");
  const handleSetLevel = makeManualUserActionHandler("set-level");

  // ── Shared query helper: List Audit Logs ────────────────────────────────────
  async function queryMembershipAuditLogs(db, params) {
    const where = [];
    const bind = {};

    if (params.adminId) {
      where.push("admin_id = :admin_id");
      bind[":admin_id"] = String(params.adminId);
    }
    if (params.action) {
      where.push("UPPER(action) = UPPER(:action)");
      bind[":action"] = String(params.action);
    }
    if (params.targetTelegramId) {
      where.push("target_telegram_id = :target_tg");
      bind[":target_tg"] = String(params.targetTelegramId);
    }

    const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

    const countRow = await db.get(
      `SELECT COUNT(*) AS total FROM ${p}membership_audit_logs ${whereClause}`,
      bind
    );
    const total = Number(countRow?.total || 0);

    const rows = await db.all(
      `SELECT * FROM ${p}membership_audit_logs
       ${whereClause}
       ORDER BY created_at DESC, id DESC
       LIMIT :lim OFFSET :off`,
      {
        ...bind,
        ":lim": params.pageSize,
        ":off": params.offset,
      }
    );

    return {
      items: rows || [],
      page: params.page,
      pageSize: params.pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.pageSize)),
    };
  }

  // ── 18. GET /api/admin/membership/logs ──────────────────────────────────────
  async function handleListLogs(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/logs");
    const pagination = parseMembershipPagination(ctx.query, MAX_PAGE_SIZE);
    const action = sanitizeSec08Text(ctx.query?.get("action") || "", { maxLength: 64 }) || undefined;
    const adminId = sanitizeSec08Text(ctx.query?.get("adminId") || "", { maxLength: 64 }) || undefined;
    const targetTelegramId = sanitizeSec08Text(ctx.query?.get("targetTelegramId") || "", { maxLength: 64 }) || undefined;

    const result = await queryMembershipAuditLogs(ctx.db, {
      ...pagination,
      action,
      adminId,
      targetTelegramId,
    });
    return ctx.json({ ok: true, status: "success", data: result });
  }

  // ── 19. GET /api/admin/membership/logs/export ───────────────────────────────
  async function handleExportLogs(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/logs/export");
    const result = await queryMembershipAuditLogs(ctx.db, {
      page: 1,
      pageSize: 1000,
      offset: 0,
    });

    const header = [
      "ID",
      "Created At",
      "Action",
      "Admin ID",
      "Admin Username",
      "Target Telegram ID",
      "Request ID",
      "Level Before",
      "Level After",
      "Status Before",
      "Status After",
      "Detail",
      "IP",
    ].join(",");

    const rows = (result.items || []).map((l) =>
      [
        l.id,
        l.created_at,
        l.action,
        l.admin_id,
        l.admin_username,
        l.target_telegram_id,
        l.request_id,
        l.level_before,
        l.level_after,
        l.status_before,
        l.status_after,
        l.detail,
        l.ip,
      ]
        .map(escapeCsvCell)
        .join(",")
    );

    const csv = "\ufeff" + [header, ...rows].join("\n");
    return buildCsvResponse(ctx, csv, "membership-audit-logs.csv");
  }

  // ── 20. GET /api/admin/membership/requirements ──────────────────────────────
  async function handleListRequirements(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/membership/requirements");
    const rows = await ctx.db.all(
      `SELECT id, version, label, exchange_name, exchange_register_url, uid_label, referral_code,
              requires_first_trade, required_volume, reward_level, grace_period_days,
              status, effective_at, expires_at, metadata, created_at
       FROM ${p}membership_requirements
       ORDER BY version DESC`
    );

    const data = (rows || []).map((r) => ({
      ...r,
      version: Number(r.version),
      exchange_register_url: sanitizeExchangeRegisterUrl(r.exchange_register_url),
      requires_first_trade: Boolean(Number(r.requires_first_trade || 0) === 1),
      required_volume: Number(r.required_volume || 0),
      grace_period_days: Number(r.grace_period_days || 14),
      metadata: safeParseJsonObject(r.metadata, {}),
    }));

    return ctx.json({ ok: true, status: "success", data });
  }

  // ── 21. POST /api/admin/membership/requirements ─────────────────────────────
  async function handleCreateRequirement(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/membership/requirements");
    const nowSec = resolveNowSec(ctx);
    const body = ctx.body || {};

    const exchangeName = sanitizeSec08Text(body.exchange_name, { maxLength: 64 });
    const rawRegisterUrl = body.exchange_register_url !== undefined && body.exchange_register_url !== null
      ? String(body.exchange_register_url).trim()
      : "";

    if (!exchangeName || !rawRegisterUrl) {
      return ctx.json(
        {
          ok: false,
          status: "error",
          code: "VALIDATION_ERROR",
          error: "exchange_name and exchange_register_url required",
          errors: [{ field: "exchange_name", message: "exchange_name and exchange_register_url required" }],
        },
        400
      );
    }

    if (!isValidExchangeRegisterUrl(rawRegisterUrl)) {
      return ctx.json(
        {
          ok: false,
          status: "error",
          code: "INVALID_REGISTER_URL",
          error: "exchange_register_url must be an absolute http(s) URL",
          errors: [{ field: "exchange_register_url", message: "exchange_register_url must be an absolute http(s) URL" }],
        },
        400
      );
    }

    const rewardLevel = sanitizeSec08Text(body.reward_level || "PREMIUM", { maxLength: 32 }).toUpperCase();
    const safeRewardLevel = VALID_MEMBERSHIP_LEVELS.includes(rewardLevel) ? rewardLevel : "PREMIUM";
    const label = sanitizeSec08Text(body.label || exchangeName || "Requirement", { maxLength: 128 });
    const uidLabel = sanitizeSec08Text(
      body.uid_label || `شناسه کاربری ${exchangeName} خود را وارد کنید`,
      { maxLength: 256 }
    );
    const referralCode = body.referral_code ? sanitizeSec08Text(body.referral_code, { maxLength: 64 }) : null;
    const requiresFirstTrade = body.requires_first_trade ? 1 : 0;
    const requiredVolume = Number.isFinite(Number(body.required_volume)) ? Math.max(0, Number(body.required_volume)) : 0;
    const gracePeriodDays = Number.isFinite(Number(body.grace_period_days))
      ? Math.max(0, Math.floor(Number(body.grace_period_days)))
      : 14;
    const metadataObj = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? body.metadata
      : {};

    const maxVerRow = await ctx.db.get(
      `SELECT COALESCE(MAX(version), 0) AS max_ver FROM ${p}membership_requirements`
    );
    const nextVersion = Number(maxVerRow?.max_ver || 0) + 1;
    const reqId = `mreq_cfg_v${nextVersion}_${nowSec}`;

    await ctx.db.run(
      `INSERT INTO ${p}membership_requirements
         (id, version, label, exchange_name, exchange_register_url, uid_label, referral_code,
          requires_first_trade, required_volume, reward_level, grace_period_days, status, metadata, created_at, updated_at)
       VALUES
         (:id, :ver, :label, :exname, :url, :uid_label, :ref_code,
          :req_trade, :req_vol, :rew_lvl, :grace, 'DRAFT', :meta, :now, :now)`,
      {
        ":id": reqId,
        ":ver": nextVersion,
        ":label": label,
        ":exname": exchangeName,
        ":url": rawRegisterUrl,
        ":uid_label": uidLabel,
        ":ref_code": referralCode,
        ":req_trade": requiresFirstTrade,
        ":req_vol": requiredVolume,
        ":rew_lvl": safeRewardLevel,
        ":grace": gracePeriodDays,
        ":meta": JSON.stringify(metadataObj),
        ":now": nowSec,
      }
    );

    const created = await ctx.db.get(
      `SELECT * FROM ${p}membership_requirements WHERE id = :id LIMIT 1`,
      { ":id": reqId }
    );

    const ip = extractClientIp(ctx.headers);
    await recordMembershipAudit(ctx.db, {
      adminId: ctx.user.id,
      adminUsername: ctx.user.username || null,
      action: "REQUIREMENT_CREATED",
      requirementId: reqId,
      detail: `Exchange: ${exchangeName}, Label: ${label}`,
      ip,
      nowSec,
    });

    const dto = created
      ? {
          ...created,
          version: Number(created.version),
          requires_first_trade: Boolean(Number(created.requires_first_trade || 0) === 1),
          required_volume: Number(created.required_volume || 0),
          grace_period_days: Number(created.grace_period_days || 14),
          metadata: safeParseJsonObject(created.metadata, {}),
        }
      : null;

    return ctx.json({ ok: true, status: "success", data: dto }, 201);
  }

  // ── 22. POST /api/admin/membership/requirements/activate ────────────────────
  async function handleActivateRequirement(ctx, paramRequirementIdOrVersion = null) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/membership/requirements/activate");
    const nowSec = resolveNowSec(ctx);
    const body = ctx.body || {};

    let target = null;
    if (paramRequirementIdOrVersion !== null && paramRequirementIdOrVersion !== undefined && String(paramRequirementIdOrVersion).trim() !== "") {
      const cleanParam = String(paramRequirementIdOrVersion).trim();
      if (/^\d+$/.test(cleanParam)) {
        target = await ctx.db.get(
          `SELECT * FROM ${p}membership_requirements WHERE version = :ver OR id = :id LIMIT 1`,
          { ":ver": Number(cleanParam), ":id": cleanParam }
        );
      } else {
        target = await ctx.db.get(
          `SELECT * FROM ${p}membership_requirements WHERE id = :id LIMIT 1`,
          { ":id": cleanParam }
        );
      }
    } else {
      const version = Number(body.version);
      if (!Number.isInteger(version) || version < 1) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "VALIDATION_ERROR",
            error: "version must be a positive integer",
            errors: [{ field: "version", message: "version must be a positive integer" }],
          },
          400
        );
      }
      target = await ctx.db.get(
        `SELECT * FROM ${p}membership_requirements WHERE version = :ver LIMIT 1`,
        { ":ver": version }
      );
    }

    if (!target) {
      return ctx.json(
        { ok: false, status: "error", error: "Requirement version not found", code: "NOT_FOUND" },
        404
      );
    }
    const version = Number(target.version);

    if (String(target.status).toUpperCase() === "ACTIVE") {
      return ctx.json({
        ok: true,
        status: "success",
        message: "Already active",
        data: {
          ...target,
          version: Number(target.version),
          requires_first_trade: Boolean(Number(target.requires_first_trade || 0) === 1),
          required_volume: Number(target.required_volume || 0),
          grace_period_days: Number(target.grace_period_days || 14),
          metadata: safeParseJsonObject(target.metadata, {}),
        },
      });
    }

    if (String(target.status).toUpperCase() === "ARCHIVED") {
      return ctx.json(
        { ok: false, status: "error", error: "Cannot activate an archived requirement", code: "ACTIVATION_FAILED" },
        409
      );
    }

    await ctx.db.run(
      `UPDATE ${p}membership_requirements
       SET status = 'ARCHIVED',
           expires_at = :now,
           updated_at = :now
       WHERE status = 'ACTIVE'`,
      { ":now": nowSec }
    );

    await ctx.db.run(
      `UPDATE ${p}membership_requirements
       SET status = 'ACTIVE',
           effective_at = :now,
           updated_at = :now
       WHERE version = :ver AND status != 'ARCHIVED'`,
      { ":ver": version, ":now": nowSec }
    );

    const activated = await ctx.db.get(
      `SELECT * FROM ${p}membership_requirements WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
    );
    if (!activated || Number(activated.version) !== version) {
      return ctx.json({ ok: false, status: "error", error: "Activation failed", code: "ACTIVATION_FAILED" }, 500);
    }

    const ip = extractClientIp(ctx.headers);
    await recordMembershipAudit(ctx.db, {
      adminId: ctx.user.id,
      adminUsername: ctx.user.username || null,
      action: "REQUIREMENT_ACTIVATED",
      requirementId: activated.id,
      detail: `Activated requirement v${version} (${target.exchange_name})`,
      ip,
      nowSec,
    });

    const dto = {
      ...activated,
      version: Number(activated.version),
      requires_first_trade: Boolean(Number(activated.requires_first_trade || 0) === 1),
      required_volume: Number(activated.required_volume || 0),
      grace_period_days: Number(activated.grace_period_days || 14),
      metadata: safeParseJsonObject(activated.metadata, {}),
    };

    return ctx.json({ ok: true, status: "success", data: dto });
  }

  return Object.freeze({
    handleGetStats,
    handleAdminMembershipStats: handleGetStats,
    handleListRequests,
    handleExportRequests,
    handleGetRequest,
    handleGetRequestDetail: handleGetRequest,
    handleApprove,
    handleApproveRequest: handleApprove,
    handleReject,
    handleRejectRequest: handleReject,
    handleSuspend,
    handleSuspendFromRequest: handleSuspend,
    handleReactivate,
    handleReactivateFromRequest: handleReactivate,
    handleBulkApprove,
    handleBulkApproveRequests: handleBulkApprove,
    handleBulkReject,
    handleBulkRejectRequests: handleBulkReject,
    handleListUsers,
    handleExportUsers,
    handleGetUserDetail,
    handleManualSuspend,
    handleSuspendUser: handleManualSuspend,
    handleManualReactivate,
    handleReactivateUser: handleManualReactivate,
    handleManualExpire,
    handleExpireUser: handleManualExpire,
    handleSetLevel,
    handleSetUserLevel: handleSetLevel,
    handleListLogs,
    handleExportLogs,
    handleListRequirements,
    handleCreateRequirement,
    handleActivateRequirement,
  });
}
