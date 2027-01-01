// ============================================================================
// Sub-batch 2A — Core Admin Endpoints (`tgcloud/lib/admin-core.js`)
// ============================================================================
// Implements the 19 Core Admin routes for Telegram Serverless:
//   1. GET    /api/admin/dashboard
//   2. GET    /api/admin/admins
//   3. POST   /api/admin/admins
//   4. PUT    /api/admin/admins/:id
//   5. DELETE /api/admin/admins/:id
//   6. GET    /api/admin/users
//   7. GET    /api/admin/users/:id/stats
//   8. GET    /api/admin/tickets
//   9. GET    /api/admin/tickets/:id/replies
//  10. PUT    /api/admin/tickets/:id/status
//  11. DELETE /api/admin/tickets/:id
//  12. GET    /api/admin/transactions
//  13. GET    /api/admin/referrals
//  14. GET    /api/admin/system-health
//  15. GET    /api/admin/broadcasts
//  16. POST   /api/admin/broadcasts
//  17. GET    /api/admin/rewards
//  18. PUT    /api/admin/rewards/:id/status
//  19. GET    /api/admin/logs
//
// Security & Runtime Invariants:
// - Pure V8 isolate compatibility (zero Node.js built-ins, zero process.env,
//   zero Buffer, zero npm packages, zero global URL/URLSearchParams).
// - Enforces `assertPublicDbProxyEnforced(ctx.db)` on every handler.
// - Parameterized SQL queries only (`:param` bindings).
// - Enforces R33 account deletion tombstones (`deleted_users`) on user-targeted
//   admin mutations (broadcast delivery, reward fulfillment, admin promotion).
// - Enforces SEC-08 control-character stripping and length bounds on all inputs.
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  VALID_ADMIN_ROLES,
  normalizeAdminRole,
  parseAdminPermissions,
} from "./security-boundary.js";
import {
  creditTokens,
  debitTokens,
  isLedgerMaintenanceLocked,
} from "./wallet-ledger.js";

export const ADMIN_WALLET_MAX_AMOUNT = 100000;
export const ADMIN_WALLET_MIN_REASON_LEN = 3;
export const ADMIN_WALLET_MAX_REASON_LEN = 500;
export const ADMIN_WALLET_REF_PREFIX = "adm_adj_";
const ADMIN_WALLET_AUDIT_TARGET_TYPE = "wallet_adjustment";
const ADMIN_WALLET_SOURCE = "admin_manual";
const ADMIN_WALLET_IDEM_RE = /^[A-Za-z0-9_.:-]{3,96}$/;
const ADMIN_WALLET_UID_RE = /^\d{1,20}$/;

export const VALID_TICKET_STATUSES = Object.freeze([
  "open",
  "answered",
  "in_progress",
  "closed",
  "resolved",
]);

export const VALID_REWARD_STATUSES = Object.freeze([
  "pending",
  "approved",
  "rejected",
  "delivered",
  "claimed",
]);

export const VALID_BROADCAST_TARGETS = Object.freeze([
  "all",
  "channel",
  "channel_joined",
  "active",
  "premium",
  "single",
  "specific",
]);

export const VALID_BROADCAST_MESSAGE_TYPES = Object.freeze([
  "text",
  "photo",
  "announcement",
]);

export const MAX_BROADCAST_CONTENT_LENGTH = 4000;
const PERM_KEY_REGEX = /^[a-zA-Z0-9._*-]+$/;

/**
 * SEC-08 input sanitizer: strips null bytes and control characters, normalizes string.
 */
export function sanitizeSec08Text(value, { allowNewlines = false, maxLength = 1000 } = {}) {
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

function parsePagination(query, defaultLimit = 25, maxLimit = 100) {
  const rawPage = Number(query?.get("page") || 1);
  const rawLimit = Number(query?.get("limit") || defaultLimit);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.min(maxLimit, Math.floor(rawLimit))
    : defaultLimit;
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

function safeParseJsonDetails(raw) {
  if (raw === null || raw === undefined || raw === "") return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : { raw };
    } catch {
      return { raw };
    }
  }
  return {};
}

