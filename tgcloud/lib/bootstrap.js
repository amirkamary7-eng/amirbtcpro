// ============================================================================
// P3-B.5 — Hardened Idempotent Database Bootstrap & Concurrency-Safe Engine
// File: tgcloud/lib/bootstrap.js
// ============================================================================
// Invariants:
// 1. Static runtime-supported imports only (zero Node built-ins, zero env vars).
// 2. Reuses canonical schema definitions, incremental column checks, 18 SQLite
//    triggers, and 10 baseline seed groups from `./migration-runner.js`.
// 3. Never uses unsupported SQLite transaction wrappers.
// 4. Uses a single-statement atomic lease lock in `${p}_s2s_nonces` (without
//    modifying the canonical schema) to prevent concurrent bootstrap races.
// 5. Records `_schema_migrations` (`applying` -> `applied`) ONLY after verifying
//    all 57 tables, 2 incremental columns, 118 indexes, 18 triggers in
//    `sqlite_master`, all 10 baseline seed groups, AND active lock ownership.
// 6. Never downgrades an already-verified `applied` state on subsequent runs,
//    never corrupts another run's status on failure, and never modifies wallet
//    balances (`token_balances`), ledger entries (`token_transactions`), or
//    historical `_schema_migrations` rows.
// ============================================================================

import {
  SCHEMA_VERSION,
  SCHEMA_CHECKSUM,
  TABLE_DEFINITIONS,
  INDEX_DEFINITIONS,
  TRIGGER_TEMPLATES,
  safeExecDDL,
  renderCreateTableSQL,
  renderCreateIndexSQL,
  ensureIncrementalColumns,
  ensureTriggers,
  seedDefaults,
  verifySchema,
} from "./migration-runner.js";

export const DEFAULT_BOOTSTRAP_LOCK_TTL_SECONDS = 120;

export const REQUIRED_SEED_GROUPS = Object.freeze([
  "_immutable_guard",
  "alert_config",
  "wheel_config",
  "reward_emergency_controls",
  "membership_requirements",
  "membership_rules",
  "profile_cosmetics",
  "wheel_rewards",
  "notification_templates",
  "referral_reward_tiers",
]);

let localLockSeqCounter = 0;

