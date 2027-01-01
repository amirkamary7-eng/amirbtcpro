// ============================================================================
// Batch 5A-2A — Targeted Read-Only GET Endpoint Security & Side-Effect Coverage
// (`tests/batch5a2a-readonly-get-coverage-test.cjs`)
// ============================================================================
// Hermetic end-to-end tests through the REAL RPC gateway (`tgcloud/endpoints/rpc.js`),
// Router (`tgcloud/lib/router.js`), and Core Handlers (`tgcloud/lib/core-endpoints.js`)
// over in-memory SQLite (`node:sqlite` + `migrateUp`).
//
// Covers the 21 approved read-only GET routes from Batch 5A-1C:
//   Public (3):
//     /api/health, /api/system/status, /api/rewards/vpn/plans
//   Private (18):
//     /api/wallet/history, /api/wallet/missions, /api/wheel/status,
//     /api/referrals/stats, /api/referrals/history, /api/referrals/tokens,
//     /api/referrals/leaderboard, /api/membership/status,
//     /api/membership/requirement, /api/membership/rules,
//     /api/membership/rules/accepted, /api/membership/request,
//     /api/alerts, /api/alerts/quota, /api/rewards/purchases,
//     /api/assistant/limits, /api/notifications/settings,
//     /api/notifications/platform/settings
//
// Security dimensions verified:
//   1. Unauthenticated / malformed / expired auth -> 401 on all 18 private GETs
//      (and 200 on the 3 public GETs).
//   2. Cross-user isolation (User A vs User B + spoofed query/body user_id).
//   3. Strict schema assertions on GET /api/membership/request & GET /api/rewards/purchases.
//   4. Fail-closed on DB errors and missing tables without leaking SQL or secrets.
//   5. Zero DB writes, zero outbox dispatches, zero Bot API calls, zero side effects
//      across all 21 GET routes under default RPC settings.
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
            throw new Error("External fetch is forbidden in Batch 5A-2A hermetic tests");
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

const PUBLIC_GET_PATHS = Object.freeze([
  "/api/health",
  "/api/system/status",
  "/api/rewards/vpn/plans",
]);

const PRIVATE_GET_PATHS = Object.freeze([
  "/api/wallet/history",
  "/api/wallet/missions",
  "/api/wheel/status",
  "/api/referrals/stats",
  "/api/referrals/history",
  "/api/referrals/tokens",
  "/api/referrals/leaderboard",
  "/api/membership/status",
  "/api/membership/requirement",
  "/api/membership/rules",
  "/api/membership/rules/accepted",
  "/api/membership/request",
  "/api/alerts",
  "/api/alerts/quota",
  "/api/rewards/purchases",
  "/api/assistant/limits",
  "/api/notifications/settings",
  "/api/notifications/platform/settings",
]);

const ALL_21_GET_PATHS = Object.freeze([...PUBLIC_GET_PATHS, ...PRIVATE_GET_PATHS]);

const TEST_BOT_TOKEN = "999999:SYNTHETIC_BOT_TOKEN_BATCH5A2A_NEVER_LIVE";
const TEST_S2S_SECRET = "synthetic_s2s_secret_batch5a2a_32bytes_min";
const NOW_MS = Date.UTC(2026, 7, 20, 12, 0, 0);
const NOW_SEC = Math.floor(NOW_MS / 1000);

const USER_A = Object.freeze({ id: 410001, username: "alice_5a2a", first_name: "Alice" });
const USER_B = Object.freeze({ id: 410002, username: "bob_5a2a", first_name: "Bob" });
const USER_EMPTY = Object.freeze({ id: 410003, username: "empty_5a2a", first_name: "Empty" });

const WRITE_SQL_RE = /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i;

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

function createTestSqliteDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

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

