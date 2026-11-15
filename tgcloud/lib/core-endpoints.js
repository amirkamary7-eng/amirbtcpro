// ============================================================================
// Phase 2 — Telegram Serverless Core Domain Endpoints (`tgcloud/handlers/core-endpoints.js`)
// ============================================================================
// Implements all public, Mini App, Admin, Webhook, and S2S endpoints on top of:
// - `ctx.db` -> MANDATORY `createPublicDbProxy(rawDb)` enforced via `assertPublicDbProxyEnforced`
// - `tgcloud/lib/wallet-ledger.js` -> Immutable Ledger & Trigger-managed balances
// - `tgcloud/lib/cascades.js` -> Software FK validation, SHA-256 anti-abuse, & cascades
// - `tgcloud/lib/s2s-queue.js` -> Lease-based notification queue & ambiguous send quarantine
// - `tgcloud/lib/cloudflare-bridge.js` -> Hybrid split for AI, News, Market & Alerts
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  isVerifiedStagingVaultIdentity,
} from "./security-boundary.js";
import { resolveStagingConfig, buildChannelJoinUrl } from "./staging-config.js";
import {
  getBalance,
  creditTokens,
  debitTokens,
  refundTransaction,
  claimDailyCheckin,
  claimMissionReward,
  verifyUserLedgerParity,
} from "./wallet-ledger.js";
import {
  computeSha256Hex,
  assertParentExists,
  cascadeDeleteTicket,
} from "./cascades.js";
import {
  enqueueNotification,
  claimNotificationBatch,
  ackNotification,
  failNotification,
  recordAmbiguousDelivery,
} from "./s2s-queue.js";

const WALLET_TIERS = [
  { name: "Bronze", min: 0, next: "Silver", nextMin: 200 },
  { name: "Silver", min: 200, next: "Gold", nextMin: 500 },
  { name: "Gold", min: 500, next: "Diamond", nextMin: 1500 },
  { name: "Diamond", min: 1500, next: null, nextMin: null },
];

const REFERRAL_LEVELS = [
  { name: "Starter", min: 0 },
  { name: "Bronze", min: 3 },
  { name: "Silver", min: 10 },
  { name: "Gold", min: 25 },
  { name: "Platinum", min: 50 },
  { name: "Diamond", min: 100 },
];

export function computeWalletTier(balance) {
  const bal = Math.max(0, Math.floor(Number(balance) || 0));
  for (let i = WALLET_TIERS.length - 1; i >= 0; i--) {
    const t = WALLET_TIERS[i];
    if (bal >= t.min) {
      const remaining = t.nextMin ? Math.max(0, t.nextMin - bal) : 0;
      const progress = t.nextMin
        ? Math.min(100, Math.round(((bal - t.min) / (t.nextMin - t.min)) * 100))
        : 100;
      return {
        current: t.name,
        next: t.next,
        progress,
        remaining,
      };
    }
  }
  return { current: "Bronze", next: "Silver", progress: 0, remaining: 200 };
}

