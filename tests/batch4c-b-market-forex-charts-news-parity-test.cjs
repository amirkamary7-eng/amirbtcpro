"use strict";

/**
 * Batch 4C-B — Market / Forex / Charts / Farsi News Full-Fidelity Parity Suite
 *
 * Verifies end-to-end parity across:
 *   - tgcloud/lib/market-data-engine.js
 *   - tgcloud/lib/cloudflare-bridge.js
 *   - tgcloud/lib/core-endpoints.js
 *   - tgcloud/lib/router.js (Zone 3 enforcement for GET /api/market/prices)
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TEST_BOT_TOKEN = "123456789:AAH_batch4cb_market_parity_test_bot_token";
const TEST_S2S_SECRET = "batch4cb-s2s-secret-0123456789abcdef0123456789abcdef0123456789ab";

let _hooksRegistered = false;
function ensureSdkHooks() {
  if (_hooksRegistered) return;
  _hooksRegistered = true;
  mod.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "sdk/db" ||
        specifier === "sdk/api" ||
        specifier === "sdk/fetch" ||
        specifier === "sdk"
      ) {
        return { url: `virtual:${specifier}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual:sdk/db") {
        return {
          format: "module",
          shortCircuit: true,
          source: "export const db = new Proxy({}, { get(_, prop) { const t = globalThis.__TEST_SDK_DB__ || {}; return typeof t[prop] === 'function' ? t[prop].bind(t) : t[prop]; } }); export default db;",
        };
      }
      if (url === "virtual:sdk/fetch") {
        return {
          format: "module",
          shortCircuit: true,
          source: "export async function fetch(...args) { const fn = globalThis.__TEST_SDK_FETCH__ || globalThis.fetch; return await fn(...args); } export default fetch;",
        };
      }
      if (url === "virtual:sdk/api") {
        return { format: "module", shortCircuit: true, source: "export const api = {}; export default api;" };
      }
      if (url === "virtual:sdk") {
        return { format: "module", shortCircuit: true, source: "export default {};" };
      }
      if (url.startsWith("file://") && (url.includes("/tgcloud/") || url.includes("/src/")) && url.endsWith(".js")) {
        return { format: "module", shortCircuit: true, source: fs.readFileSync(new URL(url), "utf8") };
      }
      return nextLoad(url, context);
    },
  });
}

function createSqliteSdkAdapter(sqlite) {
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return {
    async exec(sql) {
      sqlite.exec(sql);
      return { ok: true };
    },
    async run(sql, params = {}) {
      const stmt = sqlite.prepare(sql);
      const res = stmt.run(params);
      return {
        rowsAffected: Number(res.changes || 0),
        lastInsertRowid: Number(res.lastInsertRowid || 0),
      };
    },
    async get(sql, params = {}) {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(params);
      return row === undefined ? null : row;
    },
    async all(sql, params = {}) {
      const stmt = sqlite.prepare(sql);
      return stmt.all(params) || [];
    },
  };
}

function jsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async json() {
      return body;
    },
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

async function setupHarness({
  fetchImpl = async () => jsonResponse({ error: "unmocked" }, 503),
  nowMs = null,
  s2sSecret = TEST_S2S_SECRET,
  botToken = TEST_BOT_TOKEN,
} = {}) {
  ensureSdkHooks();
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const securityMod = await import("../tgcloud/lib/security-boundary.js");
  const engineMod = await import("../tgcloud/lib/market-data-engine.js");
  const bridgeMod = await import("../tgcloud/lib/cloudflare-bridge.js");
  const routerMod = await import("../tgcloud/lib/router.js");

  if (botToken) {
    await vaultMod.setSecret(
      rawDb,
      { keyName: "BOT_TOKEN", secretVal: botToken, description: "Test bot token" },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
    );
  }
  if (s2sSecret) {
    await vaultMod.setSecret(
      rawDb,
      { keyName: "CF_S2S_SHARED_SECRET", secretVal: s2sSecret, description: "Test S2S secret" },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
    );
  }

  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, lang, created_at, updated_at)
     VALUES ('88001', 'trader_alpha', 'Alpha', 'fa', unixepoch(), unixepoch()),
            ('88002', 'trader_beta', 'Beta', 'fa', unixepoch(), unixepoch())`
  );

  const privilegedGateway = securityMod.createPrivilegedGateway(rawDb);
  const publicDb = privilegedGateway.getPublicDb();
  const nowFn = typeof nowMs === "function" ? nowMs : () => (typeof nowMs === "number" ? nowMs : Date.now());

  const engine = engineMod.createMarketDataEngine({
    publicDb,
    fetchImpl,
    nowFn,
  });

  const bridge = bridgeMod.createCloudflareBridge({
    privilegedGateway,
    publicDb,
    cloudflareBaseUrl: "https://cf-worker.example.invalid",
    fetchImpl,
    nowMs: nowFn,
  });

  const app = routerMod.createTelegramServerlessApp({
    rawDb,
    cloudflareBaseUrl: "https://cf-worker.example.invalid",
    fetchImpl,
    nowMs: nowFn,
  });

  const signUser = async (id = 88001, firstName = "Alpha") => {
    const authDate = Math.floor(Date.now() / 1000) - 5;
    return await securityMod.signTelegramWebAppInitData(
      { id, first_name: firstName, username: id === 88001 ? "trader_alpha" : "trader_beta" },
      botToken,
      { authDate }
    );
  };

  return {
    sqlite,
    rawDb,
    vaultMod,
    securityMod,
    engineMod,
    bridgeMod,
    routerMod,
    privilegedGateway,
    publicDb,
    engine,
    bridge,
    app,
    signUser,
  };
}

describe("Batch 4C-B — Market / Forex / Charts / Farsi News Full-Fidelity Parity Suite", () => {
  it("1. Market provider failover chain: CoinGecko -> CoinCap+enrich -> Binance Futures+enrich -> MEXC+enrich", async () => {
    // 1a. CoinGecko primary success
    const cgMarketCalls = [];
    const h1 = await setupHarness({
      fetchImpl: async (url) => {
        if (String(url).includes("api.coingecko.com/api/v3/coins/markets")) {
          cgMarketCalls.push(String(url));
          return jsonResponse([
            { id: "bitcoin", symbol: "btc", name: "Bitcoin", current_price: 94000, market_cap: 1860000000000, total_volume: 45000000000, price_change_percentage_24h: 2.8, circulating_supply: 19800000, market_cap_rank: 1, image: "https://cg/btc.png" },
            { id: "ethereum", symbol: "eth", name: "Ethereum", current_price: 3500, market_cap: 420000000000, total_volume: 18000000000, price_change_percentage_24h: 1.5, circulating_supply: 120000000, market_cap_rank: 2, image: "https://cg/eth.png" },
          ]);
        }
        return jsonResponse({}, 503);
      },
    });
    const resCg = await h1.engine.getMarketList();
    assert.equal(resCg.status, "success");
    assert.equal(resCg.dataSource, "coingecko");
    assert.equal(resCg.data.length, 2);
    assert.equal(resCg.data[0].symbol, "BTC");
    assert.equal(resCg.data[0].supply, 19800000);
    assert.equal(cgMarketCalls.length, 1);

    // 1b. CoinGecko fails -> CoinCap secondary + enrichment
    const h2 = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("coincap.io/v2/assets")) {
          return jsonResponse({
            data: [
              { id: "bitcoin", rank: "1", symbol: "BTC", name: "Bitcoin", supply: "19800000", marketCapUsd: "1850000000000", volumeUsd24Hr: "40000000000", priceUsd: "93500", changePercent24Hr: "3.1" },
              { id: "ethereum", rank: "2", symbol: "ETH", name: "Ethereum", supply: "120000000", marketCapUsd: "410000000000", volumeUsd24Hr: "15000000000", priceUsd: "3410", changePercent24Hr: "1.9" },
            ],
          });
        }
        return jsonResponse({}, 503);
      },
    });
    const resCc = await h2.engine.getMarketList();
    assert.equal(resCc.status, "success");
    assert.equal(resCc.dataSource, "coincap+cmc");
    assert.equal(resCc.data[0].symbol, "BTC");
    assert.equal(resCc.data[0].priceUsd, 93500);
    assert.equal(resCc.data[0].supply, 19800000);

    // 1c. CoinGecko + CoinCap fail -> Binance Futures + enrichment (marketCap & supply computed)
    const h3 = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("fapi.binance.com/fapi/v1/ticker/24hr")) {
          return jsonResponse([
            { symbol: "BTCUSDT", lastPrice: "95000", quoteVolume: "32000000000", priceChangePercent: "2.25" },
            { symbol: "ETHUSDT", lastPrice: "3550", quoteVolume: "14000000000", priceChangePercent: "1.10" },
            { symbol: "SOLUSDT", lastPrice: "220", quoteVolume: "5000000000", priceChangePercent: "4.5" },
          ]);
        }
        return jsonResponse({}, 503);
      },
    });
    const resBf = await h3.engine.getMarketList();
    assert.equal(resBf.status, "success");
    assert.equal(resBf.dataSource, "binance+cmc");
    assert.equal(resBf.data[0].symbol, "BTC");
    assert.ok(resBf.data[0].marketCapUsd > 1e12, "BTC marketCapUsd must be enriched from circulating supply");
    assert.ok(resBf.data[0].supply > 19e6, "BTC supply must be enriched");

    // 1d. CoinGecko + CoinCap + Binance Futures fail -> MEXC + enrichment
    const h4 = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("api.mexc.com/api/v3/ticker/24hr")) {
          return jsonResponse([
            { symbol: "BTCUSDT", lastPrice: "96000", quoteVolume: "12000000000", priceChangePercent: "0.025" },
            { symbol: "ETHUSDT", lastPrice: "3600", quoteVolume: "6000000000", priceChangePercent: "0.012" },
          ]);
        }
        return jsonResponse({}, 503);
      },
    });
    const resMexc = await h4.engine.getMarketList();
    assert.equal(resMexc.status, "success");
    assert.equal(resMexc.dataSource, "mexc+cmc");
    assert.equal(resMexc.data[0].symbol, "BTC");
    assert.ok(Math.abs(resMexc.data[0].changePercent24Hr - 2.5) < 0.001, "MEXC decimal change ratio must scale to percent");
    assert.ok(resMexc.data[0].marketCapUsd > 1e12);
  });

  it("2. Market supports up to 200 coins, exposes supply, and filters absurd |changePercent24Hr| >= 1000%", async () => {
    const cgCoins = [];
    for (let i = 1; i <= 215; i += 1) {
      cgCoins.push({
        id: `coin-${i}`,
        symbol: `c${i}`,
        name: `Coin ${i}`,
        current_price: 1000 / i,
        market_cap: 1e11 / i,
        total_volume: 1e9 / i,
        price_change_percentage_24h: i === 5 ? 1450.0 : i === 6 ? -1200.0 : (i % 7) - 3,
        circulating_supply: 1000000 * i,
        market_cap_rank: i,
      });
    }

    const h = await setupHarness({
      fetchImpl: async (url) => {
        if (String(url).includes("api.coingecko.com/api/v3/coins/markets")) {
          assert.ok(String(url).includes("per_page=200"));
          return jsonResponse(cgCoins);
        }
        return jsonResponse({}, 503);
      },
    });

    const res = await h.engine.getMarketList();
    assert.equal(res.status, "success");
    assert.equal(res.data.length, 198, "200 sliced coins minus 2 absurd >=1000% outliers = 198");
    assert.ok(res.data.every((c) => Math.abs(c.changePercent24Hr) < 1000), "absurd >=1000% outliers must be filtered");
    assert.ok(!res.data.some((c) => c.symbol === "C5" || c.symbol === "C6"));
    assert.ok(res.data.every((c) => typeof c.supply === "number" && c.supply > 0));
  });

  it("3. Persistent SQLite cache (app_content __cache_*), singleFlight deduplication, Cold Start survival, TTL expiry, and Stale-While-Error", async () => {
    let clock = 1_760_000_000_000;
    let providerCalls = 0;
    let shouldFail = false;

    const controlledFetch = async (url) => {
      if (String(url).includes("api.coingecko.com/api/v3/coins/markets")) {
        providerCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (shouldFail) return jsonResponse({ error: "rate_limited" }, 429);
        return jsonResponse([
          { id: "bitcoin", symbol: "btc", name: "Bitcoin", current_price: 91000 + providerCalls * 100, market_cap: 1.8e12, total_volume: 4e10, price_change_percentage_24h: 1.5, circulating_supply: 19800000, market_cap_rank: 1 },
        ]);
      }
      return jsonResponse({}, 503);
    };

    const h = await setupHarness({ fetchImpl: controlledFetch, nowMs: () => clock });

    // 3a. Concurrent requests coalesce via singleFlight -> 1 upstream fetch
    const [r1, r2, r3] = await Promise.all([
      h.engine.getMarketList(),
      h.engine.getMarketList(),
      h.engine.getMarketList(),
    ]);
    assert.equal(providerCalls, 1, "concurrent cold fetches must coalesce via singleFlight");
    assert.equal(r1.data[0].priceUsd, r2.data[0].priceUsd);
    assert.equal(r2.data[0].priceUsd, r3.data[0].priceUsd);

    // 3b. Verify persisted in app_content under __cache_market_v3
    const row = await h.rawDb.get(`SELECT id, sections FROM app_content WHERE id = '__cache_market_v3'`);
    assert.ok(row && row.sections, "__cache_market_v3 must be persisted in app_content");

    // 3c. Cold Start survival: brand-new engine instance sharing same SQLite DB hits persistent cache (0 network calls)
    const coldEngine = h.engineMod.createMarketDataEngine({
      publicDb: h.publicDb,
      fetchImpl: controlledFetch,
      nowFn: () => clock + 30_000, // 30s < 120s TTL
    });
    const rCold = await coldEngine.getMarketList();
    assert.equal(providerCalls, 1, "fresh cache after cold start must NOT hit network");
    assert.equal(rCold.cached, true);
    assert.equal(rCold.stale, false);
    assert.equal(rCold.data[0].priceUsd, 91100);

    // 3d. After TTL expiry (121s) when all providers fail -> Stale-While-Error
    shouldFail = true;
    clock += 125_000;
    const rStale = await h.engine.getMarketList();
    assert.equal(rStale.status, "success");
    assert.equal(rStale.stale, true);
    assert.equal(rStale.dataSource, "stale_cache");
    assert.equal(rStale.data[0].priceUsd, 91100);

    // 3e. When provider recovers after TTL expiry -> refreshes fresh data
    shouldFail = false;
    clock += 5_000;
    const rRefreshed = await h.engine.getMarketList();
    assert.equal(rRefreshed.status, "success");
    assert.equal(rRefreshed.stale, false);
    assert.equal(rRefreshed.dataSource, "coingecko");
    assert.ok(rRefreshed.data[0].priceUsd > 91100);
  });

  it("4. Total provider failure with empty cache returns HTTP 503 on /api/market and /api/market/overview (zero fake fallback data)", async () => {
    const h = await setupHarness({
      fetchImpl: async () => jsonResponse({ error: "all_down" }, 503),
    });

    const mktRes = await h.app.handleRequest({ method: "GET", url: "/api/market", headers: {} });
    assert.equal(mktRes.status, 503);
    const mktJson = await mktRes.json();
    assert.equal(mktJson.status, "error");
    assert.equal(mktJson.data, undefined);

    const ovRes = await h.app.handleRequest({ method: "GET", url: "/api/market/overview", headers: {} });
    assert.equal(ovRes.status, 503);
    const ovJson = await ovRes.json();
    assert.equal(ovJson.status, "error");
    assert.equal(ovJson.totalMarketCap, undefined);
  });

  it("5. Market overview failover (CoinGecko Global -> CoinPaprika Global -> MEXC estimate) + real Alternative.me Fear & Greed + 900s cache + stale-while-error", async () => {
    let clock = 1_760_100_000_000;

    // 5a. CoinGecko Global + Alternative.me F&G
    const h1 = await setupHarness({
      nowMs: () => clock,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("api.coingecko.com/api/v3/global")) {
          return jsonResponse({
            data: {
              total_market_cap: { usd: 3_300_000_000_000 },
              total_volume: { usd: 155_000_000_000 },
              market_cap_percentage: { btc: 56.4, eth: 12.1 },
              market_cap_change_percentage_24h_usd: 2.15,
              active_cryptocurrencies: 14800,
            },
          });
        }
        if (u.includes("api.alternative.me/fng")) {
          return jsonResponse({ data: [{ value: "71", value_classification: "Greed" }] });
        }
        return jsonResponse({}, 503);
      },
    });

    const ov1 = await h1.engine.getMarketOverview();
    assert.equal(ov1.status, "success");
    assert.equal(ov1.source, "coingecko");
    assert.equal(ov1.totalMarketCap, 3_300_000_000_000);
    assert.equal(ov1.btcDominance, 56.4);
    assert.equal(ov1.ethDominance, 12.1);
    assert.equal(ov1.fearGreedValue, 71);
    assert.equal(ov1.fearGreedClassification, "Greed");
    assert.equal(ov1.fearGreedSource, "alternative.me");

    // Stale-while-error after 900s TTL expiry when providers die
    clock += 905_000;
    const staleEngine = h1.engineMod.createMarketDataEngine({
      publicDb: h1.publicDb,
      fetchImpl: async () => jsonResponse({}, 503),
      nowFn: () => clock,
    });
    const ovStale = await staleEngine.getMarketOverview();
    assert.equal(ovStale.status, "success");
    assert.equal(ovStale.stale, true);
    assert.equal(ovStale.cached, true);
    assert.equal(ovStale.totalMarketCap, 3_300_000_000_000);

    // 5b. CoinGecko Global fails -> CoinPaprika Global secondary
    const h2 = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("api.coinpaprika.com/v1/global")) {
          return jsonResponse({
            market_cap_usd: 3_120_000_000_000,
            volume_24h_usd: 132_000_000_000,
            bitcoin_dominance_percentage: 55.2,
            market_cap_change_24h: -0.85,
            cryptocurrencies_number: 13000,
          });
        }
        if (u.includes("api.alternative.me/fng")) {
          return jsonResponse({ data: [{ value: "42", value_classification: "Fear" }] });
        }
        return jsonResponse({}, 503);
      },
    });
    const ov2 = await h2.engine.getMarketOverview();
    assert.equal(ov2.status, "success");
    assert.equal(ov2.source, "coinpaprika");
    assert.equal(ov2.totalMarketCap, 3_120_000_000_000);
    assert.equal(ov2.fearGreedValue, 42);
    assert.equal(ov2.fearGreedClassification, "Fear");

    // 5c. CoinGecko + CoinPaprika fail -> MEXC ticker estimate tertiary
    const h3 = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("api.mexc.com/api/v3/ticker/24hr")) {
          return jsonResponse([
            { symbol: "BTCUSDT", lastPrice: "95000", quoteVolume: "18000000000", priceChangePercent: "0.02" },
            { symbol: "ETHUSDT", lastPrice: "3500", quoteVolume: "9000000000", priceChangePercent: "0.015" },
          ]);
        }
        if (u.includes("api.alternative.me/fng")) {
          return jsonResponse({ data: [{ value: "50", value_classification: "Neutral" }] });
        }
        return jsonResponse({}, 503);
      },
    });
    const ov3 = await h3.engine.getMarketOverview();
    assert.equal(ov3.status, "success");
    assert.equal(ov3.source, "mexc-estimated");
    assert.ok(ov3.totalMarketCap > 2e12);
    assert.ok(ov3.btcDominance > 40);

    // 5d. Partial F&G-only failure must NOT poison primary Overview cache (900s):
    //     1) All 3 global providers fail + Alternative.me succeeds -> returns F&G, __cache_overview_v2 NOT written, __cache_fg_v1 written
    //     2) Next request 1s later retries global providers (CoinGecko recovers -> real marketCap) while reusing cached F&G (fngCalls stays 1)
    //     3) After 900s TTL expires, all 3 global providers fail again + F&G succeeds -> stale valid Overview preserved & NOT overwritten with 0
    let partialClock = 1_760_200_000_000;
    let globalUp = false;
    let cgCalls = 0;
    let fngCalls = 0;
    let fngValue = "58";
    let fngClass = "Greed";
    const h4 = await setupHarness({
      nowMs: () => partialClock,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("api.coingecko.com/api/v3/global")) {
          cgCalls += 1;
          if (!globalUp) return jsonResponse({}, 503);
          return jsonResponse({
            data: {
              total_market_cap: { usd: 3_450_000_000_000 },
              total_volume: { usd: 162_000_000_000 },
              market_cap_percentage: { btc: 57.1, eth: 11.9 },
            },
          });
        }
        if (u.includes("api.alternative.me/fng")) {
          fngCalls += 1;
          return jsonResponse({ data: [{ value: fngValue, value_classification: fngClass }] });
        }
        return jsonResponse({}, 503);
      },
    });

    // Step 1: Global providers down, F&G succeeds
    const ovPartial = await h4.engine.getMarketOverview();
    assert.equal(ovPartial.status, "success");
    assert.equal(ovPartial.totalMarketCap, 0);
    assert.equal(ovPartial.totalVolume, 0);
    assert.equal(ovPartial.fearGreedValue, 58);
    assert.equal(ovPartial.fearGreedClassification, "Greed");
    assert.equal(ovPartial.cached, false);
    assert.equal(ovPartial.partial, true);
    assert.equal(cgCalls, 1);
    assert.equal(fngCalls, 1);

    const overviewCacheAfterPartial = await h4.rawDb.get(
      `SELECT sections FROM app_content WHERE id = '__cache_overview_v2'`
    );
    assert.equal(overviewCacheAfterPartial, null, "partial F&G-only response must NOT be written to primary __cache_overview_v2");
    const fgCacheAfterPartial = await h4.rawDb.get(
      `SELECT sections FROM app_content WHERE id = '__cache_fg_v1'`
    );
    assert.ok(fgCacheAfterPartial, "Fear & Greed must remain cached independently in __cache_fg_v1");

    // Step 2: 1s later CoinGecko Global recovers -> immediate retry succeeds & reuses cached F&G
    partialClock += 1_000;
    globalUp = true;
    const ovRecovered = await h4.engine.getMarketOverview();
    assert.equal(ovRecovered.status, "success");
    assert.equal(ovRecovered.source, "coingecko");
    assert.equal(ovRecovered.totalMarketCap, 3_450_000_000_000);
    assert.equal(ovRecovered.totalVolume, 162_000_000_000);
    assert.equal(ovRecovered.fearGreedValue, 58);
    assert.equal(ovRecovered.cached, false);
    assert.equal(cgCalls, 2, "must immediately retry global providers on next request after partial failure");
    assert.equal(fngCalls, 1, "Fear & Greed must be served from independent __cache_fg_v1 cache");

    const overviewCacheAfterRecovery = await h4.rawDb.get(
      `SELECT sections FROM app_content WHERE id = '__cache_overview_v2'`
    );
    assert.ok(overviewCacheAfterRecovery, "valid global overview must be written to __cache_overview_v2");
    assert.equal(JSON.parse(overviewCacheAfterRecovery.sections).data.totalMarketCap, 3_450_000_000_000);

    // Step 3: After 900s TTL expiry, global providers fail again while F&G succeeds with fresh value
    // -> stale valid Overview must be preserved and NOT overwritten with totalMarketCap: 0
    partialClock += 905_000;
    globalUp = false;
    fngValue = "77";
    fngClass = "Extreme Greed";
    const ovStalePreserved = await h4.engine.getMarketOverview();
    assert.equal(ovStalePreserved.status, "success");
    assert.equal(ovStalePreserved.cached, true);
    assert.equal(ovStalePreserved.stale, true);
    assert.equal(ovStalePreserved.totalMarketCap, 3_450_000_000_000);
    assert.equal(ovStalePreserved.totalVolume, 162_000_000_000);
    assert.equal(ovStalePreserved.fearGreedValue, 77);
    assert.equal(ovStalePreserved.fearGreedClassification, "Extreme Greed");
    assert.equal(fngCalls, 2);

    const overviewCacheAfterStale = await h4.rawDb.get(
      `SELECT sections FROM app_content WHERE id = '__cache_overview_v2'`
    );
    assert.equal(
      JSON.parse(overviewCacheAfterStale.sections).data.totalMarketCap,
      3_450_000_000_000,
      "stale valid overview in __cache_overview_v2 must NOT be overwritten with zeroed global stats"
    );
  });

  it("6. Spot prices: /api/market/prices (max 15 cap, exact object shape, FX/stock Yahoo + cached crypto exchange fast-path) & /api/market/price (422/404/200)", async () => {
    const fetchLog = [];
    const h = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        fetchLog.push(u);
        if (u.includes("api.bybit.com/v5/market/tickers") && u.includes("BTCUSDT")) {
          return jsonResponse({ retCode: 0, result: { list: [{ lastPrice: "94250.5" }] } });
        }
        if (u.includes("www.okx.com/api/v5/market/ticker") && u.includes("ETH-USDT")) {
          return jsonResponse({ code: "0", data: [{ last: "3480.25" }] });
        }
        if (u.includes("api.mexc.com/api/v3/ticker/price") && u.includes("SOLUSDT")) {
          return jsonResponse({ symbol: "SOLUSDT", price: "218.75" });
        }
        if (u.includes("query1.finance.yahoo.com/v8/finance/chart/EURUSD%3DX")) {
          return jsonResponse({ chart: { result: [{ meta: { regularMarketPrice: 1.0875 } }] } });
        }
        if (u.includes("query1.finance.yahoo.com/v8/finance/chart/AAPL")) {
          return jsonResponse({ chart: { result: [{ meta: { regularMarketPrice: 234.12 } }] } });
        }
        return jsonResponse({}, 404);
      },
    });

    const initData = await h.signUser(88001, "Alpha");
    // Pass 18 symbols to verify strict 15-symbol cap
    const symbols18 = [
      "BTC", "ETH", "SOL", "EURUSD", "AAPL",
      "S6", "S7", "S8", "S9", "S10",
      "S11", "S12", "S13", "S14", "S15",
      "S16", "S17", "S18",
    ].join(",");

    const batchRes = await h.app.handleRequest({
      method: "GET",
      url: `/api/market/prices?symbols=${symbols18}`,
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.status, "success");
    assert.deepEqual(batchJson.prices.BTC, { price: 94250.5, exchange: "bybit" });
    assert.deepEqual(batchJson.prices.ETH, { price: 3480.25, exchange: "okx" });
    assert.deepEqual(batchJson.prices.SOL, { price: 218.75, exchange: "mexc" });
    assert.deepEqual(batchJson.prices.EURUSD, { price: 1.0875, exchange: "yahoo" });
    assert.deepEqual(batchJson.prices.AAPL, { price: 234.12, exchange: "yahoo" });
    assert.equal(batchJson.prices.S16, undefined, "16th+ symbols must be capped out");
    assert.ok(!fetchLog.some((u) => u.includes("S16")), "capped symbols must not trigger upstream requests");

    // Verify cached exchange fast-path on second BTC lookup (only bybit called, not okx/mexc)
    const beforeFastPath = fetchLog.length;
    const singleOk = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/price?symbol=BTC",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(singleOk.status, 200);
    const singleOkJson = await singleOk.json();
    assert.equal(singleOkJson.status, "success");
    assert.equal(singleOkJson.symbol, "BTC");
    assert.equal(singleOkJson.price, 94250.5);
    assert.equal(singleOkJson.exchange, "bybit");
    const newCalls = fetchLog.slice(beforeFastPath);
    assert.equal(newCalls.length, 1, "cached exchange fast-path should only hit cached exchange");
    assert.ok(newCalls[0].includes("api.bybit.com"));

    // Single price: missing symbol -> 422
    const singleMissing = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/price",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(singleMissing.status, 422);

    // Single price: unknown symbol -> 404
    const singleNotFound = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/price?symbol=ZZZZZUNKNOWN",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(singleNotFound.status, 404);
  });

  it("7. Forex complete 29 instruments (7 major, 8 cross, 2 metal, 12 stock), schema parity, 120s cache, stale-while-error, and zero-price outage contract", async () => {
    let clock = 1_760_200_000_000;
    let shouldFail = false;

    const h = await setupHarness({
      nowMs: () => clock,
      fetchImpl: async (url) => {
        if (shouldFail) return jsonResponse({}, 503);
        const u = String(url);
        if (u.includes("api.frankfurter.app/latest")) {
          return jsonResponse({
            base: "USD",
            rates: { EUR: 0.92, GBP: 0.79, JPY: 152.0, CHF: 0.88, CAD: 1.38, AUD: 1.54, NZD: 1.67 },
          });
        }
        if (u.includes("api.frankfurter.app/")) {
          return jsonResponse({
            base: "USD",
            rates: {
              "2026-12-02": { EUR: 0.91, GBP: 0.785, JPY: 150.5, CHF: 0.875, CAD: 1.375, AUD: 1.53, NZD: 1.66 },
            },
          });
        }
        if (u.includes("query1.finance.yahoo.com/v8/finance/chart/")) {
          const isGold = u.includes("GC%3DF");
          const isSilver = u.includes("SI%3DF");
          const price = isGold ? 2680.5 : isSilver ? 31.4 : 185.2;
          const prev = isGold ? 2650.0 : isSilver ? 31.0 : 183.0;
          return jsonResponse({
            chart: { result: [{ meta: { regularMarketPrice: price, chartPreviousClose: prev } }] },
          });
        }
        return jsonResponse({}, 503);
      },
    });

    const fxRes = await h.app.handleRequest({ method: "GET", url: "/api/forex", headers: {} });
    assert.equal(fxRes.status, 200);
    const fxJson = await fxRes.json();
    assert.equal(fxJson.status, "success");
    assert.equal(fxJson.data.length, 29);

    const counts = fxJson.data.reduce((acc, item) => {
      acc[item.category] = (acc[item.category] || 0) + 1;
      return acc;
    }, {});
    assert.deepEqual(counts, { major: 7, cross: 8, metal: 2, stock: 12 });

    for (const item of fxJson.data) {
      assert.equal(typeof item.symbol, "string");
      assert.equal(typeof item.name, "string");
      assert.equal(typeof item.tvSymbol, "string");
      assert.equal(typeof item.category, "string");
      assert.equal(typeof item.price, "number");
      assert.equal(typeof item.change, "number");
      assert.equal(item.isForex, true);
      assert.ok(item.price > 0, `${item.symbol} must have live positive price`);
    }

    const eurusd = fxJson.data.find((p) => p.symbol === "EURUSD");
    const xauusd = fxJson.data.find((p) => p.symbol === "XAUUSD");
    const aapl = fxJson.data.find((p) => p.symbol === "AAPL");
    assert.ok(eurusd && Math.abs(eurusd.price - 1 / 0.92) < 0.001);
    assert.equal(xauusd.price, 2680.5);
    assert.equal(aapl.price, 185.2);

    // Stale-while-error after 120s TTL expiry
    shouldFail = true;
    clock += 125_000;
    const fxStale = await h.engine.getForexPairs();
    assert.equal(fxStale.status, "success");
    assert.equal(fxStale.stale, true);
    assert.equal(fxStale.cached, true);
    assert.equal(fxStale.data.length, 29);
    assert.equal(fxStale.data.find((p) => p.symbol === "XAUUSD").price, 2680.5);

    // Total outage with empty cache -> 29 pairs with price: 0, change: 0 (zero fake prices)
    const hEmpty = await setupHarness({ fetchImpl: async () => jsonResponse({}, 503) });
    const fxEmpty = await hEmpty.engine.getForexPairs();
    assert.equal(fxEmpty.status, "success");
    assert.equal(fxEmpty.data.length, 29);
    assert.ok(fxEmpty.data.every((p) => p.price === 0 && p.change === 0));
  });

  it("8. MEXC Search: full USDT index, quoteVolume DESC sort, 5-min SQLite cache, max 30 results, empty query -> [], stale fallback, zero fabricated coins", async () => {
    let clock = 1_760_300_000_000;
    let mexcCalls = 0;
    let shouldFail = false;

    const tickers = [];
    for (let i = 1; i <= 40; i += 1) {
      tickers.push({
        symbol: `ALPHA${i}USDT`,
        lastPrice: String(10 + i),
        quoteVolume: String(i * 100000),
        priceChangePercent: "0.035",
      });
    }
    tickers.push({ symbol: "BTCUSDT", lastPrice: "95000", quoteVolume: "5000000000", priceChangePercent: "0.02" });
    tickers.push({ symbol: "NONUSDTPAIR", lastPrice: "1", quoteVolume: "9999999999", priceChangePercent: "0.01" });

    const h = await setupHarness({
      nowMs: () => clock,
      fetchImpl: async (url) => {
        if (String(url).includes("api.mexc.com/api/v3/ticker/24hr")) {
          mexcCalls += 1;
          if (shouldFail) return jsonResponse({}, 503);
          return jsonResponse(tickers);
        }
        return jsonResponse({}, 503);
      },
    });

    // Empty query returns [] without hitting MEXC
    const emptyRes = await h.app.handleRequest({ method: "GET", url: "/api/market/search?q=", headers: {} });
    assert.equal(emptyRes.status, 200);
    const emptyJson = await emptyRes.json();
    assert.deepEqual(emptyJson.results, []);
    assert.equal(mexcCalls, 0);

    // Search "alpha" -> max 30 results sorted by quoteVolume DESC (ALPHA40 first)
    const search1 = await h.engine.searchMarketCoins("alpha");
    assert.equal(search1.status, "success");
    assert.equal(search1.results.length, 30);
    assert.equal(search1.total_index, 41); // 40 ALPHA* + BTC (NONUSDTPAIR excluded)
    assert.equal(search1.results[0].symbol, "ALPHA40");
    assert.equal(search1.results[1].symbol, "ALPHA39");
    assert.equal(search1.cached, false);
    assert.equal(mexcCalls, 1);

    // Second search within 5-min TTL uses SQLite cache
    const search2 = await h.engine.searchMarketCoins("btc");
    assert.equal(search2.status, "success");
    assert.equal(search2.cached, true);
    assert.equal(search2.results.length, 1);
    assert.equal(search2.results[0].symbol, "BTC");
    assert.equal(mexcCalls, 1);

    // After 5-min TTL expiry when MEXC fails -> stale cache fallback
    shouldFail = true;
    clock += 305_000;
    const searchStale = await h.engine.searchMarketCoins("btc");
    assert.equal(searchStale.status, "success");
    assert.equal(searchStale.stale, true);
    assert.equal(searchStale.results[0].symbol, "BTC");

    // Empty cache + MEXC down -> empty results (never fabricates coins)
    const hEmpty = await setupHarness({ fetchImpl: async () => jsonResponse({}, 503) });
    const searchEmpty = await hEmpty.engine.searchMarketCoins("btc");
    assert.equal(searchEmpty.status, "success");
    assert.deepEqual(searchEmpty.results, []);
    assert.equal(searchEmpty.total_index, 0);
  });

  it("9. Chart Resolver: 422 validation, stablecoin 200 found:false, TV Scanner batch priority, 10-exchange fallback (GATE/USD), 1h/5m caches, transient no-poison", async () => {
    let clock = 1_760_400_000_000;
    let scannerCalls = 0;
    const exchangeOrderHit = [];
    let mode = "scanner_ok";

    const h = await setupHarness({
      nowMs: () => clock,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes("scanner.tradingview.com/crypto/scan")) {
          scannerCalls += 1;
          if (mode === "scanner_ok") {
            const body = JSON.parse(String(init?.body || "{}"));
            const tickers = body.symbols.tickers;
            // Return both MEXC and BYBIT to verify priority picks BYBIT before MEXC
            const data = [];
            if (tickers.includes("MEXC:SOLUSDT")) data.push({ s: "MEXC:SOLUSDT", d: [215] });
            if (tickers.includes("BYBIT:SOLUSDT")) data.push({ s: "BYBIT:SOLUSDT", d: [215] });
            return jsonResponse({ data });
          }
          if (mode === "scanner_empty_not_found") {
            return jsonResponse({ data: [] });
          }
          return jsonResponse({}, 503);
        }

        // Direct exchange checkers fallback
        if (mode === "fallback_gate") {
          if (u.includes("data-api.binance.vision")) { exchangeOrderHit.push("BINANCE"); return jsonResponse({ code: -1121 }, 400); }
          if (u.includes("api.bybit.com")) { exchangeOrderHit.push("BYBIT"); return jsonResponse({ retCode: 10001, result: { list: [] } }, 200); }
          if (u.includes("www.okx.com")) { exchangeOrderHit.push("OKX"); return jsonResponse({ code: "51001", data: [] }, 200); }
          if (u.includes("api.bitget.com")) { exchangeOrderHit.push("BITGET"); return jsonResponse({ code: "40034", data: [] }, 200); }
          if (u.includes("api.kucoin.com")) { exchangeOrderHit.push("KUCOIN"); return jsonResponse({ code: "400100" }, 200); }
          if (u.includes("api.mexc.com")) { exchangeOrderHit.push("MEXC"); return jsonResponse({ code: -1121 }, 400); }
          if (u.includes("api.gateio.ws")) { exchangeOrderHit.push("GATE"); return jsonResponse([{ last: "0.42" }], 200); }
        }
        if (mode === "fallback_coinbase") {
          if (u.includes("api.exchange.coinbase.com")) {
            return jsonResponse({ price: "12.34" }, 200);
          }
          return jsonResponse({ code: "not_found" }, 404);
        }
        if (mode === "scanner_empty_not_found") {
          return jsonResponse({ code: "not_found" }, 404);
        }
        throw new Error("NETWORK_DOWN");
      },
    });

    const initData = await h.signUser(88001, "Alpha");

    // 9a. Validation -> 422 (missing, empty, >16 chars, invalid chars)
    for (const url of [
      "/api/charts/resolve",
      "/api/charts/resolve?symbol=",
      "/api/charts/resolve?symbol=ABCDEFGHIJKLMNOPQ",
      "/api/charts/resolve?symbol=BTC$!",
    ]) {
      const r = await h.app.handleRequest({ method: "GET", url, headers: { "x-telegram-init-data": initData } });
      assert.equal(r.status, 422, `${url} must return 422`);
    }

    // 9b. Stablecoins -> 200 found: false
    for (const sc of ["USDT", "USDC", "DAI", "FDUSD"]) {
      const r = await h.engine.resolveChartSymbol(sc);
      assert.equal(r.httpStatus ?? 200, 200);
      assert.equal(r.found, false);
      assert.equal(r.tv_symbol, null);
    }

    // 9c. TV Scanner priority (BYBIT beats MEXC) + 1h positive cache
    const sol1 = await h.engine.resolveChartSymbol("SOL");
    assert.equal(sol1.found, true);
    assert.equal(sol1.tv_symbol, "BYBIT:SOLUSDT");
    assert.equal(sol1.exchange, "bybit");
    assert.equal(sol1.cached, false);

    const callsBeforeCache = scannerCalls;
    clock += 1800_000; // 30m < 1h TTL
    const sol2 = await h.engine.resolveChartSymbol("SOL");
    assert.equal(sol2.found, true);
    assert.equal(sol2.cached, true);
    assert.equal(sol2.tv_symbol, "BYBIT:SOLUSDT");
    assert.equal(scannerCalls, callsBeforeCache, "1h positive cache must serve without network call");

    // 9d. Fallback sequential 10-exchange order up to GATE (must produce GATE:... not GATEIO:...)
    mode = "fallback_gate";
    const gateRes = await h.engine.resolveChartSymbol("GEM");
    assert.equal(gateRes.found, true);
    assert.equal(gateRes.tv_symbol, "GATE:GEMUSDT");
    assert.equal(gateRes.exchange, "gateio");
    assert.deepEqual(exchangeOrderHit, ["BINANCE", "BYBIT", "OKX", "BITGET", "KUCOIN", "MEXC", "GATE"]);

    // 9e. Fallback COINBASE uses USD quote
    mode = "fallback_coinbase";
    const cbRes = await h.engine.resolveChartSymbol("CBCOIN");
    assert.equal(cbRes.found, true);
    assert.equal(cbRes.tv_symbol, "COINBASE:CBCOINUSD");

    // 9f. Confirmed not found -> 5m negative cache
    mode = "scanner_empty_not_found";
    const nf1 = await h.engine.resolveChartSymbol("NOEXIST");
    assert.equal(nf1.found, false);
    assert.equal(nf1.transient, undefined);
    const callsAfterNf1 = scannerCalls;
    clock += 120_000; // 2m < 5m negative TTL
    const nf2 = await h.engine.resolveChartSymbol("NOEXIST");
    assert.equal(nf2.found, false);
    assert.equal(nf2.cached, true);
    assert.equal(scannerCalls, callsAfterNf1, "5m negative cache must prevent re-querying");

    // 9g. Transient total network outage -> transient: true and MUST NOT poison cache
    mode = "all_transient_fail";
    const tr1 = await h.engine.resolveChartSymbol("TRANSIENT");
    assert.equal(tr1.found, false);
    assert.equal(tr1.transient, true);
    const cachedRow = await h.rawDb.get(`SELECT id FROM app_content WHERE id = '__cache_chart_v2_TRANSIENT'`);
    assert.equal(cachedRow, null, "transient outage must NOT write negative cache entry");
  });

  it("10. Farsi News: category filters, pagination, limit bounds (1..50, default 30), category_counts, sanitizeNewsTitle dedup, full normalized fields", async () => {
    const h = await setupHarness({
      fetchImpl: async () => jsonResponse({}, 503), // local-only read
    });

    const sampleArticles = [
      {
        title: "بیت‌کوین رکورد زد بیت‌کوین رکورد زد",
        title_en: "Bitcoin hits record",
        description: "توضیح کوتاه بیت‌کوین",
        ai_summary: "خلاصه تحلیلی بیت‌کوین",
        ai_status: "ready",
        ai_provider: "groq",
        source: "CoinDesk",
        source_name: "کوین‌دسک",
        category: "crypto",
        image: "https://cdn.example.com/btc.jpg",
        url: "https://news.example.com/btc-record",
        sentiment: "bullish",
        impact: "high",
        impact_reason: "ورود سرمایه ETF",
        coins: ["BTC", "ETH"],
        importance_score: 92,
        importance_tags: ["etf", "ath"],
        published_at: "2026-12-09T18:00:00Z",
      },
      {
        title: "نرخ بهره فدرال رزرو ثابت ماند",
        description: "گزارش اقتصاد کلان آمریکا",
        source: "Reuters",
        category: "economy",
        image: "https://cdn.example.com/fed.jpg",
        url: "https://news.example.com/fed-rate",
        sentiment: "neutral",
        impact: "high",
        coins: [],
        importance_score: 88,
        importance_tags: ["fed"],
        published_at: "2026-12-09T17:00:00Z",
      },
      {
        title: "جهش دلار در برابر یورو",
        description: "تحلیل فارکس",
        source: "FXStreet",
        category: "forex",
        image: "https://cdn.example.com/fx.jpg",
        url: "https://news.example.com/eur-usd",
        sentiment: "bearish",
        impact: "medium",
        coins: [],
        importance_score: 74,
        importance_tags: ["usd"],
        published_at: "2026-12-09T16:00:00Z",
      },
    ];

    const upserted = await h.bridge.upsertNewsArticles(sampleArticles);
    assert.equal(upserted.upserted, 3);

    // Query all with pagination limit=2, page=1
    const resPage1 = await h.app.handleRequest({
      method: "GET",
      url: "/api/farsi-news?category=all&page=1&limit=2",
      headers: {},
    });
    assert.equal(resPage1.status, 200);
    const json1 = await resPage1.json();
    assert.equal(json1.status, "success");
    assert.equal(json1.data.length, 2);
    assert.deepEqual(json1.category_counts, { all: 3, crypto: 1, forex: 1, economy: 1 });
    assert.deepEqual(json1.pagination, { page: 1, limit: 2, total: 3, hasMore: true });

    const btcArt = json1.data.find((a) => a.category === "crypto");
    assert.ok(btcArt);
    assert.equal(btcArt.title, "بیت‌کوین رکورد زد", "duplicated Farsi title must be deduplicated");
    assert.equal(btcArt.image, "https://cdn.example.com/btc.jpg");
    assert.equal(btcArt.ai_status, "ready");
    assert.equal(btcArt.ai_provider, "groq");
    assert.equal(btcArt.source_name, "کوین‌دسک");
    assert.equal(btcArt.sentiment, "bullish");
    assert.equal(btcArt.impact, "high");
    assert.deepEqual(btcArt.coins, ["BTC", "ETH"]);
    assert.equal(btcArt.importance_score, 92);
    assert.deepEqual(btcArt.importance_tags, ["etf", "ath"]);
    assert.ok(typeof btcArt.time_ago === "string" && btcArt.time_ago.length > 0);
    assert.ok(typeof btcArt.pub_date === "string" && btcArt.pub_date.length > 0);

    // Filter by category=forex
    const resFx = await h.app.handleRequest({
      method: "GET",
      url: "/api/farsi-news?category=forex",
      headers: {},
    });
    assert.equal(resFx.status, 200);
    const jsonFx = await resFx.json();
    assert.equal(jsonFx.data.length, 1);
    assert.equal(jsonFx.data[0].category, "forex");
    assert.equal(jsonFx.pagination.total, 1);
    assert.equal(jsonFx.pagination.hasMore, false);
    assert.equal(jsonFx.pagination.limit, 30, "default limit must be 30");
  });

  it("11. Farsi News S2S pull-through, singleFlight, 30s cooldown, Cold Start recovery, Cloudflare outage fallback, detail/view endpoints, and AI Assistant context merge", async () => {
    let clock = 1_760_500_000_000;
    let s2sPullCalls = 0;
    let cfDown = false;

    const remoteArticles = [
      {
        title: "اتریوم آپدیت جدید را فعال کرد",
        title_en: "Ethereum activates upgrade",
        description: "جزئیات ارتقای شبکه اتریوم",
        ai_summary: "تأثیر مثبت بر کارمزد لایه دوم",
        ai_status: "ready",
        ai_provider: "gemini",
        source: "Decrypt",
        source_name: "دیکریپت",
        category: "crypto",
        image: "https://cdn.example.com/eth-upgrade.png",
        url: "https://news.example.com/eth-upgrade",
        sentiment: "bullish",
        impact: "high",
        coins: ["ETH"],
        importance_score: 95,
        importance_tags: ["upgrade"],
        published_at: "2026-12-09T19:00:00Z",
      },
    ];

    let capturedAssistantBody = null;
    const h = await setupHarness({
      nowMs: () => clock,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes("/internal/s2s/farsi-news")) {
          s2sPullCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          // Verify signed S2S headers are present
          assert.ok(init?.headers?.["X-S2S-Signature"], "S2S outbound pull must be signed");
          assert.equal(init?.headers?.["X-S2S-Action"], "fetch_farsi_news");
          if (cfDown) return jsonResponse({ error: "cf_down" }, 503);
          return jsonResponse({ status: "success", data: remoteArticles });
        }
        if (u.includes("/internal/s2s/assistant/chat")) {
          capturedAssistantBody = JSON.parse(String(init?.body || "{}"));
          return jsonResponse({ status: "success", reply: "تحلیل خبر اتریوم آماده شد.", provider: "groq" });
        }
        return jsonResponse({}, 503);
      },
    });

    // 11a. Concurrent cold pulls coalesce via singleFlight -> 1 S2S call
    const [p1, p2] = await Promise.all([
      h.bridge.getFarsiNews({ category: "all", limit: 10 }),
      h.bridge.getFarsiNews({ category: "all", limit: 10 }),
    ]);
    assert.equal(s2sPullCalls, 1, "concurrent S2S news pulls must coalesce via singleFlight");
    assert.equal(p1.data.length, 1);
    assert.equal(p2.data.length, 1);
    const articleId = p1.data[0].id;
    assert.ok(articleId.startsWith("news_"), "deterministic ID must be generated when remote omits id");

    // 11b. Verify meta persisted in app_content under __cache_news_meta_v1:<id>
    const metaRow = await h.rawDb.get(`SELECT sections FROM app_content WHERE id = :id`, {
      ":id": `__cache_news_meta_v1:${articleId}`,
    });
    assert.ok(metaRow);
    const parsedMeta = JSON.parse(metaRow.sections);
    assert.equal((parsedMeta.data || parsedMeta).image, "https://cdn.example.com/eth-upgrade.png");

    // 11c. 30s cooldown prevents immediate forced refresh storm
    clock += 10_000;
    await h.bridge.getFarsiNews({ category: "all", limit: 10, refreshFromCloudflare: true });
    assert.equal(s2sPullCalls, 1, "30s pull cooldown must throttle rapid re-pulls");

    // 11d. Cold start recovery + Cloudflare outage fallback -> proves real post-TTL pull attempt + SQLite fallback
    cfDown = true;
    clock += 400_000; // past 5-min freshness TTL & 30s cooldown
    let coldFetchAttempts = 0;
    const coldBridge = h.bridgeMod.createCloudflareBridge({
      privilegedGateway: h.privilegedGateway,
      publicDb: h.publicDb,
      cloudflareBaseUrl: "https://cf-worker.example.invalid",
      fetchImpl: async (url) => {
        if (String(url).includes("/internal/s2s/farsi-news")) {
          coldFetchAttempts += 1;
        }
        return jsonResponse({ error: "cf_down" }, 503);
      },
      nowFn: () => clock,
    });
    const fallbackRes = await coldBridge.getFarsiNews({ category: "all", limit: 10 });
    assert.equal(coldFetchAttempts, 1, "post-TTL coldBridge must actually attempt Cloudflare S2S pull before falling back to SQLite");
    assert.equal(fallbackRes.status, "success");
    assert.equal(fallbackRes.source, "sqlite_news_cache");
    assert.equal(fallbackRes.data.length, 1);
    assert.equal(fallbackRes.data[0].id, articleId);
    assert.equal(fallbackRes.data[0].image, "https://cdn.example.com/eth-upgrade.png");

    // 11d-2. Per-call options.nowMs must take priority over constructor nowFn
    const withinCooldownRes = await coldBridge.getFarsiNews({
      category: "all",
      limit: 10,
      nowMs: clock + 5_000,
    });
    assert.equal(coldFetchAttempts, 1, "per-call nowMs within 30s cooldown must skip pull");
    assert.equal(withinCooldownRes.source, "sqlite_news_cache");

    const pastCooldownOverrideRes = await coldBridge.getFarsiNews({
      category: "all",
      limit: 10,
      nowMs: clock + 40_000,
    });
    assert.equal(coldFetchAttempts, 2, "per-call nowMs past 30s cooldown must override constructor nowFn and trigger pull");
    assert.equal(pastCooldownOverrideRes.status, "success");
    assert.equal(pastCooldownOverrideRes.source, "sqlite_news_cache");
    assert.equal(pastCooldownOverrideRes.data.length, 1);

    // 11e. Article detail & view endpoints + AI Assistant s2s_context merge
    const initData = await h.signUser(88001, "Alpha");
    const detailRes = await h.app.handleRequest({
      method: "GET",
      url: `/api/farsi-news/${articleId}`,
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.article.id, articleId);
    assert.equal(detailJson.article.image, "https://cdn.example.com/eth-upgrade.png");
    assert.equal(detailJson.article.importance_score, 95);

    const viewRes = await h.app.handleRequest({
      method: "POST",
      url: `/api/farsi-news/${articleId}/view`,
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(viewRes.status, 200);

    const aiRes = await h.bridge.forwardAssistantChat({
      userId: "88001",
      message: "این خبر رو تحلیل کن",
      context: { article_id: articleId },
      history: [],
    });
    assert.equal(aiRes.status, "success");
    assert.ok(capturedAssistantBody?.s2s_context?.article_context);
    assert.equal(capturedAssistantBody.s2s_context.article_context.image, "https://cdn.example.com/eth-upgrade.png");
    assert.equal(capturedAssistantBody.s2s_context.article_context.importance_score, 95);
    assert.equal(capturedAssistantBody.s2s_context.news_items[0].image, "https://cdn.example.com/eth-upgrade.png");
  });

  it("12. S2S News Ingest (POST /api/internal/s2s/news/ingest): deterministic ID, default category 'crypto', metadata persistence, idempotent upsert", async () => {
    const h = await setupHarness();
    const payload = {
      articles: [
        {
          title: "خبر فوری بازار رمزارز خبر فوری بازار رمزارز",
          description: "متن خبر فوری",
          source: "CoinTelegraph",
          url: "https://ct.example.com/breaking-1",
          image: "https://cdn.example.com/breaking-1.webp",
          importance_score: 85,
          importance_tags: ["breaking", "btc"],
          coins: ["BTC"],
        },
      ],
    };
    const bodyRaw = JSON.stringify(payload);
    const signed1 = await h.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "ingest_news",
      bodyRaw,
    });

    const ingest1 = await h.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: { "content-type": "application/json", ...signed1.headers },
      body: bodyRaw,
    });
    assert.equal(ingest1.status, 200);
    const j1 = await ingest1.json();
    assert.equal(j1.ingested, 1);

    // Re-ingest same URL with updated description (new nonce/signature) -> idempotent single row
    const payload2 = {
      articles: [
        {
          ...payload.articles[0],
          description: "متن به‌روزرسانی‌شده",
          importance_score: 91,
        },
      ],
    };
    const bodyRaw2 = JSON.stringify(payload2);
    const signed2 = await h.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "ingest_news",
      bodyRaw: bodyRaw2,
    });
    const ingest2 = await h.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: { "content-type": "application/json", ...signed2.headers },
      body: bodyRaw2,
    });
    assert.equal(ingest2.status, 200);

    const rows = await h.rawDb.all(`SELECT * FROM news_articles`);
    assert.equal(rows.length, 1, "re-ingesting same URL must upsert idempotently");
    assert.equal(rows[0].category, "crypto", "missing category must default to crypto");
    assert.equal(rows[0].title, "خبر فوری بازار رمزارز");
    assert.equal(rows[0].summary, "متن به‌روزرسانی‌شده");

    const meta = await h.rawDb.get(`SELECT sections FROM app_content WHERE id = :id`, {
      ":id": `__cache_news_meta_v1:${rows[0].id}`,
    });
    assert.ok(meta);
    const metaObj = JSON.parse(meta.sections);
    assert.equal((metaObj.data || metaObj).importance_score, 91);
    assert.equal((metaObj.data || metaObj).image, "https://cdn.example.com/breaking-1.webp");
  });

  it("13. Batch 4B Mission Evidence preserved for visit_market (/api/charts/resolve, /api/market/price) and read_news (/api/farsi-news/:id, /view)", async () => {
    const h = await setupHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("scanner.tradingview.com/crypto/scan")) {
          return jsonResponse({ data: [{ s: "BINANCE:BTCUSDT", d: [95000] }] });
        }
        if (u.includes("api.bybit.com/v5/market/tickers")) {
          return jsonResponse({ retCode: 0, result: { list: [{ lastPrice: "95000" }] } });
        }
        return jsonResponse({}, 404);
      },
    });

    await h.bridge.upsertNewsArticles([
      {
        id: "news_mission_1",
        title: "خبر تست ماموریت",
        description: "توضیح",
        category: "crypto",
        url: "https://example.com/mission-news-1",
      },
    ]);

    const initData = await h.signUser(88001, "Alpha");

    const chartRes = await h.app.handleRequest({
      method: "GET",
      url: "/api/charts/resolve?symbol=BTC",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(chartRes.status, 200);

    const priceRes = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/price?symbol=BTC",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(priceRes.status, 200);

    const newsDetailRes = await h.app.handleRequest({
      method: "GET",
      url: "/api/farsi-news/news_mission_1",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(newsDetailRes.status, 200);

    const newsViewRes = await h.app.handleRequest({
      method: "POST",
      url: "/api/farsi-news/news_mission_1/view",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(newsViewRes.status, 200);

    const evidenceRows = await h.rawDb.all(
      `SELECT nonce, "action" FROM _s2s_nonces WHERE nonce LIKE 'mev:88001:%' ORDER BY nonce ASC`
    );
    const nonces = evidenceRows.map((r) => r.nonce);
    assert.ok(nonces.some((k) => k.includes("visit_market")), "visit_market mission evidence must be recorded");
    assert.ok(nonces.some((k) => k.includes("read_news")), "read_news mission evidence must be recorded");
  });

  it("14. /api/market/prices Zone 3 Telegram Auth (401 unauth, spoof rejected) + independent per-user 60/min rate limit (429 + Retry-After)", async () => {
    let clock = 1_760_600_000_000;
    const h = await setupHarness({
      nowMs: () => clock,
      fetchImpl: async (url) => {
        if (String(url).includes("api.bybit.com/v5/market/tickers")) {
          return jsonResponse({ retCode: 0, result: { list: [{ lastPrice: "95100" }] } });
        }
        return jsonResponse({}, 404);
      },
    });

    // 14a. Unauthenticated request -> 401
    const unauth = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/prices?symbols=BTC&user_id=88001",
      headers: {},
    });
    assert.equal(unauth.status, 401, "unauthenticated /api/market/prices must fail closed with 401");

    // 14b. Spoofed x-telegram-init-data -> 401
    const spoofed = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/prices?symbols=BTC",
      headers: { "x-telegram-init-data": "user=%7B%22id%22%3A88001%7D&auth_date=1760600000&hash=deadbeef" },
    });
    assert.equal(spoofed.status, 401, "forged initData must fail closed with 401");

    // 14c. RPC mode rejects missing platform ctx.initData even if spoofed header/query present
    globalThis.__TEST_SDK_DB__ = h.rawDb;
    globalThis.__TEST_SDK_FETCH__ = async () => jsonResponse({ retCode: 0, result: { list: [{ lastPrice: "95100" }] } });
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb: h.rawDb });
    const rpcNoAuth = await rpcHandler(
      { method: "GET", path: "/api/market/prices?symbols=BTC&user_id=88001" },
      {}
    );
    assert.equal(rpcNoAuth.status, 401);

    // 14d. Valid Telegram Auth succeeds for 60 requests, 61st returns 429 with Retry-After, isolated per user
    const initA = await h.signUser(88001, "Alpha");
    const initB = await h.signUser(88002, "Beta");

    for (let i = 1; i <= 60; i += 1) {
      const r = await h.app.handleRequest({
        method: "GET",
        url: "/api/market/prices?symbols=BTC",
        headers: { "x-telegram-init-data": initA },
      });
      assert.equal(r.status, 200, `User A request #${i} should succeed`);
    }

    const r61 = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/prices?symbols=BTC",
      headers: { "x-telegram-init-data": initA },
    });
    assert.equal(r61.status, 429, "User A 61st request within 60s must return 429");
    assert.ok(Number(r61.headers.get("Retry-After")) >= 1, "429 must include Retry-After header");

    // User B is unaffected (independent per-user counter)
    const rUserB = await h.app.handleRequest({
      method: "GET",
      url: "/api/market/prices?symbols=BTC",
      headers: { "x-telegram-init-data": initB },
    });
    assert.equal(rUserB.status, 200, "User B must have independent rate limit bucket");
  });

  it("15. S2S Security: invalid signature 401, nonce replay 409, path/action mismatch 403, RPC /api/internal spoofing 403, missing secret 503", async () => {
    const h = await setupHarness();
    const bodyRaw = JSON.stringify({ articles: [{ title: "Test", url: "https://example.com/s2s-sec" }] });

    const validSigned = await h.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "ingest_news",
      bodyRaw,
    });

    // 15a. Invalid HMAC signature -> 401
    const badSig = await h.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: {
        "content-type": "application/json",
        ...validSigned.headers,
        "X-S2S-Signature": "0".repeat(64),
      },
      body: bodyRaw,
    });
    assert.equal(badSig.status, 401);

    // 15b. Valid call succeeds (200), replaying same nonce -> 409
    const okRes = await h.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: { "content-type": "application/json", ...validSigned.headers },
      body: bodyRaw,
    });
    assert.equal(okRes.status, 200);

    const replayRes = await h.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: { "content-type": "application/json", ...validSigned.headers },
      body: bodyRaw,
    });
    assert.equal(replayRes.status, 409);

    // 15c. Action mismatch (signed for wrong action) -> 403
    const wrongActionSigned = await h.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "wrong_action_name",
      bodyRaw,
    });
    const mismatchRes = await h.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: { "content-type": "application/json", ...wrongActionSigned.headers },
      body: bodyRaw,
    });
    assert.equal(mismatchRes.status, 403);

    // 15d. RPC gateway blocks /api/internal/... spoofing with 403
    globalThis.__TEST_SDK_DB__ = h.rawDb;
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb: h.rawDb });
    const rpcInternal = await rpcHandler(
      { method: "POST", path: "/api/internal/s2s/news/ingest", body: { articles: [] } },
      {}
    );
    assert.equal(rpcInternal.status, 403);

    // 15e. Missing S2S secret -> fail-closed 503
    const hNoSecret = await setupHarness({ s2sSecret: null });
    const noSecRes = await hNoSecret.app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: { "content-type": "application/json", ...validSigned.headers },
      body: bodyRaw,
    });
    assert.equal(noSecRes.status, 503);
  });

  it("16. Zero PostgreSQL/Supabase references & pure V8 isolate static safety on main Telegram Serverless path", async () => {
    const files = [
      "tgcloud/lib/market-data-engine.js",
      "tgcloud/lib/cloudflare-bridge.js",
      "tgcloud/lib/core-endpoints.js",
      "tgcloud/lib/router.js",
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, " ");
      assert.equal(/\bfrom\s+["']node:/.test(src), false, `${rel} must not import node:*`);
      assert.equal(/\bprocess\.env\b/.test(codeOnly), false, `${rel} must not use process.env`);
      assert.equal(/\bBuffer\b/.test(codeOnly), false, `${rel} must not use Buffer`);
      assert.equal(/\brequire\s*\(/.test(src), false, `${rel} must not call require()`);
      assert.equal(
        /\b@neondatabase\/serverless\b|\bsupabase\b|\bpg\.Pool\b|\bcreatePool\b|\bDATABASE_URL\b/i.test(codeOnly),
        false,
        `${rel} must have zero PostgreSQL/Supabase runtime dependencies`
      );
      assert.equal(
        /\bBEGIN\s+TRANSACTION\b|\bBEGIN\s+IMMEDIATE\b|\bCOMMIT\b/i.test(codeOnly),
        false,
        `${rel} must not use explicit SQLite BEGIN/COMMIT statements`
      );
    }
  });
});
