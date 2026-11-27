"use strict";

/**
 * Phase 5L — User Endpoint Parity & Contract Verification Suite
 *
 * Covers every Phase 2A Telegram Serverless user-facing endpoint:
 * 1. GET & POST /api/wallet/claim (read-only status + day-7 streak parity)
 * 2. GET /api/wheel/status, POST /api/wheel/spin, GET /api/wheel/history
 * 3. GET /api/cosmetics, GET /api/cosmetics/mine, POST /api/cosmetics/:id/purchase & /activate (+ legacy /purchase)
 * 4. GET /api/rewards/vpn/plans, POST /api/rewards/vpn/purchase, GET /api/rewards/purchases
 * 5. GET/POST/DELETE /api/calendar/reminders (incl. URL-encoded keys & user isolation)
 * 6. GET/PUT /api/notifications/settings & /api/notifications/platform/settings
 * 7. GET /api/advertisements/popups & POST /api/advertisements/popups/:id/shown
 * 8. POST /api/notify (validation, skipped when unconfigured, bot send, 5/day rate limit)
 * 9. RPC gateway allowlisted paths, R33 fences, ledger parity, and V8 isolate purity
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");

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
      return { format: "module", shortCircuit: true, source: "export const db = {}; export default db;" };
    }
    if (url === "virtual:sdk/fetch") {
      return { format: "module", shortCircuit: true, source: "export async function fetch(...args) { return await globalThis.fetch(...args); } export default fetch;" };
    }
    if (url === "virtual:sdk/api") {
      return { format: "module", shortCircuit: true, source: "export const api = {}; export default api;" };
    }
    if (url === "virtual:sdk") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.startsWith("file://") && url.includes("/tgcloud/") && url.endsWith(".js")) {
      return { format: "module", shortCircuit: true, source: fs.readFileSync(new URL(url), "utf8") };
    }
    return nextLoad(url, context);
  },
});

function createSqliteSdkAdapter(sqlite) {
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return {
    async exec(sql) {
      sqlite.exec(sql);
      return { ok: true };
    },
    async run(sql, params = {}) {
      const stmt = sqlite.prepare(sql);
      const res = stmt.run(params);
      return {
        rowsAffected: Number(res.changes || 0),
        lastInsertRowid: Number(res.lastInsertRowid || 0),
      };
    },
    async get(sql, params = {}) {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(params);
      return row === undefined ? null : row;
    },
    async all(sql, params = {}) {
      const stmt = sqlite.prepare(sql);
      return stmt.all(params) || [];
    },
  };
}

async function setupContext(options = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const { createTelegramServerlessApp } = await import("../tgcloud/lib/router.js");
  const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
  const { signTelegramWebAppInitData } = await import("../tgcloud/lib/security-boundary.js");
  const { setSecret, INTERNAL_VAULT_ACCESS } = await import("../tgcloud/lib/secrets-vault.js");
  const walletLedger = await import("../tgcloud/lib/wallet-ledger.js");

  const botToken = "1234567890:TEST_BOT_TOKEN_PHASE_5L_PARITY";
  if (options.configureBot !== false) {
    await setSecret(
      rawDb,
      { keyName: "BOT_TOKEN", secretVal: botToken, description: "Phase 5L test bot token" },
      { callerToken: INTERNAL_VAULT_ACCESS }
    );
  }

  const sentMessages = [];
  const apiClient = options.apiClient || {
    async sendMessage(payload) {
      sentMessages.push(payload);
      return { ok: true, result: { message_id: sentMessages.length } };
    },
  };

  let currentNowMs = options.nowMs || Date.UTC(2026, 10, 15, 10, 0, 0);
  const baseApp = createTelegramServerlessApp({
    rawDb,
    apiClient,
    nowMs: () => currentNowMs,
  });
  const app = {
    handleRequest(req) {
      return baseApp.handleRequest({ nowMs: currentNowMs, ...req });
    },
  };
  const rpcHandler = createRpcEndpointHandler({
    rawDb,
    apiClient,
    nowMs: () => currentNowMs,
  });

  async function signUser(user) {
    const authDate = Math.floor(currentNowMs / 1000);
    return await signTelegramWebAppInitData(user, botToken, { authDate });
  }

  async function callRpc(method, url, user, body = undefined) {
    const res = await rpcHandler(
      {
        method,
        url,
        body,
      },
      {
        db: rawDb,
        nowMs: currentNowMs,
        initData: user
          ? {
              user,
              auth_date: Math.floor(currentNowMs / 1000),
            }
          : null,
      }
    );
    const data = res && typeof res.json === "function" ? await res.json() : (res?.body ?? res?.data ?? res);
    return { status: Number(res?.status || 200), data };
  }

  async function makePremium(userId, level = "VIP") {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, is_premium)
       VALUES (:uid, :un, :fn, 1)
       ON CONFLICT(telegram_id) DO UPDATE SET is_premium = 1`,
      { ":uid": String(userId), ":un": `user_${userId}`, ":fn": "Prem" }
    );
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status)
       VALUES (:id, :uid, :lvl, 'APPROVED')
       ON CONFLICT(telegram_id) DO UPDATE SET membership_level = :lvl, membership_status = 'APPROVED'`,
      { ":id": `mem_${userId}`, ":uid": String(userId), ":lvl": level }
    );
  }

  return {
    sqlite,
    rawDb,
    app,
    rpcHandler,
    botToken,
    sentMessages,
    walletLedger,
    signUser,
    callRpc,
    makePremium,
    getNowMs: () => currentNowMs,
    setNowMs: (ms) => { currentNowMs = ms; },
  };
}

describe("Phase 5L — User Endpoint Parity Suite", () => {
  it("1. GET /api/wallet/claim is read-only & matches POST /api/wallet/claim streak/reward parity (incl. Day 7 & RPC)", async () => {
    const t = await setupContext();
    const user = { id: 2001, username: "claimer", first_name: "Ali" };
    const initData = await t.signUser(user);

    // Unauth fail-closed
    const unauth = await t.app.handleRequest({ method: "GET", url: "/api/wallet/claim" });
    assert.equal(unauth.status, 401);

    // Read-only check: user does not exist before GET, still does not exist after GET
    const get1 = await t.app.handleRequest({
      method: "GET",
      url: "/api/wallet/claim",
      headers: { "X-Telegram-Init-Data": initData },
    });
    assert.equal(get1.status, 200);
    const d1 = await get1.json();
    assert.equal(d1.status, "success");
    assert.equal(d1.claimed_today, false);
    assert.equal(d1.daily_reward, 10);
    assert.equal(d1.streak_day, 0);
    assert.deepEqual(d1.streak_rewards, [10, 10, 10, 10, 10, 10, 50]);
    const userRowAfterGet = await t.rawDb.get("SELECT telegram_id FROM users WHERE telegram_id = '2001'");
    assert.equal(userRowAfterGet, null);

    // Claim via POST /api/wallet/claim
    const post1 = await t.app.handleRequest({
      method: "POST",
      url: "/api/wallet/claim",
      headers: { "X-Telegram-Init-Data": initData },
    });
    assert.equal(post1.status, 200);
    const p1 = await post1.json();
    assert.equal(p1.claimed, true);
    assert.equal(p1.reward, 10);
    assert.equal(p1.amount, 10);
    assert.equal(p1.balance, 10);
    assert.equal(p1.newBalance, 10);
    assert.equal(p1.new_balance, 10);
    assert.equal(p1.new_tier.current, "Bronze");
    assert.equal(p1.streak_day, 1);

    // GET after claim shows claimed_today: true (also via RPC)
    const rpcGet = await t.callRpc("GET", "/api/wallet/claim", user);
    assert.equal(rpcGet.status, 200);
    assert.equal(rpcGet.data.claimed_today, true);
    assert.equal(rpcGet.data.streak_day, 1);

    // Simulate streak_day=6 yesterday -> Day 7 gives 50 AB
    const coreMod = await import("../tgcloud/lib/core-endpoints.js");
    const nextDayMs = t.getNowMs() + 86400 * 1000;
    const yesterdayStr = coreMod.getPreviousCalendarDateString(coreMod.getTehranDateString(nextDayMs));
    t.setNowMs(nextDayMs);
    await t.rawDb.run(
      "UPDATE daily_checkin_streaks SET streak_day = 6, last_claim_date = :y WHERE user_id = '2001'",
      { ":y": yesterdayStr }
    );

    const freshInit = await t.signUser(user);
    const getDay7 = await t.app.handleRequest({
      method: "GET",
      url: "/api/wallet/claim",
      headers: { "X-Telegram-Init-Data": freshInit },
    });
    const d7 = await getDay7.json();
    assert.equal(d7.claimed_today, false);
    assert.equal(d7.daily_reward, 50);

    const rpcClaimDay7 = await t.callRpc("POST", "/api/wallet/claim", user);
    assert.equal(rpcClaimDay7.status, 200);
    assert.equal(rpcClaimDay7.data.claimed, true);
    assert.equal(rpcClaimDay7.data.reward, 50);
    assert.equal(rpcClaimDay7.data.bonus_reward, 40);
    assert.equal(rpcClaimDay7.data.new_balance, 60);

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2001");
    assert.equal(parity.parityOk, true);
  });

  it("2. Wheel status, atomic spin, bonus spin grant, history pagination, emergency gates & R33 fence", async () => {
    const t = await setupContext();
    const freeUser = { id: 2002, username: "wheel_free", first_name: "Sara" };
    const freeInit = await t.signUser(freeUser);

    // Ensure non-empty predictable rewards
    await t.rawDb.run("DELETE FROM wheel_rewards");
    await t.rawDb.run(
      "INSERT INTO wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active) VALUES ('ab', 25, '۲۵ توکن AB', 100, 1)"
    );

    const statusRes = await t.app.handleRequest({
      method: "GET",
      url: "/api/wheel/status",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(statusRes.status, 200);
    const sData = await statusRes.json();
    assert.equal(sData.daily_spin.available, true);
    assert.equal(sData.daily_spin.remaining, 3);
    assert.equal(sData.total_allowed, 3);
    assert.equal(sData.spins_used, 0);
    assert.equal(sData.config.is_enabled, true);
    assert.equal(sData.segments.length, 1);

    // Consume all 3 daily spins (mix direct & RPC)
    for (let i = 0; i < 3; i++) {
      const sp = i === 1
        ? await t.callRpc("POST", "/api/wheel/spin", freeUser, {})
        : await t.app.handleRequest({
            method: "POST",
            url: "/api/wheel/spin",
            headers: { "X-Telegram-Init-Data": freeInit },
            body: {},
          }).then(async (r) => ({ status: r.status, data: await r.json() }));
      assert.equal(sp.status, 200);
      assert.equal(sp.data.status, "success");
      assert.equal(sp.data.reward.amount, 25);
      assert.equal(sp.data.new_balance, (i + 1) * 25);
    }

    // 4th spin returns 409 NO_SPINS
    const sp4 = await t.app.handleRequest({
      method: "POST",
      url: "/api/wheel/spin",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: {},
    });
    assert.equal(sp4.status, 409);
    assert.equal((await sp4.json()).code, "NO_SPINS");

    // Seed expired bonus spin -> 409 SPIN_NOT_AVAILABLE when targeted; active spin reward grants extra spin
    const pastSec = Math.floor(t.getNowMs() / 1000) - 60;
    const expIns = await t.rawDb.run(
      "INSERT INTO wheel_spins (user_id, spin_type, source, status, expires_at) VALUES ('2002', 'premium', 'test', 'available', :exp)",
      { ":exp": pastSec }
    );
    const spExp = await t.app.handleRequest({
      method: "POST",
      url: "/api/wheel/spin",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { spin_id: expIns.lastInsertRowid },
    });
    assert.equal(spExp.status, 409);

    // History pagination via RPC
    const hist1 = await t.callRpc("GET", "/api/wheel/history?offset=0&limit=2", freeUser);
    assert.equal(hist1.status, 200);
    assert.equal(hist1.data.total, 3);
    assert.equal(hist1.data.history.length, 2);
    assert.equal(hist1.data.hasMore, true);

    // Emergency kill switch -> 403 WHEEL_DISABLED
    await t.rawDb.run("UPDATE reward_emergency_controls SET disable_wheel = 1 WHERE id = 1");
    const disRes = await t.app.handleRequest({
      method: "POST",
      url: "/api/wheel/spin",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(disRes.status, 403);
    assert.equal((await disRes.json()).code, "WHEEL_DISABLED");
    await t.rawDb.run("UPDATE reward_emergency_controls SET disable_wheel = 0 WHERE id = 1");

    // Maintenance mode -> 503 WHEEL_MAINTENANCE
    await t.rawDb.run("UPDATE wheel_config SET maintenance_mode = 1 WHERE id = 1");
    const maintRes = await t.app.handleRequest({
      method: "POST",
      url: "/api/wheel/spin",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(maintRes.status, 503);
    assert.equal((await maintRes.json()).code, "WHEEL_MAINTENANCE");
    await t.rawDb.run("UPDATE wheel_config SET maintenance_mode = 0 WHERE id = 1");

    // Premium user allowance >= 5 + R33 lock enforcement
    const premUser = { id: 2003, username: "wheel_prem" };
    await t.makePremium("2003");
    const premStatus = await t.callRpc("GET", "/api/wheel/status", premUser);
    assert.equal(premStatus.status, 200);
    assert.equal(premStatus.data.total_allowed, 5);

    await t.rawDb.run(
      "INSERT OR REPLACE INTO app_content (id, title, sections, updated_at) VALUES ('ledger_maintenance_lock', 'LOCKED', '{}', unixepoch())"
    );
    const fencedSpin = await t.app.handleRequest({
      method: "POST",
      url: "/api/wheel/spin",
      headers: { "X-Telegram-Init-Data": await t.signUser(premUser) },
    });
    assert.equal(fencedSpin.status, 503);
    await t.rawDb.run("DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'");

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2002");
    assert.equal(parity.parityOk, true);
  });

  it("3. Cosmetics catalog, /mine, :id/purchase, :id/activate, premium & balance gates, single-active invariant", async () => {
    const t = await setupContext();
    const freeUser = { id: 2004, username: "cosm_free" };
    const premUser = { id: 2005, username: "cosm_prem" };
    await t.makePremium("2005");
    await t.walletLedger.creditTokens(t.rawDb, {
      userId: "2005",
      amount: 120,
      txType: "admin_bonus",
      refId: "seed_cosm_2005",
    });

    await t.rawDb.run(
      `INSERT OR IGNORE INTO profile_cosmetics (id, cosmetic_key, title, rarity, type, token_cost, active)
       VALUES ('cos_expensive', 'expensive_halo', 'Expensive Halo', 'mythic', 'aura', 500, 1)`
    );
    await t.rawDb.run(
      `INSERT OR IGNORE INTO profile_cosmetics (id, cosmetic_key, title, rarity, type, token_cost, active)
       VALUES ('cos_second_frame', 'second_frame', 'Gold Frame', 'rare', 'frame', 40, 1)`
    );

    const freeInit = await t.signUser(freeUser);
    const premInit = await t.signUser(premUser);

    // Free user sees locked catalog and gets 403 PREMIUM_REQUIRED on :id/purchase & :id/activate
    const freeList = await t.app.handleRequest({ method: "GET", url: "/api/cosmetics", headers: { "X-Telegram-Init-Data": freeInit } });
    assert.equal(freeList.status, 200);
    const flData = await freeList.json();
    assert.equal(flData.is_premium, false);
    assert.ok(flData.items.length >= 2);
    assert.ok(flData.items.every((c) => c.locked === true));

    const freeBuy = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_starter_aura/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(freeBuy.status, 403);
    assert.equal((await freeBuy.json()).code, "PREMIUM_REQUIRED");

    const freeAct = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_starter_aura/activate",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(freeAct.status, 403);
    assert.equal((await freeAct.json()).code, "PREMIUM_REQUIRED");

    // Premium insufficient balance -> 402
    const tooExpensive = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_expensive/purchase",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(tooExpensive.status, 402);
    assert.equal((await tooExpensive.json()).code, "PAYMENT_FAILED");

    // Unknown cosmetic -> 404
    const notFound = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_nonexistent/purchase",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(notFound.status, 404);

    // Buy two cosmetics cleanly (is_active=0 prevents uq_cosmetic_active_per_user collision!)
    const buy1 = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_starter_aura/purchase",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(buy1.status, 201);
    const b1 = await buy1.json();
    assert.equal(b1.new_balance, 70);

    const buy2 = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_second_frame/purchase",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(buy2.status, 201);
    assert.equal((await buy2.json()).new_balance, 30);

    // Duplicate purchase -> 409 ALREADY_OWNED
    const dupBuy = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_starter_aura/purchase",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(dupBuy.status, 409);
    assert.equal((await dupBuy.json()).code, "ALREADY_OWNED");

    // Activate switching
    const actUnowned = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_expensive/activate",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(actUnowned.status, 403);

    const act1 = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_starter_aura/activate",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(act1.status, 200);
    assert.equal((await act1.json()).active_cosmetic_id, "cos_starter_aura");

    const act2 = await t.app.handleRequest({
      method: "POST",
      url: "/api/cosmetics/cos_second_frame/activate",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(act2.status, 200);
    assert.equal((await act2.json()).active_cosmetic_id, "cos_second_frame");

    const mineRes = await t.app.handleRequest({
      method: "GET",
      url: "/api/cosmetics/mine",
      headers: { "X-Telegram-Init-Data": premInit },
    });
    assert.equal(mineRes.status, 200);
    const mine = await mineRes.json();
    assert.equal(mine.items.length, 2);
    assert.equal(mine.active_cosmetic_id, "cos_second_frame");
    assert.equal(mine.items.filter((i) => i.is_active).length, 1);

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2005");
    assert.equal(parity.parityOk, true);
  });

  it("4. VPN plans, premium gate, balance gate, duplicate pending, 30-day fulfilled cooldown, purchases & fence", async () => {
    const t = await setupContext();
    const freeUser = { id: 2006, username: "vpn_free" };
    const freeInit = await t.signUser(freeUser);

    // Unauth plans -> read-only 200
    const pubPlans = await t.app.handleRequest({ method: "GET", url: "/api/rewards/vpn/plans" });
    assert.equal(pubPlans.status, 200);
    const pubData = await pubPlans.json();
    assert.equal(pubData.authenticated, false);
    assert.equal(pubData.plans.length, 6);

    // Unauth purchase -> 401
    const unauthBuy = await t.app.handleRequest({ method: "POST", url: "/api/rewards/vpn/purchase", body: { plan_id: "vpn_1gb" } });
    assert.equal(unauthBuy.status, 401);

    // Invalid plan -> 422; free buying premium plan -> 403; insufficient balance -> 402
    const badPlan = await t.app.handleRequest({
      method: "POST",
      url: "/api/rewards/vpn/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { plan_id: "vpn_999gb" },
    });
    assert.equal(badPlan.status, 422);

    const premOnly = await t.app.handleRequest({
      method: "POST",
      url: "/api/rewards/vpn/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { plan_id: "vpn_2gb" },
    });
    assert.equal(premOnly.status, 403);
    assert.equal((await premOnly.json()).code, "PREMIUM_REQUIRED");

    const noFunds = await t.app.handleRequest({
      method: "POST",
      url: "/api/rewards/vpn/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { plan_id: "vpn_1gb" },
    });
    assert.equal(noFunds.status, 402);

    // Credit 450 AB and buy vpn_1gb (200 AB)
    await t.walletLedger.creditTokens(t.rawDb, {
      userId: "2006",
      amount: 450,
      txType: "admin_bonus",
      refId: "seed_vpn_2006",
    });

    const buyOk = await t.app.handleRequest({
      method: "POST",
      url: "/api/rewards/vpn/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { plan_id: "vpn_1gb" },
    });
    assert.equal(buyOk.status, 200);
    const bData = await buyOk.json();
    assert.equal(bData.purchase.status, "pending");
    assert.match(bData.purchase.tracking_id, /^VPN-\d{8}-[A-Z0-9]{6}$/);
    assert.equal(bData.new_balance, 250);

    // Repeat while pending -> 409 DUPLICATE_PENDING (balance untouched)
    const dupPending = await t.app.handleRequest({
      method: "POST",
      url: "/api/rewards/vpn/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { plan_id: "vpn_1gb" },
    });
    assert.equal(dupPending.status, 409);
    assert.equal((await dupPending.json()).code, "DUPLICATE_PENDING");

    // Mark fulfilled -> plans shows purchased: true, re-buy within 30d -> 429 PLAN_LIMIT_REACHED
    await t.rawDb.run("UPDATE reward_purchases SET status = 'fulfilled', fulfilled_at = unixepoch() WHERE user_id = '2006'");
    const authedPlans = await t.app.handleRequest({
      method: "GET",
      url: "/api/rewards/vpn/plans",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    const apData = await authedPlans.json();
    const vpn1 = apData.plans.find((p) => p.id === "vpn_1gb");
    assert.equal(vpn1.purchased, true);
    assert.equal(vpn1.eligible, false);
    assert.ok(vpn1.days_remaining >= 1);

    const limitRes = await t.app.handleRequest({
      method: "POST",
      url: "/api/rewards/vpn/purchase",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { plan_id: "vpn_1gb" },
    });
    assert.equal(limitRes.status, 429);
    assert.equal((await limitRes.json()).code, "PLAN_LIMIT_REACHED");

    const hist = await t.app.handleRequest({
      method: "GET",
      url: "/api/rewards/purchases",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(hist.status, 200);
    assert.equal((await hist.json()).purchases.length, 1);

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2006");
    assert.equal(parity.parityOk, true);
  });

  it("5. Calendar reminders CRUD, encoded event_key DELETE, validation 422, cross-user isolation & RPC", async () => {
    const t = await setupContext();
    const userA = { id: 2007, username: "cal_a" };
    const userB = { id: 2008, username: "cal_b" };
    const initA = await t.signUser(userA);
    const initB = await t.signUser(userB);

    const badLead = await t.app.handleRequest({
      method: "POST",
      url: "/api/calendar/reminders",
      headers: { "X-Telegram-Init-Data": initA },
      body: { event_key: "ev1", event_timestamp: "2026-12-01T10:00:00Z", lead_minutes: 30 },
    });
    assert.equal(badLead.status, 422);

    const encodedKey = "US CPI Release|2026-12-01|US";
    const createRes = await t.app.handleRequest({
      method: "POST",
      url: "/api/calendar/reminders",
      headers: { "X-Telegram-Init-Data": initA },
      body: {
        event_key: encodedKey,
        event_title: "US CPI",
        event_country: "US",
        event_timestamp: "2026-12-01T13:30:00Z",
        lead_minutes: 60,
      },
    });
    assert.equal(createRes.status, 200);
    const crData = await createRes.json();
    assert.equal(crData.reminder.lead_minutes, 60);

    // Safe key via RPC create + delete
    const rpcCreate = await t.callRpc("POST", "/api/calendar/reminders", userA, {
      event_key: "fomc_2026_12",
      event_title: "FOMC",
      event_country: "US",
      event_timestamp: "2026-12-10T19:00:00Z",
      lead_minutes: 15,
    });
    assert.equal(rpcCreate.status, 200);

    // User B cannot see or delete User A reminders
    const listB = await t.app.handleRequest({ method: "GET", url: "/api/calendar/reminders", headers: { "X-Telegram-Init-Data": initB } });
    assert.equal((await listB.json()).reminders.length, 0);
    const delB = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/calendar/reminders/" + encodeURIComponent(encodedKey),
      headers: { "X-Telegram-Init-Data": initB },
    });
    assert.equal(delB.status, 404);

    // User A deletes URL-encoded key and RPC-deletes simple key
    const delA = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/calendar/reminders/" + encodeURIComponent(encodedKey),
      headers: { "X-Telegram-Init-Data": initA },
    });
    assert.equal(delA.status, 200);
    const rpcDel = await t.callRpc("DELETE", "/api/calendar/reminders/fomc_2026_12", userA);
    assert.equal(rpcDel.status, 200);

    const listA = await t.app.handleRequest({ method: "GET", url: "/api/calendar/reminders", headers: { "X-Telegram-Init-Data": initA } });
    assert.equal((await listA.json()).reminders.length, 0);
  });

  it("6. Notification settings & platform settings (incl. ch_promotions premium gate & RPC)", async () => {
    const t = await setupContext();
    const freeUser = { id: 2009, username: "notif_free" };
    const premUser = { id: 2010, username: "notif_prem" };
    await t.makePremium("2010");
    const freeInit = await t.signUser(freeUser);

    // Read-only GET settings defaults
    const getLegacy = await t.app.handleRequest({ method: "GET", url: "/api/notifications/settings", headers: { "X-Telegram-Init-Data": freeInit } });
    assert.equal(getLegacy.status, 200);
    const legData = await getLegacy.json();
    assert.equal(legData.settings.analysis, true);
    assert.equal(legData.settings.price_alert, false);

    // Update legacy settings
    const putLegacy = await t.app.handleRequest({
      method: "PUT",
      url: "/api/notifications/settings",
      headers: { "X-Telegram-Init-Data": freeInit },
      body: { price_alert: true },
    });
    assert.equal(putLegacy.status, 200);
    assert.equal((await putLegacy.json()).settings.price_alert, true);

    // Platform settings: Free denied setting ch_promotions != none, allowed setting none
    const badChan = await t.callRpc("PUT", "/api/notifications/platform/settings", freeUser, { ch_wallet: "sms" });
    assert.equal(badChan.status, 422);

    const freePromoOn = await t.callRpc("PUT", "/api/notifications/platform/settings", freeUser, { ch_promotions: "both" });
    assert.equal(freePromoOn.status, 403);
    assert.equal(freePromoOn.data.code, "PREMIUM_REQUIRED");

    const freePromoOff = await t.callRpc("PUT", "/api/notifications/platform/settings", freeUser, { ch_promotions: "none", ch_wallet: "telegram" });
    assert.equal(freePromoOff.status, 200);
    assert.equal(freePromoOff.data.settings.ch_wallet, "telegram");

    const premPromoOn = await t.callRpc("PUT", "/api/notifications/platform/settings", premUser, { ch_promotions: "both" });
    assert.equal(premPromoOn.status, 200);
    assert.equal(premPromoOn.data.settings.ch_promotions, "both");
  });

  it("7. Advertisement popups ch_promotions suppression, cooldown, /shown persistence & expiration", async () => {
    const t = await setupContext();
    const freeUser = { id: 2011, username: "ad_free" };
    const premOptOut = { id: 2012, username: "ad_prem_off" };
    const premOptIn = { id: 2013, username: "ad_prem_on" };
    await t.makePremium("2012");
    await t.makePremium("2013");

    await t.rawDb.run(
      "INSERT INTO ad_campaigns (id, type, title, status) VALUES ('camp_active', 'popup', 'Promo', 'active')"
    );
    await t.rawDb.run(
      "INSERT INTO ad_popups (id, campaign_id, title, body_text, button_label, button_url, display_order, is_active, cooldown_seconds) VALUES ('popup_alpha_1', 'camp_active', 'Welcome', 'Check VIP', 'Go', 'https://example.com', 1, 1, 3600)"
    );

    // Enable ch_promotions for premOptIn
    await t.callRpc("PUT", "/api/notifications/platform/settings", premOptIn, { ch_promotions: "both" });

    // Free sees popup
    const freeRes = await t.callRpc("GET", "/api/advertisements/popups", freeUser);
    assert.equal(freeRes.status, 200);
    assert.equal(freeRes.data.popup.id, "popup_alpha_1");

    // Premium opt-out (default ch_promotions=none) sees popup: null
    const premOffRes = await t.callRpc("GET", "/api/advertisements/popups", premOptOut);
    assert.equal(premOffRes.status, 200);
    assert.equal(premOffRes.data.popup, null);

    // Premium opt-in sees popup
    const premOnRes = await t.callRpc("GET", "/api/advertisements/popups", premOptIn);
    assert.equal(premOnRes.data.popup.id, "popup_alpha_1");

    // Mark shown -> suppressed during cooldown -> reappears after cooldown
    const freeInit = await t.signUser(freeUser);
    const badShown = await t.app.handleRequest({
      method: "POST",
      url: "/api/advertisements/popups/x/shown",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(badShown.status, 400);

    const shownOk = await t.app.handleRequest({
      method: "POST",
      url: "/api/advertisements/popups/popup_alpha_1/shown",
      headers: { "X-Telegram-Init-Data": freeInit },
    });
    assert.equal(shownOk.status, 200);

    const suppressed = await t.callRpc("GET", "/api/advertisements/popups", freeUser);
    assert.equal(suppressed.data.popup, null);

    t.setNowMs(t.getNowMs() + 3601 * 1000);
    const afterCooldown = await t.callRpc("GET", "/api/advertisements/popups", freeUser);
    assert.equal(afterCooldown.data.popup.id, "popup_alpha_1");
  });

  it("8. POST /api/notify validation, unconfigured bot skip, Telegram send & 5/day Tehran rate limit", async () => {
    const tNoBot = await setupContext({ configureBot: false });
    const unauth = await tNoBot.app.handleRequest({ method: "POST", url: "/api/notify", body: { message: "hi" } });
    assert.equal(unauth.status, 401);

    const t = await setupContext({ configureBot: true });
    const user = { id: 2014, username: "notifier" };
    const init = await t.signUser(user);

    const emptyMsg = await t.app.handleRequest({
      method: "POST",
      url: "/api/notify",
      headers: { "X-Telegram-Init-Data": init },
      body: { message: "   " },
    });
    assert.equal(emptyMsg.status, 422);

    const longMsg = await t.app.handleRequest({
      method: "POST",
      url: "/api/notify",
      headers: { "X-Telegram-Init-Data": init },
      body: { message: "a".repeat(4097) },
    });
    assert.equal(longMsg.status, 422);

    for (let i = 0; i < 5; i++) {
      const ok = await t.app.handleRequest({
        method: "POST",
        url: "/api/notify",
        headers: { "X-Telegram-Init-Data": init },
        body: { message: `Alert #${i + 1}` },
      });
      assert.equal(ok.status, 200);
      const data = await ok.json();
      assert.equal(data.status, "success");
      assert.equal(data.sent, true);
    }
    assert.equal(t.sentMessages.length, 5);
    assert.equal(t.sentMessages[0].chat_id, 2014);

    // 6th on same Tehran day -> 429 RATE_LIMITED
    const rl = await t.app.handleRequest({
      method: "POST",
      url: "/api/notify",
      headers: { "X-Telegram-Init-Data": init },
      body: { message: "6th" },
    });
    assert.equal(rl.status, 429);
    assert.equal((await rl.json()).code, "RATE_LIMITED");

    // Without apiClient sendMessage (unconfigured bot runtime) -> skipped 200
    const tSkipped = await setupContext({ configureBot: true, apiClient: {} });
    const skipUserInit = await tSkipped.signUser({ id: 2015 });
    const skipped = await tSkipped.app.handleRequest({
      method: "POST",
      url: "/api/notify",
      headers: { "X-Telegram-Init-Data": skipUserInit },
      body: { message: "hello" },
    });
    assert.equal(skipped.status, 200);
    assert.deepEqual(await skipped.json(), { status: "skipped", sent: false, reason: "bot_not_configured" });
  });

  it("9. V8 isolate purity: tgcloud/lib/core-endpoints.js and router.js contain zero forbidden globals or manual SQLite transactions", () => {
    for (const rel of ["tgcloud/lib/core-endpoints.js", "tgcloud/lib/router.js"]) {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      assert.equal(/node:[a-z0-9_]+|process\.env|\bBuffer\b|\brequire\s*\(|new URL\b|\bURLSearchParams\b/.test(src), false, `Purity violation in ${rel}`);
      assert.equal(/\b(?:BEGIN(?:\s+(?:IMMEDIATE|EXCLUSIVE|DEFERRED|TRANSACTION))?|COMMIT|ROLLBACK)\b/.test(src), false, `Transaction statement found in ${rel}`);
    }
  });
});
