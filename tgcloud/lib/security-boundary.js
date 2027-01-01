// ============================================================================
// Phase 2 — Telegram Serverless Security Boundary & Privileged Gateway
// ============================================================================
// Enforces Phase 2 Rule #4:
// - `createPublicDbProxy(db)` is MANDATORY for every public, Mini App, and Admin
//   route handler. Raw DB access must NEVER be passed to public routes.
// - Privileged internal operations (reading BOT_TOKEN / WEBHOOK_SECRET /
//   S2S_HMAC_SECRET from `_system_secrets`, verifying S2S nonces, or running
//   resumable account deletion cascades) are sealed inside `createPrivilegedGateway`
//   and never expose `rawDb`, `INTERNAL_VAULT_ACCESS`, or raw secret strings.
// - Zero Host Global Dependencies: Pure Web Crypto + runtime-safe string parsers
//   (no node:crypto, no global URL, no global URLSearchParams).
// ============================================================================

import {
  DEFAULT_S2S_SECRET_KEY_NAME,
  INTERNAL_VAULT_ACCESS,
  createPublicDbProxy,
  getSecretValue,
  computeHmacSha256Hex,
  timingSafeEqualHex,
  buildS2sCanonicalString,
  verifyS2sHmac,
  parseStrictPositiveSafeInt,
  normalizeS2sMethod,
  normalizeS2sPath,
  normalizeS2sAction,
  normalizeS2sNonce,
} from "./secrets-vault.js";
import { verifyAndClaimS2sNonce } from "./s2s-queue.js";
import { cascadeDeleteUser } from "./cascades.js";

export const S2S_INBOUND_ROUTES = Object.freeze({
  "/api/internal/s2s/alerts/trigger": Object.freeze({
    methods: Object.freeze(["POST"]),
    action: "trigger_alert",
  }),
  "/api/internal/s2s/news/ingest": Object.freeze({
    methods: Object.freeze(["POST"]),
    action: "ingest_news",
  }),
});

function createS2sAuthError(status, code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.status = status;
  return err;
}

const textEncoder = new TextEncoder();

/**
 * Parses query strings / x-www-form-urlencoded strings safely without `URLSearchParams`.
 */
export function parseQueryString(str) {
  const map = new Map();
  if (!str || typeof str !== "string") return map;
  const clean = str.startsWith("?") ? str.slice(1) : str;
  const parts = clean.split("&");
  for (const part of parts) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq === -1) {
      const k = decodeURIComponent(part.replace(/\+/g, " "));
      map.set(k, "");
    } else {
      const k = decodeURIComponent(part.slice(0, eq).replace(/\+/g, " "));
      const v = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, " "));
      map.set(k, v);
    }
  }
  return map;
}

/**
 * Builds standard query string safely without `URLSearchParams`.
 */
export function buildQueryString(entries) {
  return entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

/**
 * Mandatory runtime assertion executed before every public, Mini App, or Admin handler.
 * Rejects any context whose `db` handle is missing or is not wrapped by `createPublicDbProxy`.
 */
export function assertPublicDbProxyEnforced(db, routeContext = "unknown_route") {
  if (!db || typeof db !== "object" || db.__isRestrictedPublicProxy !== true) {
    throw new Error(
      `SECURITY_VIOLATION_RAW_DB_IN_PUBLIC_HANDLER [${routeContext}]: Route handlers must receive createPublicDbProxy(db); raw DB access is forbidden.`
    );
  }
  return true;
}

/**
 * Computes HMAC-SHA256 using raw bytes/string (required for Telegram WebAppData derivation).
 */
export async function hmacSha256Buffer(keyBytesOrString, dataBytesOrString) {
  const keyBytes = typeof keyBytesOrString === "string"
    ? textEncoder.encode(keyBytesOrString)
    : keyBytesOrString;
  const msgBytes = typeof dataBytesOrString === "string"
    ? textEncoder.encode(dataBytesOrString)
    : dataBytesOrString;

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", cryptoKey, msgBytes);
  return new Uint8Array(sigBuf);
}

export function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function sha256Hex(dataString) {
  const dataBytes = textEncoder.encode(String(dataString));
  const hashBuf = await crypto.subtle.digest("SHA-256", dataBytes);
  return bytesToHex(new Uint8Array(hashBuf));
}

export function generateRandomNonce(prefix = "s2s") {
  const ts = Math.floor(Date.now() / 1000);
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${ts}_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  const randomBytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(randomBytes);
  } else {
    for (let i = 0; i < 16; i++) randomBytes[i] = Math.floor(Math.random() * 256);
  }
  return `${prefix}_${ts}_${bytesToHex(randomBytes)}`;
}

/**
 * Verifies Telegram Mini App `initData` string according to official Telegram WebApp spec:
 * 1. Parses URLSearchParams/string, extracts `hash` and `auth_date`.
 * 2. Sorts all remaining key=value pairs alphabetically and joins with `\n`.
 * 3. Derives secret_key = HMAC_SHA256("WebAppData", bot_token).
 * 4. Computes expectedHash = HMAC_SHA256(secret_key, data_check_string).hex().
 * 5. Compares in constant time and enforces `auth_date` freshness (fail-closed).
 */
