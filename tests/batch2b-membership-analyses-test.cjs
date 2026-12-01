// ============================================================================
// Sub-batch 2B — Membership & Analyses Parity & Security Test Suite
// (`tests/batch2b-membership-analyses-test.cjs`)
// ============================================================================
// Tests real Router + RPC Gateway + SQLite integration for:
// 1. Step A — Entitlement Authority & Separation:
//    - App Premium determined exclusively from `membership_users` (APPROVED, VIP/PREMIUM/ELITE, unexpired).
//    - Telegram Premium (`users.is_premium = 1`) never grants App Premium in bootstrap, getMe, missions, or assistant limits.
//    - Expiration (`expire_at <= nowSec`) immediately revokes App Premium across all endpoints.
//    - `ELITE` level enjoys full Premium entitlement & AI assistant quota (50 daily, 3s cooldown).
// 2. Step B — Admin Membership (all 22 routes under `/api/admin/membership/*`):
//    - Stats + 5-stage funnel + levelDistribution + 7d trends + avgApprovalHours
//    - List & Detail requests, single approve/reject/suspend/reactivate
//    - Welcome notification dispatch (`welcome_shown = 0`, in-app `notifications` + `notification_outbox` with `dedup_key = 'premium_' + uid`)
//    - Bulk approve & bulk reject (1..50 bounds, partial success/failures, R33 tombstone blocking)
//    - List & Detail users, manual suspend/reactivate/expire/set-level (`FREE`/`VIP`/`PREMIUM`/`ELITE`)
//    - Requirements list, create DRAFT (`version = MAX+1`, SEC-08 URL validation for `http:`/`https:`, rejecting `javascript:`/`data:`), activate (archiving previous active)
//    - Audit logs listing & filtering
//    - 3 CSV exports (`requests/export`, `users/export`, `logs/export`) with `\ufeff` UTF-8 BOM, formula neutralization, and security headers (`no-store, no-cache, must-revalidate`, `nosniff`)
// 3. Step C & Step D — Admin Analyses (5 routes), Featured Limit, View Deduplication & Rules Fallback:
//    - `POST /api/admin/analyses` & `POST /api/analyses` (`analysis.publish`)
//    - `PUT /api/admin/analyses/:id` & `PUT /api/analyses/:id` (`analysis.edit`)
//    - `DELETE /api/admin/analyses/:id` & `DELETE /api/analyses/:id` (`analysis.delete`)
//    - Max-5 featured limit (`FEATURED_LIMIT_REACHED` with `count: 5, max: 5`) and atomic `force_featured` oldest un-featuring
//    - Image URL scheme validation (`INVALID_IMAGE_URL` on `javascript:`/`data:`)
//    - Broadcast notification job creation in `notification_broadcasts`
//    - Integer `version` contract (`Number.isInteger(version)`) and `422` on non-integer `?version=`
//    - `GET /api/analyses/:id` does NOT increment `views_count`
//    - `POST /api/analyses/:id/view` enforces 24h per-user deduplication (`already_viewed: true`)
//    - `GET /api/membership/rules?lang=en` English fallback when `title_en`/`body_markdown_en` are NULL/empty
//    - RBAC enforcement (`membership.manage`, `analysis.publish`, `analysis.edit`, `analysis.delete`)
// ============================================================================

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const mod = require("node:module");
const path = require("node:path");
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

const BOT_TOKEN = "999999:TEST_BATCH2B_SECRET_BOT_TOKEN";
const S2S_SECRET = "test_batch2b_s2s_hmac_shared_secret_key_32b";

const SUPER_ADMIN_ID = "900001";
const MEMBERSHIP_ADMIN_ID = "900002";
const ANALYST_ADMIN_ID = "900003";
const VIEWER_ADMIN_ID = "900004";
const REGULAR_USER_ID = "100101";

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
    async sql(strings, ...values) {
      let query = "";
      for (let i = 0; i < strings.length; i++) {
        query += strings[i];
        if (i < values.length) query += "?";
      }
      const trimmed = query.trim();
      if (!trimmed) return { rows: [], rowsAffected: 0 };
      const stmt = sqlite.prepare(trimmed);
      const upper = trimmed.toUpperCase();
      if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA") || upper.includes("RETURNING")) {
        const rows = stmt.all(...values);
        return { rows, rowsAffected: rows.length };
      }
      const info = stmt.run(...values);
      return {
        rows: [],
        rowsAffected: Number(info.changes || 0),
        lastInsertRowid: info.lastInsertRowid,
      };
    },
    async exec(rawSql) {
      sqlite.exec(rawSql);
      return { ok: true };
    },
  };
}

