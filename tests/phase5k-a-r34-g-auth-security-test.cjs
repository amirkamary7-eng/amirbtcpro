// ============================================================================
// Phase 5K-A-R34-I — Hardened Native Auth Security Verification Suite
// File: tests/phase5k-a-r34-g-auth-security-test.cjs
// ============================================================================

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { register } = require("node:module");

// Register virtual sdk/db module loader for Telegram Serverless tests
register(
  "data:text/javascript," +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "sdk/db" || specifier === "sdk/fetch" || specifier === "sdk/api" || specifier === "sdk") {
    return { url: "virtual:" + specifier, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === "virtual:sdk/db") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export const db = globalThis.__TEST_SDK_DB__;
        export const sql = (strings, ...values) => ({ strings, values });
        sql.raw = (str) => ({ strings: [str], values: [] });
        export const eq = (a, b) => ({ op: "eq", a, b });
        export default { db, sql, eq };
      \`,
    };
  }
  return nextLoad(url, context);
}
`)
);

const sqliteSqlPath = path.join(__dirname, "..", "scripts", "sqlite-schema.sql");
const sqliteSqlSrc = fs.readFileSync(sqliteSqlPath, "utf8");

function createTestDatabase() {
  const memDb = new DatabaseSync(":memory:");
  memDb.exec(sqliteSqlSrc);

  return {
    raw: memDb,
    async run(sql, params = {}) {
      return memDb.prepare(sql).run(params);
    },
    async all(sql, params = {}) {
      return memDb.prepare(sql).all(params);
    },
    async get(sql, params = {}) {
      return memDb.prepare(sql).get(params);
    },
    async exec(sql) {
      return memDb.exec(sql);
    },
  };
}

