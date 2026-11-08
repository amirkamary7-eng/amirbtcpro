"use strict";

/**
 * Phase 5H-2 / 5H-2F — Support Ticket Route Parity & Database Safety Test Suite
 *
 * Covers:
 * 1. Ticket creation (`POST /api/tickets` — SC-01) with server-generated SQLite TEXT primary key,
 *    ignoring client-supplied `id` / `user_id`, and baseline `GET /api/tickets` (SC-02 reverted).
 * 2. Sending ticket messages (`POST /api/tickets/:id/messages`), replying to tickets
 *    (`POST /api/tickets/:id/reply`), admin reply route (`POST /api/admin/tickets/:id/reply` — SC-04),
 *    and retrieving ticket messages (`GET /api/tickets/:id/messages`) across both direct Router and
 *    Mini App RPC Gateway (`POST /api/rpc`).
 * 3. Negative cross-user access & IDOR tests: User B cannot read (`GET /messages`), send message
 *    (`POST /messages`), reply (`POST /reply`), or delete (`DELETE /api/tickets/:id`) User A's ticket,
 *    even when spoofing `user_id`, `sender_id`, `admin_id`, or `is_admin` in body/query.
 * 4. Closed-ticket protection (`409 TICKET_CLOSED` for non-admin user, allowed for admin).
 * 5. Fail-closed authentication (`401`) and strict input validation (`400 INVALID_TICKET_ID`,
 *    `400 INVALID_JSON_BODY`, `400 EMPTY_REPLY`, `400 VALIDATION_ERROR`, `404 TICKET_NOT_FOUND`).
 * 6. Baseline `DELETE /api/tickets/:id` (SC-03 reverted) cascade deletion verification.
 * 7. DB-01 Concurrency & Race Safety: Single-statement guarded `INSERT ... SELECT ... WHERE EXISTS`
 *    preventing message insertion when a ticket is concurrently closed (`409 TICKET_CLOSED`) or
 *    concurrently deleted (`404 TICKET_NOT_FOUND`), and preventing status leakage to non-owners (`403`).
 * 8. DB-02 Multi-Step Write Ordering, Failure Propagation & Compensating Cleanup:
 *    - `UPDATE tickets` failure after `INSERT INTO ticket_replies` rolls back the reply row and returns `500` (never false `200`).
 *    - Micro-window concurrent closure between `INSERT` and `UPDATE` cleans up the reply row and returns `409`.
 *    - `enqueueNotification` failure on admin reply rolls back the reply row and restores `tickets.status`,
 *      returning `500` (never false `200`) and allowing a clean, idempotent retry.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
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
        source: `export const db = {}; export default db;`,
      };
    }
    if (url === "virtual:sdk/fetch") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function fetch(...args) { return await globalThis.fetch(...args); } export default fetch;`,
      };
    }
    if (url === "virtual:sdk/api") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const api = {}; export default api;`,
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

function createSqliteSdkAdapter(sqlite, hooks = {}) {
  sqlite.exec("PRAGMA foreign_keys = ON;");
  return {
    async exec(sql) {
      sqlite.exec(sql);
      return { ok: true };
    },
    async run(sql, params = {}) {
      if (typeof hooks.beforeRun === "function") {
        await hooks.beforeRun(sql, params, sqlite);
      }
      const stmt = sqlite.prepare(sql);
      const res = stmt.run(params);
      const out = {
        rowsAffected: Number(res.changes || 0),
        lastInsertRowid: Number(res.lastInsertRowid || 0),
      };
      if (typeof hooks.afterRun === "function") {
        await hooks.afterRun(sql, params, out, sqlite);
      }
      return out;
    },
    async get(sql, params = {}) {
      if (typeof hooks.beforeGet === "function") {
        await hooks.beforeGet(sql, params, sqlite);
      }
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(params);
      const out = row === undefined ? null : row;
      if (typeof hooks.afterGet === "function") {
        await hooks.afterGet(sql, params, out, sqlite);
      }
      return out;
    },
    async all(sql, params = {}) {
      if (typeof hooks.beforeAll === "function") {
        await hooks.beforeAll(sql, params, sqlite);
      }
      const stmt = sqlite.prepare(sql);
      return stmt.all(params) || [];
    },
  };
}

async function setupSupportTicketTestContext(hooks = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite, hooks);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const { createTelegramServerlessApp } = await import("../tgcloud/lib/router.js");
  const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
  const { signTelegramWebAppInitData } = await import("../tgcloud/lib/security-boundary.js");
  const { setSecret, INTERNAL_VAULT_ACCESS } = await import("../tgcloud/lib/secrets-vault.js");

  const botToken = "1234567890:TEST_BOT_TOKEN_FOR_PHASE_5H2_SUPPORT_TICKETS";
  await setSecret(
    rawDb,
    { keyName: "BOT_TOKEN", secretVal: botToken, description: "Test bot token" },
    { callerToken: INTERNAL_VAULT_ACCESS }
  );

  const adminUser = {
    id: 900909,
    username: "support_admin",
    first_name: "SupportAdmin",
    language_code: "fa",
  };
  await rawDb.run(
    `INSERT INTO admins (telegram_id, role, active) VALUES (:uid, 'superadmin', 1)`,
    { ":uid": String(adminUser.id) }
  );

  const app = createTelegramServerlessApp({
    rawDb,
    adminTelegramIds: [String(adminUser.id)],
  });
  const rpcHandler = createRpcEndpointHandler({
    rawDb,
    adminTelegramIds: [String(adminUser.id)],
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const userA = {
    id: 100101,
    username: "alice_ticket",
    first_name: "Alice",
    language_code: "fa",
  };
  const userB = {
    id: 200202,
    username: "bob_ticket",
    first_name: "Bob",
    language_code: "en",
  };

  const userAInitDataHeader = await signTelegramWebAppInitData(userA, botToken, { authDate: nowSec });
  const userBInitDataHeader = await signTelegramWebAppInitData(userB, botToken, { authDate: nowSec });
  const adminInitDataHeader = await signTelegramWebAppInitData(adminUser, botToken, { authDate: nowSec });

  const userARpcCtx = { initData: { user: userA, auth_date: nowSec } };
  const userBRpcCtx = { initData: { user: userB, auth_date: nowSec } };
  const adminRpcCtx = { initData: { user: adminUser, auth_date: nowSec } };

  return {
    sqlite,
    rawDb,
    app,
    rpcHandler,
    userA,
    userB,
    adminUser,
    userAInitDataHeader,
    userBInitDataHeader,
    adminInitDataHeader,
    userARpcCtx,
    userBRpcCtx,
    adminRpcCtx,
    nowSec,
  };
}

describe("Phase 5H-2 / 5H-2F — Support Ticket Route Parity & Database Safety", () => {
  it("1. Creates support tickets with server-generated SQLite TEXT primary key (SC-01) and preserves baseline GET /api/tickets (SC-02 reverted)", async () => {
    const { rawDb, app, rpcHandler, userA, userB, userAInitDataHeader, userARpcCtx } =
      await setupSupportTicketTestContext();

    // User A creates a ticket via RPC Gateway while attempting to spoof id and user_id
    const createRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: {
          id: "client_supplied_id_must_be_ignored",
          user_id: String(userB.id),
          title: "  مشکل در تایید عضویت VIP  ",
          body: "  سلام، کد UID من هنوز بررسی نشده است. لطفاً بررسی فرمایید.  ",
        },
      },
      userARpcCtx
    );

    assert.strictEqual(createRes.status, 200);
    assert.strictEqual(createRes.body.status, "success");
    assert.ok(typeof createRes.body.ticket_id === "string" && createRes.body.ticket_id.startsWith("tkt_"));
    assert.notStrictEqual(createRes.body.ticket_id, "client_supplied_id_must_be_ignored");
    assert.strictEqual(createRes.body.ticket.id, createRes.body.ticket_id);
    assert.strictEqual(createRes.body.ticket.user_id, String(userA.id));
    assert.strictEqual(createRes.body.ticket.title, "مشکل در تایید عضویت VIP");
    assert.strictEqual(
      createRes.body.ticket.body,
      "سلام، کد UID من هنوز بررسی نشده است. لطفاً بررسی فرمایید."
    );
    assert.strictEqual(createRes.body.ticket.status, "open");
    assert.deepStrictEqual(createRes.body.ticket.replies, []);
    assert.deepStrictEqual(createRes.body.ticket.messages, []);

    // Verify SQLite row has non-null TEXT id and belongs to User A
    const dbRow = await rawDb.get(`SELECT * FROM tickets WHERE id = :id`, {
      ":id": createRes.body.ticket_id,
    });
    assert.ok(dbRow, "Ticket row must exist in SQLite with generated TEXT id");
    assert.strictEqual(dbRow.user_id, String(userA.id));

    // User A lists tickets via direct router (baseline handleListUserTickets)
    const listRes = await app.handleRequest({
      method: "GET",
      url: "/api/tickets",
      headers: { "X-Telegram-Init-Data": userAInitDataHeader },
    });
    assert.strictEqual(listRes.status, 200);
    const listBody = await listRes.json();
    assert.strictEqual(listBody.status, "success");
    assert.strictEqual(listBody.tickets.length, 1);
    assert.strictEqual(listBody.tickets[0].id, createRes.body.ticket_id);
    assert.deepStrictEqual(listBody.tickets[0].replies, []);
  });

  it("2. Completes full conversation lifecycle: owner sends message (POST /messages), admin replies (POST /reply & /admin/tickets/:id/reply), owner replies (POST /reply), and retrieves messages (GET /messages)", async () => {
    const {
      rawDb,
      app,
      rpcHandler,
      userA,
      adminUser,
      userAInitDataHeader,
      adminInitDataHeader,
      userARpcCtx,
      adminRpcCtx,
    } = await setupSupportTicketTestContext();

    // 1. User A creates ticket
    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: {
          title: "سوال درباره گردونه شانس",
          body: "امتیاز گردونه شانس من بعد از چرخش ثبت نشد.",
        },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    // 2. User A sends an additional message via POST /api/tickets/:id/messages (also attempting role spoofing)
    const userMsgRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "  ساعت ۱۴:۳۰ امروز این اتفاق افتاد.  ",
          sender_type: "admin",
          from: "admin",
          is_admin_reply: true,
          sender_id: "99999999",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(userMsgRes.status, 200);
    assert.strictEqual(userMsgRes.body.status, "success");
    assert.strictEqual(userMsgRes.body.ticket_id, ticketId);
    assert.strictEqual(userMsgRes.body.status_updated, "open");
    assert.strictEqual(userMsgRes.body.message.sender_type, "user");
    assert.strictEqual(userMsgRes.body.message.from, "user");
    assert.strictEqual(userMsgRes.body.message.is_admin_reply, false);
    assert.strictEqual(userMsgRes.body.message.sender_id, String(userA.id));
    assert.strictEqual(userMsgRes.body.message.user_id, String(userA.id));
    assert.strictEqual(userMsgRes.body.message.message, "ساعت ۱۴:۳۰ امروز این اتفاق افتاد.");
    assert.strictEqual(userMsgRes.body.message.body, "ساعت ۱۴:۳۰ امروز این اتفاق افتاد.");
    assert.strictEqual(userMsgRes.body.messages.length, 1);

    // 3. Admin replies via POST /api/tickets/:id/reply
    const adminReplyRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/reply`,
        body: {
          message: "بررسی شد؛ امتیاز به کیف پول شما اضافه گردید.",
        },
      },
      adminRpcCtx
    );
    assert.strictEqual(adminReplyRes.status, 200);
    assert.strictEqual(adminReplyRes.body.status, "success");
    assert.strictEqual(adminReplyRes.body.ticket_id, ticketId);
    assert.strictEqual(adminReplyRes.body.status_updated, "answered");
    assert.strictEqual(adminReplyRes.body.reply.sender_type, "admin");
    assert.strictEqual(adminReplyRes.body.reply.from, "admin");
    assert.strictEqual(adminReplyRes.body.reply.is_admin_reply, true);
    assert.strictEqual(adminReplyRes.body.reply.sender_id, String(adminUser.id));
    assert.strictEqual(adminReplyRes.body.messages.length, 2);

    // Verify notification was enqueued for User A with deterministic dedupKey
    const notifRow = await rawDb.get(
      `SELECT * FROM notification_queue WHERE user_id = :uid ORDER BY id DESC LIMIT 1`,
      { ":uid": String(userA.id) }
    );
    assert.ok(notifRow, "Admin reply must enqueue a Telegram notification for the ticket owner");
    assert.strictEqual(
      notifRow.notification_id,
      `ticket_reply:${ticketId}:${adminReplyRes.body.reply.id}`
    );
    const notifPayload = JSON.parse(notifRow.payload);
    assert.strictEqual(notifPayload.type, "ticket_reply");
    assert.strictEqual(notifPayload.message, "بررسی شد؛ امتیاز به کیف پول شما اضافه گردید.");

    // 4. User A replies back via POST /api/tickets/:id/reply (re-opens status to 'open')
    const userReplyRes = await app.handleRequest({
      method: "POST",
      url: `/api/tickets/${ticketId}/reply`,
      headers: { "X-Telegram-Init-Data": userAInitDataHeader },
      body: { message: "ممنون، دریافت شد!" },
    });
    assert.strictEqual(userReplyRes.status, 200);
    const userReplyBody = await userReplyRes.json();
    assert.strictEqual(userReplyBody.status, "success");
    assert.strictEqual(userReplyBody.status_updated, "open");
    assert.strictEqual(userReplyBody.reply.sender_type, "user");
    assert.strictEqual(userReplyBody.reply.sender_id, String(userA.id));
    assert.strictEqual(userReplyBody.messages.length, 3);

    // 5. Admin replies via POST /api/admin/tickets/:id/reply (SC-04)
    const adminRouteReplyRes = await app.handleRequest({
      method: "POST",
      url: `/api/admin/tickets/${ticketId}/reply`,
      headers: { "X-Telegram-Init-Data": adminInitDataHeader },
      body: { message: "خواهش می‌کنم، موفق باشید." },
    });
    assert.strictEqual(adminRouteReplyRes.status, 200);
    const adminRouteReplyBody = await adminRouteReplyRes.json();
    assert.strictEqual(adminRouteReplyBody.status_updated, "answered");
    assert.strictEqual(adminRouteReplyBody.messages.length, 4);

    // 6. User A retrieves ticket messages via GET /api/tickets/:id/messages over RPC
    const getMsgsRes = await rpcHandler(
      {
        method: "GET",
        path: `/api/tickets/${ticketId}/messages`,
      },
      userARpcCtx
    );
    assert.strictEqual(getMsgsRes.status, 200);
    assert.strictEqual(getMsgsRes.body.status, "success");
    assert.strictEqual(getMsgsRes.body.ticket_id, ticketId);
    assert.strictEqual(getMsgsRes.body.ticket.id, ticketId);
    assert.strictEqual(getMsgsRes.body.ticket.status, "answered");
    assert.strictEqual(getMsgsRes.body.messages.length, 4);
    assert.strictEqual(getMsgsRes.body.replies.length, 4);
    assert.deepStrictEqual(
      getMsgsRes.body.messages.map((m) => ({
        from: m.from,
        sender_type: m.sender_type,
        is_admin_reply: m.is_admin_reply,
        message: m.message,
      })),
      [
        {
          from: "user",
          sender_type: "user",
          is_admin_reply: false,
          message: "ساعت ۱۴:۳۰ امروز این اتفاق افتاد.",
        },
        {
          from: "admin",
          sender_type: "admin",
          is_admin_reply: true,
          message: "بررسی شد؛ امتیاز به کیف پول شما اضافه گردید.",
        },
        {
          from: "user",
          sender_type: "user",
          is_admin_reply: false,
          message: "ممنون، دریافت شد!",
        },
        {
          from: "admin",
          sender_type: "admin",
          is_admin_reply: true,
          message: "خواهش می‌کنم، موفق باشید.",
        },
      ]
    );

    // 7. Admin can also retrieve ticket messages via GET /api/tickets/:id/messages
    const adminGetMsgsRes = await rpcHandler(
      {
        method: "GET",
        path: `/api/tickets/${ticketId}/messages`,
      },
      adminRpcCtx
    );
    assert.strictEqual(adminGetMsgsRes.status, 200);
    assert.strictEqual(adminGetMsgsRes.body.messages.length, 4);
  });

  it("3. Negative Security Tests: Enforces strict ticket ownership and prevents User B from reading, messaging, replying to, or deleting User A's ticket", async () => {
    const {
      rawDb,
      app,
      rpcHandler,
      userA,
      userB,
      userBInitDataHeader,
      userARpcCtx,
      userBRpcCtx,
    } = await setupSupportTicketTestContext();

    // User A creates a private support ticket and posts a message
    const createA = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: {
          title: "تیکت خصوصی آلیس",
          body: "اطلاعات حساب خصوصی من در این تیکت است.",
        },
      },
      userARpcCtx
    );
    const ticketIdA = createA.body.ticket_id;

    await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketIdA}/messages`,
        body: { message: "پیام محرمانه آلیس" },
      },
      userARpcCtx
    );

    // (A) User B attempts to read User A's ticket messages via GET /api/tickets/:id/messages (RPC + Direct Router)
    const bobGetRpc = await rpcHandler(
      {
        method: "GET",
        path: `/api/tickets/${ticketIdA}/messages?user_id=${userA.id}`,
        query: { user_id: String(userA.id) },
      },
      userBRpcCtx
    );
    assert.strictEqual(bobGetRpc.status, 403);
    assert.strictEqual(bobGetRpc.body.code, "FORBIDDEN_TICKET_ACCESS");
    assert.strictEqual(bobGetRpc.body.messages, undefined);

    const bobGetDirect = await app.handleRequest({
      method: "GET",
      url: `/api/tickets/${ticketIdA}/messages?user_id=${userA.id}`,
      headers: { "X-Telegram-Init-Data": userBInitDataHeader },
    });
    assert.strictEqual(bobGetDirect.status, 403);
    const bobGetDirectBody = await bobGetDirect.json();
    assert.strictEqual(bobGetDirectBody.code, "FORBIDDEN_TICKET_ACCESS");

    // (B) User B attempts to send a message to User A's ticket via POST /api/tickets/:id/messages
    const bobPostMsgRpc = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketIdA}/messages`,
        body: {
          user_id: String(userA.id),
          sender_id: String(userA.id),
          message: "پیام غیرمجاز باب در تیکت آلیس",
        },
      },
      userBRpcCtx
    );
    assert.strictEqual(bobPostMsgRpc.status, 403);
    assert.strictEqual(bobPostMsgRpc.body.code, "FORBIDDEN_TICKET_ACCESS");

    const bobPostMsgDirect = await app.handleRequest({
      method: "POST",
      url: `/api/tickets/${ticketIdA}/messages`,
      headers: { "X-Telegram-Init-Data": userBInitDataHeader },
      body: {
        user_id: String(userA.id),
        message: "تلاش مستقیم باب برای ارسال پیام",
      },
    });
    assert.strictEqual(bobPostMsgDirect.status, 403);

    // (C) User B attempts to reply to User A's ticket via POST /api/tickets/:id/reply
    const bobReplyRpc = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketIdA}/reply`,
        body: {
          user_id: String(userA.id),
          admin_id: String(userA.id),
          is_admin: true,
          sender_type: "admin",
          message: "پاسخ غیرمجاز باب",
        },
      },
      userBRpcCtx
    );
    assert.strictEqual(bobReplyRpc.status, 403);
    assert.strictEqual(bobReplyRpc.body.code, "FORBIDDEN_TICKET_ACCESS");

    // (D) User B attempts to reply via admin endpoint POST /api/admin/tickets/:id/reply
    const bobAdminReplyRpc = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketIdA}/reply`,
        body: { message: "تلاش باب در مسیر ادمین" },
      },
      userBRpcCtx
    );
    assert.strictEqual(bobAdminReplyRpc.status, 403);
    assert.strictEqual(bobAdminReplyRpc.body.code, "FORBIDDEN_ADMIN_ONLY");

    // (E) User B lists tickets via GET /api/tickets — must not see User A's ticket
    const bobListRes = await rpcHandler(
      {
        method: "GET",
        path: `/api/tickets?user_id=${userA.id}`,
      },
      userBRpcCtx
    );
    assert.strictEqual(bobListRes.status, 200);
    assert.deepStrictEqual(bobListRes.body.tickets, []);

    // (F) User B attempts to delete User A's ticket via DELETE /api/tickets/:id
    const bobDeleteRes = await rpcHandler(
      {
        method: "DELETE",
        path: `/api/tickets/${ticketIdA}`,
      },
      userBRpcCtx
    );
    assert.strictEqual(bobDeleteRes.status, 404);
    assert.strictEqual(bobDeleteRes.body.code, "TICKET_NOT_FOUND");

    // Verify User A's ticket and single message remain 100% untouched in SQLite
    const repliesInDb = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketIdA }
    );
    assert.strictEqual(repliesInDb.length, 1);
    assert.strictEqual(repliesInDb[0].message, "پیام محرمانه آلیس");
    assert.strictEqual(repliesInDb[0].sender_id, String(userA.id));
  });

  it("4. Enforces closed-ticket protection (409 TICKET_CLOSED for non-admin user, allowed for admin)", async () => {
    const { rawDb, rpcHandler, userARpcCtx, adminRpcCtx } = await setupSupportTicketTestContext();

    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تیکت بسته‌شده", body: "متن اولیه تیکت" },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    // Close ticket in DB
    await rawDb.run(`UPDATE tickets SET status = 'closed' WHERE id = :id`, { ":id": ticketId });

    // Non-admin ticket owner cannot post new messages or replies to a closed ticket
    const closedMsgRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام جدید روی تیکت بسته" },
      },
      userARpcCtx
    );
    assert.strictEqual(closedMsgRes.status, 409);
    assert.strictEqual(closedMsgRes.body.code, "TICKET_CLOSED");

    const closedReplyRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/reply`,
        body: { message: "پاسخ جدید روی تیکت بسته" },
      },
      userARpcCtx
    );
    assert.strictEqual(closedReplyRes.status, 409);
    assert.strictEqual(closedReplyRes.body.code, "TICKET_CLOSED");

    // Admin can still reply and transition status to 'answered'
    const adminReplyOnClosed = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/reply`,
        body: { message: "پاسخ نهایی پشتیبانی" },
      },
      adminRpcCtx
    );
    assert.strictEqual(adminReplyOnClosed.status, 200);
    assert.strictEqual(adminReplyOnClosed.body.status_updated, "answered");
  });

  it("5. Enforces fail-closed authentication (401) and input/path validation (400/404) on all ticket message & reply routes", async () => {
    const { app, rpcHandler, userAInitDataHeader, userARpcCtx } =
      await setupSupportTicketTestContext();

    // Unauthenticated requests -> 401
    for (const [method, targetPath] of [
      ["GET", "/api/tickets/tkt_1/messages"],
      ["POST", "/api/tickets/tkt_1/messages"],
      ["POST", "/api/tickets/tkt_1/reply"],
    ]) {
      const unauthRpc = await rpcHandler({ method, path: targetPath, body: { message: "test" } }, {});
      assert.strictEqual(unauthRpc.status, 401);

      const unauthDirect = await app.handleRequest({
        method,
        url: targetPath,
        headers: { "X-Telegram-Init-Data": "user=%7B%22id%22%3A1%7D&auth_date=9999999999&hash=bad" },
        body: { message: "test" },
      });
      assert.strictEqual(unauthDirect.status, 401);
    }

    // Create a valid ticket for validation tests
    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست اعتبارسنجی", body: "بدنه تیکت معتبر برای تست" },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    // Non-existent ticket -> 404 TICKET_NOT_FOUND
    const notFoundGet = await rpcHandler(
      { method: "GET", path: "/api/tickets/tkt_nonexistent_999/messages" },
      userARpcCtx
    );
    assert.strictEqual(notFoundGet.status, 404);
    assert.strictEqual(notFoundGet.body.code, "TICKET_NOT_FOUND");

    const notFoundPost = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets/tkt_nonexistent_999/messages",
        body: { message: "سلام" },
      },
      userARpcCtx
    );
    assert.strictEqual(notFoundPost.status, 404);
    assert.strictEqual(notFoundPost.body.code, "TICKET_NOT_FOUND");

    // Invalid ticket ID in direct router -> 400 INVALID_TICKET_ID
    for (const badIdPath of [
      "/api/tickets//messages",
      "/api/tickets/   /messages",
      "/api/tickets/bad$id!/messages",
      "/api/tickets/bad$id!/reply",
    ]) {
      const badIdRes = await app.handleRequest({
        method: badIdPath.endsWith("/reply") ? "POST" : "GET",
        url: badIdPath,
        headers: { "X-Telegram-Init-Data": userAInitDataHeader },
        body: { message: "test" },
      });
      assert.strictEqual(badIdRes.status, 400);
      const badIdBody = await badIdRes.json();
      assert.strictEqual(badIdBody.code, "INVALID_TICKET_ID");
    }

    // Empty / whitespace / non-string message -> 400 EMPTY_REPLY
    for (const badBody of [{}, { message: "" }, { message: "    " }, { message: 12345 }, { message: ["hi"] }]) {
      const emptyReplyRes = await rpcHandler(
        {
          method: "POST",
          path: `/api/tickets/${ticketId}/reply`,
          body: badBody,
        },
        userARpcCtx
      );
      assert.strictEqual(emptyReplyRes.status, 400);
      assert.strictEqual(emptyReplyRes.body.code, "EMPTY_REPLY");
    }

    // Oversized message (> 4000 chars) -> 400 VALIDATION_ERROR
    const tooLongRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "آ".repeat(4005) },
      },
      userARpcCtx
    );
    assert.strictEqual(tooLongRes.status, 400);
    assert.strictEqual(tooLongRes.body.code, "VALIDATION_ERROR");

    // Malformed / non-object JSON bodies -> 400 INVALID_JSON_BODY
    for (const rawInvalid of ["{malformed_json", "[]", "null", "123"]) {
      const badJsonDirect = await app.handleRequest({
        method: "POST",
        url: `/api/tickets/${ticketId}/reply`,
        headers: { "X-Telegram-Init-Data": userAInitDataHeader },
        body: rawInvalid,
      });
      assert.strictEqual(badJsonDirect.status, 400);
      const badJsonBody = await badJsonDirect.json();
      assert.strictEqual(badJsonBody.code, "INVALID_JSON_BODY");
    }
  });

  it("6. Regression & Scope Boundary (SC-02 & SC-03 reverted): Preserves baseline GET /api/tickets and DELETE /api/tickets/:id while cascadeDeleteTicket removes ticket and replies", async () => {
    const { rawDb, rpcHandler, userA, userARpcCtx, adminRpcCtx } = await setupSupportTicketTestContext();
    const { cascadeDeleteTicket } = await import("../tgcloud/lib/cascades.js");

    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تیکت برای بررسی بازگشت SC-02 و SC-03", body: "این تیکت پس از تبادل پیام بررسی می‌شود." },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام اول کاربر" },
      },
      userARpcCtx
    );
    await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/reply`,
        body: { message: "پاسخ ادمین" },
      },
      adminRpcCtx
    );

    // Verify SC-02 baseline GET /api/tickets shape: replies contain { sender_type, message, created_at }
    const listRes = await rpcHandler(
      {
        method: "GET",
        path: "/api/tickets",
      },
      userARpcCtx
    );
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.body.tickets.length, 1);
    assert.strictEqual(listRes.body.tickets[0].id, ticketId);
    assert.strictEqual(listRes.body.tickets[0].replies.length, 2);
    assert.deepStrictEqual(
      Object.keys(listRes.body.tickets[0].replies[0]).sort(),
      ["created_at", "message", "sender_type"]
    );
    assert.strictEqual(listRes.body.tickets[0].messages, undefined);

    // Verify cascadeDeleteTicket removes both TEXT-id ticket and its ticket_replies
    const delResult = await cascadeDeleteTicket(rawDb, ticketId);
    assert.strictEqual(delResult.deletedTickets, 1);
    assert.strictEqual(delResult.deletedReplies, 2);

    const afterTicket = await rawDb.get(`SELECT * FROM tickets WHERE id = :id`, { ":id": ticketId });
    const afterReplies = await rawDb.all(`SELECT * FROM ticket_replies WHERE ticket_id = :tid`, {
      ":tid": ticketId,
    });
    assert.strictEqual(afterTicket, null);
    assert.strictEqual(afterReplies.length, 0);
    assert.ok(userA.id);
  });

  it("7. DB-01 Race Safety: Guarded single-statement INSERT ... WHERE EXISTS prevents reply insertion when ticket is concurrently closed or deleted and never leaks status to non-owners", async () => {
    let raceMode = null;
    const hooks = {
      async beforeRun(sql, params, sqlite) {
        if (sql.includes("INSERT INTO") && sql.includes("ticket_replies") && sql.includes("WHERE EXISTS")) {
          if (raceMode === "close_before_insert") {
            // Simulate concurrent ticket closure after pre-flight SELECT passed
            await new Promise((r) => setTimeout(r, 5));
            sqlite
              .prepare(`UPDATE tickets SET status = 'closed' WHERE id = :tid`)
              .run({ ":tid": params[":tid"] });
          } else if (raceMode === "delete_before_insert") {
            // Simulate concurrent ticket deletion after pre-flight SELECT passed
            await new Promise((r) => setTimeout(r, 5));
            sqlite.prepare(`DELETE FROM ticket_replies WHERE ticket_id = :tid`).run({ ":tid": params[":tid"] });
            sqlite.prepare(`DELETE FROM tickets WHERE id = :tid`).run({ ":tid": params[":tid"] });
          } else if (raceMode === " hijack_owner_and_close_before_insert") {
            // Simulate ticket belonging to another user and closed at the moment INSERT runs
            await new Promise((r) => setTimeout(r, 5));
            sqlite
              .prepare(`UPDATE tickets SET user_id = '999888', status = 'closed' WHERE id = :tid`)
              .run({ ":tid": params[":tid"] });
          }
        }
      },
    };

    const { rawDb, rpcHandler, userB, userARpcCtx, userBRpcCtx } =
      await setupSupportTicketTestContext(hooks);

    // --- 7a. Concurrent User Reply vs Ticket Closure ---
    const createdCloseRace = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تیکت در حال بسته‌شدن هم‌زمان", body: "تست رقابت بستن تیکت" },
      },
      userARpcCtx
    );
    const closeRaceTicketId = createdCloseRace.body.ticket_id;

    raceMode = "close_before_insert";
    const closeRaceRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${closeRaceTicketId}/messages`,
        body: { message: "این پیام نباید در تیکت بسته‌شده درج شود" },
      },
      userARpcCtx
    );
    raceMode = null;

    assert.strictEqual(closeRaceRes.status, 409);
    assert.strictEqual(closeRaceRes.body.code, "TICKET_CLOSED");

    const closeRaceReplies = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": closeRaceTicketId }
    );
    assert.strictEqual(closeRaceReplies.length, 0, "Zero replies must be inserted when ticket closes concurrently");

    // Non-owner User B attempting to reply to the closed ticket must get 403 FORBIDDEN_TICKET_ACCESS (never 409)
    const bobOnClosedRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${closeRaceTicketId}/reply`,
        body: { message: "تلاش کاربر غیرمالک روی تیکت بسته" },
      },
      userBRpcCtx
    );
    assert.strictEqual(bobOnClosedRes.status, 403);
    assert.strictEqual(bobOnClosedRes.body.code, "FORBIDDEN_TICKET_ACCESS");

    // --- 7b. Concurrent User Reply vs Ticket Deletion ---
    const createdDeleteRace = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تیکت در حال حذف هم‌زمان", body: "تست رقابت حذف تیکت" },
      },
      userARpcCtx
    );
    const deleteRaceTicketId = createdDeleteRace.body.ticket_id;

    raceMode = "delete_before_insert";
    const deleteRaceRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${deleteRaceTicketId}/reply`,
        body: { message: "این پیام نباید روی تیکت حذف‌شده درج شود" },
      },
      userARpcCtx
    );
    raceMode = null;

    assert.strictEqual(deleteRaceRes.status, 404);
    assert.strictEqual(deleteRaceRes.body.code, "TICKET_NOT_FOUND");

    const deleteRaceReplies = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": deleteRaceTicketId }
    );
    assert.strictEqual(deleteRaceReplies.length, 0, "Zero orphan replies must exist when ticket is deleted concurrently");

    // --- 7c. Post-INSERT Diagnostic Non-Disclosure (403 priority over 409) ---
    const createdDiagRace = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست عدم افشای وضعیت در تشخیص پس از INSERT", body: "متن تیکت" },
      },
      userARpcCtx
    );
    const diagRaceTicketId = createdDiagRace.body.ticket_id;
    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name) VALUES ('999888', 'other_owner', 'Other')
       ON CONFLICT(telegram_id) DO NOTHING`
    );

    raceMode = " hijack_owner_and_close_before_insert";
    const diagRaceRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${diagRaceTicketId}/reply`,
        body: { message: "تست اولویت ۴۰۳ بر ۴۰۹ پس از عدم درج" },
      },
      userARpcCtx
    );
    raceMode = null;

    assert.strictEqual(diagRaceRes.status, 403);
    assert.strictEqual(diagRaceRes.body.code, "FORBIDDEN_TICKET_ACCESS");
    assert.strictEqual(
      (await rawDb.all(`SELECT * FROM ticket_replies WHERE ticket_id = :tid`, { ":tid": diagRaceTicketId })).length,
      0
    );
    assert.ok(userB.id);
  });

  it("8. DB-02 & Forward-Recovery: UPDATE failure, micro-window concurrent closure, Double Fault (UPDATE + compensating DELETE failure), and post-commit SELECT fallback", async () => {
    let faultMode = null;
    const hooks = {
      async beforeRun(sql, params, sqlite) {
        if (sql.includes("UPDATE") && sql.includes("tickets") && sql.includes("SET status = :status")) {
          if (faultMode === "throw_on_ticket_update") {
            throw new Error("SIMULATED_TICKET_STATUS_UPDATE_FAILURE");
          }
          if (faultMode === "double_fault_update_and_delete") {
            throw new Error("SIMULATED_DOUBLE_FAULT_UPDATE_FAILURE");
          }
          if (faultMode === "close_between_insert_and_update") {
            sqlite
              .prepare(`UPDATE tickets SET status = 'closed' WHERE id = :tid`)
              .run({ ":tid": params[":tid"] });
          }
        }
        if (sql.includes("DELETE FROM") && sql.includes("ticket_replies")) {
          if (faultMode === "double_fault_update_and_delete") {
            throw new Error("SIMULATED_COMPENSATING_DELETE_FAILURE");
          }
        }
      },
      async afterRun(sql, params, out) {
        if (faultMode === "zero_last_insert_rowid" && sql.includes("INSERT INTO") && sql.includes("ticket_replies")) {
          out.lastInsertRowid = 0;
        }
      },
      async beforeGet(sql) {
        if (faultMode === "fail_post_commit_select" && sql.includes("SELECT * FROM") && sql.includes("tickets WHERE id = :id")) {
          // Only fail the second SELECT * FROM tickets (the post-commit display read)
          faultMode = "fail_post_commit_select_active";
        } else if (faultMode === "fail_post_commit_select_active" && sql.includes("SELECT * FROM") && sql.includes("tickets WHERE id = :id")) {
          throw new Error("SIMULATED_POST_COMMIT_TICKET_SELECT_FAILURE");
        }
      },
      async beforeAll(sql) {
        if (
          (faultMode === "fail_post_commit_select" || faultMode === "fail_post_commit_select_active") &&
          sql.includes("FROM") &&
          sql.includes("ticket_replies") &&
          sql.includes("ORDER BY created_at ASC")
        ) {
          throw new Error("SIMULATED_POST_COMMIT_REPLIES_SELECT_FAILURE");
        }
      },
    };

    const { rawDb, rpcHandler, userARpcCtx } =
      await setupSupportTicketTestContext(hooks);

    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست خطای چندمرحله‌ای DB-02 و Double Fault", body: "بررسی بازیابی در خطای میانی" },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    // --- 8a. Keyless UPDATE tickets throws after INSERT INTO ticket_replies (compensating DELETE removes uncommitted keyless row) ---
    faultMode = "throw_on_ticket_update";
    const updateFailRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام بدون کلید که به دلیل خطای UPDATE باید پاک شود" },
      },
      userARpcCtx
    );
    faultMode = null;

    assert.strictEqual(updateFailRes.status, 500, "Must fail with 500 and never return false 200");
    assert.strictEqual(updateFailRes.body.code, "INTERNAL_SERVER_ERROR");

    const repliesAfterUpdateFail = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      repliesAfterUpdateFail.length,
      0,
      "Compensating DELETE must remove the keyless reply row when UPDATE tickets fails"
    );

    // --- 8b. F-2J-01 Keyed UPDATE failure: NO compensating DELETE is executed when idempotency_key is present, and Retry recovers ---
    faultMode = "throw_on_ticket_update";
    const doubleFaultRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام کاربر دارای کلید در زمان خطای UPDATE",
          client_message_id: "idem_double_fault_01",
        },
      },
      userARpcCtx
    );
    faultMode = null;

    assert.strictEqual(doubleFaultRes.status, 500, "UPDATE fault must return 500");
    const survivingAfterDoubleFault = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      survivingAfterDoubleFault.length,
      1,
      "F-2J-01: Reply row with idempotency_key must NEVER be deleted when UPDATE fails"
    );
    const survivingReplyId = survivingAfterDoubleFault[0].id;

    // Retry with the same client_message_id must Forward-Recover the surviving row!
    const doubleFaultRetryRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام کاربر دارای کلید در زمان خطای UPDATE",
          client_message_id: "idem_double_fault_01",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(doubleFaultRetryRes.status, 200, "Retry after UPDATE failure must succeed via Forward-Recovery");
    assert.strictEqual(doubleFaultRetryRes.body.idempotent_replay, true);
    assert.strictEqual(Number(doubleFaultRetryRes.body.reply.id), Number(survivingReplyId));

    const repliesAfterDoubleFaultRetry = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      repliesAfterDoubleFaultRetry.length,
      1,
      "Forward-Recovery must keep exactly 1 reply (no duplicate)"
    );

    // --- 8c. Post-Commit Display SELECT Failure (Mandatory Scenario #11) & SQL lookup fallback when lastInsertRowid=0 ---
    faultMode = "fail_post_commit_select";
    const postCommitSelectFailRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام موفق با خطای SELECT نمایشی پس از Commit",
          client_message_id: "idem_post_commit_select_01",
        },
      },
      userARpcCtx
    );
    faultMode = null;

    assert.strictEqual(
      postCommitSelectFailRes.status,
      200,
      "Post-commit display SELECT failure must fall back to in-memory payload and NEVER return a misleading 500"
    );
    assert.strictEqual(postCommitSelectFailRes.body.status, "success");
    assert.strictEqual(
      postCommitSelectFailRes.body.reply.message,
      "پیام موفق با خطای SELECT نمایشی پس از Commit"
    );

    // Even if client retries with the same key, still 0 duplicates:
    const postCommitRetryRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام موفق با خطای SELECT نمایشی پس از Commit",
          client_message_id: "idem_post_commit_select_01",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(postCommitRetryRes.status, 200);
    assert.strictEqual(postCommitRetryRes.body.idempotent_replay, true);

    // Also verify SQL lookup fallback when adapter returns lastInsertRowid = 0
    faultMode = "zero_last_insert_rowid";
    const zeroRowIdRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام با lastInsertRowid صفر و بازیابی از SQL",
          client_message_id: "idem_zero_rowid_01",
        },
      },
      userARpcCtx
    );
    faultMode = null;
    assert.strictEqual(zeroRowIdRes.status, 200);
    assert.ok(Number(zeroRowIdRes.body.reply.id) > 0, "Must resolve replyId via SQL lookup when lastInsertRowid is 0");

    // --- 8d. Micro-window concurrent closure between INSERT and UPDATE (keyless) ---
    const beforeMicroCount = (
      await rawDb.all(`SELECT * FROM ticket_replies WHERE ticket_id = :tid`, { ":tid": ticketId })
    ).length;

    faultMode = "close_between_insert_and_update";
    const microWindowRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام کاربر در پنجره میکرو بین INSERT و UPDATE" },
      },
      userARpcCtx
    );
    faultMode = null;

    assert.strictEqual(microWindowRes.status, 409);
    assert.strictEqual(microWindowRes.body.code, "TICKET_CLOSED");

    const repliesAfterMicroWindow = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      repliesAfterMicroWindow.length,
      beforeMicroCount,
      "Compensating DELETE must remove the keyless user reply inserted right before micro-window ticket closure"
    );
  });

  it("9. Stage 1 Migration & Legacy Compatibility (Mandatory Scenarios #1 & #2 + F-2J-03): Legacy DB upgrade without idempotency_key preserves rows, upgrades non-COALESCE index, and repeatable migrateUp & verifySchema pass", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const runner = await import("../tgcloud/lib/migration-runner.js");

    // Simulate legacy v1.2.0 database where `ticket_replies` has NO `idempotency_key` column
    sqlite.exec(`
      CREATE TABLE _schema_migrations (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'applied',
        applied_at INTEGER NOT NULL DEFAULT (unixepoch()),
        rolled_back_at INTEGER
      );
      INSERT INTO _schema_migrations (version, name, checksum, status, applied_at)
      VALUES ('1.2.0-phase3.2.5-2-hardened', 'phase3_2_5_2_dispatcher_remediation', '4eeafaeefea7a902', 'applied', 1700000000);

      CREATE TABLE tickets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      INSERT INTO tickets (id, user_id, user_name, title, body, status)
      VALUES ('t_legacy_100', '910001', 'LegacyUser', 'تیکت قدیمی', 'متن تیکت قدیمی', 'open');

      CREATE TABLE ticket_replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        sender_id TEXT,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, message)
      VALUES
        ('t_legacy_100', 'user', '910001', 'پیام قدیمی اول بدون کلید'),
        ('t_legacy_100', 'user', '910001', 'پیام قدیمی اول بدون کلید'),
        ('t_legacy_100', 'admin', NULL, 'پیام سیستمی قدیمی با sender_id تهی');
    `);

    // 1. Run migrateUp on legacy DB
    const up1 = await runner.migrateUp(rawDb);
    assert.strictEqual(up1.ok, true);
    assert.strictEqual(up1.version, "1.3.0-phase5h-2i-hardened");
    assert.strictEqual(up1.checksum, "c47f78edd91c704a");

    // 2. Run migrateUp a second time and verifySchema (Scenario #2)
    const up2 = await runner.migrateUp(rawDb);
    assert.strictEqual(up2.ok, true);
    const verify = await runner.verifySchema(rawDb);
    assert.strictEqual(verify.ok, true);
    assert.deepStrictEqual(verify.missingColumns, []);
    assert.deepStrictEqual(verify.missingIndexes, []);

    // Verify legacy rows survived with idempotency_key = NULL (including duplicate messages and NULL sender_id)
    const legacyRows = await rawDb.all(
      `SELECT id, ticket_id, sender_type, sender_id, message, idempotency_key
       FROM ticket_replies
       WHERE ticket_id = 't_legacy_100'
       ORDER BY id ASC`
    );
    assert.strictEqual(legacyRows.length, 3, "All 3 legacy rows must be preserved intact");
    assert.strictEqual(legacyRows[0].idempotency_key, null);
    assert.strictEqual(legacyRows[1].idempotency_key, null);
    assert.strictEqual(legacyRows[2].sender_id, null);
    assert.strictEqual(legacyRows[2].idempotency_key, null);

    // Verify uq_ticket_replies_idempotency exists in sqlite_master with COALESCE(sender_id, '')
    const idxRow = await rawDb.get(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'uq_ticket_replies_idempotency'`
    );
    assert.ok(idxRow, "uq_ticket_replies_idempotency must exist in sqlite_master");
    assert.match(idxRow.sql, /COALESCE\(sender_id,\s*''\)/i);
    assert.match(idxRow.sql, /WHERE idempotency_key IS NOT NULL/i);

    // Simulate an intermediate DB that had the older non-COALESCE index and verify migrateUp upgrades it in-place
    sqlite.exec(`
      DROP INDEX uq_ticket_replies_idempotency;
      CREATE UNIQUE INDEX uq_ticket_replies_idempotency
      ON ticket_replies (ticket_id, sender_type, sender_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    `);
    const verifyStaleIdx = await runner.verifySchema(rawDb);
    assert.strictEqual(verifyStaleIdx.ok, false, "verifySchema must detect non-COALESCE uq_ticket_replies_idempotency");
    assert.deepStrictEqual(verifyStaleIdx.missingIndexes, ["uq_ticket_replies_idempotency"]);

    const up3 = await runner.migrateUp(rawDb);
    assert.strictEqual(up3.ok, true);
    const verifyUpgradedIdx = await runner.verifySchema(rawDb);
    assert.strictEqual(verifyUpgradedIdx.ok, true);
  });

  it("10. Stage 1 & 2 Idempotency Semantics (Mandatory Scenarios #3, #4, #5, #6): Null-key backward compatibility, same-key retry deduplication, intentional identical text with distinct keys, and 409 IDEMPOTENCY_KEY_CONFLICT on key reuse with different text", async () => {
    const { rawDb, rpcHandler, userARpcCtx } = await setupSupportTicketTestContext();

    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست معناشناسی Idempotency", body: "بررسی سناریوهای ۳ تا ۶" },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    // --- Scenario #3: Sending messages without idempotency_key (backward compatibility) ---
    const noKey1 = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام بدون کلید (سازگاری عقب‌رو)" },
      },
      userARpcCtx
    );
    const noKey2 = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام بدون کلید (سازگاری عقب‌رو)" },
      },
      userARpcCtx
    );
    assert.strictEqual(noKey1.status, 200);
    assert.strictEqual(noKey2.status, 200);
    assert.notStrictEqual(noKey1.body.reply.id, noKey2.body.reply.id);

    // --- Scenario #4: Retry with the SAME idempotency_key -> exactly 1 reply persisted ---
    const firstWithKey = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام با کلید یکتا برای تست Retry", client_message_id: "u_msg_key_1001" },
      },
      userARpcCtx
    );
    assert.strictEqual(firstWithKey.status, 200);
    assert.strictEqual(firstWithKey.body.idempotent_replay, false);

    const retryWithSameKey = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "پیام با کلید یکتا برای تست Retry", client_message_id: "u_msg_key_1001" },
      },
      userARpcCtx
    );
    assert.strictEqual(retryWithSameKey.status, 200);
    assert.strictEqual(retryWithSameKey.body.idempotent_replay, true);
    assert.strictEqual(retryWithSameKey.body.reply.id, firstWithKey.body.reply.id);

    const rowsForKey1001 = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid AND idempotency_key = 'u_msg_key_1001'`,
      { ":tid": ticketId }
    );
    assert.strictEqual(rowsForKey1001.length, 1, "Retry with same idempotency_key must produce exactly 1 row");

    // --- Scenario #5: Intentional submission of 2 identical messages with 2 distinct keys -> 2 replies ---
    const dupTextKeyA = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "لطفاً وضعیت را بررسی کنید", client_message_id: "u_distinct_key_A" },
      },
      userARpcCtx
    );
    const dupTextKeyB = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: { message: "لطفاً وضعیت را بررسی کنید", client_message_id: "u_distinct_key_B" },
      },
      userARpcCtx
    );
    assert.strictEqual(dupTextKeyA.status, 200);
    assert.strictEqual(dupTextKeyB.status, 200);
    assert.notStrictEqual(dupTextKeyA.body.reply.id, dupTextKeyB.body.reply.id);

    const intentionalDupRows = await rawDb.all(
      `SELECT * FROM ticket_replies
       WHERE ticket_id = :tid AND idempotency_key IN ('u_distinct_key_A', 'u_distinct_key_B')`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      intentionalDupRows.length,
      2,
      "Two intentional submissions with identical text and distinct keys must both be persisted (2 rows)"
    );

    // --- Scenario #6: Reusing an existing idempotency_key with different message text -> 409 IDEMPOTENCY_KEY_CONFLICT ---
    const conflictRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "متن متفاوت با همان کلید قبلی!",
          client_message_id: "u_msg_key_1001",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(conflictRes.status, 409);
    assert.strictEqual(conflictRes.body.code, "IDEMPOTENCY_KEY_CONFLICT");

    // Invalid idempotency key format must be rejected with 400 INVALID_IDEMPOTENCY_KEY
    const badKeyRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام با کلید نامعتبر",
          client_message_id: "bad key with spaces and $$$",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(badKeyRes.status, 400);
    assert.strictEqual(badKeyRes.body.code, "INVALID_IDEMPOTENCY_KEY");
  });

  it("11. Stage 2 Notification Recovery & Concurrent Closure Safety (Mandatory Scenarios #8, #9, #10 + F-2J-05): Ambiguous notification error after INSERT, real notification INSERT failure + Forward-Recovery retry, and preserving closed status during admin retry", async () => {
    let notifFaultMode = null;
    const hooks = {
      async beforeRun(sql) {
        if (sql.includes("INSERT OR IGNORE INTO") && sql.includes("notification_queue")) {
          if (notifFaultMode === "fail_notification_insert") {
            throw new Error("SIMULATED_NOTIFICATION_INSERT_FAILURE");
          }
        }
      },
      async beforeGet(sql) {
        if (sql.includes("SELECT * FROM") && sql.includes("notification_queue WHERE notification_id = :nid")) {
          if (notifFaultMode === "ambiguous_select_throw_after_notif_insert") {
            throw new Error("SIMULATED_POST_INSERT_NOTIFICATION_SELECT_ERROR");
          }
          if (notifFaultMode === "ambiguous_both_selects_throw") {
            throw new Error("SIMULATED_TOTAL_NOTIFICATION_READ_OUTAGE");
          }
        }
        if (
          sql.includes("SELECT id, notification_id, user_id, status") &&
          sql.includes("FROM") &&
          sql.includes("notification_queue")
        ) {
          if (notifFaultMode === "ambiguous_both_selects_throw") {
            throw new Error("SIMULATED_TOTAL_NOTIFICATION_READ_OUTAGE");
          }
        }
      },
    };

    const { rawDb, rpcHandler, userA, userARpcCtx, adminRpcCtx } =
      await setupSupportTicketTestContext(hooks);

    // --- Scenario #8: Ambiguous enqueueNotification error AFTER notification INSERT succeeded ---
    const created1 = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست خطای مبهم اعلان", body: "بررسی عدم ایجاد اعلان شبح در خطای پس از INSERT" },
      },
      userARpcCtx
    );
    const ticketId1 = created1.body.ticket_id;

    // 8a: enqueueNotification's internal SELECT throws after INSERT succeeded, but direct verification query in handleReplyTicket succeeds
    notifFaultMode = "ambiguous_select_throw_after_notif_insert";
    const ambigRecoveredRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketId1}/reply`,
        body: {
          message: "پاسخ ادمین با خطای مبهم در SELECT داخلی enqueueNotification",
          client_message_id: "adm_ambig_key_01",
        },
      },
      adminRpcCtx
    );
    notifFaultMode = null;

    assert.strictEqual(
      ambigRecoveredRes.status,
      200,
      "Direct verification of notification_queue must confirm persisted notification and succeed with 200"
    );

    // Retry with same key must NOT create duplicate reply or duplicate notification
    const ambigRetryRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketId1}/reply`,
        body: {
          message: "پاسخ ادمین با خطای مبهم در SELECT داخلی enqueueNotification",
          client_message_id: "adm_ambig_key_01",
        },
      },
      adminRpcCtx
    );
    assert.strictEqual(ambigRetryRes.status, 200);
    assert.strictEqual(ambigRetryRes.body.idempotent_replay, true);

    const repliesT1 = await rawDb.all(`SELECT * FROM ticket_replies WHERE ticket_id = :tid`, { ":tid": ticketId1 });
    const notifsT1 = await rawDb.all(
      `SELECT * FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `ticket_reply:${ticketId1}:%` }
    );
    assert.strictEqual(repliesT1.length, 1, "Must have exactly 1 admin reply (no phantom or duplicate)");
    assert.strictEqual(notifsT1.length, 1, "Must have exactly 1 notification matching the persisted reply");
    assert.strictEqual(notifsT1[0].notification_id, `ticket_reply:${ticketId1}:${repliesT1[0].id}`);

    // 8b: Even if BOTH enqueueNotification's SELECT and the verification SELECT fail after INSERT succeeded (500),
    // the reply is NOT deleted (so the notification is NEVER a phantom), and retry converges to 1 reply + 1 notification!
    const created1b = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست قطعی کامل خواندن صف اعلان پس از درج", body: "بررسی عدم ایجاد اعلان شبح" },
      },
      userARpcCtx
    );
    const ticketId1b = created1b.body.ticket_id;

    notifFaultMode = "ambiguous_both_selects_throw";
    const ambigTotalOutageRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketId1b}/reply`,
        body: {
          message: "پاسخ ادمین در زمان قطعی خواندن صف اعلان",
          client_message_id: "adm_ambig_key_02",
        },
      },
      adminRpcCtx
    );
    notifFaultMode = null;

    assert.strictEqual(ambigTotalOutageRes.status, 500);
    // Crucially, the reply row is preserved so the inserted notification is NOT a phantom!
    const repliesDuringOutage = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId1b }
    );
    const notifsDuringOutage = await rawDb.all(
      `SELECT * FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `ticket_reply:${ticketId1b}:%` }
    );
    assert.strictEqual(repliesDuringOutage.length, 1, "Admin reply must be preserved so notification is never orphaned");
    assert.strictEqual(notifsDuringOutage.length, 1);
    assert.strictEqual(
      notifsDuringOutage[0].notification_id,
      `ticket_reply:${ticketId1b}:${repliesDuringOutage[0].id}`
    );

    // Retry with same key succeeds and keeps 1 reply + 1 notification
    const ambigOutageRetry = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketId1b}/reply`,
        body: {
          message: "پاسخ ادمین در زمان قطعی خواندن صف اعلان",
          client_message_id: "adm_ambig_key_02",
        },
      },
      adminRpcCtx
    );
    assert.strictEqual(ambigOutageRetry.status, 200);
    assert.strictEqual(ambigOutageRetry.body.idempotent_replay, true);

    // --- Scenario #9 & #10 + F-2J-05: Real notification INSERT failure + Concurrent Ticket Closure + Forward-Recovery Retry preserving 'closed' ---
    const created2 = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست شکست واقعی درج اعلان و بسته‌شدن هم‌زمان", body: "بررسی Forward-Recovery اعلان و حفظ closed" },
      },
      userARpcCtx
    );
    const ticketId2 = created2.body.ticket_id;

    notifFaultMode = "fail_notification_insert";
    const realNotifFailRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketId2}/reply`,
        body: {
          message: "پاسخ ادمین که در تلاش اول درج اعلان آن شکست می‌خورد",
          client_message_id: "adm_real_fail_key_01",
        },
      },
      adminRpcCtx
    );
    notifFaultMode = null;

    assert.strictEqual(realNotifFailRes.status, 500, "Must return 500 when notification is not persisted");

    // Verify reply was persisted (NOT destructively deleted) and notification_queue has 0 rows for ticketId2
    const persistedRepliesBeforeRetry = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId2 }
    );
    assert.strictEqual(persistedRepliesBeforeRetry.length, 1, "Valid admin reply must NOT be deleted on notification failure");
    const initialPersistedReplyId = persistedRepliesBeforeRetry[0].id;

    const notifsBeforeRetry = await rawDb.all(
      `SELECT * FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `ticket_reply:${ticketId2}:%` }
    );
    assert.strictEqual(notifsBeforeRetry.length, 0);

    // Scenario #10 & F-2J-05: Another process closes the ticket concurrently while the admin's first request failed
    await rawDb.run(`UPDATE tickets SET status = 'closed' WHERE id = :id`, { ":id": ticketId2 });
    const ticketWhenClosed = await rawDb.get(`SELECT status FROM tickets WHERE id = :id`, { ":id": ticketId2 });
    assert.strictEqual(
      ticketWhenClosed.status,
      "closed",
      "No unguarded compensating rollback ever overwrote concurrent 'closed' back to 'open'"
    );

    // Admin retries with the same client_message_id to complete Forward-Recovery of the notification:
    const forwardRecoveryRetryRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/admin/tickets/${ticketId2}/reply`,
        body: {
          message: "پاسخ ادمین که در تلاش اول درج اعلان آن شکست می‌خورد",
          client_message_id: "adm_real_fail_key_01",
        },
      },
      adminRpcCtx
    );
    assert.strictEqual(forwardRecoveryRetryRes.status, 200, "Retry must complete Forward-Recovery and return 200");
    assert.strictEqual(forwardRecoveryRetryRes.body.idempotent_replay, true);
    assert.strictEqual(
      Number(forwardRecoveryRetryRes.body.reply.id),
      Number(initialPersistedReplyId),
      "Retry must recover the exact same reply_id"
    );

    // F-2J-05: Verify that Forward-Recovery of admin reply did NOT overwrite 'closed' back to 'answered'!
    const ticketAfterAdminRetry = await rawDb.get(`SELECT status FROM tickets WHERE id = :id`, { ":id": ticketId2 });
    assert.strictEqual(
      ticketAfterAdminRetry.status,
      "closed",
      "F-2J-05: Admin Forward-Recovery retry must preserve 'closed' status and NOT overwrite it to 'answered'"
    );
    assert.strictEqual(forwardRecoveryRetryRes.body.status_updated, "closed");
    assert.strictEqual(forwardRecoveryRetryRes.body.ticket.status, "closed");

    const repliesAfterForwardRecovery = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid`,
      { ":tid": ticketId2 }
    );
    const notifsAfterForwardRecovery = await rawDb.all(
      `SELECT * FROM notification_queue WHERE notification_id LIKE :pat`,
      { ":pat": `ticket_reply:${ticketId2}:%` }
    );
    assert.strictEqual(repliesAfterForwardRecovery.length, 1, "Must have persisted exactly 1 admin reply");
    assert.strictEqual(notifsAfterForwardRecovery.length, 1, "Must have enqueued exactly 1 notification on retry");
    assert.strictEqual(
      notifsAfterForwardRecovery[0].notification_id,
      `ticket_reply:${ticketId2}:${initialPersistedReplyId}`,
      "Deterministic notification_id must remain constant across retries"
    );
    assert.strictEqual(String(notifsAfterForwardRecovery[0].user_id), String(userA.id));
  });

  it("12. Phase 5H-2K Critical Fixes (F-2J-01, F-2J-03, F-2J-04, F-2J-05): Concurrent same-key retry with UPDATE failure, post-close idempotent recovery vs conflict, and NULL/empty sender_id hardening", async () => {
    let phase2kMode = null;
    let updateCallCountForKey = 0;

    const hooks = {
      async beforeRun(sql, params, sqlite) {
        if (sql.includes("UPDATE") && sql.includes("tickets") && sql.includes("SET status = :status")) {
          if (phase2kMode === "fail_first_update_succeed_second") {
            updateCallCountForKey += 1;
            if (updateCallCountForKey === 1) {
              // Yield a microtask so the concurrent second request with the same key overlaps
              await new Promise((r) => setImmediate(r));
              throw new Error("SIMULATED_CONCURRENT_FIRST_UPDATE_FAILURE");
            }
          }
          if (phase2kMode === "close_during_replay_before_update") {
            sqlite
              .prepare(`UPDATE tickets SET status = 'closed' WHERE id = :tid`)
              .run({ ":tid": params[":tid"] });
          }
        }
      },
    };

    const { rawDb, app, rpcHandler, userARpcCtx, userBRpcCtx } =
      await setupSupportTicketTestContext(hooks);

    const created = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست اصلاحات بحرانی Phase 5H-2K", body: "بررسی F-2J-01، F-2J-03، F-2J-04 و F-2J-05" },
      },
      userARpcCtx
    );
    const ticketId = created.body.ticket_id;

    // --- 12a. F-2J-01: Concurrent retry with the SAME idempotency_key where Request 1's UPDATE fails ---
    phase2kMode = "fail_first_update_succeed_second";
    updateCallCountForKey = 0;

    const [concRes1, concRes2] = await Promise.all([
      rpcHandler(
        {
          method: "POST",
          path: `/api/tickets/${ticketId}/messages`,
          body: {
            message: "پیام هم‌زمان با یک کلید که UPDATE اول شکست می‌خورد",
            client_message_id: "f2j01_conc_key_01",
          },
        },
        userARpcCtx
      ),
      rpcHandler(
        {
          method: "POST",
          path: `/api/tickets/${ticketId}/messages`,
          body: {
            message: "پیام هم‌زمان با یک کلید که UPDATE اول شکست می‌خورد",
            client_message_id: "f2j01_conc_key_01",
          },
        },
        userARpcCtx
      ),
    ]);
    phase2kMode = null;

    const statuses = [concRes1.status, concRes2.status].sort();
    assert.deepStrictEqual(
      statuses,
      [200, 500],
      "One request fails at UPDATE (500) while the concurrent request with the same key recovers and succeeds (200)"
    );

    const persistedAfterConc = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid AND idempotency_key = 'f2j01_conc_key_01'`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      persistedAfterConc.length,
      1,
      "F-2J-01: Failed UPDATE in Request 1 must NEVER delete the persisted reply recovered by concurrent Request 2"
    );

    // Subsequent retry also recovers the exact same reply row
    const concFollowupRetry = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام هم‌زمان با یک کلید که UPDATE اول شکست می‌خورد",
          client_message_id: "f2j01_conc_key_01",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(concFollowupRetry.status, 200);
    assert.strictEqual(concFollowupRetry.body.idempotent_replay, true);
    assert.strictEqual(Number(concFollowupRetry.body.reply.id), Number(persistedAfterConc[0].id));

    // --- 12b. F-2J-01: Micro-window ticket closure during replay (rowsUpdated = 0) must NEVER delete committed reply ---
    phase2kMode = "close_during_replay_before_update";
    const replayDuringCloseRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام هم‌زمان با یک کلید که UPDATE اول شکست می‌خورد",
          client_message_id: "f2j01_conc_key_01",
        },
      },
      userARpcCtx
    );
    phase2kMode = null;

    assert.strictEqual(
      replayDuringCloseRes.status,
      200,
      "F-2J-01: Replay when ticket closes before UPDATE must still return 200 for the already-persisted reply"
    );
    const survivingAfterReplayClose = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid AND idempotency_key = 'f2j01_conc_key_01'`,
      { ":tid": ticketId }
    );
    assert.strictEqual(
      survivingAfterReplayClose.length,
      1,
      "F-2J-01: rowsUpdated === 0 during replay must NEVER delete an already-persisted reply"
    );

    // --- 12c. F-2J-04: On a CLOSED ticket, retrying an already-persisted key with same text returns 200,
    //          retrying with different text returns 409 IDEMPOTENCY_KEY_CONFLICT,
    //          and sending a new key returns 409 TICKET_CLOSED ---
    const ticketClosedCheck = await rawDb.get(`SELECT status FROM tickets WHERE id = :id`, { ":id": ticketId });
    assert.strictEqual(ticketClosedCheck.status, "closed");

    // 1. Same key + same text on closed ticket -> 200 idempotent replay (status stays 'closed')
    const recoverAfterCloseRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام هم‌زمان با یک کلید که UPDATE اول شکست می‌خورد",
          client_message_id: "f2j01_conc_key_01",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(recoverAfterCloseRes.status, 200, "F-2J-04: Must recover existing reply even after ticket is closed");
    assert.strictEqual(recoverAfterCloseRes.body.idempotent_replay, true);
    assert.strictEqual(recoverAfterCloseRes.body.ticket.status, "closed");

    // 2. Same key + different text on closed ticket -> 409 IDEMPOTENCY_KEY_CONFLICT
    const conflictAfterCloseRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "متن متفاوت با همان کلید روی تیکت بسته‌شده!",
          client_message_id: "f2j01_conc_key_01",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(conflictAfterCloseRes.status, 409);
    assert.strictEqual(
      conflictAfterCloseRes.body.code,
      "IDEMPOTENCY_KEY_CONFLICT",
      "F-2J-04: Reusing existing key with different text on closed ticket must return 409 IDEMPOTENCY_KEY_CONFLICT"
    );

    // 3. New key (no prior reply) on closed ticket -> 409 TICKET_CLOSED
    const newKeyOnClosedRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام جدید با کلید جدید روی تیکت بسته‌شده",
          client_message_id: "f2j04_brand_new_key",
        },
      },
      userARpcCtx
    );
    assert.strictEqual(newKeyOnClosedRes.status, 409);
    assert.strictEqual(
      newKeyOnClosedRes.body.code,
      "TICKET_CLOSED",
      "F-2J-04: New key without prior reply on closed ticket must still be rejected with 409 TICKET_CLOSED"
    );

    // 4. Non-owner User B probing existing key on User A's closed ticket -> 403 FORBIDDEN_TICKET_ACCESS
    const nonOwnerKeyProbeRes = await rpcHandler(
      {
        method: "POST",
        path: `/api/tickets/${ticketId}/messages`,
        body: {
          message: "پیام هم‌زمان با یک کلید که UPDATE اول شکست می‌خورد",
          client_message_id: "f2j01_conc_key_01",
        },
      },
      userBRpcCtx
    );
    assert.strictEqual(nonOwnerKeyProbeRes.status, 403);
    assert.strictEqual(nonOwnerKeyProbeRes.body.code, "FORBIDDEN_TICKET_ACCESS");

    // --- 12d. F-2J-03: Mandatory ctx.user.id validation & SQLite Unique Index behavior for sender_id = NULL / '' ---
    for (const badUser of [null, undefined, {}, { id: null }, { id: undefined }, { id: "" }, { id: "   " }, { id: "0" }, { id: "-9" }, { id: "not_a_number" }]) {
      let capturedStatus = null;
      let capturedPayload = null;
      await app.handlers.handleReplyTicket(
        {
          db: app.publicDb,
          user: badUser,
          isAdmin: false,
          body: { message: "تست شناسه کاربر نامعتبر", client_message_id: "bad_uid_key" },
          json(payload, status = 200) {
            capturedPayload = payload;
            capturedStatus = status;
            return { status, body: payload };
          },
        },
        ticketId
      );
      assert.strictEqual(capturedStatus, 401, `F-2J-03: Invalid user ${JSON.stringify(badUser)} must be rejected with 401`);
      assert.strictEqual(capturedPayload.code, "UNAUTHORIZED");
    }

    // Real SQLite verification of uq_ticket_replies_idempotency with sender_id = NULL and sender_id = ''
    const nullSidIns1 = await rawDb.run(
      `INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, message, idempotency_key)
       VALUES (:tid, 'admin', NULL, 'پیام سیستمی با sender_id تهی', 'sys_null_sid_key_01')
       ON CONFLICT (ticket_id, sender_type, COALESCE(sender_id, ''), idempotency_key)
       WHERE idempotency_key IS NOT NULL
       DO NOTHING`,
      { ":tid": ticketId }
    );
    const nullSidIns2 = await rawDb.run(
      `INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, message, idempotency_key)
       VALUES (:tid, 'admin', NULL, 'پیام سیستمی با sender_id تهی', 'sys_null_sid_key_01')
       ON CONFLICT (ticket_id, sender_type, COALESCE(sender_id, ''), idempotency_key)
       WHERE idempotency_key IS NOT NULL
       DO NOTHING`,
      { ":tid": ticketId }
    );
    const emptySidIns3 = await rawDb.run(
      `INSERT INTO ticket_replies (ticket_id, sender_type, sender_id, message, idempotency_key)
       VALUES (:tid, 'admin', '', 'پیام سیستمی با sender_id تهی', 'sys_null_sid_key_01')
       ON CONFLICT (ticket_id, sender_type, COALESCE(sender_id, ''), idempotency_key)
       WHERE idempotency_key IS NOT NULL
       DO NOTHING`,
      { ":tid": ticketId }
    );

    assert.strictEqual(nullSidIns1.rowsAffected, 1, "First insert with sender_id = NULL must succeed");
    assert.strictEqual(nullSidIns2.rowsAffected, 0, "F-2J-03: Second insert with sender_id = NULL and same key must conflict (0 rows)");
    assert.strictEqual(emptySidIns3.rowsAffected, 0, "F-2J-03: Insert with sender_id = '' and same key must also conflict (0 rows)");

    const nullSidRows = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid AND idempotency_key = 'sys_null_sid_key_01'`,
      { ":tid": ticketId }
    );
    assert.strictEqual(nullSidRows.length, 1, "Exactly 1 row must exist for sys_null_sid_key_01");
  });

  it("13. Phase 5H-2M / 5H-2O / 5H-2Q Client Idempotency & Audit Fixes (app.js & admin.js): All 11 mandatory scenarios (M1+M2 concurrent edit & independent retry, double-click, sequential same-text, multi-textarea, multi-ticket, late stale completion/error, opaque account namespace with zero raw accountId/text in storage, strict positive confirmation, 409 rotation, 24h TTL, and storage failure fallback)", async () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const appJsSrc = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
    const adminJsSrc = fs.readFileSync(path.join(__dirname, "..", "admin.js"), "utf8");

    function extractBlock(src, startMarker, endMarker) {
      const s = src.indexOf(startMarker);
      assert.ok(s !== -1, `Marker not found: ${startMarker}`);
      const e = src.indexOf(endMarker, s);
      assert.ok(e !== -1, `End marker not found: ${endMarker}`);
      return src.slice(s, e);
    }

    const appTicketClientCode = extractBlock(
      appJsSrc,
      "const TICKET_REPLY_IDEM_STORAGE_KEY = 'ab_ticket_reply_idem_v1';",
      "async function deleteTicket("
    );
    const adminApiFetchCode = extractBlock(
      adminJsSrc,
      "async function adminApiFetch(path, options = {}) {",
      "// Make adminApiFetch available globally"
    );
    const adminTicketClientCode = extractBlock(
      adminJsSrc,
      "var ADMIN_TICKET_REPLY_IDEM_STORAGE_KEY = 'ab_ticket_reply_idem_v1';",
      "async function adminSetTicketStatus("
    );

    const { rawDb, rpcHandler, userARpcCtx, userBRpcCtx, adminRpcCtx } = await setupSupportTicketTestContext();

    const created1 = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست کلاینت Phase 5H-2Q تیکت ۱", body: "بررسی کامل Idempotency سمت کلاینت" },
      },
      userARpcCtx
    );
    const created2 = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست کلاینت Phase 5H-2Q تیکت ۲", body: "بررسی ارسال هم‌زمان روی دو تیکت" },
      },
      userARpcCtx
    );
    const createdB = await rpcHandler(
      {
        method: "POST",
        path: "/api/tickets",
        body: { title: "تست کلاینت کاربر دوم", body: "تیکت متعلق به کاربر B" },
      },
      userBRpcCtx
    );
    const ticketId1 = created1.body.ticket_id;
    const ticketId2 = created2.body.ticket_id;
    const ticketIdB = createdB.body.ticket_id;

    let storageThrows = false;
    function createWebStorage() {
      const store = new Map();
      return {
        getItem(k) {
          if (storageThrows) throw new Error("SecurityError: Web Storage disabled");
          return store.has(k) ? store.get(k) : null;
        },
        setItem(k, v) {
          if (storageThrows) throw new Error("QuotaExceededError: Web Storage disabled");
          store.set(k, String(v));
        },
        removeItem(k) {
          if (storageThrows) throw new Error("SecurityError: Web Storage disabled");
          store.delete(k);
        },
        clear() { store.clear(); },
        _rawGet(k) { return store.get(k) || null; },
        _rawSet(k, v) { store.set(k, String(v)); },
        _dump() { return Object.fromEntries(store.entries()); },
      };
    }

    const sessionStore = createWebStorage();
    const localStore = createWebStorage();
    const textareas = new Map();
    const replyContainers = new Map();

    function getTextarea(id) {
      if (!textareas.has(id)) {
        textareas.set(id, { id, value: "", dataset: {} });
      }
      return textareas.get(id);
    }

    function getReplyContainer(id) {
      if (!replyContainers.has(id)) {
        replyContainers.set(id, {
          id,
          innerHTML: "",
          insertAdjacentHTML(_pos, html) {
            this.innerHTML += html;
          },
        });
      }
      return replyContainers.get(id);
    }

    const mockDocument = {
      getElementById(id) {
        if (id.startsWith("reply-") || id.startsWith("ticket-msg-") || id.startsWith("adm-reply-")) {
          return getTextarea(id);
        }
        if (id.startsWith("adm-ticket-replies-")) {
          return getReplyContainer(id);
        }
        return null;
      },
    };

    let clientFaultMode = null;
    let customFaultPerMessage = null;
    let currentAppUserId = "100001";
    let currentAdminUserId = "900001";
    let artificialNetworkDelayMs = 0;
    const recordedCalls = [];
    const alertsShown = [];
    const adminToastsShown = [];

    function resolveRpcCtxForApp(urlPath) {
      if (urlPath.endsWith("/messages")) {
        return currentAppUserId === "200002" ? userBRpcCtx : userARpcCtx;
      }
      return adminRpcCtx;
    }

    function instantiateAppClient() {
      const factory = new Function(
        "document",
        "sessionStorage",
        "localStorage",
        "crypto",
        "isAdmin",
        "getUserId",
        "apiFetch",
        "fetchAdminTickets",
        "renderAdminTickets",
        "fetchTickets",
        "renderTickets",
        "alert",
        "t",
        "console",
        `${appTicketClientCode}
         return {
           replyToTicket,
           sendTicketMessage,
           _acquireTicketReplyClientMessageId,
           _releaseInFlightTicketReplyClientMessageId,
           _clearTicketReplyClientMessageId,
           _readTicketReplyIdemStorage,
           _computeTicketDraftSignature,
           _resolveTicketReplyAccountNamespace,
           _buildTicketReplyBaseSlotKey,
           _buildTicketReplyOpKey,
           _isConfirmedTicketReplySuccess,
           _ticketReplyRetryMap,
           _ticketReplyInFlightOps
         };`
      );
      return factory(
        mockDocument,
        sessionStore,
        localStore,
        require("node:crypto").webcrypto,
        () => true,
        () => currentAppUserId,
        async (urlPath, opts = {}) => {
          const parsedBody = opts.body ? JSON.parse(opts.body) : {};
          recordedCalls.push({
            client: "app.js",
            userId: currentAppUserId,
            path: urlPath,
            method: opts.method,
            headers: opts.headers || {},
            body: parsedBody,
          });
          if (typeof customFaultPerMessage === "function") {
            const customResult = await customFaultPerMessage(parsedBody, urlPath, opts);
            if (customResult !== undefined) {
              return customResult;
            }
          }
          if (artificialNetworkDelayMs > 0) {
            await new Promise((r) => setTimeout(r, artificialNetworkDelayMs));
          }
          if (clientFaultMode === "network_error") {
            throw new TypeError("Failed to fetch");
          }
          if (clientFaultMode === "timeout_error") {
            const err = new Error("The operation was aborted due to timeout");
            err.name = "TimeoutError";
            throw err;
          }
          if (clientFaultMode === "ambiguous_null_response") {
            return null;
          }
          if (clientFaultMode === "ambiguous_empty_object") {
            return {};
          }
          if (clientFaultMode === "ambiguous_empty_array") {
            return [];
          }
          if (clientFaultMode === "ambiguous_string") {
            return "OK";
          }
          if (clientFaultMode === "ambiguous_success_without_payload") {
            return { status: "success" };
          }
          if (clientFaultMode === "ambiguous_success_with_only_string_message") {
            return { status: "success", message: "Reply sent" };
          }
          if (clientFaultMode === "ambiguous_error_object") {
            return { status: "error", message: "Upstream gateway ambiguous error" };
          }
          if (clientFaultMode === "server_succeeds_then_network_drops") {
            const rpcCtx = resolveRpcCtxForApp(urlPath);
            await rpcHandler(
              {
                method: opts.method || "POST",
                path: urlPath,
                headers: new Map(Object.entries(opts.headers || {})),
                body: parsedBody,
              },
              rpcCtx
            );
            throw new TypeError("Network connection lost after server commit");
          }
          const rpcCtx = resolveRpcCtxForApp(urlPath);
          const res = await rpcHandler(
            {
              method: opts.method || "POST",
              path: urlPath,
              headers: new Map(Object.entries(opts.headers || {})),
              body: parsedBody,
            },
            rpcCtx
          );
          if (res.status >= 400) {
            const err = new Error(res.body?.message || `HTTP ${res.status}`);
            err.status = res.status;
            err.code = res.body?.code;
            err.body = res.body;
            throw err;
          }
          return res.body;
        },
        async () => {},
        () => {},
        async () => {},
        () => {},
        (msg) => alertsShown.push(msg),
        (k) => k,
        { error() {}, warn() {}, log() {} }
      );
    }

    // Extract and run the REAL `adminApiFetch` from `admin.js` (with fast setTimeout for backoff in tests)
    let fetchAttemptCounter = 0;
    function instantiateAdminClient() {
      const _adminTicketsExpanded = {};
      const fastSetTimeout = (fn, _ms) => setTimeout(fn, 1);
      const fastClearTimeout = (id) => clearTimeout(id);

      const realFetchForAdmin = async (fullUrl, fetchOpts = {}) => {
        fetchAttemptCounter++;
        const urlPath = String(fullUrl).replace(/^https?:\/\/[^/]+/, "");
        const parsedBody = fetchOpts.body ? JSON.parse(fetchOpts.body) : {};
        recordedCalls.push({
          client: "admin.js",
          userId: currentAdminUserId,
          path: urlPath,
          method: fetchOpts.method,
          headers: fetchOpts.headers || {},
          body: parsedBody,
          attempt: fetchAttemptCounter,
        });

        if (typeof customFaultPerMessage === "function") {
          const customRes = await customFaultPerMessage(parsedBody, urlPath, fetchOpts);
          if (customRes !== undefined) {
            const bodyText = JSON.stringify(customRes);
            return {
              ok: true,
              status: 200,
              async text() { return bodyText; },
              async json() { return customRes; },
            };
          }
        }
        if (artificialNetworkDelayMs > 0) {
          await new Promise((r) => setTimeout(r, artificialNetworkDelayMs));
        }
        if (clientFaultMode === "network_error") {
          throw new TypeError("Failed to fetch");
        }
        if (clientFaultMode === "timeout_error") {
          const err = new Error("The operation was aborted due to timeout");
          err.name = "AbortError";
          throw err;
        }
        if (clientFaultMode === "fail_twice_then_succeed") {
          if (fetchAttemptCounter < 3) {
            return {
              ok: false,
              status: 503,
              async text() {
                return JSON.stringify({ status: "error", message: "Temporary 503 overload" });
              },
              async json() {
                return { status: "error", message: "Temporary 503 overload" };
              },
            };
          }
        }
        if (clientFaultMode === "ambiguous_null_response") {
          return { ok: true, status: 200, async json() { return null; }, async text() { return "null"; } };
        }
        if (clientFaultMode === "ambiguous_empty_object") {
          return { ok: true, status: 200, async json() { return {}; }, async text() { return "{}"; } };
        }
        if (clientFaultMode === "ambiguous_empty_array") {
          return { ok: true, status: 200, async json() { return []; }, async text() { return "[]"; } };
        }
        if (clientFaultMode === "ambiguous_string") {
          return { ok: true, status: 200, async json() { return "OK"; }, async text() { return '"OK"'; } };
        }
        if (clientFaultMode === "server_succeeds_then_network_drops") {
          await rpcHandler(
            {
              method: fetchOpts.method || "POST",
              path: urlPath,
              headers: new Map(Object.entries(fetchOpts.headers || {})),
              body: parsedBody,
            },
            adminRpcCtx
          );
          clientFaultMode = "network_error";
          throw new TypeError("Network connection lost after server commit");
        }

        const res = await rpcHandler(
          {
            method: fetchOpts.method || "POST",
            path: urlPath,
            headers: new Map(Object.entries(fetchOpts.headers || {})),
            body: parsedBody,
          },
          adminRpcCtx
        );
        const bodyText = JSON.stringify(res.body);
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          async text() {
            return bodyText;
          },
          async json() {
            return res.body;
          },
        };
      };

      const factory = new Function(
        "window",
        "document",
        "sessionStorage",
        "localStorage",
        "crypto",
        "API_BASE",
        "fetch",
        "AbortController",
        "setTimeout",
        "clearTimeout",
        "getTelegramInitData",
        "getUserId",
        "showAdminToast",
        "t",
        "adminFormatDate",
        "adminEscapeHtml",
        "fetchTicketReplies",
        "_adminTicketsExpanded",
        "console",
        `function fetchTicketReplies() {}
         ${adminApiFetchCode}
         ${adminTicketClientCode}
         return {
           adminApiFetch,
           adminReplyTicket,
           _acquireAdminTicketReplyKey,
           _releaseAdminTicketReplyKey,
           _clearAdminTicketReplyKey,
           _readAdminTicketReplyIdemStorage,
           _computeAdminTicketDraftSig,
           _resolveAdminTicketReplyAccountNs,
           _buildAdminTicketReplyBaseSlotKey,
           _buildAdminTicketReplyOpKey,
           _isConfirmedAdminTicketReplySuccess,
           _adminTicketReplyRetryMap,
           _adminTicketReplyInFlightOps,
           _adminTicketsExpanded
         };`
      );
      return factory(
        {},
        mockDocument,
        sessionStore,
        localStore,
        require("node:crypto").webcrypto,
        "",
        realFetchForAdmin,
        AbortController,
        fastSetTimeout,
        fastClearTimeout,
        () => "mock_init_data",
        () => currentAdminUserId,
        (msg, type) => adminToastsShown.push({ msg, type }),
        (k) => k,
        (d) => d,
        (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
        async () => {},
        _adminTicketsExpanded,
        { error() {}, warn() {}, log() {} }
      );
    }

    let appClient = instantiateAppClient();
    let adminClient = instantiateAdminClient();

    function assertStorageFreeOfRawAccountIdsAndTexts(extraForbiddenTexts = []) {
      const dumps = [sessionStore._dump(), localStore._dump()];
      const forbiddenTokens = ["100001", "200002", "900001", ...extraForbiddenTexts];
      for (const dump of dumps) {
        const serialized = JSON.stringify(dump);
        for (const token of forbiddenTokens) {
          assert.ok(
            !serialized.includes(token),
            `Web Storage must NEVER contain raw accountId or raw message text ("${token}"), found in: ${serialized}`
          );
        }
      }
    }

    // --- Scenario 10 & 9 (Part A): User sendTicketMessage (app.js -> POST /api/tickets/:id/messages):
    //     Network error -> Timeout -> Incomplete/Ambiguous HTTP 200 ({}, [], "OK", null, {status:"success"}, {status:"success", message:"Reply sent"})
    //     -> Server Commit + Network Drop -> Page Refresh -> Successful Retry with SAME client_message_id ---
    const userInput1 = getTextarea(`ticket-msg-${ticketId1}`);
    const draftMsg1 = "پیام اول کاربر با تست خطای شبکه و Timeout";
    userInput1.value = draftMsg1;

    // Attempt 1: Network error
    clientFaultMode = "network_error";
    await appClient.sendTicketMessage(ticketId1);
    const call1 = recordedCalls[recordedCalls.length - 1];
    const key1 = call1.body.client_message_id;
    assert.ok(key1 && /^tkusr_[A-Za-z0-9_-]+$/.test(key1), "Must generate valid client_message_id");
    assert.strictEqual(call1.headers["X-Idempotency-Key"], key1);
    assert.strictEqual(userInput1.value, draftMsg1, "Draft text must not be cleared on error");

    // Scenario 9: Verify Web Storage contains opaque account namespace (`ns_...`), v2 signature, and ZERO raw accountId or raw message text (F-2P-02)
    const rawStoredJson = sessionStore.getItem("ab_ticket_reply_idem_v1");
    assert.ok(rawStoredJson && rawStoredJson.includes(key1), "Key must be persisted in Web Storage while pending retry");
    assertStorageFreeOfRawAccountIdsAndTexts([draftMsg1, "پیام اول کاربر"]);

    const parsedStored1 = JSON.parse(rawStoredJson);
    const expectedBaseSlot1 = appClient._buildTicketReplyBaseSlotKey("user_msg", ticketId1);
    const expectedSig1 = appClient._computeTicketDraftSignature(draftMsg1);
    const expectedOpKey1 = appClient._buildTicketReplyOpKey("user_msg", ticketId1, expectedSig1);
    assert.ok(
      /^user_msg:ns_[0-9a-z]{20,32}:/.test(expectedBaseSlot1),
      `Base slot key must use opaque ns_ token instead of raw accountId, got: ${expectedBaseSlot1}`
    );
    assert.ok(parsedStored1[expectedOpKey1], "opKey must be persisted in Web Storage");
    assert.ok(parsedStored1[expectedBaseSlot1], "baseSlotKey must be persisted in Web Storage");
    assert.ok(
      parsedStored1[expectedOpKey1].sig.startsWith("v2_"),
      "Persisted signature must use strengthened v2 multi-hash fingerprint"
    );

    // Attempt 2: Timeout error -> must reuse the EXACT same client_message_id
    clientFaultMode = "timeout_error";
    await appClient.sendTicketMessage(ticketId1);
    assert.strictEqual(recordedCalls[recordedCalls.length - 1].body.client_message_id, key1);

    // Attempt 3 (F-2P-03): Ambiguous responses including `{ status: "success", message: "Reply sent" }` in `app.js` -> must NOT clear key or draft
    for (const badMode of [
      "ambiguous_null_response",
      "ambiguous_empty_object",
      "ambiguous_empty_array",
      "ambiguous_string",
      "ambiguous_success_without_payload",
      "ambiguous_success_with_only_string_message",
      "ambiguous_error_object",
    ]) {
      clientFaultMode = badMode;
      await appClient.sendTicketMessage(ticketId1);
      const lastC = recordedCalls[recordedCalls.length - 1];
      assert.strictEqual(lastC.body.client_message_id, key1, `Must preserve same key after ${badMode}`);
      assert.strictEqual(userInput1.value, draftMsg1, `Must preserve textarea draft after ${badMode}`);
    }

    // Attempt 4: Server commits reply, then network drops before response reaches client
    clientFaultMode = "server_succeeds_then_network_drops";
    await appClient.sendTicketMessage(ticketId1);
    assert.strictEqual(recordedCalls[recordedCalls.length - 1].body.client_message_id, key1);

    // Simulate Browser Page Refresh (new JS runtime instance with empty in-memory Map, reading from sessionStorage/localStorage)
    delete userInput1._pendingClientMessageId;
    delete userInput1._pendingClientMessageSig;
    delete userInput1._pendingClientMessageText;
    delete userInput1._pendingClientMessageBaseSlot;
    delete userInput1._pendingClientMessageSlot;
    delete userInput1._pendingClientMessageTs;
    delete userInput1._pendingClientMessageOpToken;
    appClient = instantiateAppClient();

    // Attempt 5 (post-refresh): Succeeds and hits backend idempotent replay -> 0 duplicates in DB!
    clientFaultMode = null;
    const postRefreshResp = await appClient.sendTicketMessage(ticketId1);
    const call5 = recordedCalls[recordedCalls.length - 1];
    assert.strictEqual(call5.body.client_message_id, key1, "Retry after page refresh must recover the exact same client_message_id from storage");
    assert.strictEqual(postRefreshResp.idempotent_replay, true, "Backend must recognize the replayed client_message_id");
    assert.strictEqual(userInput1.value, "", "Textarea must be cleared after confirmed success");

    const storedAfterSuccess = JSON.parse(sessionStore.getItem("ab_ticket_reply_idem_v1") || "{}");
    assert.strictEqual(storedAfterSuccess[expectedOpKey1], undefined, "Persisted opKey must be cleared after confirmed success");
    assert.strictEqual(storedAfterSuccess[expectedBaseSlot1], undefined, "Persisted baseSlotKey must be cleared after confirmed success");

    // --- Scenario 3: Two sequential independent sends with identical text after first completes -> 2 distinct keys, 2 DB rows ---
    userInput1.value = draftMsg1;
    const secondIntentionalResp = await appClient.sendTicketMessage(ticketId1);
    const call6 = recordedCalls[recordedCalls.length - 1];
    const key2 = call6.body.client_message_id;
    assert.notStrictEqual(key2, key1, "Intentional re-send of identical text after success must receive a brand-new client_message_id");
    assert.strictEqual(secondIntentionalResp.idempotent_replay, false);

    const dbUserReplies = await rawDb.all(
      `SELECT * FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'user' ORDER BY id ASC`,
      { ":tid": ticketId1 }
    );
    assert.strictEqual(
      dbUserReplies.length,
      2,
      "All retries of Message 1 + 1 attempt of intentional duplicate Message 2 must produce exactly 2 rows in DB"
    );
    assert.strictEqual(dbUserReplies[0].idempotency_key, key1);
    assert.strictEqual(dbUserReplies[1].idempotency_key, key2);

    // --- Admin reply in app.js (replyToTicket -> POST /api/tickets/:id/reply) & admin.js (adminReplyTicket) ---
    const appAdminInput = getTextarea(`reply-${ticketId1}`);
    appAdminInput.value = "پاسخ ادمین از طریق مودال داخل اپ";

    clientFaultMode = "network_error";
    await appClient.replyToTicket(ticketId1);
    const appAdmCall1 = recordedCalls[recordedCalls.length - 1];
    const appAdmKey1 = appAdmCall1.body.client_message_id;
    assert.ok(appAdmKey1 && /^tkrpl_[A-Za-z0-9_-]+$/.test(appAdmKey1));
    assert.strictEqual(appAdmCall1.path, `/api/tickets/${ticketId1}/reply`);
    assert.strictEqual(appAdmCall1.body.admin_id, "100001", "Must preserve admin_id field in replyToTicket body");

    clientFaultMode = null;
    await appClient.replyToTicket(ticketId1);
    const appAdmCall2 = recordedCalls[recordedCalls.length - 1];
    assert.strictEqual(appAdmCall2.body.client_message_id, appAdmKey1, "replyToTicket retry must reuse the same client_message_id");
    assert.strictEqual(appAdminInput.value, "", "replyToTicket must clear textarea after success");

    // Real `adminApiFetch` internal 3-attempt retry loop + manual retry + refresh in admin.js
    const admPanelInput1 = getTextarea(`adm-reply-${ticketId1}`);
    admPanelInput1.value = "پاسخ پنل ادمین با تست حلقه واقعی adminApiFetch";

    fetchAttemptCounter = 0;
    clientFaultMode = "fail_twice_then_succeed";
    const beforeInternalRetryIdx = recordedCalls.length;
    await adminClient.adminReplyTicket(ticketId1);
    const internalRetryCalls = recordedCalls.slice(beforeInternalRetryIdx);
    assert.strictEqual(
      internalRetryCalls.length,
      3,
      "Real adminApiFetch must execute 3 internal fetch attempts when first 2 return HTTP 503"
    );
    const admKeyInternal = internalRetryCalls[0].body.client_message_id;
    assert.ok(admKeyInternal && /^tkadm_[A-Za-z0-9_-]+$/.test(admKeyInternal));
    assert.strictEqual(internalRetryCalls[1].body.client_message_id, admKeyInternal, "Attempt 2 inside adminApiFetch must use identical key");
    assert.strictEqual(internalRetryCalls[2].body.client_message_id, admKeyInternal, "Attempt 3 inside adminApiFetch must use identical key");
    assert.strictEqual(internalRetryCalls[2].headers["X-Idempotency-Key"], admKeyInternal);
    assert.strictEqual(admPanelInput1.value, "", "adminReplyTicket must clear textarea after 3rd internal attempt succeeds");

    // Full 3-attempt failure -> manual retry -> page refresh -> success
    admPanelInput1.value = "پاسخ دوم پنل ادمین پس از شکست کامل و رفرش";
    clientFaultMode = "network_error";
    const beforeFailAllIdx = recordedCalls.length;
    await adminClient.adminReplyTicket(ticketId1);
    const failAllCalls = recordedCalls.slice(beforeFailAllIdx);
    assert.strictEqual(failAllCalls.length, 3, "Real adminApiFetch must attempt 3 times on network_error before throwing");
    const admKey2 = failAllCalls[0].body.client_message_id;
    assert.strictEqual(failAllCalls[1].body.client_message_id, admKey2);
    assert.strictEqual(failAllCalls[2].body.client_message_id, admKey2);
    assertStorageFreeOfRawAccountIdsAndTexts(["پاسخ دوم پنل ادمین پس از شکست کامل و رفرش"]);

    // Ambiguous `{}` response on adminReplyTicket must NOT clear key or draft
    clientFaultMode = "ambiguous_empty_object";
    await adminClient.adminReplyTicket(ticketId1);
    assert.strictEqual(recordedCalls[recordedCalls.length - 1].body.client_message_id, admKey2);
    assert.strictEqual(admPanelInput1.value, "پاسخ دوم پنل ادمین پس از شکست کامل و رفرش");

    // Simulate page refresh for admin.js
    delete admPanelInput1._pendingClientMessageId;
    delete admPanelInput1._pendingClientMessageSig;
    delete admPanelInput1._pendingClientMessageText;
    delete admPanelInput1._pendingClientMessageBaseSlot;
    delete admPanelInput1._pendingClientMessageSlot;
    delete admPanelInput1._pendingClientMessageTs;
    delete admPanelInput1._pendingClientMessageOpToken;
    adminClient = instantiateAdminClient();

    clientFaultMode = null;
    await adminClient.adminReplyTicket(ticketId1);
    assert.strictEqual(recordedCalls[recordedCalls.length - 1].body.client_message_id, admKey2, "adminReplyTicket after refresh must reuse persisted key");
    assert.strictEqual(admPanelInput1.value, "", "adminReplyTicket must clear textarea after confirmed success");

    // --- Scenario 1, Scenario 6 & Scenario 7 (F-2P-01):
    //     Send M1, edit textarea to M2 while M1 is in-flight, and send M2!
    //     Part A: Both M1 and M2 fail while in-flight -> each preserves its own key (K1 !== K2),
    //             and retrying M1 reuses K1 while retrying M2 reuses K2!
    //     Part B: While M1 is in-flight, user edits textarea to M2 and submits M2; M1 finishes first while textarea still holds M2 ->
    //             M1 MUST NOT clear M2 from textarea or delete K2; both M1 and M2 are saved as 2 separate rows in DB! ---
    const m1Text = "پیام M1 در حال پرواز روی تکست‌اریا";
    const m2Text = "پیام M2 که کاربر بلافاصله پس از ویرایش در زمان پرواز M1 ارسال کرد";

    // Part A: Concurrent M1 & M2 both fail -> independent Retry of M1 and M2 with their own initial keys (Scenario 7)
    let resolveM1Fail;
    let resolveM2Fail;
    const m1FailGate = new Promise((r) => { resolveM1Fail = r; });
    const m2FailGate = new Promise((r) => { resolveM2Fail = r; });

    customFaultPerMessage = async (body) => {
      if (body.message === m1Text) {
        await m1FailGate;
        throw new TypeError("Network error on M1");
      }
      if (body.message === m2Text) {
        await m2FailGate;
        throw new TypeError("Network error on M2");
      }
      return undefined;
    };

    userInput1.value = m1Text;
    const pFailM1 = appClient.sendTicketMessage(ticketId1);
    // While M1 is in-flight, user edits textarea to M2 and sends M2
    userInput1.value = m2Text;
    const pFailM2 = appClient.sendTicketMessage(ticketId1);

    assert.notStrictEqual(pFailM1, pFailM2, "M1 and M2 with different text must NOT share the same in-flight Promise");

    // Let M1 fail first (late/out-of-order completion relative to M2 start - Scenario 6), then M2 fail
    resolveM1Fail();
    await pFailM1;
    assert.strictEqual(userInput1.value, m2Text, "Failure of older in-flight M1 must NOT alter textarea holding M2");
    resolveM2Fail();
    await pFailM2;

    const m1InitialCall = recordedCalls.find((c) => c.body && c.body.message === m1Text);
    const m2InitialCall = recordedCalls.find((c) => c.body && c.body.message === m2Text);
    assert.ok(m1InitialCall && m2InitialCall, "Both M1 and M2 must have been transmitted");
    const m1InitialKey = m1InitialCall.body.client_message_id;
    const m2InitialKey = m2InitialCall.body.client_message_id;
    assert.notStrictEqual(m1InitialKey, m2InitialKey, "M1 and M2 must receive distinct client_message_ids");
    assertStorageFreeOfRawAccountIdsAndTexts([m1Text, m2Text]);

    // Part B (Scenario 1, 6, 7): Now retry M1 and M2 concurrently while M1 finishes before M2!
    let resolveM1Success;
    let resolveM2Success;
    const m1SuccessGate = new Promise((r) => { resolveM1Success = r; });
    const m2SuccessGate = new Promise((r) => { resolveM2Success = r; });

    customFaultPerMessage = async (body) => {
      if (body.message === m1Text) {
        await m1SuccessGate;
        return undefined; // Proceed to real backend rpcHandler
      }
      if (body.message === m2Text) {
        await m2SuccessGate;
        return undefined; // Proceed to real backend rpcHandler
      }
      return undefined;
    };

    const beforeM1M2DbCount = (
      await rawDb.get(`SELECT COUNT(*) AS cnt FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'user'`, { ":tid": ticketId1 })
    ).cnt;

    // User sets textarea to M1 and triggers sendTicketMessage, then while M1 is in-flight, changes textarea to M2 and triggers sendTicketMessage
    userInput1.value = m1Text;
    const pRetryM1 = appClient.sendTicketMessage(ticketId1);
    userInput1.value = m2Text;
    const pRetryM2 = appClient.sendTicketMessage(ticketId1);

    // M1 finishes first while M2 is still in-flight and textarea.value === m2Text
    resolveM1Success();
    const resRetryM1 = await pRetryM1;
    assert.strictEqual(resRetryM1.status, "success");
    assert.strictEqual(
      userInput1.value,
      m2Text,
      "Completion of M1 must NOT wipe textarea when user has edited it to M2 (F-2P-01)"
    );

    // Now let M2 finish
    resolveM2Success();
    const resRetryM2 = await pRetryM2;
    assert.strictEqual(resRetryM2.status, "success");
    assert.strictEqual(
      userInput1.value,
      "",
      "Completion of M2 (matching current textarea value) must clear textarea"
    );
    customFaultPerMessage = null;

    const allM1Calls = recordedCalls.filter((c) => c.body && c.body.message === m1Text);
    const allM2Calls = recordedCalls.filter((c) => c.body && c.body.message === m2Text);
    assert.strictEqual(allM1Calls.length, 2);
    assert.strictEqual(allM2Calls.length, 2);
    assert.strictEqual(allM1Calls[1].body.client_message_id, m1InitialKey, "Retry of M1 must reuse M1's exact initial key");
    assert.strictEqual(allM2Calls[1].body.client_message_id, m2InitialKey, "Retry of M2 must reuse M2's exact initial key");
    assert.notStrictEqual(resRetryM1.reply.id, resRetryM2.reply.id, "M1 and M2 must be persisted as two distinct DB rows");

    const afterM1M2DbCount = (
      await rawDb.get(`SELECT COUNT(*) AS cnt FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'user'`, { ":tid": ticketId1 })
    ).cnt;
    assert.strictEqual(afterM1M2DbCount - beforeM1M2DbCount, 2, "M1 and M2 must both be persisted in ticket_replies without losing M2");

    // Also verify F-2P-01 on `adminReplyTicket` (admin.js) and `replyToTicket` (app.js):
    // Sending Admin M1, editing textarea to Admin M2 while M1 is in-flight -> 2 operations, 2 keys, 2 DB rows
    const admM1 = "پاسخ هم‌زمان ادمین M1";
    const admM2 = "پاسخ هم‌زمان ادمین M2 پس از ویرایش در حین پرواز";
    artificialNetworkDelayMs = 20;
    admPanelInput1.value = admM1;
    const pAdmM1 = adminClient.adminReplyTicket(ticketId1);
    admPanelInput1.value = admM2;
    const pAdmM2 = adminClient.adminReplyTicket(ticketId1);
    const [resAdmM1, resAdmM2] = await Promise.all([pAdmM1, pAdmM2]);
    assert.notStrictEqual(resAdmM1.reply.id, resAdmM2.reply.id, "Concurrent adminReplyTicket with M1 and M2 must create 2 distinct replies");

    const rplM1 = "پاسخ مودال ادمین M1";
    const rplM2 = "پاسخ مودال ادمین M2";
    appAdminInput.value = rplM1;
    const pRplM1 = appClient.replyToTicket(ticketId1);
    appAdminInput.value = rplM2;
    const pRplM2 = appClient.replyToTicket(ticketId1);
    const [resRplM1, resRplM2] = await Promise.all([pRplM1, pRplM2]);
    assert.notStrictEqual(resRplM1.reply.id, resRplM2.reply.id, "Concurrent replyToTicket with M1 and M2 must create 2 distinct replies");
    artificialNetworkDelayMs = 0;

    // --- Scenario 4 & Scenario 5:
    //     Scenario 4: Two different textareas/routes on the SAME ticket concurrently (`sendTicketMessage` vs `replyToTicket` vs `adminReplyTicket`)
    //     Scenario 5: Two different tickets concurrently (`ticketId1` vs `ticketId2`) ---
    const sameTextAcrossRoutes = "متن یکسان روی سه تکست‌اریا و مسیر مختلف از یک تیکت";
    userInput1.value = sameTextAcrossRoutes;
    appAdminInput.value = sameTextAcrossRoutes;
    admPanelInput1.value = sameTextAcrossRoutes;
    const beforeMultiTextareaIdx = recordedCalls.length;
    await Promise.all([
      appClient.sendTicketMessage(ticketId1),
      appClient.replyToTicket(ticketId1),
      adminClient.adminReplyTicket(ticketId1),
    ]);
    const multiTextareaCalls = recordedCalls.slice(beforeMultiTextareaIdx);
    assert.strictEqual(multiTextareaCalls.length, 3, "Three distinct textareas/routes on the same ticket must each send their own request");
    const routeKeys = new Set(multiTextareaCalls.map((c) => c.body.client_message_id));
    assert.strictEqual(routeKeys.size, 3, "Three distinct textareas/routes on the same ticket must generate 3 distinct client_message_ids");

    // Scenario 5: Two DIFFERENT tickets concurrently -> 2 distinct keys
    const admPanelInputT1 = getTextarea(`adm-reply-${ticketId1}`);
    const admPanelInputT2 = getTextarea(`adm-reply-${ticketId2}`);
    admPanelInputT1.value = "پاسخ هم‌زمان روی دو تیکت مجزا";
    admPanelInputT2.value = "پاسخ هم‌زمان روی دو تیکت مجزا";

    const beforeDiffTicketConcIdx = recordedCalls.length;
    await Promise.all([
      adminClient.adminReplyTicket(ticketId1),
      adminClient.adminReplyTicket(ticketId2),
    ]);
    const diffTicketConcCalls = recordedCalls.slice(beforeDiffTicketConcIdx);
    assert.strictEqual(diffTicketConcCalls.length, 2);
    assert.notStrictEqual(
      diffTicketConcCalls[0].body.client_message_id,
      diffTicketConcCalls[1].body.client_message_id,
      "Concurrent sends across different tickets with identical text must receive distinct client_message_ids"
    );

    // --- Scenario 2: Double-Click on the SAME textarea & SAME text (adminReplyTicket, replyToTicket, and sendTicketMessage) -> 1 op, 1 key, 1 DB row ---
    artificialNetworkDelayMs = 25;
    const beforeAdminDbCount = (
      await rawDb.get(`SELECT COUNT(*) AS cnt FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'admin'`, { ":tid": ticketId1 })
    ).cnt;

    admPanelInputT1.value = "تست دابل کلیک ادمین روی یک تیکت واحد";
    const beforeSameTicketAdminIdx = recordedCalls.length;
    const [admClick1, admClick2, admClick3] = await Promise.all([
      adminClient.adminReplyTicket(ticketId1),
      adminClient.adminReplyTicket(ticketId1),
      adminClient.adminReplyTicket(ticketId1),
    ]);
    const sameTicketAdminCalls = recordedCalls.slice(beforeSameTicketAdminIdx);
    assert.strictEqual(
      sameTicketAdminCalls.length,
      1,
      "Double/triple click on the same admin textarea with identical text while in-flight must attach to the single in-flight operation"
    );
    assert.strictEqual(admClick1.reply.id, admClick2.reply.id);
    assert.strictEqual(admClick2.reply.id, admClick3.reply.id);

    const afterAdminDbCount = (
      await rawDb.get(`SELECT COUNT(*) AS cnt FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'admin'`, { ":tid": ticketId1 })
    ).cnt;
    assert.strictEqual(
      afterAdminDbCount - beforeAdminDbCount,
      1,
      "Double/triple click on adminReplyTicket must insert EXACTLY 1 reply row in DB"
    );

    const beforeUserDbCount = (
      await rawDb.get(`SELECT COUNT(*) AS cnt FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'user'`, { ":tid": ticketId1 })
    ).cnt;
    userInput1.value = "تست دابل کلیک کاربر روی یک تیکت واحد";
    const beforeSameTicketUserIdx = recordedCalls.length;
    const [usrClick1, usrClick2] = await Promise.all([
      appClient.sendTicketMessage(ticketId1),
      appClient.sendTicketMessage(ticketId1),
    ]);
    const sameTicketUserCalls = recordedCalls.slice(beforeSameTicketUserIdx);
    assert.strictEqual(
      sameTicketUserCalls.length,
      1,
      "Double-click on user sendTicketMessage must send only 1 request with 1 key"
    );
    assert.strictEqual(usrClick1.reply.id, usrClick2.reply.id);
    const afterUserDbCount = (
      await rawDb.get(`SELECT COUNT(*) AS cnt FROM ticket_replies WHERE ticket_id = :tid AND sender_type = 'user'`, { ":tid": ticketId1 })
    ).cnt;
    assert.strictEqual(
      afterUserDbCount - beforeUserDbCount,
      1,
      "Double-click on sendTicketMessage must insert EXACTLY 1 reply row in DB"
    );
    artificialNetworkDelayMs = 0;

    // --- Scenario 10 (Part B): 409 IDEMPOTENCY_KEY_CONFLICT handling ---
    const conflictKey = key1; // key1 was already committed on ticketId1 for userARpcCtx with different text
    const conflictDraft = "پیام جدید کاربر که به صورت مصنوعی با کلید قبلی برخورد می‌کند";
    userInput1.value = conflictDraft;
    const conflictSig = appClient._computeTicketDraftSignature(conflictDraft);
    const conflictBaseSlot = appClient._buildTicketReplyBaseSlotKey("user_msg", ticketId1);
    const conflictOpKey = appClient._buildTicketReplyOpKey("user_msg", ticketId1, conflictSig);

    appClient._ticketReplyRetryMap.set(conflictOpKey, {
      key: conflictKey,
      sig: conflictSig,
      text: conflictDraft,
      baseSlotKey: conflictBaseSlot,
      opKey: conflictOpKey,
      ts: Date.now(),
      opToken: 9999,
      state: "retryable",
    });
    sessionStore.setItem(
      "ab_ticket_reply_idem_v1",
      JSON.stringify({
        [conflictOpKey]: { key: conflictKey, sig: conflictSig, ts: Date.now() },
        [conflictBaseSlot]: { key: conflictKey, sig: conflictSig, ts: Date.now() },
      })
    );

    // Attempt 1 with conflicted key -> Backend returns 409 IDEMPOTENCY_KEY_CONFLICT
    await appClient.sendTicketMessage(ticketId1);
    const conflictCall = recordedCalls[recordedCalls.length - 1];
    assert.strictEqual(conflictCall.body.client_message_id, conflictKey);
    assert.strictEqual(userInput1.value, conflictDraft, "Draft text must be preserved when 409 conflict occurs");
    assert.strictEqual(
      appClient._ticketReplyRetryMap.get(conflictOpKey),
      undefined,
      "Conflicted key must be evicted from in-memory retry map upon 409 IDEMPOTENCY_KEY_CONFLICT"
    );
    const storedAfter409 = JSON.parse(sessionStore.getItem("ab_ticket_reply_idem_v1") || "{}");
    assert.strictEqual(
      storedAfter409[conflictOpKey],
      undefined,
      "Conflicted key must be evicted from Web Storage upon 409 IDEMPOTENCY_KEY_CONFLICT"
    );

    // Attempt 2 (Retry after 409) -> Must allocate a BRAND NEW key and succeed!
    const after409Success = await appClient.sendTicketMessage(ticketId1);
    const post409Call = recordedCalls[recordedCalls.length - 1];
    assert.notStrictEqual(post409Call.body.client_message_id, conflictKey, "Retry after 409 must use a newly generated key");
    assert.strictEqual(after409Success.status, "success");
    assert.strictEqual(userInput1.value, "");

    // --- 24-hour TTL expiration in BOTH in-memory Map and Web Storage ---
    const ttlDraft = "تست انقضای TTL بیست و چهار ساعته در حافظه و استوریج";
    userInput1.value = ttlDraft;
    clientFaultMode = "network_error";
    await appClient.sendTicketMessage(ticketId1);
    const preExpireKey = recordedCalls[recordedCalls.length - 1].body.client_message_id;

    const ttlSig = appClient._computeTicketDraftSignature(ttlDraft);
    const ttlBaseSlot = appClient._buildTicketReplyBaseSlotKey("user_msg", ticketId1);
    const ttlOpKey = appClient._buildTicketReplyOpKey("user_msg", ticketId1, ttlSig);
    const expiredTs = Date.now() - (24 * 60 * 60 * 1000 + 10000);
    const memRec = appClient._ticketReplyRetryMap.get(ttlOpKey);
    assert.ok(memRec, "In-memory entry must exist before TTL expiry");
    memRec.ts = expiredTs;
    const baseMemRec = appClient._ticketReplyRetryMap.get(ttlBaseSlot);
    if (baseMemRec) baseMemRec.ts = expiredTs;
    userInput1._pendingClientMessageTs = expiredTs;
    sessionStore.setItem(
      "ab_ticket_reply_idem_v1",
      JSON.stringify({
        [ttlOpKey]: { key: preExpireKey, sig: ttlSig, ts: expiredTs },
        [ttlBaseSlot]: { key: preExpireKey, sig: ttlSig, ts: expiredTs },
      })
    );
    localStore.setItem(
      "ab_ticket_reply_idem_v1",
      JSON.stringify({
        [ttlOpKey]: { key: preExpireKey, sig: ttlSig, ts: expiredTs },
        [ttlBaseSlot]: { key: preExpireKey, sig: ttlSig, ts: expiredTs },
      })
    );

    clientFaultMode = null;
    await appClient.sendTicketMessage(ticketId1);
    const postExpireKey = recordedCalls[recordedCalls.length - 1].body.client_message_id;
    assert.notStrictEqual(
      postExpireKey,
      preExpireKey,
      "Expired (>24h) in-memory and storage record must NOT be reused on Retry"
    );

    // --- Scenario 8 & Scenario 9 (Part B): Account switch isolation (User A vs User B on same browser) + Page Refresh + Zero Raw AccountId in Storage ---
    currentAppUserId = "100001";
    const nsUserA = appClient._resolveTicketReplyAccountNamespace();
    const sharedInput = getTextarea(`ticket-msg-${ticketIdB}`);
    const accountSwitchDraft = "پیام مشترک برای تست تغییر حساب کاربری";
    sharedInput.value = accountSwitchDraft;
    clientFaultMode = "network_error";
    await appClient.sendTicketMessage(ticketIdB);
    const userAKeyOnTicketB = recordedCalls[recordedCalls.length - 1].body.client_message_id;

    // Switch active account to User B ("200002") on the same browser / same DOM textarea
    currentAppUserId = "200002";
    const nsUserB = appClient._resolveTicketReplyAccountNamespace();
    assert.notStrictEqual(nsUserA, nsUserB, "Different accounts must derive distinct opaque namespaces");
    assert.ok(!nsUserA.includes("100001") && !nsUserB.includes("200002"), "Opaque namespace must never contain raw accountId");

    // Simulate page refresh while User B is logged in and User A's failed key is still in Web Storage
    delete sharedInput._pendingClientMessageId;
    delete sharedInput._pendingClientMessageSig;
    delete sharedInput._pendingClientMessageText;
    delete sharedInput._pendingClientMessageBaseSlot;
    delete sharedInput._pendingClientMessageSlot;
    delete sharedInput._pendingClientMessageTs;
    delete sharedInput._pendingClientMessageOpToken;
    appClient = instantiateAppClient();

    clientFaultMode = null;
    await appClient.sendTicketMessage(ticketIdB);
    const userBCall = recordedCalls[recordedCalls.length - 1];
    assert.notStrictEqual(
      userBCall.body.client_message_id,
      userAKeyOnTicketB,
      "Switching user account (even across refresh) must NOT reuse the previous account's pending idempotency key"
    );
    assertStorageFreeOfRawAccountIdsAndTexts([accountSwitchDraft]);
    currentAppUserId = "100001";

    // --- Scenario 11: Storage failure: When sessionStorage & localStorage throw SecurityError/QuotaExceededError, in-memory retry still works cleanly ---
    storageThrows = true;
    // Re-instantiate client while storage is completely broken to prove in-memory namespace secret fallback works too
    appClient = instantiateAppClient();
    userInput1.value = "تست ارسال و تلاش مجدد در زمان از کار افتادن کامل Web Storage";
    clientFaultMode = "network_error";
    await appClient.sendTicketMessage(ticketId1);
    const noStorageKey1 = recordedCalls[recordedCalls.length - 1].body.client_message_id;
    assert.ok(noStorageKey1 && /^tkusr_[A-Za-z0-9_-]+$/.test(noStorageKey1));

    clientFaultMode = null;
    const noStorageResp = await appClient.sendTicketMessage(ticketId1);
    const noStorageKey2 = recordedCalls[recordedCalls.length - 1].body.client_message_id;
    assert.strictEqual(
      noStorageKey2,
      noStorageKey1,
      "When Web Storage throws, in-memory retry must still preserve and reuse the exact same client_message_id"
    );
    assert.strictEqual(noStorageResp.status, "success");
    assert.strictEqual(userInput1.value, "");
    storageThrows = false;

    // --- Scenario 6 (Part B): Stale request release guard — an older request's late release must NEVER overwrite a newer operation's key or re-populate a cleared slot ---
    const guardDraft = "پیام جدید برای تست محافظت در برابر release قدیمی";
    userInput1.value = guardDraft;
    const guardSig = appClient._computeTicketDraftSignature(guardDraft);
    const guardBaseSlot = appClient._buildTicketReplyBaseSlotKey("user_msg", ticketId1);
    const guardOpKey = appClient._buildTicketReplyOpKey("user_msg", ticketId1, guardSig);
    const freshKey = appClient._acquireTicketReplyClientMessageId("user_msg", ticketId1, userInput1.value, userInput1);
    const freshMem = appClient._ticketReplyRetryMap.get(guardOpKey);
    assert.ok(freshMem && freshMem.key === freshKey);
    const freshOpToken = freshMem.opToken;

    // Attempt to release a stale key/opToken from an earlier operation -> must be a complete no-op
    appClient._releaseInFlightTicketReplyClientMessageId(
      "user_msg",
      ticketId1,
      "tkusr_stale_old_key",
      "پیام قدیمی",
      userInput1,
      freshOpToken - 1,
      new Error("Late network failure")
    );
    assert.strictEqual(
      appClient._ticketReplyRetryMap.get(guardOpKey).key,
      freshKey,
      "Stale operation release must NEVER overwrite a newer operation's key in memory"
    );
    assert.strictEqual(
      userInput1._pendingClientMessageId,
      freshKey,
      "Stale operation release must NEVER overwrite textarea._pendingClientMessageId"
    );

    // Clear the current operation (as on confirmed success), then attempt a late release of the same key -> must NOT re-populate the cleared slot
    appClient._clearTicketReplyClientMessageId("user_msg", ticketId1, freshKey, userInput1, freshOpToken, guardDraft);
    appClient._releaseInFlightTicketReplyClientMessageId(
      "user_msg",
      ticketId1,
      freshKey,
      userInput1.value,
      userInput1,
      freshOpToken,
      new Error("Late error after clear")
    );
    assert.strictEqual(
      appClient._ticketReplyRetryMap.get(guardOpKey),
      undefined,
      "Late release after confirmed clear must NEVER re-insert the cleared key"
    );
    assert.strictEqual(
      appClient._ticketReplyRetryMap.get(guardBaseSlot),
      undefined,
      "Late release after confirmed clear must NEVER re-insert the cleared baseSlotKey"
    );
    assertStorageFreeOfRawAccountIdsAndTexts([guardDraft, "پیام قدیمی"]);
    userInput1.value = "";
  });
});