function createLockOwnerAction() {
  localLockSeqCounter = (localLockSeqCounter + 1) % 1000000;
  const randomSuffix =
    typeof globalThis !== "undefined" &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}_${localLockSeqCounter}_${Math.floor(Math.random() * 1e9).toString(36)}`;
  return `bootstrap_lock:${randomSuffix}`;
}

export function normalizeBootstrapPrefix(prefix = "") {
  const p = prefix === undefined || prefix === null ? "" : String(prefix);
  if (p === "") return "";
  if (!/^[a-zA-Z0-9_]+$/.test(p)) {
    throw new Error("INVALID_BOOTSTRAP_PREFIX: Prefix must match /^[a-zA-Z0-9_]+$/");
  }
  return p;
}

function assertValidDbHandle(db) {
  if (
    !db ||
    typeof db !== "object" ||
    typeof db.run !== "function" ||
    typeof db.get !== "function" ||
    typeof db.all !== "function"
  ) {
    throw new Error("INVALID_DB_HANDLE: Expected rawDb handle with run(), get(), and all() methods");
  }
}

function resolveLockNowSec(rawOverride) {
  if (rawOverride === undefined) {
    return Math.floor(Date.now() / 1000);
  }
  const n = typeof rawOverride === "number" ? rawOverride : Number(rawOverride);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error("INVALID_BOOTSTRAP_LOCK_CLOCK: Expected finite positive epoch seconds");
  }
  return Math.floor(n);
}

export async function verifyBootstrapSeeds(db, options = {}) {
  assertValidDbHandle(db);
  const p = normalizeBootstrapPrefix(options.prefix || "");

  const checks = [
    {
      group: "_immutable_guard",
      check: async () => {
        const row = await db.get(`SELECT id FROM ${p}_immutable_guard WHERE id = 1 LIMIT 1`);
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}_immutable_guard`);
        return { ok: Boolean(row), count: Number(cntRow?.cnt ?? 0) };
      },
    },
    {
      group: "alert_config",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}alert_config`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 2, count };
      },
    },
    {
      group: "wheel_config",
      check: async () => {
        const row = await db.get(`SELECT id FROM ${p}wheel_config WHERE id = 1 LIMIT 1`);
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}wheel_config`);
        return { ok: Boolean(row), count: Number(cntRow?.cnt ?? 0) };
      },
    },
    {
      group: "reward_emergency_controls",
      check: async () => {
        const row = await db.get(`SELECT id FROM ${p}reward_emergency_controls WHERE id = 1 LIMIT 1`);
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}reward_emergency_controls`);
        return { ok: Boolean(row), count: Number(cntRow?.cnt ?? 0) };
      },
    },
    {
      group: "membership_requirements",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}membership_requirements`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 1, count };
      },
    },
    {
      group: "membership_rules",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}membership_rules`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 1, count };
      },
    },
    {
      group: "profile_cosmetics",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}profile_cosmetics`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 2, count };
      },
    },
    {
      group: "wheel_rewards",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}wheel_rewards`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 1, count };
      },
    },
    {
      group: "notification_templates",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}notification_templates`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 2, count };
      },
    },
    {
      group: "referral_reward_tiers",
      check: async () => {
        const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${p}referral_reward_tiers`);
        const count = Number(cntRow?.cnt ?? 0);
        return { ok: count >= 4, count };
      },
    },
  ];

  const verifiedGroups = [];
  const missingGroups = [];
  const counts = {};

  for (const item of checks) {
    try {
      const res = await item.check();
      counts[item.group] = res.count;
      if (res.ok) {
        verifiedGroups.push(item.group);
      } else {
        missingGroups.push(item.group);
      }
    } catch {
      counts[item.group] = 0;
      missingGroups.push(item.group);
    }
  }

  return {
    ok: missingGroups.length === 0,
    totalGroups: REQUIRED_SEED_GROUPS.length,
    verifiedGroups,
    missingGroups,
    counts,
  };
}

export async function verifyBootstrapIntegrity(db, options = {}) {
  assertValidDbHandle(db);
  const p = normalizeBootstrapPrefix(options.prefix || "");

  const schema = await verifySchema(db, { prefix: p });
  const seeds = await verifyBootstrapSeeds(db, { prefix: p });

  let migrationRow = null;
  try {
    migrationRow = await db.get(
      `SELECT version, name, checksum, status, applied_at, rolled_back_at
       FROM ${p}_schema_migrations
       WHERE version = :ver
       LIMIT 1`,
      { ":ver": SCHEMA_VERSION }
    );
  } catch {
    migrationRow = null;
  }

  return {
    ok: Boolean(schema.ok && seeds.ok),
    version: SCHEMA_VERSION,
    checksum: SCHEMA_CHECKSUM,
    schema,
    seeds,
    migrationRow,
  };
}

export async function runSecureBootstrap(db, options = {}) {
  assertValidDbHandle(db);
  const p = normalizeBootstrapPrefix(options.prefix || "");

  const migrationsTableDef = TABLE_DEFINITIONS.find((t) => t.table === "_schema_migrations");
  const noncesTableDef = TABLE_DEFINITIONS.find((t) => t.table === "_s2s_nonces");
  if (!migrationsTableDef || !noncesTableDef) {
    throw new Error("BOOTSTRAP_SCHEMA_MISSING_INTERNAL_TABLES");
  }

  // Ensure internal coordination tables exist idempotently before acquiring the lease lock
  await safeExecDDL(db, renderCreateTableSQL(migrationsTableDef, p));
  await safeExecDDL(db, renderCreateTableSQL(noncesTableDef, p));

  const lockTtlSeconds =
    options.lockTtlSeconds !== undefined
      ? Number(options.lockTtlSeconds)
      : DEFAULT_BOOTSTRAP_LOCK_TTL_SECONDS;
  if (!Number.isFinite(lockTtlSeconds) || lockTtlSeconds <= 0) {
    throw new Error("INVALID_BOOTSTRAP_LOCK_TTL: Expected positive finite seconds");
  }

  const lockNowSec = resolveLockNowSec(options.nowSec);
  const lockKey = `__bootstrap_lock__:${p || "default"}`;
  const ownerAction = createLockOwnerAction();
  const expiresAt = lockNowSec + Math.floor(lockTtlSeconds);

  // 1. Acquire exclusive single-statement atomic lease lock in `${p}_s2s_nonces`
  const lockAcquireRes = await db.run(
    `INSERT INTO ${p}_s2s_nonces (nonce, "action", expires_at, created_at)
     VALUES (:lockKey, :ownerAction, :expiresAt, :nowSec)
     ON CONFLICT(nonce) DO UPDATE SET
       "action" = excluded."action",
       expires_at = excluded.expires_at,
       created_at = excluded.created_at
     WHERE ${p}_s2s_nonces.expires_at <= :nowSec`,
    {
      ":lockKey": lockKey,
      ":ownerAction": ownerAction,
      ":expiresAt": expiresAt,
      ":nowSec": lockNowSec,
    }
  );

  const lockRow = await db.get(
    `SELECT "action", expires_at FROM ${p}_s2s_nonces WHERE nonce = :lockKey LIMIT 1`,
    { ":lockKey": lockKey }
  );

  if (
    Number(lockAcquireRes?.rowsAffected ?? 0) !== 1 ||
    !lockRow ||
    lockRow.action !== ownerAction
  ) {
    throw new Error(
      "BOOTSTRAP_ALREADY_IN_PROGRESS: Another bootstrap execution currently holds the lock"
    );
  }

  try {
    // 2. If current schema version + checksum is already 'applied' and fully verified,
    //    return cleanly WITHOUT downgrading `_schema_migrations.status` back to 'applying'.
    const existingMig = await db.get(
      `SELECT version, checksum, status
       FROM ${p}_schema_migrations
       WHERE version = :ver
       LIMIT 1`,
      { ":ver": SCHEMA_VERSION }
    );

    if (
      existingMig &&
      existingMig.status === "applied" &&
      existingMig.checksum === SCHEMA_CHECKSUM
    ) {
      const existingCheck = await verifyBootstrapIntegrity(db, { prefix: p });
      if (existingCheck.ok) {
        if (options.simulateInterruptAfterLockOnApplied) {
          throw new Error("BOOTSTRAP_INTERRUPTED_AFTER_ALREADY_APPLIED_CHECK");
        }
        return {
          ok: true,
          alreadyApplied: true,
          version: SCHEMA_VERSION,
          checksum: SCHEMA_CHECKSUM,
          migrationStatus: "applied",
          tables: existingCheck.schema.actualCounts.tables,
          indexes: existingCheck.schema.actualCounts.indexes,
          triggers: existingCheck.schema.actualCounts.triggers,
          expectedTriggers: TRIGGER_TEMPLATES.length,
          seedGroupsVerified: existingCheck.seeds.verifiedGroups.length,
          seedCounts: existingCheck.seeds.counts,
        };
      }
    }

    // 3. Mark current migration target `'applying'` while preserving historical migration rows
    await db.run(
      `INSERT INTO ${p}_schema_migrations (version, name, checksum, status, applied_at, rolled_back_at)
       VALUES (:ver, 'phase5h_2i_ticket_reply_idempotency', :chk, 'applying', unixepoch(), NULL)
       ON CONFLICT(version) DO UPDATE SET
         checksum = :chk,
         status = 'applying',
         applied_at = unixepoch()`,
      { ":ver": SCHEMA_VERSION, ":chk": SCHEMA_CHECKSUM }
    );

    // 4. Ensure all 57 tables and incremental columns exist idempotently
    for (const tbl of TABLE_DEFINITIONS) {
      await safeExecDDL(db, renderCreateTableSQL(tbl, p));
    }
    await ensureIncrementalColumns(db, { prefix: p });

    if (options.simulateInterruptAfterTables) {
      throw new Error("BOOTSTRAP_INTERRUPTED_AFTER_TABLES");
    }

    // 5. Upgrade legacy `uq_ticket_replies_idempotency` if needed and ensure all 118 indexes
    const existingIdemIdx = await db.get(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = :idxName`,
      { ":idxName": `${p}uq_ticket_replies_idempotency` }
    );
    if (
      existingIdemIdx &&
      typeof existingIdemIdx.sql === "string" &&
      existingIdemIdx.sql.length > 0 &&
      !existingIdemIdx.sql.toUpperCase().includes("COALESCE(SENDER_ID")
    ) {
      await safeExecDDL(db, `DROP INDEX IF EXISTS ${p}uq_ticket_replies_idempotency`);
    }

    for (const idx of INDEX_DEFINITIONS) {
      await safeExecDDL(db, renderCreateIndexSQL(idx, p));
    }

    if (options.simulateInterruptAfterIndexes) {
      throw new Error("BOOTSTRAP_INTERRUPTED_AFTER_INDEXES");
    }

    // 6. Install singleton `_immutable_guard` row and all 18 SQLite triggers idempotently
    await ensureTriggers(db, { prefix: p });

    if (options.simulateInterruptAfterTriggers) {
      throw new Error("BOOTSTRAP_INTERRUPTED_AFTER_TRIGGERS");
    }

    // 7. Seed all 10 required baseline groups idempotently
    await seedDefaults(db, { prefix: p });

    if (options.simulateInterruptAfterSeeds) {
      throw new Error("BOOTSTRAP_INTERRUPTED_AFTER_SEEDS");
    }

    // 8. Verify actual database objects via `sqlite_master` & seed state BEFORE marking `'applied'`
    const verification = await verifyBootstrapIntegrity(db, { prefix: p });
    if (!verification.ok) {
      throw new Error(
        `BOOTSTRAP_VERIFICATION_FAILED: missingTables=${verification.schema.missingTables.length}, missingIndexes=${verification.schema.missingIndexes.length}, missingTriggers=${verification.schema.missingTriggers.length}, missingColumns=${verification.schema.missingColumns.length}, missingSeedGroups=${verification.seeds.missingGroups.join(",")}`
      );
    }

    if (typeof options.onBeforeFinalize === "function") {
      await options.onBeforeFinalize({ lockKey, ownerAction, lockNowSec });
    }

    // 9. Atomically transition `'applying'` -> `'applied'` ONLY if this run still holds
    //    an unexpired matching lease lock and `_schema_migrations.status` is `'applying'`.
    const finalizeNowSec =
      options.finalizeNowSec !== undefined
        ? resolveLockNowSec(options.finalizeNowSec)
        : options.nowSec !== undefined
          ? lockNowSec
          : Math.floor(Date.now() / 1000);

    const finalizeRes = await db.run(
      `UPDATE ${p}_schema_migrations
       SET status = 'applied',
           applied_at = unixepoch(),
           rolled_back_at = NULL
       WHERE version = :ver
         AND status = 'applying'
         AND EXISTS (
           SELECT 1 FROM ${p}_s2s_nonces
           WHERE nonce = :lockKey
             AND "action" = :ownerAction
             AND expires_at > :finalizeNowSec
         )`,
      {
        ":ver": SCHEMA_VERSION,
        ":lockKey": lockKey,
        ":ownerAction": ownerAction,
        ":finalizeNowSec": finalizeNowSec,
      }
    );

    if (Number(finalizeRes?.rowsAffected ?? 0) !== 1) {
      throw new Error(
        "BOOTSTRAP_LOCK_LOST_BEFORE_FINALIZE: Lease lock expired or migration state changed before finalization"
      );
    }

    return {
      ok: true,
      alreadyApplied: false,
      version: SCHEMA_VERSION,
      checksum: SCHEMA_CHECKSUM,
      migrationStatus: "applied",
      tables: verification.schema.actualCounts.tables,
      indexes: verification.schema.actualCounts.indexes,
      triggers: verification.schema.actualCounts.triggers,
      expectedTriggers: TRIGGER_TEMPLATES.length,
      seedGroupsVerified: verification.seeds.verifiedGroups.length,
      seedCounts: verification.seeds.counts,
    };
  } finally {
    // Release ONLY our own lock row (never removes another execution's lock)
    await db
      .run(
        `DELETE FROM ${p}_s2s_nonces WHERE nonce = :lockKey AND "action" = :ownerAction`,
        { ":lockKey": lockKey, ":ownerAction": ownerAction }
      )
      .catch(() => {});
  }
}
