// ============================================================================
// Phase 5K-A-R34-I — Hardened Native Platform Authentication
// File: tgcloud/endpoints/ledger_snapshot.js
// ============================================================================
// Signature: export default async function (input, ctx)
//
// Invariants:
// 1. Strict POST-only: all other HTTP methods receive 405 Method Not Allowed.
// 2. Strict Zero-Trust Platform Context Boundary:
//    - Authentication context is derived EXCLUSIVELY from the second argument `ctx.initData`.
//    - The first argument `input` (HTTP client body) is strictly UNTRUSTED: any client-supplied
//      claims (`input.ctx`, `input.initData`, `input.nowEpoch`, `input.user`, etc.) are completely
//      ignored and NEVER consulted for authentication or time evaluation.
//    - Client-supplied headers (e.g. `x-telegram-init-data`) without a valid `ctx.initData`
//      are explicitly rejected with 401 Unauthorized.
//    - Zero dependency on `_system_secrets`, `BOT_TOKEN`, or manual HMAC calculation.
// 3. Fail-Closed Structural Validation (router.js contract):
//    - Validates `user` object exists in platform-provided `ctx.initData`.
//    - Validates `user.id` is a valid positive numeric Telegram user ID (/^\d{1,20}$/).
//    - Validates `auth_date` exists, is an integer, and enforces freshness (max age 24h, max future skew 5m).
//    - Reference time is strictly server-authoritative (`Date.now() / 1000` or `ctx.nowEpoch`).
// 4. Strict Administrator Authorization:
//    - Resolves validated user ID from `ctx.initData.user.id`.
//    - Queries the `admins` table: `SELECT id, role, active FROM admins WHERE telegram_id = :uid AND active = 1`.
//    - Rejects non-admin callers with 403 Forbidden.
// 5. Strict Database Safety & Read-Only Guarantee:
//    - Invokes exclusively `exportDestinationLedgerSnapshot(rawDb)`.
//    - Zero DDL, zero INSERT, zero UPDATE, zero DELETE, zero mutations.
//    - Client parameters cannot control SQL, table names, or filters.
// 6. Sanitized Output:
//    - Returns execution duration, record counts, and canonical SHA-256 digests.
//    - Omits individual user IDs, chat texts, or sensitive user-level details.
// ============================================================================

import { db as nativeDb } from "sdk/db";
import { exportDestinationLedgerSnapshot } from "../lib/wallet-ledger.js";
import { evaluateAdminAuthorization } from "../lib/security-boundary.js";

function jsonResponse(status, payload) {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
    },
    body: payload,
  };
}

/**
 * Validates platform-verified `ctx.initData` according to the official Telegram Serverless
 * contract and router.js structural validation specifications.
 */
export function validatePlatformInitData(platformInitData, options = {}) {
  if (!platformInitData || typeof platformInitData !== "object" || Array.isArray(platformInitData)) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED_MISSING_INIT_DATA",
      message: "Missing verified Telegram Mini App initData context",
    };
  }

  const rawUser = platformInitData.user;
  if (!rawUser || typeof rawUser !== "object" || Array.isArray(rawUser)) {
    return {
      ok: false,
      status: 401,
      code: "MISSING_USER_IN_INIT_DATA",
      message: "Verified initData does not contain a valid user object",
    };
  }

  const uid = String(rawUser.id ?? "").trim();
  if (!/^\d{1,20}$/.test(uid) || Number(uid) <= 0) {
    return {
      ok: false,
      status: 401,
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
      status: 401,
      code: "MISSING_AUTH_DATE",
      message: "Missing auth_date in platform initData",
    };
  }

  const authDate = Number(platformInitData.auth_date);
  if (!Number.isInteger(authDate) || authDate <= 0) {
    return {
      ok: false,
      status: 401,
      code: "INVALID_AUTH_DATE",
      message: "Invalid auth_date in platform initData",
    };
  }

  const nowSec = Number(
    options.nowSec ??
    options.nowEpoch ??
    Math.floor(Date.now() / 1000)
  );
  const maxAgeSeconds = Number(options.maxAgeSeconds ?? 86400); // 24 hours
  const maxFutureSkewSeconds = 300; // 5 minutes

  if (authDate > nowSec + maxFutureSkewSeconds) {
    return {
      ok: false,
      status: 401,
      code: "FUTURE_AUTH_DATE",
      message: "initData auth_date is in the future",
    };
  }

  if (nowSec - authDate > maxAgeSeconds) {
    return {
      ok: false,
      status: 401,
      code: "EXPIRED_INIT_DATA",
      message: "Telegram initData has expired",
    };
  }

  return {
    ok: true,
    user: {
      id: uid,
      username: rawUser.username ? String(rawUser.username) : null,
      first_name: rawUser.first_name ? String(rawUser.first_name) : null,
      last_name: rawUser.last_name ? String(rawUser.last_name) : null,
      language_code: rawUser.language_code ? String(rawUser.language_code) : "fa",
      is_premium: Boolean(rawUser.is_premium),
    },
    authDate,
  };
}

