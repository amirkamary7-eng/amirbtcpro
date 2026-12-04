// ============================================================================
// Batch 2C / Phase 2B — Telegram-First Admin Reward Purchases Test Suite
// (`tests/batch2c-phase2b-reward-purchases-admin-test.cjs`)
// ============================================================================
// Exercises real SQLite (`node:sqlite` + `migrateUp`) + Router (`tgcloud/lib/router.js`)
// + RPC Gateway (`tgcloud/endpoints/rpc.js`) across all 4 Admin Reward Purchases
// endpoints:
//   1. GET  /api/admin/reward-purchases
//   2. GET  /api/admin/reward-purchases/:id
//   3. POST /api/admin/reward-purchases/:id/fulfill
//   4. POST /api/admin/reward-purchases/:id/cancel
//
// Coverage:
// - RBAC & Legacy Permission Escalation Prevention (`wallet.view`, `view_transactions`,
//   `wallet.manage`, `super_admin`, unrelated roles, regular users, and direct
//   handler defensive checks + raw DB proxy assertion).
// - Filtering, pagination bounds & validation, and single purchase detail.
// - Fulfillment: vpn_link validation/sanitization, Telegram HTML escaping vs raw DB
//   storage, Telegram-first delivery (502 TELEGRAM_SEND_FAILED preserves pending),
//   retry recovery, and concurrent double-fulfill prevention (409).
// - Cancellation with exact, idempotent refund via `wallet-ledger.js`
//   `refundTransaction`, spoofed client amount immunity, crash-recovery & retry
//   idempotency, concurrent cancel race protection, fulfill-vs-cancel race protection,
//   maintenance lock fail-closed (503), and invalid/missing/ambiguous original
//   transaction fail-closed guards (409).
// - R33 Tombstone PII masking on GET and mutation fencing (409 USER_TOMBSTONED) on
//   fulfill and cancel (both `deleted_users` and `claim:acct_del:<uid>`).
// - Audit logging in `admin_logs` with `refund_ref_id`, `refund_tx_id`, `refund_amount`.
// - RPC Gateway method-aware routing allowlist enforcement.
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

const BOT_TOKEN = "888888:TEST_BATCH2C_PHASE2B_SECRET_BOT_TOKEN";
const S2S_SECRET = "test_batch2c_phase2b_s2s_hmac_secret_32bytes";

const SUPER_ADMIN_ID = "920001";
const WALLET_VIEW_ADMIN_ID = "920002";
const LEGACY_VIEW_TX_ADMIN_ID = "920003";
const WALLET_MANAGE_ADMIN_ID = "920004";
const TICKET_ONLY_ADMIN_ID = "920005";
const REGULAR_USER_ID = "220001";
const TOMBSTONED_USER_ID = "220002";
const ACTIVE_CLAIM_USER_ID = "220003";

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
    async exec(rawSql) {
      sqlite.exec(rawSql);
      return { ok: true };
    },
  };
}

