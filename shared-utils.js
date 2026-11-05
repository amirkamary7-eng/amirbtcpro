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

function normalizeActiveApiBase(scopeObj) {
  const root = scopeObj || (typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : {}));
  const locOrigin =
    root.location && typeof root.location.origin === 'string' && root.location.origin !== 'null'
      ? root.location.origin.replace(/\/+$/, '')
      : '';
  const current = typeof root.API_BASE === 'string' ? root.API_BASE.trim().replace(/\/+$/, '') : '';
  if (!current || current.includes('.workers.dev')) {
    const resolved = locOrigin || 'https://app8755978320.tgcloud.ai';
    try {
      root.API_BASE = resolved;
    } catch (_) {}
    return resolved;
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

  const apiBase = normalizeActiveApiBase(root);
  const locOrigin =
    root.location && typeof root.location.origin === 'string' && root.location.origin !== 'null'
      ? root.location.origin.replace(/\/+$/, '')
      : '';

  // Relative `/api/...` path
  if (rawUrl.startsWith('/api/')) {
    if (rawUrl === '/api/rpc' || rawUrl.startsWith('/api/rpc?') || rawUrl.startsWith('/api/rpc/')) {
      return null;
    }
    const rpcEndpoint = (locOrigin || apiBase || '') + '/api/rpc';
    return {
      path: rawUrl,
      rpcEndpoint,
    };
  }

  // Absolute URL: check if it targets our API_BASE, current origin, or *.tgcloud.ai
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl);
      const origin = parsed.origin.replace(/\/+$/, '');
      const pathname = parsed.pathname || '/';
      if (!pathname.startsWith('/api/')) return null;
      if (pathname === '/api/rpc' || pathname.startsWith('/api/rpc/')) return null;

      const isAllowedBackendOrigin =
        (apiBase && origin === apiBase) ||
        (locOrigin && origin === locOrigin) ||
        parsed.hostname.endsWith('.tgcloud.ai') ||
        parsed.hostname.endsWith('.workers.dev');

      if (!isAllowedBackendOrigin) return null;

      const targetOrigin =
        origin.includes('.workers.dev')
          ? (locOrigin || (!apiBase.includes('.workers.dev') ? apiBase : '') || 'https://app8755978320.tgcloud.ai')
          : origin;

      return {
        path: pathname + (parsed.search || ''),
        rpcEndpoint: targetOrigin.replace(/\/+$/, '') + '/api/rpc',
      };
    } catch (_) {
      return null;
    }
  }

  return null;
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
  root.encodeTmaInitData = encodeTmaInitData;
  root.parseRpcApiTarget = parseRpcApiTarget;
  root.createTelegramRpcTransport = createTelegramRpcTransport;
  root.installTelegramRpcFetchAdapter = installTelegramRpcFetchAdapter;
  return root.fetch;
}

installTelegramRpcFetchAdapter(typeof window !== 'undefined' ? window : globalThis);

