"use strict";

/**
 * Phase 5G — Telegram Serverless API Gateway (`tgcloud/endpoints/rpc.js`),
 * Router Trusted Auth Adaptation (`tgcloud/lib/router.js`),
 * Bootstrap Compatibility (`tgcloud/lib/core-endpoints.js`), and
 * Transparent Frontend RPC Transport (`shared-utils.js`) Test Suite.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

// Register virtual `sdk/db`, `sdk/api`, `sdk/fetch`, `sdk` hooks and ESM loader for `tgcloud/**/*.js`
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
        source: `
          export const db = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_DB__;
              if (!active || typeof active[prop] !== "function") {
                throw new Error("Virtual sdk/db." + String(prop) + " is not configured");
              }
              return (...args) => active[prop](...args);
            }
          });
          export default db;
        `,
      };
    }
    if (url === "virtual:sdk/fetch") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function fetch(...args) {
            if (typeof globalThis.__TEST_SDK_FETCH__ === "function") {
              return await globalThis.__TEST_SDK_FETCH__(...args);
            }
            return await globalThis.fetch(...args);
          }
          export default fetch;
        `,
      };
    }
    if (url === "virtual:sdk/api") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const api = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_API__;
              if (active && typeof active[prop] === "function") {
                return (...args) => active[prop](...args);
              }
              return undefined;
            }
          });
          export default api;
        `,
      };
    }
    if (url === "virtual:sdk") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export default {};`,
      };
    }
    if (url.startsWith("file://") && url.includes("/tgcloud/") && url.endsWith(".js")) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(new URL(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});

function createSqliteSdkAdapter(sqliteDb) {
  function normalizeParams(sql, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return params ?? {};
    }
    const used = {};
    for (const [k, v] of Object.entries(params)) {
      const bare = k.replace(/^[:@$]/, "");
      if (new RegExp(`[:@$]${bare}\\b`).test(sql)) {
        used[`:${bare}`] = v === undefined ? null : v;
      }
    }
    return used;
  }

  return {
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        sqliteDb.exec(trimmed);
        return { rowsAffected: 1, lastInsertRowid: 0 };
      }
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const info = stmt.run(bound);
      return {
        rowsAffected: Number(info.changes ?? 0),
        lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      };
    },
    async get(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row ?? null;
    },
    async all(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return rows ?? [];
    },
  };
}