export async function verifyTelegramWebAppInitDataWithToken(initDataRaw, botToken, options = {}) {
  if (!initDataRaw || typeof initDataRaw !== "string" || !initDataRaw.trim()) {
    return { ok: false, status: 401, code: "MISSING_INIT_DATA", message: "Missing X-Telegram-Init-Data header" };
  }
  if (!botToken || typeof botToken !== "string" || !botToken.trim()) {
    return { ok: false, status: 503, code: "BOT_NOT_CONFIGURED", message: "Bot authentication token is not configured" };
  }

  const params = parseQueryString(initDataRaw);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[0-9a-fA-F]{64}$/.test(receivedHash)) {
    return { ok: false, status: 401, code: "MISSING_OR_INVALID_HASH", message: "Missing or malformed initData signature hash" };
  }

  const authDateRaw = params.get("auth_date");
  const authDate = Number(authDateRaw);
  if (!authDateRaw || !Number.isInteger(authDate) || authDate <= 0) {
    return { ok: false, status: 401, code: "INVALID_AUTH_DATE", message: "Missing or invalid initData auth_date" };
  }

  const hasNowEpoch =
    Object.prototype.hasOwnProperty.call(options, "nowEpoch") &&
    options.nowEpoch !== undefined;
  const rawNowEpoch = hasNowEpoch ? options.nowEpoch : Math.floor(Date.now() / 1000);
  const nowEpoch =
    typeof rawNowEpoch === "number"
      ? (Number.isFinite(rawNowEpoch) ? rawNowEpoch : NaN)
      : typeof rawNowEpoch === "string" && rawNowEpoch.trim() !== ""
        ? Number(rawNowEpoch)
        : NaN;

  const hasMaxAge =
    Object.prototype.hasOwnProperty.call(options, "maxAgeSeconds") &&
    options.maxAgeSeconds !== undefined;
  const rawMaxAge = hasMaxAge ? options.maxAgeSeconds : 86400;
  const maxAgeSeconds =
    typeof rawMaxAge === "number"
      ? (Number.isFinite(rawMaxAge) ? rawMaxAge : NaN)
      : typeof rawMaxAge === "string" && rawMaxAge.trim() !== ""
        ? Number(rawMaxAge)
        : NaN;
  const maxFutureSkewSeconds = 300;

  if (
    !Number.isFinite(nowEpoch) ||
    nowEpoch <= 0 ||
    !Number.isFinite(maxAgeSeconds) ||
    maxAgeSeconds < 0
  ) {
    return {
      ok: false,
      status: 401,
      code: "INVALID_AUTH_CLOCK",
      message: "Authentication time validation failed",
    };
  }

  if (authDate > nowEpoch + maxFutureSkewSeconds) {
    return { ok: false, status: 401, code: "FUTURE_AUTH_DATE", message: "initData auth_date is in the future" };
  }
  if (nowEpoch - authDate > maxAgeSeconds) {
    return { ok: false, status: 401, code: "EXPIRED_INIT_DATA", message: "Telegram session expired; please reopen Mini App" };
  }

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === "hash") continue;
    pairs.push(`${k}=${v}`);
  }
  pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.join("\n");

  const webAppSecretKey = await hmacSha256Buffer("WebAppData", botToken.trim());
  const hashBytes = await hmacSha256Buffer(webAppSecretKey, dataCheckString);
  const computedHash = bytesToHex(hashBytes);

  if (!timingSafeEqualHex(computedHash, receivedHash.toLowerCase())) {
    return { ok: false, status: 401, code: "INIT_DATA_SIGNATURE_MISMATCH", message: "Invalid Telegram initData signature" };
  }

  const userRaw = params.get("user");
  if (!userRaw) {
    return { ok: false, status: 401, code: "MISSING_USER_PAYLOAD", message: "initData missing user payload" };
  }

  let userObj;
  try {
    userObj = JSON.parse(userRaw);
  } catch {
    return { ok: false, status: 401, code: "INVALID_USER_JSON", message: "Malformed user JSON in initData" };
  }

  if (!userObj || userObj.id === undefined || userObj.id === null || String(userObj.id).trim() === "") {
    return { ok: false, status: 401, code: "INVALID_USER_ID", message: "Missing user.id in initData" };
  }

  return {
    ok: true,
    user: {
      id: String(userObj.id),
      username: userObj.username ? String(userObj.username) : null,
      first_name: userObj.first_name ? String(userObj.first_name) : null,
      last_name: userObj.last_name ? String(userObj.last_name) : null,
      language_code: userObj.language_code ? String(userObj.language_code) : "fa",
      is_premium: Boolean(userObj.is_premium),
    },
    authDate,
    queryId: params.get("query_id") || null,
    startParam: params.get("start_param") || null,
  };
}

/**
 * Helper to create valid signed Telegram WebApp initData (used for deterministic acceptance testing).
 */
export async function signTelegramWebAppInitData(userObj, botToken, options = {}) {
  const authDate = options.authDate !== undefined ? Number(options.authDate) : Math.floor(Date.now() / 1000);
  const entries = [
    ["auth_date", String(authDate)],
    ["user", JSON.stringify(userObj)],
  ];
  if (options.queryId) entries.push(["query_id", String(options.queryId)]);
  if (options.startParam) entries.push(["start_param", String(options.startParam)]);

  const pairs = entries.map(([k, v]) => `${k}=${v}`);
  pairs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.join("\n");

  const webAppSecretKey = await hmacSha256Buffer("WebAppData", botToken.trim());
  const hashBytes = await hmacSha256Buffer(webAppSecretKey, dataCheckString);
  const hash = bytesToHex(hashBytes);

  entries.push(["hash", hash]);
  return buildQueryString(entries);
}

