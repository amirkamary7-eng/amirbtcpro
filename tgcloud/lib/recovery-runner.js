// ============================================================================
// Batch 4D-D — Pending Refunds Recovery & Retention Runner
// File: tgcloud/lib/recovery-runner.js
// ============================================================================
// Pure V8-isolate compatible engine for recovering failed refund records in
// `pending_refunds` and enforcing conservative 90-day retention:
// - Zero Node.js built-ins, zero `process.env`, zero `Buffer`, zero npm imports.
// - Always enforces `createPublicDbProxy(db)` and R33 / maintenance locks.
// - Pre-validates original debit transactions & reconciles split refund refs
//   (`${origRef}_refund` vs `refund:tx:${id}` vs row.refund_ref_id) BEFORE
//   issuing any credit, preventing duplicate refunds even across crashes.
// - Uses atomic lease claims (`claim_token`, `claimed_at`), bounded batches,
//   exponential backoff (`next_retry_at`), stale-claim fencing, and fail-closed
//   quarantine (`exhausted`) after `RECOVERY_MAX_RETRIES` or on data conflicts.
// - Retention ONLY deletes `pending_refunds` rows with `status IN ('completed',
//   'settled')` strictly older than 90 days in bounded batches; never deletes
//   `pending`, `processing`, `exhausted`, ledger, balance, audit, or migration data.
// ============================================================================

import { createPublicDbProxy } from "./secrets-vault.js";
import { assertPublicDbProxyEnforced } from "./security-boundary.js";
import {
  refundTransaction,
  buildWalletFenceWhereClause,
  buildRefundMatchPredicate,
  buildArchivedRefundMatchPredicate,
  validateRefundTxRecord,
} from "./wallet-ledger.js";

export const OPPORTUNISTIC_RECOVERY_DEFAULT_BATCH_SIZE = 3;
export const OPPORTUNISTIC_RECOVERY_MAX_BATCH_SIZE = 5;
export const OPPORTUNISTIC_RECOVERY_LEASE_SECONDS = 120;

export const ADMIN_RECOVERY_DEFAULT_BATCH_SIZE = 10;
export const ADMIN_RECOVERY_MAX_BATCH_SIZE = 20;
export const ADMIN_RECOVERY_DEFAULT_LEASE_SECONDS = 120;
export const ADMIN_RECOVERY_MIN_LEASE_SECONDS = 15;
export const ADMIN_RECOVERY_MAX_LEASE_SECONDS = 300;

export const RECOVERY_MAX_RETRIES = 10;
export const RECOVERY_RETRY_BACKOFF_BASE_SECONDS = 60;
export const RECOVERY_RETRY_BACKOFF_MAX_SECONDS = 3600;

export const PENDING_REFUNDS_RETENTION_DAYS = 90;
export const PENDING_REFUNDS_RETENTION_MIN_DAYS = 90;
export const OPPORTUNISTIC_RETENTION_DEFAULT_LIMIT = 50;
export const OPPORTUNISTIC_RETENTION_MAX_LIMIT = 100;
export const ADMIN_RETENTION_DEFAULT_LIMIT = 100;
export const ADMIN_RETENTION_MAX_LIMIT = 500;

export const RECOVERY_DRAIN_REQUIRED_PERMISSION = "wallet.manage";

export const OPPORTUNISTIC_RECOVERY_RPC_TRIGGER_ROUTES = Object.freeze([
  Object.freeze({ method: "POST", pathname: "/api/sessions/heartbeat" }),
  Object.freeze({ method: "GET", pathname: "/api/users/bootstrap" }),
  Object.freeze({ method: "GET", pathname: "/api/notifications/platform/unread-count" }),
  Object.freeze({ method: "GET", pathname: "/api/notifications/platform/list" }),
  Object.freeze({ method: "GET", pathname: "/api/notifications/unread-count" }),
]);

const SAFE_ERROR_CODES = Object.freeze(
  new Set([
    "INVALID_SERVER_TIME",
    "INVALID_RETENTION_DAYS",
    "RECOVERY_DRAIN_FAILED",
    "OPPORTUNISTIC_RECOVERY_FAILED",
  ])
);

export function normalizeRecoveryPrefix(rawPrefix = "") {
  const prefix = String(rawPrefix ?? "");
  if (prefix === "") return "";
  if (!/^[a-zA-Z0-9_]{1,32}$/.test(prefix)) {
    throw new Error("INVALID_PREFIX: Table prefix contains disallowed characters");
  }
  return prefix;
}

function toNonNegativeSafeInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function sanitizeWorkerSource(rawSource) {
  const clean = String(rawSource || "native")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_:-]/g, "_")
    .slice(0, 40);
  return clean || "native";
}

function resolveBoundedNowSec(rawNowSec) {
  if (rawNowSec === undefined || rawNowSec === null) {
    return Math.floor(Date.now() / 1000);
  }
  if (typeof rawNowSec !== "number" || !Number.isFinite(rawNowSec)) {
    return null;
  }
  const floored = Math.floor(rawNowSec);
  if (!Number.isSafeInteger(floored) || floored <= 0) {
    return null;
  }
  return floored;
}

function generateRecoveryClaimToken(workerId, nowSec) {
  const randomBytes = new Uint8Array(12);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(randomBytes);
  } else {
    for (let i = 0; i < 12; i++) randomBytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = "";
  for (let i = 0; i < randomBytes.length; i++) {
    hex += randomBytes[i].toString(16).padStart(2, "0");
  }
  return `${sanitizeWorkerSource(workerId)}:${nowSec}:${hex}`;
}

