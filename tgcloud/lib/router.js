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
} from "./security-boundary.js";
import { createSqliteQueryBridge } from "./sql-adapter.js";
import { createCloudflareBridge } from "./cloudflare-bridge.js";
import { createCoreEndpointHandlers } from "./core-endpoints.js";

const CORS_HEADERS = Object.freeze({
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data, X-Telegram-Bot-Api-Secret-Token, X-S2S-Timestamp, X-S2S-Nonce, X-S2S-Action, X-S2S-Signature",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
});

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
    return typeof this.body === "string" ? this.body : JSON.stringify(this.body);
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
  cloudflareBaseUrl = "https://api.amirbtc.com",
  fetchImpl = null,
  maxWatchlist = 50,
  requiredChannel = "@amir_BTC_2024",
  webAppUrl = "https://app8755978320.tgcloud.ai/",
}) {
  if (!rawDb || typeof rawDb !== "object") {
    throw new Error("SERVERLESS_APP_INIT_ERROR: rawDb is required to initialize Telegram Serverless App");
  }

  const p = prefix || "";
  const configuredAdminSet = new Set((adminTelegramIds || []).map((id) => String(id).trim()));

  // Seal rawDb inside the privileged gateway; extract ONLY the restricted public proxy
  const privilegedGateway = createPrivilegedGateway(rawDb, { prefix: p });
  const publicDb = privilegedGateway.getPublicDb();
  assertPublicDbProxyEnforced(publicDb, "createTelegramServerlessApp.init");

  const sqlBridge = createSqliteQueryBridge(publicDb);
  const cloudflareBridge = createCloudflareBridge({
    privilegedGateway,
    publicDb,
    cloudflareBaseUrl,
    fetchImpl: fetchImpl || (typeof fetch !== "undefined" ? fetch : null),
    prefix: p,
  });

  const handlers = createCoreEndpointHandlers({
    privilegedGateway,
    cloudflareBridge,
    prefix: p,
    maxWatchlist,
    requiredChannel,
    webAppUrl,
  });

  async function checkIsAdmin(userId) {
    const uid = String(userId);
    if (configuredAdminSet.has(uid)) return true;
    const row = await publicDb.get(
      `SELECT id, role, active FROM ${p}admins WHERE telegram_id = :uid AND active = 1`,
      { ":uid": uid }
    );
    return Boolean(row);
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

    const baseCtx = {
      method,
      pathname,
      query,
      headers,
      bodyRaw,
      body: parsedBody,
      db: publicDb,
      sqlBridge,
      json: (payload, status = 200, extraHeaders = {}) => jsonResponse(payload, status, extraHeaders), csv: (csvText, filename) => { const headers = { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${filename}"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }; if (typeof Response !== "undefined") { try { return new Response(csvText, { status: 200, headers }); } catch {} } return new UniversalResponse(csvText, { status: 200, headers }); },
      user: null,
      isAdmin: false,
    };

    try {
      // ── ZONE 1: PUBLIC ROUTES (No Telegram Auth required, PublicDbProxy Enforced) ──
      if (method === "GET" && pathname === "/") {
        return await handlers.handleRoot(baseCtx);
      }
      if (method === "GET" && pathname === "/api/health") {
        return await handlers.handleHealth(baseCtx);
      }
      if (method === "POST" && pathname === "/telegram") {
        return await handlers.handleTelegramWebhook(baseCtx);
      }
      if (method === "GET" && pathname === "/api/farsi-news") {
        return await handlers.handleFarsiNews(baseCtx);
      }
      if (method === "GET" && pathname === "/api/analyses") {
        return await handlers.handleListAnalyses(baseCtx);
      }
      if (method === "GET" && pathname === "/api/charts/resolve") {
        return await handlers.handleChartsResolve(baseCtx);
      }
      if (method === "GET" && pathname === "/api/calendar/events") {
        return await handlers.handleCalendarEvents(baseCtx);
      }

      // ── ZONE 2: INBOUND S2S ROUTES (HMAC + Method + Nonce Replay Protected) ────────
      if (pathname.startsWith("/api/internal/s2s/")) {
        const s2sTimestamp = headers["x-s2s-timestamp"];
        const s2sNonce = headers["x-s2s-nonce"];
        const s2sAction = headers["x-s2s-action"];
        const s2sSignature = headers["x-s2s-signature"];

        try {
          await privilegedGateway.verifyS2sInboundRequest({
            timestamp: Number(s2sTimestamp),
            nonce: s2sNonce,
            method,
            action: s2sAction,
            bodyRaw,
            signatureHex: s2sSignature,
          });
        } catch (s2sErr) {
          const msg = String(s2sErr?.message || "");
          const isReplay = msg.includes("S2S_NONCE_REPLAY_DETECTED");
          return jsonResponse(
            {
              status: "error",
              code: isReplay ? "S2S_NONCE_REPLAY" : "S2S_UNAUTHORIZED",
              message: isReplay ? "Duplicate S2S nonce rejected" : "Invalid S2S authentication",
            },
            isReplay ? 409 : 401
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
      const initDataHeader = headers["x-telegram-init-data"] || "";
      const authResult = await privilegedGateway.verifyTelegramInitData(initDataHeader);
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

      const isAdmin = await checkIsAdmin(authResult.user.id);
      const authedCtx = Object.freeze({
        ...baseCtx,
        user: authResult.user, startParam: authResult.startParam || null, queryId: authResult.queryId || null,
        isAdmin,
      });

      // Admin-only gate helper
      const requireAdminGate = () => {
        if (!authedCtx.isAdmin) {
          return jsonResponse({ status: "error", code: "FORBIDDEN_ADMIN_ONLY", message: "Administrator access required" }, 403);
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
      if (method === "PUT" && pathname === "/api/users/me/settings") {
        return await handlers.handleUpdateUserSettings(authedCtx);
      }
      if (method === "DELETE" && pathname === "/api/users/me") {
        return await handlers.handleDeleteAccount(authedCtx);
      }
      if ((method === "GET" || method === "POST") && (pathname === "/api/check-join" || pathname === "/api/users/check-join")) {
        return await handlers.handleCheckJoin(authedCtx);
      }

      // ── Watchlist
      if (method === "GET" && pathname === "/api/watchlist") {
        return await handlers.handleGetWatchlist(authedCtx);
      }
      if (method === "PUT" && pathname === "/api/watchlist") {
        return await handlers.handleReplaceWatchlist(authedCtx);
      }

      // ── Wallet & Token Ledger
      if (method === "GET" && (pathname === "/api/wallet" || pathname === "/api/wallet/balance" || pathname === "/api/wallet/summary")) {
        return await handlers.handleGetWalletSummary(authedCtx);
      }
      if (method === "GET" && pathname === "/api/wallet/history") {
        return await handlers.handleGetWalletHistory(authedCtx);
      }
      if (method === "POST" && pathname === "/api/wallet/claim") {
        return await handlers.handleClaimDailyCheckin(authedCtx);
      }
      if (method === "POST" && pathname === "/api/wallet/mission/complete") {
        return await handlers.handleCompleteMission(authedCtx);
      }

      // ── Referral System
      if (method === "GET" && pathname === "/api/referrals/stats") {
        return await handlers.handleReferralStats(authedCtx);
      }
      if (method === "GET" && pathname === "/api/referrals/tokens") {
        return await handlers.handleReferralTokens(authedCtx);
      }

      // ── Price Alerts
      if (method === "GET" && pathname === "/api/alerts") {
        return await handlers.handleListAlerts(authedCtx);
      }
      if (method === "POST" && pathname === "/api/alerts") {
        return await handlers.handleCreateAlert(authedCtx);
      }
      if (method === "DELETE" && /^\/api\/alerts\/[A-Za-z0-9_\-]+$/.test(pathname)) {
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
      if (method === "POST" && /^\/api\/tickets\/[A-Za-z0-9_\-]+\/reply$/.test(pathname)) {
        const adminCheck = requireAdminGate();
        if (adminCheck) return adminCheck;
        const ticketId = pathname.split("/")[3];
        return await handlers.handleAdminReplyTicket(authedCtx, ticketId);
      }
      if (method === "DELETE" && /^\/api\/tickets\/[A-Za-z0-9_\-]+$/.test(pathname)) {
        const ticketId = pathname.split("/").pop();
        return await handlers.handleDeleteTicket(authedCtx, ticketId);
      }

      // ── Market Analyses
      if (method === "POST" && pathname === "/api/analyses") {
        const adminCheck = requireAdminGate();
        if (adminCheck) return adminCheck;
        return await handlers.handleCreateAnalysis(authedCtx);
      }

      // ── Promo Campaigns
      if (method === "GET" && pathname === "/api/campaigns") {
        return await handlers.handleListActiveCampaigns(authedCtx);
      }
      if (method === "POST" && /^\/api\/campaigns\/[A-Za-z0-9_-]+\/register$/.test(pathname)) {
        const campaignId = pathname.split("/")[3];
        return await handlers.handleRegisterCampaign(authedCtx, campaignId);
      }
      if (method === "POST" && pathname === "/api/admin/campaigns") {
        const adminCheck = requireAdminGate();
        if (adminCheck) return adminCheck;
        return await handlers.handleAdminCreateCampaign(authedCtx);
      }
      if (method === "GET" && /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]+\/registrations\/export$/.test(pathname)) {
        const adminCheck = requireAdminGate();
        if (adminCheck) return adminCheck;
        const campaignId = pathname.split("/")[4];
        return await handlers.handleAdminExportCampaignRegistrationsCsv(authedCtx, campaignId);
      }

      // ── Cosmetics Store
      if (method === "GET" && pathname === "/api/cosmetics") {
        return await handlers.handleListCosmetics(authedCtx);
      }
      if (method === "POST" && pathname === "/api/cosmetics/purchase") {
        return await handlers.handlePurchaseCosmetic(authedCtx);
      }

      // ── Notifications
      if (method === "GET" && pathname === "/api/notifications") {
        return await handlers.handleListNotifications(authedCtx);
      }
      if (method === "POST" && /^\/api\/notifications\/\d+\/read$/.test(pathname)) {
        const notifId = pathname.split("/")[3];
        return await handlers.handleMarkNotificationRead(authedCtx, notifId);
      }
      if (method === "DELETE" && /^\/api\/notifications\/\d+$/.test(pathname)) {
        const notifId = pathname.split("/").pop();
        return await handlers.handleDeleteNotification(authedCtx, notifId);
      }

      // ── VIP Membership
      if (method === "GET" && pathname === "/api/membership/status") {
        return await handlers.handleGetMembershipStatus(authedCtx);
      }
      if (method === "POST" && pathname === "/api/membership/accept-rules") {
        return await handlers.handleAcceptMembershipRules(authedCtx);
      }

      // ── AI Assistant
      if (method === "GET" && pathname === "/api/assistant/limits") {
        return await handlers.handleAssistantLimits(authedCtx);
      }
      if (method === "POST" && pathname === "/api/assistant/chat") {
        return await handlers.handleAssistantChat(authedCtx);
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
    handleRequest,
  });
}
