// ============================================================
// shared-utils.js — Shared utilities between wallet.js and referral.js
// ============================================================
//
// This file contains ONLY functions that were duplicated IDENTICALLY
// between wallet.js and referral.js:
//   - TIER_DATA (tier color/rgb lookup table)
//   - getTierKey(name) — normalizes tier name to a lookup key
//   - getTierColor(name) — returns hex color for a tier
//   - getTierRgb(name) — returns RGB string for a tier
//   - applyTierVars(el, name) — sets --tier-color and --tier-rgb CSS vars
//   - formatNumber(n) — formats a number with en-US locale
//   - setBalanceAmountText(el, valueText) — Phase 31 Issue 2: span-preserving
//     balance write shared by wallet.js AND app.js (both load AFTER this
//     file — see index.html script order).
//
// MUST be loaded BEFORE wallet.js and referral.js (see index.html script order).
// These are global functions (no module system) — they attach to window.* via
// the default global scope, matching the existing vanilla JS pattern.
//
// NOTE: cosmetics.js has its OWN formatNumber implementation (different
// null/NaN handling) — do NOT unify it without a separate audit.
// ============================================================

const TIER_DATA = {
  // starter: REFERRAL LEVEL ONLY (Starter 0–2 active referrals). The Wallet
  // tier ladder never returns 'Starter' — backend wallet tiers start at
  // Bronze. Additive entry: the original 5 tiers are unchanged.
  starter:  { hex: '#8E9BAE', rgb: '142, 155, 174' },
  bronze:   { hex: '#CD7F32', rgb: '205, 127, 50' },
  silver:   { hex: '#C0C0C0', rgb: '192, 192, 192' },
  gold:     { hex: '#FFD700', rgb: '255, 215, 0' },
  platinum: { hex: '#6CB4EE', rgb: '108, 180, 238' },
  diamond:  { hex: '#00CED1', rgb: '0, 206, 209' },
};

function getTierKey(name) {
  if (!name) return 'bronze';
  const n = String(name).toLowerCase().trim();
  if (n.includes('diamond')) return 'diamond';
  if (n.includes('platinum')) return 'platinum';
  if (n.includes('gold')) return 'gold';
  if (n.includes('silver')) return 'silver';
  if (n.includes('bronze')) return 'bronze';
  // REFERRAL LEVEL ONLY: 'Starter' exists solely in the Referral level
  // ladder (0–2 active referrals). Wallet never passes 'Starter' here —
  // the wallet backend ladder starts at Bronze.
  if (n.includes('starter')) return 'starter';
  return 'bronze';
}

function getTierColor(name) {
  return TIER_DATA[getTierKey(name)].hex;
}

function getTierRgb(name) {
  return TIER_DATA[getTierKey(name)].rgb;
}

function applyTierVars(el, name) {
  if (!el) return;
  el.style.setProperty('--tier-color', getTierColor(name));
  el.style.setProperty('--tier-rgb', getTierRgb(name));
}

function formatNumber(n) {
  if (n == null || isNaN(n)) return '0';
  return Number(n).toLocaleString('en-US');
}

// ============================================================
// Phase 31 Issue 2 — AB ticker span preservation
// ============================================================
// The Profile preview card and the Wallet hero render the balance as:
//   <div class="balance-value">1,234 <span class="balance-ticker">AB</span></div>
//   <div class="wallet-hero-balance-value">1,234 <span class="hero-ticker">AB</span></div>
// Balance writers that used `el.textContent = <number>` destroyed the unit
// span, because assigning textContent replaces ALL child nodes. This was a
// regression of the PR #66 DOM-FIX (2026-10-03): once the writers were
// re-pointed at the real elements (.balance-value / .wallet-hero-balance-
// value), every refresh path (60s poll, visibilitychange foreground return,
// Profile revisit, bfcache pageshow, claimDaily, VPN purchase, post-mutation
// fallback, and every count-up animation frame in animateBalanceChange)
// silently dropped the "AB" unit from the card.
//
// This helper writes ONLY the leading text node so the unit span (and any
// other child element) survives every update. Used by wallet.js
// (refreshWalletBalance / executeVpnPurchase / claimDaily) and app.js
// (animateBalanceChange / refreshWalletAfterMutation / bootstrap
// wallet_changed) — both load AFTER this file in index.html script order.
function setBalanceAmountText(el, valueText) {
  if (!el) return;
  const first = el.firstChild;
  // Normal path: rendered markup is TEXT(value + separator) + <span>AB</span>
  // — update only the text node, keep the unit span, and preserve the
  // separator whitespace that the markup places between number and unit
  // (dropping it would render "2,500AB" glued together).
  // Node.TEXT_NODE === 3 (literal: the Node global is not guaranteed in
  // sandboxed regression-test contexts).
  if (first && first.nodeType === 3) {
    const separator = /[ \t\u00A0]*$/.exec(first.nodeValue || '')[0];
    first.nodeValue = valueText + separator;
    return;
  }
  // Defensive path: element child first (no leading text yet) — insert a
  // text node BEFORE it so existing children (the unit span) are preserved.
  if (first && typeof el.insertBefore === 'function' &&
      typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
    el.insertBefore(document.createTextNode(valueText), first);
    return;
  }
  // Fallback: no child structure to preserve (empty element without a unit
  // span, or a plain mock object in regression-test sandboxes) — equivalent
  // to the pre-fix write for elements that have nothing to destroy.
  el.textContent = valueText;
}

// ============================================================
// Phase 5G — Transparent Telegram Serverless RPC Transport Layer
// ============================================================
// Routes all backend `/api/*` requests through `POST /api/rpc` with
// `Authorization: 'TMA ' + encodeTmaInitData(initData)` while preserving
// `apiFetch`, `sharedFetch`, and all direct `fetch(...)` callers unchanged.
// Non-API requests (`version.json`, `calendar-data.json`, static assets,
// TradingView scanner, external image blobs) pass straight through to
// native `fetch`. Never logs `initData`, headers, tokens, or secrets.
// ============================================================

function encodeTmaInitData(rawInitData) {
  const str = String(rawInitData || '');
  if (!str) return '';
  try {
    if (typeof btoa === 'function') {
      return btoa(str);
    }
  } catch (_) {
    try {
      if (typeof TextEncoder !== 'undefined' && typeof btoa === 'function') {
        const bytes = new TextEncoder().encode(str);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
          bin += String.fromCharCode(bytes[i]);
        }
        return btoa(bin);
      }
    } catch (__) {
      /* ignore encoding error */
    }
  }
  return '';
}

function resolveTelegramInitData(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  try {
    const tgInit = root.Telegram && root.Telegram.WebApp && root.Telegram.WebApp.initData;
    if (typeof tgInit === 'string' && tgInit.length > 0) {
      return tgInit;
    }
    if (typeof root.getTelegramInitData === 'function') {
      const fromHelper = root.getTelegramInitData();
      if (typeof fromHelper === 'string' && fromHelper.length > 0) {
        return fromHelper;
      }
    }
    if (root.location && typeof root.location.hash === 'string' && root.location.hash.length > 1) {
      const params = new URLSearchParams(root.location.hash.slice(1));
      const hashData = params.get('tgWebAppData') || '';
      if (hashData) return hashData;
    }
  } catch (_) {
    /* ignore */
  }
  return '';
}

const DEFAULT_STAGING_TGCLOUD_ORIGIN = 'https://app8755978320.tgcloud.ai';

function extractUrlHostname(rawUrlOrOrigin) {
  if (!rawUrlOrOrigin || typeof rawUrlOrOrigin !== 'string') return '';
  try {
    const parsed = new URL(rawUrlOrOrigin.trim());
    return String(parsed.hostname || '').toLowerCase();
  } catch (_) {
    return '';
  }
}

function isPagesOriginHost(rawUrlOrOrigin) {
  const host = extractUrlHostname(rawUrlOrOrigin);
  if (!host) return false;
  return host.endsWith('.pages.dev');
}

function isExplicitStagingOrTestHost(rawUrlOrOrigin) {
  const host = extractUrlHostname(rawUrlOrOrigin);
  if (!host) return false;
  if (host === 'app8755978320.tgcloud.ai' || host === 'localhost' || host === '127.0.0.1') return true;
  if (
    host === 'staging-amir-btc.pages.dev' ||
    host.endsWith('.staging-amir-btc.pages.dev') ||
    host === 'staging-amirbtc-miniapp.pages.dev' ||
    host.endsWith('.staging-amirbtc-miniapp.pages.dev')
  ) {
    return true;
  }
  const hostWithoutCfTld = host.replace(/\.(?:workers|pages)\.dev$/i, '');
  return /(?:^|[-_.])(staging|stage|test|dev|preview|local|sandbox)(?:$|[-_.])/i.test(hostWithoutCfTld);
}

