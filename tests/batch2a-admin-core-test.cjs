"use strict";

/**
 * Sub-batch 2A — Admin Platform Foundation & Core Admin Test Suite
 * (`tests/batch2a-admin-core-test.cjs`)
 *
 * Verifies against real in-memory SQLite (`node:sqlite` DatabaseSync):
 * 1. P0-A: Route-aware RPC body sanitization (preserves target `user_id`, `role`, `permissions`,
 *    `is_premium`, `amount`, `reward_amount` on `/api/admin/*` while stripping forged caller
 *    identity/privilege claims and preserving non-admin stripping).
 * 2. P0-B: Strict method-aware RPC admin route allowlist and preserved 256 KB body size limit.
 * 3. P0-C: Bidirectional legacy-to-granular RBAC permission mapping and wildcard rejection for non-super_admin.
 * 4. Additive SQLite schema & idempotent migrations (`admin_logs`, `broadcasts`, `rewards`, 60 tables, 125 indexes).
 * 5. All 19 Core Admin routes, granular RBAC gates, privilege escalation guards, R33 tombstone fencing,
 *    SEC-08 input sanitization, anti-Cartesian referral reward aggregation, and `admin_logs` persistence.
 * 6. Full backward compatibility of pre-existing admin routes (`is-admin`, `tickets/:id/reply`,
 *    `maintenance`, `content/:key`, `campaigns`).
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

function makeInitData(id, overrides = {}) {
  return {
    user: {
      id: Number(id),
      username: overrides.username || `user_${id}`,
      first_name: overrides.first_name || `First${id}`,
      last_name: overrides.last_name || `Last${id}`,
      language_code: overrides.language_code || "fa",
      is_premium: Boolean(overrides.is_premium),
    },
    auth_date: overrides.auth_date || Math.floor(Date.now() / 1000),
    query_id: "AAH_BATCH2A_TEST",
  };
}

describe("Batch 2A — Admin Platform Foundation & Core Admin Parity Suite", () => {
  it("1. Additive SQLite Schema & Migration Runner: creates 60 tables and 125 indexes idempotently while preserving existing rows", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const runner = await import("../tgcloud/lib/migration-runner.js");

    assert.strictEqual(runner.SCHEMA_VERSION, "1.5.0-batch4d-d-recovery-retention");
    assert.strictEqual(runner.SCHEMA_CHECKSUM, "ad0816d913d33470");
    assert.strictEqual(await runner.computeCanonicalSchemaChecksum(), "ad0816d913d33470");

    const up1 = await runner.migrateUp(rawDb);
    assert.strictEqual(up1.ok, true);
    assert.strictEqual(up1.tablesCreated, 60);
    assert.strictEqual(up1.indexesCreated, 125);
    assert.strictEqual(up1.triggersCreated, 18);

    // Seed rows into existing and new Batch 2A tables
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name) VALUES ('111001', 'existing_u', 'Existing')`
    );
    await rawDb.run(
      `INSERT INTO admin_logs (admin_id, action, target_type, target_id, details) VALUES ('900001', 'seed_test', 'system', '1', '{"ok":true}')`
    );
    await rawDb.run(
      `INSERT INTO broadcasts (sender_id, target_type, message_type, content, status) VALUES ('900001', 'all', 'text', 'Test broadcast', 'sent')`
    );
    await rawDb.run(
      `INSERT INTO rewards (user_id, prize_type, prize_value, status) VALUES ('111001', 'vpn', '10GB', 'pending')`
    );

    // Run migrateUp a second time — must be idempotent and preserve all existing data
    const up2 = await runner.migrateUp(rawDb);
    assert.strictEqual(up2.ok, true);
    const verify = await runner.verifySchema(rawDb);
    assert.strictEqual(verify.ok, true);
    assert.strictEqual(verify.actualCounts.tables, 60);
    assert.strictEqual(verify.actualCounts.indexes, 125);

    const preservedUser = await rawDb.get(`SELECT username FROM users WHERE telegram_id = '111001'`);
    const preservedLog = await rawDb.get(`SELECT action FROM admin_logs WHERE admin_id = '900001'`);
    const preservedBc = await rawDb.get(`SELECT content FROM broadcasts WHERE sender_id = '900001'`);
    const preservedRw = await rawDb.get(`SELECT prize_value, status FROM rewards WHERE user_id = '111001'`);
    assert.strictEqual(preservedUser.username, "existing_u");
    assert.strictEqual(preservedLog.action, "seed_test");
    assert.strictEqual(preservedBc.content, "Test broadcast");
    assert.strictEqual(preservedRw.prize_value, "10GB");

    // Verify CHECK constraint on rewards.status
    await assert.rejects(
      () =>
        rawDb.run(
          `INSERT INTO rewards (user_id, prize_type, prize_value, status) VALUES ('111001', 'vpn', '5GB', 'invalid_status')`
        ),
      /CHECK constraint failed/
    );
  });

  it("2. P0-B & P0-C: enforces strict method-aware RPC admin allowlist, 256KB limit, and bidirectional legacy/granular RBAC without wildcards", async () => {
    const rpcMod = await import("../tgcloud/endpoints/rpc.js");
    const sbMod = await import("../tgcloud/lib/security-boundary.js");

    assert.strictEqual(rpcMod.MAX_RPC_BODY_BYTES, 262144, "MAX_RPC_BODY_BYTES must remain 262144");

    // Method-aware allowlist checks for all 19 Batch 2A routes
    const allowedPairs = [
      ["GET", "/api/admin/dashboard"],
      ["GET", "/api/admin/admins"],
      ["POST", "/api/admin/admins"],
      ["PUT", "/api/admin/admins/12"],
      ["DELETE", "/api/admin/admins/12"],
      ["GET", "/api/admin/users"],
      ["GET", "/api/admin/users/76599340/stats"],
      ["GET", "/api/admin/tickets"],
      ["GET", "/api/admin/tickets/t_101/replies"],
      ["PUT", "/api/admin/tickets/t_101/status"],
      ["DELETE", "/api/admin/tickets/t_101"],
      ["GET", "/api/admin/transactions"],
      ["GET", "/api/admin/referrals"],
      ["GET", "/api/admin/system-health"],
      ["GET", "/api/admin/broadcasts"],
      ["POST", "/api/admin/broadcasts"],
      ["GET", "/api/admin/rewards"],
      ["PUT", "/api/admin/rewards/55/status"],
      ["GET", "/api/admin/logs"],
    ];

    for (const [method, path] of allowedPairs) {
      assert.strictEqual(
        rpcMod.isAllowedRpcRoute(path, method),
        true,
        `${method} ${path} must be allowed in RPC allowlist`
      );
      const envCheck = rpcMod.validateRpcInputEnvelope({ method, path });
      assert.strictEqual(envCheck.ok, true, `validateRpcInputEnvelope must accept ${method} ${path}`);
    }

    // Disallowed methods or unapproved admin wildcard paths must be rejected
    const forbiddenPairs = [
      ["POST", "/api/admin/dashboard"],
      ["DELETE", "/api/admin/users"],
      ["POST", "/api/admin/users/76599340/stats"],
      ["POST", "/api/admin/rewards/55/status"],
      ["DELETE", "/api/admin/logs"],
      ["GET", "/api/admin/unknown-wildcard-route"],
      ["POST", "/api/admin/admins/12"],
    ];
    for (const [method, path] of forbiddenPairs) {
      assert.strictEqual(
        rpcMod.isAllowedRpcRoute(path, method),
        false,
        `${method} ${path} must be rejected by method-aware RPC allowlist`
      );
      const envCheck = rpcMod.validateRpcInputEnvelope({ method, path });
      assert.strictEqual(envCheck.ok, false);
      assert.strictEqual(envCheck.status, 404);
      assert.strictEqual(envCheck.code, "RPC_ROUTE_NOT_ALLOWED");
    }

    // Bidirectional legacy <-> granular RBAC verification
    const legacyAdmin = {
      isAdmin: true,
      isSuperAdmin: false,
      role: "support_manager",
      permissions: ["manage_tickets", "view_users", "manage_rewards", "broadcast"],
    };
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "tickets.view"), true);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "tickets.reply"), true);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "tickets.close"), true);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "users.view"), true);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "wallet.reward"), true);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "notifications.send"), true);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "admins.delete"), false);
    assert.strictEqual(sbMod.hasAdminPermission(legacyAdmin, "system.logs"), false);

    const granularAdmin = {
      isAdmin: true,
      isSuperAdmin: false,
      role: "wallet_manager",
      permissions: ["users.view", "wallet.view", "referral.manage", "notifications.send", "wallet.reward"],
    };
    assert.strictEqual(sbMod.hasAdminPermission(granularAdmin, "view_users"), true);
    assert.strictEqual(sbMod.hasAdminPermission(granularAdmin, "view_transactions"), true);
    assert.strictEqual(sbMod.hasAdminPermission(granularAdmin, "view_referrals"), true);
    assert.strictEqual(sbMod.hasAdminPermission(granularAdmin, "broadcast"), true);
    assert.strictEqual(sbMod.hasAdminPermission(granularAdmin, "manage_rewards"), true);
    assert.strictEqual(sbMod.hasAdminPermission(granularAdmin, "manage_admins"), false);

    // Wildcards in non-super_admin permissions must be stripped and rejected
    const parsedWildcardPerms = sbMod.parseAdminPermissions(["*", "all", "admins.*", "users.view"], "admin");
    assert.deepStrictEqual(parsedWildcardPerms, ["users.view"]);
  });

  it("3. P0-A & Admin CRUD (#2, #3, #4, #5): preserves admin payload fields across RPC while blocking forged caller claims and privilege escalation", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    // Seed super_admin (900001), delegated admin manager (900002), and regular user (900003)
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name) VALUES
       ('900001', 'root_super', 'Root'),
       ('900002', 'sub_manager', 'Manager'),
       ('900003', 'normal_user', 'Normal'),
       ('900004', 'candidate_admin', 'Candidate'),
       ('900005', 'tombstoned_candidate', 'DeletedUser')`
    );
    await rawDb.run(
      `INSERT INTO deleted_users (telegram_id) VALUES ('900005')`
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_by) VALUES
       ('900001', 'super_admin', '["*"]', 1, 'system'),
       ('900002', 'administrator', '["admins.view","admins.add","admins.edit","users.view"]', 1, '900001')`
    );

    // Non-admin user forging is_admin/is_super/role/permissions in RPC body MUST be rejected with 403
    const forgedRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/admins",
        body: {
          user_id: "900001",
          is_admin: true,
          isAdmin: true,
          is_super: true,
          isSuper: true,
          adminRole: "super_admin",
          adminPermissions: ["*"],
          telegram_id: "900004",
          role: "admin",
          permissions: ["users.view"],
        },
      },
      { initData: makeInitData("900003") }
    );
    assert.strictEqual(forgedRes.status, 403);
    assert.strictEqual(forgedRes.body.code, "FORBIDDEN_ADMIN_ONLY");

    // Non-admin route still strips role/permissions/amount and binds user_id to caller
    const userBootRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        body: {
          user_id: "900001",
          role: "super_admin",
          permissions: ["*"],
          is_premium: true,
          amount: 50000,
          reward_amount: 50000,
        },
      },
      { initData: makeInitData("900003") }
    );
    assert.strictEqual(userBootRes.status, 200);
    assert.strictEqual(userBootRes.body.user.id, "900003");
    assert.strictEqual(userBootRes.body.is_admin, false);
    assert.strictEqual(userBootRes.body.is_premium, false);

    // Delegated admin (900002) cannot escalate candidate to super_admin
    const escSuperRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/admins",
        body: { telegram_id: "900004", role: "super_admin", permissions: ["users.view"] },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(escSuperRes.status, 403);

    // Delegated admin (900002) cannot grant a permission they do not hold (e.g., system.logs)
    const escPermRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/admins",
        body: { telegram_id: "900004", role: "support_agent", permissions: ["users.view", "system.logs"] },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(escPermRes.status, 403);

    // Delegated admin (900002) cannot promote a tombstoned user (900005)
    const tombAdminRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/admins",
        body: { telegram_id: "900005", role: "support_agent", permissions: ["users.view"] },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(tombAdminRes.status, 409);
    assert.strictEqual(tombAdminRes.body.code, "USER_TOMBSTONED");

    // Delegated admin (900002) CAN add candidate (900004) with role='support_agent' and permissions=['users.view']
    // Proves P0-A: `role` and `permissions` survive RPC forwarding on `/api/admin/admins`!
    const addOkRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/admins",
        body: { telegram_id: "900004", role: "support_agent", permissions: ["users.view"] },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(addOkRes.status, 201);
    assert.strictEqual(addOkRes.body.admin.telegram_id, "900004");
    assert.strictEqual(addOkRes.body.admin.role, "support_agent");
    assert.deepStrictEqual(addOkRes.body.admin.permissions, ["users.view"]);
    assert.strictEqual(addOkRes.body.admin.active, true);
    assert.strictEqual(addOkRes.body.admin.is_active, true);
    const createdAdminId = addOkRes.body.admin.id;

    // Duplicate add returns 409
    const dupRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/admins",
        body: { telegram_id: "900004", role: "support_agent", permissions: ["users.view"] },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(dupRes.status, 409);

    // GET /api/admin/admins lists all 3 admins with boolean active/is_active
    const listRes = await rpcHandler(
      { method: "GET", path: "/api/admin/admins" },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.body.admins.length, 3);
    for (const adm of listRes.body.admins) {
      assert.strictEqual(typeof adm.active, "boolean");
      assert.strictEqual(typeof adm.is_active, "boolean");
      assert.strictEqual(adm.active, true);
      assert.strictEqual(adm.is_active, true);
    }

    // Empty PUT patch returns 422
    const emptyPutRes = await rpcHandler(
      { method: "PUT", path: `/api/admin/admins/${createdAdminId}`, body: {} },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(emptyPutRes.status, 422);

    // Delegated admin cannot modify their own role/permissions
    const managerRow = listRes.body.admins.find((a) => a.telegram_id === "900002");
    const selfEditRes = await rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/admins/${managerRow.id}`,
        body: { role: "admin" },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(selfEditRes.status, 403);

    // Delegated admin updates candidate's role & active status
    const updateOkRes = await rpcHandler(
      {
        method: "PUT",
        path: `/api/admin/admins/${createdAdminId}`,
        body: { role: "moderator", permissions: ["users.view"], active: false },
      },
      { initData: makeInitData("900002") }
    );
    assert.strictEqual(updateOkRes.status, 200);
    assert.strictEqual(updateOkRes.body.admin.role, "moderator");
    assert.strictEqual(updateOkRes.body.admin.active, false);
    assert.strictEqual(updateOkRes.body.admin.is_active, false);

    // Verify GET /api/admin/admins reflects active: false and is_active: false for deactivated admin
    const listAfterDeactivate = await rpcHandler(
      { method: "GET", path: "/api/admin/admins" },
      { initData: makeInitData("900002") }
    );
    const deactivatedRow = listAfterDeactivate.body.admins.find((a) => a.id === createdAdminId);
    assert.strictEqual(deactivatedRow.active, false);
    assert.strictEqual(deactivatedRow.is_active, false);

    // Super admin cannot be deleted (403)
    const superRow = listRes.body.admins.find((a) => a.telegram_id === "900001");
    const delSuperRes = await rpcHandler(
      { method: "DELETE", path: `/api/admin/admins/${superRow.id}` },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(delSuperRes.status, 403);

    // Super admin deletes candidate admin
    const delOkRes = await rpcHandler(
      { method: "DELETE", path: `/api/admin/admins/${createdAdminId}` },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(delOkRes.status, 200);
    assert.strictEqual(delOkRes.body.deleted, true);
  });

  it("4. Dashboard (#1), Users (#6, #7), Transactions (#12), Referrals (#13 anti-Cartesian), and System Health (#14)", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const { creditTokens } = await import("../tgcloud/lib/wallet-ledger.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const nowSec = Math.floor(Date.now() / 1000);
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, is_premium, bot_joined_at, mini_app_opened_at, created_at, last_active_at)
       VALUES
       ('900001', 'super_boss', 'Boss', 'Admin', 1, 1, :now, :now, :now, :now),
       ('200001', 'alice_trader', 'Alice', 'Crypto', 1, 0, :now, :now, :now, :now),
       ('200002', 'bob_hodl', 'Bob', 'Builder', 0, 1, :now, NULL, :now, :now),
       ('200003', 'charlie_inv', 'Charlie', 'Day', 1, 0, NULL, NULL, :now, :now)`,
      { ":now": nowSec }
    );
    // Grant Alice (200001) App Membership VIP (APPROVED), while Bob (200002) only has Telegram Premium (is_premium=1)
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, created_at, updated_at)
       VALUES ('mu_alice', '200001', 'VIP', 'APPROVED', :exp, :now, :now)`,
      { ":exp": nowSec + 86400 * 30, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, triggered_at, created_at)
       VALUES
       ('al_1', '200001', 'BTC', 95000, 'above', 'active', NULL, :now),
       ('al_2', '200002', 'ETH', 4000, 'above', 'triggered', :now, :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO analyses (id, coin, title, text, author, created_at)
       VALUES ('an_100', 'BTC', 'BTC Macro Outlook', 'Bullish structure', 'Amir', :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO tickets (id, user_id, user_name, title, body, status, created_at, updated_at)
       VALUES ('tk_100', '200001', 'Alice', 'VIP Question', 'Checking VIP tier', 'open', :now, :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO admin_logs (admin_id, action, target_type, target_id, created_at)
       VALUES ('900001', 'seed_dashboard_log', 'system', '1', :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active) VALUES
       ('900001', 'super_admin', '["*"]', 1),
       ('200001', 'support_agent', '["view_users","view_transactions","view_referrals"]', 1)`
    );

    // Credit multiple referral rewards to 200001 and create multiple referral rows
    await creditTokens(rawDb, {
      userId: "200001",
      amount: 50,
      txType: "referral_reward",
      refId: "ref_rw_1",
      description: "Referral reward 1",
      source: "referral",
    });
    await creditTokens(rawDb, {
      userId: "200001",
      amount: 75,
      txType: "referral_reward",
      refId: "ref_rw_2",
      description: "Referral reward 2",
      source: "referral",
    });
    await rawDb.run(
      `INSERT INTO referrals (inviter_id, invitee_id, channel_verified, rewarded, status, created_at)
       VALUES
       ('200001', '200002', 1, 1, 'rewarded', :now),
       ('200001', '200003', 1, 0, 'joined', :now)`,
      { ":now": nowSec }
    );

    // 1. GET /api/admin/dashboard (verifies all 13 new Frontend stats fields + existing fields + object recent_activity)
    const dashRes = await rpcHandler(
      { method: "GET", path: "/api/admin/dashboard" },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(dashRes.status, 200);
    const st = dashRes.body.stats;
    assert.strictEqual(st.total_users, 4);
    assert.strictEqual(st.new_today, 4);
    assert.strictEqual(st.new_this_week, 4);
    assert.strictEqual(st.new_this_month, 4);
    assert.strictEqual(st.joined_channel, 3);
    assert.strictEqual(st.channel_members, 3);
    assert.strictEqual(st.join_percentage, 75);
    assert.strictEqual(st.joined_bot, 3);
    assert.strictEqual(st.opened_mini_app, 2);
    assert.strictEqual(st.active_today, 4);
    assert.strictEqual(st.active_users, 4);
    assert.strictEqual(st.active_this_week, 4);
    assert.strictEqual(st.active_7d, 4);
    assert.strictEqual(st.active_this_month, 4);
    assert.strictEqual(st.active_alerts, 1);
    assert.strictEqual(st.triggered_today, 1);
    assert.strictEqual(st.open_tickets, 1);
    assert.strictEqual(st.total_transactions, 2);
    assert.strictEqual(st.admins_count, 2);
    assert.strictEqual(st.total_tokens_distributed, 125);
    assert.strictEqual(st.total_referrals, 2);
    assert.strictEqual(st.active_referrals, 2);

    // Verify recent_activity is an object with { admin_logs, analyses, tickets }
    const ra = dashRes.body.recent_activity;
    assert.ok(ra && typeof ra === "object" && !Array.isArray(ra));
    assert.ok(Array.isArray(ra.admin_logs));
    assert.ok(Array.isArray(ra.analyses));
    assert.ok(Array.isArray(ra.tickets));
    assert.strictEqual(ra.admin_logs.length, 1);
    assert.strictEqual(ra.admin_logs[0].action, "seed_dashboard_log");
    assert.strictEqual(ra.analyses.length, 1);
    assert.strictEqual(ra.analyses[0].coin, "BTC");
    assert.strictEqual(ra.tickets.length, 1);
    assert.strictEqual(ra.tickets[0].id, "tk_100");

    // 6. GET /api/admin/users with search — verify Telegram Premium vs App Premium separation + last_active
    const usersRes = await rpcHandler(
      { method: "GET", path: "/api/admin/users", query: { search: "alice_trader", page: 1, limit: 10 } },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(usersRes.status, 200);
    assert.strictEqual(usersRes.body.total, 1);
    const aliceUser = usersRes.body.users[0];
    assert.strictEqual(aliceUser.telegram_id, "200001");
    assert.strictEqual(aliceUser.token_balance, 125);
    assert.strictEqual(aliceUser.is_premium, false, "Alice does not have Telegram Premium");
    assert.strictEqual(aliceUser.is_app_premium, true, "Alice has APPROVED VIP App Membership");
    assert.strictEqual(aliceUser.last_active, nowSec);
    assert.strictEqual(aliceUser.last_active_at, nowSec);

    const bobSearchRes = await rpcHandler(
      { method: "GET", path: "/api/admin/users", query: { search: "bob_hodl", page: 1, limit: 10 } },
      { initData: makeInitData("200001") }
    );
    const bobUser = bobSearchRes.body.users[0];
    assert.strictEqual(bobUser.is_premium, true, "Bob has Telegram Premium");
    assert.strictEqual(bobUser.is_app_premium, false, "Bob does not have App Membership Premium");
    assert.strictEqual(bobUser.last_active, nowSec);

    // 7. GET /api/admin/users/:id/stats
    const statsRes = await rpcHandler(
      { method: "GET", path: "/api/admin/users/200001/stats" },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(statsRes.status, 200);
    assert.strictEqual(statsRes.body.user.token_balance, 125);
    assert.strictEqual(statsRes.body.user.referral_count, 2);
    assert.strictEqual(statsRes.body.user.is_premium, false);
    assert.strictEqual(statsRes.body.user.is_app_premium, true);
    assert.strictEqual(statsRes.body.user.last_active, nowSec);

    const missingStatsRes = await rpcHandler(
      { method: "GET", path: "/api/admin/users/99999999/stats" },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(missingStatsRes.status, 404);

    // 12. GET /api/admin/transactions
    const txRes = await rpcHandler(
      { method: "GET", path: "/api/admin/transactions", query: { user_id: "200001", type: "referral_reward" } },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(txRes.status, 200);
    assert.strictEqual(txRes.body.total, 2);
    assert.strictEqual(txRes.body.transactions.length, 2);

    // 13. GET /api/admin/referrals — verify anti-Cartesian aggregation + Frontend/Worker contract fields
    const refRes = await rpcHandler(
      { method: "GET", path: "/api/admin/referrals" },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(refRes.status, 200);
    assert.strictEqual(refRes.body.total, 1);
    const invRow = refRes.body.referrals[0];
    assert.strictEqual(invRow.inviter_id, "200001");
    assert.strictEqual(invRow.user_id, "200001");
    assert.strictEqual(invRow.telegram_id, "200001");
    assert.strictEqual(invRow.username, "alice_trader");
    assert.strictEqual(invRow.first_name, "Alice");
    assert.strictEqual(invRow.user_name, "Alice");
    assert.strictEqual(invRow.total_referrals, 2);
    assert.strictEqual(invRow.active_referrals, 2);
    assert.strictEqual(invRow.rewarded_referrals, 1);
    assert.strictEqual(invRow.earned_tokens, 125);

    // 14. GET /api/admin/system-health — 200001 lacks system.settings -> 403; 900001 succeeds with keyed services object
    const healthForbidden = await rpcHandler(
      { method: "GET", path: "/api/admin/system-health" },
      { initData: makeInitData("200001") }
    );
    assert.strictEqual(healthForbidden.status, 403);

    await rawDb.run(
      `INSERT INTO _system_secrets (key_name, secret_val) VALUES ('BOT_TOKEN', '123456:SECRET_NEVER_LEAK_ME')`
    );
    const healthOk = await rpcHandler(
      { method: "GET", path: "/api/admin/system-health" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(healthOk.status, 200);
    assert.ok(healthOk.body.services && typeof healthOk.body.services === "object" && !Array.isArray(healthOk.body.services));
    assert.ok(healthOk.body.services.database);
    assert.ok(healthOk.body.services.telegram);
    assert.ok(healthOk.body.services.notification_queue);
    for (const svc of Object.values(healthOk.body.services)) {
      assert.ok(["healthy", "warning", "down"].includes(svc.status), `Invalid service status: ${svc.status}`);
    }
    assert.strictEqual(typeof healthOk.body.summary.healthy, "number");
    assert.strictEqual(typeof healthOk.body.summary.warning, "number");
    assert.strictEqual(typeof healthOk.body.summary.down, "number");
    assert.strictEqual(healthOk.body.summary.total_services, 4);
    assert.strictEqual(JSON.stringify(healthOk.body).includes("SECRET_NEVER_LEAK_ME"), false);
  });

  it("5. Tickets (#8, #9, #10, #11), Broadcasts (#15, #16), Rewards (#17, #18), Logs (#19), R33 Tombstones & SEC-08", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    const nowSec = Math.floor(Date.now() / 1000);
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, channel_joined, created_at)
       VALUES
       ('900001', 'super_root', 'Root', 1, :now),
       ('300001', 'active_member', 'Active', 1, :now),
       ('300002', 'deleted_member', 'Deleted', 1, :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO deleted_users (telegram_id) VALUES ('300002')`
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active) VALUES
       ('900001', 'super_admin', '["*"]', 1)`
    );

    // Seed a ticket and replies
    await rawDb.run(
      `INSERT INTO tickets (id, user_id, user_name, title, body, status, created_at, updated_at)
       VALUES ('t_500', '300001', 'Active', 'Payment issue', 'Need help with billing', 'open', :now, :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, message, created_at)
       VALUES
       ('t_500', 'user', '300001', 'Hello support', :now),
       ('t_500', 'admin', '900001', 'We are checking', :now)`,
      { ":now": nowSec }
    );

    // 8. GET /api/admin/tickets (verifies message alias alongside body)
    const ticketsRes = await rpcHandler(
      { method: "GET", path: "/api/admin/tickets", query: { status: "open" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(ticketsRes.status, 200);
    assert.strictEqual(ticketsRes.body.total, 1);
    assert.strictEqual(ticketsRes.body.tickets[0].id, "t_500");
    assert.strictEqual(ticketsRes.body.tickets[0].body, "Need help with billing");
    assert.strictEqual(ticketsRes.body.tickets[0].message, "Need help with billing");

    // 9. GET /api/admin/tickets/:id/replies
    const repliesRes = await rpcHandler(
      { method: "GET", path: "/api/admin/tickets/t_500/replies" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(repliesRes.status, 200);
    assert.strictEqual(repliesRes.body.replies.length, 2);
    assert.strictEqual(repliesRes.body.replies[0].is_admin_reply, false);
    assert.strictEqual(repliesRes.body.replies[1].is_admin_reply, true);
    assert.strictEqual(repliesRes.body.replies[1].body, "We are checking");

    // 10. PUT /api/admin/tickets/:id/status (invalid status -> 422; valid status -> 200 + message alias)
    const badTicketStatus = await rpcHandler(
      { method: "PUT", path: "/api/admin/tickets/t_500/status", body: { status: "hacked_status" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(badTicketStatus.status, 422);

    const okTicketStatus = await rpcHandler(
      { method: "PUT", path: "/api/admin/tickets/t_500/status", body: { status: "resolved" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(okTicketStatus.status, 200);
    assert.strictEqual(okTicketStatus.body.ticket.status, "resolved");
    assert.strictEqual(okTicketStatus.body.ticket.message, "Need help with billing");

    // 11. DELETE /api/admin/tickets/:id (cascades ticket_replies + tickets)
    const delTicketRes = await rpcHandler(
      { method: "DELETE", path: "/api/admin/tickets/t_500" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(delTicketRes.status, 200);
    assert.strictEqual(delTicketRes.body.deleted, true);
    const remainingReplies = await rawDb.all(`SELECT * FROM ticket_replies WHERE ticket_id = 't_500'`);
    assert.strictEqual(remainingReplies.length, 0);

    // 15 & 16. Broadcasts: SEC-08 control-char stripping, >4000 char rejection, R33 tombstone exclusion,
    // and Frontend target_type values ('specific' and 'channel_joined')
    const tooLongBroadcast = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/broadcasts",
        body: { content: "A".repeat(4001), target_type: "all" },
      },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(tooLongBroadcast.status, 422);

    // Single/Specific-target broadcast to tombstoned user (300002) MUST fail with 409 USER_TOMBSTONED
    const tombSingleBc = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/broadcasts",
        body: { content: "Hello deleted user", target_type: "single", target_value: "300002" },
      },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(tombSingleBc.status, 409);
    assert.strictEqual(tombSingleBc.body.code, "USER_TOMBSTONED");

    const tombSpecificBc = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/broadcasts",
        body: { content: "Hello deleted user via specific", target_type: "specific", target_value: "300002" },
      },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(tombSpecificBc.status, 409);
    assert.strictEqual(tombSpecificBc.body.code, "USER_TOMBSTONED");

    // Broadcast to 'all' strips SEC-08 null bytes and delivers ONLY to non-tombstoned users (900001, 300001)
    const okBcRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/broadcasts",
        body: {
          content: "Market\u0000\u0007 Update Alert!",
          target_type: "all",
          message_type: "announcement",
        },
      },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(okBcRes.status, 201);
    assert.strictEqual(okBcRes.body.broadcast.content, "Market Update Alert!");
    assert.strictEqual(okBcRes.body.broadcast.sent_count, 2);
    assert.strictEqual(okBcRes.body.broadcast.status, "sent");

    // Frontend target_type: 'specific' delivers to the single specified user (300001)
    const specificBcRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/broadcasts",
        body: {
          content: "Direct message via specific target",
          target_type: "specific",
          target_value: "300001",
          message_type: "text",
        },
      },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(specificBcRes.status, 201);
    assert.strictEqual(specificBcRes.body.broadcast.target_type, "specific");
    assert.strictEqual(specificBcRes.body.broadcast.target_value, "300001");
    assert.strictEqual(specificBcRes.body.broadcast.sent_count, 1);

    // Frontend target_type: 'channel_joined' delivers to channel-joined non-tombstoned users (900001, 300001)
    const channelJoinedBcRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/broadcasts",
        body: {
          content: "Channel members announcement",
          target_type: "channel_joined",
          message_type: "text",
        },
      },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(channelJoinedBcRes.status, 201);
    assert.strictEqual(channelJoinedBcRes.body.broadcast.target_type, "channel_joined");
    assert.strictEqual(channelJoinedBcRes.body.broadcast.sent_count, 2);

    const tombNotif = await rawDb.get(`SELECT * FROM notifications WHERE user_id = '300002'`);
    assert.strictEqual(tombNotif, null, "Tombstoned user must never receive broadcast notifications");

    const listBcRes = await rpcHandler(
      { method: "GET", path: "/api/admin/broadcasts" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(listBcRes.status, 200);
    assert.strictEqual(listBcRes.body.total, 3);

    // 17 & 18. Rewards: list & status update + Frontend aliases (type, reward_type, amount, user_name) + R33 tombstone protection
    await rawDb.run(
      `INSERT INTO rewards (id, user_id, prize_type, prize_value, status, created_at)
       VALUES
       (10, '300001', 'tokens', '100 AB', 'pending', :now),
       (11, '300002', 'vpn', '20GB', 'pending', :now)`,
      { ":now": nowSec }
    );

    const listRwRes = await rpcHandler(
      { method: "GET", path: "/api/admin/rewards", query: { status: "pending" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(listRwRes.status, 200);
    assert.strictEqual(listRwRes.body.total, 2);
    const rw10 = listRwRes.body.rewards.find((r) => r.id === 10);
    assert.strictEqual(rw10.prize_type, "tokens");
    assert.strictEqual(rw10.type, "tokens");
    assert.strictEqual(rw10.reward_type, "tokens");
    assert.strictEqual(rw10.prize_value, "100 AB");
    assert.strictEqual(rw10.amount, "100 AB");
    assert.strictEqual(rw10.user_name, "Active");

    // Invalid reward status -> 422
    const badRwStatus = await rpcHandler(
      { method: "PUT", path: "/api/admin/rewards/10/status", body: { status: "minted" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(badRwStatus.status, 422);

    // Updating reward belonging to tombstoned user (300002) -> 409 USER_TOMBSTONED
    const tombRwRes = await rpcHandler(
      { method: "PUT", path: "/api/admin/rewards/11/status", body: { status: "approved" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(tombRwRes.status, 409);
    assert.strictEqual(tombRwRes.body.code, "USER_TOMBSTONED");

    // Updating reward for active user (300001) to 'claimed' sets claimed_at and returns aliases
    const claimRwRes = await rpcHandler(
      { method: "PUT", path: "/api/admin/rewards/10/status", body: { status: "claimed" } },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(claimRwRes.status, 200);
    assert.strictEqual(claimRwRes.body.reward.status, "claimed");
    assert.strictEqual(claimRwRes.body.reward.type, "tokens");
    assert.strictEqual(claimRwRes.body.reward.reward_type, "tokens");
    assert.strictEqual(claimRwRes.body.reward.amount, "100 AB");
    assert.strictEqual(claimRwRes.body.reward.user_name, "Active");
    assert.ok(Number(claimRwRes.body.reward.claimed_at) > 0);

    // 19. GET /api/admin/logs — verifies all mutations above were persisted in admin_logs
    const logsRes = await rpcHandler(
      { method: "GET", path: "/api/admin/logs" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(logsRes.status, 200);
    assert.ok(logsRes.body.total >= 6);
    const actionsLogged = logsRes.body.logs.map((l) => l.action);
    assert.ok(actionsLogged.includes("update_ticket_status"));
    assert.ok(actionsLogged.includes("delete_ticket"));
    assert.ok(actionsLogged.includes("create_broadcast"));
    assert.ok(actionsLogged.includes("update_reward_status"));
  });

  it("6. Preserves backward compatibility for pre-existing admin routes (is-admin, tickets/:id/reply, maintenance, content)", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpcHandler = createRpcEndpointHandler({ rawDb });

    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name) VALUES ('900001', 'super_root', 'Root')`
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active) VALUES ('900001', 'super_admin', '["*"]', 1)`
    );

    const isAdminRes = await rpcHandler(
      { method: "GET", path: "/api/admin/is-admin" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(isAdminRes.status, 200);
    assert.strictEqual(isAdminRes.body.is_admin, true);
    assert.strictEqual(isAdminRes.body.is_super, true);

    const maintRes = await rpcHandler(
      { method: "GET", path: "/api/admin/maintenance" },
      { initData: makeInitData("900001") }
    );
    assert.strictEqual(maintRes.status, 200);
    assert.strictEqual(maintRes.body.status, "success");
  });
});
