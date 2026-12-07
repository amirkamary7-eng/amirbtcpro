"use strict";

/**
 * Batch 3B / Phase 2A — S2S v2 Cross-Platform Authentication Verification Suite
 *
 * Tests real end-to-end cross-signing from Telegram Serverless (`tgcloud`:
 * `secrets-vault.js`, `security-boundary.js`, `cloudflare-bridge.js`, `s2s-queue.js`)
 * to Cloudflare Worker (`worker-proxy.js`, `src/security/s2s-auth.js`,
 * `src/durable-objects/s2s-replay.js`, `src/controllers/assistant.js`).
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TEST_S2S_SECRET = "s2s-v2-cross-platform-secret-0123456789abcdef0123456789abcdef";
const TEST_S2S_SECRET_ROTATED = "s2s-v2-rotated-secret-fedcba9876543210fedcba9876543210";
const DEFAULT_NOW_SEC = 1765000000;

let _hooksRegistered = false;
function ensureSdkHooks() {
  if (_hooksRegistered) return;
  _hooksRegistered = true;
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
      if (url.startsWith("file://") && (url.includes("/tgcloud/") || url.includes("/src/")) && url.endsWith(".js")) {
        return { format: "module", shortCircuit: true, source: fs.readFileSync(new URL(url), "utf8") };
      }
      return nextLoad(url, context);
    },
  });
}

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

function loadWorker() {
  const WORKER_PATH = path.join(ROOT, "worker-proxy.js");
  const source = fs.readFileSync(WORKER_PATH, "utf8");
  const defaultMocks = {
    pg: {
      Pool: class {
        async query() {
          return { rows: [] };
        }
        async connect() {
          return { async query() { return { rows: [] }; }, release() {} };
        }
        end() {
          return Promise.resolve();
        }
      },
    },
    "@neondatabase/serverless": {
      Pool: class Pool {
        async query() {
          return { rows: [] };
        }
        async connect() {
          const self = this;
          return { async query(s, p) { return self.query(s, p); }, release() {} };
        }
        end() {
          return Promise.resolve();
        }
      },
      neon: function () {
        const fn = async () => [];
        fn.query = async () => ({ rows: [] });
        return fn;
      },
    },
  };

  const localModuleCache = {};
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(defaultMocks, id)) return defaultMocks[id];
    if (localModuleCache[id]) return localModuleCache[id];
    return require(id);
  };

  const localImportRe = /import\s+(?:\{([^}]*)\}|\*\s+as\s+(\w+)|(\w+))\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g;
  let localMatch;
  while ((localMatch = localImportRe.exec(source)) !== null) {
    const importPath = localMatch[4];
    if (localModuleCache[importPath]) continue;
    const resolvedPath = path.resolve(path.dirname(WORKER_PATH), importPath);
    let modSource = fs.readFileSync(resolvedPath, "utf8");
    modSource = modSource
      .replace(/import\s+\{([^}]*)\}\s+from\s+['"]node:([^'"]+)['"];?/g, (_, named, m) => `const { ${named} } = require('node:${m}');`)
      .replace(/export\s+(?:async\s+)?function\s+(\w+)/g, "module.exports.$1 = function $1")
      .replace(/export\s+default\s+/g, "module.exports.default = ")
      .replace(/export\s+const\s+(\w+)\s*=/g, "module.exports.$1 =")
      .replace(/export\s+let\s+(\w+)\s*=/g, "module.exports.$1 =")
      .replace(/export\s+var\s+(\w+)\s*=/g, "module.exports.$1 =")
      .replace(/export\s+\{\s*(\w+)\s*\};?/g, "module.exports.$1 = $1;");
    const m = { exports: {} };
    new Function("require", "module", "exports", "console.log = () => {}; console.warn = () => {}; console.error = () => {};\n" + modSource)(
      localRequire,
      m,
      m.exports
    );
    localModuleCache[importPath] = m.exports;
  }

  const transformed = source
    .replace("import { createHmac, timingSafeEqual } from 'node:crypto';", "const { createHmac, timingSafeEqual } = require('node:crypto');")
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"]node:([^'"]+)['"];?/g, (_, named, m) => `const { ${named} } = require('node:${m}');`)
    .replace("import { Pool as NeonPool, neon } from '@neondatabase/serverless';", "const { Pool: NeonPool, neon } = require('@neondatabase/serverless');")
    .replace("import { Pool as PgPool } from 'pg';", "const { Pool: PgPool } = require('pg');")
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, named, p) => `const { ${named} } = require('${p}');`)
    .replace(/import\s+\*\s+as\s+(\w+)\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, name, p) => `const ${name} = require('${p}');`)
    .replace(/import\s+(\w+)\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, name, p) => `const ${name} = require('${p}');`)
    .replace("export default {", "module.exports = {")
    .replace(/export\s+\{\s*(\w+)\s*\};?/g, "module.exports.$1 = $1;");

  const suppressed = "console.log = () => {}; console.warn = () => {}; console.error = () => {};\n" + transformed;
  const m = { exports: {} };
  new Function("require", "module", "exports", suppressed)(localRequire, m, m.exports);
  return m.exports;
}

function createDoNamespaceBinding(DOClass, { failStorageOn = null } = {}) {
  const instances = new Map();
  function createMockState(name) {
    const map = new Map();
    let alarmAt = null;
    const storage = {
      async get(key) {
        await Promise.resolve();
        if (failStorageOn === "get") throw new Error("SENSITIVE_DO_STORAGE_GET_ERROR: disk fault");
        return map.has(key) ? structuredClone(map.get(key)) : undefined;
      },
      async put(key, value) {
        await Promise.resolve();
        if (failStorageOn === "put") throw new Error("SENSITIVE_DO_STORAGE_PUT_ERROR: write locked");
        map.set(key, structuredClone(value));
      },
      async delete(keyOrKeys) {
        if (Array.isArray(keyOrKeys)) {
          for (const k of keyOrKeys) map.delete(k);
          return keyOrKeys.length;
        }
        return map.delete(keyOrKeys);
      },
      async list({ prefix = "" } = {}) {
        const out = new Map();
        for (const [k, v] of map.entries()) {
          if (k.startsWith(prefix)) out.set(k, structuredClone(v));
        }
        return out;
      },
      async getAlarm() {
        return alarmAt;
      },
      async setAlarm(ms) {
        alarmAt = ms;
      },
    };
    return { id: name, storage, _rawMap: map, getAlarmAt: () => alarmAt };
  }

  return {
    _instances: instances,
    idFromName(name) {
      return String(name);
    },
    get(id) {
      const key = String(id);
      if (!instances.has(key)) {
        const state = createMockState(key);
        const instance = new DOClass(state, {});
        instances.set(key, { instance, state });
      }
      const entry = instances.get(key);
      return {
        fetch(url, init) {
          const req = url instanceof Request ? url : new Request(url, init);
          return entry.instance.fetch(req);
        },
      };
    },
  };
}

function createMemoryKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
    async delete(key) {
      store.delete(key);
    },
    _store: store,
  };
}

async function setupCrossHarness({
  secret = TEST_S2S_SECRET,
  cfSecret = TEST_S2S_SECRET,
  omitCfSecret = false,
  omitReplayDo = false,
  failStorageOn = null,
} = {}) {
  ensureSdkHooks();
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const securityMod = await import("../tgcloud/lib/security-boundary.js");
  const s2sQueueMod = await import("../tgcloud/lib/s2s-queue.js");
  const bridgeMod = await import("../tgcloud/lib/cloudflare-bridge.js");
  const s2sAuthMod = await import("../src/security/s2s-auth.js");
  const { S2sReplayDO } = await import("../src/durable-objects/s2s-replay.js");

  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, lang, created_at, updated_at)
     VALUES ('770011', 'cross_user', 'CrossUser', 'fa', unixepoch(), unixepoch())`
  );

  if (secret) {
    await vaultMod.setSecret(
      rawDb,
      { keyName: "CF_S2S_SHARED_SECRET", secretVal: secret, description: "Unified S2S secret" },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
    );
  }

  const privilegedGateway = securityMod.createPrivilegedGateway(rawDb);
  const publicDb = privilegedGateway.getPublicDb();
  const worker = loadWorker();
  const replayDoBinding = omitReplayDo ? undefined : createDoNamespaceBinding(worker.S2sReplayDO || S2sReplayDO, { failStorageOn });

  const sampleNews = [
    {
      title: "تحلیل بیت‌کوین در بازار امروز",
      title_en: "Bitcoin analysis today",
      description: "Bitcoin holds steady.",
      category: "crypto",
      source: "CoinDesk",
      url: "https://example.com/btc-1",
      sentiment: "bullish",
      ai_summary: "خلاصه خبری تست",
      ai_status: "ready",
    },
  ];
  const sampleCalendar = {
    fetchedAt: Date.now(),
    events: [
      { id: "cal_1", title: "US CPI", country: "USD", impact: "high", date: "2026-12-07" },
    ],
  };

  const cfEnv = {
    APP_ENV: "staging",
    WEBAPP_URL: "https://app.example.com",
    BOT_USERNAME: "Amir_BTC_AssistantBot",
    ...(omitCfSecret ? {} : { CF_S2S_SHARED_SECRET: cfSecret }),
    ...(replayDoBinding ? { S2S_REPLAY_DO: replayDoBinding } : {}),
    APP_CACHE: createMemoryKv({
      "news:farsi": JSON.stringify(sampleNews),
      "calendar:events": JSON.stringify(sampleCalendar),
    }),
    RATE_LIMITS: createMemoryKv(),
    SESSION_CACHE: createMemoryKv(),
    JOIN_CACHE: createMemoryKv(),
  };

  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const workerFetchImpl = async (url, init) => {
    const req = new Request(url, init);
    return await worker.fetch(req, cfEnv, ctx);
  };

  const bridge = bridgeMod.createCloudflareBridge({
    privilegedGateway,
    publicDb,
    cloudflareBaseUrl: "https://cf-worker.example.invalid",
    fetchImpl: workerFetchImpl,
  });

  return {
    sqlite,
    rawDb,
    vaultMod,
    securityMod,
    s2sQueueMod,
    bridgeMod,
    s2sAuthMod,
    S2sReplayDO,
    privilegedGateway,
    publicDb,
    bridge,
    worker,
    cfEnv,
    ctx,
    replayDoBinding,
  };
}

describe("Batch 3B / Phase 2A — S2S v2 Cross-Platform Auth", () => {
  it("1. Accepts signed tgcloud outbound calls end-to-end on all Cloudflare S2S routes (200)", async () => {
    const { bridge, privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();

    // 1a. Outbound call via cloudflareBridge.forwardAssistantChat -> POST /internal/s2s/assistant/chat (greeting fast-path)
    const chatRes = await bridge.forwardAssistantChat({
      userId: "770011",
      message: "سلام",
      history: [],
    });
    assert.strictEqual(chatRes.status, "success");
    assert.ok(typeof chatRes.reply === "string" && chatRes.reply.length > 0);
    assert.strictEqual(chatRes.provider, "greeting_handler");

    // 1b. Outbound call via cloudflareBridge.getFarsiNews -> GET /internal/s2s/farsi-news
    const newsRes = await bridge.getFarsiNews({ limit: 10, refreshFromCloudflare: true });
    assert.strictEqual(newsRes.status, "success");
    assert.strictEqual(newsRes.data.length, 1);
    assert.strictEqual(newsRes.data[0].title, "تحلیل بیت‌کوین در بازار امروز");

    // 1c. Outbound call via cloudflareBridge.getCalendarEvents -> GET /internal/s2s/calendar/events
    const calRes = await bridge.getCalendarEvents();
    assert.strictEqual(calRes.status, "success");
    assert.strictEqual(calRes.events.length, 1);
    assert.strictEqual(calRes.events[0].title, "US CPI");

    // 1d. Also test with current wall clock directly against worker.fetch (fresh user_id avoids 4s AI cooldown from 1a)
    const bodyRaw = JSON.stringify({ user_id: "770012", message: "سلام" });
    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });
    assert.strictEqual(signed.pathBound, true);
    assert.strictEqual(signed.path, "/internal/s2s/assistant/chat");

    const httpRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers },
        body: bodyRaw,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(httpRes.status, 200);
    const json = await httpRes.json();
    assert.strictEqual(json.status, "success");
  });

  it("2. Rejects requests missing ANY S2S auth header with 401 without running handler", async () => {
    const { privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();
    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });
    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });

    const requiredHeaders = ["X-S2S-Timestamp", "X-S2S-Nonce", "X-S2S-Action", "X-S2S-Signature"];
    for (const h of requiredHeaders) {
      const incomplete = { ...signed.headers };
      delete incomplete[h];
      const res = await worker.fetch(
        new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...incomplete },
          body: bodyRaw,
        }),
        cfEnv,
        ctx
      );
      assert.strictEqual(res.status, 401, `Missing ${h} must return 401`);
      const json = await res.json();
      assert.strictEqual(json.status, "error");
      assert.notStrictEqual(json.provider, "greeting_handler");
    }
  });

  it("3. Rejects invalid or tampered signature with 401", async () => {
    const { privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();
    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });
    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });
    const flipped = (signed.headers["X-S2S-Signature"][0] === "a" ? "b" : "a") + signed.headers["X-S2S-Signature"].slice(1);

    const res = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers, "X-S2S-Signature": flipped },
        body: bodyRaw,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(res.status, 401);
    assert.strictEqual((await res.json()).code, "S2S_INVALID_SIGNATURE");
  });

  it("4. Blocks serial AND concurrent parallel nonce replays atomically (200 once, 409 for all replays)", async () => {
    const { privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();
    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });

    // 4a. Serial replay
    const signedSerial = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
      nonce: "nonce_serial_replay_v2_001",
    });

    const first = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedSerial.headers },
        body: bodyRaw,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(first.status, 200);

    const second = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedSerial.headers },
        body: bodyRaw,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(second.status, 409);
    assert.strictEqual((await second.json()).code, "S2S_NONCE_REPLAY_DETECTED");

    // 4b. Concurrent parallel replay (12 simultaneous requests with exact same nonce, fresh user_id to avoid 4s AI cooldown)
    const bodyRawParallel = JSON.stringify({ user_id: "770012", message: "سلام" });
    const signedParallel = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw: bodyRawParallel,
      nonce: "nonce_parallel_race_v2_002",
    });

    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        worker.fetch(
          new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...signedParallel.headers },
            body: bodyRawParallel,
          }),
          cfEnv,
          ctx
        )
      )
    );
    const statuses = responses.map((r) => r.status);
    assert.strictEqual(statuses.filter((s) => s === 200).length, 1, `Exactly 1 concurrent request must succeed, got ${statuses}`);
    assert.strictEqual(statuses.filter((s) => s === 409).length, 11, `All 11 concurrent replays must return 409, got ${statuses}`);
  });

  it("5 & 6. Enforces ±300s timestamp window (rejects -301s and +301s with 401, accepts ±300s boundary)", async () => {
    const { privilegedGateway, s2sAuthMod, cfEnv } = await setupCrossHarness();
    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });

    for (const [offset, expectedOk, expectedCode] of [
      [-301, false, "S2S_TIMESTAMP_OUT_OF_WINDOW"],
      [-300, true, null],
      [300, true, null],
      [301, false, "S2S_TIMESTAMP_OUT_OF_WINDOW"],
    ]) {
      const signed = await privilegedGateway.signS2sOutboundRequest({
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        bodyRaw,
        timestamp: DEFAULT_NOW_SEC + offset,
        nonce: `nonce_win_${offset >= 0 ? "p" : "m"}${Math.abs(offset)}`,
      });
      const req = new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers },
        body: bodyRaw,
      });
      const res = await s2sAuthMod.verifyCloudflareS2sRequest(req, cfEnv, {
        expectedMethod: "POST",
        expectedPath: "/internal/s2s/assistant/chat",
        expectedAction: "assistant_chat",
        nowSec: DEFAULT_NOW_SEC,
      });
      assert.strictEqual(res.ok, expectedOk, `offset=${offset} expected ok=${expectedOk}`);
      if (!expectedOk) {
        assert.strictEqual(res.status, 401);
        assert.strictEqual(res.code, expectedCode);
      }
    }
  });

  it("7. Rejects HTTP method tampering with 403", async () => {
    const { privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();
    const signedGetNews = await privilegedGateway.signS2sOutboundRequest({
      method: "GET",
      path: "/internal/s2s/farsi-news",
      action: "fetch_farsi_news",
      bodyRaw: "",
    });
    const resPost = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/farsi-news", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedGetNews.headers },
        body: "",
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(resPost.status, 403);
    assert.strictEqual((await resPost.json()).code, "S2S_METHOD_NOT_ALLOWED");

    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });
    const signedPostChat = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });
    const resGet = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "GET",
        headers: signedPostChat.headers,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(resGet.status, 403);
    assert.strictEqual((await resGet.json()).code, "S2S_METHOD_NOT_ALLOWED");
  });

  it("8. Rejects path tampering, unregistered S2S paths, traversal, and encoded slashes with 403/401", async () => {
    const { privilegedGateway, s2sAuthMod, worker, cfEnv, ctx } = await setupCrossHarness();
    const signedNews = await privilegedGateway.signS2sOutboundRequest({
      method: "GET",
      path: "/internal/s2s/farsi-news",
      action: "fetch_farsi_news",
      bodyRaw: "",
    });

    // Send news signature to calendar route (action mismatch -> 403)
    const crossPathRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/calendar/events", {
        method: "GET",
        headers: signedNews.headers,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(crossPathRes.status, 403);

    // Send to unregistered /internal/s2s/unknown -> 403
    const unknownRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/unknown", {
        method: "GET",
        headers: signedNews.headers,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(unknownRes.status, 403);
    assert.strictEqual((await unknownRes.json()).code, "S2S_PATH_NOT_ALLOWED");

    // Un-normalized raw dot-segment / encoded-dot traversal (before Request constructor collapses ..) fails closed with 403
    for (const rawBadUrl of [
      "https://cf-worker.example.invalid/internal/s2s/assistant/../farsi-news",
      "https://cf-worker.example.invalid/internal/s2s/%2e%2e/farsi-news",
    ]) {
      const rawDotAuth = await s2sAuthMod.verifyCloudflareS2sRequest(
        {
          url: rawBadUrl,
          method: "GET",
          headers: new Headers(signedNews.headers),
        },
        cfEnv
      );
      assert.strictEqual(rawDotAuth.ok, false);
      assert.strictEqual(rawDotAuth.status, 403);
      assert.strictEqual(rawDotAuth.code, "S2S_INVALID_PATH");
    }

    // Double-encoded dot-segment & double-slash via real Request fail closed inside /internal/s2s/ with 403
    for (const badUrl of [
      "https://cf-worker.example.invalid/internal/s2s/assistant/%252e%252e/farsi-news",
      "https://cf-worker.example.invalid/internal/s2s//farsi-news",
    ]) {
      const travRes = await worker.fetch(
        new Request(badUrl, { method: "GET", headers: signedNews.headers }),
        cfEnv,
        ctx
      );
      assert.strictEqual(travRes.status, 403, `Bad path ${badUrl} must return 403`);
    }
    // Standard WHATWG Request collapses /internal/s2s/%2e%2e/farsi-news -> /internal/farsi-news -> 404 (never reaches S2S handler)
    const collapsedRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/%2e%2e/farsi-news", { method: "GET", headers: signedNews.headers }),
      cfEnv,
      ctx
    );
    assert.strictEqual(collapsedRes.status, 404);
  });

  it("9. Rejects X-S2S-Action mismatch with 403", async () => {
    const { privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();
    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });
    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "fetch_farsi_news",
      bodyRaw,
    });
    const res = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers },
        body: bodyRaw,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(res.status, 403);
    assert.strictEqual((await res.json()).code, "S2S_ACTION_MISMATCH");
  });

  it("10 & 11. Rejects tampered body AND whitespace-altered raw JSON body (401)", async () => {
    const { privilegedGateway, worker, cfEnv, ctx } = await setupCrossHarness();
    const exactBody = JSON.stringify({ user_id: "770011", message: "سلام" });
    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw: exactBody,
    });

    // Modified field value
    const tamperedBody = JSON.stringify({ user_id: "999999", message: "سلام" });
    const resTampered = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers },
        body: tamperedBody,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(resTampered.status, 401);
    assert.strictEqual((await resTampered.json()).code, "S2S_INVALID_SIGNATURE");

    // Raw body sensitivity: identical semantic JSON, single added space {"a":1,"b":2} -> {"a":1, "b":2}
    const compactRaw = '{"user_id":"770011","message":"سلام"}';
    const spacedRaw = '{"user_id":"770011", "message":"سلام"}';
    const signedCompact = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw: compactRaw,
    });
    const resSpaced = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedCompact.headers },
        body: spacedRaw,
      }),
      cfEnv,
      ctx
    );
    assert.strictEqual(resSpaced.status, 401);
    assert.strictEqual((await resSpaced.json()).code, "S2S_INVALID_SIGNATURE");
  });

  it("12 & 13. Fails closed with 503 when CF_S2S_SHARED_SECRET or S2S_REPLAY_DO is missing/broken (zero leakage)", async () => {
    // 12. Missing CF_S2S_SHARED_SECRET -> 503
    const noSecret = await setupCrossHarness({ omitCfSecret: true });
    const bodyRaw = JSON.stringify({ user_id: "770011", message: "سلام" });
    const signed1 = await noSecret.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });
    const resNoSecret = await noSecret.worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed1.headers },
        body: bodyRaw,
      }),
      noSecret.cfEnv,
      noSecret.ctx
    );
    assert.strictEqual(resNoSecret.status, 503);
    const bodyNoSecret = await resNoSecret.text();
    assert.strictEqual(JSON.parse(bodyNoSecret).code, "S2S_SECRET_NOT_CONFIGURED");
    assert.ok(!bodyNoSecret.includes(TEST_S2S_SECRET));

    // 13a. Missing S2S_REPLAY_DO binding -> 503 fail-closed
    const noDo = await setupCrossHarness({ omitReplayDo: true });
    const signed2 = await noDo.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });
    const resNoDo = await noDo.worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed2.headers },
        body: bodyRaw,
      }),
      noDo.cfEnv,
      noDo.ctx
    );
    assert.strictEqual(resNoDo.status, 503);
    assert.strictEqual((await resNoDo.json()).code, "S2S_REPLAY_STORE_UNAVAILABLE");

    // 13b. Failing S2sReplayDO storage -> 503 fail-closed with zero internal error leak
    const brokenDo = await setupCrossHarness({ failStorageOn: "put" });
    const signed3 = await brokenDo.privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw,
    });
    const resBrokenDo = await brokenDo.worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed3.headers },
        body: bodyRaw,
      }),
      brokenDo.cfEnv,
      brokenDo.ctx
    );
    assert.strictEqual(resBrokenDo.status, 503);
    const brokenText = await resBrokenDo.text();
    assert.strictEqual(JSON.parse(brokenText).code, "S2S_REPLAY_STORE_UNAVAILABLE");
    assert.ok(!brokenText.includes("SENSITIVE_DO_STORAGE"));
    assert.ok(!brokenText.includes(TEST_S2S_SECRET));
  });

  it("14. Enforces outbound path requirement (no allowUnboundPath) & strict -1s/0s/+1s expiry boundaries", async () => {
    const { rawDb, vaultMod, s2sQueueMod, privilegedGateway, bridgeMod, replayDoBinding, s2sAuthMod, cfEnv } =
      await setupCrossHarness();

    // 14a. Outbound signing without path fails closed; buildS2sCanonicalString has no allowUnboundPath
    assert.throws(
      () =>
        vaultMod.buildS2sCanonicalString(
          {
            timestamp: DEFAULT_NOW_SEC,
            nonce: "nonce_no_path_01",
            method: "POST",
            action: "assistant_chat",
            bodyRaw: "{}",
          },
          { allowUnboundPath: true }
        ),
      /S2S_CANONICAL_PATH_REQUIRED/
    );

    await assert.rejects(
      () =>
        privilegedGateway.signS2sOutboundRequest({
          method: "POST",
          action: "assistant_chat",
          bodyRaw: "{}",
        }),
      /S2S_OUTBOUND_PATH_REQUIRED/
    );

    // callCloudflareS2s rejects missing/invalid path even if baseUrl & fetch are configured
    const badBridge = bridgeMod.createCloudflareBridge({
      privilegedGateway,
      publicDb: privilegedGateway.getPublicDb(),
      cloudflareBaseUrl: "https://cf-worker.example.invalid",
      fetchImpl: async () => {
        throw new Error("Should never reach fetch for invalid path");
      },
    });
    await assert.rejects(
      () => badBridge.callCloudflareS2s({ method: "GET", path: "/internal/s2s/../admin", action: "fetch_farsi_news" }),
      /CLOUDFLARE_S2S_INVALID_PATH/
    );

    // 14b. Nonce expires_at boundary in tgcloud/lib/s2s-queue.js (-1s, 0s, +1s)
    // Scenario: Future-skewed request ts = DEFAULT_NOW_SEC + 300 arrives at now0 = DEFAULT_NOW_SEC.
    // expires_at = DEFAULT_NOW_SEC + 600 (= ts + 300).
    const nonceBoundary = "nonce_boundary_exact_sec_001";
    const claim0 = await s2sQueueMod.verifyAndClaimS2sNonce(
      rawDb,
      {
        nonce: nonceBoundary,
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        timestamp: DEFAULT_NOW_SEC + 300,
        windowSeconds: 300,
        ttlSeconds: 600,
      },
      { nowSec: DEFAULT_NOW_SEC }
    );
    assert.strictEqual(claim0.ok, true);

    const exactExpiresAt = DEFAULT_NOW_SEC + 600;
    // -1s before expiration: replay MUST be blocked
    const atMinus1 = await s2sQueueMod.verifyAndClaimS2sNonce(
      rawDb,
      {
        nonce: nonceBoundary,
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        timestamp: DEFAULT_NOW_SEC + 300,
        windowSeconds: 300,
        ttlSeconds: 600,
      },
      { nowSec: exactExpiresAt - 1 }
    );
    assert.strictEqual(atMinus1.ok, false);
    assert.strictEqual(atMinus1.code, "S2S_NONCE_REPLAY_DETECTED");

    // 0s exact boundary (nowSec === expires_at, while |nowSec - ts| === 300 is still in window!):
    // MUST STILL BE BLOCKED (closes 1-second replay gap)
    const atExact0 = await s2sQueueMod.verifyAndClaimS2sNonce(
      rawDb,
      {
        nonce: nonceBoundary,
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        timestamp: DEFAULT_NOW_SEC + 300,
        windowSeconds: 300,
        ttlSeconds: 600,
      },
      { nowSec: exactExpiresAt }
    );
    assert.strictEqual(atExact0.ok, false);
    assert.strictEqual(atExact0.code, "S2S_NONCE_REPLAY_DETECTED");

    // +1s past expiration: timestamp window blocks the old ts, and a fresh ts with same nonce can prune/reclaim
    const atPlus1OldTs = await s2sQueueMod.verifyAndClaimS2sNonce(
      rawDb,
      {
        nonce: nonceBoundary,
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        timestamp: DEFAULT_NOW_SEC + 300,
        windowSeconds: 300,
        ttlSeconds: 600,
      },
      { nowSec: exactExpiresAt + 1 }
    );
    assert.strictEqual(atPlus1OldTs.ok, false);
    assert.strictEqual(atPlus1OldTs.error, "TIMESTAMP_OUT_OF_WINDOW");

    const atPlus1FreshTs = await s2sQueueMod.verifyAndClaimS2sNonce(
      rawDb,
      {
        nonce: nonceBoundary,
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        action: "assistant_chat",
        timestamp: exactExpiresAt + 1,
        windowSeconds: 300,
        ttlSeconds: 600,
      },
      { nowSec: exactExpiresAt + 1 }
    );
    assert.strictEqual(atPlus1FreshTs.ok, true);

    // 14c. Previous secret grace boundary in tgcloud/lib/secrets-vault.js (-1s, 0s, +1s)
    const oldSigned = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw: "{}",
      timestamp: DEFAULT_NOW_SEC,
      nonce: "nonce_rot_bound_001",
    });
    const rotAt = DEFAULT_NOW_SEC + 100;
    const graceSec = 600;
    const prevExpiresAt = rotAt + graceSec; // DEFAULT_NOW_SEC + 700
    await vaultMod.rotateSecret(
      rawDb,
      { keyName: "CF_S2S_SHARED_SECRET", newSecretVal: TEST_S2S_SECRET_ROTATED, gracePeriodSeconds: graceSec },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS, nowSec: rotAt }
    );

    const checkPrev = (nowSec) =>
      vaultMod.verifyS2sHmac(
        rawDb,
        {
          timestamp: DEFAULT_NOW_SEC,
          nonce: oldSigned.nonce,
          method: "POST",
          path: "/internal/s2s/assistant/chat",
          action: "assistant_chat",
          bodyRaw: "{}",
          signatureHex: oldSigned.headers["X-S2S-Signature"],
        },
        { nowSec }
      );

    // -1s before grace expiry -> ACCEPTED
    const prevMinus1 = await checkPrev(prevExpiresAt - 1);
    assert.strictEqual(prevMinus1.ok, true);
    assert.strictEqual(prevMinus1.matchedKey, "previous_grace");

    // 0s exact expiry -> EXPIRED / REJECTED
    const prevExact0 = await checkPrev(prevExpiresAt);
    assert.strictEqual(prevExact0.ok, false);
    assert.strictEqual(prevExact0.error, "INVALID_SIGNATURE");

    // +1s past expiry -> EXPIRED / REJECTED
    const prevPlus1 = await checkPrev(prevExpiresAt + 1);
    assert.strictEqual(prevPlus1.ok, false);
    assert.strictEqual(prevPlus1.error, "INVALID_SIGNATURE");

    // 14d. S2sReplayDO exact boundary + alarm() cleanup
    const doStub = replayDoBinding.get(replayDoBinding.idFromName("s2s-replay-v2:shard:0"));
    const c1 = await doStub.fetch("https://s2s-replay.internal/claim", {
      method: "POST",
      body: JSON.stringify({
        nonce: "nonce_do_bound_001",
        action: "assistant_chat",
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        timestamp: 1000,
        expiresAt: 1600,
        nowSec: 1000,
      }),
    });
    assert.strictEqual(c1.status, 200);
    // Exact expiresAt === nowSec (1600) MUST still return 409
    const cExact = await doStub.fetch("https://s2s-replay.internal/claim", {
      method: "POST",
      body: JSON.stringify({
        nonce: "nonce_do_bound_001",
        action: "assistant_chat",
        method: "POST",
        path: "/internal/s2s/assistant/chat",
        timestamp: 1000,
        expiresAt: 2200,
        nowSec: 1600,
      }),
    });
    assert.strictEqual(cExact.status, 409);

    // alarm() cleans up past-expired entries (1600 < now)
    const entry = replayDoBinding._instances.get("s2s-replay-v2:shard:0");
    assert.strictEqual(entry.state._rawMap.has("n:nonce_do_bound_001"), true);
    await entry.instance.alarm(); // Math.floor(Date.now()/1000) >> 1600
    assert.strictEqual(entry.state._rawMap.has("n:nonce_do_bound_001"), false);
  });

  it("15. Preserves public/user routes without applying S2S auth & confirms wrangler/export wiring", async () => {
    const { worker, cfEnv, ctx } = await setupCrossHarness({ omitCfSecret: true, omitReplayDo: true });

    // Public routes (/api/health, /api/system/status, /api/calendar/events) and user routes (/api/farsi-news) must NOT invoke S2S verifier even if S2S secret/DO absent
    const healthRes = await worker.fetch(new Request("https://cf-worker.example.invalid/api/health"), cfEnv, ctx);
    assert.strictEqual(healthRes.status, 200);

    const statusRes = await worker.fetch(new Request("https://cf-worker.example.invalid/api/system/status"), cfEnv, ctx);
    assert.strictEqual(statusRes.status, 200);

    const calPublicRes = await worker.fetch(new Request("https://cf-worker.example.invalid/api/calendar/events"), cfEnv, ctx);
    assert.strictEqual(calPublicRes.status, 200);

    const newsUserRes = await worker.fetch(new Request("https://cf-worker.example.invalid/api/farsi-news"), cfEnv, ctx);
    assert.strictEqual(newsUserRes.status, 401);
    const newsUserJson = await newsUserRes.json();
    assert.ok(!String(newsUserJson.code || "").startsWith("S2S_"), "User route must route to Telegram auth, never S2S auth");

    // Confirm S2sReplayDO named export in worker-proxy.js & v3 migration in wrangler.jsonc
    const workerSrc = fs.readFileSync(path.join(ROOT, "worker-proxy.js"), "utf8");
    assert.match(workerSrc, /export\s*\{\s*S2sReplayDO\s*\};?/);
    assert.doesNotMatch(workerSrc, /export\s+default\s*\{[^}]*\bS2sReplayDO\b/);

    const wranglerCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8"));
    for (const cfg of [wranglerCfg, wranglerCfg.env.staging, wranglerCfg.env.production]) {
      const binding = (cfg.durable_objects?.bindings || []).find((b) => b.name === "S2S_REPLAY_DO");
      assert.ok(binding && binding.class_name === "S2sReplayDO", "S2S_REPLAY_DO binding must exist in all envs");
      const v3 = (cfg.migrations || []).find((m) => m.tag === "v3");
      assert.ok(v3 && Array.isArray(v3.new_sqlite_classes) && v3.new_sqlite_classes.includes("S2sReplayDO"));
    }
  });
});
