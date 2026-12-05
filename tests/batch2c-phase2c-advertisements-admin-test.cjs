// ============================================================================
// Batch 2C / Phase 2C — Telegram-First Admin Advertisements Test Suite
// (`tests/batch2c-phase2c-advertisements-admin-test.cjs`)
// ============================================================================
// Exercises real SQLite (`node:sqlite` + `migrateUp`) + Router (`tgcloud/lib/router.js`)
// + RPC Gateway (`tgcloud/endpoints/rpc.js`) + `admin-commerce-ads.js` across all
// 17 Admin Advertisements endpoints:
//   Channels (5):
//     1. GET    /api/admin/advertisements/channels
//     2. POST   /api/admin/advertisements/channels
//     3. PUT    /api/admin/advertisements/channels/:id
//     4. DELETE /api/admin/advertisements/channels/:id
//     5. POST   /api/admin/advertisements/channels/:id/status
//   Popups (5):
//     6. GET    /api/admin/advertisements/popups
//     7. POST   /api/admin/advertisements/popups
//     8. PUT    /api/admin/advertisements/popups/:id
//     9. DELETE /api/admin/advertisements/popups/:id
//    10. POST   /api/admin/advertisements/popups/:id/status
//   Messages (6):
//    11. GET    /api/admin/advertisements/messages
//    12. POST   /api/admin/advertisements/messages
//    13. PUT    /api/admin/advertisements/messages/:id
//    14. DELETE /api/admin/advertisements/messages/:id
//    15. POST   /api/admin/advertisements/messages/:id/status
//    16. POST   /api/admin/advertisements/messages/:id/send
//   Image Upload (1):
//    17. POST   /api/admin/advertisements/upload-image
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

const BOT_TOKEN = "999999:TEST_BATCH2C_PHASE2C_SECRET_BOT_TOKEN";
const S2S_SECRET = "test_batch2c_phase2c_s2s_hmac_secret_32bytes";

const SUPER_ADMIN_ID = "930001";
const ADS_MANAGER_ID = "930002";
const CAMPAIGNS_ONLY_ADMIN_ID = "930003";
const WALLET_ONLY_ADMIN_ID = "930004";
const BROADCAST_ONLY_ADMIN_ID = "930005";
const LEGACY_NULL_PERMS_ADMIN_ID = "930006";
const INACTIVE_ADS_ADMIN_ID = "930007";
const REGULAR_USER_ID = "330001";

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
  params.set("query_id", "AAH_batch2c_phase2c_test");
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

function parseRpcBody(body) {
  if (typeof body === "string") {
    return JSON.parse(body);
  }
  return body;
}

function getHeader(res, name) {
  if (!res || !res.headers) return undefined;
  if (typeof res.headers.get === "function") {
    return res.headers.get(name);
  }
  return res.headers[name] ?? res.headers[name.toLowerCase()];
}

function makeSampleImageDataUri(type) {
  let bytes;
  if (type === "image/webp") {
    bytes = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.from("VP8 ", "ascii"),
      Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    ]);
  } else if (type === "image/png") {
    bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
  } else if (type === "image/jpeg") {
    bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  } else if (type === "image/gif") {
    bytes = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff", "latin1");
  } else if (type === "image/avif") {
    bytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x14]),
      Buffer.from("ftypavif", "ascii"),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from("avifmif1", "ascii"),
    ]);
  } else if (type === "image/avif-avis") {
    bytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x14]),
      Buffer.from("ftypavis", "ascii"),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from("avifmsf1", "ascii"),
    ]);
    return `data:image/avif;base64,${bytes.toString("base64")}`;
  } else {
    throw new Error(`Unsupported sample type: ${type}`);
  }
  return `data:${type};base64,${bytes.toString("base64")}`;
}

