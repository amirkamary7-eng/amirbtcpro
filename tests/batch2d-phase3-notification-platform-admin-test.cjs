// ============================================================================
// Batch 2D-3 — Telegram-First Notification Platform Admin Test Suite
// (`tests/batch2d-phase3-notification-platform-admin-test.cjs`)
// ============================================================================
// Exercises real SQLite (`node:sqlite` + `migrateUp`) + Router (`tgcloud/lib/router.js`)
// + RPC Gateway (`tgcloud/endpoints/rpc.js`) + `tgcloud/lib/admin-notification-platform.js`
// across all 7 route patterns / 8 Method+Path combinations (RBAC: `broadcast` <->
// `notifications.send` / `notifications.manage`).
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

const BOT_TOKEN = "999999:TEST_BATCH2D_PHASE3_NOTIF_PLATFORM_BOT_TOKEN";
const S2S_SECRET = "test_batch2d_phase3_s2s_hmac_secret_32bytes";

const SUPER_ADMIN_ID = "960001";
const BROADCAST_ADMIN_ID = "960002";
const NOTIF_SEND_ADMIN_ID = "960003";
const NOTIF_MANAGE_ADMIN_ID = "960004";
const REWARDS_ONLY_ADMIN_ID = "960005";
const ALERTS_ONLY_ADMIN_ID = "960006";
const WALLET_VIEW_ONLY_ADMIN_ID = "960007";
const EMPTY_PERMS_ADMIN_ID = "960008";
const INACTIVE_BROADCAST_ADMIN_ID = "960009";
const REGULAR_USER_ID = "360001";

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
  params.set("query_id", "AAH_batch2d_phase3_test");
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

// 2026-08-15T20:30:05Z === 2026-08-16 00:00:05 Asia/Tehran (+03:30)
const DEFAULT_NOW_MS = Date.UTC(2026, 7, 15, 20, 30, 5);

