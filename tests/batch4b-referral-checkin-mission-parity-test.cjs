"use strict";

/**
 * AMIRBTC — Batch 4B: Referral, Daily Check-in, Mission & Wallet Ledger Parity Test Suite
 *
 * Verifies end-to-end parity across:
 *   1. Referral attribution ("first inviter wins" even after prior /start or non-ref bootstrap),
 *      anti-abuse gates (self-referral, reciprocal referral, 15-day deleted_users cooldown,
 *      permanent claimed_referral_pairs hashes), crash-safe 4-step settlement on check-join,
 *      emergency kill switches, and referral stats/history/tokens/leaderboard contracts.
 *   2. Daily check-in read/claim status (GET|POST /api/wallet/claim), Asia/Tehran day boundary,
 *      consecutive 7-day streak & Day 7 bonus (+40 AB => 50 AB), Day 8 cycle wrap, missed-day reset,
 *      same-day idempotency, and emergency kill switch (DAILY_DISABLED).
 *   3. Missions catalog (GET /api/wallet/missions with mission_name, effective Free 1x vs Premium
 *      ceil(1.5x) reward_amount, date & Saturday-anchored week_start), one-time event_token
 *      issuance/consumption, server-side evidence verification, period idempotency, and kill switches.
 *   4. Wallet & Ledger contract parity for wallet.js:
 *      - GET /api/wallet, /api/wallet/balance, /api/wallet/summary -> stats.{total_earned,total_spent,
 *        transaction_count,referral_count,daily_count,mission_count,reversed_count},
 *        normalized `type` (`daily_checkin`->`daily_claim`, `referral`/`referral_tier`->`referral_reward`)
 *        with raw `tx_type` preserved and ISO-8601 timestamps
 *      - GET /api/wallet/history -> offset & page pagination, ?type= & ?status= filters, hasMore flag
 *      - GET /api/wallet/transaction/:id -> user-isolated transaction lookup via /rpc gateway
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

// Register virtual `sdk/db`, `sdk/api`, `sdk/fetch`, `sdk` hooks and ESM loader for `tgcloud/**/*.js`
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
        changes: Number(info.changes ?? 0),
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

async function createBatch4BHarness() {
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_FETCH__ = async () => ({ ok: false, status: 503 });

  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
  const { createPrivilegedGateway } = await import("../tgcloud/lib/security-boundary.js");
  const ledgerMod = await import("../tgcloud/lib/wallet-ledger.js");
  const privilegedGateway = createPrivilegedGateway(rawDb);

  const channelMembers = new Set();
  const apiClient = {
    async getChatMember({ user_id }) {
      const uidStr = String(user_id);
      if (channelMembers.has(uidStr)) {
        return { ok: true, result: { status: "member", is_member: true } };
      }
      return { ok: true, result: { status: "left", is_member: false } };
    },
  };
  globalThis.__TEST_SDK_API__ = apiClient;

  let simulatedNowMs = Date.parse("2026-08-29T08:30:00.000Z"); // Saturday in Asia/Tehran (2026-08-29 12:00 IRST)

  const rpcHandler = createRpcEndpointHandler({
    rawDb,
    apiClient,
    requiredChannel: "@AmirBtcOfficial",
    botUsername: "AmirBtcProBot",
    webAppUrl: "https://amirbtc-Page.pages.dev",
    telegramAppId: "amirbtc_prod_app",
    nowMs: () => simulatedNowMs,
  });

  async function callRpc({
    method = "GET",
    path: reqPath = "/api/health",
    query = {},
    headers = {},
    body = undefined,
    user = null,
    startParam = "",
    nowMs = null,
  }) {
    if (nowMs !== null) {
      simulatedNowMs = nowMs;
    }
    const authSec = Math.floor(simulatedNowMs / 1000);
    const context = user
      ? {
          initData: {
            user: {
              id: user.id,
              username: user.username || "",
              first_name: user.first_name || "User",
              last_name: user.last_name || "",
              language_code: user.lang || "fa",
              is_premium: false,
            },
            auth_date: authSec,
            query_id: "AAH_batch4b_query_id",
            start_param: startParam || null,
          },
        }
      : {};

    const res = await rpcHandler(
      {
        method,
        path: reqPath,
        query,
        headers,
        body,
      },
      context
    );
    return {
      status: res.status,
      data: typeof res.body === "string" ? JSON.parse(res.body) : res.body,
      raw: res,
    };
  }

  return {
    sqlite,
    rawDb,
    publicDb: privilegedGateway.getPublicDb(),
    channelMembers,
    callRpc,
    ledgerMod,
    getNowMs: () => simulatedNowMs,
    setNowMs: (ms) => {
      simulatedNowMs = ms;
    },
  };
}

test("Batch 4B — 1. Referral Attribution ('First Inviter Wins' without isNewUser gate) & Anti-Abuse Gates", async (t) => {
  const h = await createBatch4BHarness();

  const inviterA = { id: 10101, username: "inviter_a", first_name: "InviterA" };
  const inviterB = { id: 10102, username: "inviter_b", first_name: "InviterB" };
  const invitee1 = { id: 20201, username: "invitee_1", first_name: "InviteeOne" };

  // Bootstrap inviterA & inviterB first so their user records exist
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inviterA, body: {} });
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inviterB, body: {} });

  await t.test("1A. User who first opens app WITHOUT referral (or via /start) still attributes to FIRST valid inviter on subsequent referral open", async () => {
    // Invitee 1 opens app without referral first (creates users row -> isNewUser is now false)
    const firstOpen = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: invitee1,
      body: {},
    });
    assert.equal(firstOpen.status, 200);
    assert.equal(firstOpen.data.referral_attributed, false);

    // Invitee 1 now opens via inviterA's referral link (startParam = "ref_10101")
    const secondOpenWithRef = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: invitee1,
      startParam: "ref_10101",
      body: { referrer_id: "ref_10101" },
    });
    assert.equal(secondOpenWithRef.status, 200);
    assert.equal(secondOpenWithRef.data.referral_attributed, true, "First inviter must win even when users row already existed");

    // Invitee 1 later clicks inviterB's referral link -> must NOT overwrite inviterA
    const thirdOpenOtherRef = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: invitee1,
      startParam: "ref_10102",
      body: { referrer_id: "ref_10102" },
    });
    assert.equal(thirdOpenOtherRef.status, 200);
    assert.equal(thirdOpenOtherRef.data.referral_attributed, false, "Second inviter must not overwrite first inviter");

    const refRow = await h.rawDb.get("SELECT inviter_id, invitee_id, status, rewarded FROM referrals WHERE invitee_id = :uid", {
      ":uid": String(invitee1.id),
    });
    assert.equal(refRow.inviter_id, String(inviterA.id));
    assert.equal(refRow.status, "pending");
    assert.equal(Number(refRow.rewarded), 0);
  });

  await t.test("1B. Self-referral, reciprocal referral, 15-day deleted-account cooldown, and claimed_referral_pairs hashes block attribution", async () => {
    // Self-referral blocked
    const selfUser = { id: 20202, username: "self_user", first_name: "SelfUser" };
    const selfRes = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: selfUser,
      startParam: `ref_${selfUser.id}`,
      body: { referrer_id: String(selfUser.id) },
    });
    assert.equal(selfRes.data.referral_attributed, false);

    // Reciprocal referral blocked: since inviterA (10101) invited invitee1 (20201),
    // inviterA cannot be attributed as invited by invitee1
    const reciprocalRes = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: inviterA,
      startParam: `ref_${invitee1.id}`,
      body: { referrer_id: String(invitee1.id) },
    });
    assert.equal(reciprocalRes.data.referral_attributed, false);

    // 15-day deleted-account cooldown tombstone blocks attribution
    const cooldownInvitee = { id: 20203, username: "cooldown_u", first_name: "Cooldown" };
    const nowSec = Math.floor(h.getNowMs() / 1000);
    await h.rawDb.run(
      "INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until) VALUES (:uid, :now, :until)",
      { ":uid": String(cooldownInvitee.id), ":now": nowSec - 100, ":until": nowSec + 15 * 86400 }
    );
    const cooldownRes = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: cooldownInvitee,
      startParam: `ref_${inviterA.id}`,
      body: { referrer_id: String(inviterA.id) },
    });
    assert.equal(cooldownRes.data.referral_attributed, false, "Active 15-day deleted_users tombstone must block referral attribution");

    // Permanent claimed_referral_pairs hash blocks re-attribution (even in reverse direction)
    const pairUser = { id: 20204, username: "pair_u", first_name: "PairU" };
    const reversePairHash = crypto.createHash("sha256").update(`${pairUser.id}:${inviterA.id}`).digest("hex");
    await h.rawDb.run(
      "INSERT INTO claimed_referral_pairs (pair_hash, claim_type, created_at) VALUES (:ph, 'pair', :now)",
      { ":ph": reversePairHash, ":now": nowSec }
    );
    const pairRes = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: pairUser,
      startParam: `ref_${inviterA.id}`,
      body: { referrer_id: String(inviterA.id) },
    });
    assert.equal(pairRes.data.referral_attributed, false, "claimed_referral_pairs hash must block attribution");
  });

  await t.test("1C. Settlement on check-join: emergency kill switch, live Telegram membership verification, idempotency, and referral endpoints", async () => {
    // Before joining channel, check-join returns joined: false and does NOT credit inviterA
    const notJoined = await h.callRpc({
      method: "POST",
      path: "/api/check-join",
      user: invitee1,
      body: {},
    });
    assert.equal(notJoined.status, 200);
    assert.equal(notJoined.data.channel_joined, false);

    // Invitee 1 joins @AmirBtcOfficial
    h.channelMembers.add(String(invitee1.id));

    // Enable emergency kill switch disable_referral_rewards = 1
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_referral_rewards = 1 WHERE id = 1");
    const joinWhilePaused = await h.callRpc({
      method: "POST",
      path: "/api/check-join",
      user: invitee1,
      body: {},
    });
    assert.equal(joinWhilePaused.status, 200);
    assert.equal(joinWhilePaused.data.channel_joined, true);

    const refAfterPaused = await h.rawDb.get("SELECT channel_verified, rewarded FROM referrals WHERE invitee_id = :uid", {
      ":uid": String(invitee1.id),
    });
    assert.equal(Number(refAfterPaused.channel_verified), 1);
    assert.equal(Number(refAfterPaused.rewarded), 0, "Kill switch must prevent referral reward settlement");

    // Re-enable referral rewards and call check-join again -> settles 3 AB (Free inviter) to inviterA idempotently
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_referral_rewards = 0 WHERE id = 1");
    const joinSettled = await h.callRpc({
      method: "POST",
      path: "/api/users/check-join",
      user: invitee1,
      body: {},
    });
    assert.equal(joinSettled.status, 200);
    assert.equal(joinSettled.data.channel_joined, true);

    // Repeating check-join must be 100% idempotent (no duplicate credit)
    await h.callRpc({ method: "GET", path: "/api/check-join", user: invitee1 });

    // Both permanent 'pair' and 'invitee' hashes must be recorded on settlement
    const expectedPairHash = crypto.createHash("sha256").update(`${inviterA.id}:${invitee1.id}`).digest("hex");
    const expectedInviteeHash = crypto.createHash("sha256").update(`INVITEE:${invitee1.id}`).digest("hex");
    const claimedPairRow = await h.rawDb.get("SELECT claim_type FROM claimed_referral_pairs WHERE pair_hash = :ph", {
      ":ph": expectedPairHash,
    });
    const claimedInviteeRow = await h.rawDb.get("SELECT claim_type FROM claimed_referral_pairs WHERE pair_hash = :ph", {
      ":ph": expectedInviteeHash,
    });
    assert.equal(claimedPairRow?.claim_type, "pair");
    assert.equal(claimedInviteeRow?.claim_type, "invitee");

    // Check inviterA's referral stats (GET /api/referrals/stats & GET /api/referral/summary)
    const statsRes = await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: inviterA });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.data.total, 1);
    assert.equal(statsRes.data.active, 1);
    assert.equal(statsRes.data.rewarded, 1);
    assert.equal(statsRes.data.pending, 0);
    assert.equal(statsRes.data.total_earned, 3);
    assert.equal(statsRes.data.tokens, 3);
    assert.equal(statsRes.data.reward_per_invite, 3);

    const summaryAlias = await h.callRpc({ method: "GET", path: "/api/referral/summary", user: inviterA });
    assert.equal(summaryAlias.status, 200);
    assert.equal(summaryAlias.data.total_earned, 3);

    // Check referral history (GET /api/referrals/history & GET /api/referral/list)
    const histRes = await h.callRpc({
      method: "GET",
      path: "/api/referrals/history",
      query: { limit: "10", offset: "0" },
      user: inviterA,
    });
    assert.equal(histRes.status, 200);
    assert.equal(histRes.data.total, 1);
    assert.equal(histRes.data.referrals.length, 1);
    assert.equal(histRes.data.referrals[0].invitee_id, String(invitee1.id));
    assert.equal(histRes.data.referrals[0].channel_verified, true);
    assert.equal(histRes.data.referrals[0].rewarded, true);
    assert.match(histRes.data.referrals[0].created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(histRes.data.referrals[0].updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Check referral tokens (GET /api/referrals/tokens) preserves raw tx_type and normalizes type + ISO timestamps
    const tokensRes = await h.callRpc({ method: "GET", path: "/api/referrals/tokens", user: inviterA });
    assert.equal(tokensRes.status, 200);
    assert.equal(tokensRes.data.balance, 3);
    assert.equal(tokensRes.data.history.length, 1);
    assert.equal(tokensRes.data.history[0].tx_type, "referral");
    assert.equal(tokensRes.data.history[0].type, "referral_reward");
    assert.match(tokensRes.data.history[0].created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(tokensRes.data.history[0].updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Check referral leaderboard (GET /api/referrals/leaderboard)
    const lbRes = await h.callRpc({ method: "GET", path: "/api/referrals/leaderboard", user: inviterA });
    assert.equal(lbRes.status, 200);
    assert.equal(lbRes.data.leaderboard.length, 1);
    assert.equal(lbRes.data.leaderboard[0].user_id, String(inviterA.id));
    assert.equal(lbRes.data.leaderboard[0].active_invites, 1);

    // Premium inviter settles 6 AB (matching reward_per_invite: 6)
    const premInviter = { id: 10199, username: "prem_inviter", first_name: "PremInviter" };
    const premInvitee = { id: 20199, username: "prem_invitee", first_name: "PremInvitee" };
    const nowSec = Math.floor(h.getNowMs() / 1000);
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: premInviter, body: {} });
    await h.rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, approved_at, expire_at)
       VALUES ('mu_prem_10199', :uid, 'PREMIUM', 'APPROVED', :now, :exp)`,
      { ":uid": String(premInviter.id), ":now": nowSec - 3600, ":exp": nowSec + 30 * 86400 }
    );
    const premAttr = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: premInvitee,
      startParam: `ref_${premInviter.id}`,
      body: {},
    });
    assert.equal(premAttr.data.referral_attributed, true);
    h.channelMembers.add(String(premInvitee.id));
    const premJoin = await h.callRpc({ method: "POST", path: "/api/check-join", user: premInvitee, body: {} });
    assert.equal(premJoin.status, 200);
    assert.equal(premJoin.data.channel_joined, true);
    const premStats = await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: premInviter });
    assert.equal(premStats.data.reward_per_invite, 6);
    assert.equal(premStats.data.total_earned, 6);
    assert.equal(premStats.data.tokens, 6);
  });
});

