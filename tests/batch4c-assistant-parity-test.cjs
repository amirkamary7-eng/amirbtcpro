"use strict";

/**
 * Batch 4C-A — AI Assistant Full-Fidelity Parity Verification Suite
 *
 * Verifies end-to-end parity across:
 *   - tgcloud/lib/core-endpoints.js (handleAssistantLimits, handleAssistantChat)
 *   - tgcloud/lib/cloudflare-bridge.js (SQLite quotas, 4s cooldown, Tehran date rollover,
 *     atomic reservation/compensation, trusted SQLite s2s_context assembly, fail-closed S2S v2)
 *   - src/controllers/assistant.js (Zero Postgres/Supabase on S2S path, direct Groq/Gemini S2S,
 *     trusted s2s_context prompt injection, action cards, HTTP 200 logical AI provider errors)
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
const TEST_S2S_SECRET = "batch4c-assistant-s2s-secret-0123456789abcdef0123456789abcdef";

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

function createDoNamespaceBinding(DOClass) {
  const instances = new Map();
  function createMockState(name) {
    const store = new Map();
    return {
      id: { toString: () => name },
      storage: {
        async get(key) {
          return store.has(key) ? store.get(key) : undefined;
        },
        async put(key, value) {
          store.set(key, value);
        },
        async delete(key) {
          return store.delete(key);
        },
        async list({ prefix = "" } = {}) {
          const out = new Map();
          for (const [k, v] of store.entries()) {
            if (k.startsWith(prefix)) out.set(k, v);
          }
          return out;
        },
      },
      async blockConcurrencyWhile(fn) {
        return await fn();
      },
    };
  }
  return {
    idFromName(name) {
      return { name };
    },
    get(id) {
      const key = id.name || "default";
      if (!instances.has(key)) {
        instances.set(key, new DOClass(createMockState(key), {}));
      }
      const inst = instances.get(key);
      return {
        fetch(urlOrReq, init) {
          const req = urlOrReq instanceof Request ? urlOrReq : new Request(urlOrReq, init);
          return inst.fetch(req);
        },
      };
    },
  };
}

function loadWorkerWithDbSpy(dbSpy) {
  const WORKER_PATH = path.join(ROOT, "worker-proxy.js");
  const source = fs.readFileSync(WORKER_PATH, "utf8");
  const recordDbCall = (driver, sql) => {
    dbSpy.calls.push({ driver, sql: String(sql || "").slice(0, 160) });
    if (dbSpy.throwOnQuery) {
      throw new Error(`FORBIDDEN_POSTGRES_QUERY_ON_S2S: ${driver}: ${String(sql || "").slice(0, 120)}`);
    }
    return { rows: [] };
  };

  const defaultMocks = {
    pg: {
      Pool: class {
        async query(sql) {
          return recordDbCall("pg.Pool.query", sql);
        }
        async connect() {
          return {
            async query(sql) {
              return recordDbCall("pg.Client.query", sql);
            },
            release() {},
          };
        }
        end() {
          return Promise.resolve();
        }
      },
    },
    "@neondatabase/serverless": {
      Pool: class Pool {
        async query(sql) {
          return recordDbCall("neon.Pool.query", sql);
        }
        async connect() {
          return {
            async query(sql) {
              return recordDbCall("neon.Client.query", sql);
            },
            release() {},
          };
        }
        end() {
          return Promise.resolve();
        }
      },
      neon: function () {
        const fn = async (sql) => {
          recordDbCall("neon.sql", sql);
          return [];
        };
        fn.query = async (sql) => recordDbCall("neon.query", sql);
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

async function setupHarness({
  customFetch = null,
  cloudflareBaseUrl = "https://cf-worker.example.invalid",
  workerAiRun = null,
  cfEnvOverrides = {},
  throwOnPostgresQuery = true,
} = {}) {
  ensureSdkHooks();

  const migrationsMod = await import(path.join(ROOT, "tgcloud/lib/migration-runner.js"));
  const secretsMod = await import(path.join(ROOT, "tgcloud/lib/secrets-vault.js"));
  const boundaryMod = await import(path.join(ROOT, "tgcloud/lib/security-boundary.js"));
  const bridgeMod = await import(path.join(ROOT, "tgcloud/lib/cloudflare-bridge.js"));
  const coreMod = await import(path.join(ROOT, "tgcloud/lib/core-endpoints.js"));
  const { S2sReplayDO } = await import(path.join(ROOT, "src/durable-objects/s2s-replay.js"));

  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  await migrationsMod.migrateUp(rawDb);
  await secretsMod.setSecret(
    rawDb,
    { keyName: "CF_S2S_SHARED_SECRET", secretVal: TEST_S2S_SECRET, description: "Batch 4C-A test S2S secret" },
    { callerToken: secretsMod.INTERNAL_VAULT_ACCESS }
  );

  const privilegedGateway = boundaryMod.createPrivilegedGateway(rawDb);
  const publicDb = privilegedGateway.getPublicDb();

  const dbSpy = { calls: [], throwOnQuery: throwOnPostgresQuery };
  const worker = loadWorkerWithDbSpy(dbSpy);
  const replayDoBinding = createDoNamespaceBinding(worker.S2sReplayDO || S2sReplayDO);

  const aiPrompts = [];
  const defaultAi = {
    async run(model, input) {
      aiPrompts.push({ model, input });
      if (typeof workerAiRun === "function") {
        return await workerAiRun(model, input);
      }
      return {
        response: "پاسخ تست دستیار هوشمند AMIRBTC با موفقیت تولید شد.",
      };
    },
  };

  const cfEnv = {
    APP_ENV: "staging",
    DATABASE_URL: "postgres://forbidden-on-s2s@localhost:5432/amirbtc",
    CF_S2S_SHARED_SECRET: TEST_S2S_SECRET,
    S2S_REPLAY_DO: replayDoBinding,
    NEWS_PROVIDER_GROQ: "false",
    NEWS_PROVIDER_OPENROUTER: "false",
    NEWS_PROVIDER_WORKERS_AI: "true",
    NEWS_PROVIDER_OPENAI: "false",
    AI: defaultAi,
    ...cfEnvOverrides,
  };
  const cfCtx = { waitUntil() {}, passThroughOnException() {} };

  const workerFetch = async (url, init = {}) => {
    const req = new Request(url, {
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body,
    });
    return await worker.fetch(req, cfEnv, cfCtx);
  };

  const effectiveFetch = customFetch || workerFetch;

  const bridge = bridgeMod.createCloudflareBridge({
    publicDb,
    privilegedGateway,
    fetchImpl: effectiveFetch,
    cloudflareBaseUrl,
  });

  const handlers = coreMod.createCoreEndpointHandlers({
    privilegedGateway,
    cloudflareBridge: bridge,
  });

  const callLimits = (userId, { nowMs, query = {} } = {}) =>
    handlers.handleAssistantLimits({
      db: publicDb,
      user: { id: String(userId) },
      body: null,
      query: new URLSearchParams(query),
      nowMs,
      json: (body, status = 200) => ({ status, body }),
    });

  const callChat = (userId, body, { nowMs } = {}) =>
    handlers.handleAssistantChat({
      db: publicDb,
      user: { id: String(userId) },
      body,
      query: new URLSearchParams(),
      nowMs,
      json: (resBody, status = 200) => ({ status, body: resBody }),
    });

  return {
    sqlite,
    rawDb,
    publicDb,
    privilegedGateway,
    bridge,
    handlers: {
      handleAssistantLimits: (ctx, opts = {}) => callLimits(ctx.user.id, { nowMs: opts.nowMs, query: ctx.query }),
      handleAssistantChat: (ctx, opts = {}) => callChat(ctx.user.id, ctx.body, { nowMs: opts.nowMs }),
    },
    worker,
    cfEnv,
    cfCtx,
    dbSpy,
    aiPrompts,
  };
}

function makeCtx(userId, body = null, query = {}) {
  return {
    user: { id: String(userId) },
    body,
    query,
  };
}

function makeValidPngDataUri() {
  // Valid minimal PNG header base64 payload (well under 1MB)
  return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
}

describe("Batch 4C-A — AI Assistant Full-Fidelity Parity", () => {
  it("T1: GET /api/assistant/limits matches frontend contract for Free, active Premium, and expired/suspended Premium", async () => {
    const { rawDb, handlers } = await setupHarness();
    const nowSec = 1765300000;
    const nowMs = nowSec * 1000;

    // 1a. Free user (no membership_users row)
    const freeRes = await handlers.handleAssistantLimits(
      makeCtx("10001", null, { user_id: "999999", tier: "PREMIUM", isPremium: "true" }),
      { nowSec, nowMs }
    );
    assert.strictEqual(freeRes.status, 200);
    assert.strictEqual(freeRes.body.status, "success");
    assert.strictEqual(freeRes.body.allowed, true);
    assert.strictEqual(freeRes.body.user_id, "10001");
    assert.strictEqual(freeRes.body.tier, "FREE");
    assert.strictEqual(freeRes.body.isPremium, false);
    assert.strictEqual(freeRes.body.is_premium, false);
    assert.strictEqual(freeRes.body.messages_used, 0);
    assert.strictEqual(freeRes.body.messages_limit, 10);
    assert.strictEqual(freeRes.body.images_used, 0);
    assert.strictEqual(freeRes.body.images_limit, 3);
    assert.strictEqual(freeRes.body.daily_limit, 10);
    assert.strictEqual(freeRes.body.cooldown_seconds, 4);
    assert.match(freeRes.body.quota_date, /^\d{4}-\d{2}-\d{2}$/);

    // 1b. Active Premium user
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, updated_at)
       VALUES ('m-10002', :uid, 'PREMIUM', 'APPROVED', :exp, :now)`,
      { ":uid": "10002", ":exp": nowSec + 86400, ":now": nowSec }
    );
    const premRes = await handlers.handleAssistantLimits(makeCtx("10002"), { nowSec, nowMs });
    assert.strictEqual(premRes.status, 200);
    assert.strictEqual(premRes.body.tier, "PREMIUM");
    assert.strictEqual(premRes.body.isPremium, true);
    assert.strictEqual(premRes.body.is_premium, true);
    assert.strictEqual(premRes.body.messages_limit, 100);
    assert.strictEqual(premRes.body.images_limit, 10);
    assert.strictEqual(premRes.body.daily_limit, 100);
    assert.strictEqual(premRes.body.cooldown_seconds, 4);

    // 1c. Expired Premium user -> fail-safe downgrade to FREE (10/3)
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, updated_at)
       VALUES ('m-10003', :uid, 'PREMIUM', 'APPROVED', :exp, :now)`,
      { ":uid": "10003", ":exp": nowSec - 10, ":now": nowSec }
    );
    const expiredRes = await handlers.handleAssistantLimits(makeCtx("10003"), { nowSec, nowMs });
    assert.strictEqual(expiredRes.body.tier, "FREE");
    assert.strictEqual(expiredRes.body.isPremium, false);
    assert.strictEqual(expiredRes.body.messages_limit, 10);
    assert.strictEqual(expiredRes.body.images_limit, 3);

    // 1d. Suspended Premium user -> fail-safe downgrade to FREE (10/3)
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, updated_at)
       VALUES ('m-10004', :uid, 'PREMIUM', 'SUSPENDED', :exp, :now)`,
      { ":uid": "10004", ":exp": nowSec + 86400, ":now": nowSec }
    );
    const suspendedRes = await handlers.handleAssistantLimits(makeCtx("10004"), { nowSec, nowMs });
    assert.strictEqual(suspendedRes.body.tier, "FREE");
    assert.strictEqual(suspendedRes.body.isPremium, false);
    assert.strictEqual(suspendedRes.body.messages_limit, 10);
    assert.strictEqual(suspendedRes.body.images_limit, 3);
  });

  it("T2: Enforces Free (10 msg / 3 img) & Premium (100 msg / 10 img) quotas independently", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ status: "success", reply: "پاسخ موفق تست.", provider: "mock-ai" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const { rawDb, handlers } = await setupHarness({ customFetch: mockFetch });
    const baseMs = Date.UTC(2026, 11, 9, 10, 0, 0);

    // Free user: 3 images succeed
    for (let i = 0; i < 3; i++) {
      const tMs = baseMs + i * 5000;
      const res = await handlers.handleAssistantChat(
        makeCtx("20001", { message: "تحلیل تصویر", image: makeValidPngDataUri() }),
        { nowMs: tMs, nowSec: Math.floor(tMs / 1000) }
      );
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.status, "success");
    }

    // 4th image on Free -> 429 daily_image_limit WITHOUT incrementing messages_used beyond 3
    const imgBlockedMs = baseMs + 3 * 5000;
    const imgBlocked = await handlers.handleAssistantChat(
      makeCtx("20001", { message: "تصویر چهارم", image: makeValidPngDataUri() }),
      { nowMs: imgBlockedMs, nowSec: Math.floor(imgBlockedMs / 1000) }
    );
    assert.strictEqual(imgBlocked.status, 429);
    assert.strictEqual(imgBlocked.body.reason, "daily_image_limit");

    const afterImgLimits = await handlers.handleAssistantLimits(makeCtx("20001"), {
      nowMs: imgBlockedMs + 5000,
      nowSec: Math.floor((imgBlockedMs + 5000) / 1000),
    });
    assert.strictEqual(afterImgLimits.body.messages_used, 3);
    assert.strictEqual(afterImgLimits.body.images_used, 3);

    // 7 more text messages succeed -> total 10/10 messages
    for (let i = 0; i < 7; i++) {
      const tMs = imgBlockedMs + (i + 1) * 5000;
      const res = await handlers.handleAssistantChat(
        makeCtx("20001", { message: `پیام متنی ${i + 1}` }),
        { nowMs: tMs, nowSec: Math.floor(tMs / 1000) }
      );
      assert.strictEqual(res.status, 200);
    }

    // 11th message on Free -> 429 daily_message_limit
    const msgBlockedMs = imgBlockedMs + 9 * 5000;
    const msgBlocked = await handlers.handleAssistantChat(
      makeCtx("20001", { message: "پیام یازدهم" }),
      { nowMs: msgBlockedMs, nowSec: Math.floor(msgBlockedMs / 1000) }
    );
    assert.strictEqual(msgBlocked.status, 429);
    assert.strictEqual(msgBlocked.body.reason, "daily_message_limit");

    const exhaustedLimits = await handlers.handleAssistantLimits(makeCtx("20001"), {
      nowMs: msgBlockedMs + 5000,
      nowSec: Math.floor((msgBlockedMs + 5000) / 1000),
    });
    assert.strictEqual(exhaustedLimits.body.allowed, false);
    assert.strictEqual(exhaustedLimits.body.reason, "daily_message_limit");
    assert.strictEqual(exhaustedLimits.body.messages_used, 10);
    assert.strictEqual(exhaustedLimits.body.messages_limit, 10);
    assert.strictEqual(exhaustedLimits.body.images_used, 3);
    assert.strictEqual(exhaustedLimits.body.images_limit, 3);

    // Premium user: 10 images + 2 extra text messages (> Free 10 limit) succeed; 11th image -> 429
    const premNowSec = Math.floor(baseMs / 1000);
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, updated_at)
       VALUES ('m-20002', :uid, 'PREMIUM', 'APPROVED', :exp, :now)`,
      { ":uid": "20002", ":exp": premNowSec + 86400, ":now": premNowSec }
    );
    for (let i = 0; i < 10; i++) {
      const tMs = baseMs + i * 5000;
      const res = await handlers.handleAssistantChat(
        makeCtx("20002", { message: `تصویر پرمیوم ${i + 1}`, image: makeValidPngDataUri() }),
        { nowMs: tMs, nowSec: Math.floor(tMs / 1000) }
      );
      assert.strictEqual(res.status, 200);
    }
    const premImg11Ms = baseMs + 10 * 5000;
    const premImg11 = await handlers.handleAssistantChat(
      makeCtx("20002", { message: "تصویر یازدهم", image: makeValidPngDataUri() }),
      { nowMs: premImg11Ms, nowSec: Math.floor(premImg11Ms / 1000) }
    );
    assert.strictEqual(premImg11.status, 429);
    assert.strictEqual(premImg11.body.reason, "daily_image_limit");

    // Premium text message #11 succeeds (messages_limit = 100)
    const premMsg11Ms = baseMs + 11 * 5000;
    const premMsg11 = await handlers.handleAssistantChat(
      makeCtx("20002", { message: "پیام یازدهم پرمیوم" }),
      { nowMs: premMsg11Ms, nowSec: Math.floor(premMsg11Ms / 1000) }
    );
    assert.strictEqual(premMsg11.status, 200);

    const premLimits = await handlers.handleAssistantLimits(makeCtx("20002"), {
      nowMs: premMsg11Ms + 5000,
      nowSec: Math.floor((premMsg11Ms + 5000) / 1000),
    });
    assert.strictEqual(premLimits.body.messages_used, 11);
    assert.strictEqual(premLimits.body.messages_limit, 100);
    assert.strictEqual(premLimits.body.images_used, 10);
    assert.strictEqual(premLimits.body.images_limit, 10);
  });

  it("T3: Resets daily quota strictly at Asia/Tehran midnight (not UTC midnight)", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ status: "success", reply: "پاسخ موفق.", provider: "mock-ai" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const { handlers } = await setupHarness({ customFetch: mockFetch });

    // Asia/Tehran is UTC+03:30:
    //   2026-12-09T20:29:50Z === 2026-12-09 23:59:50 Asia/Tehran (same UTC day 2026-12-09)
    //   2026-12-09T20:30:05Z === 2026-12-10 00:00:05 Asia/Tehran (still UTC 2026-12-09, NEXT Tehran day!)
    const beforeMidnightMs = Date.UTC(2026, 11, 9, 20, 29, 50);
    const afterMidnightMs = Date.UTC(2026, 11, 9, 20, 30, 5);

    const r1 = await handlers.handleAssistantChat(
      makeCtx("30001", { message: "پیام قبل از نیمه‌شب تهران", image: makeValidPngDataUri() }),
      { nowMs: beforeMidnightMs, nowSec: Math.floor(beforeMidnightMs / 1000) }
    );
    assert.strictEqual(r1.status, 200);

    const limBefore = await handlers.handleAssistantLimits(makeCtx("30001"), {
      nowMs: beforeMidnightMs + 5000,
      nowSec: Math.floor((beforeMidnightMs + 5000) / 1000),
    });
    assert.strictEqual(limBefore.body.quota_date, "2026-12-09");
    assert.strictEqual(limBefore.body.messages_used, 1);
    assert.strictEqual(limBefore.body.images_used, 1);

    const limAfter = await handlers.handleAssistantLimits(makeCtx("30001"), {
      nowMs: afterMidnightMs,
      nowSec: Math.floor(afterMidnightMs / 1000),
    });
    assert.strictEqual(limAfter.body.quota_date, "2026-12-10");
    assert.strictEqual(limAfter.body.messages_used, 0);
    assert.strictEqual(limAfter.body.images_used, 0);
    assert.strictEqual(limAfter.body.allowed, true);

    const r2 = await handlers.handleAssistantChat(
      makeCtx("30001", { message: "پیام بعد از نیمه‌شب تهران" }),
      { nowMs: afterMidnightMs, nowSec: Math.floor(afterMidnightMs / 1000) }
    );
    assert.strictEqual(r2.status, 200);
    const limAfterSend = await handlers.handleAssistantLimits(makeCtx("30001"), {
      nowMs: afterMidnightMs + 5000,
      nowSec: Math.floor((afterMidnightMs + 5000) / 1000),
    });
    assert.strictEqual(limAfterSend.body.messages_used, 1);
    assert.strictEqual(limAfterSend.body.images_used, 0);
  });

  it("T4: Atomic concurrency control prevents race overshoot on message quota, image quota, and cooldown", async () => {
    let fetchCalls = 0;
    const delayedFetch = async () => {
      fetchCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ status: "success", reply: "پاسخ همزمان.", provider: "mock-ai" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const { rawDb, handlers } = await setupHarness({ customFetch: delayedFetch });
    const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);

    // 4a. Fresh user: 8 simultaneous requests -> strictly 1 succeeds, 7 blocked by 429 cooldown
    const burstFresh = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        handlers.handleAssistantChat(makeCtx("40001", { message: `درخواست ${i}` }), { nowMs, nowSec })
      )
    );
    assert.strictEqual(burstFresh.filter((r) => r.status === 200).length, 1);
    assert.strictEqual(burstFresh.filter((r) => r.status === 429 && r.body.reason === "cooldown").length, 7);
    assert.strictEqual(fetchCalls, 1);

    // 4b. User at 9/10 messages: 8 simultaneous requests -> strictly 1 succeeds, final messages_used === 10
    await rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES (:id, 'rl:assistant:state', :val, :now)`,
      {
        ":id": "rl:assistant:state:40002",
        ":val": JSON.stringify({
          date: "2026-12-09",
          messages_used: 9,
          images_used: 0,
          cooldown_until_ms: 0,
        }),
        ":now": nowSec,
      }
    );
    const burstMsgCap = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        handlers.handleAssistantChat(makeCtx("40002", { message: `مرز پیام ${i}` }), { nowMs, nowSec })
      )
    );
    assert.strictEqual(burstMsgCap.filter((r) => r.status === 200).length, 1);
    assert.strictEqual(burstMsgCap.filter((r) => r.status === 429).length, 7);
    const limMsgCap = await handlers.handleAssistantLimits(makeCtx("40002"), {
      nowMs: nowMs + 5000,
      nowSec: nowSec + 5,
    });
    assert.strictEqual(limMsgCap.body.messages_used, 10);

    // 4c. User at 2/3 images: 8 simultaneous image requests -> strictly 1 succeeds, final images_used === 3
    await rawDb.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES (:id, 'rl:assistant:state', :val, :now)`,
      {
        ":id": "rl:assistant:state:40003",
        ":val": JSON.stringify({
          date: "2026-12-09",
          messages_used: 2,
          images_used: 2,
          cooldown_until_ms: 0,
        }),
        ":now": nowSec,
      }
    );
    const burstImgCap = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        handlers.handleAssistantChat(
          makeCtx("40003", { message: `مرز تصویر ${i}`, image: makeValidPngDataUri() }),
          { nowMs, nowSec }
        )
      )
    );
    assert.strictEqual(burstImgCap.filter((r) => r.status === 200).length, 1);
    assert.strictEqual(burstImgCap.filter((r) => r.status === 429).length, 7);
    const limImgCap = await handlers.handleAssistantLimits(makeCtx("40003"), {
      nowMs: nowMs + 5000,
      nowSec: nowSec + 5,
    });
    assert.strictEqual(limImgCap.body.images_used, 3);
    assert.strictEqual(limImgCap.body.messages_used, 3);
  });

  it("T5: Enforces 4-second cooldown with accurate retry_after and allows at T+4000ms", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ status: "success", reply: "سلام و وقت بخیر!", provider: "mock-ai" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const { handlers } = await setupHarness({ customFetch: mockFetch });
    const t0 = Date.UTC(2026, 11, 9, 13, 0, 0);

    const r1 = await handlers.handleAssistantChat(makeCtx("50001", { message: "پیام اول" }), {
      nowMs: t0,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(r1.status, 200);

    // T + 2000ms -> 429 cooldown, retry_after === 2
    const r2 = await handlers.handleAssistantChat(makeCtx("50001", { message: "پیام دوم" }), {
      nowMs: t0 + 2000,
      nowSec: Math.floor((t0 + 2000) / 1000),
    });
    assert.strictEqual(r2.status, 429);
    assert.strictEqual(r2.body.reason, "cooldown");
    assert.strictEqual(r2.body.retry_after, 2);

    // Limits endpoint during cooldown reports allowed: false, reason: 'cooldown', retry_after: 2
    const limDuring = await handlers.handleAssistantLimits(makeCtx("50001"), {
      nowMs: t0 + 2000,
      nowSec: Math.floor((t0 + 2000) / 1000),
    });
    assert.strictEqual(limDuring.body.allowed, false);
    assert.strictEqual(limDuring.body.reason, "cooldown");
    assert.strictEqual(limDuring.body.retry_after, 2);

    // T + 4000ms -> allowed
    const r3 = await handlers.handleAssistantChat(makeCtx("50001", { message: "پیام سوم" }), {
      nowMs: t0 + 4000,
      nowSec: Math.floor((t0 + 4000) / 1000),
    });
    assert.strictEqual(r3.status, 200);
  });

  it("T6: Failed AI provider, S2S error, timeout, disabled bridge, and invalid image never consume quota or lock cooldown", async () => {
    const t0 = Date.UTC(2026, 11, 9, 14, 0, 0);

    // 6a. Real Cloudflare Worker with ALL providers failing (text -> HTTP 200 all_providers_failed)
    const { handlers: hFail, dbSpy: dbSpyFail } = await setupHarness({
      workerAiRun: async () => {
        throw new Error("Simulated Workers AI outage");
      },
    });

    const textFail = await hFail.handleAssistantChat(
      makeCtx("60001", { message: "بیت‌کوین رو تحلیل بنیادی کن" }),
      { nowMs: t0, nowSec: Math.floor(t0 / 1000) }
    );
    assert.strictEqual(textFail.status, 200);
    assert.strictEqual(textFail.body.status, "error");
    assert.strictEqual(textFail.body.reason, "all_providers_failed");
    assert.strictEqual(dbSpyFail.calls.length, 0);

    const limAfterTextFail = await hFail.handleAssistantLimits(makeCtx("60001"), {
      nowMs: t0 + 100,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(limAfterTextFail.body.messages_used, 0);
    assert.strictEqual(limAfterTextFail.body.allowed, true, "Cooldown must be released on failure so immediate retry works");

    // 6b. Real Cloudflare Worker image failure (no GEMINI_API_KEY -> HTTP 200 image_analysis_unavailable)
    const imgFail = await hFail.handleAssistantChat(
      makeCtx("60001", { message: "این چارت رو تحلیل کن", image: makeValidPngDataUri() }),
      { nowMs: t0 + 200, nowSec: Math.floor(t0 / 1000) }
    );
    assert.strictEqual(imgFail.status, 200);
    assert.strictEqual(imgFail.body.status, "error");
    assert.strictEqual(imgFail.body.reason, "image_analysis_unavailable");
    assert.strictEqual(dbSpyFail.calls.length, 0);

    const limAfterImgFail = await hFail.handleAssistantLimits(makeCtx("60001"), {
      nowMs: t0 + 300,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(limAfterImgFail.body.messages_used, 0);
    assert.strictEqual(limAfterImgFail.body.images_used, 0);
    assert.strictEqual(limAfterImgFail.body.allowed, true);

    // 6c. Invalid image MIME & oversized image -> 422 before touching quota
    const badMime = await hFail.handleAssistantChat(
      makeCtx("60001", { message: "تست", image: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" }),
      { nowMs: t0 + 400, nowSec: Math.floor(t0 / 1000) }
    );
    assert.strictEqual(badMime.status, 422);
    assert.strictEqual(badMime.body.reason, "image_type_unsupported");

    const hugeImg = await hFail.handleAssistantChat(
      makeCtx("60001", { message: "تست", image: "A".repeat(1400001) }),
      { nowMs: t0 + 500, nowSec: Math.floor(t0 / 1000) }
    );
    assert.strictEqual(hugeImg.status, 422);
    assert.strictEqual(hugeImg.body.reason, "image_too_large");

    // 6d. Upstream HTTP 500 & AbortError timeout (504) -> zero quota mutation
    let mode = "http500";
    const { handlers: hErr } = await setupHarness({
      customFetch: async () => {
        if (mode === "http500") {
          return new Response(JSON.stringify({ status: "error", message: "boom" }), { status: 500 });
        }
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    });
    const r500 = await hErr.handleAssistantChat(makeCtx("60002", { message: "تست خطا" }), {
      nowMs: t0,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(r500.status, 500);
    mode = "timeout";
    const r504 = await hErr.handleAssistantChat(makeCtx("60002", { message: "تست تایم‌اوت" }), {
      nowMs: t0 + 100,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(r504.status, 504);
    assert.strictEqual(r504.body.reason, "timeout");
    const limErr = await hErr.handleAssistantLimits(makeCtx("60002"), {
      nowMs: t0 + 200,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(limErr.body.messages_used, 0);

    // 6e. Disabled Cloudflare S2S (cloudflareBaseUrl: null) -> 503 CLOUDFLARE_S2S_DISABLED, zero quota mutation
    const { handlers: hDisabled } = await setupHarness({ cloudflareBaseUrl: null });
    const r503 = await hDisabled.handleAssistantChat(makeCtx("60003", { message: "سلام" }), {
      nowMs: t0,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(r503.status, 503);
    assert.strictEqual(r503.body.code, "CLOUDFLARE_S2S_DISABLED");
    const limDisabled = await hDisabled.handleAssistantLimits(makeCtx("60003"), {
      nowMs: t0 + 100,
      nowSec: Math.floor(t0 / 1000),
    });
    assert.strictEqual(limDisabled.body.messages_used, 0);
  });

  it("T7 & T8: Forwards full context, assembles SQLite s2s_context, parses action cards, and executes ZERO Postgres queries on S2S", async () => {
    const { rawDb, handlers, dbSpy, aiPrompts } = await setupHarness({
      workerAiRun: async () => ({
        response: "موجودی کیف پولت رو بررسی کردم و می‌تونی الان بازش کنی. [[ACTION:open_wallet]]",
      }),
    });
    const nowMs = Date.UTC(2026, 11, 9, 15, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);
    const uid = "70001";

    // Seed authoritative SQLite state (membership, wallet, daily claim, streak, missions, alerts, referrals, news, app_content, rules)
    await rawDb.run(
      `INSERT INTO membership_users (id, telegram_id, membership_level, membership_status, expire_at, updated_at)
       VALUES ('m-70001', :uid, 'PREMIUM', 'APPROVED', :exp, :now)`,
      { ":uid": uid, ":exp": nowSec + 10 * 86400, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO token_transactions (user_id, tx_type, amount, ref_id, created_at)
       VALUES (:uid, 'bonus', 225, 'seed_bonus_70001', :now)`,
      { ":uid": uid, ":now": nowSec - 60 }
    );
    await rawDb.run(
      `INSERT INTO token_transactions (user_id, tx_type, amount, ref_id, created_at)
       VALUES (:uid, 'daily_claim', 20, 'daily_2026-12-09', :now)`,
      { ":uid": uid, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO daily_checkin_streaks (user_id, streak_day, last_claim_date, updated_at)
       VALUES (:uid, 5, '2026-12-09', :now)`,
      { ":uid": uid, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO mission_progress (user_id, mission_id, daily_date, week_start, completed, rewarded, updated_at)
       VALUES (:uid, 'read_news', '2026-12-09', '2026-12-05', 1, 1, :now)`,
      { ":uid": uid, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT OR REPLACE INTO alert_config (alert_type, free_per_day, premium_free_per_day, cost_per_extra, updated_at)
       VALUES ('price_alert', 3, 10, 5, :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO alert_quota (user_id, alert_type, quota_date, used_count, updated_at)
       VALUES (:uid, 'price_alert', '2026-12-09', 2, :now)`,
      { ":uid": uid, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO referrals (inviter_id, invitee_id, channel_verified, rewarded, created_at)
       VALUES (:uid, '79999', 1, 1, :now)`,
      { ":uid": uid, ":now": nowSec }
    );
    await rawDb.run(
      `INSERT INTO news_articles (id, url, title, summary, sentiment, impact, coins, source, pub_date, created_at)
       VALUES ('art-btc-99', 'https://example.test/btc-99', 'جهش تاریخی BTC پس از ورود ETF', 'ورود سرمایه نهادی به صندوق‌های بیت‌کوین افزایش یافت.', 'bullish', 'high', 'BTC,ETH', 'CoinDesk', :now, :now)`,
      { ":now": nowSec }
    );
    await rawDb.run(
      `INSERT OR REPLACE INTO app_content (id, title, sections, title_en, sections_en, updated_at)
       VALUES ('about', 'درباره AMIRBTC رسمی', :secFa, 'About AMIRBTC Official', :secEn, :now)`,
      {
        ":secFa": JSON.stringify([{ heading: "ماموریت ما" }]),
        ":secEn": JSON.stringify([{ heading: "Our Mission" }]),
        ":now": nowSec,
      }
    );
    await rawDb.run(
      `UPDATE membership_rules
       SET title = 'قوانین رسمی عضویت ویژه',
           summary = 'تأیید UID صرافی الزامی است',
           title_en = 'Official Premium Rules',
           summary_en = 'Exchange UID verification required',
           updated_at = :now
       WHERE status = 'ACTIVE'`,
      { ":now": nowSec }
    );

    // 7a. Full LLM path with page/coin/article_id/lang + user profile + app content + news + action card
    const llmRes = await handlers.handleAssistantChat(
      makeCtx(uid, {
        message: "تحلیل وضعیت موجودی کیف پول، پریمیوم، ماموریت، هشدار، رفرال، اخبار BTC و قوانین عضویت من چیست؟",
        context: { page: "wallet", coin: "BTC", article_id: "art-btc-99", lang: "fa" },
        history: [{ role: "user", content: "سلام" }],
      }),
      { nowMs, nowSec }
    );
    assert.strictEqual(llmRes.status, 200);
    assert.strictEqual(llmRes.body.status, "success");
    assert.strictEqual(llmRes.body.provider, "workers-ai");
    assert.deepStrictEqual(llmRes.body.action, { type: "open_wallet" });
    assert.ok(!llmRes.body.reply.includes("[[ACTION:"), "Action marker must be stripped from reply");

    // Verify ALL trusted SQLite context blocks reached the AI prompt!
    assert.strictEqual(aiPrompts.length, 1);
    const userPrompt = aiPrompts[0].input.messages.find((m) => m.role === "user").content;
    assert.ok(userPrompt.includes("Current page: wallet"));
    assert.ok(userPrompt.includes("Selected coin: BTC"));
    assert.ok(userPrompt.includes("جهش تاریخی BTC پس از ورود ETF"), "Article context from SQLite must be injected");
    assert.ok(userPrompt.includes("Membership: level=PREMIUM, status=APPROVED"), "SQLite membership status must be injected");
    assert.ok(userPrompt.includes("Wallet balance: 245 AB"), "SQLite wallet balance must be injected");
    assert.ok(userPrompt.includes("Daily reward today: claimed"), "SQLite daily claim must be injected");
    assert.ok(userPrompt.includes("Check-in streak: 5 day(s)"), "SQLite streak must be injected");
    assert.ok(userPrompt.includes("Missions today: 1 completed of 1 active"), "SQLite mission progress must be injected");
    assert.ok(userPrompt.includes("Alerts used today: 2"), "SQLite alert quota must be injected");
    assert.ok(userPrompt.includes("Referrals: 1 invited, 1 verified, 1 rewarded"), "SQLite referrals must be injected");
    assert.ok(userPrompt.includes("قوانین رسمی عضویت ویژه"), "SQLite membership rules must be injected");
    assert.ok(userPrompt.includes("=== Latest AMIRBTC News Context ==="), "SQLite news context must be injected");

    // 7b. FAQ fast-path respects context.lang === 'en' and returns action card
    const faqRes = await handlers.handleAssistantChat(
      makeCtx(uid, {
        message: "how to get premium?",
        context: { page: "profile", lang: "en" },
      }),
      { nowMs: nowMs + 5000, nowSec: nowSec + 5 }
    );
    assert.strictEqual(faqRes.status, 200);
    assert.strictEqual(faqRes.body.provider, "faq_handler");
    assert.ok(faqRes.body.reply.includes("To get Premium:"), "FAQ must honor context.lang=en");
    assert.deepStrictEqual(faqRes.body.action, { type: "open_membership" });

    // 7c. Greeting & clarification fast-paths
    const greetRes = await handlers.handleAssistantChat(
      makeCtx(uid, { message: "سلام" }),
      { nowMs: nowMs + 10000, nowSec: nowSec + 10 }
    );
    assert.strictEqual(greetRes.status, 200);
    assert.strictEqual(greetRes.body.provider, "greeting_handler");

    const clarRes = await handlers.handleAssistantChat(
      makeCtx(uid, { message: "ولت چیه؟" }),
      { nowMs: nowMs + 15000, nowSec: nowSec + 15 }
    );
    assert.strictEqual(clarRes.status, 200);
    assert.strictEqual(clarRes.body.provider, "clarification_handler");

    // 8. ZERO Postgres/Supabase queries across ALL S2S paths!
    assert.strictEqual(dbSpy.calls.length, 0, `Expected 0 Postgres calls on S2S path, got: ${JSON.stringify(dbSpy.calls)}`);
  });

  it("T9: S2S v2 security invariants (bad signature, wrong path/action, replay, oversized body, client spoofing) fail closed", async () => {
    const { privilegedGateway, worker, cfEnv, cfCtx, handlers, aiPrompts, dbSpy } = await setupHarness();
    const nowMs = Date.UTC(2026, 11, 9, 16, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);

    // 9a. Client-supplied user_id, tier, isPremium, s2s_context in RPC body cannot spoof server SQLite state
    const spoofRes = await handlers.handleAssistantChat(
      makeCtx("90001", {
        user_id: "999999",
        tier: "PREMIUM",
        isPremium: true,
        s2s_context: {
          limits_enforced: true,
          entitlement: { is_premium: true, tier: "PREMIUM" },
          user_profile_lines: ["Wallet balance: 999999999 AB"],
        },
        message: "تحلیل وضعیت بیت‌کوین و کیف پولم چیه؟",
      }),
      { nowMs, nowSec }
    );
    assert.strictEqual(spoofRes.status, 200);
    assert.strictEqual(spoofRes.body.tier, "FREE", "Client tier spoof must be ignored");
    const prompt = aiPrompts[0].input.messages.find((m) => m.role === "user").content;
    assert.ok(!prompt.includes("999999999 AB"), "Client-supplied s2s_context must NEVER reach AI prompt");
    assert.ok(prompt.includes("Wallet balance: 0 AB"), "Authoritative SQLite balance must be used instead");

    // 9b. Invalid signature -> 401
    const rawBody = JSON.stringify({ user_id: "90002", message: "سلام" });
    const signed = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw: rawBody,
    });
    const badSigRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers, "X-S2S-Signature": "0".repeat(64) },
        body: rawBody,
      }),
      cfEnv,
      cfCtx
    );
    assert.strictEqual(badSigRes.status, 401);

    // 9c. Wrong action binding -> 403
    const wrongAction = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "farsi_news",
      bodyRaw: rawBody,
    });
    const wrongActionRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...wrongAction.headers },
        body: rawBody,
      }),
      cfEnv,
      cfCtx
    );
    assert.strictEqual(wrongActionRes.status, 403);

    // 9d. Replay attack with same signed headers -> first 200, second 401 via S2S_REPLAY_DO
    const firstReplayRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers },
        body: rawBody,
      }),
      cfEnv,
      cfCtx
    );
    assert.strictEqual(firstReplayRes.status, 200);

    const secondReplayRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signed.headers },
        body: rawBody,
      }),
      cfEnv,
      cfCtx
    );
    assert.strictEqual(secondReplayRes.status, 409);

    // 9e. Oversized direct S2S body (> 2MB) -> 413 fail closed
    const oversizedBody = JSON.stringify({ user_id: "90003", message: "a", pad: "x".repeat(2_000_100) });
    const signedOversized = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/internal/s2s/assistant/chat",
      action: "assistant_chat",
      bodyRaw: oversizedBody,
    });
    const oversizedRes = await worker.fetch(
      new Request("https://cf-worker.example.invalid/internal/s2s/assistant/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...signedOversized.headers },
        body: oversizedBody,
      }),
      cfEnv,
      cfCtx
    );
    assert.strictEqual(oversizedRes.status, 413);
    assert.strictEqual(dbSpy.calls.length, 0);
  });
});