async function setupEnvironment(initialNowMs = DEFAULT_NOW_MS) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const npMod = await import("../tgcloud/lib/admin-notification-platform.js");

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
  let botApiSendCalls = 0;

  const apiClient = {
    async sendMessage() {
      botApiSendCalls += 1;
      return { ok: true, result: { message_id: botApiSendCalls } };
    },
  };

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;
  globalThis.__TEST_SDK_FETCH__ = async (url) => {
    externalFetchCalls += 1;
    throw new Error(`External fetch MUST NOT be called in Batch 2D-3 tests (got ${String(url)})`);
  };

  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: JSON.stringify(["*"]), active: 1 },
    { id: BROADCAST_ADMIN_ID, role: "admin", perms: JSON.stringify(["broadcast"]), active: 1 },
    { id: NOTIF_SEND_ADMIN_ID, role: "admin", perms: JSON.stringify(["notifications.send"]), active: 1 },
    { id: NOTIF_MANAGE_ADMIN_ID, role: "admin", perms: JSON.stringify(["notifications.manage"]), active: 1 },
    { id: REWARDS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["manage_rewards"]), active: 1 },
    { id: ALERTS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["market.alerts"]), active: 1 },
    { id: WALLET_VIEW_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["wallet.view"]), active: 1 },
    { id: EMPTY_PERMS_ADMIN_ID, role: "admin", perms: "[]", active: 1 },
    { id: INACTIVE_BROADCAST_ADMIN_ID, role: "admin", perms: JSON.stringify(["broadcast"]), active: 0 },
  ];

  for (const a of admins) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
       VALUES (:uid, :uname, 'Admin', :role, 0, :now, :now)`,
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
     VALUES (:uid, 'regular_user', 'Regular', 'User', 0, :now, :now)`,
    { ":uid": REGULAR_USER_ID, ":now": nowSec }
  );

  const app = routerMod.createTelegramServerlessApp({
    rawDb,
    apiClient,
    nowMs: () => currentNowMs,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    apiClient,
    nowMs: () => currentNowMs,
  });

  function setNowMs(ms) {
    currentNowMs = ms;
  }

  async function req(method, routePath, { userId = BROADCAST_ADMIN_ID, body = undefined, headers = {} } = {}) {
    const reqNowSec = Math.floor(currentNowMs / 1000);
    const reqHeaders = { "x-forwarded-for": "198.51.100.77", ...headers };
    if (userId) {
      reqHeaders["x-telegram-init-data"] = buildTelegramInitData(
        BOT_TOKEN,
        { id: Number(userId), first_name: "Test", username: `u_${userId}` },
        reqNowSec
      );
    }
    const res = await app.handleRequest({
      method,
      url: routePath,
      headers: reqHeaders,
      body,
      nowMs: currentNowMs,
    });
    const parsedBody =
      typeof res.json === "function"
        ? await res.json().catch(async () => (typeof res.text === "function" ? await res.text() : null))
        : parseBody(res.body);
    return { status: res.status, body: parsedBody, headers: res.headers };
  }

  async function rpcReq(
    method,
    routePath,
    { userId = BROADCAST_ADMIN_ID, body = undefined, query = undefined, headers = undefined } = {}
  ) {
    const reqNowSec = Math.floor(currentNowMs / 1000);
    const rpcHeaders =
      headers !== undefined ? headers : { "x-forwarded-for": "203.0.113.42" };
    const out = await rpcHandler(
      {
        method,
        path: routePath,
        query,
        headers: rpcHeaders,
        body,
      },
      {
        nowMs: currentNowMs,
        initData: userId
          ? {
              user: { id: Number(userId), first_name: "RPCUser", username: `u_${userId}` },
              auth_date: reqNowSec,
            }
          : null,
      }
    );
    return {
      status: out?.status ?? 500,
      body: typeof out?.body === "string" ? JSON.parse(out.body) : out?.body,
    };
  }

  async function seedUser(uid, { channelJoined = 1, isPremium = 0, chAnnouncements = null, chSystem = null, chMarket = null } = {}) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, is_premium, created_at, updated_at)
       VALUES (:uid, :uname, 'User', :uid, :cj, :prem, :now, :now)`,
      { ":uid": String(uid), ":uname": `u_${uid}`, ":cj": channelJoined, ":prem": isPremium, ":now": nowSec }
    );
    if (chAnnouncements || chSystem || chMarket) {
      await rawDb.run(
        `INSERT INTO notification_settings (user_id, ch_announcements, ch_system, ch_market, updated_at)
         VALUES (:uid, :chAnn, :chSys, :chMkt, :now)`,
        {
          ":uid": String(uid),
          ":chAnn": chAnnouncements || "both",
          ":chSys": chSystem || "mini_app",
          ":chMkt": chMarket || "both",
          ":now": nowSec,
        }
      );
    }
  }

  return {
    rawDb,
    app,
    rpcMod,
    npMod,
    req,
    rpcReq,
    seedUser,
    setNowMs,
    getNowSec: () => Math.floor(currentNowMs / 1000),
    getExternalFetchCalls: () => externalFetchCalls,
    getBotApiSendCalls: () => botApiSendCalls,
  };
}

// ============================================================================
// 1. Static V8 Isolate & Module Export / Route Allowlist Verification
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: Static V8, Module Exports & RPC Allowlist", () => {
  it("enforces pure V8 ESM & SQLite-only syntax in tgcloud/lib/admin-notification-platform.js", () => {
    const filePath = path.join(__dirname, "..", "tgcloud", "lib", "admin-notification-platform.js");
    const src = fs.readFileSync(filePath, "utf8");

    const forbiddenPatterns = [
      [/\brequire\s*\(/, "require() is forbidden in V8 ESM"],
      [/\bprocess\.env\b/, "process.env is forbidden in V8 isolate"],
      [/\bBuffer\b/, "Node Buffer is forbidden in V8 isolate"],
      [/\bfrom\s+["']node:/, "node:* built-ins are forbidden"],
      [/\bnew\s+URL\s*\(/, "new URL() is forbidden in V8 isolate"],
      [/\bnew\s+URLSearchParams\s*\(/, "new URLSearchParams() is forbidden in V8 isolate"],
      [/\bfetch\s*\(/, "fetch() is forbidden in Notification Platform Admin module"],
      [/\bRETURNING\b/i, "RETURNING is forbidden in new SQLite queries"],
      [/(?<!\.)\bNOW\s*\(\s*\)/i, "PostgreSQL NOW() is forbidden"],
      [/\bINTERVAL\s+'/i, "PostgreSQL INTERVAL is forbidden"],
      [/\bunnest\s*\(/i, "PostgreSQL unnest() is forbidden"],
      [/FOR\s+UPDATE\s+SKIP\s+LOCKED/i, "PostgreSQL FOR UPDATE SKIP LOCKED is forbidden"],
      [/::jsonb\b/i, "PostgreSQL ::jsonb cast is forbidden"],
      [/\bCURRENT_DATE\b/i, "UTC CURRENT_DATE is forbidden; use Asia/Tehran Unix epoch"],
    ];

    for (const [re, reason] of forbiddenPatterns) {
      assert.equal(re.test(src), false, `Forbidden pattern found: ${reason}`);
    }
  });

  it("exports all 8 handlers on router app and registers all 7 route patterns in RPC allowlist", async () => {
    const env = await setupEnvironment();
    const h = env.app.adminNotificationPlatformHandlers;
    assert.ok(h, "adminNotificationPlatformHandlers must be exposed on app");

    const expectedHandlers = [
      "handleAdminAnalytics",
      "handleListTemplates",
      "handleCreateTemplate",
      "handleUpdateTemplate",
      "handleDeleteTemplate",
      "handleListBroadcasts",
      "handleCreateBroadcast",
      "handleProcessBroadcast",
    ];
    for (const name of expectedHandlers) {
      assert.equal(typeof h[name], "function", `Missing handler export: ${name}`);
    }

    const allowedMatrix = [
      ["GET", "/api/admin/notifications/analytics"],
      ["GET", "/api/admin/notifications/templates"],
      ["POST", "/api/admin/notifications/templates"],
      ["PUT", "/api/admin/notifications/templates/12"],
      ["PATCH", "/api/admin/notifications/templates/12"],
      ["DELETE", "/api/admin/notifications/templates/12"],
      ["GET", "/api/admin/notifications/broadcasts"],
      ["POST", "/api/admin/notifications/broadcasts"],
      ["POST", "/api/admin/notifications/broadcasts/42/send"],
    ];
    for (const [m, p] of allowedMatrix) {
      assert.equal(
        env.rpcMod.isAllowedRpcRoute(p, m),
        true,
        `RPC allowlist must allow ${m} ${p}`
      );
    }

    const disallowedMatrix = [
      ["POST", "/api/admin/notifications/analytics"],
      ["DELETE", "/api/admin/notifications/analytics"],
      ["DELETE", "/api/admin/notifications/templates"],
      ["GET", "/api/admin/notifications/templates/12"],
      ["POST", "/api/admin/notifications/templates/12"],
      ["PUT", "/api/admin/notifications/broadcasts"],
      ["DELETE", "/api/admin/notifications/broadcasts/42"],
      ["GET", "/api/admin/notifications/broadcasts/42/send"],
      ["POST", "/api/admin/notifications/broadcasts/42/send/extra"],
      ["POST", "/api/admin/notifications/templates/../secrets"],
    ];
    for (const [m, p] of disallowedMatrix) {
      assert.equal(
        env.rpcMod.isAllowedRpcRoute(p, m),
        false,
        `RPC allowlist must reject ${m} ${p}`
      );
    }

    // Verify RPC gateway end-to-end works for analytics & templates & broadcasts
    const rpcAnalytics = await env.rpcReq("GET", "/api/admin/notifications/analytics?range=7d", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(rpcAnalytics.status, 200);
    assert.equal(rpcAnalytics.body.status, "success");

    const rpcDisallowed = await env.rpcReq("DELETE", "/api/admin/notifications/analytics", {
      userId: SUPER_ADMIN_ID,
    });
    assert.equal(rpcDisallowed.status, 404);
    assert.equal(rpcDisallowed.body.code, "RPC_ROUTE_NOT_ALLOWED");
  });
});

// ============================================================================
// 2. RBAC & PublicDbProxy Enforcement Across All 8 Handlers
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: RBAC & PublicDbProxy Enforcement", () => {
  it("enforces bidirectional broadcast RBAC on all 8 endpoints (allows broadcast/notifications.send/notifications.manage/super_admin, denies all others)", async () => {
    const env = await setupEnvironment();

    // Seed one template and one scheduled broadcast for update/delete/send checks
    const tplCreate = await env.req("POST", "/api/admin/notifications/templates", {
      userId: SUPER_ADMIN_ID,
      body: { key: "rbac_probe", title: "Probe", message: "Body" },
    });
    assert.equal(tplCreate.status, 201);
    const tplId = tplCreate.body.template.id;

    const bcCreate = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: SUPER_ADMIN_ID,
      body: {
        title: "RBAC BC",
        message: "Test body",
        scheduled_at: env.getNowSec() + 3600,
      },
    });
    assert.equal(bcCreate.status, 201);
    const bcId = bcCreate.body.broadcast.id;

    const endpoints = [
      ["GET", "/api/admin/notifications/analytics", undefined],
      ["GET", "/api/admin/notifications/templates", undefined],
      ["POST", "/api/admin/notifications/templates", { key: "rbac_t", title: "T", message: "M" }],
      ["PUT", `/api/admin/notifications/templates/${tplId}`, { title: "Updated" }],
      ["PATCH", `/api/admin/notifications/templates/${tplId}`, { priority: "high" }],
      ["GET", "/api/admin/notifications/broadcasts", undefined],
      ["POST", "/api/admin/notifications/broadcasts", { title: "B", message: "M", scheduled_at: env.getNowSec() + 7200 }],
      ["POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {}],
      ["DELETE", `/api/admin/notifications/templates/${tplId}`, undefined],
    ];

    const deniedActors = [
      [REWARDS_ONLY_ADMIN_ID, 403],
      [ALERTS_ONLY_ADMIN_ID, 403],
      [WALLET_VIEW_ONLY_ADMIN_ID, 403],
      [EMPTY_PERMS_ADMIN_ID, 403],
      [INACTIVE_BROADCAST_ADMIN_ID, 403],
      [REGULAR_USER_ID, 403],
      [null, 401],
    ];

    for (const [actorId, expectedStatus] of deniedActors) {
      for (const [method, routePath, body] of endpoints) {
        const res = await env.req(method, routePath, { userId: actorId, body });
        assert.equal(
          res.status,
          expectedStatus,
          `Actor ${String(actorId)} must receive ${expectedStatus} on ${method} ${routePath}, got ${res.status}`
        );
      }
    }

    // Allowed actors: super_admin, broadcast, notifications.send, notifications.manage
    const allowedActors = [
      SUPER_ADMIN_ID,
      BROADCAST_ADMIN_ID,
      NOTIF_SEND_ADMIN_ID,
      NOTIF_MANAGE_ADMIN_ID,
    ];
    for (const actorId of allowedActors) {
      const aRes = await env.req("GET", "/api/admin/notifications/analytics", { userId: actorId });
      assert.equal(aRes.status, 200, `Actor ${actorId} must be allowed on GET analytics`);
      const tRes = await env.req("GET", "/api/admin/notifications/templates", { userId: actorId });
      assert.equal(tRes.status, 200, `Actor ${actorId} must be allowed on GET templates`);
      const bRes = await env.req("GET", "/api/admin/notifications/broadcasts", { userId: actorId });
      assert.equal(bRes.status, 200, `Actor ${actorId} must be allowed on GET broadcasts`);
    }
  });

  it("enforces assertPublicDbProxyEnforced on every handler (rejects raw/unwrapped DB)", async () => {
    const env = await setupEnvironment();
    const h = env.app.adminNotificationPlatformHandlers;

    const fakeCtxWithRawDb = {
      db: env.rawDb, // NOT PublicDbProxy!
      isAdmin: true,
      user: { id: SUPER_ADMIN_ID },
      admin: { isAdmin: true, isSuperAdmin: true, role: "super_admin", permissions: ["*"] },
      query: {},
      headers: {},
      body: {},
      json: (payload, status = 200) => ({ status, body: payload }),
    };

    const calls = [
      () => h.handleAdminAnalytics(fakeCtxWithRawDb),
      () => h.handleListTemplates(fakeCtxWithRawDb),
      () => h.handleCreateTemplate(fakeCtxWithRawDb),
      () => h.handleUpdateTemplate(fakeCtxWithRawDb, "1"),
      () => h.handleDeleteTemplate(fakeCtxWithRawDb, "1"),
      () => h.handleListBroadcasts(fakeCtxWithRawDb),
      () => h.handleCreateBroadcast(fakeCtxWithRawDb),
      () => h.handleProcessBroadcast(fakeCtxWithRawDb, "1"),
    ];

    for (const fn of calls) {
      await assert.rejects(fn, /SECURITY_VIOLATION/i, "Handler must enforce PublicDbProxy");
    }

    // Defense-in-depth RBAC check directly on handler with valid PublicDbProxy
    const nonBroadcastCtx = {
      ...fakeCtxWithRawDb,
      db: env.app.publicDb,
      user: { id: REWARDS_ONLY_ADMIN_ID },
      admin: { isAdmin: true, isSuperAdmin: false, role: "admin", permissions: ["manage_rewards"] },
    };
    const deniedDirect = await h.handleAdminAnalytics(nonBroadcastCtx);
    assert.equal(deniedDirect.status, 403);
    assert.equal(deniedDirect.body.code, "ADMIN_PERMISSION_DENIED");
  });
});

// ============================================================================
// 3. Template Contract, UI Fallback, Partial Upsert, Update & Delete
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: Templates CRUD & UI Compatibility", () => {
  it("supports admin.js title/message fallbacks AND multilingual fields without clobbering omitted fields on upsert", async () => {
    const env = await setupEnvironment();

    // 1. Create using Protected admin.js payload shape (title + message)
    const uiCreate = await env.req("POST", "/api/admin/notifications/templates", {
      userId: NOTIF_MANAGE_ADMIN_ID,
      body: {
        key: "wheel_bonus_ui",
        category: "wheel",
        priority: "high",
        channel: "both",
        title: "جایزه گردونه",
        message: "تبریک! {{amount}} توکن دریافت کردید.",
        is_active: true,
      },
    });
    assert.equal(uiCreate.status, 201);
    assert.equal(uiCreate.body.upserted, false);
    const created = uiCreate.body.template;
    assert.equal(created.key, "wheel_bonus_ui");
    assert.equal(created.title_fa, "جایزه گردونه");
    assert.equal(created.body_fa, "تبریک! {{amount}} توکن دریافت کردید.");
    assert.equal(created.title, "جایزه گردونه");
    assert.equal(created.message, "تبریک! {{amount}} توکن دریافت کردید.");
    assert.equal(created.category, "wheel");
    assert.equal(created.priority, "high");
    assert.equal(created.channel, "both");
    assert.equal(created.is_active, true);

    // 2. Create full multilingual template with icon, action_url, variables
    const fullCreate = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        key: "promo_launch",
        category: "announcement",
        priority: "critical",
        channel: "telegram",
        title_fa: "اعلامیه ویژه",
        title_en: "Special Launch",
        body_fa: "سلام {{user_name}}",
        body_en: "Hello {{user_name}}",
        icon: "rocket",
        action_url: "/rewards/campaigns",
        variables: ["user_name", "campaign_id"],
        is_active: true,
      },
    });
    assert.equal(fullCreate.status, 201);
    const t2 = fullCreate.body.template;
    assert.equal(t2.title_fa, "اعلامیه ویژه");
    assert.equal(t2.title_en, "Special Launch");
    assert.equal(t2.body_fa, "سلام {{user_name}}");
    assert.equal(t2.body_en, "Hello {{user_name}}");
    assert.equal(t2.title, "اعلامیه ویژه");
    assert.equal(t2.message, "سلام {{user_name}}");
    assert.equal(t2.icon, "rocket");
    assert.equal(t2.action_url, "/rewards/campaigns");
    assert.deepEqual(t2.variables, ["user_name", "campaign_id"]);

    // 3. Partial Upsert on existing key: only send title & priority -> MUST preserve
    //    title_en, body_fa, body_en, icon, action_url, variables, category, channel, is_active!
    const upsertRes = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        key: "promo_launch",
        title: "اعلامیه جدید",
        priority: "high",
      },
    });
    assert.equal(upsertRes.status, 200);
    assert.equal(upsertRes.body.upserted, true);
    const upserted = upsertRes.body.template;
    assert.equal(upserted.id, t2.id);
    assert.equal(upserted.title_fa, "اعلامیه جدید");
    assert.equal(upserted.title, "اعلامیه جدید");
    assert.equal(upserted.priority, "high");
    // Omitted fields preserved:
    assert.equal(upserted.title_en, "Special Launch");
    assert.equal(upserted.body_fa, "سلام {{user_name}}");
    assert.equal(upserted.body_en, "Hello {{user_name}}");
    assert.equal(upserted.icon, "rocket");
    assert.equal(upserted.action_url, "/rewards/campaigns");
    assert.deepEqual(upserted.variables, ["user_name", "campaign_id"]);
    assert.equal(upserted.category, "announcement");
    assert.equal(upserted.channel, "telegram");
    assert.equal(upserted.is_active, true);

    // 4. PUT / PATCH update including variables, action_url, message, is_active
    const patchRes = await env.req("PATCH", `/api/admin/notifications/templates/${t2.id}`, {
      userId: NOTIF_SEND_ADMIN_ID,
      body: {
        variables: ["user_name", "tier_level"],
        action_url: "https://amirbtc.com/promo",
        message: "متن به‌روزرسانی شده",
        is_active: false,
      },
    });
    assert.equal(patchRes.status, 200);
    assert.deepEqual(patchRes.body.template.variables, ["user_name", "tier_level"]);
    assert.equal(patchRes.body.template.action_url, "https://amirbtc.com/promo");
    assert.equal(patchRes.body.template.body_fa, "متن به‌روزرسانی شده");
    assert.equal(patchRes.body.template.message, "متن به‌روزرسانی شده");
    assert.equal(patchRes.body.template.is_active, false);
    assert.equal(patchRes.body.template.title_en, "Special Launch");

    // 5. Key rename conflict returns 409
    const conflictRes = await env.req("PUT", `/api/admin/notifications/templates/${t2.id}`, {
      userId: BROADCAST_ADMIN_ID,
      body: { key: "wheel_bonus_ui" },
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.code, "TEMPLATE_KEY_CONFLICT");

    // 6. List includes created templates
    const listRes = await env.req("GET", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.templates.some((t) => t.key === "promo_launch" && t.title === "اعلامیه جدید"));
    assert.equal(listRes.body.total, listRes.body.templates.length);

    // 7. Delete template + verify 404 on second delete
    const delRes = await env.req("DELETE", `/api/admin/notifications/templates/${t2.id}`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.deleted_id, t2.id);

    const delAgain = await env.req("DELETE", `/api/admin/notifications/templates/${t2.id}`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(delAgain.status, 404);
    assert.equal(delAgain.body.code, "TEMPLATE_NOT_FOUND");

    // 8. Verify Audit Logs recorded with verified admin IDs (never "unknown")
    const logs = await env.rawDb.all(
      `SELECT admin_id, action, target_type, target_id, ip FROM admin_logs WHERE target_type = 'notification_template' ORDER BY id ASC`
    );
    assert.equal(logs.length, 5);
    assert.deepEqual(
      logs.map((l) => [l.admin_id, l.action]),
      [
        [NOTIF_MANAGE_ADMIN_ID, "notification_template_create"],
        [BROADCAST_ADMIN_ID, "notification_template_create"],
        [BROADCAST_ADMIN_ID, "notification_template_upsert_update"],
        [NOTIF_SEND_ADMIN_ID, "notification_template_update"],
        [BROADCAST_ADMIN_ID, "notification_template_delete"],
      ]
    );
    for (const log of logs) {
      assert.equal(log.ip, null, "Untrusted client IP headers must never be persisted in admin_logs.ip");
    }
  });
});

// ============================================================================
// 4. RISK-1 Reserved Flags, Channel Separation & Outbox (Zero Direct Bot API)
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: RISK-1, Channel Separation & Outbox", () => {
  it("strips force_channel and target_all_users from metadata (object AND JSON string) and never honors them at delivery", async () => {
    const env = await setupEnvironment();

    // User 1: joined channel, ch_announcements='both'
    await env.seedUser("400001", { channelJoined: 1, chAnnouncements: "both" });
    // User 2: joined channel, opted out (ch_announcements='none')
    await env.seedUser("400002", { channelJoined: 1, chAnnouncements: "none" });
    // User 3: NOT joined channel (channel_joined=0), ch_announcements='both'
    await env.seedUser("400003", { channelJoined: 0, chAnnouncements: "both" });

    // A) Object metadata with reserved keys
    const callerMeta = {
      force_channel: true,
      target_all_users: true,
      nested: { force_channel: true, keep: "yes" },
      campaign_tag: "spring",
    };
    const resObj = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "Object Meta Broadcast",
        message: "Hello eligible users",
        category: "announcement",
        channel: "both",
        metadata: callerMeta,
      },
    });
    assert.equal(resObj.status, 201);
    // Caller object must not be mutated
    assert.equal(callerMeta.force_channel, true);
    assert.equal(callerMeta.target_all_users, true);
    // Persisted metadata must NOT contain reserved flags
    assert.equal("force_channel" in resObj.body.broadcast.metadata, false);
    assert.equal("target_all_users" in resObj.body.broadcast.metadata, false);
    assert.equal("force_channel" in resObj.body.broadcast.metadata.nested, false);
    assert.equal(resObj.body.broadcast.metadata.campaign_tag, "spring");
    assert.equal(resObj.body.broadcast.metadata.nested.keep, "yes");

    // Only User 400001 should receive (400002 opted out, 400003 not channel_joined)
    assert.equal(resObj.body.delivered, 1);
    assert.equal(resObj.body.skipped_by_pref, 1);
    assert.equal(resObj.body.mini_app_inserted, 1);
    assert.equal(resObj.body.telegram_queued, 1);
    assert.equal(env.getBotApiSendCalls(), 0, "Direct Bot API sendMessage MUST NEVER be called in RPC");

    // B) JSON string metadata with reserved keys
    const resStr = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "String Meta Broadcast",
        message: "Hello string meta",
        category: "announcement",
        channel: "mini_app",
        scheduled_at: env.getNowSec() + 3600,
        metadata: JSON.stringify({
          force_channel: true,
          target_all_users: true,
          source: "admin_ui",
        }),
      },
    });
    assert.equal(resStr.status, 201);
    assert.equal(resStr.body.broadcast.status, "scheduled");
    assert.equal(resStr.body.scheduled, true);
    assert.equal("force_channel" in resStr.body.broadcast.metadata, false);
    assert.equal("target_all_users" in resStr.body.broadcast.metadata, false);
    assert.equal(resStr.body.broadcast.metadata.source, "admin_ui");

    // C) Defense-in-depth: even if reserved flags exist directly in DB row, delivery ignores them
    await env.rawDb.run(
      `UPDATE notification_broadcasts
       SET metadata = :meta
       WHERE id = :id`,
      {
        ":meta": JSON.stringify({ force_channel: true, target_all_users: true, safe: 1 }),
        ":id": resStr.body.broadcast.id,
      }
    );
    const sendScheduled = await env.req(
      "POST",
      `/api/admin/notifications/broadcasts/${resStr.body.broadcast.id}/send`,
      { userId: BROADCAST_ADMIN_ID }
    );
    assert.equal(sendScheduled.status, 200);
    assert.equal(sendScheduled.body.delivered, 1);
    const notifForOptOut = await env.rawDb.get(
      `SELECT id FROM notifications WHERE user_id IN ('400002', '400003')`
    );
    assert.equal(notifForOptOut, null);
  });

  it("strictly separates mini_app notifications from telegram notification_queue Outbox with deterministic bc_{id}_{uid} IDs", async () => {
    const env = await setupEnvironment();
    await env.seedUser("410001", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("410002", { channelJoined: 1, chAnnouncements: "mini_app" });
    await env.seedUser("410003", { channelJoined: 1, chAnnouncements: "telegram" });

    // 1. Mini App ONLY broadcast
    const resMini = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "MiniApp Only",
        message: "In-app message",
        category: "announcement",
        channel: "mini_app",
      },
    });
    assert.equal(resMini.status, 201);
    const bcMiniId = resMini.body.broadcastId;
    assert.equal(resMini.body.mini_app_inserted, 2); // 410001 + 410002
    assert.equal(resMini.body.telegram_queued, 0);
    assert.equal(resMini.body.skipped_by_pref, 1); // 410003 prefers telegram only

    const miniNotifs = await env.rawDb.all(
      `SELECT id, user_id, channel FROM notifications WHERE id LIKE :pat ORDER BY user_id ASC`,
      { ":pat": `bc_${bcMiniId}_%` }
    );
    assert.deepEqual(
      miniNotifs.map((r) => [r.id, r.user_id, r.channel]),
      [
        [`bc_${bcMiniId}_410001`, "410001", "mini_app"],
        [`bc_${bcMiniId}_410002`, "410002", "mini_app"],
      ]
    );
    const miniQueue = await env.rawDb.all(
      `SELECT id FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `bc_${bcMiniId}_%` }
    );
    assert.equal(miniQueue.length, 0);

    // 2. Telegram ONLY broadcast -> Outbox queue only, 0 in notifications, 0 direct Bot API calls
    const resTg = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "Telegram Only",
        message: "Outbox message",
        category: "announcement",
        channel: "telegram",
      },
    });
    assert.equal(resTg.status, 201);
    const bcTgId = resTg.body.broadcastId;
    assert.equal(resTg.body.mini_app_inserted, 0);
    assert.equal(resTg.body.telegram_queued, 2); // 410001 + 410003
    assert.equal(resTg.body.skipped_by_pref, 1); // 410002 prefers mini_app only
    assert.equal(env.getBotApiSendCalls(), 0);
    assert.equal(env.getExternalFetchCalls(), 0);

    const tgNotifs = await env.rawDb.all(
      `SELECT id FROM notifications WHERE id LIKE :pat`,
      { ":pat": `bc_${bcTgId}_%` }
    );
    assert.equal(tgNotifs.length, 0);

    const tgQueue = await env.rawDb.all(
      `SELECT notification_id, user_id, channel, status FROM notification_queue WHERE notification_id LIKE :pat ORDER BY user_id ASC`,
      { ":pat": `bc_${bcTgId}_%` }
    );
    assert.deepEqual(
      tgQueue.map((r) => [r.notification_id, r.user_id, r.channel, r.status]),
      [
        [`bc_${bcTgId}_410001`, "410001", "telegram", "pending"],
        [`bc_${bcTgId}_410003`, "410003", "telegram", "pending"],
      ]
    );
  });
});