function isForbiddenProductionHost(rawUrlOrOrigin) {
  const host = extractUrlHostname(rawUrlOrOrigin);
  if (!host) return false;
  if (isExplicitStagingOrTestHost(rawUrlOrOrigin)) return false;
  if (
    host === 'amir-btc-assistant-pages.pages.dev' ||
    host.endsWith('.amir-btc-assistant-pages.pages.dev') ||
    host === 'amir-btc.pages.dev' ||
    host.endsWith('.amir-btc.pages.dev') ||
    host === 'amirbtc.com' ||
    host.endsWith('.amirbtc.com')
  ) {
    return true;
  }
  if (host.startsWith('amir-btc-assistant-api-production.') && host.endsWith('.workers.dev')) {
    return true;
  }
  if (host.includes('production') && (host.endsWith('.workers.dev') || host.endsWith('.pages.dev') || host.endsWith('.tgcloud.ai'))) {
    return true;
  }
  return false;
}

function resolveFrontendEnv(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const explicitTags = [
    root.APP_ENV,
    root.PAGES_DEPLOY_TARGET,
    root.DEPLOY_TARGET,
    root.__AMIRBTC_ENV__,
  ];

  let hasExplicitProdTag = false;
  let hasExplicitStagingTag = false;
  let hasUnrecognizedExplicitTag = false;

  for (const tag of explicitTags) {
    if (typeof tag === 'string' && tag.trim()) {
      const norm = tag.trim().toLowerCase();
      if (norm === 'production' || norm === 'prod') {
        hasExplicitProdTag = true;
      } else if (
        norm === 'staging' ||
        norm === 'stage' ||
        norm === 'test' ||
        norm === 'development' ||
        norm === 'dev'
      ) {
        hasExplicitStagingTag = true;
      } else {
        hasUnrecognizedExplicitTag = true;
      }
    }
  }

  const locOrigin =
    root.location && typeof root.location.origin === 'string' && root.location.origin !== 'null'
      ? root.location.origin.replace(/\/+$/, '')
      : '';
  const locHostname =
    root.location && typeof root.location.hostname === 'string'
      ? root.location.hostname.toLowerCase()
      : extractUrlHostname(locOrigin);

  const isProdLocation =
    Boolean(locOrigin && isForbiddenProductionHost(locOrigin)) ||
    Boolean(locHostname && isForbiddenProductionHost('https://' + locHostname));

  const isStagingLocation =
    !isProdLocation &&
    (Boolean(locOrigin && isExplicitStagingOrTestHost(locOrigin)) ||
      Boolean(locHostname && isExplicitStagingOrTestHost('https://' + locHostname)));

  // Fail-closed Production precedence:
  // 1. Any valid Production signal in explicit tags or location (including real Production Pages domains)
  //    ALWAYS overrides a conflicting Staging tag/signal so Production can never fall back to Staging.
  // 2. Any unrecognized non-empty environment tag also classifies as 'production' (fail-closed)
  //    so an invalid env tag never triggers a Staging fallback.
  if (hasExplicitProdTag || isProdLocation || hasUnrecognizedExplicitTag) {
    return 'production';
  }

  if (hasExplicitStagingTag || isStagingLocation) {
    return 'staging';
  }

  return 'staging';
}

function normalizeActiveApiBase(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const env = resolveFrontendEnv(root);
  const current = typeof root.API_BASE === 'string' ? root.API_BASE.trim().replace(/\/+$/, '') : '';

  if (env === 'production') {
    const candidate = (
      current ||
      (typeof root.PRODUCTION_API_BASE === 'string' ? root.PRODUCTION_API_BASE.trim() : '') ||
      (typeof root.TGCLOUD_PRODUCTION_ORIGIN === 'string' ? root.TGCLOUD_PRODUCTION_ORIGIN.trim() : '')
    ).replace(/\/+$/, '');

    const candidateHost = extractUrlHostname(candidate);
    if (candidateHost) {
      try {
        root.__tgConfiguredApiBaseHost = candidateHost;
      } catch (_) {}
    }

    const isValidProdBackend =
      Boolean(candidate) &&
      /^https:\/\//i.test(candidate) &&
      Boolean(candidateHost) &&
      !isPagesOriginHost(candidate) &&
      !isExplicitStagingOrTestHost(candidate);

    const resolvedProd = isValidProdBackend ? candidate : '';
    try {
      root.API_BASE = resolvedProd;
    } catch (_) {}
    return resolvedProd;
  }

  // Staging / Non-Production environment:
  // Never leave API_BASE pointing to a static Cloudflare Pages origin, a legacy .workers.dev origin,
  // or a forbidden Production origin. Route to the Staging Telegram Serverless backend.
  const stagingOverride =
    typeof root.STAGING_API_BASE === 'string' ? root.STAGING_API_BASE.trim().replace(/\/+$/, '') : '';
  const defaultStagingBackend =
    stagingOverride &&
    /^https?:\/\//i.test(stagingOverride) &&
    !isPagesOriginHost(stagingOverride) &&
    !isForbiddenProductionHost(stagingOverride)
      ? stagingOverride
      : DEFAULT_STAGING_TGCLOUD_ORIGIN;

  if (
    !current ||
    !/^https?:\/\//i.test(current) ||
    !extractUrlHostname(current) ||
    isPagesOriginHost(current) ||
    current.includes('.workers.dev') ||
    isForbiddenProductionHost(current)
  ) {
    try {
      root.API_BASE = defaultStagingBackend;
    } catch (_) {}
    return defaultStagingBackend;
  }

  return current;
}

function parseRpcApiTarget(input, scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const rawUrl =
    typeof input === 'string'
      ? input.trim()
      : input && typeof input === 'object' && typeof input.url === 'string'
        ? input.url.trim()
        : String(input || '').trim();

  if (!rawUrl) return null;

  const env = resolveFrontendEnv(root);
  const rawConfiguredApiBase = typeof root.API_BASE === 'string' ? root.API_BASE.trim().replace(/\/+$/, '') : '';
  const rawConfiguredApiBaseHost = extractUrlHostname(rawConfiguredApiBase);
  const apiBase = normalizeActiveApiBase(root);
  const apiBaseHost =
    extractUrlHostname(apiBase) ||
    rawConfiguredApiBaseHost ||
    (typeof root.__tgConfiguredApiBaseHost === 'string' ? root.__tgConfiguredApiBaseHost : '') ||
    extractUrlHostname(typeof root.PRODUCTION_API_BASE === 'string' ? root.PRODUCTION_API_BASE : '') ||
    extractUrlHostname(typeof root.TGCLOUD_PRODUCTION_ORIGIN === 'string' ? root.TGCLOUD_PRODUCTION_ORIGIN : '');

  const locOrigin =
    root.location && typeof root.location.origin === 'string' && root.location.origin !== 'null'
      ? root.location.origin.replace(/\/+$/, '')
      : '';
  const locHost =
    (root.location && typeof root.location.hostname === 'string' && root.location.hostname.toLowerCase()) ||
    extractUrlHostname(locOrigin);

  // Relative `/api/...` path
  if (rawUrl.startsWith('/api/')) {
    if (rawUrl === '/api/rpc' || rawUrl.startsWith('/api/rpc?') || rawUrl.startsWith('/api/rpc/')) {
      return null;
    }
    if (!apiBase) {
      return {
        path: rawUrl,
        rpcEndpoint: '',
        blocked: true,
        status: 503,
        code: 'API_BASE_UNCONFIGURED',
        message: 'Production API_BASE is unconfigured or invalid; staging fallback is forbidden in production',
      };
    }
    return {
      path: rawUrl,
      rpcEndpoint: apiBase + '/api/rpc',
    };
  }

  // Absolute URL: check if it targets our API_BASE hostname, current location hostname, *.tgcloud.ai, *.workers.dev, *.pages.dev, or *.amirbtc.com
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl);
      const protocol = String(parsed.protocol || '').toLowerCase();
      const origin = parsed.origin.replace(/\/+$/, '');
      const hostname = String(parsed.hostname || '').toLowerCase();
      const pathname = parsed.pathname || '/';
      if (!pathname.startsWith('/api/')) return null;
      if (pathname === '/api/rpc' || pathname.startsWith('/api/rpc/')) return null;

      const isOurAppOrigin =
        Boolean(apiBaseHost && hostname === apiBaseHost) ||
        Boolean(locHost && hostname === locHost) ||
        Boolean(apiBase && origin === apiBase) ||
        Boolean(locOrigin && origin === locOrigin) ||
        hostname.endsWith('.tgcloud.ai') ||
        hostname.endsWith('.workers.dev') ||
        hostname.endsWith('.pages.dev') ||
        hostname === 'amirbtc.com' ||
        hostname.endsWith('.amirbtc.com');

      if (!isOurAppOrigin) return null;

      const fullPath = pathname + (parsed.search || '');

      if (env === 'production' && protocol !== 'https:') {
        return {
          path: fullPath,
          rpcEndpoint: '',
          blocked: true,
          status: 503,
          code: 'INSECURE_HTTP_FORBIDDEN_IN_PRODUCTION',
          message: 'Insecure HTTP API target is forbidden in production environment',
        };
      }

      if (env === 'production' && isExplicitStagingOrTestHost(origin)) {
        return {
          path: fullPath,
          rpcEndpoint: '',
          blocked: true,
          status: 503,
          code: 'FORBIDDEN_STAGING_TARGET_IN_PRODUCTION',
          message: 'Staging backend target is forbidden in production environment',
        };
      }

      if (env !== 'production' && isForbiddenProductionHost(origin) && !isPagesOriginHost(origin)) {
        return {
          path: fullPath,
          rpcEndpoint: '',
          blocked: true,
          status: 503,
          code: 'FORBIDDEN_PRODUCTION_TARGET_IN_STAGING',
          message: 'Production backend target is forbidden in staging environment',
        };
      }

      let targetOrigin = origin;
      if (isPagesOriginHost(origin) || (env !== 'production' && (hostname.endsWith('.workers.dev') || isForbiddenProductionHost(origin)))) {
        targetOrigin = apiBase;
      }

      if (!targetOrigin) {
        return {
          path: fullPath,
          rpcEndpoint: '',
          blocked: true,
          status: 503,
          code: 'API_BASE_UNCONFIGURED',
          message: 'Production API_BASE is unconfigured or invalid; staging fallback is forbidden in production',
        };
      }

      return {
        path: fullPath,
        rpcEndpoint: targetOrigin.replace(/\/+$/, '') + '/api/rpc',
      };
    } catch (_) {
      return null;
    }
  }

  return null;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64ToUint8Array(base64Str) {
  const cleaned = String(base64Str || '')
    .replace(/^data:[^;]+;base64,/i, '')
    .replace(/[\r\n\s]/g, '');
  if (!cleaned) return new Uint8Array(0);

  if (typeof atob === 'function') {
    try {
      const binStr = atob(cleaned);
      const len = binStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binStr.charCodeAt(i) & 0xff;
      }
      return bytes;
    } catch (_) {
      /* fall through to pure-JS decoder */
    }
  }

  // Pure-JS Base64 decoder (handles standard & URL-safe base64 without atob or Buffer)
  const norm = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = norm.endsWith('==') ? 2 : norm.endsWith('=') ? 1 : 0;
  const totalChars = norm.length;
  const outLen = Math.max(0, Math.floor((totalChars * 3) / 4) - padLen);
  const out = new Uint8Array(outLen);

  let outIdx = 0;
  let buffer = 0;
  let bitsCollected = 0;
  for (let i = 0; i < totalChars; i++) {
    const ch = norm.charAt(i);
    if (ch === '=') break;
    const val = B64_ALPHABET.indexOf(ch);
    if (val === -1) continue;
    buffer = (buffer << 6) | val;
    bitsCollected += 6;
    if (bitsCollected >= 8) {
      bitsCollected -= 8;
      if (outIdx < outLen) {
        out[outIdx++] = (buffer >> bitsCollected) & 0xff;
      }
    }
  }
  return outIdx === outLen ? out : out.subarray(0, outIdx);
}

