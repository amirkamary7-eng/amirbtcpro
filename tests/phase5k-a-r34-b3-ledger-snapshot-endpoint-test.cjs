// ============================================================================
// Phase 5K-A-R34-B3 — Secure Ledger Snapshot Endpoint Verification Suite
// File: tests/phase5k-a-r34-b3-ledger-snapshot-endpoint-test.cjs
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
  if (url === "virtual:sdk/fetch") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`export const fetch = globalThis.fetch; export default fetch;\`,
    };
  }
  if (url === "virtual:sdk/api") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`export const api = {}; export default api;\`,
    };
  }
  if (url === "virtual:sdk") {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        export const db = globalThis.__TEST_SDK_DB__;
        export const fetch = globalThis.fetch;
        export const api = {};
        export default { db, fetch, api };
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

test("Phase 5K-A-R34-B3 — Secure Ledger Snapshot Endpoint Suite", async (t) => {
  const { signTelegramWebAppInitData } = await import("../tgcloud/lib/security-boundary.js");
  const { setSecret, INTERNAL_VAULT_ACCESS } = await import("../tgcloud/lib/secrets-vault.js");
  const { createLedgerSnapshotHandler } = await import("../tgcloud/endpoints/ledger_snapshot.js");

  const TEST_BOT_TOKEN = "1234567890:ABCdefGhIJKlmNoPQRsTUVwxyZ_1234567";
  const ADMIN_TELEGRAM_ID = "831704732";
  const REGULAR_USER_TELEGRAM_ID = "999888777";

  async function setupDbWithSecretsAndAdmins() {
    const db = createTestDatabase();
    globalThis.__TEST_SDK_DB__ = db;

    // Set BOT_TOKEN in _system_secrets
    await setSecret(
      db,
      { keyName: "BOT_TOKEN", secretVal: TEST_BOT_TOKEN, description: "Test Bot Token" },
      { callerToken: INTERNAL_VAULT_ACCESS }
    );

    // Seed super_admin in admins table
    await db.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:tid, 'super_admin', '["*"]', 1, unixepoch(), unixepoch())`,
      { ":tid": ADMIN_TELEGRAM_ID }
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
    const db = await setupDbWithSecretsAndAdmins();
    const handler = createLedgerSnapshotHandler({ db });

    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await handler({ method });
      assert.strictEqual(res.status, 405);
      assert.strictEqual(res.body.ok, false);
      assert.strictEqual(res.body.code, "METHOD_NOT_ALLOWED");
    }
  });

  await t.test("2. Rejects request with missing or malformed initData with 401 Unauthorized", async () => {
    const db = await setupDbWithSecretsAndAdmins();
    const handler = createLedgerSnapshotHandler({ db });

    // Missing header entirely
    const resNoAuth = await handler({ method: "POST", headers: {} });
    assert.strictEqual(resNoAuth.status, 401);
    assert.strictEqual(resNoAuth.body.ok, false);
    assert.strictEqual(resNoAuth.body.code, "UNAUTHORIZED_MISSING_INIT_DATA");

    // Malformed initData
    const resBadAuth = await handler({
      method: "POST",
      headers: { "x-telegram-init-data": "garbage_query_string" },
    });
    assert.strictEqual(resBadAuth.status, 401);
    assert.strictEqual(resBadAuth.body.ok, false);
  });

  await t.test("3. Rejects request with untrusted client headers without verified platform context with 401 Unauthorized", async () => {
    const db = await setupDbWithSecretsAndAdmins();
    const handler = createLedgerSnapshotHandler({ db });

    const validInitData = await signTelegramWebAppInitData(
      { id: ADMIN_TELEGRAM_ID, username: "admin_user" },
      TEST_BOT_TOKEN
    );
    const tamperedInitData = validInitData.replace(ADMIN_TELEGRAM_ID, "999999999");

    const res = await handler({
      method: "POST",
      headers: { "x-telegram-init-data": tamperedInitData },
    });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.ok, false);
    assert.strictEqual(res.body.code, "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER");
  });

  await t.test("4. Rejects authenticated non-admin user with 403 Forbidden", async () => {
    const db = await setupDbWithSecretsAndAdmins();
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    const res = await handler(
      { method: "POST" },
      {
        initData: {
          user: { id: REGULAR_USER_TELEGRAM_ID, username: "regular_user" },
          auth_date: now,
        },
      }
    );
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.ok, false);
    assert.strictEqual(res.body.code, "FORBIDDEN_ADMIN_ONLY");
  });

  await t.test("5. Accepts cryptographically valid admin request, returns sanitized summary, and executes in read-only mode", async () => {
    const db = await setupDbWithSecretsAndAdmins();
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    // Capture DB state before call
    const txBefore = await db.all("SELECT * FROM token_transactions");
    const balBefore = await db.all("SELECT * FROM token_balances");

    const res = await handler(
      { method: "POST" },
      {
        initData: {
          user: { id: ADMIN_TELEGRAM_ID, username: "admin_user" },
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


  await t.test("6. Rejects legacy 'superadmin' with ['all'] and accepts 'admin' with explicit 'wallet.view'", async () => {
    const db = await setupDbWithSecretsAndAdmins();
    const handler = createLedgerSnapshotHandler({ db });
    const now = Math.floor(Date.now() / 1000);

    await db.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES ('555111222', 'superadmin', '["all"]', 1, unixepoch(), unixepoch())`
    );
    await db.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES ('555111333', 'admin', '["wallet.view"]', 1, unixepoch(), unixepoch())`
    );

    const legacyRes = await handler(
      { method: "POST" },
      {
        initData: {
          user: { id: "555111222", username: "legacy_superadmin" },
          auth_date: now,
        },
      }
    );
    assert.strictEqual(legacyRes.status, 403);
    assert.strictEqual(legacyRes.body.code, "FORBIDDEN_ADMIN_ONLY");

    const walletRes = await handler(
      { method: "POST" },
      {
        initData: {
          user: { id: "555111333", username: "wallet_admin" },
          auth_date: now,
        },
      }
    );
    assert.strictEqual(walletRes.status, 200);
    assert.strictEqual(walletRes.body.ok, true);
  });
});
