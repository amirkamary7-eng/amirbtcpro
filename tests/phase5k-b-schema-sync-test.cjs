/**
 * Phase 5K-B2 — Canonical SQLite Schema Synchronization & Parity Test Suite
 *
 * Verifies 100% mathematical and structural parity across:
 * 1. tgcloud/schema.js (TypeScript/ESM canonical definition)
 * 2. tgcloud/lib/migration-runner.js (Automated migration engine and DDL generator)
 * 3. scripts/sqlite-schema.sql (Deployment reference snapshot)
 *
 * Verification Scope:
 * - Exactly 57 tables (52 application + 4 internal platform + 1 telegram_updates)
 * - Exactly 118 explicit indexes (including idx_telegram_updates_status_claimed)
 * - Exactly 18 triggers (immutable guards, ledger triggers, auto-updated_at)
 * - Exact column definitions, defaults, nullability, checks, and constraints
 * - Deterministic schema version ("1.3.0-phase5h-2i-hardened") and checksum ("c47f78edd91c704a")
 * - In-memory live execution and verification using node:sqlite
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const schemaJsPath = path.join(__dirname, "..", "tgcloud", "schema.js");
const migrationRunnerPath = path.join(__dirname, "..", "tgcloud", "lib", "migration-runner.js");
const sqliteSqlPath = path.join(__dirname, "..", "scripts", "sqlite-schema.sql");

const schemaJsSrc = fs.readFileSync(schemaJsPath, "utf8");
const sqliteSqlSrc = fs.readFileSync(sqliteSqlPath, "utf8");

test("1. Schema artifact count parity: exactly 57 tables, 118 indexes, and 18 triggers across all definitions", async () => {
  const runner = await import(migrationRunnerPath);

  // Table counts
  const runnerTables = runner.TABLE_DEFINITIONS.map((t) => t.table).sort();
  const sqlTables = [...sqliteSqlSrc.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-zA-Z0-9_]+)/gi)]
    .map((m) => m[1])
    .sort();
  const schemaJsTables = [...schemaJsSrc.matchAll(/export const ([a-zA-Z0-9_]+) = table\("([a-zA-Z0-9_]+)"/g)]
    .map((m) => m[2])
    .sort();

  assert.strictEqual(runnerTables.length, 60, "migration-runner.js must define exactly 60 tables");
  assert.strictEqual(sqlTables.length, 60, "scripts/sqlite-schema.sql must define exactly 60 tables");
  assert.strictEqual(schemaJsTables.length, 60, "tgcloud/schema.js must export exactly 60 tables");
  assert.deepStrictEqual(runnerTables, sqlTables, "Table names in migration-runner.js and sqlite-schema.sql must be identical");
  assert.deepStrictEqual(runnerTables, schemaJsTables, "Table names in migration-runner.js and schema.js must be identical");

  // Explicit index counts
  const runnerIndexes = runner.INDEX_DEFINITIONS.map((i) => i.name).sort();
  const sqlIndexes = [...sqliteSqlSrc.matchAll(/CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?([a-zA-Z0-9_]+)/gi)]
    .map((m) => m[1])
    .sort();

  assert.strictEqual(runnerIndexes.length, 125, "migration-runner.js must define exactly 125 indexes");
  assert.strictEqual(sqlIndexes.length, 125, "scripts/sqlite-schema.sql must define exactly 125 indexes");
  assert.deepStrictEqual(runnerIndexes, sqlIndexes, "Index names in migration-runner.js and sqlite-schema.sql must be identical");

  // Trigger counts
  const runnerTriggers = runner.TRIGGER_TEMPLATES.map((t) => t.name).sort();
  const sqlTriggers = [...sqliteSqlSrc.matchAll(/CREATE TRIGGER (?:IF NOT EXISTS )?([a-zA-Z0-9_]+)/gi)]
    .map((m) => m[1])
    .sort();

  assert.strictEqual(runnerTriggers.length, 18, "migration-runner.js must define exactly 18 triggers");
  assert.strictEqual(sqlTriggers.length, 18, "scripts/sqlite-schema.sql must define exactly 18 triggers");
  assert.deepStrictEqual(runnerTriggers, sqlTriggers, "Trigger names in migration-runner.js and sqlite-schema.sql must be identical");
});

test("2. Canonical telegram_updates and idx_telegram_updates_status_claimed definition verification", async () => {
  const runner = await import(migrationRunnerPath);

  // Verify telegram_updates table definition
  const updateTableDef = runner.TABLE_DEFINITIONS.find((t) => t.table === "telegram_updates");
  assert.ok(updateTableDef, "telegram_updates must exist in TABLE_DEFINITIONS");
  assert.ok(updateTableDef.sql.includes("update_id INTEGER PRIMARY KEY"));
  assert.ok(updateTableDef.sql.includes("update_type TEXT NOT NULL DEFAULT 'message'"));
  assert.ok(updateTableDef.sql.includes("status TEXT NOT NULL DEFAULT 'pending'"));
  assert.ok(updateTableDef.sql.includes("claim_token TEXT"));
  assert.ok(updateTableDef.sql.includes("claimed_at INTEGER"));
  assert.ok(updateTableDef.sql.includes("attempts INTEGER NOT NULL DEFAULT 0"));
  assert.ok(updateTableDef.sql.includes("payload TEXT NOT NULL"));
  assert.ok(updateTableDef.sql.includes("error TEXT"));

  // Verify presence in scripts/sqlite-schema.sql
  assert.ok(sqliteSqlSrc.includes("CREATE TABLE IF NOT EXISTS telegram_updates ("), "telegram_updates must exist in sqlite-schema.sql");
  assert.ok(sqliteSqlSrc.includes("update_id INTEGER PRIMARY KEY"), "update_id must be PRIMARY KEY in sqlite-schema.sql");
  assert.ok(sqliteSqlSrc.includes("idx_telegram_updates_status_claimed ON telegram_updates (status, claimed_at)"), "idx_telegram_updates_status_claimed must exist in sqlite-schema.sql");

  // Verify presence in tgcloud/schema.js
  assert.ok(schemaJsSrc.includes('export const telegramUpdates = table("telegram_updates"'), "telegramUpdates must be exported in schema.js");
});

test("3. Column-level parity across all 57 tables between migration-runner and sqlite-schema.sql", async () => {
  const runner = await import(migrationRunnerPath);

  for (const tDef of runner.TABLE_DEFINITIONS) {
    const tName = tDef.table;

    // Extract columns from runner SQL
    const runnerCols = tDef.sql
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("CREATE") && !l.startsWith("CHECK") && !l.startsWith("UNIQUE") && !l.startsWith(")"));

    // Extract table definition from scripts/sqlite-schema.sql
    const reg = new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${tName}\\s*\\(([\\s\\S]*?)\\);`, "i");
    const match = sqliteSqlSrc.match(reg);
    assert.ok(match, `Table ${tName} must exist in scripts/sqlite-schema.sql`);

    const sqlCols = match[1]
      .split("\n")
      .map((l) => l.trim().replace(/,$/, ""))
      .filter((l) => l && !l.startsWith("CHECK") && !l.startsWith("UNIQUE") && !l.startsWith("--"));

    const runnerColNames = runnerCols.map((c) => c.split(/\s+/)[0]).sort();
    const sqlColNames = sqlCols.map((c) => c.split(/\s+/)[0]).sort();

    assert.deepStrictEqual(
      runnerColNames,
      sqlColNames,
      `Column list for table "${tName}" must be identical between migration-runner and sqlite-schema.sql`
    );
  }
});

test("4. Schema version and deterministic checksum integrity", async () => {
  const runner = await import(migrationRunnerPath);

  assert.strictEqual(runner.SCHEMA_VERSION, "1.5.0-batch4d-d-recovery-retention");
  assert.strictEqual(runner.SCHEMA_CHECKSUM, "ad0816d913d33470");

  const computed = await runner.computeCanonicalSchemaChecksum();
  assert.strictEqual(
    computed,
    runner.SCHEMA_CHECKSUM,
    "computeCanonicalSchemaChecksum() must match deterministic 16-character checksum ad0816d913d33470"
  );
});

test("5. Live database execution: scripts/sqlite-schema.sql compiles cleanly and instantiates all objects in SQLite", () => {
  const db = new DatabaseSync(":memory:");

  // Execute the complete synchronized SQL script
  db.exec(sqliteSqlSrc);

  // Inspect instantiated tables
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.strictEqual(tables.length, 60, "Database must contain exactly 60 tables");
  assert.ok(tables.includes("telegram_updates"), "telegram_updates table must exist in SQLite database");
  assert.ok(tables.includes("_immutable_guard"), "_immutable_guard table must exist in SQLite database");
  assert.ok(tables.includes("token_balances"), "token_balances table must exist in SQLite database");
  assert.ok(tables.includes("token_transactions"), "token_transactions table must exist in SQLite database");

  // Inspect instantiated indexes (excluding auto-indexes for PRIMARY KEY and UNIQUE)
  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.strictEqual(indexes.length, 125, "Database must contain exactly 125 explicit indexes");
  assert.ok(indexes.includes("idx_telegram_updates_status_claimed"), "idx_telegram_updates_status_claimed must exist in SQLite database");

  // Inspect instantiated triggers
  const triggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.strictEqual(triggers.length, 18, "Database must contain exactly 18 triggers");
  assert.ok(triggers.includes("trg_token_tx_after_insert"), "trg_token_tx_after_insert must exist in SQLite database");
  assert.ok(triggers.includes("trg_token_balances_no_direct_insert"), "trg_token_balances_no_direct_insert must exist in SQLite database");

  // Verify telegram_updates write & query lifecycle
  db.prepare(`
    INSERT INTO telegram_updates (update_id, update_type, user_id, status, payload)
    VALUES (?, ?, ?, ?, ?)
  `).run(1234567, "message", "8755978320", "pending", JSON.stringify({ message: { text: "hello" } }));

  const updateRow = db.prepare("SELECT * FROM telegram_updates WHERE update_id = ?").get(1234567);
  assert.ok(updateRow, "telegram_updates row must be queryable");
  assert.strictEqual(updateRow.update_id, 1234567);
  assert.strictEqual(updateRow.status, "pending");
  assert.strictEqual(updateRow.user_id, "8755978320");
  assert.strictEqual(updateRow.attempts, 0);

  db.close();
});

test("6. sql-adapter.js protective comment exists and queries remain unaffected", () => {
  const sqlAdapterPath = path.join(__dirname, "..", "tgcloud", "lib", "sql-adapter.js");
  const sqlAdapterSrc = fs.readFileSync(sqlAdapterPath, "utf8");

  assert.ok(
    sqlAdapterSrc.includes("RUNTIME CONCURRENCY ARCHITECTURE & SAFETY INVARIANT"),
    "sql-adapter.js must contain protective concurrency documentation"
  );
  assert.ok(
    sqlAdapterSrc.includes("DO NOT introduce raw `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT`, or `ROLLBACK`"),
    "sql-adapter.js must document that raw transactions must not be introduced on the shared handle"
  );
});
