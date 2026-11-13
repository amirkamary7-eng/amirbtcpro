// ============================================================================
// P3-B.7 — Strictly Read-Only Remote Database Readiness Audit
// File: tgcloud/lib/remote-readonly-audit.js
// ============================================================================
// Invariants:
// 1. V8 Isolate Compatible: Static imports ONLY from "sdk/db",
//    "./migration-runner.js", and "./staging-config.js". Zero Node built-ins,
//    zero environment globals, zero npm dependencies.
// 2. Strictly Read-Only SQL: Executes ONLY fixed static `SELECT` queries via
//    `db.get()` and `db.all()`. Never accesses or invokes write-mode SQL methods, never
//    issues writes, DDL, PRAGMAs, or multi-statement SQL, and never accepts
//    arbitrary SQL or caller-supplied table/column names.
// 3. Fail-Closed Target Verification: Targets ONLY Telegram App ID 8755978320
//    via `./staging-config.js`. Rejects mismatched, invalid, or Production
//    targets before issuing any database query.
// 4. Privacy & Secret Protection: Never selects or returns Telegram user IDs,
//    usernames, PII, secrets, nonces, or row payloads.
// ============================================================================

import { db as rawDb } from "sdk/db";
import {
  SCHEMA_VERSION,
  SCHEMA_CHECKSUM,
  TABLE_DEFINITIONS,
  INDEX_DEFINITIONS,
  TRIGGER_TEMPLATES,
  INCREMENTAL_COLUMNS,
  renderCreateTriggerSQL,
} from "./migration-runner.js";
import {
  TELEGRAM_TEST_APP_ID,
  TELEGRAM_TEST_WEBAPP_ORIGIN,
  TELEGRAM_TEST_WEBAPP_URL,
  STAGING_ENVIRONMENT_NAME,
  resolveStagingConfig,
  validateTelegramAppId,
  isForbiddenProductionHost,
  isForbiddenProductionChannel,
  isForbiddenProductionBot,
} from "./staging-config.js";

export const AUDIT_MODULE_VERSION = "p3-b.7-readonly-v1";
export const TARGET_TELEGRAM_APP_ID = TELEGRAM_TEST_APP_ID;
export const EXPECTED_TABLE_COUNT = TABLE_DEFINITIONS.length;
export const EXPECTED_INDEX_COUNT = INDEX_DEFINITIONS.length;
export const EXPECTED_TRIGGER_COUNT = TRIGGER_TEMPLATES.length;
export const EXPECTED_INCREMENTAL_COLUMN_COUNT = INCREMENTAL_COLUMNS.length;
export const ACCEPTED_ADMIN_ROLES = Object.freeze([
  "admin",
  "super_admin",
  "superadmin",
]);

export const EXPECTED_SEED_SPECS = Object.freeze([
  Object.freeze({
    group: "_immutable_guard",
    table: "_immutable_guard",
    minExpected: 1,
    singletonIdOne: true,
  }),
  Object.freeze({
    group: "alert_config",
    table: "alert_config",
    minExpected: 2,
    singletonIdOne: false,
  }),
  Object.freeze({
    group: "wheel_config",
    table: "wheel_config",
    minExpected: 1,
    singletonIdOne: true,
  }),
  Object.freeze({
    group: "reward_emergency_controls",
    table: "reward_emergency_controls",
    minExpected: 1,
    singletonIdOne: true,
  }),
  Object.freeze({
    group: "membership_requirements",
    table: "membership_requirements",
    minExpected: 1,
    singletonIdOne: false,
  }),
  Object.freeze({
    group: "membership_rules",
    table: "membership_rules",
    minExpected: 1,
    singletonIdOne: false,
  }),
  Object.freeze({
    group: "profile_cosmetics",
    table: "profile_cosmetics",
    minExpected: 2,
    singletonIdOne: false,
  }),
  Object.freeze({
    group: "wheel_rewards",
    table: "wheel_rewards",
    minExpected: 1,
    singletonIdOne: false,
  }),
  Object.freeze({
    group: "notification_templates",
    table: "notification_templates",
    minExpected: 2,
    singletonIdOne: false,
  }),
  Object.freeze({
    group: "referral_reward_tiers",
    table: "referral_reward_tiers",
    minExpected: 4,
    singletonIdOne: false,
  }),
]);

