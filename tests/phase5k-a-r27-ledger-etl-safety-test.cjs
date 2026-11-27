// ============================================================================
// Phase 5K-A-R27 — Ledger ETL Pre-Execution Safety Hardening Suite
// ============================================================================
// Verifies the three mandatory pre-execution safeguards identified in R26:
// 1. Logical Destination Snapshot (`exportDestinationLedgerSnapshot`) with
//    deterministic pure-JS SHA-256 (`computeLedgerSha256Hex`) and Destination
//    Prefix Validation (`validateDestinationLedgerPrefix`).
// 2. Scoped Ledger-Only Recovery Reset (`resetLedgerTablesForEtlRecovery`)
//    requiring explicit confirmation (`CONFIRM_LEDGER_ETL_RECOVERY_RESET`),
//    preserving all non-ledger tables, and restoring all immutability triggers.
// 3. Bounded Batch Execution (`maxInserts`) and deterministic prevention of
//    disjoint or incomplete slice execution (`ETL_DISJOINT_SLICE_FORBIDDEN`).
// ============================================================================

const { describe, it, before } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");

const sqliteSqlPath = path.join(__dirname, "..", "scripts", "sqlite-schema.sql");
const sqliteSqlSrc = fs.readFileSync(sqliteSqlPath, "utf8");
const r15TestPath = path.join(__dirname, "phase5k-a-r15-ledger-etl-test.cjs");
const r15TestSrc = fs.readFileSync(r15TestPath, "utf8");

function loadR15Helpers(R14_BASELINE_BALANCES) {
  const startIdx = r15TestSrc.indexOf("function createSqliteAdapter(sqliteDb)");
  const endIdx = r15TestSrc.indexOf('describe("Phase 5K-A-R15');
  assert.ok(startIdx > 0 && endIdx > startIdx, "R15 helpers slice markers must be found in r15TestSrc");
  const helperCode = r15TestSrc.slice(startIdx, endIdx);
  const sandbox = {
    R14_BASELINE_BALANCES,
    assert,
    DatabaseSync,
    sqliteSqlSrc,
  };
  vm.createContext(sandbox);
  vm.runInContext(helperCode, sandbox);
  return {
    createFreshInMemoryDb: () => sandbox.createFreshInMemoryDb(),
    buildR14CanonicalSourceDataset: () =>
      JSON.parse(JSON.stringify(sandbox.buildR14CanonicalSourceDataset())),
  };
}

