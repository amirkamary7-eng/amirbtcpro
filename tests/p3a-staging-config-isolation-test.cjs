"use strict";

/**
 * P3-A1 — Telegram-Only Staging Configuration & Production Isolation Test Suite
 *
 * Covers all 14+ verification requirements:
 * 1. Confirmed App ID (8755978320) & WebApp URL (https://app8755978320.tgcloud.ai/) resolution.
 * 2. Missing channel & bot remain null across config, default RPC handler, router, bootstrap, & dispatcher.
 * 3. Missing Cloudflare URL keeps S2S disabled (503) without blocking Mini App / SQLite functionality.
 * 4. Empty & whitespace values fail closed.
 * 5. Malformed channel, bot, WebApp URL, App ID, & Worker URL values are rejected.
 * 6. Production channel identifiers (@amir_BTC_2024 / amir_btc_2024) are rejected.
 * 7. Production bot identifiers (Amir_BTC_AssistantBot / AmirBTCAssistantBot) are rejected.
 * 8. Production Worker / API / Pages URLs are rejected.
 * 9. Numeric Telegram chat IDs remain usable as API chat_id without generating t.me/-100... links.
 * 10. P0 / P0-FIX fail-closed behavior on old DB channel_joined=1 remains intact (dispatcher + /telegram webhook + check-join).
 * 11. Public RPC still rejects internal /telegram & /api/internal/* routes and _system_secrets stays sealed.
 * 12. Telegram initData, admin authorization, & S2S HMAC signing remain strictly enforced.
 * 13. Telegram-only build config (scripts/pages-config.mjs) works without WORKER_API_URL & excludes Prod CSP.
 * 14. Explicit Production WORKER_API_URL or malformed WORKER_API_URL causes clear build rejection.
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
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const db = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_DB__;
              if (!active) return undefined;
              const val = active[prop];
              return typeof val === "function" ? (...args) => val.apply(active, args) : val;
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
            constructor(message, parameters = {}) {
              super(message);
              this.name = "EndpointError";
              this.parameters = parameters;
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
    if (!params || typeof params !== "object" || Array.isArray(params)) return params ?? {};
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
      return { rowsAffected: Number(info.changes ?? 0), lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
    },
    async get(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      return (Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get()) ?? null;
    },
    async all(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      return (Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all()) ?? [];
    },
  };
}

async function setupMigratedDb() {
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);
  return rawDb;
}

describe("P3-A1 — Telegram-Only Staging Configuration & Production Isolation", () => {
  it("1 & 2. Confirmed App ID (8755978320), WebApp URL & Staging Worker URL resolve while botUsername & requiredChannel remain null across default runtime & handlers", async () => {
    const cfg = await import("../tgcloud/lib/staging-config.js");
    assert.equal(cfg.TELEGRAM_TEST_APP_ID, "8755978320");
    assert.equal(cfg.TELEGRAM_TEST_WEBAPP_URL, "https://app8755978320.tgcloud.ai/");
    assert.equal(cfg.DEFAULT_REQUIRED_CHANNEL, null);
    assert.equal(cfg.DEFAULT_BOT_USERNAME, null);
    assert.equal(cfg.DEFAULT_CLOUDFLARE_BASE_URL, "https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev");
    assert.equal(cfg.validateBotUsername("AMIRBTCprobot"), "AMIRBTCprobot");
    assert.equal(cfg.validateBotUsername("@AMIRBTCprobot"), "AMIRBTCprobot");

    const defaults = cfg.getDefaultStagingConfig();
    assert.deepEqual(defaults, {
      environment: "telegram-staging",
      telegramAppId: "8755978320",
      webAppUrl: "https://app8755978320.tgcloud.ai/",
      requiredChannel: null,
      botUsername: null,
      cloudflareBaseUrl: "https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev",
    });

    const rawDb = await setupMigratedDb();
    globalThis.__TEST_SDK_DB__ = rawDb;
    const prevFetch = globalThis.__TEST_SDK_FETCH__;
    const prevApi = globalThis.__TEST_SDK_API__;
    globalThis.__TEST_SDK_FETCH__ = async () => {
      throw new Error("Unexpected outbound fetch when cloudflareBaseUrl is null");
    };
    globalThis.__TEST_SDK_API__ = {};

    try {
      const rpcMod = await import("../tgcloud/endpoints/rpc.js");
      const nowSec = Math.floor(Date.now() / 1000);
      const initData = { user: { id: 810001, username: "tg_only_user", first_name: "Test" }, auth_date: nowSec };

      const healthRes = await rpcMod.default({ method: "GET", path: "/api/health" }, { initData });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.body.telegram_app_id, "8755978320");
      assert.equal(healthRes.body.web_app_url, "https://app8755978320.tgcloud.ai/");

      const bootRes = await rpcMod.default({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData });
      assert.equal(bootRes.status, 200);
      assert.equal(bootRes.body.telegram_app_id, "8755978320");
      assert.equal(bootRes.body.web_app_url, "https://app8755978320.tgcloud.ai/");
      assert.equal(bootRes.body.bot_username, null);
      assert.equal(bootRes.body.required_channel, null);

      // Native handlers wire staging defaults transparently
      const { default: msgHandler } = await import("../tgcloud/handlers/message.js");
      const { default: cbHandler } = await import("../tgcloud/handlers/callback_query.js");
      const sentCalls = [];
      const mockApi = {
        async sendMessage(p) { sentCalls.push(p); return { ok: true }; },
        async answerCallbackQuery(p) { sentCalls.push(p); return { ok: true }; },
      };

      const mRes = await msgHandler(
        { update_id: 77001, message: { message_id: 1, from: { id: 810002, is_bot: false, first_name: "M" }, chat: { id: 810002, type: "private" }, text: "/start" } },
        { db: rawDb, api: mockApi, nowSec }
      );
      assert.equal(mRes.ok, true);
      assert.equal(mRes.result.disabled, true);
      assert.equal(mRes.result.channelJoined, false);

      const cRes = await cbHandler(
        { update_id: 77002, callback_query: { id: "cb77", from: { id: 810002, is_bot: false, first_name: "M" }, message: { message_id: 1, chat: { id: 810002, type: "private" } }, data: "check_join" } },
        { db: rawDb, api: mockApi, nowSec }
      );
      assert.equal(cRes.ok, true);
      assert.equal(cRes.result.disabled, true);
      assert.equal(cRes.result.channelJoined, false);
    } finally {
      globalThis.__TEST_SDK_DB__ = undefined;
      globalThis.__TEST_SDK_FETCH__ = prevFetch;
      globalThis.__TEST_SDK_API__ = prevApi;
    }
  });

  it("3. Missing Cloudflare URL returns 503 CLOUDFLARE_S2S_DISABLED without blocking Mini App / SQLite functionality", async () => {
    const rawDb = await setupMigratedDb();
    let outboundCalls = 0;
    const mockFetch = async () => {
      outboundCalls += 1;
      throw new Error("Should never be called");
    };
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpc = createRpcEndpointHandler({ rawDb, cloudflareBaseUrl: null, fetchImpl: mockFetch });
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 810003, username: "sqlite_ok" }, auth_date: nowSec };

    const boot = await rpc({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData });
    assert.equal(boot.status, 200);

    const wlPut = await rpc({ method: "PUT", path: "/api/watchlist", body: { symbols: ["BTC", "ETH"] } }, { initData });
    assert.equal(wlPut.status, 200);
    assert.deepEqual(wlPut.body.symbols, ["BTC", "ETH"]);

    const aiRes = await rpc({ method: "POST", path: "/api/assistant/chat", body: { message: "hi" } }, { initData });
    assert.equal(aiRes.status, 503);
    assert.equal(aiRes.body.code, "CLOUDFLARE_S2S_DISABLED");
    assert.equal(outboundCalls, 0);
  });

  it("4 & 5. Empty, whitespace, & malformed channel, bot, URL, and App ID values fail closed", async () => {
    const cfg = await import("../tgcloud/lib/staging-config.js");

    for (const blank of [undefined, null, "", "   ", "\t\n"]) {
      assert.equal(cfg.normalizeRequiredChannelHandle(blank), null);
      assert.equal(cfg.validateBotUsername(blank), null);
      assert.equal(cfg.validateCloudflareBaseUrl(blank), null);
      assert.equal(cfg.validateWebAppUrl(blank), null);
      assert.equal(cfg.validateTelegramAppId(blank), null);
    }

    for (const badChannel of ["bad channel!", "@@double", "ab", "https://t.me/test_chan", "t.me/test_chan", "0", "-0", "test/chan", "test?x=1"]) {
      assert.equal(cfg.normalizeRequiredChannelHandle(badChannel), null, `Expected null for channel: ${badChannel}`);
    }

    for (const badBot of ["bad bot!", "@@double_bot", "ab", "https://t.me/test_bot", "bot/path", "bot?x=1", 12345]) {
      assert.equal(cfg.validateBotUsername(badBot), null, `Expected null for bot: ${String(badBot)}`);
    }

    for (const badUrl of [
      "http://staging.example.com",
      "ftp://staging.example.com",
      "https://user:pass@staging.example.com",
      "https://staging.example.com?q=1",
      "https://staging.example.com#frag",
      "https://staging.example.com/../etc",
      "https://bad host.com",
      "https://localhost",
      "https://staging.example.com:99999",
      "not-a-url",
    ]) {
      assert.equal(cfg.validateCloudflareBaseUrl(badUrl), null, `Expected null Cloudflare URL for: ${badUrl}`);
      assert.equal(cfg.validateWebAppUrl(badUrl), null, `Expected null WebApp URL for: ${badUrl}`);
    }

    for (const badAppId of ["0", "00000", "-8755978320", "123", "abc8755978320", "8755978320!"]) {
      assert.equal(cfg.validateTelegramAppId(badAppId), null, `Expected null App ID for: ${badAppId}`);
    }

    const explicitBadResolved = cfg.resolveStagingConfig({
      telegramAppId: "not-an-id",
      webAppUrl: "http://insecure.example.com",
      requiredChannel: "bad channel!",
      botUsername: "bad bot!",
      cloudflareBaseUrl: "http://insecure.example.com",
    });
    assert.equal(explicitBadResolved.telegramAppId, null);
    assert.equal(explicitBadResolved.webAppUrl, null);
    assert.equal(explicitBadResolved.requiredChannel, null);
    assert.equal(explicitBadResolved.botUsername, null);
    assert.equal(explicitBadResolved.cloudflareBaseUrl, null);
  });

  it("6, 7 & 8. Production channel, bot, API, Worker, and Pages identifiers are strictly rejected everywhere", async () => {
    const cfg = await import("../tgcloud/lib/staging-config.js");
    const { validateCloudflareBaseUrl } = await import("../tgcloud/lib/cloudflare-bridge.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const dispatcher = await import("../tgcloud/lib/bot-dispatcher.js");

    for (const prodChannel of ["amir_btc_2024", "@amir_BTC_2024", "@AMIR_BTC_2024", "  @amir_btc_2024  "]) {
      assert.equal(cfg.normalizeRequiredChannelHandle(prodChannel), null);
      assert.equal(dispatcher.normalizeRequiredChannelHandle(prodChannel), null);
      assert.equal(cfg.isForbiddenProductionChannel(prodChannel), true);
    }

    for (const prodBot of ["Amir_BTC_AssistantBot", "@Amir_BTC_AssistantBot", "amir_btc_assistantbot", "AmirBTCAssistantBot", "@AMIRBTCASSISTANTBOT"]) {
      assert.equal(cfg.validateBotUsername(prodBot), null);
      assert.equal(cfg.isForbiddenProductionBot(prodBot), true);
    }

    for (const prodUrl of [
      "https://api.amirbtc.com",
      "https://api.amirbtc.com/",
      "https://sub.amirbtc.com",
      "https://amirbtc.com",
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev/",
      "https://amir-btc-assistant-pages.pages.dev",
      "https://amir-btc.pages.dev",
    ]) {
      assert.equal(cfg.validateCloudflareBaseUrl(prodUrl), null, `staging-config must reject Prod URL: ${prodUrl}`);
      assert.equal(validateCloudflareBaseUrl(prodUrl), null, `cloudflare-bridge must reject Prod URL: ${prodUrl}`);
      assert.equal(cfg.validateWebAppUrl(prodUrl), null, `validateWebAppUrl must reject Prod URL: ${prodUrl}`);
    }
    assert.equal(cfg.validateWebAppUrl("https://t.me/Amir_BTC_AssistantBot/app"), null);

    // Passing Production overrides into RPC handler must fail closed
    const rawDb = await setupMigratedDb();
    let outboundAttempted = false;
    const rpc = createRpcEndpointHandler({
      rawDb,
      cloudflareBaseUrl: "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
      requiredChannel: "@amir_BTC_2024",
      botUsername: "Amir_BTC_AssistantBot",
      webAppUrl: "https://api.amirbtc.com/",
      fetchImpl: async () => {
        outboundAttempted = true;
        throw new Error("Must never call Production URL");
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 810004, username: "prod_reject" }, auth_date: nowSec };

    const boot = await rpc({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData });
    assert.equal(boot.status, 200);
    assert.equal(boot.body.required_channel, null);
    assert.equal(boot.body.bot_username, null);
    assert.equal(boot.body.web_app_url, null);

    const check = await rpc({ method: "GET", path: "/api/check-join" }, { initData });
    assert.equal(check.status, 503);
    assert.equal(check.body.code, "CHANNEL_VERIFICATION_DISABLED");

    const ai = await rpc({ method: "POST", path: "/api/assistant/chat", body: { message: "ping" } }, { initData });
    assert.equal(ai.status, 503);
    assert.equal(ai.body.code, "CLOUDFLARE_S2S_DISABLED");
    assert.equal(outboundAttempted, false);
  });

  it("9. Numeric chat IDs remain usable for Telegram API calls and never become t.me/-100... links", async () => {
    const cfg = await import("../tgcloud/lib/staging-config.js");
    const dispatcher = await import("../tgcloud/lib/bot-dispatcher.js");
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");

    const numericId = "-1001987654321";
    assert.equal(cfg.normalizeRequiredChannelHandle(numericId), numericId);
    assert.equal(cfg.buildChannelJoinUrl(numericId), null);
    assert.equal(cfg.buildChannelJoinUrl("@test_staging_chan"), "https://t.me/test_staging_chan");

    const markup = dispatcher.buildJoinGateReplyMarkup(numericId);
    assert.ok(markup && Array.isArray(markup.inline_keyboard));
    const serialized = JSON.stringify(markup);
    assert.equal(serialized.includes("t.me/-100"), false);
    assert.equal(serialized.includes("t.me/100"), false);
    assert.equal(serialized.includes("check_join"), true);

    const rawDb = await setupMigratedDb();
    const getChatMemberCalls = [];
    const rpc = createRpcEndpointHandler({
      rawDb,
      requiredChannel: numericId,
      apiClient: {
        async getChatMember(params) {
          getChatMemberCalls.push(params);
          return { status: "member" };
        },
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 810005, username: "num_chan" }, auth_date: nowSec };

    const check = await rpc({ method: "GET", path: "/api/check-join" }, { initData });
    assert.equal(check.status, 200);
    assert.equal(check.body.joined, true);
    assert.equal(check.body.required_channel, numericId);
    assert.equal(getChatMemberCalls[0].chat_id, numericId);

    // Telegram /start via bot-dispatcher must not emit t.me/-100... for numeric chat ID
    const sent = [];
    const dRes = await dispatcher.dispatchTelegramUpdate(
      {
        update_id: 77100,
        message: {
          message_id: 10,
          from: { id: 810006, is_bot: false, first_name: "NumUser" },
          chat: { id: 810006, type: "private" },
          text: "/start",
        },
      },
      {
        db: rawDb,
        api: { async sendMessage(p) { sent.push(p); return { ok: true }; } },
        nowSec,
      },
      { requiredChannel: numericId }
    );
    assert.equal(dRes.ok, true);
    assert.equal(JSON.stringify(sent).includes("t.me/-100"), false);
    assert.equal(JSON.stringify(sent).includes("t.me/100"), false);
  });

  it("10. Existing P0 / P0-FIX fail-closed behavior holds across dispatcher, /telegram webhook, & check-join even if DB channel_joined=1", async () => {
    const rawDb = await setupMigratedDb();
    const nowSec = Math.floor(Date.now() / 1000);
    const uid = "810007";
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, channel_joined, channel_verified_at, created_at, updated_at)
       VALUES (:uid, 'legacy_joined', 'Legacy', 1, :nowSec, :nowSec, :nowSec)`,
      { ":uid": uid, ":nowSec": nowSec }
    );

    // A) /telegram webhook /start must NOT claim membership when requiredChannel is null
    const { createTelegramServerlessApp } = await import("../tgcloud/lib/router.js");
    await rawDb.run(
      "INSERT OR REPLACE INTO _system_secrets (key_name, secret_val, updated_at) VALUES (:k, :v, unixepoch())",
      { ":k": "TELEGRAM_WEBHOOK_SECRET", ":v": "staging-webhook-secret-xyz" }
    );
    const app = createTelegramServerlessApp({ rawDb });
    const whRes = await app.handleRequest({
      method: "POST",
      url: "/telegram",
      headers: { "x-telegram-bot-api-secret-token": "staging-webhook-secret-xyz" },
      body: {
        message: {
          message_id: 20,
          from: { id: Number(uid), is_bot: false, first_name: "Legacy" },
          chat: { id: Number(uid), type: "private" },
          text: "/start",
        },
      },
    });
    const whBody = await whRes.json();
    assert.equal(whRes.status, 200);
    assert.equal(whBody.channel_joined, false);

    // B) GET /api/check-join fails closed with 503 CHANNEL_VERIFICATION_DISABLED
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpc = createRpcEndpointHandler({ rawDb });
    const check = await rpc(
      { method: "GET", path: "/api/check-join" },
      { initData: { user: { id: Number(uid), username: "legacy_joined" }, auth_date: nowSec } }
    );
    assert.equal(check.status, 503);
    assert.equal(check.body.channel_joined, false);
    assert.equal(check.body.joined, false);

    // C) bot-dispatcher fails closed
    const dispatcher = await import("../tgcloud/lib/bot-dispatcher.js");
    const dRes = await dispatcher.dispatchTelegramUpdate(
      {
        update_id: 77200,
        message: { message_id: 21, from: { id: Number(uid), is_bot: false, first_name: "Legacy" }, chat: { id: Number(uid), type: "private" }, text: "/start" },
      },
      { db: rawDb, api: { async sendMessage() { return { ok: true }; } }, nowSec }
    );
    assert.equal(dRes.ok, true);
    assert.equal(dRes.result.channelJoined, false);
    assert.equal(dRes.result.disabled, true);
  });

  it("11 & 12. Security invariants intact: RPC blocks internal/S2S routes, auth/admin checks enforce 401/403, & S2S HMAC signs valid staging URLs", async () => {
    const rawDb = await setupMigratedDb();
    await rawDb.run(
      "INSERT OR REPLACE INTO _system_secrets (key_name, secret_val, updated_at) VALUES (:k, :v, unixepoch())",
      { ":k": "CF_S2S_SHARED_SECRET", ":v": "staging-s2s-secret-0123456789abcdef" }
    );
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");

    const s2sSeen = [];
    const rpc = createRpcEndpointHandler({
      rawDb,
      cloudflareBaseUrl: "https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev",
      fetchImpl: async (url, init) => {
        s2sSeen.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ reply: "ok" }) };
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 810008, username: "sec_user" }, auth_date: nowSec };

    // Missing initData -> 401
    const noAuth = await rpc({ method: "POST", path: "/api/users/bootstrap", body: {} }, {});
    assert.equal(noAuth.status, 401);

    // Internal routes via RPC -> blocked (403 for forbidden internal/S2S paths, 404 for disallowed route)
    for (const internalPath of ["/telegram", "/api/internal/s2s/alerts/trigger", "/api/internal/s2s/news/ingest"]) {
      const blocked = await rpc({ method: "POST", path: internalPath, body: {} }, { initData });
      assert.equal(blocked.status, 403, `Internal route must be blocked on RPC: ${internalPath}`);
    }
    const secretsBlocked = await rpc({ method: "GET", path: "/api/internal/secrets" }, { initData });
    assert.ok(secretsBlocked.status === 403 || secretsBlocked.status === 404);

    // Non-admin on admin route -> 403
    const nonAdmin = await rpc({ method: "POST", path: "/api/admin/campaigns", body: { title_fa: "T", title_en: "T" } }, { initData });
    assert.equal(nonAdmin.status, 403);

    // Explicit valid staging S2S call signs HMAC headers properly
    const chatRes = await rpc({ method: "POST", path: "/api/assistant/chat", body: { message: "btc" } }, { initData });
    assert.equal(chatRes.status, 200);
    assert.equal(s2sSeen.length, 1);
    assert.ok(s2sSeen[0].url.startsWith("https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev/"));
    assert.ok(s2sSeen[0].init.headers["X-S2S-Signature"]);
    assert.ok(s2sSeen[0].init.headers["X-S2S-Timestamp"]);
    assert.ok(s2sSeen[0].init.headers["X-S2S-Nonce"]);
  });

  it("13 & 14. Build configuration (scripts/pages-config.mjs) supports Telegram-only builds & rejects Production/malformed WORKER_API_URL", async () => {
    const pagesCfg = await import("../scripts/pages-config.mjs");

    // Empty / absent WORKER_API_URL -> telegram-only mode, zero Production or workers.dev CSP origins
    for (const emptyEnv of [{}, { WORKER_API_URL: "" }, { WORKER_API_URL: "   " }]) {
      const resolved = pagesCfg.resolvePagesBuildConfig(emptyEnv);
      assert.equal(resolved.mode, "telegram-only");
      assert.equal(resolved.telegramAppId, "8755978320");
      assert.equal(resolved.webAppUrl, "https://app8755978320.tgcloud.ai/");
      assert.equal(resolved.workerApiUrl, null);
      assert.equal(resolved.workerApiOrigin, null);
      assert.equal(resolved.cspConnectSrc, "connect-src 'self' https://scanner.tradingview.com");

      const cspHeader = pagesCfg.buildCspReportOnlyHeader(resolved);
      assert.equal(cspHeader.includes("amir-btc-assistant-api-production"), false);
      assert.equal(cspHeader.includes("api.amirbtc.com"), false);
      assert.equal(cspHeader.includes("workers.dev"), false);

      const sampleHtml = `<head><script>window.API_BASE = window.API_BASE || "https://app8755978320.tgcloud.ai";</script></head>`;
      assert.equal(pagesCfg.applyApiBaseToHtml(sampleHtml, resolved), sampleHtml);
    }

    // Valid non-production staging WORKER_API_URL -> allowed in hybrid-worker mode
    const validStaging = pagesCfg.resolvePagesBuildConfig({
      WORKER_API_URL: "https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev/",
    });
    assert.equal(validStaging.mode, "hybrid-worker");
    assert.equal(validStaging.workerApiOrigin, "https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev");
    assert.equal(
      validStaging.cspConnectSrc,
      "connect-src 'self' https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev https://scanner.tradingview.com"
    );

    // Explicit Production or malformed WORKER_API_URL -> must throw clearly
    for (const forbiddenUrl of [
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
      "https://api.amirbtc.com",
      "https://amirbtc.com",
      "https://amir-btc-assistant-pages.pages.dev",
      "http://staging.example.com",
      "https://user:pass@staging.example.com",
      "not a url",
    ]) {
      assert.throws(
        () => pagesCfg.resolvePagesBuildConfig({ WORKER_API_URL: forbiddenUrl }),
        /(FORBIDDEN_PRODUCTION|INVALID)_WORKER_API_URL/,
        `Expected build rejection for WORKER_API_URL=${forbiddenUrl}`
      );
    }

    // Static scan confirms prepare-pages.mjs contains zero Production Worker/Pages fallbacks
    const prepareSrc = fs.readFileSync(path.join(ROOT, "scripts/prepare-pages.mjs"), "utf8");
    assert.equal(prepareSrc.includes("amir-btc-assistant-api-production"), false);
    assert.equal(prepareSrc.includes("api.amirbtc.com"), false);
    assert.equal(prepareSrc.includes("amir-btc-assistant-pages"), false);
  });
});
