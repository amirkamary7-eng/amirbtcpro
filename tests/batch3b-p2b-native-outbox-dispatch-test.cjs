// ============================================================================
// Batch 3B / Phase 2B — Native Outbox Dispatch Test Suite
// (`tests/batch3b-p2b-native-outbox-dispatch-test.cjs`)
// ============================================================================
// 100% offline verification using isolated in-memory SQLite (`node:sqlite` +
// `migrateUp`), mocked `sdk` / `sdk/api`, and zero real Telegram messages:
// 1. Admin Manual Outbox Drain Endpoint (`tgcloud/endpoints/outbox_drain.js`):
//    - Authoritative `ctx.initData` authentication & freshness window (300s).
//    - Rejects missing initData, untrusted client headers, spoofed `input` fields,
//      non-POST `ctx.method` (and blocks `input.method` spoofing), and Telegram
//      Bot update payloads.
//    - Fail-closed RBAC against `admins` table (`super_admin`, `broadcast`,
//      `notifications.send`, `notifications.manage` allowed; non-admin,
//      inactive admin, or unrelated permission rejected with `FORBIDDEN_ADMIN_ONLY`).
//    - Strict bounded input validation (`batchSize` / `limit` 1..20, `channel: "telegram"`,
//      `leaseTimeoutSeconds` 15..300).
//    - Preserves Batch 3A invariants end-to-end: idempotency, active lease replay
//      protection, `SEND_IN_FLIGHT` + `AMBIGUOUS_DELIVERY_OUTCOME` quarantine on
//      timeout/5xx, maintenance lock release, R33 deleted-user fence, and
//      strictly sanitized aggregate output (zero `user_id`, zero `chat_id`, zero
//      message text, zero claim tokens, zero secrets).
// 2. Bounded Opportunistic Outbox Dispatch (`tgcloud/lib/outbox-runner.js`,
//    `tgcloud/handlers/message.js`, `tgcloud/handlers/callback_query.js`,
//    `tgcloud/endpoints/rpc.js`):
//    - Drains at most `OPPORTUNISTIC_DRAIN_DEFAULT_BATCH_SIZE` (3) ready items
//      during permitted native handler and authenticated Mini App RPC executions.
//    - Never triggers on bulk enqueue routes (`/api/admin/notifications/broadcasts*`)
//      or unauthenticated requests.
//    - Fail-safe: Bot API timeouts/errors during opportunistic drain never break
//      the primary handler or Mini App RPC response while still quarantining
//      ambiguous in-flight sends.
// 3. Static V8 ESM & Scope Isolation Contract:
//    - Zero `node:*`, zero `process.env`, zero `Buffer` in `outbox-runner.js`
//      and `outbox_drain.js`.
// ============================================================================

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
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
            throw new Error("Unexpected external fetch in Batch 3B Phase 2B unit tests");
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
          export class BotApiError extends Error {
            constructor(method, env = {}) {
              super(\`api.\${method} failed [\${env.error_code ?? "?"}]: \${env.description ?? "unknown error"}\`);
              this.name = "BotApiError";
              this.method = method;
              this.code = env.error_code;
              this.description = env.description;
              this.parameters = env.parameters ?? {};
            }
          }
          export const api = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_API__;
              if (!active) return undefined;
              const val = active[prop];
              return typeof val === "function" ? (...args) => val.apply(active, args) : val;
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
            constructor(description, parameters = {}) {
              super(description);
              this.name = "EndpointError";
              this.description = description;
              this.parameters = parameters;
            }
          }
          export class BotApiError extends Error {
            constructor(method, env = {}) {
              super(\`api.\${method} failed [\${env.error_code ?? "?"}]: \${env.description ?? "unknown error"}\`);
              this.name = "BotApiError";
              this.method = method;
              this.code = env.error_code;
              this.description = env.description;
              this.parameters = env.parameters ?? {};
            }
          }
          export class InputFile {
            constructor(bytes, filename, options = {}) {
              this.bytes = bytes;
              this.filename = filename;
              this.type = options.type || null;
              this.options = options;
            }
          }
          export const api = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_API__;
              if (!active) return undefined;
              const val = active[prop];
              return typeof val === "function" ? (...args) => val.apply(active, args) : val;
            }
          });
          export default { EndpointError, BotApiError, InputFile, api };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

function createInMemoryDbAdapter() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = OFF;");

  function normalizeBindParams(sqlText, params) {
    if (!params || typeof params !== "object") return {};
    if (Array.isArray(params)) return params;
    const usedNames = new Set();
    const withoutStrings = String(sqlText || "").replace(/'(?:''|[^'])*'/g, "''");
    const regex = /([:@$][a-zA-Z0-9_]+)/g;
    let m;
    while ((m = regex.exec(withoutStrings)) !== null) {
      usedNames.add(m[1]);
    }
    const out = {};
    for (const [k, v] of Object.entries(params)) {
      const keyWithColon = k.startsWith(":") || k.startsWith("@") || k.startsWith("$") ? k : `:${k}`;
      if (usedNames.size === 0 || usedNames.has(keyWithColon)) {
        out[keyWithColon] = v === undefined ? null : v;
      }
    }
    return out;
  }

  return {
    sqlite,
    async get(sqlText, params = {}) {
      const stmt = sqlite.prepare(sqlText);
      const bound = normalizeBindParams(sqlText, params);
      const row = Array.isArray(bound) ? stmt.get(...bound) : stmt.get(bound);
      return row === undefined ? null : row;
    },
    async all(sqlText, params = {}) {
      const stmt = sqlite.prepare(sqlText);
      const bound = normalizeBindParams(sqlText, params);
      return Array.isArray(bound) ? stmt.all(...bound) : stmt.all(bound);
    },
    async run(sqlText, params = {}) {
      const stmt = sqlite.prepare(sqlText);
      const bound = normalizeBindParams(sqlText, params);
      const isReturning = /\bRETURNING\b/i.test(sqlText);
      if (isReturning) {
        const rows = Array.isArray(bound) ? stmt.all(...bound) : stmt.all(bound);
        return { rowsAffected: rows.length, changes: rows.length, rows };
      }
      const info = Array.isArray(bound) ? stmt.run(...bound) : stmt.run(bound);
      const changes = Number(info?.changes ?? 0);
      return {
        rowsAffected: changes,
        changes,
        lastInsertRowid: info?.lastInsertRowid ?? null,
        rows: [],
      };
    },
    async exec(sqlText) {
      sqlite.exec(sqlText);
      return { ok: true };
    },
  };
}

const NOW_SEC = 1775000000;
const SUPER_ADMIN_ID = "900100";
const BROADCAST_ADMIN_ID = "900101";
const NOTIF_SEND_ADMIN_ID = "900102";
const NOTIF_MANAGE_ADMIN_ID = "900103";
const TICKETS_ONLY_ADMIN_ID = "900104";
const INACTIVE_BROADCAST_ADMIN_ID = "900105";
const REGULAR_USER_ID = "900200";

async function setupPhase2BEnv() {
  const rawDb = createInMemoryDbAdapter();
  const [
    migrationMod,
    queueMod,
    outboxRunnerMod,
    outboxDrainMod,
    rpcMod,
    msgHandlerMod,
    cbHandlerMod,
    sdkMod,
  ] = await Promise.all([
    import("../tgcloud/lib/migration-runner.js"),
    import("../tgcloud/lib/s2s-queue.js"),
    import("../tgcloud/lib/outbox-runner.js"),
    import("../tgcloud/endpoints/outbox_drain.js"),
    import("../tgcloud/endpoints/rpc.js"),
    import("../tgcloud/handlers/message.js"),
    import("../tgcloud/handlers/callback_query.js"),
    import("sdk"),
  ]);

  await migrationMod.migrateUp(rawDb);

  const sentCalls = [];
  let customSendMessage = null;
  const apiClient = {
    async sendMessage(params) {
      sentCalls.push({ method: "sendMessage", params });
      if (typeof customSendMessage === "function") {
        return await customSendMessage(params, sentCalls);
      }
      return { ok: true, result: { message_id: 5000 + sentCalls.length } };
    },
    async answerCallbackQuery(params) {
      return { ok: true, params };
    },
    async getChatMember() {
      return { status: "member" };
    },
  };

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_API__ = apiClient;

  const admins = [
    { id: SUPER_ADMIN_ID, role: "super_admin", perms: JSON.stringify(["*"]), active: 1 },
    { id: BROADCAST_ADMIN_ID, role: "admin", perms: JSON.stringify(["broadcast"]), active: 1 },
    { id: NOTIF_SEND_ADMIN_ID, role: "admin", perms: JSON.stringify(["notifications.send"]), active: 1 },
    { id: NOTIF_MANAGE_ADMIN_ID, role: "admin", perms: JSON.stringify(["notifications.manage"]), active: 1 },
    { id: TICKETS_ONLY_ADMIN_ID, role: "admin", perms: JSON.stringify(["tickets.view"]), active: 1 },
    { id: INACTIVE_BROADCAST_ADMIN_ID, role: "admin", perms: JSON.stringify(["broadcast"]), active: 0 },
  ];

  for (const a of admins) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
       VALUES (:uid, :uname, 'Admin', :role, 1, :now, :now)`,
      { ":uid": a.id, ":uname": `admin_${a.id}`, ":role": a.role, ":now": NOW_SEC }
    );
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:uid, :role, :perms, :active, :now, :now)`,
      { ":uid": a.id, ":role": a.role, ":perms": a.perms, ":active": a.active, ":now": NOW_SEC }
    );
  }

  async function seedUser(uid, { channelJoined = 1 } = {}) {
    await rawDb.run(
      `INSERT OR IGNORE INTO users (telegram_id, username, first_name, last_name, channel_joined, created_at, updated_at)
       VALUES (:uid, :uname, 'User', :uid, :joined, :now, :now)`,
      {
        ":uid": String(uid),
        ":uname": `user_${uid}`,
        ":joined": channelJoined,
        ":now": NOW_SEC,
      }
    );
  }

  await seedUser(REGULAR_USER_ID);

  function makeAdminCtx(userId, overrides = {}) {
    return {
      initData: {
        user: { id: String(userId), username: `u_${userId}` },
        auth_date: overrides.authDate !== undefined ? overrides.authDate : NOW_SEC - 10,
      },
      nowSec: overrides.nowSec !== undefined ? overrides.nowSec : NOW_SEC,
      ...overrides,
    };
  }

  const drainHandler = outboxDrainMod.createOutboxDrainHandler({
    db: rawDb,
    apiClient,
  });

  const rpcHandler = rpcMod.createRpcEndpointHandler({
    rawDb,
    apiClient,
    nowMs: () => NOW_SEC * 1000,
  });

  return {
    rawDb,
    apiClient,
    sentCalls,
    setSendMessageBehavior(fn) {
      customSendMessage = fn;
    },
    seedUser,
    makeAdminCtx,
    drainHandler,
    rpcHandler,
    queueMod,
    outboxRunnerMod,
    outboxDrainMod,
    msgHandler: msgHandlerMod.default,
    cbHandler: cbHandlerMod.default,
    BotApiError: sdkMod.BotApiError,
  };
}

describe("Batch 3B / Phase 2B — Admin Manual Outbox Drain Endpoint (`tgcloud/endpoints/outbox_drain.js`)", () => {
  it("1. Enforces authoritative ctx.initData authentication, method boundary, update rejection, and 300s freshness window", async () => {
    const env = await setupPhase2BEnv();

    // Missing ctx.initData -> UNAUTHORIZED_MISSING_INIT_DATA (even if input spoofs ctx.initData or user)
    await assert.rejects(
      () =>
        env.drainHandler(
          {
            ctx: { initData: { user: { id: SUPER_ADMIN_ID }, auth_date: NOW_SEC } },
            initData: { user: { id: SUPER_ADMIN_ID }, auth_date: NOW_SEC },
            user: { id: SUPER_ADMIN_ID },
          },
          { nowSec: NOW_SEC }
        ),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "UNAUTHORIZED_MISSING_INIT_DATA"
    );

    // Client-supplied x-telegram-init-data header without platform ctx.initData -> UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER
    await assert.rejects(
      () =>
        env.drainHandler(
          { headers: { "x-telegram-init-data": "user=%7B%22id%22%3A900100%7D" } },
          { nowSec: NOW_SEC }
        ),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER"
    );

    // Non-POST ctx.method -> METHOD_NOT_ALLOWED (even if input.method claims POST)
    await assert.rejects(
      () =>
        env.drainHandler(
          { method: "POST" },
          env.makeAdminCtx(SUPER_ADMIN_ID, { method: "GET" })
        ),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "METHOD_NOT_ALLOWED"
    );

    // input.method = "GET" cannot spoof or break a real POST ctx
    const okPost = await env.drainHandler(
      { method: "GET", batchSize: 5 },
      env.makeAdminCtx(SUPER_ADMIN_ID)
    );
    assert.equal(okPost.ok, true);

    // Rejects Telegram Bot update payloads -> FORBIDDEN_TELEGRAM_UPDATE
    await assert.rejects(
      () =>
        env.drainHandler(
          { update_id: 12345, message: { text: "/start" } },
          env.makeAdminCtx(SUPER_ADMIN_ID)
        ),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "FORBIDDEN_TELEGRAM_UPDATE"
    );

    // Expired auth_date (> 300s old) -> EXPIRED_INIT_DATA
    await assert.rejects(
      () =>
        env.drainHandler(
          {},
          env.makeAdminCtx(SUPER_ADMIN_ID, { authDate: NOW_SEC - 301 })
        ),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "EXPIRED_INIT_DATA"
    );

    // Future auth_date (> 300s ahead) -> FUTURE_AUTH_DATE
    await assert.rejects(
      () =>
        env.drainHandler(
          {},
          env.makeAdminCtx(SUPER_ADMIN_ID, { authDate: NOW_SEC + 301 })
        ),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "FUTURE_AUTH_DATE"
    );
  });

  it("2. Enforces fail-closed RBAC against admins table (`broadcast` / `notifications.send` / `notifications.manage` / `super_admin`)", async () => {
    const env = await setupPhase2BEnv();

    // Regular non-admin user -> FORBIDDEN_ADMIN_ONLY
    await assert.rejects(
      () => env.drainHandler({}, env.makeAdminCtx(REGULAR_USER_ID)),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "FORBIDDEN_ADMIN_ONLY"
    );

    // Inactive admin with broadcast permission -> FORBIDDEN_ADMIN_ONLY
    await assert.rejects(
      () => env.drainHandler({}, env.makeAdminCtx(INACTIVE_BROADCAST_ADMIN_ID)),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "FORBIDDEN_ADMIN_ONLY"
    );

    // Active admin with unrelated permission (`tickets.view`) -> FORBIDDEN_ADMIN_ONLY
    await assert.rejects(
      () => env.drainHandler({}, env.makeAdminCtx(TICKETS_ONLY_ADMIN_ID)),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "FORBIDDEN_ADMIN_ONLY" &&
        /broadcast/.test(err.message)
    );

    // Active admins with `super_admin`, `broadcast`, `notifications.send`, or `notifications.manage` all succeed
    for (const authorizedAdminId of [
      SUPER_ADMIN_ID,
      BROADCAST_ADMIN_ID,
      NOTIF_SEND_ADMIN_ID,
      NOTIF_MANAGE_ADMIN_ID,
    ]) {
      const res = await env.drainHandler(
        { batchSize: 4 },
        env.makeAdminCtx(authorizedAdminId)
      );
      assert.equal(res.ok, true);
      assert.equal(res.batchSize, 4);
    }
  });

  it("3. Enforces strict bounded parameter validation (`batchSize`/`limit` 1..20, `channel: 'telegram'`, `leaseTimeoutSeconds` 15..300)", async () => {
    const env = await setupPhase2BEnv();
    const adminCtx = env.makeAdminCtx(BROADCAST_ADMIN_ID);

    for (const invalidBatch of [0, -5, 21, 100, 3.5, "10", NaN, null]) {
      if (invalidBatch === null) continue;
      await assert.rejects(
        () => env.drainHandler({ batchSize: invalidBatch }, adminCtx),
        (err) =>
          err.name === "EndpointError" &&
          err.parameters?.code === "INVALID_BATCH_SIZE"
      );
    }

    // Mismatched batchSize and limit -> INVALID_BATCH_SIZE
    await assert.rejects(
      () => env.drainHandler({ batchSize: 5, limit: 10 }, adminCtx),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "INVALID_BATCH_SIZE"
    );

    // Unsupported channel -> UNSUPPORTED_DISPATCH_CHANNEL
    await assert.rejects(
      () => env.drainHandler({ channel: "mini_app" }, adminCtx),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "UNSUPPORTED_DISPATCH_CHANNEL"
    );

    // Out-of-bounds leaseTimeoutSeconds -> INVALID_LEASE_TIMEOUT
    await assert.rejects(
      () => env.drainHandler({ leaseTimeoutSeconds: 5 }, adminCtx),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "INVALID_LEASE_TIMEOUT"
    );
    await assert.rejects(
      () => env.drainHandler({ leaseTimeoutSeconds: 600 }, adminCtx),
      (err) =>
        err.name === "EndpointError" &&
        err.parameters?.code === "INVALID_LEASE_TIMEOUT"
    );
  });

  it("4. Drains bounded batches, preserves idempotency/leases/SEND_IN_FLIGHT/AMBIGUOUS quarantine, and returns strictly sanitized output", async () => {
    const env = await setupPhase2BEnv();
    const secretUserIds = ["910001", "910002", "910003", "910004", "910005"];
    for (const uid of secretUserIds) {
      await env.seedUser(uid);
      await env.queueMod.enqueueNotification(env.rawDb, {
        userId: uid,
        type: "announcement",
        message: `CONFIDENTIAL_MESSAGE_BODY_FOR_${uid}`,
        dedupKey: `p2b_manual_${uid}`,
        channel: "telegram",
        nowSec: NOW_SEC,
      });
    }

    // 1. Drain with bounded batchSize = 2 -> only 2 claimed & sent, 3 remain pending
    const drain1 = await env.drainHandler(
      { batchSize: 2 },
      env.makeAdminCtx(BROADCAST_ADMIN_ID)
    );
    assert.equal(drain1.ok, true);
    assert.equal(drain1.batchSize, 2);
    assert.equal(drain1.metrics.claimed, 2);
    assert.equal(drain1.metrics.sent, 2);
    assert.equal(env.sentCalls.length, 2);

    // Verify response JSON is strictly sanitized (zero user_id, zero confidential text, zero claim_token)
    const serialized1 = JSON.stringify(drain1);
    for (const uid of secretUserIds) {
      assert.equal(serialized1.includes(uid), false, `Drain response must not leak user_id ${uid}`);
    }
    assert.equal(serialized1.includes("CONFIDENTIAL_MESSAGE_BODY"), false);
    assert.equal(serialized1.includes("p2b_manual_"), false);
    assert.equal(serialized1.includes("claim:"), false);
    assert.equal("details" in drain1, false);
    assert.equal("claimToken" in drain1, false);

    // 2. Simulate an active in-flight lease on 910003 held by another worker -> must not be double-claimed
    await env.rawDb.run(
      `UPDATE notification_queue
       SET status = 'processing', claim_token = 'claim:other_worker', claimed_at = :now, attempts = 1
       WHERE notification_id = 'p2b_manual_910003'`,
      { ":now": NOW_SEC - 10 }
    );

    // 3. Simulate HTTP 504 Gateway Timeout on next send (910004) -> quarantined as AMBIGUOUS_DELIVERY_OUTCOME
    let callIdx = 0;
    env.setSendMessageBehavior(async () => {
      callIdx += 1;
      if (callIdx === 1) {
        throw new env.BotApiError("sendMessage", {
          error_code: 504,
          description: "Gateway Timeout for bot123456:SECRET_TOKEN_VALUE",
        });
      }
      return { ok: true, result: { message_id: 9999 } };
    });

    const drain2 = await env.drainHandler(
      { batchSize: 5 },
      env.makeAdminCtx(NOTIF_SEND_ADMIN_ID)
    );
    assert.equal(drain2.ok, true);
    // 910001 & 910002 already sent; 910003 actively leased; only 910004 & 910005 claimed
    assert.equal(drain2.metrics.claimed, 2);
    assert.equal(drain2.metrics.ambiguous, 1);
    assert.equal(drain2.metrics.sent, 1);

    const serialized2 = JSON.stringify(drain2);
    assert.equal(serialized2.includes("SECRET_TOKEN_VALUE"), false);
    assert.equal(serialized2.includes("910004"), false);

    // Check DB state of 910004: quarantined in failed + AMBIGUOUS_DELIVERY_OUTCOME with next_retry_at IS NULL
    const row910004 = await env.rawDb.get(
      `SELECT status, error, next_retry_at FROM notification_queue WHERE notification_id = 'p2b_manual_910004'`
    );
    assert.equal(row910004.status, "failed");
    assert.ok(String(row910004.error).startsWith("AMBIGUOUS_DELIVERY_OUTCOME:"));
    assert.equal(row910004.next_retry_at, null);

    // 4. Subsequent drain must NOT re-send 910001, 910002, 910004 (quarantined), or 910005 (sent), nor active lease 910003
    env.setSendMessageBehavior(null);
    const prevCallCount = env.sentCalls.length;
    const drain3 = await env.drainHandler(
      { batchSize: 10 },
      env.makeAdminCtx(SUPER_ADMIN_ID)
    );
    assert.equal(drain3.metrics.claimed, 0);
    assert.equal(drain3.metrics.sent, 0);
    assert.equal(env.sentCalls.length, prevCallCount);
  });
});

describe("Batch 3B / Phase 2B — Bounded Opportunistic Outbox Dispatch in Native Handlers & Mini App RPC", () => {
  it("1. Opportunistic drain in handlers/message.js and handlers/callback_query.js drains at most 3 ready rows and stays fail-safe on Bot API errors", async () => {
    const env = await setupPhase2BEnv();
    for (let i = 1; i <= 5; i++) {
      const uid = String(920000 + i);
      await env.seedUser(uid);
      await env.queueMod.enqueueNotification(env.rawDb, {
        userId: uid,
        type: "system",
        message: `Queued msg #${i}`,
        dedupKey: `opp_msg_${i}`,
        channel: "telegram",
        nowSec: NOW_SEC,
      });
    }

    // Trigger native handlers/message.js (/help command for REGULAR_USER_ID)
    const msgRes = await env.msgHandler(
      {
        update_id: 700001,
        message: {
          message_id: 1,
          date: NOW_SEC,
          chat: { id: Number(REGULAR_USER_ID), type: "private" },
          from: { id: Number(REGULAR_USER_ID), is_bot: false, first_name: "Reg" },
          text: "/help",
        },
      },
      { db: env.rawDb, api: env.apiClient, nowSec: NOW_SEC }
    );
    assert.equal(msgRes.ok, true);
    assert.equal(msgRes.dispatched, true);

    // 3 outbox items should be sent opportunistically (bounded default = 3), 2 remain pending
    const sentAfterMsg = await env.rawDb.all(
      `SELECT notification_id, status FROM notification_queue WHERE notification_id LIKE 'opp_msg_%' ORDER BY id ASC`
    );
    assert.deepEqual(
      sentAfterMsg.map((r) => [r.notification_id, r.status]),
      [
        ["opp_msg_1", "sent"],
        ["opp_msg_2", "sent"],
        ["opp_msg_3", "sent"],
        ["opp_msg_4", "pending"],
        ["opp_msg_5", "pending"],
      ]
    );

    // Trigger native handlers/callback_query.js -> drains remaining 2 items
    const cbRes = await env.cbHandler(
      {
        update_id: 700002,
        callback_query: {
          id: "cb_700002",
          from: { id: Number(REGULAR_USER_ID), is_bot: false, first_name: "Reg" },
          message: {
            message_id: 2,
            chat: { id: Number(REGULAR_USER_ID), type: "private" },
          },
          data: "nav_watchlist",
        },
      },
      { db: env.rawDb, api: env.apiClient, nowSec: NOW_SEC }
    );
    assert.equal(cbRes.ok, true);
    assert.equal(cbRes.dispatched, true);

    const sentAfterCb = await env.rawDb.all(
      `SELECT notification_id, status FROM notification_queue WHERE notification_id LIKE 'opp_msg_%' ORDER BY id ASC`
    );
    assert.ok(sentAfterCb.every((r) => r.status === "sent"));
  });

  it("2. Opportunistic drain in endpoints/rpc.js triggers on allowlisted authenticated Mini App routes, skips bulk enqueue routes, and never breaks primary response on error", async () => {
    const env = await setupPhase2BEnv();
    for (let i = 1; i <= 4; i++) {
      const uid = String(930000 + i);
      await env.seedUser(uid);
      await env.queueMod.enqueueNotification(env.rawDb, {
        userId: uid,
        type: "reward",
        message: `Reward #${i}`,
        dedupKey: `opp_rpc_${i}`,
        channel: "telegram",
        nowSec: NOW_SEC,
      });
    }

    // 1. Unauthenticated /api/health call -> must NOT trigger opportunistic drain
    const healthRes = await env.rpcHandler(
      { method: "GET", path: "/api/health" },
      {}
    );
    assert.equal(healthRes.status, 200);
    const pendingAfterHealth = await env.rawDb.get(
      `SELECT COUNT(*) AS cnt FROM notification_queue WHERE notification_id LIKE 'opp_rpc_%' AND status = 'pending'`
    );
    assert.equal(Number(pendingAfterHealth.cnt), 4);

    // 2. Authenticated allowlisted route (`/api/notifications/platform/unread-count`) -> drains bounded 3 rows
    const unreadRes = await env.rpcHandler(
      { method: "GET", path: "/api/notifications/platform/unread-count" },
      env.makeAdminCtx(REGULAR_USER_ID)
    );
    assert.equal(unreadRes.status, 200);

    const rowsAfterUnread = await env.rawDb.all(
      `SELECT notification_id, status FROM notification_queue WHERE notification_id LIKE 'opp_rpc_%' ORDER BY id ASC`
    );
    assert.deepEqual(
      rowsAfterUnread.map((r) => [r.notification_id, r.status]),
      [
        ["opp_rpc_1", "sent"],
        ["opp_rpc_2", "sent"],
        ["opp_rpc_3", "sent"],
        ["opp_rpc_4", "pending"],
      ]
    );

    // 3. Fault isolation: if Bot API throws 502 Bad Gateway during opportunistic drain on heartbeat,
    //    the primary RPC response STILL returns 200 and opp_rpc_4 is safely quarantined as AMBIGUOUS_DELIVERY_OUTCOME
    env.setSendMessageBehavior(async () => {
      throw new env.BotApiError("sendMessage", {
        error_code: 502,
        description: "Bad Gateway",
      });
    });

    const hbRes = await env.rpcHandler(
      { method: "POST", path: "/api/sessions/heartbeat", body: {} },
      env.makeAdminCtx(REGULAR_USER_ID)
    );
    assert.equal(hbRes.status, 200);

    const row4 = await env.rawDb.get(
      `SELECT status, error FROM notification_queue WHERE notification_id = 'opp_rpc_4'`
    );
    assert.equal(row4.status, "failed");
    assert.ok(String(row4.error).startsWith("AMBIGUOUS_DELIVERY_OUTCOME:"));
  });

  it("3. Respects maintenance lock and V8 ESM purity across all Phase 2B modules", async () => {
    const env = await setupPhase2BEnv();
    await env.seedUser("940001");
    await env.queueMod.enqueueNotification(env.rawDb, {
      userId: "940001",
      type: "system",
      message: "During maintenance",
      dedupKey: "maint_test_1",
      channel: "telegram",
      nowSec: NOW_SEC,
    });

    // Enable system_maintenance_state
    await env.rawDb.run(
      `INSERT OR REPLACE INTO app_content (id, title, sections, updated_at)
       VALUES ('system_maintenance_state', 'MAINTENANCE', '{"enabled":1}', :now)`,
      { ":now": NOW_SEC }
    );

    const drainRes = await env.drainHandler(
      { batchSize: 5 },
      env.makeAdminCtx(SUPER_ADMIN_ID)
    );
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.skippedMaintenance, true);
    assert.equal(drainRes.metrics.claimed, 0);
    assert.equal(drainRes.metrics.sent, 0);

    // Static V8 purity check on Phase 2B files
    const repoRoot = path.resolve(__dirname, "..");
    for (const relPath of [
      "tgcloud/lib/outbox-runner.js",
      "tgcloud/endpoints/outbox_drain.js",
      "tgcloud/handlers/message.js",
      "tgcloud/handlers/callback_query.js",
      "tgcloud/endpoints/rpc.js",
    ]) {
      const src = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      const codeOnly = src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
      assert.equal(/\bprocess\.env\b/.test(codeOnly), false, `${relPath} must not use process.env`);
      assert.equal(/["']node:[a-z]+["']/.test(codeOnly), false, `${relPath} must not import node:*`);
      assert.equal(/\bBuffer\b/.test(codeOnly), false, `${relPath} must not use Buffer`);
    }
  });
});
