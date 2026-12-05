// ============================================================================
// Batch 2D-2 / Phase 2 — Telegram-First Reward Center Admin Test Suite
// (`tests/batch2d-phase2-reward-center-admin-test.cjs`)
// ============================================================================
// Exercises real SQLite (`node:sqlite` + `migrateUp`) + Router (`tgcloud/lib/router.js`)
// + RPC Gateway (`tgcloud/endpoints/rpc.js`) + `tgcloud/lib/admin-reward-center.js`
// across all 14 Reward Center Admin route patterns (33 method+path combinations,
// 26 handler functions, RBAC: `manage_rewards` <-> `wallet.reward` / `referral.reward`).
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

const BOT_TOKEN = "999999:TEST_BATCH2D_PHASE2_REWARD_CENTER_BOT_TOKEN";
const S2S_SECRET = "test_batch2d_phase2_s2s_hmac_secret_32bytes";

const SUPER_ADMIN_ID = "950001";
const MANAGE_REWARDS_ADMIN_ID = "950002";
const WALLET_REWARD_ADMIN_ID = "950003";
const REFERRAL_REWARD_ADMIN_ID = "950004";
const ALERTS_ONLY_ADMIN_ID = "950005";
const ADS_ONLY_ADMIN_ID = "950006";
const WALLET_VIEW_ONLY_ADMIN_ID = "950007";
const LEGACY_EMPTY_PERMS_ADMIN_ID = "950008";
const INACTIVE_REWARDS_ADMIN_ID = "950009";
const REGULAR_USER_ID = "350001";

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
  params.set("query_id", "AAH_batch2d_phase2_test");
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

// 2026-08-15T20:30:05Z === 2026-08-16 00:00:05 Asia/Tehran (+03:30), Sunday
const DEFAULT_NOW_MS = Date.UTC(2026, 7, 15, 20, 30, 5);

async function setupEnvironment(initialNowMs = DEFAULT_NOW_MS) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const rewardCenterMod = await import("../tgcloud/lib/admin-reward-center.js");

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
    throw new Error(`External fetch MUST NOT be called in Batch 2D-2 tests (got ${String(url)})`);
  };

  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: JSON.stringify(["*"]), active: 1 },
    { id: MANAGE_REWARDS_ADMIN_ID, role: "admin", perms: JSON.stringify(["manage_rewards"]), active: 1 },
    { id: WALLET_REWARD_ADMIN_ID, role: "admin", perms: JSON.stringify(["wallet.reward"]), active: 1 },
    { id: REFERRAL_REWARD_ADMIN_ID, role: "admin", perms: JSON.stringify(["referral.reward"]), active: 1 },
    { id: ALERTS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["market.alerts"]), active: 1 },
    { id: ADS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["ads.manage"]), active: 1 },
    { id: WALLET_VIEW_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["wallet.view"]), active: 1 },
    { id: LEGACY_EMPTY_PERMS_ADMIN_ID, role: "admin", perms: "[]", active: 1 },
    { id: INACTIVE_REWARDS_ADMIN_ID, role: "admin", perms: JSON.stringify(["manage_rewards"]), active: 0 },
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
    telegramAppId: "app_test_2d2",
    nowMs: () => currentNowMs,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl,
    telegramAppId: "app_test_2d2",
    nowMs: () => currentNowMs,
  });

  function makeInitDataHeader(userId, username = `user_${userId}`) {
    return buildTelegramInitData(
      BOT_TOKEN,
      { id: Number(userId), username, first_name: "Test", last_name: "User" },
      Math.floor(currentNowMs / 1000)
    );
  }

  function makePlatformInitData(userId, username = `user_${userId}`) {
    return {
      user: { id: Number(userId), username, first_name: "Test", last_name: "User" },
      auth_date: Math.floor(currentNowMs / 1000),
    };
  }

  async function callDirect(method, reqPath, { userId = null, body = undefined, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (userId) {
      reqHeaders["x-telegram-init-data"] = makeInitDataHeader(userId);
    }
    const res = await app.handleRequest({
      method,
      url: reqPath,
      headers: reqHeaders,
      body,
      nowMs: currentNowMs,
    });
    const parsedBody =
      typeof res.json === "function"
        ? await res.json().catch(async () => (typeof res.text === "function" ? await res.text() : null))
        : parseBody(res.body);
    return {
      status: res.status,
      body: parsedBody,
      headers: res.headers,
    };
  }

  async function callRpc(method, reqPath, { userId = null, body = undefined, query = undefined, headers = {} } = {}) {
    const ctx = {
      nowMs: currentNowMs,
      initData: userId ? makePlatformInitData(userId) : null,
    };
    const env = await rpcHandler(
      { method, path: reqPath, query, headers, body },
      ctx
    );
    return {
      status: env.status,
      body: env.body,
      headers: env.headers,
      ok: env.ok,
    };
  }

  return {
    rawDb,
    app,
    rpcHandler,
    rpcMod,
    rewardCenterMod,
    callDirect,
    callRpc,
    getNowMs: () => currentNowMs,
    setNowMs: (ms) => {
      currentNowMs = ms;
    },
    getExternalFetchCalls: () => externalFetchCalls,
  };
}

