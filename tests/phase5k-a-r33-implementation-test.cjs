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
      return {
        format: "module",
        shortCircuit: true,
        source: `export const db = {}; export default db;`,
      };
    }
    if (url === "virtual:sdk/api") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const api = {}; export default api;`,
      };
    }
    if (url === "virtual:sdk") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export default {};`,
      };
    }
    return nextLoad(url, context);
  },
});

const { migrateUp } = require("../tgcloud/lib/migration-runner");
const { createCoreEndpointHandlers } = require("../tgcloud/lib/core-endpoints");
const { createPrivilegedGateway } = require("../tgcloud/lib/security-boundary");
const { createCloudflareBridge } = require("../tgcloud/lib/cloudflare-bridge");
const {
  creditTokens,
  debitTokens,
  refundTransaction,
  claimDailyCheckin,
  claimMissionReward,
  acquireLedgerMaintenanceLock,
} = require("../tgcloud/lib/wallet-ledger");
const { cascadeDeleteUser } = require("../tgcloud/lib/cascades");
const {
  handleNativeMessageUpdate,
  handleNativeCallbackQueryUpdate,
} = require("../tgcloud/lib/bot-dispatcher");

const BOT_TOKEN = "999999999:AAH_TEST_TOKEN_R33_FENCING_SUITE";
const S2S_SECRET = "s2s_secret_r33_test_key_0123456789";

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

function parseUserFromInitData(initDataStr) {
  if (!initDataStr) return null;
  const params = new URLSearchParams(initDataStr);
  const raw = params.get("user");
  return raw ? JSON.parse(raw) : null;
}

function createSqliteAdapter(hooks = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = OFF;");
  const queries = [];

  function normalizeParams(sql, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return {};
    }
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

  const db = {
    sqlite,
    queries,
    async exec(sql) {
      sqlite.exec(sql);
      return { ok: true };
    },
    async run(sql, params = {}) {
      queries.push({ op: "run", sql, params });
      if (typeof hooks.beforeRun === "function") {
        await hooks.beforeRun(sql, params, sqlite);
      }
      const trimmed = String(sql).trim();
      const bound = normalizeParams(trimmed, params);
      if (Object.keys(bound).length === 0 && (!params || Object.keys(params).length === 0)) {
        const stmt = sqlite.prepare(trimmed);
        const res = stmt.run();
        const out = {
          rowsAffected: Number(res.changes ?? 0),
          changes: Number(res.changes ?? 0),
          lastInsertRowid: Number(res.lastInsertRowid ?? 0),
        };
        if (typeof hooks.afterRun === "function") {
          await hooks.afterRun(sql, params, out, sqlite);
        }
        return out;
      }
      const stmt = sqlite.prepare(trimmed);
      const res = stmt.run(bound);
      const out = {
        rowsAffected: Number(res.changes ?? 0),
        changes: Number(res.changes ?? 0),
        lastInsertRowid: Number(res.lastInsertRowid ?? 0),
      };
      if (typeof hooks.afterRun === "function") {
        await hooks.afterRun(sql, params, out, sqlite);
      }
      return out;
    },
    async get(sql, params = {}) {
      queries.push({ op: "get", sql, params });
      if (typeof hooks.beforeGet === "function") {
        await hooks.beforeGet(sql, params, sqlite);
      }
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row === undefined ? null : row;
    },
    async all(sql, params = {}) {
      queries.push({ op: "all", sql, params });
      if (typeof hooks.beforeAll === "function") {
        await hooks.beforeAll(sql, params, sqlite);
      }
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return Array.isArray(rows) ? rows : [];
    },
  };

  return db;
}

async function setupSeededTestEnv(hooks = {}) {
  const db = createSqliteAdapter(hooks);
  await migrateUp(db);
  const nowSec = Math.floor(Date.now() / 1000);
  const privilegedGateway = createPrivilegedGateway(db);
  const publicDb = privilegedGateway.getPublicDb();

  const defaultFetchImpl = async (url) => {
    if (String(url).includes("getChatMember")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { status: "member" } };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true };
      },
    };
  };

  const defaultApiClient = {
    async getChatMember() {
      return { ok: true, status: "member", result: { status: "member" } };
    },
    async sendMessage() {
      return { ok: true, result: { message_id: 1 } };
    },
  };

  const cloudflareBridge = createCloudflareBridge({
    privilegedGateway,
    publicDb,
    cloudflareBaseUrl: null,
    fetchImpl: defaultFetchImpl,
  });

  const rawHandlers = createCoreEndpointHandlers({
    privilegedGateway,
    cloudflareBridge,
    apiClient: defaultApiClient,
    requiredChannel: "@test_r33_channel",
    botUsername: "test_r33_bot",
  });

  const handlers = {};
  for (const [name, fn] of Object.entries(rawHandlers)) {
    if (typeof fn === "function") {
      handlers[name] = async (opts = {}, ...extraArgs) => {
        const initDataHeader =
          opts.headers?.["x-telegram-init-data"] || opts.headers?.["X-Telegram-Init-Data"] || "";
        const user = opts.user || parseUserFromInitData(initDataHeader) || { id: "0" };
        const callNowSec = opts.nowSec ?? nowSec;
        const ctx = {
          db: publicDb,
          rawDb: db,
          user,
          isAdmin: Boolean(opts.isAdmin),
          startParam: opts.startParam || opts.body?.start_param || opts.body?.startParam || "",
          body: opts.body || {},
          headers: new Headers(opts.headers || {}),
          query: new URLSearchParams(opts.query || {}),
          nowMs: callNowSec * 1000,
          botToken: BOT_TOKEN,
          fetchImpl: opts.fetchImpl || defaultFetchImpl,
          json(body, status = 200) {
            return { status, body };
          },
        };
        return await fn.call(rawHandlers, ctx, ...extraArgs);
      };
    }
  }

  return { db, publicDb, handlers, nowSec };
}

async function setDeletionClaim(db, userId, leaseUntilSec, generation = 1, owner = "del_test_owner") {
  const nowSec = Math.floor(Date.now() / 1000);
  await db.run(
    `INSERT INTO app_content (id, title, sections, updated_at)
     VALUES (:id, 'LOCKED', :sections, :now)
     ON CONFLICT(id) DO UPDATE SET
       title = 'LOCKED',
       sections = excluded.sections,
       updated_at = excluded.updated_at`,
    {
      id: `claim:acct_del:${userId}`,
      sections: JSON.stringify({
        owner,
        generation,
        lease_until: leaseUntilSec,
        state: "PENDING",
      }),
      now: nowSec,
    }
  );
}

async function clearDeletionClaim(db, userId) {
  const nowSec = Math.floor(Date.now() / 1000);
  await db.run(
    `UPDATE app_content
     SET title = 'UNLOCKED',
         sections = json_set(COALESCE(sections, '{}'), '$.lease_until', 0, '$.state', 'COMPLETED'),
         updated_at = :now
     WHERE id = :id`,
    { id: `claim:acct_del:${userId}`, now: nowSec }
  );
}