function encodeUint8ArrayToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (typeof btoa === 'function') {
    try {
      let bin = '';
      for (let i = 0; i < u8.length; i++) {
        bin += String.fromCharCode(u8[i]);
      }
      return btoa(bin);
    } catch (_) {
      /* fall through to pure-JS encoder */
    }
  }
  let result = '';
  const len = u8.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = u8[i];
    const b1 = i + 1 < len ? u8[i + 1] : 0;
    const b2 = i + 2 < len ? u8[i + 2] : 0;
    result += B64_ALPHABET[b0 >> 2];
    result += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    result += i + 1 < len ? B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    result += i + 2 < len ? B64_ALPHABET[b2 & 63] : '=';
  }
  return result;
}

function buildAdaptedResponse(status, bodyVal, headersObj) {
  const numStatus = Number(status) || 200;
  const normHeaders = {};
  if (headersObj && typeof headersObj === 'object') {
    for (const [k, v] of Object.entries(headersObj)) {
      if (v !== undefined && v !== null) {
        normHeaders[String(k).toLowerCase()] = String(v);
      }
    }
  }
  if (!normHeaders['content-type']) {
    normHeaders['content-type'] = 'application/json; charset=utf-8';
  }

  const isBase64Binary =
    String(normHeaders['x-rpc-body-encoding'] || '').toLowerCase() === 'base64' &&
    (typeof bodyVal === 'string' || bodyVal instanceof Uint8Array);

  if (isBase64Binary) {
    const binaryBytes =
      bodyVal instanceof Uint8Array ? bodyVal : decodeBase64ToUint8Array(bodyVal);

    if (typeof Response !== 'undefined') {
      try {
        return new Response(binaryBytes, {
          status: numStatus,
          headers: normHeaders,
        });
      } catch (_) {
        /* fall through to lightweight binary adapter */
      }
    }

    return {
      status: numStatus,
      ok: numStatus >= 200 && numStatus < 300,
      headers: {
        get(name) {
          return normHeaders[String(name || '').toLowerCase()] || null;
        },
        has(name) {
          return Object.prototype.hasOwnProperty.call(normHeaders, String(name || '').toLowerCase());
        },
        entries() {
          return Object.entries(normHeaders)[Symbol.iterator]();
        },
      },
      async arrayBuffer() {
        return binaryBytes.buffer.slice(
          binaryBytes.byteOffset,
          binaryBytes.byteOffset + binaryBytes.byteLength
        );
      },
      async blob() {
        if (typeof Blob !== 'undefined') {
          return new Blob([binaryBytes], { type: normHeaders['content-type'] });
        }
        return {
          size: binaryBytes.byteLength,
          type: normHeaders['content-type'],
          async arrayBuffer() {
            return binaryBytes.buffer.slice(
              binaryBytes.byteOffset,
              binaryBytes.byteOffset + binaryBytes.byteLength
            );
          },
        };
      },
      async text() {
        if (typeof TextDecoder !== 'undefined') {
          return new TextDecoder('utf-8').decode(binaryBytes);
        }
        let str = '';
        for (let i = 0; i < binaryBytes.length; i++) {
          str += String.fromCharCode(binaryBytes[i]);
        }
        return str;
      },
      async json() {
        const txt = await this.text();
        return JSON.parse(txt);
      },
      clone() {
        return buildAdaptedResponse(numStatus, new Uint8Array(binaryBytes), normHeaders);
      },
    };
  }

  const isJsonContent = normHeaders['content-type'].includes('application/json');
  const bodyText =
    typeof bodyVal === 'string'
      ? bodyVal
      : bodyVal === undefined || bodyVal === null
        ? (isJsonContent ? 'null' : '')
        : JSON.stringify(bodyVal);

  if (typeof Response !== 'undefined') {
    try {
      return new Response(bodyText, {
        status: numStatus,
        headers: normHeaders,
      });
    } catch (_) {
      /* fall through to lightweight adapter */
    }
  }

  return {
    status: numStatus,
    ok: numStatus >= 200 && numStatus < 300,
    headers: {
      get(name) {
        return normHeaders[String(name || '').toLowerCase()] || null;
      },
      has(name) {
        return Object.prototype.hasOwnProperty.call(normHeaders, String(name || '').toLowerCase());
      },
      entries() {
        return Object.entries(normHeaders)[Symbol.iterator]();
      },
    },
    async json() {
      return typeof bodyVal === 'object' && bodyVal !== null ? bodyVal : JSON.parse(bodyText);
    },
    async text() {
      return bodyText;
    },
    async blob() {
      if (typeof Blob !== 'undefined') {
        return new Blob([bodyText], { type: normHeaders['content-type'] });
      }
      return { size: bodyText.length, type: normHeaders['content-type'] };
    },
    async arrayBuffer() {
      if (typeof TextEncoder !== 'undefined') {
        const u8 = new TextEncoder().encode(bodyText);
        return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      }
      const u8 = new Uint8Array(bodyText.length);
      for (let i = 0; i < bodyText.length; i++) {
        u8[i] = bodyText.charCodeAt(i) & 0xff;
      }
      return u8.buffer;
    },
    clone() {
      return buildAdaptedResponse(numStatus, bodyVal, normHeaders);
    },
  };
}

