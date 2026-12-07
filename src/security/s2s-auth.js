// ============================================================================
// Cloudflare S2S v2 Authentication Verifier
// ============================================================================
// Enforces the exact S2S v2 canonical contract shared with Telegram Serverless:
//   Canonical string: `v2\n${ts}\n${nonce}\n${METHOD}\n${pathname}\n${action}\n${bodyRaw}`
//   Headers:
//     - X-S2S-Timestamp
//     - X-S2S-Nonce
//     - X-S2S-Action
//     - X-S2S-Signature
//
// Security properties:
//   - Fail-closed if CF_S2S_SHARED_SECRET or S2S_REPLAY_DO is absent/unavailable
//   - Raw pathname extraction & strict normalization before URL dot-collapse
//   - Constant-time WebCrypto HMAC-SHA256 verification over exact raw body string
//   - ±300s timestamp skew window
//   - Atomic single-use nonce enforcement via sharded S2sReplayDO (no KV races)
//   - Zero secret/stack/SQL leakage in responses
//
// Compatibility note:
//   Avoids `export async function` syntax and relative `./` imports so both
//   Cloudflare Workers ESM and the worker-proxy.test.cjs CJS bundler load cleanly.
// ============================================================================

const S2S_REPLAY_SHARD_COUNT = 16;
const DEFAULT_WINDOW_SECONDS = 300;
const DEFAULT_TTL_SECONDS = 600;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

const textEncoder = new TextEncoder();

function parseStrictPositiveSafeInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,15}$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function normalizeS2sMethod(rawMethod) {
  if (typeof rawMethod !== 'string') return null;
  const trimmed = rawMethod.trim().toUpperCase();
  if (!/^[A-Z]{3,10}$/.test(trimmed)) return null;
  return trimmed;
}

function extractRawRequestPathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  const schemeMatch = rawUrl.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]+(\/[^?#]*)?/);
  if (schemeMatch) {
    return schemeMatch[1] || '/';
  }
  if (rawUrl.startsWith('/') && !rawUrl.startsWith('//')) {
    const endIdx = rawUrl.search(/[?#]/);
    return endIdx >= 0 ? rawUrl.slice(0, endIdx) : rawUrl;
  }
  return null;
}

function normalizeS2sPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  if (!rawPath || rawPath.length > 256) return null;
  if (/[\x00-\x1f\x7f\s\\?#]/.test(rawPath)) return null;
  if (/%2e|%2f|%5c/i.test(rawPath)) return null;
  if (!rawPath.startsWith('/')) return null;
  if (rawPath.includes('//')) return null;
  const normalized = rawPath.replace(/\/+$/, '') || '/';
  if (normalized === '/') return '/';
  const segments = normalized.slice(1).split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (!/^[A-Za-z0-9._~-]+$/.test(seg)) return null;
  }
  return normalized;
}

function normalizeS2sAction(rawAction) {
  if (typeof rawAction !== 'string') return null;
  const trimmed = rawAction.trim();
  if (!/^[A-Za-z0-9_:-]{1,128}$/.test(trimmed)) return null;
  return trimmed;
}

function normalizeS2sNonce(rawNonce) {
  if (typeof rawNonce !== 'string') return null;
  const trimmed = rawNonce.trim();
  if (!/^[A-Za-z0-9._:-]{4,128}$/.test(trimmed)) return null;
  if (trimmed.startsWith('mev:')) return null;
  return trimmed;
}

function buildS2sCanonicalString({ timestamp, nonce, method, path, action, bodyRaw = '' }) {
  return `v2\n${timestamp}\n${nonce}\n${method}\n${path}\n${action}\n${bodyRaw}`;
}

async function computeHmacSha256Hex(secretStr, messageStr) {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('WEBCRYPTO_UNAVAILABLE');
  }
  const keyData = textEncoder.encode(String(secretStr));
  const msgData = textEncoder.encode(String(messageStr));
  const cryptoKey = await cryptoObj.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await cryptoObj.subtle.sign('HMAC', cryptoKey, msgData);
  const bytes = new Uint8Array(sigBuf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function timingSafeEqualHex(a, b) {
  const strA = String(a || '').toLowerCase();
  const strB = String(b || '').toLowerCase();
  if (strA.length === 0 || strA.length !== strB.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

async function resolveShardName(nonce) {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && cryptoObj.subtle) {
    const digest = await cryptoObj.subtle.digest('SHA-256', textEncoder.encode(nonce));
    const bytes = new Uint8Array(digest);
    const shard = bytes[0] % S2S_REPLAY_SHARD_COUNT;
    return `s2s-replay-v2:shard:${shard}`;
  }
  let sum = 0;
  for (let i = 0; i < nonce.length; i++) {
    sum = (sum + nonce.charCodeAt(i)) % S2S_REPLAY_SHARD_COUNT;
  }
  return `s2s-replay-v2:shard:${sum}`;
}

function s2sFail(status, code, message) {
  return { ok: false, status, code, message };
}

async function _verifyCloudflareS2sRequest(request, env, options = {}) {
  const activeSecret = typeof env?.CF_S2S_SHARED_SECRET === 'string' ? env.CF_S2S_SHARED_SECRET : '';
  if (!activeSecret.trim()) {
    return s2sFail(503, 'S2S_SECRET_NOT_CONFIGURED', 'Service authentication unavailable');
  }

  const replayBinding = env?.S2S_REPLAY_DO;
  if (
    !replayBinding ||
    typeof replayBinding.idFromName !== 'function' ||
    typeof replayBinding.get !== 'function'
  ) {
    return s2sFail(503, 'S2S_REPLAY_STORE_UNAVAILABLE', 'S2S replay protection unavailable');
  }

  const rawPathname = extractRawRequestPathname(request?.url);
  const normPath = normalizeS2sPath(rawPathname);
  if (!normPath) {
    return s2sFail(403, 'S2S_INVALID_PATH', 'Invalid S2S request path');
  }

  const expectedPath = options.expectedPath ? normalizeS2sPath(options.expectedPath) : null;
  if (!expectedPath || normPath !== expectedPath) {
    return s2sFail(403, 'S2S_PATH_NOT_ALLOWED', 'S2S path is not registered');
  }

  const normMethod = normalizeS2sMethod(request?.method);
  const expectedMethod = options.expectedMethod ? normalizeS2sMethod(options.expectedMethod) : null;
  if (!normMethod || (expectedMethod && normMethod !== expectedMethod)) {
    return s2sFail(403, 'S2S_METHOD_NOT_ALLOWED', 'HTTP method not allowed for S2S route');
  }

  const headers = request?.headers;
  const rawTimestamp = headers && typeof headers.get === 'function' ? headers.get('X-S2S-Timestamp') : null;
  const rawNonce = headers && typeof headers.get === 'function' ? headers.get('X-S2S-Nonce') : null;
  const rawAction = headers && typeof headers.get === 'function' ? headers.get('X-S2S-Action') : null;
  const rawSig = headers && typeof headers.get === 'function' ? headers.get('X-S2S-Signature') : null;

  const ts = parseStrictPositiveSafeInt(rawTimestamp);
  if (ts === null) {
    return s2sFail(401, 'S2S_INVALID_TIMESTAMP', 'Missing or invalid S2S timestamp');
  }

  const cleanNonce = normalizeS2sNonce(rawNonce);
  if (!cleanNonce) {
    return s2sFail(401, 'S2S_INVALID_NONCE', 'Missing or invalid S2S nonce');
  }

  const cleanAction = normalizeS2sAction(rawAction);
  if (!cleanAction) {
    return s2sFail(401, 'S2S_INVALID_ACTION', 'Missing or invalid S2S action');
  }

  const cleanSig = typeof rawSig === 'string' ? rawSig.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(cleanSig)) {
    return s2sFail(401, 'S2S_INVALID_SIGNATURE_FORMAT', 'Missing or malformed S2S signature');
  }

  const expectedAction = options.expectedAction ? normalizeS2sAction(options.expectedAction) : null;
  if (!expectedAction || cleanAction !== expectedAction) {
    return s2sFail(403, 'S2S_ACTION_MISMATCH', 'S2S action mismatch');
  }

  let nowSec;
  if (options.nowSec !== undefined && options.nowSec !== null) {
    nowSec = parseStrictPositiveSafeInt(options.nowSec);
    if (nowSec === null) {
      return s2sFail(500, 'S2S_INVALID_SERVER_TIME', 'Invalid server reference time');
    }
  } else {
    nowSec = Math.floor(Date.now() / 1000);
  }

  const windowSeconds =
    options.windowSeconds !== undefined
      ? parseStrictPositiveSafeInt(options.windowSeconds)
      : DEFAULT_WINDOW_SECONDS;
  const ttlSeconds =
    options.ttlSeconds !== undefined
      ? parseStrictPositiveSafeInt(options.ttlSeconds)
      : DEFAULT_TTL_SECONDS;
  if (windowSeconds === null || ttlSeconds === null) {
    return s2sFail(500, 'S2S_INVALID_WINDOW_CONFIG', 'Invalid S2S window configuration');
  }

  if (Math.abs(nowSec - ts) > windowSeconds) {
    return s2sFail(401, 'S2S_TIMESTAMP_OUT_OF_WINDOW', 'S2S timestamp outside allowed window');
  }

  const maxBodyBytes =
    options.maxBodyBytes !== undefined && Number.isSafeInteger(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : DEFAULT_MAX_BODY_BYTES;

  const contentLengthHeader = headers && typeof headers.get === 'function' ? headers.get('Content-Length') : null;
  if (contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
    const parsedLen = Number(contentLengthHeader);
    if (!Number.isFinite(parsedLen) || parsedLen < 0) {
      return s2sFail(400, 'S2S_INVALID_CONTENT_LENGTH', 'Invalid Content-Length header');
    }
    if (parsedLen > maxBodyBytes) {
      return s2sFail(413, 'S2S_PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit');
    }
  }

  let bodyRaw = '';
  try {
    if (request && typeof request.text === 'function') {
      bodyRaw = await request.text();
    }
  } catch {
    return s2sFail(400, 'S2S_BODY_READ_ERROR', 'Unable to read request body');
  }
  if (typeof bodyRaw !== 'string') {
    bodyRaw = '';
  }
  if (textEncoder.encode(bodyRaw).byteLength > maxBodyBytes) {
    return s2sFail(413, 'S2S_PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit');
  }

  const canonical = buildS2sCanonicalString({
    timestamp: ts,
    nonce: cleanNonce,
    method: normMethod,
    path: normPath,
    action: cleanAction,
    bodyRaw,
  });

  let matchedKey = null;
  try {
    const expectedActive = await computeHmacSha256Hex(activeSecret, canonical);
    if (timingSafeEqualHex(expectedActive, cleanSig)) {
      matchedKey = 'active';
    } else {
      const prevSecret =
        typeof env?.CF_S2S_SHARED_SECRET_PREVIOUS === 'string' ? env.CF_S2S_SHARED_SECRET_PREVIOUS : '';
      const prevExpiresAt = parseStrictPositiveSafeInt(env?.CF_S2S_SHARED_SECRET_PREVIOUS_EXPIRES_AT);
      if (prevSecret.trim() !== '' && prevExpiresAt !== null && prevExpiresAt > nowSec) {
        const expectedPrev = await computeHmacSha256Hex(prevSecret, canonical);
        if (timingSafeEqualHex(expectedPrev, cleanSig)) {
          matchedKey = 'previous_grace';
        }
      }
    }
  } catch {
    return s2sFail(500, 'S2S_CRYPTO_ERROR', 'S2S cryptographic verification failed');
  }

  if (!matchedKey) {
    return s2sFail(401, 'S2S_INVALID_SIGNATURE', 'Invalid S2S signature');
  }

  const effectiveTtl = Math.max(ttlSeconds, windowSeconds * 2);
  const expiresAt = nowSec + effectiveTtl;

  let claimResponse;
  let claimPayload = null;
  try {
    const shardName = await resolveShardName(cleanNonce);
    const doId = replayBinding.idFromName(shardName);
    const stub = replayBinding.get(doId);
    if (!stub || typeof stub.fetch !== 'function') {
      return s2sFail(503, 'S2S_REPLAY_STORE_UNAVAILABLE', 'S2S replay protection unavailable');
    }
    claimResponse = await stub.fetch('https://s2s-replay.internal/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nonce: cleanNonce,
        action: cleanAction,
        method: normMethod,
        path: normPath,
        timestamp: ts,
        expiresAt,
        nowSec,
      }),
    });
    if (claimResponse && typeof claimResponse.json === 'function') {
      claimPayload = await claimResponse.json().catch(() => null);
    }
  } catch {
    return s2sFail(503, 'S2S_REPLAY_STORE_UNAVAILABLE', 'S2S replay protection unavailable');
  }

  if (claimResponse?.status === 409 || claimPayload?.code === 'S2S_NONCE_REPLAY_DETECTED') {
    return s2sFail(409, 'S2S_NONCE_REPLAY_DETECTED', 'Duplicate S2S nonce rejected');
  }

  if (!claimResponse?.ok || claimPayload?.ok !== true) {
    return s2sFail(503, 'S2S_REPLAY_STORE_UNAVAILABLE', 'S2S replay protection unavailable');
  }

  return {
    ok: true,
    method: normMethod,
    path: normPath,
    action: cleanAction,
    nonce: cleanNonce,
    timestamp: ts,
    bodyRaw,
    matchedKey,
  };
}

export function verifyCloudflareS2sRequest(request, env, options = {}) {
  return _verifyCloudflareS2sRequest(request, env, options);
}

export function createS2sVerifier() {
  return Object.freeze({
    verifyRequest: _verifyCloudflareS2sRequest,
    normalizeS2sPath,
    normalizeS2sMethod,
    normalizeS2sAction,
    normalizeS2sNonce,
    parseStrictPositiveSafeInt,
    buildS2sCanonicalString,
    extractRawRequestPathname,
  });
}
