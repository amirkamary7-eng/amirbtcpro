// tgcloud/lib/secrets-vault.js
// Internal Secrets Vault (`_system_secrets`), Public DB Query Boundary Proxy,
// and S2S HMAC Authentication for AmirBTC on Telegram Serverless SQLite.
//
// SECURITY ARCHITECTURE & PLATFORM LIMITATIONS (DOCUMENTED HONESTLY):
// 1. Platform Reality: Telegram Serverless provides a single SQLite database handle (`import { db } from "sdk"`)
//    to all modules in the project without database-level role separation (no GRANT/REVOKE) or hardware KMS.
// 2. Code-Level Query Boundary: `createPublicDbProxy(db)` wraps the raw SDK `db` handle for all public/Mini App
//    handlers, inspecting every SQL query (after stripping comments/quotes) and blocking any access to internal
//    tables (`_system_secrets`, `_immutable_guard`, `_s2s_nonces`, `_schema_migrations`, `sqlite_master`, `PRAGMA`).
//    Passing a `publicDb` proxy into vault functions is rejected even if `INTERNAL_VAULT_ACCESS` is supplied.
// 3. Storage Limitation: Secrets in `_system_secrets` are stored in SQLite columns and are readable by anyone
//    holding the deployment CLI `TGCLOUD_TOKEN` (`tgcloud run`). Never store master keys in public bundles.

export const INTERNAL_VAULT_ACCESS = Symbol.for("amirbtc.internal.vault.access");

const FORBIDDEN_INTERNAL_IDENTIFIERS = Object.freeze([
  "_system_secrets",
  "_immutable_guard",
  "_s2s_nonces",
  "_schema_migrations",
  "sqlite_master",
  "sqlite_schema",
  "sqlite_temp_master",
  "sqlite_temp_schema",
]);

export function assertInternalAccessAllowed(options = {}, db = null) {
  if (db && db.__isRestrictedPublicProxy === true) {
    throw new Error(
      "SECRETS_VAULT_FORBIDDEN: Restricted public DB proxy cannot access _system_secrets regardless of callerToken"
    );
  }
  if (!options || options.isPublicEndpoint === true || options.callerRole === "public") {
    throw new Error(
      "SECRETS_VAULT_FORBIDDEN: Public endpoints and Mini App handlers cannot access _system_secrets"
    );
  }
  const tok = options.callerToken;
  const validSymbol = tok === INTERNAL_VAULT_ACCESS;
  const validLegacyString = tok === "AMIRBTC_INTERNAL_S2S_VAULT_CALLER";
  if (!validSymbol && !validLegacyString) {
    throw new Error(
      "SECRETS_VAULT_UNAUTHORIZED: Missing valid internal vault capability token"
    );
  }
}

/**
 * Strips SQL comments and identifier quotes and rejects any query touching internal tables,
 * schema introspection catalogs (`sqlite_master`), or `PRAGMA` statements.
 */