function parseStoredPermissionsArray(rawPermissions) {
  if (Array.isArray(rawPermissions)) return rawPermissions;
  if (typeof rawPermissions === "string" && rawPermissions.trim()) {
    try {
      const parsed = JSON.parse(rawPermissions);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through
    }
  }
  return [];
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

async function isUserTombstoned(db, p, telegramId) {
  const uid = String(telegramId ?? "").trim();
  if (!uid) return false;
  const row = await db.get(
    `SELECT telegram_id FROM ${p}deleted_users WHERE telegram_id = :uid LIMIT 1`,
    { ":uid": uid }
  );
  return Boolean(row && row.telegram_id);
}

async function recordAdminAuditLog(db, p, { adminId, action, targetType = null, targetId = null, details = null, ip = null, nowSec }) {
  const safeAdminId = sanitizeSec08Text(adminId, { maxLength: 64 }) || "unknown";
  const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "admin_action";
  const safeTargetType = targetType ? sanitizeSec08Text(targetType, { maxLength: 64 }) : null;
  const safeTargetId = targetId !== undefined && targetId !== null ? sanitizeSec08Text(String(targetId), { maxLength: 128 }) : null;
  const serializedDetails = details !== undefined && details !== null
    ? JSON.stringify(details)
    : null;
  const ts = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);

  await db.run(
    `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
     VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
    {
      ":admin_id": safeAdminId,
      ":action": safeAction,
      ":target_type": safeTargetType,
      ":target_id": safeTargetId,
      ":details": serializedDetails,
      ":ip": ip,
      ":created_at": ts,
    }
  );
}

export function createAdminCoreHandlers({
  privilegedGateway,
  apiClient = null,
  prefix = "",
  nowMs = null,
}) {
  const p = prefix || "";

  function resolveNowSec(ctx) {
    const ms = ctx?.nowMs ?? (typeof nowMs === "function" ? nowMs() : nowMs) ?? Date.now();
    return Math.floor(Number(ms) / 1000);
  }

  // ── 1. GET /api/admin/dashboard ─────────────────────────────────────────────
  async function handleAdminDashboard(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/dashboard");
    const nowSec = resolveNowSec(ctx);
    const todayStart = nowSec - (nowSec % 86400);
    const dayAgo = nowSec - 86400;
    const weekAgo = nowSec - 7 * 86400;
    const monthAgo = nowSec - 30 * 86400;

    const [
      totalUsersRow,
      newTodayRow,
      newThisWeekRow,
      newThisMonthRow,
      activeUsersRow,
      active7dRow,
      active30dRow,
      channelMembersRow,
      joinedBotRow,
      openedMiniAppRow,
      premiumUsersRow,
      openTicketsRow,
      totalTicketsRow,
      tokensDistributedRow,
      tokensSpentRow,
      totalTransactionsRow,
      adminsCountRow,
      activeAlertsRow,
      triggeredTodayRow,
      totalReferralsRow,
      activeReferralsRow,
      wheelSpinsRow,
      pendingRewardsRow,
      activeCampaignsRow,
      totalAnalysesRow,
      recentLogsRows,
      recentAnalysesRows,
      recentTicketsRows,
    ] = await Promise.all([
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE created_at >= :todayStart`, { ":todayStart": todayStart }),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE created_at >= :weekAgo`, { ":weekAgo": weekAgo }),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE created_at >= :monthAgo`, { ":monthAgo": monthAgo }),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE last_active_at >= :dayAgo`, { ":dayAgo": dayAgo }),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE last_active_at >= :weekAgo`, { ":weekAgo": weekAgo }),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE last_active_at >= :monthAgo`, { ":monthAgo": monthAgo }),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE channel_joined = 1`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE bot_joined_at IS NOT NULL`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}users WHERE mini_app_opened_at IS NOT NULL`),
      ctx.db.get(
        `SELECT COUNT(DISTINCT u.telegram_id) AS cnt
         FROM ${p}users u
         LEFT JOIN ${p}membership_users mu
           ON mu.telegram_id = u.telegram_id
          AND mu.membership_status = 'APPROVED'
          AND mu.membership_level != 'FREE'
          AND (mu.expire_at IS NULL OR mu.expire_at > :now)
         WHERE COALESCE(u.is_premium, 0) = 1 OR mu.telegram_id IS NOT NULL`,
        { ":now": nowSec }
      ),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}tickets WHERE status = 'open'`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}tickets`),
      ctx.db.get(`SELECT COALESCE(SUM(amount), 0) AS total FROM ${p}token_transactions WHERE amount > 0 AND status = 'completed'`),
      ctx.db.get(`SELECT COALESCE(SUM(ABS(amount)), 0) AS total FROM ${p}token_transactions WHERE amount < 0 AND status = 'completed'`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}token_transactions`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}admins`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}price_alerts WHERE status = 'active'`),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}price_alerts WHERE status = 'triggered' AND triggered_at >= :todayStart`,
        { ":todayStart": todayStart }
      ),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}referrals`),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}referrals
         WHERE status IN ('active', 'joined', 'rewarded') OR channel_verified = 1 OR rewarded = 1`
      ),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}wheel_spins WHERE status = 'used'`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}rewards WHERE status = 'pending'`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}campaigns WHERE status = 'active'`),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}analyses`),
      ctx.db.all(
        `SELECT al.id, al.admin_id, al.action, al.target_type, al.target_id,
                al.details, al.created_at,
                COALESCE(u.username, u.first_name, al.admin_id) AS admin_name
         FROM ${p}admin_logs al
         LEFT JOIN ${p}users u ON u.telegram_id = al.admin_id
         ORDER BY al.created_at DESC, al.id DESC
         LIMIT 15`
      ),
      ctx.db.all(
        `SELECT id, coin, author, created_at
         FROM ${p}analyses
         ORDER BY created_at DESC, id DESC
         LIMIT 15`
      ),
      ctx.db.all(
        `SELECT id, user_id, title, status, created_at
         FROM ${p}tickets
         ORDER BY created_at DESC, id DESC
         LIMIT 15`
      ),
    ]);

    const totalUsers = Number(totalUsersRow?.cnt ?? 0);
    const joinedChannel = Number(channelMembersRow?.cnt ?? 0);
    const joinPercentage = totalUsers > 0 ? Math.round((joinedChannel / totalUsers) * 1000) / 10 : 0;
    const activeToday = Number(activeUsersRow?.cnt ?? 0);
    const activeThisWeek = Number(active7dRow?.cnt ?? 0);
    const activeThisMonth = Number(active30dRow?.cnt ?? 0);

    const stats = {
      total_users: totalUsers,
      new_today: Number(newTodayRow?.cnt ?? 0),
      new_this_week: Number(newThisWeekRow?.cnt ?? 0),
      new_this_month: Number(newThisMonthRow?.cnt ?? 0),
      active_users: activeToday,
      active_today: activeToday,
      active_7d: activeThisWeek,
      active_this_week: activeThisWeek,
      active_this_month: activeThisMonth,
      channel_members: joinedChannel,
      joined_channel: joinedChannel,
      join_percentage: joinPercentage,
      joined_bot: Number(joinedBotRow?.cnt ?? 0),
      opened_mini_app: Number(openedMiniAppRow?.cnt ?? 0),
      premium_users: Number(premiumUsersRow?.cnt ?? 0),
      open_tickets: Number(openTicketsRow?.cnt ?? 0),
      total_tickets: Number(totalTicketsRow?.cnt ?? 0),
      total_tokens_distributed: Number(tokensDistributedRow?.total ?? 0),
      total_tokens_spent: Number(tokensSpentRow?.total ?? 0),
      total_transactions: Number(totalTransactionsRow?.cnt ?? 0),
      admins_count: Number(adminsCountRow?.cnt ?? 0),
      active_alerts: Number(activeAlertsRow?.cnt ?? 0),
      triggered_today: Number(triggeredTodayRow?.cnt ?? 0),
      total_referrals: Number(totalReferralsRow?.cnt ?? 0),
      active_referrals: Number(activeReferralsRow?.cnt ?? 0),
      total_wheel_spins: Number(wheelSpinsRow?.cnt ?? 0),
      pending_rewards: Number(pendingRewardsRow?.cnt ?? 0),
      active_campaigns: Number(activeCampaignsRow?.cnt ?? 0),
      total_analyses: Number(totalAnalysesRow?.cnt ?? 0),
    };

    const recent_activity = {
      admin_logs: (recentLogsRows || []).map((row) => ({
        id: Number(row.id),
        admin_id: String(row.admin_id),
        admin_name: row.admin_name ? String(row.admin_name) : String(row.admin_id),
        action: String(row.action || ""),
        target_type: row.target_type ?? null,
        target_id: row.target_id ?? null,
        details: safeParseJsonDetails(row.details),
        created_at: Number(row.created_at || 0),
      })),
      analyses: (recentAnalysesRows || []).map((row) => ({
        id: String(row.id),
        coin: row.coin ?? null,
        author: row.author ?? null,
        created_at: Number(row.created_at || 0),
      })),
      tickets: (recentTicketsRows || []).map((row) => ({
        id: String(row.id),
        user_id: String(row.user_id),
        title: row.title ?? null,
        status: row.status ?? null,
        created_at: Number(row.created_at || 0),
      })),
    };

    return ctx.json({
      status: "success",
      stats,
      recent_activity,
    });
  }

  // ── 2. GET /api/admin/admins ────────────────────────────────────────────────
  async function handleAdminListAdmins(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/admins");
    const rows = await ctx.db.all(
      `SELECT a.id, a.telegram_id, a.role, a.permissions, a.active,
              a.created_by, a.created_at, a.updated_at,
              u.username, u.first_name, u.last_name
       FROM ${p}admins a
       LEFT JOIN ${p}users u ON u.telegram_id = a.telegram_id
       ORDER BY a.created_at ASC, a.id ASC`
    );

    const admins = (rows || []).map((r) => {
      const isActive = Number(r.active ?? 1) === 1;
      return {
        id: Number(r.id),
        telegram_id: String(r.telegram_id),
        role: String(r.role || "admin"),
        permissions: parseStoredPermissionsArray(r.permissions),
        active: isActive,
        is_active: isActive,
        created_by: r.created_by ?? null,
        created_at: Number(r.created_at || 0),
        updated_at: Number(r.updated_at || 0),
        username: r.username ?? null,
        first_name: r.first_name ?? null,
        last_name: r.last_name ?? null,
      };
    });

    return ctx.json({ status: "success", admins });
  }

  // ── 3. POST /api/admin/admins ───────────────────────────────────────────────
  async function handleAdminAddAdmin(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/admins");
    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const rawTelegramId = body.telegram_id !== undefined && body.telegram_id !== null
      ? String(body.telegram_id).trim()
      : "";

    if (!rawTelegramId || !/^\d{1,20}$/.test(rawTelegramId) || Number(rawTelegramId) <= 0) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: "telegram_id is required and must be a positive numeric Telegram ID",
          message: "telegram_id is required and must be a positive numeric Telegram ID",
        },
        422
      );
    }

    if (await isUserTombstoned(ctx.db, p, rawTelegramId)) {
      return ctx.json(
        {
          status: "error",
          code: "USER_TOMBSTONED",
          error: "Cannot promote a deleted account to administrator",
          message: "Cannot promote a deleted account to administrator",
        },
        409
      );
    }

    const rawRole = body.role !== undefined && body.role !== null ? String(body.role).trim().toLowerCase() : "admin";
    const normalizedRole = normalizeAdminRole(rawRole);
    if (!normalizedRole) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: `role must be one of: ${VALID_ADMIN_ROLES.join(", ")}`,
          message: `role must be one of: ${VALID_ADMIN_ROLES.join(", ")}`,
        },
        422
      );
    }

    const rawPermissions = body.permissions !== undefined ? body.permissions : [];
    if (!Array.isArray(rawPermissions) || !rawPermissions.every((x) => typeof x === "string" && PERM_KEY_REGEX.test(x) && x.length <= 64)) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: "permissions must be an array of valid permission strings",
          message: "permissions must be an array of valid permission strings",
        },
        422
      );
    }

    // Privilege escalation guard: non-super_admin cannot assign super_admin, wildcards, or unheld permissions
    if (!ctx.isSuperAdmin) {
      if (normalizedRole === "super_admin" || normalizedRole === "superadmin") {
        return ctx.json(
          {
            status: "error",
            code: "FORBIDDEN",
            error: "Only super_admin can assign super_admin role",
            message: "Only super_admin can assign super_admin role",
          },
          403
        );
      }
      if (
        rawPermissions.includes("*") ||
        rawPermissions.includes("all") ||
        rawPermissions.some((perm) => perm.includes("*"))
      ) {
        return ctx.json(
          {
            status: "error",
            code: "FORBIDDEN",
            error: "Only super_admin can grant wildcard permissions",
            message: "Only super_admin can grant wildcard permissions",
          },
          403
        );
      }
      for (const perm of rawPermissions) {
        if (!ctx.hasPermission(perm)) {
          return ctx.json(
            {
              status: "error",
              code: "FORBIDDEN",
              error: `Cannot grant permission you do not hold: ${perm}`,
              message: `Cannot grant permission you do not hold: ${perm}`,
            },
            403
          );
        }
      }
    }

    const existing = await ctx.db.get(
      `SELECT id, telegram_id FROM ${p}admins WHERE telegram_id = :tid LIMIT 1`,
      { ":tid": rawTelegramId }
    );
    if (existing) {
      return ctx.json(
        {
          status: "error",
          code: "CONFLICT",
          error: "Admin with this telegram_id already exists",
          message: "Admin with this telegram_id already exists",
        },
        409
      );
    }

    const effectiveRole = normalizedRole === "superadmin" ? "super_admin" : normalizedRole;
    const effectivePerms = effectiveRole === "super_admin"
      ? ["*"]
      : [...parseAdminPermissions(rawPermissions, effectiveRole)];
    const nowSec = resolveNowSec(ctx);

    await ctx.db.run(
      `INSERT INTO ${p}admins (telegram_id, role, permissions, active, created_by, created_at, updated_at)
       VALUES (:tid, :role, :perms, 1, :created_by, :now, :now)`,
      {
        ":tid": rawTelegramId,
        ":role": effectiveRole,
        ":perms": JSON.stringify(effectivePerms),
        ":created_by": String(ctx.user.id),
        ":now": nowSec,
      }
    );

    const createdRow = await ctx.db.get(
      `SELECT id, telegram_id, role, permissions, active, created_by, created_at, updated_at
       FROM ${p}admins
       WHERE telegram_id = :tid
       LIMIT 1`,
      { ":tid": rawTelegramId }
    );

    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "add_admin",
      targetType: "admin",
      targetId: rawTelegramId,
      details: { role: effectiveRole, permissions: effectivePerms },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    const isCreatedActive = Number(createdRow?.active ?? 1) === 1;
    const admin = {
      id: Number(createdRow?.id ?? 0),
      telegram_id: rawTelegramId,
      role: effectiveRole,
      permissions: effectivePerms,
      active: isCreatedActive,
      is_active: isCreatedActive,
      created_by: String(ctx.user.id),
      created_at: Number(createdRow?.created_at ?? nowSec),
      updated_at: Number(createdRow?.updated_at ?? nowSec),
    };

    return ctx.json({ status: "success", admin }, 201);
  }

  // ── 4. PUT /api/admin/admins/:id ────────────────────────────────────────────
  async function handleAdminUpdateAdmin(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/admins/:id");
    const idStr = String(rawId ?? "").trim();
    if (!/^\d+$/.test(idStr) || Number(idStr) <= 0) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "Valid numeric admin ID is required", message: "Valid numeric admin ID is required" },
        400
      );
    }
    const adminId = Number(idStr);

    const targetAdmin = await ctx.db.get(
      `SELECT id, telegram_id, role, permissions, active, created_by, created_at, updated_at
       FROM ${p}admins
       WHERE id = :id
       LIMIT 1`,
      { ":id": adminId }
    );
    if (!targetAdmin) {
      return ctx.json(
        { status: "error", code: "NOT_FOUND", error: "Admin not found", message: "Admin not found" },
        404
      );
    }

    if (targetAdmin.role === "super_admin" && !ctx.isSuperAdmin) {
      return ctx.json(
        {
          status: "error",
          code: "FORBIDDEN",
          error: "Cannot modify a super_admin account",
          message: "Cannot modify a super_admin account",
        },
        403
      );
    }

    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const { role, permissions, active } = body;

    if (role === undefined && permissions === undefined && active === undefined) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: "At least one field (role, permissions, active) is required",
          message: "At least one field (role, permissions, active) is required",
        },
        422
      );
    }

    let nextRole = String(targetAdmin.role || "admin");
    if (role !== undefined) {
      const normalized = normalizeAdminRole(String(role));
      if (!normalized) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            error: `role must be one of: ${VALID_ADMIN_ROLES.join(", ")}`,
            message: `role must be one of: ${VALID_ADMIN_ROLES.join(", ")}`,
          },
          422
        );
      }
      nextRole = normalized === "superadmin" ? "super_admin" : normalized;
    }

    if (
      permissions !== undefined &&
      (!Array.isArray(permissions) ||
        !permissions.every((x) => typeof x === "string" && PERM_KEY_REGEX.test(x) && x.length <= 64))
    ) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: "permissions must be an array of valid permission strings",
          message: "permissions must be an array of valid permission strings",
        },
        422
      );
    }

    if (!ctx.isSuperAdmin) {
      if (role !== undefined && (nextRole === "super_admin" || nextRole === "superadmin")) {
        return ctx.json(
          {
            status: "error",
            code: "FORBIDDEN",
            error: "Only super_admin can assign super_admin role",
            message: "Only super_admin can assign super_admin role",
          },
          403
        );
      }
      if (permissions !== undefined) {
        if (
          permissions.includes("*") ||
          permissions.includes("all") ||
          permissions.some((perm) => perm.includes("*"))
        ) {
          return ctx.json(
            {
              status: "error",
              code: "FORBIDDEN",
              error: "Only super_admin can grant wildcard permissions",
              message: "Only super_admin can grant wildcard permissions",
            },
            403
          );
        }
        for (const perm of permissions) {
          if (!ctx.hasPermission(perm)) {
            return ctx.json(
              {
                status: "error",
                code: "FORBIDDEN",
                error: `Cannot grant permission you do not hold: ${perm}`,
                message: `Cannot grant permission you do not hold: ${perm}`,
              },
              403
            );
          }
        }
      }
      if (
        String(targetAdmin.telegram_id) === String(ctx.user.id) &&
        (role !== undefined || permissions !== undefined)
      ) {
        return ctx.json(
          {
            status: "error",
            code: "FORBIDDEN",
            error: "Cannot modify your own role or permissions",
            message: "Cannot modify your own role or permissions",
          },
          403
        );
      }
    }

    const nextPerms =
      nextRole === "super_admin"
        ? ["*"]
        : permissions !== undefined
          ? [...parseAdminPermissions(permissions, nextRole)]
          : parseStoredPermissionsArray(targetAdmin.permissions);

    const nextActive =
      active !== undefined
        ? active === true || active === 1 || active === "1" || active === "true"
          ? 1
          : 0
        : Number(targetAdmin.active) === 1
          ? 1
          : 0;

    const nowSec = resolveNowSec(ctx);

    await ctx.db.run(
      `UPDATE ${p}admins
       SET role = :role,
           permissions = :perms,
           active = :active,
           updated_at = :now
       WHERE id = :id`,
      {
        ":role": nextRole,
        ":perms": JSON.stringify(nextPerms),
        ":active": nextActive,
        ":now": nowSec,
        ":id": adminId,
      }
    );

    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "update_admin",
      targetType: "admin",
      targetId: String(adminId),
      details: { role: nextRole, permissions: nextPerms, active: nextActive },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    const isUpdatedActive = nextActive === 1;
    const updated = {
      id: adminId,
      telegram_id: String(targetAdmin.telegram_id),
      role: nextRole,
      permissions: nextPerms,
      active: isUpdatedActive,
      is_active: isUpdatedActive,
      created_by: targetAdmin.created_by ?? null,
      created_at: Number(targetAdmin.created_at || 0),
      updated_at: nowSec,
    };

    return ctx.json({ status: "success", admin: updated });
  }

  // ── 5. DELETE /api/admin/admins/:id ─────────────────────────────────────────
  async function handleAdminDeleteAdmin(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/admins/:id");
    const idStr = String(rawId ?? "").trim();
    if (!/^\d+$/.test(idStr) || Number(idStr) <= 0) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "Valid numeric admin ID is required", message: "Valid numeric admin ID is required" },
        400
      );
    }
    const adminId = Number(idStr);

    const target = await ctx.db.get(
      `SELECT id, telegram_id, role FROM ${p}admins WHERE id = :id LIMIT 1`,
      { ":id": adminId }
    );
    if (!target) {
      return ctx.json(
        { status: "error", code: "NOT_FOUND", error: "Admin not found", message: "Admin not found" },
        404
      );
    }

    if (target.role === "super_admin") {
      return ctx.json(
        {
          status: "error",
          code: "FORBIDDEN",
          error: "Cannot delete a super_admin",
          message: "Cannot delete a super_admin",
        },
        403
      );
    }

    await ctx.db.run(`DELETE FROM ${p}admins WHERE id = :id`, { ":id": adminId });

    const nowSec = resolveNowSec(ctx);
    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "delete_admin",
      targetType: "admin",
      targetId: String(adminId),
      details: { telegram_id: String(target.telegram_id), role: String(target.role) },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    return ctx.json({ status: "success", deleted: true });
  }

  // ── 6. GET /api/admin/users ─────────────────────────────────────────────────
  async function handleAdminListUsers(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/users");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);
    const rawSearch = sanitizeSec08Text(ctx.query.get("search") || "", { maxLength: 120 });
    const nowSec = resolveNowSec(ctx);
    const activeThreshold = nowSec - 30 * 86400;

    const params = {
      ":now": nowSec,
      ":limit": limit,
      ":offset": offset,
    };

    let whereSql = "";
    if (rawSearch) {
      params[":q"] = `%${escapeSqlLikePattern(rawSearch)}%`;
      whereSql = `WHERE (
        LOWER(COALESCE(u.username, '')) LIKE :q ESCAPE '\\'
        OR LOWER(COALESCE(u.first_name, '')) LIKE :q ESCAPE '\\'
        OR LOWER(COALESCE(u.last_name, '')) LIKE :q ESCAPE '\\'
        OR CAST(u.telegram_id AS TEXT) LIKE :q ESCAPE '\\'
      )`;
    }

    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT u.telegram_id, u.username, u.first_name, u.last_name,
                u.lang, u.channel_joined, u.channel_verified_at,
                u.created_at, u.updated_at, u.last_active_at,
                u.bot_joined_at, u.mini_app_opened_at,
                COALESCE(u.is_premium, 0) AS telegram_is_premium,
                CASE WHEN mu.telegram_id IS NOT NULL THEN 1 ELSE 0 END AS is_app_premium,
                COALESCE(mu.membership_level, 'FREE') AS membership_level,
                COALESCE(mu.membership_status, 'NONE') AS membership_status,
                mu.expire_at AS membership_expire_at,
                COALESCE(tb.balance, 0) AS token_balance
         FROM ${p}users u
         LEFT JOIN ${p}token_balances tb ON tb.user_id = u.telegram_id
         LEFT JOIN ${p}membership_users mu
           ON mu.telegram_id = u.telegram_id
          AND mu.membership_status = 'APPROVED'
          AND mu.membership_level != 'FREE'
          AND (mu.expire_at IS NULL OR mu.expire_at > :now)
         ${whereSql}
         ORDER BY u.created_at DESC, u.telegram_id DESC
         LIMIT :limit OFFSET :offset`,
        params
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}users u ${whereSql}`,
        rawSearch ? { ":q": params[":q"] } : {}
      ),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const users = (rows || []).map((r) => {
      const lastActive = r.last_active_at !== null && r.last_active_at !== undefined ? Number(r.last_active_at) : null;
      const isTelegramPremium = Number(r.telegram_is_premium) === 1;
      const isAppPremium = Number(r.is_app_premium) === 1;
      return {
        telegram_id: String(r.telegram_id),
        username: r.username ?? null,
        first_name: r.first_name ?? null,
        last_name: r.last_name ?? null,
        lang: r.lang || "fa",
        language: r.lang || "fa",
        channel_joined: Number(r.channel_joined || 0),
        channel_verified_at: r.channel_verified_at ? Number(r.channel_verified_at) : null,
        created_at: Number(r.created_at || 0),
        updated_at: Number(r.updated_at || 0),
        last_active_at: lastActive,
        last_active: lastActive,
        bot_joined_at: r.bot_joined_at ? Number(r.bot_joined_at) : null,
        mini_app_opened_at: r.mini_app_opened_at ? Number(r.mini_app_opened_at) : null,
        is_premium: isTelegramPremium,
        is_app_premium: isAppPremium,
        telegram_is_premium: isTelegramPremium,
        membership_level: String(r.membership_level || "FREE"),
        membership_status: String(r.membership_status || "NONE"),
        membership_expire_at: r.membership_expire_at ? Number(r.membership_expire_at) : null,
        is_active: Boolean(lastActive && lastActive >= activeThreshold),
        token_balance: Number(r.token_balance ?? 0),
      };
    });

    return ctx.json({
      status: "success",
      users,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 7. GET /api/admin/users/:id/stats ───────────────────────────────────────
  async function handleAdminUserStats(ctx, rawUserId) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/users/:id/stats");
    const userId = sanitizeSec08Text(rawUserId, { maxLength: 64 });
    if (!userId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "User ID is required", message: "User ID is required" },
        400
      );
    }

    const nowSec = resolveNowSec(ctx);
    const row = await ctx.db.get(
      `SELECT u.telegram_id, u.username, u.first_name, u.last_name,
              u.lang, u.channel_joined, u.channel_verified_at,
              u.created_at, u.updated_at, u.last_active_at,
              u.bot_joined_at, u.mini_app_opened_at,
              COALESCE(u.is_premium, 0) AS telegram_is_premium,
              CASE WHEN mu.telegram_id IS NOT NULL THEN 1 ELSE 0 END AS is_app_premium,
              COALESCE(mu.membership_level, 'FREE') AS membership_level,
              COALESCE(mu.membership_status, 'NONE') AS membership_status,
              mu.expire_at AS membership_expire_at,
              COALESCE(tb.balance, 0) AS token_balance,
              (SELECT COUNT(*) FROM ${p}referrals rf WHERE rf.inviter_id = u.telegram_id) AS referral_count
       FROM ${p}users u
       LEFT JOIN ${p}token_balances tb ON tb.user_id = u.telegram_id
       LEFT JOIN ${p}membership_users mu
         ON mu.telegram_id = u.telegram_id
        AND mu.membership_status = 'APPROVED'
        AND mu.membership_level != 'FREE'
        AND (mu.expire_at IS NULL OR mu.expire_at > :now)
       WHERE u.telegram_id = :uid
       LIMIT 1`,
      { ":uid": userId, ":now": nowSec }
    );

    if (!row) {
      return ctx.json(
        { status: "error", code: "NOT_FOUND", error: "User not found", message: "User not found" },
        404
      );
    }

    const lastActive = row.last_active_at !== null && row.last_active_at !== undefined ? Number(row.last_active_at) : null;
    const isTelegramPremium = Number(row.telegram_is_premium) === 1;
    const isAppPremium = Number(row.is_app_premium) === 1;

    const user = {
      telegram_id: String(row.telegram_id),
      username: row.username ?? null,
      first_name: row.first_name ?? null,
      last_name: row.last_name ?? null,
      lang: row.lang || "fa",
      language: row.lang || "fa",
      channel_joined: Number(row.channel_joined || 0),
      channel_verified_at: row.channel_verified_at ? Number(row.channel_verified_at) : null,
      created_at: Number(row.created_at || 0),
      updated_at: Number(row.updated_at || 0),
      last_active_at: lastActive,
      last_active: lastActive,
      bot_joined_at: row.bot_joined_at ? Number(row.bot_joined_at) : null,
      mini_app_opened_at: row.mini_app_opened_at ? Number(row.mini_app_opened_at) : null,
      is_premium: isTelegramPremium,
      is_app_premium: isAppPremium,
      telegram_is_premium: isTelegramPremium,
      membership_level: String(row.membership_level || "FREE"),
      membership_status: String(row.membership_status || "NONE"),
      membership_expire_at: row.membership_expire_at ? Number(row.membership_expire_at) : null,
      token_balance: Number(row.token_balance ?? 0),
      referral_count: Number(row.referral_count ?? 0),
    };

    return ctx.json({ status: "success", user });
  }

  // ── 8. GET /api/admin/tickets ───────────────────────────────────────────────
  async function handleAdminListTickets(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/tickets");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);
    const statusFilter = sanitizeSec08Text(ctx.query.get("status") || "", { maxLength: 32 });

    const params = { ":limit": limit, ":offset": offset };
    let whereSql = "";
    if (statusFilter) {
      whereSql = "WHERE t.status = :status";
      params[":status"] = statusFilter;
    }

    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT t.id, t.user_id, t.user_name, t.title, t.body, t.status,
                t.created_at, t.updated_at,
                u.username, u.first_name, u.last_name
         FROM ${p}tickets t
         LEFT JOIN ${p}users u ON u.telegram_id = t.user_id
         ${whereSql}
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT :limit OFFSET :offset`,
        params
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}tickets t ${whereSql}`,
        statusFilter ? { ":status": statusFilter } : {}
      ),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const tickets = (rows || []).map((r) => ({
      id: r.id,
      user_id: String(r.user_id),
      user_name: String(r.user_name || r.username || r.first_name || r.user_id),
      title: String(r.title || ""),
      subject: String(r.title || ""),
      body: String(r.body || ""),
      message: String(r.body || ""),
      status: String(r.status || "open"),
      created_at: Number(r.created_at || 0),
      updated_at: Number(r.updated_at || 0),
      username: r.username ?? null,
      first_name: r.first_name ?? null,
      last_name: r.last_name ?? null,
    }));

    return ctx.json({
      status: "success",
      tickets,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 9. GET /api/admin/tickets/:id/replies ───────────────────────────────────
  async function handleAdminListTicketReplies(ctx, rawTicketId) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/tickets/:id/replies");
    const ticketId = sanitizeSec08Text(rawTicketId, { maxLength: 64 });
    if (!ticketId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "Ticket ID is required", message: "Ticket ID is required" },
        400
      );
    }

    const rows = await ctx.db.all(
      `SELECT id, ticket_id, sender_type, sender_id, message, created_at
       FROM ${p}ticket_replies
       WHERE ticket_id = :tid
       ORDER BY created_at ASC, id ASC`,
      { ":tid": ticketId }
    );

    const replies = (rows || []).map((r) => ({
      id: r.id,
      ticket_id: r.ticket_id,
      user_id: r.sender_id ?? null,
      sender_id: r.sender_id ?? null,
      sender_type: String(r.sender_type || "user"),
      body: String(r.message || ""),
      message: String(r.message || ""),
      is_admin_reply: r.sender_type === "admin",
      created_at: Number(r.created_at || 0),
    }));

    return ctx.json({ status: "success", replies });
  }

  // ── 10. PUT /api/admin/tickets/:id/status ───────────────────────────────────
  async function handleAdminUpdateTicketStatus(ctx, rawTicketId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/tickets/:id/status");
    const ticketId = sanitizeSec08Text(rawTicketId, { maxLength: 64 });
    if (!ticketId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "Ticket ID is required", message: "Ticket ID is required" },
        400
      );
    }

    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const nextStatus = sanitizeSec08Text(body.status || "", { maxLength: 32 }).toLowerCase();
    if (!VALID_TICKET_STATUSES.includes(nextStatus)) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_STATUS",
          error: `status must be one of: ${VALID_TICKET_STATUSES.join(", ")}`,
          message: `status must be one of: ${VALID_TICKET_STATUSES.join(", ")}`,
        },
        422
      );
    }

    const existing = await ctx.db.get(
      `SELECT id, user_id, user_name, title, body, status, created_at, updated_at
       FROM ${p}tickets
       WHERE id = :tid
       LIMIT 1`,
      { ":tid": ticketId }
    );
    if (!existing) {
      return ctx.json(
        { status: "error", code: "NOT_FOUND", error: "Ticket not found", message: "Ticket not found" },
        404
      );
    }

    const nowSec = resolveNowSec(ctx);
    await ctx.db.run(
      `UPDATE ${p}tickets SET status = :status, updated_at = :now WHERE id = :tid`,
      { ":status": nextStatus, ":now": nowSec, ":tid": ticketId }
    );

    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "update_ticket_status",
      targetType: "ticket",
      targetId: String(ticketId),
      details: { previous_status: existing.status, status: nextStatus },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    const ticket = {
      id: existing.id,
      user_id: String(existing.user_id),
      user_name: String(existing.user_name || existing.user_id),
      title: String(existing.title || ""),
      subject: String(existing.title || ""),
      body: String(existing.body || ""),
      message: String(existing.body || ""),
      status: nextStatus,
      created_at: Number(existing.created_at || 0),
      updated_at: nowSec,
    };

    return ctx.json({ status: "success", ticket });
  }

  // ── 11. DELETE /api/admin/tickets/:id ───────────────────────────────────────
  async function handleAdminDeleteTicket(ctx, rawTicketId) {
    assertPublicDbProxyEnforced(ctx.db, "DELETE /api/admin/tickets/:id");
    const ticketId = sanitizeSec08Text(rawTicketId, { maxLength: 64 });
    if (!ticketId) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "Ticket ID is required", message: "Ticket ID is required" },
        400
      );
    }

    const existing = await ctx.db.get(
      `SELECT id, user_id, title, status FROM ${p}tickets WHERE id = :tid LIMIT 1`,
      { ":tid": ticketId }
    );
    if (!existing) {
      return ctx.json(
        { status: "error", code: "NOT_FOUND", error: "Ticket not found", message: "Ticket not found" },
        404
      );
    }

    await ctx.db.run(`DELETE FROM ${p}ticket_replies WHERE ticket_id = :tid`, { ":tid": ticketId });
    await ctx.db.run(`DELETE FROM ${p}tickets WHERE id = :tid`, { ":tid": ticketId });

    const nowSec = resolveNowSec(ctx);
    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "delete_ticket",
      targetType: "ticket",
      targetId: String(ticketId),
      details: { user_id: String(existing.user_id) },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    return ctx.json({ status: "success", deleted: true });
  }

  // ── 12. GET /api/admin/transactions ─────────────────────────────────────────
  async function handleAdminListTransactions(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/transactions");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);
    const userIdFilter = sanitizeSec08Text(ctx.query.get("user_id") || "", { maxLength: 64 });
    const typeFilter = sanitizeSec08Text(ctx.query.get("type") || "", { maxLength: 64 });

    const conditions = [];
    const filterParams = {};
    if (userIdFilter) {
      conditions.push("tt.user_id = :user_id");
      filterParams[":user_id"] = userIdFilter;
    }
    if (typeFilter) {
      conditions.push("tt.tx_type = :tx_type");
      filterParams[":tx_type"] = typeFilter;
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT tt.id, tt.user_id, tt.amount, tt.tx_type, tt.status,
                tt.description, tt.ref_id, tt.source, tt.created_at,
                u.username, u.first_name
         FROM ${p}token_transactions tt
         LEFT JOIN ${p}users u ON u.telegram_id = tt.user_id
         ${whereSql}
         ORDER BY tt.created_at DESC, tt.id DESC
         LIMIT :limit OFFSET :offset`,
        { ...filterParams, ":limit": limit, ":offset": offset }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}token_transactions tt ${whereSql}`,
        filterParams
      ),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const transactions = (rows || []).map((r) => ({
      id: Number(r.id),
      user_id: String(r.user_id),
      amount: Number(r.amount || 0),
      type: String(r.tx_type || ""),
      tx_type: String(r.tx_type || ""),
      status: String(r.status || "completed"),
      description: r.description ?? "",
      ref_id: r.ref_id ?? null,
      source: r.source ?? "system",
      created_at: Number(r.created_at || 0),
      username: r.username ?? null,
      first_name: r.first_name ?? null,
    }));

    return ctx.json({
      status: "success",
      transactions,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 13. GET /api/admin/referrals ────────────────────────────────────────────
  async function handleAdminListReferrals(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/referrals");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);
    const rawSearch = sanitizeSec08Text(ctx.query.get("search") || "", { maxLength: 120 });

    const filterParams = {};
    let whereSql = "";
    if (rawSearch) {
      filterParams[":q"] = `%${escapeSqlLikePattern(rawSearch)}%`;
      whereSql = `WHERE (
        LOWER(COALESCE(u.username, '')) LIKE :q ESCAPE '\\'
        OR LOWER(COALESCE(u.first_name, '')) LIKE :q ESCAPE '\\'
        OR LOWER(COALESCE(u.last_name, '')) LIKE :q ESCAPE '\\'
        OR CAST(rf.inviter_id AS TEXT) LIKE :q ESCAPE '\\'
      )`;
    }

    // Anti-Cartesian aggregation: earned_tokens is computed via a correlated subquery
    // on token_transactions rather than a LEFT JOIN that would multiply referral rows.
    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT rf.inviter_id,
                u.username AS inviter_username,
                u.first_name AS inviter_first_name,
                u.last_name AS inviter_last_name,
                COUNT(rf.id) AS total_referrals,
                SUM(CASE WHEN rf.status IN ('active', 'joined', 'rewarded') OR rf.channel_verified = 1 OR rf.rewarded = 1 THEN 1 ELSE 0 END) AS active_referrals,
                SUM(CASE WHEN rf.status = 'rewarded' OR rf.rewarded = 1 THEN 1 ELSE 0 END) AS rewarded_referrals,
                COALESCE((
                  SELECT SUM(tt.amount)
                  FROM ${p}token_transactions tt
                  WHERE tt.user_id = rf.inviter_id
                    AND tt.tx_type = 'referral_reward'
                    AND tt.status = 'completed'
                ), 0) AS earned_tokens,
                MAX(rf.created_at) AS last_referral_at
         FROM ${p}referrals rf
         LEFT JOIN ${p}users u ON u.telegram_id = rf.inviter_id
         ${whereSql}
         GROUP BY rf.inviter_id, u.username, u.first_name, u.last_name
         ORDER BY total_referrals DESC, last_referral_at DESC
         LIMIT :limit OFFSET :offset`,
        { ...filterParams, ":limit": limit, ":offset": offset }
      ),
      ctx.db.get(
        `SELECT COUNT(DISTINCT rf.inviter_id) AS cnt
         FROM ${p}referrals rf
         LEFT JOIN ${p}users u ON u.telegram_id = rf.inviter_id
         ${whereSql}`,
        filterParams
      ),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const referrals = (rows || []).map((r) => {
      const inviterId = String(r.inviter_id);
      const username = r.inviter_username ?? null;
      const firstName = r.inviter_first_name ?? null;
      const lastName = r.inviter_last_name ?? null;
      const userName = firstName || username || inviterId;
      return {
        inviter_id: inviterId,
        user_id: inviterId,
        telegram_id: inviterId,
        username,
        first_name: firstName,
        user_name: String(userName),
        inviter_username: username,
        inviter_first_name: firstName,
        inviter_last_name: lastName,
        total_referrals: Number(r.total_referrals ?? 0),
        active_referrals: Number(r.active_referrals ?? 0),
        rewarded_referrals: Number(r.rewarded_referrals ?? 0),
        earned_tokens: Number(r.earned_tokens ?? 0),
        last_referral_at: r.last_referral_at ? Number(r.last_referral_at) : null,
      };
    });

    return ctx.json({
      status: "success",
      referrals,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 14. GET /api/admin/system-health ────────────────────────────────────────
  async function handleAdminSystemHealth(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/system-health");
    const services = {};
    const nowSec = resolveNowSec(ctx);

    // 1. SQLite Database check
    const dbStartMs = Date.now();
    try {
      const probe = await ctx.db.get(`SELECT 1 AS ok`);
      const latencyMs = Math.max(0, Date.now() - dbStartMs);
      services.database = {
        name: "database",
        label: "SQLite Database",
        status: probe && Number(probe.ok) === 1 ? "healthy" : "warning",
        latency_ms: latencyMs,
        detail: "Operational",
      };
    } catch {
      services.database = {
        name: "database",
        label: "SQLite Database",
        status: "down",
        latency_ms: Math.max(0, Date.now() - dbStartMs),
        detail: "Database probe failed",
      };
    }

    // 2. Telegram Bot configuration check (boolean check via privilegedGateway; never exposes secrets)
    let botConfigured = false;
    try {
      if (privilegedGateway && typeof privilegedGateway.isBotConfigured === "function") {
        botConfigured = Boolean(await privilegedGateway.isBotConfigured());
      } else if (apiClient && typeof apiClient.sendMessage === "function") {
        botConfigured = true;
      }
    } catch {
      botConfigured = false;
    }
    const isBotReady = botConfigured || Boolean(apiClient);
    services.telegram = {
      name: "telegram",
      label: "Telegram Bot API",
      status: isBotReady ? "healthy" : "warning",
      detail: isBotReady ? "Configured" : "Not configured",
    };

    // 3. Notification queue check
    try {
      const qRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}notification_queue WHERE status = 'pending'`
      );
      const pendingCount = Number(qRow?.cnt ?? 0);
      services.notification_queue = {
        name: "notification_queue",
        label: "Notification Queue",
        status: pendingCount < 5000 ? "healthy" : "warning",
        pending_count: pendingCount,
        detail: `${pendingCount} pending items in queue`,
      };
    } catch {
      services.notification_queue = {
        name: "notification_queue",
        label: "Notification Queue",
        status: "warning",
        detail: "Queue status unavailable",
      };
    }

    // 4. Telegram Serverless Runtime check
    services.serverless_runtime = {
      name: "serverless_runtime",
      label: "Telegram Serverless Runtime",
      status: "healthy",
      detail: "Active",
    };

    const serviceList = Object.values(services);
    const healthyCount = serviceList.filter((s) => s.status === "healthy").length;
    const warningCount = serviceList.filter((s) => s.status === "warning").length;
    const downCount = serviceList.filter((s) => s.status === "down").length;
    const allHealthy = serviceList.every((s) => s.status === "healthy");

    const summary = {
      all_healthy: allHealthy,
      total: serviceList.length,
      total_services: serviceList.length,
      healthy: healthyCount,
      warning: warningCount,
      down: downCount,
      degraded: warningCount,
      error: downCount,
      checked_at: new Date(nowSec * 1000).toISOString(),
    };

    return ctx.json({
      status: "success",
      services,
      summary,
      timestamp: nowSec,
    });
  }

  // ── 15. GET /api/admin/broadcasts ───────────────────────────────────────────
  async function handleAdminListBroadcasts(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/broadcasts");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);

    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT id, sender_id, target_type, target_value, message_type,
                content, status, sent_count, failed_count, created_at
         FROM ${p}broadcasts
         ORDER BY created_at DESC, id DESC
         LIMIT :limit OFFSET :offset`,
        { ":limit": limit, ":offset": offset }
      ),
      ctx.db.get(`SELECT COUNT(*) AS cnt FROM ${p}broadcasts`),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const broadcasts = (rows || []).map((r) => ({
      id: Number(r.id),
      sender_id: String(r.sender_id),
      target_type: String(r.target_type || "all"),
      target_value: r.target_value ?? null,
      message_type: String(r.message_type || "text"),
      content: String(r.content || ""),
      status: String(r.status || "pending"),
      sent_count: Number(r.sent_count ?? 0),
      failed_count: Number(r.failed_count ?? 0),
      created_at: Number(r.created_at || 0),
    }));

    return ctx.json({
      status: "success",
      broadcasts,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 16. POST /api/admin/broadcasts ──────────────────────────────────────────
  async function handleAdminCreateBroadcast(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/broadcasts");
    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};

    const rawContent = body.content !== undefined && body.content !== null
      ? body.content
      : body.message !== undefined && body.message !== null
        ? body.message
        : "";

    if (typeof rawContent !== "string") {
      return ctx.json(
        { status: "error", code: "VALIDATION_ERROR", error: "content is required", message: "content is required" },
        422
      );
    }

    const strippedContent = rawContent
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .trim();

    if (!strippedContent) {
      return ctx.json(
        { status: "error", code: "VALIDATION_ERROR", error: "content is required", message: "content is required" },
        422
      );
    }

    if (strippedContent.length > MAX_BROADCAST_CONTENT_LENGTH) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: `content must be ${MAX_BROADCAST_CONTENT_LENGTH} characters or less`,
          message: `content must be ${MAX_BROADCAST_CONTENT_LENGTH} characters or less`,
        },
        422
      );
    }

    const targetType = body.target_type !== undefined && body.target_type !== null
      ? sanitizeSec08Text(body.target_type, { maxLength: 32 }).toLowerCase()
      : "all";

    if (!VALID_BROADCAST_TARGETS.includes(targetType)) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: `target_type must be one of: ${VALID_BROADCAST_TARGETS.join(", ")}`,
          message: `target_type must be one of: ${VALID_BROADCAST_TARGETS.join(", ")}`,
        },
        422
      );
    }

    const messageType = body.message_type !== undefined && body.message_type !== null
      ? sanitizeSec08Text(body.message_type, { maxLength: 32 }).toLowerCase()
      : "text";

    if (!VALID_BROADCAST_MESSAGE_TYPES.includes(messageType)) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          error: `message_type must be one of: ${VALID_BROADCAST_MESSAGE_TYPES.join(", ")}`,
          message: `message_type must be one of: ${VALID_BROADCAST_MESSAGE_TYPES.join(", ")}`,
        },
        422
      );
    }

    const targetValue = body.target_value !== undefined && body.target_value !== null
      ? sanitizeSec08Text(String(body.target_value), { maxLength: 128 })
      : null;

    const nowSec = resolveNowSec(ctx);
    let recipientIds = [];

    if (targetType === "single" || targetType === "specific") {
      if (!targetValue) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            error: `target_value is required when target_type is ${targetType}`,
            message: `target_value is required when target_type is ${targetType}`,
          },
          422
        );
      }
      if (await isUserTombstoned(ctx.db, p, targetValue)) {
        return ctx.json(
          {
            status: "error",
            code: "USER_TOMBSTONED",
            error: "Cannot send broadcast to a deleted account",
            message: "Cannot send broadcast to a deleted account",
          },
          409
        );
      }
      const singleUser = await ctx.db.get(
        `SELECT telegram_id FROM ${p}users WHERE telegram_id = :uid LIMIT 1`,
        { ":uid": targetValue }
      );
      if (!singleUser) {
        return ctx.json(
          {
            status: "error",
            code: "USER_NOT_FOUND",
            error: "Target user not found",
            message: "Target user not found",
          },
          404
        );
      }
      recipientIds = [String(singleUser.telegram_id)];
    } else {
      let audienceClause = "";
      const audienceParams = {};
      if (targetType === "channel" || targetType === "channel_joined") {
        audienceClause = "AND u.channel_joined = 1";
      } else if (targetType === "active") {
        audienceClause = "AND u.last_active_at >= :weekAgo";
        audienceParams[":weekAgo"] = nowSec - 7 * 86400;
      } else if (targetType === "premium") {
        audienceClause = `AND (
          COALESCE(u.is_premium, 0) = 1
          OR EXISTS (
            SELECT 1 FROM ${p}membership_users mu
            WHERE mu.telegram_id = u.telegram_id
              AND mu.membership_status = 'APPROVED'
              AND mu.membership_level != 'FREE'
              AND (mu.expire_at IS NULL OR mu.expire_at > :now)
          )
        )`;
        audienceParams[":now"] = nowSec;
      }

      const targetRows = await ctx.db.all(
        `SELECT u.telegram_id
         FROM ${p}users u
         WHERE NOT EXISTS (
           SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = u.telegram_id
         )
         ${audienceClause}
         ORDER BY u.created_at ASC
         LIMIT 500`,
        audienceParams
      );
      recipientIds = (targetRows || []).map((r) => String(r.telegram_id));
    }

    const insertRes = await ctx.db.run(
      `INSERT INTO ${p}broadcasts
         (sender_id, target_type, target_value, message_type, content, status, sent_count, failed_count, created_at)
       VALUES
         (:sender_id, :target_type, :target_value, :message_type, :content, 'sending', 0, 0, :now)`,
      {
        ":sender_id": String(ctx.user.id),
        ":target_type": targetType,
        ":target_value": targetValue,
        ":message_type": messageType,
        ":content": strippedContent,
        ":now": nowSec,
      }
    );

    let broadcastId = Number(insertRes?.lastInsertRowid ?? 0);
    if (!broadcastId) {
      const latestRow = await ctx.db.get(
        `SELECT id FROM ${p}broadcasts WHERE sender_id = :sender_id ORDER BY id DESC LIMIT 1`,
        { ":sender_id": String(ctx.user.id) }
      );
      broadcastId = Number(latestRow?.id ?? 0);
    }

    let sentCount = 0;
    let failedCount = 0;

    for (const uid of recipientIds) {
      try {
        const notifId = `bc_${broadcastId}_${uid}_${nowSec}`;
        // R33 writer fence on notifications: only insert if user exists in `users` and NOT in `deleted_users`
        const notifRes = await ctx.db.run(
          `INSERT INTO ${p}notifications
             (id, user_id, title, message, type, category, priority, read_status, created_at)
           SELECT :id, :uid, :title, :message, 'announcement', 'announcement', 'high', 0, :now
           WHERE EXISTS (SELECT 1 FROM ${p}users u WHERE u.telegram_id = :uid)
             AND NOT EXISTS (SELECT 1 FROM ${p}deleted_users du WHERE du.telegram_id = :uid)`,
          {
            ":id": notifId,
            ":uid": uid,
            ":title": "اطلاعیه",
            ":message": strippedContent,
            ":now": nowSec,
          }
        );

        const inserted = Number(notifRes?.rowsAffected ?? notifRes?.changes ?? 0) > 0;
        if (!inserted) {
          failedCount += 1;
          continue;
        }

        if (apiClient && typeof apiClient.sendMessage === "function") {
          try {
            await apiClient.sendMessage({
              chat_id: uid,
              text: strippedContent,
            });
          } catch {
            // In-app notification succeeded; external Telegram delivery is best-effort
          }
        }
        sentCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    const finalStatus =
      recipientIds.length > 0 && sentCount === 0 && failedCount > 0 ? "failed" : "sent";

    await ctx.db.run(
      `UPDATE ${p}broadcasts
       SET status = :status, sent_count = :sent_count, failed_count = :failed_count
       WHERE id = :id`,
      {
        ":status": finalStatus,
        ":sent_count": sentCount,
        ":failed_count": failedCount,
        ":id": broadcastId,
      }
    );

    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "create_broadcast",
      targetType: "broadcast",
      targetId: String(broadcastId),
      details: {
        target_type: targetType,
        target_value: targetValue,
        message_type: messageType,
        sent_count: sentCount,
        failed_count: failedCount,
      },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    const broadcast = {
      id: broadcastId,
      sender_id: String(ctx.user.id),
      target_type: targetType,
      target_value: targetValue,
      message_type: messageType,
      content: strippedContent,
      status: finalStatus,
      sent_count: sentCount,
      failed_count: failedCount,
      created_at: nowSec,
    };

    return ctx.json({ status: "success", broadcast }, 201);
  }

  // ── 17. GET /api/admin/rewards ──────────────────────────────────────────────
  async function handleAdminListRewards(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/rewards");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);
    const statusFilter = sanitizeSec08Text(ctx.query.get("status") || "", { maxLength: 32 }).toLowerCase();

    const filterParams = {};
    let whereSql = "";
    if (statusFilter) {
      whereSql = "WHERE r.status = :status";
      filterParams[":status"] = statusFilter;
    }

    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT r.id, r.user_id, r.prize_type, r.prize_value,
                r.status, r.claimed_at, r.created_at,
                u.username, u.first_name
         FROM ${p}rewards r
         LEFT JOIN ${p}users u ON u.telegram_id = r.user_id
         ${whereSql}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT :limit OFFSET :offset`,
        { ...filterParams, ":limit": limit, ":offset": offset }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}rewards r ${whereSql}`,
        filterParams
      ),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const rewards = (rows || []).map((r) => {
      const userId = String(r.user_id);
      const prizeType = r.prize_type ?? null;
      const prizeValue = r.prize_value ?? null;
      const username = r.username ?? null;
      const firstName = r.first_name ?? null;
      const userName = firstName || username || userId;
      return {
        id: Number(r.id),
        user_id: userId,
        prize_type: prizeType,
        type: prizeType,
        reward_type: prizeType,
        prize_value: prizeValue,
        amount: prizeValue,
        status: String(r.status || "pending"),
        claimed_at: r.claimed_at ? Number(r.claimed_at) : null,
        created_at: Number(r.created_at || 0),
        username,
        first_name: firstName,
        user_name: String(userName),
      };
    });

    return ctx.json({
      status: "success",
      rewards,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 18. PUT /api/admin/rewards/:id/status ───────────────────────────────────
  async function handleAdminUpdateRewardStatus(ctx, rawId) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/rewards/:id/status");
    const idStr = String(rawId ?? "").trim();
    if (!/^\d+$/.test(idStr) || Number(idStr) <= 0) {
      return ctx.json(
        { status: "error", code: "INVALID_ID", error: "Valid numeric reward ID is required", message: "Valid numeric reward ID is required" },
        400
      );
    }
    const rewardId = Number(idStr);

    const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {};
    const nextStatus = sanitizeSec08Text(body.status || "", { maxLength: 32 }).toLowerCase();
    if (!VALID_REWARD_STATUSES.includes(nextStatus)) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_STATUS",
          error: `status must be one of: ${VALID_REWARD_STATUSES.join(", ")}`,
          message: `status must be one of: ${VALID_REWARD_STATUSES.join(", ")}`,
        },
        422
      );
    }

    const existing = await ctx.db.get(
      `SELECT id, user_id, prize_type, prize_value, status, claimed_at, created_at
       FROM ${p}rewards
       WHERE id = :id
       LIMIT 1`,
      { ":id": rewardId }
    );
    if (!existing) {
      return ctx.json(
        { status: "error", code: "NOT_FOUND", error: "Reward not found", message: "Reward not found" },
        404
      );
    }

    // R33 Tombstone Protection: refuse reward status mutations for tombstoned users
    if (await isUserTombstoned(ctx.db, p, existing.user_id)) {
      return ctx.json(
        {
          status: "error",
          code: "USER_TOMBSTONED",
          error: "Cannot update reward status for a deleted account",
          message: "Cannot update reward status for a deleted account",
        },
        409
      );
    }

    const nowSec = resolveNowSec(ctx);
    const nextClaimedAt = nextStatus === "claimed" ? nowSec : (existing.claimed_at ? Number(existing.claimed_at) : null);

    await ctx.db.run(
      `UPDATE ${p}rewards
       SET status = :status,
           claimed_at = :claimed_at
       WHERE id = :id`,
      {
        ":status": nextStatus,
        ":claimed_at": nextClaimedAt,
        ":id": rewardId,
      }
    );

    await recordAdminAuditLog(ctx.db, p, {
      adminId: ctx.user.id,
      action: "update_reward_status",
      targetType: "reward",
      targetId: String(rewardId),
      details: {
        user_id: String(existing.user_id),
        previous_status: String(existing.status),
        status: nextStatus,
      },
      ip: extractClientIp(ctx.headers),
      nowSec,
    });

    const userRow = await ctx.db.get(
      `SELECT username, first_name FROM ${p}users WHERE telegram_id = :uid LIMIT 1`,
      { ":uid": String(existing.user_id) }
    );
    const rUsername = userRow?.username ?? null;
    const rFirstName = userRow?.first_name ?? null;
    const rUserName = rFirstName || rUsername || String(existing.user_id);
    const prizeType = existing.prize_type ?? null;
    const prizeValue = existing.prize_value ?? null;

    const reward = {
      id: rewardId,
      user_id: String(existing.user_id),
      prize_type: prizeType,
      type: prizeType,
      reward_type: prizeType,
      prize_value: prizeValue,
      amount: prizeValue,
      status: nextStatus,
      claimed_at: nextClaimedAt,
      created_at: Number(existing.created_at || 0),
      username: rUsername,
      first_name: rFirstName,
      user_name: String(rUserName),
    };

    return ctx.json({ status: "success", reward });
  }

  // ── 19. GET /api/admin/logs ─────────────────────────────────────────────────
  async function handleAdminLogs(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/logs");
    const { page, limit, offset } = parsePagination(ctx.query, 25, 100);
    const actionFilter = sanitizeSec08Text(ctx.query.get("action") || "", { maxLength: 64 });

    const filterParams = {};
    let whereSql = "";
    if (actionFilter) {
      whereSql = "WHERE al.action = :action";
      filterParams[":action"] = actionFilter;
    }

    const [rows, countRow] = await Promise.all([
      ctx.db.all(
        `SELECT al.id, al.admin_id, al.action, al.target_type, al.target_id,
                al.details, al.ip, al.created_at,
                COALESCE(u.username, u.first_name, al.admin_id) AS admin_name
         FROM ${p}admin_logs al
         LEFT JOIN ${p}users u ON u.telegram_id = al.admin_id
         ${whereSql}
         ORDER BY al.created_at DESC, al.id DESC
         LIMIT :limit OFFSET :offset`,
        { ...filterParams, ":limit": limit, ":offset": offset }
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}admin_logs al ${whereSql}`,
        filterParams
      ),
    ]);

    const total = Number(countRow?.cnt ?? 0);
    const total_pages = Math.max(1, Math.ceil(total / limit));
    const has_more = page * limit < total;

    const logs = (rows || []).map((r) => {
      const parsedDetails = safeParseJsonDetails(r.details);
      const actionStr = String(r.action || "admin_action");
      const targetSummary = [r.target_type, r.target_id].filter(Boolean).join(":");
      const detailSummary =
        typeof parsedDetails === "object" && parsedDetails !== null && Object.keys(parsedDetails).length > 0
          ? JSON.stringify(parsedDetails)
          : "";
      const summaryMsg = [actionStr, targetSummary, detailSummary].filter(Boolean).join(" — ");

      return {
        id: Number(r.id),
        admin_id: String(r.admin_id),
        admin_name: r.admin_name ? String(r.admin_name) : String(r.admin_id),
        action: actionStr,
        event: actionStr,
        type: actionStr,
        level:
          parsedDetails.level ||
          (actionStr.includes("delete") || actionStr.includes("error") ? "warn" : "info"),
        target_type: r.target_type ?? null,
        target_id: r.target_id ?? null,
        user_id: r.target_id || String(r.admin_id),
        telegram_id: r.target_id || String(r.admin_id),
        details: parsedDetails,
        message: summaryMsg,
        description: summaryMsg,
        ip: r.ip ?? null,
        created_at: Number(r.created_at || 0),
      };
    });

    return ctx.json({
      status: "success",
      logs,
      total,
      page,
      limit,
      total_pages,
      has_more,
    });
  }

  // ── 20. POST /api/admin/wallet/adjust (RBAC: wallet.manage) ─────────────────
  // Single source of immutable audit truth: `token_transactions.metadata` (written
  // atomically with balance update via creditTokens/debitTokens + trg_token_tx_after_insert).
  // `admin_logs` is maintained as a repairable secondary mirror; retries with the exact
  // same idempotency key never re-mutate the ledger and repair any missing mirror row.
  function parseStrictPositiveWalletAmount(rawAmount) {
    if (typeof rawAmount === "boolean" || rawAmount === null || rawAmount === undefined) {
      return null;
    }
    if (typeof rawAmount === "number") {
      if (!Number.isSafeInteger(rawAmount) || rawAmount <= 0) return null;
      return rawAmount;
    }
    if (typeof rawAmount === "string") {
      const trimmed = rawAmount.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num) || num <= 0) return null;
      return num;
    }
    return null;
  }

  function parseWalletAdjustmentMetadata(rawMeta) {
    if (!rawMeta) return {};
    if (typeof rawMeta === "object" && !Array.isArray(rawMeta)) return rawMeta;
    if (typeof rawMeta === "string") {
      try {
        const parsed = JSON.parse(rawMeta);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  async function computeImmutablePrefixBalances(db, userId, txId, signedAmount) {
    const row = await db.get(
      `SELECT COALESCE(SUM(amount), 0) AS bal
       FROM ${p}token_transactions
       WHERE user_id = :uid AND status = 'completed' AND id <= :txId`,
      { ":uid": String(userId), ":txId": Number(txId) }
    );
    const afterBalance = Number(row?.bal ?? 0);
    const beforeBalance = afterBalance - Number(signedAmount);
    return { beforeBalance, afterBalance };
  }

  async function ensureWalletAuditMirror(db, {
    adminId,
    action,
    refId,
    details,
    ip,
    nowSec,
    isRetry,
  }) {
    try {
      const existing = await db.get(
        `SELECT id FROM ${p}admin_logs
         WHERE action = :action AND target_type = :target_type AND target_id = :target_id
         LIMIT 1`,
        {
          ":action": action,
          ":target_type": ADMIN_WALLET_AUDIT_TARGET_TYPE,
          ":target_id": refId,
        }
      );
      if (existing && existing.id !== undefined) {
        return "synced";
      }
      await recordAdminAuditLog(db, p, {
        adminId,
        action,
        targetType: ADMIN_WALLET_AUDIT_TARGET_TYPE,
        targetId: refId,
        details: isRetry ? { ...details, repaired_on_retry: true } : details,
        ip,
        nowSec,
      });
      return isRetry ? "repaired" : "synced";
    } catch {
      return "pending_repair";
    }
  }

  async function handleAdminWalletAdjust(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/wallet/adjust");
    const nowSec = resolveNowSec(ctx);
    const body = ctx.body && typeof ctx.body === "object" && !Array.isArray(ctx.body) ? ctx.body : null;
    if (!body) {
      return ctx.json(
        { status: "error", code: "INVALID_JSON_BODY", message: "Request body must be a JSON object" },
        400
      );
    }

    // 1. Validate target user ID
    const rawUserId = body.user_id ?? body.telegram_id;
    if (typeof rawUserId !== "string" && typeof rawUserId !== "number") {
      return ctx.json(
        { status: "error", code: "VALIDATION_ERROR", message: "Valid numeric user_id is required" },
        400
      );
    }
    const targetUserId = String(rawUserId).trim();
    if (!ADMIN_WALLET_UID_RE.test(targetUserId) || Number(targetUserId) <= 0) {
      return ctx.json(
        { status: "error", code: "VALIDATION_ERROR", message: "Valid numeric user_id is required" },
        400
      );
    }

    // 2. Validate direction strictly
    const direction = typeof body.direction === "string" ? body.direction.trim().toLowerCase() : "";
    if (direction !== "credit" && direction !== "debit") {
      return ctx.json(
        { status: "error", code: "VALIDATION_ERROR", message: "direction must be 'credit' or 'debit'" },
        400
      );
    }
    const txType = direction === "credit" ? "admin_credit" : "admin_debit";
    const auditAction = direction === "credit" ? "admin_wallet_credit" : "admin_wallet_debit";

    // 3. Validate amount strictly (1..100000 integer)
    const amount = parseStrictPositiveWalletAmount(body.amount);
    if (amount === null) {
      return ctx.json(
        { status: "error", code: "INVALID_AMOUNT", message: "amount must be a positive integer" },
        400
      );
    }
    if (amount > ADMIN_WALLET_MAX_AMOUNT) {
      return ctx.json(
        {
          status: "error",
          code: "AMOUNT_EXCEEDS_LIMIT",
          message: `amount cannot exceed ${ADMIN_WALLET_MAX_AMOUNT} AB per operation`,
        },
        400
      );
    }
    const signedAmount = direction === "credit" ? amount : -amount;

    // 4. Validate reason strictly (3..500 chars after control-char stripping, no silent truncation)
    if (typeof body.reason !== "string") {
      return ctx.json(
        { status: "error", code: "VALIDATION_ERROR", message: "reason is required" },
        400
      );
    }
    const cleanReason = sanitizeSec08Text(body.reason, { allowNewlines: false, maxLength: 5000 });
    if (cleanReason.length < ADMIN_WALLET_MIN_REASON_LEN) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          message: `reason must be at least ${ADMIN_WALLET_MIN_REASON_LEN} characters`,
        },
        400
      );
    }
    if (cleanReason.length > ADMIN_WALLET_MAX_REASON_LEN) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          message: `reason cannot exceed ${ADMIN_WALLET_MAX_REASON_LEN} characters`,
        },
        400
      );
    }

    // 5. Validate idempotency key from header and/or body (fail closed if conflicting)
    let headerKeyRaw = null;
    if (ctx.headers && typeof ctx.headers.get === "function") {
      headerKeyRaw = ctx.headers.get("x-idempotency-key");
    } else if (ctx.headers && typeof ctx.headers === "object") {
      for (const [k, v] of Object.entries(ctx.headers)) {
        if (String(k).toLowerCase() === "x-idempotency-key") {
          headerKeyRaw = v;
          break;
        }
      }
    }
    const bodyKeyRaw = body.idempotency_key;
    const bodyRefRaw = body.ref_id;

    const candidates = [];
    for (const [sourceName, rawVal] of [
      ["x-idempotency-key", headerKeyRaw],
      ["idempotency_key", bodyKeyRaw],
      ["ref_id", bodyRefRaw],
    ]) {
      if (rawVal === undefined || rawVal === null) continue;
      if (typeof rawVal !== "string" && typeof rawVal !== "number") {
        return ctx.json(
          { status: "error", code: "INVALID_IDEMPOTENCY_KEY", message: `${sourceName} must be a string` },
          400
        );
      }
      const trimmed = String(rawVal).trim();
      if (!trimmed) continue;
      if (!ADMIN_WALLET_IDEM_RE.test(trimmed)) {
        return ctx.json(
          {
            status: "error",
            code: "INVALID_IDEMPOTENCY_KEY",
            message: `${sourceName} must be 3-96 safe characters [A-Za-z0-9_.:-]`,
          },
          400
        );
      }
      candidates.push(trimmed);
    }
    if (candidates.length === 0) {
      return ctx.json(
        {
          status: "error",
          code: "MISSING_IDEMPOTENCY_KEY",
          message: "X-Idempotency-Key header or idempotency_key body field is required",
        },
        400
      );
    }
    for (let i = 1; i < candidates.length; i++) {
      if (candidates[i] !== candidates[0]) {
        return ctx.json(
          {
            status: "error",
            code: "IDEMPOTENCY_KEY_MISMATCH",
            message: "Conflicting idempotency key values across header and body",
          },
          400
        );
      }
    }
    const cleanIdemKey = candidates[0];
    const cleanRefId = `${ADMIN_WALLET_REF_PREFIX}${cleanIdemKey}`;
    const adminId = String(ctx.user?.id || "");
    const clientIp = extractClientIp(ctx.headers);

    function checkExistingRowStrict(existingTx) {
      if (!existingTx) return { ok: false };
      const existingMeta = parseWalletAdjustmentMetadata(existingTx.metadata);
      const sameUser = String(existingTx.user_id) === targetUserId;
      const sameAmount = Number(existingTx.amount) === signedAmount;
      const sameType = String(existingTx.tx_type) === txType;
      const sameStatus = String(existingTx.status) === "completed";
      const sameSource = String(existingTx.source || "") === ADMIN_WALLET_SOURCE;
      const existingDirection =
        typeof existingMeta.direction === "string"
          ? existingMeta.direction.trim().toLowerCase()
          : Number(existingTx.amount) > 0
            ? "credit"
            : "debit";
      const sameDirection = existingDirection === direction;
      const existingReasonRaw =
        typeof existingMeta.reason === "string" ? existingMeta.reason : String(existingTx.description || "");
      const existingReason = sanitizeSec08Text(existingReasonRaw, { allowNewlines: false, maxLength: 5000 });
      const sameReason = existingReason === cleanReason;
      const sameIdemKey =
        existingMeta.idempotency_key === undefined ||
        existingMeta.idempotency_key === null ||
        String(existingMeta.idempotency_key) === cleanIdemKey;

      return {
        ok: sameUser && sameAmount && sameType && sameStatus && sameSource && sameDirection && sameReason && sameIdemKey,
        meta: existingMeta,
      };
    }

    async function buildAdjustmentResponse(tx, { isIdempotent, seqHint = null }) {
      const txId = Number(tx.id);
      const { beforeBalance, afterBalance } = await computeImmutablePrefixBalances(
        ctx.db,
        targetUserId,
        txId,
        signedAmount
      );
      const txMeta = parseWalletAdjustmentMetadata(tx.metadata);
      const recordedAdminId = String(txMeta.admin_id || adminId);
      const balRow = await ctx.db.get(
        `SELECT balance, seq FROM ${p}token_balances WHERE user_id = :uid`,
        { ":uid": targetUserId }
      );
      const currentBalance = Number(balRow?.balance ?? afterBalance);
      const currentSeq = seqHint !== null ? Number(seqHint) : Number(balRow?.seq ?? 0);

      const auditDetails = {
        admin_id: recordedAdminId,
        user_id: targetUserId,
        direction,
        tx_type: txType,
        tx_id: txId,
        ref_id: cleanRefId,
        idempotency_key: cleanIdemKey,
        amount,
        signed_amount: signedAmount,
        reason: cleanReason,
        before_balance: beforeBalance,
        after_balance: afterBalance,
        audit_source: "token_transactions.metadata",
      };
      const auditMirrorStatus = await ensureWalletAuditMirror(ctx.db, {
        adminId: recordedAdminId,
        action: auditAction,
        refId: cleanRefId,
        details: auditDetails,
        ip: clientIp,
        nowSec,
        isRetry: isIdempotent,
      });

      return ctx.json(
        {
          status: "success",
          idempotent: isIdempotent,
          audit_source: "token_transactions.metadata",
          audit_mirror_status: auditMirrorStatus,
          adjustment: {
            tx_id: txId,
            user_id: targetUserId,
            admin_id: recordedAdminId,
            direction,
            tx_type: txType,
            amount,
            signed_amount: signedAmount,
            reason: cleanReason,
            ref_id: cleanRefId,
            idempotency_key: cleanIdemKey,
            before_balance: beforeBalance,
            after_balance: afterBalance,
            created_at: Number(tx.created_at || nowSec),
          },
          balance: currentBalance,
          seq: currentSeq,
        },
        isIdempotent ? 200 : 201
      );
    }

    // 6. Retry-first lookup: identify existing ledger entry before mutating or checking locks.
    // Guarantees identical retries NEVER re-mutate the ledger and ALWAYS repair a missing admin_logs mirror.
    const existingPreCheck = await ctx.db.get(
      `SELECT * FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 1`,
      { ":ref": cleanRefId }
    );
    if (existingPreCheck) {
      const check = checkExistingRowStrict(existingPreCheck);
      if (!check.ok) {
        return ctx.json(
          {
            status: "error",
            code: "IDEMPOTENCY_CONFLICT_MISMATCH",
            message: "Idempotency key is already bound to a different adjustment payload",
          },
          409
        );
      }
      return await buildAdjustmentResponse(existingPreCheck, { isIdempotent: true });
    }

    // 7. Reject tombstoned or missing target users before calling ledger primitive
    if (await isUserTombstoned(ctx.db, p, targetUserId)) {
      return ctx.json(
        { status: "error", code: "USER_DELETED", message: "Cannot adjust wallet for a deleted user" },
        409
      );
    }
    const targetUser = await ctx.db.get(
      `SELECT telegram_id FROM ${p}users WHERE telegram_id = :uid LIMIT 1`,
      { ":uid": targetUserId }
    );
    if (!targetUser || !targetUser.telegram_id) {
      return ctx.json(
        { status: "error", code: "USER_NOT_FOUND", message: "Target user not found" },
        404
      );
    }

    // 8. Check maintenance lock (also enforced atomically inside creditTokens/debitTokens WHERE fence)
    const lockState = await isLedgerMaintenanceLocked(ctx.db, { prefix: p, nowMs: nowSec * 1000 });
    if (lockState && lockState.locked) {
      return ctx.json(
        {
          status: "error",
          code: "LEDGER_MAINTENANCE_LOCKED",
          message: "Financial operations are suspended during active maintenance",
        },
        503
      );
    }

    // 9. Execute strictly through wallet-ledger.js primitives with immutable audit provenance in metadata
    const ledgerMetadata = {
      admin_id: adminId,
      direction,
      tx_type: txType,
      reason: cleanReason,
      idempotency_key: cleanIdemKey,
      ref_id: cleanRefId,
      ip: clientIp,
      recorded_at: nowSec,
      balance_derivation: "immutable_ledger_prefix_sum",
    };

    const ledgerOp = direction === "credit" ? creditTokens : debitTokens;
    let ledgerResult;
    try {
      ledgerResult = await ledgerOp(
        ctx.db,
        {
          userId: targetUserId,
          amount,
          txType,
          description: cleanReason,
          refId: cleanRefId,
          status: "completed",
          source: ADMIN_WALLET_SOURCE,
          metadata: ledgerMetadata,
          nowSec,
        },
        {
          prefix: p,
          requireActiveUser: true,
          nowMs: nowSec * 1000,
        }
      );
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes("IDEMPOTENCY_CONFLICT_MISMATCH")) {
        return ctx.json(
          {
            status: "error",
            code: "IDEMPOTENCY_CONFLICT_MISMATCH",
            message: "Idempotency key is already bound to a different adjustment payload",
          },
          409
        );
      }
      if (msg.includes("LEDGER_MAINTENANCE_LOCKED")) {
        if (await isUserTombstoned(ctx.db, p, targetUserId)) {
          return ctx.json(
            { status: "error", code: "USER_DELETED", message: "Cannot adjust wallet for a deleted user" },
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
      if (msg.includes("WALLET_INVALID_AMOUNT")) {
        return ctx.json(
          { status: "error", code: "INVALID_AMOUNT", message: "amount must be a positive integer" },
          400
        );
      }
      throw err;
    }

    if (!ledgerResult || ledgerResult.ok === false) {
      if (ledgerResult && ledgerResult.error === "INSUFFICIENT_BALANCE") {
        return ctx.json(
          {
            status: "error",
            code: "INSUFFICIENT_BALANCE",
            message: "Insufficient balance for requested debit",
            balance: Number(ledgerResult.balance ?? 0),
            requested_debit: amount,
          },
          409
        );
      }
      return ctx.json(
        { status: "error", code: "WALLET_ADJUSTMENT_FAILED", message: "Wallet adjustment failed" },
        500
      );
    }

    // Re-verify strict payload match if a concurrent race triggered idempotent return inside ledgerOp
    if (ledgerResult.idempotent) {
      const check = checkExistingRowStrict(ledgerResult.transaction);
      if (!check.ok) {
        return ctx.json(
          {
            status: "error",
            code: "IDEMPOTENCY_CONFLICT_MISMATCH",
            message: "Idempotency key is already bound to a different adjustment payload",
          },
          409
        );
      }
    }

    return await buildAdjustmentResponse(ledgerResult.transaction, {
      isIdempotent: Boolean(ledgerResult.idempotent),
      seqHint: ledgerResult.seq ?? null,
    });
  }

  return Object.freeze({
    handleAdminDashboard,
    handleAdminListAdmins,
    handleAdminAddAdmin,
    handleAdminUpdateAdmin,
    handleAdminDeleteAdmin,
    handleAdminListUsers,
    handleAdminUserStats,
    handleAdminListTickets,
    handleAdminListTicketReplies,
    handleAdminUpdateTicketStatus,
    handleAdminDeleteTicket,
    handleAdminListTransactions,
    handleAdminWalletAdjust,
    handleAdminListReferrals,
    handleAdminSystemHealth,
    handleAdminListBroadcasts,
    handleAdminCreateBroadcast,
    handleAdminListRewards,
    handleAdminUpdateRewardStatus,
    handleAdminLogs,
  });
}
