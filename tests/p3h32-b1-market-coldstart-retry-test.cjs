/**
 * P3-H.32-B1 — Market Cold-Start, Auth Readiness, Freshness & Retry Coordination Tests
 * ====================================================================================
 *
 * Scope: Market-only regression coverage for P3-H.32-B1 (Forex & Chart deferred).
 * Exercises REAL functions extracted from app.js inside isolated sandboxes.
 *
 * Run: node --test tests/p3h32-b1-market-coldstart-retry-test.cjs
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP_SRC = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');

function extractFn(src, name) {
  const lines = src.split('\n');
  const startRe = new RegExp(`^(?:async )?function ${name}\\\s*\\(`);
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) {
      startIdx = i;
      break;
    }
  }
  assert.ok(startIdx !== -1, `${name} not found in app.js`);
  for (let j = startIdx + 1; j < lines.length; j++) {
    if (lines[j] === '}') {
      return lines.slice(startIdx, j + 1).join('\n');
    }
  }
  throw new Error(`${name} closing brace not found`);
}

const LOAD_MARKET_DATA_SRC = extractFn(APP_SRC, 'loadMarketData');
const LOAD_MARKET_OVERVIEW_SRC = extractFn(APP_SRC, 'loadMarketOverview');
const BOOTSTRAP_IMPL_SRC = extractFn(APP_SRC, '_bootstrapUserImpl');
const NOTIFY_AUTH_SRC = extractFn(APP_SRC, '_notifyAuthStateChange');
const WAIT_INIT_DATA_SRC = extractFn(APP_SRC, 'waitForTelegramInitData');
const ENSURE_AUTH_SRC = extractFn(APP_SRC, 'ensureTelegramAuthReady');
const WAIT_API_SRC = extractFn(APP_SRC, 'waitForApiReady');
const INIT_TG_SRC = extractFn(APP_SRC, 'initTelegramWebApp');
const IS_IN_TG_SRC = extractFn(APP_SRC, 'isInTelegram');
const HAS_AUTH_PAYLOAD_SRC = extractFn(APP_SRC, 'hasTelegramAuthPayload');
const IS_TG_AUTH_READY_SRC = extractFn(APP_SRC, 'isTelegramAuthReady');
const GET_TG_USER_SRC = extractFn(APP_SRC, 'getTelegramUser');
const GET_TG_INIT_DATA_SRC = extractFn(APP_SRC, 'getTelegramInitData');
const PARSE_INIT_USER_SRC = extractFn(APP_SRC, 'parseInitDataUser');
const PARSE_HASH_INIT_SRC = extractFn(APP_SRC, '_parseHashInitData');

function createAuthSandbox(opts = {}) {
  let tg = opts.tg !== undefined ? opts.tg : null;
  let hash = opts.hash || '';
  const storage = new Map();
  const wrapper = [
    'let telegramInitDone = false;',
    'let telegramAuthWaitPromise = null;',
    'let _authWaitAttempted = false;',
    'let _authTransitionEpoch = 0;',
    'let bootstrapComplete = false;',
    'const API_BASE = "https://api.test";',
    'const TELEGRAM_PLATFORMS = new Set(["ios", "android", "android_x", "tdesktop", "macos", "web", "weba", "unigram", "telegram"]);',
    'const UserContext = { ready: false, loading: true, user: null, _setLoadingUI() {} };',
    'const getTg = () => __g.getTg();',
    'const location = { get hash() { return __g.getHash(); } };',
    'const localStorage = __g.localStorage;',
    'const console = { log: () => {}, warn: () => {}, error: () => {} };',
    'const loadUser = () => {};',
    'const tryLateBootstrap = () => {};',
    PARSE_INIT_USER_SRC,
    PARSE_HASH_INIT_SRC,
    GET_TG_USER_SRC,
    IS_IN_TG_SRC,
    GET_TG_INIT_DATA_SRC,
    HAS_AUTH_PAYLOAD_SRC,
    IS_TG_AUTH_READY_SRC,
    NOTIFY_AUTH_SRC,
    WAIT_INIT_DATA_SRC,
    ENSURE_AUTH_SRC,
    WAIT_API_SRC,
    INIT_TG_SRC,
    'return { waitForApiReady, ensureTelegramAuthReady, waitForTelegramInitData, initTelegramWebApp, _notifyAuthStateChange, isInTelegram, isTelegramAuthReady, UserContext, getEpoch: () => _authTransitionEpoch, getInitDone: () => telegramInitDone, setInitDone: (v) => { telegramInitDone = v; } };',
  ].join('\n');

  const sb = new Function('__g', wrapper)({
    getTg: () => tg,
    getHash: () => hash,
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
  });
  return {
    sb,
    setTg(next) { tg = next; },
    setHash(next) { hash = next; },
  };
}

function createMarketSandbox(opts = {}) {
  const cacheStore = new Map();
  if (opts.warmCache) {
    cacheStore.set('market', opts.warmCache);
  }
  const storage = new Map();
  if (opts.localStorageCoins) {
    storage.set('market_data_cache', JSON.stringify(opts.localStorageCoins));
    storage.set('market_cache_version', '4');
    storage.set('market_cache_ts', String(Date.now()));
  }

  let allCoins = Array.isArray(opts.initialAllCoins) ? opts.initialAllCoins.slice() : [];
  const statusCalls = [];
  const apiCalls = [];
  const overviewCalls = [];
  const listEl = opts.withListEl ? { innerHTML: '' } : null;
  const refreshBtn = {
    classes: new Set(),
    classList: {
      add: (c) => refreshBtn.classes.add(c),
      remove: (c) => refreshBtn.classes.delete(c),
    },
  };
  let authTransitionEpoch = opts.initialEpoch ?? 0;

  const wrapper = [
    'let allCoins = __g.getInitialAllCoins();',
    'let tabLoaded = { market: false };',
    'let globalMarketData = null;',
    'let lastMarketFetchTime = 0;',
    'const API_BASE = "https://api.test";',
    'const document = { getElementById: (id) => id === "coin-list-rows" ? __g.listEl : (id === "market-refresh-btn" ? __g.refreshBtn : null) };',
    'const Cache = __g.Cache;',
    'const localStorage = __g.localStorage;',
    'const apiFetch = __g.apiFetch;',
    'const waitForApiReady = __g.waitForApiReady;',
    'const sharedFetch = __g.sharedFetch;',
    'const renderMarket = () => __g.renders.push("renderMarket");',
    'const renderWatchlist = () => __g.renders.push("renderWatchlist");',
    'const renderSummary = () => __g.renders.push("renderSummary");',
    'const renderDashboardHeatmap = () => __g.renders.push("renderDashboardHeatmap");',
    'const renderMarketInsights = () => __g.renders.push("renderMarketInsights");',
    'const renderMarketTicker = () => __g.renders.push("renderMarketTicker");',
    'const renderDashboardMarketStatus = () => __g.renders.push("renderDashboardMarketStatus");',
    'const prefetchTopChartSymbols = () => {};',
    'const setMarketDataStatus = (m) => __g.statusCalls.push(m);',
    'const setTimeout = (fn) => { try { fn(); } catch (_) {} return 0; };',
    'const requestIdleCallback = undefined;',
    'const console = { log: () => {}, warn: () => {}, error: () => {} };',
    'const t = (k) => k;',
    LOAD_MARKET_OVERVIEW_SRC,
    LOAD_MARKET_DATA_SRC,
    'return { loadMarketData, loadMarketOverview, getAllCoins: () => allCoins, getTabLoaded: () => tabLoaded, getGlobalMarketData: () => globalMarketData };',
  ].join('\n');

  const renders = [];
  const Cache = {
    get: (k) => cacheStore.get(k) ?? null,
    set: (k, v) => cacheStore.set(k, v),
  };

  const defaultApiFetch = async (path) => {
    apiCalls.push({ path, epoch: authTransitionEpoch });
    return {
      status: 'success',
      dataSource: 'coingecko',
      data: [{ symbol: 'BTC', priceUsd: 95000, changePercent24Hr: 2.5 }],
      global: null,
    };
  };

  const defaultSharedFetch = async (url) => {
    overviewCalls.push(url);
    return { status: 'success', source: 'coinmarketcap', totalMarketCap: 3e12, fearGreedValue: 65 };
  };

  const sandbox = new Function('__g', wrapper)({
    getInitialAllCoins: () => allCoins,
    listEl,
    refreshBtn,
    Cache,
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    apiFetch: opts.apiFetch ? (path) => {
      apiCalls.push({ path, epoch: authTransitionEpoch });
      return opts.apiFetch(path, apiCalls.length);
    } : defaultApiFetch,
    waitForApiReady: opts.waitForApiReady || (async () => {}),
    sharedFetch: opts.sharedFetch || defaultSharedFetch,
    renders,
    statusCalls,
  });

  return {
    ...sandbox,
    apiCalls,
    overviewCalls,
    statusCalls,
    renders,
    cacheStore,
    storage,
    listEl,
    refreshBtn,
    setEpoch: (n) => { authTransitionEpoch = n; },
  };
}

// ============================================================================
// 1. Cold-Start Auth Readiness & Epoch Safety
// ============================================================================

test('B1-AUTH-01: waitForApiReady waits for late initData when WebApp exists with platform="unknown"', async () => {
  const { sb, setTg } = createAuthSandbox({
    tg: { platform: 'unknown', initData: '', initDataUnsafe: {}, ready() {}, expand() {} },
  });

  setTimeout(() => {
    setTg({
      platform: 'android',
      initData: 'user=%7B%22id%22%3A12345%7D&auth_date=1700000000&hash=abcdef123456',
      initDataUnsafe: { user: { id: 12345 } },
      ready() {},
      expand() {},
    });
  }, 60);

  await sb.waitForApiReady(1000);
  assert.equal(sb.isTelegramAuthReady(), true);
  assert.equal(sb.UserContext.ready, true);
  assert.equal(sb.getEpoch(), 1, 'auth transition increments numeric epoch');
});

test('B1-AUTH-02: waitForApiReady fast-returns outside Telegram and after completed non-TG init', async () => {
  const { sb } = createAuthSandbox({ tg: null });
  const t0 = Date.now();
  await sb.waitForApiReady(2000);
  assert.ok(Date.now() - t0 < 150, 'no-tg fast return');

  const { sb: sb2 } = createAuthSandbox({
    tg: { platform: 'unknown', initData: '', initDataUnsafe: {}, ready() {}, expand() {} },
  });
  sb2.setInitDone(true);
  const t1 = Date.now();
  await sb2.waitForApiReady(2000);
  assert.ok(Date.now() - t1 < 150, 'post-init non-Telegram fast return');
});

test('B1-AUTH-03: initTelegramWebApp does not exit early on user.id alone when initData is still empty', async () => {
  const { sb, setTg } = createAuthSandbox({
    tg: { platform: 'ios', initData: '', initDataUnsafe: { user: { id: 999 } }, ready() {}, expand() {} },
  });

  setTimeout(() => {
    setTg({
      platform: 'ios',
      initData: 'user=%7B%22id%22%3A999%7D&auth_date=1700000000&hash=xyz987654321',
      initDataUnsafe: { user: { id: 999 } },
      ready() {},
      expand() {},
    });
  }, 120);

  await sb.initTelegramWebApp(1000);
  assert.equal(sb.isTelegramAuthReady(), true);
  assert.equal(sb.getInitDone(), true);
  assert.equal(sb.getEpoch(), 1);
});

test('B1-AUTH-04: loadMarketOverview awaits waitForApiReady(8000) before sharedFetch', async () => {
  const events = [];
  const sb = createMarketSandbox({
    waitForApiReady: async (ms) => { events.push(['wait', ms]); },
    sharedFetch: async (url) => {
      events.push(['fetch', url]);
      return { status: 'success', source: 'coinmarketcap', totalMarketCap: 100, fearGreedValue: 50 };
    },
  });
  await sb.loadMarketOverview();
  assert.deepEqual(events, [
    ['wait', 8000],
    ['fetch', 'https://api.test/api/market/overview'],
  ]);
});

test('B1-AUTH-05: integer _authTransitionEpoch only — never retains raw initData in state', () => {
  const { sb, setTg } = createAuthSandbox({ tg: null });
  const secretInitData = 'query_id=AAH123&user=%7B%22id%22%3A42%7D&hash=supersecret123456';
  setTg({
    platform: 'tdesktop',
    initData: secretInitData,
    initDataUnsafe: { user: { id: 42 } },
  });
  sb._notifyAuthStateChange();
  assert.equal(sb.getEpoch(), 1);
  assert.ok(!LOAD_MARKET_DATA_SRC.includes('getTelegramInitData'), 'loadMarketData must not read raw initData');
  assert.ok(!BOOTSTRAP_IMPL_SRC.includes('initData') || !/retryAfterAuth.*initData/.test(BOOTSTRAP_IMPL_SRC),
    'retry trigger must pass authEpoch, never raw initData');
});

// ============================================================================
// 2. Stale localStorage Non-Promotion (L4650 fetchedFresh fix)
// ============================================================================

test('B1-FRESH-01: unauthenticated failure with localStorage-hydrated allCoins throws, sets offline, leaves Cache empty', async () => {
  const hydrated = [{ symbol: 'BTC', priceUsd: 80000 }];
  let callNum = 0;
  const sb = createMarketSandbox({
    initialAllCoins: hydrated,
    apiFetch: async () => {
      callNum++;
      if (callNum === 1) throw Object.assign(new Error('Unauthorized'), { status: 401 });
      return {
        status: 'success',
        dataSource: 'coingecko',
        data: [{ symbol: 'BTC', priceUsd: 96000 }],
      };
    },
  });

  await sb.loadMarketData(false);
  assert.equal(callNum, 1);
  assert.equal(sb.getTabLoaded().market, false, 'tabLoaded.market must stay false on failed fetch');
  assert.equal(sb.cacheStore.has('market'), false, 'stale localStorage data must NOT be promoted to Cache');
  assert.equal(sb.storage.has('market_cache_ts'), false, 'market_cache_ts must NOT be refreshed on failure');
  assert.deepEqual(sb.statusCalls, ['offline'], 'MK-08 offline badge surfaced for retained data');
  assert.equal(sb.getAllCoins()[0].priceUsd, 80000);

  // Authenticated retry succeeds and updates to live price
  await sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(callNum, 2);
  assert.equal(sb.getTabLoaded().market, true);
  assert.equal(sb.cacheStore.has('market'), true);
  assert.equal(sb.getAllCoins()[0].priceUsd, 96000);
  assert.deepEqual(sb.statusCalls, ['offline', 'ok']);
});

// ============================================================================
// 3. Forced-Refresh Serialization & Coalescing (Cases 1–6)
// ============================================================================

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('B1-COALESCE-01: false + false concurrent calls share 1 fetch', async () => {
  const d = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => { calls++; return d.promise; },
  });
  const p1 = sb.loadMarketData(false);
  const p2 = sb.loadMarketData(false);
  d.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 1 }] });
  await Promise.all([p1, p2]);
  assert.equal(calls, 1);
});

test('B1-COALESCE-02: true + true concurrent calls share 1 forced fetch', async () => {
  const d = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => { calls++; return d.promise; },
  });
  const p1 = sb.loadMarketData(true);
  const p2 = sb.loadMarketData(true);
  d.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 2 }] });
  await Promise.all([p1, p2]);
  assert.equal(calls, 1);
});

test('B1-COALESCE-03: false + [true, true, true] runs active false then ONE sequential forced fetch', async () => {
  const d1 = deferred();
  const d2 = deferred();
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await (calls === 1 ? d1.promise : d2.promise);
      } finally {
        inFlight--;
      }
    },
  });

  const pFalse = sb.loadMarketData(false);
  const pTrue1 = sb.loadMarketData(true);
  const pTrue2 = sb.loadMarketData(true);
  const pTrue3 = sb.loadMarketData(true);

  assert.equal(calls, 1, 'forced refresh must wait for active false to finish');
  d1.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 10 }] });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, 2, 'exactly one queued forced fetch runs after false settles');
  d2.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 20 }] });
  await Promise.all([pFalse, pTrue1, pTrue2, pTrue3]);

  assert.equal(calls, 2);
  assert.equal(maxInFlight, 1, 'requests never overlap');
  assert.equal(sb.getAllCoins()[0].priceUsd, 20);
});

test('B1-COALESCE-04: false caller arriving while forced refresh runs joins the forced refresh', async () => {
  const d = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => { calls++; return d.promise; },
  });
  const pForce = sb.loadMarketData(true);
  const pFalse = sb.loadMarketData(false);
  d.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 33 }] });
  await Promise.all([pForce, pFalse]);
  assert.equal(calls, 1);
  assert.equal(sb.getAllCoins()[0].priceUsd, 33);
});

test('B1-COALESCE-05: clean slot cleanup after rejection allows subsequent calls', async () => {
  let calls = 0;
  const sb = createMarketSandbox({
    withListEl: true,
    apiFetch: async () => {
      calls++;
      if (calls === 1) throw new Error('TimeoutError');
      return { status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 77 }] };
    },
  });
  await sb.loadMarketData(false);
  assert.equal(sb.refreshBtn.classes.has('spinning'), false);
  assert.equal(sb.loadMarketData._state.activePromise, null);
  assert.equal(sb.loadMarketData._state.queuedForcePromise, null);
  assert.equal(sb.loadMarketData._state.queuedAuthRetryPromise, null);

  await sb.loadMarketData(false);
  assert.equal(calls, 2);
  assert.equal(sb.getAllCoins()[0].priceUsd, 77);
});

test('B1-COALESCE-06: microtask-interleaved force=true after activePromise settles coalesces with queuedForcePromise', async () => {
  const d1 = deferred();
  const d2 = deferred();
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await (calls === 1 ? d1.promise : d2.promise);
      } finally {
        inFlight--;
      }
    },
  });

  // 1. Active false starts and populates st.activePromise
  const p1 = sb.loadMarketData(false);
  assert.ok(sb.loadMarketData._state.activePromise, 'activePromise must be set for initial false fetch');

  // 2. Attach .then() directly to st.activePromise BEFORE initiating the force=true caller,
  //    so this listener fires in the microtask window where activePromise has just cleared
  //    and queuedForcePromise is still pending resumption.
  let observedWindow = false;
  const pChained = sb.loadMarketData._state.activePromise.then(() => {
    const st = sb.loadMarketData._state;
    observedWindow = (st.activePromise === null && st.queuedForcePromise !== null);
    return sb.loadMarketData(true);
  });

  // 3. First force=true caller queues queuedForcePromise behind st.activePromise
  const pF1 = sb.loadMarketData(true);

  d1.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 11 }] });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(observedWindow, true, 'listener must execute in the queuedForcePromise window before queued resumes');
  assert.equal(calls, 2, 'microtask-interleaved force=true must not launch a duplicate forced fetch');

  d2.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 22 }] });
  await Promise.all([p1, pF1, pChained]);
  assert.equal(calls, 2, 'exactly two total fetches: initial false + one forced refresh');
  assert.equal(maxInFlight, 1, 'forced fetches must never overlap');
  assert.equal(sb.getTabLoaded().market, true);
  assert.equal(sb.getAllCoins()[0].priceUsd, 22);
  assert.equal(sb.cacheStore.get('market')[0].priceUsd, 22);
});

// ============================================================================
// 4. Critical Late Bootstrap Retry Race (P3-H.32-A5 R-01..R-06)
// ============================================================================

test('B1-RETRY-01: unauthenticated in-flight fails 401 after bootstrap completes -> exactly 1 authenticated retry', async () => {
  const d1 = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    initialAllCoins: [{ symbol: 'BTC', priceUsd: 50000 }],
    apiFetch: async () => {
      calls++;
      if (calls === 1) return d1.promise;
      return { status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 99000 }] };
    },
  });

  // 1. Cold-start load starts unauthenticated
  const pInit = sb.loadMarketData(false);
  // 2. Bootstrap completes while pInit is STILL in-flight
  const pRetry = sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(calls, 1, 'must wait for original in-flight request before retrying');

  // 3. Original unauthenticated request fails with 401
  d1.reject(Object.assign(new Error('HTTP 401'), { status: 401 }));
  await Promise.all([pInit, pRetry]);

  assert.equal(calls, 2, 'exactly 1 authenticated retry executed after 401');
  assert.equal(sb.getAllCoins()[0].priceUsd, 99000);
  assert.equal(sb.cacheStore.has('market'), true);
});

test('B1-RETRY-02: in-flight succeeds with fresh data -> retryAfterAuth performs ZERO extra fetches', async () => {
  const d1 = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => { calls++; return d1.promise; },
  });

  const pInit = sb.loadMarketData(false);
  const pRetry = sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  d1.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 91000 }] });
  await Promise.all([pInit, pRetry]);

  assert.equal(calls, 1, 'no duplicate fetch when original succeeded with fresh data');
  // Calling retry again after completion also performs 0 fetches
  await sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(calls, 1);
});

test('B1-RETRY-03: duplicate retryAfterAuth calls coalesce + same-epoch loop guard + non-retry caller allowed', async () => {
  const d1 = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => {
      calls++;
      if (calls === 1) return d1.promise;
      if (calls === 2) throw new Error('HTTP 500');
      return { status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 88000 }] };
    },
  });

  const pInit = sb.loadMarketData(false);
  const pR1 = sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  const pR2 = sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  d1.reject(new Error('HTTP 401'));
  await Promise.all([pInit, pR1, pR2]);
  assert.equal(calls, 2, 'concurrent retries for same epoch coalesce into 1 retry');

  // Same epoch repeated again -> blocked (no retry storm)
  await sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(calls, 2);

  // Normal caller (tab switch / 60s poll) is NOT blocked by auth retry budget
  await sb.loadMarketData(false);
  assert.equal(calls, 3);
  assert.equal(sb.getAllCoins()[0].priceUsd, 88000);
});

test('B1-RETRY-04: non-circular handoff when retryAfterAuth and force=true both wait on active false', async () => {
  const d1 = deferred();
  const d2 = deferred();
  let calls = 0;
  const sb = createMarketSandbox({
    apiFetch: async () => {
      calls++;
      return calls === 1 ? d1.promise : d2.promise;
    },
  });

  // Order: active false, then retryAfterAuth, then force=true
  const pFalse = sb.loadMarketData(false);
  const pRetry = sb.loadMarketData(false, { retryAfterAuth: true, authEpoch: 1 });
  const pForce = sb.loadMarketData(true);

  d1.reject(new Error('HTTP 401'));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, 2, 'only forced refresh runs — retry delegates to queuedForcePromise');
  d2.resolve({ status: 'success', dataSource: 'coingecko', data: [{ symbol: 'BTC', priceUsd: 97000 }] });

  await Promise.all([pFalse, pRetry, pForce]);
  assert.equal(calls, 2);
  assert.equal(sb.getAllCoins()[0].priceUsd, 97000);
});

test('B1-RETRY-05: _bootstrapUserImpl wires centralized retryAfterAuth after bootstrapComplete = true', () => {
  const completeIdx = BOOTSTRAP_IMPL_SRC.indexOf('bootstrapComplete = true;');
  assert.ok(completeIdx !== -1, 'bootstrapComplete = true must exist in _bootstrapUserImpl');
  const afterComplete = BOOTSTRAP_IMPL_SRC.slice(completeIdx);
  assert.ok(afterComplete.includes("_notifyAuthStateChange()"), "calls _notifyAuthStateChange()");
  assert.ok(afterComplete.includes("loadMarketData(false, { retryAfterAuth: true, authEpoch })"), "calls centralized loadMarketData retryAfterAuth");
});