export function assertNoInternalTableLeak(sqlQuery) {
  const raw = String(sqlQuery || "");
  const withoutComments = raw
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");
  const normalized = withoutComments
    .replace(/["'`\[\]]/g, "")
    .toLowerCase();

  for (const forbidden of FORBIDDEN_INTERNAL_IDENTIFIERS) {
    if (normalized.includes(forbidden)) {
      throw new Error(
        `INTERNAL_TABLE_ACCESS_DENIED: Query references protected internal identifier "${forbidden}"`
      );
    }
  }

  if (/\bpragma\b/i.test(normalized)) {
    throw new Error(
      "INTERNAL_TABLE_ACCESS_DENIED: PRAGMA introspection is forbidden on public query paths"
    );
  }
  if (/\battach\s+database\b/i.test(normalized)) {
    throw new Error(
      "INTERNAL_TABLE_ACCESS_DENIED: ATTACH DATABASE is forbidden on public query paths"
    );
  }
  return true;
}

/**
 * Creates a restricted read/write database proxy for public Mini App and REST endpoints.
 * Any attempt to query `_system_secrets`, `_immutable_guard`, `_s2s_nonces`, `_schema_migrations`,
 * `sqlite_master`, or `PRAGMA` through this proxy is deterministically blocked.
 */
export function createPublicDbProxy(rawDb) {
  if (!rawDb || typeof rawDb !== "object") {
    throw new Error("INVALID_DB_HANDLE: rawDb is required to create public DB proxy");
  }

  const proxy = {
    __isRestrictedPublicProxy: true,
    async get(sql, params) {
      assertNoInternalTableLeak(sql);
      return await rawDb.get(sql, params);
    },
    async all(sql, params) {
      assertNoInternalTableLeak(sql);
      return await rawDb.all(sql, params);
    },
    async run(sql, params) {
      assertNoInternalTableLeak(sql);
      return await rawDb.run(sql, params);
    },
    async exec(sql) {
      assertNoInternalTableLeak(sql);
      if (typeof rawDb.exec === "function") {
        return await rawDb.exec(sql);
      }
      return await rawDb.run(sql);
    },
    prepare(sql) {
      assertNoInternalTableLeak(sql);
      if (typeof rawDb.prepare === "function") {
        return rawDb.prepare(sql);
      }
      throw new Error("UNSUPPORTED_DB_METHOD: prepare is not available");
    },
  };

  return Object.freeze(proxy);
}

/**
 * Inserts or updates a secret in `_system_secrets`.
 */
export async function setSecret(
  db,
  { keyName, secretVal, description = "" },
  options = {}
) {
  assertInternalAccessAllowed(options, db);
  const p = options.prefix || "";
  const key = String(keyName || "").trim();
  const val = String(secretVal || "");

  if (!key || !val) {
    throw new Error("SECRETS_VAULT_INVALID_INPUT: keyName and secretVal are required");
  }

  await db.run(
    `INSERT INTO ${p}_system_secrets
     (key_name, secret_val, previous_secret_val, key_version, previous_expires_at, description, rotated_at, updated_at)
     VALUES (:k, :v, NULL, 1, NULL, :desc, unixepoch(), unixepoch())
     ON CONFLICT(key_name) DO UPDATE SET
       secret_val = :v,
       description = CASE WHEN :desc != '' THEN :desc ELSE ${p}_system_secrets.description END,
       updated_at = unixepoch()`,
    { ":k": key, ":v": val, ":desc": String(description || "") }
  );

  return { ok: true, keyName: key };
}

/**
 * Atomically rotates a secret in `_system_secrets`, moving the current `secret_val` to
 * `previous_secret_val` with a configurable grace period (`gracePeriodSeconds`).
 */
export async function rotateSecret(
  db,
  { keyName, newSecretVal, gracePeriodSeconds = 3600 },
  options = {}
) {
  assertInternalAccessAllowed(options, db);
  const p = options.prefix || "";
  const key = String(keyName || "").trim();
  const nextVal = String(newSecretVal || "");
  const grace = Number(gracePeriodSeconds);

  if (!key || !nextVal) {
    throw new Error("SECRETS_VAULT_INVALID_ROTATION: keyName and newSecretVal are required");
  }

  const current = await db.get(
    `SELECT * FROM ${p}_system_secrets WHERE key_name = :k`,
    { ":k": key }
  );
  if (!current) {
    throw new Error(`SECRETS_VAULT_KEY_NOT_FOUND: Cannot rotate non-existent secret '${key}'`);
  }

  // Idempotent rotation if called again with the exact same newSecretVal
  if (String(current.secret_val) === nextVal) {
    return {
      ok: true,
      idempotent: true,
      keyName: current.key_name,
      keyVersion: Number(current.key_version),
      previousExpiresAt: current.previous_expires_at,
    };
  }

  const nowSec = options.nowSec != null ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const prevExpires = grace > 0 ? nowSec + grace : null;

  await db.run(
    `UPDATE ${p}_system_secrets
     SET previous_secret_val = secret_val,
         secret_val = :nextVal,
         key_version = key_version + 1,
         previous_expires_at = :prevExp,
         rotated_at = unixepoch(),
         updated_at = unixepoch()
     WHERE key_name = :k`,
    { ":nextVal": nextVal, ":prevExp": prevExpires, ":k": key }
  );

  const updated = await db.get(
    `SELECT key_name, key_version, previous_expires_at, rotated_at FROM ${p}_system_secrets WHERE key_name = :k`,
    { ":k": key }
  );

  return {
    ok: true,
    idempotent: false,
    keyName: updated.key_name,
    keyVersion: Number(updated.key_version),
    previousExpiresAt: updated.previous_expires_at,
  };
}

/**
 * Reads a secret record strictly for internal callers.
 */
export async function getSecretRecord(db, keyName, options = {}) {
  assertInternalAccessAllowed(options, db);
  const p = options.prefix || "";
  const row = await db.get(
    `SELECT * FROM ${p}_system_secrets WHERE key_name = :k`,
    { ":k": String(keyName || "").trim() }
  );
  return row || null;
}

export async function getSecretValue(db, keyName, options = {}) {
  const row = await getSecretRecord(db, keyName, options);
  return row ? row.secret_val : null;
}

/**
 * Computes HMAC-SHA256 hex digest using standard WebCrypto (supported in Telegram Serverless & Node.js).
 */
export async function computeHmacSha256Hex(secretStr, messageStr) {
  const enc = new TextEncoder();
  const keyData = enc.encode(String(secretStr));
  const msgData = enc.encode(String(messageStr));

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const sigBuf = await crypto.subtle.sign("HMAC", cryptoKey, msgData);
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Constant-time hex string comparison to prevent timing side-channel attacks.
 */
export function timingSafeEqualHex(a, b) {
  const strA = String(a || "").toLowerCase();
  const strB = String(b || "").toLowerCase();
  if (strA.length === 0 || strA.length !== strB.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

export const DEFAULT_S2S_SECRET_KEY_NAME = "CF_S2S_SHARED_SECRET";

export function parseStrictPositiveSafeInt(raw) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d{1,15}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function normalizeS2sMethod(rawMethod) {
  if (typeof rawMethod !== "string") return null;
  const trimmed = rawMethod.trim().toUpperCase();
  if (!/^[A-Z]{3,10}$/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeS2sPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  if (!rawPath || rawPath.length > 256) return null;
  if (/[\x00-\x1f\x7f\s\\?#]/.test(rawPath)) return null;
  if (/%2e|%2f|%5c/i.test(rawPath)) return null;
  if (!rawPath.startsWith("/")) return null;
  if (rawPath.includes("//")) return null;
  const normalized = rawPath.replace(/\/+$/, "") || "/";
  if (normalized === "/") return "/";
  const segments = normalized.slice(1).split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    if (!/^[A-Za-z0-9._~-]+$/.test(seg)) return null;
  }
  return normalized;
}

export function normalizeS2sAction(rawAction) {
  if (typeof rawAction !== "string") return null;
  const trimmed = rawAction.trim();
  if (!/^[A-Za-z0-9_:-]{1,128}$/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeS2sNonce(rawNonce) {
  if (typeof rawNonce !== "string") return null;
  const trimmed = rawNonce.trim();
  if (!/^[A-Za-z0-9._:-]{4,128}$/.test(trimmed)) return null;
  if (trimmed.startsWith("mev:")) return null;
  return trimmed;
}

/**
 * Builds the versioned canonical S2S payload binding timestamp, nonce, HTTP method,
 * normalized pathname, action, and raw body:
 * `v2\n${timestamp}\n${nonce}\n${METHOD}\n${pathname}\n${action}\n${bodyRaw}`
 */
export function buildS2sCanonicalString({
  timestamp,
  nonce,
  method,
  path,
  pathname,
  action,
  bodyRaw = "",
}) {
  const ts = parseStrictPositiveSafeInt(timestamp);
  if (ts === null) {
    throw new Error("S2S_CANONICAL_INVALID_TIMESTAMP: timestamp must be a positive safe integer");
  }
  const cleanNonce = normalizeS2sNonce(nonce);
  if (!cleanNonce) {
    throw new Error("S2S_CANONICAL_INVALID_NONCE: nonce must be a valid non-empty identifier");
  }
  const normMethod = normalizeS2sMethod(method);
  if (!normMethod) {
    throw new Error("S2S_CANONICAL_INVALID_METHOD: HTTP method is required");
  }
  const rawPath = path !== undefined && path !== null ? path : pathname;
  if (rawPath === undefined || rawPath === null || (typeof rawPath === "string" && rawPath.trim() === "")) {
    throw new Error("S2S_CANONICAL_PATH_REQUIRED: path is required in S2S canonical request");
  }
  const normPath = normalizeS2sPath(rawPath);
  if (!normPath) {
    throw new Error("S2S_CANONICAL_INVALID_PATH: path must be a normalized pathname starting with '/'");
  }

  const cleanAction = normalizeS2sAction(action);
  if (!cleanAction) {
    throw new Error("S2S_CANONICAL_INVALID_ACTION: action is required");
  }
  if (typeof bodyRaw !== "string") {
    throw new Error("S2S_CANONICAL_INVALID_BODY: bodyRaw must be a string");
  }

  return `v2\n${ts}\n${cleanNonce}\n${normMethod}\n${normPath}\n${cleanAction}\n${bodyRaw}`;
}

/**
 * Verifies an incoming Cloudflare -> Telegram Serverless S2S request signature.
 * Strictly binds HTTP method and normalized path using `CF_S2S_SHARED_SECRET`.
 * Supports both active `secret_val` and unexpired `previous_secret_val` during key rotation.
 */
export async function verifyS2sHmac(
  db,
  {
    keyName = DEFAULT_S2S_SECRET_KEY_NAME,
    secretKeyName,
    timestamp,
    nonce,
    method,
    path,
    pathname,
    action,
    bodyRaw = "",
    signatureHex,
  },
  options = {}
) {
  if (secretKeyName !== undefined) {
    return { ok: false, error: "LEGACY_SECRET_KEY_NAME_UNSUPPORTED" };
  }

  const cleanKeyName = typeof keyName === "string" ? keyName.trim() : "";
  if (!cleanKeyName) {
    return { ok: false, error: "INVALID_SECRET_KEY_NAME" };
  }

  const ts = parseStrictPositiveSafeInt(timestamp);
  if (ts === null) {
    return { ok: false, error: "INVALID_TIMESTAMP" };
  }

  const cleanNonce = normalizeS2sNonce(nonce);
  if (!cleanNonce) {
    return { ok: false, error: "MISSING_OR_INVALID_NONCE" };
  }

  const normMethod = normalizeS2sMethod(method);
  if (!normMethod) {
    return { ok: false, error: "MISSING_OR_INVALID_METHOD" };
  }

  const normPath = normalizeS2sPath(path !== undefined && path !== null ? path : pathname);
  if (!normPath) {
    return { ok: false, error: "MISSING_OR_INVALID_PATH" };
  }

  const cleanAction = normalizeS2sAction(action);
  if (!cleanAction) {
    return { ok: false, error: "MISSING_OR_INVALID_ACTION" };
  }

  if (typeof bodyRaw !== "string") {
    return { ok: false, error: "INVALID_BODY_RAW" };
  }

  const cleanSig = typeof signatureHex === "string" ? signatureHex.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(cleanSig)) {
    return { ok: false, error: "INVALID_SIGNATURE_FORMAT" };
  }

  let nowSec;
  if (options.nowSec !== undefined && options.nowSec !== null) {
    nowSec = parseStrictPositiveSafeInt(options.nowSec);
    if (nowSec === null) {
      return { ok: false, error: "INVALID_SERVER_TIME" };
    }
  } else {
    nowSec = Math.floor(Date.now() / 1000);
  }

  const record = await getSecretRecord(db, cleanKeyName, {
    ...options,
    callerToken: INTERNAL_VAULT_ACCESS,
  });
  if (!record || typeof record.secret_val !== "string" || !record.secret_val.trim()) {
    return { ok: false, error: "SECRET_NOT_CONFIGURED" };
  }

  const canonicalPayload = buildS2sCanonicalString({
    timestamp: ts,
    nonce: cleanNonce,
    method: normMethod,
    path: normPath,
    action: cleanAction,
    bodyRaw,
  });

  const expectedActive = await computeHmacSha256Hex(record.secret_val, canonicalPayload);
  if (timingSafeEqualHex(expectedActive, cleanSig)) {
    return {
      ok: true,
      matchedKey: "active",
      keyVersion: Number(record.key_version),
      method: normMethod,
      path: normPath,
    };
  }

  const prevExpiresAt = parseStrictPositiveSafeInt(record.previous_expires_at);
  if (
    typeof record.previous_secret_val === "string" &&
    record.previous_secret_val.trim() !== "" &&
    prevExpiresAt !== null &&
    prevExpiresAt > nowSec
  ) {
    const expectedPrev = await computeHmacSha256Hex(record.previous_secret_val, canonicalPayload);
    if (timingSafeEqualHex(expectedPrev, cleanSig)) {
      return {
        ok: true,
        matchedKey: "previous_grace",
        keyVersion: Number(record.key_version) - 1,
        method: normMethod,
        path: normPath,
      };
    }
  }

  return { ok: false, error: "INVALID_SIGNATURE", method: normMethod, path: normPath };
}