// ============================================================================
// 5. Bounded Batching, Checkpoint Resume, Idempotency, CAS & Stale Claim
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: Batching, Checkpoint, Idempotency, CAS & Concurrency", () => {
  it("processes bounded V8 batches with checkpoint resume across multiple calls without duplicates", async () => {
    const env = await setupEnvironment();
    for (let i = 1; i <= 12; i++) {
      const uid = String(500000 + i);
      await env.seedUser(uid, { channelJoined: 1, chAnnouncements: "both" });
    }

    // Invocation 1: max_users=5, batch_size=3 -> delivers 5, returns sending + has_more=true
    const run1 = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "Batched Broadcast",
        message: "Chunked delivery",
        category: "announcement",
        channel: "both",
        batch_size: 3,
        max_users: 5,
      },
    });
    assert.equal(run1.status, 201);
    const bcId = run1.body.broadcastId;
    assert.equal(run1.body.broadcast_status, "sending");
    assert.equal(run1.body.has_more, true);
    assert.equal(run1.body.processed, 5);
    assert.equal(run1.body.delivered, 5);
    assert.equal(run1.body.last_processed_user_id, "500005");
    assert.equal(run1.body.broadcast.claimed_at, null);

    // Invocation 2: resume next 5 users (500006..500010)
    const run2 = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: NOTIF_SEND_ADMIN_ID,
      body: { max_users: 5 },
    });
    assert.equal(run2.status, 200);
    assert.equal(run2.body.broadcast_status, "sending");
    assert.equal(run2.body.has_more, true);
    assert.equal(run2.body.processed, 5);
    assert.equal(run2.body.delivered, 5);
    assert.equal(run2.body.last_processed_user_id, "500010");

    // Invocation 3: finish remaining 2 users (500011..500012)
    const run3 = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: NOTIF_SEND_ADMIN_ID,
      body: { max_users: 5 },
    });
    assert.equal(run3.status, 200);
    assert.equal(run3.body.broadcast_status, "sent");
    assert.equal(run3.body.has_more, false);
    assert.equal(run3.body.processed, 2);
    assert.equal(run3.body.delivered, 2);
    assert.equal(run3.body.last_processed_user_id, "500012");
    assert.equal(run3.body.broadcast.total_sent, 12);
    assert.equal(run3.body.broadcast.total_delivered, 12);
    assert.ok(run3.body.broadcast.sent_at);

    // Invocation 4 on completed broadcast: idempotent no-op
    const run4 = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(run4.status, 200);
    assert.equal(run4.body.already_sent, true);
    assert.equal(run4.body.delivered, 0);

    // Verify exact 12 notifications and 12 queue rows with zero duplicates
    const notifCnt = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM notifications WHERE id LIKE :pat`,
      { ":pat": `bc_${bcId}_%` }
    );
    const queueCnt = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `bc_${bcId}_%` }
    );
    assert.equal(Number(notifCnt.cnt), 12);
    assert.equal(Number(queueCnt.cnt), 12);

    // Forced replay from scratch (reset status='pending', checkpoint=NULL) -> INSERT OR IGNORE
    // guarantees zero duplicate rows and reports deduplicated=12, delivered=0!
    await env.rawDb.run(
      `UPDATE notification_broadcasts SET status = 'pending', last_processed_user_id = NULL WHERE id = :id`,
      { ":id": bcId }
    );
    const replay = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.delivered, 0);
    assert.equal(replay.body.deduplicated, 12);
    assert.equal(replay.body.broadcast_status, "sent");

    const notifCntAfter = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM notifications WHERE id LIKE :pat`,
      { ":pat": `bc_${bcId}_%` }
    );
    assert.equal(Number(notifCntAfter.cnt), 12);
  });

  it("enforces CAS against active concurrent sends and recovers expired stale claims", async () => {
    const env = await setupEnvironment();
    await env.seedUser("510001", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("510002", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("510003", { channelJoined: 1, chAnnouncements: "both" });

    // Create scheduled broadcast
    const created = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "CAS Broadcast",
        message: "Testing concurrency",
        channel: "both",
        scheduled_at: env.getNowSec() + 600,
      },
    });
    const bcId = created.body.broadcastId;

    // Simulate active in-flight worker (status='sending', claimed_at = now - 30s, checkpoint = 510001)
    const nowSec = env.getNowSec();
    await env.rawDb.run(
      `UPDATE notification_broadcasts
       SET status = 'sending', claimed_at = :claimedAt, last_processed_user_id = '510001',
           total_sent = 1, total_delivered = 1
       WHERE id = :id`,
      { ":claimedAt": nowSec - 30, ":id": bcId }
    );

    // Concurrent attempt during active lease MUST fail with 409 BROADCAST_ALREADY_SENDING
    const concurrentRes = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(concurrentRes.status, 409);
    assert.equal(concurrentRes.body.code, "BROADCAST_ALREADY_SENDING");

    // Advance clock past stale TTL (300s -> now + 305s) -> stale claim recovery succeeds
    env.setNowMs(DEFAULT_NOW_MS + 305 * 1000);
    const staleRecoveryRes = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(staleRecoveryRes.status, 200);
    assert.equal(staleRecoveryRes.body.stale_recovery, true);
    assert.equal(staleRecoveryRes.body.broadcast_status, "sent");
    // Only remaining users 510002 & 510003 processed
    assert.equal(staleRecoveryRes.body.processed, 2);
    assert.equal(staleRecoveryRes.body.delivered, 2);
    assert.equal(staleRecoveryRes.body.broadcast.total_delivered, 3);
  });

  it("prevents concurrent double-claim via Promise.all race (exactly one wins CAS rowsAffected === 1)", async () => {
    const env = await setupEnvironment();
    await env.seedUser("520001", { channelJoined: 1, chAnnouncements: "mini_app" });

    const created = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "Race Broadcast",
        message: "Only one winner",
        channel: "mini_app",
        scheduled_at: env.getNowSec() + 600,
      },
    });
    const bcId = created.body.broadcastId;

    // Wrap rawDb behind createPrivilegedGateway with a brief async yield right after CAS UPDATE
    // to force true async interleaving while preserving frozen PublicDbProxy invariants
    const secBoundaryMod = await import("../tgcloud/lib/security-boundary.js");
    const delayedRawDb = {
      ...env.rawDb,
      async run(sql, params) {
        const res = await env.rawDb.run(sql, params);
        if (String(sql).includes("SET status = 'sending'") && Number(res.rowsAffected) === 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return res;
      },
    };
    const delayedPublicDb = secBoundaryMod.createPrivilegedGateway(delayedRawDb).getPublicDb();

    const makeCtx = () => ({
      db: delayedPublicDb,
      isAdmin: true,
      user: { id: BROADCAST_ADMIN_ID },
      admin: { isAdmin: true, isSuperAdmin: false, role: "admin", permissions: ["broadcast"] },
      query: {},
      headers: { "x-forwarded-for": "198.51.100.10" },
      body: {},
      nowMs: DEFAULT_NOW_MS,
      json: (payload, status = 200) => ({ status, body: payload }),
    });

    const [r1, r2] = await Promise.all([
      env.app.adminNotificationPlatformHandlers.handleProcessBroadcast(makeCtx(), String(bcId)),
      env.app.adminNotificationPlatformHandlers.handleProcessBroadcast(makeCtx(), String(bcId)),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    assert.equal(loser.body.code, "BROADCAST_ALREADY_SENDING");
  });
});

