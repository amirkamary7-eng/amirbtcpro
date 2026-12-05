// ============================================================================
// Batch 2D-1 / Phase 1 — Telegram-First Admin Alert Economy Test Suite
// (`tests/batch2d-phase1-alert-economy-test.cjs`)
// ============================================================================
// Exercises real SQLite (`node:sqlite` + `migrateUp`) + Router (`tgcloud/lib/router.js`)
// + RPC Gateway (`tgcloud/endpoints/rpc.js`) + `tgcloud/lib/admin-alert-economy.js`
// across all 3 Admin Alert Economy endpoints:
//   1. GET /api/admin/alert-economy/configs             (RBAC: market.alerts)
//   2. PUT /api/admin/alert-economy/configs/:alertType  (RBAC: market.alerts)
//   3. GET /api/admin/alert-economy/dashboard           (RBAC: market.alerts)
// ============================================================================

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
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

const BOT_TOKEN = "999999:TEST_BATCH2D_PHASE1_SECRET_BOT_TOKEN";
const S2S_SECRET = "test_batch2d_phase1_s2s_hmac_secret_32bytes";

const SUPER_ADMIN_ID = "940001";
const ALERTS_ADMIN_ID = "940002";
const WALLET_ONLY_ADMIN_ID = "940003";
const ADS_ONLY_ADMIN_ID = "940004";
const LEGACY_EMPTY_PERMS_ADMIN_ID = "940005";
const INACTIVE_ALERTS_ADMIN_ID = "940006";
const REGULAR_USER_ID = "340001";

function createTestSqliteDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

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
    _sqlite: sqlite,
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        sqlite.exec(trimmed);
        return { rowsAffected: 1, changes: 1, lastInsertRowid: 0 };
      }
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const info = stmt.run(bound);
      const ch = Number(info.changes ?? 0);
      return {
        rowsAffected: ch,
        changes: ch,
        lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      };
    },
    async get(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row ?? null;
    },
    async all(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return rows ?? [];
    },
    async exec(rawSql) {
      sqlite.exec(rawSql);
      return { ok: true };
    },
  };
}

