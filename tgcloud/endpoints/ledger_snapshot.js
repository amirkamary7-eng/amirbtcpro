// ============================================================================
// Phase 5K-A-R34-B3 — Secure Ledger Snapshot Telegram Serverless Endpoint
// File: tgcloud/endpoints/ledger_snapshot.js
// ============================================================================
// Signature: export default async function (input, ctx)
//
// Invariants:
// 1. Strict POST-only: all other HTTP methods receive 405 Method Not Allowed.
// 2. Cryptographic Telegram WebApp initData verification:
//    - Extracts raw initData from input.headers['x-telegram-init-data'] or
//      input.initData or ctx.initDataRaw.
//    - Cryptographically validates the HMAC-SHA256 signature using the active
//      BOT_TOKEN sealed in _system_secrets via createPrivilegedGateway.
// 3. Strict Administrator Authorization:
//    - Resolves authenticated user ID from cryptographically verified initData.
//    - Queries the `admins` table via publicDb (`SELECT id, role, active FROM admins WHERE telegram_id = :uid AND active = 1`).
//    - Rejects non-admin callers with 403 Forbidden.
// 4. Strict Database Safety & Read-Only Guarantee:
//    - Invokes exclusively `exportDestinationLedgerSnapshot(db)`.
//    - Zero DDL, zero INSERT, zero UPDATE, zero DELETE, zero mutations.
//    - Client parameters cannot control SQL, table names, or filters.
// 5. Sanitized Output:
//    - Returns execution duration, record counts, and canonical SHA-256 digests.
//    - Omits individual user IDs, chat texts, or sensitive user-level details.
// ============================================================================

import { db as nativeDb } from "sdk/db";
import { createPrivilegedGateway } from "../lib/security-boundary.js";
import { exportDestinationLedgerSnapshot } from "../lib/wallet-ledger.js";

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

    // 2. Resolve Privileged Gateway & Public DB
    let privilegedGateway;
    let publicDb;
    try {
      privilegedGateway = createPrivilegedGateway(rawDb);
      publicDb = privilegedGateway.getPublicDb();
    } catch (gwErr) {
      return jsonResponse(500, {
        ok: false,
        code: "GATEWAY_INIT_FAILED",
        message: `Failed to initialize security boundary: ${gwErr.message}`,
      });
    }

    // 3. Extract and cryptographically verify Telegram WebApp initData
    const headers = input?.headers || ctx?.headers || {};
    const normalizedHeaders = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        normalizedHeaders[String(k).toLowerCase()] = String(v);
      }
    }

    const rawInitData =
      normalizedHeaders["x-telegram-init-data"] ||
      (typeof input?.initData === "string" ? input.initData : "") ||
      (typeof ctx?.initDataRaw === "string" ? ctx.initDataRaw : "") ||
      "";

    if (!rawInitData) {
      return jsonResponse(401, {
        ok: false,
        code: "UNAUTHORIZED_MISSING_INIT_DATA",
        message: "Missing cryptographic Telegram WebApp initData",
      });
    }

    const authResult = await privilegedGateway.verifyTelegramInitData(rawInitData, {
      nowEpoch: input?.nowEpoch !== undefined ? Number(input.nowEpoch) : ctx?.nowEpoch !== undefined ? Number(ctx.nowEpoch) : undefined,
    });

    if (!authResult.ok || !authResult.user?.id) {
      return jsonResponse(authResult.status || 401, {
        ok: false,
        code: authResult.code || "INIT_DATA_VERIFICATION_FAILED",
        message: authResult.message || "Cryptographic verification of Telegram initData failed",
      });
    }

    const userId = String(authResult.user.id).trim();

    // 4. Verify Administrator Authorization in `admins` table
    let adminRow = null;
    try {
      adminRow = await publicDb.get(
        `SELECT id, role, active FROM admins WHERE telegram_id = :uid AND active = 1`,
        { ":uid": userId }
      );
    } catch (dbErr) {
      return jsonResponse(500, {
        ok: false,
        code: "ADMIN_LOOKUP_FAILED",
        message: `Failed to check admin privileges: ${dbErr.message}`,
      });
    }

    if (!adminRow) {
      return jsonResponse(403, {
        ok: false,
        code: "FORBIDDEN_ADMIN_ONLY",
        message: "Caller is not an active administrator",
      });
    }

    // 5. Execute read-only logical ledger snapshot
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

    // 6. Return sanitized, non-sensitive summary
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