function createTelegramRpcTransport(options = {}) {
  const scopeObj = options.scope || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const underlyingFetch = options.fetchImpl || (typeof scopeObj.fetch === 'function' ? scopeObj.fetch.bind(scopeObj) : null);

  if (typeof underlyingFetch !== 'function') {
    throw new Error('RPC_TRANSPORT_INIT_ERROR: underlying fetch implementation is required');
  }

  return async function tgRpcFetch(input, init = {}) {
    const rpcTarget = parseRpcApiTarget(input, scopeObj);
    if (!rpcTarget) {
      return await underlyingFetch(input, init);
    }

    if (rpcTarget.blocked) {
      return buildAdaptedResponse(rpcTarget.status || 503, {
        status: 'error',
        code: rpcTarget.code || 'RPC_TARGET_BLOCKED',
        message: rpcTarget.message || 'Request blocked by environment isolation policy',
      });
    }

    const method = String(
      init.method || (input && typeof input === 'object' && input.method) || 'GET'
    ).toUpperCase();

    const forwardedHeaders = {};
    const rawHeaders = init.headers || (input && typeof input === 'object' ? input.headers : null);
    if (rawHeaders) {
      if (typeof rawHeaders.entries === 'function') {
        for (const [k, v] of rawHeaders.entries()) {
          forwardedHeaders[String(k).toLowerCase()] = String(v);
        }
      } else if (typeof rawHeaders === 'object') {
        for (const [k, v] of Object.entries(rawHeaders)) {
          if (v !== undefined && v !== null) {
            forwardedHeaders[String(k).toLowerCase()] = String(v);
          }
        }
      }
    }

    let requestBody = undefined;
    if (method !== 'GET' && method !== 'HEAD' && init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') {
        try {
          requestBody = JSON.parse(init.body);
        } catch (_) {
          requestBody = init.body;
        }
      } else {
        requestBody = init.body;
      }
    }

    const rawInitData =
      resolveTelegramInitData(scopeObj) ||
      forwardedHeaders['x-telegram-init-data'] ||
      '';
    delete forwardedHeaders['x-telegram-init-data'];
    delete forwardedHeaders['authorization'];

    const rpcHttpHeaders = {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };
    const encodedTma = encodeTmaInitData(rawInitData);
    if (encodedTma) {
      rpcHttpHeaders['Authorization'] = 'TMA ' + encodedTma;
    }

    const rpcPayload = {
      method,
      path: rpcTarget.path,
      headers: forwardedHeaders,
    };
    if (requestBody !== undefined) {
      rpcPayload.body = requestBody;
    }

    const rawRes = await underlyingFetch(rpcTarget.rpcEndpoint, {
      method: 'POST',
      headers: rpcHttpHeaders,
      body: JSON.stringify(rpcPayload),
      signal: init.signal,
      cache: 'no-store',
    });

    let envelope = null;
    try {
      envelope = await rawRes.json();
    } catch (_) {
      const fallbackText = typeof rawRes.text === 'function' ? await rawRes.text().catch(() => '') : '';
      return buildAdaptedResponse(rawRes.status || 502, {
        status: 'error',
        code: 'RPC_INVALID_JSON_RESPONSE',
        message: fallbackText || 'Invalid response from RPC gateway',
      });
    }

    // Case 1: Official Telegram Serverless wrapper `{ ok: true, result: { __rpc_envelope: true, status, headers, body } }`
    if (envelope && envelope.ok === true && envelope.result && typeof envelope.result === 'object') {
      const inner = envelope.result;
      if (inner.__rpc_envelope === true) {
        return buildAdaptedResponse(inner.status, inner.body, inner.headers);
      }
      return buildAdaptedResponse(200, inner);
    }

    // Case 2: Direct RPC envelope `{ __rpc_envelope: true, status, headers, body }`
    if (envelope && envelope.__rpc_envelope === true) {
      return buildAdaptedResponse(envelope.status, envelope.body, envelope.headers);
    }

    // Case 3: Official Telegram Serverless error wrapper `{ ok: false, error_code, error_type, description }`
    if (envelope && envelope.ok === false) {
      const errStatus = Number(envelope.error_code) || Number(rawRes.status) || 400;
      return buildAdaptedResponse(errStatus, {
        status: 'error',
        code: envelope.error_type || 'RPC_PLATFORM_ERROR',
        message: envelope.description || 'Request rejected by Telegram Serverless gateway',
      });
    }

    return buildAdaptedResponse(rawRes.status || 200, envelope);
  };
}

// ============================================================================
// Batch 4A — Authenticated RPC Image Loader & Bounded Object URL Cache Manager
// ============================================================================
// Standard browser `<img src="/api/advertisements/image/:id">` requests cannot
// send `POST /api/rpc` with `Authorization: TMA <initData>`. This manager
// transparently routes `/api/advertisements/image/:id` image elements through
// the authenticated `tgRpcFetch` transport, converts the binary response into
// a bounded/cached `blob:` Object URL (or `data:` URL fallback), and revokes
// old Object URLs on eviction/invalidation to prevent memory leaks or stale state.
// ============================================================================

const MAX_RPC_IMAGE_CACHE_ENTRIES = 64;

function extractAdImageApiPath(rawUrl, scopeObj) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return '';

  if (trimmed.startsWith('/api/advertisements/image/')) {
    return trimmed;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const target = parseRpcApiTarget(trimmed, scopeObj);
    if (target && !target.blocked && typeof target.path === 'string' && target.path.startsWith('/api/advertisements/image/')) {
      return target.path;
    }
  }
  return '';
}

function getOrCreateRpcImageManagerState(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  if (!root.__tgRpcImageManagerState) {
    root.__tgRpcImageManagerState = {
      cache: new Map(), // key -> { canonicalPath, authKey, objectUrl, isBlobUrl, contentType, size, createdAt, revoked }
      inFlight: new Map(), // key -> Promise
      revokedUrls: [],
      revokedUrlSet: new Set(),
      trackedElements: new Set(),
      urlConsumers: new Map(), // objectUrl -> Set<Element>
      pendingRevokeUrls: new Set(), // retired blob URLs waiting for active consumer count to reach 0
    };
  }
  return root.__tgRpcImageManagerState;
}

function isRpcImageObjectUrlRevoked(objectUrl, scopeObj) {
  if (!objectUrl || typeof objectUrl !== 'string') return false;
  const state = getOrCreateRpcImageManagerState(scopeObj);
  return state.revokedUrlSet ? state.revokedUrlSet.has(objectUrl) : state.revokedUrls.includes(objectUrl);
}

function revokeRawObjectUrl(rawUrl, scopeObj, state) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.startsWith('blob:')) return;
  if (state && state.revokedUrlSet && state.revokedUrlSet.has(rawUrl)) return;
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const urlApi = root.URL || (typeof URL !== 'undefined' ? URL : null);
  if (urlApi && typeof urlApi.revokeObjectURL === 'function') {
    try {
      urlApi.revokeObjectURL(rawUrl);
    } catch (_) {}
  }
  if (state) {
    if (state.pendingRevokeUrls) {
      state.pendingRevokeUrls.delete(rawUrl);
    }
    if (state.urlConsumers) {
      state.urlConsumers.delete(rawUrl);
    }
    if (state.revokedUrlSet) {
      state.revokedUrlSet.add(rawUrl);
    }
    if (Array.isArray(state.revokedUrls)) {
      state.revokedUrls.push(rawUrl);
      if (state.revokedUrls.length > 256) {
        const shifted = state.revokedUrls.shift();
        if (shifted && state.revokedUrlSet && !state.revokedUrls.includes(shifted)) {
          state.revokedUrlSet.delete(shifted);
        }
      }
    }
  }
}

function isElementActivelyUsingObjectUrl(el, objectUrl) {
  if (!el || typeof el !== 'object' || el.isConnected === false || !objectUrl) return false;
  const attrSrc = typeof el.getAttribute === 'function' ? el.getAttribute('src') : '';
  const propSrc = typeof el.src === 'string' ? el.src : '';
  const currentSrc = (attrSrc || propSrc || '').trim();
  if (currentSrc && currentSrc !== objectUrl) {
    return false;
  }
  return currentSrc === objectUrl || el.__rpcHydratedUrl === objectUrl;
}

function getObjectUrlActiveConsumerCount(objectUrl, scopeOrState, excludeEl = null) {
  if (!objectUrl || typeof objectUrl !== 'string') return 0;
  const state =
    scopeOrState && scopeOrState.cache instanceof Map && scopeOrState.trackedElements instanceof Set
      ? scopeOrState
      : getOrCreateRpcImageManagerState(scopeOrState);

  const activeConsumers = new Set();

  if (state.urlConsumers && state.urlConsumers.has(objectUrl)) {
    const set = state.urlConsumers.get(objectUrl);
    for (const el of Array.from(set)) {
      if (!el || el.isConnected === false || !isElementActivelyUsingObjectUrl(el, objectUrl)) {
        set.delete(el);
        if (el && el.isConnected === false) {
          state.trackedElements.delete(el);
        }
      } else if (el !== excludeEl) {
        activeConsumers.add(el);
      }
    }
    if (set.size === 0) {
      state.urlConsumers.delete(objectUrl);
    }
  }

  for (const el of Array.from(state.trackedElements)) {
    if (!el || el.isConnected === false) {
      state.trackedElements.delete(el);
      continue;
    }
    if (el !== excludeEl && isElementActivelyUsingObjectUrl(el, objectUrl)) {
      activeConsumers.add(el);
    }
  }

  return activeConsumers.size;
}