function createWriteSpyDb(baseDb) {
  const writeAttempts = [];
  const readQueries = [];
  return {
    writeAttempts,
    readQueries,
    reset() {
      writeAttempts.length = 0;
      readQueries.length = 0;
    },
    async run(sql, params) {
      writeAttempts.push({ method: "run", sql: String(sql) });
      return await baseDb.run(sql, params);
    },
    async exec(rawSql) {
      writeAttempts.push({ method: "exec", sql: String(rawSql) });
      return await baseDb.exec(rawSql);
    },
    async get(sql, params) {
      const s = String(sql);
      if (WRITE_SQL_RE.test(s)) {
        writeAttempts.push({ method: "get-mutating-sql", sql: s });
      } else {
        readQueries.push({ method: "get", sql: s });
      }
      return await baseDb.get(sql, params);
    },
    async all(sql, params) {
      const s = String(sql);
      if (WRITE_SQL_RE.test(s)) {
        writeAttempts.push({ method: "all-mutating-sql", sql: s });
      } else {
        readQueries.push({ method: "all", sql: s });
      }
      return await baseDb.all(sql, params);
    },
  };
}

function makePlatformCtx(user, authDateSec = NOW_SEC) {
  return {
    initData: {
      user: {
        id: user.id,
        username: user.username,
        first_name: user.first_name,
      },
      auth_date: authDateSec,
    },
  };
}