async function setupEnvironment(nowMs = 1787000000000) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const securityMod = await import("../tgcloud/lib/security-boundary.js");
  const adminCommerceMod = await import("../tgcloud/lib/admin-commerce-ads.js");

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

  let currentNowMs = nowMs;
  const nowSec = Math.floor(nowMs / 1000);
  const sentMessages = [];
  let cloudflareCallCount = 0;

  const apiClient = {
    async sendMessage(payload) {
      sentMessages.push(payload);
      return { ok: true, result: { message_id: sentMessages.length } };
    },
  };

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;
  globalThis.__TEST_SDK_FETCH__ = async (url) => {
    cloudflareCallCount += 1;
    throw new Error(`External fetch MUST NOT be called in Phase 2C tests (got ${String(url)})`);
  };

  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: JSON.stringify(["*"]), active: 1 },
    { id: ADS_MANAGER_ID, role: "admin", perms: JSON.stringify(["ads.manage"]), active: 1 },
    { id: CAMPAIGNS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["campaigns.manage"]), active: 1 },
    { id: WALLET_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["wallet.view", "wallet.manage"]), active: 1 },
    { id: BROADCAST_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["broadcast"]), active: 1 },
    { id: LEGACY_NULL_PERMS_ADMIN_ID, role: "admin", perms: "[]", active: 1 },
    { id: INACTIVE_ADS_ADMIN_ID, role: "admin", perms: JSON.stringify(["ads.manage"]), active: 0 },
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
    telegramAppId: "app_test_2c",
    nowMs: () => currentNowMs,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl,
    telegramAppId: "app_test_2c",
    nowMs: () => currentNowMs,
  });

  const directHandlers = adminCommerceMod.createAdminCommerceAdsHandlers({
    prefix: "",
    webAppUrl,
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
        query_id: "AAH_rpc_phase2c",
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
        query_id: "AAH_router_direct",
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

  function createPublicDbProxy(targetRawDb = rawDb) {
    return vaultMod.createPublicDbProxy(targetRawDb);
  }

  return {
    rawDb,
    app,
    routerMod,
    rpcMod,
    rpcHandler,
    securityMod,
    adminCommerceMod,
    directHandlers,
    sentMessages,
    getCloudflareCallCount: () => cloudflareCallCount,
    getNowMs: () => currentNowMs,
    setNowMs(nextMs) {
      currentNowMs = nextMs;
      globalThis.__TEST_SDK_DB__ = rawDb;
      globalThis.__TEST_SDK_API__ = apiClient;
    },
    makeInitDataHeader,
    makePlatformCtx,
    makeTrustedRouterReq,
    createPublicDbProxy,
  };
}

describe("Batch 2C / Phase 2C — Telegram-First Admin Advertisements", () => {
  it("1. RPC Allowlist, Method Discipline, 1 MB Upload-Image Cap & Router Routing (All 17 Routes)", async () => {
    const env = await setupEnvironment();

    const validRoutes = [
      ["GET", "/api/admin/advertisements/channels"],
      ["POST", "/api/admin/advertisements/channels"],
      ["PUT", "/api/admin/advertisements/channels/adch_sample1"],
      ["DELETE", "/api/admin/advertisements/channels/adch_sample1"],
      ["POST", "/api/admin/advertisements/channels/adch_sample1/status"],
      ["GET", "/api/admin/advertisements/popups"],
      ["POST", "/api/admin/advertisements/popups"],
      ["PUT", "/api/admin/advertisements/popups/adp_sample1"],
      ["DELETE", "/api/admin/advertisements/popups/adp_sample1"],
      ["POST", "/api/admin/advertisements/popups/adp_sample1/status"],
      ["GET", "/api/admin/advertisements/messages"],
      ["POST", "/api/admin/advertisements/messages"],
      ["PUT", "/api/admin/advertisements/messages/adm_sample1"],
      ["DELETE", "/api/admin/advertisements/messages/adm_sample1"],
      ["POST", "/api/admin/advertisements/messages/adm_sample1/status"],
      ["POST", "/api/admin/advertisements/messages/adm_sample1/send"],
      ["POST", "/api/admin/advertisements/upload-image"],
    ];

    for (const [m, p] of validRoutes) {
      assert.equal(
        env.rpcMod.isAllowedRpcRoute(p, m),
        true,
        `Expected RPC allowlist to permit ${m} ${p}`
      );
    }

    const disallowedRoutes = [
      ["DELETE", "/api/admin/advertisements/channels"],
      ["GET", "/api/admin/advertisements/channels/adch_sample1"],
      ["PATCH", "/api/admin/advertisements/channels/adch_sample1"],
      ["GET", "/api/admin/advertisements/channels/adch_sample1/status"],
      ["DELETE", "/api/admin/advertisements/popups"],
      ["GET", "/api/admin/advertisements/popups/adp_sample1"],
      ["PUT", "/api/admin/advertisements/popups/adp_sample1/status"],
      ["GET", "/api/admin/advertisements/messages/adm_sample1"],
      ["GET", "/api/admin/advertisements/messages/adm_sample1/send"],
      ["GET", "/api/admin/advertisements/upload-image"],
      ["POST", "/api/admin/advertisements/channels/bad%2fid/status"],
      ["POST", "/api/admin/advertisements/nonexistent"],
    ];

    for (const [m, p] of disallowedRoutes) {
      const res = await env.rpcHandler(
        { method: m, path: p, body: m === "GET" ? undefined : {} },
        env.makePlatformCtx(SUPER_ADMIN_ID)
      );
      assert.ok(res.status === 400 || res.status === 404, `Expected 400/404 for ${m} ${p}, got ${res.status}`);
      assert.ok(
        res.body.code === "RPC_ROUTE_NOT_ALLOWED" || res.body.code === "RPC_PATH_TRAVERSAL_FORBIDDEN",
        `Unexpected code ${res.body.code} for ${m} ${p}`
      );
    }

    // 1 MB cap exclusively on POST /api/admin/advertisements/upload-image vs 256 KB elsewhere
    assert.equal(env.rpcMod.MAX_UPLOAD_IMAGE_RPC_BODY_BYTES, 1048576);
    const bigPayload300K = { data_uri: "A".repeat(300 * 1024) };

    const channelTooBig = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/channels", body: bigPayload300K },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(channelTooBig.status, 413);
    assert.equal(channelTooBig.body.code, "RPC_PAYLOAD_TOO_LARGE");

    // 300 KB body passes RPC 1 MB body cap on upload-image and reaches handler validation (422)
    const upload300K = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: bigPayload300K },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(upload300K.status, 422);
    assert.equal(parseRpcBody(upload300K.body).code, "INVALID_IMAGE_FORMAT");

    // > 1 MB on upload-image is rejected at RPC gateway with 413
    const over1M = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/upload-image",
        body: { data_uri: "A".repeat(1050 * 1024) },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(over1M.status, 413);
    assert.equal(over1M.body.code, "RPC_PAYLOAD_TOO_LARGE");
  });

  it("2. Two-Layer RBAC & Unauthenticated Guard: enforces ads.manage across all 17 Router routes & direct handlers (blocks unrelated & legacy NULL admins)", async () => {
    const env = await setupEnvironment();

    const routeCalls = [
      ["GET", "/api/admin/advertisements/channels", undefined],
      ["POST", "/api/admin/advertisements/channels", { channel_username: "chan_test1", channel_title: "T1", join_url: "https://t.me/chan_test1" }],
      ["PUT", "/api/admin/advertisements/channels/adch_missing1", { channel_title: "Updated" }],
      ["DELETE", "/api/admin/advertisements/channels/adch_missing1", {}],
      ["POST", "/api/admin/advertisements/channels/adch_missing1/status", { status: "paused" }],
      ["GET", "/api/admin/advertisements/popups", undefined],
      ["POST", "/api/admin/advertisements/popups", { title: "P1", description: "Body" }],
      ["PUT", "/api/admin/advertisements/popups/adp_missing1", { title: "P2" }],
      ["DELETE", "/api/admin/advertisements/popups/adp_missing1", {}],
      ["POST", "/api/admin/advertisements/popups/adp_missing1/status", { status: "paused" }],
      ["GET", "/api/admin/advertisements/messages", undefined],
      ["POST", "/api/admin/advertisements/messages", { title: "M1", body_text: "Hello" }],
      ["PUT", "/api/admin/advertisements/messages/adm_missing1", { title: "M2" }],
      ["DELETE", "/api/admin/advertisements/messages/adm_missing1", {}],
      ["POST", "/api/admin/advertisements/messages/adm_missing1/status", { status: "paused" }],
      ["POST", "/api/admin/advertisements/messages/adm_missing1/send", {}],
      ["POST", "/api/admin/advertisements/upload-image", { data_uri: makeSampleImageDataUri("image/webp") }],
    ];

    // Unauthenticated router calls return 401
    for (const [m, p, body] of routeCalls) {
      const unauthRes = await env.app.handleRequest({
        method: m,
        url: p,
        headers: { "content-type": "application/json" },
        body: body ? JSON.stringify(body) : "",
        nowMs: env.getNowMs(),
      });
      assert.equal(unauthRes.status, 401, `Expected 401 without initData on ${m} ${p}`);
    }

    // Regular user, unrelated admins, legacy NULL-permissions admin, inactive admin -> 403 FORBIDDEN_ADMIN_ONLY
    const deniedUserIds = [
      REGULAR_USER_ID,
      CAMPAIGNS_ONLY_ADMIN_ID,
      WALLET_ONLY_ADMIN_ID,
      BROADCAST_ONLY_ADMIN_ID,
      LEGACY_NULL_PERMS_ADMIN_ID,
      INACTIVE_ADS_ADMIN_ID,
    ];

    for (const uid of deniedUserIds) {
      for (const [m, p, body] of routeCalls) {
        const res = await env.rpcHandler(
          { method: m, path: p, body },
          env.makePlatformCtx(uid)
        );
        assert.equal(res.status, 403, `Expected 403 for uid=${uid} on ${m} ${p}, got ${res.status}`);
        assert.equal(parseRpcBody(res.body).code, "FORBIDDEN_ADMIN_ONLY");
      }
    }

    // Two-layer defense: calling direct handlers directly without ads.manage MUST also fail with 403
    const publicDb = env.createPublicDbProxy();
    const directMethods = [
      ["handleAdminListAdChannels", []],
      ["handleAdminCreateAdChannel", []],
      ["handleAdminUpdateAdChannel", ["adch_missing1"]],
      ["handleAdminDeleteAdChannel", ["adch_missing1"]],
      ["handleAdminSetAdChannelStatus", ["adch_missing1"]],
      ["handleAdminListAdPopups", []],
      ["handleAdminCreateAdPopup", []],
      ["handleAdminUpdateAdPopup", ["adp_missing1"]],
      ["handleAdminDeleteAdPopup", ["adp_missing1"]],
      ["handleAdminSetAdPopupStatus", ["adp_missing1"]],
      ["handleAdminListAdMessages", []],
      ["handleAdminCreateAdMessage", []],
      ["handleAdminUpdateAdMessage", ["adm_missing1"]],
      ["handleAdminDeleteAdMessage", ["adm_missing1"]],
      ["handleAdminSetAdMessageStatus", ["adm_missing1"]],
      ["handleAdminSendAdMessage", ["adm_missing1"]],
      ["handleAdminUploadAdImage", []],
    ];

    for (const [fnName, extraArgs] of directMethods) {
      // Unproxied rawDb must throw SEC error via assertPublicDbProxyEnforced
      await assert.rejects(
        () =>
          env.directHandlers[fnName](
            {
              db: env.rawDb,
              user: { id: SUPER_ADMIN_ID },
              body: {},
              json: (payload, status = 200) => ({ status, body: payload }),
            },
            ...extraArgs
          ),
        /PublicDbProxy/i
      );

      // Direct handler with non-ads.manage admin (campaigns.manage) must return 403
      const directRes = await env.directHandlers[fnName](
        {
          db: publicDb,
          user: { id: CAMPAIGNS_ONLY_ADMIN_ID },
          body: {},
          headers: {},
          json: (payload, status = 200) => ({ status, body: payload }),
        },
        ...extraArgs
      );
      assert.equal(directRes.status, 403, `Direct handler ${fnName} did not block campaigns-only admin`);
      assert.equal(directRes.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // Allowed: super_admin and ads.manage admin pass RBAC on GET list endpoints
    for (const okUid of [SUPER_ADMIN_ID, ADS_MANAGER_ID]) {
      const chRes = await env.rpcHandler(
        { method: "GET", path: "/api/admin/advertisements/channels" },
        env.makePlatformCtx(okUid)
      );
      assert.equal(chRes.status, 200);
      assert.equal(parseRpcBody(chRes.body).status, "success");
    }
  });

  it("3. Channels Full CRUD, Validation, Duplicate Conflict & Orphan Campaign Rollback", async () => {
    const env = await setupEnvironment();

    // Create channel (strips leading '@')
    const createRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/channels",
        body: {
          channel_username: "@AmirBtcSignals",
          channel_title: "AmirBTC Official Signals",
          join_url: "https://t.me/AmirBtcSignals",
          display_order: 2,
          status: "active",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(createRes.status, 201);
    const createdBody = parseRpcBody(createRes.body);
    assert.equal(createdBody.status, "success");
    assert.equal(createdBody.channel.channel_username, "AmirBtcSignals");
    assert.equal(createdBody.channel.status, "active");
    assert.equal(createdBody.channel.is_active, true);
    const chId = createdBody.channel.id;
    const campId = createdBody.channel.campaign_id;

    // Public user route /api/advertisements/required-channels shows active channel
    const publicReqCh = await env.rpcHandler(
      { method: "GET", path: "/api/advertisements/required-channels" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(publicReqCh.status, 200);
    const reqList = parseRpcBody(publicReqCh.body).channels;
    assert.equal(reqList.some((c) => c.username === "AmirBtcSignals"), true);

    // Duplicate active username case-insensitive -> 409 CHANNEL_ALREADY_EXISTS
    const dupRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/channels",
        body: {
          channel_username: "amirbtcsignals",
          channel_title: "Dup Channel",
          join_url: "https://t.me/AmirBtcSignals",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(dupRes.status, 409);
    assert.equal(parseRpcBody(dupRes.body).code, "CHANNEL_ALREADY_EXISTS");

    // Simulate race condition hitting UNIQUE constraint directly on ad_channels INSERT -> must roll back orphan ad_campaigns row!
    const campaignsBeforeRace = await env.rawDb.get("SELECT COUNT(*) AS cnt FROM ad_campaigns");
    let skippedDupCheck = false;
    const racingProxy = env.createPublicDbProxy({
      async get(sql, params) {
        if (!skippedDupCheck && String(sql).includes("FROM ad_channels") && String(sql).includes("lower(channel_username)")) {
          skippedDupCheck = true;
          return null; // Simulate TOCTOU gap where pre-check returned null before unique constraint fires
        }
        return await env.rawDb.get(sql, params);
      },
      async all(sql, params) {
        return await env.rawDb.all(sql, params);
      },
      async run(sql, params) {
        return await env.rawDb.run(sql, params);
      },
    });
    const raceRes = await env.directHandlers.handleAdminCreateAdChannel({
      db: racingProxy,
      user: { id: ADS_MANAGER_ID },
      body: {
        channel_username: "amirbtcsignals",
        channel_title: "Race Dup Channel",
        join_url: "https://t.me/AmirBtcSignals",
      },
      headers: {},
      nowMs: env.getNowMs(),
      json: (payload, status = 200) => ({ status, body: payload }),
    });
    assert.equal(raceRes.status, 409);
    assert.equal(raceRes.body.code, "CHANNEL_ALREADY_EXISTS");
    const campaignsAfterRace = await env.rawDb.get("SELECT COUNT(*) AS cnt FROM ad_campaigns");
    assert.equal(campaignsAfterRace.cnt, campaignsBeforeRace.cnt, "Orphan ad_campaigns row must be rolled back on UNIQUE error");
    const badUserRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/channels",
        body: { channel_username: "ab", channel_title: "Short", join_url: "https://t.me/validname" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(badUserRes.status, 422);
    assert.equal(parseRpcBody(badUserRes.body).code, "INVALID_CHANNEL_USERNAME");

    const badTitleRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/channels",
        body: { channel_username: "valid_chan_99", channel_title: "<script>alert(1)</script>", join_url: "https://t.me/valid_chan_99" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.ok(badTitleRes.status === 422 || badTitleRes.status === 201);
    if (badTitleRes.status === 201) {
      const b = parseRpcBody(badTitleRes.body);
      assert.equal(b.channel.channel_title.includes("<script"), false);
      // Clean up test channel
      await env.rpcHandler(
        { method: "DELETE", path: `/api/admin/advertisements/channels/${b.channel.id}`, body: {} },
        env.makePlatformCtx(ADS_MANAGER_ID)
      );
    }

    const badUrlRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/channels",
        body: { channel_username: "valid_chan_99", channel_title: "Good", join_url: "https://evil.com/join" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(badUrlRes.status, 422);
    assert.equal(parseRpcBody(badUrlRes.body).code, "INVALID_JOIN_URL");
    const campaignsAfterValidation = await env.rawDb.get("SELECT COUNT(*) AS cnt FROM ad_campaigns");
    assert.equal(campaignsAfterValidation.cnt, campaignsBeforeRace.cnt);

    // Update channel
    const updRes = await env.rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/advertisements/channels/${chId}`,
        body: {
          channel_title: "AmirBTC VIP Channel",
          display_order: 1,
          status: "paused",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(updRes.status, 200);
    const updBody = parseRpcBody(updRes.body);
    assert.equal(updBody.channel.channel_title, "AmirBTC VIP Channel");
    assert.equal(updBody.channel.status, "paused");

    // Set status back to active via POST .../status
    const statusRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/advertisements/channels/${chId}/status`,
        body: { status: "active" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(statusRes.status, 200);
    assert.equal(parseRpcBody(statusRes.body).channel.status, "active");

    // List channels
    const listRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/advertisements/channels" },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(listRes.status, 200);
    assert.equal(parseRpcBody(listRes.body).channels.length, 1);

    // Delete channel cleans up ad_channels & ad_campaigns & records admin_logs
    const delRes = await env.rpcHandler(
      { method: "DELETE", path: `/api/admin/advertisements/channels/${chId}`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(delRes.status, 200);
    assert.equal(parseRpcBody(delRes.body).deleted, true);

    const chGone = await env.rawDb.get("SELECT id FROM ad_channels WHERE id = :id", { ":id": chId });
    const campGone = await env.rawDb.get("SELECT id FROM ad_campaigns WHERE id = :id", { ":id": campId });
    assert.equal(chGone, null);
    assert.equal(campGone, null);

    const logRow = await env.rawDb.get(
      "SELECT action, target_id FROM admin_logs WHERE action = 'ad_channel.delete' AND target_id = :id",
      { ":id": chId }
    );
    assert.equal(logRow?.target_id, chId);
  });

  it("4. Image Upload & Serving: supports WebP/PNG/JPEG/GIF/AVIF (avif & avis), rejects mif1/SVG/spoofed magic/oversize, serves cleanly", async () => {
    const env = await setupEnvironment();

    for (const kind of ["image/webp", "image/png", "image/jpeg", "image/gif", "image/avif", "image/avif-avis"]) {
      const expectedMime = kind === "image/avif-avis" ? "image/avif" : kind;
      const uploadRes = await env.rpcHandler(
        {
          method: "POST",
          path: "/api/admin/advertisements/upload-image",
          body: { data_uri: makeSampleImageDataUri(kind), content_type: expectedMime },
        },
        env.makePlatformCtx(ADS_MANAGER_ID)
      );
      assert.equal(uploadRes.status, 201, `Upload failed for ${kind}`);
      const upBody = parseRpcBody(uploadRes.body);
      assert.equal(upBody.status, "success");
      assert.equal(upBody.content_type, expectedMime);
      assert.match(upBody.image_url, /^\/api\/advertisements\/image\/img_[A-Za-z0-9_-]+$/);
      assert.equal(upBody.url, upBody.image_url);

      // Serve back through router GET /api/advertisements/image/:id
      const serveRes = await env.app.handleRequest({
        method: "GET",
        url: upBody.image_url,
        headers: {},
        nowMs: env.getNowMs(),
      });
      assert.equal(serveRes.status, 200, `Serve failed for ${kind}`);
      assert.equal(getHeader(serveRes, "content-type"), expectedMime);
      assert.equal(getHeader(serveRes, "x-content-type-options"), "nosniff");
    }

    // Rejections
    const missingImg = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(missingImg.status, 422);
    assert.equal(parseRpcBody(missingImg.body).code, "IMAGE_REQUIRED");

    const svgPayload = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`;
    const svgRes = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: svgPayload } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(svgRes.status, 422);
    assert.equal(parseRpcBody(svgRes.body).code, "UNSUPPORTED_IMAGE_TYPE");

    const mismatchRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/upload-image",
        body: { data_uri: makeSampleImageDataUri("image/png"), content_type: "image/jpeg" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(mismatchRes.status, 422);
    assert.equal(parseRpcBody(mismatchRes.body).code, "CONTENT_TYPE_MISMATCH");

    // Spoofed RIFF....WAVE claiming image/webp
    const wavBytes = Buffer.from("RIFF\x10\x00\x00\x00WAVEfmt ", "ascii");
    const spoofRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/upload-image",
        body: { data_uri: `data:image/webp;base64,${wavBytes.toString("base64")}` },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(spoofRes.status, 422);
    assert.equal(parseRpcBody(spoofRes.body).code, "INVALID_IMAGE_CONTENT");

    // Oversize > 500 KB (520 KB WebP) -> 422 IMAGE_TOO_LARGE
    const largeWebp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.alloc(520 * 1024, 0x41),
    ]);
    const oversizeRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/upload-image",
        body: { data_uri: `data:image/webp;base64,${largeWebp.toString("base64")}` },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(oversizeRes.status, 422);
    assert.equal(parseRpcBody(oversizeRes.body).code, "IMAGE_TOO_LARGE");
  });

  it("5. Popups Full CRUD, Validation, Status Toggle & Delete Cascade (incl. adp_shown cleanup)", async () => {
    const env = await setupEnvironment();

    // Validation failures
    const noTitle = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/popups", body: { description: "Body" } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(noTitle.status, 422);
    assert.equal(parseRpcBody(noTitle.body).code, "TITLE_REQUIRED");

    const noDesc = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/popups", body: { title: "Title only" } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(noDesc.status, 422);
    assert.equal(parseRpcBody(noDesc.body).code, "DESCRIPTION_REQUIRED");

    const badImg = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/popups",
        body: { title: "Bad Img", description: "Body", image_url: "http://insecure.local/a.png" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(badImg.status, 422);
    assert.equal(parseRpcBody(badImg.body).code, "INVALID_IMAGE_URL");

    const badBtn = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/popups",
        body: { title: "Bad Btn", description: "Body", button_url: "javascript:alert(1)" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(badBtn.status, 422);
    assert.equal(parseRpcBody(badBtn.body).code, "INVALID_BUTTON_URL");

    // Create popup
    const createRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/popups",
        body: {
          title: "Launch Promo",
          description: "Special bonus inside",
          image_url: "https://cdn.amirbtc.com/promo.webp",
          button_text: "Open Now",
          button_url: "https://t.me/AmirBtcTestBot",
          cooldown_seconds: 3600,
          status: "draft",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(createRes.status, 201);
    const createdPopup = parseRpcBody(createRes.body).popup;
    const popupId = createdPopup.id;
    const campaignId = createdPopup.campaign_id;

    // Update popup
    const updRes = await env.rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/advertisements/popups/${popupId}`,
        body: { title: "Updated Promo", description: "Updated body", show_once: false },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(updRes.status, 200);
    assert.equal(parseRpcBody(updRes.body).popup.title, "Updated Promo");
    assert.equal(parseRpcBody(updRes.body).popup.cooldown_seconds, 0);

    // Status -> active
    const statusRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/advertisements/popups/${popupId}/status`,
        body: { status: "active" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(statusRes.status, 200);
    assert.equal(parseRpcBody(statusRes.body).popup.status, "active");

    // Seed adp_shown tracking record & verify list returns popup
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES (:id, 'shown', '1', :now)`,
      { ":id": `adp_shown:${REGULAR_USER_ID}:${popupId}`, ":now": Math.floor(env.getNowMs() / 1000) }
    );
    const listRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/advertisements/popups" },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(listRes.status, 200);
    assert.equal(parseRpcBody(listRes.body).popups.length, 1);

    // Delete popup removes ad_popups, ad_campaigns, and adp_shown tracking records
    const delRes = await env.rpcHandler(
      { method: "DELETE", path: `/api/admin/advertisements/popups/${popupId}`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(delRes.status, 200);
    assert.equal(parseRpcBody(delRes.body).deleted, true);

    assert.equal(await env.rawDb.get("SELECT id FROM ad_popups WHERE id = :id", { ":id": popupId }), null);
    assert.equal(await env.rawDb.get("SELECT id FROM ad_campaigns WHERE id = :id", { ":id": campaignId }), null);
    assert.equal(
      await env.rawDb.get("SELECT id FROM app_content WHERE id = :id", {
        ":id": `adp_shown:${REGULAR_USER_ID}:${popupId}`,
      }),
      null
    );
  });

  it("6. Messages CRUD, /send Delivery (Audience, Preferences, R33 Tombstones, Queue+Notifs, CAS Cooldown, Claim Release, Zero Cloudflare/Direct-Bot)", async () => {
    const env = await setupEnvironment();
    const nowSec = Math.floor(env.getNowMs() / 1000);

    // Upload real WebP ad image to attach to message
    const upImg = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/upload-image",
        body: { data_uri: makeSampleImageDataUri("image/webp") },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    const uploadedUrl = parseRpcBody(upImg.body).image_url;

    // Seed diverse user cohort (channel_joined = 1 unless noted):
    // 1. REGULAR_USER_ID (330001): Free user
    // 2. 330002: Active VIP premium user, ch_promotions = 'both'
    // 3. 330003: Active VIP premium user, ch_promotions = 'none' (opted out)
    // 4. 330004: Expired VIP user (should be treated as FREE!)
    // 5. 330005: Tombstoned in deleted_users
    // 6. 330006: Active deletion claim LOCKED in app_content
    // 7. 330007: channel_joined = 0 (must not receive)
    const users = [
      { id: "330002", joined: 1, mStatus: "APPROVED", mLevel: "VIP", expireAt: nowSec + 86400, promoPref: "both" },
      { id: "330003", joined: 1, mStatus: "APPROVED", mLevel: "PREMIUM", expireAt: nowSec + 86400, promoPref: "none" },
      { id: "330004", joined: 1, mStatus: "APPROVED", mLevel: "VIP", expireAt: nowSec - 10, promoPref: "both" },
      { id: "330005", joined: 1, mStatus: "APPROVED", mLevel: "VIP", expireAt: nowSec + 86400, promoPref: "both" },
      { id: "330006", joined: 1, mStatus: null, mLevel: null, expireAt: null, promoPref: null },
      { id: "330007", joined: 0, mStatus: null, mLevel: null, expireAt: null, promoPref: null },
    ];

    for (const u of users) {
      await env.rawDb.run(
        `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
         VALUES (:uid, :uname, 'User', 'Cohort', :joined, :now, :now)`,
        { ":uid": u.id, ":uname": `u_${u.id}`, ":joined": u.joined, ":now": nowSec }
      );
      if (u.mStatus) {
        await env.rawDb.run(
          `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, created_at, updated_at)
           VALUES (:mid, :uid, :lvl, :st, :exp, :now, :now)`,
          {
            ":mid": `mu_${u.id}`,
            ":uid": u.id,
            ":lvl": u.mLevel,
            ":st": u.mStatus,
            ":exp": u.expireAt,
            ":now": nowSec,
          }
        );
      }
      if (u.promoPref) {
        await env.rawDb.run(
          `INSERT INTO notification_settings (user_id, ch_promotions, updated_at) VALUES (:uid, :pref, :now)`,
          { ":uid": u.id, ":pref": u.promoPref, ":now": nowSec }
        );
      }
    }

    // R33 tombstones for 330005 & 330006
    await env.rawDb.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until) VALUES ('330005', :now, :cd)`,
      { ":now": nowSec - 60, ":cd": nowSec + 86400 }
    );
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES (:id, 'LOCKED', :sec, :now)`,
      {
        ":id": "claim:acct_del:330006",
        ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 3600 }),
        ":now": nowSec,
      }
    );

    // Create message in draft status
    const createMsg = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/messages",
        body: {
          title: "Flash Ad Offer",
          body_text: "Check out our latest announcement!",
          image_url: uploadedUrl,
          button_text: "Open App",
          button_url: "https://t.me/AmirBtcTestBot",
          destinations: "both",
          target_audience: "all",
          status: "draft",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(createMsg.status, 201);
    const msgObj = parseRpcBody(createMsg.body).message;
    const msgId = msgObj.id;

    // Cannot send draft message -> 422 CAMPAIGN_NOT_ACTIVE
    const sendDraft = await env.rpcHandler(
      { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/send`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(sendDraft.status, 422);
    assert.equal(parseRpcBody(sendDraft.body).code, "CAMPAIGN_NOT_ACTIVE");

    // Activate message
    const actRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/advertisements/messages/${msgId}/status`,
        body: { status: "active" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(actRes.status, 200);
    assert.equal(parseRpcBody(actRes.body).message.status, "active");

    // Send message with audience='all'
    // Admins (7, all channel_joined=1, free) + REGULAR_USER_ID (free) + 330002 (VIP+both) + 330004 (expired VIP -> free) = 10 delivered!
    // 330003 skipped (VIP + ch_promotions='none')
    // 330005 skipped by SQL (deleted_users), 330006 skipped by SQL (claim:acct_del), 330007 skipped by SQL (channel_joined=0)
    const sendRes = await env.rpcHandler(
      { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/send`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(sendRes.status, 200);
    const sendBody = parseRpcBody(sendRes.body);
    assert.equal(sendBody.status, "success");
    assert.equal(sendBody.delivered, 10);
    assert.equal(sendBody.skipped_promotions_none, 1);
    assert.equal(sendBody.delivered_telegram, 10);
    assert.equal(sendBody.delivered_miniapp, 10);
    assert.equal(sendBody.claim_released, false);

    // Zero direct Telegram API calls & zero Cloudflare calls!
    assert.equal(env.sentMessages.length, 0);
    assert.equal(env.getCloudflareCallCount(), 0);

    // Verify tombstoned users NEVER got notifications or queue entries
    const tombNotif = await env.rawDb.all(
      "SELECT user_id FROM notifications WHERE user_id IN ('330005', '330006', '330003', '330007')"
    );
    assert.equal(tombNotif.length, 0);

    // Verify notification_queue payload & telegramExtra formatting
    const sampleQueue = await env.rawDb.get(
      "SELECT notification_id, payload FROM notification_queue WHERE user_id = '330002' LIMIT 1"
    );
    assert.ok(sampleQueue.notification_id.startsWith(`ad_msg_${msgId}_`));
    const parsedPayload = JSON.parse(sampleQueue.payload);
    assert.equal(parsedPayload.type, "promotion");
    assert.equal(parsedPayload.telegramExtra.photoUrl, `https://app.amirbtc.test${uploadedUrl}`);
    assert.equal(parsedPayload.telegramExtra.photo, `https://app.amirbtc.test${uploadedUrl}`);
    assert.deepEqual(parsedPayload.telegramExtra.reply_markup, {
      inline_keyboard: [[{ text: "Open App", url: "https://t.me/AmirBtcTestBot" }]],
    });

    // Immediate resend hits 5-minute CAS cooldown -> 409 CAMPAIGN_RECENTLY_SENT
    const resendCooldown = await env.rpcHandler(
      { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/send`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(resendCooldown.status, 409);
    assert.equal(parseRpcBody(resendCooldown.body).code, "CAMPAIGN_RECENTLY_SENT");
    assert.equal(parseRpcBody(resendCooldown.body).retry_after_seconds, 300);

    // Advance clock 300s and switch audience='premium' + destinations='mini_app'
    env.setNowMs(env.getNowMs() + 300_000);
    const updMsg = await env.rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/advertisements/messages/${msgId}`,
        body: { target_audience: "premium", destinations: "mini_app" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(updMsg.status, 200);

    // Clear notifications first to isolate assertions
    await env.rawDb.run("DELETE FROM notifications", {});
    await env.rawDb.run("DELETE FROM notification_queue", {});

    const sendPrem = await env.rpcHandler(
      { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/send`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(sendPrem.status, 200);
    const premBody = parseRpcBody(sendPrem.body);
    // Only 330002 is non-expired approved VIP with ch_promotions='both' (matches mini_app)! 330004 (expired) excluded!
    assert.equal(premBody.delivered, 1);
    assert.equal(premBody.delivered_miniapp, 1);
    assert.equal(premBody.delivered_telegram, 0);
    assert.equal(premBody.skipped_promotions_none, 1); // 330003 opted out

    // Test claim release when delivered === 0 (e.g. target_audience='premium', opt out 330002 too)
    env.setNowMs(env.getNowMs() + 305_000);
    await env.rawDb.run(
      "UPDATE notification_settings SET ch_promotions = 'none' WHERE user_id = '330002'",
      {}
    );
    const zeroDelivery = await env.rpcHandler(
      { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/send`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(zeroDelivery.status, 200);
    assert.equal(parseRpcBody(zeroDelivery.body).delivered, 0);
    assert.equal(parseRpcBody(zeroDelivery.body).claim_released, true);

    // Because claim was released, re-enabling 330002 allows immediate retry WITHOUT waiting 5 minutes!
    await env.rawDb.run(
      "UPDATE notification_settings SET ch_promotions = 'telegram' WHERE user_id = '330002'",
      {}
    );
    // Still destinations='mini_app' -> channel mismatch -> delivered 0 -> claim released
    const mismatchDelivery = await env.rpcHandler(
      { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/send`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(mismatchDelivery.status, 200);
    assert.equal(parseRpcBody(mismatchDelivery.body).skipped_channel_mismatch, 1);
    assert.equal(parseRpcBody(mismatchDelivery.body).claim_released, true);

    // List & Delete message
    const listMsgs = await env.rpcHandler(
      { method: "GET", path: "/api/admin/advertisements/messages" },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(listMsgs.status, 200);
    assert.equal(parseRpcBody(listMsgs.body).messages.length, 1);

    const delMsg = await env.rpcHandler(
      { method: "DELETE", path: `/api/admin/advertisements/messages/${msgId}`, body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(delMsg.status, 200);
    assert.equal(parseRpcBody(delMsg.body).deleted, true);
    assert.equal(await env.rawDb.get("SELECT id FROM ad_messages WHERE id = :id", { ":id": msgId }), null);
  });

  it("7. Error Handling: Invalid IDs (400), Missing IDs (404), Invalid JSON (400), & Delivery Claim Release on DB Failure", async () => {
    const env = await setupEnvironment();

    const invalidId = await env.rpcHandler(
      { method: "PUT", path: "/api/admin/advertisements/channels/x", body: { channel_title: "Y" } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(invalidId.status, 400);
    assert.equal(parseRpcBody(invalidId.body).code, "INVALID_ID");

    const notFound = await env.rpcHandler(
      { method: "DELETE", path: "/api/admin/advertisements/messages/adm_nonexistent99", body: {} },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(notFound.status, 404);
    assert.equal(parseRpcBody(notFound.body).code, "NOT_FOUND");

    const badJson = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/popups", body: "{not valid json" },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(badJson.status, 400);
    assert.equal(parseRpcBody(badJson.body).code, "INVALID_JSON_BODY");

    // Create active message then force DB failure during user batch query inside handleAdminSendAdMessage -> claim must be released
    const created = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/messages",
        body: { title: "Err Test", body_text: "Body", status: "active" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    const msgId = parseRpcBody(created.body).message.id;

    const failingDb = env.createPublicDbProxy({
      async get(sql, params) {
        return await env.rawDb.get(sql, params);
      },
      async all(sql, params) {
        if (String(sql).includes("FROM users u")) {
          throw new Error("Simulated SQLite read failure mid-send");
        }
        return await env.rawDb.all(sql, params);
      },
      async run(sql, params) {
        return await env.rawDb.run(sql, params);
      },
    });

    await assert.rejects(
      () =>
        env.directHandlers.handleAdminSendAdMessage(
          {
            db: failingDb,
            user: { id: ADS_MANAGER_ID },
            body: {},
            headers: {},
            nowMs: env.getNowMs(),
            json: (payload, status = 200) => ({ status, body: payload }),
          },
          msgId
        ),
      /Simulated SQLite read failure/
    );

    const afterFailRow = await env.rawDb.get(
      "SELECT last_processed_at FROM ad_messages WHERE id = :id",
      { ":id": msgId }
    );
    assert.equal(afterFailRow.last_processed_at, null, "CAS delivery claim must be released on mid-send exception");
  });

  it("8. Telegram Serverless V8 Runtime Purity Check: Zero Node Built-ins, Buffer, process.env, or Global URL", () => {
    const filesToCheck = [
      path.resolve(__dirname, "../tgcloud/lib/admin-commerce-ads.js"),
      path.resolve(__dirname, "../tgcloud/lib/router.js"),
      path.resolve(__dirname, "../tgcloud/endpoints/rpc.js"),
    ];

    const forbiddenPatterns = [
      { name: "node: import", re: /['"]node:[^'"]+['"]/ },
      { name: "require()", re: /\brequire\s*\(/ },
      { name: "process.env", re: /\bprocess\.env\b/ },
      { name: "Buffer.", re: /\bBuffer\.(from|alloc|concat|isBuffer|byteLength)\b/ },
      { name: "global URL/URLSearchParams", re: /\bnew\s+(?:URL|URLSearchParams)\s*\(/ },
    ];

    for (const filePath of filesToCheck) {
      const rawCode = fs.readFileSync(filePath, "utf8");
      const codeNoComments = rawCode
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const { name, re } of forbiddenPatterns) {
        assert.equal(
          re.test(codeNoComments),
          false,
          `Runtime purity violation (${name}) in ${path.relative(process.cwd(), filePath)}`
        );
      }
    }
  });

  it("9. URL Security & Phase 1 Campaign Regression Guard: permits .test test domains while blocking private/internal/SSRF URLs", async () => {
    const env = await setupEnvironment();

    // Phase 1 Campaign POST with .test domain must succeed (regression fix check)
    const campRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          title_fa: "کمپین تست",
          title_en: "Test Domain Campaign",
          image_url: "https://cdn.amirbtc.test/summer.webp",
          registration_url: "https://exchange.amirbtc.test/ref/amirbtc?src=camp1",
          starts_at: "2026-07-01T10:00:00Z",
          status: "DRAFT",
        },
      },
      env.makePlatformCtx(SUPER_ADMIN_ID)
    );
    assert.equal(campRes.status, 200);
    assert.equal(parseRpcBody(campRes.body).campaign.image_url, "https://cdn.amirbtc.test/summer.webp");

    // Phase 2C Popup & Message also permit HTTPS .test domain URLs
    const popupOk = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/popups",
        body: {
          title: "Test Domain Popup",
          description: "Valid .test image & button",
          image_url: "https://cdn.amirbtc.test/banner.webp",
          button_url: "https://app.amirbtc.test/offer",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(popupOk.status, 201);

    const msgOk = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/messages",
        body: {
          title: "Test Domain Msg",
          body_text: "Valid .test image & button",
          image_url: "https://cdn.amirbtc.test/msg.png",
          button_url: "https://app.amirbtc.test/promo",
        },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(msgOk.status, 201);

    // Private, internal, numeric-IP, IPv6, userinfo, and dangerous scheme URLs remain strictly blocked
    const dangerousHosts = [
      "https://localhost/a.webp",
      "https://sub.localhost/a.webp",
      "https://printer.local/a.webp",
      "https://service.internal/a.webp",
      "https://host.localdomain/a.webp",
      "https://router.lan/a.webp",
      "https://metadata.google.internal/a.webp",
      "https://host.docker.internal/a.webp",
      "https://127.0.0.1/a.webp",
      "https://10.0.0.1/a.webp",
      "https://169.254.169.254/a.webp",
      "https://192.168.1.1/a.webp",
      "https://2130706433/a.webp",
      "https://0177.0.0.1/a.webp",
      "https://0x7f.0.0.1/a.webp",
      "https://[::1]/a.webp",
      "https://user:pass@cdn.amirbtc.com/a.webp",
      "http://cdn.amirbtc.com/a.webp",
    ];
    for (const badImgUrl of dangerousHosts) {
      assert.equal(
        env.adminCommerceMod.isValidCampaignImageUrl(badImgUrl),
        false,
        `Campaign image_url must block ${badImgUrl}`
      );
      assert.equal(
        env.adminCommerceMod.isValidAdImageUrl(badImgUrl),
        false,
        `Ad image_url must block ${badImgUrl}`
      );
    }

    const dangerousButtons = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://localhost:3000/admin",
      "http://127.0.0.1/admin",
      "http://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://intranet.lan/login",
      "https://service.internal/hook",
    ];
    for (const badBtnUrl of dangerousButtons) {
      assert.equal(
        env.adminCommerceMod.isValidAdButtonUrl(badBtnUrl),
        false,
        `Ad button_url must block ${badBtnUrl}`
      );
      assert.equal(
        env.adminCommerceMod.isValidCampaignRegistrationUrl(badBtnUrl),
        false,
        `Campaign registration_url must block ${badBtnUrl}`
      );
    }
  });

  it("10. Audit Logs (admin_logs) on All 6 Update & Status Routes + Non-Fatal Error Resilience", async () => {
    const env = await setupEnvironment();

    // Create channel, popup, and message
    const chRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/channels",
        body: { channel_username: "audit_chan_1", channel_title: "Audit Chan", join_url: "https://t.me/audit_chan_1" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    const chId = parseRpcBody(chRes.body).channel.id;

    const popRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/popups",
        body: { title: "Audit Popup", description: "Popup Body" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    const popId = parseRpcBody(popRes.body).popup.id;

    const msgRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/messages",
        body: { title: "Audit Msg", body_text: "Msg Body" },
      },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    const msgId = parseRpcBody(msgRes.body).message.id;

    // Exercise all 6 Update and Status endpoints
    assert.equal(
      (
        await env.rpcHandler(
          { method: "PUT", path: `/api/admin/advertisements/channels/${chId}`, body: { channel_title: "Audit Chan 2" } },
          env.makePlatformCtx(ADS_MANAGER_ID)
        )
      ).status,
      200
    );
    assert.equal(
      (
        await env.rpcHandler(
          { method: "POST", path: `/api/admin/advertisements/channels/${chId}/status`, body: { status: "paused" } },
          env.makePlatformCtx(ADS_MANAGER_ID)
        )
      ).status,
      200
    );
    assert.equal(
      (
        await env.rpcHandler(
          { method: "PUT", path: `/api/admin/advertisements/popups/${popId}`, body: { title: "Audit Popup 2" } },
          env.makePlatformCtx(ADS_MANAGER_ID)
        )
      ).status,
      200
    );
    assert.equal(
      (
        await env.rpcHandler(
          { method: "POST", path: `/api/admin/advertisements/popups/${popId}/status`, body: { status: "active" } },
          env.makePlatformCtx(ADS_MANAGER_ID)
        )
      ).status,
      200
    );
    assert.equal(
      (
        await env.rpcHandler(
          { method: "PUT", path: `/api/admin/advertisements/messages/${msgId}`, body: { title: "Audit Msg 2" } },
          env.makePlatformCtx(ADS_MANAGER_ID)
        )
      ).status,
      200
    );
    assert.equal(
      (
        await env.rpcHandler(
          { method: "POST", path: `/api/admin/advertisements/messages/${msgId}/status`, body: { status: "active" } },
          env.makePlatformCtx(ADS_MANAGER_ID)
        )
      ).status,
      200
    );

    const expectedLogs = [
      ["ad_channel.update", "ad_channel", chId],
      ["ad_channel.status", "ad_channel", chId],
      ["ad_popup.update", "ad_popup", popId],
      ["ad_popup.status", "ad_popup", popId],
      ["ad_message.update", "ad_message", msgId],
      ["ad_message.status", "ad_message", msgId],
    ];
    for (const [action, targetType, targetId] of expectedLogs) {
      const row = await env.rawDb.get(
        `SELECT admin_id, action, target_type, target_id, details FROM admin_logs
         WHERE action = :action AND target_type = :targetType AND target_id = :targetId
         ORDER BY id DESC LIMIT 1`,
        { ":action": action, ":targetType": targetType, ":targetId": targetId }
      );
      assert.ok(row, `Expected admin_logs entry for ${action} (${targetId})`);
      assert.equal(row.admin_id, ADS_MANAGER_ID);
      const parsedDetails = JSON.parse(row.details);
      assert.equal(Object.prototype.hasOwnProperty.call(parsedDetails, "body_text"), false);
    }

    // Non-fatal resilience: if INSERT INTO admin_logs fails, primary Update & Status must still succeed cleanly
    const flakyAuditProxy = env.createPublicDbProxy({
      async get(sql, params) {
        return await env.rawDb.get(sql, params);
      },
      async all(sql, params) {
        return await env.rawDb.all(sql, params);
      },
      async run(sql, params) {
        if (String(sql).includes("INSERT INTO admin_logs")) {
          throw new Error("Simulated admin_logs write failure");
        }
        return await env.rawDb.run(sql, params);
      },
    });

    const resilientUpdate = await env.directHandlers.handleAdminUpdateAdChannel(
      {
        db: flakyAuditProxy,
        user: { id: ADS_MANAGER_ID },
        body: { channel_title: "Audit Resilient" },
        headers: {},
        nowMs: env.getNowMs(),
        json: (payload, status = 200) => ({ status, body: payload }),
      },
      chId
    );
    assert.equal(resilientUpdate.status, 200);
    assert.equal(resilientUpdate.body.channel.channel_title, "Audit Resilient");

    const resilientStatus = await env.directHandlers.handleAdminSetAdMessageStatus(
      {
        db: flakyAuditProxy,
        user: { id: ADS_MANAGER_ID },
        body: { status: "paused" },
        headers: {},
        nowMs: env.getNowMs(),
        json: (payload, status = 200) => ({ status, body: payload }),
      },
      msgId
    );
    assert.equal(resilientStatus.status, 200);
    assert.equal(resilientStatus.body.message.status, "paused");
  });

  it("11. Exact 500 KB Base64 Padding Boundaries (=, ==, none) & Fail-Closed AVIF (rejects mif1/HEIC/MP4/HTML-ftyp)", async () => {
    const env = await setupEnvironment();
    const MAX = 500 * 1024; // 512,000 bytes

    function makeSizedPngBuffer(totalBytes) {
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
      return Buffer.concat([header, Buffer.alloc(totalBytes - header.length, 0x2a)]);
    }

    // Exact 512,000 bytes (512000 % 3 === 2 -> single '=' padding): MUST SUCCEED
    const buf512000 = makeSizedPngBuffer(MAX);
    const b64_512000 = buf512000.toString("base64");
    assert.equal(b64_512000.endsWith("=") && !b64_512000.endsWith("=="), true);
    const res512000 = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: `data:image/png;base64,${b64_512000}` } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(res512000.status, 201, "Exact 500 KB (512000 bytes, '=' padding) must succeed");
    assert.equal(parseRpcBody(res512000.body).size_bytes, MAX);

    // 511,999 bytes (511999 % 3 === 1 -> '==' padding): MUST SUCCEED
    const buf511999 = makeSizedPngBuffer(MAX - 1);
    const b64_511999 = buf511999.toString("base64");
    assert.equal(b64_511999.endsWith("=="), true);
    const res511999 = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: `data:image/png;base64,${b64_511999}` } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(res511999.status, 201, "511,999 bytes ('==' padding) must succeed");
    assert.equal(parseRpcBody(res511999.body).size_bytes, MAX - 1);

    // 511,998 bytes (511998 % 3 === 0 -> no '=' padding): MUST SUCCEED
    const buf511998 = makeSizedPngBuffer(MAX - 2);
    const b64_511998 = buf511998.toString("base64");
    assert.equal(b64_511998.endsWith("="), false);
    const res511998 = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: `data:image/png;base64,${b64_511998}` } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(res511998.status, 201, "511,998 bytes (no padding) must succeed");
    assert.equal(parseRpcBody(res511998.body).size_bytes, MAX - 2);

    // 512,001 bytes (over limit by 1 byte) and 512,002 bytes -> MUST FAIL with 422 IMAGE_TOO_LARGE
    for (const overSize of [MAX + 1, MAX + 2]) {
      const overBuf = makeSizedPngBuffer(overSize);
      const overRes = await env.rpcHandler(
        { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: `data:image/png;base64,${overBuf.toString("base64")}` } },
        env.makePlatformCtx(ADS_MANAGER_ID)
      );
      assert.equal(overRes.status, 422, `${overSize} bytes must be rejected`);
      assert.equal(parseRpcBody(overRes.body).code, "IMAGE_TOO_LARGE");
    }

    // Malformed base64 padding characters mid-payload -> 422 INVALID_IMAGE_CONTENT
    const badPadRes = await env.rpcHandler(
      { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: "data:image/png;base64,iVB=ORw==" } },
      env.makePlatformCtx(ADS_MANAGER_ID)
    );
    assert.equal(badPadRes.status, 422);
    assert.equal(parseRpcBody(badPadRes.body).code, "INVALID_IMAGE_CONTENT");

    // Fail-closed AVIF checks: reject mif1 (HEIF/HEIC ambiguity), isom (MP4), heic, and HTML-prefixed ftypavif
    const invalidAvifBuffers = [
      Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypmif1", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("mif1heic", "ascii")]),
      Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypmif1", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("mif1avif", "ascii")]),
      Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypisom", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("isommp41", "ascii")]),
      Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from("ftypheic", "ascii"), Buffer.from([0, 0, 0, 0]), Buffer.from("mif1heic", "ascii")]),
      Buffer.concat([Buffer.from("<svg", "ascii"), Buffer.from("ftypavif", "ascii"), Buffer.from("><script>alert(1)</script>", "ascii")]),
    ];
    for (const buf of invalidAvifBuffers) {
      const res = await env.rpcHandler(
        { method: "POST", path: "/api/admin/advertisements/upload-image", body: { data_uri: `data:image/avif;base64,${buf.toString("base64")}` } },
        env.makePlatformCtx(ADS_MANAGER_ID)
      );
      assert.equal(res.status, 422);
      assert.equal(parseRpcBody(res.body).code, "INVALID_IMAGE_CONTENT");
    }
  });
});

