// ============================================================================
// Phase 5G — Official Telegram Serverless Mini App RPC Gateway (`tgcloud/endpoints/rpc.js`)
// ============================================================================
// Exposes `POST /api/rpc` according to the official Telegram Serverless contract:
//   `export default async function (input, ctx)`
//
// Security & Behavior-Preservation Invariants:
// 1. Static runtime-supported imports only (`sdk/db`, `sdk/fetch`, relative `.js`).
// 2. Zero Node.js built-ins, zero `process.env`, zero `Buffer`, zero npm packages.
// 3. Explicit HTTP method allowlist (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`).
// 4. Strict path canonicalization & allowlist: blocks path traversal (`..`, `\`,
//    `%2e`, `%2f`, `%5c`, null bytes), external URLs/protocols, recursive `/api/rpc`,
//    and internal `/telegram` or `/api/internal/*` routes.
// 5. Enforces bounded payload size (`MAX_RPC_BODY_BYTES = 262144`).
// 6. Passes platform-verified `ctx.initData` via `TRUSTED_PLATFORM_AUTH_SYMBOL`
//    into `createTelegramServerlessApp().handleRequest(...)` and strips all
//    client-supplied auth/S2S headers and privilege claims.
// ============================================================================

import { db as nativeDb } from "sdk/db";
import { fetch as nativeFetch } from "sdk/fetch";
import { api as nativeApi } from "sdk/api";
import {
  createTelegramServerlessApp,
  TRUSTED_PLATFORM_AUTH_SYMBOL,
  validatePlatformInitDataContext,
} from "../lib/router.js";
import {
  resolveStagingConfig,
  getDefaultStagingConfig,
} from "../lib/staging-config.js";
import {
  runOpportunisticOutboxDrain,
  shouldTriggerOpportunisticDrainForRpc,
} from "../lib/outbox-runner.js";
import {
  runOpportunisticRecoveryAndRetention,
  shouldTriggerOpportunisticRecoveryForRpc,
} from "../lib/recovery-runner.js";

export const MAX_RPC_BODY_BYTES = 262144; // 256 KB
export const MAX_UPLOAD_IMAGE_RPC_BODY_BYTES = 1048576; // 1 MB (upload-image only)
export const MAX_ASSISTANT_CHAT_IMAGE_BYTES = 1048576; // 1 MB max decoded image bytes for /api/assistant/chat
export const MAX_ASSISTANT_CHAT_RPC_BODY_BYTES = 1572864; // 1.5 MB max outer RPC JSON envelope for /api/assistant/chat with image

export const ALLOWED_RPC_METHODS = Object.freeze(
  new Set(["GET", "POST", "PUT", "PATCH", "DELETE"])
);