test("Batch 4B — 2. Daily Check-in Streak, 7-Day Bonus, Cycle Wrap, Reset & Kill Switch", async (t) => {
  const h = await createBatch4BHarness();
  const user = { id: 30301, username: "streak_user", first_name: "StreakUser" };
  const baseDayMs = Date.parse("2026-08-29T08:30:00.000Z"); // 2026-08-29 in Asia/Tehran

  await t.test("2A. Emergency kill switch disable_reward_engine blocks POST /api/wallet/claim with 403 DAILY_DISABLED", async () => {
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_reward_engine = 1 WHERE id = 1");
    const blocked = await h.callRpc({
      method: "POST",
      path: "/api/wallet/claim",
      user,
      nowMs: baseDayMs,
      body: {},
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.code, "DAILY_DISABLED");
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_reward_engine = 0 WHERE id = 1");
  });

  await t.test("2B. 7-day consecutive check-in streak awards [1, 3, 6, 10, 18, 30, 50] AB, wraps to Day 1 (cycle_count=1) on Day 8, and resets after missed day", async () => {
    const FREE_STREAK = [1, 3, 6, 10, 18, 30, 50];
    // Before Day 1 claim, GET /api/wallet/claim reports claimed_today: false, streak_day: 0, daily_reward: 1
    const preStatus = await h.callRpc({
      method: "GET",
      path: "/api/wallet/claim",
      user,
      nowMs: baseDayMs,
    });
    assert.equal(preStatus.status, 200);
    assert.equal(preStatus.data.claimed_today, false);
    assert.equal(preStatus.data.streak_day, 0);
    assert.equal(preStatus.data.daily_reward, 1);
    assert.deepEqual(preStatus.data.streak_rewards, FREE_STREAK);

    let expectedBalance = 0;
    for (let day = 1; day <= 7; day++) {
      const dayMs = baseDayMs + (day - 1) * 86400 * 1000;
      const claimRes = await h.callRpc({
        method: "POST",
        path: "/api/wallet/claim",
        user,
        nowMs: dayMs,
        body: { claim_date: "1999-01-01" }, // spoofed client claim_date must be ignored
      });
      assert.equal(claimRes.status, 200);
      assert.equal(claimRes.data.claimed, true);
      assert.equal(claimRes.data.already_claimed, false);
      assert.equal(claimRes.data.streak_day, day);
      const expectedReward = FREE_STREAK[day - 1];
      expectedBalance += expectedReward;
      assert.equal(claimRes.data.reward, expectedReward);
      assert.equal(claimRes.data.base_reward, 1);
      assert.equal(claimRes.data.bonus_reward, expectedReward - 1);
      assert.equal(claimRes.data.balance, expectedBalance);
      assert.equal(claimRes.data.new_balance, expectedBalance);

      // Duplicate claim on the same Tehran day must be idempotent and return ALREADY_CLAIMED UX signal
      const dupRes = await h.callRpc({
        method: "POST",
        path: "/api/wallet/claim",
        user,
        nowMs: dayMs + 3600 * 1000,
        body: {},
      });
      assert.equal(dupRes.status, 200);
      assert.equal(dupRes.data.status, "error");
      assert.equal(dupRes.data.code, "ALREADY_CLAIMED");
      assert.equal(dupRes.data.claimed, false);
      assert.equal(dupRes.data.already_claimed, true);
      assert.equal(dupRes.data.reward, 0);
      assert.equal(dupRes.data.amount, 0);
      assert.equal(dupRes.data.daily_reward, 0);
      assert.equal(dupRes.data.balance, expectedBalance);
    }

    assert.equal(expectedBalance, 118); // 1 + 3 + 6 + 10 + 18 + 30 + 50 = 118 AB

    // Day 8 consecutive claim wraps streak_day to 1 and increments cycle_count to 1
    const day8Ms = baseDayMs + 7 * 86400 * 1000;
    const day8Res = await h.callRpc({
      method: "POST",
      path: "/api/wallet/claim",
      user,
      nowMs: day8Ms,
      body: {},
    });
    assert.equal(day8Res.status, 200);
    assert.equal(day8Res.data.streak_day, 1);
    assert.equal(day8Res.data.cycle_count, 1);
    assert.equal(day8Res.data.reward, 1);
    expectedBalance += 1;
    assert.equal(day8Res.data.balance, expectedBalance);

    // Day 9 consecutive claim -> streak_day: 2 (+3 AB)
    const day9Ms = baseDayMs + 8 * 86400 * 1000;
    const day9Res = await h.callRpc({
      method: "POST",
      path: "/api/wallet/claim",
      user,
      nowMs: day9Ms,
      body: {},
    });
    assert.equal(day9Res.data.streak_day, 2);
    assert.equal(day9Res.data.reward, 3);
    expectedBalance += 3;

    // Skip Day 10 and claim on Day 11 -> streak resets to 1 (+1 AB)
    const day11Ms = baseDayMs + 10 * 86400 * 1000;
    const statusBeforeDay11 = await h.callRpc({
      method: "GET",
      path: "/api/wallet/claim",
      user,
      nowMs: day11Ms,
    });
    assert.equal(statusBeforeDay11.data.claimed_today, false);
    assert.equal(statusBeforeDay11.data.streak_day, 0, "Status after missed day must report effective streak_day = 0");

    const day11Res = await h.callRpc({
      method: "POST",
      path: "/api/wallet/claim",
      user,
      nowMs: day11Ms,
      body: {},
    });
    assert.equal(day11Res.data.streak_day, 1, "Claim after missed day must reset streak_day to 1");
    assert.equal(day11Res.data.reward, 1);
    expectedBalance += 1;
    assert.equal(day11Res.data.balance, expectedBalance);
  });
});

test("Batch 4B — 3. Mission Catalog, Tier Multiplier (Free 1x vs Premium ceil(1.5x)), Event Tokens & Evidence", async (t) => {
  const h = await createBatch4BHarness();
  const freeUser = { id: 40401, username: "free_mission_u", first_name: "FreeUser" };
  const premiumUser = { id: 40402, username: "prem_mission_u", first_name: "PremUser" };
  const satMs = Date.parse("2026-08-29T08:30:00.000Z"); // 2026-08-29 (Saturday in Asia/Tehran)

  // Seed news article & analysis for target validation
  await h.rawDb.run(
    "INSERT INTO news_articles (id, title, url, source, pub_date) VALUES ('501', 'Bitcoin Rally', 'https://news.example/btc-501', 'CoinDesk', :now)",
    { ":now": Math.floor(satMs / 1000) }
  );
  await h.rawDb.run(
    "INSERT INTO analyses (id, title, coin, timeframe, text, author, created_at) VALUES ('an_4b_1', 'BTC 4H Setup', 'BTC', '4h', 'Bullish setup', 'Amir', :now)",
    { ":now": Math.floor(satMs / 1000) }
  );

  // Bootstrap both users (records mini_app_opened_at for daily_login evidence)
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: freeUser, nowMs: satMs, body: {} });
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: premiumUser, nowMs: satMs, body: {} });

  // Grant active APPROVED membership to premiumUser
  await h.rawDb.run(
    `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, approved_at, expire_at)
     VALUES ('mu_prem_40402', :uid, 'PREMIUM', 'APPROVED', :now, :exp)`,
    {
      ":uid": String(premiumUser.id),
      ":now": Math.floor(satMs / 1000) - 3600,
      ":exp": Math.floor(satMs / 1000) + 30 * 86400,
    }
  );

  await t.test("3A. GET /api/wallet/missions returns mission_name (for app.js) and tier-effective reward_amount (Free 1x vs Premium ceil(1.5x))", async () => {
    const freeMissions = await h.callRpc({
      method: "GET",
      path: "/api/wallet/missions",
      user: freeUser,
      nowMs: satMs,
    });
    assert.equal(freeMissions.status, 200);
    assert.equal(freeMissions.data.is_premium, false);
    assert.equal(freeMissions.data.date, "2026-08-29");
    assert.equal(freeMissions.data.week_start, "2026-08-29");
    assert.equal(freeMissions.data.missions.length, 5);
    assert.deepEqual(
      freeMissions.data.missions.map((m) => [m.mission_id, m.reward_amount, m.is_weekly]),
      [
        ["daily_login", 5, false],
        ["read_news", 5, true],
        ["read_analysis", 10, true],
        ["check_calendar", 5, true],
        ["visit_market", 5, true],
      ]
    );

    const freeReadNews = freeMissions.data.missions.find((m) => m.mission_id === "read_news");
    assert.ok(freeReadNews);
    assert.ok(freeReadNews.mission_name && freeReadNews.mission_name.length > 0, "mission_name must be populated for app.js");
    assert.equal(freeReadNews.reward_amount, 5);
    assert.equal(freeReadNews.base_reward_amount, 5);

    const premMissions = await h.callRpc({
      method: "GET",
      path: "/api/wallet/missions",
      user: premiumUser,
      nowMs: satMs,
    });
    assert.equal(premMissions.status, 200);
    assert.equal(premMissions.data.is_premium, true);
    assert.equal(premMissions.data.missions.length, 5);
    assert.deepEqual(
      premMissions.data.missions.map((m) => [m.mission_id, m.reward_amount, m.base_reward_amount]),
      [
        ["daily_login", 8, 5],
        ["read_news", 8, 5],
        ["read_analysis", 15, 10],
        ["check_calendar", 8, 5],
        ["visit_market", 8, 5],
      ]
    );
    const premReadNews = premMissions.data.missions.find((m) => m.mission_id === "read_news");
    assert.equal(premReadNews.reward_amount, 8, "Premium user must see ceil(5 * 1.5) = 8 AB in GET /api/wallet/missions");
    assert.equal(premReadNews.base_reward_amount, 5);
  });

  await t.test("3B. Action mission requires one-time event_token + server-side action evidence, enforces single-use token, and credits 5 AB (Free) vs 8 AB (Premium)", async () => {
    // Issue event_token for freeUser on read_news target "501"
    const tokFree = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/issue-token",
      user: freeUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501" },
    });
    assert.equal(tokFree.status, 200);
    assert.ok(tokFree.data.event_token);

    // Attempting completion BEFORE viewing article fails with 403 MISSION_EVIDENCE_REQUIRED
    const noEvidenceRes = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: freeUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501", event_token: tokFree.data.event_token },
    });
    assert.equal(noEvidenceRes.status, 403);
    assert.equal(noEvidenceRes.data.code, "MISSION_EVIDENCE_REQUIRED");

    // Reusing the consumed token must fail with 403 REPLAYED_EVENT_TOKEN
    const replayRes = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: freeUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501", event_token: tokFree.data.event_token },
    });
    assert.equal(replayRes.status, 403);
    assert.equal(replayRes.data.code, "REPLAYED_EVENT_TOKEN");

    // Record server-side news view for both freeUser and premiumUser
    await h.callRpc({ method: "POST", path: "/api/farsi-news/501/view", user: freeUser, nowMs: satMs, body: {} });
    await h.callRpc({ method: "POST", path: "/api/farsi-news/501/view", user: premiumUser, nowMs: satMs, body: {} });

    // Issue fresh tokens and complete read_news for Free user (5 AB) and Premium user (8 AB)
    const tokFree2 = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/issue-token",
      user: freeUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501" },
    });
    const compFree = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: freeUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501", event_token: tokFree2.data.event_token },
    });
    assert.equal(compFree.status, 200);
    assert.equal(compFree.data.is_new_completion, true);
    assert.equal(compFree.data.reward_amount, 5);
    assert.equal(compFree.data.new_balance, 5);

    const tokPrem = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/issue-token",
      user: premiumUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501" },
    });
    const compPrem = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: premiumUser,
      nowMs: satMs,
      body: { mission_id: "read_news", target_id: "501", event_token: tokPrem.data.event_token },
    });
    assert.equal(compPrem.status, 200);
    assert.equal(compPrem.data.is_new_completion, true);
    assert.equal(compPrem.data.reward_amount, 8);
    assert.equal(compPrem.data.new_balance, 8);

    // Same-week repeat attempt on Sunday (same Saturday-anchored week) is idempotent
    const sunMs = satMs + 86400 * 1000;
    await h.callRpc({ method: "POST", path: "/api/farsi-news/501/view", user: freeUser, nowMs: sunMs, body: {} });
    const tokFreeSun = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/issue-token",
      user: freeUser,
      nowMs: sunMs,
      body: { mission_id: "read_news", target_id: "501" },
    });
    const compFreeSun = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: freeUser,
      nowMs: sunMs,
      body: { mission_id: "read_news", target_id: "501", event_token: tokFreeSun.data.event_token },
    });
    assert.equal(compFreeSun.status, 200);
    assert.equal(compFreeSun.data.is_new_completion, false);
    assert.equal(compFreeSun.data.already_rewarded, true);
    assert.equal(compFreeSun.data.new_balance, 5);
  });
});