// ============================================================================
// 6. R33 Writer Fencing (deleted_users, claim:acct_del) & ledger_maintenance_lock
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: R33 Fencing & Maintenance Lock", () => {
  it("excludes deleted_users and active claim:acct_del:<uid> accounts, while allowing expired claims", async () => {
    const env = await setupEnvironment();
    const nowSec = env.getNowSec();

    await env.seedUser("600001", { channelJoined: 1, chAnnouncements: "both" }); // eligible
    await env.seedUser("600002", { channelJoined: 1, chAnnouncements: "both" }); // in deleted_users
    await env.seedUser("600003", { channelJoined: 1, chAnnouncements: "both" }); // active claim:acct_del (LOCKED)
    await env.seedUser("600004", { channelJoined: 1, chAnnouncements: "both" }); // active claim:acct_del (PENDING + future lease)
    await env.seedUser("600005", { channelJoined: 1, chAnnouncements: "both" }); // expired claim:acct_del -> eligible

    await env.rawDb.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
       VALUES ('600002', :now, :cd)`,
      { ":now": nowSec, ":cd": nowSec + 86400 }
    );
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES ('claim:acct_del:600003', 'LOCKED', :sec, :now)`,
      { ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 600 }), ":now": nowSec }
    );
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES ('claim:acct_del:600004', 'ACTIVE', :sec, :now)`,
      { ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 600 }), ":now": nowSec }
    );
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES ('claim:acct_del:600005', 'LOCKED', :sec, :now)`,
      { ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec - 10 }), ":now": nowSec }
    );

    const res = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "R33 Fenced Broadcast",
        message: "Only active non-deleted users",
        channel: "both",
        target_type: "users",
        target_value: { user_ids: ["600001", "600002", "600003", "600004", "600005"] },
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.delivered, 2);

    const reachedNotifUsers = (
      await env.rawDb.all(`SELECT user_id FROM notifications ORDER BY user_id ASC`)
    ).map((r) => r.user_id);
    const reachedQueueUsers = (
      await env.rawDb.all(`SELECT user_id FROM notification_queue ORDER BY user_id ASC`)
    ).map((r) => r.user_id);

    assert.deepEqual(reachedNotifUsers, ["600001", "600005"]);
    assert.deepEqual(reachedQueueUsers, ["600001", "600005"]);
  });

  it("blocks all mutating writes with 503 LEDGER_MAINTENANCE_LOCKED when ledger_maintenance_lock is active", async () => {
    const env = await setupEnvironment();
    const nowSec = env.getNowSec();
    await env.seedUser("610001", { channelJoined: 1, chAnnouncements: "both" });

    // Create a template & scheduled broadcast before lock
    const tpl = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: { key: "maint_tpl", title: "Before", message: "Body" },
    });
    const bc = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: { title: "Before Lock", message: "Scheduled", scheduled_at: nowSec + 3600 },
    });

    // Activate ledger_maintenance_lock
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, :now)`,
      { ":sec": JSON.stringify({ expires_at: nowSec + 600 }), ":now": nowSec }
    );

    const blockedOps = [
      await env.req("POST", "/api/admin/notifications/templates", {
        userId: BROADCAST_ADMIN_ID,
        body: { key: "blocked_tpl", title: "X", message: "Y" },
      }),
      await env.req("PUT", `/api/admin/notifications/templates/${tpl.body.template.id}`, {
        userId: BROADCAST_ADMIN_ID,
        body: { title: "Blocked Update" },
      }),
      await env.req("DELETE", `/api/admin/notifications/templates/${tpl.body.template.id}`, {
        userId: BROADCAST_ADMIN_ID,
      }),
      await env.req("POST", "/api/admin/notifications/broadcasts", {
        userId: BROADCAST_ADMIN_ID,
        body: { title: "Blocked BC", message: "Msg" },
      }),
      await env.req("POST", `/api/admin/notifications/broadcasts/${bc.body.broadcastId}/send`, {
        userId: BROADCAST_ADMIN_ID,
      }),
    ];

    for (const r of blockedOps) {
      assert.equal(r.status, 503);
      assert.equal(r.body.code, "LEDGER_MAINTENANCE_LOCKED");
      assert.equal(r.body.fenced, true);
    }

    // Read endpoints still succeed during maintenance lock
    const readRes = await env.req("GET", "/api/admin/notifications/analytics", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(readRes.status, 200);

    // Expire lock -> send succeeds cleanly
    await env.rawDb.run(
      `UPDATE app_content SET sections = :sec WHERE id = 'ledger_maintenance_lock'`,
      { ":sec": JSON.stringify({ expires_at: nowSec - 1 }) }
    );
    const afterUnlock = await env.req(
      "POST",
      `/api/admin/notifications/broadcasts/${bc.body.broadcastId}/send`,
      { userId: BROADCAST_ADMIN_ID }
    );
    assert.equal(afterUnlock.status, 200);
    assert.equal(afterUnlock.body.delivered, 1);
  });
});

// ============================================================================
// 7. Analytics (Asia/Tehran Boundaries, deleted_at IS NULL, Queue Statuses)
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: Analytics (Asia/Tehran & Queue Breakdown)", () => {
  it("computes Asia/Tehran today boundaries, excludes deleted_at IS NOT NULL, and separates all 6 queue statuses", async () => {
    // 2026-08-15T20:30:05Z === 2026-08-16 00:00:05 Asia/Tehran
    // Tehran today starts at 2026-08-15T20:30:00Z (epoch = nowSec - 5)
    const env = await setupEnvironment(DEFAULT_NOW_MS);
    const nowSec = env.getNowSec();
    const tehranMidnightSec = nowSec - 5;

    await env.seedUser("700001", { channelJoined: 1 });

    // 1. Today in Tehran (2026-08-15T20:30:02Z = 00:00:02 Tehran), unread, announcement/high/both
    await env.rawDb.run(
      `INSERT INTO notifications (id, user_id, type, title, message, read_status, created_at, deleted_at, priority, category, channel, status)
       VALUES ('n_today_1', '700001', 'broadcast', 'T1', 'M1', 0, :ts, NULL, 'high', 'announcement', 'both', 'delivered')`,
      { ":ts": tehranMidnightSec + 2 }
    );
    // 2. Yesterday in Tehran (2026-08-15T20:29:59Z = 23:59:59 Tehran — same UTC date, PREVIOUS Tehran day!), read, market/medium/mini_app
    await env.rawDb.run(
      `INSERT INTO notifications (id, user_id, type, title, message, read_status, created_at, deleted_at, priority, category, channel, status)
       VALUES ('n_prev_tehran_day', '700001', 'broadcast', 'T2', 'M2', 1, :ts, NULL, 'medium', 'market', 'mini_app', 'delivered')`,
      { ":ts": tehranMidnightSec - 1 }
    );
    // 3. Soft-deleted today -> MUST be excluded from ALL analytics counts!
    await env.rawDb.run(
      `INSERT INTO notifications (id, user_id, type, title, message, read_status, created_at, deleted_at, priority, category, channel, status)
       VALUES ('n_deleted_today', '700001', 'broadcast', 'Del', 'Del', 0, :ts, :ts, 'critical', 'security', 'telegram', 'delivered')`,
      { ":ts": tehranMidnightSec + 3 }
    );
    // 4. 10 days ago (inside 30d, outside 7d & 24h)
    await env.rawDb.run(
      `INSERT INTO notifications (id, user_id, type, title, message, read_status, created_at, deleted_at, priority, category, channel, status)
       VALUES ('n_10d_ago', '700001', 'broadcast', 'Old', 'Old', 0, :ts, NULL, 'low', 'news', 'telegram', 'delivered')`,
      { ":ts": nowSec - 10 * 86400 }
    );

    // Seed all 6 mutually-exclusive notification_queue statuses
    const queueSeeds = [
      ["q_pend_1", "pending", 0, 3, null],
      ["q_pend_2", "pending", 1, 3, "retry later"],
      ["q_proc_1", "processing", 1, 3, null],
      ["q_sent_1", "sent", 1, 3, null],
      ["q_sent_2", "processed", 1, 3, null],
      ["q_fail_1", "failed", 1, 3, "HTTP 500"],
      ["q_dlq_1", "failed", 3, 3, "HTTP 502 exhausted"],
      ["q_dlq_2", "dead_letter", 3, 3, "explicit dlq"],
      ["q_amb_1", "failed", 1, 3, "AMBIGUOUS_DELIVERY_OUTCOME: timeout after dispatch"],
      ["q_amb_2", "ambiguous", 1, 3, "ambiguous status"],
    ];
    for (const [nid, st, att, maxA, err] of queueSeeds) {
      await env.rawDb.run(
        `INSERT INTO notification_queue (notification_id, user_id, channel, priority, status, attempts, max_attempts, payload, error, created_at)
         VALUES (:nid, '700001', 'telegram', 'medium', :st, :att, :maxA, '{}', :err, :now)`,
        { ":nid": nid, ":st": st, ":att": att, ":maxA": maxA, ":err": err, ":now": nowSec }
      );
    }

    // Check 7d range
    const res7d = await env.req("GET", "/api/admin/notifications/analytics?range=7d", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(res7d.status, 200);
    const a7 = res7d.body.analytics;
    assert.equal(a7.range, "7d");
    assert.equal(a7.timezone, "Asia/Tehran");
    assert.equal(a7.today_date_tehran, "2026-08-16");
    assert.equal(a7.today_start_sec, tehranMidnightSec);
    assert.equal(a7.total_sent, 2, "Must exclude n_deleted_today and n_10d_ago");
    assert.equal(a7.total_unread, 1, "Only n_today_1 is unread and non-deleted in 7d");
    assert.equal(a7.today_count, 1, "n_prev_tehran_day (23:59:59 Tehran) must NOT count as today");
    assert.deepEqual(a7.queue, {
      pending: 2,
      processing: 1,
      sent: 2,
      failed: 1,
      dead_letter: 2,
      ambiguous: 2,
      total: 10,
    });

    // Check 30d range (includes n_10d_ago -> total_sent=3, total_unread=2)
    const res30d = await env.req("GET", "/api/admin/notifications/analytics?range=30d", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(res30d.status, 200);
    assert.equal(res30d.body.analytics.total_sent, 3);
    assert.equal(res30d.body.analytics.total_unread, 2);

    // Check 24h range
    const res24h = await env.req("GET", "/api/admin/notifications/analytics?range=24h", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(res24h.status, 200);
    assert.equal(res24h.body.analytics.total_sent, 2);

    // Invalid range rejected with 422
    const resBad = await env.req("GET", "/api/admin/notifications/analytics?range=999d", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(resBad.status, 422);
    assert.equal(resBad.body.code, "INVALID_RANGE");
  });
});

// ============================================================================
// 8. Input Validation, SSRF URL Guards, Malicious Metadata & Broadcast Listing
// ============================================================================

describe("Batch 2D-3 — Notification Platform Admin: Strict Input, URL & Metadata Validation", () => {
  it("rejects malformed IDs, XSS, SSRF action_url, malicious metadata, and invalid pagination/limits", async () => {
    const env = await setupEnvironment();

    // Malformed IDs -> 400
    for (const badId of ["abc", "0", "-7"]) {
      const u = await env.req("PUT", `/api/admin/notifications/templates/${badId}`, {
        userId: BROADCAST_ADMIN_ID,
        body: { title: "X" },
      });
      assert.equal(u.status, 400);
      assert.equal(u.body.code, "INVALID_TEMPLATE_ID");

      const d = await env.req("DELETE", `/api/admin/notifications/templates/${badId}`, {
        userId: BROADCAST_ADMIN_ID,
      });
      assert.equal(d.status, 400);

      const s = await env.req("POST", `/api/admin/notifications/broadcasts/${badId}/send`, {
        userId: BROADCAST_ADMIN_ID,
      });
      assert.equal(s.status, 400);
      assert.equal(s.body.code, "INVALID_BROADCAST_ID");
    }

    // SSRF & unsafe action_url values -> 422
    const unsafeUrls = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://amirbtc.com/insecure",
      "//evil.example.com/phish",
      "/../../etc/passwd",
      "https://127.0.0.1/admin",
      "https://localhost/internal",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/secret",
      "https://10.0.0.5/private",
    ];
    for (const badUrl of unsafeUrls) {
      const r = await env.req("POST", "/api/admin/notifications/templates", {
        userId: BROADCAST_ADMIN_ID,
        body: { key: "url_check", title: "T", message: "M", action_url: badUrl },
      });
      assert.equal(r.status, 422, `Unsafe action_url must be rejected: ${badUrl}`);
    }

    // XSS in template/broadcast & invalid variables -> 422
    const xssTpl = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: { key: "xss_tpl", title: "<script>alert(1)</script>", message: "ok" },
    });
    assert.equal(xssTpl.status, 422);

    const badVars = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: { key: "bad_vars", title: "T", message: "M", variables: ["good", "bad var!"] },
    });
    assert.equal(badVars.status, 422);

    // Malicious metadata: prototype pollution, unparseable string, oversized, deep nesting
    const badMetaPayloads = [
      '{"__proto__":{"polluted":true}}',
      '{"constructor":{"polluted":true}}',
      "{not valid json",
      { bad: "<script>evil()</script>" },
      { huge: "a".repeat(17000) },
      { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: 1 } } } } } } } } } },
    ];
    for (const badMeta of badMetaPayloads) {
      const r = await env.req("POST", "/api/admin/notifications/broadcasts", {
        userId: BROADCAST_ADMIN_ID,
        body: { title: "Valid", message: "Valid body", metadata: badMeta },
      });
      assert.equal(r.status, 422, "Malicious/invalid metadata must be rejected");
    }

    // Batch ceiling enforcement & invalid max_users (zero orphaned broadcasts created!)
    const overBatch = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: { title: "OverBatch", message: "Body", batch_size: 51 },
    });
    assert.equal(overBatch.status, 422);

    const overMaxUsers = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: { title: "OverMaxUsers", message: "Body", max_users: 500 },
    });
    assert.equal(overMaxUsers.status, 422);

    // Confirm zero orphaned rows persisted from rejected requests
    const listRes = await env.req("GET", "/api/admin/notifications/broadcasts?limit=10&offset=0", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.total, 0);

    // Invalid pagination params -> 422
    const badLimit = await env.req("GET", "/api/admin/notifications/broadcasts?limit=500", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(badLimit.status, 422);

    const badStatus = await env.req("GET", "/api/admin/notifications/broadcasts?status=unknown_st", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(badStatus.status, 422);

    // Verify legacy /api/admin/broadcasts (table `broadcasts`) remains completely unaffected
    const legacyList = await env.req("GET", "/api/admin/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(legacyList.status, 200);
    assert.equal(legacyList.body.status, "success");
  });
});

// ============================================================================
// 9. Post-Audit Security & Data-Integrity Fixes (H-1, H-2, M-1, M-2, M-3)
// ============================================================================

describe("Batch 2D-3 — Post-Audit Remediations: H-1, H-2, M-1, M-2, M-3", () => {
  it("H-1: detects partial channel failure on channel='both', preserves checkpoint before failed user, and recovers missing channel on retry without duplicates", async () => {
    const env = await setupEnvironment();
    await env.seedUser("800001", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("800002", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("800003", { channelJoined: 1, chAnnouncements: "both" });

    const created = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "H1 Partial Failure BC",
        message: "Testing channel=both partial failure",
        category: "announcement",
        channel: "both",
        scheduled_at: env.getNowSec() + 600,
      },
    });
    assert.equal(created.status, 201);
    const bcId = created.body.broadcastId;

    // Wrap rawDb so notification_queue INSERT throws for user 800002 on first attempt
    // AFTER notifications INSERT for 800002 has already succeeded
    const secBoundaryMod = await import("../tgcloud/lib/security-boundary.js");
    let failQueueFor800002 = true;
    const flakyRawDb = {
      ...env.rawDb,
      async run(sql, params) {
        if (
          failQueueFor800002 &&
          String(sql).includes("INSERT OR IGNORE INTO notification_queue") &&
          params &&
          params[":uid"] === "800002"
        ) {
          throw new Error("Simulated transient notification_queue failure for 800002");
        }
        return await env.rawDb.run(sql, params);
      },
    };
    const flakyPublicDb = secBoundaryMod.createPrivilegedGateway(flakyRawDb).getPublicDb();

    const makeCtx = () => ({
      db: flakyPublicDb,
      isAdmin: true,
      user: { id: BROADCAST_ADMIN_ID },
      admin: { isAdmin: true, isSuperAdmin: false, role: "admin", permissions: ["broadcast"] },
      query: {},
      headers: { "cf-connecting-ip": "198.51.100.55" },
      body: {},
      nowMs: DEFAULT_NOW_MS,
      json: (payload, status = 200) => ({ status, body: payload }),
    });

    const run1 = await env.app.adminNotificationPlatformHandlers.handleProcessBroadcast(
      makeCtx(),
      String(bcId)
    );
    assert.equal(run1.status, 200);
    assert.equal(run1.body.status, "error");
    assert.equal(run1.body.code, "BROADCAST_PARTIAL_FAILURE");
    assert.equal(run1.body.broadcast_status, "failed");
    assert.equal(run1.body.partial_failure, true);
    assert.equal(run1.body.failed, 1);
    // Only 800001 completed both channels; 800002 must NOT be counted as delivered
    assert.equal(run1.body.delivered, 1);
    assert.equal(run1.body.processed, 1);
    assert.equal(run1.body.mini_app_inserted, 2); // 800001 + 800002
    assert.equal(run1.body.telegram_queued, 1); // 800001 only
    assert.equal(run1.body.last_processed_user_id, "800001");
    assert.deepEqual(run1.body.channel_results, {
      mini_app: { delivered: 2, deduplicated: 0, fenced: 0, failed: 0 },
      telegram: { delivered: 1, deduplicated: 0, fenced: 0, failed: 1 },
    });

    // Clear transient fault and retry via /send -> resumes from 800001 (processes 800002 & 800003)
    failQueueFor800002 = false;
    const run2 = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(run2.status, 200);
    assert.equal(run2.body.status, "success");
    assert.equal(run2.body.broadcast_status, "sent");
    assert.equal(run2.body.partial_failure, false);
    assert.equal(run2.body.failed, 0);
    assert.equal(run2.body.processed, 2); // 800002 + 800003
    assert.equal(run2.body.delivered, 2);
    assert.equal(run2.body.mini_app_inserted, 1); // 800003 only (800002 deduplicated)
    assert.equal(run2.body.telegram_queued, 2); // 800002 recovered + 800003
    assert.equal(run2.body.deduplicated, 1);
    assert.equal(run2.body.last_processed_user_id, "800003");

    const totalNotifs = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM notifications WHERE id LIKE :pat`,
      { ":pat": `bc_${bcId}_%` }
    );
    const totalQueue = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `bc_${bcId}_%` }
    );
    assert.equal(Number(totalNotifs.cnt), 3);
    assert.equal(Number(totalQueue.cnt), 3);
  });

  it("H-2: halts mid-batch when ledger_maintenance_lock activates without advancing checkpoint past fenced users, then resumes cleanly after unlock", async () => {
    const env = await setupEnvironment();
    const nowSec = env.getNowSec();
    await env.seedUser("810001", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("810002", { channelJoined: 1, chAnnouncements: "both" });
    await env.seedUser("810003", { channelJoined: 1, chAnnouncements: "both" });

    const created = await env.req("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title: "H2 Mid-Batch Maintenance Lock",
        message: "No user may be skipped when maintenance lock triggers mid-batch",
        category: "announcement",
        channel: "both",
        batch_size: 5,
        scheduled_at: nowSec + 600,
      },
    });
    assert.equal(created.status, 201);
    const bcId = created.body.broadcastId;

    // Activate ledger_maintenance_lock right after user 810001's notification_queue insert completes
    const secBoundaryMod = await import("../tgcloud/lib/security-boundary.js");
    let lockInjected = false;
    const midLockRawDb = {
      ...env.rawDb,
      async run(sql, params) {
        const res = await env.rawDb.run(sql, params);
        if (
          !lockInjected &&
          String(sql).includes("INSERT OR IGNORE INTO notification_queue") &&
          params &&
          params[":uid"] === "810001"
        ) {
          lockInjected = true;
          await env.rawDb.run(
            `INSERT INTO app_content (id, title, sections, updated_at)
             VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, :now)`,
            { ":sec": JSON.stringify({ expires_at: nowSec + 600 }), ":now": nowSec }
          );
        }
        return res;
      },
    };
    const midLockPublicDb = secBoundaryMod.createPrivilegedGateway(midLockRawDb).getPublicDb();

    const makeCtx = () => ({
      db: midLockPublicDb,
      isAdmin: true,
      user: { id: BROADCAST_ADMIN_ID },
      admin: { isAdmin: true, isSuperAdmin: false, role: "admin", permissions: ["broadcast"] },
      query: {},
      headers: { "cf-connecting-ip": "198.51.100.56" },
      body: {},
      nowMs: DEFAULT_NOW_MS,
      json: (payload, status = 200) => ({ status, body: payload }),
    });

    const interrupted = await env.app.adminNotificationPlatformHandlers.handleProcessBroadcast(
      makeCtx(),
      String(bcId)
    );
    assert.equal(interrupted.status, 503);
    assert.equal(interrupted.body.code, "LEDGER_MAINTENANCE_LOCKED");
    assert.equal(interrupted.body.fenced, true);
    assert.equal(interrupted.body.maintenance_interrupted, true);
    assert.equal(interrupted.body.broadcast_status, "sending");
    assert.equal(interrupted.body.delivered, 1);
    assert.equal(interrupted.body.processed, 1);
    // Checkpoint MUST stop at 810001 and NEVER skip 810002 or 810003!
    assert.equal(interrupted.body.last_processed_user_id, "810001");
    assert.equal(interrupted.body.broadcast.last_processed_user_id, "810001");
    assert.equal(interrupted.body.broadcast.claimed_at, null);

    // Expire maintenance lock and resume via /send
    await env.rawDb.run(
      `UPDATE app_content SET sections = :sec WHERE id = 'ledger_maintenance_lock'`,
      { ":sec": JSON.stringify({ expires_at: nowSec - 1 }) }
    );

    const resumed = await env.req("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: BROADCAST_ADMIN_ID,
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.broadcast_status, "sent");
    assert.equal(resumed.body.processed, 2); // 810002 + 810003
    assert.equal(resumed.body.delivered, 2);
    assert.equal(resumed.body.last_processed_user_id, "810003");
    assert.equal(resumed.body.broadcast.total_delivered, 3);

    const deliveredUsers = (
      await env.rawDb.all(
        `SELECT user_id FROM notifications WHERE id LIKE :pat ORDER BY user_id ASC`,
        { ":pat": `bc_${bcId}_%` }
      )
    ).map((r) => r.user_id);
    assert.deepEqual(deliveredUsers, ["810001", "810002", "810003"]);
  });

  it("M-1: fails closed with 403 ADMIN_PERMISSION_DENIED on all 8 handlers when ctx.admin and permission metadata are absent", async () => {
    const env = await setupEnvironment();
    const h = env.app.adminNotificationPlatformHandlers;

    const ctxWithoutAdminObj = {
      db: env.app.publicDb,
      isAdmin: true,
      user: { id: SUPER_ADMIN_ID },
      // No ctx.admin, no ctx.hasPermission, no ctx.adminPermissions, no ctx.adminRole
      query: {},
      headers: {},
      body: { key: "m1_probe", title: "T", message: "M" },
      json: (payload, status = 200) => ({ status, body: payload }),
    };

    const directCalls = [
      () => h.handleAdminAnalytics(ctxWithoutAdminObj),
      () => h.handleListTemplates(ctxWithoutAdminObj),
      () => h.handleCreateTemplate(ctxWithoutAdminObj),
      () => h.handleUpdateTemplate(ctxWithoutAdminObj, "1"),
      () => h.handleDeleteTemplate(ctxWithoutAdminObj, "1"),
      () => h.handleListBroadcasts(ctxWithoutAdminObj),
      () => h.handleCreateBroadcast(ctxWithoutAdminObj),
      () => h.handleProcessBroadcast(ctxWithoutAdminObj, "1"),
    ];

    for (const call of directCalls) {
      const res = await call();
      assert.equal(res.status, 403);
      assert.equal(res.body.code, "ADMIN_PERMISSION_DENIED");
    }
  });

  it("M-2: falls back to title/message when title_fa/body_fa are null and preserves existing DB fields when only null is sent on upsert/update", async () => {
    const env = await setupEnvironment();

    // 1. Create with title_fa: null + title: "Fallback Title", body_fa: null + message: "Fallback Body"
    const c1 = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        key: "m2_null_fallback",
        title_fa: null,
        title: "عنوان جایگزین",
        title_en: "English Title",
        body_fa: null,
        message: "متن جایگزین",
        body_en: "English Body",
      },
    });
    assert.equal(c1.status, 201);
    const tplId = c1.body.template.id;
    assert.equal(c1.body.template.title_fa, "عنوان جایگزین");
    assert.equal(c1.body.template.title_en, "English Title");
    assert.equal(c1.body.template.body_fa, "متن جایگزین");
    assert.equal(c1.body.template.body_en, "English Body");

    // 2. Upsert with title_fa: null, body_fa: null, title_en: null, body_en: null (no aliases)
    //    -> MUST preserve existing non-empty values in DB instead of wiping to ""!
    const u1 = await env.req("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      body: {
        key: "m2_null_fallback",
        title_fa: null,
        title_en: null,
        body_fa: null,
        body_en: null,
        priority: "high",
      },
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.upserted, true);
    assert.equal(u1.body.template.title_fa, "عنوان جایگزین");
    assert.equal(u1.body.template.title_en, "English Title");
    assert.equal(u1.body.template.body_fa, "متن جایگزین");
    assert.equal(u1.body.template.body_en, "English Body");
    assert.equal(u1.body.template.priority, "high");

    // 3. PUT update with title_fa: null + title: "عنوان جدیدتر" -> updates title_fa via alias while preserving body_fa
    const p1 = await env.req("PUT", `/api/admin/notifications/templates/${tplId}`, {
      userId: BROADCAST_ADMIN_ID,
      body: {
        title_fa: null,
        title: "عنوان جدیدتر",
        body_fa: null,
      },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.template.title_fa, "عنوان جدیدتر");
    assert.equal(p1.body.template.body_fa, "متن جایگزین");
  });

  it("M-3: does not trust spoofed valid IPv4/IPv6 client headers in RPC envelope across all audit paths (persists ip: null while preserving admin_id, action, and details)", async () => {
    const env = await setupEnvironment();
    const { extractClientIp, normalizeValidClientIp } = env.npMod;
    await env.seedUser("820001", { channelJoined: 1, chAnnouncements: "both" });

    // Direct unit checks on pure format/header helpers (`normalizeValidClientIp` & `extractClientIp`)
    assert.equal(normalizeValidClientIp("198.51.100.42"), "198.51.100.42");
    assert.equal(normalizeValidClientIp("2001:DB8::1"), "2001:db8::1");
    assert.equal(normalizeValidClientIp("198.51.100.1, 10.0.0.1"), null);
    assert.equal(normalizeValidClientIp("forged-ip-string"), null);
    assert.equal(normalizeValidClientIp("256.0.0.1"), null);
    assert.equal(normalizeValidClientIp("198.051.100.1"), null);
    assert.equal(normalizeValidClientIp("[::1]"), null);
    assert.equal(normalizeValidClientIp("fe80::1%eth0"), null);
    assert.equal(
      extractClientIp({
        "cf-connecting-ip": "203.0.113.9",
        "x-forwarded-for": "198.51.100.1",
      }),
      "203.0.113.9"
    );
    assert.equal(
      extractClientIp({
        "cf-connecting-ip": "203.0.113.9",
        "CF-Connecting-IP": "203.0.113.10",
      }),
      null
    );

    // 1. End-to-End RPC Envelope with spoofed valid IPv4 in `cf-connecting-ip: 1.2.3.4`
    //    Path A: Template Create (`notification_template_create`)
    const rpcCreateTpl = await env.rpcReq("POST", "/api/admin/notifications/templates", {
      userId: BROADCAST_ADMIN_ID,
      headers: {
        "cf-connecting-ip": "1.2.3.4",
      },
      body: {
        key: "m3_rpc_tpl",
        category: "security",
        priority: "high",
        channel: "both",
        title: "M3 Template",
        message: "M3 Body",
      },
    });
    assert.equal(rpcCreateTpl.status, 201);
    const tplId = rpcCreateTpl.body.template.id;

    //    Path B: Template Upsert Update (`notification_template_upsert_update`) with `cf-connecting-ip: 1.2.3.4`
    const rpcUpsertTpl = await env.rpcReq("POST", "/api/admin/notifications/templates", {
      userId: NOTIF_MANAGE_ADMIN_ID,
      headers: {
        "cf-connecting-ip": "1.2.3.4",
      },
      body: {
        key: "m3_rpc_tpl",
        title: "M3 Template Upserted",
      },
    });
    assert.equal(rpcUpsertTpl.status, 200);
    assert.equal(rpcUpsertTpl.body.upserted, true);

    // 2. End-to-End RPC Envelope with spoofed valid IPv4 in `x-forwarded-for`
    //    Path C: Template Update (`notification_template_update`)
    const rpcUpdateTpl = await env.rpcReq("PUT", `/api/admin/notifications/templates/${tplId}`, {
      userId: NOTIF_SEND_ADMIN_ID,
      headers: {
        "x-forwarded-for": "198.51.100.200",
      },
      body: {
        priority: "critical",
      },
    });
    assert.equal(rpcUpdateTpl.status, 200);

    // 3. End-to-End RPC Envelope with spoofed valid IPv6 in `x-real-ip`
    //    Path D: Template Delete (`notification_template_delete`)
    const rpcDeleteTpl = await env.rpcReq("DELETE", `/api/admin/notifications/templates/${tplId}`, {
      userId: SUPER_ADMIN_ID,
      headers: {
        "x-real-ip": "2001:db8:85a3::8a2e:370:7334",
      },
    });
    assert.equal(rpcDeleteTpl.status, 200);

    // 4. End-to-End RPC Envelope with invalid, multi-value, and valid spoofed IP headers
    //    Path E: Broadcast Create (`notification_broadcast_create`)
    const rpcCreateBc = await env.rpcReq("POST", "/api/admin/notifications/broadcasts", {
      userId: BROADCAST_ADMIN_ID,
      headers: {
        "cf-connecting-ip": "198.51.100.1, 10.0.0.1",
        "x-forwarded-for": "not-an-ip-address",
        "x-real-ip": "203.0.113.77",
      },
      body: {
        title: "M3 Scheduled Broadcast",
        message: "Testing RPC audit IP policy",
        category: "announcement",
        priority: "high",
        channel: "both",
        scheduled_at: env.getNowSec() + 600,
      },
    });
    assert.equal(rpcCreateBc.status, 201);
    const bcId = rpcCreateBc.body.broadcastId;

    //    Path F: Broadcast Process/Send (`notification_broadcast_send`) via RPC with spoofed IPv4 & IPv6
    const rpcSendBc = await env.rpcReq("POST", `/api/admin/notifications/broadcasts/${bcId}/send`, {
      userId: NOTIF_SEND_ADMIN_ID,
      headers: {
        "cf-connecting-ip": "1.2.3.4",
        "x-forwarded-for": "198.51.100.99",
        "x-real-ip": "2001:db8::42",
      },
      body: {},
    });
    assert.equal(rpcSendBc.status, 200);
    assert.equal(rpcSendBc.body.broadcast_status, "sent");

    // 5 & 6. Verify all 6 audit log entries across every Notification Platform audit path
    //        recorded `ip: null` while preserving exact `admin_id`, `action`, `target_type`,
    //        `target_id`, and JSON `details` metadata.
    const auditRows = await env.rawDb.all(
      `SELECT admin_id, action, target_type, target_id, details, ip, created_at
       FROM admin_logs
       ORDER BY id ASC`
    );
    assert.equal(auditRows.length, 6);

    for (const row of auditRows) {
      assert.equal(row.ip, null, `Expected ip: null for action ${row.action}, got ${String(row.ip)}`);
      assert.equal(row.created_at, env.getNowSec());
    }

    assert.deepEqual(
      auditRows.map((r) => [r.admin_id, r.action, r.target_type, r.target_id]),
      [
        [BROADCAST_ADMIN_ID, "notification_template_create", "notification_template", String(tplId)],
        [NOTIF_MANAGE_ADMIN_ID, "notification_template_upsert_update", "notification_template", String(tplId)],
        [NOTIF_SEND_ADMIN_ID, "notification_template_update", "notification_template", String(tplId)],
        [SUPER_ADMIN_ID, "notification_template_delete", "notification_template", String(tplId)],
        [BROADCAST_ADMIN_ID, "notification_broadcast_create", "notification_broadcast", String(bcId)],
        [NOTIF_SEND_ADMIN_ID, "notification_broadcast_send", "notification_broadcast", String(bcId)],
      ]
    );

    const parsedDetails = auditRows.map((r) => JSON.parse(r.details));
    assert.equal(parsedDetails[0].key, "m3_rpc_tpl");
    assert.equal(parsedDetails[0].category, "security");
    assert.deepEqual(parsedDetails[1].updated_fields, ["key", "title_fa"]);
    assert.deepEqual(parsedDetails[2].updated_fields, ["priority"]);
    assert.equal(parsedDetails[3].key, "m3_rpc_tpl");
    assert.equal(parsedDetails[4].status, "scheduled");
    assert.equal(parsedDetails[4].channel, "both");
    assert.equal(parsedDetails[5].broadcast_status, "sent");
    assert.equal(parsedDetails[5].delivered, 1);
  });
});