describe("Phase 5G — Telegram Serverless RPC Gateway, Trusted Auth, Bootstrap & Transport Suite", () => {
  it("1. Valid RPC calls to GET /api/health, GET /api/system/status, GET /api/market, GET /api/market/overview, and GET /api/forex succeed without auth (and fail closed with 503 when providers are down with empty cache)", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    globalThis.__TEST_SDK_DB__ = rawDb;

    const jsonRes = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return body;
      },
      async text() {
        return JSON.stringify(body);
      },
    });

    globalThis.__TEST_SDK_FETCH__ = async (url) => {
      const u = String(url || "");
      if (u.includes("api.coingecko.com/api/v3/coins/markets")) {
        return jsonRes([
          { id: "bitcoin", symbol: "btc", name: "Bitcoin", current_price: 92500, market_cap: 1830000000000, total_volume: 42000000000, price_change_percentage_24h: 2.4, circulating_supply: 19800000, market_cap_rank: 1, image: "https://assets.example/btc.png" },
          { id: "ethereum", symbol: "eth", name: "Ethereum", current_price: 3420, market_cap: 411000000000, total_volume: 19000000000, price_change_percentage_24h: 1.8, circulating_supply: 120000000, market_cap_rank: 2, image: "https://assets.example/eth.png" },
          { id: "solana", symbol: "sol", name: "Solana", current_price: 215, market_cap: 102000000000, total_volume: 6500000000, price_change_percentage_24h: 4.1, circulating_supply: 474000000, market_cap_rank: 3, image: "https://assets.example/sol.png" },
          { id: "binancecoin", symbol: "bnb", name: "BNB", current_price: 680, market_cap: 98000000000, total_volume: 2100000000, price_change_percentage_24h: 0.9, circulating_supply: 144000000, market_cap_rank: 4, image: "https://assets.example/bnb.png" },
          { id: "ripple", symbol: "xrp", name: "XRP", current_price: 2.35, market_cap: 135000000000, total_volume: 7400000000, price_change_percentage_24h: -0.6, circulating_supply: 57400000000, market_cap_rank: 5, image: "https://assets.example/xrp.png" },
        ]);
      }
      if (u.includes("api.coingecko.com/api/v3/global")) {
        return jsonRes({
          data: {
            total_market_cap: { usd: 3280000000000 },
            total_volume: { usd: 148000000000 },
            market_cap_percentage: { btc: 55.8, eth: 12.6 },
            market_cap_change_percentage_24h_usd: 1.92,
            active_cryptocurrencies: 14200,
          },
        });
      }
      if (u.includes("api.alternative.me/fng")) {
        return jsonRes({ data: [{ value: "66", value_classification: "Greed" }] });
      }
      if (u.includes("api.frankfurter.app/latest")) {
        return jsonRes({
          base: "USD",
          rates: { EUR: 0.92, GBP: 0.79, JPY: 152.4, CHF: 0.88, CAD: 1.39, AUD: 1.53, NZD: 1.68 },
        });
      }
      if (u.includes("api.frankfurter.app/")) {
        return jsonRes({
          base: "USD",
          rates: {
            "2026-12-01": { EUR: 0.915, GBP: 0.788, JPY: 151.8, CHF: 0.878, CAD: 1.385, AUD: 1.525, NZD: 1.675 },
          },
        });
      }
      if (u.includes("query1.finance.yahoo.com/v8/finance/chart/")) {
        return jsonRes({
          chart: {
            result: [{ meta: { regularMarketPrice: 2650.5, chartPreviousClose: 2635.0 } }],
          },
        });
      }
      return jsonRes({ error: "not_mocked" }, 503);
    };

    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const healthRes = await rpcHandler({ method: "GET", path: "/api/health" }, {});
    assert.strictEqual(healthRes.__rpc_envelope, true);
    assert.strictEqual(healthRes.status, 200);
    assert.strictEqual(healthRes.ok, true);
    assert.strictEqual(healthRes.body.status, "ok");
    assert.strictEqual(healthRes.body.runtime, "telegram-serverless");
    assert.strictEqual(healthRes.body.database_ready, true);

    const sysRes = await rpcHandler({ method: "GET", path: "/api/system/status" }, {});
    assert.strictEqual(sysRes.status, 200);
    assert.strictEqual(sysRes.body.status, "ok");
    assert.strictEqual(sysRes.body.maintenance.enabled, false);

    const mktRes = await rpcHandler({ method: "GET", path: "/api/market" }, {});
    assert.strictEqual(mktRes.status, 200);
    assert.strictEqual(mktRes.body.status, "success");
    assert.ok(Array.isArray(mktRes.body.data) && mktRes.body.data.length >= 5);
    assert.strictEqual(mktRes.body.data[0].symbol, "BTC");

    const ovRes = await rpcHandler({ method: "GET", path: "/api/market/overview" }, {});
    assert.strictEqual(ovRes.status, 200);
    assert.strictEqual(ovRes.body.status, "success");
    assert.ok(ovRes.body.totalMarketCap > 0);
    assert.strictEqual(ovRes.body.fearGreedValue, 66);

    const fxRes = await rpcHandler({ method: "GET", path: "/api/forex" }, {});
    assert.strictEqual(fxRes.status, 200);
    assert.strictEqual(fxRes.body.status, "success");
    assert.strictEqual(fxRes.body.data.length, 29);

    // Explicit no-cache 503 check when all upstream providers fail
    const offlineSqlite = new DatabaseSync(":memory:");
    const offlineRawDb = createSqliteSdkAdapter(offlineSqlite);
    await migrateUp(offlineRawDb);
    globalThis.__TEST_SDK_DB__ = offlineRawDb;
    globalThis.__TEST_SDK_FETCH__ = async () => ({ ok: false, status: 503 });
    const offlineRpc = createRpcEndpointHandler({ rawDb: offlineRawDb });

    const offlineMkt = await offlineRpc({ method: "GET", path: "/api/market" }, {});
    assert.strictEqual(offlineMkt.status, 503);
    assert.strictEqual(offlineMkt.body.status, "error");

    const offlineOv = await offlineRpc({ method: "GET", path: "/api/market/overview" }, {});
    assert.strictEqual(offlineOv.status, 503);
    assert.strictEqual(offlineOv.body.status, "error");

    const offlineFx = await offlineRpc({ method: "GET", path: "/api/forex" }, {});
    assert.strictEqual(offlineFx.status, 200);
    assert.strictEqual(offlineFx.body.data.length, 29);
    assert.ok(offlineFx.body.data.every((p) => p.price === 0 && p.change === 0));
  });

  it("2 & 3. Valid RPC calls to POST /api/users/bootstrap and GET /api/users/me return complete app.js bootstrap contract", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const nowSec = Math.floor(Date.now() / 1000);
    const verifiedInitData = {
      user: {
        id: 76599340,
        username: "alpha_tester",
        first_name: "Alpha",
        last_name: "Account",
        language_code: "fa",
        is_premium: false,
      },
      auth_date: nowSec,
      query_id: "AAH_TEST_1",
      start_param: null,
    };

    const bootRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        body: {
          username: "alpha_tester",
          first_name: "Alpha",
          last_name: "Account",
          lang: "fa",
        },
      },
      { initData: verifiedInitData }
    );

    assert.strictEqual(bootRes.status, 200);
    assert.strictEqual(bootRes.ok, true);
    const b = bootRes.body;
    assert.strictEqual(b.status, "success");
    assert.ok(b.user && typeof b.user === "object");
    assert.strictEqual(b.user.id, "76599340");
    assert.strictEqual(b.user.user_id, "76599340");
    assert.strictEqual(b.user.telegram_id, "76599340");
    assert.strictEqual(b.user.username, "alpha_tester");
    assert.strictEqual(b.user.first_name, "Alpha");
    assert.strictEqual(b.user.last_name, "Account");
    assert.strictEqual(b.user.lang, "fa");
    assert.strictEqual(b.user.channel_joined, false);
    assert.strictEqual(b.user.is_premium, false);
    assert.strictEqual(b.user.is_admin, false);
    assert.strictEqual(b.user.beta_popup_seen, true);
    assert.deepStrictEqual(b.watchlist, []);
    assert.strictEqual(b.channel_joined, false);
    assert.strictEqual(b.is_admin, false);
    assert.strictEqual(b.is_premium, false);
    assert.strictEqual(b.wallet_balance, 0);
    assert.strictEqual(b.wallet_changed, false);
    assert.strictEqual(b.referral_attributed, false);

    // Seed watchlist items and verify GET /api/users/me returns the exact same shape
    await rpcHandler(
      {
        method: "PUT",
        path: "/api/watchlist",
        body: { symbols: ["BTC", "ETH", "SOL"] },
      },
      { initData: verifiedInitData }
    );

    const meRes = await rpcHandler(
      { method: "GET", path: "/api/users/me" },
      { initData: verifiedInitData }
    );
    assert.strictEqual(meRes.status, 200);
    assert.strictEqual(meRes.body.status, "success");
    assert.strictEqual(meRes.body.user.id, "76599340");
    assert.deepStrictEqual(meRes.body.watchlist, ["BTC", "ETH", "SOL"]);
    assert.strictEqual(meRes.body.channel_joined, false);
    assert.strictEqual(meRes.body.is_admin, false);
    assert.strictEqual(meRes.body.is_premium, false);
    assert.strictEqual(meRes.body.wallet_balance, 0);
    assert.strictEqual(meRes.body.wallet_changed, false);
  });

  it("4, 5, 6 & 7. Correctly derives channel_joined, is_admin, is_premium, and wallet_balance from SQLite while ignoring client body privilege claims", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { creditTokens } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const nowSec = Math.floor(Date.now() / 1000);
    const userInitData = {
      user: {
        id: 76599340,
        username: "member_vip_admin",
        first_name: "Amir",
        last_name: "Pro",
        language_code: "fa",
      },
      auth_date: nowSec,
    };

    // Attempt to spoof channel_joined=true, is_admin=true, is_premium=true in request body when DB has none
    const unjoinedRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        body: {
          channel_joined: true,
          is_admin: true,
          is_premium: true,
          wallet_balance: 999999,
        },
      },
      { initData: userInitData }
    );
    assert.strictEqual(unjoinedRes.status, 200);
    assert.strictEqual(unjoinedRes.body.channel_joined, false);
    assert.strictEqual(unjoinedRes.body.user.channel_joined, false);
    assert.strictEqual(unjoinedRes.body.is_admin, false);
    assert.strictEqual(unjoinedRes.body.user.is_admin, false);
    assert.strictEqual(unjoinedRes.body.is_premium, false);
    assert.strictEqual(unjoinedRes.body.user.is_premium, false);
    assert.strictEqual(unjoinedRes.body.wallet_balance, 0);

    // Non-admin attempt to call admin endpoint must fail with 403 FORBIDDEN_ADMIN_ONLY
    const forbiddenAdminRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: { title_fa: "Test", title_en: "Test" },
      },
      { initData: userInitData }
    );
    assert.strictEqual(forbiddenAdminRes.status, 403);
    assert.strictEqual(forbiddenAdminRes.body.code, "FORBIDDEN_ADMIN_ONLY");

    // Now update SQLite: channel_joined = 1, active admin row in `admins`, active VIP row in `membership_users`, and credit 250 AB tokens
    await rawDb.run(
      `UPDATE users SET channel_joined = 1, channel_verified_at = unixepoch() WHERE telegram_id = :uid`,
      { ":uid": "76599340" }
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, active) VALUES (:uid, 'super_admin', 1)`,
      { ":uid": "76599340" }
    );
    await rawDb.run(
      `INSERT INTO membership_users (telegram_id, membership_level, membership_status, updated_at)
       VALUES (:uid, 'VIP', 'APPROVED', unixepoch())`,
      { ":uid": "76599340" }
    );
    await creditTokens(rawDb, {
      userId: "76599340",
      amount: 250,
      txType: "admin_grant",
      refId: "grant:76599340:test1",
      description: "Initial test balance",
      source: "test_suite",
    });

    const elevatedRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        body: {},
      },
      { initData: userInitData }
    );
    assert.strictEqual(elevatedRes.status, 200);
    assert.strictEqual(elevatedRes.body.channel_joined, true);
    assert.strictEqual(elevatedRes.body.user.channel_joined, true);
    assert.strictEqual(elevatedRes.body.is_admin, true);
    assert.strictEqual(elevatedRes.body.user.is_admin, true);
    assert.strictEqual(elevatedRes.body.is_premium, true);
    assert.strictEqual(elevatedRes.body.user.is_premium, true);
    assert.strictEqual(elevatedRes.body.wallet_balance, 250);

    // Admin endpoint now succeeds for verified admin
    const adminOkRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: { title_fa: "کمپین تست", title_en: "Test Campaign", starts_at: "2026-08-01T00:00:00Z", status: "PUBLISHED" },
      },
      { initData: userInitData }
    );
    assert.strictEqual(adminOkRes.status, 200);
    assert.strictEqual(adminOkRes.body.status, "success");
  });

  it("8 & 9. Enforces fail-closed ctx.initData verification on authenticated routes, ignores forged X-Telegram-Init-Data headers, and prevents cross-user spoofing", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    // Missing ctx.initData
    const noAuthRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        headers: {
          "x-telegram-init-data": "user=%7B%22id%22%3A76599340%7D&auth_date=9999999999&hash=forged",
        },
        body: { user_id: "76599340" },
      },
      {}
    );
    assert.strictEqual(noAuthRes.status, 401);
    assert.strictEqual(noAuthRes.body.code, "MISSING_INIT_DATA");

    // Invalid non-numeric user.id in ctx.initData
    const badIdRes = await rpcHandler(
      { method: "GET", path: "/api/users/me" },
      { initData: { user: { id: "not_a_number" }, auth_date: Math.floor(Date.now() / 1000) } }
    );
    assert.strictEqual(badIdRes.status, 401);
    assert.strictEqual(badIdRes.body.code, "INVALID_USER_ID");

    // Expired auth_date (> 86400s old)
    const expiredRes = await rpcHandler(
      { method: "GET", path: "/api/users/me" },
      { initData: { user: { id: 76599340 }, auth_date: Math.floor(Date.now() / 1000) - 90000 } }
    );
    assert.strictEqual(expiredRes.status, 401);
    assert.strictEqual(expiredRes.body.code, "EXPIRED_INIT_DATA");

    // Future auth_date (> 300s in future)
    const futureRes = await rpcHandler(
      { method: "GET", path: "/api/users/me" },
      { initData: { user: { id: 76599340 }, auth_date: Math.floor(Date.now() / 1000) + 3600 } }
    );
    assert.strictEqual(futureRes.status, 401);
    assert.strictEqual(futureRes.body.code, "FUTURE_AUTH_DATE");

    // Spoofed user_id in request body is ignored in favor of ctx.initData.user.id
    const nowSec = Math.floor(Date.now() / 1000);
    const userAInit = {
      user: { id: 11111111, username: "user_a", first_name: "UserA" },
      auth_date: nowSec,
    };
    const spoofRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        body: { user_id: "22222222", telegram_id: "22222222" },
      },
      { initData: userAInit }
    );
    assert.strictEqual(spoofRes.status, 200);
    assert.strictEqual(spoofRes.body.user.id, "11111111");
    assert.strictEqual(spoofRes.body.user.user_id, "11111111");

    const victimRow = await rawDb.get(`SELECT telegram_id FROM users WHERE telegram_id = '22222222'`);
    assert.strictEqual(victimRow, null, "Spoofed target user_id must never be created or modified");
  });

  it("10. Rejects disallowed methods, path traversal, external URLs, internal/webhook routes, unknown routes, and oversized payloads", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler, MAX_RPC_BODY_BYTES } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    // Unsupported HTTP method
    const badMethod = await rpcHandler({ method: "TRACE", path: "/api/health" }, {});
    assert.strictEqual(badMethod.status, 405);
    assert.strictEqual(badMethod.body.code, "RPC_METHOD_NOT_ALLOWED");

    // Path traversal sequences
    for (const badPath of [
      "/api/users/../internal/s2s/alerts/trigger",
      "/api/%2e%2e/secrets",
      "/api/users\\me",
      "/api/users/bootstrap\0",
    ]) {
      const res = await rpcHandler({ method: "GET", path: badPath }, {});
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, "RPC_PATH_TRAVERSAL_FORBIDDEN");
    }

    // External URL / protocol injection
    for (const extUrl of [
      "https://evil.example/api/health",
      "http://127.0.0.1/api/health",
      "//evil.example/api/health",
    ]) {
      const res = await rpcHandler({ method: "GET", path: extUrl }, {});
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, "RPC_EXTERNAL_URL_FORBIDDEN");
    }

    // Recursive /api/rpc call
    const recursiveRes = await rpcHandler({ method: "POST", path: "/api/rpc" }, {});
    assert.strictEqual(recursiveRes.status, 400);
    assert.strictEqual(recursiveRes.body.code, "RPC_RECURSIVE_PATH_FORBIDDEN");

    // Internal S2S and webhook routes forbidden over RPC
    for (const internalPath of ["/telegram", "/api/internal/s2s/alerts/trigger", "/api/internal/s2s/news/ingest"]) {
      const res = await rpcHandler({ method: "POST", path: internalPath }, {});
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.code, "RPC_FORBIDDEN_INTERNAL_ROUTE");
    }

    // Unknown route outside allowlist
    const unknownRes = await rpcHandler({ method: "GET", path: "/api/nonexistent/route" }, {});
    assert.strictEqual(unknownRes.status, 404);
    assert.strictEqual(unknownRes.body.code, "RPC_ROUTE_NOT_ALLOWED");

    // Oversized payload (> 256 KB)
    const hugeStr = "x".repeat(MAX_RPC_BODY_BYTES + 1024);
    const largeRes = await rpcHandler(
      { method: "POST", path: "/api/users/bootstrap", body: { junk: hugeStr } },
      {}
    );
    assert.strictEqual(largeRes.status, 413);
    assert.strictEqual(largeRes.body.code, "RPC_PAYLOAD_TOO_LARGE");
  });

  it("11. Frontend RPC Transport Layer (`shared-utils.js`) transparently tunnels `/api/*` calls via POST /api/rpc with TMA Authorization and passes non-API URLs through untouched", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const nowSec = Math.floor(Date.now() / 1000);
    const rawInitDataStr = `query_id=AAH999&user=${encodeURIComponent(
      JSON.stringify({
        id: 76599340,
        first_name: "Alpha",
        last_name: "User",
        username: "alphabtc",
        language_code: "fa",
      })
    )}&auth_date=${nowSec}&hash=deadbeef`;

    const capturedCalls = [];
    const mockBrowserScope = {
      location: {
        origin: "https://app8755978320.tgcloud.ai",
        hostname: "app8755978320.tgcloud.ai",
        hash: "",
      },
      API_BASE: "https://app8755978320.tgcloud.ai",
      Telegram: {
        WebApp: {
          initData: rawInitDataStr,
        },
      },
      btoa: (s) => Buffer.from(s, "binary").toString("base64"),
      TextEncoder,
      URL,
      URLSearchParams,
      Response,
      Blob,
      fetch: async (url, init = {}) => {
        capturedCalls.push({ url, init });
        if (String(url).endsWith("/api/rpc")) {
          const authHeader = init.headers?.Authorization || init.headers?.authorization || "";
          assert.ok(authHeader.startsWith("TMA "), "RPC request must include Authorization: TMA <base64>");
          const decodedInit = Buffer.from(authHeader.slice(4), "base64").toString("utf8");
          assert.strictEqual(decodedInit, rawInitDataStr);

          const rpcInput = JSON.parse(init.body);
          const result = await rpcHandler(rpcInput, {
            initData: {
              user: {
                id: 76599340,
                first_name: "Alpha",
                last_name: "User",
                username: "alphabtc",
                language_code: "fa",
              },
              auth_date: nowSec,
              query_id: "AAH999",
            },
          });
          return new Response(JSON.stringify({ ok: true, result }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ buildId: "TEST_BUILD" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    };
    mockBrowserScope.window = mockBrowserScope;
    mockBrowserScope.globalThis = mockBrowserScope;

    const sharedUtilsSrc = fs.readFileSync(path.join(__dirname, "..", "shared-utils.js"), "utf8");
    vm.runInNewContext(sharedUtilsSrc, mockBrowserScope);

    // 1. Call POST /api/users/bootstrap through wrapped window.fetch
    const bootHttpRes = await mockBrowserScope.fetch(
      "https://app8755978320.tgcloud.ai/api/users/bootstrap",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ user_id: "76599340", lang: "fa" }),
      }
    );
    assert.strictEqual(bootHttpRes.ok, true);
    assert.strictEqual(bootHttpRes.status, 200);
    const bootData = await bootHttpRes.json();
    assert.strictEqual(bootData.status, "success");
    assert.strictEqual(bootData.user.id, "76599340");
    assert.strictEqual(bootData.channel_joined, false);
    assert.strictEqual(bootData.wallet_balance, 0);

    // 2. Call non-API asset `version.json` and verify it bypassed /api/rpc
    const verRes = await mockBrowserScope.fetch("version.json?_t=123");
    assert.strictEqual(verRes.status, 200);
    const verData = await verRes.json();
    assert.strictEqual(verData.buildId, "TEST_BUILD");
    assert.strictEqual(capturedCalls[1].url, "version.json?_t=123");
  });

  it("12. Static V8 Runtime Compatibility Audit: tgcloud/endpoints/rpc.js, router.js, core-endpoints.js, cloudflare-bridge.js, security-boundary.js, and wallet-ledger.js contain zero Node built-ins, zero process.env, and valid relative .js imports", () => {
    const filesToAudit = [
      path.join(__dirname, "..", "tgcloud", "endpoints", "rpc.js"),
      path.join(__dirname, "..", "tgcloud", "lib", "router.js"),
      path.join(__dirname, "..", "tgcloud", "lib", "core-endpoints.js"),
      path.join(__dirname, "..", "tgcloud", "lib", "cloudflare-bridge.js"),
      path.join(__dirname, "..", "tgcloud", "lib", "security-boundary.js"),
      path.join(__dirname, "..", "tgcloud", "lib", "wallet-ledger.js"),
    ];

    for (const filePath of filesToAudit) {
      const src = fs.readFileSync(filePath, "utf8");
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");

      assert.doesNotMatch(stripped, /\bprocess\.env\b/, `${path.basename(filePath)} must not use process.env`);
      assert.doesNotMatch(stripped, /\bBuffer\b/, `${path.basename(filePath)} must not use Node Buffer`);
      assert.doesNotMatch(stripped, /\brequire\s*\(/, `${path.basename(filePath)} must not use CommonJS require()`);
      assert.doesNotMatch(stripped, /from\s+["']node:/, `${path.basename(filePath)} must not import node:* built-ins`);

      const importRe = /from\s+["'](\.[^"']+)["']/g;
      let m;
      while ((m = importRe.exec(stripped)) !== null) {
        assert.ok(
          m[1].endsWith(".js"),
          `${path.basename(filePath)} relative import '${m[1]}' must end with .js`
        );
      }
    }
  });

  it("13. [CRIT-01 + HIGH-01] Channel membership verification: rejects client channel_joined/simulate_join, verifies via getChatMember on explicit test requiredChannel, awards 3 AB referral once, and returns both joined & channel_joined", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");

    let mockChatMemberStatus = "left";
    const getChatMemberCalls = [];
    const mockApiClient = {
      async getChatMember(params) {
        getChatMemberCalls.push(params);
        return { status: mockChatMemberStatus };
      },
    };

    const rpcHandler = createRpcEndpointHandler({ rawDb, apiClient: mockApiClient, requiredChannel: "@test_channel" });
    const nowSec = Math.floor(Date.now() / 1000);

    const inviterInitData = {
      user: { id: 100001, username: "inviter_one", first_name: "Inviter" },
      auth_date: nowSec,
    };
    const inviteeInitData = {
      user: { id: 100002, username: "invitee_two", first_name: "Invitee" },
      auth_date: nowSec,
      start_param: "ref_100001",
    };

    // Bootstrap inviter and referred invitee
    const b1 = await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: inviterInitData });
    assert.strictEqual(b1.status, 200);
    const b2 = await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: inviteeInitData });
    assert.strictEqual(b2.status, 200);
    assert.strictEqual(b2.body.referral_attributed, true);

    // (1) Spoofing channel_joined: true in POST body when getChatMember says "left" MUST NOT verify or pay referral
    const spoofBodyRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/check-join",
        body: { channel_joined: true, joined: true, simulate_join: "1" },
      },
      { initData: inviteeInitData }
    );
    assert.strictEqual(spoofBodyRes.status, 200);
    assert.strictEqual(spoofBodyRes.body.joined, false);
    assert.strictEqual(spoofBodyRes.body.channel_joined, false);
    assert.strictEqual(spoofBodyRes.body.required_channel, "@test_channel");
    assert.strictEqual((await getBalance(rawDb, "100001")).balance, 0);

    // (2) Spoofing simulate_join=1 in query string or input.query when getChatMember says "left" MUST NOT verify or pay referral
    const spoofQueryRes = await rpcHandler(
      {
        method: "GET",
        path: "/api/check-join?simulate_join=1&channel_joined=1",
        query: { simulate_join: "1", channel_joined: "true" },
      },
      { initData: inviteeInitData }
    );
    assert.strictEqual(spoofQueryRes.status, 200);
    assert.strictEqual(spoofQueryRes.body.joined, false);
    assert.strictEqual(spoofQueryRes.body.channel_joined, false);
    assert.strictEqual((await getBalance(rawDb, "100001")).balance, 0);

    const inviteeDbBefore = await rawDb.get(`SELECT channel_joined FROM users WHERE telegram_id = '100002'`);
    assert.strictEqual(Number(inviteeDbBefore.channel_joined), 0);

    // (3) Even if router.handleRequest is called directly with ?simulate_join=1, core-endpoints ignores it
    const directApp = (await import("../tgcloud/lib/router.js")).createTelegramServerlessApp({
      rawDb,
      apiClient: mockApiClient,
      requiredChannel: "@test_channel",
    });
    const { TRUSTED_PLATFORM_AUTH_SYMBOL } = await import("../tgcloud/lib/router.js");
    const directRes = await directApp.handleRequest({
      method: "GET",
      url: "/api/check-join?simulate_join=1",
      headers: {},
      body: { channel_joined: true },
      [TRUSTED_PLATFORM_AUTH_SYMBOL]: inviteeInitData,
    });
    const directJson = await directRes.json();
    assert.strictEqual(directJson.joined, false);
    assert.strictEqual(directJson.channel_joined, false);
    assert.strictEqual((await getBalance(rawDb, "100001")).balance, 0);

    // (4) Now Telegram getChatMember confirms membership ("member")
    mockChatMemberStatus = "member";
    const verifiedJoinRes = await rpcHandler(
      { method: "POST", path: "/api/users/check-join", body: {} },
      { initData: inviteeInitData }
    );
    assert.strictEqual(verifiedJoinRes.status, 200);
    assert.strictEqual(verifiedJoinRes.body.joined, true);
    assert.strictEqual(verifiedJoinRes.body.channel_joined, true);
    assert.strictEqual(verifiedJoinRes.body.required_channel, "@test_channel");
    assert.strictEqual(getChatMemberCalls[getChatMemberCalls.length - 1].chat_id, "@test_channel");
    assert.strictEqual(getChatMemberCalls[getChatMemberCalls.length - 1].user_id, 100002);

    const inviteeDbAfter = await rawDb.get(`SELECT channel_joined FROM users WHERE telegram_id = '100002'`);
    assert.strictEqual(Number(inviteeDbAfter.channel_joined), 1);
    assert.strictEqual((await getBalance(rawDb, "100001")).balance, 3);

    // (5) Idempotency: repeated check-join calls NEVER pay the 3 AB referral reward a second time
    const repeatJoinRes = await rpcHandler(
      { method: "GET", path: "/api/check-join" },
      { initData: inviteeInitData }
    );
    assert.strictEqual(repeatJoinRes.status, 200);
    assert.strictEqual(repeatJoinRes.body.joined, true);
    assert.strictEqual(repeatJoinRes.body.channel_joined, true);
    assert.strictEqual((await getBalance(rawDb, "100001")).balance, 3);
  });

  it("14. [CRIT-02 + HIGH-02] Mission reward integrity & app.js contract: ignores client reward_amount, rejects unknown missions, validates target existence & server-side evidence, enforces durable single-use event_token, and returns full app.js contract", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const { createPrivilegedGateway } = await import("../tgcloud/lib/security-boundary.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });
    const gateway = createPrivilegedGateway(rawDb);

    // Seed an authoritative news article and analysis record
    await rawDb.run(
      `INSERT INTO news_articles (id, url, title, source, category, summary)
       VALUES (42, 'https://amirbtc.com/news/42', 'Bitcoin Breaks Resistance', 'AmirBTC', 'crypto', 'BTC summary')`
    );
    await rawDb.run(
      `INSERT INTO analyses (id, coin, timeframe, text, title, category, author)
       VALUES ('an_101', 'BTC', '4H', 'Bullish structure on 4H', 'BTC 4H Analysis', 'crypto', 'Amir')`
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const userAInit = {
      user: { id: 200001, username: "mission_user_a", first_name: "UserA" },
      auth_date: nowSec,
    };
    const userBInit = {
      user: { id: 200002, username: "mission_user_b", first_name: "UserB" },
      auth_date: nowSec,
    };

    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: userAInit });
    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: userBInit });

    // (1) Unknown mission ID is rejected with 422 UNKNOWN_MISSION even if inserted into mission_rewards
    await rawDb.run(
      `INSERT INTO mission_rewards (mission_id, mission_name, token_amount, is_enabled, sort_order)
       VALUES ('hack_infinite_ab_123', 'Fake Mission', 500, 1, 99)`
    );
    const badIssueRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "hack_infinite_ab_123" },
      },
      { initData: userAInit }
    );
    assert.strictEqual(badIssueRes.status, 422);
    assert.strictEqual(badIssueRes.body.code, "UNKNOWN_MISSION");

    const badCompleteRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "hack_infinite_ab_123", reward_amount: 999999 },
      },
      { initData: userAInit }
    );
    assert.strictEqual(badCompleteRes.status, 422);
    assert.strictEqual(badCompleteRes.body.code, "UNKNOWN_MISSION");
    assert.strictEqual((await getBalance(rawDb, "200001")).balance, 0);

    // (2) Client-supplied reward_amount: 999999 on daily_login is ignored; authoritative catalog amount (5 AB) is used
    const dailyRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "daily_login", reward_amount: 999999, amount: 999999 },
      },
      { initData: userAInit }
    );
    assert.strictEqual(dailyRes.status, 200);
    assert.strictEqual(dailyRes.body.status, "success");
    assert.strictEqual(dailyRes.body.mission_id, "daily_login");
    assert.strictEqual(dailyRes.body.completed, true);
    assert.strictEqual(dailyRes.body.is_new_completion, true);
    assert.strictEqual(dailyRes.body.already_rewarded, false);
    assert.strictEqual(dailyRes.body.progress_count, 1);
    assert.strictEqual(dailyRes.body.target_count, 1);
    assert.strictEqual(dailyRes.body.reward_amount, 5);
    assert.strictEqual(dailyRes.body.mission_name, "ورود روزانه");
    assert.strictEqual(dailyRes.body.reward_label, "ورود روزانه");
    assert.strictEqual(dailyRes.body.new_balance, 5);
    assert.strictEqual(dailyRes.body.balance, 5);
    assert.ok(dailyRes.body.new_tier && dailyRes.body.new_tier.current === "Bronze");
    assert.strictEqual((await getBalance(rawDb, "200001")).balance, 5);

    // Repeating daily_login in the same period returns is_new_completion: false and does not mint again
    const dailyRepeatRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "daily_login", reward_amount: 999999 },
      },
      { initData: userAInit }
    );
    assert.strictEqual(dailyRepeatRes.status, 200);
    assert.strictEqual(dailyRepeatRes.body.completed, true);
    assert.strictEqual(dailyRepeatRes.body.is_new_completion, false);
    assert.strictEqual(dailyRepeatRes.body.already_rewarded, true);
    assert.strictEqual(dailyRepeatRes.body.new_balance, 5);
    assert.strictEqual((await getBalance(rawDb, "200001")).balance, 5);

    // (3) Non-existent target_id is rejected with 422 INVALID_MISSION_TARGET on both issue-token and complete
    const badTargetIssue = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "read_news", target_id: "nonexistent_news_999" },
      },
      { initData: userAInit }
    );
    assert.strictEqual(badTargetIssue.status, 422);
    assert.strictEqual(badTargetIssue.body.code, "INVALID_MISSION_TARGET");

    // Interactive mission (read_news) without event_token fails with 403 MISSING_EVENT_TOKEN
    const noTokenRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_news", target_id: "42", reward_amount: 999999 },
      },
      { initData: userAInit }
    );
    assert.strictEqual(noTokenRes.status, 403);
    assert.strictEqual(noTokenRes.body.code, "MISSING_EVENT_TOKEN");

    // Forged event_token fails with 403 INVALID_EVENT_TOKEN
    const forgedTokenRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: {
          mission_id: "read_news",
          target_id: "42",
          event_token: "eyJ1aWQiOiIyMDAwMDEiLCJtaWQiOiJyZWFkX25ld3MifQ.0000000000000000000000000000000000000000000000000000000000000000",
        },
      },
      { initData: userAInit }
    );
    assert.strictEqual(forgedTokenRes.status, 403);
    assert.strictEqual(forgedTokenRes.body.code, "INVALID_EVENT_TOKEN");

    // (4) Issue valid event_token for User A on read_news (target_id: "42")
    const issueRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "read_news", target_id: "42" },
      },
      { initData: userAInit }
    );
    assert.strictEqual(issueRes.status, 200);
    assert.ok(typeof issueRes.body.event_token === "string" && issueRes.body.event_token.includes("."));
    const validToken = issueRes.body.event_token;

    // Cross-user use (User B trying to use User A's token) fails with 403 TOKEN_USER_MISMATCH
    const crossUserRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_news", target_id: "42", event_token: validToken },
      },
      { initData: userBInit }
    );
    assert.strictEqual(crossUserRes.status, 403);
    assert.strictEqual(crossUserRes.body.code, "TOKEN_USER_MISMATCH");

    // Cross-mission use (User A trying to use read_news token on read_analysis) fails with 403 TOKEN_MISSION_MISMATCH
    const crossMissionRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_101", event_token: validToken },
      },
      { initData: userAInit }
    );
    assert.strictEqual(crossMissionRes.status, 403);
    assert.strictEqual(crossMissionRes.body.code, "TOKEN_MISSION_MISMATCH");

    // Wrong target_id (against another existing news article) fails with 403 TOKEN_TARGET_MISMATCH
    await rawDb.run(
      `INSERT INTO news_articles (id, url, title, source, category, summary)
       VALUES (99, 'https://amirbtc.com/news/99', 'Second Article', 'AmirBTC', 'crypto', 'Summary 99')`
    );
    const wrongTargetRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_news", target_id: "99", event_token: validToken },
      },
      { initData: userAInit }
    );
    assert.strictEqual(wrongTargetRes.status, 403);
    assert.strictEqual(wrongTargetRes.body.code, "TOKEN_TARGET_MISMATCH");

    // Expired event_token fails with 403 EXPIRED_EVENT_TOKEN
    const expiredIssued = await gateway.issueMissionEventToken({
      userId: "200001",
      missionId: "read_news",
      targetId: "42",
      nowSec: nowSec - 600,
      ttlSeconds: 60,
    });
    const expiredTokenRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_news", target_id: "42", event_token: expiredIssued.token },
      },
      { initData: userAInit }
    );
    assert.strictEqual(expiredTokenRes.status, 403);
    assert.strictEqual(expiredTokenRes.body.code, "EXPIRED_EVENT_TOKEN");

    // (5) Calling issue-token + complete WITHOUT real server-side view evidence fails with 403 MISSION_EVIDENCE_REQUIRED
    const noEvidenceCompleteRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: {
          mission_id: "read_news",
          target_id: "42",
          event_token: validToken,
          reward_amount: 999999,
        },
      },
      { initData: userAInit }
    );
    assert.strictEqual(noEvidenceCompleteRes.status, 403);
    assert.strictEqual(noEvidenceCompleteRes.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "200001")).balance, 5);

    // Record real server-side article view via POST /api/farsi-news/42/view and issue a fresh token
    const viewNewsRes = await rpcHandler(
      { method: "POST", path: "/api/farsi-news/42/view", body: {} },
      { initData: userAInit }
    );
    assert.strictEqual(viewNewsRes.status, 200);
    assert.strictEqual(viewNewsRes.body.viewed, true);

    const issueAfterViewRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "read_news", target_id: "42" },
      },
      { initData: userAInit }
    );
    assert.strictEqual(issueAfterViewRes.status, 200);
    const tokenAfterView = issueAfterViewRes.body.event_token;

    // Valid completion by User A now succeeds, awards 5 AB (ignoring client reward_amount: 999999), and consumes token
    const validCompleteRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: {
          mission_id: "read_news",
          target_id: "42",
          event_token: tokenAfterView,
          reward_amount: 999999,
        },
      },
      { initData: userAInit }
    );
    assert.strictEqual(validCompleteRes.status, 200);
    assert.strictEqual(validCompleteRes.body.completed, true);
    assert.strictEqual(validCompleteRes.body.is_new_completion, true);
    assert.strictEqual(validCompleteRes.body.reward_amount, 5);
    assert.strictEqual(validCompleteRes.body.new_balance, 10);
    assert.strictEqual((await getBalance(rawDb, "200001")).balance, 10);

    // Replaying the exact same event_token a second time fails with 403 REPLAYED_EVENT_TOKEN
    const replayTokenRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: {
          mission_id: "read_news",
          target_id: "42",
          event_token: tokenAfterView,
        },
      },
      { initData: userAInit }
    );
    assert.strictEqual(replayTokenRes.status, 403);
    assert.strictEqual(replayTokenRes.body.code, "REPLAYED_EVENT_TOKEN");
    assert.strictEqual((await getBalance(rawDb, "200001")).balance, 10);
  });

  it("15. [HIGH-04] Mandatory auth_date: missing or malformed auth_date in platform initData fails closed with 401", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    // Missing auth_date in ctx.initData
    const missingAuthDateRes = await rpcHandler(
      { method: "GET", path: "/api/users/me" },
      { initData: { user: { id: 76599340, username: "no_auth_date_user" } } }
    );
    assert.strictEqual(missingAuthDateRes.status, 401);
    assert.strictEqual(missingAuthDateRes.body.code, "MISSING_AUTH_DATE");

    // Empty string auth_date
    const emptyAuthDateRes = await rpcHandler(
      { method: "POST", path: "/api/users/bootstrap", body: {} },
      { initData: { user: { id: 76599340 }, auth_date: "   " } }
    );
    assert.strictEqual(emptyAuthDateRes.status, 401);
    assert.strictEqual(emptyAuthDateRes.body.code, "MISSING_AUTH_DATE");

    // Malformed auth_date
    const invalidAuthDateRes = await rpcHandler(
      { method: "GET", path: "/api/users/me" },
      { initData: { user: { id: 76599340 }, auth_date: "not_a_timestamp" } }
    );
    assert.strictEqual(invalidAuthDateRes.status, 401);
    assert.strictEqual(invalidAuthDateRes.body.code, "INVALID_AUTH_DATE");
  });

  it("16. [Phase 5G.3-B #1 & #2] Durable HMAC key in _system_secrets & atomic SQLite nonce consumption across separate Isolates, restarts, and concurrent completions", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createPrivilegedGateway } = await import("../tgcloud/lib/security-boundary.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");

    // Seed analysis row for read_analysis
    await rawDb.run(
      `INSERT INTO analyses (id, coin, timeframe, text, title, category, author)
       VALUES ('an_durable_1', 'BTC', '1D', 'Macro analysis', 'BTC Macro', 'crypto', 'Admin')`
    );

    // Simulate two separate Isolates cold-starting concurrently against the same SQLite database
    const isolateGateway1 = createPrivilegedGateway(rawDb);
    const isolateGateway2 = createPrivilegedGateway(rawDb);

    const [t1, t2] = await Promise.all([
      isolateGateway1.issueMissionEventToken({ userId: "300001", missionId: "read_analysis", targetId: "an_durable_1" }),
      isolateGateway2.issueMissionEventToken({ userId: "300001", missionId: "read_analysis", targetId: "an_durable_1" }),
    ]);

    // Verify only ONE durable MISSION_HMAC_SECRET exists in _system_secrets and publicDb cannot read it
    const secretRow = await rawDb.get(`SELECT key_name, secret_val FROM _system_secrets WHERE key_name = 'MISSION_HMAC_SECRET'`);
    assert.ok(secretRow && secretRow.secret_val.startsWith("msn_hmac_"), "Durable MISSION_HMAC_SECRET must be persisted in _system_secrets");
    await assert.rejects(
      async () => isolateGateway1.getPublicDb().get(`SELECT * FROM _system_secrets`),
      /INTERNAL_TABLE_ACCESS_DENIED/
    );

    // Token issued by Isolate 1 is verified by Isolate 2
    const checkCrossIsolate = await isolateGateway2.verifyAndConsumeMissionEventToken(t1.token, {
      userId: "300001",
      missionId: "read_analysis",
      targetId: "an_durable_1",
    });
    assert.strictEqual(checkCrossIsolate.ok, true);

    // Simulated restart: a brand-new Isolate 3 rejects replay of t1.token from durable _s2s_nonces
    const isolateGateway3 = createPrivilegedGateway(rawDb);
    const replayAfterRestart = await isolateGateway3.verifyAndConsumeMissionEventToken(t1.token, {
      userId: "300001",
      missionId: "read_analysis",
      targetId: "an_durable_1",
    });
    assert.strictEqual(replayAfterRestart.ok, false);
    assert.strictEqual(replayAfterRestart.reason, "TOKEN_ALREADY_CONSUMED");

    // End-to-end RPC across separate Isolate instances + concurrent duplicate completion race
    const rpcIsolateA = createRpcEndpointHandler({ rawDb });
    const rpcIsolateB = createRpcEndpointHandler({ rawDb });
    const nowSec = Math.floor(Date.now() / 1000);
    const userInit = {
      user: { id: 300001, username: "durable_user", first_name: "Durable" },
      auth_date: nowSec,
    };

    await rpcIsolateA({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: userInit });
    // User opens analysis on Isolate A (records server-side view evidence)
    const openAnalysisRes = await rpcIsolateA(
      { method: "GET", path: "/api/analyses/an_durable_1" },
      { initData: userInit }
    );
    assert.strictEqual(openAnalysisRes.status, 200);

    // User issues mission token on Isolate A
    const issueOnARes = await rpcIsolateA(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "read_analysis", target_id: "an_durable_1" },
      },
      { initData: userInit }
    );
    assert.strictEqual(issueOnARes.status, 200);
    const rpcToken = issueOnARes.body.event_token;

    // Concurrent duplicate completion requests on Isolate B with the same token
    const [race1, race2] = await Promise.all([
      rpcIsolateB(
        {
          method: "POST",
          path: "/api/wallet/mission/complete",
          body: { mission_id: "read_analysis", target_id: "an_durable_1", event_token: rpcToken },
        },
        { initData: userInit }
      ),
      rpcIsolateB(
        {
          method: "POST",
          path: "/api/wallet/mission/complete",
          body: { mission_id: "read_analysis", target_id: "an_durable_1", event_token: rpcToken },
        },
        { initData: userInit }
      ),
    ]);

    const statuses = [race1.status, race2.status].sort();
    assert.deepStrictEqual(statuses, [200, 403], "Exactly one concurrent completion must succeed (200) and the duplicate must be rejected (403)");
    const failedRace = race1.status === 403 ? race1 : race2;
    assert.strictEqual(failedRace.body.code, "REPLAYED_EVENT_TOKEN");
    assert.strictEqual((await getBalance(rawDb, "300001")).balance, 10);
  });

  it("17. [Phase 5G.3-B #3] Server-side mission completion evidence enforcement for visit_market, check_calendar, and unbootstrapped daily_login", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");

    const mockFetch = async () =>
      new Response(JSON.stringify({ status: "success", prices: { BTC: 91000 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const rpcHandler = createRpcEndpointHandler({ rawDb, fetchImpl: mockFetch });
    const nowSec = Math.floor(Date.now() / 1000);
    const unbootstrappedInit = {
      user: { id: 400001, username: "unbootstrapped_user", first_name: "Ghost" },
      auth_date: nowSec,
    };

    // (1) Unbootstrapped user calling daily_login directly without bootstrap fails closed with 403 MISSION_EVIDENCE_REQUIRED
    const ghostDailyRes = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/complete", body: { mission_id: "daily_login" } },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(ghostDailyRes.status, 403);
    assert.strictEqual(ghostDailyRes.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "400001")).balance, 0);

    // Bootstrap User 400001
    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: unbootstrappedInit });

    // (2) visit_market with invalid symbol fails with 422 INVALID_MISSION_TARGET
    const badMarketTarget = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "visit_market", target_id: "FAKECOIN999" },
      },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(badMarketTarget.status, 422);
    assert.strictEqual(badMarketTarget.body.code, "INVALID_MISSION_TARGET");

    // (3) visit_market with valid symbol BTC: issue-token + complete WITHOUT calling /api/charts/resolve fails with 403 MISSION_EVIDENCE_REQUIRED
    const mktIssue1 = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "visit_market", target_id: "BTC" },
      },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(mktIssue1.status, 200);

    const mktCompleteWithoutView = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "visit_market", target_id: "BTC", event_token: mktIssue1.body.event_token },
      },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(mktCompleteWithoutView.status, 403);
    assert.strictEqual(mktCompleteWithoutView.body.code, "MISSION_EVIDENCE_REQUIRED");

    // Now user resolves chart for BTC via GET /api/charts/resolve?symbol=BTC
    const chartRes = await rpcHandler(
      { method: "GET", path: "/api/charts/resolve?symbol=BTC" },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(chartRes.status, 200);

    const mktIssue2 = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "visit_market", target_id: "BTC" },
      },
      { initData: unbootstrappedInit }
    );
    const mktCompleteWithView = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "visit_market", target_id: "BTC", event_token: mktIssue2.body.event_token },
      },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(mktCompleteWithView.status, 200);
    assert.strictEqual(mktCompleteWithView.body.reward_amount, 5);
    assert.strictEqual((await getBalance(rawDb, "400001")).balance, 5);

    // (4) check_calendar without server-side calendar interaction fails closed with 403 MISSION_EVIDENCE_REQUIRED
    const calIssue = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/issue-token",
        body: { mission_id: "check_calendar", target_id: "" },
      },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(calIssue.status, 200);

    const calCompleteNoEvidence = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "check_calendar", target_id: "", event_token: calIssue.body.event_token },
      },
      { initData: unbootstrappedInit }
    );
    assert.strictEqual(calCompleteNoEvidence.status, 403);
    assert.strictEqual(calCompleteNoEvidence.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "400001")).balance, 5);
  });

  it("18. [Phase 5G.3-B #3] Weekly mission persistence across multiple days in the same Tehran week, Saturday boundary rollover, and SQLite mission_progress schema compatibility", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");
    const { getTehranDateString, getTehranWeekStart } = await import("../tgcloud/lib/core-endpoints.js");

    await rawDb.run(
      `INSERT INTO analyses (id, coin, timeframe, text, title, category, author)
       VALUES ('an_weekly_1', 'ETH', '4H', 'ETH setup', 'ETH 4H', 'crypto', 'Admin')`
    );

    // 2026-11-06T21:00:00Z is Saturday 2026-11-07 00:30:00 in Tehran (UTC+3:30), while UTC is still Friday 2026-11-06!
    const saturdayTehranMs = Date.parse("2026-11-06T21:00:00Z");
    assert.strictEqual(getTehranDateString(saturdayTehranMs), "2026-11-07");
    assert.strictEqual(getTehranWeekStart(saturdayTehranMs), "2026-11-07");

    // Tuesday in the same Tehran week: 2026-11-10T10:00:00Z -> Tehran date 2026-11-10, week start still 2026-11-07
    const tuesdaySameWeekMs = Date.parse("2026-11-10T10:00:00Z");
    assert.strictEqual(getTehranDateString(tuesdaySameWeekMs), "2026-11-10");
    assert.strictEqual(getTehranWeekStart(tuesdaySameWeekMs), "2026-11-07");

    // Next Saturday in Tehran: 2026-11-14T10:00:00Z -> Tehran date 2026-11-14, week start 2026-11-14
    const nextSaturdayMs = Date.parse("2026-11-14T10:00:00Z");
    assert.strictEqual(getTehranDateString(nextSaturdayMs), "2026-11-14");
    assert.strictEqual(getTehranWeekStart(nextSaturdayMs), "2026-11-14");

    const rpcHandler = createRpcEndpointHandler({ rawDb });
    const satSec = Math.floor(saturdayTehranMs / 1000);
    const userInit = {
      user: { id: 500001, username: "weekly_tester", first_name: "Weekly" },
      auth_date: satSec,
    };

    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: userInit, nowMs: saturdayTehranMs });
    await rpcHandler({ method: "POST", path: "/api/analyses/an_weekly_1/view", body: {} }, { initData: userInit, nowMs: saturdayTehranMs });

    // Complete weekly read_analysis on Saturday (2026-11-07 Tehran)
    const issueSat = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_weekly_1" } },
      { initData: userInit, nowMs: saturdayTehranMs }
    );
    const completeSat = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_weekly_1", event_token: issueSat.body.event_token },
      },
      { initData: userInit, nowMs: saturdayTehranMs }
    );
    assert.strictEqual(completeSat.status, 200);
    assert.strictEqual(completeSat.body.is_new_completion, true);
    assert.strictEqual(completeSat.body.reward_amount, 10);
    assert.strictEqual(completeSat.body.week_start, "2026-11-07");
    assert.strictEqual((await getBalance(rawDb, "500001")).balance, 10);

    // On Tuesday of the SAME Tehran week (2026-11-10):
    // 1) GET /api/wallet/missions must report read_analysis as completed: true, rewarded: true
    const tueSec = Math.floor(tuesdaySameWeekMs / 1000);
    const userInitTue = { ...userInit, auth_date: tueSec };
    const missionsTue = await rpcHandler(
      { method: "GET", path: "/api/wallet/missions" },
      { initData: userInitTue, nowMs: tuesdaySameWeekMs }
    );
    assert.strictEqual(missionsTue.status, 200);
    const readAnalysisEntryTue = missionsTue.body.missions.find((m) => m.mission_id === "read_analysis");
    assert.ok(readAnalysisEntryTue, "read_analysis must be present in GET /api/wallet/missions");
    assert.strictEqual(readAnalysisEntryTue.completed, true);
    assert.strictEqual(readAnalysisEntryTue.rewarded, true);

    // 2) Attempting to complete read_analysis again on Tuesday of the same week must NOT double-pay!
    await rpcHandler({ method: "POST", path: "/api/analyses/an_weekly_1/view", body: {} }, { initData: userInitTue, nowMs: tuesdaySameWeekMs });
    const issueTue = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_weekly_1" } },
      { initData: userInitTue, nowMs: tuesdaySameWeekMs }
    );
    const completeTue = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_weekly_1", event_token: issueTue.body.event_token },
      },
      { initData: userInitTue, nowMs: tuesdaySameWeekMs }
    );
    assert.strictEqual(completeTue.status, 200);
    assert.strictEqual(completeTue.body.already_rewarded, true);
    assert.strictEqual(completeTue.body.is_new_completion, false);
    assert.strictEqual((await getBalance(rawDb, "500001")).balance, 10);

    // On Next Saturday (2026-11-14 Tehran, new week): mission resets and can be completed again
    const nextSatSec = Math.floor(nextSaturdayMs / 1000);
    const userInitNextSat = { ...userInit, auth_date: nextSatSec };
    const missionsNextSat = await rpcHandler(
      { method: "GET", path: "/api/wallet/missions" },
      { initData: userInitNextSat, nowMs: nextSaturdayMs }
    );
    const readAnalysisNextSat = missionsNextSat.body.missions.find((m) => m.mission_id === "read_analysis");
    assert.strictEqual(readAnalysisNextSat.completed, false);

    await rpcHandler({ method: "POST", path: "/api/analyses/an_weekly_1/view", body: {} }, { initData: userInitNextSat, nowMs: nextSaturdayMs });
    const issueNextSat = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_weekly_1" } },
      { initData: userInitNextSat, nowMs: nextSaturdayMs }
    );
    const completeNextSat = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_weekly_1", event_token: issueNextSat.body.event_token },
      },
      { initData: userInitNextSat, nowMs: nextSaturdayMs }
    );
    assert.strictEqual(completeNextSat.status, 200);
    assert.strictEqual(completeNextSat.body.is_new_completion, true);
    assert.strictEqual((await getBalance(rawDb, "500001")).balance, 20);
  });

  it("19. [Phase 5G.3-B #4] Referral reward crash recovery at all 4 interruption boundaries & emergency controls enforcement", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { getBalance, verifyUserLedgerParity } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");

    const mockApiClient = {
      async getChatMember() {
        return { status: "member" };
      },
    };
    const rpcHandler = createRpcEndpointHandler({ rawDb, apiClient: mockApiClient, requiredChannel: "@test_channel" });
    const nowSec = Math.floor(Date.now() / 1000);

    const inviterInit = {
      user: { id: 600000, username: "ref_inviter", first_name: "Inviter" },
      auth_date: nowSec,
    };
    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: inviterInit });

    // Helper to test an invitee across a specific interruption boundary
    const testBoundaryRecovery = async (inviteeId, boundaryStage) => {
      const inviteeInit = {
        user: { id: inviteeId, username: `invitee_${inviteeId}`, first_name: "Invitee" },
        auth_date: nowSec,
        start_param: "ref_600000",
      };
      const bootRes = await rpcHandler(
        { method: "POST", path: "/api/users/bootstrap", body: {} },
        { initData: inviteeInit }
      );
      assert.strictEqual(bootRes.body.referral_attributed, true);

      const balBefore = (await getBalance(rawDb, "600000")).balance;

      // 1st attempt: fails at `boundaryStage`
      const interruptedRes = await rpcHandler(
        { method: "POST", path: "/api/check-join", body: {} },
        { initData: inviteeInit, simulateReferralInterruption: boundaryStage }
      );
      assert.strictEqual(interruptedRes.status, 500);

      // 2nd attempt (retry without interruption): must converge to exactly +3 AB and rewarded = 1
      const retryRes = await rpcHandler(
        { method: "POST", path: "/api/check-join", body: {} },
        { initData: inviteeInit }
      );
      assert.strictEqual(retryRes.status, 200);
      assert.strictEqual(retryRes.body.joined, true);

      // 3rd attempt (idempotency check): must never double-credit
      const secondRetryRes = await rpcHandler(
        { method: "GET", path: "/api/check-join" },
        { initData: inviteeInit }
      );
      assert.strictEqual(secondRetryRes.status, 200);

      const balAfter = (await getBalance(rawDb, "600000")).balance;
      assert.strictEqual(balAfter, balBefore + 3, `Boundary '${boundaryStage}' must credit exactly 3 AB once after recovery`);

      const refRow = await rawDb.get(`SELECT channel_verified, rewarded FROM referrals WHERE invitee_id = :uid`, {
        ":uid": String(inviteeId),
      });
      assert.strictEqual(Number(refRow.channel_verified), 1);
      assert.strictEqual(Number(refRow.rewarded), 1);
    };

    await testBoundaryRecovery(600001, "before_credit_tokens");
    await testBoundaryRecovery(600002, "after_credit_tokens");
    await testBoundaryRecovery(600003, "before_mark_rewarded");
    await testBoundaryRecovery(600004, "after_mark_rewarded");

    // Verify emergency control `disable_referral_rewards = 1` blocks referral payout until re-enabled
    await rawDb.run(`UPDATE reward_emergency_controls SET disable_referral_rewards = 1 WHERE id = 1`);
    const invitee5Init = {
      user: { id: 600005, username: "invitee_600005", first_name: "Invitee5" },
      auth_date: nowSec,
      start_param: "ref_600000",
    };
    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: invitee5Init });
    const disabledCheckRes = await rpcHandler({ method: "POST", path: "/api/check-join", body: {} }, { initData: invitee5Init });
    assert.strictEqual(disabledCheckRes.status, 200);
    assert.strictEqual(disabledCheckRes.body.joined, true);
    assert.strictEqual((await getBalance(rawDb, "600000")).balance, 12); // Still 4 * 3 = 12 AB

    // Re-enable referral rewards and re-check: now settles the 3 AB reward
    await rawDb.run(`UPDATE reward_emergency_controls SET disable_referral_rewards = 0 WHERE id = 1`);
    const enabledCheckRes = await rpcHandler({ method: "POST", path: "/api/check-join", body: {} }, { initData: invitee5Init });
    assert.strictEqual(enabledCheckRes.status, 200);
    assert.strictEqual((await getBalance(rawDb, "600000")).balance, 15);

    const parity = await verifyUserLedgerParity(rawDb, "600000");
    assert.strictEqual(parity.parityOk, true);
  });

  it("20. [Phase 5G.3-B #5] Fail-closed membership checks: missing apiClient, getChatMember exception, malformed status, and user leaving channel after joining", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const nowSec = Math.floor(Date.now() / 1000);

    const inviterInit = {
      user: { id: 700001, username: "fc_inviter", first_name: "Inviter" },
      auth_date: nowSec,
    };
    const inviteeInit = {
      user: { id: 700002, username: "fc_invitee", first_name: "Invitee" },
      auth_date: nowSec,
      start_param: "ref_700001",
    };

    // (1) Missing apiClient -> returns 503 MEMBERSHIP_VERIFICATION_UNAVAILABLE, joined: false, zero referral payout
    const rpcNoApi = createRpcEndpointHandler({ rawDb, apiClient: null, requiredChannel: "@test_channel" });
    await rpcNoApi({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: inviterInit });
    await rpcNoApi({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: inviteeInit });

    // Even if DB row had channel_joined = 1 pre-set, missing apiClient MUST NOT report joined: true or pay referral
    await rawDb.run(`UPDATE users SET channel_joined = 1 WHERE telegram_id = '700002'`);

    const unavailableRes = await rpcNoApi(
      { method: "GET", path: "/api/check-join" },
      { initData: inviteeInit }
    );
    assert.strictEqual(unavailableRes.status, 503);
    assert.strictEqual(unavailableRes.body.status, "error");
    assert.strictEqual(unavailableRes.body.code, "MEMBERSHIP_VERIFICATION_UNAVAILABLE");
    assert.strictEqual(unavailableRes.body.joined, false);
    assert.strictEqual(unavailableRes.body.channel_joined, false);
    assert.strictEqual(unavailableRes.body.verified, false);
    assert.strictEqual((await getBalance(rawDb, "700001")).balance, 0);

    // (2) getChatMember throws network/timeout error -> returns 502 MEMBERSHIP_VERIFICATION_FAILED, joined: false, zero referral payout
    let apiMode = "throw";
    const dynamicApiClient = {
      async getChatMember() {
        if (apiMode === "throw") throw new Error("Telegram API timeout");
        if (apiMode === "malformed") return { unexpected: true };
        if (apiMode === "member") return { status: "member" };
        if (apiMode === "left") return { status: "left" };
        return null;
      },
    };
    const rpcDynamic = createRpcEndpointHandler({ rawDb, apiClient: dynamicApiClient, requiredChannel: "@test_channel" });

    const errorRes = await rpcDynamic(
      { method: "GET", path: "/api/check-join" },
      { initData: inviteeInit }
    );
    assert.strictEqual(errorRes.status, 502);
    assert.strictEqual(errorRes.body.status, "error");
    assert.strictEqual(errorRes.body.code, "MEMBERSHIP_VERIFICATION_FAILED");
    assert.strictEqual(errorRes.body.joined, false);
    assert.strictEqual(errorRes.body.channel_joined, false);
    assert.strictEqual(errorRes.body.verified, false);
    assert.strictEqual((await getBalance(rawDb, "700001")).balance, 0);

    // (3) getChatMember returns malformed response -> returns 502 MEMBERSHIP_VERIFICATION_FAILED, joined: false
    apiMode = "malformed";
    const malformedRes = await rpcDynamic(
      { method: "GET", path: "/api/check-join" },
      { initData: inviteeInit }
    );
    assert.strictEqual(malformedRes.status, 502);
    assert.strictEqual(malformedRes.body.code, "MEMBERSHIP_VERIFICATION_FAILED");
    assert.strictEqual(malformedRes.body.joined, false);
    assert.strictEqual((await getBalance(rawDb, "700001")).balance, 0);

    // (4) User leaves channel (`status: "left"`) when DB had `channel_joined = 1` -> updates DB `channel_joined = 0` and returns joined: false
    apiMode = "left";
    const leftRes = await rpcDynamic(
      { method: "GET", path: "/api/check-join" },
      { initData: inviteeInit }
    );
    assert.strictEqual(leftRes.status, 200);
    assert.strictEqual(leftRes.body.status, "success");
    assert.strictEqual(leftRes.body.joined, false);
    assert.strictEqual(leftRes.body.channel_joined, false);
    const dbAfterLeft = await rawDb.get(`SELECT channel_joined FROM users WHERE telegram_id = '700002'`);
    assert.strictEqual(Number(dbAfterLeft.channel_joined), 0);
    assert.strictEqual((await getBalance(rawDb, "700001")).balance, 0);

    // (5) User joins channel (`status: "member"`) -> updates DB `channel_joined = 1` and settles referral reward once
    apiMode = "member";
    const memberRes = await rpcDynamic(
      { method: "GET", path: "/api/check-join" },
      { initData: inviteeInit }
    );
    assert.strictEqual(memberRes.status, 200);
    assert.strictEqual(memberRes.body.joined, true);
    assert.strictEqual(memberRes.body.channel_joined, true);
    assert.strictEqual((await getBalance(rawDb, "700001")).balance, 3);
  });

  it("21. [Phase 5G.3-D #D1] Daily check-in integrity: Tehran midnight boundary, spoofed claim_date rejection, 7-day consecutive streak [1,3,6,10,18,30,50], gap reset, emergency disable, and concurrent/retry idempotency", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { getBalance, verifyUserLedgerParity } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    // (1) Tehran midnight boundary & spoofed claim_date (past/future) rejection
    // 2026-04-17T20:29:59Z is 2026-04-17 23:59:59 IRST (Friday)
    const beforeMidnightMs = Date.parse("2026-04-17T20:29:59Z");
    // 2026-04-17T20:30:00Z is 2026-04-18 00:00:00 IRST (Saturday) — note UTC date is still 2026-04-17!
    const atMidnightMs = Date.parse("2026-04-17T20:30:00Z");

    const user1InitBefore = {
      user: { id: 800001, username: "checkin_u1", first_name: "Checkin1" },
      auth_date: Math.floor(beforeMidnightMs / 1000),
    };
    const user1InitAfter = {
      user: { id: 800001, username: "checkin_u1", first_name: "Checkin1" },
      auth_date: Math.floor(atMidnightMs / 1000),
    };

    // Attempt to spoof future claim_date on 2026-04-17 before midnight: server must ignore client claim_date and use 2026-04-17
    const c1 = await rpcHandler(
      { method: "POST", path: "/api/wallet/claim", body: { claim_date: "2099-12-31", day_date: "2000-01-01" } },
      { initData: user1InitBefore, nowMs: beforeMidnightMs }
    );
    assert.strictEqual(c1.status, 200);
    assert.strictEqual(c1.body.claimed, true);
    assert.strictEqual(c1.body.already_claimed, false);
    assert.strictEqual(c1.body.claim_date, "2026-04-17");
    assert.strictEqual(c1.body.reward, 1);
    assert.strictEqual(c1.body.streak_day, 1);
    assert.strictEqual(c1.body.balance, 1);

    // Same Tehran day retry with different spoofed claim_date (past & future): must be idempotent and NOT pay again
    const c1SpoofFuture = await rpcHandler(
      { method: "POST", path: "/api/wallet/claim", body: { claim_date: "2026-04-18" } },
      { initData: user1InitBefore, nowMs: beforeMidnightMs }
    );
    assert.strictEqual(c1SpoofFuture.status, 200);
    assert.strictEqual(c1SpoofFuture.body.claimed, false);
    assert.strictEqual(c1SpoofFuture.body.already_claimed, true);
    assert.strictEqual(c1SpoofFuture.body.reward, 0);
    assert.strictEqual(c1SpoofFuture.body.claim_date, "2026-04-17");
    assert.strictEqual(c1SpoofFuture.body.balance, 1);

    // 1 second later at 2026-04-17T20:30:00Z (00:00:00 IRST on 2026-04-18, while UTC is still 2026-04-17!):
    // Concurrent requests at Tehran midnight must succeed once for 2026-04-18 and advance streak_day to 2
    const [c2a, c2b, c2c] = await Promise.all([
      rpcHandler(
        { method: "POST", path: "/api/wallet/claim", body: { claim_date: "1999-01-01" } },
        { initData: user1InitAfter, nowMs: atMidnightMs }
      ),
      rpcHandler(
        { method: "POST", path: "/api/wallet/claim", body: { claim_date: "2050-01-01" } },
        { initData: user1InitAfter, nowMs: atMidnightMs }
      ),
      rpcHandler(
        { method: "POST", path: "/api/wallet/claim", body: {} },
        { initData: user1InitAfter, nowMs: atMidnightMs }
      ),
    ]);
    assert.strictEqual(c2a.status, 200);
    assert.strictEqual(c2b.status, 200);
    assert.strictEqual(c2c.status, 200);
    const newlyClaimedAtMidnight = [c2a, c2b, c2c].filter((r) => r.body.claimed === true);
    assert.strictEqual(newlyClaimedAtMidnight.length, 1, "Exactly one concurrent request at Tehran midnight must claim");
    assert.strictEqual(c2a.body.claim_date, "2026-04-18");
    assert.strictEqual(c2a.body.streak_day, 2);
    assert.strictEqual(newlyClaimedAtMidnight[0].body.reward, 3);
    assert.strictEqual((await getBalance(rawDb, "800001")).balance, 4);

    // (2) Days 3..7 consecutive claims -> [1, 3, 6, 10, 18, 30, 50], Day 8 wraps to streak_day 1 & cycle_count 1
    const baseDayMs = Date.parse("2026-04-18T10:00:00Z"); // Day 2 already claimed (2026-04-18)
    const streakTable = [1, 3, 6, 10, 18, 30, 50];
    for (let dayNum = 3; dayNum <= 7; dayNum++) {
      const dayMs = baseDayMs + (dayNum - 2) * 86400 * 1000;
      const initDay = {
        user: { id: 800001, username: "checkin_u1", first_name: "Checkin1" },
        auth_date: Math.floor(dayMs / 1000),
      };
      const res = await rpcHandler(
        { method: "POST", path: "/api/wallet/claim", body: {} },
        { initData: initDay, nowMs: dayMs }
      );
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.claimed, true);
      assert.strictEqual(res.body.streak_day, dayNum);
      const expected = streakTable[dayNum - 1];
      assert.strictEqual(res.body.reward, expected);
      assert.strictEqual(res.body.base_reward, 1);
      assert.strictEqual(res.body.bonus_reward, expected - 1);
    }
    // Total after 7 consecutive days: 1 + 3 + 6 + 10 + 18 + 30 + 50 = 118 AB
    assert.strictEqual((await getBalance(rawDb, "800001")).balance, 118);

    // Day 8 consecutive (2026-04-24): streak wraps to 1 and cycle_count increments to 1
    const day8Ms = baseDayMs + 6 * 86400 * 1000;
    const resDay8 = await rpcHandler(
      { method: "POST", path: "/api/wallet/claim", body: {} },
      {
        initData: { user: { id: 800001, username: "checkin_u1" }, auth_date: Math.floor(day8Ms / 1000) },
        nowMs: day8Ms,
      }
    );
    assert.strictEqual(resDay8.status, 200);
    assert.strictEqual(resDay8.body.claimed, true);
    assert.strictEqual(resDay8.body.streak_day, 1);
    assert.strictEqual(resDay8.body.cycle_count, 1);
    assert.strictEqual(resDay8.body.reward, 1);
    assert.strictEqual((await getBalance(rawDb, "800001")).balance, 119);

    // Day 9 consecutive (2026-04-25): streak becomes 2
    const day9Ms = baseDayMs + 7 * 86400 * 1000;
    const resDay9 = await rpcHandler(
      { method: "POST", path: "/api/wallet/claim", body: {} },
      {
        initData: { user: { id: 800001, username: "checkin_u1" }, auth_date: Math.floor(day9Ms / 1000) },
        nowMs: day9Ms,
      }
    );
    assert.strictEqual(resDay9.body.streak_day, 2);
    assert.strictEqual(resDay9.body.reward, 3);

    // Skip Day 10 (2026-04-26) and claim on Day 11 (2026-04-27): non-consecutive gap resets streak_day to 1
    const day11Ms = baseDayMs + 9 * 86400 * 1000;
    const resDay11 = await rpcHandler(
      { method: "POST", path: "/api/wallet/claim", body: {} },
      {
        initData: { user: { id: 800001, username: "checkin_u1" }, auth_date: Math.floor(day11Ms / 1000) },
        nowMs: day11Ms,
      }
    );
    assert.strictEqual(resDay11.status, 200);
    assert.strictEqual(resDay11.body.claimed, true);
    assert.strictEqual(resDay11.body.streak_day, 1);
    assert.strictEqual(resDay11.body.reward, 1);
    assert.strictEqual((await getBalance(rawDb, "800001")).balance, 123);

    // (3) Emergency disable (`disable_reward_engine = 1`) blocks daily check-in with 403 DAILY_DISABLED
    await rawDb.run(`UPDATE reward_emergency_controls SET disable_reward_engine = 1 WHERE id = 1`);
    const day12Ms = baseDayMs + 10 * 86400 * 1000;
    const resDisabled = await rpcHandler(
      { method: "POST", path: "/api/wallet/claim", body: {} },
      {
        initData: { user: { id: 800001, username: "checkin_u1" }, auth_date: Math.floor(day12Ms / 1000) },
        nowMs: day12Ms,
      }
    );
    assert.strictEqual(resDisabled.status, 403);
    assert.strictEqual(resDisabled.body.code, "DAILY_DISABLED");
    assert.strictEqual((await getBalance(rawDb, "800001")).balance, 123);

    await rawDb.run(`UPDATE reward_emergency_controls SET disable_reward_engine = 0 WHERE id = 1`);
    const parity = await verifyUserLedgerParity(rawDb, "800001");
    assert.strictEqual(parity.parityOk, true);
  });

  it("22. [Phase 5G.3-D #D2] Daily login evidence freshness: rejects Day 2 completion without Day 2 bootstrap, rejects non-bootstrap user creation, and succeeds after real Day 2 bootstrap", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const day1Ms = Date.parse("2026-04-18T10:00:00Z"); // 2026-04-18 in Tehran
    const day2Ms = Date.parse("2026-04-19T10:00:00Z"); // 2026-04-19 in Tehran

    const initDay1 = {
      user: { id: 800002, username: "login_u2", first_name: "Login2" },
      auth_date: Math.floor(day1Ms / 1000),
    };
    const initDay2 = {
      user: { id: 800002, username: "login_u2", first_name: "Login2" },
      auth_date: Math.floor(day2Ms / 1000),
    };

    // (1) Non-bootstrap endpoint (e.g. PUT /api/watchlist) creates user record with mini_app_opened_at = NULL -> daily_login must still fail closed!
    await rpcHandler(
      { method: "PUT", path: "/api/watchlist", body: { symbols: ["BTC"] } },
      { initData: initDay1, nowMs: day1Ms }
    );
    const dlBeforeBoot = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/complete", body: { mission_id: "daily_login" } },
      { initData: initDay1, nowMs: day1Ms }
    );
    assert.strictEqual(dlBeforeBoot.status, 403);
    assert.strictEqual(dlBeforeBoot.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "800002")).balance, 0);

    // (2) Bootstrap on Day 1 -> daily_login on Day 1 succeeds (+5 AB)
    const bootDay1 = await rpcHandler(
      { method: "POST", path: "/api/users/bootstrap", body: {} },
      { initData: initDay1, nowMs: day1Ms }
    );
    assert.strictEqual(bootDay1.status, 200);

    const dlDay1 = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/complete", body: { mission_id: "daily_login" } },
      { initData: initDay1, nowMs: day1Ms }
    );
    assert.strictEqual(dlDay1.status, 200);
    assert.strictEqual(dlDay1.body.is_new_completion, true);
    assert.strictEqual(dlDay1.body.daily_date, "2026-04-18");
    assert.strictEqual((await getBalance(rawDb, "800002")).balance, 5);

    // (3) On Day 2, calling daily_login WITHOUT calling bootstrap/me on Day 2 MUST FAIL CLOSED with 403 MISSION_EVIDENCE_REQUIRED!
    const dlDay2WithoutBoot = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/complete", body: { mission_id: "daily_login" } },
      { initData: initDay2, nowMs: day2Ms }
    );
    assert.strictEqual(dlDay2WithoutBoot.status, 403);
    assert.strictEqual(dlDay2WithoutBoot.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "800002")).balance, 5);

    // (4) After real Day 2 bootstrap, daily_login on Day 2 succeeds (+5 AB -> 10 AB)
    const bootDay2 = await rpcHandler(
      { method: "POST", path: "/api/users/bootstrap", body: {} },
      { initData: initDay2, nowMs: day2Ms }
    );
    assert.strictEqual(bootDay2.status, 200);

    const dlDay2AfterBoot = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/complete", body: { mission_id: "daily_login" } },
      { initData: initDay2, nowMs: day2Ms }
    );
    assert.strictEqual(dlDay2AfterBoot.status, 200);
    assert.strictEqual(dlDay2AfterBoot.body.is_new_completion, true);
    assert.strictEqual(dlDay2AfterBoot.body.daily_date, "2026-04-19");
    assert.strictEqual((await getBalance(rawDb, "800002")).balance, 10);
  });

  it("23. [Phase 5G.3-D #D3] Mission evidence freshness & isolation: authenticated calendar evidence, previous-week evidence rejection on Saturday rollover, cross-user/cross-target isolation, and failed evidence recording fail-closed", async () => {
    const sqlite = new DatabaseSync(":memory:");
    let failNextEvidenceWrite = false;
    const baseAdapter = createSqliteSdkAdapter(sqlite);
    const rawDb = {
      ...baseAdapter,
      async run(sql, params) {
        if (failNextEvidenceWrite && String(sql).includes("_s2s_nonces") && String(sql).includes("INSERT INTO")) {
          throw new Error("SIMULATED_EVIDENCE_WRITE_FAILURE");
        }
        return await baseAdapter.run(sql, params);
      },
    };
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    await rawDb.run(
      `INSERT INTO analyses (id, coin, timeframe, text, title, category, author)
       VALUES ('an_fresh_1', 'BTC', '4H', 'BTC analysis 1', 'BTC 1', 'crypto', 'Admin'),
              ('an_fresh_2', 'ETH', '4H', 'ETH analysis 2', 'ETH 2', 'crypto', 'Admin')`
    );

    const { getBalance } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    // Friday 2026-04-17T18:00:00Z -> Tehran date 2026-04-17 (week 2026-04-11)
    const fridayMs = Date.parse("2026-04-17T18:00:00Z");
    // Saturday 2026-04-18T08:00:00Z -> Tehran date 2026-04-18 (new week 2026-04-18)
    const saturdayMs = Date.parse("2026-04-18T08:00:00Z");

    const userAFriday = {
      user: { id: 800003, username: "ev_user_a", first_name: "UserA" },
      auth_date: Math.floor(fridayMs / 1000),
    };
    const userASaturday = {
      user: { id: 800003, username: "ev_user_a", first_name: "UserA" },
      auth_date: Math.floor(saturdayMs / 1000),
    };
    const userBFriday = {
      user: { id: 800004, username: "ev_user_b", first_name: "UserB" },
      auth_date: Math.floor(fridayMs / 1000),
    };

    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: userAFriday, nowMs: fridayMs });
    await rpcHandler({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData: userBFriday, nowMs: fridayMs });

    // (1) Unauthenticated call or failed evidence write MUST NOT record check_calendar evidence or unlock reward
    const unauthCal = await rpcHandler({ method: "GET", path: "/api/calendar/events" }, { nowMs: fridayMs });
    assert.strictEqual(unauthCal.status, 200);

    failNextEvidenceWrite = true;
    const failedEvCal = await rpcHandler(
      { method: "GET", path: "/api/calendar/events" },
      { initData: userAFriday, nowMs: fridayMs }
    );
    assert.strictEqual(failedEvCal.status, 500);
    failNextEvidenceWrite = false;

    const calTokFail = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "check_calendar", target_id: "" } },
      { initData: userAFriday, nowMs: fridayMs }
    );
    const calCompFail = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "check_calendar", target_id: "", event_token: calTokFail.body.event_token },
      },
      { initData: userAFriday, nowMs: fridayMs }
    );
    assert.strictEqual(calCompFail.status, 403);
    assert.strictEqual(calCompFail.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "800003")).balance, 0);

    // (2) Authenticated GET /api/calendar/events when evidence write succeeds records check_calendar evidence for User A
    const calOkRes = await rpcHandler(
      { method: "GET", path: "/api/calendar/events" },
      { initData: userAFriday, nowMs: fridayMs }
    );
    assert.strictEqual(calOkRes.status, 200);

    // User B cannot use User A's calendar evidence!
    const calTokUserB = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "check_calendar", target_id: "" } },
      { initData: userBFriday, nowMs: fridayMs }
    );
    const calCompUserB = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "check_calendar", target_id: "", event_token: calTokUserB.body.event_token },
      },
      { initData: userBFriday, nowMs: fridayMs }
    );
    assert.strictEqual(calCompUserB.status, 403);
    assert.strictEqual(calCompUserB.body.code, "MISSION_EVIDENCE_REQUIRED");

    // User A completes check_calendar on Friday (+5 AB)
    const calTokUserA = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "check_calendar", target_id: "" } },
      { initData: userAFriday, nowMs: fridayMs }
    );
    const calCompUserA = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "check_calendar", target_id: "", event_token: calTokUserA.body.event_token },
      },
      { initData: userAFriday, nowMs: fridayMs }
    );
    assert.strictEqual(calCompUserA.status, 200);
    assert.strictEqual(calCompUserA.body.is_new_completion, true);
    assert.strictEqual((await getBalance(rawDb, "800003")).balance, 5);

    // (3) Target isolation & previous-week evidence rejection across Saturday boundary
    // User A views an_fresh_1 on Friday (week 2026-04-11)
    await rpcHandler({ method: "GET", path: "/api/analyses/an_fresh_1" }, { initData: userAFriday, nowMs: fridayMs });

    // User A cannot claim read_analysis for an_fresh_2 (which was not viewed)
    const tokWrongTarget = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_fresh_2" } },
      { initData: userAFriday, nowMs: fridayMs }
    );
    const compWrongTarget = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_fresh_2", event_token: tokWrongTarget.body.event_token },
      },
      { initData: userAFriday, nowMs: fridayMs }
    );
    assert.strictEqual(compWrongTarget.status, 403);
    assert.strictEqual(compWrongTarget.body.code, "MISSION_EVIDENCE_REQUIRED");

    // User A completes read_analysis for an_fresh_1 on Friday (+10 AB -> 15 AB)
    const tokFri = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_fresh_1" } },
      { initData: userAFriday, nowMs: fridayMs }
    );
    const compFri = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_fresh_1", event_token: tokFri.body.event_token },
      },
      { initData: userAFriday, nowMs: fridayMs }
    );
    assert.strictEqual(compFri.status, 200);
    assert.strictEqual(compFri.body.is_new_completion, true);
    assert.strictEqual((await getBalance(rawDb, "800003")).balance, 15);

    // On Saturday (new Tehran week 2026-04-18), User A tries to complete read_analysis AND check_calendar
    // WITHOUT viewing the analysis or calendar in the new week -> BOTH MUST FAIL CLOSED with 403!
    const tokSatNoView = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_fresh_1" } },
      { initData: userASaturday, nowMs: saturdayMs }
    );
    const compSatNoView = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_fresh_1", event_token: tokSatNoView.body.event_token },
      },
      { initData: userASaturday, nowMs: saturdayMs }
    );
    assert.strictEqual(compSatNoView.status, 403);
    assert.strictEqual(compSatNoView.body.code, "MISSION_EVIDENCE_REQUIRED");

    const calTokSatNoView = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "check_calendar", target_id: "" } },
      { initData: userASaturday, nowMs: saturdayMs }
    );
    const calCompSatNoView = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "check_calendar", target_id: "", event_token: calTokSatNoView.body.event_token },
      },
      { initData: userASaturday, nowMs: saturdayMs }
    );
    assert.strictEqual(calCompSatNoView.status, 403);
    assert.strictEqual(calCompSatNoView.body.code, "MISSION_EVIDENCE_REQUIRED");
    assert.strictEqual((await getBalance(rawDb, "800003")).balance, 15);

    // Once User A views an_fresh_1 on Saturday (in the new week 2026-04-18), completion succeeds (+10 AB -> 25 AB)
    await rpcHandler({ method: "GET", path: "/api/analyses/an_fresh_1" }, { initData: userASaturday, nowMs: saturdayMs });
    const tokSatWithView = await rpcHandler(
      { method: "POST", path: "/api/wallet/mission/issue-token", body: { mission_id: "read_analysis", target_id: "an_fresh_1" } },
      { initData: userASaturday, nowMs: saturdayMs }
    );
    const compSatWithView = await rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: { mission_id: "read_analysis", target_id: "an_fresh_1", event_token: tokSatWithView.body.event_token },
      },
      { initData: userASaturday, nowMs: saturdayMs }
    );
    assert.strictEqual(compSatWithView.status, 200);
    assert.strictEqual(compSatWithView.body.is_new_completion, true);
    assert.strictEqual(compSatWithView.body.week_start, "2026-04-18");
    assert.strictEqual((await getBalance(rawDb, "800003")).balance, 25);
  });
});

