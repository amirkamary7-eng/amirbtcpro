/**
 * P3-H.33-B3b — News Reliability Behavioral Regression Suite
 *
 * Covers:
 *  1. Target A: Stale localStorage (news_cache) hygiene — never suppresses live fetch,
 *     never marks tabLoaded.news=true on failed/stale fetch, never refreshes
 *     news_cache.ts on cache hits, stale payloads, or errors.
 *  2. Target B: Cold-start Telegram auth readiness via ensureTelegramAuthReady(2500),
 *     timeout/rejection handling (no unauthenticated fetch or 8000ms wait), empty-cache
 *     cold-start UX (never stuck indefinitely on skeleton), force=true during pending
 *     auth, and bounded one-shot retry using _authTransitionEpoch (no loops).
 *  3. Target C: Request coalescing (concurrent non-forced calls, non-forced while forced),
 *     forced-refresh serialization behind active non-forced loads, microtask
 *     interleaving, slot cleanup on error, and append pagination + _newsLoadGen.
 *  4. Target D: Search result click accuracy via openNewsSearchResult(searchIdx) when
 *     searching from Dashboard, filtered tabs, or after switchTab re-render.
 *
 * Run: node --test tests/p3h33-b3b-news-reliability-test.cjs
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const LOAD_NEWS_SRC = extractFn(APP_SRC, 'loadNews');
const LOAD_MORE_NEWS_SRC = extractFn(APP_SRC, 'loadMoreNews');
const LOAD_IMPORTANT_NEWS_SRC = extractFn(APP_SRC, 'loadImportantNews');
const ON_NEWS_SEARCH_INPUT_SRC = extractFn(APP_SRC, 'onNewsSearchInput');
const OPEN_NEWS_SEARCH_RESULT_SRC = extractFn(APP_SRC, 'openNewsSearchResult');
const BOOTSTRAP_IMPL_SRC = extractFn(APP_SRC, '_bootstrapUserImpl');

function sampleApiArticle(overrides = {}) {
  return {
    title: 'Bitcoin rallies above 95k',
    description: 'Full description',
    source: 'CoinDesk',
    source_name: 'CoinDesk',
    image: 'https://cdn.example.com/btc.jpg',
    url: 'https://news.example.com/btc-95k',
    time_ago: '2m ago',
    pub_date: '2026-11-19T08:00:00Z',
    category: 'crypto',
    sentiment: 'bullish',
    summary: 'BTC summary',
    ai_summary: 'Long AI summary text explaining the Bitcoin rally across global spot markets.',
    ai_status: 'completed',
    impact: 'high',
    impact_reason: 'Major market move',
    coins: ['BTC'],
    importance_score: 90,
    importance_tags: ['breaking'],
    published_at: '2026-11-19T08:00:00Z',
    ...overrides,
  };
}

function createNewsSandbox(opts = {}) {
  const memCache = new Map();
  if (opts.warmCache) memCache.set('news', opts.warmCache);

  const storage = new Map();
  if (opts.lsNewsCache) {
    storage.set('news_cache', JSON.stringify(opts.lsNewsCache));
  }

  const lsWrites = [];
  const apiCalls = [];
  const renders = [];
  const importantRenders = [];
  const badgeUpdates = [];
  const modalRefreshes = [];
  const ensureAuthCalls = [];
  const authNotifyCalls = [];
  const waitForApiReadyCalls = [];
  let inTelegram = Boolean(opts.inTelegram);
  let tgAuthReady = opts.tgAuthReady !== undefined ? Boolean(opts.tgAuthReady) : true;
  let activeNewsTab = opts.activeNewsTab || 'all';

  const listEl = opts.noListEl ? null : { innerHTML: opts.initialListHtml || '', dataset: {} };
  const importantEl = opts.noImportantEl ? null : { innerHTML: '' };
  const modalEl = opts.modalOpen
    ? { style: { display: 'flex' } }
    : { style: { display: 'none' } };
  const modalTitleEl = { innerText: opts.modalTitle || '' };

  const wrapper = [
    'let newsCache = __g.initialNewsCache.slice();',
    'let newsPage = __g.initialNewsPage || 1;',
    'let newsHasMore = Boolean(__g.initialHasMore);',
    'let newsTotalCount = 0;',
    'let categoryCounts = { all: 0, crypto: 0, forex: 0 };',
    'let _newsLoadGen = 0;',
    'let _newsAuthFailed = false;',
    'let _newsHydratedFromLs = Boolean(__g.initialLsHydrated);',
    'let _newsFreshLoaded = Boolean(__g.initialFreshLoaded);',
    'let _authTransitionEpoch = __g.initialEpoch || 0;',
    'let tabLoaded = { news: Boolean(__g.initialTabLoadedNews) };',
    'let displayedNews = __g.initialDisplayedNews.slice();',
    'const Cache = __g.Cache;',
    'const localStorage = __g.localStorage;',
    'const document = __g.document;',
    'const window = { scrollY: 0, scrollTo: () => {} };',
    'const requestAnimationFrame = (fn) => fn();',
    'const apiFetch = __g.apiFetch;',
    'const ensureTelegramAuthReady = __g.ensureTelegramAuthReady;',
    'const waitForApiReady = __g.waitForApiReady;',
    'const _notifyAuthStateChange = () => __g.authNotifyCalls.push(true);',
    'const isInTelegram = () => __g.isInTelegram();',
    'const isTelegramAuthReady = () => __g.isTelegramAuthReady();',
    'const sanitizeNewsTitle = (s) => String(s || "").trim();',
    'const updateNewsBadges = () => __g.badgeUpdates.push({ ...categoryCounts });',
    'const renderNews = (tab) => { __g.renders.push({ tab, count: newsCache.length, authFailed: _newsAuthFailed }); const el = document.getElementById("news-list"); if (el && tab !== "calendar" && tab !== "saved") { el.innerHTML = newsCache.length ? ("<div class=\\"ni-card\\">" + newsCache.length + "</div>") : "<div class=\\"ni-empty\\">news_empty</div>"; } };',
    'const renderImportantNewsFromCache = () => __g.importantRenders.push({ via: "fromCache", count: newsCache.length });',
    'const _renderImportantNewsInto = (el) => { __g.importantRenders.push({ via: "into", count: newsCache.length }); el.innerHTML = "rendered:" + newsCache.length; };',
    'const openNewsModalWith = (art) => __g.modalRefreshes.push(art);',
    'const t = (k) => k;',
    'const console = { log: () => {}, warn: () => {}, error: () => {} };',
    LOAD_NEWS_SRC,
    LOAD_MORE_NEWS_SRC,
    LOAD_IMPORTANT_NEWS_SRC,
    `return {
      loadNews,
      loadMoreNews,
      loadImportantNews,
      getNewsCache: () => newsCache,
      getNewsPage: () => newsPage,
      getNewsHasMore: () => newsHasMore,
      getTabLoaded: () => tabLoaded,
      getLsHydrated: () => _newsHydratedFromLs,
      getFreshLoaded: () => _newsFreshLoaded,
      getAuthFailed: () => _newsAuthFailed,
      getLoadGen: () => _newsLoadGen,
      setEpoch: (v) => { _authTransitionEpoch = v; },
    };`,
  ].join('\n');

  const apiFetchImpl = opts.apiFetch || (async () => ({
    status: 'success',
    data: [sampleApiArticle()],
    pagination: { hasMore: false, total: 1 },
  }));

  const sb = new Function('__g', wrapper)({
    initialNewsCache: opts.initialNewsCache || [],
    initialNewsPage: opts.initialNewsPage || 1,
    initialHasMore: opts.initialHasMore || false,
    initialLsHydrated: Boolean(opts.initialLsHydrated),
    initialFreshLoaded: Boolean(opts.initialFreshLoaded),
    initialEpoch: opts.initialEpoch || 0,
    initialTabLoadedNews: Boolean(opts.initialTabLoadedNews),
    initialDisplayedNews: opts.initialDisplayedNews || [],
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
        if (id === 'news-list') return listEl;
        if (id === 'important-news') return importantEl;
        if (id === 'news-modal') return modalEl;
        if (id === 'news-modal-title') return modalTitleEl;
        return null;
      },
      querySelector: (sel) => {
        if (sel === '.ni-tab.active') return { dataset: { news: activeNewsTab } };
        return null;
      },
    },
    apiFetch: async (url) => {
      apiCalls.push(url);
      if (opts.simulateApiFetchWait) {
        waitForApiReadyCalls.push(8000);
      }
      return await apiFetchImpl(url, apiCalls.length);
    },
    ensureTelegramAuthReady: opts.ensureTelegramAuthReady
      ? async (ms) => {
          ensureAuthCalls.push(ms);
          return await opts.ensureTelegramAuthReady(ms);
        }
      : async (ms) => {
          ensureAuthCalls.push(ms);
          return tgAuthReady;
        },
    waitForApiReady: async (ms) => {
      waitForApiReadyCalls.push(ms);
    },
    authNotifyCalls,
    isInTelegram: () => inTelegram,
    isTelegramAuthReady: () => tgAuthReady,
    renders,
    importantRenders,
    badgeUpdates,
    modalRefreshes,
  });

  return {
    sb,
    memCache,
    storage,
    lsWrites,
    apiCalls,
    renders,
    importantRenders,
    badgeUpdates,
    modalRefreshes,
    ensureAuthCalls,
    authNotifyCalls,
    waitForApiReadyCalls,
    listEl,
    importantEl,
    setTelegramState: (inTg, ready) => {
      inTelegram = inTg;
      tgAuthReady = ready;
    },
    setActiveNewsTab: (tab) => {
      activeNewsTab = tab;
    },
  };
}

function createSearchSandbox(opts = {}) {
  const resultsEl = { innerHTML: '' };
  const closeCalls = [];
  const switchTabCalls = [];
  const openModalIdxCalls = [];
  const openModalWithCalls = [];
  const missionEvents = [];
  const scheduledTimers = [];

  const wrapper = [
    'let newsCache = __g.newsCache;',
    'let displayedNews = __g.displayedNews;',
    'let calendarEvents = __g.calendarEvents;',
    'let _niCurrentSearchQuery = "";',
    'let _niSearchNewsResults = [];',
    'const NEWS_FALLBACK_IMG = "fallback.svg";',
    'const NI_ICONS = { searchEmpty: "" };',
    'const document = { getElementById: (id) => id === "ni-search-results" ? __g.resultsEl : null };',
    'const window = { MissionBus: { fire: (ev, target) => __g.missionEvents.push({ ev, target }) } };',
    'const t = (k) => k;',
    'const escapeHtml = (s) => String(s || "");',
    'const niBadgeHtml = (s) => String(s || "");',
    'const formatCalendarTime = () => ({ time: "12:00" });',
    'const closeNewsSearch = () => __g.closeCalls.push(true);',
    'const switchTab = (tab) => { __g.switchTabCalls.push(tab); if (__g.onSwitchTab) __g.onSwitchTab(tab, (next) => { displayedNews = next; }, (next) => { newsCache = next; }); };',
    'const openNewsModal = (idx) => __g.openModalIdxCalls.push({ idx, article: displayedNews[idx] });',
    'const openNewsModalWith = (art) => __g.openModalWithCalls.push(art);',
    'const setTimeout = (fn, delay) => { __g.scheduledTimers.push({ fn, delay }); return __g.scheduledTimers.length; };',
    ON_NEWS_SEARCH_INPUT_SRC,
    OPEN_NEWS_SEARCH_RESULT_SRC,
    'return { onNewsSearchInput, openNewsSearchResult, getSearchResults: () => _niSearchNewsResults };',
  ].join('\n');

  const sb = new Function('__g', wrapper)({
    newsCache: opts.newsCache || [],
    displayedNews: opts.displayedNews || [],
    calendarEvents: opts.calendarEvents || [],
    resultsEl,
    closeCalls,
    switchTabCalls,
    openModalIdxCalls,
    openModalWithCalls,
    missionEvents,
    scheduledTimers,
    onSwitchTab: opts.onSwitchTab || null,
  });

  return {
    sb,
    resultsEl,
    closeCalls,
    switchTabCalls,
    openModalIdxCalls,
    openModalWithCalls,
    missionEvents,
    flushTimers: () => {
      while (scheduledTimers.length) {
        const { fn } = scheduledTimers.shift();
        fn();
      }
    },
  };
}

// ============================================================================
// 1. Target A — Stale localStorage (news_cache) Hygiene (B3B-LS-01 .. B3B-LS-04)
// ============================================================================

test('B3B-LS-01: localStorage news_cache hydration marks LS-hydrated and never suppresses live fetch', async () => {
  const hydrateIdx = APP_SRC.indexOf("const newsCacheStr = localStorage.getItem('news_cache');");
  assert.ok(hydrateIdx !== -1, 'DOMContentLoaded news_cache hydration block must exist');
  const hydrateBlock = APP_SRC.slice(hydrateIdx, hydrateIdx + 650);
  assert.match(hydrateBlock, /_newsHydratedFromLs\s*=\s*true;/);
  assert.match(hydrateBlock, /_newsFreshLoaded\s*=\s*false;/);

  const staleLsArticle = sampleApiArticle({ title: 'Stale LS Headline', url: 'https://news.example.com/old' });
  const liveArticle = sampleApiArticle({ title: 'Live Fresh Headline', url: 'https://news.example.com/fresh' });

  const env = createNewsSandbox({
    initialNewsCache: [staleLsArticle],
    initialLsHydrated: true,
    initialFreshLoaded: false,
    warmCache: [staleLsArticle], // even if memory cache exists while LS-hydrated, live fetch must still run
    lsNewsCache: { data: [staleLsArticle], ts: 1000 },
    apiFetch: async () => ({
      status: 'success',
      data: [liveArticle],
      pagination: { hasMore: false, total: 1 },
    }),
  });

  await env.sb.loadNews(false);

  assert.equal(env.apiCalls.length, 1, 'live /api/farsi-news must be called despite LS hydration');
  assert.equal(env.sb.getNewsCache()[0].title, 'Live Fresh Headline');
  assert.equal(env.sb.getLsHydrated(), false);
  assert.equal(env.sb.getFreshLoaded(), true);
  assert.equal(env.sb.getTabLoaded().news, true);
  assert.equal(env.lsWrites.length, 1, 'fresh live response persists updated news_cache');
  assert.equal(env.lsWrites[0].parsed.data[0].title, 'Live Fresh Headline');
});

test('B3B-LS-02: failed/401 fetch after LS hydration never marks tabLoaded.news=true or refreshes news_cache.ts', async () => {
  const staleLsArticle = sampleApiArticle({ title: 'Old LS Article', url: 'https://news.example.com/old-ls' });

  const env = createNewsSandbox({
    initialNewsCache: [staleLsArticle],
    initialLsHydrated: true,
    initialFreshLoaded: false,
    lsNewsCache: { data: [staleLsArticle], ts: 12345 },
    apiFetch: async () => {
      throw Object.assign(new Error('HTTP 401'), { status: 401 });
    },
  });

  await env.sb.loadImportantNews();

  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.sb.getNewsCache()[0].title, 'Old LS Article', 'preserves hydrated fallback visually');
  assert.equal(env.sb.getAuthFailed(), true, '401 sets _newsAuthFailed');
  assert.equal(env.sb.getLsHydrated(), true, 'remains marked as LS-hydrated');
  assert.equal(env.sb.getFreshLoaded(), false, 'must NOT claim fresh load succeeded');
  assert.equal(env.sb.getTabLoaded().news, false, 'tabLoaded.news must remain false so News tab retries');
  assert.equal(env.memCache.has('news'), false, 'failed fetch must NOT populate fresh 120s Cache');
  assert.equal(env.lsWrites.length, 0, 'failed fetch must NOT refresh localStorage news_cache.ts');
  assert.equal(JSON.parse(env.storage.get('news_cache')).ts, 12345);
});

test('B3B-LS-03: stale backend payload (stale:true) renders resiliently but is never promoted to fresh Cache/LS', async () => {
  const staleBackendArticle = sampleApiArticle({ title: 'Stale Backend News' });
  const env = createNewsSandbox({
    initialLsHydrated: true,
    lsNewsCache: { data: [], ts: 2000 },
    apiFetch: async () => ({
      status: 'success',
      stale: true,
      data: [staleBackendArticle],
      pagination: { hasMore: false, total: 1 },
    }),
  });

  await env.sb.loadImportantNews();

  assert.equal(env.sb.getNewsCache()[0].title, 'Stale Backend News');
  assert.equal(env.sb.getLsHydrated(), false);
  assert.equal(env.sb.getFreshLoaded(), false, 'stale backend response must not mark _newsFreshLoaded');
  assert.equal(env.sb.getTabLoaded().news, false, 'stale backend response must not lock tabLoaded.news=true');
  assert.equal(env.memCache.has('news'), false, 'stale backend response must not populate fresh 120s Cache');
  assert.equal(env.lsWrites.length, 0, 'stale backend response must not write localStorage news_cache');
});

test('B3B-LS-04: verified memory Cache hit avoids redundant loadNews(true) and never refreshes news_cache.ts', async () => {
  const cachedArticle = sampleApiArticle({ title: 'Verified Cached News' });
  const env = createNewsSandbox({
    warmCache: [cachedArticle],
    initialLsHydrated: false,
    initialFreshLoaded: true,
    lsNewsCache: { data: [cachedArticle], ts: 5000 },
  });

  await env.sb.loadNews(false);

  assert.equal(env.apiCalls.length, 0, 'verified cache hit must not fire duplicate background loadNews(true)');
  assert.equal(env.sb.getNewsCache()[0].title, 'Verified Cached News');
  assert.equal(env.sb.getTabLoaded().news, true);
  assert.equal(env.lsWrites.length, 0, 'cache hit must NOT refresh localStorage news_cache.ts');
  assert.equal(JSON.parse(env.storage.get('news_cache')).ts, 5000);
});

// ============================================================================
// 2. Target B — Telegram Auth Readiness & _authTransitionEpoch Retry
// ============================================================================

test('B3B-AUTH-01: cold start inside Telegram waits via ensureTelegramAuthReady(2500), skips unauth fetch/8000ms wait on timeout, and recovers once via _authTransitionEpoch', async () => {
  // Case A: Auth arrives within 2500ms -> proceeds to /api/farsi-news and notifies auth state
  const order = [];
  const gate = deferred();

  const envReady = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    ensureTelegramAuthReady: async (ms) => {
      order.push(`ensure:${ms}`);
      await gate.promise;
      envReady.setTelegramState(true, true);
      order.push('auth-ready');
      return true;
    },
    apiFetch: async () => {
      order.push('apiFetch');
      return { status: 'success', data: [sampleApiArticle({ title: 'Auth Ready News' })] };
    },
  });

  const p = envReady.sb.loadNews(false);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(envReady.apiCalls.length, 0, 'must wait for ensureTelegramAuthReady(2500) before firing /api/farsi-news');
  assert.deepEqual(envReady.ensureAuthCalls, [2500]);
  assert.equal(envReady.waitForApiReadyCalls.length, 0, 'must not call waitForApiReady(8000) directly');

  gate.resolve();
  await p;

  assert.deepEqual(order, ['ensure:2500', 'auth-ready', 'apiFetch']);
  assert.equal(envReady.authNotifyCalls.length, 1);
  assert.equal(envReady.sb.getNewsCache()[0].title, 'Auth Ready News');
  assert.equal(envReady.sb.getFreshLoaded(), true);

  // Case B: Auth times out at 2500ms (returns false) -> NO unauthenticated fetch & NO 8000ms apiFetch wait,
  // hydrated LS fallback preserved without promoting fresh cache/tabLoaded, then
  // single bounded _authTransitionEpoch retry succeeds when auth arrives (no loop).
  const staleLs = sampleApiArticle({ title: 'Hydrated Fallback' });
  const envTimeout = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    simulateApiFetchWait: true,
    initialNewsCache: [staleLs],
    initialLsHydrated: true,
    initialFreshLoaded: false,
    lsNewsCache: { data: [staleLs], ts: 7777 },
    ensureTelegramAuthReady: async () => false,
    apiFetch: async () => ({
      status: 'success',
      data: [sampleApiArticle({ title: 'Recovered After Auth Epoch' })],
    }),
  });

  await envTimeout.sb.loadNews(false);
  assert.deepEqual(envTimeout.ensureAuthCalls, [2500]);
  assert.equal(envTimeout.apiCalls.length, 0, 'must not fire unauthenticated fetch when ensureTelegramAuthReady(2500) returns false');
  assert.equal(envTimeout.waitForApiReadyCalls.length, 0, 'must not fall through into apiFetch 8000ms wait');
  assert.equal(envTimeout.sb.getLsHydrated(), true);
  assert.equal(envTimeout.sb.getFreshLoaded(), false);
  assert.equal(envTimeout.sb.getTabLoaded().news, false);
  assert.equal(envTimeout.lsWrites.length, 0);

  // Auth now becomes ready and bootstrap fires bounded retry for epoch 1 (even if called twice)
  envTimeout.setTelegramState(true, true);
  envTimeout.sb.setEpoch(1);
  await Promise.all([
    envTimeout.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 }),
    envTimeout.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 }),
  ]);
  assert.equal(envTimeout.apiCalls.length, 1, 'exactly 1 authenticated retry runs for epoch 1');
  assert.equal(envTimeout.sb.getNewsCache()[0].title, 'Recovered After Auth Epoch');
  assert.equal(envTimeout.sb.getFreshLoaded(), true);
  assert.equal(envTimeout.sb.getTabLoaded().news, true);

  // Repeat retry on same epoch -> zero extra calls (loop prevention)
  await envTimeout.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(envTimeout.apiCalls.length, 1);
});

test('B3B-AUTH-02: unauthenticated in-flight 401 followed by bootstrap retryAfterAuth runs exactly 1 authenticated retry', async () => {
  const d1 = deferred();
  let calls = 0;

  const env = createNewsSandbox({
    initialEpoch: 1,
    apiFetch: async () => {
      calls++;
      if (calls === 1) return d1.promise;
      return {
        status: 'success',
        data: [sampleApiArticle({ title: 'Post-Auth News' })],
        pagination: { hasMore: false, total: 1 },
      };
    },
  });

  const pInit = env.sb.loadNews(false);
  const pRetry = env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(calls, 1, 'retry must wait for active in-flight call before launching retry');

  d1.reject(Object.assign(new Error('HTTP 401'), { status: 401 }));
  await Promise.all([pInit, pRetry]);

  assert.equal(calls, 2, 'exactly 1 authenticated retry executed');
  assert.equal(env.sb.getAuthFailed(), false, 'auth failure flag cleared after retry success');
  assert.equal(env.sb.getNewsCache()[0].title, 'Post-Auth News');
  assert.equal(env.sb.getFreshLoaded(), true);
  assert.equal(env.sb.getTabLoaded().news, true);
  assert.equal(env.memCache.has('news'), true);
  assert.equal(env.lsWrites.length, 1);
  assert.ok(env.importantRenders.some((r) => r.via === 'fromCache' && r.count === 1));
});

test('B3B-AUTH-03: duplicate retryAfterAuth calls coalesce, same-epoch repeats are bounded, normal callers remain allowed', async () => {
  const d1 = deferred();
  let calls = 0;

  const env = createNewsSandbox({
    initialEpoch: 2,
    apiFetch: async () => {
      calls++;
      if (calls === 1) return d1.promise;
      if (calls === 2) throw new Error('HTTP 500');
      return { status: 'success', data: [sampleApiArticle({ title: 'Recovered Later' })] };
    },
  });

  const pInit = env.sb.loadNews(false);
  const pR1 = env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 2 });
  const pR2 = env.sb.loadNews(false, { retryAfterAuth: true, authEpoch: 2 }); // 2-arg options overload
  d1.reject(Object.assign(new Error('HTTP 401'), { status: 401 }));
  await Promise.all([pInit, pR1, pR2]);
  assert.equal(calls, 2, 'duplicate retries for same epoch coalesce into 1 retry');

  // Repeat retry for same epoch -> bounded (no storm)
  await env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 2 });
  assert.equal(calls, 2, 'same-epoch retry repeat must not fire another fetch');

  // Normal caller (tab visit / poll) is never blocked by auth-retry budget
  await env.sb.loadNews(false);
  assert.equal(calls, 3);
  assert.equal(env.sb.getNewsCache()[0].title, 'Recovered Later');
});

test('B3B-AUTH-04: verified fresh load skips redundant retryAfterAuth calls (zero extra fetches)', async () => {
  const d1 = deferred();
  let calls = 0;
  const env = createNewsSandbox({
    apiFetch: async () => {
      calls++;
      return d1.promise;
    },
  });

  const pInit = env.sb.loadNews(false);
  const pRetry = env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 });
  d1.resolve({ status: 'success', data: [sampleApiArticle({ title: 'Already Fresh' })] });
  await Promise.all([pInit, pRetry]);

  assert.equal(calls, 1, 'no extra fetch when in-flight request succeeded with fresh data');

  env.sb.setEpoch(2);
  await env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 2 });
  assert.equal(calls, 1, 'verified fresh cache skips redundant retry on later epoch');
});

test('B3B-AUTH-05: bootstrap wiring uses _authTransitionEpoch + non-circular handoff with force=true', async () => {
  assert.match(
    BOOTSTRAP_IMPL_SRC,
    /_notifyAuthStateChange\(\);[\s\S]*loadNews\(false,\s*false,\s*\{\s*retryAfterAuth:\s*true,\s*authEpoch\s*\}\)/
  );
  const postBootIdx = APP_SRC.indexOf('P3-H.33-B3b: Bounded post-bootstrap news auth retry');
  assert.ok(postBootIdx !== -1, 'post-bootstrap news auth retry hook must exist');
  assert.match(
    APP_SRC.slice(postBootIdx, postBootIdx + 350),
    /loadNews\(false,\s*false,\s*\{\s*retryAfterAuth:\s*true,\s*authEpoch\s*\}\)/
  );

  // Non-circular handoff: active false -> retryAfterAuth -> force=true
  const d1 = deferred();
  const d2 = deferred();
  let calls = 0;
  const env = createNewsSandbox({
    apiFetch: async () => {
      calls++;
      return calls === 1 ? d1.promise : d2.promise;
    },
  });

  const pFalse = env.sb.loadNews(false);
  const pRetry = env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 });
  const pForce = env.sb.loadNews(true);

  d1.reject(Object.assign(new Error('HTTP 401'), { status: 401 }));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, 2, 'retryAfterAuth delegates to queuedForcePromise instead of launching a 3rd fetch');
  d2.resolve({ status: 'success', data: [sampleApiArticle({ title: 'Forced Wins' })] });
  await Promise.all([pFalse, pRetry, pForce]);
  assert.equal(calls, 2);
  assert.equal(env.sb.getNewsCache()[0].title, 'Forced Wins');
});

test('B3B-AUTH-06: ensureTelegramAuthReady(2500) rejecting/throwing skips unauth fetch, cleans up slots, clears empty skeleton, and recovers on auth epoch', async () => {
  const env = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    simulateApiFetchWait: true,
    ensureTelegramAuthReady: async () => {
      throw new Error('Telegram WebApp bridge unavailable');
    },
    apiFetch: async () => ({
      status: 'success',
      data: [sampleApiArticle({ title: 'Recovered After Bridge Error' })],
    }),
  });

  await env.sb.loadNews(false);

  assert.deepEqual(env.ensureAuthCalls, [2500], 'must invoke ensureTelegramAuthReady(2500)');
  assert.equal(env.apiCalls.length, 0, 'rejected auth wait must NOT fire unauthenticated apiFetch');
  assert.equal(env.waitForApiReadyCalls.length, 0, 'rejected auth wait must NOT fall through to 8000ms wait');
  assert.equal(env.sb.loadNews._state.activePromise, null, 'activePromise slot must clean up cleanly');
  assert.equal(env.sb.getTabLoaded().news, false);
  assert.equal(env.sb.getFreshLoaded(), false);
  assert.ok(!env.listEl.innerHTML.includes('skeleton-card'), 'empty-cache skeleton must be cleared after auth rejection');
  assert.ok(env.listEl.innerHTML.includes('ni-empty'), 'shows clean empty state instead of stuck skeleton');

  // Auth recovers later -> one-shot epoch retry fetches once and populates live news
  env.setTelegramState(true, true);
  env.sb.setEpoch(1);
  await env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.sb.getNewsCache()[0].title, 'Recovered After Bridge Error');
  assert.equal(env.sb.getFreshLoaded(), true);
  assert.equal(env.sb.getTabLoaded().news, true);

  // Same epoch repeated -> no loop
  await env.sb.loadNews(false, false, { retryAfterAuth: true, authEpoch: 1 });
  assert.equal(env.apiCalls.length, 1);
});

test('B3B-AUTH-07: empty-cache cold-start UX clears skeleton on auth timeout while preserving calendar/saved tabs', async () => {
  // Case A: News "all" tab with empty cache -> skeleton rendered during wait, cleared on timeout (not stuck!)
  const gate = deferred();
  const envEmpty = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    activeNewsTab: 'all',
    ensureTelegramAuthReady: async () => gate.promise,
  });

  const p = envEmpty.sb.loadNews(false);
  assert.ok(envEmpty.listEl.innerHTML.includes('skeleton-hero'), 'initial cold-start renders skeleton while waiting');
  assert.ok(envEmpty.listEl.innerHTML.includes('skeleton-card'));

  gate.resolve(false);
  await p;

  assert.equal(envEmpty.apiCalls.length, 0);
  assert.ok(!envEmpty.listEl.innerHTML.includes('skeleton-hero'), 'skeleton must NOT remain indefinitely after auth timeout');
  assert.ok(!envEmpty.listEl.innerHTML.includes('skeleton-card'));
  assert.ok(envEmpty.listEl.innerHTML.includes('ni-empty'), 'clears skeleton into clean fallback state');
  assert.equal(envEmpty.sb.getTabLoaded().news, false, 'tabLoaded.news stays false for future retry');

  // Case B: User is on Calendar tab -> timeout must NOT overwrite calendar DOM
  const envCal = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    activeNewsTab: 'calendar',
    initialListHtml: '<div class="cal-view">Calendar Content</div>',
    ensureTelegramAuthReady: async () => false,
  });

  await envCal.sb.loadNews(false);
  assert.equal(envCal.listEl.innerHTML, '<div class="cal-view">Calendar Content</div>', 'must not clobber calendar tab');
  assert.equal(envCal.apiCalls.length, 0);
});

test('B3B-AUTH-08: force=true while auth is pending respects ensureTelegramAuthReady(2500) standalone and when serialized', async () => {
  // Case A: Standalone loadNews(true) while auth is pending and times out -> 0 unauth fetches, slots clean
  const envStandalone = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    simulateApiFetchWait: true,
    ensureTelegramAuthReady: async () => false,
    apiFetch: async () => ({
      status: 'success',
      data: [sampleApiArticle({ title: 'Forced After Ready' })],
    }),
  });

  await envStandalone.sb.loadNews(true);
  assert.deepEqual(envStandalone.ensureAuthCalls, [2500]);
  assert.equal(envStandalone.apiCalls.length, 0, 'force=true must not bypass auth gate and fire unauthenticated fetch');
  assert.equal(envStandalone.waitForApiReadyCalls.length, 0);
  assert.equal(envStandalone.sb.loadNews._state.activePromise, null);
  assert.equal(envStandalone.sb.loadNews._state.activeForce, false);
  assert.equal(envStandalone.sb.getTabLoaded().news, false);

  // Later auth becomes ready -> loadNews(true) succeeds cleanly
  envStandalone.setTelegramState(true, true);
  await envStandalone.sb.loadNews(true);
  assert.equal(envStandalone.apiCalls.length, 1);
  assert.equal(envStandalone.sb.getNewsCache()[0].title, 'Forced After Ready');

  // Case B: loadNews(false) waiting on ensureTelegramAuthReady(2500) + concurrent loadNews(true) -> serialized;
  // first call times out while still unauthenticated (0 fetches), then queued force runs and succeeds once auth arrives.
  const gate1 = deferred();
  const gate2 = deferred();
  let waitCall = 0;
  const envQueued = createNewsSandbox({
    inTelegram: true,
    tgAuthReady: false,
    ensureTelegramAuthReady: async () => {
      waitCall++;
      return waitCall === 1 ? gate1.promise : gate2.promise;
    },
    apiFetch: async () => ({
      status: 'success',
      data: [sampleApiArticle({ title: 'Serialized Force After Auth' })],
    }),
  });

  const pNonForce = envQueued.sb.loadNews(false);
  const pForce = envQueued.sb.loadNews(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(envQueued.ensureAuthCalls.length, 1, 'queued force waits behind active non-forced load');
  assert.equal(envQueued.apiCalls.length, 0);

  // First call times out while auth is still false -> 0 fetches, then queued force starts gate2
  gate1.resolve(false);
  await pNonForce;
  assert.equal(envQueued.apiCalls.length, 0, 'timed-out non-forced call must not fire unauthenticated fetch');

  // Auth becomes ready during queued force wait -> single authenticated fetch runs
  envQueued.setTelegramState(true, true);
  gate2.resolve(true);
  await pForce;

  assert.deepEqual(envQueued.ensureAuthCalls, [2500, 2500]);
  assert.equal(envQueued.apiCalls.length, 1, 'serialized forced refresh runs once auth is ready');
  assert.equal(envQueued.sb.getNewsCache()[0].title, 'Serialized Force After Auth');
  assert.equal(envQueued.sb.loadNews._state.activePromise, null);
  assert.equal(envQueued.sb.loadNews._state.queuedForcePromise, null);
});

// ============================================================================
// 3. Target C — Coalescing, Forced-Refresh Serialization & Pagination Guard
// ============================================================================

test('B3B-COALESCE-01: concurrent non-forced loadNews(false) calls coalesce into a single fetch', async () => {
  const gate = deferred();
  const env = createNewsSandbox({
    apiFetch: async () => {
      await gate.promise;
      return { status: 'success', data: [sampleApiArticle({ title: 'Coalesced News' })] };
    },
  });

  const p1 = env.sb.loadNews(false);
  const p2 = env.sb.loadNews(false);
  const p3 = env.sb.loadImportantNews();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(env.apiCalls.length, 1, 'concurrent page-1 non-forced callers must share one fetch');
  gate.resolve();
  await Promise.all([p1, p2, p3]);
  assert.equal(env.sb.getNewsCache()[0].title, 'Coalesced News');
  assert.equal(env.sb.getTabLoaded().news, true);
});

test('B3B-COALESCE-02: forced refresh serializes behind active non-forced load and coalesces interleaved force calls', async () => {
  const order = [];
  const d1 = deferred();
  const d2 = deferred();
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const env = createNewsSandbox({
    apiFetch: async () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const n = calls;
      order.push(`start-${n}`);
      try {
        const res = await (n === 1 ? d1.promise : d2.promise);
        order.push(`end-${n}`);
        return res;
      } finally {
        inFlight--;
      }
    },
  });

  const pNonForce = env.sb.loadNews(false);
  let observedWindow = false;
  const pMicrotaskForce = env.sb.loadNews._state.activePromise.then(() => {
    const st = env.sb.loadNews._state;
    observedWindow = (st.activePromise === null && st.queuedForcePromise !== null);
    return env.sb.loadNews(true);
  });
  const pForce1 = env.sb.loadNews(true);
  const pForce2 = env.sb.loadNews(true);

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 1, 'forced refresh must wait while non-forced is active');

  d1.resolve({ status: 'success', data: [sampleApiArticle({ title: 'First Load' })] });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(observedWindow, true, 'microtask listener observed queuedForcePromise handoff window');
  assert.equal(calls, 2, 'duplicate + microtask-interleaved force=true coalesce into 1 forced refresh');

  d2.resolve({ status: 'success', data: [sampleApiArticle({ title: 'Forced Refresh Result' })] });
  await Promise.all([pNonForce, pForce1, pForce2, pMicrotaskForce]);

  assert.equal(calls, 2);
  assert.equal(maxInFlight, 1, 'non-forced and forced fetches must never overlap');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.equal(env.sb.getNewsCache()[0].title, 'Forced Refresh Result');
});

test('B3B-COALESCE-03: non-forced loadNews(false) arriving during active force=true coalesces onto active forced fetch', async () => {
  const gate = deferred();
  const env = createNewsSandbox({
    apiFetch: async () => {
      await gate.promise;
      return { status: 'success', data: [sampleApiArticle({ title: 'Lang Switched News' })] };
    },
  });

  const pForce = env.sb.loadNews(true);
  const pFollow = env.sb.loadNews(false);
  gate.resolve();
  await Promise.all([pForce, pFollow]);

  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.sb.getNewsCache()[0].title, 'Lang Switched News');
});

test('B3B-COALESCE-04: slot cleanup after error allows subsequent loads to succeed cleanly', async () => {
  let calls = 0;
  const env = createNewsSandbox({
    apiFetch: async () => {
      calls++;
      if (calls === 1) throw new Error('Network timeout');
      return { status: 'success', data: [sampleApiArticle({ title: 'Recovered News' })] };
    },
  });

  await env.sb.loadNews(false);
  assert.equal(env.sb.loadNews._state.activePromise, null);
  assert.equal(env.sb.loadNews._state.queuedForcePromise, null);
  assert.equal(env.sb.loadNews._state.queuedAuthRetryPromise, null);

  await env.sb.loadNews(false);
  assert.equal(calls, 2);
  assert.equal(env.sb.getNewsCache()[0].title, 'Recovered News');
});

test('B3B-COALESCE-05: append pagination coalesces duplicate loadMoreNews and _newsLoadGen blocks stale page-1 overwrite', async () => {
  const page1Gate = deferred();
  const page2Gate = deferred();
  const page1Existing = sampleApiArticle({ title: 'Existing Page 1', url: 'https://news.example.com/p1' });
  const stalePage1 = sampleApiArticle({ title: 'Stale Page 1 Poll', url: 'https://news.example.com/p1-stale' });
  const page2Article = sampleApiArticle({ title: 'Page 2 Article', url: 'https://news.example.com/p2' });

  const env = createNewsSandbox({
    initialNewsCache: [page1Existing],
    initialNewsPage: 1,
    initialHasMore: true,
    apiFetch: async (url) => {
      if (url.includes('page=1')) return page1Gate.promise;
      if (url.includes('page=2')) return page2Gate.promise;
      throw new Error('Unexpected url: ' + url);
    },
  });

  const p1 = env.sb.loadNews(false);
  const pAppend1 = env.sb.loadNews(false, true);
  const pAppend2 = env.sb.loadNews(false, true);

  assert.equal(env.apiCalls.filter((u) => u.includes('page=2')).length, 1, 'concurrent page-2 appends coalesce');

  page2Gate.resolve({
    status: 'success',
    data: [page2Article],
    pagination: { hasMore: false, total: 2 },
  });
  await Promise.all([pAppend1, pAppend2]);
  assert.equal(env.sb.getNewsCache().length, 2);
  assert.equal(env.sb.getNewsPage(), 2);

  page1Gate.resolve({
    status: 'success',
    data: [stalePage1],
    pagination: { hasMore: true, total: 20 },
  });
  await p1;

  assert.equal(env.sb.getNewsCache().length, 2, 'older page-1 poll must not wipe page-2 appended articles');
  assert.equal(env.sb.getNewsCache()[1].title, 'Page 2 Article');
  assert.equal(env.sb.getNewsPage(), 2);
});

// ============================================================================
// 4. Target D — Search Result Click Accuracy (B3B-SEARCH-01 .. B3B-SEARCH-04)
// ============================================================================

test('B3B-SEARCH-01: clicking a search result from Dashboard (displayedNews=[]) opens the exact article', () => {
  const btc = { title: 'Bitcoin ETF Inflows Surge', summary: 'BTC inflows', source: 'CoinDesk', category: 'crypto', url: 'https://news.example.com/btc-etf' };
  const eur = { title: 'EUR/USD Breaks Higher', summary: 'Forex move', source: 'Reuters', category: 'forex', url: 'https://news.example.com/eur-usd' };

  const env = createSearchSandbox({
    newsCache: [btc, eur],
    displayedNews: [],
  });

  env.sb.onNewsSearchInput('eur');
  assert.ok(env.resultsEl.innerHTML.includes('openNewsSearchResult(0)'), 'binds click to openNewsSearchResult(searchIdx)');
  assert.ok(!env.resultsEl.innerHTML.includes('openNewsModal(-1)'), 'never emits broken index -1');

  env.sb.openNewsSearchResult(0);
  env.flushTimers();

  assert.equal(env.closeCalls.length, 1);
  assert.deepEqual(env.switchTabCalls, ['news-page']);
  assert.equal(env.openModalWithCalls.length, 1, 'falls back cleanly to openNewsModalWith when displayedNews is empty');
  assert.equal(env.openModalWithCalls[0].url, eur.url);
  assert.equal(env.openModalWithCalls[0].title, eur.title);
  assert.equal(env.missionEvents.length, 1);
  assert.equal(env.missionEvents[0].ev, 'news_article_open');
  assert.equal(env.missionEvents[0].target, eur.url);
});

test('B3B-SEARCH-02: clicking a search result filtered OUT of displayedNews opens the exact article', () => {
  const btc = { title: 'Bitcoin Halving Watch', summary: 'Crypto news', source: 'CoinDesk', category: 'crypto', url: 'https://news.example.com/btc-halving' };
  const gold = { title: 'Gold Hits Record High', summary: 'Forex metals', source: 'Bloomberg', category: 'forex', url: 'https://news.example.com/gold-high' };

  const env = createSearchSandbox({
    newsCache: [btc, gold],
    displayedNews: [btc],
  });

  env.sb.onNewsSearchInput('gold');
  env.sb.openNewsSearchResult(0);
  env.flushTimers();

  assert.equal(env.openModalIdxCalls.length, 0);
  assert.equal(env.openModalWithCalls.length, 1);
  assert.equal(env.openModalWithCalls[0].url, gold.url);
  assert.equal(env.openModalWithCalls[0].title, gold.title);
});

test('B3B-SEARCH-03: clicking a search result after switchTab reorders/replaces displayedNews opens the exact article by URL/title', () => {
  const a1 = { title: 'Alpha Crypto Story', summary: 's1', source: 'Src', category: 'crypto', url: 'https://news.example.com/alpha' };
  const a2 = { title: 'Beta Crypto Story', summary: 's2', source: 'Src', category: 'crypto', url: 'https://news.example.com/beta' };
  const a3 = { title: 'Gamma Crypto Story', summary: 's3', source: 'Src', category: 'crypto', url: 'https://news.example.com/gamma' };

  const env = createSearchSandbox({
    newsCache: [a1, a2, a3],
    displayedNews: [a1, a2, a3],
    onSwitchTab: (_tab, setDisplayed) => {
      setDisplayed([
        { ...a3, ai_status: 'completed' },
        { ...a1, ai_status: 'completed' },
        { ...a2, ai_status: 'completed' },
      ]);
    },
  });

  env.sb.onNewsSearchInput('beta');
  env.sb.openNewsSearchResult(0);
  env.flushTimers();

  assert.equal(env.openModalIdxCalls.length, 1);
  assert.equal(env.openModalIdxCalls[0].idx, 2, 'resolves Beta at its NEW index 2 after reorder');
  assert.equal(env.openModalIdxCalls[0].article.url, a2.url);
});

test('B3B-SEARCH-04: window.openNewsSearchResult is exported and onNewsSearchInput no longer uses displayedNews.indexOf', () => {
  assert.ok(APP_SRC.includes('window.openNewsSearchResult = openNewsSearchResult;'), 'window.openNewsSearchResult must be exported');
  const searchActiveCode = ON_NEWS_SEARCH_INPUT_SRC.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!searchActiveCode.includes('displayedNews.indexOf('), 'onNewsSearchInput must not rely on displayedNews.indexOf');
  assert.ok(ON_NEWS_SEARCH_INPUT_SRC.includes('openNewsSearchResult('), 'onNewsSearchInput must delegate clicks to openNewsSearchResult');
});