describe("Batch 2D-2 — Reward Center Admin (Telegram Serverless)", () => {
  // ---------------------------------------------------------------------------
  // 1. Static V8 Isolate Purity, SQLite Safety & Handler Coverage Audit
  // ---------------------------------------------------------------------------
  it("1. Static audit: pure V8 isolate compliance, SQLite safety, and DB proxy enforcement", async () => {
    const modPath = path.resolve(__dirname, "../tgcloud/lib/admin-reward-center.js");
    const src = fs.readFileSync(modPath, "utf8");
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    // Zero Node.js built-ins / forbidden globals
    assert.doesNotMatch(codeOnly, /\brequire\s*\(/, "Must not call require()");
    assert.doesNotMatch(codeOnly, /\bprocess\.env\b/, "Must not access process.env");
    assert.doesNotMatch(codeOnly, /\bBuffer\b/, "Must not reference Buffer");
    assert.doesNotMatch(codeOnly, /from\s+["']node:/, "Must not import node:* built-ins");
    assert.doesNotMatch(codeOnly, /\bnew\s+URL\s*\(/, "Must not depend on global URL");
    assert.doesNotMatch(codeOnly, /\bnew\s+URLSearchParams\s*\(/, "Must not depend on global URLSearchParams");

    // Zero Postgres-only SQL or explicit SQL transactions
    assert.doesNotMatch(codeOnly, /\bRETURNING\b/i, "Must not use SQL RETURNING");
    assert.doesNotMatch(codeOnly, /(?<!\.)\bNOW\s*\(\s*\)/i, "Must not use Postgres NOW()");
    assert.doesNotMatch(codeOnly, /\bINTERVAL\s+'/i, "Must not use Postgres INTERVAL");
    assert.doesNotMatch(codeOnly, /`\s*(?:BEGIN|COMMIT|ROLLBACK)\b/i, "Must not issue raw SQL transaction statements");

    // Every single exported handler must enforce assertPublicDbProxyEnforced
    const handlerMatches = codeOnly.match(/assertPublicDbProxyEnforced\s*\(/g) || [];
    assert.equal(
      handlerMatches.length,
      26,
      `Expected assertPublicDbProxyEnforced in all 26 handlers (found ${handlerMatches.length})`
    );

    const env = await setupEnvironment();
    const handlers = env.app.adminRewardCenterHandlers;
    assert.ok(handlers, "router must expose adminRewardCenterHandlers");
    assert.equal(Object.keys(handlers).length, 26, "must export all 26 reward center admin handlers");
  });

  // ---------------------------------------------------------------------------
  // 2. RPC Allowlist & Method Discipline
  // ---------------------------------------------------------------------------
  it("2. RPC allowlist permits all 14 route patterns & 33 method+path combinations and rejects disallowed routes/methods", async () => {
    const env = await setupEnvironment();
    const { isAllowedRpcRoute } = env.rpcMod;

    const allowedMatrix = [
      ["GET", "/api/admin/reward-center/overview"],
      ["GET", "/api/admin/reward-center/analytics"],
      ["GET", "/api/admin/reward-center/wheel/config"],
      ["PUT", "/api/admin/reward-center/wheel/config"],
      ["POST", "/api/admin/reward-center/wheel/config"],
      ["GET", "/api/admin/reward-center/wheel/rewards"],
      ["POST", "/api/admin/reward-center/wheel/rewards"],
      ["PUT", "/api/admin/reward-center/wheel/rewards/12"],
      ["PATCH", "/api/admin/reward-center/wheel/rewards/12"],
      ["DELETE", "/api/admin/reward-center/wheel/rewards/12"],
      ["GET", "/api/admin/reward-center/library"],
      ["POST", "/api/admin/reward-center/library"],
      ["PUT", "/api/admin/reward-center/library/7"],
      ["PATCH", "/api/admin/reward-center/library/7"],
      ["DELETE", "/api/admin/reward-center/library/7"],
      ["GET", "/api/admin/reward-center/referral-tiers"],
      ["POST", "/api/admin/reward-center/referral-tiers"],
      ["PUT", "/api/admin/reward-center/referral-tiers/3"],
      ["PATCH", "/api/admin/reward-center/referral-tiers/3"],
      ["DELETE", "/api/admin/reward-center/referral-tiers/3"],
      ["GET", "/api/admin/reward-center/mission-rewards"],
      ["POST", "/api/admin/reward-center/mission-rewards"],
      ["PUT", "/api/admin/reward-center/mission-rewards/9"],
      ["PATCH", "/api/admin/reward-center/mission-rewards/9"],
      ["DELETE", "/api/admin/reward-center/mission-rewards/9"],
      ["GET", "/api/admin/reward-center/campaigns"],
      ["POST", "/api/admin/reward-center/campaigns"],
      ["PUT", "/api/admin/reward-center/campaigns/camp_summer_2026"],
      ["PATCH", "/api/admin/reward-center/campaigns/camp_summer_2026"],
      ["DELETE", "/api/admin/reward-center/campaigns/camp_summer_2026"],
      ["GET", "/api/admin/reward-center/emergency"],
      ["PUT", "/api/admin/reward-center/emergency"],
      ["POST", "/api/admin/reward-center/emergency"],
    ];

    assert.equal(allowedMatrix.length, 33);
    for (const [m, p] of allowedMatrix) {
      assert.equal(isAllowedRpcRoute(p, m), true, `Expected ${m} ${p} to be allowlisted`);
    }

    const disallowedMatrix = [
      ["DELETE", "/api/admin/reward-center/overview"],
      ["POST", "/api/admin/reward-center/overview"],
      ["POST", "/api/admin/reward-center/analytics"],
      ["DELETE", "/api/admin/reward-center/wheel/config"],
      ["PATCH", "/api/admin/reward-center/wheel/config"],
      ["GET", "/api/admin/reward-center/wheel/rewards/12"],
      ["DELETE", "/api/admin/reward-center/wheel/rewards"],
      ["GET", "/api/admin/reward-center/library/7"],
      ["GET", "/api/admin/reward-center/referral-tiers/3"],
      ["GET", "/api/admin/reward-center/mission-rewards/9"],
      ["GET", "/api/admin/reward-center/campaigns/camp_1"],
      ["DELETE", "/api/admin/reward-center/emergency"],
      ["GET", "/api/admin/reward-center/dashboard"],
      ["GET", "/api/admin/reward-center/unknown"],
    ];

    for (const [m, p] of disallowedMatrix) {
      assert.equal(isAllowedRpcRoute(p, m), false, `Expected ${m} ${p} to be rejected`);
      const res = await env.callRpc(m, p, { userId: SUPER_ADMIN_ID });
      assert.equal(res.status, 404, `RPC ${m} ${p} should return 404`);
      assert.equal(res.body.code, "RPC_ROUTE_NOT_ALLOWED");
    }

    // Path traversal protection
    const traversalRes = await env.callRpc(
      "DELETE",
      "/api/admin/reward-center/campaigns/..%2Fsecret",
      { userId: SUPER_ADMIN_ID }
    );
    assert.equal(traversalRes.status, 400);
    assert.equal(traversalRes.body.code, "RPC_PATH_TRAVERSAL_FORBIDDEN");
  });

  // ---------------------------------------------------------------------------
  // 3. Fail-Closed Auth & Bidirectional RBAC (`manage_rewards`)
  // ---------------------------------------------------------------------------
  it("3. Fail-closed Auth & RBAC: 401 unauthenticated, 403 unauthorized + forged claims, 200 for super_admin / manage_rewards / wallet.reward / referral.reward", async () => {
    const env = await setupEnvironment();

    // Unauthenticated -> 401
    const unauthDirect = await env.callDirect("GET", "/api/admin/reward-center/overview");
    assert.equal(unauthDirect.status, 401);
    const unauthRpc = await env.callRpc("GET", "/api/admin/reward-center/overview");
    assert.equal(unauthRpc.status, 401);

    // Unauthorized callers (including forged body claims) -> 403 and zero mutations
    const forbiddenUsers = [
      REGULAR_USER_ID,
      ALERTS_ONLY_ADMIN_ID,
      ADS_ONLY_ADMIN_ID,
      WALLET_VIEW_ONLY_ADMIN_ID,
      LEGACY_EMPTY_PERMS_ADMIN_ID,
      INACTIVE_REWARDS_ADMIN_ID,
    ];

    for (const uid of forbiddenUsers) {
      const rGet = await env.callRpc("GET", "/api/admin/reward-center/overview", { userId: uid });
      assert.equal(rGet.status, 403, `Expected 403 on GET overview for user ${uid}`);

      const rMut = await env.callRpc("PUT", "/api/admin/reward-center/emergency", {
        userId: uid,
        body: {
          disable_wheel: true,
          is_admin: true,
          isAdmin: true,
          is_super: true,
          role: "super_admin",
          permissions: ["*", "manage_rewards"],
        },
      });
      assert.equal(rMut.status, 403, `Expected 403 on PUT emergency for user ${uid}`);
    }

    // Verify zero DB mutations and zero audit logs from forbidden attempts
    const logsCount = await env.rawDb.get("SELECT COUNT(*) AS cnt FROM admin_logs");
    assert.equal(Number(logsCount.cnt), 0, "Forbidden attempts must not write admin_logs");
    const emRow = await env.rawDb.get("SELECT disable_wheel FROM reward_emergency_controls WHERE id = 1");
    assert.equal(Number(emRow?.disable_wheel || 0), 0, "Forbidden attempts must not mutate DB");

    // Authorized callers via direct super_admin, manage_rewards, wallet.reward, referral.reward
    const allowedAdmins = [
      SUPER_ADMIN_ID,
      MANAGE_REWARDS_ADMIN_ID,
      WALLET_REWARD_ADMIN_ID,
      REFERRAL_REWARD_ADMIN_ID,
    ];

    for (const uid of allowedAdmins) {
      const rRpc = await env.callRpc("GET", "/api/admin/reward-center/overview", { userId: uid });
      assert.equal(rRpc.status, 200, `Expected 200 on RPC overview for authorized admin ${uid}`);
      assert.equal(rRpc.body.status, "success");

      const rDirect = await env.callDirect("GET", "/api/admin/reward-center/wheel/config", { userId: uid });
      assert.equal(rDirect.status, 200, `Expected 200 on direct wheel/config for authorized admin ${uid}`);
      assert.equal(rDirect.body.status, "success");
    }
  });

  // ---------------------------------------------------------------------------
  // 4. Wheel Config (GET / PUT / POST) + Validation + Audit Log
  // ---------------------------------------------------------------------------
  it("4. Wheel config GET, PUT partial, POST full update, validation 422, and admin_logs audit", async () => {
    const env = await setupEnvironment();

    const g0 = await env.callRpc("GET", "/api/admin/reward-center/wheel/config", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(g0.status, 200);
    assert.equal(g0.body.config.is_enabled, true);
    assert.equal(g0.body.config.maintenance_mode, false);
    assert.equal(g0.body.config.segment_count, 8);
    assert.equal(g0.body.config.version, "1.0.0");

    // PUT partial update
    const p1 = await env.callRpc("PUT", "/api/admin/reward-center/wheel/config", {
      userId: WALLET_REWARD_ADMIN_ID,
      headers: { "cf-connecting-ip": "198.51.100.42" },
      body: {
        segment_count: 12,
        maintenance_mode: true,
        cooldown_seconds: 300,
        version: "2.1.0",
        theme: "gold",
      },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.config.segment_count, 12);
    assert.equal(p1.body.config.maintenance_mode, true);
    assert.equal(p1.body.config.cooldown_seconds, 300);
    assert.equal(p1.body.config.version, "2.1.0");
    assert.equal(p1.body.config.theme, "gold");
    assert.equal(p1.body.config.is_enabled, true);

    // POST update (legacy admin.js compatibility)
    const p2 = await env.callRpc("POST", "/api/admin/reward-center/wheel/config", {
      userId: REFERRAL_REWARD_ADMIN_ID,
      body: {
        maintenance_mode: false,
        max_spins_per_user: 5,
        max_reward_per_day: 2500,
        referral_spin_enabled: true,
        mission_spin_enabled: true,
      },
    });
    assert.equal(p2.status, 200);
    assert.equal(p2.body.config.maintenance_mode, false);
    assert.equal(p2.body.config.max_spins_per_user, 5);
    assert.equal(p2.body.config.max_reward_per_day, 2500);
    assert.equal(p2.body.config.referral_spin_enabled, true);
    assert.equal(p2.body.config.mission_spin_enabled, true);

    // Validation failures -> 422
    const invalidPayloads = [
      {},
      { segment_count: 3 },
      { segment_count: 25 },
      { max_spins_per_user: 0 },
      { cooldown_seconds: -1 },
      { max_reward_per_day: -10 },
      { is_enabled: "maybe" },
      { version: "<script>alert(1)</script>" },
      { theme: "javascript:void(0)" },
    ];
    for (const bad of invalidPayloads) {
      const r = await env.callRpc("PUT", "/api/admin/reward-center/wheel/config", {
        userId: SUPER_ADMIN_ID,
        body: bad,
      });
      assert.equal(r.status, 422, `Expected 422 for payload ${JSON.stringify(bad)}`);
    }

    // Verify audit log recorded IP & verified admin_id
    const audit = await env.rawDb.get(
      "SELECT * FROM admin_logs WHERE action = 'update_wheel_config' ORDER BY id ASC LIMIT 1"
    );
    assert.ok(audit);
    assert.equal(audit.admin_id, WALLET_REWARD_ADMIN_ID);
    assert.equal(audit.ip, "198.51.100.42");
    assert.equal(audit.target_type, "wheel_config");
    const details = JSON.parse(audit.details);
    assert.equal(details.before.segment_count, 8);
    assert.equal(details.after.segment_count, 12);
  });

  // ---------------------------------------------------------------------------
  // 5. Wheel Rewards CRUD (GET filters, POST, PUT, PATCH, DELETE)
  // ---------------------------------------------------------------------------
  it("5. Wheel rewards CRUD, ordering, query filtering, invalid/missing IDs, validation, and audit logs", async () => {
    const env = await setupEnvironment();

    // Clear any seeded rows to verify exact ordering deterministically
    await env.rawDb.run("DELETE FROM wheel_rewards");

    // Create 3 rewards (including empty label + null campaign_id like admin.js)
    const c1 = await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        reward_type: "token",
        reward_amount: 50,
        reward_label: "50 AB",
        weight: 10,
        is_active: true,
        campaign_id: null,
      },
    });
    assert.equal(c1.status, 200);
    assert.equal(c1.body.reward.reward_amount, 50);
    assert.equal(c1.body.reward.is_active, true);

    const c2 = await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        reward_type: "spin",
        reward_amount: 2,
        reward_label: "",
        weight: 40,
        is_active: true,
        campaign_id: "camp_vip",
        metadata: { badge: "vip" },
      },
    });
    assert.equal(c2.status, 200);
    assert.equal(c2.body.reward.reward_label, null);
    assert.equal(c2.body.reward.campaign_id, "camp_vip");

    const c3 = await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        reward_type: "no_reward",
        reward_amount: 0,
        reward_label: "Try Again",
        weight: 25,
        is_active: false,
        campaign_id: "camp_vip",
      },
    });
    assert.equal(c3.status, 200);
    assert.equal(c3.body.reward.is_active, false);

    // List all -> ordered by weight DESC, id ASC
    const listAll = await env.callRpc("GET", "/api/admin/reward-center/wheel/rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(listAll.status, 200);
    assert.equal(listAll.body.total, 3);
    assert.deepEqual(
      listAll.body.rewards.map((r) => r.weight),
      [40, 25, 10]
    );

    // Filter by campaign_id & active=true
    const listFiltered = await env.callRpc(
      "GET",
      "/api/admin/reward-center/wheel/rewards?campaign_id=camp_vip&active=true",
      { userId: MANAGE_REWARDS_ADMIN_ID }
    );
    assert.equal(listFiltered.status, 200);
    assert.equal(listFiltered.body.total, 1);
    assert.equal(listFiltered.body.rewards[0].id, c2.body.reward.id);

    // PUT update
    const u1 = await env.callRpc("PUT", `/api/admin/reward-center/wheel/rewards/${c1.body.reward.id}`, {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { reward_amount: 100, reward_label: "100 AB", weight: 55 },
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.reward.reward_amount, 100);
    assert.equal(u1.body.reward.weight, 55);

    // PATCH toggle is_active
    const u2 = await env.callRpc("PATCH", `/api/admin/reward-center/wheel/rewards/${c1.body.reward.id}`, {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { is_active: false },
    });
    assert.equal(u2.status, 200);
    assert.equal(u2.body.reward.is_active, false);

    // Invalid ID -> 400; Not found -> 404
    const badId = await env.callRpc("PUT", "/api/admin/reward-center/wheel/rewards/notanumber", {
      userId: SUPER_ADMIN_ID,
      body: { weight: 5 },
    });
    assert.equal(badId.status, 400);
    assert.equal(badId.body.code, "INVALID_ID");

    const missingId = await env.callRpc("PUT", "/api/admin/reward-center/wheel/rewards/999999", {
      userId: SUPER_ADMIN_ID,
      body: { weight: 5 },
    });
    assert.equal(missingId.status, 404);

    // Validation 422 cases
    for (const bad of [
      { reward_type: "invalid_type", reward_amount: 10, weight: 5 },
      { reward_type: "token", reward_amount: -5, weight: 5 },
      { reward_type: "token", reward_amount: 10, weight: 0 },
      { reward_type: "token", reward_amount: 10, reward_label: "<img src=x onerror=alert(1)>" },
    ]) {
      const r = await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
        userId: SUPER_ADMIN_ID,
        body: bad,
      });
      assert.equal(r.status, 422);
    }

    // DELETE & repeat DELETE -> 404
    const d1 = await env.callRpc("DELETE", `/api/admin/reward-center/wheel/rewards/${c3.body.reward.id}`, {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(d1.status, 200);
    assert.equal(d1.body.status, "success");

    const d2 = await env.callRpc("DELETE", `/api/admin/reward-center/wheel/rewards/${c3.body.reward.id}`, {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(d2.status, 404);
  });

  // ---------------------------------------------------------------------------
  // 6. Reward Library CRUD + SSRF/XSS Protection + Software FK Cascade Delete
  // ---------------------------------------------------------------------------
  it("6. Reward library CRUD, safe image URL & SSRF/XSS rejection, and cascadeDeleteRewardLibraryItem on delete", async () => {
    const env = await setupEnvironment();

    // Valid external HTTPS image URL
    const c1 = await env.callRpc("POST", "/api/admin/reward-center/library", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        name: "Gold Token Pack",
        reward_type: "token",
        amount: 250,
        icon: "🪙",
        image_url: "https://cdn.amirbtc.com/assets/gold.png",
        description: "Premium pack",
        category: "vip",
        is_active: true,
        metadata: { tier: "gold" },
      },
    });
    assert.equal(c1.status, 200);
    const libId1 = c1.body.item.id;
    assert.equal(c1.body.item.image_url, "https://cdn.amirbtc.com/assets/gold.png");

    // Valid internal ad image path
    const c2 = await env.callRpc("POST", "/api/admin/reward-center/library", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        name: "Silver Badge",
        reward_type: "badge",
        amount: 0,
        image_url: "/api/advertisements/image/abc123456789",
        category: "general",
        is_active: false,
      },
    });
    assert.equal(c2.status, 200);
    assert.equal(c2.body.item.image_url, "/api/advertisements/image/abc123456789");

    // Reject SSRF & XSS URLs / fields -> 422
    const maliciousBodies = [
      { name: "Bad 1", reward_type: "token", amount: 10, image_url: "http://127.0.0.1/secret.png" },
      { name: "Bad 2", reward_type: "token", amount: 10, image_url: "https://localhost/internal.png" },
      { name: "Bad 3", reward_type: "token", amount: 10, image_url: "https://169.254.169.254/latest/meta-data" },
      { name: "Bad 4", reward_type: "token", amount: 10, image_url: "https://192.168.1.5/lan.png" },
      { name: "Bad 5", reward_type: "token", amount: 10, image_url: "https://10.0.0.1/private.png" },
      { name: "Bad 6", reward_type: "token", amount: 10, image_url: "javascript:alert(1)" },
      { name: "<script>alert(1)</script>", reward_type: "token", amount: 10 },
      { name: "Bad Desc", reward_type: "token", amount: 10, description: "<svg onload=alert(1)>" },
    ];
    for (const bad of maliciousBodies) {
      const r = await env.callRpc("POST", "/api/admin/reward-center/library", {
        userId: SUPER_ADMIN_ID,
        body: bad,
      });
      assert.equal(r.status, 422, `Expected 422 for malicious library body ${JSON.stringify(bad)}`);
    }

    // Filter by category and active=true
    const listVip = await env.callRpc("GET", "/api/admin/reward-center/library?category=vip&active=true", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(listVip.status, 200);
    assert.equal(listVip.body.library.length, 1);
    assert.equal(listVip.body.library[0].id, libId1);

    // PUT & PATCH updates
    const upd = await env.callRpc("PATCH", `/api/admin/reward-center/library/${libId1}`, {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { amount: 300, description: "Updated pack" },
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.item.amount, 300);

    // Link a referral tier & a mission reward to libId1, then delete libId1 -> verify SET NULL cascade
    const linkedTier = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: SUPER_ADMIN_ID,
      body: { invite_count: 15, reward_library_id: libId1, token_amount: 300, bonus_spins: 2 },
    });
    assert.equal(linkedTier.status, 200);
    assert.equal(linkedTier.body.tier.reward_library_id, libId1);

    const linkedMission = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: SUPER_ADMIN_ID,
      body: {
        mission_id: "mission_linked_cascade",
        mission_name: "Linked Mission",
        reward_library_id: libId1,
        token_amount: 300,
      },
    });
    assert.equal(linkedMission.status, 200);
    assert.equal(linkedMission.body.mission.reward_library_id, libId1);

    // Delete library item -> triggers cascadeDeleteRewardLibraryItem
    const delLib = await env.callRpc("DELETE", `/api/admin/reward-center/library/${libId1}`, {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(delLib.status, 200);
    assert.equal(delLib.body.status, "success");

    // Verify child rows remain intact with reward_library_id = NULL
    const tierAfter = await env.rawDb.get(
      "SELECT id, reward_library_id FROM referral_reward_tiers WHERE id = :id",
      { ":id": linkedTier.body.tier.id }
    );
    assert.ok(tierAfter, "Referral tier must still exist after library delete");
    assert.equal(tierAfter.reward_library_id, null, "Referral tier reward_library_id must be nulled");

    const missionAfter = await env.rawDb.get(
      "SELECT id, reward_library_id FROM mission_rewards WHERE id = :id",
      { ":id": linkedMission.body.mission.id }
    );
    assert.ok(missionAfter, "Mission reward must still exist after library delete");
    assert.equal(missionAfter.reward_library_id, null, "Mission reward reward_library_id must be nulled");

    // Verify audit log recorded cascade details
    const delAudit = await env.rawDb.get(
      "SELECT details FROM admin_logs WHERE action = 'delete_library_item' AND target_id = :tid ORDER BY id DESC LIMIT 1",
      { ":tid": String(libId1) }
    );
    assert.ok(delAudit);
    const delDetails = JSON.parse(delAudit.details);
    assert.ok(delDetails.cascade, "delete_library_item audit log should include cascade summary");
  });

  // ---------------------------------------------------------------------------
  // 7. Referral Reward Tiers CRUD + ON CONFLICT(invite_count) Upsert
  // ---------------------------------------------------------------------------
  it("7. Referral reward tiers CRUD, ON CONFLICT(invite_count) full upsert, 409 conflict, and FK validation", async () => {
    const env = await setupEnvironment();
    await env.rawDb.run("DELETE FROM referral_reward_tiers");

    // Create library item for FK link
    const libRes = await env.callRpc("POST", "/api/admin/reward-center/library", {
      userId: SUPER_ADMIN_ID,
      body: { name: "Tier Bonus", reward_type: "token", amount: 100 },
    });
    const libId = libRes.body.item.id;

    // Non-existent reward_library_id -> 422
    const badFk = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: SUPER_ADMIN_ID,
      body: { invite_count: 5, reward_library_id: 99999, token_amount: 50 },
    });
    assert.equal(badFk.status, 422);

    // Create tier for invite_count = 10 and 3
    const t10 = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: REFERRAL_REWARD_ADMIN_ID,
      body: { invite_count: 10, token_amount: 200, bonus_spins: 1, is_enabled: true },
    });
    assert.equal(t10.status, 200);
    const tier10Id = t10.body.tier.id;

    const t3 = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: REFERRAL_REWARD_ADMIN_ID,
      body: { invite_count: 3, token_amount: 50, bonus_spins: 0, is_enabled: true },
    });
    assert.equal(t3.status, 200);

    // Re-POST same invite_count=10 -> full upsert updates all fields without creating duplicate row
    const t10Upsert = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: REFERRAL_REWARD_ADMIN_ID,
      body: {
        invite_count: 10,
        reward_library_id: libId,
        token_amount: 350,
        bonus_spins: 4,
        campaign_id: "camp_ref",
        is_enabled: false,
        sort_order: 20,
        metadata: { promo: true },
      },
    });
    assert.equal(t10Upsert.status, 200);
    assert.equal(t10Upsert.body.tier.id, tier10Id);
    assert.equal(t10Upsert.body.tier.reward_library_id, libId);
    assert.equal(t10Upsert.body.tier.token_amount, 350);
    assert.equal(t10Upsert.body.tier.bonus_spins, 4);
    assert.equal(t10Upsert.body.tier.campaign_id, "camp_ref");
    assert.equal(t10Upsert.body.tier.is_enabled, false);
    assert.equal(t10Upsert.body.tier.sort_order, 20);
    assert.deepEqual(t10Upsert.body.tier.metadata, { promo: true });

    // List ordered by invite_count ASC
    const list = await env.callRpc("GET", "/api/admin/reward-center/referral-tiers", {
      userId: REFERRAL_REWARD_ADMIN_ID,
    });
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    assert.deepEqual(list.body.tiers.map((t) => t.invite_count), [3, 10]);

    // PUT duplicate invite_count conflict -> 409
    const conflict = await env.callRpc("PUT", `/api/admin/reward-center/referral-tiers/${t3.body.tier.id}`, {
      userId: SUPER_ADMIN_ID,
      body: { invite_count: 10 },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "DUPLICATE_INVITE_COUNT");

    // PATCH update valid fields
    const patched = await env.callRpc("PATCH", `/api/admin/reward-center/referral-tiers/${t3.body.tier.id}`, {
      userId: SUPER_ADMIN_ID,
      body: { token_amount: 75, bonus_spins: 1 },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.tier.token_amount, 75);

    // DELETE & repeat -> 404
    const del = await env.callRpc("DELETE", `/api/admin/reward-center/referral-tiers/${t3.body.tier.id}`, {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(del.status, 200);
    const delAgain = await env.callRpc("DELETE", `/api/admin/reward-center/referral-tiers/${t3.body.tier.id}`, {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(delAgain.status, 404);
  });

  // ---------------------------------------------------------------------------
  // 8. Mission Rewards CRUD + ON CONFLICT(mission_id) Upsert
  // ---------------------------------------------------------------------------
  it("8. Mission rewards CRUD, ON CONFLICT(mission_id) upsert, metadata.target_count validation, and 409 conflict", async () => {
    const env = await setupEnvironment();
    await env.rawDb.run("DELETE FROM mission_rewards");

    // Invalid metadata.target_count -> 422
    const badTarget = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "daily_trade",
        mission_name: "Daily Trade",
        token_amount: 20,
        metadata: { target_count: 0 },
      },
    });
    assert.equal(badTarget.status, 422);

    // Create 2 missions
    const m1 = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "daily_trade",
        mission_name: "Daily Trade",
        token_amount: 20,
        bonus_spins: 1,
        sort_order: 2,
        metadata: { target_count: 3 },
      },
    });
    assert.equal(m1.status, 200);
    const m1Id = m1.body.mission.id;

    const m2 = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "weekly_watch",
        mission_name: "Weekly Watchlist",
        token_amount: 50,
        sort_order: 1,
      },
    });
    assert.equal(m2.status, 200);

    // Re-POST same mission_id -> full upsert
    const m1Upsert = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "daily_trade",
        mission_name: "Daily Trade Pro",
        token_amount: 45,
        bonus_spins: 2,
        is_enabled: false,
        sort_order: 5,
        metadata: { target_count: 5 },
      },
    });
    assert.equal(m1Upsert.status, 200);
    assert.equal(m1Upsert.body.mission.id, m1Id);
    assert.equal(m1Upsert.body.mission.mission_name, "Daily Trade Pro");
    assert.equal(m1Upsert.body.mission.token_amount, 45);
    assert.equal(m1Upsert.body.mission.is_enabled, false);
    assert.equal(m1Upsert.body.mission.metadata.target_count, 5);

    // List ordered by sort_order ASC, id ASC
    const list = await env.callRpc("GET", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    assert.deepEqual(list.body.missions.map((m) => m.mission_id), ["weekly_watch", "daily_trade"]);

    // Duplicate mission_id on update -> 409
    const dup = await env.callRpc("PUT", `/api/admin/reward-center/mission-rewards/${m2.body.mission.id}`, {
      userId: SUPER_ADMIN_ID,
      body: { mission_id: "daily_trade" },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "DUPLICATE_MISSION_ID");

    // PATCH update & DELETE
    const upd = await env.callRpc("PATCH", `/api/admin/reward-center/mission-rewards/${m2.body.mission.id}`, {
      userId: SUPER_ADMIN_ID,
      body: { token_amount: 80, metadata: { target_count: 2 } },
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.mission.token_amount, 80);

    const del = await env.callRpc("DELETE", `/api/admin/reward-center/mission-rewards/${m2.body.mission.id}`, {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(del.status, 200);
  });

  // ---------------------------------------------------------------------------
  // 9. Campaigns CRUD (datetime-local Tehran, ISO dates, date range, ?active=true)
  // ---------------------------------------------------------------------------
  it("9. Campaigns CRUD, datetime-local Tehran parsing, date range 422, duplicate 409, and ?active=true filtering", async () => {
    const env = await setupEnvironment();
    await env.rawDb.run("DELETE FROM campaigns");

    // Create campaign with custom ID and HTML datetime-local (Asia/Tehran +03:30)
    const c1 = await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        id: "summer_2026",
        name: "Summer Festival",
        description: "Bonus rewards for August",
        start_date: "2026-08-16T12:00", // -> 2026-08-16T08:30:00.000Z
        end_date: "2026-08-30T23:59",   // -> 2026-08-30T20:29:00.000Z
        status: "active",
        priority: 10,
        applies_to_wheel: true,
        applies_to_referral: true,
        applies_to_mission: false,
      },
    });
    assert.equal(c1.status, 200);
    assert.equal(c1.body.campaign.id, "summer_2026");
    assert.equal(c1.body.campaign.start_date, "2026-08-16T08:30:00.000Z");
    assert.equal(c1.body.campaign.end_date, "2026-08-30T20:29:00.000Z");
    assert.equal(c1.body.campaign.applies_to_wheel, true);
    assert.equal(c1.body.campaign.applies_to_mission, false);

    // Duplicate ID -> 409
    const dup = await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { id: "summer_2026", name: "Duplicate" },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "DUPLICATE_CAMPAIGN_ID");

    // Auto-generated ID + expired active campaign
    const cExpired = await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        name: "Expired Promo",
        start_date: "2026-07-01T00:00:00Z",
        end_date: "2026-07-15T00:00:00Z",
        status: "active",
        priority: 5,
      },
    });
    assert.equal(cExpired.status, 200);
    assert.match(cExpired.body.campaign.id, /^camp_\d+_\d+$/);

    // Inactive campaign
    const cPaused = await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { id: "paused_camp", name: "Paused Campaign", status: "paused", priority: 1 },
    });
    assert.equal(cPaused.status, 200);

    // end_date < start_date -> 422 INVALID_DATE_RANGE
    const badRange = await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        name: "Backwards",
        start_date: "2026-08-20T00:00:00Z",
        end_date: "2026-08-19T00:00:00Z",
      },
    });
    assert.equal(badRange.status, 422);
    assert.equal(badRange.body.code, "INVALID_DATE_RANGE");

    // GET all vs GET ?active=true
    const listAll = await env.callRpc("GET", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(listAll.status, 200);
    assert.equal(listAll.body.total, 3);

    const listActive = await env.callRpc("GET", "/api/admin/reward-center/campaigns?active=true", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(listActive.status, 200);
    assert.equal(listActive.body.total, 1);
    assert.equal(listActive.body.campaigns[0].id, "summer_2026");

    // Update date range violation against existing start_date -> 422
    const badUpdRange = await env.callRpc("PATCH", "/api/admin/reward-center/campaigns/summer_2026", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { end_date: "2026-08-10T00:00:00Z" },
    });
    assert.equal(badUpdRange.status, 422);
    assert.equal(badUpdRange.body.code, "INVALID_DATE_RANGE");

    // Valid PUT update & DELETE (including URL-encoded ID)
    const upd = await env.callRpc(
      "PUT",
      `/api/admin/reward-center/campaigns/${encodeURIComponent("summer_2026")}`,
      {
        userId: MANAGE_REWARDS_ADMIN_ID,
        body: { name: "Summer Festival Final", priority: 99, applies_to_mission: true },
      }
    );
    assert.equal(upd.status, 200);
    assert.equal(upd.body.campaign.name, "Summer Festival Final");
    assert.equal(upd.body.campaign.priority, 99);
    assert.equal(upd.body.campaign.applies_to_mission, true);

    const del = await env.callRpc("DELETE", "/api/admin/reward-center/campaigns/paused_camp", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(del.status, 200);
  });

  // ---------------------------------------------------------------------------
  // 10. Emergency Controls (GET / PUT / POST) + Validation + Audit Log
  // ---------------------------------------------------------------------------
  it("10. Emergency controls GET default, PUT & POST kill-switches, validation 422, and audit logs", async () => {
    const env = await setupEnvironment();

    const g0 = await env.callRpc("GET", "/api/admin/reward-center/emergency", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(g0.status, 200);
    assert.deepEqual(g0.body.controls, {
      disable_wheel: false,
      disable_referral_rewards: false,
      disable_mission_rewards: false,
      disable_campaigns: false,
      disable_reward_engine: false,
    });

    // PUT individual flags
    const u1 = await env.callRpc("PUT", "/api/admin/reward-center/emergency", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: { disable_wheel: true, disable_campaigns: true },
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.controls.disable_wheel, true);
    assert.equal(u1.body.controls.disable_campaigns, true);
    assert.equal(u1.body.controls.disable_reward_engine, false);

    // POST global kill switch
    const u2 = await env.callRpc("POST", "/api/admin/reward-center/emergency", {
      userId: SUPER_ADMIN_ID,
      body: { disable_reward_engine: true },
    });
    assert.equal(u2.status, 200);
    assert.equal(u2.body.controls.disable_reward_engine, true);

    // Validation 422 on empty / invalid boolean
    const empty = await env.callRpc("PUT", "/api/admin/reward-center/emergency", {
      userId: SUPER_ADMIN_ID,
      body: {},
    });
    assert.equal(empty.status, 422);

    const badBool = await env.callRpc("PUT", "/api/admin/reward-center/emergency", {
      userId: SUPER_ADMIN_ID,
      body: { disable_wheel: "yes_please" },
    });
    assert.equal(badBool.status, 422);

    const audit = await env.rawDb.get(
      "SELECT action, admin_id FROM admin_logs WHERE action = 'update_emergency_controls' ORDER BY id DESC LIMIT 1"
    );
    assert.ok(audit);
    assert.equal(audit.admin_id, SUPER_ADMIN_ID);
  });

  // ---------------------------------------------------------------------------
  // 11. Overview & Analytics + Asia/Tehran Boundaries + R33 Tombstone PII Masking
  // ---------------------------------------------------------------------------
  it("11. Overview & Analytics: Asia/Tehran day/week/month boundaries, spin_trend bucketing, R33 tombstone PII masking, and zero external fetch", async () => {
    // Clock: 2026-08-15T20:30:05Z === 2026-08-16 00:00:05 +03:30 (Tehran Sunday)
    // Tehran Today Start: 2026-08-16 00:00:00 +03:30 === 2026-08-15T20:30:00Z
    // Tehran Week Start (Sat): 2026-08-15 00:00:00 +03:30 === 2026-08-14T20:30:00Z
    // Tehran Month Start: 2026-08-01 00:00:00 +03:30 === 2026-07-31T20:30:00Z
    const env = await setupEnvironment(DEFAULT_NOW_MS);
    const nowSec = Math.floor(DEFAULT_NOW_MS / 1000);

    // Clear seed rows for exact deterministic counts
    await env.rawDb.run("DELETE FROM wheel_history");
    await env.rawDb.run("DELETE FROM wheel_rewards");
    await env.rawDb.run("DELETE FROM referral_reward_tiers");
    await env.rawDb.run("DELETE FROM mission_rewards");
    await env.rawDb.run("DELETE FROM campaigns");
    await env.rawDb.run("DELETE FROM rewards");

    // Seed 3 distinct users: active, deleted_users tombstone, and active claim:acct_del lock
    const activeUid = "400001";
    const tombstonedUid = "400002";
    const deletionClaimUid = "400003";

    await env.rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
       VALUES
         (:u1, 'alice_active', 'Alice', 'Active', 1, :now, :now),
         (:u2, 'bob_deleted', 'Bob', 'Deleted', 1, :now, :now),
         (:u3, 'carol_pending_del', 'Carol', 'Pending', 1, :now, :now)`,
      { ":u1": activeUid, ":u2": tombstonedUid, ":u3": deletionClaimUid, ":now": nowSec }
    );

    await env.rawDb.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
       VALUES (:u2, :now, :cool)`,
      { ":u2": tombstonedUid, ":now": nowSec, ":cool": nowSec + 1296000 }
    );

    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES (:cid, 'LOCKED', :sec, :now)`,
      {
        ":cid": `claim:acct_del:${deletionClaimUid}`,
        ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 3600 }),
        ":now": nowSec,
      }
    );

    // Seed active entities for overview counters
    await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
      userId: SUPER_ADMIN_ID,
      body: { reward_type: "token", reward_amount: 50, reward_label: "50 AB", weight: 20, is_active: true },
    });
    await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
      userId: SUPER_ADMIN_ID,
      body: { reward_type: "token", reward_amount: 10, reward_label: "10 AB", weight: 10, is_active: false },
    });
    await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: SUPER_ADMIN_ID,
      body: { invite_count: 5, token_amount: 100, is_enabled: true },
    });
    await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: SUPER_ADMIN_ID,
      body: { mission_id: "m_active", mission_name: "Active Mission", token_amount: 25, is_enabled: true },
    });
    await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: SUPER_ADMIN_ID,
      body: { id: "c_live", name: "Live Campaign", status: "active", end_date: "2026-09-01T00:00:00Z" },
    });
    await env.rawDb.run(
      `INSERT INTO rewards (user_id, prize_type, prize_value, status, created_at)
       VALUES (:u1, 'referral', '25', 'pending', :now)`,
      { ":u1": activeUid, ":now": nowSec }
    );

    // Seed wheel_history across exact Asia/Tehran boundaries:
    const tsToday1 = Math.floor(Date.UTC(2026, 7, 15, 20, 30, 1) / 1000);      // 2026-08-16 00:00:01 Tehran (TODAY)
    const tsToday2 = Math.floor(Date.UTC(2026, 7, 15, 20, 30, 2) / 1000);      // 2026-08-16 00:00:02 Tehran (TODAY)
    const tsYesterday = Math.floor(Date.UTC(2026, 7, 15, 20, 29, 55) / 1000);  // 2026-08-15 23:59:55 Tehran (YESTERDAY, same Sat-week & Aug-month)
    const tsMonthOnly = Math.floor(Date.UTC(2026, 7, 2, 10, 0, 0) / 1000);     // 2026-08-02 Tehran (in 30d & Aug-month, outside 7d & week)
    const ts90dOnly = Math.floor(Date.UTC(2026, 6, 1, 10, 0, 0) / 1000);       // 2026-07-01 Tehran (in 90d, outside 30d & Aug-month)

    const spins = [
      { uid: tombstonedUid, type: "token", amt: 500, label: "500 AB", ts: tsToday1 },
      { uid: deletionClaimUid, type: "token", amt: 100, label: "100 AB", ts: tsToday2 },
      { uid: activeUid, type: "token", amt: 100, label: "100 AB", ts: tsYesterday },
      { uid: activeUid, type: "token", amt: 50, label: "50 AB", ts: tsMonthOnly },
      { uid: activeUid, type: "token", amt: 25, label: "25 AB", ts: ts90dOnly },
    ];
    for (const s of spins) {
      await env.rawDb.run(
        `INSERT INTO wheel_history (user_id, reward_type, reward_amount, reward_label, created_at)
         VALUES (:uid, :type, :amt, :label, :ts)`,
        { ":uid": s.uid, ":type": s.type, ":amt": s.amt, ":label": s.label, ":ts": s.ts }
      );
    }

    // 1) Verify Overview (active status + Tehran-today counters)
    const ov1 = await env.callRpc("GET", "/api/admin/reward-center/overview", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(ov1.status, 200);
    const o = ov1.body.overview;
    assert.equal(o.wheel_status, "active");
    assert.equal(o.total_spins_today, 2, "Only spins >= 2026-08-15T20:30:00Z count for Tehran today");
    assert.equal(o.rewards_given_today, 2);
    assert.equal(o.total_ab_distributed, 600, "500 + 100 = 600 AB today in Tehran");
    assert.equal(o.active_campaigns, 1);
    assert.equal(o.active_wheel_rewards, 1);
    assert.equal(o.active_referral_tiers, 1);
    assert.equal(o.active_missions, 1);
    assert.equal(o.pending_rewards, 1);
    assert.equal(o.highest_reward, 500);
    assert.equal(o.most_won_reward.label, "100 AB");
    assert.equal(o.most_won_reward.count, 2);
    assert.equal(o.wheel_version, "1.0.0");

    // Verify wheel_status transitions: maintenance & disabled
    await env.callRpc("PUT", "/api/admin/reward-center/wheel/config", {
      userId: SUPER_ADMIN_ID,
      body: { maintenance_mode: true },
    });
    const ovMaint = await env.callRpc("GET", "/api/admin/reward-center/overview", {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(ovMaint.body.overview.wheel_status, "maintenance");

    await env.callRpc("PUT", "/api/admin/reward-center/wheel/config", {
      userId: SUPER_ADMIN_ID,
      body: { maintenance_mode: false, is_enabled: false },
    });
    const ovDis = await env.callRpc("GET", "/api/admin/reward-center/overview", {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(ovDis.body.overview.wheel_status, "disabled");

    // 2) Verify Analytics range=7d (Tehran day/week/month + spin_trend + R33 masking)
    const an7 = await env.callRpc("GET", "/api/admin/reward-center/analytics?range=7d", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(an7.status, 200);
    const a7 = an7.body.analytics;
    assert.equal(a7.today_spins, 2);
    assert.equal(a7.weekly_spins, 3, "Sat 2026-08-15 + Sun 2026-08-16 Tehran = 3 spins");
    assert.equal(a7.monthly_spins, 4, "August Tehran = 4 spins");
    assert.equal(a7.total_spins, 3, "7d window has 3 spins");
    assert.equal(a7.total_tokens, 700, "500 + 100 + 100 = 700");
    assert.equal(a7.highest_reward, 500);
    assert.equal(a7.average_reward, 233.33);

    // spin_trend must bucket in Asia/Tehran dates (2026-08-15: 1 spin/100; 2026-08-16: 2 spins/600)
    assert.deepEqual(a7.spin_trend, [
      { date: "2026-08-15", spins: 1, tokens: 100 },
      { date: "2026-08-16", spins: 2, tokens: 600 },
    ]);

    // R33 Tombstone PII Masking in top_winners
    assert.equal(a7.top_winners.length, 3);
    const byUid = new Map(a7.top_winners.map((w) => [w.user_id, w]));

    const wTomb = byUid.get(tombstonedUid);
    assert.equal(wTomb.username, null, "deleted_users tombstone must mask username");
    assert.equal(wTomb.first_name, null, "deleted_users tombstone must mask first_name");
    assert.equal(wTomb.display_name, "[deleted]");
    assert.equal(wTomb.is_deleted, true);
    assert.equal(wTomb.total_won, 500);

    const wClaim = byUid.get(deletionClaimUid);
    assert.equal(wClaim.username, null, "active claim:acct_del lock must mask username");
    assert.equal(wClaim.first_name, null, "active claim:acct_del lock must mask first_name");
    assert.equal(wClaim.display_name, "[deleted]");
    assert.equal(wClaim.is_deleted, true);
    assert.equal(wClaim.total_won, 100);

    const wActive = byUid.get(activeUid);
    assert.equal(wActive.username, "alice_active");
    assert.equal(wActive.first_name, "Alice");
    assert.equal(wActive.display_name, "Alice");
    assert.equal(wActive.is_deleted, false);

    // 3) Verify range=30d and range=90d windows
    const an30 = await env.callRpc("GET", "/api/admin/reward-center/analytics?range=30d", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(an30.status, 200);
    assert.equal(an30.body.analytics.total_spins, 4);
    assert.equal(an30.body.analytics.total_tokens, 750);

    const an90 = await env.callRpc("GET", "/api/admin/reward-center/analytics?range=90d", {
      userId: MANAGE_REWARDS_ADMIN_ID,
    });
    assert.equal(an90.status, 200);
    assert.equal(an90.body.analytics.total_spins, 5);
    assert.equal(an90.body.analytics.total_tokens, 775);

    // 4) Zero external fetch calls across entire suite
    assert.equal(env.getExternalFetchCalls(), 0, "No external fetch calls permitted");
  });

  // ---------------------------------------------------------------------------
  // 12. Direct Handler Enforces Public DB Proxy (`SECURITY_VIOLATION` on Raw DB)
  // ---------------------------------------------------------------------------
  it("12. Direct handlers fail closed with SECURITY_VIOLATION if passed an unwrapped raw DB", async () => {
    const env = await setupEnvironment();
    const handlers = env.rewardCenterMod.createAdminRewardCenterHandlers({
      nowMs: () => DEFAULT_NOW_MS,
    });
    const fakeCtx = {
      db: env.rawDb, // Unwrapped raw DB — MUST be rejected by assertPublicDbProxyEnforced
      isAdmin: true,
      isSuperAdmin: true,
      adminRole: "super_admin",
      adminPermissions: ["*"],
      user: { id: SUPER_ADMIN_ID },
      headers: {},
      query: new Map(),
      body: {},
      json: (payload, status = 200) => ({ status, body: payload }),
    };

    await assert.rejects(
      () => handlers.handleOverview(fakeCtx),
      /SECURITY_VIOLATION/,
      "handleOverview must reject unwrapped raw DB"
    );
    await assert.rejects(
      () => handlers.handleUpdateEmergencyControls({ ...fakeCtx, body: { disable_wheel: true } }),
      /SECURITY_VIOLATION/,
      "handleUpdateEmergencyControls must reject unwrapped raw DB"
    );
  });

  // ---------------------------------------------------------------------------
  // 13. H-1 Regression: Referral Tier Partial Upsert Preserves Omitted Fields
  // ---------------------------------------------------------------------------
  it("13. H-1: POST /referral-tiers partial upsert preserves omitted optional fields and supports explicit clearing", async () => {
    const env = await setupEnvironment();
    await env.rawDb.run("DELETE FROM referral_reward_tiers");

    const libRes = await env.callRpc("POST", "/api/admin/reward-center/library", {
      userId: SUPER_ADMIN_ID,
      body: { name: "VIP Referral Pack", reward_type: "token", amount: 500 },
    });
    assert.equal(libRes.status, 200);
    const libId = libRes.body.item.id;

    // 1) Create full tier with all optional fields populated
    const initialMeta = { tier: "gold", note: "preserve me", tags: ["vip", "tier-25"] };
    const created = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        invite_count: 25,
        reward_library_id: libId,
        token_amount: 500,
        bonus_spins: 5,
        campaign_id: "camp_vip",
        is_enabled: false,
        sort_order: 99,
        metadata: initialMeta,
      },
    });
    assert.equal(created.status, 200);
    const tierId = created.body.tier.id;
    assert.equal(created.body.tier.reward_library_id, libId);
    assert.equal(created.body.tier.campaign_id, "camp_vip");
    assert.equal(created.body.tier.is_enabled, false);
    assert.equal(created.body.tier.sort_order, 99);
    assert.deepEqual(created.body.tier.metadata, initialMeta);

    // 2) Partial upsert matching admin.js `createRcReferralTier` payload
    //    (omits reward_library_id, campaign_id, is_enabled, sort_order, metadata)
    const partial = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        invite_count: 25,
        token_amount: 750,
        bonus_spins: 8,
      },
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.tier.id, tierId, "Upsert must update existing row in place");
    assert.equal(partial.body.tier.token_amount, 750);
    assert.equal(partial.body.tier.bonus_spins, 8);
    assert.equal(partial.body.tier.reward_library_id, libId, "Omitted reward_library_id must be preserved");
    assert.equal(partial.body.tier.campaign_id, "camp_vip", "Omitted campaign_id must be preserved");
    assert.equal(partial.body.tier.is_enabled, false, "Omitted is_enabled must be preserved");
    assert.equal(partial.body.tier.sort_order, 99, "Omitted sort_order must be preserved");
    assert.deepEqual(partial.body.tier.metadata, initialMeta, "Omitted metadata must be preserved");

    // 3) Partial upsert omitting token_amount & bonus_spins, explicitly clearing reward_library_id & campaign_id
    const cleared = await env.callRpc("POST", "/api/admin/reward-center/referral-tiers", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        invite_count: 25,
        reward_library_id: null,
        campaign_id: "",
        is_enabled: true,
      },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.tier.id, tierId);
    assert.equal(cleared.body.tier.reward_library_id, null, "Explicit null must clear reward_library_id");
    assert.equal(cleared.body.tier.campaign_id, null, "Explicit empty string must clear campaign_id");
    assert.equal(cleared.body.tier.is_enabled, true, "Explicit is_enabled must update");
    assert.equal(cleared.body.tier.token_amount, 750, "Omitted token_amount must remain preserved");
    assert.equal(cleared.body.tier.bonus_spins, 8, "Omitted bonus_spins must remain preserved");
    assert.equal(cleared.body.tier.sort_order, 99, "Omitted sort_order must remain preserved");
    assert.deepEqual(cleared.body.tier.metadata, initialMeta, "Omitted metadata must remain preserved");
  });

  // ---------------------------------------------------------------------------
  // 14. H-2 Regression: Mission Reward Partial Upsert Preserves metadata.trigger
  // ---------------------------------------------------------------------------
  it("14. H-2: POST /mission-rewards partial upsert preserves seeded metadata.trigger and omitted optional fields", async () => {
    const env = await setupEnvironment();

    const libRes = await env.callRpc("POST", "/api/admin/reward-center/library", {
      userId: SUPER_ADMIN_ID,
      body: { name: "News Reader Pack", reward_type: "token", amount: 50 },
    });
    assert.equal(libRes.status, 200);
    const libId = libRes.body.item.id;

    // 1) Create / seed `read_news` with rich metadata (trigger, target_count, description, icon) and all optional fields
    const seededMeta = {
      trigger: "news_article_open",
      target_count: 3,
      description: "یک خبر بخوانید",
      icon: "news",
    };
    const seeded = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "read_news",
        mission_name: "خواندن یک خبر",
        reward_library_id: libId,
        token_amount: 5,
        bonus_spins: 1,
        campaign_id: "camp_news",
        is_enabled: false,
        sort_order: 2,
        metadata: seededMeta,
      },
    });
    assert.equal(seeded.status, 200);
    const missionRowId = seeded.body.mission.id;
    assert.deepEqual(seeded.body.mission.metadata, seededMeta);

    // 2) Partial upsert matching admin.js `createRcMissionReward` payload
    //    (sends only mission_id, mission_name, token_amount, bonus_spins)
    const partial = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "read_news",
        mission_name: "خواندن خبر ویژه",
        token_amount: 15,
        bonus_spins: 2,
      },
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.body.mission.id, missionRowId, "Upsert must update existing mission row in place");
    assert.equal(partial.body.mission.mission_name, "خواندن خبر ویژه");
    assert.equal(partial.body.mission.token_amount, 15);
    assert.equal(partial.body.mission.bonus_spins, 2);
    assert.equal(partial.body.mission.metadata.trigger, "news_article_open", "metadata.trigger MUST be preserved");
    assert.equal(partial.body.mission.metadata.target_count, 3, "metadata.target_count MUST be preserved");
    assert.equal(partial.body.mission.metadata.description, "یک خبر بخوانید", "metadata.description MUST be preserved");
    assert.equal(partial.body.mission.metadata.icon, "news", "metadata.icon MUST be preserved");
    assert.equal(partial.body.mission.reward_library_id, libId, "Omitted reward_library_id must be preserved");
    assert.equal(partial.body.mission.campaign_id, "camp_news", "Omitted campaign_id must be preserved");
    assert.equal(partial.body.mission.is_enabled, false, "Omitted is_enabled must be preserved");
    assert.equal(partial.body.mission.sort_order, 2, "Omitted sort_order must be preserved");

    // 3) Explicit null clearing for reward_library_id & campaign_id while preserving metadata, token_amount, bonus_spins
    const cleared = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "read_news",
        mission_name: "خواندن خبر ویژه",
        reward_library_id: null,
        campaign_id: null,
      },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.mission.reward_library_id, null);
    assert.equal(cleared.body.mission.campaign_id, null);
    assert.equal(cleared.body.mission.token_amount, 15);
    assert.equal(cleared.body.mission.bonus_spins, 2);
    assert.deepEqual(cleared.body.mission.metadata, seededMeta);
  });

  // ---------------------------------------------------------------------------
  // 15. M-1 Regression: Canonical Fail-Closed Image URL & SSRF Validation
  // ---------------------------------------------------------------------------
  it("15. M-1: validateSafeImageUrl rejects bracketed IPv6 with port, non-canonical IPv4, and local hostnames while allowing public HTTPS & internal ad paths", async () => {
    const env = await setupEnvironment();

    const rejectedUrls = [
      // Bracketed IPv6 with port (original bypass vector)
      "https://[::1]:443/img.png",
      "https://[::]:443/img.png",
      "https://[fe80::1]:8443/img.png",
      "https://[::ffff:127.0.0.1]:443/img.png",
      "https://[0:0:0:0:0:ffff:7f00:1]:443/img.png",
      // IPv6 loopback, unspecified, ULA, link-local, multicast, IPv4-mapped, NAT64, zone ID, shorthand embedded IPv4
      "https://[::1]/img.png",
      "https://[::]/img.png",
      "https://[0:0:0:0:0:0:0:1]/img.png",
      "https://[0:0:0:0:0:0:0:0]/img.png",
      "https://[::ffff:7f00:1]/img.png",
      "https://[::ffff:1.1]/img.png",
      "https://[fc00::1]/img.png",
      "https://[fd12::1]/img.png",
      "https://[fe80::1%25eth0]/img.png",
      "https://[ff02::1]/img.png",
      "https://[64:ff9b::127.0.0.1]/img.png",
      "https://[2001:db8::1]/img.png",
      // Shorthand, integer, hex, octal, and private/reserved IPv4
      "https://127.1/img.png",
      "https://10.1/img.png",
      "https://2130706433/img.png",
      "https://0x7f000001/img.png",
      "https://0177.0.0.1/img.png",
      "https://0/img.png",
      "https://2852039166/img.png",
      "https://127.0.0.1:8443/img.png",
      "https://100.64.0.1/img.png",
      "https://172.16.0.1/img.png",
      // Trailing dot, single-label, userinfo, invalid port, backslash
      "https://localhost.:443/img.png",
      "https://sub.localhost./img.png",
      "https://intranet/img.png",
      "https://service.localdomain/img.png",
      "https://user@cdn.amirbtc.com/img.png",
      "https://cdn.amirbtc.com:99999/img.png",
      "https://cdn.amirbtc.com\\@127.0.0.1/img.png",
    ];

    for (const badUrl of rejectedUrls) {
      const res = await env.callRpc("POST", "/api/admin/reward-center/library", {
        userId: SUPER_ADMIN_ID,
        body: {
          name: "SSRF Probe",
          reward_type: "token",
          amount: 10,
          image_url: badUrl,
        },
      });
      assert.equal(res.status, 422, `Expected 422 for unsafe image_url: ${badUrl}`);
    }

    // Valid public HTTPS URLs & internal ad image path MUST succeed
    const validUrls = [
      "https://cdn.amirbtc.com/assets/reward-badge.png",
      "https://cdn.amirbtc.com:8443/v2/icon.webp?w=128",
      "/api/advertisements/image/AbcDef123456",
    ];
    let createdId = null;
    for (let i = 0; i < validUrls.length; i++) {
      const okUrl = validUrls[i];
      const res = await env.callRpc("POST", "/api/admin/reward-center/library", {
        userId: MANAGE_REWARDS_ADMIN_ID,
        body: {
          name: `Valid Image Item ${i + 1}`,
          reward_type: "token",
          amount: 10,
          image_url: okUrl,
        },
      });
      assert.equal(res.status, 200, `Expected 200 for valid image_url: ${okUrl}`);
      assert.equal(res.body.item.image_url, okUrl);
      if (i === 0) createdId = res.body.item.id;
    }

    // PUT update MUST also reject unsafe bracketed IPv6 + port and non-canonical IPv4
    for (const badUpdateUrl of ["https://[::1]:443/img.png", "https://2130706433/img.png", "https://0177.0.0.1/img.png"]) {
      const upd = await env.callRpc("PUT", `/api/admin/reward-center/library/${createdId}`, {
        userId: MANAGE_REWARDS_ADMIN_ID,
        body: { image_url: badUpdateUrl },
      });
      assert.equal(upd.status, 422, `PUT /library/:id must reject unsafe image_url: ${badUpdateUrl}`);
    }

    // Ensure zero external network calls were triggered during URL validation
    assert.equal(env.getExternalFetchCalls(), 0);
  });

  // ---------------------------------------------------------------------------
  // 16. M-2 Regression: Structural Recursive Metadata XSS & Safety Validation
  // ---------------------------------------------------------------------------
  it("16. M-2: validateMetadataObject recursively rejects XSS/dangerous markup, control chars, forbidden keys, and excessive depth while preserving valid nested metadata", async () => {
    const env = await setupEnvironment();

    // 1) Mission rewards metadata XSS (top-level & nested)
    const badMissionMetas = [
      { trigger: "news_article_open", description: "<script>alert(1)</script>" },
      { trigger: "news_article_open", icon: "<svg onload=alert(1)>" },
      { trigger: "news_article_open", link: "javascript:alert(1)" },
      { trigger: "news_article_open", note: "hello\u0000world" },
      { "<script>x</script>": "bad_key" },
    ];
    for (const badMeta of badMissionMetas) {
      const r = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
        userId: MANAGE_REWARDS_ADMIN_ID,
        body: {
          mission_id: "xss_probe_mission",
          mission_name: "Safe Name",
          token_amount: 10,
          metadata: badMeta,
        },
      });
      assert.equal(r.status, 422, `Expected 422 for malicious mission metadata: ${JSON.stringify(badMeta)}`);
      assert.equal(r.body.code, "INVALID_METADATA");
    }

    // 2) Wheel rewards deeply nested object & array XSS
    const badWheelMetas = [
      { ui: { badges: [{ label: "javascript:alert(1)" }] } },
      { ui: { tooltip: "<img src=x onerror=alert(1)>" } },
      { nested: { list: ["ok", ["<iframe src=x>"]] } },
      JSON.parse('{"__proto__":{"polluted":true}}'),
      { constructor: { polluted: true } },
    ];
    for (const badMeta of badWheelMetas) {
      const r = await env.callRpc("POST", "/api/admin/reward-center/wheel/rewards", {
        userId: MANAGE_REWARDS_ADMIN_ID,
        body: {
          reward_type: "token",
          reward_amount: 25,
          weight: 10,
          metadata: badMeta,
        },
      });
      assert.equal(r.status, 422, `Expected 422 for malicious wheel metadata: ${JSON.stringify(badMeta)}`);
      assert.equal(r.body.code, "INVALID_METADATA");
    }

    // 3) Excessive nesting depth (> 8) on campaigns metadata -> 422 INVALID_METADATA
    let deepObj = { leaf: "ok" };
    for (let d = 0; d < 10; d++) {
      deepObj = { next: deepObj };
    }
    const deepRes = await env.callRpc("POST", "/api/admin/reward-center/campaigns", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        id: "camp_depth_probe",
        name: "Depth Probe",
        metadata: deepObj,
      },
    });
    assert.equal(deepRes.status, 422);
    assert.equal(deepRes.body.code, "INVALID_METADATA");

    // 4) Library PUT update with nested XSS -> 422 INVALID_METADATA
    const libOk = await env.callRpc("POST", "/api/admin/reward-center/library", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        name: "Clean Metadata Pack",
        reward_type: "token",
        amount: 100,
        metadata: {
          tier: "gold",
          labels: ["ویژه", "+100 AB"],
          display: { color: "#FFD700", highlight: true, priority: 2 },
        },
      },
    });
    assert.equal(libOk.status, 200);
    assert.deepEqual(libOk.body.item.metadata, {
      tier: "gold",
      labels: ["ویژه", "+100 AB"],
      display: { color: "#FFD700", highlight: true, priority: 2 },
    });

    const libBadPut = await env.callRpc("PUT", `/api/admin/reward-center/library/${libOk.body.item.id}`, {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        metadata: { display: { badgeHtml: "<img src=x onerror=alert(1)>" } },
      },
    });
    assert.equal(libBadPut.status, 422);
    assert.equal(libBadPut.body.code, "INVALID_METADATA");

    // 5) Valid rich nested data-only metadata on mission-rewards MUST succeed and preserve verbatim
    const validMissionMeta = {
      trigger: "news_article_open",
      target_count: 5,
      description: "۵ خبر بازار رمزارز را مطالعه کنید",
      icon: "📰",
      badges: ["daily", "news"],
      ui: { accent: "#22c55e", show_progress: true, milestones: [1, 3, 5] },
    };
    const validMissionRes = await env.callRpc("POST", "/api/admin/reward-center/mission-rewards", {
      userId: MANAGE_REWARDS_ADMIN_ID,
      body: {
        mission_id: "valid_nested_meta_mission",
        mission_name: "ماموریت خواندن خبر",
        token_amount: 20,
        bonus_spins: 1,
        metadata: validMissionMeta,
      },
    });
    assert.equal(validMissionRes.status, 200);
    assert.deepEqual(validMissionRes.body.mission.metadata, validMissionMeta);
  });
});