export function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToString(b64url) {
  const b64 = String(b64url).replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "===".slice((b64.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Creates a sealed Privileged Gateway around `rawDb`.
 * - Never returns `rawDb` or `INTERNAL_VAULT_ACCESS`.
 * - Never returns raw secret values to callers.
 * - Provides `getPublicDb()` which always returns a frozen `createPublicDbProxy(rawDb)`.
 */
export const STAGING_VAULT_SECRET_KEYS = Object.freeze([
  "STAGING_APP_ID",
  "STAGING_WEBAPP_ORIGIN",
]);
export const EXPECTED_STAGING_APP_ID = "8755978320";
export const EXPECTED_STAGING_WEBAPP_ORIGIN = "https://app8755978320.tgcloud.ai";

const FORBIDDEN_STAGING_PRODUCTION_HOSTS = Object.freeze([
  "api.amirbtc.com",
  "amir-btc-assistant-api-production",
]);

function validateStagingAppIdValue(rawValue) {
  if (rawValue === undefined || rawValue === null) return null;
  const trimmed = String(rawValue).trim();
  if (!/^\d{5,20}$/.test(trimmed)) return null;
  return trimmed;
}

function parseVerifiedHttpsOrigin(rawValue) {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  const afterScheme = trimmed.slice(8);
  const slashIdx = afterScheme.indexOf("/");
  const qIdx = afterScheme.indexOf("?");
  const hashIdx = afterScheme.indexOf("#");
  let endHostIdx = afterScheme.length;
  for (const idx of [slashIdx, qIdx, hashIdx]) {
    if (idx !== -1 && idx < endHostIdx) endHostIdx = idx;
  }
  const hostPort = afterScheme.slice(0, endHostIdx).toLowerCase();
  if (!hostPort || hostPort.includes("@")) return null;
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(hostPort)) return null;
  const hostOnly = hostPort.split(":")[0];
  if (!hostOnly || !hostOnly.includes(".")) return null;
  const lowerAll = trimmed.toLowerCase();
  for (const forbidden of FORBIDDEN_STAGING_PRODUCTION_HOSTS) {
    if (hostOnly === forbidden || lowerAll.includes(forbidden)) return null;
  }
  return `https://${hostPort}`;
}

export function isVerifiedStagingVaultIdentity(identity) {
  if (!identity || typeof identity !== "object") return false;
  const appId = validateStagingAppIdValue(identity.telegramAppId);
  const origin = parseVerifiedHttpsOrigin(identity.webAppOrigin ?? identity.webAppUrl);
  return appId === EXPECTED_STAGING_APP_ID && origin === EXPECTED_STAGING_WEBAPP_ORIGIN;
}

export const VALID_ADMIN_ROLES = Object.freeze([
  "super_admin",
  "administrator",
  "admin",
  "content_manager",
  "market_analyst",
  "news_editor",
  "support_manager",
  "support_agent",
  "wallet_manager",
  "marketing_manager",
  "moderator",
  "superadmin",
]);

const VALID_ADMIN_ROLE_SET = new Set(VALID_ADMIN_ROLES);

export function normalizeAdminRole(rawRole) {
  if (typeof rawRole !== "string") return null;
  const normalized = rawRole.trim().toLowerCase();
  if (!normalized) return null;
  return VALID_ADMIN_ROLE_SET.has(normalized) ? normalized : null;
}

export function parseAdminPermissions(rawPermissions, normalizedRole) {
  if (!normalizedRole) return Object.freeze([]);
  if (normalizedRole === "super_admin") return Object.freeze(["*"]);

  let list = [];
  if (Array.isArray(rawPermissions)) {
    list = rawPermissions;
  } else if (typeof rawPermissions === "string") {
    const trimmed = rawPermissions.trim();
    if (!trimmed) return Object.freeze([]);
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return Object.freeze([]);
      list = parsed;
    } catch {
      return Object.freeze([]);
    }
  } else {
    return Object.freeze([]);
  }

  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== "string") continue;
    const perm = item.trim().toLowerCase();
    if (!perm) continue;
    // Wildcards ('*', 'all', '*.*') are stripped for every non-super_admin role.
    if (perm === "*" || perm === "all" || perm.includes("*")) continue;
    if (!/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(perm)) continue;
    if (!seen.has(perm)) {
      seen.add(perm);
      out.push(perm);
    }
  }
  return Object.freeze(out);
}

// Exact Worker legacy-to-granular RBAC forward mapping (mirrors src/controllers/admin.js LEGACY_PERM_MAP).
// Forward lookup: when a route requires a legacy key, an admin holding any mapped granular key passes
// (e.g., `wallet.manage` satisfies read-only `view_transactions`).
// Never widens access beyond the Worker contract and never promotes wildcards for non-super_admin roles.
export const LEGACY_ADMIN_PERMISSION_MAP = Object.freeze({
  manage_admins: Object.freeze(["admins.view", "admins.add", "admins.edit", "admins.delete"]),
  manage_tickets: Object.freeze(["tickets.view", "tickets.reply", "tickets.close"]),
  manage_rewards: Object.freeze(["wallet.reward", "referral.reward"]),
  view_users: Object.freeze(["users.view"]),
  view_tickets: Object.freeze(["tickets.view"]),
  view_transactions: Object.freeze(["wallet.view", "wallet.manage"]),
  view_referrals: Object.freeze(["referral.manage", "referral.reward"]),
  broadcast: Object.freeze(["notifications.send", "notifications.manage"]),
});

