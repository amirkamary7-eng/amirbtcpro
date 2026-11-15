// ============================================================================
// P3-B.5 — Hardened Admin-Authenticated Database Bootstrap Endpoint
// File: tgcloud/endpoints/bootstrap.js
// ============================================================================
// Signature: export default async function (input, ctx)
//
// Security & Platform Contract Invariants:
// 1. Strict Method Boundary: HTTP method comes ONLY from `ctx.method` (defaulting
//    to `POST` on native Telegram Serverless endpoint dispatch); `input.method`
//    can never spoof or override the real request method.
// 2. Rejects Telegram Bot Update payloads (`ctx.update`, `input.update`, etc.)
//    with `EndpointError` (`FORBIDDEN_TELEGRAM_UPDATE`).
// 3. Trust Boundary & Cryptographic Verification Scope:
//    - On deployed HTTP `POST /api/bootstrap`, Telegram Serverless verifies the
//      Mini App WebApp `initData` HMAC signature at the platform edge before
//      invoking this endpoint and populates `ctx.initData` (validates no `hash`
//      in JS because raw `initData` query string is stripped by platform).
//    - On `npx tgcloud run endpoints/bootstrap --ctx ...`, `--ctx` is NOT
//      cryptographically verified by Telegram (it relies solely on developer
//      `TGCLOUD_TOKEN` authorization at `/run`) and MUST NOT be treated as
//      Telegram-cryptographically-verified input.
//    - Untrusted `input` (`input.ctx`, `input.initData`, `input.nowEpoch`,
//      `input.user`, `input.prefix`, `input.method`) is strictly ignored.
// 4. Strict Clock & Admin Freshness Window:
//    - Validates `nowSec` with `Number.isFinite(nowSec) && nowSec > 0`
//      (fails closed on `NaN`, `Infinity`, `-Infinity`, or malformed values).
//    - Enforces a 5-minute (`300s`) `auth_date` freshness window for admin
//      bootstrap invocations.
//    - Replay Limitation Note: Telegram `ctx.initData` contains session-scoped
//      launch data (`auth_date`, optional `query_id`) without a per-request HMAC
//      nonce in the endpoint SDK contract; true single-use HTTP replay
//      protection is not achievable without schema/signing protocol changes and
//      is therefore bounded by the 5-minute `auth_date` window + idempotent lock.
// 5. Native Endpoint SDK Error Contract:
//    - Refusals throw `EndpointError(description, { code })` -> platform HTTP
//      `400` `{ ok: false, error_type: "ENDPOINT_ERROR", description, parameters }`.
//    - Unexpected internal/DB errors throw `Error` -> platform HTTP `500`.
//    - Success returns plain JSON object -> platform HTTP `200 { ok: true, result }`.
// 6. Fail-Closed Administrator Authorization:
//    - Queries `${p}admins` for active `admin` / `super_admin` / `superadmin`
//      matching `ctx.initData.user.id`; fails closed if table missing or empty.
// ============================================================================

import { EndpointError } from "sdk";
import { db as rawDb } from "sdk/db";
import { runSecureBootstrap, normalizeBootstrapPrefix } from "../lib/bootstrap.js";
import { evaluateAdminAuthorization } from "../lib/security-boundary.js";

export const ADMIN_INIT_DATA_MAX_AGE_SECONDS = 300; // 5 minutes
export const ADMIN_INIT_DATA_MAX_FUTURE_SKEW_SECONDS = 300; // 5 minutes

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

export function validatePlatformInitData(platformInitData, options = {}) {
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
    : ADMIN_INIT_DATA_MAX_AGE_SECONDS;
  if (maxAgeSeconds === null) {
    return {
      ok: false,
      code: "INVALID_MAX_AGE",
      message: "Invalid freshness window configuration",
    };
  }

  if (authDate > nowSec + ADMIN_INIT_DATA_MAX_FUTURE_SKEW_SECONDS) {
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
    nowSec,
  };
}

