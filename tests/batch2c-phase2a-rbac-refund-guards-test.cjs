"use strict";

/**
 * AMIRBTC — Batch 2C / Phase 2A
 * Dedicated Verification Suite: RBAC Reverse-Escalation Guard & Pending-Refund Exact Settlement Guard
 * (`tests/batch2c-phase2a-rbac-refund-guards-test.cjs`)
 *
 * Verifies against real in-memory SQLite (`node:sqlite` DatabaseSync), real `migration-runner.js`,
 * real `createPublicDbProxy`, real `createRpcEndpointHandler`, and real `wallet-ledger.js`:
 *
 *   1. `tgcloud/lib/security-boundary.js`:
 *      - `view_transactions` NEVER grants `wallet.manage` (blocks reverse privilege escalation).
 *      - `wallet.view` NEVER grants `wallet.manage`.
 *      - `view_transactions` and `wallet.view` continue to pass `view_transactions` and `wallet.view`.
 *      - `wallet.manage` continues to pass `wallet.manage`, `view_transactions` (one-way read capability),
 *        and runtime `GET /api/admin/transactions`.
 *      - `super_admin` passes all permissions; inactive admins, unknown roles, and wildcards fail closed.
 *
 *   2. `tgcloud/lib/wallet-ledger.js` (`refundTransaction`):
 *      - Two pending refunds for the same user with the same amount and distinct `refund_ref_id`
 *        settle ONLY the targeted row; the sibling row remains `'pending'`.
 *      - Repeated settlement of the same refund is idempotent: no double credit in `token_transactions`,
 *        no balance inflation, and no settlement of sibling pending rows.
 *      - Rows with `original_ref_id = NULL` settle via exact `refund_ref_id`.
 *      - Deterministic default fallback (`refund:tx:<id>`) settles via `original_ref_id` ONLY when
 *        no explicit `refId` was passed and EXACTLY ONE pending row matches `original_ref_id`.
 *      - Cross-identifier overlap (`refund_ref_id` matches Row 1 while `original_ref_id` belongs to Row 2)
 *        fails closed (`0` rows settled).
 *      - Ambiguous duplicate `original_ref_id` (`>= 2` pending rows) fails closed on fallback (`0` rows settled),
 *        while passing an explicit `refund_ref_id` settles ONLY that exact row.
 *      - Maintenance lock (`ledger_maintenance_lock`), R33 `deleted_users` tombstone, and `claim:acct_del:*`
 *        fences block refund credit and leave `pending_refunds` untouched as `'pending'`.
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
    async exec(sql) {
      sqliteDb.exec(sql);
    },
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        sqliteDb.exec(trimmed);
        return { rowsAffected: 1, lastInsertRowid: 0 };
      }
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const info = stmt.run(bound);
      return {
        rowsAffected: Number(info.changes ?? 0),
        lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      };
    },
    async get(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row ?? null;
    },
    async all(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return rows ?? [];
    },
  };
}

function makeInitData(id, overrides = {}) {
  return {
    user: {
      id: Number(id),
      username: overrides.username || `user_${id}`,
      first_name: overrides.first_name || `First${id}`,
      last_name: overrides.last_name || `Last${id}`,
      language_code: overrides.language_code || "fa",
      is_premium: Boolean(overrides.is_premium),
    },
    auth_date: overrides.auth_date || Math.floor(Date.now() / 1000),
    query_id: "AAH_BATCH2C_PHASE2A_TEST",
  };
}

async function createBootstrappedEnv() {
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const securityMod = await import("../tgcloud/lib/security-boundary.js");
  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const walletMod = await import("../tgcloud/lib/wallet-ledger.js");

  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite);
  await migrationMod.migrateUp(rawDb);
  const publicDb = vaultMod.createPublicDbProxy(rawDb);
  const rpcHandler = rpcMod.createRpcEndpointHandler({ rawDb });

  return { sqlite, rawDb, publicDb, rpcHandler, securityMod, walletMod };
}

describe("Batch 2C / Phase 2A — RBAC & Pending-Refund Ledger Guards", () => {
  it("1. RBAC: view_transactions and wallet.view are strictly denied for wallet.manage while preserving read-only and one-way wallet.manage access", async () => {
    const {
      evaluateAdminAuthorization,
      hasAdminPermission,
      LEGACY_ADMIN_PERMISSION_MAP,
      LEGACY_ADMIN_REVERSE_PERMISSION_MAP,
    } = await import("../tgcloud/lib/security-boundary.js");

    // Contract maps verification
    assert.deepEqual(LEGACY_ADMIN_PERMISSION_MAP.view_transactions, ["wallet.view", "wallet.manage"]);
    assert.deepEqual(LEGACY_ADMIN_REVERSE_PERMISSION_MAP.view_transactions, ["wallet.view"]);
    assert.equal(LEGACY_ADMIN_REVERSE_PERMISSION_MAP.view_transactions.includes("wallet.manage"), false);

    // Case A: Admin with only legacy `view_transactions`
    const viewTxAdmin = { active: 1, role: "admin", permissions: JSON.stringify(["view_transactions"]) };
    assert.equal(evaluateAdminAuthorization(viewTxAdmin, "view_transactions").authorized, true);
    assert.equal(evaluateAdminAuthorization(viewTxAdmin, "wallet.view").authorized, true);
    const viewTxToManage = evaluateAdminAuthorization(viewTxAdmin, "wallet.manage");
    assert.equal(viewTxToManage.authorized, false);
    assert.equal(viewTxToManage.reason, "FORBIDDEN_MISSING_PERMISSION");

    // Case B: Admin with only granular `wallet.view`
    const walletViewAdmin = { active: 1, role: "admin", permissions: JSON.stringify(["wallet.view"]) };
    assert.equal(evaluateAdminAuthorization(walletViewAdmin, "wallet.view").authorized, true);
    assert.equal(evaluateAdminAuthorization(walletViewAdmin, "view_transactions").authorized, true);
    const walletViewToManage = evaluateAdminAuthorization(walletViewAdmin, "wallet.manage");
    assert.equal(walletViewToManage.authorized, false);
    assert.equal(walletViewToManage.reason, "FORBIDDEN_MISSING_PERMISSION");

    // Case C: Admin with `wallet.manage` retains write access AND one-way legacy `view_transactions` read access
    const walletManageAdmin = { active: 1, role: "admin", permissions: JSON.stringify(["wallet.manage"]) };
    assert.equal(evaluateAdminAuthorization(walletManageAdmin, "wallet.manage").authorized, true);
    assert.equal(evaluateAdminAuthorization(walletManageAdmin, "view_transactions").authorized, true);
    assert.equal(evaluateAdminAuthorization(walletManageAdmin, "wallet.view").authorized, false);

    // Case D: Super admin passes all checks
    const superAdmin = { active: 1, role: "super_admin", permissions: "[]" };
    assert.equal(evaluateAdminAuthorization(superAdmin, "wallet.manage").authorized, true);
    assert.equal(evaluateAdminAuthorization(superAdmin, "wallet.view").authorized, true);
    assert.equal(evaluateAdminAuthorization(superAdmin, "view_transactions").authorized, true);

    // Case E: Inactive admin, unknown role, and wildcards fail closed
    const inactiveAdmin = { active: 0, role: "super_admin", permissions: JSON.stringify(["wallet.manage"]) };
    assert.equal(evaluateAdminAuthorization(inactiveAdmin, "wallet.manage").authorized, false);

    const unknownRoleAdmin = { active: 1, role: "auditor_custom", permissions: JSON.stringify(["wallet.manage"]) };
    assert.equal(evaluateAdminAuthorization(unknownRoleAdmin, "wallet.manage").authorized, false);

    const wildcardAdmin = { active: 1, role: "admin", permissions: JSON.stringify(["*", "all", "wallet.*"]) };
    assert.equal(evaluateAdminAuthorization(wildcardAdmin, "wallet.manage").authorized, false);
    assert.equal(
      hasAdminPermission(
        { isAdmin: true, isSuperAdmin: false, role: "admin", permissions: ["wallet.manage"] },
        "*"
      ),
      false
    );
  });

  it("2. RBAC runtime: GET /api/admin/transactions remains accessible to view_transactions, wallet.view, wallet.manage, and super_admin while denying unrelated admins", async () => {
    const { rawDb, rpcHandler } = await createBootstrappedEnv();

    const admins = [
      { id: "7101", role: "admin", perms: ["view_transactions"], expectStatus: 200 },
      { id: "7102", role: "admin", perms: ["wallet.view"], expectStatus: 200 },
      { id: "7103", role: "admin", perms: ["wallet.manage"], expectStatus: 200 },
      { id: "7104", role: "super_admin", perms: [], expectStatus: 200 },
      { id: "7105", role: "admin", perms: ["view_users"], expectStatus: 403 },
    ];

    for (const a of admins) {
      await rawDb.run(
        `INSERT INTO users (telegram_id, username, first_name)
         VALUES (:uid, :uname, 'Admin')`,
        { ":uid": a.id, ":uname": `admin_${a.id}` }
      );
      await rawDb.run(
        `INSERT INTO admins (telegram_id, role, permissions, active, created_by)
         VALUES (:uid, :role, :perms, 1, 'system')`,
        {
          ":uid": a.id,
          ":role": a.role,
          ":perms": JSON.stringify(a.perms),
        }
      );

      const res = await rpcHandler(
        { method: "GET", path: "/api/admin/transactions?page=1&limit=10" },
        { initData: makeInitData(a.id) }
      );
      assert.equal(
        res.status,
        a.expectStatus,
        `Expected HTTP ${a.expectStatus} for admin ${a.id} with perms ${JSON.stringify(a.perms)}`
      );
    }
  });

  it("3. Pending-refund guard: two same-user/same-amount pending refunds with different references settle independently and repeated settlement never double-credits", async () => {
    const { publicDb, walletMod } = await createBootstrappedEnv();
    const nowSec = 1775001000;
    const userId = "88001";

    await publicDb.run(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES (:uid, 'alice_u', 'Alice')`,
      { ":uid": userId }
    );

    // Seed initial 500 tokens via ledger credit
    const seedCredit = await walletMod.creditTokens(publicDb, {
      userId,
      amount: 500,
      txType: "reward",
      description: "Initial seed",
      refId: "seed:alice:500",
      source: "system",
      nowSec,
    });
    assert.equal(seedCredit.balance, 500);

    // Perform two distinct 100-token debits for the same user
    const debitA = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 100,
      txType: "spend",
      description: "Reward purchase A",
      refId: "purchase:order_A",
      source: "reward_store",
      nowSec,
    });
    const debitB = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 100,
      txType: "spend",
      description: "Reward purchase B",
      refId: "purchase:order_B",
      source: "reward_store",
      nowSec,
    });

    assert.equal(debitA.balance, 400);
    assert.equal(debitB.balance, 300);

    // Insert two pending_refunds rows for the same user and same amount (100)
    await publicDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, description, source, original_ref_id, refund_ref_id, status, retry_count, created_at, updated_at)
       VALUES
         (:uid, 100, 'Delivery failed A', 'reward_store', 'purchase:order_A', 'refund:order_A', 'pending', 1, :now, :now),
         (:uid, 100, 'Delivery failed B', 'reward_store', 'purchase:order_B', 'refund:order_B', 'pending', 1, :now, :now)`,
      { ":uid": userId, ":now": nowSec }
    );

    // Settle ONLY refund A
    const refundResA1 = await walletMod.refundTransaction(publicDb, {
      originalTxId: debitA.transaction.id,
      reason: "Delivery failed A",
      refId: "refund:order_A",
      source: "reward_store",
      nowSec: nowSec + 10,
    });
    assert.equal(refundResA1.idempotent, false);
    assert.equal(refundResA1.balance, 400);

    // Verify DB state: refund:order_A is 'completed', refund:order_B is STILL 'pending'
    const rowAAfter1 = await publicDb.get(
      `SELECT status, updated_at FROM pending_refunds WHERE refund_ref_id = 'refund:order_A'`
    );
    const rowBAfter1 = await publicDb.get(
      `SELECT status, updated_at FROM pending_refunds WHERE refund_ref_id = 'refund:order_B'`
    );
    assert.equal(rowAAfter1.status, "completed");
    assert.equal(Number(rowAAfter1.updated_at), nowSec + 10);
    assert.equal(rowBAfter1.status, "pending");

    // Repeat settlement of refund A -> must be idempotent, must NOT credit again, must NOT touch refund:order_B
    const refundResA2 = await walletMod.refundTransaction(publicDb, {
      originalTxId: debitA.transaction.id,
      reason: "Delivery failed A",
      refId: "refund:order_A",
      source: "reward_store",
      nowSec: nowSec + 20,
    });
    assert.equal(refundResA2.idempotent, true);
    assert.equal(refundResA2.balance, 400);

    const refundTxRows = await publicDb.all(
      `SELECT id, amount, ref_id FROM token_transactions WHERE user_id = :uid AND tx_type = 'refund'`,
      { ":uid": userId }
    );
    assert.equal(refundTxRows.length, 1);
    assert.equal(refundTxRows[0].ref_id, "refund:order_A");

    const rowBAfterRepeat = await publicDb.get(
      `SELECT status FROM pending_refunds WHERE refund_ref_id = 'refund:order_B'`
    );
    assert.equal(rowBAfterRepeat.status, "pending");

    // Now settle refund B explicitly -> settles refund:order_B and brings balance to 500
    const refundResB = await walletMod.refundTransaction(publicDb, {
      originalTxId: debitB.transaction.id,
      reason: "Delivery failed B",
      refId: "refund:order_B",
      source: "reward_store",
      nowSec: nowSec + 30,
    });
    assert.equal(refundResB.idempotent, false);
    assert.equal(refundResB.balance, 500);

    const allPendingRows = await publicDb.all(
      `SELECT refund_ref_id, status FROM pending_refunds WHERE user_id = :uid ORDER BY refund_ref_id`,
      { ":uid": userId }
    );
    assert.deepEqual(
      allPendingRows.map((r) => ({ refund_ref_id: r.refund_ref_id, status: r.status })),
      [
        { refund_ref_id: "refund:order_A", status: "completed" },
        { refund_ref_id: "refund:order_B", status: "completed" },
      ]
    );
  });

  it("4. Pending-refund guard: handles NULL original_ref_id (exact refund_ref_id) AND deterministic default fallback (refund:tx:<id> -> unique original_ref_id)", async () => {
    const { publicDb, walletMod } = await createBootstrappedEnv();
    const nowSec = 1775002000;
    const userId = "88002";

    await publicDb.run(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES (:uid, 'bob_u', 'Bob')`,
      { ":uid": userId }
    );
    await walletMod.creditTokens(publicDb, {
      userId,
      amount: 300,
      txType: "reward",
      description: "Initial seed",
      refId: "seed:bob:300",
      source: "system",
      nowSec,
    });

    const debit1 = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 75,
      txType: "spend",
      description: "Null orig_ref_id test",
      refId: "purchase:null_orig_1",
      source: "reward_store",
      nowSec,
    });
    const debit2 = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 75,
      txType: "spend",
      description: "Fallback unique orig_ref_id test",
      refId: "purchase:fallback_orig_2",
      source: "reward_store",
      nowSec,
    });

    // Row 1 has original_ref_id = NULL, matched by exact refund_ref_id
    // Row 2 has legacy/custom refund_ref_id ('Queued_Ref_2') and unique original_ref_id ('purchase:fallback_orig_2')
    await publicDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, description, source, original_ref_id, refund_ref_id, status, retry_count, created_at, updated_at)
       VALUES
         (:uid, 75, 'Null orig ref', 'reward_store', NULL, 'refund:null_orig_1', 'pending', 1, :now, :now),
         (:uid, 75, 'Fallback orig ref', 'reward_store', 'purchase:fallback_orig_2', 'Queued_Ref_2', 'pending', 1, :now, :now)`,
      { ":uid": userId, ":now": nowSec }
    );

    // Case A: Settle Row 1 via explicit refund_ref_id when original_ref_id is NULL
    await walletMod.refundTransaction(publicDb, {
      originalTxId: debit1.transaction.id,
      refId: "refund:null_orig_1",
      reason: "Null orig ref",
      nowSec: nowSec + 5,
    });

    const r1 = await publicDb.get(`SELECT status FROM pending_refunds WHERE refund_ref_id = 'refund:null_orig_1'`);
    const r2Before = await publicDb.get(`SELECT status FROM pending_refunds WHERE refund_ref_id = 'Queued_Ref_2'`);
    assert.equal(r1.status, "completed");
    assert.equal(r2Before.status, "pending");

    // Case B: Call refundTransaction for debit2 WITHOUT explicit refId (uses default `refund:tx:<id>`)
    // Priority 1 finds 0 rows for `refund:tx:<id>`, Priority 2 finds unique pending row with original_ref_id='purchase:fallback_orig_2'
    const fallbackRes = await walletMod.refundTransaction(publicDb, {
      originalTxId: debit2.transaction.id,
      reason: "Fallback orig ref",
      nowSec: nowSec + 10,
    });
    assert.equal(fallbackRes.balance, 300);

    const r2After = await publicDb.get(`SELECT status FROM pending_refunds WHERE refund_ref_id = 'Queued_Ref_2'`);
    assert.equal(r2After.status, "completed");
  });

  it("5. Pending-refund guard: cross-identifier overlap across two rows fails closed (0 rows settled)", async () => {
    const { publicDb, walletMod } = await createBootstrappedEnv();
    const nowSec = 1775003000;
    const userId = "88003";

    await publicDb.run(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES (:uid, 'charlie_u', 'Charlie')`,
      { ":uid": userId }
    );
    await walletMod.creditTokens(publicDb, {
      userId,
      amount: 200,
      txType: "reward",
      description: "Initial seed",
      refId: "seed:charlie:200",
      source: "system",
      nowSec,
    });

    const debit = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 60,
      txType: "spend",
      description: "Target debit",
      refId: "orig:tx_target",
      source: "reward_store",
      nowSec,
    });

    // Row 1 has refund_ref_id = 'refund:overlap_key' BUT belongs to a DIFFERENT original_ref_id ('orig:other_tx')
    // Row 2 has original_ref_id = 'orig:tx_target' BUT has a different refund_ref_id ('refund:row2_key')
    await publicDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, description, source, original_ref_id, refund_ref_id, status, retry_count, created_at, updated_at)
       VALUES
         (:uid, 60, 'Row 1 mismatched orig', 'reward_store', 'orig:other_tx', 'refund:overlap_key', 'pending', 1, :now, :now),
         (:uid, 60, 'Row 2 mismatched refund_ref', 'reward_store', 'orig:tx_target', 'refund:row2_key', 'pending', 1, :now, :now)`,
      { ":uid": userId, ":now": nowSec }
    );

    // Calling refundTransaction with explicit refId = 'refund:overlap_key' for origTx ('orig:tx_target'):
    // Priority 1 rejects Row 1 because original_ref_id ('orig:other_tx') != 'orig:tx_target'.
    // Priority 2 is skipped because caller passed an explicit refId ('refund:overlap_key').
    // Result: BOTH pending_refunds rows remain 'pending' (Fail-Closed).
    await walletMod.refundTransaction(publicDb, {
      originalTxId: debit.transaction.id,
      refId: "refund:overlap_key",
      reason: "Overlap check",
      nowSec: nowSec + 10,
    });

    const pendingRows = await publicDb.all(
      `SELECT refund_ref_id, status FROM pending_refunds WHERE user_id = :uid ORDER BY refund_ref_id`,
      { ":uid": userId }
    );
    assert.equal(pendingRows.length, 2);
    assert.equal(pendingRows[0].status, "pending");
    assert.equal(pendingRows[1].status, "pending");
  });

  it("6. Pending-refund guard: ambiguous duplicate original_ref_id rows fail closed on fallback (0 rows settled), while explicit refund_ref_id settles only its exact row", async () => {
    const { publicDb, walletMod } = await createBootstrappedEnv();
    const nowSec = 1775004000;
    const userId = "88004";

    await publicDb.run(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES (:uid, 'dana_u', 'Dana')`,
      { ":uid": userId }
    );
    await walletMod.creditTokens(publicDb, {
      userId,
      amount: 250,
      txType: "reward",
      description: "Initial seed",
      refId: "seed:dana:250",
      source: "system",
      nowSec,
    });

    const debit1 = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 50,
      txType: "spend",
      description: "Ambiguous orig ref debit 1",
      refId: "orig:ambiguous_1",
      source: "reward_store",
      nowSec,
    });
    const debit2 = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 50,
      txType: "spend",
      description: "Explicit settlement debit 2",
      refId: "orig:ambiguous_2",
      source: "reward_store",
      nowSec,
    });

    // Two pending rows share original_ref_id = 'orig:ambiguous_1' with distinct refund_ref_id
    await publicDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, description, source, original_ref_id, refund_ref_id, status, retry_count, created_at, updated_at)
       VALUES
         (:uid, 50, 'Dup 1', 'reward_store', 'orig:ambiguous_1', 'refund:ambig_A', 'pending', 1, :now, :now),
         (:uid, 50, 'Dup 2', 'reward_store', 'orig:ambiguous_1', 'refund:ambig_B', 'pending', 1, :now, :now),
         (:uid, 50, 'Dup 3', 'reward_store', 'orig:ambiguous_2', 'refund:exact_C', 'pending', 1, :now, :now),
         (:uid, 50, 'Dup 4', 'reward_store', 'orig:ambiguous_2', 'refund:exact_D', 'pending', 1, :now, :now)`,
      { ":uid": userId, ":now": nowSec }
    );

    // Fallback without explicit refId on debit1 ('orig:ambiguous_1') sees 2 candidates -> Fail-Closed (0 settled)
    await walletMod.refundTransaction(publicDb, {
      originalTxId: debit1.transaction.id,
      reason: "Ambiguous fallback test",
      nowSec: nowSec + 10,
    });

    const ambig1Rows = await publicDb.all(
      `SELECT refund_ref_id, status FROM pending_refunds WHERE original_ref_id = 'orig:ambiguous_1' ORDER BY refund_ref_id`
    );
    assert.deepEqual(
      ambig1Rows.map((r) => ({ refund_ref_id: r.refund_ref_id, status: r.status })),
      [
        { refund_ref_id: "refund:ambig_A", status: "pending" },
        { refund_ref_id: "refund:ambig_B", status: "pending" },
      ]
    );

    // Explicit refId 'refund:exact_C' on debit2 ('orig:ambiguous_2') hits Priority 1 and settles ONLY 'refund:exact_C'
    await walletMod.refundTransaction(publicDb, {
      originalTxId: debit2.transaction.id,
      refId: "refund:exact_C",
      reason: "Explicit ref on duplicate orig_ref_id",
      nowSec: nowSec + 20,
    });

    const ambig2Rows = await publicDb.all(
      `SELECT refund_ref_id, status FROM pending_refunds WHERE original_ref_id = 'orig:ambiguous_2' ORDER BY refund_ref_id`
    );
    assert.deepEqual(
      ambig2Rows.map((r) => ({ refund_ref_id: r.refund_ref_id, status: r.status })),
      [
        { refund_ref_id: "refund:exact_C", status: "completed" },
        { refund_ref_id: "refund:exact_D", status: "pending" },
      ]
    );
  });

  it("7. Pending-refund guard: preserves maintenance-lock, R33 deleted_users tombstone, and claim:acct_del:* fences", async () => {
    const { publicDb, rawDb, walletMod } = await createBootstrappedEnv();
    const nowSec = 1775005000;
    const userId = "88005";

    await publicDb.run(
      `INSERT INTO users (telegram_id, username, first_name)
       VALUES (:uid, 'eve_u', 'Eve')`,
      { ":uid": userId }
    );
    await walletMod.creditTokens(publicDb, {
      userId,
      amount: 200,
      txType: "reward",
      description: "Initial seed",
      refId: "seed:eve:200",
      source: "system",
      nowSec,
    });

    const debit = await walletMod.debitTokens(publicDb, {
      userId,
      amount: 80,
      txType: "spend",
      description: "Fenced debit",
      refId: "orig:fenced_1",
      source: "reward_store",
      nowSec,
    });

    await publicDb.run(
      `INSERT INTO pending_refunds
         (user_id, amount, description, source, original_ref_id, refund_ref_id, status, retry_count, created_at, updated_at)
       VALUES (:uid, 80, 'Fenced refund', 'reward_store', 'orig:fenced_1', 'refund:fenced_1', 'pending', 1, :now, :now)`,
      { ":uid": userId, ":now": nowSec }
    );

    // 7A. Active maintenance lock blocks refund and leaves pending_refunds as 'pending'
    await publicDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :sec, 1, :now, 'admin_1')`,
      { ":sec": JSON.stringify({ expires_at: nowSec + 600 }), ":now": nowSec }
    );

    await assert.rejects(
      () =>
        walletMod.refundTransaction(publicDb, {
          originalTxId: debit.transaction.id,
          refId: "refund:fenced_1",
          nowSec: nowSec + 10,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );

    let pendingRow = await publicDb.get(
      `SELECT status FROM pending_refunds WHERE refund_ref_id = 'refund:fenced_1'`
    );
    assert.equal(pendingRow.status, "pending");

    await publicDb.run(`DELETE FROM app_content WHERE id = 'ledger_maintenance_lock'`);

    // 7B. Active account deletion claim (`claim:acct_del:<uid>`) blocks refund and leaves pending_refunds as 'pending'
    await publicDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES (:id, 'LOCKED', :sec, 1, :now, 'system')`,
      {
        ":id": `claim:acct_del:${userId}`,
        ":sec": JSON.stringify({ state: "PENDING", lease_until: nowSec + 600 }),
        ":now": nowSec,
      }
    );

    await assert.rejects(
      () =>
        walletMod.refundTransaction(publicDb, {
          originalTxId: debit.transaction.id,
          refId: "refund:fenced_1",
          nowSec: nowSec + 20,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );

    pendingRow = await publicDb.get(
      `SELECT status FROM pending_refunds WHERE refund_ref_id = 'refund:fenced_1'`
    );
    assert.equal(pendingRow.status, "pending");

    await publicDb.run(`DELETE FROM app_content WHERE id = :id`, {
      ":id": `claim:acct_del:${userId}`,
    });

    // 7C. R33 deleted_users tombstone blocks refund and leaves pending_refunds as 'pending'
    await rawDb.run(
      `INSERT INTO deleted_users (telegram_id, deleted_at, cooldown_until)
       VALUES (:uid, :now, :cooldown)`,
      { ":uid": userId, ":now": nowSec, ":cooldown": nowSec + 86400 }
    );

    await assert.rejects(
      () =>
        walletMod.refundTransaction(publicDb, {
          originalTxId: debit.transaction.id,
          refId: "refund:fenced_1",
          nowSec: nowSec + 30,
        }),
      /LEDGER_MAINTENANCE_LOCKED/
    );

    pendingRow = await publicDb.get(
      `SELECT status FROM pending_refunds WHERE refund_ref_id = 'refund:fenced_1'`
    );
    assert.equal(pendingRow.status, "pending");
  });
});
