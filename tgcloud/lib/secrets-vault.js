// tgcloud/lib/secrets-vault.js
// Internal Secrets Vault & S2S HMAC Verification for AmirBTC on Telegram Serverless SQLite.
//
// MANDATORY CONTROLS ENFORCED:
// 1. Access to `_system_secrets` is strictly restricted to internal server-side callers (`INTERNAL_VAULT_ACCESS`).
// 2. Public Mini App contexts (`ctx.initData`) are explicitly blocked from reading or enumerating secrets.
// 3. Supports zero-downtime key rotation via `key_version`, `previous_secret_val`, and `previous_expires_at`.

export const INTERNAL_VAULT_ACCESS = "AMIRBTC_INTERNAL_S2S_VAULT_CALLER";

const PROTECTED_INTERNAL_TABLES = Object.freeze([
  "_system_secrets",
  "_s2s_nonces",
  "_immutable_guard",
  "_schema_migrations",
]);

/**
 * Guard against exposing internal platform tables to public queries or Mini App endpoints.
 */
export function assertInternalAccessAllowed(options = {}) {
  if (options.isPublicEndpoint || (options.ctx && options.ctx.initData && !options.allowInternalInEndpoint)) {
    throw new Error("SECRETS_VAULT_FORBIDDEN: Public Mini App endpoints cannot access _system_secrets");
  }
  if (options.callerToken !== INTERNAL_VAULT_ACCESS) {
    throw new Error("SECRETS_VAULT_FORBIDDEN: Missing internal caller authorization token");
  }
  return true;
}

export function assertNoInternalTableLeak(sqlOrTableName, options = {}) {
  const target = String(sqlOrTableName || "").toLowerCase();
  for (const tbl of PROTECTED_INTERNAL_TABLES) {
    if (target.includes(tbl)) {
      if (options.callerToken !== INTERNAL_VAULT_ACCESS) {
        throw new Error(`INTERNAL_TABLE_ACCESS_DENIED: Direct access to ${tbl} is prohibited`);
      }
    }
  }
  return true;
}

/**
 * Stores or updates a secret in `_system_secrets`.
 */
export async function setSecret(
  db,
  { keyName, secretVal, description = "" },
  options = {}
) {
  assertInternalAccessAllowed(options);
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
 * Rotates a secret with a configurable grace period (default 3600s) during which both
 * the new secret (`secret_val`) and previous secret (`previous_secret_val`) are accepted.
 */
export async function rotateSecret(
  db,
  { keyName, newSecretVal, gracePeriodSeconds = 3600 },
  options = {}
) {
  assertInternalAccessAllowed(options);
  const p = options.prefix || "";
  const key = String(keyName || "").trim();
  const nextVal = String(newSecretVal || "");
  const grace = Math.max(0, Number(gracePeriodSeconds) || 0);

  if (!key || !nextVal) {
    throw new Error("SECRETS_VAULT_INVALID_INPUT: keyName and newSecretVal are required");
  }

  const existing = await db.get(
    `SELECT * FROM ${p}_system_secrets WHERE key_name = :k`,
    { ":k": key }
  );
  if (!existing) {
    throw new Error(`SECRETS_VAULT_NOT_FOUND: Cannot rotate non-existent secret '${key}'`);
  }

  const nowSec = Math.floor(Date.now() / 1000);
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
    keyName: updated.key_name,
    keyVersion: Number(updated.key_version),
    previousExpiresAt: updated.previous_expires_at,
  };
}

/**
 * Reads a secret record strictly for internal callers.
 */
export async function getSecretRecord(db, keyName, options = {}) {
  assertInternalAccessAllowed(options);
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

/**
 * Verifies an incoming Cloudflare -> Telegram Serverless S2S request signature.
 * Canonical string: `${timestamp}.${nonce}.${action}.${bodyRaw}`
 * Supports both active `secret_val` and unexpired `previous_secret_val` during key rotation.
 */
export async function verifyS2sHmac(
  db,
  { keyName = "CF_S2S_HMAC_SECRET", timestamp, nonce, action, bodyRaw = "", signatureHex },
  options = {}
) {
  const record = await getSecretRecord(db, keyName, {
    ...options,
    callerToken: INTERNAL_VAULT_ACCESS,
  });
  if (!record) {
    return { ok: false, error: "SECRET_NOT_CONFIGURED" };
  }

  const canonical = `${timestamp}.${nonce}.${action}.${bodyRaw}`;
  const expectedCurrent = await computeHmacSha256Hex(record.secret_val, canonical);
  if (timingSafeEqualHex(expectedCurrent, signatureHex)) {
    return {
      ok: true,
      matchedKey: "current",
      keyVersion: Number(record.key_version),
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (
    record.previous_secret_val &&
    record.previous_expires_at &&
    Number(record.previous_expires_at) >= nowSec
  ) {
    const expectedPrev = await computeHmacSha256Hex(record.previous_secret_val, canonical);
    if (timingSafeEqualHex(expectedPrev, signatureHex)) {
      return {
        ok: true,
        matchedKey: "previous_grace_period",
        keyVersion: Number(record.key_version) - 1,
      };
    }
  }

  return { ok: false, error: "INVALID_HMAC_SIGNATURE" };
}
