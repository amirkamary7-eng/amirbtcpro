// ============================================================================
// Batch 2D-4 — User Notification Platform, Alert Quota, Session End & Tickets All
// (`tests/batch2d-phase4-user-notification-api-test.cjs`)
// ============================================================================
// Comprehensive end-to-end test suite exercising real SQLite (`node:sqlite` +
// `migrateUp`) + RPC Gateway (`tgcloud/endpoints/rpc.js`) + Router
// (`tgcloud/lib/router.js`) + Core Handlers (`tgcloud/lib/core-endpoints.js`)
// across all 9 Batch 2D-4 routes:
//   1. GET    /api/notifications/platform/list
//   2. GET    /api/notifications/platform/unread-count
//   3. POST   /api/notifications/platform/:id/read
//   4. POST   /api/notifications/platform/read-all
//   5. POST   /api/notifications/platform/:id/archive
//   6. DELETE /api/notifications/platform/:id
//   7. GET    /api/alerts/quota (+ POST /api/alerts synchronization)
//   8. POST   /api/sessions/end
//   9. GET    /api/tickets/all (RBAC: tickets.view)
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

const BOT_TOKEN = "999999:TEST_BATCH2D_PHASE4_USER_NOTIF_API_BOT_TOKEN";
const S2S_SECRET = "test_batch2d_phase4_s2s_hmac_secret_32bytes";

const SUPER_ADMIN_ID = "970001";
const TICKETS_VIEW_ADMIN_ID = "970002";
const ALERTS_ADMIN_ID = "970003";
const BROADCAST_ONLY_ADMIN_ID = "970004";
const INACTIVE_TICKETS_ADMIN_ID = "970005";