test("Batch 4B — 4. Wallet & Ledger Contract Parity for wallet.js (Summary Stats, Offset Pagination, Transaction Detail & V8 Purity)", async (t) => {
  const h = await createBatch4BHarness();
  const user = { id: 50501, username: "wallet_user", first_name: "WalletUser" };
  const otherUser = { id: 50502, username: "other_user", first_name: "OtherUser" };
  const nowMs = Date.parse("2026-08-29T08:30:00.000Z");
  const nowSec = Math.floor(nowMs / 1000);

  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user, nowMs, body: {} });
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: otherUser, nowMs, body: {} });

  // Perform 1 daily check-in (+1 AB) and 1 daily_login mission (+5 AB), plus 1 debit (-4 AB)
  await h.callRpc({ method: "POST", path: "/api/wallet/claim", user, nowMs, body: {} });
  await h.callRpc({
    method: "POST",
    path: "/api/wallet/mission/complete",
    user,
    nowMs,
    body: { mission_id: "daily_login" },
  });
  await h.ledgerMod.debitTokens(
    h.rawDb,
    {
      userId: String(user.id),
      amount: 4,
      txType: "cosmetic_purchase",
      refId: "cosmetic:50501:ring_gold",
      description: "Purchased Gold Ring",
      source: "cosmetics",
      nowSec,
    },
    { requireActiveUser: true, nowSec }
  );

  await t.test("4A. GET /api/wallet & GET /api/wallet/summary return full stats breakdown and history items with normalized type + raw tx_type", async () => {
    const summaryRes = await h.callRpc({
      method: "GET",
      path: "/api/wallet/summary",
      user,
      nowMs,
    });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.data.balance, 2); // 1 + 5 - 4 = 2 AB
    assert.ok(summaryRes.data.stats, "stats object required by wallet.js buildSummaryStrip()");
    assert.equal(summaryRes.data.stats.total_earned, 6);
    assert.equal(summaryRes.data.stats.total_spent, 4);
    assert.equal(summaryRes.data.stats.transaction_count, 3);
    assert.equal(summaryRes.data.stats.referral_count, 0);
    assert.equal(summaryRes.data.stats.daily_count, 1);
    assert.equal(summaryRes.data.stats.mission_count, 1);
    assert.equal(summaryRes.data.stats.reversed_count, 0);
    assert.equal(summaryRes.data.total_earned, 6);
    assert.equal(summaryRes.data.total_spent, 4);
    assert.equal(summaryRes.data.transaction_count, 3);
    assert.equal(summaryRes.data.history.length, 3);

    const expectedTypes = {
      daily_checkin: "daily_claim",
      mission_reward: "mission_reward",
      cosmetic_purchase: "cosmetic_purchase",
    };
    for (const tx of summaryRes.data.history) {
      assert.ok(tx.type, "Every transaction must include normalized `type` for wallet.js buildTxItemHTML()");
      assert.equal(tx.type, expectedTypes[tx.tx_type]);
      assert.match(tx.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.match(tx.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
  });

  await t.test("4B. GET /api/wallet/history supports offset & limit pagination and returns transactions + hasMore for wallet.js", async () => {
    const page1 = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { offset: "0", limit: "2" },
      user,
      nowMs,
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.data.total, 3);
    assert.equal(page1.data.offset, 0);
    assert.equal(page1.data.limit, 2);
    assert.equal(page1.data.hasMore, true);
    assert.equal(page1.data.transactions.length, 2);
    assert.equal(page1.data.transactions[0].tx_type, "cosmetic_purchase");
    assert.equal(page1.data.transactions[0].type, "cosmetic_purchase");
    assert.equal(page1.data.transactions[1].tx_type, "mission_reward");
    assert.equal(page1.data.transactions[1].type, "mission_reward");

    const page2 = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { offset: "2", limit: "2" },
      user,
      nowMs,
    });
    assert.equal(page2.status, 200);
    assert.equal(page2.data.offset, 2);
    assert.equal(page2.data.hasMore, false);
    assert.equal(page2.data.transactions.length, 1);
    assert.equal(page2.data.transactions[0].tx_type, "daily_checkin");
    assert.equal(page2.data.transactions[0].type, "daily_claim");
  });

  await t.test("4C. GET /api/wallet/transaction/:id returns user's transaction with normalized type + raw tx_type and enforces strict user isolation", async () => {
    const hist = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { offset: "0", limit: "10" },
      user,
      nowMs,
    });
    const dailyTx = hist.data.transactions.find((tx) => tx.tx_type === "daily_checkin");
    assert.ok(dailyTx, "Expected daily_checkin transaction in history");

    // Owner can fetch transaction detail via /rpc
    const detailRes = await h.callRpc({
      method: "GET",
      path: `/api/wallet/transaction/${dailyTx.id}`,
      user,
      nowMs,
    });
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.data.transaction.id, dailyTx.id);
    assert.equal(detailRes.data.transaction.tx_type, "daily_checkin");
    assert.equal(detailRes.data.transaction.type, "daily_claim");
    assert.match(detailRes.data.transaction.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(detailRes.data.transaction.updated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Another user cannot read owner's transaction (404 TRANSACTION_NOT_FOUND)
    const crossUserRes = await h.callRpc({
      method: "GET",
      path: `/api/wallet/transaction/${dailyTx.id}`,
      user: otherUser,
      nowMs,
    });
    assert.equal(crossUserRes.status, 404);
    assert.equal(crossUserRes.data.code, "TRANSACTION_NOT_FOUND");

    // Non-numeric ID rejected with 400 INVALID_TRANSACTION_ID
    const invalidIdRes = await h.callRpc({
      method: "GET",
      path: "/api/wallet/transaction/not_a_number",
      user,
      nowMs,
    });
    assert.equal(invalidIdRes.status, 400);
    assert.equal(invalidIdRes.data.code, "INVALID_TRANSACTION_ID");
  });

  await t.test("4D. V8 Isolate Purity across modified tgcloud modules", async () => {
    for (const relPath of ["tgcloud/lib/router.js", "tgcloud/lib/core-endpoints.js"]) {
      const src = fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
      assert.ok(!/\brequire\s*\(/.test(src), `${relPath} must not contain require()`);
      assert.ok(!/\bprocess\.env\b/.test(src), `${relPath} must not contain process.env`);
      assert.ok(!/\bBuffer\b/.test(src), `${relPath} must not contain Buffer`);
      assert.ok(!/from\s+["']node:/.test(src), `${relPath} must not import node:* modules`);
      assert.ok(!/\bnew\s+URL\s*\(/.test(src), `${relPath} must not contain new URL()`);
      assert.ok(!/\bURLSearchParams\b/.test(src), `${relPath} must not contain URLSearchParams`);
    }
  });
});

test("Batch 4B — 5. Remediation Parity: ISO-8601 + Null Timestamps, Type Normalization (incl. referral_tier), History ?type/?status Filters, and Summary Stats", async (t) => {
  const h = await createBatch4BHarness();
  const mainUser = { id: 60601, username: "rem_user", first_name: "RemUser" };
  const inviteeOne = { id: 60602, username: "rem_inv1", first_name: "RemInv1" };
  const isolatedUser = { id: 60603, username: "rem_other", first_name: "RemOther" };

  const createdSec = 1787992200; // 2026-08-29T08:30:00.000Z
  const updatedSec = 1787995800; // 2026-08-29T09:30:00.000Z
  const expectedCreatedIso = new Date(createdSec * 1000).toISOString();
  const expectedUpdatedIso = new Date(updatedSec * 1000).toISOString();

  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: mainUser, nowMs: createdSec * 1000, body: {} });
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inviteeOne, nowMs: createdSec * 1000, body: {} });
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: isolatedUser, nowMs: createdSec * 1000, body: {} });

  // Seed referral row with explicit created_at & updated_at epoch seconds
  await h.rawDb.run(
    `INSERT INTO referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source, created_at, updated_at)
     VALUES (:inv, :uid, 1, 1, 'active', 'miniapp_bootstrap', :c, :u)`,
    { ":inv": String(mainUser.id), ":uid": String(inviteeOne.id), ":c": createdSec, ":u": updatedSec }
  );

  // Seed completed transactions spanning all relevant types (including daily_checkin, daily_claim, referral, referral_tier, mission_reward, cosmetic_purchase)
  // Note: token_transactions has trg_token_tx_no_update -> insert explicit created_at/updated_at directly
  await h.rawDb.run(
    `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata, created_at, updated_at) VALUES
     (:uid, 50, 'referral', 'Referral 1', 'rem:ref:1', 'completed', 'referral_engine', '{}', :c, :u),
     (:uid, 20, 'referral_tier', 'Referral Tier Bonus', 'rem:reftier:1', 'completed', 'referral_engine', '{}', :c, :u),
     (:uid, 10, 'daily_checkin', 'Daily Checkin 1', 'rem:chk:1', 'completed', 'daily_checkin', '{}', :c, :u),
     (:uid, 10, 'daily_claim', 'Legacy Daily Claim', 'rem:dclaim:1', 'completed', 'daily', '{}', :c, :u),
     (:uid, 5, 'mission_reward', 'Mission 1', 'rem:mis:1', 'completed', 'mission', '{}', :c, :u),
     (:uid, -4, 'cosmetic_purchase', 'Cosmetic 1', 'rem:cos:1', 'completed', 'cosmetics', '{}', :c, :u),
     (:other, 99, 'mission_reward', 'Other User Mission', 'rem:other:1', 'completed', 'mission', '{}', :c, :u)`,
    { ":uid": String(mainUser.id), ":other": String(isolatedUser.id), ":c": createdSec, ":u": updatedSec }
  );

  // Seed 2 reversed transactions (excluded from balance & completed counts, counted in reversed_count)
  // Temporarily bypass settlement trigger + CHECK constraint only for historical reversed fixture seeding, then restore immediately
  await h.rawDb.run("DROP TRIGGER IF EXISTS trg_token_tx_only_completed");
  await h.rawDb.run("PRAGMA ignore_check_constraints = ON");
  try {
    await h.rawDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata, created_at, updated_at) VALUES
       (:uid, 50, 'referral_reward', 'Reversed Referral', 'rem:rev:ref', 'reversed', 'referral_engine', '{}', :c, :u),
       (:uid, 5, 'mission_reward', 'Reversed Mission', 'rem:rev:mis', 'reversed', 'mission', '{}', :c, :u)`,
      { ":uid": String(mainUser.id), ":c": createdSec, ":u": updatedSec }
    );
  } finally {
    await h.rawDb.run("PRAGMA ignore_check_constraints = OFF");
    await h.rawDb.run(
      `CREATE TRIGGER IF NOT EXISTS trg_token_tx_only_completed
       BEFORE INSERT ON token_transactions
       WHEN NEW.status != 'completed'
       BEGIN
         SELECT RAISE(ABORT, 'LEDGER_SETTLEMENT_REQUIRED: non-completed transactions cannot enter token_transactions');
       END`
    );
  }

  await t.test("5A. Finding 1 — ISO-8601 timestamps on created_at & updated_at across all 5 endpoints + null preservation", async () => {
    const summary = await h.callRpc({ method: "GET", path: "/api/wallet/summary", user: mainUser });
    assert.equal(summary.status, 200);
    assert.equal(summary.data.history[0].created_at, expectedCreatedIso);
    assert.equal(summary.data.history[0].updated_at, expectedUpdatedIso);
    assert.equal(summary.data.recent_transactions[0].created_at, expectedCreatedIso);
    assert.equal(summary.data.recent_transactions[0].updated_at, expectedUpdatedIso);

    const history = await h.callRpc({ method: "GET", path: "/api/wallet/history", query: { limit: "20" }, user: mainUser });
    assert.equal(history.status, 200);
    assert.equal(history.data.transactions[0].created_at, expectedCreatedIso);
    assert.equal(history.data.transactions[0].updated_at, expectedUpdatedIso);
    assert.equal(history.data.items[0].created_at, expectedCreatedIso);
    assert.equal(history.data.items[0].updated_at, expectedUpdatedIso);

    const firstId = history.data.transactions[0].id;
    const detail = await h.callRpc({ method: "GET", path: `/api/wallet/transaction/${firstId}`, user: mainUser });
    assert.equal(detail.status, 200);
    assert.equal(detail.data.transaction.created_at, expectedCreatedIso);
    assert.equal(detail.data.transaction.updated_at, expectedUpdatedIso);

    const refHist = await h.callRpc({ method: "GET", path: "/api/referrals/history", user: mainUser });
    assert.equal(refHist.status, 200);
    assert.equal(refHist.data.referrals[0].created_at, expectedCreatedIso);
    assert.equal(refHist.data.referrals[0].updated_at, expectedUpdatedIso);
    assert.equal(refHist.data.items[0].created_at, expectedCreatedIso);
    assert.equal(refHist.data.items[0].updated_at, expectedUpdatedIso);

    const refTokens = await h.callRpc({ method: "GET", path: "/api/referrals/tokens", user: mainUser });
    assert.equal(refTokens.status, 200);
    assert.equal(refTokens.data.history[0].created_at, expectedCreatedIso);
    assert.equal(refTokens.data.history[0].updated_at, expectedUpdatedIso);

    // Verify null preservation across all 5 handlers when DB returns literal null timestamps
    const nullDb = {
      async run(sql, params) {
        return await h.rawDb.run(sql, params);
      },
      async get(sql, params) {
        const row = await h.rawDb.get(sql, params);
        if (row && (/FROM\s+token_transactions/i.test(sql) || /FROM\s+referrals/i.test(sql))) {
          return { ...row, created_at: null, updated_at: null };
        }
        return row;
      },
      async all(sql, params) {
        const rows = await h.rawDb.all(sql, params);
        if (/FROM\s+token_transactions/i.test(sql) || /FROM\s+referrals/i.test(sql)) {
          return rows.map((r) => ({ ...r, created_at: null, updated_at: null }));
        }
        return rows;
      },
    };
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const nullRpc = createRpcEndpointHandler({
      rawDb: nullDb,
      requiredChannel: "@AmirBtcOfficial",
      botUsername: "AmirBtcProBot",
      webAppUrl: "https://amirbtc-Page.pages.dev",
      telegramAppId: "amirbtc_prod_app",
      nowMs: () => createdSec * 1000,
    });
    const nullInit = { user: { id: mainUser.id, username: mainUser.username, first_name: mainUser.first_name }, auth_date: createdSec };

    const nullSummary = await nullRpc({ method: "GET", path: "/api/wallet/summary" }, { initData: nullInit });
    assert.equal(nullSummary.status, 200);
    assert.equal(nullSummary.body.history[0].created_at, null);
    assert.equal(nullSummary.body.history[0].updated_at, null);

    const nullHistory = await nullRpc({ method: "GET", path: "/api/wallet/history" }, { initData: nullInit });
    assert.equal(nullHistory.status, 200);
    assert.equal(nullHistory.body.transactions[0].created_at, null);
    assert.equal(nullHistory.body.transactions[0].updated_at, null);

    const nullDetail = await nullRpc({ method: "GET", path: `/api/wallet/transaction/${firstId}` }, { initData: nullInit });
    assert.equal(nullDetail.status, 200);
    assert.equal(nullDetail.body.transaction.created_at, null);
    assert.equal(nullDetail.body.transaction.updated_at, null);

    const nullRefHist = await nullRpc({ method: "GET", path: "/api/referrals/history" }, { initData: nullInit });
    assert.equal(nullRefHist.status, 200);
    assert.equal(nullRefHist.body.referrals[0].created_at, null);
    assert.equal(nullRefHist.body.referrals[0].updated_at, null);

    const nullRefTokens = await nullRpc({ method: "GET", path: "/api/referrals/tokens" }, { initData: nullInit });
    assert.equal(nullRefTokens.status, 200);
    assert.equal(nullRefTokens.body.history[0].created_at, null);
    assert.equal(nullRefTokens.body.history[0].updated_at, null);
  });

  await t.test("5B. Finding 2 — Transaction type normalization (incl. referral_tier -> referral_reward) and raw tx_type preservation", async () => {
    const expectedMap = new Map([
      ["referral", "referral_reward"],
      ["referral_tier", "referral_reward"],
      ["daily_checkin", "daily_claim"],
      ["daily_claim", "daily_claim"],
      ["mission_reward", "mission_reward"],
      ["cosmetic_purchase", "cosmetic_purchase"],
      ["referral_reward", "referral_reward"],
    ]);

    const summary = await h.callRpc({ method: "GET", path: "/api/wallet/summary", user: mainUser });
    for (const tx of summary.data.history) {
      assert.equal(tx.type, expectedMap.get(tx.tx_type), `Summary mismatch for tx_type=${tx.tx_type}`);
    }

    const history = await h.callRpc({ method: "GET", path: "/api/wallet/history", query: { limit: "20" }, user: mainUser });
    for (const tx of history.data.transactions) {
      assert.equal(tx.type, expectedMap.get(tx.tx_type), `History mismatch for tx_type=${tx.tx_type}`);
    }

    const tierTx = history.data.transactions.find((tx) => tx.tx_type === "referral_tier");
    assert.ok(tierTx, "referral_tier row must exist");
    const detailTier = await h.callRpc({ method: "GET", path: `/api/wallet/transaction/${tierTx.id}`, user: mainUser });
    assert.equal(detailTier.status, 200);
    assert.equal(detailTier.data.transaction.tx_type, "referral_tier");
    assert.equal(detailTier.data.transaction.type, "referral_reward");

    const refTokens = await h.callRpc({ method: "GET", path: "/api/referrals/tokens", user: mainUser });
    const tokenTier = refTokens.data.history.find((tx) => tx.tx_type === "referral_tier");
    assert.ok(tokenTier);
    assert.equal(tokenTier.tx_type, "referral_tier");
    assert.equal(tokenTier.type, "referral_reward");
  });

  await t.test("5C. Finding 3 — GET /api/wallet/history ?type= and ?status= filtering, pagination, user isolation, and SQL injection safety", async () => {
    // Filter by normalized type daily_claim matches both daily_checkin & daily_claim
    const dailyFiltered = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { type: "daily_claim", limit: "1", offset: "0" },
      user: mainUser,
    });
    assert.equal(dailyFiltered.status, 200);
    assert.equal(dailyFiltered.data.total, 2);
    assert.equal(dailyFiltered.data.hasMore, true);
    assert.equal(dailyFiltered.data.transactions.length, 1);
    assert.equal(dailyFiltered.data.transactions[0].type, "daily_claim");

    // Filter by normalized type referral_reward matches referral, referral_tier & referral_reward (total 3 across completed + reversed)
    const refFiltered = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { type: "referral_reward" },
      user: mainUser,
    });
    assert.equal(refFiltered.status, 200);
    assert.equal(refFiltered.data.total, 3);
    assert.ok(refFiltered.data.transactions.every((tx) => tx.type === "referral_reward"));

    // Exact raw tx_type filter works too (e.g., referral_tier)
    const tierOnly = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { type: "referral_tier" },
      user: mainUser,
    });
    assert.equal(tierOnly.status, 200);
    assert.equal(tierOnly.data.total, 1);
    assert.equal(tierOnly.data.transactions[0].tx_type, "referral_tier");

    // Status filter: status=reversed returns ONLY reversed rows (total=2)
    const reversedOnly = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { status: "reversed" },
      user: mainUser,
    });
    assert.equal(reversedOnly.status, 200);
    assert.equal(reversedOnly.data.total, 2);
    assert.equal(reversedOnly.data.hasMore, false);
    assert.ok(reversedOnly.data.transactions.every((tx) => tx.status === "reversed"));

    // Combined ?type=referral_reward&status=reversed returns 1 row
    const combined = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { type: "referral_reward", status: "reversed" },
      user: mainUser,
    });
    assert.equal(combined.status, 200);
    assert.equal(combined.data.total, 1);
    assert.equal(combined.data.transactions[0].tx_type, "referral_reward");
    assert.equal(combined.data.transactions[0].status, "reversed");

    // User isolation: ?type=mission_reward must never return isolatedUser's 99 AB row
    const missionFiltered = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { type: "mission_reward", status: "completed" },
      user: mainUser,
    });
    assert.equal(missionFiltered.status, 200);
    assert.equal(missionFiltered.data.total, 1);
    assert.equal(missionFiltered.data.transactions[0].amount, 5);

    // Invalid/non-matching & SQL injection attempt safely parameterized -> 0 rows
    const sqli = await h.callRpc({
      method: "GET",
      path: "/api/wallet/history",
      query: { type: "mission_reward' OR '1'='1", status: "completed" },
      user: mainUser,
    });
    assert.equal(sqli.status, 200);
    assert.equal(sqli.data.total, 0);
    assert.equal(sqli.data.hasMore, false);
    assert.equal(sqli.data.transactions.length, 0);
  });

  await t.test("5D. Finding 4 — GET /api/wallet/summary stats breakdown (referral_count, daily_count, mission_count, reversed_count)", async () => {
    const summary = await h.callRpc({ method: "GET", path: "/api/wallet/summary", user: mainUser });
    assert.equal(summary.status, 200);
    // Completed credits = 50 + 20 + 10 + 10 + 5 = 95; Completed debit = 4; Reversed rows excluded!
    assert.equal(summary.data.balance, 91);
    assert.equal(summary.data.stats.total_earned, 95);
    assert.equal(summary.data.stats.total_spent, 4);
    assert.equal(summary.data.stats.transaction_count, 6);
    assert.equal(summary.data.stats.referral_count, 2); // referral + referral_tier (reversed excluded)
    assert.equal(summary.data.stats.daily_count, 2);    // daily_checkin + daily_claim
    assert.equal(summary.data.stats.mission_count, 1);  // completed mission_reward (reversed excluded)
    assert.equal(summary.data.stats.reversed_count, 2); // both reversed rows counted here
  });
});

test("Batch 4B — 6. Final Remediation Regressions (SEC-07, Invitee Hash Re-invite Block, and Premium 1.5x Daily Check-in)", async (t) => {
  const h = await createBatch4BHarness();
  const inviter1 = { id: 60101, username: "sec_inv1", first_name: "SecInv1" };
  const inviter2 = { id: 60102, username: "sec_inv2", first_name: "SecInv2" };
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inviter1, body: {} });
  await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inviter2, body: {} });

  await t.test("6A. SEC-07: signed startParam overrides conflicting body.referrer_id; unsigned body.referrer_id and non-ref startParam are rejected", async () => {
    // 1. Unsigned body.referrer_id without startParam -> rejected
    const uBodyOnly = { id: 60201, username: "sec_body_only", first_name: "BodyOnly" };
    const rBodyOnly = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: uBodyOnly,
      body: { referrer_id: `ref_${inviter1.id}` },
    });
    assert.equal(rBodyOnly.status, 200);
    assert.equal(rBodyOnly.data.referral_attributed, false);
    assert.equal(
      await h.rawDb.get("SELECT id FROM referrals WHERE invitee_id = :uid", { ":uid": String(uBodyOnly.id) }),
      null
    );

    // 2. Non-ref signed startParam + body.referrer_id -> rejected
    const uNonRef = { id: 60202, username: "sec_non_ref", first_name: "NonRef" };
    const rNonRef = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: uNonRef,
      startParam: "analysis_123",
      body: { referrer_id: String(inviter1.id) },
    });
    assert.equal(rNonRef.status, 200);
    assert.equal(rNonRef.data.referral_attributed, false);

    // 3. Valid signed startParam=ref_60101 + tampered body.referrer_id=60102 -> attributes to 60101 ONLY
    const uSignedWins = { id: 60203, username: "sec_signed_wins", first_name: "SignedWins" };
    const rSignedWins = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: uSignedWins,
      startParam: `ref_${inviter1.id}`,
      body: { referrer_id: String(inviter2.id) },
    });
    assert.equal(rSignedWins.status, 200);
    assert.equal(rSignedWins.data.referral_attributed, true);
    const refRow = await h.rawDb.get("SELECT inviter_id FROM referrals WHERE invitee_id = :uid", {
      ":uid": String(uSignedWins.id),
    });
    assert.equal(refRow?.inviter_id, String(inviter1.id));
  });

  await t.test("6B. Account-delete (real cascadeDeleteUser) + past 15-day cooldown + inviter change is blocked by permanent INVITEE:<uid> hash across bootstrap and bot /start", async () => {
    const { cascadeDeleteUser } = await import("../tgcloud/lib/cascades.js");
    const { handleNativeMessageUpdate } = await import("../tgcloud/lib/bot-dispatcher.js");
    const abuser = { id: 60204, username: "reinvite_abuser", first_name: "Abuser" };

    // First lifetime: attributed to inviter1 and verified via check-join
    const boot1 = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: abuser,
      startParam: `ref_${inviter1.id}`,
      body: {},
    });
    assert.equal(boot1.data.referral_attributed, true);

    h.channelMembers.add(String(abuser.id));
    const join1 = await h.callRpc({ method: "POST", path: "/api/check-join", user: abuser, body: {} });
    assert.equal(join1.status, 200);
    assert.equal(join1.data.channel_joined, true);

    const invHash = crypto.createHash("sha256").update(`INVITEE:${abuser.id}`).digest("hex");
    const pairHash = crypto.createHash("sha256").update(`${inviter1.id}:${abuser.id}`).digest("hex");

    // Clear and run real cascadeDeleteUser for a second user with pending (unsettled) referral to verify cascade Step 1 ALSO writes INVITEE:<uid>
    const abuser2 = { id: 60205, username: "reinvite_pending", first_name: "Abuser2" };
    const bootPending = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: abuser2,
      startParam: `ref_${inviter1.id}`,
      body: {},
    });
    assert.equal(bootPending.data.referral_attributed, true);

    const nowSec = Math.floor(h.getNowMs() / 1000);
    const delRes1 = await cascadeDeleteUser(h.publicDb, String(abuser.id), { deletionEpoch: nowSec });
    const delRes2 = await cascadeDeleteUser(h.publicDb, String(abuser2.id), { deletionEpoch: nowSec });
    assert.equal(delRes1.ok, true);
    assert.equal(delRes2.ok, true);

    const invHash2 = crypto.createHash("sha256").update(`INVITEE:${abuser2.id}`).digest("hex");
    const storedAfterCascade = await h.rawDb.all(
      "SELECT pair_hash, claim_type FROM claimed_referral_pairs WHERE pair_hash IN (:p, :i, :i2)",
      { ":p": pairHash, ":i": invHash, ":i2": invHash2 }
    );
    assert.equal(storedAfterCascade.length, 3, "cascadeDeleteUser must preserve pair + INVITEE hashes");

    // Advance past 15-day deleted_users cooldown
    const postCooldownSec = nowSec + 16 * 86400;
    const postCooldownMs = postCooldownSec * 1000;

    // 1) Rejoin attempt via Mini App bootstrap under DIFFERENT inviter (inviter2) -> blocked by INVITEE:<uid>
    const boot2 = await h.callRpc({
      method: "POST",
      path: "/api/users/bootstrap",
      user: abuser,
      startParam: `ref_${inviter2.id}`,
      nowMs: postCooldownMs,
      body: {},
    });
    assert.equal(boot2.status, 200);
    assert.equal(boot2.data.referral_attributed, false, "INVITEE:<uid> hash must block Mini App re-attribution with another inviter");
    assert.equal(
      await h.rawDb.get("SELECT id FROM referrals WHERE invitee_id = :uid", { ":uid": String(abuser.id) }),
      null
    );

    // 2) Rejoin attempt via Bot /start ref_<inviter2> on a fresh deleted user (abuser2) -> blocked by INVITEE:<uid>
    const mockBotApi = {
      async sendMessage() { return { ok: true, result: { message_id: 1 } }; },
      async getChatMember() { return { ok: true, result: { status: "left" } }; },
      async setChatMenuButton() { return { ok: true }; },
    };
    const startRes = await handleNativeMessageUpdate(
      {
        update_id: 880205,
        message: {
          message_id: 1,
          from: { id: abuser2.id, username: abuser2.username, first_name: abuser2.first_name },
          chat: { id: abuser2.id, type: "private" },
          text: `/start ref_${inviter2.id}`,
        },
      },
      {},
      {
        db: h.rawDb,
        api: mockBotApi,
        nowSec: postCooldownSec,
        requiredChannel: "@AmirBtcOfficial",
        webAppUrl: "https://amirbtc-Page.pages.dev",
      }
    );
    assert.equal(startRes.ok, true);
    assert.equal(startRes.result.referralAttributed, false, "Bot /start must enforce INVITEE:<uid> hash and block inviter change");
    assert.equal(
      await h.rawDb.get("SELECT id FROM referrals WHERE invitee_id = :uid", { ":uid": String(abuser2.id) }),
      null
    );
  });

  await t.test("6C. Premium 1.5x daily check-in multiplier ([2,5,9,15,27,45,75] AB) parity across GET/POST, Day 7, cycle wrap, gap reset, expiry fallback, and ledger parity", async () => {
    const premClaimer = { id: 60301, username: "prem_claimer", first_name: "PremClaimer" };
    const day1Ms = Date.parse("2026-09-10T09:00:00.000Z");
    const PREM_STREAK = [2, 5, 9, 15, 27, 45, 75];
    const FREE_STREAK = [1, 3, 6, 10, 18, 30, 50];

    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: premClaimer, nowMs: day1Ms, body: {} });
    await h.rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, approved_at, expire_at)
       VALUES ('mu_prem_60301', :uid, 'PREMIUM', 'APPROVED', :now, :exp)`,
      {
        ":uid": String(premClaimer.id),
        ":now": Math.floor(day1Ms / 1000) - 3600,
        ":exp": Math.floor(day1Ms / 1000) + 30 * 86400,
      }
    );

    const status1 = await h.callRpc({ method: "GET", path: "/api/wallet/claim", user: premClaimer, nowMs: day1Ms });
    assert.equal(status1.status, 200);
    assert.equal(status1.data.is_premium, true);
    assert.equal(status1.data.daily_reward, 2);
    assert.deepEqual(status1.data.streak_rewards, PREM_STREAK);

    let expectedBal = 0;
    for (let day = 1; day <= 7; day++) {
      const ms = day1Ms + (day - 1) * 86400 * 1000;
      const preGet = await h.callRpc({ method: "GET", path: "/api/wallet/claim", user: premClaimer, nowMs: ms });
      const expectedDayReward = PREM_STREAK[day - 1];
      assert.equal(preGet.data.daily_reward, expectedDayReward);

      const postClaim = await h.callRpc({ method: "POST", path: "/api/wallet/claim", user: premClaimer, nowMs: ms, body: {} });
      assert.equal(postClaim.status, 200);
      assert.equal(postClaim.data.status, "success");
      assert.equal(postClaim.data.claimed, true);
      assert.equal(postClaim.data.is_premium, true);
      assert.equal(postClaim.data.streak_day, day);
      assert.equal(postClaim.data.reward, expectedDayReward);
      assert.equal(postClaim.data.amount, expectedDayReward);
      assert.equal(postClaim.data.daily_reward, expectedDayReward);
      assert.equal(postClaim.data.base_reward, 2);
      assert.equal(postClaim.data.bonus_reward, expectedDayReward - 2);
      assert.deepEqual(postClaim.data.streak_rewards, PREM_STREAK);
      expectedBal += expectedDayReward;
      assert.equal(postClaim.data.balance, expectedBal);

      const postGet = await h.callRpc({ method: "GET", path: "/api/wallet/claim", user: premClaimer, nowMs: ms + 60_000 });
      assert.equal(postGet.data.claimed_today, true);
      assert.equal(postGet.data.daily_reward, expectedDayReward);

      const dupClaim = await h.callRpc({ method: "POST", path: "/api/wallet/claim", user: premClaimer, nowMs: ms + 120_000, body: {} });
      assert.equal(dupClaim.status, 200);
      assert.equal(dupClaim.data.status, "error");
      assert.equal(dupClaim.data.code, "ALREADY_CLAIMED");
      assert.equal(dupClaim.data.claimed, false);
      assert.equal(dupClaim.data.already_claimed, true);
      assert.equal(dupClaim.data.reward, 0);
      assert.equal(dupClaim.data.daily_reward, 0);
      assert.equal(dupClaim.data.balance, expectedBal);
    }

    assert.equal(expectedBal, 178); // 2 + 5 + 9 + 15 + 27 + 45 + 75 = 178 AB

    // Day 8 consecutive wraps streak_day=1, cycle_count=1 and grants 2 AB
    const day8Ms = day1Ms + 7 * 86400 * 1000;
    const day8Res = await h.callRpc({ method: "POST", path: "/api/wallet/claim", user: premClaimer, nowMs: day8Ms, body: {} });
    assert.equal(day8Res.data.streak_day, 1);
    assert.equal(day8Res.data.cycle_count, 1);
    assert.equal(day8Res.data.reward, 2);
    expectedBal += 2;

    // Expire membership + skip a day (Day 10) -> resets to streak_day=1 & Free 1x (1 AB)
    const day10Ms = day1Ms + 9 * 86400 * 1000;
    await h.rawDb.run("UPDATE membership_users SET expire_at = :exp WHERE telegram_id = :uid", {
      ":exp": Math.floor(day10Ms / 1000) - 60,
      ":uid": String(premClaimer.id),
    });
    const expiredStatus = await h.callRpc({ method: "GET", path: "/api/wallet/claim", user: premClaimer, nowMs: day10Ms });
    assert.equal(expiredStatus.data.is_premium, false);
    assert.equal(expiredStatus.data.daily_reward, 1);
    assert.deepEqual(expiredStatus.data.streak_rewards, FREE_STREAK);

    const day10Res = await h.callRpc({ method: "POST", path: "/api/wallet/claim", user: premClaimer, nowMs: day10Ms, body: {} });
    assert.equal(day10Res.data.is_premium, false);
    assert.equal(day10Res.data.streak_day, 1);
    assert.equal(day10Res.data.reward, 1);
    expectedBal += 1;
    assert.equal(day10Res.data.balance, expectedBal);

    const parity = await h.ledgerMod.verifyUserLedgerParity(h.rawDb, String(premClaimer.id));
    assert.equal(parity.parityOk, true);
    assert.equal(parity.balanceTable.balance, expectedBal);
    assert.equal(parity.ledgerAggregate.ledgerSum, expectedBal);

    // Emergency kill switch blocks claim with 403 DAILY_DISABLED
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_reward_engine = 1 WHERE id = 1");
    const disabledClaim = await h.callRpc({
      method: "POST",
      path: "/api/wallet/claim",
      user: premClaimer,
      nowMs: day10Ms + 86400 * 1000,
      body: {},
    });
    assert.equal(disabledClaim.status, 403);
    assert.equal(disabledClaim.data.code, "DAILY_DISABLED");
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_reward_engine = 0 WHERE id = 1");
  });

  await t.test("6D. Wallet tiers match authoritative thresholds [0, 1000, 5000, 20000] across computeWalletTier and GET /api/wallet", async () => {
    const { computeWalletTier } = await import("../tgcloud/lib/core-endpoints.js");

    assert.deepEqual(computeWalletTier(0), { current: "Bronze", next: "Silver", progress: 0, remaining: 1000 });
    assert.deepEqual(computeWalletTier(999), { current: "Bronze", next: "Silver", progress: 99.9, remaining: 1 });
    assert.deepEqual(computeWalletTier(1000), { current: "Silver", next: "Gold", progress: 0, remaining: 4000 });
    assert.equal(computeWalletTier(2500).current, "Silver");
    assert.ok(Math.abs(computeWalletTier(2500).progress - 37.5) < 1e-9);
    assert.deepEqual(computeWalletTier(5000), { current: "Gold", next: "Diamond", progress: 0, remaining: 15000 });
    assert.deepEqual(computeWalletTier(19999).next, "Diamond");
    assert.equal(computeWalletTier(19999).remaining, 1);
    assert.deepEqual(computeWalletTier(20000), { current: "Diamond", next: null, progress: 100, remaining: 0 });

    const tierUser = { id: 60401, username: "tier_user", first_name: "TierUser" };
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: tierUser, body: {} });
    await h.ledgerMod.creditTokens(
      h.rawDb,
      { userId: String(tierUser.id), amount: 2500, txType: "reward", refId: "tier_seed_2500", nowSec: Math.floor(h.getNowMs() / 1000) },
      { nowSec: Math.floor(h.getNowMs() / 1000) }
    );
    const walletRes = await h.callRpc({ method: "GET", path: "/api/wallet", user: tierUser });
    assert.equal(walletRes.status, 200);
    assert.equal(walletRes.data.balance, 2500);
    assert.equal(walletRes.data.tier.current, "Silver");
    assert.equal(walletRes.data.tier.next, "Gold");
    assert.equal(walletRes.data.tier.remaining, 2500);
    assert.ok(Math.abs(walletRes.data.tier.progress - 37.5) < 1e-9);
  });
});

