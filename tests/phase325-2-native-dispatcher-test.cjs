"use strict";

/**
 * Phase 3.2.5-2 — Native Telegram Bot Handlers & Dispatcher Test Suite
 *
 * Clearly separated into:
 * - Part A: Mock SDK DB & API Unit Tests (fencing, rowsAffected validation,
 *   ambiguous vs deterministic Telegram API errors, stale claim token guards)
 * - Part B: Real SQLite Engine Integration Tests (`node:sqlite` DatabaseSync
 *   with full `migrateUp` from `tgcloud/lib/migration-runner.js` and real
 *   `tgcloud/handlers/message.js` + `tgcloud/handlers/callback_query.js`)
 * - Part C: Static V8 Runtime Compatibility Audit (`tgcloud/lib/bot-dispatcher.js`,
 *   `tgcloud/handlers/message.js`, `tgcloud/handlers/callback_query.js`)
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

// Register virtual `sdk/db` and `sdk/api` hooks BEFORE importing ESM native modules
mod.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "sdk/db" ||
      specifier === "sdk/api" ||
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
              return (params = {}) => {
                const active = globalThis.__TEST_SDK_API__;
                if (!active || typeof active[prop] !== "function") {
                  throw new Error("Virtual sdk/api." + String(prop) + " is not configured");
                }
                return active[prop](params);
              };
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
    return nextLoad(url, context);
  },
});

/**
 * Helper to bind `:named` SQLite parameters in `node:sqlite` DatabaseSync.
 */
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
    sqliteDb,
    async run(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      const res = stmt.run(bound);
      return {
        rowsAffected: Number(res.changes ?? 0),
        lastInsertRowid: Number(res.lastInsertRowid ?? 0),
      };
    },
    async get(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      const row = stmt.get(bound);
      return row ? { ...row } : null;
    },
    async all(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      const rows = stmt.all(bound);
      return rows.map((r) => ({ ...r }));
    },
  };
}

function createApiRecorder(overrides = {}) {
  const calls = [];
  const api = {
    calls,
    async sendMessage(params) {
      calls.push({ method: "sendMessage", params });
      if (overrides.sendMessage) {
        return overrides.sendMessage(params, calls);
      }
      return { message_id: calls.length, chat: { id: params.chat_id } };
    },
    async answerCallbackQuery(params) {
      calls.push({ method: "answerCallbackQuery", params });
      if (overrides.answerCallbackQuery) {
        return overrides.answerCallbackQuery(params, calls);
      }
      return true;
    },
    async getChatMember(params) {
      calls.push({ method: "getChatMember", params });
      if (overrides.getChatMember) {
        return overrides.getChatMember(params, calls);
      }
      return { status: "member", user: { id: params.user_id } };
    },
    async editMessageReplyMarkup(params) {
      calls.push({ method: "editMessageReplyMarkup", params });
      if (overrides.editMessageReplyMarkup) {
        return overrides.editMessageReplyMarkup(params, calls);
      }
      return true;
    },
  };
  return api;
}

