"use strict";

/**
 * Phase 5H-1 — Watchlist Route Parity Focused Test Suite
 *
 * Covers:
 * 1. Adding valid symbols via `POST /api/watchlist` (direct router & Mini App RPC gateway),
 *    including normalization (trimming, uppercase, pair separators) and position ordering.
 * 2. Invalid inputs (`400 INVALID_SYMBOL`), malformed JSON, non-object bodies, watchlist limit
 *    enforcement (`400 WATCHLIST_LIMIT_EXCEEDED`), and duplicate symbol additions (idempotent,
 *    no duplicate SQLite rows).
 * 3. Deleting existing symbols (`200`, `action: "removed"`, position re-indexing) and
 *    non-existent symbols (`404 WATCHLIST_ITEM_NOT_FOUND`) via `DELETE /api/watchlist/:symbol`.
 * 4. Invalid/missing authentication (`401`) on both direct HTTP router and `POST /api/rpc`.
 * 5. Strict cross-user isolation between two distinct users (User A and User B):
 *    User B cannot modify, overwrite, or delete User A's watchlist items, even when attempting
 *    `user_id` spoofing in the request body or query string.
 * 6. Full regression verification for existing `GET /api/watchlist` and `PUT /api/watchlist`.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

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
        source: `export const db = {}; export default db;`,
      };
    }
    if (url === "virtual:sdk/fetch") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function fetch(...args) { return await globalThis.fetch(...args); } export default fetch;`,
      };
    }
    if (url === "virtual:sdk/api") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const api = {}; export default api;`,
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

async function setupWatchlistTestContext(options = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const { createTelegramServerlessApp } = await import("../tgcloud/lib/router.js");
  const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
  const { signTelegramWebAppInitData } = await import("../tgcloud/lib/security-boundary.js");
  const { setSecret, INTERNAL_VAULT_ACCESS } = await import("../tgcloud/lib/secrets-vault.js");

  const botToken = "1234567890:TEST_BOT_TOKEN_FOR_PHASE_5H_WATCHLIST_PARITY";
  await setSecret(
    rawDb,
    { keyName: "BOT_TOKEN", secretVal: botToken, description: "Test bot token" },
    { callerToken: INTERNAL_VAULT_ACCESS }
  );

  const maxWatchlist = options.maxWatchlist || 5;
  const app = createTelegramServerlessApp({
    rawDb,
    maxWatchlist,
  });
  const rpcHandler = createRpcEndpointHandler({
    rawDb,
    maxWatchlist,
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const userA = {
    id: 100101,
    username: "alice_watch",
    first_name: "Alice",
    language_code: "fa",
  };
  const userB = {
    id: 200202,
    username: "bob_watch",
    first_name: "Bob",
    language_code: "en",
  };

  const userAInitDataHeader = await signTelegramWebAppInitData(userA, botToken, { authDate: nowSec });
  const userBInitDataHeader = await signTelegramWebAppInitData(userB, botToken, { authDate: nowSec });

  const userARpcCtx = { initData: { user: userA, auth_date: nowSec } };
  const userBRpcCtx = { initData: { user: userB, auth_date: nowSec } };

  return {
    sqlite,
    rawDb,
    app,
    rpcHandler,
    userA,
    userB,
    userAInitDataHeader,
    userBInitDataHeader,
    userARpcCtx,
    userBRpcCtx,
    nowSec,
  };
}

describe("Phase 5H-1 — Watchlist Route Parity (POST /api/watchlist & DELETE /api/watchlist/:symbol)", () => {
  it("1. Adds valid symbols via POST /api/watchlist with normalization and deterministic position ordering", async () => {
    const { rawDb, app, rpcHandler, userA, userAInitDataHeader, userARpcCtx } =
      await setupWatchlistTestContext();

    // Add first symbol via direct router
    const add1 = await app.handleRequest({
      method: "POST",
      url: "/api/watchlist",
      headers: { "X-Telegram-Init-Data": userAInitDataHeader },
      body: { symbol: "  btcusdt  " },
    });
    assert.strictEqual(add1.status, 200);
    const body1 = await add1.json();
    assert.strictEqual(body1.status, "success");
    assert.strictEqual(body1.symbol, "BTCUSDT");
    assert.strictEqual(body1.action, "added");
    assert.strictEqual(body1.added, true);
    assert.strictEqual(body1.already_exists, false);
    assert.deepStrictEqual(body1.watchlist, ["BTCUSDT"]);
    assert.deepStrictEqual(body1.symbols, ["BTCUSDT"]);

    // Add second symbol (with slash separator) via RPC gateway
    const add2 = await rpcHandler(
      {
        method: "POST",
        path: "/api/watchlist",
        body: { symbol: "eur/usd" },
      },
      userARpcCtx
    );
    assert.strictEqual(add2.status, 200);
    assert.strictEqual(add2.body.status, "success");
    assert.strictEqual(add2.body.symbol, "EURUSD");
    assert.strictEqual(add2.body.action, "added");
    assert.strictEqual(add2.body.added, true);
    assert.deepStrictEqual(add2.body.watchlist, ["BTCUSDT", "EURUSD"]);
    assert.deepStrictEqual(add2.body.symbols, ["BTCUSDT", "EURUSD"]);

    // Add third symbol (with hyphen separator) via RPC gateway
    const add3 = await rpcHandler(
      {
        method: "POST",
        path: "/api/watchlist",
        body: { symbol: "SOL-USDT" },
      },
      userARpcCtx
    );
    assert.strictEqual(add3.status, 200);
    assert.deepStrictEqual(add3.body.watchlist, ["BTCUSDT", "EURUSD", "SOLUSDT"]);

    // Verify underlying SQLite rows and positions
    const dbRows = await rawDb.all(
      `SELECT user_id, symbol, position FROM watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": String(userA.id) }
    );
    assert.strictEqual(dbRows.length, 3);
    assert.deepStrictEqual(
      dbRows.map((r) => ({ user_id: r.user_id, symbol: r.symbol, position: r.position })),
      [
        { user_id: "100101", symbol: "BTCUSDT", position: 0 },
        { user_id: "100101", symbol: "EURUSD", position: 1 },
        { user_id: "100101", symbol: "SOLUSDT", position: 2 },
      ]
    );
  });

  it("2. Handles duplicate symbols idempotently and rejects invalid inputs and watchlist limit overflow", async () => {
    const { rawDb, app, rpcHandler, userA, userAInitDataHeader, userARpcCtx } =
      await setupWatchlistTestContext({ maxWatchlist: 3 });

    // Add initial symbol
    const firstAdd = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "BTC" } },
      userARpcCtx
    );
    assert.strictEqual(firstAdd.status, 200);
    assert.strictEqual(firstAdd.body.added, true);
    assert.strictEqual(firstAdd.body.already_exists, false);

    // Duplicate addition (case-insensitive / whitespace variant) -> idempotent 200, no duplicate DB row
    const dupAdd = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "  btc " } },
      userARpcCtx
    );
    assert.strictEqual(dupAdd.status, 200);
    assert.strictEqual(dupAdd.body.status, "success");
    assert.strictEqual(dupAdd.body.symbol, "BTC");
    assert.strictEqual(dupAdd.body.action, "added");
    assert.strictEqual(dupAdd.body.added, false);
    assert.strictEqual(dupAdd.body.already_exists, true);
    assert.deepStrictEqual(dupAdd.body.watchlist, ["BTC"]);

    const countAfterDup = await rawDb.get(
      `SELECT COUNT(*) AS cnt FROM watchlist_items WHERE user_id = :uid`,
      { ":uid": String(userA.id) }
    );
    assert.strictEqual(Number(countAfterDup.cnt), 1);

    // Invalid symbol cases -> 400 INVALID_SYMBOL
    const invalidPayloads = [
      {},
      { symbol: "" },
      { symbol: "   " },
      { symbol: "@@@" },
      { symbol: "123456" }, // digits only without asset letters
      { symbol: "BTC USDT" }, // internal whitespace
      { symbol: "BTC;DROP TABLE users" },
      { symbol: "<script>alert(1)</script>" },
      { symbol: "A".repeat(21) }, // exceeds 20 chars
      { symbol: 12345 },
      { symbol: null },
      { symbol: ["BTC"] },
    ];

    for (const badBody of invalidPayloads) {
      const res = await app.handleRequest({
        method: "POST",
        url: "/api/watchlist",
        headers: { "X-Telegram-Init-Data": userAInitDataHeader },
        body: badBody,
      });
      assert.strictEqual(res.status, 400, `Expected 400 for payload ${JSON.stringify(badBody)}`);
      const errBody = await res.json();
      assert.strictEqual(errBody.status, "error");
      assert.strictEqual(errBody.code, "INVALID_SYMBOL");
    }

    // Malformed JSON string, array bodies, and null bodies (F-03)
    const malformedRouterRes = await app.handleRequest({
      method: "POST",
      url: "/api/watchlist",
      headers: { "X-Telegram-Init-Data": userAInitDataHeader },
      body: "{bad_json_payload",
    });
    assert.strictEqual(malformedRouterRes.status, 400);
    assert.strictEqual((await malformedRouterRes.json()).code, "INVALID_JSON_BODY");

    const malformedRpcRes = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: "{bad_json_payload" },
      userARpcCtx
    );
    assert.strictEqual(malformedRpcRes.status, 400);
    assert.strictEqual(malformedRpcRes.body.code, "INVALID_JSON_BODY");

    for (const nonObjectBody of [["BTC"], "[\"BTC\"]", null, "null"]) {
      const routerNonObj = await app.handleRequest({
        method: "POST",
        url: "/api/watchlist",
        headers: { "X-Telegram-Init-Data": userAInitDataHeader },
        body: nonObjectBody,
      });
      assert.strictEqual(routerNonObj.status, 400);
      assert.strictEqual((await routerNonObj.json()).code, "INVALID_SYMBOL");
    }

    const rpcArrayBody = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: ["BTC"] },
      userARpcCtx
    );
    assert.strictEqual(rpcArrayBody.status, 400);
    assert.strictEqual(rpcArrayBody.body.code, "INVALID_JSON_BODY");

    const rpcNullBody = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: null },
      userARpcCtx
    );
    assert.strictEqual(rpcNullBody.status, 400);
    assert.strictEqual(rpcNullBody.body.code, "INVALID_SYMBOL");

    // Fill up to maxWatchlist (3)
    await rpcHandler({ method: "POST", path: "/api/watchlist", body: { symbol: "ETH" } }, userARpcCtx);
    await rpcHandler({ method: "POST", path: "/api/watchlist", body: { symbol: "TON" } }, userARpcCtx);

    // Adding a 4th distinct symbol must fail with 400 WATCHLIST_LIMIT_EXCEEDED
    const overflowRes = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "SOL" } },
      userARpcCtx
    );
    assert.strictEqual(overflowRes.status, 400);
    assert.strictEqual(overflowRes.body.status, "error");
    assert.strictEqual(overflowRes.body.code, "WATCHLIST_LIMIT_EXCEEDED");

    // Re-adding an already-present symbol at max capacity still succeeds idempotently
    const existingAtCapRes = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "ETH" } },
      userARpcCtx
    );
    assert.strictEqual(existingAtCapRes.status, 200);
    assert.strictEqual(existingAtCapRes.body.already_exists, true);
    assert.deepStrictEqual(existingAtCapRes.body.watchlist, ["BTC", "ETH", "TON"]);
  });

  it("3. Deletes existing symbols, re-indexes positions, returns 404 for missing symbols, and handles slash/empty DELETE paths consistently (F-04)", async () => {
    const { rawDb, app, rpcHandler, userA, userAInitDataHeader, userARpcCtx } =
      await setupWatchlistTestContext();

    // Seed ["BTC", "ETH", "EUR/USD"] -> stored as ["BTC", "ETH", "EURUSD"]
    for (const sym of ["BTC", "ETH", "EUR/USD"]) {
      await rpcHandler({ method: "POST", path: "/api/watchlist", body: { symbol: sym } }, userARpcCtx);
    }

    // Delete middle symbol "eth" (case-insensitive) via RPC gateway
    const delEth = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/eth" },
      userARpcCtx
    );
    assert.strictEqual(delEth.status, 200);
    assert.strictEqual(delEth.body.status, "success");
    assert.strictEqual(delEth.body.symbol, "ETH");
    assert.strictEqual(delEth.body.action, "removed");
    assert.strictEqual(delEth.body.removed, true);
    assert.strictEqual(delEth.body.deleted, true);
    assert.deepStrictEqual(delEth.body.watchlist, ["BTC", "EURUSD"]);
    assert.deepStrictEqual(delEth.body.symbols, ["BTC", "EURUSD"]);

    // Verify positions were compacted to 0, 1 in SQLite
    const rowsAfterDelete = await rawDb.all(
      `SELECT symbol, position FROM watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": String(userA.id) }
    );
    assert.deepStrictEqual(
      rowsAfterDelete.map((r) => ({ symbol: r.symbol, position: r.position })),
      [
        { symbol: "BTC", position: 0 },
        { symbol: "EURUSD", position: 1 },
      ]
    );

    // Deleting "ETH" a second time (missing symbol) -> 404 WATCHLIST_ITEM_NOT_FOUND
    const delMissing = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/ETH" },
      userARpcCtx
    );
    assert.strictEqual(delMissing.status, 404);
    assert.strictEqual(delMissing.body.status, "error");
    assert.strictEqual(delMissing.body.code, "WATCHLIST_ITEM_NOT_FOUND");
    assert.strictEqual(delMissing.body.removed, false);
    assert.deepStrictEqual(delMissing.body.watchlist, ["BTC", "EURUSD"]);

    // F-04: Missing symbol path (/api/watchlist) and trailing slash (/api/watchlist/) -> 400 INVALID_SYMBOL
    for (const emptyDeletePath of ["/api/watchlist", "/api/watchlist/"]) {
      const rDirect = await app.handleRequest({
        method: "DELETE",
        url: emptyDeletePath,
        headers: { "X-Telegram-Init-Data": userAInitDataHeader },
      });
      assert.strictEqual(rDirect.status, 400, `Expected 400 on direct router for DELETE ${emptyDeletePath}`);
      assert.strictEqual((await rDirect.json()).code, "INVALID_SYMBOL");

      const rRpc = await rpcHandler({ method: "DELETE", path: emptyDeletePath }, userARpcCtx);
      assert.strictEqual(rRpc.status, 400, `Expected 400 on RPC gateway for DELETE ${emptyDeletePath}`);
      assert.strictEqual(rRpc.body.code, "INVALID_SYMBOL");
    }

    // F-04: Encoded slash (%2F) is blocked by RPC security boundary, multi-segment slash is rejected,
    // and normalized symbol ("EURUSD" or "EUR-USD") deletes cleanly over RPC
    const rpcEncodedSlash = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/EUR%2FUSD" },
      userARpcCtx
    );
    assert.strictEqual(rpcEncodedSlash.status, 400);
    assert.strictEqual(rpcEncodedSlash.body.code, "RPC_PATH_TRAVERSAL_FORBIDDEN");

    const directSlashInSegment = await app.handleRequest({
      method: "DELETE",
      url: "/api/watchlist/EUR/USD",
      headers: { "X-Telegram-Init-Data": userAInitDataHeader },
    });
    assert.strictEqual(directSlashInSegment.status, 400);
    assert.strictEqual((await directSlashInSegment.json()).code, "INVALID_SYMBOL");

    const delEurUsd = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/EURUSD" },
      userARpcCtx
    );
    assert.strictEqual(delEurUsd.status, 200);
    assert.strictEqual(delEurUsd.body.symbol, "EURUSD");
    assert.strictEqual(delEurUsd.body.removed, true);
    assert.deepStrictEqual(delEurUsd.body.watchlist, ["BTC"]);

    // Invalid symbol on DELETE -> 400 INVALID_SYMBOL
    const delInvalid1 = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/123456" },
      userARpcCtx
    );
    assert.strictEqual(delInvalid1.status, 400);
    assert.strictEqual(delInvalid1.body.code, "INVALID_SYMBOL");

    const delInvalid2 = await app.handleRequest({
      method: "DELETE",
      url: "/api/watchlist/INVALID$SYM",
      headers: { "X-Telegram-Init-Data": userAInitDataHeader },
    });
    assert.strictEqual(delInvalid2.status, 400);
    assert.strictEqual((await delInvalid2.json()).code, "INVALID_SYMBOL");
  });

  it("4. Rejects unauthenticated or forged authentication requests with 401", async () => {
    const { app, rpcHandler, nowSec } = await setupWatchlistTestContext();

    // Missing initData on direct HTTP router
    const noAuthPost = await app.handleRequest({
      method: "POST",
      url: "/api/watchlist",
      body: { symbol: "BTC" },
    });
    assert.strictEqual(noAuthPost.status, 401);

    const noAuthDelete = await app.handleRequest({
      method: "DELETE",
      url: "/api/watchlist/BTC",
    });
    assert.strictEqual(noAuthDelete.status, 401);

    // Forged signature on direct HTTP router
    const badSigPost = await app.handleRequest({
      method: "POST",
      url: "/api/watchlist",
      headers: {
        "X-Telegram-Init-Data": `user=${encodeURIComponent(JSON.stringify({ id: 100101 }))}&auth_date=${nowSec}&hash=${"a".repeat(64)}`,
      },
      body: { symbol: "BTC" },
    });
    assert.strictEqual(badSigPost.status, 401);

    // Missing initData on RPC gateway
    const rpcNoAuthPost = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "BTC" } },
      {}
    );
    assert.strictEqual(rpcNoAuthPost.status, 401);

    const rpcNoAuthDelete = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/BTC" },
      {}
    );
    assert.strictEqual(rpcNoAuthDelete.status, 401);
  });

  it("5. Enforces strict cross-user isolation: User B cannot view, modify, or delete User A's watchlist", async () => {
    const { rawDb, app, rpcHandler, userA, userB, userBInitDataHeader, userARpcCtx, userBRpcCtx } =
      await setupWatchlistTestContext();

    // User A adds ["BTC", "ETH", "XRP"]
    for (const sym of ["BTC", "ETH", "XRP"]) {
      const r = await rpcHandler(
        { method: "POST", path: "/api/watchlist", body: { symbol: sym } },
        userARpcCtx
      );
      assert.strictEqual(r.status, 200);
    }

    // User B adds ["SOL"] while attempting to spoof User A's user_id in body and query
    const bSpoofAdd = await app.handleRequest({
      method: "POST",
      url: `/api/watchlist?user_id=${userA.id}`,
      headers: { "X-Telegram-Init-Data": userBInitDataHeader },
      body: { user_id: String(userA.id), symbol: "SOL" },
    });
    assert.strictEqual(bSpoofAdd.status, 200);
    const bSpoofAddBody = await bSpoofAdd.json();
    assert.deepStrictEqual(bSpoofAddBody.watchlist, ["SOL"]);

    // User B attempts to delete "BTC" (which exists in User A's watchlist, NOT User B's)
    const bDeleteA = await rpcHandler(
      {
        method: "DELETE",
        path: "/api/watchlist/BTC",
        query: { user_id: String(userA.id) },
        body: { user_id: String(userA.id) },
      },
      userBRpcCtx
    );
    assert.strictEqual(bDeleteA.status, 404);
    assert.strictEqual(bDeleteA.body.code, "WATCHLIST_ITEM_NOT_FOUND");
    assert.deepStrictEqual(bDeleteA.body.watchlist, ["SOL"]);

    // Verify User A's watchlist is completely intact in both API and SQLite
    const aGet = await rpcHandler({ method: "GET", path: "/api/watchlist" }, userARpcCtx);
    assert.strictEqual(aGet.status, 200);
    assert.deepStrictEqual(aGet.body.watchlist, ["BTC", "ETH", "XRP"]);

    // Even if both users share "ETH", User B deleting "ETH" only removes User B's row
    await rpcHandler({ method: "POST", path: "/api/watchlist", body: { symbol: "ETH" } }, userBRpcCtx);
    const bDelShared = await rpcHandler({ method: "DELETE", path: "/api/watchlist/ETH" }, userBRpcCtx);
    assert.strictEqual(bDelShared.status, 200);
    assert.deepStrictEqual(bDelShared.body.watchlist, ["SOL"]);

    const aRows = await rawDb.all(
      `SELECT symbol FROM watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": String(userA.id) }
    );
    assert.deepStrictEqual(aRows.map((r) => r.symbol), ["BTC", "ETH", "XRP"]);

    const bRows = await rawDb.all(
      `SELECT symbol FROM watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": String(userB.id) }
    );
    assert.deepStrictEqual(bRows.map((r) => r.symbol), ["SOL"]);
  });

  it("6. Preserves full backward compatibility and regression parity with GET /api/watchlist and PUT /api/watchlist", async () => {
    const { rpcHandler, userARpcCtx } = await setupWatchlistTestContext();

    // Initial GET -> empty
    const get0 = await rpcHandler({ method: "GET", path: "/api/watchlist" }, userARpcCtx);
    assert.strictEqual(get0.status, 200);
    assert.deepStrictEqual(get0.body, {
      status: "success",
      symbols: [],
      watchlist: [],
    });

    // PUT replaces watchlist
    const put1 = await rpcHandler(
      {
        method: "PUT",
        path: "/api/watchlist",
        body: { symbols: ["btc", "eth", "btc", "ton"] },
      },
      userARpcCtx
    );
    assert.strictEqual(put1.status, 200);
    assert.deepStrictEqual(put1.body, {
      status: "success",
      symbols: ["BTC", "ETH", "TON"],
    });

    // POST appends to the PUT-created list
    const postAfterPut = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "ada" } },
      userARpcCtx
    );
    assert.strictEqual(postAfterPut.status, 200);
    assert.deepStrictEqual(postAfterPut.body.watchlist, ["BTC", "ETH", "TON", "ADA"]);

    // DELETE removes from the list
    const delAfterPost = await rpcHandler(
      { method: "DELETE", path: "/api/watchlist/ETH" },
      userARpcCtx
    );
    assert.strictEqual(delAfterPost.status, 200);
    assert.deepStrictEqual(delAfterPost.body.watchlist, ["BTC", "TON", "ADA"]);

    // Final GET reflects exact state
    const getFinal = await rpcHandler({ method: "GET", path: "/api/watchlist" }, userARpcCtx);
    assert.strictEqual(getFinal.status, 200);
    assert.deepStrictEqual(getFinal.body, {
      status: "success",
      symbols: ["BTC", "TON", "ADA"],
      watchlist: ["BTC", "TON", "ADA"],
    });
  });

  it("7. [F-01 & F-02] Prevents duplicate rows and maxWatchlist overflow under concurrent Promise.all requests", async () => {
    const { rawDb, rpcHandler, userA, userARpcCtx } =
      await setupWatchlistTestContext({ maxWatchlist: 3 });

    // Wrap rawDb methods with a micro-delay so concurrent requests genuinely interleave across async ticks
    const origRun = rawDb.run.bind(rawDb);
    const origAll = rawDb.all.bind(rawDb);
    const origGet = rawDb.get.bind(rawDb);
    const tickDelay = () => new Promise((resolve) => setTimeout(resolve, 5));
    rawDb.run = async (sql, params) => {
      await tickDelay();
      return await origRun(sql, params);
    };
    rawDb.all = async (sql, params) => {
      await tickDelay();
      return await origAll(sql, params);
    };
    rawDb.get = async (sql, params) => {
      await tickDelay();
      return await origGet(sql, params);
    };

    // Part A (F-01): 6 concurrent requests for the same normalized symbol ("BTCUSDT")
    const dupVariants = ["BTCUSDT", "  btcusdt ", "btc-usdt", "BTC/USDT", "BTC_USDT", "btcusdt"];
    const dupResults = await Promise.all(
      dupVariants.map((sym) =>
        rpcHandler({ method: "POST", path: "/api/watchlist", body: { symbol: sym } }, userARpcCtx)
      )
    );

    for (const res of dupResults) {
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, "success");
      assert.strictEqual(res.body.symbol, "BTCUSDT");
      assert.deepStrictEqual(res.body.watchlist, ["BTCUSDT"]);
    }

    const newlyAddedCount = dupResults.filter((r) => r.body.added === true && r.body.already_exists === false).length;
    const alreadyExistedCount = dupResults.filter((r) => r.body.added === false && r.body.already_exists === true).length;
    assert.strictEqual(newlyAddedCount, 1, "Exactly 1 concurrent duplicate request must perform the insert");
    assert.strictEqual(alreadyExistedCount, 5, "Remaining 5 concurrent duplicate requests must report already_exists=true");

    const rowsAfterConcurrentDup = await origAll(
      `SELECT id, symbol, position FROM watchlist_items WHERE user_id = :uid`,
      { ":uid": String(userA.id) }
    );
    assert.strictEqual(rowsAfterConcurrentDup.length, 1, "SQLite must contain strictly 1 row for BTCUSDT");

    // Part B (F-02): Seed 2nd item ("ETH") so user is at maxWatchlist - 1 (2 of 3)
    const addSecond = await rpcHandler(
      { method: "POST", path: "/api/watchlist", body: { symbol: "ETH" } },
      userARpcCtx
    );
    assert.strictEqual(addSecond.status, 200);
    assert.deepStrictEqual(addSecond.body.watchlist, ["BTCUSDT", "ETH"]);

    // Fire 5 concurrent requests for 5 distinct new symbols when only 1 slot remains (maxWatchlist = 3)
    const candidateSymbols = ["SOL", "ADA", "TON", "XRP", "DOGE"];
    const capResults = await Promise.all(
      candidateSymbols.map((sym) =>
        rpcHandler({ method: "POST", path: "/api/watchlist", body: { symbol: sym } }, userARpcCtx)
      )
    );

    const capSuccesses = capResults.filter((r) => r.status === 200);
    const capRejections = capResults.filter((r) => r.status === 400);
    assert.strictEqual(capSuccesses.length, 1, "Exactly 1 concurrent request must fill the final watchlist slot");
    assert.strictEqual(capRejections.length, 4, "Remaining 4 concurrent requests must be rejected with 400");
    for (const rej of capRejections) {
      assert.strictEqual(rej.body.status, "error");
      assert.strictEqual(rej.body.code, "WATCHLIST_LIMIT_EXCEEDED");
    }

    const finalDbRows = await origAll(
      `SELECT id, symbol, position FROM watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
      { ":uid": String(userA.id) }
    );
    assert.strictEqual(finalDbRows.length, 3, "SQLite row count must never exceed maxWatchlist (3)");
    const uniqueFinalSymbols = new Set(finalDbRows.map((r) => r.symbol));
    assert.strictEqual(uniqueFinalSymbols.size, 3, "All 3 stored symbols must be distinct");
  });
});