async function setupEnv() {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const walletMod = await import("../tgcloud/lib/wallet-ledger.js");

  await migrationMod.migrateUp(rawDb);
  await vaultMod.setSecret(
    rawDb,
    { keyName: "BOT_TOKEN", secretVal: TEST_BOT_TOKEN },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );
  await vaultMod.setSecret(
    rawDb,
    { keyName: "S2S_SHARED_SECRET", secretVal: TEST_S2S_SECRET },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );

  const apiCalls = [];
  const apiClient = new Proxy(
    {},
    {
      get(_t, prop) {
        return async (...args) => {
          apiCalls.push({ method: String(prop), args });
          return { ok: true, result: { message_id: 999 } };
        };
      },
    }
  );

  const fetchCalls = [];
  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;
  globalThis.__TEST_SDK_FETCH__ = async (url) => {
    fetchCalls.push(String(url));
    throw new Error(`External fetch forbidden in Batch 5A-2A (got ${String(url)})`);
  };

  // Seed users A, B, and Empty
  for (const u of [USER_A, USER_B, USER_EMPTY]) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, channel_joined, is_premium, created_at, updated_at)
       VALUES (:uid, :uname, :fname, 1, 0, :now, :now)`,
      { ":uid": String(u.id), ":uname": u.username, ":fname": u.first_name, ":now": NOW_SEC }
    );
  }

  // Seed distinct active membership requirement & rules (FA + EN)
  await rawDb.run(`DELETE FROM membership_requirements`);
  await rawDb.run(
    `INSERT INTO membership_requirements
       (id, version, label, exchange_name, exchange_register_url, uid_label, status, effective_at, created_at, updated_at)
     VALUES
       ('req_active_5a2a', 1, 'Bitunix Active', 'Bitunix', 'https://example.com/ref-5a2a', 'Bitunix UID', 'ACTIVE', :now, :now, :now)`,
    { ":now": NOW_SEC }
  );
  await rawDb.run(`DELETE FROM membership_rules`);
  await rawDb.run(
    `INSERT INTO membership_rules (id, version, title, body_markdown, summary, title_en, body_markdown_en, summary_en, status, effective_at, created_at, updated_at)
     VALUES ('rules_v5_5a2a', 5, 'قوانین نسخه ۵', 'متن قوانین تست', 'خلاصه فارسی', 'Terms v5', 'English terms body', 'English summary', 'ACTIVE', :now, :now, :now)`,
    { ":now": NOW_SEC }
  );

  // Seed User A (FREE) and User B (APPROVED PREMIUM) distinct private state
  await rawDb.run(
    `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, created_at, updated_at)
     VALUES
       ('mu_a_5a2a', '410001', 'FREE', 'PENDING', NULL, :now, :now),
       ('mu_b_5a2a', '410002', 'PREMIUM', 'APPROVED', :exp, :now, :now)`,
    { ":now": NOW_SEC, ":exp": NOW_SEC + 86400 * 30 }
  );

  // Rules acceptance: only User B accepted rules v5
  await rawDb.run(
    `INSERT INTO membership_rule_acceptances (id, telegram_id, rules_version, accepted_at, created_at)
     VALUES ('ura_b_5a2a', '410002', 5, :now, :now)`,
    { ":now": NOW_SEC }
  );

  // Membership requests: User A has 1 PENDING, User B has 1 APPROVED with distinct UID & internal fields
  await rawDb.run(
    `INSERT INTO membership_requests
       (id, telegram_id, exchange_name, exchange_uid, status, note, admin_note, submitted_at, reviewed_at, reviewed_by, campaign_id, verification_status, verification_data, rules_version, created_at, updated_at)
     VALUES
       ('mr_a_5a2a', '410001', 'Bitunix', 'ALICE_UID_111', 'PENDING', 'alice note', NULL, :subA, NULL, 'internal_admin_a', 'camp_secret_a', 'NONE', '{"raw":"secret_a"}', 5, :subA, :subA),
       ('mr_b_5a2a', '410002', 'Bitunix', 'BOB_SECRET_UID_999', 'APPROVED', 'bob private note', 'bob admin note', :subB, :revB, 'internal_admin_b', 'camp_secret_b', 'VERIFIED', '{"raw":"secret_b"}', 5, :subB, :revB)`,
    { ":subA": NOW_SEC - 100, ":subB": NOW_SEC - 200, ":revB": NOW_SEC - 50 }
  );

  // Wallet credits & transactions: distinct amounts & refs
  await walletMod.creditTokens(rawDb, {
    userId: String(USER_A.id),
    amount: 17,
    txType: "reward",
    refId: "alice_tx_ref_5a2a",
    nowSec: NOW_SEC - 60,
  });
  await walletMod.creditTokens(rawDb, {
    userId: String(USER_B.id),
    amount: 233,
    txType: "referral",
    refId: "bob_secret_tx_ref_5a2a",
    nowSec: NOW_SEC - 30,
  });

  // Referrals: distinct invitees
  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, channel_joined, created_at, updated_at)
     VALUES
       ('410011', 'alice_inv', 'AliceInv', 1, :now, :now),
       ('410022', 'bob_secret_inv', 'BobInv', 1, :now, :now)`,
    { ":now": NOW_SEC }
  );
  await rawDb.run(
    `INSERT INTO referrals (inviter_id, invitee_id, rewarded, channel_verified, status, created_at, updated_at)
     VALUES
       ('410001', '410011', 1, 1, 'active', :now, :now),
       ('410002', '410022', 1, 1, 'active', :now, :now)`,
    { ":now": NOW_SEC }
  );

  // Wheel bonus spins: User A has 0 bonus, User B has 2 bonus
  await rawDb.run(
    `INSERT INTO wheel_spins (user_id, spin_type, source, status, created_at)
     VALUES
       ('410002', 'premium', 'admin_grant', 'available', :now),
       ('410002', 'premium', 'campaign', 'available', :now)`,
    { ":now": NOW_SEC }
  );

  // Price alerts: distinct symbols
  await rawDb.run(
    `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at, updated_at)
     VALUES
       ('alert_a_5a2a', '410001', 'BTC', 91000, 'above', 'active', :now, :now),
       ('alert_b_5a2a', '410002', 'DOGE', 0.42, 'below', 'active', :now, :now)`,
    { ":now": NOW_SEC }
  );

  // Reward purchases: distinct plan/tracking/vpn_link + internal fields (tx_ref_id, fulfilled_by)
  await rawDb.run(
    `INSERT INTO reward_purchases
       (user_id, reward_type, plan_id, plan_name, vpn_gb, cost_ab, duration_days, status, tracking_id, tx_ref_id, vpn_link, created_at, fulfilled_at, fulfilled_by, expires_at, updated_at)
     VALUES
       ('410001', 'vpn', 'vpn_1gb', 'VPN 1GB', 1, 10, 30, 'fulfilled', 'TRK_ALICE_101', 'tx_internal_alice', 'vless://alice-link-101', :cA, :fA, 'admin_internal_a', :eA, :fA),
       ('410001', 'vpn', 'vpn_2gb', 'VPN 2GB', 2, 20, 30, 'pending', 'TRK_ALICE_102', 'tx_internal_alice2', NULL, :cA2, NULL, NULL, NULL, :cA2),
       ('410002', 'vpn', 'vpn_5gb', 'VPN 5GB', 5, 45, 30, 'fulfilled', 'TRK_BOB_SECRET_999', 'tx_internal_bob', 'vless://bob-secret-link-999', :cB, :fB, 'admin_internal_b', :eB, :fB)`,
    {
      ":cA": NOW_SEC - 300,
      ":fA": NOW_SEC - 250,
      ":eA": NOW_SEC + 86400 * 30,
      ":cA2": NOW_SEC - 100,
      ":cB": NOW_SEC - 200,
      ":fB": NOW_SEC - 150,
      ":eB": NOW_SEC + 86400 * 30,
    }
  );

  // Notification settings: distinct per-user preferences
  await rawDb.run(
    `INSERT INTO notification_settings
       (user_id, analysis, calendar, price_alert, ch_wallet, ch_price_alert, ch_promotions, updated_at)
     VALUES
       ('410001', 1, 0, 1, 'mini_app', 'mini_app', 'none', :now),
       ('410002', 0, 1, 0, 'telegram', 'none', 'both', :now)`,
    { ":now": NOW_SEC }
  );

  // Seed pending outbox item to prove zero opportunistic drain / Bot API dispatch
  await rawDb.run(
    `INSERT INTO notification_queue
       (notification_id, user_id, channel, status, payload, created_at)
     VALUES
       ('nq_sentinel_5a2a', '410001', 'telegram', 'pending', '{"text":"do not send"}', :now)`,
    { ":now": NOW_SEC }
  );

  const spyDb = createWriteSpyDb(rawDb);
  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb: spyDb,
    apiClient,
    nowMs: NOW_MS,
    nowSec: NOW_SEC,
  });

  return { rawDb, spyDb, rpcHandler, apiCalls, fetchCalls };
}

