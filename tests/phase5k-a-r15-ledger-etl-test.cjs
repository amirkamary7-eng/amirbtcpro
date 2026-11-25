"use strict";

/**
 * Phase 5K-A-R15 — Ledger ETL Collision Resolution & Idempotent Replay Test Suite
 *
 * Verifies the Alternative B Ledger ETL transformation and idempotent SQLite replay:
 * 1. All 345 rows pass transformation preview (IDs 1..346 with id=3 absent).
 * 2. All 345 non-null target `ref_id` values are globally unique.
 * 3. Exactly 51 rows are transformed (50 `daily_claim` + 1 `bonus_reward` row ID 19).
 * 4. Exactly 294 rows remain unchanged (including row ID 21 `wheel_reward`).
 * 5. All original references are recoverable via `metadata.legacy_ref_id` / `recoverOriginalLedgerRefId`.
 * 6. All IDs, amounts, user IDs, tx_types, timestamps, statuses, and original metadata fields remain unchanged.
 * 7. Legacy `daily_claim` rows are never converted to `daily_checkin`.
 * 8. Replay order remains strictly `id ASC`.
 * 9. All 10 user balances, `seq`, and `last_tx_id` match the R14 baseline (total balance = 2,280, total seq = 345).
 * 10. Identical rerun is safe (`insertedCount = 0, skippedCount = 345`, zero trigger double-application).
 * 11. Conflicting existing row causes a hard failure (`ETL_IDEMPOTENCY_CONFLICT_MISMATCH`).
 * 12. Unexpected unique collision causes a hard failure (`ETL_TARGET_REF_ID_COLLISION` / `ETL_UNIQUE_CONSTRAINT_COLLISION`).
 * 13. Interrupted replay and resume preserve exact balances.
 * 14. Existing daily-check-in validators (`validateCheckinMetadataStrict`, `reconstructStreakFromLedger`, `claimDailyCheckin`) remain green.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const sqliteSqlPath = path.join(__dirname, "..", "scripts", "sqlite-schema.sql");
const sqliteSqlSrc = fs.readFileSync(sqliteSqlPath, "utf8");

function createSqliteAdapter(sqliteDb) {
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
    sqliteDb,
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        sqliteDb.exec(trimmed);
        return { rowsAffected: 1, lastInsertRowid: 0 };
      }
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      if (/^\s*INSERT\b[\s\S]*\bRETURNING\b/i.test(trimmed)) {
        const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
        return {
          rows,
          rowsAffected: rows.length,
          lastInsertRowid: rows[0]?.id ?? 0,
        };
      }
      const info = stmt.run(bound);
      return {
        rowsAffected: Number(info.changes ?? 0),
        lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      };
    },
    async get(sql, params) {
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

function createFreshInMemoryDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(sqliteSqlSrc);
  sqlite.exec(`
    INSERT OR IGNORE INTO _immutable_guard (id, ledger_immutable, balance_direct_write_forbidden, ledger_trigger_depth)
    VALUES (1, 0, 0, 0);
  `);
  return createSqliteAdapter(sqlite);
}

/**
 * Deterministically constructs the 345-row R14 source fixture matching all R13/R14 live audit invariants:
 * - 345 rows total, IDs 1..346 with id=3 absent.
 * - 8 duplicated non-null `ref_id` groups (18 affected rows, 10 excess collision rows):
 *   * 7 multi-user `daily_claim` collision groups (16 rows, 9 excess rows)
 *   * 1 cross-type `bonus_reward` (id=19) / `wheel_reward` (id=21) collision on `wheel_831704732_2026-07-24_7`
 * - 34 additional single-user `daily_claim` rows (total = 50 `daily_claim` rows with variable historical amounts).
 * - 294 non-transformed rows (including id=21 `wheel_reward`, genuine `daily_checkin` rows, wheel/mission/referral rewards, and debits).
 * - Exact 10-user R14 baseline `balance` (sum = 2,280), `seq` (sum = 345), and `last_tx_id` (`MAX(id)` per user).
 */
