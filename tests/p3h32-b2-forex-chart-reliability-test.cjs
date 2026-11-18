/**
 * P3-H.32-B2 — Forex & Chart/TradingView Reliability Tests
 * ========================================================
 *
 * Exercises REAL functions extracted from app.js inside isolated sandboxes.
 *
 * Run: node --test tests/p3h32-b2-forex-chart-reliability-test.cjs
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
  const startRe = new RegExp(`^(?:async )?function ${name}\\s*\\(`);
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

const LOAD_FOREX_SRC = extractFn(APP_SRC, 'loadForexData');
const SET_MKT_STATUS_SRC = extractFn(APP_SRC, 'setMarketDataStatus');
const RENDER_MARKET_SRC = extractFn(APP_SRC, 'renderMarket');
const SWITCH_MAIN_TAB_SRC = extractFn(APP_SRC, 'switchMainTab');
const PRELOAD_TV_SRC = extractFn(APP_SRC, 'preloadTradingViewScript');
const ENSURE_TV_SRC = extractFn(APP_SRC, 'ensureTradingViewLoaded');
const GET_LS_CHART_SRC = extractFn(APP_SRC, 'getLsChartSymbol');
const SET_LS_CHART_SRC = extractFn(APP_SRC, 'setLsChartSymbol');
const RESOLVE_CHART_SRC = extractFn(APP_SRC, 'resolveChartSymbol');
const DESTROY_TV_SRC = extractFn(APP_SRC, 'destroyTvWidget');
const SHOW_UNAVAIL_SRC = extractFn(APP_SRC, 'showChartUnavailable');
const CREATE_WIDGET_SRC = extractFn(APP_SRC, 'createTradingViewWidget');
const SWITCH_TF_SRC = extractFn(APP_SRC, 'switchTvTimeframe');
const RESET_DETAIL_SRC = extractFn(APP_SRC, 'resetDetailState');
const CLOSE_DETAIL_SRC = extractFn(APP_SRC, 'closeCoinDetail');
const OPEN_FOREX_DETAIL_SRC = extractFn(APP_SRC, 'openForexDetail');
const OPEN_COIN_DETAIL_SRC = extractFn(APP_SRC, 'openCoinDetail');
const BOOTSTRAP_IMPL_SRC = extractFn(APP_SRC, '_bootstrapUserImpl');

// ════════════════════════════════════════════════════════════════════════════
// A. Forex Reliability Tests (B2-FX-01 .. B2-FX-07)
// ════════════════════════════════════════════════════════════════════════════

function createForexSandbox(opts = {}) {
  const memCache = new Map();
  if (opts.warmCache) memCache.set('forex', opts.warmCache);

  const storage = new Map();
  if (opts.lsForexCache) {
    storage.set('forex_data_cache', JSON.stringify(opts.lsForexCache));
  }

  const lsWrites = [];
  const statusEl = { className: '', textContent: '', attrs: {} };
  statusEl.setAttribute = (k, v) => { statusEl.attrs[k] = v; };
  const listEl = {
    innerHTML: '',
    classes: new Set(),
    classList: {
      add: (c) => listEl.classes.add(c),
      remove: (c) => listEl.classes.delete(c),
    },
    querySelector: () => null,
  };
  const statusHistory = [];
  const apiCalls = [];

  const wrapper = [
    'let allCoins = __g.initialAllCoins || [];',
    'let allForexPairs = __g.initialForex || [];',
    'let watchlist = __g.watchlist || [];',
    'let _forexLoadSeq = 0;',
    `let _forexDataStatus = ${JSON.stringify(opts.initialStatus || 'idle')};`,
    `let _forexHydratedFromLs = ${opts.initialLsHydrated ? 'true' : 'false'};`,
    `let _lastCryptoStatusMode = 'ok';`,
    'let _authTransitionEpoch = __g.initialEpoch || 0;',
    `let currentMarketTab = ${JSON.stringify(opts.initialMarketTab || 'forex')};`,
    `let currentMainTab = ${JSON.stringify(opts.initialMainTab || 'forex')};`,
    `let currentSubTab = 'top';`,
    `let searchTerm = '';`,
    `let marketVisibleCount = 50;`,
    `const MARKET_DEFAULT_LIMIT = 50;`,
    `const filterCoins = (arr) => arr;`,
    `const isMarketEmpty = false;`,
    `let _lastMarketRenderKey = '';`,
    'const API_BASE = "https://api.test";',
    'const Cache = __g.Cache;',
    'const localStorage = __g.localStorage;',
    'const document = __g.document;',
    'const apiFetch = __g.apiFetch;',
    'const console = { log: () => {}, warn: () => {}, error: () => {} };',
    'const t = (k) => k;',
    'const isGuestUserId = (id) => String(id).startsWith("guest_");',
    `let _uid = ${JSON.stringify(opts.userId || '12345')};`,
    'const getUserId = () => _uid;',
    'const buildInfoBar = (n, lbl) => `<div class="info">${n}:${lbl}</div>`;',
    'const renderForexGroupedList = () => allForexPairs.map(p => `<div class="fx">${p.symbol}</div>`).join("");',
    'const renderWatchlist = () => { __g.watchlistRenders.push(allForexPairs.length); };',
    'const renderCoinRow = () => "";',
    'const ensureMarketWatchlistSearchOnly = () => {};',
    'const getSearchOnlyWatchSymbols = () => [];',
    'const handleCoinSearch = () => Promise.resolve([]);',
    SET_MKT_STATUS_SRC,
    RENDER_MARKET_SRC,
    LOAD_FOREX_SRC,
    SWITCH_MAIN_TAB_SRC,
    `function _setStatus(m, s) { setMarketDataStatus(m, s); }`,
    'return { loadForexData, renderMarket, switchMainTab, setMarketDataStatus: _setStatus, getForexPairs: () => allForexPairs, getForexStatus: () => _forexDataStatus, getLsHydrated: () => _forexHydratedFromLs, setEpoch: (v) => { _authTransitionEpoch = v; }, setUserId: (id) => { _uid = id; }, getCurrentMarketTab: () => currentMarketTab };',
  ].join('\n');

  const apiFetchImpl = opts.apiFetch || (async () => ({ status: 'success', data: [{ symbol: 'EURUSD', price: 1.1, category: 'major' }] }));
  const sb = new Function('__g', wrapper)({
    initialAllCoins: opts.initialAllCoins || [],
    initialForex: opts.initialForex || [],
    initialEpoch: opts.initialEpoch || 0,
    Cache: {
      get: (k) => (memCache.has(k) ? memCache.get(k) : null),
      set: (k, v, ttl) => memCache.set(k, v),
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        lsWrites.push({ k, v, parsed: JSON.parse(v) });
        storage.set(k, String(v));
      },
    },
    document: {
      getElementById: (id) => {
        if (id === 'coin-list-rows') return listEl;
        if (id === 'mkt-data-status') return statusEl;
        return null;
      },
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    apiFetch: async (url) => {
      apiCalls.push(url);
      const res = await apiFetchImpl(url, apiCalls.length);
      return res;
    },
    watchlistRenders: statusHistory,
  });

  return { sb, memCache, storage, lsWrites, statusEl, listEl, apiCalls, watchlistRenders: statusHistory };
}

test('B2-FX-01: stale localStorage snapshot never suppresses live API refresh', async () => {
  const stalePair = [{ symbol: 'EURUSD', price: 1.05, category: 'major' }];
  const livePair = [{ symbol: 'EURUSD', price: 1.12, category: 'major' }];

  const env = createForexSandbox({
    initialForex: stalePair,
    initialLsHydrated: true,
    initialStatus: 'warn',
    warmCache: stalePair, // even if memory cache exists while marked LS-hydrated
    apiFetch: async () => ({ status: 'success', data: livePair }),
  });

  // Startup site in app.js must no longer be wrapped in if (!allForexPairs.length)
  assert.doesNotMatch(
    APP_SRC.slice(APP_SRC.indexOf('Always fire live /api/forex'), APP_SRC.indexOf('Always fire live /api/forex') + 350),
    /if\s*\(\s*!allForexPairs\.length\s*\)/
  );

  await env.sb.loadForexData(false);
  assert.equal(env.apiCalls.length, 1, 'live /api/forex must be fetched despite LS hydration');
  assert.deepEqual(env.sb.getForexPairs(), livePair);
  assert.equal(env.sb.getLsHydrated(), false);
  assert.equal(env.sb.getForexStatus(), 'ok');
});

test('B2-FX-02: cache hit never silently refreshes localStorage forex_data_cache timestamp', async () => {
  const cachedPair = [{ symbol: 'EURUSD', price: 1.1, category: 'major' }];
  const env = createForexSandbox({
    warmCache: cachedPair,
    initialLsHydrated: false,
    lsForexCache: { data: cachedPair, ts: 1000 },
  });

  await env.sb.loadForexData(false);
  assert.equal(env.apiCalls.length, 0);
  assert.equal(env.lsWrites.length, 0, 'cache hit must NOT write or refresh localStorage ts');
  assert.equal(JSON.parse(env.storage.get('forex_data_cache')).ts, 1000);
});

test('B2-FX-03: stale / unauthenticated / failed responses are never promoted as fresh cache', async () => {
  // Case A: stale backend payload (res.stale === true)
  const stalePairs = [{ symbol: 'XAUUSD', price: 2500, category: 'metal' }];
  const envStale = createForexSandbox({
    apiFetch: async () => ({ status: 'success', data: stalePairs, stale: true }),
  });
  await envStale.sb.loadForexData(false);
  assert.deepEqual(envStale.sb.getForexPairs(), stalePairs);
  assert.equal(envStale.sb.getForexStatus(), 'warn');
  assert.equal(envStale.memCache.has('forex'), false, 'stale data must not populate fresh 120s Cache');
  assert.equal(envStale.lsWrites.length, 0, 'stale data must not refresh localStorage timestamp');

  // Case B: rejected/unauthenticated error
  const prior = [{ symbol: 'EURUSD', price: 1.09, category: 'major' }];
  const envErr = createForexSandbox({
    initialForex: prior,
    apiFetch: async () => { throw new Error('HTTP 401'); },
  });
  await envErr.sb.loadForexData(false);
  assert.deepEqual(envErr.sb.getForexPairs(), prior);
  assert.equal(envErr.sb.getForexStatus(), 'offline');
  assert.equal(envErr.memCache.has('forex'), false);
  assert.equal(envErr.lsWrites.length, 0);

  // Case C: non-success JSON (e.g., { status: 'error' }) with empty array
  const envFailJson = createForexSandbox({
    apiFetch: async () => ({ status: 'error', error: 'auth_required', data: [] }),
  });
  await envFailJson.sb.loadForexData(false);
  assert.deepEqual(envFailJson.sb.getForexPairs(), []);
  assert.equal(envFailJson.sb.getForexStatus(), 'error');
  assert.equal(envFailJson.memCache.has('forex'), false);
});

test('B2-FX-04: _authTransitionEpoch one-shot retry integration & bootstrap wiring', async () => {
  assert.match(BOOTSTRAP_IMPL_SRC, /_notifyAuthStateChange\(\);[\s\S]*loadForexData\(false,\s*\{\s*retryAfterAuth:\s*true,\s*authEpoch\s*\}\)/);

  let callCount = 0;
  const fresh = [{ symbol: 'GBPUSD', price: 1.28, category: 'major' }];
  const env = createForexSandbox({
    initialEpoch: 1,
    apiFetch: async () => {
      callCount++;
      if (callCount === 1) throw new Error('401 pre-auth');
      return { status: 'success', data: fresh };
    },
  });

  // Initial unauthenticated cold-start attempt fails
  await env.sb.loadForexData(false);
  assert.equal(callCount, 1);
  assert.equal(env.memCache.has('forex'), false);

  // Bootstrap bumps epoch=2 and calls retryAfterAuth twice -> only ONE network retry runs
  env.sb.setEpoch(2);
  await Promise.all([
    env.sb.loadForexData(false, { retryAfterAuth: true, authEpoch: 2 }),
    env.sb.loadForexData(false, { retryAfterAuth: true, authEpoch: 2 }),
  ]);
  assert.equal(callCount, 2, 'retryAfterAuth must execute once per epoch');
  assert.deepEqual(env.sb.getForexPairs(), fresh);
  assert.equal(env.memCache.has('forex'), true);

  // Epoch=3 with verified fresh cache skips unnecessary network request
  env.sb.setEpoch(3);
  await env.sb.loadForexData(false, { retryAfterAuth: true, authEpoch: 3 });
  assert.equal(callCount, 2, 'fresh verified cache skips redundant auth-retry fetch');
});

test('B2-FX-05: concurrent non-forced loadForexData(false) calls coalesce into a single fetch', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const pairs = [{ symbol: 'USDJPY', price: 150.1, category: 'major' }];
  const env = createForexSandbox({
    apiFetch: async () => {
      await gate;
      return { status: 'success', data: pairs };
    },
  });

  const p1 = env.sb.loadForexData(false);
  const p2 = env.sb.loadForexData(false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(env.apiCalls.length, 1, 'concurrent non-forced callers must coalesce');
  release();
  await Promise.all([p1, p2]);
  assert.deepEqual(env.sb.getForexPairs(), pairs);
});

test('B2-FX-06: forced refresh serializes behind an active non-forced request', async () => {
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const pairs1 = [{ symbol: 'EURUSD', price: 1.08, category: 'major' }];
  const pairs2 = [{ symbol: 'EURUSD', price: 1.09, category: 'major' }];

  const env = createForexSandbox({
    apiFetch: async (_url, n) => {
      order.push(`start-${n}`);
      if (n === 1) {
        await firstGate;
        order.push(`end-${n}`);
        return { status: 'success', data: pairs1 };
      }
      order.push(`end-${n}`);
      return { status: 'success', data: pairs2 };
    },
  });

  const nonForceP = env.sb.loadForexData(false);
  await new Promise((r) => setTimeout(r, 0));
  const forceP1 = env.sb.loadForexData(true);
  const forceP2 = env.sb.loadForexData(true);
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(env.apiCalls.length, 1, 'forced refresh must wait while non-forced is active');
  releaseFirst();
  await Promise.all([nonForceP, forceP1, forceP2]);

  assert.equal(env.apiCalls.length, 2, 'serialized forced refresh runs once after active non-forced completes');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.deepEqual(env.sb.getForexPairs(), pairs2);
});

test('B2-FX-07: loading skeleton, error/guest/retry UI states & tab status isolation', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const env = createForexSandbox({
    userId: '12345',
    initialMarketTab: 'forex',
    apiFetch: async () => {
      await gate;
      return { status: 'error', data: [] };
    },
  });

  const p = env.sb.loadForexData(false);
  assert.ok(env.listEl.innerHTML.includes('market-skeleton'), 'loading state renders skeleton while active');
  release();
  await p;
  assert.ok(env.listEl.innerHTML.includes('market-error-retry'), 'non-guest error state renders retry button');
  assert.ok(env.listEl.innerHTML.includes('loadForexData(true)'), 'retry button forces refresh');

  // Guest user shows auth prompt rather than retry error
  env.sb.setUserId('guest_1');
  env.sb.renderMarket();
  assert.ok(env.listEl.innerHTML.includes('forex_auth_title'));

  // Crypto status while on forex tab is saved, not overwriting forex banner; restores on switchMainTab
  const envTab = createForexSandbox({
    initialMarketTab: 'forex',
    initialMainTab: 'forex',
    initialForex: [{ symbol: 'EURUSD', price: 1.1, category: 'major' }],
    initialStatus: 'offline',
    warmCache: [{ symbol: 'EURUSD', price: 1.1, category: 'major' }],
  });
  envTab.sb.renderMarket();
  assert.equal(envTab.statusEl.textContent, 'market_status_offline');
  envTab.sb.setMarketDataStatus('info', 'crypto');
  assert.equal(envTab.statusEl.textContent, 'market_status_offline', 'crypto status must not clobber forex tab');
  envTab.sb.switchMainTab('crypto', { classList: { add: () => {} }, setAttribute: () => {} });
  assert.equal(envTab.statusEl.textContent, 'market_status_fallback', 'crypto status restored on switching back');
  await new Promise((r) => setTimeout(r, 150));
});

// ════════════════════════════════════════════════════════════════════════════
// B. Chart & TradingView Reliability Tests (B2-CH-01 .. B2-CH-06)
// ════════════════════════════════════════════════════════════════════════════

function createChartSandbox(opts = {}) {
  const storage = new Map();
  if (opts.seedLsChart) {
    storage.set('tv_symbol_cache_v2', JSON.stringify(opts.seedLsChart));
  }
  const memCache = new Map();
  const appendedScripts = [];
  const widgetCalls = [];
  const destroyedWidgets = [];
  const activeAlertRenders = [];
  const loadForexCalls = [];

  const createEl = (tag) => {
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      type: '',
      className: '',
      textContent: '',
      innerText: '',
      children: [],
      listeners: {},
      style: {},
      dataset: {},
      parentNode: null,
      attrs: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
      },
      insertBefore(node, ref) {
        node.parentNode = el;
        const idx = el.children.indexOf(ref);
        if (idx === -1) el.children.push(node);
        else el.children.splice(idx, 0, node);
        return node;
      },
      setAttribute(k, v) { el.attrs[k] = v; },
      removeAttribute(k) { delete el.attrs[k]; },
      appendChild(child) { child.parentNode = el; el.children.push(child); return child; },
      removeChild(child) {
        el.children = el.children.filter((c) => c !== child);
        child.parentNode = null;
      },
      remove() { if (el.parentNode) el.parentNode.removeChild(el); },
      addEventListener(evt, fn) { (el.listeners[evt] ||= []).push(fn); },
      removeEventListener(evt, fn) {
        if (el.listeners[evt]) el.listeners[evt] = el.listeners[evt].filter((f) => f !== fn);
      },
      querySelector(sel) {
        if (sel === '.cd-chart-status') return statusHolder;
        return null;
      },
      querySelectorAll: () => [],
    };
    return el;
  };

  let statusHolder = createEl('div');
  const modal = createEl('div');
  const chartParent = createEl('div');
  const chartContainer = createEl('div');
  chartParent.appendChild(chartContainer);
  Object.defineProperty(chartContainer, 'innerHTML', {
    get() { return chartContainer._html || ''; },
    set(val) {
      chartContainer._html = val;
      if (val && val.includes('cd-chart-status')) {
        statusHolder = createEl('div');
        statusHolder.className = 'cd-chart-status';
        chartContainer.children = [statusHolder];
      } else {
        chartContainer.children = [];
      }
    },
  });

  const head = {
    children: [],
    appendChild(s) {
      s.parentNode = head;
      head.children.push(s);
      appendedScripts.push(s);
      if (opts.onScriptAppend) opts.onScriptAppend(s, head);
    },
    removeChild(s) {
      head.children = head.children.filter((c) => c !== s);
      s.parentNode = null;
    },
  };

  const titleEl = createEl('div');
  const priceEl = createEl('div');
  const changeEl = createEl('div');
  const rankEl = createEl('div');
  const statsEl = createEl('div');
  const alertPriceEl = createEl('div');
  const iconEl = createEl('img');
  const alertCardEl = createEl('div');
  const win = {
    TradingView: opts.initialTradingView || undefined,
  };

  const wrapper = [
    'let _detailLoadToken = 0;',
    'let _tvJsLoadPromise = null;',
    'let currentTvWidget = null;',
    'let currentTvChartInfo = null;',
    'let currentTvInterval = "D";',
    'let _currentDetailSymbol = "";',
    'let allForexPairs = __g.initialForex || [];',
    'let allCoins = __g.initialCoins || [];',
    'let watchlist = [];',
    'let currentLang = "en";',
    `const API_BASE = ${JSON.stringify(opts.apiBase !== undefined ? opts.apiBase : 'https://api.test')};`,
    'const CHART_SYMBOL_LS_KEY = "tv_symbol_cache_v2";',
    'const CHART_SYMBOL_LS_TTL = 6 * 60 * 60 * 1000;',
    'const window = __g.win;',
    'const document = __g.document;',
    'const localStorage = __g.localStorage;',
    'const Cache = __g.Cache;',
    'const apiFetch = __g.apiFetch;',
    'const fetch = __g.fetch;',
    'const console = { log: () => {}, warn: () => {}, error: () => {} };',
    'const t = (k) => k;',
    'const setText = (id, txt) => { const e = document.getElementById(id); if (e) e.textContent = txt; };',
    'const setAlertInputUnit = () => {};',
    'const getAlertUnitLabel = () => "USD";',
    'const updateDetailWatchBtn = () => {};',
    'const updateTvTimeframeUI = () => {};',
    'const renderActiveAlerts = (sym) => { __g.activeAlertRenders.push(sym); };',
    'const parseBtcPairSymbol = () => null;',
    'const formatLargeNumber = (n) => String(n);',
    'const fetchAlertBasisPrice = () => {};',
    'const showChartSkeleton = () => { const c = document.getElementById("detail-chart"); if (c) c.innerHTML = "<div class=cd-chart-skeleton></div>"; };',
    'const loadForexData = (...a) => __g.loadForexData(...a);',
    // Mirror TradingView constructor global when window.TradingView exists
    'function getTradingView() { return window.TradingView; }',
    PRELOAD_TV_SRC,
    ENSURE_TV_SRC,
    GET_LS_CHART_SRC,
    SET_LS_CHART_SRC,
    RESOLVE_CHART_SRC,
    DESTROY_TV_SRC,
    RESET_DETAIL_SRC,
    SHOW_UNAVAIL_SRC,
    CREATE_WIDGET_SRC.replace(/typeof TradingView !== 'undefined'/g, 'typeof window.TradingView !== "undefined"').replace(/new TradingView\.widget/g, 'new window.TradingView.widget'),
    SWITCH_TF_SRC,
    CLOSE_DETAIL_SRC,
    OPEN_FOREX_DETAIL_SRC.replace(/typeof TradingView !== 'undefined'/g, 'typeof window.TradingView !== "undefined"'),
    'return { preloadTradingViewScript, ensureTradingViewLoaded, getLsChartSymbol, setLsChartSymbol, resolveChartSymbol, destroyTvWidget, resetDetailState, showChartUnavailable, createTradingViewWidget, switchTvTimeframe, closeCoinDetail, openForexDetail, getState: () => ({ token: _detailLoadToken, symbol: _currentDetailSymbol, chartInfo: currentTvChartInfo, tvPromise: _tvJsLoadPromise, allForexPairs }) };',
  ].join('\n');

  const elementsById = {
    'coin-detail-modal': modal,
    'detail-chart': chartContainer,
    'detail-coin-title': titleEl,
    'detail-coin-price': priceEl,
    'detail-coin-change': changeEl,
    'detail-coin-rank': rankEl,
    'detail-stats': statsEl,
    'alert-current-price-value': alertPriceEl,
    'detail-coin-icon': iconEl,
    'active-alerts': createEl('div'),
  };

  const sb = new Function('__g', wrapper)({
    win,
    initialForex: opts.initialForex || [],
    initialCoins: opts.initialCoins || [],
    Cache: {
      get: (k) => (memCache.has(k) ? memCache.get(k) : null),
      set: (k, v) => memCache.set(k, v),
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    document: {
      head,
      createElement: createEl,
      getElementById: (id) => elementsById[id] || null,
      querySelector: (sel) => (sel === '#coin-detail-modal .cd-alert-card' ? alertCardEl : null),
      querySelectorAll: () => [],
    },
    apiFetch: opts.apiFetch || (async () => ({ found: false })),
    fetch: opts.fetch || (async () => ({ ok: true, json: async () => ({ data: [] }) })),
    loadForexData: async (force) => {
      loadForexCalls.push(force);
      if (opts.onLoadForex) {
        const loaded = await opts.onLoadForex();
        if (Array.isArray(loaded)) sb.getState().allForexPairs.push(...loaded);
      }
    },
    activeAlertRenders,
  });

  if (opts.enableWidgetSpy) {
    win.TradingView = {
      widget: function (cfg) {
        widgetCalls.push(cfg);
        return { remove: () => destroyedWidgets.push(cfg.symbol) };
      },
    };
  }

  return {
    sb,
    win,
    head,
    modal,
    chartContainer,
    titleEl,
    priceEl,
    statsEl,
    memCache,
    storage,
    appendedScripts,
    widgetCalls,
    destroyedWidgets,
    activeAlertRenders,
    loadForexCalls,
  };
}

test('B2-CH-01: openForexDetail protects against rapid switching and closeCoinDetail cancellation', async () => {
  let resolveTv;
  const tvGate = new Promise((r) => { resolveTv = r; });
  const pairs = [
    { symbol: 'EURUSD', name: 'EUR/USD', price: 1.0912, change: 0.25, category: 'major', tvSymbol: 'FX:EURUSD' },
    { symbol: 'XAUUSD', name: 'Gold', price: 2650.5, change: -0.4, category: 'metal', tvSymbol: 'OANDA:XAUUSD' },
  ];

  let scriptCall = 0;
  const env = createChartSandbox({
    initialForex: pairs,
    onScriptAppend: (s) => {
      scriptCall++;
      if (scriptCall === 1) {
        tvGate.then(() => {
          env.win.TradingView = {
            widget: function (cfg) {
              env.widgetCalls.push(cfg);
              return { remove: () => env.destroyedWidgets.push(cfg.symbol) };
            },
          };
          s.onload();
        });
      }
    },
  });

  // Tap EURUSD first, then immediately switch to XAUUSD while tv.js is loading
  const pEur = env.sb.openForexDetail('EURUSD');
  const pXau = env.sb.openForexDetail('XAUUSD');

  resolveTv();
  await Promise.all([pEur, pXau]);

  assert.equal(env.sb.getState().symbol, 'XAUUSD');
  assert.equal(env.titleEl.innerText, 'Gold');
  assert.equal(env.widgetCalls.length, 1, 'stale EURUSD open must NOT create a widget');
  assert.equal(env.widgetCalls[0].symbol, 'OANDA:XAUUSD');
  assert.deepEqual(env.activeAlertRenders, ['XAUUSD']);

  // Also test closeCoinDetail cancelling an active in-flight openForexDetail
  let releaseLoad;
  const loadGate = new Promise((r) => { releaseLoad = r; });
  const envClose = createChartSandbox({
    initialForex: [],
    enableWidgetSpy: true,
    onLoadForex: async () => {
      await loadGate;
      return [pairs[0]];
    },
  });
  const pSlow = envClose.sb.openForexDetail('EURUSD');
  envClose.sb.closeCoinDetail();
  releaseLoad();
  await pSlow;
  assert.equal(envClose.widgetCalls.length, 0, 'closeCoinDetail must cancel pending openForexDetail render');
});

test('B2-CH-02: cold-open openForexDetail loads missing forex pairs & offers retry if missing', async () => {
  let attempt = 0;
  const env = createChartSandbox({
    initialForex: [],
    enableWidgetSpy: true,
    onLoadForex: async () => {
      attempt++;
      if (attempt === 1) return []; // first load fails / returns empty
      return [{ symbol: 'EURUSD', name: 'EUR/USD', price: 1.105, change: 0.1, category: 'major', tvSymbol: 'FX:EURUSD' }];
    },
  });

  // First cold open shows modal immediately, fetches missing pairs, fails -> shows retry button
  await env.sb.openForexDetail('EURUSD');
  assert.equal(env.modal.style.display, 'flex');
  assert.equal(env.loadForexCalls.length, 1);
  assert.equal(env.widgetCalls.length, 0);
  const statusNode = env.chartContainer.children[0];
  assert.ok(statusNode && statusNode.children.length === 1, 'unavailable card must include Retry button');
  const retryBtn = statusNode.children[0];
  assert.equal(retryBtn.textContent, 'retry');

  // Clicking retry reloads missing forex data and renders EURUSD TradingView chart
  await retryBtn.listeners.click[0]({ preventDefault: () => {}, stopPropagation: () => {} });
  // Wait a microtask for async openForexDetail retry
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env.loadForexCalls.length, 2);
  assert.equal(env.widgetCalls.length, 1);
  assert.equal(env.widgetCalls[0].symbol, 'FX:EURUSD');
});

test('B2-CH-03: openForexDetail reuses ensureTradingViewLoaded and preserves SC2 invariants', () => {
  assert.match(OPEN_FOREX_DETAIL_SRC, /await ensureTradingViewLoaded\(5000\)/);
  const tvLoads = APP_SRC.match(/https:\/\/s3\.tradingview\.com\/tv\.js/g) || [];
  const scriptCreates = APP_SRC.match(/createElement\('script'\)/g) || [];
  assert.equal(tvLoads.length, 2, 'SC2-01 invariant preserved');
  assert.equal(scriptCreates.length, 3, 'SC2-06 invariant preserved');
});

test('B2-CH-04: TradingView loader enforces bounded timeout, cleans up stalled script & retries cleanly', async () => {
  let appendCount = 0;
  const env = createChartSandbox({
    onScriptAppend: (s) => {
      appendCount++;
      if (appendCount === 1) {
        // First script stalls indefinitely -> hits bounded timeout
        return;
      }
      // Second attempt loads successfully
      env.win.TradingView = { widget: () => ({ remove: () => {} }) };
      setTimeout(() => s.onload && s.onload(), 5);
    },
  });

  const p1 = env.sb.ensureTradingViewLoaded(30);
  const p2 = env.sb.ensureTradingViewLoaded(30);
  assert.equal(p1, p2, 'in-flight TradingView load must coalesce onto single script element');
  assert.equal(appendCount, 1);

  await assert.rejects(p1, /timeout/i);
  assert.equal(env.head.children.length, 0, 'stalled script tag must be removed from head');
  assert.equal(env.sb.getState().tvPromise, null, '_tvJsLoadPromise must reset after failure/timeout');

  // Subsequent retry creates a fresh script and resolves cleanly
  await env.sb.ensureTradingViewLoaded(200);
  assert.equal(appendCount, 2);
  assert.ok(env.win.TradingView);
});

test('B2-CH-05: resolveChartSymbol never poisons Cache or tv_symbol_cache_v2 on transient failures', async () => {
  let backendAttempt = 0;
  const env = createChartSandbox({
    apiFetch: async () => {
      backendAttempt++;
      if (backendAttempt === 1) throw new Error('503 temporary backend error');
      return { found: true, tv_symbol: 'BINANCE:SOLUSDT', exchange: 'binance' };
    },
    fetch: async () => {
      throw new Error('scanner timeout');
    },
  });

  // First attempt suffers transient backend + scanner failure
  const transientRes = await env.sb.resolveChartSymbol('SOL');
  assert.equal(transientRes.found, false);
  assert.equal(transientRes.transient, true);
  assert.equal(env.memCache.has('chart_SOL'), false, 'transient failure must NOT populate Cache');
  assert.equal(env.storage.has('tv_symbol_cache_v2'), false, 'transient failure must NOT populate 6h LS');

  // Confirmed backend negative also must NOT pollute 6h localStorage
  const envNeg = createChartSandbox({
    apiFetch: async () => ({ found: false, symbol: 'NOCHART', exchange: null, tv_symbol: null }),
  });
  const negRes = await envNeg.sb.resolveChartSymbol('NOCHART');
  assert.equal(negRes.found, false);
  assert.equal(envNeg.memCache.has('chart_NOCHART'), true);
  assert.equal(envNeg.storage.has('tv_symbol_cache_v2'), false, 'negative lookup must NOT persist to 6h LS');

  // Retry succeeds on recovered backend and caches into Cache + tv_symbol_cache_v2
  const okRes = await env.sb.resolveChartSymbol('SOL');
  assert.equal(okRes.found, true);
  assert.equal(okRes.tv_symbol, 'BINANCE:SOLUSDT');
  assert.equal(env.memCache.has('chart_SOL'), true);
  const lsRaw = JSON.parse(env.storage.get('tv_symbol_cache_v2'));
  assert.equal(lsRaw.SOL.data.tv_symbol, 'BINANCE:SOLUSDT');

  // Pre-existing negative LS entry is evicted and ignored
  const envStaleLs = createChartSandbox({
    seedLsChart: { BAD: { data: { found: false, tv_symbol: null }, ts: Date.now() } },
  });
  assert.equal(envStaleLs.sb.getLsChartSymbol('BAD'), null);
});

test('B2-CH-06: createTradingViewWidget widget error renders retry button cleanly & resets on detail close', () => {
  const env = createChartSandbox({});
  let retried = 0;
  env.win.TradingView = {
    widget: () => { throw new Error('widget init error'); },
  };
  env.sb.createTradingViewWidget({ found: true, tv_symbol: 'BINANCE:BTCUSDT', exchange: 'binance' }, () => { retried++; });
  assert.ok(env.chartContainer.innerHTML.includes('chart_unavailable_title'));
  const btn = env.chartContainer.children[0].children[0];
  assert.equal(btn.type, 'button');
  assert.equal(btn.textContent, 'retry');
  btn.listeners.click[0]({ preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(retried, 1);

  // switchTvTimeframe preserves retry callback on subsequent failure, resetDetailState clears it
  env.sb.switchTvTimeframe('15', null);
  const btnAfterTf = env.chartContainer.children[0].children[0];
  btnAfterTf.listeners.click[0]({ preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(retried, 2);

  env.sb.resetDetailState();
  env.sb.createTradingViewWidget(null);
  assert.equal(env.chartContainer.children[0].children.length, 0, 'resetDetailState must clear old retry callback');
});