function isObjectUrlReferencedInActiveCache(objectUrl, state) {
  if (!state || !state.cache || !objectUrl) return false;
  for (const entry of state.cache.values()) {
    if (entry && !entry.revoked && entry.objectUrl === objectUrl) {
      return true;
    }
  }
  return false;
}

function sweepDeferredObjectUrlRevocations(scopeObj, stateObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = stateObj || getOrCreateRpcImageManagerState(root);
  if (!state || !state.pendingRevokeUrls || state.pendingRevokeUrls.size === 0) return;

  for (const url of Array.from(state.pendingRevokeUrls)) {
    if (isRpcImageObjectUrlRevoked(url, root)) {
      state.pendingRevokeUrls.delete(url);
      continue;
    }
    if (!isObjectUrlReferencedInActiveCache(url, state) && getObjectUrlActiveConsumerCount(url, state, null) === 0) {
      revokeRawObjectUrl(url, root, state);
    }
  }
}

function pruneDetachedRpcImageElements(state, scopeObj) {
  if (!state || !state.trackedElements) return;
  for (const el of Array.from(state.trackedElements)) {
    if (!el || el.isConnected === false) {
      state.trackedElements.delete(el);
      if (el && state.urlConsumers) {
        for (const [url, set] of Array.from(state.urlConsumers.entries())) {
          set.delete(el);
          if (set.size === 0) {
            state.urlConsumers.delete(url);
          }
        }
      }
    }
  }
  sweepDeferredObjectUrlRevocations(scopeObj, state);
}

function bindElementToObjectUrl(imgEl, newObjectUrl, scopeObj, stateObj) {
  if (!imgEl || typeof imgEl !== 'object') return;
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = stateObj || getOrCreateRpcImageManagerState(root);
  const prevUrl = typeof imgEl.__rpcHydratedUrl === 'string' ? imgEl.__rpcHydratedUrl : '';

  if (prevUrl && prevUrl !== newObjectUrl && state.urlConsumers && state.urlConsumers.has(prevUrl)) {
    const prevSet = state.urlConsumers.get(prevUrl);
    prevSet.delete(imgEl);
    if (prevSet.size === 0) {
      state.urlConsumers.delete(prevUrl);
    }
  }

  imgEl.__rpcHydratedUrl = newObjectUrl || '';

  if (newObjectUrl && newObjectUrl.startsWith('blob:') && imgEl.isConnected !== false) {
    if (!state.urlConsumers.has(newObjectUrl)) {
      state.urlConsumers.set(newObjectUrl, new Set());
    }
    state.urlConsumers.get(newObjectUrl).add(imgEl);
    state.trackedElements.add(imgEl);
  }

  if (
    prevUrl &&
    prevUrl !== newObjectUrl &&
    prevUrl.startsWith('blob:') &&
    !isRpcImageObjectUrlRevoked(prevUrl, root) &&
    !isObjectUrlReferencedInActiveCache(prevUrl, state)
  ) {
    if (getObjectUrlActiveConsumerCount(prevUrl, state, imgEl) === 0) {
      revokeRawObjectUrl(prevUrl, root, state);
    } else {
      state.pendingRevokeUrls.add(prevUrl);
    }
  }

  sweepDeferredObjectUrlRevocations(root, state);
}

function releaseRpcImageElement(imgEl, scopeObj) {
  if (!imgEl || typeof imgEl !== 'object') return;
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = getOrCreateRpcImageManagerState(root);
  const prevUrl = typeof imgEl.__rpcHydratedUrl === 'string' ? imgEl.__rpcHydratedUrl : '';
  state.trackedElements.delete(imgEl);
  if (state.urlConsumers) {
    for (const [url, set] of Array.from(state.urlConsumers.entries())) {
      set.delete(imgEl);
      if (set.size === 0) {
        state.urlConsumers.delete(url);
      }
    }
  }
  imgEl.__rpcHydratedUrl = '';
  if (
    prevUrl &&
    prevUrl.startsWith('blob:') &&
    !isRpcImageObjectUrlRevoked(prevUrl, root) &&
    !isObjectUrlReferencedInActiveCache(prevUrl, state) &&
    getObjectUrlActiveConsumerCount(prevUrl, state, imgEl) === 0
  ) {
    revokeRawObjectUrl(prevUrl, root, state);
  }
  sweepDeferredObjectUrlRevocations(root, state);
}

function clearRpcImageElementMetadata(imgEl, scopeObj) {
  if (!imgEl || typeof imgEl !== 'object') return;
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = getOrCreateRpcImageManagerState(root);
  const prevUrl = typeof imgEl.__rpcHydratedUrl === 'string' ? imgEl.__rpcHydratedUrl : '';

  imgEl.__rpcLoadSeq = (Number(imgEl.__rpcLoadSeq) || 0) + 1;
  imgEl.__rpcRawSrc = '';
  imgEl.__rpcCanonicalPath = '';
  imgEl.__rpcPendingCanonicalPath = '';
  imgEl.__rpcHydratedUrl = '';

  if (typeof imgEl.removeAttribute === 'function') {
    try {
      imgEl.removeAttribute('data-rpc-image-path');
      imgEl.removeAttribute('data-rpc-original-src');
    } catch (_) {}
  }

  state.trackedElements.delete(imgEl);
  if (state.urlConsumers) {
    for (const [, set] of Array.from(state.urlConsumers.entries())) {
      set.delete(imgEl);
    }
  }

  if (
    prevUrl &&
    prevUrl.startsWith('blob:') &&
    !isRpcImageObjectUrlRevoked(prevUrl, root) &&
    !isObjectUrlReferencedInActiveCache(prevUrl, state)
  ) {
    if (getObjectUrlActiveConsumerCount(prevUrl, state, imgEl) === 0) {
      revokeRawObjectUrl(prevUrl, root, state);
    } else {
      state.pendingRevokeUrls.add(prevUrl);
    }
  }

  sweepDeferredObjectUrlRevocations(root, state);
}

function revokeCacheEntryObjectUrl(entry, scopeObj, state, options = {}) {
  if (!entry) return;
  entry.revoked = true;
  if (!entry.isBlobUrl || !entry.objectUrl) return;
  const immediate = options.immediate === true;
  const excludeEl = options.excludeEl || null;
  if (immediate || getObjectUrlActiveConsumerCount(entry.objectUrl, state, excludeEl) === 0) {
    revokeRawObjectUrl(entry.objectUrl, scopeObj, state);
  } else if (state && state.pendingRevokeUrls) {
    state.pendingRevokeUrls.add(entry.objectUrl);
  }
}

function revokeRpcImageCache(targetPathOrAll, scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = getOrCreateRpcImageManagerState(root);
  pruneDetachedRpcImageElements(state, root);
  if (!targetPathOrAll || targetPathOrAll === '*') {
    for (const entry of state.cache.values()) {
      revokeCacheEntryObjectUrl(entry, root, state, { immediate: true });
    }
    state.cache.clear();
    state.inFlight.clear();
    sweepDeferredObjectUrlRevocations(root, state);
    return;
  }

  const canonical = extractAdImageApiPath(targetPathOrAll, root) || String(targetPathOrAll).trim();
  for (const [k, entry] of Array.from(state.cache.entries())) {
    if (entry.canonicalPath === canonical || k === canonical) {
      revokeCacheEntryObjectUrl(entry, root, state, { immediate: true });
      state.cache.delete(k);
    }
  }
  sweepDeferredObjectUrlRevocations(root, state);
}

