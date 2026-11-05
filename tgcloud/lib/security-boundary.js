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
  INTERNAL_VAULT_ACCESS,
  createPublicDbProxy,
  getSecretValue,
  computeHmacSha256Hex,
  timingSafeEqualHex,
  buildS2sCanonicalString,
  verifyS2sHmac,
} from "./secrets-vault.js";
import { verifyAndClaimS2sNonce } from "./s2s-queue.js";
import { cascadeDeleteUser } from "./cascades.js";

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

  const nowEpoch = options.nowEpoch !== undefined ? Number(options.nowEpoch) : Math.floor(Date.now() / 1000);
  const maxAgeSeconds = options.maxAgeSeconds !== undefined ? Number(options.maxAgeSeconds) : 86400;
  const maxFutureSkewSeconds = 300;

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

/**
 * Creates a sealed Privileged Gateway around `rawDb`.
 * - Never returns `rawDb` or `INTERNAL_VAULT_ACCESS`.
 * - Never returns raw secret values to callers.
 * - Provides `getPublicDb()` which always returns a frozen `createPublicDbProxy(rawDb)`.
 */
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

  return Object.freeze({
    getPublicDb() {
      return publicDbProxy;
    },

    async isBotConfigured() {
      const token = await resolveInternalSecret("BOT_TOKEN");
      return Boolean(token && token.length > 0);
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

    async verifyS2sInboundRequest({ secretKeyName = "CF_S2S_SHARED_SECRET", timestamp, nonce, method = "POST", action, bodyRaw = "", signatureHex, nowEpoch }) {
      await verifyS2sHmac(
        rawDb,
        {
          secretKeyName,
          timestamp,
          nonce,
          method,
          action,
          bodyRaw,
          signatureHex,
          nowEpoch,
        },
        {
          prefix,
          callerToken: INTERNAL_VAULT_ACCESS,
        }
      );

      await verifyAndClaimS2sNonce(
        rawDb,
        {
          nonce,
          action,
          timestamp,
          nowEpoch,
        },
        { prefix }
      );

      return { ok: true, action, nonce };
    },

    async signS2sOutboundRequest({ secretKeyName = "CF_S2S_SHARED_SECRET", method = "POST", action, bodyRaw = "", timestamp, nonce }) {
      const secretVal = await resolveInternalSecret(secretKeyName);
      if (!secretVal) {
        throw new Error(`S2S_OUTBOUND_SECRET_MISSING: Secret "${secretKeyName}" is not configured in _system_secrets`);
      }

      const ts = timestamp !== undefined ? Number(timestamp) : Math.floor(Date.now() / 1000);
      const generatedNonce = nonce || generateRandomNonce(`s2s_${ts}`);
      const canonical = buildS2sCanonicalString({
        timestamp: ts,
        nonce: generatedNonce,
        method,
        action,
        bodyRaw,
      });

      const signature = await computeHmacSha256Hex(secretVal, canonical);

      return {
        headers: {
          "X-S2S-Timestamp": String(ts),
          "X-S2S-Nonce": generatedNonce,
          "X-S2S-Action": String(action),
          "X-S2S-Signature": signature,
        },
        timestamp: ts,
        nonce: generatedNonce,
      };
    },

    async executeUserAccountDeletion(telegramId, deletionOpts = {}) {
      return await cascadeDeleteUser(rawDb, String(telegramId), {
        ...deletionOpts,
        prefix,
      });
    },
  });
}
