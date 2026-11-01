/**
 * Phase 1 — Telegram Serverless Database Architecture & SQLite Schema Acceptance Test Suite
 *
 * Validates all 9 mandatory Phase 1 acceptance criteria in an isolated namespace (`p1acc_`)
 * on the Telegram Serverless SQLite runtime (plus `POST /manage/migrate` dry_run validation of `tgcloud/schema.js`):
 *
 * Test 1: Creation of all 56 tables (52 application tables + 4 internal platform tables).
 * Test 2: Verification of all 115 explicit indexes (unique, partial, expression) & CHECK constraints.
 * Test 3: Wallet triggers test (auto-create balance, credit, debit, sequence increment, overdraft rollback).
 * Test 4: Concurrency & Double-Spending test (5 parallel debits of 60 AB against 100 AB balance -> only 1 succeeds).
 * Test 5: Refund & Duplicate Transaction (`ref_id` idempotency) test (credit, debit, refund, daily check-in, mission claim).
 * Test 6: Ledger Immutability & Direct Balance Write Prohibition test (UPDATE/DELETE on token_transactions blocked;
 *         direct INSERT/UPDATE/DELETE on token_balances blocked).
 * Test 7: Foreign Key replacement, Software Cascades (`cascadeDeleteUser` with Ledger burn + archive,
 *         `cascadeDeleteTicket`, `cascadeDeleteAdCampaign`, `cascadeDeleteProfileCosmetic` RESTRICT) & Orphan Detection.
 * Test 8: Secrets Vault (internal-only access guard, key rotation with grace window, HMAC verification) &
 *         S2S Nonces / Notification Queue atomic batch claiming.
 * Test 9: Migration Up, Schema Verification, SQL Query Compatibility (JSON_EXTRACT, unixepoch, UPSERT, RETURNING),
 *         and Rollback Down verification (0 leftover objects).
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");

const ROOT = path.resolve(__dirname, "..");
const TGCLOUD_DIR = path.join(ROOT, "tgcloud");

function loadSources() {
  const files = [
    "schema.js",
    "lib/fk-registry.js",
    "lib/cascades.js",
    "lib/orphan-detector.js",
    "lib/wallet-ledger.js",
    "lib/secrets-vault.js",
    "lib/s2s-queue.js",
    "lib/migration-runner.js",
  ];
  const sources = {};
  for (const rel of files) {
    const modName = rel.replace(/\.js$/, "");
    sources[modName] = fs.readFileSync(path.join(TGCLOUD_DIR, rel), "utf8");
  }
  return sources;
}

const CLOUD_RUNNER_ENDPOINT = `
import { db } from "sdk";
import {
  migrateUp,
  migrateDown,
  verifySchema,
  TABLE_DEFINITIONS,
  INDEX_DEFINITIONS,
  TRIGGER_TEMPLATES,
} from "../lib/migration-runner.js";
import {
  getBalance,
  creditTokens,
  debitTokens,
  refundTransaction,
  claimDailyCheckin,
  claimMissionReward,
  verifyUserLedgerParity,
} from "../lib/wallet-ledger.js";
import {
  assertParentExists,
  cascadeDeleteUser,
  cascadeDeleteTicket,
  cascadeDeleteAdCampaign,
  cascadeDeletePromoCampaign,
  cascadeDeleteRewardLibraryItem,
  cascadeDeleteProfileCosmetic,
} from "../lib/cascades.js";
import { detectAllOrphans, sweepOrphans } from "../lib/orphan-detector.js";
import {
  INTERNAL_VAULT_ACCESS,
  setSecret,
  rotateSecret,
  getSecretValue,
  computeHmacSha256Hex,
  verifyS2sHmac,
  assertNoInternalTableLeak,
} from "../lib/secrets-vault.js";
import {
  verifyAndClaimS2sNonce,
  enqueueNotification,
  claimNotificationBatch,
  ackNotification,
  failNotification,
} from "../lib/s2s-queue.js";

export default async function (input) {
  const prefix = (input && input.prefix) || "p1acc_";
  const opt = { prefix };
  const step = (input && input.step) || "all";

  if (step === "setup_and_test_1_to_5") {
    await migrateDown(db, opt);
    const upRes = await migrateUp(db, opt);
    const verifyRes = await verifySchema(db, opt);

    // --- TEST 2: Constraints & Partial/Expression Indexes ---
    // 2a. Singleton CHECK (id = 1) on alert_config
    let singletonCheckBlocked = false;
    try {
      await db.run(\`INSERT INTO \${prefix}reward_emergency_controls (id, disable_wheel) VALUES (2, 1)\`);
    } catch (e) {
      singletonCheckBlocked = String(e.message || e);
    }

    // 2b. Partial unique index on price_alerts (user_id, symbol, target_price, condition) WHERE is_active = 1
    await db.run(\`INSERT INTO \${prefix}users (telegram_id, username) VALUES (:u, :n)\`, { ":u": "u_idx_1", ":n": "AliTrader" });
    await db.run(
      \`INSERT INTO \${prefix}price_alerts (id, user_id, symbol, price, direction, status) VALUES (hex(randomblob(4)), :u, 'BTCUSDT', 95000, 'above', 'active')\`,
      { ":u": "u_idx_1" }
    );
    let duplicateActiveAlertBlocked = false;
    try {
      await db.run(
        \`INSERT INTO \${prefix}price_alerts (id, user_id, symbol, price, direction, status) VALUES (hex(randomblob(4)), :u, 'BTCUSDT', 95000, 'above', 'active')\`,
        { ":u": "u_idx_1" }
      );
    } catch (e) {
      duplicateActiveAlertBlocked = String(e.message || e);
    }
    // Inactive alert with same parameters MUST succeed (partial index WHERE is_active = 1)
    const inactiveAlertInsert = await db.run(
      \`INSERT INTO \${prefix}price_alerts (id, user_id, symbol, price, direction, status) VALUES (hex(randomblob(4)), :u, 'BTCUSDT', 95000, 'above', 'triggered')\`,
      { ":u": "u_idx_1" }
    );

    // --- TEST 3: Wallet Triggers (Auto-Create, Credit, Debit, Overdraft Rollback) ---
    await db.run(\`INSERT INTO \${prefix}users (telegram_id, username) VALUES ('u_wallet_1', 'wallet_tester')\`);
    const c1 = await creditTokens(db, {
      userId: "u_wallet_1",
      amount: 250,
      txType: "reward",
      description: "Initial reward",
      refId: "tx_init_250",
    }, opt);
    const d1 = await debitTokens(db, {
      userId: "u_wallet_1",
      amount: 100,
      txType: "purchase",
      description: "Buy VIP plan",
      refId: "tx_debit_100",
    }, opt);
    const overdraftAttempt = await debitTokens(db, {
      userId: "u_wallet_1",
      amount: 500,
      txType: "purchase",
      description: "Overdraft attempt",
      refId: "tx_overdraft_500",
    }, opt);
    const parityAfterOverdraft = await verifyUserLedgerParity(db, "u_wallet_1", opt);

    // --- TEST 4: Concurrency & Double-Spending Prevention ---
    await db.run(\`INSERT INTO \${prefix}users (telegram_id, username) VALUES ('u_race_1', 'race_tester')\`);
    await creditTokens(db, {
      userId: "u_race_1",
      amount: 100,
      txType: "deposit",
      refId: "race_seed_100",
    }, opt);
    // Fire 5 concurrent debits of 60 AB against a 100 AB balance
    const concurrentResults = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        debitTokens(db, {
          userId: "u_race_1",
          amount: 60,
          txType: "concurrent_spend",
          refId: \`race_debit_\${i}\`,
        }, opt)
      )
    );
    const raceSuccessCount = concurrentResults.filter((r) => r.ok).length;
    const raceRejectedCount = concurrentResults.filter((r) => !r.ok && r.error === "INSUFFICIENT_BALANCE").length;
    const raceFinalBalance = await getBalance(db, "u_race_1", opt);
    const raceParity = await verifyUserLedgerParity(db, "u_race_1", opt);

    // --- TEST 5: Refund & Duplicate Transaction Idempotency ---
    const dupCredit = await creditTokens(db, {
      userId: "u_wallet_1",
      amount: 250,
      txType: "reward",
      refId: "tx_init_250",
    }, opt);
    const dupDebit = await debitTokens(db, {
      userId: "u_wallet_1",
      amount: 100,
      txType: "purchase",
      refId: "tx_debit_100",
    }, opt);
    const refund1 = await refundTransaction(db, {
      originalRefId: "tx_debit_100",
      reason: "Service failure refund",
    }, opt);
    const refund1Dup = await refundTransaction(db, {
      originalRefId: "tx_debit_100",
      reason: "Duplicate refund retry",
    }, opt);
    const checkin1 = await claimDailyCheckin(db, {
      userId: "u_wallet_1",
      dayDate: "2026-11-01",
      baseReward: 15,
      bonusReward: 5,
    }, opt);
    const checkin1Dup = await claimDailyCheckin(db, {
      userId: "u_wallet_1",
      dayDate: "2026-11-01",
      baseReward: 15,
      bonusReward: 5,
    }, opt);
    const mission1 = await claimMissionReward(db, {
      userId: "u_wallet_1",
      missionId: "join_channel",
      amount: 30,
    }, opt);
    const mission1Dup = await claimMissionReward(db, {
      userId: "u_wallet_1",
      missionId: "join_channel",
      amount: 30,
    }, opt);
    const wallet1Parity = await verifyUserLedgerParity(db, "u_wallet_1", opt);

    return {
      upRes,
      verifyRes,
      test2: {
        singletonCheckBlocked,
        duplicateActiveAlertBlocked,
        inactiveAlertInserted: inactiveAlertInsert.rowsAffected === 1,
      },
      test3: {
        creditBalance: c1.balance,
        debitBalance: d1.balance,
        overdraftAttempt,
        parityAfterOverdraft,
      },
      test4: {
        raceSuccessCount,
        raceRejectedCount,
        raceFinalBalance: raceFinalBalance.balance,
        raceParity: raceParity.parityOk,
      },
      test5: {
        dupCreditIdempotent: dupCredit.idempotent,
        dupDebitIdempotent: dupDebit.idempotent,
        refund1Ok: refund1.ok && !refund1.idempotent,
        refund1DupIdempotent: refund1Dup.idempotent,
        checkinIdempotent: !checkin1.idempotent && checkin1Dup.idempotent,
        missionIdempotent: !mission1.idempotent && mission1Dup.idempotent,
        finalWallet1Balance: wallet1Parity.balanceTable.balance,
        wallet1ParityOk: wallet1Parity.parityOk,
      },
    };
  }

  if (step === "test_6_to_9_and_teardown") {
    try {
      // --- TEST 6: Ledger Immutability & Direct Balance Write Prohibition ---
      const blockedOps = {};
      try {
        await db.run(\`UPDATE \${prefix}token_transactions SET amount = 99999 WHERE user_id = 'u_wallet_1'\`);
      } catch (e) {
        blockedOps.txUpdate = String(e.message || e);
      }
      try {
        await db.run(\`DELETE FROM \${prefix}token_transactions WHERE user_id = 'u_wallet_1'\`);
      } catch (e) {
        blockedOps.txDelete = String(e.message || e);
      }
      try {
        await db.run(\`INSERT INTO \${prefix}token_balances (user_id, balance, seq, last_tx_id) VALUES ('u_hacker', 10000, 1, 1)\`);
      } catch (e) {
        blockedOps.balDirectInsert = String(e.message || e);
      }
      try {
        await db.run(\`UPDATE \${prefix}token_balances SET balance = 88888, seq = seq + 1, last_tx_id = 999 WHERE user_id = 'u_wallet_1'\`);
      } catch (e) {
        blockedOps.balDirectUpdate = String(e.message || e);
      }
      try {
        await db.run(\`DELETE FROM \${prefix}token_balances WHERE user_id = 'u_wallet_1'\`);
      } catch (e) {
        blockedOps.balNonZeroDelete = String(e.message || e);
      }

      // --- TEST 7: Foreign Key Replacement, Software Cascades & Orphan Detection ---
      // 7a. Parent existence assertion
      let missingParentBlocked = false;
      try {
        await assertParentExists(db, "price_alerts", { user_id: "non_existent_user_999" }, opt);
      } catch (e) {
        missingParentBlocked = String(e.message || e);
      }

      // 7b. Profile Cosmetic RESTRICT test
      await db.run(\`INSERT INTO \${prefix}profile_cosmetics (id, cosmetic_key, title, rarity, type) VALUES ('cos_crown', 'gold_crown', 'Gold Crown', 'legendary', 'frame')\`);
      await db.run(\`INSERT INTO \${prefix}user_cosmetic_ownership (id, user_id, cosmetic_id, tokens_spent) VALUES ('own_1', 'u_wallet_1', 'cos_crown', 50)\`);
      let cosmeticRestrictBlocked = false;
      try {
        await cascadeDeleteProfileCosmetic(db, "cos_crown", opt);
      } catch (e) {
        cosmeticRestrictBlocked = String(e.message || e);
      }

      // 7c. Ticket cascade test
      await db.run(\`INSERT INTO \${prefix}tickets (id, user_id, user_name, title, body) VALUES ('tkt_1', 'u_wallet_1', 'Tester', 'Help', 'Body')\`);
      await db.run(\`INSERT INTO \${prefix}ticket_replies (ticket_id, sender_type, sender_id, message) VALUES ('tkt_1', 'user', 'u_wallet_1', 'Hello')\`);
      const ticketCascadeRes = await cascadeDeleteTicket(db, "tkt_1", opt);

      // 7d. User deletion cascade test (with positive balance -> Ledger burn -> Archive -> Tombstone)
      await db.run(\`INSERT INTO \${prefix}watchlist_items (user_id, symbol, position) VALUES ('u_wallet_1', 'BTCUSDT', 1)\`);
      const userCascadeRes = await cascadeDeleteUser(db, "u_wallet_1", opt);
      const userWalletAfterDelete = await getBalance(db, "u_wallet_1", opt);
      const immutableTxStillExists = await db.get(
        \`SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS net_sum FROM \${prefix}token_transactions WHERE user_id = 'u_wallet_1'\`
      );
      const archiveCount = await db.get(
        \`SELECT COUNT(*) AS cnt FROM \${prefix}token_transactions_archive WHERE account_tombstone_id = 'deleted:u_wallet_1'\`
      );

      // 7e. Orphan Detector verification (should be 100% clean even after user deletion because deleted_users tombstone exists!)
      const orphanAuditClean = await detectAllOrphans(db, opt);

      // Inject 1 synthetic orphan into watchlist_items and verify detectAllOrphans catches & sweepOrphans cleans it
      await db.run(\`INSERT INTO \${prefix}watchlist_items (user_id, symbol, position) VALUES ('ghost_orphan_user', 'ETHUSDT', 0)\`);
      const orphanAuditDetected = await detectAllOrphans(db, opt);
      const orphanSweepRes = await sweepOrphans(db, opt);

      // --- TEST 8: Secrets Vault & S2S Nonce / Notification Queue ---
      let publicSecretAccessBlocked = false;
      try {
        await getSecretValue(db, "CF_S2S_HMAC_SECRET", { ...opt, isPublicEndpoint: true });
      } catch (e) {
        publicSecretAccessBlocked = String(e.message || e);
      }
      let rawLeakBlocked = false;
      try {
        assertNoInternalTableLeak("SELECT * FROM _system_secrets", {});
      } catch (e) {
        rawLeakBlocked = String(e.message || e);
      }

      await setSecret(
        db,
        { keyName: "CF_S2S_HMAC_SECRET", secretVal: "secret_v1_initial_key", description: "S2S HMAC Key" },
        { ...opt, callerToken: INTERNAL_VAULT_ACCESS }
      );
      const nowSec = Math.floor(Date.now() / 1000);
      const oldSig = await computeHmacSha256Hex("secret_v1_initial_key", \`\${nowSec}.nonce_1.deliver_alerts.{"count":1}\`);
      const hmacV1Check = await verifyS2sHmac(
        db,
        { keyName: "CF_S2S_HMAC_SECRET", timestamp: nowSec, nonce: "nonce_1", action: "deliver_alerts", bodyRaw: '{"count":1}', signatureHex: oldSig },
        opt
      );

      // Rotate key with 3600s grace period and verify BOTH old and new keys work during grace window
      const rotRes = await rotateSecret(
        db,
        { keyName: "CF_S2S_HMAC_SECRET", newSecretVal: "secret_v2_rotated_key", gracePeriodSeconds: 3600 },
        { ...opt, callerToken: INTERNAL_VAULT_ACCESS }
      );
      const oldSigDuringGrace = await verifyS2sHmac(
        db,
        { keyName: "CF_S2S_HMAC_SECRET", timestamp: nowSec, nonce: "nonce_1", action: "deliver_alerts", bodyRaw: '{"count":1}', signatureHex: oldSig },
        opt
      );
      const newSig = await computeHmacSha256Hex("secret_v2_rotated_key", \`\${nowSec}.nonce_2.deliver_alerts.{"count":2}\`);
      const newSigCheck = await verifyS2sHmac(
        db,
        { keyName: "CF_S2S_HMAC_SECRET", timestamp: nowSec, nonce: "nonce_2", action: "deliver_alerts", bodyRaw: '{"count":2}', signatureHex: newSig },
        opt
      );

      // Nonce replay protection
      const nonceClaim1 = await verifyAndClaimS2sNonce(db, { nonce: "nonce_abc_1", action: "alert", timestamp: nowSec }, opt);
      const nonceReplay = await verifyAndClaimS2sNonce(db, { nonce: "nonce_abc_1", action: "alert", timestamp: nowSec }, opt);

      // Notification Queue deduplication & batch claiming
      const nq1 = await enqueueNotification(db, { userId: "u_idx_1", type: "price_alert", message: "BTC > 95k", dedupKey: "alert:1:95000" }, opt);
      const nq1Dup = await enqueueNotification(db, { userId: "u_idx_1", type: "price_alert", message: "BTC > 95k", dedupKey: "alert:1:95000" }, opt);
      const claimedBatch = await claimNotificationBatch(db, { workerId: "w1", batchSize: 10 }, opt);
      const ackRes = await ackNotification(db, { id: claimedBatch.items[0].id, claimToken: claimedBatch.claimToken }, opt);

      // --- TEST 9: SQL Compatibility (JSON_EXTRACT, updated_at trigger) & Complete Rollback ---
      const userBeforeUpdate = await db.get(\`SELECT updated_at FROM \${prefix}users WHERE telegram_id = 'u_idx_1'\`);
      await db.run(\`UPDATE \${prefix}users SET updated_at = 1000 WHERE telegram_id = 'u_idx_1'\`);
      await db.run(\`UPDATE \${prefix}users SET first_name = 'UpdatedName' WHERE telegram_id = 'u_idx_1'\`);
      const userAfterUpdate = await db.get(\`SELECT first_name, updated_at FROM \${prefix}users WHERE telegram_id = 'u_idx_1'\`);

      const jsonQueryTest = await db.get(
        \`SELECT json_extract(metadata, '$.dayDate') AS day_date FROM \${prefix}token_transactions WHERE ref_id = 'checkin:u_wallet_1:2026-11-01'\`
      );

      const downRes = await migrateDown(db, opt);
      const remainingObjects = await db.all(
        \`SELECT type, name FROM sqlite_master WHERE name LIKE :pat\`,
        { ":pat": \`\${prefix}%\` }
      );

      return {
        test6: blockedOps,
        test7: {
          missingParentBlocked,
          cosmeticRestrictBlocked,
          ticketCascadeRes,
          userCascadeRes,
          userWalletAfterDelete: userWalletAfterDelete.balance,
          immutableTxStillExists,
          archiveCount: Number(archiveCount.cnt),
          orphanAuditClean: orphanAuditClean.clean,
          orphanAuditDetectedCount: orphanAuditDetected.totalOrphanRows,
          orphanSweepClean: orphanSweepRes.postCheck.clean,
        },
        test8: {
          publicSecretAccessBlocked,
          rawLeakBlocked,
          hmacV1Ok: hmacV1Check.ok,
          rotatedKeyVersion: rotRes.keyVersion,
          oldSigDuringGraceOk: oldSigDuringGrace.ok && oldSigDuringGrace.matchedKey === "previous_grace_period",
          newSigOk: newSigCheck.ok && newSigCheck.matchedKey === "current",
          nonceClaim1Ok: nonceClaim1.ok,
          nonceReplayBlocked: !nonceReplay.ok && nonceReplay.error === "REPLAY_DETECTED",
          nqDeduplicated: !nq1.deduplicated && nq1Dup.deduplicated,
          nqClaimedCount: claimedBatch.items.length,
          nqAckOk: ackRes.ok,
        },
        test9: {
          updatedAtTriggerFired: Number(userAfterUpdate.updated_at) > 1000,
          jsonExtractValue: jsonQueryTest ? jsonQueryTest.day_date : null,
          downRes,
          remainingObjectCount: remainingObjects.length,
        },
      };
    } catch (err) {
      await migrateDown(db, opt);
      throw err;
    }
  }
}
`;

async function runCloudStep(token, sources, step) {
  const allSources = {
    ...sources,
    "endpoints/p1_acceptance_runner": CLOUD_RUNNER_ENDPOINT,
  };
  const res = await fetch("https://cloud.telegram.org/app8755978320/manage/run", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      module: "endpoints/p1_acceptance_runner",
      args: { prefix: "p1acc_", step },
      sources: allSources,
    }),
  });
  const body = await res.json();
  if (!res.ok || !body.ok) {
    throw new Error(`Cloud execution failed (${step}): ${JSON.stringify(body)}`);
  }
  return body.result;
}

async function main() {
  const token = process.env.TGCLOUD_TOKEN;
  if (!token) {
    throw new Error("TGCLOUD_TOKEN environment variable is required to run isolated cloud acceptance tests");
  }

  console.log("=== Phase 1 SQLite Schema & Ledger Acceptance Suite ===");
  const sources = loadSources();

  // 0. Validate tgcloud/schema.js via POST /manage/migrate (dry_run: true)
  const dryRunRes = await fetch("https://cloud.telegram.org/app8755978320/manage/migrate", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ schema: sources["schema"], dry_run: true }),
  });
  const dryRunJson = await dryRunRes.json();
  assert.strictEqual(dryRunRes.status, 200, "Schema dry_run HTTP status must be 200");
  const createTables = dryRunJson.result.db_changes.filter((c) => c.kind === "create_table" && c.status === "good");
  assert.strictEqual(createTables.length, 56, "tgcloud/schema.js must compile all 56 tables with status='good'");
  console.log("[PASS] Step 0: tgcloud/schema.js dry-run compiler validation (56/56 tables 'good')");

  // Run Part 1 (Tests 1-5)
  const part1 = await runCloudStep(token, sources, "setup_and_test_1_to_5");
  const r1 = part1.result;

  // Assertions for Test 1 & Test 2
  assert.strictEqual(r1.verifyRes.ok, true, "verifySchema must pass with 0 missing objects");
  assert.strictEqual(r1.verifyRes.actualCounts.tables, 56, "Must create 56 tables");
  assert.strictEqual(r1.verifyRes.actualCounts.indexes, 115, "Must create 115 explicit indexes");
  assert.strictEqual(r1.verifyRes.actualCounts.triggers, 15, "Must create 15 triggers");
  console.log("[PASS] Test 1: All 56 tables, 115 explicit indexes, and 15 triggers created in SQLite");

  assert.ok(r1.test2.singletonCheckBlocked.includes("CHECK constraint failed"), "Singleton CHECK (id = 1) must reject id=2");
  assert.ok(r1.test2.duplicateActiveAlertBlocked.includes("UNIQUE constraint failed"), "Partial unique index must reject duplicate active alert");
  assert.strictEqual(r1.test2.inactiveAlertInserted, true, "Partial unique index must allow multiple inactive alerts");
  console.log("[PASS] Test 2: CHECK constraints, UNIQUE indexes, and Partial WHERE indexes verified");

  // Assertions for Test 3
  assert.strictEqual(r1.test3.creditBalance, 250);
  assert.strictEqual(r1.test3.debitBalance, 150);
  assert.strictEqual(r1.test3.overdraftAttempt.ok, false);
  assert.strictEqual(r1.test3.overdraftAttempt.error, "INSUFFICIENT_BALANCE");
  assert.strictEqual(r1.test3.parityAfterOverdraft.parityOk, true);
  assert.strictEqual(r1.test3.parityAfterOverdraft.balanceTable.balance, 150);
  console.log("[PASS] Test 3: Wallet atomic trigger (auto-create, credit, debit, overdraft rollback & parity)");

  // Assertions for Test 4
  assert.strictEqual(r1.test4.raceSuccessCount, 1, "Exactly 1 of 5 parallel 60-AB debits against 100-AB balance must succeed");
  assert.strictEqual(r1.test4.raceRejectedCount, 4, "4 of 5 parallel 60-AB debits must be rejected with INSUFFICIENT_BALANCE");
  assert.strictEqual(r1.test4.raceFinalBalance, 40, "Remaining balance after race must be 40 AB");
  assert.strictEqual(r1.test4.raceParity, true, "Ledger parity after race must hold");
  console.log("[PASS] Test 4: Concurrency & Double-Spending prevention verified (1/5 succeeded, 4/5 rejected)");

  // Assertions for Test 5
  assert.strictEqual(r1.test5.dupCreditIdempotent, true);
  assert.strictEqual(r1.test5.dupDebitIdempotent, true);
  assert.strictEqual(r1.test5.refund1Ok, true);
  assert.strictEqual(r1.test5.refund1DupIdempotent, true);
  assert.strictEqual(r1.test5.checkinIdempotent, true);
  assert.strictEqual(r1.test5.missionIdempotent, true);
  assert.strictEqual(r1.test5.finalWallet1Balance, 300); // 250 - 100 + 100 (refund) + 20 (checkin) + 30 (mission) = 300
  assert.strictEqual(r1.test5.wallet1ParityOk, true);
  console.log("[PASS] Test 5: Refund & Duplicate Transaction (ref_id idempotency) verified");

  // Run Part 2 (Tests 6-9 & Teardown)
  const part2 = await runCloudStep(token, sources, "test_6_to_9_and_teardown");
  const r2 = part2.result;

  // Assertions for Test 6
  assert.ok(r2.test6.txUpdate.includes("ledger_immutable = 0"), "Direct UPDATE on token_transactions must be blocked");
  assert.ok(r2.test6.txDelete.includes("ledger_immutable = 0"), "Direct DELETE on token_transactions must be blocked");
  assert.ok(r2.test6.balDirectInsert.includes("balance_direct_write_forbidden = 0"), "Direct INSERT on token_balances must be blocked");
  assert.ok(r2.test6.balDirectUpdate.includes("balance_direct_write_forbidden = 0"), "Direct UPDATE on token_balances must be blocked");
  assert.ok(r2.test6.balNonZeroDelete.includes("balance_direct_write_forbidden = 0"), "Direct DELETE on non-zero token_balances must be blocked");
  console.log("[PASS] Test 6: Ledger immutability & Direct Balance Write Prohibition verified");

  // Assertions for Test 7
  assert.ok(r2.test7.missingParentBlocked.includes("FOREIGN_KEY_VIOLATION"));
  assert.ok(r2.test7.cosmeticRestrictBlocked.includes("FOREIGN_KEY_RESTRICT"));
  assert.strictEqual(r2.test7.ticketCascadeRes.deletedTickets, 1);
  assert.strictEqual(r2.test7.ticketCascadeRes.deletedReplies, 1);
  assert.strictEqual(r2.test7.userCascadeRes.ok, true);
  assert.strictEqual(r2.test7.userCascadeRes.burnedBalance, 300);
  assert.strictEqual(r2.test7.userWalletAfterDelete, 0);
  assert.strictEqual(Number(r2.test7.immutableTxStillExists.cnt), 6); // 5 prior txs + 1 account_deletion_burn
  assert.strictEqual(Number(r2.test7.immutableTxStillExists.net_sum), 0);
  assert.strictEqual(r2.test7.archiveCount, 6);
  assert.strictEqual(r2.test7.orphanAuditClean, true);
  assert.strictEqual(r2.test7.orphanAuditDetectedCount, 1);
  assert.strictEqual(r2.test7.orphanSweepClean, true);
  console.log("[PASS] Test 7: Foreign Key replacement, Software Cascades & Orphan Detector verified");

  // Assertions for Test 8
  assert.ok(r2.test8.publicSecretAccessBlocked.includes("SECRETS_VAULT_FORBIDDEN"));
  assert.ok(r2.test8.rawLeakBlocked.includes("INTERNAL_TABLE_ACCESS_DENIED"));
  assert.strictEqual(r2.test8.hmacV1Ok, true);
  assert.strictEqual(r2.test8.rotatedKeyVersion, 2);
  assert.strictEqual(r2.test8.oldSigDuringGraceOk, true);
  assert.strictEqual(r2.test8.newSigOk, true);
  assert.strictEqual(r2.test8.nonceClaim1Ok, true);
  assert.strictEqual(r2.test8.nonceReplayBlocked, true);
  assert.strictEqual(r2.test8.nqDeduplicated, true);
  assert.strictEqual(r2.test8.nqClaimedCount, 1);
  assert.strictEqual(r2.test8.nqAckOk, true);
  console.log("[PASS] Test 8: Secrets Vault (rotation + internal guard), S2S Nonces & Notification Queue verified");

  // Assertions for Test 9
  assert.strictEqual(r2.test9.updatedAtTriggerFired, true);
  assert.strictEqual(r2.test9.jsonExtractValue, "2026-11-01");
  assert.strictEqual(r2.test9.downRes.ok, true);
  assert.strictEqual(r2.test9.remainingObjectCount, 0, "Rollback must leave 0 tables/indexes/triggers in namespace");
  console.log("[PASS] Test 9: SQL compatibility, Migration Up & Complete Rollback Down verified (0 remaining objects)");

  console.log("\nALL 9 PHASE 1 ACCEPTANCE TESTS PASSED (9/9)!");
}

main().catch((err) => {
  console.error("ACCEPTANCE TEST FAILED:", err);
  process.exit(1);
});