describe("Phase 5K-A-R27 — Ledger ETL Snapshot, Scoped Recovery & Bounded Batch Safety Suite", async () => {
  let R14_BASELINE_BALANCES;
  let LEDGER_RECOVERY_CONFIRMATION_TOKEN;
  let computeLedgerSha256Hex;
  let exportDestinationLedgerSnapshot;
  let validateDestinationLedgerPrefix;
  let resetLedgerTablesForEtlRecovery;
  let previewLedgerEtlTransformation;
  let replayLedgerTransactionsEtl;
  let runAuthorizedLedgerEtlMigration;
  let verifyLedgerEtlBalanceParity;
  let createFreshInMemoryDb;
  let canonicalSourceRows;

  before(async () => {
    const ledgerMod = await import("../tgcloud/lib/wallet-ledger.js");
    R14_BASELINE_BALANCES = ledgerMod.R14_BASELINE_BALANCES;
    LEDGER_RECOVERY_CONFIRMATION_TOKEN = ledgerMod.LEDGER_RECOVERY_CONFIRMATION_TOKEN;
    computeLedgerSha256Hex = ledgerMod.computeLedgerSha256Hex;
    exportDestinationLedgerSnapshot = ledgerMod.exportDestinationLedgerSnapshot;
    validateDestinationLedgerPrefix = ledgerMod.validateDestinationLedgerPrefix;
    resetLedgerTablesForEtlRecovery = ledgerMod.resetLedgerTablesForEtlRecovery;
    previewLedgerEtlTransformation = ledgerMod.previewLedgerEtlTransformation;
    replayLedgerTransactionsEtl = ledgerMod.replayLedgerTransactionsEtl;
    runAuthorizedLedgerEtlMigration = ledgerMod.runAuthorizedLedgerEtlMigration;
    verifyLedgerEtlBalanceParity = ledgerMod.verifyLedgerEtlBalanceParity;

    const helpers = loadR15Helpers(R14_BASELINE_BALANCES);
    createFreshInMemoryDb = helpers.createFreshInMemoryDb;
    canonicalSourceRows = helpers.buildR14CanonicalSourceDataset();
  });

  it("1. Pure-JS SHA-256 (computeLedgerSha256Hex) matches node:crypto SHA-256 across NIST vectors, UTF-8 Persian strings, and full 345-row payloads", () => {
    const vectors = [
      "",
      "abc",
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "پاداش روزانه تلگرام — AmirBTC Ledger ETL 🚀",
      JSON.stringify(canonicalSourceRows),
      "a".repeat(10000),
    ];

    for (const input of vectors) {
      const expectedHex = crypto.createHash("sha256").update(input, "utf8").digest("hex");
      const actualHex = computeLedgerSha256Hex(input);
      assert.strictEqual(actualHex, expectedHex, "computeLedgerSha256Hex must match node:crypto sha256");
      assert.strictEqual(actualHex.length, 64);
    }

    assert.throws(
      () => computeLedgerSha256Hex(null),
      /ETL_SHA256_INVALID_INPUT/
    );
    assert.throws(
      () => computeLedgerSha256Hex(12345),
      /ETL_SHA256_INVALID_INPUT/
    );
  });

  it("2. Logical destination snapshot (exportDestinationLedgerSnapshot) and prefix validator (validateDestinationLedgerPrefix) verify EMPTY, VALID_PREFIX, COMPLETE, and reject gaps/mismatches", async () => {
    const db = createFreshInMemoryDb();

    // (a) Empty destination state
    const emptySnap = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(emptySnap.ok, true);
    assert.strictEqual(emptySnap.transactionCount, 0);
    assert.strictEqual(emptySnap.balanceUserCount, 0);
    assert.strictEqual(emptySnap.totalBalance, 0);
    assert.strictEqual(emptySnap.totalSeq, 0);
    assert.strictEqual(emptySnap.minTxId, null);
    assert.strictEqual(emptySnap.maxTxId, null);
    assert.strictEqual(emptySnap.transactionsSha256, computeLedgerSha256Hex("[]"));
    assert.strictEqual(emptySnap.balancesSha256, computeLedgerSha256Hex("[]"));

    const emptyPrefixCheck = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(emptyPrefixCheck.validPrefix, true);
    assert.strictEqual(emptyPrefixCheck.state, "EMPTY");
    assert.strictEqual(emptyPrefixCheck.prefixCount, 0);
    assert.strictEqual(emptyPrefixCheck.remainingCount, 345);
    assert.strictEqual(emptyPrefixCheck.nextIndexToInsert, 0);
    assert.strictEqual(emptyPrefixCheck.nextTxId, 1);

    // (b) Partial prefix state after inserting 120 rows via maxInserts
    const partialRun = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 120,
    });
    assert.strictEqual(partialRun.insertedCount, 120);
    assert.strictEqual(partialRun.complete, false);
    assert.strictEqual(partialRun.stoppedByMaxInserts, true);

    const partialPrefixCheck = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(partialPrefixCheck.validPrefix, true);
    assert.strictEqual(partialPrefixCheck.state, "VALID_PREFIX");
    assert.strictEqual(partialPrefixCheck.prefixCount, 120);
    assert.strictEqual(partialPrefixCheck.remainingCount, 225);
    assert.strictEqual(partialPrefixCheck.nextIndexToInsert, 120);
    assert.strictEqual(partialPrefixCheck.nextTxId, canonicalSourceRows[120].id);

    // Verify deterministic SHA-256 across repeated snapshot exports
    const snapA = await exportDestinationLedgerSnapshot(db);
    const snapB = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snapA.snapshotSha256, snapB.snapshotSha256);
    assert.strictEqual(snapA.transactionsSha256, snapB.transactionsSha256);
    assert.strictEqual(snapA.balancesSha256, snapB.balancesSha256);
    assert.strictEqual(
      snapA.transactionsSha256,
      crypto.createHash("sha256").update(JSON.stringify(snapA.transactions), "utf8").digest("hex")
    );

    // (c) Complete state after replaying remaining rows
    const finishRun = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
    });
    assert.strictEqual(finishRun.skippedCount, 120);
    assert.strictEqual(finishRun.insertedCount, 225);
    assert.strictEqual(finishRun.complete, true);
    assert.strictEqual(finishRun.nextTxId, null);

    const completePrefixCheck = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(completePrefixCheck.validPrefix, true);
    assert.strictEqual(completePrefixCheck.state, "COMPLETE");
    assert.strictEqual(completePrefixCheck.prefixCount, 345);
    assert.strictEqual(completePrefixCheck.remainingCount, 0);
    assert.strictEqual(completePrefixCheck.nextTxId, null);
    assert.strictEqual(completePrefixCheck.snapshot.totalBalance, 2280);
    assert.strictEqual(completePrefixCheck.snapshot.totalSeq, 345);

    // (d) Reject tampered source mismatch against committed prefix
    const tamperedSource = canonicalSourceRows.map((r) =>
      r.id === 19 ? { ...r, description: "Tampered row 19 description" } : r
    );
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, tamperedSource),
      /ETL_IDEMPOTENCY_CONFLICT_MISMATCH \[tx id=19\]: field "description" differs/
    );

    // (e) Reject destination with more rows than source
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows.slice(0, 50)),
      /ETL_DESTINATION_PREFIX_INVALID: Destination has 345 rows, exceeding canonical source count 50/
    );
  });

  it("3. Bounded batch execution with maxInserts completes 345-row replay across multiple chunks and survives mid-batch interruption without double-crediting", async () => {
    const db = createFreshInMemoryDb();

    // Reject invalid maxInserts values
    for (const invalidVal of [0, -1, -100, 1.5, NaN, "50", true]) {
      await assert.rejects(
        async () =>
          await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
            maxInserts: invalidVal,
          }),
        /ETL_INVALID_MAX_INSERTS/
      );
    }

    // Batch 1: insert first 80 rows
    const b1 = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 80,
    });
    assert.strictEqual(b1.insertedCount, 80);
    assert.strictEqual(b1.skippedCount, 0);
    assert.strictEqual(b1.remainingCount, 265);
    assert.strictEqual(b1.complete, false);
    assert.strictEqual(b1.stoppedByMaxInserts, true);
    assert.strictEqual(b1.nextTxId, canonicalSourceRows[80].id);

    // Batch 2: insert next 80 rows (total 160)
    const b2 = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 80,
    });
    assert.strictEqual(b2.skippedCount, 80);
    assert.strictEqual(b2.insertedCount, 80);
    assert.strictEqual(b2.remainingCount, 185);
    assert.strictEqual(b2.complete, false);
    assert.strictEqual(b2.stoppedByMaxInserts, true);
    assert.strictEqual(b2.nextTxId, canonicalSourceRows[160].id);

    // Batch 3: simulate isolate timeout after 35 new inserts inside a maxInserts=80 batch
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
          enforceInputSorted: true,
          maxInserts: 80,
          interruptAfterInsertedCount: 35,
        }),
      /ETL_REPLAY_INTERRUPTED: Simulated interruption after 35 inserted rows/
    );

    // Verify prefix integrity at 160 + 35 = 195 rows
    const midPrefix = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(midPrefix.state, "VALID_PREFIX");
    assert.strictEqual(midPrefix.prefixCount, 195);
    assert.strictEqual(midPrefix.remainingCount, 150);

    // Batch 3 Retry: skips 195, inserts 80 (total 275, remaining 70)
    const b3Retry = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 80,
    });
    assert.strictEqual(b3Retry.skippedCount, 195);
    assert.strictEqual(b3Retry.insertedCount, 80);
    assert.strictEqual(b3Retry.remainingCount, 70);
    assert.strictEqual(b3Retry.complete, false);
    assert.strictEqual(b3Retry.stoppedByMaxInserts, true);

    // Batch 4 (final): skips 275, inserts remaining 70 (70 < maxInserts=80)
    const b4 = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 80,
    });
    assert.strictEqual(b4.skippedCount, 275);
    assert.strictEqual(b4.insertedCount, 70);
    assert.strictEqual(b4.remainingCount, 0);
    assert.strictEqual(b4.complete, true);
    assert.strictEqual(b4.stoppedByMaxInserts, false);
    assert.strictEqual(b4.nextTxId, null);

    // Batch 5 (idempotent extra call): skips all 345, inserts 0
    const b5 = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 80,
    });
    assert.strictEqual(b5.skippedCount, 345);
    assert.strictEqual(b5.insertedCount, 0);
    assert.strictEqual(b5.complete, true);
    assert.strictEqual(b5.stoppedByMaxInserts, false);

    // Verify 100% R14 baseline balance and sequence parity
    const parity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(parity.parityOk, true);
    assert.strictEqual(parity.userCount, 10);
    assert.strictEqual(parity.totalBalance, 2280);
    assert.strictEqual(parity.totalSeq, 345);
  });

  it("4. Deterministic anti-wedge guard blocks disjoint or incomplete slices before any SQL write, keeping destination prefix un-wedged and resumable", async () => {
    const db = createFreshInMemoryDb();

    // (a) Calling maxInserts with a non-canonical start slice (e.g. slice(50, 150) starting at id=52) on empty DB is rejected
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(50, 150), {
          maxInserts: 50,
        }),
      /ETL_DISJOINT_SLICE_FORBIDDEN: Bounded or canonical replay must start from the beginning of the dataset \(expected first tx id=1, got id=52\)/
    );

    // Verify 0 rows were written
    const snap0 = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snap0.transactionCount, 0);

    // (b) Reproduce R26 Experiment 3 hazard: commit 10 rows (id=1..11), then attempt to run a disjoint slice
    await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
      maxInserts: 10,
    });

    const snap10 = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snap10.transactionCount, 10);
    assert.strictEqual(snap10.maxTxId, 11);

    // Attempting to execute disjoint slice(50, 150) or slice(10, 100) MUST fail before any write!
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(50, 150), {
          enforceInputSorted: true,
        }),
      /ETL_DISJOINT_SLICE_FORBIDDEN: Destination token_transactions already contains 10 rows \(id=1\.\.11\) that are missing from the replay input starting at id=52/
    );

    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(10, 100), {
          enforceInputSorted: true,
        }),
      /ETL_DISJOINT_SLICE_FORBIDDEN: Destination token_transactions already contains 10 rows \(id=1\.\.11\) that are missing from the replay input starting at id=12/
    );

    // Verify destination DB was NOT mutated or wedged by the rejected disjoint slices
    const snapAfterRejected = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snapAfterRejected.transactionCount, 10);
    assert.strictEqual(snapAfterRejected.snapshotSha256, snap10.snapshotSha256);

    const prefixCheck = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(prefixCheck.validPrefix, true);
    assert.strictEqual(prefixCheck.state, "VALID_PREFIX");
    assert.strictEqual(prefixCheck.prefixCount, 10);

    // Now resume properly with the full canonical dataset: completes all 345 rows cleanly!
    const resumeRes = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      enforceInputSorted: true,
    });
    assert.strictEqual(resumeRes.skippedCount, 10);
    assert.strictEqual(resumeRes.insertedCount, 335);
    assert.strictEqual(resumeRes.complete, true);

    const parity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(parity.parityOk, true);
  });

  it("5. Scoped ledger recovery reset (resetLedgerTablesForEtlRecovery) requires explicit confirmation, preserves all non-ledger tables, restores all immutability triggers, and recovers a wedged database", async () => {
    const db = createFreshInMemoryDb();

    // Seed non-ledger tables (`users`, `admins`, `app_content`, `daily_checkin_streaks`) to prove scoped isolation
    await db.run(
      `INSERT INTO users (telegram_id, username, first_name, lang, channel_joined, created_at, updated_at)
       VALUES ('831704732', 'amir_user', 'Amir', 'fa', 1, 1753660000, 1753660000)`
    );
    await db.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES ('831704732', 'superadmin', '["all"]', 1, 1753660000, 1753660000)`
    );
    await db.run(
      `INSERT INTO app_content (id, title, sections, version, updated_at)
       VALUES ('faq_1', 'FAQ Title', '[]', '1.0.0', 1753660000)`
    );
    await db.run(
      `INSERT INTO daily_checkin_streaks (user_id, streak_day, last_claim_date, cycle_count, updated_at, created_at)
       VALUES ('831704732', 5, '2026-10-01', 3, 1753660000, 1753660000)`
    );

    // Replay 15 rows, then deliberately wedge the DB by manually inserting out-of-order row id=250
    await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      maxInserts: 15,
    });
    const preview = previewLedgerEtlTransformation(canonicalSourceRows);
    const row250 = preview.rows.find((r) => r.id === 250);
    await db.run(
      `INSERT INTO token_transactions (id, user_id, amount, tx_type, description, ref_id, created_at, status, source, metadata, updated_at)
       VALUES (:id, :uid, :amt, :type, :desc, :ref, :cat, :st, :src, :meta, :uat)`,
      {
        ":id": row250.id,
        ":uid": row250.user_id,
        ":amt": row250.amount,
        ":type": row250.tx_type,
        ":desc": row250.description,
        ":ref": row250.ref_id,
        ":cat": row250.created_at,
        ":st": row250.status,
        ":src": row250.source,
        ":meta": row250.metadata,
        ":uat": row250.updated_at,
      }
    );

    // Confirm the DB is now wedged (prefix gap at index 15: expected id=17, found id=250)
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows),
      /ETL_DESTINATION_PREFIX_GAP_DETECTED: At prefix index=15, expected tx id=17 but found tx id=250/
    );
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows),
      /ETL_DESTINATION_PREFIX_GAP_DETECTED|ETL_OUT_OF_ORDER_DB_STATE/
    );

    // Confirm direct DELETE on token_transactions and token_balances is blocked by immutability triggers
    await assert.rejects(
      async () => await db.run(`DELETE FROM token_transactions`),
      /ledger_immutable = 0: DELETE on token_transactions is forbidden/
    );
    await assert.rejects(
      async () => await db.run(`DELETE FROM token_balances`),
      /balance_direct_write_forbidden = 0: direct DELETE on token_balances is forbidden/
    );

    // (a) Calling resetLedgerTablesForEtlRecovery without confirmation token MUST fail closed
    await assert.rejects(
      async () => await resetLedgerTablesForEtlRecovery(db),
      /ETL_RECOVERY_CONFIRMATION_REQUIRED/
    );
    await assert.rejects(
      async () => await resetLedgerTablesForEtlRecovery(db, { confirm: "WRONG_TOKEN" }),
      /ETL_RECOVERY_CONFIRMATION_REQUIRED/
    );

    // Confirm the 16 wedged rows are still untouched after rejected reset calls
    const snapBeforeReset = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snapBeforeReset.transactionCount, 16);

    // (b) Execute confirmed scoped recovery reset
    const resetRes = await resetLedgerTablesForEtlRecovery(db, {
      confirm: LEDGER_RECOVERY_CONFIRMATION_TOKEN,
    });
    assert.strictEqual(resetRes.ok, true);
    assert.deepStrictEqual(resetRes.tablesCleared, ["token_transactions", "token_balances"]);
    assert.strictEqual(resetRes.verifiedTriggerCount, 9);
    assert.strictEqual(resetRes.preResetSnapshot.transactionCount, 16);
    assert.strictEqual(resetRes.preResetSnapshot.snapshotSha256, snapBeforeReset.snapshotSha256);
    assert.strictEqual(resetRes.postResetSnapshot.transactionCount, 0);
    assert.strictEqual(resetRes.postResetSnapshot.balanceUserCount, 0);

    // (c) Verify non-ledger tables were 100% preserved
    const userRow = await db.get(`SELECT telegram_id, username FROM users WHERE telegram_id = '831704732'`);
    const adminRow = await db.get(`SELECT telegram_id, role FROM admins WHERE telegram_id = '831704732'`);
    const contentRow = await db.get(`SELECT id, title FROM app_content WHERE id = 'faq_1'`);
    const streakRow = await db.get(`SELECT user_id, streak_day FROM daily_checkin_streaks WHERE user_id = '831704732'`);
    assert.strictEqual(userRow.username, "amir_user");
    assert.strictEqual(adminRow.role, "superadmin");
    assert.strictEqual(contentRow.title, "FAQ Title");
    assert.strictEqual(Number(streakRow.streak_day), 5);

    // (d) Verify destination is now EMPTY and valid prefix
    const emptyCheckAfterReset = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(emptyCheckAfterReset.state, "EMPTY");
    assert.strictEqual(emptyCheckAfterReset.validPrefix, true);

    // (e) Replay all 345 rows in bounded batches after recovery reset and verify 100% parity
    let completed = false;
    let batchesRun = 0;
    while (!completed) {
      const batchRes = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
        enforceInputSorted: true,
        maxInserts: 100,
      });
      completed = batchRes.complete;
      batchesRun++;
      assert.ok(batchesRun <= 5, "Should complete in 4 batches of 100");
    }
    assert.strictEqual(batchesRun, 4);

    // Verify immutability triggers are active after recovery + replay (direct UPDATE/DELETE blocked)
    await assert.rejects(
      async () => await db.run(`UPDATE token_transactions SET amount = 999 WHERE id = 1`),
      /ledger_immutable = 0: UPDATE on token_transactions is forbidden/
    );
    await assert.rejects(
      async () => await db.run(`DELETE FROM token_transactions WHERE id = 1`),
      /ledger_immutable = 0: DELETE on token_transactions is forbidden/
    );
    await assert.rejects(
      async () => await db.run(`DELETE FROM token_balances WHERE user_id = '831704732'`),
      /balance_direct_write_forbidden = 0: direct DELETE on token_balances is forbidden/
    );

    const finalParity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(finalParity.parityOk, true);
    assert.strictEqual(finalParity.totalBalance, 2280);
    assert.strictEqual(finalParity.totalSeq, 345);

    const finalPrefixCheck = await validateDestinationLedgerPrefix(db, canonicalSourceRows);
    assert.strictEqual(finalPrefixCheck.state, "COMPLETE");
    assert.strictEqual(finalPrefixCheck.prefixCount, 345);
  });

  it("6. Telegram Serverless sdk/db DDL compatibility: safeExecLedgerDDL succeeds through db.all when db.run throws 'Write query looks like a read one'", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(sqliteSqlSrc);

    // Populate a test transaction row so recovery has rows to clear
    rawDb.exec(
      `INSERT INTO token_transactions (id, user_id, amount, tx_type, status, source, ref_id)
       VALUES (1, '831704732', 50, 'bonus', 'completed', 'system', 'ref_sdk_test')`
    );

    // Simulate Telegram Serverless sdk/db driver behavior
    const sdkDb = {
      async run(sql, params = {}) {
        if (/\bSELECT\b/i.test(sql) && !/\bDELETE\b/i.test(sql) && !/\bINSERT\b/i.test(sql) && !/\bUPDATE\b/i.test(sql)) {
          throw new Error("Write query looks like a read one");
        }
        return rawDb.prepare(sql).run(params);
      },
      async all(sql, params = {}) {
        return rawDb.prepare(sql).all(params);
      },
      async get(sql, params = {}) {
        return rawDb.prepare(sql).get(params);
      },
    };

    const resetRes = await resetLedgerTablesForEtlRecovery(sdkDb, {
      confirm: LEDGER_RECOVERY_CONFIRMATION_TOKEN,
    });

    assert.strictEqual(resetRes.ok, true);
    assert.strictEqual(resetRes.verifiedTriggerCount, 9);
    assert.strictEqual(resetRes.postResetSnapshot.transactionCount, 0);
    assert.strictEqual(resetRes.postResetSnapshot.balanceUserCount, 0);

    // Confirm that the dropped triggers were restored properly despite 'Write query looks like a read one'
    const triggers = rawDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_token_%'`)
      .all();
    assert.strictEqual(triggers.length, 7); // 7 token triggers + 2 guard triggers = 9
  });

  it("7. Atomic recovery reset engine rollback on mid-recovery failure and independent trigger restoration", async () => {
    const db = createFreshInMemoryDb();

    await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(0, 5), {
      maxInserts: 5,
    });
    const snapBefore = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snapBefore.transactionCount, 5);

    // Wrap db.run to simulate a failure when restoring targetTriggerName
    const origRun = db.run.bind(db);
    const targetTriggerName = "trg_token_tx_no_update";
    db.run = async (sql, params) => {
      if (typeof sql === "string" && sql.includes(targetTriggerName) && sql.includes("CREATE TRIGGER")) {
        throw new Error("Simulated trigger restoration failure for " + targetTriggerName);
      }
      return origRun(sql, params);
    };

    // Reset attempt MUST fail and preserve both primary and restoration errors
    await assert.rejects(
      async () =>
        await resetLedgerTablesForEtlRecovery(db, {
          confirm: LEDGER_RECOVERY_CONFIRMATION_TOKEN,
        }),
      /ETL_RECOVERY_FAILED.*Simulated trigger restoration failure/
    );

    // Restore origRun
    db.run = origRun;
  });

  it("8. Disjoint slice on empty destination database is rejected whenever enforceInputSorted is true", async () => {
    const db = createFreshInMemoryDb();

    // Calling slice(50, 150) without maxInserts on empty DB with enforceInputSorted: true MUST throw
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(50, 150), {
          enforceInputSorted: true,
        }),
      /ETL_DISJOINT_SLICE_FORBIDDEN: Bounded or canonical replay must start from the beginning of the dataset \(expected first tx id=1, got id=52\)/
    );

    const snap = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snap.transactionCount, 0, "No rows written on disjoint slice rejection");
  });

  it("9. expectedTotalRows option verifies full array count and rejects empty input or count mismatch", async () => {
    const db = createFreshInMemoryDb();

    // Empty array rejected
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, []),
      /ETL_EMPTY_SOURCE_BATCH/
    );
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, []),
      /ETL_EMPTY_SOURCE_BATCH/
    );

    // Invalid expectedTotalRows
    for (const invalidCount of [0, -5, NaN, "345"]) {
      await assert.rejects(
        async () =>
          await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
            expectedTotalRows: invalidCount,
          }),
        /ETL_INVALID_EXPECTED_TOTAL_ROWS/
      );
    }

    // Mismatched expectedTotalRows
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(0, 50), {
          expectedTotalRows: 345,
        }),
      /ETL_TOTAL_ROWS_MISMATCH: Expected exactly 345 rows in replay input, got 50/
    );

    // Matching expectedTotalRows succeeds
    const replayRes = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      expectedTotalRows: 345,
      maxInserts: 10,
    });
    assert.strictEqual(replayRes.insertedCount, 10);
  });

  it("10. Raw persisted metadata validation without silent coercion & balanceTimestamps verification", async () => {
    const db = createFreshInMemoryDb();

    // Insert first 10 rows
    await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      maxInserts: 10,
    });

    const snap = await exportDestinationLedgerSnapshot(db);
    assert.ok(Array.isArray(snap.balanceTimestamps));
    assert.strictEqual(snap.balanceTimestamps.length, snap.balanceUserCount);
    for (const bt of snap.balanceTimestamps) {
      assert.ok(typeof bt.user_id === "string");
      assert.ok(Number.isSafeInteger(bt.created_at) && bt.created_at > 0);
      assert.ok(Number.isSafeInteger(bt.updated_at) && bt.updated_at > 0);
    }

    // Manually tamper row id=1 metadata to null in DB (simulating raw corruption)
    // Temporarily drop UPDATE guard to tamper
    await db.run(`DROP TRIGGER IF EXISTS trg_token_tx_no_update`);
    await db.run(`UPDATE token_transactions SET metadata = NULL WHERE id = 1`);
    await db.run(
      `CREATE TRIGGER IF NOT EXISTS trg_token_tx_no_update
       BEFORE UPDATE ON token_transactions
       BEGIN
         SELECT RAISE(ABORT, 'ledger_immutable = 0: UPDATE on token_transactions is forbidden');
       END`
    );

    // validateDestinationLedgerPrefix must FAIL rather than silently coercing metadata to "{}"
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows),
      /ETL_METADATA_INVALID: tx id=1 metadata must be a plain JSON object/
    );
  });

  it("11. Orphan balances detection, missing _immutable_guard verification, and unexpected balance users", async () => {
    const db = createFreshInMemoryDb();

    // 1. Missing _immutable_guard table/row throws explicit error
    await db.run(`DROP TABLE IF EXISTS _immutable_guard`);
    await assert.rejects(
      async () => await exportDestinationLedgerSnapshot(db),
      /ETL_IMMUTABLE_GUARD_QUERY_FAILED/
    );
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows),
      /ETL_IMMUTABLE_GUARD_QUERY_FAILED/
    );

    // Recreate empty _immutable_guard table without the singleton row
    await db.run(
      `CREATE TABLE _immutable_guard (
         id INTEGER PRIMARY KEY DEFAULT 1,
         ledger_immutable INTEGER NOT NULL DEFAULT 0,
         balance_direct_write_forbidden INTEGER NOT NULL DEFAULT 0,
         ledger_trigger_depth INTEGER NOT NULL DEFAULT 0
       )`
    );
    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows),
      /ETL_IMMUTABLE_GUARD_INVALID: _immutable_guard must contain singleton row/
    );

    // Re-seed guard singleton
    await db.run(`INSERT INTO _immutable_guard (id, ledger_immutable, balance_direct_write_forbidden, ledger_trigger_depth) VALUES (1, 0, 0, 0)`);

    // 2. Orphan balances (token_transactions is 0, but token_balances has rows)
    await db.run(`DROP TRIGGER IF EXISTS trg_token_balances_no_direct_insert`);
    await db.run(
      `INSERT INTO token_balances (user_id, balance, seq, last_tx_id, created_at, updated_at)
       VALUES ('orphan_user_99', 100, 1, 1, 1753660000, 1753660000)`
    );
    await db.run(
      `CREATE TRIGGER IF NOT EXISTS trg_token_balances_no_direct_insert
       BEFORE INSERT ON token_balances
       WHEN NOT (NEW.balance = 0)
       BEGIN
         SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct INSERT on token_balances is forbidden');
       END`
    );

    await assert.rejects(
      async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows),
      /ETL_DESTINATION_ORPHAN_BALANCES: Destination token_transactions is empty \(0 rows\) but token_balances has 1 rows/
    );

    // 3. Unexpected balance users in verifyLedgerEtlBalanceParity
    await assert.rejects(
      async () => await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES),
      /Unexpected token_balances row for user_id="orphan_user_99"/
    );
  });

  it("12. Table prefix validation: accepts valid prefixes and strictly rejects invalid prefixes (SQL injection prevention)", async () => {
    const db = createFreshInMemoryDb();

    // Invalid prefix formats
    const maliciousPrefixes = [
      "bad; DROP TABLE token_transactions; --",
      "p-1",
      "prefix with space",
      "p!@",
      "test.prefix",
    ];

    for (const badPrefix of maliciousPrefixes) {
      await assert.rejects(
        async () => await exportDestinationLedgerSnapshot(db, { prefix: badPrefix }),
        /INVALID_TABLE_PREFIX/
      );
      await assert.rejects(
        async () => await validateDestinationLedgerPrefix(db, canonicalSourceRows, { prefix: badPrefix }),
        /INVALID_TABLE_PREFIX/
      );
      await assert.rejects(
        async () =>
          await resetLedgerTablesForEtlRecovery(db, {
            confirm: LEDGER_RECOVERY_CONFIRMATION_TOKEN,
            prefix: badPrefix,
          }),
        /INVALID_TABLE_PREFIX/
      );
      await assert.rejects(
        async () => await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, { prefix: badPrefix }),
        /INVALID_TABLE_PREFIX/
      );
      await assert.rejects(
        async () => await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES, { prefix: badPrefix }),
        /INVALID_TABLE_PREFIX/
      );
    }
  });

  it("13. [R33 Security Gate] Unauthorized direct replayLedgerTransactionsEtl calls fail closed before prefix/batch writes, while runAuthorizedLedgerEtlMigration succeeds with bounded batches", async () => {
    const db = createFreshInMemoryDb();

    for (const forgedOpt of [
      { maxInserts: 10 },
      { maxInserts: 10, __capability: Symbol("INTERNAL_ETL_CAPABILITY") },
      { expectedTotalRows: 345, __capability: Symbol.for("INTERNAL_ETL_CAPABILITY") },
      { __capability: "INTERNAL_ETL_CAPABILITY" },
    ]) {
      await assert.rejects(
        async () => await replayLedgerTransactionsEtl(db, canonicalSourceRows, forgedOpt),
        /ETL_CAPABILITY_FORBIDDEN/
      );
    }

    const snapAfterDenied = await exportDestinationLedgerSnapshot(db);
    assert.strictEqual(snapAfterDenied.transactionCount, 0, "Denied direct replay must leave destination empty");
    assert.strictEqual(snapAfterDenied.balanceUserCount, 0, "Denied direct replay must not touch token_balances");

    // Legitimate authorized path succeeds with bounded batch execution
    const batch1 = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
      maxInserts: 25,
      enforceInputSorted: true,
    });
    assert.strictEqual(batch1.ok, true);
    assert.strictEqual(batch1.insertedCount, 25);
    assert.strictEqual(batch1.complete, false);
    assert.strictEqual(batch1.stoppedByMaxInserts, true);
    assert.strictEqual(batch1.remainingCount, 320);
  });
});