function buildTelegramInitData(botToken, userObj, authDateSec) {
  const params = new Map();
  params.set("auth_date", String(authDateSec));
  params.set("query_id", "AAH_batch2c_phase2b_test");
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

async function setupEnvironment(nowMs = 1786000000000) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const walletMod = await import("../tgcloud/lib/wallet-ledger.js");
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
  let sendMessageBehavior = async (payload) => {
    sentMessages.push(payload);
    return { ok: true, result: { message_id: sentMessages.length } };
  };

  const apiClient = {
    async sendMessage(payload) {
      return await sendMessageBehavior(payload);
    },
  };

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;
  globalThis.__TEST_SDK_FETCH__ = async () => {
    throw new Error("External fetch should not be called in Phase 2B tests");
  };

  // Seed admins with distinct RBAC roles
  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: ["*"] },
    { id: WALLET_VIEW_ADMIN_ID, role: "admin", perms: ["wallet.view"] },
    { id: LEGACY_VIEW_TX_ADMIN_ID, role: "admin", perms: ["view_transactions"] },
    { id: WALLET_MANAGE_ADMIN_ID, role: "admin", perms: ["wallet.manage"] },
    { id: TICKET_ONLY_ADMIN_ID, role: "support_admin", perms: ["tickets.view", "tickets.reply"] },
  ];
  for (const a of admins) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, created_at, updated_at)
       VALUES (:uid, :uname, 'Admin', :role, :now, :now)`,
      { ":uid": a.id, ":uname": `admin_${a.id}`, ":role": a.role, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:uid, :role, :perms, 1, :now, :now)`,
      {
        ":uid": a.id,
        ":role": a.role,
        ":perms": JSON.stringify(a.perms),
        ":now": nowSec,
      }
    );
  }

  // Seed regular user + tombstoned user + active deletion claim user
  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, last_name, is_premium, created_at, updated_at)
     VALUES (:uid, 'alice_btc', 'Alice', 'Satoshi', 1, :now, :now)`,
    { ":uid": REGULAR_USER_ID, ":now": nowSec }
  );
  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, last_name, is_premium, created_at, updated_at)
     VALUES (:uid, 'ghost_deleted', 'Ghost', 'User', 1, :now, :now)`,
    { ":uid": TOMBSTONED_USER_ID, ":now": nowSec }
  );
  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, last_name, is_premium, created_at, updated_at)
     VALUES (:uid, 'claiming_del', 'Claiming', 'Delete', 1, :now, :now)`,
    { ":uid": ACTIVE_CLAIM_USER_ID, ":now": nowSec }
  );

  const app = routerMod.createTelegramServerlessApp({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl: "https://app.amirbtc.test",
    telegramAppId: "app_test_2b",
    nowMs: () => currentNowMs,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcTestChannel",
    botUsername: "AmirBtcTestBot",
    webAppUrl: "https://app.amirbtc.test",
    telegramAppId: "app_test_2b",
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
        query_id: "AAH_rpc_phase2b",
        user: {
          id: Number(userId),
          username,
          first_name: "Test",
          last_name: "User",
        },
      },
    };
  }

  async function seedUserWithPurchase({
    userId = REGULAR_USER_ID,
    initialCredit = 2000,
    planId = "vpn_30d",
    planName = "VPN 40GB",
    vpnGb = 40,
    costAb = 500,
    durationDays = 30,
    status = "pending",
    trackingId = `VPN-20261204-${Math.floor(Math.random() * 9000 + 1000)}`,
    txRefId = `vpn_purchase:${userId}:${planId}:${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createDebitTx = true,
    debitAmountOverride = null,
    debitUserOverride = null,
    debitTxType = "vpn_purchase",
  } = {}) {
    const ts = Math.floor(currentNowMs / 1000);
    if (initialCredit > 0) {
      await walletMod.creditTokens(
        rawDb,
        {
          userId,
          amount: initialCredit,
          txType: "admin_credit",
          description: "Seed balance",
          refId: `seed:${userId}:${ts}:${Math.random().toString(36).slice(2, 8)}`,
          source: "test_seed",
          nowSec: ts,
        },
        { nowSec: ts }
      );
    }

    let debitTx = null;
    if (createDebitTx) {
      const actualDebitUser = debitUserOverride || userId;
      if (actualDebitUser !== userId) {
        await walletMod.creditTokens(
          rawDb,
          {
            userId: actualDebitUser,
            amount: 2000,
            txType: "admin_credit",
            description: "Seed alt user",
            refId: `seed_alt:${actualDebitUser}:${ts}:${Math.random().toString(36).slice(2, 8)}`,
            source: "test_seed",
            nowSec: ts,
          },
          { nowSec: ts }
        );
      }
      const debitAmt = debitAmountOverride !== null ? debitAmountOverride : costAb;
      const debitRes = await walletMod.debitTokens(
        rawDb,
        {
          userId: actualDebitUser,
          amount: debitAmt,
          txType: debitTxType,
          description: `Purchase ${planName}`,
          refId: txRefId,
          source: "vpn_market",
          metadata: { plan_id: planId, vpn_gb: vpnGb, duration_days: durationDays },
          nowSec: ts,
        },
        { nowSec: ts }
      );
      debitTx = debitRes.transaction;
    }

    const ins = await rawDb.run(
      `INSERT INTO reward_purchases
         (user_id, reward_type, plan_id, plan_name, vpn_gb, cost_ab, duration_days,
          status, tracking_id, tx_ref_id, created_at, updated_at)
       VALUES
         (:uid, 'vpn', :pid, :pname, :gb, :cost, :days,
          :status, :tid, :ref, :now, :now)`,
      {
        ":uid": String(userId),
        ":pid": planId,
        ":pname": planName,
        ":gb": vpnGb,
        ":cost": costAb,
        ":days": durationDays,
        ":status": status,
        ":tid": trackingId,
        ":ref": txRefId,
        ":now": ts,
      }
    );

    return {
      purchaseId: Number(ins.lastInsertRowid),
      trackingId,
      txRefId,
      debitTx,
    };
  }

  return {
    rawDb,
    app,
    rpcMod,
    rpcHandler,
    walletMod,
    vaultMod,
    adminCommerceMod,
    sentMessages,
    setSendMessageBehavior(fn) {
      sendMessageBehavior = fn;
    },
    setNowMs(nextMs) {
      currentNowMs = nextMs;
      globalThis.__TEST_SDK_DB__ = rawDb;
      globalThis.__TEST_SDK_API__ = apiClient;
    },
    makeInitDataHeader,
    makePlatformCtx,
    seedUserWithPurchase,
  };
}

