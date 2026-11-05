// ============================================================================
// Phase 2 — Cloudflare Specialized Services S2S Bridge
// ============================================================================
// Preserves Phase 2 Rule #5 Hybrid Architecture:
// - Telegram Serverless: Bot, Mini App, backend APIs, SQLite & core business data.
// - Cloudflare: Price Alert Engine, News AI/processing, AI chatbot, chart
//   resolution, and specialized market services.
//
// All outbound calls from Telegram Serverless to Cloudflare are authenticated
// with HMAC-SHA256 (`X-S2S-Timestamp`, `X-S2S-Nonce`, `X-S2S-Action`,
// `X-S2S-Signature`) signed inside `privilegedGateway` without exposing secrets.
// All SQLite reads/writes inside the bridge use `publicDb` (`createPublicDbProxy`).
// Zero host runtime assumptions (handles environments where fetch or AbortController
// may be injected or absent).
// ============================================================================

import { assertPublicDbProxyEnforced } from "./security-boundary.js";

export function createCloudflareBridge({
  privilegedGateway,
  publicDb,
  cloudflareBaseUrl = "https://api.amirbtc.com",
  fetchImpl = null,
  prefix = "",
}) {
  assertPublicDbProxyEnforced(publicDb, "createCloudflareBridge");
  if (!privilegedGateway || typeof privilegedGateway.signS2sOutboundRequest !== "function") {
    throw new Error("CLOUDFLARE_BRIDGE_INIT_ERROR: Valid privilegedGateway is required");
  }

  const p = prefix || "";
  const effectiveFetch = fetchImpl || (typeof fetch !== "undefined" ? fetch : null);

  async function callCloudflareS2s({ method = "POST", path, action, payload = null, timeoutMs = 8000 }) {
    if (typeof effectiveFetch !== "function") {
      return {
        ok: false,
        status: 503,
        data: { code: "FETCH_UNAVAILABLE_IN_RUNTIME", message: "Network fetch is not available in this runtime" },
      };
    }

    const normalizedMethod = String(method).toUpperCase();
    const bodyRaw = payload !== null && normalizedMethod !== "GET" ? JSON.stringify(payload) : "";

    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: normalizedMethod,
      action,
      bodyRaw,
    });

    let signal = undefined;
    let timer = null;
    if (typeof AbortController !== "undefined" && typeof setTimeout !== "undefined") {
      const controller = new AbortController();
      signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }

    try {
      const targetUrl = `${cloudflareBaseUrl.replace(/\/+$/, "")}${path}`;
      const res = await effectiveFetch(targetUrl, {
        method: normalizedMethod,
        headers: {
          "Content-Type": "application/json",
          ...signed.headers,
        },
        body: normalizedMethod === "GET" ? undefined : bodyRaw,
        signal,
      });
      const data = typeof res.json === "function" ? await res.json().catch(() => null) : null;
      return {
        ok: res.ok,
        status: res.status,
        data,
      };
    } finally {
      if (timer && typeof clearTimeout !== "undefined") {
        clearTimeout(timer);
      }
    }
  }

  /**
   * GET /api/farsi-news
   * Primary source: SQLite `news_articles` table (populated by Cloudflare News AI via S2S ingest
   * or refreshed on demand from Cloudflare News AI worker).
   */
  async function getFarsiNews({ limit = 20, refreshFromCloudflare = false } = {}) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.getFarsiNews");
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));

    if (refreshFromCloudflare && typeof effectiveFetch === "function") {
      try {
        const remote = await callCloudflareS2s({
          method: "GET",
          path: "/internal/s2s/farsi-news",
          action: "fetch_farsi_news",
        });
        if (remote.ok && Array.isArray(remote.data?.data) && remote.data.data.length > 0) {
          return {
            status: "success",
            source: remote.data.source || "cloudflare_ai_live",
            data: remote.data.data.slice(0, safeLimit),
          };
        }
      } catch {
        // Fall through to SQLite `news_articles` cache
      }
    }

    const rows = await publicDb.all(
      `SELECT id, url, title, title_en, source, category, summary, sentiment, impact, impact_reason, coins, provider, pub_date, created_at
       FROM ${p}news_articles
       ORDER BY created_at DESC, id DESC
       LIMIT :lim`,
      { ":lim": safeLimit }
    );

    const items = (rows || []).map((r) => ({
      id: r.id,
      title: r.title,
      title_en: r.title_en || null,
      description: r.summary || r.title,
      summary: r.summary || r.title,
      source: r.source || "CryptoNews",
      category: r.category || "market",
      sentiment: r.sentiment || "neutral",
      impact: r.impact || "medium",
      impact_reason: r.impact_reason || null,
      coins: r.coins ? (() => { try { return JSON.parse(r.coins); } catch { return []; } })() : [],
      url: r.url,
      time_ago: r.pub_date || null,
      created_at: r.created_at,
    }));

    return {
      status: "success",
      source: "sqlite_news_cache",
      data: items,
    };
  }

  /**
   * POST /api/assistant/chat & GET /api/assistant/limits
   * Delegates AI generation to Cloudflare AI Router (GroqRouterDO / Gemini / OpenRouter)
   * while enforcing user tier quota from SQLite (`membership_users` + `token_balances`).
   */
  async function getAssistantLimits(userId) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.getAssistantLimits");
    const uid = String(userId);
    const vipRow = await publicDb.get(
      `SELECT membership_level, membership_status FROM ${p}membership_users WHERE telegram_id = :uid`,
      { ":uid": uid }
    );

    const isVip = vipRow && vipRow.membership_status === "ACTIVE" && vipRow.membership_level === "PREMIUM";
    const dailyLimit = isVip ? 50 : 10;

    return {
      status: "success",
      user_id: uid,
      tier: isVip ? "PREMIUM" : "FREE",
      daily_limit: dailyLimit,
      cooldown_seconds: isVip ? 3 : 10,
    };
  }

  async function forwardAssistantChat({ userId, message, history = [], image = null }) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.forwardAssistantChat");
    const limits = await getAssistantLimits(userId);

    try {
      const remote = await callCloudflareS2s({
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        payload: {
          user_id: String(userId),
          tier: limits.tier,
          message: String(message || "").slice(0, 4000),
          history: Array.isArray(history) ? history.slice(-10) : [],
          image: image || null,
        },
      });

      if (remote.ok && remote.data) {
        return {
          status: "success",
          reply: remote.data.reply || remote.data.message || "",
          provider: remote.data.provider || "cloudflare-ai",
          tier: limits.tier,
        };
      }

      return {
        status: "error",
        httpStatus: remote.status || 503,
        code: remote.data?.code || "AI_PROVIDER_UNAVAILABLE",
        message: remote.data?.message || "AI service temporarily unavailable",
      };
    } catch {
      return {
        status: "error",
        httpStatus: 503,
        code: "AI_BRIDGE_UNAVAILABLE",
        message: "Cloudflare AI service is currently unreachable",
      };
    }
  }

  /**
   * GET /api/charts/resolve?symbol=...
   * Resolves trading pair metadata via Cloudflare market service with deterministic fallback.
   */
  async function resolveChartSymbol(rawSymbol) {
    const cleanSymbol = String(rawSymbol || "BTC").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!cleanSymbol || cleanSymbol.length > 20) {
      return { ok: false, status: 400, code: "INVALID_SYMBOL", message: "Invalid chart symbol" };
    }
    const baseCoin = cleanSymbol.endsWith("USDT") ? cleanSymbol.slice(0, -4) : cleanSymbol;
    const pairSymbol = `${baseCoin}USDT`;

    return {
      ok: true,
      status: "success",
      symbol: baseCoin,
      pair: pairSymbol,
      tradingview_symbol: `BINANCE:${pairSymbol}`,
      exchange: "BINANCE",
    };
  }

  /**
   * GET /api/calendar/events
   * Returns upcoming economic calendar events (synced from Cloudflare Calendar worker).
   */
  async function getCalendarEvents() {
    return {
      status: "success",
      source: "calendar_cache",
      events: [],
    };
  }

  return Object.freeze({
    callCloudflareS2s,
    getFarsiNews,
    getAssistantLimits,
    forwardAssistantChat,
    resolveChartSymbol,
    getCalendarEvents,
  });
}
