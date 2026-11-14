"use strict";

/**
 * Phase 3.2.5-2 — Native Telegram Bot Handlers & Dispatcher Test Suite
 *
 * Clearly separated into:
 * - Part A: Mock SDK DB & API Unit Tests (fencing, rowsAffected validation,
 *   ambiguous vs deterministic Telegram API errors, stale claim token guards,
 *   expanded secret sanitization)
 * - Part B: Real SQLite Engine Integration Tests (`node:sqlite` DatabaseSync
 *   with full `migrateUp` from `tgcloud/lib/migration-runner.js` and real
 *   `tgcloud/handlers/message.js` + `tgcloud/handlers/callback_query.js`),
 *   including Phase 3.2.5-2P safeguards:
 *   - Lease and ownership fencing (pre-send lease expiry, SEND_IN_FLIGHT marker,
 *     post-send fencing, late Worker A resolution after sweep)
 *   - Referral idempotency via `created_by_update_id` across partial failures & retries
 *   - Membership verification DB write verification (`check_join`)
 *   - Method-aware Telegram API error classification (`429`, `5xx` with JSON,
 *     permanent vs transient `400/403`, benign no-ops)
 *   - Callback partial-side-effect tracking (`PARTIAL_SIDE_EFFECT`)
 *   - 429 cooldown parsing at verified SQLite offset 41 (`1..31536000`)
 *   - Conservative 2-step bounded sweep (`LIMIT 25`)
 *   - Authenticated private-chat `/admin_recover_update` & 3-write audit reconciliation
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
      async all() {
        return [];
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

  it("A2. Generates cryptographic 128-bit hex claim_token via Web Crypto getRandomValues and sanitizes tokens/secrets from error logs", async () => {
    const {
      generateClaimToken,
      sanitizeErrorMessage,
      isAmbiguousTelegramError,
      classifyTelegramApiError,
    } = await import("../tgcloud/lib/bot-dispatcher.js");
    const { BotApiError } = await import("sdk/api");

    const t1 = generateClaimToken(1700000000);
    const t2 = generateClaimToken(1700000000);
    assert.match(t1, /^claim:1700000000:[0-9a-f]{32}$/);
    assert.match(t2, /^claim:1700000000:[0-9a-f]{32}$/);
    assert.notEqual(t1, t2);

    const rawErr = new Error(
      "Request failed for https://api.telegram.org/bot12345678:AAH_secretTokenValue_1234567890/sendMessage " +
        "and app8755978320:AAEG_AppSecretToken_9876543210 with Bearer supersecret123456 " +
        "pat=github_pat_11AABBCCDD_1234567890abcdef ghp_1234567890abcdefghijklmnopqrstuv " +
        "bare=8755978320:AAH_BareTokenSecretValue_1234567890 api_key=my_secret_api_key_val"
    );
    const sanitized = sanitizeErrorMessage(rawErr);
    assert.ok(!sanitized.includes("AAH_secretTokenValue"));
    assert.ok(!sanitized.includes("AAEG_AppSecretToken"));
    assert.ok(!sanitized.includes("supersecret123456"));
    assert.ok(!sanitized.includes("github_pat_11AABBCCDD"));
    assert.ok(!sanitized.includes("ghp_1234567890"));
    assert.ok(!sanitized.includes("AAH_BareTokenSecretValue"));
    assert.ok(!sanitized.includes("my_secret_api_key_val"));
    assert.ok(sanitized.includes("bot[REDACTED]"));
    assert.ok(sanitized.includes("app[REDACTED]"));
    assert.ok(sanitized.includes("Bearer [REDACTED]"));
    assert.ok(sanitized.includes("[REDACTED_PAT]"));
    assert.ok(sanitized.includes("[REDACTED_TOKEN]"));
    assert.ok(sanitized.includes("api_key=[REDACTED]"));

    const deterministic = new BotApiError("sendMessage", {
      error_code: 400,
      description: "Bad Request: chat not found",
    });
    assert.equal(isAmbiguousTelegramError(deterministic), false);
    const detClassified = classifyTelegramApiError(
      deterministic,
      "sendMessage"
    );
    assert.equal(detClassified.failureCategory, "TELEGRAM_API_PERMANENT");
    assert.equal(detClassified.ambiguousDelivery, false);

    const ambiguous504 = new BotApiError("sendMessage", {
      error_code: 504,
      description: "Gateway Timeout",
    });
    assert.equal(isAmbiguousTelegramError(ambiguous504), true);

    const ambiguous500Json = new BotApiError("sendMessage", {
      error_code: 500,
      description: "Internal Server Error",
    });
    assert.equal(isAmbiguousTelegramError(ambiguous500Json), true);
    const c500 = classifyTelegramApiError(ambiguous500Json, "sendMessage");
    assert.equal(c500.ambiguousDelivery, true);
    assert.ok(
      c500.formattedError.startsWith(
        "AMBIGUOUS_TELEGRAM_DELIVERY:HTTP_5XX:sendMessage:500:"
      )
    );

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

  it("B3. Scenario 6, 7 & 8: Lease expiration recovery (pre-send), pre-send stale-worker fencing, and post-send old claim_token rejection", async () => {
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

    // 2. Post-send old claim_token rejection: Worker B reclaims at t=1650, sends message, but before completion Worker C holds a fresh pre-send processing lease at t=1700 (error = NULL, attempts = 2)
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
            `UPDATE telegram_updates SET claim_token = 'claim:1700:cccccccccccccccccccccccccccccccc', claimed_at = 1700, attempts = 2, error = NULL WHERE update_id = 100003`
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

    // 3. Recovery of expired pre-send processing update after lease timeout (t=2005 > 1700 + 300, error IS NULL, attempts < 3)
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
    assert.equal(finalRow.attempts, 3);
  });

  it("B4. Scenario 9: Distinguishes retryable transient Telegram API errors (`TELEGRAM_API_TRANSIENT:`), permanent user/target errors (`TELEGRAM_API_PERMANENT:`), and ambiguous post-dispatch errors (`AMBIGUOUS_TELEGRAM_DELIVERY:`)", async () => {
    const { BotApiError } = await import("sdk/api");
    let mode = "transient_400_rights";

    const env = await setupRealEnvironment({
      async sendMessage() {
        if (mode === "transient_400_rights") {
          throw new BotApiError("sendMessage", {
            error_code: 400,
            description:
              "Bad Request: have no rights to send a message for https://api.telegram.org/bot999999:SECRET_BOT_TOKEN_XYZ/sendMessage",
          });
        }
        if (mode === "permanent_400_chat_not_found") {
          throw new BotApiError("sendMessage", {
            error_code: 400,
            description: "Bad Request: chat not found",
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

    // 1. Retryable bot/channel config 400 error -> status = 'failed' with TELEGRAM_API_TRANSIENT: prefix, sanitized token, and retryable
    const updateTransient = {
      update_id: 100004,
      message: {
        message_id: 60,
        from: { id: 777004, is_bot: false, first_name: "Mina" },
        chat: { id: 777004, type: "private" },
        text: "/help",
      },
    };

    const r1 = await env.messageHandler(updateTransient, {});
    assert.equal(r1.ok, false);
    assert.equal(r1.status, "failed");
    assert.equal(r1.failureCategory, "TELEGRAM_API_REJECTED");

    const row1 = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100004`
    );
    assert.equal(row1.status, "failed");
    assert.ok(row1.error.startsWith("TELEGRAM_API_TRANSIENT:sendMessage:400:"));
    assert.ok(!row1.error.includes("SECRET_BOT_TOKEN_XYZ"));

    // Retry succeeds when API recovers
    mode = "ok";
    const r1Retry = await env.messageHandler(updateTransient, {});
    assert.equal(r1Retry.ok, true);
    assert.equal(r1Retry.dispatched, true);
    assert.equal(r1Retry.status, "completed");

    // 2. Permanent 400 `chat not found` -> status = 'failed' with TELEGRAM_API_PERMANENT: prefix, non-retryable (quarantined)
    mode = "permanent_400_chat_not_found";
    const updatePerm = {
      update_id: 100044,
      message: {
        message_id: 62,
        from: { id: 777044, is_bot: false, first_name: "Omid" },
        chat: { id: 777044, type: "private" },
        text: "/help",
      },
    };
    const rPerm = await env.messageHandler(updatePerm, {});
    assert.equal(rPerm.ok, false);
    assert.equal(rPerm.failureCategory, "TELEGRAM_API_PERMANENT");
    const rowPerm = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 100044`
    );
    assert.ok(
      rowPerm.error.startsWith("TELEGRAM_API_PERMANENT:sendMessage:400:")
    );

    mode = "ok";
    const callsBeforePermRetry = env.apiAdapter.calls.length;
    const rPermRetry = await env.messageHandler(updatePerm, {});
    assert.equal(rPermRetry.ok, true);
    assert.equal(rPermRetry.dispatched, false);
    assert.equal(rPermRetry.quarantined, true);
    assert.equal(env.apiAdapter.calls.length, callsBeforePermRetry);

    // 3. Ambiguous 504 Gateway Timeout -> status = 'failed' with AMBIGUOUS_TELEGRAM_DELIVERY: prefix, quarantined from auto-duplicate send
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

  it("B8. Pre-send lease expiry when claim_token is unchanged, SEND_IN_FLIGHT marker quarantine, and late Worker A resolution across all outcomes", async () => {
    const { BotApiError } = await import("sdk/api");
    const env = await setupRealEnvironment();

    // 1. Worker A claims at t=1000, stalls during DB work so `preSendNowSec = 1301` (> 1000 + 300) even though no other worker changed claim_token
    const payloadLeaseExpired = {
      update_id: 400001,
      message: {
        message_id: 1,
        from: { id: 900001, is_bot: false, first_name: "Stalled" },
        chat: { id: 900001, type: "private" },
        text: "/help",
      },
    };
    const rExpiredBeforeSend = await env.dispatchTelegramUpdate(
      payloadLeaseExpired,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 1000,
        preSendNowSec: 1301,
        leaseTimeoutSeconds: 300,
      }
    );
    assert.equal(rExpiredBeforeSend.ok, false);
    assert.equal(rExpiredBeforeSend.dispatched, false);
    assert.equal(rExpiredBeforeSend.code, "STALE_WORKER_ABORTED_BEFORE_SEND");
    assert.equal(env.apiAdapter.calls.length, 0);

    // 2. Worker A enters SEND_IN_FLIGHT at t=2000, then lease expires at t=2305 and another webhook runs the opportunistic sweep while Worker A's HTTP call is still in flight:
    //    - Sweep transitions 400002 to `failed` with `AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT_LEASE_EXPIRED` while preserving Worker A's `claim_token`
    //    - Worker B cannot reclaim 400002
    //    - Worker A's late 200 OK response resolves 400002 to `completed` using the preserved `claim_token`
    const payloadInFlightOk = {
      update_id: 400002,
      message: {
        message_id: 2,
        from: { id: 900002, is_bot: false, first_name: "InFlightOk" },
        chat: { id: 900002, type: "private" },
        text: "/help",
      },
    };
    let workerBAttemptedResult = null;
    const lateOk = await env.dispatchTelegramUpdate(
      payloadInFlightOk,
      {},
      {
        db: env.dbAdapter,
        api: createApiRecorder({
          async sendMessage() {
            // While sendMessage is in flight, time advances past lease expiry and Worker B arrives
            workerBAttemptedResult = await env.dispatchTelegramUpdate(
              payloadInFlightOk,
              {},
              {
                db: env.dbAdapter,
                api: env.apiAdapter,
                expectedType: "message",
                nowSec: 2305,
                leaseTimeoutSeconds: 300,
              }
            );
            return { message_id: 200 };
          },
        }),
        expectedType: "message",
        nowSec: 2000,
        leaseTimeoutSeconds: 300,
      }
    );

    // Worker B must have been quarantined while Worker A was in flight past lease expiry
    assert.ok(workerBAttemptedResult);
    assert.equal(workerBAttemptedResult.dispatched, false);
    assert.equal(workerBAttemptedResult.quarantined, true);

    // Worker A's late 200 OK resolves the row to `completed`
    assert.equal(lateOk.ok, true);
    assert.equal(lateOk.dispatched, true);
    assert.equal(lateOk.status, "completed");
    const row400002 = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 400002`
    );
    assert.equal(row400002.status, "completed");
    assert.equal(row400002.claim_token, null);
    assert.equal(row400002.error, null);

    // 3. Late Worker A receives confirmed 429 after sweep -> resolves `SEND_IN_FLIGHT_LEASE_EXPIRED` to `TELEGRAM_API_RATE_LIMIT:429:retry_after=45:sendMessage`
    const payloadInFlight429 = {
      update_id: 400003,
      message: {
        message_id: 3,
        from: { id: 900003, is_bot: false, first_name: "InFlight429" },
        chat: { id: 900003, type: "private" },
        text: "/help",
      },
    };
    const late429 = await env.dispatchTelegramUpdate(
      payloadInFlight429,
      {},
      {
        db: env.dbAdapter,
        api: createApiRecorder({
          async sendMessage() {
            await env.sweepExpiredUnclaimableProcessingRows(
              env.dbAdapter,
              "",
              3000,
              300,
              3
            );
            throw new BotApiError("sendMessage", {
              error_code: 429,
              description: "Too Many Requests: retry after 45",
              parameters: { retry_after: 45 },
            });
          },
        }),
        expectedType: "message",
        nowSec: 2500,
        leaseTimeoutSeconds: 300,
      }
    );
    assert.equal(late429.ok, false);
    assert.equal(late429.failureCategory, "TELEGRAM_API_RATE_LIMIT");
    const row400003 = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 400003`
    );
    assert.equal(row400003.status, "failed");
    assert.equal(row400003.claim_token, null);
    assert.equal(
      row400003.error,
      "TELEGRAM_API_RATE_LIMIT:429:retry_after=45:sendMessage"
    );

    // 4. Late Worker A receives confirmed permanent 403 after sweep -> resolves to `TELEGRAM_API_PERMANENT:...`
    const payloadInFlight403 = {
      update_id: 400004,
      message: {
        message_id: 4,
        from: { id: 900004, is_bot: false, first_name: "InFlight403" },
        chat: { id: 900004, type: "private" },
        text: "/help",
      },
    };
    const late403 = await env.dispatchTelegramUpdate(
      payloadInFlight403,
      {},
      {
        db: env.dbAdapter,
        api: createApiRecorder({
          async sendMessage() {
            await env.sweepExpiredUnclaimableProcessingRows(
              env.dbAdapter,
              "",
              4000,
              300,
              3
            );
            throw new BotApiError("sendMessage", {
              error_code: 403,
              description: "Forbidden: bot was blocked by the user",
            });
          },
        }),
        expectedType: "message",
        nowSec: 3500,
        leaseTimeoutSeconds: 300,
      }
    );
    assert.equal(late403.ok, false);
    assert.equal(late403.failureCategory, "TELEGRAM_API_PERMANENT");
    const row400004 = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 400004`
    );
    assert.ok(
      row400004.error.startsWith("TELEGRAM_API_PERMANENT:sendMessage:403:")
    );
    assert.equal(row400004.claim_token, null);
  });

  it("B9. Preserves referral attribution idempotently across partial failures and retries of the creating update_id while blocking subsequent updates", async () => {
    const { BotApiError } = await import("sdk/api");
    let failFirstSend = true;
    const env = await setupRealEnvironment({
      async sendMessage() {
        if (failFirstSend) {
          failFirstSend = false;
          throw new BotApiError("sendMessage", {
            error_code: 400,
            description: "Bad Request: have no rights to send a message",
          });
        }
        return { message_id: 101 };
      },
    });

    // Seed inviter 6001
    failFirstSend = false;
    await env.messageHandler(
      {
        update_id: 500001,
        message: {
          message_id: 1,
          from: { id: 6001, is_bot: false, first_name: "Inviter6001" },
          chat: { id: 6001, type: "private" },
          text: "/start",
        },
      },
      {}
    );

    // Invitee 6002 runs `/start ref_6001` on update_id 500002; attempt 1 creates `users` (with created_by_update_id=500002) and `referrals`, then `sendMessage` fails transiently
    failFirstSend = true;
    const attempt1 = await env.messageHandler(
      {
        update_id: 500002,
        message: {
          message_id: 2,
          from: { id: 6002, is_bot: false, first_name: "Invitee6002" },
          chat: { id: 6002, type: "private" },
          text: "/start ref_6001",
        },
      },
      {}
    );
    assert.equal(attempt1.ok, false);
    assert.equal(attempt1.failureCategory, "TELEGRAM_API_REJECTED");

    const user6002Row = await env.dbAdapter.get(
      `SELECT telegram_id, created_by_update_id FROM users WHERE telegram_id = '6002'`
    );
    assert.equal(Number(user6002Row.created_by_update_id), 500002);

    // Retry of the same update_id 500002 succeeds and still reports `referralAttributed: true` with exactly 1 row in `referrals`
    const attempt2 = await env.messageHandler(
      {
        update_id: 500002,
        message: {
          message_id: 2,
          from: { id: 6002, is_bot: false, first_name: "Invitee6002" },
          chat: { id: 6002, type: "private" },
          text: "/start ref_6001",
        },
      },
      {}
    );
    assert.equal(attempt2.ok, true);
    assert.equal(attempt2.dispatched, true);
    assert.equal(attempt2.result.referralAttributed, true);

    const refRows = await env.dbAdapter.all(
      `SELECT * FROM referrals WHERE invitee_id = '6002'`
    );
    assert.equal(refRows.length, 1);
    assert.equal(refRows[0].inviter_id, "6001");

    // Existing user 6003 created by update_id 500003 WITHOUT a referral cannot attribute a referral on a later update_id 500004
    await env.messageHandler(
      {
        update_id: 500003,
        message: {
          message_id: 3,
          from: { id: 6003, is_bot: false, first_name: "ExistingUser" },
          chat: { id: 6003, type: "private" },
          text: "/start",
        },
      },
      {}
    );
    const lateRefAttempt = await env.messageHandler(
      {
        update_id: 500004,
        message: {
          message_id: 4,
          from: { id: 6003, is_bot: false, first_name: "ExistingUser" },
          chat: { id: 6003, type: "private" },
          text: "/start ref_6001",
        },
      },
      {}
    );
    assert.equal(lateRefAttempt.ok, true);
    assert.equal(lateRefAttempt.result.referralAttributed, false);
  });

  it("B10. Never reports successful membership verification in check_join when UPDATE users SET channel_joined = 1 fails or affects 0 rows", async () => {
    const env = await setupRealEnvironment({
      async getChatMember(params) {
        return { status: "member", user: { id: params.user_id } };
      },
    });

    // Seed user 6100
    await env.messageHandler(
      {
        update_id: 600001,
        message: {
          message_id: 1,
          from: { id: 6100, is_bot: false, first_name: "Joiner" },
          chat: { id: 6100, type: "private" },
          text: "/start",
        },
      },
      {}
    );

    const callsBefore = env.apiAdapter.calls.length;
    const origRun = env.dbAdapter.run.bind(env.dbAdapter);
    const brokenJoinDb = {
      ...env.dbAdapter,
      async run(sql, params) {
        if (sql.includes("SET channel_joined = 1")) {
          return { rowsAffected: 0, lastInsertRowid: 0 };
        }
        return origRun(sql, params);
      },
    };

    const cbRes = await env.dispatchTelegramUpdate(
      {
        update_id: 600002,
        callback_query: {
          id: "cb_join_fail",
          from: { id: 6100, is_bot: false, first_name: "Joiner" },
          message: { message_id: 10, chat: { id: 6100, type: "private" } },
          data: "check_join",
        },
      },
      { requiredChannel: "@AmirBtcPro" },
      {
        db: brokenJoinDb,
        api: env.apiAdapter,
        expectedType: "callback_query",
        nowSec: 1750000000,
      }
    );

    assert.equal(cbRes.ok, false);
    assert.equal(cbRes.status, "failed");
    assert.equal(cbRes.failureCategory, "DB_ERROR");

    // Only `getChatMember` was called; zero `answerCallbackQuery`, `editMessageReplyMarkup`, or `sendMessage` calls
    const newCalls = env.apiAdapter.calls.slice(callsBefore);
    assert.equal(newCalls.length, 1);
    assert.equal(newCalls[0].method, "getChatMember");
  });

  it("B11. Handles benign Telegram callback/edit 400 errors (`query is too old`, `message is not modified`) without failing the update", async () => {
    const { BotApiError } = await import("sdk/api");
    const env = await setupRealEnvironment({
      async getChatMember(params) {
        return { status: "member", user: { id: params.user_id } };
      },
      async answerCallbackQuery() {
        throw new BotApiError("answerCallbackQuery", {
          error_code: 400,
          description:
            "Bad Request: query is too old and response timeout expired or query ID is invalid",
        });
      },
      async editMessageReplyMarkup() {
        throw new BotApiError("editMessageReplyMarkup", {
          error_code: 400,
          description: "Bad Request: message is not modified",
        });
      },
    });

    await env.messageHandler(
      {
        update_id: 610001,
        message: {
          message_id: 1,
          from: { id: 6101, is_bot: false, first_name: "BenignUser" },
          chat: { id: 6101, type: "private" },
          text: "/start",
        },
      },
      {}
    );

    const cbRes = await env.callbackHandler(
      {
        update_id: 610002,
        callback_query: {
          id: "cb_old_query",
          from: { id: 6101, is_bot: false, first_name: "BenignUser" },
          message: { message_id: 15, chat: { id: 6101, type: "private" } },
          data: "check_join",
        },
      },
      { requiredChannel: "@AmirBtcPro" }
    );

    assert.equal(cbRes.ok, true);
    assert.equal(cbRes.status, "completed");
    assert.equal(cbRes.result.channelJoined, true);
  });

  it("B12. Enforces 429 retry_after cooldown at exact SQLite offset 41 (1..31536000) and quarantines invalid/missing retry_after", async () => {
    const { BotApiError } = await import("sdk/api");
    let retryAfterMode = "valid_35";

    const env = await setupRealEnvironment({
      async sendMessage() {
        if (retryAfterMode === "valid_35") {
          throw new BotApiError("sendMessage", {
            error_code: 429,
            description: "Too Many Requests: retry after 35",
            parameters: { retry_after: 35 },
          });
        }
        if (retryAfterMode === "valid_86400") {
          throw new BotApiError("sendMessage", {
            error_code: 429,
            description: "Too Many Requests: retry after 86400",
            parameters: { retry_after: 86400 },
          });
        }
        if (retryAfterMode === "invalid_missing") {
          throw new BotApiError("sendMessage", {
            error_code: 429,
            description: "Too Many Requests",
            parameters: {},
          });
        }
        return { message_id: 500 };
      },
    });

    // 1. Valid `retry_after = 35` at t = 10000
    const payload429 = {
      update_id: 700001,
      message: {
        message_id: 1,
        from: { id: 7101, is_bot: false, first_name: "RateLimited" },
        chat: { id: 7101, type: "private" },
        text: "/help",
      },
    };
    const r429 = await env.dispatchTelegramUpdate(
      payload429,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 10000,
      }
    );
    assert.equal(r429.ok, false);
    assert.equal(r429.failureCategory, "TELEGRAM_API_RATE_LIMIT");
    assert.equal(r429.retryAfterSeconds, 35);

    const rowAt429 = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 700001`
    );
    assert.equal(
      rowAt429.error,
      "TELEGRAM_API_RATE_LIMIT:429:retry_after=35:sendMessage"
    );
    assert.equal(rowAt429.updated_at, 10000);
    assert.equal(rowAt429.attempts, 1);

    // At t = 10034 (deadline - 1), retry MUST be blocked without incrementing attempts or calling API
    retryAfterMode = "ok";
    const callsBeforeEarly = env.apiAdapter.calls.length;
    const rEarly = await env.dispatchTelegramUpdate(
      payload429,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 10034,
      }
    );
    assert.equal(rEarly.ok, false);
    assert.equal(rEarly.dispatched, false);
    assert.equal(rEarly.rateLimited, true);
    assert.equal(rEarly.retryAfterSeconds, 35);
    assert.equal(rEarly.retryAvailableAt, 10035);
    assert.equal(env.apiAdapter.calls.length, callsBeforeEarly);

    const rowAfterEarly = await env.dbAdapter.get(
      `SELECT attempts, status FROM telegram_updates WHERE update_id = 700001`
    );
    assert.equal(rowAfterEarly.attempts, 1);
    assert.equal(rowAfterEarly.status, "failed");

    // At exact deadline t = 10035, retry is permitted and completes with attempts = 2
    const rAtDeadline = await env.dispatchTelegramUpdate(
      payload429,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 10035,
      }
    );
    assert.equal(rAtDeadline.ok, true);
    assert.equal(rAtDeadline.dispatched, true);
    assert.equal(rAtDeadline.status, "completed");
    const rowCompleted = await env.dbAdapter.get(
      `SELECT attempts, status FROM telegram_updates WHERE update_id = 700001`
    );
    assert.equal(rowCompleted.attempts, 2);
    assert.equal(rowCompleted.status, "completed");

    // 2. Large `retry_after = 86400` (> 3600) is preserved and NOT clamped to 3600
    retryAfterMode = "valid_86400";
    const payloadLarge = {
      update_id: 700002,
      message: {
        message_id: 2,
        from: { id: 7102, is_bot: false, first_name: "LargeCooldown" },
        chat: { id: 7102, type: "private" },
        text: "/help",
      },
    };
    await env.dispatchTelegramUpdate(
      payloadLarge,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 20000,
      }
    );
    retryAfterMode = "ok";
    // At t = 23601 (after 3601s, which would pass if clamped to 3600s), it MUST still be blocked!
    const rAt3601 = await env.dispatchTelegramUpdate(
      payloadLarge,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 23601,
      }
    );
    assert.equal(rAt3601.dispatched, false);
    assert.equal(rAt3601.rateLimited, true);
    assert.equal(rAt3601.retryAfterSeconds, 86400);

    // 3. Missing/invalid `retry_after` on 429 -> `TELEGRAM_API_RATE_LIMIT_INVALID:...` and quarantined
    retryAfterMode = "invalid_missing";
    const payloadInvalid429 = {
      update_id: 700003,
      message: {
        message_id: 3,
        from: { id: 7103, is_bot: false, first_name: "Invalid429" },
        chat: { id: 7103, type: "private" },
        text: "/help",
      },
    };
    const rInv = await env.dispatchTelegramUpdate(
      payloadInvalid429,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 30000,
      }
    );
    assert.equal(rInv.ok, false);
    assert.equal(rInv.failureCategory, "TELEGRAM_API_RATE_LIMIT_INVALID");
    const rowInv = await env.dbAdapter.get(
      `SELECT error FROM telegram_updates WHERE update_id = 700003`
    );
    assert.ok(
      rowInv.error.startsWith("TELEGRAM_API_RATE_LIMIT_INVALID:429:")
    );

    retryAfterMode = "ok";
    const rInvRetry = await env.dispatchTelegramUpdate(
      payloadInvalid429,
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 99999,
      }
    );
    assert.equal(rInvRetry.dispatched, false);
    assert.equal(rInvRetry.quarantined, true);
  });

  it("B13. Marks callback partial side effects (`PARTIAL_SIDE_EFFECT`) as ambiguous and prevents duplicate user-visible messages", async () => {
    const { BotApiError } = await import("sdk/api");
    let failStep = "editMessageReplyMarkup_429";

    const env = await setupRealEnvironment({
      async getChatMember(params) {
        return { status: "member", user: { id: params.user_id } };
      },
      async answerCallbackQuery() {
        return true;
      },
      async editMessageReplyMarkup() {
        if (failStep === "editMessageReplyMarkup_429") {
          throw new BotApiError("editMessageReplyMarkup", {
            error_code: 429,
            description: "Too Many Requests: retry after 20",
            parameters: { retry_after: 20 },
          });
        }
        return true;
      },
      async sendMessage() {
        if (failStep === "sendMessage_429") {
          throw new BotApiError("sendMessage", {
            error_code: 429,
            description: "Too Many Requests: retry after 15",
            parameters: { retry_after: 15 },
          });
        }
        return { message_id: 777 };
      },
    });

    // Seed user 7200
    failStep = "none";
    await env.messageHandler(
      {
        update_id: 720001,
        message: {
          message_id: 1,
          from: { id: 7200, is_bot: false, first_name: "CbUser" },
          chat: { id: 7200, type: "private" },
          text: "/start",
        },
      },
      {}
    );

    // 1. In `check_join`, `answerCallbackQuery` succeeds (step 1), then `editMessageReplyMarkup` fails with 429 (step 2):
    //    - Must NOT proceed to step 3 (`sendMessage`)
    //    - Must mark row `AMBIGUOUS_TELEGRAM_DELIVERY:PARTIAL_SIDE_EFFECT:editMessageReplyMarkup:429:retry_after=20`
    failStep = "editMessageReplyMarkup_429";
    const callsBeforeCb1 = env.apiAdapter.calls.length;
    const cb1 = await env.callbackHandler(
      {
        update_id: 720002,
        callback_query: {
          id: "cb_partial_1",
          from: { id: 7200, is_bot: false, first_name: "CbUser" },
          message: { message_id: 10, chat: { id: 7200, type: "private" } },
          data: "check_join",
        },
      },
      { requiredChannel: "@AmirBtcPro" }
    );
    assert.equal(cb1.ok, false);
    assert.equal(cb1.ambiguousDelivery, true);
    assert.equal(cb1.failureCategory, "TELEGRAM_API_AMBIGUOUS");

    const cb1Calls = env.apiAdapter.calls.slice(callsBeforeCb1);
    assert.deepEqual(
      cb1Calls.map((c) => c.method),
      ["getChatMember", "answerCallbackQuery", "editMessageReplyMarkup"]
    );

    const rowCb1 = await env.dbAdapter.get(
      `SELECT error FROM telegram_updates WHERE update_id = 720002`
    );
    assert.equal(
      rowCb1.error,
      "AMBIGUOUS_TELEGRAM_DELIVERY:PARTIAL_SIDE_EFFECT:editMessageReplyMarkup:429:retry_after=20"
    );

    // Subsequent webhook redelivery of 720002 is quarantined
    failStep = "none";
    const cb1Retry = await env.callbackHandler(
      {
        update_id: 720002,
        callback_query: {
          id: "cb_partial_1",
          from: { id: 7200, is_bot: false, first_name: "CbUser" },
          message: { message_id: 10, chat: { id: 7200, type: "private" } },
          data: "check_join",
        },
      },
      { requiredChannel: "@AmirBtcPro" }
    );
    assert.equal(cb1Retry.dispatched, false);
    assert.equal(cb1Retry.quarantined, true);

    // 2. In `nav_checkin`, `answerCallbackQuery` succeeds (step 1), then `sendMessage` fails with 429 (step 2) -> `PARTIAL_SIDE_EFFECT`
    failStep = "sendMessage_429";
    const cb2 = await env.callbackHandler(
      {
        update_id: 720003,
        callback_query: {
          id: "cb_partial_2",
          from: { id: 7200, is_bot: false, first_name: "CbUser" },
          message: { message_id: 11, chat: { id: 7200, type: "private" } },
          data: "nav_checkin",
        },
      },
      {}
    );
    assert.equal(cb2.ok, false);
    assert.equal(cb2.ambiguousDelivery, true);
    const rowCb2 = await env.dbAdapter.get(
      `SELECT error FROM telegram_updates WHERE update_id = 720003`
    );
    assert.equal(
      rowCb2.error,
      "AMBIGUOUS_TELEGRAM_DELIVERY:PARTIAL_SIDE_EFFECT:sendMessage:429:retry_after=15"
    );
  });

  it("B14. Executes conservative 2-step bounded opportunistic sweep (at most 25 rows per call) and handles corrupt lease timestamps", async () => {
    const env = await setupRealEnvironment();

    // Seed 30 expired `processing` rows:
    // - 20 normal expired (`attempts = 1`, `claimed_at = 100`)
    // - 5 exhausted expired (`attempts = 3`, `claimed_at = 100`)
    // - 3 in-flight expired (`error = 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT'`, `claimed_at = 100`)
    // - 2 corrupt timestamps (`claimed_at IS NULL` and `claimed_at = 0`)
    for (let i = 1; i <= 20; i++) {
      await env.dbAdapter.run(
        `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
         VALUES (:uid, '8000', 'message', 'processing', :tok, 100, 1, '{}', NULL, 100, 100)`,
        { uid: 800000 + i, tok: `claim:100:tok_${i}` }
      );
    }
    for (let i = 21; i <= 25; i++) {
      await env.dbAdapter.run(
        `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
         VALUES (:uid, '8000', 'message', 'processing', :tok, 100, 3, '{}', NULL, 100, 100)`,
        { uid: 800000 + i, tok: `claim:100:tok_${i}` }
      );
    }
    for (let i = 26; i <= 28; i++) {
      await env.dbAdapter.run(
        `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
         VALUES (:uid, '8000', 'message', 'processing', :tok, 100, 1, '{}', 'AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT', 100, 100)`,
        { uid: 800000 + i, tok: `claim:100:inflight_${i}` }
      );
    }
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
       VALUES (800029, '8000', 'message', 'processing', 'claim:0:corrupt29', NULL, 1, '{}', NULL, 100, 100)`
    );
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
       VALUES (800030, '8000', 'message', 'processing', 'claim:0:corrupt30', 0, 1, '{}', NULL, 100, 100)`
    );

    // First sweep at nowSec=1000 (leaseTimeoutSeconds=300 -> cutoff=700) must select and update at most 25 rows
    const sweep1 = await env.sweepExpiredUnclaimableProcessingRows(
      env.dbAdapter,
      "",
      1000,
      300,
      3
    );
    assert.equal(sweep1.candidateCount, 25);
    assert.equal(sweep1.swept, 25);

    const remainingProcessingAfter1 = await env.dbAdapter.get(
      `SELECT COUNT(*) AS cnt FROM telegram_updates WHERE status = 'processing' AND update_id BETWEEN 800001 AND 800030`
    );
    assert.equal(Number(remainingProcessingAfter1.cnt), 5);

    // Second sweep processes the remaining 5 rows
    const sweep2 = await env.sweepExpiredUnclaimableProcessingRows(
      env.dbAdapter,
      "",
      1001,
      300,
      3
    );
    assert.equal(sweep2.candidateCount, 5);
    assert.equal(sweep2.swept, 5);

    // Verify outcomes across categories
    const rowNormal = await env.dbAdapter.get(
      `SELECT status, error, claim_token FROM telegram_updates WHERE update_id = 800001`
    );
    assert.equal(rowNormal.status, "failed");
    assert.equal(rowNormal.error, "PROCESSING_LEASE_EXPIRED");
    assert.equal(rowNormal.claim_token, null);

    const rowExhausted = await env.dbAdapter.get(
      `SELECT status, error, claim_token FROM telegram_updates WHERE update_id = 800021`
    );
    assert.equal(rowExhausted.status, "failed");
    assert.equal(rowExhausted.error, "MAX_ATTEMPTS_EXHAUSTED_AFTER_LEASE_EXPIRY");
    assert.equal(rowExhausted.claim_token, null);

    const rowInFlight = await env.dbAdapter.get(
      `SELECT status, error, claim_token FROM telegram_updates WHERE update_id = 800026`
    );
    assert.equal(rowInFlight.status, "failed");
    assert.equal(
      rowInFlight.error,
      "AMBIGUOUS_TELEGRAM_DELIVERY:SEND_IN_FLIGHT_LEASE_EXPIRED"
    );
    // Preserves claim_token so only late Worker A can resolve it
    assert.equal(rowInFlight.claim_token, "claim:100:inflight_26");

    const rowCorrupt29 = await env.dbAdapter.get(
      `SELECT status, error, claim_token FROM telegram_updates WHERE update_id = 800029`
    );
    assert.equal(rowCorrupt29.status, "failed");
    assert.equal(rowCorrupt29.error, "INVALID_PROCESSING_LEASE_TIMESTAMP");
    assert.equal(rowCorrupt29.claim_token, null);

    const rowCorrupt30 = await env.dbAdapter.get(
      `SELECT status, error, claim_token FROM telegram_updates WHERE update_id = 800030`
    );
    assert.equal(rowCorrupt30.status, "failed");
    assert.equal(rowCorrupt30.error, "INVALID_PROCESSING_LEASE_TIMESTAMP");
    assert.equal(rowCorrupt30.claim_token, null);
  });

  it("B15. Enforces authenticated private-chat `/admin_recover_update` authorization, eligibility rules, and timestamp-free 3-write audit reconciliation", async () => {
    const env = await setupRealEnvironment();

    // Seed active admin 9001 and inactive admin 9002 in `admins` table
    await env.dbAdapter.run(
      `INSERT INTO admins (telegram_id, role, active, created_at, updated_at)
       VALUES ('9001', 'superadmin', 1, 1000, 1000)`
    );
    await env.dbAdapter.run(
      `INSERT INTO admins (telegram_id, role, active, created_at, updated_at)
       VALUES ('9002', 'admin', 0, 1000, 1000)`
    );

    // Seed target updates:
    // - 910001: exhausted retryable DB_ERROR (`attempts = 3`, `error = 'DB_ERROR:SQLITE_BUSY'`)
    // - 910002: ambiguous (`attempts = 1`, `error = 'AMBIGUOUS_TELEGRAM_DELIVERY:HTTP_5XX:sendMessage:504:Gateway Timeout'`)
    // - 910003: exhausted rate-limit (`attempts = 3`, `error = 'TELEGRAM_API_RATE_LIMIT:429:retry_after=60:sendMessage'`, `updated_at = 5000`)
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
       VALUES (910001, '7001', 'message', 'failed', NULL, NULL, 3, '{}', 'DB_ERROR:SQLITE_BUSY', 1000, 1000)`
    );
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
       VALUES (910002, '7002', 'message', 'failed', NULL, NULL, 1, '{}', 'AMBIGUOUS_TELEGRAM_DELIVERY:HTTP_5XX:sendMessage:504:Gateway Timeout', 1000, 1000)`
    );
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at)
       VALUES (910003, '7003', 'message', 'failed', NULL, NULL, 3, '{}', 'TELEGRAM_API_RATE_LIMIT:429:retry_after=60:sendMessage', 5000, 5000)`
    );

    // 1. Non-admin 9999 attempting `/admin_recover_update 910001` (even with spoofed `ctx.operatorTelegramId = '9001'`) is rejected
    const unauthRes = await env.dispatchTelegramUpdate(
      {
        update_id: 920001,
        message: {
          message_id: 1,
          from: { id: 9999, is_bot: false, first_name: "Attacker" },
          chat: { id: 9999, type: "private" },
          text: "/admin_recover_update 910001 try_spoof",
        },
      },
      { operatorTelegramId: "9001", user: { id: "9001" } },
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5010,
      }
    );
    assert.equal(unauthRes.ok, true);
    assert.equal(unauthRes.result.authorized, false);
    assert.equal(unauthRes.result.recovered, false);
    assert.equal(unauthRes.result.reason, "UNAUTHORIZED_OPERATOR");

    // 2. Inactive admin 9002 is rejected
    const inactiveRes = await env.dispatchTelegramUpdate(
      {
        update_id: 920002,
        message: {
          message_id: 2,
          from: { id: 9002, is_bot: false, first_name: "InactiveAdmin" },
          chat: { id: 9002, type: "private" },
          text: "/admin_recover_update 910001 inactive_try",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5010,
      }
    );
    assert.equal(inactiveRes.result.authorized, false);
    assert.equal(inactiveRes.result.recovered, false);
    assert.equal(inactiveRes.result.reason, "UNAUTHORIZED_OPERATOR");

    // 3. Active admin 9001 in a group chat is rejected (`NON_PRIVATE_CHAT_REJECTED`)
    const groupRes = await env.dispatchTelegramUpdate(
      {
        update_id: 920003,
        message: {
          message_id: 3,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: -100123456, type: "supergroup" },
          text: "/admin_recover_update 910001 group_try",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5010,
      }
    );
    assert.equal(groupRes.result.authorized, false);
    assert.equal(groupRes.result.recovered, false);
    assert.equal(groupRes.result.reason, "NON_PRIVATE_CHAT_REJECTED");

    // 4. Active admin 9001 in private chat recovers eligible exhausted row 910001
    const recoverOk = await env.dispatchTelegramUpdate(
      {
        update_id: 920004,
        message: {
          message_id: 4,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 910001 db_recovered_after_lock",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5020,
      }
    );
    assert.equal(recoverOk.ok, true);
    assert.equal(recoverOk.result.authorized, true);
    assert.equal(recoverOk.result.recovered, true);
    assert.equal(recoverOk.result.targetUpdateId, 910001);
    assert.match(recoverOk.result.recoveryId, /^rec:910001:920004:[0-9a-f]{12}$/);

    const recoveredRow = await env.dbAdapter.get(
      `SELECT status, attempts, claim_token, claimed_at, error FROM telegram_updates WHERE update_id = 910001`
    );
    assert.equal(recoveredRow.status, "pending");
    assert.equal(recoveredRow.attempts, 0);
    assert.equal(recoveredRow.claim_token, null);
    assert.equal(recoveredRow.claimed_at, null);
    assert.equal(
      recoveredRow.error,
      `RECOVERED_BY_ADMIN:${recoverOk.result.recoveryId}`
    );

    const auditRowOk = await env.dbAdapter.get(
      `SELECT * FROM membership_audit_logs WHERE id = :rid`,
      { rid: recoverOk.result.recoveryId }
    );
    assert.ok(auditRowOk);
    assert.equal(auditRowOk.admin_id, "9001");
    assert.equal(auditRowOk.request_id, "910001");
    assert.equal(auditRowOk.action, "TELEGRAM_UPDATE_RECOVERY");
    assert.equal(auditRowOk.status_after, "RECOVERED_TO_PENDING");

    // 5. Active admin 9001 attempting to recover ambiguous row 910002 is rejected (`REJECTED_NOT_ELIGIBLE`)
    const recoverAmb = await env.dispatchTelegramUpdate(
      {
        update_id: 920005,
        message: {
          message_id: 5,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 910002 try_ambiguous",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5025,
      }
    );
    assert.equal(recoverAmb.result.recovered, false);
    assert.equal(recoverAmb.result.reason, "ATTEMPTS_NOT_EXHAUSTED");
    const row910002After = await env.dbAdapter.get(
      `SELECT status, attempts, error FROM telegram_updates WHERE update_id = 910002`
    );
    assert.equal(row910002After.status, "failed");
    assert.ok(row910002After.error.startsWith("AMBIGUOUS_TELEGRAM_DELIVERY:"));

    // 6. Active admin 9001 attempting to recover exhausted 429 row 910003 before cooldown deadline (5000 + 60 = 5060) is rejected at t=5059, then succeeds at t=5060
    const recover429Early = await env.dispatchTelegramUpdate(
      {
        update_id: 920006,
        message: {
          message_id: 6,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 910003 too_early",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5059,
      }
    );
    assert.equal(recover429Early.result.recovered, false);
    assert.equal(
      recover429Early.result.reason,
      "RATE_LIMIT_COOLDOWN_ACTIVE_UNTIL_5060"
    );

    const recover429Ready = await env.dispatchTelegramUpdate(
      {
        update_id: 920007,
        message: {
          message_id: 7,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 910003 cooldown_elapsed",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 5060,
      }
    );
    assert.equal(recover429Ready.result.recovered, true);

    // 7. Reconciles incomplete `ATTEMPTING` audit records across all 4 deterministic cases without relying on timestamps
    // Case A & B: Exact marker match -> RECOVERED_TO_PENDING, and a competing incomplete attempt on the same update -> UNRESOLVED_AMBIGUOUS_MULTIPLE_ATTEMPTS
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, attempts, payload, error, created_at, updated_at)
       VALUES (930001, '7001', 'message', 'pending', 0, '{}', 'RECOVERED_BY_ADMIN:rec:930001:929001:aaaa11112222', 6000, 6000)`
    );
    await env.dbAdapter.run(
      `INSERT INTO membership_audit_logs (id, admin_id, request_id, action, status_before, status_after, detail, created_at)
       VALUES ('rec:930001:929001:aaaa11112222', '9001', '930001', 'TELEGRAM_UPDATE_RECOVERY', 'failed', 'ATTEMPTING', '{"preError":"DB_ERROR:1"}', 6000)`
    );
    await env.dbAdapter.run(
      `INSERT INTO membership_audit_logs (id, admin_id, request_id, action, status_before, status_after, detail, created_at)
       VALUES ('rec:930001:929002:bbbb11112222', '9001', '930001', 'TELEGRAM_UPDATE_RECOVERY', 'failed', 'ATTEMPTING', '{"preError":"DB_ERROR:1"}', 6000)`
    );
    const recABRes = await env.dispatchTelegramUpdate(
      {
        update_id: 920008,
        message: {
          message_id: 8,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 930001 reconcile_ab",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 6010,
      }
    );
    assert.equal(recABRes.ok, true);
    const rowAuditWinner = await env.dbAdapter.get(
      `SELECT status_after FROM membership_audit_logs WHERE id = 'rec:930001:929001:aaaa11112222'`
    );
    const rowAuditCompeting = await env.dbAdapter.get(
      `SELECT status_after FROM membership_audit_logs WHERE id = 'rec:930001:929002:bbbb11112222'`
    );
    assert.equal(rowAuditWinner.status_after, "RECOVERED_TO_PENDING");
    assert.equal(
      rowAuditCompeting.status_after,
      "UNRESOLVED_AMBIGUOUS_MULTIPLE_ATTEMPTS"
    );

    // Case C: ATTEMPTING row where target update progressed (`completed`) -> UNRESOLVED_PROGRESSED_MARKER_OVERWRITTEN
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, attempts, payload, error, created_at, updated_at)
       VALUES (930003, '7001', 'message', 'completed', 1, '{}', NULL, 6000, 6020)`
    );
    await env.dbAdapter.run(
      `INSERT INTO membership_audit_logs (id, admin_id, request_id, action, status_before, status_after, detail, created_at)
       VALUES ('rec:930003:929004:cccc11112222', '9001', '930003', 'TELEGRAM_UPDATE_RECOVERY', 'failed', 'ATTEMPTING', '{"preError":"DB_ERROR:SQLITE_BUSY"}', 6003)`
    );
    await env.dispatchTelegramUpdate(
      {
        update_id: 920009,
        message: {
          message_id: 9,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 930003 reconcile_c",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 6030,
      }
    );
    const rowAuditC = await env.dbAdapter.get(
      `SELECT status_after FROM membership_audit_logs WHERE id = 'rec:930003:929004:cccc11112222'`
    );
    assert.equal(
      rowAuditC.status_after,
      "UNRESOLVED_PROGRESSED_MARKER_OVERWRITTEN"
    );

    // Case D: ATTEMPTING row where Write 2 never happened (`status='failed', attempts=3, error='DB_ERROR:SQLITE_BUSY'`) -> UNRESOLVED_INCOMPLETE_ATTEMPT (and then current recovery succeeds!)
    await env.dbAdapter.run(
      `INSERT INTO telegram_updates (update_id, user_id, update_type, status, attempts, payload, error, created_at, updated_at)
       VALUES (930004, '7001', 'message', 'failed', 3, '{}', 'DB_ERROR:SQLITE_BUSY', 6000, 6000)`
    );
    await env.dbAdapter.run(
      `INSERT INTO membership_audit_logs (id, admin_id, request_id, action, status_before, status_after, detail, created_at)
       VALUES ('rec:930004:929005:dddd11112222', '9001', '930004', 'TELEGRAM_UPDATE_RECOVERY', 'failed', 'ATTEMPTING', '{"preError":"DB_ERROR:SQLITE_BUSY"}', 6004)`
    );
    const recDRes = await env.dispatchTelegramUpdate(
      {
        update_id: 920010,
        message: {
          message_id: 10,
          from: { id: 9001, is_bot: false, first_name: "SuperAdmin" },
          chat: { id: 9001, type: "private" },
          text: "/admin_recover_update 930004 reconcile_d",
        },
      },
      {},
      {
        db: env.dbAdapter,
        api: env.apiAdapter,
        expectedType: "message",
        nowSec: 6040,
      }
    );
    const rowAuditD = await env.dbAdapter.get(
      `SELECT status_after FROM membership_audit_logs WHERE id = 'rec:930004:929005:dddd11112222'`
    );
    assert.equal(rowAuditD.status_after, "UNRESOLVED_INCOMPLETE_ATTEMPT");
    assert.equal(recDRes.result.recovered, true);
  });

  it("B16. Step 5C.4A: Supports native unwrapped Message & CallbackQuery payloads with ctx.update.update_id, wrapped envelopes, invalid ID rejection, and handler mismatch guards", async () => {
    const env = await setupRealEnvironment();

    const unwrappedMsg = {
      message_id: 101,
      from: { id: 831704732, is_bot: false, first_name: "Alpha" },
      chat: { id: 831704732, type: "private" },
      text: "/start",
      user_id: 999999, // Injected spoof field
    };

    // 1. Unwrapped Message + ctx.update.update_id
    const msgRes = await env.messageHandler(unwrappedMsg, {
      update: { update_id: 700001 },
      user: { id: 999999 }, // Injected context spoof
    });
    assert.equal(msgRes.ok, true);
    assert.equal(msgRes.dispatched, true);
    assert.equal(msgRes.status, "completed");
    assert.equal(msgRes.updateId, 700001);

    // Verify DB recorded the update under updateId 700001 and user 831704732 (anti-spoofing)
    const dbUpdateRow = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 700001`
    );
    assert.equal(dbUpdateRow.status, "completed");
    assert.equal(dbUpdateRow.user_id, "831704732");

    const dbUserRow = await env.dbAdapter.get(
      `SELECT * FROM users WHERE telegram_id = '831704732'`
    );
    assert.ok(dbUserRow, "User 831704732 must exist in users table");

    const spoofUserRow = await env.dbAdapter.get(
      `SELECT * FROM users WHERE telegram_id = '999999'`
    );
    assert.ok(!spoofUserRow, "Injected user_id 999999 must NOT exist");

    // 2. Duplicate unwrapped update rejection
    const dupRes = await env.messageHandler(unwrappedMsg, {
      update: { update_id: 700001 },
    });
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.dispatched, false);
    assert.equal(dupRes.duplicate, true);

    // 3. Unwrapped CallbackQuery + ctx.update.update_id
    const unwrappedCb = {
      id: "cb_join_999",
      from: { id: 831704732, is_bot: false, first_name: "Alpha" },
      message: { message_id: 101, chat: { id: 831704732 } },
      data: "check_join",
    };
    const cbRes = await env.callbackHandler(unwrappedCb, {
      update: { update_id: 700002 },
    });
    assert.equal(cbRes.ok, true);
    assert.equal(cbRes.dispatched, true);
    assert.equal(cbRes.updateId, 700002);

    const dbCbRow = await env.dbAdapter.get(
      `SELECT * FROM telegram_updates WHERE update_id = 700002`
    );
    assert.equal(dbCbRow.status, "completed");
    assert.equal(dbCbRow.update_type, "callback_query");

    // 4. Wrapped envelope backward compatibility
    const wrappedMsg = {
      update_id: 700003,
      message: {
        message_id: 102,
        from: { id: 831704732, is_bot: false, first_name: "Alpha" },
        chat: { id: 831704732, type: "private" },
        text: "/help",
      },
    };
    const wrappedRes = await env.messageHandler(wrappedMsg, {});
    assert.equal(wrappedRes.ok, true);
    assert.equal(wrappedRes.dispatched, true);
    assert.equal(wrappedRes.updateId, 700003);

    const wrappedCb = {
      update_id: 700004,
      callback_query: {
        id: "cb_nav_101",
        from: { id: 831704732, is_bot: false, first_name: "Alpha" },
        message: { message_id: 102, chat: { id: 831704732 } },
        data: "nav_watchlist",
      },
    };
    const wrappedCbRes = await env.callbackHandler(wrappedCb, {});
    assert.equal(wrappedCbRes.ok, true);
    assert.equal(wrappedCbRes.dispatched, true);
    assert.equal(wrappedCbRes.updateId, 700004);

    // 5. Missing / invalid / non-positive update_id rejection
    const noIdRes = await env.messageHandler(unwrappedMsg, {});
    assert.equal(noIdRes.ok, false);
    assert.equal(noIdRes.code, "INVALID_UPDATE_ID");

    const zeroIdRes = await env.messageHandler(unwrappedMsg, {
      update: { update_id: 0 },
    });
    assert.equal(zeroIdRes.ok, false);
    assert.equal(zeroIdRes.code, "INVALID_UPDATE_ID");

    const strIdRes = await env.messageHandler(unwrappedMsg, {
      update: { update_id: "not_a_number" },
    });
    assert.equal(strIdRes.ok, false);
    assert.equal(strIdRes.code, "INVALID_UPDATE_ID");

    // 6. Handler type mismatch rejection (unwrapped)
    const mismatchMsgRes = await env.messageHandler(unwrappedCb, {
      update: { update_id: 700005 },
    });
    assert.equal(mismatchMsgRes.ok, false);
    assert.equal(mismatchMsgRes.code, "HANDLER_TYPE_MISMATCH");

    const mismatchCbRes = await env.callbackHandler(unwrappedMsg, {
      update: { update_id: 700006 },
    });
    assert.equal(mismatchCbRes.ok, false);
    assert.equal(mismatchCbRes.code, "HANDLER_TYPE_MISMATCH");
  });

  it("B14. Phase 5E (P0-isolated): Enforces explicit test requiredChannel membership gate, join button, https://app8755978320.tgcloud.ai/ WebApp URL, and native MenuButtonWebApp sync without Prod fallback", async () => {
    let memberStatusByUser = { 710001: "left", 710002: "member" };
    const menuButtonCalls = [];
    const TEST_CHANNEL = "@test_channel";
    const env = await setupRealEnvironment({
      async getChatMember(params) {
        return {
          status: memberStatusByUser[params.user_id] || "left",
          user: { id: params.user_id },
        };
      },
    });
    env.apiAdapter.setChatMenuButton = async (params) => {
      menuButtonCalls.push(params);
      return true;
    };

    // 1. Verify default constants (DEFAULT_REQUIRED_CHANNEL must be null, never Production channel)
    assert.equal(env.DEFAULT_REQUIRED_CHANNEL, null);
    assert.equal(env.DEFAULT_WEBAPP_URL, "https://app8755978320.tgcloud.ai/");
    assert.equal(env.DEFAULT_MENU_BUTTON_TEXT, "OPEN App");

    // 2. Non-member 710001 sends /start with explicit TEST_CHANNEL (with spoofed client channel_joined claim) -> stays behind TEST_CHANNEL join gate
    const startNonMember = await env.messageHandler(
      {
        message_id: 201,
        from: { id: 710001, is_bot: false, first_name: "NonMember" },
        chat: { id: 710001, type: "private" },
        text: "/start",
        channel_joined: true,
        is_member: true,
      },
      { update: { update_id: 750001 }, requiredChannel: TEST_CHANNEL }
    );
    assert.equal(startNonMember.ok, true);
    assert.equal(startNonMember.result.channelJoined, false);
    assert.equal(menuButtonCalls.length, 0);

    const startMsgCall = env.apiAdapter.calls.find(
      (c) => c.method === "sendMessage" && c.params.chat_id === 710001
    );
    assert.ok(startMsgCall);
    assert.ok(startMsgCall.params.text.includes(TEST_CHANNEL));
    const joinGateButtons = startMsgCall.params.reply_markup.inline_keyboard.flat();
    assert.equal(joinGateButtons[0].url, "https://t.me/test_channel");
    assert.equal(joinGateButtons[1].callback_data, "check_join");
    assert.ok(!joinGateButtons.some((b) => b.web_app));

    // 3. Non-member 710001 clicks check_join while still 'left' -> getChatMember checks TEST_CHANNEL and rejects
    const checkJoinFail = await env.callbackHandler(
      {
        id: "cb_5e_nonmember",
        from: { id: 710001, is_bot: false, first_name: "NonMember" },
        message: { message_id: 201, chat: { id: 710001, type: "private" } },
        data: "check_join",
        channel_joined: true,
      },
      { update: { update_id: 750002 }, requiredChannel: TEST_CHANNEL }
    );
    assert.equal(checkJoinFail.ok, true);
    assert.equal(checkJoinFail.result.channelJoined, false);

    const getChatMemberCall1 = env.apiAdapter.calls.find(
      (c) => c.method === "getChatMember" && c.params.user_id === 710001
    );
    assert.ok(getChatMemberCall1);
    assert.equal(getChatMemberCall1.params.chat_id, TEST_CHANNEL);

    const user710001Row = await env.dbAdapter.get(
      `SELECT channel_joined FROM users WHERE telegram_id = '710001'`
    );
    assert.equal(Number(user710001Row.channel_joined), 0);

    // 4. Non-member 710001 sends /help -> still gated behind TEST_CHANNEL join gate
    const helpNonMember = await env.messageHandler(
      {
        message_id: 202,
        from: { id: 710001, is_bot: false, first_name: "NonMember" },
        chat: { id: 710001, type: "private" },
        text: "/help",
      },
      { update: { update_id: 750003 }, requiredChannel: TEST_CHANNEL }
    );
    assert.equal(helpNonMember.ok, true);
    assert.equal(helpNonMember.result.channelJoined, false);
    const helpCall = env.apiAdapter.calls[env.apiAdapter.calls.length - 1];
    const helpBtns = helpCall.params.reply_markup.inline_keyboard.flat();
    assert.equal(helpBtns[0].url, "https://t.me/test_channel");
    assert.ok(!helpBtns.some((b) => b.web_app));

    // 5. Member 710002 sends /start, then clicks check_join -> getChatMember checks TEST_CHANNEL, updates ONLY 710002, shows https://app8755978320.tgcloud.ai/ WebApp button, and syncs MenuButtonWebApp
    await env.messageHandler(
      {
        message_id: 301,
        from: { id: 710002, is_bot: false, first_name: "VerifiedMember" },
        chat: { id: 710002, type: "private" },
        text: "/start",
      },
      { update: { update_id: 750004 }, requiredChannel: TEST_CHANNEL }
    );

    const checkJoinPass = await env.callbackHandler(
      {
        id: "cb_5e_member",
        from: { id: 710002, is_bot: false, first_name: "VerifiedMember" },
        message: { message_id: 301, chat: { id: 710002, type: "private" } },
        data: "check_join",
      },
      { update: { update_id: 750005 }, requiredChannel: TEST_CHANNEL }
    );
    assert.equal(checkJoinPass.ok, true);
    assert.equal(checkJoinPass.result.channelJoined, true);

    const getChatMemberCall2 = env.apiAdapter.calls.find(
      (c) => c.method === "getChatMember" && c.params.user_id === 710002
    );
    assert.ok(getChatMemberCall2);
    assert.equal(getChatMemberCall2.params.chat_id, TEST_CHANNEL);

    const user710002Row = await env.dbAdapter.get(
      `SELECT channel_joined FROM users WHERE telegram_id = '710002'`
    );
    const user710001After = await env.dbAdapter.get(
      `SELECT channel_joined FROM users WHERE telegram_id = '710001'`
    );
    assert.equal(Number(user710002Row.channel_joined), 1);
    assert.equal(Number(user710001After.channel_joined), 0, "Non-member 710001 must remain channel_joined = 0");

    const editMarkupCall = env.apiAdapter.calls.find(
      (c) => c.method === "editMessageReplyMarkup" && c.params.chat_id === 710002
    );
    assert.ok(editMarkupCall);
    assert.equal(
      editMarkupCall.params.reply_markup.inline_keyboard[0][0].web_app.url,
      "https://app8755978320.tgcloud.ai/"
    );

    assert.equal(menuButtonCalls.length, 1);
    assert.deepEqual(menuButtonCalls[0], {
      menu_button: {
        type: "web_app",
        text: "OPEN App",
        web_app: { url: "https://app8755978320.tgcloud.ai/" },
      },
    });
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