export const ALLOWED_ADMIN_RPC_ROUTES = Object.freeze([
  Object.freeze({ pattern: /^\/api\/admin\/is-admin$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/dashboard$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/admins$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/admins\/\d+$/, methods: Object.freeze(new Set(["PUT", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/users$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/users\/[A-Za-z0-9_-]+\/stats$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/tickets$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+\/replies$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+\/reply$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+\/status$/, methods: Object.freeze(new Set(["PUT"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/tickets\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/transactions$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/wallet\/adjust$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/referrals$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/system-health$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/broadcasts$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/rewards$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/rewards\/[A-Za-z0-9_-]+\/status$/, methods: Object.freeze(new Set(["PUT"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-purchases$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-purchases\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-purchases\/[A-Za-z0-9_-]+\/(?:fulfill|cancel)$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/logs$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/maintenance$/, methods: Object.freeze(new Set(["GET", "PUT", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/maintenance\/notif-texts$/, methods: Object.freeze(new Set(["GET", "PUT", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/content\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/campaigns$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/campaigns\/upload-image$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/campaigns\/(?!upload-image$)[A-Za-z0-9_-]{1,64}$/, methods: Object.freeze(new Set(["GET", "PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]{1,64}\/status$/, methods: Object.freeze(new Set(["PUT", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]{1,64}\/registrations$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/campaigns\/[A-Za-z0-9_-]{1,64}\/registrations\/export$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/analyses$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/analyses\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/stats$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requests$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requests\/export$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requests\/bulk-approve$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requests\/bulk-reject$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/(?:requests|request)\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/(?:approve|reject|suspend|reactivate)$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requests\/[A-Za-z0-9_-]+\/(?:approve|reject|suspend|reactivate)$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/users$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/users\/export$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/users\/(?:suspend|reactivate|expire|set-level)$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/users\/[A-Za-z0-9_-]+\/(?:suspend|reactivate|expire|set-level)$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requirements$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requirements\/activate$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/requirements\/[A-Za-z0-9_-]+\/activate$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/logs$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/membership\/logs\/export$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/channels$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/channels\/[A-Za-z0-9_-]{1,64}$/, methods: Object.freeze(new Set(["PUT", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/channels\/[A-Za-z0-9_-]{1,64}\/status$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/popups$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/popups\/[A-Za-z0-9_-]{1,64}$/, methods: Object.freeze(new Set(["PUT", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/popups\/[A-Za-z0-9_-]{1,64}\/status$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/messages$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/messages\/[A-Za-z0-9_-]{1,64}$/, methods: Object.freeze(new Set(["PUT", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/messages\/[A-Za-z0-9_-]{1,64}\/status$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/messages\/[A-Za-z0-9_-]{1,64}\/send$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/advertisements\/upload-image$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/alert-economy\/configs$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/alert-economy\/configs\/[^/]+$/, methods: Object.freeze(new Set(["PUT"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/alert-economy\/dashboard$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/overview$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/analytics$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/wheel\/config$/, methods: Object.freeze(new Set(["GET", "PUT", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/wheel\/rewards$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/wheel\/rewards\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/library$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/library\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/referral-tiers$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/referral-tiers\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/mission-rewards$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/mission-rewards\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/campaigns$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/campaigns\/[^/]+$/, methods: Object.freeze(new Set(["PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/reward-center\/emergency$/, methods: Object.freeze(new Set(["GET", "PUT", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/notifications\/analytics$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/notifications\/templates$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/notifications\/templates\/[A-Za-z0-9_-]+$/, methods: Object.freeze(new Set(["PUT", "PATCH", "DELETE"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/notifications\/broadcasts$/, methods: Object.freeze(new Set(["GET", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/admin\/notifications\/broadcasts\/[A-Za-z0-9_-]+\/send$/, methods: Object.freeze(new Set(["POST"])) }),
]);

export const ALLOWED_USER_PLATFORM_RPC_ROUTES = Object.freeze([
  Object.freeze({ pattern: /^\/api\/notifications\/platform\/settings$/, methods: Object.freeze(new Set(["GET", "PUT", "POST"])) }),
  Object.freeze({ pattern: /^\/api\/notifications\/platform\/list$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/notifications\/platform\/unread-count$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/notifications\/platform\/read-all$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/notifications\/platform\/[A-Za-z0-9_.:-]{1,128}\/read$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/notifications\/platform\/[A-Za-z0-9_.:-]{1,128}\/archive$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({
    pattern: /^\/api\/notifications\/platform\/(?!list$|unread-count$|read-all$|settings$)[A-Za-z0-9_.:-]{1,128}$/,
    methods: Object.freeze(new Set(["DELETE"])),
  }),
  Object.freeze({ pattern: /^\/api\/alerts\/quota$/, methods: Object.freeze(new Set(["GET"])) }),
  Object.freeze({ pattern: /^\/api\/sessions\/end$/, methods: Object.freeze(new Set(["POST"])) }),
  Object.freeze({ pattern: /^\/api\/tickets\/all$/, methods: Object.freeze(new Set(["GET"])) }),
]);

export const ALLOWED_RPC_ROUTE_PATTERNS = Object.freeze([
  /^\/$/,
  /^\/api\/health$/,
  /^\/api\/system\/status$/,
  /^\/api\/system\/maintenance$/,
  /^\/api\/announcement(?:\/active|\/[A-Za-z0-9_-]+)?$/,
  /^\/api\/market(?:\/(?:overview|prices|price|search|indices|sentiment|global|chart))?$/,
  /^\/api\/forex(?:\/(?:factory|sessions))?$/,
  /^\/api\/farsi-news(?:\/[A-Za-z0-9_.-]+(?:\/view)?)?$/,
  /^\/api\/news(?:\/(?:translate|Reactions))?$/,
  /^\/api\/analyses(?:\/[A-Za-z0-9_-]+(?:\/view)?)?$/,
  /^\/api\/charts\/resolve$/,
  /^\/api\/calendar\/(?:events|reminders(?:\/(?:[A-Za-z0-9_.~!*'():@,;+=-]|%[0-9A-Fa-f]{2})+)?)$/,
  /^\/api\/sessions\/(?:heartbeat|online|end)$/,
  /^\/api\/advertisements\/(?:popups(?:\/[A-Za-z0-9_-]+(?:\/shown)?)?|required-channels|image\/[A-Za-z0-9_.-]+)$/,
  /^\/api\/content\/[A-Za-z0-9_-]+$/,
  /^\/api\/users\/(?:bootstrap|me(?:\/settings)?|lang|beta-seen|check-join)$/,
  /^\/api\/check-join$/,
  /^\/api\/watchlist(?:\/[A-Za-z0-9_-]+)?$/,
  /^\/api\/wallet(?:\/(?:balance|summary|history|ledger|claim|withdrawals|withdraw|missions|mission\/(?:issue-token|complete)|transaction\/[A-Za-z0-9_-]{1,64}))?$/,
  /^\/api\/missions(?:\/[A-Za-z0-9_-]+\/claim)?$/,
  /^\/api\/wheel\/(?:status|spin|history)$/,
  /^\/api\/referrals\/(?:stats|tokens|history|leaderboard)$/,
  /^\/api\/referral\/(?:summary|list)$/,
  /^\/api\/alerts(?:\/[A-Za-z0-9_-]+)?$/,
  /^\/api\/tickets(?:\/all|\/[A-Za-z0-9_-]+(?:\/(?:messages|reply))?)?$/,
  /^\/api\/campaigns(?:\/[A-Za-z0-9_-]+(?:\/register)?)?$/,
  /^\/api\/cosmetics(?:\/(?:catalog|me|mine|purchase|equip|avatar\/upload|[A-Za-z0-9_-]+\/(?:purchase|activate)))?$/,
  /^\/api\/rewards\/(?:vpn\/(?:plans|purchase)|purchases)$/,
  /^\/api\/notifications(?:\/(?:unread-count|read-all|settings|platform\/(?:settings|list|unread-count|read-all|[A-Za-z0-9_.:-]{1,128}(?:\/(?:read|archive))?)|\d+(?:\/read)?))?$/,
  /^\/api\/notif-diag-report$/,
  /^\/api\/notify$/,
  /^\/api\/membership\/(?:status|requirement|rules(?:\/(?:accept|accepted))?|accept-rules|request|UID|welcome-shown|admin-Requests|admin-Users)$/,
  /^\/api\/assistant\/(?:limits|chat|Info|analyze|pro)$/,
  ...ALLOWED_USER_PLATFORM_RPC_ROUTES.map((r) => r.pattern),
  ...ALLOWED_ADMIN_RPC_ROUTES.map((r) => r.pattern),
]);

const FORBIDDEN_CLIENT_HEADERS = Object.freeze(
  new Set([
    "x-telegram-init-data",
    "x-telegram-bot-api-secret-token",
    "x-s2s-timestamp",
    "x-s2s-nonce",
    "x-s2s-action",
    "x-s2s-signature",
    "authorization",
  ])
);

function computeUtf8ByteLength(str) {
  const s = String(str || "");
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(s).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdfff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function buildRpcEnvelope(status, body, headers = {}) {
  return {
    __rpc_envelope: true,
    status: Number(status) || 200,
    ok: Number(status) >= 200 && Number(status) < 300,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
    body,
  };
}

export function isAllowedRpcRoute(pathname, method = null) {
  if (typeof pathname !== "string") return false;
  if (pathname.startsWith("/api/admin/")) {
    const upperMethod = method ? String(method).trim().toUpperCase() : null;
    for (let i = 0; i < ALLOWED_ADMIN_RPC_ROUTES.length; i++) {
      const entry = ALLOWED_ADMIN_RPC_ROUTES[i];
      if (entry.pattern.test(pathname)) {
        if (!upperMethod || entry.methods.has(upperMethod)) {
          return true;
        }
      }
    }
    return false;
  }
  if (
    pathname.startsWith("/api/notifications/platform/") ||
    pathname === "/api/alerts/quota" ||
    pathname === "/api/sessions/end" ||
    pathname === "/api/tickets/all"
  ) {
    const upperMethod = method ? String(method).trim().toUpperCase() : null;
    for (let i = 0; i < ALLOWED_USER_PLATFORM_RPC_ROUTES.length; i++) {
      const entry = ALLOWED_USER_PLATFORM_RPC_ROUTES[i];
      if (entry.pattern.test(pathname)) {
        if (!upperMethod || entry.methods.has(upperMethod)) {
          return true;
        }
      }
    }
    return false;
  }
  for (let i = 0; i < ALLOWED_RPC_ROUTE_PATTERNS.length; i++) {
    if (ALLOWED_RPC_ROUTE_PATTERNS[i].test(pathname)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and canonicalizes the RPC input envelope (`{ method, path, query, headers, body }`).
 */
export function validateRpcInputEnvelope(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      status: 400,
      code: "RPC_INVALID_ENVELOPE",
      message: "RPC input must be a non-null JSON object",
    };
  }

  const method = String(input.method || "GET").trim().toUpperCase();
  if (!ALLOWED_RPC_METHODS.has(method)) {
    return {
      ok: false,
      status: 405,
      code: "RPC_METHOD_NOT_ALLOWED",
      message: `HTTP method '${method}' is not allowed over Mini App RPC`,
    };
  }

  const rawPathInput = typeof input.path === "string"
    ? input.path.trim()
    : typeof input.url === "string"
      ? input.url.trim()
      : "";

  if (!rawPathInput) {
    return {
      ok: false,
      status: 400,
      code: "RPC_MISSING_PATH",
      message: "RPC request must include a valid target path",
    };
  }

  // Reject schemes, external hosts, or protocol-relative URLs
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPathInput) ||
    rawPathInput.startsWith("//") ||
    rawPathInput.includes("://")
  ) {
    return {
      ok: false,
      status: 400,
      code: "RPC_EXTERNAL_URL_FORBIDDEN",
      message: "External URLs and protocol prefixes are not allowed in RPC path",
    };
  }

  const qIdx = rawPathInput.indexOf("?");
  const rawPathname = qIdx >= 0 ? rawPathInput.slice(0, qIdx) : rawPathInput;
  const inlineQuery = qIdx >= 0 ? rawPathInput.slice(qIdx + 1) : "";

  // Reject control characters, backslashes, or encoded/unencoded/double-encoded/single-dot path traversal
  if (
    /[\x00-\x1f\\]/.test(rawPathInput) ||
    rawPathInput.includes("..") ||
    /%(?:2e|2f|5c|00)/i.test(rawPathInput) ||
    /%25(?:2e|2f|5c|00)/i.test(rawPathInput) ||
    /(?:^|\/)\.(?:\/|$)/.test(rawPathname)
  ) {
    return {
      ok: false,
      status: 400,
      code: "RPC_PATH_TRAVERSAL_FORBIDDEN",
      message: "Path traversal sequences and control characters are forbidden",
    };
  }

  if (!rawPathname.startsWith("/") || rawPathname.includes("//")) {
    return {
      ok: false,
      status: 400,
      code: "RPC_MALFORMED_PATH",
      message: "RPC path must start with a single leading '/' and contain no empty segments",
    };
  }

  const pathname = rawPathname.replace(/\/+$/, "") || "/";

  if (pathname === "/api/rpc" || pathname.startsWith("/api/rpc/")) {
    return {
      ok: false,
      status: 400,
      code: "RPC_RECURSIVE_PATH_FORBIDDEN",
      message: "Recursive calls to /api/rpc are forbidden",
    };
  }

  if (pathname === "/telegram" || pathname.startsWith("/api/internal/")) {
    return {
      ok: false,
      status: 403,
      code: "RPC_FORBIDDEN_INTERNAL_ROUTE",
      message: "Internal S2S and webhook routes cannot be invoked via Mini App RPC",
    };
  }

  if (pathname !== "/" && !pathname.startsWith("/api/")) {
    return {
      ok: false,
      status: 400,
      code: "RPC_PATH_NOT_ALLOWED",
      message: "Only /api/* application paths are permitted",
    };
  }

  if (!isAllowedRpcRoute(pathname, method)) {
    return {
      ok: false,
      status: 404,
      code: "RPC_ROUTE_NOT_ALLOWED",
      message: `Route ${method} ${pathname} is not in the RPC allowlist`,
    };
  }

  // Merge inline query string and optional input.query object/string while stripping untrusted query parameters
  const FORBIDDEN_QUERY_KEYS = new Set(["simulate_join", "channel_joined"]);
  const filterRawQueryString = (rawQs) => {
    const cleaned = [];
    for (const part of String(rawQs || "").replace(/^\?/, "").split("&")) {
      if (!part) continue;
      const eqIdx = part.indexOf("=");
      const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, " "));
      } catch {
        // Keep rawKey on malformed percent encoding
      }
      if (!FORBIDDEN_QUERY_KEYS.has(String(decodedKey).toLowerCase().trim())) {
        cleaned.push(part);
      }
    }
    return cleaned;
  };

  const queryParts = [];
  if (inlineQuery) {
    queryParts.push(...filterRawQueryString(inlineQuery));
  }
  if (typeof input.query === "string" && input.query.trim()) {
    queryParts.push(...filterRawQueryString(input.query.trim()));
  } else if (input.query && typeof input.query === "object" && !Array.isArray(input.query)) {
    for (const [k, v] of Object.entries(input.query)) {
      const lowerKey = String(k).toLowerCase().trim();
      if (!FORBIDDEN_QUERY_KEYS.has(lowerKey) && v !== undefined && v !== null) {
        queryParts.push(`${encodeURIComponent(String(k))}=${encodeURIComponent(String(v))}`);
      }
    }
  }
  const fullUrl = queryParts.length > 0 ? `${pathname}?${queryParts.join("&")}` : pathname;

  // Validate and bound request body size:
  // - Default routes: 256 KB (`MAX_RPC_BODY_BYTES`)
  // - Admin campaign/advertisement upload-image: 1 MB (`MAX_UPLOAD_IMAGE_RPC_BODY_BYTES`)
  // - AI Assistant chat (`POST /api/assistant/chat`): up to 1.5 MB outer RPC JSON envelope
  //   (`MAX_ASSISTANT_CHAT_RPC_BODY_BYTES`) ONLY when carrying a valid Base64 image whose
  //   decoded binary size is <= 1 MB (`MAX_ASSISTANT_CHAT_IMAGE_BYTES = 1048576` bytes) and
  //   whose non-image fields stay <= 256 KB (`MAX_RPC_BODY_BYTES`).
  const isUploadImageRoute =
    method === "POST" &&
    (pathname === "/api/admin/campaigns/upload-image" ||
      pathname === "/api/admin/advertisements/upload-image");
  const isAssistantChatRoute = method === "POST" && pathname === "/api/assistant/chat";

  const effectiveMaxBodyBytes = isUploadImageRoute
    ? MAX_UPLOAD_IMAGE_RPC_BODY_BYTES
    : isAssistantChatRoute
      ? MAX_ASSISTANT_CHAT_RPC_BODY_BYTES
      : MAX_RPC_BODY_BYTES;

  let bodyRaw = "";
  let parsedBody = {};
  if (method !== "GET" && isAssistantChatRoute && (input.body === null || input.body === "")) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_JSON_BODY",
      message: "Request body must be a JSON object",
    };
  }
  if (method !== "GET" && input.body !== undefined && input.body !== null && input.body !== "") {
    if (typeof input.body === "string") {
      bodyRaw = input.body;
      if (computeUtf8ByteLength(bodyRaw) > effectiveMaxBodyBytes) {
        return {
          ok: false,
          status: 413,
          code: "RPC_PAYLOAD_TOO_LARGE",
          message: `Request body exceeds maximum allowed size (${effectiveMaxBodyBytes} bytes)`,
        };
      }
      let rawParsed;
      try {
        rawParsed = JSON.parse(bodyRaw);
      } catch {
        return {
          ok: false,
          status: 400,
          code: "INVALID_JSON_BODY",
          message: "Request body must be valid JSON",
        };
      }
      if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_JSON_BODY",
          message: "Request body must be a JSON object",
        };
      }
      parsedBody = { ...rawParsed };
    } else if (typeof input.body === "object" && !Array.isArray(input.body)) {
      bodyRaw = JSON.stringify(input.body);
      if (computeUtf8ByteLength(bodyRaw) > effectiveMaxBodyBytes) {
        return {
          ok: false,
          status: 413,
          code: "RPC_PAYLOAD_TOO_LARGE",
          message: `Request body exceeds maximum allowed size (${effectiveMaxBodyBytes} bytes)`,
        };
      }
      parsedBody = { ...input.body };
    } else {
      return {
        ok: false,
        status: 400,
        code: "INVALID_JSON_BODY",
        message: "Request body must be a JSON object or JSON string",
      };
    }

    if (isAssistantChatRoute) {
      const totalBodyBytes = computeUtf8ByteLength(bodyRaw);
      const rawImageField = parsedBody && typeof parsedBody === "object" ? parsedBody.image : undefined;
      if (rawImageField === undefined || rawImageField === null || rawImageField === "") {
        if (totalBodyBytes > MAX_RPC_BODY_BYTES) {
          return {
            ok: false,
            status: 413,
            code: "RPC_PAYLOAD_TOO_LARGE",
            message: `Request body exceeds maximum allowed size (${MAX_RPC_BODY_BYTES} bytes)`,
          };
        }
      } else if (typeof rawImageField !== "string") {
        return {
          ok: false,
          status: 400,
          code: "INVALID_IMAGE_PAYLOAD",
          message: "Assistant chat image field must be a base64 string",
        };
      } else {
        const trimmedImg = rawImageField.trim();
        let canonicalPrefix = "";
        let b64BodyPart = trimmedImg;
        if (/^data:/i.test(trimmedImg)) {
          const prefixMatch = trimmedImg.match(/^(data:image\/[a-zA-Z0-9.+-]{1,32};base64,)([\s\S]*)$/i);
          if (!prefixMatch) {
            return {
              ok: false,
              status: 400,
              code: "INVALID_IMAGE_PAYLOAD",
              message: "Assistant chat image has an invalid data URL prefix",
            };
          }
          canonicalPrefix = prefixMatch[1];
          b64BodyPart = prefixMatch[2];
        }

        // Explicit Base64 Contract:
        // 1. Alphabet: either standard RFC 4648 §4 ([A-Za-z0-9+/]) OR URL-safe RFC 4648 §5 ([A-Za-z0-9_-]);
        //    mixing standard (+, /) and URL-safe (-, _) characters in the same payload is rejected.
        // 2. Padding: accepts both canonical padded Base64 (total length % 4 === 0 with '=' or '==' at the end)
        //    and canonical unpadded Base64 (no '=' characters and length % 4 in {0, 2, 3}).
        // 3. Canonical trailing bits: for 2-char final quantum (or '=='), bottom 4 bits of last data symbol must be 0;
        //    for 3-char final quantum (or '='), bottom 2 bits of last data symbol must be 0.
        const strippedB64 = b64BodyPart.replace(/[\r\n\s]/g, "");
        const isStandardB64 = /^[A-Za-z0-9+/]+={0,2}$/.test(strippedB64);
        const isUrlSafeB64 = /^[A-Za-z0-9_-]+={0,2}$/.test(strippedB64);
        if (
          !strippedB64 ||
          strippedB64.length % 4 === 1 ||
          (!isStandardB64 && !isUrlSafeB64) ||
          (strippedB64.includes("=") && strippedB64.length % 4 !== 0)
        ) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_IMAGE_PAYLOAD",
            message: "Assistant chat image must be valid base64 data",
          };
        }

        const padCount = strippedB64.endsWith("==") ? 2 : strippedB64.endsWith("=") ? 1 : 0;
        const dataCharLen = strippedB64.length - padCount;
        const dataRem = dataCharLen % 4;
        if (dataCharLen <= 0 || dataRem === 1) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_IMAGE_PAYLOAD",
            message: "Assistant chat image must be valid base64 data",
          };
        }

        const lastChar = strippedB64.charAt(dataCharLen - 1);
        const lastCode = lastChar.charCodeAt(0);
        const lastSymbolVal =
          lastCode >= 65 && lastCode <= 90
            ? lastCode - 65
            : lastCode >= 97 && lastCode <= 122
              ? lastCode - 97 + 26
              : lastCode >= 48 && lastCode <= 57
                ? lastCode - 48 + 52
                : lastChar === "+" || lastChar === "-"
                  ? 62
                  : lastChar === "/" || lastChar === "_"
                    ? 63
                    : -1;
        if (
          lastSymbolVal < 0 ||
          (dataRem === 2 && (lastSymbolVal & 0x0f) !== 0) ||
          (dataRem === 3 && (lastSymbolVal & 0x03) !== 0)
        ) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_IMAGE_PAYLOAD",
            message: "Assistant chat image base64 has non-canonical padding bits",
          };
        }

        const decodedImageBytes = Math.floor((dataCharLen * 3) / 4);
        if (decodedImageBytes <= 0) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_IMAGE_PAYLOAD",
            message: "Assistant chat image payload is empty",
          };
        }
        if (decodedImageBytes > MAX_ASSISTANT_CHAT_IMAGE_BYTES) {
          return {
            ok: false,
            status: 413,
            code: "RPC_PAYLOAD_TOO_LARGE",
            message: `Assistant chat decoded image exceeds maximum allowed size (${MAX_ASSISTANT_CHAT_IMAGE_BYTES} bytes)`,
          };
        }

        // Compute nonImageBytes without trusting unstripped rawImageField (which could contain whitespace padding).
        // Only the canonical stripped Base64 + validated Data URL prefix may be excluded from totalBodyBytes,
        // and we also check the exact UTF-8 byte length of the serialized non-image JSON envelope.
        const canonicalImageString = canonicalPrefix + strippedB64;
        const canonicalImageBytes = computeUtf8ByteLength(canonicalImageString);
        const envelopeWithoutImage = { ...parsedBody };
        delete envelopeWithoutImage.image;
        const serializedNonImageBytes = computeUtf8ByteLength(JSON.stringify(envelopeWithoutImage));
        const rawMinusCanonicalImageBytes = Math.max(0, totalBodyBytes - canonicalImageBytes);
        const nonImageBytes = Math.max(serializedNonImageBytes, rawMinusCanonicalImageBytes);

        if (nonImageBytes > MAX_RPC_BODY_BYTES) {
          return {
            ok: false,
            status: 413,
            code: "RPC_PAYLOAD_TOO_LARGE",
            message: `Assistant chat non-image fields exceed maximum allowed size (${MAX_RPC_BODY_BYTES} bytes)`,
          };
        }

        // Normalize image payload to canonical prefix + stripped Base64
        parsedBody.image = canonicalImageString;
      }
    }
  }

  // Sanitize forwarded headers: strip any auth/S2S spoofing headers
  const cleanHeaders = {};
  if (input.headers && typeof input.headers === "object" && !Array.isArray(input.headers)) {
    for (const [k, v] of Object.entries(input.headers)) {
      const lowerKey = String(k).toLowerCase().trim();
      if (!FORBIDDEN_CLIENT_HEADERS.has(lowerKey) && v !== undefined && v !== null) {
        cleanHeaders[lowerKey] = String(v);
      }
    }
  }

  return {
    ok: true,
    method,
    pathname,
    url: fullUrl,
    headers: cleanHeaders,
    bodyRaw,
    body: parsedBody,
  };
}

/**
 * Factory for creating the RPC endpoint handler with injectable dependencies
 * for unit/integration testing while defaulting to native `sdk/db`, `sdk/fetch`, and `sdk/api`.
 */
export function createRpcEndpointHandler(options = {}) {
  let cachedApp = null;
  let cachedDbRef = null;
  let cachedPrefix = null;
  let cachedApiRef = null;
  let cachedConfigKey = null;

  function getServerlessApp(runtimeCtx) {
    const effectiveDb = options.rawDb || runtimeCtx?.db || nativeDb;
    const effectiveFetch =
      options.fetchImpl ||
      runtimeCtx?.fetch ||
      (typeof nativeFetch === "function" ? nativeFetch : typeof fetch !== "undefined" ? fetch : null);
    const effectiveApi = options.apiClient || runtimeCtx?.api || nativeApi || null;
    const effectivePrefix = options.prefix ?? runtimeCtx?.prefix ?? "";
    const resolvedConfig = resolveStagingConfig(options, runtimeCtx);
    const configKey = JSON.stringify([
      resolvedConfig.telegramAppId,
      resolvedConfig.webAppUrl,
      resolvedConfig.requiredChannel,
      resolvedConfig.botUsername,
      resolvedConfig.cloudflareBaseUrl,
    ]);

    if (
      !cachedApp ||
      cachedDbRef !== effectiveDb ||
      cachedPrefix !== effectivePrefix ||
      cachedApiRef !== effectiveApi ||
      cachedConfigKey !== configKey
    ) {
      cachedApp = createTelegramServerlessApp({
        rawDb: effectiveDb,
        prefix: effectivePrefix,
        adminTelegramIds: options.adminTelegramIds || [],
        cloudflareBaseUrl: resolvedConfig.cloudflareBaseUrl,
        fetchImpl: effectiveFetch,
        apiClient: effectiveApi,
        maxWatchlist: options.maxWatchlist || 50,
        requiredChannel: resolvedConfig.requiredChannel,
        botUsername: resolvedConfig.botUsername,
        webAppUrl: resolvedConfig.webAppUrl,
        telegramAppId: resolvedConfig.telegramAppId,
        nowMs: options.nowMs || null,
      });
      cachedDbRef = effectiveDb;
      cachedPrefix = effectivePrefix;
      cachedApiRef = effectiveApi;
      cachedConfigKey = configKey;
    }
    return cachedApp;
  }

  return async function handleRpcEndpoint(input, ctx = {}) {
    const validated = validateRpcInputEnvelope(input);
    if (!validated.ok) {
      return buildRpcEnvelope(validated.status, {
        status: "error",
        code: validated.code,
        message: validated.message,
      });
    }

    const platformInitData = ctx && typeof ctx === "object" ? ctx.initData || null : null;

    const rawNowMs = ctx?.nowMs ?? options.nowMs ?? undefined;
    let nowMsEvaluated = false;
    let nowMsThrew = false;
    let nowMsValue = undefined;

    const readNowMsOnce = () => {
      if (nowMsEvaluated) {
        return nowMsThrew ? NaN : nowMsValue;
      }
      nowMsEvaluated = true;
      if (typeof rawNowMs === "function") {
        try {
          nowMsValue = rawNowMs();
          return nowMsValue;
        } catch {
          nowMsThrew = true;
          return NaN;
        }
      }
      nowMsValue = rawNowMs;
      return nowMsValue;
    };

    const resolveEffectiveNowEpoch = () => {
      let candidateSec = NaN;
      if (ctx?.nowSec !== undefined) {
        candidateSec =
          typeof ctx.nowSec === "number" || (typeof ctx.nowSec === "string" && ctx.nowSec.trim() !== "")
            ? Number(ctx.nowSec)
            : NaN;
      } else if (options.nowSec !== undefined) {
        candidateSec =
          typeof options.nowSec === "number" || (typeof options.nowSec === "string" && options.nowSec.trim() !== "")
            ? Number(options.nowSec)
            : NaN;
      } else if (rawNowMs !== undefined && rawNowMs !== null) {
        const msVal = readNowMsOnce();
        const msNum =
          typeof msVal === "number" || (typeof msVal === "string" && msVal.trim() !== "")
            ? Number(msVal)
            : NaN;
        if (Number.isFinite(msNum) && msNum > 0) {
          candidateSec = Math.floor(msNum / 1000);
        }
      } else {
        candidateSec = Math.floor(Date.now() / 1000);
      }
      return Number.isFinite(candidateSec) && candidateSec > 0 ? candidateSec : NaN;
    };

    // Enforce authenticated Telegram Mini App context on `/api/advertisements/image/:id` over RPC
    if (validated.pathname.startsWith("/api/advertisements/image/")) {
      const effectiveNowEpoch = resolveEffectiveNowEpoch();

      const adImgAuth = validatePlatformInitDataContext(platformInitData, {
        requireAuthDate: true,
        nowEpoch: effectiveNowEpoch,
      });
      if (!adImgAuth.ok) {
        return buildRpcEnvelope(adImgAuth.status || 401, {
          status: "error",
          code: adImgAuth.code || "MISSING_INIT_DATA",
          message: adImgAuth.message || "Authentication required for advertisement image",
        });
      }
    }

    // Route-aware body sanitization:
    // - Caller identity and RBAC are ALWAYS resolved from platform-verified `ctx.initData`
    //   via `TRUSTED_PLATFORM_AUTH_SYMBOL` and the `admins` table in `router.js`.
    // - Forged caller privilege/status flags are ALWAYS stripped on every route.
    // - On non-admin routes, strip `role`, `permissions`, `is_premium`, `reward_amount`, `amount`
    //   and bind `safeBody.user_id` to the verified platform user.
    // - On `/api/admin/*` routes, preserve legitimate admin target/mutation payload fields
    //   (`user_id`, `telegram_id`, `role`, `permissions`, `is_premium`, `amount`, `reward_amount`).
    const isAdminRoute = validated.pathname.startsWith("/api/admin/");
    const safeBody =
      validated.body && typeof validated.body === "object" && !Array.isArray(validated.body)
        ? { ...validated.body }
        : {};
    delete safeBody.is_admin;
    delete safeBody.isAdmin;
    delete safeBody.is_super;
    delete safeBody.isSuper;
    delete safeBody.adminRole;
    delete safeBody.adminPermissions;
    delete safeBody.channel_joined;
    delete safeBody.joined;
    delete safeBody.simulate_join;
    delete safeBody.claim_date;
    delete safeBody.day_date;
    if (!isAdminRoute) {
      delete safeBody.role;
      delete safeBody.permissions;
      delete safeBody.is_premium;
      delete safeBody.reward_amount;
      delete safeBody.amount;
      delete safeBody.referrer_id;
      delete safeBody.start_param;
      delete safeBody.startParam;
      if (platformInitData?.user?.id !== undefined && platformInitData?.user?.id !== null) {
        safeBody.user_id = String(platformInitData.user.id);
      }
    }

    const requestInput = {
      method: validated.method,
      url: validated.url,
      headers: validated.headers,
      body: safeBody,
      nowMs: typeof rawNowMs === "function" ? readNowMsOnce : rawNowMs,
      simulateReferralInterruption: ctx?.simulateReferralInterruption ?? options.simulateReferralInterruption ?? undefined,
      [TRUSTED_PLATFORM_AUTH_SYMBOL]: platformInitData,
    };

    const app = getServerlessApp(ctx);
    const response = await app.handleRequest(requestInput);

    const status = Number(response?.status || 200);
    const isAuthRejected = status === 401;

    const hasVerifiedPlatformUser = Boolean(
      !isAuthRejected &&
        platformInitData &&
        typeof platformInitData === "object" &&
        platformInitData.user &&
        typeof platformInitData.user === "object" &&
        String(platformInitData.user.id ?? "").trim() !== ""
    );

    const effectivePrefix = options.prefix ?? ctx?.prefix ?? "";
    const shouldDrain =
      !isAuthRejected &&
      shouldTriggerOpportunisticDrainForRpc({
        method: validated.method,
        pathname: validated.pathname,
        status,
        hasVerifiedPlatformUser,
        disableOpportunisticDrain:
          options.disableOpportunisticOutboxDrain === true ||
          ctx?.disableOpportunisticOutboxDrain === true,
      });

    const shouldRecover =
      !isAuthRejected &&
      shouldTriggerOpportunisticRecoveryForRpc({
        method: validated.method,
        pathname: validated.pathname,
        status,
        hasVerifiedPlatformUser,
        disableOpportunisticRecovery:
          options.disableOpportunisticRecovery === true ||
          ctx?.disableOpportunisticRecovery === true,
      });

    let effectiveNowSec = null;
    if (shouldDrain || shouldRecover) {
      const resolvedSec = resolveEffectiveNowEpoch();
      if (Number.isFinite(resolvedSec) && resolvedSec > 0) {
        effectiveNowSec = resolvedSec;
      }
    }

    if (shouldDrain && effectiveNowSec !== null) {
      const effectiveApi = options.apiClient || ctx?.api || nativeApi || null;
      await runOpportunisticOutboxDrain(app.publicDb, {
        apiClient: effectiveApi,
        prefix: effectivePrefix,
        source: "rpc",
        nowSec: effectiveNowSec,
        batchSize: options.opportunisticOutboxBatchSize,
        sendTimeoutMs: options.opportunisticOutboxTimeoutMs,
        InputFileClass: options.InputFileClass,
      });
    }

    if (shouldRecover && effectiveNowSec !== null) {
      await runOpportunisticRecoveryAndRetention(app.publicDb, {
        prefix: effectivePrefix,
        source: "rpc",
        nowSec: effectiveNowSec,
        batchSize: options.opportunisticRecoveryBatchSize,
        leaseTimeoutSeconds: options.opportunisticRecoveryLeaseTimeoutSeconds,
        includeRetention: options.opportunisticRecoveryIncludeRetention,
        retentionLimit: options.opportunisticRecoveryRetentionLimit,
        maxRetries: options.opportunisticRecoveryMaxRetries,
        retryBackoffBaseSeconds: options.opportunisticRecoveryBackoffBaseSeconds,
      });
    }
    const respHeaders = {};
    if (response?.headers) {
      if (typeof response.headers.entries === "function") {
        for (const [k, v] of response.headers.entries()) {
          respHeaders[String(k).toLowerCase()] = String(v);
        }
      } else if (typeof response.headers === "object") {
        for (const [k, v] of Object.entries(response.headers)) {
          respHeaders[String(k).toLowerCase()] = String(v);
        }
      }
    }

    const contentType = String(respHeaders["content-type"] || "application/json");
    let responseBody = null;
    if (contentType.includes("application/json")) {
      if (typeof response.json === "function") {
        responseBody = await response.json().catch(async () => {
          return typeof response.text === "function" ? await response.text() : null;
        });
      } else if (typeof response.body === "string") {
        try {
          responseBody = JSON.parse(response.body);
        } catch {
          responseBody = response.body;
        }
      } else {
        responseBody = response.body ?? null;
      }
    } else if (contentType.startsWith("image/")) {
      let bytes = null;
      if (typeof response.arrayBuffer === "function") {
        bytes = new Uint8Array(await response.arrayBuffer());
      } else if (response?.body instanceof Uint8Array) {
        bytes = response.body;
      }
      if (bytes) {
        let bin = "";
        for (let i = 0; i < bytes.length; i++) {
          bin += String.fromCharCode(bytes[i]);
        }
        responseBody = btoa(bin);
        respHeaders["x-rpc-body-encoding"] = "base64";
      } else {
        responseBody = "";
      }
    } else if (contentType.includes("text/csv") && typeof response.arrayBuffer === "function" && typeof TextDecoder !== "undefined") {
      const csvBytes = new Uint8Array(await response.arrayBuffer());
      responseBody = new TextDecoder("utf-8", { ignoreBOM: true }).decode(csvBytes);
    } else {
      responseBody =
        typeof response.text === "function"
          ? await response.text()
          : String(response?.body ?? "");
    }

    return buildRpcEnvelope(status, responseBody, respHeaders);
  };
}

const defaultRpcHandler = createRpcEndpointHandler(getDefaultStagingConfig());

export default async function (input, ctx) {
  return await defaultRpcHandler(input, ctx);
}
