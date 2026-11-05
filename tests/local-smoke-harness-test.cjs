// tests/local-smoke-harness-test.cjs
const test = require("node:test");
const assert = require("node:assert");
const { DatabaseSync } = require("node:sqlite");
const { LocalSmokeHarness } = require("../tgcloud/lib/local-smoke-test.js");

test("Local Smoke Harness — Comprehensive Suite", async () => {
  const db = new DatabaseSync(":memory:");
  const harness = new LocalSmokeHarness(db);
  await harness.setupTestTables();

  // Test 1: Two simultaneous runs with identical source names
  await harness.createRun("run_A");
  await harness.createRun("run_B");

  await harness.insertSource("run_A", "bitcoin", 100);
  await harness.insertSource("run_B", "bitcoin", 200);

  const logsA = await harness.getLogs("run_A");
  const logsB = await harness.getLogs("run_B");
  assert.strictEqual(logsA.length, 1);
  assert.strictEqual(logsB.length, 1);
  assert.strictEqual(logsA[0].run_id, "run_A");
  assert.strictEqual(logsB[0].run_id, "run_B");

  // Test 2: CHECK and UNIQUE constraints
  await assert.rejects(async () => {
    await harness.insertSource("run_A", "eth", -50); // CHECK constraint violation
  });

  await assert.rejects(async () => {
    await harness.insertSource("run_A", "bitcoin", 50); // UNIQUE(run_id, name) violation
  });

  // Test 3: Two cleanup workers competing for the same run
  const claimedA1 = await harness.claimForCleanup("run_A");
  const claimedA2 = await harness.claimForCleanup("run_A");
  assert.strictEqual(claimedA1, true);
  assert.strictEqual(claimedA2, false); // Second worker loses race

  // Test 4: Crash simulation after stage 1 and successful recovery/retry
  const runC = "run_C";
  await harness.createRun(runC);
  await harness.insertSource(runC, "sol", 500);
  
  await harness.claimForCleanup(runC);
  // Simulate crash during cleanup by performing only stage 1 (logs deleted, sources remain)
  await harness.performStagedCleanup(runC, 1);

  // Retry cleanup from stage 2
  await harness.performStagedCleanup(runC, 2);
  const remainingC = db.prepare(`SELECT COUNT(*) AS cnt FROM _smoke_test_runs WHERE run_id = ?`).get(runC);
  assert.strictEqual(remainingC.cnt, 0);

  // Test 5: Isolation — cleanup of run A never removes run B data
  await harness.claimForCleanup("run_A");
  await harness.performStagedCleanup("run_A", 1);
  await harness.performStagedCleanup("run_A", 2);
  await harness.performStagedCleanup("run_A", 3);

  const remainingB = db.prepare(`SELECT COUNT(*) AS cnt FROM _smoke_test_sources WHERE run_id = ?`).get("run_B");
  assert.strictEqual(remainingB.cnt, 1); // Run B remains fully intact

  // Test 6: Attempted writes by a worker after ownership is lost (Fencing)
  await harness.claimForCleanup("run_B");
  db.prepare(`UPDATE _smoke_test_runs SET status = 'completed' WHERE run_id = ?`).run("run_B");

  await assert.rejects(async () => {
    await harness.insertSource("run_B", "ada", 300);
  }, /FENCING_VIOLATION/);

  await harness.dropTestTables();
});