export function createBootstrapEndpointHandler(options = {}) {
  const customDb = options.db || null;
  const trustedPrefix = normalizeBootstrapPrefix(options.prefix || "");

  return async function handleBootstrap(input = {}, ctx = {}) {
    const db = customDb || ctx?.db || rawDb;
    if (
      !db ||
      typeof db !== "object" ||
      typeof db.run !== "function" ||
      typeof db.get !== "function" ||
      typeof db.all !== "function"
    ) {
      throw new Error("DATABASE_UNAVAILABLE: Database handle is not available in runtime context");
    }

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

    // 2. Reject Telegram Bot updates (handlers must never invoke bootstrap)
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
        "Telegram update invocations are forbidden on bootstrap endpoint",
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

    // 4. Validate initData & strict finite server clock (`nowEpoch`/`nowSec`)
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

    const authResult = validatePlatformInitData(platformInitData, {
      nowSec: nowEpoch,
      maxAgeSeconds: ADMIN_INIT_DATA_MAX_AGE_SECONDS,
    });
    if (!authResult.ok) {
      throw new EndpointError(authResult.message, { code: authResult.code });
    }

    const userId = authResult.user.id;

    // 5. Fail-closed active administrator authorization against `${p}admins`
    const adminsTableName = `${trustedPrefix}admins`;
    const adminsTableRow = await db.get(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = :tbl LIMIT 1`,
      { ":tbl": adminsTableName }
    );

    if (!adminsTableRow) {
      throw new EndpointError("Caller is not an active administrator", {
        code: "FORBIDDEN_ADMIN_ONLY",
      });
    }

    const adminRow = await db.get(
      `SELECT id, telegram_id, role, permissions, active
       FROM ${adminsTableName}
       WHERE telegram_id = :uid
         AND active = 1
       LIMIT 1`,
      { ":uid": userId }
    );

    const authz = evaluateAdminAuthorization(adminRow, "system.maintenance");
    if (!authz.authorized) {
      throw new EndpointError(
        authz.isAdmin
          ? "Caller lacks required permission: system.maintenance"
          : "Caller is not an active administrator",
        {
          code: "FORBIDDEN_ADMIN_ONLY",
        }
      );
    }

    // 6. Execute concurrency-safe, idempotent bootstrap & verification
    const startTime = Date.now();
    let result;
    try {
      result = await runSecureBootstrap(db, {
        prefix: trustedPrefix,
        nowSec: Math.floor(nowEpoch),
      });
    } catch (bootErr) {
      const msg = String(bootErr?.message || "Bootstrap execution failed");
      if (
        msg.includes("BOOTSTRAP_ALREADY_IN_PROGRESS") ||
        msg.includes("BOOTSTRAP_LOCK_LOST_BEFORE_FINALIZE")
      ) {
        throw new EndpointError(msg, { code: "BOOTSTRAP_CONFLICT" });
      }
      throw bootErr;
    }
    const durationMs = Date.now() - startTime;

    // 7. Return plain sanitized result object directly per Endpoint SDK contract
    return {
      ok: true,
      timestamp: Math.floor(Date.now() / 1000),
      durationMs,
      version: result.version,
      checksum: result.checksum,
      migrationStatus: result.migrationStatus,
      alreadyApplied: Boolean(result.alreadyApplied),
      counts: {
        tables: result.tables,
        indexes: result.indexes,
        triggers: result.triggers,
        seedGroups: result.seedGroupsVerified,
      },
      seedCounts: result.seedCounts,
      verification: {
        schemaOk: true,
        seedsOk: true,
        triggerCount: result.triggers,
        expectedTriggers: result.expectedTriggers,
        seedGroupsVerified: result.seedGroupsVerified,
      },
    };
  };
}

const defaultHandler = createBootstrapEndpointHandler();

export default async function (input, ctx) {
  return await defaultHandler(input, ctx);
}
