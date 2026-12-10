// ============================================================================
// Batch 4C-B — Market / Forex / Charts / Spot Prices Engine (Telegram Serverless)
// ============================================================================
// Pure V8-isolate-safe ESM module (zero node:* imports, zero process/Buffer/require,
// zero BEGIN/COMMIT transactions, zero PostgreSQL/Supabase dependency).
//
// All database persistence goes exclusively through `publicDb` (verified via
// `assertPublicDbProxyEnforced`) using the existing `app_content` table with
// versioned cache prefixes (`__cache_*`). All external network calls go through
// the injected `fetchImpl` (or global `fetch` if omitted).
// ============================================================================

import { assertPublicDbProxyEnforced } from "./security-boundary.js";

export const CACHE_KEYS = Object.freeze({
  MARKET: "__cache_market_v3",
  OVERVIEW: "__cache_overview_v2",
  FOREX: "__cache_forex_v2",
  SEARCH_MEXC: "__cache_search_mexc_v2",
  FEAR_GREED: "__cache_fg_v1",
  CHART_PREFIX: "__cache_chart_v2_",
  PRICE_EXCHANGE_PREFIX: "__cache_price_exchange_",
  NEWS_PULL_META: "__cache_news_pull_meta",
  NEWS_META_PREFIX: "__cache_news_meta_v1:",
  RATE_LIMIT_PREFIX: "__rl_",
});

export const CACHE_TTLS_SEC = Object.freeze({
  MARKET: 120,
  OVERVIEW: 900,
  FEAR_GREED: 900,
  FOREX: 120,
  SEARCH_MEXC: 300,
  CHART_POSITIVE: 3600,
  CHART_NEGATIVE: 300,
  PRICE_EXCHANGE: 3600,
});

export const MARKET_FETCH_LIMIT = 200;
export const MARKET_SEARCH_MAX_RESULTS = 30;
export const MARKET_PRICES_MAX_SYMBOLS = 15;

export const EXTERNAL_FETCH_TIMEOUT_MS = 8000;
export const PRICE_FETCH_TIMEOUT_MS = 4000;
export const CHART_RESOLVE_TIMEOUT_MS = 2000;
export const TV_SCANNER_TIMEOUT_MS = 4000;
export const TV_SCANNER_URL = "https://scanner.tradingview.com/crypto/scan";

export const SKIP_CHART_STABLECOINS = Object.freeze([
  "USDT",
  "USD",
  "USDC",
  "DAI",
  "BUSD",
  "TUSD",
  "FDUSD",
]);

export const EXCHANGE_ORDER = Object.freeze([
  Object.freeze(["BINANCE", "binance", "USDT"]),
  Object.freeze(["BYBIT", "bybit", "USDT"]),
  Object.freeze(["OKX", "okx", "USDT"]),
  Object.freeze(["BITGET", "bitget", "USDT"]),
  Object.freeze(["KUCOIN", "kucoin", "USDT"]),
  Object.freeze(["MEXC", "mexc", "USDT"]),
  Object.freeze(["GATE", "gateio", "USDT"]),
  Object.freeze(["HTX", "htx", "USDT"]),
  Object.freeze(["COINBASE", "coinbase", "USD"]),
  Object.freeze(["KRAKEN", "kraken", "USD"]),
]);

export const SPOT_PRICE_EXCHANGES = Object.freeze(["bybit", "okx", "mexc"]);

export const CHART_CHECKERS = Object.freeze({
  binance: Object.freeze({
    buildUrl(symbol) {
      return `https://data-api.binance.vision/api/v3/ticker/price?symbol=${encodeURIComponent(`${symbol}USDT`)}`;
    },
    isMatch(body) {
      return Boolean(body && typeof body === "object" && "price" in body);
    },
  }),
  bybit: Object.freeze({
    buildUrl(symbol) {
      return `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${encodeURIComponent(`${symbol}USDT`)}`;
    },
    isMatch(body) {
      return Boolean(body?.retCode === 0 && Array.isArray(body?.result?.list) && body.result.list.length > 0);
    },
  }),
  okx: Object.freeze({
    buildUrl(symbol) {
      return `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(`${symbol}-USDT`)}`;
    },
    isMatch(body) {
      return Boolean(body?.code === "0" && Array.isArray(body?.data) && body.data.length > 0);
    },
  }),
  bitget: Object.freeze({
    buildUrl(symbol) {
      return `https://api.bitget.com/api/v2/spot/market/tickers?symbol=${encodeURIComponent(`${symbol}USDT`)}`;
    },
    isMatch(body) {
      return Boolean(body?.code === "00000" && Array.isArray(body?.data) && body.data.length > 0);
    },
  }),
  kucoin: Object.freeze({
    buildUrl(symbol) {
      return `https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${encodeURIComponent(`${symbol}-USDT`)}`;
    },
    isMatch(body) {
      return Boolean(body?.code === "200000");
    },
  }),
  mexc: Object.freeze({
    buildUrl(symbol) {
      return `https://api.mexc.com/api/v3/ticker/price?symbol=${encodeURIComponent(`${symbol}USDT`)}`;
    },
    isMatch(body) {
      return Boolean(body && typeof body === "object" && "price" in body);
    },
  }),
  gateio: Object.freeze({
    buildUrl(symbol) {
      return `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${encodeURIComponent(`${symbol}_USDT`)}`;
    },
    isMatch(body) {
      return Array.isArray(body) && body.length > 0;
    },
  }),
  htx: Object.freeze({
    buildUrl(symbol) {
      return `https://api.huobi.pro/market/detail/merged?symbol=${encodeURIComponent(`${String(symbol).toLowerCase()}usdt`)}`;
    },
    isMatch(body) {
      return Boolean(body?.status === "ok" && body?.tick);
    },
  }),
  coinbase: Object.freeze({
    buildUrl(symbol) {
      return `https://api.exchange.coinbase.com/products/${encodeURIComponent(`${symbol}-USD`)}/ticker`;
    },
    isMatch(body) {
      return Boolean(body && typeof body === "object" && "price" in body);
    },
  }),
  kraken: Object.freeze({
    buildUrl(symbol) {
      const krakenBase = symbol === "BTC" ? "XBT" : symbol;
      return `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(`${krakenBase}USD`)}`;
    },
    isMatch(body) {
      return Boolean(
        body?.error &&
          Array.isArray(body.error) &&
          body.error.length === 0 &&
          body?.result &&
          Object.keys(body.result).length > 0
      );
    },
  }),
});

