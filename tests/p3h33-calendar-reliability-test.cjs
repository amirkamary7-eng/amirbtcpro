'use strict';

/**
 * P3-H.33-CALENDAR — Behavioral Regression Test Suite
 *
 * Exercises real extracted frontend functions (`app.js`) and real ES module
 * backend services/controllers/repositories/scheduler (`src/services/calendar.js`,
 * `src/controllers/calendar_reminders.js`, `src/repositories/calendar_reminders.js`,
 * `src/cron/scheduler.js`) to verify:
 *   1. DOM XSS protection & safe delegated event handling (no inline JS interpolation)
 *   2. Deep-link event selection without selector injection
 *   3. Canonical reminder codes (15m / 1h / 24h), legacy migration & language switching
 *   4. Reminder create / delete / sync round-trip, country disambiguation & rollback
 *   5. Rapid repeated reminder actions & non-404 vs 404 failure semantics
 *   6. Percent-encoded keys (no double decode), malformed URI -> 400, >255-char keys -> normalized
 *   7. Invalid event_timestamp -> 422
 *   8. Concurrent loadCalendarEvents() coalescing, forced-refresh preservation & stale-response guard
 *   9. API response shape validation, backend freshness metadata & 7-day localStorage cap
 *  10. Cron Phase 1c CALENDAR_CACHE_KEY write & static-fallback guard
 *  11. US Eastern DST March 2nd-Sunday & Nov 1st-Sunday transitions (2026-2030)
 *  12. Empty & no-match calendar UI (preserving country flags)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
async function loadEsmModule(relPath) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  return import('data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64'));
}

const ROOT = path.join(__dirname, '..');
const APP_SRC = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(ROOT, 'worker-proxy.js'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`^(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm');
  const m = re.exec(src);
  if (!m) throw new Error(`Function ${name} not found`);
  const start = m.index;
  const endIdx = src.indexOf('\n}', start);
  if (endIdx === -1) throw new Error(`Unclosed function ${name}`);
  return src.slice(start, endIdx + 2);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createCalendarFrontendEnv(opts = {}) {
  const lsStore = new Map(Object.entries(opts.localStorage || {}));
  const localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(k, String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
    _store: lsStore,
  };

  const listeners = new Map();
  const container = {
    id: 'news-list',
    dataset: {},
    innerHTML: '',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchClick(targetEl) {
      for (const fn of (listeners.get('click') || [])) {
        fn({ target: targetEl });
      }
    },
    contains(el) { return Boolean(el && el._inContainer !== false); },
  };

  const sheetInfoEl = { id: 'ni-reminder-event-info', innerHTML: '' };
  const sheetEl = { id: 'ni-reminder-sheet', style: { display: 'none' } };

  const makeReminderOption = (code, faText, enText) => {
    const classes = new Set();
    return {
      dataset: { reminderCode: code },
      getAttribute: (attr) => (attr === 'data-reminder-code' ? code : null),
      classList: {
        toggle: (cls, force) => { if (force) classes.add(cls); else classes.delete(cls); },
        contains: (cls) => classes.has(cls),
      },
      querySelector: (sel) => sel === 'span' ? { textContent: langRef.current === 'en' ? enText : faText } : null,
      _classes: classes,
    };
  };

  const langRef = { current: opts.lang || 'fa' };
  const reminderOptions = [
    makeReminderOption('15m', '۱۵ دقیقه قبل', '15 minutes before'),
    makeReminderOption('1h', '۱ ساعت قبل', '1 hour before'),
    makeReminderOption('24h', '۲۴ ساعت قبل', '24 hours before'),
  ];

  const activeNewsTabRef = { current: opts.activeNewsTab || 'calendar' };
  const deepLinkCards = opts.deepLinkCards || [];
  const querySelectorCalls = [];

  const document = {
    getElementById(id) {
      if (id === 'news-list') return container;
      if (id === 'ni-reminder-sheet') return sheetEl;
      if (id === 'ni-reminder-event-info') return sheetInfoEl;
      return null;
    },
    querySelector(sel) {
      querySelectorCalls.push(sel);
      if (sel === '.ni-tab.active') return { dataset: { news: activeNewsTabRef.current } };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.ni-reminder-option') return reminderOptions;
      if (sel === '[data-calendar-event-id], [data-event-id]') return deepLinkCards;
      return [];
    },
  };

  const dict = {
    fa: {
      cal_today: 'امروز', cal_tomorrow: 'فردا', cal_week: 'این هفته', cal_all: 'همه',
      cal_impact_high: 'بالا', cal_impact_med: 'متوسط', cal_impact_low: 'کم',
      cal_status_past: 'گذشته', cal_status_running: 'در حال اجرا', cal_status_waiting: 'در انتظار',
      cal_status_ended: 'پایان یافت', cal_event_empty: 'رویداد اقتصادی یافت نشد',
      cal_filter_empty: 'رویدادی برای این فیلتر یافت نشد',
      cal_forecast: 'پیش‌بینی', cal_previous: 'قبلی', cal_actual: 'فعلی', cal_impact: 'تأثیر',
      reminder_active: 'یادآور فعال', reminder_set: 'یادآوری',
      reminder_15m: '۱۵ دقیقه قبل', reminder_1h: '۱ ساعت قبل', reminder_24h: '۲۴ ساعت قبل',
      error_try_again: 'خطا در ذخیره یادآور',
    },
    en: {
      cal_today: 'Today', cal_tomorrow: 'Tomorrow', cal_week: 'This Week', cal_all: 'All',
      cal_impact_high: 'High', cal_impact_med: 'Medium', cal_impact_low: 'Low',
      cal_status_past: 'Past', cal_status_running: 'Running', cal_status_waiting: 'Upcoming',
      cal_status_ended: 'Ended', cal_event_empty: 'No economic events found',
      cal_filter_empty: 'No events found for this filter',
      cal_forecast: 'Forecast', cal_previous: 'Previous', cal_actual: 'Actual', cal_impact: 'Impact',
      reminder_active: 'Reminder active', reminder_set: 'Set reminder',
      reminder_15m: '15 minutes before', reminder_1h: '1 hour before', reminder_24h: '24 hours before',
      error_try_again: 'Failed to save reminder',
    },
  };

  const t = (k) => (dict[langRef.current] && dict[langRef.current][k]) || k;
  const apiCalls = [];
  const toasts = [];
  const tabSwitches = [];
  const newsTabSwitches = [];
  const timers = [];

  const apiFetch = async (url, init) => {
    apiCalls.push({ url, init });
    if (opts.apiFetch) return opts.apiFetch(url, init);
    return { status: 'success', events: [] };
  };

  const fnNames = [
    'escapeHtml',
    'loadCalendarEvents',
    'recomputeEventStatuses',
    'formatCalendarTime',
    'formatCountdown',
    'getCalendarTabCounts',
    'normalizeReminderCode',
    'buildCalendarEventKey',
    'buildLegacyCalendarEventKey',
    '_migrateCalendarRemindersStore',
    '_getReminderForEvent',
    '_ensureCalendarDelegatedListeners',
    'buildCalendarSegmentsHtml',
    'startCalCountdown',
    'renderCalendarV2',
    'openReminderSheet',
    'closeReminderSheet',
    '_niReminderWhenToMinutes',
    'setEventReminder',
    'removeEventReminder',
    'syncRemindersFromBackend',
    'switchCalendarTab',
    'filterCalCountry',
    'openCalendarEventById',
  ];

  const extracted = fnNames.map((n) => extractFn(APP_SRC, n)).join('\n\n');

  const wrapper = `
    let calendarEvents = __g.initialEvents;
    let calendarLoading = false;
    let currentCalendarTab = __g.initialTab;
    let currentCalCountry = __g.initialCountry;
    let currentLang = __g.langRef.current;
    let calCountdownInterval = null;
    let _niCalendarReminders = __g.initialReminders;
    let _niCurrentReminderEvent = null;
    let _niCalendarRenderedEvents = [];
    let _niCalendarRemindersMigrated = false;
    const _niReminderOpSeq = Object.create(null);
    const _niReminderPendingOps = Object.create(null);
    const _CAL_VALID_IMPACTS = new Set(['high', 'medium', 'low']);
    const _CAL_VALID_STATUSES = new Set(['past', 'live', 'upcoming']);
    const _CAL_VALID_TABS = new Set(['today', 'tomorrow', 'week']);
    const MAJOR_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'NZD'];
    const NI_ICONS = { clock: '<svg/>', bell: '<svg/>', bellOff: '<svg/>', arrowUp: '<svg/>', arrowDown: '<svg/>' };
    const API_BASE = __g.apiBase;
    const isInTelegram = () => __g.inTelegram;
    const document = __g.document;
    const localStorage = __g.localStorage;
    const apiFetch = __g.apiFetch;
    const t = __g.t;
    const showToast = (msg, kind) => __g.toasts.push({ msg, kind });
    const switchTab = (tab) => __g.tabSwitches.push(tab);
    const switchNewsTab = (tab) => __g.newsTabSwitches.push(tab);
    const setTimeout = (fn, ms) => { __g.timers.push({ fn, ms }); return __g.timers.length; };
    const setInterval = () => 1;
    const clearInterval = () => {};
    const console = { log: () => {}, warn: () => {}, error: () => {} };

    ${extracted}

    return {
      loadCalendarEvents,
      renderCalendarV2,
      openReminderSheet,
      closeReminderSheet,
      setEventReminder,
      removeEventReminder,
      syncRemindersFromBackend,
      normalizeReminderCode,
      buildCalendarEventKey,
      buildLegacyCalendarEventKey,
      _migrateCalendarRemindersStore,
      _niReminderWhenToMinutes,
      switchCalendarTab,
      filterCalCountry,
      openCalendarEventById,
      getEvents: () => calendarEvents,
      setEvents: (v) => { calendarEvents = v; },
      getReminders: () => _niCalendarReminders,
      getRenderedEvents: () => _niCalendarRenderedEvents,
      getCurrentCountry: () => currentCalCountry,
      getCurrentTab: () => currentCalendarTab,
      setLang: (l) => { __g.langRef.current = l; currentLang = l; },
      getLoadMeta: () => loadCalendarEvents._meta,
      resetLoadingFlag: () => { calendarLoading = false; },
    };
  `;

  const sb = new Function('__g', wrapper)({
    initialEvents: opts.initialEvents ? [...opts.initialEvents] : [],
    initialTab: opts.initialTab || 'week',
    initialCountry: opts.initialCountry || 'all',
    initialReminders: opts.initialReminders ? { ...opts.initialReminders } : {},
    langRef,
    apiBase: opts.apiBase !== undefined ? opts.apiBase : 'https://api.example.com',
    inTelegram: opts.inTelegram !== undefined ? opts.inTelegram : true,
    document,
    localStorage,
    apiFetch,
    t,
    toasts,
    tabSwitches,
    newsTabSwitches,
    timers,
  });

  return {
    sb,
    container,
    sheetEl,
    sheetInfoEl,
    reminderOptions,
    localStorage,
    apiCalls,
    toasts,
    tabSwitches,
    newsTabSwitches,
    timers,
    querySelectorCalls,
    activeNewsTabRef,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. DOM XSS & SAFE DELEGATED EVENT HANDLING
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-XSS-01: renderCalendarV2 sanitizes adversarial fields and emits zero inline JS interpolation', async () => {
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const hostileEvent = {
    title: "BOJ's Ueda Speaks');alert(1);// <img src=x onerror=alert(2)>",
    country: "US');alert(3);//",
    flag: '<script>alert(4)</script>',
    impact: 'high" onclick="alert(5)',
    status: 'upcoming" onmouseover="alert(6)',
    timestamp: futureIso,
    forecast: '<b>3.2%</b>',
    previous: '3.1%',
    actual: '3.3%',
  };

  const env = createCalendarFrontendEnv({
    initialEvents: [hostileEvent],
    initialTab: 'week',
  });

  env.sb.renderCalendarV2();
  await new Promise((r) => setImmediate(r));

  const html = env.container.innerHTML;
  assert.ok(!html.includes('onclick="openReminderSheet('), 'must NOT emit inline openReminderSheet onclick');
  assert.ok(!html.includes('onclick="filterCalCountry('), 'must NOT emit inline filterCalCountry onclick');
  assert.ok(!html.includes('<script>alert(4)</script>'), 'flag must be HTML-escaped');
  assert.ok(!html.includes('<img src=x onerror=alert(2)>'), 'title HTML must be escaped');
  assert.ok(!html.includes('onclick="alert(5)'), 'impact must be strictly whitelisted');
  assert.ok(html.includes('impact-medium'), 'invalid impact must fall back to medium');
  assert.ok(html.includes('data-cal-event-idx="0"'), 'reminder button must bind numeric index');
  assert.ok(html.includes('data-calendar-event-id="'), 'event card must include data-calendar-event-id');
});

test('CAL-XSS-02: delegated click on reminder button opens sheet with exact raw title containing apostrophes', async () => {
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const evt = {
    title: "RBA's Bullock Speaks — \"Rate Path\"",
    country: 'AUD',
    flag: '🇦🇺',
    impact: 'high',
    status: 'upcoming',
    timestamp: futureIso,
  };

  const env = createCalendarFrontendEnv({ initialEvents: [evt], initialTab: 'week' });
  env.sb.renderCalendarV2();
  await new Promise((r) => setImmediate(r));

  const mockBtn = {
    dataset: { calEventIdx: '0' },
    closest: (sel) => (sel.includes('.ni-cal-event-reminder') ? mockBtn : null),
  };
  env.container.dispatchClick(mockBtn);

  assert.equal(env.sheetEl.style.display, 'flex', 'reminder sheet must open via delegated click');
  assert.ok(env.sheetInfoEl.innerHTML.includes('RBA&#39;s Bullock Speaks'), 'sheet title must be safely escaped');
});

test('CAL-XSS-03: delegated click on country filter chip updates filter safely', async () => {
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const env = createCalendarFrontendEnv({
    initialEvents: [
      { title: 'USD CPI', country: 'USD', flag: '🇺🇸', impact: 'high', timestamp: futureIso },
      { title: 'EUR PMI', country: 'EUR', flag: '🇪🇺', impact: 'medium', timestamp: futureIso },
    ],
    initialTab: 'week',
  });
  env.sb.renderCalendarV2();
  await new Promise((r) => setImmediate(r));

  const mockChip = {
    dataset: { calCountry: 'EUR' },
    classList: { add: () => {} },
    closest: (sel) => (sel.includes('.ni-cal-country') ? mockChip : null),
  };
  env.container.dispatchClick(mockChip);
  await new Promise((r) => setImmediate(r));

  assert.equal(env.sb.getCurrentCountry(), 'EUR', 'delegated country click must update filter');
  assert.ok(env.container.innerHTML.includes('EUR PMI'), 'EUR event must be rendered');
  assert.ok(!env.container.innerHTML.includes('USD CPI'), 'USD event must be filtered out');
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. DEEP-LINK EVENT SELECTION
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-DEEPLINK-01: openCalendarEventById matches adversarial eventId safely without selector interpolation', async () => {
  const hostileId = 'CPI "3.2%" [USD]\'(test)';
  let scrolled = false;
  let reminderClicked = false;
  const fakeCard = {
    getAttribute: (name) => (name === 'data-calendar-event-id' ? hostileId : null),
    scrollIntoView: () => { scrolled = true; },
    querySelector: (sel) => (sel === '.ni-cal-event-reminder' ? { click: () => { reminderClicked = true; } } : null),
    click: () => {},
  };

  const env = createCalendarFrontendEnv({ deepLinkCards: [fakeCard] });
  await env.sb.openCalendarEventById(hostileId);
  assert.deepEqual(env.tabSwitches, ['news-page']);
  assert.deepEqual(env.newsTabSwitches, ['calendar']);
  assert.equal(env.timers.length, 1);

  env.timers[0].fn();
  assert.equal(scrolled, true, 'matched card must scroll into view');
  assert.equal(reminderClicked, true, 'matched card reminder button must be triggered');
  assert.ok(
    !env.querySelectorCalls.some((s) => s.includes(hostileId)),
    'must NEVER interpolate eventId into document.querySelector'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. CANONICAL REMINDER CODES & LANGUAGE SWITCHING
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-REM-CODE-01: index.html defines canonical data-reminder-code attributes on reminder options', () => {
  assert.ok(INDEX_HTML.includes('data-reminder-code="15m"'), 'index.html must include data-reminder-code="15m"');
  assert.ok(INDEX_HTML.includes('data-reminder-code="1h"'), 'index.html must include data-reminder-code="1h"');
  assert.ok(INDEX_HTML.includes('data-reminder-code="24h"'), 'index.html must include data-reminder-code="24h"');
});

test('CAL-REM-CODE-02: setEventReminder stores canonical code and highlights active option in both Persian and English', async () => {
  const futureIso = new Date(Date.now() + 7200000).toISOString();
  const env = createCalendarFrontendEnv({
    initialEvents: [{ title: 'US NFP', country: 'USD', flag: '🇺🇸', impact: 'high', timestamp: futureIso }],
    lang: 'fa',
    apiFetch: async () => ({ status: 'success' }),
  });

  const key = env.sb.buildCalendarEventKey('US NFP', futureIso, 'USD');
  env.sb.openReminderSheet(key, 'US NFP', 'USD', '16:30', futureIso);
  await env.sb.setEventReminder('15m');

  assert.equal(env.sb.getReminders()[key], '15m', 'must store canonical code 15m, not translated label');

  // Reopen in Persian
  env.sb.openReminderSheet(key, 'US NFP', 'USD', '16:30', futureIso);
  assert.equal(env.reminderOptions[0].classList.contains('active'), true, '15m option active in fa');
  assert.equal(env.reminderOptions[1].classList.contains('active'), false, '1h option inactive in fa');

  // Switch to English and reopen
  env.sb.setLang('en');
  env.sb.openReminderSheet(key, 'US NFP', 'USD', '16:30', futureIso);
  assert.equal(env.reminderOptions[0].classList.contains('active'), true, '15m option remains active after switching to en');
  assert.equal(env.reminderOptions[2].classList.contains('active'), false);
});

test('CAL-REM-CODE-03: legacy translated reminder labels migrate automatically to canonical codes', () => {
  const ts = '2026-11-21T13:30:00.000Z';
  const legacyKey = `US CPI|${ts}`;
  const env = createCalendarFrontendEnv({
    initialReminders: {
      [legacyKey]: '۱۵ دقیقه قبل',
      [`EUR GDP|${ts}|EUR`]: '24 hours before',
    },
    lang: 'en',
  });

  env.sb._migrateCalendarRemindersStore();
  assert.equal(env.sb.getReminders()[legacyKey], '15m', 'Persian label migrates to 15m even when app is in en');
  assert.equal(env.sb.getReminders()[`EUR GDP|${ts}|EUR`], '24h', 'English label migrates to 24h');

  // Backward-compatible lookup when opening sheet for USD CPI (canonical key has |USD, legacy key has none)
  const canonicalKey = env.sb.buildCalendarEventKey('US CPI', ts, 'USD');
  env.sb.openReminderSheet(canonicalKey, 'US CPI', 'USD', '17:00', ts);
  assert.equal(env.reminderOptions[0].classList.contains('active'), true, 'legacy key without country still resolves');
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. COUNTRY DISAMBIGUATION, SYNC RECONCILIATION & ROLLBACK
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-REM-SYNC-01: simultaneous same-title events for different countries produce distinct keys', async () => {
  const ts = '2026-11-22T07:00:00.000Z';
  const env = createCalendarFrontendEnv({
    apiFetch: async () => ({ status: 'success' }),
  });

  const cadKey = env.sb.buildCalendarEventKey('Daylight Saving Time Shift', ts, 'CAD');
  const usdKey = env.sb.buildCalendarEventKey('Daylight Saving Time Shift', ts, 'USD');
  assert.notEqual(cadKey, usdKey, 'country must disambiguate identical title+timestamp events');

  env.sb.openReminderSheet(cadKey, 'Daylight Saving Time Shift', 'CAD', '10:30', ts);
  await env.sb.setEventReminder('15m');
  env.sb.openReminderSheet(usdKey, 'Daylight Saving Time Shift', 'USD', '10:30', ts);
  await env.sb.setEventReminder('24h');

  assert.equal(env.sb.getReminders()[cadKey], '15m');
  assert.equal(env.sb.getReminders()[usdKey], '24h');
});

test('CAL-REM-SYNC-02: syncRemindersFromBackend reconciles deleted server entries and preserves in-flight local sets', async () => {
  const ts = new Date(Date.now() + 7200000).toISOString();
  const keepKey = `US CPI|${ts}|USD`;
  const deletedOnOtherDeviceKey = `OLD EVT|${ts}|EUR`;
  const pendingLocalKey = `GBP Rate|${ts}|GBP`;

  const postGate = deferred();
  const env = createCalendarFrontendEnv({
    initialEvents: [{ title: 'US CPI', country: 'USD', flag: '🇺🇸', impact: 'high', timestamp: ts }],
    initialReminders: {
      [deletedOnOtherDeviceKey]: '1h',
    },
    apiFetch: async (url, init) => {
      if (url === '/api/calendar/reminders' && init && init.method === 'POST') {
        return postGate.promise;
      }
      if (url === '/api/calendar/reminders') {
        return {
          status: 'success',
          reminders: [{ event_key: keepKey, lead_minutes: 1440 }],
        };
      }
      return { status: 'success', events: [] };
    },
  });

  // Start an in-flight local POST for pendingLocalKey
  env.sb.openReminderSheet(pendingLocalKey, 'GBP Rate', 'GBP', '15:00', ts);
  const setPromise = env.sb.setEventReminder('15m');

  // While POST is still in-flight, backend sync arrives
  await env.sb.syncRemindersFromBackend();

  assert.equal(env.sb.getReminders()[keepKey], '24h', 'server reminder stored as canonical 24h');
  assert.equal(env.sb.getReminders()[deletedOnOtherDeviceKey], undefined, 'deleted server reminder must be reconciled/pruned');
  assert.equal(env.sb.getReminders()[pendingLocalKey], '15m', 'in-flight local POST must not be clobbered by sync');

  postGate.resolve({ status: 'success' });
  await setPromise;
  assert.equal(env.sb.getReminders()[pendingLocalKey], '15m');
});

test('CAL-REM-ERR-01: failed POST rolls back optimistic reminder; rapid follow-up is not rolled back by stale failure', async () => {
  const ts = new Date(Date.now() + 7200000).toISOString();
  const key = `FOMC Decision|${ts}|USD`;

  // Case A: single failed POST rolls back
  {
    const env = createCalendarFrontendEnv({
      initialEvents: [{ title: 'FOMC Decision', country: 'USD', flag: '🇺🇸', impact: 'high', timestamp: ts }],
      apiFetch: async (url, init) => {
        if (init && init.method === 'POST') throw new Error('HTTP 429 RATE_LIMITED');
        return { status: 'success', events: [] };
      },
    });
    env.sb.openReminderSheet(key, 'FOMC Decision', 'USD', '21:30', ts);
    const ok = await env.sb.setEventReminder('15m');
    assert.equal(ok, false);
    assert.equal(env.sb.getReminders()[key], undefined, 'failed POST must roll back optimistic local state');
    assert.equal(env.toasts.length, 1, 'user receives error feedback on rollback');
  }

  // Case B: rapid 15m (slow fail) followed by 24h (fast success) -> 24h preserved!
  {
    const gate1 = deferred();
    let postCount = 0;
    const env = createCalendarFrontendEnv({
      apiFetch: async (url, init) => {
        if (init && init.method === 'POST') {
          postCount++;
          if (postCount === 1) return gate1.promise;
          return { status: 'success' };
        }
        return { status: 'success', events: [] };
      },
    });
    env.sb.openReminderSheet(key, 'FOMC Decision', 'USD', '21:30', ts);
    const p1 = env.sb.setEventReminder('15m');
    env.sb.openReminderSheet(key, 'FOMC Decision', 'USD', '21:30', ts);
    const p2 = env.sb.setEventReminder('24h');
    await p2;
    gate1.reject(new Error('network timeout'));
    await p1;
    assert.equal(env.sb.getReminders()[key], '24h', 'stale failure from superseded action must NOT roll back newer 24h');
  }
});

test('CAL-REM-ERR-02: failed DELETE (500) restores reminder, while 404 keeps deleted state reconciled', async () => {
  const ts = new Date(Date.now() + 7200000).toISOString();
  const key = `ECB Rate|${ts}|EUR`;

  // 500 -> restore
  {
    const env = createCalendarFrontendEnv({
      initialReminders: { [key]: '1h' },
      apiFetch: async (url, init) => {
        if (init && init.method === 'DELETE') throw new Error('HTTP 500 Internal Server Error');
        return { status: 'success', events: [] };
      },
    });
    env.sb.openReminderSheet(key, 'ECB Rate', 'EUR', '16:15', ts);
    const ok = await env.sb.removeEventReminder();
    assert.equal(ok, false);
    assert.equal(env.sb.getReminders()[key], '1h', '500 delete failure must restore local reminder');
  }

  // 404 -> keep deleted
  {
    const env = createCalendarFrontendEnv({
      initialReminders: { [key]: '1h' },
      apiFetch: async (url, init) => {
        if (init && init.method === 'DELETE') {
          const e = new Error('HTTP 404 Not Found');
          e.status = 404;
          throw e;
        }
        return { status: 'success', events: [] };
      },
    });
    env.sb.openReminderSheet(key, 'ECB Rate', 'EUR', '16:15', ts);
    const ok = await env.sb.removeEventReminder();
    assert.equal(ok, true);
    assert.equal(env.sb.getReminders()[key], undefined, '404 delete must remain deleted cleanly');
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. BACKEND CONTROLLER & REPOSITORY: PERCENT KEYS, >255 KEYS, INVALID TIMESTAMP
// ═════════════════════════════════════════════════════════════════════════════

async function loadBackendReminderHarness() {
  const repoMod = await loadEsmModule('src/repositories/calendar_reminders.js');
  const ctrlMod = await loadEsmModule('src/controllers/calendar_reminders.js');

  const rows = new Map(); // `${user_id}::${event_key}` -> row
  let nextId = 1;

  const queryDb = async (_env, sql, params = []) => {
    if (sql.includes('CREATE TABLE')) return { rows: [] };
    if (sql.includes('INSERT INTO calendar_reminders')) {
      const [user_id, event_key, event_title, event_country, event_timestamp, lead_minutes] = params;
      const pk = `${user_id}::${event_key}`;
      const row = {
        id: rows.has(pk) ? rows.get(pk).id : nextId++,
        user_id,
        event_key,
        event_title,
        event_country,
        event_timestamp,
        lead_minutes,
        fired_at: null,
        created_at: new Date().toISOString(),
      };
      rows.set(pk, row);
      return { rows: [row] };
    }
    if (sql.includes('DELETE FROM calendar_reminders')) {
      const [user_id, event_key] = params;
      const pk = `${user_id}::${event_key}`;
      if (!rows.has(pk)) return { rows: [] };
      const existing = rows.get(pk);
      rows.delete(pk);
      return { rows: [{ id: existing.id }] };
    }
    if (sql.includes('SELECT id, user_id, event_key')) {
      const [user_id] = params;
      const list = [...rows.values()].filter((r) => r.user_id === user_id);
      return { rows: list };
    }
    return { rows: [] };
  };

  const repo = repoMod.createCalendarReminderRepository({ queryDb });
  const handlers = ctrlMod.createCalendarReminderHandlers({
    jsonResponse: (body, init = {}) => ({ status: init.status || 200, body }),
    authenticateTelegramRequest: async () => ({ user: { id: '12345' } }),
    safeError: (_tag, err) => String(err && err.message || err),
    buildBodyFieldValidationError: (field, type, msg, input) => ({ detail: [{ loc: ['body', field], type, msg, input }] }),
    isDatabaseConfigured: () => true,
    calendarReminderRepo: repo,
  });

  return { handlers, repo, rows };
}

test('CAL-API-01: percent-containing event_key round-trips POST -> DELETE without double-decode failure', async () => {
  const { handlers } = await loadBackendReminderHarness();
  const percentKey = 'CPI (MoM) 3.2% / 100% Tariff|2026-11-20T13:30:00.000Z|USD';
  const createReq = {
    text: async () => JSON.stringify({
      event_key: percentKey,
      event_title: 'CPI (MoM) 3.2% / 100% Tariff',
      event_country: 'USD',
      event_timestamp: '2026-11-20T13:30:00.000Z',
      lead_minutes: 15,
    }),
  };

  const created = await handlers.handleCreate(createReq, {});
  assert.equal(created.status, 200);
  assert.equal(created.body.reminder.event_key, percentKey);

  // Worker-proxy passes raw URL segment (encoded once) — confirm worker-proxy does NOT double-decode
  assert.ok(
    !WORKER_SRC.includes("const eventKey = decodeURIComponent(url.pathname.slice('/api/calendar/reminders/'.length));"),
    'worker-proxy must NOT pre-decode DELETE /api/calendar/reminders/:key before handleDelete'
  );

  const rawSegment = encodeURIComponent(percentKey);
  const deleted = await handlers.handleDelete({}, {}, rawSegment);
  assert.equal(deleted.status, 200, 'percent-containing key must delete cleanly with single decode');
});

test('CAL-API-02: malformed percent encoding on DELETE returns HTTP 400 (not 500)', async () => {
  const { handlers } = await loadBackendReminderHarness();
  const res = await handlers.handleDelete({}, {}, 'bad%E0%A4%Akey');
  assert.equal(res.status, 400, 'malformed URI encoding must return HTTP 400');
  assert.equal(res.body.status, 'error');
});

test('CAL-API-03: >255-character event_key normalizes consistently across POST, GET, and DELETE', async () => {
  const { handlers } = await loadBackendReminderHarness();
  const longTitle = 'A'.repeat(300);
  const longKey = `${longTitle}|2026-11-25T14:00:00.000Z|USD`;
  assert.ok(longKey.length > 255);

  const created = await handlers.handleCreate({
    text: async () => JSON.stringify({
      event_key: longKey,
      event_title: longTitle,
      event_country: 'USD',
      event_timestamp: '2026-11-25T14:00:00.000Z',
      lead_minutes: 60,
    }),
  }, {});
  assert.equal(created.status, 200);
  assert.equal(created.body.reminder.event_key.length, 255);

  // DELETE sent with the full untruncated >255-char key must STILL match and delete!
  const deleted = await handlers.handleDelete({}, {}, encodeURIComponent(longKey));
  assert.equal(deleted.status, 200, 'DELETE with full >255-char key must normalize to 255 and succeed');
});

test('CAL-API-04: invalid event_timestamp on POST returns HTTP 422 (not 500)', async () => {
  const { handlers } = await loadBackendReminderHarness();
  const res = await handlers.handleCreate({
    text: async () => JSON.stringify({
      event_key: 'Valid Key|USD',
      event_title: 'Valid Key',
      event_country: 'USD',
      event_timestamp: 'not-a-valid-date',
      lead_minutes: 60,
    }),
  }, {});
  assert.equal(res.status, 422, 'invalid event_timestamp must return HTTP 422');
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. CONCURRENT LOAD COALESCING, FORCE PRESERVATION & FRESHNESS
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-LOAD-01: concurrent cold loadCalendarEvents() calls coalesce into 1 API call and both receive fresh data', async () => {
  const gate = deferred();
  let fetchCount = 0;
  const freshEvents = [{ title: 'NFP', country: 'USD', timestamp: new Date(Date.now() + 3600000).toISOString() }];

  const env = createCalendarFrontendEnv({
    initialEvents: [],
    apiFetch: async () => {
      fetchCount++;
      return gate.promise;
    },
  });

  const p1 = env.sb.loadCalendarEvents(false);
  const p2 = env.sb.loadCalendarEvents(false);
  assert.equal(fetchCount, 1, 'concurrent callers must share a single in-flight fetch');

  gate.resolve({ status: 'success', source: 'live', stale: false, events: freshEvents });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].title, 'NFP', 'second coalesced caller must receive loaded events, not []');
});

test('CAL-LOAD-02: force=true arriving during an in-flight load is preserved and runs right after', async () => {
  const gate1 = deferred();
  const gate2 = deferred();
  let fetchCount = 0;

  const env = createCalendarFrontendEnv({
    initialEvents: [],
    apiFetch: async () => {
      fetchCount++;
      return fetchCount === 1 ? gate1.promise : gate2.promise;
    },
  });

  const p1 = env.sb.loadCalendarEvents(false);
  const pForce = env.sb.loadCalendarEvents(true);
  assert.equal(fetchCount, 1, 'forced refresh queues behind active in-flight fetch');

  gate1.resolve({ status: 'success', source: 'live', stale: false, events: [{ title: 'FIRST', timestamp: new Date().toISOString() }] });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(fetchCount, 2, 'queued forced refresh must execute instead of being dropped');

  gate2.resolve({ status: 'success', source: 'live', stale: false, events: [{ title: 'SECOND_FORCED', timestamp: new Date().toISOString() }] });
  const forcedResult = await pForce;
  await p1;
  assert.equal(forcedResult[0].title, 'SECOND_FORCED');
  assert.equal(env.sb.getEvents()[0].title, 'SECOND_FORCED');
});

test('CAL-LOAD-03: invalid API response shapes preserve existing calendarEvents without crashing', async () => {
  const existing = [{ title: 'EXISTING', timestamp: new Date().toISOString() }];
  const badResponses = [
    null,
    'corrupt',
    [],
    { status: 'error', events: [] },
    { status: 'success', events: 'not-an-array' },
  ];

  for (const bad of badResponses) {
    const env = createCalendarFrontendEnv({
      initialEvents: existing,
      apiFetch: async () => bad,
    });
    const res = await env.sb.loadCalendarEvents(true);
    assert.equal(res.length, 1);
    assert.equal(res[0].title, 'EXISTING', 'invalid API payload must preserve existing cache');
  }
});

test('CAL-LOAD-04: stale fallback response never overwrites fresh data and never stamps calendar_cache.ts with Date.now()', async () => {
  const oldFetchedIso = '2026-11-10T00:00:00.000Z';
  const env = createCalendarFrontendEnv({
    initialEvents: [],
    apiFetch: async () => ({
      status: 'success',
      source: 'kv-stale',
      stale: true,
      fetched_at: oldFetchedIso,
      events: [{ title: 'STALE_EVT', timestamp: new Date().toISOString() }],
    }),
  });

  await env.sb.loadCalendarEvents(true);
  const stored = JSON.parse(env.localStorage.getItem('calendar_cache'));
  assert.equal(stored.ts, new Date(oldFetchedIso).getTime(), 'stale response must preserve original fetched_at, NOT Date.now()');
  assert.equal(stored.stale, true);

  // Now simulate fresh live response followed by stale response -> fresh data must NOT be downgraded!
  let call = 0;
  const env2 = createCalendarFrontendEnv({
    initialEvents: [],
    apiFetch: async () => {
      call++;
      if (call === 1) {
        return { status: 'success', source: 'live', stale: false, events: [{ title: 'LIVE_FRESH', timestamp: new Date().toISOString() }] };
      }
      return { status: 'success', source: 'pages-static', stale: true, fetched_at: null, events: [{ title: 'STATIC_OLD', timestamp: new Date().toISOString() }] };
    },
  });
  await env2.sb.loadCalendarEvents(true);
  await env2.sb.loadCalendarEvents(true);
  assert.equal(env2.sb.getEvents()[0].title, 'LIVE_FRESH', 'stale fallback must not overwrite verified fresh data');
});

test('CAL-LOAD-05: bootstrap localStorage fallback enforces documented 7-day maximum age', () => {
  assert.ok(
    APP_SRC.includes('CALENDAR_LS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000'),
    'bootstrap hydration must define 7-day CALENDAR_LS_MAX_AGE_MS cap'
  );
  assert.ok(
    APP_SRC.includes("localStorage.removeItem('calendar_cache')"),
    'expired >7-day calendar_cache must be evicted'
  );
});

test('CAL-LOAD-06: request-generation guard prevents superseded older response from overwriting newer events', async () => {
  const gate1 = deferred();
  const gate2 = deferred();
  let call = 0;

  const env = createCalendarFrontendEnv({
    initialEvents: [],
    apiFetch: async () => {
      call++;
      return call === 1 ? gate1.promise : gate2.promise;
    },
  });

  const p1 = env.sb.loadCalendarEvents(true);
  assert.equal(call, 1);

  // Trigger a second independent request generation while #1 is still in flight
  env.sb.resetLoadingFlag();
  const p2 = env.sb.loadCalendarEvents(true);
  assert.equal(call, 2);

  // Newer generation (#2) completes first
  gate2.resolve({
    status: 'success',
    source: 'live',
    stale: false,
    events: [{ title: 'GEN2_NEWER', timestamp: new Date().toISOString() }],
  });
  await p2;
  assert.equal(env.sb.getEvents()[0].title, 'GEN2_NEWER');

  // Superseded generation (#1) resolves later — must NOT overwrite GEN2_NEWER!
  gate1.resolve({
    status: 'success',
    source: 'live',
    stale: false,
    events: [{ title: 'GEN1_STALE_OVERWRITE', timestamp: new Date().toISOString() }],
  });
  await p1;
  assert.equal(env.sb.getEvents()[0].title, 'GEN2_NEWER', 'superseded gen1 response must NOT overwrite gen2 events');
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. BACKEND SERVICE FRESHNESS, STATIC RECOMPUTE, CRON CACHE KEY & DST 2026-2030
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-SVC-01: backend service recomputes status on pre-mapped static fallback and never forges fresh timestamps', async () => {
  const svcMod = await loadEsmModule('src/services/calendar.js');
  let isoVal = null;
  let isoAt = 0;
  const kvWrites = [];
  const kvStore = new Map();

  const origFetch = global.fetch;
  const pastIso = new Date(Date.now() - 2 * 3600000).toISOString(); // 2h ago (still within 1d cutoffPast)
  const futureIso = new Date(Date.now() + 3 * 3600000).toISOString();

  global.fetch = async (url) => {
    if (String(url).includes('faireconomy')) {
      return { ok: false, status: 429, json: async () => [] };
    }
    // pages-static returns pre-mapped events with stale status='upcoming' on a past event
    return {
      ok: true,
      status: 200,
      json: async () => [
        { title: 'Past Static Event', country: 'USD', flag: '🇺🇸', impact: 'high', status: 'upcoming', timestamp: pastIso },
        { title: 'Future Static Event', country: 'EUR', flag: '🇪🇺', impact: 'low', status: 'past', timestamp: futureIso },
      ],
    };
  };

  try {
    const svc = svcMod.createCalendarService({
      readAppCache: async (_env, k) => kvStore.get(k) || null,
      writeAppCache: async (_env, k, v, ttl) => { kvWrites.push({ k, v, ttl }); kvStore.set(k, v); },
      getNumericEnv: (_env, _k, def) => def,
      getCalendarIsolateCache: () => isoVal,
      getCalendarIsolateCacheAt: () => isoAt,
      setCalendarIsolateCache: (v, ts = Date.now()) => { isoVal = v; isoAt = ts; },
      singleFlight: (_k, fn) => fn(),
      fetchJsonWithTimeout: async () => ({ ok: false, body: null }),
      CHART_CHECKERS: {},
    });

    const events = await svc.fetchCalendarEvents({});
    const meta = svc.getCalendarFetchMeta();

    assert.equal(events.length, 2);
    assert.equal(events.find((e) => e.title === 'Past Static Event').status, 'past', 'stale upcoming status must be recomputed to past');
    assert.equal(events.find((e) => e.title === 'Future Static Event').status, 'upcoming', 'stale past status must be recomputed to upcoming');
    assert.equal(meta.source, 'pages-static');
    assert.equal(meta.stale, true, 'static fallback must be marked stale=true');
    assert.equal(meta.fetchedAt, null, 'static fallback must NOT forge fetchedAt=Date.now()');
    assert.equal(kvWrites.length, 0, 'static fallback must NOT overwrite KV cache with fresh TTL');
  } finally {
    global.fetch = origFetch;
  }
});

test('CAL-SVC-02: backend stale KV fallback preserves original fetched_at and marks stale=true', async () => {
  const svcMod = await loadEsmModule('src/services/calendar.js');
  const originalFetchedAt = Date.now() - 45 * 60 * 1000; // 45 min ago
  let isoVal = null;
  let isoAt = 0;

  const kvEnvelope = JSON.stringify({
    v: 2,
    events: [{ title: 'Cached Event', country: 'USD', flag: '🇺🇸', impact: 'high', status: 'upcoming', timestamp: new Date(Date.now() + 3600000).toISOString() }],
    source: 'live',
    stale: true, // forces upstream attempt, then falls back to step 3b
    fetched_at: originalFetchedAt,
  });

  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 530, json: async () => [] });

  try {
    const svc = svcMod.createCalendarService({
      readAppCache: async () => kvEnvelope,
      writeAppCache: async () => {},
      getNumericEnv: (_env, _k, def) => def,
      getCalendarIsolateCache: () => isoVal,
      getCalendarIsolateCacheAt: () => isoAt,
      setCalendarIsolateCache: (v, ts = Date.now()) => { isoVal = v; isoAt = ts; },
      singleFlight: (_k, fn) => fn(),
      fetchJsonWithTimeout: async () => ({ ok: false, body: null }),
      CHART_CHECKERS: {},
    });

    const events = await svc.fetchCalendarEvents({});
    const meta = svc.getCalendarFetchMeta();
    assert.equal(events.length, 1);
    assert.equal(meta.source, 'kv-stale');
    assert.equal(meta.stale, true);
    assert.equal(meta.fetchedAt, originalFetchedAt, 'must preserve original fetched_at, NOT Date.now()');
    assert.equal(isoAt, originalFetchedAt, 'isolate cache ts must preserve original fetched_at');
  } finally {
    global.fetch = origFetch;
  }
});

test('CAL-CRON-01: scheduler Phase 1c writes calendar:events to KV without ReferenceError and skips static fallback', async () => {
  const schedMod = await loadEsmModule('src/cron/scheduler.js');
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const kvWrites = [];
  const isoWrites = [];
  const waitPromises = [];
  const fakePool = { query: async () => ({ rows: [] }) };

  await schedMod.runScheduled(
    { cron: '*/15 * * * *' },
    { APP_ENV: 'production' },
    { waitUntil: (p) => waitPromises.push(p) },
    {
      withPhasePool: async (_env, fn) => fn(fakePool),
      sendTelegramMessage: async () => {},
      queryDb: async () => ({ rows: [] }),
      createPool: () => ({ end: async () => {} }),
      writeAppCache: async (_env, key, val, ttl) => kvWrites.push({ key, val: JSON.parse(val), ttl }),
      processNewsAIBatch: async () => {},
      processOneArticleSummary: async () => ({}),
      recordNewsAITick: async () => {},
      runScheduledAlertsBaseline: async () => {},
      runCalendarAlertsCheck: async () => {},
      retryFailedReferralRewards: async () => {},
      retryFailedWheelRewards: async () => {},
      retryFailedMissionRewards: async () => {},
      retryFailedRefunds: async () => {},
      fetchCalendarFeed: async () => [],
      fetchCalendarFeedWithMeta: async () => ({
        source: 'direct',
        events: [{ title: 'Live CPI', country: 'USD', date: futureIso, impact: 'High' }],
      }),
      mapCalendarEvent: (item) => ({ title: item.title, country: item.country, impact: 'high', timestamp: item.date, status: 'upcoming' }),
      notificationPlatformRepo: null,
      marketOverviewSvc: null,
      setCalendarIsolateCache: (ev, ts) => isoWrites.push({ ev, ts }),
      maintenanceNotificationTick: async () => ({}),
    }
  );
  await Promise.all(waitPromises);

  assert.equal(kvWrites.length, 1, 'Phase 1c must write live calendar events to KV');
  assert.equal(kvWrites[0].key, 'calendar:events');
  assert.equal(kvWrites[0].val.v, 2);
  assert.equal(kvWrites[0].val.stale, false);
  assert.equal(kvWrites[0].val.events[0].title, 'Live CPI');
  assert.equal(isoWrites.length, 1);

  // Case 2: pages-static fallback MUST NOT overwrite KV calendar:events
  const staticKvWrites = [];
  const staticIsoWrites = [];
  const staticWait = [];
  await schedMod.runScheduled(
    { cron: '*/15 * * * *' },
    { APP_ENV: 'production' },
    { waitUntil: (p) => staticWait.push(p) },
    {
      withPhasePool: async (_env, fn) => fn(fakePool),
      sendTelegramMessage: async () => {},
      queryDb: async () => ({ rows: [] }),
      createPool: () => ({ end: async () => {} }),
      writeAppCache: async (_env, key, val, ttl) => staticKvWrites.push({ key, val: JSON.parse(val), ttl }),
      processNewsAIBatch: async () => {},
      processOneArticleSummary: async () => ({}),
      recordNewsAITick: async () => {},
      runScheduledAlertsBaseline: async () => {},
      runCalendarAlertsCheck: async () => {},
      retryFailedReferralRewards: async () => {},
      retryFailedWheelRewards: async () => {},
      retryFailedMissionRewards: async () => {},
      retryFailedRefunds: async () => {},
      fetchCalendarFeed: async () => [],
      fetchCalendarFeedWithMeta: async () => ({
        source: 'pages-static',
        events: [{ title: 'Old Static Event', country: 'USD', flag: '🇺🇸', timestamp: futureIso, impact: 'high' }],
      }),
      normalizePreMappedEvents: (ev) => ev,
      mapCalendarEvent: (item) => item,
      notificationPlatformRepo: null,
      marketOverviewSvc: null,
      setCalendarIsolateCache: (ev, ts) => staticIsoWrites.push({ ev, ts }),
      maintenanceNotificationTick: async () => ({}),
    }
  );
  await Promise.all(staticWait);
  assert.equal(staticKvWrites.length, 0, 'Phase 1c must skip KV write on pages-static fallback');
  assert.equal(staticIsoWrites.length, 0, 'Phase 1c must skip isolate overwrite on pages-static fallback');
});

