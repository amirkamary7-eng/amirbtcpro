"use strict";

/**
 * Batch M3-B2A — Admin Manual Wallet Credit/Debit Test Suite
 * (`tests/batchm3b2a-admin-wallet-adjust-test.cjs`)
 *
 * Verifies against real in-memory SQLite (`node:sqlite` DatabaseSync) via BOTH
 * the full RPC gateway (`tgcloud/endpoints/rpc.js`) and direct Router (`tgcloud/lib/router.js`):
 * 1. Method-aware RPC allowlist (`POST /api/admin/wallet/adjust` only).
 * 2. Authentication & strict RBAC (`wallet.manage` / `super_admin`; blocks normal users,
 *    legacy `view_transactions`, and granular `wallet.view` without privilege escalation).
 * 3. Successful `credit` (`admin_credit`) & `debit` (`admin_debit`) strictly via
 *    `wallet-ledger.js` primitives with immutable audit provenance in `token_transactions.metadata`,
 *    prefix-sum `before_balance`/`after_balance`, `source='admin_manual'`, and `admin_logs` mirror.
 * 4. Idempotent identical retry (header-only, body-only, matching header+body, and under
 *    active maintenance lock) never re-mutates the ledger and returns immutable prefix balances.
 * 5. Fail-closed conflict handling on key reuse with mismatched payload (`409`) and
 *    conflicting header/body keys (`400`).
 * 6. Audit mirror failure & repair: ledger succeeds (`201`, `audit_mirror_status: "pending_repair"`),
 *    identical retry repairs `admin_logs` (`200`, `audit_mirror_status: "repaired"`,
 *    `repaired_on_retry: true`) with exactly 1 tx row and 1 `admin_logs` row.
 * 7. Strict input bounds (`1..100000` integer AB, reason `3..500` chars after control-char
 *    stripping, safe idempotency key, valid direction/user_id).
 * 8. Overdraft protection (`409 INSUFFICIENT_BALANCE`), tombstoned users (`409 USER_DELETED`),
 *    missing users (`404 USER_NOT_FOUND`), active maintenance lock (`503 LEDGER_MAINTENANCE_LOCKED`),
 *    and full `verifyUserLedgerParity()` verification.
 * 9. Frontend static checks on `wallet.js` and `admin.js`.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const vm = require("node:vm");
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

function createSqliteSdkAdapter(sqliteDb, hooks = {}) {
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
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (typeof hooks.beforeRun === "function") {
        hooks.beforeRun(trimmed, params);
      }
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
    query_id: "AAH_BATCHM3B2A_TEST",
  };
}

async function setupEnv(hooks = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const rawDb = createSqliteSdkAdapter(sqlite, hooks);
  const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
  await migrateUp(rawDb);

  const rpcMod = await import("../tgcloud/endpoints/rpc.js");
  const routerMod = await import("../tgcloud/lib/router.js");
  const ledgerMod = await import("../tgcloud/lib/wallet-ledger.js");

  const rpcHandler = rpcMod.createRpcEndpointHandler({ rawDb });
  const app = routerMod.createTelegramServerlessApp({ rawDb });

  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name) VALUES
     ('900001', 'super_root', 'Super'),
     ('900002', 'wallet_mgr', 'WalletMgr'),
     ('900003', 'wallet_viewer', 'WalletViewer'),
     ('900004', 'legacy_tx_viewer', 'LegacyTxViewer'),
     ('900005', 'normal_user', 'Normal'),
     ('900006', 'target_user', 'Target'),
     ('900007', 'deleted_target', 'Deleted')`
  );
  await rawDb.run(`INSERT INTO deleted_users (telegram_id) VALUES ('900007')`);
  await rawDb.run(
    `INSERT INTO admins (telegram_id, role, permissions, active, created_by) VALUES
     ('900001', 'super_admin', '["*"]', 1, 'system'),
     ('900002', 'wallet_manager', '["wallet.view","wallet.manage"]', 1, '900001'),
     ('900003', 'viewer', '["wallet.view"]', 1, '900001'),
     ('900004', 'legacy_viewer', '["view_transactions"]', 1, '900001')`
  );

  async function callRpc({ method = "POST", path: reqPath = "/api/admin/wallet/adjust", body, headers = {}, initData }) {
    return await rpcHandler(
      { method, path: reqPath, headers, body },
      initData !== undefined ? { initData } : {}
    );
  }

  async function callRouter({ method = "POST", path: reqPath = "/api/admin/wallet/adjust", body, headers = {}, initData }) {
    const reqInput = {
      method,
      url: `https://miniapp.local${reqPath}`,
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    if (initData !== undefined) {
      reqInput[routerMod.TRUSTED_PLATFORM_AUTH_SYMBOL] = initData;
    }
    const res = await app.handleRequest(reqInput);
    const parsed = typeof res.json === "function" ? await res.json() : res.body;
    return { status: res.status, body: parsed };
  }

  return { sqlite, rawDb, rpcMod, routerMod, ledgerMod, callRpc, callRouter };
}

describe("Batch M3-B2A — Manual Admin Wallet Credit/Debit", () => {
  it("1. RPC allowlist permits only POST /api/admin/wallet/adjust", async () => {
    const rpcMod = await import("../tgcloud/endpoints/rpc.js");
    assert.strictEqual(rpcMod.isAllowedRpcRoute("/api/admin/wallet/adjust", "POST"), true);
    assert.strictEqual(rpcMod.validateRpcInputEnvelope({ method: "POST", path: "/api/admin/wallet/adjust" }).ok, true);

    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      assert.strictEqual(rpcMod.isAllowedRpcRoute("/api/admin/wallet/adjust", method), false);
      const res = rpcMod.validateRpcInputEnvelope({ method, path: "/api/admin/wallet/adjust" });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.status, 404);
      assert.strictEqual(res.code, "RPC_ROUTE_NOT_ALLOWED");
    }
  });

  it("2. Enforces 401/403 RBAC strictly across RPC and Router without escalating view_transactions or wallet.view", async () => {
    const { rawDb, callRpc, callRouter } = await setupEnv();
    const basePayload = {
      user_id: "900006",
      direction: "credit",
      amount: 50,
      reason: "RBAC test credit",
      idempotency_key: "rbac_check_001",
    };

    // Unauthenticated
    const unauthRpc = await callRpc({ body: basePayload, initData: null });
    assert.strictEqual(unauthRpc.status, 401);
    const unauthRouter = await callRouter({ body: basePayload, initData: null });
    assert.strictEqual(unauthRouter.status, 401);

    // Normal user (even forging admin claims)
    const forgedRpc = await callRpc({
      body: { ...basePayload, is_admin: true, isSuper: true, role: "super_admin", permissions: ["*"] },
      initData: makeInitData("900005"),
    });
    assert.strictEqual(forgedRpc.status, 403);
    assert.strictEqual(forgedRpc.body.code, "FORBIDDEN_ADMIN_ONLY");

    const normalRouter = await callRouter({ body: basePayload, initData: makeInitData("900005") });
    assert.strictEqual(normalRouter.status, 403);

    // Granular wallet.view admin MUST NOT have wallet.manage
    const viewOnlyRpc = await callRpc({ body: basePayload, initData: makeInitData("900003") });
    assert.strictEqual(viewOnlyRpc.status, 403);
    const viewOnlyRouter = await callRouter({ body: basePayload, initData: makeInitData("900003") });
    assert.strictEqual(viewOnlyRouter.status, 403);

    // Legacy view_transactions admin MUST NOT escalate to wallet.manage
    const legacyViewRpc = await callRpc({ body: basePayload, initData: makeInitData("900004") });
    assert.strictEqual(legacyViewRpc.status, 403);
    const legacyViewRouter = await callRouter({ body: basePayload, initData: makeInitData("900004") });
    assert.strictEqual(legacyViewRouter.status, 403);

    // Confirm zero mutations occurred
    const txCount = await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions`);
    assert.strictEqual(Number(txCount.c), 0);

    // wallet.manage admin succeeds (201) via RPC
    const mgrRes = await callRpc({
      body: { ...basePayload, idempotency_key: "rbac_mgr_ok_01" },
      headers: { "x-idempotency-key": "rbac_mgr_ok_01" },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(mgrRes.status, 201);
    assert.strictEqual(mgrRes.body.status, "success");
    assert.strictEqual(mgrRes.body.balance, 50);

    // super_admin succeeds (201) via direct Router
    const superRes = await callRouter({
      body: { ...basePayload, amount: 25, idempotency_key: "rbac_super_ok_01" },
      headers: { "x-idempotency-key": "rbac_super_ok_01" },
      initData: makeInitData("900001"),
    });
    assert.strictEqual(superRes.status, 201);
    assert.strictEqual(superRes.body.balance, 75);
  });

  it("3. Executes credit & debit with immutable metadata, prefix-sum balances, admin_logs mirror, and ledger parity", async () => {
    const { rawDb, ledgerMod, callRpc, callRouter } = await setupEnv();

    // Credit 1,000 AB via RPC
    const cRes = await callRpc({
      headers: { "X-Idempotency-Key": "cred_full_001", "x-forwarded-for": "203.0.113.10" },
      body: {
        user_id: "900006",
        direction: "credit",
        amount: 1000,
        reason: "Campaign compensation payout",
      },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(cRes.status, 201);
    assert.strictEqual(cRes.body.idempotent, false);
    assert.strictEqual(cRes.body.audit_source, "token_transactions.metadata");
    assert.strictEqual(cRes.body.audit_mirror_status, "synced");
    assert.strictEqual(cRes.body.balance, 1000);
    assert.strictEqual(cRes.body.adjustment.tx_type, "admin_credit");
    assert.strictEqual(cRes.body.adjustment.signed_amount, 1000);
    assert.strictEqual(cRes.body.adjustment.before_balance, 0);
    assert.strictEqual(cRes.body.adjustment.after_balance, 1000);
    assert.strictEqual(cRes.body.adjustment.ref_id, "adm_adj_cred_full_001");

    // Verify metadata persisted atomically in token_transactions
    const cTx = await rawDb.get(`SELECT * FROM token_transactions WHERE ref_id = 'adm_adj_cred_full_001'`);
    assert.ok(cTx);
    assert.strictEqual(cTx.source, "admin_manual");
    assert.strictEqual(cTx.status, "completed");
    assert.strictEqual(cTx.tx_type, "admin_credit");
    assert.strictEqual(Number(cTx.amount), 1000);
    const cMeta = JSON.parse(cTx.metadata);
    assert.strictEqual(cMeta.admin_id, "900002");
    assert.strictEqual(cMeta.direction, "credit");
    assert.strictEqual(cMeta.tx_type, "admin_credit");
    assert.strictEqual(cMeta.reason, "Campaign compensation payout");
    assert.strictEqual(cMeta.idempotency_key, "cred_full_001");
    assert.strictEqual(cMeta.ref_id, "adm_adj_cred_full_001");
    assert.strictEqual(cMeta.balance_derivation, "immutable_ledger_prefix_sum");
    assert.ok(cMeta.recorded_at > 0);
    assert.ok("ip" in cMeta);

    // Debit 350 AB via direct Router (body-only idempotency key)
    const dRes = await callRouter({
      body: {
        user_id: "900006",
        direction: "debit",
        amount: 350,
        reason: "Duplicate reward clawback",
        idempotency_key: "deb_full_002",
      },
      initData: makeInitData("900001"),
    });
    assert.strictEqual(dRes.status, 201);
    assert.strictEqual(dRes.body.balance, 650);
    assert.strictEqual(dRes.body.adjustment.tx_type, "admin_debit");
    assert.strictEqual(dRes.body.adjustment.signed_amount, -350);
    assert.strictEqual(dRes.body.adjustment.before_balance, 1000);
    assert.strictEqual(dRes.body.adjustment.after_balance, 650);
    assert.strictEqual(dRes.body.audit_mirror_status, "synced");

    // Verify admin_logs mirror rows
    const logs = await rawDb.all(
      `SELECT action, target_type, target_id, admin_id, details FROM admin_logs ORDER BY id ASC`
    );
    assert.strictEqual(logs.length, 2);
    assert.strictEqual(logs[0].action, "admin_wallet_credit");
    assert.strictEqual(logs[0].target_type, "wallet_adjustment");
    assert.strictEqual(logs[0].target_id, "adm_adj_cred_full_001");
    assert.strictEqual(logs[0].admin_id, "900002");
    assert.strictEqual(logs[1].action, "admin_wallet_debit");
    assert.strictEqual(logs[1].target_type, "wallet_adjustment");
    assert.strictEqual(logs[1].target_id, "adm_adj_deb_full_002");
    assert.strictEqual(logs[1].admin_id, "900001");

    // Retry FIRST credit AFTER debit happened: immutable prefix-sum MUST stay 0 -> 1000 while current balance is 650
    const retryAfterDebit = await callRpc({
      headers: { "x-idempotency-key": "cred_full_001" },
      body: {
        user_id: "900006",
        direction: "credit",
        amount: 1000,
        reason: "Campaign compensation payout",
      },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(retryAfterDebit.status, 200);
    assert.strictEqual(retryAfterDebit.body.idempotent, true);
    assert.strictEqual(retryAfterDebit.body.adjustment.before_balance, 0);
    assert.strictEqual(retryAfterDebit.body.adjustment.after_balance, 1000);
    assert.strictEqual(retryAfterDebit.body.balance, 650);
    assert.strictEqual(retryAfterDebit.body.audit_mirror_status, "synced");

    // Ensure no double tx or double audit log
    const txCount = await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions WHERE user_id = '900006'`);
    const logCount = await rawDb.get(`SELECT COUNT(*) AS c FROM admin_logs`);
    assert.strictEqual(Number(txCount.c), 2);
    assert.strictEqual(Number(logCount.c), 2);

    // Full ledger parity verification
    const parity = await ledgerMod.verifyUserLedgerParity(rawDb, "900006");
    assert.strictEqual(parity.parityOk, true);
  });

  it("4. Fails closed on idempotency payload mismatch (409) and conflicting header/body keys (400)", async () => {
    const { rawDb, callRpc } = await setupEnv();

    const first = await callRpc({
      headers: { "x-idempotency-key": "idem_conflict_01" },
      body: {
        user_id: "900006",
        direction: "credit",
        amount: 200,
        reason: "Initial credit entry",
        idempotency_key: "idem_conflict_01",
      },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(first.status, 201);

    // Different amount
    const badAmt = await callRpc({
      body: { user_id: "900006", direction: "credit", amount: 201, reason: "Initial credit entry", idempotency_key: "idem_conflict_01" },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(badAmt.status, 409);
    assert.strictEqual(badAmt.body.code, "IDEMPOTENCY_CONFLICT_MISMATCH");

    // Different direction
    const badDir = await callRpc({
      body: { user_id: "900006", direction: "debit", amount: 200, reason: "Initial credit entry", idempotency_key: "idem_conflict_01" },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(badDir.status, 409);
    assert.strictEqual(badDir.body.code, "IDEMPOTENCY_CONFLICT_MISMATCH");

    // Different user_id
    const badUser = await callRpc({
      body: { user_id: "900005", direction: "credit", amount: 200, reason: "Initial credit entry", idempotency_key: "idem_conflict_01" },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(badUser.status, 409);
    assert.strictEqual(badUser.body.code, "IDEMPOTENCY_CONFLICT_MISMATCH");

    // Different reason
    const badReason = await callRpc({
      body: { user_id: "900006", direction: "credit", amount: 200, reason: "Altered reason text", idempotency_key: "idem_conflict_01" },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(badReason.status, 409);
    assert.strictEqual(badReason.body.code, "IDEMPOTENCY_CONFLICT_MISMATCH");

    // Conflicting header vs body idempotency key
    const headerMismatch = await callRpc({
      headers: { "x-idempotency-key": "key_header_aaa" },
      body: { user_id: "900006", direction: "credit", amount: 10, reason: "Mismatch key test", idempotency_key: "key_body_bbb" },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(headerMismatch.status, 400);
    assert.strictEqual(headerMismatch.body.code, "IDEMPOTENCY_KEY_MISMATCH");

    // Conflicting body idempotency_key vs body ref_id
    const bodyRefMismatch = await callRpc({
      body: {
        user_id: "900006",
        direction: "credit",
        amount: 10,
        reason: "Mismatch ref test",
        idempotency_key: "key_body_aaa",
        ref_id: "key_body_bbb",
      },
      initData: makeInitData("900002"),
    });
    assert.strictEqual(bodyRefMismatch.status, 400);
    assert.strictEqual(bodyRefMismatch.body.code, "IDEMPOTENCY_KEY_MISMATCH");

    const txCount = await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions`);
    assert.strictEqual(Number(txCount.c), 1);
  });

  it("5. Keeps financial success when admin_logs fails and repairs the mirror on identical Retry without re-mutating the ledger", async () => {
    let failAdminLogInsert = true;
    const { rawDb, ledgerMod, callRpc } = await setupEnv({
      beforeRun(sql) {
        if (failAdminLogInsert && /INSERT\s+INTO\s+(?:[A-Za-z0-9_]+)?admin_logs\b/i.test(sql)) {
          throw new Error("SIMULATED_ADMIN_LOGS_OUTAGE");
        }
      },
    });

    const payload = {
      user_id: "900006",
      direction: "credit",
      amount: 400,
      reason: "Mirror repair test payout",
      idempotency_key: "mirror_repair_001",
    };

    // 1st attempt: ledger succeeds, admin_logs mirror fails -> 201 pending_repair
    const r1 = await callRpc({
      headers: { "x-idempotency-key": "mirror_repair_001" },
      body: payload,
      initData: makeInitData("900002"),
    });
    assert.strictEqual(r1.status, 201);
    assert.strictEqual(r1.body.idempotent, false);
    assert.strictEqual(r1.body.balance, 400);
    assert.strictEqual(r1.body.audit_source, "token_transactions.metadata");
    assert.strictEqual(r1.body.audit_mirror_status, "pending_repair");

    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions`)).c), 1);
    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM admin_logs`)).c), 0);

    // 2nd attempt: fault cleared -> identical retry repairs mirror without mutating ledger
    failAdminLogInsert = false;
    const r2 = await callRpc({
      headers: { "x-idempotency-key": "mirror_repair_001" },
      body: payload,
      initData: makeInitData("900002"),
    });
    assert.strictEqual(r2.status, 200);
    assert.strictEqual(r2.body.idempotent, true);
    assert.strictEqual(r2.body.balance, 400);
    assert.strictEqual(r2.body.audit_mirror_status, "repaired");

    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions`)).c), 1);
    const repairedLogs = await rawDb.all(`SELECT * FROM admin_logs`);
    assert.strictEqual(repairedLogs.length, 1);
    const details = JSON.parse(repairedLogs[0].details);
    assert.strictEqual(details.repaired_on_retry, true);
    assert.strictEqual(details.ref_id, "adm_adj_mirror_repair_001");

    // 3rd attempt: idempotent retry stays synced with no duplicate mirror row
    const r3 = await callRpc({
      headers: { "x-idempotency-key": "mirror_repair_001" },
      body: payload,
      initData: makeInitData("900002"),
    });
    assert.strictEqual(r3.status, 200);
    assert.strictEqual(r3.body.idempotent, true);
    assert.strictEqual(r3.body.audit_mirror_status, "synced");
    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions`)).c), 1);
    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM admin_logs`)).c), 1);

    const parity = await ledgerMod.verifyUserLedgerParity(rawDb, "900006");
    assert.strictEqual(parity.parityOk, true);
  });

  it("6. Validates strict input bounds, overdraft protection, tombstoned/missing users, and maintenance lock", async () => {
    const { rawDb, ledgerMod, callRpc } = await setupEnv();
    const adminInit = makeInitData("900002");

    // Invalid inputs -> 400
    const badCases = [
      { label: "missing idem key", body: { user_id: "900006", direction: "credit", amount: 10, reason: "Valid reason" }, code: "MISSING_IDEMPOTENCY_KEY" },
      { label: "invalid idem chars", body: { user_id: "900006", direction: "credit", amount: 10, reason: "Valid reason", idempotency_key: "bad key!" }, code: "INVALID_IDEMPOTENCY_KEY" },
      { label: "amount 0", body: { user_id: "900006", direction: "credit", amount: 0, reason: "Valid reason", idempotency_key: "bad_amt_0" }, code: "INVALID_AMOUNT" },
      { label: "amount negative", body: { user_id: "900006", direction: "credit", amount: -10, reason: "Valid reason", idempotency_key: "bad_amt_neg" }, code: "INVALID_AMOUNT" },
      { label: "amount float", body: { user_id: "900006", direction: "credit", amount: 1.5, reason: "Valid reason", idempotency_key: "bad_amt_flt" }, code: "INVALID_AMOUNT" },
      { label: "amount sci notation", body: { user_id: "900006", direction: "credit", amount: "1e3", reason: "Valid reason", idempotency_key: "bad_amt_sci" }, code: "INVALID_AMOUNT" },
      { label: "amount boolean", body: { user_id: "900006", direction: "credit", amount: true, reason: "Valid reason", idempotency_key: "bad_amt_bool" }, code: "INVALID_AMOUNT" },
      { label: "amount > 100000", body: { user_id: "900006", direction: "credit", amount: 100001, reason: "Valid reason", idempotency_key: "bad_amt_max" }, code: "AMOUNT_EXCEEDS_LIMIT" },
      { label: "reason too short", body: { user_id: "900006", direction: "credit", amount: 10, reason: "ab", idempotency_key: "bad_rsn_min" }, code: "VALIDATION_ERROR" },
      { label: "reason control chars", body: { user_id: "900006", direction: "credit", amount: 10, reason: "\u0000\u0007a\u0008b", idempotency_key: "bad_rsn_ctrl" }, code: "VALIDATION_ERROR" },
      { label: "reason > 500", body: { user_id: "900006", direction: "credit", amount: 10, reason: "x".repeat(501), idempotency_key: "bad_rsn_max" }, code: "VALIDATION_ERROR" },
      { label: "invalid direction", body: { user_id: "900006", direction: "add", amount: 10, reason: "Valid reason", idempotency_key: "bad_dir_01" }, code: "VALIDATION_ERROR" },
      { label: "invalid user_id", body: { user_id: "abc", direction: "credit", amount: 10, reason: "Valid reason", idempotency_key: "bad_uid_01" }, code: "VALIDATION_ERROR" },
    ];
    for (const tc of badCases) {
      const r = await callRpc({ body: tc.body, initData: adminInit });
      assert.strictEqual(r.status, 400, `${tc.label}: expected 400, got ${r.status}`);
      assert.strictEqual(r.body.code, tc.code, `${tc.label}: expected ${tc.code}, got ${r.body.code}`);
    }

    // Deleted user -> 409 USER_DELETED
    const delRes = await callRpc({
      body: { user_id: "900007", direction: "credit", amount: 10, reason: "Deleted test", idempotency_key: "del_user_01" },
      initData: adminInit,
    });
    assert.strictEqual(delRes.status, 409);
    assert.strictEqual(delRes.body.code, "USER_DELETED");

    // Nonexistent user -> 404 USER_NOT_FOUND
    const missRes = await callRpc({
      body: { user_id: "888888888", direction: "credit", amount: 10, reason: "Missing test", idempotency_key: "miss_user_01" },
      initData: adminInit,
    });
    assert.strictEqual(missRes.status, 404);
    assert.strictEqual(missRes.body.code, "USER_NOT_FOUND");

    // Boundary pass: max 100,000 AB + reason 500 chars, then min 1 AB + reason 3 chars
    const maxRes = await callRpc({
      body: { user_id: "900006", direction: "credit", amount: 100000, reason: "R".repeat(500), idempotency_key: "bound_max_01" },
      initData: adminInit,
    });
    assert.strictEqual(maxRes.status, 201);
    assert.strictEqual(maxRes.body.balance, 100000);

    const minRes = await callRpc({
      body: { user_id: "900006", direction: "debit", amount: 1, reason: "fix", idempotency_key: "bound_min_01" },
      initData: adminInit,
    });
    assert.strictEqual(minRes.status, 201);
    assert.strictEqual(minRes.body.balance, 99999);

    // Overdraft -> 409 INSUFFICIENT_BALANCE
    const overdraft = await callRpc({
      body: { user_id: "900006", direction: "debit", amount: 100000, reason: "Overdraft attempt", idempotency_key: "overdraft_01" },
      initData: adminInit,
    });
    assert.strictEqual(overdraft.status, 409);
    assert.strictEqual(overdraft.body.code, "INSUFFICIENT_BALANCE");
    assert.strictEqual(overdraft.body.balance, 99999);

    // Activate maintenance lock -> NEW mutation rejected 503, EXISTING retry still returns 200 idempotent
    const nowSec = Math.floor(Date.now() / 1000);
    await rawDb.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at, updated_by)
       VALUES ('ledger_maintenance_lock', 'LOCKED', :val, 1, :now, '900001')
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, sections = excluded.sections, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      {
        ":val": JSON.stringify({ expires_at: nowSec + 600, reason: "test_lock" }),
        ":now": nowSec,
      }
    );

    const lockedNew = await callRpc({
      body: { user_id: "900006", direction: "credit", amount: 50, reason: "Blocked by lock", idempotency_key: "lock_new_01" },
      initData: adminInit,
    });
    assert.strictEqual(lockedNew.status, 503);
    assert.strictEqual(lockedNew.body.code, "LEDGER_MAINTENANCE_LOCKED");

    const lockedRetry = await callRpc({
      body: { user_id: "900006", direction: "debit", amount: 1, reason: "fix", idempotency_key: "bound_min_01" },
      initData: adminInit,
    });
    assert.strictEqual(lockedRetry.status, 200);
    assert.strictEqual(lockedRetry.body.idempotent, true);
    assert.strictEqual(lockedRetry.body.balance, 99999);

    const parity = await ledgerMod.verifyUserLedgerParity(rawDb, "900006");
    assert.strictEqual(parity.parityOk, true);
  });

  it("7. Frontend wallet.js and admin.js static contract checks pass", () => {
    const walletSrc = fs.readFileSync(path.join(__dirname, "..", "wallet.js"), "utf8");
    assert.match(walletSrc, /admin_debit:\s*'کسر اعتبار'/);
    assert.match(walletSrc, /admin_debit:\s*'Admin Debit'/);
    assert.match(walletSrc, /admin_debit:\s*'admin'/);
    assert.match(walletSrc, /admin_debit:\s*WT\('admin_debit'\)/);
    assert.match(walletSrc, /'admin_credit','admin_debit'/);

    const adminSrc = fs.readFileSync(path.join(__dirname, "..", "admin.js"), "utf8");
    assert.match(adminSrc, /_adminHasPerm\('wallet\.manage'\)/);
    assert.match(adminSrc, /\/api\/admin\/wallet\/adjust/);
    assert.match(adminSrc, /'X-Idempotency-Key':\s*draftKey/);
    assert.match(adminSrc, /adm-wallet-adjust-btn/);
    assert.match(adminSrc, /pending_repair/);
    assert.match(adminSrc, /window\.openWalletAdjustModal\s*=\s*openWalletAdjustModal/);
    assert.match(adminSrc, /window\.submitWalletAdjust\s*=\s*submitWalletAdjust/);
    assert.match(adminSrc, /window\.closeWalletAdjustModal\s*=\s*closeWalletAdjustModal/);
  });

  it("8. Rejects retry against non-admin_manual source row (409 fail-closed) while preserving valid retries", async () => {
    const { rawDb, ledgerMod, callRpc } = await setupEnv();
    const adminInit = makeInitData("900002");

    // Seed an unrelated transaction colliding on ref_id with non-admin source
    await rawDb.run(
      `INSERT INTO token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, :amt, :type, :desc, :ref, 'completed', :src, :meta)`,
      {
        ":uid": "900006",
        ":amt": 100,
        ":type": "admin_credit",
        ":desc": "Same reason text",
        ":ref": "adm_adj_foreign_src_01",
        ":src": "daily_checkin",
        ":meta": JSON.stringify({
          admin_id: "900002",
          direction: "credit",
          reason: "Same reason text",
          idempotency_key: "foreign_src_01",
        }),
      }
    );

    const beforeBal = Number((await rawDb.get(`SELECT balance FROM token_balances WHERE user_id = '900006'`)).balance);
    const badRetry = await callRpc({
      headers: { "x-idempotency-key": "foreign_src_01" },
      body: {
        user_id: "900006",
        direction: "credit",
        amount: 100,
        reason: "Same reason text",
        idempotency_key: "foreign_src_01",
      },
      initData: adminInit,
    });
    assert.strictEqual(badRetry.status, 409);
    assert.strictEqual(badRetry.body.code, "IDEMPOTENCY_CONFLICT_MISMATCH");
    assert.strictEqual(
      Number((await rawDb.get(`SELECT balance FROM token_balances WHERE user_id = '900006'`)).balance),
      beforeBal
    );
    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM admin_logs`)).c), 0);

    // Valid admin_manual adjustment + retry still works cleanly without re-mutating the ledger
    const validReq = {
      headers: { "x-idempotency-key": "valid_src_01" },
      body: {
        user_id: "900006",
        direction: "credit",
        amount: 75,
        reason: "Valid manual adjustment",
        idempotency_key: "valid_src_01",
      },
      initData: adminInit,
    };
    const v1 = await callRpc(validReq);
    assert.strictEqual(v1.status, 201);
    assert.strictEqual(v1.body.balance, beforeBal + 75);

    const v2 = await callRpc(validReq);
    assert.strictEqual(v2.status, 200);
    assert.strictEqual(v2.body.idempotent, true);
    assert.strictEqual(v2.body.balance, beforeBal + 75);
    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM token_transactions`)).c), 2);
    assert.strictEqual(Number((await rawDb.get(`SELECT COUNT(*) AS c FROM admin_logs`)).c), 1);

    const parity = await ledgerMod.verifyUserLedgerParity(rawDb, "900006");
    assert.strictEqual(parity.parityOk, true);
  });

  it("9. Resets button label, feedback, and idempotency key in admin.js when form changes after pending_repair", async () => {
    const adminSrc = fs.readFileSync(path.join(__dirname, "..", "admin.js"), "utf8");
    const startIdx = adminSrc.indexOf("// ─── Manual Wallet Adjustment (Credit / Debit) ──────────────");
    const endIdx = adminSrc.indexOf("/**\n * PHASE 2: Load user stats cards");
    assert.ok(startIdx > 0 && endIdx > startIdx, "Expected manual wallet adjustment block in admin.js");
    const snippet = adminSrc.slice(startIdx, endIdx);

    const els = {
      "adm-wallet-adjust-modal": {
        id: "adm-wallet-adjust-modal",
        style: { display: "none" },
        querySelector(sel) {
          return els[sel.replace(/^#/, "")] || null;
        },
      },
      "adm-wa-target": { innerHTML: "" },
      "adm-wa-direction": { value: "credit", disabled: false },
      "adm-wa-amount": { value: "", disabled: false },
      "adm-wa-reason": { value: "", disabled: false },
      "adm-wa-feedback": { innerHTML: "" },
      "adm-wa-submit": { disabled: false, textContent: "ثبت عملیات" },
    };

    const recordedCalls = [];
    let keySeq = 0;
    const sandbox = {
      document: {
        getElementById(id) { return els[id] || null; },
        createElement() { throw new Error("modal already exists in test"); },
      },
      crypto: {
        randomUUID() {
          keySeq += 1;
          return `00000000-0000-4000-8000-00000000000${keySeq}`;
        },
      },
      _adminHasPerm(perm) { return perm === "wallet.manage"; },
      adminEscapeHtml(s) {
        return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      },
      showAdminToast() {},
      loadAdminUsers: async () => {},
      adminApiFetch: async (url, opts) => {
        const hdrKey = opts.headers["X-Idempotency-Key"];
        const parsed = JSON.parse(opts.body);
        recordedCalls.push({ url, hdrKey, parsed });
        return {
          status: "success",
          idempotent: false,
          audit_mirror_status: recordedCalls.length === 1 ? "pending_repair" : "synced",
          adjustment: {
            ref_id: "adm_adj_" + hdrKey,
            before_balance: 0,
            after_balance: parsed.amount,
          },
          balance: parsed.amount,
        };
      },
      window: {},
    };
    vm.createContext(sandbox);
    vm.runInContext(snippet, sandbox);

    // Trigger pending_repair on initial submit
    sandbox.openWalletAdjustModal("900006", "Target User", "0");
    els["adm-wa-direction"].value = "credit";
    els["adm-wa-amount"].value = "100";
    els["adm-wa-reason"].value = "Initial pending repair test";
    await sandbox.submitWalletAdjust();

    assert.strictEqual(recordedCalls.length, 1);
    const firstKey = recordedCalls[0].hdrKey;
    assert.strictEqual(els["adm-wa-submit"].textContent, "ترمیم ثبت ممیزی (Retry امن)");
    assert.match(els["adm-wa-feedback"].innerHTML, /admin_logs/);

    // Edit amount -> key/state/button/feedback must reset immediately
    els["adm-wa-amount"].value = "150";
    sandbox._invalidateWalletAdjIdemKeyOnChange();
    assert.strictEqual(els["adm-wa-submit"].textContent, "ثبت عملیات");
    assert.strictEqual(els["adm-wa-feedback"].innerHTML, "");
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), null);
    assert.strictEqual(vm.runInContext("_walletAdjDraft.payloadSig", sandbox), "");
    assert.strictEqual(vm.runInContext("_walletAdjDraft.needsMirrorRepair", sandbox), false);

    // Re-submit modified draft -> must use a brand-new independent idempotency key
    await sandbox.submitWalletAdjust();
    assert.strictEqual(recordedCalls.length, 2);
    const secondKey = recordedCalls[1].hdrKey;
    assert.notStrictEqual(secondKey, firstKey);
    assert.strictEqual(recordedCalls[1].parsed.amount, 150);
    assert.strictEqual(recordedCalls[1].parsed.idempotency_key, secondKey);

    // Verify direction and reason changes also trigger full reset
    for (const mutate of [
      () => { els["adm-wa-direction"].value = "debit"; },
      () => { els["adm-wa-reason"].value = "Changed reason text"; },
    ]) {
      vm.runInContext(
        "_walletAdjDraft.key='k_stale'; _walletAdjDraft.payloadSig='900006|credit|150|Initial pending repair test'; _walletAdjDraft.needsMirrorRepair=true;",
        sandbox
      );
      els["adm-wa-direction"].value = "credit";
      els["adm-wa-amount"].value = "150";
      els["adm-wa-reason"].value = "Initial pending repair test";
      els["adm-wa-submit"].textContent = "ترمیم ثبت ممیزی (Retry امن)";
      els["adm-wa-feedback"].innerHTML = "<div>stale pending_repair</div>";

      mutate();
      sandbox._invalidateWalletAdjIdemKeyOnChange();
      assert.strictEqual(els["adm-wa-submit"].textContent, "ثبت عملیات");
      assert.strictEqual(els["adm-wa-feedback"].innerHTML, "");
      assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), null);
      assert.strictEqual(vm.runInContext("_walletAdjDraft.needsMirrorRepair", sandbox), false);
    }
  });

  it("10. Guards wallet adjustment draft and disables inputs during inFlight, preserving pending_repair retry key and F1 reset", async () => {
    const adminSrc = fs.readFileSync(path.join(__dirname, "..", "admin.js"), "utf8");
    const startIdx = adminSrc.indexOf("// ─── Manual Wallet Adjustment (Credit / Debit) ──────────────");
    const endIdx = adminSrc.indexOf("/**\n * PHASE 2: Load user stats cards");
    assert.ok(startIdx > 0 && endIdx > startIdx, "Expected manual wallet adjustment block in admin.js");
    const snippet = adminSrc.slice(startIdx, endIdx);

    const els = {
      "adm-wallet-adjust-modal": {
        id: "adm-wallet-adjust-modal",
        style: { display: "none" },
        querySelector(sel) {
          return els[sel.replace(/^#/, "")] || null;
        },
      },
      "adm-wa-target": { innerHTML: "" },
      "adm-wa-direction": { value: "credit", disabled: false },
      "adm-wa-amount": { value: "", disabled: false },
      "adm-wa-reason": { value: "", disabled: false },
      "adm-wa-feedback": { innerHTML: "" },
      "adm-wa-submit": { disabled: false, textContent: "ثبت عملیات" },
    };

    const recordedCalls = [];
    let keySeq = 0;
    let resolveDeferred = null;
    let rejectDeferred = null;
    let nextMode = "deferred_pending_repair";

    const sandbox = {
      document: {
        getElementById(id) { return els[id] || null; },
        createElement() { throw new Error("modal already exists in test"); },
      },
      crypto: {
        randomUUID() {
          keySeq += 1;
          return `00000000-0000-4000-8000-00000000001${keySeq}`;
        },
      },
      _adminHasPerm(perm) { return perm === "wallet.manage"; },
      adminEscapeHtml(s) {
        return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      },
      showAdminToast() {},
      loadAdminUsers: async () => {},
      adminApiFetch: async (url, opts) => {
        const hdrKey = opts.headers["X-Idempotency-Key"];
        const parsed = JSON.parse(opts.body);
        recordedCalls.push({ url, hdrKey, parsed });
        if (nextMode === "deferred_pending_repair") {
          return await new Promise((resolve) => {
            resolveDeferred = () => resolve({
              status: "success",
              idempotent: false,
              audit_mirror_status: "pending_repair",
              adjustment: { ref_id: "adm_adj_" + hdrKey, before_balance: 0, after_balance: parsed.amount },
              balance: parsed.amount,
            });
          });
        }
        if (nextMode === "repaired") {
          return {
            status: "success",
            idempotent: true,
            audit_mirror_status: "repaired",
            adjustment: { ref_id: "adm_adj_" + hdrKey, before_balance: 0, after_balance: parsed.amount },
            balance: parsed.amount,
          };
        }
        if (nextMode === "deferred_network_error") {
          return await new Promise((_resolve, reject) => {
            rejectDeferred = () => reject(Object.assign(new Error("Network down"), { status: 0 }));
          });
        }
        return {
          status: "success",
          idempotent: false,
          audit_mirror_status: "synced",
          adjustment: { ref_id: "adm_adj_" + hdrKey, before_balance: 0, after_balance: parsed.amount },
          balance: parsed.amount,
        };
      },
      window: {},
    };
    vm.createContext(sandbox);
    vm.runInContext(snippet, sandbox);

    // A. Start in-flight submission
    sandbox.openWalletAdjustModal("900006", "Target User", "0");
    els["adm-wa-direction"].value = "credit";
    els["adm-wa-amount"].value = "250";
    els["adm-wa-reason"].value = "InFlight guard test";
    const pendingPromise = sandbox.submitWalletAdjust();

    // Inputs & submit must all be disabled immediately during inFlight
    assert.strictEqual(els["adm-wa-direction"].disabled, true);
    assert.strictEqual(els["adm-wa-amount"].disabled, true);
    assert.strictEqual(els["adm-wa-reason"].disabled, true);
    assert.strictEqual(els["adm-wa-submit"].disabled, true);
    assert.strictEqual(els["adm-wa-submit"].textContent, "در حال ثبت...");
    assert.strictEqual(recordedCalls.length, 1);

    const activeKey = vm.runInContext("_walletAdjDraft.key", sandbox);
    const activeSig = vm.runInContext("_walletAdjDraft.payloadSig", sandbox);
    assert.strictEqual(activeKey, recordedCalls[0].hdrKey);
    assert.strictEqual(activeSig, "900006|credit|250|InFlight guard test");

    // Attempt mid-flight edits to ALL THREE fields + duplicate submit
    els["adm-wa-direction"].value = "debit";
    els["adm-wa-amount"].value = "999";
    els["adm-wa-reason"].value = "Tampered mid-flight reason";
    sandbox._invalidateWalletAdjIdemKeyOnChange();
    await sandbox.submitWalletAdjust(); // must be ignored (double-submit guard)

    // Draft, key, payloadSig, button label, feedback, and call count MUST remain untouched
    assert.strictEqual(recordedCalls.length, 1);
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), activeKey);
    assert.strictEqual(vm.runInContext("_walletAdjDraft.payloadSig", sandbox), activeSig);
    assert.strictEqual(els["adm-wa-submit"].textContent, "در حال ثبت...");
    assert.strictEqual(els["adm-wa-feedback"].innerHTML, "");

    // B. Resolve with pending_repair -> inputs re-enabled & values restored to active payload
    resolveDeferred();
    await pendingPromise;

    assert.strictEqual(els["adm-wa-direction"].disabled, false);
    assert.strictEqual(els["adm-wa-amount"].disabled, false);
    assert.strictEqual(els["adm-wa-reason"].disabled, false);
    assert.strictEqual(els["adm-wa-submit"].disabled, false);
    assert.strictEqual(els["adm-wa-direction"].value, "credit");
    assert.strictEqual(els["adm-wa-amount"].value, "250");
    assert.strictEqual(els["adm-wa-reason"].value, "InFlight guard test");
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), activeKey);
    assert.strictEqual(vm.runInContext("_walletAdjDraft.needsMirrorRepair", sandbox), true);
    assert.strictEqual(els["adm-wa-submit"].textContent, "ترمیم ثبت ممیزی (Retry امن)");
    assert.match(els["adm-wa-feedback"].innerHTML, /admin_logs/);

    // C. Safe Retry uses the EXACT SAME key (no new key, no duplicate financial op)
    nextMode = "repaired";
    await sandbox.submitWalletAdjust();
    assert.strictEqual(recordedCalls.length, 2);
    assert.strictEqual(recordedCalls[1].hdrKey, activeKey);
    assert.strictEqual(recordedCalls[1].parsed.idempotency_key, activeKey);
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), null);
    assert.match(els["adm-wa-feedback"].innerHTML, /ترمیم شد/);

    // D. Network error while inFlight keeps key and re-enables inputs cleanly
    nextMode = "deferred_network_error";
    els["adm-wa-amount"].value = "300";
    els["adm-wa-reason"].value = "Network failure retry test";
    const errPromise = sandbox.submitWalletAdjust();
    assert.strictEqual(els["adm-wa-amount"].disabled, true);
    const errKey = vm.runInContext("_walletAdjDraft.key", sandbox);
    els["adm-wa-amount"].value = "777";
    sandbox._invalidateWalletAdjIdemKeyOnChange();
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), errKey);
    rejectDeferred();
    await errPromise;

    assert.strictEqual(els["adm-wa-direction"].disabled, false);
    assert.strictEqual(els["adm-wa-amount"].disabled, false);
    assert.strictEqual(els["adm-wa-reason"].disabled, false);
    assert.strictEqual(els["adm-wa-submit"].disabled, false);
    assert.strictEqual(els["adm-wa-amount"].value, "300");
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), errKey);
    assert.strictEqual(els["adm-wa-submit"].textContent, "تلاش مجدد امن");

    // E. F1 reset still works AFTER inFlight completes
    els["adm-wa-amount"].value = "305";
    sandbox._invalidateWalletAdjIdemKeyOnChange();
    assert.strictEqual(vm.runInContext("_walletAdjDraft.key", sandbox), null);
    assert.strictEqual(els["adm-wa-submit"].textContent, "ثبت عملیات");
    assert.strictEqual(els["adm-wa-feedback"].innerHTML, "");
  });
});