export function computeReferralLevel(activeCount) {
  const count = Math.max(0, Math.floor(Number(activeCount) || 0));
  for (let i = REFERRAL_LEVELS.length - 1; i >= 0; i--) {
    if (count >= REFERRAL_LEVELS[i].min) {
      const current = REFERRAL_LEVELS[i];
      const next = REFERRAL_LEVELS[i + 1] || null;
      return {
        current: current.name,
        next: next ? next.name : null,
        progress: next ? Math.min(100, ((count - current.min) / (next.min - current.min)) * 100) : 100,
        remaining: next ? Math.max(0, next.min - count) : 0,
      };
    }
  }
  return { current: "Starter", next: "Bronze", progress: 0, remaining: 3 };
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? "" : String(val);
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export const MISSION_TOKEN_TTL_MS = 120 * 1000; // 2 minutes

export const AUTHORITATIVE_MISSION_CATALOG = Object.freeze({
  daily_login: Object.freeze({
    mission_id: "daily_login",
    mission_name: "ورود روزانه",
    token_amount: 5,
    target_count: 1,
    trigger: "daily_open",
    description: "هر روز وارد اپ شوید",
    icon: "calendar",
    sort_order: 1,
    is_weekly: false,
    requires_event_token: false,
  }),
  read_news: Object.freeze({
    mission_id: "read_news",
    mission_name: "خواندن یک خبر",
    token_amount: 5,
    target_count: 1,
    trigger: "news_article_open",
    description: "یک خبر مشخص را باز کنید و بخوانید",
    icon: "news",
    sort_order: 2,
    is_weekly: true,
    requires_event_token: true,
  }),
  read_analysis: Object.freeze({
    mission_id: "read_analysis",
    mission_name: "مطالعه یک تحلیل",
    token_amount: 10,
    target_count: 1,
    trigger: "analysis_detail_open",
    description: "جزئیات یک تحلیل مشخص را باز کنید",
    icon: "chart",
    sort_order: 3,
    is_weekly: true,
    requires_event_token: true,
  }),
  check_calendar: Object.freeze({
    mission_id: "check_calendar",
    mission_name: "تقویم اقتصادی",
    token_amount: 5,
    target_count: 1,
    trigger: "calendar_open",
    description: "تقویم اقتصادی را بررسی کنید",
    icon: "calendar",
    sort_order: 4,
    is_weekly: true,
    requires_event_token: true,
  }),
  visit_market: Object.freeze({
    mission_id: "visit_market",
    mission_name: "بررسی جزئیات دارایی",
    token_amount: 5,
    target_count: 1,
    trigger: "asset_detail_open",
    description: "جزئیات یک دارایی مشخص را باز کنید",
    icon: "market",
    sort_order: 5,
    is_weekly: true,
    requires_event_token: true,
  }),
});

export const AUTHORITATIVE_MARKET_SYMBOLS = Object.freeze({
  BTC: "BTC",
  ETH: "ETH",
  USDT: "USDT",
  BNB: "BNB",
  SOL: "SOL",
  XRP: "XRP",
  DOGE: "DOGE",
  TON: "TON",
  ADA: "ADA",
  TRX: "TRX",
  "EUR/USD": "EUR/USD",
  EURUSD: "EUR/USD",
  "GBP/USD": "GBP/USD",
  GBPUSD: "GBP/USD",
  "USD/JPY": "USD/JPY",
  USDJPY: "USD/JPY",
  "USD/CHF": "USD/CHF",
  USDCHF: "USD/CHF",
  "AUD/USD": "AUD/USD",
  AUDUSD: "AUD/USD",
  "USD/CAD": "USD/CAD",
  USDCAD: "USD/CAD",
  "XAU/USD": "XAU/USD",
  XAUUSD: "XAU/USD",
});

export function normalizeMarketTargetSymbol(rawSymbol) {
  const clean = String(rawSymbol || "").trim().toUpperCase();
  if (!clean) return null;
  if (Object.prototype.hasOwnProperty.call(AUTHORITATIVE_MARKET_SYMBOLS, clean)) {
    return AUTHORITATIVE_MARKET_SYMBOLS[clean];
  }
  const stripped = clean.replace(/(USDT|USD)$/, "");
  if (stripped && Object.prototype.hasOwnProperty.call(AUTHORITATIVE_MARKET_SYMBOLS, stripped)) {
    return AUTHORITATIVE_MARKET_SYMBOLS[stripped];
  }
  return null;
}

const TEHRAN_TIMEZONE = "Asia/Tehran";
const tehranDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TEHRAN_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Returns the current date string (YYYY-MM-DD) in Tehran local time (`Asia/Tehran`),
 * matching `src/services/timezone.js`.
 */
export function getTehranDateString(nowInput = new Date()) {
  const d = nowInput instanceof Date ? nowInput : new Date(Number(nowInput));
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
 * Computes the Saturday week-start date (YYYY-MM-DD) in Tehran local time (`Asia/Tehran`),
 * matching `src/services/timezone.js`.
 */
export function getTehranWeekStart(nowInput = new Date()) {
  const tehranDateStr = typeof nowInput === "string" && /^\d{4}-\d{2}-\d{2}$/.test(nowInput)
    ? nowInput
    : getTehranDateString(nowInput);
  const [year, month, day] = tehranDateStr.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  const dayOfWeek = d.getUTCDay(); // 0 = Sun, ..., 6 = Sat
  const daysSinceSaturday = (dayOfWeek + 1) % 7;
  d.setUTCDate(d.getUTCDate() - daysSinceSaturday);
  return d.toISOString().slice(0, 10);
}

export function getPreviousCalendarDateString(dateStr) {
  const [year, month, day] = String(dateStr).split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day));
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Returns the exact UTC Unix epoch timestamp (in seconds) corresponding to 00:00:00
 * of `tehranDateStr` (YYYY-MM-DD) in `Asia/Tehran`.
 */
export function getTehranDateStartEpochSec(tehranDateStr) {
  const [year, month, day] = String(tehranDateStr).split("-").map(Number);
  // Iran Standard Time (IRST) is permanently UTC+03:30 (12600 seconds ahead of UTC)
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

export function createCoreEndpointHandlers({
  privilegedGateway,
  cloudflareBridge,
  apiClient = null,
  prefix = "",
  maxWatchlist = 50,
  requiredChannel,
  botUsername,
  webAppUrl,
  telegramAppId,
  nowMs: configuredNowMs = null,
}) {
  const p = prefix || "";
  const stagingConfig = resolveStagingConfig({
    requiredChannel,
    botUsername,
    webAppUrl,
    telegramAppId,
  });
  const targetChannel = stagingConfig.requiredChannel;
  const cleanBotUsername = stagingConfig.botUsername;
  const targetWebAppUrl = stagingConfig.webAppUrl;
  const targetAppId = stagingConfig.telegramAppId;

  function resolveCurrentMs(ctx) {
    if (ctx && Number.isFinite(Number(ctx.nowMs)) && Number(ctx.nowMs) > 0) {
      return Number(ctx.nowMs);
    }
    if (typeof configuredNowMs === "function") {
      return Number(configuredNowMs());
    }
    if (Number.isFinite(Number(configuredNowMs)) && Number(configuredNowMs) > 0) {
      return Number(configuredNowMs);
    }
    return Date.now();
  }

  async function resolveAuthoritativeMission(db, rawMissionId) {
    assertPublicDbProxyEnforced(db, "resolveAuthoritativeMission");
    const missionId = String(rawMissionId || "").trim();
    if (!missionId || !/^[a-z0-9_]{2,64}$/.test(missionId)) {
      return { found: false };
    }

    const catalogEntry = Object.prototype.hasOwnProperty.call(AUTHORITATIVE_MISSION_CATALOG, missionId)
      ? AUTHORITATIVE_MISSION_CATALOG[missionId]
      : null;

    // Strictly reject any mission_id not present in AUTHORITATIVE_MISSION_CATALOG
    if (!catalogEntry) {
      return { found: false };
    }

    const dbRow = await db
      .get(
        `SELECT mission_id, mission_name, token_amount, is_enabled, sort_order, metadata
         FROM ${p}mission_rewards WHERE mission_id = :mid`,
        { ":mid": missionId }
      )
      .catch(() => null);

    if (dbRow && Number(dbRow.is_enabled) === 0) {
      return { found: true, enabled: false, missionId };
    }

    let dbMeta = {};
    if (dbRow?.metadata) {
      if (typeof dbRow.metadata === "string") {
        try {
          dbMeta = JSON.parse(dbRow.metadata) || {};
        } catch {
          dbMeta = {};
        }
      } else if (typeof dbRow.metadata === "object") {
        dbMeta = dbRow.metadata;
      }
    }

    const rawTokenAmt = dbRow && Number(dbRow.token_amount) > 0 ? Number(dbRow.token_amount) : catalogEntry.token_amount;
    const tokenAmount = Math.max(0, Math.floor(Number(rawTokenAmt || 0)));
    if (tokenAmount <= 0) {
      return { found: true, enabled: false, missionId };
    }

    const targetCount = Math.max(1, Math.floor(Number(dbMeta.target_count || catalogEntry.target_count || 1)));
    const missionName = String(dbRow?.mission_name || catalogEntry.mission_name || missionId);
    const isWeekly = Boolean(catalogEntry.is_weekly);
    const requiresEventToken = Boolean(catalogEntry.requires_event_token);

    return {
      found: true,
      enabled: true,
      missionId,
      missionName,
      tokenAmount,
      targetCount,
      isWeekly,
      requiresEventToken,
      trigger: String(dbMeta.trigger || catalogEntry.trigger || missionId),
      description: String(dbMeta.description || catalogEntry.description || ""),
      icon: String(dbMeta.icon || catalogEntry.icon || "star"),
      sortOrder: Number(dbRow?.sort_order ?? catalogEntry.sort_order ?? 99),
    };
  }

  async function validateMissionTarget(db, missionId, rawTargetId) {
    assertPublicDbProxyEnforced(db, "validateMissionTarget");
    const targetId = String(rawTargetId || "").trim();

    if (missionId === "daily_login") {
      return { valid: true, canonicalTargetId: "" };
    }

    if (missionId === "check_calendar") {
      return { valid: true, canonicalTargetId: targetId || "calendar" };
    }

    if (missionId === "read_analysis") {
      if (!targetId || targetId.length > 128) {
        return {
          valid: false,
          code: "INVALID_MISSION_TARGET",
          message: "read_analysis requires a valid analysis target_id",
        };
      }
      const row = await db.get(
        `SELECT id FROM ${p}analyses WHERE id = :tid LIMIT 1`,
        { ":tid": targetId }
      );
      if (!row || !row.id) {
        return {
          valid: false,
          code: "INVALID_MISSION_TARGET",
          message: "Referenced analysis target_id does not exist",
        };
      }
      return { valid: true, canonicalTargetId: String(row.id) };
    }

    if (missionId === "read_news") {
      if (!targetId || targetId.length > 512) {
        return {
          valid: false,
          code: "INVALID_MISSION_TARGET",
          message: "read_news requires a valid news article target_id",
        };
      }
      const row = await db.get(
        `SELECT id, url FROM ${p}news_articles WHERE CAST(id AS TEXT) = :tid OR url = :tid LIMIT 1`,
        { ":tid": targetId }
      );
      if (!row) {
        return {
          valid: false,
          code: "INVALID_MISSION_TARGET",
          message: "Referenced news article target_id does not exist",
        };
      }
      return {
        valid: true,
        canonicalTargetId: String(row.id),
        alternateTargetId: String(row.url || ""),
      };
    }

    if (missionId === "visit_market") {
      if (!targetId) {
        return {
          valid: false,
          code: "INVALID_MISSION_TARGET",
          message: "visit_market requires a valid market asset target_id",
        };
      }
      const canonical = normalizeMarketTargetSymbol(targetId);
      if (!canonical) {
        return {
          valid: false,
          code: "INVALID_MISSION_TARGET",
          message: "Referenced market symbol does not exist in authoritative catalog",
        };
      }
      return {
        valid: true,
        canonicalTargetId: canonical,
        alternateTargetId: targetId.toUpperCase(),
      };
    }

    return {
      valid: false,
      code: "INVALID_MISSION_TARGET",
      message: "Unsupported mission target validation",
    };
  }

  async function verifyMissionCompletionEvidence(db, { userId, missionId, targetId, targetCheck, nowSec }) {
    assertPublicDbProxyEnforced(db, "verifyMissionCompletionEvidence");
    const uid = String(userId);
    const effectiveNowSec = Number.isFinite(Number(nowSec)) ? Math.floor(Number(nowSec)) : Math.floor(Date.now() / 1000);
    const todayStr = getTehranDateString(effectiveNowSec * 1000);
    const weekStartStr = getTehranWeekStart(todayStr);
    const dayStartSec = getTehranDateStartEpochSec(todayStr);
    const weekStartSec = getTehranDateStartEpochSec(weekStartStr);
    const weeklyPeriodKey = `weekly:${weekStartStr}`;

    if (missionId === "daily_login") {
      const existingUser = await db.get(
        `SELECT telegram_id, mini_app_opened_at FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      const openedAtSec = Number(existingUser?.mini_app_opened_at || 0);
      if (
        !existingUser ||
        openedAtSec <= 0 ||
        openedAtSec < dayStartSec ||
        openedAtSec > effectiveNowSec + 60 ||
        getTehranDateString(openedAtSec * 1000) !== todayStr
      ) {
        return {
          ok: false,
          code: "MISSION_EVIDENCE_REQUIRED",
          message: "Daily login requires an active Mini App bootstrap session today (Asia/Tehran)",
        };
      }
      return { ok: true };
    }

    if (missionId === "read_analysis") {
      const hasEv = await privilegedGateway.hasMissionActionEvidence({
        userId: uid,
        missionId: "read_analysis",
        targetId: targetCheck.canonicalTargetId,
        periodKey: weeklyPeriodKey,
        minCreatedAt: weekStartSec,
        nowSec: effectiveNowSec,
      });
      if (!hasEv) {
        return {
          ok: false,
          code: "MISSION_EVIDENCE_REQUIRED",
          message: "Analysis must be opened and viewed during the current Tehran week before claiming mission reward",
        };
      }
      return { ok: true };
    }

    if (missionId === "read_news") {
      const hasPrimary = await privilegedGateway.hasMissionActionEvidence({
        userId: uid,
        missionId: "read_news",
        targetId: targetCheck.canonicalTargetId,
        periodKey: weeklyPeriodKey,
        minCreatedAt: weekStartSec,
        nowSec: effectiveNowSec,
      });
      const hasAlt = !hasPrimary && targetCheck.alternateTargetId
        ? await privilegedGateway.hasMissionActionEvidence({
            userId: uid,
            missionId: "read_news",
            targetId: targetCheck.alternateTargetId,
            periodKey: weeklyPeriodKey,
            minCreatedAt: weekStartSec,
            nowSec: effectiveNowSec,
          })
        : false;
      if (!hasPrimary && !hasAlt) {
        return {
          ok: false,
          code: "MISSION_EVIDENCE_REQUIRED",
          message: "News article view must be recorded during the current Tehran week before claiming mission reward",
        };
      }
      return { ok: true };
    }

    if (missionId === "visit_market") {
      const hasPrimary = await privilegedGateway.hasMissionActionEvidence({
        userId: uid,
        missionId: "visit_market",
        targetId: targetCheck.canonicalTargetId,
        periodKey: weeklyPeriodKey,
        minCreatedAt: weekStartSec,
        nowSec: effectiveNowSec,
      });
      const hasAlt = !hasPrimary && targetCheck.alternateTargetId
        ? await privilegedGateway.hasMissionActionEvidence({
            userId: uid,
            missionId: "visit_market",
            targetId: targetCheck.alternateTargetId,
            periodKey: weeklyPeriodKey,
            minCreatedAt: weekStartSec,
            nowSec: effectiveNowSec,
          })
        : false;
      if (!hasPrimary && !hasAlt) {
        return {
          ok: false,
          code: "MISSION_EVIDENCE_REQUIRED",
          message: "Market asset detail must be resolved during the current Tehran week before claiming mission reward",
        };
      }
      return { ok: true };
    }

    if (missionId === "check_calendar") {
      const hasEv = await privilegedGateway.hasMissionActionEvidence({
        userId: uid,
        missionId: "check_calendar",
        targetId: "calendar",
        periodKey: weeklyPeriodKey,
        minCreatedAt: weekStartSec,
        nowSec: effectiveNowSec,
      });
      if (hasEv) {
        return { ok: true };
      }
      const reminderRow = await db
        .get(
          `SELECT id FROM ${p}calendar_reminders
           WHERE user_id = :uid AND created_at >= :minCreated AND created_at <= :maxCreated
           LIMIT 1`,
          { ":uid": uid, ":minCreated": weekStartSec, ":maxCreated": effectiveNowSec + 60 }
        )
        .catch(() => null);
      if (reminderRow && reminderRow.id) {
        return { ok: true };
      }
      return {
        ok: false,
        code: "MISSION_EVIDENCE_REQUIRED",
        message: "Calendar interaction must be recorded during the current Tehran week before claiming mission reward",
      };
    }

    return {
      ok: false,
      code: "MISSION_EVIDENCE_REQUIRED",
      message: "Server-side mission completion evidence is required",
    };
  }

  function buildUserFenceSql(uidParam = ":uid", nowParam = ":nowSec") {
    return `NOT EXISTS (
      SELECT 1 FROM ${p}app_content c
      WHERE c.id = 'claim:acct_del:' || ${uidParam}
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
          OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > ${nowParam}
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${p}app_content l
      WHERE l.id = 'ledger_maintenance_lock'
        AND UPPER(l.title) = 'LOCKED'
        AND (
          json_valid(l.sections) = 0
          OR json_extract(l.sections, '$.expires_at') IS NULL
          OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > ${nowParam}
        )
    )`;
  }

  function buildActiveUserAndTombstoneFenceSql(uidParam = ":uid", nowParam = ":nowSec") {
    return `EXISTS (
      SELECT 1 FROM ${p}users u WHERE u.telegram_id = ${uidParam}
    )
    AND ${buildUserFenceSql(uidParam, nowParam)}
    AND NOT EXISTS (
      SELECT 1 FROM ${p}deleted_users d
      WHERE d.telegram_id = ${uidParam}
        AND d.cooldown_until > ${nowParam}
    )`;
  }

  function buildDualUserFenceSql(uidParam = ":uid", invParam = ":inv", nowParam = ":nowSec") {
    return `EXISTS (
      SELECT 1 FROM ${p}users u WHERE u.telegram_id = ${uidParam}
    )
    AND EXISTS (
      SELECT 1 FROM ${p}users u2 WHERE u2.telegram_id = ${invParam}
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${p}app_content c
      WHERE c.id IN ('claim:acct_del:' || ${uidParam}, 'claim:acct_del:' || ${invParam})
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
          OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > ${nowParam}
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${p}app_content l
      WHERE l.id = 'ledger_maintenance_lock'
        AND UPPER(l.title) = 'LOCKED'
        AND (
          json_valid(l.sections) = 0
          OR json_extract(l.sections, '$.expires_at') IS NULL
          OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > ${nowParam}
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${p}deleted_users d
      WHERE d.telegram_id IN (${uidParam}, ${invParam})
        AND d.cooldown_until > ${nowParam}
    )`;
  }

  async function ensureUserRecord(db, userObj, options = {}) {
    assertPublicDbProxyEnforced(db, "ensureUserRecord");
    const uid = String(userObj.id || userObj.telegram_id || userObj.user_id);
    const username = userObj.username ? String(userObj.username).trim() : null;
    const firstName = userObj.first_name ? String(userObj.first_name).trim() : null;
    const lastName = userObj.last_name ? String(userObj.last_name).trim() : null;
    const lang = userObj.lang === "en" || userObj.language_code === "en" ? "en" : "fa";
    const nowSec = options.nowSec !== undefined && Number.isFinite(Number(options.nowSec))
      ? Math.floor(Number(options.nowSec))
      : Math.floor(Date.now() / 1000);
    const markMiniAppOpened = Boolean(options.markMiniAppOpened);

    if (markMiniAppOpened) {
      await db.run(
        `INSERT INTO ${p}users (telegram_id, username, first_name, last_name, lang, last_active_at, mini_app_opened_at)
         SELECT :uid, :un, :fn, :ln, :lang, :nowSec, :nowSec
         FROM (SELECT 1)
         WHERE ${buildUserFenceSql(":uid", ":nowSec")}
         ON CONFLICT(telegram_id) DO UPDATE SET
           username = COALESCE(:un, ${p}users.username),
           first_name = COALESCE(:fn, ${p}users.first_name),
           last_name = COALESCE(:ln, ${p}users.last_name),
           last_active_at = :nowSec,
           mini_app_opened_at = :nowSec
         WHERE ${buildUserFenceSql(":uid", ":nowSec")}`,
        {
          ":uid": uid,
          ":un": username,
          ":fn": firstName,
          ":ln": lastName,
          ":lang": lang,
          ":nowSec": nowSec,
        }
      );
    } else {
      await db.run(
        `INSERT INTO ${p}users (telegram_id, username, first_name, last_name, lang, last_active_at, mini_app_opened_at)
         SELECT :uid, :un, :fn, :ln, :lang, :nowSec, NULL
         FROM (SELECT 1)
         WHERE ${buildUserFenceSql(":uid", ":nowSec")}
         ON CONFLICT(telegram_id) DO UPDATE SET
           username = COALESCE(:un, ${p}users.username),
           first_name = COALESCE(:fn, ${p}users.first_name),
           last_name = COALESCE(:ln, ${p}users.last_name),
           last_active_at = :nowSec
         WHERE ${buildUserFenceSql(":uid", ":nowSec")}`,
        {
          ":uid": uid,
          ":un": username,
          ":fn": firstName,
          ":ln": lastName,
          ":lang": lang,
          ":nowSec": nowSec,
        }
      );
    }

    return await db.get(
      `SELECT telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, created_at, updated_at
       FROM ${p}users WHERE telegram_id = :uid`,
      { ":uid": uid }
    );
  }

  async function buildUserBootstrapPayload(db, userRow, isAdmin, extra = {}) {
    assertPublicDbProxyEnforced(db, "buildUserBootstrapPayload");
    const uid = String(userRow.telegram_id);
    const wlRows = await db.all(
      `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": uid }
    );
    const watchlist = (wlRows || []).map((r) => String(r.symbol).toUpperCase());

    const vipRow = await db.get(
      `SELECT membership_level, membership_status FROM ${p}membership_users WHERE telegram_id = :uid`,
      { ":uid": uid }
    );
    const isVipMember = Boolean(
      vipRow &&
        (vipRow.membership_status === "ACTIVE" || vipRow.membership_status === "APPROVED") &&
        vipRow.membership_level &&
        vipRow.membership_level !== "FREE" &&
        vipRow.membership_level !== "NORMAL"
    );
    const isPremium = Number(userRow.is_premium || 0) === 1 || isVipMember;
    const channelJoined = Number(userRow.channel_joined || 0) === 1;
    const adminFlag = Boolean(isAdmin);
    const bal = await getBalance(db, uid, { prefix: p });
    const walletBalance = Number(bal?.balance || 0);

    return {
      status: "success",
      user: {
        id: userRow.telegram_id,
        user_id: userRow.telegram_id,
        telegram_id: userRow.telegram_id,
        username: userRow.username,
        first_name: userRow.first_name,
        last_name: userRow.last_name,
        lang: userRow.lang || "fa",
        channel_joined: channelJoined,
        is_premium: isPremium,
        is_admin: adminFlag,
        beta_popup_seen: true,
      },
      watchlist,
      channel_joined: channelJoined,
      is_admin: adminFlag,
      is_premium: isPremium,
      wallet_balance: walletBalance,
      wallet_changed: false,
      telegram_app_id: targetAppId || null,
      web_app_url: targetWebAppUrl || null,
      bot_username: cleanBotUsername || null,
      required_channel: targetChannel || null,
      ...extra,
    };
  }

  return Object.freeze({
    // ── 1. Root & Health ─────────────────────────────────────────────────────
    async handleRoot(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /");
      return ctx.json({
        status: "ok",
        service: "AmirBTC Telegram Serverless Backend",
        phase: "phase-2-foundation",
      });
    },

    async handleHealth(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/health");
      const probe = await ctx.db.get(`SELECT 1 AS ready`);
      const botConfigured = await privilegedGateway.isBotConfigured();
      return ctx.json({
        status: "ok",
        runtime: "telegram-serverless",
        telegram_app_id: targetAppId || null,
        web_app_url: targetWebAppUrl || null,
        bot_configured: Boolean(botConfigured),
        database_ready: Number(probe?.ready) === 1,
        redis_ready: true,
      });
    },

    // ── 2. Telegram Webhook & /start Contract ────────────────────────────────
    async handleTelegramWebhook(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /telegram");
      const secretHeader = ctx.headers["x-telegram-bot-api-secret-token"] || "";
      const secCheck = await privilegedGateway.verifyWebhookSecretHeader(secretHeader);
      if (!secCheck.ok) {
        return ctx.json({ status: "error", code: secCheck.code, message: secCheck.message }, secCheck.status);
      }

      const update = ctx.body || {};
      const msg = update.message || update.edited_message || null;
      if (!msg || !msg.from) {
        return ctx.json({ status: "ok", handled: false });
      }

      const sender = msg.from;
      const uid = String(sender.id);
      const text = String(msg.text || "").trim();

      const userRow = await ensureUserRecord(ctx.db, sender);

      if (text.startsWith("/start")) {
        const parts = text.split(/\s+/);
        const startPayload = parts[1] || "";
        // Fail closed: if requiredChannel is not configured, DB channel_joined = 1 cannot claim membership
        const joined = Boolean(targetChannel) && Number(userRow?.channel_joined || 0) === 1;
        const joinUrl = buildChannelJoinUrl(targetChannel);
        const vaultStagingIdentity = !targetChannel
          ? await privilegedGateway.getStagingIdentity()
          : { telegramAppId: null, webAppOrigin: null };
        const isStagingPreview = !targetChannel && isVerifiedStagingVaultIdentity(vaultStagingIdentity);
        const stagingWebAppUrl = isStagingPreview ? `${vaultStagingIdentity.webAppOrigin}/` : null;

        const notificationPayload = joined
          ? {
              type: "bot_welcome",
              chat_id: uid,
              text: "به دستیار هوشمند AmirBTC خوش آمدید! برای ورود روی دکمه زیر بزنید.",
              ...(targetWebAppUrl
                ? {
                    reply_markup: {
                      inline_keyboard: [[{ text: "ورود به مینی‌اپ AmirBTC", web_app: { url: targetWebAppUrl } }]],
                    },
                  }
                : {}),
            }
          : targetChannel
            ? {
                type: "bot_mandatory_join",
                chat_id: uid,
                text: joinUrl
                  ? `برای استفاده از AmirBTC ابتدا در کانال رسمی ${targetChannel} عضو شوید.`
                  : "برای استفاده از AmirBTC ابتدا در کانال رسمی عضو شوید.",
                ...(joinUrl
                  ? {
                      reply_markup: {
                        inline_keyboard: [
                          [{ text: "عضویت در کانال", url: joinUrl }],
                        ],
                      },
                    }
                  : {}),
              }
            : isStagingPreview && stagingWebAppUrl
              ? {
                  type: "bot_welcome",
                  chat_id: uid,
                  text: "به دستیار هوشمند AmirBTC خوش آمدید! برای ورود روی دکمه زیر بزنید.",
                  reply_markup: {
                    inline_keyboard: [[{ text: "ورود به مینی‌اپ AmirBTC", web_app: { url: stagingWebAppUrl } }]],
                  },
                }
              : {
                  type: "bot_mandatory_join_unconfigured",
                  chat_id: uid,
                  text: "⚠️ تنظیمات کانال رسمی برای این محیط پیکربندی نشده است و بررسی عضویت در دسترس نیست.",
                };

        const queued = await enqueueNotification(
          ctx.db,
          {
            userId: uid,
            channel: "telegram",
            priority: "high",
            payload: notificationPayload,
          },
          { prefix: p }
        );

        return ctx.json({
          status: "ok",
          handled: true,
          command: "/start",
          user_id: uid,
          channel_joined: joined,
          start_payload: startPayload || null,
          queued_notification_id: queued.item?.id ?? queued.id ?? null,
        });
      }

      return ctx.json({ status: "ok", handled: true, user_id: uid });
    },

    // ── 3. Users & Mandatory Channel Join ────────────────────────────────────
    async handleUserBootstrap(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/users/bootstrap");
      const uid = String(ctx.user.id);
      const body = ctx.body || {};

      const existingBefore = await ctx.db.get(
        `SELECT telegram_id, channel_joined FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      const isNewUser = !existingBefore;

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const userRow = await ensureUserRecord(
        ctx.db,
        {
          id: uid,
          username: body.username ?? ctx.user.username,
          first_name: body.first_name ?? ctx.user.first_name,
          last_name: body.last_name ?? ctx.user.last_name,
          lang: body.lang ?? ctx.user.language_code,
        },
        { markMiniAppOpened: true, nowSec }
      );

      // Anti-abuse Referral Attribution on first bootstrap
      let referralAttributed = false;
      const rawRef = body.referrer_id ? String(body.referrer_id).replace(/^ref_/i, "").trim() : (ctx.startParam ? String(ctx.startParam).replace(/^ref_/i, "").trim() : "");
      if (isNewUser && rawRef && rawRef !== uid && /^\d+$/.test(rawRef)) {
        const inviterRow = await ctx.db.get(
          `SELECT telegram_id FROM ${p}users WHERE telegram_id = :inv`,
          { ":inv": rawRef }
        );
        const tombstone = await ctx.db.get(
          `SELECT telegram_id, cooldown_until FROM ${p}deleted_users WHERE telegram_id IN (:uid, :inv) AND cooldown_until > :nowSec`,
          { ":uid": uid, ":inv": rawRef, ":nowSec": nowSec }
        );
        const pairHashForward = await computeSha256Hex(`${rawRef}:${uid}`);
        const pairHashReverse = await computeSha256Hex(`${uid}:${rawRef}`);
        const pairAlreadyClaimed = await ctx.db.get(
          `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash IN (:ph1, :ph2) LIMIT 1`,
          { ":ph1": pairHashForward, ":ph2": pairHashReverse }
        );
        const reciprocalExisting = await ctx.db.get(
          `SELECT id FROM ${p}referrals WHERE inviter_id = :uid AND invitee_id = :inv LIMIT 1`,
          { ":uid": uid, ":inv": rawRef }
        );

        if (inviterRow && !tombstone && !pairAlreadyClaimed && !reciprocalExisting) {
          const ins = await ctx.db.run(
            `INSERT OR IGNORE INTO ${p}referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source)
             SELECT :inv, :uid, 0, 0, 'pending', 'miniapp_bootstrap'
             FROM (SELECT 1)
             WHERE ${buildDualUserFenceSql(":uid", ":inv", ":nowSec")}`,
            { ":inv": rawRef, ":uid": uid, ":nowSec": nowSec }
          );
          referralAttributed = Number(ins?.rowsAffected || 0) > 0;
        }
      }

      const payload = await buildUserBootstrapPayload(ctx.db, userRow, ctx.isAdmin, {
        referral_attributed: referralAttributed,
      });
      return ctx.json(payload);
    },

    async handleGetMe(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/users/me");
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const userRow = await ensureUserRecord(ctx.db, ctx.user, {
        markMiniAppOpened: true,
        nowSec,
      });
      const payload = await buildUserBootstrapPayload(ctx.db, userRow, ctx.isAdmin);
      return ctx.json(payload);
    },

    async handleUpdateUserSettings(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/users/me/settings");
      const uid = String(ctx.user.id);
      const lang = ctx.body?.lang;
      if (lang !== "fa" && lang !== "en") {
        return ctx.json({ status: "error", code: "INVALID_LANG", message: "lang must be 'fa' or 'en'" }, 400);
      }
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      await ctx.db.run(
        `UPDATE ${p}users
         SET lang = :lang, updated_at = :nowSec
         WHERE telegram_id = :uid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":lang": lang, ":uid": uid, ":nowSec": nowSec }
      );
      const updated = await ctx.db.get(
        `SELECT telegram_id, username, first_name, last_name, lang, channel_joined, is_premium
         FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        user: {
          user_id: updated.telegram_id,
          username: updated.username,
          first_name: updated.first_name,
          last_name: updated.last_name,
          lang: updated.lang,
          channel_joined: Number(updated.channel_joined || 0) === 1,
        },
      });
    },

    async handleDeleteAccount(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/users/me");
      const uid = String(ctx.user.id);
      const res = await privilegedGateway.executeUserAccountDeletion(uid);
      if (!res.ok) {
        if (res.reason === "LEDGER_MAINTENANCE_LOCKED" || res.code === "LEDGER_MAINTENANCE_LOCKED") {
          return ctx.json(
            {
              status: "error",
              code: "LEDGER_MAINTENANCE_LOCKED",
              message: res.message || "Account deletion suspended during maintenance",
            },
            503
          );
        }
        return ctx.json({ status: "error", code: res.reason || "DELETE_FAILED", message: "User not found" }, 404);
      }
      return ctx.json({
        status: "success",
        deleted: true,
        user_id: uid,
        burned_balance: res.burnedBalance,
        archived_transactions: res.archivedTransactions,
      });
    },

    async handleCheckJoin(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/check-join");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      if (!targetChannel) {
        return ctx.json(
          {
            status: "error",
            code: "CHANNEL_VERIFICATION_DISABLED",
            message: "Required channel is not configured for this environment",
            channel_joined: false,
            joined: false,
            verified: false,
            from_db: false,
            required_channel: null,
          },
          503
        );
      }

      const existingRow = await ctx.db.get(
        `SELECT channel_joined FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );

      // Fail closed: never initialize `joined` from DB state or client parameters.
      // Only a live, valid Telegram getChatMember response may establish joined = true.
      if (!apiClient || typeof apiClient.getChatMember !== "function") {
        return ctx.json(
          {
            status: "error",
            code: "MEMBERSHIP_VERIFICATION_UNAVAILABLE",
            message: "Channel membership verification is temporarily unavailable",
            channel_joined: false,
            joined: false,
            verified: false,
            from_db: false,
            required_channel: targetChannel,
          },
          503
        );
      }

      let memberRes;
      try {
        const numericUserId = Number(uid);
        memberRes = await apiClient.getChatMember({
          chat_id: targetChannel,
          user_id: Number.isSafeInteger(numericUserId) && numericUserId > 0 ? numericUserId : uid,
        });
      } catch {
        return ctx.json(
          {
            status: "error",
            code: "MEMBERSHIP_VERIFICATION_FAILED",
            message: "Unable to verify channel membership with Telegram at this time",
            channel_joined: false,
            joined: false,
            verified: false,
            from_db: false,
            required_channel: targetChannel,
          },
          502
        );
      }

      const rawStatus = memberRes && typeof memberRes === "object"
        ? (memberRes.status ?? memberRes.result?.status)
        : "";
      const status = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
      const validStatuses = new Set([
        "creator",
        "administrator",
        "member",
        "restricted",
        "left",
        "kicked",
      ]);

      if (!validStatuses.has(status)) {
        return ctx.json(
          {
            status: "error",
            code: "MEMBERSHIP_VERIFICATION_FAILED",
            message: "Malformed or unrecognized membership status from Telegram",
            channel_joined: false,
            joined: false,
            verified: false,
            from_db: false,
            required_channel: targetChannel,
          },
          502
        );
      }

      const isMemberFlag = Boolean(memberRes?.is_member ?? memberRes?.result?.is_member);
      const apiConfirmedMember =
        status === "creator" ||
        status === "administrator" ||
        status === "member" ||
        (status === "restricted" && isMemberFlag);

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      let joined = false;
      if (apiConfirmedMember) {
        const upd = await ctx.db.run(
          `UPDATE ${p}users
           SET channel_joined = 1,
               channel_verified_at = COALESCE(channel_verified_at, :nowSec),
               updated_at = :nowSec
           WHERE telegram_id = :uid
             AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(upd?.rowsAffected || 0) === 1) {
          joined = true;
        }
      } else {
        joined = false;
        if (Number(existingRow?.channel_joined || 0) === 1) {
          await ctx.db.run(
            `UPDATE ${p}users
             SET channel_joined = 0, updated_at = :nowSec
             WHERE telegram_id = :uid
               AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
            { ":uid": uid, ":nowSec": nowSec }
          );
        }
      }

      if (joined) {
        // Settle pending referral reward only after live server-verified channel membership
        const pendingRef = await ctx.db.get(
          `SELECT id, inviter_id, rewarded FROM ${p}referrals WHERE invitee_id = :uid AND rewarded = 0 LIMIT 1`,
          { ":uid": uid }
        );
        if (pendingRef && Number(pendingRef.rewarded) === 0) {
          const inviterId = String(pendingRef.inviter_id);
          const emergencyCtrl = await ctx.db
            .get(
              `SELECT disable_referral_rewards, disable_reward_engine
               FROM ${p}reward_emergency_controls WHERE id = 1`
            )
            .catch(() => null);
          const referralRewardsDisabled =
            Number(emergencyCtrl?.disable_referral_rewards || 0) === 1 ||
            Number(emergencyCtrl?.disable_reward_engine || 0) === 1;

          if (referralRewardsDisabled) {
            await ctx.db.run(
              `UPDATE ${p}referrals
               SET channel_verified = 1, updated_at = :nowSec
               WHERE id = :id
                 AND invitee_id = :uid
                 AND inviter_id = :inv
                 AND rewarded = 0
                 AND ${buildDualUserFenceSql(":uid", ":inv", ":nowSec")}`,
              { ":id": pendingRef.id, ":uid": uid, ":inv": inviterId, ":nowSec": nowSec }
            );
          } else {
            const interruptStage = ctx.simulateReferralInterruption || ctx.body?.__test_interrupt_referral || null;

            // Step 12A: Record channel verification without prematurely locking rewarded = 1 (fenced for both :uid and :inv)
            const upd12a = await ctx.db.run(
              `UPDATE ${p}referrals
               SET channel_verified = 1, status = 'verified', updated_at = :nowSec
               WHERE id = :id
                 AND invitee_id = :uid
                 AND inviter_id = :inv
                 AND rewarded = 0
                 AND ${buildDualUserFenceSql(":uid", ":inv", ":nowSec")}`,
              { ":id": pendingRef.id, ":uid": uid, ":inv": inviterId, ":nowSec": nowSec }
            );
            if (Number(upd12a?.rowsAffected ?? upd12a?.changes ?? 0) === 0) {
              const checkRef = await ctx.db.get(
                `SELECT id, rewarded FROM ${p}referrals WHERE id = :id`,
                { ":id": pendingRef.id }
              );
              if (!checkRef || Number(checkRef.rewarded) === 0) {
                throw new Error("REFERRAL_SETTLEMENT_FENCED_AT_12A");
              }
            }

            if (interruptStage === "before_credit_tokens") {
              throw new Error("REFERRAL_INTERRUPTED_BEFORE_CREDIT_TOKENS");
            }

            // Step 12B: Credit inviter in immutable ledger (idempotent on UNIQUE ref_id, fenced for active user/claim/ETL/tombstone)
            await creditTokens(
              ctx.db,
              {
                userId: inviterId,
                amount: 50,
                txType: "referral",
                refId: `referral:${inviterId}:${uid}`,
                description: `Referral reward for invitee ${uid}`,
                source: "referral_engine",
              },
              { prefix: p, requireActiveUser: true }
            );

            if (interruptStage === "after_credit_tokens") {
              throw new Error("REFERRAL_INTERRUPTED_AFTER_CREDIT_TOKENS");
            }

            // Step 12C: Record permanent anti-abuse pair hash with ON CONFLICT(pair_hash) DO NOTHING + post-SELECT verification
            const pairHash = await computeSha256Hex(`${inviterId}:${uid}`);
            await ctx.db.run(
              `INSERT INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
               SELECT :ph, 'pair', :nowSec
               FROM (SELECT 1)
               WHERE ${buildDualUserFenceSql(":uid", ":inv", ":nowSec")}
               ON CONFLICT(pair_hash) DO NOTHING`,
              { ":ph": pairHash, ":uid": uid, ":inv": inviterId, ":nowSec": nowSec }
            );
            const verifiedPairRow = await ctx.db.get(
              `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash = :ph`,
              { ":ph": pairHash }
            );
            if (!verifiedPairRow) {
              throw new Error("REFERRAL_SETTLEMENT_FENCED_AT_12C");
            }

            if (interruptStage === "before_mark_rewarded") {
              throw new Error("REFERRAL_INTERRUPTED_BEFORE_MARK_REWARDED");
            }

            // Step 12D: Finalize referral row as rewarded = 1 (fenced for both :uid and :inv)
            const upd12d = await ctx.db.run(
              `UPDATE ${p}referrals
               SET channel_verified = 1, rewarded = 1, status = 'active', updated_at = :nowSec
               WHERE id = :id
                 AND invitee_id = :uid
                 AND inviter_id = :inv
                 AND rewarded = 0
                 AND ${buildDualUserFenceSql(":uid", ":inv", ":nowSec")}`,
              { ":id": pendingRef.id, ":uid": uid, ":inv": inviterId, ":nowSec": nowSec }
            );
            if (Number(upd12d?.rowsAffected ?? upd12d?.changes ?? 0) === 0) {
              const finalRef = await ctx.db.get(
                `SELECT id, rewarded FROM ${p}referrals WHERE id = :id`,
                { ":id": pendingRef.id }
              );
              if (!finalRef || Number(finalRef.rewarded) !== 1) {
                throw new Error("REFERRAL_SETTLEMENT_FENCED_AT_12D");
              }
            }

            if (interruptStage === "after_mark_rewarded") {
              throw new Error("REFERRAL_INTERRUPTED_AFTER_MARK_REWARDED");
            }
          }
        }
      }

      return ctx.json({
        status: "success",
        channel_joined: joined,
        joined,
        verified: true,
        from_db: false,
        required_channel: targetChannel,
      });
    },

    // ── 4. Watchlist ─────────────────────────────────────────────────────────
    async handleGetWatchlist(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/watchlist");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        symbols: (rows || []).map((r) => String(r.symbol).toUpperCase()), watchlist: (rows || []).map((r) => String(r.symbol).toUpperCase()),
      });
    },

    async handleReplaceWatchlist(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/watchlist");
      const uid = String(ctx.user.id);
      const rawSymbols = ctx.body?.symbols;
      if (!Array.isArray(rawSymbols)) {
        return ctx.json({ status: "error", code: "INVALID_SYMBOLS", message: "symbols must be an array" }, 400);
      }

      const deduped = [];
      const seen = new Set();
      for (const item of rawSymbols) {
        const clean = String(item || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (!clean || clean.length > 20) continue;
        if (!seen.has(clean)) {
          seen.add(clean);
          deduped.push(clean);
        }
      }
      if (deduped.length > maxWatchlist) {
        return ctx.json(
          { status: "error", code: "WATCHLIST_LIMIT_EXCEEDED", message: `Maximum ${maxWatchlist} symbols allowed` },
          400
        );
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      await ctx.db.run(
        `DELETE FROM ${p}watchlist_items
         WHERE user_id = :uid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      for (let i = 0; i < deduped.length; i++) {
        const ins = await ctx.db.run(
          `INSERT INTO ${p}watchlist_items (user_id, symbol, position)
           SELECT :uid, :sym, :pos
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": uid, ":sym": deduped[i], ":pos": i, ":nowSec": nowSec }
        );
        if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
          return ctx.json(
            { status: "error", code: "WATCHLIST_WRITE_FENCED", message: "Watchlist update blocked by active maintenance or account deletion" },
            503
          );
        }
      }

      return ctx.json({
        status: "success",
        symbols: deduped,
      });
    },

    async handleAddWatchlistItem(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/watchlist");
      const uid = String(ctx.user.id);
      if (!ctx.body || typeof ctx.body !== "object" || Array.isArray(ctx.body)) {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Request body must be a JSON object with a symbol" },
          400
        );
      }

      const rawSymbol = ctx.body.symbol;
      if (typeof rawSymbol !== "string") {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }
      const trimmedSymbol = rawSymbol.trim().toUpperCase();
      if (!trimmedSymbol || !/^[A-Z0-9]+(?:[\/_-][A-Z0-9]+)*$/.test(trimmedSymbol)) {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }
      const cleanSymbol = trimmedSymbol.replace(/[^A-Z0-9]/g, "");
      if (!cleanSymbol || cleanSymbol.length > 20 || !/[A-Z]/.test(cleanSymbol)) {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      // Atomic check-and-insert in a single SQLite statement:
      // 1. Prevents duplicate (user_id, symbol) rows under concurrent requests (F-01).
      // 2. Enforces maxWatchlist capacity inside the same atomic INSERT ... SELECT ... WHERE (F-02).
      // 3. Enforces R33 active user, deletion claim, ETL lock, and tombstone cooldown fences.
      const insRes = await ctx.db.run(
        `INSERT INTO ${p}watchlist_items (user_id, symbol, position)
         SELECT
           :uid,
           :sym,
           COALESCE((SELECT MAX(position) + 1 FROM ${p}watchlist_items WHERE user_id = :uid), 0)
         WHERE NOT EXISTS (
           SELECT 1 FROM ${p}watchlist_items
           WHERE user_id = :uid AND UPPER(symbol) = :sym
         )
         AND (
           SELECT COUNT(DISTINCT UPPER(symbol)) FROM ${p}watchlist_items
           WHERE user_id = :uid
         ) < :maxLimit
         AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":sym": cleanSymbol, ":maxLimit": maxWatchlist, ":nowSec": nowSec }
      );

      const inserted = Number(insRes?.rowsAffected || 0) > 0;

      const updatedRows = await ctx.db.all(
        `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
        { ":uid": uid }
      );
      const updatedSymbols = [];
      const seen = new Set();
      for (const r of updatedRows || []) {
        const sym = String(r.symbol).toUpperCase();
        if (!seen.has(sym)) {
          seen.add(sym);
          updatedSymbols.push(sym);
        }
      }

      if (!inserted) {
        if (seen.has(cleanSymbol)) {
          return ctx.json({
            status: "success",
            symbol: cleanSymbol,
            action: "added",
            added: false,
            already_exists: true,
            symbols: updatedSymbols,
            watchlist: updatedSymbols,
          });
        }
        if (updatedSymbols.length >= maxWatchlist) {
          return ctx.json(
            { status: "error", code: "WATCHLIST_LIMIT_EXCEEDED", message: `Maximum ${maxWatchlist} symbols allowed` },
            400
          );
        }
        return ctx.json(
          { status: "error", code: "WATCHLIST_WRITE_FENCED", message: "Watchlist update blocked by active maintenance or account deletion" },
          503
        );
      }

      return ctx.json({
        status: "success",
        symbol: cleanSymbol,
        action: "added",
        added: true,
        already_exists: false,
        symbols: updatedSymbols,
        watchlist: updatedSymbols,
      });
    },

    async handleRemoveWatchlistItem(ctx, rawSymbol) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/watchlist/:symbol");
      const uid = String(ctx.user.id);
      if (typeof rawSymbol !== "string") {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }
      let decodedSymbol = rawSymbol;
      try {
        decodedSymbol = decodeURIComponent(rawSymbol);
      } catch {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }
      const trimmedSymbol = decodedSymbol.trim().toUpperCase();
      if (!trimmedSymbol || !/^[A-Z0-9]+(?:[_-][A-Z0-9]+)*$/.test(trimmedSymbol)) {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }
      const cleanSymbol = trimmedSymbol.replace(/[^A-Z0-9]/g, "");
      if (!cleanSymbol || cleanSymbol.length > 20 || !/[A-Z]/.test(cleanSymbol)) {
        return ctx.json(
          { status: "error", code: "INVALID_SYMBOL", message: "Valid symbol is required" },
          400
        );
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);

      // Step 13D-1: Fenced single-statement DELETE
      const delRes = await ctx.db.run(
        `DELETE FROM ${p}watchlist_items
         WHERE user_id = :uid
           AND UPPER(symbol) = :sym
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":sym": cleanSymbol, ":nowSec": nowSec }
      );
      const removed = Number(delRes?.rowsAffected || 0) > 0;

      // Step 13D-2: Single-statement atomic reindexing (0..N-1) fenced against user/claim/ETL/tombstone
      if (removed) {
        await ctx.db.run(
          `UPDATE ${p}watchlist_items
           SET position = (
             SELECT COUNT(*)
             FROM ${p}watchlist_items AS w2
             WHERE w2.user_id = ${p}watchlist_items.user_id
               AND (
                 w2.position < ${p}watchlist_items.position
                 OR (w2.position = ${p}watchlist_items.position AND w2.id < ${p}watchlist_items.id)
               )
           )
           WHERE user_id = :uid
             AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": uid, ":nowSec": nowSec }
        );
      }

      const remainingRows = await ctx.db.all(
        `SELECT id, symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
        { ":uid": uid }
      );
      const updatedSymbols = (remainingRows || []).map((r) => String(r.symbol).toUpperCase());

      if (!removed) {
        return ctx.json(
          {
            status: "error",
            code: "WATCHLIST_ITEM_NOT_FOUND",
            message: "Symbol not found in watchlist",
            symbol: cleanSymbol,
            removed: false,
            deleted: false,
            symbols: updatedSymbols,
            watchlist: updatedSymbols,
          },
          404
        );
      }

      return ctx.json({
        status: "success",
        symbol: cleanSymbol,
        action: "removed",
        removed: true,
        deleted: true,
        symbols: updatedSymbols,
        watchlist: updatedSymbols,
      });
    },

    // ── 5. Wallet, Ledger, Check-in & Missions ───────────────────────────────
    async handleGetWalletSummary(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const tier = computeWalletTier(bal.balance);
      const streak = await ctx.db.get(
        `SELECT streak_day, last_claim_date, cycle_count FROM ${p}daily_checkin_streaks WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const recentTxs = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, created_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC LIMIT 20`,
        { ":uid": uid }
      );

      return ctx.json({
        status: "success",
        balance: bal.balance,
        seq: bal.seq,
        last_tx_id: bal.last_tx_id,
        tier,
        streak: {
          streak_day: Number(streak?.streak_day || 0),
          last_claim_date: streak?.last_claim_date || null,
          cycle_count: Number(streak?.cycle_count || 0),
        },
        history: recentTxs || [],
      });
    },

    async handleGetWalletHistory(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/history");
      const uid = String(ctx.user.id);
      const page = Math.max(1, Number(ctx.query.get("page") || 1));
      const limit = Math.max(1, Math.min(100, Number(ctx.query.get("limit") || 20)));
      const offset = (page - 1) * limit;

      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}token_transactions WHERE user_id = :uid AND status = 'completed'`,
        { ":uid": uid }
      );
      const rows = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, created_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC
         LIMIT :lim OFFSET :off`,
        { ":uid": uid, ":lim": limit, ":off": offset }
      );
      const total = Number(countRow?.cnt || 0);

      return ctx.json({
        status: "success",
        items: rows || [],
        history: rows || [],
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    },

    async handleClaimDailyCheckin(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/wallet/claim");
      const uid = String(ctx.user.id);

      const emergencyCtrl = await ctx.db
        .get(
          `SELECT disable_reward_engine
           FROM ${p}reward_emergency_controls WHERE id = 1`
        )
        .catch(() => null);
      if (Number(emergencyCtrl?.disable_reward_engine || 0) === 1) {
        return ctx.json(
          {
            status: "error",
            code: "DAILY_DISABLED",
            message: "Daily check-in rewards are temporarily disabled",
          },
          403
        );
      }

      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      // Strictly derive claimDate from server clock in Asia/Tehran; never trust ctx.body.claim_date
      const claimDate = getTehranDateString(nowMs);
      const yesterdayDate = getPreviousCalendarDateString(claimDate);

      const existingStreak = await ctx.db.get(
        `SELECT streak_day, last_claim_date, cycle_count FROM ${p}daily_checkin_streaks WHERE user_id = :uid`,
        { ":uid": uid }
      );

      let nextStreakDay = 1;
      if (existingStreak) {
        if (existingStreak.last_claim_date === claimDate) {
          nextStreakDay = Number(existingStreak.streak_day || 1);
        } else if (existingStreak.last_claim_date === yesterdayDate) {
          nextStreakDay = (Number(existingStreak.streak_day || 0) % 7) + 1;
        } else {
          nextStreakDay = 1;
        }
      }

      const baseReward = 10;
      const bonusReward = nextStreakDay === 7 ? 40 : 0;
      const totalReward = baseReward + bonusReward;

      const result = await claimDailyCheckin(
        ctx.db,
        {
          userId: uid,
          dayDate: claimDate,
          claimDate,
          baseReward,
          bonusReward,
        },
        { prefix: p }
      );

      const alreadyClaimed = Boolean(result.idempotent || result.alreadyClaimed);
      return ctx.json({
        status: "success",
        claimed: !alreadyClaimed,
        already_claimed: alreadyClaimed,
        reward: alreadyClaimed ? 0 : totalReward,
        base_reward: baseReward,
        bonus_reward: alreadyClaimed ? 0 : bonusReward,
        balance: result.balance,
        seq: result.seq,
        streak_day: Number(result.streak?.streak_day ?? nextStreakDay),
        cycle_count: Number(result.streak?.cycle_count ?? existingStreak?.cycle_count ?? 0),
        claim_date: claimDate,
      });
    },

    async handleCompleteMission(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/wallet/mission/complete");
      const uid = String(ctx.user.id);
      const missionId = String(ctx.body?.mission_id || ctx.body?.mission_type || "").trim();
      const targetId = String(ctx.body?.target_id || "").trim();
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);

      if (!missionId) {
        return ctx.json({ status: "error", code: "MISSING_MISSION_ID", message: "mission_id is required" }, 400);
      }

      const emergencyCtrl = await ctx.db
        .get(
          `SELECT disable_mission_rewards, disable_reward_engine
           FROM ${p}reward_emergency_controls WHERE id = 1`
        )
        .catch(() => null);
      if (
        Number(emergencyCtrl?.disable_mission_rewards || 0) === 1 ||
        Number(emergencyCtrl?.disable_reward_engine || 0) === 1
      ) {
        return ctx.json(
          { status: "error", code: "MISSION_DISABLED", message: "Mission rewards are temporarily disabled" },
          403
        );
      }

      const missionDef = await resolveAuthoritativeMission(ctx.db, missionId);
      if (!missionDef.found) {
        return ctx.json(
          { status: "error", code: "UNKNOWN_MISSION", message: "Unknown or unsupported mission_id" },
          422
        );
      }
      if (!missionDef.enabled) {
        return ctx.json(
          { status: "error", code: "MISSION_DISABLED", message: "Mission is currently disabled" },
          403
        );
      }

      const targetCheck = await validateMissionTarget(ctx.db, missionId, targetId);
      if (!targetCheck.valid) {
        return ctx.json(
          {
            status: "error",
            code: targetCheck.code || "INVALID_MISSION_TARGET",
            message: targetCheck.message || "Invalid or missing mission target_id",
          },
          422
        );
      }

      if (missionDef.requiresEventToken) {
        const rawEventToken = String(ctx.body?.event_token || "").trim();
        const tokenCheck = await privilegedGateway.verifyAndConsumeMissionEventToken(rawEventToken, {
          userId: uid,
          missionId,
          targetId,
          nowSec,
        });
        if (!tokenCheck.ok) {
          const reasonMap = {
            MISSING_TOKEN: { code: "MISSING_EVENT_TOKEN", message: "Missing mission event_token" },
            TOKEN_ALREADY_CONSUMED: { code: "REPLAYED_EVENT_TOKEN", message: "Mission event_token has already been used" },
            TOKEN_EXPIRED: { code: "EXPIRED_EVENT_TOKEN", message: "Mission event_token has expired" },
            USER_MISMATCH: { code: "TOKEN_USER_MISMATCH", message: "event_token belongs to another user" },
            MISSION_MISMATCH: { code: "TOKEN_MISSION_MISMATCH", message: "event_token was issued for a different mission" },
            TARGET_MISMATCH: { code: "TOKEN_TARGET_MISMATCH", message: "event_token target_id mismatch" },
            DWELL_TIME_NOT_MET: { code: "DWELL_TIME_NOT_MET", message: "Minimum mission dwell time not reached" },
          };
          const mapped = reasonMap[tokenCheck.reason] || {
            code: "INVALID_EVENT_TOKEN",
            message: "Invalid or forged mission event_token",
          };
          return ctx.json(
            {
              status: "error",
              code: mapped.code,
              message: mapped.message,
            },
            403
          );
        }
      }

      // Verify real server-side mission completion evidence BEFORE ensureUserRecord
      // so daily_login checks pre-existing Mini App bootstrap state and action missions
      // verify recorded server-side view/detail evidence.
      const evidenceCheck = await verifyMissionCompletionEvidence(ctx.db, {
        userId: uid,
        missionId,
        targetId,
        targetCheck,
        nowSec,
      });
      if (!evidenceCheck.ok) {
        return ctx.json(
          {
            status: "error",
            code: evidenceCheck.code || "MISSION_EVIDENCE_REQUIRED",
            message: evidenceCheck.message || "Server-side mission completion evidence is required",
          },
          403
        );
      }

      const userRow = await ensureUserRecord(ctx.db, ctx.user);
      const vipRow = await ctx.db.get(
        `SELECT membership_level, membership_status FROM ${p}membership_users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      const isVipMember = Boolean(
        vipRow &&
          (vipRow.membership_status === "ACTIVE" || vipRow.membership_status === "APPROVED") &&
          vipRow.membership_level &&
          vipRow.membership_level !== "FREE" &&
          vipRow.membership_level !== "NORMAL"
      );
      const isPremium = Number(userRow?.is_premium || 0) === 1 || isVipMember;

      // Authoritative server-side reward calculation: never trust client reward_amount
      const rewardAmount = isPremium
        ? Math.ceil(missionDef.tokenAmount * 1.5)
        : missionDef.tokenAmount;
      const rewardLabel = isPremium
        ? `+${rewardAmount} AB (1.5x پریمیوم)`
        : `+${rewardAmount} AB`;

      const todayStr = getTehranDateString(nowMs);
      const weekStartStr = getTehranWeekStart(todayStr);
      const periodKey = missionDef.isWeekly ? `weekly:${weekStartStr}` : `daily:${todayStr}`;

      const res = await claimMissionReward(
        ctx.db,
        {
          userId: uid,
          missionId,
          rewardAmount,
          periodKey,
          dailyDate: missionDef.isWeekly ? weekStartStr : todayStr,
          weekStart: missionDef.isWeekly ? weekStartStr : null,
          targetCount: missionDef.targetCount,
        },
        { prefix: p }
      );

      const alreadyRewarded = Boolean(res.idempotent || res.alreadyRewarded);
      const isNewCompletion = !alreadyRewarded;
      const newBalance = Number(res.balance || 0);
      const newTier = computeWalletTier(newBalance);

      return ctx.json({
        status: "success",
        mission_id: missionId,
        completed: true,
        is_new_completion: isNewCompletion,
        already_rewarded: alreadyRewarded,
        progress_count: missionDef.targetCount,
        target_count: missionDef.targetCount,
        reward_amount: rewardAmount,
        reward_label: rewardLabel,
        new_balance: newBalance,
        balance: newBalance,
        new_tier: newTier,
        seq: res.seq,
        period_key: periodKey,
        daily_date: res.dailyDate,
        week_start: missionDef.isWeekly ? weekStartStr : null,
      });
    },

    // ── 6. Referrals ─────────────────────────────────────────────────────────
    async handleReferralStats(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/stats");
      const uid = String(ctx.user.id);
      const stats = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN channel_verified = 1 THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN rewarded = 1 THEN 1 ELSE 0 END) AS rewarded
         FROM ${p}referrals
         WHERE inviter_id = :uid`,
        { ":uid": uid }
      );
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const activeCount = Number(stats?.active || 0);

      return ctx.json({
        status: "success",
        total: Number(stats?.total || 0),
        active: activeCount,
        rewarded: Number(stats?.rewarded || 0),
        tokens: bal.balance,
        level: computeReferralLevel(activeCount),
      });
    },

    async handleReferralTokens(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/tokens");
      const uid = String(ctx.user.id);
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const history = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, created_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC LIMIT 50`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        balance: bal.balance,
        history: history || [],
      });
    },

    // ── 7. Price Alerts & Alert Economy ──────────────────────────────────────
    async handleListAlerts(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/alerts");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT id, user_id, symbol, price, direction, status, created_at, triggered_at
         FROM ${p}price_alerts
         WHERE user_id = :uid
         ORDER BY created_at DESC, id DESC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        alerts: rows || [],
      });
    },

    async handleCreateAlert(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/alerts");
      const uid = String(ctx.user.id);
      const symbol = String(ctx.body?.symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      const price = Number(ctx.body?.price);
      const direction = String(ctx.body?.direction || "above").toLowerCase();

      if (!symbol || !Number.isFinite(price) || price <= 0 || !["above", "below"].includes(direction)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Invalid alert parameters" }, 400);
      }

      await ensureUserRecord(ctx.db, ctx.user);

      // Check alert quota & economy config
      const todayStr = new Date().toISOString().slice(0, 10);
      const cfg = await ctx.db.get(
        `SELECT free_per_day, cost_per_extra, premium_free_per_day, is_enabled
         FROM ${p}alert_config WHERE alert_type = 'price_target'`
      );
      if (cfg && Number(cfg.is_enabled) === 0) {
        return ctx.json({ status: "error", code: "ALERTS_DISABLED", message: "Price alerts are temporarily disabled" }, 503);
      }

      const quotaRow = await ctx.db.get(
        `SELECT used_count FROM ${p}alert_quota
         WHERE user_id = :uid AND alert_type = 'price_target' AND quota_date = :dt`,
        { ":uid": uid, ":dt": todayStr }
      );
      const usedToday = Number(quotaRow?.used_count || 0);
      const freeLimit = Number(cfg?.free_per_day ?? 3);
      const extraCost = Number(cfg?.cost_per_extra ?? 5);

      let chargedTx = null;
      if (usedToday >= freeLimit && extraCost > 0) {
        const clientRef = ctx.body?.ref_id || `alert_fee:${uid}:${todayStr}:${usedToday + 1}:${symbol}:${price}`;
        try {
          const debitRes = await debitTokens(
            ctx.db,
            {
              userId: uid,
              amount: extraCost,
              txType: "alert_fee",
              refId: clientRef,
              description: `Extra price alert fee for ${symbol} @ ${price}`,
              source: "alert_economy",
            },
            { prefix: p }
          );
          chargedTx = debitRes.transaction;
        } catch (err) {
          if (String(err?.message || "").includes("INSUFFICIENT_BALANCE")) {
            return ctx.json({ status: "error", code: "INSUFFICIENT_BALANCE", message: "Insufficient AB balance for extra alert" }, 402);
          }
          throw err;
        }
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      let insertedAlert = null;
      const alertId = String(ctx.body?.id || `alt_${Date.now()}_${Math.floor(Math.random() * 10000)}`);
      try {
        const ins = await ctx.db.run(
          `INSERT INTO ${p}price_alerts (id, user_id, symbol, price, direction, status)
           SELECT :id, :uid, :sym, :pr, :dir, 'active'
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":id": alertId, ":uid": uid, ":sym": symbol, ":pr": price, ":dir": direction, ":nowSec": nowSec }
        );
        if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
          throw new Error("PRICE_ALERT_CREATE_FENCED: Alert creation blocked by active maintenance or account deletion");
        }
        await ctx.db.run(
          `INSERT INTO ${p}alert_quota (user_id, alert_type, used_count, quota_date)
           SELECT :uid, 'price_target', 1, :dt
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
           ON CONFLICT(user_id, alert_type, quota_date) DO UPDATE SET
             used_count = ${p}alert_quota.used_count + 1,
             updated_at = unixepoch()
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": uid, ":dt": todayStr, ":nowSec": nowSec }
        );
        insertedAlert = await ctx.db.get(
          `SELECT id, user_id, symbol, price, direction, status, created_at FROM ${p}price_alerts WHERE id = :id`,
          { ":id": alertId }
        );
      } catch (err) {
        if (chargedTx?.id) {
          await refundTransaction(
            ctx.db,
            {
              originalTxId: chargedTx.id,
              userId: uid,
              reason: "Auto-refund on failed price_alerts insert",
            },
            { prefix: p }
          );
        }
        if (String(err?.message || "").includes("PRICE_ALERT_CREATE_FENCED")) {
          return ctx.json(
            {
              status: "error",
              code: "PRICE_ALERT_CREATE_FENCED",
              message: "Alert creation blocked by active maintenance or account deletion",
            },
            503
          );
        }
        throw err;
      }

      return ctx.json({
        status: "success",
        alert: insertedAlert,
        charged_tokens: chargedTx ? Math.abs(Number(chargedTx.amount)) : 0,
      });
    },

    async handleDeleteAlert(ctx, alertId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/alerts/:id");
      const uid = String(ctx.user.id);
      const cleanAlertId = String(alertId);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const res = await ctx.db.run(
        `DELETE FROM ${p}price_alerts
         WHERE id = :id
           AND user_id = :uid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":id": cleanAlertId, ":uid": uid, ":nowSec": nowSec }
      );
      if (!res?.rowsAffected) {
        return ctx.json({ status: "error", code: "ALERT_NOT_FOUND", message: "Alert not found" }, 404);
      }
      return ctx.json({ status: "success", deleted: true, id: cleanAlertId });
    },

    // ── 8. Support Tickets ───────────────────────────────────────────────────
    async handleCreateTicket(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/tickets");
      const uid = String(ctx.user.id);
      if (
        !ctx.body ||
        typeof ctx.body !== "object" ||
        Array.isArray(ctx.body) ||
        (typeof ctx.bodyRaw === "string" && ctx.bodyRaw.trim() === "")
      ) {
        return ctx.json(
          { status: "error", code: "INVALID_JSON_BODY", message: "Request body must be a JSON object" },
          400
        );
      }

      const rawTitle = ctx.body.title ?? ctx.body.subject;
      const rawBody = ctx.body.body ?? ctx.body.message;
      const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
      const bodyText = typeof rawBody === "string" ? rawBody.trim() : "";
      if (!title || !bodyText || title.length > 200 || bodyText.length > 4000) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Invalid ticket title or body" }, 400);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const userRow = await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const ticketId = `tkt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const tktIns = await ctx.db.run(
        `INSERT INTO ${p}tickets (id, user_id, user_name, title, body, status)
         SELECT :id, :uid, :uname, :title, :body, 'open'
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        {
          ":id": ticketId,
          ":uid": uid,
          ":uname": userRow?.username || userRow?.first_name || uid,
          ":title": title,
          ":body": bodyText,
          ":nowSec": nowSec,
        }
      );
      if (Number(tktIns?.rowsAffected ?? tktIns?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "TICKET_WRITE_FENCED", message: "Ticket creation blocked by active maintenance or account deletion" },
          503
        );
      }

      const ticket = await ctx.db.get(`SELECT * FROM ${p}tickets WHERE id = :id`, { ":id": ticketId });
      const hydrated = {
        ...(ticket || {
          id: ticketId,
          user_id: uid,
          user_name: userRow.username || userRow.first_name || uid,
          title,
          body: bodyText,
          status: "open",
        }),
        id: String(ticket?.id || ticketId),
        user_id: String(ticket?.user_id || uid),
        replies: [],
        messages: [],
      };
      return ctx.json({
        status: "success",
        ticket_id: hydrated.id,
        ticket: hydrated,
      });
    },

    async handleListUserTickets(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/tickets");
      const uid = String(ctx.user.id);
      const tickets = await ctx.db.all(
        `SELECT * FROM ${p}tickets WHERE user_id = :uid ORDER BY created_at DESC, id DESC`,
        { ":uid": uid }
      );
      const result = [];
      for (const t of tickets || []) {
        const replies = await ctx.db.all(
          `SELECT sender_type, message, created_at FROM ${p}ticket_replies WHERE ticket_id = :tid ORDER BY id ASC`,
          { ":tid": t.id }
        );
        result.push({ ...t, replies: replies || [] });
      }
      return ctx.json({ status: "success", tickets: result });
    },

    async handleGetTicketMessages(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/tickets/:id/messages");
      const uid = String(ctx.user.id);
      let decodedId = typeof ticketId === "string" || typeof ticketId === "number" ? String(ticketId) : "";
      try {
        decodedId = decodeURIComponent(decodedId);
      } catch {
        return ctx.json({ status: "error", code: "INVALID_TICKET_ID", message: "Invalid ticket ID" }, 400);
      }
      const cleanTicketId = decodedId.trim();
      if (!cleanTicketId || !/^[A-Za-z0-9_-]{1,64}$/.test(cleanTicketId)) {
        return ctx.json({ status: "error", code: "INVALID_TICKET_ID", message: "Invalid ticket ID" }, 400);
      }

      const ticket = await ctx.db.get(
        `SELECT * FROM ${p}tickets WHERE id = :id`,
        { ":id": cleanTicketId }
      );
      if (!ticket) {
        return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
      }

      const canViewAsAdmin = Boolean(
        ctx.hasPermission ? ctx.hasPermission("tickets.view") : ctx.isAdmin
      );
      if (String(ticket.user_id) !== uid && !canViewAsAdmin) {
        return ctx.json(
          { status: "error", code: "FORBIDDEN_TICKET_ACCESS", message: "Access denied to this ticket" },
          403
        );
      }

      const rawReplies = await ctx.db.all(
        `SELECT id, ticket_id, sender_type, sender_id, message, created_at
         FROM ${p}ticket_replies
         WHERE ticket_id = :tid
         ORDER BY created_at ASC, id ASC`,
        { ":tid": String(ticket.id) }
      );
      const messages = (rawReplies || []).map((r) => {
        const senderType = String(r.sender_type || "user").trim().toLowerCase() === "admin" ? "admin" : "user";
        const senderId = r.sender_id !== undefined && r.sender_id !== null ? String(r.sender_id) : null;
        const msgText = String(r.message ?? "");
        return {
          id: r.id,
          ticket_id: String(r.ticket_id),
          sender_type: senderType,
          sender_id: senderId,
          user_id: senderId,
          from: senderType,
          is_admin_reply: senderType === "admin",
          message: msgText,
          body: msgText,
          created_at: r.created_at,
          at: r.created_at,
        };
      });

      const hydratedTicket = {
        ...ticket,
        id: String(ticket.id),
        user_id: String(ticket.user_id),
        replies: messages,
        messages,
      };

      return ctx.json({
        status: "success",
        ticket_id: String(ticket.id),
        ticket: hydratedTicket,
        messages,
        replies: messages,
      });
    },

    async handleAddTicketMessage(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/tickets/:id/messages");
      return await this.handleReplyTicket(ctx, ticketId);
    },

    async handleReplyTicket(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/tickets/:id/reply");

      // F-2J-03: Mandatory strict validation of ctx.user.id across all message/reply paths
      const rawUid = ctx && ctx.user ? ctx.user.id : undefined;
      const uid = rawUid !== undefined && rawUid !== null ? String(rawUid).trim() : "";
      if (!uid || !/^\d{1,20}$/.test(uid) || Number(uid) <= 0) {
        return ctx.json(
          { status: "error", code: "UNAUTHORIZED", message: "Valid authenticated user ID is required" },
          401
        );
      }

      let decodedId = typeof ticketId === "string" || typeof ticketId === "number" ? String(ticketId) : "";
      try {
        decodedId = decodeURIComponent(decodedId);
      } catch {
        return ctx.json({ status: "error", code: "INVALID_TICKET_ID", message: "Invalid ticket ID" }, 400);
      }
      const cleanTicketId = decodedId.trim();
      if (!cleanTicketId || !/^[A-Za-z0-9_-]{1,64}$/.test(cleanTicketId)) {
        return ctx.json({ status: "error", code: "INVALID_TICKET_ID", message: "Invalid ticket ID" }, 400);
      }

      if (
        !ctx.body ||
        typeof ctx.body !== "object" ||
        Array.isArray(ctx.body) ||
        (typeof ctx.bodyRaw === "string" && ctx.bodyRaw.trim() === "")
      ) {
        return ctx.json(
          { status: "error", code: "INVALID_JSON_BODY", message: "Request body must be a JSON object" },
          400
        );
      }

      const rawMessage = ctx.body.message ?? ctx.body.body ?? ctx.body.text;
      const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
      if (!message) {
        return ctx.json({ status: "error", code: "EMPTY_REPLY", message: "Reply message is required" }, 400);
      }
      if (message.length > 4000) {
        return ctx.json(
          { status: "error", code: "VALIDATION_ERROR", message: "Reply message exceeds maximum length" },
          400
        );
      }

      const rawIdemKey =
        ctx.body.client_message_id ??
        ctx.body.idempotency_key ??
        (ctx.headers && typeof ctx.headers.get === "function"
          ? ctx.headers.get("x-idempotency-key")
          : undefined);
      let idempotencyKey = null;
      if (rawIdemKey !== undefined && rawIdemKey !== null && String(rawIdemKey).trim() !== "") {
        if (typeof rawIdemKey !== "string" && typeof rawIdemKey !== "number") {
          return ctx.json(
            { status: "error", code: "INVALID_IDEMPOTENCY_KEY", message: "Invalid idempotency key format" },
            400
          );
        }
        const trimmedKey = String(rawIdemKey).trim();
        if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(trimmedKey)) {
          return ctx.json(
            { status: "error", code: "INVALID_IDEMPOTENCY_KEY", message: "Invalid idempotency key format" },
            400
          );
        }
        idempotencyKey = trimmedKey;
      }

      const isAdmin = Boolean(
        ctx.hasPermission ? ctx.hasPermission("tickets.reply") : ctx.isAdmin
      );
      const priorTicket = await ctx.db.get(
        `SELECT * FROM ${p}tickets WHERE id = :id`,
        { ":id": cleanTicketId }
      );
      if (!priorTicket) {
        return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
      }

      if (!isAdmin && String(priorTicket.user_id) !== uid) {
        return ctx.json(
          { status: "error", code: "FORBIDDEN_TICKET_ACCESS", message: "Access denied to this ticket" },
          403
        );
      }

      const targetTicketId = String(priorTicket.id);
      const senderType = isAdmin ? "admin" : "user";
      const nextStatus = isAdmin ? "answered" : "open";

      let replyId = 0;
      let recoveredExistingReply = null;
      let idempotentReplayed = false;

      // F-2J-04: On keyed requests, check for an already-persisted reply for this authenticated sender
      // BEFORE enforcing the `closed` check, so a previously committed reply can be recovered even
      // after the ticket is closed, and reusing the key with different text yields 409 IDEMPOTENCY_KEY_CONFLICT.
      if (idempotencyKey !== null) {
        const preExistingReply = await ctx.db.get(
          `SELECT id, ticket_id, sender_type, sender_id, message, created_at, idempotency_key
           FROM ${p}ticket_replies
           WHERE ticket_id = :tid
             AND sender_type = :stype
             AND COALESCE(sender_id, '') = COALESCE(:sid, '')
             AND idempotency_key = :ikey`,
          {
            ":tid": targetTicketId,
            ":stype": senderType,
            ":sid": uid,
            ":ikey": idempotencyKey,
          }
        );
        if (preExistingReply) {
          if (String(preExistingReply.message ?? "") !== message) {
            return ctx.json(
              {
                status: "error",
                code: "IDEMPOTENCY_KEY_CONFLICT",
                message: "Idempotency key already used with a different message payload",
              },
              409
            );
          }
          replyId = Number(preExistingReply.id);
          recoveredExistingReply = preExistingReply;
          idempotentReplayed = true;
        }
      }

      if (!idempotentReplayed) {
        if (!isAdmin && String(priorTicket.status || "").trim().toLowerCase() === "closed") {
          return ctx.json(
            { status: "error", code: "TICKET_CLOSED", message: "Cannot reply to a closed ticket" },
            409
          );
        }

        const replyNowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
        const ticketOwnerId = String(priorTicket.user_id);
        // Stage 1 & 2 + F-2J-03 + R33: Single-statement guarded INSERT with COALESCE(sender_id, '') Unique Index conflict target and user/ETL/claim fence.
        const ins = await ctx.db.run(
          `INSERT INTO ${p}ticket_replies (ticket_id, sender_type, sender_id, message, idempotency_key)
           SELECT :tid, :stype, :sid, :msg, :ikey
           WHERE EXISTS (
             SELECT 1 FROM ${p}tickets
             WHERE id = :tid
               AND (:isAdmin = 1 OR user_id = :uid)
               AND (:isAdmin = 1 OR LOWER(COALESCE(status, 'open')) != 'closed')
           )
           AND ${buildActiveUserAndTombstoneFenceSql(":ownerUid", ":nowSec")}
           ON CONFLICT (ticket_id, sender_type, COALESCE(sender_id, ''), idempotency_key)
           WHERE idempotency_key IS NOT NULL
           DO NOTHING`,
          {
            ":tid": targetTicketId,
            ":stype": senderType,
            ":sid": uid,
            ":msg": message,
            ":ikey": idempotencyKey,
            ":isAdmin": isAdmin ? 1 : 0,
            ":uid": uid,
            ":ownerUid": ticketOwnerId,
            ":nowSec": replyNowSec,
          }
        );

        const rowsInserted = Number(ins?.rowsAffected ?? ins?.changes ?? 0);

        if (rowsInserted === 0) {
          const currentTicket = await ctx.db.get(
            `SELECT id, user_id, status FROM ${p}tickets WHERE id = :id`,
            { ":id": targetTicketId }
          );
          if (!currentTicket) {
            return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
          }
          if (!isAdmin && String(currentTicket.user_id) !== uid) {
            return ctx.json(
              { status: "error", code: "FORBIDDEN_TICKET_ACCESS", message: "Access denied to this ticket" },
              403
            );
          }

          if (idempotencyKey !== null) {
            const existingReply = await ctx.db.get(
              `SELECT id, ticket_id, sender_type, sender_id, message, created_at, idempotency_key
               FROM ${p}ticket_replies
               WHERE ticket_id = :tid
                 AND sender_type = :stype
                 AND COALESCE(sender_id, '') = COALESCE(:sid, '')
                 AND idempotency_key = :ikey`,
              {
                ":tid": targetTicketId,
                ":stype": senderType,
                ":sid": uid,
                ":ikey": idempotencyKey,
              }
            );
            if (existingReply) {
              if (String(existingReply.message ?? "") !== message) {
                return ctx.json(
                  {
                    status: "error",
                    code: "IDEMPOTENCY_KEY_CONFLICT",
                    message: "Idempotency key already used with a different message payload",
                  },
                  409
                );
              }
              replyId = Number(existingReply.id);
              recoveredExistingReply = existingReply;
              idempotentReplayed = true;
            }
          }

          if (!recoveredExistingReply) {
            if (!isAdmin && String(currentTicket.status || "").trim().toLowerCase() === "closed") {
              return ctx.json(
                { status: "error", code: "TICKET_CLOSED", message: "Cannot reply to a closed ticket" },
                409
              );
            }
            return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
          }
        } else {
          const rawRowId =
            ins?.lastInsertRowid ??
            (Array.isArray(ins?.rows) && ins.rows.length > 0 ? ins.rows[0]?.id : 0);
          replyId = Number(rawRowId || 0);

          if (!(replyId > 0)) {
            const lookedUp = idempotencyKey !== null
              ? await ctx.db.get(
                  `SELECT id, ticket_id, sender_type, sender_id, message, created_at, idempotency_key
                   FROM ${p}ticket_replies
                   WHERE ticket_id = :tid
                     AND sender_type = :stype
                     AND COALESCE(sender_id, '') = COALESCE(:sid, '')
                     AND idempotency_key = :ikey`,
                  {
                    ":tid": targetTicketId,
                    ":stype": senderType,
                    ":sid": uid,
                    ":ikey": idempotencyKey,
                  }
                )
              : await ctx.db.get(
                  `SELECT id, ticket_id, sender_type, sender_id, message, created_at, idempotency_key
                   FROM ${p}ticket_replies
                   WHERE ticket_id = :tid
                     AND sender_type = :stype
                     AND COALESCE(sender_id, '') = COALESCE(:sid, '')
                   ORDER BY id DESC
                   LIMIT 1`,
                  {
                    ":tid": targetTicketId,
                    ":stype": senderType,
                    ":sid": uid,
                  }
                );
            if (lookedUp && Number(lookedUp.id) > 0) {
              replyId = Number(lookedUp.id);
              recoveredExistingReply = lookedUp;
            }
          }
        }
      }

      // F-2J-01 & F-2J-05:
      // - For any request with `idempotencyKey !== null` (or `idempotentReplayed === true`), NEVER run
      //   a compensating DELETE on `UPDATE` error or when `rowsUpdated === 0`.
      // - During Forward-Recovery (`idempotentReplayed === true`), NEVER overwrite a ticket whose status is `'closed'`.
      let updRes;
      const updNowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      try {
        updRes = await ctx.db.run(
          `UPDATE ${p}tickets
           SET status = :status, updated_at = unixepoch()
           WHERE id = :tid
             AND (:isAdmin = 1 OR user_id = :uid)
             AND (:isReplay = 0 OR LOWER(COALESCE(status, 'open')) != 'closed')
             AND (:isAdmin = 1 OR LOWER(COALESCE(status, 'open')) != 'closed')
             AND ${buildActiveUserAndTombstoneFenceSql(":ownerUid", ":nowSec")}`,
          {
            ":status": nextStatus,
            ":tid": targetTicketId,
            ":isAdmin": isAdmin ? 1 : 0,
            ":isReplay": idempotentReplayed ? 1 : 0,
            ":uid": uid,
            ":ownerUid": String(priorTicket.user_id),
            ":nowSec": updNowSec,
          }
        );
      } catch (updErr) {
        if (idempotencyKey === null && !idempotentReplayed && replyId > 0) {
          try {
            await ctx.db.run(
              `DELETE FROM ${p}ticket_replies WHERE id = :rid AND ticket_id = :tid`,
              { ":rid": replyId, ":tid": targetTicketId }
            );
          } catch (delErr) {
            updErr.cleanupError = delErr;
            updErr.doubleFault = true;
          }
        }
        throw updErr;
      }

      const rowsUpdated = Number(updRes?.rowsAffected ?? updRes?.changes ?? 0);
      let preservedTicketStatus = null;
      if (rowsUpdated === 0) {
        if (idempotencyKey === null && !idempotentReplayed) {
          if (replyId > 0) {
            try {
              await ctx.db.run(
                `DELETE FROM ${p}ticket_replies WHERE id = :rid AND ticket_id = :tid`,
                { ":rid": replyId, ":tid": targetTicketId }
              );
            } catch (delErr) {
              const cleanupErr = new Error(
                `COMPENSATING_DELETE_FAILED_AFTER_GUARD_REJECT: ${delErr?.message || delErr}`
              );
              cleanupErr.cause = delErr;
              throw cleanupErr;
            }
          }
          const afterTicket = await ctx.db.get(
            `SELECT id, user_id, status FROM ${p}tickets WHERE id = :id`,
            { ":id": targetTicketId }
          );
          if (!afterTicket) {
            return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
          }
          if (!isAdmin && String(afterTicket.user_id) !== uid) {
            return ctx.json(
              { status: "error", code: "FORBIDDEN_TICKET_ACCESS", message: "Access denied to this ticket" },
              403
            );
          }
          if (!isAdmin && String(afterTicket.status || "").trim().toLowerCase() === "closed") {
            return ctx.json(
              { status: "error", code: "TICKET_CLOSED", message: "Cannot reply to a closed ticket" },
              409
            );
          }
          return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
        }

        // Keyed or replayed reply: NEVER delete the persisted reply row (F-2J-01) and preserve closed status (F-2J-05)
        const afterTicket = await ctx.db.get(
          `SELECT id, user_id, status FROM ${p}tickets WHERE id = :id`,
          { ":id": targetTicketId }
        );
        if (!afterTicket) {
          return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
        }
        if (!isAdmin && String(afterTicket.user_id) !== uid) {
          return ctx.json(
            { status: "error", code: "FORBIDDEN_TICKET_ACCESS", message: "Access denied to this ticket" },
            403
          );
        }
        preservedTicketStatus = String(afterTicket.status || priorTicket.status || nextStatus);
      }

      // Admin notification Forward-Recovery:
      // - Never delete a valid persisted admin reply or roll back ticket status on notification error.
      // - Keep deterministic notification_id (`ticket_reply:<ticket_id>:<reply_id>`) constant across retries.
      // - Verify notification_queue directly when enqueueNotification throws an ambiguous error.
      if (isAdmin) {
        if (!(replyId > 0)) {
          throw new Error("MISSING_PERSISTED_REPLY_ID_FOR_NOTIFICATION");
        }
        const notifDedupKey = `ticket_reply:${targetTicketId}:${replyId}`;
        const targetOwnerId = String(priorTicket.user_id);
        let notifOk = false;
        let notifError = null;

        try {
          const notifRes = await enqueueNotification(
            ctx.db,
            {
              userId: targetOwnerId,
              type: "ticket_reply",
              message,
              dedupKey: notifDedupKey,
              channel: "telegram",
              priority: "high",
              payload: {
                type: "ticket_reply",
                ticket_id: targetTicketId,
                message,
              },
            },
            { prefix: p }
          );
          if (notifRes && notifRes.ok && notifRes.item) {
            notifOk = true;
          } else {
            notifError = new Error(notifRes?.error || "NOTIFICATION_ENQUEUE_FAILED");
          }
        } catch (err) {
          notifError = err;
        }

        if (!notifOk) {
          let verifiedQueueRow = null;
          try {
            verifiedQueueRow = await ctx.db.get(
              `SELECT id, notification_id, user_id, status
               FROM ${p}notification_queue
               WHERE notification_id = :nid AND user_id = :uid`,
              { ":nid": notifDedupKey, ":uid": targetOwnerId }
            );
          } catch (verifyErr) {
            if (notifError) {
              notifError.verificationError = verifyErr;
            } else {
              notifError = verifyErr;
            }
          }

          if (!verifiedQueueRow) {
            throw notifError || new Error("NOTIFICATION_ENQUEUE_FAILED");
          }
        }
      }

      // Post-commit display read with full in-memory fallback (never return a misleading 500 after commit)
      const nowSec = Math.floor(Date.now() / 1000);
      const fallbackReplyObj = {
        id: replyId > 0 ? replyId : null,
        ticket_id: targetTicketId,
        sender_type: senderType,
        sender_id: uid,
        user_id: uid,
        from: senderType,
        is_admin_reply: isAdmin,
        message,
        body: message,
        created_at: recoveredExistingReply?.created_at ?? nowSec,
        at: recoveredExistingReply?.created_at ?? nowSec,
      };

      let updatedTicket = null;
      try {
        updatedTicket = await ctx.db.get(
          `SELECT * FROM ${p}tickets WHERE id = :id`,
          { ":id": targetTicketId }
        );
      } catch {
        updatedTicket = null;
      }

      let replies = null;
      try {
        const rawReplies = await ctx.db.all(
          `SELECT id, ticket_id, sender_type, sender_id, message, created_at
           FROM ${p}ticket_replies
           WHERE ticket_id = :tid
           ORDER BY created_at ASC, id ASC`,
          { ":tid": targetTicketId }
        );
        if (Array.isArray(rawReplies) && rawReplies.length > 0) {
          replies = rawReplies.map((r) => {
            const sType = String(r.sender_type || "user").trim().toLowerCase() === "admin" ? "admin" : "user";
            const sId = r.sender_id !== undefined && r.sender_id !== null ? String(r.sender_id) : null;
            const msgText = String(r.message ?? "");
            return {
              id: r.id,
              ticket_id: String(r.ticket_id),
              sender_type: sType,
              sender_id: sId,
              user_id: sId,
              from: sType,
              is_admin_reply: sType === "admin",
              message: msgText,
              body: msgText,
              created_at: r.created_at,
              at: r.created_at,
            };
          });
        }
      } catch {
        replies = null;
      }

      if (!Array.isArray(replies) || replies.length === 0) {
        replies = [fallbackReplyObj];
      }

      const createdReply =
        replies.find((r) => replyId > 0 && Number(r.id) === replyId) ||
        replies[replies.length - 1] ||
        fallbackReplyObj;

      const finalStatus = String(
        preservedTicketStatus ||
          updatedTicket?.status ||
          nextStatus
      );

      return ctx.json({
        status: "success",
        ticket_id: targetTicketId,
        status_updated: finalStatus,
        idempotent_replay: idempotentReplayed,
        reply: createdReply,
        message: createdReply,
        ticket: {
          ...(updatedTicket || priorTicket),
          id: targetTicketId,
          user_id: String(priorTicket.user_id),
          status: finalStatus,
          replies,
          messages: replies,
        },
        replies,
        messages: replies,
      });
    },

    async handleAdminReplyTicket(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/tickets/:id/reply");
      return await this.handleReplyTicket(ctx, ticketId);
    },

    async handleDeleteTicket(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/tickets/:id");
      const uid = String(ctx.user.id);
      const cleanId = String(ticketId || "").trim();
      const ticket = await ctx.db.get(
        `SELECT id, user_id FROM ${p}tickets WHERE id = :id OR CAST(id AS TEXT) = :id`,
        { ":id": cleanId }
      );
      const canDeleteAsAdmin = Boolean(
        ctx.hasPermission ? ctx.hasPermission("tickets.close") : ctx.isAdmin
      );
      if (!ticket || (String(ticket.user_id) !== uid && !canDeleteAsAdmin)) {
        return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
      }
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const fenceCheck = await ctx.db.get(
        `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": String(ticket.user_id), ":nowSec": nowSec }
      );
      if (!fenceCheck) {
        return ctx.json(
          { status: "error", code: "TICKET_DELETE_FENCED", message: "Ticket deletion blocked by active maintenance or account deletion" },
          503
        );
      }
      await cascadeDeleteTicket(ctx.db, ticket.id, { prefix: p });
      return ctx.json({ status: "success", deleted: true, id: ticket.id });
    },

    // ── 9. Analyses ──────────────────────────────────────────────────────────
    async handleListAnalyses(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/analyses");
      const rows = await ctx.db.all(
        `SELECT * FROM ${p}analyses ORDER BY created_at DESC, id DESC LIMIT 50`
      );
      const latestVersion = rows && rows.length > 0 ? `${rows[0].id}:${rows[0].updated_at || rows[0].created_at}` : "0";
      if (ctx.query.get("version") && ctx.query.get("version") === latestVersion) {
        return ctx.json({ status: "success", unchanged: true, version: latestVersion, analyses: [] });
      }
      return ctx.json({
        status: "success",
        version: latestVersion,
        analyses: rows || [],
      });
    },

    async handleCreateAnalysis(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/analyses");
      const body = ctx.body || {};
      const coin = String(body.coin || "").trim().toUpperCase();
      const text = String(body.text || "").trim();
      if (!coin || !text) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "coin and text are required" }, 400);
      }
      const id = body.id ? String(body.id) : `an_${Date.now()}`;
      const authorId = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      await ctx.db.run(
        `INSERT INTO ${p}analyses (id, coin, timeframe, image, text, title, category, author, author_id)
         VALUES (:id, :coin, :tf, :img, :txt, :title, :cat, :author, :aid)`,
        {
          ":id": id,
          ":coin": coin,
          ":tf": body.timeframe || "4H",
          ":img": body.image || null,
          ":txt": text,
          ":title": body.title || `${coin} Analysis`,
          ":cat": body.category || "crypto",
          ":author": body.author || ctx.user.username || "Admin",
          ":aid": authorId,
        }
      );
      const created = await ctx.db.get(`SELECT * FROM ${p}analyses WHERE id = :id`, { ":id": id });
      return ctx.json({ status: "success", analysis: created, version: `${created.id}:${created.created_at}` });
    },

    async handleGetAnalysisDetail(ctx, analysisId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/analyses/:id");
      const cleanId = String(analysisId || "").trim();
      if (!cleanId) {
        return ctx.json({ status: "error", code: "MISSING_ANALYSIS_ID", message: "Analysis ID is required" }, 400);
      }
      const row = await ctx.db.get(
        `SELECT * FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );
      if (!row) {
        return ctx.json({ status: "error", code: "ANALYSIS_NOT_FOUND", message: "Analysis not found" }, 404);
      }
      await ctx.db.run(
        `UPDATE ${p}analyses SET views_count = COALESCE(views_count, 0) + 1 WHERE id = :id`,
        { ":id": cleanId }
      );
      if (ctx.user?.id) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const weekStartStr = getTehranWeekStart(getTehranDateString(nowMs));
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "read_analysis",
          targetId: String(row.id),
          periodKey: `weekly:${weekStartStr}`,
          nowSec,
        });
      }
      const updated = await ctx.db.get(`SELECT * FROM ${p}analyses WHERE id = :id`, { ":id": cleanId });
      return ctx.json({ status: "success", analysis: updated || row });
    },

    async handleRecordAnalysisView(ctx, analysisId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/analyses/:id/view");
      const cleanId = String(analysisId || "").trim();
      if (!cleanId) {
        return ctx.json({ status: "error", code: "MISSING_ANALYSIS_ID", message: "Analysis ID is required" }, 400);
      }
      const row = await ctx.db.get(
        `SELECT id, views_count FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );
      if (!row) {
        return ctx.json({ status: "error", code: "ANALYSIS_NOT_FOUND", message: "Analysis not found" }, 404);
      }
      await ctx.db.run(
        `UPDATE ${p}analyses SET views_count = COALESCE(views_count, 0) + 1 WHERE id = :id`,
        { ":id": cleanId }
      );
      if (ctx.user?.id) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const weekStartStr = getTehranWeekStart(getTehranDateString(nowMs));
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "read_analysis",
          targetId: String(row.id),
          periodKey: `weekly:${weekStartStr}`,
          nowSec,
        });
      }
      return ctx.json({
        status: "success",
        id: String(row.id),
        views: Number(row.views_count || 0) + 1,
        views_count: Number(row.views_count || 0) + 1,
      });
    },

    // ── 10. Promo Campaigns & Admin Campaigns ────────────────────────────────
    async handleListActiveCampaigns(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/campaigns");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT c.*,
           (SELECT COUNT(*) FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id) AS registration_count,
           EXISTS(SELECT 1 FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id AND r.telegram_id = :uid) AS is_registered
         FROM ${p}promo_campaigns c
         WHERE c.status IN ('PUBLISHED', 'STOPPED')
         ORDER BY c.starts_at DESC, c.created_at DESC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        items: (rows || []).map((r) => ({
          ...r,
          registration_count: Number(r.registration_count || 0),
          is_registered: Number(r.is_registered || 0) === 1,
        })),
      });
    },

    async handleRegisterCampaign(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/campaigns/:id/register");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      const camp = await ctx.db.get(
        `SELECT * FROM ${p}promo_campaigns WHERE id = :cid`,
        { ":cid": String(campaignId) }
      );
      if (!camp || camp.status === "DELETED" || camp.status === "DRAFT") {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      if (camp.status === "STOPPED") {
        return ctx.json({ status: "error", code: "CAMPAIGN_STOPPED", message: "Campaign registration is closed" }, 409);
      }

      const existing = await ctx.db.get(
        `SELECT id, registered_at FROM ${p}promo_campaign_registrations
         WHERE campaign_id = :cid AND telegram_id = :uid`,
        { ":cid": camp.id, ":uid": uid }
      );
      if (existing) {
        return ctx.json({
          status: "success",
          already_registered: true,
          registration_id: existing.id,
          registered_at: existing.registered_at,
        });
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const ins = await ctx.db.run(
        `INSERT INTO ${p}promo_campaign_registrations (campaign_id, telegram_id)
         SELECT :cid, :uid
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
         ON CONFLICT(campaign_id, telegram_id) DO NOTHING`,
        { ":cid": camp.id, ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
        const afterReg = await ctx.db.get(
          `SELECT id, registered_at FROM ${p}promo_campaign_registrations
           WHERE campaign_id = :cid AND telegram_id = :uid`,
          { ":cid": camp.id, ":uid": uid }
        );
        if (afterReg) {
          return ctx.json({
            status: "success",
            already_registered: true,
            registration_id: afterReg.id,
            registered_at: afterReg.registered_at,
          });
        }
        return ctx.json(
          { status: "error", code: "CAMPAIGN_REGISTER_FENCED", message: "Campaign registration blocked by active maintenance or account deletion" },
          503
        );
      }

      return ctx.json({
        status: "success",
        already_registered: false,
        registration_id: ins.lastInsertRowid,
      });
    },

    async handleAdminCreateCampaign(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/campaigns");
      const body = ctx.body || {};
      const titleFa = String(body.title_fa || "").trim();
      const titleEn = String(body.title_en || "").trim();
      if (!titleFa || !titleEn) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "title_fa and title_en are required" }, 400);
      }
      const id = body.id ? String(body.id) : `camp_${Date.now()}`;
      const status = body.status === "PUBLISHED" ? "PUBLISHED" : "DRAFT";
      const startsAt = Number(body.starts_at) || Math.floor(Date.now() / 1000);
      const endsAt = body.ends_at ? Number(body.ends_at) : null;

      await ctx.db.run(
        `INSERT INTO ${p}promo_campaigns (id, title_fa, title_en, summary_fa, summary_en, body_fa, body_en, image_url, starts_at, ends_at, status)
         VALUES (:id, :tfa, :ten, :sfa, :sen, :bfa, :ben, :img, :st, :et, :status)`,
        {
          ":id": id,
          ":tfa": titleFa,
          ":ten": titleEn,
          ":sfa": body.summary_fa || "",
          ":sen": body.summary_en || "",
          ":bfa": body.body_fa || "",
          ":ben": body.body_en || "",
          ":img": body.image_url || null,
          ":st": startsAt,
          ":et": endsAt,
          ":status": status,
        }
      );

      const created = await ctx.db.get(`SELECT * FROM ${p}promo_campaigns WHERE id = :id`, { ":id": id });
      return ctx.json({
        status: "success",
        campaign: { ...created, registration_count: 0 },
      });
    },

    async handleAdminExportCampaignRegistrationsCsv(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/campaigns/:id/registrations/export");
      const camp = await ctx.db.get(`SELECT id FROM ${p}promo_campaigns WHERE id = :cid`, { ":cid": String(campaignId) });
      if (!camp) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }

      const rows = await ctx.db.all(
        `SELECT r.id, r.telegram_id, u.username, u.first_name, u.last_name, r.registered_at
         FROM ${p}promo_campaign_registrations r
         LEFT JOIN ${p}users u ON u.telegram_id = r.telegram_id
         WHERE r.campaign_id = :cid
         ORDER BY r.registered_at DESC, r.id DESC
         LIMIT 1000`,
        { ":cid": camp.id }
      );

      const lines = ["\uFEFFRegistration ID,Telegram ID,Username,First Name,Last Name,Registered At"];
      for (const r of rows || []) {
        lines.push(
          [
            escapeCsvCell(r.id),
            escapeCsvCell(r.telegram_id),
            escapeCsvCell(r.username || ""),
            escapeCsvCell(r.first_name || ""),
            escapeCsvCell(r.last_name || ""),
            escapeCsvCell(r.registered_at),
          ].join(",")
        );
      }

      return ctx.csv ? ctx.csv(lines.join("\r\n"), `campaign-${camp.id}-registrations.csv`) : new Response(lines.join("\r\n"), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="campaign-${camp.id}-registrations.csv"`,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },

    // ── 11. Cosmetics, Wheel & Rewards ───────────────────────────────────────
    async handleListCosmetics(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/cosmetics");
      const uid = String(ctx.user.id);
      const items = await ctx.db.all(
        `SELECT c.*,
           o.is_active AS owned_active,
           CASE WHEN o.id IS NOT NULL THEN 1 ELSE 0 END AS owned
         FROM ${p}profile_cosmetics c
         LEFT JOIN ${p}user_cosmetic_ownership o
           ON o.cosmetic_id = c.id AND o.user_id = :uid
         WHERE c.active = 1
         ORDER BY c.token_cost ASC`,
        { ":uid": uid }
      );
      return ctx.json({ status: "success", cosmetics: items || [] });
    },

    async handlePurchaseCosmetic(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/cosmetics/purchase");
      const uid = String(ctx.user.id);
      const cosmeticId = String(ctx.body?.cosmetic_id || "").trim();
      if (!cosmeticId) {
        return ctx.json({ status: "error", code: "MISSING_COSMETIC_ID", message: "cosmetic_id is required" }, 400);
      }

      await ensureUserRecord(ctx.db, ctx.user);
      const item = await ctx.db.get(
        `SELECT * FROM ${p}profile_cosmetics WHERE id = :cid AND active = 1`,
        { ":cid": cosmeticId }
      );
      if (!item) {
        return ctx.json({ status: "error", code: "COSMETIC_NOT_FOUND", message: "Cosmetic item not found" }, 404);
      }

      const existing = await ctx.db.get(
        `SELECT * FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
        { ":uid": uid, ":cid": cosmeticId }
      );
      if (existing) {
        const bal = await getBalance(ctx.db, uid, { prefix: p });
        return ctx.json({
          status: "success",
          already_owned: true,
          cosmetic_id: cosmeticId,
          balance: bal.balance,
        });
      }

      const cost = Number(item.token_cost || 0);
      const refId = `cosmetic_buy:${uid}:${cosmeticId}`;
      const debitRes = await debitTokens(
        ctx.db,
        {
          userId: uid,
          amount: cost,
          txType: "cosmetic_purchase",
          refId,
          description: `Purchased cosmetic ${item.title}`,
          source: "cosmetics_store",
        },
        { prefix: p }
      );

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const ownershipId = `uco_${uid}_${cosmeticId}`;
      try {
        const ownIns = await ctx.db.run(
          `INSERT INTO ${p}user_cosmetic_ownership (id, user_id, cosmetic_id, tokens_spent, is_active)
           SELECT :oid, :uid, :cid, :cost, 1
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":oid": ownershipId, ":uid": uid, ":cid": cosmeticId, ":cost": cost, ":nowSec": nowSec }
        );
        if (Number(ownIns?.rowsAffected ?? ownIns?.changes ?? 0) === 0) {
          throw new Error("COSMETIC_OWNERSHIP_FENCED: Ownership grant blocked by active maintenance or account deletion");
        }
      } catch (err) {
        await refundTransaction(
          ctx.db,
          {
            originalTxId: debitRes.transaction.id,
            userId: uid,
            reason: "Auto-refund on cosmetic ownership failure",
          },
          { prefix: p }
        );
        throw err;
      }

      return ctx.json({
        status: "success",
        already_owned: false,
        cosmetic_id: cosmeticId,
        tokens_spent: cost,
        balance: debitRes.balance,
      });
    },

    // ── 12. Notifications (Read-After-Write Consistent on SQLite) ────────────
    async handleListNotifications(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT id, user_id, type, title, message, metadata, read_status, priority, category, created_at
         FROM ${p}notifications
         WHERE user_id = :uid AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
        { ":uid": uid }
      );
      const unreadRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}notifications
         WHERE user_id = :uid AND read_status = 0 AND deleted_at IS NULL`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        notifications: rows || [],
        unread_count: Number(unreadRow?.cnt || 0),
      });
    },

    async handleMarkNotificationRead(ctx, notifId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notifications/:id/read");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ctx.db.run(
        `UPDATE ${p}notifications
         SET read_status = 1, read_at = :nowSec
         WHERE (id = :idStr OR CAST(id AS TEXT) = :idStr)
           AND user_id = :uid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": String(notifId), ":uid": uid, ":nowSec": nowSec }
      );
      return ctx.json({ status: "success", id: /^\d+$/.test(String(notifId)) ? Number(notifId) : String(notifId), read: true });
    },

    async handleDeleteNotification(ctx, notifId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/notifications/:id");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ctx.db.run(
        `DELETE FROM ${p}notifications
         WHERE (id = :idStr OR CAST(id AS TEXT) = :idStr)
           AND user_id = :uid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": String(notifId), ":uid": uid, ":nowSec": nowSec }
      );
      return ctx.json({ status: "success", id: /^\d+$/.test(String(notifId)) ? Number(notifId) : String(notifId), deleted: true });
    },

    // ── 13. VIP Membership ───────────────────────────────────────────────────
    async handleGetMembershipStatus(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/status");
      const uid = String(ctx.user.id);
      const requirement = await ctx.db.get(
        `SELECT * FROM ${p}membership_requirements WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const rules = await ctx.db.get(
        `SELECT * FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const acceptance = await ctx.db.get(
        `SELECT * FROM ${p}membership_rule_acceptances WHERE telegram_id = :uid ORDER BY accepted_at DESC LIMIT 1`,
        { ":uid": uid }
      );
      const memberRow = await ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        requirement: requirement || null,
        rules: rules || null,
        rules_accepted: Boolean(acceptance && rules && Number(acceptance.rules_version) === Number(rules.version)),
        membership: memberRow || { membership_level: "FREE", membership_status: "NONE" },
      });
    },

    async handleAcceptMembershipRules(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/accept-rules");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const rules = await ctx.db.get(
        `SELECT version FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const version = Number(rules?.version || 1);
      const id = `mra_${uid}_v${version}`;
      const ins = await ctx.db.run(
        `INSERT OR IGNORE INTO ${p}membership_rule_acceptances (id, telegram_id, rules_version, accepted_at)
         SELECT :id, :uid, :ver, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":id": id, ":uid": uid, ":ver": version, ":nowSec": nowSec }
      );
      if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
        const existingAcceptance = await ctx.db.get(
          `SELECT id FROM ${p}membership_rule_acceptances WHERE id = :id AND telegram_id = :uid`,
          { ":id": id, ":uid": uid }
        );
        if (!existingAcceptance) {
          return ctx.json(
            {
              status: "error",
              code: "MEMBERSHIP_RULES_FENCED",
              message: "Membership rules acceptance blocked by active maintenance or account deletion",
            },
            503
          );
        }
      }
      return ctx.json({ status: "success", accepted: true, rules_version: version });
    },

    // ── 14. Cloudflare Hybrid Endpoints (News, AI Assistant, Charts, Calendar) ─
    async handleFarsiNews(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/farsi-news");
      const result = await cloudflareBridge.getFarsiNews({
        limit: Number(ctx.query.get("limit") || 20),
      });
      return ctx.json(result);
    },

    async handleGetNewsArticleDetail(ctx, articleIdOrUrl) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/farsi-news/:id");
      const cleanTarget = String(articleIdOrUrl || ctx.query?.get("id") || ctx.query?.get("url") || "").trim();
      if (!cleanTarget) {
        return ctx.json({ status: "error", code: "MISSING_NEWS_ID", message: "News article ID or URL is required" }, 400);
      }
      const row = await ctx.db.get(
        `SELECT * FROM ${p}news_articles WHERE CAST(id AS TEXT) = :tid OR url = :tid LIMIT 1`,
        { ":tid": cleanTarget }
      );
      if (!row) {
        return ctx.json({ status: "error", code: "NEWS_NOT_FOUND", message: "News article not found" }, 404);
      }
      if (ctx.user?.id) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const periodKey = `weekly:${getTehranWeekStart(getTehranDateString(nowMs))}`;
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "read_news",
          targetId: String(row.id),
          periodKey,
          nowSec,
        });
        if (row.url) {
          await privilegedGateway.recordMissionActionEvidence({
            userId: String(ctx.user.id),
            missionId: "read_news",
            targetId: String(row.url),
            periodKey,
            nowSec,
          });
        }
      }
      return ctx.json({ status: "success", article: row });
    },

    async handleRecordNewsArticleView(ctx, articleIdOrUrl) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/farsi-news/:id/view");
      const cleanTarget = String(articleIdOrUrl || ctx.body?.id || ctx.body?.url || "").trim();
      if (!cleanTarget) {
        return ctx.json({ status: "error", code: "MISSING_NEWS_ID", message: "News article ID or URL is required" }, 400);
      }
      const row = await ctx.db.get(
        `SELECT id, url, title FROM ${p}news_articles WHERE CAST(id AS TEXT) = :tid OR url = :tid LIMIT 1`,
        { ":tid": cleanTarget }
      );
      if (!row) {
        return ctx.json({ status: "error", code: "NEWS_NOT_FOUND", message: "News article not found" }, 404);
      }
      if (ctx.user?.id) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const periodKey = `weekly:${getTehranWeekStart(getTehranDateString(nowMs))}`;
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "read_news",
          targetId: String(row.id),
          periodKey,
          nowSec,
        });
        if (row.url) {
          await privilegedGateway.recordMissionActionEvidence({
            userId: String(ctx.user.id),
            missionId: "read_news",
            targetId: String(row.url),
            periodKey,
            nowSec,
          });
        }
      }
      return ctx.json({ status: "success", id: String(row.id), url: row.url, viewed: true });
    },

    async handleAssistantLimits(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/assistant/limits");
      const result = await cloudflareBridge.getAssistantLimits(ctx.user.id);
      return ctx.json(result);
    },

    async handleAssistantChat(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/assistant/chat");
      const message = String(ctx.body?.message || "").trim();
      if (!message) {
        return ctx.json({ status: "error", code: "EMPTY_MESSAGE", message: "Message is required" }, 400);
      }
      const result = await cloudflareBridge.forwardAssistantChat({
        userId: ctx.user.id,
        message,
        history: ctx.body?.history || [],
        image: ctx.body?.image || null,
      });
      if (result.status === "error") {
        return ctx.json(result, result.httpStatus || 503);
      }
      return ctx.json(result);
    },

    async handleChartsResolve(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/charts/resolve");
      const symbol = ctx.query.get("symbol") || "BTC";
      const res = await cloudflareBridge.resolveChartSymbol(symbol);
      if (!res || !res.ok || res.status === "error") {
        return ctx.json(res || { status: "error", code: "CHART_RESOLVE_FAILED" }, res?.status || 400);
      }
      const canonical = normalizeMarketTargetSymbol(symbol);
      if (ctx.user?.id && canonical) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const periodKey = `weekly:${getTehranWeekStart(getTehranDateString(nowMs))}`;
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "visit_market",
          targetId: canonical,
          periodKey,
          nowSec,
        });
      }
      return ctx.json(res);
    },

    async handleCalendarEvents(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/calendar/events");
      const res = await cloudflareBridge.getCalendarEvents();
      if (!res || res.status === "error" || res.ok === false) {
        return ctx.json(res || { status: "error", code: "CALENDAR_UNAVAILABLE" }, res?.httpStatus || 503);
      }
      if (ctx.user?.id) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const periodKey = `weekly:${getTehranWeekStart(getTehranDateString(nowMs))}`;
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "check_calendar",
          targetId: "calendar",
          periodKey,
          nowSec,
        });
      }
      return ctx.json(res);
    },

    async handleSystemStatus(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/system/status");
      return ctx.json({
        status: "ok",
        maintenance: {
          enabled: false,
          title: "",
          description: "",
          progress: 0,
        },
      });
    },

    async handleMarketList(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market");
      const res = await cloudflareBridge.getMarketList();
      return ctx.json(res);
    },

    async handleMarketOverview(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/overview");
      const res = await cloudflareBridge.getMarketOverview();
      return ctx.json(res);
    },

    async handleMarketPrices(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/prices");
      const symbols = ctx.query.get("symbols") || "";
      const res = await cloudflareBridge.getMarketPrices(symbols);
      return ctx.json(res);
    },

    async handleMarketSinglePrice(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/price");
      const symbol = String(ctx.query.get("symbol") || "BTC").trim().toUpperCase();
      const res = await cloudflareBridge.getMarketPrices(symbol);
      const price = res?.prices?.[symbol] ?? null;
      const canonical = normalizeMarketTargetSymbol(symbol);
      if (ctx.user?.id && canonical && res && res.status !== "error" && price !== null) {
        const nowMs = resolveCurrentMs(ctx);
        const nowSec = Math.floor(nowMs / 1000);
        const periodKey = `weekly:${getTehranWeekStart(getTehranDateString(nowMs))}`;
        await privilegedGateway.recordMissionActionEvidence({
          userId: String(ctx.user.id),
          missionId: "visit_market",
          targetId: canonical,
          periodKey,
          nowSec,
        });
      }
      return ctx.json({
        status: "success",
        symbol,
        price,
        priceUsd: price,
      });
    },

    async handleMarketSearch(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/search");
      const q = ctx.query.get("q") || ctx.query.get("query") || "";
      const res = await cloudflareBridge.searchMarketCoins(q);
      return ctx.json(res);
    },

    async handleForexList(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/forex");
      const res = await cloudflareBridge.getForexPairs();
      return ctx.json(res);
    },

    async handleSessionHeartbeat(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/sessions/heartbeat");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);
      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}users WHERE last_active_at >= unixepoch() - 360`
      );
      return ctx.json({
        status: "success",
        online_count: Math.max(1, Number(countRow?.cnt || 1)),
        user_id: uid,
      });
    },

    async handleSessionsOnline(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/sessions/online");
      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}users WHERE last_active_at >= unixepoch() - 360`
      );
      return ctx.json({
        status: "success",
        online_count: Math.max(1, Number(countRow?.cnt || 1)),
      });
    },

    async handleUnreadNotificationsCount(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications/unread-count");
      const uid = String(ctx.user.id);
      const unreadRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}notifications
         WHERE user_id = :uid AND read_status = 0 AND deleted_at IS NULL`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        unread_count: Number(unreadRow?.cnt || 0),
      });
    },

    async handleMarkAllNotificationsRead(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notifications/read-all");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ctx.db.run(
        `UPDATE ${p}notifications
         SET read_status = 1, read_at = :nowSec
         WHERE user_id = :uid
           AND read_status = 0
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      return ctx.json({ status: "success", read_all: true });
    },

    async handleGetWalletMissions(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/missions");
      const uid = String(ctx.user.id);
      const nowMs = resolveCurrentMs(ctx);
      const todayStr = getTehranDateString(nowMs);
      const weekStartStr = getTehranWeekStart(todayStr);

      const progressRows = await ctx.db.all(
        `SELECT mission_id, progress_count, target_count, completed, rewarded, daily_date, week_start
         FROM ${p}mission_progress
         WHERE user_id = :uid AND (daily_date = :today OR daily_date = :week OR week_start = :week)
         ORDER BY updated_at DESC, id DESC`,
        { ":uid": uid, ":today": todayStr, ":week": weekStartStr }
      );

      const dailyProgress = new Map();
      const weeklyProgress = new Map();
      for (const r of progressRows || []) {
        const mid = String(r.mission_id);
        if (r.daily_date === todayStr && !dailyProgress.has(mid)) {
          dailyProgress.set(mid, r);
        }
        if ((r.week_start === weekStartStr || r.daily_date === weekStartStr) && !weeklyProgress.has(mid)) {
          weeklyProgress.set(mid, r);
        }
      }

      const missions = [];
      for (const missionId of Object.keys(AUTHORITATIVE_MISSION_CATALOG)) {
        const def = await resolveAuthoritativeMission(ctx.db, missionId);
        if (!def.found || !def.enabled) continue;
        const row = def.isWeekly ? weeklyProgress.get(missionId) : dailyProgress.get(missionId);
        const isCompleted = Boolean(row && Number(row.completed) === 1);
        const isRewarded = Boolean(row && Number(row.rewarded) === 1);
        const progressCount = row
          ? Math.min(def.targetCount, Math.max(0, Number(row.progress_count || (isCompleted ? def.targetCount : 0))))
          : 0;
        missions.push({
          id: missionId,
          mission_id: missionId,
          name: def.missionName,
          title: def.missionName,
          description: def.description,
          reward: def.tokenAmount,
          reward_amount: def.tokenAmount,
          reward_label: `+${def.tokenAmount} AB`,
          progress_count: progressCount,
          target_count: def.targetCount,
          completed: isCompleted,
          rewarded: isRewarded,
          trigger: def.trigger,
          icon: def.icon,
          is_weekly: def.isWeekly,
          sort_order: def.sortOrder,
        });
      }

      return ctx.json({
        status: "success",
        missions,
      });
    },

    async handleIssueMissionToken(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/wallet/mission/issue-token");
      const uid = String(ctx.user.id);
      const missionId = String(ctx.body?.mission_id || ctx.body?.mission_type || "").trim();
      const targetId = String(ctx.body?.target_id || "").trim();
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);

      if (!missionId) {
        return ctx.json({ status: "error", code: "MISSING_MISSION_ID", message: "mission_id is required" }, 400);
      }

      const emergencyCtrl = await ctx.db
        .get(
          `SELECT disable_mission_rewards, disable_reward_engine
           FROM ${p}reward_emergency_controls WHERE id = 1`
        )
        .catch(() => null);
      if (
        Number(emergencyCtrl?.disable_mission_rewards || 0) === 1 ||
        Number(emergencyCtrl?.disable_reward_engine || 0) === 1
      ) {
        return ctx.json(
          { status: "error", code: "MISSION_DISABLED", message: "Mission rewards are temporarily disabled" },
          403
        );
      }

      const missionDef = await resolveAuthoritativeMission(ctx.db, missionId);
      if (!missionDef.found) {
        return ctx.json(
          { status: "error", code: "UNKNOWN_MISSION", message: "Unknown or unsupported mission_id" },
          422
        );
      }
      if (!missionDef.enabled) {
        return ctx.json(
          { status: "error", code: "MISSION_DISABLED", message: "Mission is currently disabled" },
          403
        );
      }
      if (!missionDef.requiresEventToken) {
        return ctx.json(
          { status: "error", code: "NOT_ELIGIBLE", message: "Mission does not use event tokens" },
          422
        );
      }

      const targetCheck = await validateMissionTarget(ctx.db, missionId, targetId);
      if (!targetCheck.valid) {
        return ctx.json(
          {
            status: "error",
            code: targetCheck.code || "INVALID_MISSION_TARGET",
            message: targetCheck.message || "Invalid or missing mission target_id",
          },
          422
        );
      }

      const issued = await privilegedGateway.issueMissionEventToken({
        userId: uid,
        missionId,
        targetId,
        minDurationSeconds: 0,
        ttlSeconds: Math.floor(MISSION_TOKEN_TTL_MS / 1000),
        nowSec,
      });

      return ctx.json({
        status: "success",
        mission_id: missionId,
        target_id: targetId,
        event_token: issued.token,
        token: issued.token,
        expires_in: Math.floor(MISSION_TOKEN_TTL_MS / 1000),
        expires_at: issued.expiresAt,
      });
    },

    async handleWheelStatus(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wheel/status");
      const uid = String(ctx.user.id);
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      return ctx.json({
        status: "success",
        can_spin: true,
        free_spins_remaining: 1,
        balance: bal.balance,
        segments: [],
      });
    },

    async handleWheelHistory(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wheel/history");
      return ctx.json({
        status: "success",
        history: [],
      });
    },

    async handleReferralLeaderboard(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/leaderboard");
      return ctx.json({
        status: "success",
        leaderboard: [],
      });
    },

    async handleSubmitMembershipRequest(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/request");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const exchangeUid = String(ctx.body?.exchange_uid || ctx.body?.uid || "").trim();
      if (!exchangeUid) {
        return ctx.json({ status: "error", code: "MISSING_UID", message: "exchange_uid is required" }, 400);
      }
      const reqId = `mreq_${uid}_${Date.now()}`;
      const ins = await ctx.db.run(
        `INSERT INTO ${p}membership_requests (id, telegram_id, exchange_uid, status, created_at, updated_at)
         SELECT :id, :uid, :exuid, 'PENDING', :nowSec, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":id": reqId, ":uid": uid, ":exuid": exchangeUid, ":nowSec": nowSec }
      );
      if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "MEMBERSHIP_REQUEST_FENCED", message: "Membership request blocked by active maintenance or account deletion" },
          503
        );
      }
      return ctx.json({
        status: "success",
        request_id: reqId,
        membership_status: "PENDING",
      });
    },

    async handleMembershipWelcomeShown(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/welcome-shown");
      return ctx.json({ status: "success", welcome_shown: true });
    },

    async handleAdvertisementsPopups(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/advertisements/popups");
      return ctx.json({ status: "success", popups: [] });
    },

    async handleAdvertisementsRequiredChannels(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/advertisements/required-channels");
      return ctx.json({ status: "success", channels: [] });
    },

    async handleGetContent(ctx, key) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/content/:key");
      return ctx.json({ status: "success", key: String(key || ""), content: null });
    },

    async handleNotifDiagReport(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notif-diag-report");
      return ctx.json({ status: "success" });
    },

    async handleAdminIsAdmin(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/is-admin");
      return ctx.json({
        status: "success",
        is_admin: Boolean(ctx.isAdmin),
        user_id: String(ctx.user.id),
        telegram_id: String(ctx.user.id),
        role: ctx.adminRole || "",
        permissions: Array.isArray(ctx.adminPermissions) ? ctx.adminPermissions : [],
        is_super: Boolean(ctx.isSuperAdmin),
      });
    },

    // ── 15. Inbound S2S Endpoints (Cloudflare -> Telegram Serverless) ────────
    async handleS2sAlertTrigger(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/internal/s2s/alerts/trigger");
      const body = ctx.body || {};
      const alertId = String(body.alert_id || "").trim();
      const triggerPrice = Number(body.trigger_price ?? body.observed_price ?? body.current_price ?? 0);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);

      // Stable, time-independent trigger reference (never derived from Date.now() or nowSec)
      const requestedTriggerRef =
        typeof body.trigger_ref === "string" && body.trigger_ref.trim().length > 0
          ? body.trigger_ref.trim()
          : null;
      const candidateTriggerRef = requestedTriggerRef || `trig_alert_${alertId}`;

      const alert = await ctx.db.get(
        `SELECT * FROM ${p}price_alerts WHERE id = :id`,
        { ":id": alertId }
      );
      if (!alert) {
        return ctx.json({ status: "error", code: "ALERT_NOT_FOUND", message: "Alert not found" }, 404);
      }

      const alertUid = String(alert.user_id);
      const s2sInterruptStage = ctx.simulateS2sInterrupt || body.__test_interrupt_s2s || null;

      // Step 14C-1: Atomic first-trigger claim on price_alerts (WHERE status = 'active' + R33 fences)
      const upd14c1 = await ctx.db.run(
        `UPDATE ${p}price_alerts
         SET status = 'triggered',
             triggered_at = :nowSec,
             last_trigger_price = :tp,
             trigger_ref = :tref,
             updated_at = :nowSec
         WHERE id = :id
           AND user_id = :uid
           AND status = 'active'
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        {
          ":id": alertId,
          ":uid": alertUid,
          ":tp": triggerPrice,
          ":tref": candidateTriggerRef,
          ":nowSec": nowSec,
        }
      );

      let effectiveTriggerRef = candidateTriggerRef;
      let alreadyTriggeredWithSameRef = false;

      if (Number(upd14c1?.rowsAffected ?? upd14c1?.changes ?? 0) === 0) {
        const currentAlert = await ctx.db.get(
          `SELECT * FROM ${p}price_alerts WHERE id = :id`,
          { ":id": alertId }
        );
        if (!currentAlert) {
          return ctx.json({ status: "error", code: "ALERT_NOT_FOUND", message: "Alert not found" }, 404);
        }
        if (currentAlert.status === "triggered") {
          const persistedRef = String(currentAlert.trigger_ref || `trig_alert_${alertId}`);
          if (requestedTriggerRef !== null && persistedRef !== requestedTriggerRef) {
            return ctx.json(
              {
                status: "error",
                code: "TRIGGER_REF_CONFLICT",
                message: "Alert was already triggered with a different trigger_ref",
                alert_id: alertId,
                trigger_ref: persistedRef,
                existing_trigger_ref: persistedRef,
              },
              409
            );
          }
          effectiveTriggerRef = persistedRef;
          alreadyTriggeredWithSameRef = true;
        } else {
          return ctx.json(
            {
              status: "error",
              code: "ALERT_TRIGGER_FENCED",
              message: "Alert trigger blocked by active maintenance or account deletion",
            },
            503
          );
        }
      }

      if (s2sInterruptStage === "before_14c2") {
        throw new Error("S2S_INTERRUPTED_BEFORE_14C2");
      }

      // Step 14C-2: Deterministic, idempotent, fenced notification row insertion
      const notifId = `notif:price_alert:${alertId}:${effectiveTriggerRef}`;
      const ins14c2 = await ctx.db.run(
        `INSERT INTO ${p}notifications
           (id, user_id, type, title, message, priority, category, channel, status, created_at)
         SELECT
           :nid, :uid, 'price_alert', :title, :msg, 'high', 'market', 'telegram', 'pending', :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
         ON CONFLICT(id) DO NOTHING`,
        {
          ":nid": notifId,
          ":uid": alertUid,
          ":title": `هشدار قیمت ${alert.symbol}`,
          ":msg": `${alert.symbol} به قیمت ${triggerPrice} رسید.`,
          ":nowSec": nowSec,
        }
      );

      const persistedNotif = await ctx.db.get(
        `SELECT id FROM ${p}notifications WHERE id = :nid AND user_id = :uid`,
        { ":nid": notifId, ":uid": alertUid }
      );
      if (!persistedNotif) {
        return ctx.json(
          {
            status: "error",
            code: "ALERT_NOTIFICATION_FENCED",
            message: "Alert notification blocked by active maintenance or account deletion",
          },
          503
        );
      }
      const notifDeduplicated = Number(ins14c2?.rowsAffected ?? ins14c2?.changes ?? 0) === 0;

      if (s2sInterruptStage === "before_14c3") {
        throw new Error("S2S_INTERRUPTED_BEFORE_14C3");
      }

      // Step 14C-3: Deterministic, idempotent, fenced notification_queue insertion
      const queued = await enqueueNotification(
        ctx.db,
        {
          userId: alertUid,
          dedupKey: `price_alert:${alertId}:${effectiveTriggerRef}`,
          channel: "telegram",
          priority: "high",
          nowSec,
          payload: {
            type: "price_alert_triggered",
            alert_id: alertId,
            symbol: alert.symbol,
            target_price: alert.price,
            trigger_price: triggerPrice,
            trigger_ref: effectiveTriggerRef,
          },
        },
        { prefix: p }
      );

      if (!queued || !queued.ok || !queued.item) {
        return ctx.json(
          {
            status: "error",
            code: "ALERT_QUEUE_FENCED",
            message: "Alert delivery queue blocked by active maintenance or account deletion",
          },
          503
        );
      }

      return ctx.json({
        status: "success",
        idempotent: Boolean(alreadyTriggeredWithSameRef && notifDeduplicated && queued.deduplicated),
        alert_id: alertId,
        trigger_ref: effectiveTriggerRef,
        notification_id: notifId,
        queued_notification_id: queued.item?.id ?? queued.id ?? null,
      });
    },

    async handleS2sNewsIngest(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/internal/s2s/news/ingest");
      const articles = Array.isArray(ctx.body?.articles) ? ctx.body.articles : [];
      let ingested = 0;

      for (const art of articles) {
        if (!art.url || !art.title) continue;
        await ctx.db.run(
          `INSERT INTO ${p}news_articles (url, title, title_en, source, category, summary, sentiment, impact, impact_reason, coins, provider, pub_date, analyzed_at)
           VALUES (:url, :title, :ten, :src, :cat, :sum, :sent, :imp, :impr, :coins, :prov, :pub, unixepoch())
           ON CONFLICT(url) DO UPDATE SET
             title = excluded.title,
             summary = excluded.summary,
             sentiment = excluded.sentiment,
             impact = excluded.impact,
             analyzed_at = unixepoch()`,
          {
            ":url": String(art.url),
            ":title": String(art.title),
            ":ten": art.title_en || null,
            ":src": art.source || "CloudflareAI",
            ":cat": art.category || "market",
            ":sum": art.summary || art.title,
            ":sent": art.sentiment || "neutral",
            ":imp": art.impact || "medium",
            ":impr": art.impact_reason || null,
            ":coins": JSON.stringify(art.coins || []),
            ":prov": art.provider || "cloudflare-news-ai",
            ":pub": art.pub_date || new Date().toISOString(),
          }
        );
        ingested++;
      }

      return ctx.json({ status: "success", ingested });
    },
  });
}