function buildTelegramInitData(botToken, userObj, authDateSec) {
  const params = new Map();
  params.set("auth_date", String(authDateSec));
  params.set("query_id", "AAH_batch2d_phase1_test");
  params.set("user", JSON.stringify(userObj));

  const pairs = [];
  for (const [k, v] of [...params.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    pairs.push(`${k}=${v}`);
  }
  const dataCheckString = pairs.join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const encoded = [];
  for (const [k, v] of params.entries()) {
    encoded.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  encoded.push(`hash=${hash}`);
  return encoded.join("&");
}

function parseBody(body) {
  if (typeof body === "string") {
    return JSON.parse(body);
  }
  return body;
}

async function setupEnvironment(initialNowMs = Date.UTC(2026, 7, 15, 20, 30, 5)) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const adminAlertEconomyMod = await import("../tgcloud/lib/admin-alert-economy.js");

  await migrationMod.migrateUp(rawDb);
  await vaultMod.setSecret(
    rawDb,
    { keyName: "BOT_TOKEN", secretVal: BOT_TOKEN },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );
  await vaultMod.setSecret(
    rawDb,
    { keyName: "S2S_SHARED_SECRET", secretVal: S2S_SECRET },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );

  let currentNowMs = initialNowMs;
  const nowSec = Math.floor(initialNowMs / 1000);
  let externalFetchCalls = 0;

  const apiClient = {
    async sendMessage() {
      return { ok: true, result: { message_id: 1 } };
    },
  };

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;
  globalThis.__TEST_SDK_FETCH__ = async (url) => {
    externalFetchCalls += 1;
    throw new Error(`External fetch MUST NOT be called in Batch 2D-1 tests (got ${String(url)})`);
  };

  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: JSON.stringify(["*"]), active: 1 },
    { id: ALERTS_ADMIN_ID, role: "admin", perms: JSON.stringify(["market.alerts"]), active: 1 },
    { id: WALLET_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["wallet.view", "wallet.manage"]), active: 1 },
    { id: ADS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["ads.manage"]), active: 1 },
    { id: LEGACY_EMPTY_PERMS_ADMIN_ID, role: "admin", perms: "[]", active: 1 },
    { id: INACTIVE_ALERTS_ADMIN_ID, role: "admin", perms: JSON.stringify(["market.alerts"]), active: 0 },
  ];

  for (const a of admins) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
       VALUES (:uid, :uname, 'Admin', :role, 1, :now, :now)`,
      { ":uid": a.id, ":uname": `admin_${a.id}`, ":role": a.role, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:uid, :role, :perms, :active, :now, :now)`,
      { ":uid": a.id, ":role": a.role, ":perms": a.perms, ":active": a.active, ":now": nowSec }
    );
  }

  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
     VALUES (:uid, 'regular_user', 'Reg', 'User', 1, :now, :now)`,
    { ":uid": REGULAR_USER_ID, ":now": nowSec }
  );

  const webAppUrl = "https://app.amirbtc.test";
  const app = routerMod.createTelegramServerlessApp({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl,
    telegramAppId: "app_test_2d1",
    nowMs: () => currentNowMs,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl,
    telegramAppId: "app_test_2d1",
    nowMs: () => currentNowMs,
  });

  function makeInitDataHeader(userId, username = `user_${userId}`) {
    return buildTelegramInitData(
      BOT_TOKEN,
      { id: Number(userId), username, first_name: "Test", last_name: "User" },
      Math.floor(currentNowMs / 1000)
    );
  }

  function makePlatformCtx(userId, username = `user_${userId}`) {
    return {
      nowMs: currentNowMs,
      initData: {
        auth_date: Math.floor(currentNowMs / 1000),
        query_id: "AAH_rpc_batch2d1",
        user: {
          id: Number(userId),
          username,
          first_name: "Test",
          last_name: "User",
        },
      },
    };
  }

  function makeTrustedRouterReq({ method, path: reqPath, body, userId }) {
    const req = {
      method,
      url: reqPath,
      headers: { "content-type": "application/json" },
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : "",
      nowMs: currentNowMs,
    };
    if (userId) {
      req[routerMod.TRUSTED_PLATFORM_AUTH_SYMBOL] = {
        auth_date: Math.floor(currentNowMs / 1000),
        query_id: "AAH_router_direct_2d1",
        user: {
          id: Number(userId),
          username: `user_${userId}`,
          first_name: "Test",
          last_name: "User",
        },
      };
    }
    return req;
  }

  return {
    rawDb,
    vaultMod,
    app,
    routerMod,
    rpcMod,
    rpcHandler,
    adminAlertEconomyMod,
    getNowMs: () => currentNowMs,
    setNowMs(nextMs) {
      currentNowMs = nextMs;
      globalThis.__TEST_SDK_DB__ = rawDb;
      globalThis.__TEST_SDK_API__ = apiClient;
    },
    getExternalFetchCalls: () => externalFetchCalls,
    makeInitDataHeader,
    makePlatformCtx,
    makeTrustedRouterReq,
  };
}

describe("Batch 2D-1 / Phase 1 — Telegram-First Admin Alert Economy", () => {
  it("1. V8 Isolate / Runtime & SQLite Safety Static Audit on admin-alert-economy.js", async () => {
    const filePath = path.resolve(__dirname, "../tgcloud/lib/admin-alert-economy.js");
    const src = fs.readFileSync(filePath, "utf8");
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");

    assert.equal(/\brequire\s*\(/.test(codeOnly), false, "Must not use CommonJS require()");
    assert.equal(/\bprocess\.env\b/.test(codeOnly), false, "Must not read process.env");
    assert.equal(/\bBuffer\b/.test(codeOnly), false, "Must not use Node Buffer");
    assert.equal(/["']node:/.test(codeOnly), false, "Must not import node:* built-ins");
    assert.equal(/\bnew\s+URL\s*\(/.test(codeOnly), false, "Must not rely on global URL constructor");
    assert.equal(/\bnew\s+URLSearchParams\s*\(/.test(codeOnly), false, "Must not rely on global URLSearchParams");
    assert.equal(/\bRETURNING\b/i.test(codeOnly), false, "Must not use SQLite RETURNING clause");
    assert.equal(/\b(?:BEGIN|COMMIT|ROLLBACK)\b/i.test(codeOnly), false, "Must not use manual transaction statements");
    assert.match(codeOnly, /assertPublicDbProxyEnforced/, "Must enforce public DB proxy invariant");
  });

  it("2. RPC Allowlist, Method Discipline & Scope Isolation (All 3 Routes via POST /api/rpc)", async () => {
    const env = await setupEnvironment();

    const validCalls = [
      { method: "GET", path: "/api/admin/alert-economy/configs" },
      { method: "PUT", path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: 4 } },
      { method: "GET", path: "/api/admin/alert-economy/dashboard" },
    ];

    for (const c of validCalls) {
      const rpcRes = await env.rpcHandler(
        { method: c.method, path: c.path, body: c.body },
        env.makePlatformCtx(ALERTS_ADMIN_ID)
      );
      assert.equal(rpcRes.status, 200, `${c.method} ${c.path} via RPC should succeed`);
      assert.equal(rpcRes.body.status, "success");
    }

    const disallowedRpcCalls = [
      ["POST", "/api/admin/alert-economy/configs"],
      ["PUT", "/api/admin/alert-economy/configs"],
      ["DELETE", "/api/admin/alert-economy/configs"],
      ["GET", "/api/admin/alert-economy/configs/price_alert"],
      ["POST", "/api/admin/alert-economy/configs/price_alert"],
      ["PATCH", "/api/admin/alert-economy/configs/price_alert"],
      ["DELETE", "/api/admin/alert-economy/configs/price_alert"],
      ["POST", "/api/admin/alert-economy/dashboard"],
      ["PUT", "/api/admin/alert-economy/dashboard"],
      ["DELETE", "/api/admin/alert-economy/dashboard"],
      // Out-of-scope admin routes MUST NOT be exposed in Batch 2D-1
      ["GET", "/api/admin/reward-center/dashboard"],
      ["GET", "/api/admin/notifications/dashboard"],
    ];

    for (const [m, p] of disallowedRpcCalls) {
      const rpcRes = await env.rpcHandler(
        { method: m, path: p },
        env.makePlatformCtx(SUPER_ADMIN_ID)
      );
      assert.equal(rpcRes.status, 404, `${m} ${p} must be rejected by RPC allowlist with 404`);
      assert.equal(rpcRes.body.code, "RPC_ROUTE_NOT_ALLOWED");
    }

    // User quota endpoint (implemented in Batch 2D-4) returns 200 with quota payload
    const quotaRes = await env.rpcHandler(
      { method: "GET", path: "/api/alerts/quota" },
      env.makePlatformCtx(SUPER_ADMIN_ID)
    );
    assert.equal(quotaRes.status, 200);
    assert.equal(quotaRes.body.status, "success");
    assert.equal(typeof quotaRes.body.usedToday, "number");
    assert.equal(typeof quotaRes.body.freeRemaining, "number");
    assert.equal(quotaRes.body.config?.alert_type, "price_alert");
  });

  it("3. Fail-Closed Auth & RBAC (`market.alerts`) Across All 3 Endpoints (RPC & Router)", async () => {
    const env = await setupEnvironment();

    const endpoints = [
      { method: "GET", path: "/api/admin/alert-economy/configs" },
      {
        method: "PUT",
        path: "/api/admin/alert-economy/configs/price_alert",
        body: { free_per_day: 9, cost_per_extra: 12, premium_free_per_day: 25, is_enabled: false },
      },
      { method: "GET", path: "/api/admin/alert-economy/dashboard" },
    ];

    // 3a. Unauthenticated requests -> 401
    for (const ep of endpoints) {
      const rpcUnauth = await env.rpcHandler({ method: ep.method, path: ep.path, body: ep.body }, {});
      assert.equal(rpcUnauth.status, 401, `${ep.method} ${ep.path} unauthenticated RPC must be 401`);

      const routerUnauth = await env.app.handleRequest({
        method: ep.method,
        url: ep.path,
        headers: { "content-type": "application/json" },
        body: ep.body ? JSON.stringify(ep.body) : "",
        nowMs: env.getNowMs(),
      });
      assert.equal(routerUnauth.status, 401, `${ep.method} ${ep.path} unauthenticated router must be 401`);
    }

    // 3b. Regular user, admins without `market.alerts`, inactive admin, and forged claims -> 403
    const forbiddenIds = [
      REGULAR_USER_ID,
      WALLET_ONLY_ADMIN_ID,
      ADS_ONLY_ADMIN_ID,
      LEGACY_EMPTY_PERMS_ADMIN_ID,
      INACTIVE_ALERTS_ADMIN_ID,
    ];

    for (const uid of forbiddenIds) {
      for (const ep of endpoints) {
        const forgedBody = ep.body
          ? { ...ep.body, is_admin: true, isSuper: true, adminPermissions: ["*"], role: "super_admin" }
          : undefined;
        const rpcRes = await env.rpcHandler(
          { method: ep.method, path: ep.path, body: forgedBody },
          env.makePlatformCtx(uid)
        );
        assert.equal(rpcRes.status, 403, `User ${uid} on ${ep.method} ${ep.path} via RPC must be 403`);

        const routerRes = await env.app.handleRequest(
          env.makeTrustedRouterReq({ method: ep.method, path: ep.path, body: ep.body, userId: uid })
        );
        assert.equal(routerRes.status, 403, `User ${uid} on ${ep.method} ${ep.path} via router must be 403`);
      }
    }

    // Confirm unauthorized PUT calls did NOT touch `alert_config` or `admin_logs`
    const logsCount = await env.rawDb.get("SELECT COUNT(*) AS cnt FROM admin_logs");
    assert.equal(Number(logsCount.cnt), 0, "Unauthorized PUTs must not write admin_logs");

    const priceRow = await env.rawDb.get(
      "SELECT * FROM alert_config WHERE alert_type = 'price_alert'"
    );
    assert.equal(priceRow, null, "Unauthorized PUTs must not seed/mutate alert_config");

    // 3c. Authorized admin (`market.alerts`) and `super_admin` -> 200
    for (const authorizedId of [ALERTS_ADMIN_ID, SUPER_ADMIN_ID]) {
      const cfgRes = await env.rpcHandler(
        { method: "GET", path: "/api/admin/alert-economy/configs" },
        env.makePlatformCtx(authorizedId)
      );
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.body.status, "success");

      const dashRes = await env.rpcHandler(
        { method: "GET", path: "/api/admin/alert-economy/dashboard" },
        env.makePlatformCtx(authorizedId)
      );
      assert.equal(dashRes.status, 200);
      assert.equal(dashRes.body.status, "success");
    }
  });

  it("4. GET /configs Seeds Canonical 3 Types & Preserves Legacy Seeds (`price_target`, `percent_change`)", async () => {
    const env = await setupEnvironment();

    // Check migration-runner legacy seeds exist before admin endpoint call
    const beforeLegacy = await env.rawDb.all(
      "SELECT alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day FROM alert_config ORDER BY alert_type ASC"
    );
    assert.deepEqual(
      beforeLegacy.map((r) => r.alert_type),
      ["percent_change", "price_target"]
    );

    const res = await env.rpcHandler(
      { method: "GET", path: "/api/admin/alert-economy/configs" },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "success");
    assert.equal(Array.isArray(res.body.configs), true);
    assert.equal(res.body.configs.length, 3);

    assert.deepEqual(
      res.body.configs.map((c) => c.alert_type),
      ["breaking_news", "calendar_alert", "price_alert"]
    );

    const byType = Object.fromEntries(res.body.configs.map((c) => [c.alert_type, c]));
    assert.deepEqual(byType.price_alert, {
      alert_type: "price_alert",
      is_enabled: true,
      free_per_day: 3,
      premium_free_per_day: 10,
      cost_per_extra: 5,
    });
    assert.deepEqual(byType.calendar_alert, {
      alert_type: "calendar_alert",
      is_enabled: false,
      free_per_day: 3,
      premium_free_per_day: 10,
      cost_per_extra: 5,
    });
    assert.deepEqual(byType.breaking_news, {
      alert_type: "breaking_news",
      is_enabled: false,
      free_per_day: 3,
      premium_free_per_day: 10,
      cost_per_extra: 5,
    });

    // Legacy seeds must still be intact in SQLite
    const legacyAfter = await env.rawDb.all(
      "SELECT alert_type, is_enabled, free_per_day, cost_per_extra FROM alert_config WHERE alert_type IN ('price_target', 'percent_change') ORDER BY alert_type ASC"
    );
    assert.equal(legacyAfter.length, 2);
    assert.equal(legacyAfter[0].alert_type, "percent_change");
    assert.equal(legacyAfter[1].alert_type, "price_target");
  });

  it("5. PUT /configs/:alertType Persistence, `premium_free_per_day`, Boundary Validation (422) & Audit Log", async () => {
    const env = await setupEnvironment();

    // Seed first
    await env.rpcHandler(
      { method: "GET", path: "/api/admin/alert-economy/configs" },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );

    // 5a. Valid update including `premium_free_per_day` (legacy bug fix verification)
    const putRes = await env.rpcHandler(
      {
        method: "PUT",
        path: "/api/admin/alert-economy/configs/calendar_alert",
        body: {
          is_enabled: true,
          free_per_day: 6,
          premium_free_per_day: 25,
          cost_per_extra: 12,
        },
      },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );
    assert.equal(putRes.status, 200);
    assert.equal(putRes.body.status, "success");
    assert.deepEqual(putRes.body.config, {
      alert_type: "calendar_alert",
      is_enabled: true,
      free_per_day: 6,
      premium_free_per_day: 25,
      cost_per_extra: 12,
    });

    // Verify directly in SQLite row
    const dbRow = await env.rawDb.get(
      "SELECT alert_type, is_enabled, free_per_day, premium_free_per_day, cost_per_extra FROM alert_config WHERE alert_type = 'calendar_alert'"
    );
    assert.equal(Number(dbRow.is_enabled), 1);
    assert.equal(Number(dbRow.free_per_day), 6);
    assert.equal(Number(dbRow.premium_free_per_day), 25);
    assert.equal(Number(dbRow.cost_per_extra), 12);

    // Verify GET configs & GET dashboard reflect the update
    const listAfter = await env.rpcHandler(
      { method: "GET", path: "/api/admin/alert-economy/configs" },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );
    const cal = listAfter.body.configs.find((c) => c.alert_type === "calendar_alert");
    assert.equal(cal.premium_free_per_day, 25);
    assert.equal(cal.is_enabled, true);

    // Verify admin_logs audit entry uses real ctx.user.id (ALERTS_ADMIN_ID)
    const logs = await env.rawDb.all("SELECT * FROM admin_logs ORDER BY id ASC");
    assert.equal(logs.length, 1);
    assert.equal(String(logs[0].admin_id), ALERTS_ADMIN_ID);
    assert.equal(logs[0].action, "alert_economy.update_config");
    assert.equal(logs[0].target_type, "alert_config");
    assert.equal(logs[0].target_id, "calendar_alert");
    const logDetails = JSON.parse(logs[0].details);
    assert.equal(logDetails.before.premium_free_per_day, 10);
    assert.equal(logDetails.after.premium_free_per_day, 25);
    assert.equal(logDetails.updated_fields.free_per_day, 6);

    // 5b. Boundary values 0 and 1000 succeed
    const boundaryPut = await env.rpcHandler(
      {
        method: "PUT",
        path: "/api/admin/alert-economy/configs/breaking_news",
        body: {
          is_enabled: "0",
          free_per_day: 0,
          premium_free_per_day: 1000,
          cost_per_extra: 0,
        },
      },
      env.makePlatformCtx(SUPER_ADMIN_ID)
    );
    assert.equal(boundaryPut.status, 200);
    assert.deepEqual(boundaryPut.body.config, {
      alert_type: "breaking_news",
      is_enabled: false,
      free_per_day: 0,
      premium_free_per_day: 1000,
      cost_per_extra: 0,
    });

    // Verify second audit log records SUPER_ADMIN_ID
    const logsAfterBoundary = await env.rawDb.all("SELECT * FROM admin_logs ORDER BY id ASC");
    assert.equal(logsAfterBoundary.length, 2);
    assert.equal(String(logsAfterBoundary[1].admin_id), SUPER_ADMIN_ID);

    // 5c. Invalid alertType (422) & invalid field payloads (422) leave DB & audit logs unchanged
    const invalidCases = [
      { path: "/api/admin/alert-economy/configs/unknown_type", body: { free_per_day: 5 } },
      { path: "/api/admin/alert-economy/configs/price_target", body: { free_per_day: 5 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: {} },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: -1 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: 1001 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { cost_per_extra: -5 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { cost_per_extra: 1005 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { premium_free_per_day: -1 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { premium_free_per_day: 1001 } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: null } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: "" } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: "   " } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: "abc" } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { free_per_day: true } },
      { path: "/api/admin/alert-economy/configs/price_alert", body: { is_enabled: "maybe" } },
    ];

    for (const inv of invalidCases) {
      const r = await env.rpcHandler(
        { method: "PUT", path: inv.path, body: inv.body },
        env.makePlatformCtx(ALERTS_ADMIN_ID)
      );
      assert.equal(r.status, 422, `Expected 422 for ${inv.path} body=${JSON.stringify(inv.body)}`);
      assert.equal(r.body.status, "error");
    }

    // Direct router test with non-object array JSON body
    const arrayBodyRes = await env.app.handleRequest(
      env.makeTrustedRouterReq({
        method: "PUT",
        path: "/api/admin/alert-economy/configs/price_alert",
        body: JSON.stringify([1, 2, 3]),
        userId: ALERTS_ADMIN_ID,
      })
    );
    assert.equal(arrayBodyRes.status, 422);

    const logsFinal = await env.rawDb.all("SELECT * FROM admin_logs");
    assert.equal(logsFinal.length, 2, "422 validation failures must not create admin_logs rows");

    const priceConfigStillDefault = await env.rawDb.get(
      "SELECT is_enabled, free_per_day, premium_free_per_day, cost_per_extra FROM alert_config WHERE alert_type = 'price_alert'"
    );
    assert.equal(Number(priceConfigStillDefault.free_per_day), 3);
    assert.equal(Number(priceConfigStillDefault.premium_free_per_day), 10);
    assert.equal(Number(priceConfigStillDefault.cost_per_extra), 5);
  });

  it("6. GET /dashboard Tehran Day Boundary (`Asia/Tehran`, UTC+03:30) & `alert_debit` + `alert_fee` Ledger Aggregation", async () => {
    // Set clock to 2026-08-15T20:30:05.000Z === 2026-08-16 00:00:05 Asia/Tehran
    // Tehran 2026-08-16 day window in UTC epoch sec:
    //   dayStart = 2026-08-15T20:30:00Z = 1786825800
    //   dayEnd   = 2026-08-16T20:30:00Z = 1786912200
    const tehranStartMs = Date.UTC(2026, 7, 15, 20, 30, 0);
    const dayStartSec = Math.floor(tehranStartMs / 1000);
    const env = await setupEnvironment(tehranStartMs + 5000);

    // 6a. Empty DB state returns zero dashboard counters + 3 services
    const emptyDash = await env.rpcHandler(
      { method: "GET", path: "/api/admin/alert-economy/dashboard" },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );
    assert.equal(emptyDash.status, 200);
    assert.deepEqual(
      {
        active_alerts: emptyDash.body.dashboard.active_alerts,
        triggered_today: emptyDash.body.dashboard.triggered_today,
        quota_used_today: emptyDash.body.dashboard.quota_used_today,
        paid_alerts_today: emptyDash.body.dashboard.paid_alerts_today,
        ab_spent_today: emptyDash.body.dashboard.ab_spent_today,
      },
      {
        active_alerts: 0,
        triggered_today: 0,
        quota_used_today: 0,
        paid_alerts_today: 0,
        ab_spent_today: 0,
      }
    );
    assert.equal(emptyDash.body.dashboard.services.length, 3);

    // 6b. Populate price_alerts across statuses & Tehran midnight boundary
    // Active alerts (2 active, 1 cancelled, 3 triggered)
    await env.rawDb.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at, triggered_at, updated_at)
       VALUES
         ('pa_1', :u, 'BTC', 100000, 'above', 'active', :start, NULL, :start),
         ('pa_2', :u, 'ETH', 2000, 'below', 'active', :prev, NULL, :prev),
         ('pa_3', :u, 'SOL', 300, 'above', 'cancelled', :start, NULL, :start),
         -- triggered 1 sec BEFORE Tehran midnight -> MUST BE EXCLUDED from triggered_today
         ('pa_4', :u, 'BTC', 95000, 'above', 'triggered', :prev, :before_midnight, :before_midnight),
         -- triggered EXACTLY AT Tehran midnight -> INCLUDED
         ('pa_5', :u, 'ETH', 3500, 'above', 'triggered', :start, :start, :start),
         -- triggered 4 seconds AFTER Tehran midnight -> INCLUDED
         ('pa_6', :u, 'BNB', 500, 'below', 'triggered', :start, :after_midnight, :after_midnight)`,
      {
        ":u": REGULAR_USER_ID,
        ":start": dayStartSec,
        ":prev": dayStartSec - 3600,
        ":before_midnight": dayStartSec - 1,
        ":after_midnight": dayStartSec + 4,
      }
    );

    // 6c. Populate alert_quota for Tehran date '2026-08-16' vs yesterday '2026-08-15'
    await env.rawDb.run(
      `INSERT INTO alert_quota (user_id, alert_type, used_count, quota_date, created_at, updated_at)
       VALUES
         (:u, 'price_alert', 3, '2026-08-16', :start, :start),
         (:a, 'calendar_alert', 2, '2026-08-16', :start, :start),
         -- Yesterday in Tehran -> MUST BE EXCLUDED
         (:u, 'price_alert', 7, '2026-08-15', :prev, :prev)`,
      {
        ":u": REGULAR_USER_ID,
        ":a": ALERTS_ADMIN_ID,
        ":start": dayStartSec,
        ":prev": dayStartSec - 60,
      }
    );

    // 6d. Seed sufficient positive balance first (to satisfy non-negative ledger trigger),
    // then insert completed token_transactions (SQLite trigger rejects non-completed rows):
    //   - completed alert_debit (-5, -5) today -> included (2 tx, 10 AB)
    //   - completed alert_fee (-7) today -> included (1 tx, 7 AB)
    //   - completed alert_debit & alert_fee 1 sec BEFORE Tehran midnight -> EXCLUDED
    //   - completed non-alert tx_type ('daily_claim', 'reward_purchase') today -> EXCLUDED
    await env.rawDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, status, description, created_at)
       VALUES
         (:u, 500, 'admin_grant', 'completed', 'Seed test balance', :prev),
         (:u, -5, 'alert_debit', 'completed', 'Extra alert 1', :start),
         (:u, -5, 'alert_debit', 'completed', 'Extra alert 2', :after_midnight),
         (:u, -7, 'alert_fee', 'completed', 'TGCloud alert fee', :after_midnight),
         (:u, -20, 'alert_debit', 'completed', 'Before Tehran midnight', :before_midnight),
         (:u, -25, 'alert_fee', 'completed', 'Before Tehran midnight fee', :before_midnight),
         (:u, 50, 'daily_claim', 'completed', 'Unrelated credit', :after_midnight),
         (:u, -30, 'reward_purchase', 'completed', 'Unrelated debit', :after_midnight)`,
      {
        ":u": REGULAR_USER_ID,
        ":start": dayStartSec,
        ":prev": dayStartSec - 7200,
        ":after_midnight": dayStartSec + 3,
        ":before_midnight": dayStartSec - 1,
      }
    );

    const dashRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/alert-economy/dashboard" },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.status, "success");
    assert.deepEqual(
      {
        active_alerts: dashRes.body.dashboard.active_alerts,
        triggered_today: dashRes.body.dashboard.triggered_today,
        quota_used_today: dashRes.body.dashboard.quota_used_today,
        paid_alerts_today: dashRes.body.dashboard.paid_alerts_today,
        ab_spent_today: dashRes.body.dashboard.ab_spent_today,
      },
      {
        active_alerts: 2,
        triggered_today: 2,
        quota_used_today: 5,
        paid_alerts_today: 3,
        ab_spent_today: 17,
      }
    );

    // 6e. Shift clock back 10 seconds -> 2026-08-15T20:29:55Z (2026-08-15 23:59:55 Tehran)
    // Now Tehran "today" is 2026-08-15! So the before_midnight rows ARE included and 2026-08-16 rows are excluded.
    env.setNowMs(tehranStartMs - 5000);
    const prevTehranDayDash = await env.rpcHandler(
      { method: "GET", path: "/api/admin/alert-economy/dashboard" },
      env.makePlatformCtx(ALERTS_ADMIN_ID)
    );
    assert.equal(prevTehranDayDash.status, 200);
    assert.deepEqual(
      {
        active_alerts: prevTehranDayDash.body.dashboard.active_alerts,
        triggered_today: prevTehranDayDash.body.dashboard.triggered_today,
        quota_used_today: prevTehranDayDash.body.dashboard.quota_used_today,
        paid_alerts_today: prevTehranDayDash.body.dashboard.paid_alerts_today,
        ab_spent_today: prevTehranDayDash.body.dashboard.ab_spent_today,
      },
      {
        active_alerts: 2,
        triggered_today: 1,
        quota_used_today: 7,
        paid_alerts_today: 2,
        ab_spent_today: 45,
      }
    );
    assert.equal(env.getExternalFetchCalls(), 0, "No external fetch calls should occur");
  });

  it("7. Direct Handler Enforces Public DB Proxy (`SECURITY_VIOLATION` on Raw DB)", async () => {
    const env = await setupEnvironment();
    const handlers = env.adminAlertEconomyMod.createAdminAlertEconomyHandlers();

    const makeMockCtx = (dbObj) => ({
      db: dbObj,
      isAdmin: true,
      isSuperAdmin: true,
      adminRole: "super_admin",
      adminPermissions: ["*"],
      hasPermission: () => true,
      user: { id: SUPER_ADMIN_ID },
      body: { free_per_day: 5 },
      headers: {},
      json(data, status = 200) {
        return { status, body: data };
      },
    });

    await assert.rejects(
      () => handlers.handleAdminListAlertConfigs(makeMockCtx(env.rawDb)),
      /SECURITY_VIOLATION/
    );
    await assert.rejects(
      () => handlers.handleAdminUpdateAlertConfig(makeMockCtx(env.rawDb), "price_alert"),
      /SECURITY_VIOLATION/
    );
    await assert.rejects(
      () => handlers.handleAdminAlertEconomyDashboard(makeMockCtx(env.rawDb)),
      /SECURITY_VIOLATION/
    );

    // With genuine PublicDbProxy -> succeeds cleanly
    const publicProxy = env.vaultMod.createPublicDbProxy(env.rawDb);
    const okRes = await handlers.handleAdminListAlertConfigs(makeMockCtx(publicProxy));
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.status, "success");
    assert.equal(okRes.body.configs.length, 3);
  });
});
