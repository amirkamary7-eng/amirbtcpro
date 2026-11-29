"use strict";

/**
 * Batch 1 — User API Parity & Security Verification Suite
 *
 * Covers all 6 Batch 1 domains in Telegram Serverless (`tgcloud/`):
 * 1. VIP Membership: status, requirement (SEC-08), bilingual rules, rules acceptance,
 *    state-machine transitions, duplicate request/UID checks, audit logs, welcome-shown, R33 fence
 * 2. Campaigns: list/detail, effective_status, registration state, duplicate prevention, R33 fence
 * 3. Referrals: real stats (reward_per_invite, total_earned, pending, last_referral_at),
 *    paginated history/list, real leaderboard
 * 4. Content & Ads: bilingual fa/en content allowlist, super-admin-only updates,
 *    required-channels join, hardened ad_images endpoint (magic bytes, nosniff, CSP, fail-closed CORS)
 * 5. Maintenance: durable SQLite persistence across instances, system.maintenance RBAC, notif-texts
 * 6. Analyses: featured (max 5), stats, real pagination, version/unchanged contract, PII stripping, image URL guard
 * 7. RPC Gateway (incl. base64 binary image envelope) & V8 Isolate Purity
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
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function fetch(...args) { return await globalThis.fetch(...args); } export default fetch;",
      };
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

// Valid 1x1 transparent PNG (67 bytes)
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

async function setupContext(options = {}) {
  const sqlite = options.sqlite || new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  if (!options.skipMigrate) {
    await migrateUp(rawDb);
  }

  const { createTelegramServerlessApp } = await import("../tgcloud/lib/router.js");
  const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
  const { signTelegramWebAppInitData } = await import("../tgcloud/lib/security-boundary.js");
  const { setSecret, INTERNAL_VAULT_ACCESS } = await import("../tgcloud/lib/secrets-vault.js");
  const walletLedger = await import("../tgcloud/lib/wallet-ledger.js");

  const botToken = "1234567890:TEST_BOT_TOKEN_BATCH1_PARITY";
  if (!options.skipMigrate) {
    await setSecret(
      rawDb,
      { keyName: "BOT_TOKEN", secretVal: botToken, description: "Batch 1 test bot token" },
      { callerToken: INTERNAL_VAULT_ACCESS }
    );
  }

  let currentNowMs = options.nowMs || Date.UTC(2026, 10, 15, 10, 0, 0);
  const appOpts = {
    rawDb,
    nowMs: () => currentNowMs,
    ...(options.webAppUrl !== undefined ? { webAppUrl: options.webAppUrl } : {}),
  };
  const baseApp = createTelegramServerlessApp(appOpts);
  const app = {
    handleRequest(req) {
      return baseApp.handleRequest({ nowMs: currentNowMs, ...req });
    },
  };
  const rpcHandler = createRpcEndpointHandler(appOpts);

  async function signUser(user) {
    const authDate = Math.floor(currentNowMs / 1000);
    return await signTelegramWebAppInitData(user, botToken, { authDate });
  }

  async function authedReq(method, url, user, body = undefined, extraHeaders = {}) {
    const initData = await signUser(user);
    return await app.handleRequest({
      method,
      url,
      headers: {
        "x-telegram-init-data": initData,
        ...extraHeaders,
      },
      ...(body !== undefined ? { body } : {}),
    });
  }

  async function callRpc(method, url, user, body = undefined) {
    const res = await rpcHandler(
      {
        method,
        path: url,
        ...(body !== undefined ? { body } : {}),
      },
      user
        ? {
            initData: {
              user,
              auth_date: Math.floor(currentNowMs / 1000),
            },
          }
        : {}
    );
    return res;
  }

  async function seedUser(user) {
    const nowSec = Math.floor(currentNowMs / 1000);
    await rawDb.run(
      `INSERT OR IGNORE INTO users (telegram_id, username, first_name, last_name, created_at, updated_at)
       VALUES (:uid, :uname, :fname, :lname, :nowSec, :nowSec)`,
      {
        ":uid": String(user.id),
        ":uname": user.username || null,
        ":fname": user.first_name || "User",
        ":lname": user.last_name || null,
        ":nowSec": nowSec,
      }
    );
  }

  async function seedAdmin(user, role = "admin", permissions = []) {
    await seedUser(user);
    const nowSec = Math.floor(currentNowMs / 1000);
    await rawDb.run(
      `INSERT OR REPLACE INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:uid, :role, :perms, 1, :nowSec, :nowSec)`,
      {
        ":uid": String(user.id),
        ":role": role,
        ":perms": JSON.stringify(permissions),
        ":nowSec": nowSec,
      }
    );
  }

  async function setMaintenanceLock(active) {
    const nowSec = Math.floor(currentNowMs / 1000);
    if (active) {
      await rawDb.run(
        `INSERT OR REPLACE INTO app_content (id, title, sections, version, updated_at)
         VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, '1', :nowSec)`,
        {
          ":sec": JSON.stringify({ locked: true, expires_at: nowSec + 3600 }),
          ":nowSec": nowSec,
        }
      );
    } else {
      await rawDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);
    }
  }

  return {
    sqlite,
    rawDb,
    app,
    rpcHandler,
    walletLedger,
    signUser,
    authedReq,
    callRpc,
    seedUser,
    seedAdmin,
    setMaintenanceLock,
    getNowMs: () => currentNowMs,
    setNowMs: (ms) => {
      currentNowMs = ms;
    },
  };
}

// ============================================================================
// SECTION 1: VIP Membership
// ============================================================================
describe("Batch 1.1 — VIP Membership Parity, State Machine & R33 Fencing", () => {
  it("enforces rules acceptance, SEC-08 URL validation, duplicate checks, state transitions, welcome-shown, and R33 fence", async () => {
    const ctx = await setupContext();
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const alice = { id: 1001, username: "alice_vip", first_name: "Alice" };
    const bob = { id: 1002, username: "bob_vip", first_name: "Bob" };

    // Clear any migration-seeded active requirement/rules before seeding test fixtures
    await ctx.rawDb.run(`DELETE FROM membership_requirements`);
    await ctx.rawDb.run(`DELETE FROM membership_rules`);

    // Seed active requirement with unsafe URL first to verify SEC-08 sanitization
    await ctx.rawDb.run(
      `INSERT INTO membership_requirements
         (id, version, label, exchange_name, exchange_register_url, uid_label, referral_code, requires_first_trade, required_volume, reward_level, grace_period_days, status, created_at, updated_at)
       VALUES ('req_v1', 1, 'Bitunix VIP', 'Bitunix', 'javascript:alert(1)', 'UID', 'AMIRVIP', 1, 500, 'PREMIUM', 14, 'ACTIVE', :now, :now)`,
      { ":now": nowSec }
    );

    // Seed bilingual active rules v2
    await ctx.rawDb.run(
      `INSERT INTO membership_rules
         (id, version, title, body_markdown, summary, title_en, body_markdown_en, summary_en, status, effective_at, created_at, updated_at)
       VALUES ('rules_v2', 2, 'قوانین عضویت', 'متن قوانین فارسی', 'خلاصه فارسی', 'VIP Rules', 'English rules body', 'English summary', 'ACTIVE', :now, :now, :now)`,
      { ":now": nowSec }
    );

    // 1. Requirement sanitizes unsafe javascript: URL to empty string
    const reqBadUrlRes = await ctx.authedReq("GET", "/api/membership/requirement", alice);
    assert.equal(reqBadUrlRes.status, 200);
    const reqBadUrlJson = await reqBadUrlRes.json();
    assert.equal(reqBadUrlJson.data.active, true);
    assert.equal(reqBadUrlJson.data.exchange_register_url, "");

    // Update requirement to safe HTTPS URL
    await ctx.rawDb.run(
      `UPDATE membership_requirements SET exchange_register_url = 'https://www.bitunix.com/register?vipCode=AMIRVIP' WHERE id = 'req_v1'`
    );
    const reqGoodRes = await ctx.authedReq("GET", "/api/membership/requirement", alice);
    const reqGoodJson = await reqGoodRes.json();
    assert.equal(
      reqGoodJson.data.exchange_register_url,
      "https://www.bitunix.com/register?vipCode=AMIRVIP"
    );

    // 2. Bilingual rules endpoint
    const rulesFa = await (await ctx.authedReq("GET", "/api/membership/rules?lang=fa", alice)).json();
    assert.equal(rulesFa.data.title, "قوانین عضویت");
    const rulesEn = await (await ctx.authedReq("GET", "/api/membership/rules?lang=en", alice)).json();
    assert.equal(rulesEn.data.title, "VIP Rules");
    assert.equal(rulesEn.data.body_markdown, "English rules body");

    // 3. Rules accepted status before acceptance
    const accBefore = await (await ctx.authedReq("GET", "/api/membership/rules/accepted", alice)).json();
    assert.equal(accBefore.data.has_accepted, false);
    assert.equal(accBefore.data.rules_version, 2);

    // 4. Submitting request before accepting rules -> 403 RULES_NOT_ACCEPTED (with active_version)
    const preAcceptRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX123456",
    });
    assert.equal(preAcceptRes.status, 403);
    const preAcceptJson = await preAcceptRes.json();
    assert.equal(preAcceptJson.code, "RULES_NOT_ACCEPTED");
    assert.equal(preAcceptJson.active_version, 2);
    assert.equal(preAcceptJson.required_rules_version, 2);

    // 5. Invalid rules_version -> 400; wrong active version -> 409 RULES_NOT_ACTIVE; valid v2 -> 200
    const badVerRes = await ctx.authedReq("POST", "/api/membership/rules/accept", alice, {
      rules_version: "invalid!",
    });
    assert.equal(badVerRes.status, 400);
    const wrongVerRes = await ctx.authedReq("POST", "/api/membership/rules/accept", alice, {
      rules_version: 1,
    });
    assert.equal(wrongVerRes.status, 409);
    const wrongVerJson = await wrongVerRes.json();
    assert.equal(wrongVerJson.code, "RULES_NOT_ACTIVE");
    assert.equal(wrongVerJson.active_version, 2);
    assert.equal(wrongVerJson.requested_version, 1);
    const okAcceptRes = await ctx.authedReq("POST", "/api/membership/rules/accept", alice, {
      rules_version: 2,
    });
    assert.equal(okAcceptRes.status, 200);
    assert.equal((await okAcceptRes.json()).data.accepted, true);

    const accAfter = await (await ctx.authedReq("GET", "/api/membership/rules/accepted", alice)).json();
    assert.equal(accAfter.data.has_accepted, true);

    // 6. Exchange mismatch -> 403; invalid UID -> 400
    const badUidRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "ab",
    });
    assert.equal(badUidRes.status, 400);
    const wrongExRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Binance",
      exchange_uid: "BTX123456",
    });
    assert.equal(wrongExRes.status, 403);
    assert.equal((await wrongExRes.json()).code, "EXCHANGE_NOT_MATCHING_REQUIREMENT");

    // 7. Valid submission -> 201, persists request, membership_users PENDING, and audit log
    const submitRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX123456",
      note: "Registered via link",
    });
    assert.equal(submitRes.status, 201);
    const submitJson = await submitRes.json();
    assert.equal(submitJson.ok, true);
    assert.equal(submitJson.membership_status, "PENDING");
    assert.equal(submitJson.data.rules_version, 2);

    const statusPending = await (await ctx.authedReq("GET", "/api/membership/status", alice)).json();
    assert.equal(statusPending.data.status, "PENDING");
    assert.equal(statusPending.data.rules_accepted, true);
    assert.equal(statusPending.data.latest_request.exchange_uid, "BTX123456");
    assert.equal(statusPending.data.active_cosmetic, null);

    // Seed an active profile cosmetic and verify GET /api/membership/status includes data.active_cosmetic
    await ctx.rawDb.run(
      `INSERT INTO profile_cosmetics (id, cosmetic_key, title, description, rarity, type, token_cost, premium_required, active, metadata, created_at, updated_at)
       VALUES ('cos_gold_aura', 'gold_aura', 'Gold Aura', 'Golden ring', 'legendary', 'frame', 50, 1, 1, '{"ring":"#FFD700"}', :now, :now)`,
      { ":now": nowSec }
    );
    await ctx.rawDb.run(
      `INSERT INTO user_cosmetic_ownership (id, user_id, cosmetic_id, tokens_spent, is_active, purchased_at, activated_at, created_at, updated_at)
       VALUES ('uco_alice_1', '1001', 'cos_gold_aura', 50, 1, :now, :now, :now, :now)`,
      { ":now": nowSec }
    );
    const statusWithCosmetic = await (await ctx.authedReq("GET", "/api/membership/status", alice)).json();
    assert.deepEqual(statusWithCosmetic.data.active_cosmetic, {
      cosmetic_id: "cos_gold_aura",
      cosmetic_key: "gold_aura",
      title: "Gold Aura",
      rarity: "legendary",
      metadata: { ring: "#FFD700" },
    });

    const auditRow = await ctx.rawDb.get(
      `SELECT action, status_before, status_after FROM membership_audit_logs WHERE target_telegram_id = '1001' LIMIT 1`
    );
    assert.equal(auditRow.action, "USER_SUBMIT_REQUEST");
    assert.equal(auditRow.status_before, "INACTIVE");
    assert.equal(auditRow.status_after, "PENDING");

    // 8. Duplicate pending request -> 409 DUPLICATE_REQUEST
    const dupReqRes = await ctx.authedReq("POST", "/api/membership/UID", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX999999",
    });
    assert.equal(dupReqRes.status, 409);
    assert.equal((await dupReqRes.json()).code, "DUPLICATE_REQUEST");

    // 9. Duplicate UID by Bob -> 409 DUPLICATE_UID
    await ctx.authedReq("POST", "/api/membership/accept-rules", bob, { rules_version: 2 });
    const dupUidRes = await ctx.authedReq("POST", "/api/membership/request", bob, {
      exchange_name: "Bitunix",
      exchange_uid: "btx123456",
    });
    assert.equal(dupUidRes.status, 409);
    assert.equal((await dupUidRes.json()).code, "DUPLICATE_UID");

    // 10. State-machine transitions: APPROVED -> 409, SUSPENDED -> 409, EXPIRED -> allowed
    await ctx.rawDb.run(`UPDATE membership_requests SET status = 'APPROVED' WHERE telegram_id = '1001'`);
    await ctx.rawDb.run(
      `UPDATE membership_users SET membership_level = 'PREMIUM', membership_status = 'APPROVED', expire_at = :exp WHERE telegram_id = '1001'`,
      { ":exp": nowSec + 86400 }
    );
    const approvedRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX222222",
    });
    assert.equal(approvedRes.status, 409);
    const approvedJson = await approvedRes.json();
    assert.equal(approvedJson.code, "INVALID_TRANSITION");
    assert.equal(approvedJson.reason, "ALREADY_APPROVED");
    assert.deepEqual(approvedJson.details, {
      from: "APPROVED",
      to: "PENDING",
      reason: "ALREADY_APPROVED",
    });

    await ctx.rawDb.run(
      `UPDATE membership_users SET membership_status = 'SUSPENDED' WHERE telegram_id = '1001'`
    );
    const suspendedRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX222222",
    });
    assert.equal(suspendedRes.status, 409);
    const suspendedJson = await suspendedRes.json();
    assert.equal(suspendedJson.code, "INVALID_TRANSITION");
    assert.equal(suspendedJson.reason, "ACCOUNT_SUSPENDED");
    assert.deepEqual(suspendedJson.details, {
      from: "SUSPENDED",
      to: "PENDING",
      reason: "ACCOUNT_SUSPENDED",
    });

    // Expired APPROVED membership transitions cleanly to EXPIRED and allows re-submission
    await ctx.rawDb.run(
      `UPDATE membership_users SET membership_status = 'APPROVED', expire_at = :past WHERE telegram_id = '1001'`,
      { ":past": nowSec - 60 }
    );
    const expiredStatus = await (await ctx.authedReq("GET", "/api/membership/status", alice)).json();
    assert.equal(expiredStatus.data.status, "EXPIRED");
    assert.equal(expiredStatus.data.level, "FREE");

    const resubmitRes = await ctx.authedReq("POST", "/api/membership/request", alice, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX777777",
    });
    assert.equal(resubmitRes.status, 201);

    // 11. Request history
    const historyJson = await (await ctx.authedReq("GET", "/api/membership/request", alice)).json();
    assert.equal(historyJson.requests.length, 2);

    // 12. Persistent welcome-shown
    const welcomeRes = await ctx.authedReq("POST", "/api/membership/welcome-shown", alice, {});
    assert.equal(welcomeRes.status, 200);
    assert.equal((await welcomeRes.json()).welcome_shown, true);
    const afterWelcome = await (await ctx.authedReq("GET", "/api/membership/status", alice)).json();
    assert.equal(afterWelcome.data.welcomeShown, true);
    assert.equal(afterWelcome.data.welcome_shown, true);

    // 13. R33 writer fencing blocks writes with 503
    await ctx.setMaintenanceLock(true);
    const fencedWelcome = await ctx.authedReq("POST", "/api/membership/welcome-shown", bob, {});
    assert.equal(fencedWelcome.status, 503);
    const fencedSubmit = await ctx.authedReq("POST", "/api/membership/request", bob, {
      exchange_name: "Bitunix",
      exchange_uid: "BTX555555",
    });
    assert.equal(fencedSubmit.status, 503);
    await ctx.setMaintenanceLock(false);
  });

  it("prevents duplicate pending requests and duplicate exchange UIDs atomically under concurrent submissions", async () => {
    const ctx = await setupContext();
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const carol = { id: 1003, username: "carol_race", first_name: "Carol" };
    const dave = { id: 1004, username: "dave_race", first_name: "Dave" };
    const erin = { id: 1005, username: "erin_race", first_name: "Erin" };

    await ctx.rawDb.run(`DELETE FROM membership_requirements`);
    await ctx.rawDb.run(`DELETE FROM membership_rules`);
    await ctx.rawDb.run(
      `INSERT INTO membership_requirements
         (id, version, label, exchange_name, exchange_register_url, uid_label, referral_code, requires_first_trade, required_volume, reward_level, grace_period_days, status, created_at, updated_at)
       VALUES ('req_race', 1, 'Bitunix VIP', 'Bitunix', 'https://www.bitunix.com/register?vipCode=RACE', 'UID', 'RACE', 1, 500, 'PREMIUM', 14, 'ACTIVE', :now, :now)`,
      { ":now": nowSec }
    );
    await ctx.rawDb.run(
      `INSERT INTO membership_rules
         (id, version, title, body_markdown, status, effective_at, created_at, updated_at)
       VALUES ('rules_race', 1, 'Rules', 'Body', 'ACTIVE', :now, :now, :now)`,
      { ":now": nowSec }
    );

    await ctx.authedReq("POST", "/api/membership/rules/accept", carol, { rules_version: 1 });
    await ctx.authedReq("POST", "/api/membership/rules/accept", dave, { rules_version: 1 });
    await ctx.authedReq("POST", "/api/membership/rules/accept", erin, { rules_version: 1 });

    // 1. Same user submits two concurrent requests with different UIDs -> exactly one 201, one 409 DUPLICATE_REQUEST
    const [cRes1, cRes2] = await Promise.all([
      ctx.authedReq("POST", "/api/membership/request", carol, {
        exchange_name: "Bitunix",
        exchange_uid: "CAROL_UID_1",
      }),
      ctx.authedReq("POST", "/api/membership/request", carol, {
        exchange_name: "Bitunix",
        exchange_uid: "CAROL_UID_2",
      }),
    ]);
    const cBodies = await Promise.all([cRes1.json(), cRes2.json()]);
    const cStatuses = [cRes1.status, cRes2.status].sort((a, b) => a - b);
    assert.deepEqual(cStatuses, [201, 409]);
    const cConflict = cRes1.status === 409 ? cBodies[0] : cBodies[1];
    assert.equal(cConflict.code, "DUPLICATE_REQUEST");
    const carolPendingCount = await ctx.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM membership_requests WHERE telegram_id = '1003' AND status = 'PENDING'`
    );
    assert.equal(Number(carolPendingCount.cnt), 1);

    // 2. Two different users submit the same exchange UID (different casing) concurrently -> exactly one 201, one 409 DUPLICATE_UID
    const [uRes1, uRes2] = await Promise.all([
      ctx.authedReq("POST", "/api/membership/request", dave, {
        exchange_name: "Bitunix",
        exchange_uid: "SHARED_UID_999",
      }),
      ctx.authedReq("POST", "/api/membership/request", erin, {
        exchange_name: "Bitunix",
        exchange_uid: "shared_uid_999",
      }),
    ]);
    const uBodies = await Promise.all([uRes1.json(), uRes2.json()]);
    const uStatuses = [uRes1.status, uRes2.status].sort((a, b) => a - b);
    assert.deepEqual(uStatuses, [201, 409]);
    const uConflict = uRes1.status === 409 ? uBodies[0] : uBodies[1];
    assert.equal(uConflict.code, "DUPLICATE_UID");
    const sharedUidCount = await ctx.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM membership_requests WHERE LOWER(exchange_uid) = 'shared_uid_999'`
    );
    assert.equal(Number(sharedUidCount.cnt), 1);
  });
});

// ============================================================================
// SECTION 2: Campaigns
// ============================================================================
describe("Batch 1.2 — Campaigns Listing, Effective Status, Registration & Duplicate Prevention", () => {
  it("computes effective_status, tracks user registration, prevents duplicates, and enforces R33 fence", async () => {
    const ctx = await setupContext();
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const user = { id: 2001, username: "camp_user", first_name: "Camp" };

    const seedCamp = async (id, status, startsAt, endsAt) => {
      await ctx.rawDb.run(
        `INSERT INTO promo_campaigns
           (id, title_fa, title_en, summary_fa, summary_en, starts_at, ends_at, status, created_at, updated_at)
         VALUES (:id, :tfa, :ten, 'خلاصه', 'Summary', :s, :e, :st, :now, :now)`,
        {
          ":id": id,
          ":tfa": `کمپین ${id}`,
          ":ten": `Campaign ${id}`,
          ":s": startsAt,
          ":e": endsAt,
          ":st": status,
          ":now": nowSec,
        }
      );
    };

    await seedCamp("camp_active", "PUBLISHED", nowSec - 3600, nowSec + 3600);
    await seedCamp("camp_upcoming", "PUBLISHED", nowSec + 3600, nowSec + 7200);
    await seedCamp("camp_ended", "PUBLISHED", nowSec - 7200, nowSec - 3600);
    await seedCamp("camp_stopped", "STOPPED", nowSec - 3600, nowSec + 3600);
    await seedCamp("camp_draft", "DRAFT", nowSec - 3600, nowSec + 3600);
    await seedCamp("camp_deleted", "DELETED", nowSec - 3600, nowSec + 3600);

    // 1. Listing excludes DRAFT and DELETED and orders ACTIVE > UPCOMING > ENDED > STOPPED
    const listRes = await ctx.authedReq("GET", "/api/campaigns", user);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.deepEqual(
      listJson.campaigns.map((c) => [c.id, c.effective_status]),
      [
        ["camp_active", "ACTIVE"],
        ["camp_upcoming", "UPCOMING"],
        ["camp_ended", "ENDED"],
        ["camp_stopped", "STOPPED"],
      ]
    );
    assert.equal(listJson.campaigns[0].registered, false);
    assert.equal(listJson.campaigns[0].registration_count, 0);

    // 2. Detail hides DRAFT (404) and returns ACTIVE detail (200)
    assert.equal((await ctx.authedReq("GET", "/api/campaigns/camp_draft", user)).status, 404);
    const detailRes = await ctx.authedReq("GET", "/api/campaigns/camp_active", user);
    assert.equal(detailRes.status, 200);
    assert.equal((await detailRes.json()).campaign.effective_status, "ACTIVE");

    // 3. Cannot register for STOPPED, UPCOMING, or ENDED (409)
    assert.equal(
      (await (await ctx.authedReq("POST", "/api/campaigns/camp_stopped/register", user)).json()).code,
      "CAMPAIGN_STOPPED"
    );
    assert.equal(
      (await (await ctx.authedReq("POST", "/api/campaigns/camp_upcoming/register", user)).json()).code,
      "CAMPAIGN_NOT_STARTED"
    );
    assert.equal(
      (await (await ctx.authedReq("POST", "/api/campaigns/camp_ended/register", user)).json()).code,
      "CAMPAIGN_ENDED"
    );

    // 4. First registration succeeds, second is idempotent without duplicate row
    const reg1 = await (await ctx.authedReq("POST", "/api/campaigns/camp_active/register", user)).json();
    assert.equal(reg1.registered, true);
    assert.equal(reg1.already_registered, false);

    const reg2 = await (await ctx.authedReq("POST", "/api/campaigns/camp_active/register", user)).json();
    assert.equal(reg2.registered, true);
    assert.equal(reg2.already_registered, true);
    assert.equal(reg2.registration_id, reg1.registration_id);

    const countRow = await ctx.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM promo_campaign_registrations WHERE campaign_id = 'camp_active'`
    );
    assert.equal(Number(countRow.cnt), 1);

    const afterList = await (await ctx.authedReq("GET", "/api/campaigns", user)).json();
    assert.equal(afterList.campaigns[0].registered, true);
    assert.equal(afterList.campaigns[0].is_registered, true);
    assert.equal(afterList.campaigns[0].registration_count, 1);

    // 5. R33 fence blocks new registration with 503
    const user2 = { id: 2002, username: "camp_user2", first_name: "Camp2" };
    await ctx.setMaintenanceLock(true);
    const fencedRes = await ctx.authedReq("POST", "/api/campaigns/camp_active/register", user2);
    assert.equal(fencedRes.status, 503);
    assert.equal((await fencedRes.json()).code, "CAMPAIGN_REGISTER_FENCED");
    await ctx.setMaintenanceLock(false);
  });
});

// ============================================================================
// SECTION 3: Referrals
// ============================================================================
describe("Batch 1.3 — Referrals Stats, Paginated History & Real Leaderboard", () => {
  it("computes real stats, reward_per_invite (Free vs Premium), ledger total_earned, history, and leaderboard", async () => {
    const ctx = await setupContext();
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const inviter1 = { id: 3001, username: "top_inviter", first_name: "Top" };
    const inviter2 = { id: 3002, username: "second_inviter", first_name: "Second" };
    await ctx.seedUser(inviter1);
    await ctx.seedUser(inviter2);

    for (let i = 1; i <= 5; i++) {
      await ctx.seedUser({ id: 3100 + i, username: `invitee_${i}`, first_name: `Invitee ${i}` });
    }

    // Inviter 1: 2 rewarded active, 1 pending active, 1 flagged, 1 reversed (was previously rewarded=1 -> must NOT count as rewarded)
    await ctx.rawDb.run(
      `INSERT INTO referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source, created_at, updated_at) VALUES
       ('3001', '3101', 1, 1, 'active', 'direct', :t1, :t1),
       ('3001', '3102', 1, 1, 'active', 'direct', :t2, :t2),
       ('3001', '3103', 0, 0, 'active', 'direct', :t3, :t3),
       ('3001', '3104', 0, 0, 'flagged', 'direct', :t4, :t4),
       ('3001', '3105', 1, 1, 'reversed', 'direct', :t5, :t5)`,
      {
        ":t1": nowSec - 500,
        ":t2": nowSec - 400,
        ":t3": nowSec - 300,
        ":t4": nowSec - 200,
        ":t5": nowSec - 100,
      }
    );

    // Inviter 2: 1 rewarded active
    await ctx.seedUser({ id: 3201, username: "inv2_sub", first_name: "Sub" });
    await ctx.rawDb.run(
      `INSERT INTO referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source, created_at, updated_at)
       VALUES ('3002', '3201', 1, 1, 'active', 'direct', :t, :t)`,
      { ":t": nowSec - 50 }
    );

    // Seed real referral ledger earnings + negative referral_reversal clawback + non-referral row
    await ctx.rawDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, created_at) VALUES
       ('3001', 3, 'referral_reward', 'Invite 1', 'ref_3101', 'completed', :t1),
       ('3001', 6, 'referral_tier', 'Tier bonus', 'ref_tier_1', 'completed', :t2),
       ('3001', -3, 'referral_reversal', 'Clawback 3105', 'ref_rev_3105', 'completed', :t2),
       ('3001', 5, 'daily_checkin', 'Checkin', 'chk_1', 'completed', :t2),
       ('3002', 10, 'daily_checkin', 'Checkin buffer', 'chk_inv2', 'completed', :t1),
       ('3002', 3, 'referral_reward', 'Invite inv2', 'ref_3201', 'completed', :t1),
       ('3002', -10, 'referral_reversal', 'Over-reversal clamp test', 'ref_rev_3201', 'completed', :t2)`,
      { ":t1": nowSec - 450, ":t2": nowSec - 350 }
    );

    // 1. Free user stats (net total_earned = 3 + 6 - 3 = 6; reversed row with rewarded=1 excluded from rewarded)
    const statsFree = await (await ctx.authedReq("GET", "/api/referrals/stats", inviter1)).json();
    assert.equal(statsFree.total, 5);
    assert.equal(statsFree.active, 2);
    assert.equal(statsFree.rewarded, 2);
    assert.equal(statsFree.pending, 1);
    assert.equal(statsFree.flagged, 1);
    assert.equal(statsFree.reversed, 1);
    assert.equal(statsFree.reward_per_invite, 3);
    assert.equal(statsFree.total_earned, 6);
    assert.equal(statsFree.last_referral_at, new Date((nowSec - 100) * 1000).toISOString());

    // Reversals exceeding positive referral credits clamp cleanly to 0 (never negative)
    const statsInv2 = await (await ctx.authedReq("GET", "/api/referrals/stats", inviter2)).json();
    assert.equal(statsInv2.total_earned, 0);

    // 2. Upgrade inviter1 to APPROVED Premium -> reward_per_invite becomes 6
    await ctx.rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, created_at, updated_at)
       VALUES ('mu_3001', '3001', 'PREMIUM', 'APPROVED', :exp, :now, :now)`,
      { ":exp": nowSec + 86400, ":now": nowSec }
    );
    const statsPrem = await (await ctx.authedReq("GET", "/api/referral/summary", inviter1)).json();
    assert.equal(statsPrem.reward_per_invite, 6);

    // 3. Dedicated paginated history (/api/referrals/history & /api/referral/list)
    const histPage1 = await (await ctx.authedReq("GET", "/api/referrals/history?limit=2&offset=0", inviter1)).json();
    assert.equal(histPage1.total, 5);
    assert.equal(histPage1.referrals.length, 2);
    assert.equal(histPage1.hasMore, true);
    assert.equal(histPage1.referrals[0].invitee_username, "invitee_5");

    const histPage3 = await (await ctx.authedReq("GET", "/api/referral/list?limit=2&offset=4", inviter1)).json();
    assert.equal(histPage3.referrals.length, 1);
    assert.equal(histPage3.hasMore, false);

    // 4. Real leaderboard excludes flagged/reversed rows and ranks by active/total active invites
    const lb = await (await ctx.authedReq("GET", "/api/referrals/leaderboard?limit=10", inviter1)).json();
    assert.equal(lb.leaderboard.length, 2);
    assert.equal(lb.leaderboard[0].rank, 1);
    assert.equal(lb.leaderboard[0].user_id, "3001");
    assert.equal(lb.leaderboard[0].total_invites, 3); // only status='active' rows
    assert.equal(lb.leaderboard[0].active_invites, 2);
    assert.equal(lb.leaderboard[1].user_id, "3002");
  });
});

// ============================================================================
// SECTION 4: Content & Ads
// ============================================================================
describe("Batch 1.4 — Bilingual Content, Required Channels & Hardened Ad Images", () => {
  it("enforces strict content key allowlist, bilingual isolation, super-admin RBAC, required channels, and hardened image serving", async () => {
    const ctx = await setupContext({
      webAppUrl: "https://app8755978320.tgcloud.ai/",
    });
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const regularUser = { id: 4001, username: "user4001", first_name: "User" };
    const normalAdmin = { id: 4002, username: "admin4002", first_name: "Admin" };
    const superAdmin = { id: 4003, username: "super4003", first_name: "Super" };
    await ctx.seedAdmin(normalAdmin, "admin", ["system.maintenance"]);
    await ctx.seedAdmin(superAdmin, "super_admin", ["*"]);

    // 1. Allowlist rejects internal app_content keys
    const blockedRes = await ctx.app.handleRequest({
      method: "GET",
      url: "/api/content/system_maintenance_state",
    });
    assert.equal(blockedRes.status, 400);
    assert.equal((await blockedRes.json()).code, "INVALID_CONTENT_KEY");

    // 2. Bilingual defaults: FA returns Persian, EN returns English (never Persian)
    const aboutFa = await (await ctx.app.handleRequest({ method: "GET", url: "/api/content/about?lang=fa" })).json();
    const aboutEn = await (await ctx.app.handleRequest({ method: "GET", url: "/api/content/about?lang=en" })).json();
    assert.equal(aboutFa.lang, "fa");
    assert.equal(aboutEn.lang, "en");
    assert.notEqual(aboutFa.data.title, aboutEn.data.title);
    assert.equal(/[\u0600-\u06FF]/.test(aboutEn.data.title), false);

    // 3. Super-admin-only update enforcement
    const userPut = await ctx.authedReq("PUT", "/api/admin/content/about?lang=en", regularUser, {
      title: "Hacked",
      sections: [{ heading: "H", body: "B" }],
    });
    assert.equal(userPut.status, 403);
    const adminPut = await ctx.authedReq("PUT", "/api/admin/content/about?lang=en", normalAdmin, {
      title: "Admin Edit",
      sections: [{ heading: "H", body: "B" }],
    });
    assert.equal(adminPut.status, 403);
    assert.equal((await adminPut.json()).code, "FORBIDDEN_SUPER_ADMIN_ONLY");

    const superPutEn = await ctx.authedReq("PUT", "/api/admin/content/about?lang=en", superAdmin, {
      title: "About AmirBTC Pro",
      sections: [{ heading: "Mission", body: "Real-time crypto analytics." }],
      version: "2.0.0",
    });
    assert.equal(superPutEn.status, 200);

    const updatedEn = await (await ctx.app.handleRequest({ method: "GET", url: "/api/content/about?lang=en" })).json();
    assert.equal(updatedEn.data.title, "About AmirBTC Pro");
    assert.equal(updatedEn.data.version, "2.0.0");
    // Persian remains intact and untouched
    const intactFa = await (await ctx.app.handleRequest({ method: "GET", url: "/api/content/about?lang=fa" })).json();
    assert.notEqual(intactFa.data.title, "About AmirBTC Pro");

    // 4. Required channels joins active ad_channels + active ad_campaigns & sanitizes join_url
    await ctx.rawDb.run(
      `INSERT INTO ad_campaigns (id, type, title, status, created_at, updated_at) VALUES
       ('adcamp_active', 'channel_join', 'Active Promo', 'active', :now, :now),
       ('adcamp_paused', 'channel_join', 'Paused Promo', 'paused', :now, :now)`,
      { ":now": nowSec }
    );
    await ctx.rawDb.run(
      `INSERT INTO ad_channels (id, campaign_id, channel_username, channel_title, join_url, is_active, display_order, created_at, updated_at) VALUES
       ('ch_1', 'adcamp_active', '@amir_signals', 'Amir Signals', 'https://t.me/amir_signals', 1, 1, :now, :now),
       ('ch_2', 'adcamp_active', 'amir_news', 'Amir News', 'javascript:alert(1)', 1, 2, :now, :now),
       ('ch_3', 'adcamp_paused', 'paused_ch', 'Paused', 'https://t.me/paused_ch', 1, 3, :now, :now),
       ('ch_4', 'adcamp_active', 'inactive_ch', 'Inactive', 'https://t.me/inactive_ch', 0, 4, :now, :now)`,
      { ":now": nowSec }
    );
    // Unauthenticated request to required-channels must fail closed with 401
    const unauthChRes = await ctx.app.handleRequest({
      method: "GET",
      url: "/api/advertisements/required-channels",
    });
    assert.equal(unauthChRes.status, 401);

    // Authenticated request succeeds and sanitizes unsafe join_url
    const chRes = await ctx.authedReq("GET", "/api/advertisements/required-channels", regularUser);
    assert.equal(chRes.status, 200);
    const chJson = await chRes.json();
    assert.equal(chJson.count, 2);
    assert.equal(chJson.channels[0].username, "amir_signals");
    assert.equal(chJson.channels[0].join_url, "https://t.me/amir_signals");
    // Unsafe join_url falls back to clean https://t.me/<username>
    assert.equal(chJson.channels[1].join_url, "https://t.me/amir_news");

    // 5. Hardened ad_images endpoint
    await ctx.rawDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at) VALUES
       ('adimg:banner_01', 'image/png', :goodImg, '1', :now),
       ('adimg:forged_01', 'image/png', :forgedImg, '1', :now),
       ('adimg:svg_01', 'image/svg+xml', :svgImg, '1', :now)`,
      {
        ":goodImg": JSON.stringify({ content_type: "image/png", base64: VALID_PNG_BASE64 }),
        ":forgedImg": JSON.stringify({
          content_type: "image/png",
          base64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        }),
        ":svgImg": JSON.stringify({
          content_type: "image/svg+xml",
          base64: Buffer.from("<svg></svg>").toString("base64"),
        }),
        ":now": nowSec,
      }
    );

    const imgRes = await ctx.app.handleRequest({
      method: "GET",
      url: "/api/advertisements/image/banner_01",
      headers: { origin: "https://app8755978320.tgcloud.ai" },
    });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    assert.equal(imgRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(imgRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(imgRes.headers.get("vary"), "Origin");
    assert.equal(imgRes.headers.get("access-control-allow-origin"), "https://app8755978320.tgcloud.ai");
    const imgBytes = new Uint8Array(await imgRes.arrayBuffer());
    assert.equal(imgBytes.byteLength, Buffer.from(VALID_PNG_BASE64, "base64").byteLength);
    assert.equal(imgBytes[0], 0x89);
    assert.equal(imgBytes[1], 0x50);

    // Forged PNG bytes, disallowed SVG MIME, and invalid IDs all fail closed with 404
    assert.equal(
      (await ctx.app.handleRequest({ method: "GET", url: "/api/advertisements/image/forged_01" })).status,
      404
    );
    assert.equal(
      (await ctx.app.handleRequest({ method: "GET", url: "/api/advertisements/image/svg_01" })).status,
      404
    );
    assert.equal(
      (await ctx.app.handleRequest({ method: "GET", url: "/api/advertisements/image/..bad" })).status,
      404
    );

    // Localhost dev origin is echoed safely with Vary: Origin
    const devImgRes = await ctx.app.handleRequest({
      method: "GET",
      url: "/api/advertisements/image/banner_01",
      headers: { origin: "http://localhost:3000" },
    });
    assert.equal(devImgRes.status, 200);
    assert.equal(devImgRes.headers.get("vary"), "Origin");
    assert.equal(devImgRes.headers.get("access-control-allow-origin"), "http://localhost:3000");

    // Fail-closed environment identity isolation: forbidden production host yields null ACAO (never echoes prod or *)
    const prodBlockedCtx = await setupContext({
      sqlite: ctx.sqlite,
      skipMigrate: true,
      webAppUrl: "https://amir-btc.pages.dev/",
    });
    const prodImgRes = await prodBlockedCtx.app.handleRequest({
      method: "GET",
      url: "/api/advertisements/image/banner_01",
      headers: { origin: "https://amir-btc.pages.dev" },
    });
    assert.equal(prodImgRes.status, 200);
    assert.equal(prodImgRes.headers.get("vary"), "Origin");
    assert.equal(prodImgRes.headers.get("access-control-allow-origin"), null);

    // Direct createCoreEndpointHandlers call (bypassing router.js) must ALSO filter forbidden production host
    const { createCoreEndpointHandlers } = await import("../tgcloud/lib/core-endpoints.js");
    const { createPublicDbProxy } = await import("../tgcloud/lib/secrets-vault.js");
    const directHandlers = createCoreEndpointHandlers({
      privilegedGateway: {},
      cloudflareBridge: {},
      webAppUrl: "https://amir-btc.pages.dev/",
    });
    const directProxyDb = createPublicDbProxy(ctx.rawDb);
    const directRes = await directHandlers.handleServeAdImage(
      {
        db: directProxyDb,
        headers: { origin: "https://amir-btc.pages.dev" },
        binary: (body, status = 200, headers = {}) => new Response(body, { status, headers }),
      },
      "banner_01"
    );
    assert.equal(directRes.status, 200);
    assert.equal(directRes.headers.get("vary"), "Origin");
    assert.equal(directRes.headers.get("access-control-allow-origin"), null);

    // Fail-closed HD-8 CORS: empty/unconfigured webAppUrl omits ACAO (never *)
    const emptyOriginCtx = await setupContext({
      sqlite: ctx.sqlite,
      skipMigrate: true,
      webAppUrl: "",
    });
    const emptyImgRes = await emptyOriginCtx.app.handleRequest({
      method: "GET",
      url: "/api/advertisements/image/banner_01",
      headers: { origin: "https://evil.example.com" },
    });
    assert.equal(emptyImgRes.status, 200);
    assert.equal(emptyImgRes.headers.get("vary"), "Origin");
    assert.notEqual(emptyImgRes.headers.get("access-control-allow-origin"), "*");
    assert.notEqual(emptyImgRes.headers.get("access-control-allow-origin"), "https://evil.example.com");
  });
});

// ============================================================================
// SECTION 5: Persistent Maintenance
// ============================================================================
describe("Batch 1.5 — Persistent Maintenance State & RBAC", () => {
  it("persists maintenance state & notif-texts in SQLite across instances and enforces system.maintenance RBAC", async () => {
    const ctx = await setupContext();
    const regularUser = { id: 5001, username: "u5001", first_name: "U" };
    const noPermAdmin = { id: 5002, username: "a5002", first_name: "A1" };
    const maintAdmin = { id: 5003, username: "a5003", first_name: "A2" };
    await ctx.seedAdmin(noPermAdmin, "admin", ["tickets.reply"]);
    await ctx.seedAdmin(maintAdmin, "admin", ["system.maintenance"]);

    // 1. Default status is disabled
    const initStatus = await (await ctx.app.handleRequest({ method: "GET", url: "/api/system/status" })).json();
    assert.equal(initStatus.maintenance.enabled, false);
    assert.equal(initStatus.maintenance.period_id, null);

    // 2. RBAC blocks regular user and admin without system.maintenance
    assert.equal((await ctx.authedReq("GET", "/api/admin/maintenance", regularUser)).status, 403);
    assert.equal((await ctx.authedReq("GET", "/api/admin/maintenance", noPermAdmin)).status, 403);
    assert.equal(
      (await ctx.authedReq("PUT", "/api/admin/maintenance", noPermAdmin, { enabled: true })).status,
      403
    );

    // 3. Invalid payload (non-boolean enabled) -> 400
    assert.equal(
      (await ctx.authedReq("PUT", "/api/admin/maintenance", maintAdmin, { enabled: "yes" })).status,
      400
    );

    // 4. Enable maintenance -> persists & assigns period_id
    const enableRes = await ctx.authedReq("PUT", "/api/admin/maintenance", maintAdmin, {
      enabled: true,
      title: "Scheduled Upgrade",
      description: "Migrating ledger indexes",
      progress: 45,
    });
    assert.equal(enableRes.status, 200);
    const enabledBody = await enableRes.json();
    assert.equal(enabledBody.maintenance.enabled, true);
    assert.equal(enabledBody.maintenance.progress, 45);
    assert.ok(enabledBody.maintenance.period_id.startsWith("maint_"));

    // Updating while still enabled preserves the same period_id
    ctx.setNowMs(ctx.getNowMs() + 60_000);
    const progRes = await ctx.authedReq("POST", "/api/system/maintenance", maintAdmin, {
      enabled: true,
      progress: 80,
    });
    assert.equal(progRes.status, 200);
    const progBody = await progRes.json();
    assert.equal(progBody.maintenance.period_id, enabledBody.maintenance.period_id);
    assert.equal(progBody.maintenance.progress, 80);

    // 5. Fresh app instance over the SAME SQLite DB reads the persisted state (not hardcoded/in-memory)
    const freshCtx = await setupContext({ sqlite: ctx.sqlite, skipMigrate: true });
    const persistedStatus = await (
      await freshCtx.app.handleRequest({ method: "GET", url: "/api/system/status" })
    ).json();
    assert.equal(persistedStatus.maintenance.enabled, true);
    assert.equal(persistedStatus.maintenance.title, "Scheduled Upgrade");
    assert.equal(persistedStatus.maintenance.progress, 80);
    assert.equal(persistedStatus.maintenance.period_id, enabledBody.maintenance.period_id);

    // 6. Disabling clears period_id
    const disableBody = await (
      await ctx.authedReq("PUT", "/api/admin/maintenance", maintAdmin, { enabled: false })
    ).json();
    assert.equal(disableBody.maintenance.enabled, false);
    assert.equal(disableBody.maintenance.period_id, null);

    // 7. Maintenance notification texts contract (start_is_default, end_is_default, max_length=4000, backward-compat flags)
    const defTexts = await (await ctx.authedReq("GET", "/api/admin/maintenance/notif-texts", maintAdmin)).json();
    assert.equal(defTexts.start_is_default, true);
    assert.equal(defTexts.end_is_default, true);
    assert.equal(defTexts.is_custom_start, false);
    assert.equal(defTexts.is_custom_end, false);
    assert.equal(defTexts.max_length, 4000);
    assert.ok(defTexts.start_message.length > 0);
    assert.ok(defTexts.end_message.length > 0);

    // 2,500-char start message must NOT truncate at 1,000; 4,500-char end message clamps cleanly to 4,000
    const longStart = "S".repeat(2500);
    const overMaxEnd = "E".repeat(4500);
    const updTexts = await (
      await ctx.authedReq("PUT", "/api/admin/maintenance/notif-texts", maintAdmin, {
        start_message: longStart,
        end_message: overMaxEnd,
      })
    ).json();
    assert.equal(updTexts.start_is_default, false);
    assert.equal(updTexts.end_is_default, false);
    assert.equal(updTexts.is_custom_start, true);
    assert.equal(updTexts.is_custom_end, true);
    assert.equal(updTexts.max_length, 4000);
    assert.equal(updTexts.start_message.length, 2500);
    assert.equal(updTexts.end_message.length, 4000);

    const reloadedTexts = await (
      await freshCtx.authedReq("GET", "/api/admin/maintenance/notif-texts", maintAdmin)
    ).json();
    assert.equal(reloadedTexts.start_is_default, false);
    assert.equal(reloadedTexts.end_is_default, false);
    assert.equal(reloadedTexts.is_custom_start, true);
    assert.equal(reloadedTexts.is_custom_end, true);
    assert.equal(reloadedTexts.max_length, 4000);
    assert.equal(reloadedTexts.start_message, longStart);
    assert.equal(reloadedTexts.end_message.length, 4000);

    // Resetting start_message to empty string restores default while keeping end_message custom
    const resetStart = await (
      await ctx.authedReq("PUT", "/api/admin/maintenance/notif-texts", maintAdmin, {
        start_message: "",
      })
    ).json();
    assert.equal(resetStart.start_is_default, true);
    assert.equal(resetStart.is_custom_start, false);
    assert.equal(resetStart.end_is_default, false);
    assert.equal(resetStart.is_custom_end, true);
    assert.equal(resetStart.start_message, defTexts.start_message);

    // Backward-compatible read of legacy Worker sections-array storage format
    await ctx.rawDb.run(
      `UPDATE app_content SET sections = :sec WHERE id = 'maintenance_notif'`,
      {
        ":sec": JSON.stringify([
          { heading: "start_message", body: "Legacy Start Text" },
          { heading: "end_message", body: "Legacy End Text" },
        ]),
      }
    );
    const legacyRead = await (
      await freshCtx.authedReq("GET", "/api/admin/maintenance/notif-texts", maintAdmin)
    ).json();
    assert.equal(legacyRead.start_message, "Legacy Start Text");
    assert.equal(legacyRead.end_message, "Legacy End Text");
    assert.equal(legacyRead.start_is_default, false);
    assert.equal(legacyRead.end_is_default, false);
    assert.equal(legacyRead.is_custom_start, true);
    assert.equal(legacyRead.is_custom_end, true);
    assert.equal(legacyRead.max_length, 4000);
  });
});

// ============================================================================
// SECTION 6: Analyses
// ============================================================================
describe("Batch 1.6 — Analyses Featured, Stats, Pagination, Version & Security", () => {
  it("returns max 5 featured, accurate stats, real pagination, version unchanged contract, strips author_id, and validates image URLs", async () => {
    const ctx = await setupContext();
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const publisher = { id: 6001, username: "analyst_admin", first_name: "Analyst" };
    await ctx.seedAdmin(publisher, "admin", ["analysis.publish"]);

    // Seed 6 featured (2 yesterday, 4 today) and 5 non-featured (all today)
    for (let i = 1; i <= 6; i++) {
      const ts = i <= 2 ? nowSec - 100_000 : nowSec - i * 10;
      await ctx.rawDb.run(
        `INSERT INTO analyses (id, coin, timeframe, text, title, featured, author, author_id, created_at, updated_at)
         VALUES (:id, 'BTC', '4H', 'Featured analysis text', :title, 1, 'Analyst', '6001', :ts, :ts)`,
        { ":id": `feat_${i}`, ":title": `Featured ${i}`, ":ts": ts }
      );
    }
    for (let i = 1; i <= 5; i++) {
      const ts = nowSec - i * 5;
      await ctx.rawDb.run(
        `INSERT INTO analyses (id, coin, timeframe, text, title, featured, author, author_id, created_at, updated_at)
         VALUES (:id, 'ETH', '1H', 'Active analysis text', :title, 0, 'Analyst', '6001', :ts, :ts)`,
        { ":id": `act_${i}`, ":title": `Active ${i}`, ":ts": ts }
      );
    }

    // 1. Page 1 (limit=2)
    const p1 = await (await ctx.app.handleRequest({ method: "GET", url: "/api/analyses?page=1&limit=2" })).json();
    assert.equal(p1.unchanged, false);
    assert.equal(p1.featured.length, 5); // capped at 5
    assert.equal(p1.stats.total, 11);
    assert.equal(p1.stats.featured, 6);
    assert.equal(p1.stats.active, 5);
    assert.equal(p1.stats.today, 9);
    assert.equal(p1.analyses.length, 2);
    assert.equal(p1.pagination.page, 1);
    assert.equal(p1.pagination.limit, 2);
    assert.equal(p1.pagination.total, 5);
    assert.equal(p1.pagination.hasMore, true);
    // PII check: author_id must NOT be exposed
    assert.equal("author_id" in p1.analyses[0], false);
    assert.equal("author_id" in p1.featured[0], false);

    // 2. Page 3 (last item, hasMore = false)
    const p3 = await (await ctx.app.handleRequest({ method: "GET", url: "/api/analyses?page=3&limit=2" })).json();
    assert.equal(p3.analyses.length, 1);
    assert.equal(p3.pagination.hasMore, false);

    // 3. Version unchanged contract
    const unchanged = await (
      await ctx.app.handleRequest({
        method: "GET",
        url: `/api/analyses?version=${encodeURIComponent(p1.version)}`,
      })
    ).json();
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.analyses, null);
    assert.equal(unchanged.pagination, null);
    assert.equal(unchanged.stats.total, 11);

    // 4. POST /api/analyses rejects unsafe javascript: image URL & accepts valid https: URL
    const badImg = await ctx.authedReq("POST", "/api/analyses", publisher, {
      coin: "SOL",
      text: "Bullish breakout",
      image: "javascript:alert(1)",
    });
    assert.equal(badImg.status, 400);
    assert.equal((await badImg.json()).code, "INVALID_IMAGE_URL");

    const goodCreate = await ctx.authedReq("POST", "/api/analyses", publisher, {
      coin: "SOL",
      text: "Bullish breakout",
      image: "https://cdn.example.com/chart.png",
    });
    assert.equal(goodCreate.status, 200);
    const createdJson = await goodCreate.json();
    assert.equal(createdJson.analysis.coin, "SOL");
    assert.equal("author_id" in createdJson.analysis, false);
  });
});

// ============================================================================
// SECTION 7: RPC Gateway & V8 Isolate Purity
// ============================================================================
describe("Batch 1.7 — RPC Gateway Binary/JSON Parity & V8 Isolate Purity", () => {
  it("routes Batch 1 endpoints through RPC gateway including base64 binary ad images and enforces V8 purity", async () => {
    const ctx = await setupContext({
      webAppUrl: "https://app8755978320.tgcloud.ai/",
    });
    const nowSec = Math.floor(ctx.getNowMs() / 1000);
    const user = { id: 7001, username: "rpc_user", first_name: "Rpc" };

    await ctx.rawDb.run(
      `INSERT INTO promo_campaigns (id, title_fa, title_en, starts_at, ends_at, status, created_at, updated_at)
       VALUES ('rpc_camp', 'کمپین RPC', 'RPC Campaign', :s, :e, 'PUBLISHED', :now, :now)`,
      { ":s": nowSec - 60, ":e": nowSec + 3600, ":now": nowSec }
    );
    await ctx.rawDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at)
       VALUES ('adimg:rpc_png_01', 'image/png', :sec, '1', :now)`,
      { ":sec": JSON.stringify({ content_type: "image/png", base64: VALID_PNG_BASE64 }), ":now": nowSec }
    );

    // 1. Newly allowlisted RPC routes
    const rulesAccRpc = await ctx.callRpc("GET", "/api/membership/rules/accepted", user);
    assert.equal(rulesAccRpc.status, 200);
    assert.equal(rulesAccRpc.body.ok, true);

    const campDetailRpc = await ctx.callRpc("GET", "/api/campaigns/rpc_camp", user);
    assert.equal(campDetailRpc.status, 200);
    assert.equal(campDetailRpc.body.campaign.id, "rpc_camp");

    const contentRpc = await ctx.callRpc("GET", "/api/content/about?lang=en", user);
    assert.equal(contentRpc.status, 200);
    assert.equal(contentRpc.body.lang, "en");

    // 2. Binary ad image over RPC returns base64 envelope with exact PNG payload
    const imgRpc = await ctx.callRpc("GET", "/api/advertisements/image/rpc_png_01", user);
    assert.equal(imgRpc.status, 200);
    assert.equal(imgRpc.headers["content-type"], "image/png");
    assert.equal(imgRpc.headers["x-rpc-body-encoding"], "base64");
    assert.equal(imgRpc.body, VALID_PNG_BASE64);

    // 3. Static V8 isolate purity check across modified tgcloud modules (stripping JS comments)
    const filesToCheck = [
      "tgcloud/lib/core-endpoints.js",
      "tgcloud/lib/router.js",
      "tgcloud/endpoints/rpc.js",
    ];
    for (const relPath of filesToCheck) {
      const rawSrc = fs.readFileSync(path.join(ROOT, relPath), "utf8");
      const stripped = rawSrc
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
      assert.equal(/\bnode:[a-z]+/i.test(stripped), false, `${relPath} must not import node:* built-ins`);
      assert.equal(/\bprocess\.env\b/.test(stripped), false, `${relPath} must not reference process.env`);
      assert.equal(/\bBuffer\b/.test(stripped), false, `${relPath} must not reference Node Buffer`);
      assert.equal(/\brequire\s*\(/.test(stripped), false, `${relPath} must not use CommonJS require()`);
    }
  });
});
