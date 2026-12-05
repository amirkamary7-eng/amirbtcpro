// ============================================================================
// Batch 2D-1 — Alert Economy Admin (`tgcloud/lib/admin-alert-economy.js`)
// ============================================================================
// Implements all 3 Alert Economy Admin endpoints for Telegram Serverless:
//   1. GET /api/admin/alert-economy/configs             (market.alerts)
//   2. PUT /api/admin/alert-economy/configs/:alertType  (market.alerts)
//   3. GET /api/admin/alert-economy/dashboard           (market.alerts)
//
// Security & Runtime Invariants:
// - Pure V8 isolate compatibility (zero Node.js built-ins, zero process.env,
//   zero Buffer, zero npm packages, zero global URL/URLSearchParams).
// - Enforces `assertPublicDbProxyEnforced(ctx.db)` on every handler.
// - Enforces `market.alerts` permission on every handler (defense-in-depth).
// - Parameterized SQL queries only (`:param` bindings), no RETURNING, no BEGIN/COMMIT.
// - Tehran local time (`Asia/Tehran`, UTC+03:30) day boundaries on Unix epoch
//   seconds for SQLite dashboard aggregations.
// - Preserves legacy seeds (`price_target`, `percent_change`) untouched while
//   managing the 3 Admin Alert Economy types (`price_alert`, `calendar_alert`,
//   `breaking_news`) and persisting `premium_free_per_day`.
// - Audit logging to `admin_logs` using verified `ctx.user.id`.
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  hasAdminPermission,
} from "./security-boundary.js";

export const ALLOWED_ALERT_TYPES = Object.freeze([
  "price_alert",
  "calendar_alert",
  "breaking_news",
]);

export const ALLOWED_ALERT_TYPE_SET = Object.freeze(new Set(ALLOWED_ALERT_TYPES));

export const DEFAULT_ALERT_CONFIGS = Object.freeze({
  price_alert: Object.freeze({
    alert_type: "price_alert",
    is_enabled: true,
    free_per_day: 3,
    premium_free_per_day: 10,
    cost_per_extra: 5,
  }),
  calendar_alert: Object.freeze({
    alert_type: "calendar_alert",
    is_enabled: false,
    free_per_day: 3,
    premium_free_per_day: 10,
    cost_per_extra: 5,
  }),
  breaking_news: Object.freeze({
    alert_type: "breaking_news",
    is_enabled: false,
    free_per_day: 3,
    premium_free_per_day: 10,
    cost_per_extra: 5,
  }),
});

export const MIN_ALERT_ECONOMY_VALUE = 0;
export const MAX_ALERT_ECONOMY_VALUE = 1000;

const TEHRAN_TIMEZONE = "Asia/Tehran";
const tehranDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TEHRAN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * SEC-08 input sanitizer: strips null bytes and control characters, trims, bounds length.
 */
export function sanitizeSec08Text(value, { allowNewlines = false, maxLength = 256 } = {}) {
  if (value === undefined || value === null) return "";
  const raw = String(value);
  const cleaned = allowNewlines
    ? raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    : raw.replace(/[\u0000-\u001F\u007F]/g, "");
  const trimmed = cleaned.trim();
  return maxLength > 0 && trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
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

/**
 * Computes YYYY-MM-DD in Asia/Tehran local time.
 */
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

/**
 * Returns the exact UTC Unix epoch timestamp (seconds) corresponding to 00:00:00
 * of `tehranDateStr` (YYYY-MM-DD) in Asia/Tehran (IRST = UTC+03:30).
 */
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

function mapAlertConfigRow(row) {
  const alertType = String(row.alert_type);
  const fallback = DEFAULT_ALERT_CONFIGS[alertType] || {
    alert_type: alertType,
    is_enabled: false,
    free_per_day: 3,
    premium_free_per_day: 10,
    cost_per_extra: 5,
  };
  return {
    alert_type: alertType,
    is_enabled:
      row.is_enabled !== undefined && row.is_enabled !== null
        ? Boolean(Number(row.is_enabled) === 1 || row.is_enabled === true)
        : fallback.is_enabled,
    free_per_day: Number(
      row.free_per_day !== undefined && row.free_per_day !== null
        ? row.free_per_day
        : fallback.free_per_day
    ),
    premium_free_per_day: Number(
      row.premium_free_per_day !== undefined && row.premium_free_per_day !== null
        ? row.premium_free_per_day
        : fallback.premium_free_per_day
    ),
    cost_per_extra: Number(
      row.cost_per_extra !== undefined && row.cost_per_extra !== null
        ? row.cost_per_extra
        : fallback.cost_per_extra
    ),
  };
}

function normalizeDecodedAlertType(rawAlertType) {
  let decoded = String(rawAlertType ?? "");
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return "";
  }
  return sanitizeSec08Text(decoded, { maxLength: 64 });
}

