// ============================================================================
// Batch 2C Phase 1 — Promo Campaigns Admin Test Suite
// (`tests/batch2c-admin-domains-test.cjs`)
// ============================================================================
// Exercises real SQLite (`node:sqlite` + `migrateUp`) + Router (`tgcloud/lib/router.js`)
// + RPC Gateway (`tgcloud/endpoints/rpc.js`) across all 9 Promo Campaigns Admin
// endpoints, RBAC permissions, validation & window guards, SSRF URL hardening,
// WebP magic-bytes + 500 KB upload limit + 1 MB upload-image RPC exception vs
// 256 KB general RPC cap, soft delete registration preservation, CSV export
// BOM/formula-injection/security headers, R33 tombstone masking, and audit logs.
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

const BOT_TOKEN = "888888:TEST_BATCH2C_SECRET_BOT_TOKEN";
const S2S_SECRET = "test_batch2c_s2s_hmac_shared_secret_key_32b";

const SUPER_ADMIN_ID = "910001";
const VIEWER_ADMIN_ID = "910002";
const MANAGER_ADMIN_ID = "910003";
const TICKET_ONLY_ADMIN_ID = "910004";
const REGULAR_USER_ID = "210001";
const TOMBSTONED_USER_ID = "210002";
const ACTIVE_CLAIM_USER_ID = "210003";

// Minimal valid VP8 WebP binary: RIFF + size + WEBP + VP8 + payload
function buildValidWebpBuffer(totalBytes = 42) {
  const size = Math.max(20, totalBytes);
  const buf = Buffer.alloc(size, 0x00);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(size - 8, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(Math.max(0, size - 20), 16);
  return buf;
}

function buildValidWebpDataUri(totalBytes = 42) {
  return `data:image/webp;base64,${buildValidWebpBuffer(totalBytes).toString("base64")}`;
}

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
        return { rowsAffected: 1, lastInsertRowid: 0 };
      }
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const info = stmt.run(bound);
      return {
        rowsAffected: Number(info.changes ?? 0),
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
    async sql(strings, ...values) {
      let query = "";
      for (let i = 0; i < strings.length; i++) {
        query += strings[i];
        if (i < values.length) query += "?";
      }
      const trimmed = query.trim();
      if (!trimmed) return { rows: [], rowsAffected: 0 };
      const stmt = sqlite.prepare(trimmed);
      const upper = trimmed.toUpperCase();
      if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA") || upper.includes("RETURNING")) {
        const rows = stmt.all(...values);
        return { rows, rowsAffected: rows.length };
      }
      const info = stmt.run(...values);
      return {
        rows: [],
        rowsAffected: Number(info.changes || 0),
        lastInsertRowid: info.lastInsertRowid,
      };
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
  params.set("query_id", "AAH_batch2c_test");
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

async function setupEnvironment(nowMs = 1785000000000) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");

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

  const nowSec = Math.floor(nowMs / 1000);
  let currentNowMs = nowMs;

  await rawDb.sql`
    INSERT INTO users (telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, created_at, updated_at)
    VALUES
      (${SUPER_ADMIN_ID}, 'superadmin_2c', 'Super', 'Admin', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${VIEWER_ADMIN_ID}, 'camp_viewer', 'Camp', 'Viewer', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${MANAGER_ADMIN_ID}, 'camp_manager', 'Camp', 'Manager', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${TICKET_ONLY_ADMIN_ID}, 'ticket_admin', 'Ticket', 'Admin', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${REGULAR_USER_ID}, 'reg_user', 'Ali', 'Rezaei', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${TOMBSTONED_USER_ID}, 'deleted_user_secret', 'Deleted', 'Person', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${ACTIVE_CLAIM_USER_ID}, 'claimed_user_secret', 'Claimed', 'Person', 'fa', 1, 0, ${nowSec}, ${nowSec})
  `;

  await rawDb.sql`
    INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
    VALUES
      (${SUPER_ADMIN_ID}, 'super_admin', '["*"]', 1, ${nowSec}, ${nowSec}),
      (${VIEWER_ADMIN_ID}, 'admin', '["campaigns.view"]', 1, ${nowSec}, ${nowSec}),
      (${MANAGER_ADMIN_ID}, 'admin', '["campaigns.manage"]', 1, ${nowSec}, ${nowSec}),
      (${TICKET_ONLY_ADMIN_ID}, 'admin', '["tickets.view"]', 1, ${nowSec}, ${nowSec})
  `;

  const app = routerMod.createTelegramServerlessApp({
    rawDb,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl: "https://app.amirbtc.test",
    telegramAppId: "app_test_2c",
    nowMs: () => currentNowMs,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl: "https://app.amirbtc.test",
    telegramAppId: "app_test_2c",
    nowMs: () => currentNowMs,
  });

  function makePlatformCtx(userId, username = "user") {
    return {
      nowMs: currentNowMs,
      initData: {
        auth_date: Math.floor(currentNowMs / 1000),
        query_id: "AAH_rpc_batch2c",
        user: {
          id: Number(userId),
          username,
          first_name: username,
          language_code: "fa",
          is_premium: false,
        },
      },
    };
  }

  function makeInitDataHeader(userId, username = "user") {
    return buildTelegramInitData(
      BOT_TOKEN,
      { id: Number(userId), username, first_name: username, language_code: "fa" },
      Math.floor(currentNowMs / 1000)
    );
  }

  return {
    rawDb,
    migrationMod,
    rpcMod,
    app,
    rpcHandler,
    makePlatformCtx,
    makeInitDataHeader,
    setNowMs(val) {
      currentNowMs = val;
    },
  };
}

