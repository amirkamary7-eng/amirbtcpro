// ============================================================================
// Phase 2 — Telegram Serverless Router & Application Entry (`tgcloud/lib/router.js`)
// ============================================================================
// Enforces:
// 1. Mandatory `createPublicDbProxy(rawDb)` on EVERY public, Mini App, Admin,
//    Webhook, and S2S route handler (`assertPublicDbProxyEnforced`).
// 2. Raw `db` is sealed inside `createPrivilegedGateway` and never exposed on
//    `ctx`, `request`, or `env`.
// 3. Fail-closed authentication (`PUBLIC`, `TELEGRAM_AUTH`, `ADMIN_AUTH`, `S2S_AUTH`).
// 4. Sanitized error boundary (`safeError`) that never leaks internal SQLite or
//    secret details in HTTP responses.
// 5. Zero host global dependencies (no host URL or Response required).
// ============================================================================

import {
  assertPublicDbProxyEnforced,
  createPrivilegedGateway,
  parseQueryString,
  evaluateAdminAuthorization,
  hasAdminPermission,
} from "./security-boundary.js";
import { createSqliteQueryBridge } from "./sql-adapter.js";
import { createCloudflareBridge } from "./cloudflare-bridge.js";
import { createCoreEndpointHandlers } from "./core-endpoints.js";
import { createAdminCoreHandlers } from "./admin-core.js";
import { createAdminMembershipHandlers } from "./admin-membership.js";
import { createAdminCommerceAdsHandlers } from "./admin-commerce-ads.js";
import { createAdminAlertEconomyHandlers } from "./admin-alert-economy.js";
import { createAdminRewardCenterHandlers } from "./admin-reward-center.js";
import { createAdminNotificationPlatformHandlers } from "./admin-notification-platform.js";
import { resolveStagingConfig } from "./staging-config.js";

const CORS_HEADERS = Object.freeze({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Telegram-Bot-Api-Secret-Token, X-S2S-Timestamp, X-S2S-Nonce, X-S2S-Action, X-S2S-Signature",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
});

export const TRUSTED_PLATFORM_AUTH_SYMBOL = Symbol.for("amirbtc.trusted.platform.auth");

