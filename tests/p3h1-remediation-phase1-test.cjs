"use strict";

/**
 * P3-H.1 / P3-H.5 — Comprehensive Security Remediation Verification Suite
 *
 * Covers:
 * 1. Shared RBAC helpers (`VALID_ADMIN_ROLES`, `normalizeAdminRole`, `parseAdminPermissions`,
 *    `hasAdminPermission`, `evaluateAdminAuthorization`) including strict non-promotion of
 *    legacy `superadmin` -> `admin` and wildcard stripping for non-`super_admin` roles.
 * 2. `POST /api/ledger_snapshot` (`wallet.view` permission gate, active `super_admin` bypass,
 *    fail-closed refusal for `superadmin`/`["all"]`, `admin`/`["*"]`, inactive & unknown roles).
 * 3. `POST /api/bootstrap` (`system.maintenance` permission gate, active `super_admin` bypass,
 *    fail-closed `EndpointError("FORBIDDEN_ADMIN_ONLY")` for missing/wildcard/legacy/unknown roles).
 * 4. Router & Hybrid RBAC, removal of `configuredAdminSet` DB bypass, `/api/admin/is-admin`
 *    canonical RBAC output, campaign view/manage split, hybrid ticket permissions, and `rpc.js`
 *    privileged body-field stripping.
 * 5. Fail-closed Staging Vault identity (`getStagingIdentity`, `resolveRuntimeStagingIdentity`),
 *    isolation of `/start` & `check_join` across native handlers and HTTP webhook (`/telegram`).
 * 6. `/api/charts/resolve`, `/api/market/overview`, and V8 static runtime safety audit across
 *    modified `tgcloud/` modules.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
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
              if (active && typeof active[prop] === "function") {
                return (...args) => active[prop](...args);
              }
              return active ? active[prop] : undefined;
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
        source: `
          export class EndpointError extends Error {
            constructor(description, parameters = {}) {
              super(description);
              this.name = "EndpointError";
              this.parameters = parameters || {};
            }
          }
          export default { EndpointError };
        `,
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
  sqliteDb.exec("PRAGMA foreign_keys = ON;");
  function normalizeParams(sql, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return {};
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
    async exec(sql) {
      sqliteDb.exec(String(sql));
      return { ok: true };
    },
    async run(sql, params = {}) {
      const trimmed = String(sql).trim();
      const bound = normalizeParams(trimmed, params);
      if (Object.keys(bound).length === 0 && !/[:@$]\w+/.test(trimmed)) {
        sqliteDb.exec(trimmed);
        return { rowsAffected: Number(sqliteDb.changes || 0), lastInsertRowid: 0 };
      }
      const stmt = sqliteDb.prepare(trimmed);
      const res = stmt.run(bound);
      return {
        rowsAffected: Number(res.changes || 0),
        lastInsertRowid: Number(res.lastInsertRowid || 0),
      };
    },
    async get(sql, params = {}) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const row = stmt.get(normalizeParams(trimmed, params));
      return row === undefined ? null : row;
    },
    async all(sql, params = {}) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      return stmt.all(normalizeParams(trimmed, params));
    },
  };
}

const REPO_ROOT = path.resolve(__dirname, "..");

async function loadModules() {
  const securityBoundary = await import(path.join(REPO_ROOT, "tgcloud/lib/security-boundary.js"));
  const secretsVault = await import(path.join(REPO_ROOT, "tgcloud/lib/secrets-vault.js"));
  const bootstrapLib = await import(path.join(REPO_ROOT, "tgcloud/lib/bootstrap.js"));
  const stagingConfig = await import(path.join(REPO_ROOT, "tgcloud/lib/staging-config.js"));
  const routerMod = await import(path.join(REPO_ROOT, "tgcloud/lib/router.js"));
  const ledgerMod = await import(path.join(REPO_ROOT, "tgcloud/endpoints/ledger_snapshot.js"));
  const bootstrapEndpoint = await import(path.join(REPO_ROOT, "tgcloud/endpoints/bootstrap.js"));
  const rpcEndpoint = await import(path.join(REPO_ROOT, "tgcloud/endpoints/rpc.js"));
  const dispatcher = await import(path.join(REPO_ROOT, "tgcloud/lib/bot-dispatcher.js"));
  const msgHandlerMod = await import(path.join(REPO_ROOT, "tgcloud/handlers/message.js"));
  const cbHandlerMod = await import(path.join(REPO_ROOT, "tgcloud/handlers/callback_query.js"));
  const cfBridge = await import(path.join(REPO_ROOT, "tgcloud/lib/cloudflare-bridge.js"));
  return {
    securityBoundary,
    secretsVault,
    bootstrapLib,
    stagingConfig,
    routerMod,
    ledgerMod,
    bootstrapEndpoint,
    rpcEndpoint,
    dispatcher,
    msgHandler: msgHandlerMod.default,
    cbHandler: cbHandlerMod.default,
    cfBridge,
  };
}

async function createBootstrappedTestDb() {
  const { bootstrapLib, secretsVault, securityBoundary } = await loadModules();
  const sqlite = new DatabaseSync(":memory:");
  const db = createSqliteSdkAdapter(sqlite);
  await bootstrapLib.runSecureBootstrap(db, { nowSec: 1700000000 });
  const botToken = "800000000:TEST_BOT_TOKEN_P3H5";
  const webhookSecret = "test_webhook_secret_p3h5";
  await secretsVault.setSecret(
    db,
    { keyName: "BOT_TOKEN", secretVal: botToken },
    { callerToken: secretsVault.INTERNAL_VAULT_ACCESS }
  );
  await secretsVault.setSecret(
    db,
    { keyName: "WEBHOOK_SECRET", secretVal: webhookSecret },
    { callerToken: secretsVault.INTERNAL_VAULT_ACCESS }
  );
  await secretsVault.setSecret(
    db,
    { keyName: "TELEGRAM_WEBHOOK_SECRET", secretVal: webhookSecret },
    { callerToken: secretsVault.INTERNAL_VAULT_ACCESS }
  );
  return { sqlite, db, botToken, webhookSecret, secretsVault, securityBoundary };
}

async function seedAdminRow(db, { telegramId, role, permissions, active = 1 }) {
  const permStr = typeof permissions === "string" ? permissions : JSON.stringify(permissions || []);
  await db.run(
    `INSERT INTO admins (telegram_id, role, permissions, active, created_by, created_at, updated_at)
     VALUES (:tid, :role, :perms, :active, 'test_seed', unixepoch(), unixepoch())
     ON CONFLICT(telegram_id) DO UPDATE SET
       role = excluded.role,
       permissions = excluded.permissions,
       active = excluded.active`,
    {
      ":tid": String(telegramId),
      ":role": role,
      ":perms": permStr,
      ":active": active,
    }
  );
}

async function seedStagingVault(db, secretsVault, { appId, origin }) {
  if (appId !== undefined && appId !== null) {
    await secretsVault.setSecret(
      db,
      { keyName: "STAGING_APP_ID", secretVal: String(appId) },
      { callerToken: secretsVault.INTERNAL_VAULT_ACCESS }
    );
  }
  if (origin !== undefined && origin !== null) {
    await secretsVault.setSecret(
      db,
      { keyName: "STAGING_WEBAPP_ORIGIN", secretVal: String(origin) },
      { callerToken: secretsVault.INTERNAL_VAULT_ACCESS }
    );
  }
}

describe("P3-H.5 Security Remediation — Phase 1 Suite", () => {
  it("1. Shared RBAC helpers strictly separate superadmin->admin and strip non-super_admin wildcards", async () => {
    const {
      securityBoundary: {
        VALID_ADMIN_ROLES,
        normalizeAdminRole,
        parseAdminPermissions,
        hasAdminPermission,
        evaluateAdminAuthorization,
      },
    } = await loadModules();

    for (const expectedRole of [
      "super_admin",
      "administrator",
      "admin",
      "content_manager",
      "market_analyst",
      "news_editor",
      "support_manager",
      "support_agent",
      "wallet_manager",
      "marketing_manager",
      "moderator",
      "superadmin",
    ]) {
      assert.equal(VALID_ADMIN_ROLES.includes(expectedRole), true, `Missing role ${expectedRole}`);
    }
    assert.equal(VALID_ADMIN_ROLES.length, 12);

    assert.equal(normalizeAdminRole("super_admin"), "super_admin");
    assert.equal(normalizeAdminRole("  SUPERADMIN "), "superadmin");
    assert.equal(normalizeAdminRole("superadmin"), "superadmin");
    assert.equal(normalizeAdminRole("SUPPORT_AGENT"), "support_agent");
    assert.equal(normalizeAdminRole("root"), null);
    assert.equal(normalizeAdminRole("owner"), null);
    assert.equal(normalizeAdminRole(""), null);
    assert.equal(normalizeAdminRole(null), null);

    // Super admin always receives ["*"]
    assert.deepEqual([...parseAdminPermissions("[]", "super_admin")], ["*"]);

    // Non-super_admin roles strip '*', 'all', and partial wildcards like 'tickets.*'
    assert.deepEqual(
      [...parseAdminPermissions('["*", "all", "tickets.*", "Tickets.Reply", "tickets.reply", "bad perm!"]', "admin")],
      ["tickets.reply"]
    );
    assert.deepEqual([...parseAdminPermissions('["all", "*"]', "admin")], []);
    assert.deepEqual([...parseAdminPermissions("{invalid-json", "support_agent")], []);
    assert.deepEqual([...parseAdminPermissions(["wallet.view"], null)], []);

    // Evaluate inactive & unknown roles fail-closed
    const missingAuth = evaluateAdminAuthorization(null, "wallet.view");
    assert.equal(missingAuth.authorized, false);
    assert.equal(missingAuth.isAdmin, false);
    assert.equal(missingAuth.reason, "INACTIVE_OR_MISSING_ADMIN");

    const inactiveAuth = evaluateAdminAuthorization(
      { active: 0, role: "super_admin", permissions: '["*"]' },
      "wallet.view"
    );
    assert.equal(inactiveAuth.authorized, false);
    assert.equal(inactiveAuth.isAdmin, false);

    const unknownAuth = evaluateAdminAuthorization(
      { active: 1, role: "unknown_role", permissions: '["wallet.view"]' },
      "wallet.view"
    );
    assert.equal(unknownAuth.authorized, false);
    assert.equal(unknownAuth.isAdmin, false);
    assert.equal(unknownAuth.reason, "UNKNOWN_ADMIN_ROLE");

    // Distinct superadmin with ["all"] cannot bypass permission check and receives zero wildcards
    const legacyNoPerm = evaluateAdminAuthorization(
      { active: 1, role: "superadmin", permissions: '["all"]' },
      "wallet.view"
    );
    assert.equal(legacyNoPerm.isAdmin, true);
    assert.equal(legacyNoPerm.isSuperAdmin, false);
    assert.equal(legacyNoPerm.role, "superadmin");
    assert.deepEqual([...legacyNoPerm.permissions], []);
    assert.equal(legacyNoPerm.authorized, false);
    assert.equal(hasAdminPermission(legacyNoPerm, "*"), false);
  });

  it("2. POST /api/ledger_snapshot enforces wallet.view with active super_admin as only bypass", async () => {
    const { db } = await createBootstrappedTestDb();
    const { ledgerMod } = await loadModules();
    globalThis.__TEST_SDK_DB__ = db;
    const handler = ledgerMod.createLedgerSnapshotHandler({ db });

    await seedAdminRow(db, { telegramId: "1001", role: "super_admin", permissions: "[]" });
    await seedAdminRow(db, { telegramId: "1002", role: "admin", permissions: ["wallet.view"] });
    await seedAdminRow(db, { telegramId: "1003", role: "superadmin", permissions: ["wallet.view"] });
    await seedAdminRow(db, { telegramId: "1004", role: "superadmin", permissions: ["all"] });
    await seedAdminRow(db, { telegramId: "1005", role: "admin", permissions: ["*", "tickets.reply"] });
    await seedAdminRow(db, { telegramId: "1006", role: "super_admin", permissions: ["*"], active: 0 });
    await seedAdminRow(db, { telegramId: "1007", role: "mystery_role", permissions: ["wallet.view"] });

    const callLedger = async (uid) =>
      await handler(
        { method: "POST" },
        { nowEpoch: 1700000100, initData: { auth_date: 1700000050, user: { id: Number(uid) } } }
      );

    // Allowed: active super_admin, admin with wallet.view, superadmin with wallet.view
    for (const okUid of ["1001", "1002", "1003"]) {
      const res = await callLedger(okUid);
      assert.equal(res.status, 200, `Expected 200 for ${okUid}`);
      const body = typeof res.body === "object" ? res.body : JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert.ok(body.metrics && body.hashes);
    }

    // Refused: superadmin with ["all"], admin with ["*", "tickets.reply"], inactive, unknown role, no row
    for (const denyUid of ["1004", "1005", "1006", "1007", "9999"]) {
      const res = await callLedger(denyUid);
      assert.equal(res.status, 403, `Expected 403 for ${denyUid}`);
      const body = typeof res.body === "object" ? res.body : JSON.parse(res.body);
      assert.equal(body.code, "FORBIDDEN_ADMIN_ONLY");
    }
  });

  it("3. POST /api/bootstrap enforces system.maintenance with active super_admin as only bypass", async () => {
    const { db } = await createBootstrappedTestDb();
    const { bootstrapEndpoint } = await loadModules();
    globalThis.__TEST_SDK_DB__ = db;

    await seedAdminRow(db, { telegramId: "2001", role: "super_admin", permissions: "[]" });
    await seedAdminRow(db, { telegramId: "2002", role: "admin", permissions: ["system.maintenance"] });
    await seedAdminRow(db, { telegramId: "2003", role: "superadmin", permissions: ["system.maintenance"] });
    await seedAdminRow(db, { telegramId: "2004", role: "admin", permissions: ["*", "wallet.view"] });
    await seedAdminRow(db, { telegramId: "2005", role: "superadmin", permissions: ["all"] });
    await seedAdminRow(db, { telegramId: "2006", role: "unknown_role", permissions: ["system.maintenance"] });
    await seedAdminRow(db, { telegramId: "2007", role: "super_admin", permissions: ["*"], active: 0 });

    const callBootstrap = async (uid) =>
      await bootstrapEndpoint.default(
        {},
        { method: "POST", nowSec: 1700000100, initData: { auth_date: 1700000050, user: { id: Number(uid) } } }
      );

    for (const okUid of ["2001", "2002", "2003"]) {
      const res = await callBootstrap(okUid);
      assert.equal(res.ok, true, `Expected bootstrap ok for ${okUid}`);
    }

    for (const denyUid of ["2004", "2005", "2006", "2007", "2999"]) {
      await assert.rejects(
        async () => await callBootstrap(denyUid),
        (err) => err && err.name === "EndpointError" && err.parameters?.code === "FORBIDDEN_ADMIN_ONLY",
        `Expected FORBIDDEN_ADMIN_ONLY for ${denyUid}`
      );
    }
  });

  it("4. Router, Hybrid RBAC, /api/admin/is-admin, configuredAdminSet removal & RPC body stripping", async () => {
    const { db, botToken } = await createBootstrappedTestDb();
    const { routerMod, rpcEndpoint, securityBoundary } = await loadModules();

    // Seed DB roles; intentionally add "999001" ONLY to adminTelegramIds option (not DB!)
    await seedAdminRow(db, { telegramId: "3001", role: "super_admin", permissions: [] });
    await seedAdminRow(db, { telegramId: "3002", role: "admin", permissions: ["*", "analysis.publish"] });
    await seedAdminRow(db, { telegramId: "3003", role: "superadmin", permissions: ["all"] });
    await seedAdminRow(db, { telegramId: "3004", role: "support_agent", permissions: ["tickets.view", "tickets.reply"] });
    await seedAdminRow(db, { telegramId: "3005", role: "support_manager", permissions: ["tickets.view", "tickets.reply", "tickets.close"] });
    await seedAdminRow(db, { telegramId: "3006", role: "marketing_manager", permissions: ["campaigns.view"] });
    await seedAdminRow(db, { telegramId: "3007", role: "marketing_manager", permissions: ["campaigns.manage"] });
    await seedAdminRow(db, { telegramId: "3008", role: "news_editor", permissions: ["analysis.publish"] });
    await seedAdminRow(db, { telegramId: "3009", role: "bogus_role", permissions: ["analysis.publish", "tickets.view"] });

    // Seed a user ticket owned by 4001 and a campaign for export tests
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, channel_joined) VALUES ('4001', 'u1', 'Owner', 1)`
    );
    await db.run(
      `INSERT INTO tickets (id, user_id, user_name, title, body, status, created_at, updated_at)
       VALUES ('tkt_1', '4001', 'Owner', 'Need help', 'Please assist', 'open', 1700000000, 1700000000)`
    );
    await db.run(
      `INSERT INTO ticket_replies (id, ticket_id, sender_type, sender_id, message, created_at)
       VALUES (1, 'tkt_1', 'user', '4001', 'Initial message', 1700000001)`
    );
    await db.run(
      `INSERT INTO promo_campaigns (id, title_fa, title_en, starts_at, status)
       VALUES ('camp_1', 'کمپین', 'Campaign 1', 1700000000, 'PUBLISHED')`
    );

    const nowSec = 1700000100;
    const app = routerMod.createTelegramServerlessApp({
      rawDb: db,
      adminTelegramIds: ["999001"],
      requiredChannel: "@Amir_BTC_2024",
      nowMs: () => nowSec * 1000,
    });

    const reqAs = async (uid, method, url, body = undefined) => {
      const nowEpoch = Math.floor(Date.now() / 1000);
      const initData = await securityBoundary.signTelegramWebAppInitData(
        { id: Number(uid), first_name: `U${uid}` },
        botToken,
        { authDate: nowEpoch - 10 }
      );
      const res = await app.handleRequest({
        method,
        url,
        headers: { "x-telegram-init-data": initData },
        body,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: res.status, body: json };
    };

    // 4a. configuredAdminSet DB bypass is eliminated
    const bypassCheck = await reqAs("999001", "GET", "/api/admin/is-admin");
    assert.equal(bypassCheck.status, 200);
    assert.deepEqual(bypassCheck.body, {
      status: "success",
      is_admin: false,
      user_id: "999001",
      telegram_id: "999001",
      role: "",
      permissions: [],
      is_super: false,
    });
    assert.equal((await reqAs("999001", "POST", "/api/analyses", { coin: "BTC", text: "hi" })).status, 403);

    // 4b. /api/admin/is-admin returns canonical role, filtered permissions, is_super
    const superInfo = await reqAs("3001", "GET", "/api/admin/is-admin");
    assert.equal(superInfo.body.is_admin, true);
    assert.equal(superInfo.body.role, "super_admin");
    assert.deepEqual(superInfo.body.permissions, ["*"]);
    assert.equal(superInfo.body.is_super, true);

    const adminInfo = await reqAs("3002", "GET", "/api/admin/is-admin");
    assert.equal(adminInfo.body.is_admin, true);
    assert.equal(adminInfo.body.role, "admin");
    assert.deepEqual(adminInfo.body.permissions, ["analysis.publish"]);
    assert.equal(adminInfo.body.is_super, false);

    const legacyInfo = await reqAs("3003", "GET", "/api/admin/is-admin");
    assert.equal(legacyInfo.body.is_admin, true);
    assert.equal(legacyInfo.body.role, "superadmin");
    assert.deepEqual(legacyInfo.body.permissions, []);
    assert.equal(legacyInfo.body.is_super, false);

    const unknownInfo = await reqAs("3009", "GET", "/api/admin/is-admin");
    assert.equal(unknownInfo.body.is_admin, false);
    assert.equal(unknownInfo.body.role, "");
    assert.deepEqual(unknownInfo.body.permissions, []);
    assert.equal(unknownInfo.body.is_super, false);

    // 4c. Granular permission enforcement on router endpoints
    assert.equal((await reqAs("3002", "POST", "/api/analyses", { coin: "BTC", text: "Target 100k" })).status, 200);
    assert.equal((await reqAs("3002", "POST", "/api/admin/campaigns", { title_fa: "تست", title_en: "Test" })).status, 403);
    assert.equal((await reqAs("3003", "POST", "/api/analyses", { coin: "BTC", text: "Denied" })).status, 403);

    // Campaign view vs manage split
    assert.equal((await reqAs("3006", "GET", "/api/admin/campaigns/camp_1/registrations/export")).status, 200);
    assert.equal((await reqAs("3006", "POST", "/api/admin/campaigns", { title_fa: "ا", title_en: "A" })).status, 403);
    assert.equal((await reqAs("3007", "POST", "/api/admin/campaigns", { title_fa: "ب", title_en: "B", starts_at: "2026-08-01T00:00:00Z" })).status, 200);
    assert.equal((await reqAs("3007", "GET", "/api/admin/campaigns/camp_1/registrations/export")).status, 403);
    assert.equal((await reqAs("3001", "GET", "/api/admin/campaigns/camp_1/registrations/export")).status, 200);

    // 4d. Hybrid Ticket RBAC
    assert.equal((await reqAs("3008", "GET", "/api/tickets/tkt_1/messages")).status, 403);
    assert.equal((await reqAs("3008", "POST", "/api/tickets/tkt_1/reply", { message: "Nope" })).status, 403);
    assert.equal((await reqAs("3008", "POST", "/api/admin/tickets/tkt_1/reply", { message: "Nope" })).status, 403);
    assert.equal((await reqAs("3008", "DELETE", "/api/tickets/tkt_1")).status, 404);

    // support_agent can view & reply but NOT delete another user's ticket
    assert.equal((await reqAs("3004", "GET", "/api/tickets/tkt_1/messages")).status, 200);
    assert.equal((await reqAs("3004", "POST", "/api/admin/tickets/tkt_1/reply", { message: "Support on it" })).status, 200);
    assert.equal((await reqAs("3004", "DELETE", "/api/tickets/tkt_1")).status, 404);

    // Owner always acts as 'user' on own ticket even if they don't have admin perms
    const ownerRead = await reqAs("4001", "GET", "/api/tickets/tkt_1/messages");
    assert.equal(ownerRead.status, 200);
    assert.equal((await reqAs("4001", "POST", "/api/tickets/tkt_1/reply", { message: "Thanks!" })).status, 200);

    // support_manager with tickets.close can delete User A's ticket
    assert.equal((await reqAs("3005", "DELETE", "/api/tickets/tkt_1")).status, 200);

    // 4e. RPC gateway strips spoofable RBAC body fields
    const rpcHandler = rpcEndpoint.createRpcEndpointHandler({ rawDb: db, nowMs: () => nowSec * 1000 });
    const rpcSpoofRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/analyses",
        body: {
          coin: "ETH",
          text: "Spoofed",
          is_admin: true,
          isAdmin: true,
          role: "super_admin",
          permissions: ["*"],
          is_super: true,
          isSuper: true,
          adminRole: "super_admin",
          adminPermissions: ["*"],
        },
      },
      {
        db,
        initData: { auth_date: Math.floor(Date.now() / 1000) - 10, user: { id: 999001, first_name: "Attacker" } },
      }
    );
    assert.equal(rpcSpoofRes.status, 403);
    assert.equal(rpcSpoofRes.body.code, "FORBIDDEN_ADMIN_ONLY");
  });

  it("5. Staging Vault provenance enforces fail-closed /start isolation across native handlers & webhook", async () => {
    const {
      securityBoundary: { createPrivilegedGateway, EXPECTED_STAGING_APP_ID, EXPECTED_STAGING_WEBAPP_ORIGIN },
      routerMod,
      msgHandler,
      cbHandler,
    } = await loadModules();

    // 5a. Privileged gateway inspection (narrow API only)
    const emptyCtx = await createBootstrappedTestDb();
    const gwEmpty = createPrivilegedGateway(emptyCtx.db);
    assert.equal("rawDb" in gwEmpty, false);
    assert.equal("INTERNAL_VAULT_ACCESS" in gwEmpty, false);
    assert.equal("getSecret" in gwEmpty, false);
    assert.deepEqual(await gwEmpty.getStagingIdentity(), { telegramAppId: null, webAppOrigin: null });

    // Mismatched / production origin in Vault -> fail-closed
    await seedStagingVault(emptyCtx.db, emptyCtx.secretsVault, {
      appId: EXPECTED_STAGING_APP_ID,
      origin: "https://api.amirbtc.com",
    });
    assert.deepEqual(await gwEmpty.getStagingIdentity(), { telegramAppId: null, webAppOrigin: null });

    // Valid Staging identity -> returns frozen Staging identity
    await seedStagingVault(emptyCtx.db, emptyCtx.secretsVault, {
      appId: EXPECTED_STAGING_APP_ID,
      origin: EXPECTED_STAGING_WEBAPP_ORIGIN,
    });
    assert.deepEqual(await gwEmpty.getStagingIdentity(), {
      telegramAppId: EXPECTED_STAGING_APP_ID,
      webAppOrigin: EXPECTED_STAGING_WEBAPP_ORIGIN,
    });

    const createMockTelegramApi = () => {
      const sentMessages = [];
      const menuCalls = [];
      const callbackAnswers = [];
      return {
        sentMessages,
        menuCalls,
        callbackAnswers,
        api: {
          async sendMessage(params) {
            sentMessages.push(params);
            return { message_id: sentMessages.length };
          },
          async setChatMenuButton(params) {
            menuCalls.push(params);
            return true;
          },
          async answerCallbackQuery(params) {
            callbackAnswers.push(params);
            return true;
          },
          async getChatMember() {
            return { status: "left" };
          },
        },
      };
    };

    // 5b. Unprovisioned Vault + spoofed payload/ctx/options -> native /start MUST fail closed
    const prodCtx = await createBootstrappedTestDb();
    const prodApi = createMockTelegramApi();
    const prodRes = await msgHandler(
      {
        update_id: 9001,
        telegramAppId: EXPECTED_STAGING_APP_ID,
        message: {
          message_id: 1,
          chat: { id: 5001, type: "private" },
          from: { id: 5001, first_name: "ProdUser", username: "puser" },
          text: "/start",
        },
      },
      {
        db: prodCtx.db,
        api: prodApi.api,
        telegramAppId: EXPECTED_STAGING_APP_ID,
        headers: { "x-telegram-app-id": EXPECTED_STAGING_APP_ID },
        nowSec: 1700000100,
      },
      {
        requiredChannel: null,
        telegramAppId: EXPECTED_STAGING_APP_ID,
      }
    );
    assert.equal(prodRes.ok, true);
    assert.equal(prodRes.result.disabled, true);
    assert.equal(prodRes.result.channelJoined, false);
    assert.equal(prodRes.result.stagingPreview, undefined);
    assert.equal(prodApi.sentMessages.length, 1);
    assert.equal(prodApi.sentMessages[0].reply_markup, undefined);
    assert.equal(prodApi.menuCalls.length, 0);

    // 5c. Verified Staging Vault + requiredChannel: null -> /start renders WebApp button while channel_joined remains 0
    const stgCtx = await createBootstrappedTestDb();
    await seedStagingVault(stgCtx.db, stgCtx.secretsVault, {
      appId: EXPECTED_STAGING_APP_ID,
      origin: EXPECTED_STAGING_WEBAPP_ORIGIN,
    });
    const stgApi = createMockTelegramApi();
    const stgStartRes = await msgHandler(
      {
        update_id: 9002,
        message: {
          message_id: 2,
          chat: { id: 5002, type: "private" },
          from: { id: 5002, first_name: "Ali", username: "ali_tr" },
          text: "/start ref_123",
        },
      },
      { db: stgCtx.db, api: stgApi.api, nowSec: 1700000100 },
      { requiredChannel: null }
    );
    assert.equal(stgStartRes.ok, true);
    assert.equal(stgStartRes.result.handled, true);
    assert.equal(stgStartRes.result.stagingPreview, true);
    assert.equal(stgStartRes.result.channelJoined, false);
    assert.equal(stgStartRes.result.disabled, undefined);
    assert.equal(stgApi.sentMessages.length, 1);
    const kbd = stgApi.sentMessages[0].reply_markup?.inline_keyboard;
    assert.ok(Array.isArray(kbd) && kbd.length === 2);
    assert.equal(kbd[0][0].web_app.url, `${EXPECTED_STAGING_WEBAPP_ORIGIN}/?startapp=ref_123`);
    assert.equal(stgApi.menuCalls.length, 1);

    const dbUserRow = await stgCtx.db.get(`SELECT channel_joined FROM users WHERE telegram_id = '5002'`);
    assert.equal(Number(dbUserRow.channel_joined), 0);

    // check_join callback remains fail-closed even in Staging when requiredChannel is null
    const stgCbRes = await cbHandler(
      {
        update_id: 9003,
        callback_query: {
          id: "cb_1",
          from: { id: 5002, first_name: "Ali", username: "ali_tr" },
          message: { chat: { id: 5002, type: "private" }, message_id: 2 },
          data: "check_join",
        },
      },
      { db: stgCtx.db, api: stgApi.api, nowSec: 1700000110 },
      { requiredChannel: null }
    );
    assert.equal(stgCbRes.ok, true);
    assert.equal(stgCbRes.result.disabled, true);
    assert.equal(stgCbRes.result.channelJoined, false);

    // 5d. When requiredChannel IS configured in Staging, join gate is NOT bypassed
    const stgGateApi = createMockTelegramApi();
    const gatedRes = await msgHandler(
      {
        update_id: 9004,
        message: {
          message_id: 3,
          chat: { id: 5003, type: "private" },
          from: { id: 5003, first_name: "Reza", username: "reza_tr" },
          text: "/start",
        },
      },
      { db: stgCtx.db, api: stgGateApi.api, nowSec: 1700000120 },
      { requiredChannel: "@test_staging_channel" }
    );
    assert.equal(gatedRes.ok, true);
    assert.equal(gatedRes.result.channelJoined, false);
    assert.equal(gatedRes.result.stagingPreview, undefined);
    assert.equal(stgGateApi.menuCalls.length, 0);
    assert.ok(
      stgGateApi.sentMessages[0].reply_markup.inline_keyboard[0][0].url.includes("test_staging_channel")
    );

    // 5e. HTTP POST /telegram webhook behaves identically based on Vault identity
    const stgApp = routerMod.createTelegramServerlessApp({
      rawDb: stgCtx.db,
      requiredChannel: null,
    });
    const whStg = await stgApp.handleRequest({
      method: "POST",
      url: "/telegram",
      headers: { "x-telegram-bot-api-secret-token": stgCtx.webhookSecret },
      body: {
        message: {
          from: { id: 5004, first_name: "Sara", username: "sara_tr" },
          text: "/start",
        },
      },
    });
    const whStgJson = await whStg.json();
    assert.equal(whStg.status, 200);
    assert.equal(whStgJson.channel_joined, false);
    assert.equal(whStgJson.handled, true);
    const stgNotif = await stgCtx.db.get(
      `SELECT payload FROM notification_queue WHERE user_id = '5004' ORDER BY id DESC LIMIT 1`
    );
    const stgPayload = JSON.parse(stgNotif.payload);
    assert.equal(stgPayload.type, "bot_welcome");
    assert.equal(
      stgPayload.reply_markup.inline_keyboard[0][0].web_app.url,
      `${EXPECTED_STAGING_WEBAPP_ORIGIN}/`
    );

    const prodApp = routerMod.createTelegramServerlessApp({
      rawDb: prodCtx.db,
      requiredChannel: null,
    });
    const whProd = await prodApp.handleRequest({
      method: "POST",
      url: "/telegram",
      headers: { "x-telegram-bot-api-secret-token": prodCtx.webhookSecret },
      body: {
        message: {
          from: { id: 5005, first_name: "Prod", username: "prod_u" },
          text: "/start",
        },
      },
    });
    const whProdJson = await whProd.json();
    assert.equal(whProd.status, 200);
    assert.equal(whProdJson.channel_joined, false);
    assert.equal(whProdJson.handled, true);
    const prodNotif = await prodCtx.db.get(
      `SELECT payload FROM notification_queue WHERE user_id = '5005' ORDER BY id DESC LIMIT 1`
    );
    const prodPayload = JSON.parse(prodNotif.payload);
    assert.equal(prodPayload.type, "bot_mandatory_join_unconfigured");
    assert.equal(prodPayload.reply_markup, undefined);
  });

  it("6. Chart symbol contract, Market overview schema, and V8 static runtime safety", async () => {
    const { db, botToken } = await createBootstrappedTestDb();
    const { cfBridge, routerMod, securityBoundary } = await loadModules();
    const privGw = securityBoundary.createPrivilegedGateway(db);
    const pubDb = privGw.getPublicDb();

    // Direct bridge tests — offline without cache must fail closed (no fake data)
    const bridgeOffline = cfBridge.createCloudflareBridge({
      privilegedGateway: privGw,
      publicDb: pubDb,
      fetchImpl: async () => {
        throw new Error("OFFLINE");
      },
    });
    const btcOffline = await bridgeOffline.resolveChartSymbol("BTC");
    assert.equal(btcOffline.status, "success");
    assert.equal(btcOffline.found, false);
    assert.equal(btcOffline.transient, true);
    assert.equal(btcOffline.tv_symbol, null);

    const usdt = await bridgeOffline.resolveChartSymbol("USDT");
    assert.equal(usdt.status, "success");
    assert.equal(usdt.found, false);
    assert.equal(usdt.httpStatus ?? 200, 200);
    assert.equal(usdt.tv_symbol, null);

    const badSym = await bridgeOffline.resolveChartSymbol("BTC$!");
    assert.equal(badSym.found, false);
    assert.equal(badSym.httpStatus, 422);
    assert.equal(badSym.tv_symbol, null);

    const ovOffline = await bridgeOffline.getMarketOverview();
    assert.equal(ovOffline.status, "error");
    assert.equal(ovOffline.httpStatus, 503);

    // Direct bridge tests — valid mocked network responses (TradingView Scanner + CoinGecko Global + Alternative.me F&G)
    const onlineFetch = async (url, init) => {
      const u = String(url || "");
      if (u.includes("scanner.tradingview.com/crypto/scan")) {
        const body = JSON.parse(String(init?.body || "{}"));
        const tickers = Array.isArray(body?.symbols?.tickers) ? body.symbols.tickers : [];
        const data = [];
        if (tickers.includes("BINANCE:BTCUSDT")) data.push({ s: "BINANCE:BTCUSDT", d: [92500] });
        if (tickers.includes("BYBIT:ETHUSDT")) data.push({ s: "BYBIT:ETHUSDT", d: [3420] });
        return { ok: true, status: 200, async json() { return { data }; } };
      }
      if (u.includes("api.coingecko.com/api/v3/global")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              data: {
                total_market_cap: { usd: 3150000000000 },
                total_volume: { usd: 142000000000 },
                market_cap_percentage: { btc: 56.1, eth: 12.4 },
                market_cap_change_percentage_24h_usd: 1.35,
                active_cryptocurrencies: 14000,
              },
            };
          },
        };
      }
      if (u.includes("api.alternative.me/fng")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { data: [{ value: "62", value_classification: "Greed" }] };
          },
        };
      }
      return { ok: false, status: 503, async json() { return {}; } };
    };

    const bridgeOnline = cfBridge.createCloudflareBridge({
      privilegedGateway: privGw,
      publicDb: pubDb,
      fetchImpl: onlineFetch,
    });

    const btc = await bridgeOnline.resolveChartSymbol("BTC");
    assert.equal(btc.status, "success");
    assert.equal(btc.found, true);
    assert.equal(btc.tv_symbol, "BINANCE:BTCUSDT");
    assert.equal(btc.exchange, "binance");

    const eth = await bridgeOnline.resolveChartSymbol("ETH");
    assert.equal(eth.status, "success");
    assert.equal(eth.found, true);
    assert.equal(eth.tv_symbol, "BYBIT:ETHUSDT");
    assert.equal(eth.exchange, "bybit");

    const ovLive = await bridgeOnline.getMarketOverview();
    assert.equal(ovLive.status, "success");
    assert.ok(typeof ovLive.totalMarketCap === "number" && ovLive.totalMarketCap > 0);
    assert.equal(ovLive.fearGreedValue, 62);
    assert.equal(ovLive.fearGreedClassification, "Greed");
    assert.ok(typeof ovLive.ethDominance === "number");
    assert.ok(typeof ovLive.timestamp === "number");

    // Second overview call must be served consistently from persistent SQLite cache even offline
    const ovCached = await bridgeOffline.getMarketOverview();
    assert.equal(ovCached.status, "success");
    assert.equal(ovCached.totalMarketCap, ovLive.totalMarketCap);
    assert.equal(ovCached.btcDominance, ovLive.btcDominance);
    assert.equal(ovCached.ethDominance, ovLive.ethDominance);
    assert.equal(ovCached.fearGreedValue, ovLive.fearGreedValue);
    assert.equal(ovCached.fearGreedClassification, ovLive.fearGreedClassification);

    // Router integration for /api/charts/resolve HTTP status codes
    const nowSec = 1700000100;
    const app = routerMod.createTelegramServerlessApp({
      rawDb: db,
      nowMs: () => nowSec * 1000,
      fetchImpl: onlineFetch,
    });
    const initData = await securityBoundary.signTelegramWebAppInitData(
      { id: 7001, first_name: "ChartUser" },
      botToken,
      { authDate: Math.floor(Date.now() / 1000) - 10 }
    );
    const rOk = await app.handleRequest({
      method: "GET",
      url: "/api/charts/resolve?symbol=BTC",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(rOk.status, 200);
    const rOkJson = await rOk.json();
    assert.equal(rOkJson.found, true);
    assert.equal(rOkJson.tv_symbol, "BINANCE:BTCUSDT");

    const rUsdt = await app.handleRequest({
      method: "GET",
      url: "/api/charts/resolve?symbol=USDT",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(rUsdt.status, 200);
    const rUsdtJson = await rUsdt.json();
    assert.equal(rUsdtJson.found, false);
    assert.equal(rUsdtJson.tv_symbol, null);

    const rInvalid = await app.handleRequest({
      method: "GET",
      url: "/api/charts/resolve?symbol=BTC$!",
      headers: { "x-telegram-init-data": initData },
    });
    assert.equal(rInvalid.status, 422);
    assert.equal((await rInvalid.json()).found, false);

    // Static V8 safety audit across all modified tgcloud/ modules
    const tgcloudFiles = [
      "tgcloud/lib/security-boundary.js",
      "tgcloud/lib/staging-config.js",
      "tgcloud/lib/router.js",
      "tgcloud/lib/core-endpoints.js",
      "tgcloud/lib/bot-dispatcher.js",
      "tgcloud/lib/cloudflare-bridge.js",
      "tgcloud/lib/market-data-engine.js",
      "tgcloud/endpoints/ledger_snapshot.js",
      "tgcloud/endpoints/bootstrap.js",
      "tgcloud/endpoints/rpc.js",
      "tgcloud/handlers/message.js",
      "tgcloud/handlers/callback_query.js",
    ];
    for (const relPath of tgcloudFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      assert.equal(/\bfrom\s+["']node:/.test(src), false, `${relPath} must not import node: modules`);
      const codeNoComments = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, " ");
      assert.equal(/\bprocess\.env\b/.test(codeNoComments), false, `${relPath} must not reference process.env`);
      assert.equal(/\bBuffer\b/.test(codeNoComments), false, `${relPath} must not reference Node Buffer`);
      assert.equal(/\brequire\s*\(/.test(src), false, `${relPath} must not call require()`);
    }
    const secSrc = fs.readFileSync(path.join(REPO_ROOT, "tgcloud/lib/security-boundary.js"), "utf8");
    const secCodeNoComments = secSrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\r\n]*/g, " ");
    assert.equal(/\bnew\s+URL\b|\bURLSearchParams\b/.test(secCodeNoComments), false, "security-boundary.js must remain URL-free");
  });
});