// Explicit reverse-grant mapping: when a route requires a granular key, which legacy shorthand keys
// may satisfy it. Read-only `view_transactions` maps strictly to `wallet.view` and NEVER escalates
// to write permission `wallet.manage`.
export const LEGACY_ADMIN_REVERSE_PERMISSION_MAP = Object.freeze({
  manage_admins: Object.freeze(["admins.view", "admins.add", "admins.edit", "admins.delete"]),
  manage_tickets: Object.freeze(["tickets.view", "tickets.reply", "tickets.close"]),
  manage_rewards: Object.freeze(["wallet.reward", "referral.reward"]),
  view_users: Object.freeze(["users.view"]),
  view_tickets: Object.freeze(["tickets.view"]),
  view_transactions: Object.freeze(["wallet.view"]),
  view_referrals: Object.freeze(["referral.manage", "referral.reward"]),
  broadcast: Object.freeze(["notifications.send", "notifications.manage"]),
});

export function hasAdminPermission(adminCtx, requiredPermission) {
  if (!adminCtx || adminCtx.isAdmin !== true) return false;
  if (adminCtx.isSuperAdmin === true && adminCtx.role === "super_admin") return true;
  if (typeof requiredPermission !== "string") return false;
  const reqPerm = requiredPermission.trim().toLowerCase();
  if (!reqPerm || reqPerm === "*" || reqPerm === "all" || reqPerm.includes("*")) {
    return false;
  }
  const adminPerms = Array.isArray(adminCtx.permissions) ? adminCtx.permissions : [];
  if (adminPerms.length === 0) return false;

  // 1. Direct exact permission match
  if (adminPerms.includes(reqPerm)) return true;

  // 2. Forward mapping: route requires a legacy key -> admin has any mapped granular key
  const mappedGranular = LEGACY_ADMIN_PERMISSION_MAP[reqPerm];
  if (mappedGranular && mappedGranular.some((p) => adminPerms.includes(p))) {
    return true;
  }

  // 3. Reverse mapping: route requires a granular key -> admin has a legacy shorthand authorized for it.
  // Uses LEGACY_ADMIN_REVERSE_PERMISSION_MAP so read-only legacy permissions (e.g. view_transactions)
  // never escalate to write permissions (e.g. wallet.manage).
  for (const [legacyKey, granularKeys] of Object.entries(LEGACY_ADMIN_REVERSE_PERMISSION_MAP)) {
    if (granularKeys.includes(reqPerm) && adminPerms.includes(legacyKey)) {
      return true;
    }
  }

  return false;
}

export function evaluateAdminAuthorization(adminRow, requiredPermission = null) {
  if (!adminRow || typeof adminRow !== "object" || Number(adminRow.active) !== 1) {
    return Object.freeze({
      authorized: false,
      isAdmin: false,
      isSuperAdmin: false,
      role: "",
      permissions: Object.freeze([]),
      reason: "INACTIVE_OR_MISSING_ADMIN",
    });
  }

  const role = normalizeAdminRole(adminRow.role);
  if (!role) {
    return Object.freeze({
      authorized: false,
      isAdmin: false,
      isSuperAdmin: false,
      role: "",
      permissions: Object.freeze([]),
      reason: "UNKNOWN_ADMIN_ROLE",
    });
  }

  const isSuperAdmin = role === "super_admin";
  const permissions = parseAdminPermissions(adminRow.permissions, role);
  const ctxObj = Object.freeze({
    isAdmin: true,
    isSuperAdmin,
    role,
    permissions,
  });

  if (requiredPermission !== null && requiredPermission !== undefined) {
    const allowed = hasAdminPermission(ctxObj, String(requiredPermission));
    return Object.freeze({
      ...ctxObj,
      authorized: allowed,
      reason: allowed ? null : "FORBIDDEN_MISSING_PERMISSION",
    });
  }

  return Object.freeze({
    ...ctxObj,
    authorized: true,
    reason: null,
  });
}

