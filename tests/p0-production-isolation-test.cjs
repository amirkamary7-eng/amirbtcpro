"use strict";

/**
 * P0 — Production Isolation Verification Suite
 *
 * Verifies that:
 * 1. No implicit Production API URL (https://api.amirbtc.com) fallback exists.
 * 2. No implicit Production channel (@amir_BTC_2024 / amir_btc_2024) fallback exists.
 * 3. No implicit Production bot username (Amir_BTC_AssistantBot / AmirBTCAssistantBot)
 *    or Production proxy Worker URL fallback exists in backend or frontend runtime.
 * 4. Missing or malformed S2S/channel/bot test configuration fails closed without outbound calls.
 * 5. Explicit valid test configuration is validated and used when supplied.
 * 6. Auth, HMAC/nonce S2S signing, and privilege-stripping protections remain intact.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const vm = require("node:vm");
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
      return { format: "module", shortCircuit: true, source: "export default {};" };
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

function loadAppConfigHarness(overrides = {}) {
  const src = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
  const startIdx = src.indexOf("function sanitizeBotUsername(");
  const endIdx = src.indexOf("function safeJsonParseLocalStorage(");
  assert.ok(startIdx !== -1 && endIdx > startIdx, "Config section must exist in app.js");
  const configSnippet = src.slice(startIdx, endIdx);

  const deepStart = src.indexOf("function getAnalysisDeepLink(");
  const deepEnd = src.indexOf("// ── SVG Icon Constants");
  assert.ok(deepStart !== -1 && deepEnd > deepStart);
  const deepSnippet = src.slice(deepStart, deepEnd);

  const proxyStart = src.indexOf("async function fetchWithProxy(");
  const proxyEnd = src.indexOf("//#endregion", proxyStart);
  assert.ok(proxyStart !== -1 && proxyEnd > proxyStart);
  const proxySnippet = src.slice(proxyStart, proxyEnd);

  const notifStart = src.indexOf("function handleNotifSubscription(");
  const notifEnd = src.indexOf("// #endregion", notifStart);
  assert.ok(notifStart !== -1 && notifEnd > notifStart);
  const notifSnippet = src.slice(notifStart, notifEnd);

  const openedUrls = [];
  const fetchCalls = [];
  const win = {
    API_BASE: "",
    ...(overrides.windowProps || {}),
  };
  const sandbox = {
    window: win,
    console: { warn: () => {}, error: () => {}, log: () => {} },
    encodeURIComponent,
    isRssUrl: () => false,
    showToast: () => {},
    t: (k) => k,
    getTg: () => overrides.tg || null,
    fetch: async (...args) => {
      fetchCalls.push(args);
      return { ok: true, json: async () => ({}), text: async () => "" };
    },
  };
  win.open = (...args) => openedUrls.push(args);
  sandbox.window.Telegram = overrides.telegram || undefined;

  vm.runInNewContext(
    `${configSnippet}\n${deepSnippet}\n${proxySnippet}\n${notifSnippet}\nthis.__export = { getBot: () => BOT_USERNAME, getChannel: () => REQUIRED_CHANNEL_HANDLE, getProxy: () => PROXY, setBot: (v) => { BOT_USERNAME = sanitizeBotUsername(v); }, getAnalysisDeepLink, fetchWithProxy, handleNotifSubscription, sanitizeBotUsername, sanitizeChannelHandle, sanitizeProxyUrl };`,
    sandbox
  );

  return { exports: sandbox.__export, openedUrls, fetchCalls, window: win };
}

function loadCampaignsDeepLinkHarness(botUsername) {
  const src = fs.readFileSync(path.join(ROOT, "campaigns.js"), "utf8");
  const start = src.indexOf("function _cmpDeepLink(");
  const end = src.indexOf("function _cmpCopyShare(");
  assert.ok(start !== -1 && end > start);
  const snippet = src.slice(start, end);
  const sandbox = {
    window: botUsername === undefined ? {} : { BOT_USERNAME: botUsername },
    encodeURIComponent,
    localized: (c, f) => c[f] || "",
    _cmpSafeRegUrl: () => "",
    t: (k) => k,
  };
  vm.runInNewContext(`${snippet}\nthis._cmpDeepLink = _cmpDeepLink; this._cmpShareText = _cmpShareText;`, sandbox);
  return sandbox;
}

describe("P0 — Production Isolation & Fail-Closed Guarantees", () => {
  it("1. Static runtime check: zero Production literals in tgcloud/, app.js, and campaigns.js", () => {
    const targets = [
      "tgcloud/endpoints/rpc.js",
      "tgcloud/lib/router.js",
      "tgcloud/lib/cloudflare-bridge.js",
      "tgcloud/lib/core-endpoints.js",
      "tgcloud/lib/bot-dispatcher.js",
      "app.js",
      "campaigns.js",
    ];
    const forbidden = [
      /api\.amirbtc\.com/i,
      /amir_btc_2024/i,
      /amir_btc_assistantbot/i,
      /amirbtcassistantbot/i,
      /proxyserveramirbtc\.amirkamary7\.workers\.dev/i,
      /amir-btc-assistant-api-production\.amirkamari9939\.workers\.dev/i,
    ];
    for (const rel of targets) {
      const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
      for (const rx of forbidden) {
        assert.equal(rx.test(content), false, `Forbidden Production literal ${rx} found in ${rel}`);
      }
    }
  });

  it("2. Cloudflare bridge: missing or malformed S2S URL fails closed (503 CLOUDFLARE_S2S_DISABLED) with zero outbound fetch calls", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const { createPrivilegedGateway } = await import("../tgcloud/lib/security-boundary.js");
    const { createCloudflareBridge, validateCloudflareBaseUrl } = await import("../tgcloud/lib/cloudflare-bridge.js");

    assert.equal(validateCloudflareBaseUrl(undefined), null);
    assert.equal(validateCloudflareBaseUrl(""), null);
    assert.equal(validateCloudflareBaseUrl("http://insecure.example.com"), null);
    assert.equal(validateCloudflareBaseUrl("https://bad host.example"), null);
    assert.equal(validateCloudflareBaseUrl("https://user:pass@evil.example"), null);
    assert.equal(validateCloudflareBaseUrl("https://test-s2s.example.invalid/"), "https://test-s2s.example.invalid");

    const fetchCalls = [];
    const mockFetch = async (...args) => {
      fetchCalls.push(args);
      return { ok: true, status: 200, json: async () => ({ status: "success" }) };
    };

    for (const badUrl of [undefined, "", "not-a-url", "http://plain.example.com"]) {
      const gw = createPrivilegedGateway(rawDb);
      const bridge = createCloudflareBridge({
        privilegedGateway: gw,
        publicDb: gw.getPublicDb(),
        cloudflareBaseUrl: badUrl,
        fetchImpl: mockFetch,
      });
      const res = await bridge.callCloudflareS2s({
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        payload: { message: "hi" },
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 503);
      assert.equal(res.data.code, "CLOUDFLARE_S2S_DISABLED");
      assert.equal(fetchCalls.length, 0, "Missing/invalid S2S URL must perform zero outbound fetch calls");
    }

    // RPC gateway with no cloudflareBaseUrl -> /api/assistant/chat returns 503 and zero fetch calls
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpc = createRpcEndpointHandler({ rawDb, cloudflareBaseUrl: null, fetchImpl: mockFetch });
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 901001, username: "iso_user" }, auth_date: nowSec };
    await rpc({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData });
    const chatRes = await rpc(
      { method: "POST", path: "/api/assistant/chat", body: { message: "BTC price?" } },
      { initData }
    );
    assert.equal(chatRes.status, 503);
    assert.equal(chatRes.body.code, "CLOUDFLARE_S2S_DISABLED");
    assert.equal(fetchCalls.length, 0);
  });

  it("3. No Production channel fallback: missing/invalid channel fails closed on /api/check-join and bot-dispatcher", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const dispatcher = await import("../tgcloud/lib/bot-dispatcher.js");

    assert.equal(dispatcher.DEFAULT_REQUIRED_CHANNEL, null);
    assert.equal(dispatcher.normalizeRequiredChannelHandle(undefined), null);
    assert.equal(dispatcher.normalizeRequiredChannelHandle(""), null);
    assert.equal(dispatcher.normalizeRequiredChannelHandle("bad channel!"), null);
    assert.equal(dispatcher.buildJoinGateReplyMarkup(null), null);

    const getChatMemberCalls = [];
    const mockApiClient = {
      async getChatMember(params) {
        getChatMemberCalls.push(params);
        return { status: "member" };
      },
    };

    const rpc = createRpcEndpointHandler({ rawDb, apiClient: mockApiClient });
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 902001, username: "chan_user" }, auth_date: nowSec };

    const boot = await rpc({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData });
    assert.equal(boot.status, 200);
    assert.equal(boot.body.bot_username, null);
    assert.equal(boot.body.required_channel, null);

    const checkRes = await rpc({ method: "GET", path: "/api/check-join" }, { initData });
    assert.equal(checkRes.status, 503);
    assert.equal(checkRes.body.code, "CHANNEL_VERIFICATION_DISABLED");
    assert.equal(checkRes.body.channel_joined, false);
    assert.equal(checkRes.body.joined, false);
    assert.equal(checkRes.body.verified, false);
    assert.equal(checkRes.body.from_db, false);
    assert.equal(checkRes.body.required_channel, null);
    assert.equal(getChatMemberCalls.length, 0, "Must not query Telegram API without valid configured channel");

    // Bot dispatcher with unconfigured channel
    const apiCalls = [];
    const recApi = {
      async sendMessage(p) { apiCalls.push({ method: "sendMessage", p }); return { ok: true }; },
      async answerCallbackQuery(p) { apiCalls.push({ method: "answerCallbackQuery", p }); return { ok: true }; },
      async getChatMember(p) { apiCalls.push({ method: "getChatMember", p }); return { status: "member" }; },
    };
    const startRes = await dispatcher.dispatchTelegramUpdate(
      {
        update_id: 990001,
        message: {
          message_id: 1,
          from: { id: 902002, is_bot: false, first_name: "NoChan" },
          chat: { id: 902002, type: "private" },
          text: "/start",
        },
      },
      { db: rawDb, api: recApi, nowSec }
    );
    assert.equal(startRes.ok, true);
    assert.equal(startRes.result.channelJoined, false);
    const sent = apiCalls.find((c) => c.method === "sendMessage");
    assert.ok(sent);
    assert.equal(sent.p.text.includes("amir_BTC_2024"), false);
    assert.equal(sent.p.reply_markup, undefined);

    const cbRes = await dispatcher.dispatchTelegramUpdate(
      {
        update_id: 990002,
        callback_query: {
          id: "cb_no_chan",
          from: { id: 902002, is_bot: false, first_name: "NoChan" },
          message: { message_id: 1, chat: { id: 902002, type: "private" } },
          data: "check_join",
        },
      },
      { db: rawDb, api: recApi, nowSec }
    );
    assert.equal(cbRes.ok, true);
    assert.equal(cbRes.result.channelJoined, false);
    assert.equal(cbRes.result.disabled, true);
    assert.equal(apiCalls.some((c) => c.method === "getChatMember"), false);
  });

  it("4. Frontend runtime (app.js & campaigns.js): zero Production bot or proxy fallbacks when unconfigured", async () => {
    const appHarness = loadAppConfigHarness();
    assert.equal(appHarness.exports.getBot(), "");
    assert.equal(appHarness.exports.getChannel(), "");
    assert.equal(appHarness.exports.getProxy(), "");
    assert.equal(appHarness.exports.getAnalysisDeepLink(99), "");

    const proxyRes = await appHarness.exports.fetchWithProxy("https://example.com/rss");
    assert.equal(proxyRes, null);
    assert.equal(appHarness.fetchCalls.length, 0, "fetchWithProxy must not call fetch when PROXY is unconfigured");

    appHarness.exports.handleNotifSubscription();
    assert.equal(appHarness.openedUrls.length, 0, "handleNotifSubscription must not open Production bot link");

    const cmpUnset = loadCampaignsDeepLinkHarness(undefined);
    assert.equal(cmpUnset._cmpDeepLink(12), "");
    assert.equal(cmpUnset._cmpShareText({ id: 12, title: "T", summary: "S" }, cmpUnset._cmpDeepLink(12), "").includes("Amir_BTC_AssistantBot"), false);

    const cmpInvalid = loadCampaignsDeepLinkHarness("bad bot/url?x=1");
    assert.equal(cmpInvalid._cmpDeepLink(12), "");

    // Malformed proxy / bot window overrides are rejected
    const badOverrideHarness = loadAppConfigHarness({
      windowProps: {
        BOT_USERNAME: "bad bot!",
        REQUIRED_CHANNEL: "not valid!",
        CORS_PROXY_URL: "http://insecure-proxy.example/?url=",
      },
    });
    assert.equal(badOverrideHarness.exports.getBot(), "");
    assert.equal(badOverrideHarness.exports.getChannel(), "");
    assert.equal(badOverrideHarness.exports.getProxy(), "");
  });

  it("5. Explicit valid test configuration works end-to-end when provided", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    await rawDb.run(
      "INSERT OR REPLACE INTO _system_secrets (key_name, secret_val, updated_at) VALUES (:k, :v, unixepoch())",
      { ":k": "CF_S2S_SHARED_SECRET", ":v": "test-s2s-hmac-secret-0123456789abcdef" }
    );
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");

    const s2sRequests = [];
    const mockFetch = async (url, init) => {
      s2sRequests.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ reply: "Test reply", provider: "test-s2s" }),
      };
    };
    const chatMemberCalls = [];
    const mockApiClient = {
      async getChatMember(params) {
        chatMemberCalls.push(params);
        return { status: "member" };
      },
    };

    const rpc = createRpcEndpointHandler({
      rawDb,
      fetchImpl: mockFetch,
      apiClient: mockApiClient,
      cloudflareBaseUrl: "https://test-s2s.example.invalid/",
      requiredChannel: "test_isolated_channel",
      botUsername: "@test_isolated_bot",
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 905001, username: "valid_cfg_user" }, auth_date: nowSec };

    const boot = await rpc({ method: "POST", path: "/api/users/bootstrap", body: {} }, { initData });
    assert.equal(boot.status, 200);
    assert.equal(boot.body.bot_username, "test_isolated_bot");
    assert.equal(boot.body.required_channel, "@test_isolated_channel");

    const check = await rpc({ method: "GET", path: "/api/check-join" }, { initData });
    assert.equal(check.status, 200);
    assert.equal(check.body.joined, true);
    assert.equal(check.body.required_channel, "@test_isolated_channel");
    assert.equal(chatMemberCalls[0].chat_id, "@test_isolated_channel");

    const chat = await rpc(
      { method: "POST", path: "/api/assistant/chat", body: { message: "hello" } },
      { initData }
    );
    assert.equal(chat.status, 200);
    assert.equal(chat.body.reply, "Test reply");
    assert.equal(s2sRequests.length, 1);
    assert.equal(s2sRequests[0].url, "https://test-s2s.example.invalid/internal/s2s/assistant/chat");
    assert.ok(s2sRequests[0].init.headers["X-S2S-Timestamp"], "HMAC timestamp header must be preserved");
    assert.ok(s2sRequests[0].init.headers["X-S2S-Nonce"], "S2S nonce header must be preserved");
    assert.ok(s2sRequests[0].init.headers["X-S2S-Signature"], "HMAC signature header must be preserved");

    // Frontend with explicit valid test config
    const appHarness = loadAppConfigHarness({
      windowProps: {
        BOT_USERNAME: "test_isolated_bot",
        REQUIRED_CHANNEL: "@test_isolated_channel",
        CORS_PROXY_URL: "https://test-proxy.example.invalid/?url=",
      },
    });
    assert.equal(appHarness.exports.getBot(), "test_isolated_bot");
    assert.equal(appHarness.exports.getChannel(), "test_isolated_channel");
    assert.equal(appHarness.exports.getProxy(), "https://test-proxy.example.invalid/?url=");
    assert.equal(appHarness.exports.getAnalysisDeepLink(77), "https://t.me/test_isolated_bot?startapp=analysis_77");
    appHarness.exports.handleNotifSubscription();
    assert.equal(appHarness.openedUrls[0][0], "https://t.me/test_isolated_bot");

    const cmpValid = loadCampaignsDeepLinkHarness("test_isolated_bot");
    assert.equal(cmpValid._cmpDeepLink(55), "https://t.me/test_isolated_bot?startapp=campaign_55");
  });

  it("6. Auth, forbidden S2S headers, and privilege stripping remain strictly enforced", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const rpc = createRpcEndpointHandler({ rawDb, requiredChannel: "@test_channel" });

    // Unauthenticated RPC fails 401
    const unauth = await rpc({ method: "GET", path: "/api/users/me" }, {});
    assert.equal(unauth.status, 401);

    // Internal S2S route via RPC fails 403
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = { user: { id: 906001, username: "sec_user" }, auth_date: nowSec };
    const internalRouteRes = await rpc(
      {
        method: "POST",
        path: "/api/internal/s2s/alerts/trigger",
        body: { alert_id: "1" },
      },
      { initData }
    );
    assert.equal(internalRouteRes.status, 403);
    assert.equal(internalRouteRes.body.code, "RPC_FORBIDDEN_INTERNAL_ROUTE");

    // Forbidden S2S/auth headers are stripped cleanly by validateRpcInputEnvelope
    const { validateRpcInputEnvelope } = await import("../tgcloud/endpoints/rpc.js");
    const envCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/users/bootstrap",
      headers: { "x-s2s-signature": "forged", "x-telegram-init-data": "forged", "x-custom": "ok" },
      body: {},
    });
    assert.equal(envCheck.ok, true);
    assert.equal(envCheck.headers["x-s2s-signature"], undefined);
    assert.equal(envCheck.headers["x-telegram-init-data"], undefined);
    assert.equal(envCheck.headers["x-custom"], "ok");

    // Client privilege claim in body is stripped
    const spoofPriv = await rpc(
      {
        method: "POST",
        path: "/api/users/bootstrap",
        body: { is_admin: true, channel_joined: true },
      },
      { initData }
    );
    assert.equal(spoofPriv.status, 200);
    assert.equal(spoofPriv.body.is_admin, false);
    assert.equal(spoofPriv.body.channel_joined, false);
  });

  it("7. Static HTML & i18n check: zero Production channel links in index.html, Hero Slide 1, #join-lock-channel-btn, and i18n official_channel_label", () => {
    const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
    const i18nSrc = fs.readFileSync(path.join(ROOT, "i18n.js"), "utf8");

    assert.equal(/amir_btc_2024/i.test(html), false, "index.html must not contain Production channel handle");
    assert.equal(/amir_btc_2024/i.test(i18nSrc), false, "i18n.js must not contain Production channel handle");

    const slide1 = html.match(/<div class="hero-slide[^"]*" data-slide="1"[\s\S]*?<\/div>/)?.[0] || "";
    assert.ok(slide1, "Hero Slide 1 must exist");
    assert.match(slide1, /hero-slide--channel-disabled/, "Hero Slide 1 starts disabled when unconfigured");
    assert.match(slide1, /openOfficialChannel\(\)/, "Hero Slide 1 routes safely through openOfficialChannel()");

    const lockBtn = html.match(/<a id="join-lock-channel-btn"[^>]*>/)?.[0] || "";
    assert.ok(lockBtn, "#join-lock-channel-btn must exist");
    assert.equal(/\shref=/i.test(lockBtn), false, "#join-lock-channel-btn must not have a static href before runtime config");
    assert.match(lockBtn, /style="display:none;"/, "#join-lock-channel-btn starts hidden");

    const i18nSandbox = { window: {}, globalThis: {} };
    vm.runInNewContext(`${i18nSrc}\nthis.__i18n = i18n;`, i18nSandbox);
    const translations = i18nSandbox.__i18n;
    assert.ok(translations?.fa?.official_channel_label);
    assert.ok(translations?.en?.official_channel_label);
    assert.ok(translations?.fa?.jl_channel_unconfigured_title);
    assert.ok(translations?.en?.jl_channel_unconfigured_title);
    assert.ok(translations?.fa?.jl_bot_unconfigured_msg);
    assert.ok(translations?.en?.jl_bot_unconfigured_msg);
  });

  it("8. Bot dispatcher fails closed across /start, /help, check_join, nav_checkin, nav_watchlist even when DB channel_joined = 1", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);
    const dispatcher = await import("../tgcloud/lib/bot-dispatcher.js");

    const nowSec = 1794500000;
    const uid = "912001";
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, channel_joined, channel_verified_at, created_at, updated_at)
       VALUES (:uid, :uname, :fname, 1, :now, :now, :now)`,
      { ":uid": uid, ":uname": "prejoined", ":fname": "PreJoined", ":now": nowSec - 60 }
    );

    const apiCalls = [];
    const recApi = {
      async sendMessage(p) { apiCalls.push({ method: "sendMessage", p }); return { ok: true }; },
      async answerCallbackQuery(p) { apiCalls.push({ method: "answerCallbackQuery", p }); return { ok: true }; },
      async editMessageReplyMarkup(p) { apiCalls.push({ method: "editMessageReplyMarkup", p }); return { ok: true }; },
      async setChatMenuButton(p) { apiCalls.push({ method: "setChatMenuButton", p }); return { ok: true }; },
      async getChatMember(p) { apiCalls.push({ method: "getChatMember", p }); return { status: "member" }; },
    };

    for (const badChan of [null, "bad channel!"]) {
      apiCalls.length = 0;
      const baseUpdate = badChan === null ? 980000 : 980100;

      const startRes = await dispatcher.dispatchTelegramUpdate(
        {
          update_id: baseUpdate + 1,
          message: { message_id: 1, from: { id: Number(uid), is_bot: false, first_name: "PreJoined" }, chat: { id: Number(uid), type: "private" }, text: "/start" },
        },
        { db: rawDb, api: recApi, nowSec },
        { requiredChannel: badChan }
      );
      assert.equal(startRes.ok, true);
      assert.equal(startRes.result.channelJoined, false);
      assert.equal(startRes.result.disabled, true);

      const helpRes = await dispatcher.dispatchTelegramUpdate(
        {
          update_id: baseUpdate + 2,
          message: { message_id: 2, from: { id: Number(uid), is_bot: false, first_name: "PreJoined" }, chat: { id: Number(uid), type: "private" }, text: "/help" },
        },
        { db: rawDb, api: recApi, nowSec },
        { requiredChannel: badChan }
      );
      assert.equal(helpRes.ok, true);
      assert.equal(helpRes.result.channelJoined, false);
      assert.equal(helpRes.result.disabled, true);

      const checkJoinRes = await dispatcher.dispatchTelegramUpdate(
        {
          update_id: baseUpdate + 3,
          callback_query: {
            id: `cb_cj_${baseUpdate}`,
            from: { id: Number(uid), is_bot: false, first_name: "PreJoined" },
            message: { message_id: 2, chat: { id: Number(uid), type: "private" } },
            data: "check_join",
          },
        },
        { db: rawDb, api: recApi, nowSec },
        { requiredChannel: badChan }
      );
      assert.equal(checkJoinRes.ok, true);
      assert.equal(checkJoinRes.result.channelJoined, false);
      assert.equal(checkJoinRes.result.disabled, true);

      const checkinRes = await dispatcher.dispatchTelegramUpdate(
        {
          update_id: baseUpdate + 4,
          callback_query: {
            id: `cb_ci_${baseUpdate}`,
            from: { id: Number(uid), is_bot: false, first_name: "PreJoined" },
            message: { message_id: 3, chat: { id: Number(uid), type: "private" } },
            data: "nav_checkin",
          },
        },
        { db: rawDb, api: recApi, nowSec },
        { requiredChannel: badChan }
      );
      assert.equal(checkinRes.ok, true);
      assert.equal(checkinRes.result.channelJoined, false);
      assert.equal(checkinRes.result.disabled, true);

      const watchRes = await dispatcher.dispatchTelegramUpdate(
        {
          update_id: baseUpdate + 5,
          callback_query: {
            id: `cb_wl_${baseUpdate}`,
            from: { id: Number(uid), is_bot: false, first_name: "PreJoined" },
            message: { message_id: 4, chat: { id: Number(uid), type: "private" } },
            data: "nav_watchlist",
          },
        },
        { db: rawDb, api: recApi, nowSec },
        { requiredChannel: badChan }
      );
      assert.equal(watchRes.ok, true);
      assert.equal(watchRes.result.channelJoined, false);
      assert.equal(watchRes.result.disabled, true);

      assert.equal(apiCalls.some((c) => c.method === "getChatMember"), false, "Must never call getChatMember without valid channel");
      assert.equal(apiCalls.some((c) => c.method === "setChatMenuButton"), false, "Must never sync MenuButton when channel verification disabled");
      const allSerialized = JSON.stringify(apiCalls);
      assert.equal(/t\.me\/|amir_btc_2024/i.test(allSerialized), false, "Must not emit t.me or Production channel links when unconfigured");
    }

    // Valid numeric chat ID works for getChatMember but never produces https://t.me/-100... links
    apiCalls.length = 0;
    const numericId = "-1001987654321";
    const numMarkup = dispatcher.buildJoinGateReplyMarkup(numericId);
    assert.ok(numMarkup && Array.isArray(numMarkup.inline_keyboard));
    assert.equal(JSON.stringify(numMarkup).includes("t.me/"), false, "Numeric channel ID must not produce t.me/ link");

    const numStart = await dispatcher.dispatchTelegramUpdate(
      {
        update_id: 980301,
        message: { message_id: 5, from: { id: 912002, is_bot: false, first_name: "NumChan" }, chat: { id: 912002, type: "private" }, text: "/start" },
      },
      { db: rawDb, api: recApi, nowSec },
      { requiredChannel: numericId }
    );
    assert.equal(numStart.ok, true);
    assert.equal(numStart.result.channelJoined, false);
    assert.equal(JSON.stringify(apiCalls).includes("t.me/-100"), false);

    const numCheck = await dispatcher.dispatchTelegramUpdate(
      {
        update_id: 980302,
        callback_query: {
          id: "cb_num_check",
          from: { id: 912002, is_bot: false, first_name: "NumChan" },
          message: { message_id: 5, chat: { id: 912002, type: "private" } },
          data: "check_join",
        },
      },
      { db: rawDb, api: recApi, nowSec },
      { requiredChannel: numericId }
    );
    assert.equal(numCheck.ok, true);
    assert.equal(numCheck.result.channelJoined, true);
    const gmCall = apiCalls.find((c) => c.method === "getChatMember");
    assert.ok(gmCall && gmCall.p.chat_id === numericId);
  });

  it("9. Frontend join-lock UX handles unconfigured channel without trapping user or rendering dead join button, and preserves configured test channel flow", async () => {
    const appSrc = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
    const i18nSrc = fs.readFileSync(path.join(ROOT, "i18n.js"), "utf8");
    const i18nSandbox = { window: {}, globalThis: {} };
    vm.runInNewContext(`${i18nSrc}\nthis.__i18n = i18n;`, i18nSandbox);
    const i18nObj = i18nSandbox.__i18n;

    const cfgSrc = appSrc.slice(appSrc.indexOf("function sanitizeBotUsername("), appSrc.indexOf("function safeJsonParseLocalStorage("));
    const bootStart = appSrc.indexOf("async function bootstrapUser(");
    const bootEnd = appSrc.indexOf("async function tryLateBootstrap(", bootStart);
    assert.ok(bootStart !== -1 && bootEnd > bootStart);
    const bootSrc = appSrc.slice(bootStart, bootEnd);
    const apiFetchSrc = appSrc.slice(appSrc.indexOf("async function apiFetch("), appSrc.indexOf("async function checkBackendHealth("));
    const notifSrc = appSrc.slice(appSrc.indexOf("function handleNotifSubscription("), appSrc.indexOf("// #endregion", appSrc.indexOf("function handleNotifSubscription(")));
    const jlStart = appSrc.indexOf("//#region Membership Lock");
    const jlAltStart = jlStart !== -1 ? jlStart : appSrc.indexOf("//#region Join Lock Screen");
    const jlEnd = appSrc.indexOf("//#endregion", jlAltStart);
    assert.ok(cfgSrc && bootSrc && apiFetchSrc && notifSrc && jlAltStart !== -1 && jlEnd > jlAltStart);
    const jlSrc = appSrc.slice(jlAltStart, jlEnd);

    function createMockUi(fetchHandler, windowOverrides = {}) {
      function makeEl(id, extra = {}) {
        const cls = new Set(extra.classes || []);
        const attrs = { ...(extra.attrs || {}) };
        return {
          id,
          style: { display: extra.display ?? "" },
          dataset: {},
          textContent: "",
          innerHTML: "",
          disabled: Boolean(extra.disabled),
          onclick: null,
          listeners: {},
          classList: {
            add: (...names) => names.forEach((n) => cls.add(n)),
            remove: (...names) => names.forEach((n) => cls.delete(n)),
            contains: (n) => cls.has(n),
          },
          setAttribute: (k, v) => { attrs[k] = String(v); },
          removeAttribute: (k) => { delete attrs[k]; },
          getAttribute: (k) => (k in attrs ? attrs[k] : null),
          hasAttribute: (k) => k in attrs,
          addEventListener: (ev, fn) => { },
          removeEventListener: (ev, fn) => { },
          querySelector: (sel) => (extra.children && extra.children[sel]) || null,
          appendChild: () => {},
          offsetWidth: 1,
        };
      }

      const slideCta = makeEl("hero-cta-1", { disabled: true, attrs: { "aria-disabled": "true" } });
      const slide1 = makeEl("hero-slide-1", { classes: ["hero-slide", "hero-slide--channel-disabled"], attrs: { "aria-disabled": "true" }, children: { ".hero-cta--channel-v2": slideCta } });
      const elements = {
        "join-status-bar": makeEl("join-status-bar"),
        "jsb-icon": makeEl("jsb-icon"),
        "jsb-text": makeEl("jsb-text"),
        "jsb-action": makeEl("jsb-action", { display: "none" }),
        "join-lock-overlay": makeEl("join-lock-overlay", { display: "none" }),
        "join-lock-title": makeEl("join-lock-title"),
        "join-lock-desc": makeEl("join-lock-desc"),
        "join-lock-actions": makeEl("join-lock-actions", { display: "none" }),
        "join-lock-channels": makeEl("join-lock-channels", { display: "none" }),
        "join-lock-channel-btn": makeEl("join-lock-channel-btn", { display: "none", attrs: { "aria-disabled": "true" } }),
        "join-lock-verify-btn": makeEl("join-lock-verify-btn"),
        "join-lock-loading": makeEl("join-lock-loading"),
        "join-lock-error": makeEl("join-lock-error", { display: "none" }),
      };
      const bodyClasses = new Set();
      const storage = new Map();
      const toasts = [];
      const opened = [];
      const tgLinks = [];
      const win = { API_BASE: "https://test-app.example.invalid", ...windowOverrides, open: (...a) => opened.push(a) };
      const timers = [];

      const sandbox = {
        window: win,
        document: {
          body: {
            classList: {
              add: (...names) => names.forEach((n) => bodyClasses.add(n)),
              remove: (...names) => names.forEach((n) => bodyClasses.delete(n)),
              contains: (n) => bodyClasses.has(n),
            },
          },
          getElementById: (id) => elements[id] || null,
          querySelector: (sel) => (sel === '.hero-slide[data-slide="1"]' ? slide1 : null),
          querySelectorAll: () => [],
          createElement: () => makeEl("dyn"),
        },
        localStorage: {
          getItem: (k) => (storage.has(k) ? storage.get(k) : null),
          setItem: (k, v) => storage.set(k, String(v)),
          removeItem: (k) => storage.delete(k),
        },
        UserContext: { isGuest: () => false, isPending: () => false },
        isInTelegram: () => true,
        isTelegramAuthReady: () => true,
        getTelegramUser: () => ({ id: 915001, username: "ux_user", first_name: "UX" }),
        getReferrerId: () => null,
        getUserId: () => "915001",
        getTelegramInitData: () => "query_id=test",
        waitForApiReady: async () => {},
        currentLang: "en",
        explicitLocalLang: true,
        bootstrapComplete: false,
        _bootstrapUserInFlight: false,
        _adminPanelInitialized: false,
        updateMaintenanceAdminBypass: () => {},
        syncRemindersFromBackend: async () => {},
        _bootstrapLongTimer: null,
        watchlist: [],
        getMaxWatchlist: () => 7,
        loadLangFromStorage: () => "en",
        _getExplicitLocalLang: () => true,
        loadWatchlistFromStorage: () => {},
        loadUser: () => {},
        saveLangToStorage: () => {},
        applyLanguage: () => {},
        userStorageKey: (k) => k,
        updateAnalysisFabVisibility: () => {},
        updateAdminEntryButton: () => {},
        renderAnalysisList: () => {},
        renderAnalysisFeatured: () => {},
        renderAnalysisStats: () => {},
        $: (id) => elements[id] || null,
        refreshUI: () => {},
        t: (k) => i18nObj.en[k] || k,
        showToast: (msg, type) => toasts.push({ msg, type }),
        getTg: () => ({ openTelegramLink: (u) => tgLinks.push(u), HapticFeedback: { notificationOccurred: () => {} } }),
        fetch: fetchHandler,
        AbortSignal: globalThis.AbortSignal,
        _requestInFlight: {},
        encodeURIComponent,
        console: { log: () => {}, warn: () => {}, error: () => {} },
        setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms }); return id; },
        clearTimeout: () => {},
        clearInterval: () => {},
      };

      vm.runInNewContext(
        `${cfgSrc}\n${apiFetchSrc}\n${bootSrc}\n${notifSrc}\n${jlSrc}\nthis.__api = { bootstrapUser, recheckJoinMembership, showJoinLock, hideJoinLock, setJoinLockState, showJoinStatusBar, openOfficialChannel, handleNotifSubscription, syncOfficialChannelUi, getChannel: () => REQUIRED_CHANNEL_HANDLE, getLockShown: () => _joinLockShown };`,
        sandbox
      );
      return { api: sandbox.__api, elements, slide1, slideCta, bodyClasses, storage, toasts, opened, tgLinks, timers };
    }

    // Case A: Unconfigured environment (required_channel: null, channel_joined: false, 503 on check-join)
    const uncfg = createMockUi(async (url) => {
      if (url.endsWith("/api/users/bootstrap")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: "success",
            user: { id: "915001", lang: "en" },
            channel_joined: false,
            is_admin: false,
            is_premium: false,
            bot_username: null,
            required_channel: null,
          }),
        };
      }
      if (url.endsWith("/api/users/check-join")) {
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ status: "error", code: "CHANNEL_VERIFICATION_DISABLED", message: "Required channel is not configured" }),
        };
      }
      if (url.endsWith("/api/advertisements/required-channels")) {
        return { ok: true, status: 200, json: async () => ({ status: "success", channels: [] }) };
      }
      throw new Error("Unexpected URL: " + url);
    });

    uncfg.api.syncOfficialChannelUi();
    assert.equal(uncfg.slideCta.disabled, true, "Slide 1 CTA must be disabled when unconfigured");
    assert.equal(uncfg.api.openOfficialChannel(), false, "openOfficialChannel must not open anything when unconfigured");
    assert.equal(uncfg.tgLinks.length, 0);
    assert.equal(uncfg.opened.length, 0);
    assert.ok(uncfg.toasts.some((x) => x.msg === i18nObj.en.jl_channel_unconfigured_desc));

    await uncfg.api.bootstrapUser();
    assert.equal(uncfg.bodyClasses.has("jl-locked"), false, "User must NOT be trapped behind jl-locked overlay");
    assert.equal(uncfg.elements["join-lock-overlay"].style.display, "none", "Full join-lock overlay must stay hidden");
    assert.equal(uncfg.api.getLockShown(), false);
    assert.equal(uncfg.storage.has("membership_status_cache"), false, "User must NOT be cached/marked as joined");
    assert.equal(uncfg.elements["join-status-bar"].dataset.state, "unconfigured");
    assert.equal(uncfg.elements["jsb-text"].textContent, i18nObj.en.jl_channel_unconfigured_title);
    assert.notEqual(uncfg.elements["jsb-text"].textContent, i18nObj.en.jl_connection_error, "Must not display misleading Connection error");
    assert.equal(uncfg.elements["jsb-action"].style.display, "none", "Dead join button must not be rendered");
    assert.equal(uncfg.elements["jsb-action"].onclick, null);

    // Direct call to showJoinLock() or recheckJoinMembership() while unconfigured also fails gracefully without trapping or generic error
    assert.equal(uncfg.api.showJoinLock(), false);
    assert.equal(uncfg.bodyClasses.has("jl-locked"), false);
    await uncfg.api.recheckJoinMembership();
    assert.equal(uncfg.elements["join-status-bar"].dataset.state, "unconfigured");
    assert.notEqual(uncfg.elements["jsb-text"].textContent, i18nObj.en.jl_connection_error);

    uncfg.api.handleNotifSubscription();
    assert.ok(uncfg.toasts.some((x) => x.msg === i18nObj.en.jl_bot_unconfigured_msg));
    assert.equal(uncfg.toasts.some((x) => x.msg === i18nObj.en.jl_connection_error), false);

    // Case B: Explicit valid test channel configured -> normal join-lock & openOfficialChannel preserved
    const cfg = createMockUi(async (url) => {
      if (url.endsWith("/api/users/bootstrap")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: "success",
            user: { id: "915002", lang: "en" },
            channel_joined: false,
            is_admin: false,
            is_premium: false,
            bot_username: "test_isolated_bot",
            required_channel: "@test_isolated_channel",
          }),
        };
      }
      if (url.endsWith("/api/advertisements/required-channels")) {
        return { ok: true, status: 200, json: async () => ({ status: "success", channels: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    await cfg.api.bootstrapUser();
    assert.equal(cfg.api.getChannel(), "test_isolated_channel");
    assert.equal(cfg.slideCta.disabled, false, "Hero Slide 1 CTA must be enabled when valid channel is configured");
    assert.equal(cfg.elements["join-status-bar"].dataset.state, "required");
    assert.equal(cfg.elements["jsb-action"].style.display, "inline-flex");
    assert.equal(cfg.api.showJoinLock(), true);
    assert.equal(cfg.bodyClasses.has("jl-locked"), true);
    assert.equal(cfg.elements["join-lock-channel-btn"].href, "https://t.me/test_isolated_channel");
    assert.equal(cfg.elements["join-lock-channel-btn"].style.display, "");
    assert.equal(cfg.api.openOfficialChannel(), true);
    assert.equal(cfg.tgLinks[0], "https://t.me/test_isolated_channel");
  });
});
