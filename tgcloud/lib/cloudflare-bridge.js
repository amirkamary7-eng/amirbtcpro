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
import { normalizeS2sPath } from "./secrets-vault.js";
import { validateCloudflareBaseUrl as validateStagingCloudflareBaseUrl } from "./staging-config.js";
import { computeSha256Hex } from "./cascades.js";
import {
  CACHE_KEYS,
  createMarketDataEngine,
  sanitizeNewsTitle,
  isValidNewsImageUrl,
  formatRelativeTimeFa,
} from "./market-data-engine.js";

export function validateCloudflareBaseUrl(rawUrl) {
  return validateStagingCloudflareBaseUrl(rawUrl);
}

export function createCloudflareBridge({
  privilegedGateway,
  publicDb,
  cloudflareBaseUrl = null,
  fetchImpl = null,
  prefix = "",
  nowMs = null,
  nowFn = null,
}) {
  assertPublicDbProxyEnforced(publicDb, "createCloudflareBridge");
  if (!privilegedGateway || typeof privilegedGateway.signS2sOutboundRequest !== "function") {
    throw new Error("CLOUDFLARE_BRIDGE_INIT_ERROR: Valid privilegedGateway is required");
  }

  const p = prefix || "";
  function resolveDefaultNowMs() {
    if (typeof nowFn === "function") {
      const val = Number(nowFn());
      if (Number.isFinite(val) && val > 0) return Math.floor(val);
    }
    if (typeof nowMs === "function") {
      const val = Number(nowMs());
      if (Number.isFinite(val) && val > 0) return Math.floor(val);
    }
    if (typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs > 0) {
      return Math.floor(nowMs);
    }
    return Date.now();
  }

  const validatedBaseUrl = validateCloudflareBaseUrl(cloudflareBaseUrl);
  const effectiveFetch = fetchImpl !== null ? fetchImpl : typeof fetch !== "undefined" ? fetch : null;
  const marketEngine = createMarketDataEngine({
    publicDb,
    fetchImpl: effectiveFetch,
    prefix: p,
    nowFn: resolveDefaultNowMs,
  });
  const newsPullInflight = new Map();

  async function callCloudflareS2s({ method = "POST", path, action, payload = null, timeoutMs = 8000 }) {
    if (!validatedBaseUrl) {
      return {
        ok: false,
        status: 503,
        data: { code: "CLOUDFLARE_S2S_DISABLED", message: "Cloudflare S2S base URL is not configured" },
      };
    }
    if (typeof effectiveFetch !== "function") {
      return {
        ok: false,
        status: 503,
        data: { code: "FETCH_UNAVAILABLE_IN_RUNTIME", message: "Network fetch is not available in this runtime" },
      };
    }

    const rawPathInput = typeof path === "string" ? path : "";
    if (!rawPathInput || !rawPathInput.startsWith("/") || rawPathInput.startsWith("//") || /[\x00-\x1f\x7f\s\\#]/.test(rawPathInput)) {
      throw new Error("CLOUDFLARE_S2S_INVALID_PATH: Valid relative S2S path starting with '/' is required");
    }
    const qIdx = rawPathInput.indexOf("?");
    const rawPathname = qIdx >= 0 ? rawPathInput.slice(0, qIdx) : rawPathInput;
    const querySuffix = qIdx >= 0 ? rawPathInput.slice(qIdx) : "";
    const signedPath = normalizeS2sPath(rawPathname);
    if (!signedPath) {
      throw new Error("CLOUDFLARE_S2S_INVALID_PATH: S2S pathname failed canonical normalization");
    }

    const normalizedMethod = String(method).toUpperCase();
    const bodyRaw = payload !== null && normalizedMethod !== "GET" ? JSON.stringify(payload) : "";

    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: normalizedMethod,
      path: signedPath,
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
      const targetUrl = `${validatedBaseUrl}${signedPath}${querySuffix}`;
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
  const NEWS_VALID_CATEGORIES = new Set(["crypto", "forex", "economy"]);
  const NEWS_VALID_SENTIMENTS = new Set(["bullish", "bearish", "breaking", "macro", "neutral"]);
  const NEWS_VALID_IMPACTS = new Set(["high", "medium", "low"]);
  const NEWS_PULL_TTL_MS = 5 * 60 * 1000;
  const NEWS_PULL_COOLDOWN_MS = 30 * 1000;

  function normalizeNewsCategory(rawCategory) {
    const clean = String(rawCategory || "").trim().toLowerCase();
    if (NEWS_VALID_CATEGORIES.has(clean)) return clean;
    return "crypto";
  }

  function normalizeNewsSentiment(rawSentiment) {
    const clean = String(rawSentiment || "").trim().toLowerCase();
    if (NEWS_VALID_SENTIMENTS.has(clean)) return clean;
    return "neutral";
  }

  function normalizeNewsImpact(rawImpact, fallback = "low") {
    const clean = String(rawImpact || "").trim().toLowerCase();
    if (NEWS_VALID_IMPACTS.has(clean)) return clean;
    return fallback;
  }

  function parseNewsCoins(rawCoins) {
    if (Array.isArray(rawCoins)) {
      return rawCoins
        .map((c) => String(c || "").trim().toUpperCase())
        .filter(Boolean)
        .slice(0, 12);
    }
    if (typeof rawCoins === "string" && rawCoins.trim()) {
      const trimmed = rawCoins.trim();
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            return parsed
              .map((c) => String(c || "").trim().toUpperCase())
              .filter(Boolean)
              .slice(0, 12);
          }
        } catch {
          // Fall through to comma-separated parsing
        }
      }
      return trimmed
        .split(",")
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean)
        .slice(0, 12);
    }
    return [];
  }

  function normalizeNewsImportanceTags(rawTags) {
    if (Array.isArray(rawTags)) {
      return rawTags
        .map((t) => String(t || "").trim())
        .filter(Boolean)
        .slice(0, 12);
    }
    if (typeof rawTags === "string" && rawTags.trim()) {
      try {
        const parsed = JSON.parse(rawTags);
        if (Array.isArray(parsed)) {
          return parsed.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 12);
        }
      } catch {
        return rawTags.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 12);
      }
    }
    return [];
  }

  async function resolveDeterministicNewsId(art) {
    const rawId = art?.id !== undefined && art?.id !== null ? String(art.id).trim() : "";
    if (rawId && /^[A-Za-z0-9_.-]{1,120}$/.test(rawId)) {
      return rawId;
    }
    const seed = String(art?.url || art?.title || "").trim();
    const digest = await computeSha256Hex(seed);
    return `news_${digest.slice(0, 20)}`;
  }

  function buildNewsMetaKey(articleId) {
    return `${CACHE_KEYS.NEWS_META_PREFIX}${String(articleId)}`;
  }

  async function readNewsMetaById(articleId) {
    if (!articleId) return { meta: null, error: false };
    try {
      const row = await publicDb.get(
        `SELECT sections FROM ${p}app_content WHERE id = :id LIMIT 1`,
        { ":id": buildNewsMetaKey(articleId) }
      );
      if (!row || typeof row.sections !== "string" || !row.sections) {
        return { meta: null, error: false };
      }
      const parsed = JSON.parse(row.sections);
      if (!parsed || typeof parsed !== "object") {
        return { meta: null, error: false };
      }
      return { meta: parsed, error: false };
    } catch {
      return { meta: null, error: true };
    }
  }

  async function readAllNewsMetaMap() {
    const map = new Map();
    try {
      const rows = await publicDb.all(
        `SELECT id, sections FROM ${p}app_content WHERE id LIKE :pref`,
        { ":pref": `${CACHE_KEYS.NEWS_META_PREFIX}%` }
      );
      for (const r of rows || []) {
        if (!r || typeof r.id !== "string" || typeof r.sections !== "string") continue;
        const artId = r.id.slice(CACHE_KEYS.NEWS_META_PREFIX.length);
        try {
          const parsed = JSON.parse(r.sections);
          if (parsed && typeof parsed === "object") {
            map.set(artId, parsed);
          }
        } catch {
          // Skip malformed metadata row without fabricating data
        }
      }
      return { map, error: false };
    } catch {
      return { map, error: true };
    }
  }

  async function writeNewsMetaById(articleId, metaPayload, nowMs) {
    const key = buildNewsMetaKey(articleId);
    const updatedAtSec = Math.floor(nowMs / 1000);
    await publicDb.run(
      `INSERT INTO ${p}app_content (id, title, sections, title_en, sections_en, version, updated_at, updated_by)
       VALUES (:id, :title, :sections, :title, '[]', '1.0.0', :ts, 'news_meta')
       ON CONFLICT(id) DO UPDATE SET
         sections = excluded.sections,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      {
        ":id": key,
        ":title": key,
        ":sections": JSON.stringify(metaPayload),
        ":ts": updatedAtSec,
      }
    );
  }

  async function upsertNewsArticles(rawArticles, options = {}) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.upsertNewsArticles");
    const nowMs = resolveNowMs(options);
    const nowSec = Math.floor(nowMs / 1000);
    const list = Array.isArray(rawArticles) ? rawArticles : [];
    let upserted = 0;
    let metaErrors = 0;
    const articleIds = [];

    for (const art of list) {
      if (!art || typeof art !== "object") continue;
      const url = String(art.url || "").trim();
      const cleanedTitle = sanitizeNewsTitle(art.title || "");
      if (!url || !cleanedTitle) continue;

      const deterministicId = await resolveDeterministicNewsId({ id: art.id, url, title: cleanedTitle });
      const titleEn = art.title_en ? String(art.title_en).trim() : null;
      const source = String(art.source || art.source_name || "CryptoNews").trim() || "CryptoNews";
      const sourceName = String(art.source_name || art.source || source).trim() || source;
      const category = normalizeNewsCategory(art.category);
      const summary = String(art.ai_summary || art.summary || art.description || cleanedTitle).trim();
      const sentiment = normalizeNewsSentiment(art.sentiment);
      const impact = normalizeNewsImpact(art.impact, "medium");
      const impactReason = art.impact_reason ? String(art.impact_reason).trim() : null;
      const coinsArr = parseNewsCoins(art.coins);
      const provider = String(art.ai_provider || art.provider || "").trim() || null;
      const pubSec = parseTimestampSec(art.pub_date ?? art.published_at) ?? nowSec;

      await publicDb.run(
        `INSERT INTO ${p}news_articles
         (id, url, title, title_en, source, category, summary, sentiment, impact, impact_reason, coins, provider, pub_date, analyzed_at, created_at)
         VALUES (:id, :url, :title, :ten, :src, :cat, :sum, :sent, :imp, :impr, :coins, :prov, :pub, :nowSec, :nowSec)
         ON CONFLICT(url) DO UPDATE SET
           title = excluded.title,
           title_en = COALESCE(excluded.title_en, title_en),
           source = COALESCE(excluded.source, source),
           category = excluded.category,
           summary = COALESCE(excluded.summary, summary),
           sentiment = excluded.sentiment,
           impact = excluded.impact,
           impact_reason = COALESCE(excluded.impact_reason, impact_reason),
           coins = excluded.coins,
           provider = COALESCE(excluded.provider, provider),
           pub_date = COALESCE(excluded.pub_date, pub_date),
           analyzed_at = excluded.analyzed_at`,
        {
          ":id": deterministicId,
          ":url": url,
          ":title": cleanedTitle,
          ":ten": titleEn,
          ":src": source,
          ":cat": category,
          ":sum": summary,
          ":sent": sentiment,
          ":imp": impact,
          ":impr": impactReason,
          ":coins": JSON.stringify(coinsArr),
          ":prov": provider,
          ":pub": pubSec,
          ":nowSec": nowSec,
        }
      );

      // Resolve canonical persisted ID (handles ON CONFLICT(url) preserving existing row ID)
      const persistedRow = await publicDb.get(
        `SELECT id FROM ${p}news_articles WHERE url = :url LIMIT 1`,
        { ":url": url }
      );
      const canonicalId = persistedRow?.id ? String(persistedRow.id) : deterministicId;
      articleIds.push(canonicalId);

      const rawAiStatus = String(art.ai_status || "").trim().toLowerCase();
      const aiStatus =
        rawAiStatus === "ready" || rawAiStatus === "pending"
          ? rawAiStatus
          : art.ai_summary || (art.summary && provider)
            ? "ready"
            : "pending";
      const validImage = isValidNewsImageUrl(art.image) ? String(art.image).trim() : null;
      const impScoreNum =
        art.importance_score !== undefined && art.importance_score !== null && art.importance_score !== ""
          ? Number(art.importance_score)
          : null;
      const importanceScore = Number.isFinite(impScoreNum) ? impScoreNum : null;
      const importanceTags = normalizeNewsImportanceTags(art.importance_tags);

      const metaPayload = {
        id: canonicalId,
        url,
        image: validImage,
        importance_score: importanceScore,
        importance_tags: importanceTags,
        source_name: sourceName,
        ai_status: aiStatus,
        ai_provider: provider,
        updatedAtMs: nowMs,
      };

      try {
        await writeNewsMetaById(canonicalId, metaPayload, nowMs);
      } catch {
        metaErrors++;
      }

      upserted++;
    }

    return {
      upserted,
      metaErrors,
      articleIds,
    };
  }

  function formatNewsArticleRow(row, meta = null, nowMs = resolveDefaultNowMs()) {
    const cleanTitle = sanitizeNewsTitle(row?.title || "");
    const pubSec = parseTimestampSec(row?.pub_date) ?? parseTimestampSec(row?.created_at);
    const pubIso = pubSec ? new Date(pubSec * 1000).toISOString() : null;
    const summaryText = row?.summary ? String(row.summary) : cleanTitle;
    const providerVal = meta?.ai_provider || row?.provider || null;
    const aiStatus =
      meta?.ai_status === "ready" || meta?.ai_status === "pending"
        ? meta.ai_status
        : row?.summary && providerVal
          ? "ready"
          : "pending";
    const imageVal = meta && isValidNewsImageUrl(meta.image) ? String(meta.image).trim() : null;
    const sourceVal = String(row?.source || "CryptoNews");
    const sourceNameVal = String(meta?.source_name || sourceVal);
    const importanceScore =
      typeof meta?.importance_score === "number" && Number.isFinite(meta.importance_score)
        ? meta.importance_score
        : null;
    const importanceTags = Array.isArray(meta?.importance_tags) ? meta.importance_tags : [];

    return {
      id: String(row?.id ?? ""),
      title: cleanTitle,
      title_en: row?.title_en || null,
      description: summaryText,
      summary: summaryText,
      ai_summary: row?.summary || null,
      ai_status: aiStatus,
      ai_provider: providerVal,
      source: sourceVal,
      source_name: sourceNameVal,
      category: normalizeNewsCategory(row?.category),
      image: imageVal,
      url: row?.url || "",
      time_ago: formatRelativeTimeFa(pubSec || row?.created_at, nowMs),
      pub_date: pubIso,
      published_at: pubIso,
      sentiment: normalizeNewsSentiment(row?.sentiment),
      impact: normalizeNewsImpact(row?.impact, "low"),
      impact_reason: row?.impact_reason || null,
      coins: parseNewsCoins(row?.coins),
      importance_score: importanceScore,
      importance_tags: importanceTags,
      created_at: row?.created_at ?? null,
    };
  }

  async function pullThroughFarsiNewsFromCloudflare({ nowMs = resolveDefaultNowMs(), force = false } = {}) {
    if (!validatedBaseUrl || typeof effectiveFetch !== "function") {
      return { attempted: false, ok: false, source: null };
    }

    const inflightKey = "news:pull_through";
    if (newsPullInflight.has(inflightKey)) {
      return newsPullInflight.get(inflightKey);
    }

    const promise = (async () => {
      const pullMetaEntry = await marketEngine.readCacheEntry(CACHE_KEYS.NEWS_PULL_META, nowMs);
      const prevMeta =
        pullMetaEntry.data && typeof pullMetaEntry.data === "object"
          ? pullMetaEntry.data
          : { lastPullAtMs: 0, lastAttemptAtMs: 0, lastStatus: "never", lastSource: null };

      const countRow = await publicDb.get(`SELECT COUNT(*) AS cnt FROM ${p}news_articles`);
      const articleCount = Number(countRow?.cnt || 0);
      const ageSinceLastPull = prevMeta.lastPullAtMs > 0 ? nowMs - prevMeta.lastPullAtMs : Infinity;
      const ageSinceLastAttempt = prevMeta.lastAttemptAtMs > 0 ? nowMs - prevMeta.lastAttemptAtMs : Infinity;

      const needsPull = force || articleCount === 0 || ageSinceLastPull >= NEWS_PULL_TTL_MS;
      const cooldownOk = ageSinceLastAttempt >= NEWS_PULL_COOLDOWN_MS;

      if (!needsPull || !cooldownOk) {
        return { attempted: false, ok: false, source: prevMeta.lastSource || null, skippedCooldown: needsPull && !cooldownOk };
      }

      try {
        const remote = await callCloudflareS2s({
          method: "GET",
          path: "/internal/s2s/farsi-news?limit=50",
          action: "fetch_farsi_news",
        });

        if (remote.ok && Array.isArray(remote.data?.data) && remote.data.data.length > 0) {
          const upsertRes = await upsertNewsArticles(remote.data.data, { nowMs });
          const remoteSource = String(remote.data.source || "cloudflare_s2s_pull");
          try {
            await marketEngine.writeCacheEntry(
              CACHE_KEYS.NEWS_PULL_META,
              {
                lastPullAtMs: nowMs,
                lastAttemptAtMs: nowMs,
                lastStatus: "ok",
                lastSource: remoteSource,
                upsertedCount: upsertRes.upserted,
                metaErrors: upsertRes.metaErrors,
              },
              3600,
              nowMs
            );
          } catch {}
          return {
            attempted: true,
            ok: true,
            source: remoteSource,
            upserted: upsertRes.upserted,
            metaErrors: upsertRes.metaErrors,
          };
        }

        try {
          await marketEngine.writeCacheEntry(
            CACHE_KEYS.NEWS_PULL_META,
            {
              lastPullAtMs: prevMeta.lastPullAtMs || 0,
              lastAttemptAtMs: nowMs,
              lastStatus: "error",
              lastSource: prevMeta.lastSource || null,
              lastErrorStatus: remote?.status || 503,
            },
            3600,
            nowMs
          );
        } catch {}
        return { attempted: true, ok: false, source: null };
      } catch {
        try {
          await marketEngine.writeCacheEntry(
            CACHE_KEYS.NEWS_PULL_META,
            {
              lastPullAtMs: prevMeta.lastPullAtMs || 0,
              lastAttemptAtMs: nowMs,
              lastStatus: "error",
              lastSource: prevMeta.lastSource || null,
              lastErrorStatus: 503,
            },
            3600,
            nowMs
          );
        } catch {}
        return { attempted: true, ok: false, source: null };
      }
    })().finally(() => {
      if (newsPullInflight.get(inflightKey) === promise) {
        newsPullInflight.delete(inflightKey);
      }
    });

    newsPullInflight.set(inflightKey, promise);
    return promise;
  }

  /**
   * GET /api/farsi-news
   * Primary source: SQLite `news_articles` + `__cache_news_meta_v1` metadata,
   * with automatic single-flight + cooldown S2S pull-through from Cloudflare `/internal/s2s/farsi-news`.
   */
  async function getFarsiNews({
    category = "all",
    page = 1,
    limit = 30,
    refreshFromCloudflare = false,
    nowMs = null,
    nowSec = null,
  } = {}) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.getFarsiNews");
    const effectiveNowMs = resolveNowMs({ nowMs, nowSec });
    const safePage = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const safeLimit = Math.min(50, Math.max(1, parseInt(String(limit || "30"), 10) || 30));

    const rawCat = String(category || "all").trim().toLowerCase();
    const categoryFilter = NEWS_VALID_CATEGORIES.has(rawCat) ? rawCat : null;

    const pullResult = await pullThroughFarsiNewsFromCloudflare({
      nowMs: effectiveNowMs,
      force: Boolean(refreshFromCloudflare),
    });

    const rows = await publicDb.all(
      `SELECT id, url, title, title_en, source, category, summary, sentiment, impact, impact_reason, coins, provider, pub_date, created_at
       FROM ${p}news_articles
       ORDER BY COALESCE(pub_date, created_at) DESC, created_at DESC, id DESC
       LIMIT 200`
    );

    const { map: metaMap, error: metaReadError } = await readAllNewsMetaMap();

    const allItems = (rows || [])
      .map((r) => formatNewsArticleRow(r, metaMap.get(String(r.id)) || null, effectiveNowMs))
      .filter((item) => Boolean(item.title));

    const categoryCounts = {
      all: allItems.length,
      crypto: 0,
      forex: 0,
      economy: 0,
    };
    for (const item of allItems) {
      if (item.category === "crypto") categoryCounts.crypto++;
      else if (item.category === "forex") categoryCounts.forex++;
      else if (item.category === "economy") categoryCounts.economy++;
    }

    const filteredItems = categoryFilter
      ? allItems.filter((item) => item.category === categoryFilter)
      : allItems;

    const start = (safePage - 1) * safeLimit;
    const paginatedData = filteredItems.slice(start, start + safeLimit);

    return {
      status: "success",
      source: pullResult.ok ? pullResult.source || "cloudflare_s2s_pull" : "sqlite_news_cache",
      data: paginatedData,
      category_counts: categoryCounts,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total: filteredItems.length,
        hasMore: start + safeLimit < filteredItems.length,
      },
      ...(metaReadError ? { metadata_degraded: true } : {}),
    };
  }

  function parseTimestampSec(val) {
    if (val === null || val === undefined || val === "") return null;
    if (typeof val === "number" && Number.isFinite(val)) {
      return val > 100000000000 ? Math.floor(val / 1000) : Math.floor(val);
    }
    const str = String(val).trim();
    if (!str) return null;
    if (/^\d+$/.test(str)) {
      const n = Number(str);
      return n > 100000000000 ? Math.floor(n / 1000) : Math.floor(n);
    }
    const ms = Date.parse(str);
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  }

  const ASSISTANT_FREE_MSG_LIMIT = 10;
  const ASSISTANT_PREMIUM_MSG_LIMIT = 100;
  const ASSISTANT_FREE_IMG_LIMIT = 3;
  const ASSISTANT_PREMIUM_IMG_LIMIT = 10;
  const ASSISTANT_COOLDOWN_SECONDS = 4;
  const ASSISTANT_COOLDOWN_MS = ASSISTANT_COOLDOWN_SECONDS * 1000;
  const ASSISTANT_MAX_MESSAGE_LENGTH = 4000;
  const ASSISTANT_MAX_HISTORY_ENTRIES = 8;
  const ASSISTANT_MAX_HISTORY_CONTENT_LENGTH = 4000;
  const ASSISTANT_MAX_IMAGE_BASE64_LENGTH = 1400000;
  const ASSISTANT_MAX_CONTEXT_FIELD_LENGTH = 200;
  const ASSISTANT_MAX_S2S_PAYLOAD_BYTES = 1550000;
  const ASSISTANT_DEFAULT_S2S_TIMEOUT_MS = 25000;
  const ASSISTANT_IMAGE_MIME_ALLOWLIST = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
  ]);
  const ASSISTANT_ALLOWED_HISTORY_ROLES = new Set(["user", "assistant"]);

  function resolveNowMs(options = {}) {
    if (typeof options.nowMs === "number" && Number.isFinite(options.nowMs) && options.nowMs > 0) {
      return Math.floor(options.nowMs);
    }
    if (typeof options.nowSec === "number" && Number.isFinite(options.nowSec) && options.nowSec > 0) {
      return Math.floor(options.nowSec * 1000);
    }
    return resolveDefaultNowMs();
  }

  function getTehranDateString(nowMs) {
    const dt = new Date(nowMs);
    try {
      const formatted = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Tehran",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(dt);
      if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) {
        return formatted;
      }
    } catch {
      // Fallback to UTC+03:30 if Intl timezone data is unavailable
    }
    const tehranMs = dt.getTime() + 210 * 60 * 1000;
    return new Date(tehranMs).toISOString().slice(0, 10);
  }

  function getTehranWeekStart(todayStr) {
    try {
      const d = new Date(`${todayStr}T00:00:00Z`);
      if (Number.isNaN(d.getTime())) return todayStr;
      // Tehran week starts Saturday (UTC day 6 -> 0 days since Sat, Sun 0 -> 1, ..., Fri 5 -> 6)
      const daysSinceSat = (d.getUTCDay() + 1) % 7;
      if (daysSinceSat === 0) return todayStr;
      d.setUTCDate(d.getUTCDate() - daysSinceSat);
      return d.toISOString().slice(0, 10);
    } catch {
      return todayStr;
    }
  }

  function safeParseJson(raw, fallback) {
    if (typeof raw !== "string" || !raw.trim()) return fallback;
    try {
      const parsed = JSON.parse(raw);
      return parsed !== null && typeof parsed === "object" ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function validateAssistantImagePayload(imageData) {
    if (imageData === null || imageData === undefined || imageData === "") {
      return { ok: true, hasImage: false, value: null };
    }
    if (typeof imageData !== "string") {
      return {
        ok: false,
        reason: "invalid_input",
        message: "ورودی نامعتبره. لطفاً پیام خودت رو بررسی کن.",
      };
    }
    if (imageData.length > ASSISTANT_MAX_IMAGE_BASE64_LENGTH) {
      return {
        ok: false,
        reason: "image_too_large",
        message: "حجم تصویر نباید بیشتر از ۱ مگابایت باشد",
      };
    }
    const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.+)$/i.exec(imageData);
    if (match) {
      const mime = match[1].toLowerCase();
      if (!ASSISTANT_IMAGE_MIME_ALLOWLIST.has(mime)) {
        return {
          ok: false,
          reason: "image_type_unsupported",
          message: "فرمت تصویر پشتیبانی نمی‌شود (فقط JPEG، PNG، WebP و GIF)",
        };
      }
      if (!match[2] || !match[2].trim()) {
        return {
          ok: false,
          reason: "image_invalid",
          message: "تصویر ارسالی نامعتبر است",
        };
      }
      return { ok: true, hasImage: true, value: imageData };
    }
    if (imageData.includes(",")) {
      return {
        ok: false,
        reason: "image_invalid",
        message: "تصویر ارسالی نامعتبر است",
      };
    }
    return { ok: true, hasImage: true, value: imageData };
  }

  function normalizeAssistantHistory(history) {
    if (!Array.isArray(history)) return [];
    const out = [];
    for (const entry of history.slice(-ASSISTANT_MAX_HISTORY_ENTRIES)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      let role = typeof entry.role === "string" ? entry.role.trim().toLowerCase() : "user";
      if (!ASSISTANT_ALLOWED_HISTORY_ROLES.has(role)) role = "user";
      let content = typeof entry.content === "string" ? entry.content : "";
      content = content.replace(/\0/g, "").trim();
      if (content.length > ASSISTANT_MAX_HISTORY_CONTENT_LENGTH) {
        content = content.slice(0, ASSISTANT_MAX_HISTORY_CONTENT_LENGTH);
      }
      out.push({ role, content });
    }
    return out;
  }

  function sanitizeContextValue(raw, maxLen = ASSISTANT_MAX_CONTEXT_FIELD_LENGTH) {
    if (raw === null || raw === undefined) return "";
    if (typeof raw !== "string" && typeof raw !== "number") return "";
    const str = String(raw).replace(/\0/g, "").trim();
    return str.length > maxLen ? str.slice(0, maxLen) : str;
  }

  function normalizeAssistantContext(rawContext) {
    if (!rawContext || typeof rawContext !== "object" || Array.isArray(rawContext)) {
      return null;
    }
    const normalized = {};
    const page = sanitizeContextValue(rawContext.page);
    const coin = sanitizeContextValue(rawContext.coin);
    const articleId = sanitizeContextValue(rawContext.article_id);
    const lang = sanitizeContextValue(rawContext.lang, 16).toLowerCase();
    const articleUrl = sanitizeContextValue(rawContext.article_url, 300);
    const newsCategory = sanitizeContextValue(rawContext.news_category, 64);
    if (page) normalized.page = page;
    if (coin) normalized.coin = coin;
    if (articleId) normalized.article_id = articleId;
    if (lang === "en" || lang === "fa") {
      normalized.lang = lang;
    } else if (lang) {
      normalized.lang = lang;
    }
    if (articleUrl) normalized.article_url = articleUrl;
    if (newsCategory) normalized.news_category = newsCategory;
    return Object.keys(normalized).length > 0 ? normalized : null;
  }

  async function resolveAssistantEntitlement(uid, nowSec) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.resolveAssistantEntitlement");
    const vipRow = await publicDb.get(
      `SELECT membership_level, membership_status, expire_at FROM ${p}membership_users WHERE telegram_id = :uid`,
      { ":uid": uid }
    );
    const status = String(vipRow?.membership_status || "INACTIVE").toUpperCase();
    const level = String(vipRow?.membership_level || "FREE").toUpperCase();
    const expSec = parseTimestampSec(vipRow?.expire_at);
    const isPremium = Boolean(
      vipRow &&
        (status === "ACTIVE" || status === "APPROVED") &&
        (level === "VIP" || level === "PREMIUM" || level === "ELITE") &&
        (expSec === null || expSec > nowSec)
    );
    return {
      isPremium,
      tier: isPremium ? "PREMIUM" : "FREE",
      level: isPremium ? level : "FREE",
      status: vipRow ? status : "INACTIVE",
      expireAt: expSec !== null ? new Date(expSec * 1000).toISOString().slice(0, 10) : null,
      messagesLimit: isPremium ? ASSISTANT_PREMIUM_MSG_LIMIT : ASSISTANT_FREE_MSG_LIMIT,
      imagesLimit: isPremium ? ASSISTANT_PREMIUM_IMG_LIMIT : ASSISTANT_FREE_IMG_LIMIT,
    };
  }

  function assistantQuotaStateKey(uid) {
    return `rl:assistant:state:${uid}`;
  }

  async function readAssistantQuotaState(uid, today) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.readAssistantQuotaState");
    const row = await publicDb.get(
      `SELECT sections FROM ${p}app_content WHERE id = :id`,
      { ":id": assistantQuotaStateKey(uid) }
    );
    const parsed = safeParseJson(row?.sections, {});
    const isSameDay = parsed.date === today;
    const messagesUsed = isSameDay ? Math.max(0, Math.floor(Number(parsed.messages_used) || 0)) : 0;
    const imagesUsed = isSameDay ? Math.max(0, Math.floor(Number(parsed.images_used) || 0)) : 0;
    const cooldownUntilMs = Number.isFinite(Number(parsed.cooldown_until_ms))
      ? Math.max(0, Math.floor(Number(parsed.cooldown_until_ms)))
      : 0;
    return {
      messagesUsed,
      imagesUsed,
      cooldownUntilMs,
      date: isSameDay ? today : (typeof parsed.date === "string" ? parsed.date : null),
    };
  }

  async function reserveAssistantQuotaSlot({
    uid,
    today,
    nowMs,
    nowSec,
    messagesLimit,
    imagesLimit,
    hasImage,
  }) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.reserveAssistantQuotaSlot");
    const stateKey = assistantQuotaStateKey(uid);
    const imgInc = hasImage ? 1 : 0;
    const nextCooldownUntilMs = nowMs + ASSISTANT_COOLDOWN_MS;
    const priorState = await readAssistantQuotaState(uid, today);
    const prevCooldownUntilMs = priorState.cooldownUntilMs;

    const initialSections = JSON.stringify({
      date: today,
      messages_used: 1,
      images_used: imgInc,
      cooldown_until_ms: nextCooldownUntilMs,
    });

    const reserveRes = await publicDb.run(
      `INSERT INTO ${p}app_content (id, title, sections, version, updated_at)
       VALUES (:id, 'ASSISTANT_QUOTA_STATE', :initialSections, '1', :nowSec)
       ON CONFLICT(id) DO UPDATE SET
         sections = json_object(
           'date', :today,
           'messages_used',
             (CASE
                WHEN json_valid(${p}app_content.sections) = 1
                 AND json_extract(${p}app_content.sections, '$.date') = :today
                THEN COALESCE(CAST(json_extract(${p}app_content.sections, '$.messages_used') AS INTEGER), 0)
                ELSE 0
              END) + 1,
           'images_used',
             (CASE
                WHEN json_valid(${p}app_content.sections) = 1
                 AND json_extract(${p}app_content.sections, '$.date') = :today
                THEN COALESCE(CAST(json_extract(${p}app_content.sections, '$.images_used') AS INTEGER), 0)
                ELSE 0
              END) + :imgInc,
           'cooldown_until_ms', :nextCooldownUntilMs
         ),
         updated_at = excluded.updated_at
       WHERE
         (CASE
            WHEN json_valid(${p}app_content.sections) = 1
            THEN COALESCE(CAST(json_extract(${p}app_content.sections, '$.cooldown_until_ms') AS INTEGER), 0)
            ELSE 0
          END) <= :nowMs
         AND
         (CASE
            WHEN json_valid(${p}app_content.sections) = 1
             AND json_extract(${p}app_content.sections, '$.date') = :today
            THEN COALESCE(CAST(json_extract(${p}app_content.sections, '$.messages_used') AS INTEGER), 0)
            ELSE 0
          END) < :msgLimit
         AND (
           :imgInc = 0
           OR
           (CASE
              WHEN json_valid(${p}app_content.sections) = 1
               AND json_extract(${p}app_content.sections, '$.date') = :today
              THEN COALESCE(CAST(json_extract(${p}app_content.sections, '$.images_used') AS INTEGER), 0)
              ELSE 0
            END) < :imgLimit
         )`,
      {
        ":id": stateKey,
        ":initialSections": initialSections,
        ":nowSec": nowSec,
        ":today": today,
        ":imgInc": imgInc,
        ":nextCooldownUntilMs": nextCooldownUntilMs,
        ":nowMs": nowMs,
        ":msgLimit": messagesLimit,
        ":imgLimit": imagesLimit,
      }
    );

    const affected = Number(reserveRes?.rowsAffected ?? reserveRes?.changes ?? 0);
    if (affected === 1) {
      return {
        reserved: true,
        reservation: {
          uid,
          today,
          imgInc,
          reservedCooldownUntilMs: nextCooldownUntilMs,
          prevCooldownUntilMs,
        },
      };
    }

    const latest = await readAssistantQuotaState(uid, today);
    if (latest.cooldownUntilMs > nowMs) {
      const retryAfter = Math.max(1, Math.ceil((latest.cooldownUntilMs - nowMs) / 1000));
      return {
        reserved: false,
        httpStatus: 429,
        reason: "cooldown",
        retry_after: retryAfter,
        message: `لطفاً ${retryAfter} ثانیه صبر کنید`,
      };
    }
    if (latest.messagesUsed >= messagesLimit) {
      return {
        reserved: false,
        httpStatus: 429,
        reason: "daily_message_limit",
        retry_after: null,
        message: "محدودیت پیام روزانه تمام شده است",
      };
    }
    if (hasImage && latest.imagesUsed >= imagesLimit) {
      return {
        reserved: false,
        httpStatus: 429,
        reason: "daily_image_limit",
        message: "محدودیت ارسال تصویر روزانه تمام شده است",
      };
    }
    return {
      reserved: false,
      httpStatus: 429,
      reason: "rate_limited",
      retry_after: ASSISTANT_COOLDOWN_SECONDS,
      message: `لطفاً ${ASSISTANT_COOLDOWN_SECONDS} ثانیه صبر کنید`,
    };
  }

  async function releaseAssistantQuotaSlot(reservation, nowSec) {
    if (!reservation) return;
    try {
      assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.releaseAssistantQuotaSlot");
      await publicDb.run(
        `UPDATE ${p}app_content
         SET sections = json_object(
               'date', json_extract(sections, '$.date'),
               'messages_used',
                 CASE
                   WHEN json_extract(sections, '$.date') = :today
                   THEN MAX(0, COALESCE(CAST(json_extract(sections, '$.messages_used') AS INTEGER), 0) - 1)
                   ELSE COALESCE(CAST(json_extract(sections, '$.messages_used') AS INTEGER), 0)
                 END,
               'images_used',
                 CASE
                   WHEN json_extract(sections, '$.date') = :today
                   THEN MAX(0, COALESCE(CAST(json_extract(sections, '$.images_used') AS INTEGER), 0) - :imgInc)
                   ELSE COALESCE(CAST(json_extract(sections, '$.images_used') AS INTEGER), 0)
                 END,
               'cooldown_until_ms',
                 CASE
                   WHEN COALESCE(CAST(json_extract(sections, '$.cooldown_until_ms') AS INTEGER), 0) = :reservedCooldownUntilMs
                   THEN :prevCooldownUntilMs
                   ELSE COALESCE(CAST(json_extract(sections, '$.cooldown_until_ms') AS INTEGER), 0)
                 END
             ),
             updated_at = :nowSec
         WHERE id = :id
           AND json_valid(sections) = 1`,
        {
          ":id": assistantQuotaStateKey(reservation.uid),
          ":today": reservation.today,
          ":imgInc": reservation.imgInc,
          ":reservedCooldownUntilMs": reservation.reservedCooldownUntilMs,
          ":prevCooldownUntilMs": reservation.prevCooldownUntilMs,
          ":nowSec": nowSec,
        }
      );
    } catch {
      // Best-effort compensating rollback; preserve original upstream error response
    }
  }

  async function buildAssistantS2sContext({ uid, message, context, entitlement, today }) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.buildAssistantS2sContext");
    const lower = String(message || "").toLowerCase();
    const lang = context?.lang === "en" ? "en" : "fa";

    // 1. Article context (when user has an open news article)
    let articleContext = null;
    const articleLookup = context?.article_id || context?.article_url || "";
    if (articleLookup) {
      try {
        const row = await publicDb.get(
          `SELECT id, url, title, summary, sentiment, impact, coins, source, provider
           FROM ${p}news_articles
           WHERE CAST(id AS TEXT) = :tid OR url = :tid
           LIMIT 1`,
          { ":tid": articleLookup.slice(0, 300) }
        );
        if (row) {
          const { meta } = await readNewsMetaById(row.id);
          articleContext = {
            id: String(row.id || ""),
            title: sanitizeNewsTitle(row.title || "").slice(0, 300),
            summary: String(row.summary || "").slice(0, 1000),
            sentiment: String(row.sentiment || "").slice(0, 32),
            impact: String(row.impact || "").slice(0, 32),
            coins: String(row.coins || "").slice(0, 100),
            source_name: String(meta?.source_name || row.source || "").slice(0, 80),
            ai_status:
              meta?.ai_status === "ready" || meta?.ai_status === "pending"
                ? meta.ai_status
                : row.summary && row.provider
                  ? "ready"
                  : "pending",
            importance_score: typeof meta?.importance_score === "number" ? meta.importance_score : null,
            importance_tags: Array.isArray(meta?.importance_tags) ? meta.importance_tags.slice(0, 8) : [],
            image: meta && isValidNewsImageUrl(meta.image) ? meta.image : null,
          };
        }
      } catch {
        articleContext = null;
      }
    }

    // 2. News context (only when message asks about internal news)
    let newsItems = null;
    const NEWS_KEYWORDS = [
      "خبر", "اخبار", "news", "مقاله", "رویداد", "تاثیر", "تحلیل خبر",
      "این خبر", "آخرین خبر", "جدیدترین", "اتفاق", "بیانیه", "sec", "etf", "فارکس",
    ];
    if (NEWS_KEYWORDS.some((kw) => lower.includes(kw))) {
      try {
        const kwMatch = message.match(/(BTC|ETH|SOL|XRP|BITCOIN|ETHEREUM|CRYPTO|ETF|SEC|FED|BINANCE)/i);
        let rows;
        if (kwMatch) {
          const pattern = `%${kwMatch[0].toLowerCase()}%`;
          rows = await publicDb.all(
            `SELECT id, title, summary, sentiment, impact, coins, source, provider, created_at
             FROM ${p}news_articles
             WHERE LOWER(COALESCE(title, '')) LIKE :pat OR LOWER(COALESCE(summary, '')) LIKE :pat
             ORDER BY COALESCE(pub_date, created_at) DESC, created_at DESC
             LIMIT 3`,
            { ":pat": pattern }
          );
        } else {
          rows = await publicDb.all(
            `SELECT id, title, summary, sentiment, impact, coins, source, provider, created_at
             FROM ${p}news_articles
             ORDER BY COALESCE(pub_date, created_at) DESC, created_at DESC
             LIMIT 3`
          );
        }
        if (Array.isArray(rows) && rows.length > 0) {
          const { map: metaMap } = await readAllNewsMetaMap();
          newsItems = rows.map((r) => {
            const meta = metaMap.get(String(r.id)) || null;
            return {
              id: String(r.id || ""),
              title: sanitizeNewsTitle(r.title || "").slice(0, 200),
              summary: String(r.summary || "").slice(0, 500),
              sentiment: String(r.sentiment || "").slice(0, 32),
              impact: String(r.impact || "").slice(0, 32),
              coins: String(r.coins || "").slice(0, 100),
              source: String(r.source || "").slice(0, 80),
              source_name: String(meta?.source_name || r.source || "").slice(0, 80),
              ai_status:
                meta?.ai_status === "ready" || meta?.ai_status === "pending"
                  ? meta.ai_status
                  : r.summary && r.provider
                    ? "ready"
                    : "pending",
              importance_score: typeof meta?.importance_score === "number" ? meta.importance_score : null,
              importance_tags: Array.isArray(meta?.importance_tags) ? meta.importance_tags.slice(0, 8) : [],
              image: meta && isValidNewsImageUrl(meta.image) ? meta.image : null,
            };
          });
        }
      } catch {
        newsItems = null;
      }
    }

    // 3. Dynamic App Content context (About/Terms/Privacy/Membership Rules)
    const appContentLines = [];
    const wantsAbout = lower.includes("درباره") || lower.includes("about") || lower.includes("این چیه") || lower.includes("چیه این");
    const wantsTerms = lower.includes("قوانین") || lower.includes("terms") || lower.includes("شرایط");
    const wantsPrivacy = lower.includes("حریم") || lower.includes("privacy") || lower.includes("امنیت اطلاعات");
    const wantsRules = lower.includes("قوانین premium") || lower.includes("قوانین پرمیوم") || lower.includes("قوانین پریمیوم") || lower.includes("membership rules") || lower.includes("قوانین عضویت");

    if (wantsAbout || wantsTerms || wantsPrivacy) {
      const contentKeys = [];
      if (wantsAbout) contentKeys.push("about");
      if (wantsTerms) contentKeys.push("terms");
      if (wantsPrivacy) contentKeys.push("privacy");
      for (const contentKey of contentKeys) {
        try {
          const row = await publicDb.get(
            `SELECT title, sections, title_en, sections_en FROM ${p}app_content WHERE id = :id LIMIT 1`,
            { ":id": contentKey }
          );
          if (row) {
            const title = lang === "en" ? String(row.title_en || "").trim() : String(row.title || "").trim();
            const rawSections = lang === "en" ? row.sections_en : row.sections;
            const sections = safeParseJson(rawSections, []);
            const firstHeading = Array.isArray(sections) && sections[0]?.heading
              ? String(sections[0].heading).trim().slice(0, 160)
              : "";
            if (title) {
              appContentLines.push(`${contentKey}: ${title.slice(0, 160)}${firstHeading ? ` — ${firstHeading}` : ""}`);
            }
          }
        } catch {
          // Graceful degradation
        }
      }
    }
    if (wantsRules) {
      try {
        const ruleRow = await publicDb.get(
          `SELECT title, summary, title_en, summary_en
           FROM ${p}membership_rules
           WHERE status = 'ACTIVE'
           ORDER BY version DESC
           LIMIT 1`
        );
        if (ruleRow) {
          const title = lang === "en" ? String(ruleRow.title_en || "").trim() : String(ruleRow.title || "").trim();
          const summary = lang === "en" ? String(ruleRow.summary_en || "").trim() : String(ruleRow.summary || "").trim();
          if (title) {
            appContentLines.push(`rules: ${title.slice(0, 160)}${summary ? ` — ${summary.slice(0, 200)}` : ""}`);
          }
        }
      } catch {
        // Graceful degradation
      }
    }

    // 4. Privacy-minimized User Profile context (intent-based, numeric facts + status only, zero PII)
    const userProfileLines = [];
    const wantsMembership = ["پرمیوم", "پریمیوم", "premium", "عضویت", "membership", "اشتراک", "subscription", "vip", "ارتقا"].some((k) => lower.includes(k));
    if (wantsMembership) {
      let line = `Membership: level=${entitlement.level}, status=${entitlement.status}`;
      if (entitlement.expireAt) line += `, expires=${entitlement.expireAt}`;
      userProfileLines.push(line);
    }

    const wantsWallet = ["کیف پول", "wallet", "موجودی", "بالمون", "balance", "پاداش", "daily reward", "روزانه", "claim", "چک‌این"].some((k) => lower.includes(k));
    if (wantsWallet) {
      try {
        const balRow = await publicDb.get(
          `SELECT balance FROM ${p}token_balances WHERE user_id = :uid LIMIT 1`,
          { ":uid": uid }
        );
        userProfileLines.push(`Wallet balance: ${Number(balRow?.balance || 0)} AB`);
      } catch {
        // ignore
      }
      try {
        const dailyRow = await publicDb.get(
          `SELECT 1 AS claimed FROM ${p}token_transactions WHERE user_id = :uid AND tx_type = 'daily_claim' AND ref_id = :refId LIMIT 1`,
          { ":uid": uid, ":refId": `daily_${today}` }
        );
        userProfileLines.push(`Daily reward today: ${dailyRow ? "claimed" : "not claimed yet"}`);
      } catch {
        // ignore
      }
      try {
        const streakRow = await publicDb.get(
          `SELECT streak_day FROM ${p}daily_checkin_streaks WHERE user_id = :uid LIMIT 1`,
          { ":uid": uid }
        );
        if (streakRow?.streak_day !== undefined && streakRow?.streak_day !== null) {
          userProfileLines.push(`Check-in streak: ${Number(streakRow.streak_day)} day(s)`);
        }
      } catch {
        // ignore
      }
    }

    const wantsMissions = ["ماموریت", "mission", "تکلیف", "وظیفه"].some((k) => lower.includes(k));
    if (wantsMissions) {
      try {
        const weekStart = getTehranWeekStart(today);
        const rows = await publicDb.all(
          `SELECT mission_id, completed, rewarded FROM ${p}mission_progress WHERE user_id = :uid AND (daily_date = :today OR week_start = :weekStart)`,
          { ":uid": uid, ":today": today, ":weekStart": weekStart }
        );
        const list = Array.isArray(rows) ? rows : [];
        const completed = list.filter((r) => Number(r.completed) === 1).length;
        userProfileLines.push(`Missions today: ${completed} completed of ${list.length} active`);
      } catch {
        // ignore
      }
    }

    const wantsAlerts = ["هشدار", "alert", "الرت", "تذکر", "price alert"].some((k) => lower.includes(k));
    if (wantsAlerts) {
      try {
        const row = await publicDb.get(
          `SELECT COALESCE(q.used_count, 0) AS used_today, c.free_per_day, c.premium_free_per_day, c.cost_per_extra
           FROM ${p}alert_config c
           LEFT JOIN ${p}alert_quota q
             ON q.alert_type = c.alert_type AND q.user_id = :uid AND q.quota_date = :today
           WHERE c.alert_type = 'price_alert'
           LIMIT 1`,
          { ":uid": uid, ":today": today }
        );
        if (row) {
          userProfileLines.push(
            `Alerts used today: ${Number(row.used_today || 0)} (free quota: ${Number(row.free_per_day || 3)}, premium: ${Number(row.premium_free_per_day || 10)}, extra cost: ${Number(row.cost_per_extra || 5)} AB each)`
          );
        }
      } catch {
        // ignore
      }
    }

    const wantsReferral = ["رفرال", "referral", "دعوت", "invite", "دوست"].some((k) => lower.includes(k));
    if (wantsReferral) {
      try {
        const row = await publicDb.get(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN channel_verified = 1 THEN 1 ELSE 0 END), 0) AS active,
             COALESCE(SUM(CASE WHEN rewarded = 1 THEN 1 ELSE 0 END), 0) AS rewarded
           FROM ${p}referrals
           WHERE inviter_id = :uid`,
          { ":uid": uid }
        );
        if (row) {
          userProfileLines.push(
            `Referrals: ${Number(row.total || 0)} invited, ${Number(row.active || 0)} verified, ${Number(row.rewarded || 0)} rewarded`
          );
        }
      } catch {
        // ignore
      }
    }

    return {
      source: "tgcloud_sqlite",
      limits_enforced: true,
      entitlement: {
        is_premium: entitlement.isPremium,
        tier: entitlement.tier,
        level: entitlement.level,
        status: entitlement.status,
        expire_at: entitlement.expireAt,
      },
      ...(articleContext ? { article_context: articleContext } : {}),
      ...(newsItems ? { news_items: newsItems } : {}),
      ...(appContentLines.length > 0 ? { app_content_lines: appContentLines } : {}),
      ...(userProfileLines.length > 0 ? { user_profile_lines: userProfileLines } : {}),
    };
  }

  /**
   * POST /api/assistant/chat & GET /api/assistant/limits
   * Delegates AI generation to Cloudflare AI Router while enforcing authoritative
   * Free/Premium quotas (10/3 vs 100/10), 4s cooldown, Tehran date rollover, and
   * SQLite context assembly on Telegram Serverless.
   */
  async function getAssistantLimits(userId, options = {}) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.getAssistantLimits");
    const uid = String(userId ?? "").trim();
    const nowMs = resolveNowMs(options);
    const nowSec = Math.floor(nowMs / 1000);
    const today = getTehranDateString(nowMs);

    const entitlement = await resolveAssistantEntitlement(uid, nowSec);
    const state = await readAssistantQuotaState(uid, today);

    const cooldownActive = state.cooldownUntilMs > nowMs;
    const retryAfter = cooldownActive
      ? Math.max(1, Math.ceil((state.cooldownUntilMs - nowMs) / 1000))
      : null;

    let allowed = true;
    let reason = undefined;
    if (cooldownActive) {
      allowed = false;
      reason = "cooldown";
    } else if (state.messagesUsed >= entitlement.messagesLimit) {
      allowed = false;
      reason = "daily_message_limit";
    }

    return {
      status: "success",
      allowed,
      ...(reason ? { reason } : {}),
      ...(retryAfter !== null ? { retry_after: retryAfter } : {}),
      ...(reason === "daily_message_limit"
        ? { used: state.messagesUsed, limit: entitlement.messagesLimit }
        : {}),
      user_id: uid,
      tier: entitlement.tier,
      isPremium: entitlement.isPremium,
      is_premium: entitlement.isPremium,
      messages_used: state.messagesUsed,
      messages_limit: entitlement.messagesLimit,
      images_used: state.imagesUsed,
      images_limit: entitlement.imagesLimit,
      daily_limit: entitlement.messagesLimit,
      cooldown_seconds: ASSISTANT_COOLDOWN_SECONDS,
      quota_date: today,
    };
  }

  async function forwardAssistantChat({
    userId,
    message,
    history = [],
    image = null,
    context = null,
    nowSec = undefined,
    nowMs = undefined,
    timeoutMs = ASSISTANT_DEFAULT_S2S_TIMEOUT_MS,
  }) {
    assertPublicDbProxyEnforced(publicDb, "cloudflareBridge.forwardAssistantChat");
    const uid = String(userId ?? "").trim();
    if (!uid || !/^[A-Za-z0-9_-]{1,64}$/.test(uid)) {
      return {
        status: "error",
        httpStatus: 401,
        reason: "auth_required",
        code: "INVALID_USER_ID",
        message: "برای استفاده از دستیار، باید از داخل تلگرام وارد شوید.",
      };
    }

    // 1. Validate message & image BEFORE touching quota or making S2S calls
    if (typeof message !== "string" || message.trim().length < 1) {
      return {
        status: "error",
        httpStatus: 400,
        reason: "invalid_input",
        code: "EMPTY_MESSAGE",
        message: "Message is required",
      };
    }
    const cleanMessage = message.trim();
    if (cleanMessage.length > ASSISTANT_MAX_MESSAGE_LENGTH) {
      return {
        status: "error",
        httpStatus: 422,
        reason: "invalid_input",
        code: "MESSAGE_TOO_LONG",
        message: "ورودی نامعتبره. لطفاً پیام خودت رو بررسی کن.",
      };
    }

    const imageCheck = validateAssistantImagePayload(image);
    if (!imageCheck.ok) {
      return {
        status: "error",
        httpStatus: 422,
        reason: imageCheck.reason,
        code: String(imageCheck.reason || "INVALID_IMAGE").toUpperCase(),
        message: imageCheck.message,
      };
    }

    // 2. Fail closed immediately if Cloudflare S2S is disabled/unavailable (zero quota mutation)
    if (!validatedBaseUrl) {
      return {
        status: "error",
        httpStatus: 503,
        code: "CLOUDFLARE_S2S_DISABLED",
        reason: "service_unavailable",
        message: "Cloudflare S2S base URL is not configured",
      };
    }
    if (typeof effectiveFetch !== "function") {
      return {
        status: "error",
        httpStatus: 503,
        code: "FETCH_UNAVAILABLE_IN_RUNTIME",
        reason: "service_unavailable",
        message: "Network fetch is not available in this runtime",
      };
    }

    const effectiveNowMs = resolveNowMs({ nowMs, nowSec });
    const effectiveNowSec = Math.floor(effectiveNowMs / 1000);
    const today = getTehranDateString(effectiveNowMs);

    // 3. Authoritative entitlement & trusted SQLite context assembly (never trust client fields)
    const entitlement = await resolveAssistantEntitlement(uid, effectiveNowSec);
    const normalizedHistory = normalizeAssistantHistory(history);
    const normalizedContext = normalizeAssistantContext(context);
    const s2sContext = await buildAssistantS2sContext({
      uid,
      message: cleanMessage,
      context: normalizedContext,
      entitlement,
      today,
    });

    const outboundPayload = {
      user_id: uid,
      tier: entitlement.tier,
      message: cleanMessage,
      history: normalizedHistory,
      image: imageCheck.value,
      context: normalizedContext,
      s2s_context: s2sContext,
    };

    const serializedSize = new TextEncoder().encode(JSON.stringify(outboundPayload)).length;
    if (serializedSize > ASSISTANT_MAX_S2S_PAYLOAD_BYTES) {
      return {
        status: "error",
        httpStatus: 422,
        reason: "payload_too_large",
        code: "PAYLOAD_TOO_LARGE",
        message: "حجم درخواست بیش از حد مجاز است.",
      };
    }

    // 4. Atomically reserve quota + 4s cooldown in SQLite before calling Cloudflare S2S
    const slotResult = await reserveAssistantQuotaSlot({
      uid,
      today,
      nowMs: effectiveNowMs,
      nowSec: effectiveNowSec,
      messagesLimit: entitlement.messagesLimit,
      imagesLimit: entitlement.imagesLimit,
      hasImage: imageCheck.hasImage,
    });
    if (!slotResult.reserved) {
      return {
        status: "error",
        httpStatus: slotResult.httpStatus || 429,
        reason: slotResult.reason,
        ...(slotResult.retry_after !== undefined ? { retry_after: slotResult.retry_after } : {}),
        message: slotResult.message,
      };
    }

    const boundedTimeoutMs =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
        ? Math.max(1000, Math.min(60000, Math.floor(timeoutMs)))
        : ASSISTANT_DEFAULT_S2S_TIMEOUT_MS;

    // 5. Execute signed S2S v2 call to Cloudflare; release quota atomically on any failure
    try {
      const remote = await callCloudflareS2s({
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        payload: outboundPayload,
        timeoutMs: boundedTimeoutMs,
      });

      if (remote.ok && remote.data && remote.data.status !== "error") {
        return {
          status: "success",
          httpStatus: 200,
          reply: remote.data.reply || remote.data.message || "",
          action: remote.data.action || null,
          provider: remote.data.provider || "cloudflare-ai",
          tier: entitlement.tier,
        };
      }

      // Upstream error or logical provider failure -> release reserved quota so user isn't charged
      await releaseAssistantQuotaSlot(slotResult.reservation, effectiveNowSec);

      // Preserve HTTP 200 contract for logical AI provider errors expected by assistant.js
      if (
        remote.status === 200 &&
        remote.data &&
        remote.data.status === "error" &&
        (remote.data.reason === "all_providers_failed" ||
          remote.data.reason === "image_analysis_unavailable")
      ) {
        const fallbackMsg =
          remote.data.reason === "image_analysis_unavailable" || imageCheck.hasImage
            ? "فعلاً نتونستم تصویر رو تحلیل کنم. اگه خواستی، بدون تصویر دوباره بفرست تا ادامه بدیم."
            : "یه مشکلی در پاسخ‌دادن پیش اومد. چند لحظه دیگه دوباره امتحان کن.";
        return {
          status: "error",
          httpStatus: 200,
          reason: remote.data.reason,
          message: typeof remote.data.message === "string" && remote.data.message
            ? remote.data.message
            : fallbackMsg,
        };
      }

      if (remote.status === 422 || remote.status === 429) {
        return {
          status: "error",
          httpStatus: remote.status,
          reason: remote.data?.reason || (remote.status === 429 ? "rate_limited" : "invalid_input"),
          ...(remote.data?.retry_after !== undefined ? { retry_after: remote.data.retry_after } : {}),
          code: remote.data?.code || (remote.status === 429 ? "RATE_LIMITED" : "INVALID_INPUT"),
          message: remote.data?.message || (remote.status === 429
            ? `لطفاً ${ASSISTANT_COOLDOWN_SECONDS} ثانیه صبر کنید`
            : "ورودی نامعتبره. لطفاً پیام خودت رو بررسی کن."),
        };
      }

      return {
        status: "error",
        httpStatus: remote.status >= 400 && remote.status < 600 ? remote.status : 503,
        code: remote.data?.code || "AI_PROVIDER_UNAVAILABLE",
        reason: remote.data?.reason || "service_unavailable",
        message: remote.data?.message || "AI service temporarily unavailable",
      };
    } catch (err) {
      await releaseAssistantQuotaSlot(slotResult.reservation, effectiveNowSec);
      if (err && err.name === "AbortError") {
        return {
          status: "error",
          httpStatus: 504,
          code: "AI_BRIDGE_TIMEOUT",
          reason: "timeout",
          message: "پاسخ طولانی شد. دوباره امتحان کن.",
        };
      }
      return {
        status: "error",
        httpStatus: 503,
        code: "AI_BRIDGE_UNAVAILABLE",
        reason: "service_unavailable",
        message: "Cloudflare AI service is currently unreachable",
      };
    }
  }

  async function getMarketList(options = {}) {
    return marketEngine.getMarketList(options);
  }

  async function getMarketOverview(options = {}) {
    return marketEngine.getMarketOverview(options);
  }

  async function getMarketPrices(symbolsInput = "", options = {}) {
    return marketEngine.getMarketPrices(symbolsInput, options);
  }

  async function getSingleMarketPrice(rawSymbol, options = {}) {
    return marketEngine.getSingleMarketPrice(rawSymbol, options);
  }

  async function searchMarketCoins(rawQuery = "", options = {}) {
    return marketEngine.searchMarketCoins(rawQuery, options);
  }

  async function getForexPairs(options = {}) {
    return marketEngine.getForexPairs(options);
  }

  async function resolveChartSymbol(rawSymbol, options = {}) {
    return marketEngine.resolveChartSymbol(rawSymbol, options);
  }

  async function checkMarketRateLimit(bucket, actorKey, options = {}) {
    return marketEngine.checkAndConsumeRateLimit(bucket, actorKey, options);
  }

  /**
   * GET /api/calendar/events
   * Returns upcoming economic calendar events (synced from Cloudflare Calendar worker).
   */
  async function getCalendarEvents() {
    if (validatedBaseUrl && typeof effectiveFetch === "function") {
      try {
        const remote = await callCloudflareS2s({
          method: "GET",
          path: "/internal/s2s/calendar/events",
          action: "fetch_calendar_events",
        });
        if (remote.ok && remote.data && Array.isArray(remote.data.events)) {
          return {
            status: "success",
            source: remote.data.source || "cloudflare_calendar_live",
            stale: Boolean(remote.data.stale),
            events: remote.data.events,
            ...(remote.data.category_counts ? { category_counts: remote.data.category_counts } : {}),
            ...(remote.data.fetched_at !== undefined ? { fetched_at: remote.data.fetched_at } : {}),
          };
        }
      } catch {
        // Fall through to empty calendar cache
      }
    }
    return {
      status: "success",
      source: "calendar_cache",
      events: [],
    };
  }

  return Object.freeze({
    callCloudflareS2s,
    getFarsiNews,
    upsertNewsArticles,
    readNewsMetaById,
    formatNewsArticleRow,
    getAssistantLimits,
    forwardAssistantChat,
    getMarketList,
    getMarketOverview,
    getMarketPrices,
    getSingleMarketPrice,
    searchMarketCoins,
    getForexPairs,
    resolveChartSymbol,
    checkMarketRateLimit,
    getCalendarEvents,
  });
}