describe("Batch 2C / Phase 2B — Telegram-First Admin Reward Purchases", () => {
  it("1. RBAC & Legacy Permission Guard: enforces wallet.view on GETs, wallet.manage on POSTs, blocks view_transactions escalation, and enforces defensive handler checks", async () => {
    const env = await setupEnvironment();
    const seeded = await env.seedUserWithPurchase();

    // 1A. Regular user is denied (403 FORBIDDEN_ADMIN_ONLY) on all 4 routes
    for (const req of [
      { method: "GET", path: "/api/admin/reward-purchases" },
      { method: "GET", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: "vless://valid-config-link-12345" },
      },
      { method: "POST", path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel` },
    ]) {
      const res = await env.rpcHandler(req, env.makePlatformCtx(REGULAR_USER_ID));
      assert.equal(res.status, 403);
      assert.equal(res.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // 1B. Unrelated admin (`tickets.reply`) is denied (403) on all 4 routes
    for (const req of [
      { method: "GET", path: "/api/admin/reward-purchases" },
      { method: "GET", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: "vless://valid-config-link-12345" },
      },
      { method: "POST", path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel` },
    ]) {
      const res = await env.rpcHandler(req, env.makePlatformCtx(TICKET_ONLY_ADMIN_ID));
      assert.equal(res.status, 403);
      assert.equal(res.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // 1C. `wallet.view` admin and legacy `view_transactions` admin CAN access both GET endpoints
    for (const viewerId of [WALLET_VIEW_ADMIN_ID, LEGACY_VIEW_TX_ADMIN_ID]) {
      const listRes = await env.rpcHandler(
        { method: "GET", path: "/api/admin/reward-purchases" },
        env.makePlatformCtx(viewerId)
      );
      assert.equal(listRes.status, 200);
      assert.equal(listRes.body.status, "success");
      assert.equal(listRes.body.total, 1);

      const detailRes = await env.rpcHandler(
        { method: "GET", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
        env.makePlatformCtx(viewerId)
      );
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.body.purchase.id, seeded.purchaseId);

      // MUST be denied (403) on POST fulfill and POST cancel (no view_transactions -> wallet.manage escalation!)
      const fulfillDenied = await env.rpcHandler(
        {
          method: "POST",
          path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
          body: { vpn_link: "vless://attempt-by-viewer-123456" },
        },
        env.makePlatformCtx(viewerId)
      );
      assert.equal(fulfillDenied.status, 403);
      assert.equal(fulfillDenied.body.code, "FORBIDDEN_ADMIN_ONLY");

      const cancelDenied = await env.rpcHandler(
        {
          method: "POST",
          path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel`,
        },
        env.makePlatformCtx(viewerId)
      );
      assert.equal(cancelDenied.status, 403);
      assert.equal(cancelDenied.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // 1D. `wallet.manage` only (without `wallet.view`) is denied on GETs (strict separation: GET requires wallet.view)
    const mgrOnlyList = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases" },
      env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID)
    );
    assert.equal(mgrOnlyList.status, 403);
    assert.equal(mgrOnlyList.body.code, "FORBIDDEN_ADMIN_ONLY");

    const mgrOnlyDetail = await env.rpcHandler(
      { method: "GET", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
      env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID)
    );
    assert.equal(mgrOnlyDetail.status, 403);
    assert.equal(mgrOnlyDetail.body.code, "FORBIDDEN_ADMIN_ONLY");

    // Super admin CAN access both GETs and POSTs
    const superList = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases" },
      env.makePlatformCtx(SUPER_ADMIN_ID)
    );
    assert.equal(superList.status, 200);

    // 1E. Defensive handler-level RBAC check (calling controller directly bypassing router gate)
    const directResViewer = await env.app.adminCommerceAdsHandlers.handleAdminCancelRewardPurchase(
      {
        db: env.app.publicDb,
        user: { id: LEGACY_VIEW_TX_ADMIN_ID },
        json(payload, status = 200) {
          return { status, body: payload };
        },
      },
      String(seeded.purchaseId)
    );
    assert.equal(directResViewer.status, 403);
    assert.equal(directResViewer.body.code, "FORBIDDEN_ADMIN_ONLY");

    // 1F. Raw DB handle passed to handler must throw SECURITY_VIOLATION_RAW_DB_IN_PUBLIC_HANDLER
    await assert.rejects(
      async () => {
        await env.app.adminCommerceAdsHandlers.handleAdminListRewardPurchases({
          db: env.rawDb,
          user: { id: SUPER_ADMIN_ID },
          json: (p, s = 200) => ({ status: s, body: p }),
        });
      },
      /SECURITY_VIOLATION_RAW_DB_IN_PUBLIC_HANDLER/
    );
  });

  it("2. List, Filter, Pagination & Detail Validation: validates status filter, pagination parameters, and purchase IDs", async () => {
    const env = await setupEnvironment();
    const p1 = await env.seedUserWithPurchase({ status: "pending", trackingId: "VPN-P1", vpnGb: 40 });
    const p2 = await env.seedUserWithPurchase({
      status: "fulfilled",
      trackingId: "VPN-P2",
      planId: "vpn_7d",
      vpnGb: 15,
      costAb: 150,
    });
    const p3 = await env.seedUserWithPurchase({
      status: "cancelled",
      trackingId: "VPN-P3",
      planId: "vpn_pro",
      vpnGb: 80,
      costAb: 800,
    });

    const viewerCtx = env.makePlatformCtx(WALLET_VIEW_ADMIN_ID);

    // Filter by status=pending
    const resPending = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases", query: { status: "pending" } },
      viewerCtx
    );
    assert.equal(resPending.status, 200);
    assert.equal(resPending.body.total, 1);
    assert.equal(resPending.body.purchases[0].id, p1.purchaseId);
    assert.equal(resPending.body.purchases[0].username, "alice_btc");
    assert.equal(resPending.body.purchases[0].display_name, "Alice Satoshi");

    // Filter by status=fulfilled
    const resFulfilled = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases", query: { status: "fulfilled" } },
      viewerCtx
    );
    assert.equal(resFulfilled.status, 200);
    assert.equal(resFulfilled.body.total, 1);
    assert.equal(resFulfilled.body.purchases[0].id, p2.purchaseId);

    // Pagination with limit=1, offset=1
    const resPage = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases", query: { limit: 1, offset: 1 } },
      viewerCtx
    );
    assert.equal(resPage.status, 200);
    assert.equal(resPage.body.total, 3);
    assert.equal(resPage.body.limit, 1);
    assert.equal(resPage.body.offset, 1);
    assert.equal(resPage.body.purchases.length, 1);

    // Invalid status filter -> 400 INVALID_STATUS_FILTER
    const resBadStatus = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases", query: { status: "archived" } },
      viewerCtx
    );
    assert.equal(resBadStatus.status, 400);
    assert.equal(resBadStatus.body.code, "INVALID_STATUS_FILTER");

    // Invalid pagination params -> 400 INVALID_PAGINATION
    for (const badQuery of [{ limit: 0 }, { limit: -5 }, { limit: "abc" }, { offset: -1 }, { page: 0 }]) {
      const resBadPag = await env.rpcHandler(
        { method: "GET", path: "/api/admin/reward-purchases", query: badQuery },
        viewerCtx
      );
      assert.equal(resBadPag.status, 400);
      assert.equal(resBadPag.body.code, "INVALID_PAGINATION");
    }

    // Detail endpoint: valid ID (200), non-existent ID (404), invalid IDs (422)
    const resDetail = await env.rpcHandler(
      { method: "GET", path: `/api/admin/reward-purchases/${p3.purchaseId}` },
      viewerCtx
    );
    assert.equal(resDetail.status, 200);
    assert.equal(resDetail.body.purchase.id, p3.purchaseId);
    assert.equal(resDetail.body.purchase.status, "cancelled");

    const resNotFound = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases/999999" },
      viewerCtx
    );
    assert.equal(resNotFound.status, 404);
    assert.equal(resNotFound.body.code, "NOT_FOUND");

    for (const badId of ["0", "-5", "abc"]) {
      const resBadId = await env.rpcHandler(
        { method: "GET", path: `/api/admin/reward-purchases/${badId}` },
        viewerCtx
      );
      assert.equal(resBadId.status, 422);
      assert.equal(resBadId.body.code, "INVALID_PURCHASE_ID");
    }
  });

  it("3. Fulfillment: validates vpn_link, HTML-escapes Telegram message while storing raw link in DB, enforces Telegram-first delivery (502 on failure), and blocks double-fulfill", async () => {
    const env = await setupEnvironment();
    const seeded = await env.seedUserWithPurchase({
      planName: "VPN 50GB <Fast & Secure>",
      vpnGb: 50,
      costAb: 600,
      durationDays: 30,
    });
    const mgrCtx = env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID);

    // 3A. Short or empty vpn_link -> 422 MISSING_VPN_LINK
    const resShort = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: "short" },
      },
      mgrCtx
    );
    assert.equal(resShort.status, 422);
    assert.equal(resShort.body.code, "MISSING_VPN_LINK");

    // 3B. Oversized vpn_link (> 2048 chars) -> 422 INVALID_VPN_LINK
    const resLong = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: `vless://${"a".repeat(2050)}` },
      },
      mgrCtx
    );
    assert.equal(resLong.status, 422);
    assert.equal(resLong.body.code, "INVALID_VPN_LINK");

    // 3C. Telegram send failure -> 502 TELEGRAM_SEND_FAILED, purchase remains 'pending' in DB
    env.setSendMessageBehavior(async () => {
      throw new Error("403 Forbidden: bot was blocked by the user");
    });

    const rawVpnLink =
      "vless://uuid-1234@vpn.amirbtc.com:443?encryption=none&security=tls&sni=cdn.example.com#AmirBTC<script>alert(1)</script>";

    const resTgFail = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: rawVpnLink },
      },
      mgrCtx
    );
    assert.equal(resTgFail.status, 502);
    assert.equal(resTgFail.body.code, "TELEGRAM_SEND_FAILED");

    const rowAfterFail = await env.rawDb.get(
      `SELECT status, vpn_link, fulfilled_at, fulfilled_by FROM reward_purchases WHERE id = :id`,
      { ":id": seeded.purchaseId }
    );
    assert.equal(rowAfterFail.status, "pending");
    assert.equal(rowAfterFail.vpn_link, null);
    assert.equal(rowAfterFail.fulfilled_at, null);
    assert.equal(rowAfterFail.fulfilled_by, null);

    // 3D. Telegram recovers -> retry fulfillment succeeds (200), HTML is escaped in Telegram, raw link stored in DB
    env.setSendMessageBehavior(async (payload) => {
      env.sentMessages.push(payload);
      return { ok: true, result: { message_id: 101 } };
    });

    const resFulfill = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: `\u0000  ${rawVpnLink} \u0007` },
      },
      mgrCtx
    );
    assert.equal(resFulfill.status, 200);
    assert.equal(resFulfill.body.status, "success");
    assert.equal(resFulfill.body.telegram_sent, true);
    assert.equal(resFulfill.body.purchase.status, "fulfilled");
    assert.equal(resFulfill.body.purchase.vpn_link, rawVpnLink);
    assert.equal(resFulfill.body.purchase.fulfilled_by, WALLET_MANAGE_ADMIN_ID);
    assert.ok(Number(resFulfill.body.purchase.expires_at) > 0);

    // Verify Telegram message HTML escaping
    assert.equal(env.sentMessages.length, 1);
    const tgPayload = env.sentMessages[0];
    assert.equal(tgPayload.chat_id, REGULAR_USER_ID);
    assert.equal(tgPayload.parse_mode, "HTML");
    assert.ok(
      tgPayload.text.includes(
        "vless://uuid-1234@vpn.amirbtc.com:443?encryption=none&amp;security=tls&amp;sni=cdn.example.com#AmirBTC&lt;script&gt;alert(1)&lt;/script&gt;"
      ),
      "Telegram HTML message must escape &, <, > in vpn_link"
    );
    assert.ok(
      tgPayload.text.includes("VPN 50GB &lt;Fast &amp; Secure&gt;"),
      "Telegram HTML message must escape &, <, > in plan_name"
    );
    assert.ok(!tgPayload.text.includes("<script>"), "Unescaped <script> tag must never appear in HTML message");

    // Verify DB stores raw sanitized vpn_link (NOT HTML-escaped)
    const rowAfterFulfill = await env.rawDb.get(
      `SELECT status, vpn_link, fulfilled_by FROM reward_purchases WHERE id = :id`,
      { ":id": seeded.purchaseId }
    );
    assert.equal(rowAfterFulfill.status, "fulfilled");
    assert.equal(rowAfterFulfill.vpn_link, rawVpnLink);
    assert.equal(rowAfterFulfill.fulfilled_by, WALLET_MANAGE_ADMIN_ID);

    // Verify audit log in `admin_logs`
    const logRow = await env.rawDb.get(
      `SELECT * FROM admin_logs WHERE action = 'reward_purchase.fulfill' AND target_id = :tid`,
      { ":tid": String(seeded.purchaseId) }
    );
    assert.ok(logRow);
    assert.equal(logRow.admin_id, WALLET_MANAGE_ADMIN_ID);
    assert.equal(logRow.target_type, "reward_purchase");

    // 3E. Repeat fulfill on already fulfilled purchase -> 409 ALREADY_PROCESSED (no second Telegram message)
    const resDupFulfill = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill`,
        body: { vpn_link: rawVpnLink },
      },
      mgrCtx
    );
    assert.equal(resDupFulfill.status, 409);
    assert.equal(resDupFulfill.body.code, "ALREADY_PROCESSED");
    assert.equal(env.sentMessages.length, 1);
  });

  it("4. Cancel with Exact Idempotent Refund: determines amount from original ledger debit, ignores spoofed client input, handles retries & concurrency idempotently, and logs refund_ref_id", async () => {
    const env = await setupEnvironment();
    const seeded = await env.seedUserWithPurchase({
      initialCredit: 2000,
      costAb: 500,
      planId: "vpn_30d",
      planName: "VPN 40GB",
    });
    const mgrCtx = env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID);

    // Balance after 2000 seed - 500 purchase debit = 1500
    const balBefore = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balBefore.balance, 1500);

    // Seed a matching pending_refunds row to verify refundTransaction settles it too
    const expectedRefundRefId = `refund:tx:${seeded.debitTx.id}`;
    await env.rawDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, refund_ref_id, original_ref_id, source, description, metadata, status, retry_count, created_at, updated_at)
       VALUES
         (:uid, 500, :rref, :oref, 'admin_cancel_reward_purchase', 'Pending refund', '{}', 'pending', 0, 1786000000, 1786000000)`,
      {
        ":uid": REGULAR_USER_ID,
        ":rref": expectedRefundRefId,
        ":oref": seeded.txRefId,
      }
    );

    // 4A. First cancel call with spoofed client body `{ amount: 999999, cost_ab: 999999 }`
    const resCancel1 = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel`,
        body: { amount: 999999, cost_ab: 999999, refund_amount: 999999 },
      },
      mgrCtx
    );
    assert.equal(resCancel1.status, 200);
    assert.equal(resCancel1.body.status, "success");
    assert.equal(resCancel1.body.cancelled, true);
    assert.equal(resCancel1.body.idempotent, false);
    assert.equal(resCancel1.body.refund_amount, 500);
    assert.equal(resCancel1.body.refund_ref_id, expectedRefundRefId);
    assert.equal(resCancel1.body.balance, 2000);
    assert.equal(resCancel1.body.refund.amount, 500);
    assert.equal(resCancel1.body.refund.idempotent, false);
    assert.equal(resCancel1.body.refund.original_tx_id, seeded.debitTx.id);
    assert.equal(resCancel1.body.refund.original_ref_id, seeded.txRefId);

    // Verify wallet balance restored to exactly 2000 (not 999999!)
    const balAfter1 = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balAfter1.balance, 2000);

    // Verify pending_refunds row was settled
    const pendingRefundRow = await env.rawDb.get(
      `SELECT status FROM pending_refunds WHERE refund_ref_id = :rref`,
      { ":rref": expectedRefundRefId }
    );
    assert.equal(pendingRefundRow.status, "completed");

    // Verify audit log in `admin_logs` contains refund_ref_id and refund_amount
    const cancelLogs1 = await env.rawDb.all(
      `SELECT * FROM admin_logs WHERE action = 'reward_purchase.cancel' AND target_id = :tid`,
      { ":tid": String(seeded.purchaseId) }
    );
    assert.equal(cancelLogs1.length, 1);
    const parsedDetails = JSON.parse(cancelLogs1[0].details);
    assert.equal(parsedDetails.refund_ref_id, expectedRefundRefId);
    assert.equal(parsedDetails.refund_amount, 500);
    assert.equal(parsedDetails.original_tx_id, seeded.debitTx.id);
    assert.equal(parsedDetails.original_ref_id, seeded.txRefId);

    // 4B. Idempotent retry of cancel on the same purchase -> 200 with idempotent=true, NO double credit, NO duplicate log
    const resCancel2 = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel`,
      },
      mgrCtx
    );
    assert.equal(resCancel2.status, 200);
    assert.equal(resCancel2.body.cancelled, true);
    assert.equal(resCancel2.body.idempotent, true);
    assert.equal(resCancel2.body.refund.idempotent, true);
    assert.equal(resCancel2.body.balance, 2000);

    const balAfter2 = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balAfter2.balance, 2000);

    const refundTxs = await env.rawDb.all(
      `SELECT * FROM token_transactions WHERE ref_id = :rref`,
      { ":rref": expectedRefundRefId }
    );
    assert.equal(refundTxs.length, 1);

    const cancelLogs2 = await env.rawDb.all(
      `SELECT * FROM admin_logs WHERE action = 'reward_purchase.cancel' AND target_id = :tid`,
      { ":tid": String(seeded.purchaseId) }
    );
    assert.equal(cancelLogs2.length, 1, "Idempotent retry must not insert duplicate admin_logs rows");

    // 4C. Crash-recovery simulation: refund tx already exists in `token_transactions` while purchase status is still 'pending'
    const crashSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 300,
      vpnGb: 15,
      planId: "vpn_7d",
      planName: "VPN 15GB",
    });
    // Manually run refundTransaction without updating reward_purchases.status
    await env.walletMod.refundTransaction(env.rawDb, {
      originalTxId: crashSeed.debitTx.id,
      reason: "Simulated pre-crash refund",
    });
    const balMidCrash = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balMidCrash.balance, 2000);

    // Now admin retries cancel endpoint -> must transition pending -> cancelled without crediting another 300!
    const resCrashRecover = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${crashSeed.purchaseId}/cancel`,
      },
      mgrCtx
    );
    assert.equal(resCrashRecover.status, 200);
    assert.equal(resCrashRecover.body.cancelled, true);
    assert.equal(resCrashRecover.body.purchase.status, "cancelled");
    const balAfterCrashRecover = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balAfterCrashRecover.balance, 2000, "Crash recovery retry must not double-credit user");
  });

  it("5. Concurrency & Race Conditions: concurrent cancels credit once; concurrent fulfill vs cancel never leaves inconsistent state", async () => {
    const env = await setupEnvironment();
    const mgrCtx = env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID);
    const superCtx = env.makePlatformCtx(SUPER_ADMIN_ID);

    // 5A. 3 concurrent cancel requests on the same pending order
    const raceCancelSeed = await env.seedUserWithPurchase({
      initialCredit: 1000,
      costAb: 400,
      vpnGb: 40,
      planId: "vpn_30d",
    });
    const balBeforeRace = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balBeforeRace.balance, 600);

    const [c1, c2, c3] = await Promise.all([
      env.rpcHandler(
        { method: "POST", path: `/api/admin/reward-purchases/${raceCancelSeed.purchaseId}/cancel` },
        mgrCtx
      ),
      env.rpcHandler(
        { method: "POST", path: `/api/admin/reward-purchases/${raceCancelSeed.purchaseId}/cancel` },
        superCtx
      ),
      env.rpcHandler(
        { method: "POST", path: `/api/admin/reward-purchases/${raceCancelSeed.purchaseId}/cancel` },
        mgrCtx
      ),
    ]);

    for (const r of [c1, c2, c3]) {
      assert.equal(r.status, 200);
      assert.equal(r.body.cancelled, true);
    }
    const balAfterRace = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balAfterRace.balance, 1000, "Concurrent cancel calls must credit exactly once (+400)");

    const raceRefundRows = await env.rawDb.all(
      `SELECT * FROM token_transactions WHERE ref_id = :rref`,
      { ":rref": `refund:tx:${raceCancelSeed.debitTx.id}` }
    );
    assert.equal(raceRefundRows.length, 1);

    // 5B. Concurrent fulfill vs cancel while Telegram sendMessage is in flight
    const raceFulfillCancelSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 250,
      vpnGb: 15,
      planId: "vpn_7d",
    });
    const balAfterPurchase2 = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balAfterPurchase2.balance, 750);

    // While sendMessage is in flight, fire a concurrent cancel request
    let concurrentCancelPromise = null;
    env.setSendMessageBehavior(async (payload) => {
      env.sentMessages.push(payload);
      concurrentCancelPromise = env.rpcHandler(
        { method: "POST", path: `/api/admin/reward-purchases/${raceFulfillCancelSeed.purchaseId}/cancel` },
        superCtx
      );
      await concurrentCancelPromise;
      return { ok: true, result: { message_id: 555 } };
    });

    const fulfillRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/reward-purchases/${raceFulfillCancelSeed.purchaseId}/fulfill`,
        body: { vpn_link: "vless://concurrent-race-link-123456" },
      },
      mgrCtx
    );
    const cancelRes = await concurrentCancelPromise;

    // Cancel completed during sendMessage flight -> purchase is cancelled & refunded, so fulfill's conditional UPDATE must fail with 409!
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.cancelled, true);
    assert.equal(fulfillRes.status, 409);

    const finalPurchase = await env.rawDb.get(
      `SELECT status FROM reward_purchases WHERE id = :id`,
      { ":id": raceFulfillCancelSeed.purchaseId }
    );
    assert.equal(finalPurchase.status, "cancelled");
    const balFinal = await env.walletMod.getBalance(env.rawDb, REGULAR_USER_ID);
    assert.equal(balFinal.balance, 1000);
  });

  it("6. Fail-Closed Financial Guards: rejects missing, invalid, cross-user, positive-amount, or ambiguous original transactions and respects maintenance lock", async () => {
    const env = await setupEnvironment();
    const mgrCtx = env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID);

    // 6A. Already fulfilled purchase cannot be cancelled
    const fulfilledSeed = await env.seedUserWithPurchase({
      initialCredit: 3000,
      costAb: 200,
      vpnGb: 10,
      status: "fulfilled",
    });
    const resFulfilledCancel = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${fulfilledSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resFulfilledCancel.status, 409);
    assert.equal(resFulfilledCancel.body.code, "ALREADY_PROCESSED");

    // 6B. Missing/empty tx_ref_id -> 409 INVALID_ORIGINAL_TRANSACTION
    const emptyRefSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 200,
      vpnGb: 20,
      txRefId: "",
      createDebitTx: false,
    });
    const resEmptyRef = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${emptyRefSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resEmptyRef.status, 409);
    assert.equal(resEmptyRef.body.code, "INVALID_ORIGINAL_TRANSACTION");

    // 6C. Missing original transaction in `token_transactions` -> 409 ORIGINAL_TRANSACTION_NOT_FOUND
    const missingTxSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 200,
      vpnGb: 30,
      txRefId: "vpn_purchase:missing_in_ledger:12345",
      createDebitTx: false,
    });
    const resMissingTx = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${missingTxSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resMissingTx.status, 409);
    assert.equal(resMissingTx.body.code, "ORIGINAL_TRANSACTION_NOT_FOUND");

    // 6D. Cross-user mismatch (`origTx.user_id !== purchase.user_id`) -> 409 ORIGINAL_TRANSACTION_MISMATCH
    const crossUserSeed = await env.seedUserWithPurchase({
      userId: REGULAR_USER_ID,
      initialCredit: 0,
      costAb: 200,
      vpnGb: 40,
      debitUserOverride: WALLET_VIEW_ADMIN_ID,
    });
    const resCrossUser = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${crossUserSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resCrossUser.status, 409);
    assert.equal(resCrossUser.body.code, "ORIGINAL_TRANSACTION_MISMATCH");

    // 6E. Ambiguous amount mismatch (`purchase.cost_ab !== Math.abs(origTx.amount)`) -> 409 AMBIGUOUS_ORIGINAL_TRANSACTION
    const amountMismatchSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 500,
      vpnGb: 50,
      debitAmountOverride: 250,
    });
    const resAmountMismatch = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${amountMismatchSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resAmountMismatch.status, 409);
    assert.equal(resAmountMismatch.body.code, "AMBIGUOUS_ORIGINAL_TRANSACTION");

    // 6F. Positive credit transaction pointed to by `tx_ref_id` -> 409 INVALID_ORIGINAL_TRANSACTION
    const creditRef = "credit_masquerading_as_purchase_ref";
    await env.walletMod.creditTokens(env.rawDb, {
      userId: REGULAR_USER_ID,
      amount: 300,
      txType: "reward",
      description: "Positive credit",
      refId: creditRef,
    });
    const positiveTxSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 300,
      vpnGb: 60,
      txRefId: creditRef,
      createDebitTx: false,
    });
    const resPosTx = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${positiveTxSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resPosTx.status, 409);
    assert.equal(resPosTx.body.code, "INVALID_ORIGINAL_TRANSACTION");

    // Verify all failed-closed purchases remained 'pending'
    for (const pid of [
      emptyRefSeed.purchaseId,
      missingTxSeed.purchaseId,
      crossUserSeed.purchaseId,
      amountMismatchSeed.purchaseId,
      positiveTxSeed.purchaseId,
    ]) {
      const row = await env.rawDb.get(`SELECT status FROM reward_purchases WHERE id = :id`, {
        ":id": pid,
      });
      assert.equal(row.status, "pending", `Failed-closed purchase #${pid} must remain pending`);
    }

    // 6G. Maintenance Lock (`ledger_maintenance_lock = 'LOCKED'`) -> 503 LEDGER_MAINTENANCE_LOCKED, purchase remains pending
    const lockSeed = await env.seedUserWithPurchase({
      initialCredit: 0,
      costAb: 100,
      vpnGb: 70,
    });
    await env.walletMod.acquireLedgerMaintenanceLock(env.rawDb, {
      adminId: SUPER_ADMIN_ID,
      reason: "Phase 2B maintenance lock test",
    });

    const resLocked = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${lockSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resLocked.status, 503);
    assert.equal(resLocked.body.code, "LEDGER_MAINTENANCE_LOCKED");

    const rowWhileLocked = await env.rawDb.get(
      `SELECT status FROM reward_purchases WHERE id = :id`,
      { ":id": lockSeed.purchaseId }
    );
    assert.equal(rowWhileLocked.status, "pending", "Purchase must remain pending when maintenance lock blocks refund");

    // Release maintenance lock and retry -> succeeds cleanly!
    await env.walletMod.releaseLedgerMaintenanceLock(env.rawDb, {
      adminId: SUPER_ADMIN_ID,
      reason: "Maintenance lock test complete",
    });

    const resUnlocked = await env.rpcHandler(
      { method: "POST", path: `/api/admin/reward-purchases/${lockSeed.purchaseId}/cancel` },
      mgrCtx
    );
    assert.equal(resUnlocked.status, 200);
    assert.equal(resUnlocked.body.cancelled, true);
    assert.equal(resUnlocked.body.refund_amount, 100);
  });

  it("7. R33 Tombstone Fence & PII Masking: masks deleted users in GETs and blocks fulfill & cancel (409 USER_TOMBSTONED)", async () => {
    const env = await setupEnvironment();
    const viewerCtx = env.makePlatformCtx(WALLET_VIEW_ADMIN_ID);
    const mgrCtx = env.makePlatformCtx(WALLET_MANAGE_ADMIN_ID);

    // Seed purchase for user who then gets tombstoned in `deleted_users`
    const tombSeed = await env.seedUserWithPurchase({
      userId: TOMBSTONED_USER_ID,
      initialCredit: 1000,
      costAb: 300,
      trackingId: "VPN-TOMB-1",
    });
    await env.rawDb.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until) VALUES (:uid, :now, :cooldown)`,
      { ":uid": TOMBSTONED_USER_ID, ":now": 1786000000, ":cooldown": 1786086400 }
    );

    // Seed purchase for user with active deletion claim (`claim:acct_del:<uid>`)
    const claimSeed = await env.seedUserWithPurchase({
      userId: ACTIVE_CLAIM_USER_ID,
      initialCredit: 1000,
      costAb: 300,
      trackingId: "VPN-CLAIM-1",
    });
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at, updated_by)
       VALUES (:cid, 'LOCKED', :sections, :now, 'system')`,
      {
        ":cid": `claim:acct_del:${ACTIVE_CLAIM_USER_ID}`,
        ":sections": JSON.stringify({ state: "PENDING", lease_until: 1786099999 }),
        ":now": 1786000000,
      }
    );

    // 7A. GET /api/admin/reward-purchases masks PII for both tombstoned and active-claim users
    const listRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/reward-purchases" },
      viewerCtx
    );
    assert.equal(listRes.status, 200);
    for (const targetId of [tombSeed.purchaseId, claimSeed.purchaseId]) {
      const item = listRes.body.purchases.find((p) => p.id === targetId);
      assert.ok(item);
      assert.equal(item.is_deleted, true);
      assert.equal(item.username, null);
      assert.equal(item.first_name, null);
      assert.equal(item.last_name, null);
      assert.equal(item.display_name, "[deleted]");
    }

    // 7B. GET /api/admin/reward-purchases/:id also masks PII
    const detailRes = await env.rpcHandler(
      { method: "GET", path: `/api/admin/reward-purchases/${tombSeed.purchaseId}` },
      viewerCtx
    );
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.purchase.username, null);
    assert.equal(detailRes.body.purchase.display_name, "[deleted]");
    assert.equal(detailRes.body.purchase.is_deleted, true);

    // 7C. POST fulfill and POST cancel are blocked (409 USER_TOMBSTONED) for both users
    for (const pid of [tombSeed.purchaseId, claimSeed.purchaseId]) {
      const fulfillTomb = await env.rpcHandler(
        {
          method: "POST",
          path: `/api/admin/reward-purchases/${pid}/fulfill`,
          body: { vpn_link: "vless://should-not-be-sent-to-deleted-user" },
        },
        mgrCtx
      );
      assert.equal(fulfillTomb.status, 409);
      assert.equal(fulfillTomb.body.code, "USER_TOMBSTONED");

      const cancelTomb = await env.rpcHandler(
        { method: "POST", path: `/api/admin/reward-purchases/${pid}/cancel` },
        mgrCtx
      );
      assert.equal(cancelTomb.status, 409);
      assert.equal(cancelTomb.body.code, "USER_TOMBSTONED");
    }
    assert.equal(env.sentMessages.length, 0, "Zero Telegram messages may be sent to tombstoned users");
  });

  it("8. RPC Method-Aware Routing & Direct HTTP Router Parity: allows only configured HTTP verbs on /api/admin/reward-purchases*", async () => {
    const nowMs = 1786000000000;
    const env = await setupEnvironment(nowMs);
    const seeded = await env.seedUserWithPurchase();
    const superCtx = env.makePlatformCtx(SUPER_ADMIN_ID);

    // Disallowed method combinations on RPC Gateway must return 404 RPC_ROUTE_NOT_ALLOWED
    const disallowedRpcCalls = [
      { method: "POST", path: "/api/admin/reward-purchases" },
      { method: "PUT", path: "/api/admin/reward-purchases" },
      { method: "DELETE", path: "/api/admin/reward-purchases" },
      { method: "POST", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
      { method: "PUT", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
      { method: "DELETE", path: `/api/admin/reward-purchases/${seeded.purchaseId}` },
      { method: "GET", path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill` },
      { method: "PUT", path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill` },
      { method: "DELETE", path: `/api/admin/reward-purchases/${seeded.purchaseId}/fulfill` },
      { method: "GET", path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel` },
      { method: "PUT", path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel` },
      { method: "DELETE", path: `/api/admin/reward-purchases/${seeded.purchaseId}/cancel` },
    ];

    for (const call of disallowedRpcCalls) {
      const res = await env.rpcHandler(call, superCtx);
      assert.equal(res.status, 404, `Expected 404 for ${call.method} ${call.path}`);
      assert.equal(res.body.code, "RPC_ROUTE_NOT_ALLOWED");
    }

    // Direct Router HTTP Request verification with X-Telegram-Init-Data header
    const initHeader = env.makeInitDataHeader(WALLET_VIEW_ADMIN_ID);
    const httpListRes = await env.app.handleRequest({
      method: "GET",
      url: "https://amirbtc.tg/api/admin/reward-purchases?status=pending",
      nowMs,
      headers: { "x-telegram-init-data": initHeader },
    });
    assert.equal(httpListRes.status, 200);
    const httpListBody = JSON.parse(await httpListRes.text());
    assert.equal(httpListBody.status, "success");
    assert.equal(httpListBody.total, 1);
  });
});