function parseValidatedNonNegativeBoundedInt(rawVal) {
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
  if (!Number.isFinite(n) || n < MIN_ALERT_ECONOMY_VALUE || n > MAX_ALERT_ECONOMY_VALUE) {
    return null;
  }
  return Math.floor(n);
}

function parseValidatedBooleanFlag(rawVal) {
  if (typeof rawVal === "boolean") return rawVal;
  if (rawVal === 1 || rawVal === "1" || rawVal === "true") return true;
  if (rawVal === 0 || rawVal === "0" || rawVal === "false") return false;
  return null;
}

export function createAdminAlertEconomyHandlers({
  prefix = "",
  nowMs = null,
} = {}) {
  const p = prefix || "";

  function resolveNowMs(ctx) {
    const raw = ctx?.nowMs ?? (typeof nowMs === "function" ? nowMs() : nowMs) ?? Date.now();
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : Date.now();
  }

  function enforceAlertEconomyPermission(ctx) {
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
        ? ctx.hasPermission("market.alerts")
        : hasAdminPermission(
            {
              isAdmin: ctx.isAdmin,
              isSuperAdmin: Boolean(ctx.isSuperAdmin),
              role: ctx.adminRole || "",
              permissions: Array.isArray(ctx.adminPermissions) ? ctx.adminPermissions : [],
            },
            "market.alerts"
          );
    if (!allowed) {
      return ctx.json(
        {
          status: "error",
          code: "FORBIDDEN_ADMIN_ONLY",
          message: "Administrator permission 'market.alerts' required",
        },
        403
      );
    }
    return null;
  }

  async function ensureAdminAlertConfigsSeeded(db, nowSec) {
    for (const alertType of ALLOWED_ALERT_TYPES) {
      const def = DEFAULT_ALERT_CONFIGS[alertType];
      await db.run(
        `INSERT OR IGNORE INTO ${p}alert_config
           (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day, updated_at)
         VALUES
           (:alert_type, :is_enabled, :free_per_day, :cost_per_extra, :premium_free_per_day, :updated_at)`,
        {
          ":alert_type": def.alert_type,
          ":is_enabled": def.is_enabled ? 1 : 0,
          ":free_per_day": def.free_per_day,
          ":cost_per_extra": def.cost_per_extra,
          ":premium_free_per_day": def.premium_free_per_day,
          ":updated_at": nowSec,
        }
      );
    }
  }

  async function fetchAdminAlertConfigs(db, nowSec) {
    await ensureAdminAlertConfigsSeeded(db, nowSec);
    const rows = await db.all(
      `SELECT alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day, updated_at
       FROM ${p}alert_config
       WHERE alert_type IN ('price_alert', 'calendar_alert', 'breaking_news')
       ORDER BY alert_type ASC`
    );
    return (rows || []).map(mapAlertConfigRow);
  }

  async function recordAlertEconomyAuditLog(db, ctx, { action, targetId, details, nowSec }) {
    const safeAdminId = sanitizeSec08Text(ctx?.user?.id, { maxLength: 64 }) || "unknown";
    const safeAction = sanitizeSec08Text(action, { maxLength: 64 }) || "alert_economy.update_config";
    const safeTargetId = sanitizeSec08Text(targetId, { maxLength: 64 });
    await db.run(
      `INSERT INTO ${p}admin_logs (admin_id, action, target_type, target_id, details, ip, created_at)
       VALUES (:admin_id, :action, :target_type, :target_id, :details, :ip, :created_at)`,
      {
        ":admin_id": safeAdminId,
        ":action": safeAction,
        ":target_type": "alert_config",
        ":target_id": safeTargetId,
        ":details": JSON.stringify(details || {}),
        ":ip": extractClientIp(ctx?.headers),
        ":created_at": nowSec,
      }
    );
  }

  // ── 1. GET /api/admin/alert-economy/configs ─────────────────────────────────
  async function handleAdminListAlertConfigs(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/alert-economy/configs");
    const permErr = enforceAlertEconomyPermission(ctx);
    if (permErr) return permErr;

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    const configs = await fetchAdminAlertConfigs(ctx.db, nowSec);
    return ctx.json({ status: "success", configs });
  }

  // ── 2. PUT /api/admin/alert-economy/configs/:alertType ──────────────────────
  async function handleAdminUpdateAlertConfig(ctx, rawAlertType) {
    assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/alert-economy/configs/:alertType");
    const permErr = enforceAlertEconomyPermission(ctx);
    if (permErr) return permErr;

    const alertType = normalizeDecodedAlertType(rawAlertType);
    if (!ALLOWED_ALERT_TYPE_SET.has(alertType)) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_ALERT_TYPE",
          message: "Invalid alert type",
        },
        422
      );
    }

    const body = ctx.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return ctx.json(
        {
          status: "error",
          code: "INVALID_JSON_BODY",
          message: "Request body must be a JSON object",
        },
        422
      );
    }

    const validated = {};
    const numFields = ["free_per_day", "cost_per_extra", "premium_free_per_day"];
    for (const field of numFields) {
      if (Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined) {
        const parsedInt = parseValidatedNonNegativeBoundedInt(body[field]);
        if (parsedInt === null) {
          return ctx.json(
            {
              status: "error",
              code: "VALIDATION_ERROR",
              message: `Invalid value for ${field}`,
            },
            422
          );
        }
        validated[field] = parsedInt;
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "is_enabled") && body.is_enabled !== undefined) {
      const parsedBool = parseValidatedBooleanFlag(body.is_enabled);
      if (parsedBool === null) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid value for is_enabled",
          },
          422
        );
      }
      validated.is_enabled = parsedBool;
    }

    if (Object.keys(validated).length === 0) {
      return ctx.json(
        {
          status: "error",
          code: "VALIDATION_ERROR",
          message: "At least one updatable field (is_enabled, free_per_day, cost_per_extra, premium_free_per_day) is required",
        },
        422
      );
    }

    const nowSec = Math.floor(resolveNowMs(ctx) / 1000);
    await ensureAdminAlertConfigsSeeded(ctx.db, nowSec);

    const beforeRow = await ctx.db.get(
      `SELECT alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day
       FROM ${p}alert_config
       WHERE alert_type = :alert_type
       LIMIT 1`,
      { ":alert_type": alertType }
    );
    const beforeMapped = beforeRow ? mapAlertConfigRow(beforeRow) : DEFAULT_ALERT_CONFIGS[alertType];

    const setClauses = [];
    const bindParams = {
      ":alert_type": alertType,
      ":updated_at": nowSec,
    };

    if (Object.prototype.hasOwnProperty.call(validated, "is_enabled")) {
      setClauses.push("is_enabled = :is_enabled");
      bindParams[":is_enabled"] = validated.is_enabled ? 1 : 0;
    }
    if (Object.prototype.hasOwnProperty.call(validated, "free_per_day")) {
      setClauses.push("free_per_day = :free_per_day");
      bindParams[":free_per_day"] = validated.free_per_day;
    }
    if (Object.prototype.hasOwnProperty.call(validated, "cost_per_extra")) {
      setClauses.push("cost_per_extra = :cost_per_extra");
      bindParams[":cost_per_extra"] = validated.cost_per_extra;
    }
    if (Object.prototype.hasOwnProperty.call(validated, "premium_free_per_day")) {
      setClauses.push("premium_free_per_day = :premium_free_per_day");
      bindParams[":premium_free_per_day"] = validated.premium_free_per_day;
    }
    setClauses.push("updated_at = :updated_at");

    await ctx.db.run(
      `UPDATE ${p}alert_config
       SET ${setClauses.join(", ")}
       WHERE alert_type = :alert_type`,
      bindParams
    );

    const afterRow = await ctx.db.get(
      `SELECT alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day
       FROM ${p}alert_config
       WHERE alert_type = :alert_type
       LIMIT 1`,
      { ":alert_type": alertType }
    );
    const config = afterRow ? mapAlertConfigRow(afterRow) : beforeMapped;

    await recordAlertEconomyAuditLog(ctx.db, ctx, {
      action: "alert_economy.update_config",
      targetId: alertType,
      details: {
        alert_type: alertType,
        before: beforeMapped,
        after: config,
        updated_fields: validated,
      },
      nowSec,
    });

    return ctx.json({ status: "success", config });
  }

  // ── 3. GET /api/admin/alert-economy/dashboard ───────────────────────────────
  async function handleAdminAlertEconomyDashboard(ctx) {
    assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/alert-economy/dashboard");
    const permErr = enforceAlertEconomyPermission(ctx);
    if (permErr) return permErr;

    const currentMs = resolveNowMs(ctx);
    const nowSec = Math.floor(currentMs / 1000);
    const tehranTodayStr = getTehranDateString(currentMs);
    const dayStartSec = getTehranDateStartEpochSec(tehranTodayStr);
    const dayEndSec = dayStartSec + 86400;

    const [
      activeRow,
      triggeredRow,
      quotaRow,
      ledgerRow,
      services,
    ] = await Promise.all([
      ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}price_alerts
         WHERE status = 'active'`
      ),
      ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}price_alerts
         WHERE status = 'triggered'
           AND triggered_at IS NOT NULL
           AND triggered_at >= :dayStart
           AND triggered_at < :dayEnd`,
        { ":dayStart": dayStartSec, ":dayEnd": dayEndSec }
      ),
      ctx.db.get(
        `SELECT COALESCE(SUM(used_count), 0) AS cnt
         FROM ${p}alert_quota
         WHERE quota_date = :today`,
        { ":today": tehranTodayStr }
      ),
      ctx.db.get(
        `SELECT
           COUNT(*) AS paid_cnt,
           COALESCE(SUM(ABS(amount)), 0) AS spent_total
         FROM ${p}token_transactions
         WHERE tx_type IN ('alert_debit', 'alert_fee')
           AND status = 'completed'
           AND created_at >= :dayStart
           AND created_at < :dayEnd`,
        { ":dayStart": dayStartSec, ":dayEnd": dayEndSec }
      ),
      fetchAdminAlertConfigs(ctx.db, nowSec),
    ]);

    return ctx.json({
      status: "success",
      dashboard: {
        active_alerts: Number(activeRow?.cnt || 0),
        triggered_today: Number(triggeredRow?.cnt || 0),
        quota_used_today: Number(quotaRow?.cnt || 0),
        paid_alerts_today: Number(ledgerRow?.paid_cnt || 0),
        ab_spent_today: Math.abs(Number(ledgerRow?.spent_total || 0)),
        services,
      },
    });
  }

  return Object.freeze({
    handleAdminListAlertConfigs,
    handleAdminUpdateAlertConfig,
    handleAdminAlertEconomyDashboard,
  });
}
