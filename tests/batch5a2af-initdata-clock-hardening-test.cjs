// ============================================================================
// Batch 5A-2A-F — Regression Tests: initData Time Validation Fail-Closed
// (`tests/batch5a2af-initdata-clock-hardening-test.cjs`)
// ============================================================================
// Verifies the real Production code paths in:
//   - tgcloud/endpoints/rpc.js (`createRpcEndpointHandler` & `export default`)
//   - tgcloud/lib/router.js (`validatePlatformInitDataContext` & router clock)
//   - tgcloud/lib/security-boundary.js (`verifyTelegramInitData`)
// against an in-memory SQLite DB (`node:sqlite` + `migrateUp`).
// ============================================================================

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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
              const active = globalThis.__TEST_SDK_DB__;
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
            throw new Error("External fetch forbidden in Batch 5A-2A-F tests");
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

const TEST_BOT_TOKEN = "999999:SYNTHETIC_BOT_TOKEN_5A2AF_NEVER_LIVE";
const TEST_S2S_SECRET = "synthetic_s2s_secret_5a2af_32bytes_min";
const NOW_MS = Date.UTC(2026, 7, 20, 12, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);
const USER = Object.freeze({ id: 520001, username: "clock_user", first_name: "Clock" });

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

function createTestDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return {
    async run(sql, params) {
      const t = String(sql).trim();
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
      const b = normalizeParams(t, params);
      const st = sqlite.prepare(t);
      return (Object.keys(b).length > 0 ? st.get(b) : st.get()) ?? null;
    },
    async all(sql, params) {
      const t = String(sql).trim();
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

function signTelegramInitData(botToken, userObj, authDateSec) {
  const params = new Map([
    ["auth_date", String(authDateSec)],
    ["query_id", "AAH_5a2af_regression"],
    ["user", JSON.stringify(userObj)],
  ]);
  const dataCheckString = [...params.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const encoded = [...params.entries()].map(
    ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
  );
  encoded.push(`hash=${hash}`);
  return encoded.join("&");
}

async function setup() {
  const db = createTestDb();
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const sbMod = await import("../tgcloud/lib/security-boundary.js");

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

  globalThis.__TEST_SDK_DB__ = db;
  const gateway = sbMod.createPrivilegedGateway(db);
  return { db, rpcMod, routerMod, gateway };
}

describe("Batch 5A-2A-F — initData Time Validation Fail-Closed Regression", () => {
  it("Scenarios 1–3: numeric nowMs enforces valid=200, expired=401, future=401", async () => {
    const { db, rpcMod } = await setup();
    const rpc = rpcMod.createRpcEndpointHandler({ rawDb: db, nowMs: NOW_MS });

    const okRes = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: NOW_SEC - 60 } }
    );
    assert.equal(okRes.status, 200);

    const expRes = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: NOW_SEC - 86401 } }
    );
    assert.equal(expRes.status, 401);
    assert.equal(expRes.body.code, "EXPIRED_INIT_DATA");

    const futRes = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: NOW_SEC + 301 } }
    );
    assert.equal(futRes.status, 401);
    assert.equal(futRes.body.code, "FUTURE_AUTH_DATE");
  });

  it("Scenarios 4–6: function nowMs evaluates properly and enforces valid=200, expired=401, future=401", async () => {
    const { db, rpcMod } = await setup();
    const rpc = rpcMod.createRpcEndpointHandler({ rawDb: db, nowMs: () => NOW_MS });

    const okRes = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: NOW_SEC - 60 } }
    );
    assert.equal(okRes.status, 200);

    const expRes = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: NOW_SEC - 86400 * 7 } }
    );
    assert.equal(expRes.status, 401);
    assert.equal(expRes.body.code, "EXPIRED_INIT_DATA");

    const futRes = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: NOW_SEC + 3600 } }
    );
    assert.equal(futRes.status, 401);
    assert.equal(futRes.body.code, "FUTURE_AUTH_DATE");
  });

  it("Scenario 7 & invalid overrides: non-throwing invalid nowMs overrides fail closed via RPC & router (401 INVALID_AUTH_CLOCK, no Date.now() fallback)", async () => {
    const { db, rpcMod, routerMod } = await setup();
    const realNowSec = Math.floor(Date.now() / 1000);
    // Even with a fresh real-time auth_date, invalid explicit overrides MUST fail closed (never fall back to Date.now()).
    const freshInitData = { user: USER, auth_date: realNowSec - 10 };

    const invalidNowMsCases = [
      ["invalid string", "not-a-timestamp"],
      ["empty string", ""],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["-Infinity", -Infinity],
      ["zero", 0],
      ["negative", -1000],
      ["object", { ms: NOW_MS }],
      ["fn returning NaN", () => NaN],
      ["fn returning invalid string", () => "bad"],
      ["fn returning 0", () => 0],
      ["fn returning negative", () => -5000],
      ["fn returning Infinity", () => Infinity],
    ];

    for (const [label, badNowMs] of invalidNowMsCases) {
      const rpc = rpcMod.createRpcEndpointHandler({ rawDb: db, nowMs: badNowMs });
      const res = await rpc(
        { method: "GET", path: "/api/wallet/history" },
        { initData: freshInitData }
      );
      assert.equal(res.status, 401, `Expected 401 for nowMs=${label}, got ${res.status}`);
      assert.equal(res.body.code, "INVALID_AUTH_CLOCK", `Expected INVALID_AUTH_CLOCK for nowMs=${label}`);
      const serialized = JSON.stringify(res.body);
      assert.equal(serialized.includes("not-a-timestamp"), false);
    }

    // Also verify validatePlatformInitDataContext rejects invalid nowSec / nowEpoch / maxAgeSeconds directly
    for (const badOpts of [
      { requireAuthDate: true, nowEpoch: NaN },
      { requireAuthDate: true, nowEpoch: Infinity },
      { requireAuthDate: true, nowEpoch: -Infinity },
      { requireAuthDate: true, nowEpoch: 0 },
      { requireAuthDate: true, nowEpoch: -100 },
      { requireAuthDate: true, nowEpoch: "bad" },
      { requireAuthDate: true, nowEpoch: null },
      { requireAuthDate: true, nowSec: NaN },
      { requireAuthDate: true, nowSec: 0 },
      { requireAuthDate: true, nowSec: NOW_SEC, maxAgeSeconds: NaN },
      { requireAuthDate: true, nowSec: NOW_SEC, maxAgeSeconds: -1 },
    ]) {
      const r = routerMod.validatePlatformInitDataContext(freshInitData, badOpts);
      assert.equal(r.ok, false);
      assert.equal(r.status, 401);
      assert.equal(r.code, "INVALID_AUTH_CLOCK");
    }
  });

  it("Scenario 8a (router.js): throwing function nowMs fails closed with 401 INVALID_AUTH_CLOCK and no secret leak", async () => {
    const { db, routerMod } = await setup();
    const realNowSec = Math.floor(Date.now() / 1000);
    const freshInitData = { user: USER, auth_date: realNowSec - 10 };
    const app = routerMod.createTelegramServerlessApp({ rawDb: db });
    const throwingFn = () => {
      throw new Error("SENSITIVE_CLOCK_ERROR_SECRET_XYZ");
    };

    const res = await app.handleRequest({
      method: "GET",
      url: "https://miniapp.local/api/wallet/history",
      nowMs: throwingFn,
      [routerMod.TRUSTED_PLATFORM_AUTH_SYMBOL]: freshInitData,
    });
    const body = JSON.parse(await res.text());
    assert.equal(res.status, 401);
    assert.equal(body.code, "INVALID_AUTH_CLOCK");
    assert.equal(JSON.stringify(body).includes("SENSITIVE_CLOCK_ERROR_SECRET_XYZ"), false);
  });

  it("Scenario 8b (rpc.js:839-840): throwing function nowMs via rpcHandler MUST fail closed without uncaught throw", async () => {
    const { db, rpcMod } = await setup();
    const realNowSec = Math.floor(Date.now() / 1000);
    const freshInitData = { user: USER, auth_date: realNowSec - 10 };
    const rpc = rpcMod.createRpcEndpointHandler({
      rawDb: db,
      nowMs: () => {
        throw new Error("SENSITIVE_CLOCK_ERROR_SECRET_XYZ");
      },
    });

    const res = await rpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: freshInitData }
    );
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "INVALID_AUTH_CLOCK");
    assert.equal(JSON.stringify(res.body).includes("SENSITIVE_CLOCK_ERROR_SECRET_XYZ"), false);
  });

  it("Scenarios 9–11: security-boundary verifyTelegramInitData fails closed for nowEpoch=NaN, Infinity, 0, negative, and invalid maxAgeSeconds", async () => {
    const { gateway } = await setup();
    const realNowSec = Math.floor(Date.now() / 1000);
    const signedInit = signTelegramInitData(TEST_BOT_TOKEN, USER, realNowSec - 30);

    for (const [label, opts] of [
      ["NaN", { nowEpoch: NaN }],
      ["Infinity", { nowEpoch: Infinity }],
      ["-Infinity", { nowEpoch: -Infinity }],
      ["zero", { nowEpoch: 0 }],
      ["negative", { nowEpoch: -60 }],
      ["string bad", { nowEpoch: "bad" }],
      ["null", { nowEpoch: null }],
      ["maxAge NaN", { nowEpoch: realNowSec, maxAgeSeconds: NaN }],
      ["maxAge negative", { nowEpoch: realNowSec, maxAgeSeconds: -1 }],
    ]) {
      const res = await gateway.verifyTelegramInitData(signedInit, opts);
      assert.equal(res.ok, false, `Expected fail-closed for verifyTelegramInitData (${label})`);
      assert.equal(res.status, 401);
      assert.equal(res.code, "INVALID_AUTH_CLOCK");
    }

    // Sanity: valid signed initData with valid numeric nowEpoch still succeeds
    const validRes = await gateway.verifyTelegramInitData(signedInit, { nowEpoch: realNowSec });
    assert.equal(validRes.ok, true);
    assert.equal(validRes.user.id, String(USER.id));
  });

  it("Scenario 12: default exported RPC handler without overrides preserves normal Telegram behavior (valid=200, expired=401, future=401) and fails closed on bad ctx.nowMs", async () => {
    const { rpcMod } = await setup();
    const defaultRpc = rpcMod.default;
    const realNowSec = Math.floor(Date.now() / 1000);

    const okRes = await defaultRpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: realNowSec - 30 } }
    );
    assert.equal(okRes.status, 200);

    const expRes = await defaultRpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: realNowSec - 86401 } }
    );
    assert.equal(expRes.status, 401);
    assert.equal(expRes.body.code, "EXPIRED_INIT_DATA");

    const futRes = await defaultRpc(
      { method: "GET", path: "/api/wallet/history" },
      { initData: { user: USER, auth_date: realNowSec + 301 } }
    );
    assert.equal(futRes.status, 401);
    assert.equal(futRes.body.code, "FUTURE_AUTH_DATE");

    // Valid ctx.nowMs function override enforces expiry
    const badFnRes = await defaultRpc(
      { method: "GET", path: "/api/wallet/history" },
      {
        initData: { user: USER, auth_date: realNowSec - 86400 * 7 },
        nowMs: () => realNowSec * 1000,
      }
    );
    assert.equal(badFnRes.status, 401);
    assert.equal(badFnRes.body.code, "EXPIRED_INIT_DATA");
  });
});