describe("Phase 3.2.5-2 — Part A: Mock SDK Unit Tests (Fencing, Claims, Error Classification)", () => {
  it("A1. Validates rowsAffected strictly — rejects missing/undefined/null/non-1 rowsAffected without executing side effects", async () => {
    const { dispatchTelegramUpdate, hasVerifiedSingleRowAffected } =
      await import("../tgcloud/lib/bot-dispatcher.js");

    assert.deepEqual(hasVerifiedSingleRowAffected(null), {
      verified: false,
      count: null,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({}), {
      verified: false,
      count: null,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({ rowsAffected: undefined }), {
      verified: false,
      count: null,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({ rowsAffected: null }), {
      verified: false,
      count: null,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({ changes: 1 }), {
      verified: false,
      count: null,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({ rowsAffected: 0 }), {
      verified: true,
      count: 0,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({ rowsAffected: 2 }), {
      verified: true,
      count: 2,
    });
    assert.deepEqual(hasVerifiedSingleRowAffected({ rowsAffected: 1 }), {
      verified: true,
      count: 1,
    });

    const api = createApiRecorder();
    // Mock DB that returns {} without rowsAffected on claim
    const mockDb = {
      async run() {
        return {}; // Broken driver response without rowsAffected
      },
      async get() {
        return {
          update_id: 9001,
          status: "pending",
          claim_token: null,
          claimed_at: null,
          attempts: 0,
          error: null,
        };
      },
    };

    const res = await dispatchTelegramUpdate(
      {
        update_id: 9001,
        message: {
          message_id: 1,
          from: { id: 123456, is_bot: false, first_name: "Ali" },
          chat: { id: 123456, type: "private" },
          text: "/help",
        },
      },
      {},
      { db: mockDb, api, expectedType: "message", nowSec: 1700000000 }
    );

    assert.equal(res.ok, false);
    assert.equal(res.dispatched, false);
    assert.equal(res.code, "UNVERIFIED_ROWS_AFFECTED");
    assert.equal(api.calls.length, 0);
  });

  it("A2. Generates cryptographic 128-bit hex claim_token via Web Crypto getRandomValues and sanitizes tokens from error logs", async () => {
    const {
      generateClaimToken,
      sanitizeErrorMessage,
      isAmbiguousTelegramError,
    } = await import("../tgcloud/lib/bot-dispatcher.js");
    const { BotApiError } = await import("sdk/api");

    const t1 = generateClaimToken(1700000000);
    const t2 = generateClaimToken(1700000000);
    assert.match(t1, /^claim:1700000000:[0-9a-f]{32}$/);
    assert.match(t2, /^claim:1700000000:[0-9a-f]{32}$/);
    assert.notEqual(t1, t2);

    const rawErr = new Error(
      "Request failed for https://api.telegram.org/bot12345678:AAH_secretTokenValue_1234567890/sendMessage with Bearer supersecret123456"
    );
    const sanitized = sanitizeErrorMessage(rawErr);
    assert.ok(!sanitized.includes("AAH_secretTokenValue"));
    assert.ok(!sanitized.includes("supersecret123456"));
    assert.ok(sanitized.includes("bot[REDACTED]"));
    assert.ok(sanitized.includes("Bearer [REDACTED]"));

    const deterministic = new BotApiError("sendMessage", {
      error_code: 400,
      description: "Bad Request: chat not found",
    });
    assert.equal(isAmbiguousTelegramError(deterministic), false);

    const ambiguous504 = new BotApiError("sendMessage", {
      error_code: 504,
      description: "Gateway Timeout",
    });
    assert.equal(isAmbiguousTelegramError(ambiguous504), true);

    const ambiguousNet = new Error(
      "fetch failed: socket hang up after request sent"
    );
    assert.equal(isAmbiguousTelegramError(ambiguousNet), true);
  });
});

describe("Phase 3.2.5-2 — Part B: Real SQLite (`node:sqlite`) & Native Handlers Integration Tests", () => {
  async function setupRealEnvironment(apiOverrides = {}) {
    const sqlite = new DatabaseSync(":memory:");
    const dbAdapter = createSqliteSdkAdapter(sqlite);
    const apiAdapter = createApiRecorder(apiOverrides);

    globalThis.__TEST_SDK_DB__ = dbAdapter;
    globalThis.__TEST_SDK_API__ = apiAdapter;

    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(dbAdapter);

    const dispatcherMod = await import("../tgcloud/lib/bot-dispatcher.js");
    const messageHandlerMod = await import("../tgcloud/handlers/message.js");
    const callbackHandlerMod = await import(
      "../tgcloud/handlers/callback_query.js"
    );

    return {
      sqlite,
      dbAdapter,
      apiAdapter,
      ...dispatcherMod,
      messageHandler: messageHandlerMod.default,
      callbackHandler: callbackHandlerMod.default,
    };
  }

  it("B1. Scenario 1 & 2 & 3: Persists new update, claims atomically with claim_token & claimed_at, completes, and blocks duplicate completed update", async () => {
    const env = await setupRealEnvironment();

    const updatePayload = {
      update_id: 100001,
      message: {
        message_id: 50,
        from: {
          id: 777001,
          is_bot: false,
          first_name: "Amir",
          username: "amirbtc",
        },
        chat: { id: 777001, type: "private" },
        text: "/help",
      },
    };

    const first = await env.messageHandler(updatePayload, {});
    assert.equal(first.ok, true);
    assert.equal(first.dispatched, true);
    assert.equal(first.status, "completed");
    assert.equal(first.updateId, 100001);
    assert.match(first.claimToken, /^claim:\d+:[0-9a-f]{32}$/);
    assert.equal(env.apiAdapter.calls.length, 1);
    assert.equal(env.apiAdapter.calls[0].method, "sendMessage");

    const row = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = :uid`,
      { uid: 100001 }
    );
    assert.equal(row.status, "completed");
    assert.equal(row.update_type, "message");
    assert.equal(row.user_id, "777001");
    assert.equal(row.attempts, 1);
    assert.equal(row.claim_token, null);
    assert.ok(Number.isInteger(row.updated_at) && row.updated_at > 0);

    // Duplicate delivery of the same update_id
    const second = await env.messageHandler(updatePayload, {});
    assert.equal(second.ok, true);
    assert.equal(second.dispatched, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.status, "completed");
    // Must NOT send a second Telegram message
    assert.equal(env.apiAdapter.calls.length, 1);
  });

  it("B2. Scenario 4: Two concurrent claims on the same update_id — exactly one worker claims and dispatches", async () => {
    const env = await setupRealEnvironment();

    const payload = {
      update_id: 100002,
      message: {
        message_id: 51,
        from: { id: 777002, is_bot: false, first_name: "Sara" },
        chat: { id: 777002, type: "private" },
        text: "/help",
      },
    };

    const [r1, r2] = await Promise.all([
      env.dispatchTelegramUpdate(
        payload,
        {},
        {
          db: env.dbAdapter,
          api: env.apiAdapter,
          expectedType: "message",
          nowSec: 1710000000,
        }
      ),
      env.dispatchTelegramUpdate(
        payload,
        {},
        {
          db: env.dbAdapter,
          api: env.apiAdapter,
          expectedType: "message",
          nowSec: 1710000000,
        }
      ),
    ]);

    const winners = [r1, r2].filter((r) => r.dispatched === true);
    const losers = [r1, r2].filter((r) => r.dispatched === false);

    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(env.apiAdapter.calls.length, 1);
  });

  it("B3. Scenario 6, 7 & 8: Lease expiration recovery, pre-send stale-worker fencing, and post-send old claim_token rejection", async () => {
    const env = await setupRealEnvironment();

    const payload = {
      update_id: 100003,
      message: {
        message_id: 52,
        from: { id: 777003, is_bot: false, first_name: "Reza" },
        chat: { id: 777003, type: "private" },
        text: "/start",
      },
    };

    // 1. Pre-send stale worker fencing: Worker A claims at t=1000, then `onAfterClaim` simulates lease expiration & Worker B reclaiming at t=1305
    const stalePreSend = await env.dispatchTelegramUpdate(
      payload,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 1000,
        leaseTimeoutSeconds: 300,
        async onAfterClaim() {
          await env.dbAdapter.run(
            `UPDATE telegram_updates SET claim_token = 'claim:1305:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', claimed_at = 1305, attempts = 2 WHERE update_id = 100003`
          );
        },
      }
    );

    assert.equal(stalePreSend.ok, false);
    assert.equal(stalePreSend.dispatched, false);
    assert.equal(stalePreSend.code, "STALE_WORKER_ABORTED_BEFORE_SEND");
    // Crucial: Worker A must NOT have called sendMessage!
    assert.equal(env.apiAdapter.calls.length, 0);

    // 2. Post-send old claim_token rejection: Worker B reclaims at t=1650, sends message, but before completion Worker C reclaims at t=1700
    const stalePostSend = await env.dispatchTelegramUpdate(
      payload,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 1650,
        leaseTimeoutSeconds: 300,
        async onBeforeComplete() {
          await env.dbAdapter.run(
            `UPDATE telegram_updates SET claim_token = 'claim:1700:cccccccccccccccccccccccccccccccc', claimed_at = 1700, attempts = 3 WHERE update_id = 100003`
          );
        },
      }
    );
    assert.equal(stalePostSend.ok, false);
    assert.equal(stalePostSend.completionFencedOut, true);
    assert.equal(stalePostSend.code, "STALE_CLAIM_TOKEN_REJECTED");

    // Verify the row is still owned by Worker C ('claim:1700:cccccccccccccccccccccccccccccccc') and NOT marked completed by Worker B
    const rowAfterB = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100003`
    );
    assert.equal(rowAfterB.status, "processing");
    assert.equal(
      rowAfterB.claim_token,
      "claim:1700:cccccccccccccccccccccccccccccccc"
    );

    // 3. Recovery of expired processing update after lease timeout (t=2005 > 1700 + 300)
    const recovered = await env.dispatchTelegramUpdate(
      payload,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 2005,
        leaseTimeoutSeconds: 300,
      }
    );
    assert.equal(recovered.ok, true);
    assert.equal(recovered.dispatched, true);
    assert.equal(recovered.status, "completed");

    const finalRow = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100003`
    );
    assert.equal(finalRow.status, "completed");
    assert.equal(finalRow.attempts, 4);
  });

  it("B4. Scenario 9: Distinguishes deterministic Telegram API errors (retryable) vs ambiguous post-dispatch errors (quarantined)", async () => {
    const { BotApiError } = await import("sdk/api");
    let mode = "deterministic_400";

    const env = await setupRealEnvironment({
      async sendMessage() {
        if (mode === "deterministic_400") {
          throw new BotApiError("sendMessage", {
            error_code: 400,
            description:
              "Bad Request: chat not found for https://api.telegram.org/bot999999:SECRET_BOT_TOKEN_XYZ/sendMessage",
          });
        }
        if (mode === "ambiguous_504") {
          throw new BotApiError("sendMessage", {
            error_code: 504,
            description: "Gateway Timeout",
          });
        }
        return { message_id: 99 };
      },
    });

    // 1. Deterministic 400 error -> status = 'failed' with TELEGRAM_API_ERROR: prefix, sanitized token, and retryable
    const updateDet = {
      update_id: 100004,
      message: {
        message_id: 60,
        from: { id: 777004, is_bot: false, first_name: "Mina" },
        chat: { id: 777004, type: "private" },
        text: "/help",
      },
    };

    const r1 = await env.messageHandler(updateDet, {});
    assert.equal(r1.ok, false);
    assert.equal(r1.status, "failed");
    assert.equal(r1.failureCategory, "TELEGRAM_API_REJECTED");

    const row1 = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100004`
    );
    assert.equal(row1.status, "failed");
    assert.ok(row1.error.startsWith("TELEGRAM_API_ERROR:"));
    assert.ok(!row1.error.includes("SECRET_BOT_TOKEN_XYZ"));

    // Retry succeeds when API recovers
    mode = "ok";
    const r1Retry = await env.messageHandler(updateDet, {});
    assert.equal(r1Retry.ok, true);
    assert.equal(r1Retry.dispatched, true);
    assert.equal(r1Retry.status, "completed");

    // 2. Ambiguous 504 Gateway Timeout -> status = 'failed' with AMBIGUOUS_TELEGRAM_DELIVERY: prefix, quarantined from auto-duplicate send
    mode = "ambiguous_504";
    const updateAmb = {
      update_id: 100005,
      message: {
        message_id: 61,
        from: { id: 777005, is_bot: false, first_name: "Nima" },
        chat: { id: 777005, type: "private" },
        text: "/help",
      },
    };

    const rAmb = await env.messageHandler(updateAmb, {});
    assert.equal(rAmb.ok, false);
    assert.equal(rAmb.ambiguousDelivery, true);
    assert.equal(rAmb.failureCategory, "TELEGRAM_API_AMBIGUOUS");

    // Redelivery of ambiguous update is quarantined so user does not get spammed with duplicate messages
    mode = "ok";
    const callCountBefore = env.apiAdapter.calls.length;
    const rAmbRetry = await env.messageHandler(updateAmb, {});
    assert.equal(rAmbRetry.ok, true);
    assert.equal(rAmbRetry.dispatched, false);
    assert.equal(rAmbRetry.quarantined, true);
    assert.equal(env.apiAdapter.calls.length, callCountBefore);
  });

  it("B5. Scenario 10: SQLite failure during business logic marks update failed (`DB_ERROR:`) and succeeds on retry", async () => {
    const env = await setupRealEnvironment();

    const payload = {
      update_id: 100006,
      message: {
        message_id: 70,
        from: { id: 777006, is_bot: false, first_name: "Kian" },
        chat: { id: 777006, type: "private" },
        text: "/start",
      },
    };

    let failUsersTableOnce = true;
    const origRun = env.dbAdapter.run.bind(env.dbAdapter);
    const flakyDb = {
      ...env.dbAdapter,
      async run(sql, params) {
        if (failUsersTableOnce && sql.includes("INSERT INTO users")) {
          failUsersTableOnce = false;
          throw new Error("SQLITE_BUSY: database is locked on users table");
        }
        return origRun(sql, params);
      },
    };

    const failedAttempt = await env.dispatchTelegramUpdate(
      payload,
      {},
      {
        db: flakyDb,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 1720000000,
      }
    );

    assert.equal(failedAttempt.ok, false);
    assert.equal(failedAttempt.status, "failed");
    assert.equal(failedAttempt.failureCategory, "DB_ERROR");
    assert.equal(env.apiAdapter.calls.length, 0);

    const rowFailed = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100006`
    );
    assert.equal(rowFailed.status, "failed");
    assert.ok(rowFailed.error.startsWith("DB_ERROR:"));
    assert.equal(rowFailed.attempts, 1);

    // Subsequent retry succeeds
    const retryAttempt = await env.dispatchTelegramUpdate(
      payload,
      {},
      {
        db: flakyDb,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 1720000010,
      }
    );
    assert.equal(retryAttempt.ok, true);
    assert.equal(retryAttempt.dispatched, true);
    assert.equal(retryAttempt.status, "completed");

    const rowCompleted = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100006`
    );
    assert.equal(rowCompleted.status, "completed");
    assert.equal(rowCompleted.attempts, 2);
  });

  it("B6. Scenario 11: Preserves Phase 1/2 behavior for /start (joined/unjoined + referral anti-abuse), /help, and callback_query (check_join, nav_checkin, nav_watchlist)", async () => {
    let channelStatus = "left";
    const env = await setupRealEnvironment({
      async getChatMember(params) {
        return { status: channelStatus, user: { id: params.user_id } };
      },
    });

    // Seed inviter user 5001
    await env.messageHandler(
      {
        update_id: 200001,
        message: {
          message_id: 1,
          from: {
            id: 5001,
            is_bot: false,
            first_name: "Inviter",
            username: "inviter5001",
          },
          chat: { id: 5001, type: "private" },
          text: "/start",
        },
      },
      {
        requiredChannel: "@AmirBtcPro",
        webAppUrl: "https://t.me/AmirBtcBot/app",
      }
    );

    // New user 5002 joins via `/start ref_5001` while not yet in channel (`left`)
    const joinViaRef = await env.messageHandler(
      {
        update_id: 200002,
        message: {
          message_id: 2,
          from: {
            id: 5002,
            is_bot: false,
            first_name: "Invitee",
            username: "invitee5002",
          },
          chat: { id: 5002, type: "private" },
          text: "/start ref_5001",
        },
      },
      {
        requiredChannel: "@AmirBtcPro",
        webAppUrl: "https://t.me/AmirBtcBot/app",
      }
    );

    assert.equal(joinViaRef.ok, true);
    assert.equal(joinViaRef.result.referralAttributed, true);

    const referralRow = await env.dbAdapter.get(
      `SELECT inviter_id, invitee_id, status, source FROM referrals WHERE invitee_id = '5002'`
    );
    assert.ok(referralRow);
    assert.equal(referralRow.inviter_id, "5001");
    assert.equal(referralRow.invitee_id, "5002");
    assert.equal(referralRow.status, "pending");
    assert.equal(referralRow.source, "bot_start");

    // Verify welcome message had join-gate keyboard (`check_join`) since user 5002 has channel_joined = 0
    const lastSend = env.apiAdapter.calls.filter(
      (c) => c.method === "sendMessage"
    )[1];
    const flatButtons = lastSend.params.reply_markup.inline_keyboard.flat();
    assert.ok(flatButtons.some((b) => b.callback_data === "check_join"));

    // Verify self-referral (`/start ref_5003` by user 5003) is blocked
    const selfRef = await env.messageHandler(
      {
        update_id: 200003,
        message: {
          message_id: 3,
          from: { id: 5003, is_bot: false, first_name: "SelfRef" },
          chat: { id: 5003, type: "private" },
          text: "/start ref_5003",
        },
      },
      {}
    );
    assert.equal(selfRef.ok, true);
    assert.equal(selfRef.result.referralAttributed, false);

    // Test callback_query: `check_join` when user 5002 has now joined the channel
    channelStatus = "member";
    const cbJoin = await env.callbackHandler(
      {
        update_id: 200004,
        callback_query: {
          id: "cb_1",
          from: { id: 5002, is_bot: false, first_name: "Invitee" },
          message: { message_id: 10, chat: { id: 5002, type: "private" } },
          data: "check_join",
        },
      },
      {
        requiredChannel: "@AmirBtcPro",
        webAppUrl: "https://t.me/AmirBtcBot/app",
      }
    );
    assert.equal(cbJoin.ok, true);
    assert.equal(cbJoin.dispatched, true);
    assert.equal(cbJoin.result.channelJoined, true);

    const user5002AfterJoin = await env.dbAdapter.get(
      `SELECT channel_joined FROM users WHERE telegram_id = '5002'`
    );
    assert.equal(Number(user5002AfterJoin.channel_joined), 1);

    // Test callback_query: `nav_checkin` and `nav_watchlist`
    const cbCheckin = await env.callbackHandler(
      {
        update_id: 200005,
        callback_query: {
          id: "cb_2",
          from: { id: 5002, is_bot: false, first_name: "Invitee" },
          message: { message_id: 11, chat: { id: 5002, type: "private" } },
          data: "nav_checkin",
        },
      },
      { webAppUrl: "https://t.me/AmirBtcBot/app" }
    );
    assert.equal(cbCheckin.ok, true);

    const cbWatchlist = await env.callbackHandler(
      {
        update_id: 200006,
        callback_query: {
          id: "cb_3",
          from: { id: 5002, is_bot: false, first_name: "Invitee" },
          message: { message_id: 12, chat: { id: 5002, type: "private" } },
          data: "nav_watchlist",
        },
      },
      { webAppUrl: "https://t.me/AmirBtcBot/app" }
    );
    assert.equal(cbWatchlist.ok, true);
  });

  it("B7. Scenario 12: Prevents cross-user identity confusion, bot-sender spoofing, and handler update-type confusion", async () => {
    const env = await setupRealEnvironment();

    // 1. Attempt to spoof another user via top-level `user_id`, `telegram_id`, and `ctx.user`
    const spoofedPayload = {
      update_id: 300001,
      user_id: "999999",
      telegram_id: "999999",
      message: {
        message_id: 1,
        from: {
          id: 888001,
          is_bot: false,
          first_name: "RealSender",
          username: "realsender",
        },
        chat: { id: 888001, type: "private" },
        text: "/start",
      },
    };

    const res = await env.messageHandler(spoofedPayload, {
      user: { id: "999999" },
      user_id: "999999",
    });
    assert.equal(res.ok, true);

    // Must have recorded ONLY verified sender `888001`, NEVER `999999`
    const spoofedUserRow = await env.dbAdapter.get(
      `SELECT * FROM users WHERE telegram_id = '999999'`
    );
    const verifiedUserRow = await env.dbAdapter.get(
      `SELECT * FROM users WHERE telegram_id = '888001'`
    );
    assert.equal(spoofedUserRow, null);
    assert.ok(verifiedUserRow);
    assert.equal(verifiedUserRow.first_name, "RealSender");

    // 2. Rejects bot sender (`from.is_bot === true`)
    const botSenderRes = await env.messageHandler(
      {
        update_id: 300002,
        message: {
          message_id: 2,
          from: { id: 888002, is_bot: true, first_name: "EvilBot" },
          chat: { id: 888002, type: "private" },
          text: "/start",
        },
      },
      {}
    );
    assert.equal(botSenderRes.ok, false);
    assert.equal(botSenderRes.code, "BOT_SENDER_IGNORED");

    // 3. Rejects update-type confusion (passing a `callback_query` update to `handlers/message.js`)
    const confusedRes = await env.messageHandler(
      {
        update_id: 300003,
        callback_query: {
          id: "cb_confused",
          from: { id: 888001, is_bot: false, first_name: "RealSender" },
          data: "check_join",
        },
      },
      {}
    );
    assert.equal(confusedRes.ok, false);
    assert.equal(confusedRes.code, "HANDLER_TYPE_MISMATCH");
  });
});

describe("Phase 3.2.5-2 — Part C: Static V8 Runtime Compatibility Audit", () => {
  const filesToAudit = [
    "tgcloud/lib/bot-dispatcher.js",
    "tgcloud/handlers/message.js",
    "tgcloud/handlers/callback_query.js",
  ];

  it("C1. Contains zero Node.js built-ins, zero npm packages, zero process.env/Buffer/crypto.randomUUID, and valid .js relative imports", () => {
    for (const relPath of filesToAudit) {
      const fullPath = path.resolve(__dirname, "..", relPath);
      const source = fs.readFileSync(fullPath, "utf8");

      // Strip comments before checking tokens
      const codeOnly = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");

      assert.ok(
        !/\bnode:[a-z0-9_]+\b/i.test(codeOnly),
        `${relPath} must not import node:* built-ins`
      );
      assert.ok(
        !/\bprocess\.env\b/.test(codeOnly),
        `${relPath} must not reference process.env`
      );
      assert.ok(
        !/\bBuffer\b/.test(codeOnly),
        `${relPath} must not reference Node Buffer`
      );
      assert.ok(
        !/\brandomUUID\b/.test(codeOnly),
        `${relPath} must not call crypto.randomUUID (unsupported in Telegram V8 runtime)`
      );

      // Inspect all import specifiers
      const importRegex = /from\s+["']([^"']+)["']/g;
      let match;
      while ((match = importRegex.exec(codeOnly)) !== null) {
        const spec = match[1];
        const isSdk = spec === "sdk" || spec.startsWith("sdk/");
        const isRelativeJs =
          (spec.startsWith("./") || spec.startsWith("../")) &&
          spec.endsWith(".js");
        assert.ok(
          isSdk || isRelativeJs,
          `${relPath} has invalid V8 import specifier: ${spec}`
        );
      }
    }
  });
});
