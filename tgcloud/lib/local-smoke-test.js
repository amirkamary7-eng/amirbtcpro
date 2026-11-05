// tgcloud/lib/local-smoke-test.js
export class LocalSmokeHarness {
  constructor(db) { this.db = db; }
  setupTestTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _smoke_test_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'running', heartbeat_at INTEGER NOT NULL DEFAULT (unixepoch()), created_at INTEGER NOT NULL DEFAULT (unixepoch()), completed_at INTEGER);
      CREATE TABLE IF NOT EXISTS _smoke_test_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, name TEXT NOT NULL, val INTEGER NOT NULL CHECK (val >= 0), UNIQUE(run_id, name));
      CREATE TABLE IF NOT EXISTS _smoke_test_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, source_id INTEGER NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
      CREATE TRIGGER IF NOT EXISTS _smoke_trg_after_insert AFTER INSERT ON _smoke_test_sources BEGIN INSERT INTO _smoke_test_logs (run_id, source_id, action, created_at) VALUES (NEW.run_id, NEW.id, 'INSERTED', unixepoch()); END;
    `);
  }
  createRun(runId) { return this.db.prepare(`INSERT INTO _smoke_test_runs (run_id, status, heartbeat_at, created_at) VALUES (?, 'running', unixepoch(), unixepoch())`).run(runId); }
  updateHeartbeat(runId) { return this.db.prepare(`UPDATE _smoke_test_runs SET heartbeat_at = unixepoch() WHERE run_id = ? AND status = 'running'`).run(runId).changes > 0; }
  insertSource(runId, name, val) {
    const run = this.db.prepare(`SELECT status FROM _smoke_test_runs WHERE run_id = ?`).get(runId);
    if (!run || run.status !== 'running') throw new Error(`FENCING_VIOLATION: Run "${runId}" is not active`);
    return this.db.prepare(`INSERT INTO _smoke_test_sources (run_id, name, val) VALUES (?, ?, ?)`).run(runId, name, val);
  }
  getLogs(runId) { return this.db.prepare(`SELECT * FROM _smoke_test_logs WHERE run_id = ?`).all(runId); }
  claimForCleanup(runId) { return this.db.prepare(`UPDATE _smoke_test_runs SET status = 'cleaning' WHERE run_id = ? AND status IN ('running', 'completed')`).run(runId).changes > 0; }
  performStagedCleanup(runId, stage = 0) {
    if (stage <= 1) this.db.prepare(`DELETE FROM _smoke_test_logs WHERE run_id = ?`).run(runId);
    if (stage <= 2) this.db.prepare(`DELETE FROM _smoke_test_sources WHERE run_id = ?`).run(runId);
    if (stage <= 3) this.db.prepare(`DELETE FROM _smoke_test_runs WHERE run_id = ?`).run(runId);
  }
  dropTestTables() {
    this.db.exec(`DROP TRIGGER IF EXISTS _smoke_trg_after_insert; DROP TABLE IF EXISTS _smoke_test_logs; DROP TABLE IF EXISTS _smoke_test_sources; DROP TABLE IF EXISTS _smoke_test_runs;`);
  }
}