describe("Batch 2C Phase 1 — Promo Campaigns Admin Parity & Security Suite", () => {
  it("1. Implements full Promo Campaigns Admin lifecycle (list, detail, create, update PUT/PATCH, status PUT/POST, soft delete)", async () => {
    const nowMs = 1785000000000;
    const env = await setupEnvironment(nowMs);
    const superCtx = () => env.makePlatformCtx(SUPER_ADMIN_ID, "superadmin_2c");

    // Create DRAFT campaign with explicit ISO-8601+TZ starts_at & ends_at
    const rCreate1 = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          title_fa: "کمپین تابستانی بیت‌کوین",
          title_en: "Bitcoin Summer Cup",
          summary_fa: "خلاصه کمپین",
          summary_en: "Cup summary",
          body_fa: "توضیحات کامل",
          body_en: "Full body description",
          image_url: "https://cdn.amirbtc.test/summer.webp",
          registration_url: "https://exchange.example.com/ref/amirbtc?src=camp1",
          starts_at: "2026-07-01T10:00:00Z",
          ends_at: "2026-07-31T23:59:59+03:30",
          status: "DRAFT",
        },
      },
      superCtx()
    );
    assert.equal(rCreate1.status, 200);
    assert.equal(rCreate1.body.status, "success");
    const c1 = rCreate1.body.campaign;
    assert.ok(c1 && c1.id);
    assert.equal(c1.status, "DRAFT");
    assert.equal(c1.registration_count, 0);
    assert.equal(c1.starts_at, "2026-07-01T10:00:00.000Z");
    assert.equal(c1.ends_at, "2026-07-31T20:29:59.000Z");

    // Create second PUBLISHED campaign
    const rCreate2 = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          id: "camp_eth_pro",
          title_fa: "چالش اتریوم",
          title_en: "Ethereum Pro Challenge",
          starts_at: "2026-07-10T00:00:00Z",
          status: "PUBLISHED",
        },
      },
      superCtx()
    );
    assert.equal(rCreate2.status, 200);
    assert.equal(rCreate2.body.campaign.id, "camp_eth_pro");
    assert.equal(rCreate2.body.campaign.status, "PUBLISHED");

    // Duplicate ID -> 409
    const rDup = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          id: "camp_eth_pro",
          title_fa: "تکراری",
          title_en: "Duplicate",
          starts_at: "2026-07-10T00:00:00Z",
        },
      },
      superCtx()
    );
    assert.equal(rDup.status, 409);
    assert.equal(rDup.body.code, "CAMPAIGN_ALREADY_EXISTS");

    // List all statuses + search + pagination
    const rListAll = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns", query: { page: "1", limit: "1" } },
      superCtx()
    );
    assert.equal(rListAll.status, 200);
    assert.equal(rListAll.body.status, "success");
    assert.equal(rListAll.body.total, 2);
    assert.equal(rListAll.body.limit, 1);
    assert.equal(rListAll.body.totalPages, 2);
    assert.equal(rListAll.body.items.length, 1);

    // Filter by status=DRAFT & search (case-insensitive + LIKE wildcard literal match)
    const rListDraft = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns", query: { status: "DRAFT", search: "summer" } },
      superCtx()
    );
    assert.equal(rListDraft.status, 200);
    assert.equal(rListDraft.body.total, 1);
    assert.equal(rListDraft.body.items[0].id, c1.id);

    // Wildcard `%` must NOT match everything
    const rSearchWild = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns", query: { search: "%" } },
      superCtx()
    );
    assert.equal(rSearchWild.status, 200);
    assert.equal(rSearchWild.body.total, 0);

    // Invalid status filter -> 400
    const rBadFilter = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns", query: { status: "ARCHIVED" } },
      superCtx()
    );
    assert.equal(rBadFilter.status, 400);
    assert.equal(rBadFilter.body.code, "INVALID_STATUS_FILTER");

    // Detail endpoint includes DRAFT + live registration count
    const rDetail = await env.rpcHandler(
      { method: "GET", path: `/api/admin/campaigns/${c1.id}` },
      superCtx()
    );
    assert.equal(rDetail.status, 200);
    assert.equal(rDetail.body.campaign.id, c1.id);
    assert.equal(rDetail.body.campaign.status, "DRAFT");

    // PUT partial update + clearing optional fields + PATCH alias
    const rPut = await env.rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/campaigns/${c1.id}`,
        body: { title_en: "Bitcoin Summer Cup V2", summary_fa: null, body_fa: null },
      },
      superCtx()
    );
    assert.equal(rPut.status, 200);
    assert.equal(rPut.body.campaign.title_en, "Bitcoin Summer Cup V2");
    assert.equal(rPut.body.campaign.summary_fa, null);
    assert.equal(rPut.body.campaign.body_fa, "");
    assert.equal(rPut.body.campaign.status, "DRAFT");

    const rPatch = await env.rpcHandler(
      {
        method: "PATCH",
        path: `/api/admin/campaigns/${c1.id}`,
        body: { registration_url: null },
      },
      superCtx()
    );
    assert.equal(rPatch.status, 200);
    assert.equal(rPatch.body.campaign.registration_url, null);

    // Block status update via PUT /:id
    const rBlockedStatusEdit = await env.rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/campaigns/${c1.id}`,
        body: { status: "PUBLISHED", title_en: "Sneaky" },
      },
      superCtx()
    );
    assert.equal(rBlockedStatusEdit.status, 400);
    assert.equal(rBlockedStatusEdit.body.code, "VALIDATION_ERROR");

    // Status transitions: illegal DRAFT -> STOPPED (409), legal DRAFT -> PUBLISHED -> STOPPED -> PUBLISHED
    const rIllegal = await env.rpcHandler(
      { method: "PUT", path: `/api/admin/campaigns/${c1.id}/status`, body: { status: "STOPPED" } },
      superCtx()
    );
    assert.equal(rIllegal.status, 409);
    assert.equal(rIllegal.body.code, "INVALID_STATUS_TRANSITION");

    const rPublish = await env.rpcHandler(
      { method: "PUT", path: `/api/admin/campaigns/${c1.id}/status`, body: { status: "PUBLISHED" } },
      superCtx()
    );
    assert.equal(rPublish.status, 200);
    assert.equal(rPublish.body.campaign.status, "PUBLISHED");

    // Idempotent no-op same-status
    const rSame = await env.rpcHandler(
      { method: "POST", path: `/api/admin/campaigns/${c1.id}/status`, body: { status: "PUBLISHED" } },
      superCtx()
    );
    assert.equal(rSame.status, 200);
    assert.equal(rSame.body.campaign.status, "PUBLISHED");

    // Register a regular user BEFORE stopping & soft deleting
    const rUserReg = await env.rpcHandler(
      { method: "POST", path: `/api/campaigns/${c1.id}/register` },
      env.makePlatformCtx(REGULAR_USER_ID, "reg_user")
    );
    assert.equal(rUserReg.status, 200);
    assert.equal(rUserReg.body.registered, true);

    const rStop = await env.rpcHandler(
      { method: "PUT", path: `/api/admin/campaigns/${c1.id}/status`, body: { status: "STOPPED" } },
      superCtx()
    );
    assert.equal(rStop.status, 200);
    assert.equal(rStop.body.campaign.status, "STOPPED");

    const rResume = await env.rpcHandler(
      { method: "POST", path: `/api/admin/campaigns/${c1.id}/status`, body: { status: "PUBLISHED" } },
      superCtx()
    );
    assert.equal(rResume.status, 200);
    assert.equal(rResume.body.campaign.status, "PUBLISHED");

    // Soft delete preserves registrations and enforces DELETED finality
    const rDel = await env.rpcHandler(
      { method: "DELETE", path: `/api/admin/campaigns/${c1.id}` },
      superCtx()
    );
    assert.equal(rDel.status, 200);
    assert.equal(rDel.body.deleted, true);
    assert.equal(rDel.body.id, c1.id);

    // Registration count & rows MUST remain preserved in DB
    const regCountRow = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM promo_campaign_registrations WHERE campaign_id = :cid`,
      { ":cid": c1.id }
    );
    assert.equal(Number(regCountRow.cnt), 1, "Soft delete must never cascade-delete registrations");

    // Admin detail still sees DELETED campaign; user list excludes it
    const rDeadDetail = await env.rpcHandler(
      { method: "GET", path: `/api/admin/campaigns/${c1.id}` },
      superCtx()
    );
    assert.equal(rDeadDetail.status, 200);
    assert.equal(rDeadDetail.body.campaign.status, "DELETED");
    assert.equal(rDeadDetail.body.campaign.registration_count, 1);

    const rUserList = await env.rpcHandler(
      { method: "GET", path: "/api/campaigns" },
      env.makePlatformCtx(REGULAR_USER_ID, "reg_user")
    );
    assert.equal(rUserList.status, 200);
    assert.ok(!rUserList.body.campaigns.some((c) => c.id === c1.id), "DELETED campaign must stay hidden from user API");

    // Mutations on DELETED campaign return 409
    assert.equal(
      (await env.rpcHandler({ method: "PUT", path: `/api/admin/campaigns/${c1.id}`, body: { title_en: "X" } }, superCtx())).status,
      409
    );
    assert.equal(
      (await env.rpcHandler({ method: "PUT", path: `/api/admin/campaigns/${c1.id}/status`, body: { status: "PUBLISHED" } }, superCtx())).status,
      409
    );
    assert.equal(
      (await env.rpcHandler({ method: "DELETE", path: `/api/admin/campaigns/${c1.id}` }, superCtx())).status,
      409
    );

    // Audit log entries verified in admin_logs
    const logs = await env.rawDb.all(
      `SELECT action, target_type, target_id FROM admin_logs WHERE target_type = 'promo_campaign' ORDER BY id ASC`
    );
    const actions = logs.map((l) => l.action);
    assert.ok(actions.includes("campaigns_admin.create"));
    assert.ok(actions.includes("campaigns_admin.update"));
    assert.ok(actions.includes("campaigns_admin.status"));
    assert.ok(actions.includes("campaigns_admin.delete"));
  });

  it("2. Enforces strict RBAC across all 9 Promo Campaigns Admin routes (campaigns.view vs campaigns.manage)", async () => {
    const env = await setupEnvironment();
    const superCtx = env.makePlatformCtx(SUPER_ADMIN_ID, "superadmin_2c");
    const viewerCtx = env.makePlatformCtx(VIEWER_ADMIN_ID, "camp_viewer");
    const managerCtx = env.makePlatformCtx(MANAGER_ADMIN_ID, "camp_manager");
    const ticketCtx = env.makePlatformCtx(TICKET_ONLY_ADMIN_ID, "ticket_admin");
    const userCtx = env.makePlatformCtx(REGULAR_USER_ID, "reg_user");

    const createRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          id: "rbac_camp_1",
          title_fa: "کمپین تست",
          title_en: "RBAC Test",
          starts_at: "2026-08-01T00:00:00Z",
          status: "DRAFT",
        },
      },
      superCtx
    );
    assert.equal(createRes.status, 200);

    // Regular user & ticket-only admin -> 403 everywhere
    const allChecks = [
      ["GET", "/api/admin/campaigns", undefined],
      ["GET", "/api/admin/campaigns/rbac_camp_1", undefined],
      ["GET", "/api/admin/campaigns/rbac_camp_1/registrations", undefined],
      ["GET", "/api/admin/campaigns/rbac_camp_1/registrations/export", undefined],
      ["POST", "/api/admin/campaigns", { title_fa: "ت", title_en: "T", starts_at: "2026-08-01T00:00:00Z" }],
      ["PUT", "/api/admin/campaigns/rbac_camp_1", { title_en: "Updated" }],
      ["PATCH", "/api/admin/campaigns/rbac_camp_1", { title_en: "Updated" }],
      ["PUT", "/api/admin/campaigns/rbac_camp_1/status", { status: "PUBLISHED" }],
      ["POST", "/api/admin/campaigns/rbac_camp_1/status", { status: "STOPPED" }],
      ["POST", "/api/admin/campaigns/upload-image", { data_uri: buildValidWebpDataUri() }],
      ["DELETE", "/api/admin/campaigns/rbac_camp_1", undefined],
    ];

    for (const [method, path, body] of allChecks) {
      const uRes = await env.rpcHandler({ method, path, body }, userCtx);
      assert.equal(uRes.status, 403, `Regular user denied on ${method} ${path}`);

      const tRes = await env.rpcHandler({ method, path, body }, ticketCtx);
      assert.equal(tRes.status, 403, `Ticket-only admin denied on ${method} ${path}`);
    }

    // Viewer admin: READ endpoints pass (200), WRITE endpoints denied (403)
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns" }, viewerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns/rbac_camp_1" }, viewerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns/rbac_camp_1/registrations" }, viewerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns/rbac_camp_1/registrations/export" }, viewerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "POST", path: "/api/admin/campaigns", body: { title_fa: "X", title_en: "X", starts_at: "2026-08-01T00:00:00Z" } }, viewerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "PUT", path: "/api/admin/campaigns/rbac_camp_1", body: { title_en: "X" } }, viewerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "PUT", path: "/api/admin/campaigns/rbac_camp_1/status", body: { status: "PUBLISHED" } }, viewerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "POST", path: "/api/admin/campaigns/upload-image", body: { data_uri: buildValidWebpDataUri() } }, viewerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "DELETE", path: "/api/admin/campaigns/rbac_camp_1" }, viewerCtx)).status, 403);

    // Manager admin: WRITE endpoints pass (200), READ endpoints denied (403)
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns" }, managerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns/rbac_camp_1" }, managerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns/rbac_camp_1/registrations" }, managerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "GET", path: "/api/admin/campaigns/rbac_camp_1/registrations/export" }, managerCtx)).status, 403);
    assert.equal((await env.rpcHandler({ method: "POST", path: "/api/admin/campaigns/upload-image", body: { data_uri: buildValidWebpDataUri() } }, managerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "PUT", path: "/api/admin/campaigns/rbac_camp_1", body: { title_en: "Manager Edit" } }, managerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "PUT", path: "/api/admin/campaigns/rbac_camp_1/status", body: { status: "PUBLISHED" } }, managerCtx)).status, 200);
    assert.equal((await env.rpcHandler({ method: "DELETE", path: "/api/admin/campaigns/rbac_camp_1" }, managerCtx)).status, 200);

    // Client-side privilege spoofing rejected
    const spoofed = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          title_fa: "Spoof",
          title_en: "Spoof",
          starts_at: "2026-08-01T00:00:00Z",
          is_admin: true,
          isAdmin: true,
          adminRole: "superadmin",
          adminPermissions: ["*"],
        },
      },
      userCtx
    );
    assert.equal(spoofed.status, 403);
  });

  it("3. Validates ISO-8601 timezone timestamps, field lengths, SEC-08 control-char stripping, and SSRF-safe URLs", async () => {
    const env = await setupEnvironment();
    const superCtx = env.makePlatformCtx(SUPER_ADMIN_ID, "superadmin_2c");

    // Reject omitted starts_at (fail-closed, no silent nowSec fallback), empty starts_at, missing timezone, invalid date format, ends_at <= starts_at, oversized title/summary/body, STOPPED/DELETED on create
    const rMissingStarts = await env.rpcHandler(
      { method: "POST", path: "/api/admin/campaigns", body: { title_fa: "تست", title_en: "Test", status: "PUBLISHED" } },
      superCtx
    );
    assert.equal(rMissingStarts.status, 400, "POST without starts_at must fail closed with 400");
    assert.equal(rMissingStarts.body.code, "VALIDATION_ERROR");
    assert.ok(
      Array.isArray(rMissingStarts.body.errors) && rMissingStarts.body.errors.some((e) => e.field === "starts_at"),
      "POST without starts_at must report validation error on field starts_at"
    );

    const badPayloads = [
      { title_fa: "تست", title_en: "Test" }, // omitted starts_at
      { title_fa: "تست", title_en: "Test", starts_at: "" }, // empty starts_at
      { title_fa: "تست", title_en: "Test", starts_at: "2026-08-01T10:00:00" }, // no TZ
      { title_fa: "تست", title_en: "Test", starts_at: "08/01/2026" },
      { title_fa: "تست", title_en: "Test", starts_at: null },
      { title_fa: "تست", title_en: "Test", starts_at: "2026-08-10T00:00:00Z", ends_at: "2026-08-10T00:00:00Z" },
      { title_fa: "تست", title_en: "Test", starts_at: "2026-08-10T00:00:00Z", ends_at: "2026-08-09T23:59:59Z" },
      { title_fa: "x".repeat(201), title_en: "Test", starts_at: "2026-08-01T00:00:00Z" },
      { title_fa: "تست", title_en: "Test", summary_en: "y".repeat(501), starts_at: "2026-08-01T00:00:00Z" },
      { title_fa: "تست", title_en: "Test", body_en: "z".repeat(5001), starts_at: "2026-08-01T00:00:00Z" },
      { title_fa: "تست", title_en: "Test", starts_at: "2026-08-01T00:00:00Z", status: "STOPPED" },
      { title_fa: "تست", title_en: "Test", starts_at: "2026-08-01T00:00:00Z", status: "DELETED" },
    ];
    for (const payload of badPayloads) {
      const res = await env.rpcHandler({ method: "POST", path: "/api/admin/campaigns", body: payload }, superCtx);
      assert.equal(res.status, 400, `Expected 400 for payload: ${JSON.stringify(payload).slice(0, 80)}`);
      assert.equal(res.body.code, "VALIDATION_ERROR");
    }

    // Reject SSRF / dangerous URLs for image_url and registration_url
    const badImageUrls = [
      "http://cdn.example.com/a.webp",
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "https://user:pass@cdn.example.com/a.webp",
      "https://localhost/a.webp",
      "https://127.0.0.1/a.webp",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/internal.webp",
      "https://192.168.1.5/internal.webp",
      "https://[::1]/internal.webp",
      "https://service.internal/x.webp",
      "https://2130706433/x.webp",
    ];
    for (const badImg of badImageUrls) {
      const r = await env.rpcHandler(
        {
          method: "POST",
          path: "/api/admin/campaigns",
          body: { title_fa: "تست", title_en: "Test", starts_at: "2026-08-01T00:00:00Z", image_url: badImg },
        },
        superCtx
      );
      assert.equal(r.status, 400, `Expected SSRF/unsafe image_url rejected: ${badImg}`);
    }

    const badRegUrls = [
      "javascript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "https://admin:secret@example.com/reg",
      "http://localhost:3000/reg",
      "https://127.0.0.1/reg",
      "https://172.16.0.1/reg",
      "https://[::1]/reg",
      "https://metadata.google.internal/reg",
    ];
    for (const badReg of badRegUrls) {
      const r = await env.rpcHandler(
        {
          method: "POST",
          path: "/api/admin/campaigns",
          body: { title_fa: "تست", title_en: "Test", starts_at: "2026-08-01T00:00:00Z", registration_url: badReg },
        },
        superCtx
      );
      assert.equal(r.status, 400, `Expected unsafe registration_url rejected: ${badReg}`);
    }

    // Valid internal adimg URL + HTTPS URL + control char sanitization
    const rOk = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          id: "sec08_clean_camp",
          title_fa: "کمپین\u0000 تست\u0007 فارسی",
          title_en: "Clean\u0000 Camp",
          image_url: "/api/advertisements/image/cmp_abc12345",
          registration_url: "https://partner.exchange.com/signup?ref=amir",
          starts_at: "2026-08-01T10:00:00Z",
        },
      },
      superCtx
    );
    assert.equal(rOk.status, 200);
    assert.equal(rOk.body.campaign.title_fa, "کمپین تست فارسی");
    assert.equal(rOk.body.campaign.title_en, "Clean Camp");

    // Explicit null on required title on UPDATE must return 400 VALIDATION_ERROR
    const rNullTitle = await env.rpcHandler(
      {
        method: "PUT",
        path: "/api/admin/campaigns/sec08_clean_camp",
        body: { title_en: null },
      },
      superCtx
    );
    assert.equal(rNullTitle.status, 400);
    assert.equal(rNullTitle.body.code, "VALIDATION_ERROR");

    // Merged window check when only ends_at is patched
    const rBadMergedWindow = await env.rpcHandler(
      {
        method: "PATCH",
        path: "/api/admin/campaigns/sec08_clean_camp",
        body: { ends_at: "2026-07-01T00:00:00Z" },
      },
      superCtx
    );
    assert.equal(rBadMergedWindow.status, 400);
    assert.equal(rBadMergedWindow.body.code, "VALIDATION_ERROR");
  });

  it("4. Handles WebP-only image upload, magic-bytes/500KB limits, serving round-trip, and RPC 1MB exception without relaxing 256KB global cap", async () => {
    const env = await setupEnvironment();
    const superCtx = env.makePlatformCtx(SUPER_ADMIN_ID, "superadmin_2c");

    // Constants check: global cap stays 256 KB
    assert.equal(env.rpcMod.MAX_RPC_BODY_BYTES, 262144);
    assert.equal(env.rpcMod.MAX_UPLOAD_IMAGE_RPC_BODY_BYTES, 1048576);

    // Reject missing data_uri -> 422 IMAGE_REQUIRED
    const rMissing = await env.rpcHandler(
      { method: "POST", path: "/api/admin/campaigns/upload-image", body: {} },
      superCtx
    );
    assert.equal(rMissing.status, 422);
    assert.equal(rMissing.body.code, "IMAGE_REQUIRED");

    // Reject PNG / JPG / SVG -> 422 WEBP_REQUIRED
    for (const uri of [
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
      "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD//gA=",
      "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==",
      "not-a-data-uri",
    ]) {
      const rNonWebp = await env.rpcHandler(
        { method: "POST", path: "/api/admin/campaigns/upload-image", body: { data_uri: uri } },
        superCtx
      );
      assert.equal(rNonWebp.status, 422);
      assert.equal(rNonWebp.body.code, "WEBP_REQUIRED");
    }

    // Reject fake WebP (declared image/webp but PNG/garbage bytes) -> 422 UPLOAD_FAILED
    const rFakeWebp = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns/upload-image",
        body: { data_uri: "data:image/webp;base64,iVBORw0KGgoAAAANSUhEUgAA" },
      },
      superCtx
    );
    assert.equal(rFakeWebp.status, 422);
    assert.equal(rFakeWebp.body.code, "UPLOAD_FAILED");

    // Reject > 500 KB binary WebP (500 * 1024 + 1 bytes -> ~683 KB JSON < 1 MB RPC limit, caught by 500 KB binary check)
    const oversizeWebp = buildValidWebpDataUri(500 * 1024 + 1);
    const rTooBigBin = await env.rpcHandler(
      { method: "POST", path: "/api/admin/campaigns/upload-image", body: { data_uri: oversizeWebp } },
      superCtx
    );
    assert.equal(rTooBigBin.status, 422);
    assert.equal(rTooBigBin.body.code, "UPLOAD_FAILED");

    // Reject > 1 MB RPC body even on upload-image
    const hugeRpc = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns/upload-image",
        body: { data_uri: `data:image/webp;base64,${"A".repeat(1048576)}` },
      },
      superCtx
    );
    assert.equal(hugeRpc.status, 413);
    assert.equal(hugeRpc.body.code, "RPC_PAYLOAD_TOO_LARGE");

    // Normal RPC routes STILL enforce strict 256 KB cap
    const rCreateTooBig = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: {
          title_fa: "ب",
          title_en: "Big",
          starts_at: "2026-08-01T00:00:00Z",
          body_en: "x".repeat(262144),
        },
      },
      superCtx
    );
    assert.equal(rCreateTooBig.status, 413);
    assert.equal(rCreateTooBig.body.code, "RPC_PAYLOAD_TOO_LARGE");

    // Large valid WebP (e.g. 380 KB binary -> ~507 KB JSON > 256 KB, <= 1 MB) MUST succeed via upload-image RPC
    const largeValidBuf = buildValidWebpBuffer(380 * 1024);
    const largeValidUri = `data:image/webp;base64,${largeValidBuf.toString("base64")}`;
    const rUpload = await env.rpcHandler(
      { method: "POST", path: "/api/admin/campaigns/upload-image", body: { data_uri: largeValidUri } },
      superCtx
    );
    assert.equal(rUpload.status, 200);
    assert.equal(rUpload.body.status, "success");
    assert.match(rUpload.body.url, /^\/api\/advertisements\/image\/cmp_[a-z0-9_]+$/);

    // Round-trip via GET /api/advertisements/image/:id returns exact WebP bytes
    const rServe = await env.app.handleRequest({
      method: "GET",
      url: rUpload.body.url,
    });
    assert.equal(rServe.status, 200);
    assert.equal(rServe.headers.get("Content-Type"), "image/webp");
    const servedBytes = Buffer.from(await rServe.arrayBuffer());
    assert.equal(servedBytes.equals(largeValidBuf), true);

    // Audit log written for upload
    const uploadLog = await env.rawDb.get(
      `SELECT action, target_type FROM admin_logs WHERE action = 'campaigns_admin.upload_image' LIMIT 1`
    );
    assert.ok(uploadLog);

    // Method allowlist in RPC rejects unsupported methods cleanly
    assert.equal(env.rpcMod.isAllowedRpcRoute("/api/admin/campaigns", "GET"), true);
    assert.equal(env.rpcMod.isAllowedRpcRoute("/api/admin/campaigns", "POST"), true);
    assert.equal(env.rpcMod.isAllowedRpcRoute("/api/admin/campaigns", "DELETE"), false);
    assert.equal(env.rpcMod.isAllowedRpcRoute("/api/admin/campaigns/upload-image", "POST"), true);
    assert.equal(env.rpcMod.isAllowedRpcRoute("/api/admin/campaigns/upload-image", "GET"), false);

    // Reserved 'upload-image' cannot be created as campaign id or swallowed by :id router matcher
    const rReservedId = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns",
        body: { id: "upload-image", title_fa: "ت", title_en: "T", starts_at: "2026-08-01T00:00:00Z" },
      },
      superCtx
    );
    assert.equal(rReservedId.status, 400);
    assert.equal(rReservedId.body.code, "VALIDATION_ERROR");
  });

  it("5. Lists paginated registrations, enforces R33 tombstone masking, and exports hardened CSV with BOM and formula-injection guard", async () => {
    const nowMs = 1785000000000;
    const nowSec = Math.floor(nowMs / 1000);
    const env = await setupEnvironment(nowMs);
    const viewerCtx = env.makePlatformCtx(VIEWER_ADMIN_ID, "camp_viewer");

    // Seed published campaign & registrations including malicious CSV characters + deleted_users tombstone + active deletion claim
    await env.rawDb.sql`
      INSERT INTO promo_campaigns (id, title_fa, title_en, starts_at, status, created_at, updated_at)
      VALUES ('csv_camp', 'کمپین خروجی', 'CSV Campaign', ${nowSec - 100}, 'PUBLISHED', ${nowSec - 100}, ${nowSec - 100})
    `;

    // User with dangerous CSV formula injection payloads
    await env.rawDb.sql`
      UPDATE users
      SET username = '=cmd|'' /C calc''!A0', first_name = '+Am,ir', last_name = '@O"Brian'
      WHERE telegram_id = ${REGULAR_USER_ID}
    `;

    // Tombstone + active deletion claim locks for R33 verification
    await env.rawDb.sql`
      INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
      VALUES (${TOMBSTONED_USER_ID}, ${nowSec - 50}, ${nowSec + 100000})
    `;
    await env.rawDb.sql`
      INSERT INTO app_content (id, title, sections, updated_at, updated_by)
      VALUES (${`claim:acct_del:${ACTIVE_CLAIM_USER_ID}`}, 'LOCKED', ${JSON.stringify({ state: "PENDING", lease_until: nowSec + 600 })}, ${nowSec}, 'system')
    `;

    await env.rawDb.sql`
      INSERT INTO promo_campaign_registrations (campaign_id, telegram_id, registered_at)
      VALUES
        ('csv_camp', ${REGULAR_USER_ID}, ${nowSec - 30}),
        ('csv_camp', ${TOMBSTONED_USER_ID}, ${nowSec - 20}),
        ('csv_camp', ${ACTIVE_CLAIM_USER_ID}, ${nowSec - 10})
    `;

    // Paginated registrations JSON (page=1, limit=2 -> 2 items, total=3, totalPages=2)
    const rRegsPage1 = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns/csv_camp/registrations", query: { page: "1", limit: "2" } },
      viewerCtx
    );
    assert.equal(rRegsPage1.status, 200);
    assert.equal(rRegsPage1.body.campaign_id, "csv_camp");
    assert.equal(rRegsPage1.body.registration_count, 3);
    assert.equal(rRegsPage1.body.total, 3);
    assert.equal(rRegsPage1.body.totalPages, 2);
    assert.equal(rRegsPage1.body.items.length, 2);

    // Tombstoned & active deletion-claim users have null PII while preserving historical count
    for (const item of rRegsPage1.body.items) {
      assert.equal(item.username, null, "R33 tombstoned/claimed user username must be masked");
      assert.equal(item.first_name, null, "R33 tombstoned/claimed user first_name must be masked");
      assert.equal(item.last_name, null, "R33 tombstoned/claimed user last_name must be masked");
    }

    const rRegsPage2 = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns/csv_camp/registrations", query: { page: "2", limit: "2" } },
      viewerCtx
    );
    assert.equal(rRegsPage2.status, 200);
    assert.equal(rRegsPage2.body.items.length, 1);
    assert.equal(rRegsPage2.body.items[0].telegram_id, REGULAR_USER_ID);
    assert.equal(rRegsPage2.body.items[0].first_name, "+Am,ir");

    // Raw HTTP CSV export response check (UTF-8 BOM bytes, security headers, formula escaping)
    const rCsvRaw = await env.app.handleRequest({
      method: "GET",
      url: "/api/admin/campaigns/csv_camp/registrations/export",
      nowMs,
      headers: { "X-Telegram-Init-Data": env.makeInitDataHeader(VIEWER_ADMIN_ID, "camp_viewer") },
    });
    assert.equal(rCsvRaw.status, 200);
    assert.match(rCsvRaw.headers.get("Content-Type") || "", /text\/csv; charset=utf-8/);
    assert.equal(
      rCsvRaw.headers.get("Content-Disposition"),
      'attachment; filename="campaign-registrations-csv_camp.csv"'
    );
    assert.match(rCsvRaw.headers.get("Cache-Control") || "", /no-store/);
    assert.equal(rCsvRaw.headers.get("X-Content-Type-Options"), "nosniff");

    const rawBytes = new Uint8Array(await rCsvRaw.arrayBuffer());
    assert.equal(rawBytes[0], 0xef);
    assert.equal(rawBytes[1], 0xbb);
    assert.equal(rawBytes[2], 0xbf);

    const decoded = new TextDecoder("utf-8").decode(rawBytes);
    const lines = decoded.split("\n");
    assert.equal(lines[0], "Registration ID,Telegram ID,Username,First Name,Last Name,Registered At");
    // Ensure tombstoned users' secret names never leak in CSV
    assert.ok(!decoded.includes("deleted_user_secret"));
    assert.ok(!decoded.includes("claimed_user_secret"));
    // Formula neutralization & quote escaping on REGULAR_USER_ID row
    assert.ok(decoded.includes("'=cmd|"));
    assert.ok(decoded.includes("'+Am,ir"));
    assert.ok(decoded.includes("'@O\"\"Brian"));

    // RPC CSV export also returns 200 with security headers
    const rCsvRpc = await env.rpcHandler(
      { method: "GET", path: "/api/admin/campaigns/csv_camp/registrations/export" },
      viewerCtx
    );
    assert.equal(rCsvRpc.status, 200);
    assert.equal(
      rCsvRpc.headers["content-disposition"],
      'attachment; filename="campaign-registrations-csv_camp.csv"'
    );
    assert.ok(String(rCsvRpc.body).includes("'=cmd|"));

    // Clean teardown
    await env.migrationMod.migrateDown(env.rawDb, {
      confirm: "CONFIRM_DESTRUCTIVE_ROLLBACK",
      allowUnprefixed: true,
    });
  });
});