test('CAL-DST-01: getEasternTimeOffsetMs computes exact 2nd Sunday of March & 1st Sunday of Nov for 2026-2030', async () => {
  const svcMod = await loadEsmModule('src/services/calendar.js');
  const svc = svcMod.createCalendarService({
    readAppCache: async () => null,
    writeAppCache: async () => {},
    getNumericEnv: (_e, _k, d) => d,
    getCalendarIsolateCache: () => null,
    getCalendarIsolateCacheAt: () => 0,
    setCalendarIsolateCache: () => {},
    singleFlight: (_k, fn) => fn(),
    fetchJsonWithTimeout: async () => ({ ok: false, body: null }),
    CHART_CHECKERS: {},
  });

  const EST = -5 * 3600 * 1000;
  const EDT = -4 * 3600 * 1000;

  // Verified calendar dates of 2nd Sunday of March and 1st Sunday of November:
  const expected = [
    { year: 2026, marchDay: 8,  novDay: 1 },
    { year: 2027, marchDay: 14, novDay: 7 },
    { year: 2028, marchDay: 12, novDay: 5 },
    { year: 2029, marchDay: 11, novDay: 4 },
    { year: 2030, marchDay: 10, novDay: 3 },
  ];

  for (const { year, marchDay, novDay } of expected) {
    // 1 minute before 07:00 UTC (2:00 AM EST) -> still EST
    const beforeStart = new Date(Date.UTC(year, 2, marchDay, 6, 59, 0));
    const atStart = new Date(Date.UTC(year, 2, marchDay, 7, 0, 0));
    assert.equal(svc.getEasternTimeOffsetMs(beforeStart), EST, `${year}-03-${marchDay} 06:59Z must be EST`);
    assert.equal(svc.getEasternTimeOffsetMs(atStart), EDT, `${year}-03-${marchDay} 07:00Z must be EDT`);

    // 1 minute before 06:00 UTC (2:00 AM EDT) -> still EDT; at 06:00 UTC -> EST
    const beforeEnd = new Date(Date.UTC(year, 10, novDay, 5, 59, 0));
    const atEnd = new Date(Date.UTC(year, 10, novDay, 6, 0, 0));
    assert.equal(svc.getEasternTimeOffsetMs(beforeEnd), EDT, `${year}-11-${novDay} 05:59Z must be EDT`);
    assert.equal(svc.getEasternTimeOffsetMs(atEnd), EST, `${year}-11-${novDay} 06:00Z must be EST`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 8. EMPTY & NO-MATCH CALENDAR UI
// ═════════════════════════════════════════════════════════════════════════════

test('CAL-UI-01: empty calendar renders cal_event_empty cleanly without crashing', async () => {
  const env = createCalendarFrontendEnv({
    initialEvents: [],
    apiFetch: async () => ({ status: 'success', events: [] }),
  });
  env.sb.renderCalendarV2();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(env.container.innerHTML.includes('رویداد اقتصادی یافت نشد'));
});

test('CAL-UI-02: no-match country filter renders cal_filter_empty AND preserves country chip flags', async () => {
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const env = createCalendarFrontendEnv({
    initialEvents: [
      { title: 'US CPI', country: 'USD', flag: '🇺🇸', impact: 'high', timestamp: futureIso },
      { title: 'EUR PMI', country: 'EUR', flag: '🇪🇺', impact: 'medium', timestamp: futureIso },
    ],
    initialTab: 'week',
    initialCountry: 'JPY', // no JPY events exist -> triggers no-match branch
  });

  env.sb.renderCalendarV2();
  await new Promise((r) => setImmediate(r));

  const html = env.container.innerHTML;
  assert.ok(html.includes('رویدادی برای این فیلتر یافت نشد'), 'must render no-match message');
  assert.ok(html.includes('🇺🇸 USD'), 'USD chip flag must remain visible in no-match view');
  assert.ok(html.includes('🇪🇺 EUR'), 'EUR chip flag must remain visible in no-match view');
});
