// ============================================================================
// Batch 3A — Outbox Dispatcher & Telegram Message Delivery Test Suite
// (`tests/batch3a-outbox-dispatcher-test.cjs`)
// ============================================================================
// Runs completely offline using isolated in-memory SQLite (`node:sqlite` +
// `migrateUp`), mocked `sdk` / `sdk/api` (`InputFile`, `BotApiError`), and zero
// real Telegram Bot API network calls.
// ============================================================================

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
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
            throw new Error("Unexpected external fetch in Batch 3A unit tests");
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
              return (...args) => {
                const active = globalThis.__TEST_SDK_API__;
                if (!active || typeof active[prop] !== "function") {
                  throw new Error("Virtual sdk/api." + String(prop) + " is not configured");
                }
                return active[prop](...args);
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
              return (...args) => {
                const active = globalThis.__TEST_SDK_API__;
                if (!active || typeof active[prop] !== "function") {
                  throw new Error("Virtual sdk.api." + String(prop) + " is not configured");
                }
                return active[prop](...args);
              };
            }
          });
          export const db = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_DB__;
              if (!active || typeof active[prop] !== "function") {
                throw new Error("Virtual sdk.db." + String(prop) + " is not configured");
              }
              return (...args) => active[prop](...args);
            }
          });
          export default { api, db, InputFile, BotApiError };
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

const BOT_TOKEN = "999999:TEST_BATCH3A_BOT_TOKEN_DO_NOT_LEAK";
const S2S_SECRET = "test_batch3a_s2s_hmac_secret_32bytes";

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
        if (/^UPDATE\s/i.test(trimmed) || /^DELETE\s/i.test(trimmed) || /^INSERT\s/i.test(trimmed)) {
          const stmt = sqlite.prepare(trimmed);
          const info = stmt.run();
          const ch = Number(info.changes ?? 0);
          return {
            rowsAffected: ch,
            changes: ch,
            lastInsertRowid: Number(info.lastInsertRowid ?? 0),
          };
        }
        sqlite.exec(trimmed);
        return { rowsAffected: 1, changes: 1, lastInsertRowid: 0 };
      }
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      if (/\bRETURNING\b/i.test(trimmed)) {
        const rows = stmt.all(bound) ?? [];
        return {
          rows,
          rowsAffected: rows.length,
          changes: rows.length,
          lastInsertRowid: 0,
        };
      }
      const info = stmt.run(bound);
      const ch = Number(info.changes ?? 0);
      return {
        rowsAffected: ch,
        changes: ch,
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
    async exec(rawSql) {
      sqlite.exec(rawSql);
      return { ok: true };
    },
  };
}

function makeFakeBotApiError(method, errorCode, description, parameters = {}) {
  const err = new Error(`api.${method} failed [${errorCode}]: ${description}`);
  err.name = "BotApiError";
  err.method = method;
  err.code = errorCode;
  err.description = description;
  err.parameters = parameters;
  return err;
}

// Valid minimal 12-byte WEBP header ("RIFF" + 4 len bytes + "WEBP" + "VP8 ")
function createValidWebpBase64() {
  const bytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ]);
  return Buffer.from(bytes).toString("base64");
}

function createValidPngBase64() {
  const bytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  return Buffer.from(bytes).toString("base64");
}

const DEFAULT_NOW_SEC = 1_750_000_000;

