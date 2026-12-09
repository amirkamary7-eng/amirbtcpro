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
    assert.equal(d1.daily_reward, 1);
    assert.equal(d1.streak_day, 0);
    assert.deepEqual(d1.streak_rewards, [1, 3, 6, 10, 18, 30, 50]);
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
    assert.equal(p1.reward, 1);
    assert.equal(p1.amount, 1);
    assert.equal(p1.balance, 1);
    assert.equal(p1.newBalance, 1);
    assert.equal(p1.new_balance, 1);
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
    assert.equal(rpcClaimDay7.data.base_reward, 1);
    assert.equal(rpcClaimDay7.data.bonus_reward, 49);
    assert.equal(rpcClaimDay7.data.new_balance, 51);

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

  it("10. Complete Mini App RPC allowlist parity for cosmetics, VPN rewards, popup shown, notify, delete-all notifications & encoded calendar keys", async () => {
    const t = await setupContext({ configureBot: true });
    const premUser = { id: 2020, username: "rpc_all_prem", first_name: "Reza" };
    await t.makePremium("2020");
    await t.walletLedger.creditTokens(t.rawDb, {
      userId: "2020",
      amount: 600,
      txType: "admin_bonus",
      refId: "seed_rpc_2020",
    });

    await t.rawDb.run(
      "INSERT OR IGNORE INTO ad_campaigns (id, type, title, status) VALUES ('camp_rpc_1', 'popup', 'RPC Promo', 'active')"
    );
    await t.rawDb.run(
      "INSERT OR IGNORE INTO ad_popups (id, campaign_id, title, body_text, button_label, button_url, display_order, is_active, cooldown_seconds) VALUES ('popup_rpc_1', 'camp_rpc_1', 'Hi', 'Body', 'Go', 'https://example.com', 1, 1, 3600)"
    );
    await t.rawDb.run(
      "INSERT INTO notifications (id, user_id, type, title, message, read_status) VALUES ('501', '2020', 'system', 'N1', 'Hello 1', 0), ('502', '2020', 'system', 'N2', 'Hello 2', 0)"
    );

    // Cosmetics RPC parity: :id/purchase, :id/activate, /mine
    const cBuy = await t.callRpc("POST", "/api/cosmetics/cos_starter_aura/purchase", premUser, {});
    assert.equal(cBuy.status, 201);
    const cAct = await t.callRpc("POST", "/api/cosmetics/cos_starter_aura/activate", premUser, {});
    assert.equal(cAct.status, 200);
    assert.equal(cAct.data.active_cosmetic_id, "cos_starter_aura");
    const cMine = await t.callRpc("GET", "/api/cosmetics/mine", premUser);
    assert.equal(cMine.status, 200);
    assert.equal(cMine.data.items.length, 1);

    // VPN rewards RPC parity: /plans (unauth & authed), /purchase, /purchases
    const vpnPlansPub = await t.callRpc("GET", "/api/rewards/vpn/plans", null);
    assert.equal(vpnPlansPub.status, 200);
    assert.equal(vpnPlansPub.data.plans.length, 6);
    const vpnBuy = await t.callRpc("POST", "/api/rewards/vpn/purchase", premUser, { plan_id: "vpn_1gb" });
    assert.equal(vpnBuy.status, 200);
    assert.equal(vpnBuy.data.purchase.status, "pending");
    const vpnList = await t.callRpc("GET", "/api/rewards/purchases", premUser);
    assert.equal(vpnList.status, 200);
    assert.equal(vpnList.data.purchases.length, 1);

    // Advertisement popup /shown via RPC
    const popShown = await t.callRpc("POST", "/api/advertisements/popups/popup_rpc_1/shown", premUser, {});
    assert.equal(popShown.status, 200);

    // Direct notify via RPC
    const notifyRpc = await t.callRpc("POST", "/api/notify", premUser, { message: "RPC Telegram test" });
    assert.equal(notifyRpc.status, 200);
    assert.equal(notifyRpc.data.sent, true);
    assert.equal(t.sentMessages.length, 1);

    // Complex calendar reminder key via RPC (space, pipe, colon, dot)
    const complexKey = "US Non-Farm Payrolls|2026-11-27T13:30:00.000Z|USD";
    const calUpsert = await t.callRpc("POST", "/api/calendar/reminders", premUser, {
      event_key: complexKey,
      event_title: "NFP",
      event_country: "US",
      event_timestamp: "2026-11-27T13:30:00.000Z",
      lead_minutes: 15,
    });
    assert.equal(calUpsert.status, 200);
    const calDel = await t.callRpc("DELETE", "/api/calendar/reminders/" + encodeURIComponent(complexKey), premUser);
    assert.equal(calDel.status, 200);
    assert.equal(calDel.data.status, "success");

    // DELETE /api/notifications via RPC (delete all + soft-delete verification)
    const delAllRpc = await t.callRpc("DELETE", "/api/notifications", premUser);
    assert.equal(delAllRpc.status, 200);
    assert.equal(delAllRpc.data.status, "success");
    assert.equal(delAllRpc.data.deleted_count, 2);

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2020");
    assert.equal(parity.parityOk, true);
  });

  it("11. Encoded calendar reminder keys & RPC/Router path-traversal rejection", async () => {
    const t = await setupContext();
    const user = { id: 2021, username: "cal_sec" };
    const init = await t.signUser(user);

    const traversalPaths = [
      "/api/calendar/reminders/..",
      "/api/calendar/reminders/.",
      "/api/calendar/reminders/%2e%2e",
      "/api/calendar/reminders/foo%2fbar",
      "/api/calendar/reminders/foo%5cbar",
      "/api/calendar/reminders/foo%00bar",
      "/api/calendar/reminders/%252e%252e",
      "/api/calendar/reminders/seg1/seg2",
    ];
    for (const badPath of traversalPaths) {
      const rpcRes = await t.callRpc("DELETE", badPath, user);
      assert.ok(
        rpcRes.status === 400 || rpcRes.status === 404,
        `Expected 400/404 for RPC path ${badPath}, got ${rpcRes.status}`
      );
    }

    // Direct router also rejects multi-segment, standalone dot/dot-dot, and malformed percent encoding
    const malformedDirect = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/calendar/reminders/%ZZ",
      headers: { "X-Telegram-Init-Data": init },
    });
    assert.equal(malformedDirect.status, 400);
    assert.equal((await malformedDirect.json()).code, "INVALID_EVENT_KEY");

    const multiSegDirect = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/calendar/reminders/a/b",
      headers: { "X-Telegram-Init-Data": init },
    });
    assert.equal(multiSegDirect.status, 404);

    const dotDirect = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/calendar/reminders/.",
      headers: { "X-Telegram-Init-Data": init },
    });
    assert.equal(dotDirect.status, 400);
  });

  it("12. Frontend contracts: wheel premium_spins integer, notification preferences envelope, and soft-delete /api/notifications", async () => {
    const t = await setupContext();
    const userA = { id: 2022, username: "contract_a" };
    const userB = { id: 2023, username: "contract_b" };
    const initA = await t.signUser(userA);
    const initB = await t.signUser(userB);

    // 1) Wheel status returns integer premium_spins (0 initially, 1 after bonus spin granted)
    const ws0 = await t.callRpc("GET", "/api/wheel/status", userA);
    assert.equal(ws0.status, 200);
    assert.equal(Number.isInteger(ws0.data.premium_spins), true);
    assert.equal(ws0.data.premium_spins, 0);

    await t.rawDb.run(
      "INSERT INTO wheel_spins (user_id, spin_type, source, status) VALUES ('2022', 'premium', 'admin_grant', 'available')"
    );
    const ws1 = await t.callRpc("GET", "/api/wheel/status", userA);
    assert.equal(ws1.status, 200);
    assert.equal(Number.isInteger(ws1.data.premium_spins), true);
    assert.equal(ws1.data.premium_spins, 1);
    assert.equal(Array.isArray(ws1.data.bonus_spins), true);
    assert.equal(ws1.data.bonus_spins.length, 1);

    // 2) Notification settings supports { preferences } request & response contract
    const nsGet0 = await t.callRpc("GET", "/api/notifications/settings", userA);
    assert.equal(nsGet0.status, 200);
    assert.equal(nsGet0.data.preferences.analysis, true);
    assert.equal(nsGet0.data.preferences.price_alert, false);
    assert.deepEqual(nsGet0.data.preferences, nsGet0.data.settings);

    const nsBadPrefs = await t.callRpc("PUT", "/api/notifications/settings", userA, { preferences: "not-an-object" });
    assert.equal(nsBadPrefs.status, 422);
    const nsBadField = await t.callRpc("PUT", "/api/notifications/settings", userA, { preferences: { price_alert: "yes" } });
    assert.equal(nsBadField.status, 422);

    const nsPut = await t.callRpc("PUT", "/api/notifications/settings", userA, {
      preferences: { price_alert: true, calendar: true },
    });
    assert.equal(nsPut.status, 200);
    assert.equal(nsPut.data.preferences.price_alert, true);
    assert.equal(nsPut.data.preferences.calendar, true);
    assert.equal(nsPut.data.settings.price_alert, true);

    const nsGet1 = await t.callRpc("GET", "/api/notifications/settings", userA);
    assert.equal(nsGet1.data.preferences.price_alert, true);
    assert.equal(nsGet1.data.preferences.calendar, true);

    // 3) DELETE /api/notifications & DELETE /api/notifications/:id soft-delete, cross-user isolation, and R33 fence
    await t.rawDb.run(
      "INSERT INTO notifications (id, user_id, type, title, message, read_status) VALUES ('601', '2022', 'system', 'A1', 'Msg1', 0), ('602', '2022', 'system', 'A2', 'Msg2', 0), ('603', '2023', 'system', 'B1', 'MsgB', 0)"
    );

    // User A cannot delete User B's notification
    const crossDel = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/notifications/603",
      headers: { "X-Telegram-Init-Data": initA },
    });
    assert.equal(crossDel.status, 404);

    // Single soft-delete on User A
    const singleDel = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/notifications/601",
      headers: { "X-Telegram-Init-Data": initA },
    });
    assert.equal(singleDel.status, 200);
    const row601 = await t.rawDb.get("SELECT deleted_at FROM notifications WHERE id = '601'");
    assert.ok(row601 && row601.deleted_at !== null, "Single delete must soft-delete row");

    // Delete all remaining for User A -> deleted_count === 1 (only 602 left), User B untouched
    const delAll1 = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/notifications",
      headers: { "X-Telegram-Init-Data": initA },
    });
    assert.equal(delAll1.status, 200);
    assert.equal((await delAll1.json()).deleted_count, 1);

    const delAll2 = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/notifications",
      headers: { "X-Telegram-Init-Data": initA },
    });
    assert.equal(delAll2.status, 200);
    assert.equal((await delAll2.json()).deleted_count, 0);

    const listA = await (await t.app.handleRequest({ method: "GET", url: "/api/notifications", headers: { "X-Telegram-Init-Data": initA } })).json();
    assert.equal(listA.notifications.length, 0);
    assert.equal(listA.unread_count, 0);

    const listB = await (await t.app.handleRequest({ method: "GET", url: "/api/notifications", headers: { "X-Telegram-Init-Data": initB } })).json();
    assert.equal(listB.notifications.length, 1);

    // R33 maintenance lock blocks DELETE /api/notifications -> 503 NOTIFICATIONS_DELETE_FENCED
    await t.rawDb.run(
      "INSERT OR REPLACE INTO app_content (id, title, sections, updated_at) VALUES ('ledger_maintenance_lock', 'LOCKED', '{}', unixepoch())"
    );
    const delFenced = await t.app.handleRequest({
      method: "DELETE",
      url: "/api/notifications",
      headers: { "X-Telegram-Init-Data": initB },
    });
    assert.equal(delFenced.status, 503);
    assert.equal((await delFenced.json()).code, "NOTIFICATIONS_DELETE_FENCED");
    await t.rawDb.run("DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'");
  });

  it("13. Cosmetics concurrency race prevention, legacy /purchase premium gate, and retry-after-refund", async () => {
    const t = await setupContext();
    const freeUser = { id: 2024, username: "cosm_gate_free" };
    const premUser = { id: 2025, username: "cosm_race_prem" };
    await t.makePremium("2025");
    await t.walletLedger.creditTokens(t.rawDb, {
      userId: "2025",
      amount: 200,
      txType: "admin_bonus",
      refId: "seed_cosm_2025",
    });

    // Legacy POST /api/cosmetics/purchase must reject active Free user with 403 PREMIUM_REQUIRED
    const freeLegacyBuy = await t.callRpc("POST", "/api/cosmetics/purchase", freeUser, { cosmetic_id: "cos_starter_aura" });
    assert.equal(freeLegacyBuy.status, 403);
    assert.equal(freeLegacyBuy.data.code, "PREMIUM_REQUIRED");

    // Concurrent race simulation on :id/purchase: inject a pause/conflict so twin A sees ownership fail AFTER twin B owns it
    // Specifically: wrap rawDb so when user 2025 runs the second cosmetic_buy attempt's ownership insert fails AFTER twin succeeds
    let interceptOwnershipInsert = false;
    let firstSawDebit = false;
    const baseRun = t.rawDb.run.bind(t.rawDb);
    t.rawDb.run = async (sql, params = {}) => {
      if (interceptOwnershipInsert && sql.includes("INSERT INTO user_cosmetic_ownership") && params[":uid"] === "2025" && !firstSawDebit) {
        firstSawDebit = true;
        // Twin B sneaks in and wins ownership with the same item before Twin A finishes INSERT!
        await baseRun(
          "INSERT INTO user_cosmetic_ownership (id, user_id, cosmetic_id, tokens_spent, is_active, purchased_at, created_at, updated_at) VALUES (:oid, :uid, :cid, :cost, 0, unixepoch(), unixepoch(), unixepoch())",
          { ":oid": params[":oid"], ":uid": params[":uid"], ":cid": params[":cid"], ":cost": params[":cost"] }
        );
      }
      return await baseRun(sql, params);
    };

    interceptOwnershipInsert = true;
    const raceRes = await t.callRpc("POST", "/api/cosmetics/cos_starter_aura/purchase", premUser, {});
    interceptOwnershipInsert = false;
    assert.equal(raceRes.status, 409);
    assert.equal(raceRes.data.code, "ALREADY_OWNED");

    // CRITICAL: Balance MUST have been debited 50 AB (200 -> 150) — ZERO free cosmetic refund!
    const balAfterRace = await t.walletLedger.getBalance(t.rawDb, "2025");
    assert.equal(balAfterRace.balance, 150, "Concurrent loser MUST NOT refund when postExisting ownership exists");

    // Retry-after-refund for cosmetics: add a second cosmetic, simulate fenced ownership failure -> auto-refunded -> retry succeeds
    await t.rawDb.run(
      "INSERT OR IGNORE INTO profile_cosmetics (id, cosmetic_key, title, rarity, type, token_cost, active) VALUES ('cos_retry_test', 'retry_aura', 'Retry Aura', 'rare', 'aura', 40, 1)"
    );
    let forceOwnershipZeroRows = true;
    t.rawDb.run = async (sql, params = {}) => {
      if (forceOwnershipZeroRows && sql.includes("INSERT INTO user_cosmetic_ownership") && params[":cid"] === "cos_retry_test") {
        forceOwnershipZeroRows = false;
        return { rowsAffected: 0, lastInsertRowid: 0 };
      }
      return await baseRun(sql, params);
    };
    const failedBuy = await t.callRpc("POST", "/api/cosmetics/cos_retry_test/purchase", premUser, {});
    t.rawDb.run = baseRun;
    assert.equal(failedBuy.status, 503);
    assert.equal(failedBuy.data.code, "COSMETIC_OWNERSHIP_FENCED");

    // Balance restored to 150 after refund
    assert.equal((await t.walletLedger.getBalance(t.rawDb, "2025")).balance, 150);

    // Retry same cosmetic via legacy /api/cosmetics/purchase (Premium user): uses :r1 ref_id, charges 40, succeeds!
    const retryBuy = await t.callRpc("POST", "/api/cosmetics/purchase", premUser, { cosmetic_id: "cos_retry_test" });
    assert.equal(retryBuy.status, 200);
    assert.equal(retryBuy.data.already_owned, false);
    assert.equal(retryBuy.data.new_balance, 110);

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2025");
    assert.equal(parity.parityOk, true);
  });

  it("14. VPN retry-after-refund and retry-after-admin-cancel on same Tehran day without DUPLICATE_PENDING trap", async () => {
    const t = await setupContext();
    const user = { id: 2026, username: "vpn_retry" };
    await t.walletLedger.creditTokens(t.rawDb, {
      userId: "2026",
      amount: 500,
      txType: "admin_bonus",
      refId: "seed_vpn_2026",
    });

    // Failure A: reward_purchases INSERT returns 0 rows (fenced) -> refunded -> retry on SAME day succeeds!
    const baseRun = t.rawDb.run.bind(t.rawDb);
    let failNextVpnInsert = true;
    t.rawDb.run = async (sql, params = {}) => {
      if (failNextVpnInsert && sql.includes("INSERT INTO reward_purchases") && params[":uid"] === "2026") {
        failNextVpnInsert = false;
        return { rowsAffected: 0, lastInsertRowid: 0 };
      }
      return await baseRun(sql, params);
    };
    const fencedVpn = await t.callRpc("POST", "/api/rewards/vpn/purchase", user, { plan_id: "vpn_1gb" });
    t.rawDb.run = baseRun;
    assert.equal(fencedVpn.status, 503);
    assert.equal(fencedVpn.data.code, "VPN_PURCHASE_FENCED");
    assert.equal((await t.walletLedger.getBalance(t.rawDb, "2026")).balance, 500);

    // Retry succeeds on same Tehran day (uses :r1)
    const retryVpn1 = await t.callRpc("POST", "/api/rewards/vpn/purchase", user, { plan_id: "vpn_1gb" });
    assert.equal(retryVpn1.status, 200);
    assert.equal(retryVpn1.data.new_balance, 300);

    // While pending, duplicate attempt still returns 409 DUPLICATE_PENDING
    const dupWhilePending = await t.callRpc("POST", "/api/rewards/vpn/purchase", user, { plan_id: "vpn_1gb" });
    assert.equal(dupWhilePending.status, 409);
    assert.equal(dupWhilePending.data.code, "DUPLICATE_PENDING");

    // Admin cancels & refunds that purchase -> retry on SAME day succeeds (uses :r2)
    await t.rawDb.run("UPDATE reward_purchases SET status = 'cancelled' WHERE id = :id", { ":id": retryVpn1.data.purchase.id });
    await t.walletLedger.refundTransaction(t.rawDb, {
      originalRefId: retryVpn1.data.purchase.tx_ref_id,
      refId: `${retryVpn1.data.purchase.tx_ref_id}_refund`,
      reason: "Admin cancelled",
    });
    assert.equal((await t.walletLedger.getBalance(t.rawDb, "2026")).balance, 500);

    const retryAfterCancel = await t.callRpc("POST", "/api/rewards/vpn/purchase", user, { plan_id: "vpn_1gb" });
    assert.equal(retryAfterCancel.status, 200);
    assert.equal(retryAfterCancel.data.new_balance, 300);

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2026");
    assert.equal(parity.parityOk, true);
  });

  it("15. Wheel mid-spin maintenance lock recovery and expired daily spin quota consistency", async () => {
    const t = await setupContext();
    const user = { id: 2027, username: "wheel_recover" };
    await t.rawDb.run("DELETE FROM wheel_rewards");
    await t.rawDb.run(
      "INSERT INTO wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active) VALUES ('ab', 30, '۳۰ توکن AB', 100, 1)"
    );

    // Seed 1 expired 'available' daily row for today + 1 valid pre-existing available daily row
    const coreMod = await import("../tgcloud/lib/core-endpoints.js");
    const todayStr = coreMod.getTehranDateString(t.getNowMs());
    const nowSec = Math.floor(t.getNowMs() / 1000);
    await t.rawDb.run(
      "INSERT INTO wheel_spins (user_id, spin_type, source, status, spin_date, expires_at, created_at) VALUES ('2027', 'daily', 'seed', 'available', :dt, :exp, :now)",
      { ":dt": todayStr, ":exp": nowSec - 60, ":now": nowSec - 120 }
    );
    const validPre = await t.rawDb.run(
      "INSERT INTO wheel_spins (user_id, spin_type, source, status, spin_date, expires_at, created_at) VALUES ('2027', 'daily', 'seed', 'available', :dt, :exp, :now)",
      { ":dt": todayStr, ":exp": nowSec + 3600, ":now": nowSec - 60 }
    );

    // Quota check: status reports 3 daily remaining (expired row ignored)
    const status0 = await t.callRpc("GET", "/api/wheel/status", user);
    assert.equal(status0.status, 200);
    assert.equal(status0.data.daily_spin.remaining, 3);

    // Simulate maintenance lock activating mid-spin right after wheel_history insert (before creditTokens completes)
    const baseRun = t.rawDb.run.bind(t.rawDb);
    let injectMidSpinLock = true;
    t.rawDb.run = async (sql, params = {}) => {
      const res = await baseRun(sql, params);
      if (injectMidSpinLock && sql.includes("INSERT INTO wheel_history") && params[":uid"] === "2027") {
        injectMidSpinLock = false;
        await baseRun(
          "INSERT OR REPLACE INTO app_content (id, title, sections, updated_at) VALUES ('ledger_maintenance_lock', 'LOCKED', '{}', :now)",
          { ":now": nowSec }
        );
      }
      return res;
    };
    const failedSpin = await t.callRpc("POST", "/api/wheel/spin", user, {});
    t.rawDb.run = baseRun;
    assert.equal(failedSpin.status, 503);
    assert.equal(failedSpin.data.code, "WHEEL_SPIN_FENCED");

    // Pre-existing valid spin MUST be restored to 'available' and zero phantom wheel_history/balance left behind!
    const preAfter = await t.rawDb.get("SELECT status, used_at FROM wheel_spins WHERE id = :id", { ":id": validPre.lastInsertRowid });
    assert.equal(preAfter.status, "available");
    assert.equal(preAfter.used_at, null);
    const histAfterFail = await t.rawDb.get("SELECT COUNT(*) AS cnt FROM wheel_history WHERE user_id = '2027'");
    assert.equal(Number(histAfterFail.cnt), 0);
    assert.equal((await t.walletLedger.getBalance(t.rawDb, "2027")).balance, 0);

    // Clear maintenance lock -> user completes all 3 spins (1 pre-existing + 2 lazy-allocated; expired daily row doesn't block 3rd!)
    await t.rawDb.run("DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'");
    for (let i = 0; i < 3; i++) {
      const okSpin = await t.callRpc("POST", "/api/wheel/spin", user, {});
      assert.equal(okSpin.status, 200, `Spin #${i + 1} should succeed`);
    }
    const noSpins = await t.callRpc("POST", "/api/wheel/spin", user, {});
    assert.equal(noSpins.status, 409);
    assert.equal(noSpins.data.code, "NO_SPINS");

    const parity = await t.walletLedger.verifyUserLedgerParity(t.rawDb, "2027");
    assert.equal(parity.parityOk, true);
    assert.equal(parity.balanceTable.balance, 90);
    assert.equal(parity.ledgerAggregate.ledgerSum, 90);

    // Also verify consumedViaInsert=true rollback (lazy-allocated daily spin deleted cleanly on mid-spin lock)
    const userLazy = { id: 2029, username: "wheel_lazy_recover" };
    let injectLazyLock = true;
    t.rawDb.run = async (sql, params = {}) => {
      const res = await baseRun(sql, params);
      if (injectLazyLock && sql.includes("INSERT INTO wheel_history") && params[":uid"] === "2029") {
        injectLazyLock = false;
        await baseRun(
          "INSERT OR REPLACE INTO app_content (id, title, sections, updated_at) VALUES ('ledger_maintenance_lock', 'LOCKED', '{}', :now)",
          { ":now": nowSec }
        );
      }
      return res;
    };
    const lazyFail = await t.callRpc("POST", "/api/wheel/spin", userLazy, {});
    t.rawDb.run = baseRun;
    assert.equal(lazyFail.status, 503);
    assert.equal(lazyFail.data.code, "WHEEL_SPIN_FENCED");
    const lazyRowsAfterFail = await t.rawDb.get("SELECT COUNT(*) AS cnt FROM wheel_spins WHERE user_id = '2029'");
    assert.equal(Number(lazyRowsAfterFail.cnt), 0, "Lazy-inserted daily spin must be deleted on rollback");
    await t.rawDb.run("DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'");
    for (let i = 0; i < 3; i++) {
      const sp = await t.callRpc("POST", "/api/wheel/spin", userLazy, {});
      assert.equal(sp.status, 200);
    }
  });

  it("16. Daily claim propagates injected ctx nowSec clock to wallet-ledger maintenance lease fences", async () => {
    // Use injected clock far in the future (2035) so Date.now() < expires_at while ctx nowSec >= expires_at
    const futureMs = Date.UTC(2035, 4, 10, 10, 0, 0);
    const futureSec = Math.floor(futureMs / 1000);
    const t = await setupContext({ nowMs: futureMs });
    const user = { id: 2028, username: "clock_claim" };

    // Bootstrap user first
    await t.callRpc("GET", "/api/users/me", user);

    // Expired maintenance lease according to injected futureSec (expires_at === futureSec <= futureSec, even though > real Date.now()!)
    await t.rawDb.run(
      "INSERT OR REPLACE INTO app_content (id, title, sections, updated_at) VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, :now)",
      { ":sec": JSON.stringify({ expires_at: futureSec }), ":now": futureSec - 120 }
    );
    const claimExpiredLease = await t.callRpc("POST", "/api/wallet/claim", user, {});
    assert.equal(claimExpiredLease.status, 200);
    assert.equal(claimExpiredLease.data.claimed, true);
    assert.equal(claimExpiredLease.data.new_balance, 1);

    // Advance 1 day with active non-expired lease (expires_at = nextDaySec + 60) -> claim blocked
    const nextDayMs = futureMs + 86400 * 1000;
    const nextDaySec = Math.floor(nextDayMs / 1000);
    t.setNowMs(nextDayMs);
    await t.rawDb.run(
      "INSERT OR REPLACE INTO app_content (id, title, sections, updated_at) VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, :now)",
      { ":sec": JSON.stringify({ expires_at: nextDaySec + 60 }), ":now": nextDaySec }
    );
    const claimBlocked = await t.callRpc("POST", "/api/wallet/claim", user, {});
    assert.equal(claimBlocked.status, 500);
    assert.equal((await t.walletLedger.getBalance(t.rawDb, "2028")).balance, 1);
  });
});