async function loadAuthenticatedRpcImage(urlOrPath, options = {}) {
  const root = options.scope || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const canonicalPath = extractAdImageApiPath(urlOrPath, root);
  if (!canonicalPath) {
    return {
      ok: false,
      status: 400,
      code: 'NOT_AN_RPC_AD_IMAGE_URL',
      url: String(urlOrPath || ''),
    };
  }

  const state = getOrCreateRpcImageManagerState(root);
  pruneDetachedRpcImageElements(state, root);
  const rawInitData = resolveTelegramInitData(root) || '';
  const authFingerprint = rawInitData ? encodeTmaInitData(rawInitData).slice(-32) : '__anon__';
  const cacheKey = canonicalPath + '::' + authFingerprint;
  const requestingElement = options.requestingElement || null;

  if (options.forceRefresh === true) {
    const existing = state.cache.get(cacheKey);
    if (existing) {
      revokeCacheEntryObjectUrl(existing, root, state, {
        immediate: false,
        excludeEl: requestingElement,
      });
      state.cache.delete(cacheKey);
    }
    state.inFlight.delete(cacheKey);
  } else if (state.cache.has(cacheKey)) {
    const cached = state.cache.get(cacheKey);
    if (
      cached &&
      !cached.revoked &&
      cached.objectUrl &&
      !isRpcImageObjectUrlRevoked(cached.objectUrl, root) &&
      !(state.pendingRevokeUrls && state.pendingRevokeUrls.has(cached.objectUrl))
    ) {
      // Refresh LRU order
      state.cache.delete(cacheKey);
      state.cache.set(cacheKey, cached);
      return {
        ok: true,
        status: 200,
        canonicalPath,
        url: cached.objectUrl,
        objectUrl: cached.objectUrl,
        contentType: cached.contentType,
        size: cached.size,
        fromCache: true,
      };
    }
    state.cache.delete(cacheKey);
  }

  if (state.inFlight.has(cacheKey)) {
    const sharedResult = await state.inFlight.get(cacheKey);
    if (
      sharedResult &&
      sharedResult.ok &&
      sharedResult.url &&
      !isRpcImageObjectUrlRevoked(sharedResult.url, root) &&
      !(state.pendingRevokeUrls && state.pendingRevokeUrls.has(sharedResult.url))
    ) {
      return sharedResult;
    }
  }

  const fetchFn =
    typeof options.fetchImpl === 'function'
      ? options.fetchImpl
      : typeof root.tgRpcFetch === 'function'
        ? root.tgRpcFetch
        : typeof root.fetch === 'function'
          ? root.fetch.bind(root)
          : null;

  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      status: 500,
      code: 'RPC_FETCH_UNAVAILABLE',
      canonicalPath,
      url: '',
    };
  }

  const loadPromise = (async () => {
    try {
      const res = await fetchFn(canonicalPath, {
        method: 'GET',
        headers: options.headers || {},
      });

      const contentType =
        (res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '') ||
        '';

      if (!res || !res.ok || !String(contentType).toLowerCase().startsWith('image/')) {
        return {
          ok: false,
          status: Number(res && res.status) || 401,
          code: 'RPC_IMAGE_LOAD_FAILED',
          canonicalPath,
          url: '',
        };
      }

      const blob = await res.blob();
      const urlApi = root.URL || (typeof URL !== 'undefined' ? URL : null);
      let resolvedObjectUrl = '';
      let isBlobUrl = false;

      if (urlApi && typeof urlApi.createObjectURL === 'function') {
        resolvedObjectUrl = urlApi.createObjectURL(blob);
        isBlobUrl = true;
      } else {
        const ab =
          blob && typeof blob.arrayBuffer === 'function'
            ? await blob.arrayBuffer()
            : await res.arrayBuffer();
        const b64 = encodeUint8ArrayToBase64(new Uint8Array(ab));
        resolvedObjectUrl = 'data:' + (contentType || 'image/webp') + ';base64,' + b64;
      }

      // If an older entry exists under the same key, retire its blob URL safely respecting active consumers
      if (state.cache.has(cacheKey)) {
        const previousEntry = state.cache.get(cacheKey);
        if (previousEntry && previousEntry.objectUrl !== resolvedObjectUrl) {
          revokeCacheEntryObjectUrl(previousEntry, root, state, {
            immediate: false,
            excludeEl: requestingElement,
          });
        }
        state.cache.delete(cacheKey);
      }

      // Evict oldest LRU entry if cache exceeds MAX_RPC_IMAGE_CACHE_ENTRIES
      while (state.cache.size >= MAX_RPC_IMAGE_CACHE_ENTRIES) {
        const oldestKey = state.cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestEntry = state.cache.get(oldestKey);
        revokeCacheEntryObjectUrl(oldestEntry, root, state, {
          immediate: false,
          excludeEl: requestingElement,
        });
        state.cache.delete(oldestKey);
      }

      const entry = {
        canonicalPath,
        authKey: authFingerprint,
        objectUrl: resolvedObjectUrl,
        isBlobUrl,
        contentType,
        size: Number(blob && blob.size) || 0,
        createdAt: Date.now(),
        revoked: false,
      };
      state.cache.set(cacheKey, entry);

      return {
        ok: true,
        status: 200,
        canonicalPath,
        url: resolvedObjectUrl,
        objectUrl: resolvedObjectUrl,
        contentType,
        size: entry.size,
        fromCache: false,
      };
    } catch (_) {
      return {
        ok: false,
        status: 502,
        code: 'RPC_IMAGE_NETWORK_ERROR',
        canonicalPath,
        url: '',
      };
    } finally {
      if (state.inFlight.get(cacheKey) === loadPromise) {
        state.inFlight.delete(cacheKey);
      }
    }
  })();

  state.inFlight.set(cacheKey, loadPromise);
  return await loadPromise;
}

function resolveElementCanonicalAdImagePath(imgEl, scopeObj) {
  if (!imgEl || typeof imgEl !== 'object') return '';
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));

  const attrSrc = typeof imgEl.getAttribute === 'function' ? String(imgEl.getAttribute('src') || '').trim() : '';
  const propSrc = typeof imgEl.src === 'string' ? imgEl.src.trim() : '';
  const dataPathAttr = typeof imgEl.getAttribute === 'function' ? imgEl.getAttribute('data-rpc-image-path') : '';
  const dataOrigSrcAttr = typeof imgEl.getAttribute === 'function' ? imgEl.getAttribute('data-rpc-original-src') : '';

  // 1. Check current attribute/property `src` first if it is an explicit `/api/advertisements/image/...` URL
  //    (so changing `img.src` to a different ad image overrides the previously stored path).
  const fromCurrentAttr = extractAdImageApiPath(attrSrc, root);
  if (fromCurrentAttr) return fromCurrentAttr;

  const fromCurrentProp = extractAdImageApiPath(propSrc, root);
  if (fromCurrentProp) return fromCurrentProp;

  // 2. Fallback to stored RPC metadata is ONLY permitted when the current `src` is empty, `blob:`, `data:`,
  //    or matches the element's previously hydrated URL (`__rpcHydratedUrl`).
  //    If `src` was changed to a non-RPC URL (e.g. a CDN image or static asset), clear stale RPC metadata and return ''.
  const currentActiveSrc = attrSrc || propSrc || '';
  const isHydratedOrEmptySrc =
    !currentActiveSrc ||
    currentActiveSrc.startsWith('blob:') ||
    currentActiveSrc.startsWith('data:') ||
    (typeof imgEl.__rpcHydratedUrl === 'string' && imgEl.__rpcHydratedUrl && currentActiveSrc === imgEl.__rpcHydratedUrl);

  if (!isHydratedOrEmptySrc) {
    clearRpcImageElementMetadata(imgEl, root);
    return '';
  }

  const candidates = [
    imgEl.__rpcRawSrc,
    dataPathAttr,
    dataOrigSrcAttr,
    imgEl.__rpcCanonicalPath,
    imgEl.__rpcPendingCanonicalPath,
  ];

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (typeof c === 'string' && c.trim()) {
      const extracted = extractAdImageApiPath(c, root);
      if (extracted) return extracted;
    }
  }

  return '';
}