describe("Phase 5K-A — R33 Implementation & Multi-Statement Recovery Suite", () => {
  it("1. Referral pair-claim retry after a fence interruption between 12C and 12D converges cleanly without duplicate reward", async () => {
    let lockAfter12C = true;
    const { db, publicDb, handlers, nowSec } = await setupSeededTestEnv({
      afterRun: async (sql, _params, _out, sqlite) => {
        if (lockAfter12C && sql.includes("INSERT INTO") && sql.includes("claimed_referral_pairs")) {
          // Simulate ledger_maintenance_lock becoming active right after 12C succeeds and before 12D executes
          sqlite
            .prepare(
              `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
               VALUES ('ledger_maintenance_lock', 'LOCKED', ?, ?)`
            )
            .run(
              JSON.stringify({
                owner: "etl_runner_interrupt",
                generation: 1,
                expires_at: nowSec + 600,
              }),
              nowSec
            );
        }
      },
    });

    const inviterUser = { id: 700101, first_name: "Inviter", username: "inviter101" };
    const altInviterUser = { id: 700199, first_name: "AltInviter", username: "inviter199" };
    const inviteeUser = { id: 700102, first_name: "Invitee", username: "invitee102" };
    const inviterInitData = createTestInitData(inviterUser, BOT_TOKEN, nowSec);
    const altInviterInitData = createTestInitData(altInviterUser, BOT_TOKEN, nowSec);
    const inviteeInitData = createTestInitData(inviteeUser, BOT_TOKEN, nowSec);

    // Bootstrap inviters first
    const bootInviter = await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": inviterInitData },
      body: {},
      nowSec,
    });
    assert.equal(bootInviter.status, 200);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": altInviterInitData },
      body: {},
      nowSec,
    });
    const inviterReferralCode = `ref_${inviterUser.id}`;

    // Reject unsigned body.referrer_id without signed startParam (SEC-07)
    const spoofedBoot = await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": createTestInitData({ id: 700198, first_name: "Spoof", username: "spoof198" }, BOT_TOKEN, nowSec) },
      body: { referrer_id: inviterReferralCode },
      nowSec,
    });
    assert.equal(spoofedBoot.status, 200);
    assert.equal(spoofedBoot.body.referral_attributed, false, "Unsigned body.referrer_id without startParam must be rejected");
    assert.equal(
      await db.get(`SELECT id FROM referrals WHERE invitee_id = '700198'`),
      null
    );

    // Bootstrap invitee with signed startParam inviter referral code
    const bootInvitee = await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": inviteeInitData },
      startParam: inviterReferralCode,
      body: {},
      nowSec,
    });
    assert.equal(bootInvitee.status, 200);
    assert.equal(bootInvitee.body.referral_attributed, true);

    const refBefore = await db.get(
      `SELECT * FROM referrals WHERE invitee_id = :uid AND inviter_id = :inv`,
      { uid: "700102", inv: "700101" }
    );
    assert.ok(refBefore, "Pending referral row must exist");
    assert.equal(Number(refBefore.rewarded), 0);

    // Attempt 1: 12A, 12B, 12C succeed, then hook activates ledger_maintenance_lock before 12D!
    await assert.rejects(
      () =>
        handlers.handleCheckJoin({
          headers: { "x-telegram-init-data": inviteeInitData },
          body: {},
          nowSec,
        }),
      /REFERRAL_SETTLEMENT_FENCED_AT_12D/
    );

    // Verify intermediate partial state:
    // - token_transactions has the reward row (12B succeeded, 3 AB for Free inviter)
    // - claimed_referral_pairs has BOTH 'pair' and 'invitee' rows (12C succeeded)
    // - referrals.rewarded is STILL 0 (12D was fenced)
    const txAfterAttempt1 = await db.all(
      `SELECT * FROM token_transactions WHERE ref_id = 'referral:700101:700102'`
    );
    assert.equal(txAfterAttempt1.length, 1, "12B inserted exactly 1 reward transaction");
    assert.equal(Number(txAfterAttempt1[0].amount), 3, "Free inviter settles canonical 3 AB reward");

    const pairRowsAfterAttempt1 = await db.all(`SELECT pair_hash, claim_type FROM claimed_referral_pairs`);
    assert.equal(pairRowsAfterAttempt1.length, 2, "12C inserted both pair and invitee rows into claimed_referral_pairs");
    const claimTypes = new Set(pairRowsAfterAttempt1.map((r) => r.claim_type));
    assert.deepEqual([...claimTypes].sort(), ["invitee", "pair"]);

    const refAfterAttempt1 = await db.get(
      `SELECT * FROM referrals WHERE invitee_id = '700102'`
    );
    assert.equal(Number(refAfterAttempt1.rewarded), 0, "12D was blocked by fence so rewarded remains 0");

    // Clear the fence and retry /api/check-join
    lockAfter12C = false;
    await db.run(
      `UPDATE app_content SET title = 'UNLOCKED', sections = '{"expires_at":0}' WHERE id = 'ledger_maintenance_lock'`
    );

    const check2 = await handlers.handleCheckJoin({
      headers: { "x-telegram-init-data": inviteeInitData },
      body: {},
      nowSec: nowSec + 5,
    });
    assert.equal(check2.status, 200);
    assert.equal(check2.body.joined, true);

    const refAfterAttempt2 = await db.get(
      `SELECT * FROM referrals WHERE invitee_id = '700102'`
    );
    assert.equal(Number(refAfterAttempt2.rewarded), 1, "referrals.rewarded must converge to 1 via forward recovery");
    assert.equal(refAfterAttempt2.status, "active", "referrals.status must converge to active");

    const txAfterAttempt2 = await db.all(
      `SELECT * FROM token_transactions WHERE ref_id = 'referral:700101:700102'`
    );
    assert.equal(txAfterAttempt2.length, 1, "Retry must NOT duplicate reward transaction");

    const inviterBal = await db.get(`SELECT balance FROM token_balances WHERE user_id = '700101'`);
    assert.equal(Number(inviterBal.balance), 3, "Inviter balance must be credited exactly once (+3 AB)");

    // Duplicate settlement check-join cannot duplicate reward
    const check3 = await handlers.handleCheckJoin({
      headers: { "x-telegram-init-data": inviteeInitData },
      body: {},
      nowSec: nowSec + 10,
    });
    assert.equal(check3.status, 200);
    const inviterBalAfterCheck3 = await db.get(`SELECT balance FROM token_balances WHERE user_id = '700101'`);
    assert.equal(Number(inviterBalAfterCheck3.balance), 3);

    // Inviter-change anti-abuse: after delete + past 15-day cooldown, INVITEE:700102 blocks re-attribution under altInviterUser
    const delRes = await cascadeDeleteUser(publicDb, "700102", { deletionEpoch: nowSec + 20 });
    assert.equal(delRes.ok, true);
    const postCooldownSec = nowSec + 20 + 16 * 86400;
    const altInviterFreshInit = createTestInitData(altInviterUser, BOT_TOKEN, postCooldownSec);
    const inviteeRejoinInit = createTestInitData(inviteeUser, BOT_TOKEN, postCooldownSec);
    // Keep altInviter auth fresh and verify rejoin attribution is blocked by permanent INVITEE:<uid> hash
    assert.ok(altInviterFreshInit);
    const rejoinBoot = await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": inviteeRejoinInit },
      startParam: `ref_${altInviterUser.id}`,
      body: {},
      nowSec: postCooldownSec,
    });
    assert.equal(rejoinBoot.status, 200);
    assert.equal(rejoinBoot.body.referral_attributed, false, "Permanent invitee hash must block inviter change past cooldown");

    // Verify dual-user fencing: if inviter has an active deletion claim, a new invitee cannot settle referral
    const invitee2User = { id: 700103, first_name: "Invitee2", username: "invitee103" };
    const invitee2InitData = createTestInitData(invitee2User, BOT_TOKEN, nowSec);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": invitee2InitData },
      startParam: inviterReferralCode,
      body: {},
      nowSec,
    });
    await setDeletionClaim(db, "700101", nowSec + 600, 1);
    await assert.rejects(
      () =>
        handlers.handleCheckJoin({
          headers: { "x-telegram-init-data": invitee2InitData },
          body: {},
          nowSec: nowSec + 10,
        }),
      /REFERRAL_SETTLEMENT_FENCED_AT_12A/
    );
  });

  it("2. S2S retry without an explicit trigger_ref across different timestamps uses deterministic trig_alert_<id> and is idempotent", async () => {
    const { db, handlers, nowSec } = await setupSeededTestEnv();
    const uid = "700201";
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
       VALUES (:uid, 'alertuser', 'AlertUser', :now, :now)`,
      { uid, now: nowSec }
    );
    await db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
       VALUES ('pa_r33_det_1', :uid, 'BTCUSDT', 95000, 'above', 'active', :now)`,
      { uid, now: nowSec }
    );

    const t1 = 1700000000;
    const t2 = 1700000500; // 500 seconds later, no explicit trigger_ref

    const res1 = await handlers.handleS2sAlertTrigger({
      headers: { "x-s2s-secret": S2S_SECRET },
      body: {
        alert_id: "pa_r33_det_1",
        user_id: uid,
        symbol: "BTCUSDT",
        trigger_price: 95100,
      },
      nowSec: t1,
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.body.trigger_ref, "trig_alert_pa_r33_det_1");
    assert.equal(res1.body.idempotent, false);
    assert.ok(res1.body.queued_notification_id);

    const res2 = await handlers.handleS2sAlertTrigger({
      headers: { "x-s2s-secret": S2S_SECRET },
      body: {
        alert_id: "pa_r33_det_1",
        user_id: uid,
        symbol: "BTCUSDT",
        trigger_price: 95200,
      },
      nowSec: t2,
    });
    assert.equal(res2.status, 200);
    assert.equal(res2.body.trigger_ref, "trig_alert_pa_r33_det_1");
    assert.equal(res2.body.idempotent, true, "Second call without trigger_ref at later timestamp must be idempotent");
    assert.equal(res2.body.queued_notification_id, res1.body.queued_notification_id);

    const notifs = await db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { uid });
    const queueItems = await db.all(`SELECT * FROM notification_queue WHERE user_id = :uid`, { uid });
    assert.equal(notifs.length, 1, "Must create exactly 1 in-app notification row");
    assert.equal(queueItems.length, 1, "Must create exactly 1 notification_queue row");
  });

  it("3. S2S recovery after notification insertion (14C-2) failure/fence completes 14C-2 and 14C-3 on retry", async () => {
    let fenceAfter14C1 = true;
    const { db, handlers, nowSec } = await setupSeededTestEnv({
      afterRun: async (sql, _params, _out, sqlite) => {
        if (fenceAfter14C1 && sql.includes("UPDATE") && sql.includes("price_alerts") && sql.includes("status = 'triggered'")) {
          sqlite
            .prepare(
              `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
               VALUES ('ledger_maintenance_lock', 'LOCKED', ?, ?)`
            )
            .run(JSON.stringify({ owner: "etl_14c2_test", generation: 1, expires_at: nowSec + 600 }), nowSec);
        }
      },
    });

    const uid = "700301";
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
       VALUES (:uid, 'u301', 'User301', :now, :now)`,
      { uid, now: nowSec }
    );
    await db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
       VALUES ('pa_r33_14c2', :uid, 'ETHUSDT', 3500, 'above', 'active', :now)`,
      { uid, now: nowSec }
    );

    // Attempt 1: 14C-1 transitions alert to 'triggered', then fence activates before 14C-2
    const attempt1 = await handlers.handleS2sAlertTrigger({
      headers: { "x-s2s-secret": S2S_SECRET },
      body: { alert_id: "pa_r33_14c2", user_id: uid, trigger_price: 3550 },
      nowSec,
    });
    assert.equal(attempt1.status, 503);
    assert.equal(attempt1.body.code, "ALERT_NOTIFICATION_FENCED");

    const alertMid = await db.get(`SELECT * FROM price_alerts WHERE id = 'pa_r33_14c2'`);
    assert.equal(alertMid.status, "triggered", "14C-1 already persisted status = triggered");
    assert.equal(alertMid.trigger_ref, "trig_alert_pa_r33_14c2");

    const notifsMid = await db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { uid });
    assert.equal(notifsMid.length, 0, "14C-2 was blocked by fence");

    // Release fence and retry
    fenceAfter14C1 = false;
    await db.run(
      `UPDATE app_content SET title = 'UNLOCKED', sections = '{"expires_at":0}' WHERE id = 'ledger_maintenance_lock'`
    );

    const attempt2 = await handlers.handleS2sAlertTrigger({
      headers: { "x-s2s-secret": S2S_SECRET },
      body: { alert_id: "pa_r33_14c2", user_id: uid, trigger_price: 3555 },
      nowSec: nowSec + 10,
    });
    assert.equal(attempt2.status, 200);
    assert.equal(attempt2.body.idempotent, false, "Because 14C-2 and 14C-3 were newly inserted on recovery, idempotent is false");
    assert.equal(attempt2.body.trigger_ref, "trig_alert_pa_r33_14c2");
    assert.ok(attempt2.body.queued_notification_id);

    const notifsFinal = await db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { uid });
    const queueFinal = await db.all(`SELECT * FROM notification_queue WHERE user_id = :uid`, { uid });
    assert.equal(notifsFinal.length, 1, "Retry must recover and insert the missing notification row");
    assert.equal(queueFinal.length, 1, "Retry must recover and insert the missing notification_queue row");
  });

  it("4. S2S recovery after queue insertion (14C-3) failure/fence completes 14C-3 without duplicating notifications", async () => {
    let fenceAfter14C2 = true;
    const { db, handlers, nowSec } = await setupSeededTestEnv({
      afterRun: async (sql, _params, _out, sqlite) => {
        if (fenceAfter14C2 && sql.includes("INSERT INTO") && sql.includes("notifications")) {
          sqlite
            .prepare(
              `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
               VALUES ('ledger_maintenance_lock', 'LOCKED', ?, ?)`
            )
            .run(JSON.stringify({ owner: "etl_14c3_test", generation: 1, expires_at: nowSec + 600 }), nowSec);
        }
      },
    });

    const uid = "700401";
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
       VALUES (:uid, 'u401', 'User401', :now, :now)`,
      { uid, now: nowSec }
    );
    await db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
       VALUES ('pa_r33_14c3', :uid, 'SOLUSDT', 200, 'above', 'active', :now)`,
      { uid, now: nowSec }
    );

    // Attempt 1: 14C-1 and 14C-2 succeed, then fence activates before 14C-3
    const attempt1 = await handlers.handleS2sAlertTrigger({
      headers: { "x-s2s-secret": S2S_SECRET },
      body: { alert_id: "pa_r33_14c3", user_id: uid, trigger_price: 205 },
      nowSec,
    });
    assert.equal(attempt1.status, 503);
    assert.equal(attempt1.body.code, "ALERT_QUEUE_FENCED");

    const notifsMid = await db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { uid });
    const queueMid = await db.all(`SELECT * FROM notification_queue WHERE user_id = :uid`, { uid });
    assert.equal(notifsMid.length, 1, "14C-2 succeeded before fence");
    assert.equal(queueMid.length, 0, "14C-3 was blocked by fence");

    // Release fence and retry
    fenceAfter14C2 = false;
    await db.run(
      `UPDATE app_content SET title = 'UNLOCKED', sections = '{"expires_at":0}' WHERE id = 'ledger_maintenance_lock'`
    );

    const attempt2 = await handlers.handleS2sAlertTrigger({
      headers: { "x-s2s-secret": S2S_SECRET },
      body: { alert_id: "pa_r33_14c3", user_id: uid, trigger_price: 206 },
      nowSec: nowSec + 15,
    });
    assert.equal(attempt2.status, 200);
    assert.ok(attempt2.body.queued_notification_id);

    const notifsFinal = await db.all(`SELECT * FROM notifications WHERE user_id = :uid`, { uid });
    const queueFinal = await db.all(`SELECT * FROM notification_queue WHERE user_id = :uid`, { uid });
    assert.equal(notifsFinal.length, 1, "14C-2 must not duplicate notification row");
    assert.equal(queueFinal.length, 1, "14C-3 must persist the missing notification_queue row");
    assert.equal(attempt2.body.queued_notification_id, queueFinal[0].id);
  });

  it("5. Concurrent first-trigger attempts: identical references succeed idempotently (200) and conflicting references return 409 TRIGGER_REF_CONFLICT", async () => {
    const { db, handlers, nowSec } = await setupSeededTestEnv();
    const uid = "700501";
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
       VALUES (:uid, 'u501', 'User501', :now, :now)`,
      { uid, now: nowSec }
    );
    await db.run(
      `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at)
       VALUES
         ('pa_r33_same', :uid, 'BTCUSDT', 90000, 'above', 'active', :now),
         ('pa_r33_conflict', :uid, 'ETHUSDT', 3000, 'below', 'active', :now)`,
      { uid, now: nowSec }
    );

    // Case A: Concurrent calls with identical trigger_ref
    const [sameA, sameB] = await Promise.all([
      handlers.handleS2sAlertTrigger({
        headers: { "x-s2s-secret": S2S_SECRET },
        body: { alert_id: "pa_r33_same", user_id: uid, trigger_ref: "ref_identical_1", trigger_price: 90100 },
        nowSec,
      }),
      handlers.handleS2sAlertTrigger({
        headers: { "x-s2s-secret": S2S_SECRET },
        body: { alert_id: "pa_r33_same", user_id: uid, trigger_ref: "ref_identical_1", trigger_price: 90100 },
        nowSec: nowSec + 1,
      }),
    ]);
    assert.equal(sameA.status, 200);
    assert.equal(sameB.status, 200);
    assert.equal(sameA.body.trigger_ref, "ref_identical_1");
    assert.equal(sameB.body.trigger_ref, "ref_identical_1");
    assert.equal(sameB.body.idempotent, true);

    // Case B: Concurrent calls with conflicting explicit trigger_ref ('ref_alpha' vs 'ref_beta')
    const [confA, confB] = await Promise.all([
      handlers.handleS2sAlertTrigger({
        headers: { "x-s2s-secret": S2S_SECRET },
        body: { alert_id: "pa_r33_conflict", user_id: uid, trigger_ref: "ref_alpha", trigger_price: 2990 },
        nowSec,
      }),
      handlers.handleS2sAlertTrigger({
        headers: { "x-s2s-secret": S2S_SECRET },
        body: { alert_id: "pa_r33_conflict", user_id: uid, trigger_ref: "ref_beta", trigger_price: 2985 },
        nowSec: nowSec + 1,
      }),
    ]);

    assert.equal(confA.status, 200);
    assert.equal(confA.body.trigger_ref, "ref_alpha");
    assert.equal(confB.status, 409, "Conflicting explicit trigger_ref must be rejected with 409 Conflict");
    assert.equal(confB.body.code, "TRIGGER_REF_CONFLICT");
    assert.equal(confB.body.trigger_ref, "ref_alpha");

    const conflictNotifs = await db.all(
      `SELECT * FROM notifications WHERE id LIKE 'notif:price_alert:pa_r33_conflict:%'`
    );
    assert.equal(conflictNotifs.length, 1, "Loser must not create a second notification");
  });

  it("6. Watchlist atomic single-statement reindexing (13D-2) and fence activation between DELETE (13D-1) and UPDATE (13D-2)", async () => {
    let fenceBetween13D1And13D2 = false;
    const { db, handlers, nowSec } = await setupSeededTestEnv({
      afterRun: async (sql, _params, _out, sqlite) => {
        if (fenceBetween13D1And13D2 && sql.includes("DELETE FROM") && sql.includes("watchlist_items")) {
          sqlite
            .prepare(
              `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
               VALUES ('claim:acct_del:700601', 'LOCKED', ?, ?)`
            )
            .run(JSON.stringify({ owner: "del_wl_race", generation: 1, lease_until: nowSec + 600, state: "PENDING" }), nowSec);
        }
      },
    });

    const wlUser = { id: 700601, first_name: "WatchlistUser", username: "wluser601" };
    const wlInitData = createTestInitData(wlUser, BOT_TOKEN, nowSec);

    // Seed user and 4 watchlist items via handleReplaceWatchlist
    const replaceRes = await handlers.handleReplaceWatchlist({
      headers: { "x-telegram-init-data": wlInitData },
      body: { symbols: ["BTC", "ETH", "SOL", "TON"] },
      nowSec,
    });
    assert.equal(replaceRes.status, 200);
    assert.deepEqual(replaceRes.body.symbols, ["BTC", "ETH", "SOL", "TON"]);

    // Part A: Normal removal of "ETH" reindexes remaining 3 items to 0, 1, 2 in a SINGLE UPDATE statement
    db.queries.length = 0;
    const removeEth = await handlers.handleRemoveWatchlistItem(
      {
        headers: { "x-telegram-init-data": wlInitData },
        body: {},
        nowSec,
      },
      "ETH"
    );
    assert.equal(removeEth.status, 200);
    assert.deepEqual(removeEth.body.symbols, ["BTC", "SOL", "TON"]);

    const updateQueries = db.queries.filter(
      (q) => q.op === "run" && q.sql.includes("UPDATE") && q.sql.includes("watchlist_items")
    );
    assert.equal(
      updateQueries.length,
      1,
      "13D-2 must reindex all remaining watchlist rows in a single atomic UPDATE statement"
    );

    const rowsAfterNormalDelete = await db.all(
      `SELECT symbol, position FROM watchlist_items WHERE user_id = '700601' ORDER BY position ASC, id ASC`
    );
    assert.deepEqual(
      rowsAfterNormalDelete.map((r) => ({ symbol: r.symbol, position: Number(r.position) })),
      [
        { symbol: "BTC", position: 0 },
        { symbol: "SOL", position: 1 },
        { symbol: "TON", position: 2 },
      ]
    );

    // Part B: Activate fence right between 13D-1 (DELETE 'SOL') and 13D-2 (UPDATE positions)
    fenceBetween13D1And13D2 = true;
    const removeSolWithRace = await handlers.handleRemoveWatchlistItem(
      {
        headers: { "x-telegram-init-data": wlInitData },
        body: {},
        nowSec: nowSec + 5,
      },
      "SOL"
    );
    assert.equal(removeSolWithRace.status, 200);
    // Ordered read still returns ["BTC", "TON"] even though 13D-2 was fenced (`0, 2` gap)
    assert.deepEqual(removeSolWithRace.body.symbols, ["BTC", "TON"]);

    const rowsDuringGap = await db.all(
      `SELECT symbol, position FROM watchlist_items WHERE user_id = '700601' ORDER BY position ASC, id ASC`
    );
    assert.deepEqual(
      rowsDuringGap.map((r) => ({ symbol: r.symbol, position: Number(r.position) })),
      [
        { symbol: "BTC", position: 0 },
        { symbol: "TON", position: 2 },
      ],
      "13D-2 was blocked by deletion claim so TON temporarily retains position 2 while preserving order"
    );

    // While deletion claim remains active, any further watchlist add/remove/replace is fenced (503)
    const blockedAdd = await handlers.handleAddWatchlistItem({
      headers: { "x-telegram-init-data": wlInitData },
      body: { symbol: "DOGE" },
      nowSec: nowSec + 6,
    });
    assert.equal(blockedAdd.status, 503, "Add during active deletion claim must be fenced with 503");

    // Release claim and verify next removal/addition self-heals contiguous positions
    fenceBetween13D1And13D2 = false;
    await clearDeletionClaim(db, "700601");

    await handlers.handleAddWatchlistItem({
      headers: { "x-telegram-init-data": wlInitData },
      body: { symbol: "DOGE" },
      nowSec: nowSec + 10,
    });
    await handlers.handleRemoveWatchlistItem(
      {
        headers: { "x-telegram-init-data": wlInitData },
        body: {},
        nowSec: nowSec + 11,
      },
      "DOGE"
    );

    const rowsAfterSelfHeal = await db.all(
      `SELECT symbol, position FROM watchlist_items WHERE user_id = '700601' ORDER BY position ASC, id ASC`
    );
    assert.deepEqual(
      rowsAfterSelfHeal.map((r) => ({ symbol: r.symbol, position: Number(r.position) })),
      [
        { symbol: "BTC", position: 0 },
        { symbol: "TON", position: 1 },
      ],
      "Subsequent 13D-2 execution self-heals positions back to contiguous 0..N-1"
    );
  });

  it("7. Complete 19-writer inventory fencing & cascadeDeleteUser claim lifecycle (acquisition, takeover, and ETL lock exclusion)", async () => {
    const { db, publicDb, handlers, nowSec } = await setupSeededTestEnv();
    const uid = "700701";
    const userObj = { id: 700701, first_name: "FenceTarget", username: "fencetarget701" };
    const initData = createTestInitData(userObj, BOT_TOKEN, nowSec);

    // Seed user via bootstrap
    const boot = await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": initData },
      body: {},
      nowSec,
    });
    assert.equal(boot.status, 200);

    // Credit initial tokens so cosmetic purchase reaches the fence check rather than insufficient funds
    await creditTokens(db, {
      userId: uid,
      amount: 100,
      txType: "reward",
      refId: "seed_700701",
      nowSec,
    });

    // Seed a promo campaign and a cosmetic item for writer path testing
    await db.run(
      `INSERT INTO promo_campaigns (id, title_fa, title_en, starts_at, status)
       VALUES ('camp_r33_1', 'کمپین R33', 'R33 Campaign', :st, 'PUBLISHED')`,
      { st: nowSec - 60 }
    );
    await db.run(
      `INSERT INTO profile_cosmetics (id, cosmetic_key, title, type, token_cost, active)
       VALUES ('cosm_r33_1', 'gold_badge_r33', 'Gold Badge', 'aura', 10, 1)`
    );

    // Activate deletion claim on user 700701
    await setDeletionClaim(db, uid, nowSec + 600, 1, "active_del_owner");

    // Verify writer paths are fenced while claim is active:
    // - Bot dispatcher handleNativeMessageUpdate (upsertTelegramUser) & handleNativeCallbackQueryUpdate (check_join)
    const mockApiClient = {
      async sendMessage() {
        return { ok: true, result: { message_id: 1 } };
      },
      async getChatMember() {
        return { ok: true, result: { status: "member" } };
      },
      async answerCallbackQuery() {
        return { ok: true, result: true };
      },
      async editMessageReplyMarkup() {
        return { ok: true, result: true };
      },
    };
    await handleNativeMessageUpdate(
      {
        update_id: 910001,
        message: {
          message_id: 10,
          from: { id: 700701, first_name: "MutatedWhileLocked", username: "mutated" },
          chat: { id: 700701, type: "private" },
          text: "/start",
        },
      },
      {},
      { db, apiClient: mockApiClient, nowSec: nowSec + 5 }
    );
    const uAfterBotUpsert = await db.get(`SELECT first_name FROM users WHERE telegram_id = :uid`, { uid });
    assert.equal(uAfterBotUpsert.first_name, "FenceTarget", "Bot upsertTelegramUser must be fenced by deletion claim");

    await handleNativeCallbackQueryUpdate(
      {
        update_id: 910002,
        callback_query: {
          id: "cb_1",
          from: { id: 700701, first_name: "FenceTarget" },
          message: { message_id: 11, chat: { id: 700701, type: "private" } },
          data: "check_join",
        },
      },
      {},
      { db, apiClient: mockApiClient, nowSec: nowSec + 5 }
    );
    const uAfterBotCheckJoin = await db.get(`SELECT channel_joined FROM users WHERE telegram_id = :uid`, { uid });
    assert.equal(Number(uAfterBotCheckJoin.channel_joined), 0, "Bot check_join update must be fenced by deletion claim");

    // - User settings update
    await handlers.handleUpdateUserSettings({
      headers: { "x-telegram-init-data": initData },
      body: { lang: "en" },
      nowSec: nowSec + 5,
    });
    const uSettings = await db.get(`SELECT lang FROM users WHERE telegram_id = :uid`, { uid });
    assert.notEqual(uSettings.lang, "en", "handleUpdateUserSettings must be fenced");

    // - Price alert create
    const alertRes = await handlers.handleCreateAlert({
      headers: { "x-telegram-init-data": initData },
      body: { symbol: "BTCUSDT", price: 100000, direction: "above" },
      nowSec: nowSec + 5,
    });
    assert.equal(alertRes.status, 503, "handleCreateAlert must return 503 when fenced");

    // - Ticket create
    const ticketRes = await handlers.handleCreateTicket({
      headers: { "x-telegram-init-data": initData },
      body: { title: "Help", body: "Locked user ticket" },
      nowSec: nowSec + 5,
    });
    assert.equal(ticketRes.status, 503, "handleCreateTicket must return 503 when fenced");

    // - Campaign register
    const campRes = await handlers.handleRegisterCampaign(
      {
        headers: { "x-telegram-init-data": initData },
        body: {},
        nowSec: nowSec + 5,
      },
      "camp_r33_1"
    );
    assert.equal(campRes.status, 503, "handleRegisterCampaign must return 503 when fenced");

    // - Cosmetic purchase (blocked by debitTokens fence)
    await assert.rejects(
      () =>
        handlers.handlePurchaseCosmetic({
          headers: { "x-telegram-init-data": initData },
          body: { cosmetic_id: "cosm_r33_1" },
          nowSec: nowSec + 5,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );

    // - Membership rules & request
    const rulesRes = await handlers.handleAcceptMembershipRules({
      headers: { "x-telegram-init-data": initData },
      body: { rules_version: "v2" },
      nowSec: nowSec + 5,
    });
    assert.equal(rulesRes.status, 503, "handleAcceptMembershipRules must return 503 when fenced");

    const reqRes = await handlers.handleSubmitMembershipRequest({
      headers: { "x-telegram-init-data": initData },
      body: { uid: "12345678" },
      nowSec: nowSec + 5,
    });
    assert.equal(reqRes.status, 503, "handleSubmitMembershipRequest must return 503 when fenced");

    // - Wallet ledger operations (creditTokens, debitTokens, claimDailyCheckin, claimMissionReward)
    await assert.rejects(
      () =>
        creditTokens(db, {
          userId: uid,
          amount: 25,
          txType: "reward",
          refId: "fenced_credit_1",
          nowSec: nowSec + 5,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );
    await assert.rejects(
      () =>
        debitTokens(db, {
          userId: uid,
          amount: 10,
          txType: "spend",
          refId: "fenced_debit_1",
          nowSec: nowSec + 5,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );
    await assert.rejects(
      () => claimDailyCheckin(db, { userId: uid, dayDate: "2026-11-12", nowSec: nowSec + 5 }),
      /LEDGER_MAINTENANCE_LOCKED/
    );
    await assert.rejects(
      () =>
        claimMissionReward(db, {
          userId: uid,
          missionId: "daily_1",
          rewardAmount: 10,
          nowSec: nowSec + 5,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );

    // - ETL lock acquisition must be blocked while ANY user deletion claim is active
    await assert.rejects(
      () => acquireLedgerMaintenanceLock(db, { adminId: "999001", reason: "etl_blocked_by_claim", nowSec: nowSec + 5 }),
      /ACCOUNT_DELETION_CLAIM_ACTIVE/
    );

    // - Concurrent cascadeDeleteUser while unexpired claim is held by another owner must return ok: false with ACCOUNT_DELETION_IN_PROGRESS
    const competingDel = await cascadeDeleteUser(publicDb, uid, {
      deletionEpoch: nowSec + 5,
      claimOwner: "competing_del_owner",
    });
    assert.equal(competingDel.ok, false);
    assert.equal(competingDel.code, "ACCOUNT_DELETION_IN_PROGRESS");

    // Now advance time past the expired claim lease (nowSec + 601) and verify cascadeDeleteUser takes over and increments generation to 2!
    const delResult = await cascadeDeleteUser(publicDb, uid, {
      deletionEpoch: nowSec + 601,
      claimOwner: "takeover_del_owner",
    });
    assert.equal(delResult.ok, true);
    assert.equal(delResult.claimGeneration, 2, "Expired claim takeover must atomically increment generation from 1 to 2");

    const claimRowAfterComplete = await db.get(`SELECT * FROM app_content WHERE id = :id`, {
      id: `claim:acct_del:${uid}`,
    });
    assert.equal(claimRowAfterComplete.title, "COMPLETED");
    const claimMeta = JSON.parse(claimRowAfterComplete.sections);
    assert.equal(claimMeta.generation, 2);
    assert.equal(claimMeta.state, "COMPLETED");
    assert.equal(claimMeta.lease_until, nowSec + 601);
  });

  it("8. [CASC-1] Expired ETL maintenance lock does not cause cascadeDeleteUser to become partially stuck at Step 5 or Step 7", async () => {
    const { db, publicDb, handlers, nowSec } = await setupSeededTestEnv();

    // User A: positive balance (+120 AB) + child rows (exercises Step 5 burn + Step 7 balance delete)
    const uidPos = "700801";
    const userPosInit = createTestInitData({ id: 700801, first_name: "Casc1Pos", username: "casc1pos" }, BOT_TOKEN, nowSec);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": userPosInit },
      body: {},
      nowSec,
    });
    await creditTokens(db, {
      userId: uidPos,
      amount: 120,
      txType: "reward",
      refId: "seed_casc1_pos",
      nowSec,
    });
    await handlers.handleAddWatchlistItem({
      headers: { "x-telegram-init-data": userPosInit },
      body: { symbol: "BTC" },
      nowSec,
    });
    await handlers.handleCreateAlert({
      headers: { "x-telegram-init-data": userPosInit },
      body: { symbol: "BTCUSDT", price: 99000, direction: "above" },
      nowSec,
    });

    // User B: zero balance (token_balances row exists with balance = 0, exercises Step 7 balance delete directly)
    const uidZero = "700802";
    const userZeroInit = createTestInitData({ id: 700802, first_name: "Casc1Zero", username: "casc1zero" }, BOT_TOKEN, nowSec);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": userZeroInit },
      body: {},
      nowSec,
    });
    await creditTokens(db, {
      userId: uidZero,
      amount: 30,
      txType: "reward",
      refId: "seed_casc1_zero_cr",
      nowSec,
    });
    await debitTokens(db, {
      userId: uidZero,
      amount: 30,
      txType: "spend",
      refId: "seed_casc1_zero_dr",
      nowSec,
    });

    // Insert a stale/expired ledger_maintenance_lock in app_content where title = 'LOCKED' but expires_at === deletionEpoch
    const deletionEpoch = nowSec + 100;
    await db.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sections, '56', :now, '999001')
       ON CONFLICT(id) DO UPDATE SET
         title = 'LOCKED',
         sections = excluded.sections,
         updated_at = excluded.updated_at`,
      {
        sections: JSON.stringify({
          reason: "stale_etl_lock_at_boundary",
          lockedBy: "999001",
          expires_at: deletionEpoch, // Exact boundary: expires_at <= deletionEpoch is expired
        }),
        now: nowSec,
      }
    );

    // 1. Verify positive-balance user cascade completes end-to-end without getting stuck at Step 5 or Step 7
    const resPos = await cascadeDeleteUser(publicDb, uidPos, {
      deletionEpoch,
      claimOwner: "casc1_pos_worker",
    });
    assert.equal(resPos.ok, true, "Cascade with positive balance must complete when ETL lock is expired");
    assert.equal(resPos.burnedBalance, 120);
    assert.equal(resPos.deletedUserRows, 1);

    const remainingUserPos = await db.get(`SELECT * FROM users WHERE telegram_id = :uid`, { uid: uidPos });
    const remainingBalPos = await db.get(`SELECT * FROM token_balances WHERE user_id = :uid`, { uid: uidPos });
    const archivedPos = await db.all(
      `SELECT * FROM token_transactions_archive WHERE account_tombstone_id = :tomb`,
      { tomb: `deleted:${uidPos}` }
    );
    assert.equal(remainingUserPos, null, "User A must be deleted");
    assert.equal(remainingBalPos, null, "User A token_balances row must be deleted");
    assert.equal(archivedPos.length, 2, "Initial credit and burn transaction must be archived");

    // 2. Verify zero-balance user cascade completes end-to-end without getting stuck at Step 7
    const resZero = await cascadeDeleteUser(publicDb, uidZero, {
      deletionEpoch,
      claimOwner: "casc1_zero_worker",
    });
    assert.equal(resZero.ok, true, "Cascade with zero balance must complete when ETL lock is expired");
    assert.equal(resZero.burnedBalance, 0);
    assert.equal(resZero.deletedUserRows, 1);

    const remainingUserZero = await db.get(`SELECT * FROM users WHERE telegram_id = :uid`, { uid: uidZero });
    const remainingBalZero = await db.get(`SELECT * FROM token_balances WHERE user_id = :uid`, { uid: uidZero });
    assert.equal(remainingUserZero, null, "User B must be deleted");
    assert.equal(remainingBalZero, null, "User B token_balances row must be deleted");

    // 3. Verify that an unexpired ETL lock (expires_at = deletionEpoch + 1) still blocks cascade fail-closed
    const uidBlocked = "700803";
    const userBlockedInit = createTestInitData({ id: 700803, first_name: "Casc1Blocked", username: "casc1blk" }, BOT_TOKEN, deletionEpoch);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": userBlockedInit },
      body: {},
      nowSec: deletionEpoch,
    });
    await db.run(
      `UPDATE app_content SET sections = :sections WHERE id = 'ledger_maintenance_lock'`,
      {
        sections: JSON.stringify({
          reason: "active_etl_lock",
          lockedBy: "999001",
          expires_at: deletionEpoch + 1,
        }),
      }
    );
    const resBlocked = await cascadeDeleteUser(publicDb, uidBlocked, {
      deletionEpoch,
      claimOwner: "casc1_blocked_worker",
    });
    assert.equal(resBlocked.ok, false);
    assert.equal(resBlocked.code, "LEDGER_MAINTENANCE_LOCKED");
  });

  it("9. [CASC-2] Superseded generation or expired lease halts previous cascade worker immediately across intermediate steps (Steps 1-6)", async () => {
    let interceptStep = null;
    const { db, publicDb, handlers, nowSec } = await setupSeededTestEnv({
      beforeRun: async (sql, _params, sqlite) => {
        if (interceptStep === "takeover_before_step4_tickets" && sql.includes("DELETE FROM") && sql.includes("tickets") && !sql.includes("ticket_replies")) {
          interceptStep = null;
          // Simulate Worker 2 taking over the claim with generation = 2 while Worker 1 is mid-Step 4
          sqlite
            .prepare(
              `UPDATE app_content
               SET title = 'LOCKED',
                   sections = ?,
                   updated_at = ?
               WHERE id = 'claim:acct_del:700901'`
            )
            .run(
              JSON.stringify({
                owner: "worker_2_takeover",
                generation: 2,
                state: "PENDING",
                lease_until: nowSec + 600,
                uid: "700901",
              }),
              nowSec + 35
            );
        } else if (interceptStep === "expire_before_step3_analyses" && sql.includes("UPDATE") && sql.includes("analyses")) {
          interceptStep = null;
          // Simulate Worker 1's lease expiring (lease_until === deletionEpoch) right before Step 3 UPDATE analyses
          sqlite
            .prepare(
              `UPDATE app_content
               SET sections = json_set(sections, '$.lease_until', ?)
               WHERE id = 'claim:acct_del:700902'`
            )
            .run(nowSec);
        }
      },
    });

    // Case A: Generation takeover mid-cascade (before Step 4 DELETE FROM tickets)
    const uid1 = "700901";
    const init1 = createTestInitData({ id: 700901, first_name: "Casc2User1", username: "casc2u1" }, BOT_TOKEN, nowSec);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": init1 },
      body: {},
      nowSec,
    });
    await creditTokens(db, {
      userId: uid1,
      amount: 75,
      txType: "reward",
      refId: "seed_casc2_700901",
      nowSec,
    });
    await handlers.handleCreateTicket({
      headers: { "x-telegram-init-data": init1 },
      body: { title: "Support issue", body: "Please keep if worker 1 is superseded" },
      nowSec,
    });
    await handlers.handleAddWatchlistItem({
      headers: { "x-telegram-init-data": init1 },
      body: { symbol: "ETH" },
      nowSec,
    });

    interceptStep = "takeover_before_step4_tickets";
    const worker1Res = await cascadeDeleteUser(publicDb, uid1, {
      deletionEpoch: nowSec,
      claimOwner: "worker_1_stale",
      leaseDurationSec: 30,
    });
    assert.equal(worker1Res.ok, false, "Superseded Worker 1 must fail closed and not report ok: true");
    assert.equal(worker1Res.code, "ACCOUNT_DELETION_CLAIM_LOST");
    assert.equal(worker1Res.claimGeneration, 1);

    // Prove Worker 1 was blocked from deleting tickets, watchlist_items, token_balances, or users:
    const ticketsAfterW1 = await db.all(`SELECT * FROM tickets WHERE user_id = :uid`, { uid: uid1 });
    const wlAfterW1 = await db.all(`SELECT * FROM watchlist_items WHERE user_id = :uid`, { uid: uid1 });
    const balAfterW1 = await db.get(`SELECT * FROM token_balances WHERE user_id = :uid`, { uid: uid1 });
    const userAfterW1 = await db.get(`SELECT * FROM users WHERE telegram_id = :uid`, { uid: uid1 });
    assert.equal(ticketsAfterW1.length, 1, "Superseded Worker 1 must not delete tickets");
    assert.equal(wlAfterW1.length, 1, "Superseded Worker 1 must not reach watchlist_items delete");
    assert.equal(Number(balAfterW1.balance), 75, "Superseded Worker 1 must not burn balance");
    assert.ok(userAfterW1, "Superseded Worker 1 must not delete user row");

    // Now Worker 2 (which owns the claim) re-acquires/continues and completes the deletion cleanly
    const worker2Res = await cascadeDeleteUser(publicDb, uid1, {
      deletionEpoch: nowSec + 35,
      claimOwner: "worker_2_takeover",
      leaseDurationSec: 60,
    });
    assert.equal(worker2Res.ok, true);
    assert.equal(worker2Res.burnedBalance, 75);
    const ticketsAfterW2 = await db.all(`SELECT * FROM tickets WHERE user_id = :uid`, { uid: uid1 });
    const userAfterW2 = await db.get(`SELECT * FROM users WHERE telegram_id = :uid`, { uid: uid1 });
    assert.equal(ticketsAfterW2.length, 0, "Active Worker 2 must delete tickets");
    assert.equal(userAfterW2, null, "Active Worker 2 must delete user row");

    // Case B: Lease expiry mid-cascade at Step 3 (UPDATE analyses SET author_id = NULL)
    const uid2 = "700902";
    const init2 = createTestInitData({ id: 700902, first_name: "Casc2User2", username: "casc2u2" }, BOT_TOKEN, nowSec);
    await handlers.handleUserBootstrap({
      headers: { "x-telegram-init-data": init2 },
      body: {},
      nowSec,
    });
    await db.run(
      `INSERT INTO analyses (id, coin, text, title, author, author_id, created_at)
       VALUES ('anl_casc2_1', 'BTC', 'متن تحلیل', 'تحلیل تست', 'Casc2User2', :uid, :now)`,
      { uid: uid2, now: nowSec }
    );

    interceptStep = "expire_before_step3_analyses";
    const expiredWorkerRes = await cascadeDeleteUser(publicDb, uid2, {
      deletionEpoch: nowSec,
      claimOwner: "worker_expired_lease",
      leaseDurationSec: 30,
    });
    assert.equal(expiredWorkerRes.ok, false, "Worker whose lease expired mid-Step 3 must abort immediately");
    assert.equal(expiredWorkerRes.code, "ACCOUNT_DELETION_CLAIM_LOST");

    const analysisRow = await db.get(`SELECT author_id FROM analyses WHERE id = 'anl_casc2_1'`);
    assert.equal(analysisRow.author_id, uid2, "Step 3 UPDATE analyses must be blocked when lease_until <= :nowSec");
  });

  it("10. [WL-1] Wallet fencing uses caller-supplied :nowSec clock across all wallet-ledger operations including exact boundary conditions", async () => {
    const { db, nowSec } = await setupSeededTestEnv();
    const uid = "701001";
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
       VALUES (:uid, 'wlclockuser', 'WlClockUser', :now, :now)`,
      { uid, now: nowSec }
    );

    // Seed initial balance so debitTokens and refundTransaction can be tested
    await creditTokens(db, {
      userId: uid,
      amount: 200,
      txType: "reward",
      refId: "wl1_seed_200",
      nowSec,
    });

    // 1. Maintenance lock boundary test using an injected clock far in the future of real wall-clock unixepoch()
    // Set lock expires_at = nowSec + 7200 (2 hours in the future of real wall-clock unixepoch()).
    // If SQL used unixepoch(), writes would be blocked. With caller-supplied nowSec:
    // - At nowSec = nowSec + 7199 (1 second before expiry), write MUST be blocked.
    // - At nowSec = nowSec + 7200 (exact expiry boundary: expires_at > :nowSec is FALSE), write MUST succeed.
    const lockExpiry = nowSec + 7200;
    await db.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sections, '56', :now, '999001')
       ON CONFLICT(id) DO UPDATE SET title = 'LOCKED', sections = excluded.sections`,
      {
        sections: JSON.stringify({
          reason: "wl1_boundary_lock",
          lockedBy: "999001",
          expires_at: lockExpiry,
        }),
        now: nowSec,
      }
    );

    await assert.rejects(
      () =>
        creditTokens(db, {
          userId: uid,
          amount: 10,
          txType: "reward",
          refId: "wl1_lock_before_boundary",
          nowSec: lockExpiry - 1,
        }),
      /LEDGER_MAINTENANCE_LOCKED/,
      "creditTokens must be blocked 1s before lock expiry"
    );

    const creditAtLockBoundary = await creditTokens(db, {
      userId: uid,
      amount: 10,
      txType: "reward",
      refId: "wl1_lock_at_boundary",
      nowSec: lockExpiry,
    });
    assert.equal(creditAtLockBoundary.ok, true, "creditTokens must succeed at exact lock expiry boundary (expires_at === nowSec)");
    assert.equal(creditAtLockBoundary.balance, 210);

    // 2. Account deletion claim lease boundary test on debitTokens, refundTransaction, claimDailyCheckin, and claimMissionReward
    // Set claim lease_until = nowSec + 14400 (4 hours in the future of real wall-clock unixepoch()).
    const claimLeaseExpiry = nowSec + 14400;
    await setDeletionClaim(db, uid, claimLeaseExpiry, 1, "wl1_claim_owner");

    await assert.rejects(
      () =>
        debitTokens(db, {
          userId: uid,
          amount: 15,
          txType: "spend",
          refId: "wl1_debit_before_boundary",
          nowSec: claimLeaseExpiry - 1,
        }),
      /LEDGER_MAINTENANCE_LOCKED/,
      "debitTokens must be blocked 1s before claim lease expiry"
    );

    const debitAtClaimBoundary = await debitTokens(db, {
      userId: uid,
      amount: 15,
      txType: "spend",
      refId: "wl1_debit_at_boundary",
      nowSec: claimLeaseExpiry,
    });
    assert.equal(debitAtClaimBoundary.ok, true, "debitTokens must succeed at exact claim lease expiry boundary (lease_until === nowSec)");
    assert.equal(debitAtClaimBoundary.balance, 195);

    // Test refundTransaction before and at claim lease boundary
    await setDeletionClaim(db, uid, claimLeaseExpiry + 500, 2, "wl1_claim_owner_2");
    await assert.rejects(
      () =>
        refundTransaction(db, {
          originalTxId: debitAtClaimBoundary.transaction.id,
          reason: "WL1 boundary refund test",
          nowSec: claimLeaseExpiry + 499,
        }),
      /LEDGER_MAINTENANCE_LOCKED/,
      "refundTransaction must be blocked 1s before claim lease expiry"
    );

    const refundAtBoundary = await refundTransaction(db, {
      originalTxId: debitAtClaimBoundary.transaction.id,
      reason: "WL1 boundary refund test",
      nowSec: claimLeaseExpiry + 500,
    });
    assert.equal(refundAtBoundary.ok, true, "refundTransaction must succeed at exact claim lease expiry boundary");
    assert.equal(refundAtBoundary.balance, 210);

    // 3. Tombstone cooldown_until boundary test on claimDailyCheckin and claimMissionReward
    // Set deleted_users.cooldown_until = nowSec + 86400 (24 hours in the future of real wall-clock unixepoch()).
    const cooldownExpiry = nowSec + 86400;
    await db.run(
      `INSERT INTO deleted_users (telegram_id, previous_inviter_id, deleted_at, cooldown_until)
       VALUES (:uid, NULL, :now, :cool)
       ON CONFLICT(telegram_id) DO UPDATE SET cooldown_until = excluded.cooldown_until`,
      { uid, now: nowSec, cool: cooldownExpiry }
    );

    await assert.rejects(
      () =>
        claimDailyCheckin(db, {
          userId: uid,
          dayDate: "2026-11-12",
          nowSec: cooldownExpiry - 1,
        }),
      /LEDGER_MAINTENANCE_LOCKED/,
      "claimDailyCheckin must be blocked 1s before tombstone cooldown expiry"
    );

    const checkinAtCooldownBoundary = await claimDailyCheckin(db, {
      userId: uid,
      dayDate: "2026-11-12",
      nowSec: cooldownExpiry,
    });
    assert.equal(checkinAtCooldownBoundary.ok, true, "claimDailyCheckin must succeed at exact tombstone cooldown boundary");

    await assert.rejects(
      () =>
        claimMissionReward(db, {
          userId: uid,
          missionId: "wl1_mission_1",
          rewardAmount: 20,
          dailyDate: "2026-11-12",
          nowSec: cooldownExpiry - 1,
        }),
      /LEDGER_MAINTENANCE_LOCKED/,
      "claimMissionReward must be blocked 1s before tombstone cooldown expiry"
    );

    const missionAtCooldownBoundary = await claimMissionReward(db, {
      userId: uid,
      missionId: "wl1_mission_1",
      rewardAmount: 20,
      dailyDate: "2026-11-12",
      nowSec: cooldownExpiry,
    });
    assert.equal(missionAtCooldownBoundary.ok, true, "claimMissionReward must succeed at exact tombstone cooldown boundary");
  });
});
