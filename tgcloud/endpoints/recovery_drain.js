// ============================================================================
// Batch 4D-D — Hardened Admin Manual Recovery & Retention Drain Endpoint
// File: tgcloud/endpoints/recovery_drain.js
// ============================================================================
// Signature: export default async function (input, ctx)
//
// Security & Platform Contract Invariants (mirrors tgcloud/endpoints/outbox_drain.js):
// 1. Strict Method Boundary: HTTP method comes ONLY from `ctx.method`
//    (defaulting to `POST` on native Telegram Serverless endpoint dispatch);
//    `input.method` can never spoof or override the real request method.
// 2. Rejects Telegram Bot Update payloads (`ctx.update`, `input.update`, etc.)
//    with `EndpointError` (`FORBIDDEN_TELEGRAM_UPDATE`).
// 3. Authoritative Platform Authentication:
//    - Extracts `ctx.initData` EXCLUSIVELY from runtime `ctx`.
//    - Strictly ignores client-supplied `input.ctx`, `input.initData`,
//      `input.user`, `input.nowEpoch`, `input.prefix`, `input.role`,
//      `input.permissions`, and `x-telegram-init-data` headers without `ctx.initData`.
//    - Enforces strict finite positive server clock and 5-minute (`300s`)
//      `auth_date` freshness window.
// 4. Fail-Closed RBAC Authorization:
//    - Queries `${trustedPrefix}admins` via `createPublicDbProxy(rawDb)` for an
//      active administrator matching `ctx.initData.user.id` and evaluates
//      `evaluateAdminAuthorization(adminRow, "wallet.manage")` (super_admin or
//      active admin with `wallet.manage`). Read-only `wallet.view` /
//      `view_transactions` is strictly rejected.
// 5. Public DB Boundary:
//    - Wraps DB in `createPublicDbProxy(db)` before any query or dispatch.
// 6. Strict Bounded Parameters & Sanitized Output:
//    - `batchSize` / `limit` strictly bounded to integer `[1..20]` (default 10).
//    - `leaseTimeoutSeconds` strictly bounded to integer `[15..300]` (default 120).
//    - `retentionDays` strictly enforced `>= 90` (default 90).
//    - `retentionLimit` strictly bounded to integer `[1..500]` (default 100).
//    - Returns strictly sanitized aggregate counters only (zero user IDs,
//      zero ref IDs, zero claim tokens, zero raw errors).
// ============================================================================

import { EndpointError } from "sdk";
import { db as nativeDb } from "sdk/db";
import { createPublicDbProxy } from "../lib/secrets-vault.js";
import {
  assertPublicDbProxyEnforced,
  evaluateAdminAuthorization,
} from "../lib/security-boundary.js";
import {
  ADMIN_RECOVERY_DEFAULT_BATCH_SIZE,
  ADMIN_RECOVERY_MAX_BATCH_SIZE,
  ADMIN_RECOVERY_DEFAULT_LEASE_SECONDS,
  ADMIN_RECOVERY_MIN_LEASE_SECONDS,
  ADMIN_RECOVERY_MAX_LEASE_SECONDS,
  PENDING_REFUNDS_RETENTION_DAYS,
  PENDING_REFUNDS_RETENTION_MIN_DAYS,
  ADMIN_RETENTION_DEFAULT_LIMIT,
  ADMIN_RETENTION_MAX_LIMIT,
  RECOVERY_DRAIN_REQUIRED_PERMISSION,
  normalizeRecoveryPrefix,
  runPendingRefundRecoveryBatch,
  runPendingRefundRetentionBatch,
  sanitizeRecoveryDrainSummary,
} from "../lib/recovery-runner.js";

export const ADMIN_RECOVERY_INIT_DATA_MAX_AGE_SECONDS = 300;
export const ADMIN_RECOVERY_INIT_DATA_MAX_FUTURE_SKEW_SECONDS = 300;

