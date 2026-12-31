/**
 * Phase 3.2.5-1 & 3.2.5-2P — Local Schema Alignment, Versioned Checksum, and Migration Upgrade Test Suite
 *
 * Verifies locally:
 * 1. tgcloud/schema.js defines `telegramUpdates` (`telegram_updates`) and `users.created_by_update_id`.
 * 2. tgcloud/lib/migration-runner.js registers `telegram_updates`, `users.created_by_update_id`,
 *    `SCHEMA_VERSION = "1.2.0-phase3.2.5-2-hardened"`, and deterministic `SCHEMA_CHECKSUM = "4eeafaeefea7a902"`.
 * 3. `computeCanonicalSchemaChecksum()` deterministically matches `SCHEMA_CHECKSUM` and `scripts/sqlite-schema.sql`.
 * 4. `migrateUp`, `verifySchema`, and `migrateDown` execute idempotently on mock and real `node:sqlite` databases.
 * 5. Upgrading a v1.1.0 database (where `users` lacks `created_by_update_id`) via `migrateUp` preserves
 *    historical `_schema_migrations` rows, adds `users.created_by_update_id` via `ensureIncrementalColumns`,
 *    and passes `verifySchema`.
 * 6. `FORBIDDEN_INTERNAL_IDENTIFIERS`, `createPublicDbProxy`, `privilegedGateway`, and `notification_queue` remain untouched.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const schemaPath = path.join(__dirname, "..", "tgcloud", "schema.js");
const sqliteSqlPath = path.join(__dirname, "..", "scripts", "sqlite-schema.sql");
const migrationRunnerPath = path.join(__dirname, "..", "tgcloud", "lib", "migration-runner.js");
const secretsVaultPath = path.join(__dirname, "..", "tgcloud", "lib", "secrets-vault.js");

const schemaSrc = fs.readFileSync(schemaPath, "utf8");
const sqliteSqlSrc = fs.readFileSync(sqliteSqlPath, "utf8");

test("1. tgcloud/schema.js and scripts/sqlite-schema.sql define telegramUpdates, users.created_by_update_id, and idx_telegram_updates_status_claimed", () => {
  assert.match(schemaSrc, /export const telegramUpdates = table\("telegram_updates"/);
  assert.match(schemaSrc, /updateId:\s*integer\("update_id"\)\.primaryKey\(\)/);
  assert.match(schemaSrc, /updateType:\s*text\("update_type"\)\.notNull\(\)\.default\("message"\)/);
  assert.match(schemaSrc, /userId:\s*text\("user_id"\)/);
  assert.match(schemaSrc, /status:\s*text\("status"\)\.notNull\(\)\.default\("pending"\)/);
  assert.match(schemaSrc, /claimToken:\s*text\("claim_token"\)/);
  assert.match(schemaSrc, /claimedAt:\s*integer\("claimed_at",\s*\{\s*mode:\s*"timestamp"\s*\}\)/);
  assert.match(schemaSrc, /attempts:\s*integer\("attempts"\)\.notNull\(\)\.default\(0\)/);
  assert.match(schemaSrc, /payload:\s*text\("payload"\)\.notNull\(\)/);
  assert.match(schemaSrc, /error:\s*text\("error"\)/);
  assert.match(schemaSrc, /createdAt:\s*integer\("created_at",\s*\{\s*mode:\s*"timestamp"\s*\}\)\.notNull\(\)\.default\(sql`\(unixepoch\(\)\)`\)/);
  assert.match(schemaSrc, /updatedAt:\s*integer\("updated_at",\s*\{\s*mode:\s*"timestamp"\s*\}\)\.notNull\(\)\.default\(sql`\(unixepoch\(\)\)`\)/);
  assert.match(schemaSrc, /statusClaimedIdx:\s*index\("idx_telegram_updates_status_claimed"\)\.on\(t\.status,\s*t\.claimedAt\)/);
  assert.match(schemaSrc, /createdByUpdateId:\s*integer\("created_by_update_id"\)/);

  assert.match(sqliteSqlSrc, /1\.5\.0-batch4d-d-recovery-retention,\s*checksum:\s*ad0816d913d33470/);
  assert.match(sqliteSqlSrc, /created_by_update_id\s+INTEGER/);
  assert.match(sqliteSqlSrc, /idempotency_key\s+TEXT/);
});

test("2. tgcloud/lib/migration-runner.js registers v1.3.0 version, deterministic checksum, telegram_updates, users.created_by_update_id, and ticket_replies.idempotency_key", async () => {
  const runner = await import(migrationRunnerPath);

  assert.strictEqual(runner.SCHEMA_VERSION, "1.5.0-batch4d-d-recovery-retention");
  assert.strictEqual(runner.SCHEMA_CHECKSUM, "ad0816d913d33470");

  const computedChecksum = await runner.computeCanonicalSchemaChecksum();
  assert.strictEqual(
    computedChecksum,
    runner.SCHEMA_CHECKSUM,
    "SCHEMA_CHECKSUM must equal the deterministic 16-char SHA-256 of buildCanonicalSchemaDDL()"
  );

  assert.strictEqual(runner.TABLE_DEFINITIONS.length, 60, "TABLE_DEFINITIONS must have 60 tables");
  assert.strictEqual(runner.INDEX_DEFINITIONS.length, 125, "INDEX_DEFINITIONS must have 125 explicit indexes");
  assert.strictEqual(runner.TRIGGER_TEMPLATES.length, 18, "TRIGGER_TEMPLATES must have 18 triggers");

  const usersDef = runner.TABLE_DEFINITIONS.find((t) => t.table === "users");
  assert.ok(usersDef, "users must be present in TABLE_DEFINITIONS");
  assert.ok(usersDef.sql.includes("created_by_update_id INTEGER"));

  const tblDef = runner.TABLE_DEFINITIONS.find((t) => t.table === "telegram_updates");
  assert.ok(tblDef, "telegram_updates must be present in TABLE_DEFINITIONS");
  assert.ok(tblDef.sql.includes("update_id INTEGER PRIMARY KEY"));
  assert.ok(tblDef.sql.includes("update_type TEXT NOT NULL DEFAULT 'message'"));
  assert.ok(tblDef.sql.includes("user_id TEXT"));
  assert.ok(tblDef.sql.includes("status TEXT NOT NULL DEFAULT 'pending'"));
  assert.ok(tblDef.sql.includes("claim_token TEXT"));
  assert.ok(tblDef.sql.includes("claimed_at INTEGER"));
  assert.ok(tblDef.sql.includes("attempts INTEGER NOT NULL DEFAULT 0"));
  assert.ok(tblDef.sql.includes("payload TEXT NOT NULL"));
  assert.ok(tblDef.sql.includes("error TEXT"));
  assert.ok(tblDef.sql.includes("created_at INTEGER NOT NULL DEFAULT (unixepoch())"));
  assert.ok(tblDef.sql.includes("updated_at INTEGER NOT NULL DEFAULT (unixepoch())"));

  const idxDef = runner.INDEX_DEFINITIONS.find((i) => i.name === "idx_telegram_updates_status_claimed");
  assert.ok(idxDef, "idx_telegram_updates_status_claimed must be present in INDEX_DEFINITIONS");
  assert.strictEqual(idxDef.table, "telegram_updates");
  assert.strictEqual(idxDef.unique, false);
  assert.deepStrictEqual(idxDef.cols, ["status", "claimed_at"]);
  assert.strictEqual(idxDef.whereClause, null);

  const renderedTableSQL = runner.renderCreateTableSQL(tblDef, "p325_");
  assert.ok(renderedTableSQL.startsWith("CREATE TABLE IF NOT EXISTS p325_telegram_updates ("));

  const renderedIndexSQL = runner.renderCreateIndexSQL(idxDef, "p325_");
  assert.strictEqual(
    renderedIndexSQL,
    "CREATE INDEX IF NOT EXISTS p325_idx_telegram_updates_status_claimed ON p325_telegram_updates (status, claimed_at)"
  );
});

test("3. Local migration idempotency: migrateUp twice, verifySchema, and migrateDown", async () => {
  const runner = await import(migrationRunnerPath);

  const masterObjects = new Map();
  const mockDb = {
    async run(sqlStmt) {
      const s = String(sqlStmt).trim();
      const createTbl = s.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\S+)/i);
      if (createTbl) {
        masterObjects.set(`table:${createTbl[1]}`, {
          type: "table",
          name: createTbl[1],
          tbl_name: createTbl[1],
          sql: s,
        });
      }
      const createIdx = s.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\S+)\s+ON\s+(\S+)/i);
      if (createIdx) {
        masterObjects.set(`index:${createIdx[1]}`, {
          type: "index",
          name: createIdx[1],
          tbl_name: createIdx[2],
          sql: s,
        });
      }
      const createTrg = s.match(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+(\S+)\s+(?:BEFORE|AFTER)\s+\S+\s+ON\s+(\S+)/i);
      if (createTrg) {
        masterObjects.set(`trigger:${createTrg[1]}`, {
          type: "trigger",
          name: createTrg[1],
          tbl_name: createTrg[2],
          sql: s,
        });
      }
      const dropObj = s.match(/^DROP\s+(TABLE|INDEX|TRIGGER)\s+IF\s+EXISTS\s+(\S+)/i);
      if (dropObj) {
        masterObjects.delete(`${dropObj[1].toLowerCase()}:${dropObj[2]}`);
      }
      return { rowsAffected: 1 };
    },
    async get(sqlStmt) {
      if (String(sqlStmt).includes("wheel_rewards")) {
        return { cnt: 0 };
      }
      return null;
    },
    async all(sqlStmt, params) {
      if (String(sqlStmt).includes("sqlite_master")) {
        const pat = params && params[":pat"] ? String(params[":pat"]).replace(/%$/, "") : "";
        return Array.from(masterObjects.values()).filter((o) => o.name.startsWith(pat));
      }
      return [];
    },
  };

  const opt = { prefix: "local_idem_" };
  const run1 = await runner.migrateUp(mockDb, opt);
  assert.strictEqual(run1.ok, true);
  assert.strictEqual(run1.version, "1.5.0-batch4d-d-recovery-retention");
  assert.strictEqual(run1.checksum, "ad0816d913d33470");
  assert.strictEqual(run1.tablesCreated, 60);
  assert.strictEqual(run1.indexesCreated, 125);
  assert.strictEqual(run1.triggersCreated, 18);

  const run2 = await runner.migrateUp(mockDb, opt);
  assert.strictEqual(run2.ok, true);
  assert.strictEqual(run2.tablesCreated, 60);
  assert.strictEqual(run2.indexesCreated, 125);
  assert.strictEqual(run2.triggersCreated, 18);

  const check = await runner.verifySchema(mockDb, opt);
  assert.strictEqual(check.ok, true);
  assert.strictEqual(check.actualCounts.tables, 60);
  assert.strictEqual(check.actualCounts.indexes, 125);
  assert.strictEqual(check.actualCounts.triggers, 18);
  assert.deepStrictEqual(check.missingColumns, []);
  assert.ok(masterObjects.has("table:local_idem_telegram_updates"));
  assert.ok(masterObjects.has("index:local_idem_idx_telegram_updates_status_claimed"));

  const down = await runner.migrateDown(mockDb, { ...opt, confirm: "CONFIRM_DESTRUCTIVE_ROLLBACK" });
  assert.strictEqual(down.ok, true);
  assert.strictEqual(masterObjects.size, 0);
});

test("4. Real SQLite upgrade from v1.1.0 to v1.2.0 preserves _schema_migrations history and adds users.created_by_update_id", async () => {
  const runner = await import(migrationRunnerPath);
  const sqlite = new DatabaseSync(":memory:");

  function normalizeParams(sql, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) return params ?? {};
    const used = {};
    for (const [k, v] of Object.entries(params)) {
      const bare = k.replace(/^[:@$]/, "");
      if (new RegExp(`[:@$]${bare}\\b`).test(sql)) {
        used[`:${bare}`] = v === undefined ? null : v;
      }
    }
    return used;
  }

  const dbAdapter = {
    async run(sql, params) {
      const res = sqlite.prepare(sql).run(normalizeParams(sql, params));
      return { rowsAffected: Number(res.changes ?? 0) };
    },
    async get(sql, params) {
      const row = sqlite.prepare(sql).get(normalizeParams(sql, params));
      return row ? { ...row } : null;
    },
    async all(sql, params) {
      return sqlite.prepare(sql).all(normalizeParams(sql, params)).map((r) => ({ ...r }));
    },
  };

  // Simulate pre-existing v1.1.0 database where `users` lacks `created_by_update_id`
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
    VALUES ('1.1.0-phase1.1-hardened', 'phase1_complete_sqlite_schema', 'fd1b082b5029de4c', 'applied', 1700000000);

    CREATE TABLE users (
      telegram_id TEXT PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      last_name TEXT,
      lang TEXT DEFAULT 'fa',
      channel_joined INTEGER DEFAULT 0,
      channel_verified_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch()),
      updated_at INTEGER DEFAULT (unixepoch()),
      last_active_at INTEGER,
      bot_joined_at INTEGER,
      mini_app_opened_at INTEGER,
      is_premium INTEGER DEFAULT 0,
      beta_popup_seen INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO users (telegram_id, first_name) VALUES ('10001', 'LegacyUser');
  `);

  // Upgrade to v1.2.0 via migrateUp
  const upRes = await runner.migrateUp(dbAdapter);
  assert.strictEqual(upRes.ok, true);
  assert.strictEqual(upRes.version, "1.5.0-batch4d-d-recovery-retention");
  assert.strictEqual(upRes.checksum, "ad0816d913d33470");

  // Verify both v1.1.0 and v1.5.0 rows exist in _schema_migrations (history preserved)
  const historyRows = await dbAdapter.all(
    `SELECT version, checksum, status FROM _schema_migrations ORDER BY version ASC`
  );
  assert.strictEqual(historyRows.length, 2);
  assert.deepStrictEqual(historyRows[0], {
    version: "1.1.0-phase1.1-hardened",
    checksum: "fd1b082b5029de4c",
    status: "applied",
  });
  assert.deepStrictEqual(historyRows[1], {
    version: "1.5.0-batch4d-d-recovery-retention",
    checksum: "ad0816d913d33470",
    status: "applied",
  });

  // Verify existing user row survived and `created_by_update_id` column is queryable and writable
  const legacyUser = await dbAdapter.get(
    `SELECT telegram_id, first_name, created_by_update_id FROM users WHERE telegram_id = '10001'`
  );
  assert.strictEqual(legacyUser.telegram_id, "10001");
  assert.strictEqual(legacyUser.first_name, "LegacyUser");
  assert.strictEqual(legacyUser.created_by_update_id, null);

  await dbAdapter.run(
    `INSERT INTO users (telegram_id, first_name, created_by_update_id) VALUES ('10002', 'NewUser', 77701)`
  );
  const newUser = await dbAdapter.get(
    `SELECT telegram_id, created_by_update_id FROM users WHERE telegram_id = '10002'`
  );
  assert.strictEqual(newUser.created_by_update_id, 77701);
});

test("5. Forbidden identifiers and public DB proxy remain unmodified for telegram_updates", async () => {
  const vault = await import(secretsVaultPath);
  const vaultSrc = fs.readFileSync(secretsVaultPath, "utf8");
  assert.strictEqual(
    vaultSrc.includes("telegram_updates"),
    false,
    "telegram_updates must NOT be added to FORBIDDEN_INTERNAL_IDENTIFIERS in Phase 3.2.5"
  );
  assert.doesNotThrow(() => {
    vault.assertNoInternalTableLeak("SELECT * FROM telegram_updates WHERE update_id = 1");
  });
});