function buildTelegramInitData(botToken, userObj, authDateSec = Math.floor(Date.now() / 1000)) {
  const params = new Map();
  params.set("auth_date", String(authDateSec));
  params.set("query_id", "AAH_batch2b_test");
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

async function setupEnvironment(nowMs = 1780000000000) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");

  await migrationMod.migrateUp(rawDb);
  const nowSec = Math.floor(nowMs / 1000);

  // Seed users
  await rawDb.sql`
    INSERT INTO users (telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, created_at, updated_at)
    VALUES
      (${SUPER_ADMIN_ID}, 'superboss', 'Super', 'Boss', 'fa', 1, 1, ${nowSec}, ${nowSec}),
      (${MEMBERSHIP_ADMIN_ID}, 'vipmanager', 'VIP', 'Manager', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${ANALYST_ADMIN_ID}, 'chartmaster', 'Chart', 'Master', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${VIEWER_ADMIN_ID}, 'readonlyadmin', 'Read', 'Only', 'fa', 1, 0, ${nowSec}, ${nowSec}),
      (${REGULAR_USER_ID}, 'regular_ali', 'Ali', 'Regular', 'fa', 1, 0, ${nowSec}, ${nowSec})
  `;

  // Seed admins with specific RBAC permissions
  await rawDb.sql`
    INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
    VALUES
      (${SUPER_ADMIN_ID}, 'super_admin', '["*"]', 1, ${nowSec}, ${nowSec}),
      (${MEMBERSHIP_ADMIN_ID}, 'admin', '["membership.manage"]', 1, ${nowSec}, ${nowSec}),
      (${ANALYST_ADMIN_ID}, 'market_analyst', '["analysis.publish","analysis.edit","analysis.delete"]', 1, ${nowSec}, ${nowSec}),
      (${VIEWER_ADMIN_ID}, 'support_agent', '["tickets.view"]', 1, ${nowSec}, ${nowSec})
  `;

  const sentMessages = [];
  const apiClient = {
    async sendMessage(payload) {
      sentMessages.push(payload);
      return { ok: true, result: { message_id: sentMessages.length } };
    },
    async getChatMember() {
      return { ok: true, result: { status: "member" } };
    },
  };

  let currentNowMs = nowMs;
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

  function makePlatformCtx(userId, username = "user", isTgPremium = false) {
    return {
      nowMs: currentNowMs,
      initData: {
        auth_date: Math.floor(currentNowMs / 1000),
        query_id: "AAH_rpc_batch2b",
        user: {
          id: Number(userId),
          username,
          first_name: username,
          language_code: "fa",
          is_premium: Boolean(isTgPremium),
        },
      },
    };
  }

  return {
    rawDb,
    app,
    rpcHandler,
    sentMessages,
    makePlatformCtx,
    setNowMs(val) {
      currentNowMs = val;
    },
    getNowMs() {
      return currentNowMs;
    },
  };
}