async function setupEnv(initialNowSec = DEFAULT_NOW_SEC) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const s2sQueue = await import("../tgcloud/lib/s2s-queue.js");
  const dispatcher = await import("../tgcloud/lib/notification-dispatcher.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const sdkMod = await import("sdk");

  await migrationMod.migrateUp(rawDb);
  await vaultMod.setSecret(
    rawDb,
    { keyName: "BOT_TOKEN", secretVal: BOT_TOKEN },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );
  await vaultMod.setSecret(
    rawDb,
    { keyName: "S2S_SHARED_SECRET", secretVal: S2S_SECRET },
    { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
  );

  globalThis.__TEST_SDK_DB__ = rawDb;
  globalThis.__TEST_SDK_FETCH__ = async () => {
    throw new Error("External fetch must not be called in Batch 3A tests");
  };

  async function seedUser(uid, { joined = 1, nowSec = initialNowSec } = {}) {
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, lang, channel_joined, is_premium, created_at, updated_at, last_active_at)
       VALUES (:uid, :un, :fn, 'fa', :joined, 0, :now, :now, :now)`,
      { ":uid": String(uid), ":un": `user_${uid}`, ":fn": `Name ${uid}`, ":joined": joined, ":now": nowSec }
    );
  }

  return {
    db: rawDb,
    s2sQueue,
    dispatcher,
    routerMod,
    InputFile: sdkMod.InputFile,
    BotApiError: sdkMod.BotApiError,
    seedUser,
    nowSec: initialNowSec,
  };
}

describe("Batch 3A — Outbox Dispatcher & Queue Delivery Guarantees", () => {
  it("1. Dispatches all 6 real producer payload shapes with correct formatting, plain vs HTML rules, and reply_markup", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, routerMod, InputFile, seedUser, nowSec } = env;

    // Seed 6 users for the 6 producers + 1 admin
    const ADMIN_ID = "990001";
    await seedUser(ADMIN_ID, { joined: 1 });
    await db.run(
      `INSERT INTO admins (telegram_id, role, active, permissions, created_at, updated_at)
       VALUES (:uid, 'super_admin', 1, '["membership.manage"]', :now, :now)`,
      { ":uid": ADMIN_ID, ":now": nowSec }
    );

    const uids = ["10001", "10002", "10003", "10004", "10005", "10006"];
    for (const u of uids) await seedUser(u, { joined: 1 });

    // Record sent Bot API calls via mock apiClient
    const sentCalls = [];
    let msgSeq = 500;
    const mockApi = {
      async sendMessage(params) {
        msgSeq += 1;
        sentCalls.push({ method: "sendMessage", params });
        return { message_id: msgSeq };
      },
      async sendPhoto(params) {
        msgSeq += 1;
        sentCalls.push({ method: "sendPhoto", params });
        return { message_id: msgSeq };
      },
    };
    globalThis.__TEST_SDK_API__ = mockApi;

    // Producer 1: /start webhook (bot_welcome / bot_mandatory_join) via enqueue matching core-endpoints:1512
    await s2sQueue.enqueueNotification(db, {
      userId: uids[0],
      channel: "telegram",
      priority: "high",
      nowSec,
      dedupKey: "start:10001",
      payload: {
        type: "bot_welcome",
        chat_id: uids[0],
        text: "به دستیار هوشمند AmirBTC خوش آمدید! کانال @amir_btc_channel",
        reply_markup: {
          inline_keyboard: [[{ text: "ورود به مینی‌اپ", web_app: { url: "https://app.amirbtc.test" } }]],
        },
      },
    });

    // Producer 2: ticket_reply with raw `<`, `>`, `&`, `_`
    await s2sQueue.enqueueNotification(db, {
      userId: uids[1],
      type: "ticket_reply",
      channel: "telegram",
      priority: "high",
      nowSec,
      dedupKey: "ticket_reply:42:9",
      payload: {
        type: "ticket_reply",
        ticket_id: 42,
        message: "پاسخ پشتیبانی: مبلغ > 100 & کارمزد < 1% برای کاربر test_user",
      },
    });

    // Producer 3: price_alert_triggered (structured numeric payload without text)
    await s2sQueue.enqueueNotification(db, {
      userId: uids[2],
      channel: "telegram",
      priority: "high",
      nowSec,
      dedupKey: "price_alert:77:ref_abc",
      payload: {
        type: "price_alert_triggered",
        alert_id: 77,
        symbol: "BTC_USDT",
        target_price: 95000,
        trigger_price: 95120.5,
        trigger_ref: "ref_abc",
      },
    });

    // Producer 4: broadcast (plain text sanitized)
    await s2sQueue.enqueueNotification(db, {
      userId: uids[3],
      channel: "telegram",
      priority: "medium",
      nowSec,
      dedupKey: "broadcast:b9:10004",
      payload: {
        type: "broadcast",
        broadcast_id: "b9",
        title: "اطلاعیه سیستم & قیمت <BTC>",
        message: "به‌روزرسانی زیرساخت انجام شد.",
      },
    });

    // Producer 5: membership_welcome via REAL admin-membership approve route!
    // Must NOT call mockApi.sendMessage inline (duplicate bug fixed); must deliver ONLY 1 time via dispatcher.
    await db.run(
      `INSERT INTO membership_requests (id, telegram_id, exchange_name, exchange_uid, status, submitted_at, created_at, updated_at)
       VALUES ('req_vip_5', :uid, 'Toobit', 'TOOBIT_999', 'PENDING', :now, :now, :now)`,
      { ":uid": uids[4], ":now": nowSec }
    );
    const { createAdminMembershipHandlers } = await import("../tgcloud/lib/admin-membership.js");
    const { createPrivilegedGateway } = await import("../tgcloud/lib/security-boundary.js");
    const publicDb = createPrivilegedGateway(db).getPublicDb();
    const membershipHandlers = createAdminMembershipHandlers({
      resolveNowSec: () => nowSec,
      webAppUrl: "https://app.amirbtc.test",
    });
    const approveRes = await membershipHandlers.handleApproveRequest(
      {
        db: publicDb,
        user: { id: ADMIN_ID, username: "admin_vip" },
        body: { level: "VIP" },
        api: mockApi,
        json(data, status = 200) {
          return { status, body: data };
        },
      },
      "req_vip_5"
    );
    assert.equal(approveRes.status, 200);
    // CRITICAL ASSERTION: Inline send was removed — ZERO calls before dispatcher runs!
    assert.equal(sentCalls.length, 0, "admin-membership must NOT call apiClient.sendMessage directly");

    // Producer 6: promotion ad message with internal adimg:<id>, &, <, > and parse_mode: HTML + button
    const imgId = "cmp_promo_img01";
    await db.run(
      `INSERT INTO app_content (id, title, sections, updated_at, updated_by)
       VALUES (:cid, 'image/webp', :sec, :now, 'admin')`,
      {
        ":cid": `adimg:${imgId}`,
        ":sec": JSON.stringify({ content_type: "image/webp", base64: createValidWebpBase64() }),
        ":now": nowSec,
      }
    );
    await s2sQueue.enqueueNotification(db, {
      userId: uids[5],
      channel: "telegram",
      priority: "high",
      nowSec,
      dedupKey: "ad_msg_10_10006",
      payload: {
        type: "promotion",
        category: "promotions",
        title: "کمپین AT&T <Special>",
        message: "سود > 20% & کارمزد < 0.1%",
        metadata: { image_url: `/api/advertisements/image/${imgId}` },
        telegramExtra: {
          parse_mode: "HTML",
          photoUrl: `https://app.amirbtc.test/api/advertisements/image/${imgId}`,
          photo: `https://app.amirbtc.test/api/advertisements/image/${imgId}`,
          reply_markup: { inline_keyboard: [[{ text: "ثبت‌نام", url: "https://example.com" }]] },
        },
      },
    });

    // Run dispatcher with injected mock apiClient and InputFile
    const dispatchRes = await dispatcher.dispatchNotificationBatch(db, {
      apiClient: mockApi,
      InputFileClass: InputFile,
      nowSec,
      workerId: "test_w1",
      batchSize: 20,
    });

    assert.equal(dispatchRes.claimed, 6);
    assert.equal(dispatchRes.sent, 6);
    assert.equal(dispatchRes.failedPermanent, 0);
    assert.equal(dispatchRes.ambiguous, 0);
    assert.equal(sentCalls.length, 6);

    const byChat = Object.fromEntries(sentCalls.map((c) => [c.params.chat_id, c]));

    // #1 /start
    assert.equal(byChat[uids[0]].method, "sendMessage");
    assert.equal(byChat[uids[0]].params.parse_mode, undefined);
    assert.ok(byChat[uids[0]].params.reply_markup?.inline_keyboard?.length === 1);

    // #2 ticket_reply: plain text preserved untouched
    assert.equal(byChat[uids[1]].method, "sendMessage");
    assert.equal(byChat[uids[1]].params.parse_mode, undefined);
    assert.ok(byChat[uids[1]].params.text.includes("مبلغ > 100 & کارمزد < 1%"));

    // #3 price_alert_triggered: rendered structured numeric fields
    assert.equal(byChat[uids[2]].method, "sendMessage");
    assert.equal(byChat[uids[2]].params.parse_mode, undefined);
    assert.ok(byChat[uids[2]].params.text.includes("BTC_USDT"));
    assert.ok(byChat[uids[2]].params.text.includes("95000"));
    assert.ok(byChat[uids[2]].params.text.includes("95120.5"));

    // #4 broadcast: plain text title + message, no parse_mode
    assert.equal(byChat[uids[3]].method, "sendMessage");
    assert.equal(byChat[uids[3]].params.parse_mode, undefined);
    assert.ok(byChat[uids[3]].params.text.includes("اطلاعیه سیستم & قیمت <BTC>"));
    assert.ok(byChat[uids[3]].params.text.includes("به‌روزرسانی زیرساخت انجام شد."));

    // #5 membership_welcome: delivered EXACTLY ONCE, parse_mode=HTML, no double-escape, has reply_markup
    assert.equal(byChat[uids[4]].method, "sendMessage");
    assert.equal(byChat[uids[4]].params.parse_mode, "HTML");
    assert.ok(byChat[uids[4]].params.reply_markup?.inline_keyboard?.length === 1);
    assert.equal(sentCalls.filter((c) => c.params.chat_id === uids[4]).length, 1);

    // #6 promotion: sendPhoto with InputFile, caption single-escaped HTML, no sendMessage-only fields
    assert.equal(byChat[uids[5]].method, "sendPhoto");
    assert.ok(byChat[uids[5]].params.photo instanceof InputFile);
    assert.ok(byChat[uids[5]].params.photo.bytes instanceof Uint8Array);
    assert.equal(byChat[uids[5]].params.photo.filename, `${imgId}.webp`);
    assert.equal(byChat[uids[5]].params.photo.type, "image/webp");
    assert.equal(byChat[uids[5]].params.parse_mode, "HTML");
    assert.equal(byChat[uids[5]].params.disable_web_page_preview, undefined);
    assert.equal(
      byChat[uids[5]].params.caption,
      "<b>کمپین AT&amp;T &lt;Special&gt;</b>\n\nسود &gt; 20% &amp; کارمزد &lt; 0.1%"
    );
    assert.ok(byChat[uids[5]].params.reply_markup?.inline_keyboard?.length === 1);

    // Verify all 6 queue rows are marked sent with telegram_message_id recorded
    const rows = await db.all(`SELECT status, telegram_message_id, claim_token, error FROM notification_queue`);
    assert.equal(rows.length, 6);
    for (const r of rows) {
      assert.equal(r.status, "sent");
      assert.equal(r.claim_token, null);
      assert.equal(r.error, null);
      assert.ok(Number(r.telegram_message_id) > 500);
    }
  });

  it("2. Prevents double-escaping pre-formatted HTML and safely truncates 4096 (sendMessage) and 1024 (sendPhoto) limits", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, InputFile, seedUser, nowSec } = env;
    await seedUser("20001");
    await seedUser("20002");

    // Unit checks on truncateSafeTelegramText directly
    const nestedHtml = `<b><i>${"سلام ".repeat(1100)}&amp; پایان</i></b>`;
    const cutMsg = dispatcher.truncateSafeTelegramText(nestedHtml, 4096, "HTML");
    assert.ok(cutMsg.length <= 4096);
    assert.ok(cutMsg.endsWith("…</i></b>"), `Expected cleanly closed nested tags, got tail: ${cutMsg.slice(-25)}`);
    assert.ok(!cutMsg.includes("&am…"), "Must never split an HTML entity mid-token");

    // Pre-escaped text payload must NOT be double-escaped
    await s2sQueue.enqueueNotification(db, {
      userId: "20001",
      channel: "telegram",
      nowSec,
      dedupKey: "html_pre_1",
      payload: {
        type: "membership_welcome",
        text: "<b>خوش آمدید</b> &amp; تست <i>بدون دابل‌اسکیپ</i> " + "x".repeat(4200),
        parse_mode: "HTML",
      },
    });

    // sendPhoto caption > 1024 HTML truncation with surrogate pair emoji
    await s2sQueue.enqueueNotification(db, {
      userId: "20002",
      channel: "telegram",
      nowSec,
      dedupKey: "photo_cap_trunc",
      payload: {
        type: "promotion",
        title: "عنوان",
        message: "🚀 ".repeat(600),
        telegramExtra: {
          parse_mode: "HTML",
          photoUrl: "https://cdn.example.com/ad.jpg",
        },
      },
    });

    const sent = [];
    const res = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      InputFileClass: InputFile,
      apiClient: {
        async sendMessage(p) {
          sent.push({ m: "sendMessage", p });
          return { message_id: 1 };
        },
        async sendPhoto(p) {
          sent.push({ m: "sendPhoto", p });
          return { message_id: 2 };
        },
      },
    });

    assert.equal(res.sent, 2);
    assert.ok(sent[0].p.text.startsWith("<b>خوش آمدید</b> &amp; تست <i>بدون دابل‌اسکیپ</i>"));
    assert.ok(!sent[0].p.text.includes("&amp;amp;"));
    assert.ok(sent[0].p.text.length <= 4096);

    assert.equal(sent[1].m, "sendPhoto");
    assert.ok(sent[1].p.caption.length <= 1024);
    assert.ok(sent[1].p.caption.startsWith("<b>عنوان</b>\n\n"));
    // Verify no broken UTF-16 lone surrogates
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(sent[1].p.caption), false);
  });

  it("3. Handles crash before SEND_IN_FLIGHT (recoverable), crash/timeout/5xx after SEND_IN_FLIGHT (permanently quarantined), and never re-claims ambiguous items", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser, nowSec } = env;
    await seedUser("30001");
    await seedUser("30002");
    await seedUser("30003");
    await seedUser("30004");
    await seedUser("30005");

    // Q1: simulated crash BEFORE SEND_IN_FLIGHT (stuck in processing with error=NULL)
    const q1 = await s2sQueue.enqueueNotification(db, {
      userId: "30001",
      channel: "telegram",
      nowSec,
      dedupKey: "q_crash_before",
      maxAttempts: 3,
      payload: { text: "Crash before fence" },
    });
    await db.run(
      `UPDATE notification_queue SET status = 'processing', claim_token = 'dead_w:1', claimed_at = :t, attempts = 1, error = NULL WHERE id = :id`,
      { ":t": nowSec - 200, ":id": q1.id }
    );

    // Q2: simulated crash AFTER SEND_IN_FLIGHT (error = SEND_IN_FLIGHT, attempts = 1 < 3)
    const q2 = await s2sQueue.enqueueNotification(db, {
      userId: "30002",
      channel: "telegram",
      nowSec,
      dedupKey: "q_crash_after",
      maxAttempts: 3,
      payload: { text: "Crash after SEND_IN_FLIGHT" },
    });
    await db.run(
      `UPDATE notification_queue SET status = 'processing', claim_token = 'dead_w:2', claimed_at = :t, attempts = 1, error = 'AMBIGUOUS_DELIVERY_OUTCOME:SEND_IN_FLIGHT' WHERE id = :id`,
      { ":t": nowSec - 200, ":id": q2.id }
    );

    // Q3: Promise.race Timeout during send
    await s2sQueue.enqueueNotification(db, {
      userId: "30003",
      channel: "telegram",
      nowSec,
      dedupKey: "q_timeout",
      maxAttempts: 3,
      payload: { text: "Timeout message" },
    });

    // Q4: HTTP 502 Bad Gateway BotApiError
    await s2sQueue.enqueueNotification(db, {
      userId: "30004",
      channel: "telegram",
      nowSec,
      dedupKey: "q_502",
      maxAttempts: 3,
      payload: { text: "502 gateway message" },
    });

    // Q5: Network socket hang up
    await s2sQueue.enqueueNotification(db, {
      userId: "30005",
      channel: "telegram",
      nowSec,
      dedupKey: "q_net_err",
      maxAttempts: 3,
      payload: { text: "Network failure" },
    });

    const deliveredIds = [];
    const seenDuringSendMarkers = [];
    const res1 = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      leaseTimeoutSeconds: 120,
      sendTimeoutMs: 60,
      async onDuringSend({ item }) {
        const row = await db.get(`SELECT error FROM notification_queue WHERE id = :id`, { ":id": item.id });
        seenDuringSendMarkers.push({ id: item.id, error: row.error });
      },
      apiClient: {
        async sendMessage(params) {
          if (params.chat_id === "30001") {
            deliveredIds.push(params.chat_id);
            return { message_id: 901 };
          }
          if (params.chat_id === "30003") {
            // Delay longer than sendTimeoutMs (Promise.race must trigger timeout)
            await new Promise((r) => setTimeout(r, 150));
            return { message_id: 903 };
          }
          if (params.chat_id === "30004") {
            throw makeFakeBotApiError("sendMessage", 502, "Bad Gateway");
          }
          if (params.chat_id === "30005") {
            throw new Error("fetch failed: socket hang up");
          }
          throw new Error(`Unexpected send to ${params.chat_id}`);
        },
      },
    });

    // Q1 recovered and delivered; Q2 quarantined without send; Q3/Q4/Q5 parked as AMBIGUOUS
    assert.deepEqual(deliveredIds, ["30001"]);
    assert.equal(res1.expiredAmbiguousQuarantined, 1);
    assert.equal(res1.sent, 1);
    assert.equal(res1.ambiguous, 3);
    assert.ok(seenDuringSendMarkers.every((m) => m.error === "AMBIGUOUS_DELIVERY_OUTCOME:SEND_IN_FLIGHT"));

    const row2 = await db.get(`SELECT status, next_retry_at, error FROM notification_queue WHERE user_id = '30002'`);
    assert.equal(row2.status, "failed");
    assert.equal(row2.next_retry_at, null);
    assert.equal(row2.error, "AMBIGUOUS_DELIVERY_OUTCOME:SEND_IN_FLIGHT_LEASE_EXPIRED");

    for (const uid of ["30003", "30004", "30005"]) {
      const r = await db.get(`SELECT status, next_retry_at, error FROM notification_queue WHERE user_id = :u`, { ":u": uid });
      assert.equal(r.status, "failed");
      assert.equal(r.next_retry_at, null);
      assert.ok(String(r.error).startsWith("AMBIGUOUS_DELIVERY_OUTCOME:"));
    }

    // Wait past another lease window and re-run dispatcher: ZERO items may ever be re-claimed/re-sent
    const res2 = await dispatcher.dispatchNotificationBatch(db, {
      nowSec: nowSec + 1000,
      apiClient: {
        async sendMessage() {
          throw new Error("Must NEVER re-send ambiguous rows");
        },
      },
    });
    assert.equal(res2.claimed, 0);
    assert.equal(res2.sent, 0);
  });

  it("4. Enforces 429 retry_after without shortening, stops remaining batch with attempts restored, and distinguishes permanent/retryable BotApiErrors", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser, nowSec } = env;
    for (const u of ["40001", "40002", "40003", "40004", "40005", "40006", "40007"]) {
      await seedUser(u);
    }

    // Batch A: 429 on first item (retry_after = 185 > 60), 2 more items behind it must NOT be sent
    const q429 = await s2sQueue.enqueueNotification(db, { userId: "40001", channel: "telegram", nowSec, dedupKey: "rl_1", payload: { text: "1" } });
    const qRem1 = await s2sQueue.enqueueNotification(db, { userId: "40002", channel: "telegram", nowSec, dedupKey: "rl_2", payload: { text: "2" } });
    const qRem2 = await s2sQueue.enqueueNotification(db, { userId: "40003", channel: "telegram", nowSec, dedupKey: "rl_3", payload: { text: "3" } });

    const rlCalls = [];
    const rlRes = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      batchSize: 10,
      apiClient: {
        async sendMessage(p) {
          rlCalls.push(p.chat_id);
          if (p.chat_id === "40001") {
            throw makeFakeBotApiError("sendMessage", 429, "Too Many Requests: retry after 185", {
              retry_after: 185,
            });
          }
          return { message_id: 1 };
        },
      },
    });

    assert.deepEqual(rlCalls, ["40001"], "Dispatcher must halt batch immediately on 429");
    assert.equal(rlRes.rateLimited.hit, true);
    assert.equal(rlRes.rateLimited.retryAfter, 185);
    assert.equal(rlRes.retried, 1);
    assert.equal(rlRes.released, 2);

    const r1 = await db.get(`SELECT status, attempts, next_retry_at, error FROM notification_queue WHERE id = :id`, { ":id": q429.id });
    assert.equal(r1.status, "pending");
    assert.equal(r1.attempts, 1, "Attempted 429 item keeps 1 attempt counted toward max_attempts");
    assert.equal(r1.next_retry_at, nowSec + 185, "Must preserve exact retry_after > 60s");
    assert.ok(r1.error.includes("TELEGRAM_API_RATE_LIMIT:429:retry_after=185"));

    for (const rid of [qRem1.id, qRem2.id]) {
      const rr = await db.get(`SELECT status, attempts, next_retry_at, claim_token, error FROM notification_queue WHERE id = :id`, { ":id": rid });
      assert.equal(rr.status, "pending");
      assert.equal(rr.attempts, 0, "Unattempted batch items released on 429 must have attempts restored to 0");
      assert.equal(rr.next_retry_at, nowSec + 185);
      assert.equal(rr.claim_token, null);
      assert.equal(rr.error, null);
    }

    // Must NOT dispatch before nowSec + 185
    const beforeExpiry = await dispatcher.dispatchNotificationBatch(db, {
      nowSec: nowSec + 184,
      apiClient: { async sendMessage() { throw new Error("Too early before retry_after"); } },
    });
    assert.equal(beforeExpiry.claimed, 0);

    // At nowSec + 185 all 3 succeed
    const sentAfter = [];
    const afterExpiry = await dispatcher.dispatchNotificationBatch(db, {
      nowSec: nowSec + 185,
      apiClient: {
        async sendMessage(p) {
          sentAfter.push(p.chat_id);
          return { message_id: 700 };
        },
      },
    });
    assert.equal(afterExpiry.sent, 3);
    assert.deepEqual(sentAfter.sort(), ["40001", "40002", "40003"]);

    // Batch B: Invalid 429, 403 blocked, 400 invalid entities, and 403 group permission retryable
    await s2sQueue.enqueueNotification(db, { userId: "40004", channel: "telegram", nowSec, dedupKey: "inv429", maxAttempts: 2, payload: { text: "bad 429" } });
    await s2sQueue.enqueueNotification(db, { userId: "40005", channel: "telegram", nowSec, dedupKey: "perm403", maxAttempts: 3, payload: { text: "blocked" } });
    await s2sQueue.enqueueNotification(db, { userId: "40006", channel: "telegram", nowSec, dedupKey: "perm400", maxAttempts: 3, payload: { text: "bad html" } });
    await s2sQueue.enqueueNotification(db, { userId: "40007", channel: "telegram", nowSec, dedupKey: "perm_grp", maxAttempts: 3, payload: { text: "group perm" } });

    await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      apiClient: {
        async sendMessage(p) {
          if (p.chat_id === "40004") throw makeFakeBotApiError("sendMessage", 429, "Too Many Requests", { retry_after: -5 });
          if (p.chat_id === "40005") throw makeFakeBotApiError("sendMessage", 403, "Forbidden: bot was blocked by the user");
          if (p.chat_id === "40006") throw makeFakeBotApiError("sendMessage", 400, "Bad Request: can't parse entities");
          if (p.chat_id === "40007") throw makeFakeBotApiError("sendMessage", 403, "Forbidden: have no rights to send a message");
          return { message_id: 1 };
        },
      },
    });

    const rowInv429 = await db.get(`SELECT status, next_retry_at, error FROM notification_queue WHERE user_id = '40004'`);
    assert.equal(rowInv429.status, "pending");
    assert.ok(rowInv429.next_retry_at >= nowSec + 30);
    assert.ok(rowInv429.error.startsWith("TELEGRAM_API_RATE_LIMIT_INVALID:429:"));

    for (const u of ["40005", "40006"]) {
      const rp = await db.get(`SELECT status, next_retry_at, error FROM notification_queue WHERE user_id = :u`, { ":u": u });
      assert.equal(rp.status, "failed");
      assert.equal(rp.next_retry_at, null);
      assert.ok(rp.error.startsWith("TELEGRAM_API_PERMANENT:"));
    }

    const rowGrp = await db.get(`SELECT status, next_retry_at, error FROM notification_queue WHERE user_id = '40007'`);
    assert.equal(rowGrp.status, "pending");
    assert.equal(rowGrp.next_retry_at, nowSec + 30);
    assert.ok(rowGrp.error.startsWith("TELEGRAM_API_TRANSIENT:"));
  });

  it("5. Enforces R33 & Maintenance atomically at commit point, blocks deletion/tombstone/missing-user rows, and preserves claim_token race safety", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser, nowSec } = env;

    await seedUser("50001"); // concurrent claim:acct_del race
    await seedUser("50002"); // deleted_users tombstone after enqueue
    await seedUser("50003"); // users row deleted after enqueue
    await seedUser("50004"); // stays healthy; blocked by mid-batch maintenance

    const q1 = await s2sQueue.enqueueNotification(db, { userId: "50001", channel: "telegram", nowSec, dedupKey: "r33_claim", payload: { text: "hi" } });
    await s2sQueue.enqueueNotification(db, { userId: "50002", channel: "telegram", nowSec, dedupKey: "r33_tomb", payload: { text: "hi" } });
    await s2sQueue.enqueueNotification(db, { userId: "50003", channel: "telegram", nowSec, dedupKey: "r33_nouser", payload: { text: "hi" } });
    const q4 = await s2sQueue.enqueueNotification(db, { userId: "50004", channel: "telegram", nowSec, dedupKey: "race_tok", payload: { text: "hi" } });

    // Apply tombstones / missing user right before dispatch
    await db.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until) VALUES ('50002', :now, :cd)`,
      { ":now": nowSec, ":cd": nowSec + 86400 }
    );
    await db.run(`DELETE FROM users WHERE telegram_id = '50003'`);

    const apiCalls = [];
    const resR33 = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      batchSize: 10,
      async onBeforeSendInFlight({ item }) {
        // Simulate concurrent cascadeDeleteUser acquiring claim:acct_del:50001 right before commit point
        if (item.user_id === "50001") {
          await db.run(
            `INSERT INTO app_content (id, title, sections, version, updated_at)
             VALUES ('claim:acct_del:50001', 'LOCKED', :sec, '56', :now)`,
            { ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 60 }), ":now": nowSec }
          );
        }
        // Simulate stale worker claim_token stolen right before commit point on q4
        if (item.user_id === "50004") {
          await db.run(
            `UPDATE notification_queue SET claim_token = 'stolen_by_other_worker' WHERE id = :id`,
            { ":id": item.id }
          );
        }
      },
      apiClient: {
        async sendMessage(p) {
          apiCalls.push(p.chat_id);
          return { message_id: 1 };
        },
      },
    });

    assert.equal(apiCalls.length, 0, "ZERO Telegram sends permitted for R33-blocked or stale-claim items");
    assert.equal(resR33.failedPermanent, 3);
    assert.equal(resR33.staleAborted, 1);

    const row1 = await db.get(`SELECT status, error FROM notification_queue WHERE id = :id`, { ":id": q1.id });
    assert.equal(row1.status, "failed");
    assert.equal(row1.error, "R33_DELETION_CLAIM_ACTIVE");

    const row2 = await db.get(`SELECT status, error FROM notification_queue WHERE user_id = '50002'`);
    assert.equal(row2.status, "failed");
    assert.equal(row2.error, "R33_USER_TOMBSTONED");

    const row3 = await db.get(`SELECT status, error FROM notification_queue WHERE user_id = '50003'`);
    assert.equal(row3.status, "failed");
    assert.equal(row3.error, "R33_USER_NOT_FOUND");

    // Direct test: releaseUnattemptedNotification must fail safely on token mismatch & post-SEND_IN_FLIGHT
    const stolenRel = await s2sQueue.releaseUnattemptedNotification(db, {
      id: q4.id,
      claimToken: resR33.claimToken,
    });
    assert.equal(stolenRel.ok, false);
    assert.equal(stolenRel.error, "NOTIFICATION_CLAIM_MISMATCH");

    // Reset q4 to pending for Maintenance pre-check & mid-batch check
    await db.run(
      `UPDATE notification_queue SET status = 'pending', claim_token = NULL, claimed_at = NULL, attempts = 0 WHERE id = :id`,
      { ":id": q4.id }
    );

    // Pre-claim maintenance check (`system_maintenance_state.enabled = true`)
    await db.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at)
       VALUES ('system_maintenance_state', 'system_maintenance', '{"enabled":true}', '1', :now)`,
      { ":now": nowSec }
    );
    const maintPre = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      apiClient: { async sendMessage() { throw new Error("Must skip during maintenance"); } },
    });
    assert.equal(maintPre.skippedMaintenance, true);
    assert.equal(maintPre.claimed, 0);

    // Disable system_maintenance_state, then activate ledger_maintenance_lock mid-batch right before SEND_IN_FLIGHT
    await db.run(
      `UPDATE app_content SET sections = '{"enabled":false}' WHERE id = 'system_maintenance_state'`
    );
    const maintMid = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      async onBeforeSendInFlight() {
        await db.run(
          `INSERT INTO app_content (id, title, sections, version, updated_at)
           VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, '56', :now)`,
          { ":sec": JSON.stringify({ expires_at: nowSec + 300 }), ":now": nowSec }
        );
      },
      apiClient: { async sendMessage() { throw new Error("Must abort and release on maintenance lock"); } },
    });
    assert.equal(maintMid.skippedMaintenance, true);
    assert.equal(maintMid.released, 1);

    const row4AfterMaint = await db.get(`SELECT status, attempts, claim_token FROM notification_queue WHERE id = :id`, { ":id": q4.id });
    assert.equal(row4AfterMaint.status, "pending");
    assert.equal(row4AfterMaint.attempts, 0, "Maintenance-released item must restore attempts");
    assert.equal(row4AfterMaint.claim_token, null);

    // Clear lock, commit SEND_IN_FLIGHT manually, then verify releaseUnattemptedNotification refuses to release!
    await db.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);
    const directClaim = await s2sQueue.claimNotificationBatch(db, { workerId: "w_lock", batchSize: 1 }, { nowSec });
    const commitInFlight = await s2sQueue.markNotificationSendInFlight(
      db,
      { id: directClaim.items[0].id, claimToken: directClaim.claimToken },
      { nowSec }
    );
    assert.equal(commitInFlight.ok, true);
    const forbiddenRelease = await s2sQueue.releaseUnattemptedNotification(db, {
      id: directClaim.items[0].id,
      claimToken: directClaim.claimToken,
    });
    assert.equal(forbiddenRelease.ok, false);
    assert.equal(forbiddenRelease.error, "NOTIFICATION_CLAIM_MISMATCH");
  });

  it("6. Validates adimg: decoding (PNG/WEBP InputFile, missing/magic-mismatch/AVIF rejection, HTTPS URL) and redacts tokens in error logs/DB", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, InputFile, seedUser, nowSec } = env;
    for (const u of ["60001", "60002", "60003", "60004", "60005", "60006"]) {
      await seedUser(u);
    }

    // Valid PNG adimg
    await db.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES ('adimg:valid_png_01', 'image/png', :sec, :now)`,
      { ":sec": `image/png\n${createValidPngBase64()}`, ":now": nowSec }
    );
    // Corrupt magic bytes (plain ASCII pretending to be webp)
    await db.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES ('adimg:bad_magic_02', 'image/webp', :sec, :now)`,
      { ":sec": JSON.stringify({ content_type: "image/webp", base64: Buffer.from("NOT_A_WEBP_IMAGE_PAYLOAD").toString("base64") }), ":now": nowSec }
    );
    // AVIF image (unsupported for Telegram sendPhoto)
    await db.run(
      `INSERT INTO app_content (id, title, sections, updated_at) VALUES ('adimg:avif_img_03', 'image/avif', :sec, :now)`,
      { ":sec": JSON.stringify({ content_type: "image/avif", base64: Buffer.from("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00").toString("base64") }), ":now": nowSec }
    );

    await s2sQueue.enqueueNotification(db, {
      userId: "60001",
      channel: "telegram",
      nowSec,
      dedupKey: "img_ok_png",
      payload: { type: "promotion", title: "PNG Ad", message: "Test", telegramExtra: { photo: "/api/advertisements/image/valid_png_01", parse_mode: "HTML" } },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "60002",
      channel: "telegram",
      nowSec,
      dedupKey: "img_missing",
      payload: { type: "promotion", title: "Missing", message: "Test", telegramExtra: { photo: "adimg:does_not_exist_99" } },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "60003",
      channel: "telegram",
      nowSec,
      dedupKey: "img_magic",
      payload: { type: "promotion", title: "Bad Magic", message: "Test", telegramExtra: { photo: "adimg:bad_magic_02" } },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "60004",
      channel: "telegram",
      nowSec,
      dedupKey: "img_avif",
      payload: { type: "promotion", title: "AVIF", message: "Test", telegramExtra: { photo: "adimg:avif_img_03" } },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "60005",
      channel: "telegram",
      nowSec,
      dedupKey: "img_https",
      payload: { type: "promotion", title: "Ext", message: "Test", telegramExtra: { photoUrl: "https://cdn.example.com/ad.png" } },
    });
    // Redaction test
    await s2sQueue.enqueueNotification(db, {
      userId: "60006",
      channel: "telegram",
      nowSec,
      dedupKey: "redact_err",
      payload: { text: "secret leak check" },
    });

    const photoCalls = [];
    const res = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      InputFileClass: InputFile,
      apiClient: {
        async sendPhoto(p) {
          photoCalls.push(p);
          return { message_id: 800 + photoCalls.length };
        },
        async sendMessage(p) {
          if (p.chat_id === "60006") {
            throw makeFakeBotApiError(
              "sendMessage",
              400,
              "Bad Request at https://api.telegram.org/bot123456:SECRET_BOT_TOKEN_999/sendMessage Bearer my_jwt_secret token=raw_secret"
            );
          }
          return { message_id: 1 };
        },
      },
    });

    assert.equal(res.sent, 2); // PNG adimg + HTTPS URL
    assert.equal(res.failedPermanent, 3); // missing, bad magic, avif
    assert.equal(res.retried, 1); // 60006 non-permanent 400 error redacted & scheduled retry

    assert.equal(photoCalls.length, 2);
    assert.ok(photoCalls[0].photo instanceof InputFile);
    assert.equal(photoCalls[0].photo.filename, "valid_png_01.png");
    assert.equal(photoCalls[0].photo.type, "image/png");
    assert.equal(photoCalls[1].photo, "https://cdn.example.com/ad.png");

    const missRow = await db.get(`SELECT status, error FROM notification_queue WHERE user_id = '60002'`);
    assert.equal(missRow.status, "failed");
    assert.ok(missRow.error.includes("AD_IMAGE_NOT_FOUND"));

    const magicRow = await db.get(`SELECT status, error FROM notification_queue WHERE user_id = '60003'`);
    assert.equal(magicRow.status, "failed");
    assert.ok(magicRow.error.includes("AD_IMAGE_MAGIC_BYTES_MISMATCH"));

    const avifRow = await db.get(`SELECT status, error FROM notification_queue WHERE user_id = '60004'`);
    assert.equal(avifRow.status, "failed");
    assert.ok(avifRow.error.includes("AD_IMAGE_UNSUPPORTED_FOR_TELEGRAM"));

    const redactRow = await db.get(`SELECT error FROM notification_queue WHERE user_id = '60006'`);
    assert.ok(!redactRow.error.includes("SECRET_BOT_TOKEN_999"), "Bot token must be redacted before DB storage");
    assert.ok(!redactRow.error.includes("my_jwt_secret"), "Bearer token must be redacted before DB storage");
    assert.ok(!redactRow.error.includes("raw_secret"), "Secret query/param value must be redacted before DB storage");
    assert.ok(redactRow.error.includes("bot[REDACTED]"));
    assert.ok(redactRow.error.includes("Bearer [REDACTED]"));
  });

  it("7. Preserves exact phase1 s2s-queue backwards compatibility (dedup, concurrent claimNotificationBatch, ack, ambiguous fail, and LEASE_EXPIRED_MAX_ATTEMPTS)", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, seedUser } = env;
    await seedUser("70001");

    const nq1 = await s2sQueue.enqueueNotification(db, { userId: "70001", type: "price_alert", message: "BTC > 95k", dedupKey: "p1:alert:1", maxAttempts: 2 });
    const nq1Dup = await s2sQueue.enqueueNotification(db, { userId: "70001", type: "price_alert", message: "BTC > 95k", dedupKey: "p1:alert:1", maxAttempts: 2 });
    await s2sQueue.enqueueNotification(db, { userId: "70001", type: "price_alert", message: "ETH > 4k", dedupKey: "p1:alert:2", maxAttempts: 2 });
    await s2sQueue.enqueueNotification(db, { userId: "70001", type: "price_alert", message: "SOL > 200", dedupKey: "p1:alert:3", maxAttempts: 2 });

    assert.equal(nq1.ok, true);
    assert.equal(nq1.deduplicated, false);
    assert.equal(nq1Dup.ok, true);
    assert.equal(nq1Dup.deduplicated, true);

    const crashClaim = await s2sQueue.claimNotificationBatch(db, { workerId: "w_crash", batchSize: 1, leaseTimeoutSeconds: 120 }, { nowSec: 1000 });
    assert.equal(crashClaim.items.length, 1);

    const [concBatchA, concBatchB] = await Promise.all([
      s2sQueue.claimNotificationBatch(db, { workerId: "w_A", batchSize: 1, leaseTimeoutSeconds: 120 }, { nowSec: 1050 }),
      s2sQueue.claimNotificationBatch(db, { workerId: "w_B", batchSize: 1, leaseTimeoutSeconds: 120 }, { nowSec: 1050 }),
    ]);
    const claimedIds = [...concBatchA.items.map((x) => x.id), ...concBatchB.items.map((x) => x.id)];
    assert.equal(claimedIds.length, 2);
    assert.equal(new Set(claimedIds).size, 2);
    assert.ok(!claimedIds.includes(crashClaim.items[0].id));

    const ackRes = await s2sQueue.ackNotification(db, { id: concBatchA.items[0].id, claimToken: concBatchA.claimToken });
    assert.equal(ackRes.ok, true);

    const ambigRes = await s2sQueue.failNotification(
      db,
      { id: concBatchB.items[0].id, claimToken: concBatchB.claimToken, errorText: "Telegram HTTP timeout after write", ambiguousDelivery: true }
    );
    assert.equal(ambigRes.ok, true);
    assert.equal(ambigRes.status, "failed");
    assert.equal(ambigRes.ambiguousDelivery, true);

    const recoveredClaim = await s2sQueue.claimNotificationBatch(db, { workerId: "w_recover", batchSize: 5, leaseTimeoutSeconds: 120 }, { nowSec: 1200 });
    assert.equal(recoveredClaim.items.length, 1);
    assert.equal(recoveredClaim.items[0].id, crashClaim.items[0].id);
    assert.equal(recoveredClaim.items[0].attempts, 2);

    const exhaustedPass = await s2sQueue.claimNotificationBatch(db, { workerId: "w_cleanup", batchSize: 5, leaseTimeoutSeconds: 120 }, { nowSec: 1400 });
    assert.equal(exhaustedPass.expiredExhaustedCount, 1);
    assert.equal(exhaustedPass.items.length, 0);

    const crashedRowFinal = await db.get(`SELECT status, attempts, error FROM notification_queue WHERE id = :id`, { ":id": crashClaim.items[0].id });
    assert.equal(crashedRowFinal.status, "failed");
    assert.equal(crashedRowFinal.attempts, 2);
    assert.equal(crashedRowFinal.error, "LEASE_EXPIRED_MAX_ATTEMPTS");
  });

  it("8. Refreshes wall clock dynamically per item (M-1), aborts expired-lease workers without sending, supports resolveNowSec, and preserves fixed options.nowSec", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser } = env;
    for (const u of ["80001", "80002", "80003", "80004", "80005", "80006"]) {
      await seedUser(u);
    }

    // Part A: Real-clock Date.now() progression WITHOUT options.nowSec or options.resolveNowSec
    const T0 = 1_760_000_000;
    await s2sQueue.enqueueNotification(db, { userId: "80001", channel: "telegram", nowSec: T0, dedupKey: "m1_a1", payload: { text: "Item 1" } });
    await s2sQueue.enqueueNotification(db, { userId: "80002", channel: "telegram", nowSec: T0, dedupKey: "m1_a2", payload: { text: "Item 2" } });
    await s2sQueue.enqueueNotification(db, { userId: "80003", channel: "telegram", nowSec: T0, dedupKey: "m1_a3", payload: { text: "Item 3" } });

    const origDateNow = Date.now;
    let fakeMs = T0 * 1000;
    Date.now = () => fakeMs;
    const sentRealClock = [];
    try {
      const resExpired = await dispatcher.dispatchNotificationBatch(db, {
        workerId: "w_slow",
        leaseTimeoutSeconds: 10,
        batchSize: 10,
        apiClient: {
          async sendMessage(p) {
            sentRealClock.push(p.chat_id);
            if (p.chat_id === "80001") {
              // Post-send timestamp advances to T0 + 2s, then batch pauses past 10s lease -> T0 + 12s
              fakeMs = (T0 + 2) * 1000;
              return { message_id: 801 };
            }
            throw new Error(`Old worker must NEVER send ${p.chat_id} after lease expiry`);
          },
        },
        async onBeforeSendInFlight({ item }) {
          if (item.user_id === "80002") {
            fakeMs = (T0 + 12) * 1000; // Cross 10s lease before item 2 commit
          }
        },
      });

      assert.deepEqual(sentRealClock, ["80001"]);
      assert.equal(resExpired.claimed, 3);
      assert.equal(resExpired.sent, 1);
      assert.equal(resExpired.staleAborted, 2);

      const row1 = await db.get(`SELECT status, processed_at FROM notification_queue WHERE user_id = '80001'`);
      assert.equal(row1.status, "sent");
      assert.equal(row1.processed_at, T0 + 2, "Post-send ackNotification must use fresh post-send timestamp");

      for (const uid of ["80002", "80003"]) {
        const remRow = await db.get(`SELECT status, error FROM notification_queue WHERE user_id = :u`, { ":u": uid });
        assert.equal(remRow.status, "processing");
        assert.equal(remRow.error, null, "Expired items never passed SEND_IN_FLIGHT so remain safely recoverable");
      }

      // Fresh worker picks up expired 80002 and 80003 cleanly at T0 + 15s
      fakeMs = (T0 + 15) * 1000;
      const recoveredCalls = [];
      const resRecovered = await dispatcher.dispatchNotificationBatch(db, {
        workerId: "w_fresh",
        leaseTimeoutSeconds: 10,
        batchSize: 10,
        apiClient: {
          async sendMessage(p) {
            recoveredCalls.push(p.chat_id);
            return { message_id: 802 };
          },
        },
      });
      assert.equal(resRecovered.claimed, 2);
      assert.equal(resRecovered.sent, 2);
      assert.deepEqual(recoveredCalls.sort(), ["80002", "80003"]);
    } finally {
      Date.now = origDateNow;
    }

    // Part B: options.resolveNowSec dynamic clock & post-send next_retry_at accuracy
    const T1 = 1_760_010_000;
    let simClock = T1;
    await s2sQueue.enqueueNotification(db, { userId: "80004", channel: "telegram", nowSec: T1, dedupKey: "m1_b1", maxAttempts: 3, payload: { text: "Retry clock" } });
    await s2sQueue.enqueueNotification(db, { userId: "80005", channel: "telegram", nowSec: T1, dedupKey: "m1_b2", maxAttempts: 3, payload: { text: "Should expire" } });

    const bCalls = [];
    const resResolve = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_resolve",
      leaseTimeoutSeconds: 10,
      resolveNowSec: () => simClock,
      async onBeforeSendInFlight({ item }) {
        if (item.user_id === "80005") {
          simClock = T1 + 12; // Lease expired before item 80005 commit
        }
      },
      apiClient: {
        async sendMessage(p) {
          bCalls.push(p.chat_id);
          if (p.chat_id === "80004") {
            simClock = T1 + 4; // Simulate 4s elapsed during failed send
            throw makeFakeBotApiError("sendMessage", 403, "Forbidden: have no rights to send a message");
          }
          throw new Error("Must not send 80005 after resolveNowSec exceeded lease");
        },
      },
    });
    assert.deepEqual(bCalls, ["80004"]);
    assert.equal(resResolve.retried, 1);
    assert.equal(resResolve.staleAborted, 1);
    const row4 = await db.get(`SELECT status, next_retry_at FROM notification_queue WHERE user_id = '80004'`);
    assert.equal(row4.status, "pending");
    assert.equal(row4.next_retry_at, T1 + 4 + 30, "next_retry_at must use fresh post-send resolveNowSec timestamp");

    // Clean up 80004 and 80005 so Part C claims only 80006
    await db.run(`DELETE FROM notification_queue WHERE user_id IN ('80004', '80005')`);

    // Part C: Explicit options.nowSec preserves fixed deterministic clock even if Date.now() advances
    const T2 = 1_760_020_000;
    await s2sQueue.enqueueNotification(db, { userId: "80006", channel: "telegram", nowSec: T2, dedupKey: "m1_c1", payload: { text: "Fixed clock" } });
    fakeMs = (T2 + 500) * 1000;
    Date.now = () => fakeMs;
    try {
      const resFixed = await dispatcher.dispatchNotificationBatch(db, {
        nowSec: T2,
        leaseTimeoutSeconds: 10,
        apiClient: {
          async sendMessage() {
            fakeMs = (T2 + 900) * 1000;
            return { message_id: 806 };
          },
        },
      });
      assert.equal(resFixed.sent, 1);
      const row6 = await db.get(`SELECT status, processed_at FROM notification_queue WHERE user_id = '80006'`);
      assert.equal(row6.status, "sent");
      assert.equal(row6.processed_at, T2, "Explicit options.nowSec must remain deterministic");
    } finally {
      Date.now = origDateNow;
    }
  });

  it("9. Enforces strict Telegram channel isolation (L-2): default and explicit telegram dispatch never touch or auto-ACK mini_app or unknown channels", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser, nowSec } = env;
    for (const u of ["90001", "90002", "90003", "90004", "90005"]) {
      await seedUser(u);
    }

    await s2sQueue.enqueueNotification(db, {
      userId: "90001",
      channel: "telegram",
      nowSec,
      dedupKey: "l2_tg_default",
      payload: { text: "Telegram default call" },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "90002",
      channel: "mini_app",
      nowSec,
      dedupKey: "l2_miniapp_1",
      payload: { type: "general", message: "Mini app row 1" },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "90003",
      channel: "mini_app",
      nowSec,
      dedupKey: "l2_miniapp_2",
      payload: { type: "general", message: "Mini app row 2" },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "90004",
      channel: "sms",
      nowSec,
      dedupKey: "l2_unknown_sms",
      payload: { type: "general", message: "Unknown channel row" },
    });

    const sentCalls = [];
    const mockApi = {
      async sendMessage(p) {
        sentCalls.push(p.chat_id);
        return { message_id: 900 + sentCalls.length };
      },
    };

    // 1. Call WITHOUT options.channel -> must only claim/send telegram, never ACK mini_app or sms
    const resDefault = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      batchSize: 20,
      apiClient: mockApi,
    });
    assert.equal(resDefault.ok, true);
    assert.equal(resDefault.channel, "telegram");
    assert.equal(resDefault.claimed, 1);
    assert.equal(resDefault.sent, 1);
    assert.deepEqual(sentCalls, ["90001"]);
    assert.equal(
      resDefault.details.some((d) => d.outcome === "sent_non_telegram"),
      false,
      "Must never auto-ACK non-telegram rows as sent_non_telegram"
    );

    // 2. Call WITH explicit unsupported channel ("mini_app" / "sms") -> must fail closed and touch nothing
    const resMiniApp = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      channel: "mini_app",
      apiClient: mockApi,
    });
    assert.equal(resMiniApp.ok, false);
    assert.equal(resMiniApp.error, "UNSUPPORTED_DISPATCH_CHANNEL");
    assert.equal(resMiniApp.claimed, 0);
    assert.equal(resMiniApp.sent, 0);

    const resSms = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      channel: "sms",
      apiClient: mockApi,
    });
    assert.equal(resSms.ok, false);
    assert.equal(resSms.error, "UNSUPPORTED_DISPATCH_CHANNEL");
    assert.equal(resSms.claimed, 0);
    assert.equal(sentCalls.length, 1);

    // 3. Call WITH explicit channel: "telegram" -> only processes new telegram row
    await s2sQueue.enqueueNotification(db, {
      userId: "90005",
      channel: "telegram",
      nowSec,
      dedupKey: "l2_tg_explicit",
      payload: { text: "Telegram explicit call" },
    });
    const resExplicit = await dispatcher.dispatchNotificationBatch(db, {
      nowSec,
      channel: "telegram",
      batchSize: 20,
      apiClient: mockApi,
    });
    assert.equal(resExplicit.ok, true);
    assert.equal(resExplicit.claimed, 1);
    assert.equal(resExplicit.sent, 1);
    assert.deepEqual(sentCalls, ["90001", "90005"]);

    // Verify all filtered channels (mini_app & sms) have status/attempts/claim_token completely untouched
    for (const uid of ["90002", "90003", "90004"]) {
      const r = await db.get(
        `SELECT status, attempts, claim_token, claimed_at, processed_at, error FROM notification_queue WHERE user_id = :u`,
        { ":u": uid }
      );
      assert.equal(r.status, "pending", `Row ${uid} must stay pending`);
      assert.equal(r.attempts, 0, `Row ${uid} attempts must stay 0`);
      assert.equal(r.claim_token, null, `Row ${uid} claim_token must stay null`);
      assert.equal(r.claimed_at, null, `Row ${uid} claimed_at must stay null`);
      assert.equal(r.processed_at, null, `Row ${uid} processed_at must stay null`);
      assert.equal(r.error, null, `Row ${uid} error must stay null`);
    }
  });

  it("10. Fail-closed on invalid, throwing, async, or Promise resolveNowSec / nowSec at batch_init, batch_start, and pre_send without Bot API calls or SEND_IN_FLIGHT (F-M1-01 & F-M1-03)", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser } = env;
    const T0 = 1_760_040_000;
    await seedUser("100001");
    await seedUser("100002");
    await seedUser("100003");
    await seedUser("100004");

    await s2sQueue.enqueueNotification(db, {
      userId: "100001",
      channel: "telegram",
      nowSec: T0,
      dedupKey: "fm1_pre_1",
      payload: { text: "Pre-send guard check" },
    });

    let apiCalls = 0;
    const guardApi = {
      async sendMessage() {
        apiCalls++;
        return { message_id: 9999 };
      },
    };

    // Part A: Invalid options.nowSec & non-function / AsyncFunction options.resolveNowSec fail closed at batch_init
    for (const badFixed of [NaN, Infinity, -Infinity, 0, -10, "1760000000", "bad", { then() {} }]) {
      const rFixed = await dispatcher.dispatchNotificationBatch(db, {
        nowSec: badFixed,
        apiClient: guardApi,
      });
      assert.equal(rFixed.ok, false);
      assert.ok(String(rFixed.error).startsWith("CLOCK_"), `Unexpected error for fixed nowSec: ${rFixed.error}`);
      assert.equal(rFixed.claimed, 0);
      assert.equal(rFixed.sent, 0);
    }

    const rPromFixed = await dispatcher.dispatchNotificationBatch(db, {
      nowSec: Promise.resolve(T0),
      apiClient: guardApi,
    });
    assert.equal(rPromFixed.ok, false);
    assert.equal(rPromFixed.error, "CLOCK_ASYNC_UNSUPPORTED");

    const rNotFn = await dispatcher.dispatchNotificationBatch(db, {
      resolveNowSec: 1760000000,
      apiClient: guardApi,
    });
    assert.equal(rNotFn.ok, false);
    assert.equal(rNotFn.error, "CLOCK_INVALID_RESOLVER");

    const rAsyncFn = await dispatcher.dispatchNotificationBatch(db, {
      resolveNowSec: async () => T0,
      apiClient: guardApi,
    });
    assert.equal(rAsyncFn.ok, false);
    assert.equal(rAsyncFn.error, "CLOCK_ASYNC_UNSUPPORTED");

    // Part B: Invalid return values & sync throw at batch_start (never claims DB rows)
    const invalidProducers = [
      { label: "NaN", fn: () => NaN, expectedCode: "CLOCK_NON_FINITE" },
      { label: "Infinity", fn: () => Infinity, expectedCode: "CLOCK_NON_FINITE" },
      { label: "-Infinity", fn: () => -Infinity, expectedCode: "CLOCK_NON_FINITE" },
      { label: "0", fn: () => 0, expectedCode: "CLOCK_NON_POSITIVE" },
      { label: "-10", fn: () => -10, expectedCode: "CLOCK_NON_POSITIVE" },
      { label: "undefined", fn: () => undefined, expectedCode: "CLOCK_INVALID_TYPE" },
      { label: "null", fn: () => null, expectedCode: "CLOCK_INVALID_TYPE" },
      { label: "numeric string", fn: () => "1760000000", expectedCode: "CLOCK_INVALID_TYPE" },
      { label: "invalid string", fn: () => "bad", expectedCode: "CLOCK_INVALID_TYPE" },
      { label: "resolved Promise", fn: () => Promise.resolve(T0), expectedCode: "CLOCK_ASYNC_UNSUPPORTED" },
      {
        label: "rejected Promise",
        fn: () => Promise.reject(new Error("rejected clock secret bot123456:SECRET_PROM")),
        expectedCode: "CLOCK_ASYNC_UNSUPPORTED",
      },
      {
        label: "sync throw",
        fn: () => {
          throw new Error("clock failed with bot123456:SECRET_SYNC_TOKEN");
        },
        expectedCode: "CLOCK_RESOLVER_THREW",
      },
    ];

    for (const caseSpec of invalidProducers) {
      const rStart = await dispatcher.dispatchNotificationBatch(db, {
        resolveNowSec: caseSpec.fn,
        apiClient: guardApi,
      });
      assert.equal(rStart.ok, false, `batch_start should fail for ${caseSpec.label}`);
      assert.equal(rStart.error, caseSpec.expectedCode);
      assert.equal(rStart.claimed, 0);
      assert.equal(rStart.clockErrors.length, 1);
      assert.equal(rStart.clockError.stage, "batch_start");
      if (rStart.clockError.detail) {
        assert.ok(!rStart.clockError.detail.includes("SECRET_SYNC_TOKEN"), "Clock error detail must redact secrets");
      }
      const rowUnclaimed = await db.get(
        `SELECT status, attempts, claim_token, claimed_at, error FROM notification_queue WHERE user_id = '100001'`
      );
      assert.equal(rowUnclaimed.status, "pending");
      assert.equal(rowUnclaimed.attempts, 0);
      assert.equal(rowUnclaimed.claim_token, null);
      assert.equal(rowUnclaimed.claimed_at, null);
      assert.equal(rowUnclaimed.error, null);
    }

    // Part C: Mid-batch pre_send clock failures after claim -> 0 Bot API calls, 0 SEND_IN_FLIGHT, clean release
    for (const caseSpec of invalidProducers) {
      let step = 0;
      const rPreSend = await dispatcher.dispatchNotificationBatch(db, {
        workerId: `w_presend_${caseSpec.label}`,
        resolveNowSec: () => {
          step++;
          // 1 = batch_start, 2 = item_start, 3 = pre_send
          if (step <= 2) return T0;
          return caseSpec.fn();
        },
        apiClient: guardApi,
      });

      assert.equal(rPreSend.ok, false, `pre_send should fail cleanly for ${caseSpec.label}`);
      assert.equal(rPreSend.error, caseSpec.expectedCode);
      assert.equal(rPreSend.claimed, 1);
      assert.equal(rPreSend.released, 1);
      assert.equal(rPreSend.sent, 0);
      assert.equal(rPreSend.ambiguous, 0);
      assert.equal(rPreSend.clockError.stage, "pre_send");
      assert.ok(rPreSend.clockErrors.length >= 1);
      if (rPreSend.clockError.detail) {
        assert.ok(!rPreSend.clockError.detail.includes("SECRET_SYNC_TOKEN"), "pre_send error detail must redact bot tokens");
      }

      const rowAfterRelease = await db.get(
        `SELECT status, attempts, claim_token, claimed_at, error FROM notification_queue WHERE user_id = '100001'`
      );
      assert.equal(rowAfterRelease.status, "pending", `Row must return to pending after ${caseSpec.label}`);
      assert.equal(rowAfterRelease.attempts, 0, `Attempts must revert to 0 after ${caseSpec.label}`);
      assert.equal(rowAfterRelease.claim_token, null, `claim_token must be cleared after ${caseSpec.label}`);
      assert.equal(rowAfterRelease.claimed_at, null, `claimed_at must be cleared after ${caseSpec.label}`);
      assert.equal(rowAfterRelease.error, null, `No SEND_IN_FLIGHT or error marker allowed after ${caseSpec.label}`);
    }

    assert.equal(apiCalls, 0, "Zero Bot API calls must occur across all invalid pre-claim/pre-send clock cases");

    // Part D: Pre-send release must NOT overwrite claim_token already stolen by another worker
    await db.run(`DELETE FROM notification_queue WHERE user_id = '100001'`);
    await s2sQueue.enqueueNotification(db, {
      userId: "100002",
      channel: "telegram",
      nowSec: T0,
      dedupKey: "fm1_stolen_presend_1",
      payload: { text: "Item 1 ok" },
    });
    await s2sQueue.enqueueNotification(db, {
      userId: "100003",
      channel: "telegram",
      nowSec: T0,
      dedupKey: "fm1_stolen_presend_2",
      payload: { text: "Item 2 stolen before pre_send fail" },
    });

    let hijackStep = 0;
    let triggerPreSendFail = false;
    const rStolenPre = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_old_pre",
      batchSize: 5,
      resolveNowSec: () => {
        hijackStep++;
        if (triggerPreSendFail) return NaN;
        return T0 + hijackStep;
      },
      async onBeforeSendInFlight({ item }) {
        if (item.user_id === "100003") {
          // Simulate competing worker claiming item 2 before old worker's pre_send clock failure triggers release
          await db.run(
            `UPDATE notification_queue SET claim_token = 'competing-token-100003', claimed_at = :cat WHERE id = :id`,
            { ":id": item.id, ":cat": T0 + 20 }
          );
          triggerPreSendFail = true;
        }
      },
      apiClient: {
        async sendMessage(p) {
          assert.equal(p.chat_id, "100002");
          return { message_id: 1002 };
        },
      },
    });
    assert.equal(rStolenPre.ok, false);
    assert.equal(rStolenPre.sent, 1);
    assert.equal(rStolenPre.staleAborted, 1);
    const row100003 = await db.get(
      `SELECT status, claim_token, claimed_at FROM notification_queue WHERE user_id = '100003'`
    );
    assert.equal(row100003.status, "processing");
    assert.equal(row100003.claim_token, "competing-token-100003");
    assert.equal(row100003.claimed_at, T0 + 20);
  });

  it("11. Isolates post-send clock failures from Bot API sendMessage success so ackNotification always runs and never enters Ambiguous (F-M1-01 & F-M1-03)", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser } = env;
    const T0 = 1_760_050_000;

    for (const u of ["110001", "110002", "110003", "110004", "110005"]) {
      await seedUser(u);
    }

    const cases = [
      {
        uid: "110001",
        fault: () => {
          throw new Error("post-send throw bot999888:SECRET_POST_SEND");
        },
        expectedWarn: "CLOCK_RESOLVER_THREW",
        msgId: 7771,
      },
      {
        uid: "110002",
        fault: () => Promise.reject(new Error("post-send rejected promise")),
        expectedWarn: "CLOCK_ASYNC_UNSUPPORTED",
        msgId: 7772,
      },
      {
        uid: "110003",
        fault: () => Promise.resolve(T0 + 99),
        expectedWarn: "CLOCK_ASYNC_UNSUPPORTED",
        msgId: 7773,
      },
      {
        uid: "110004",
        fault: () => NaN,
        expectedWarn: "CLOCK_NON_FINITE",
        msgId: 7774,
      },
    ];

    for (const tc of cases) {
      await db.run(`DELETE FROM notification_queue`);
      await s2sQueue.enqueueNotification(db, {
        userId: tc.uid,
        channel: "telegram",
        nowSec: T0,
        dedupKey: `post_${tc.uid}`,
        payload: { text: "Post-send clock resilience" },
      });

      let postSendArmed = false;
      const preSendTs = T0 + 3;
      let calls = 0;
      const res = await dispatcher.dispatchNotificationBatch(db, {
        workerId: `w_${tc.uid}`,
        resolveNowSec: () => {
          if (postSendArmed) return tc.fault();
          calls++;
          // 1: batch_start (T0), 2: item_start (T0+1), 3: pre_send (T0+3)
          return calls === 3 ? preSendTs : T0 + (calls - 1);
        },
        apiClient: {
          async sendMessage() {
            postSendArmed = true;
            return { message_id: tc.msgId };
          },
        },
      });

      assert.equal(res.sent, 1, `Row ${tc.uid} must be ACKed as sent despite post-send clock fault`);
      assert.equal(res.ambiguous, 0, `Row ${tc.uid} must NEVER enter Ambiguous after successful sendMessage`);
      assert.equal(res.failedPermanent, 0);
      assert.equal(res.retried, 0);
      assert.equal(res.clockErrors.length, 1);
      assert.equal(res.clockErrors[0].stage, "post_send_success");
      assert.equal(res.clockErrors[0].code, tc.expectedWarn);
      assert.equal(res.clockErrors[0].fallbackNowSec, preSendTs);
      if (res.clockErrors[0].detail) {
        assert.ok(!res.clockErrors[0].detail.includes("SECRET_POST_SEND"), "Post-send clock warning must redact bot tokens");
      }
      assert.equal(res.details[0].outcome, "sent");
      assert.equal(res.details[0].clockWarning, tc.expectedWarn);

      const row = await db.get(
        `SELECT status, telegram_message_id, claim_token, processed_at, error FROM notification_queue WHERE user_id = :u`,
        { ":u": tc.uid }
      );
      assert.equal(row.status, "sent");
      assert.equal(row.telegram_message_id, tc.msgId);
      assert.equal(row.claim_token, null);
      assert.equal(row.processed_at, preSendTs);
      assert.equal(row.error, null);
    }

    // Also verify post-send ACK after another worker stole claim_token leaves competitor's claim intact
    await db.run(`DELETE FROM notification_queue`);
    await s2sQueue.enqueueNotification(db, {
      userId: "110005",
      channel: "telegram",
      nowSec: T0,
      dedupKey: "post_stolen_110005",
      payload: { text: "Claim stolen mid-send" },
    });

    let armPostFault = false;
    const resStolenAck = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_slow_ack",
      resolveNowSec: () => {
        if (armPostFault) throw new Error("post-send clock failure");
        return T0 + 1;
      },
      async onDuringSend({ item }) {
        await db.run(
          `UPDATE notification_queue SET claim_token = 'stolen-mid-send-token', claimed_at = :cat WHERE id = :id`,
          { ":id": item.id, ":cat": T0 + 50 }
        );
      },
      apiClient: {
        async sendMessage() {
          armPostFault = true;
          return { message_id: 7775 };
        },
      },
    });
    assert.equal(resStolenAck.sent, 0);
    assert.equal(resStolenAck.ambiguous, 0);
    assert.equal(resStolenAck.staleAborted, 1);
    assert.equal(resStolenAck.details[0].outcome, "ack_claim_mismatch");
    const row110005 = await db.get(
      `SELECT status, claim_token, claimed_at FROM notification_queue WHERE user_id = '110005'`
    );
    assert.equal(row110005.status, "processing");
    assert.equal(row110005.claim_token, "stolen-mid-send-token");
    assert.equal(row110005.claimed_at, T0 + 50);
  });

  it("12. Enforces monotonic clock clamping against backward jumps across pre-send lease checks, post-send ACK, and retry scheduling (F-M1-02 & F-M1-03)", async () => {
    const env = await setupEnv();
    const { db, s2sQueue, dispatcher, seedUser } = env;
    const T0 = 1_760_060_000;

    for (const u of ["120001", "120002", "120003"]) {
      await seedUser(u);
    }

    // Case A: Clock moves backward after advancing at pre_send -> processed_at stays >= monotonic high-water mark (>= claimed_at)
    await s2sQueue.enqueueNotification(db, {
      userId: "120001",
      channel: "telegram",
      nowSec: T0,
      dedupKey: "mono_ack_1",
      payload: { text: "Monotonic ACK" },
    });
    const seqAck = [T0, T0 + 2, T0 + 6, T0 - 500]; // batch_start, item_start, pre_send, post_send_success (backward!)
    let idxAck = 0;
    const resMonoAck = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_mono_ack",
      leaseTimeoutSeconds: 20,
      resolveNowSec: () => seqAck[idxAck++] ?? T0,
      apiClient: {
        async sendMessage() {
          return { message_id: 1201 };
        },
      },
    });
    assert.equal(resMonoAck.sent, 1);
    const rowAck = await db.get(
      `SELECT status, claimed_at, processed_at FROM notification_queue WHERE user_id = '120001'`
    );
    assert.equal(rowAck.status, "sent");
    assert.equal(rowAck.claimed_at, T0);
    assert.equal(rowAck.processed_at, T0 + 6, "Backward clock at post_send_success must clamp to monotonic T0 + 6");
    assert.ok(rowAck.processed_at >= rowAck.claimed_at);

    // Case B: Clock advances past lease expiry, then jumps backward at pre_send -> expired lease stays expired!
    await db.run(`DELETE FROM notification_queue`);
    await s2sQueue.enqueueNotification(db, {
      userId: "120002",
      channel: "telegram",
      nowSec: T0,
      dedupKey: "mono_lease_2",
      payload: { text: "Expired lease cannot be un-expired by clock rollback" },
    });
    // batch_start = T0, item_start = T0 + 15 (past 10s lease!), pre_send = T0 + 1 (backward!)
    const seqLease = [T0, T0 + 15, T0 + 1];
    let idxLease = 0;
    let leaseApiCalls = 0;
    const resMonoLease = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_mono_lease",
      leaseTimeoutSeconds: 10,
      resolveNowSec: () => seqLease[idxLease++] ?? T0,
      apiClient: {
        async sendMessage() {
          leaseApiCalls++;
          return { message_id: 1202 };
        },
      },
    });
    assert.equal(leaseApiCalls, 0, "Backward clock jump at pre_send must NEVER re-validate an expired lease");
    assert.equal(resMonoLease.staleAborted, 1);
    assert.equal(resMonoLease.details[0].outcome, "stale_aborted");

    // Case C: Clock jumps backward on Bot API retry error path (and also handles post_send_error throw gracefully)
    await db.run(`DELETE FROM notification_queue`);
    await s2sQueue.enqueueNotification(db, {
      userId: "120003",
      channel: "telegram",
      nowSec: T0,
      maxAttempts: 3,
      dedupKey: "mono_retry_3",
      payload: { text: "Retry monotonic backoff" },
    });
    // batch_start=T0, item_start=T0+2, pre_send=T0+7, post_send_error=T0-900 (backward!)
    const seqErr = [T0, T0 + 2, T0 + 7, T0 - 900];
    let idxErr = 0;
    const resMonoRetry = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_mono_retry",
      leaseTimeoutSeconds: 20,
      resolveNowSec: () => seqErr[idxErr++] ?? T0,
      apiClient: {
        async sendMessage() {
          throw makeFakeBotApiError("sendMessage", 403, "Forbidden: have no rights to send a message");
        },
      },
    });
    assert.equal(resMonoRetry.retried, 1);
    const rowErr = await db.get(
      `SELECT status, claimed_at, next_retry_at FROM notification_queue WHERE user_id = '120003'`
    );
    assert.equal(rowErr.status, "pending");
    assert.equal(rowErr.next_retry_at, T0 + 7 + 30, "next_retry_at must use monotonic T0 + 7 rather than backward T0 - 900");

    // Case D: post_send_error clock throw falls back safely to pre-send monotonic timestamp and records redacted warning
    await db.run(`DELETE FROM notification_queue`);
    await s2sQueue.enqueueNotification(db, {
      userId: "120003",
      channel: "telegram",
      nowSec: T0,
      maxAttempts: 3,
      dedupKey: "mono_retry_throw_4",
      payload: { text: "Retry throw fallback" },
    });
    let errClockCall = 0;
    let armErrThrow = false;
    const resErrThrow = await dispatcher.dispatchNotificationBatch(db, {
      workerId: "w_err_throw",
      leaseTimeoutSeconds: 20,
      resolveNowSec: () => {
        if (armErrThrow) {
          throw new Error("post_send_error clock broke bot555:SECRET_ERR_TOKEN");
        }
        errClockCall++;
        return errClockCall === 3 ? T0 + 8 : T0 + errClockCall;
      },
      apiClient: {
        async sendMessage() {
          armErrThrow = true;
          throw makeFakeBotApiError("sendMessage", 403, "Forbidden: have no rights to send a message");
        },
      },
    });
    assert.equal(resErrThrow.retried, 1);
    assert.equal(resErrThrow.clockErrors.length, 1);
    assert.equal(resErrThrow.clockErrors[0].stage, "post_send_error");
    assert.equal(resErrThrow.clockErrors[0].code, "CLOCK_RESOLVER_THREW");
    assert.equal(resErrThrow.clockErrors[0].fallbackNowSec, T0 + 8);
    assert.ok(!resErrThrow.clockErrors[0].detail.includes("SECRET_ERR_TOKEN"));
    const rowErrThrow = await db.get(
      `SELECT status, next_retry_at FROM notification_queue WHERE user_id = '120003'`
    );
    assert.equal(rowErrThrow.status, "pending");
    assert.equal(rowErrThrow.next_retry_at, T0 + 8 + 30);
  });
});

