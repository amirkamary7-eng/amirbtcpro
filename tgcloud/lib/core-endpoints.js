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
import { createAdminCommerceAdsHandlers } from "./admin-commerce-ads.js";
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
  { name: "Bronze", min: 0, next: "Silver", nextMin: 1000 },
  { name: "Silver", min: 1000, next: "Gold", nextMin: 5000 },
  { name: "Gold", min: 5000, next: "Diamond", nextMin: 20000 },
  { name: "Diamond", min: 20000, next: null, nextMin: null },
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
        ? Math.min(100, ((bal - t.min) / (t.nextMin - t.min)) * 100)
        : 100;
      return {
        current: t.name,
        next: t.next,
        progress,
        remaining,
      };
    }
  }
  return { current: "Bronze", next: "Silver", progress: 0, remaining: 1000 };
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

export const DAILY_CHECKIN_BASE_REWARD = 1;
export const DAILY_CHECKIN_STREAK_BASE_REWARDS = Object.freeze([1, 3, 6, 10, 18, 30, 50]);
export const REFERRAL_REWARD_FREE = 3;
export const REFERRAL_REWARD_PREMIUM = 6;

export function computeEffectiveReferralReward(isPremium) {
  return isPremium ? REFERRAL_REWARD_PREMIUM : REFERRAL_REWARD_FREE;
}

export function computeEffectiveRewardAmount(baseAmount, isPremium) {
  const base = Math.abs(Number(baseAmount) || 0);
  if (base <= 0) return 0;
  return isPremium ? Math.ceil(base * 1.5) : Math.floor(base);
}