export function sanitizeRecoveryErrorText(err, maxLen = 200) {
  const raw = err instanceof Error ? err.message : String(err || "Unknown error");
  const redacted = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "bot[REDACTED]")
    .replace(/app\d+:[A-Za-z0-9_-]+/gi, "app[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED_PAT]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, "[REDACTED_PAT]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, "[REDACTED_TOKEN]")
    .replace(
      /((?:token|secret|password|api_key|apikey|authorization|x-telegram-bot-api-secret-token)\s*[:=]\s*["']?)[^"'\s&,;]+/gi,
      "$1[REDACTED]"
    );
  const safeMax = Math.max(16, Number(maxLen) || 200);
  return redacted.slice(0, safeMax);
}

export function computeRecoveryNextRetryAt(nowSec, retryCount, baseSeconds = RECOVERY_RETRY_BACKOFF_BASE_SECONDS) {
  const base = Number.isFinite(Number(baseSeconds)) && Number(baseSeconds) >= 1
    ? Math.floor(Number(baseSeconds))
    : RECOVERY_RETRY_BACKOFF_BASE_SECONDS;
  const attempt = Math.max(1, Math.floor(Number(retryCount) || 1));
  const exponent = Math.min(10, attempt - 1);
  const delay = Math.min(RECOVERY_RETRY_BACKOFF_MAX_SECONDS, base * (2 ** exponent));
  return Math.floor(nowSec) + delay;
}

export function sanitizeRecoveryDrainSummary(rawSummary) {
  const s = rawSummary && typeof rawSummary === "object" ? rawSummary : {};
  const rec = s.recovery && typeof s.recovery === "object" ? s.recovery : s;
  const ret = s.retention && typeof s.retention === "object" ? s.retention : {};

  const rawErrCode = typeof s.errorCode === "string"
    ? s.errorCode.trim()
    : typeof s.error === "string"
      ? s.error.trim()
      : null;
  const safeErrorCode = rawErrCode && SAFE_ERROR_CODES.has(rawErrCode)
    ? rawErrCode
    : s.ok === false
      ? "RECOVERY_DRAIN_FAILED"
      : null;

  return {
    ok: Boolean(s.ok),
    skippedMaintenance: Boolean(s.skippedMaintenance),
    recovery: {
      claimed: toNonNegativeSafeInt(rec.claimed),
      recovered: toNonNegativeSafeInt(rec.recovered),
      reconciled: toNonNegativeSafeInt(rec.reconciled),
      retried: toNonNegativeSafeInt(rec.retried),
      exhausted: toNonNegativeSafeInt(rec.exhausted),
      releasedMaintenance: toNonNegativeSafeInt(rec.releasedMaintenance),
      releasedDeletion: toNonNegativeSafeInt(rec.releasedDeletion),
      staleAborted: toNonNegativeSafeInt(rec.staleAborted),
      expiredExhaustedSettled: toNonNegativeSafeInt(rec.expiredExhaustedSettled),
      expiredExhaustedFinalized: toNonNegativeSafeInt(rec.expiredExhaustedFinalized),
    },
    retention: {
      ran: Boolean(ret.ran),
      deleted: toNonNegativeSafeInt(ret.deleted),
      retentionDays: toNonNegativeSafeInt(ret.retentionDays || PENDING_REFUNDS_RETENTION_DAYS),
      limit: toNonNegativeSafeInt(ret.limit),
    },
    ...(safeErrorCode ? { errorCode: safeErrorCode } : {}),
  };
}

export function shouldTriggerOpportunisticRecoveryForRpc({
  method,
  pathname,
  status,
  hasVerifiedPlatformUser,
  disableOpportunisticRecovery = false,
} = {}) {
  if (disableOpportunisticRecovery === true) return false;
  if (hasVerifiedPlatformUser !== true) return false;
  const numericStatus = Number(status);
  if (!Number.isFinite(numericStatus) || numericStatus < 200 || numericStatus >= 400) {
    return false;
  }
  const upperMethod = String(method || "").trim().toUpperCase();
  const cleanPath = String(pathname || "").trim();
  for (const route of OPPORTUNISTIC_RECOVERY_RPC_TRIGGER_ROUTES) {
    if (route.method === upperMethod && route.pathname === cleanPath) {
      return true;
    }
  }
  return false;
}

async function isMaintenanceActive(db, p, nowSec) {
  const lockRow = await db.get(
    `SELECT id FROM ${p}app_content l
     WHERE (
       l.id = 'ledger_maintenance_lock'
       AND UPPER(l.title) = 'LOCKED'
       AND (
         json_valid(l.sections) = 0
         OR json_extract(l.sections, '$.expires_at') IS NULL
         OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
       )
     ) OR (
       l.id = 'system_maintenance_state'
       AND json_valid(l.sections) = 1
       AND json_extract(l.sections, '$.enabled') = 1
     )
     LIMIT 1`,
    { ":nowSec": nowSec }
  );
  return Boolean(lockRow);
}

async function isAccountDeletionClaimActive(db, p, uid, nowSec) {
  const claimRow = await db.get(
    `SELECT id FROM ${p}app_content c
     WHERE c.id = ('claim:acct_del:' || :uid)
       AND (
         UPPER(c.title) IN ('LOCKED', 'IN_PROGRESS')
         OR (
           json_valid(c.sections) = 1
           AND json_extract(c.sections, '$.state') IN ('PENDING', 'BURNED', 'ARCHIVED')
         )
       )
       AND (
         json_valid(c.sections) = 0
         OR json_extract(c.sections, '$.lease_until') IS NULL
         OR CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec
       )
     LIMIT 1`,
    { ":uid": uid, ":nowSec": nowSec }
  );
  return Boolean(claimRow);
}

async function isUserDeletedOrMissing(db, p, uid) {
  const tomb = await db.get(
    `SELECT telegram_id FROM ${p}deleted_users WHERE telegram_id = :uid LIMIT 1`,
    { ":uid": uid }
  );
  if (tomb) return { deletedOrMissing: true, reason: "USER_TOMBSTONED" };
  const userRow = await db.get(
    `SELECT telegram_id FROM ${p}users WHERE telegram_id = :uid LIMIT 1`,
    { ":uid": uid }
  );
  if (!userRow) return { deletedOrMissing: true, reason: "USER_NOT_FOUND" };
  return { deletedOrMissing: false, reason: null };
}

function parsePendingRefundMetadata(rawMeta) {
  if (!rawMeta) return {};
  if (typeof rawMeta === "object" && !Array.isArray(rawMeta)) return rawMeta;
  if (typeof rawMeta === "string") {
    try {
      const parsed = JSON.parse(rawMeta);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function buildNamedRefPlaceholders(refs, prefix = ":ref") {
  const params = {};
  const placeholders = [];
  for (let i = 0; i < refs.length; i++) {
    const key = `${prefix}${i}`;
    placeholders.push(key);
    params[key] = refs[i];
  }
  return { placeholders, params };
}

async function findExistingRefundTransactions(db, p, candidateRefs, origTx = null) {
  const uniqueRefs = [...new Set((candidateRefs || []).map((r) => String(r || "").trim()).filter(Boolean))];
  if (origTx && Number.isSafeInteger(Number(origTx.id)) && Number(origTx.id) > 0) {
    const origTxRef = origTx.ref_id != null ? String(origTx.ref_id).trim() : "";
    const { predicateSql, bindParams } = buildRefundMatchPredicate(
      "",
      uniqueRefs,
      origTx.id,
      origTxRef,
      ":recSel"
    );
    return (
      (await db.all(
        `SELECT id, user_id, amount, tx_type, status, ref_id, metadata
         FROM ${p}token_transactions
         WHERE ${predicateSql}
         ORDER BY id ASC`,
        bindParams
      )) || []
    );
  }
  if (uniqueRefs.length === 0) return [];
  const { placeholders, params } = buildNamedRefPlaceholders(uniqueRefs, ":rref");
  return (
    (await db.all(
      `SELECT id, user_id, amount, tx_type, status, ref_id, metadata
       FROM ${p}token_transactions
       WHERE ref_id IN (${placeholders.join(", ")})
       ORDER BY id ASC`,
      params
    )) || []
  );
}

function deriveExpectedOriginalTarget(item, meta, origTx = null) {
  let origTxId = null;
  if (origTx && Number.isSafeInteger(Number(origTx.id)) && Number(origTx.id) > 0) {
    origTxId = Number(origTx.id);
  } else {
    const metaTxIdRaw = meta?.originalTxId ?? meta?.original_tx_id ?? null;
    if (
      metaTxIdRaw !== null &&
      metaTxIdRaw !== undefined &&
      typeof metaTxIdRaw !== "boolean" &&
      typeof metaTxIdRaw !== "object"
    ) {
      const str = String(metaTxIdRaw).trim();
      if (/^\d+$/.test(str)) {
        const parsed = Number(str);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          origTxId = parsed;
        }
      }
    }
    if (origTxId === null) {
      const refundRefId = item?.refund_ref_id != null ? String(item.refund_ref_id).trim() : "";
      if (/^refund:tx:(\d+)$/.test(refundRefId)) {
        const parsed = Number(refundRefId.slice("refund:tx:".length));
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          origTxId = parsed;
        }
      }
    }
  }

  let origRefId = "";
  const origTxRef = origTx?.ref_id != null ? String(origTx.ref_id).trim() : "";
  const itemOrigRef = item?.original_ref_id != null ? String(item.original_ref_id).trim() : "";
  const refundRefId = item?.refund_ref_id != null ? String(item.refund_ref_id).trim() : "";
  if (origTxRef) {
    origRefId = origTxRef;
  } else if (itemOrigRef) {
    origRefId = itemOrigRef;
  } else if (refundRefId.endsWith("_refund") && refundRefId.length > 7) {
    origRefId = refundRefId.slice(0, -7);
  }

  return { origTxId, origRefId };
}

async function findArchivedRefundTransactions(db, p, uid, candidateRefs, origTarget = null) {
  const { predicateSql, bindParams } = buildArchivedRefundMatchPredicate(
    "",
    candidateRefs,
    {
      origTxId: origTarget?.origTxId ?? null,
      origRefId: origTarget?.origRefId ?? "",
    },
    ":aref"
  );
  if (predicateSql === "0 = 1") return [];
  return (
    (await db.all(
      `SELECT original_tx_id, account_tombstone_id, amount, tx_type, status, ref_id, metadata
       FROM ${p}token_transactions_archive
       WHERE account_tombstone_id = :tomb
         AND ${predicateSql}
       ORDER BY id ASC`,
      { ":tomb": `deleted:${uid}`, ...bindParams }
    )) || []
  );
}

async function resolveAndValidateOriginalDebitTx(db, p, row, meta) {
  const uid = String(row.user_id || "").trim();
  const expectedAmount = Number(row.amount);
  const originalRefId = row.original_ref_id != null ? String(row.original_ref_id).trim() : "";
  const refundRefId = row.refund_ref_id != null ? String(row.refund_ref_id).trim() : "";

  const metaTxIdRaw = meta.originalTxId ?? meta.original_tx_id ?? null;
  let candidateDebits = [];

  if (metaTxIdRaw !== null && metaTxIdRaw !== undefined && String(metaTxIdRaw).trim() !== "") {
    const parsedId = Number(metaTxIdRaw);
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      return { ok: false, errorCode: "INVALID_ORIGINAL_TX_ID" };
    }
    const tx = await db.get(
      `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE id = :id`,
      { ":id": parsedId }
    );
    if (tx) candidateDebits = [tx];
  } else if (originalRefId) {
    candidateDebits =
      (await db.all(
        `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 2`,
        { ":ref": originalRefId }
      )) || [];
  } else if (/^refund:tx:(\d+)$/.test(refundRefId)) {
    const parsedId = Number(refundRefId.slice("refund:tx:".length));
    if (Number.isSafeInteger(parsedId) && parsedId > 0) {
      const tx = await db.get(
        `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE id = :id`,
        { ":id": parsedId }
      );
      if (tx) candidateDebits = [tx];
    }
  } else if (refundRefId.endsWith("_refund") && refundRefId.length > 7) {
    const derivedOrigRef = refundRefId.slice(0, -7);
    candidateDebits =
      (await db.all(
        `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 2`,
        { ":ref": derivedOrigRef }
      )) || [];
  }

  if (candidateDebits.length > 1) {
    return { ok: false, errorCode: "AMBIGUOUS_ORIGINAL_DEBIT_TX" };
  }
  if (candidateDebits.length === 0) {
    return { ok: false, errorCode: "ORIGINAL_DEBIT_NOT_FOUND" };
  }

  const origTx = candidateDebits[0];
  if (String(origTx.user_id) !== uid) {
    return { ok: false, errorCode: "ORIGINAL_TX_USER_MISMATCH" };
  }
  const signedAmt = Number(origTx.amount);
  if (!Number.isSafeInteger(signedAmt) || signedAmt >= 0) {
    return { ok: false, errorCode: "ORIGINAL_TX_NOT_DEBIT" };
  }
  if (Math.abs(signedAmt) !== expectedAmount) {
    return { ok: false, errorCode: "ORIGINAL_TX_AMOUNT_MISMATCH" };
  }
  if (String(origTx.status || "completed") !== "completed") {
    return { ok: false, errorCode: "ORIGINAL_TX_NOT_COMPLETED" };
  }
  const origTxRef = origTx.ref_id != null ? String(origTx.ref_id).trim() : "";
  if (originalRefId && origTxRef && origTxRef !== originalRefId) {
    return { ok: false, errorCode: "ORIGINAL_REF_MISMATCH" };
  }

  return { ok: true, origTx };
}

function validateRefundTxMatch(tx, uid, expectedAmount, origTx = null) {
  if (origTx && Number.isSafeInteger(Number(origTx.id)) && Number(origTx.id) > 0) {
    const origTxRef = origTx.ref_id != null ? String(origTx.ref_id).trim() : "";
    return validateRefundTxRecord(tx, {
      userId: uid,
      refundAmount: expectedAmount,
      origTxId: origTx.id,
      origRefId: origTxRef,
    }).ok;
  }
  return Boolean(
    tx &&
      String(tx.user_id) === String(uid) &&
      Number(tx.amount) === Number(expectedAmount) &&
      ["refund", "marketplace_refund"].includes(String(tx.tx_type)) &&
      String(tx.status || "completed") === "completed"
  );
}

/**
 * Cheap read-only pre-check for actionable `pending_refunds` recovery or retention work.
 */
export async function hasPendingRecoveryOrRetentionWork(
  db,
  {
    prefix = "",
    nowSec = Math.floor(Date.now() / 1000),
    leaseTimeoutSeconds = OPPORTUNISTIC_RECOVERY_LEASE_SECONDS,
    includeRetention = true,
    retentionDays = PENDING_REFUNDS_RETENTION_DAYS,
  } = {}
) {
  const p = normalizeRecoveryPrefix(prefix);
  const cutoff =
    nowSec - Math.max(5, Math.floor(Number(leaseTimeoutSeconds) || OPPORTUNISTIC_RECOVERY_LEASE_SECONDS));

  const recRow = await db.get(
    `SELECT 1 AS has_work
     FROM ${p}pending_refunds
     WHERE (
       status = 'pending'
       AND (next_retry_at IS NULL OR next_retry_at <= :nowSec)
     ) OR (
       status = 'processing'
       AND claimed_at IS NOT NULL
       AND claimed_at <= :cutoff
     )
     LIMIT 1`,
    { ":nowSec": nowSec, ":cutoff": cutoff }
  );
  if (recRow && Number(recRow.has_work) === 1) {
    return true;
  }

  if (includeRetention) {
    const safeDays = Math.max(
      PENDING_REFUNDS_RETENTION_MIN_DAYS,
      Math.floor(Number(retentionDays) || PENDING_REFUNDS_RETENTION_DAYS)
    );
    const retentionCutoff = nowSec - safeDays * 86400;
    const retRow = await db.get(
      `SELECT 1 AS has_work
       FROM ${p}pending_refunds
       WHERE status IN ('completed', 'settled')
         AND created_at < :retCutoff
         AND COALESCE(updated_at, created_at) < :retCutoff
       LIMIT 1`,
      { ":retCutoff": retentionCutoff }
    );
    if (retRow && Number(retRow.has_work) === 1) {
      return true;
    }
  }

  return false;
}

/**
 * Bounded conservative retention cleanup for `pending_refunds`.
 * Deletes ONLY `status IN ('completed', 'settled')` rows strictly older than 90 days.
 */
export async function runPendingRefundRetentionBatch(db, options = {}) {
  const p = normalizeRecoveryPrefix(options.prefix || "");
  const publicDb = db.__isRestrictedPublicProxy === true ? db : createPublicDbProxy(db);
  assertPublicDbProxyEnforced(publicDb, "recovery-runner/retention");

  const nowSec = resolveBoundedNowSec(options.nowSec);
  if (nowSec === null) {
    return {
      ok: false,
      ran: false,
      deleted: 0,
      retentionDays: PENDING_REFUNDS_RETENTION_DAYS,
      limit: 0,
      errorCode: "INVALID_SERVER_TIME",
    };
  }

  const rawDays = options.retentionDays !== undefined ? Number(options.retentionDays) : PENDING_REFUNDS_RETENTION_DAYS;
  if (!Number.isSafeInteger(rawDays) || rawDays < PENDING_REFUNDS_RETENTION_MIN_DAYS) {
    return {
      ok: false,
      ran: false,
      deleted: 0,
      retentionDays: PENDING_REFUNDS_RETENTION_DAYS,
      limit: 0,
      errorCode: "INVALID_RETENTION_DAYS",
    };
  }

  const requestedLimit =
    options.limit !== undefined && options.limit !== null
      ? Number(options.limit)
      : ADMIN_RETENTION_DEFAULT_LIMIT;
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit >= 1
      ? Math.min(ADMIN_RETENTION_MAX_LIMIT, Math.floor(requestedLimit))
      : ADMIN_RETENTION_DEFAULT_LIMIT;

  if (await isMaintenanceActive(publicDb, p, nowSec)) {
    return {
      ok: true,
      skippedMaintenance: true,
      ran: false,
      deleted: 0,
      retentionDays: rawDays,
      limit,
    };
  }

  const retentionCutoff = nowSec - rawDays * 86400;
  const delRes = await publicDb.run(
    `DELETE FROM ${p}pending_refunds
     WHERE id IN (
       SELECT id FROM ${p}pending_refunds
       WHERE status IN ('completed', 'settled')
         AND created_at < :cutoff
         AND COALESCE(updated_at, created_at) < :cutoff
       ORDER BY created_at ASC, id ASC
       LIMIT :lim
     )`,
    { ":cutoff": retentionCutoff, ":lim": limit }
  );
  const deleted = Number(delRes?.rowsAffected ?? delRes?.changes ?? 0);

  return {
    ok: true,
    skippedMaintenance: false,
    ran: true,
    deleted,
    retentionDays: rawDays,
    limit,
  };
}

/**
 * Atomically claims and recovers a bounded batch of `pending_refunds`.
 */
export async function runPendingRefundRecoveryBatch(db, options = {}) {
  const p = normalizeRecoveryPrefix(options.prefix || "");
  const publicDb = db.__isRestrictedPublicProxy === true ? db : createPublicDbProxy(db);
  assertPublicDbProxyEnforced(publicDb, "recovery-runner/batch");

  const nowSec = resolveBoundedNowSec(options.nowSec);
  const summary = {
    ok: true,
    skippedMaintenance: false,
    claimed: 0,
    recovered: 0,
    reconciled: 0,
    retried: 0,
    exhausted: 0,
    releasedMaintenance: 0,
    releasedDeletion: 0,
    staleAborted: 0,
    expiredExhaustedSettled: 0,
    expiredExhaustedFinalized: 0,
  };

  if (nowSec === null) {
    return { ...summary, ok: false, errorCode: "INVALID_SERVER_TIME" };
  }

  const requestedBatch =
    options.batchSize !== undefined && options.batchSize !== null
      ? Number(options.batchSize)
      : ADMIN_RECOVERY_DEFAULT_BATCH_SIZE;
  const batchSize =
    Number.isFinite(requestedBatch) && requestedBatch >= 1
      ? Math.min(ADMIN_RECOVERY_MAX_BATCH_SIZE, Math.floor(requestedBatch))
      : ADMIN_RECOVERY_DEFAULT_BATCH_SIZE;

  const leaseTimeoutSeconds = Math.max(
    ADMIN_RECOVERY_MIN_LEASE_SECONDS,
    Math.min(
      ADMIN_RECOVERY_MAX_LEASE_SECONDS,
      Math.floor(Number(options.leaseTimeoutSeconds) || ADMIN_RECOVERY_DEFAULT_LEASE_SECONDS)
    )
  );
  const maxRetries = Math.max(
    1,
    Math.min(25, Math.floor(Number(options.maxRetries) || RECOVERY_MAX_RETRIES))
  );
  const backoffBaseSeconds =
    options.retryBackoffBaseSeconds !== undefined
      ? Number(options.retryBackoffBaseSeconds)
      : RECOVERY_RETRY_BACKOFF_BASE_SECONDS;
  const workerId = String(options.workerId || "recovery_worker");

  if (await isMaintenanceActive(publicDb, p, nowSec)) {
    return { ...summary, skippedMaintenance: true };
  }

  const staleCutoff = nowSec - leaseTimeoutSeconds;
  const claimToken = generateRecoveryClaimToken(workerId, nowSec);

  const claimRes = await publicDb.run(
    `UPDATE ${p}pending_refunds
     SET status = 'processing',
         claim_token = :token,
         claimed_at = :nowSec,
         last_retry_at = :nowSec,
         retry_count = retry_count + 1,
         updated_at = :nowSec
     WHERE id IN (
       SELECT id FROM ${p}pending_refunds
       WHERE (
         status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= :nowSec)
       ) OR (
         status = 'processing'
         AND claimed_at IS NOT NULL
         AND claimed_at <= :cutoff
       )
       ORDER BY created_at ASC, id ASC
       LIMIT :lim
     )
     RETURNING *`,
    {
      ":token": claimToken,
      ":nowSec": nowSec,
      ":cutoff": staleCutoff,
      ":lim": batchSize,
    }
  );

  const claimedItems = (claimRes?.rows || []).filter(
    (r) => String(r.claim_token) === claimToken && String(r.status) === "processing"
  );
  summary.claimed = claimedItems.length;
  if (claimedItems.length === 0) {
    return summary;
  }

  async function releaseCleanly(itemId, nextRetryAt = null) {
    const r = await publicDb.run(
      `UPDATE ${p}pending_refunds
       SET status = 'pending',
           claim_token = NULL,
           claimed_at = NULL,
           next_retry_at = :nextRetry,
           retry_count = CASE WHEN retry_count > 0 THEN retry_count - 1 ELSE 0 END,
           updated_at = :nowSec
       WHERE id = :id
         AND status = 'processing'
         AND claim_token = :token`,
      {
        ":id": Number(itemId),
        ":token": claimToken,
        ":nextRetry": nextRetryAt,
        ":nowSec": nowSec,
      }
    );
    return Number(r?.rowsAffected ?? r?.changes ?? 0) === 1;
  }

  async function markCompleted(itemId) {
    const r = await publicDb.run(
      `UPDATE ${p}pending_refunds
       SET status = 'completed',
           claim_token = NULL,
           claimed_at = NULL,
           next_retry_at = NULL,
           last_error = NULL,
           updated_at = :nowSec
       WHERE id = :id
         AND status = 'processing'
         AND claim_token = :token`,
      {
        ":id": Number(itemId),
        ":token": claimToken,
        ":nowSec": nowSec,
      }
    );
    return Number(r?.rowsAffected ?? r?.changes ?? 0) === 1;
  }

  async function markExhausted(itemId, errCode, overrideRetryCount = null) {
    const safeErr = sanitizeRecoveryErrorText(errCode, 200);
    const setRetryClause =
      overrideRetryCount !== null && overrideRetryCount !== undefined
        ? `, retry_count = :rc`
        : "";
    const params = {
      ":id": Number(itemId),
      ":token": claimToken,
      ":err": safeErr,
      ":nowSec": nowSec,
    };
    if (overrideRetryCount !== null && overrideRetryCount !== undefined) {
      params[":rc"] = Math.max(0, Math.floor(Number(overrideRetryCount)));
    }
    const r = await publicDb.run(
      `UPDATE ${p}pending_refunds
       SET status = 'exhausted',
           claim_token = NULL,
           claimed_at = NULL,
           next_retry_at = NULL,
           last_error = :err,
           updated_at = :nowSec${setRetryClause}
       WHERE id = :id
         AND status = 'processing'
         AND claim_token = :token`,
      params
    );
    return Number(r?.rowsAffected ?? r?.changes ?? 0) === 1;
  }

  async function scheduleRetry(itemId, currentRetryCount, errText) {
    const safeErr = sanitizeRecoveryErrorText(errText, 200);
    const nextRetryAt = computeRecoveryNextRetryAt(nowSec, currentRetryCount, backoffBaseSeconds);
    const r = await publicDb.run(
      `UPDATE ${p}pending_refunds
       SET status = 'pending',
           claim_token = NULL,
           claimed_at = NULL,
           next_retry_at = :nextRetry,
           last_error = :err,
           updated_at = :nowSec
       WHERE id = :id
         AND status = 'processing'
         AND claim_token = :token`,
      {
        ":id": Number(itemId),
        ":token": claimToken,
        ":nextRetry": nextRetryAt,
        ":err": safeErr,
        ":nowSec": nowSec,
      }
    );
    return Number(r?.rowsAffected ?? r?.changes ?? 0) === 1;
  }

  for (let i = 0; i < claimedItems.length; i++) {
    const item = claimedItems[i];
    const itemId = Number(item.id);
    const uid = String(item.user_id ?? "").trim();
    const amount = Number(item.amount);
    const refundRefId = String(item.refund_ref_id ?? "").trim();
    const currentRetryCount = Math.max(1, Number(item.retry_count || 1));
    const preClaimAttempts = currentRetryCount - 1;
    const meta = parsePendingRefundMetadata(item.metadata);

    if (await isMaintenanceActive(publicDb, p, nowSec)) {
      summary.skippedMaintenance = true;
      for (let j = i; j < claimedItems.length; j++) {
        if (await releaseCleanly(claimedItems[j].id, null)) {
          summary.releasedMaintenance++;
        } else {
          summary.staleAborted++;
        }
      }
      break;
    }

    // 1. Validate record invariants before reading/mutating ledger
    if (!uid || !Number.isSafeInteger(amount) || amount <= 0 || refundRefId.length < 3) {
      if (await markExhausted(itemId, "INVALID_PENDING_REFUND_RECORD")) {
        summary.exhausted++;
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    // 2. Yield to active account deletion claim so cascadeDeleteUser can settle safely
    if (await isAccountDeletionClaimActive(publicDb, p, uid, nowSec)) {
      if (await releaseCleanly(itemId, nowSec + 10)) {
        summary.releasedDeletion++;
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    // 3. Verify original debit transaction integrity BEFORE any credit or reconciliation
    const origCheck = await resolveAndValidateOriginalDebitTx(publicDb, p, item, meta);
    const origTx = origCheck.ok ? origCheck.origTx : null;

    // 4. Build all candidate refund ref_ids (handles split-ref variants cleanly)
    const candidateRefs = [refundRefId];
    if (origTx) {
      candidateRefs.push(`refund:tx:${origTx.id}`);
      const origTxRef = origTx.ref_id != null ? String(origTx.ref_id).trim() : "";
      if (origTxRef) {
        candidateRefs.push(`${origTxRef}_refund`);
      }
    }

    const existingRefundTxs = await findExistingRefundTransactions(publicDb, p, candidateRefs, origTx);
    if (existingRefundTxs.length > 1) {
      if (await markExhausted(itemId, "AMBIGUOUS_REFUND_CONFLICT")) {
        summary.exhausted++;
      } else {
        summary.staleAborted++;
      }
      continue;
    }
    if (existingRefundTxs.length === 1) {
      const existingTx = existingRefundTxs[0];
      if (!validateRefundTxMatch(existingTx, uid, amount, origTx)) {
        if (await markExhausted(itemId, "REFUND_TX_CONFLICT_MISMATCH")) {
          summary.exhausted++;
        } else {
          summary.staleAborted++;
        }
        continue;
      }
      if (await markCompleted(itemId)) {
        if (preClaimAttempts >= maxRetries) {
          summary.expiredExhaustedSettled++;
        } else {
          summary.reconciled++;
        }
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    // Check deleted user status AFTER checking live token_transactions (also inspect archive)
    const userStatus = await isUserDeletedOrMissing(publicDb, p, uid);
    if (userStatus.deletedOrMissing) {
      const origTarget = deriveExpectedOriginalTarget(item, meta, origTx);
      const archiveCandidateRefs = [...candidateRefs];
      if (origTarget.origTxId !== null) {
        archiveCandidateRefs.push(`refund:tx:${origTarget.origTxId}`);
      }
      if (origTarget.origRefId) {
        archiveCandidateRefs.push(`${origTarget.origRefId}_refund`);
      }

      const archivedRefunds = await findArchivedRefundTransactions(
        publicDb,
        p,
        uid,
        archiveCandidateRefs,
        origTarget
      );
      if (archivedRefunds.length > 1) {
        if (await markExhausted(itemId, "AMBIGUOUS_ARCHIVE_REFUND_CONFLICT")) {
          summary.exhausted++;
        } else {
          summary.staleAborted++;
        }
      } else if (archivedRefunds.length === 1) {
        const archTx = archivedRefunds[0];
        const archCheck = validateRefundTxRecord(
          { ...archTx, user_id: archTx.account_tombstone_id },
          {
            userId: `deleted:${uid}`,
            refundAmount: amount,
            origTxId: origTarget.origTxId,
            origRefId: origTarget.origRefId,
          }
        );
        if (archCheck.ok) {
          if (await markCompleted(itemId)) {
            summary.reconciled++;
          } else {
            summary.staleAborted++;
          }
        } else {
          if (await markExhausted(itemId, "REFUND_ARCHIVE_CONFLICT_MISMATCH")) {
            summary.exhausted++;
          } else {
            summary.staleAborted++;
          }
        }
      } else {
        if (await markExhausted(itemId, userStatus.reason)) {
          summary.exhausted++;
        } else {
          summary.staleAborted++;
        }
      }
      continue;
    }

    if (!origCheck.ok) {
      if (await markExhausted(itemId, origCheck.errorCode)) {
        summary.exhausted++;
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    // If pre-claim attempts already exhausted max retries (e.g. crashed on final attempt without crediting), finalize to exhausted
    if (preClaimAttempts >= maxRetries) {
      if (await markExhausted(itemId, "LEASE_EXPIRED_MAX_ATTEMPTS", preClaimAttempts)) {
        summary.expiredExhaustedFinalized++;
      } else {
        summary.staleAborted++;
      }
      continue;
    }

    // Verify claim ownership & unexpired lease right before crediting
    const leaseValidRow = await publicDb.get(
      `SELECT id FROM ${p}pending_refunds
       WHERE id = :id
         AND status = 'processing'
         AND claim_token = :token
         AND claimed_at IS NOT NULL
         AND claimed_at > :cutoff`,
      { ":id": itemId, ":token": claimToken, ":cutoff": staleCutoff }
    );
    if (!leaseValidRow) {
      summary.staleAborted++;
      continue;
    }

    let refundRes;
    try {
      refundRes = await refundTransaction(
        publicDb,
        {
          originalTxId: origTx.id,
          userId: uid,
          reason: item.description || "Recovered auto-refund",
          refId: refundRefId,
          source: item.source || "recovery_engine",
          metadata: {
            ...meta,
            recoveredByPendingRefundId: itemId,
            originalTxId: origTx.id,
          },
          nowSec,
        },
        {
          prefix: p,
          nowSec,
          skipPendingSettlement: true,
          extraCandidateRefs: candidateRefs,
        }
      );
    } catch (err) {
      const msg = String(err?.message || err || "");

      if (msg.includes("LEDGER_MAINTENANCE_LOCKED")) {
        if (await isMaintenanceActive(publicDb, p, nowSec)) {
          summary.skippedMaintenance = true;
          if (await releaseCleanly(itemId, null)) {
            summary.releasedMaintenance++;
          } else {
            summary.staleAborted++;
          }
          for (let j = i + 1; j < claimedItems.length; j++) {
            if (await releaseCleanly(claimedItems[j].id, null)) {
              summary.releasedMaintenance++;
            } else {
              summary.staleAborted++;
            }
          }
          break;
        }
        if (await isAccountDeletionClaimActive(publicDb, p, uid, nowSec)) {
          if (await releaseCleanly(itemId, nowSec + 10)) {
            summary.releasedDeletion++;
          } else {
            summary.staleAborted++;
          }
          continue;
        }
        const postUserStatus = await isUserDeletedOrMissing(publicDb, p, uid);
        if (postUserStatus.deletedOrMissing) {
          if (await markExhausted(itemId, postUserStatus.reason)) {
            summary.exhausted++;
          } else {
            summary.staleAborted++;
          }
          continue;
        }
      }

      if (
        msg.includes("REFUND_SPLIT_REF_CONFLICT") ||
        msg.includes("IDEMPOTENCY_CONFLICT_MISMATCH") ||
        msg.includes("WALLET_REFUND_INVALID_TARGET") ||
        msg.includes("WALLET_REFUND_TARGET_NOT_FOUND")
      ) {
        if (await markExhausted(itemId, msg)) {
          summary.exhausted++;
        } else {
          summary.staleAborted++;
        }
        continue;
      }

      if (currentRetryCount >= maxRetries) {
        if (await markExhausted(itemId, msg)) {
          summary.exhausted++;
        } else {
          summary.staleAborted++;
        }
      } else {
        if (await scheduleRetry(itemId, currentRetryCount, msg)) {
          summary.retried++;
        } else {
          summary.staleAborted++;
        }
      }
      continue;
    }

    if (typeof options.beforeCompleteUpdate === "function") {
      await options.beforeCompleteUpdate(item, refundRes);
    }

    if (await markCompleted(itemId)) {
      if (refundRes?.reconciled || refundRes?.idempotent) {
        summary.reconciled++;
      } else {
        summary.recovered++;
      }
    } else {
      summary.staleAborted++;
    }
  }

  return summary;
}

/**
 * Runs bounded, fail-safe opportunistic recovery & conservative 90d retention.
 * Guaranteed never to throw or disrupt caller requests.
 */
export async function runOpportunisticRecoveryAndRetention(db, options = {}) {
  try {
    if (
      !db ||
      typeof db !== "object" ||
      typeof db.get !== "function" ||
      typeof db.all !== "function" ||
      typeof db.run !== "function"
    ) {
      return { attempted: false, ok: true, reason: "DB_UNAVAILABLE" };
    }

    const p = normalizeRecoveryPrefix(options.prefix || "");
    const publicDb = db.__isRestrictedPublicProxy === true ? db : createPublicDbProxy(db);

    const nowSec = resolveBoundedNowSec(options.nowSec);
    if (nowSec === null) {
      return { attempted: false, ok: false, reason: "INVALID_SERVER_TIME" };
    }

    const requestedBatch =
      options.batchSize === undefined || options.batchSize === null
        ? OPPORTUNISTIC_RECOVERY_DEFAULT_BATCH_SIZE
        : Number(options.batchSize);
    const batchSize =
      Number.isFinite(requestedBatch) && requestedBatch >= 1
        ? Math.min(OPPORTUNISTIC_RECOVERY_MAX_BATCH_SIZE, Math.floor(requestedBatch))
        : OPPORTUNISTIC_RECOVERY_DEFAULT_BATCH_SIZE;

    const leaseTimeoutSeconds = Math.max(
      ADMIN_RECOVERY_MIN_LEASE_SECONDS,
      Math.min(
        ADMIN_RECOVERY_MAX_LEASE_SECONDS,
        Math.floor(Number(options.leaseTimeoutSeconds) || OPPORTUNISTIC_RECOVERY_LEASE_SECONDS)
      )
    );

    const includeRetention = options.includeRetention !== false;
    const requestedRetentionLimit =
      options.retentionLimit === undefined || options.retentionLimit === null
        ? OPPORTUNISTIC_RETENTION_DEFAULT_LIMIT
        : Number(options.retentionLimit);
    const retentionLimit =
      Number.isFinite(requestedRetentionLimit) && requestedRetentionLimit >= 1
        ? Math.min(OPPORTUNISTIC_RETENTION_MAX_LIMIT, Math.floor(requestedRetentionLimit))
        : OPPORTUNISTIC_RETENTION_DEFAULT_LIMIT;

    const hasWork = await hasPendingRecoveryOrRetentionWork(publicDb, {
      prefix: p,
      nowSec,
      leaseTimeoutSeconds,
      includeRetention,
      retentionDays: PENDING_REFUNDS_RETENTION_DAYS,
    });
    if (!hasWork) {
      return { attempted: false, ok: true, reason: "NO_PENDING_WORK" };
    }

    const workerId = `opportunistic_recovery:${sanitizeWorkerSource(options.source)}`;
    const recoverySummary = await runPendingRefundRecoveryBatch(publicDb, {
      prefix: p,
      workerId,
      batchSize,
      leaseTimeoutSeconds,
      nowSec,
      maxRetries: options.maxRetries,
      retryBackoffBaseSeconds: options.retryBackoffBaseSeconds,
    });

    let retentionSummary = {
      ok: true,
      ran: false,
      deleted: 0,
      retentionDays: PENDING_REFUNDS_RETENTION_DAYS,
      limit: retentionLimit,
    };
    if (includeRetention && !recoverySummary.skippedMaintenance) {
      retentionSummary = await runPendingRefundRetentionBatch(publicDb, {
        prefix: p,
        nowSec,
        retentionDays: PENDING_REFUNDS_RETENTION_DAYS,
        limit: retentionLimit,
      });
    }

    return {
      attempted: true,
      ...sanitizeRecoveryDrainSummary({
        ok: Boolean(recoverySummary.ok && retentionSummary.ok),
        skippedMaintenance: Boolean(recoverySummary.skippedMaintenance || retentionSummary.skippedMaintenance),
        recovery: recoverySummary,
        retention: retentionSummary,
      }),
    };
  } catch {
    return {
      attempted: true,
      ...sanitizeRecoveryDrainSummary({
        ok: false,
        errorCode: "OPPORTUNISTIC_RECOVERY_FAILED",
      }),
    };
  }
}