function buildR14CanonicalSourceDataset() {
  const BASE_EPOCH = 1753660800; // 2026-07-28T00:00:00Z
  const rowsById = new Map();

  function setRow(id, { user_id, amount, tx_type, source, ref_id, description, metadata, created_at }) {
    if (rowsById.has(id)) {
      throw new Error(`Fixture construction error: duplicate id=${id}`);
    }
    const ts = created_at ?? BASE_EPOCH + id * 3600;
    rowsById.set(id, {
      id,
      user_id: String(user_id),
      amount: Number(amount),
      tx_type: String(tx_type),
      description: description === undefined ? `${tx_type} #${id}` : description,
      ref_id: String(ref_id),
      created_at: ts,
      status: "completed",
      source: String(source),
      metadata: metadata === undefined ? { source_tx_seq: id } : metadata,
      updated_at: ts + 5,
    });
  }

  // 1. Exact 18 rows in the 8 R14 collision groups:
  // Group 1: daily_2026-07-28 (2 rows)
  setRow(7, {
    user_id: "8648062741",
    amount: 10,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-07-28",
    description: "Daily reward claim (2026-07-28)",
    metadata: { streak: 1, claim_date: "2026-07-28" },
  });
  setRow(8, {
    user_id: "831704732",
    amount: 10,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-07-28",
    description: "Daily reward claim (2026-07-28)",
    metadata: { streak: 1, claim_date: "2026-07-28" },
  });

  // Group 2: wheel_831704732_2026-07-24_7 (2 rows: cross-type bonus_reward id=19 vs wheel_reward id=21)
  setRow(19, {
    user_id: "831704732",
    amount: 1,
    tx_type: "bonus_reward",
    source: "bonus",
    ref_id: "wheel_831704732_2026-07-24_7",
    description: "Wheel bonus reward",
    metadata: { spin_id: 7, bonus_origin: "wheel" },
  });
  setRow(21, {
    user_id: "831704732",
    amount: 1,
    tx_type: "wheel_reward",
    source: "wheel",
    ref_id: "wheel_831704732_2026-07-24_7",
    description: "Wheel spin reward",
    metadata: { spin_id: 7, segment: 2 },
  });

  // Group 3: daily_2026-08-23 (2 rows)
  setRow(110, {
    user_id: "831704732",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-08-23",
    description: "Daily reward claim (2026-08-23)",
    metadata: { streak: 2, claim_date: "2026-08-23" },
  });
  setRow(115, {
    user_id: "7489650456",
    amount: 1,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-08-23",
    description: "Daily reward claim (2026-08-23)",
    metadata: { streak: 1, claim_date: "2026-08-23" },
  });

  // Group 4: daily_2026-08-26 (2 rows)
  setRow(123, {
    user_id: "7489650456",
    amount: 1,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-08-26",
    description: "Daily reward claim (2026-08-26)",
    metadata: { streak: 1, claim_date: "2026-08-26" },
  });
  setRow(125, {
    user_id: "8729901714",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-08-26",
    description: "Daily reward claim (2026-08-26)",
    metadata: { streak: 2, claim_date: "2026-08-26" },
  });

  // Group 5: daily_2026-09-07 (2 rows)
  setRow(147, {
    user_id: "831704732",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-07",
    description: "Daily reward claim (2026-09-07)",
    metadata: { streak: 2, claim_date: "2026-09-07" },
  });
  setRow(149, {
    user_id: "8729901714",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-07",
    description: "Daily reward claim (2026-09-07)",
    metadata: { streak: 2, claim_date: "2026-09-07" },
  });

  // Group 6: daily_2026-09-08 (2 rows)
  setRow(152, {
    user_id: "831704732",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-08",
    description: "Daily reward claim (2026-09-08)",
    metadata: { streak: 3, claim_date: "2026-09-08" },
  });
  setRow(158, {
    user_id: "7489650456",
    amount: 1,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-08",
    description: "Daily reward claim (2026-09-08)",
    metadata: { streak: 1, claim_date: "2026-09-08" },
  });

  // Group 7: daily_2026-09-09 (3 rows)
  setRow(160, {
    user_id: "831704732",
    amount: 5,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-09",
    description: "Daily reward claim (2026-09-09)",
    metadata: { streak: 4, claim_date: "2026-09-09" },
  });
  setRow(162, {
    user_id: "8729901714",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-09",
    description: "Daily reward claim (2026-09-09)",
    metadata: { streak: 3, claim_date: "2026-09-09" },
  });
  setRow(165, {
    user_id: "7489650456",
    amount: 3,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-09",
    description: "Daily reward claim (2026-09-09)",
    metadata: { streak: 2, claim_date: "2026-09-09" },
  });

  // Group 8: daily_2026-09-14 (3 rows)
  setRow(187, {
    user_id: "831704732",
    amount: 15,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-14",
    description: "Daily reward claim (2026-09-14)",
    metadata: { streak: 7, claim_date: "2026-09-14" },
  });
  setRow(190, {
    user_id: "8729901714",
    amount: 2,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-14",
    description: "Daily reward claim (2026-09-14)",
    metadata: { streak: 1, claim_date: "2026-09-14" },
  });
  setRow(191, {
    user_id: "7489650456",
    amount: 1,
    tx_type: "daily_claim",
    source: "daily",
    ref_id: "daily_2026-09-14",
    description: "Daily reward claim (2026-09-14)",
    metadata: { streak: 1, claim_date: "2026-09-14" },
  });

  // 2. Pin exact `last_tx_id` rows for all 10 users (8648062741 is already pinned at id=7):
  // - 7027244823: balance=5, seq=1, last_tx_id=96
  setRow(96, {
    user_id: "7027244823",
    amount: 5,
    tx_type: "welcome_bonus",
    source: "system",
    ref_id: "welcome:7027244823",
  });

  // - 7402947645: balance=20, seq=3, last_tx_id=226 (ids: 60, 140, 226 -> 5 + 5 + 10 = 20)
  setRow(60, {
    user_id: "7402947645",
    amount: 5,
    tx_type: "wheel_reward",
    source: "wheel",
    ref_id: "wheel_7402947645_2026-08-05_1",
  });
  setRow(140, {
    user_id: "7402947645",
    amount: 5,
    tx_type: "mission_reward",
    source: "mission_engine",
    ref_id: "mission:7402947645:read_news:2026-08-29",
  });
  setRow(226, {
    user_id: "7402947645",
    amount: 10,
    tx_type: "daily_checkin",
    source: "daily_checkin",
    ref_id: "checkin:7402947645:2026-10-01",
    description: "Daily check-in reward (2026-10-01)",
    metadata: { dayDate: "2026-10-01", baseReward: 10, bonusReward: 0 },
  });

  // - 104171799: balance=25, seq=4, last_tx_id=232 (ids: 50, 100, 180, 232 -> 5 + 5 + 5 + 10 = 25)
  setRow(50, {
    user_id: "104171799",
    amount: 5,
    tx_type: "wheel_reward",
    source: "wheel",
    ref_id: "wheel_104171799_2026-08-01_1",
  });
  setRow(100, {
    user_id: "104171799",
    amount: 5,
    tx_type: "wheel_reward",
    source: "wheel",
    ref_id: "wheel_104171799_2026-08-19_2",
  });
  setRow(180, {
    user_id: "104171799",
    amount: 5,
    tx_type: "mission_reward",
    source: "mission_engine",
    ref_id: "mission:104171799:view_analysis:2026-09-12",
  });
  setRow(232, {
    user_id: "104171799",
    amount: 10,
    tx_type: "daily_checkin",
    source: "daily_checkin",
    ref_id: "checkin:104171799:2026-10-02",
    description: "Daily check-in reward (2026-10-02)",
    metadata: { dayDate: "2026-10-02", baseReward: 10, bonusReward: 0 },
  });

  // - 849372102: balance=15, seq=3, last_tx_id=313 (ids: 200, 250, 313 -> 5 + 5 + 5 = 15)
  setRow(200, {
    user_id: "849372102",
    amount: 5,
    tx_type: "wheel_reward",
    source: "wheel",
    ref_id: "wheel_849372102_2026-09-18_1",
  });
  setRow(250, {
    user_id: "849372102",
    amount: 5,
    tx_type: "wheel_reward",
    source: "wheel",
    ref_id: "wheel_849372102_2026-10-05_2",
  });
  setRow(313, {
    user_id: "849372102",
    amount: 5,
    tx_type: "mission_reward",
    source: "mission_engine",
    ref_id: "mission:849372102:daily_active:2026-10-20",
  });

  // - 439922435: balance=5, seq=1, last_tx_id=314
  setRow(314, {
    user_id: "439922435",
    amount: 5,
    tx_type: "welcome_bonus",
    source: "system",
    ref_id: "welcome:439922435",
  });

  // Collect all remaining available IDs from 1..346 (excluding 3 and already-assigned IDs)
  // Reserve 325 (last_tx_id for 5223513516), 327 (last_tx_id for 8729901714),
  // 332 (last_tx_id for 7489650456), and 346 (last_tx_id for 831704732).
  const reservedLastIds = new Set([325, 327, 332, 346]);
  const poolBelow325 = [];
  const pool326 = [326];
  const pool328To331 = [328, 329, 330, 331];
  const pool333To345 = [];

  for (let id = 1; id <= 324; id++) {
    if (id === 3) continue;
    if (!rowsById.has(id) && !reservedLastIds.has(id)) {
      poolBelow325.push(id);
    }
  }
  for (let id = 333; id <= 345; id++) {
    pool333To345.push(id);
  }

  // Remaining counts needed:
  // - 5223513516: needs 19 total -> 18 from poolBelow325 + id=325
  // - 8729901714: needs 51 total -> already has 4 colliding -> needs 46 from (poolBelow325 + pool326) + id=327
  // - 7489650456: needs 48 total -> already has 5 colliding -> needs 42 from (poolBelow325 + pool328To331) + id=332
  // - 831704732: needs 214 total -> already has 8 (7 colliding daily_claim + id=19 + id=21 = 9 rows!) -> needs 204 from remaining + id=346
  const ids522 = [...poolBelow325.splice(0, 18), 325];
  const ids872 = [...poolBelow325.splice(0, 45), ...pool326, 327];
  const ids748 = [...poolBelow325.splice(0, 38), ...pool328To331, 332];
  const ids831 = [...poolBelow325, ...pool333To345, 346];

  assert.strictEqual(ids522.length, 19);
  assert.strictEqual(ids872.length, 47); // 47 + 4 colliding = 51
  assert.strictEqual(ids748.length, 43); // 43 + 5 colliding = 48
  assert.strictEqual(ids831.length, 206); // 206 + 8 colliding = 214

  // 3. Assign the remaining 34 single-user `daily_claim` rows (so 16 colliding + 34 single-user = 50 `daily_claim` rows)
  // Use 34 distinct dates in July/August/September 2026 that do not overlap with the 7 multi-user dates.
  const singleUserDailyDates = [
    "2026-07-15", "2026-07-16", "2026-07-17", "2026-07-18", "2026-07-19",
    "2026-07-20", "2026-07-21", "2026-07-22", "2026-07-23", "2026-07-24",
    "2026-07-25", "2026-07-26", "2026-07-27", "2026-07-29", "2026-07-30",
    "2026-07-31", "2026-08-01", "2026-08-02", "2026-08-03", "2026-08-04",
    "2026-08-05", "2026-08-06", "2026-08-07", "2026-08-08", "2026-08-09",
    "2026-08-10", "2026-08-11", "2026-08-12", "2026-08-13", "2026-08-14",
    "2026-08-15", "2026-08-16", "2026-08-17", "2026-08-18",
  ];
  // Historical variable amounts (including 1, 2, 3, 5, 9, 10, 15, 27, 45, 75 from R14 audit)
  const singleDailyAmounts = [
    1, 2, 3, 5, 9, 10, 15, 27, 45, 75,
    2, 3, 5, 9, 10, 15, 27, 1, 2, 3,
    5, 9, 10, 15, 1, 2, 3, 5, 2, 2,
    2, 2, 2, 2,
  ];
  assert.strictEqual(singleUserDailyDates.length, 34);
  assert.strictEqual(singleDailyAmounts.length, 34);

  // Helper to populate a user's remaining IDs so their sum equals exact targetSum
  function populateUserTransactions(userId, ids, targetRemainingSum, singleDailySlice, debitSpecs = []) {
    const debitByIndex = new Map(debitSpecs.map((d) => [d.index, d]));
    let sumSoFar = 0;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const isLast = i === ids.length - 1;
      const remainingSlots = ids.length - 1 - i;

      if (i < singleDailySlice.length) {
        const { dateStr, amount } = singleDailySlice[i];
        sumSoFar += amount;
        setRow(id, {
          user_id: userId,
          amount,
          tx_type: "daily_claim",
          source: "daily",
          ref_id: `daily_${dateStr}`,
          description: `Daily reward claim (${dateStr})`,
          metadata: { streak: (i % 7) + 1, claim_date: dateStr, historical_tier: "v1" },
        });
      } else if (!isLast && debitByIndex.has(i)) {
        const debit = debitByIndex.get(i);
        assert.ok(debit.amount < 0, "Debit spec amount must be negative");
        sumSoFar += debit.amount;
        setRow(id, {
          user_id: userId,
          amount: debit.amount,
          tx_type: debit.tx_type,
          source: debit.source,
          ref_id: debit.ref_id || `${debit.tx_type}:${userId}:${id}`,
          description: debit.description || `${debit.tx_type} #${id}`,
          metadata: debit.metadata || { debit_seq: id, reason: debit.tx_type },
        });
      } else if (!isLast) {
        // Reserve at least 1 per remaining slot so the final transaction is a clean positive integer
        const maxSafe = targetRemainingSum - sumSoFar - remainingSlots;
        const amt = Math.min(5, Math.max(1, maxSafe));
        sumSoFar += amt;
        setRow(id, {
          user_id: userId,
          amount: amt,
          tx_type: "wheel_reward",
          source: "wheel",
          ref_id: `wheel_${userId}_id_${id}`,
          description: `Wheel spin reward #${id}`,
          metadata: { spin_id: id, wheel_version: "1.0.0" },
        });
      } else {
        const finalAmt = targetRemainingSum - sumSoFar;
        assert.ok(finalAmt > 0, `Final amount for user ${userId} must be > 0, got ${finalAmt}`);
        sumSoFar += finalAmt;
        setRow(id, {
          user_id: userId,
          amount: finalAmt,
          tx_type: "mission_reward",
          source: "mission_engine",
          ref_id: `mission:${userId}:final_${id}:2026-10-25`,
          description: `Mission completion reward #${id}`,
          metadata: { missionId: `final_${id}`, category: "general" },
        });
      }
    }
    assert.strictEqual(sumSoFar, targetRemainingSum);
  }

  // Partition the 34 single-user daily_claim rows across 831704732 (24 rows), 8729901714 (6 rows), 7489650456 (4 rows)
  const singleDailyItems = singleUserDailyDates.map((dateStr, idx) => ({
    dateStr,
    amount: singleDailyAmounts[idx],
  }));

  // 5223513516: total balance = 93 (0 colliding rows -> targetRemainingSum = 93)
  populateUserTransactions("5223513516", ids522, 93, []);

  // 8729901714: total balance = 407 (4 colliding rows sum = 8 -> targetRemainingSum = 399)
  // Includes a historical negative debit (-5 alert_spend) after accumulating positive balance
  populateUserTransactions("8729901714", ids872, 399, singleDailyItems.slice(24, 30), [
    {
      index: 20,
      amount: -5,
      tx_type: "alert_spend",
      source: "alert_engine",
      description: "Extra price alert quota spend",
      metadata: { alert_type: "price_target", cost: 5 },
    },
  ]);

  // 7489650456: total balance = 215 (5 colliding rows sum = 7 -> targetRemainingSum = 208)
  populateUserTransactions("7489650456", ids748, 208, singleDailyItems.slice(30, 34));

  // 831704732: total balance = 1485 (8 colliding rows sum = 38 -> targetRemainingSum = 1447)
  // Includes two historical negative debits (-5 alert_spend, -15 vpn_purchase)
  populateUserTransactions("831704732", ids831, 1447, singleDailyItems.slice(0, 24), [
    {
      index: 50,
      amount: -5,
      tx_type: "alert_spend",
      source: "alert_engine",
      description: "Extra price alert quota spend",
      metadata: { alert_type: "percent_change", cost: 5 },
    },
    {
      index: 100,
      amount: -15,
      tx_type: "vpn_purchase",
      source: "reward_store",
      description: "VPN plan purchase debit",
      metadata: { plan_id: "vpn_7d", cost_ab: 15 },
    },
  ]);

  const sortedRows = [...rowsById.values()].sort((a, b) => a.id - b.id);
  assert.strictEqual(sortedRows.length, 345, "Canonical R14 dataset must contain 345 rows");
  assert.strictEqual(rowsById.has(3), false, "id=3 must be absent as in live PG");
  assert.strictEqual(sortedRows[0].id, 1);
  assert.strictEqual(sortedRows[sortedRows.length - 1].id, 346);

  return sortedRows;
}