test("Phase 5K-A-R34-I — Hardened Native Auth & Injection Prevention Suite", async (t) => {
  const { createLedgerSnapshotHandler, validatePlatformInitData } = await import(
    "../tgcloud/endpoints/ledger_snapshot.js"
  );

  const ADMIN_TELEGRAM_ID = "831704732";
  const REGULAR_USER_TELEGRAM_ID = "7489650456";

  async function setupTestDb() {
    const db = createTestDatabase();

    // Seed active admin with explicit wallet.view permission in admins table
    await db.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:uid, 'admin', '["wallet.view"]', 1, unixepoch(), unixepoch())`,
      { ":uid": ADMIN_TELEGRAM_ID }
    );

    // Seed sample ledger data
    await db.run(
      `INSERT INTO token_transactions (id, user_id, amount, tx_type, status, source, ref_id)
       VALUES (1, :uid, 100, 'bonus', 'completed', 'system', 'ref_init_1')`,
      { ":uid": ADMIN_TELEGRAM_ID }
    );

    return db;
  }

  await t.test("1. Rejects non-POST methods with 405 Method Not Allowed", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });

    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await handler({ method }, {});
      assert.strictEqual(res.status, 405);
      assert.strictEqual(res.body.ok, false);
      assert.strictEqual(res.body.code, "METHOD_NOT_ALLOWED");
    }
  });

  await t.test("2. Rejects request with missing real ctx.initData with 401 Unauthorized", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });

    // Both input and ctx empty
    const resEmpty = await handler({ method: "POST" }, {});
    assert.strictEqual(resEmpty.status, 401);
    assert.strictEqual(resEmpty.body.ok, false);
    assert.strictEqual(resEmpty.body.code, "UNAUTHORIZED_MISSING_INIT_DATA");

    // ctx is null or undefined
    const resNullCtx = await handler({ method: "POST" }, null);
    assert.strictEqual(resNullCtx.status, 401);
    assert.strictEqual(resNullCtx.body.code, "UNAUTHORIZED_MISSING_INIT_DATA");
  });

  await t.test("3. CRITICAL INJECTION DEFENSE: Rejects spoofed input.ctx.initData with 401 Unauthorized", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    // Malicious attacker payload attempting to forge admin identity via input (first argument)
    const spoofedInput = {
      method: "POST",
      ctx: {
        initData: {
          user: { id: ADMIN_TELEGRAM_ID, username: "fake_admin" },
          auth_date: now,
        },
      },
      initData: {
        user: { id: ADMIN_TELEGRAM_ID },
        auth_date: now,
      },
    };

    // Called with empty ctx (second argument) — exactly what occurs on raw HTTP request
    const res = await handler(spoofedInput, {});
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.ok, false);
    assert.strictEqual(res.body.code, "UNAUTHORIZED_MISSING_INIT_DATA");
  });

  await t.test("4. TIME INJECTION DEFENSE: Client-controlled input.nowEpoch has zero effect on validation", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });
    const realNow = Math.floor(Date.now() / 1000);

    // Attacker crafts expired auth_date, but sends forged input.nowEpoch matching the expired timestamp
    const expiredAuthDate = realNow - 100000;
    const maliciousInput = {
      method: "POST",
      nowEpoch: expiredAuthDate, // Attacker attempts to trick server clock
      nowSec: expiredAuthDate,
    };

    const ctx = {
      initData: {
        user: { id: ADMIN_TELEGRAM_ID },
        auth_date: expiredAuthDate,
      },
      // Notice: ctx does NOT have nowEpoch override; uses server clock
    };

    const res = await handler(maliciousInput, ctx);
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.ok, false);
    assert.strictEqual(res.body.code, "EXPIRED_INIT_DATA");
  });

  await t.test("5. Rejects client-supplied spoofed headers without verified platform context", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });

    const res = await handler(
      {
        method: "POST",
        headers: { "x-telegram-init-data": "user=%7B%22id%22%3A831704732%7D&auth_date=1700000000" },
      },
      {}
    );

    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.ok, false);
    assert.strictEqual(res.body.code, "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER");
  });

  await t.test("6. Structural validation: Rejects ctx.initData missing user or with invalid user.id", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    // Missing user
    const resNoUser = await handler({ method: "POST" }, { initData: { auth_date: now } });
    assert.strictEqual(resNoUser.status, 401);
    assert.strictEqual(resNoUser.body.code, "MISSING_USER_IN_INIT_DATA");

    // Invalid user IDs
    for (const badId of ["not_a_number", "-500", "0", "", "   ", null, undefined]) {
      const resBadId = await handler(
        { method: "POST" },
        { initData: { user: { id: badId }, auth_date: now } }
      );
      assert.strictEqual(resBadId.status, 401);
      assert.strictEqual(resBadId.body.code, "INVALID_USER_ID");
    }
  });

  await t.test("7. Structural validation: Rejects expired or future auth_date in ctx.initData", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });
    const testNow = 1754000000;

    // Missing auth_date
    const resNoDate = await handler(
      { method: "POST" },
      { initData: { user: { id: ADMIN_TELEGRAM_ID } }, nowEpoch: testNow }
    );
    assert.strictEqual(resNoDate.status, 401);
    assert.strictEqual(resNoDate.body.code, "MISSING_AUTH_DATE");

    // Expired (> 24 hours ago)
    const resExpired = await handler(
      { method: "POST" },
      { initData: { user: { id: ADMIN_TELEGRAM_ID }, auth_date: testNow - 90000 }, nowEpoch: testNow }
    );
    assert.strictEqual(resExpired.status, 401);
    assert.strictEqual(resExpired.body.code, "EXPIRED_INIT_DATA");

    // Future (> 5 minutes ahead)
    const resFuture = await handler(
      { method: "POST" },
      { initData: { user: { id: ADMIN_TELEGRAM_ID }, auth_date: testNow + 500 }, nowEpoch: testNow }
    );
    assert.strictEqual(resFuture.status, 401);
    assert.strictEqual(resFuture.body.code, "FUTURE_AUTH_DATE");
  });

  await t.test("8. Access Control: Rejects non-admin, empty-perm admin, wildcard non-super_admin, and unknown role with 403 Forbidden", async () => {
    const db = await setupTestDb();
    await db.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES ('7489650457', 'admin', '[]', 1, unixepoch(), unixepoch()),
              ('7489650458', 'admin', '["*"]', 1, unixepoch(), unixepoch()),
              ('7489650459', 'superadmin', '["all"]', 1, unixepoch(), unixepoch()),
              ('7489650460', 'unknown_role', '["wallet.view"]', 1, unixepoch(), unixepoch())`
    );
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    for (const uid of [REGULAR_USER_TELEGRAM_ID, "7489650457", "7489650458", "7489650459", "7489650460"]) {
      const res = await handler(
        { method: "POST" },
        {
          initData: {
            user: { id: uid, username: "denied_caller" },
            auth_date: now,
          },
        }
      );

      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.ok, false);
      assert.strictEqual(res.body.code, "FORBIDDEN_ADMIN_ONLY");
    }
  });

  await t.test("9. Access Control: Accepts verified active admin, returns sanitized snapshot metrics, and preserves zero-mutation invariant", async () => {
    const db = await setupTestDb();
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    // Capture DB state before call
    const txBefore = await db.all("SELECT * FROM token_transactions");
    const balBefore = await db.all("SELECT * FROM token_balances");

    const res = await handler(
      { method: "POST" },
      {
        initData: {
          user: { id: ADMIN_TELEGRAM_ID, username: "active_admin" },
          auth_date: now,
        },
      }
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
    assert.ok(typeof res.body.durationMs === "number");
    assert.ok(res.body.durationMs >= 0);

    // Verify metrics
    assert.strictEqual(res.body.metrics.transactionCount, 1);
    assert.strictEqual(res.body.metrics.balanceUserCount, 1);
    assert.strictEqual(res.body.metrics.totalBalance, 100);
    assert.strictEqual(res.body.metrics.totalSeq, 1);
    assert.strictEqual(res.body.metrics.minTxId, 1);
    assert.strictEqual(res.body.metrics.maxTxId, 1);

    // Verify hashes
    assert.strictEqual(typeof res.body.hashes.transactionsSha256, "string");
    assert.strictEqual(res.body.hashes.transactionsSha256.length, 64);
    assert.strictEqual(typeof res.body.hashes.balancesSha256, "string");
    assert.strictEqual(res.body.hashes.balancesSha256.length, 64);
    assert.strictEqual(typeof res.body.hashes.snapshotSha256, "string");
    assert.strictEqual(res.body.hashes.snapshotSha256.length, 64);

    // Verify immutableGuard
    assert.strictEqual(res.body.immutableGuard.length, 1);
    assert.strictEqual(res.body.immutableGuard[0].id, 1);
    assert.strictEqual(res.body.immutableGuard[0].ledger_immutable, 0);

    // Verify ZERO mutation occurred in database
    const txAfter = await db.all("SELECT * FROM token_transactions");
    const balAfter = await db.all("SELECT * FROM token_balances");
    assert.deepStrictEqual(txAfter, txBefore);
    assert.deepStrictEqual(balAfter, balBefore);

    // Verify NO raw user list or sensitive texts are leaked in the root response
    assert.strictEqual(res.body.transactions, undefined);
    assert.strictEqual(res.body.balances, undefined);
    assert.strictEqual(res.body.user_id, undefined);
    assert.strictEqual(res.body.telegram_id, undefined);
  });

  await t.test("10. Zero dependency on BOT_TOKEN or _system_secrets", async () => {
    const db = await setupTestDb();
    // Verify _system_secrets is empty
    const secrets = await db.all("SELECT * FROM _system_secrets");
    assert.strictEqual(secrets.length, 0);

    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    const res = await handler(
      { method: "POST" },
      {
        initData: {
          user: { id: ADMIN_TELEGRAM_ID },
          auth_date: now,
        },
      }
    );

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ok, true);
  });
});