describe("Batch 5A-2A — Read-Only GET Endpoint Security & Side-Effect Coverage", () => {
  it("1. Returns 401 on all 18 private GET routes for missing, malformed, missing-auth_date, expired, and spoofed auth (and 200 on 3 public GET routes)", async () => {
    const env = await setupEnv();

    // Verify 3 public routes succeed without auth
    for (const pubPath of PUBLIC_GET_PATHS) {
      const res = await env.rpcHandler({ method: "GET", path: pubPath }, {});
      assert.equal(res.status, 200, `Expected public ${pubPath} to return 200 unauthenticated`);
    }

    const badContexts = [
      { label: "missing ctx", ctx: {} },
      { label: "null initData", ctx: { initData: null } },
      { label: "missing user", ctx: { initData: { auth_date: NOW_SEC } } },
      { label: "non-numeric user.id", ctx: { initData: { user: { id: "abc" }, auth_date: NOW_SEC } } },
      { label: "zero user.id", ctx: { initData: { user: { id: 0 }, auth_date: NOW_SEC } } },
      { label: "missing auth_date", ctx: { initData: { user: USER_A } } },
      { label: "expired auth_date", ctx: { initData: { user: USER_A, auth_date: NOW_SEC - 86400 * 7 } } },
      { label: "future auth_date", ctx: { initData: { user: USER_A, auth_date: NOW_SEC + 3600 } } },
    ];

    for (const routePath of PRIVATE_GET_PATHS) {
      for (const bad of badContexts) {
        const res = await env.rpcHandler(
          {
            method: "GET",
            path: routePath,
            headers: { "X-User-Id": String(USER_B.id), "X-Telegram-Init-Data": "user=fake" },
            body: { user_id: String(USER_B.id), is_admin: true },
          },
          bad.ctx
        );
        assert.equal(
          res.status,
          401,
          `Expected 401 for GET ${routePath} with ${bad.label}, got ${res.status}`
        );
        assert.equal(res.body.status, "error", `Expected error status for GET ${routePath} (${bad.label})`);
        const serialized = JSON.stringify(res.body);
        assert.equal(serialized.includes("BOB_SECRET_UID_999"), false);
        assert.equal(serialized.includes("TRK_BOB_SECRET_999"), false);
        assert.equal(serialized.includes("vless://bob-secret-link-999"), false);
      }
    }
  });

  it("2. Enforces strict cross-user isolation (User A vs User B + spoofed query/body user_id) across private GET routes", async () => {
    const env = await setupEnv();
    const spoofQuery = { user_id: String(USER_B.id), telegram_id: String(USER_B.id), tier: "PREMIUM", isPremium: "true" };
    const ctxA = makePlatformCtx(USER_A);

    const reqA = await env.rpcHandler({ method: "GET", path: "/api/membership/request", query: spoofQuery }, ctxA);
    assert.equal(reqA.status, 200);
    assert.equal(reqA.body.requests.length, 1);
    assert.equal(reqA.body.requests[0].telegram_id, String(USER_A.id));
    assert.equal(reqA.body.requests[0].exchange_uid, "ALICE_UID_111");
    assert.equal(JSON.stringify(reqA.body).includes("BOB_SECRET_UID_999"), false);

    const statusA = await env.rpcHandler({ method: "GET", path: "/api/membership/status", query: spoofQuery }, ctxA);
    assert.equal(statusA.status, 200);
    assert.equal(statusA.body.data.status, "PENDING");
    assert.equal(statusA.body.data.level, "FREE");
    assert.equal(JSON.stringify(statusA.body).includes("BOB_SECRET_UID_999"), false);

    const acceptedA = await env.rpcHandler({ method: "GET", path: "/api/membership/rules/accepted", query: spoofQuery }, ctxA);
    assert.equal(acceptedA.status, 200);
    assert.equal(acceptedA.body.data.has_accepted, false, "User B acceptance must not leak to User A");

    const alertsA = await env.rpcHandler({ method: "GET", path: "/api/alerts", query: spoofQuery }, ctxA);
    assert.equal(alertsA.status, 200);
    assert.deepEqual(alertsA.body.alerts.map((a) => a.id), ["alert_a_5a2a"]);
    assert.equal(JSON.stringify(alertsA.body).includes("DOGE"), false);

    const quotaA = await env.rpcHandler({ method: "GET", path: "/api/alerts/quota", query: spoofQuery }, ctxA);
    assert.equal(quotaA.status, 200);
    assert.equal(quotaA.body.isPremium ?? quotaA.body.is_premium ?? false, false);

    const purchasesA = await env.rpcHandler({ method: "GET", path: "/api/rewards/purchases", query: spoofQuery }, ctxA);
    assert.equal(purchasesA.status, 200);
    assert.equal(purchasesA.body.purchases.length, 2);
    assert.equal(JSON.stringify(purchasesA.body).includes("TRK_BOB_SECRET_999"), false);
    assert.equal(JSON.stringify(purchasesA.body).includes("bob-secret-link-999"), false);

    const walletHistA = await env.rpcHandler({ method: "GET", path: "/api/wallet/history", query: spoofQuery }, ctxA);
    assert.equal(walletHistA.status, 200);
    assert.equal(walletHistA.body.total, 1);
    assert.equal(walletHistA.body.transactions[0].amount, 17);
    assert.equal(JSON.stringify(walletHistA.body).includes("bob_secret_tx_ref_5a2a"), false);

    const missionsA = await env.rpcHandler({ method: "GET", path: "/api/wallet/missions", query: spoofQuery }, ctxA);
    assert.equal(missionsA.status, 200);
    assert.equal(missionsA.body.is_premium, false);

    const refStatsA = await env.rpcHandler({ method: "GET", path: "/api/referrals/stats", query: spoofQuery }, ctxA);
    assert.equal(refStatsA.status, 200);
    assert.equal(refStatsA.body.total, 1);
    assert.equal(refStatsA.body.reward_per_invite, 3);

    const refHistA = await env.rpcHandler({ method: "GET", path: "/api/referrals/history", query: spoofQuery }, ctxA);
    assert.equal(refHistA.status, 200);
    assert.deepEqual(refHistA.body.referrals.map((r) => r.invitee_id), ["410011"]);
    assert.equal(JSON.stringify(refHistA.body).includes("410022"), false);

    const refTokensA = await env.rpcHandler({ method: "GET", path: "/api/referrals/tokens", query: spoofQuery }, ctxA);
    assert.equal(refTokensA.status, 200);
    assert.equal(refTokensA.body.balance, 17);
    assert.equal(JSON.stringify(refTokensA.body).includes("bob_secret_tx_ref_5a2a"), false);

    const wheelA = await env.rpcHandler({ method: "GET", path: "/api/wheel/status", query: spoofQuery }, ctxA);
    assert.equal(wheelA.status, 200);
    assert.equal(wheelA.body.premium_spins, 0, "User B bonus spins must not leak to User A");

    const assistantA = await env.rpcHandler({ method: "GET", path: "/api/assistant/limits", query: spoofQuery }, ctxA);
    assert.equal(assistantA.status, 200);
    assert.equal(assistantA.body.user_id, String(USER_A.id));
    assert.equal(assistantA.body.tier, "FREE");
    assert.equal(assistantA.body.is_premium, false);

    const notifSettingsA = await env.rpcHandler({ method: "GET", path: "/api/notifications/settings", query: spoofQuery }, ctxA);
    assert.equal(notifSettingsA.status, 200);
    assert.equal(notifSettingsA.body.settings.analysis, true);
    assert.equal(notifSettingsA.body.settings.calendar, false);
    assert.equal(notifSettingsA.body.settings.price_alert, true);

    const platSettingsA = await env.rpcHandler({ method: "GET", path: "/api/notifications/platform/settings", query: spoofQuery }, ctxA);
    assert.equal(platSettingsA.status, 200);
    assert.equal(platSettingsA.body.settings.ch_wallet, "mini_app");
    assert.equal(platSettingsA.body.settings.ch_price_alert, "mini_app");
    assert.equal(platSettingsA.body.settings.ch_promotions, "none");
  });

  it("3. Enforces exact response schema and omits internal DB fields on GET /api/membership/request and GET /api/rewards/purchases", async () => {
    const env = await setupEnv();
    const ctxB = makePlatformCtx(USER_B);
    const ctxA = makePlatformCtx(USER_A);
    const ctxEmpty = makePlatformCtx(USER_EMPTY);

    // /api/membership/request — populated
    const mrRes = await env.rpcHandler({ method: "GET", path: "/api/membership/request" }, ctxB);
    assert.equal(mrRes.status, 200);
    assert.equal(mrRes.body.ok, true);
    assert.equal(mrRes.body.status, "success");
    assert.equal(Array.isArray(mrRes.body.data), true);
    assert.equal(Array.isArray(mrRes.body.requests), true);
    assert.deepEqual(mrRes.body.data, mrRes.body.requests);
    assert.equal(mrRes.body.requests.length, 1);

    const mrItem = mrRes.body.requests[0];
    assert.deepEqual(
      Object.keys(mrItem).sort(),
      [
        "admin_note",
        "created_at",
        "exchange_name",
        "exchange_uid",
        "id",
        "note",
        "reviewed_at",
        "rules_version",
        "status",
        "submitted_at",
        "telegram_id",
        "updated_at",
        "verification_status",
      ]
    );
    assert.equal(mrItem.id, "mr_b_5a2a");
    assert.equal(mrItem.telegram_id, "410002");
    assert.equal(mrItem.exchange_name, "Bitunix");
    assert.equal(mrItem.exchange_uid, "BOB_SECRET_UID_999");
    assert.equal(mrItem.status, "APPROVED");
    assert.equal(mrItem.note, "bob private note");
    assert.equal(mrItem.admin_note, "bob admin note");
    assert.equal(mrItem.rules_version, 5);
    assert.equal(mrItem.verification_status, "VERIFIED");
    assert.equal(typeof mrItem.submitted_at, "number");
    assert.equal(typeof mrItem.reviewed_at, "number");
    assert.equal(typeof mrItem.created_at, "number");
    assert.equal(typeof mrItem.updated_at, "number");
    assert.equal("reviewed_by" in mrItem, false);
    assert.equal("verification_data" in mrItem, false);
    assert.equal("campaign_id" in mrItem, false);

    // /api/membership/request — empty user
    const mrEmpty = await env.rpcHandler({ method: "GET", path: "/api/membership/request" }, ctxEmpty);
    assert.equal(mrEmpty.status, 200);
    assert.deepEqual(mrEmpty.body.data, []);
    assert.deepEqual(mrEmpty.body.requests, []);

    // /api/rewards/purchases — populated, ordering & ?limit=1
    const rpRes = await env.rpcHandler({ method: "GET", path: "/api/rewards/purchases" }, ctxA);
    assert.equal(rpRes.status, 200);
    assert.equal(rpRes.body.status, "success");
    assert.equal(Array.isArray(rpRes.body.purchases), true);
    assert.equal(rpRes.body.purchases.length, 2);

    const rpLatest = rpRes.body.purchases[0];
    assert.deepEqual(
      Object.keys(rpLatest).sort(),
      [
        "cost_ab",
        "created_at",
        "duration_days",
        "expires_at",
        "fulfilled_at",
        "id",
        "plan_id",
        "plan_name",
        "reward_type",
        "status",
        "tracking_id",
        "vpn_gb",
        "vpn_link",
      ]
    );
    assert.equal(rpLatest.tracking_id, "TRK_ALICE_102");
    assert.equal(rpLatest.status, "pending");
    assert.equal(rpLatest.vpn_link, null);
    assert.equal(rpLatest.fulfilled_at, null);
    assert.equal(rpLatest.expires_at, null);
    assert.equal("tx_ref_id" in rpLatest, false);
    assert.equal("fulfilled_by" in rpLatest, false);
    assert.equal("user_id" in rpLatest, false);

    const rpFulfilled = rpRes.body.purchases[1];
    assert.equal(rpFulfilled.tracking_id, "TRK_ALICE_101");
    assert.equal(rpFulfilled.status, "fulfilled");
    assert.equal(rpFulfilled.vpn_link, "vless://alice-link-101");
    assert.equal(rpFulfilled.cost_ab, 10);
    assert.equal(rpFulfilled.vpn_gb, 1);
    assert.equal(rpFulfilled.duration_days, 30);

    const rpLimited = await env.rpcHandler(
      { method: "GET", path: "/api/rewards/purchases", query: { limit: "1" } },
      ctxA
    );
    assert.equal(rpLimited.status, 200);
    assert.equal(rpLimited.body.purchases.length, 1);
    assert.equal(rpLimited.body.purchases[0].tracking_id, "TRK_ALICE_102");

    // /api/rewards/purchases — empty user
    const rpEmpty = await env.rpcHandler({ method: "GET", path: "/api/rewards/purchases" }, ctxEmpty);
    assert.equal(rpEmpty.status, 200);
    assert.deepEqual(rpEmpty.body.purchases, []);
  });

  it("4. Fails closed on DB exceptions and dropped tables without leaking SQL, table names, or secrets", async () => {
    const rpcMod = await import("../tgcloud/endpoints/rpc.js");
    const secretErrMsg =
      "SQLITE_ERROR: no such table: _system_secrets token=sk_live_SYNTHETIC_LEAK_999 bot=999999:SyntheticSecretXYZ";

    const failingDb = {
      async run() {
        throw new Error(secretErrMsg);
      },
      async exec() {
        throw new Error(secretErrMsg);
      },
      async get() {
        throw new Error(secretErrMsg);
      },
      async all() {
        throw new Error(secretErrMsg);
      },
    };

    const failingRpc = rpcMod.createRpcEndpointHandler({
      rawDb: failingDb,
      nowMs: NOW_MS,
      nowSec: NOW_SEC,
    });

    const ctxA = makePlatformCtx(USER_A);

    // Every DB-backed private GET route must fail closed (>= 500) and never leak secretErrMsg
    for (const routePath of PRIVATE_GET_PATHS) {
      const res = await failingRpc({ method: "GET", path: routePath }, ctxA);
      assert.ok(
        res.status >= 500,
        `Expected fail-closed >=500 for GET ${routePath} on DB failure, got ${res.status}`
      );
      const serialized = JSON.stringify(res.body);
      for (const forbidden of [
        "sk_live_SYNTHETIC_LEAK_999",
        "SyntheticSecretXYZ",
        "_system_secrets",
        "SQLITE_ERROR",
        "no such table",
      ]) {
        assert.equal(
          serialized.includes(forbidden),
          false,
          `GET ${routePath} leaked sensitive error text "${forbidden}"`
        );
      }
    }

    // Also verify missing-table behavior on a real SQLite DB for core read routes
    const env = await setupEnv();
    await env.rawDb.exec("DROP TABLE membership_requests;");
    await env.rawDb.exec("DROP TABLE reward_purchases;");
    await env.rawDb.exec("DROP TABLE price_alerts;");

    for (const missingPath of [
      "/api/membership/request",
      "/api/rewards/purchases",
      "/api/alerts",
    ]) {
      const res = await env.rpcHandler({ method: "GET", path: missingPath }, ctxA);
      assert.ok(
        res.status >= 500,
        `Expected fail-closed >=500 for GET ${missingPath} when table is missing, got ${res.status}`
      );
      const serialized = JSON.stringify(res.body);
      assert.equal(serialized.includes("no such table"), false);
      assert.equal(serialized.includes("membership_requests"), false);
      assert.equal(serialized.includes("reward_purchases"), false);
      assert.equal(serialized.includes("price_alerts"), false);
    }

    // Public routes: /api/health reports database_ready=false or >=500 (never falsely ready=true)
    const healthFail = await failingRpc({ method: "GET", path: "/api/health" }, {});
    const healthBodyStr = JSON.stringify(healthFail.body);
    assert.equal(healthBodyStr.includes("sk_live_SYNTHETIC_LEAK_999"), false);
    assert.equal(healthBodyStr.includes("SyntheticSecretXYZ"), false);
    assert.equal(healthBodyStr.includes("_system_secrets"), false);
    if (healthFail.status < 500) {
      assert.equal(healthFail.body.database_ready, false, "Health must not report database_ready=true on DB failure");
    }

    const sysFail = await failingRpc({ method: "GET", path: "/api/system/status" }, {});
    const sysBodyStr = JSON.stringify(sysFail.body);
    assert.equal(sysBodyStr.includes("sk_live_SYNTHETIC_LEAK_999"), false);
    assert.equal(sysBodyStr.includes("SyntheticSecretXYZ"), false);
    assert.ok(sysFail.status >= 500, `Expected fail-closed >=500 for /api/system/status on DB failure, got ${sysFail.status}`);

    const plansFail = await failingRpc({ method: "GET", path: "/api/rewards/vpn/plans" }, {});
    const plansBodyStr = JSON.stringify(plansFail.body);
    assert.equal(plansBodyStr.includes("sk_live_SYNTHETIC_LEAK_999"), false);
    assert.equal(plansBodyStr.includes("SyntheticSecretXYZ"), false);
  });

  it("5. Causes zero DB writes, zero outbox dispatches, zero Bot API calls, and zero table mutations across all 21 GET routes", async () => {
    const env = await setupEnv();
    const ctxA = makePlatformCtx(USER_A);

    const snapshotCounts = async () => ({
      txCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM token_transactions")).c),
      outboxPending: Number(
        (await env.rawDb.get("SELECT COUNT(*) AS c FROM notification_queue WHERE status = 'pending'")).c
      ),
      outboxSent: Number(
        (await env.rawDb.get("SELECT COUNT(*) AS c FROM notification_queue WHERE status = 'sent'")).c
      ),
      alertsCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM price_alerts")).c),
      mrCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM membership_requests")).c),
      rpCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM reward_purchases")).c),
      wheelCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM wheel_spins")).c),
      refCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM referrals")).c),
      notifSettingsCount: Number((await env.rawDb.get("SELECT COUNT(*) AS c FROM notification_settings")).c),
      walletBalanceA: Number(
        (await env.rawDb.get("SELECT COALESCE(SUM(amount), 0) AS s FROM token_transactions WHERE user_id = '410001'")).s
      ),
    });

    const before = await snapshotCounts();

    for (const routePath of ALL_21_GET_PATHS) {
      env.spyDb.reset();
      const apiCallsBefore = env.apiCalls.length;
      const fetchCallsBefore = env.fetchCalls.length;

      const isPublic = PUBLIC_GET_PATHS.includes(routePath);
      const res = await env.rpcHandler(
        { method: "GET", path: routePath },
        isPublic ? {} : ctxA
      );

      assert.equal(res.status, 200, `Expected 200 for GET ${routePath}, got ${res.status}`);
      assert.deepEqual(
        env.spyDb.writeAttempts,
        [],
        `GET ${routePath} performed forbidden DB write(s): ${JSON.stringify(env.spyDb.writeAttempts)}`
      );
      assert.equal(
        env.apiCalls.length,
        apiCallsBefore,
        `GET ${routePath} triggered unexpected Telegram API call(s)`
      );
      assert.equal(
        env.fetchCalls.length,
        fetchCallsBefore,
        `GET ${routePath} triggered unexpected external fetch call(s)`
      );
    }

    const after = await snapshotCounts();
    assert.deepEqual(after, before, "Aggregate DB row counts and wallet balance must remain unchanged after all 21 GETs");
    assert.equal(after.outboxPending, 1);
    assert.equal(after.outboxSent, 0);
  });
});