export function createLedgerSnapshotHandler(options = {}) {
  const customDb = options.db || null;

  return async function handleLedgerSnapshot(input = {}, ctx = {}) {
    const rawDb = customDb || ctx?.db || nativeDb;
    if (!rawDb || typeof rawDb !== "object") {
      return jsonResponse(500, {
        ok: false,
        code: "DATABASE_UNAVAILABLE",
        message: "Database handle is not available in runtime context",
      });
    }

    // 1. Enforce POST-only
    const method = String(input?.method || ctx?.method || "POST").trim().toUpperCase();
    if (method !== "POST") {
      return jsonResponse(405, {
        ok: false,
        code: "METHOD_NOT_ALLOWED",
        message: `HTTP method '${method}' not allowed. Only POST is permitted.`,
      });
    }

    // 2. Reject client-supplied spoofed headers without platform context
    const headers = input?.headers || ctx?.headers || {};
    const normalizedHeaders = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        normalizedHeaders[String(k).toLowerCase()] = String(v);
      }
    }

    // 3. Extract platform-verified initData EXCLUSIVELY from runtime context (the second argument `ctx`)
    //    Client-supplied payload (`input`) is STRICTLY UNTRUSTED and NEVER consulted for identity.
    const platformInitData =
      ctx && typeof ctx === "object" && ctx.initData && typeof ctx.initData === "object" && !Array.isArray(ctx.initData)
        ? ctx.initData
        : null;

    if (!platformInitData) {
      if (normalizedHeaders["x-telegram-init-data"]) {
        return jsonResponse(401, {
          ok: false,
          code: "UNAUTHORIZED_UNTRUSTED_CLIENT_HEADER",
          message: "Client-supplied auth headers are forbidden without verified platform context",
        });
      }
      return jsonResponse(401, {
        ok: false,
        code: "UNAUTHORIZED_MISSING_INIT_DATA",
        message: "Missing verified Telegram Mini App initData context",
      });
    }

    // 4. Validate platform initData context
    //    Reference time is strictly server-authoritative (`ctx.nowEpoch` / `ctx.nowSec` or system clock),
    //    NEVER taken from client-controlled `input`.
    const nowEpoch =
      ctx && typeof ctx === "object" && (ctx.nowEpoch !== undefined || ctx.nowSec !== undefined)
        ? Number(ctx.nowEpoch ?? ctx.nowSec)
        : Math.floor(Date.now() / 1000);

    const authResult = validatePlatformInitData(platformInitData, {
      nowEpoch,
    });

    if (!authResult.ok) {
      return jsonResponse(authResult.status || 401, {
        ok: false,
        code: authResult.code,
        message: authResult.message,
      });
    }

    const userId = authResult.user.id;

    // 5. Verify Administrator Authorization & `wallet.view` permission in `admins` table
    let adminRow = null;
    try {
      adminRow = await rawDb.get(
        `SELECT id, telegram_id, role, permissions, active FROM admins WHERE telegram_id = :uid AND active = 1`,
        { ":uid": userId }
      );
    } catch (dbErr) {
      return jsonResponse(500, {
        ok: false,
        code: "ADMIN_LOOKUP_FAILED",
        message: `Failed to check admin privileges: ${dbErr.message}`,
      });
    }

    const authz = evaluateAdminAuthorization(adminRow, "wallet.view");
    if (!authz.authorized) {
      return jsonResponse(403, {
        ok: false,
        code: "FORBIDDEN_ADMIN_ONLY",
        message: authz.isAdmin
          ? "Caller lacks required permission: wallet.view"
          : "Caller is not an active administrator",
      });
    }

    // 6. Execute read-only logical ledger snapshot
    const startTime = Date.now();
    let snapshotResult;
    try {
      snapshotResult = await exportDestinationLedgerSnapshot(rawDb);
    } catch (snapErr) {
      return jsonResponse(500, {
        ok: false,
        code: "SNAPSHOT_EXECUTION_FAILED",
        message: `exportDestinationLedgerSnapshot failed: ${snapErr.message}`,
      });
    }
    const durationMs = Date.now() - startTime;

    // 7. Return sanitized, non-sensitive summary
    return jsonResponse(200, {
      ok: true,
      timestamp: Math.floor(Date.now() / 1000),
      durationMs,
      metrics: {
        transactionCount: snapshotResult.transactionCount,
        balanceUserCount: snapshotResult.balanceUserCount,
        totalBalance: snapshotResult.totalBalance,
        totalSeq: snapshotResult.totalSeq,
        minTxId: snapshotResult.minTxId,
        maxTxId: snapshotResult.maxTxId,
      },
      hashes: {
        transactionsSha256: snapshotResult.transactionsSha256,
        balancesSha256: snapshotResult.balancesSha256,
        snapshotSha256: snapshotResult.snapshotSha256,
      },
      immutableGuard: snapshotResult.immutableGuard,
    });
  };
}

const defaultHandler = createLedgerSnapshotHandler();

export default async function (input, ctx) {
  return await defaultHandler(input, ctx);
}