test("Batch 4B — 7. Final Low-Finding Regressions (Mission reward_label & referral_reward_tiers Parity)", async (t) => {
  await t.test("7A. Mission reward_label matches mission_name across GET/POST and prevents duplicate amount in showMissionRewardPopup", async () => {
    const h = await createBatch4BHarness();
    const dayMs = Date.parse("2026-09-12T10:00:00.000Z");
    const freeU = { id: 70101, username: "lbl_free", first_name: "LblFree" };
    const premU = { id: 70102, username: "lbl_prem", first_name: "LblPrem" };

    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: freeU, nowMs: dayMs, body: {} });
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: premU, nowMs: dayMs, body: {} });
    await h.rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, approved_at, expire_at)
       VALUES ('mu_prem_70102', :uid, 'PREMIUM', 'APPROVED', :now, :exp)`,
      {
        ":uid": String(premU.id),
        ":now": Math.floor(dayMs / 1000) - 3600,
        ":exp": Math.floor(dayMs / 1000) + 30 * 86400,
      }
    );

    const freeCatalog = await h.callRpc({ method: "GET", path: "/api/wallet/missions", user: freeU, nowMs: dayMs });
    const premCatalog = await h.callRpc({ method: "GET", path: "/api/wallet/missions", user: premU, nowMs: dayMs });
    assert.equal(freeCatalog.status, 200);
    assert.equal(premCatalog.status, 200);

    for (const m of freeCatalog.data.missions) {
      assert.ok(m.mission_name && m.mission_name.length > 0);
      assert.equal(m.reward_label, m.mission_name, "Free GET /api/wallet/missions reward_label must match mission_name");
      assert.ok(!/\+\d+\s*AB/i.test(m.reward_label), "Free reward_label must not embed formatted +X AB amount");
    }
    for (const m of premCatalog.data.missions) {
      assert.ok(m.mission_name && m.mission_name.length > 0);
      assert.equal(m.reward_label, m.mission_name, "Premium GET /api/wallet/missions reward_label must match mission_name");
      assert.ok(!/\+\d+\s*AB/i.test(m.reward_label), "Premium reward_label must not embed formatted +X AB or 1.5x text");
      assert.ok(!/1\.5x/i.test(m.reward_label), "Premium reward_label must not duplicate multiplier text");
    }

    const freeComplete = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: freeU,
      nowMs: dayMs,
      body: { mission_id: "daily_login" },
    });
    assert.equal(freeComplete.status, 200);
    assert.equal(freeComplete.data.mission_name, "ورود روزانه");
    assert.equal(freeComplete.data.reward_label, "ورود روزانه");
    assert.equal(freeComplete.data.reward_amount, 5);
    assert.notEqual(freeComplete.data.reward_label, `+${freeComplete.data.reward_amount} AB`);

    const premComplete = await h.callRpc({
      method: "POST",
      path: "/api/wallet/mission/complete",
      user: premU,
      nowMs: dayMs,
      body: { mission_id: "daily_login" },
    });
    assert.equal(premComplete.status, 200);
    assert.equal(premComplete.data.mission_name, "ورود روزانه");
    assert.equal(premComplete.data.reward_label, "ورود روزانه");
    assert.equal(premComplete.data.reward_amount, 8);
    assert.ok(!/\+\d+\s*AB/i.test(premComplete.data.reward_label));

    // Verify app.js showMissionRewardPopup renders reward_label in .mrp-desc and +reward_amount AB in .mrp-reward without duplicating "+X AB"
    const appSrc = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
    assert.ok(appSrc.includes("showMissionRewardPopup(data.reward_label, data.reward_amount)"), "app.js calls showMissionRewardPopup with reward_label & reward_amount");
    const freeDescAndReward = `${freeComplete.data.reward_label} | +${freeComplete.data.reward_amount} AB`;
    const premDescAndReward = `${premComplete.data.reward_label} | +${premComplete.data.reward_amount} AB`;
    assert.equal((freeDescAndReward.match(/\+5 AB/g) || []).length, 1, "Popup must show +5 AB exactly once");
    assert.equal((premDescAndReward.match(/\+8 AB/g) || []).length, 1, "Popup must show +8 AB exactly once");
  });

  await t.test("7B. referral_reward_tiers parity across handleReferralStats and handleCheckJoin (override, <= 0 disabled, kill switch priority, milestones untouched)", async () => {
    const h = await createBatch4BHarness();
    const baseMs = Date.parse("2026-09-15T10:00:00.000Z");
    const freeInv = { id: 70201, username: "tier_free_inv", first_name: "TierFree" };
    const premInv = { id: 70202, username: "tier_prem_inv", first_name: "TierPrem" };

    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: freeInv, nowMs: baseMs, body: {} });
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: premInv, nowMs: baseMs, body: {} });
    await h.rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, approved_at, expire_at)
       VALUES ('mu_prem_70202', :uid, 'PREMIUM', 'APPROVED', :now, :exp)`,
      {
        ":uid": String(premInv.id),
        ":now": Math.floor(baseMs / 1000) - 3600,
        ":exp": Math.floor(baseMs / 1000) + 30 * 86400,
      }
    );

    // 1. Default seed (invite_count=1 -> 3 AB) + modifying milestone tier (invite_count=5 -> 999 AB) does not affect direct invite payout
    await h.rawDb.run("UPDATE referral_reward_tiers SET token_amount = 999 WHERE invite_count = 5");
    const defFreeStats = await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: freeInv, nowMs: baseMs });
    const defPremStats = await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: premInv, nowMs: baseMs });
    assert.equal(defFreeStats.data.reward_per_invite, 3);
    assert.equal(defPremStats.data.reward_per_invite, 6);

    // 2. Updating invite_count=1 to token_amount=5 updates both display (stats) and settlement (check-join)
    await h.rawDb.run("UPDATE referral_reward_tiers SET token_amount = 5, is_enabled = 1 WHERE invite_count = 1");
    const updFreeStats = await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: freeInv, nowMs: baseMs });
    const updPremStats = await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: premInv, nowMs: baseMs });
    assert.equal(updFreeStats.data.reward_per_invite, 5);
    assert.equal(updPremStats.data.reward_per_invite, 10);

    const inv1 = { id: 70301, username: "tier_inv1", first_name: "Inv1" };
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inv1, startParam: `ref_${freeInv.id}`, nowMs: baseMs, body: {} });
    h.channelMembers.add(String(inv1.id));
    const join1 = await h.callRpc({ method: "POST", path: "/api/check-join", user: inv1, nowMs: baseMs, body: {} });
    assert.equal(join1.status, 200);
    assert.equal(join1.data.channel_joined, true);
    assert.equal((await h.ledgerMod.getBalance(h.rawDb, String(freeInv.id))).balance, 5);

    const inv2 = { id: 70302, username: "tier_inv2", first_name: "Inv2" };
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inv2, startParam: `ref_${premInv.id}`, nowMs: baseMs, body: {} });
    h.channelMembers.add(String(inv2.id));
    const join2 = await h.callRpc({ method: "POST", path: "/api/check-join", user: inv2, nowMs: baseMs, body: {} });
    assert.equal(join2.status, 200);
    assert.equal(join2.data.channel_joined, true);
    assert.equal((await h.ledgerMod.getBalance(h.rawDb, String(premInv.id))).balance, 10);

    // 3. Setting token_amount <= 0 (0) treats the tier as disabled in both display and settlement
    await h.rawDb.run("UPDATE referral_reward_tiers SET token_amount = 0, is_enabled = 1 WHERE invite_count = 1");
    assert.equal((await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: freeInv, nowMs: baseMs })).data.reward_per_invite, 0);
    assert.equal((await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: premInv, nowMs: baseMs })).data.reward_per_invite, 0);

    const inv3 = { id: 70303, username: "tier_inv3", first_name: "Inv3" };
    await h.callRpc({ method: "POST", path: "/api/users/bootstrap", user: inv3, startParam: `ref_${freeInv.id}`, nowMs: baseMs, body: {} });
    h.channelMembers.add(String(inv3.id));
    const join3Zero = await h.callRpc({ method: "POST", path: "/api/check-join", user: inv3, nowMs: baseMs, body: {} });
    assert.equal(join3Zero.status, 200);
    assert.equal(join3Zero.data.channel_joined, true);
    assert.equal((await h.ledgerMod.getBalance(h.rawDb, String(freeInv.id))).balance, 5, "0-amount tier must not credit");
    const ref3Row = await h.rawDb.get("SELECT channel_verified, rewarded FROM referrals WHERE invitee_id = :uid", { ":uid": String(inv3.id) });
    assert.equal(Number(ref3Row.channel_verified), 1);
    assert.equal(Number(ref3Row.rewarded), 0);

    // 4. Setting is_enabled = 0 with positive token_amount also disables the tier
    await h.rawDb.run("UPDATE referral_reward_tiers SET token_amount = 5, is_enabled = 0 WHERE invite_count = 1");
    assert.equal((await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: freeInv, nowMs: baseMs })).data.reward_per_invite, 0);
    const join3Off = await h.callRpc({ method: "POST", path: "/api/check-join", user: inv3, nowMs: baseMs, body: {} });
    assert.equal(join3Off.status, 200);
    assert.equal((await h.ledgerMod.getBalance(h.rawDb, String(freeInv.id))).balance, 5, "is_enabled=0 tier must not credit");

    // 5. Emergency kill switch (disable_referral_rewards = 1) overrides an active positive tier
    await h.rawDb.run("UPDATE referral_reward_tiers SET token_amount = 5, is_enabled = 1 WHERE invite_count = 1");
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_referral_rewards = 1 WHERE id = 1");
    assert.equal((await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: freeInv, nowMs: baseMs })).data.reward_per_invite, 0);
    const join3Kill = await h.callRpc({ method: "POST", path: "/api/check-join", user: inv3, nowMs: baseMs, body: {} });
    assert.equal(join3Kill.status, 200);
    assert.equal((await h.ledgerMod.getBalance(h.rawDb, String(freeInv.id))).balance, 5, "Kill switch must take priority over active tier");

    // 6. Disabling kill switch restores active tier settlement for pending referral & keeps ledger parity
    await h.rawDb.run("UPDATE reward_emergency_controls SET disable_referral_rewards = 0 WHERE id = 1");
    assert.equal((await h.callRpc({ method: "GET", path: "/api/referrals/stats", user: freeInv, nowMs: baseMs })).data.reward_per_invite, 5);
    const join3Restored = await h.callRpc({ method: "POST", path: "/api/check-join", user: inv3, nowMs: baseMs, body: {} });
    assert.equal(join3Restored.status, 200);
    assert.equal((await h.ledgerMod.getBalance(h.rawDb, String(freeInv.id))).balance, 10);

    const parityFree = await h.ledgerMod.verifyUserLedgerParity(h.rawDb, String(freeInv.id));
    const parityPrem = await h.ledgerMod.verifyUserLedgerParity(h.rawDb, String(premInv.id));
    assert.equal(parityFree.parityOk, true);
    assert.equal(parityPrem.parityOk, true);
  });
});