export const FOREX_PAIRS = Object.freeze([
  // 7 Major pairs
  Object.freeze({ symbol: "EURUSD", name: "EUR/USD", tvSymbol: "FX:EURUSD", category: "major" }),
  Object.freeze({ symbol: "GBPUSD", name: "GBP/USD", tvSymbol: "FX:GBPUSD", category: "major" }),
  Object.freeze({ symbol: "USDJPY", name: "USD/JPY", tvSymbol: "FX:USDJPY", category: "major" }),
  Object.freeze({ symbol: "USDCHF", name: "USD/CHF", tvSymbol: "FX:USDCHF", category: "major" }),
  Object.freeze({ symbol: "AUDUSD", name: "AUD/USD", tvSymbol: "FX:AUDUSD", category: "major" }),
  Object.freeze({ symbol: "USDCAD", name: "USD/CAD", tvSymbol: "FX:USDCAD", category: "major" }),
  Object.freeze({ symbol: "NZDUSD", name: "NZD/USD", tvSymbol: "FX:NZDUSD", category: "major" }),
  // 8 Cross pairs
  Object.freeze({ symbol: "EURJPY", name: "EUR/JPY", tvSymbol: "FX:EURJPY", category: "cross" }),
  Object.freeze({ symbol: "GBPJPY", name: "GBP/JPY", tvSymbol: "FX:GBPJPY", category: "cross" }),
  Object.freeze({ symbol: "EURGBP", name: "EUR/GBP", tvSymbol: "FX:EURGBP", category: "cross" }),
  Object.freeze({ symbol: "AUDJPY", name: "AUD/JPY", tvSymbol: "FX:AUDJPY", category: "cross" }),
  Object.freeze({ symbol: "EURCHF", name: "EUR/CHF", tvSymbol: "FX:EURCHF", category: "cross" }),
  Object.freeze({ symbol: "GBPCAD", name: "GBP/CAD", tvSymbol: "FX:GBPCAD", category: "cross" }),
  Object.freeze({ symbol: "AUDNZD", name: "AUD/NZD", tvSymbol: "FX:AUDNZD", category: "cross" }),
  Object.freeze({ symbol: "EURCAD", name: "EUR/CAD", tvSymbol: "FX:EURCAD", category: "cross" }),
  // 2 Metals
  Object.freeze({ symbol: "XAUUSD", name: "Gold", tvSymbol: "OANDA:XAUUSD", category: "metal" }),
  Object.freeze({ symbol: "XAGUSD", name: "Silver", tvSymbol: "OANDA:XAGUSD", category: "metal" }),
  // 12 Global Stocks
  Object.freeze({ symbol: "AAPL", name: "Apple", tvSymbol: "NASDAQ:AAPL", category: "stock" }),
  Object.freeze({ symbol: "MSFT", name: "Microsoft", tvSymbol: "NASDAQ:MSFT", category: "stock" }),
  Object.freeze({ symbol: "NVDA", name: "Nvidia", tvSymbol: "NASDAQ:NVDA", category: "stock" }),
  Object.freeze({ symbol: "AMZN", name: "Amazon", tvSymbol: "NASDAQ:AMZN", category: "stock" }),
  Object.freeze({ symbol: "GOOGL", name: "Alphabet", tvSymbol: "NASDAQ:GOOGL", category: "stock" }),
  Object.freeze({ symbol: "META", name: "Meta", tvSymbol: "NASDAQ:META", category: "stock" }),
  Object.freeze({ symbol: "TSLA", name: "Tesla", tvSymbol: "NASDAQ:TSLA", category: "stock" }),
  Object.freeze({ symbol: "NFLX", name: "Netflix", tvSymbol: "NASDAQ:NFLX", category: "stock" }),
  Object.freeze({ symbol: "AMD", name: "AMD", tvSymbol: "NASDAQ:AMD", category: "stock" }),
  Object.freeze({ symbol: "INTC", name: "Intel", tvSymbol: "NASDAQ:INTC", category: "stock" }),
  Object.freeze({ symbol: "COIN", name: "Coinbase", tvSymbol: "NASDAQ:COIN", category: "stock" }),
  Object.freeze({ symbol: "MSTR", name: "MicroStrategy", tvSymbol: "NASDAQ:MSTR", category: "stock" }),
]);

export const FOREX_YAHOO_MAP = Object.freeze({
  XAUUSD: "GC=F",
  XAGUSD: "SI=F",
  AAPL: "AAPL",
  MSFT: "MSFT",
  NVDA: "NVDA",
  AMZN: "AMZN",
  GOOGL: "GOOGL",
  META: "META",
  TSLA: "TSLA",
  NFLX: "NFLX",
  AMD: "AMD",
  INTC: "INTC",
  COIN: "COIN",
  MSTR: "MSTR",
  EURUSD: "EURUSD=X",
  GBPUSD: "GBPUSD=X",
  USDJPY: "USDJPY=X",
  USDCHF: "USDCHF=X",
  AUDUSD: "AUDUSD=X",
  USDCAD: "USDCAD=X",
  NZDUSD: "NZDUSD=X",
  EURJPY: "EURJPY=X",
  GBPJPY: "GBPJPY=X",
  EURGBP: "EURGBP=X",
  AUDJPY: "AUDJPY=X",
  EURCHF: "EURCHF=X",
  GBPCAD: "GBPCAD=X",
  AUDNZD: "AUDNZD=X",
  EURCAD: "EURCAD=X",
});

const YAHOO_METALS_AND_STOCKS_MAP = Object.freeze({
  XAUUSD: "GC=F",
  XAGUSD: "SI=F",
  AAPL: "AAPL",
  MSFT: "MSFT",
  NVDA: "NVDA",
  AMZN: "AMZN",
  GOOGL: "GOOGL",
  META: "META",
  TSLA: "TSLA",
  NFLX: "NFLX",
  AMD: "AMD",
  INTC: "INTC",
  COIN: "COIN",
  MSTR: "MSTR",
});

const ESTIMATED_CIRCULATING_SUPPLY = Object.freeze({
  BTC: 19700000,
  ETH: 120000000,
  USDT: 110000000000,
  BNB: 150000000,
  SOL: 460000000,
  USDC: 33000000000,
  XRP: 56000000000,
  DOGE: 145000000000,
  ADA: 35000000000,
  TRX: 87000000000,
  AVAX: 400000000,
  SHIB: 589000000000000,
  DOT: 1400000000,
  LINK: 620000000,
  MATIC: 9300000000,
  LTC: 75000000,
  BCH: 19700000,
  UNI: 750000000,
  ATOM: 390000000,
  XLM: 29000000000,
});

export function classifyFearGreed(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "Neutral";
  if (n <= 24) return "Extreme Fear";
  if (n <= 44) return "Fear";
  if (n <= 55) return "Neutral";
  if (n <= 75) return "Greed";
  return "Extreme Greed";
}

export function parseSpotTickerPrice(exchangeKey, body) {
  if (exchangeKey === "binance" || exchangeKey === "mexc") {
    const price = Number(body?.price);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "bybit") {
    const item = Array.isArray(body?.result?.list) ? body.result.list[0] : null;
    const price = Number(item?.lastPrice ?? item?.last_price);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "okx") {
    const item = Array.isArray(body?.data) ? body.data[0] : null;
    const price = Number(item?.last);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "kucoin") {
    const price = Number(body?.data?.price);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "gateio") {
    const item = Array.isArray(body) ? body[0] : null;
    const price = Number(item?.last ?? item?.last_price);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "bitget") {
    const item = Array.isArray(body?.data) ? body.data[0] : null;
    const price = Number(item?.lastPr);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "htx") {
    const price = Number(body?.tick?.close);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "coinbase") {
    const price = Number(body?.price);
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  if (exchangeKey === "kraken") {
    const resObj = body?.result && typeof body.result === "object" ? body.result : null;
    const firstKey = resObj ? Object.keys(resObj)[0] : null;
    const lastArr = firstKey ? resObj[firstKey]?.c : null;
    const price = Array.isArray(lastArr) ? Number(lastArr[0]) : NaN;
    return Number.isFinite(price) && price > 0 ? price : null;
  }
  return null;
}

export function sanitizeNewsTitle(rawTitle) {
  if (!rawTitle) return "";
  let title = String(rawTitle).replace(/\s+/g, " ").trim();
  if (!title) return "";

  let prev;
  do {
    prev = title;
    title = title.replace(/(\S+)(\s+\1)(?=\s|$)/gi, "$1");
  } while (title !== prev);

  do {
    prev = title;
    title = title.replace(/((?:\S+\s+){1,8}\S+)\s+\1/gi, "$1");
  } while (title !== prev);

  const len = title.length;
  if (len > 20) {
    const mid = Math.floor(len / 2);
    const firstHalf = title.substring(0, mid).trim();
    const secondHalf = title.substring(mid).trim();
    if (firstHalf === secondHalf && firstHalf.length > 8) {
      title = firstHalf;
    } else {
      const prefix = title.substring(0, 10);
      if (prefix.length === 10) {
        const secondOccurrence = title.indexOf(prefix, 5);
        if (secondOccurrence > 10 && secondOccurrence < len - 10) {
          const candidate = title.substring(0, secondOccurrence).trim();
          const remainder = title.substring(secondOccurrence).trim();
          if (candidate === remainder && candidate.length > 8) {
            title = candidate;
          }
        }
      }
    }
  }

  return title.replace(/\s+/g, " ").trim();
}

export function isValidNewsImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const s = rawUrl.trim();
  if (!s || s.length > 2048) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (s.startsWith("//")) return true;
  return false;
}