export function createPrivilegedGateway(rawDb, gatewayOptions = {}) {
  if (!rawDb || typeof rawDb !== "object") {
    throw new Error("PRIVILEGED_GATEWAY_INIT_ERROR: Valid rawDb instance is required");
  }
  if (rawDb.__isRestrictedPublicProxy === true) {
    throw new Error("PRIVILEGED_GATEWAY_INIT_ERROR: createPrivilegedGateway requires the underlying rawDb, not a public proxy");
  }

  const prefix = gatewayOptions.prefix || "";
  const publicDbProxy = createPublicDbProxy(rawDb);

  async function resolveInternalSecret(keyName) {
    const val = await getSecretValue(rawDb, keyName, {
      prefix,
      callerToken: INTERNAL_VAULT_ACCESS,
    });
    return val || null;
  }

  /**
   * Resolves or atomically provisions the durable `MISSION_HMAC_SECRET` in `_system_secrets`.
   * Uses `INSERT OR IGNORE` on `key_name PRIMARY KEY` followed by `SELECT` so concurrent
   * cold-starts across requests or Isolates always converge on the exact same persisted key.
   */
  async function resolveOrProvisionMissionHmacSecret() {
    const existing = await resolveInternalSecret("MISSION_HMAC_SECRET");
    if (existing && typeof existing === "string" && existing.length >= 32) {
      return existing;
    }

    const randomBytes = new Uint8Array(32);
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(randomBytes);
    } else {
      throw new Error("MISSION_HMAC_CRYPTO_UNAVAILABLE: Web Crypto getRandomValues is required");
    }
    const candidateSecret = `msn_hmac_${bytesToHex(randomBytes)}`;

    await rawDb.run(
      `INSERT OR IGNORE INTO ${prefix}_system_secrets (key_name, secret_val, updated_at)
       VALUES (:k, :v, unixepoch())`,
      { ":k": "MISSION_HMAC_SECRET", ":v": candidateSecret }
    );

    const activeSecret = await resolveInternalSecret("MISSION_HMAC_SECRET");
    if (!activeSecret || typeof activeSecret !== "string" || activeSecret.length < 32) {
      throw new Error("MISSION_HMAC_SECRET_PROVISION_FAILED: Unable to provision durable MISSION_HMAC_SECRET in _system_secrets");
    }
    return activeSecret;
  }

  return Object.freeze({
    getPublicDb() {
      return publicDbProxy;
    },

    async isBotConfigured() {
      const token = await resolveInternalSecret("BOT_TOKEN");
      return Boolean(token && token.length > 0);
    },

    async getStagingIdentity() {
      try {
        const [rawAppId, rawWebAppOrigin] = await Promise.all([
          resolveInternalSecret("STAGING_APP_ID"),
          resolveInternalSecret("STAGING_WEBAPP_ORIGIN"),
        ]);
        const telegramAppId = validateStagingAppIdValue(rawAppId);
        const webAppOrigin = parseVerifiedHttpsOrigin(rawWebAppOrigin);
        if (
          telegramAppId !== EXPECTED_STAGING_APP_ID ||
          webAppOrigin !== EXPECTED_STAGING_WEBAPP_ORIGIN
        ) {
          return Object.freeze({ telegramAppId: null, webAppOrigin: null });
        }
        return Object.freeze({ telegramAppId, webAppOrigin });
      } catch {
        return Object.freeze({ telegramAppId: null, webAppOrigin: null });
      }
    },

    async verifyTelegramInitData(initDataRaw, verifyOpts = {}) {
      const botToken = await resolveInternalSecret("BOT_TOKEN");
      return await verifyTelegramWebAppInitDataWithToken(initDataRaw, botToken, verifyOpts);
    },

    async verifyWebhookSecretHeader(receivedHeader) {
      const expectedSecret = await resolveInternalSecret("TELEGRAM_WEBHOOK_SECRET");
      if (!expectedSecret) {
        return { ok: false, status: 503, code: "WEBHOOK_SECRET_NOT_CONFIGURED", message: "Webhook secret is not configured" };
      }
      if (!receivedHeader || typeof receivedHeader !== "string") {
        return { ok: false, status: 401, code: "WEBHOOK_SECRET_MISSING", message: "Missing X-Telegram-Bot-Api-Secret-Token header" };
      }

      const expectedDigest = await sha256Hex(expectedSecret);
      const receivedDigest = await sha256Hex(receivedHeader);

      if (!timingSafeEqualHex(expectedDigest, receivedDigest)) {
        return { ok: false, status: 401, code: "WEBHOOK_SECRET_MISMATCH", message: "Invalid webhook secret token" };
      }
      return { ok: true };
    },

    async verifyS2sInboundRequest(params = {}, verifyOpts = {}) {
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        throw createS2sAuthError(401, "S2S_INVALID_REQUEST", "Invalid S2S request parameters");
      }
      if (params.secretKeyName !== undefined) {
        throw createS2sAuthError(401, "S2S_INVALID_SECRET_KEY_ARG", "Unsupported legacy argument secretKeyName; use keyName");
      }

      const keyName =
        params.keyName === undefined ? DEFAULT_S2S_SECRET_KEY_NAME : typeof params.keyName === "string" ? params.keyName.trim() : "";
      if (!keyName) {
        throw createS2sAuthError(503, "S2S_SECRET_NOT_CONFIGURED", "S2S secret key name is invalid");
      }

      const normMethod = normalizeS2sMethod(params.method);
      if (!normMethod) {
        throw createS2sAuthError(401, "S2S_INVALID_METHOD", "Missing or invalid HTTP method");
      }

      const normPath = normalizeS2sPath(params.path !== undefined && params.path !== null ? params.path : params.pathname);
      if (!normPath) {
        throw createS2sAuthError(401, "S2S_INVALID_PATH", "Missing or invalid S2S path");
      }

      const cleanNonce = normalizeS2sNonce(params.nonce);
      if (!cleanNonce) {
        throw createS2sAuthError(401, "S2S_INVALID_NONCE", "Missing or invalid S2S nonce");
      }

      const cleanAction = normalizeS2sAction(params.action);
      if (!cleanAction) {
        throw createS2sAuthError(401, "S2S_INVALID_ACTION", "Missing or invalid S2S action");
      }

      const ts = parseStrictPositiveSafeInt(params.timestamp);
      if (ts === null) {
        throw createS2sAuthError(401, "S2S_INVALID_TIMESTAMP", "Missing or invalid S2S timestamp");
      }

      const cleanSig = typeof params.signatureHex === "string" ? params.signatureHex.trim().toLowerCase() : "";
      if (!/^[0-9a-f]{64}$/.test(cleanSig)) {
        throw createS2sAuthError(401, "S2S_INVALID_SIGNATURE_FORMAT", "Missing or malformed S2S HMAC signature");
      }

      const bodyRaw = params.bodyRaw === undefined ? "" : params.bodyRaw;
      if (typeof bodyRaw !== "string") {
        throw createS2sAuthError(400, "S2S_INVALID_BODY", "S2S request bodyRaw must be a string");
      }

      const rawNow =
        verifyOpts && typeof verifyOpts === "object" && verifyOpts.nowSec !== undefined && verifyOpts.nowSec !== null
          ? verifyOpts.nowSec
          : params.nowEpoch;
      let nowSec;
      if (rawNow !== undefined && rawNow !== null) {
        nowSec = parseStrictPositiveSafeInt(rawNow);
        if (nowSec === null) {
          throw createS2sAuthError(500, "S2S_INVALID_SERVER_TIME", "Server reference time is invalid");
        }
      } else {
        nowSec = Math.floor(Date.now() / 1000);
      }

      const windowSeconds =
        verifyOpts && typeof verifyOpts === "object" && verifyOpts.windowSeconds !== undefined
          ? parseStrictPositiveSafeInt(verifyOpts.windowSeconds)
          : 300;
      if (windowSeconds === null) {
        throw createS2sAuthError(500, "S2S_INVALID_WINDOW_CONFIG", "Invalid S2S timestamp window");
      }

      if (Math.abs(nowSec - ts) > windowSeconds) {
        throw createS2sAuthError(401, "S2S_TIMESTAMP_OUT_OF_WINDOW", "S2S timestamp outside allowed window");
      }

      const routeBindings =
        verifyOpts && typeof verifyOpts === "object" && verifyOpts.routeBindings
          ? verifyOpts.routeBindings
          : S2S_INBOUND_ROUTES;
      const routeSpec =
        routeBindings && typeof routeBindings === "object" && Object.prototype.hasOwnProperty.call(routeBindings, normPath)
          ? routeBindings[normPath]
          : null;

      if (!routeSpec) {
        throw createS2sAuthError(403, "S2S_PATH_NOT_ALLOWED", "S2S path is not registered");
      }
      if (!Array.isArray(routeSpec.methods) || !routeSpec.methods.includes(normMethod)) {
        throw createS2sAuthError(403, "S2S_METHOD_NOT_ALLOWED", "HTTP method is not allowed for this S2S route");
      }
      if (cleanAction !== routeSpec.action) {
        throw createS2sAuthError(403, "S2S_ACTION_MISMATCH", "S2S action does not match the target path");
      }

      let hmacRes;
      try {
        hmacRes = await verifyS2sHmac(
          rawDb,
          {
            keyName,
            timestamp: ts,
            nonce: cleanNonce,
            method: normMethod,
            path: normPath,
            action: cleanAction,
            bodyRaw,
            signatureHex: cleanSig,
          },
          {
            prefix,
            callerToken: INTERNAL_VAULT_ACCESS,
            nowSec,
          }
        );
      } catch {
        throw createS2sAuthError(500, "S2S_VERIFICATION_INTERNAL_ERROR", "S2S HMAC verification failed internally");
      }

      if (!hmacRes || typeof hmacRes !== "object" || hmacRes.ok !== true) {
        if (hmacRes?.error === "SECRET_NOT_CONFIGURED") {
          throw createS2sAuthError(503, "S2S_SECRET_NOT_CONFIGURED", "S2S shared secret is not configured");
        }
        throw createS2sAuthError(401, "S2S_INVALID_SIGNATURE", "Invalid S2S HMAC signature");
      }

      let nonceRes;
      try {
        nonceRes = await verifyAndClaimS2sNonce(
          rawDb,
          {
            nonce: cleanNonce,
            action: cleanAction,
            method: normMethod,
            path: normPath,
            timestamp: ts,
            windowSeconds,
            ttlSeconds: Math.max(600, windowSeconds * 2),
          },
          { prefix, nowSec }
        );
      } catch {
        throw createS2sAuthError(500, "S2S_VERIFICATION_INTERNAL_ERROR", "S2S nonce verification failed internally");
      }

      if (!nonceRes || typeof nonceRes !== "object" || nonceRes.ok !== true) {
        if (
          nonceRes?.code === "S2S_NONCE_REPLAY_DETECTED" ||
          nonceRes?.error === "REPLAY_DETECTED"
        ) {
          throw createS2sAuthError(409, "S2S_NONCE_REPLAY_DETECTED", "Duplicate S2S nonce rejected");
        }
        if (nonceRes?.error === "TIMESTAMP_OUT_OF_WINDOW") {
          throw createS2sAuthError(401, "S2S_TIMESTAMP_OUT_OF_WINDOW", "S2S timestamp outside allowed window");
        }
        throw createS2sAuthError(401, "S2S_NONCE_VERIFICATION_FAILED", "S2S nonce verification failed");
      }

      return {
        ok: true,
        method: normMethod,
        path: normPath,
        action: cleanAction,
        nonce: cleanNonce,
        timestamp: ts,
        keyVersion: hmacRes.keyVersion,
      };
    },

    async signS2sOutboundRequest({
      keyName = DEFAULT_S2S_SECRET_KEY_NAME,
      secretKeyName,
      method = "POST",
      path,
      pathname,
      action,
      bodyRaw = "",
      timestamp,
      nonce,
    }) {
      if (secretKeyName !== undefined) {
        throw new Error("S2S_INVALID_SECRET_KEY_ARG: Unsupported legacy argument secretKeyName; use keyName");
      }
      const cleanKeyName = typeof keyName === "string" ? keyName.trim() : "";
      if (!cleanKeyName) {
        throw new Error("S2S_OUTBOUND_SECRET_MISSING: Secret keyName is required");
      }
      const secretVal = await resolveInternalSecret(cleanKeyName);
      if (!secretVal) {
        throw new Error(`S2S_OUTBOUND_SECRET_MISSING: Secret "${cleanKeyName}" is not configured in _system_secrets`);
      }

      const ts = timestamp !== undefined ? parseStrictPositiveSafeInt(timestamp) : Math.floor(Date.now() / 1000);
      if (ts === null) {
        throw new Error("S2S_OUTBOUND_INVALID_TIMESTAMP: timestamp must be a positive safe integer");
      }
      const normMethod = normalizeS2sMethod(method);
      if (!normMethod) {
        throw new Error("S2S_OUTBOUND_INVALID_METHOD: Valid HTTP method is required");
      }
      const rawPath = path !== undefined && path !== null ? path : pathname;
      if (rawPath === undefined || rawPath === null || (typeof rawPath === "string" && rawPath.trim() === "")) {
        throw new Error("S2S_OUTBOUND_PATH_REQUIRED: path is required for outbound S2S request signing");
      }
      const normPath = normalizeS2sPath(rawPath);
      if (!normPath) {
        throw new Error("S2S_OUTBOUND_INVALID_PATH: path must be a normalized pathname starting with '/'");
      }
      if (typeof bodyRaw !== "string") {
        throw new Error("S2S_OUTBOUND_INVALID_BODY: bodyRaw must be a string");
      }
      const cleanAction = normalizeS2sAction(action);
      if (!cleanAction) {
        throw new Error("S2S_OUTBOUND_INVALID_ACTION: Valid S2S action is required");
      }
      const generatedNonce = nonce !== undefined ? normalizeS2sNonce(nonce) : generateRandomNonce(`s2s_${ts}`);
      if (!generatedNonce) {
        throw new Error("S2S_OUTBOUND_INVALID_NONCE: nonce format is invalid");
      }

      const canonical = buildS2sCanonicalString({
        timestamp: ts,
        nonce: generatedNonce,
        method: normMethod,
        path: normPath,
        action: cleanAction,
        bodyRaw,
      });

      const signature = await computeHmacSha256Hex(secretVal, canonical);

      return {
        headers: {
          "X-S2S-Timestamp": String(ts),
          "X-S2S-Nonce": generatedNonce,
          "X-S2S-Action": cleanAction,
          "X-S2S-Signature": signature,
        },
        timestamp: ts,
        nonce: generatedNonce,
        path: normPath,
        pathBound: true,
      };
    },

    async issueMissionEventToken({ userId, missionId, targetId = "", minDurationSeconds = 0, ttlSeconds = 900, nowSec }) {
      const secretVal = await resolveOrProvisionMissionHmacSecret();
      const now = nowSec !== undefined ? Number(nowSec) : Math.floor(Date.now() / 1000);
      const nonce = generateRandomNonce("msn");
      const dwell = Math.max(0, Number(minDurationSeconds) || 0);
      const ttl = Math.max(60, Number(ttlSeconds) || 900);
      const payload = {
        uid: String(userId),
        mid: String(missionId),
        tid: String(targetId || ""),
        iat: now,
        nbf: now + dwell,
        exp: now + ttl,
        nonce,
      };
      const payloadJson = JSON.stringify(payload);
      const payloadB64 = bytesToBase64Url(textEncoder.encode(payloadJson));
      const sigHex = await computeHmacSha256Hex(secretVal, payloadB64);
      return {
        token: `${payloadB64}.${sigHex}`,
        minDurationSeconds: dwell,
        expiresAt: payload.exp,
        issuedAt: payload.iat,
      };
    },

    async verifyAndConsumeMissionEventToken(token, { userId, missionId, targetId = "", nowSec } = {}) {
      if (!token || typeof token !== "string") {
        return { ok: false, reason: "MISSING_TOKEN" };
      }
      const parts = token.split(".");
      if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[0-9a-fA-F]{64}$/.test(parts[1])) {
        return { ok: false, reason: "MALFORMED_TOKEN" };
      }
      const [payloadB64, sigHex] = parts;
      const secretVal = await resolveOrProvisionMissionHmacSecret();
      const expectedSigHex = await computeHmacSha256Hex(secretVal, payloadB64);
      if (!timingSafeEqualHex(expectedSigHex, sigHex.toLowerCase())) {
        return { ok: false, reason: "INVALID_SIGNATURE" };
      }

      let payload;
      try {
        payload = JSON.parse(base64UrlToString(payloadB64));
      } catch {
        return { ok: false, reason: "INVALID_PAYLOAD" };
      }

      const now = nowSec !== undefined ? Number(nowSec) : Math.floor(Date.now() / 1000);
      if (!payload || typeof payload !== "object") {
        return { ok: false, reason: "INVALID_PAYLOAD" };
      }
      if (String(payload.uid) !== String(userId)) {
        return { ok: false, reason: "USER_MISMATCH" };
      }
      if (String(payload.mid) !== String(missionId)) {
        return { ok: false, reason: "MISSION_MISMATCH" };
      }
      if (String(payload.tid || "") !== String(targetId || "")) {
        return { ok: false, reason: "TARGET_MISMATCH" };
      }
      if (!payload.nonce || typeof payload.nonce !== "string") {
        return { ok: false, reason: "MISSING_NONCE" };
      }
      if (!Number.isFinite(Number(payload.exp)) || now > Number(payload.exp)) {
        return { ok: false, reason: "TOKEN_EXPIRED" };
      }
      if (Number.isFinite(Number(payload.nbf)) && now < Number(payload.nbf)) {
        return {
          ok: false,
          reason: "DWELL_TIME_NOT_MET",
          remainingSeconds: Number(payload.nbf) - now,
        };
      }

      // Prune expired mission token nonces first
      await rawDb.run(
        `DELETE FROM ${prefix}_s2s_nonces WHERE expires_at <= :now AND "action" LIKE 'mission_token:%'`,
        { ":now": now }
      );

      // Single atomic claim in SQLite `_s2s_nonces` table (`nonce TEXT PRIMARY KEY`)
      const claimKey = `mtok:${payload.nonce}`;
      const actionTag = `mission_token:${String(userId)}:${String(missionId)}`;
      const claimRes = await rawDb.run(
        `INSERT OR IGNORE INTO ${prefix}_s2s_nonces (nonce, "action", expires_at, created_at)
         VALUES (:nonce, :action, :exp, :now)`,
        {
          ":nonce": claimKey,
          ":action": actionTag,
          ":exp": Number(payload.exp),
          ":now": now,
        }
      );

      const rowsAffected = Number(claimRes?.rowsAffected ?? claimRes?.changes ?? 0);
      if (rowsAffected !== 1) {
        return { ok: false, reason: "TOKEN_ALREADY_CONSUMED" };
      }

      return { ok: true, payload };
    },

    async recordMissionActionEvidence({ userId, missionId, targetId = "", periodKey = "", ttlSeconds = 604800, nowSec }) {
      const uid = String(userId || "").trim();
      const mid = String(missionId || "").trim();
      const tid = String(targetId || "").trim();
      const pKey = String(periodKey || "").trim();
      if (!uid || !mid) return false;
      const now = nowSec !== undefined ? Number(nowSec) : Math.floor(Date.now() / 1000);
      const exp = now + Math.max(60, Number(ttlSeconds) || 604800);
      const evidenceKey = `mev:${uid}:${mid}:${tid}`;
      const actionTag = pKey ? `mission_evidence:${mid}:${pKey}` : `mission_evidence:${mid}`;

      await rawDb.run(
        `DELETE FROM ${prefix}_s2s_nonces WHERE expires_at <= :now AND "action" LIKE 'mission_evidence:%'`,
        { ":now": now }
      );

      await rawDb.run(
        `INSERT INTO ${prefix}_s2s_nonces (nonce, "action", expires_at, created_at)
         VALUES (:nonce, :action, :exp, :now)
         ON CONFLICT(nonce) DO UPDATE SET
           "action" = excluded."action",
           expires_at = excluded.expires_at,
           created_at = excluded.created_at`,
        {
          ":nonce": evidenceKey,
          ":action": actionTag,
          ":exp": exp,
          ":now": now,
        }
      );
      return true;
    },

    async hasMissionActionEvidence({ userId, missionId, targetId = "", periodKey = "", minCreatedAt = 0, nowSec }) {
      const uid = String(userId || "").trim();
      const mid = String(missionId || "").trim();
      const tid = String(targetId || "").trim();
      const pKey = String(periodKey || "").trim();
      if (!uid || !mid) return false;
      const now = nowSec !== undefined ? Number(nowSec) : Math.floor(Date.now() / 1000);
      const evidenceKey = `mev:${uid}:${mid}:${tid}`;
      const row = await rawDb.get(
        `SELECT nonce, "action", created_at, expires_at
         FROM ${prefix}_s2s_nonces
         WHERE nonce = :nonce
           AND expires_at > :now
           AND created_at >= :minCreated
           AND created_at <= :maxCreated`,
        {
          ":nonce": evidenceKey,
          ":now": now,
          ":minCreated": Number(minCreatedAt) || 0,
          ":maxCreated": now + 60,
        }
      );
      if (!row || !row.nonce) return false;
      if (pKey) {
        const expectedAction = `mission_evidence:${mid}:${pKey}`;
        if (String(row.action || "") !== expectedAction) {
          return false;
        }
      }
      return true;
    },

    async executeUserAccountDeletion(telegramId, deletionOpts = {}) {
      return await cascadeDeleteUser(rawDb, String(telegramId), {
        ...deletionOpts,
        prefix,
      });
    },
  });
}

export async function resolveRuntimeStagingIdentity({ privilegedGateway = null, db = null, prefix = "" } = {}) {
  try {
    if (privilegedGateway && typeof privilegedGateway.getStagingIdentity === "function") {
      return await privilegedGateway.getStagingIdentity();
    }
    if (
      db &&
      typeof db === "object" &&
      db.__isRestrictedPublicProxy !== true &&
      typeof db.get === "function"
    ) {
      const gw = createPrivilegedGateway(db, { prefix });
      return await gw.getStagingIdentity();
    }
  } catch {
    // Fail closed when Vault/table/identity cannot be verified
  }
  return Object.freeze({ telegramAppId: null, webAppOrigin: null });
}
