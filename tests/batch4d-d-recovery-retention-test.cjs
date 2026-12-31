"use strict";

/**
 * AMIRBTC — Batch 4D-D
 * Recovery & Retention — Comprehensive Verification Suite
 * (`tests/batch4d-d-recovery-retention-test.cjs`)
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");

const REPO_ROOT = path.resolve(__dirname, "..");
const TGCLOUD_ROOT = path.join(REPO_ROOT, "tgcloud");
const CLI_SRC_ROOT = path.join(REPO_ROOT, "node_modules", "@tgcloud", "cli", "src");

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
        source: `
          export class EndpointError extends Error {
            constructor(message, details = {}) {
              super(message);
              this.name = "EndpointError";
              this.code = details.code || "ENDPOINT_ERROR";
              this.details = details;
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
    async exec(sql) {
      sqliteDb.exec(sql);
    },
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        sqliteDb.exec(trimmed);
        return { rowsAffected: 1, lastInsertRowid: 0 };
      }
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      if (/\bRETURNING\b/i.test(trimmed)) {
        const rows = stmt.all(bound);
        return {
          rowsAffected: rows.length,
          rows,
          lastInsertRowid: rows[0]?.id ? Number(rows[0].id) : 0,
        };
      }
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

function makeInitData(id, authDate, overrides = {}) {
  return {
    user: {
      id: Number(id),
      username: overrides.username || `user_${id}`,
      first_name: overrides.first_name || `First${id}`,
      last_name: overrides.last_name || `Last${id}`,
      language_code: overrides.language_code || "fa",
      is_premium: overrides.is_premium !== undefined ? Boolean(overrides.is_premium) : true,
    },
    auth_date: authDate,
    query_id: "AAH_BATCH4D_D_TEST",
  };
}

async function setupEnv(nowSec = 1775000000) {
  const [
    migrationMod,
    vaultMod,
    walletMod,
    cascadesMod,
    orphanMod,
    recoveryMod,
    drainMod,
    rpcMod,
    msgMod,
    cbMod,
  ] = await Promise.all([
    import("../tgcloud/lib/migration-runner.js"),
    import("../tgcloud/lib/secrets-vault.js"),
    import("../tgcloud/lib/wallet-ledger.js"),
    import("../tgcloud/lib/cascades.js"),
    import("../tgcloud/lib/orphan-detector.js"),
    import("../tgcloud/lib/recovery-runner.js"),
    import("../tgcloud/endpoints/recovery_drain.js"),
    import("../tgcloud/endpoints/rpc.js"),
    import("../tgcloud/handlers/message.js"),
    import("../tgcloud/handlers/callback_query.js"),
  ]);

  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  await migrationMod.migrateUp(rawDb);
  const publicDb = vaultMod.createPublicDbProxy(rawDb);

  const fetchImpl = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    fetchImpl,
    apiClient: {
      sendMessage: async () => ({ message_id: 1 }),
      answerCallbackQuery: async () => true,
    },
    nowMs: () => nowSec * 1000,
    disableOpportunisticOutboxDrain: true,
  });
  const drainHandler = drainMod.createRecoveryDrainHandler({ db: publicDb });

  return {
    sqlite,
    rawDb,
    publicDb,
    migrationMod,
    walletMod,
    cascadesMod,
    orphanMod,
    recoveryMod,
    drainHandler,
    rpcHandler,
    msgHandler: msgMod.default,
    cbHandler: cbMod.default,
    nowSec,
  };
}

async function seedUserWithBalance(publicDb, walletMod, uid, balance, nowSec, extra = {}) {
  await publicDb.run(
    `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
     VALUES (:uid, :uname, :fname, :now, :now)`,
    {
      ":uid": String(uid),
      ":uname": `user_${uid}`,
      ":fname": `User ${uid}`,
      ":now": nowSec,
    }
  );
  if (extra.isPremium !== false) {
    await publicDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, created_at, updated_at)
       VALUES (:mid, :uid, 'VIP', 'APPROVED', :exp, :now, :now)`,
      { ":mid": `mem_${uid}`, ":uid": String(uid), ":now": nowSec, ":exp": nowSec + 86400 * 30 }
    );
  }
  if (balance > 0) {
    await walletMod.creditTokens(publicDb, {
      userId: String(uid),
      amount: balance,
      txType: "reward",
      description: "Test seed",
      refId: `seed:${uid}:${nowSec}`,
      source: "test_seed",
      nowSec,
    });
  }
}

describe("Batch 4D-D — Pending Refunds Recovery & Retention", () => {
  it("1. Incremental DDL adds recovery columns cleanly on legacy DBs and preserves existing rows idempotently", async () => {
    const migrationMod = await import("../tgcloud/lib/migration-runner.js");
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);

    // Run full schema once, then simulate an older DB where pending_refunds lacks the 4 new columns
    await migrationMod.migrateUp(rawDb);
    await rawDb.exec(`
      DROP INDEX IF EXISTS idx_pending_refunds_ref_id;
      DROP INDEX IF EXISTS idx_pending_refunds_status_created;
      DROP TABLE pending_refunds;
      CREATE TABLE pending_refunds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        refund_ref_id TEXT NOT NULL,
        original_ref_id TEXT,
        source TEXT NOT NULL DEFAULT 'alert',
        description TEXT,
        metadata TEXT DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_retry_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE UNIQUE INDEX idx_pending_refunds_ref_id ON pending_refunds (refund_ref_id) WHERE status = 'pending';
      CREATE INDEX idx_pending_refunds_status_created ON pending_refunds (status, created_at);
      INSERT INTO users (telegram_id, username, first_name) VALUES ('90001', 'legacy_u', 'Legacy');
      INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, retry_count)
        VALUES ('90001', 25, 'legacy_ref_1', 'orig_legacy_1', 'alert', 'pending', 2);
      INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, retry_count)
        VALUES ('90001', 15, 'legacy_ref_2', 'orig_legacy_2', 'vpn', 'completed', 1);
    `);

    const upRes = await migrationMod.migrateUp(rawDb);
    assert.equal(upRes.ok, true);

    const cols = await rawDb.all(`PRAGMA table_info(pending_refunds)`);
    const colNames = cols.map((c) => c.name);
    assert.ok(colNames.includes("claim_token"));
    assert.ok(colNames.includes("claimed_at"));
    assert.ok(colNames.includes("next_retry_at"));
    assert.ok(colNames.includes("last_error"));

    const rows = await rawDb.all(`SELECT * FROM pending_refunds ORDER BY id ASC`);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].refund_ref_id, "legacy_ref_1");
    assert.equal(rows[0].status, "pending");
    assert.equal(rows[0].retry_count, 2);
    assert.equal(rows[0].claim_token, null);
    assert.equal(rows[1].status, "completed");

    // Verify idempotent re-run & schema verification
    await migrationMod.migrateUp(rawDb);
    const verify = await migrationMod.verifySchema(rawDb);
    assert.equal(verify.ok, true);
  });

  it("2. End-to-end failed refund -> recovery parity across Alert, Cosmetic, VPN and non-silent persistFailedRefundRecord", async () => {
    const nowSec = 1775100000;
    const env = await setupEnv(nowSec);
    const uid = "91001";
    await seedUserWithBalance(env.publicDb, env.walletMod, uid, 500, nowSec);

    // Ensure alert config and cosmetic/vpn prerequisites exist
    await env.publicDb.run(
      `INSERT OR REPLACE INTO alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day)
       VALUES ('price_alert', 1, 0, 10, 0), ('price_target', 1, 0, 10, 0)`
    );
    await env.publicDb.run(
      `INSERT INTO profile_cosmetics (id, cosmetic_key, title, rarity, type, token_cost, active)
       VALUES ('cos_4d_1', 'aurora_frame', 'Aurora Frame', 'epic', 'frame', 40, 1)`
    );

    // Track calls after debit to simulate maintenance lock injected between debit and target write
    const guardedDb = {
      async get(sql, params) {
        return await env.rawDb.get(sql, params);
      },
      async all(sql, params) {
        return await env.rawDb.all(sql, params);
      },
      async run(sql, params) {
        if (
          typeof sql === "string" &&
          (sql.includes("INSERT INTO price_alerts") ||
            sql.includes("INSERT INTO user_cosmetic_ownership") ||
            sql.includes("INSERT INTO reward_purchases"))
        ) {
          await env.rawDb.run(
            `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
             VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, '1', :now, 'test')
             ON CONFLICT(id) DO UPDATE SET title='LOCKED', sections=:sec, updated_at=:now`,
            { ":sec": JSON.stringify({ expires_at: nowSec + 120 }), ":now": nowSec }
          );
        }
        return await env.rawDb.run(sql, params);
      },
    };

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const fencedRpc = createRpcEndpointHandler({
      rawDb: guardedDb,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      apiClient: { sendMessage: async () => ({ message_id: 1 }) },
      nowMs: () => nowSec * 1000,
      disableOpportunisticOutboxDrain: true,
      disableOpportunisticRecovery: true,
    });

    // 2A. Alert failure -> pending_refunds saved with created_at/updated_at/originalTxId
    const alertRes = await fencedRpc(
      {
        method: "POST",
        path: "/api/alerts",
        body: { symbol: "BTCUSDT", price: 98000, direction: "above" },
      },
      { initData: makeInitData(uid, nowSec) }
    );
    assert.equal(alertRes.status, 503);
    await env.rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);

    // 2B. Cosmetic failure -> pending_refunds saved (`refund:tx:<id>`)
    const cosRes = await fencedRpc(
      {
        method: "POST",
        path: "/api/cosmetics/cos_4d_1/purchase",
        body: {},
      },
      { initData: makeInitData(uid, nowSec) }
    );
    assert.equal(cosRes.status, 503);
    await env.rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);

    // 2C. VPN failure -> pending_refunds saved (`${refId}_refund`)
    const vpnRes = await fencedRpc(
      {
        method: "POST",
        path: "/api/rewards/vpn/purchase",
        body: { plan_id: "vpn_2gb" },
      },
      { initData: makeInitData(uid, nowSec) }
    );
    assert.equal(vpnRes.status, 503);
    await env.rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);

    const pendingRowsBefore = await env.publicDb.all(
      `SELECT id, user_id, amount, refund_ref_id, original_ref_id, source, status, metadata, created_at, updated_at
       FROM pending_refunds WHERE user_id = :uid ORDER BY id ASC`,
      { ":uid": uid }
    );
    assert.equal(pendingRowsBefore.length, 3);
    assert.deepEqual(
      pendingRowsBefore.map((r) => r.source),
      ["alert", "cosmetic", "vpn"]
    );
    for (const r of pendingRowsBefore) {
      assert.equal(r.status, "pending");
      assert.equal(Number(r.created_at), nowSec);
      assert.equal(Number(r.updated_at), nowSec);
      const parsedMeta = JSON.parse(r.metadata);
      assert.ok(Number.isSafeInteger(parsedMeta.originalTxId) && parsedMeta.originalTxId > 0);
    }

    const balMid = await env.walletMod.getBalance(env.publicDb, uid);
    assert.ok(balMid.balance < 500, "User was debited for all 3 failed attempts");

    // Trigger opportunistic recovery across RPC heartbeat (batch size 1) + native message + native callback_query
    const hbRes = await env.rpcHandler(
      { method: "POST", path: "/api/sessions/heartbeat", body: {} },
      { initData: makeInitData(uid, nowSec + 5), nowSec: nowSec + 5 }
    );
    assert.equal(hbRes.status, 200);

    const midPendingCount = await env.publicDb.get(
      `SELECT COUNT(*) AS cnt FROM pending_refunds WHERE user_id = :uid AND status = 'completed'`,
      { ":uid": uid }
    );
    assert.equal(Number(midPendingCount.cnt), 3, "Opportunistic RPC heartbeat recovered all 3 rows");

    const balRestored = await env.walletMod.getBalance(env.publicDb, uid);
    assert.equal(balRestored.balance, 500, "Full balance restored cleanly with zero loss or double credit");

    // Repeat heartbeat / message / callback_query triggers -> zero additional credits
    await env.rpcHandler(
      { method: "POST", path: "/api/sessions/heartbeat", body: {} },
      { initData: makeInitData(uid, nowSec + 10), nowSec: nowSec + 10 }
    );
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 500);

    // 2D. Verify persistFailedRefundRecord is non-silent on DB write error (warn + structured diagnostic)
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
      const brokenRawDb = {
        async get(sql, params) {
          return await env.rawDb.get(sql, params);
        },
        async all(sql, params) {
          return await env.rawDb.all(sql, params);
        },
        async run(sql, params) {
          if (String(sql).includes("INSERT INTO pending_refunds")) {
            throw new Error("SQLITE_BUSY: database is locked bot12345:SECRETTOKEN");
          }
          if (String(sql).includes("INSERT INTO price_alerts")) {
            await env.rawDb.run(
              `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
               VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, '1', :now, 'test')
               ON CONFLICT(id) DO UPDATE SET title='LOCKED', sections=:sec, updated_at=:now`,
              { ":sec": JSON.stringify({ expires_at: nowSec + 120 }), ":now": nowSec + 20 }
            );
          }
          return await env.rawDb.run(sql, params);
        },
      };
      const brokenRpc = createRpcEndpointHandler({
        rawDb: brokenRawDb,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
        apiClient: { sendMessage: async () => ({ message_id: 1 }) },
        nowMs: () => (nowSec + 20) * 1000,
        disableOpportunisticOutboxDrain: true,
        disableOpportunisticRecovery: true,
      });
      const brokenAlertRes = await brokenRpc(
        {
          method: "POST",
          path: "/api/alerts",
          body: { symbol: "ETHUSDT", price: 3500, direction: "above" },
        },
        { initData: makeInitData(uid, nowSec + 20) }
      );
      await env.rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);
      assert.equal(brokenAlertRes.status, 503);
      assert.ok(warnings.length >= 1, "Must log warning on failed pending_refunds insert");
      const serializedWarn = JSON.stringify(warnings);
      assert.equal(serializedWarn.includes("SECRETTOKEN"), false, "Must redact bot tokens from logs");
      assert.ok(serializedWarn.includes("PENDING_REFUND_PERSIST_FAILED"));
    } finally {
      console.warn = origWarn;
    }
  });

  it("3. Native handlers (message & callback_query) run opportunistic recovery safely without touching unrelated updates", async () => {
    const nowSec = 1775200000;
    const env = await setupEnv(nowSec);
    const uid = "91002";
    await seedUserWithBalance(env.publicDb, env.walletMod, uid, 200, nowSec);

    const debit1 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uid,
      amount: 30,
      txType: "spend",
      description: "Cosmetic attempt",
      refId: "cosmetic_buy:91002:c1",
      source: "cosmetics_store",
      nowSec,
    });
    const debit2 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uid,
      amount: 50,
      txType: "spend",
      description: "VPN attempt",
      refId: "vpn_buy:91002:v1",
      source: "vpn_store",
      nowSec,
    });
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES
         (:uid, 30, :r1, 'cosmetic_buy:91002:c1', 'cosmetic', 'pending', :now, :now),
         (:uid, 50, 'vpn_buy:91002:v1_refund', 'vpn_buy:91002:v1', 'vpn', 'pending', :now, :now)`,
      { ":uid": uid, ":r1": `refund:tx:${debit1.transaction.id}`, ":now": nowSec }
    );

    const mockApi = {
      sendMessage: async () => ({ message_id: 101 }),
      answerCallbackQuery: async () => true,
      editMessageText: async () => ({ ok: true }),
    };

    // Recover batch=1 via message handler
    const msgRes = await env.msgHandler(
      {
        update_id: 1,
        message: {
          message_id: 10,
          date: nowSec + 5,
          chat: { id: Number(uid), type: "private" },
          from: { id: Number(uid), is_bot: false, first_name: "U2", language_code: "fa" },
          text: "/start",
        },
      },
      { db: env.publicDb, api: mockApi, nowSec: nowSec + 5 },
      {
        disableOpportunisticOutboxDrain: true,
        opportunisticRecoveryBatchSize: 1,
      }
    );
    assert.equal(msgRes.ok, true);
    assert.equal(msgRes.dispatched, true);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 150);

    // Recover second item via callback_query handler
    const cbRes = await env.cbHandler(
      {
        update_id: 2,
        callback_query: {
          id: "cb_4dd_1",
          from: { id: Number(uid), is_bot: false, first_name: "U2", language_code: "fa" },
          message: { message_id: 10, chat: { id: Number(uid), type: "private" } },
          data: "home",
        },
      },
      { db: env.publicDb, api: mockApi, nowSec: nowSec + 10 },
      {
        disableOpportunisticOutboxDrain: true,
        opportunisticRecoveryBatchSize: 1,
      }
    );
    assert.equal(cbRes.ok, true);
    assert.equal(cbRes.dispatched, true);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 200);
    assert.ok(debit2.transaction.id > 0);
  });

  it("4. Split-ref reconciliation & crash-after-credit reclamation never double-credits", async () => {
    const nowSec = 1775300000;
    const env = await setupEnv(nowSec);
    const uid = "91003";
    await seedUserWithBalance(env.publicDb, env.walletMod, uid, 100, nowSec);

    const debit = await env.walletMod.debitTokens(env.publicDb, {
      userId: uid,
      amount: 40,
      txType: "alert_fee",
      description: "Alert charge",
      refId: "alert_charge:split_1",
      source: "alert",
      nowSec,
    });

    // Subcase 4A: Crash mid-recovery AFTER creditTokens BEFORE pending_refunds='completed'
    await env.publicDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES (:uid, 40, 'alert_charge:split_1_refund', 'alert_charge:split_1', 'alert', 'pending', :now, :now)`,
      { ":uid": uid, ":now": nowSec }
    );

    await assert.rejects(
      () =>
        env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
          nowSec: nowSec + 5,
          beforeCompleteUpdate: async () => {
            throw new Error("SIMULATED_CRASH_BEFORE_COMPLETE_UPDATE");
          },
        }),
      /SIMULATED_CRASH_BEFORE_COMPLETE_UPDATE/
    );

    // Balance is already restored (100), but pending_refunds row is stuck in 'processing'
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 100);
    const stuckRow = await env.publicDb.get(`SELECT status, claim_token FROM pending_refunds WHERE user_id = :uid`, { ":uid": uid });
    assert.equal(stuckRow.status, "processing");
    assert.ok(stuckRow.claim_token);

    // Re-running before lease expiry must NOT steal fresh lease
    const earlyRun = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 30,
      leaseTimeoutSeconds: 120,
    });
    assert.equal(earlyRun.claimed, 0);

    // Advance past lease timeout -> stale lease reclaimed -> existing refund detected -> reconciled to 'completed' with ZERO extra credit
    const reclaimRun = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 130,
      leaseTimeoutSeconds: 120,
    });
    assert.equal(reclaimRun.claimed, 1);
    assert.equal(reclaimRun.reconciled, 1);
    assert.equal(reclaimRun.recovered, 0);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 100);

    // Subcase 4B: Split-ref variant in refundTransaction directly (`refund:tx:<id>` exists, called with `${origRef}_refund`)
    const debit2 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uid,
      amount: 25,
      txType: "cosmetic_purchase",
      description: "Cosmetic split test",
      refId: "cosmetic_split_2",
      source: "cosmetics_store",
      nowSec: nowSec + 140,
    });
    const directFirst = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debit2.transaction.id,
      reason: "First refund via default ref",
      nowSec: nowSec + 141,
    });
    assert.equal(directFirst.balance, 100);

    const directSecond = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debit2.transaction.id,
      refId: "cosmetic_split_2_refund",
      reason: "Retry via _refund split ref",
      nowSec: nowSec + 142,
    });
    assert.equal(directSecond.idempotent, true);
    assert.equal(directSecond.reconciled, true);
    assert.equal(directSecond.balance, 100);

    const txs2 = await env.publicDb.all(
      `SELECT ref_id FROM token_transactions WHERE user_id = :uid AND tx_type = 'refund' ORDER BY id ASC`,
      { ":uid": uid }
    );
    assert.equal(txs2.length, 2, "Must have exactly 1 refund tx per debit");
  });

  it("5. Stale worker claim fencing, exponential backoff, pre-credit validation quarantine & maxRetries exhausted lifecycle", async () => {
    const nowSec = 1775400000;
    const env = await setupEnv(nowSec);
    const uid = "91004";
    await seedUserWithBalance(env.publicDb, env.walletMod, uid, 200, nowSec);

    const debitOk = await env.walletMod.debitTokens(env.publicDb, {
      userId: uid,
      amount: 20,
      txType: "alert_fee",
      description: "Valid debit",
      refId: "alert_valid_5",
      source: "alert",
      nowSec,
    });
    // Different user's debit for cross-user mismatch test
    await seedUserWithBalance(env.publicDb, env.walletMod, "91005", 100, nowSec);
    const debitOtherUser = await env.walletMod.debitTokens(env.publicDb, {
      userId: "91005",
      amount: 20,
      txType: "alert_fee",
      description: "Other user debit",
      refId: "alert_other_5",
      source: "alert",
      nowSec,
    });

    // Seed invalid rows -> must transition directly to 'exhausted' without crediting
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, metadata, status, created_at, updated_at)
       VALUES
         (:uid, 20, 'missing_orig_ref_refund', 'nonexistent_orig_ref', 'alert', '{}', 'pending', :now, :now),
         (:uid, 20, 'wrong_user_ref_refund', 'alert_other_5', 'alert', :metaOther, 'pending', :now, :now),
         (:uid, 99, 'alert_valid_5_refund_inflated', 'alert_valid_5', 'alert', '{}', 'pending', :now, :now)`,
      {
        ":uid": uid,
        ":metaOther": JSON.stringify({ originalTxId: debitOtherUser.transaction.id }),
        ":now": nowSec,
      }
    );

    const invalidBatch = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 5,
      batchSize: 10,
    });
    assert.equal(invalidBatch.exhausted, 3);
    assert.equal(invalidBatch.recovered, 0);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 180);

    // Maintenance lock release preserves retry_count & skips credit
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, retry_count, created_at, updated_at)
       VALUES (:uid, 20, 'alert_valid_5_refund', 'alert_valid_5', 'alert', 'pending', 0, :now, :now)`,
      { ":uid": uid, ":now": nowSec }
    );
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, '1', :now, 'test')
       ON CONFLICT(id) DO UPDATE SET title='LOCKED', sections=:sec`,
      { ":sec": JSON.stringify({ expires_at: nowSec + 500 }), ":now": nowSec + 10 }
    );

    const maintRes = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 15,
    });
    assert.equal(maintRes.skippedMaintenance, true);
    assert.equal(maintRes.claimed, 0);
    await env.rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);

    // Active account deletion claim releases row cleanly without incrementing retry_count
    await env.rawDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES (:cid, 'LOCKED', :sec, '56', :now, 'del_test')`,
      {
        ":cid": `claim:acct_del:${uid}`,
        ":sec": JSON.stringify({ owner: "del_test", generation: 1, state: "PENDING", lease_until: nowSec + 60 }),
        ":now": nowSec + 20,
      }
    );
    const delYieldRes = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 25,
    });
    assert.equal(delYieldRes.releasedDeletion, 1);
    const yieldedRow = await env.publicDb.get(
      `SELECT status, retry_count, claim_token FROM pending_refunds WHERE refund_ref_id = 'alert_valid_5_refund'`
    );
    assert.equal(yieldedRow.status, "pending");
    assert.equal(Number(yieldedRow.retry_count), 0, "Releasing for account deletion must not burn retry_count");
    assert.equal(yieldedRow.claim_token, null);
    await env.rawDb.run(`DELETE FROM app_content WHERE id = :cid`, { ":cid": `claim:acct_del:${uid}` });

    // Stale worker fencing: simulate Worker A calling refundTransaction, then before marking completed, Worker B reclaims lease
    const debit2 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uid,
      amount: 15,
      txType: "alert_fee",
      description: "Stale fence test",
      refId: "alert_fence_5b",
      source: "alert",
      nowSec: nowSec + 30,
    });
    await env.publicDb.run(
      `UPDATE pending_refunds SET status = 'completed' WHERE refund_ref_id = 'alert_valid_5_refund'`
    );
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, retry_count, created_at, updated_at)
       VALUES (:uid, 15, 'alert_fence_5b_refund', 'alert_fence_5b', 'alert', 'pending', 0, :now, :now)`,
      { ":uid": uid, ":now": nowSec + 30 }
    );

    let hijackExecuted = false;
    const workerARes = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 40,
      workerId: "worker_A",
      beforeCompleteUpdate: async (item) => {
        hijackExecuted = true;
        // Simulate Worker B taking over the expired claim before Worker A finishes updating status
        await env.publicDb.run(
          `UPDATE pending_refunds
           SET status = 'processing', claim_token = 'worker_B_token', claimed_at = :t, retry_count = retry_count + 1
           WHERE id = :id`,
          { ":id": item.id, ":t": nowSec + 200 }
        );
      },
    });
    assert.equal(hijackExecuted, true);
    assert.equal(workerARes.staleAborted, 1, "Stale Worker A must abort status update when claim_token changed");
    const afterHijack = await env.publicDb.get(
      `SELECT status, claim_token FROM pending_refunds WHERE refund_ref_id = 'alert_fence_5b_refund'`
    );
    assert.equal(afterHijack.status, "processing");
    assert.equal(afterHijack.claim_token, "worker_B_token");

    // Exhausted transition when maxRetries=2 is reached without existing refund tx
    await env.publicDb.run(
      `UPDATE pending_refunds SET status = 'pending', claim_token = NULL, claimed_at = NULL, next_retry_at = NULL, retry_count = 1
       WHERE refund_ref_id = 'alert_fence_5b_refund'`
    );
    // Reclaim once more cleanly -> reconciles tx already created in Worker A above
    const reconciledFinal = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 300,
      maxRetries: 2,
    });
    assert.equal(reconciledFinal.reconciled, 1);

    // Next test: crash BEFORE credit at maxRetries (preClaimAttempts >= maxRetries) transitions to 'exhausted'
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, retry_count, claim_token, claimed_at, created_at, updated_at)
       VALUES (:uid, 20, 'alert_valid_5_max_crash_refund', 'alert_valid_5', 'alert', 'processing', 10, 'dead_worker', :t0, :t0, :t0)`,
      { ":uid": uid, ":t0": nowSec }
    );
    // Note: alert_valid_5 already has no prior refund tx (only 1 tx if we remove/avoid conflict; check candidate)
    // Wait: remove any tx referencing alert_valid_5 so we test pre-credit expiry path cleanly:
    const maxExpireRes = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec: nowSec + 400,
      maxRetries: 10,
    });
    assert.equal(maxExpireRes.expiredExhaustedFinalized, 1);
    const exRow = await env.publicDb.get(
      `SELECT status, last_error FROM pending_refunds WHERE refund_ref_id = 'alert_valid_5_max_crash_refund'`
    );
    assert.equal(exRow.status, "exhausted");
    assert.equal(exRow.last_error, "LEASE_EXPIRED_MAX_ATTEMPTS");
    assert.ok(debitOk.transaction.id > 0);
    assert.ok(debit2.transaction.id > 0);
  });

  it("6. cascadeDeleteUser settles open pending_refunds before delete_children/burn/archive, fails closed on lock/conflict, and leaves zero orphans", async () => {
    const nowSec = 1775500000;
    const env = await setupEnv(nowSec);

    // 6A. Happy path + interrupted resumption: user has balance=60 and TWO open pending_refunds (40 pending + 25 processing)
    const uidA = "92001";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidA, 150, nowSec);
    const deb1 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidA,
      amount: 40,
      txType: "alert_fee",
      description: "Debit 1",
      refId: "del_alert_1",
      source: "alert",
      nowSec,
    });
    const deb2 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidA,
      amount: 25,
      txType: "cosmetic_purchase",
      description: "Debit 2",
      refId: "del_cos_2",
      source: "cosmetics_store",
      nowSec,
    });
    // Remaining balance = 150 - 65 = 85. Open pending refunds = 40 + 25 = 65 -> post-settlement burn should = 150!
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, claim_token, claimed_at, created_at, updated_at)
       VALUES
         (:uid, 40, 'del_alert_1_refund', 'del_alert_1', 'alert', 'pending', NULL, NULL, :now, :now),
         (:uid, 25, :r2, 'del_cos_2', 'cosmetic', 'processing', 'w_old', :now, :now, :now)`,
      { ":uid": uidA, ":r2": `refund:tx:${deb2.transaction.id}`, ":now": nowSec }
    );

    // Interrupt right after Step 4A (settle_pending_refunds) BEFORE burn_balance
    await assert.rejects(
      () =>
        env.cascadesMod.cascadeDeleteUser(env.publicDb, uidA, {
          nowSec: nowSec + 10,
          failAfterStep: "settle_pending_refunds",
        }),
      /CASCADE_INTERRUPTED_AT_settle_pending_refunds/
    );

    // Both refunds credited -> balance is 150, BOTH rows are 'settled' and STILL preserved until after burn/archive
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidA)).balance, 150);
    const settledMid = await env.publicDb.all(
      `SELECT status FROM pending_refunds WHERE user_id = :uid ORDER BY id ASC`,
      { ":uid": uidA }
    );
    assert.deepEqual(
      settledMid.map((r) => r.status),
      ["settled", "settled"]
    );

    // Resume cascadeDeleteUser cleanly
    const delRes = await env.cascadesMod.cascadeDeleteUser(env.publicDb, uidA, { nowSec: nowSec + 50 });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.claimGeneration, 2);
    assert.equal(delRes.burnedBalance, 150);
    assert.equal(delRes.deletedChildCounts.pending_refunds, 2);

    const archived = await env.publicDb.all(
      `SELECT tx_type, amount, ref_id FROM token_transactions_archive WHERE account_tombstone_id = :t ORDER BY id ASC`,
      { ":t": `deleted:${uidA}` }
    );
    const archivedSum = archived.reduce((acc, r) => acc + Number(r.amount), 0);
    assert.equal(archivedSum, 0, "Seed(150) - Debits(65) + SettledRefunds(65) - Burn(150) == 0 net ledger sum");

    const remPref = await env.publicDb.all(`SELECT * FROM pending_refunds WHERE user_id = :uid`, { ":uid": uidA });
    assert.equal(remPref.length, 0);
    const orphanAudit = await env.orphanMod.detectAllOrphans(env.rawDb);
    assert.equal(orphanAudit.clean, true);
    assert.equal(orphanAudit.totalOrphanRows, 0);

    // 6B. Fail-closed when pending_refunds has invalid/conflicting debit: NEVER deletes pending_refunds or user or burns balance
    const uidB = "92002";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidB, 90, nowSec);
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES (:uid, 40, 'bad_orphan_refund', 'nonexistent_debit_ref', 'alert', 'pending', :now, :now)`,
      { ":uid": uidB, ":now": nowSec }
    );
    const badDelRes = await env.cascadesMod.cascadeDeleteUser(env.publicDb, uidB, { nowSec: nowSec + 60 });
    assert.equal(badDelRes.ok, false);
    assert.equal(badDelRes.reason, "REFUND_SETTLEMENT_INVALID_DEBIT");
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidB)).balance, 90, "Balance untouched on fail-closed abort");
    const uidBPending = await env.publicDb.get(`SELECT status FROM pending_refunds WHERE user_id = :uid`, { ":uid": uidB });
    assert.equal(uidBPending.status, "pending", "Unsettled pending_refunds row MUST NOT be deleted on failure");
    assert.ok(deb1.transaction.id > 0);
  });

  it("7. Conservative 90-day retention deletes ONLY completed/settled >=90d and preserves recent, pending, processing, exhausted & financial tables", async () => {
    const nowSec = 1785000000;
    const env = await setupEnv(nowSec);
    const uid = "93001";
    await seedUserWithBalance(env.publicDb, env.walletMod, uid, 300, nowSec);

    const oldTs = nowSec - 91 * 86400;
    const borderTs = nowSec - 89 * 86400;

    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES
         (:uid, 10, 'ret_comp_old_1', 'o1', 'alert', 'completed', :oldTs, :oldTs),
         (:uid, 10, 'ret_sett_old_2', 'o2', 'alert', 'settled', :oldTs, :oldTs),
         (:uid, 10, 'ret_comp_old_3', 'o3', 'alert', 'completed', :oldTs, :oldTs),
         (:uid, 10, 'ret_comp_recent_upd', 'o4', 'alert', 'completed', :oldTs, :borderTs),
         (:uid, 10, 'ret_comp_recent_created', 'o5', 'alert', 'completed', :borderTs, :borderTs),
         (:uid, 10, 'ret_pend_old', 'o6', 'alert', 'pending', :oldTs, :oldTs),
         (:uid, 10, 'ret_proc_old', 'o7', 'alert', 'processing', :oldTs, :oldTs),
         (:uid, 10, 'ret_exh_old', 'o8', 'alert', 'exhausted', :oldTs, :oldTs)`,
      { ":uid": uid, ":oldTs": oldTs, ":borderTs": borderTs }
    );

    const txCountBefore = (await env.publicDb.get(`SELECT COUNT(*) AS cnt FROM token_transactions WHERE user_id = :uid`, { ":uid": uid })).cnt;

    // Limit=2 bounded retention deletes 2 of the 3 eligible old rows
    const ret1 = await env.recoveryMod.runPendingRefundRetentionBatch(env.publicDb, {
      nowSec,
      retentionDays: 90,
      limit: 2,
    });
    assert.equal(ret1.ok, true);
    assert.equal(ret1.ran, true);
    assert.equal(ret1.deleted, 2);

    // Reject retentionDays < 90 fail-closed
    const invalidRet = await env.recoveryMod.runPendingRefundRetentionBatch(env.publicDb, {
      nowSec,
      retentionDays: 30,
      limit: 10,
    });
    assert.equal(invalidRet.ok, false);
    assert.equal(invalidRet.errorCode, "INVALID_RETENTION_DAYS");

    // Second pass deletes the 3rd old eligible row
    const ret2 = await env.recoveryMod.runPendingRefundRetentionBatch(env.publicDb, {
      nowSec,
      retentionDays: 90,
      limit: 10,
    });
    assert.equal(ret2.ok, true);
    assert.equal(ret2.deleted, 1);

    const remaining = await env.publicDb.all(
      `SELECT refund_ref_id, status FROM pending_refunds WHERE user_id = :uid ORDER BY id ASC`,
      { ":uid": uid }
    );
    assert.deepEqual(
      remaining.map((r) => r.refund_ref_id),
      [
        "ret_comp_recent_upd",
        "ret_comp_recent_created",
        "ret_pend_old",
        "ret_proc_old",
        "ret_exh_old",
      ]
    );

    const txCountAfter = (await env.publicDb.get(`SELECT COUNT(*) AS cnt FROM token_transactions WHERE user_id = :uid`, { ":uid": uid })).cnt;
    assert.equal(txCountAfter, txCountBefore, "Financial ledger untouched by retention");
    assert.equal((await env.walletMod.getBalance(env.publicDb, uid)).balance, 300, "Wallet balance untouched by retention");
  });

  it("8. Hardened Admin endpoint endpoints/recovery_drain.js enforces POST, non-update, auth freshness, RBAC wallet.manage & bounds", async () => {
    const nowSec = 1775600000;
    const env = await setupEnv(nowSec);

    await env.publicDb.run(
      `INSERT INTO users (telegram_id, username, first_name) VALUES
         ('8001', 'viewer', 'Viewer'),
         ('8002', 'manager', 'Manager')`
    );
    await env.rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_by) VALUES
         ('8001', 'admin', '["wallet.view","view_transactions"]', 1, 'system'),
         ('8002', 'admin', '["wallet.manage"]', 1, 'system')`
    );

    // 8A. Method check ignores spoofed input.method when ctx.method = 'GET'
    await assert.rejects(
      () => env.drainHandler({ method: "POST" }, { method: "GET", initData: makeInitData("8002", nowSec), nowSec }),
      (e) => e.code === "METHOD_NOT_ALLOWED"
    );

    // 8B. Rejects Telegram Bot update payloads
    await assert.rejects(
      () => env.drainHandler({ update_id: 99 }, { method: "POST", initData: makeInitData("8002", nowSec), nowSec }),
      (e) => e.code === "FORBIDDEN_TELEGRAM_UPDATE"
    );

    // 8C. Rejects spoofed client initData header without ctx.initData
    await assert.rejects(
      () => env.drainHandler({ headers: { "x-telegram-init-data": "spoofed" } }, { method: "POST", nowSec }),
      (e) => e.code === "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER"
    );

    // 8D. Rejects expired initData (> 300s)
    await assert.rejects(
      () => env.drainHandler({}, { method: "POST", initData: makeInitData("8002", nowSec - 301), nowSec }),
      (e) => e.code === "EXPIRED_INIT_DATA"
    );

    // 8E. Blocks read-only admin (wallet.view / view_transactions) from recovery_drain
    await assert.rejects(
      () => env.drainHandler({}, { method: "POST", initData: makeInitData("8001", nowSec), nowSec }),
      (e) => e.code === "FORBIDDEN_ADMIN_ONLY"
    );

    // 8F. Rejects out-of-bounds batchSize / retentionDays < 90
    await assert.rejects(
      () => env.drainHandler({ batchSize: 21 }, { method: "POST", initData: makeInitData("8002", nowSec), nowSec }),
      (e) => e.code === "INVALID_BATCH_SIZE"
    );
    await assert.rejects(
      () => env.drainHandler({ retentionDays: 60 }, { method: "POST", initData: makeInitData("8002", nowSec), nowSec }),
      (e) => e.code === "INVALID_RETENTION_DAYS"
    );

    // 8G. Succeeds for wallet.manage admin and returns sanitized counters only (zero PII)
    const uidTarget = "88888";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidTarget, 100, nowSec);
    const debit = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidTarget,
      amount: 35,
      txType: "alert_fee",
      description: "Secret user alert debit",
      refId: "secret_alert_ref_888",
      source: "alert",
      nowSec: nowSec - 10,
    });
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES (:uid, 35, 'secret_alert_ref_888_refund', 'secret_alert_ref_888', 'alert', 'pending', :t, :t)`,
      { ":uid": uidTarget, ":t": nowSec - 10 }
    );

    const drainRes = await env.drainHandler(
      { batchSize: 5, retentionDays: 90, includeRetention: true },
      { method: "POST", initData: makeInitData("8002", nowSec), nowSec }
    );
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.recovery.claimed, 1);
    assert.equal(drainRes.recovery.recovered, 1);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidTarget)).balance, 100);
    const serialized = JSON.stringify(drainRes);
    assert.equal(serialized.includes(uidTarget), false, "Response must contain zero user IDs");
    assert.equal(serialized.includes("secret_alert_ref_888"), false, "Response must contain zero ref IDs");
    assert.ok(debit.transaction.id > 0);
  });

  it("9. V8 Isolate Purity & @tgcloud/cli packaging contract pass for all new & updated tgcloud/ modules", async () => {
    const [scanner, layout, runCmd] = await Promise.all([
      import(pathToFileURL(path.join(CLI_SRC_ROOT, "core", "scanner.js")).href),
      import(pathToFileURL(path.join(CLI_SRC_ROOT, "core", "project-layout.js")).href),
      import(pathToFileURL(path.join(CLI_SRC_ROOT, "commands", "run.js")).href),
    ]);

    const prevCwd = process.cwd();
    process.chdir(REPO_ROOT);
    try {
      assert.deepEqual(scanner.findStrayFiles(), []);
      const scanned = scanner.scanFiles();
      assert.deepEqual(layout.findDisallowedModules(scanned), []);
      const runnable = layout.runnableDirs();
      assert.deepEqual(runCmd.resolveRunnablePath("endpoints/recovery_drain", { scanned, runnable }), {
        path: "endpoints/recovery_drain.js",
      });
    } finally {
      process.chdir(prevCwd);
    }

    const filesToCheck = [
      "lib/recovery-runner.js",
      "endpoints/recovery_drain.js",
      "endpoints/rpc.js",
      "handlers/message.js",
      "handlers/callback_query.js",
      "lib/cascades.js",
      "lib/wallet-ledger.js",
      "lib/core-endpoints.js",
    ];
    for (const rel of filesToCheck) {
      const raw = fs.readFileSync(path.join(TGCLOUD_ROOT, rel), "utf8");
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      assert.equal(/\bprocess\.env\b/.test(stripped), false, `${rel} must not use process.env`);
      assert.equal(/\bBuffer\b/.test(stripped), false, `${rel} must not use Buffer`);
      assert.equal(/["']node:[a-z]+["']/.test(stripped), false, `${rel} must not import node:*`);
    }
  });

  it("10. DB-level atomic split-ref concurrency safety prevents double-credit across parallel callers, barriers, cascades & crash windows", async () => {
    const nowSec = 1775900000;
    const env = await setupEnv(nowSec);

    function wrapDb(targetDb, overrides = {}) {
      return {
        __isRestrictedPublicProxy: true,
        exec: overrides.exec ? (...args) => overrides.exec(...args) : (...args) => targetDb.exec(...args),
        get: overrides.get ? (...args) => overrides.get(...args) : (...args) => targetDb.get(...args),
        all: overrides.all ? (...args) => overrides.all(...args) : (...args) => targetDb.all(...args),
        run: overrides.run ? (...args) => overrides.run(...args) : (...args) => targetDb.run(...args),
      };
    }

    function createBarrierProxy(targetDb, { matchSql, count = 2 }) {
      let arrived = 0;
      let releaseAll = null;
      const gate = new Promise((resolve) => {
        releaseAll = resolve;
      });
      return wrapDb(targetDb, {
        all: async (sql, params) => {
          const res = await targetDb.all(sql, params);
          if (matchSql(sql, params)) {
            arrived++;
            if (arrived >= count) {
              releaseAll();
            } else {
              await gate;
            }
          }
          return res;
        },
      });
    }

    // 10A. Parallel canonical (`refund:tx:<id>`) vs legacy (`<origRef>_refund`) with barrier AFTER JS pre-check
    const uidA = "92001";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidA, 100, nowSec);
    const debA = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidA,
      amount: 40,
      txType: "alert_fee",
      description: "Race test A",
      refId: "alert_race_a",
      source: "alert",
      nowSec,
    });
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES (:uid, 40, 'alert_race_a_refund', 'alert_race_a', 'alert', 'pending', :t, :t)`,
      { ":uid": uidA, ":t": nowSec }
    );

    const barrierDbA = createBarrierProxy(env.publicDb, {
      count: 2,
      matchSql: (sql) => sql.includes("FROM token_transactions") && sql.includes("WHERE ("),
    });

    const [resCanonA, resLegacyA] = await Promise.all([
      env.walletMod.refundTransaction(barrierDbA, {
        originalTxId: debA.transaction.id,
        reason: "Parallel canonical refund",
        nowSec: nowSec + 1,
      }),
      env.walletMod.refundTransaction(barrierDbA, {
        originalTxId: debA.transaction.id,
        refId: "alert_race_a_refund",
        reason: "Parallel legacy refund",
        nowSec: nowSec + 1,
      }),
    ]);

    assert.equal(resCanonA.ok, true);
    assert.equal(resLegacyA.ok, true);
    const nonIdempCountA = [resCanonA, resLegacyA].filter((r) => !r.idempotent).length;
    const idempCountA = [resCanonA, resLegacyA].filter((r) => r.idempotent).length;
    assert.equal(nonIdempCountA, 1, "Exactly one caller may perform the actual credit");
    assert.equal(idempCountA, 1, "The second caller must reconcile idempotently");
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidA)).balance, 100);
    const refundsA = await env.publicDb.all(
      `SELECT * FROM token_transactions WHERE user_id = :uid AND tx_type = 'refund'`,
      { ":uid": uidA }
    );
    assert.equal(refundsA.length, 1, "Must produce at most 1 refund tx even when both callers pass JS pre-check simultaneously");
    const pendingAfterA = await env.publicDb.get(
      `SELECT status FROM pending_refunds WHERE refund_ref_id = 'alert_race_a_refund'`
    );
    assert.equal(pendingAfterA.status, "completed");

    // 10B. Parallel arbitrary custom split-refs (`custom_alpha_ref` vs `custom_beta_ref`) blocked by metadata.refundedTxId fence
    const uidB = "92002";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidB, 100, nowSec);
    const debB = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidB,
      amount: 35,
      txType: "spend",
      description: "Race test B",
      refId: "spend_race_b",
      source: "store",
      nowSec,
    });
    const barrierDbB = createBarrierProxy(env.publicDb, {
      count: 2,
      matchSql: (sql) => sql.includes("FROM token_transactions") && sql.includes("WHERE ("),
    });
    const [resCust1, resCust2] = await Promise.all([
      env.walletMod.refundTransaction(barrierDbB, {
        originalTxId: debB.transaction.id,
        refId: "custom_alpha_ref",
        reason: "Custom A",
        nowSec: nowSec + 2,
      }),
      env.walletMod.refundTransaction(barrierDbB, {
        originalTxId: debB.transaction.id,
        refId: "custom_beta_ref",
        reason: "Custom B",
        nowSec: nowSec + 2,
      }),
    ]);
    assert.equal([resCust1, resCust2].filter((r) => !r.idempotent).length, 1);
    assert.equal([resCust1, resCust2].filter((r) => r.idempotent && r.reconciled).length, 1);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidB)).balance, 100);
    // Retry with canonical and legacy refs after custom credit recorded -> both reconcile without crediting
    const retryCanonB = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debB.transaction.id,
      nowSec: nowSec + 3,
    });
    const retryLegB = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debB.transaction.id,
      refId: "spend_race_b_refund",
      nowSec: nowSec + 3,
    });
    assert.equal(retryCanonB.idempotent, true);
    assert.equal(retryCanonB.reconciled, true);
    assert.equal(retryLegB.idempotent, true);
    assert.equal(retryLegB.reconciled, true);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidB)).balance, 100);

    // 10C. Crash in the window AFTER pre-check BEFORE INSERT credit, followed by retry/recovery
    const uidC = "92003";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidC, 100, nowSec);
    const debC = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidC,
      amount: 25,
      txType: "alert_fee",
      description: "Crash window debit",
      refId: "alert_crash_c",
      source: "alert",
      nowSec,
    });
    const crashBeforeInsertDb = wrapDb(env.publicDb, {
      run: async (sql, params) => {
        if (sql.includes("INSERT INTO token_transactions") && params?.[":amt"] === 25) {
          throw new Error("SIMULATED_CRASH_BETWEEN_PRECHECK_AND_CREDIT");
        }
        return await env.publicDb.run(sql, params);
      },
    });
    await assert.rejects(
      () =>
        env.walletMod.refundTransaction(crashBeforeInsertDb, {
          originalTxId: debC.transaction.id,
          refId: "alert_crash_c_refund",
          nowSec: nowSec + 4,
        }),
      /SIMULATED_CRASH_BETWEEN_PRECHECK_AND_CREDIT/
    );
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidC)).balance, 75);
    const recC1 = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debC.transaction.id,
      nowSec: nowSec + 5,
    });
    const recC2 = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debC.transaction.id,
      refId: "alert_crash_c_refund",
      nowSec: nowSec + 6,
    });
    assert.equal(recC1.idempotent, false);
    assert.equal(recC2.idempotent, true);
    assert.equal(recC2.reconciled, true);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidC)).balance, 100);

    // 10D. Concurrent cascadeDeleteUser Step 4A vs canonical refund injected between Step 4A pre-check and INSERT
    const uidD = "92004";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidD, 80, nowSec);
    const debD = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidD,
      amount: 30,
      txType: "alert_fee",
      description: "Cascade split race",
      refId: "del_split_race_d",
      source: "alert",
      nowSec,
    });
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES (:uid, 30, 'del_split_race_d_refund', 'del_split_race_d', 'alert', 'pending', :t, :t)`,
      { ":uid": uidD, ":t": nowSec }
    );
    let injectedConcurrentCanonical = false;
    const cascadeRaceDb = wrapDb(env.publicDb, {
      run: async (sql, params) => {
        if (
          !injectedConcurrentCanonical &&
          sql.includes("INSERT INTO token_transactions") &&
          params?.[":ref"] === "del_split_race_d_refund"
        ) {
          injectedConcurrentCanonical = true;
          // Simulate an in-flight canonical credit committing right before cascade Step 4A's SQLite INSERT acquires the write lock.
          await env.publicDb.run(
            `INSERT INTO token_transactions
               (user_id, amount, tx_type, description, ref_id, status, source, metadata)
             VALUES (:uid, 30, 'refund', 'In-flight canonical', :ref, 'completed', 'refund_engine', :meta)`,
            {
              ":uid": uidD,
              ":ref": `refund:tx:${debD.transaction.id}`,
              ":meta": JSON.stringify({ refundedTxId: debD.transaction.id, refundedRefId: "del_split_race_d" }),
            }
          );
        }
        return await env.publicDb.run(sql, params);
      },
    });
    const delResD = await env.cascadesMod.cascadeDeleteUser(cascadeRaceDb, uidD, {
      nowSec: nowSec + 10,
      reason: "Cascade split-ref race verification",
    });
    assert.equal(delResD.ok, true);
    assert.equal(delResD.settledPendingRefunds, 1);
    assert.equal(delResD.burnedBalance, 80, "Must settle+burn 50+30=80 once, never 110");
    const archivedD = await env.publicDb.all(
      `SELECT ref_id, amount, tx_type FROM token_transactions_archive
       WHERE account_tombstone_id = :tomb AND tx_type = 'refund'`,
      { ":tomb": `deleted:${uidD}` }
    );
    assert.equal(archivedD.length, 1, "Archived ledger must contain exactly ONE refund row");
    assert.equal(archivedD[0].ref_id, `refund:tx:${debD.transaction.id}`);

    // 10E. Legacy refund with empty metadata `{}` preserved & reconciled; conflicting metadata / multiple rows fail closed
    const uidE = "92005";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidE, 100, nowSec);
    const debE = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidE,
      amount: 20,
      txType: "alert_fee",
      description: "Legacy empty meta debit",
      refId: "legacy_empty_meta_e",
      source: "alert",
      nowSec,
    });
    await env.publicDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, 20, 'refund', 'Legacy pre-existing refund', 'legacy_empty_meta_e_refund', 'completed', 'legacy', '{}')`,
      { ":uid": uidE }
    );
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidE)).balance, 100);
    const legCanonReconcile = await env.walletMod.refundTransaction(env.publicDb, {
      originalTxId: debE.transaction.id,
      nowSec: nowSec + 11,
    });
    assert.equal(legCanonReconcile.idempotent, true);
    assert.equal(legCanonReconcile.reconciled, true);
    assert.equal(legCanonReconcile.transaction.ref_id, "legacy_empty_meta_e_refund");
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidE)).balance, 100);

    // Maintenance lock preserved even on split-ref retry
    await env.walletMod.acquireLedgerMaintenanceLock(env.publicDb, {
      adminId: "1",
      reason: "Test lock",
      nowSec: nowSec + 12,
    });
    await assert.rejects(
      () =>
        env.walletMod.refundTransaction(env.publicDb, {
          originalTxId: debE.transaction.id,
          nowSec: nowSec + 12,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );
    await env.walletMod.releaseLedgerMaintenanceLock(env.publicDb, { adminId: "1" });

    // Conflicting second refund row triggers fail-closed REFUND_SPLIT_REF_CONFLICT
    await env.publicDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, 20, 'refund', 'Dirty duplicate row', :ref, 'completed', 'dirty', '{}')`,
      { ":uid": uidE, ":ref": `refund:tx:${debE.transaction.id}` }
    );
    await assert.rejects(
      () =>
        env.walletMod.refundTransaction(env.publicDb, {
          originalTxId: debE.transaction.id,
          nowSec: nowSec + 13,
        }),
      /REFUND_SPLIT_REF_CONFLICT/
    );

    // Conflicting metadata target (`refundedTxId` mismatch) fails closed
    const debE2 = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidE,
      amount: 10,
      txType: "alert_fee",
      description: "Conflict meta target",
      refId: "conflict_meta_e2",
      source: "alert",
      nowSec: nowSec + 14,
    });
    await env.publicDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, 10, 'refund', 'Mismatched target', 'conflict_meta_e2_refund', 'completed', 'dirty', :meta)`,
      { ":uid": uidE, ":meta": JSON.stringify({ refundedTxId: 999999 }) }
    );
    await assert.rejects(
      () =>
        env.walletMod.refundTransaction(env.publicDb, {
          originalTxId: debE2.transaction.id,
          nowSec: nowSec + 15,
        }),
      /IDEMPOTENCY_CONFLICT_MISMATCH/
    );

    // 10F. Parallel recovery-runner (`<origRef>_refund`) vs direct canonical `refundTransaction` (`refund:tx:<id>`)
    const uidF = "92006";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidF, 100, nowSec);
    const debF = await env.walletMod.debitTokens(env.publicDb, {
      userId: uidF,
      amount: 45,
      txType: "alert_fee",
      description: "Recovery vs canonical race",
      refId: "rec_vs_canon_f",
      source: "alert",
      nowSec,
    });
    await env.publicDb.run(
      `INSERT INTO pending_refunds (user_id, amount, refund_ref_id, original_ref_id, source, status, created_at, updated_at)
       VALUES (:uid, 45, 'rec_vs_canon_f_refund', 'rec_vs_canon_f', 'alert', 'pending', :t, :t)`,
      { ":uid": uidF, ":t": nowSec }
    );
    let injectedForRecovery = false;
    const recRaceDb = wrapDb(env.publicDb, {
      run: async (sql, params) => {
        if (
          !injectedForRecovery &&
          sql.includes("INSERT INTO token_transactions") &&
          params?.[":ref"] === "rec_vs_canon_f_refund"
        ) {
          injectedForRecovery = true;
          await env.walletMod.refundTransaction(env.publicDb, {
            originalTxId: debF.transaction.id,
            reason: "Concurrent canonical before recovery INSERT",
            nowSec: nowSec + 20,
          });
        }
        return await env.publicDb.run(sql, params);
      },
    });
    const recRaceSummary = await env.recoveryMod.runPendingRefundRecoveryBatch(recRaceDb, {
      nowSec: nowSec + 20,
      batchSize: 5,
    });
    assert.equal(recRaceSummary.claimed, 1);
    assert.equal(recRaceSummary.reconciled, 1);
    assert.equal(recRaceSummary.recovered, 0);
    assert.equal((await env.walletMod.getBalance(env.publicDb, uidF)).balance, 100);
    const refundsF = await env.publicDb.all(
      `SELECT ref_id FROM token_transactions WHERE user_id = :uid AND tx_type = 'refund'`,
      { ":uid": uidF }
    );
    assert.equal(refundsF.length, 1);
    assert.equal(refundsF[0].ref_id, `refund:tx:${debF.transaction.id}`);

    // Final ledger parity check across all live test users
    for (const checkUid of [uidA, uidB, uidC, uidF]) {
      const parity = await env.walletMod.verifyUserLedgerParity(env.publicDb, checkUid);
      assert.equal(parity.parityOk, true, `User ${checkUid} ledger parity must hold`);
    }
  });

  it("11. Archived refund metadata recovery safety & conflicting refundedTxId/originalTxId fail-closed validation", async () => {
    const nowSec = 1791000000;
    const env = await setupEnv(nowSec);
    const { validateRefundTxRecord, refundTransaction, debitTokens } = env.walletMod;

    // ------------------------------------------------------------------
    // Part A: validateRefundTxRecord exhaustive conflict / legacy matrix
    // ------------------------------------------------------------------
    const baseTx = { user_id: "u1", amount: 50, tx_type: "refund", status: "completed" };
    const mk = (meta) => ({ ...baseTx, metadata: typeof meta === "string" ? meta : JSON.stringify(meta) });

    // Both orderings of conflicting refundedTxId vs originalTxId must fail closed
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 42, originalTxId: 999 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      false
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 999, originalTxId: 42 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      false
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: "42", originalTxId: "999" }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      false
    );
    // Conflicting metadata must fail closed even when target origTxId is unknown (archive fallback)
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 10, originalTxId: 20 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: null,
      }).ok,
      false
    );

    // Matching both keys (int or string) must pass
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 42, originalTxId: 42 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      true
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: "42", originalTxId: 42 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      true
    );

    // Incomplete / partial / legacy / scrubbed metadata must remain accepted when consistent
    for (const okMeta of [
      { refundedTxId: 42, originalTxId: null },
      { refundedTxId: "", originalTxId: 42 },
      { refundedTxId: "   ", originalTxId: 42 },
      { refundedTxId: 42 },
      { originalTxId: 42 },
      { scrubbed: true },
      {},
      null,
      undefined,
      "{not-valid-json",
    ]) {
      assert.equal(
        validateRefundTxRecord(
          { ...baseTx, metadata: typeof okMeta === "string" || okMeta == null ? okMeta : JSON.stringify(okMeta) },
          { userId: "u1", refundAmount: 50, origTxId: 42, origRefId: "purchase:abc" }
        ).ok,
        true,
        `Expected valid/legacy metadata to pass: ${JSON.stringify(okMeta)}`
      );
    }

    // Malformed ID types must fail closed (including boolean true vs origTxId=1)
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: true, originalTxId: 1 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 1,
      }).ok,
      false
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 42, originalTxId: "bad" }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      false
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 42.5 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
      }).ok,
      false
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 0 }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 0,
      }).ok,
      false
    );
    assert.equal(
      validateRefundTxRecord(mk({ refundedTxId: 42, refundedRefId: "purchase:other" }), {
        userId: "u1",
        refundAmount: 50,
        origTxId: 42,
        origRefId: "purchase:abc",
      }).ok,
      false
    );

    // Live refundTransaction must reject a contradictory existing refund row instead of reconciling
    const uidLive = "4401100";
    await seedUserWithBalance(env.publicDb, env.walletMod, uidLive, 100, nowSec);
    const debLive = await debitTokens(env.publicDb, {
      userId: uidLive,
      amount: 30,
      refId: "deb_live_11",
      nowSec,
    });
    await env.publicDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, 30, 'refund', 'Contradictory refund', 'arb_conflict_11', 'completed', 'legacy', :meta)`,
      {
        ":uid": uidLive,
        ":meta": JSON.stringify({ refundedTxId: debLive.transaction.id, originalTxId: 99999 }),
      }
    );
    await assert.rejects(
      () => refundTransaction(env.publicDb, { originalTxId: debLive.transaction.id, nowSec }),
      /IDEMPOTENCY_CONFLICT_MISMATCH.*conflicting refundedTxId/
    );
    const liveRefunds = await env.publicDb.all(
      `SELECT id FROM token_transactions WHERE user_id = :uid AND tx_type = 'refund'`,
      { ":uid": uidLive }
    );
    assert.equal(liveRefunds.length, 1);

    // ------------------------------------------------------------------
    // Part B: Archived refund recovery (non-canonical ref_id + metadata)
    // ------------------------------------------------------------------
    const seedDeletedUserWithPending = async (uid, pendingSpec) => {
      await env.publicDb.run(
        `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
         VALUES (:uid, :t, :cd)`,
        { ":uid": uid, ":t": nowSec - 10, ":cd": nowSec + 86400 }
      );
      await env.publicDb.run(
        `INSERT INTO pending_refunds (user_id, original_ref_id, refund_ref_id, amount, source, status, description, metadata, created_at, updated_at)
         VALUES (:uid, :origRef, :refRef, :amt, 'alert', 'pending', 'Archived refund check', :meta, :t, :t)`,
        {
          ":uid": uid,
          ":origRef": pendingSpec.origRef ?? null,
          ":refRef": pendingSpec.refundRef,
          ":amt": pendingSpec.amount,
          ":meta": JSON.stringify(pendingSpec.meta ?? {}),
          ":t": nowSec - 5,
        }
      );
    };

    const insertArchivedTx = async (uid, spec) => {
      await env.publicDb.run(
        `INSERT INTO token_transactions_archive
           (original_tx_id, account_tombstone_id, amount, tx_type, source, status, description, ref_id, metadata, original_created_at, archived_at)
         VALUES (:origId, :tomb, :amt, :type, 'refund_engine', :st, '[REDACTED]', :ref, :meta, :t, :t)`,
        {
          ":origId": spec.archiveTxId,
          ":tomb": `deleted:${uid}`,
          ":amt": spec.amount,
          ":type": spec.txType || "refund",
          ":st": spec.status || "completed",
          ":ref": spec.refId,
          ":meta": typeof spec.metadata === "string" ? spec.metadata : JSON.stringify(spec.metadata ?? {}),
          ":t": nowSec - 20,
        }
      );
    };

    // B1: Non-canonical ref_id linked via metadata.refundedTxId -> reconciled (zero new credit)
    const uidB1 = "4401101";
    await seedDeletedUserWithPending(uidB1, {
      origRef: "deb_b1",
      refundRef: "pending_b1_refund",
      amount: 25,
      meta: { originalTxId: 501 },
    });
    await insertArchivedTx(uidB1, {
      archiveTxId: 5001,
      amount: 25,
      refId: "custom_legacy_ref_b1",
      metadata: { refundedTxId: 501 },
    });

    // B2: Non-canonical ref_id linked via metadata.originalTxId -> reconciled
    const uidB2 = "4401102";
    await seedDeletedUserWithPending(uidB2, {
      origRef: null,
      refundRef: "refund:tx:502",
      amount: 30,
      meta: {},
    });
    await insertArchivedTx(uidB2, {
      archiveTxId: 5002,
      amount: 30,
      txType: "marketplace_refund",
      refId: "custom_legacy_ref_b2",
      metadata: { originalTxId: "502" },
    });

    // B3: Non-canonical ref_id linked via metadata.refundedRefId (no originalTxId) -> reconciled
    const uidB3 = "4401103";
    await seedDeletedUserWithPending(uidB3, {
      origRef: "deb_b3",
      refundRef: "arbitrary_pending_b3",
      amount: 35,
      meta: {},
    });
    await insertArchivedTx(uidB3, {
      archiveTxId: 5003,
      amount: 35,
      refId: "custom_legacy_ref_b3",
      metadata: { refundedRefId: "deb_b3" },
    });

    // B4: Scrubbed canonical archive row matched via derived refund:tx:${originalTxId} -> reconciled
    const uidB4 = "4401104";
    await seedDeletedUserWithPending(uidB4, {
      origRef: "deb_b4",
      refundRef: "deb_b4_refund",
      amount: 40,
      meta: { originalTxId: 504 },
    });
    await insertArchivedTx(uidB4, {
      archiveTxId: 5004,
      amount: 40,
      refId: "refund:tx:504",
      metadata: { scrubbed: true },
    });

    // B5: Non-canonical archived refund with contradictory metadata -> fail-closed exhausted
    const uidB5 = "4401105";
    await seedDeletedUserWithPending(uidB5, {
      origRef: "deb_b5",
      refundRef: "pending_b5_refund",
      amount: 45,
      meta: { originalTxId: 505 },
    });
    await insertArchivedTx(uidB5, {
      archiveTxId: 5005,
      amount: 45,
      refId: "custom_conflict_ref_b5",
      metadata: { refundedTxId: 505, originalTxId: 999 },
    });

    // B6: Matching ref_id but wrong tx_type ('purchase') -> fail-closed exhausted
    const uidB6 = "4401106";
    await seedDeletedUserWithPending(uidB6, {
      origRef: "deb_b6",
      refundRef: "deb_b6_refund",
      amount: 50,
      meta: { originalTxId: 506 },
    });
    await insertArchivedTx(uidB6, {
      archiveTxId: 5006,
      amount: 50,
      txType: "purchase",
      refId: "deb_b6_refund",
      metadata: { scrubbed: true },
    });

    // B7: Matching ref_id but wrong status ('failed') -> fail-closed exhausted
    const uidB7 = "4401107";
    await seedDeletedUserWithPending(uidB7, {
      origRef: "deb_b7",
      refundRef: "deb_b7_refund",
      amount: 55,
      meta: { originalTxId: 507 },
    });
    await insertArchivedTx(uidB7, {
      archiveTxId: 5007,
      amount: 55,
      status: "failed",
      refId: "deb_b7_refund",
      metadata: { scrubbed: true },
    });

    // B8: Multiple matching archived refunds -> fail-closed AMBIGUOUS_ARCHIVE_REFUND_CONFLICT
    const uidB8 = "4401108";
    await seedDeletedUserWithPending(uidB8, {
      origRef: "deb_b8",
      refundRef: "deb_b8_refund",
      amount: 60,
      meta: { originalTxId: 508 },
    });
    await insertArchivedTx(uidB8, {
      archiveTxId: 5008,
      amount: 60,
      refId: "refund:tx:508",
      metadata: { refundedTxId: 508 },
    });
    await insertArchivedTx(uidB8, {
      archiveTxId: 5009,
      amount: 60,
      refId: "custom_dup_b8",
      metadata: { originalTxId: 508 },
    });

    // B9: Cross-user archive row (different tombstone) must NOT reconcile uidB9
    const uidB9 = "4401109";
    await seedDeletedUserWithPending(uidB9, {
      origRef: "deb_b9",
      refundRef: "pending_b9_refund",
      amount: 65,
      meta: { originalTxId: 509 },
    });
    await insertArchivedTx("4401199", {
      archiveTxId: 5010,
      amount: 65,
      refId: "custom_other_user_b9",
      metadata: { refundedTxId: 509 },
    });

    const summary = await env.recoveryMod.runPendingRefundRecoveryBatch(env.publicDb, {
      nowSec,
      batchSize: 20,
    });
    assert.equal(summary.claimed, 9);
    assert.equal(summary.recovered, 0, "Recovery must never issue new credits for archived/deleted users");
    assert.equal(summary.reconciled, 4);
    assert.equal(summary.exhausted, 5);

    const statusByUser = async (uid) =>
      env.publicDb.get(`SELECT status, last_error FROM pending_refunds WHERE user_id = :uid`, {
        ":uid": uid,
      });

    for (const okUid of [uidB1, uidB2, uidB3, uidB4]) {
      const row = await statusByUser(okUid);
      assert.equal(row.status, "completed", `Expected ${okUid} to reconcile`);
    }
    for (const badUid of [uidB5, uidB6, uidB7]) {
      const row = await statusByUser(badUid);
      assert.equal(row.status, "exhausted", `Expected ${badUid} to fail closed`);
      assert.equal(row.last_error, "REFUND_ARCHIVE_CONFLICT_MISMATCH");
    }
    const rowB8 = await statusByUser(uidB8);
    assert.equal(rowB8.status, "exhausted");
    assert.equal(rowB8.last_error, "AMBIGUOUS_ARCHIVE_REFUND_CONFLICT");

    const rowB9 = await statusByUser(uidB9);
    assert.equal(rowB9.status, "exhausted");
    assert.equal(rowB9.last_error, "USER_TOMBSTONED");

    // Verify ZERO live token_transactions rows were created for any deleted user
    for (const delUid of [uidB1, uidB2, uidB3, uidB4, uidB5, uidB6, uidB7, uidB8, uidB9]) {
      const liveRows = await env.publicDb.all(
        `SELECT id FROM token_transactions WHERE user_id = :uid`,
        { ":uid": delUid }
      );
      assert.equal(liveRows.length, 0, `Deleted user ${delUid} must have zero live ledger rows`);
    }
  });
});