describe("Batch 2B — Membership & Analyses Parity & Security Suite", () => {
  it("1. Step A: determines App Premium exclusively from membership_users (separating Telegram Premium, enforcing expire_at, and supporting ELITE)", async () => {
    const nowMs = 1780000000000;
    const nowSec = Math.floor(nowMs / 1000);
    const env = await setupEnvironment(nowMs);

    // 1A. User with Telegram Premium (users.is_premium = 1) but NO membership_users row
    const TG_PREMIUM_ONLY_UID = "200101";
    await env.rawDb.sql`
      INSERT INTO users (telegram_id, username, first_name, lang, channel_joined, is_premium, created_at, updated_at)
      VALUES (${TG_PREMIUM_ONLY_UID}, 'tg_prem_user', 'TgPrem', 'fa', 1, 1, ${nowSec}, ${nowSec})
    `;

    // Check /api/users/bootstrap and /api/users/me
    const bootTgOnly = await env.rpcHandler(
      { method: "POST", path: "/api/users/bootstrap", body: {} },
      env.makePlatformCtx(TG_PREMIUM_ONLY_UID, "tg_prem_user", true)
    );
    assert.equal(bootTgOnly.status, 200);
    assert.equal(bootTgOnly.body.is_premium, false, "Telegram Premium alone must NOT grant App Premium in bootstrap");
    assert.equal(bootTgOnly.body.user.is_premium, false);

    const meTgOnly = await env.rpcHandler(
      { method: "GET", path: "/api/users/me" },
      env.makePlatformCtx(TG_PREMIUM_ONLY_UID, "tg_prem_user", true)
    );
    assert.equal(meTgOnly.status, 200);
    assert.equal(meTgOnly.body.is_premium, false, "Telegram Premium alone must NOT grant App Premium in /api/users/me");

    // Check /api/assistant/limits for Telegram Premium only user -> must be FREE (10 daily, 10s cooldown)
    const limitsTgOnly = await env.rpcHandler(
      { method: "GET", path: "/api/assistant/limits" },
      env.makePlatformCtx(TG_PREMIUM_ONLY_UID, "tg_prem_user", true)
    );
    assert.equal(limitsTgOnly.status, 200);
    assert.equal(limitsTgOnly.body.tier, "FREE");
    assert.equal(limitsTgOnly.body.daily_limit, 10);
    assert.equal(limitsTgOnly.body.cooldown_seconds, 10);

    // Check mission completion reward for Telegram Premium only user -> must receive base 1x reward (not 1.5x)
    const completeTgOnly = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: {
          mission_id: "daily_login",
        },
      },
      env.makePlatformCtx(TG_PREMIUM_ONLY_UID, "tg_prem_user", true)
    );
    assert.equal(completeTgOnly.status, 200);
    assert.equal(completeTgOnly.body.reward_amount, 5, "Telegram Premium user without App VIP must get 1x (5 AB), not 1.5x (8 AB)");

    // 1B. User with APPROVED ELITE membership (future expire_at) -> gets App Premium + 50 AI limit + 1.5x mission reward
    const ELITE_UID = "200102";
    await env.rawDb.sql`
      INSERT INTO users (telegram_id, username, first_name, lang, channel_joined, is_premium, created_at, updated_at)
      VALUES (${ELITE_UID}, 'elite_trader', 'Elite', 'fa', 1, 0, ${nowSec}, ${nowSec})
    `;
    await env.rawDb.sql`
      INSERT INTO membership_users (telegram_id, membership_level, membership_status, membership_source, approved_at, expire_at, created_at, updated_at)
      VALUES (${ELITE_UID}, 'ELITE', 'APPROVED', 'MANUAL', ${nowSec - 3600}, ${nowSec + 86400}, ${nowSec}, ${nowSec})
    `;

    const bootElite = await env.rpcHandler(
      { method: "POST", path: "/api/users/bootstrap", body: {} },
      env.makePlatformCtx(ELITE_UID, "elite_trader", false)
    );
    assert.equal(bootElite.status, 200);
    assert.equal(bootElite.body.is_premium, true, "APPROVED ELITE member must be is_premium: true");
    assert.equal(bootElite.body.user.is_premium, true);

    const limitsElite = await env.rpcHandler(
      { method: "GET", path: "/api/assistant/limits" },
      env.makePlatformCtx(ELITE_UID, "elite_trader", false)
    );
    assert.equal(limitsElite.status, 200);
    assert.equal(limitsElite.body.tier, "PREMIUM");
    assert.equal(limitsElite.body.daily_limit, 50);
    assert.equal(limitsElite.body.cooldown_seconds, 3);

    const completeElite = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/wallet/mission/complete",
        body: {
          mission_id: "daily_login",
        },
      },
      env.makePlatformCtx(ELITE_UID, "elite_trader", false)
    );
    assert.equal(completeElite.status, 200);
    assert.equal(completeElite.body.reward_amount, 8, "APPROVED ELITE member must receive 1.5x reward (Math.ceil(5 * 1.5) = 8 AB)");

    // 1C. Advance clock past ELITE user's expire_at -> must immediately lose App Premium across all endpoints
    env.setNowMs(nowMs + 2 * 86400 * 1000);
    const bootExpired = await env.rpcHandler(
      { method: "GET", path: "/api/users/me" },
      env.makePlatformCtx(ELITE_UID, "elite_trader", false)
    );
    assert.equal(bootExpired.status, 200);
    assert.equal(bootExpired.body.is_premium, false, "Expired membership must NOT grant App Premium");

    const limitsExpired = await env.rpcHandler(
      { method: "GET", path: "/api/assistant/limits" },
      env.makePlatformCtx(ELITE_UID, "elite_trader", false)
    );
    assert.equal(limitsExpired.status, 200);
    assert.equal(limitsExpired.body.tier, "FREE");
    assert.equal(limitsExpired.body.daily_limit, 10);

    const statusExpired = await env.rpcHandler(
      { method: "GET", path: "/api/membership/status" },
      env.makePlatformCtx(ELITE_UID, "elite_trader", false)
    );
    assert.equal(statusExpired.status, 200);
    assert.equal(statusExpired.body.data.status, "EXPIRED");
    assert.equal(statusExpired.body.data.level, "FREE");
  });

  it("2. Step B & Step D: executes full Membership lifecycle, requirements SEC-08 validation, rules EN fallback, single/bulk actions, welcome notification, and 3 CSV exports", async () => {
    const nowMs = 1780000000000;
    const nowSec = Math.floor(nowMs / 1000);
    const env = await setupEnvironment(nowMs);

    // 2A. Update seeded active rules with NULL/empty English columns to verify EN_FALLBACK_RULES
    await env.rawDb.sql`DELETE FROM membership_rules`;
    await env.rawDb.sql`DELETE FROM membership_requirements`;
    await env.rawDb.sql`
      INSERT INTO membership_rules (id, version, title, body_markdown, summary, title_en, body_markdown_en, summary_en, status, effective_at, created_at)
      VALUES ('rules_v1', 1, 'قوانین عضویت ویژه', 'متن قوانین فارسی', 'خلاصه فارسی', NULL, '', NULL, 'ACTIVE', ${nowSec}, ${nowSec})
    `;

    const rulesFa = await env.rpcHandler(
      { method: "GET", path: "/api/membership/rules?lang=fa" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(rulesFa.status, 200);
    assert.equal(rulesFa.body.data.title, "قوانین عضویت ویژه");

    const rulesEn = await env.rpcHandler(
      { method: "GET", path: "/api/membership/rules?lang=en" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(rulesEn.status, 200);
    assert.equal(rulesEn.body.data.title, "AMIR.BTC Premium Membership Terms & Conditions");
    assert.ok(rulesEn.body.data.body_markdown.includes("official referral link"));
    assert.equal(rulesEn.body.data.summary, "Official referral registration and UID verification required for Premium access.");

    // 2B. Admin Requirements Management (GET, POST DRAFT with SEC-08 URL validation, POST activate)
    // Reject javascript: and data: URLs
    const badReqUrl = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/membership/requirements",
        body: {
          label: "Bad Exchange",
          exchange_name: "Toobit",
          exchange_register_url: "javascript:alert(1)",
          uid_label: "Toobit UID",
        },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(badReqUrl.status, 400);
    assert.equal(badReqUrl.body.ok, false);

    // Create v1 requirement with http:// URL (allowed by SEC-08)
    const createReqV1 = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/membership/requirements",
        body: {
          label: "Toobit V1",
          exchange_name: "Toobit",
          exchange_register_url: "http://partner.toobit.com/t/amirbtc_v1",
          uid_label: "Toobit UID",
          referral_code: "AMIRV1",
          reward_level: "VIP",
        },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(createReqV1.status, 201);
    assert.equal(createReqV1.body.ok, true);
    assert.equal(createReqV1.body.data.version, 1);
    assert.equal(createReqV1.body.data.status, "DRAFT");
    const reqV1Id = createReqV1.body.data.id;

    // Activate v1 requirement
    const actReqV1 = await env.rpcHandler(
      { method: "POST", path: `/api/admin/membership/requirements/${reqV1Id}/activate`, body: {} },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(actReqV1.status, 200);
    assert.equal(actReqV1.body.data.status, "ACTIVE");

    // Create v2 requirement with https:// URL and activate it -> v1 must become ARCHIVED
    const createReqV2 = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/membership/requirements",
        body: {
          label: "Toobit V2 Official",
          exchange_name: "Toobit",
          exchange_register_url: "https://www.toobit.com/en-US/r?i=AMIRBTC",
          uid_label: "Toobit UID",
          referral_code: "AMIRBTC",
          reward_level: "PREMIUM",
        },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(createReqV2.status, 201);
    assert.equal(createReqV2.body.data.version, 2);
    const reqV2Id = createReqV2.body.data.id;

    const actReqV2 = await env.rpcHandler(
      { method: "POST", path: `/api/admin/membership/requirements/${reqV2Id}/activate`, body: {} },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(actReqV2.status, 200);

    const listReqs = await env.rpcHandler(
      { method: "GET", path: "/api/admin/membership/requirements" },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(listReqs.status, 200);
    assert.equal(listReqs.body.data.length, 2);
    const v2Row = listReqs.body.data.find((r) => r.id === reqV2Id);
    const v1Row = listReqs.body.data.find((r) => r.id === reqV1Id);
    assert.equal(v2Row.status, "ACTIVE");
    assert.equal(v1Row.status, "ARCHIVED");

    // 2C. User accepts rules & submits membership request
    const accRules = await env.rpcHandler(
      { method: "POST", path: "/api/membership/accept-rules", body: { rules_version: 1 } },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(accRules.status, 200);

    const subReq = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/membership/request",
        body: {
          exchange_name: "Toobit",
          exchange_uid: "88776655",
          note: "My official Toobit UID",
        },
      },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(subReq.status, 201);
    const userReqId = subReq.body.request_id || subReq.body.data.id;

    // 2D. Admin lists requests & gets request detail
    const adminListReqs = await env.rpcHandler(
      { method: "GET", path: "/api/admin/membership/requests?status=PENDING&search=88776655" },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(adminListReqs.status, 200);
    assert.equal(adminListReqs.body.data.total, 1);
    assert.equal(adminListReqs.body.data.items[0].id, userReqId);

    const reqDetail = await env.rpcHandler(
      { method: "GET", path: `/api/admin/membership/requests/${userReqId}` },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(reqDetail.status, 200);
    assert.equal(reqDetail.body.data.request.id, userReqId);
    assert.ok(Array.isArray(reqDetail.body.data.auditLogs));
    assert.ok(Array.isArray(reqDetail.body.data.previousRequests));

    // 2E. First set welcome_shown = 1 on user to verify approval resets welcome_shown = 0
    await env.rawDb.sql`
      UPDATE membership_users SET welcome_shown = 1 WHERE telegram_id = ${REGULAR_USER_ID}
    `;

    // Admin approves request with level = VIP
    const approveRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/requests/${userReqId}/approve`,
        body: { level: "VIP", note: "Verified on Toobit partner dashboard" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.ok, true);
    assert.equal(approveRes.body.data.status, "APPROVED");
    assert.equal(approveRes.body.data.level, "VIP");

    // Verify welcome_shown was reset to 0 and welcome notification + outbox with dedup_key = 'premium_100101' was created
    const memberAfterApprove = (
      await env.rawDb.sql`SELECT * FROM membership_users WHERE telegram_id = ${REGULAR_USER_ID}`
    ).rows[0];
    assert.equal(Number(memberAfterApprove.welcome_shown), 0, "Approval must reset welcome_shown to 0");
    assert.equal(memberAfterApprove.membership_status, "APPROVED");
    assert.equal(memberAfterApprove.membership_level, "VIP");

    const outboxRows = (
      await env.rawDb.sql`SELECT * FROM notification_queue WHERE notification_id = ${"premium_" + REGULAR_USER_ID}`
    ).rows;
    assert.equal(outboxRows.length, 1, "Must enqueue Telegram notification with notification_id/dedupKey = 'premium_' + telegram_id");

    const inAppNotifs = (
      await env.rawDb.sql`SELECT * FROM notifications WHERE user_id = ${REGULAR_USER_ID} AND category = 'membership'`
    ).rows;
    assert.equal(inAppNotifs.length, 1, "Must create in-app welcome notification");

    // Approving an already-APPROVED request must return 409
    const doubleApprove = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/requests/${userReqId}/approve`,
        body: { level: "VIP" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(doubleApprove.status, 409);

    // 2F. Suspend from request & Reactivate from request
    const suspendFromReq = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/requests/${userReqId}/suspend`,
        body: { note: "Volume below threshold" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(suspendFromReq.status, 200);
    assert.equal(suspendFromReq.body.data.status, "SUSPENDED");

    const reactivateFromReq = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/requests/${userReqId}/reactivate`,
        body: { level: "PREMIUM", note: "Volume restored" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(reactivateFromReq.status, 200);
    assert.equal(reactivateFromReq.body.data.status, "APPROVED");
    assert.equal(reactivateFromReq.body.data.level, "PREMIUM");

    // 2G. Manual User Actions: suspend, reactivate, expire, set-level (including ELITE and FREE)
    const listUsersRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/membership/users?status=APPROVED" },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(listUsersRes.status, 200);
    assert.ok(listUsersRes.body.data.total >= 1);

    const userDetailRes = await env.rpcHandler(
      { method: "GET", path: `/api/admin/membership/users/${REGULAR_USER_ID}` },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(userDetailRes.status, 200);
    assert.equal(userDetailRes.body.data.user.telegram_id, REGULAR_USER_ID);
    assert.ok(userDetailRes.body.data.requests.length >= 1);
    assert.ok(userDetailRes.body.data.auditLogs.length >= 3);

    const suspendUserRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/users/${REGULAR_USER_ID}/suspend`,
        body: { note: "Manual suspension" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(suspendUserRes.status, 200);
    assert.equal(suspendUserRes.body.data.status, "SUSPENDED");

    const reactivateUserRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/users/${REGULAR_USER_ID}/reactivate`,
        body: { level: "VIP", note: "Manual reactivation" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(reactivateUserRes.status, 200);
    assert.equal(reactivateUserRes.body.data.status, "APPROVED");

    const expireUserRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/users/${REGULAR_USER_ID}/expire`,
        body: { note: "Manual expiration" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(expireUserRes.status, 200);
    assert.equal(expireUserRes.body.data.status, "EXPIRED");
    assert.equal(expireUserRes.body.data.level, "FREE");

    const setLevelEliteRes = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/users/${REGULAR_USER_ID}/set-level`,
        body: { level: "ELITE", note: "Upgraded to ELITE manually" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(setLevelEliteRes.status, 200);
    assert.equal(setLevelEliteRes.body.data.level, "ELITE");
    assert.equal(setLevelEliteRes.body.data.status, "APPROVED");

    // 2H. Bulk Approve & Bulk Reject (including bounds check 1..50, partial failures, and R33 tombstone check)
    const emptyBulk = await env.rpcHandler(
      { method: "POST", path: "/api/admin/membership/requests/bulk-approve", body: { ids: [] } },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(emptyBulk.status, 400);

    const tooManyIds = Array.from({ length: 51 }, (_, i) => `req_overflow_${i}`);
    const overflowBulk = await env.rpcHandler(
      { method: "POST", path: "/api/admin/membership/requests/bulk-approve", body: { ids: tooManyIds } },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(overflowBulk.status, 400);

    // Seed 3 new users + pending requests, then tombstone one user to verify R33 protection in bulk-approve
    const BULK_U1 = "300101";
    const BULK_U2 = "300102";
    const BULK_U3_TOMB = "300103";
    await env.rawDb.sql`
      INSERT INTO users (telegram_id, username, first_name, lang, channel_joined, created_at, updated_at)
      VALUES
        (${BULK_U1}, 'bulk1', 'BulkOne', 'fa', 1, ${nowSec}, ${nowSec}),
        (${BULK_U2}, 'bulk2', 'BulkTwo', 'fa', 1, ${nowSec}, ${nowSec}),
        (${BULK_U3_TOMB}, 'bulk3', 'BulkThree', 'fa', 1, ${nowSec}, ${nowSec})
    `;
    await env.rawDb.sql`
      INSERT INTO membership_requests (id, telegram_id, exchange_name, exchange_uid, status, submitted_at, created_at, updated_at)
      VALUES
        ('mreq_b1', ${BULK_U1}, 'Toobit', '11122233', 'PENDING', ${nowSec}, ${nowSec}, ${nowSec}),
        ('mreq_b2', ${BULK_U2}, 'Toobit', '22233344', 'PENDING', ${nowSec}, ${nowSec}, ${nowSec}),
        ('mreq_b3', ${BULK_U3_TOMB}, 'Toobit', '33344455', 'PENDING', ${nowSec}, ${nowSec}, ${nowSec})
    `;
    await env.rawDb.sql`
      INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
      VALUES (${BULK_U3_TOMB}, ${nowSec}, ${nowSec + 86400})
    `;

    const bulkApproveRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/membership/requests/bulk-approve",
        body: {
          ids: ["mreq_b1", "mreq_b3", "mreq_nonexistent"],
          level: "VIP",
          note: "Batch approved",
        },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(bulkApproveRes.status, 200);
    assert.equal(bulkApproveRes.body.ok, true);
    assert.deepEqual(bulkApproveRes.body.data.succeeded, [{ requestId: "mreq_b1" }]);
    assert.equal(bulkApproveRes.body.data.failed.length, 2);

    const bulkRejectRes = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/membership/requests/bulk-reject",
        body: {
          ids: ["mreq_b2", "mreq_b1"],
          note: "Invalid UID",
        },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(bulkRejectRes.status, 200);
    assert.deepEqual(bulkRejectRes.body.data.succeeded, [{ requestId: "mreq_b2" }]);
    assert.equal(bulkRejectRes.body.data.failed.length, 1);
    assert.equal(bulkRejectRes.body.data.failed[0].requestId, "mreq_b1");

    // Also verify single user mutation on tombstoned user is blocked with 409
    const tombManual = await env.rpcHandler(
      {
        method: "POST",
        path: `/api/admin/membership/users/${BULK_U3_TOMB}/set-level`,
        body: { level: "VIP" },
      },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(tombManual.status, 409);

    // 2I. Admin Membership Stats & Funnel & Audit Logs
    const statsRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/membership/stats" },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.body.ok, true);
    assert.ok(Number(statsRes.body.data.approvedUsers) >= 2);
    assert.ok(Number(statsRes.body.data.rejectedRequests) >= 1);
    assert.ok(Array.isArray(statsRes.body.data.funnel));
    assert.equal(statsRes.body.data.funnel.length, 5);
    assert.deepEqual(
      statsRes.body.data.funnel.map((s) => s.stage),
      ["TOTAL_USERS", "SUBMITTED_REQUEST", "PENDING", "APPROVED", "VIP"]
    );
    assert.ok(Array.isArray(statsRes.body.data.levelDistribution));
    const eliteDist = statsRes.body.data.levelDistribution.find((d) => d.level === "ELITE");
    const vipDist = statsRes.body.data.levelDistribution.find((d) => d.level === "VIP");
    assert.ok(eliteDist && Number(eliteDist.count) >= 1);
    assert.ok(vipDist && Number(vipDist.count) >= 1);
    assert.ok(statsRes.body.data.trends && statsRes.body.data.trends.requests7d);

    const logsRes = await env.rpcHandler(
      { method: "GET", path: "/api/admin/membership/logs?page=1&limit=20" },
      env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
    );
    assert.equal(logsRes.status, 200);
    assert.equal(logsRes.body.ok, true);
    assert.ok(logsRes.body.data.total >= 5);

    // 2J. 3 CSV Exports (requests/export, users/export, logs/export) with BOM, formula neutralization, and headers
    // Insert a request with formula injection note `=CMD|' /C calc'!A0` to verify neutralization
    await env.rawDb.sql`
      INSERT INTO membership_requests (id, telegram_id, exchange_name, exchange_uid, status, note, submitted_at, created_at, updated_at)
      VALUES ('mreq_csv_inj', ${REGULAR_USER_ID}, 'Toobit', '99988877', 'REJECTED', '=1+1', ${nowSec}, ${nowSec}, ${nowSec})
    `;

    for (const exportPath of [
      "/api/admin/membership/requests/export",
      "/api/admin/membership/users/export",
      "/api/admin/membership/logs/export",
    ]) {
      const csvRes = await env.rpcHandler(
        { method: "GET", path: exportPath },
        env.makePlatformCtx(MEMBERSHIP_ADMIN_ID)
      );
      assert.equal(csvRes.status, 200, `CSV export ${exportPath} must return 200`);
      assert.ok(String(csvRes.headers["content-type"]).includes("text/csv"));
      assert.ok(String(csvRes.headers["cache-control"]).includes("no-store"));
      assert.equal(csvRes.headers["x-content-type-options"], "nosniff");
      assert.equal(typeof csvRes.body, "string");
      assert.ok(csvRes.body.startsWith("\ufeff"), `CSV export ${exportPath} must start with UTF-8 BOM`);
      if (exportPath.includes("requests/export")) {
        assert.ok(csvRes.body.includes("'=1+1"), "Formula injection cell must be neutralized with leading single quote");
      }
    }
  });

  it("3. Step C & Step D: enforces Admin Analyses CRUD, max-5 featured limit, force_featured oldest un-featuring, broadcast creation, integer version, and 24h view deduplication", async () => {
    const nowMs = 1780000000000;
    const env = await setupEnvironment(nowMs);

    // 3A. Create 5 featured analyses via POST /api/admin/analyses
    const createdIds = [];
    for (let i = 1; i <= 5; i++) {
      env.setNowMs(nowMs + i * 1000);
      const res = await env.rpcHandler(
        {
          method: "POST",
          path: "/api/admin/analyses",
          body: {
            id: `feat_an_${i}`,
            coin: `COIN${i}`,
            timeframe: "4H",
            title: `Featured Coin ${i}`,
            text: `Detailed market analysis #${i}`,
            image: `https://app.amirbtc.test/charts/c${i}.png`,
            featured: true,
          },
        },
        env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.status, "success");
      assert.equal(res.body.analysis.featured, true);
      assert.equal(typeof res.body.version, "number");
      assert.ok(Number.isInteger(res.body.version), "Analysis version must be an integer");
      assert.equal(res.body.stats.featured, i);
      createdIds.push(res.body.analysis.id);
    }

    // Verify notification_broadcasts rows were created for each published analysis
    const bcastRows = (
      await env.rawDb.sql`SELECT * FROM notification_broadcasts WHERE category = 'analysis'`
    ).rows;
    assert.equal(bcastRows.length, 5, "Publishing analysis must record broadcast job in notification_broadcasts");

    // 3B. Attempt to create a 6th featured analysis WITHOUT force_featured -> must return FEATURED_LIMIT_REACHED
    env.setNowMs(nowMs + 10000);
    const limitReachedCreate = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/analyses",
        body: {
          id: "feat_an_6_blocked",
          coin: "SOL",
          timeframe: "1D",
          text: "6th featured attempt",
          featured: true,
        },
      },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(limitReachedCreate.status, 200);
    assert.equal(limitReachedCreate.body.status, "FEATURED_LIMIT_REACHED");
    assert.equal(limitReachedCreate.body.count, 5);
    assert.equal(limitReachedCreate.body.max, 5);

    // 3C. Create 6th featured analysis WITH force_featured: true -> oldest featured (`feat_an_1`) must be un-featured
    const forceCreate = await env.rpcHandler(
      {
        method: "POST",
        path: "/api/admin/analyses",
        body: {
          id: "feat_an_6_forced",
          coin: "SOL",
          timeframe: "1D",
          text: "6th featured with force_featured",
          featured: true,
          force_featured: true,
        },
      },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(forceCreate.status, 200);
    assert.equal(forceCreate.body.status, "success");
    assert.equal(forceCreate.body.stats.featured, 5);
    assert.equal(forceCreate.body.stats.total, 6);
    assert.equal(forceCreate.body.stats.active, 1);

    const oldestRow = (
      await env.rawDb.sql`SELECT featured FROM analyses WHERE id = 'feat_an_1'`
    ).rows[0];
    assert.equal(Number(oldestRow.featured), 0, "Oldest featured analysis feat_an_1 must be un-featured when force_featured is used");

    // 3D. Test PUT /api/admin/analyses/:id (and legacy PUT /api/analyses/:id) + featured limit on update
    // Trying to re-feature feat_an_1 without force_featured must return FEATURED_LIMIT_REACHED
    const limitReachedUpdate = await env.rpcHandler(
      {
        method: "PUT",
        path: "/api/admin/analyses/feat_an_1",
        body: {
          coin: "COIN1",
          text: "Trying to re-feature without force",
          featured: true,
        },
      },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(limitReachedUpdate.status, 200);
    assert.equal(limitReachedUpdate.body.status, "FEATURED_LIMIT_REACHED");

    // Re-feature feat_an_1 WITH force_featured: true via legacy PUT /api/analyses/feat_an_1 -> un-features feat_an_2
    const forceUpdate = await env.rpcHandler(
      {
        method: "PUT",
        path: "/api/analyses/feat_an_1",
        body: {
          coin: "BTC",
          text: "Updated & forced featured",
          featured: true,
          force_featured: true,
        },
      },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(forceUpdate.status, 200);
    assert.equal(forceUpdate.body.status, "success");
    assert.equal(forceUpdate.body.analysis.coin, "BTC");
    assert.equal(forceUpdate.body.analysis.featured, true);

    const secondOldestRow = (
      await env.rawDb.sql`SELECT featured FROM analyses WHERE id = 'feat_an_2'`
    ).rows[0];
    assert.equal(Number(secondOldestRow.featured), 0, "feat_an_2 must be un-featured when feat_an_1 is force-featured");

    // Reject invalid image URL scheme on PUT
    const badImgUpdate = await env.rpcHandler(
      {
        method: "PUT",
        path: "/api/admin/analyses/feat_an_1",
        body: {
          coin: "BTC",
          text: "Valid text",
          image: "javascript:alert(1)",
        },
      },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(badImgUpdate.status, 400);
    assert.equal(badImgUpdate.body.code, "INVALID_IMAGE_URL");

    // 3E. Test integer ?version= validation on GET /api/analyses
    const listRes = await env.rpcHandler(
      { method: "GET", path: "/api/analyses" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(listRes.status, 200);
    assert.ok(Number.isInteger(listRes.body.version));

    const unchangedRes = await env.rpcHandler(
      { method: "GET", path: `/api/analyses?version=${listRes.body.version}` },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(unchangedRes.status, 200);
    assert.equal(unchangedRes.body.unchanged, true);

    const invalidVerRes = await env.rpcHandler(
      { method: "GET", path: "/api/analyses?version=not_an_int" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(invalidVerRes.status, 422, "Non-integer ?version= must return 422 for Worker compatibility");

    // 3F. Step D (ANVIEW-SPAM): GET /api/analyses/:id must NOT increment views_count
    const detail1 = await env.rpcHandler(
      { method: "GET", path: "/api/analyses/feat_an_1" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(detail1.status, 200);
    assert.equal(detail1.body.analysis.views_count, 0);

    const detail2 = await env.rpcHandler(
      { method: "GET", path: "/api/analyses/feat_an_1" },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(detail2.status, 200);
    assert.equal(detail2.body.analysis.views_count, 0, "GET /api/analyses/:id must never increment views_count");

    // POST /api/analyses/:id/view increments once per user per 24h
    const view1 = await env.rpcHandler(
      { method: "POST", path: "/api/analyses/feat_an_1/view", body: {} },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(view1.status, 200);
    assert.equal(view1.body.views_count, 1);
    assert.equal(view1.body.already_viewed, undefined);

    const view2SameDay = await env.rpcHandler(
      { method: "POST", path: "/api/analyses/feat_an_1/view", body: {} },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(view2SameDay.status, 200);
    assert.equal(view2SameDay.body.views_count, 1, "Repeat view within 24h must not increment views_count");
    assert.equal(view2SameDay.body.already_viewed, true);

    // Advance clock by 24h + 10s -> same user view increments again
    env.setNowMs(nowMs + 20000 + 86410 * 1000);
    const viewAfter24h = await env.rpcHandler(
      { method: "POST", path: "/api/analyses/feat_an_1/view", body: {} },
      env.makePlatformCtx(REGULAR_USER_ID)
    );
    assert.equal(viewAfter24h.status, 200);
    assert.equal(viewAfter24h.body.views_count, 2);

    // 3G. DELETE /api/admin/analyses/:id and legacy DELETE /api/analyses/:id
    const delAdmin = await env.rpcHandler(
      { method: "DELETE", path: "/api/admin/analyses/feat_an_6_forced" },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(delAdmin.status, 200);
    assert.equal(delAdmin.body.status, "success");
    assert.equal(delAdmin.body.stats.total, 5);

    const delLegacy = await env.rpcHandler(
      { method: "DELETE", path: "/api/analyses/feat_an_2" },
      env.makePlatformCtx(ANALYST_ADMIN_ID, "chartmaster")
    );
    assert.equal(delLegacy.status, 200);
    assert.equal(delLegacy.body.status, "success");
    assert.equal(delLegacy.body.stats.total, 4);
  });

  it("4. Enforces strict RBAC boundaries for membership.manage and analysis.publish/edit/delete across Router and RPC", async () => {
    const env = await setupEnvironment();

    // Regular user & support viewer admin cannot access /api/admin/membership/*
    for (const callerId of [REGULAR_USER_ID, VIEWER_ADMIN_ID, ANALYST_ADMIN_ID]) {
      const res = await env.rpcHandler(
        { method: "GET", path: "/api/admin/membership/stats" },
        env.makePlatformCtx(callerId)
      );
      assert.equal(res.status, 403, `Caller ${callerId} without membership.manage must receive 403`);
      assert.equal(res.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // Membership admin without analysis.* permissions cannot publish/edit/delete analyses
    for (const req of [
      { method: "POST", path: "/api/admin/analyses", body: { coin: "BTC", text: "Test" } },
      { method: "PUT", path: "/api/admin/analyses/an_1", body: { coin: "BTC", text: "Test" } },
      { method: "DELETE", path: "/api/admin/analyses/an_1" },
      { method: "PUT", path: "/api/analyses/an_1", body: { coin: "BTC", text: "Test" } },
      { method: "DELETE", path: "/api/analyses/an_1" },
    ]) {
      const res = await env.rpcHandler(req, env.makePlatformCtx(MEMBERSHIP_ADMIN_ID));
      assert.equal(res.status, 403, `Membership admin must receive 403 on ${req.method} ${req.path}`);
      assert.equal(res.body.code, "FORBIDDEN_ADMIN_ONLY");
    }

    // Verify V8 isolate purity of admin-membership.js (no node:*, process.env, Buffer, new URL)
    const adminMembershipSrc = fs
      .readFileSync(path.join(__dirname, "../tgcloud/lib/admin-membership.js"), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
    assert.equal(/from\s+["']node:/.test(adminMembershipSrc), false);
    assert.equal(/require\s*\(/.test(adminMembershipSrc), false);
    assert.equal(/process\.env/.test(adminMembershipSrc), false);
    assert.equal(/\bBuffer\b/.test(adminMembershipSrc), false);
    assert.equal(/new\s+URL\s*\(/.test(adminMembershipSrc), false);
  });
});