const FORBIDDEN_SQL_KEYWORDS_RE =
  /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|GRANT|REVOKE|SAVEPOINT|RELEASE|EXEC|EXECUTE)\b/i;

export function normalizeAuditPrefix(prefix = "") {
  const p = prefix === undefined || prefix === null ? "" : String(prefix);
  if (p === "") return "";
  if (!/^[a-zA-Z0-9_]+$/.test(p)) {
    throw new Error(
      "INVALID_AUDIT_PREFIX: Prefix must match /^[a-zA-Z0-9_]+$/"
    );
  }
  return p;
}

export function assertReadOnlySelectSql(sql) {
  if (typeof sql !== "string") {
    throw new Error("READONLY_SQL_INVALID_TYPE: Expected plain SELECT SQL string");
  }
  const trimmed = sql.trim();
  if (!trimmed || !/^SELECT\b/i.test(trimmed)) {
    throw new Error("READONLY_SQL_FORBIDDEN: Only SELECT queries are permitted");
  }
  if (
    trimmed.includes(";") ||
    trimmed.includes("--") ||
    trimmed.includes("/*") ||
    trimmed.includes("*/")
  ) {
    throw new Error(
      "READONLY_SQL_FORBIDDEN: Multi-statement or SQL comment tokens are not permitted"
    );
  }
  if (FORBIDDEN_SQL_KEYWORDS_RE.test(trimmed)) {
    throw new Error(
      "READONLY_SQL_FORBIDDEN: Statement contains forbidden non-read SQL keyword"
    );
  }
  return trimmed;
}

export function createReadOnlyDbProxy(db) {
  if (
    !db ||
    typeof db !== "object" ||
    typeof db.get !== "function" ||
    typeof db.all !== "function"
  ) {
    throw new Error(
      "INVALID_READONLY_DB_HANDLE: Expected db handle with get() and all() methods"
    );
  }
  let queriesExecuted = 0;

  return {
    get queriesExecuted() {
      return queriesExecuted;
    },
    async get(sql, params) {
      const checkedSql = assertReadOnlySelectSql(sql);
      queriesExecuted += 1;
      return await db.get(checkedSql, params);
    },
    async all(sql, params) {
      const checkedSql = assertReadOnlySelectSql(sql);
      queriesExecuted += 1;
      return await db.all(checkedSql, params);
    },
    async run() {
      throw new Error(
        "READONLY_AUDIT_WRITE_FORBIDDEN: write/exec method is disabled in read-only audit"
      );
    },
  };
}

export function normalizeTriggerSqlForComparison(sql) {
  if (typeof sql !== "string") return "";
  return sql
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?/i, "CREATE TRIGGER ")
    .replace(/\s+/g, " ")
    .replace(/;\s*$/, "")
    .trim();
}

function sanitizeErrorMessage(err) {
  const raw = String(err?.message || err || "Unknown error");
  return raw
    .replace(/\b\d{6,20}:[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_TOKEN]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|pk|tok|sec)_[A-Za-z0-9_-]{10,}\b/gi, "[REDACTED_SECRET]")
    .slice(0, 240);
}

function extractHostFromCandidateUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  const match = /^[a-z]+:\/\/([^\/:?#]+)/i.exec(trimmed);
  return match ? match[1].toLowerCase() : trimmed.toLowerCase();
}

export function verifyTargetAppId(options = {}, ctx = null, input = null) {
  const opts = options && typeof options === "object" ? options : {};
  const context = ctx && typeof ctx === "object" ? ctx : {};
  const payload = input && typeof input === "object" ? input : {};

  const appIdCandidates = [
    ["options.targetAppId", opts.targetAppId],
    ["options.telegramAppId", opts.telegramAppId],
    ["options.appId", opts.appId],
    ["ctx.targetAppId", context.targetAppId],
    ["ctx.telegramAppId", context.telegramAppId],
    ["ctx.appId", context.appId],
    ["ctx.app.id", context.app && typeof context.app === "object" ? context.app.id : undefined],
    ["input.targetAppId", payload.targetAppId],
    ["input.telegramAppId", payload.telegramAppId],
    ["input.appId", payload.appId],
  ];

  const providedAppIdSources = [];
  for (const [sourceName, rawVal] of appIdCandidates) {
    if (rawVal === undefined) continue;
    providedAppIdSources.push(sourceName);
    const validated = validateTelegramAppId(rawVal);
    if (!validated || validated !== TARGET_TELEGRAM_APP_ID) {
      return {
        verified: false,
        code: "TARGET_APP_ID_MISMATCH",
        message: `Target App ID verification failed closed at ${sourceName}`,
        targetAppId: TARGET_TELEGRAM_APP_ID,
        providedSources: providedAppIdSources,
      };
    }
  }

  if (opts.requireExplicitTargetAppId === true && providedAppIdSources.length === 0) {
    return {
      verified: false,
      code: "TARGET_APP_ID_UNVERIFIED",
      message: "Explicit target App ID verification required and not provided",
      targetAppId: TARGET_TELEGRAM_APP_ID,
      providedSources: [],
    };
  }

  const envCandidates = [opts.environment, context.environment, payload.environment];
  for (const rawEnv of envCandidates) {
    if (rawEnv === undefined) continue;
    const normalizedEnv = String(rawEnv || "").trim().toLowerCase();
    if (normalizedEnv !== STAGING_ENVIRONMENT_NAME) {
      return {
        verified: false,
        code: "FORBIDDEN_TARGET_ENVIRONMENT",
        message: "Target environment must match telegram-staging",
        targetAppId: TARGET_TELEGRAM_APP_ID,
        providedSources: providedAppIdSources,
      };
    }
  }

  const urlCandidates = [
    opts.webAppUrl,
    context.webAppUrl,
    payload.webAppUrl,
    opts.cloudflareBaseUrl,
    context.cloudflareBaseUrl,
    payload.cloudflareBaseUrl,
  ];
  for (const rawUrl of urlCandidates) {
    if (rawUrl === undefined || rawUrl === null || rawUrl === "") continue;
    if (typeof rawUrl !== "string") {
      return {
        verified: false,
        code: "INVALID_TARGET_URL",
        message: "Target URL must be a string",
        targetAppId: TARGET_TELEGRAM_APP_ID,
        providedSources: providedAppIdSources,
      };
    }
    const host = extractHostFromCandidateUrl(rawUrl);
    if (isForbiddenProductionHost(host)) {
      return {
        verified: false,
        code: "FORBIDDEN_PRODUCTION_TARGET",
        message: "Production URLs and hosts are strictly forbidden",
        targetAppId: TARGET_TELEGRAM_APP_ID,
        providedSources: providedAppIdSources,
      };
    }
  }

  const channelCandidates = [
    opts.requiredChannel,
    context.requiredChannel,
    payload.requiredChannel,
  ];
  for (const rawCh of channelCandidates) {
    if (rawCh !== undefined && rawCh !== null && isForbiddenProductionChannel(rawCh)) {
      return {
        verified: false,
        code: "FORBIDDEN_PRODUCTION_TARGET",
        message: "Production channels are strictly forbidden",
        targetAppId: TARGET_TELEGRAM_APP_ID,
        providedSources: providedAppIdSources,
      };
    }
  }

  const botCandidates = [
    opts.botUsername,
    context.botUsername,
    payload.botUsername,
  ];
  for (const rawBot of botCandidates) {
    if (rawBot !== undefined && rawBot !== null && isForbiddenProductionBot(rawBot)) {
      return {
        verified: false,
        code: "FORBIDDEN_PRODUCTION_TARGET",
        message: "Production bots are strictly forbidden",
        targetAppId: TARGET_TELEGRAM_APP_ID,
        providedSources: providedAppIdSources,
      };
    }
  }

  const stagingConfig = resolveStagingConfig(opts, context);
  if (
    !stagingConfig ||
    stagingConfig.telegramAppId !== TARGET_TELEGRAM_APP_ID ||
    !stagingConfig.webAppUrl ||
    !stagingConfig.webAppUrl.startsWith(TELEGRAM_TEST_WEBAPP_ORIGIN)
  ) {
    return {
      verified: false,
      code: "TARGET_STAGING_CONFIG_INVALID",
      message: "Staging configuration did not resolve to verified target App ID 8755978320",
      targetAppId: TARGET_TELEGRAM_APP_ID,
      providedSources: providedAppIdSources,
    };
  }

  return {
    verified: true,
    code: "VERIFIED",
    message: "Target Telegram App ID 8755978320 verified",
    targetAppId: stagingConfig.telegramAppId,
    webAppUrl: stagingConfig.webAppUrl || TELEGRAM_TEST_WEBAPP_URL,
    environment: stagingConfig.environment,
    verificationSource:
      providedAppIdSources.length > 0 ? "explicit-match" : "staging-config-default",
    providedSources: providedAppIdSources,
  };
}

export async function runRemoteReadOnlyAudit(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const ctx = opts.ctx && typeof opts.ctx === "object" ? opts.ctx : null;
  const input = opts.input && typeof opts.input === "object" ? opts.input : null;

  const appIdVerification = verifyTargetAppId(opts, ctx, input);
  if (!appIdVerification.verified) {
    return {
      ok: false,
      readOnly: true,
      queryMode: "SELECT_ONLY",
      moduleVersion: AUDIT_MODULE_VERSION,
      queriesExecuted: 0,
      appIdVerification,
      readyForBootstrap: false,
      fullyBootstrapped: false,
      needsBootstrap: false,
      adminsReady: false,
      bootstrapState: "blocked",
      blockers: [
        {
          code: appIdVerification.code,
          category: "target_verification",
          message: appIdVerification.message,
        },
      ],
      warnings: [],
      admins: null,
      schema: null,
      triggers: null,
      migrations: null,
      seeds: null,
      lockStatus: null,
    };
  }

  let prefix = "";
  try {
    prefix = normalizeAuditPrefix(opts.prefix || "");
  } catch (err) {
    const msg = sanitizeErrorMessage(err);
    return {
      ok: false,
      readOnly: true,
      queryMode: "SELECT_ONLY",
      moduleVersion: AUDIT_MODULE_VERSION,
      queriesExecuted: 0,
      appIdVerification,
      readyForBootstrap: false,
      fullyBootstrapped: false,
      needsBootstrap: false,
      adminsReady: false,
      bootstrapState: "blocked",
      blockers: [
        {
          code: "INVALID_AUDIT_PREFIX",
          category: "configuration",
          message: msg,
        },
      ],
      warnings: [],
      admins: null,
      schema: null,
      triggers: null,
      migrations: null,
      seeds: null,
      lockStatus: null,
    };
  }

  let db;
  try {
    const candidateDb = opts.db || ctx?.db || rawDb;
    db = createReadOnlyDbProxy(candidateDb);
  } catch (err) {
    return {
      ok: false,
      readOnly: true,
      queryMode: "SELECT_ONLY",
      moduleVersion: AUDIT_MODULE_VERSION,
      queriesExecuted: 0,
      appIdVerification,
      readyForBootstrap: false,
      fullyBootstrapped: false,
      needsBootstrap: false,
      adminsReady: false,
      bootstrapState: "blocked",
      blockers: [
        {
          code: "DATABASE_UNAVAILABLE",
          category: "database",
          message: sanitizeErrorMessage(err),
        },
      ],
      warnings: [],
      admins: null,
      schema: null,
      triggers: null,
      migrations: null,
      seeds: null,
      lockStatus: null,
    };
  }

  const blockers = [];
  const warnings = [];
  const p = prefix;

  // 1. Inspect `sqlite_master` (tables, indexes, triggers) with a single SELECT
  let masterRows = [];
  let masterQueryError = null;
  try {
    masterRows =
      (await db.all(
        `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name LIKE :pat ORDER BY type ASC, name ASC`,
        { ":pat": `${p}%` }
      )) || [];
  } catch (err) {
    masterQueryError = sanitizeErrorMessage(err);
    blockers.push({
      code: "SQLITE_MASTER_QUERY_FAILED",
      category: "database",
      message: masterQueryError,
    });
  }

  const tableMap = new Map();
  const indexMap = new Map();
  const triggerMap = new Map();
  for (const row of masterRows) {
    if (!row || typeof row.name !== "string") continue;
    if (row.type === "table") tableMap.set(row.name, row);
    else if (row.type === "index") indexMap.set(row.name, row);
    else if (row.type === "trigger") triggerMap.set(row.name, row);
  }

  // 2. Inspect `admins` table existence & active admins count (count-only, zero PII)
  const adminsTableName = `${p}admins`;
  let adminsTableExists = tableMap.has(adminsTableName);
  let totalAdminsCount = 0;
  let activeAdminsCount = 0;
  let adminsError = null;

  if (!masterQueryError) {
    try {
      const adminsMasterRow = await db.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = :adminsTable LIMIT 1`,
        { ":adminsTable": adminsTableName }
      );
      adminsTableExists = Boolean(adminsMasterRow && adminsMasterRow.name === adminsTableName);
    } catch (err) {
      adminsError = sanitizeErrorMessage(err);
    }
  } else {
    adminsError = masterQueryError;
  }

  if (!adminsTableExists && !adminsError && !masterQueryError) {
    blockers.push({
      code: "ADMINS_TABLE_MISSING",
      category: "admins",
      message: `Required authorization table '${adminsTableName}' does not exist`,
    });
  } else if (adminsTableExists) {
    try {
      const totalRow = await db.get(
        `SELECT COUNT(*) AS cnt FROM ${adminsTableName}`
      );
      const activeRow = await db.get(
        `SELECT COUNT(*) AS cnt FROM ${adminsTableName} WHERE active = 1 AND LOWER(TRIM(role)) IN ('admin', 'super_admin', 'superadmin')`
      );
      totalAdminsCount = Number(totalRow?.cnt ?? 0);
      activeAdminsCount = Number(activeRow?.cnt ?? 0);
      if (activeAdminsCount <= 0) {
        blockers.push({
          code: "ZERO_ACTIVE_ADMINS",
          category: "admins",
          message: `Table '${adminsTableName}' has 0 active rows with accepted role (admin, super_admin, superadmin)`,
        });
      }
    } catch (err) {
      adminsError = sanitizeErrorMessage(err);
      blockers.push({
        code: "ADMINS_QUERY_FAILED",
        category: "admins",
        message: adminsError,
      });
    }
  } else if (adminsError) {
    blockers.push({
      code: "ADMINS_QUERY_FAILED",
      category: "admins",
      message: adminsError,
    });
  }

  const adminsSummary = {
    tableExists: adminsTableExists,
    totalAdminsCount,
    activeAdminsCount,
    inactiveOrOtherRoleCount: Math.max(0, totalAdminsCount - activeAdminsCount),
    acceptedRoles: ACCEPTED_ADMIN_ROLES,
    ready: adminsTableExists && activeAdminsCount > 0 && !adminsError && !masterQueryError,
    error: adminsError,
  };

  // 3. Schema tables (57), incremental columns (2), and indexes (118 + legacy check)
  const expectedTableNames = TABLE_DEFINITIONS.map((t) => `${p}${t.table}`);
  const missingTables = masterQueryError
    ? expectedTableNames
    : expectedTableNames.filter((name) => !tableMap.has(name));

  const expectedIndexNames = INDEX_DEFINITIONS.map((i) => `${p}${i.name}`);
  const missingIndexes = masterQueryError
    ? expectedIndexNames
    : expectedIndexNames.filter((name) => !indexMap.has(name));

  const idemIdxName = `${p}uq_ticket_replies_idempotency`;
  const idemIdxRow = indexMap.get(idemIdxName);
  const legacyIdempotencyIndexNeedsUpgrade = Boolean(
    idemIdxRow &&
      typeof idemIdxRow.sql === "string" &&
      idemIdxRow.sql.length > 0 &&
      !idemIdxRow.sql.toUpperCase().includes("COALESCE(SENDER_ID")
  );
  if (legacyIdempotencyIndexNeedsUpgrade && !missingIndexes.includes(idemIdxName)) {
    missingIndexes.push(idemIdxName);
  }

  const columnDetails = [];
  const missingColumns = [];
  for (const colSpec of INCREMENTAL_COLUMNS) {
    const tblName = `${p}${colSpec.table}`;
    const tblRow = tableMap.get(tblName);
    const tableExists = Boolean(tblRow);
    let present = false;
    if (tblRow && typeof tblRow.sql === "string" && tblRow.sql.length > 0) {
      const colRegex = new RegExp(`\\b${colSpec.column}\\b`, "i");
      present = colRegex.test(tblRow.sql);
    }
    const qualified = `${tblName}.${colSpec.column}`;
    columnDetails.push({
      column: qualified,
      tableExists,
      present,
    });
    if (!present) {
      missingColumns.push(qualified);
    }
  }

  const schemaSummary = {
    expectedVersion: SCHEMA_VERSION,
    expectedChecksum: SCHEMA_CHECKSUM,
    queryError: masterQueryError,
    expectedCounts: {
      tables: EXPECTED_TABLE_COUNT,
      indexes: EXPECTED_INDEX_COUNT,
      incrementalColumns: EXPECTED_INCREMENTAL_COLUMN_COUNT,
    },
    actualCounts: {
      tables: masterQueryError ? 0 : EXPECTED_TABLE_COUNT - missingTables.length,
      indexes: masterQueryError ? 0 : EXPECTED_INDEX_COUNT - missingIndexes.length,
      incrementalColumns: masterQueryError
        ? 0
        : EXPECTED_INCREMENTAL_COLUMN_COUNT - missingColumns.length,
    },
    missingTables,
    missingIndexes,
    missingColumns,
    columnDetails,
    legacyIdempotencyIndexNeedsUpgrade,
    ok:
      !masterQueryError &&
      missingTables.length === 0 &&
      missingIndexes.length === 0 &&
      missingColumns.length === 0 &&
      !legacyIdempotencyIndexNeedsUpgrade,
  };

  // 4. Triggers (18) & Normalized SQL Definition Comparison
  const expectedTriggerNameSet = new Set();
  const missingTriggers = [];
  const sqlMismatches = [];
  let matchedSqlCount = 0;

  for (const trg of TRIGGER_TEMPLATES) {
    const expectedName = `${p}${trg.name}`;
    expectedTriggerNameSet.add(expectedName);
    const expectedRawSql = renderCreateTriggerSQL(trg, p);
    const expectedNormalizedSql = normalizeTriggerSqlForComparison(expectedRawSql);
    const actualRow = triggerMap.get(expectedName);

    if (!actualRow || masterQueryError) {
      missingTriggers.push(expectedName);
      continue;
    }

    const actualNormalizedSql = normalizeTriggerSqlForComparison(actualRow.sql);
    if (!actualNormalizedSql) {
      sqlMismatches.push({
        name: expectedName,
        table: `${p}${trg.table}`,
        reason: "MISSING_ACTUAL_TRIGGER_SQL",
        expectedNormalizedSql,
        actualNormalizedSql: "",
      });
    } else if (actualNormalizedSql !== expectedNormalizedSql) {
      sqlMismatches.push({
        name: expectedName,
        table: `${p}${trg.table}`,
        reason: "NORMALIZED_SQL_MISMATCH",
        expectedNormalizedSql,
        actualNormalizedSql,
      });
    } else {
      matchedSqlCount += 1;
    }
  }

  const extraTriggers = [];
  for (const [trgName, row] of triggerMap.entries()) {
    if (!expectedTriggerNameSet.has(trgName)) {
      extraTriggers.push({
        name: trgName,
        table: row?.tbl_name || null,
      });
    }
  }

  const triggersSummary = {
    expected: EXPECTED_TRIGGER_COUNT,
    presentCount: masterQueryError
      ? 0
      : EXPECTED_TRIGGER_COUNT - missingTriggers.length,
    matchedSqlCount: masterQueryError ? 0 : matchedSqlCount,
    missingTriggers,
    sqlMismatches,
    extraTriggers,
    ok:
      !masterQueryError &&
      missingTriggers.length === 0 &&
      sqlMismatches.length === 0,
  };

  // 5. Inspect `_schema_migrations`
  const migrationsTableName = `${p}_schema_migrations`;
  const migrationsTableExists = tableMap.has(migrationsTableName);
  let migrationRows = [];
  let migrationsError = null;

  if (migrationsTableExists && !masterQueryError) {
    try {
      const rawRows =
        (await db.all(
          `SELECT version, name, checksum, status, applied_at, rolled_back_at FROM ${migrationsTableName} ORDER BY applied_at ASC, version ASC`
        )) || [];
      migrationRows = rawRows.map((r) => ({
        version: r.version !== undefined && r.version !== null ? String(r.version) : null,
        name: r.name !== undefined && r.name !== null ? String(r.name) : null,
        checksum: r.checksum !== undefined && r.checksum !== null ? String(r.checksum) : null,
        status: r.status !== undefined && r.status !== null ? String(r.status) : null,
        appliedAt: r.applied_at ?? null,
        rolledBackAt: r.rolled_back_at ?? null,
      }));
    } catch (err) {
      migrationsError = sanitizeErrorMessage(err);
    }
  }

  const currentVersionRow =
    migrationRows.find((r) => r.version === SCHEMA_VERSION) || null;
  const checksumMatches = Boolean(
    currentVersionRow && currentVersionRow.checksum === SCHEMA_CHECKSUM
  );
  const currentStatus = !migrationsTableExists
    ? "missing_table"
    : migrationsError
      ? "query_error"
      : currentVersionRow
        ? currentVersionRow.status || "unknown"
        : "missing_target_version";

  if (currentStatus === "applying") {
    warnings.push({
      code: "MIGRATION_STATUS_APPLYING",
      category: "migrations",
      message: `Migration version '${SCHEMA_VERSION}' is currently in status 'applying' (possible interrupted previous run)`,
    });
  }

  const migrationsSummary = {
    tableExists: migrationsTableExists,
    expectedVersion: SCHEMA_VERSION,
    expectedChecksum: SCHEMA_CHECKSUM,
    rowCount: migrationRows.length,
    rows: migrationRows,
    currentVersionRow,
    status: currentStatus,
    checksumMatches,
    ok:
      !masterQueryError &&
      migrationsTableExists &&
      !migrationsError &&
      Boolean(currentVersionRow) &&
      currentVersionRow.status === "applied" &&
      checksumMatches,
    error: migrationsError,
  };

  // 6. Inspect all 10 required seed groups (count-only, zero PII/row content)
  const seedGroups = {};
  const verifiedSeedGroups = [];
  const missingSeedGroups = [];

  for (const spec of EXPECTED_SEED_SPECS) {
    const tblName = `${p}${spec.table}`;
    const tblExists = !masterQueryError && tableMap.has(tblName);
    if (!tblExists) {
      seedGroups[spec.group] = {
        table: tblName,
        tableExists: false,
        count: 0,
        singletonPresent: spec.singletonIdOne ? false : null,
        minExpected: spec.minExpected,
        met: false,
        error: null,
      };
      missingSeedGroups.push(spec.group);
      continue;
    }

    try {
      const cntRow = await db.get(`SELECT COUNT(*) AS cnt FROM ${tblName}`);
      const count = Number(cntRow?.cnt ?? 0);
      let singletonPresent = null;
      if (spec.singletonIdOne) {
        const singletonRow = await db.get(
          `SELECT COUNT(*) AS cnt FROM ${tblName} WHERE id = 1`
        );
        singletonPresent = Number(singletonRow?.cnt ?? 0) >= 1;
      }
      const met = spec.singletonIdOne
        ? Boolean(singletonPresent) && count >= spec.minExpected
        : count >= spec.minExpected;

      seedGroups[spec.group] = {
        table: tblName,
        tableExists: true,
        count,
        singletonPresent,
        minExpected: spec.minExpected,
        met,
        error: null,
      };
      if (met) {
        verifiedSeedGroups.push(spec.group);
      } else {
        missingSeedGroups.push(spec.group);
      }
    } catch (err) {
      seedGroups[spec.group] = {
        table: tblName,
        tableExists: true,
        count: 0,
        singletonPresent: spec.singletonIdOne ? false : null,
        minExpected: spec.minExpected,
        met: false,
        error: sanitizeErrorMessage(err),
      };
      missingSeedGroups.push(spec.group);
    }
  }

  const seedsSummary = {
    expectedGroups: EXPECTED_SEED_SPECS.length,
    verifiedCount: verifiedSeedGroups.length,
    verifiedGroups: verifiedSeedGroups,
    missingGroups: missingSeedGroups,
    groups: seedGroups,
    ok: !masterQueryError && missingSeedGroups.length === 0,
  };

  // 7. Non-intrusive bootstrap lease lock check in `${p}_s2s_nonces` (count + expires_at only)
  const noncesTableName = `${p}_s2s_nonces`;
  let lockStatus = {
    tableExists: !masterQueryError && tableMap.has(noncesTableName),
    lockPresent: false,
    expiresAt: null,
    error: null,
  };
  if (lockStatus.tableExists) {
    try {
      const lockKey = `__bootstrap_lock__:${p || "default"}`;
      const lockRow = await db.get(
        `SELECT COUNT(*) AS cnt, MAX(expires_at) AS expires_at FROM ${noncesTableName} WHERE nonce = :lockKey`,
        { ":lockKey": lockKey }
      );
      const cnt = Number(lockRow?.cnt ?? 0);
      lockStatus.lockPresent = cnt > 0;
      lockStatus.expiresAt = cnt > 0 && lockRow?.expires_at !== null ? Number(lockRow.expires_at) : null;
      if (lockStatus.lockPresent) {
        warnings.push({
          code: "BOOTSTRAP_LOCK_ROW_PRESENT",
          category: "concurrency",
          message: "A bootstrap lease lock row is currently present in _s2s_nonces",
        });
      }
    } catch (err) {
      lockStatus.error = sanitizeErrorMessage(err);
    }
  }

  const fullyBootstrapped =
    schemaSummary.ok &&
    triggersSummary.ok &&
    migrationsSummary.ok &&
    seedsSummary.ok;

  const adminsReady = adminsSummary.ready;
  const readyForBootstrap =
    appIdVerification.verified &&
    !masterQueryError &&
    adminsReady &&
    blockers.length === 0;

  const bootstrapState = !readyForBootstrap
    ? "blocked"
    : fullyBootstrapped
      ? "already_bootstrapped"
      : "bootstrap_needed";

  return {
    ok: !masterQueryError && blockers.length === 0,
    readOnly: true,
    queryMode: "SELECT_ONLY",
    moduleVersion: AUDIT_MODULE_VERSION,
    queriesExecuted: db.queriesExecuted,
    appIdVerification,
    readyForBootstrap,
    fullyBootstrapped,
    needsBootstrap: !fullyBootstrapped,
    adminsReady,
    bootstrapState,
    blockers,
    warnings,
    admins: adminsSummary,
    schema: schemaSummary,
    triggers: triggersSummary,
    migrations: migrationsSummary,
    seeds: seedsSummary,
    lockStatus,
  };
}

export default async function (input = {}, ctx = {}) {
  return await runRemoteReadOnlyAudit({
    ctx,
    input,
    db: ctx?.db || rawDb,
    targetAppId:
      ctx?.targetAppId ?? ctx?.telegramAppId ?? ctx?.appId ?? input?.targetAppId ?? input?.telegramAppId ?? input?.appId,
    webAppUrl: ctx?.webAppUrl ?? input?.webAppUrl,
    cloudflareBaseUrl: ctx?.cloudflareBaseUrl ?? input?.cloudflareBaseUrl,
    requiredChannel: ctx?.requiredChannel ?? input?.requiredChannel,
    botUsername: ctx?.botUsername ?? input?.botUsername,
    environment: ctx?.environment ?? input?.environment,
  });
}