function detectPrematureOnErrorHide(imgEl) {
  if (!imgEl || typeof imgEl !== 'object') return false;
  if (imgEl.__rpcIntentionalHidden === true) return false;
  if (imgEl.__rpcHiddenByPrematureOnError === true || imgEl.__rpcHiddenByRpcError === true) {
    return true;
  }
  const inlineOnError =
    imgEl.__rpcSavedInlineOnErrorAttr ||
    (typeof imgEl.getAttribute === 'function' ? imgEl.getAttribute('onerror') : '') ||
    (typeof imgEl.onerror === 'function' ? String(imgEl.onerror) : '') ||
    '';
  if (!imgEl.__rpcHasInlineOnErrorHide && !/display\s*=\s*['"]none['"]/i.test(inlineOnError)) {
    return false;
  }
  const currentDisplay = imgEl.style && typeof imgEl.style.display === 'string' ? imgEl.style.display.trim().toLowerCase() : '';
  if (currentDisplay !== 'none') return false;

  return true;
}

async function hydrateRpcImageElement(imgEl, options = {}) {
  if (!imgEl || typeof imgEl !== 'object') return { ok: false, status: 400 };
  const root = options.scope || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = getOrCreateRpcImageManagerState(root);
  pruneDetachedRpcImageElements(state, root);

  const canonicalPath = resolveElementCanonicalAdImagePath(imgEl, root);
  if (!canonicalPath) {
    return { ok: false, status: 400, skipped: true };
  }

  const forceRefresh = options.forceRefresh === true;

  // Record original visibility and inline `onerror` on first touch before direct browser load or RPC hydration mutates `style.display`
  if (!imgEl.__rpcLifecycleInitialized) {
    imgEl.__rpcLifecycleInitialized = true;
    const rawStyleAttr = typeof imgEl.getAttribute === 'function' ? String(imgEl.getAttribute('style') || '') : '';
    const inlineOnErrorAttr = typeof imgEl.getAttribute === 'function' ? String(imgEl.getAttribute('onerror') || '') : '';
    const hasInlineOnErrorHide = /display\s*=\s*['"]none['"]/i.test(inlineOnErrorAttr);
    const hasExplicitStyleAttrDisplayNone = /(?:^|;)\s*display\s*:\s*none\b/i.test(rawStyleAttr);
    const currentInlineDisplay =
      imgEl.style && typeof imgEl.style.display === 'string' ? imgEl.style.display.trim() : '';

    imgEl.__rpcHasInlineOnErrorHide = hasInlineOnErrorHide;
    if (inlineOnErrorAttr) {
      imgEl.__rpcSavedInlineOnErrorAttr = inlineOnErrorAttr;
    }

    // Distinguish intentional UI `display: none` (even if `onerror` attribute is also present)
    // from a premature direct-load error that executed `this.style.display = 'none'`:
    // - If the HTML `style` attribute explicitly contains `display: none` AND no premature direct error
    //   was observed (`__rpcDirectErrorObserved !== true`), then `display: none` is intentional UI state.
    // - If `currentInlineDisplay === 'none'` without `display: none` in the initial `style` attribute
    //   (or with `__rpcDirectErrorObserved === true`) while `hasInlineOnErrorHide` is true, then the
    //   `display: none` mutation was caused by premature `onerror` execution.
    if (hasExplicitStyleAttrDisplayNone && imgEl.__rpcDirectErrorObserved !== true) {
      imgEl.__rpcIntentionalHidden = true;
      imgEl.__rpcHiddenByPrematureOnError = false;
      imgEl.__rpcOriginalDisplay = 'none';
    } else if (currentInlineDisplay.toLowerCase() === 'none') {
      if (hasInlineOnErrorHide || imgEl.__rpcDirectErrorObserved === true) {
        imgEl.__rpcHiddenByPrematureOnError = true;
        imgEl.__rpcIntentionalHidden = false;
        imgEl.__rpcOriginalDisplay = '';
      } else {
        imgEl.__rpcIntentionalHidden = true;
        imgEl.__rpcHiddenByPrematureOnError = false;
        imgEl.__rpcOriginalDisplay = 'none';
      }
    } else {
      imgEl.__rpcIntentionalHidden = false;
      imgEl.__rpcHiddenByPrematureOnError = false;
      imgEl.__rpcOriginalDisplay = currentInlineDisplay;
    }

    // Intercept inline `onerror="this.style.display='none'"` while RPC hydration is in flight so a premature
    // browser 401/404 on the raw `/api/advertisements/image/:id` URL does not permanently hide the element,
    // while retaining `__rpcSavedInlineOnErrorAttr` and `__rpcHasInlineOnErrorHide` for recovery.
    if (hasInlineOnErrorHide && typeof imgEl.removeAttribute === 'function') {
      try {
        imgEl.removeAttribute('onerror');
      } catch (_) {}
    }
  }

  // Persist canonical path durably on both properties and DOM attributes before `src` becomes `blob:...`
  imgEl.__rpcRawSrc = canonicalPath;
  imgEl.__rpcCanonicalPath = canonicalPath;
  imgEl.__rpcPendingCanonicalPath = canonicalPath;
  if (typeof imgEl.setAttribute === 'function') {
    try {
      imgEl.setAttribute('data-rpc-image-path', canonicalPath);
      if (!imgEl.getAttribute('data-rpc-original-src')) {
        imgEl.setAttribute('data-rpc-original-src', canonicalPath);
      }
    } catch (_) {}
  }

  if (imgEl.isConnected !== false) {
    state.trackedElements.add(imgEl);
  }

  // Fast path: if already hydrated for the exact same canonicalPath, not forceRefresh, and current blob URL is still valid (not revoked),
  // reuse without creating duplicate Blob URLs or re-triggering network calls.
  const currentSrcVal =
    (typeof imgEl.getAttribute === 'function' ? imgEl.getAttribute('src') : '') ||
    (typeof imgEl.src === 'string' ? imgEl.src : '') ||
    '';
  const previousHydratedUrl = typeof imgEl.__rpcHydratedUrl === 'string' ? imgEl.__rpcHydratedUrl : '';

  if (
    !forceRefresh &&
    previousHydratedUrl &&
    currentSrcVal === previousHydratedUrl &&
    !isRpcImageObjectUrlRevoked(previousHydratedUrl, root) &&
    !(state.pendingRevokeUrls && state.pendingRevokeUrls.has(previousHydratedUrl))
  ) {
    const rawInitData = resolveTelegramInitData(root) || '';
    const authFingerprint = rawInitData ? encodeTmaInitData(rawInitData).slice(-32) : '__anon__';
    const cacheKey = canonicalPath + '::' + authFingerprint;
    const cachedEntry = state.cache.get(cacheKey);
    if (cachedEntry && !cachedEntry.revoked && cachedEntry.objectUrl === previousHydratedUrl) {
      bindElementToObjectUrl(imgEl, previousHydratedUrl, root, state);
      if (
        imgEl.style &&
        !imgEl.__rpcIntentionalHidden &&
        (imgEl.__rpcHiddenByPrematureOnError || imgEl.__rpcHiddenByRpcError || detectPrematureOnErrorHide(imgEl))
      ) {
        imgEl.style.display = imgEl.__rpcOriginalDisplay || '';
        imgEl.__rpcHiddenByPrematureOnError = false;
        imgEl.__rpcHiddenByRpcError = false;
      }
      return {
        ok: true,
        status: 200,
        canonicalPath,
        url: previousHydratedUrl,
        objectUrl: previousHydratedUrl,
        contentType: cachedEntry.contentType,
        size: cachedEntry.size,
        fromCache: true,
      };
    }
  }

  // Track requested generation on the element so rapid src changes never apply a stale image
  const requestSeq = (Number(imgEl.__rpcLoadSeq) || 0) + 1;
  imgEl.__rpcLoadSeq = requestSeq;

  const result = await loadAuthenticatedRpcImage(canonicalPath, {
    scope: root,
    forceRefresh,
    headers: options.headers,
    requestingElement: imgEl,
  });

  // Ignore if element was reassigned to a newer image while in flight
  if (imgEl.__rpcLoadSeq !== requestSeq) {
    return { ok: false, status: 409, superseded: true };
  }

  if (result.ok && result.url && !isRpcImageObjectUrlRevoked(result.url, root)) {
    imgEl.__rpcCanonicalPath = canonicalPath;
    if (typeof imgEl.__setNativeSrc === 'function') {
      imgEl.__setNativeSrc(result.url);
    } else {
      imgEl.__rpcBypassSetter = true;
      try {
        imgEl.src = result.url;
        if (typeof imgEl.setAttribute === 'function') {
          imgEl.setAttribute('src', result.url);
        }
      } finally {
        imgEl.__rpcBypassSetter = false;
      }
    }

    // Update consumer reference counting (and safely revoke or defer revocation of previousHydratedUrl)
    bindElementToObjectUrl(imgEl, result.url, root, state);

    // Restore visibility if the element was hidden by a premature direct-load `onerror` or a prior RPC error,
    // while strictly preserving intentional UI `display: none` states.
    if (
      imgEl.style &&
      !imgEl.__rpcIntentionalHidden &&
      (imgEl.__rpcHiddenByPrematureOnError || imgEl.__rpcHiddenByRpcError || detectPrematureOnErrorHide(imgEl))
    ) {
      imgEl.style.display = imgEl.__rpcOriginalDisplay || '';
      imgEl.__rpcHiddenByPrematureOnError = false;
      imgEl.__rpcHiddenByRpcError = false;
    }

    if (typeof imgEl.onload === 'function') {
      try {
        imgEl.onload.call(imgEl, { type: 'load', target: imgEl });
      } catch (_) {}
    }
    if (typeof imgEl.dispatchEvent === 'function' && typeof root.Event === 'function') {
      try {
        imgEl.dispatchEvent(new root.Event('load'));
      } catch (_) {}
    }
    return result;
  }

  // Unauthorized or not-found image: fail closed, unbind any stale hydrated url, apply inline onerror fallback if present,
  // and record `__rpcHiddenByRpcError = true` so a subsequent retry/re-hydration can restore visibility.
  bindElementToObjectUrl(imgEl, '', root, state);
  if (
    imgEl.style &&
    !imgEl.__rpcIntentionalHidden &&
    (imgEl.__rpcHasInlineOnErrorHide ||
      (imgEl.__rpcSavedInlineOnErrorAttr && /display\s*=\s*['"]none['"]/i.test(imgEl.__rpcSavedInlineOnErrorAttr)))
  ) {
    imgEl.style.display = 'none';
    imgEl.__rpcHiddenByPrematureOnError = true;
    imgEl.__rpcHiddenByRpcError = true;
  }
  if (typeof imgEl.onerror === 'function') {
    try {
      const prevDisplay = imgEl.style && typeof imgEl.style.display === 'string' ? imgEl.style.display : '';
      imgEl.onerror.call(imgEl, { type: 'error', target: imgEl, status: result.status });
      if (
        !imgEl.__rpcIntentionalHidden &&
        imgEl.style &&
        typeof imgEl.style.display === 'string' &&
        imgEl.style.display.trim().toLowerCase() === 'none' &&
        prevDisplay.trim().toLowerCase() !== 'none'
      ) {
        imgEl.__rpcHiddenByPrematureOnError = true;
        imgEl.__rpcHiddenByRpcError = true;
      }
    } catch (_) {}
  }
  if (typeof imgEl.dispatchEvent === 'function' && typeof root.Event === 'function') {
    try {
      imgEl.dispatchEvent(new root.Event('error'));
    } catch (_) {}
  }
  return result;
}

function hydrateRpcImagesInContainer(containerNode, options = {}) {
  const root = options.scope || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const target = containerNode || (root.document ? root.document : null);
  if (!target) return [];

  const tasks = [];
  if (target.tagName && String(target.tagName).toUpperCase() === 'IMG') {
    if (resolveElementCanonicalAdImagePath(target, root)) {
      tasks.push(hydrateRpcImageElement(target, { scope: root, forceRefresh: options.forceRefresh === true }));
    }
  }

  if (typeof target.querySelectorAll === 'function') {
    const imgs = target.querySelectorAll('img[src], img[data-rpc-image-path], img[data-rpc-original-src]');
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (resolveElementCanonicalAdImagePath(img, root)) {
        tasks.push(hydrateRpcImageElement(img, { scope: root, forceRefresh: options.forceRefresh === true }));
      }
    }
  }
  return tasks;
}

function installRpcImageDomHooks(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null));
  if (!root || root.__tgRpcImageDomHooksInstalled) return;
  root.__tgRpcImageDomHooksInstalled = true;

  // 1. Hook HTMLImageElement.prototype.src and setAttribute if available
  const ImgProto = root.HTMLImageElement && root.HTMLImageElement.prototype;
  if (ImgProto) {
    const srcDesc = Object.getOwnPropertyDescriptor(ImgProto, 'src');
    if (srcDesc && typeof srcDesc.set === 'function' && typeof srcDesc.get === 'function') {
      Object.defineProperty(ImgProto, 'src', {
        configurable: true,
        enumerable: true,
        get() {
          return srcDesc.get.call(this);
        },
        set(val) {
          if (this.__rpcBypassSetter) {
            srcDesc.set.call(this, val);
            return;
          }
          const rawVal = String(val || '');
          const canonicalPath = extractAdImageApiPath(rawVal, root);
          if (canonicalPath) {
            this.__rpcRawSrc = canonicalPath;
            this.__rpcCanonicalPath = canonicalPath;
            if (typeof this.setAttribute === 'function') {
              try {
                this.setAttribute('data-rpc-image-path', canonicalPath);
              } catch (_) {}
            }
            this.__setNativeSrc = (blobUrl) => {
              srcDesc.set.call(this, blobUrl);
            };
            hydrateRpcImageElement(this, { scope: root });
            return;
          }
          clearRpcImageElementMetadata(this, root);
          srcDesc.set.call(this, val);
        },
      });
    }

    if (typeof ImgProto.setAttribute === 'function' && !ImgProto.setAttribute.__tgRpcHooked) {
      const origSetAttr = ImgProto.setAttribute;
      const wrappedSetAttr = function (name, val) {
        if (String(name || '').toLowerCase() === 'src' && !this.__rpcBypassSetter) {
          const rawVal = String(val || '');
          const canonicalPath = extractAdImageApiPath(rawVal, root);
          if (canonicalPath) {
            this.__rpcRawSrc = canonicalPath;
            this.__rpcCanonicalPath = canonicalPath;
            try {
              origSetAttr.call(this, 'data-rpc-image-path', canonicalPath);
            } catch (_) {}
            hydrateRpcImageElement(this, { scope: root });
            return;
          }
          clearRpcImageElementMetadata(this, root);
        }
        return origSetAttr.call(this, name, val);
      };
      wrappedSetAttr.__tgRpcHooked = true;
      ImgProto.setAttribute = wrappedSetAttr;
    }
  }

  // 2. Observe DOM mutations (for innerHTML injections in campaigns.js, admin.js, app.js)
  const MutationObs = root.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
  if (MutationObs && root.document) {
    const startObserver = () => {
      const docRoot = root.document.documentElement || root.document.body;
      if (!docRoot || root.__tgRpcMutationObserverActive) return;
      root.__tgRpcMutationObserverActive = true;
      try {
        const obs = new MutationObs((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (m.type === 'attributes' && m.attributeName === 'src' && m.target) {
              if (!m.target.__rpcBypassSetter) {
                const raw = typeof m.target.getAttribute === 'function' ? m.target.getAttribute('src') : m.target.src;
                if (extractAdImageApiPath(raw, root)) {
                  hydrateRpcImageElement(m.target, { scope: root });
                } else {
                  const trimmedRaw = String(raw || '').trim();
                  if (
                    trimmedRaw &&
                    !trimmedRaw.startsWith('blob:') &&
                    !trimmedRaw.startsWith('data:') &&
                    trimmedRaw !== m.target.__rpcHydratedUrl
                  ) {
                    clearRpcImageElementMetadata(m.target, root);
                  }
                }
              }
            } else if (m.type === 'childList' && m.addedNodes) {
              for (let j = 0; j < m.addedNodes.length; j++) {
                const node = m.addedNodes[j];
                if (node && node.nodeType === 1) {
                  hydrateRpcImagesInContainer(node, { scope: root });
                }
              }
            }
          }
        });
        obs.observe(docRoot, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src'],
        });
        hydrateRpcImagesInContainer(docRoot, { scope: root });
      } catch (_) {}
    };

    if (root.document.documentElement || root.document.body) {
      startObserver();
    } else if (typeof root.document.addEventListener === 'function') {
      root.document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    }
  }
}