function toStrictFiniteNumber(rawValue) {
  if (typeof rawValue === "number") {
    return Number.isFinite(rawValue) ? rawValue : NaN;
  }
  if (typeof rawValue === "string" && rawValue.trim() !== "") {
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function resolveValidationNowEpoch(rawNowMs) {
  if (rawNowMs === undefined || rawNowMs === null) {
    return { ok: true, nowEpoch: undefined };
  }
  let evaluated = rawNowMs;
  if (typeof rawNowMs === "function") {
    try {
      evaluated = rawNowMs();
    } catch {
      return { ok: false, nowEpoch: NaN };
    }
  }
  const ms = toStrictFiniteNumber(evaluated);
  if (!Number.isFinite(ms) || ms <= 0) {
    return { ok: false, nowEpoch: NaN };
  }
  const epoch = Math.floor(ms / 1000);
  if (!Number.isFinite(epoch) || epoch <= 0) {
    return { ok: false, nowEpoch: NaN };
  }
  return { ok: true, nowEpoch: epoch };
}

/**
 * Fail-closed validation of platform-verified `ctx.initData` from Telegram Serverless (`endpoints/rpc.js`).
 */
export function validatePlatformInitDataContext(platformInitData, options = {}) {
  if (!platformInitData || typeof platformInitData !== "object" || Array.isArray(platformInitData)) {
    return {
      ok: false,
      status: 401,
      code: "MISSING_INIT_DATA",
      message: "Missing verified Telegram Mini App initData context",
    };
  }

  const rawUser = platformInitData.user;
  if (!rawUser || typeof rawUser !== "object" || Array.isArray(rawUser)) {
    return {
      ok: false,
      status: 401,
      code: "MISSING_USER_IN_INIT_DATA",
      message: "Verified initData does not contain a valid user object",
    };
  }

  const uid = String(rawUser.id ?? "").trim();
  if (!/^\d{1,20}$/.test(uid) || Number(uid) <= 0) {
    return {
      ok: false,
      status: 401,
      code: "INVALID_USER_ID",
      message: "Verified initData is missing a valid positive numeric Telegram user.id",
    };
  }

  let authDate = null;
  const hasAuthDate =
    platformInitData.auth_date !== undefined &&
    platformInitData.auth_date !== null &&
    String(platformInitData.auth_date).trim() !== "";

  if (!hasAuthDate) {
    if (options.requireAuthDate !== false) {
      return {
        ok: false,
        status: 401,
        code: "MISSING_AUTH_DATE",
        message: "Missing auth_date in platform initData",
      };
    }
  } else {
    authDate = Number(platformInitData.auth_date);
    if (!Number.isInteger(authDate) || authDate <= 0) {
      return {
        ok: false,
        status: 401,
        code: "INVALID_AUTH_DATE",
        message: "Invalid auth_date in platform initData",
      };
    }

    if (options.enforceFreshness !== false) {
      const hasNowSec =
        Object.prototype.hasOwnProperty.call(options, "nowSec") &&
        options.nowSec !== undefined;
      const hasNowEpoch =
        Object.prototype.hasOwnProperty.call(options, "nowEpoch") &&
        options.nowEpoch !== undefined;
      const rawNow = hasNowSec
        ? options.nowSec
        : hasNowEpoch
          ? options.nowEpoch
          : Math.floor(Date.now() / 1000);
      const nowSec = toStrictFiniteNumber(rawNow);
      const hasMaxAge =
        Object.prototype.hasOwnProperty.call(options, "maxAgeSeconds") &&
        options.maxAgeSeconds !== undefined;
      const maxAgeSeconds = hasMaxAge
        ? toStrictFiniteNumber(options.maxAgeSeconds)
        : 86400;
      if (
        !Number.isFinite(nowSec) ||
        nowSec <= 0 ||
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
      if (authDate > nowSec + 300) {
        return {
          ok: false,
          status: 401,
          code: "FUTURE_AUTH_DATE",
          message: "initData auth_date is in the future",
        };
      }
      if (nowSec - authDate > maxAgeSeconds) {
        return {
          ok: false,
          status: 401,
          code: "EXPIRED_INIT_DATA",
          message: "Telegram initData has expired",
        };
      }
    }
  }

  return {
    ok: true,
    status: 200,
    user: {
      id: uid,
      username: rawUser.username ? String(rawUser.username) : null,
      first_name: rawUser.first_name ? String(rawUser.first_name) : null,
      last_name: rawUser.last_name ? String(rawUser.last_name) : null,
      language_code: rawUser.language_code ? String(rawUser.language_code) : "fa",
      is_premium: Boolean(rawUser.is_premium),
    },
    authDate,
    queryId: platformInitData.query_id ? String(platformInitData.query_id) : null,
    startParam: platformInitData.start_param ? String(platformInitData.start_param) : null,
  };
}

export class UniversalResponse {
  constructor(body, init = {}) {
    this.status = init.status || 200;
    this.headers = init.headers || {};
    this.body = body;
    this._jsonCache = null;
  }

  async json() {
    if (this._jsonCache !== null) return this._jsonCache;
    this._jsonCache = typeof this.body === "string" ? JSON.parse(this.body) : this.body;
    return this._jsonCache;
  }

  async text() {
    if (this.body instanceof Uint8Array) {
      let out = "";
      for (let i = 0; i < this.body.length; i++) out += String.fromCharCode(this.body[i]);
      return out;
    }
    return typeof this.body === "string" ? this.body : JSON.stringify(this.body);
  }

  async arrayBuffer() {
    if (this.body instanceof Uint8Array) {
      return this.body.buffer.slice(this.body.byteOffset, this.body.byteOffset + this.body.byteLength);
    }
    const str = await this.text();
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out.buffer;
  }
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  const jsonStr = JSON.stringify(payload);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    ...CORS_HEADERS,
    ...extraHeaders,
  };
  if (typeof Response !== "undefined") {
    try {
      return new Response(jsonStr, { status, headers });
    } catch {
      // Fall through to UniversalResponse
    }
  }
  return new UniversalResponse(jsonStr, { status, headers });
}

function parsePathAndQuery(urlInput) {
  const raw = String(urlInput || "/");
  const withoutProto = raw.replace(/^[a-zA-Z]+:\/\/[^\/]+/, "");
  const qIdx = withoutProto.indexOf("?");
  let pathname = qIdx >= 0 ? withoutProto.slice(0, qIdx) : withoutProto;
  pathname = pathname.replace(/\/+$/, "") || "/";
  const qStr = qIdx >= 0 ? withoutProto.slice(qIdx + 1) : "";
  const queryMap = parseQueryString(qStr);

  return {
    pathname,
    query: {
      get: (key) => (queryMap.has(key) ? queryMap.get(key) : null),
      has: (key) => queryMap.has(key),
      entries: () => queryMap.entries(),
    },
  };
}

function normalizeHeaders(headersInput) {
  const out = {};
  if (!headersInput) return out;
  if (typeof headersInput.entries === "function") {
    for (const [k, v] of headersInput.entries()) {
      out[String(k).toLowerCase()] = String(v);
    }
  } else if (typeof headersInput === "object") {
    for (const [k, v] of Object.entries(headersInput)) {
      if (v !== undefined && v !== null) {
        out[String(k).toLowerCase()] = String(v);
      }
    }
  }
  return out;
}

export function createTelegramServerlessApp({
  rawDb,
  prefix = "",
  adminTelegramIds = [],
  cloudflareBaseUrl,
  fetchImpl = null,
  apiClient = null,
  maxWatchlist = 50,
  requiredChannel,
  botUsername,
  webAppUrl,
  telegramAppId,
  nowMs = null,
}) {
  if (!rawDb || typeof rawDb !== "object") {
    throw new Error("SERVERLESS_APP_INIT_ERROR: rawDb is required to initialize Telegram Serverless App");
  }

  const p = prefix || "";
  // adminTelegramIds is kept strictly for signature compatibility; DB `admins` table is authoritative.
  void adminTelegramIds;

  // Seal rawDb inside the privileged gateway; extract ONLY the restricted public proxy
  const privilegedGateway = createPrivilegedGateway(rawDb, { prefix: p });
  const publicDb = privilegedGateway.getPublicDb();
  assertPublicDbProxyEnforced(publicDb, "createTelegramServerlessApp.init");

  const stagingConfig = resolveStagingConfig({
    cloudflareBaseUrl,
    requiredChannel,
    botUsername,
    webAppUrl,
    telegramAppId,
  });

  const sqlBridge = createSqliteQueryBridge(publicDb);
  const cloudflareBridge = createCloudflareBridge({
    privilegedGateway,
    publicDb,
    cloudflareBaseUrl: stagingConfig.cloudflareBaseUrl,
    fetchImpl: fetchImpl || (typeof fetch !== "undefined" ? fetch : null),
    prefix: p,
  });

  const handlers = createCoreEndpointHandlers({
    privilegedGateway,
    cloudflareBridge,
    apiClient,
    prefix: p,
    maxWatchlist,
    requiredChannel: stagingConfig.requiredChannel,
    botUsername: stagingConfig.botUsername,
    webAppUrl: stagingConfig.webAppUrl,
    telegramAppId: stagingConfig.telegramAppId,
    nowMs,
  });

  const adminCoreHandlers = createAdminCoreHandlers({
    privilegedGateway,
    apiClient,
    prefix: p,
    nowMs,
  });

  const adminMembershipHandlers = createAdminMembershipHandlers({
    privilegedGateway,
    apiClient,
    prefix: p,
    nowMs,
  });

  const adminCommerceAdsHandlers = createAdminCommerceAdsHandlers({
    privilegedGateway,
    apiClient,
    prefix: p,
    webAppUrl: stagingConfig.webAppUrl,
    nowMs,
  });

  const adminAlertEconomyHandlers = createAdminAlertEconomyHandlers({
    prefix: p,
    nowMs,
  });

  const adminRewardCenterHandlers = createAdminRewardCenterHandlers({
    prefix: p,
    nowMs,
  });

  const adminNotificationPlatformHandlers = createAdminNotificationPlatformHandlers({
    prefix: p,
    nowMs,
  });

  async function resolveAdminContext(userId) {
    const uid = String(userId ?? "").trim();
    if (!uid) {
      return {
        isAdmin: false,
        isSuperAdmin: false,
        role: "",
        permissions: Object.freeze([]),
      };
    }
    const row = await publicDb.get(
      `SELECT id, telegram_id, role, permissions, active FROM ${p}admins WHERE telegram_id = :uid AND active = 1`,
      { ":uid": uid }
    );
    const authz = evaluateAdminAuthorization(row);
    if (!authz.authorized) {
      return {
        isAdmin: false,
        isSuperAdmin: false,
        role: "",
        permissions: Object.freeze([]),
      };
    }
    return {
      isAdmin: true,
      isSuperAdmin: authz.isSuperAdmin,
      role: authz.role,
      permissions: authz.permissions,
    };
  }

  async function handleRequest(requestInput) {
    const method = String(requestInput.method || "GET").toUpperCase();

    if (method === "OPTIONS") {
      if (typeof Response !== "undefined") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      return new UniversalResponse("", { status: 204, headers: CORS_HEADERS });
    }

    const { pathname, query } = parsePathAndQuery(requestInput.url);
    const headers = normalizeHeaders(requestInput.headers);

    // Mandatory proxy enforcement BEFORE any route logic runs
    assertPublicDbProxyEnforced(publicDb, `${method} ${pathname}`);

    let bodyRaw = "";
    let parsedBody = {};

    if (method !== "GET" && method !== "HEAD") {
      if (typeof requestInput.text === "function") {
        bodyRaw = await requestInput.text();
      } else if (typeof requestInput.body === "string") {
        bodyRaw = requestInput.body;
      } else if (requestInput.body && typeof requestInput.body === "object") {
        parsedBody = requestInput.body;
        bodyRaw = JSON.stringify(requestInput.body);
      }

      if (bodyRaw && Object.keys(parsedBody).length === 0) {
        try {
          parsedBody = JSON.parse(bodyRaw);
        } catch {
          return jsonResponse({ status: "error", code: "INVALID_JSON_BODY", message: "Request body must be valid JSON" }, 400);
        }
      }
    }

    const hasTrustedPlatformEnvelope = Boolean(
      requestInput &&
        typeof requestInput === "object" &&
        Object.prototype.hasOwnProperty.call(requestInput, TRUSTED_PLATFORM_AUTH_SYMBOL)
    );

    // Optionally resolve verified user identity for hybrid routes (such as analysis/news detail view or chart resolve)
    const resolvedNowClock = resolveValidationNowEpoch(requestInput.nowMs);
    const effectiveNowEpoch = resolvedNowClock.nowEpoch;
    let optionalVerifiedUser = null;
    if (hasTrustedPlatformEnvelope) {
      const optAuth = validatePlatformInitDataContext(requestInput[TRUSTED_PLATFORM_AUTH_SYMBOL], {
        requireAuthDate: true,
        nowEpoch: effectiveNowEpoch,
      });
      if (optAuth.ok && optAuth.user) {
        optionalVerifiedUser = optAuth.user;
      }
    } else if (headers["x-telegram-init-data"]) {
      const optAuth = await privilegedGateway.verifyTelegramInitData(headers["x-telegram-init-data"], {
        nowEpoch: effectiveNowEpoch,
      });
      if (optAuth.ok && optAuth.user) {
        optionalVerifiedUser = optAuth.user;
      }
    }

    const baseCtx = {
      method,
      pathname,
      query,
      headers,
      bodyRaw,
      body: parsedBody,
      db: publicDb,
      sqlBridge,
      json: (payload, status = 200, extraHeaders = {}) => jsonResponse(payload, status, extraHeaders),
      csv: (csvText, filename) => {
        const csvHeaders = {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "X-Content-Type-Options": "nosniff",
        };
        if (typeof Response !== "undefined") {
          try {
            return new Response(csvText, { status: 200, headers: csvHeaders });
          } catch {}
        }
        return new UniversalResponse(csvText, { status: 200, headers: csvHeaders });
      },
      binary: (payload, status = 200, binHeaders = {}) => {
        if (typeof Response !== "undefined") {
          try {
            return new Response(payload, { status, headers: binHeaders });
          } catch {}
        }
        return new UniversalResponse(payload, { status, headers: binHeaders });
      },
      user: optionalVerifiedUser,
      isAdmin: false,
      nowMs: requestInput.nowMs,
      simulateReferralInterruption: requestInput.simulateReferralInterruption,
    };

    try {
      // Never allow internal S2S or raw Telegram webhook endpoints over Mini App RPC
      if (hasTrustedPlatformEnvelope && (pathname === "/telegram" || pathname.startsWith("/api/internal/"))) {
        return jsonResponse(
          {
            status: "error",
            code: "RPC_FORBIDDEN_INTERNAL_ROUTE",
            message: "Internal S2S and webhook routes cannot be invoked via Mini App RPC",
          },
          403
        );
      }

      // ── ZONE 1: PUBLIC / HYBRID ROUTES (PublicDbProxy Enforced, Optional Verified User Attached) ──
      if (method === "GET" && pathname === "/") {
        return await handlers.handleRoot(baseCtx);
      }
      if (method === "GET" && pathname === "/api/health") {
        return await handlers.handleHealth(baseCtx);
      }
      if (method === "GET" && pathname === "/api/system/status") {
        return await handlers.handleSystemStatus(baseCtx);
      }
      if (method === "GET" && pathname === "/api/market") {
        return await handlers.handleMarketList(baseCtx);
      }
      if (method === "GET" && pathname === "/api/market/overview") {
        return await handlers.handleMarketOverview(baseCtx);
      }
      if (method === "GET" && pathname === "/api/market/price") {
        return await handlers.handleMarketSinglePrice(baseCtx);
      }
      if (method === "GET" && pathname === "/api/market/search") {
        return await handlers.handleMarketSearch(baseCtx);
      }
      if (method === "GET" && pathname === "/api/forex") {
        return await handlers.handleForexList(baseCtx);
      }
      if (method === "POST" && pathname === "/telegram") {
        return await handlers.handleTelegramWebhook(baseCtx);
      }
      if (method === "GET" && pathname === "/api/farsi-news") {
        return await handlers.handleFarsiNews(baseCtx);
      }
      if (method === "GET" && /^\/api\/farsi-news\/[A-Za-z0-9_.-]+$/.test(pathname)) {
        const articleId = pathname.split("/")[3];
        return await handlers.handleGetNewsArticleDetail(baseCtx, articleId);
      }
      if (method === "POST" && /^\/api\/farsi-news\/[A-Za-z0-9_.-]+\/view$/.test(pathname)) {
        const articleId = pathname.split("/")[3];
        return await handlers.handleRecordNewsArticleView(baseCtx, articleId);
      }
      if (method === "GET" && pathname === "/api/analyses") {
        return await handlers.handleListAnalyses(baseCtx);
      }
      if (method === "GET" && /^\/api\/analyses\/[A-Za-z0-9_-]+$/.test(pathname)) {
        const analysisId = pathname.split("/")[3];
        return await handlers.handleGetAnalysisDetail(baseCtx, analysisId);
      }
      if (method === "POST" && /^\/api\/analyses\/[A-Za-z0-9_-]+\/view$/.test(pathname)) {
        const analysisId = pathname.split("/")[3];
        return await handlers.handleRecordAnalysisView(baseCtx, analysisId);
      }
      if (method === "GET" && pathname === "/api/charts/resolve") {
        return await handlers.handleChartsResolve(baseCtx);
      }
      if (method === "GET" && pathname === "/api/calendar/events") {
        return await handlers.handleCalendarEvents(baseCtx);
      }
      if (method === "GET" && pathname === "/api/sessions/online") {
        return await handlers.handleSessionsOnline(baseCtx);
      }
      if (method === "GET" && pathname === "/api/advertisements/popups") {
        return await handlers.handleAdvertisementsPopups(baseCtx);
      }
      if (method === "GET" && /^\/api\/advertisements\/image\/[^/]+$/.test(pathname)) {
        const imageId = pathname.slice("/api/advertisements/image/".length);
        return await handlers.handleServeAdImage(baseCtx, imageId);
      }
      if (method === "GET" && pathname === "/api/rewards/vpn/plans") {
        return await handlers.handleGetVpnPlans(baseCtx);
      }
      if (method === "GET" && /^\/api\/content\/[A-Za-z0-9_-]+$/.test(pathname)) {
        const key = pathname.split("/").pop();
        return await handlers.handleGetContent(baseCtx, key);
      }

      // ── ZONE 2: INBOUND S2S ROUTES (Fail-Closed HMAC + Method + Path + Action + Nonce) ──
      if (pathname === "/api/internal/s2s" || pathname.startsWith("/api/internal/s2s/")) {
        const s2sTimestamp = headers["x-s2s-timestamp"];
        const s2sNonce = headers["x-s2s-nonce"];
        const s2sAction = headers["x-s2s-action"];
        const s2sSignature = headers["x-s2s-signature"];

        // Preserve raw pathname segment structure (before trailing-slash strip) so traversal/double-slash cannot normalize away
        const rawUrlPath = String(requestInput.url || "/").replace(/^[a-zA-Z]+:\/\/[^\/]+/, "").split("?")[0];

        let s2sAuth;
        try {
          s2sAuth = await privilegedGateway.verifyS2sInboundRequest(
            {
              timestamp: s2sTimestamp,
              nonce: s2sNonce,
              method,
              path: rawUrlPath,
              action: s2sAction,
              bodyRaw,
              signatureHex: s2sSignature,
            },
            requestInput.nowMs !== undefined && requestInput.nowMs !== null
              ? { nowSec: effectiveNowEpoch }
              : {}
          );
        } catch (s2sErr) {
          const errCode = String(s2sErr?.code || "");
          const errMsg = String(s2sErr?.message || "");
          const errStatus = Number(s2sErr?.status || 0);

          if (errCode === "S2S_NONCE_REPLAY_DETECTED" || errMsg.includes("S2S_NONCE_REPLAY_DETECTED")) {
            return jsonResponse(
              {
                status: "error",
                code: "S2S_NONCE_REPLAY",
                message: "Duplicate S2S nonce rejected",
              },
              409
            );
          }

          if (errCode === "S2S_SECRET_NOT_CONFIGURED") {
            return jsonResponse(
              {
                status: "error",
                code: "S2S_SECRET_NOT_CONFIGURED",
                message: "S2S authentication secret is not configured",
              },
              503
            );
          }

          if (
            errCode === "S2S_METHOD_NOT_ALLOWED" ||
            errCode === "S2S_PATH_NOT_ALLOWED" ||
            errCode === "S2S_ACTION_MISMATCH"
          ) {
            return jsonResponse(
              {
                status: "error",
                code: errCode,
                message:
                  errCode === "S2S_METHOD_NOT_ALLOWED"
                    ? "HTTP method not allowed for S2S endpoint"
                    : errCode === "S2S_ACTION_MISMATCH"
                      ? "S2S action does not match target endpoint"
                      : "S2S endpoint path is not allowed",
              },
              403
            );
          }

          if (
            errStatus === 500 ||
            errCode === "S2S_VERIFICATION_INTERNAL_ERROR" ||
            errCode === "S2S_INVALID_SERVER_TIME" ||
            errCode === "S2S_INVALID_WINDOW_CONFIG"
          ) {
            return jsonResponse(
              {
                status: "error",
                code: "S2S_VERIFICATION_UNAVAILABLE",
                message: "S2S authentication verification failed internally",
              },
              500
            );
          }

          const safeCode =
            errCode === "S2S_TIMESTAMP_OUT_OF_WINDOW"
              ? "S2S_TIMESTAMP_OUT_OF_WINDOW"
              : "S2S_UNAUTHORIZED";
          return jsonResponse(
            {
              status: "error",
              code: safeCode,
              message:
                safeCode === "S2S_TIMESTAMP_OUT_OF_WINDOW"
                  ? "S2S request timestamp outside allowed window"
                  : "Invalid S2S authentication",
            },
            401
          );
        }

        if (!s2sAuth || s2sAuth.ok !== true) {
          return jsonResponse(
            {
              status: "error",
              code: "S2S_UNAUTHORIZED",
              message: "Invalid S2S authentication",
            },
            401
          );
        }

        if (method === "POST" && pathname === "/api/internal/s2s/alerts/trigger") {
          return await handlers.handleS2sAlertTrigger(baseCtx);
        }
        if (method === "POST" && pathname === "/api/internal/s2s/news/ingest") {
          return await handlers.handleS2sNewsIngest(baseCtx);
        }

        return jsonResponse({ status: "error", code: "S2S_ROUTE_NOT_FOUND", message: "Unknown S2S endpoint" }, 404);
      }

      // ── ZONE 3: TELEGRAM AUTHENTICATED ROUTES (Mini App & Admin) ───────────────────
      // When invoked via `tgcloud/endpoints/rpc.js` (`hasTrustedPlatformEnvelope === true`),
      // authenticate EXCLUSIVELY using the platform-verified `ctx.initData` and NEVER
      // trust client-supplied `X-Telegram-Init-Data` headers.
      let authResult;
      if (hasTrustedPlatformEnvelope) {
        authResult = validatePlatformInitDataContext(requestInput[TRUSTED_PLATFORM_AUTH_SYMBOL], {
          requireAuthDate: true,
          nowEpoch: effectiveNowEpoch,
        });
      } else {
        const initDataHeader = headers["x-telegram-init-data"] || "";
        authResult = await privilegedGateway.verifyTelegramInitData(initDataHeader, {
          nowEpoch: effectiveNowEpoch,
        });
      }

      if (!authResult.ok) {
        return jsonResponse(
          {
            status: "error",
            code: authResult.code,
            message: authResult.message,
          },
          authResult.status || 401
        );
      }

      const adminCtx = await resolveAdminContext(authResult.user.id);
      const authedCtx = Object.freeze({
        ...baseCtx,
        user: authResult.user,
        startParam: authResult.startParam || null,
        queryId: authResult.queryId || null,
        isAdmin: adminCtx.isAdmin,
        isSuperAdmin: adminCtx.isSuperAdmin,
        adminRole: adminCtx.role,
        adminPermissions: adminCtx.permissions,
        allowBodyReferrerFallback: false,
        hasPermission(perm) {
          return hasAdminPermission(adminCtx, perm);
        },
      });

      // Admin + Permission gate helper (fail-closed RBAC)
      const requirePermissionGate = (requiredPermission) => {
        if (!authedCtx.isAdmin) {
          return jsonResponse(
            { status: "error", code: "FORBIDDEN_ADMIN_ONLY", message: "Administrator access required" },
            403
          );
        }
        if (requiredPermission && !authedCtx.hasPermission(requiredPermission)) {
          return jsonResponse(
            {
              status: "error",
              code: "FORBIDDEN_ADMIN_ONLY",
              message: `Administrator permission '${requiredPermission}' required`,
            },
            403
          );
        }
        return null;
      };

      // ── User Management & Profile
      if (method === "POST" && pathname === "/api/users/bootstrap") {
        return await handlers.handleUserBootstrap(authedCtx);
      }
      if (method === "GET" && pathname === "/api/users/me") {
        return await handlers.handleGetMe(authedCtx);
      }
      if ((method === "PUT" || method === "POST") && (pathname === "/api/users/me/settings" || pathname === "/api/users/lang")) {
        return await handlers.handleUpdateUserSettings(authedCtx);
      }
      if (method === "DELETE" && pathname === "/api/users/me") {
        return await handlers.handleDeleteAccount(authedCtx);
      }
      if ((method === "GET" || method === "POST") && (pathname === "/api/check-join" || pathname === "/api/users/check-join")) {
        return await handlers.handleCheckJoin(authedCtx);
      }
      if (method === "POST" && pathname === "/api/sessions/heartbeat") {
        return await handlers.handleSessionHeartbeat(authedCtx);
      }
      if (method === "POST" && pathname === "/api/sessions/end") {
        return await handlers.handleSessionEnd(authedCtx);
      }

      // ── Authenticated Market Spot Prices (Zone 3 — Batch 4C-B)
      if (method === "GET" && pathname === "/api/market/prices") {
        return await handlers.handleMarketPrices(authedCtx);
      }

      // ── Watchlist
      if (method === "GET" && pathname === "/api/watchlist") {
        return await handlers.handleGetWatchlist(authedCtx);
      }
      if (method === "PUT" && pathname === "/api/watchlist") {
        return await handlers.handleReplaceWatchlist(authedCtx);
      }
      if (method === "POST" && pathname === "/api/watchlist") {
        return await handlers.handleAddWatchlistItem(authedCtx);
      }
      if (method === "DELETE" && (pathname === "/api/watchlist" || pathname.startsWith("/api/watchlist/"))) {
        const rawSymbol = pathname.startsWith("/api/watchlist/")
          ? pathname.slice("/api/watchlist/".length)
          : "";
        return await handlers.handleRemoveWatchlistItem(authedCtx, rawSymbol);
      }

      // ── Wallet & Token Ledger
      if (method === "GET" && (pathname === "/api/wallet" || pathname === "/api/wallet/balance" || pathname === "/api/wallet/summary")) {
        return await handlers.handleGetWalletSummary(authedCtx);
      }
      if (method === "GET" && (pathname === "/api/wallet/history" || pathname === "/api/wallet/ledger")) {
        return await handlers.handleGetWalletHistory(authedCtx);
      }
      if (method === "GET" && /^\/api\/wallet\/transaction\/[^/]+$/.test(pathname)) {
        const txId = pathname.slice("/api/wallet/transaction/".length);
        return await handlers.handleGetWalletTransaction(authedCtx, txId);
      }
      if (method === "GET" && pathname === "/api/wallet/claim") {
        return await handlers.handleGetClaimStatus(authedCtx);
      }
      if (method === "POST" && pathname === "/api/wallet/claim") {
        return await handlers.handleClaimDailyCheckin(authedCtx);
      }
      if (method === "GET" && (pathname === "/api/wallet/missions" || pathname === "/api/missions")) {
        return await handlers.handleGetWalletMissions(authedCtx);
      }
      if (method === "POST" && pathname === "/api/wallet/mission/issue-token") {
        return await handlers.handleIssueMissionToken(authedCtx);
      }
      if (method === "POST" && pathname === "/api/wallet/mission/complete") {
        return await handlers.handleCompleteMission(authedCtx);
      }
      if (method === "GET" && pathname === "/api/wheel/status") {
        return await handlers.handleWheelStatus(authedCtx);
      }
      if (method === "POST" && pathname === "/api/wheel/spin") {
        return await handlers.handleWheelSpin(authedCtx);
      }
      if (method === "GET" && pathname === "/api/wheel/history") {
        return await handlers.handleWheelHistory(authedCtx);
      }

      // ── Referral System
      if (method === "GET" && (pathname === "/api/referrals/stats" || pathname === "/api/referral/summary")) {
        return await handlers.handleReferralStats(authedCtx);
      }
      if (method === "GET" && (pathname === "/api/referrals/history" || pathname === "/api/referral/list")) {
        return await handlers.handleReferralHistory(authedCtx);
      }
      if (method === "GET" && pathname === "/api/referrals/tokens") {
        return await handlers.handleReferralTokens(authedCtx);
      }
      if (method === "GET" && pathname === "/api/referrals/leaderboard") {
        return await handlers.handleReferralLeaderboard(authedCtx);
      }

      // ── Price Alerts
      if (method === "GET" && pathname === "/api/alerts") {
        return await handlers.handleListAlerts(authedCtx);
      }
      if (method === "GET" && pathname === "/api/alerts/quota") {
        return await handlers.handleGetAlertQuota(authedCtx);
      }
      if (method === "POST" && pathname === "/api/alerts") {
        return await handlers.handleCreateAlert(authedCtx);
      }
      if (method === "DELETE" && /^\/api\/alerts\/(?!quota$)[A-Za-z0-9_\-]+$/.test(pathname)) {
        const alertId = pathname.split("/").pop();
        return await handlers.handleDeleteAlert(authedCtx, alertId);
      }

      // ── Support Tickets
      if (method === "POST" && pathname === "/api/tickets") {
        return await handlers.handleCreateTicket(authedCtx);
      }
      if (method === "GET" && pathname === "/api/tickets") {
        return await handlers.handleListUserTickets(authedCtx);
      }
      if (method === "GET" && pathname === "/api/tickets/all") {
        const adminCheck = requirePermissionGate("tickets.view");
        if (adminCheck) return adminCheck;
        return await handlers.handleListAllTickets(authedCtx);
      }
      if (method === "GET" && /^\/api\/tickets\/[^/]*\/messages$/.test(pathname)) {
        const ticketId = pathname.slice("/api/tickets/".length, -"/messages".length);
        return await handlers.handleGetTicketMessages(authedCtx, ticketId);
      }
      if (method === "POST" && /^\/api\/tickets\/[^/]*\/messages$/.test(pathname)) {
        const ticketId = pathname.slice("/api/tickets/".length, -"/messages".length);
        return await handlers.handleAddTicketMessage(authedCtx, ticketId);
      }
      if (method === "POST" && /^\/api\/tickets\/[^/]*\/reply$/.test(pathname)) {
        const ticketId = pathname.slice("/api/tickets/".length, -"/reply".length);
        return await handlers.handleReplyTicket(authedCtx, ticketId);
      }
      if (method === "POST" && /^\/api\/admin\/tickets\/[^/]*\/reply$/.test(pathname)) {
        const adminCheck = requirePermissionGate("tickets.reply");
        if (adminCheck) return adminCheck;
        const ticketId = pathname.slice("/api/admin/tickets/".length, -"/reply".length);
        return await handlers.handleAdminReplyTicket(authedCtx, ticketId);
      }
      if (method === "DELETE" && /^\/api\/tickets\/(?!all$)[A-Za-z0-9_\-]+$/.test(pathname)) {
        const ticketId = pathname.split("/").pop();
        return await handlers.handleDeleteTicket(authedCtx, ticketId);
      }

      // ── Market Analyses (Admin & Legacy Routes)
      if (method === "POST" && (pathname === "/api/analyses" || pathname === "/api/admin/analyses")) {
        const adminCheck = requirePermissionGate("analysis.publish");
        if (adminCheck) return adminCheck;
        return await handlers.handleCreateAnalysis(authedCtx);
      }
      if (method === "PUT" && (/^\/api\/analyses\/[A-Za-z0-9_-]+$/.test(pathname) || /^\/api\/admin\/analyses\/[A-Za-z0-9_-]+$/.test(pathname))) {
        const adminCheck = requirePermissionGate("analysis.edit");
        if (adminCheck) return adminCheck;
        const analysisId = pathname.split("/").pop();
        return await handlers.handleUpdateAnalysis(authedCtx, analysisId);
      }
      if (method === "DELETE" && (/^\/api\/analyses\/[A-Za-z0-9_-]+$/.test(pathname) || /^\/api\/admin\/analyses\/[A-Za-z0-9_-]+$/.test(pathname))) {
        const adminCheck = requirePermissionGate("analysis.delete");
        if (adminCheck) return adminCheck;
        const analysisId = pathname.split("/").pop();
        return await handlers.handleDeleteAnalysis(authedCtx, analysisId);
      }

      // ── Promo Campaigns
      if (method === "GET" && pathname === "/api/campaigns") {
        return await handlers.handleListActiveCampaigns(authedCtx);
      }
      if (method === "GET" && /^\/api\/campaigns\/[A-Za-z0-9_-]+$/.test(pathname)) {
        const campaignId = pathname.split("/")[3];
        return await handlers.handleGetCampaignDetail(authedCtx, campaignId);
      }
      if (method === "POST" && /^\/api\/campaigns\/[A-Za-z0-9_-]+\/register$/.test(pathname)) {
        const campaignId = pathname.split("/")[3];
        return await handlers.handleRegisterCampaign(authedCtx, campaignId);
      }
      if (method === "GET" && pathname === "/api/admin/campaigns") {
        const adminCheck = requirePermissionGate("campaigns.view");
        if (adminCheck) return adminCheck;
        return await adminCommerceAdsHandlers.handleAdminListCampaigns(authedCtx);
      }
      if (method === "POST" && pathname === "/api/admin/campaigns") {
        const adminCheck = requirePermissionGate("campaigns.manage");
        if (adminCheck) return adminCheck;
        return await adminCommerceAdsHandlers.handleAdminCreateCampaign(authedCtx);
      }
      if (method === "POST" && pathname === "/api/admin/campaigns/upload-image") {
        const adminCheck = requirePermissionGate("campaigns.manage");
        if (adminCheck) return adminCheck;
        return await adminCommerceAdsHandlers.handleAdminUploadCampaignImage(authedCtx);
      }
      if (method === "GET" && /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]{1,64}\/registrations\/export$/.test(pathname)) {
        const adminCheck = requirePermissionGate("campaigns.view");
        if (adminCheck) return adminCheck;
        const campaignId = pathname.split("/")[4];
        return await adminCommerceAdsHandlers.handleAdminExportCampaignRegistrationsCsv(authedCtx, campaignId);
      }
      if (method === "GET" && /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]{1,64}\/registrations$/.test(pathname)) {
        const adminCheck = requirePermissionGate("campaigns.view");
        if (adminCheck) return adminCheck;
        const campaignId = pathname.split("/")[4];
        return await adminCommerceAdsHandlers.handleAdminListRegistrations(authedCtx, campaignId);
      }
      if ((method === "PUT" || method === "POST") && /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]{1,64}\/status$/.test(pathname)) {
        const adminCheck = requirePermissionGate("campaigns.manage");
        if (adminCheck) return adminCheck;
        const campaignId = pathname.split("/")[4];
        return await adminCommerceAdsHandlers.handleAdminSetCampaignStatus(authedCtx, campaignId);
      }
      if (/^\/api\/admin\/campaigns\/(?!upload-image$)[A-Za-z0-9_-]{1,64}$/.test(pathname)) {
        const campaignId = pathname.split("/")[4];
        if (method === "GET") {
          const adminCheck = requirePermissionGate("campaigns.view");
          if (adminCheck) return adminCheck;
          return await adminCommerceAdsHandlers.handleAdminGetCampaign(authedCtx, campaignId);
        }
        if (method === "PUT" || method === "PATCH") {
          const adminCheck = requirePermissionGate("campaigns.manage");
          if (adminCheck) return adminCheck;
          return await adminCommerceAdsHandlers.handleAdminUpdateCampaign(authedCtx, campaignId);
        }
        if (method === "DELETE") {
          const adminCheck = requirePermissionGate("campaigns.manage");
          if (adminCheck) return adminCheck;
          return await adminCommerceAdsHandlers.handleAdminDeleteCampaign(authedCtx, campaignId);
        }
      }

      // ── Cosmetics Store
      if (method === "GET" && pathname === "/api/cosmetics/mine") {
        return await handlers.handleGetMyCosmetics(authedCtx);
      }
      if (method === "GET" && (pathname === "/api/cosmetics" || pathname === "/api/cosmetics/catalog" || pathname === "/api/cosmetics/me")) {
        return await handlers.handleListCosmetics(authedCtx);
      }
      if (method === "POST" && pathname === "/api/cosmetics/purchase") {
        return await handlers.handlePurchaseCosmetic(authedCtx);
      }
      if (method === "POST" && /^\/api\/cosmetics\/[^/]+\/purchase$/.test(pathname)) {
        const cosmeticId = pathname.split("/")[3];
        return await handlers.handlePurchaseCosmeticById(authedCtx, cosmeticId);
      }
      if (method === "POST" && /^\/api\/cosmetics\/[^/]+\/activate$/.test(pathname)) {
        const cosmeticId = pathname.split("/")[3];
        return await handlers.handleActivateCosmetic(authedCtx, cosmeticId);
      }

      // ── VPN Market & Reward Purchases
      if (method === "POST" && pathname === "/api/rewards/vpn/purchase") {
        return await handlers.handlePurchaseVpnPlan(authedCtx);
      }
      if (method === "GET" && pathname === "/api/rewards/purchases") {
        return await handlers.handleGetRewardPurchases(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/reward-purchases") {
        const adminCheck = requirePermissionGate("wallet.view");
        if (adminCheck) return adminCheck;
        return await adminCommerceAdsHandlers.handleAdminListRewardPurchases(authedCtx);
      }
      if (method === "POST" && /^\/api\/admin\/reward-purchases\/[^/]+\/fulfill$/.test(pathname)) {
        const adminCheck = requirePermissionGate("wallet.manage");
        if (adminCheck) return adminCheck;
        const purchaseId = pathname.split("/")[4];
        return await adminCommerceAdsHandlers.handleAdminFulfillRewardPurchase(authedCtx, purchaseId);
      }
      if (method === "POST" && /^\/api\/admin\/reward-purchases\/[^/]+\/cancel$/.test(pathname)) {
        const adminCheck = requirePermissionGate("wallet.manage");
        if (adminCheck) return adminCheck;
        const purchaseId = pathname.split("/")[4];
        return await adminCommerceAdsHandlers.handleAdminCancelRewardPurchase(authedCtx, purchaseId);
      }
      if (method === "GET" && /^\/api\/admin\/reward-purchases\/[^/]+$/.test(pathname)) {
        const adminCheck = requirePermissionGate("wallet.view");
        if (adminCheck) return adminCheck;
        const purchaseId = pathname.split("/")[4];
        return await adminCommerceAdsHandlers.handleAdminGetRewardPurchase(authedCtx, purchaseId);
      }

      // ── Calendar Reminders
      if (method === "GET" && pathname === "/api/calendar/reminders") {
        return await handlers.handleListCalendarReminders(authedCtx);
      }
      if (method === "POST" && pathname === "/api/calendar/reminders") {
        return await handlers.handleUpsertCalendarReminder(authedCtx);
      }
      if (method === "DELETE" && pathname === "/api/calendar/reminders") {
        return await handlers.handleDeleteCalendarReminder(authedCtx, "");
      }
      if (method === "DELETE" && /^\/api\/calendar\/reminders\/[^/]+$/.test(pathname)) {
        const rawKey = pathname.slice("/api/calendar/reminders/".length);
        return await handlers.handleDeleteCalendarReminder(authedCtx, rawKey);
      }

      // ── Advertisements (Authenticated User Routes)
      if (method === "GET" && pathname === "/api/advertisements/required-channels") {
        return await handlers.handleAdvertisementsRequiredChannels(authedCtx);
      }
      if (method === "POST" && /^\/api\/advertisements\/popups\/[^/]+\/shown$/.test(pathname)) {
        const popupId = pathname.split("/")[4];
        return await handlers.handleMarkPopupShown(authedCtx, popupId);
      }

      // ── Batch 2C / Phase 2C: Admin Advertisements Routes (17 routes, RBAC: ads.manage)
      if (pathname === "/api/admin/advertisements" || pathname.startsWith("/api/admin/advertisements/")) {
        const adminCheck = requirePermissionGate("ads.manage");
        if (adminCheck) return adminCheck;

        if (method === "GET" && pathname === "/api/admin/advertisements/channels") {
          return await adminCommerceAdsHandlers.handleAdminListAdChannels(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/advertisements/channels") {
          return await adminCommerceAdsHandlers.handleAdminCreateAdChannel(authedCtx);
        }
        if (method === "POST" && /^\/api\/admin\/advertisements\/channels\/[^/]+\/status$/.test(pathname)) {
          const channelId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminSetAdChannelStatus(authedCtx, channelId);
        }
        if (method === "PUT" && /^\/api\/admin\/advertisements\/channels\/[^/]+$/.test(pathname)) {
          const channelId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminUpdateAdChannel(authedCtx, channelId);
        }
        if (method === "DELETE" && /^\/api\/admin\/advertisements\/channels\/[^/]+$/.test(pathname)) {
          const channelId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminDeleteAdChannel(authedCtx, channelId);
        }

        if (method === "GET" && pathname === "/api/admin/advertisements/popups") {
          return await adminCommerceAdsHandlers.handleAdminListAdPopups(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/advertisements/popups") {
          return await adminCommerceAdsHandlers.handleAdminCreateAdPopup(authedCtx);
        }
        if (method === "POST" && /^\/api\/admin\/advertisements\/popups\/[^/]+\/status$/.test(pathname)) {
          const popupId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminSetAdPopupStatus(authedCtx, popupId);
        }
        if (method === "PUT" && /^\/api\/admin\/advertisements\/popups\/[^/]+$/.test(pathname)) {
          const popupId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminUpdateAdPopup(authedCtx, popupId);
        }
        if (method === "DELETE" && /^\/api\/admin\/advertisements\/popups\/[^/]+$/.test(pathname)) {
          const popupId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminDeleteAdPopup(authedCtx, popupId);
        }

        if (method === "GET" && pathname === "/api/admin/advertisements/messages") {
          return await adminCommerceAdsHandlers.handleAdminListAdMessages(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/advertisements/messages") {
          return await adminCommerceAdsHandlers.handleAdminCreateAdMessage(authedCtx);
        }
        if (method === "POST" && /^\/api\/admin\/advertisements\/messages\/[^/]+\/status$/.test(pathname)) {
          const messageId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminSetAdMessageStatus(authedCtx, messageId);
        }
        if (method === "POST" && /^\/api\/admin\/advertisements\/messages\/[^/]+\/send$/.test(pathname)) {
          const messageId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminSendAdMessage(authedCtx, messageId);
        }
        if (method === "PUT" && /^\/api\/admin\/advertisements\/messages\/[^/]+$/.test(pathname)) {
          const messageId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminUpdateAdMessage(authedCtx, messageId);
        }
        if (method === "DELETE" && /^\/api\/admin\/advertisements\/messages\/[^/]+$/.test(pathname)) {
          const messageId = pathname.split("/")[5];
          return await adminCommerceAdsHandlers.handleAdminDeleteAdMessage(authedCtx, messageId);
        }

        if (method === "POST" && pathname === "/api/admin/advertisements/upload-image") {
          return await adminCommerceAdsHandlers.handleAdminUploadAdImage(authedCtx);
        }
      }

      // ── Notifications & Settings
      if (method === "GET" && pathname === "/api/notifications/settings") {
        return await handlers.handleGetNotificationSettings(authedCtx);
      }
      if ((method === "PUT" || method === "POST") && pathname === "/api/notifications/settings") {
        return await handlers.handleUpdateNotificationSettings(authedCtx);
      }
      if (method === "GET" && pathname === "/api/notifications/platform/settings") {
        return await handlers.handleGetNotificationPlatformSettings(authedCtx);
      }
      if ((method === "PUT" || method === "POST") && pathname === "/api/notifications/platform/settings") {
        return await handlers.handleUpdateNotificationPlatformSettings(authedCtx);
      }
      if (method === "GET" && pathname === "/api/notifications/platform/list") {
        return await handlers.handleListPlatformNotifications(authedCtx);
      }
      if (method === "GET" && pathname === "/api/notifications/platform/unread-count") {
        return await handlers.handlePlatformUnreadCount(authedCtx);
      }
      if (method === "POST" && pathname === "/api/notifications/platform/read-all") {
        return await handlers.handleMarkAllPlatformNotificationsRead(authedCtx);
      }
      if (method === "POST" && /^\/api\/notifications\/platform\/[^/]+\/read$/.test(pathname)) {
        const notifId = pathname.split("/")[4];
        return await handlers.handleMarkPlatformNotificationRead(authedCtx, notifId);
      }
      if (method === "POST" && /^\/api\/notifications\/platform\/[^/]+\/archive$/.test(pathname)) {
        const notifId = pathname.split("/")[4];
        return await handlers.handleArchivePlatformNotification(authedCtx, notifId);
      }
      if (
        method === "DELETE" &&
        /^\/api\/notifications\/platform\/(?!list$|unread-count$|read-all$|settings$)[^/]+$/.test(pathname)
      ) {
        const notifId = pathname.split("/")[4];
        return await handlers.handleDeletePlatformNotification(authedCtx, notifId);
      }
      if (method === "GET" && pathname === "/api/notifications") {
        return await handlers.handleListNotifications(authedCtx);
      }
      if (method === "GET" && pathname === "/api/notifications/unread-count") {
        return await handlers.handleUnreadNotificationsCount(authedCtx);
      }
      if (method === "POST" && pathname === "/api/notifications/read-all") {
        return await handlers.handleMarkAllNotificationsRead(authedCtx);
      }
      if (method === "POST" && /^\/api\/notifications\/\d+\/read$/.test(pathname)) {
        const notifId = pathname.split("/")[3];
        return await handlers.handleMarkNotificationRead(authedCtx, notifId);
      }
      if (method === "DELETE" && pathname === "/api/notifications") {
        return await handlers.handleDeleteAllNotifications(authedCtx);
      }
      if (method === "DELETE" && /^\/api\/notifications\/\d+$/.test(pathname)) {
        const notifId = pathname.split("/").pop();
        return await handlers.handleDeleteNotification(authedCtx, notifId);
      }
      if (method === "POST" && pathname === "/api/notif-diag-report") {
        return await handlers.handleNotifDiagReport(authedCtx);
      }
      if (method === "POST" && pathname === "/api/notify") {
        return await handlers.handleNotifyUser(authedCtx);
      }

      // ── VIP Membership
      if (method === "GET" && pathname === "/api/membership/status") {
        return await handlers.handleGetMembershipStatus(authedCtx);
      }
      if (method === "GET" && pathname === "/api/membership/requirement") {
        return await handlers.handleGetMembershipRequirement(authedCtx);
      }
      if (method === "GET" && pathname === "/api/membership/rules") {
        return await handlers.handleGetMembershipRules(authedCtx);
      }
      if (method === "GET" && pathname === "/api/membership/rules/accepted") {
        return await handlers.handleCheckMembershipRulesAccepted(authedCtx);
      }
      if (method === "POST" && (pathname === "/api/membership/accept-rules" || pathname === "/api/membership/rules/accept")) {
        return await handlers.handleAcceptMembershipRules(authedCtx);
      }
      if (method === "GET" && pathname === "/api/membership/request") {
        return await handlers.handleGetMyMembershipRequests(authedCtx);
      }
      if (method === "POST" && (pathname === "/api/membership/request" || pathname === "/api/membership/UID")) {
        return await handlers.handleSubmitMembershipRequest(authedCtx);
      }
      if (method === "POST" && pathname === "/api/membership/welcome-shown") {
        return await handlers.handleMembershipWelcomeShown(authedCtx);
      }

      // ── System Maintenance (Admin RBAC: system.maintenance)
      if (method === "GET" && pathname === "/api/admin/maintenance") {
        const adminCheck = requirePermissionGate("system.maintenance");
        if (adminCheck) return adminCheck;
        return await handlers.handleAdminGetMaintenance(authedCtx);
      }
      if ((method === "PUT" || method === "POST") && (pathname === "/api/admin/maintenance" || pathname === "/api/system/maintenance")) {
        const adminCheck = requirePermissionGate("system.maintenance");
        if (adminCheck) return adminCheck;
        return await handlers.handleAdminUpdateMaintenance(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/maintenance/notif-texts") {
        const adminCheck = requirePermissionGate("system.maintenance");
        if (adminCheck) return adminCheck;
        return await handlers.handleAdminGetMaintenanceNotifTexts(authedCtx);
      }
      if ((method === "PUT" || method === "POST") && pathname === "/api/admin/maintenance/notif-texts") {
        const adminCheck = requirePermissionGate("system.maintenance");
        if (adminCheck) return adminCheck;
        return await handlers.handleAdminUpdateMaintenanceNotifTexts(authedCtx);
      }

      // ── Bilingual App Content Admin Update (Super-Admin only)
      if (method === "PUT" && /^\/api\/admin\/content\/[A-Za-z0-9_-]+$/.test(pathname)) {
        if (!authedCtx.isSuperAdmin) {
          return jsonResponse(
            { status: "error", code: "FORBIDDEN_SUPER_ADMIN_ONLY", message: "Super administrator access required" },
            403
          );
        }
        const key = pathname.split("/").pop();
        return await handlers.handleAdminUpdateContent(authedCtx, key);
      }

      // ── AI Assistant
      if (method === "GET" && (pathname === "/api/assistant/limits" || pathname === "/api/assistant/Info")) {
        return await handlers.handleAssistantLimits(authedCtx);
      }
      if (method === "POST" && (pathname === "/api/assistant/chat" || pathname === "/api/assistant/analyze" || pathname === "/api/assistant/pro")) {
        return await handlers.handleAssistantChat(authedCtx);
      }

      // ── Admin Identity Check
      if (method === "GET" && pathname === "/api/admin/is-admin") {
        return await handlers.handleAdminIsAdmin(authedCtx);
      }

      // ── Sub-batch 2A: Core Admin Routes (19 routes)
      if (method === "GET" && pathname === "/api/admin/dashboard") {
        const adminCheck = requirePermissionGate(null);
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminDashboard(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/admins") {
        const adminCheck = requirePermissionGate("admins.view");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListAdmins(authedCtx);
      }
      if (method === "POST" && pathname === "/api/admin/admins") {
        const adminCheck = requirePermissionGate("admins.add");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminAddAdmin(authedCtx);
      }
      if (method === "PUT" && /^\/api\/admin\/admins\/\d+$/.test(pathname)) {
        const adminCheck = requirePermissionGate("admins.edit");
        if (adminCheck) return adminCheck;
        const adminId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminUpdateAdmin(authedCtx, adminId);
      }
      if (method === "DELETE" && /^\/api\/admin\/admins\/\d+$/.test(pathname)) {
        const adminCheck = requirePermissionGate("admins.delete");
        if (adminCheck) return adminCheck;
        const adminId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminDeleteAdmin(authedCtx, adminId);
      }
      if (method === "GET" && pathname === "/api/admin/users") {
        const adminCheck = requirePermissionGate("view_users");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListUsers(authedCtx);
      }
      if (method === "GET" && /^\/api\/admin\/users\/[A-Za-z0-9_-]+\/stats$/.test(pathname)) {
        const adminCheck = requirePermissionGate("view_users");
        if (adminCheck) return adminCheck;
        const targetUserId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminUserStats(authedCtx, targetUserId);
      }
      if (method === "GET" && pathname === "/api/admin/tickets") {
        const adminCheck = requirePermissionGate("tickets.view");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListTickets(authedCtx);
      }
      if (method === "GET" && /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+\/replies$/.test(pathname)) {
        const adminCheck = requirePermissionGate("tickets.view");
        if (adminCheck) return adminCheck;
        const ticketId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminListTicketReplies(authedCtx, ticketId);
      }
      if (method === "PUT" && /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+\/status$/.test(pathname)) {
        const adminCheck = requirePermissionGate("tickets.close");
        if (adminCheck) return adminCheck;
        const ticketId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminUpdateTicketStatus(authedCtx, ticketId);
      }
      if (method === "DELETE" && /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+$/.test(pathname)) {
        const adminCheck = requirePermissionGate("tickets.close");
        if (adminCheck) return adminCheck;
        const ticketId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminDeleteTicket(authedCtx, ticketId);
      }
      if (method === "GET" && pathname === "/api/admin/transactions") {
        const adminCheck = requirePermissionGate("view_transactions");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListTransactions(authedCtx);
      }
      if (method === "POST" && pathname === "/api/admin/wallet/adjust") {
        const adminCheck = requirePermissionGate("wallet.manage");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminWalletAdjust(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/referrals") {
        const adminCheck = requirePermissionGate("view_referrals");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListReferrals(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/system-health") {
        const adminCheck = requirePermissionGate("system.settings");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminSystemHealth(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/broadcasts") {
        const adminCheck = requirePermissionGate("broadcast");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListBroadcasts(authedCtx);
      }
      if (method === "POST" && pathname === "/api/admin/broadcasts") {
        const adminCheck = requirePermissionGate("broadcast");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminCreateBroadcast(authedCtx);
      }
      if (method === "GET" && pathname === "/api/admin/rewards") {
        const adminCheck = requirePermissionGate("manage_rewards");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminListRewards(authedCtx);
      }
      if (method === "PUT" && /^\/api\/admin\/rewards\/[A-Za-z0-9_-]+\/status$/.test(pathname)) {
        const adminCheck = requirePermissionGate("manage_rewards");
        if (adminCheck) return adminCheck;
        const rewardId = pathname.split("/")[4];
        return await adminCoreHandlers.handleAdminUpdateRewardStatus(authedCtx, rewardId);
      }
      if (method === "GET" && pathname === "/api/admin/logs") {
        const adminCheck = requirePermissionGate("system.logs");
        if (adminCheck) return adminCheck;
        return await adminCoreHandlers.handleAdminLogs(authedCtx);
      }

      // ── Sub-batch 2B: Admin Membership Routes (22 routes + REST/Worker aliases)
      if (pathname === "/api/admin/membership" || pathname.startsWith("/api/admin/membership/")) {
        const adminCheck = requirePermissionGate("membership.manage");
        if (adminCheck) return adminCheck;

        if (method === "GET" && pathname === "/api/admin/membership/stats") {
          return await adminMembershipHandlers.handleAdminMembershipStats(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/membership/requests/export") {
          return await adminMembershipHandlers.handleExportRequests(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/membership/requests/bulk-approve") {
          return await adminMembershipHandlers.handleBulkApproveRequests(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/membership/requests/bulk-reject") {
          return await adminMembershipHandlers.handleBulkRejectRequests(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/membership/requests") {
          return await adminMembershipHandlers.handleListRequests(authedCtx);
        }
        if (method === "GET" && (/^\/api\/admin\/membership\/requests\/[A-Za-z0-9_-]+$/.test(pathname) || /^\/api\/admin\/membership\/request\/[A-Za-z0-9_-]+$/.test(pathname))) {
          const reqId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleGetRequestDetail(authedCtx, reqId);
        }
        if (method === "POST" && pathname === "/api/admin/membership/approve") {
          return await adminMembershipHandlers.handleApproveRequest(authedCtx, null);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/requests\/[A-Za-z0-9_-]+\/approve$/.test(pathname)) {
          const reqId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleApproveRequest(authedCtx, reqId);
        }
        if (method === "POST" && pathname === "/api/admin/membership/reject") {
          return await adminMembershipHandlers.handleRejectRequest(authedCtx, null);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/requests\/[A-Za-z0-9_-]+\/reject$/.test(pathname)) {
          const reqId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleRejectRequest(authedCtx, reqId);
        }
        if (method === "POST" && pathname === "/api/admin/membership/suspend") {
          return await adminMembershipHandlers.handleSuspendFromRequest(authedCtx, null);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/requests\/[A-Za-z0-9_-]+\/suspend$/.test(pathname)) {
          const reqId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleSuspendFromRequest(authedCtx, reqId);
        }
        if (method === "POST" && pathname === "/api/admin/membership/reactivate") {
          return await adminMembershipHandlers.handleReactivateFromRequest(authedCtx, null);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/requests\/[A-Za-z0-9_-]+\/reactivate$/.test(pathname)) {
          const reqId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleReactivateFromRequest(authedCtx, reqId);
        }
        if (method === "GET" && pathname === "/api/admin/membership/users/export") {
          return await adminMembershipHandlers.handleExportUsers(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/membership/users") {
          return await adminMembershipHandlers.handleListUsers(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/membership/users/suspend") {
          return await adminMembershipHandlers.handleSuspendUser(authedCtx, null);
        }
        if (method === "POST" && pathname === "/api/admin/membership/users/reactivate") {
          return await adminMembershipHandlers.handleReactivateUser(authedCtx, null);
        }
        if (method === "POST" && pathname === "/api/admin/membership/users/expire") {
          return await adminMembershipHandlers.handleExpireUser(authedCtx, null);
        }
        if (method === "POST" && pathname === "/api/admin/membership/users/set-level") {
          return await adminMembershipHandlers.handleSetUserLevel(authedCtx, null);
        }
        if (method === "GET" && /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+$/.test(pathname)) {
          const telegramId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleGetUserDetail(authedCtx, telegramId);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+\/suspend$/.test(pathname)) {
          const telegramId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleSuspendUser(authedCtx, telegramId);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+\/reactivate$/.test(pathname)) {
          const telegramId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleReactivateUser(authedCtx, telegramId);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+\/expire$/.test(pathname)) {
          const telegramId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleExpireUser(authedCtx, telegramId);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+\/set-level$/.test(pathname)) {
          const telegramId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleSetUserLevel(authedCtx, telegramId);
        }
        if (method === "GET" && pathname === "/api/admin/membership/requirements") {
          return await adminMembershipHandlers.handleListRequirements(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/membership/requirements") {
          return await adminMembershipHandlers.handleCreateRequirement(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/membership/requirements/activate") {
          return await adminMembershipHandlers.handleActivateRequirement(authedCtx, null);
        }
        if (method === "POST" && /^\/api\/admin\/membership\/requirements\/[A-Za-z0-9_-]+\/activate$/.test(pathname)) {
          const reqId = pathname.split("/")[5];
          return await adminMembershipHandlers.handleActivateRequirement(authedCtx, reqId);
        }
        if (method === "GET" && pathname === "/api/admin/membership/logs/export") {
          return await adminMembershipHandlers.handleExportLogs(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/membership/logs") {
          return await adminMembershipHandlers.handleListLogs(authedCtx);
        }
      }

      // ── Batch 2D-1: Admin Alert Economy Routes (3 routes, RBAC: market.alerts)
      if (method === "GET" && pathname === "/api/admin/alert-economy/configs") {
        const adminCheck = requirePermissionGate("market.alerts");
        if (adminCheck) return adminCheck;
        return await adminAlertEconomyHandlers.handleAdminListAlertConfigs(authedCtx);
      }
      if (method === "PUT" && /^\/api\/admin\/alert-economy\/configs\/[^/]+$/.test(pathname)) {
        const adminCheck = requirePermissionGate("market.alerts");
        if (adminCheck) return adminCheck;
        const alertType = pathname.slice("/api/admin/alert-economy/configs/".length);
        return await adminAlertEconomyHandlers.handleAdminUpdateAlertConfig(authedCtx, alertType);
      }
      if (method === "GET" && pathname === "/api/admin/alert-economy/dashboard") {
        const adminCheck = requirePermissionGate("market.alerts");
        if (adminCheck) return adminCheck;
        return await adminAlertEconomyHandlers.handleAdminAlertEconomyDashboard(authedCtx);
      }

      // ── Batch 2D-2: Admin Reward Center Routes (14 patterns / 26 actions, RBAC: manage_rewards)
      if (pathname.startsWith("/api/admin/reward-center/")) {
        const adminCheck = requirePermissionGate("manage_rewards");
        if (adminCheck) return adminCheck;

        if (method === "GET" && pathname === "/api/admin/reward-center/overview") {
          return await adminRewardCenterHandlers.handleOverview(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/analytics") {
          return await adminRewardCenterHandlers.handleAnalytics(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/wheel/config") {
          return await adminRewardCenterHandlers.handleGetWheelConfig(authedCtx);
        }
        if ((method === "PUT" || method === "POST") && pathname === "/api/admin/reward-center/wheel/config") {
          return await adminRewardCenterHandlers.handleUpdateWheelConfig(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/wheel/rewards") {
          return await adminRewardCenterHandlers.handleListWheelRewards(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/reward-center/wheel/rewards") {
          return await adminRewardCenterHandlers.handleCreateWheelReward(authedCtx);
        }
        if (/^\/api\/admin\/reward-center\/wheel\/rewards\/[A-Za-z0-9_-]+$/.test(pathname)) {
          const rewardId = pathname.split("/")[6];
          if (method === "PUT" || method === "PATCH") {
            return await adminRewardCenterHandlers.handleUpdateWheelReward(authedCtx, rewardId);
          }
          if (method === "DELETE") {
            return await adminRewardCenterHandlers.handleDeleteWheelReward(authedCtx, rewardId);
          }
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/library") {
          return await adminRewardCenterHandlers.handleListLibrary(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/reward-center/library") {
          return await adminRewardCenterHandlers.handleCreateLibraryItem(authedCtx);
        }
        if (/^\/api\/admin\/reward-center\/library\/[A-Za-z0-9_-]+$/.test(pathname)) {
          const itemId = pathname.split("/")[5];
          if (method === "PUT" || method === "PATCH") {
            return await adminRewardCenterHandlers.handleUpdateLibraryItem(authedCtx, itemId);
          }
          if (method === "DELETE") {
            return await adminRewardCenterHandlers.handleDeleteLibraryItem(authedCtx, itemId);
          }
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/referral-tiers") {
          return await adminRewardCenterHandlers.handleListReferralTiers(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/reward-center/referral-tiers") {
          return await adminRewardCenterHandlers.handleCreateReferralTier(authedCtx);
        }
        if (/^\/api\/admin\/reward-center\/referral-tiers\/[A-Za-z0-9_-]+$/.test(pathname)) {
          const tierId = pathname.split("/")[5];
          if (method === "PUT" || method === "PATCH") {
            return await adminRewardCenterHandlers.handleUpdateReferralTier(authedCtx, tierId);
          }
          if (method === "DELETE") {
            return await adminRewardCenterHandlers.handleDeleteReferralTier(authedCtx, tierId);
          }
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/mission-rewards") {
          return await adminRewardCenterHandlers.handleListMissionRewards(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/reward-center/mission-rewards") {
          return await adminRewardCenterHandlers.handleCreateMissionReward(authedCtx);
        }
        if (/^\/api\/admin\/reward-center\/mission-rewards\/[A-Za-z0-9_-]+$/.test(pathname)) {
          const missionRecordId = pathname.split("/")[5];
          if (method === "PUT" || method === "PATCH") {
            return await adminRewardCenterHandlers.handleUpdateMissionReward(authedCtx, missionRecordId);
          }
          if (method === "DELETE") {
            return await adminRewardCenterHandlers.handleDeleteMissionReward(authedCtx, missionRecordId);
          }
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/campaigns") {
          return await adminRewardCenterHandlers.handleListCampaigns(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/reward-center/campaigns") {
          return await adminRewardCenterHandlers.handleCreateCampaign(authedCtx);
        }
        if (/^\/api\/admin\/reward-center\/campaigns\/[^/]+$/.test(pathname)) {
          const campaignId = pathname.slice("/api/admin/reward-center/campaigns/".length);
          if (method === "PUT" || method === "PATCH") {
            return await adminRewardCenterHandlers.handleUpdateCampaign(authedCtx, campaignId);
          }
          if (method === "DELETE") {
            return await adminRewardCenterHandlers.handleDeleteCampaign(authedCtx, campaignId);
          }
        }
        if (method === "GET" && pathname === "/api/admin/reward-center/emergency") {
          return await adminRewardCenterHandlers.handleGetEmergencyControls(authedCtx);
        }
        if ((method === "PUT" || method === "POST") && pathname === "/api/admin/reward-center/emergency") {
          return await adminRewardCenterHandlers.handleUpdateEmergencyControls(authedCtx);
        }
      }

      // ── Batch 2D-3: Admin Notification Platform Routes (7 patterns / 8 actions, RBAC: broadcast)
      if (pathname.startsWith("/api/admin/notifications/")) {
        const adminCheck = requirePermissionGate("broadcast");
        if (adminCheck) return adminCheck;

        if (method === "GET" && pathname === "/api/admin/notifications/analytics") {
          return await adminNotificationPlatformHandlers.handleAdminAnalytics(authedCtx);
        }
        if (method === "GET" && pathname === "/api/admin/notifications/templates") {
          return await adminNotificationPlatformHandlers.handleListTemplates(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/notifications/templates") {
          return await adminNotificationPlatformHandlers.handleCreateTemplate(authedCtx);
        }
        if (/^\/api\/admin\/notifications\/templates\/[A-Za-z0-9_-]+$/.test(pathname)) {
          const templateId = pathname.split("/")[5];
          if (method === "PUT" || method === "PATCH") {
            return await adminNotificationPlatformHandlers.handleUpdateTemplate(authedCtx, templateId);
          }
          if (method === "DELETE") {
            return await adminNotificationPlatformHandlers.handleDeleteTemplate(authedCtx, templateId);
          }
        }
        if (method === "GET" && pathname === "/api/admin/notifications/broadcasts") {
          return await adminNotificationPlatformHandlers.handleListBroadcasts(authedCtx);
        }
        if (method === "POST" && pathname === "/api/admin/notifications/broadcasts") {
          return await adminNotificationPlatformHandlers.handleCreateBroadcast(authedCtx);
        }
        if (method === "POST" && /^\/api\/admin\/notifications\/broadcasts\/[A-Za-z0-9_-]+\/send$/.test(pathname)) {
          const broadcastId = pathname.split("/")[5];
          return await adminNotificationPlatformHandlers.handleProcessBroadcast(authedCtx, broadcastId);
        }
      }

      return jsonResponse({ status: "error", code: "NOT_FOUND", message: `Route ${method} ${pathname} not found` }, 404);
    } catch (unhandledErr) {
      const errMsg = String(unhandledErr?.message || unhandledErr);
      const isSecurity = errMsg.includes("SECURITY_VIOLATION") || errMsg.includes("INTERNAL_TABLE_ACCESS_DENIED") || errMsg.includes("SECRETS_VAULT_FORBIDDEN");

      return jsonResponse(
        {
          status: "error",
          code: isSecurity ? "SECURITY_VIOLATION" : "INTERNAL_SERVER_ERROR",
          message: isSecurity ? "Access denied by security policy" : "An internal server error occurred",
        },
        isSecurity ? 403 : 500
      );
    }
  }

  return Object.freeze({
    privilegedGateway,
    publicDb,
    sqlBridge,
    cloudflareBridge,
    handlers,
    adminCoreHandlers,
    adminCommerceAdsHandlers,
    adminAlertEconomyHandlers,
    adminRewardCenterHandlers,
    adminNotificationPlatformHandlers,
    handleRequest,
  });
}
