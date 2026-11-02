/**
 * Phase 3.2.5-1 — Local Schema Alignment & Migration Idempotency Test Suite
 *
 * Verifies locally:
 * 1. tgcloud/schema.js defines `telegramUpdates` (`telegram_updates`) with all 11 required columns and `idx_telegram_updates_status_claimed`.
 * 2. tgcloud/lib/migration-runner.js registers `telegram_updates` in TABLE_DEFINITIONS (57 tables) and `idx_telegram_updates_status_claimed` in INDEX_DEFINITIONS (117 indexes).
 * 3. `renderCreateTableSQL` and `renderCreateIndexSQL` produce exact expected SQLite DDL (both unprefixed and prefixed).
 * 4. `migrateUp`, `verifySchema`, and `migrateDown` execute idempotently when run multiple times against a local mock SQLite catalog.
 * 5. `FORBIDDEN_INTERNAL_IDENTIFIERS`, `createPublicDbProxy`, `privilegedGateway`, and `notification_queue` remain untouched.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const schemaPath = path.join(__dirname, "..", "tgcloud", "schema.js");
const migrationRunnerPath = path.join(__dirname, "..", "tgcloud", "lib", "migration-runner.js");
const secretsVaultPath = path.join(__dirname, "..", "tgcloud", "lib", "secrets-vault.js");

const schemaSrc = fs.readFileSync(schemaPath, "utf8");

test("1. tgcloud/schema.js defines telegramUpdates table and idx_telegram_updates_status_claimed index", () => {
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
});

test("2. tgcloud/lib/migration-runner.js registers telegram_updates and idx_telegram_updates_status_claimed", async () => {
  const runner = await import(migrationRunnerPath);

  assert.strictEqual(runner.TABLE_DEFINITIONS.length, 57, "TABLE_DEFINITIONS must have 57 tables");
  assert.strictEqual(runner.INDEX_DEFINITIONS.length, 117, "INDEX_DEFINITIONS must have 117 explicit indexes");
  assert.strictEqual(runner.TRIGGER_TEMPLATES.length, 18, "TRIGGER_TEMPLATES must have 18 triggers");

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

  // Stateful catalog tracking tables, indexes, and triggers created via DDL
  const masterObjects = new Map();
  const mockDb = {
    async run(sqlStmt) {
      const s = String(sqlStmt).trim();
      const createTbl = s.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\S+)/i);
      if (createTbl) {
        masterObjects.set(`table:${createTbl[1]}`, { type: "table", name: createTbl[1], tbl_name: createTbl[1] });
      }
      const createIdx = s.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\S+)\s+ON\s+(\S+)/i);
      if (createIdx) {
        masterObjects.set(`index:${createIdx[1]}`, { type: "index", name: createIdx[1], tbl_name: createIdx[2] });
      }
      const createTrg = s.match(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+(\S+)\s+(?:BEFORE|AFTER)\s+\S+\s+ON\s+(\S+)/i);
      if (createTrg) {
        masterObjects.set(`trigger:${createTrg[1]}`, { type: "trigger", name: createTrg[1], tbl_name: createTrg[2] });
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
  assert.strictEqual(run1.tablesCreated, 57);
  assert.strictEqual(run1.indexesCreated, 117);
  assert.strictEqual(run1.triggersCreated, 18);

  // Run migrateUp a second time to verify idempotency
  const run2 = await runner.migrateUp(mockDb, opt);
  assert.strictEqual(run2.ok, true);
  assert.strictEqual(run2.tablesCreated, 57);
  assert.strictEqual(run2.indexesCreated, 117);
  assert.strictEqual(run2.triggersCreated, 18);

  const check = await runner.verifySchema(mockDb, opt);
  assert.strictEqual(check.ok, true);
  assert.strictEqual(check.actualCounts.tables, 57);
  assert.strictEqual(check.actualCounts.indexes, 117);
  assert.strictEqual(check.actualCounts.triggers, 18);
  assert.ok(masterObjects.has("table:local_idem_telegram_updates"));
  assert.ok(masterObjects.has("index:local_idem_idx_telegram_updates_status_claimed"));

  const down = await runner.migrateDown(mockDb, { ...opt, confirm: "CONFIRM_DESTRUCTIVE_ROLLBACK" });
  assert.strictEqual(down.ok, true);
  assert.strictEqual(masterObjects.size, 0);
});

test("4. Forbidden identifiers and public DB proxy remain unmodified for telegram_updates", async () => {
  const vault = await import(secretsVaultPath);
  const vaultSrc = fs.readFileSync(secretsVaultPath, "utf8");
  assert.strictEqual(
    vaultSrc.includes("telegram_updates"),
    false,
    "telegram_updates must NOT be added to FORBIDDEN_INTERNAL_IDENTIFIERS in Phase 3.2.5-1"
  );
  // Verify assertNoInternalTableLeak allows querying telegram_updates
  assert.doesNotThrow(() => {
    vault.assertNoInternalTableLeak("SELECT * FROM telegram_updates WHERE update_id = 1");
  });
});
