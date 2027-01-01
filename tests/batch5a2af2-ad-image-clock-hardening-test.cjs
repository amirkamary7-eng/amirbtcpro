// ============================================================================
// Batch 5A-2A-F2 — Advertisement Image Clock Hardening Regression Tests
// (`tests/batch5a2af2-ad-image-clock-hardening-test.cjs`)
// ============================================================================
// Exercises the real `createRpcEndpointHandler` code path against an in-memory
// SQLite database (`node:sqlite` + `migrateUp`) with zero live calls or secrets.
// ============================================================================

"use strict";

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
        source: `
          export const db = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_F2_SDK_DB__;
              if (!active) {
                throw new Error("Virtual sdk/db." + String(prop) + " is not configured");
              }
              if (typeof active[prop] !== "function") {
                return active[prop];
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
          export async function fetch() {
            throw new Error("External fetch forbidden in Batch 5A-2A-F2 tests");
          }
          export default fetch;
        `,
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

const TEST_BOT_TOKEN = "999999:SYNTHETIC_BOT_TOKEN_5A2AF2_NEVER_LIVE";
const TEST_S2S_SECRET = "synthetic_s2s_secret_5a2af2_32bytes_min";
const NOW_MS = Date.UTC(2026, 7, 20, 12, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const USER = Object.freeze({ id: 520002, username: "ad_clock_user", first_name: "AdClock" });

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

function createTestDb(queryLog = null) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return {
    async run(sql, params) {
      const t = String(sql).trim();
      if (queryLog) queryLog.push(t);
      if (!params || Object.keys(params).length === 0) {
        sqlite.exec(t);
        return { rowsAffected: 1, changes: 1, lastInsertRowid: 0 };
      }
      const info = sqlite.prepare(t).run(normalizeParams(t, params));
      const ch = Number(info.changes ?? 0);
      return { rowsAffected: ch, changes: ch, lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
    },
    async get(sql, params) {
      const t = String(sql).trim();
      if (queryLog) queryLog.push(t);
      const b = normalizeParams(t, params);
      const st = sqlite.prepare(t);
      return (Object.keys(b).length > 0 ? st.get(b) : st.get()) ?? null;
    },
    async all(sql, params) {
      const t = String(sql).trim();
      if (queryLog) queryLog.push(t);
      const b = normalizeParams(t, params);
      const st = sqlite.prepare(t);
      return (Object.keys(b).length > 0 ? st.all(b) : st.all()) ?? [];
    },
    async exec(rawSql) {
      sqlite.exec(rawSql);
      return { ok: true };
    },
  };
}

async function setup() {
  const queryLog = [];
  const db = createTestDb(queryLog);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");

  await migrateUp(db);
  await vaultMod.setSecret(
    db,
    { keyName: "BOT_TOKEN", secretVal: TEST_BOT_TOKEN },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );
  await vaultMod.setSecret(
    db,
    { keyName: "S2S_SHARED_SECRET", secretVal: TEST_S2S_SECRET },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );
  await db.run(
    `INSERT INTO users (telegram_id, username, first_name, channel_joined, is_premium, created_at, updated_at)
     VALUES (:uid, :uname, :fname, 1, 0, :now, :now)`,
    { ":uid": String(USER.id), ":uname": USER.username, ":fname": USER.first_name, ":now": NOW_SEC }
  );
  globalThis.__TEST_F2_SDK_DB__ = db;
  queryLog.length = 0;
  return { db, queryLog, rpcMod };
}

describe("Batch 5A-2A-F2 — Advertisement Image Clock Hardening", () => {
  it("1. Throwing function nowMs on /api/advertisements/image/:id fails closed (401 INVALID_AUTH_CLOCK), called once, no leak, zero DB queries", async () => {
    const { db, queryLog, rpcMod } = await setup();
    let calls = 0;
    const rpc = rpcMod.createRpcEndpointHandler({
      rawDb: db,
      nowMs: () => {
        calls++;
        throw new Error("AD_IMG_SECRET_CLOCK_EXCEPTION_5A2AF2");
      },
    });

    const res = await rpc(
      { method: "GET", path: "/api/advertisements/image/1" },
      { initData: { user: USER, auth_date: NOW_SEC - 30 } }
    );
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "INVALID_AUTH_CLOCK");
    assert.equal(calls, 1);
    assert.equal(queryLog.length, 0);
    const serialized = JSON.stringify(res.body);
    assert.equal(serialized.includes("AD_IMG_SECRET_CLOCK_EXCEPTION_5A2AF2"), false);
    assert.equal(serialized.includes("stack"), false);
  });

  it("2. Numeric nowMs on /api/advertisements/image/:id preserves normal auth behavior (valid passes auth guard, expired/future rejected 401)", async () => {
    const { db, rpcMod } = await setup();
    const rpc = rpcMod.createRpcEndpointHandler({ rawDb: db, nowMs: NOW_MS });

    const validRes = await rpc(
      { method: "GET", path: "/api/advertisements/image/999999" },
      { initData: { user: USER, auth_date: NOW_SEC - 30 } }
    );
    assert.notEqual(validRes.status, 401);

    const expRes = await rpc(
      { method: "GET", path: "/api/advertisements/image/999999" },
      { initData: { user: USER, auth_date: NOW_SEC - 86401 } }
    );
    assert.equal(expRes.status, 401);
    assert.equal(expRes.body.code, "EXPIRED_INIT_DATA");

    const futRes = await rpc(
      { method: "GET", path: "/api/advertisements/image/999999" },
      { initData: { user: USER, auth_date: NOW_SEC + 301 } }
    );
    assert.equal(futRes.status, 401);
    assert.equal(futRes.body.code, "FUTURE_AUTH_DATE");
  });

  it("3. Valid function nowMs on /api/advertisements/image/:id is invoked EXACTLY once across guard and router", async () => {
    const { db, rpcMod } = await setup();
    let calls = 0;
    const rpc = rpcMod.createRpcEndpointHandler({
      rawDb: db,
      nowMs: () => {
        calls++;
        return NOW_MS;
      },
    });

    const validRes = await rpc(
      { method: "GET", path: "/api/advertisements/image/999999" },
      { initData: { user: USER, auth_date: NOW_SEC - 30 } }
    );
    assert.notEqual(validRes.status, 401);
    assert.equal(calls, 1, "function nowMs must be evaluated exactly once on ad-image route");
  });

  it("4. Other RPC routes (including drain-eligible route) continue using shared single-call helper with zero drain on 401", async () => {
    const { db, queryLog, rpcMod } = await setup();

    // Throwing nowMs on drain-eligible route -> 401, calls=1, 0 DB/outbox queries
    let throwCalls = 0;
    queryLog.length = 0;
    const throwRes = await rpcMod.createRpcEndpointHandler({
      rawDb: db,
      nowMs: () => {
        throwCalls++;
        throw new Error("OTHER_ROUTE_SECRET_CLOCK_ERR");
      },
    })(
      { method: "GET", path: "/api/notifications/platform/unread-count" },
      { initData: { user: USER, auth_date: NOW_SEC - 30 } }
    );
    assert.equal(throwRes.status, 401);
    assert.equal(throwRes.body.code, "INVALID_AUTH_CLOCK");
    assert.equal(throwCalls, 1);
    assert.equal(queryLog.length, 0);
    assert.equal(JSON.stringify(throwRes.body).includes("OTHER_ROUTE_SECRET_CLOCK_ERR"), false);

    // Valid function nowMs on drain-eligible route -> 200, calls=1
    let okCalls = 0;
    queryLog.length = 0;
    const okRes = await rpcMod.createRpcEndpointHandler({
      rawDb: db,
      nowMs: () => {
        okCalls++;
        return NOW_MS;
      },
    })(
      { method: "GET", path: "/api/notifications/platform/unread-count" },
      { initData: { user: USER, auth_date: NOW_SEC - 30 } }
    );
    assert.equal(okRes.status, 200);
    assert.equal(okCalls, 1);
    assert.ok(queryLog.length > 0);
  });

  it("5. Advertisement image route fails closed (401 INVALID_AUTH_CLOCK) for invalid nowMs/nowSec values without Date.now() fallback", async () => {
    const { db, queryLog, rpcMod } = await setup();
    const realNowSec = Math.floor(Date.now() / 1000);
    const freshInitData = { user: USER, auth_date: realNowSec - 10 };

    const invalidOptions = [
      ["nowMs=NaN", { rawDb: db, nowMs: NaN }],
      ["nowMs=Infinity", { rawDb: db, nowMs: Infinity }],
      ["nowMs=-Infinity", { rawDb: db, nowMs: -Infinity }],
      ["nowMs=0", { rawDb: db, nowMs: 0 }],
      ["nowMs=-1000", { rawDb: db, nowMs: -1000 }],
      ["nowMs=invalid string", { rawDb: db, nowMs: "not-a-timestamp" }],
      ["nowMs=empty string", { rawDb: db, nowMs: "" }],
      ["nowMs=object", { rawDb: db, nowMs: { ms: NOW_MS } }],
      ["nowMs=() => NaN", { rawDb: db, nowMs: () => NaN }],
      ["nowMs=() => 'bad'", { rawDb: db, nowMs: () => "bad" }],
      ["nowMs=() => 0", { rawDb: db, nowMs: () => 0 }],
      ["nowMs=() => -5", { rawDb: db, nowMs: () => -5 }],
      ["nowSec=NaN", { rawDb: db, nowSec: NaN }],
      ["nowSec=Infinity", { rawDb: db, nowSec: Infinity }],
      ["nowSec=0", { rawDb: db, nowSec: 0 }],
      ["nowSec=-10", { rawDb: db, nowSec: -10 }],
      ["nowSec='bad'", { rawDb: db, nowSec: "bad" }],
    ];

    for (const [label, opts] of invalidOptions) {
      queryLog.length = 0;
      const res = await rpcMod.createRpcEndpointHandler(opts)(
        { method: "GET", path: "/api/advertisements/image/1" },
        { initData: freshInitData }
      );
      assert.equal(res.status, 401, `Expected 401 for ${label}, got ${res.status}`);
      assert.equal(res.body.code, "INVALID_AUTH_CLOCK", `Expected INVALID_AUTH_CLOCK for ${label}`);
      assert.equal(queryLog.length, 0, `Expected 0 DB queries on rejected ${label}`);
    }
  });
});
