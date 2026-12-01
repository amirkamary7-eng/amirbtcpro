"use strict";

/**
 * P3-B.5 — Hardened Secure Bootstrap, Concurrency Lock, Endpoint Contract & Atomic wheel_rewards Suite
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");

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
        source: `
          export class EndpointError extends Error {
            constructor(description, parameters = {}) {
              if (typeof description !== "string") {
                throw new TypeError("EndpointError description must be a string");
              }
              if (parameters !== undefined && (typeof parameters !== "object" || parameters === null || Array.isArray(parameters))) {
                throw new TypeError("EndpointError parameters must be a plain object");
              }
              super(description);
              this.name = "EndpointError";
              this.parameters = parameters || {};
            }
          }
          export default { EndpointError };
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

function createSqliteSdkAdapter(sqliteDb, options = {}) {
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
      if (typeof options.onRunDelay === "function") {
        await options.onRunDelay(sql);
      }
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
      if (typeof options.onGetDelay === "function") {
        await options.onGetDelay(sql);
      }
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

describe("P3-B.5 — Hardened Secure Bootstrap, Concurrency Lock & Endpoint Contract Suite", () => {
  it("1. Installs all 18 triggers and all 10 seed groups cleanly on a blank DB and marks _schema_migrations as applied", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { runSecureBootstrap, verifyBootstrapIntegrity, REQUIRED_SEED_GROUPS } = await import(
      path.join(ROOT, "tgcloud/lib/bootstrap.js")
    );
    const { TRIGGER_TEMPLATES, SCHEMA_VERSION, SCHEMA_CHECKSUM } = await import(
      path.join(ROOT, "tgcloud/lib/migration-runner.js")
    );

    const res = await runSecureBootstrap(rawDb);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.alreadyApplied, false);
    assert.strictEqual(res.version, SCHEMA_VERSION);
    assert.strictEqual(res.checksum, SCHEMA_CHECKSUM);
    assert.strictEqual(res.migrationStatus, "applied");
    assert.strictEqual(res.tables, 60);
    assert.strictEqual(res.indexes, 125);
    assert.strictEqual(res.triggers, 18);
    assert.strictEqual(res.seedGroupsVerified, 10);

    const triggerRows = await rawDb.all(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name ASC`
    );
    assert.strictEqual(triggerRows.length, 18);
    assert.deepStrictEqual(
      triggerRows.map((r) => r.name),
      TRIGGER_TEMPLATES.map((t) => t.name).sort()
    );

    const verification = await verifyBootstrapIntegrity(rawDb);
    assert.strictEqual(verification.ok, true);
    assert.deepStrictEqual(verification.seeds.verifiedGroups, [...REQUIRED_SEED_GROUPS]);
    assert.strictEqual(verification.migrationRow?.status, "applied");

    const rewards = await rawDb.all(
      `SELECT id, reward_type, reward_amount, reward_label, weight, is_active FROM wheel_rewards ORDER BY id ASC`
    );
    assert.deepStrictEqual(
      rewards.map((r) => ({
        reward_type: r.reward_type,
        reward_amount: r.reward_amount,
        reward_label: r.reward_label,
        weight: r.weight,
        is_active: r.is_active,
      })),
      [
        { reward_type: "tokens", reward_amount: 10, reward_label: "10 AB", weight: 40, is_active: 1 },
        { reward_type: "tokens", reward_amount: 25, reward_label: "25 AB", weight: 30, is_active: 1 },
        { reward_type: "tokens", reward_amount: 50, reward_label: "50 AB", weight: 20, is_active: 1 },
        { reward_type: "tokens", reward_amount: 100, reward_label: "100 AB Jackpot", weight: 10, is_active: 1 },
      ]
    );
  });

  it("2. Repeated bootstrap is idempotent, preserves customized seed rows, and never downgrades applied status on later failure", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { runSecureBootstrap } = await import(path.join(ROOT, "tgcloud/lib/bootstrap.js"));
    const { SCHEMA_VERSION } = await import(path.join(ROOT, "tgcloud/lib/migration-runner.js"));

    await runSecureBootstrap(rawDb);

    await rawDb.run(`UPDATE wheel_config SET max_spins_per_user = 7 WHERE id = 1`);
    await rawDb.run(`UPDATE wheel_rewards SET weight = 55 WHERE reward_label = '10 AB'`);

    await assert.rejects(
      () => rawDb.run(`UPDATE _immutable_guard SET ledger_immutable = 1 WHERE id = 1`),
      /IMMUTABLE_GUARD_PROTECTED/
    );

    const res2 = await runSecureBootstrap(rawDb);
    assert.strictEqual(res2.ok, true);
    assert.strictEqual(res2.alreadyApplied, true);
    assert.strictEqual(res2.migrationStatus, "applied");

    // Failing re-run on an already-applied DB must NOT downgrade `status = 'applied'` to `'applying'`
    await assert.rejects(
      () => runSecureBootstrap(rawDb, { simulateInterruptAfterLockOnApplied: true }),
      /BOOTSTRAP_INTERRUPTED_AFTER_ALREADY_APPLIED_CHECK/
    );

    const migRow = await rawDb.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(migRow?.status, "applied");

    const rewards = await rawDb.all(`SELECT reward_label, weight FROM wheel_rewards ORDER BY id ASC`);
    assert.strictEqual(rewards.length, 4);
    assert.strictEqual(rewards[0].weight, 55);

    const wheelCfg = await rawDb.get(`SELECT max_spins_per_user FROM wheel_config WHERE id = 1`);
    assert.strictEqual(wheelCfg.max_spins_per_user, 7);
  });

  it("3. Concurrent wheel_rewards initialization & concurrent bootstrap lock: one wins, contender rejects cleanly, and lock loss prevents stale commit", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const { TABLE_DEFINITIONS, renderCreateTableSQL, seedDefaults, SCHEMA_VERSION } = await import(
      path.join(ROOT, "tgcloud/lib/migration-runner.js")
    );
    const { runSecureBootstrap } = await import(path.join(ROOT, "tgcloud/lib/bootstrap.js"));

    // A. Concurrent atomic wheel_rewards seeding
    const baseDb = createSqliteSdkAdapter(sqlite);
    for (const tbl of TABLE_DEFINITIONS) {
      await baseDb.run(renderCreateTableSQL(tbl, ""));
    }
    const adapters = Array.from({ length: 8 }, (_, idx) =>
      createSqliteSdkAdapter(sqlite, {
        onRunDelay: async (sql) => {
          if (sql.includes("wheel_rewards")) {
            await new Promise((r) => setTimeout(r, (8 - idx) * 2));
          }
        },
      })
    );
    await Promise.all(adapters.map((a) => seedDefaults(a)));
    const rowsAfterSeedRace = await baseDb.all(`SELECT reward_label FROM wheel_rewards ORDER BY id ASC`);
    assert.deepStrictEqual(
      rowsAfterSeedRace.map((r) => r.reward_label),
      ["10 AB", "25 AB", "50 AB", "100 AB Jackpot"]
    );

    // B. Two concurrent runSecureBootstrap calls: one acquires lock and succeeds; the other fails closed WITHOUT corrupting status
    const sqlite2 = new DatabaseSync(":memory:");
    const adapterA = createSqliteSdkAdapter(sqlite2, {
      onRunDelay: async (sql) => {
        if (String(sql).includes("CREATE TRIGGER")) {
          await new Promise((r) => setTimeout(r, 15));
        }
      },
    });
    const adapterB = createSqliteSdkAdapter(sqlite2);
    const nowSec = 1700000000;

    // Start A first, wait briefly so A acquires the lock, then launch B concurrently
    const promiseA = runSecureBootstrap(adapterA, { nowSec });
    await new Promise((r) => setTimeout(r, 10));
    const settled = await Promise.allSettled([
      promiseA,
      runSecureBootstrap(adapterB, { nowSec: nowSec + 1 }),
    ]);

    assert.strictEqual(settled[0].status, "fulfilled");
    assert.strictEqual(settled[0].value.migrationStatus, "applied");
    assert.strictEqual(settled[1].status, "rejected");
    assert.match(String(settled[1].reason?.message), /BOOTSTRAP_ALREADY_IN_PROGRESS/);

    const checkDb2 = createSqliteSdkAdapter(sqlite2);
    const mig2 = await checkDb2.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(mig2?.status, "applied");

    const lockLeft = await checkDb2.get(
      `SELECT * FROM _s2s_nonces WHERE nonce = '__bootstrap_lock__:default'`
    );
    assert.strictEqual(lockLeft, null, "Lock row must be cleaned up after completion");

    // C. Execution A stalls past TTL; Execution B acquires expired lock -> Execution A MUST fail BOOTSTRAP_LOCK_LOST_BEFORE_FINALIZE and NOT overwrite B's state
    const sqlite3 = new DatabaseSync(":memory:");
    const db3 = createSqliteSdkAdapter(sqlite3);
    const t0 = 1700001000;

    await assert.rejects(
      () =>
        runSecureBootstrap(db3, {
          nowSec: t0,
          lockTtlSeconds: 10,
          finalizeNowSec: t0 + 15,
          onBeforeFinalize: async () => {
            // Simulate Execution B taking over the expired lock at t0 + 11 and keeping it in 'applying'
            await db3.run(
              `INSERT INTO _s2s_nonces (nonce, "action", expires_at, created_at)
               VALUES ('__bootstrap_lock__:default', 'bootstrap_lock:run_B_token', :exp, :now)
               ON CONFLICT(nonce) DO UPDATE SET "action" = excluded."action", expires_at = excluded.expires_at
               WHERE _s2s_nonces.expires_at <= :now`,
              { ":exp": t0 + 131, ":now": t0 + 11 }
            );
          },
        }),
      /BOOTSTRAP_LOCK_LOST_BEFORE_FINALIZE/
    );

    // Status must still be 'applying' (A failed to steal-commit over B), and B's lock row must NOT have been deleted by A's finally!
    const mig3 = await db3.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(mig3?.status, "applying");
    const activeLockB = await db3.get(
      `SELECT "action" FROM _s2s_nonces WHERE nonce = '__bootstrap_lock__:default'`
    );
    assert.strictEqual(activeLockB?.action, "bootstrap_lock:run_B_token", "A's cleanup must not delete B's lock");
  });

  it("4. Partial failure leaves status='applying', preserves history, releases lock, and resumes safely to 'applied'", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const { runSecureBootstrap, verifyBootstrapIntegrity } = await import(
      path.join(ROOT, "tgcloud/lib/bootstrap.js")
    );
    const { TABLE_DEFINITIONS, renderCreateTableSQL, safeExecDDL, SCHEMA_VERSION } = await import(
      path.join(ROOT, "tgcloud/lib/migration-runner.js")
    );

    const migDef = TABLE_DEFINITIONS.find((t) => t.table === "_schema_migrations");
    await safeExecDDL(rawDb, renderCreateTableSQL(migDef, ""));
    await rawDb.run(
      `INSERT INTO _schema_migrations (version, name, checksum, status, applied_at)
       VALUES ('1.0.0-initial', 'initial_baseline', '0000000000000000', 'applied', 1700000000)`
    );

    await assert.rejects(
      () => runSecureBootstrap(rawDb, { simulateInterruptAfterTables: true }),
      /BOOTSTRAP_INTERRUPTED_AFTER_TABLES/
    );
    let currentMig = await rawDb.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(currentMig?.status, "applying");

    await assert.rejects(
      () => runSecureBootstrap(rawDb, { simulateInterruptAfterTriggers: true }),
      /BOOTSTRAP_INTERRUPTED_AFTER_TRIGGERS/
    );
    currentMig = await rawDb.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(currentMig?.status, "applying");

    await assert.rejects(
      () => runSecureBootstrap(rawDb, { simulateInterruptAfterSeeds: true }),
      /BOOTSTRAP_INTERRUPTED_AFTER_SEEDS/
    );
    currentMig = await rawDb.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(currentMig?.status, "applying");

    const resumed = await runSecureBootstrap(rawDb);
    assert.strictEqual(resumed.ok, true);
    assert.strictEqual(resumed.migrationStatus, "applied");
    assert.strictEqual(resumed.triggers, 18);
    assert.strictEqual(resumed.seedGroupsVerified, 10);

    const verification = await verifyBootstrapIntegrity(rawDb);
    assert.strictEqual(verification.ok, true);
    assert.strictEqual(verification.migrationRow?.status, "applied");

    const histRow = await rawDb.get(
      `SELECT version, status FROM _schema_migrations WHERE version = '1.0.0-initial'`
    );
    assert.strictEqual(histRow?.status, "applied");
  });

  it("5. Verification failure before completion keeps status='applying' and never marks 'applied'", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const baseDb = createSqliteSdkAdapter(sqlite);
    const { runSecureBootstrap } = await import(path.join(ROOT, "tgcloud/lib/bootstrap.js"));
    const { SCHEMA_VERSION } = await import(path.join(ROOT, "tgcloud/lib/migration-runner.js"));

    const flakyDb = {
      run: (sql, params) => baseDb.run(sql, params),
      get: (sql, params) => baseDb.get(sql, params),
      all: async (sql, params) => {
        const rows = await baseDb.all(sql, params);
        if (String(sql).includes("sqlite_master")) {
          return rows.filter((r) => r.name !== "trg_users_updated_at");
        }
        return rows;
      },
    };

    await assert.rejects(
      () => runSecureBootstrap(flakyDb),
      /BOOTSTRAP_VERIFICATION_FAILED/
    );

    const migRow = await baseDb.get(
      `SELECT status FROM _schema_migrations WHERE version = :v`,
      { ":v": SCHEMA_VERSION }
    );
    assert.strictEqual(migRow?.status, "applying");
  });

  it("6. Preserves existing users, wallet balances (token_balances), and ledger entries (token_transactions) untouched", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    const {
      TABLE_DEFINITIONS,
      INDEX_DEFINITIONS,
      renderCreateTableSQL,
      renderCreateIndexSQL,
      safeExecDDL,
    } = await import(path.join(ROOT, "tgcloud/lib/migration-runner.js"));
    const { runSecureBootstrap } = await import(path.join(ROOT, "tgcloud/lib/bootstrap.js"));

    for (const tbl of TABLE_DEFINITIONS) {
      await safeExecDDL(rawDb, renderCreateTableSQL(tbl, ""));
    }
    for (const idx of INDEX_DEFINITIONS) {
      await safeExecDDL(rawDb, renderCreateIndexSQL(idx, ""));
    }

    await rawDb.run(
      `INSERT INTO users (telegram_id, username, first_name, lang, channel_joined)
       VALUES ('99887766', 'existing_trader', 'Ali', 'fa', 1)`
    );
    await rawDb.run(
      `INSERT INTO token_balances (user_id, balance, seq, last_tx_id)
       VALUES ('99887766', 425, 1, 1)`
    );
    await rawDb.run(
      `INSERT INTO token_transactions (id, user_id, amount, tx_type, status, source, ref_id)
       VALUES (1, '99887766', 425, 'reward', 'completed', 'campaign', 'camp_1')`
    );

    const res = await runSecureBootstrap(rawDb);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.triggers, 18);

    const bal = await rawDb.get(`SELECT balance, seq, last_tx_id FROM token_balances WHERE user_id = '99887766'`);
    assert.strictEqual(bal.balance, 425);
    assert.strictEqual(bal.seq, 1);
    assert.strictEqual(bal.last_tx_id, 1);

    const txRows = await rawDb.all(
      `SELECT id, user_id, amount, tx_type, ref_id FROM token_transactions ORDER BY id ASC`
    );
    assert.strictEqual(txRows.length, 1);
    assert.strictEqual(txRows[0].amount, 425);
    assert.strictEqual(txRows[0].ref_id, "camp_1");

    await assert.rejects(
      () => rawDb.run(`UPDATE token_transactions SET amount = 9999 WHERE id = 1`),
      /ledger_immutable|forbidden|UPDATE/i
    );
    await assert.rejects(
      () => rawDb.run(`UPDATE token_balances SET balance = 9999 WHERE user_id = '99887766'`),
      /balance_direct_write_forbidden|forbidden|UPDATE/i
    );
  });

  it("7. Hardened Endpoint Security & SDK Contract: ctx.method priority, finite nowSec, 5-min window, replay bounds, EndpointError refusals, and admin authorization", async () => {
    const {
      createBootstrapEndpointHandler,
      ADMIN_INIT_DATA_MAX_AGE_SECONDS,
    } = await import(path.join(ROOT, "tgcloud/endpoints/bootstrap.js"));
    const { EndpointError } = await import("sdk");
    const {
      TABLE_DEFINITIONS,
      renderCreateTableSQL,
      safeExecDDL,
    } = await import(path.join(ROOT, "tgcloud/lib/migration-runner.js"));

    assert.strictEqual(ADMIN_INIT_DATA_MAX_AGE_SECONDS, 300);

    const now = Math.floor(Date.now() / 1000);
    const ADMIN_ID = "831704732";
    const SUPER_ADMIN_ID = "931704733";
    const INACTIVE_ADMIN_ID = "831704734";
    const NON_ADMIN_ROLE_ID = "831704735";
    const ORDINARY_USER_ID = "7489650456";

    // A. Missing `admins` table fails closed with EndpointError(FORBIDDEN_ADMIN_ONLY)
    const emptySqlite = new DatabaseSync(":memory:");
    const emptyDb = createSqliteSdkAdapter(emptySqlite);
    const emptyHandler = createBootstrapEndpointHandler({ db: emptyDb });
    await assert.rejects(
      () =>
        emptyHandler(
          {},
          { initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }
        ),
      (err) => err instanceof EndpointError && err.parameters?.code === "FORBIDDEN_ADMIN_ONLY"
    );

    // B. Migrated tables without triggers/seeds, empty `admins` table -> fails closed
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    for (const tbl of TABLE_DEFINITIONS) {
      await safeExecDDL(rawDb, renderCreateTableSQL(tbl, ""));
    }
    const handler = createBootstrapEndpointHandler({ db: rawDb });

    await assert.rejects(
      () => handler({}, { initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }),
      (err) => err instanceof EndpointError && err.parameters?.code === "FORBIDDEN_ADMIN_ONLY"
    );

    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES (:uid, 'admin', '["system.maintenance"]', 1)`, { ":uid": ADMIN_ID });
    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES (:uid, 'super_admin', '["*"]', 1)`, { ":uid": SUPER_ADMIN_ID });
    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES (:uid, 'admin', '["system.maintenance"]', 0)`, { ":uid": INACTIVE_ADMIN_ID });
    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES (:uid, 'moderator', '[]', 1)`, { ":uid": NON_ADMIN_ROLE_ID });
    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES ('999000011', 'admin', '["*"]', 1)`);
    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES ('999000012', 'superadmin', '["all"]', 1)`);
    await rawDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES ('999000013', 'unknown_role', '["system.maintenance"]', 1)`);

    // 1. Spoofed `input.method = "POST"` CANNOT override real `ctx.method = "GET"`
    await assert.rejects(
      () =>
        handler(
          { method: "POST" },
          { method: "GET", initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }
        ),
      (err) => err instanceof EndpointError && err.parameters?.code === "METHOD_NOT_ALLOWED"
    );

    // Non-POST `ctx.method` rejected
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      await assert.rejects(
        () => handler({}, { method, initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }),
        (err) => err instanceof EndpointError && err.parameters?.code === "METHOD_NOT_ALLOWED"
      );
    }

    // 2. Non-finite / malformed `nowSec` / `nowEpoch` (`NaN`, `Infinity`, `-Infinity`, strings, <= 0) fail closed
    for (const badNow of [NaN, Infinity, -Infinity, "NaN", "Infinity", "", "   ", 0, -100, null]) {
      await assert.rejects(
        () => handler({}, { initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: badNow }),
        (err) => err instanceof EndpointError && err.parameters?.code === "INVALID_SERVER_TIME"
      );
    }

    // 3. Telegram updates rejected
    await assert.rejects(
      () =>
        handler(
          {},
          { update: { update_id: 1, message: { text: "/bootstrap", from: { id: Number(ADMIN_ID) } } }, initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }
        ),
      (err) => err instanceof EndpointError && err.parameters?.code === "FORBIDDEN_TELEGRAM_UPDATE"
    );
    await assert.rejects(
      () => handler({ update_id: 2, message: { text: "hi" } }, { initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }),
      (err) => err instanceof EndpointError && err.parameters?.code === "FORBIDDEN_TELEGRAM_UPDATE"
    );

    // 4. Missing `ctx.initData`, spoofed `input.ctx`, spoofed `x-telegram-init-data` rejected
    await assert.rejects(
      () => handler({}, {}),
      (err) => err instanceof EndpointError && err.parameters?.code === "UNAUTHORIZED_MISSING_INIT_DATA"
    );
    await assert.rejects(
      () => handler({ ctx: { initData: { user: { id: ADMIN_ID }, auth_date: now } }, initData: { user: { id: ADMIN_ID }, auth_date: now } }, {}),
      (err) => err instanceof EndpointError && err.parameters?.code === "UNAUTHORIZED_MISSING_INIT_DATA"
    );
    await assert.rejects(
      () => handler({ headers: { "x-telegram-init-data": "user=%7B%22id%22%3A831704732%7D" } }, {}),
      (err) => err instanceof EndpointError && err.parameters?.code === "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER"
    );

    // 5. Strict 5-minute (`300s`) admin freshness window & `input.nowEpoch` injection defense
    await assert.rejects(
      () =>
        handler(
          { nowEpoch: now - 301, nowSec: now - 301 },
          { initData: { user: { id: ADMIN_ID }, auth_date: now - 301 }, nowEpoch: now }
        ),
      (err) => err instanceof EndpointError && err.parameters?.code === "EXPIRED_INIT_DATA"
    );

    // 6. Ordinary user, inactive admin, unprivileged role, wildcard non-super_admin, legacy superadmin, unknown role rejected
    for (const uid of [ORDINARY_USER_ID, INACTIVE_ADMIN_ID, NON_ADMIN_ROLE_ID, "999000011", "999000012", "999000013"]) {
      await assert.rejects(
        () => handler({}, { initData: { user: { id: uid }, auth_date: now }, nowEpoch: now }),
        (err) => err instanceof EndpointError && err.parameters?.code === "FORBIDDEN_ADMIN_ONLY"
      );
    }

    // Confirm zero triggers installed by any rejected invocation
    const triggersBefore = await rawDb.all(`SELECT name FROM sqlite_master WHERE type = 'trigger'`);
    assert.strictEqual(triggersBefore.length, 0);

    // 7. Boundary `now - 300` succeeds when `ctx.method = "POST"`, even if `input.method = "GET"` tries to spoof
    const resAdmin = await handler(
      { method: "GET" },
      { method: "POST", initData: { user: { id: ADMIN_ID }, auth_date: now - 300 }, nowEpoch: now }
    );
    assert.strictEqual(resAdmin.ok, true);
    assert.strictEqual(resAdmin.status, undefined, "Native Endpoint SDK returns plain result object directly, not { status, body }");
    assert.strictEqual(resAdmin.migrationStatus, "applied");
    assert.strictEqual(resAdmin.counts.tables, 60);
    assert.strictEqual(resAdmin.counts.indexes, 125);
    assert.strictEqual(resAdmin.counts.triggers, 18);
    assert.strictEqual(resAdmin.counts.seedGroups, 10);

    // 8. Known SDK Replay Behavior: same session-scoped initData within 5-min window executes idempotently without duplicates;
    //    at +301s it is rejected as EXPIRED_INIT_DATA
    const resReplayWithinWindow = await handler(
      {},
      { initData: { user: { id: SUPER_ADMIN_ID }, auth_date: now }, nowEpoch: now + 60 }
    );
    assert.strictEqual(resReplayWithinWindow.ok, true);
    assert.strictEqual(resReplayWithinWindow.alreadyApplied, true);

    await assert.rejects(
      () => handler({}, { initData: { user: { id: SUPER_ADMIN_ID }, auth_date: now }, nowEpoch: now + 301 }),
      (err) => err instanceof EndpointError && err.parameters?.code === "EXPIRED_INIT_DATA"
    );

    // 8b. Concurrent endpoint invocations map lock collision to EndpointError(BOOTSTRAP_CONFLICT)
    const sqliteConcurrent = new DatabaseSync(":memory:");
    const baseConcDb = createSqliteSdkAdapter(sqliteConcurrent);
    for (const tbl of TABLE_DEFINITIONS) {
      await baseConcDb.run(renderCreateTableSQL(tbl, ""));
    }
    await baseConcDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES (:uid, 'admin', '["system.maintenance"]', 1)`, { ":uid": ADMIN_ID });
    await baseConcDb.run(`INSERT INTO admins (telegram_id, role, permissions, active) VALUES (:uid, 'super_admin', '["*"]', 1)`, { ":uid": SUPER_ADMIN_ID });
    const handlerConcA = createBootstrapEndpointHandler({
      db: createSqliteSdkAdapter(sqliteConcurrent, {
        onRunDelay: async (sql) => {
          if (String(sql).includes("CREATE TRIGGER")) {
            await new Promise((r) => setTimeout(r, 20));
          }
        },
      }),
    });
    const handlerConcB = createBootstrapEndpointHandler({ db: createSqliteSdkAdapter(sqliteConcurrent) });
    const concPromiseA = handlerConcA({}, { initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now });
    await new Promise((r) => setTimeout(r, 8));
    const concSettled = await Promise.allSettled([
      concPromiseA,
      handlerConcB({}, { initData: { user: { id: SUPER_ADMIN_ID }, auth_date: now }, nowEpoch: now }),
    ]);
    assert.strictEqual(concSettled[0].status, "fulfilled");
    assert.strictEqual(concSettled[0].value.ok, true);
    assert.strictEqual(concSettled[1].status, "rejected");
    assert.ok(concSettled[1].reason instanceof EndpointError);
    assert.strictEqual(concSettled[1].reason.parameters?.code, "BOOTSTRAP_CONFLICT");

    // 9. Default export works directly via virtual `"sdk"` and `"sdk/db"`
    globalThis.__TEST_SDK_DB__ = rawDb;
    const modDefault = await import(path.join(ROOT, "tgcloud/endpoints/bootstrap.js"));
    const resDefault = await modDefault.default(
      {},
      { initData: { user: { id: ADMIN_ID }, auth_date: now }, nowEpoch: now }
    );
    assert.strictEqual(resDefault.ok, true);
    assert.strictEqual(resDefault.counts.triggers, 18);
  });

  it("8. Static V8 Runtime, Transaction-Free, Secret-Free, and Production-Isolation Audit", () => {
    const endpointSrc = fs.readFileSync(path.join(ROOT, "tgcloud/endpoints/bootstrap.js"), "utf8");
    const libSrc = fs.readFileSync(path.join(ROOT, "tgcloud/lib/bootstrap.js"), "utf8");
    const runnerSrc = fs.readFileSync(path.join(ROOT, "tgcloud/lib/migration-runner.js"), "utf8");

    assert.match(endpointSrc, /import\s*\{\s*EndpointError\s*\}\s*from\s*["']sdk["']/);
    assert.match(endpointSrc, /import\s*\{\s*db\s+as\s+rawDb\s*\}\s*from\s*["']sdk\/db["']/);
    assert.ok(!runnerSrc.includes("existingWheelRewards"));
    assert.ok(runnerSrc.includes("WHERE NOT EXISTS (SELECT 1 FROM ${p}wheel_rewards)"));

    for (const [name, src] of [
      ["tgcloud/endpoints/bootstrap.js", endpointSrc],
      ["tgcloud/lib/bootstrap.js", libSrc],
    ]) {
      assert.ok(!/\bprocess\.env\b/.test(src), `${name} must not use process.env`);
      assert.ok(!/\bctx\.env\b/.test(src), `${name} must not reference ctx.env`);
      assert.ok(!/from\s+["']node:/.test(src), `${name} must not import node:* built-ins`);
      assert.ok(!/\brequire\s*\(/.test(src), `${name} must not use require()`);
      assert.ok(!/\bBuffer\b/.test(src), `${name} must not reference Buffer`);
      assert.ok(!/\b(BEGIN\s+TRANSACTION|BEGIN\s+IMMEDIATE|COMMIT|ROLLBACK)\b/i.test(src), `${name} must not use SQLite transaction wrappers`);
      assert.ok(!/api\.amirbtc\.com|amir_btc_2024|Amir_BTC_AssistantBot|workers\.dev|cloudflare/i.test(src), `${name} must contain zero Production or Cloudflare references`);
    }
  });
});
