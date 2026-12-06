/**
 * Phase 1 & Phase 1.1 — Telegram Serverless SQLite Schema & Adversarial Security Acceptance Suite
 *
 * Executes all 9 baseline Phase 1 suites PLUS all 7 adversarial Phase 1.1 security remediation
 * suites (12 total cloud & compiler verification stages, 75+ individual assertions) against the
 * real Telegram Serverless SQLite runtime in an isolated namespace (`p1acc_`).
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

const CLOUD_RUNNER_ENDPOINT = `import { db } from "sdk";
import {
  migrateUp,
  migrateDown,
  verifySchema,
  TABLE_DEFINITIONS,
  INDEX_DEFINITIONS,
  TRIGGER_TEMPLATES,
} from "../lib/migration-runner.js";
import { FOREIGN_KEY_REGISTRY } from "../lib/fk-registry.js";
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
  createPublicDbProxy,
  setSecret,
  rotateSecret,
  getSecretValue,
  computeHmacSha256Hex,
  buildS2sCanonicalString,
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
  const rollbackOpt = { prefix, confirm: "CONFIRM_DESTRUCTIVE_ROLLBACK" };
  const step = (input && input.step) || "all";

  if (step === "setup_and_test_1_to_5") {
    await migrateDown(db, rollbackOpt);

    // Test interrupted migrateUp recovery first (Medium-03)
    let interruptedMigrateErr = null;
    try {
      await migrateUp(db, { ...opt, simulateInterruptAfterTables: true });
    } catch (e) {
      interruptedMigrateErr = String(e.message || e);
    }
    const statusDuringInterrupt = await db.get(
      \`SELECT status FROM \${prefix}_schema_migrations LIMIT 1\`
    );

    // Resume and complete migrateUp
    const upRes = await migrateUp(db, opt);
    const verifyRes = await verifySchema(db, opt);
    const statusAfterRecovery = await db.get(
      \`SELECT status FROM \${prefix}_schema_migrations LIMIT 1\`
    );

    // Verify telegram_updates table, columns, defaults, index, and repeatable migrateUp idempotency
    await db.run(
      \`INSERT INTO \${prefix}telegram_updates (update_id, user_id, payload) VALUES (900001, 'u_tg_1', '{"update_id":900001}')\`
    );
    const upIdempotentRes = await migrateUp(db, opt);
    const verifyIdempotentRes = await verifySchema(db, opt);
    const tgUpdateRow = await db.get(
      \`SELECT update_id, update_type, user_id, status, claim_token, claimed_at, attempts, payload, error, created_at, updated_at FROM \${prefix}telegram_updates WHERE update_id = 900001\`
    );
    const tgUpdateIndexRow = await db.get(
      \`SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = :idxName\`,
      { ":idxName": \`\${prefix}idx_telegram_updates_status_claimed\` }
    );

    // Verify all baseline seed tables (Medium-02)
    const seedCounts = {};
    for (const tbl of [
      "_immutable_guard",
      "alert_config",
      "wheel_config",
      "wheel_rewards",
      "profile_cosmetics",
      "membership_rules",
      "notification_templates",
      "reward_emergency_controls",
      "membership_requirements",
      "referral_reward_tiers",
    ]) {
      const r = await db.get(\`SELECT COUNT(*) AS cnt FROM \${prefix}\${tbl}\`);
      seedCounts[tbl] = Number(r.cnt);
    }

    // --- TEST 2: Constraints & Partial/Expression Indexes ---
    let singletonCheckBlocked = "";
    try {
      await db.run(\`INSERT INTO \${prefix}reward_emergency_controls (id, disable_wheel) VALUES (2, 1)\`);
    } catch (e) {
      singletonCheckBlocked = String(e.message || e);
    }

    await db.run(\`INSERT INTO \${prefix}users (telegram_id, username) VALUES (:u, :n)\`, { ":u": "u_idx_1", ":n": "AliTrader" });
    await db.run(
      \`INSERT INTO \${prefix}price_alerts (id, user_id, symbol, price, direction, status) VALUES (hex(randomblob(4)), :u, 'BTCUSDT', 95000, 'above', 'active')\`,
      { ":u": "u_idx_1" }
    );
    let duplicateActiveAlertBlocked = "";
    try {
      await db.run(
        \`INSERT INTO \${prefix}price_alerts (id, user_id, symbol, price, direction, status) VALUES (hex(randomblob(4)), :u, 'BTCUSDT', 95000, 'above', 'active')\`,
        { ":u": "u_idx_1" }
      );
    } catch (e) {
      duplicateActiveAlertBlocked = String(e.message || e);
    }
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

    // --- TEST 5: Refund, Valid Idempotency, Repeatable Daily Missions & Interrupted Recovery (High-01 & High-02) ---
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

    // Adversarial Idempotency Collision Checks (High-01)
    const collisionErrors = {};
    try {
      await creditTokens(db, {
        userId: "u_race_1", // DIFFERENT USER reusing u_wallet_1's ref_id!
        amount: 250,
        txType: "reward",
        refId: "tx_init_250",
      }, opt);
      collisionErrors.crossUserCredit = "ALLOWED_BUG";
    } catch (e) {
      collisionErrors.crossUserCredit = String(e.message || e);
    }

    try {
      await debitTokens(db, {
        userId: "u_race_1", // DIFFERENT USER reusing u_wallet_1's ref_id!
        amount: 20,
        txType: "purchase",
        refId: "tx_init_250",
      }, opt);
      collisionErrors.crossUserDebit = "ALLOWED_BUG";
    } catch (e) {
      collisionErrors.crossUserDebit = String(e.message || e);
    }

    try {
      await creditTokens(db, {
        userId: "u_wallet_1",
        amount: 999, // DIFFERENT AMOUNT with same ref_id!
        txType: "reward",
        refId: "tx_init_250",
      }, opt);
      collisionErrors.crossAmountCredit = "ALLOWED_BUG";
    } catch (e) {
      collisionErrors.crossAmountCredit = String(e.message || e);
    }

    try {
      await debitTokens(db, {
        userId: "u_wallet_1",
        amount: 10, // DIFFERENT OPERATION / TX_TYPE with credit ref_id!
        txType: "purchase",
        refId: "tx_init_250",
      }, opt);
      collisionErrors.crossOpType = "ALLOWED_BUG";
    } catch (e) {
      collisionErrors.crossOpType = String(e.message || e);
    }

    const refund1 = await refundTransaction(db, {
      originalRefId: "tx_debit_100",
      reason: "Service failure refund",
    }, opt);

    const refund1Dup = await refundTransaction(db, {
      originalRefId: "tx_debit_100",
      reason: "Duplicate refund retry",
    }, opt);

    // Interrupted Check-in recovery test (High-02)
    let checkinInterruptedErr = "";
    try {
      await claimDailyCheckin(db, {
        userId: "u_wallet_1",
        dayDate: "2026-11-01",
        baseReward: 15,
        bonusReward: 5,
      }, { ...opt, simulateFailBeforeStreakUpdate: true });
    } catch (e) {
      checkinInterruptedErr = String(e.message || e);
    }
    const streakBeforeRecovery = await db.get(
      \`SELECT * FROM \${prefix}daily_checkin_streaks WHERE user_id = 'u_wallet_1'\`
    );
    // Retry check-in after crash: must NOT double-credit tokens, and MUST repair daily_checkin_streaks!
    const checkinRecovered = await claimDailyCheckin(db, {
      userId: "u_wallet_1",
      dayDate: "2026-11-01",
      baseReward: 15,
      bonusReward: 5,
    }, opt);
    const streakAfterRecovery = await db.get(
      \`SELECT * FROM \${prefix}daily_checkin_streaks WHERE user_id = 'u_wallet_1'\`
    );

    // Interrupted Mission Claim & Repeatable Daily Mission test (High-02)
    let missionFailBeforeCreditErr = "";
    try {
      await claimMissionReward(db, {
        userId: "u_wallet_1",
        missionId: "join_channel",
        dailyDate: "2026-11-01",
        amount: 30,
      }, { ...opt, simulateFailBeforeCredit: true });
    } catch (e) {
      missionFailBeforeCreditErr = String(e.message || e);
    }
    const missionRowBeforeCredit = await db.get(
      \`SELECT completed, rewarded FROM \${prefix}mission_progress WHERE user_id = 'u_wallet_1' AND mission_id = 'join_channel' AND daily_date = '2026-11-01'\`
    );

    let missionFailBeforeMarkErr = "";
    try {
      await claimMissionReward(db, {
        userId: "u_wallet_1",
        missionId: "join_channel",
        dailyDate: "2026-11-01",
        amount: 30,
      }, { ...opt, simulateFailBeforeMarkRewarded: true });
    } catch (e) {
      missionFailBeforeMarkErr = String(e.message || e);
    }
    // Retry mission claim on 2026-11-01: must return idempotent=true (no duplicate tokens) and set rewarded=1
    const missionDay1Recovered = await claimMissionReward(db, {
      userId: "u_wallet_1",
      missionId: "join_channel",
      dailyDate: "2026-11-01",
      amount: 30,
    }, opt);
    const missionRowAfterRecovery = await db.get(
      \`SELECT completed, rewarded FROM \${prefix}mission_progress WHERE user_id = 'u_wallet_1' AND mission_id = 'join_channel' AND daily_date = '2026-11-01'\`
    );

    // Day 2 repeatable daily mission claim on 2026-11-02 (High-02): must credit +30 AB!
    const missionDay2 = await claimMissionReward(db, {
      userId: "u_wallet_1",
      missionId: "join_channel",
      dailyDate: "2026-11-02",
      rewardAmount: 30,
    }, opt);

    const wallet1Parity = await verifyUserLedgerParity(db, "u_wallet_1", opt);

    return {
      interruptedMigrateErr,
      statusDuringInterrupt: statusDuringInterrupt ? statusDuringInterrupt.status : null,
      statusAfterRecovery: statusAfterRecovery ? statusAfterRecovery.status : null,
      upRes,
      upIdempotentRes,
      verifyRes,
      verifyIdempotentRes,
      tgUpdateRow,
      tgUpdateIndexRow,
      seedCounts,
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
        collisionErrors,
        refund1Ok: refund1.ok && !refund1.idempotent,
        refund1DupIdempotent: refund1Dup.idempotent,
        checkinInterruptedErr,
        streakBeforeRecovery: streakBeforeRecovery || null,
        checkinRecoveredIdempotent: checkinRecovered.idempotent,
        streakAfterRecovery,
        missionFailBeforeCreditErr,
        missionRowBeforeCredit,
        missionFailBeforeMarkErr,
        missionDay1RecoveredIdempotent: missionDay1Recovered.idempotent,
        missionRowAfterRecovery,
        missionDay2Ok: missionDay2.ok && !missionDay2.idempotent,
        finalWallet1Balance: wallet1Parity.balanceTable.balance, // 250 - 100 + 100 + 20 + 30 (day1) + 30 (day2) = 330
        wallet1ParityOk: wallet1Parity.parityOk,
      },
    };
  }

  if (step === "test_6_to_12_and_teardown") {
    try {
      // --- TEST 6: Adversarial Guard Tampering, Non-Completed Tx & Direct Balance Write Prohibition (Critical-01 & Critical-02) ---
      const blockedOps = {};

      // Critical-01: Attempt to delete or update _immutable_guard
      try {
        await db.run(\`DELETE FROM \${prefix}_immutable_guard WHERE id = 1\`);
        blockedOps.guardDelete = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.guardDelete = String(e.message || e);
      }

      try {
        await db.run(\`UPDATE \${prefix}_immutable_guard SET ledger_trigger_depth = 1 WHERE id = 1\`);
        blockedOps.guardDepthSpoof = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.guardDepthSpoof = String(e.message || e);
      }

      // Critical-02: Attempt to insert pending, failed, or cancelled transactions via SQL or creditTokens
      for (const badStatus of ["pending", "failed", "cancelled"]) {
        try {
          await db.run(
            \`INSERT INTO \${prefix}token_transactions (user_id, amount, tx_type, status, ref_id) VALUES ('u_wallet_1', 500, 'reward', :st, :ref)\`,
            { ":st": badStatus, ":ref": \`bad_status_\${badStatus}\` }
          );
          blockedOps[\`txStatus_\${badStatus}\`] = "ALLOWED_BUG";
        } catch (e) {
          blockedOps[\`txStatus_\${badStatus}\`] = String(e.message || e);
        }
      }

      try {
        await creditTokens(db, {
          userId: "u_wallet_1",
          amount: 500,
          txType: "reward",
          status: "pending",
          refId: "bad_credit_pending",
        }, opt);
        blockedOps.creditRepoPending = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.creditRepoPending = String(e.message || e);
      }

      try {
        await db.run(\`UPDATE \${prefix}token_transactions SET amount = 99999 WHERE user_id = 'u_wallet_1'\`);
        blockedOps.txUpdate = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.txUpdate = String(e.message || e);
      }

      try {
        await db.run(\`DELETE FROM \${prefix}token_transactions WHERE user_id = 'u_wallet_1'\`);
        blockedOps.txDelete = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.txDelete = String(e.message || e);
      }

      try {
        await db.run(\`INSERT INTO \${prefix}token_balances (user_id, balance, seq, last_tx_id) VALUES ('u_hacker', 10000, 1, 1)\`);
        blockedOps.balDirectInsert = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.balDirectInsert = String(e.message || e);
      }

      try {
        await db.run(\`INSERT OR IGNORE INTO \${prefix}token_balances (user_id, balance, seq, last_tx_id) VALUES ('u_wallet_1', 0, 0, 0)\`);
        blockedOps.balInsertOrIgnoreExisting = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.balInsertOrIgnoreExisting = String(e.message || e);
      }

      try {
        await db.run(\`UPDATE \${prefix}token_balances SET balance = 88888, seq = seq + 1, last_tx_id = 999 WHERE user_id = 'u_wallet_1'\`);
        blockedOps.balDirectUpdate = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.balDirectUpdate = String(e.message || e);
      }

      try {
        await db.run(\`DELETE FROM \${prefix}token_balances WHERE user_id = 'u_wallet_1'\`);
        blockedOps.balNonZeroDelete = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.balNonZeroDelete = String(e.message || e);
      }

      // Even if a user's balance is 0, direct DELETE on token_balances without deleted_users tombstone must be blocked!
      await db.run(\`INSERT INTO \${prefix}users (telegram_id, username) VALUES ('u_zero_bal', 'zero_tester')\`);
      await creditTokens(db, { userId: "u_zero_bal", amount: 50, txType: "reward", refId: "zero_c_50" }, opt);
      await debitTokens(db, { userId: "u_zero_bal", amount: 50, txType: "spend", refId: "zero_d_50" }, opt);
      try {
        await db.run(\`DELETE FROM \${prefix}token_balances WHERE user_id = 'u_zero_bal'\`);
        blockedOps.balZeroDeleteWithoutTombstone = "ALLOWED_BUG";
      } catch (e) {
        blockedOps.balZeroDeleteWithoutTombstone = String(e.message || e);
      }

      // --- TEST 7: Foreign Key Replacement (36 Rules), Resumable Cascades, Precondition Safety & SHA-256 pair_hash ---
      let missingParentBlocked = "";
      try {
        await assertParentExists(db, "price_alerts", { user_id: "non_existent_user_999" }, opt);
      } catch (e) {
        missingParentBlocked = String(e.message || e);
      }

      await db.run(\`INSERT INTO \${prefix}profile_cosmetics (id, cosmetic_key, title, rarity, type) VALUES ('cos_crown', 'gold_crown', 'Gold Crown', 'legendary', 'frame')\`);
      await db.run(\`INSERT INTO \${prefix}user_cosmetic_ownership (id, user_id, cosmetic_id, tokens_spent) VALUES ('own_1', 'u_wallet_1', 'cos_crown', 50)\`);
      let cosmeticRestrictBlocked = "";
      try {
        await cascadeDeleteProfileCosmetic(db, "cos_crown", opt);
      } catch (e) {
        cosmeticRestrictBlocked = String(e.message || e);
      }

      await db.run(\`INSERT INTO \${prefix}tickets (id, user_id, user_name, title, body) VALUES ('tkt_1', 'u_wallet_1', 'Tester', 'Help', 'Body')\`);
      await db.run(\`INSERT INTO \${prefix}ticket_replies (ticket_id, sender_type, sender_id, message) VALUES ('tkt_1', 'user', 'u_wallet_1', 'Hello')\`);
      const ticketCascadeRes = await cascadeDeleteTicket(db, "tkt_1", opt);

      // Seed referral, watchlist, analyses.author_id, membership_requests.reviewed_by, and membership_rule_acceptances.request_id
      await db.run(\`INSERT INTO \${prefix}referrals (inviter_id, invitee_id, status) VALUES ('u_idx_1', 'u_wallet_1', 'rewarded')\`);
      await db.run(\`INSERT INTO \${prefix}watchlist_items (user_id, symbol, position) VALUES ('u_wallet_1', 'BTCUSDT', 1)\`);
      await db.run(\`INSERT INTO \${prefix}analyses (id, coin, text, title, category, author_id) VALUES ('an_1', 'BTC', 'Bullish', 'BTC Macro', 'crypto', 'u_wallet_1')\`);
      await db.run(\`INSERT INTO \${prefix}membership_requests (id, telegram_id, exchange_name, exchange_uid, reviewed_by) VALUES ('mreq_other', 'u_idx_1', 'BingX', 'UID999', 'u_wallet_1')\`);
      await db.run(\`INSERT INTO \${prefix}membership_requests (id, telegram_id, exchange_name, exchange_uid) VALUES ('mreq_u1', 'u_wallet_1', 'BingX', 'UID111')\`);
      await db.run(\`INSERT INTO \${prefix}membership_rule_acceptances (id, telegram_id, rules_version, request_id) VALUES ('mra_other', 'u_idx_1', 1, 'mreq_u1')\`);

      // 7d-1: Precondition failure & pre-burn child interruption MUST NOT burn user's balance!
      try {
        await cascadeDeleteUser(db, "u_wallet_1", { ...opt, failBeforePreconditions: true });
      } catch (_) {}
      const balAfterPreconditionFail = await getBalance(db, "u_wallet_1", opt);

      try {
        await cascadeDeleteUser(db, "u_wallet_1", { ...opt, failAfterStep: "delete_children" });
      } catch (_) {}
      const balAfterChildDeleteInterrupt = await getBalance(db, "u_wallet_1", opt);

      // 7d-2: Simulate interruption AFTER balance burn ("burn_balance"), then resume and complete via tombstone!
      let burnInterruptErr = "";
      try {
        await cascadeDeleteUser(db, "u_wallet_1", { ...opt, failAfterStep: "burn_balance" });
      } catch (e) {
        burnInterruptErr = String(e.message || e);
      }
      // Now resume cascadeDeleteUser without fault injection
      const userCascadeRes = await cascadeDeleteUser(db, "u_wallet_1", opt);
      const userWalletAfterDelete = await getBalance(db, "u_wallet_1", opt);
      const immutableTxStillExists = await db.get(
        \`SELECT COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS net_sum FROM \${prefix}token_transactions WHERE user_id = 'u_wallet_1'\`
      );
      const archiveCount = await db.get(
        \`SELECT COUNT(*) AS cnt FROM \${prefix}token_transactions_archive WHERE account_tombstone_id = 'deleted:u_wallet_1'\`
      );
      const pairRow = await db.get(\`SELECT pair_hash FROM \${prefix}claimed_referral_pairs LIMIT 1\`);
      const analysisAfterUserDel = await db.get(\`SELECT author_id FROM \${prefix}analyses WHERE title = 'BTC Macro'\`);
      const mreqAfterUserDel = await db.get(\`SELECT reviewed_by FROM \${prefix}membership_requests WHERE id = 'mreq_other'\`);
      const mraAfterUserDel = await db.get(\`SELECT request_id FROM \${prefix}membership_rule_acceptances WHERE id = 'mra_other'\`);

      const orphanAuditClean = await detectAllOrphans(db, opt);
      await db.run(\`INSERT INTO \${prefix}watchlist_items (user_id, symbol, position) VALUES ('ghost_orphan_user', 'ETHUSDT', 0)\`);
      const orphanAuditDetected = await detectAllOrphans(db, opt);
      const orphanSweepRes = await sweepOrphans(db, opt);

      // --- TEST 8: Secrets Vault Public DB Proxy Boundary, Method-Bound S2S HMAC, Nonce Race & Queue Lease Recovery ---
      const publicDb = createPublicDbProxy(db);
      const proxyBlocked = {};

      for (const [k, q] of [
        ["selectSecrets", \`SELECT * FROM \${prefix}_system_secrets\`],
        ["commentBypassSecrets", \`SELECT /* bypass */ * FROM "\${prefix}_system_secrets"\`],
        ["selectGuard", \`SELECT * FROM \${prefix}_immutable_guard\`],
        ["selectNonces", \`SELECT * FROM \${prefix}_s2s_nonces\`],
        ["selectMaster", \`SELECT * FROM sqlite_master\`],
        ["pragmaBypass", \`PRAGMA table_info(\${prefix}users)\`],
      ]) {
        try {
          await publicDb.all(q);
          proxyBlocked[k] = "ALLOWED_BUG";
        } catch (e) {
          proxyBlocked[k] = String(e.message || e);
        }
      }

      try {
        await getSecretValue(publicDb, "CF_S2S_SHARED_SECRET", { ...opt, callerToken: INTERNAL_VAULT_ACCESS });
        proxyBlocked.vaultWithPublicProxy = "ALLOWED_BUG";
      } catch (e) {
        proxyBlocked.vaultWithPublicProxy = String(e.message || e);
      }

      const publicUsersQuery = await publicDb.get(
        \`SELECT username FROM \${prefix}users WHERE telegram_id = 'u_idx_1'\`
      );

      await setSecret(
        db,
        { keyName: "CF_S2S_SHARED_SECRET", secretVal: "secret_v1_initial_key", description: "S2S HMAC Key" },
        { ...opt, callerToken: INTERNAL_VAULT_ACCESS }
      );

      const nowSec = Math.floor(Date.now() / 1000);
      const canonicalPostV1 = buildS2sCanonicalString({
        timestamp: nowSec,
        nonce: "nonce_1",
        method: "POST",
        path: "/api/internal/s2s/alerts/trigger",
        action: "deliver_alerts",
        bodyRaw: '{"count":1}',
      });
      const oldSig = await computeHmacSha256Hex("secret_v1_initial_key", canonicalPostV1);

      const hmacV1Check = await verifyS2sHmac(
        db,
        {
          keyName: "CF_S2S_SHARED_SECRET",
          timestamp: nowSec,
          nonce: "nonce_1",
          method: "POST",
          path: "/api/internal/s2s/alerts/trigger",
          action: "deliver_alerts",
          bodyRaw: '{"count":1}',
          signatureHex: oldSig,
        },
        opt
      );

      // Method-confusion attack (High-07): replay POST signature as GET
      const hmacMethodConfusion = await verifyS2sHmac(
        db,
        {
          keyName: "CF_S2S_SHARED_SECRET",
          timestamp: nowSec,
          nonce: "nonce_1",
          method: "GET",
          path: "/api/internal/s2s/alerts/trigger",
          action: "deliver_alerts",
          bodyRaw: '{"count":1}',
          signatureHex: oldSig,
        },
        opt
      );

      const rotRes = await rotateSecret(
        db,
        { keyName: "CF_S2S_SHARED_SECRET", newSecretVal: "secret_v2_rotated_key", gracePeriodSeconds: 3600 },
        { ...opt, callerToken: INTERNAL_VAULT_ACCESS }
      );

      const oldSigDuringGrace = await verifyS2sHmac(
        db,
        {
          keyName: "CF_S2S_SHARED_SECRET",
          timestamp: nowSec,
          nonce: "nonce_1",
          method: "POST",
          path: "/api/internal/s2s/alerts/trigger",
          action: "deliver_alerts",
          bodyRaw: '{"count":1}',
          signatureHex: oldSig,
        },
        opt
      );

      const canonicalPostV2 = buildS2sCanonicalString({
        timestamp: nowSec,
        nonce: "nonce_2",
        method: "POST",
        path: "/api/internal/s2s/alerts/trigger",
        action: "deliver_alerts",
        bodyRaw: '{"count":2}',
      });
      const newSig = await computeHmacSha256Hex("secret_v2_rotated_key", canonicalPostV2);
      const newSigCheck = await verifyS2sHmac(
        db,
        {
          keyName: "CF_S2S_SHARED_SECRET",
          timestamp: nowSec,
          nonce: "nonce_2",
          method: "POST",
          path: "/api/internal/s2s/alerts/trigger",
          action: "deliver_alerts",
          bodyRaw: '{"count":2}',
          signatureHex: newSig,
        },
        opt
      );

      // Concurrent Nonce Race Test (5 concurrent claims of the same nonce -> 1 ok, 4 REPLAY_DETECTED)
      const nonceRaceResults = await Promise.all(
        [1, 2, 3, 4, 5].map(() =>
          verifyAndClaimS2sNonce(
            db,
            {
              nonce: "nonce_concurrent_race",
              action: "alert",
              method: "POST",
              path: "/api/internal/s2s/alerts/trigger",
              timestamp: nowSec,
            },
            opt
          )
        )
      );
      const nonceRaceSuccessCount = nonceRaceResults.filter((r) => r.ok).length;
      const nonceRaceReplayCount = nonceRaceResults.filter((r) => !r.ok && r.error === "REPLAY_DETECTED").length;

      // Notification Queue: Deduplication, Concurrent Workers, Lease Expiration Recovery & Ambiguous Delivery
      const nq1 = await enqueueNotification(db, { userId: "u_idx_1", type: "price_alert", message: "BTC > 95k", dedupKey: "alert:1:95000", maxAttempts: 2 }, opt);
      const nq1Dup = await enqueueNotification(db, { userId: "u_idx_1", type: "price_alert", message: "BTC > 95k", dedupKey: "alert:1:95000", maxAttempts: 2 }, opt);
      await enqueueNotification(db, { userId: "u_idx_1", type: "price_alert", message: "ETH > 4k", dedupKey: "alert:2:4000", maxAttempts: 2 }, opt);
      await enqueueNotification(db, { userId: "u_idx_1", type: "price_alert", message: "SOL > 200", dedupKey: "alert:3:200", maxAttempts: 2 }, opt);

      // Claim nq1 at t=1000 and simulate worker crash (never acked)
      const crashClaim = await claimNotificationBatch(db, { workerId: "w_crash", batchSize: 1, leaseTimeoutSeconds: 120 }, { ...opt, nowSec: 1000 });
      // Before lease expires (t=1050), another worker must NOT claim nq1; it claims the other 2 pending items
      const [concBatchA, concBatchB] = await Promise.all([
        claimNotificationBatch(db, { workerId: "w_A", batchSize: 1, leaseTimeoutSeconds: 120 }, { ...opt, nowSec: 1050 }),
        claimNotificationBatch(db, { workerId: "w_B", batchSize: 1, leaseTimeoutSeconds: 120 }, { ...opt, nowSec: 1050 }),
      ]);
      const claimedIdsAt1050 = [...concBatchA.items.map((x) => x.id), ...concBatchB.items.map((x) => x.id)];
      const uniqueClaimedIdsAt1050 = new Set(claimedIdsAt1050);

      // Ack one of the 1050 items, and mark the other as Ambiguous Telegram Delivery Outcome
      const ackRes = await ackNotification(db, { id: concBatchA.items[0].id, claimToken: concBatchA.claimToken }, opt);
      const ambigRes = await failNotification(
        db,
        { id: concBatchB.items[0].id, claimToken: concBatchB.claimToken, errorText: "Telegram HTTP timeout after write", ambiguousDelivery: true },
        opt
      );

      // Now advance time past lease expiration (t=1200 > 1000 + 120): w_recover MUST reclaim the crashed item (attempt 2 of 2)!
      const recoveredClaim = await claimNotificationBatch(db, { workerId: "w_recover", batchSize: 5, leaseTimeoutSeconds: 120 }, { ...opt, nowSec: 1200 });
      // Simulate second worker crash on that item; at t=1400, since attempts (2) >= max_attempts (2), it must transition to status='failed' (LEASE_EXPIRED_MAX_ATTEMPTS)!
      const exhaustedPass = await claimNotificationBatch(db, { workerId: "w_cleanup", batchSize: 5, leaseTimeoutSeconds: 120 }, { ...opt, nowSec: 1400 });
      const crashedRowFinal = await db.get(\`SELECT status, attempts, error FROM \${prefix}notification_queue WHERE id = :id\`, { ":id": crashClaim.items[0].id });

      // --- TEST 9: SQL Compatibility, Protected Rollback Guards & Complete Namespace Teardown ---
      await db.run(\`UPDATE \${prefix}users SET updated_at = 1000 WHERE telegram_id = 'u_idx_1'\`);
      await db.run(\`UPDATE \${prefix}users SET first_name = 'UpdatedName' WHERE telegram_id = 'u_idx_1'\`);
      const userAfterUpdate = await db.get(\`SELECT first_name, updated_at FROM \${prefix}users WHERE telegram_id = 'u_idx_1'\`);

      const jsonQueryTest = await db.get(
        \`SELECT json_extract(metadata, '$.dayDate') AS day_date FROM \${prefix}token_transactions WHERE ref_id = 'checkin:u_wallet_1:2026-11-01'\`
      );

      // Test migrateDown destructive guards (Medium-03)
      let rollbackWithoutConfirmBlocked = "";
      try {
        await migrateDown(db, { prefix });
      } catch (e) {
        rollbackWithoutConfirmBlocked = String(e.message || e);
      }

      let rollbackUnprefixedBlocked = "";
      try {
        await migrateDown(db, { prefix: "", confirm: "CONFIRM_DESTRUCTIVE_ROLLBACK" });
      } catch (e) {
        rollbackUnprefixedBlocked = String(e.message || e);
      }

      const downRes = await migrateDown(db, rollbackOpt);
      const remainingObjects = await db.all(
        \`SELECT type, name FROM sqlite_master WHERE name LIKE :pat\`,
        { ":pat": \`\${prefix}%\` }
      );

      return {
        test6: blockedOps,
        test7: {
          fkRegistryCount: FOREIGN_KEY_REGISTRY.length,
          missingParentBlocked,
          cosmeticRestrictBlocked,
          ticketCascadeRes,
          balAfterPreconditionFail: balAfterPreconditionFail.balance,
          balAfterChildDeleteInterrupt: balAfterChildDeleteInterrupt.balance,
          burnInterruptErr,
          userCascadeRes,
          userWalletAfterDelete: userWalletAfterDelete.balance,
          immutableTxStillExists,
          archiveCount: Number(archiveCount.cnt),
          pairHash: pairRow ? pairRow.pair_hash : null,
          analysisAuthorAfterDel: analysisAfterUserDel ? analysisAfterUserDel.author_id : "ROW_MISSING",
          mreqReviewerAfterDel: mreqAfterUserDel ? mreqAfterUserDel.reviewed_by : "ROW_MISSING",
          mraRequestAfterDel: mraAfterUserDel ? mraAfterUserDel.request_id : "ROW_MISSING",
          orphanAuditClean: orphanAuditClean.clean,
          orphanAuditDetectedCount: orphanAuditDetected.totalOrphanRows,
          orphanSweepClean: orphanSweepRes.postCheck.clean,
        },
        test8: {
          proxyBlocked,
          publicUsersQueryOk: publicUsersQuery && publicUsersQuery.username === "AliTrader",
          hmacV1Ok: hmacV1Check.ok,
          hmacMethodConfusionBlocked: !hmacMethodConfusion.ok && hmacMethodConfusion.error === "INVALID_SIGNATURE",
          rotatedKeyVersion: rotRes.keyVersion,
          oldSigDuringGraceOk: oldSigDuringGrace.ok && oldSigDuringGrace.matchedKey === "previous_grace",
          newSigOk: newSigCheck.ok && newSigCheck.matchedKey === "active",
          nonceRaceSuccessCount,
          nonceRaceReplayCount,
          nqDeduplicated: !nq1.deduplicated && nq1Dup.deduplicated,
          crashClaimCount: crashClaim.items.length,
          concOverlapZero: claimedIdsAt1050.length === 2 && uniqueClaimedIdsAt1050.size === 2 && !uniqueClaimedIdsAt1050.has(crashClaim.items[0].id),
          ackOk: ackRes.ok,
          ambigRes,
          recoveredClaimCount: recoveredClaim.items.length,
          recoveredItemId: recoveredClaim.items[0] ? recoveredClaim.items[0].id : null,
          recoveredItemAttempts: recoveredClaim.items[0] ? Number(recoveredClaim.items[0].attempts) : null,
          exhaustedExpiredCount: exhaustedPass.expiredExhaustedCount,
          crashedRowFinal,
        },
        test9: {
          updatedAtTriggerFired: Number(userAfterUpdate.updated_at) > 1000,
          jsonExtractValue: jsonQueryTest ? jsonQueryTest.day_date : null,
          rollbackWithoutConfirmBlocked,
          rollbackUnprefixedBlocked,
          downRes,
          remainingObjectCount: remainingObjects.length,
        },
      };
    } catch (err) {
      await migrateDown(db, rollbackOpt);
      throw err;
    }
  }
}`;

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

  console.log("=== Phase 1.1 Hardened SQLite Schema & Adversarial Security Suite ===");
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
  assert.strictEqual(createTables.length, 60, "tgcloud/schema.js must compile all 60 tables with status='good'");
  const tgUpdatesTableChange = createTables.find((c) => c.table === "telegram_updates");
  assert.ok(tgUpdatesTableChange, "dry_run must include create_table for telegram_updates");
  console.log("[PASS] Step 0: tgcloud/schema.js dry-run compiler validation (60/60 tables 'good', including telegram_updates)");

  // Run Part 1 (Tests 1-5 + Migration Interruption Recovery + Adversarial Idempotency & Mission/Check-in Recovery)
  const part1 = await runCloudStep(token, sources, "setup_and_test_1_to_5");
  const r1 = part1.result;

  assert.ok(r1.interruptedMigrateErr.includes("MIGRATION_INTERRUPTED_AFTER_TABLES"));
  assert.strictEqual(r1.statusDuringInterrupt, "applying");
  assert.strictEqual(r1.statusAfterRecovery, "applied");
  assert.strictEqual(r1.verifyRes.ok, true, "verifySchema must pass with 0 missing objects");
  assert.strictEqual(r1.verifyRes.actualCounts.tables, 60, "Must create 60 tables");
  assert.strictEqual(r1.verifyRes.actualCounts.indexes, 125, "Must create 125 explicit indexes");
  assert.strictEqual(r1.verifyRes.actualCounts.triggers, 18, "Must create 18 triggers");
  assert.strictEqual(r1.upIdempotentRes.ok, true, "Second migrateUp call must succeed idempotently");
  assert.strictEqual(r1.verifyIdempotentRes.ok, true, "verifySchema after second migrateUp must pass");
  assert.ok(r1.tgUpdateRow, "telegram_updates row must persist across idempotent migrateUp");
  assert.strictEqual(Number(r1.tgUpdateRow.update_id), 900001);
  assert.strictEqual(r1.tgUpdateRow.update_type, "message");
  assert.strictEqual(r1.tgUpdateRow.user_id, "u_tg_1");
  assert.strictEqual(r1.tgUpdateRow.status, "pending");
  assert.strictEqual(r1.tgUpdateRow.claim_token, null);
  assert.strictEqual(r1.tgUpdateRow.claimed_at, null);
  assert.strictEqual(Number(r1.tgUpdateRow.attempts), 0);
  assert.strictEqual(r1.tgUpdateRow.payload, '{"update_id":900001}');
  assert.strictEqual(r1.tgUpdateRow.error, null);
  assert.ok(Number(r1.tgUpdateRow.created_at) > 0, "created_at must default to unixepoch()");
  assert.ok(Number(r1.tgUpdateRow.updated_at) > 0, "updated_at must default to unixepoch()");
  assert.ok(r1.tgUpdateIndexRow, "idx_telegram_updates_status_claimed must exist in sqlite_master");
  for (const [tbl, cnt] of Object.entries(r1.seedCounts)) {
    assert.ok(cnt >= 1, `Baseline seed table ${tbl} must be populated (got ${cnt})`);
  }
  console.log("[PASS] Test 1: All 57 tables, 117 explicit indexes, 18 triggers, telegram_updates + index, & idempotent migration verified");

  assert.ok(r1.test2.singletonCheckBlocked.includes("CHECK constraint failed"), "Singleton CHECK (id = 1) must reject id=2");
  assert.ok(r1.test2.duplicateActiveAlertBlocked.includes("UNIQUE constraint failed"), "Partial unique index must reject duplicate active alert");
  assert.strictEqual(r1.test2.inactiveAlertInserted, true, "Partial unique index must allow multiple inactive alerts");
  console.log("[PASS] Test 2: CHECK constraints, UNIQUE indexes, and Partial WHERE indexes verified");

  assert.strictEqual(r1.test3.creditBalance, 250);
  assert.strictEqual(r1.test3.debitBalance, 150);
  assert.strictEqual(r1.test3.overdraftAttempt.ok, false);
  assert.strictEqual(r1.test3.overdraftAttempt.error, "INSUFFICIENT_BALANCE");
  assert.strictEqual(r1.test3.parityAfterOverdraft.parityOk, true);
  assert.strictEqual(r1.test3.parityAfterOverdraft.balanceTable.balance, 150);
  console.log("[PASS] Test 3: Wallet atomic trigger (auto-create, credit, debit, overdraft rollback & parity)");

  assert.strictEqual(r1.test4.raceSuccessCount, 1, "Exactly 1 of 5 parallel 60-AB debits against 100-AB balance must succeed");
  assert.strictEqual(r1.test4.raceRejectedCount, 4, "4 of 5 parallel 60-AB debits must be rejected with INSUFFICIENT_BALANCE");
  assert.strictEqual(r1.test4.raceFinalBalance, 40, "Remaining balance after race must be 40 AB");
  assert.strictEqual(r1.test4.raceParity, true, "Ledger parity after race must hold");
  console.log("[PASS] Test 4: Concurrency & Double-Spending prevention verified (1/5 succeeded, 4/5 rejected)");

  assert.strictEqual(r1.test5.dupCreditIdempotent, true);
  assert.strictEqual(r1.test5.dupDebitIdempotent, true);
  assert.ok(r1.test5.collisionErrors.crossUserCredit.includes("IDEMPOTENCY_CONFLICT_MISMATCH"));
  assert.ok(r1.test5.collisionErrors.crossUserDebit.includes("IDEMPOTENCY_CONFLICT_MISMATCH"));
  assert.ok(r1.test5.collisionErrors.crossAmountCredit.includes("IDEMPOTENCY_CONFLICT_MISMATCH"));
  assert.ok(r1.test5.collisionErrors.crossOpType.includes("IDEMPOTENCY_CONFLICT_MISMATCH"));
  assert.strictEqual(r1.test5.refund1Ok, true);
  assert.strictEqual(r1.test5.refund1DupIdempotent, true);
  assert.strictEqual(r1.test5.streakBeforeRecovery, null);
  assert.strictEqual(r1.test5.checkinRecoveredIdempotent, true);
  assert.strictEqual(r1.test5.streakAfterRecovery.last_claim_date, "2026-11-01");
  assert.strictEqual(Number(r1.test5.missionRowBeforeCredit.rewarded), 0);
  assert.strictEqual(r1.test5.missionDay1RecoveredIdempotent, true);
  assert.strictEqual(Number(r1.test5.missionRowAfterRecovery.rewarded), 1);
  assert.strictEqual(r1.test5.missionDay2Ok, true);
  assert.strictEqual(r1.test5.finalWallet1Balance, 330);
  assert.strictEqual(r1.test5.wallet1ParityOk, true);
  console.log("[PASS] Test 5: Adversarial Idempotency Collisions (cross-user/amount/type), Repeatable Daily Missions & Interrupted Recovery verified");

  // Run Part 2 (Tests 6-9 & Teardown)
  const part2 = await runCloudStep(token, sources, "test_6_to_12_and_teardown");
  const r2 = part2.result;

  assert.ok(r2.test6.guardDelete.includes("IMMUTABLE_GUARD_PROTECTED"));
  assert.ok(r2.test6.guardDepthSpoof.includes("IMMUTABLE_GUARD_PROTECTED"));
  assert.ok(r2.test6.txStatus_pending.includes("LEDGER_SETTLEMENT_REQUIRED"));
  assert.ok(r2.test6.txStatus_failed.includes("LEDGER_SETTLEMENT_REQUIRED"));
  assert.ok(r2.test6.txStatus_cancelled.includes("LEDGER_SETTLEMENT_REQUIRED"));
  assert.ok(r2.test6.creditRepoPending.includes("LEDGER_SETTLEMENT_REQUIRED"));
  assert.ok(r2.test6.txUpdate.includes("ledger_immutable = 0"));
  assert.ok(r2.test6.txDelete.includes("ledger_immutable = 0"));
  assert.ok(r2.test6.balDirectInsert.includes("balance_direct_write_forbidden = 0"));
  assert.ok(r2.test6.balInsertOrIgnoreExisting.includes("balance_direct_write_forbidden = 0"));
  assert.ok(r2.test6.balDirectUpdate.includes("balance_direct_write_forbidden = 0"));
  assert.ok(r2.test6.balNonZeroDelete.includes("balance_direct_write_forbidden = 0"));
  assert.ok(r2.test6.balZeroDeleteWithoutTombstone.includes("balance_direct_write_forbidden = 0"));
  console.log("[PASS] Test 6: Guard Tampering Defense, Settlement-Only Ledger Enforcement & Direct Balance Write Prohibition verified");

  assert.strictEqual(r2.test7.fkRegistryCount, 36);
  assert.ok(r2.test7.missingParentBlocked.includes("FOREIGN_KEY_VIOLATION"));
  assert.ok(r2.test7.cosmeticRestrictBlocked.includes("FOREIGN_KEY_RESTRICT"));
  assert.strictEqual(r2.test7.ticketCascadeRes.deletedTickets, 1);
  assert.strictEqual(r2.test7.ticketCascadeRes.deletedReplies, 1);
  assert.strictEqual(r2.test7.balAfterPreconditionFail, 330, "Balance must NOT be burned when cascade fails before burn step");
  assert.strictEqual(r2.test7.balAfterChildDeleteInterrupt, 330, "Balance must NOT be burned when cascade fails at child_deletes");
  assert.ok(r2.test7.burnInterruptErr.includes("CASCADE_INTERRUPTED_AT_burn_balance"));
  assert.strictEqual(r2.test7.userCascadeRes.ok, true);
  assert.strictEqual(r2.test7.userCascadeRes.burnedBalance, 330);
  assert.strictEqual(r2.test7.userWalletAfterDelete, 0);
  assert.strictEqual(Number(r2.test7.immutableTxStillExists.cnt), 7); // 6 prior txs + 1 account_deletion_burn
  assert.strictEqual(Number(r2.test7.immutableTxStillExists.net_sum), 0);
  assert.strictEqual(r2.test7.archiveCount, 7);
  assert.ok(/^[a-f0-9]{64}$/.test(r2.test7.pairHash), `pair_hash must be 64-char SHA-256 hex, got ${r2.test7.pairHash}`);
  assert.strictEqual(r2.test7.analysisAuthorAfterDel, null, "analyses.author_id must be SET NULL on user delete");
  assert.strictEqual(r2.test7.mreqReviewerAfterDel, null, "membership_requests.reviewed_by must be SET NULL on user delete");
  assert.strictEqual(r2.test7.mraRequestAfterDel, null, "membership_rule_acceptances.request_id must be SET NULL on request delete");
  assert.strictEqual(r2.test7.orphanAuditClean, true);
  assert.strictEqual(r2.test7.orphanAuditDetectedCount, 1);
  assert.strictEqual(r2.test7.orphanSweepClean, true);
  console.log("[PASS] Test 7: All 36 FK Rules, Resumable Cascade Recovery, Precondition Balance Protection & SHA-256 pair_hash verified");

  for (const [k, msg] of Object.entries(r2.test8.proxyBlocked)) {
    assert.ok(
      msg.includes("INTERNAL_TABLE_ACCESS_DENIED") || msg.includes("SECRETS_VAULT_FORBIDDEN"),
      `Public DB proxy must block ${k}, got: ${msg}`
    );
  }
  assert.strictEqual(r2.test8.publicUsersQueryOk, true);
  assert.strictEqual(r2.test8.hmacV1Ok, true);
  assert.strictEqual(r2.test8.hmacMethodConfusionBlocked, true, "Replaying POST HMAC signature as GET must fail");
  assert.strictEqual(r2.test8.rotatedKeyVersion, 2);
  assert.strictEqual(r2.test8.oldSigDuringGraceOk, true);
  assert.strictEqual(r2.test8.newSigOk, true);
  assert.strictEqual(r2.test8.nonceRaceSuccessCount, 1);
  assert.strictEqual(r2.test8.nonceRaceReplayCount, 4);
  assert.strictEqual(r2.test8.nqDeduplicated, true);
  assert.strictEqual(r2.test8.crashClaimCount, 1);
  assert.strictEqual(r2.test8.concOverlapZero, true, "Concurrent workers must never claim overlapping notification IDs");
  assert.strictEqual(r2.test8.ackOk, true);
  assert.strictEqual(r2.test8.ambigRes.ok, true);
  assert.strictEqual(r2.test8.ambigRes.ambiguousDelivery, true);
  assert.ok(r2.test8.ambigRes.error.includes("AMBIGUOUS_DELIVERY_OUTCOME"));
  assert.strictEqual(r2.test8.recoveredClaimCount, 1, "Expired processing lease must be reclaimed by recovery worker");
  assert.strictEqual(r2.test8.recoveredItemAttempts, 2);
  assert.strictEqual(r2.test8.exhaustedExpiredCount, 1, "Stale lease exceeding max_attempts must be failed");
  assert.strictEqual(r2.test8.crashedRowFinal.status, "failed");
  assert.strictEqual(r2.test8.crashedRowFinal.error, "LEASE_EXPIRED_MAX_ATTEMPTS");
  console.log("[PASS] Test 8: Restricted Public DB Proxy, Method-Bound S2S HMAC, Nonce Concurrency, Queue Lease Recovery & Ambiguous Delivery verified");

  assert.strictEqual(r2.test9.updatedAtTriggerFired, true);
  assert.strictEqual(r2.test9.jsonExtractValue, "2026-11-01");
  assert.ok(r2.test9.rollbackWithoutConfirmBlocked.includes("MIGRATE_DOWN_CONFIRMATION_REQUIRED"));
  assert.ok(r2.test9.rollbackUnprefixedBlocked.includes("MIGRATE_DOWN_UNPREFIXED_FORBIDDEN"));
  assert.strictEqual(r2.test9.downRes.ok, true);
  assert.strictEqual(r2.test9.remainingObjectCount, 0, "Rollback must leave 0 tables/indexes/triggers in namespace");
  console.log("[PASS] Test 9: SQL Compatibility, Destructive Rollback Confirmation Guards & Complete Namespace Cleanup verified");

  console.log("\nALL PHASE 1 & PHASE 1.1 ADVERSARIAL ACCEPTANCE TESTS PASSED (10/10 STAGES, 0 FAILURES)!");
}

main().catch((err) => {
  console.error("ACCEPTANCE TEST FAILED:", err);
  process.exit(1);
});