function parseStrictPositiveFiniteNumber(rawValue) {
  if (typeof rawValue === "number") {
    return Number.isFinite(rawValue) && rawValue > 0 ? rawValue : null;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseStrictBoundedInteger(rawValue, minVal, maxVal) {
  if (typeof rawValue !== "number" || !Number.isInteger(rawValue)) {
    return null;
  }
  if (rawValue < minVal || rawValue > maxVal) {
    return null;
  }
  return rawValue;
}

export function validateAdminRecoveryPlatformInitData(platformInitData, options = {}) {
  if (!platformInitData || typeof platformInitData !== "object" || Array.isArray(platformInitData)) {
    return {
      ok: false,
      code: "UNAUTHORIZED_MISSING_INIT_DATA",
      message: "Missing verified Telegram Mini App initData context",
    };
  }

  const rawUser = platformInitData.user;
  if (!rawUser || typeof rawUser !== "object" || Array.isArray(rawUser)) {
    return {
      ok: false,
      code: "MISSING_USER_IN_INIT_DATA",
      message: "Verified initData does not contain a valid user object",
    };
  }

  const uid = String(rawUser.id ?? "").trim();
  if (!/^\d{1,20}$/.test(uid) || Number(uid) <= 0) {
    return {
      ok: false,
      code: "INVALID_USER_ID",
      message: "Verified initData is missing a valid positive numeric Telegram user.id",
    };
  }

  const hasAuthDate =
    platformInitData.auth_date !== undefined &&
    platformInitData.auth_date !== null &&
    String(platformInitData.auth_date).trim() !== "";
  if (!hasAuthDate) {
    return {
      ok: false,
      code: "MISSING_AUTH_DATE",
      message: "Missing auth_date in platform initData",
    };
  }

  const authDate = parseStrictPositiveFiniteNumber(platformInitData.auth_date);
  if (authDate === null || !Number.isInteger(authDate)) {
    return {
      ok: false,
      code: "INVALID_AUTH_DATE",
      message: "Invalid auth_date in platform initData",
    };
  }

  const hasExplicitNow = options.nowSec !== undefined || options.nowEpoch !== undefined;
  const rawNow = hasExplicitNow
    ? (options.nowSec !== undefined ? options.nowSec : options.nowEpoch)
    : Math.floor(Date.now() / 1000);
  const nowSec = parseStrictPositiveFiniteNumber(rawNow);
  if (nowSec === null) {
    return {
      ok: false,
      code: "INVALID_SERVER_TIME",
      message: "Server reference time is invalid or unavailable",
    };
  }

  const hasExplicitMaxAge = options.maxAgeSeconds !== undefined;
  const maxAgeSeconds = hasExplicitMaxAge
    ? parseStrictPositiveFiniteNumber(options.maxAgeSeconds)
    : ADMIN_RECOVERY_INIT_DATA_MAX_AGE_SECONDS;
  if (maxAgeSeconds === null) {
    return {
      ok: false,
      code: "INVALID_MAX_AGE",
      message: "Invalid freshness window configuration",
    };
  }

  if (authDate > nowSec + ADMIN_RECOVERY_INIT_DATA_MAX_FUTURE_SKEW_SECONDS) {
    return {
      ok: false,
      code: "FUTURE_AUTH_DATE",
      message: "initData auth_date is in the future",
    };
  }

  if (nowSec - authDate > maxAgeSeconds) {
    return {
      ok: false,
      code: "EXPIRED_INIT_DATA",
      message: "Telegram initData has expired",
    };
  }

  return {
    ok: true,
    user: {
      id: uid,
      username: rawUser.username ? String(rawUser.username) : null,
    },
    authDate,
    nowSec: Math.floor(nowSec),
  };
}

function validateRecoveryDrainInput(rawInput) {
  if (rawInput === undefined || rawInput === null) {
    return {
      ok: true,
      batchSize: ADMIN_RECOVERY_DEFAULT_BATCH_SIZE,
      leaseTimeoutSeconds: ADMIN_RECOVERY_DEFAULT_LEASE_SECONDS,
      includeRetention: true,
      retentionDays: PENDING_REFUNDS_RETENTION_DAYS,
      retentionLimit: ADMIN_RETENTION_DEFAULT_LIMIT,
    };
  }

  if (typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Recovery drain input must be a plain JSON object",
    };
  }

  const hasBatchSize = rawInput.batchSize !== undefined && rawInput.batchSize !== null;
  const hasLimit = rawInput.limit !== undefined && rawInput.limit !== null;
  let batchSize = ADMIN_RECOVERY_DEFAULT_BATCH_SIZE;

  if (hasBatchSize && hasLimit) {
    const parsedBatch = parseStrictBoundedInteger(rawInput.batchSize, 1, ADMIN_RECOVERY_MAX_BATCH_SIZE);
    const parsedLimit = parseStrictBoundedInteger(rawInput.limit, 1, ADMIN_RECOVERY_MAX_BATCH_SIZE);
    if (parsedBatch === null || parsedLimit === null || parsedBatch !== parsedLimit) {
      return {
        ok: false,
        code: "INVALID_BATCH_SIZE",
        message: `batchSize/limit must be a matching integer between 1 and ${ADMIN_RECOVERY_MAX_BATCH_SIZE}`,
      };
    }
    batchSize = parsedBatch;
  } else if (hasBatchSize) {
    const parsedBatch = parseStrictBoundedInteger(rawInput.batchSize, 1, ADMIN_RECOVERY_MAX_BATCH_SIZE);
    if (parsedBatch === null) {
      return {
        ok: false,
        code: "INVALID_BATCH_SIZE",
        message: `batchSize must be an integer between 1 and ${ADMIN_RECOVERY_MAX_BATCH_SIZE}`,
      };
    }
    batchSize = parsedBatch;
  } else if (hasLimit) {
    const parsedLimit = parseStrictBoundedInteger(rawInput.limit, 1, ADMIN_RECOVERY_MAX_BATCH_SIZE);
    if (parsedLimit === null) {
      return {
        ok: false,
        code: "INVALID_BATCH_SIZE",
        message: `limit must be an integer between 1 and ${ADMIN_RECOVERY_MAX_BATCH_SIZE}`,
      };
    }
    batchSize = parsedLimit;
  }

  let leaseTimeoutSeconds = ADMIN_RECOVERY_DEFAULT_LEASE_SECONDS;
  if (rawInput.leaseTimeoutSeconds !== undefined && rawInput.leaseTimeoutSeconds !== null) {
    const parsedLease = parseStrictBoundedInteger(
      rawInput.leaseTimeoutSeconds,
      ADMIN_RECOVERY_MIN_LEASE_SECONDS,
      ADMIN_RECOVERY_MAX_LEASE_SECONDS
    );
    if (parsedLease === null) {
      return {
        ok: false,
        code: "INVALID_LEASE_TIMEOUT",
        message: `leaseTimeoutSeconds must be an integer between ${ADMIN_RECOVERY_MIN_LEASE_SECONDS} and ${ADMIN_RECOVERY_MAX_LEASE_SECONDS}`,
      };
    }
    leaseTimeoutSeconds = parsedLease;
  }

  let includeRetention = true;
  if (rawInput.includeRetention !== undefined && rawInput.includeRetention !== null) {
    if (typeof rawInput.includeRetention !== "boolean") {
      return {
        ok: false,
        code: "INVALID_INCLUDE_RETENTION",
        message: "includeRetention must be a boolean",
      };
    }
    includeRetention = rawInput.includeRetention;
  }

  let retentionDays = PENDING_REFUNDS_RETENTION_DAYS;
  if (rawInput.retentionDays !== undefined && rawInput.retentionDays !== null) {
    const parsedDays = parseStrictBoundedInteger(rawInput.retentionDays, PENDING_REFUNDS_RETENTION_MIN_DAYS, 3650);
    if (parsedDays === null) {
      return {
        ok: false,
        code: "INVALID_RETENTION_DAYS",
        message: `retentionDays must be an integer >= ${PENDING_REFUNDS_RETENTION_MIN_DAYS}`,
      };
    }
    retentionDays = parsedDays;
  }

  let retentionLimit = ADMIN_RETENTION_DEFAULT_LIMIT;
  if (rawInput.retentionLimit !== undefined && rawInput.retentionLimit !== null) {
    const parsedRetLimit = parseStrictBoundedInteger(rawInput.retentionLimit, 1, ADMIN_RETENTION_MAX_LIMIT);
    if (parsedRetLimit === null) {
      return {
        ok: false,
        code: "INVALID_RETENTION_LIMIT",
        message: `retentionLimit must be an integer between 1 and ${ADMIN_RETENTION_MAX_LIMIT}`,
      };
    }
    retentionLimit = parsedRetLimit;
  }

  return {
    ok: true,
    batchSize,
    leaseTimeoutSeconds,
    includeRetention,
    retentionDays,
    retentionLimit,
  };
}

export function createRecoveryDrainHandler(options = {}) {
  const customDb = options.db || null;
  const trustedPrefix = normalizeRecoveryPrefix(options.prefix || "");

  return async function handleRecoveryDrain(input = {}, ctx = {}) {
    const dbHandle = customDb || ctx?.db || nativeDb;
    if (
      !dbHandle ||
      typeof dbHandle !== "object" ||
      typeof dbHandle.run !== "function" ||
      typeof dbHandle.get !== "function" ||
      typeof dbHandle.all !== "function"
    ) {
      throw new Error("DATABASE_UNAVAILABLE: Database handle is not available in runtime context");
    }

    const publicDb =
      dbHandle.__isRestrictedPublicProxy === true
        ? dbHandle
        : createPublicDbProxy(dbHandle);
    assertPublicDbProxyEnforced(publicDb, "endpoints/recovery_drain");

    // 1. Authoritative HTTP method check: `ctx.method` ONLY (`input.method` cannot spoof)
    const hasCtxMethod =
      ctx &&
      typeof ctx === "object" &&
      ctx.method !== undefined &&
      ctx.method !== null &&
      String(ctx.method).trim() !== "";
    const method = hasCtxMethod ? String(ctx.method).trim().toUpperCase() : "POST";
    if (method !== "POST") {
      throw new EndpointError(
        `HTTP method '${method}' not allowed. Only POST is permitted.`,
        { code: "METHOD_NOT_ALLOWED" }
      );
    }

    // 2. Reject Telegram Bot updates
    const isTelegramUpdate =
      (ctx && typeof ctx === "object" && ctx.update !== undefined && ctx.update !== null) ||
      (input &&
        typeof input === "object" &&
        (input.update !== undefined ||
          input.update_id !== undefined ||
          input.message !== undefined ||
          input.callback_query !== undefined));
    if (isTelegramUpdate) {
      throw new EndpointError(
        "Telegram update invocations are forbidden on recovery drain endpoint",
        { code: "FORBIDDEN_TELEGRAM_UPDATE" }
      );
    }

    // 3. Extract initData EXCLUSIVELY from runtime context (`ctx`)
    const headers = ctx?.headers || input?.headers || {};
    const normalizedHeaders = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        normalizedHeaders[String(k).toLowerCase()] = String(v);
      }
    }

    const platformInitData =
      ctx &&
      typeof ctx === "object" &&
      ctx.initData &&
      typeof ctx.initData === "object" &&
      !Array.isArray(ctx.initData)
        ? ctx.initData
        : null;

    if (!platformInitData) {
      if (normalizedHeaders["x-telegram-init-data"]) {
        throw new EndpointError(
          "Client-supplied auth headers are forbidden without verified platform context",
          { code: "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER" }
        );
      }
      throw new EndpointError(
        "Missing verified Telegram Mini App initData context",
        { code: "UNAUTHORIZED_MISSING_INIT_DATA" }
      );
    }

    // 4. Validate initData & strict finite server clock
    const hasCtxClock =
      ctx && typeof ctx === "object" && (ctx.nowEpoch !== undefined || ctx.nowSec !== undefined);
    const rawNowEpoch = hasCtxClock
      ? (ctx.nowEpoch !== undefined ? ctx.nowEpoch : ctx.nowSec)
      : Math.floor(Date.now() / 1000);
    const nowEpoch = parseStrictPositiveFiniteNumber(rawNowEpoch);
    if (nowEpoch === null) {
      throw new EndpointError(
        "Server reference time is invalid or unavailable",
        { code: "INVALID_SERVER_TIME" }
      );
    }

    const authResult = validateAdminRecoveryPlatformInitData(platformInitData, {
      nowSec: nowEpoch,
      maxAgeSeconds: ADMIN_RECOVERY_INIT_DATA_MAX_AGE_SECONDS,
    });
    if (!authResult.ok) {
      throw new EndpointError(authResult.message, { code: authResult.code });
    }

    const userId = authResult.user.id;

    // 5. Fail-closed active administrator RBAC check against `${trustedPrefix}admins` (`wallet.manage`)
    const adminsTableName = `${trustedPrefix}admins`;
    let adminRow = null;
    try {
      adminRow = await publicDb.get(
        `SELECT id, telegram_id, role, permissions, active
         FROM ${adminsTableName}
         WHERE telegram_id = :uid
           AND active = 1
         LIMIT 1`,
        { ":uid": userId }
      );
    } catch {
      throw new EndpointError("Caller is not an active administrator", {
        code: "FORBIDDEN_ADMIN_ONLY",
      });
    }

    const authz = evaluateAdminAuthorization(adminRow, RECOVERY_DRAIN_REQUIRED_PERMISSION);
    if (!authz.authorized) {
      throw new EndpointError(
        authz.isAdmin
          ? `Caller lacks required permission: ${RECOVERY_DRAIN_REQUIRED_PERMISSION}`
          : "Caller is not an active administrator",
        { code: "FORBIDDEN_ADMIN_ONLY" }
      );
    }

    // 6. Validate bounded parameters (fail-closed)
    const validatedInput = validateRecoveryDrainInput(input);
    if (!validatedInput.ok) {
      throw new EndpointError(validatedInput.message, { code: validatedInput.code });
    }

    // 7. Execute bounded recovery & conservative retention
    const startTime = Date.now();
    const recoverySummary = await runPendingRefundRecoveryBatch(publicDb, {
      prefix: trustedPrefix,
      workerId: `admin_recovery:${userId}`,
      batchSize: validatedInput.batchSize,
      leaseTimeoutSeconds: validatedInput.leaseTimeoutSeconds,
      nowSec: authResult.nowSec,
      maxRetries: options.maxRetries,
      retryBackoffBaseSeconds: options.retryBackoffBaseSeconds,
    });

    let retentionSummary = {
      ok: true,
      ran: false,
      deleted: 0,
      retentionDays: validatedInput.retentionDays,
      limit: validatedInput.retentionLimit,
    };
    if (validatedInput.includeRetention && !recoverySummary.skippedMaintenance) {
      retentionSummary = await runPendingRefundRetentionBatch(publicDb, {
        prefix: trustedPrefix,
        nowSec: authResult.nowSec,
        retentionDays: validatedInput.retentionDays,
        limit: validatedInput.retentionLimit,
      });
    }

    const durationMs = Math.max(0, Date.now() - startTime);
    const sanitized = sanitizeRecoveryDrainSummary({
      ok: Boolean(recoverySummary.ok && retentionSummary.ok),
      skippedMaintenance: Boolean(recoverySummary.skippedMaintenance || retentionSummary.skippedMaintenance),
      recovery: recoverySummary,
      retention: retentionSummary,
    });

    return {
      ok: sanitized.ok,
      timestamp: authResult.nowSec,
      durationMs,
      batchSize: validatedInput.batchSize,
      skippedMaintenance: sanitized.skippedMaintenance,
      recovery: sanitized.recovery,
      retention: sanitized.retention,
      ...(sanitized.errorCode ? { errorCode: sanitized.errorCode } : {}),
    };
  };
}

const defaultRecoveryDrainHandler = createRecoveryDrainHandler();

export default async function (input, ctx) {
  return await defaultRecoveryDrainHandler(input, ctx);
}