export function formatRelativeTimeFa(dateInput, nowMs = Date.now()) {
  if (dateInput === null || dateInput === undefined || dateInput === "") return "اخیراً";
  let tsMs = NaN;
  if (typeof dateInput === "number" && Number.isFinite(dateInput)) {
    tsMs = dateInput > 100000000000 ? dateInput : dateInput * 1000;
  } else {
    const str = String(dateInput).trim();
    if (/^\d+$/.test(str)) {
      const n = Number(str);
      tsMs = n > 100000000000 ? n : n * 1000;
    } else {
      tsMs = Date.parse(str);
    }
  }
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "اخیراً";
  const diffMs = Math.max(0, nowMs - tsMs);
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return "همین الان";
  if (minutes < 60) return `${minutes} دقیقه پیش`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ساعت پیش`;
  return `${Math.floor(hours / 24)} روز پیش`;
}

export function enrichMarketCoins(coins) {
  if (!Array.isArray(coins) || coins.length === 0) return coins || [];
  const needsEnrichment = coins.some((c) => !c.marketCapUsd || c.marketCapUsd === 0);
  if (!needsEnrichment) return coins;

  for (const coin of coins) {
    const estSupply = ESTIMATED_CIRCULATING_SUPPLY[coin.symbol];
    if ((!coin.marketCapUsd || coin.marketCapUsd === 0) && estSupply) {
      coin.marketCapUsd = Number(coin.priceUsd || 0) * estSupply;
      if (!coin.supply || coin.supply === 0) {
        coin.supply = estSupply;
      }
    }
  }
  return coins;
}

function buildChartValidationError(type, msg, input, ctxExtra = null) {
  const errObj = {
    type,
    loc: ["query", "symbol"],
    msg,
    input,
  };
  if (ctxExtra && typeof ctxExtra === "object") {
    errObj.ctx = ctxExtra;
  }
  return {
    status: "error",
    httpStatus: 422,
    code: "INVALID_SYMBOL",
    message: msg,
    found: false,
    symbol: null,
    exchange: null,
    tv_symbol: null,
    detail: [errObj],
  };
}

export function createMarketDataEngine({
  publicDb,
  fetchImpl = null,
  prefix = "",
  nowFn = null,
}) {
  assertPublicDbProxyEnforced(publicDb, "createMarketDataEngine");

  const p = prefix || "";
  const effectiveFetch = fetchImpl !== null ? fetchImpl : typeof fetch !== "undefined" ? fetch : null;
  const inflightMap = new Map();

  function getNowMs(overrideNowMs) {
    if (typeof overrideNowMs === "number" && Number.isFinite(overrideNowMs) && overrideNowMs > 0) {
      return Math.floor(overrideNowMs);
    }
    if (typeof nowFn === "function") {
      const val = Number(nowFn());
      if (Number.isFinite(val) && val > 0) return Math.floor(val);
    }
    return Date.now();
  }

  function singleFlight(key, fn) {
    if (inflightMap.has(key)) {
      return inflightMap.get(key);
    }
    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (inflightMap.get(key) === promise) {
          inflightMap.delete(key);
        }
      });
    inflightMap.set(key, promise);
    return promise;
  }

  // ── Persistent SQLite Cache on existing `app_content` table ───────────────
  async function readCacheEntry(cacheKey, nowMs) {
    try {
      const row = await publicDb.get(
        `SELECT sections, updated_at FROM ${p}app_content WHERE id = :id LIMIT 1`,
        { ":id": String(cacheKey) }
      );
      if (!row || typeof row.sections !== "string" || !row.sections) {
        return { hit: false, fresh: false, stale: false, data: null, savedAtMs: 0, expiresAtMs: 0 };
      }
      const env = JSON.parse(row.sections);
      if (!env || typeof env !== "object" || env.data === undefined || env.data === null) {
        return { hit: false, fresh: false, stale: false, data: null, savedAtMs: 0, expiresAtMs: 0 };
      }
      const savedAtMs = Number(env.savedAtMs || 0);
      const expiresAtMs = Number(env.expiresAtMs || 0);
      const isFresh = expiresAtMs > 0 && nowMs < expiresAtMs;
      return {
        hit: true,
        fresh: isFresh,
        stale: !isFresh,
        data: env.data,
        savedAtMs,
        expiresAtMs,
      };
    } catch {
      return { hit: false, fresh: false, stale: false, data: null, savedAtMs: 0, expiresAtMs: 0 };
    }
  }

  async function writeCacheEntry(cacheKey, data, ttlSec, nowMs) {
    const safeTtlSec = Math.max(1, Math.floor(Number(ttlSec) || 60));
    const envelope = {
      v: 1,
      savedAtMs: nowMs,
      ttlSec: safeTtlSec,
      expiresAtMs: nowMs + safeTtlSec * 1000,
      data,
    };
    const serialized = JSON.stringify(envelope);
    const updatedAtSec = Math.floor(nowMs / 1000);
    await publicDb.run(
      `INSERT INTO ${p}app_content (id, title, sections, title_en, sections_en, version, updated_at, updated_by)
       VALUES (:id, :title, :sections, :title, '[]', '1.0.0', :ts, 'market_cache')
       ON CONFLICT(id) DO UPDATE SET
         sections = excluded.sections,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      {
        ":id": String(cacheKey),
        ":title": String(cacheKey),
        ":sections": serialized,
        ":ts": updatedAtSec,
      }
    );
  }

  async function deleteCacheEntry(cacheKey) {
    try {
      await publicDb.run(`DELETE FROM ${p}app_content WHERE id = :id`, {
        ":id": String(cacheKey),
      });
    } catch {
      // Ignore cleanup errors
    }
  }

  // ── Persistent Sliding-Window Rate Limiter on `app_content` ──────────────
  async function checkAndConsumeRateLimit(bucket, actorKey, { maxRequests = 60, windowSec = 60, nowMs = null } = {}) {
    const currentMs = getNowMs(nowMs);
    const windowMs = Math.max(1, Math.floor(Number(windowSec) || 60)) * 1000;
    const limit = Math.max(1, Math.floor(Number(maxRequests) || 60));
    const rlKey = `${CACHE_KEYS.RATE_LIMIT_PREFIX}${String(bucket)}_${String(actorKey)}`;

    let timestamps = [];
    try {
      const row = await publicDb.get(
        `SELECT sections FROM ${p}app_content WHERE id = :id LIMIT 1`,
        { ":id": rlKey }
      );
      if (row && typeof row.sections === "string" && row.sections) {
        const parsed = JSON.parse(row.sections);
        if (Array.isArray(parsed?.timestamps)) {
          timestamps = parsed.timestamps.filter(
            (ts) => typeof ts === "number" && Number.isFinite(ts) && currentMs - ts < windowMs
          );
        }
      }
    } catch {
      timestamps = [];
    }

    if (timestamps.length >= limit) {
      const oldest = timestamps[0] || currentMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - currentMs) / 1000));
      return {
        allowed: false,
        remaining: 0,
        limit,
        retryAfterSec,
      };
    }

    timestamps.push(currentMs);
    const updatedAtSec = Math.floor(currentMs / 1000);
    try {
      await publicDb.run(
        `INSERT INTO ${p}app_content (id, title, sections, title_en, sections_en, version, updated_at, updated_by)
         VALUES (:id, :title, :sections, :title, '[]', '1.0.0', :ts, 'rate_limit')
         ON CONFLICT(id) DO UPDATE SET
           sections = excluded.sections,
           updated_at = excluded.updated_at`,
        {
          ":id": rlKey,
          ":title": rlKey,
          ":sections": JSON.stringify({ timestamps }),
          ":ts": updatedAtSec,
        }
      );
    } catch {
      // Fail open on rate-limit persistence errors to match worker behavior
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - timestamps.length),
      limit,
      retryAfterSec: 0,
    };
  }

  // ── Safe JSON Fetch with Timeout ─────────────────────────────────────────
  async function fetchJsonWithTimeout(url, timeoutMs = EXTERNAL_FETCH_TIMEOUT_MS, initOptions = {}) {
    if (typeof effectiveFetch !== "function") {
      return { ok: false, status: 0, body: null, networkError: true };
    }

    let signal = undefined;
    let timer = null;
    if (typeof AbortController !== "undefined" && typeof setTimeout !== "undefined") {
      const controller = new AbortController();
      signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }

    try {
      const headers = {
        Accept: "application/json",
        ...(initOptions.headers || {}),
      };
      const res = await effectiveFetch(url, {
        ...initOptions,
        headers,
        signal,
      });
      if (!res) {
        return { ok: false, status: 0, body: null, networkError: true };
      }
      const status = Number(res.status || (res.ok ? 200 : 500));
      if (!res.ok) {
        return {
          ok: false,
          status,
          body: null,
          networkError: status >= 500 || status === 429 || status === 408,
        };
      }
      if (typeof res.json !== "function") {
        return { ok: false, status, body: null, networkError: true };
      }
      const body = await res.json();
      return { ok: true, status, body, networkError: false };
    } catch {
      return { ok: false, status: 0, body: null, networkError: true };
    } finally {
      if (timer && typeof clearTimeout !== "undefined") {
        clearTimeout(timer);
      }
    }
  }

  // ── Fear & Greed (Alternative.me + SQLite cache) ─────────────────────────
  async function fetchFearGreed(nowMs) {
    const cached = await readCacheEntry(CACHE_KEYS.FEAR_GREED, nowMs);
    if (cached.fresh && cached.data && typeof cached.data.value === "number") {
      return cached.data;
    }

    const res = await fetchJsonWithTimeout(
      "https://api.alternative.me/fng/?limit=1",
      EXTERNAL_FETCH_TIMEOUT_MS
    );
    if (res.ok && Array.isArray(res.body?.data) && res.body.data.length > 0) {
      const entry = res.body.data[0];
      const val = Number(entry?.value);
      if (Number.isFinite(val) && val >= 0 && val <= 100) {
        const fg = {
          value: Math.round(val),
          classification: String(entry?.value_classification || classifyFearGreed(val)),
          source: "alternative.me",
          timestamp: entry?.timestamp ? Number(entry.timestamp) * 1000 : nowMs,
        };
        try {
          await writeCacheEntry(CACHE_KEYS.FEAR_GREED, fg, CACHE_TTLS_SEC.FEAR_GREED, nowMs);
        } catch {}
        return fg;
      }
    }

    if (cached.stale && cached.data && typeof cached.data.value === "number") {
      return { ...cached.data, _stale: true };
    }
    return null;
  }

  const hasValidGlobalOverview = (d) =>
    Boolean(d && Number(d.totalMarketCap) > 0 && Number(d.totalVolume) > 0);

  // ── Global Market Overview (CoinGecko → CoinPaprika → MEXC + Alternative.me F&G) ──
  async function getMarketOverview(options = {}) {
    const nowMs = getNowMs(options.nowMs);
    return singleFlight("market:overview:v2", async () => {
      const cached = await readCacheEntry(CACHE_KEYS.OVERVIEW, nowMs);
      if (cached.fresh && hasValidGlobalOverview(cached.data)) {
        return {
          status: "success",
          ...cached.data,
          cached: true,
          stale: false,
          timestamp: cached.savedAtMs || nowMs,
        };
      }

      const fgPromise = fetchFearGreed(nowMs);
      let stats = null;

      // Provider 1: CoinGecko Global
      if (!stats) {
        const cgRes = await fetchJsonWithTimeout(
          "https://api.coingecko.com/api/v3/global",
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        if (cgRes.ok && cgRes.body?.data) {
          const d = cgRes.body.data;
          const totalMarketCap = Number(d.total_market_cap?.usd) || 0;
          const totalVolume = Number(d.total_volume?.usd) || 0;
          const btcDominance = Number(d.market_cap_percentage?.btc) || 0;
          const ethDominance = Number(d.market_cap_percentage?.eth) || 0;
          if (totalMarketCap > 0 || totalVolume > 0) {
            stats = {
              totalMarketCap,
              totalVolume,
              btcDominance,
              ethDominance,
              source: "coingecko",
            };
          }
        }
      }

      // Provider 2: CoinPaprika Global
      if (!stats) {
        const cpRes = await fetchJsonWithTimeout(
          "https://api.coinpaprika.com/v1/global",
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        if (cpRes.ok && cpRes.body && typeof cpRes.body === "object") {
          const totalMarketCap = Number(cpRes.body.market_cap_usd) || 0;
          const totalVolume = Number(cpRes.body.volume_24h_usd) || 0;
          const btcDominance = Number(cpRes.body.bitcoin_dominance_percentage) || 0;
          if (totalMarketCap > 0 || totalVolume > 0) {
            stats = {
              totalMarketCap,
              totalVolume,
              btcDominance,
              ethDominance: 0,
              source: "coinpaprika",
            };
          }
        }
      }

      // Provider 3: MEXC Ticker Estimate (computed from live MEXC tickers)
      if (!stats) {
        const mexcRes = await fetchJsonWithTimeout(
          "https://api.mexc.com/api/v3/ticker/24hr",
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        if (mexcRes.ok && Array.isArray(mexcRes.body) && mexcRes.body.length > 0) {
          let totalVolume = 0;
          let btcPrice = 0;
          for (const t of mexcRes.body) {
            const sym = String(t?.symbol || "");
            if (sym.endsWith("USDT")) {
              totalVolume += Number(t.quoteVolume) || 0;
              if (sym === "BTCUSDT") {
                btcPrice = Number(t.lastPrice) || 0;
              }
            }
          }
          if (btcPrice > 0 || totalVolume > 0) {
            const btcMarketCap = btcPrice * ESTIMATED_CIRCULATING_SUPPLY.BTC;
            const typicalDom = 0.52;
            const estimatedTotalMcap = btcPrice > 0 ? btcMarketCap / typicalDom : 0;
            stats = {
              totalMarketCap: estimatedTotalMcap,
              totalVolume,
              btcDominance: btcPrice > 0 ? typicalDom * 100 : 0,
              ethDominance: 0,
              source: "mexc-estimated",
            };
          }
        }
      }

      const fg = await fgPromise;
      const fgIsStale = Boolean(fg && fg._stale);
      const hasValidStats = hasValidGlobalOverview(stats);
      const hasStaleOverview = Boolean(cached.stale && hasValidGlobalOverview(cached.data));

      // If all global market providers failed (or returned incomplete zeroed global metrics)
      // and we have a stale cached valid overview, serve the stale valid overview instead of
      // overwriting it with zeroed global stats.
      if (!hasValidStats && hasStaleOverview) {
        const stalePayload = {
          ...cached.data,
          ...(fg && !fgIsStale
            ? {
                fearGreedValue: fg.value,
                fearGreedClassification: fg.classification,
                fearGreedSource: fg.source,
                fearGreedTimestamp: fg.timestamp,
              }
            : {}),
        };
        return {
          status: "success",
          ...stalePayload,
          cached: true,
          stale: true,
          timestamp: cached.savedAtMs || nowMs,
        };
      }

      if (hasValidStats) {
        if (fg) {
          stats.fearGreedValue = fg.value;
          stats.fearGreedClassification = fg.classification;
          stats.fearGreedSource = fg.source;
          stats.fearGreedTimestamp = fg.timestamp;
        }
        try {
          await writeCacheEntry(CACHE_KEYS.OVERVIEW, stats, CACHE_TTLS_SEC.OVERVIEW, nowMs);
        } catch {}
        return {
          status: "success",
          ...stats,
          cached: false,
          stale: false,
          timestamp: nowMs,
        };
      }

      // All global providers failed (or returned zero totalMarketCap/totalVolume), no stale overview exists,
      // and live/fresh Alternative.me Fear & Greed succeeded:
      // Return partial response WITHOUT poisoning the 900s primary Overview cache
      // (Fear & Greed itself remains cached independently in CACHE_KEYS.FEAR_GREED).
      if (fg && !fgIsStale) {
        const partialPayload = {
          ...(stats || {
            totalMarketCap: 0,
            totalVolume: 0,
            btcDominance: 0,
            ethDominance: 0,
            source: "alternative.me",
          }),
          fearGreedValue: fg.value,
          fearGreedClassification: fg.classification,
          fearGreedSource: fg.source,
          fearGreedTimestamp: fg.timestamp,
        };
        return {
          status: "success",
          ...partialPayload,
          cached: false,
          stale: false,
          partial: true,
          timestamp: nowMs,
        };
      }

      if (stats && (Number(stats.totalMarketCap) > 0 || Number(stats.totalVolume) > 0)) {
        return {
          status: "success",
          ...stats,
          ...(fg
            ? {
                fearGreedValue: fg.value,
                fearGreedClassification: fg.classification,
                fearGreedSource: fg.source,
                fearGreedTimestamp: fg.timestamp,
              }
            : {}),
          cached: false,
          stale: false,
          partial: true,
          timestamp: nowMs,
        };
      }

      return {
        status: "error",
        httpStatus: 503,
        code: "MARKET_OVERVIEW_UNAVAILABLE",
        message: "Market overview data sources failed",
      };
    });
  }

  async function resolveGlobalSnapshotForMarket(nowMs) {
    try {
      const ov = await getMarketOverview({ nowMs });
      if (ov && ov.status === "success") {
        const { status: _s, cached: _c, stale: _st, timestamp: _ts, ...globalFields } = ov;
        return globalFields;
      }
    } catch {}
    return null;
  }

  // ── Top-200 Market List (CoinGecko → CoinCap → Binance Futures → MEXC) ───
  async function getMarketList(options = {}) {
    const nowMs = getNowMs(options.nowMs);
    return singleFlight("market:data:v3", async () => {
      const cached = await readCacheEntry(CACHE_KEYS.MARKET, nowMs);
      if (cached.fresh && Array.isArray(cached.data) && cached.data.length > 0) {
        const globalData = await resolveGlobalSnapshotForMarket(nowMs);
        return {
          status: "success",
          data: cached.data,
          cached: true,
          stale: false,
          global: globalData,
          dataSource: "cache",
          timestamp: cached.savedAtMs || nowMs,
        };
      }

      const globalPromise = resolveGlobalSnapshotForMarket(nowMs);

      // Provider 1: CoinGecko (Top 200)
      {
        const cgRes = await fetchJsonWithTimeout(
          `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${MARKET_FETCH_LIMIT}&page=1&sparkline=false`,
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        if (cgRes.ok && Array.isArray(cgRes.body) && cgRes.body.length > 0) {
          const data = cgRes.body
            .filter((item) => item && typeof item === "object")
            .slice(0, MARKET_FETCH_LIMIT)
            .map((item, index) => ({
              symbol: String(item.symbol || "").toUpperCase(),
              name: String(item.name || ""),
              rank: Number(item.market_cap_rank) || index + 1,
              priceUsd: Number(item.current_price) || 0,
              changePercent24Hr: Number(item.price_change_percentage_24h) || 0,
              volumeUsd24Hr: Number(item.total_volume) || 0,
              marketCapUsd: Number(item.market_cap) || 0,
              supply: Number(item.circulating_supply) || 0,
              image: String(item.image || ""),
            }))
            .filter((c) => c.symbol.length > 0 && Math.abs(c.changePercent24Hr) < 1000);

          if (data.length > 0) {
            const globalData = await globalPromise;
            try {
              await writeCacheEntry(CACHE_KEYS.MARKET, data, CACHE_TTLS_SEC.MARKET, nowMs);
            } catch {}
            return {
              status: "success",
              data,
              cached: false,
              stale: false,
              global: globalData,
              dataSource: "coingecko",
              timestamp: nowMs,
            };
          }
        }
      }

      // Provider 2: CoinCap (enriched)
      {
        const ccRes = await fetchJsonWithTimeout(
          `https://api.coincap.io/v2/assets?limit=${MARKET_FETCH_LIMIT}`,
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        const assets = ccRes.ok ? (ccRes.body?.data || (Array.isArray(ccRes.body) ? ccRes.body : null)) : null;
        if (Array.isArray(assets) && assets.length > 0) {
          const mapped = assets
            .filter((item) => item && typeof item === "object")
            .slice(0, MARKET_FETCH_LIMIT)
            .map((item, idx) => {
              const sym = String(item.symbol || "").toUpperCase();
              return {
                symbol: sym,
                name: String(item.name || sym),
                rank: parseInt(item.rank, 10) || idx + 1,
                priceUsd: parseFloat(item.priceUsd) || 0,
                changePercent24Hr: (parseFloat(item.changePercent24Hr) || 0) * 100,
                volumeUsd24Hr: parseFloat(item.volumeUsd24Hr) || 0,
                marketCapUsd: parseFloat(item.marketCapUsd) || 0,
                supply: parseFloat(item.supply) || 0,
                image: `https://assets.coincap.io/assets/icons/${sym.toLowerCase()}@2x.png`,
              };
            })
            .filter((c) => c.symbol.length > 0 && Math.abs(c.changePercent24Hr) < 1000);

          if (mapped.length > 0) {
            const enriched = enrichMarketCoins(mapped);
            const globalData = await globalPromise;
            try {
              await writeCacheEntry(CACHE_KEYS.MARKET, enriched, CACHE_TTLS_SEC.MARKET, nowMs);
            } catch {}
            return {
              status: "success",
              data: enriched,
              cached: false,
              stale: false,
              global: globalData,
              dataSource: "coincap+cmc",
              timestamp: nowMs,
            };
          }
        }
      }

      // Provider 3: Binance Futures (enriched)
      {
        const bnRes = await fetchJsonWithTimeout(
          "https://fapi.binance.com/fapi/v1/ticker/24hr",
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        if (bnRes.ok && Array.isArray(bnRes.body) && bnRes.body.length > 0) {
          const usdtPairs = bnRes.body
            .filter((item) => String(item?.symbol || "").endsWith("USDT") && parseFloat(item.quoteVolume) > 0)
            .sort((a, b) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume))
            .slice(0, MARKET_FETCH_LIMIT);

          if (usdtPairs.length > 0) {
            const mapped = usdtPairs
              .map((item, index) => {
                const sym = String(item.symbol).replace(/USDT$/, "").toUpperCase();
                return {
                  symbol: sym,
                  name: sym,
                  rank: index + 1,
                  priceUsd: parseFloat(item.lastPrice) || 0,
                  changePercent24Hr: parseFloat(item.priceChangePercent) || 0,
                  volumeUsd24Hr: parseFloat(item.quoteVolume) || 0,
                  marketCapUsd: 0,
                  supply: 0,
                  image: `https://assets.coincap.io/assets/icons/${sym.toLowerCase()}@2x.png`,
                };
              })
              .filter((c) => c.symbol.length > 0 && Math.abs(c.changePercent24Hr) < 1000);

            if (mapped.length > 0) {
              const enriched = enrichMarketCoins(mapped);
              const globalData = await globalPromise;
              try {
                await writeCacheEntry(CACHE_KEYS.MARKET, enriched, CACHE_TTLS_SEC.MARKET, nowMs);
              } catch {}
              return {
                status: "success",
                data: enriched,
                cached: false,
                stale: false,
                global: globalData,
                dataSource: "binance+cmc",
                timestamp: nowMs,
              };
            }
          }
        }
      }

      // Provider 4: MEXC (enriched)
      {
        const mexcRes = await fetchJsonWithTimeout(
          "https://api.mexc.com/api/v3/ticker/24hr",
          EXTERNAL_FETCH_TIMEOUT_MS
        );
        if (mexcRes.ok && Array.isArray(mexcRes.body) && mexcRes.body.length > 0) {
          const usdtPairs = mexcRes.body
            .filter((item) => String(item?.symbol || "").endsWith("USDT") && parseFloat(item.quoteVolume) > 0)
            .sort((a, b) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume))
            .slice(0, MARKET_FETCH_LIMIT);

          if (usdtPairs.length > 0) {
            const mapped = usdtPairs
              .map((item, index) => {
                const sym = String(item.symbol).replace(/USDT$/, "").toUpperCase();
                return {
                  symbol: sym,
                  name: sym,
                  rank: index + 1,
                  priceUsd: parseFloat(item.lastPrice) || 0,
                  changePercent24Hr: (parseFloat(item.priceChangePercent) || 0) * 100,
                  volumeUsd24Hr: parseFloat(item.quoteVolume) || 0,
                  marketCapUsd: 0,
                  supply: 0,
                  image: `https://assets.coincap.io/assets/icons/${sym.toLowerCase()}@2x.png`,
                };
              })
              .filter((c) => c.symbol.length > 0 && Math.abs(c.changePercent24Hr) < 1000);

            if (mapped.length > 0) {
              const enriched = enrichMarketCoins(mapped);
              const globalData = await globalPromise;
              try {
                await writeCacheEntry(CACHE_KEYS.MARKET, enriched, CACHE_TTLS_SEC.MARKET, nowMs);
              } catch {}
              return {
                status: "success",
                data: enriched,
                cached: false,
                stale: false,
                global: globalData,
                dataSource: "mexc+cmc",
                timestamp: nowMs,
              };
            }
          }
        }
      }

      // Stale-while-error fallback ONLY if genuine SQLite cache exists
      if (cached.stale && Array.isArray(cached.data) && cached.data.length > 0) {
        const globalData = await globalPromise;
        return {
          status: "success",
          data: cached.data,
          cached: true,
          stale: true,
          global: globalData,
          dataSource: "stale_cache",
          timestamp: cached.savedAtMs || nowMs,
        };
      }

      return {
        status: "error",
        httpStatus: 503,
        code: "MARKET_DATA_UNAVAILABLE",
        message: "All market data sources failed",
      };
    });
  }

  // ── Live Spot Price Fetch (`fetchSpotPriceUsd`) ──────────────────────────
  async function fetchSpotTickerPrice(exchangeKey, symbol) {
    const checker = CHART_CHECKERS[exchangeKey];
    if (!checker) return null;
    const { ok, body } = await fetchJsonWithTimeout(checker.buildUrl(symbol), PRICE_FETCH_TIMEOUT_MS);
    if (!ok || !checker.isMatch(body)) return null;
    return parseSpotTickerPrice(exchangeKey, body);
  }

  async function fetchSpotPriceUsd(rawSymbol, options = {}) {
    const nowMs = getNowMs(options.nowMs);
    const cleaned = String(rawSymbol || "").trim().toUpperCase();
    if (!cleaned || cleaned.length > 16) return null;

    const compact = cleaned.replace(/\//g, "");
    const yahooSym = FOREX_YAHOO_MAP[cleaned] || FOREX_YAHOO_MAP[compact] || null;
    if (yahooSym) {
      const res = await fetchJsonWithTimeout(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1d&range=5d`,
        5000,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
            Accept: "application/json",
          },
        }
      );
      if (res.ok) {
        const meta = res.body?.chart?.result?.[0]?.meta || {};
        const price = Number(meta.regularMarketPrice) || 0;
        if (price > 0) {
          return { price, exchange: "yahoo", provider: "yahoo_finance", cached: false };
        }
      }
      return null;
    }

    if (!/^[A-Z0-9]+$/.test(cleaned)) {
      return null;
    }

    const priceCacheKey = `${CACHE_KEYS.PRICE_EXCHANGE_PREFIX}${cleaned}`;
    const noCache = Boolean(options.noCache);

    if (!noCache) {
      const cachedEx = await readCacheEntry(priceCacheKey, nowMs);
      if (cachedEx.fresh && typeof cachedEx.data === "string" && CHART_CHECKERS[cachedEx.data]) {
        const fastPrice = await fetchSpotTickerPrice(cachedEx.data, cleaned);
        if (fastPrice !== null) {
          return { price: fastPrice, exchange: cachedEx.data, cached: true };
        }
        await deleteCacheEntry(priceCacheKey);
      }
    }

    const results = await Promise.allSettled(
      SPOT_PRICE_EXCHANGES.map(async (exchangeKey) => {
        const price = await fetchSpotTickerPrice(exchangeKey, cleaned);
        return { exchangeKey, price };
      })
    );

    for (let i = 0; i < SPOT_PRICE_EXCHANGES.length; i++) {
      const r = results[i];
      if (r && r.status === "fulfilled" && r.value.price !== null) {
        const exchangeKey = r.value.exchangeKey;
        if (!noCache) {
          try {
            await writeCacheEntry(priceCacheKey, exchangeKey, CACHE_TTLS_SEC.PRICE_EXCHANGE, nowMs);
          } catch {}
        }
        return { price: r.value.price, exchange: exchangeKey, cached: false };
      }
    }

    return null;
  }

  async function getMarketPrices(symbolsInput = "", options = {}) {
    const nowMs = getNowMs(options.nowMs);
    const rawStr = String(symbolsInput || "").toUpperCase().trim();
    if (!rawStr) {
      return {
        status: "success",
        prices: {},
        timestamp: nowMs,
      };
    }

    const seen = new Set();
    const symbols = [];
    for (const part of rawStr.split(",")) {
      const sym = part.trim();
      if (!sym || seen.has(sym)) continue;
      seen.add(sym);
      symbols.push(sym);
      if (symbols.length >= MARKET_PRICES_MAX_SYMBOLS) break;
    }

    const results = await Promise.allSettled(
      symbols.map(async (sym) => {
        const info = await fetchSpotPriceUsd(sym, { nowMs, noCache: options.noCache });
        return {
          symbol: sym,
          price: info?.price ?? null,
          exchange: info?.exchange ?? null,
        };
      })
    );

    const prices = {};
    for (const r of results) {
      if (r.status === "fulfilled" && r.value.price !== null && r.value.price > 0) {
        prices[r.value.symbol] = {
          price: r.value.price,
          exchange: r.value.exchange,
        };
      }
    }

    return {
      status: "success",
      prices,
      timestamp: nowMs,
    };
  }

  async function getSingleMarketPrice(rawSymbol, options = {}) {
    const nowMs = getNowMs(options.nowMs);
    const symbol = String(rawSymbol ?? "").trim().toUpperCase();
    if (!symbol) {
      return {
        status: "error",
        httpStatus: 422,
        code: "MISSING_SYMBOL",
        message: "Missing symbol",
      };
    }
    if (symbol.length > 16 || !/^[A-Z0-9/_-]+$/.test(symbol)) {
      return {
        status: "error",
        httpStatus: 404,
        code: "PRICE_NOT_AVAILABLE",
        message: "Price not available",
      };
    }

    const info = await fetchSpotPriceUsd(symbol, { nowMs, noCache: options.noCache });
    if (!info || !info.price) {
      return {
        status: "error",
        httpStatus: 404,
        code: "PRICE_NOT_AVAILABLE",
        message: "Price not available",
      };
    }

    return {
      status: "success",
      symbol,
      price: info.price,
      exchange: info.exchange,
      timestamp: nowMs,
    };
  }

  // ── Full MEXC Market Search (5-min SQLite cache, quoteVolume DESC, max 30) ──
  async function searchMarketCoins(rawQuery = "", options = {}) {
    const nowMs = getNowMs(options.nowMs);
    const query = String(rawQuery || "").toLowerCase().trim();
    if (!query || query.length < 1) {
      return {
        status: "success",
        results: [],
        total_index: 0,
        cached: false,
      };
    }

    const indexResult = await singleFlight("market:search:mexc:v2", async () => {
      const cached = await readCacheEntry(CACHE_KEYS.SEARCH_MEXC, nowMs);
      if (cached.fresh && Array.isArray(cached.data) && cached.data.length > 0) {
        return { list: cached.data, cached: true, stale: false };
      }

      const mexcRes = await fetchJsonWithTimeout(
        "https://api.mexc.com/api/v3/ticker/24hr",
        EXTERNAL_FETCH_TIMEOUT_MS
      );
      if (mexcRes.ok && Array.isArray(mexcRes.body) && mexcRes.body.length > 0) {
        const list = mexcRes.body
          .filter((item) => {
            const sym = String(item?.symbol || "");
            return sym.endsWith("USDT") && sym.length > 4;
          })
          .map((item) => {
            const sym = String(item.symbol || "").replace(/USDT$/, "").toUpperCase();
            const price = parseFloat(item.lastPrice) || 0;
            const volume = parseFloat(item.quoteVolume) || 0;
            const changePercent = (parseFloat(item.priceChangePercent) || 0) * 100;
            return {
              symbol: sym,
              name: sym,
              rank: 0,
              priceUsd: price,
              volume,
              changePercent24Hr: changePercent,
              highPrice: parseFloat(item.highPrice) || 0,
              lowPrice: parseFloat(item.lowPrice) || 0,
            };
          })
          .filter((c) => c.symbol.length >= 2 && c.priceUsd > 0)
          .sort((a, b) => b.volume - a.volume);

        if (list.length > 0) {
          try {
            await writeCacheEntry(CACHE_KEYS.SEARCH_MEXC, list, CACHE_TTLS_SEC.SEARCH_MEXC, nowMs);
          } catch {}
          return { list, cached: false, stale: false };
        }
      }

      if (cached.stale && Array.isArray(cached.data) && cached.data.length > 0) {
        return { list: cached.data, cached: true, stale: true };
      }

      return { list: [], cached: false, stale: false };
    });

    const results = indexResult.list
      .filter(
        (c) =>
          String(c.symbol || "").toLowerCase().includes(query) ||
          String(c.name || "").toLowerCase().includes(query)
      )
      .slice(0, MARKET_SEARCH_MAX_RESULTS);

    return {
      status: "success",
      results,
      total_index: indexResult.list.length,
      cached: indexResult.cached,
      ...(indexResult.stale ? { stale: true } : {}),
    };
  }

  // ── Forex / Metals / Global Stocks (29 instruments, Frankfurter + Yahoo) ──
  async function getForexPairs(options = {}) {
    const nowMs = getNowMs(options.nowMs);
    const skipCache = options.skipCache === true;

    return singleFlight("forex:data:v2", async () => {
      const cached = await readCacheEntry(CACHE_KEYS.FOREX, nowMs);
      if (!skipCache && cached.fresh && Array.isArray(cached.data) && cached.data.length > 0) {
        return {
          status: "success",
          data: cached.data,
          cached: true,
          stale: false,
        };
      }

      const yahooQuote = async (yahooSym) => {
        const res = await fetchJsonWithTimeout(
          `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1d&range=5d`,
          EXTERNAL_FETCH_TIMEOUT_MS,
          {
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
              Accept: "application/json",
            },
          }
        );
        if (!res.ok) return null;
        const meta = res.body?.chart?.result?.[0]?.meta || {};
        const price = Number(meta.regularMarketPrice) || 0;
        const prev = Number(meta.chartPreviousClose ?? meta.previousClose) || 0;
        return price > 0 ? { price, prev } : null;
      };

      const yahooExtraPromise = Promise.all(
        Object.entries(YAHOO_METALS_AND_STOCKS_MAP).map(async ([sym, yahooSym]) => {
          const q = await yahooQuote(yahooSym);
          return { sym, price: q?.price || 0, prev: q?.prev || 0 };
        })
      )
        .then((rows) => {
          const map = {};
          for (const r of rows) {
            if (r.price > 0) map[r.sym] = r;
          }
          return map;
        })
        .catch(() => ({}));

      const endISO = new Date(nowMs).toISOString().slice(0, 10);
      const startISO = new Date(nowMs - 7 * 86400000).toISOString().slice(0, 10);
      const histPromise = fetchJsonWithTimeout(
        `https://api.frankfurter.app/${startISO}..${endISO}?from=USD`,
        EXTERNAL_FETCH_TIMEOUT_MS,
        { redirect: "follow" }
      )
        .then((res) => {
          if (!res.ok || !res.body?.rates) return null;
          const dates = Object.keys(res.body.rates).sort();
          if (dates.length < 2) return null;
          return {
            prev: res.body.rates[dates[dates.length - 2]],
            last: res.body.rates[dates[dates.length - 1]],
          };
        })
        .catch(() => null);

      const latestRes = await fetchJsonWithTimeout(
        "https://api.frankfurter.app/latest?from=USD",
        EXTERNAL_FETCH_TIMEOUT_MS,
        { redirect: "follow" }
      );

      if (latestRes.ok && latestRes.body?.rates && typeof latestRes.body.rates === "object") {
        const rates = latestRes.body.rates;
        const [histRates, extraData] = await Promise.all([histPromise, yahooExtraPromise]);

        const priceFromRates = (r, pair) => {
          const base = pair.symbol.slice(0, 3);
          const quote = pair.symbol.slice(3, 6);
          if (base === "USD") return Number(r[quote]) || 0;
          if (quote === "USD") {
            const b = Number(r[base]) || 0;
            return b > 0 ? 1 / b : 0;
          }
          const b = Number(r[base]) || 0;
          const q = Number(r[quote]) || 0;
          return b > 0 && q > 0 ? q / b : 0;
        };

        const data = FOREX_PAIRS.map((pair) => {
          let price = 0;
          let change = 0;

          if (pair.category === "metal" || pair.category === "stock") {
            const yd = extraData[pair.symbol];
            if (yd && yd.price > 0) {
              price = yd.price;
              if (yd.prev > 0) {
                change = ((price - yd.prev) / yd.prev) * 100;
              }
            }
            return {
              symbol: pair.symbol,
              name: pair.name,
              tvSymbol: pair.tvSymbol,
              category: pair.category,
              price,
              change: Math.round(change * 100) / 100,
              isForex: true,
            };
          }

          price = priceFromRates(rates, pair);
          const prevObj = histRates?.prev || null;
          const prevPrice = prevObj ? priceFromRates(prevObj, pair) : 0;
          if (prevPrice > 0 && price > 0) {
            change = ((price - prevPrice) / prevPrice) * 100;
          }
          return {
            symbol: pair.symbol,
            name: pair.name,
            tvSymbol: pair.tvSymbol,
            category: pair.category,
            price,
            change: Math.round(change * 100) / 100,
            isForex: true,
          };
        });

        try {
          await writeCacheEntry(CACHE_KEYS.FOREX, data, CACHE_TTLS_SEC.FOREX, nowMs);
        } catch {}

        return {
          status: "success",
          data,
          cached: false,
          stale: false,
        };
      }

      // Stale-while-error fallback if genuine cached data exists
      if (cached.stale && Array.isArray(cached.data) && cached.data.length > 0) {
        return {
          status: "success",
          data: cached.data,
          cached: true,
          stale: true,
        };
      }

      // Exact original Worker contract when all providers fail & no cache:
      // return the 29 instruments with price: 0, change: 0 (no fabricated prices).
      const zeroFallback = FOREX_PAIRS.map((pair) => ({
        symbol: pair.symbol,
        name: pair.name,
        tvSymbol: pair.tvSymbol,
        category: pair.category,
        price: 0,
        change: 0,
        isForex: true,
      }));

      return {
        status: "success",
        data: zeroFallback,
        cached: false,
        stale: false,
      };
    });
  }

  // ── Chart Symbol Resolver (TradingView Scanner + 10-Exchange Fallback) ───
  async function resolveViaTradingViewScanner(candidates) {
    if (!candidates || candidates.length === 0) {
      return { match: null, networkError: false };
    }
    const res = await fetchJsonWithTimeout(TV_SCANNER_URL, TV_SCANNER_TIMEOUT_MS, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        symbols: { tickers: candidates },
        columns: ["name", "close"],
      }),
    });
    if (!res.ok) {
      return { match: null, networkError: true };
    }
    const foundSet = new Set((res.body?.data || []).map((r) => r?.s).filter(Boolean));
    for (const candidate of candidates) {
      if (foundSet.has(candidate)) {
        return { match: candidate, networkError: false };
      }
    }
    return { match: null, networkError: false };
  }

  async function probeExchangeSymbol(exchangeKey, symbol) {
    const checker = CHART_CHECKERS[exchangeKey];
    if (!checker) return { matched: false, networkError: false };
    const res = await fetchJsonWithTimeout(checker.buildUrl(symbol), CHART_RESOLVE_TIMEOUT_MS);
    if (!res.ok) {
      return { matched: false, networkError: res.networkError };
    }
    return { matched: Boolean(checker.isMatch(res.body)), networkError: false };
  }

  async function resolveChartSymbol(rawSymbol, options = {}) {
    const nowMs = getNowMs(options.nowMs);

    if (rawSymbol === null || rawSymbol === undefined) {
      return buildChartValidationError("missing", "Field required", null);
    }

    const rawStr = String(rawSymbol);
    if (rawStr.length < 1) {
      return buildChartValidationError(
        "string_too_short",
        "String should have at least 1 character",
        rawStr,
        { min_length: 1 }
      );
    }
    if (rawStr.length > 16) {
      return buildChartValidationError(
        "string_too_long",
        "String should have at most 16 characters",
        rawStr,
        { max_length: 16 }
      );
    }

    const trimmed = rawStr.trim();
    if (!trimmed) {
      return buildChartValidationError(
        "string_too_short",
        "String should have at least 1 character",
        rawStr,
        { min_length: 1 }
      );
    }
    if (!/^[A-Za-z0-9/_-]+$/.test(trimmed)) {
      return buildChartValidationError("invalid_symbol", "Invalid chart symbol characters", rawStr);
    }

    const normalizedSymbol = trimmed.toUpperCase();

    if (SKIP_CHART_STABLECOINS.includes(normalizedSymbol)) {
      return {
        status: "success",
        found: false,
        symbol: normalizedSymbol,
        exchange: null,
        tv_symbol: null,
        cached: false,
      };
    }

    const cacheKey = `${CACHE_KEYS.CHART_PREFIX}${normalizedSymbol}`;
    const cached = await readCacheEntry(cacheKey, nowMs);
    if (cached.fresh && cached.data && typeof cached.data.found === "boolean") {
      return {
        status: "success",
        ...cached.data,
        cached: true,
      };
    }

    return singleFlight(`chart:resolve:${normalizedSymbol}`, async () => {
      const candidates = EXCHANGE_ORDER.map(
        ([tvName, _key, suffix]) => `${tvName}:${normalizedSymbol}${suffix}`
      );

      // Primary: TradingView Crypto Scanner (batch)
      const scanner = await resolveViaTradingViewScanner(candidates);
      if (scanner.match) {
        const [tvExchange] = scanner.match.split(":");
        const matchRow = EXCHANGE_ORDER.find(([tvName]) => tvName === tvExchange);
        const result = {
          found: true,
          symbol: normalizedSymbol,
          exchange: matchRow ? matchRow[1] : tvExchange.toLowerCase(),
          tv_symbol: scanner.match,
          cached: false,
        };
        try {
          await writeCacheEntry(cacheKey, result, CACHE_TTLS_SEC.CHART_POSITIVE, nowMs);
        } catch {}
        return {
          status: "success",
          ...result,
        };
      }

      // Fallback: Sequential real per-exchange CHART_CHECKERS in strict EXCHANGE_ORDER
      let anyCleanExchangeResponse = false;
      let anyExchangeNetworkError = false;
      for (const [tvName, key, suffix] of EXCHANGE_ORDER) {
        const probe = await probeExchangeSymbol(key, normalizedSymbol);
        if (probe.matched) {
          const result = {
            found: true,
            symbol: normalizedSymbol,
            exchange: key,
            tv_symbol: `${tvName}:${normalizedSymbol}${suffix}`,
            cached: false,
          };
          try {
            await writeCacheEntry(cacheKey, result, CACHE_TTLS_SEC.CHART_POSITIVE, nowMs);
          } catch {}
          return {
            status: "success",
            ...result,
          };
        }
        if (probe.networkError) {
          anyExchangeNetworkError = true;
        } else {
          anyCleanExchangeResponse = true;
        }
      }

      // If BOTH TradingView scanner failed transiently AND no exchange answered cleanly,
      // signal transient error and do NOT poison negative cache.
      if (scanner.networkError && !anyCleanExchangeResponse && anyExchangeNetworkError) {
        return {
          status: "success",
          found: false,
          transient: true,
          symbol: normalizedSymbol,
          exchange: null,
          tv_symbol: null,
          cached: false,
        };
      }

      // Confirmed not found on any exchange → cache negative result for 5 minutes
      const notFound = {
        found: false,
        symbol: normalizedSymbol,
        exchange: null,
        tv_symbol: null,
        cached: false,
      };
      try {
        await writeCacheEntry(cacheKey, notFound, CACHE_TTLS_SEC.CHART_NEGATIVE, nowMs);
      } catch {}
      return {
        status: "success",
        ...notFound,
      };
    });
  }

  return Object.freeze({
    readCacheEntry,
    writeCacheEntry,
    deleteCacheEntry,
    checkAndConsumeRateLimit,
    getMarketList,
    getMarketOverview,
    fetchSpotPriceUsd,
    getMarketPrices,
    getSingleMarketPrice,
    searchMarketCoins,
    getForexPairs,
    resolveChartSymbol,
  });
}