describe("Phase 5K-A-R15 — Ledger ETL Transformation & Idempotent Replay Verification Suite", async () => {
  const {
    MAX_ETL_EPOCH_SECONDS,
    R14_BASELINE_BALANCES,
    R14_CONFLICTING_BONUS_TX_ID,
    R14_CONFLICTING_WHEEL_TX_ID,
    R14_CONFLICTING_WHEEL_REF_ID,
    normalizeEtlEpochTimestamp,
    transformLedgerTransactionForEtl,
    recoverOriginalLedgerRefId,
    previewLedgerEtlTransformation,
    assertLedgerEtlRowMatchesExisting,
    replayLedgerTransactionsEtl,
    runAuthorizedLedgerEtlMigration,
    verifyLedgerEtlBalanceParity,
    verifyUserLedgerParity,
    validateCheckinMetadataStrict,
    reconstructStreakFromLedger,
    claimDailyCheckin,
  } = await import("../tgcloud/lib/wallet-ledger.js");

  const canonicalSourceRows = buildR14CanonicalSourceDataset();

  it("1. Pre-ETL source dataset matches exact R13/R14 baseline facts (345 rows, 8 duplicate ref_id groups, 18 colliding rows, 10 excess rows)", () => {
    assert.strictEqual(canonicalSourceRows.length, 345);

    const refGroups = new Map();
    for (const r of canonicalSourceRows) {
      assert.ok(r.ref_id && typeof r.ref_id === "string");
      const list = refGroups.get(r.ref_id) || [];
      list.push(r);
      refGroups.set(r.ref_id, list);
    }

    const duplicateGroups = [...refGroups.entries()].filter(([, list]) => list.length > 1);
    const affectedRowsCount = duplicateGroups.reduce((acc, [, list]) => acc + list.length, 0);
    const excessRowsCount = duplicateGroups.reduce((acc, [, list]) => acc + (list.length - 1), 0);

    assert.strictEqual(duplicateGroups.length, 8, "Must have exactly 8 duplicate ref_id groups in source");
    assert.strictEqual(affectedRowsCount, 18, "Must have exactly 18 affected rows across the 8 groups");
    assert.strictEqual(excessRowsCount, 10, "Must have exactly 10 excess collision rows");

    const dailyClaims = canonicalSourceRows.filter((r) => r.tx_type === "daily_claim");
    assert.strictEqual(dailyClaims.length, 50, "Must have exactly 50 historical daily_claim rows");

    const debitRows = canonicalSourceRows.filter((r) => r.amount < 0);
    assert.strictEqual(debitRows.length, 3, "Canonical dataset includes 3 negative-amount debit rows");
  });

  it("2. All 345 rows pass transformation preview with 345 globally unique target ref_ids, 51 transformed rows, and 294 unchanged rows", () => {
    const preview = previewLedgerEtlTransformation(canonicalSourceRows);

    assert.strictEqual(preview.ok, true);
    assert.strictEqual(preview.totalRows, 345, "All 345 rows must pass transformation preview");
    assert.strictEqual(preview.uniqueTargetRefIds, 345, "All 345 target ref_id values must be globally unique");
    assert.strictEqual(preview.transformedCount, 51, "Exactly 51 rows must be transformed");
    assert.strictEqual(preview.dailyClaimTransformedCount, 50, "All 50 daily_claim rows must be transformed");
    assert.strictEqual(preview.bonusRewardTransformedCount, 1, "Conflicting bonus_reward row ID 19 must be transformed");
    assert.strictEqual(preview.unchangedCount, 294, "Exactly 294 rows must remain unchanged");

    // Verify Row 19 (bonus_reward) vs Row 21 (wheel_reward)
    const row19Detail = preview.details.find((d) => d.row.id === R14_CONFLICTING_BONUS_TX_ID);
    const row21Detail = preview.details.find((d) => d.row.id === R14_CONFLICTING_WHEEL_TX_ID);

    assert.ok(row19Detail && row21Detail);
    assert.strictEqual(row19Detail.transformed, true);
    assert.strictEqual(row19Detail.row.tx_type, "bonus_reward");
    assert.strictEqual(row19Detail.originalRefId, R14_CONFLICTING_WHEEL_REF_ID);
    assert.strictEqual(row19Detail.targetRefId, `bonus:${R14_CONFLICTING_WHEEL_REF_ID}`);
    assert.strictEqual(row19Detail.metadataObject.legacy_ref_id, R14_CONFLICTING_WHEEL_REF_ID);
    assert.strictEqual(row19Detail.metadataObject.spin_id, 7);

    assert.strictEqual(row21Detail.transformed, false);
    assert.strictEqual(row21Detail.row.tx_type, "wheel_reward");
    assert.strictEqual(row21Detail.row.ref_id, R14_CONFLICTING_WHEEL_REF_ID);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(row21Detail.metadataObject, "legacy_ref_id"),
      false,
      "Row 21 (wheel_reward) must remain untouched without legacy_ref_id"
    );

    // Verify all 50 daily_claim rows match `daily:<user_id>:YYYY-MM-DD` and preserve tx_type = 'daily_claim'
    const dailyDetails = preview.details.filter((d) => d.row.tx_type === "daily_claim");
    assert.strictEqual(dailyDetails.length, 50);
    for (const d of dailyDetails) {
      assert.strictEqual(d.transformed, true);
      assert.match(d.targetRefId, new RegExp(`^daily:${d.row.user_id}:\\d{4}-\\d{2}-\\d{2}$`));
      assert.strictEqual(d.metadataObject.legacy_ref_id, d.originalRefId);
      assert.notStrictEqual(d.row.tx_type, "daily_checkin", "daily_claim must never be converted to daily_checkin");
    }
  });

  it("3. All original references are recoverable and all IDs, amounts, timestamps, statuses, and original metadata keys are preserved", () => {
    const preview = previewLedgerEtlTransformation(canonicalSourceRows);
    const sourceById = new Map(canonicalSourceRows.map((r) => [r.id, r]));

    for (const detail of preview.details) {
      const src = sourceById.get(detail.row.id);
      assert.ok(src);

      // Exact preservation of core fields
      assert.strictEqual(detail.row.id, src.id, `ID must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.user_id, src.user_id, `user_id must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.amount, src.amount, `amount must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.tx_type, src.tx_type, `tx_type must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.description, src.description, `description must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.created_at, src.created_at, `created_at must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.updated_at, src.updated_at, `updated_at must be unchanged for tx ${src.id}`);
      assert.strictEqual(detail.row.status, "completed");
      assert.strictEqual(detail.row.source, src.source);

      // Original metadata fields preserved
      const parsedTargetMeta = JSON.parse(detail.row.metadata);
      for (const [k, v] of Object.entries(src.metadata)) {
        assert.deepStrictEqual(
          parsedTargetMeta[k],
          v,
          `Original metadata key "${k}" must be preserved on tx ${src.id}`
        );
      }

      // Recoverability of original ref_id
      const recovered = recoverOriginalLedgerRefId(detail.row);
      assert.strictEqual(recovered, src.ref_id, `Original ref_id must be recoverable for tx ${src.id}`);
    }
  });

  it("4. Replay order remains strictly id ASC even when source input is shuffled, and all 10 user balances, seq, and last_tx_id match R14 baseline", async () => {
    const db = createFreshInMemoryDb();

    // Reverse/shuffle copy of canonicalSourceRows to prove replay sorting is strictly id ASC
    const reversedInput = [...canonicalSourceRows].reverse();
    const replayRes = await runAuthorizedLedgerEtlMigration(db, reversedInput);

    assert.strictEqual(replayRes.ok, true);
    assert.strictEqual(replayRes.totalRows, 345);
    assert.strictEqual(replayRes.insertedCount, 345);
    assert.strictEqual(replayRes.skippedCount, 0);
    assert.strictEqual(replayRes.transformedCount, 51);
    assert.strictEqual(replayRes.unchangedCount, 294);

    // Verify replay order is strictly id ASC
    for (let i = 1; i < replayRes.replayedIds.length; i++) {
      assert.ok(
        replayRes.replayedIds[i] > replayRes.replayedIds[i - 1],
        `Replay order must be strictly ascending: ${replayRes.replayedIds[i]} <= ${replayRes.replayedIds[i - 1]}`
      );
    }

    // Verify all 10 user balances, seq, and last_tx_id match the R14 baseline
    const parity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(parity.parityOk, true);
    assert.strictEqual(parity.userCount, 10);
    assert.strictEqual(parity.totalBalance, 2280);
    assert.strictEqual(parity.totalSeq, 345);
    assert.deepStrictEqual(parity.balances, R14_BASELINE_BALANCES);

    // Verify all 345 persisted rows in SQLite have recoverable original ref_ids
    const persistedRows = await db.all(`SELECT * FROM token_transactions ORDER BY id ASC`);
    assert.strictEqual(persistedRows.length, 345);
    for (let i = 0; i < persistedRows.length; i++) {
      assert.strictEqual(
        recoverOriginalLedgerRefId(persistedRows[i]),
        canonicalSourceRows[i].ref_id
      );
    }
  });

  it("5. Identical rerun is safe: skips all 345 identical rows without firing triggers or changing balances", async () => {
    const db = createFreshInMemoryDb();

    const firstRun = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows);
    assert.strictEqual(firstRun.insertedCount, 345);
    assert.strictEqual(firstRun.skippedCount, 0);

    const secondRun = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows);
    assert.strictEqual(secondRun.ok, true);
    assert.strictEqual(secondRun.insertedCount, 0, "Identical rerun must insert 0 rows");
    assert.strictEqual(secondRun.skippedCount, 345, "Identical rerun must verify and skip all 345 rows");

    const parityAfterRerun = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(parityAfterRerun.parityOk, true);
    assert.strictEqual(parityAfterRerun.totalBalance, 2280);
    assert.strictEqual(parityAfterRerun.totalSeq, 345);
  });

  it("6. Conflicting existing row with same ID causes a hard failure (never blindly uses INSERT OR IGNORE)", async () => {
    const db = createFreshInMemoryDb();
    await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows);

    // Tamper with a single field in the source batch for an already-persisted ID (e.g. id=19 or id=110)
    const conflictingAmountBatch = canonicalSourceRows.map((r) =>
      r.id === 110 ? { ...r, amount: 999 } : r
    );
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, conflictingAmountBatch),
      /ETL_IDEMPOTENCY_CONFLICT_MISMATCH \[tx id=110\]: field "amount" differs/
    );

    const conflictingUserBatch = canonicalSourceRows.map((r) =>
      r.id === 8 ? { ...r, user_id: "7489650456" } : r
    );
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, conflictingUserBatch),
      /ETL_IDEMPOTENCY_CONFLICT_MISMATCH \[tx id=8\]: field "user_id" differs/
    );

    const conflictingMetadataBatch = canonicalSourceRows.map((r) =>
      r.id === 19 ? { ...r, metadata: { spin_id: 999, bonus_origin: "tampered" } } : r
    );
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, conflictingMetadataBatch),
      /ETL_IDEMPOTENCY_CONFLICT_MISMATCH \[tx id=19\]: field "metadata" differs/
    );

    const conflictingDescBatch = canonicalSourceRows.map((r) =>
      r.id === 21 ? { ...r, description: "Tampered description" } : r
    );
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, conflictingDescBatch),
      /ETL_IDEMPOTENCY_CONFLICT_MISMATCH \[tx id=21\]: field "description" differs/
    );

    // Balances remain completely untouched after aborted conflict attempts
    const parity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(parity.parityOk, true);
  });

  it("7. Unexpected unique ref_id collision causes a hard failure both in preview and at DB constraint level", async () => {
    // (a) Preview-level collision: two non-daily_claim rows sharing the same ref_id
    const duplicateRefBatch = canonicalSourceRows.map((r) =>
      r.id === 100 ? { ...r, ref_id: "welcome:7027244823" } : r
    );
    assert.throws(
      () => previewLedgerEtlTransformation(duplicateRefBatch),
      /ETL_TARGET_REF_ID_COLLISION: Duplicate target ref_id="welcome:7027244823" between tx id=96 and tx id=100/
    );

    // (b) Database-level unique constraint collision: pre-existing row with different ID holds the same ref_id
    const db = createFreshInMemoryDb();
    await db.run(
      `INSERT INTO token_transactions (id, user_id, amount, tx_type, description, ref_id, created_at, status, source, metadata, updated_at)
       VALUES (1, '831704732', 10, 'bonus_reward', 'Pre-seeded conflict', 'bonus:wheel_831704732_2026-07-24_7', 1753660000, 'completed', 'bonus', '{}', 1753660000)`
    );

    // Now replaying row id=19 (which transforms to ref_id = 'bonus:wheel_831704732_2026-07-24_7') must fail on uq_token_tx_ref_id
    const singleRow19Batch = canonicalSourceRows.filter((r) => r.id === 19);
    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, singleRow19Batch),
      /ETL_UNIQUE_CONSTRAINT_COLLISION \[tx id=19, ref_id="bonus:wheel_831704732_2026-07-24_7"\]/
    );
  });

  it("8. Interrupted replay and resume preserve exact balances without double-crediting", async () => {
    const db = createFreshInMemoryDb();

    // First attempt: interrupt after 150 inserted rows
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
          interruptAfterInsertedCount: 150,
        }),
      /ETL_REPLAY_INTERRUPTED: Simulated interruption after 150 inserted rows/
    );

    const partialCountRow = await db.get(`SELECT COUNT(*) AS cnt FROM token_transactions`);
    assert.strictEqual(Number(partialCountRow.cnt), 150, "Exactly 150 rows must be present after interruption");

    // Resume from the beginning with no interruption:
    // First 150 rows are verified-and-skipped, remaining 195 rows are inserted
    const resumeRes = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows);
    assert.strictEqual(resumeRes.ok, true);
    assert.strictEqual(resumeRes.skippedCount, 150, "Resume must verify and skip the 150 already-inserted rows");
    assert.strictEqual(resumeRes.insertedCount, 195, "Resume must insert the remaining 195 rows");
    assert.strictEqual(resumeRes.totalRows, 345);

    // Final balances, seq, and last_tx_id must match R14 baseline 100%
    const finalParity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(finalParity.parityOk, true);
    assert.strictEqual(finalParity.totalBalance, 2280);
    assert.strictEqual(finalParity.totalSeq, 345);
  });

  it("9. Existing daily-check-in validators and live check-in claims remain green alongside migrated daily_claim rows", async () => {
    const db = createFreshInMemoryDb();
    await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows);

    // Verify `daily_checkin` rows in the DB pass `validateCheckinMetadataStrict` and `reconstructStreakFromLedger`
    // while `daily_claim` rows remain isolated under `tx_type = 'daily_claim'`
    const checkinRows104 = await db.all(
      `SELECT id, user_id, amount, tx_type, source, status, ref_id, metadata
       FROM token_transactions
       WHERE user_id = '104171799' AND tx_type = 'daily_checkin'
       ORDER BY id ASC`
    );
    assert.strictEqual(checkinRows104.length, 1);
    const validMeta = validateCheckinMetadataStrict(checkinRows104[0].metadata, "2026-10-02");
    assert.deepStrictEqual(validMeta, { dayDate: "2026-10-02", baseReward: 10, bonusReward: 0 });

    const streakState = reconstructStreakFromLedger(checkinRows104, "2026-10-03", "104171799");
    assert.strictEqual(streakState.streak_day, 1);
    assert.strictEqual(streakState.next_streak_day, 2);
    assert.strictEqual(streakState.total_valid_records, 1);

    // Verify a user with historical `daily_claim` rows (831704732) can perform a new `claimDailyCheckin` cleanly
    const claimRes = await claimDailyCheckin(db, {
      userId: "831704732",
      dayDate: "2026-11-09",
      baseReward: 10,
      bonusReward: 0,
    });
    assert.strictEqual(claimRes.ok, true);
    assert.strictEqual(claimRes.idempotent, false);
    assert.strictEqual(claimRes.balance, 1485 + 10);
    assert.strictEqual(claimRes.seq, 214 + 1);
  });

  it("10. Adversarial input & field-level conflict guards: rejects malformed daily_claim dates, tampered legacy_ref_id, duplicate IDs, out-of-order DB gaps, and all 11 column mismatches", async () => {
    // 1. Malformed daily_claim ref_id or invalid leap date
    assert.throws(
      () =>
        transformLedgerTransactionForEtl({
          id: 900,
          user_id: "831704732",
          amount: 10,
          tx_type: "daily_claim",
          source: "daily",
          status: "completed",
          ref_id: "daily_2026-02-29", // 2026 is not leap year
          created_at: 1753660800,
        }),
      /ETL_INVALID_DAILY_CLAIM_REF_ID/
    );

    // 2. Row 19 contract mismatch if tx_type or ref_id differs
    assert.throws(
      () =>
        transformLedgerTransactionForEtl({
          id: 19,
          user_id: "831704732",
          amount: 1,
          tx_type: "wheel_reward",
          source: "wheel",
          status: "completed",
          ref_id: "wheel_831704732_2026-07-24_7",
          created_at: 1753660800,
        }),
      /ETL_ROW19_CONTRACT_MISMATCH/
    );

    // 3. Corrupted or missing legacy_ref_id on recovery
    assert.throws(
      () =>
        recoverOriginalLedgerRefId({
          id: 7,
          user_id: "8648062741",
          tx_type: "daily_claim",
          ref_id: "daily:8648062741:2026-07-28",
          metadata: "{}",
        }),
      /ETL_UNRECOVERABLE_LEGACY_REF_ID/
    );

    // 4. Duplicate transaction ID in batch
    assert.throws(
      () => previewLedgerEtlTransformation([canonicalSourceRows[0], canonicalSourceRows[0]]),
      /ETL_DUPLICATE_TX_ID/
    );

    // 5. Remaining column conflict checks in assertLedgerEtlRowMatchesExisting
    const baseRow = previewLedgerEtlTransformation([canonicalSourceRows[0]]).rows[0];
    assert.strictEqual(assertLedgerEtlRowMatchesExisting(baseRow, baseRow), true);

    for (const [field, badVal] of [
      ["id", 999],
      ["user_id", "999999"],
      ["amount", 999],
      ["tx_type", "tampered_type"],
      ["description", "tampered_desc"],
      ["ref_id", "tampered_ref"],
      ["created_at", baseRow.created_at + 100],
      ["status", "pending"],
      ["source", "tampered_source"],
      ["updated_at", baseRow.updated_at + 100],
      ["metadata", JSON.stringify({ tampered: true })],
    ]) {
      assert.throws(
        () => assertLedgerEtlRowMatchesExisting({ ...baseRow, [field]: badVal }, baseRow),
        new RegExp(`ETL_IDEMPOTENCY_CONFLICT_MISMATCH \\[tx id=${baseRow.id}\\]: field "${field}"`)
      );
    }

    // 6. Out-of-order DB state guard: if a higher tx id already exists for a user, inserting a missing lower tx id fails closed
    const db = createFreshInMemoryDb();
    const rowHigh = canonicalSourceRows.find((r) => r.id === 110); // user 831704732
    const rowLow = canonicalSourceRows.find((r) => r.id === 8); // user 831704732
    await runAuthorizedLedgerEtlMigration(db, [rowHigh]);

    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, [rowLow, rowHigh]),
      /ETL_OUT_OF_ORDER_DB_STATE: Cannot insert tx id=8 for user_id="831704732" because higher tx id=110 already exists/
    );
  });

  it("11. Negative-amount / debit coverage: valid debits update balances/seq/last_tx_id accurately, while overdraft or negative-first debits fail hard", async () => {
    const db = createFreshInMemoryDb();

    // (a) Valid credit + partial debit + full-to-zero debit + subsequent credit sequence
    const validDebitBatch = [
      {
        id: 10,
        user_id: "900001",
        amount: 50,
        tx_type: "welcome_bonus",
        source: "system",
        status: "completed",
        ref_id: "welcome:900001",
        description: "Initial welcome credit",
        metadata: { step: 1 },
        created_at: 1753660800,
        updated_at: 1753660805,
      },
      {
        id: 15,
        user_id: "900001",
        amount: -20,
        tx_type: "alert_spend",
        source: "alert_engine",
        status: "completed",
        ref_id: "alert_spend:900001:15",
        description: "Price alert spend (-20)",
        metadata: { alert_id: "a1", cost: 20 },
        created_at: 1753664400,
        updated_at: 1753664405,
      },
      {
        id: 22,
        user_id: "900001",
        amount: -30,
        tx_type: "vpn_purchase",
        source: "reward_store",
        status: "completed",
        ref_id: "vpn_purchase:900001:22",
        description: "VPN purchase spending remaining 30 AB to 0",
        metadata: { plan: "vpn_30d", cost: 30 },
        created_at: 1753668000,
        updated_at: 1753668005,
      },
      {
        id: 30,
        user_id: "900001",
        amount: 15,
        tx_type: "daily_claim",
        source: "daily",
        status: "completed",
        ref_id: "daily_2026-08-01",
        description: "Daily claim after zero balance",
        metadata: { streak: 3, claim_date: "2026-08-01" },
        created_at: 1753671600,
        updated_at: 1753671605,
      },
    ];

    const res = await runAuthorizedLedgerEtlMigration(db, validDebitBatch);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.insertedCount, 4);
    assert.strictEqual(res.transformedCount, 1); // id=30 daily_claim

    // Verify balance (50 - 20 - 30 + 15 = 15), seq = 4, last_tx_id = 30
    const parity900001 = await verifyUserLedgerParity(db, "900001");
    assert.strictEqual(parity900001.parityOk, true);
    assert.strictEqual(parity900001.balanceTable.balance, 15);
    assert.strictEqual(parity900001.balanceTable.seq, 4);
    assert.strictEqual(parity900001.balanceTable.lastTxId, 30);

    // Verify persisted rows and idempotent rerun of negative-amount rows
    const persisted = await db.all(`SELECT id, user_id, amount, tx_type, ref_id FROM token_transactions ORDER BY id ASC`);
    assert.strictEqual(persisted.length, 4);
    assert.strictEqual(Number(persisted[1].amount), -20);
    assert.strictEqual(Number(persisted[2].amount), -30);

    const rerunRes = await runAuthorizedLedgerEtlMigration(db, validDebitBatch);
    assert.strictEqual(rerunRes.insertedCount, 0);
    assert.strictEqual(rerunRes.skippedCount, 4);

    // (b) Overdraft debit (balance = 15, attempting -20 on id=40) must fail hard via SQLite CHECK (balance >= 0)
    const overdraftBatch = [
      ...validDebitBatch,
      {
        id: 40,
        user_id: "900001",
        amount: -20,
        tx_type: "alert_spend",
        source: "alert_engine",
        status: "completed",
        ref_id: "alert_spend:900001:40",
        description: "Overdraft attempt (-20 > 15)",
        metadata: {},
        created_at: 1753675200,
        updated_at: 1753675205,
      },
    ];

    await assert.rejects(
      async () => await runAuthorizedLedgerEtlMigration(db, overdraftBatch),
      /ETL_CONSTRAINT_FAILURE \[tx id=40\]:.*CHECK constraint failed: balance >= 0/
    );

    // Confirm failed overdraft rolled back cleanly and preserved balance = 15, seq = 4, last_tx_id = 30
    const parityAfterOverdraft = await verifyUserLedgerParity(db, "900001");
    assert.strictEqual(parityAfterOverdraft.parityOk, true);
    assert.strictEqual(parityAfterOverdraft.balanceTable.balance, 15);
    assert.strictEqual(parityAfterOverdraft.balanceTable.seq, 4);
    assert.strictEqual(parityAfterOverdraft.balanceTable.lastTxId, 30);

    // (c) Negative debit as a user's very first transaction (0 - 10 = -10 < 0) must also fail hard
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, [
          {
            id: 50,
            user_id: "900002",
            amount: -10,
            tx_type: "alert_spend",
            source: "alert_engine",
            status: "completed",
            ref_id: "alert_spend:900002:50",
            description: "First tx negative debit",
            metadata: {},
            created_at: 1753678800,
            updated_at: 1753678805,
          },
        ]),
      /ETL_CONSTRAINT_FAILURE \[tx id=50\]:.*CHECK constraint failed: balance >= 0/
    );
  });

  it("12. Timestamp normalization & millisecond rejection contract: Date, ISO string, numeric string, integer seconds, updated_at fallback, and explicit millisecond rejection", () => {
    const expectedEpochSec = 1785242096; // 2026-07-28T12:34:56Z

    // 1. Date object (sub-second ms floored to integer epoch seconds)
    assert.strictEqual(
      normalizeEtlEpochTimestamp(new Date("2026-07-28T12:34:56.789Z"), "created_at", 1),
      expectedEpochSec
    );

    // 2. ISO-8601 UTC string and timezone-offset ISO string
    assert.strictEqual(
      normalizeEtlEpochTimestamp("2026-07-28T12:34:56.789Z", "created_at", 1),
      expectedEpochSec
    );
    assert.strictEqual(
      normalizeEtlEpochTimestamp("2026-07-28T16:04:56+03:30", "created_at", 1),
      expectedEpochSec
    );

    // 3. Numeric string of epoch seconds (including leading/trailing whitespace)
    assert.strictEqual(
      normalizeEtlEpochTimestamp("1785242096", "created_at", 1),
      expectedEpochSec
    );
    assert.strictEqual(
      normalizeEtlEpochTimestamp("  1785242096  ", "created_at", 1),
      expectedEpochSec
    );

    // 4. Numeric integer epoch seconds (including boundaries 0 and MAX_ETL_EPOCH_SECONDS)
    assert.strictEqual(normalizeEtlEpochTimestamp(expectedEpochSec, "created_at", 1), expectedEpochSec);
    assert.strictEqual(normalizeEtlEpochTimestamp(0, "created_at", 1), 0);
    assert.strictEqual(
      normalizeEtlEpochTimestamp(MAX_ETL_EPOCH_SECONDS, "created_at", 1),
      MAX_ETL_EPOCH_SECONDS
    );

    // 5. Full row transformation with Date / ISO created_at and null / undefined updated_at fallback
    const rowWithNullUpdatedAt = transformLedgerTransactionForEtl({
      id: 501,
      user_id: "831704732",
      amount: 10,
      tx_type: "daily_claim",
      source: "daily",
      status: "completed",
      ref_id: "daily_2026-07-28",
      created_at: "2026-07-28T12:34:56.789Z",
      updated_at: null,
    }).row;
    assert.strictEqual(rowWithNullUpdatedAt.created_at, expectedEpochSec);
    assert.strictEqual(rowWithNullUpdatedAt.updated_at, expectedEpochSec);

    const rowWithDateAndIso = transformLedgerTransactionForEtl({
      id: 502,
      user_id: "831704732",
      amount: 5,
      tx_type: "wheel_reward",
      source: "wheel",
      status: "completed",
      ref_id: "wheel_831704732_502",
      created_at: new Date("2026-07-28T12:34:56.000Z"),
      updated_at: "1785242101",
    }).row;
    assert.strictEqual(rowWithDateAndIso.created_at, expectedEpochSec);
    assert.strictEqual(rowWithDateAndIso.updated_at, expectedEpochSec + 5);

    // 6. Explicit rejection of numeric and numeric-string epoch milliseconds (never silently divided by 1000)
    assert.throws(
      () => normalizeEtlEpochTimestamp(1785242096000, "created_at", 503),
      /ETL_EPOCH_MILLISECONDS_REJECTED: tx id=503 "created_at" value 1785242096000 exceeds maximum epoch seconds/
    );
    assert.throws(
      () => normalizeEtlEpochTimestamp("1785242096000", "updated_at", 503),
      /ETL_EPOCH_MILLISECONDS_REJECTED: tx id=503 "updated_at" numeric string "1785242096000" exceeds maximum epoch seconds/
    );
    assert.throws(
      () => normalizeEtlEpochTimestamp(MAX_ETL_EPOCH_SECONDS + 1, "created_at", 503),
      /ETL_EPOCH_MILLISECONDS_REJECTED/
    );

    // 7. Rejection of null, undefined, negative, float, NaN, malformed string, invalid Date, and >2100 Date/ISO
    for (const invalidVal of [
      null,
      undefined,
      "",
      "   ",
      "not-a-timestamp",
      -1,
      -100,
      1785242096.5,
      "1785242096.5",
      "-1785242096",
      NaN,
      Infinity,
      new Date("invalid"),
      new Date("1969-12-31T23:59:59Z"),
      new Date("2101-01-01T00:00:00Z"),
      "2101-01-01T00:00:00Z",
    ]) {
      assert.throws(
        () => normalizeEtlEpochTimestamp(invalidVal, "created_at", 504),
        /ETL_INVALID_TIMESTAMP/
      );
    }
  });

  it("13. enforceInputSorted option: accepts sorted input and rejects unsorted input when enabled", async () => {
    // (a) Sorted input accepted by previewLedgerEtlTransformation and replayLedgerTransactionsEtl
    const sortedPreview = previewLedgerEtlTransformation(canonicalSourceRows, {
      enforceInputSorted: true,
    });
    assert.strictEqual(sortedPreview.ok, true);
    assert.strictEqual(sortedPreview.totalRows, 345);

    const db = createFreshInMemoryDb();
    const sortedReplay = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(0, 5), {
      enforceInputSorted: true,
    });
    assert.strictEqual(sortedReplay.ok, true);
    assert.strictEqual(sortedReplay.insertedCount, 5);

    // (b) Unsorted input (swap first two rows id=1 and id=2) rejected when enforceInputSorted: true
    const swappedRows = [...canonicalSourceRows];
    const tmp = swappedRows[0];
    swappedRows[0] = swappedRows[1];
    swappedRows[1] = tmp;

    assert.throws(
      () => previewLedgerEtlTransformation(swappedRows, { enforceInputSorted: true }),
      /ETL_INPUT_ORDER_VIOLATION: Source rows are not ordered by id ASC at index 1 \(id=1 after id=2\)/
    );

    const dbUnsorted = createFreshInMemoryDb();
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(dbUnsorted, swappedRows, {
          enforceInputSorted: true,
        }),
      /ETL_INPUT_ORDER_VIOLATION: Source rows are not ordered by id ASC at index 1 \(id=1 after id=2\)/
    );

    // Confirm 0 rows were inserted into dbUnsorted on pre-flight order rejection
    const countRow = await dbUnsorted.get(`SELECT COUNT(*) AS cnt FROM token_transactions`);
    assert.strictEqual(Number(countRow.cnt), 0);
  });

  it("14. interruptBeforeTxId option: halts immediately before target tx id and resumes idempotently without duplicate or skipped rows", async () => {
    const db = createFreshInMemoryDb();

    // Target interruption before tx id=123 (one of the colliding daily_claim rows).
    // Rows id=1..122 (with id=3 absent -> 121 rows) must be inserted; id=123 and higher must not be inserted yet.
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
          interruptBeforeTxId: 123,
        }),
      /ETL_REPLAY_INTERRUPTED: Simulated interruption before tx id=123 \(inserted=121, skipped=0\)/
    );

    const preResumeStats = await db.get(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM token_transactions`
    );
    assert.strictEqual(Number(preResumeStats.cnt), 121, "Exactly 121 rows (id < 123) must be persisted");
    assert.strictEqual(Number(preResumeStats.max_id), 122, "Max persisted id must be 122 before resume");

    const row123BeforeResume = await db.get(`SELECT id FROM token_transactions WHERE id = 123`);
    assert.strictEqual(row123BeforeResume, null, "Row id=123 must not be persisted prior to resume");

    // Verify intermediate ledger-to-balance trigger parity holds for all users present so far
    const partialBalances = await db.all(`SELECT user_id FROM token_balances`);
    assert.ok(partialBalances.length > 0);
    for (const b of partialBalances) {
      const p = await verifyUserLedgerParity(db, b.user_id);
      assert.strictEqual(p.parityOk, true, `User ${b.user_id} must satisfy ledger parity at interruption point`);
    }

    // Even if a retry hits the same interruptBeforeTxId=123 again, it verifies-and-skips the 121 rows and halts cleanly
    await assert.rejects(
      async () =>
        await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows, {
          interruptBeforeTxId: 123,
        }),
      /ETL_REPLAY_INTERRUPTED: Simulated interruption before tx id=123 \(inserted=0, skipped=121\)/
    );

    // Now resume to completion without interruption
    const resumeRes = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows);
    assert.strictEqual(resumeRes.ok, true);
    assert.strictEqual(resumeRes.skippedCount, 121, "Must verify and skip all 121 rows < 123");
    assert.strictEqual(resumeRes.insertedCount, 224, "Must insert row 123 and all remaining rows (224 rows)");
    assert.strictEqual(resumeRes.totalRows, 345);

    const row123AfterResume = await db.get(`SELECT id, user_id, tx_type, ref_id, metadata FROM token_transactions WHERE id = 123`);
    assert.ok(row123AfterResume, "Row id=123 must be persisted after resume");
    assert.strictEqual(row123AfterResume.ref_id, "daily:7489650456:2026-08-26");
    assert.strictEqual(recoverOriginalLedgerRefId(row123AfterResume), "daily_2026-08-26");

    const finalParity = await verifyLedgerEtlBalanceParity(db, R14_BASELINE_BALANCES);
    assert.strictEqual(finalParity.parityOk, true);
    assert.strictEqual(finalParity.totalBalance, 2280);
    assert.strictEqual(finalParity.totalSeq, 345);
  });

  it("15. [R33 Security Gate] Direct or forged calls to replayLedgerTransactionsEtl are strictly blocked (ETL_CAPABILITY_FORBIDDEN) with zero writes, while runAuthorizedLedgerEtlMigration succeeds", async () => {
    const ledgerMod = await import("../tgcloud/lib/wallet-ledger.js");
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(ledgerMod, "INTERNAL_ETL_CAPABILITY"),
      false,
      "INTERNAL_ETL_CAPABILITY must remain module-private and unexported"
    );

    const db = createFreshInMemoryDb();
    const unauthorizedOptions = [
      undefined,
      {},
      { __capability: true },
      { __capability: "INTERNAL_ETL_CAPABILITY" },
      { __capability: Symbol("INTERNAL_ETL_CAPABILITY") },
      { __capability: Symbol.for("INTERNAL_ETL_CAPABILITY") },
    ];

    for (const badOpt of unauthorizedOptions) {
      await assert.rejects(
        async () => await replayLedgerTransactionsEtl(db, canonicalSourceRows.slice(0, 3), badOpt),
        /ETL_CAPABILITY_FORBIDDEN/
      );
    }

    // Confirm zero SQLite writes occurred from any unauthorized attempt
    const txAfterDenied = await db.get("SELECT COUNT(*) AS cnt FROM token_transactions");
    const balAfterDenied = await db.get("SELECT COUNT(*) AS cnt FROM token_balances");
    assert.strictEqual(Number(txAfterDenied.cnt), 0, "Denied ETL calls must write 0 rows to token_transactions");
    assert.strictEqual(Number(balAfterDenied.cnt), 0, "Denied ETL calls must write 0 rows to token_balances");

    // Confirm no tgcloud HTTP/RPC/bot entrypoint imports or exposes ETL runners
    const exposedEntrypoints = [
      "tgcloud/endpoints/rpc.js",
      "tgcloud/endpoints/bootstrap.js",
      "tgcloud/endpoints/ledger_snapshot.js",
      "tgcloud/handlers/message.js",
      "tgcloud/handlers/callback_query.js",
      "tgcloud/lib/router.js",
      "tgcloud/lib/core-endpoints.js",
      "tgcloud/lib/bot-dispatcher.js",
    ];
    for (const rel of exposedEntrypoints) {
      const src = fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
      assert.strictEqual(
        /runAuthorizedLedgerEtlMigration|replayLedgerTransactionsEtl/.test(src),
        false,
        `Runtime module ${rel} must never import or expose ledger ETL runners`
      );
    }

    // Positive path: legitimate authorized runner succeeds and updates ledger atomically
    const okRes = await runAuthorizedLedgerEtlMigration(db, canonicalSourceRows.slice(0, 3));
    assert.strictEqual(okRes.ok, true);
    assert.strictEqual(okRes.insertedCount, 3);
    const txAfterOk = await db.get("SELECT COUNT(*) AS cnt FROM token_transactions");
    assert.strictEqual(Number(txAfterOk.cnt), 3);
  });
});