const USER_A_ID = "370001";
const USER_B_ID = "370002";
const PREMIUM_USER_ID = "370003";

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
  params.set("query_id", "AAH_batch2d_phase4_test");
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
  const coreMod = await import("../tgcloud/lib/core-endpoints.js");
  const walletMod = await import("../tgcloud/lib/wallet-ledger.js");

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

  const apiClient = {
    async sendMessage() {
      return { ok: true, result: { message_id: 1 } };
    },
  };

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;
  globalThis.__TEST_SDK_FETCH__ = async (url) => {
    throw new Error(`External fetch MUST NOT be called in Batch 2D-4 tests (got ${String(url)})`);
  };

  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: JSON.stringify(["*"]), active: 1 },
    { id: TICKETS_VIEW_ADMIN_ID, role: "admin", perms: JSON.stringify(["tickets.view"]), active: 1 },
    { id: ALERTS_ADMIN_ID, role: "admin", perms: JSON.stringify(["market.alerts"]), active: 1 },
    { id: BROADCAST_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["broadcast"]), active: 1 },
    { id: INACTIVE_TICKETS_ADMIN_ID, role: "admin", perms: JSON.stringify(["tickets.view"]), active: 0 },
  ];

  for (const a of admins) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, last_active_at, created_at, updated_at)
       VALUES (:uid, :uname, 'Admin', :role, 1, :now, :now, :now)`,
      { ":uid": a.id, ":uname": `admin_${a.id}`, ":role": a.role, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:uid, :role, :perms, :active, :now, :now)`,
      { ":uid": a.id, ":role": a.role, ":perms": a.perms, ":active": a.active, ":now": nowSec }
    );
  }

  const users = [
    { id: USER_A_ID, username: "user_a", firstName: "UserA" },
    { id: USER_B_ID, username: "user_b", firstName: "UserB" },
    { id: PREMIUM_USER_ID, username: "user_prem", firstName: "UserPrem" },
  ];

  for (const u of users) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, last_active_at, created_at, updated_at)
       VALUES (:uid, :uname, :fname, 'Test', 1, :now, :now, :now)`,
      { ":uid": u.id, ":uname": u.username, ":fname": u.firstName, ":now": nowSec }
    );
  }

  // Seed PREMIUM_USER_ID in membership_users as APPROVED PREMIUM
  await rawDb.run(
    `INSERT INTO membership_users (id, telegram_id, username, first_name, membership_level, membership_status, expire_at, created_at, updated_at)
     VALUES (:id, :uid, 'user_prem', 'UserPrem', 'PREMIUM', 'APPROVED', :exp, :now, :now)`,
    { ":id": `mem_${PREMIUM_USER_ID}`, ":uid": PREMIUM_USER_ID, ":exp": nowSec + 86400 * 30, ":now": nowSec }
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

  function makePlatformCtx(userId) {
    if (!userId) return { nowMs: currentNowMs };
    const reqNowSec = Math.floor(currentNowMs / 1000);
    return {
      nowMs: currentNowMs,
      initData: {
        auth_date: reqNowSec,
        query_id: "AAH_batch2d_phase4_rpc",
        user: {
          id: Number(userId),
          first_name: "User",
          username: `u_${userId}`,
        },
      },
    };
  }

  async function callRpc(method, routePath, { userId = USER_A_ID, query = undefined, body = undefined, headers = {} } = {}) {
    const res = await rpcHandler(
      { method, path: routePath, query, body, headers },
      makePlatformCtx(userId)
    );
    return {
      status: res.status,
      ok: res.ok,
      headers: res.headers,
      body: parseBody(res.body),
    };
  }

  async function callRouter(method, routePath, { userId = USER_A_ID, body = undefined, headers = {} } = {}) {
    const reqNowSec = Math.floor(currentNowMs / 1000);
    const reqHeaders = { "content-type": "application/json", ...headers };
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
      body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : "",
      nowMs: currentNowMs,
    });
    const rawBody = typeof res.text === "function" ? await res.text() : res.body;
    return {
      status: res.status,
      headers: res.headers,
      body: parseBody(rawBody),
    };
  }

  return {
    rawDb,
    app,
    rpcHandler,
    rpcMod,
    coreMod,
    walletMod,
    setNowMs,
    getNowMs: () => currentNowMs,
    makePlatformCtx,
    callRpc,
    callRouter,
  };
}

describe("Batch 2D-4 — User Notification Platform, Alert Quota, Sessions & Tickets Parity", () => {
  it("1. V8 Isolate Compliance & Mandatory PublicDbProxy Enforcement on All 9 New Handlers", async () => {
    const filesToCheck = [
      path.resolve(__dirname, "../tgcloud/lib/core-endpoints.js"),
      path.resolve(__dirname, "../tgcloud/lib/router.js"),
      path.resolve(__dirname, "../tgcloud/endpoints/rpc.js"),
    ];

    for (const filePath of filesToCheck) {
      const src = fs.readFileSync(filePath, "utf8");
      const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
      assert.equal(/\brequire\s*\(/.test(codeOnly), false, `${path.basename(filePath)} must not use require()`);
      assert.equal(/\bprocess\.env\b/.test(codeOnly), false, `${path.basename(filePath)} must not use process.env`);
      assert.equal(/\bBuffer\b/.test(codeOnly), false, `${path.basename(filePath)} must not use Buffer`);
      assert.equal(/from\s+["']node:/.test(codeOnly), false, `${path.basename(filePath)} must not import node:*`);
      assert.equal(/\bRETURNING\b/i.test(codeOnly), false, `${path.basename(filePath)} must not use RETURNING`);
    }

    const env = await setupEnvironment();
    const rawHandlers = env.coreMod.createCoreEndpointHandlers({
      privilegedGateway: {},
      cloudflareBridge: {},
    });

    const unproxiedCtx = {
      db: env.rawDb, // unproxied rawDb MUST be rejected by assertPublicDbProxyEnforced
      user: { id: USER_A_ID },
      query: new Map(),
      body: {},
      isAdmin: true,
      isSuperAdmin: true,
      hasPermission: () => true,
      json: (b, s = 200) => ({ status: s, body: b }),
    };

    const handlerCalls = [
      () => rawHandlers.handleListPlatformNotifications(unproxiedCtx),
      () => rawHandlers.handlePlatformUnreadCount(unproxiedCtx),
      () => rawHandlers.handleMarkPlatformNotificationRead(unproxiedCtx, "notif_1"),
      () => rawHandlers.handleMarkAllPlatformNotificationsRead(unproxiedCtx),
      () => rawHandlers.handleArchivePlatformNotification(unproxiedCtx, "notif_1"),
      () => rawHandlers.handleDeletePlatformNotification(unproxiedCtx, "notif_1"),
      () => rawHandlers.handleGetAlertQuota(unproxiedCtx),
      () => rawHandlers.handleSessionEnd(unproxiedCtx),
      () => rawHandlers.handleListAllTickets(unproxiedCtx),
    ];

    for (const fn of handlerCalls) {
      await assert.rejects(fn, /SECURITY_VIOLATION_RAW_DB_IN_PUBLIC_HANDLER/);
    }
  });

  it("2. RPC Allowlist, Exact Method Enforcement, and Unauthenticated Rejection Across All 9 Routes", async () => {
    const env = await setupEnvironment();
    const { isAllowedRpcRoute } = env.rpcMod;

    const allowedRoutes = [
      ["GET", "/api/notifications/platform/list"],
      ["GET", "/api/notifications/platform/unread-count"],
      ["POST", "/api/notifications/platform/notif_123/read"],
      ["POST", "/api/notifications/platform/bc_10_370001/read"],
      ["POST", "/api/notifications/platform/notif:price_alert:a1:t1/read"],
      ["POST", "/api/notifications/platform/read-all"],
      ["POST", "/api/notifications/platform/notif_123/archive"],
      ["DELETE", "/api/notifications/platform/notif_123"],
      ["DELETE", "/api/notifications/platform/42"],
      ["GET", "/api/notifications/platform/settings"],
      ["PUT", "/api/notifications/platform/settings"],
      ["POST", "/api/notifications/platform/settings"],
      ["GET", "/api/alerts/quota"],
      ["POST", "/api/sessions/end"],
      ["GET", "/api/tickets/all"],
    ];

    for (const [m, p] of allowedRoutes) {
      assert.equal(isAllowedRpcRoute(p, m), true, `Expected ${m} ${p} to be allowlisted in RPC`);
    }

    const disallowedMethodRoutes = [
      ["POST", "/api/notifications/platform/list"],
      ["PUT", "/api/notifications/platform/list"],
      ["DELETE", "/api/notifications/platform/list"],
      ["POST", "/api/notifications/platform/unread-count"],
      ["DELETE", "/api/notifications/platform/unread-count"],
      ["GET", "/api/notifications/platform/read-all"],
      ["DELETE", "/api/notifications/platform/read-all"],
      ["DELETE", "/api/notifications/platform/settings"],
      ["GET", "/api/notifications/platform/notif_123/read"],
      ["PUT", "/api/notifications/platform/notif_123/read"],
      ["DELETE", "/api/notifications/platform/notif_123/read"],
      ["GET", "/api/notifications/platform/notif_123/archive"],
      ["DELETE", "/api/notifications/platform/notif_123/archive"],
      ["GET", "/api/notifications/platform/notif_123"],
      ["POST", "/api/notifications/platform/notif_123"],
      ["PUT", "/api/notifications/platform/notif_123"],
      ["POST", "/api/alerts/quota"],
      ["PUT", "/api/alerts/quota"],
      ["DELETE", "/api/alerts/quota"],
      ["GET", "/api/sessions/end"],
      ["PUT", "/api/sessions/end"],
      ["DELETE", "/api/sessions/end"],
      ["POST", "/api/tickets/all"],
      ["PUT", "/api/tickets/all"],
      ["DELETE", "/api/tickets/all"],
    ];

    for (const [m, p] of disallowedMethodRoutes) {
      assert.equal(isAllowedRpcRoute(p, m), false, `Expected ${m} ${p} to be rejected by RPC allowlist`);
      const rpcRes = await env.callRpc(m, p, { userId: SUPER_ADMIN_ID });
      assert.equal(rpcRes.status, 404, `RPC ${m} ${p} must return 404`);
      assert.equal(rpcRes.body.code, "RPC_ROUTE_NOT_ALLOWED");

      const routerRes = await env.callRouter(m, p, { userId: SUPER_ADMIN_ID });
      assert.equal(routerRes.status, 404, `Router ${m} ${p} must return 404`);
    }

    // Unauthenticated requests on all 9 routes must return 401
    const unauthTargets = [
      ["GET", "/api/notifications/platform/list"],
      ["GET", "/api/notifications/platform/unread-count"],
      ["POST", "/api/notifications/platform/notif_123/read"],
      ["POST", "/api/notifications/platform/read-all"],
      ["POST", "/api/notifications/platform/notif_123/archive"],
      ["DELETE", "/api/notifications/platform/notif_123"],
      ["GET", "/api/alerts/quota"],
      ["POST", "/api/sessions/end"],
      ["GET", "/api/tickets/all"],
    ];

    for (const [m, p] of unauthTargets) {
      const rpcUnauth = await env.callRpc(m, p, { userId: null });
      assert.equal(rpcUnauth.status, 401, `Unauthenticated RPC ${m} ${p} must return 401`);
      const routerUnauth = await env.callRouter(m, p, { userId: null });
      assert.equal(routerUnauth.status, 401, `Unauthenticated Router ${m} ${p} must return 401`);
    }
  });

  it("3. Notification Platform List & Unread Count: Pagination, Filters, Metadata/Boolean Normalization, and Spoofed user_id Immunity", async () => {
    const env = await setupEnvironment();
    const baseSec = Math.floor(env.getNowMs() / 1000);

    // Seed notifications for USER_A_ID and USER_B_ID
    const seedRows = [
      // User A active unread market notification (string ID with colons)
      {
        id: "notif:price_alert:alt_1:trig_1",
        uid: USER_A_ID,
        type: "price_alert",
        title: "BTC Target Reached",
        msg: "BTC crossed 100,000",
        meta: JSON.stringify({ symbol: "BTC", target: 100000 }),
        read: 0,
        priority: "high",
        category: "market",
        channel: "both",
        status: "delivered",
        archived: 0,
        action_url: "/market/BTC",
        icon: "bell",
        created_at: baseSec - 50,
        read_at: null,
        deleted_at: null,
      },
      // User A active unread wallet notification (numeric string ID)
      {
        id: "1001",
        uid: USER_A_ID,
        type: "reward",
        title: "Daily Reward",
        msg: "+10 AB credited",
        meta: JSON.stringify({ amount: 10 }),
        read: 0,
        priority: "medium",
        category: "wallet",
        channel: "mini_app",
        status: "delivered",
        archived: 0,
        action_url: "/wallet",
        icon: "coin",
        created_at: baseSec - 40,
        read_at: null,
        deleted_at: null,
      },
      // User A active READ system notification (broadcast ID)
      {
        id: "bc_12_370001",
        uid: USER_A_ID,
        type: "broadcast",
        title: "System Update",
        msg: "Platform v2 live",
        meta: "{invalid_json_fallback",
        read: 1,
        priority: "low",
        category: "system",
        channel: "mini_app",
        status: "delivered",
        archived: 0,
        action_url: null,
        icon: null,
        created_at: baseSec - 30,
        read_at: baseSec - 10,
        deleted_at: null,
      },
      // User A ARCHIVED unread notification
      {
        id: "arch_1",
        uid: USER_A_ID,
        type: "system",
        title: "Archived Notice",
        msg: "Old archived item",
        meta: JSON.stringify({ archived_reason: "user" }),
        read: 0,
        priority: "low",
        category: "system",
        channel: "mini_app",
        status: "delivered",
        archived: 1,
        action_url: null,
        icon: null,
        created_at: baseSec - 20,
        read_at: null,
        deleted_at: null,
      },
      // User A SOFT-DELETED notification (must NEVER appear)
      {
        id: "del_1",
        uid: USER_A_ID,
        type: "system",
        title: "Deleted Notice",
        msg: "Should not appear",
        meta: "{}",
        read: 0,
        priority: "high",
        category: "system",
        channel: "mini_app",
        status: "delivered",
        archived: 0,
        action_url: null,
        icon: null,
        created_at: baseSec - 10,
        read_at: null,
        deleted_at: baseSec - 5,
      },
      // User B notification (must NEVER leak to User A)
      {
        id: "user_b_notif_1",
        uid: USER_B_ID,
        type: "wallet",
        title: "User B Private",
        msg: "Confidential",
        meta: JSON.stringify({ secret: true }),
        read: 0,
        priority: "high",
        category: "wallet",
        channel: "mini_app",
        status: "delivered",
        archived: 0,
        action_url: null,
        icon: null,
        created_at: baseSec - 5,
        read_at: null,
        deleted_at: null,
      },
    ];

    for (const r of seedRows) {
      await env.rawDb.run(
        `INSERT INTO notifications
           (id, user_id, type, title, message, metadata, read_status, priority, category, channel, status, archived, action_url, icon, created_at, read_at, deleted_at)
         VALUES (:id, :uid, :type, :title, :msg, :meta, :read, :priority, :category, :channel, :status, :archived, :action_url, :icon, :created_at, :read_at, :deleted_at)`,
        {
          ":id": r.id,
          ":uid": r.uid,
          ":type": r.type,
          ":title": r.title,
          ":msg": r.msg,
          ":meta": r.meta,
          ":read": r.read,
          ":priority": r.priority,
          ":category": r.category,
          ":channel": r.channel,
          ":status": r.status,
          ":archived": r.archived,
          ":action_url": r.action_url,
          ":icon": r.icon,
          ":created_at": r.created_at,
          ":read_at": r.read_at,
          ":deleted_at": r.deleted_at,
        }
      );
    }

    // 3a. Unread count for User A (excludes read, archived, deleted, and User B's rows)
    const unreadRes = await env.callRpc("GET", "/api/notifications/platform/unread-count", {
      userId: USER_A_ID,
      query: { user_id: USER_B_ID, userId: USER_B_ID }, // spoofed query must be ignored
    });
    assert.equal(unreadRes.status, 200);
    assert.equal(unreadRes.body.status, "success");
    assert.equal(unreadRes.body.count, 2);
    assert.equal(unreadRes.body.unread_count, 2);

    // 3b. Default list for User A (excludes archived and deleted)
    const listRes = await env.callRpc("GET", "/api/notifications/platform/list", {
      userId: USER_A_ID,
      query: { user_id: USER_B_ID },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.status, "success");
    assert.equal(listRes.body.total, 3);
    assert.equal(listRes.body.hasMore, false);
    assert.deepEqual(
      listRes.body.notifications.map((n) => n.id),
      ["bc_12_370001", "1001", "notif:price_alert:alt_1:trig_1"]
    );

    // Verify Boolean & Object normalization and ISO dates
    const readNotif = listRes.body.notifications[0];
    assert.equal(readNotif.read_status, true);
    assert.equal(readNotif.archived, false);
    assert.deepEqual(readNotif.metadata, {}); // malformed JSON safely normalized to {}
    assert.equal(typeof readNotif.created_at, "string");
    assert.equal(typeof readNotif.read_at, "string");

    const unreadNotif = listRes.body.notifications[2];
    assert.equal(unreadNotif.read_status, false);
    assert.equal(unreadNotif.archived, false);
    assert.deepEqual(unreadNotif.metadata, { symbol: "BTC", target: 100000 });
    assert.equal(unreadNotif.action_url, "/market/BTC");
    assert.equal(unreadNotif.icon, "bell");
    assert.equal(unreadNotif.read_at, null);

    // 3c. Pagination (limit=2, offset=0 -> hasMore=true; limit=2, offset=2 -> hasMore=false)
    const page1 = await env.callRpc("GET", "/api/notifications/platform/list?limit=2&offset=0", {
      userId: USER_A_ID,
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.body.notifications.length, 2);
    assert.equal(page1.body.total, 3);
    assert.equal(page1.body.hasMore, true);

    const page2 = await env.callRpc("GET", "/api/notifications/platform/list?limit=2&offset=2", {
      userId: USER_A_ID,
    });
    assert.equal(page2.status, 200);
    assert.equal(page2.body.notifications.length, 1);
    assert.equal(page2.body.total, 3);
    assert.equal(page2.body.hasMore, false);

    // 3d. Filter by category, category=all, unread=true, archived=true
    const catMarket = await env.callRpc("GET", "/api/notifications/platform/list?category=market", {
      userId: USER_A_ID,
    });
    assert.equal(catMarket.status, 200);
    assert.deepEqual(catMarket.body.notifications.map((n) => n.id), ["notif:price_alert:alt_1:trig_1"]);

    const catAll = await env.callRpc("GET", "/api/notifications/platform/list?category=all", {
      userId: USER_A_ID,
    });
    assert.equal(catAll.status, 200);
    assert.equal(catAll.body.total, 3);

    const unreadOnly = await env.callRpc("GET", "/api/notifications/platform/list?unread=true", {
      userId: USER_A_ID,
    });
    assert.equal(unreadOnly.status, 200);
    assert.deepEqual(unreadOnly.body.notifications.map((n) => n.id), [
      "1001",
      "notif:price_alert:alt_1:trig_1",
    ]);

    const withArchived = await env.callRpc("GET", "/api/notifications/platform/list?archived=1", {
      userId: USER_A_ID,
    });
    assert.equal(withArchived.status, 200);
    assert.equal(withArchived.body.total, 4);
    assert.equal(withArchived.body.notifications[0].id, "arch_1");
    assert.equal(withArchived.body.notifications[0].archived, true);

    // 3e. Invalid pagination or category inputs return 400
    const badLimit = await env.callRpc("GET", "/api/notifications/platform/list?limit=0", { userId: USER_A_ID });
    assert.equal(badLimit.status, 400);
    const badOffset = await env.callRpc("GET", "/api/notifications/platform/list?offset=-1", { userId: USER_A_ID });
    assert.equal(badOffset.status, 400);
    const badCat = await env.callRpc("GET", "/api/notifications/platform/list?category=bad$cat", { userId: USER_A_ID });
    assert.equal(badCat.status, 400);
  });

  it("4. Notification Platform Write Operations: Correct :id Extraction on /read, Ownership Isolation, Read-All, Archive, and Soft-Delete", async () => {
    const env = await setupEnvironment();
    const nowSec = Math.floor(env.getNowMs() / 1000);

    // Seed notifications for User A (including one with ID "notif_custom_id" and one with ID "2002") and User B
    await env.rawDb.run(
      `INSERT INTO notifications (id, user_id, type, title, message, read_status, archived, created_at)
       VALUES
         ('notif_custom_id', :uA, 'system', 'N1', 'M1', 0, 0, :now),
         ('2002', :uA, 'wallet', 'N2', 'M2', 0, 0, :now),
         ('notif_arch_target', :uA, 'market', 'N3', 'M3', 0, 0, :now),
         ('notif_del_target', :uA, 'system', 'N4', 'M4', 0, 0, :now),
         ('read', :uB, 'system', 'Trap', 'Trap row with id=read owned by User B', 0, 0, :now),
         ('user_b_only', :uB, 'system', 'B1', 'BM1', 0, 0, :now)`,
      { ":uA": USER_A_ID, ":uB": USER_B_ID, ":now": nowSec }
    );

    // 4a. Multi-user ownership isolation: User B CANNOT read, archive, or delete User A's notifications
    const crossRead = await env.callRpc("POST", "/api/notifications/platform/notif_custom_id/read", {
      userId: USER_B_ID,
      body: { user_id: USER_A_ID },
    });
    assert.equal(crossRead.status, 404);

    const crossArchive = await env.callRpc("POST", "/api/notifications/platform/notif_arch_target/archive", {
      userId: USER_B_ID,
    });
    assert.equal(crossArchive.status, 404);

    const crossDelete = await env.callRpc("DELETE", "/api/notifications/platform/notif_del_target", {
      userId: USER_B_ID,
    });
    assert.equal(crossDelete.status, 404);

    // 4b. User A marks 'notif_custom_id' as read (proves :id is extracted from segment 4, NOT 'read' from .pop()!)
    const readRes = await env.callRpc("POST", "/api/notifications/platform/notif_custom_id/read", {
      userId: USER_A_ID,
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body.status, "success");
    assert.equal(readRes.body.id, "notif_custom_id");
    assert.equal(readRes.body.read, true);

    const rowAfterRead = await env.rawDb.get(`SELECT read_status, read_at FROM notifications WHERE id = 'notif_custom_id'`);
    assert.equal(Number(rowAfterRead.read_status), 1);
    assert.equal(Number(rowAfterRead.read_at), nowSec);

    // Also verify User B's row with id='read' was NOT touched
    const trapRow = await env.rawDb.get(`SELECT read_status FROM notifications WHERE id = 'read'`);
    assert.equal(Number(trapRow.read_status), 0);

    // 4c. User A archives 'notif_arch_target'
    const archRes = await env.callRpc("POST", "/api/notifications/platform/notif_arch_target/archive", {
      userId: USER_A_ID,
    });
    assert.equal(archRes.status, 200);
    assert.equal(archRes.body.status, "success");
    assert.equal(archRes.body.archived, true);

    // 4d. User A soft-deletes 'notif_del_target'
    const delRes = await env.callRpc("DELETE", "/api/notifications/platform/notif_del_target", {
      userId: USER_A_ID,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.status, "success");
    assert.equal(delRes.body.deleted, true);

    // Confirm physical row STILL exists in SQLite with deleted_at = nowSec (Soft Delete)
    const softDelRow = await env.rawDb.get(
      `SELECT id, deleted_at FROM notifications WHERE id = 'notif_del_target'`
    );
    assert.ok(softDelRow, "Soft-deleted row must remain physically in notifications table");
    assert.equal(Number(softDelRow.deleted_at), nowSec);

    // Second DELETE or READ on soft-deleted notification must return 404
    const delAgain = await env.callRpc("DELETE", "/api/notifications/platform/notif_del_target", {
      userId: USER_A_ID,
    });
    assert.equal(delAgain.status, 404);
    const readDeleted = await env.callRpc("POST", "/api/notifications/platform/notif_del_target/read", {
      userId: USER_A_ID,
    });
    assert.equal(readDeleted.status, 404);

    // 4e. Read-All for User A marks remaining unread notifications ('2002' and 'notif_arch_target' which are unread & non-deleted)
    const readAllRes = await env.callRpc("POST", "/api/notifications/platform/read-all", {
      userId: USER_A_ID,
    });
    assert.equal(readAllRes.status, 200);
    assert.equal(readAllRes.body.status, "success");
    assert.equal(readAllRes.body.read_all, true);
    assert.equal(readAllRes.body.count, 2);

    // User B's notifications are still unread
    const userBUnread = await env.callRpc("GET", "/api/notifications/platform/unread-count", {
      userId: USER_B_ID,
    });
    assert.equal(userBUnread.body.count, 2);
  });

  it("5. R33 Tombstone & Maintenance Lock Fencing on All Write Endpoints (503)", async () => {
    const env = await setupEnvironment();
    const nowSec = Math.floor(env.getNowMs() / 1000);

    await env.rawDb.run(
      `INSERT INTO notifications (id, user_id, type, title, message, read_status, archived, created_at)
       VALUES ('fenced_n1', :uA, 'system', 'F1', 'FM1', 0, 0, :now)`,
      { ":uA": USER_A_ID, ":now": nowSec }
    );

    // 5a. Activate ledger_maintenance_lock
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, :now)`,
      { ":sec": JSON.stringify({ expires_at: nowSec + 600 }), ":now": nowSec }
    );

    const writeCalls = [
      ["POST", "/api/notifications/platform/fenced_n1/read"],
      ["POST", "/api/notifications/platform/read-all"],
      ["POST", "/api/notifications/platform/fenced_n1/archive"],
      ["DELETE", "/api/notifications/platform/fenced_n1"],
      ["POST", "/api/sessions/end"],
    ];

    for (const [m, p] of writeCalls) {
      const res = await env.callRpc(m, p, { userId: USER_A_ID });
      assert.equal(res.status, 503, `Expected ${m} ${p} to return 503 during maintenance lock`);
    }

    // Remove maintenance lock, add R33 deletion claim for USER_A_ID
    await env.rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at)
       VALUES (:id, 'LOCKED', :sec, :now)`,
      {
        ":id": `claim:acct_del:${USER_A_ID}`,
        ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 600 }),
        ":now": nowSec,
      }
    );

    for (const [m, p] of writeCalls) {
      const res = await env.callRpc(m, p, { userId: USER_A_ID });
      assert.equal(res.status, 503, `Expected ${m} ${p} to return 503 during R33 account deletion claim`);
    }

    // Remove claim, add deleted_users cooldown tombstone
    await env.rawDb.run(`DELETE FROM app_content WHERE id = :id`, { ":id": `claim:acct_del:${USER_A_ID}` });
    await env.rawDb.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
       VALUES (:uid, :now, :until)`,
      { ":uid": USER_A_ID, ":now": nowSec, ":until": nowSec + 86400 }
    );

    for (const [m, p] of writeCalls) {
      const res = await env.callRpc(m, p, { userId: USER_A_ID });
      assert.equal(res.status, 503, `Expected ${m} ${p} to return 503 during deleted_users tombstone cooldown`);
    }

    // Confirm fenced_n1 was never mutated
    const notifRow = await env.rawDb.get(
      `SELECT read_status, archived, deleted_at FROM notifications WHERE id = 'fenced_n1'`
    );
    assert.equal(Number(notifRow.read_status), 0);
    assert.equal(Number(notifRow.archived), 0);
    assert.equal(notifRow.deleted_at, null);
  });

  it("6. GET /api/alerts/quota & POST /api/alerts Parity: Free vs Premium, Tehran Day Boundary, price_alert/price_target Compatibility & Zero Double-Counting", async () => {
    const startNowMs = Date.now();
    const env = await setupEnvironment(startNowMs);
    const nowSec = Math.floor(startNowMs / 1000);
    const todayTehranStr = env.coreMod.getTehranDateString(startNowMs);

    // Credit User A with 20 AB so they can purchase extra alerts after exhausting free quota
    await env.walletMod.creditTokens(env.rawDb, {
      userId: USER_A_ID,
      amount: 20,
      txType: "reward",
      refId: "seed_alert_test_ab",
      nowSec,
    });

    // 6a. Admin configures price_alert via Batch 2D-1 endpoint: free_per_day=2, premium_free_per_day=5, cost_per_extra=4
    const adminCfgRes = await env.callRpc("PUT", "/api/admin/alert-economy/configs/price_alert", {
      userId: ALERTS_ADMIN_ID,
      body: { is_enabled: true, free_per_day: 2, premium_free_per_day: 5, cost_per_extra: 4 },
    });
    assert.equal(adminCfgRes.status, 200);

    // 6b. Check initial quota for Free user (USER_A_ID) and Premium user (PREMIUM_USER_ID)
    const freeQuota0 = await env.callRpc("GET", "/api/alerts/quota", { userId: USER_A_ID });
    assert.equal(freeQuota0.status, 200);
    assert.equal(freeQuota0.body.status, "success");
    assert.equal(freeQuota0.body.usedToday, 0);
    assert.equal(freeQuota0.body.freeRemaining, 2);
    assert.deepEqual(freeQuota0.body.config, {
      alert_type: "price_alert",
      is_enabled: true,
      free_per_day: 2,
      premium_free_per_day: 5,
      cost_per_extra: 4,
    });

    const premQuota0 = await env.callRpc("GET", "/api/alerts/quota", { userId: PREMIUM_USER_ID });
    assert.equal(premQuota0.status, 200);
    assert.equal(premQuota0.body.usedToday, 0);
    assert.equal(premQuota0.body.freeRemaining, 5);

    // 6c. Free user creates 2 free alerts and 1 paid alert (4 AB) on today's Tehran date
    const a1 = await env.callRpc("POST", "/api/alerts", {
      userId: USER_A_ID,
      body: { symbol: "BTC", price: 101000, direction: "above" },
    });
    assert.equal(a1.status, 200);
    assert.equal(a1.body.charged_tokens, 0);

    const a2 = await env.callRpc("POST", "/api/alerts", {
      userId: USER_A_ID,
      body: { symbol: "ETH", price: 4000, direction: "above" },
    });
    assert.equal(a2.status, 200);
    assert.equal(a2.body.charged_tokens, 0);

    const freeQuota2 = await env.callRpc("GET", "/api/alerts/quota", { userId: USER_A_ID });
    assert.equal(freeQuota2.body.usedToday, 2);
    assert.equal(freeQuota2.body.freeRemaining, 0);

    const a3Paid = await env.callRpc("POST", "/api/alerts", {
      userId: USER_A_ID,
      body: { symbol: "SOL", price: 250, direction: "above" },
    });
    assert.equal(a3Paid.status, 200);
    assert.equal(a3Paid.body.charged_tokens, 4);

    // freeRemaining must NEVER go negative
    const freeQuota3 = await env.callRpc("GET", "/api/alerts/quota", { userId: USER_A_ID });
    assert.equal(freeQuota3.body.usedToday, 3);
    assert.equal(freeQuota3.body.freeRemaining, 0);

    // Verify zero double-counting in alert_quota table and Batch 2D-1 Admin Dashboard
    const quotaRowsInDb = await env.rawDb.all(
      `SELECT alert_type, used_count, quota_date FROM alert_quota WHERE user_id = :uid`,
      { ":uid": USER_A_ID }
    );
    assert.equal(quotaRowsInDb.length, 1, "Must write to exactly ONE alert_quota row per user/day");
    assert.equal(Number(quotaRowsInDb[0].used_count), 3);
    assert.equal(quotaRowsInDb[0].quota_date, todayTehranStr);

    const alertFeeTx = await env.rawDb.get(
      `SELECT id, tx_type, amount, status FROM token_transactions WHERE user_id = :uid AND tx_type = 'alert_fee'`,
      { ":uid": USER_A_ID }
    );
    assert.ok(alertFeeTx, "Paid extra alert must record an alert_fee transaction in token_transactions");
    assert.equal(Number(alertFeeTx.amount), -4);
    assert.equal(alertFeeTx.status, "completed");

    const dashRes = await env.callRpc("GET", "/api/admin/alert-economy/dashboard", {
      userId: ALERTS_ADMIN_ID,
    });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.dashboard.quota_used_today, 3);
    assert.equal(dashRes.body.dashboard.paid_alerts_today, 1);
    assert.equal(dashRes.body.dashboard.ab_spent_today, 4);

    // 6d. Premium user creates 3 alerts and still has 2 free remaining (out of 5) without paying AB
    for (let i = 1; i <= 3; i++) {
      const pAlert = await env.callRpc("POST", "/api/alerts", {
        userId: PREMIUM_USER_ID,
        body: { symbol: "BTC", price: 90000 + i * 100, direction: "above" },
      });
      assert.equal(pAlert.status, 200);
      assert.equal(pAlert.body.charged_tokens, 0);
    }
    const premQuota3 = await env.callRpc("GET", "/api/alerts/quota", { userId: PREMIUM_USER_ID });
    assert.equal(premQuota3.body.usedToday, 3);
    assert.equal(premQuota3.body.freeRemaining, 2);

    // 6e. Tehran midnight boundary test (2026-08-15T20:29:50Z = 2026-08-15 23:59:50 Tehran -> +15s = 2026-08-16 00:00:05 Tehran)
    env.setNowMs(Date.UTC(2026, 7, 15, 20, 29, 50));
    await env.callRpc("POST", "/api/alerts", {
      userId: USER_A_ID,
      body: { symbol: "DOGE", price: 1, direction: "above" },
    });
    const beforeMidnightQuota = await env.callRpc("GET", "/api/alerts/quota", { userId: USER_A_ID });
    assert.equal(beforeMidnightQuota.body.usedToday, 1);
    assert.equal(beforeMidnightQuota.body.freeRemaining, 1);

    // Advance 15 seconds across Tehran midnight (still 2026-08-15 in UTC, now 2026-08-16 in Asia/Tehran!)
    env.setNowMs(Date.UTC(2026, 7, 15, 20, 30, 5));
    const freeQuotaNextDay = await env.callRpc("GET", "/api/alerts/quota", { userId: USER_A_ID });
    assert.equal(freeQuotaNextDay.body.usedToday, 0, "Quota must reset at Tehran midnight");
    assert.equal(freeQuotaNextDay.body.freeRemaining, 2);

    // 6f. Legacy price_target row compatibility: seed a legacy 'price_target' row for USER_B_ID on 2026-08-16
    await env.rawDb.run(
      `INSERT INTO alert_quota (user_id, alert_type, used_count, quota_date)
       VALUES (:uid, 'price_target', 1, '2026-08-16')`,
      { ":uid": USER_B_ID }
    );
    const userBQuota = await env.callRpc("GET", "/api/alerts/quota?type=price_target", { userId: USER_B_ID });
    assert.equal(userBQuota.status, 200);
    assert.equal(userBQuota.body.usedToday, 1);
    assert.equal(userBQuota.body.freeRemaining, 1);

    // Creating an alert for USER_B_ID updates the existing 'price_target' row instead of creating a duplicate row
    const userBAlert = await env.callRpc("POST", "/api/alerts", {
      userId: USER_B_ID,
      body: { symbol: "TON", price: 10, direction: "above" },
    });
    assert.equal(userBAlert.status, 200);
    const userBRows = await env.rawDb.all(
      `SELECT alert_type, used_count FROM alert_quota WHERE user_id = :uid AND quota_date = '2026-08-16'`,
      { ":uid": USER_B_ID }
    );
    assert.equal(userBRows.length, 1);
    assert.equal(Number(userBRows[0].used_count), 2);

    // 6g. Invalid type parameter returns 400
    const badType = await env.callRpc("GET", "/api/alerts/quota?type=unknown_type", { userId: USER_A_ID });
    assert.equal(badType.status, 400);
    assert.equal(badType.body.code, "INVALID_ALERT_TYPE");
  });

  it("7. POST /api/sessions/end: Terminates Only Authenticated User Session and Ignores Spoofed userId", async () => {
    const env = await setupEnvironment();

    // User A and User B send heartbeats
    const hbA = await env.callRpc("POST", "/api/sessions/heartbeat", { userId: USER_A_ID });
    assert.equal(hbA.status, 200);
    const hbB = await env.callRpc("POST", "/api/sessions/heartbeat", { userId: USER_B_ID });
    assert.equal(hbB.status, 200);

    const beforeEndRowB = await env.rawDb.get(
      `SELECT last_active_at FROM users WHERE telegram_id = :uid`,
      { ":uid": USER_B_ID }
    );
    assert.ok(Number(beforeEndRowB.last_active_at) > 0);

    // User A calls POST /api/sessions/end attempting to spoof User B via query and body
    const endRes = await env.callRpc("POST", `/api/sessions/end?userId=${USER_B_ID}&user_id=${USER_B_ID}`, {
      userId: USER_A_ID,
      body: { userId: USER_B_ID, user_id: USER_B_ID },
    });
    assert.equal(endRes.status, 200);
    assert.equal(endRes.body.status, "success");
    assert.equal(typeof endRes.body.online_count, "number");

    // Verify User A's session was ended (last_active_at === 0) while User B's session is UNTOUCHED
    const afterEndRowA = await env.rawDb.get(
      `SELECT last_active_at FROM users WHERE telegram_id = :uid`,
      { ":uid": USER_A_ID }
    );
    const afterEndRowB = await env.rawDb.get(
      `SELECT last_active_at FROM users WHERE telegram_id = :uid`,
      { ":uid": USER_B_ID }
    );
    assert.equal(Number(afterEndRowA.last_active_at), 0, "Authenticated User A session must be terminated");
    assert.equal(
      Number(afterEndRowB.last_active_at),
      Number(beforeEndRowB.last_active_at),
      "Victim User B session must NOT be terminated by spoofed userId"
    );
  });

  it("8. GET /api/tickets/all: Fail-Closed RBAC (`tickets.view`) and Legacy Contract Parity", async () => {
    const env = await setupEnvironment();

    // User A and User B create support tickets
    const tA = await env.callRpc("POST", "/api/tickets", {
      userId: USER_A_ID,
      body: { title: "Issue A", body: "Need help with alert" },
    });
    assert.equal(tA.status, 200);

    const tB = await env.callRpc("POST", "/api/tickets", {
      userId: USER_B_ID,
      body: { title: "Issue B", body: "VIP question" },
    });
    assert.equal(tB.status, 200);

    // User A adds a reply to Ticket A
    const rA = await env.callRpc("POST", `/api/tickets/${tA.body.ticket_id}/reply`, {
      userId: USER_A_ID,
      body: { message: "Follow-up details" },
    });
    assert.equal(rA.status, 200);

    // 8a. Regular users, inactive admins, and admins without 'tickets.view' MUST receive 403
    const forbiddenCallers = [
      USER_A_ID,
      USER_B_ID,
      ALERTS_ADMIN_ID,
      BROADCAST_ONLY_ADMIN_ID,
      INACTIVE_TICKETS_ADMIN_ID,
    ];

    for (const callerId of forbiddenCallers) {
      const rpcForbid = await env.callRpc("GET", "/api/tickets/all", { userId: callerId });
      assert.equal(rpcForbid.status, 403, `RPC GET /api/tickets/all for ${callerId} must return 403`);
      assert.equal(rpcForbid.body.code, "FORBIDDEN_ADMIN_ONLY");

      const routerForbid = await env.callRouter("GET", "/api/tickets/all", { userId: callerId });
      assert.equal(routerForbid.status, 403, `Router GET /api/tickets/all for ${callerId} must return 403`);
      assert.equal(routerForbid.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // 8b. Admin with 'tickets.view' and Super Admin receive 200 with all tickets and hydrated replies
    for (const allowedAdminId of [TICKETS_VIEW_ADMIN_ID, SUPER_ADMIN_ID]) {
      const res = await env.callRpc("GET", "/api/tickets/all", { userId: allowedAdminId });
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "success");
      assert.equal(Array.isArray(res.body.tickets), true);
      assert.equal(res.body.tickets.length, 2);

      const ticketA = res.body.tickets.find((t) => t.id === tA.body.ticket_id);
      assert.ok(ticketA);
      assert.equal(ticketA.user_id, USER_A_ID);
      assert.equal(ticketA.title, "Issue A");
      assert.equal(Array.isArray(ticketA.replies), true);
      assert.equal(ticketA.replies.length, 1);
      assert.equal(ticketA.replies[0].message, "Follow-up details");
      assert.equal(ticketA.replies[0].sender_type, "user");
      assert.equal(ticketA.replies[0].from, "user");
    }
  });

  it("9. Regression Check: GET & PUT/POST /api/notifications/platform/settings Remain Intact", async () => {
    const env = await setupEnvironment();

    const getSettings = await env.callRpc("GET", "/api/notifications/platform/settings", {
      userId: USER_A_ID,
    });
    assert.equal(getSettings.status, 200);
    assert.equal(getSettings.body.status, "success");
    assert.equal(getSettings.body.settings.ch_price_alert, "both");
    assert.equal(getSettings.body.settings.ch_promotions, "none");

    // Free user cannot enable ch_promotions (403 PREMIUM_REQUIRED)
    const freePromo = await env.callRpc("PUT", "/api/notifications/platform/settings", {
      userId: USER_A_ID,
      body: { ch_promotions: "both" },
    });
    assert.equal(freePromo.status, 403);
    assert.equal(freePromo.body.code, "PREMIUM_REQUIRED");

    // Free user can update non-promotion channel preferences
    const freeUpdate = await env.callRpc("POST", "/api/notifications/platform/settings", {
      userId: USER_A_ID,
      body: { ch_wallet: "telegram", ch_price_alert: "mini_app" },
    });
    assert.equal(freeUpdate.status, 200);
    assert.equal(freeUpdate.body.settings.ch_wallet, "telegram");
    assert.equal(freeUpdate.body.settings.ch_price_alert, "mini_app");

    // Premium user can enable ch_promotions
    const premPromo = await env.callRpc("PUT", "/api/notifications/platform/settings", {
      userId: PREMIUM_USER_ID,
      body: { ch_promotions: "both" },
    });
    assert.equal(premPromo.status, 200);
    assert.equal(premPromo.body.settings.ch_promotions, "both");
  });
});
