"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");
const mod = require("node:module");

mod.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "sdk/db" || specifier === "sdk/api" || specifier === "sdk") {
      return { url: `virtual:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:sdk/db") {
      return { format: "module", shortCircuit: true, source: `export const db = {}; export default db;` };
    }
    if (url === "virtual:sdk/api") {
      return { format: "module", shortCircuit: true, source: `export const api = {}; export default api;` };
    }
    if (url === "virtual:sdk") {
      return { format: "module", shortCircuit: true, source: `export default {};` };
    }
    return nextLoad(url, context);
  },
});

const { migrateUp } = require("../tgcloud/lib/migration-runner");
const { createCoreEndpointHandlers, getTehranDateString } = require("../tgcloud/lib/core-endpoints");
const { creditTokens, getBalance, refundTransaction } = require("../tgcloud/lib/wallet-ledger");
const { dispatchNotificationBatch } = require("../tgcloud/lib/notification-dispatcher");
const {
  setSecret,
  INTERNAL_VAULT_ACCESS,
  DEFAULT_S2S_SECRET_KEY_NAME,
  buildS2sCanonicalString,
  computeHmacSha256Hex,
} = require("../tgcloud/lib/secrets-vault");
const { createTelegramServerlessApp } = require("../tgcloud/lib/router");

const BOT_TOKEN = "999999999:AAH_BATCH_4DA_ALERT_INTEGRITY_TOKEN";
const S2S_SECRET = "s2s_secret_batch_4da_test_key_0123456789";

function createTestInitData(user, botToken = BOT_TOKEN, authDateSec = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDateSec));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(user));

  const pairs = [];
  for (const [k, v] of params.entries()) {
    pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

function createSqliteAdapter(hooks = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = OFF;");

  function normalizeParams(sql, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) return {};
    const used = {};
    for (const [k, v] of Object.entries(params)) {
      const bare = k.replace(/^[:@$]/, "");
      if (new RegExp(`[:@$]${bare}\\b`).test(sql)) {
        if (v === undefined) used[`:${bare}`] = null;
        else if (typeof v === "boolean") used[`:${bare}`] = v ? 1 : 0;
        else used[`:${bare}`] = v;
      }
    }
    return used;
  }

  return {
    sqlite,
    async exec(sql) {
      sqlite.exec(sql);
      return { ok: true };
    },
    async run(sql, params = {}) {
      const trimmed = String(sql).trim();
      const bound = normalizeParams(trimmed, params);
      if (typeof hooks.beforeRun === "function") {
        await hooks.beforeRun(trimmed, bound, sqlite);
      }
      const stmt = sqlite.prepare(trimmed);
      let out;
      if (/\bRETURNING\b/i.test(trimmed)) {
        const rows = (Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all()) ?? [];
        out = {
          rows,
          rowsAffected: rows.length,
          changes: rows.length,
          lastInsertRowid: 0,
        };
      } else {
        const res = Object.keys(bound).length > 0 ? stmt.run(bound) : stmt.run();
        out = {
          rowsAffected: Number(res.changes ?? 0),
          changes: Number(res.changes ?? 0),
          lastInsertRowid: Number(res.lastInsertRowid ?? 0),
        };
      }
      if (typeof hooks.afterRun === "function") {
        await hooks.afterRun(trimmed, bound, out, sqlite);
      }
      return out;
    },
    async get(sql, params = {}) {
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row === undefined ? null : row;
    },
    async all(sql, params = {}) {
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return Array.isArray(rows) ? rows : [];
    },
  };
}

async function setupAlertEnv({ hooks = {}, nowMs = Date.UTC(2026, 8, 10, 12, 0, 0) } = {}) {
  let currentNowMs = nowMs;
  const db = createSqliteAdapter(hooks);
  await migrateUp(db);

  await setSecret(db, { keyName: "BOT_TOKEN", secretVal: BOT_TOKEN }, { callerToken: INTERNAL_VAULT_ACCESS });
  await setSecret(
    db,
    { keyName: DEFAULT_S2S_SECRET_KEY_NAME, secretVal: S2S_SECRET },
    { callerToken: INTERNAL_VAULT_ACCESS }
  );

  const app = createTelegramServerlessApp({
    rawDb: db,
    cloudflareBaseUrl: null,
    nowMs: () => currentNowMs,
  });
  const { publicDb, handlers } = app;

  async function seedUser(userObj, { balance = 0, premium = false } = {}) {
    const uid = String(userObj.id);
    const nowSec = Math.floor(currentNowMs / 1000);
    await db.run(
      `INSERT OR IGNORE INTO users (telegram_id, username, first_name, created_at, updated_at)
       VALUES (:uid, :un, :fn, :now, :now)`,
      { ":uid": uid, ":un": userObj.username || `u_${uid}`, ":fn": userObj.first_name || "User", ":now": nowSec }
    );
    if (premium) {
      await db.run(
        `INSERT OR REPLACE INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, created_at, updated_at)
         VALUES (:mid, :uid, 'VIP', 'APPROVED', :exp, :now, :now)`,
        { ":mid": `mem_${uid}`, ":uid": uid, ":exp": nowSec + 86400 * 30, ":now": nowSec }
      );
    }
    if (balance > 0) {
      await creditTokens(db, {
        userId: uid,
        amount: balance,
        txType: "reward",
        refId: `seed_${uid}_${nowSec}`,
        nowSec,
      });
    }
  }

  async function callUserApi(method, path, userObj, body = null) {
    const nowSec = Math.floor(currentNowMs / 1000);
    const initData = createTestInitData(userObj, BOT_TOKEN, nowSec);
    const res = await app.handleRequest({
      method,
      url: path,
      headers: { "x-telegram-init-data": initData },
      body: body !== null ? JSON.stringify(body) : undefined,
      nowMs: currentNowMs,
    });
    return { status: res.status, body: await res.json() };
  }

  async function callS2sAlertTrigger(payload) {
    const nowSec = Math.floor(currentNowMs / 1000);
    const rawBody = JSON.stringify(payload);
    const nonce = `s2s_${nowSec}_${crypto.randomBytes(6).toString("hex")}`;
    const canonical = buildS2sCanonicalString({
      timestamp: nowSec,
      nonce,
      method: "POST",
      path: "/api/internal/s2s/alerts/trigger",
      action: "trigger_alert",
      bodyRaw: rawBody,
    });
    const sig = await computeHmacSha256Hex(S2S_SECRET, canonical);
    const res = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: {
        "x-s2s-timestamp": String(nowSec),
        "x-s2s-nonce": nonce,
        "x-s2s-action": "trigger_alert",
        "x-s2s-signature": sig,
      },
      body: rawBody,
      nowMs: currentNowMs,
    });
    return { status: res.status, body: await res.json() };
  }

  return {
    db,
    publicDb,
    handlers,
    router: app,
    seedUser,
    callUserApi,
    callS2sAlertTrigger,
    getNowMs: () => currentNowMs,
    getNowSec: () => Math.floor(currentNowMs / 1000),
    setNowMs: (v) => {
      currentNowMs = v;
    },
  };
}

describe("Batch 4D-A — Alert Integrity & Economy", () => {
  it("1. Payment Bypass & Client ID Injection: ignores ctx.body.ref_id and ctx.body.id", async () => {
    const env = await setupAlertEnv();
    const user = { id: 810001, first_name: "BypassTester", username: "bypasstester" };
    await env.seedUser(user, { balance: 10 });

    await env.db.run(
      `INSERT OR REPLACE INTO alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day)
       VALUES ('price_alert', 1, 0, 5, 0), ('price_target', 1, 0, 5, 0)`
    );

    const r1 = await env.callUserApi("POST", "/api/alerts", user, {
      id: "evil_client_id_1",
      ref_id: "evil_client_ref_1",
      symbol: "BTC",
      price: 90000,
      direction: "above",
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.charged_tokens, 5);
    assert.notEqual(r1.body.alert.id, "evil_client_id_1", "Server must ignore client-supplied id");

    const firstTx = await env.db.get(
      `SELECT ref_id, amount, tx_type FROM token_transactions WHERE user_id = '810001' AND tx_type = 'alert_fee'`
    );
    assert.ok(firstTx);
    assert.notEqual(firstTx.ref_id, "evil_client_ref_1", "Server must ignore client-supplied ref_id");

    // Attempt payment bypass by replaying the real debit ref_id from the ledger
    const r2 = await env.callUserApi("POST", "/api/alerts", user, {
      id: "evil_client_id_2",
      ref_id: firstTx.ref_id,
      symbol: "ETH",
      price: 3500,
      direction: "above",
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.charged_tokens, 5);
    assert.notEqual(r2.body.alert.id, "evil_client_id_2");

    const balAfterTwo = await getBalance(env.db, "810001");
    assert.equal(balAfterTwo.balance, 0, "Second paid alert must debit another 5 AB instead of reusing ref_id");

    // Attempt third alert with insufficient balance (even with replayed ref_id) -> must return 402
    const r3 = await env.callUserApi("POST", "/api/alerts", user, {
      ref_id: firstTx.ref_id,
      symbol: "SOL",
      price: 200,
      direction: "above",
    });
    assert.equal(r3.status, 402);
    assert.equal(r3.body.code, "INSUFFICIENT_BALANCE");

    // Verify 64-bit random suffix and same-millisecond uniqueness for identical alert spec
    await creditTokens(env.db, {
      userId: "810001",
      amount: 10,
      txType: "reward",
      refId: "seed_same_ms_entropy",
      nowSec: env.getNowSec(),
    });
    const fixedNowMs = env.getNowMs();
    env.setNowMs(fixedNowMs);
    const sameMsA = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "BTC",
      price: 90000,
      direction: "above",
    });
    assert.equal(sameMsA.status, 200);
    // Reactivation refunds the concurrent hit above, so test two fresh paid creations at identical fixedNowMs
    await env.callUserApi("DELETE", `/api/alerts/${r1.body.alert.id}`, user);
    env.setNowMs(fixedNowMs);
    const sameMs1 = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "DOGE",
      price: 0.42,
      direction: "above",
    });
    assert.equal(sameMs1.status, 200);
    assert.equal(sameMs1.body.charged_tokens, 5);
    await env.callUserApi("DELETE", `/api/alerts/${sameMs1.body.alert.id}`, user);

    env.setNowMs(fixedNowMs);
    const sameMs2 = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "DOGE",
      price: 0.42,
      direction: "above",
    });
    assert.equal(sameMs2.status, 200);
    assert.equal(sameMs2.body.charged_tokens, 5);

    const dogeTxs = await env.db.all(
      `SELECT ref_id FROM token_transactions WHERE user_id = '810001' AND tx_type = 'alert_fee' AND description LIKE '%DOGE%' ORDER BY id ASC`
    );
    assert.equal(dogeTxs.length, 2, "Identical spec at same millisecond must generate distinct debit ref_ids");
    assert.notEqual(dogeTxs[0].ref_id, dogeTxs[1].ref_id);
    for (const row of dogeTxs) {
      assert.match(row.ref_id, /^alert_810001_[0-9a-f]{16}_\d+_[0-9a-f]{16}$/);
    }
    const balEnd = await getBalance(env.db, "810001");
    assert.equal(balEnd.balance, 0);
  });

  it("2. Atomic Free Slot Concurrency (M5-A): prevents TOCTOU double-free-slot race", async () => {
    // Case A: User has 1 free slot left and 20 AB balance -> 5 concurrent requests = 1 free + 4 paid
    const env = await setupAlertEnv();
    const userA = { id: 810002, first_name: "RaceA", username: "racea" };
    await env.seedUser(userA, { balance: 20 });

    await env.db.run(
      `INSERT OR REPLACE INTO alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day)
       VALUES ('price_alert', 1, 2, 5, 10), ('price_target', 1, 2, 5, 10)`
    );
    const seedRes = await env.callUserApi("POST", "/api/alerts", userA, {
      symbol: "DOGE",
      price: 0.5,
      direction: "above",
    });
    assert.equal(seedRes.status, 200);
    assert.equal(seedRes.body.charged_tokens, 0);

    const symbols = ["BTC", "ETH", "SOL", "TON", "ADA"];
    const results = await Promise.all(
      symbols.map((sym, idx) =>
        env.callUserApi("POST", "/api/alerts", userA, {
          symbol: sym,
          price: 100 + idx,
          direction: "above",
        })
      )
    );

    for (const r of results) assert.equal(r.status, 200);
    const freeWins = results.filter((r) => r.body.charged_tokens === 0);
    const paidWins = results.filter((r) => r.body.charged_tokens === 5);
    assert.equal(freeWins.length, 1, "Only 1 concurrent request may claim the final free slot");
    assert.equal(paidWins.length, 4, "Remaining 4 concurrent requests must pay 5 AB each");

    const balA = await getBalance(env.db, "810002");
    assert.equal(balA.balance, 0);

    const quotaRowA = await env.db.get(
      `SELECT used_count FROM alert_quota WHERE user_id = '810002' AND quota_date = :dt`,
      { ":dt": getTehranDateString(env.getNowMs()) }
    );
    assert.equal(Number(quotaRowA.used_count), 6);

    // Case B: User has 1 free slot left and 0 AB balance -> 5 concurrent requests = 1 ok(200) + 4 x 402
    const userB = { id: 810003, first_name: "RaceB", username: "raceb" };
    await env.seedUser(userB, { balance: 0 });
    const zeroBalResults = await Promise.all(
      symbols.map((sym, idx) =>
        env.callUserApi("POST", "/api/alerts", userB, {
          symbol: sym,
          price: 200 + idx,
          direction: "above",
        })
      )
    );
    const okZero = zeroBalResults.filter((r) => r.status === 200);
    const failZero = zeroBalResults.filter((r) => r.status === 402);
    assert.equal(okZero.length, 2, "Only 2 free slots allowed when balance is 0");
    assert.equal(failZero.length, 3, "Excess concurrent requests must fail with 402");
  });

  it("3. Alert Reactivation: idempotent upsert resets active alert, preserves quota, and refunds paid concurrent reactivation", async () => {
    const env = await setupAlertEnv();
    const user = { id: 810004, first_name: "ReactUser", username: "reactuser" };
    await env.seedUser(user, { balance: 15 });

    await env.db.run(
      `INSERT OR REPLACE INTO alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day)
       VALUES ('price_alert', 1, 1, 5, 10), ('price_target', 1, 1, 5, 10)`
    );

    // First free alert (uses 1/1 free quota)
    const create1 = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "BTC",
      price: 95000,
      direction: "above",
    });
    assert.equal(create1.status, 200);
    assert.equal(create1.body.reactivated, false);
    assert.equal(create1.body.charged_tokens, 0);

    // Re-create identical alert while quota is now 1/1 -> hits paid path temporarily, reactivates, AND refunds!
    const reactPaid = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "BTC",
      price: 95000,
      direction: "above",
    });
    assert.equal(reactPaid.status, 200);
    assert.equal(reactPaid.body.reactivated, true);
    assert.equal(reactPaid.body.alert.reactivated, true);
    assert.equal(reactPaid.body.alert.id, create1.body.alert.id, "Must reactivate existing alert row");
    assert.equal(reactPaid.body.charged_tokens, 0);

    const balAfterPaidReact = await getBalance(env.db, "810004");
    assert.equal(balAfterPaidReact.balance, 15, "Paid reactivation must immediately refund debited tokens");

    const txs = await env.db.all(
      `SELECT tx_type, amount, ref_id, source FROM token_transactions WHERE user_id = '810004' ORDER BY id ASC`
    );
    const feeTx = txs.find((t) => t.tx_type === "alert_fee");
    const refundTx = txs.find((t) => t.tx_type === "refund");
    assert.ok(feeTx && refundTx);
    assert.equal(refundTx.ref_id, `${feeTx.ref_id}_refund`);
    assert.equal(refundTx.source, "alert");
    assert.equal(Number(refundTx.amount), 5);

    const quotaRow = await env.db.get(
      `SELECT used_count FROM alert_quota WHERE user_id = '810004' AND quota_date = :dt`,
      { ":dt": getTehranDateString(env.getNowMs()) }
    );
    assert.equal(Number(quotaRow.used_count), 1, "Reactivation must not increment quota");

    // Free path reactivation: raise free_per_day to 5 -> reactivate -> free slot is released (net 0 quota change)
    await env.db.run(
      `UPDATE alert_config SET free_per_day = 5 WHERE alert_type IN ('price_alert', 'price_target')`
    );
    const reactFree = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "BTC",
      price: 95000,
      direction: "above",
    });
    assert.equal(reactFree.status, 200);
    assert.equal(reactFree.body.reactivated, true);
    assert.equal(reactFree.body.charged_tokens, 0);

    const quotaRowAfterFree = await env.db.get(
      `SELECT used_count FROM alert_quota WHERE user_id = '810004' AND quota_date = :dt`,
      { ":dt": getTehranDateString(env.getNowMs()) }
    );
    assert.equal(Number(quotaRowAfterFree.used_count), 1, "Free-path reactivation must release claimed free slot");

    const allAlerts = await env.db.all(`SELECT * FROM price_alerts WHERE user_id = '810004'`);
    assert.equal(allAlerts.length, 1, "Must never create duplicate active alerts");
  });

  it("4. Refund Integrity & pending_refunds: failed alert creation or locked refund persists exact pending_refunds record", async () => {
    // Subcase A: Upsert blocked by maintenance lock between debitTokens and price_alerts -> refund throws -> saved in pending_refunds
    let lockAfterDebit = false;
    const env = await setupAlertEnv({
      hooks: {
        afterRun(sql, bound, _out, sqlite) {
          if (lockAfterDebit && sql.includes("INSERT INTO token_transactions") && bound?.[":type"] === "alert_fee") {
            sqlite
              .prepare(
                `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
                 VALUES ('ledger_maintenance_lock', 'LOCKED', ?, ?)`
              )
              .run(JSON.stringify({ expires_at: Math.floor(Date.now() / 1000) + 3600 }), 1);
          }
        },
      },
    });

    const user = { id: 810005, first_name: "RefundFail", username: "refundfail" };
    await env.seedUser(user, { balance: 20 });
    await env.db.run(
      `INSERT OR REPLACE INTO alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day)
       VALUES ('price_alert', 1, 0, 7, 0), ('price_target', 1, 0, 7, 0)`
    );

    lockAfterDebit = true;
    const fencedRes = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "XRP",
      price: 2.5,
      direction: "above",
    });
    assert.equal(fencedRes.status, 503);
    assert.equal(fencedRes.body.code, "PRICE_ALERT_CREATE_FENCED");

    const activeAlerts = await env.db.all(`SELECT * FROM price_alerts WHERE user_id = '810005'`);
    assert.equal(activeAlerts.length, 0, "Failed/fenced creation must leave zero alerts");

    const debitTx = await env.db.get(
      `SELECT amount, ref_id FROM token_transactions WHERE user_id = '810005' AND tx_type = 'alert_fee'`
    );
    assert.ok(debitTx);
    assert.equal(Number(debitTx.amount), -7);

    const pendingRows = await env.db.all(`SELECT * FROM pending_refunds WHERE user_id = '810005'`);
    assert.equal(pendingRows.length, 1, "Failed refund must be persisted in pending_refunds");
    assert.equal(Number(pendingRows[0].amount), 7);
    assert.equal(pendingRows[0].source, "alert");
    assert.equal(pendingRows[0].status, "pending");
    assert.equal(pendingRows[0].original_ref_id, debitTx.ref_id);
    assert.equal(pendingRows[0].refund_ref_id, `${debitTx.ref_id}_refund`);

    // Subcase B: Unlock maintenance & fail only price_alerts write -> immediate auto-refund succeeds without pending_refunds
    lockAfterDebit = false;
    await env.db.run(`UPDATE app_content SET title = 'UNLOCKED' WHERE id = 'ledger_maintenance_lock'`);

    const balBeforeSubcaseB = await getBalance(env.db, "810005");
    assert.equal(balBeforeSubcaseB.balance, 13, "User should have 13 AB before Subcase B (20 - 7 pending)");

    // Simulate runtime DB write failure specifically on price_alerts insert
    const origRun = env.db.run.bind(env.db);
    let failPriceAlertOnce = true;
    env.db.run = async (sql, params) => {
      if (failPriceAlertOnce && String(sql).includes("INSERT INTO price_alerts")) {
        failPriceAlertOnce = false;
        throw new Error("SIMULATED_PRICE_ALERTS_WRITE_FAILURE");
      }
      return origRun(sql, params);
    };

    const errRes = await env.callUserApi("POST", "/api/alerts", user, {
      symbol: "AVAX",
      price: 55,
      direction: "above",
    });
    assert.equal(errRes.status, 500);

    const balAfterImmediateRefund = await getBalance(env.db, "810005");
    assert.equal(balAfterImmediateRefund.balance, 13, "Immediate refund must restore exact balance (13 AB)");

    const debitTxB = await env.db.get(
      `SELECT id, ref_id FROM token_transactions WHERE user_id = '810005' AND tx_type = 'alert_fee' AND description LIKE '%AVAX%'`
    );
    assert.ok(debitTxB);

    const refundTxs = await env.db.all(
      `SELECT id, amount, ref_id, source FROM token_transactions WHERE user_id = '810005' AND tx_type = 'refund'`
    );
    assert.equal(refundTxs.length, 1, "Immediate refund must succeed when ledger is unlocked");
    assert.equal(Number(refundTxs[0].amount), 7);
    assert.equal(refundTxs[0].source, "alert");
    assert.equal(refundTxs[0].ref_id, `${debitTxB.ref_id}_refund`);

    // Must NOT persist any pending_refunds row for the successfully settled immediate refund
    const pendingForAvax = await env.db.all(
      `SELECT * FROM pending_refunds WHERE original_ref_id = :oref OR refund_ref_id = :rref`,
      { ":oref": debitTxB.ref_id, ":rref": `${debitTxB.ref_id}_refund` }
    );
    assert.equal(pendingForAvax.length, 0, "Zero pending_refunds rows allowed when immediate refund succeeded");
    const totalPendingAfterB = await env.db.all(`SELECT * FROM pending_refunds WHERE user_id = '810005'`);
    assert.equal(totalPendingAfterB.length, 1, "Only Subcase A locked pending_refunds row may exist");

    // Retry / duplicate refund attempt on same debit transaction must be strictly idempotent (no double refund)
    const dupRefund = await refundTransaction(
      env.db,
      {
        originalTxId: debitTxB.id,
        userId: "810005",
        reason: "Duplicate retry check",
        refId: `${debitTxB.ref_id}_refund`,
        source: "alert",
        nowSec: env.getNowSec() + 10,
      },
      { nowSec: env.getNowSec() + 10 }
    );
    assert.equal(dupRefund.idempotent, true, "Duplicate refund retry must be idempotent");
    const balAfterDupRefund = await getBalance(env.db, "810005");
    assert.equal(balAfterDupRefund.balance, 13, "Duplicate refund retry must NOT double-credit balance");
    const refundTxsAfterRetry = await env.db.all(
      `SELECT * FROM token_transactions WHERE user_id = '810005' AND tx_type = 'refund'`
    );
    assert.equal(refundTxsAfterRetry.length, 1, "Duplicate refund retry must NOT append a second refund transaction");
  });

  it("5. Legacy price_target Compatibility: atomic free-slot claim respects existing price_target quota row", async () => {
    const env = await setupAlertEnv();
    const user = { id: 810006, first_name: "LegacyUser", username: "legacyuser" };
    await env.seedUser(user, { balance: 10 });
    await env.db.run(
      `UPDATE alert_config SET free_per_day = 3, cost_per_extra = 5, is_enabled = 1 WHERE alert_type IN ('price_alert', 'price_target')`
    );

    const todayStr = getTehranDateString(env.getNowMs());
    await env.db.run(
      `INSERT INTO alert_quota (user_id, alert_type, used_count, quota_date)
       VALUES ('810006', 'price_target', 2, :dt)`,
      { ":dt": todayStr }
    );

    const [a1, a2] = await Promise.all([
      env.callUserApi("POST", "/api/alerts", user, { symbol: "BTC", price: 99000, direction: "above" }),
      env.callUserApi("POST", "/api/alerts", user, { symbol: "ETH", price: 3900, direction: "above" }),
    ]);
    assert.equal(a1.status, 200);
    assert.equal(a2.status, 200);

    const charges = [a1.body.charged_tokens, a2.body.charged_tokens].sort((x, y) => x - y);
    assert.deepEqual(charges, [0, 5], "One request claims remaining 3rd free slot, other pays 5 AB");

    const rows = await env.db.all(
      `SELECT alert_type, used_count FROM alert_quota WHERE user_id = '810006' AND quota_date = :dt`,
      { ":dt": todayStr }
    );
    assert.equal(rows.length, 1, "Must keep single consolidated legacy quota row");
    assert.equal(rows[0].alert_type, "price_target");
    assert.equal(Number(rows[0].used_count), 4);
  });

  it("6. Active Alert Listing (GET /api/alerts) & Strict 422 Input Validation", async () => {
    const env = await setupAlertEnv();
    const user = { id: 810007, first_name: "ListValUser", username: "listvaluser" };
    await env.seedUser(user, { balance: 0 });

    const invalidPayloads = [
      "not-an-object",
      [],
      { symbol: "", price: 100 },
      { symbol: "A", price: 100 },
      { symbol: "BTC-USD", price: 100 },
      { symbol: "$BTC", price: 100 },
      { symbol: "A".repeat(21), price: 100 },
      { symbol: "BTC", price: 0 },
      { symbol: "BTC", price: -5 },
      { symbol: "BTC", price: 1e12 + 1 },
      { symbol: "BTC", price: null },
      { symbol: "BTC", price: "" },
      { symbol: "BTC", price: true },
      { symbol: "BTC", price: [100] },
      { symbol: "BTC", price: 100, direction: "sideways" },
      { symbol: "BTC", price: 100, direction: 123 },
    ];

    for (const payload of invalidPayloads) {
      const res = await env.callUserApi("POST", "/api/alerts", user, payload);
      assert.equal(res.status, 422, `Expected 422 for payload: ${JSON.stringify(payload)}`);
      assert.equal(res.body.code, "VALIDATION_ERROR");
    }

    const active1 = await env.callUserApi("POST", "/api/alerts", user, { symbol: "BTC", price: 95000, direction: "above" });
    const active2 = await env.callUserApi("POST", "/api/alerts", user, { symbol: "ETH", price: 3200, direction: "below" });
    assert.equal(active1.status, 200);
    assert.equal(active2.status, 200);

    // Seed triggered and cancelled alerts directly
    await env.db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, triggered_at)
       VALUES
         ('alt_trig_hidden', '810007', 'SOL', 150, 'above', 'triggered', :now),
         ('alt_canc_hidden', '810007', 'TON', 5, 'below', 'cancelled', NULL)`,
      { ":now": env.getNowSec() }
    );

    const listBeforeDel = await env.callUserApi("GET", "/api/alerts", user);
    assert.equal(listBeforeDel.status, 200);
    assert.equal(listBeforeDel.body.alerts.length, 2, "Triggered/cancelled alerts must be excluded");
    for (const item of listBeforeDel.body.alerts) {
      assert.equal(item.status, "active");
      assert.ok(typeof item.created_at === "string" && item.created_at.includes("T"));
    }

    const delRes = await env.callUserApi("DELETE", `/api/alerts/${active2.body.alert.id}`, user);
    assert.equal(delRes.status, 200);

    const listAfterDel = await env.callUserApi("GET", "/api/alerts", user);
    assert.equal(listAfterDel.status, 200);
    assert.deepEqual(listAfterDel.body.alerts.map((a) => a.id), [active1.body.alert.id]);
  });

  it("7. Notification Channel Modes (none, mini_app, telegram, both, default) & MK-02 Payload/Dispatcher Parity", async () => {
    const env = await setupAlertEnv();
    const modes = [
      {
        uid: "820001",
        pref: "none",
        sym: "BTCUSDT",
        target: 62000,
        observed: 62200,
        fmtTarget: "62,000.00",
        fmtObserved: "62,200.00",
        unit: "USDT",
        expNotif: 0,
        expQueue: 0,
      },
      {
        uid: "820002",
        pref: "mini_app",
        sym: "BTCUSDT",
        target: 62000,
        observed: 62200,
        fmtTarget: "62,000.00",
        fmtObserved: "62,200.00",
        unit: "USDT",
        expNotif: 1,
        expQueue: 0,
      },
      {
        uid: "820003",
        pref: "telegram",
        sym: "XAUUSD",
        target: 2650,
        observed: 2655.5,
        fmtTarget: "2,650.00",
        fmtObserved: "2,655.50",
        unit: "USD",
        expNotif: 0,
        expQueue: 1,
      },
      {
        uid: "820004",
        pref: "both",
        sym: "ETHUSDT",
        target: 3500,
        observed: 3512.25,
        fmtTarget: "3,500.00",
        fmtObserved: "3,512.25",
        unit: "USDT",
        expNotif: 1,
        expQueue: 1,
      },
      {
        uid: "820005",
        pref: null,
        sym: "PEPE",
        target: 0.000012,
        observed: 0.000013,
        fmtTarget: "0.000012",
        fmtObserved: "0.000013",
        unit: "USDT",
        expNotif: 1,
        expQueue: 1,
      },
    ];

    for (const m of modes) {
      const userObj = { id: Number(m.uid), first_name: `Ch_${m.uid}` };
      await env.seedUser(userObj);
      if (m.pref !== null) {
        await env.db.run(
          `INSERT INTO notification_settings (user_id, ch_price_alert, updated_at)
           VALUES (:uid, :pref, :now)`,
          { ":uid": m.uid, ":pref": m.pref, ":now": env.getNowSec() }
        );
      }
      const alertId = `alt_ch_${m.uid}`;
      await env.db.run(
        `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
         VALUES (:aid, :uid, :sym, :price, 'above', 'active', :now)`,
        { ":aid": alertId, ":uid": m.uid, ":sym": m.sym, ":price": m.target, ":now": env.getNowSec() }
      );

      const t1 = await env.callS2sAlertTrigger({ alert_id: alertId, trigger_price: m.observed });
      assert.equal(t1.status, 200);
      assert.equal(t1.body.idempotent, false);
      assert.equal(t1.body.channel_preference, m.pref || "both");
      assert.equal(t1.body.skipped_channels, m.pref === "none");

      const notifs = await env.db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { ":uid": m.uid });
      const queue = await env.db.all(`SELECT * FROM notification_queue WHERE user_id = :uid`, { ":uid": m.uid });
      assert.equal(notifs.length, m.expNotif, `Mode ${m.pref} notifications count mismatch`);
      assert.equal(queue.length, m.expQueue, `Mode ${m.pref} notification_queue count mismatch`);

      if (m.expNotif === 1) {
        const n = notifs[0];
        assert.equal(n.category, "price_alert");
        assert.equal(n.status, "delivered");
        assert.equal(n.channel, m.pref || "both");
        assert.ok(n.message.includes("سطح هدف") && n.message.includes("مشاهده‌شده"), "MK-02 target and observed labels required");
        assert.ok(n.message.includes(m.fmtTarget) && n.message.includes(m.fmtObserved));
        assert.ok(n.message.includes(m.unit), `Expected unit ${m.unit} in message`);
        const meta = JSON.parse(n.metadata);
        assert.equal(meta.alert_id, alertId);
        assert.equal(meta.symbol, m.sym);
        assert.equal(Number(meta.target_price), m.target);
        assert.equal(Number(meta.observed_price), m.observed);
      }

      if (m.expQueue === 1) {
        const q = queue[0];
        assert.equal(q.channel, "telegram");
        const qPayload = JSON.parse(q.payload);
        assert.equal(qPayload.type, "price_alert_triggered");
        assert.equal(Number(qPayload.target_price), m.target);
        assert.equal(Number(qPayload.trigger_price), m.observed);
        assert.equal(Number(qPayload.observed_price), m.observed);
        assert.ok(qPayload.title.includes(m.sym));
        assert.ok(qPayload.message.includes(m.fmtTarget) && qPayload.message.includes(m.fmtObserved));
        assert.ok(qPayload.message.includes(m.unit));
        assert.equal(qPayload.telegramExtra?.disable_web_page_preview, true);
        assert.deepEqual(qPayload.telegramExtra?.reply_markup, {
          inline_keyboard: [
            [{ text: "Open Amir BTC Assistant 🚀", web_app: { url: "https://app8755978320.tgcloud.ai/" } }],
          ],
        });
      }

      // Duplicate retry must be idempotent without creating extra rows
      const t2 = await env.callS2sAlertTrigger({ alert_id: alertId, trigger_price: m.observed + 1 });
      assert.equal(t2.status, 200);
      assert.equal(t2.body.idempotent, true, `Mode ${m.pref} second trigger must be idempotent`);

      const notifs2 = await env.db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { ":uid": m.uid });
      const queue2 = await env.db.all(`SELECT * FROM notification_queue WHERE user_id = :uid`, { ":uid": m.uid });
      assert.equal(notifs2.length, m.expNotif);
      assert.equal(queue2.length, m.expQueue);
    }

    // Dispatch queued Telegram messages through the real Batch 3A outbox dispatcher
    const sentCalls = [];
    const mockApiClient = {
      async sendMessage(params) {
        sentCalls.push({ method: "sendMessage", params });
        return { ok: true, result: { message_id: sentCalls.length } };
      },
    };
    const dispatchRes = await dispatchNotificationBatch(env.db, {
      apiClient: mockApiClient,
      nowSec: env.getNowSec(),
      workerId: "worker_4da_test",
      batchSize: 10,
    });
    assert.equal(dispatchRes.claimed, 3, "Only telegram and both channel modes should be queued & dispatched");
    assert.equal(dispatchRes.sent, 3);
    assert.equal(dispatchRes.failedPermanent, 0);

    const byChat = Object.fromEntries(sentCalls.map((c) => [c.params.chat_id, c.params]));
    assert.equal(byChat["820001"], undefined, "none mode must never send Telegram message");
    assert.equal(byChat["820002"], undefined, "mini_app mode must never send Telegram message");

    for (const m of modes.filter((x) => x.expQueue === 1)) {
      const sent = byChat[m.uid];
      assert.ok(sent, `Expected dispatched Telegram message for ${m.uid}`);
      assert.ok(sent.text.includes(`🔔 هشدار قیمت ${m.sym}`), "MK-02 title required in Telegram text");
      assert.ok(sent.text.includes("سطح هدف") && sent.text.includes("مشاهده‌شده"), "MK-02 wording required in Telegram text");
      assert.ok(sent.text.includes(m.fmtTarget) && sent.text.includes(m.fmtObserved), "Formatted target/observed required");
      assert.ok(sent.text.includes(m.unit), `Asset unit ${m.unit} required in Telegram text`);
      assert.equal(sent.disable_web_page_preview, true);
      assert.deepEqual(sent.reply_markup, {
        inline_keyboard: [
          [{ text: "Open Amir BTC Assistant 🚀", web_app: { url: "https://app8755978320.tgcloud.ai/" } }],
        ],
      });
    }
  });

  it("8. Crash Recovery & R33 Fence Preservation on S2S Alert Trigger and DELETE /api/alerts/:id", async () => {
    const env = await setupAlertEnv();
    const user = { id: 830001, first_name: "CrashUser", username: "crashuser" };
    await env.seedUser(user);

    await env.db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
       VALUES ('alt_crash_rec', '830001', 'BTCUSDT', 90000, 'above', 'active', :now),
              ('alt_fence_none', '830001', 'ETHUSDT', 3000, 'above', 'active', :now)`,
      { ":now": env.getNowSec() }
    );

    // Crash #1: Interrupt between 14C-1 (status='triggered') and 14C-2
    await assert.rejects(
      () =>
        env.handlers.handleS2sAlertTrigger({
          db: env.publicDb,
          body: { alert_id: "alt_crash_rec", trigger_price: 90100, __test_interrupt_s2s: "before_14c2" },
          nowSec: env.getNowSec(),
        }),
      /S2S_INTERRUPTED_BEFORE_14C2/
    );

    // Crash #2: Retry gets further to 14C-2 and crashes before 14C-3
    await assert.rejects(
      () =>
        env.handlers.handleS2sAlertTrigger({
          db: env.publicDb,
          body: { alert_id: "alt_crash_rec", trigger_price: 90100, __test_interrupt_s2s: "before_14c3" },
          nowSec: env.getNowSec() + 5,
        }),
      /S2S_INTERRUPTED_BEFORE_14C3/
    );

    assert.equal((await env.db.all(`SELECT * FROM notifications WHERE user_id = '830001'`)).length, 1);
    assert.equal((await env.db.all(`SELECT * FROM notification_queue WHERE user_id = '830001'`)).length, 0);

    // Final Retry completes 14C-3 cleanly with zero duplicate in notifications
    const recovered = await env.callS2sAlertTrigger({ alert_id: "alt_crash_rec", trigger_price: 90150 });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.idempotent, false, "Newly completed queue item means recovery was performed");
    assert.equal((await env.db.all(`SELECT * FROM notifications WHERE user_id = '830001'`)).length, 1);
    assert.equal((await env.db.all(`SELECT * FROM notification_queue WHERE user_id = '830001'`)).length, 1);

    // Verify R33 deletion claim fence on BOTH ch_price_alert='none' trigger AND DELETE /api/alerts/:id
    await env.db.run(
      `INSERT OR REPLACE INTO notification_settings (user_id, ch_price_alert, updated_at)
       VALUES ('830001', 'none', :now)`,
      { ":now": env.getNowSec() }
    );
    await env.db.run(
      `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
       VALUES ('claim:acct_del:830001', 'LOCKED', :sec, :now)`,
      {
        ":sec": JSON.stringify({ state: "PENDING", lease_until: env.getNowSec() + 600, generation: 1 }),
        ":now": env.getNowSec(),
      }
    );

    const fencedTrig = await env.callS2sAlertTrigger({ alert_id: "alt_fence_none", trigger_price: 3050 });
    assert.equal(fencedTrig.status, 503);
    assert.equal(fencedTrig.body.code, "ALERT_TRIGGER_FENCED");

    const fencedDeleteDelClaim = await env.callUserApi("DELETE", "/api/alerts/alt_fence_none", user);
    assert.equal(fencedDeleteDelClaim.status, 404);
    assert.equal(fencedDeleteDelClaim.body.code, "ALERT_NOT_FOUND");
    const rowAfterDelClaim = await env.db.get(`SELECT id, status FROM price_alerts WHERE id = 'alt_fence_none'`);
    assert.ok(rowAfterDelClaim, "Fenced DELETE under account deletion claim must NOT delete alert");
    assert.equal(rowAfterDelClaim.status, "active");

    // Also verify ledger_maintenance_lock blocks DELETE /api/alerts/:id
    await env.db.run(`DELETE FROM app_content WHERE id = 'claim:acct_del:830001'`);
    await env.db.run(
      `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, :now)`,
      {
        ":sec": JSON.stringify({ expires_at: env.getNowSec() + 600 }),
        ":now": env.getNowSec(),
      }
    );
    const fencedDeleteMaint = await env.callUserApi("DELETE", "/api/alerts/alt_fence_none", user);
    assert.equal(fencedDeleteMaint.status, 404);
    assert.equal(fencedDeleteMaint.body.code, "ALERT_NOT_FOUND");
    const rowAfterMaint = await env.db.get(`SELECT id, status FROM price_alerts WHERE id = 'alt_fence_none'`);
    assert.ok(rowAfterMaint, "Fenced DELETE under maintenance lock must NOT delete alert");

    // Clear fence -> DELETE /api/alerts/:id succeeds cleanly
    await env.db.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);
    const cleanDelete = await env.callUserApi("DELETE", "/api/alerts/alt_fence_none", user);
    assert.equal(cleanDelete.status, 200);
    assert.equal(cleanDelete.body.deleted, true);
    assert.equal(await env.db.get(`SELECT id FROM price_alerts WHERE id = 'alt_fence_none'`), null);
  });

  it("9. S2S Trigger Price Validation: rejects invalid/non-positive prices before any DB mutation", async () => {
    const env = await setupAlertEnv();
    const user = { id: 830002, first_name: "TriggerValUser", username: "triggerval" };
    await env.seedUser(user);

    await env.db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
       VALUES ('alt_trig_val', '830002', 'BTCUSDT', 90000, 'above', 'active', :now)`,
      { ":now": env.getNowSec() }
    );

    const invalidBodies = [
      { alert_id: "alt_trig_val" },
      { alert_id: "alt_trig_val", trigger_price: null },
      { alert_id: "alt_trig_val", trigger_price: "" },
      { alert_id: "alt_trig_val", trigger_price: "not-a-number" },
      { alert_id: "alt_trig_val", trigger_price: "NaN" },
      { alert_id: "alt_trig_val", trigger_price: "Infinity" },
      { alert_id: "alt_trig_val", trigger_price: true },
      { alert_id: "alt_trig_val", trigger_price: [90100] },
      { alert_id: "alt_trig_val", trigger_price: 0 },
      { alert_id: "alt_trig_val", trigger_price: -50 },
      { alert_id: "alt_trig_val", observed_price: 0 },
      { alert_id: "alt_trig_val", current_price: -1 },
    ];

    for (const payload of invalidBodies) {
      const res = await env.callS2sAlertTrigger(payload);
      assert.equal(res.status, 422, `Expected 422 for payload: ${JSON.stringify(payload)}`);
      assert.equal(res.body.code, "VALIDATION_ERROR");

      const alertRow = await env.db.get(`SELECT status, triggered_at, last_trigger_price FROM price_alerts WHERE id = 'alt_trig_val'`);
      assert.equal(alertRow.status, "active", "Rejected trigger must not mutate alert status");
      assert.equal(alertRow.triggered_at, null);
      assert.equal(alertRow.last_trigger_price, null);
    }

    assert.equal((await env.db.all(`SELECT * FROM notifications WHERE user_id = '830002'`)).length, 0);
    assert.equal((await env.db.all(`SELECT * FROM notification_queue WHERE user_id = '830002'`)).length, 0);

    // Valid observed_price fallback triggers cleanly
    const validRes = await env.callS2sAlertTrigger({ alert_id: "alt_trig_val", observed_price: 90125.5 });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.idempotent, false);

    const updatedAlert = await env.db.get(`SELECT status, last_trigger_price FROM price_alerts WHERE id = 'alt_trig_val'`);
    assert.equal(updatedAlert.status, "triggered");
    assert.equal(Number(updatedAlert.last_trigger_price), 90125.5);
    assert.equal((await env.db.all(`SELECT * FROM notifications WHERE user_id = '830002'`)).length, 1);
    assert.equal((await env.db.all(`SELECT * FROM notification_queue WHERE user_id = '830002'`)).length, 1);
  });
});