export function computeEffectiveDailyStreakRewards(isPremium) {
  return DAILY_CHECKIN_STREAK_BASE_REWARDS.map((amt) =>
    computeEffectiveRewardAmount(amt, Boolean(isPremium))
  );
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

export function getNextTehranMidnightISO(nowInput = new Date()) {
  const todayStr = getTehranDateString(nowInput);
  const [year, month, day] = String(todayStr).split("-").map(Number);
  const nextMidnightUtcMs = Date.UTC(year, month - 1, day + 1, 0, 0, 0) - (3 * 3600 + 30 * 60) * 1000;
  return new Date(nextMidnightUtcMs).toISOString();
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

function formatEpochIso(val) {
  const sec = parseTimestampSec(val);
  if (sec === null) return null;
  const d = new Date(sec * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function serializeIsoTimestamp(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return null;
    const ms = n > 1e12 ? n : n * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function normalizeWalletTransactionType(rawTxType) {
  const t = typeof rawTxType === "string" ? rawTxType.trim() : "";
  if (t === "daily_checkin") return "daily_claim";
  if (t === "referral" || t === "referral_tier") return "referral_reward";
  return t;
}

function serializeWalletTransactionRow(r) {
  const rawTxType = r.tx_type ?? r.type ?? "";
  return {
    ...r,
    amount: Number(r.amount || 0),
    tx_type: rawTxType,
    type: normalizeWalletTransactionType(rawTxType),
    source: r.source || "system",
    status: r.status || "completed",
    metadata: safeParseJsonObject(r.metadata, {}),
    created_at: serializeIsoTimestamp(r.created_at),
    updated_at: serializeIsoTimestamp(r.updated_at),
  };
}

const VALID_PLATFORM_NOTIFICATION_ID_REGEX = /^[A-Za-z0-9_.:-]{1,128}$/;

function normalizePlatformNotificationId(rawId) {
  if (rawId === null || rawId === undefined) return "";
  let decoded = String(rawId);
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return "";
  }
  const trimmed = decoded.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    !VALID_PLATFORM_NOTIFICATION_ID_REGEX.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

function mapPlatformNotificationRow(r) {
  return {
    id: r.id,
    user_id: String(r.user_id),
    type: r.type || "system",
    title: r.title || "",
    message: r.message || "",
    metadata: safeParseJsonObject(r.metadata, {}),
    read_status: Boolean(Number(r.read_status) === 1 || r.read_status === true),
    priority: r.priority || "medium",
    category: r.category || "system",
    channel: r.channel || "mini_app",
    status: r.status || "delivered",
    archived: Boolean(Number(r.archived) === 1 || r.archived === true),
    action_url: r.action_url ?? null,
    icon: r.icon ?? null,
    created_at: formatEpochIso(r.created_at),
    read_at: formatEpochIso(r.read_at),
  };
}

function serializePriceAlertRow(r) {
  if (!r || typeof r !== "object") return null;
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    symbol: String(r.symbol || "").toUpperCase(),
    price: Number(r.price),
    direction: String(r.direction || "above").toLowerCase(),
    status: String(r.status || "active"),
    created_at: formatEpochIso(r.created_at),
    triggered_at: formatEpochIso(r.triggered_at),
  };
}

function randomHexBytes(byteCount = 8) {
  const len = Math.max(1, Math.min(32, Math.floor(Number(byteCount) || 8)));
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(len);
    crypto.getRandomValues(bytes);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  }
  let hex = "";
  while (hex.length < len * 2) {
    hex += Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
  }
  return hex.slice(0, len * 2);
}

function generateServerAlertId(nowMs) {
  const ts = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  return `alt_${ts}_${randomHexBytes(6)}`;
}

function buildServerAlertDebitRefId(uid, symbol, price, direction, nowMs) {
  const specInput = `${symbol}:${price}:${direction}`;
  let fnv64 = 0xcbf29ce484222325n;
  for (let i = 0; i < specInput.length; i++) {
    fnv64 ^= BigInt(specInput.charCodeAt(i));
    fnv64 = (fnv64 * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const specDigest = fnv64.toString(16).padStart(16, "0");
  const ts = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.floor(Number(nowMs)) : Date.now();
  return `alert_${String(uid)}_${specDigest}_${ts}_${randomHexBytes(8)}`;
}

const ALERT_NON_CRYPTO_UNITS = Object.freeze({
  XAU: "USD",
  XAUUSD: "USD",
  XAGUSD: "USD",
  USOIL: "USD",
  UKOIL: "USD",
  EURUSD: "USD",
  GBPUSD: "USD",
  USDJPY: "JPY",
  USDCHF: "CHF",
  AUDUSD: "USD",
  USDCAD: "CAD",
  NZDUSD: "USD",
  EURGBP: "GBP",
  EURJPY: "JPY",
  GBPJPY: "JPY",
  SPX: "USD",
  NDX: "USD",
  DJI: "USD",
  DXY: "USD",
});

function resolveAlertUnitLabel(symbol) {
  const s = String(symbol || "").trim().toUpperCase();
  return ALERT_NON_CRYPTO_UNITS[s] || "USDT";
}

function formatAlertDisplayPrice(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return String(val ?? "");
  return num >= 1
    ? num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : num.toFixed(6);
}

const ALLOWED_USER_ALERT_QUOTA_TYPES = Object.freeze(
  new Set(["price_alert", "price_target", "calendar_alert", "breaking_news"])
);

const USER_ALERT_CONFIG_DEFAULTS = Object.freeze({
  price_alert: Object.freeze({
    alert_type: "price_alert",
    is_enabled: true,
    free_per_day: 3,
    premium_free_per_day: 10,
    cost_per_extra: 5,
  }),
  price_target: Object.freeze({
    alert_type: "price_target",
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

const VPN_PLANS = Object.freeze([
  Object.freeze({ id: "vpn_1gb", gb: 1, costAb: 200, premiumOnly: false, durationDays: 7, durationFa: "۷ روز", durationEn: "7 days", planName: "VPN 1GB (7 days)" }),
  Object.freeze({ id: "vpn_2gb", gb: 2, costAb: 200, premiumOnly: true, durationDays: 7, durationFa: "۷ روز", durationEn: "7 days", planName: "VPN 2GB (7 days)" }),
  Object.freeze({ id: "vpn_4gb", gb: 4, costAb: 300, premiumOnly: true, durationDays: 7, durationFa: "۷ روز", durationEn: "7 days", planName: "VPN 4GB (7 days)" }),
  Object.freeze({ id: "vpn_6gb", gb: 6, costAb: 400, premiumOnly: true, durationDays: 30, durationFa: "۳۰ روز", durationEn: "30 days", planName: "VPN 6GB (30 days)" }),
  Object.freeze({ id: "vpn_8gb", gb: 8, costAb: 500, premiumOnly: true, durationDays: 30, durationFa: "۳۰ روز", durationEn: "30 days", planName: "VPN 8GB (30 days)" }),
  Object.freeze({ id: "vpn_10gb", gb: 10, costAb: 600, premiumOnly: true, durationDays: 30, durationFa: "۳۰ روز", durationEn: "30 days", planName: "VPN 10GB (30 days)" }),
]);

const VALID_NOTIFICATION_CHANNELS = Object.freeze(["none", "mini_app", "telegram", "both"]);
const PLATFORM_CHANNEL_COLUMNS = Object.freeze([
  "ch_referral",
  "ch_wallet",
  "ch_price_alert",
  "ch_analysis",
  "ch_breaking_news",
  "ch_announcements",
  "ch_promotions",
  "ch_challenges",
  "ch_tickets",
  "ch_calendar",
  "ch_news",
  "ch_market",
  "ch_wheel",
  "ch_mission",
  "ch_security",
  "ch_system",
]);
const PLATFORM_CHANNEL_DEFAULTS = Object.freeze({
  ch_referral: "mini_app",
  ch_wallet: "both",
  ch_price_alert: "both",
  ch_analysis: "both",
  ch_breaking_news: "both",
  ch_announcements: "mini_app",
  ch_promotions: "none",
  ch_challenges: "mini_app",
  ch_tickets: "both",
  ch_calendar: "both",
  ch_news: "both",
  ch_market: "both",
  ch_wheel: "mini_app",
  ch_mission: "both",
  ch_security: "both",
  ch_system: "mini_app",
});
const LEGACY_NOTIFICATION_COLUMNS = Object.freeze([
  "analysis",
  "calendar",
  "price_alert",
  "market",
  "news",
  "referral",
  "reward",
  "ticket",
  "system",
  "marketing",
]);
const LEGACY_NOTIFICATION_DEFAULTS = Object.freeze({
  analysis: true,
  calendar: false,
  price_alert: false,
  market: false,
  news: false,
  referral: false,
  reward: false,
  ticket: false,
  system: false,
  marketing: false,
});

const MEMBERSHIP_ALLOWED_TRANSITIONS = Object.freeze({
  INACTIVE: Object.freeze(["PENDING", "APPROVED"]),
  PENDING: Object.freeze(["APPROVED", "REJECTED"]),
  APPROVED: Object.freeze(["SUSPENDED", "EXPIRED", "INACTIVE"]),
  REJECTED: Object.freeze(["PENDING", "APPROVED"]),
  SUSPENDED: Object.freeze(["APPROVED", "INACTIVE"]),
  EXPIRED: Object.freeze(["PENDING", "APPROVED", "INACTIVE"]),
});

function isMembershipTransitionAllowed(fromStatus, toStatus) {
  const from = String(fromStatus || "INACTIVE").toUpperCase();
  const normalizedFrom = from === "NONE" ? "INACTIVE" : from;
  const to = String(toStatus || "").toUpperCase();
  const allowed = MEMBERSHIP_ALLOWED_TRANSITIONS[normalizedFrom];
  return Array.isArray(allowed) && allowed.includes(to);
}

/**
 * SEC-08: Strict allowlist for exchange registration URLs.
 * Only http:// or https:// URLs with a valid hostname (no userinfo, no control chars, no javascript:/data:).
 */
function sanitizeMembershipRegisterUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || s.length > 2048) return "";
  if (/[\x00-\x1f\x7f\s]/.test(s)) return "";
  const m = /^(https?):\/\/([^\/?#]+)([\/?#].*)?$/i.exec(s);
  if (!m) return "";
  const authority = m[2];
  if (authority.includes("@") || authority.includes("\\")) return "";
  const host = authority.replace(/:\d+$/, "");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(host)) {
    return "";
  }
  return s;
}

const EN_FALLBACK_RULES = Object.freeze({
  title_en: "AMIR.BTC Premium Membership Terms & Conditions",
  body_markdown_en:
    "1. You must register on the designated exchange using our official referral link.\n2. Your Exchange UID must be verified by our team before Premium activation.\n3. Sharing account credentials or submitting fraudulent UIDs will result in permanent suspension.\n4. Trading involves risk. All analyses and signals are for educational purposes only.",
  summary_en: "Official referral registration and UID verification required for Premium access.",
});

function sanitizeSafeImageUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  if (s.length > 1024 || /[\x00-\x1f\x7f\s]/.test(s)) return null;
  if (/^\/api\/advertisements\/image\/[A-Za-z0-9_-]{8,40}$/.test(s)) return s;
  if (/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/i.test(s)) {
    if (s.includes("@") && /^https?:\/\/[^\/]*@/.test(s)) return null;
    return s;
  }
  return null;
}

function sanitizeTelegramJoinUrl(rawUrl, cleanUsername) {
  const s = String(rawUrl || "").trim();
  if (/^https:\/\/t\.me\/[A-Za-z0-9_+/?=-]{3,128}$/i.test(s) && !/[\x00-\x1f\s]/.test(s)) {
    return s;
  }
  return cleanUsername ? `https://t.me/${cleanUsername}` : "";
}

function extractHttpOrigin(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s || /[\x00-\x1f\x7f\s]/.test(s)) return "";
  const m = /^(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?)(?:\/|$)/i.exec(s);
  if (!m) return "";
  const origin = m[1];
  if (origin.includes("@")) return "";
  return origin;
}

/**
 * HD-8 Fail-Closed ACAO for public ad_images endpoint.
 * Echoes localhost/127.0.0.1 dev origins or returns configured webAppUrl origin.
 * Never falls back to "*".
 */
function computeAdImageAcao(headers, configuredWebAppUrl) {
  const origin = String(headers?.origin || "").trim();
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return origin;
  }
  return extractHttpOrigin(configuredWebAppUrl);
}

const AD_IMAGE_ID_REGEX = /^[A-Za-z0-9_-]{8,40}$/;
const MAX_AD_IMAGE_BYTES = 500 * 1024; // 500 KB
const ALLOWED_AD_IMAGE_MIMES = Object.freeze(
  new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"])
);

function verifyImageMagicBytes(mime, bytes) {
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
  if (mime === "image/avif") {
    const isFtyp =
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70;
    if (!isFtyp) return false;
    const brandLen = Math.min(bytes.length, 32);
    let ascii = "";
    for (let i = 8; i < brandLen; i++) {
      ascii += String.fromCharCode(bytes[i]);
    }
    return ascii.includes("avif") || ascii.includes("avis") || ascii.includes("mif1");
  }
  return false;
}

function decodeAndValidateAdImage(rawMime, rawBase64) {
  const mime = String(rawMime || "").trim().toLowerCase().split(";")[0];
  if (!ALLOWED_AD_IMAGE_MIMES.has(mime)) {
    return { ok: false, code: "UNSUPPORTED_MEDIA_TYPE" };
  }
  const cleanB64 = String(rawBase64 || "").replace(/\s+/g, "");
  if (!cleanB64 || cleanB64.length > Math.ceil((MAX_AD_IMAGE_BYTES * 4) / 3) + 16) {
    return { ok: false, code: "INVALID_IMAGE_SIZE" };
  }
  if (!/^[A-Za-z0-9+/]+=*$/.test(cleanB64)) {
    return { ok: false, code: "INVALID_BASE64" };
  }
  let binStr;
  try {
    binStr = atob(cleanB64);
  } catch {
    return { ok: false, code: "INVALID_BASE64" };
  }
  if (!binStr || binStr.length === 0 || binStr.length > MAX_AD_IMAGE_BYTES) {
    return { ok: false, code: "INVALID_IMAGE_SIZE" };
  }
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  if (!verifyImageMagicBytes(mime, bytes)) {
    return { ok: false, code: "MAGIC_BYTES_MISMATCH" };
  }
  return { ok: true, contentType: mime, bytes, base64: cleanB64 };
}

function computeCampaignEffectiveStatus(camp, nowSec) {
  const rawStatus = String(camp?.status || "").toUpperCase();
  if (rawStatus === "STOPPED") return "STOPPED";
  const startsSec = parseTimestampSec(camp?.starts_at);
  if (startsSec !== null && nowSec < startsSec) return "UPCOMING";
  const endsSec = parseTimestampSec(camp?.ends_at);
  if (endsSec !== null && nowSec >= endsSec) return "ENDED";
  return "ACTIVE";
}

function serializeAnalysisRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    title: row.title || "",
    coin: row.coin || "",
    timeframe: row.timeframe || "1d",
    text: row.text || "",
    content: row.text || "",
    image: row.image || "",
    support_level: row.support_level || "",
    current_price: row.current_price || "",
    resistance_level: row.resistance_level || "",
    views_count: Number(row.views_count || 0),
    featured: Number(row.featured || 0) === 1,
    category: row.category || "crypto",
    author: row.author || "",
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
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

const ALLOWED_PUBLIC_CONTENT_KEYS = Object.freeze(new Set(["about", "terms", "privacy"]));
const MAINTENANCE_STATE_CONTENT_ID = "system_maintenance_state";
const MAINTENANCE_NOTIF_CONTENT_ID = "maintenance_notif";
const AD_IMAGE_CONTENT_PREFIX = "adimg:";

const DEFAULT_MAINTENANCE_STATE = Object.freeze({
  enabled: false,
  title: "",
  description: "",
  progress: 0,
  period_id: null,
  updated_at: null,
  updated_by: null,
});

const MAINTENANCE_NOTIF_MAX_LEN = 4000;
const DEFAULT_MAINTENANCE_NOTIF_TEXTS = Object.freeze({
  start_message: "🛠 سیستم در حال به‌روزرسانی و نگهداری است. به‌زودی با امکانات جدید برمی‌گردیم.",
  end_message: "✅ به‌روزرسانی سیستم با موفقیت پایان یافت و سرویس دوباره در دسترس است.",
});

const DEFAULT_APP_CONTENT_FA = Object.freeze({
  about: Object.freeze({
    title: "درباره AMIR BTC",
    version: "1.0.0",
    sections: Object.freeze([
      Object.freeze({
        heading: "پلتفرم تحلیلی AMIR BTC",
        body: "AMIR BTC یک پلتفرم هوشمند تحلیل بازارهای مالی، اخبار فوری، تقویم اقتصادی و ابزارهای معاملاتی در بستر مینی‌اپ تلگرام است.",
      }),
      Object.freeze({
        heading: "امکانات کلیدی",
        body: "تحلیل‌های تخصصی بازار، هشدار قیمت آنی، رصد بازارهای کریپتو و فارکس، دستیار هوشمند و سیستم پاداش کاربران.",
      }),
    ]),
  }),
  terms: Object.freeze({
    title: "قوانین و شرایط استفاده",
    version: "1.0.0",
    sections: Object.freeze([
      Object.freeze({
        heading: "ماهیت آموزشی و تحلیلی",
        body: "کلیه مطالب، تحلیل‌ها و ابزارهای ارائه‌شده در AMIR BTC صرفاً جنبه آموزشی و اطلاع‌رسانی دارند و توصیه مالی محسوب نمی‌شوند.",
      }),
      Object.freeze({
        heading: "استفاده منصفانه",
        body: "هرگونه سوءاستفاده از سیستم ارجاع، ماموریت‌ها یا ساخت حساب‌های جعلی منجر به محدودسازی حساب خواهد شد.",
      }),
    ]),
  }),
  privacy: Object.freeze({
    title: "حریم خصوصی",
    version: "1.0.0",
    sections: Object.freeze([
      Object.freeze({
        heading: "اطلاعات ذخیره‌شده",
        body: "تنها شناسه تلگرام، نام کاربری و تنظیمات درون‌برنامه‌ای شما جهت ارائه خدمات شخصی‌سازی‌شده ذخیره می‌شود.",
      }),
      Object.freeze({
        heading: "حفاظت از داده‌ها",
        body: "اطلاعات کاربران با استانداردهای امنیتی محافظت شده و در اختیار اشخاص ثالث قرار نمی‌گیرد.",
      }),
    ]),
  }),
});

const DEFAULT_APP_CONTENT_EN = Object.freeze({
  about: Object.freeze({
    title: "About AMIR BTC",
    version: "1.0.0",
    sections: Object.freeze([
      Object.freeze({
        heading: "AMIR BTC Analytics Platform",
        body: "AMIR BTC is a smart Telegram Mini App providing market analysis, live financial news, an economic calendar, and trading utilities.",
      }),
      Object.freeze({
        heading: "Core Features",
        body: "Expert market analyses, instant price alerts, crypto & forex tracking, AI market assistant, and user rewards.",
      }),
    ]),
  }),
  terms: Object.freeze({
    title: "Terms & Conditions",
    version: "1.0.0",
    sections: Object.freeze([
      Object.freeze({
        heading: "Informational Purpose Only",
        body: "All analyses, signals, and market data provided on AMIR BTC are for educational and informational purposes only and do not constitute financial advice.",
      }),
      Object.freeze({
        heading: "Fair Usage Policy",
        body: "Abuse of referral rewards, missions, or fake accounts may lead to reward reversal or account suspension.",
      }),
    ]),
  }),
  privacy: Object.freeze({
    title: "Privacy Policy",
    version: "1.0.0",
    sections: Object.freeze([
      Object.freeze({
        heading: "Data We Store",
        body: "We store only your Telegram user ID, display metadata, and in-app preferences required to deliver personalized features.",
      }),
      Object.freeze({
        heading: "Data Protection",
        body: "Your account data is protected by strict access boundaries and is never sold to third parties.",
      }),
    ]),
  }),
});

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
  // Always use the staging-filtered webAppUrl (even when createCoreEndpointHandlers is called directly)
  const effectiveAdImageWebAppUrl = String(targetWebAppUrl || "").trim();
  const targetAppId = stagingConfig.telegramAppId;
  const campaignAdminDelegate = createAdminCommerceAdsHandlers({
    privilegedGateway,
    prefix: p,
    nowMs: configuredNowMs,
  });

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

  async function resolveIsPremiumUser(db, uid, nowSec) {
    assertPublicDbProxyEnforced(db, "resolveIsPremiumUser");
    const cleanUid = String(uid);
    const effectiveNowSec = Number.isFinite(Number(nowSec))
      ? Math.floor(Number(nowSec))
      : Math.floor(Date.now() / 1000);
    const vipRow = await db.get(
      `SELECT membership_level, membership_status, expire_at
       FROM ${p}membership_users WHERE telegram_id = :uid`,
      { ":uid": cleanUid }
    );
    if (!vipRow) return false;
    const status = String(vipRow.membership_status || "").toUpperCase();
    const level = String(vipRow.membership_level || "").toUpperCase();
    if (status !== "APPROVED" && status !== "ACTIVE") return false;
    if (!["VIP", "PREMIUM", "ELITE"].includes(level)) return false;
    const expSec = parseTimestampSec(vipRow.expire_at);
    if (expSec !== null && expSec <= effectiveNowSec) return false;
    return true;
  }

  /**
   * Resolve referral reward per invite with full parity across display
   * (GET /api/referrals/stats) and settlement (POST /api/check-join).
   *
   * Priority:
   * 1. Emergency kill switch (`disable_referral_rewards` / `disable_reward_engine`)
   * 2. Active base tier in `referral_reward_tiers` (`invite_count <= 1`):
   *    - If a tier row for `invite_count <= 1` exists and `is_enabled != 1` or
   *      `token_amount <= 0`, that tier is disabled (`0` AB).
   *    - Milestone rows (`invite_count > 1`: 5, 10, 25, 50, 100) are not direct
   *      invite rewards and do not alter per-invite payouts.
   *    - If no `invite_count <= 1` row exists, fallback to canonical 3 AB base.
   * 3. Inviter tier multiplier (Free = base, Premium = 2× base -> 3 AB / 6 AB default).
   */
  async function resolveEffectiveReferralRewardConfig(db, userId, nowSec) {
    assertPublicDbProxyEnforced(db, "resolveEffectiveReferralRewardConfig");
    const emergencyCtrl = await db
      .get(
        `SELECT disable_referral_rewards, disable_reward_engine
         FROM ${p}reward_emergency_controls WHERE id = 1`
      )
      .catch(() => null);
    const emergencyDisabled =
      Number(emergencyCtrl?.disable_referral_rewards || 0) === 1 ||
      Number(emergencyCtrl?.disable_reward_engine || 0) === 1;
    if (emergencyDisabled) {
      return {
        disabled: true,
        disabledReason: "EMERGENCY_DISABLED",
        isPremium: false,
        baseReward: 0,
        effectiveReward: 0,
      };
    }

    let hasBaseTierRow = false;
    let baseReward = REFERRAL_REWARD_FREE;
    try {
      const tierRow = await db.get(
        `SELECT id, invite_count, token_amount, is_enabled
         FROM ${p}referral_reward_tiers
         WHERE invite_count <= 1
         ORDER BY invite_count DESC, id DESC
         LIMIT 1`
      );
      if (tierRow) {
        hasBaseTierRow = true;
        const enabled = Number(tierRow.is_enabled) === 1;
        const amt = Math.floor(Number(tierRow.token_amount || 0));
        baseReward = enabled && amt > 0 ? amt : 0;
      }
    } catch {
      baseReward = REFERRAL_REWARD_FREE;
    }

    if (hasBaseTierRow && baseReward <= 0) {
      return {
        disabled: true,
        disabledReason: "TIER_DISABLED",
        isPremium: false,
        baseReward: 0,
        effectiveReward: 0,
      };
    }

    const isPremium = await resolveIsPremiumUser(db, userId, nowSec);
    const effectiveReward = isPremium ? baseReward * 2 : baseReward;
    return {
      disabled: false,
      disabledReason: null,
      isPremium,
      baseReward,
      effectiveReward,
    };
  }

  function randomFloatUnit() {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      return arr[0] / 4294967296;
    }
    return Math.random();
  }

  function formatVpnTrackingId(tehranDateStr) {
    const compactDate = String(tehranDateStr || "1970-01-01").replace(/-/g, "");
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let suffix = "";
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      for (let i = 0; i < 6; i++) suffix += chars[bytes[i] % chars.length];
    } else {
      for (let i = 0; i < 6; i++) suffix += chars[Math.floor(Math.random() * chars.length)];
    }
    return `VPN-${compactDate}-${suffix}`;
  }

  function sanitizePendingRefundDiagnostic(err) {
    const raw = err instanceof Error ? err.message : String(err || "Unknown persistence error");
    return raw
      .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "bot[REDACTED]")
      .replace(/app\d+:[A-Za-z0-9_-]+/gi, "app[REDACTED]")
      .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED_PAT]")
      .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, "[REDACTED_PAT]")
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
      .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, "[REDACTED_TOKEN]")
      .slice(0, 180);
  }

  async function persistFailedRefundRecord(
    db,
    { userId, amount, refundRefId, originalRefId, source, description, metadata = {}, nowSec: payloadNowSec }
  ) {
    const cleanUid = String(userId ?? "").trim();
    const numericAmount = Number(amount);
    const cleanRefundRefId = String(refundRefId ?? "").trim();
    const cleanSource = String(source || "system").trim() || "system";
    const effectiveNowSec =
      Number.isFinite(Number(payloadNowSec)) && Number(payloadNowSec) > 0
        ? Math.floor(Number(payloadNowSec))
        : Math.floor(Date.now() / 1000);

    if (!cleanUid || !Number.isSafeInteger(numericAmount) || numericAmount <= 0 || cleanRefundRefId.length < 3) {
      const safeError = "Invalid pending_refunds payload invariants";
      console.warn("[pending_refunds] invalid fallback record rejected", {
        source: cleanSource,
        errorCode: "INVALID_PENDING_REFUND_INPUT",
      });
      return {
        ok: false,
        persisted: false,
        errorCode: "INVALID_PENDING_REFUND_INPUT",
        safeError,
      };
    }

    try {
      const res = await db.run(
        `INSERT INTO ${p}pending_refunds
           (user_id, amount, refund_ref_id, original_ref_id, source, description, metadata, status, created_at, updated_at)
         VALUES (:uid, :amt, :rref, :oref, :src, :desc, :meta, 'pending', :nowSec, :nowSec)
         ON CONFLICT(refund_ref_id) WHERE status = 'pending' DO NOTHING`,
        {
          ":uid": cleanUid,
          ":amt": numericAmount,
          ":rref": cleanRefundRefId,
          ":oref": originalRefId ? String(originalRefId) : null,
          ":src": cleanSource,
          ":desc": String(description || "Pending auto-refund"),
          ":meta": JSON.stringify(metadata || {}),
          ":nowSec": effectiveNowSec,
        }
      );
      const affected = Number(res?.rowsAffected ?? res?.changes ?? 0);
      return {
        ok: true,
        persisted: true,
        duplicatePending: affected === 0,
      };
    } catch (err) {
      const safeError = sanitizePendingRefundDiagnostic(err);
      console.warn("[pending_refunds] failed to persist fallback refund record", {
        source: cleanSource,
        errorCode: "PENDING_REFUND_PERSIST_FAILED",
        safeError,
      });
      return {
        ok: false,
        persisted: false,
        errorCode: "PENDING_REFUND_PERSIST_FAILED",
        safeError,
      };
    }
  }

  async function resolveNextPurchaseRefId(db, uid, baseRefId, options = {}) {
    const includeRewardPurchaseFailures = Boolean(options.includeRewardPurchaseFailures);
    for (let attempt = 0; attempt < 50; attempt++) {
      const cand = attempt === 0 ? baseRefId : `${baseRefId}:r${attempt}`;
      const tx = await db.get(
        `SELECT id FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 1`,
        { ":ref": cand }
      );
      if (!tx) {
        if (includeRewardPurchaseFailures) {
          const rpFail = await db.get(
            `SELECT id FROM ${p}reward_purchases
             WHERE user_id = :uid AND tx_ref_id = :ref AND status IN ('cancelled', 'failed')
             LIMIT 1`,
            { ":uid": uid, ":ref": cand }
          );
          if (rpFail) continue;
        }
        return cand;
      }
      const autoRefundRef = `refund:tx:${tx.id}`;
      const explicitRefundRef = `${cand}_refund`;
      const hasRefundTx = await db.get(
        `SELECT id FROM ${p}token_transactions WHERE ref_id IN (:r1, :r2) LIMIT 1`,
        { ":r1": autoRefundRef, ":r2": explicitRefundRef }
      );
      if (hasRefundTx) continue;
      const hasPendingRefund = await db.get(
        `SELECT id FROM ${p}pending_refunds WHERE original_ref_id = :ref LIMIT 1`,
        { ":ref": cand }
      );
      if (hasPendingRefund) continue;
      if (includeRewardPurchaseFailures) {
        const rpFail = await db.get(
          `SELECT id FROM ${p}reward_purchases
           WHERE user_id = :uid AND tx_ref_id = :ref AND status IN ('cancelled', 'failed')
           LIMIT 1`,
          { ":uid": uid, ":ref": cand }
        );
        if (rpFail) continue;
      }
      return cand;
    }
    throw new Error("PURCHASE_RETRY_LIMIT_EXCEEDED: Too many failed purchase attempts");
  }

  async function buildUserBootstrapPayload(db, userRow, isAdmin, extra = {}) {
    assertPublicDbProxyEnforced(db, "buildUserBootstrapPayload");
    const uid = String(userRow.telegram_id);
    const { nowSec: extraNowSec, ...restExtra } = extra || {};
    const effectiveNowSec = Number.isFinite(Number(extraNowSec))
      ? Math.floor(Number(extraNowSec))
      : Math.floor(Date.now() / 1000);
    const wlRows = await db.all(
      `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": uid }
    );
    const watchlist = (wlRows || []).map((r) => String(r.symbol).toUpperCase());

    const isPremium = await resolveIsPremiumUser(db, uid, effectiveNowSec);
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
      ...restExtra,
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
        const refStartParam = /^ref_\d+$/i.test(startPayload) ? startPayload : "";
        const appendStartAppParam = (baseUrl, param) => {
          if (!baseUrl || !param) return baseUrl;
          const sep = baseUrl.includes("?") ? "&" : "?";
          return `${baseUrl}${sep}startapp=${encodeURIComponent(param)}`;
        };
        // Fail closed: if requiredChannel is not configured, DB channel_joined = 1 cannot claim membership
        const joined = Boolean(targetChannel) && Number(userRow?.channel_joined || 0) === 1;
        const joinUrl = buildChannelJoinUrl(targetChannel);
        const vaultStagingIdentity = !targetChannel
          ? await privilegedGateway.getStagingIdentity()
          : { telegramAppId: null, webAppOrigin: null };
        const isStagingPreview = !targetChannel && isVerifiedStagingVaultIdentity(vaultStagingIdentity);
        const stagingWebAppUrl = isStagingPreview ? `${vaultStagingIdentity.webAppOrigin}/` : null;
        const effectiveWelcomeWebAppUrl = appendStartAppParam(targetWebAppUrl, refStartParam);
        const effectiveStagingWebAppUrl = appendStartAppParam(stagingWebAppUrl, refStartParam);

        const notificationPayload = joined
          ? {
              type: "bot_welcome",
              chat_id: uid,
              text: "به دستیار هوشمند AmirBTC خوش آمدید! برای ورود روی دکمه زیر بزنید.",
              ...(effectiveWelcomeWebAppUrl
                ? {
                    reply_markup: {
                      inline_keyboard: [[{ text: "ورود به مینی‌اپ AmirBTC", web_app: { url: effectiveWelcomeWebAppUrl } }]],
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
            : isStagingPreview && effectiveStagingWebAppUrl
              ? {
                  type: "bot_welcome",
                  chat_id: uid,
                  text: "به دستیار هوشمند AmirBTC خوش آمدید! برای ورود روی دکمه زیر بزنید.",
                  reply_markup: {
                    inline_keyboard: [[{ text: "ورود به مینی‌اپ AmirBTC", web_app: { url: effectiveStagingWebAppUrl } }]],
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

      // Anti-abuse Referral Attribution (SEC-07 fail-closed + "first inviter wins"):
      // 1. Signed `ctx.startParam` (`ref_<digits>`) is the primary authority.
      // 2. If `ctx.startParam` is present (including non-ref deep links like `analysis_123`),
      //    unsigned `body.referrer_id` can NEVER override or combine with it.
      // 3. When `ctx.startParam` is absent, unsigned `body.referrer_id` is rejected by
      //    default and honored only when explicit local-dev fallback is enabled
      //    (`ctx.allowBodyReferrerFallback === true`).
      let referralAttributed = false;
      const rawStartParam = typeof ctx.startParam === "string" ? ctx.startParam.trim() : "";
      let rawRef = "";
      if (rawStartParam) {
        const startRefMatch = /^ref_(\d+)$/i.exec(rawStartParam);
        rawRef = startRefMatch ? startRefMatch[1] : "";
      } else if (ctx.allowBodyReferrerFallback === true && body.referrer_id !== undefined && body.referrer_id !== null) {
        const bodyRefMatch = /^(?:ref_)?(\d+)$/i.exec(String(body.referrer_id).trim());
        rawRef = bodyRefMatch ? bodyRefMatch[1] : "";
      }
      if (rawRef && rawRef !== uid && /^\d+$/.test(rawRef)) {
        const existingReferral = await ctx.db.get(
          `SELECT id FROM ${p}referrals WHERE invitee_id = :uid LIMIT 1`,
          { ":uid": uid }
        );
        const inviterRow = !existingReferral
          ? await ctx.db.get(
              `SELECT telegram_id FROM ${p}users WHERE telegram_id = :inv`,
              { ":inv": rawRef }
            )
          : null;
        const tombstone = inviterRow
          ? await ctx.db.get(
              `SELECT telegram_id, cooldown_until FROM ${p}deleted_users WHERE telegram_id IN (:uid, :inv) AND cooldown_until > :nowSec`,
              { ":uid": uid, ":inv": rawRef, ":nowSec": nowSec }
            )
          : null;
        const pairHashForward = inviterRow && !tombstone ? await computeSha256Hex(`${rawRef}:${uid}`) : "";
        const pairHashReverse = inviterRow && !tombstone ? await computeSha256Hex(`${uid}:${rawRef}`) : "";
        const inviteeHash = inviterRow && !tombstone ? await computeSha256Hex(`INVITEE:${uid}`) : "";
        const pairAlreadyClaimed = inviterRow && !tombstone
          ? await ctx.db.get(
              `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash IN (:ph1, :ph2, :phInv) LIMIT 1`,
              { ":ph1": pairHashForward, ":ph2": pairHashReverse, ":phInv": inviteeHash }
            )
          : null;
        const reciprocalExisting = inviterRow && !tombstone && !pairAlreadyClaimed
          ? await ctx.db.get(
              `SELECT id FROM ${p}referrals WHERE inviter_id = :uid AND invitee_id = :inv LIMIT 1`,
              { ":uid": uid, ":inv": rawRef }
            )
          : null;

        if (!existingReferral && inviterRow && !tombstone && !pairAlreadyClaimed && !reciprocalExisting) {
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
        nowSec,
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
      const payload = await buildUserBootstrapPayload(ctx.db, userRow, ctx.isAdmin, { nowSec });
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
          const rewardConfig = await resolveEffectiveReferralRewardConfig(ctx.db, inviterId, nowSec);

          if (rewardConfig.disabled || rewardConfig.effectiveReward <= 0) {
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

            // Step 12B: Credit inviter's resolved tier reward (3 AB Free / 6 AB Premium default, or active tier override)
            const referralRewardAmount = rewardConfig.effectiveReward;
            await creditTokens(
              ctx.db,
              {
                userId: inviterId,
                amount: referralRewardAmount,
                txType: "referral",
                refId: `referral:${inviterId}:${uid}`,
                description: `Referral reward for invitee ${uid}`,
                source: "referral_engine",
                nowSec,
              },
              { prefix: p, requireActiveUser: true, nowSec }
            );

            if (interruptStage === "after_credit_tokens") {
              throw new Error("REFERRAL_INTERRUPTED_AFTER_CREDIT_TOKENS");
            }

            // Step 12C: Record permanent anti-abuse pair + independent invitee hashes atomically
            // with ON CONFLICT(pair_hash) DO NOTHING + post-SELECT verification
            const pairHash = await computeSha256Hex(`${inviterId}:${uid}`);
            const inviteeHash = await computeSha256Hex(`INVITEE:${uid}`);
            await ctx.db.run(
              `INSERT INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
               SELECT pair_hash, claim_type, created_at
               FROM (
                 SELECT :ph AS pair_hash, 'pair' AS claim_type, :nowSec AS created_at
                 UNION ALL
                 SELECT :phInv AS pair_hash, 'invitee' AS claim_type, :nowSec AS created_at
               )
               WHERE ${buildDualUserFenceSql(":uid", ":inv", ":nowSec")}
               ON CONFLICT(pair_hash) DO NOTHING`,
              { ":ph": pairHash, ":phInv": inviteeHash, ":uid": uid, ":inv": inviterId, ":nowSec": nowSec }
            );
            const verifiedPairRows = await ctx.db.all(
              `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash IN (:ph, :phInv)`,
              { ":ph": pairHash, ":phInv": inviteeHash }
            );
            const verifiedSet = new Set((verifiedPairRows || []).map((r) => String(r.pair_hash)));
            if (!verifiedSet.has(pairHash) || !verifiedSet.has(inviteeHash)) {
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
      const statsRow = await ctx.db.get(
        `SELECT
           COALESCE(SUM(CASE WHEN amount > 0 AND status = 'completed' THEN amount ELSE 0 END), 0) AS total_earned,
           COALESCE(SUM(CASE WHEN amount < 0 AND status = 'completed' THEN ABS(amount) ELSE 0 END), 0) AS total_spent,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS transaction_count,
           COALESCE(SUM(CASE WHEN status = 'completed' AND tx_type IN ('referral_reward', 'referral', 'referral_tier') THEN 1 ELSE 0 END), 0) AS referral_count,
           COALESCE(SUM(CASE WHEN status = 'completed' AND tx_type IN ('daily_claim', 'daily_checkin') THEN 1 ELSE 0 END), 0) AS daily_count,
           COALESCE(SUM(CASE WHEN status = 'completed' AND tx_type = 'mission_reward' THEN 1 ELSE 0 END), 0) AS mission_count,
           COALESCE(SUM(CASE WHEN status = 'reversed' THEN 1 ELSE 0 END), 0) AS reversed_count
         FROM ${p}token_transactions
         WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const recentTxs = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, metadata, created_at, updated_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC LIMIT 20`,
        { ":uid": uid }
      );
      const mappedHistory = (recentTxs || []).map(serializeWalletTransactionRow);
      const totalEarned = Number(statsRow?.total_earned || 0);
      const totalSpent = Number(statsRow?.total_spent || 0);
      const transactionCount = Number(statsRow?.transaction_count || 0);
      const referralCount = Number(statsRow?.referral_count || 0);
      const dailyCount = Number(statsRow?.daily_count || 0);
      const missionCount = Number(statsRow?.mission_count || 0);
      const reversedCount = Number(statsRow?.reversed_count || 0);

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
        stats: {
          total_earned: totalEarned,
          total_spent: totalSpent,
          transaction_count: transactionCount,
          total_transactions: transactionCount,
          referral_count: referralCount,
          daily_count: dailyCount,
          mission_count: missionCount,
          reversed_count: reversedCount,
        },
        total_earned: totalEarned,
        total_spent: totalSpent,
        transaction_count: transactionCount,
        history: mappedHistory,
        recent_transactions: mappedHistory,
      });
    },

    async handleGetWalletHistory(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/history");
      const uid = String(ctx.user.id);
      const rawLimit = Number(ctx.query?.get("limit") || 20);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 20;
      const rawOffsetParam = ctx.query?.get("offset");
      const hasExplicitOffset = rawOffsetParam !== null && rawOffsetParam !== undefined && String(rawOffsetParam).trim() !== "";
      let offset = 0;
      let page = 1;
      if (hasExplicitOffset) {
        const parsedOffset = Number(rawOffsetParam);
        offset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;
        page = Math.floor(offset / limit) + 1;
      } else {
        const parsedPage = Number(ctx.query?.get("page") || 1);
        page = Number.isFinite(parsedPage) ? Math.max(1, Math.floor(parsedPage)) : 1;
        offset = (page - 1) * limit;
      }

      const rawTypeParam = ctx.query?.get("type");
      const typeFilter = rawTypeParam !== null && rawTypeParam !== undefined ? String(rawTypeParam).trim() : "";
      const rawStatusParam = ctx.query?.get("status");
      const statusFilter = rawStatusParam !== null && rawStatusParam !== undefined ? String(rawStatusParam).trim() : "";

      let whereClause = "WHERE user_id = :uid";
      const filterParams = { ":uid": uid };

      if (typeFilter) {
        if (typeFilter === "daily_claim") {
          whereClause += " AND tx_type IN ('daily_claim', 'daily_checkin')";
        } else if (typeFilter === "referral_reward") {
          whereClause += " AND tx_type IN ('referral_reward', 'referral', 'referral_tier')";
        } else {
          whereClause += " AND tx_type = :filterType";
          filterParams[":filterType"] = typeFilter;
        }
      }
      if (statusFilter) {
        whereClause += " AND status = :filterStatus";
        filterParams[":filterStatus"] = statusFilter;
      }

      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}token_transactions ${whereClause}`,
        filterParams
      );
      const rows = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, metadata, created_at, updated_at
         FROM ${p}token_transactions
         ${whereClause}
         ORDER BY id DESC
         LIMIT :lim OFFSET :off`,
        { ...filterParams, ":lim": limit, ":off": offset }
      );
      const mappedRows = (rows || []).map(serializeWalletTransactionRow);
      const total = Number(countRow?.cnt || 0);

      return ctx.json({
        status: "success",
        transactions: mappedRows,
        items: mappedRows,
        history: mappedRows,
        total,
        page,
        limit,
        offset,
        hasMore: offset + mappedRows.length < total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    },

    async handleGetWalletTransaction(ctx, rawTxId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/transaction/:id");
      const uid = String(ctx.user.id);
      const cleanId = String(rawTxId || "").trim();
      if (!cleanId || !/^\d+$/.test(cleanId)) {
        return ctx.json(
          { status: "error", code: "INVALID_TRANSACTION_ID", message: "Invalid transaction ID" },
          400
        );
      }
      const numericId = Number(cleanId);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        return ctx.json(
          { status: "error", code: "INVALID_TRANSACTION_ID", message: "Invalid transaction ID" },
          400
        );
      }

      const row = await ctx.db.get(
        `SELECT id, user_id, amount, tx_type, description, ref_id, status, source, metadata, created_at, updated_at
         FROM ${p}token_transactions
         WHERE id = :id AND user_id = :uid
         LIMIT 1`,
        { ":id": numericId, ":uid": uid }
      );
      if (!row) {
        return ctx.json(
          { status: "error", code: "TRANSACTION_NOT_FOUND", message: "Transaction not found" },
          404
        );
      }

      return ctx.json({
        status: "success",
        transaction: serializeWalletTransactionRow(row),
      });
    },

    async handleGetClaimStatus(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/claim");
      const uid = String(ctx.user.id);
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const claimDate = getTehranDateString(nowMs);
      const yesterdayDate = getPreviousCalendarDateString(claimDate);

      const existingStreak = await ctx.db.get(
        `SELECT streak_day, last_claim_date, cycle_count FROM ${p}daily_checkin_streaks WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      const effectiveStreakRewards = computeEffectiveDailyStreakRewards(isPremium);

      const claimedToday = Boolean(existingStreak && existingStreak.last_claim_date === claimDate);
      const effectiveStreakDay = !existingStreak
        ? 0
        : claimedToday
          ? Number(existingStreak.streak_day || 1)
          : existingStreak.last_claim_date === yesterdayDate
            ? Number(existingStreak.streak_day || 0)
            : 0;
      const nextDay = (effectiveStreakDay % 7) + 1;
      const rewardDayIndex = claimedToday
        ? Math.max(0, Math.min(6, effectiveStreakDay - 1))
        : nextDay - 1;
      const dailyReward = effectiveStreakRewards[rewardDayIndex];

      return ctx.json({
        status: "success",
        claimed_today: claimedToday,
        daily_reward: dailyReward,
        is_premium: isPremium,
        streak_day: effectiveStreakDay,
        cycle_count: Number(existingStreak?.cycle_count || 0),
        last_claim_date: existingStreak?.last_claim_date || null,
        claim_date: claimDate,
        streak_rewards: effectiveStreakRewards,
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
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      const effectiveStreakRewards = computeEffectiveDailyStreakRewards(isPremium);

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

      const baseReward = computeEffectiveRewardAmount(DAILY_CHECKIN_BASE_REWARD, isPremium);
      const totalReward = effectiveStreakRewards[Math.max(0, Math.min(6, nextStreakDay - 1))];
      const bonusReward = Math.max(0, totalReward - baseReward);

      const result = await claimDailyCheckin(
        ctx.db,
        {
          userId: uid,
          dayDate: claimDate,
          claimDate,
          baseReward,
          bonusReward,
          nowSec,
        },
        { prefix: p, nowSec }
      );

      const alreadyClaimed = Boolean(result.idempotent || result.alreadyClaimed);
      if (alreadyClaimed) {
        return ctx.json({
          status: "error",
          code: "ALREADY_CLAIMED",
          message: "Already claimed today",
          claimed: false,
          already_claimed: true,
          reward: 0,
          amount: 0,
          daily_reward: 0,
          base_reward: 0,
          bonus_reward: 0,
          is_premium: isPremium,
          balance: result.balance,
          newBalance: result.balance,
          new_balance: result.balance,
          new_tier: computeWalletTier(result.balance),
          seq: result.seq,
          streak_day: Number(result.streak?.streak_day ?? nextStreakDay),
          cycle_count: Number(result.streak?.cycle_count ?? existingStreak?.cycle_count ?? 0),
          claim_date: claimDate,
          streak_rewards: effectiveStreakRewards,
        });
      }

      return ctx.json({
        status: "success",
        claimed: true,
        already_claimed: false,
        reward: totalReward,
        amount: totalReward,
        daily_reward: totalReward,
        base_reward: baseReward,
        bonus_reward: bonusReward,
        is_premium: isPremium,
        balance: result.balance,
        newBalance: result.balance,
        new_balance: result.balance,
        new_tier: computeWalletTier(result.balance),
        seq: result.seq,
        streak_day: Number(result.streak?.streak_day ?? nextStreakDay),
        cycle_count: Number(result.streak?.cycle_count ?? existingStreak?.cycle_count ?? 0),
        claim_date: claimDate,
        streak_rewards: effectiveStreakRewards,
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

      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);

      // Authoritative server-side reward calculation: never trust client reward_amount
      const rewardAmount = computeEffectiveRewardAmount(missionDef.tokenAmount, isPremium);
      const missionName = missionDef.missionName || missionId;
      const rewardLabel = missionName;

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
          nowSec,
        },
        { prefix: p, nowSec }
      );

      const alreadyRewarded = Boolean(res.idempotent || res.alreadyRewarded);
      const isNewCompletion = !alreadyRewarded;
      const newBalance = Number(res.balance || 0);
      const newTier = computeWalletTier(newBalance);

      return ctx.json({
        status: "success",
        mission_id: missionId,
        mission_name: missionName,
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
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const stats = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN channel_verified = 1 AND COALESCE(status, 'active') = 'active' THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN rewarded = 1 AND COALESCE(status, 'active') = 'active' THEN 1 ELSE 0 END) AS rewarded,
           SUM(CASE WHEN rewarded = 0 AND COALESCE(status, 'active') = 'active' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'flagged' THEN 1 ELSE 0 END) AS flagged,
           SUM(CASE WHEN status = 'reversed' THEN 1 ELSE 0 END) AS reversed,
           MAX(created_at) AS last_referral_at
         FROM ${p}referrals
         WHERE inviter_id = :uid`,
        { ":uid": uid }
      );
      const earnedRow = await ctx.db.get(
        `SELECT MAX(0, COALESCE(SUM(amount), 0)) AS total_earned
         FROM ${p}token_transactions
         WHERE user_id = :uid
           AND status = 'completed'
           AND (tx_type = 'referral' OR tx_type = 'referral_reward' OR tx_type = 'referral_tier' OR tx_type LIKE 'referral_%')`,
        { ":uid": uid }
      );
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const rewardConfig = await resolveEffectiveReferralRewardConfig(ctx.db, uid, nowSec);
      const rewardPerInvite = rewardConfig.effectiveReward;
      const totalCount = Number(stats?.total || 0);
      const activeCount = Number(stats?.active || 0);
      const rewardedCount = Number(stats?.rewarded || 0);
      const pendingCount = Number(stats?.pending || 0);
      const flaggedCount = Number(stats?.flagged || 0);
      const reversedCount = Number(stats?.reversed || 0);
      const totalEarned = Number(earnedRow?.total_earned || 0);

      let lastReferralAt = null;
      if (stats?.last_referral_at !== null && stats?.last_referral_at !== undefined && stats?.last_referral_at !== "") {
        const tsSec = parseTimestampSec(stats.last_referral_at);
        lastReferralAt = tsSec !== null ? new Date(tsSec * 1000).toISOString() : String(stats.last_referral_at);
      }

      return ctx.json({
        status: "success",
        total: totalCount,
        active: activeCount,
        rewarded: rewardedCount,
        pending: pendingCount,
        flagged: flaggedCount,
        reversed: reversedCount,
        reward_per_invite: rewardPerInvite,
        total_earned: totalEarned,
        last_referral_at: lastReferralAt,
        tokens: bal.balance,
        level: computeReferralLevel(activeCount),
      });
    },

    async handleReferralHistory(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/history");
      const uid = String(ctx.user.id);
      const rawLimit = Number(ctx.query?.get("limit") || 20);
      const rawOffset = Number(ctx.query?.get("offset") || 0);
      const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
      const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}referrals WHERE inviter_id = :uid`,
        { ":uid": uid }
      );
      const total = Number(countRow?.cnt || 0);

      const rows = await ctx.db.all(
        `SELECT
           r.id,
           r.inviter_id,
           r.invitee_id,
           r.channel_verified,
           r.rewarded,
           r.status,
           r.source,
           r.campaign_id,
           r.metadata,
           r.created_at,
           r.updated_at,
           u.username AS invitee_username,
           u.first_name AS invitee_first_name
         FROM ${p}referrals r
         LEFT JOIN ${p}users u ON u.telegram_id = r.invitee_id
         WHERE r.inviter_id = :uid
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT :lim OFFSET :off`,
        { ":uid": uid, ":lim": limit, ":off": offset }
      );

      const referrals = (rows || []).map((r) => ({
        id: r.id,
        inviter_id: String(r.inviter_id),
        invitee_id: String(r.invitee_id),
        invitee_username: r.invitee_username || null,
        invitee_first_name: r.invitee_first_name || null,
        channel_verified: Number(r.channel_verified || 0) === 1,
        rewarded: Number(r.rewarded || 0) === 1,
        status: r.status || "active",
        source: r.source || "direct",
        campaign_id: r.campaign_id || null,
        metadata: safeParseJsonObject(r.metadata, {}),
        created_at: serializeIsoTimestamp(r.created_at),
        updated_at: serializeIsoTimestamp(r.updated_at),
      }));

      return ctx.json({
        status: "success",
        referrals,
        items: referrals,
        total,
        limit,
        offset,
        hasMore: offset + referrals.length < total,
      });
    },

    async handleReferralTokens(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/tokens");
      const uid = String(ctx.user.id);
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const history = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, metadata, created_at, updated_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC LIMIT 50`,
        { ":uid": uid }
      );
      const mappedHistory = (history || []).map(serializeWalletTransactionRow);
      return ctx.json({
        status: "success",
        balance: bal.balance,
        history: mappedHistory,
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
           AND status = 'active'
         ORDER BY created_at DESC, id DESC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        alerts: (rows || []).map(serializePriceAlertRow).filter(Boolean),
      });
    },

    async handleGetAlertQuota(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/alerts/quota");
      const uid = String(ctx.user.id);
      const rawTypeParam = ctx.query?.get("type");
      let requestedType = "price_alert";
      if (rawTypeParam !== null && rawTypeParam !== undefined && String(rawTypeParam).trim() !== "") {
        let decoded = String(rawTypeParam);
        try {
          decoded = decodeURIComponent(decoded);
        } catch {
          return ctx.json({ status: "error", code: "INVALID_ALERT_TYPE", message: "Invalid alert type" }, 400);
        }
        requestedType = decoded.trim();
        if (!ALLOWED_USER_ALERT_QUOTA_TYPES.has(requestedType)) {
          return ctx.json({ status: "error", code: "INVALID_ALERT_TYPE", message: "Invalid alert type" }, 400);
        }
      }

      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const todayStr = getTehranDateString(nowMs);
      const isPriceType = requestedType === "price_alert" || requestedType === "price_target";

      let cfgRow = null;
      if (isPriceType) {
        const cfgRows = await ctx.db.all(
          `SELECT alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day
           FROM ${p}alert_config
           WHERE alert_type IN ('price_alert', 'price_target')`
        );
        cfgRow =
          (cfgRows || []).find((r) => r.alert_type === "price_alert") ||
          (cfgRows || []).find((r) => r.alert_type === "price_target") ||
          null;
      } else {
        cfgRow = await ctx.db.get(
          `SELECT alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day
           FROM ${p}alert_config
           WHERE alert_type = :atype`,
          { ":atype": requestedType }
        );
      }

      const fallbackCfg = USER_ALERT_CONFIG_DEFAULTS[requestedType] || USER_ALERT_CONFIG_DEFAULTS.price_alert;
      const freePerDay = Number(
        cfgRow?.free_per_day !== undefined && cfgRow?.free_per_day !== null
          ? cfgRow.free_per_day
          : fallbackCfg.free_per_day
      );
      const rawPremiumFree =
        cfgRow?.premium_free_per_day !== undefined && cfgRow?.premium_free_per_day !== null
          ? Number(cfgRow.premium_free_per_day)
          : fallbackCfg.premium_free_per_day;
      const premiumFreePerDay = Number.isFinite(rawPremiumFree) && rawPremiumFree > 0 ? rawPremiumFree : freePerDay;
      const costPerExtra = Number(
        cfgRow?.cost_per_extra !== undefined && cfgRow?.cost_per_extra !== null
          ? cfgRow.cost_per_extra
          : fallbackCfg.cost_per_extra
      );
      const isEnabled =
        cfgRow?.is_enabled !== undefined && cfgRow?.is_enabled !== null
          ? Boolean(Number(cfgRow.is_enabled) === 1 || cfgRow.is_enabled === true)
          : fallbackCfg.is_enabled;

      const config = {
        alert_type: requestedType,
        is_enabled: isEnabled,
        free_per_day: freePerDay,
        premium_free_per_day: premiumFreePerDay,
        cost_per_extra: costPerExtra,
      };

      let usedToday = 0;
      if (isPriceType) {
        const quotaRows = await ctx.db.all(
          `SELECT alert_type, used_count
           FROM ${p}alert_quota
           WHERE user_id = :uid
             AND alert_type IN ('price_alert', 'price_target')
             AND quota_date = :dt`,
          { ":uid": uid, ":dt": todayStr }
        );
        usedToday = (quotaRows || []).reduce((acc, r) => acc + Math.max(0, Number(r?.used_count || 0)), 0);
      } else {
        const quotaRow = await ctx.db.get(
          `SELECT used_count
           FROM ${p}alert_quota
           WHERE user_id = :uid
             AND alert_type = :atype
             AND quota_date = :dt`,
          { ":uid": uid, ":atype": requestedType, ":dt": todayStr }
        );
        usedToday = Math.max(0, Number(quotaRow?.used_count || 0));
      }

      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      const effectiveFreePerDay = isPremium ? (config.premium_free_per_day || config.free_per_day) : config.free_per_day;
      const freeRemaining = Math.max(0, effectiveFreePerDay - usedToday);

      return ctx.json({
        status: "success",
        usedToday,
        freeRemaining,
        config,
      });
    },

    async handleCreateAlert(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/alerts");
      const uid = String(ctx.user.id);

      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json(
          { status: "error", code: "VALIDATION_ERROR", message: "Input should be a valid object" },
          422
        );
      }

      const rawSymbol = typeof body.symbol === "string" ? body.symbol.trim().toUpperCase() : "";
      if (!rawSymbol || rawSymbol.length > 20 || !/^[A-Z0-9]{2,20}$/.test(rawSymbol)) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid symbol. Must be 2-20 alphanumeric characters (A-Z, 0-9).",
          },
          422
        );
      }

      if (
        (typeof body.price !== "number" && typeof body.price !== "string") ||
        (typeof body.price === "string" && body.price.trim() === "")
      ) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid price. Must be a positive number between 0 and 1 trillion.",
          },
          422
        );
      }
      const price = Number(body.price);
      if (!Number.isFinite(price) || price <= 0 || price > 1e12) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid price. Must be a positive number between 0 and 1 trillion.",
          },
          422
        );
      }

      let direction = "above";
      if (body.direction !== undefined && body.direction !== null) {
        if (typeof body.direction !== "string") {
          return ctx.json(
            { status: "error", code: "VALIDATION_ERROR", message: 'Invalid direction. Must be "above" or "below".' },
            422
          );
        }
        direction = body.direction.trim().toLowerCase();
        if (direction !== "above" && direction !== "below") {
          return ctx.json(
            { status: "error", code: "VALIDATION_ERROR", message: 'Invalid direction. Must be "above" or "below".' },
            422
          );
        }
      }

      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      // Check alert quota & economy config (Tehran date + Batch 2D-1 price_alert priority with price_target fallback)
      const todayStr = getTehranDateString(nowMs);
      const cfgRows = await ctx.db.all(
        `SELECT alert_type, free_per_day, cost_per_extra, premium_free_per_day, is_enabled
         FROM ${p}alert_config
         WHERE alert_type IN ('price_alert', 'price_target')`
      );
      const cfg =
        (cfgRows || []).find((r) => r.alert_type === "price_alert") ||
        (cfgRows || []).find((r) => r.alert_type === "price_target") ||
        null;
      if (cfg && Number(cfg.is_enabled) === 0) {
        return ctx.json({ status: "error", code: "ALERTS_DISABLED", message: "Price alerts are temporarily disabled" }, 503);
      }

      const quotaRows = await ctx.db.all(
        `SELECT alert_type, used_count
         FROM ${p}alert_quota
         WHERE user_id = :uid
           AND alert_type IN ('price_alert', 'price_target')
           AND quota_date = :dt`,
        { ":uid": uid, ":dt": todayStr }
      );
      const targetQuotaAlertType =
        (quotaRows || []).find((r) => r.alert_type === "price_alert")?.alert_type ||
        (quotaRows || [])[0]?.alert_type ||
        "price_alert";

      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      const baseFreeLimit = Number(cfg?.free_per_day ?? 3);
      const rawPremiumLimit =
        cfg?.premium_free_per_day !== undefined && cfg?.premium_free_per_day !== null
          ? Number(cfg.premium_free_per_day)
          : 10;
      const effectivePremiumLimit =
        Number.isFinite(rawPremiumLimit) && rawPremiumLimit > 0 ? rawPremiumLimit : baseFreeLimit;
      const freeLimit = Math.max(0, isPremium ? effectivePremiumLimit : baseFreeLimit);
      const extraCost = Math.max(0, Number(cfg?.cost_per_extra ?? 5));

      // Step 1: Atomic Free-Slot Claim (M5-A race-condition fix + legacy price_target compatibility)
      let claimedFree = false;
      if (freeLimit > 0) {
        const claimRes = await ctx.db.run(
          `INSERT INTO ${p}alert_quota (user_id, alert_type, used_count, quota_date, created_at, updated_at)
           SELECT :uid, :atype, 1, :dt, :nowSec, :nowSec
           FROM (SELECT 1)
           WHERE COALESCE((
             SELECT SUM(used_count) FROM ${p}alert_quota
             WHERE user_id = :uid AND alert_type IN ('price_alert', 'price_target') AND quota_date = :dt
           ), 0) < :freeLimit
             AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
           ON CONFLICT(user_id, alert_type, quota_date) DO UPDATE SET
             used_count = ${p}alert_quota.used_count + 1,
             updated_at = :nowSec
           WHERE COALESCE((
             SELECT SUM(used_count) FROM ${p}alert_quota
             WHERE user_id = :uid AND alert_type IN ('price_alert', 'price_target') AND quota_date = :dt
           ), 0) < :freeLimit
             AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": uid, ":atype": targetQuotaAlertType, ":dt": todayStr, ":freeLimit": freeLimit, ":nowSec": nowSec }
        );
        claimedFree = Number(claimRes?.rowsAffected ?? claimRes?.changes ?? 0) > 0;
      }

      if (!claimedFree) {
        const fenceRow = await ctx.db.get(
          `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (!fenceRow) {
          return ctx.json(
            {
              status: "error",
              code: "PRICE_ALERT_CREATE_FENCED",
              message: "Alert creation blocked by active maintenance or account deletion",
            },
            503
          );
        }
      }

      async function releaseClaimedFreeSlot() {
        await ctx.db
          .run(
            `UPDATE ${p}alert_quota
             SET used_count = used_count - 1, updated_at = :nowSec
             WHERE user_id = :uid
               AND alert_type = :atype
               AND quota_date = :dt
               AND used_count > 0`,
            { ":uid": uid, ":atype": targetQuotaAlertType, ":dt": todayStr, ":nowSec": nowSec }
          )
          .catch(() => {});
      }

      // Server-only identifiers (never trust ctx.body.id or ctx.body.ref_id)
      const alertId = generateServerAlertId(nowMs);
      const alertRefId = buildServerAlertDebitRefId(uid, rawSymbol, price, direction, nowMs);

      let chargedTx = null;
      let debitedAmount = 0;

      // Step 2: Paid Debit Path BEFORE price_alerts mutation (M5-B exact amount capture)
      if (!claimedFree && extraCost > 0) {
        try {
          const debitRes = await debitTokens(
            ctx.db,
            {
              userId: uid,
              amount: extraCost,
              txType: "alert_fee",
              refId: alertRefId,
              description: `Extra price alert: ${rawSymbol} ${direction} ${price}`,
              source: "alert_economy",
              metadata: { symbol: rawSymbol, price, direction },
              nowSec,
            },
            { prefix: p, requireActiveUser: true, nowSec }
          );
          if (!debitRes?.ok || !debitRes?.transaction?.id) {
            return ctx.json(
              {
                status: "error",
                code: "INSUFFICIENT_BALANCE",
                message: debitRes?.error === "INSUFFICIENT_BALANCE" ? "Insufficient AB balance for extra alert" : "Payment failed",
                required_tokens: extraCost,
                balance: Number(debitRes?.balance ?? 0),
              },
              402
            );
          }
          chargedTx = debitRes.transaction;
          debitedAmount = Math.abs(Number(chargedTx.amount || extraCost));
        } catch (err) {
          const errMsg = String(err?.message || "");
          if (errMsg.includes("INSUFFICIENT_BALANCE")) {
            return ctx.json({ status: "error", code: "INSUFFICIENT_BALANCE", message: "Insufficient AB balance for extra alert" }, 402);
          }
          if (errMsg.includes("LEDGER_MAINTENANCE_LOCKED")) {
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
      }

      async function refundOrPersistPending(reasonCode, reasonDesc) {
        if (!chargedTx?.id || debitedAmount <= 0) return { refunded: false, pendingSaved: false };
        const refundRefId = `${alertRefId}_refund`;
        try {
          await refundTransaction(
            ctx.db,
            {
              originalTxId: chargedTx.id,
              userId: uid,
              reason: reasonDesc,
              refId: refundRefId,
              source: "alert",
              metadata: {
                reason: reasonCode,
                symbol: rawSymbol,
                price,
                direction,
                debited_amount: debitedAmount,
              },
              nowSec,
            },
            { prefix: p, nowSec }
          );
          return { refunded: true, pendingSaved: false };
        } catch {
          const persistRes = await persistFailedRefundRecord(ctx.db, {
            userId: uid,
            amount: debitedAmount,
            refundRefId,
            originalRefId: alertRefId,
            source: "alert",
            description: reasonDesc,
            metadata: {
              reason: reasonCode,
              symbol: rawSymbol,
              price,
              direction,
              debited_amount: debitedAmount,
              originalTxId: chargedTx.id,
            },
            nowSec,
          });
          return {
            refunded: false,
            pendingSaved: Boolean(persistRes?.persisted),
            ...(persistRes?.ok ? {} : { pendingError: persistRes?.errorCode || "PENDING_REFUND_PERSIST_FAILED" }),
          };
        }
      }

      let finalAlertRow = null;
      let reactivated = false;
      try {
        // Step 3: Atomic Upsert + Reactivation on idx_price_alerts_dedup_unique (WHERE status = 'active')
        const upsertRes = await ctx.db.run(
          `INSERT INTO ${p}price_alerts
             (id, user_id, symbol, price, direction, status, created_at, triggered_at, last_price, last_checked_at, last_trigger_price, trigger_ref, updated_at)
           SELECT
             :id, :uid, :sym, :pr, :dir, 'active', :nowSec, NULL, NULL, NULL, NULL, NULL, :nowSec
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
           ON CONFLICT(user_id, symbol, price, direction) WHERE status = 'active' DO UPDATE SET
             status = 'active',
             triggered_at = NULL,
             created_at = :nowSec,
             last_price = NULL,
             last_checked_at = NULL,
             last_trigger_price = NULL,
             trigger_ref = NULL,
             updated_at = :nowSec
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":id": alertId, ":uid": uid, ":sym": rawSymbol, ":pr": price, ":dir": direction, ":nowSec": nowSec }
        );
        if (Number(upsertRes?.rowsAffected ?? upsertRes?.changes ?? 0) === 0) {
          throw new Error("PRICE_ALERT_CREATE_FENCED: Alert creation blocked by active maintenance or account deletion");
        }

        finalAlertRow = await ctx.db.get(
          `SELECT id, user_id, symbol, price, direction, status, created_at, triggered_at
           FROM ${p}price_alerts
           WHERE user_id = :uid AND symbol = :sym AND price = :pr AND direction = :dir AND status = 'active'
           LIMIT 1`,
          { ":uid": uid, ":sym": rawSymbol, ":pr": price, ":dir": direction }
        );
        if (!finalAlertRow) {
          throw new Error("PRICE_ALERT_READBACK_FAILED: Active price alert not found after upsert");
        }

        reactivated = String(finalAlertRow.id) !== String(alertId);

        if (!reactivated && !claimedFree) {
          // Paid path quota accounting after confirmed creation
          await ctx.db
            .run(
              `INSERT INTO ${p}alert_quota (user_id, alert_type, used_count, quota_date, created_at, updated_at)
               SELECT :uid, :atype, 1, :dt, :nowSec, :nowSec
               FROM (SELECT 1)
               WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
               ON CONFLICT(user_id, alert_type, quota_date) DO UPDATE SET
                 used_count = ${p}alert_quota.used_count + 1,
                 updated_at = :nowSec
               WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
              { ":uid": uid, ":atype": targetQuotaAlertType, ":dt": todayStr, ":nowSec": nowSec }
            )
            .catch(() => {});
        } else if (reactivated && claimedFree) {
          // Reactivation must not consume quota
          await releaseClaimedFreeSlot();
        } else if (reactivated && !claimedFree && debitedAmount > 0 && chargedTx?.id) {
          // Concurrent paid reactivation -> immediate idempotent refund (with pending_refunds fallback)
          await refundOrPersistPending(
            "alert_reactivated_concurrent",
            `Refund: alert reactivated — concurrent paid request (${rawSymbol} ${direction} ${price})`
          );
        }
      } catch (err) {
        if (debitedAmount > 0 && chargedTx?.id) {
          await refundOrPersistPending(
            "alert_create_failure",
            `Refund: alert creation failed (${rawSymbol} ${direction} ${price})`
          );
        }
        if (claimedFree) {
          await releaseClaimedFreeSlot();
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

      const serialized = serializePriceAlertRow(finalAlertRow);
      return ctx.json({
        status: "success",
        alert: {
          ...serialized,
          reactivated,
        },
        reactivated,
        charged_tokens: !reactivated && chargedTx ? debitedAmount : 0,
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

    async handleListAllTickets(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/tickets/all");
      const canViewAsAdmin = Boolean(
        ctx.isAdmin &&
          (ctx.isSuperAdmin ||
            (typeof ctx.hasPermission === "function" && ctx.hasPermission("tickets.view")))
      );
      if (!canViewAsAdmin) {
        return ctx.json(
          {
            status: "error",
            code: "FORBIDDEN_ADMIN_ONLY",
            message: "Administrator permission 'tickets.view' required",
          },
          403
        );
      }

      const tickets = await ctx.db.all(
        `SELECT * FROM ${p}tickets ORDER BY created_at DESC, id DESC`
      );
      const result = [];
      for (const t of tickets || []) {
        const rawReplies = await ctx.db.all(
          `SELECT id, ticket_id, sender_type, sender_id, message, created_at
           FROM ${p}ticket_replies
           WHERE ticket_id = :tid
           ORDER BY created_at ASC, id ASC`,
          { ":tid": String(t.id) }
        );
        const replies = (rawReplies || []).map((r) => {
          const senderType = String(r.sender_type || "user").trim().toLowerCase() === "admin" ? "admin" : "user";
          return {
            id: r.id,
            ticket_id: String(r.ticket_id),
            sender_type: senderType,
            sender_id: r.sender_id !== undefined && r.sender_id !== null ? String(r.sender_id) : null,
            from: senderType,
            message: String(r.message ?? ""),
            created_at: r.created_at,
            at: formatEpochIso(r.created_at) ?? r.created_at,
          };
        });
        result.push({
          ...t,
          id: String(t.id),
          user_id: String(t.user_id),
          replies,
        });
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
      const rawVersionParam = ctx.query?.get("version");
      let requestedVersion = null;
      if (rawVersionParam !== null && rawVersionParam !== undefined && String(rawVersionParam).trim() !== "") {
        const cleanVer = String(rawVersionParam).trim();
        if (!/^-?\d+$/.test(cleanVer) || !Number.isSafeInteger(Number(cleanVer))) {
          return ctx.json(
            {
              status: "error",
              code: "VALIDATION_ERROR",
              detail: [
                {
                  loc: ["query", "version"],
                  type: "int_parsing",
                  msg: "Input should be a valid integer",
                },
              ],
            },
            422
          );
        }
        requestedVersion = Number(cleanVer);
      }

      const nowMs = resolveCurrentMs(ctx);
      const todayStr = getTehranDateString(nowMs);
      const todayStartSec = getTehranDateStartEpochSec(todayStr);

      const rawPage = Number(ctx.query?.get("page") || 1);
      const rawLimit = Number(ctx.query?.get("limit") || 20);
      const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
      const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
      const offset = (page - 1) * limit;

      const statsRow = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN COALESCE(featured, 0) = 1 THEN 1 ELSE 0 END) AS featured_count,
           SUM(CASE WHEN COALESCE(featured, 0) = 0 THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN created_at >= :todayStart THEN 1 ELSE 0 END) AS today_count
         FROM ${p}analyses`,
        { ":todayStart": todayStartSec }
      );
      const allMetaRows = await ctx.db.all(
        `SELECT id, COALESCE(featured, 0) AS featured, COALESCE(updated_at, 0) AS updated_at, COALESCE(created_at, 0) AS created_at
         FROM ${p}analyses
         ORDER BY id ASC`
      );

      const totalCount = Number(statsRow?.total || 0);
      const featuredCount = Number(statsRow?.featured_count || 0);
      const activeCount = Number(statsRow?.active_count || 0);
      const todayCount = Number(statsRow?.today_count || 0);

      const stats = {
        total: totalCount,
        featured: featuredCount,
        active: activeCount,
        today: todayCount,
      };

      const featuredRows = await ctx.db.all(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses
         WHERE COALESCE(featured, 0) = 1
         ORDER BY created_at DESC, id DESC
         LIMIT 5`
      );
      const featured = (featuredRows || []).map(serializeAnalysisRow);

      let latestVersion = 0;
      if (totalCount > 0 && Array.isArray(allMetaRows) && allMetaRows.length > 0) {
        const fingerprint = `${totalCount}:${featuredCount}:${allMetaRows
          .map((r) => `${r.id}|${r.featured}|${r.updated_at}|${r.created_at}`)
          .join(",")}`;
        let h = 5381;
        for (let i = 0; i < fingerprint.length; i++) {
          h = ((h << 5) + h + fingerprint.charCodeAt(i)) | 0;
        }
        latestVersion = (h >>> 0) || 1;
      }

      if (requestedVersion !== null && requestedVersion === latestVersion) {
        return ctx.json({
          status: "success",
          unchanged: true,
          version: latestVersion,
          featured,
          stats,
          analyses: null,
          pagination: null,
        });
      }

      const rows = await ctx.db.all(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses
         WHERE COALESCE(featured, 0) = 0
         ORDER BY created_at DESC, id DESC
         LIMIT :lim OFFSET :off`,
        { ":lim": limit, ":off": offset }
      );
      const serialized = (rows || []).map(serializeAnalysisRow);

      return ctx.json({
        status: "success",
        unchanged: false,
        version: latestVersion,
        featured,
        stats,
        analyses: serialized,
        pagination: {
          page,
          limit,
          total: activeCount,
          hasMore: offset + serialized.length < activeCount,
        },
      });
    },

    async handleCreateAnalysis(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/analyses");
      const body = ctx.body || {};
      const coin = String(body.coin || "").trim().toUpperCase();
      const text = String(body.text ?? body.content ?? "").trim();
      if (!coin || coin.length > 16 || !text || text.length > 50000) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "coin (1..16) and text (1..50000) are required" }, 400);
      }
      const safeImg = sanitizeSafeImageUrl(body.image);
      if (safeImg === null) {
        return ctx.json({ status: "error", code: "INVALID_IMAGE_URL", message: "Invalid image URL scheme" }, 400);
      }
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const id = body.id ? String(body.id).trim() : `an_${nowMs}`;
      const authorId = String(ctx.user.id);
      const wantFeatured = body.featured === true || Number(body.featured) === 1;
      const forceFeatured = body.force_featured === true || Number(body.force_featured) === 1;
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      if (wantFeatured) {
        const featCountRow = await ctx.db.get(
          `SELECT COUNT(*) AS cnt FROM ${p}analyses WHERE COALESCE(featured, 0) = 1`
        );
        const featCount = Number(featCountRow?.cnt || 0);
        if (featCount >= 5 && !forceFeatured) {
          return ctx.json({
            status: "FEATURED_LIMIT_REACHED",
            count: featCount,
            max: 5,
          });
        }
        if (featCount >= 5 && forceFeatured) {
          await ctx.db.run(
            `UPDATE ${p}analyses
             SET featured = 0, updated_at = :nowSec
             WHERE id = (
               SELECT id FROM ${p}analyses
               WHERE COALESCE(featured, 0) = 1
               ORDER BY created_at ASC, id ASC
               LIMIT 1
             )`,
            { ":nowSec": nowSec }
          );
        }
      }

      const isFeatured = wantFeatured ? 1 : 0;
      const title = String(body.title || `${coin} Analysis`).trim();
      await ctx.db.run(
        `INSERT INTO ${p}analyses (id, coin, timeframe, image, text, title, support_level, current_price, resistance_level, featured, category, author, author_id, created_at, updated_at)
         VALUES (:id, :coin, :tf, :img, :txt, :title, :sup, :cur, :res, :feat, :cat, :author, :aid, :nowSec, :nowSec)`,
        {
          ":id": id,
          ":coin": coin,
          ":tf": String(body.timeframe || "4H").trim(),
          ":img": safeImg,
          ":txt": text,
          ":title": title,
          ":sup": String(body.support_level || "").trim(),
          ":cur": String(body.current_price || "").trim(),
          ":res": String(body.resistance_level || "").trim(),
          ":feat": isFeatured,
          ":cat": String(body.category || "crypto").trim(),
          ":author": String(body.author || ctx.user.username || "Admin").trim(),
          ":aid": authorId,
          ":nowSec": nowSec,
        }
      );

      // Record broadcast notification job for new analysis
      const snippet = text.length > 100 ? `${text.slice(0, 100)}...` : text;
      await ctx.db
        .run(
          `INSERT INTO ${p}notification_broadcasts
             (admin_id, title, message, category, priority, channel, status, metadata, created_at)
           VALUES (:aid, :title, :msg, 'analysis', 'medium', 'both', 'pending', :meta, :nowSec)`,
          {
            ":aid": authorId,
            ":title": `📊 تحلیل جدید: ${coin}`,
            ":msg": snippet,
            ":meta": JSON.stringify({ coin, analysisId: id }),
            ":nowSec": nowSec,
          }
        )
        .catch(() => null);

      const created = await ctx.db.get(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses WHERE id = :id`,
        { ":id": id }
      );
      const serialized = serializeAnalysisRow(created);

      const todayStr = getTehranDateString(nowMs);
      const todayStartSec = getTehranDateStartEpochSec(todayStr);
      const statsRow = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN COALESCE(featured, 0) = 1 THEN 1 ELSE 0 END) AS featured_count,
           SUM(CASE WHEN COALESCE(featured, 0) = 0 THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN created_at >= :todayStart THEN 1 ELSE 0 END) AS today_count
         FROM ${p}analyses`,
        { ":todayStart": todayStartSec }
      );
      const allMetaRows = await ctx.db.all(
        `SELECT id, COALESCE(featured, 0) AS featured, COALESCE(updated_at, 0) AS updated_at, COALESCE(created_at, 0) AS created_at
         FROM ${p}analyses ORDER BY id ASC`
      );
      const totalCount = Number(statsRow?.total || 0);
      const featuredCount = Number(statsRow?.featured_count || 0);
      let latestVersion = 0;
      if (totalCount > 0 && Array.isArray(allMetaRows) && allMetaRows.length > 0) {
        const fingerprint = `${totalCount}:${featuredCount}:${allMetaRows
          .map((r) => `${r.id}|${r.featured}|${r.updated_at}|${r.created_at}`)
          .join(",")}`;
        let h = 5381;
        for (let i = 0; i < fingerprint.length; i++) {
          h = ((h << 5) + h + fingerprint.charCodeAt(i)) | 0;
        }
        latestVersion = (h >>> 0) || 1;
      }
      const featuredRows = await ctx.db.all(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses WHERE COALESCE(featured, 0) = 1 ORDER BY created_at DESC, id DESC LIMIT 5`
      );
      return ctx.json({
        status: "success",
        analysis: serialized,
        version: latestVersion,
        stats: {
          total: totalCount,
          featured: featuredCount,
          active: Number(statsRow?.active_count || 0),
          today: Number(statsRow?.today_count || 0),
        },
        featured: (featuredRows || []).map(serializeAnalysisRow),
      });
    },

    async handleUpdateAnalysis(ctx, analysisId) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/analyses/:id");
      const cleanId = String(analysisId || "").trim();
      if (!cleanId) {
        return ctx.json({ status: "error", code: "MISSING_ANALYSIS_ID", message: "Analysis ID is required" }, 400);
      }
      const existing = await ctx.db.get(
        `SELECT * FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "ANALYSIS_NOT_FOUND", message: "Analysis not found" }, 404);
      }

      const body = ctx.body || {};
      const coin = body.coin !== undefined ? String(body.coin || "").trim().toUpperCase() : String(existing.coin || "").toUpperCase();
      const text = (body.text !== undefined || body.content !== undefined)
        ? String(body.text ?? body.content ?? "").trim()
        : String(existing.text || "");
      if (!coin || coin.length > 16 || !text || text.length > 50000) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "coin (1..16) and text (1..50000) are required" }, 400);
      }
      const safeImg = body.image !== undefined ? sanitizeSafeImageUrl(body.image) : existing.image || "";
      if (safeImg === null) {
        return ctx.json({ status: "error", code: "INVALID_IMAGE_URL", message: "Invalid image URL scheme" }, 400);
      }

      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const wasFeatured = Number(existing.featured || 0) === 1;
      const wantFeatured = body.featured !== undefined
        ? (body.featured === true || Number(body.featured) === 1)
        : wasFeatured;
      const forceFeatured = body.force_featured === true || Number(body.force_featured) === 1;

      if (wantFeatured && !wasFeatured) {
        const featCountRow = await ctx.db.get(
          `SELECT COUNT(*) AS cnt FROM ${p}analyses WHERE COALESCE(featured, 0) = 1 AND id != :id`,
          { ":id": cleanId }
        );
        const featCount = Number(featCountRow?.cnt || 0);
        if (featCount >= 5 && !forceFeatured) {
          return ctx.json({
            status: "FEATURED_LIMIT_REACHED",
            count: featCount,
            max: 5,
          });
        }
        if (featCount >= 5 && forceFeatured) {
          await ctx.db.run(
            `UPDATE ${p}analyses
             SET featured = 0, updated_at = :nowSec
             WHERE id = (
               SELECT id FROM ${p}analyses
               WHERE COALESCE(featured, 0) = 1 AND id != :id
               ORDER BY created_at ASC, id ASC
               LIMIT 1
             )`,
            { ":id": cleanId, ":nowSec": nowSec }
          );
        }
      }

      await ctx.db.run(
        `UPDATE ${p}analyses
         SET coin = :coin,
             timeframe = :tf,
             image = :img,
             text = :txt,
             title = :title,
             support_level = :sup,
             current_price = :cur,
             resistance_level = :res,
             featured = :feat,
             category = :cat,
             author = :author,
             updated_at = :nowSec
         WHERE id = :id`,
        {
          ":id": cleanId,
          ":coin": coin,
          ":tf": body.timeframe !== undefined ? String(body.timeframe || "4H").trim() : String(existing.timeframe || "4H"),
          ":img": safeImg,
          ":txt": text,
          ":title": body.title !== undefined ? String(body.title || `${coin} Analysis`).trim() : String(existing.title || `${coin} Analysis`),
          ":sup": body.support_level !== undefined ? String(body.support_level || "").trim() : String(existing.support_level || ""),
          ":cur": body.current_price !== undefined ? String(body.current_price || "").trim() : String(existing.current_price || ""),
          ":res": body.resistance_level !== undefined ? String(body.resistance_level || "").trim() : String(existing.resistance_level || ""),
          ":feat": wantFeatured ? 1 : 0,
          ":cat": body.category !== undefined ? String(body.category || "crypto").trim() : String(existing.category || "crypto"),
          ":author": body.author !== undefined ? String(body.author || "Admin").trim() : String(existing.author || "Admin"),
          ":nowSec": nowSec,
        }
      );

      const updated = await ctx.db.get(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );
      const serialized = serializeAnalysisRow(updated);

      const todayStr = getTehranDateString(nowMs);
      const todayStartSec = getTehranDateStartEpochSec(todayStr);
      const statsRow = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN COALESCE(featured, 0) = 1 THEN 1 ELSE 0 END) AS featured_count,
           SUM(CASE WHEN COALESCE(featured, 0) = 0 THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN created_at >= :todayStart THEN 1 ELSE 0 END) AS today_count
         FROM ${p}analyses`,
        { ":todayStart": todayStartSec }
      );
      const allMetaRows = await ctx.db.all(
        `SELECT id, COALESCE(featured, 0) AS featured, COALESCE(updated_at, 0) AS updated_at, COALESCE(created_at, 0) AS created_at
         FROM ${p}analyses ORDER BY id ASC`
      );
      const totalCount = Number(statsRow?.total || 0);
      const featuredCount = Number(statsRow?.featured_count || 0);
      let latestVersion = 0;
      if (totalCount > 0 && Array.isArray(allMetaRows) && allMetaRows.length > 0) {
        const fingerprint = `${totalCount}:${featuredCount}:${allMetaRows
          .map((r) => `${r.id}|${r.featured}|${r.updated_at}|${r.created_at}`)
          .join(",")}`;
        let h = 5381;
        for (let i = 0; i < fingerprint.length; i++) {
          h = ((h << 5) + h + fingerprint.charCodeAt(i)) | 0;
        }
        latestVersion = (h >>> 0) || 1;
      }
      const featuredRows = await ctx.db.all(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses WHERE COALESCE(featured, 0) = 1 ORDER BY created_at DESC, id DESC LIMIT 5`
      );

      return ctx.json({
        status: "success",
        analysis: serialized,
        version: latestVersion,
        stats: {
          total: totalCount,
          featured: featuredCount,
          active: Number(statsRow?.active_count || 0),
          today: Number(statsRow?.today_count || 0),
        },
        featured: (featuredRows || []).map(serializeAnalysisRow),
      });
    },

    async handleDeleteAnalysis(ctx, analysisId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/analyses/:id");
      const cleanId = String(analysisId || "").trim();
      if (!cleanId) {
        return ctx.json({ status: "error", code: "MISSING_ANALYSIS_ID", message: "Analysis ID is required" }, 400);
      }
      const existing = await ctx.db.get(
        `SELECT id FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );
      if (!existing) {
        return ctx.json({ status: "error", code: "ANALYSIS_NOT_FOUND", message: "Analysis not found" }, 404);
      }
      await ctx.db.run(
        `DELETE FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );

      const nowMs = resolveCurrentMs(ctx);
      const todayStr = getTehranDateString(nowMs);
      const todayStartSec = getTehranDateStartEpochSec(todayStr);
      const statsRow = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN COALESCE(featured, 0) = 1 THEN 1 ELSE 0 END) AS featured_count,
           SUM(CASE WHEN COALESCE(featured, 0) = 0 THEN 1 ELSE 0 END) AS active_count,
           SUM(CASE WHEN created_at >= :todayStart THEN 1 ELSE 0 END) AS today_count
         FROM ${p}analyses`,
        { ":todayStart": todayStartSec }
      );
      const allMetaRows = await ctx.db.all(
        `SELECT id, COALESCE(featured, 0) AS featured, COALESCE(updated_at, 0) AS updated_at, COALESCE(created_at, 0) AS created_at
         FROM ${p}analyses ORDER BY id ASC`
      );
      const totalCount = Number(statsRow?.total || 0);
      const featuredCount = Number(statsRow?.featured_count || 0);
      let latestVersion = 0;
      if (totalCount > 0 && Array.isArray(allMetaRows) && allMetaRows.length > 0) {
        const fingerprint = `${totalCount}:${featuredCount}:${allMetaRows
          .map((r) => `${r.id}|${r.featured}|${r.updated_at}|${r.created_at}`)
          .join(",")}`;
        let h = 5381;
        for (let i = 0; i < fingerprint.length; i++) {
          h = ((h << 5) + h + fingerprint.charCodeAt(i)) | 0;
        }
        latestVersion = (h >>> 0) || 1;
      }
      const featuredRows = await ctx.db.all(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses WHERE COALESCE(featured, 0) = 1 ORDER BY created_at DESC, id DESC LIMIT 5`
      );

      return ctx.json({
        status: "success",
        analysis: null,
        deleted: true,
        id: cleanId,
        version: latestVersion,
        stats: {
          total: totalCount,
          featured: featuredCount,
          active: Number(statsRow?.active_count || 0),
          today: Number(statsRow?.today_count || 0),
        },
        featured: (featuredRows || []).map(serializeAnalysisRow),
      });
    },

    async handleGetAnalysisDetail(ctx, analysisId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/analyses/:id");
      const cleanId = String(analysisId || "").trim();
      if (!cleanId) {
        return ctx.json({ status: "error", code: "MISSING_ANALYSIS_ID", message: "Analysis ID is required" }, 400);
      }
      const row = await ctx.db.get(
        `SELECT id, coin, timeframe, image, text, title, support_level, current_price,
                resistance_level, views_count, featured, category, author, created_at, updated_at
         FROM ${p}analyses WHERE id = :id`,
        { ":id": cleanId }
      );
      if (!row) {
        return ctx.json({ status: "error", code: "ANALYSIS_NOT_FOUND", message: "Analysis not found" }, 404);
      }
      // Step D (ANVIEW-SPAM): GET /api/analyses/:id is strictly read-only for views_count.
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
      return ctx.json({ status: "success", analysis: serializeAnalysisRow(row) });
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

      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const uid = ctx.user?.id ? String(ctx.user.id) : null;

      if (uid) {
        const dedupId = `an_view:${uid}:${cleanId}`;
        const existingView = await ctx.db.get(
          `SELECT sections, updated_at FROM ${p}app_content WHERE id = :did`,
          { ":did": dedupId }
        );
        if (existingView) {
          let viewedAtSec = parseTimestampSec(existingView.updated_at);
          const parsedSec = safeParseJsonObject(existingView.sections, {});
          if (Number.isFinite(Number(parsedSec.viewed_at))) {
            viewedAtSec = Math.floor(Number(parsedSec.viewed_at));
          }
          if (viewedAtSec !== null && nowSec - viewedAtSec < 86400) {
            const weekStartStr = getTehranWeekStart(getTehranDateString(nowMs));
            await privilegedGateway.recordMissionActionEvidence({
              userId: uid,
              missionId: "read_analysis",
              targetId: String(row.id),
              periodKey: `weekly:${weekStartStr}`,
              nowSec,
            });
            return ctx.json({
              status: "success",
              id: String(row.id),
              views: Number(row.views_count || 0),
              views_count: Number(row.views_count || 0),
              already_viewed: true,
            });
          }
        }

        await ctx.db.run(
          `INSERT INTO ${p}app_content (id, title, version, sections, updated_at)
           VALUES (:did, 'VIEWED', '1', :sec, :nowSec)
           ON CONFLICT(id) DO UPDATE SET
             sections = :sec,
             updated_at = :nowSec`,
          {
            ":did": dedupId,
            ":sec": JSON.stringify({ viewed_at: nowSec, user_id: uid, analysis_id: cleanId }),
            ":nowSec": nowSec,
          }
        );
      }

      await ctx.db.run(
        `UPDATE ${p}analyses SET views_count = COALESCE(views_count, 0) + 1 WHERE id = :id`,
        { ":id": cleanId }
      );
      if (uid) {
        const weekStartStr = getTehranWeekStart(getTehranDateString(nowMs));
        await privilegedGateway.recordMissionActionEvidence({
          userId: uid,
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
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const rows = await ctx.db.all(
        `SELECT c.*,
           (SELECT COUNT(*) FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id) AS registration_count,
           (SELECT r.registered_at FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id AND r.telegram_id = :uid LIMIT 1) AS user_registered_at
         FROM ${p}promo_campaigns c
         WHERE c.status IN ('PUBLISHED', 'STOPPED')
         ORDER BY c.starts_at DESC, c.created_at DESC`,
        { ":uid": uid }
      );
      const priority = { ACTIVE: 0, UPCOMING: 1, ENDED: 2, STOPPED: 3 };
      const mapped = (rows || []).map((r) => {
        const effectiveStatus = computeCampaignEffectiveStatus(r, nowSec);
        const isRegistered = r.user_registered_at !== null && r.user_registered_at !== undefined;
        return {
          id: r.id,
          title_fa: r.title_fa,
          title_en: r.title_en,
          summary_fa: r.summary_fa || "",
          summary_en: r.summary_en || "",
          body_fa: r.body_fa || "",
          body_en: r.body_en || "",
          image_url: r.image_url || null,
          registration_url: r.registration_url || null,
          starts_at: r.starts_at,
          ends_at: r.ends_at ?? null,
          status: r.status,
          effective_status: effectiveStatus,
          registration_count: Number(r.registration_count || 0),
          registered: isRegistered,
          is_registered: isRegistered,
          registered_at: isRegistered ? r.user_registered_at : null,
          created_at: r.created_at,
          updated_at: r.updated_at,
        };
      });
      mapped.sort((a, b) => {
        const pa = priority[a.effective_status] ?? 9;
        const pb = priority[b.effective_status] ?? 9;
        if (pa !== pb) return pa - pb;
        return (parseTimestampSec(b.starts_at) || 0) - (parseTimestampSec(a.starts_at) || 0);
      });
      return ctx.json({
        status: "ok",
        ok: true,
        campaigns: mapped,
        items: mapped,
      });
    },

    async handleGetCampaignDetail(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/campaigns/:id");
      const uid = String(ctx.user.id);
      const cleanId = String(campaignId || "").trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanId)) {
        return ctx.json({ status: "error", code: "INVALID_CAMPAIGN_ID", message: "Invalid campaign ID" }, 400);
      }
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const r = await ctx.db.get(
        `SELECT c.*,
           (SELECT COUNT(*) FROM ${p}promo_campaign_registrations reg WHERE reg.campaign_id = c.id) AS registration_count,
           (SELECT reg.registered_at FROM ${p}promo_campaign_registrations reg WHERE reg.campaign_id = c.id AND reg.telegram_id = :uid LIMIT 1) AS user_registered_at
         FROM ${p}promo_campaigns c
         WHERE c.id = :cid AND c.status IN ('PUBLISHED', 'STOPPED')`,
        { ":cid": cleanId, ":uid": uid }
      );
      if (!r) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      const effectiveStatus = computeCampaignEffectiveStatus(r, nowSec);
      const isRegistered = r.user_registered_at !== null && r.user_registered_at !== undefined;
      return ctx.json({
        status: "ok",
        ok: true,
        campaign: {
          id: r.id,
          title_fa: r.title_fa,
          title_en: r.title_en,
          summary_fa: r.summary_fa || "",
          summary_en: r.summary_en || "",
          body_fa: r.body_fa || "",
          body_en: r.body_en || "",
          image_url: r.image_url || null,
          registration_url: r.registration_url || null,
          starts_at: r.starts_at,
          ends_at: r.ends_at ?? null,
          status: r.status,
          effective_status: effectiveStatus,
          registration_count: Number(r.registration_count || 0),
          registered: isRegistered,
          is_registered: isRegistered,
          registered_at: isRegistered ? r.user_registered_at : null,
          created_at: r.created_at,
          updated_at: r.updated_at,
        },
      });
    },

    async handleRegisterCampaign(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/campaigns/:id/register");
      const uid = String(ctx.user.id);
      const cleanId = String(campaignId || "").trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanId)) {
        return ctx.json({ status: "error", code: "INVALID_CAMPAIGN_ID", message: "Invalid campaign ID" }, 400);
      }
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const camp = await ctx.db.get(
        `SELECT * FROM ${p}promo_campaigns WHERE id = :cid`,
        { ":cid": cleanId }
      );
      if (!camp || camp.status === "DELETED" || camp.status === "DRAFT") {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      const effectiveStatus = computeCampaignEffectiveStatus(camp, nowSec);
      if (effectiveStatus === "STOPPED") {
        return ctx.json({ status: "error", code: "CAMPAIGN_STOPPED", message: "Campaign registration is closed" }, 409);
      }
      if (effectiveStatus === "UPCOMING") {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_STARTED", message: "Campaign has not started yet" }, 409);
      }
      if (effectiveStatus === "ENDED") {
        return ctx.json({ status: "error", code: "CAMPAIGN_ENDED", message: "Campaign has ended" }, 409);
      }

      const existing = await ctx.db.get(
        `SELECT id, registered_at FROM ${p}promo_campaign_registrations
         WHERE campaign_id = :cid AND telegram_id = :uid`,
        { ":cid": camp.id, ":uid": uid }
      );
      if (existing) {
        return ctx.json({
          status: "ok",
          ok: true,
          campaign_id: camp.id,
          registered: true,
          already_registered: true,
          registration_id: existing.id,
          registered_at: existing.registered_at,
        });
      }

      const ins = await ctx.db.run(
        `INSERT INTO ${p}promo_campaign_registrations (campaign_id, telegram_id, registered_at)
         SELECT :cid, :uid, :nowSec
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
            status: "ok",
            ok: true,
            campaign_id: camp.id,
            registered: true,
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
        status: "ok",
        ok: true,
        campaign_id: camp.id,
        registered: true,
        already_registered: false,
        registration_id: ins.lastInsertRowid,
        registered_at: nowSec,
      });
    },

    async handleAdminCreateCampaign(ctx) {
      return await campaignAdminDelegate.handleAdminCreateCampaign(ctx);
    },

    async handleAdminExportCampaignRegistrationsCsv(ctx, campaignId) {
      return await campaignAdminDelegate.handleAdminExportCampaignRegistrationsCsv(ctx, campaignId);
    },

    // ── 11. Cosmetics, Wheel & Rewards ───────────────────────────────────────
    async handleListCosmetics(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/cosmetics");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      const rows = await ctx.db.all(
        `SELECT c.*,
           o.id AS ownership_id,
           o.is_active AS owned_active,
           o.purchased_at AS owned_purchased_at,
           o.activated_at AS owned_activated_at,
           CASE WHEN o.id IS NOT NULL THEN 1 ELSE 0 END AS owned
         FROM ${p}profile_cosmetics c
         LEFT JOIN ${p}user_cosmetic_ownership o
           ON o.cosmetic_id = c.id AND o.user_id = :uid
         WHERE c.active = 1
         ORDER BY c.token_cost ASC, c.id ASC`,
        { ":uid": uid }
      );
      let activeCosmetic = null;
      const items = (rows || []).map((r) => {
        const owned = Boolean(r.ownership_id);
        const isActive = Number(r.owned_active || 0) === 1;
        const metadata = safeParseJsonObject(r.metadata, {});
        if (isActive) {
          activeCosmetic = {
            cosmetic_id: r.id,
            cosmetic_key: r.cosmetic_key,
            title: r.title,
            rarity: r.rarity,
            type: r.type,
            metadata,
          };
        }
        return {
          ...r,
          token_cost: Number(r.token_cost || 0),
          premium_required: Boolean(r.premium_required),
          active: Boolean(r.active),
          metadata,
          owned,
          owned_active: isActive ? 1 : 0,
          is_active: isActive,
          locked: !owned && !isPremium,
        };
      });
      return ctx.json({
        status: "success",
        is_premium: isPremium,
        active_cosmetic: activeCosmetic,
        items,
        cosmetics: items,
      });
    },

    async handleGetMyCosmetics(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/cosmetics/mine");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT o.id AS ownership_id, o.cosmetic_id, o.tokens_spent, o.is_active,
           o.purchased_at, o.activated_at,
           c.cosmetic_key, c.title, c.description, c.rarity, c.type, c.preview_url, c.metadata
         FROM ${p}user_cosmetic_ownership o
         JOIN ${p}profile_cosmetics c ON c.id = o.cosmetic_id
         WHERE o.user_id = :uid
         ORDER BY o.is_active DESC, o.purchased_at DESC, o.id DESC`,
        { ":uid": uid }
      );
      let activeCosmeticId = null;
      let activeCosmetic = null;
      const items = (rows || []).map((r) => {
        const isActive = Number(r.is_active || 0) === 1;
        const metadata = safeParseJsonObject(r.metadata, {});
        if (isActive) {
          activeCosmeticId = r.cosmetic_id;
          activeCosmetic = {
            cosmetic_id: r.cosmetic_id,
            cosmetic_key: r.cosmetic_key,
            title: r.title,
            rarity: r.rarity,
            type: r.type,
            metadata,
          };
        }
        return {
          cosmetic_id: r.cosmetic_id,
          cosmetic_key: r.cosmetic_key,
          title: r.title,
          description: r.description || null,
          rarity: r.rarity,
          type: r.type,
          preview_url: r.preview_url || null,
          metadata,
          tokens_spent: Number(r.tokens_spent || 0),
          is_active: isActive,
          purchased_at: r.purchased_at,
          activated_at: r.activated_at || null,
        };
      });
      return ctx.json({
        status: "success",
        items,
        active_cosmetic_id: activeCosmeticId,
        active_cosmetic: activeCosmetic,
      });
    },

    async handlePurchaseCosmetic(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/cosmetics/purchase");
      const uid = String(ctx.user.id);
      const cosmeticId = String(ctx.body?.cosmetic_id || "").trim();
      if (!cosmeticId) {
        return ctx.json({ status: "error", code: "MISSING_COSMETIC_ID", message: "cosmetic_id is required" }, 400);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      // Enforce R33 maintenance / deletion fence before premium gate to preserve fail-closed ledger lock semantics
      const fenceRow = await ctx.db.get(
        `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(fenceRow?.allowed || 0) !== 1) {
        throw new Error("LEDGER_MAINTENANCE_LOCKED: Cosmetic purchase blocked by active maintenance or account deletion");
      }

      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      if (!isPremium) {
        return ctx.json(
          {
            status: "error",
            code: "PREMIUM_REQUIRED",
            message: "Premium membership required to purchase cosmetics",
          },
          403
        );
      }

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
      const refId = await resolveNextPurchaseRefId(ctx.db, uid, `cosmetic_buy:${uid}:${cosmeticId}`);
      const debitRes = await debitTokens(
        ctx.db,
        {
          userId: uid,
          amount: cost,
          txType: "cosmetic_purchase",
          refId,
          description: `Purchased cosmetic ${item.title}`,
          source: "cosmetics_store",
          nowSec,
        },
        { prefix: p, nowSec }
      );

      if (!debitRes.ok) {
        return ctx.json(
          {
            status: "error",
            code: "PAYMENT_FAILED",
            message: debitRes.error === "INSUFFICIENT_BALANCE" ? "Insufficient AB balance" : "Payment failed",
            required_tokens: cost,
            balance: debitRes.balance,
          },
          402
        );
      }

      const ownershipId = `uco_${uid}_${cosmeticId}`;
      try {
        const ownIns = await ctx.db.run(
          `INSERT INTO ${p}user_cosmetic_ownership (id, user_id, cosmetic_id, tokens_spent, is_active, purchased_at, created_at, updated_at)
           SELECT :oid, :uid, :cid, :cost,
             CASE WHEN EXISTS (SELECT 1 FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND is_active = 1) THEN 0 ELSE 1 END,
             :nowSec, :nowSec, :nowSec
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":oid": ownershipId, ":uid": uid, ":cid": cosmeticId, ":cost": cost, ":nowSec": nowSec }
        );
        if (Number(ownIns?.rowsAffected ?? ownIns?.changes ?? 0) === 0) {
          throw new Error("COSMETIC_OWNERSHIP_FENCED: Ownership grant blocked by active maintenance or account deletion");
        }
      } catch (err) {
        const postExisting = await ctx.db.get(
          `SELECT id FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
          { ":uid": uid, ":cid": cosmeticId }
        );
        if (postExisting) {
          const bal = await getBalance(ctx.db, uid, { prefix: p });
          return ctx.json({
            status: "success",
            already_owned: true,
            cosmetic_id: cosmeticId,
            balance: bal.balance,
          });
        }
        if (!debitRes.idempotent) {
          await refundTransaction(
            ctx.db,
            {
              originalTxId: debitRes.transaction.id,
              userId: uid,
              reason: "Auto-refund on cosmetic ownership failure",
              nowSec,
            },
            { prefix: p, nowSec }
          ).catch(async () => {
            return await persistFailedRefundRecord(ctx.db, {
              userId: uid,
              amount: cost,
              refundRefId: `refund:tx:${debitRes.transaction.id}`,
              originalRefId: refId,
              source: "cosmetic",
              description: "Auto-refund on cosmetic ownership failure",
              metadata: {
                cosmetic_id: cosmeticId,
                originalTxId: debitRes.transaction.id,
              },
              nowSec,
            });
          });
        }
        if (String(err?.message || "").includes("COSMETIC_OWNERSHIP_FENCED")) {
          return ctx.json({ status: "error", code: "COSMETIC_OWNERSHIP_FENCED", message: "Ownership grant blocked by active maintenance or account deletion" }, 503);
        }
        throw err;
      }

      return ctx.json({
        status: "success",
        already_owned: false,
        cosmetic_id: cosmeticId,
        tokens_spent: cost,
        balance: debitRes.balance,
        new_balance: debitRes.balance,
        new_tier: computeWalletTier(debitRes.balance),
      });
    },

    async handlePurchaseCosmeticById(ctx, rawCosmeticId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/cosmetics/:id/purchase");
      const uid = String(ctx.user.id);
      const cosmeticId = String(rawCosmeticId || "").trim();
      if (!cosmeticId) {
        return ctx.json({ status: "error", code: "MISSING_COSMETIC_ID", message: "Cosmetic ID required" }, 422);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      if (!isPremium) {
        return ctx.json(
          {
            status: "error",
            code: "PREMIUM_REQUIRED",
            message: "Premium membership required to purchase cosmetics",
          },
          403
        );
      }

      const item = await ctx.db.get(
        `SELECT * FROM ${p}profile_cosmetics WHERE id = :cid AND active = 1`,
        { ":cid": cosmeticId }
      );
      if (!item) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Cosmetic not found" }, 404);
      }

      const existing = await ctx.db.get(
        `SELECT * FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
        { ":uid": uid, ":cid": cosmeticId }
      );
      if (existing) {
        return ctx.json({ status: "error", code: "ALREADY_OWNED", message: "Cosmetic already owned" }, 409);
      }

      const cost = Number(item.token_cost || 0);
      const refId = await resolveNextPurchaseRefId(ctx.db, uid, `cosmetic_buy:${uid}:${cosmeticId}`);
      let debitRes;
      try {
        debitRes = await debitTokens(
          ctx.db,
          {
            userId: uid,
            amount: cost,
            txType: "cosmetic_purchase",
            refId,
            description: `Purchase: ${item.title} (${item.rarity})`,
            source: "cosmetics_store",
            metadata: { cosmetic_id: cosmeticId, cosmetic_key: item.cosmetic_key, rarity: item.rarity },
            nowSec,
          },
          { prefix: p, requireActiveUser: true, nowSec }
        );
      } catch (debitErr) {
        if (String(debitErr?.message || "").includes("LEDGER_MAINTENANCE_LOCKED")) {
          return ctx.json({ status: "error", code: "COSMETIC_PURCHASE_FENCED", message: "Purchase blocked by active maintenance or account deletion" }, 503);
        }
        throw debitErr;
      }

      if (!debitRes.ok) {
        return ctx.json(
          {
            status: "error",
            code: "PAYMENT_FAILED",
            message: debitRes.error === "INSUFFICIENT_BALANCE" ? "Insufficient AB balance" : "Payment failed",
            required_tokens: cost,
            balance: debitRes.balance,
          },
          402
        );
      }

      const ownershipId = `uco_${uid}_${cosmeticId}`;
      try {
        const ownIns = await ctx.db.run(
          `INSERT INTO ${p}user_cosmetic_ownership
             (id, user_id, cosmetic_id, tokens_spent, is_active, purchased_at, created_at, updated_at)
           SELECT :oid, :uid, :cid, :cost, 0, :nowSec, :nowSec, :nowSec
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":oid": ownershipId, ":uid": uid, ":cid": cosmeticId, ":cost": cost, ":nowSec": nowSec }
        );
        if (Number(ownIns?.rowsAffected ?? ownIns?.changes ?? 0) === 0) {
          throw new Error("COSMETIC_OWNERSHIP_FENCED: Ownership grant blocked by active maintenance or account deletion");
        }
      } catch (err) {
        const msg = String(err?.message || "");
        const postExisting = await ctx.db.get(
          `SELECT id FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
          { ":uid": uid, ":cid": cosmeticId }
        );
        if (postExisting) {
          return ctx.json({ status: "error", code: "ALREADY_OWNED", message: "Cosmetic already owned" }, 409);
        }
        if (!debitRes.idempotent) {
          await refundTransaction(
            ctx.db,
            {
              originalTxId: debitRes.transaction.id,
              userId: uid,
              reason: "Auto-refund on cosmetic ownership failure",
              nowSec,
            },
            { prefix: p, nowSec }
          ).catch(async () => {
            return await persistFailedRefundRecord(ctx.db, {
              userId: uid,
              amount: cost,
              refundRefId: `refund:tx:${debitRes.transaction.id}`,
              originalRefId: refId,
              source: "cosmetic",
              description: `Refund: cosmetic ${cosmeticId} ownership failed`,
              metadata: {
                cosmetic_id: cosmeticId,
                originalTxId: debitRes.transaction.id,
              },
              nowSec,
            });
          });
        }
        if (msg.includes("COSMETIC_OWNERSHIP_FENCED")) {
          return ctx.json({ status: "error", code: "COSMETIC_OWNERSHIP_FENCED", message: "Ownership grant blocked by active maintenance or account deletion" }, 503);
        }
        throw err;
      }

      const ownershipRow = await ctx.db.get(
        `SELECT * FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
        { ":uid": uid, ":cid": cosmeticId }
      );
      return ctx.json(
        {
          status: "success",
          cosmetic_id: cosmeticId,
          tokens_spent: cost,
          ownership: ownershipRow || { id: ownershipId, user_id: uid, cosmetic_id: cosmeticId, tokens_spent: cost, is_active: 0 },
          balance: debitRes.balance,
          new_balance: debitRes.balance,
          new_tier: computeWalletTier(debitRes.balance),
        },
        201
      );
    },

    async handleActivateCosmetic(ctx, rawCosmeticId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/cosmetics/:id/activate");
      const uid = String(ctx.user.id);
      const cosmeticId = String(rawCosmeticId || "").trim();
      if (!cosmeticId) {
        return ctx.json({ status: "error", code: "MISSING_COSMETIC_ID", message: "Cosmetic ID required" }, 422);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      if (!isPremium) {
        return ctx.json(
          {
            status: "error",
            code: "PREMIUM_REQUIRED",
            message: "Premium membership required to activate cosmetics",
          },
          403
        );
      }

      const item = await ctx.db.get(
        `SELECT id FROM ${p}profile_cosmetics WHERE id = :cid AND active = 1`,
        { ":cid": cosmeticId }
      );
      if (!item) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Cosmetic not found" }, 404);
      }

      const owned = await ctx.db.get(
        `SELECT id FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
        { ":uid": uid, ":cid": cosmeticId }
      );
      if (!owned) {
        return ctx.json({ status: "error", code: "NOT_OWNED", message: "Cosmetic not owned" }, 403);
      }

      await ctx.db.run(
        `UPDATE ${p}user_cosmetic_ownership
         SET is_active = 0, updated_at = :nowSec
         WHERE user_id = :uid
           AND is_active = 1
           AND cosmetic_id != :cid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":cid": cosmeticId, ":nowSec": nowSec }
      );

      const actRes = await ctx.db.run(
        `UPDATE ${p}user_cosmetic_ownership
         SET is_active = 1, activated_at = :nowSec, updated_at = :nowSec
         WHERE user_id = :uid
           AND cosmetic_id = :cid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":cid": cosmeticId, ":nowSec": nowSec }
      );
      if (Number(actRes?.rowsAffected ?? actRes?.changes ?? 0) === 0) {
        return ctx.json(
          {
            status: "error",
            code: "COSMETIC_ACTIVATE_FENCED",
            message: "Cosmetic activation blocked by active maintenance or account deletion",
          },
          503
        );
      }

      return ctx.json({
        status: "success",
        active_cosmetic_id: cosmeticId,
        cosmetic_id: cosmeticId,
      });
    },

    async handleGetVpnPlans(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/rewards/vpn/plans");
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const uid = ctx.user?.id ? String(ctx.user.id) : null;

      let isPremium = false;
      let userPurchases = [];
      if (uid) {
        isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
        userPurchases = await ctx.db.all(
          `SELECT id, plan_id, status, tracking_id, created_at, expires_at
           FROM ${p}reward_purchases
           WHERE user_id = :uid
           ORDER BY created_at DESC, id DESC
           LIMIT 50`,
          { ":uid": uid }
        );
      }

      const thirtyDaysSec = 30 * 86400;
      const plans = VPN_PLANS.map((plan) => {
        const recentPurchase = (userPurchases || []).find((rp) => {
          if (rp.plan_id !== plan.id || rp.status !== "fulfilled") return false;
          const createdSec = parseTimestampSec(rp.created_at);
          return createdSec !== null && (nowSec - createdSec) < thirtyDaysSec;
        });
        const purchased = Boolean(recentPurchase);
        const createdSec = purchased ? parseTimestampSec(recentPurchase.created_at) : 0;
        const elapsedDays = purchased ? (nowSec - createdSec) / 86400 : 0;
        const daysRemaining = purchased ? Math.max(0, Math.ceil(30 - elapsedDays)) : null;
        const nextEligibleAt = purchased ? new Date((createdSec + thirtyDaysSec) * 1000).toISOString() : null;
        const eligible = !purchased && (!plan.premiumOnly || isPremium);

        return {
          id: plan.id,
          gb: plan.gb,
          cost_ab: plan.costAb,
          premium_only: plan.premiumOnly,
          duration_days: plan.durationDays,
          duration_fa: plan.durationFa,
          duration_en: plan.durationEn,
          eligible,
          purchased,
          ...(purchased
            ? {
                purchased_tracking_id: recentPurchase.tracking_id,
                purchased_at: new Date(createdSec * 1000).toISOString(),
                purchased_expires_at: recentPurchase.expires_at
                  ? new Date((parseTimestampSec(recentPurchase.expires_at) || createdSec) * 1000).toISOString()
                  : null,
                days_remaining: daysRemaining,
                next_eligible_at: nextEligibleAt,
              }
            : {}),
        };
      });

      return ctx.json({
        status: "success",
        is_premium: isPremium,
        authenticated: Boolean(uid),
        plans,
      });
    },

    async handlePurchaseVpnPlan(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/rewards/vpn/purchase");
      const uid = String(ctx.user.id);
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const tehranToday = getTehranDateString(nowMs);

      const planId = String(ctx.body?.plan_id || "").trim();
      if (!planId) {
        return ctx.json({ status: "error", code: "MISSING_PLAN_ID", message: "plan_id required" }, 422);
      }
      const plan = VPN_PLANS.find((item) => item.id === planId);
      if (!plan) {
        return ctx.json({ status: "error", code: "INVALID_PLAN", message: "Invalid plan" }, 422);
      }

      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      if (plan.premiumOnly && !isPremium) {
        return ctx.json(
          {
            status: "error",
            code: "PREMIUM_REQUIRED",
            message: "Premium membership required to purchase this plan",
          },
          403
        );
      }

      const thirtyDaysSec = 30 * 86400;
      const recentFulfilled = await ctx.db.get(
        `SELECT id, tracking_id, created_at
         FROM ${p}reward_purchases
         WHERE user_id = :uid AND plan_id = :pid AND status = 'fulfilled'
           AND created_at > :cutoff
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        { ":uid": uid, ":pid": plan.id, ":cutoff": nowSec - thirtyDaysSec }
      );
      if (recentFulfilled) {
        const createdSec = parseTimestampSec(recentFulfilled.created_at) || nowSec;
        const daysRemaining = Math.max(0, Math.ceil(30 - (nowSec - createdSec) / 86400));
        return ctx.json(
          {
            status: "error",
            code: "PLAN_LIMIT_REACHED",
            message: `You already purchased this plan. ${daysRemaining} days until next purchase.`,
            days_remaining: daysRemaining,
            next_eligible_at: new Date((createdSec + thirtyDaysSec) * 1000).toISOString(),
            last_tracking_id: recentFulfilled.tracking_id || null,
          },
          429
        );
      }

      const existingPending = await ctx.db.get(
        `SELECT id FROM ${p}reward_purchases
         WHERE user_id = :uid AND plan_id = :pid AND status = 'pending'
         LIMIT 1`,
        { ":uid": uid, ":pid": plan.id }
      );
      if (existingPending) {
        return ctx.json(
          {
            status: "error",
            code: "DUPLICATE_PENDING",
            message: "You already have a pending purchase for this plan. Please wait for fulfillment.",
            purchase_id: existingPending.id,
          },
          409
        );
      }

      const refId = await resolveNextPurchaseRefId(
        ctx.db,
        uid,
        `vpn_purchase:${uid}:${plan.id}:${tehranToday}`,
        { includeRewardPurchaseFailures: true }
      );
      let debitRes;
      try {
        debitRes = await debitTokens(
          ctx.db,
          {
            userId: uid,
            amount: plan.costAb,
            txType: "vpn_purchase",
            description: `VPN ${plan.gb}GB — ${plan.durationFa}`,
            refId,
            source: "vpn_market",
            metadata: { plan_id: plan.id, vpn_gb: plan.gb, duration_days: plan.durationDays },
            nowSec,
          },
          { prefix: p, requireActiveUser: true, nowSec }
        );
      } catch (debitErr) {
        if (String(debitErr?.message || "").includes("LEDGER_MAINTENANCE_LOCKED")) {
          return ctx.json(
            {
              status: "error",
              code: "VPN_PURCHASE_FENCED",
              message: "VPN purchase blocked by active maintenance or account deletion",
            },
            503
          );
        }
        throw debitErr;
      }

      if (!debitRes.ok) {
        return ctx.json(
          {
            status: "error",
            code: "PAYMENT_FAILED",
            message: debitRes.error === "INSUFFICIENT_BALANCE" ? "Insufficient AB balance" : "Payment failed",
            required_tokens: plan.costAb,
            balance: debitRes.balance,
          },
          402
        );
      }

      if (debitRes.idempotent) {
        const pendingRow = await ctx.db.get(
          `SELECT id FROM ${p}reward_purchases
           WHERE user_id = :uid AND plan_id = :pid AND status = 'pending'
           LIMIT 1`,
          { ":uid": uid, ":pid": plan.id }
        );
        return ctx.json(
          {
            status: "error",
            code: "DUPLICATE_PENDING",
            message: "You already have a pending purchase for this plan. Please wait for fulfillment.",
            purchase_id: pendingRow?.id || null,
          },
          409
        );
      }

      const trackingId = formatVpnTrackingId(tehranToday);
      let insertedId = null;
      try {
        const ins = await ctx.db.run(
          `INSERT INTO ${p}reward_purchases
             (user_id, reward_type, plan_id, plan_name, vpn_gb, cost_ab, duration_days, status, tracking_id, tx_ref_id, created_at, updated_at)
           SELECT :uid, 'vpn', :pid, :pname, :gb, :cost, :days, 'pending', :tid, :refId, :nowSec, :nowSec
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          {
            ":uid": uid,
            ":pid": plan.id,
            ":pname": plan.planName,
            ":gb": plan.gb,
            ":cost": plan.costAb,
            ":days": plan.durationDays,
            ":tid": trackingId,
            ":refId": refId,
            ":nowSec": nowSec,
          }
        );
        if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
          throw new Error("VPN_PURCHASE_FENCED: VPN purchase blocked by active maintenance or account deletion");
        }
        insertedId = ins?.lastInsertRowid ? Number(ins.lastInsertRowid) : null;
      } catch (err) {
        await refundTransaction(
          ctx.db,
          {
            originalTxId: debitRes.transaction.id,
            userId: uid,
            reason: `Refund: VPN ${plan.gb}GB purchase failed`,
            refId: `${refId}_refund`,
            source: "vpn",
            metadata: { reason: "purchase_record_failure", plan_id: plan.id },
            nowSec,
          },
          { prefix: p, nowSec }
        ).catch(async () => {
          return await persistFailedRefundRecord(ctx.db, {
            userId: uid,
            amount: plan.costAb,
            refundRefId: `${refId}_refund`,
            originalRefId: refId,
            source: "vpn",
            description: `Refund: VPN ${plan.gb}GB purchase failed`,
            metadata: {
              reason: "purchase_record_failure",
              plan_id: plan.id,
              originalTxId: debitRes.transaction.id,
            },
            nowSec,
          });
        });

        const errMsg = String(err?.message || "");
        if (errMsg.includes("UNIQUE constraint failed")) {
          return ctx.json(
            {
              status: "error",
              code: "DUPLICATE_PENDING",
              message: "You already have a pending purchase for this plan. Please wait for fulfillment.",
            },
            409
          );
        }
        if (errMsg.includes("VPN_PURCHASE_FENCED")) {
          return ctx.json(
            {
              status: "error",
              code: "VPN_PURCHASE_FENCED",
              message: "VPN purchase blocked by active maintenance or account deletion",
            },
            503
          );
        }
        throw err;
      }

      const purchase = insertedId
        ? await ctx.db.get(`SELECT * FROM ${p}reward_purchases WHERE id = :id`, { ":id": insertedId })
        : await ctx.db.get(`SELECT * FROM ${p}reward_purchases WHERE tracking_id = :tid`, { ":tid": trackingId });

      return ctx.json({
        status: "success",
        purchase: purchase || {
          user_id: uid,
          reward_type: "vpn",
          plan_id: plan.id,
          plan_name: plan.planName,
          vpn_gb: plan.gb,
          cost_ab: plan.costAb,
          duration_days: plan.durationDays,
          status: "pending",
          tracking_id: trackingId,
          tx_ref_id: refId,
          created_at: nowSec,
        },
        balance: debitRes.balance,
        new_balance: debitRes.balance,
        new_tier: computeWalletTier(debitRes.balance),
      });
    },

    async handleGetRewardPurchases(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/rewards/purchases");
      const uid = String(ctx.user.id);
      const limit = Math.max(1, Math.min(100, parseInt(ctx.query.get("limit") || "50", 10) || 50));
      const rows = await ctx.db.all(
        `SELECT id, reward_type, plan_id, plan_name, vpn_gb, cost_ab, duration_days,
           status, tracking_id, vpn_link, created_at, fulfilled_at, expires_at
         FROM ${p}reward_purchases
         WHERE user_id = :uid
         ORDER BY created_at DESC, id DESC
         LIMIT :lim`,
        { ":uid": uid, ":lim": limit }
      );
      return ctx.json({ status: "success", purchases: rows || [] });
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
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": String(notifId), ":uid": uid, ":nowSec": nowSec }
      );
      return ctx.json({ status: "success", id: /^\d+$/.test(String(notifId)) ? Number(notifId) : String(notifId), read: true });
    },

    async handleDeleteNotification(ctx, notifId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/notifications/:id");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const delRes = await ctx.db.run(
        `UPDATE ${p}notifications
         SET deleted_at = :nowSec
         WHERE (id = :idStr OR CAST(id AS TEXT) = :idStr)
           AND user_id = :uid
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": String(notifId), ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(delRes?.rowsAffected ?? delRes?.changes ?? 0) === 0) {
        const fenceRow = await ctx.db.get(
          `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(fenceRow?.allowed || 0) !== 1) {
          return ctx.json(
            {
              status: "error",
              code: "NOTIFICATIONS_DELETE_FENCED",
              message: "Notification deletion blocked by active maintenance or account deletion",
            },
            503
          );
        }
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Notification not found" }, 404);
      }
      return ctx.json({ status: "success", id: /^\d+$/.test(String(notifId)) ? Number(notifId) : String(notifId), deleted: true });
    },

    async handleDeleteAllNotifications(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/notifications");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const delRes = await ctx.db.run(
        `UPDATE ${p}notifications
         SET deleted_at = :nowSec
         WHERE user_id = :uid
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      const deletedCount = Number(delRes?.rowsAffected ?? delRes?.changes ?? 0);
      if (deletedCount === 0) {
        const fenceRow = await ctx.db.get(
          `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(fenceRow?.allowed || 0) !== 1) {
          return ctx.json(
            {
              status: "error",
              code: "NOTIFICATIONS_DELETE_FENCED",
              message: "Notification deletion blocked by active maintenance or account deletion",
            },
            503
          );
        }
      }
      return ctx.json({ status: "success", deleted_count: deletedCount });
    },

    // ── 13. VIP Membership ───────────────────────────────────────────────────
    async handleGetMembershipStatus(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/status");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);

      const requirementRaw = await ctx.db.get(
        `SELECT * FROM ${p}membership_requirements WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const requirement = requirementRaw
        ? {
            ...requirementRaw,
            active: true,
            exchange_register_url: sanitizeMembershipRegisterUrl(requirementRaw.exchange_register_url),
            requires_first_trade: Number(requirementRaw.requires_first_trade || 0) === 1,
            required_volume: Number(requirementRaw.required_volume || 0),
            grace_period_days: Number(requirementRaw.grace_period_days || 14),
            metadata: safeParseJsonObject(requirementRaw.metadata, {}),
          }
        : null;

      const rulesRaw = await ctx.db.get(
        `SELECT * FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const acceptance = rulesRaw
        ? await ctx.db.get(
            `SELECT * FROM ${p}membership_rule_acceptances WHERE telegram_id = :uid AND rules_version = :ver LIMIT 1`,
            { ":uid": uid, ":ver": Number(rulesRaw.version) }
          )
        : null;
      const memberRow = await ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      const latestRequest = await ctx.db.get(
        `SELECT id, telegram_id, exchange_name, exchange_uid, status, note, admin_note,
                submitted_at, reviewed_at, rules_version, verification_status, created_at, updated_at
         FROM ${p}membership_requests
         WHERE telegram_id = :uid
         ORDER BY submitted_at DESC, created_at DESC
         LIMIT 1`,
        { ":uid": uid }
      );

      const activeCosmeticRow = await ctx.db
        .get(
          `SELECT o.cosmetic_id, c.cosmetic_key, c.title, c.rarity, c.metadata
           FROM ${p}user_cosmetic_ownership o
           JOIN ${p}profile_cosmetics c ON c.id = o.cosmetic_id
           WHERE o.user_id = :uid AND o.is_active = 1
           LIMIT 1`,
          { ":uid": uid }
        )
        .catch(() => null);
      const activeCosmetic = activeCosmeticRow
        ? {
            cosmetic_id: activeCosmeticRow.cosmetic_id,
            cosmetic_key: activeCosmeticRow.cosmetic_key,
            title: activeCosmeticRow.title,
            rarity: activeCosmeticRow.rarity,
            metadata: safeParseJsonObject(activeCosmeticRow.metadata, {}),
          }
        : null;

      let effectiveLevel = memberRow ? String(memberRow.membership_level || "FREE").toUpperCase() : "FREE";
      let effectiveStatus = memberRow ? String(memberRow.membership_status || "INACTIVE").toUpperCase() : "INACTIVE";
      const expireAtSec = parseTimestampSec(memberRow?.expire_at);
      if (effectiveStatus === "APPROVED" && expireAtSec !== null && expireAtSec <= nowSec) {
        effectiveStatus = "EXPIRED";
        effectiveLevel = "FREE";
      }
      const isLifetime = effectiveStatus === "APPROVED" && expireAtSec === null;
      const welcomeShown = Boolean(memberRow && Number(memberRow.welcome_shown || 0) === 1);
      const rulesAccepted = Boolean(acceptance && rulesRaw && Number(acceptance.rules_version) === Number(rulesRaw.version));

      const statusData = {
        level: effectiveLevel,
        status: effectiveStatus,
        source: memberRow?.membership_source || "MANUAL",
        lifetime: isLifetime,
        approvedAt: memberRow?.approved_at ?? null,
        expireAt: memberRow?.expire_at ?? null,
        welcomeShown,
        welcome_shown: welcomeShown,
        rules_accepted: rulesAccepted,
        latest_request: latestRequest || null,
        active_cosmetic: activeCosmetic,
      };

      return ctx.json({
        ok: true,
        status: "success",
        data: statusData,
        requirement,
        rules: rulesRaw || null,
        rules_accepted: rulesAccepted,
        latest_request: latestRequest || null,
        membership: memberRow
          ? {
              ...memberRow,
              membership_level: effectiveLevel,
              membership_status: effectiveStatus,
              welcome_shown: welcomeShown,
            }
          : {
              membership_level: "FREE",
              membership_status: "INACTIVE",
              welcome_shown: false,
            },
      });
    },

    async handleGetMembershipRequirement(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/requirement");
      const req = await ctx.db.get(
        `SELECT * FROM ${p}membership_requirements WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      if (!req) {
        return ctx.json({
          ok: true,
          status: "success",
          data: { active: false },
          requirement: null,
        });
      }
      const safeRegisterUrl = sanitizeMembershipRegisterUrl(req.exchange_register_url);
      const formatted = {
        active: true,
        id: req.id,
        version: Number(req.version),
        label: req.label,
        exchange_name: req.exchange_name,
        exchange_register_url: safeRegisterUrl,
        uid_label: req.uid_label,
        referral_code: req.referral_code || null,
        requires_first_trade: Number(req.requires_first_trade || 0) === 1,
        required_volume: Number(req.required_volume || 0),
        reward_level: req.reward_level || "PREMIUM",
        grace_period_days: Number(req.grace_period_days || 14),
        metadata: safeParseJsonObject(req.metadata, {}),
      };
      return ctx.json({
        ok: true,
        status: "success",
        data: formatted,
        requirement: formatted,
      });
    },

    async handleGetMembershipRules(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/rules");
      const lang = ctx.query?.get("lang") === "en" ? "en" : "fa";
      const rules = await ctx.db.get(
        `SELECT * FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      if (!rules) {
        return ctx.json({
          ok: true,
          status: "success",
          data: { active: false },
          rules: null,
        });
      }
      const isEn = lang === "en";
      const titleEn = typeof rules.title_en === "string" && rules.title_en.trim()
        ? rules.title_en.trim()
        : EN_FALLBACK_RULES.title_en;
      const bodyEn = typeof rules.body_markdown_en === "string" && rules.body_markdown_en.trim()
        ? rules.body_markdown_en.trim()
        : EN_FALLBACK_RULES.body_markdown_en;
      const summaryEn = typeof rules.summary_en === "string" && rules.summary_en.trim()
        ? rules.summary_en.trim()
        : EN_FALLBACK_RULES.summary_en;
      const formatted = {
        active: true,
        id: rules.id,
        version: Number(rules.version),
        lang,
        title: isEn ? titleEn : rules.title,
        body_markdown: isEn ? bodyEn : rules.body_markdown,
        summary: isEn ? summaryEn : (rules.summary || ""),
        effective_at: rules.effective_at ?? null,
        created_at: rules.created_at ?? null,
      };
      return ctx.json({
        ok: true,
        status: "success",
        data: formatted,
        rules: formatted,
      });
    },

    async handleCheckMembershipRulesAccepted(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/rules/accepted");
      const uid = String(ctx.user.id);
      const activeRules = await ctx.db.get(
        `SELECT version FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      if (!activeRules) {
        return ctx.json({
          ok: true,
          status: "success",
          data: {
            has_accepted: true,
            rules_version: null,
            active: false,
            accepted_at: null,
          },
        });
      }
      const ver = Number(activeRules.version);
      const acceptance = await ctx.db.get(
        `SELECT id, rules_version, accepted_at FROM ${p}membership_rule_acceptances
         WHERE telegram_id = :uid AND rules_version = :ver LIMIT 1`,
        { ":uid": uid, ":ver": ver }
      );
      return ctx.json({
        ok: true,
        status: "success",
        data: {
          has_accepted: Boolean(acceptance),
          rules_version: ver,
          active: true,
          accepted_at: acceptance?.accepted_at ?? null,
        },
      });
    },

    async handleAcceptMembershipRules(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/accept-rules");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const fenceCheck = await ctx.db.get(
        `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (!fenceCheck) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "MEMBERSHIP_RULES_FENCED",
            message: "Membership rules acceptance blocked by active maintenance or account deletion",
          },
          503
        );
      }

      const activeRules = await ctx.db.get(
        `SELECT version FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const requestedRaw = ctx.body?.rules_version;
      let version = activeRules ? Number(activeRules.version) : 1;
      if (requestedRaw !== undefined && requestedRaw !== null && requestedRaw !== "") {
        const normalizedVerStr = String(requestedRaw).trim().replace(/^v/i, "");
        const reqVer = /^\d+$/.test(normalizedVerStr) ? Number(normalizedVerStr) : NaN;
        if (!Number.isInteger(reqVer) || reqVer <= 0) {
          return ctx.json(
            { ok: false, status: "error", code: "INVALID_RULES_VERSION", message: "rules_version must be a positive integer" },
            400
          );
        }
        if (activeRules && reqVer !== Number(activeRules.version)) {
          return ctx.json(
            {
              ok: false,
              status: "error",
              code: "RULES_NOT_ACTIVE",
              error: "Cannot accept a non-active rules version",
              message: "Specified rules_version is not the active rules version",
              active_version: Number(activeRules.version),
              requested_version: reqVer,
            },
            409
          );
        }
        version = reqVer;
      }

      const id = `mra_${uid}_v${version}`;
      const ins = await ctx.db.run(
        `INSERT OR IGNORE INTO ${p}membership_rule_acceptances (id, telegram_id, rules_version, accepted_at, created_at)
         SELECT :id, :uid, :ver, :nowSec, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":id": id, ":uid": uid, ":ver": version, ":nowSec": nowSec }
      );
      const existingAcceptance = await ctx.db.get(
        `SELECT id, rules_version, accepted_at FROM ${p}membership_rule_acceptances
         WHERE telegram_id = :uid AND rules_version = :ver LIMIT 1`,
        { ":uid": uid, ":ver": version }
      );
      if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0 && !existingAcceptance) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "MEMBERSHIP_RULES_FENCED",
            message: "Membership rules acceptance blocked by active maintenance or account deletion",
          },
          503
        );
      }
      const acceptedAt = existingAcceptance?.accepted_at ?? nowSec;
      return ctx.json({
        ok: true,
        status: "success",
        accepted: true,
        rules_version: version,
        data: {
          accepted: true,
          rules_version: version,
          accepted_at: acceptedAt,
        },
      });
    },

    async handleGetMyMembershipRequests(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/request");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT id, telegram_id, exchange_name, exchange_uid, status, note, admin_note,
                submitted_at, reviewed_at, rules_version, verification_status, created_at, updated_at
         FROM ${p}membership_requests
         WHERE telegram_id = :uid
         ORDER BY submitted_at DESC, created_at DESC
         LIMIT 20`,
        { ":uid": uid }
      );
      return ctx.json({
        ok: true,
        status: "success",
        data: rows || [],
        requests: rows || [],
      });
    },

    // ── 14. Cloudflare Hybrid Endpoints (News, AI Assistant, Charts, Calendar) ─
    async handleFarsiNews(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/farsi-news");
      const nowMs = resolveCurrentMs(ctx);
      const rawLimit = ctx.query.get("limit");
      const rawPage = ctx.query.get("page");
      const rawCategory = ctx.query.get("category") || "all";
      const result = await cloudflareBridge.getFarsiNews({
        category: rawCategory,
        page: rawPage !== null && rawPage !== "" ? Number(rawPage) : 1,
        limit: rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : 30,
        nowMs,
      });
      return ctx.json(result, 200, { "Cache-Control": "no-store" });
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
      const nowMs = resolveCurrentMs(ctx);
      if (ctx.user?.id) {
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
      const { meta, error: metaError } = await cloudflareBridge.readNewsMetaById(row.id);
      const formatted = cloudflareBridge.formatNewsArticleRow(row, meta, nowMs);
      return ctx.json({
        status: "success",
        article: formatted,
        ...(metaError ? { metadata_degraded: true } : {}),
      });
    },

    async handleRecordNewsArticleView(ctx, articleIdOrUrl) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/farsi-news/:id/view");
      const cleanTarget = String(articleIdOrUrl || ctx.body?.id || ctx.body?.url || "").trim();
      if (!cleanTarget) {
        return ctx.json({ status: "error", code: "MISSING_NEWS_ID", message: "News article ID or URL is required" }, 400);
      }
      const row = await ctx.db.get(
        `SELECT id, url, title, source, summary, provider FROM ${p}news_articles WHERE CAST(id AS TEXT) = :tid OR url = :tid LIMIT 1`,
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
      const { meta, error: metaError } = await cloudflareBridge.readNewsMetaById(row.id);
      return ctx.json({
        status: "success",
        id: String(row.id),
        url: row.url,
        viewed: true,
        image: meta?.image ?? null,
        source_name: meta?.source_name ?? row.source ?? "CryptoNews",
        ai_status:
          meta?.ai_status === "ready" || meta?.ai_status === "pending"
            ? meta.ai_status
            : row.summary && row.provider
              ? "ready"
              : "pending",
        importance_score: typeof meta?.importance_score === "number" ? meta.importance_score : null,
        importance_tags: Array.isArray(meta?.importance_tags) ? meta.importance_tags : [],
        ...(metaError ? { metadata_degraded: true } : {}),
      });
    },

    async handleAssistantLimits(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/assistant/limits");
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const result = await cloudflareBridge.getAssistantLimits(ctx.user.id, { nowSec, nowMs });
      return ctx.json(result);
    },

    async handleAssistantChat(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/assistant/chat");
      const body = ctx.body && typeof ctx.body === "object" && !Array.isArray(ctx.body) ? ctx.body : null;
      if (!body) {
        return ctx.json(
          {
            status: "error",
            reason: "invalid_input",
            code: "INVALID_BODY",
            message: "ورودی نامعتبره. لطفاً پیام خودت رو بررسی کن.",
          },
          422
        );
      }
      const rawMessage = body.message;
      if (typeof rawMessage !== "string" || !rawMessage.trim()) {
        return ctx.json(
          {
            status: "error",
            reason: "invalid_input",
            code: "EMPTY_MESSAGE",
            message: "Message is required",
          },
          400
        );
      }
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const result = await cloudflareBridge.forwardAssistantChat({
        userId: ctx.user.id,
        message: rawMessage.trim(),
        history: body.history || [],
        image: body.image ?? null,
        context: body.context ?? null,
        nowSec,
        nowMs,
      });
      const httpStatus = Number.isInteger(result?.httpStatus)
        ? result.httpStatus
        : result?.status === "error"
          ? 503
          : 200;
      const { httpStatus: _omitHttpStatus, ...responseBody } = result || {
        status: "error",
        code: "AI_BRIDGE_UNAVAILABLE",
      };
      return ctx.json(responseBody, httpStatus);
    },

    async handleChartsResolve(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/charts/resolve");
      const nowMs = resolveCurrentMs(ctx);
      const rawSymbol = ctx.query.has("symbol") ? ctx.query.get("symbol") : null;
      const res = await cloudflareBridge.resolveChartSymbol(rawSymbol, { nowMs });
      const httpStatus = Number.isInteger(res?.httpStatus)
        ? res.httpStatus
        : res?.status === "error"
          ? 422
          : 200;
      const { httpStatus: _omitHttpStatus, ...payload } = res || {
        status: "error",
        code: "CHART_RESOLVE_FAILED",
      };
      if (httpStatus !== 200 || payload.status === "error") {
        return ctx.json(payload, httpStatus, { "Cache-Control": "no-store" });
      }
      const canonical = normalizeMarketTargetSymbol(rawSymbol);
      if (ctx.user?.id && canonical) {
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
      return ctx.json(payload, 200, { "Cache-Control": "no-store" });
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
      const row = await ctx.db.get(
        `SELECT sections, updated_at, updated_by FROM ${p}app_content WHERE id = :id`,
        { ":id": MAINTENANCE_STATE_CONTENT_ID }
      );
      const parsed = row?.sections ? safeParseJsonObject(row.sections, {}) : {};
      const maintenance = {
        enabled: Boolean(parsed.enabled === true),
        title: typeof parsed.title === "string" ? parsed.title : DEFAULT_MAINTENANCE_STATE.title,
        description: typeof parsed.description === "string" ? parsed.description : DEFAULT_MAINTENANCE_STATE.description,
        progress: Number.isFinite(Number(parsed.progress))
          ? Math.max(0, Math.min(100, Math.floor(Number(parsed.progress))))
          : 0,
        period_id: typeof parsed.period_id === "string" && parsed.period_id ? parsed.period_id : null,
        updated_at: parsed.updated_at || (row?.updated_at ? new Date(Number(row.updated_at) * 1000).toISOString() : null),
        updated_by: parsed.updated_by || row?.updated_by || null,
      };
      return ctx.json({
        status: "ok",
        maintenance,
      });
    },

    async handleAdminGetMaintenance(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/maintenance");
      const row = await ctx.db.get(
        `SELECT sections, updated_at, updated_by FROM ${p}app_content WHERE id = :id`,
        { ":id": MAINTENANCE_STATE_CONTENT_ID }
      );
      const parsed = row?.sections ? safeParseJsonObject(row.sections, {}) : {};
      const maintenance = {
        enabled: Boolean(parsed.enabled === true),
        title: typeof parsed.title === "string" ? parsed.title : DEFAULT_MAINTENANCE_STATE.title,
        description: typeof parsed.description === "string" ? parsed.description : DEFAULT_MAINTENANCE_STATE.description,
        progress: Number.isFinite(Number(parsed.progress))
          ? Math.max(0, Math.min(100, Math.floor(Number(parsed.progress))))
          : 0,
        period_id: typeof parsed.period_id === "string" && parsed.period_id ? parsed.period_id : null,
        updated_at: parsed.updated_at || (row?.updated_at ? new Date(Number(row.updated_at) * 1000).toISOString() : null),
        updated_by: parsed.updated_by || row?.updated_by || null,
      };
      return ctx.json({
        status: "success",
        maintenance,
      });
    },

    async handleAdminUpdateMaintenance(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/maintenance");
      const body = ctx.body || {};
      if (typeof body.enabled !== "boolean") {
        return ctx.json(
          { status: "error", code: "INVALID_MAINTENANCE_PAYLOAD", message: "enabled (boolean) is required" },
          400
        );
      }
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const nowIso = new Date(nowMs).toISOString();
      const adminId = String(ctx.user.id);

      const prevRow = await ctx.db.get(
        `SELECT sections FROM ${p}app_content WHERE id = :id`,
        { ":id": MAINTENANCE_STATE_CONTENT_ID }
      );
      const prev = prevRow?.sections ? safeParseJsonObject(prevRow.sections, {}) : {};
      const wasEnabled = Boolean(prev.enabled === true);

      const enabled = body.enabled === true;
      const title = String(body.title ?? prev.title ?? "").trim().slice(0, 60);
      const description = String(body.description ?? prev.description ?? "").trim().slice(0, 200);
      const rawProg = body.progress !== undefined ? Number(body.progress) : Number(prev.progress ?? 0);
      const progress = Number.isFinite(rawProg) ? Math.max(0, Math.min(100, Math.round(rawProg))) : 0;

      let periodId = null;
      if (enabled) {
        periodId = !wasEnabled ? `maint_${nowMs}` : (typeof prev.period_id === "string" && prev.period_id ? prev.period_id : `maint_${nowMs}`);
      }

      const maintenance = {
        enabled,
        title,
        description,
        progress,
        period_id: periodId,
        updated_at: nowIso,
        updated_by: adminId,
      };

      await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, version, updated_at, updated_by)
         VALUES (:id, 'system_maintenance', :sections, '1', :nowSec, :adminId)
         ON CONFLICT(id) DO UPDATE SET
           sections = excluded.sections,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        {
          ":id": MAINTENANCE_STATE_CONTENT_ID,
          ":sections": JSON.stringify(maintenance),
          ":nowSec": nowSec,
          ":adminId": adminId,
        }
      );

      return ctx.json({
        status: "success",
        maintenance,
      });
    },

    async handleAdminGetMaintenanceNotifTexts(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/maintenance/notif-texts");
      const row = await ctx.db.get(
        `SELECT sections, updated_at, updated_by FROM ${p}app_content WHERE id = :id`,
        { ":id": MAINTENANCE_NOTIF_CONTENT_ID }
      );
      let customStart = "";
      let customEnd = "";
      if (row?.sections) {
        const asArr = safeParseJsonArray(row.sections, null);
        if (Array.isArray(asArr)) {
          for (const entry of asArr) {
            if (entry?.heading === "start_message" && typeof entry.body === "string") {
              customStart = entry.body.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
            } else if (entry?.heading === "end_message" && typeof entry.body === "string") {
              customEnd = entry.body.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
            }
          }
        } else {
          const parsed = safeParseJsonObject(row.sections, {});
          if (typeof parsed.start_message === "string") {
            customStart = parsed.start_message.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
          }
          if (typeof parsed.end_message === "string") {
            customEnd = parsed.end_message.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
          }
        }
      }
      return ctx.json({
        status: "success",
        start_message: customStart || DEFAULT_MAINTENANCE_NOTIF_TEXTS.start_message,
        end_message: customEnd || DEFAULT_MAINTENANCE_NOTIF_TEXTS.end_message,
        start_is_default: !customStart,
        end_is_default: !customEnd,
        is_custom_start: Boolean(customStart),
        is_custom_end: Boolean(customEnd),
        max_length: MAINTENANCE_NOTIF_MAX_LEN,
        defaults: DEFAULT_MAINTENANCE_NOTIF_TEXTS,
        updated_at: row?.updated_at ? new Date(Number(row.updated_at) * 1000).toISOString() : null,
      });
    },

    async handleAdminUpdateMaintenanceNotifTexts(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/maintenance/notif-texts");
      const body = ctx.body || {};
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const adminId = String(ctx.user.id);

      const prevRow = await ctx.db.get(
        `SELECT sections FROM ${p}app_content WHERE id = :id`,
        { ":id": MAINTENANCE_NOTIF_CONTENT_ID }
      );
      let prevStart = "";
      let prevEnd = "";
      if (prevRow?.sections) {
        const asArr = safeParseJsonArray(prevRow.sections, null);
        if (Array.isArray(asArr)) {
          for (const entry of asArr) {
            if (entry?.heading === "start_message" && typeof entry.body === "string") {
              prevStart = entry.body.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
            } else if (entry?.heading === "end_message" && typeof entry.body === "string") {
              prevEnd = entry.body.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
            }
          }
        } else {
          const prev = safeParseJsonObject(prevRow.sections, {});
          if (typeof prev.start_message === "string") {
            prevStart = prev.start_message.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
          }
          if (typeof prev.end_message === "string") {
            prevEnd = prev.end_message.trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN);
          }
        }
      }

      const startMessage =
        body.start_message !== undefined
          ? String(body.start_message ?? "").trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN)
          : prevStart;
      const endMessage =
        body.end_message !== undefined
          ? String(body.end_message ?? "").trim().slice(0, MAINTENANCE_NOTIF_MAX_LEN)
          : prevEnd;

      const stored = {
        start_message: startMessage,
        end_message: endMessage,
      };
      await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, version, updated_at, updated_by)
         VALUES (:id, 'maintenance_notif', :sections, '1', :nowSec, :adminId)
         ON CONFLICT(id) DO UPDATE SET
           sections = excluded.sections,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        {
          ":id": MAINTENANCE_NOTIF_CONTENT_ID,
          ":sections": JSON.stringify(stored),
          ":nowSec": nowSec,
          ":adminId": adminId,
        }
      );

      return ctx.json({
        status: "success",
        start_message: startMessage || DEFAULT_MAINTENANCE_NOTIF_TEXTS.start_message,
        end_message: endMessage || DEFAULT_MAINTENANCE_NOTIF_TEXTS.end_message,
        start_is_default: !startMessage,
        end_is_default: !endMessage,
        is_custom_start: Boolean(startMessage),
        is_custom_end: Boolean(endMessage),
        max_length: MAINTENANCE_NOTIF_MAX_LEN,
      });
    },

    async handleMarketList(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market");
      const nowMs = resolveCurrentMs(ctx);
      const res = await cloudflareBridge.getMarketList({ nowMs });
      const httpStatus = Number.isInteger(res?.httpStatus)
        ? res.httpStatus
        : res?.status === "error"
          ? 503
          : 200;
      const { httpStatus: _omitHttpStatus, ...payload } = res || {
        status: "error",
        message: "All market data sources failed",
      };
      return ctx.json(payload, httpStatus, { "Cache-Control": "no-store" });
    },

    async handleMarketOverview(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/overview");
      const nowMs = resolveCurrentMs(ctx);
      const res = await cloudflareBridge.getMarketOverview({ nowMs });
      const httpStatus = Number.isInteger(res?.httpStatus)
        ? res.httpStatus
        : res?.status === "error"
          ? 503
          : 200;
      const { httpStatus: _omitHttpStatus, ...payload } = res || {
        status: "error",
        message: "Market overview unavailable",
      };
      return ctx.json(payload, httpStatus, { "Cache-Control": "no-store" });
    },

    async handleMarketPrices(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/prices");
      // Defense-in-depth: Zone 3 enforces Telegram auth, verify trusted user identity here too
      if (!ctx.user || !ctx.user.id) {
        return ctx.json(
          {
            status: "error",
            code: "TELEGRAM_AUTH_REQUIRED",
            message: "Valid Telegram authentication is required",
          },
          401,
          { "Cache-Control": "no-store" }
        );
      }
      const nowMs = resolveCurrentMs(ctx);
      const rl = await cloudflareBridge.checkMarketRateLimit("market-prices", String(ctx.user.id), {
        maxRequests: 60,
        windowSec: 60,
        nowMs,
      });
      if (!rl.allowed) {
        return ctx.json(
          {
            status: "error",
            code: "RATE_LIMITED",
            message: "Rate limited",
            retry_after: rl.retryAfterSec,
          },
          429,
          {
            "Cache-Control": "no-store",
            "Retry-After": String(rl.retryAfterSec || 1),
          }
        );
      }
      const symbols = ctx.query.get("symbols") || "";
      const res = await cloudflareBridge.getMarketPrices(symbols, { nowMs });
      return ctx.json(res, 200, { "Cache-Control": "no-store" });
    },

    async handleMarketSinglePrice(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/price");
      const nowMs = resolveCurrentMs(ctx);
      if (ctx.user?.id) {
        const rl = await cloudflareBridge.checkMarketRateLimit("market-price", String(ctx.user.id), {
          maxRequests: 30,
          windowSec: 60,
          nowMs,
        });
        if (!rl.allowed) {
          return ctx.json(
            {
              status: "error",
              code: "RATE_LIMITED",
              message: "Rate limited",
              retry_after: rl.retryAfterSec,
            },
            429,
            {
              "Cache-Control": "no-store",
              "Retry-After": String(rl.retryAfterSec || 1),
            }
          );
        }
      }
      const rawSymbol = ctx.query.has("symbol") ? ctx.query.get("symbol") : "";
      const res = await cloudflareBridge.getSingleMarketPrice(rawSymbol, { nowMs });
      const httpStatus = Number.isInteger(res?.httpStatus)
        ? res.httpStatus
        : res?.status === "error"
          ? 404
          : 200;
      const { httpStatus: _omitHttpStatus, ...payload } = res || {
        status: "error",
        message: "Price not available",
      };
      if (httpStatus !== 200 || payload.status === "error") {
        return ctx.json(payload, httpStatus, { "Cache-Control": "no-store" });
      }
      const canonical = normalizeMarketTargetSymbol(payload.symbol);
      if (ctx.user?.id && canonical && typeof payload.price === "number" && payload.price > 0) {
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
      return ctx.json(payload, 200, { "Cache-Control": "no-store" });
    },

    async handleMarketSearch(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/market/search");
      const nowMs = resolveCurrentMs(ctx);
      const q = ctx.query.get("q") || ctx.query.get("query") || "";
      const res = await cloudflareBridge.searchMarketCoins(q, { nowMs });
      return ctx.json(res, 200, { "Cache-Control": "no-store" });
    },

    async handleForexList(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/forex");
      const nowMs = resolveCurrentMs(ctx);
      const res = await cloudflareBridge.getForexPairs({ nowMs });
      return ctx.json(res, 200, { "Cache-Control": "no-store" });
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

    async handleSessionEnd(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/sessions/end");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const fenceRow = await ctx.db.get(
        `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(fenceRow?.allowed || 0) !== 1) {
        return ctx.json(
          {
            status: "error",
            code: "SESSION_END_FENCED",
            message: "Session termination blocked by active maintenance or account deletion",
          },
          503
        );
      }

      await ctx.db.run(
        `UPDATE ${p}users
         SET last_active_at = 0,
             updated_at = :nowSec
         WHERE telegram_id = :uid
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );

      const cutoffSec = nowSec - 360;
      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}users
         WHERE last_active_at > 0
           AND (last_active_at >= :cutoffSec OR last_active_at >= unixepoch() - 360)`,
        { ":cutoffSec": cutoffSec }
      );
      return ctx.json({
        status: "success",
        online_count: Math.max(0, Number(countRow?.cnt || 0)),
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
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      return ctx.json({ status: "success", read_all: true });
    },

    async handleGetWalletMissions(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/missions");
      const uid = String(ctx.user.id);
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const todayStr = getTehranDateString(nowMs);
      const weekStartStr = getTehranWeekStart(todayStr);
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);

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
        const effectiveRewardAmount = computeEffectiveRewardAmount(def.tokenAmount, isPremium);
        const missionName = def.missionName || missionId;
        missions.push({
          id: missionId,
          mission_id: missionId,
          mission_name: missionName,
          name: missionName,
          title: missionName,
          description: def.description,
          reward: effectiveRewardAmount,
          reward_amount: effectiveRewardAmount,
          base_reward_amount: def.tokenAmount,
          reward_label: missionName,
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

      missions.sort((a, b) => Number(a.sort_order || 99) - Number(b.sort_order || 99));

      return ctx.json({
        status: "success",
        missions,
        date: todayStr,
        week_start: weekStartStr,
        is_premium: isPremium,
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
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const todayStr = getTehranDateString(nowMs);
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);

      const emergency = await ctx.db
        .get(
          `SELECT disable_wheel, disable_reward_engine
           FROM ${p}reward_emergency_controls WHERE id = 1`
        )
        .catch(() => null);
      const cfg = await ctx.db
        .get(`SELECT * FROM ${p}wheel_config WHERE id = 1`)
        .catch(() => null);
      const rewardRows = await ctx.db.all(
        `SELECT id, reward_type, reward_amount, reward_label, weight, metadata
         FROM ${p}wheel_rewards
         WHERE is_active = 1
         ORDER BY id ASC`
      );

      const wheelDisabled =
        Number(emergency?.disable_wheel || 0) === 1 ||
        Number(emergency?.disable_reward_engine || 0) === 1 ||
        (cfg ? Number(cfg.is_enabled) === 0 : false);
      const maintenanceMode = Boolean(cfg && Number(cfg.maintenance_mode) === 1);
      const dailySpinEnabled = cfg ? Number(cfg.daily_spin_enabled) !== 0 : true;
      const maxSpins = isPremium
        ? Math.max(5, Number(cfg?.max_spins_per_user || 3))
        : Math.max(1, Number(cfg?.max_spins_per_user || 3));

      const dailyRowsToday = await ctx.db.all(
        `SELECT id, status, expires_at
         FROM ${p}wheel_spins
         WHERE user_id = :uid AND spin_type = 'daily' AND spin_date = :today
         ORDER BY id ASC`,
        { ":uid": uid, ":today": todayStr }
      );
      const usedDailyToday = (dailyRowsToday || []).filter((r) => r.status === "used").length;
      const availableDailyRows = (dailyRowsToday || []).filter((r) => {
        if (r.status !== "available") return false;
        const expSec = parseTimestampSec(r.expires_at);
        return expSec === null || expSec > nowSec;
      });

      let dailyRemaining = 0;
      if (!wheelDisabled && !maintenanceMode && dailySpinEnabled) {
        dailyRemaining = Math.max(
          availableDailyRows.length,
          Math.max(0, maxSpins - usedDailyToday)
        );
      }

      const bonusRows = await ctx.db.all(
        `SELECT id, spin_type, source, expires_at, created_at
         FROM ${p}wheel_spins
         WHERE user_id = :uid
           AND spin_type != 'daily'
           AND status = 'available'
           AND (expires_at IS NULL OR expires_at > :nowSec)
         ORDER BY id ASC`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      const isTypeEnabled = (st) => {
        if (!cfg) return true;
        if (st === "daily") return Number(cfg.daily_spin_enabled) !== 0;
        if (st === "premium") return Number(cfg.premium_spin_enabled) !== 0;
        if (st === "campaign") return Number(cfg.campaign_spin_enabled) !== 0;
        if (st === "referral") return Number(cfg.referral_spin_enabled) !== 0;
        if (st === "mission") return Number(cfg.mission_spin_enabled) !== 0;
        return true;
      };
      const eligibleBonusSpins = wheelDisabled || maintenanceMode
        ? []
        : (bonusRows || []).filter((b) => isTypeEnabled(b.spin_type));

      const totalAvailable = wheelDisabled || maintenanceMode
        ? 0
        : dailyRemaining + eligibleBonusSpins.length;

      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const segments = (rewardRows || []).map((r) => ({
        id: r.id,
        type: r.reward_type,
        reward_type: r.reward_type,
        amount: Number(r.reward_amount || 0),
        reward_amount: Number(r.reward_amount || 0),
        label: r.reward_label || "",
        reward_label: r.reward_label || "",
        weight: Number(r.weight || 1),
        metadata: safeParseJsonObject(r.metadata, {}),
      }));

      return ctx.json({
        status: "success",
        daily_spin: {
          available: dailyRemaining > 0,
          spin_id: availableDailyRows[0]?.id ?? null,
          remaining: dailyRemaining,
        },
        premium_spins: eligibleBonusSpins.length,
        bonus_spins: eligibleBonusSpins.map((s) => ({
          id: s.id,
          spin_type: s.spin_type,
          source: s.source,
          expires_at: s.expires_at ?? null,
        })),
        total_available: totalAvailable,
        total_allowed: maxSpins,
        spins_used: usedDailyToday,
        next_reset_at: getNextTehranMidnightISO(nowMs),
        config: {
          is_enabled: !wheelDisabled,
          segment_count: Number(cfg?.segment_count || 8),
          maintenance_mode: maintenanceMode,
        },
        can_spin: totalAvailable > 0,
        free_spins_remaining: dailyRemaining,
        balance: bal.balance,
        segments,
      });
    },

    async handleWheelSpin(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/wheel/spin");
      const uid = String(ctx.user.id);
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const todayStr = getTehranDateString(nowMs);

      const emergency = await ctx.db
        .get(
          `SELECT disable_wheel, disable_reward_engine
           FROM ${p}reward_emergency_controls WHERE id = 1`
        )
        .catch(() => null);
      if (
        Number(emergency?.disable_wheel || 0) === 1 ||
        Number(emergency?.disable_reward_engine || 0) === 1
      ) {
        return ctx.json(
          { status: "error", code: "WHEEL_DISABLED", message: "Wheel is temporarily disabled" },
          403
        );
      }

      const cfg = await ctx.db
        .get(`SELECT * FROM ${p}wheel_config WHERE id = 1`)
        .catch(() => null);
      if (cfg) {
        if (Number(cfg.is_enabled) === 0) {
          return ctx.json(
            { status: "error", code: "WHEEL_DISABLED", message: "Wheel is disabled" },
            403
          );
        }
        if (Number(cfg.maintenance_mode) === 1) {
          return ctx.json(
            { status: "error", code: "WHEEL_MAINTENANCE", message: "Wheel under maintenance" },
            503
          );
        }
      }

      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
      const maxSpins = isPremium
        ? Math.max(5, Number(cfg?.max_spins_per_user || 3))
        : Math.max(1, Number(cfg?.max_spins_per_user || 3));

      const isTypeEnabled = (st) => {
        if (!cfg) return true;
        if (st === "daily") return Number(cfg.daily_spin_enabled) !== 0;
        if (st === "premium") return Number(cfg.premium_spin_enabled) !== 0;
        if (st === "campaign") return Number(cfg.campaign_spin_enabled) !== 0;
        if (st === "referral") return Number(cfg.referral_spin_enabled) !== 0;
        if (st === "mission") return Number(cfg.mission_spin_enabled) !== 0;
        return true;
      };

      const fenceCheckRow = await ctx.db.get(
        `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(fenceCheckRow?.allowed || 0) !== 1) {
        return ctx.json(
          {
            status: "error",
            code: "WHEEL_SPIN_FENCED",
            message: "Wheel spin blocked by active maintenance or account deletion",
          },
          503
        );
      }

      let consumedSpinId = null;
      let consumedSpinType = null;
      let consumedViaInsert = false;
      const requestedSpinId = ctx.body?.spin_id;

      if (requestedSpinId !== undefined && requestedSpinId !== null && requestedSpinId !== "") {
        const sid = Number(requestedSpinId);
        if (!Number.isInteger(sid) || sid <= 0) {
          return ctx.json(
            { status: "error", code: "INVALID_SPIN_ID", message: "spin_id must be a positive integer" },
            422
          );
        }
        const spinRow = await ctx.db.get(
          `SELECT id, spin_type, status, expires_at
           FROM ${p}wheel_spins
           WHERE id = :sid AND user_id = :uid`,
          { ":sid": sid, ":uid": uid }
        );
        if (!spinRow || spinRow.status !== "available") {
          return ctx.json(
            { status: "error", code: "SPIN_NOT_AVAILABLE", message: "Spin is not available" },
            409
          );
        }
        const expSec = parseTimestampSec(spinRow.expires_at);
        if (expSec !== null && expSec <= nowSec) {
          return ctx.json(
            { status: "error", code: "SPIN_NOT_AVAILABLE", message: "Spin has expired" },
            409
          );
        }
        if (!isTypeEnabled(spinRow.spin_type)) {
          return ctx.json(
            { status: "error", code: "WHEEL_DISABLED", message: `${spinRow.spin_type} spins are currently disabled` },
            403
          );
        }
        const upd = await ctx.db.run(
          `UPDATE ${p}wheel_spins
           SET status = 'used', used_at = :nowSec
           WHERE id = :sid
             AND user_id = :uid
             AND status = 'available'
             AND (expires_at IS NULL OR expires_at > :nowSec)
             AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":sid": sid, ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(upd?.rowsAffected ?? upd?.changes ?? 0) !== 1) {
          return ctx.json(
            { status: "error", code: "SPIN_NOT_AVAILABLE", message: "Spin is no longer available" },
            409
          );
        }
        consumedSpinId = sid;
        consumedSpinType = spinRow.spin_type;
      } else {
        // 1. Try existing available daily spin for today (if daily enabled)
        if (isTypeEnabled("daily")) {
          const availDaily = await ctx.db.get(
            `SELECT id FROM ${p}wheel_spins
             WHERE user_id = :uid
               AND spin_type = 'daily'
               AND spin_date = :today
               AND status = 'available'
               AND (expires_at IS NULL OR expires_at > :nowSec)
             ORDER BY id ASC LIMIT 1`,
            { ":uid": uid, ":today": todayStr, ":nowSec": nowSec }
          );
          if (availDaily) {
            const upd = await ctx.db.run(
              `UPDATE ${p}wheel_spins
               SET status = 'used', used_at = :nowSec
               WHERE id = :sid
                 AND user_id = :uid
                 AND status = 'available'
                 AND (expires_at IS NULL OR expires_at > :nowSec)
                 AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
              { ":sid": availDaily.id, ":uid": uid, ":nowSec": nowSec }
            );
            if (Number(upd?.rowsAffected ?? upd?.changes ?? 0) === 1) {
              consumedSpinId = Number(availDaily.id);
              consumedSpinType = "daily";
            }
          }

          // 2. Otherwise atomically allocate + consume one daily spin up to maxSpins
          if (consumedSpinId === null) {
            const ins = await ctx.db.run(
              `INSERT INTO ${p}wheel_spins
                 (user_id, spin_type, source, status, spin_date, created_at, used_at)
               SELECT :uid, 'daily', 'daily_free', 'used', :today, :nowSec, :nowSec
               FROM (SELECT 1)
               WHERE (
                 SELECT COUNT(*) FROM ${p}wheel_spins
                 WHERE user_id = :uid AND spin_type = 'daily' AND spin_date = :today
                   AND (status = 'used' OR (status = 'available' AND (expires_at IS NULL OR expires_at > :nowSec)))
               ) < :maxSpins
                 AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
              { ":uid": uid, ":today": todayStr, ":nowSec": nowSec, ":maxSpins": maxSpins }
            );
            if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 1) {
              if (ins?.lastInsertRowid) {
                consumedSpinId = Number(ins.lastInsertRowid);
              } else {
                const lastRow = await ctx.db.get(
                  `SELECT id FROM ${p}wheel_spins WHERE user_id = :uid AND spin_date = :today ORDER BY id DESC LIMIT 1`,
                  { ":uid": uid, ":today": todayStr }
                );
                consumedSpinId = Number(lastRow?.id || 0);
              }
              consumedSpinType = "daily";
              consumedViaInsert = true;
            }
          }
        }

        // 3. Fallback to any available unexpired bonus spin whose type is enabled
        if (consumedSpinId === null) {
          const bonusCandidates = await ctx.db.all(
            `SELECT id, spin_type FROM ${p}wheel_spins
             WHERE user_id = :uid
               AND spin_type != 'daily'
               AND status = 'available'
               AND (expires_at IS NULL OR expires_at > :nowSec)
             ORDER BY id ASC`,
            { ":uid": uid, ":nowSec": nowSec }
          );
          for (const cand of bonusCandidates || []) {
            if (!isTypeEnabled(cand.spin_type)) continue;
            const upd = await ctx.db.run(
              `UPDATE ${p}wheel_spins
               SET status = 'used', used_at = :nowSec
               WHERE id = :sid
                 AND user_id = :uid
                 AND status = 'available'
                 AND (expires_at IS NULL OR expires_at > :nowSec)
                 AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
              { ":sid": cand.id, ":uid": uid, ":nowSec": nowSec }
            );
            if (Number(upd?.rowsAffected ?? upd?.changes ?? 0) === 1) {
              consumedSpinId = Number(cand.id);
              consumedSpinType = cand.spin_type;
              break;
            }
          }
        }

        if (consumedSpinId === null) {
          return ctx.json(
            { status: "error", code: "NO_SPINS", message: "No spins available" },
            409
          );
        }
      }

      const pool = await ctx.db.all(
        `SELECT id, reward_type, reward_amount, reward_label, weight, metadata
         FROM ${p}wheel_rewards
         WHERE is_active = 1
         ORDER BY id ASC`
      );

      let chosen = null;
      if (pool && pool.length > 0) {
        const weights = pool.map((item) => Math.max(0, Number(item.weight || 0)));
        const totalWeight = weights.reduce((acc, w) => acc + w, 0);
        if (totalWeight > 0) {
          let r = randomFloatUnit() * totalWeight;
          for (let i = 0; i < pool.length; i++) {
            r -= weights[i];
            if (r <= 0) {
              chosen = pool[i];
              break;
            }
          }
          if (!chosen) chosen = pool[pool.length - 1];
        } else {
          chosen = pool[Math.floor(randomFloatUnit() * pool.length)];
        }
      }

      const rewardType = chosen ? String(chosen.reward_type || "no_reward") : "no_reward";
      const rewardAmount = chosen ? Math.max(0, Math.floor(Number(chosen.reward_amount || 0))) : 0;
      const rewardLabel = chosen ? String(chosen.reward_label || "") : "جایزه‌ای تنظیم نشده است";
      const rewardMeta = chosen ? safeParseJsonObject(chosen.metadata, {}) : {};

      const grantedBonusSpinIds = [];
      async function rollbackConsumedSpin() {
        if (consumedSpinId === null) return;
        await ctx.db.run(
          `DELETE FROM ${p}wheel_history WHERE user_id = :uid AND spin_id = :sid`,
          { ":uid": uid, ":sid": consumedSpinId }
        ).catch(() => {});
        for (const bonusId of grantedBonusSpinIds) {
          await ctx.db.run(
            `DELETE FROM ${p}wheel_spins WHERE id = :bid AND user_id = :uid`,
            { ":bid": bonusId, ":uid": uid }
          ).catch(() => {});
        }
        if (consumedViaInsert) {
          await ctx.db.run(
            `DELETE FROM ${p}wheel_spins WHERE id = :sid AND user_id = :uid`,
            { ":sid": consumedSpinId, ":uid": uid }
          ).catch(() => {});
        } else {
          await ctx.db.run(
            `UPDATE ${p}wheel_spins SET status = 'available', used_at = NULL WHERE id = :sid AND user_id = :uid`,
            { ":sid": consumedSpinId, ":uid": uid }
          ).catch(() => {});
        }
      }

      let creditRes = null;
      try {
        const histIns = await ctx.db.run(
          `INSERT INTO ${p}wheel_history
             (user_id, spin_id, reward_type, reward_amount, reward_label, spin_type, metadata, created_at)
           SELECT :uid, :sid, :rtype, :ramt, :rlbl, :stype, :meta, :nowSec
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          {
            ":uid": uid,
            ":sid": consumedSpinId,
            ":rtype": rewardType,
            ":ramt": rewardAmount,
            ":rlbl": rewardLabel,
            ":stype": consumedSpinType || "daily",
            ":meta": JSON.stringify({ ...rewardMeta, reward_id: chosen?.id ?? null }),
            ":nowSec": nowSec,
          }
        );
        if (Number(histIns?.rowsAffected ?? histIns?.changes ?? 0) === 0) {
          throw new Error("WHEEL_SPIN_FENCED: Wheel history insert blocked by active maintenance or account deletion");
        }

        if (rewardType === "spin" && rewardAmount > 0) {
          const expSec = nowSec + 7 * 86400;
          const count = Math.min(10, rewardAmount);
          for (let i = 0; i < count; i++) {
            const bIns = await ctx.db.run(
              `INSERT INTO ${p}wheel_spins
                 (user_id, spin_type, source, status, spin_date, expires_at, created_at)
               SELECT :uid, 'premium', 'wheel_bonus', 'available', :today, :expSec, :nowSec
               FROM (SELECT 1)
               WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
              { ":uid": uid, ":today": todayStr, ":expSec": expSec, ":nowSec": nowSec }
            );
            if (Number(bIns?.rowsAffected ?? bIns?.changes ?? 0) === 0) {
              throw new Error("WHEEL_SPIN_FENCED: Bonus spin grant blocked by active maintenance or account deletion");
            }
            if (bIns?.lastInsertRowid) {
              grantedBonusSpinIds.push(Number(bIns.lastInsertRowid));
            }
          }
        } else if (rewardAmount > 0) {
          creditRes = await creditTokens(
            ctx.db,
            {
              userId: uid,
              amount: rewardAmount,
              txType: "wheel_reward",
              description: rewardLabel || `Wheel reward (${rewardType})`,
              refId: `wheel:${uid}:${todayStr}:${consumedSpinId}`,
              source: "wheel",
              metadata: {
                spin_id: consumedSpinId,
                spin_type: consumedSpinType,
                reward_id: chosen?.id ?? null,
                reward_type: rewardType,
              },
              nowSec,
            },
            { prefix: p, requireActiveUser: true, nowSec }
          );
        }
      } catch (grantErr) {
        await rollbackConsumedSpin();
        const errMsg = String(grantErr?.message || "");
        if (errMsg.includes("LEDGER_MAINTENANCE_LOCKED") || errMsg.includes("WHEEL_SPIN_FENCED")) {
          return ctx.json(
            {
              status: "error",
              code: "WHEEL_SPIN_FENCED",
              message: "Wheel spin blocked by active maintenance or account deletion",
            },
            503
          );
        }
        throw grantErr;
      }

      const bal = creditRes ? { balance: creditRes.balance } : await getBalance(ctx.db, uid, { prefix: p });
      return ctx.json({
        status: "success",
        spin_id: consumedSpinId,
        spin_type: consumedSpinType,
        reward: {
          id: chosen?.id ?? null,
          type: rewardType,
          reward_type: rewardType,
          amount: rewardAmount,
          reward_amount: rewardAmount,
          label: rewardLabel,
          reward_label: rewardLabel,
        },
        balance: bal.balance,
        new_balance: bal.balance,
        new_tier: computeWalletTier(bal.balance),
        tx_id: creditRes?.transaction?.id ?? null,
      });
    },

    async handleWheelHistory(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wheel/history");
      const uid = String(ctx.user.id);
      const offset = Math.max(0, parseInt(ctx.query.get("offset") || "0", 10) || 0);
      const limit = Math.max(1, Math.min(50, parseInt(ctx.query.get("limit") || "20", 10) || 20));
      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}wheel_history WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const total = Number(countRow?.cnt || 0);
      const rows = await ctx.db.all(
        `SELECT id, spin_id, reward_type, reward_amount, reward_label, spin_type, metadata, created_at
         FROM ${p}wheel_history
         WHERE user_id = :uid
         ORDER BY created_at DESC, id DESC
         LIMIT :lim OFFSET :off`,
        { ":uid": uid, ":lim": limit, ":off": offset }
      );
      const history = (rows || []).map((r) => ({
        ...r,
        reward_amount: Number(r.reward_amount || 0),
        metadata: safeParseJsonObject(r.metadata, {}),
      }));
      return ctx.json({
        status: "success",
        total,
        offset,
        limit,
        hasMore: offset + history.length < total,
        history,
      });
    },

    async handleReferralLeaderboard(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/leaderboard");
      const rawLimit = Number(ctx.query?.get("limit") || 50);
      const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 50;

      const rows = await ctx.db.all(
        `SELECT
           r.inviter_id AS user_id,
           u.username,
           u.first_name,
           COUNT(*) AS total_invites,
           SUM(CASE WHEN r.channel_verified = 1 THEN 1 ELSE 0 END) AS active_invites,
           SUM(CASE WHEN r.rewarded = 1 THEN 1 ELSE 0 END) AS rewarded_invites
         FROM ${p}referrals r
         LEFT JOIN ${p}users u ON u.telegram_id = r.inviter_id
         WHERE COALESCE(r.status, 'active') = 'active'
         GROUP BY r.inviter_id, u.username, u.first_name
         ORDER BY total_invites DESC, active_invites DESC, r.inviter_id ASC
         LIMIT :lim`,
        { ":lim": limit }
      );

      const leaderboard = (rows || []).map((r, idx) => {
        const activeInvites = Number(r.active_invites || 0);
        return {
          rank: idx + 1,
          user_id: String(r.user_id),
          username: r.username || null,
          first_name: r.first_name || null,
          total_invites: Number(r.total_invites || 0),
          active_invites: activeInvites,
          rewarded_invites: Number(r.rewarded_invites || 0),
          level: computeReferralLevel(activeInvites),
        };
      });

      return ctx.json({
        status: "success",
        leaderboard,
        total: leaderboard.length,
      });
    },

    async handleSubmitMembershipRequest(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/request");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const earlyFenceCheck = await ctx.db.get(
        `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (!earlyFenceCheck) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "MEMBERSHIP_REQUEST_FENCED",
            message: "Membership request blocked by active maintenance or account deletion",
          },
          503
        );
      }

      // 1. Validate exchange UID format
      const exchangeUid = String(ctx.body?.uid ?? ctx.body?.exchange_uid ?? "").trim();
      if (!exchangeUid) {
        return ctx.json({ ok: false, status: "error", code: "MISSING_UID", message: "exchange_uid is required" }, 400);
      }
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(exchangeUid)) {
        return ctx.json(
          { ok: false, status: "error", code: "INVALID_UID", message: "UID must be 4-64 alphanumeric, underscore, or hyphen characters" },
          400
        );
      }

      // 2. Check active requirement & exchange name
      const activeRequirement = await ctx.db.get(
        `SELECT * FROM ${p}membership_requirements WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const suppliedExchange = String(ctx.body?.exchange ?? ctx.body?.exchange_name ?? "").trim();
      const exchangeName = suppliedExchange || (activeRequirement?.exchange_name ? String(activeRequirement.exchange_name).trim() : "");
      if (!exchangeName) {
        return ctx.json({ ok: false, status: "error", code: "MISSING_EXCHANGE", message: "exchange name is required" }, 400);
      }
      if (
        activeRequirement &&
        activeRequirement.exchange_name &&
        suppliedExchange &&
        suppliedExchange.toLowerCase() !== String(activeRequirement.exchange_name).trim().toLowerCase()
      ) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "EXCHANGE_NOT_MATCHING_REQUIREMENT",
            message: `Exchange must match active requirement (${activeRequirement.exchange_name})`,
          },
          403
        );
      }

      // 3. Check active rules acceptance
      const activeRules = await ctx.db.get(
        `SELECT version FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      let acceptedRulesVersion = null;
      if (activeRules) {
        acceptedRulesVersion = Number(activeRules.version);
        const acceptance = await ctx.db.get(
          `SELECT id FROM ${p}membership_rule_acceptances
           WHERE telegram_id = :uid AND rules_version = :ver LIMIT 1`,
          { ":uid": uid, ":ver": acceptedRulesVersion }
        );
        if (!acceptance) {
          return ctx.json(
            {
              ok: false,
              status: "error",
              code: "RULES_NOT_ACCEPTED",
              error: "Premium rules must be accepted before submitting a request",
              message: "Active membership rules must be accepted before submitting a request",
              active_version: acceptedRulesVersion,
              required_rules_version: acceptedRulesVersion,
            },
            403
          );
        }
      }

      // 4. Validate membership state-machine transition (`fromStatus -> PENDING`)
      const memberRow = await ctx.db.get(
        `SELECT id, membership_level, membership_status, expire_at FROM ${p}membership_users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      let currentStatus = memberRow ? String(memberRow.membership_status || "INACTIVE").toUpperCase() : "INACTIVE";
      const expireAtSec = parseTimestampSec(memberRow?.expire_at);
      if (currentStatus === "APPROVED" && expireAtSec !== null && expireAtSec <= nowSec) {
        currentStatus = "EXPIRED";
      }

      const existingPending = await ctx.db.get(
        `SELECT id FROM ${p}membership_requests WHERE telegram_id = :uid AND status = 'PENDING' LIMIT 1`,
        { ":uid": uid }
      );
      if (existingPending || currentStatus === "PENDING") {
        return ctx.json(
          { ok: false, status: "error", code: "DUPLICATE_REQUEST", message: "You already have a pending membership request" },
          409
        );
      }
      if (!isMembershipTransitionAllowed(currentStatus, "PENDING")) {
        const reason =
          currentStatus === "APPROVED"
            ? "ALREADY_APPROVED"
            : currentStatus === "SUSPENDED"
              ? "ACCOUNT_SUSPENDED"
              : "INVALID_STATE";
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "INVALID_TRANSITION",
            reason,
            error: `Cannot submit request from status ${currentStatus}`,
            message: `Cannot submit membership request from status '${currentStatus}'`,
            details: { from: currentStatus, to: "PENDING", reason },
          },
          409
        );
      }

      // 5. Reject duplicate UID across PENDING/APPROVED requests for this exchange
      const duplicateUid = await ctx.db.get(
        `SELECT id FROM ${p}membership_requests
         WHERE LOWER(exchange_name) = LOWER(:exname)
           AND LOWER(exchange_uid) = LOWER(:exuid)
           AND status IN ('PENDING', 'APPROVED')
         LIMIT 1`,
        { ":exname": exchangeName, ":exuid": exchangeUid }
      );
      if (duplicateUid) {
        return ctx.json(
          { ok: false, status: "error", code: "DUPLICATE_UID", message: "This exchange UID is already registered" },
          409
        );
      }

      // 6. Persist request atomically with R33 writer fence + concurrent duplicate guards
      const note = String(ctx.body?.note || "").trim().slice(0, 500) || null;
      const reqId = `mreq_${uid}_${nowSec}_${Math.random().toString(36).slice(2, 10)}`;
      const fenceSql = buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec");

      const ins = await ctx.db.run(
        `INSERT INTO ${p}membership_requests
           (id, telegram_id, exchange_name, exchange_uid, status, note, submitted_at, rules_version, created_at, updated_at)
         SELECT :id, :uid, :exname, :exuid, 'PENDING', :note, :nowSec, :rver, :nowSec, :nowSec
         FROM (SELECT 1)
         WHERE ${fenceSql}
           AND NOT EXISTS (
             SELECT 1 FROM ${p}membership_requests
             WHERE telegram_id = :uid AND status = 'PENDING'
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${p}membership_requests
             WHERE LOWER(exchange_name) = LOWER(:exname)
               AND LOWER(exchange_uid) = LOWER(:exuid)
               AND status IN ('PENDING', 'APPROVED')
           )`,
        {
          ":id": reqId,
          ":uid": uid,
          ":exname": exchangeName,
          ":exuid": exchangeUid,
          ":note": note,
          ":nowSec": nowSec,
          ":rver": acceptedRulesVersion,
        }
      );
      if (Number(ins?.rowsAffected ?? ins?.changes ?? 0) === 0) {
        const racePending = await ctx.db.get(
          `SELECT id FROM ${p}membership_requests WHERE telegram_id = :uid AND status = 'PENDING' LIMIT 1`,
          { ":uid": uid }
        );
        if (racePending) {
          return ctx.json(
            { ok: false, status: "error", code: "DUPLICATE_REQUEST", message: "You already have a pending membership request" },
            409
          );
        }
        const raceUid = await ctx.db.get(
          `SELECT id FROM ${p}membership_requests
           WHERE LOWER(exchange_name) = LOWER(:exname)
             AND LOWER(exchange_uid) = LOWER(:exuid)
             AND status IN ('PENDING', 'APPROVED')
           LIMIT 1`,
          { ":exname": exchangeName, ":exuid": exchangeUid }
        );
        if (raceUid) {
          return ctx.json(
            { ok: false, status: "error", code: "DUPLICATE_UID", message: "This exchange UID is already registered" },
            409
          );
        }
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "MEMBERSHIP_REQUEST_FENCED",
            message: "Membership request blocked by active maintenance or account deletion",
          },
          503
        );
      }

      const muId = memberRow?.id || `mu_${uid}`;
      const muUpsert = await ctx.db.run(
        `INSERT INTO ${p}membership_users
           (id, telegram_id, username, first_name, last_name, membership_level, membership_status, membership_source, current_requirement_id, created_at, updated_at)
         SELECT :muid, :uid, :uname, :fname, :lname, 'FREE', 'PENDING', 'EXCHANGE', :reqRef, :nowSec, :nowSec
         FROM (SELECT 1)
         WHERE ${fenceSql}
         ON CONFLICT(telegram_id) DO UPDATE SET
           username = COALESCE(excluded.username, ${p}membership_users.username),
           first_name = COALESCE(excluded.first_name, ${p}membership_users.first_name),
           last_name = COALESCE(excluded.last_name, ${p}membership_users.last_name),
           membership_status = 'PENDING',
           membership_source = 'EXCHANGE',
           current_requirement_id = COALESCE(excluded.current_requirement_id, ${p}membership_users.current_requirement_id),
           updated_at = excluded.updated_at
         WHERE ${fenceSql}`,
        {
          ":muid": muId,
          ":uid": uid,
          ":uname": ctx.user.username || null,
          ":fname": ctx.user.first_name || null,
          ":lname": ctx.user.last_name || null,
          ":reqRef": activeRequirement?.id || null,
          ":nowSec": nowSec,
        }
      );
      if (Number(muUpsert?.rowsAffected ?? muUpsert?.changes ?? 0) === 0) {
        await ctx.db.run(`DELETE FROM ${p}membership_requests WHERE id = :id`, { ":id": reqId }).catch(() => {});
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "MEMBERSHIP_REQUEST_FENCED",
            message: "Membership request blocked by active maintenance or account deletion",
          },
          503
        );
      }

      const auditId = `mal_${uid}_${nowSec}_${Math.floor(Math.random() * 10000)}`;
      await ctx.db
        .run(
          `INSERT INTO ${p}membership_audit_logs
             (id, admin_id, admin_username, target_telegram_id, request_id, action, level_before, level_after, status_before, status_after, detail, requirement_id, created_at)
           VALUES (:aid, :uid, :uname, :uid, :reqId, 'USER_SUBMIT_REQUEST', :lbefore, :lafter, :sbefore, 'PENDING', :detail, :reqRef, :nowSec)`,
          {
            ":aid": auditId,
            ":uid": uid,
            ":uname": ctx.user.username || null,
            ":reqId": reqId,
            ":lbefore": memberRow?.membership_level || "FREE",
            ":lafter": memberRow?.membership_level || "FREE",
            ":sbefore": currentStatus,
            ":detail": JSON.stringify({ exchange: exchangeName, rules_version: acceptedRulesVersion }),
            ":reqRef": activeRequirement?.id || null,
            ":nowSec": nowSec,
          }
        )
        .catch(() => {});

      return ctx.json(
        {
          ok: true,
          status: "success",
          request_id: reqId,
          membership_status: "PENDING",
          data: {
            id: reqId,
            status: "PENDING",
            exchange: exchangeName,
            exchange_name: exchangeName,
            uid: exchangeUid,
            exchange_uid: exchangeUid,
            rules_version: acceptedRulesVersion,
            requirement_version: activeRequirement ? Number(activeRequirement.version) : null,
            submitted_at: nowSec,
          },
        },
        201
      );
    },

    async handleMembershipWelcomeShown(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/welcome-shown");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const fenceSql = buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec");
      const muId = `mu_${uid}`;
      const upd = await ctx.db.run(
        `INSERT INTO ${p}membership_users
           (id, telegram_id, username, first_name, last_name, membership_level, membership_status, membership_source, welcome_shown, created_at, updated_at)
         SELECT :muid, :uid, :uname, :fname, :lname, 'FREE', 'INACTIVE', 'MANUAL', 1, :nowSec, :nowSec
         FROM (SELECT 1)
         WHERE ${fenceSql}
         ON CONFLICT(telegram_id) DO UPDATE SET
           welcome_shown = 1,
           updated_at = excluded.updated_at
         WHERE ${fenceSql}`,
        {
          ":muid": muId,
          ":uid": uid,
          ":uname": ctx.user.username || null,
          ":fname": ctx.user.first_name || null,
          ":lname": ctx.user.last_name || null,
          ":nowSec": nowSec,
        }
      );
      if (Number(upd?.rowsAffected ?? upd?.changes ?? 0) === 0) {
        return ctx.json(
          {
            ok: false,
            status: "error",
            code: "MEMBERSHIP_WELCOME_FENCED",
            message: "Welcome update blocked by active maintenance or account deletion",
          },
          503
        );
      }
      return ctx.json({
        ok: true,
        status: "success",
        welcome_shown: true,
        data: { marked: true, welcome_shown: true },
      });
    },

    async handleAdvertisementsPopups(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/advertisements/popups");
      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const uid = ctx.user?.id ? String(ctx.user.id) : null;

      if (uid) {
        const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
        if (isPremium) {
          const prefRow = await ctx.db
            .get(
              `SELECT ch_promotions FROM ${p}notification_settings WHERE user_id = :uid`,
              { ":uid": uid }
            )
            .catch(() => null);
          const pref = String(prefRow?.ch_promotions || "none");
          if (pref === "none") {
            return ctx.json({ status: "success", popup: null, popups: [] });
          }
        }
      }

      const activePopups = await ctx.db.all(
        `SELECT p.id, p.campaign_id, p.title, p.body_text, p.button_label, p.button_url,
           p.image_url, p.display_order, p.cooldown_seconds
         FROM ${p}ad_popups p
         JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         WHERE p.is_active = 1 AND c.status = 'active'
         ORDER BY p.display_order ASC, p.created_at ASC`
      );

      if (!activePopups || activePopups.length === 0) {
        return ctx.json({ status: "success", popup: null, popups: [] });
      }

      const eligible = [];
      for (const pop of activePopups) {
        const cooldownSec = Math.max(0, Number(pop.cooldown_seconds ?? 86400));
        if (uid) {
          const shownRow = await ctx.db
            .get(
              `SELECT sections FROM ${p}app_content WHERE id = :cid`,
              { ":cid": `adp_shown:${uid}:${pop.id}` }
            )
            .catch(() => null);
          if (shownRow?.sections) {
            const parsed = safeParseJsonObject(shownRow.sections, {});
            const shownAt = Number(parsed.shown_at || 0);
            if (shownAt > 0 && nowSec - shownAt < cooldownSec) {
              continue;
            }
          }
        }
        eligible.push({
          id: pop.id,
          campaign_id: pop.campaign_id,
          title: pop.title,
          body_text: pop.body_text,
          button_label: pop.button_label || "",
          button_url: pop.button_url || "",
          image_url: pop.image_url || "",
          cooldown_seconds: cooldownSec,
        });
      }

      return ctx.json({
        status: "success",
        popup: eligible[0] || null,
        popups: eligible,
      });
    },

    async handleMarkPopupShown(ctx, rawPopupId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/advertisements/popups/:id/shown");
      const uid = String(ctx.user.id);
      const popupId = String(rawPopupId || "").trim();
      if (!/^[A-Za-z0-9_-]{3,64}$/.test(popupId)) {
        return ctx.json({ status: "error", code: "INVALID_POPUP_ID", message: "Invalid popup id" }, 400);
      }

      const popup = await ctx.db.get(
        `SELECT p.id, p.cooldown_seconds
         FROM ${p}ad_popups p
         JOIN ${p}ad_campaigns c ON c.id = p.campaign_id
         WHERE p.id = :pid AND p.is_active = 1 AND c.status = 'active'`,
        { ":pid": popupId }
      );
      if (!popup) {
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Popup not found or inactive" }, 404);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const cooldownSec = Math.max(0, Number(popup.cooldown_seconds ?? 86400));
      const contentId = `adp_shown:${uid}:${popupId}`;
      const payloadStr = JSON.stringify({ shown_at: nowSec, cooldown_seconds: cooldownSec });

      const upd = await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, updated_at)
         SELECT :cid, 'AD_POPUP_SHOWN', :sec, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
         ON CONFLICT(id) DO UPDATE SET
           sections = excluded.sections,
           updated_at = excluded.updated_at
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":cid": contentId, ":sec": payloadStr, ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(upd?.rowsAffected ?? upd?.changes ?? 0) === 0) {
        return ctx.json(
          {
            status: "error",
            code: "POPUP_SHOWN_FENCED",
            message: "Popup impression blocked by active maintenance or account deletion",
          },
          503
        );
      }

      return ctx.json({ status: "success" });
    },

    async handleAdvertisementsRequiredChannels(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/advertisements/required-channels");
      const rows = await ctx.db.all(
        `SELECT c.id, c.campaign_id, c.channel_username, c.channel_title, c.join_url, c.display_order
         FROM ${p}ad_channels c
         JOIN ${p}ad_campaigns camp ON camp.id = c.campaign_id
         WHERE c.is_active = 1 AND camp.status = 'active'
         ORDER BY c.display_order ASC, c.created_at ASC`
      );
      const channels = (rows || []).map((r) => {
        const cleanUsername = String(r.channel_username || "").trim().replace(/^@+/, "");
        const safeJoinUrl = sanitizeTelegramJoinUrl(r.join_url, cleanUsername);
        return {
          id: String(r.id),
          campaign_id: String(r.campaign_id),
          username: cleanUsername,
          title: String(r.channel_title || cleanUsername),
          joinUrl: safeJoinUrl,
          join_url: safeJoinUrl,
          displayOrder: Number(r.display_order || 0),
          display_order: Number(r.display_order || 0),
        };
      });
      return ctx.json({
        status: "success",
        channels,
        count: channels.length,
      });
    },

    async handleServeAdImage(ctx, rawImageId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/advertisements/image/:id");
      const imageId = String(rawImageId || "").trim();
      const notFoundHeaders = {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      };
      if (!AD_IMAGE_ID_REGEX.test(imageId)) {
        return ctx.binary("Not Found", 404, notFoundHeaders);
      }
      const row = await ctx.db.get(
        `SELECT title, sections FROM ${p}app_content WHERE id = :cid`,
        { ":cid": `${AD_IMAGE_CONTENT_PREFIX}${imageId}` }
      );
      if (!row || !row.sections) {
        return ctx.binary("Not Found", 404, notFoundHeaders);
      }

      let rawMime = "";
      let rawBase64 = "";
      const secStr = String(row.sections || "");
      if (secStr.trim().startsWith("{")) {
        const parsed = safeParseJsonObject(secStr, null);
        if (!parsed) {
          return ctx.binary("Not Found", 404, notFoundHeaders);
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

      const validated = decodeAndValidateAdImage(rawMime, rawBase64);
      if (!validated.ok) {
        return ctx.binary("Not Found", 404, notFoundHeaders);
      }

      const acao = computeAdImageAcao(ctx.headers, effectiveAdImageWebAppUrl);
      const headers = {
        "Content-Type": validated.contentType,
        "Content-Length": String(validated.bytes.byteLength),
        "Cache-Control": "public, max-age=86400, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        Vary: "Origin",
        ...(acao ? { "Access-Control-Allow-Origin": acao } : {}),
      };
      return ctx.binary(validated.bytes, 200, headers);
    },

    async handleGetContent(ctx, key) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/content/:key");
      const contentKey = String(key || "").trim().toLowerCase();
      if (!ALLOWED_PUBLIC_CONTENT_KEYS.has(contentKey)) {
        return ctx.json(
          { status: "error", code: "INVALID_CONTENT_KEY", message: "Invalid content type" },
          400
        );
      }
      const lang = ctx.query?.get("lang") === "en" ? "en" : "fa";
      const row = await ctx.db.get(
        `SELECT id, title, sections, title_en, sections_en, version, updated_at, updated_by
         FROM ${p}app_content
         WHERE id = :id`,
        { ":id": contentKey }
      );

      let title;
      let sections;
      let version = row?.version || "1.0.0";
      const updatedAt = row?.updated_at ?? null;

      if (lang === "en") {
        const dbTitleEn = typeof row?.title_en === "string" ? row.title_en.trim() : "";
        const dbSectionsEn = safeParseJsonArray(row?.sections_en, []);
        const enFallback = DEFAULT_APP_CONTENT_EN[contentKey];
        // Strict bilingual rule: EN never falls back to Persian!
        title = dbTitleEn || enFallback.title;
        sections = dbSectionsEn.length > 0 ? dbSectionsEn : enFallback.sections;
      } else {
        const dbTitleFa = typeof row?.title === "string" ? row.title.trim() : "";
        const dbSectionsFa = safeParseJsonArray(row?.sections, []);
        const faFallback = DEFAULT_APP_CONTENT_FA[contentKey];
        title = dbTitleFa || faFallback.title;
        sections = dbSectionsFa.length > 0 ? dbSectionsFa : faFallback.sections;
      }

      const payload = {
        type: contentKey,
        lang,
        title,
        sections,
        version,
        updated_at: updatedAt,
      };
      return ctx.json({
        status: "success",
        key: contentKey,
        lang,
        data: payload,
        content: payload,
      });
    },

    async handleAdminUpdateContent(ctx, key) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/admin/content/:key");
      const contentKey = String(key || "").trim().toLowerCase();
      if (!ALLOWED_PUBLIC_CONTENT_KEYS.has(contentKey)) {
        return ctx.json(
          { status: "error", code: "INVALID_CONTENT_KEY", message: "Invalid content type" },
          400
        );
      }
      const lang = ctx.query?.get("lang") === "en" ? "en" : "fa";
      const body = ctx.body || {};
      const title = String(body.title || "").trim().slice(0, 200);
      if (!title) {
        return ctx.json(
          { status: "error", code: "VALIDATION_ERROR", message: "title is required" },
          400
        );
      }
      if (!Array.isArray(body.sections) || body.sections.length === 0 || body.sections.length > 50) {
        return ctx.json(
          { status: "error", code: "VALIDATION_ERROR", message: "sections must be a non-empty array (max 50)" },
          400
        );
      }
      const cleanSections = body.sections.map((s) => ({
        heading: String(s?.heading || "").trim().slice(0, 200),
        body: String(s?.body || "").trim().slice(0, 5000),
      }));
      const version = String(body.version || "1.0.0").trim().slice(0, 32);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const adminId = String(ctx.user.id);

      const existing = await ctx.db.get(
        `SELECT id, title, sections, title_en, sections_en, version FROM ${p}app_content WHERE id = :id`,
        { ":id": contentKey }
      );
      const faDefault = DEFAULT_APP_CONTENT_FA[contentKey];
      const enDefault = DEFAULT_APP_CONTENT_EN[contentKey];

      const nextTitleFa = lang === "fa" ? title : (existing?.title || faDefault.title);
      const nextSectionsFa = lang === "fa" ? JSON.stringify(cleanSections) : (existing?.sections || JSON.stringify(faDefault.sections));
      const nextTitleEn = lang === "en" ? title : (existing?.title_en || enDefault.title);
      const nextSectionsEn = lang === "en" ? JSON.stringify(cleanSections) : (existing?.sections_en || JSON.stringify(enDefault.sections));

      await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, title_en, sections_en, version, updated_at, updated_by)
         VALUES (:id, :tfa, :sfa, :ten, :sen, :ver, :nowSec, :adminId)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           sections = excluded.sections,
           title_en = excluded.title_en,
           sections_en = excluded.sections_en,
           version = excluded.version,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        {
          ":id": contentKey,
          ":tfa": nextTitleFa,
          ":sfa": nextSectionsFa,
          ":ten": nextTitleEn,
          ":sen": nextSectionsEn,
          ":ver": version,
          ":nowSec": nowSec,
          ":adminId": adminId,
        }
      );

      const saved = {
        type: contentKey,
        lang,
        title,
        sections: cleanSections,
        version,
        updated_at: nowSec,
      };
      return ctx.json({
        status: "success",
        key: contentKey,
        lang,
        data: saved,
        content: saved,
      });
    },

    async handleNotifDiagReport(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notif-diag-report");
      return ctx.json({ status: "success" });
    },

    // ── Calendar Reminders ─────────────────────────────────────────────────
    async handleListCalendarReminders(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/calendar/reminders");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT id, user_id, event_key, event_title, event_country, event_timestamp, lead_minutes, fired_at, created_at
         FROM ${p}calendar_reminders
         WHERE user_id = :uid
         ORDER BY event_timestamp ASC, id ASC`,
        { ":uid": uid }
      );
      const reminders = (rows || []).map((r) => {
        const tsSec = parseTimestampSec(r.event_timestamp);
        return {
          ...r,
          event_timestamp: tsSec !== null ? new Date(tsSec * 1000).toISOString() : r.event_timestamp,
        };
      });
      return ctx.json({ status: "success", reminders });
    },

    async handleUpsertCalendarReminder(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/calendar/reminders");
      const uid = String(ctx.user.id);
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Input should be a valid object" }, 422);
      }
      const eventKey = String(body.event_key || "").trim().slice(0, 255);
      if (!eventKey) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "event_key is required" }, 422);
      }
      const leadMinutes = Number(body.lead_minutes);
      if (![15, 60, 1440].includes(leadMinutes)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "lead_minutes must be 15, 60, or 1440" }, 422);
      }
      if (!body.event_timestamp || (typeof body.event_timestamp !== "string" && typeof body.event_timestamp !== "number")) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "event_timestamp is required" }, 422);
      }
      const eventTsSec = parseTimestampSec(body.event_timestamp);
      if (eventTsSec === null) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "event_timestamp must be a valid date/timestamp" }, 422);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const eventTitle = String(body.event_title || "").slice(0, 256);
      const eventCountry = String(body.event_country || "").slice(0, 16);

      const res = await ctx.db.run(
        `INSERT INTO ${p}calendar_reminders
           (user_id, event_key, event_title, event_country, event_timestamp, lead_minutes, fired_at, created_at)
         SELECT :uid, :ek, :etitle, :ecountry, :ets, :lead, NULL, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
         ON CONFLICT(user_id, event_key) DO UPDATE SET
           event_title = excluded.event_title,
           event_country = excluded.event_country,
           event_timestamp = excluded.event_timestamp,
           lead_minutes = excluded.lead_minutes,
           fired_at = NULL
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        {
          ":uid": uid,
          ":ek": eventKey,
          ":etitle": eventTitle,
          ":ecountry": eventCountry,
          ":ets": eventTsSec,
          ":lead": leadMinutes,
          ":nowSec": nowSec,
        }
      );
      if (Number(res?.rowsAffected ?? res?.changes ?? 0) === 0) {
        return ctx.json(
          {
            status: "error",
            code: "REMINDER_UPSERT_FENCED",
            message: "Calendar reminder blocked by active maintenance or account deletion",
          },
          503
        );
      }

      const row = await ctx.db.get(
        `SELECT id, user_id, event_key, event_title, event_country, event_timestamp, lead_minutes, fired_at, created_at
         FROM ${p}calendar_reminders WHERE user_id = :uid AND event_key = :ek`,
        { ":uid": uid, ":ek": eventKey }
      );
      const reminder = row
        ? { ...row, event_timestamp: new Date((parseTimestampSec(row.event_timestamp) || eventTsSec) * 1000).toISOString() }
        : null;
      return ctx.json({ status: "success", reminder });
    },

    async handleDeleteCalendarReminder(ctx, rawKey) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/calendar/reminders/:key");
      const uid = String(ctx.user.id);
      const rawCandidate = rawKey !== undefined && rawKey !== null && rawKey !== ""
        ? String(rawKey)
        : String(ctx.query?.get("event_key") || ctx.body?.event_key || "");
      let decodedRaw;
      try {
        decodedRaw = decodeURIComponent(rawCandidate);
      } catch {
        return ctx.json({ status: "error", code: "INVALID_EVENT_KEY", message: "Invalid event key encoding" }, 400);
      }
      const trimmedCandidate = rawCandidate.trim();
      const decodedTrimmed = decodedRaw.trim();
      if (
        trimmedCandidate === "." ||
        trimmedCandidate === ".." ||
        trimmedCandidate.includes("..") ||
        /[\x00-\x1f\\]/.test(decodedRaw) ||
        decodedTrimmed === "." ||
        decodedTrimmed === ".." ||
        decodedTrimmed.includes("..")
      ) {
        return ctx.json({ status: "error", code: "INVALID_EVENT_KEY", message: "Invalid event key" }, 400);
      }
      const decodedKey = decodedTrimmed.slice(0, 255);
      if (!decodedKey) {
        return ctx.json({ status: "error", code: "MISSING_EVENT_KEY", message: "event_key is required" }, 400);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const del = await ctx.db.run(
        `DELETE FROM ${p}calendar_reminders
         WHERE user_id = :uid
           AND event_key = :ek
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":ek": decodedKey, ":nowSec": nowSec }
      );
      if (Number(del?.rowsAffected ?? del?.changes ?? 0) === 0) {
        const stillExists = await ctx.db.get(
          `SELECT id FROM ${p}calendar_reminders WHERE user_id = :uid AND event_key = :ek`,
          { ":uid": uid, ":ek": decodedKey }
        );
        if (stillExists) {
          return ctx.json(
            {
              status: "error",
              code: "REMINDER_DELETE_FENCED",
              message: "Calendar reminder removal blocked by active maintenance or account deletion",
            },
            503
          );
        }
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Reminder not found" }, 404);
      }
      return ctx.json({ status: "success" });
    },

    // ── Notification Settings & Platform Settings ──────────────────────────
    async handleGetNotificationSettings(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications/settings");
      const uid = String(ctx.user.id);
      const row = await ctx.db.get(
        `SELECT ${LEGACY_NOTIFICATION_COLUMNS.join(", ")}
         FROM ${p}notification_settings WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const settings = {};
      for (const col of LEGACY_NOTIFICATION_COLUMNS) {
        settings[col] = row ? Boolean(row[col]) : LEGACY_NOTIFICATION_DEFAULTS[col];
      }
      const preferences = { ...settings };
      return ctx.json({ status: "success", preferences, settings });
    },

    async handleUpdateNotificationSettings(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/notifications/settings");
      const uid = String(ctx.user.id);
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Input should be a valid object" }, 422);
      }
      let prefsInput = body;
      if (Object.prototype.hasOwnProperty.call(body, "preferences")) {
        if (!body.preferences || typeof body.preferences !== "object" || Array.isArray(body.preferences)) {
          return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "preferences must be a valid object" }, 422);
        }
        prefsInput = body.preferences;
      }
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const existing = await ctx.db.get(
        `SELECT ${LEGACY_NOTIFICATION_COLUMNS.join(", ")}
         FROM ${p}notification_settings WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const merged = {};
      for (const col of LEGACY_NOTIFICATION_COLUMNS) {
        if (Object.prototype.hasOwnProperty.call(prefsInput, col)) {
          if (typeof prefsInput[col] !== "boolean") {
            return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: `${col} must be a boolean` }, 422);
          }
          merged[col] = prefsInput[col];
        } else {
          merged[col] = existing ? Boolean(existing[col]) : LEGACY_NOTIFICATION_DEFAULTS[col];
        }
      }

      const params = { ":uid": uid, ":nowSec": nowSec };
      for (const col of LEGACY_NOTIFICATION_COLUMNS) {
        params[`:${col}`] = merged[col] ? 1 : 0;
      }
      const colList = LEGACY_NOTIFICATION_COLUMNS.join(", ");
      const valList = LEGACY_NOTIFICATION_COLUMNS.map((c) => `:${c}`).join(", ");
      const setList = LEGACY_NOTIFICATION_COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ");

      const res = await ctx.db.run(
        `INSERT INTO ${p}notification_settings (user_id, ${colList}, updated_at)
         SELECT :uid, ${valList}, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
         ON CONFLICT(user_id) DO UPDATE SET
           ${setList},
           updated_at = excluded.updated_at
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        params
      );
      if (Number(res?.rowsAffected ?? res?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "SETTINGS_UPDATE_FENCED", message: "Settings update blocked by active maintenance or account deletion" },
          503
        );
      }
      const preferences = { ...merged };
      return ctx.json({ status: "success", preferences, settings: merged });
    },

    async handleGetNotificationPlatformSettings(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications/platform/settings");
      const uid = String(ctx.user.id);
      const row = await ctx.db.get(
        `SELECT ${PLATFORM_CHANNEL_COLUMNS.join(", ")}
         FROM ${p}notification_settings WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const settings = {};
      for (const col of PLATFORM_CHANNEL_COLUMNS) {
        settings[col] = row?.[col] ? String(row[col]) : PLATFORM_CHANNEL_DEFAULTS[col];
      }
      return ctx.json({ status: "success", settings });
    },

    async handleUpdateNotificationPlatformSettings(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/notifications/platform/settings");
      const uid = String(ctx.user.id);
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Input should be a valid object" }, 422);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      for (const col of PLATFORM_CHANNEL_COLUMNS) {
        if (Object.prototype.hasOwnProperty.call(body, col)) {
          const val = String(body[col] || "");
          if (!VALID_NOTIFICATION_CHANNELS.includes(val)) {
            return ctx.json(
              { status: "error", code: "INVALID_CHANNEL", message: `${col} must be one of: none, mini_app, telegram, both` },
              422
            );
          }
        }
      }

      if (Object.prototype.hasOwnProperty.call(body, "ch_promotions") && body.ch_promotions !== "none") {
        const isPremium = await resolveIsPremiumUser(ctx.db, uid, nowSec);
        if (!isPremium) {
          return ctx.json(
            {
              status: "error",
              code: "PREMIUM_REQUIRED",
              message: "Advertisement settings are only available for Premium members.",
            },
            403
          );
        }
      }

      await ensureUserRecord(ctx.db, ctx.user, { nowSec });
      const existing = await ctx.db.get(
        `SELECT ${PLATFORM_CHANNEL_COLUMNS.join(", ")}
         FROM ${p}notification_settings WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const merged = {};
      const params = { ":uid": uid, ":nowSec": nowSec };
      for (const col of PLATFORM_CHANNEL_COLUMNS) {
        const val = Object.prototype.hasOwnProperty.call(body, col)
          ? String(body[col])
          : (existing?.[col] ? String(existing[col]) : PLATFORM_CHANNEL_DEFAULTS[col]);
        merged[col] = val;
        params[`:${col}`] = val;
      }

      const colList = PLATFORM_CHANNEL_COLUMNS.join(", ");
      const valList = PLATFORM_CHANNEL_COLUMNS.map((c) => `:${c}`).join(", ");
      const setList = PLATFORM_CHANNEL_COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ");

      const res = await ctx.db.run(
        `INSERT INTO ${p}notification_settings (user_id, ${colList}, updated_at)
         SELECT :uid, ${valList}, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
         ON CONFLICT(user_id) DO UPDATE SET
           ${setList},
           updated_at = excluded.updated_at
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        params
      );
      if (Number(res?.rowsAffected ?? res?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "SETTINGS_UPDATE_FENCED", message: "Platform settings update blocked by active maintenance or account deletion" },
          503
        );
      }
      return ctx.json({ status: "success", settings: merged });
    },

    // ── Batch 2D-4: Notification Platform User Endpoints (6 Routes) ────────
    async handleListPlatformNotifications(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications/platform/list");
      const uid = String(ctx.user.id);

      const rawLimit = ctx.query?.get("limit");
      let limit = 20;
      if (rawLimit !== null && rawLimit !== undefined && String(rawLimit).trim() !== "") {
        const parsedLimit = parseInt(String(rawLimit).trim(), 10);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          return ctx.json({ status: "error", code: "INVALID_PAGINATION", message: "limit must be a positive integer" }, 400);
        }
        limit = Math.min(Math.max(1, parsedLimit), 50);
      }

      const rawOffset = ctx.query?.get("offset");
      let offset = 0;
      if (rawOffset !== null && rawOffset !== undefined && String(rawOffset).trim() !== "") {
        const parsedOffset = parseInt(String(rawOffset).trim(), 10);
        if (!Number.isFinite(parsedOffset) || parsedOffset < 0) {
          return ctx.json({ status: "error", code: "INVALID_PAGINATION", message: "offset must be a non-negative integer" }, 400);
        }
        offset = Math.max(0, parsedOffset);
      }

      const rawCategory = String(ctx.query?.get("category") ?? "").trim();
      let category = null;
      if (rawCategory && rawCategory.toLowerCase() !== "all") {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(rawCategory)) {
          return ctx.json({ status: "error", code: "INVALID_CATEGORY", message: "Invalid notification category" }, 400);
        }
        category = rawCategory;
      }

      const rawUnread = String(ctx.query?.get("unread") ?? "").trim().toLowerCase();
      const unreadOnly = rawUnread === "true" || rawUnread === "1";

      const rawArchived = String(ctx.query?.get("archived") ?? "").trim().toLowerCase();
      const includeArchived = rawArchived === "true" || rawArchived === "1";

      const conditions = ["user_id = :uid", "deleted_at IS NULL"];
      const params = { ":uid": uid };

      if (!includeArchived) {
        conditions.push("COALESCE(archived, 0) = 0");
      }
      if (category !== null) {
        conditions.push("category = :category");
        params[":category"] = category;
      }
      if (unreadOnly) {
        conditions.push("COALESCE(read_status, 0) = 0");
      }

      const whereSql = conditions.join(" AND ");
      const [countRow, rows] = await Promise.all([
        ctx.db.get(
          `SELECT COUNT(*) AS cnt FROM ${p}notifications WHERE ${whereSql}`,
          params
        ),
        ctx.db.all(
          `SELECT id, user_id, type, title, message, metadata, read_status, priority,
                  category, channel, status, archived, action_url, icon, created_at, read_at
           FROM ${p}notifications
           WHERE ${whereSql}
           ORDER BY created_at DESC, id DESC
           LIMIT :limit OFFSET :offset`,
          { ...params, ":limit": limit, ":offset": offset }
        ),
      ]);

      const total = Number(countRow?.cnt || 0);
      const notifications = (rows || []).map(mapPlatformNotificationRow);

      return ctx.json({
        status: "success",
        notifications,
        total,
        hasMore: offset + limit < total,
      });
    },

    async handlePlatformUnreadCount(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications/platform/unread-count");
      const uid = String(ctx.user.id);
      const row = await ctx.db.get(
        `SELECT COUNT(*) AS cnt
         FROM ${p}notifications
         WHERE user_id = :uid
           AND COALESCE(read_status, 0) = 0
           AND COALESCE(archived, 0) = 0
           AND deleted_at IS NULL`,
        { ":uid": uid }
      );
      const count = Number(row?.cnt || 0);
      return ctx.json({
        status: "success",
        count,
        unread_count: count,
      });
    },

    async handleMarkPlatformNotificationRead(ctx, rawNotifId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notifications/platform/:id/read");
      const uid = String(ctx.user.id);
      const notifId = normalizePlatformNotificationId(rawNotifId);
      if (!notifId) {
        return ctx.json({ status: "error", code: "INVALID_NOTIFICATION_ID", message: "Invalid notification ID" }, 400);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const updRes = await ctx.db.run(
        `UPDATE ${p}notifications
         SET read_status = 1,
             read_at = COALESCE(read_at, :nowSec)
         WHERE (id = :idStr OR CAST(id AS TEXT) = :idStr)
           AND user_id = :uid
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": notifId, ":uid": uid, ":nowSec": nowSec }
      );

      if (Number(updRes?.rowsAffected ?? updRes?.changes ?? 0) === 0) {
        const fenceRow = await ctx.db.get(
          `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(fenceRow?.allowed || 0) !== 1) {
          return ctx.json(
            {
              status: "error",
              code: "NOTIFICATIONS_READ_FENCED",
              message: "Notification update blocked by active maintenance or account deletion",
            },
            503
          );
        }
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Notification not found" }, 404);
      }

      return ctx.json({ status: "success", id: notifId, read: true });
    },

    async handleMarkAllPlatformNotificationsRead(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notifications/platform/read-all");
      const uid = String(ctx.user.id);
      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);

      const fenceRow = await ctx.db.get(
        `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(fenceRow?.allowed || 0) !== 1) {
        return ctx.json(
          {
            status: "error",
            code: "NOTIFICATIONS_READ_ALL_FENCED",
            message: "Notification update blocked by active maintenance or account deletion",
          },
          503
        );
      }

      const updRes = await ctx.db.run(
        `UPDATE ${p}notifications
         SET read_status = 1,
             read_at = :nowSec
         WHERE user_id = :uid
           AND COALESCE(read_status, 0) = 0
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      const count = Number(updRes?.rowsAffected ?? updRes?.changes ?? 0);
      return ctx.json({ status: "success", count, read_all: true });
    },

    async handleArchivePlatformNotification(ctx, rawNotifId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notifications/platform/:id/archive");
      const uid = String(ctx.user.id);
      const notifId = normalizePlatformNotificationId(rawNotifId);
      if (!notifId) {
        return ctx.json({ status: "error", code: "INVALID_NOTIFICATION_ID", message: "Invalid notification ID" }, 400);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const updRes = await ctx.db.run(
        `UPDATE ${p}notifications
         SET archived = 1
         WHERE (id = :idStr OR CAST(id AS TEXT) = :idStr)
           AND user_id = :uid
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": notifId, ":uid": uid, ":nowSec": nowSec }
      );

      if (Number(updRes?.rowsAffected ?? updRes?.changes ?? 0) === 0) {
        const fenceRow = await ctx.db.get(
          `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(fenceRow?.allowed || 0) !== 1) {
          return ctx.json(
            {
              status: "error",
              code: "NOTIFICATIONS_ARCHIVE_FENCED",
              message: "Notification archive blocked by active maintenance or account deletion",
            },
            503
          );
        }
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Notification not found" }, 404);
      }

      return ctx.json({ status: "success", id: notifId, archived: true });
    },

    async handleDeletePlatformNotification(ctx, rawNotifId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/notifications/platform/:id");
      const uid = String(ctx.user.id);
      const notifId = normalizePlatformNotificationId(rawNotifId);
      if (!notifId) {
        return ctx.json({ status: "error", code: "INVALID_NOTIFICATION_ID", message: "Invalid notification ID" }, 400);
      }

      const nowSec = Math.floor(resolveCurrentMs(ctx) / 1000);
      const delRes = await ctx.db.run(
        `UPDATE ${p}notifications
         SET deleted_at = :nowSec
         WHERE (id = :idStr OR CAST(id AS TEXT) = :idStr)
           AND user_id = :uid
           AND deleted_at IS NULL
           AND ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
        { ":idStr": notifId, ":uid": uid, ":nowSec": nowSec }
      );

      if (Number(delRes?.rowsAffected ?? delRes?.changes ?? 0) === 0) {
        const fenceRow = await ctx.db.get(
          `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
          { ":uid": uid, ":nowSec": nowSec }
        );
        if (Number(fenceRow?.allowed || 0) !== 1) {
          return ctx.json(
            {
              status: "error",
              code: "NOTIFICATIONS_DELETE_FENCED",
              message: "Notification deletion blocked by active maintenance or account deletion",
            },
            503
          );
        }
        return ctx.json({ status: "error", code: "NOT_FOUND", message: "Notification not found" }, 404);
      }

      return ctx.json({ status: "success", id: notifId, deleted: true });
    },

    // ── Direct User Bot Notify (POST /api/notify) ──────────────────────────
    async handleNotifyUser(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notify");
      const uid = String(ctx.user.id);
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Input should be a valid object" }, 422);
      }
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "String should have at least 1 character" }, 422);
      }
      if (message.length > 4096) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "String should have at most 4096 characters" }, 422);
      }

      const nowMs = resolveCurrentMs(ctx);
      const nowSec = Math.floor(nowMs / 1000);
      const todayStr = getTehranDateString(nowMs);
      await ensureUserRecord(ctx.db, ctx.user, { nowSec });

      const fenceRow = await ctx.db.get(
        `SELECT CASE WHEN ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")} THEN 1 ELSE 0 END AS allowed`,
        { ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(fenceRow?.allowed || 0) !== 1) {
        return ctx.json(
          { status: "error", code: "NOTIFY_FENCED", message: "Notification blocked by active maintenance or account deletion" },
          503
        );
      }

      const rlKey = `rl:notify:${uid}:${todayStr}`;
      const existingRl = await ctx.db
        .get(`SELECT sections FROM ${p}app_content WHERE id = :id`, { ":id": rlKey })
        .catch(() => null);
      const currentCount = Number(safeParseJsonObject(existingRl?.sections, {}).count || 0);
      if (currentCount >= 5) {
        return ctx.json(
          { status: "error", code: "RATE_LIMITED", message: "Daily notification limit reached (5 per day)." },
          429
        );
      }

      const nextCount = currentCount + 1;
      const rlRes = await ctx.db.run(
        `INSERT INTO ${p}app_content (id, title, sections, updated_at)
         SELECT :id, 'NOTIFY_DAILY_RL', :sec, :nowSec
         FROM (SELECT 1)
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
           AND COALESCE(CAST(json_extract((SELECT sections FROM ${p}app_content WHERE id = :id), '$.count') AS INTEGER), 0) < 5
         ON CONFLICT(id) DO UPDATE SET
           sections = json_set(
             CASE WHEN json_valid(${p}app_content.sections) THEN ${p}app_content.sections ELSE '{}' END,
             '$.count',
             COALESCE(CAST(json_extract(${p}app_content.sections, '$.count') AS INTEGER), 0) + 1
           ),
           updated_at = excluded.updated_at
         WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
           AND COALESCE(CAST(json_extract(${p}app_content.sections, '$.count') AS INTEGER), 0) < 5`,
        { ":id": rlKey, ":sec": JSON.stringify({ count: nextCount }), ":uid": uid, ":nowSec": nowSec }
      );
      if (Number(rlRes?.rowsAffected ?? rlRes?.changes ?? 0) === 0) {
        return ctx.json(
          { status: "error", code: "RATE_LIMITED", message: "Daily notification limit reached (5 per day)." },
          429
        );
      }

      const botConfigured = await privilegedGateway.isBotConfigured();
      if (!botConfigured || !apiClient || typeof apiClient.sendMessage !== "function") {
        return ctx.json({ status: "skipped", sent: false, reason: "bot_not_configured" });
      }

      try {
        await apiClient.sendMessage({
          chat_id: Number(uid) || uid,
          text: message,
          disable_web_page_preview: true,
        });
        return ctx.json({ status: "success", sent: true });
      } catch {
        return ctx.json({ status: "skipped", sent: false });
      }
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
      const body = ctx.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return ctx.json(
          { status: "error", code: "VALIDATION_ERROR", message: "Input should be a valid object" },
          422
        );
      }

      const alertId = String(body.alert_id || "").trim();
      const rawTriggerPrice =
        body.trigger_price !== undefined && body.trigger_price !== null
          ? body.trigger_price
          : body.observed_price !== undefined && body.observed_price !== null
            ? body.observed_price
            : body.current_price;
      const hasValidPriceType =
        typeof rawTriggerPrice === "number" ||
        (typeof rawTriggerPrice === "string" && rawTriggerPrice.trim() !== "");
      const triggerPrice = hasValidPriceType ? Number(rawTriggerPrice) : NaN;
      if (!Number.isFinite(triggerPrice) || triggerPrice <= 0) {
        return ctx.json(
          {
            status: "error",
            code: "VALIDATION_ERROR",
            message: "Invalid trigger_price. Must be a finite number greater than zero.",
          },
          422
        );
      }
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

      // Resolve user's price-alert notification channel preference (default 'both')
      const prefRow = await ctx.db.get(
        `SELECT ch_price_alert FROM ${p}notification_settings WHERE user_id = :uid`,
        { ":uid": alertUid }
      );
      const rawChannelPref = String(prefRow?.ch_price_alert || "both").trim().toLowerCase();
      const channelPref = VALID_NOTIFICATION_CHANNELS.includes(rawChannelPref) ? rawChannelPref : "both";
      const needsInAppNotif = channelPref === "mini_app" || channelPref === "both";
      const needsTelegramQueue = channelPref === "telegram" || channelPref === "both";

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

      if (channelPref === "none" && alreadyTriggeredWithSameRef) {
        const fenceRow = await ctx.db.get(
          `SELECT 1 AS ok FROM (SELECT 1) WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}`,
          { ":uid": alertUid, ":nowSec": nowSec }
        );
        if (!fenceRow) {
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

      const targetPrice = Number(alert.price);
      const unitLabel = resolveAlertUnitLabel(alert.symbol);
      const mk02Title = `🔔 هشدار قیمت ${alert.symbol}`;
      const mk02Message = `🔔 هشدار قیمت فعال شد\nقیمت ${alert.symbol} به سطح هدف ${formatAlertDisplayPrice(targetPrice)} رسید.\nقیمت مشاهده‌شده هنگام فعال‌شدن: ${formatAlertDisplayPrice(triggerPrice)} ${unitLabel}`;
      const notifMetadataJson = JSON.stringify({
        symbol: alert.symbol,
        price: String(triggerPrice),
        alert_id: alertId,
        target_price: String(targetPrice),
        observed_price: String(triggerPrice),
        direction: alert.direction || "above",
        trigger_ref: effectiveTriggerRef,
      });

      // Step 14C-2: Deterministic, idempotent, fenced in-app notification row insertion (mini_app / both)
      let notifId = null;
      let notifDeduplicated = true;
      if (needsInAppNotif) {
        notifId = `notif:price_alert:${alertId}:${effectiveTriggerRef}`;
        const ins14c2 = await ctx.db.run(
          `INSERT INTO ${p}notifications
             (id, user_id, type, title, message, metadata, read_status, priority, category, channel, status, created_at)
           SELECT
             :nid, :uid, 'price_alert', :title, :msg, :meta, 0, 'high', 'price_alert', :channel, 'delivered', :nowSec
           FROM (SELECT 1)
           WHERE ${buildActiveUserAndTombstoneFenceSql(":uid", ":nowSec")}
           ON CONFLICT(id) DO NOTHING`,
          {
            ":nid": notifId,
            ":uid": alertUid,
            ":title": mk02Title,
            ":msg": mk02Message,
            ":meta": notifMetadataJson,
            ":channel": channelPref,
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
        notifDeduplicated = Number(ins14c2?.rowsAffected ?? ins14c2?.changes ?? 0) === 0;
      }

      if (s2sInterruptStage === "before_14c3") {
        throw new Error("S2S_INTERRUPTED_BEFORE_14C3");
      }

      // Step 14C-3: Deterministic, idempotent, fenced notification_queue insertion (telegram / both)
      let queued = null;
      let queueDeduplicated = true;
      if (needsTelegramQueue) {
        const telegramExtra = { disable_web_page_preview: true };
        if (targetWebAppUrl) {
          telegramExtra.reply_markup = {
            inline_keyboard: [[{ text: "Open Amir BTC Assistant 🚀", web_app: { url: targetWebAppUrl } }]],
          };
        }
        queued = await enqueueNotification(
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
              direction: alert.direction || "above",
              target_price: targetPrice,
              trigger_price: triggerPrice,
              observed_price: triggerPrice,
              trigger_ref: effectiveTriggerRef,
              title: mk02Title,
              message: mk02Message,
              telegramExtra,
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
        queueDeduplicated = Boolean(queued.deduplicated);
      }

      return ctx.json({
        status: "success",
        idempotent: Boolean(alreadyTriggeredWithSameRef && notifDeduplicated && queueDeduplicated),
        alert_id: alertId,
        trigger_ref: effectiveTriggerRef,
        channel_preference: channelPref,
        skipped_channels: channelPref === "none",
        notification_id: notifId,
        queued_notification_id: queued?.item?.id ?? queued?.id ?? null,
      });
    },

    async handleS2sNewsIngest(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/internal/s2s/news/ingest");
      const articles = Array.isArray(ctx.body?.articles) ? ctx.body.articles : [];
      const nowMs = resolveCurrentMs(ctx);
      const upsertRes = await cloudflareBridge.upsertNewsArticles(articles, { nowMs });

      return ctx.json({
        status: "success",
        ingested: upsertRes.upserted,
        article_ids: upsertRes.articleIds,
        ...(upsertRes.metaErrors > 0 ? { meta_errors: upsertRes.metaErrors } : {}),
      });
    },
  });
}
