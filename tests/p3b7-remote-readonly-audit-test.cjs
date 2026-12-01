"use strict";

/**
 * P3-B.7 — Remote Read-Only Database Inspection Test Suite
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
          export const api = {};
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
              this.parameters = parameters || {};
            }
          }
          export default { EndpointError };
        `,
      };
    }
    if (
      url.startsWith("file://") &&
      url.includes("/tgcloud/") &&
      url.endsWith(".js")
    ) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(new URL(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});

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

function createWritableSqliteAdapter(sqliteDb) {
  return {
    async run(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      const res = stmt.run(bound);
      return {
        rowsAffected: Number(res.changes || 0),
        lastInsertRowid: Number(res.lastInsertRowid || 0),
        rows: [],
      };
    },
    async get(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.get(bound) || null;
    },
    async all(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.all(bound);
    },
  };
}

function createStrictReadOnlySpyAdapter(sqliteDb, options = {}) {
  const executedQueries = [];

  function recordAndAssertSelect(method, sql, params) {
    const sqlStr = String(sql || "").trim();
    executedQueries.push({ method, sql: sqlStr, params: params || null });
    assert.match(
      sqlStr,
      /^SELECT\b/i,
      `Audit must execute SELECT-only queries; saw: ${sqlStr}`
    );
    assert.ok(
      !/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE)\b/i.test(
        sqlStr
      ),
      `Forbidden non-read SQL keyword in ${method}: ${sqlStr}`
    );
    if (typeof options.beforeQuery === "function") {
      options.beforeQuery(method, sqlStr, params);
    }
  }

  return {
    executedQueries,
    async run(sql) {
      executedQueries.push({ method: "run", sql: String(sql || ""), params: null });
      throw new Error("SPY_WRITE_FORBIDDEN: db.run() must never be called by read-only audit");
    },
    async get(sql, params) {
      recordAndAssertSelect("get", sql, params);
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.get(bound) || null;
    },
    async all(sql, params) {
      recordAndAssertSelect("all", sql, params);
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.all(bound);
    },
  };
}

async function createFullyBootstrappedDb() {
  const sqliteDb = new DatabaseSync(":memory:");
  const writable = createWritableSqliteAdapter(sqliteDb);
  const bootstrapMod = await import("../tgcloud/lib/bootstrap.js");
  await bootstrapMod.runSecureBootstrap(writable, { nowSec: 1700000000 });
  sqliteDb
    .prepare(
      `INSERT INTO admins (telegram_id, role, active, created_at)
       VALUES (:tid, :role, :active, :ts)`
    )
    .run({
      ":tid": "831704732",
      ":role": "super_admin",
      ":active": 1,
      ":ts": 1700000000,
    });
  return sqliteDb;
}

describe("P3-B.7 — Remote Read-Only Database Inspection", () => {
  it("audits a fully bootstrapped database with strictly SELECT-only queries and zero state mutations", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");

    const beforeMasterCount = sqliteDb
      .prepare(`SELECT COUNT(*) AS cnt FROM sqlite_master`)
      .get().cnt;
    const beforeNoncesCount = sqliteDb
      .prepare(`SELECT COUNT(*) AS cnt FROM _s2s_nonces`)
      .get().cnt;

    const result = await auditMod.runRemoteReadOnlyAudit({
      db: spyDb,
      targetAppId: "8755978320",
    });

    assert.equal(result.ok, true);
    assert.equal(result.readOnly, true);
    assert.equal(result.queryMode, "SELECT_ONLY");
    assert.ok(result.queriesExecuted > 0);
    assert.equal(result.queriesExecuted, spyDb.executedQueries.length);
    assert.equal(
      spyDb.executedQueries.some((q) => q.method === "run"),
      false
    );
    for (const q of spyDb.executedQueries) {
      assert.match(q.sql, /^SELECT\b/i);
    }

    assert.equal(result.appIdVerification.verified, true);
    assert.equal(result.appIdVerification.targetAppId, "8755978320");
    assert.equal(result.readyForBootstrap, true);
    assert.equal(result.fullyBootstrapped, true);
    assert.equal(result.needsBootstrap, false);
    assert.equal(result.adminsReady, true);
    assert.equal(result.bootstrapState, "already_bootstrapped");
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.warnings, []);

    assert.equal(result.admins.tableExists, true);
    assert.equal(result.admins.totalAdminsCount, 1);
    assert.equal(result.admins.activeAdminsCount, 1);
    assert.equal(result.admins.ready, true);

    assert.equal(result.schema.expectedCounts.tables, 60);
    assert.equal(result.schema.actualCounts.tables, 60);
    assert.equal(result.schema.expectedCounts.indexes, 125);
    assert.equal(result.schema.actualCounts.indexes, 125);
    assert.equal(result.schema.expectedCounts.incrementalColumns, 2);
    assert.equal(result.schema.actualCounts.incrementalColumns, 2);
    assert.equal(result.schema.legacyIdempotencyIndexNeedsUpgrade, false);
    assert.equal(result.schema.ok, true);

    assert.equal(result.triggers.expected, 18);
    assert.equal(result.triggers.presentCount, 18);
    assert.equal(result.triggers.matchedSqlCount, 18);
    assert.deepEqual(result.triggers.missingTriggers, []);
    assert.deepEqual(result.triggers.sqlMismatches, []);
    assert.equal(result.triggers.ok, true);

    assert.equal(result.migrations.tableExists, true);
    assert.equal(result.migrations.status, "applied");
    assert.equal(result.migrations.checksumMatches, true);
    assert.equal(result.migrations.ok, true);

    assert.equal(result.seeds.expectedGroups, 10);
    assert.equal(result.seeds.verifiedCount, 10);
    assert.deepEqual(result.seeds.missingGroups, []);
    assert.equal(result.seeds.ok, true);

    const afterMasterCount = sqliteDb
      .prepare(`SELECT COUNT(*) AS cnt FROM sqlite_master`)
      .get().cnt;
    const afterNoncesCount = sqliteDb
      .prepare(`SELECT COUNT(*) AS cnt FROM _s2s_nonces`)
      .get().cnt;
    assert.equal(afterMasterCount, beforeMasterCount);
    assert.equal(afterNoncesCount, beforeNoncesCount);
  });

  it("supports default handler invocation via virtual sdk/db with SELECT-only execution", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");

    globalThis.__TEST_SDK_DB__ = spyDb;
    try {
      const result = await auditMod.default(
        {},
        { telegramAppId: "8755978320" }
      );
      assert.equal(result.ok, true);
      assert.equal(result.bootstrapState, "already_bootstrapped");
      assert.equal(result.appIdVerification.verified, true);
      assert.ok(spyDb.executedQueries.length > 0);
      assert.equal(
        spyDb.executedQueries.every((q) => q.method !== "run" && /^SELECT\b/i.test(q.sql)),
        true
      );
    } finally {
      delete globalThis.__TEST_SDK_DB__;
    }
  });

  it("identifies migrated-gap state (57 tables, 118 indexes, active admin, 0 triggers, 0 seeds)", async () => {
    const sqliteDb = new DatabaseSync(":memory:");
    const migMod = await import("../tgcloud/lib/migration-runner.js");
    for (const t of migMod.TABLE_DEFINITIONS) {
      sqliteDb.exec(migMod.renderCreateTableSQL(t, ""));
    }
    for (const c of migMod.INCREMENTAL_COLUMNS) {
      try {
        sqliteDb.exec(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.typeDef}`);
      } catch {
        // already present in base table DDL
      }
    }
    for (const i of migMod.INDEX_DEFINITIONS) {
      sqliteDb.exec(migMod.renderCreateIndexSQL(i, ""));
    }
    sqliteDb
      .prepare(
        `INSERT INTO admins (telegram_id, role, active, created_at)
         VALUES (:tid, :role, :active, :ts)`
      )
      .run({
        ":tid": "700001",
        ":role": "admin",
        ":active": 1,
        ":ts": 1700000000,
      });

    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const result = await auditMod.runRemoteReadOnlyAudit({ db: spyDb });

    assert.equal(result.ok, true);
    assert.equal(result.readyForBootstrap, true);
    assert.equal(result.adminsReady, true);
    assert.equal(result.fullyBootstrapped, false);
    assert.equal(result.needsBootstrap, true);
    assert.equal(result.bootstrapState, "bootstrap_needed");
    assert.equal(result.schema.actualCounts.tables, 60);
    assert.equal(result.schema.actualCounts.indexes, 125);
    assert.equal(result.schema.ok, true);
    assert.equal(result.triggers.presentCount, 0);
    assert.equal(result.triggers.missingTriggers.length, 18);
    assert.equal(result.triggers.ok, false);
    assert.equal(result.seeds.verifiedCount, 0);
    assert.equal(result.seeds.missingGroups.length, 10);
    assert.equal(result.seeds.ok, false);
    assert.equal(result.migrations.tableExists, true);
    assert.equal(result.migrations.status, "missing_target_version");
  });

  it("reports missing admins table cleanly without crashing", async () => {
    const sqliteDb = new DatabaseSync(":memory:");
    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");

    const result = await auditMod.runRemoteReadOnlyAudit({ db: spyDb });
    assert.equal(result.ok, false);
    assert.equal(result.readyForBootstrap, false);
    assert.equal(result.adminsReady, false);
    assert.equal(result.bootstrapState, "blocked");
    assert.equal(result.admins.tableExists, false);
    assert.equal(result.admins.activeAdminsCount, 0);
    assert.equal(result.admins.ready, false);
    assert.equal(
      result.blockers.some((b) => b.code === "ADMINS_TABLE_MISSING"),
      true
    );
    assert.equal(result.migrations.tableExists, false);
    assert.equal(result.migrations.status, "missing_table");
    assert.equal(result.schema.actualCounts.tables, 0);
    assert.equal(result.schema.missingTables.length, 60);
  });

  it("blocks when activeAdminsCount is 0 (empty table, inactive admin, or unsupported role)", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    sqliteDb.exec("DELETE FROM admins");
    sqliteDb
      .prepare(
        `INSERT INTO admins (telegram_id, role, active, created_at)
         VALUES (:tid, :role, :active, :ts)`
      )
      .run({
        ":tid": "700002",
        ":role": "super_admin",
        ":active": 0,
        ":ts": 1700000000,
      });
    sqliteDb
      .prepare(
        `INSERT INTO admins (telegram_id, role, active, created_at)
         VALUES (:tid, :role, :active, :ts)`
      )
      .run({
        ":tid": "700003",
        ":role": "moderator",
        ":active": 1,
        ":ts": 1700000000,
      });

    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const result = await auditMod.runRemoteReadOnlyAudit({ db: spyDb });

    assert.equal(result.ok, false);
    assert.equal(result.admins.tableExists, true);
    assert.equal(result.admins.totalAdminsCount, 2);
    assert.equal(result.admins.activeAdminsCount, 0);
    assert.equal(result.admins.inactiveOrOtherRoleCount, 2);
    assert.equal(result.admins.ready, false);
    assert.equal(result.adminsReady, false);
    assert.equal(result.readyForBootstrap, false);
    assert.equal(result.bootstrapState, "blocked");
    assert.equal(
      result.blockers.some((b) => b.code === "ZERO_ACTIVE_ADMINS"),
      true
    );
  });

  it("distinguishes correct vs modified/corrupted trigger SQL definitions", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    sqliteDb.exec("DROP TRIGGER trg_users_updated_at");
    sqliteDb.exec(`
      CREATE TRIGGER trg_users_updated_at
      AFTER UPDATE ON users
      WHEN NEW.updated_at = OLD.updated_at
      BEGIN
        UPDATE users SET updated_at = 0 WHERE "id" = NEW."id";
      END
    `);
    sqliteDb.exec("DROP TRIGGER trg_immutable_guard_no_delete");
    sqliteDb.exec(`
      CREATE TRIGGER trg_immutable_guard_no_delete
      BEFORE DELETE ON _immutable_guard
      BEGIN
        SELECT RAISE(ABORT, 'TAMPERED_MESSAGE');
      END
    `);

    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const result = await auditMod.runRemoteReadOnlyAudit({ db: spyDb });

    assert.equal(result.triggers.expected, 18);
    assert.equal(result.triggers.presentCount, 18);
    assert.deepEqual(result.triggers.missingTriggers, []);
    assert.equal(result.triggers.matchedSqlCount, 16);
    assert.equal(result.triggers.sqlMismatches.length, 2);
    assert.deepEqual(
      result.triggers.sqlMismatches.map((m) => m.name).sort(),
      ["trg_immutable_guard_no_delete", "trg_users_updated_at"]
    );
    for (const m of result.triggers.sqlMismatches) {
      assert.equal(m.reason, "NORMALIZED_SQL_MISMATCH");
      assert.ok(m.expectedNormalizedSql.length > 0);
      assert.ok(m.actualNormalizedSql.length > 0);
      assert.notEqual(m.expectedNormalizedSql, m.actualNormalizedSql);
    }
    assert.equal(result.triggers.ok, false);
    assert.equal(result.fullyBootstrapped, false);
    assert.equal(result.bootstrapState, "bootstrap_needed");
  });

  it("accurately detects missing/partial seed groups, legacy index, and applying migration state", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    sqliteDb.exec("DELETE FROM wheel_rewards");
    sqliteDb.exec("DELETE FROM alert_config WHERE alert_type = 'percent_change'");
    sqliteDb.exec("DROP INDEX uq_ticket_replies_idempotency");
    sqliteDb.exec(
      "CREATE UNIQUE INDEX uq_ticket_replies_idempotency ON ticket_replies (ticket_id, idempotency_key)"
    );
    sqliteDb.exec(
      "UPDATE _schema_migrations SET status = 'applying' WHERE status = 'applied'"
    );

    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const result = await auditMod.runRemoteReadOnlyAudit({ db: spyDb });

    assert.equal(result.seeds.ok, false);
    assert.equal(result.seeds.verifiedCount, 8);
    assert.deepEqual(
      [...result.seeds.missingGroups].sort(),
      ["alert_config", "wheel_rewards"]
    );
    assert.equal(result.seeds.groups.wheel_rewards.count, 0);
    assert.equal(result.seeds.groups.wheel_rewards.met, false);
    assert.equal(result.seeds.groups.alert_config.count, 1);
    assert.equal(result.seeds.groups.alert_config.met, false);

    assert.equal(result.schema.legacyIdempotencyIndexNeedsUpgrade, true);
    assert.equal(
      result.schema.missingIndexes.includes("uq_ticket_replies_idempotency"),
      true
    );
    assert.equal(result.schema.ok, false);

    assert.equal(result.migrations.status, "applying");
    assert.equal(result.migrations.ok, false);
    assert.equal(
      result.warnings.some((w) => w.code === "MIGRATION_STATUS_APPLYING"),
      true
    );
  });

  it("handles database query errors safely without unhandled throws or secret leaks", async () => {
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const failingDb = {
      async get() {
        throw new Error("DB error with token 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345");
      },
      async all() {
        throw new Error("SQLITE_CORRUPT: Bearer superSecretBearerToken123456");
      },
    };

    const result = await auditMod.runRemoteReadOnlyAudit({
      db: failingDb,
      targetAppId: "8755978320",
    });

    assert.equal(result.ok, false);
    assert.equal(result.readyForBootstrap, false);
    assert.equal(result.bootstrapState, "blocked");
    assert.equal(
      result.blockers.some((b) => b.code === "SQLITE_MASTER_QUERY_FAILED"),
      true
    );
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ12345"), false);
    assert.equal(serialized.includes("superSecretBearerToken123456"), false);
  });

  it("fails closed on unverified, mismatched, or Production targets with zero SQL queries", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");

    const badInvocations = [
      { targetAppId: "999999999" },
      { targetAppId: "" },
      { targetAppId: null },
      { telegramAppId: "123456" },
      { requireExplicitTargetAppId: true },
      { ctx: { appId: "12345678" } },
      { input: { telegramAppId: "77777777" } },
      { environment: "production" },
      { webAppUrl: "https://api.amirbtc.com/" },
      { cloudflareBaseUrl: "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev" },
      { requiredChannel: "@amir_btc_2024" },
      { botUsername: "@amirbtcassistantbot" },
    ];

    for (const badCase of badInvocations) {
      const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
      const res = await auditMod.runRemoteReadOnlyAudit({
        db: spyDb,
        ...badCase,
      });
      assert.equal(res.ok, false);
      assert.equal(res.appIdVerification.verified, false);
      assert.equal(res.readyForBootstrap, false);
      assert.equal(res.bootstrapState, "blocked");
      assert.equal(res.queriesExecuted, 0);
      assert.equal(spyDb.executedQueries.length, 0);
    }
  });

  it("exposes zero Telegram IDs, PII, or secret values in audit output", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    sqliteDb
      .prepare(
        `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
         VALUES (:tid, :uname, :fname, :ts, :ts)`
      )
      .run({
        ":tid": "998877665",
        ":uname": "private_user_handle",
        ":fname": "SensitiveFirstName",
        ":ts": 1700000000,
      });
    sqliteDb
      .prepare(
        `INSERT INTO _system_secrets (key_name, secret_val, rotated_at, updated_at)
         VALUES (:k, :v, :ts, :ts)`
      )
      .run({
        ":k": "internal_bot_secret_key",
        ":v": "sk_test_sensitive_secret_value_999",
        ":ts": 1700000000,
      });

    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const result = await auditMod.runRemoteReadOnlyAudit({
      db: spyDb,
      targetAppId: "8755978320",
    });

    const serialized = JSON.stringify(result);
    const forbiddenLeakStrings = [
      "831704732",
      "998877665",
      "private_user_handle",
      "SensitiveFirstName",
      "internal_bot_secret_key",
      "sk_test_sensitive_secret_value_999",
    ];
    for (const secretStr of forbiddenLeakStrings) {
      assert.equal(
        serialized.includes(secretStr),
        false,
        `Audit output leaked sensitive value: ${secretStr}`
      );
    }
  });

  it("rejects non-SELECT SQL and db.run() inside assertReadOnlySelectSql and createReadOnlyDbProxy", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const proxy = auditMod.createReadOnlyDbProxy(spyDb);

    const forbiddenSql = [
      "INSERT INTO admins (telegram_id) VALUES ('1')",
      "UPDATE admins SET active = 0",
      "DELETE FROM admins",
      "REPLACE INTO _immutable_guard (id) VALUES (1)",
      "CREATE TABLE foo (id INTEGER)",
      "DROP TABLE admins",
      "ALTER TABLE admins ADD COLUMN x TEXT",
      "PRAGMA table_info(admins)",
      "SELECT 1; DELETE FROM admins",
      "SELECT 1 -- comment",
      "SELECT /* block */ 1",
    ];
    for (const badSql of forbiddenSql) {
      assert.throws(() => auditMod.assertReadOnlySelectSql(badSql), /READONLY_SQL_/);
      await assert.rejects(() => proxy.get(badSql), /READONLY_SQL_/);
      await assert.rejects(() => proxy.all(badSql), /READONLY_SQL_/);
    }
    await assert.rejects(() => proxy.run("SELECT 1"), /READONLY_AUDIT_WRITE_FORBIDDEN/);
    assert.equal(spyDb.executedQueries.length, 0);
  });

  it("passes static V8 isolate & sdk/db compatibility inspection", async () => {
    const src = fs.readFileSync(
      path.join(ROOT, "tgcloud/lib/remote-readonly-audit.js"),
      "utf8"
    );
    assert.match(src, /from\s+"sdk\/db"/);
    assert.equal(/\bnode:(fs|path|crypto|sqlite|os|child_process)\b/.test(src), false);
    assert.equal(/\bprocess\.env\b/.test(src), false);
    assert.equal(/\bctx\.env\b/.test(src), false);
    assert.equal(/\bdb\.run\s*\(/.test(src), false);
    assert.equal(/\b(BEGIN|COMMIT|ROLLBACK)\b/.test(src), false);
    assert.equal(/amirbtc\.com|amir_btc_2024|amirbtcassistantbot|amir_btc_assistantbot/i.test(src), false);
  });
});