function getRpcImageCacheStats(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const state = getOrCreateRpcImageManagerState(root);
  pruneDetachedRpcImageElements(state, root);
  return {
    size: state.cache.size,
    inFlightCount: state.inFlight.size,
    maxEntries: MAX_RPC_IMAGE_CACHE_ENTRIES,
    keys: Array.from(state.cache.keys()),
    revokedUrls: state.revokedUrls.slice(),
    pendingRevokeUrls: Array.from(state.pendingRevokeUrls),
    trackedElementCount: state.trackedElements.size,
  };
}

function installTelegramRpcFetchAdapter(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : null));
  if (!root) return null;
  normalizeActiveApiBase(root);
  if (typeof root.fetch === 'function' && !root.fetch.__tgRpcInstalled) {
    const originalFetch = root.fetch.bind(root);
    const wrappedFetch = createTelegramRpcTransport({
      scope: root,
      fetchImpl: originalFetch,
    });
    wrappedFetch.__tgRpcInstalled = true;
    wrappedFetch.__originalFetch = originalFetch;
    root.fetch = wrappedFetch;
    root.tgRpcFetch = wrappedFetch;
  }
  installRpcImageDomHooks(root);
  root.encodeTmaInitData = encodeTmaInitData;
  root.resolveFrontendEnv = resolveFrontendEnv;
  root.normalizeActiveApiBase = normalizeActiveApiBase;
  root.parseRpcApiTarget = parseRpcApiTarget;
  root.decodeBase64ToUint8Array = decodeBase64ToUint8Array;
  root.encodeUint8ArrayToBase64 = encodeUint8ArrayToBase64;
  root.extractAdImageApiPath = extractAdImageApiPath;
  root.resolveElementCanonicalAdImagePath = resolveElementCanonicalAdImagePath;
  root.clearRpcImageElementMetadata = clearRpcImageElementMetadata;
  root.releaseRpcImageElement = releaseRpcImageElement;
  root.getObjectUrlActiveConsumerCount = getObjectUrlActiveConsumerCount;
  root.isRpcImageObjectUrlRevoked = isRpcImageObjectUrlRevoked;
  root.loadAuthenticatedRpcImage = loadAuthenticatedRpcImage;
  root.hydrateRpcImageElement = hydrateRpcImageElement;
  root.hydrateRpcImagesInContainer = hydrateRpcImagesInContainer;
  root.revokeRpcImageCache = revokeRpcImageCache;
  root.getRpcImageCacheStats = getRpcImageCacheStats;
  root.createTelegramRpcTransport = createTelegramRpcTransport;
  root.installTelegramRpcFetchAdapter = installTelegramRpcFetchAdapter;
  return root.fetch;
}

installTelegramRpcFetchAdapter(typeof window !== 'undefined' ? window : globalThis);

