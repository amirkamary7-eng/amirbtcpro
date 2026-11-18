/**
 * P3-H.33-B3a-R1 — Admin Ticket API Contract & Admin Loading Reliability Tests
 *
 * Covers:
 *   Task 1 (app.js):
 *     - fetchAdminTickets() uses GET /api/admin/tickets with pagination + bounded-concurrency
 *       reply hydration via GET /api/admin/tickets/:id/replies and maps replies to UI contract.
 *     - Explicit handling of pagination truncation, page errors, and per-ticket reply failures
 *       (never silently presenting incomplete data as complete).
 *     - replyToTicket() uses POST /api/admin/tickets/:id/reply and _isConfirmedAdminReplySuccess()
 *       without weakening user sendTicketMessage() / _isConfirmedTicketReplySuccess().
 *     - deleteTicket(id, true) uses DELETE /api/admin/tickets/:id only when isAdminView === true,
 *       preserving ordinary user DELETE /api/tickets/:id + optimistic local removal.
 *     - Verifies backend handleDeleteTicket ('tickets.close') aligns with
 *       /api/tickets/:id ('tickets.close') and LEGACY_PERM_MAP ('manage_tickets').
 *   Task 2 (admin.js):
 *     - Stale-response & failure-state guards in loadAdminDashboard, loadDashboardMaintenanceBanner,
 *       loadAdminUsers, loadUsersStats, loadAdminTickets, fetchTicketReplies, loadVpnPurchases.
 *     - Loading skeletons/indicators resolve on success, failure, and stale/out-of-order responses.
 *     - Rapid VPN filter changes (filterVpnPurchases) protected against out-of-order responses.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const APP_JS = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const ADMIN_JS = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
const ADMIN_CTRL_JS = fs.readFileSync(path.join(ROOT, 'src/controllers/admin.js'), 'utf8');
const TICKETS_CTRL_JS = fs.readFileSync(path.join(ROOT, 'src/controllers/tickets.js'), 'utf8');

function extractBetween(src, startMarker, endMarker, inclusiveEnd = false) {
  const start = src.indexOf(startMarker);
  assert.ok(start > -1, `Start marker not found: ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > -1, `End marker not found: ${endMarker}`);
  return src.slice(start, inclusiveEnd ? end + endMarker.length : end);
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function instantiateAppTicketHarness(opts = {}) {
  const elements = new Map();
  function getEl(id) {
    if (!elements.has(id)) {
      elements.set(id, { id, innerHTML: '', value: '', style: { display: 'none' }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} } });
    }
    return elements.get(id);
  }

  let adminFlag = opts.isAdmin !== undefined ? opts.isAdmin : true;
  let apiBase = opts.apiBase !== undefined ? opts.apiBase : 'https://api.example.test';
  let confirmResult = opts.confirmResult !== undefined ? opts.confirmResult : true;
  const alerts = [];
  const apiCalls = [];

  const ticketStateSlice = extractBetween(
    APP_JS,
    'let _recentlyDeletedTicketIds = new Set();',
    'let notifications ='
  );
  const ticketFnSlice = extractBetween(
    APP_JS,
    'function openAdminTicketsModal()',
    'async function submitTicket()'
  );
  const ticketReplyAndDeleteSlice = extractBetween(
    APP_JS,
    "const TICKET_REPLY_IDEM_STORAGE_KEY = 'ab_ticket_reply_idem_v1';",
    '//#endregion',
    false
  );

  const factory = new Function(
    'document',
    'sessionStorage',
    'localStorage',
    'crypto',
    'getAPI_BASE',
    'isAdmin',
    'getUserId',
    'apiFetch',
    'escapeHtml',
    't',
    'alert',
    'confirm',
    'console',
    'currentLang',
    'closeSettingsModal',
    'setTimeout',
    `
    var API_BASE = getAPI_BASE();
    let tickets = [];
    ${ticketStateSlice}
    ${ticketFnSlice}
    ${ticketReplyAndDeleteSlice}
    return {
      openAdminTicketsModal,
      fetchTickets,
      fetchAdminTickets,
      renderTickets,
      renderAdminTickets,
      replyToTicket,
      sendTicketMessage,
      deleteTicket,
      _isConfirmedTicketReplySuccess,
      _isConfirmedAdminReplySuccess,
      getTickets: () => tickets,
      setTickets: (v) => { tickets = v; },
      getAdminLoadState: () => _adminTicketsLoadState,
      getRecentlyDeleted: () => _recentlyDeletedTicketIds,
    };
    `
  );

  const instance = factory(
    { getElementById: (id) => getEl(id) },
    createMemoryStorage(),
    createMemoryStorage(),
    crypto.webcrypto,
    () => apiBase,
    () => adminFlag,
    () => opts.userId || '900001',
    async (urlPath, fetchOpts = {}) => {
      apiCalls.push({ path: urlPath, method: fetchOpts.method || 'GET', body: fetchOpts.body ? JSON.parse(fetchOpts.body) : null, headers: fetchOpts.headers || {} });
      return opts.apiHandler(urlPath, fetchOpts);
    },
    (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    (k) => k,
    (msg) => alerts.push(msg),
    () => confirmResult,
    { warn() {}, error() {}, log() {} },
    'en',
    () => {},
    (fn, ms, ...args) => { const h = setTimeout(fn, ms, ...args); if (h && typeof h.unref === 'function') h.unref(); return h; }
  );

  return {
    ...instance,
    elements,
    getEl,
    apiCalls,
    alerts,
    setAdmin(v) { adminFlag = v; },
  };
}

function instantiateAdminLoaderHarness(opts = {}) {
  const elements = new Map();
  function getEl(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        style: {},
        classList: {
          _set: new Set(),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          contains(c) { return this._set.has(c); },
        },
        addEventListener() {},
      });
    }
    return elements.get(id);
  }
  for (const id of [
    'admin-stats-grid',
    'admin-activity-list',
    'adm-maint-banner',
    'adm-maint-banner-title',
    'adm-maint-banner-sub',
    'admin-users-list',
    'admin-users-pagination',
    'admin-users-stats-grid',
    'admin-tickets-list',
    'admin-tickets-pagination',
    'vpn-purchases-body',
    'adm-section-label',
    'admin-content',
  ]) {
    getEl(id);
  }

  const stateSlice = extractBetween(
    ADMIN_JS,
    'let _currentAdminSection =',
    '// ─── Permission & Role System'
  );
  const helpersSlice = extractBetween(
    ADMIN_JS,
    'function adminSkeletonGrid(',
    'async function adminApiFetch('
  );
  const switchSlice = extractBetween(
    ADMIN_JS,
    'function switchAdminSection(',
    '// ─── Maintenance Mode Admin Controls'
  );
  const dashboardSlice = extractBetween(
    ADMIN_JS,
    'async function loadAdminDashboard()',
    '// ─── Admin Management'
  );
  const usersAndTicketsSlice = extractBetween(
    ADMIN_JS,
    'async function loadAdminUsers(',
    'var ADMIN_TICKET_REPLY_IDEM_STORAGE_KEY'
  );
  const vpnSlice = extractBetween(
    ADMIN_JS,
    "var _vpnPurchasesFilter = 'pending';",
    '// ── VPN Send Link Modal ──'
  );
  const vpnFilterOnly = extractBetween(
    ADMIN_JS,
    'function filterVpnPurchases(',
    '// Hook into admin section switcher'
  );

  const apiCalls = [];
  const winStub = {};

  const factory = new Function(
    'document',
    'window',
    'adminApiFetch',
    't',
    'console',
    'showAdminToast',
    '_adminCanAccessSection',
    '_adminSectionLabels',
    'closeAdminSidebar',
    'adminEscapeHtml',
    'adminEscapeJsId',
    'adminFormatDate',
    'adminFormatNumber',
    'adminEmpty',
    'adminBadge',
    'adminStatCardV2',
    'adminPagination',
    'loadAdminList',
    'loadAdminRewards',
    'loadAdminTransactions',
    'loadAdminReferrals',
    'loadRewardCenterOverview',
    'loadNpOverview',
    'loadAlertEconomyDashboard',
    'loadAlertEconomyConfigs',
    'loadAdvertisementsOverview',
    'loadAdminCampaigns',
    'loadAdminMembership',
    'loadMaintenanceSettings',
    'loadMaintenanceNotifTexts',
    'loadAdminSystemHealth',
    'loadAdminLogs',
    `
    ${stateSlice}
    ${helpersSlice}
    ${switchSlice}
    window.switchAdminSection = switchAdminSection;
    ${dashboardSlice}
    ${usersAndTicketsSlice}
    ${vpnSlice}
    ${vpnFilterOnly}
    return {
      switchAdminSection: (...args) => window.switchAdminSection(...args),
      loadAdminDashboard,
      loadDashboardMaintenanceBanner,
      loadAdminUsers,
      loadUsersStats,
      loadAdminTickets,
      fetchTicketReplies,
      loadVpnPurchases,
      filterVpnPurchases,
      getLoadToken: () => _adminLoadToken,
      getVpnFilter: () => _vpnPurchasesFilter,
    };
    `
  );

  const noop = () => {};
  const instance = factory(
    {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
    },
    winStub,
    async (urlPath, fetchOpts = {}) => {
      apiCalls.push(urlPath);
      return opts.apiHandler(urlPath, fetchOpts);
    },
    (k) => k,
    { warn() {}, error() {}, log() {} },
    noop,
    () => true,
    {},
    noop,
    (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    (s) => String(s == null ? '' : s),
    (d) => String(d || ''),
    (n) => String(n),
    (msg) => `<div class="adm-empty">${msg}</div>`,
    (label, color) => `<span class="badge-${color}">${label}</span>`,
    (val, label) => `<div class="stat-card">${label}:${val}</div>`,
    noop,
    noop, noop, noop, noop, noop, noop, noop, noop, noop, noop, noop, noop, noop, noop, noop
  );

  return {
    ...instance,
    elements,
    getEl,
    apiCalls,
  };
}

// ============================================================================
// Task 1 — Admin Ticket API Contract & UI Hydration
// ============================================================================

test('R1-T1-01: fetchAdminTickets paginates /api/admin/tickets, hydrates /replies with bounded concurrency (<=4), and maps fields', async () => {
  let activeReplies = 0;
  let maxConcurrentReplies = 0;

  const page1Tickets = Array.from({ length: 10 }, (_, i) => ({
    id: `t_${i + 1}`,
    user_id: String(1000 + i),
    user_name: `User ${i + 1}`,
    title: `Ticket ${i + 1}`,
    body: `Body ${i + 1}`,
    status: i % 2 === 0 ? 'open' : 'answered',
    created_at: '2026-11-18T00:00:00Z',
  }));
  const page2Tickets = [
    {
      id: 't_11',
      user_id: '1011',
      user_name: 'User 11',
      title: 'Ticket 11',
      body: 'Body 11',
      status: 'open',
      created_at: '2026-11-18T00:00:00Z',
    },
    {
      id: 't_12',
      user_id: '1012',
      user_name: 'User 12',
      title: 'Ticket 12',
      body: 'Body 12',
      status: 'closed',
      created_at: '2026-11-18T00:00:00Z',
    },
  ];

  const app = instantiateAppTicketHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/tickets?page=1&limit=100') {
        return { status: 'success', total: 12, page: 1, limit: 100, has_more: true, tickets: page1Tickets };
      }
      if (urlPath === '/api/admin/tickets?page=2&limit=100') {
        return { status: 'success', total: 12, page: 2, limit: 100, has_more: false, tickets: page2Tickets };
      }
      const m = urlPath.match(/^\/api\/admin\/tickets\/([^/]+)\/replies$/);
      if (m) {
        activeReplies++;
        if (activeReplies > maxConcurrentReplies) maxConcurrentReplies = activeReplies;
        await new Promise((r) => setTimeout(r, 8));
        activeReplies--;
        return {
          status: 'success',
          replies: [
            { id: `r_${m[1]}_1`, ticket_id: m[1], user_id: '1000', body: 'User follow-up', is_admin_reply: false, created_at: '2026-11-18T01:00:00Z' },
            { id: `r_${m[1]}_2`, ticket_id: m[1], user_id: '900001', body: `Admin answer ${m[1]}`, is_admin_reply: true, created_at: '2026-11-18T02:00:00Z' },
          ],
        };
      }
      throw new Error(`Unexpected endpoint: ${urlPath}`);
    },
  });

  await app.fetchAdminTickets();
  app.renderAdminTickets();

  assert.ok(!app.apiCalls.some((c) => c.path === '/api/tickets/all'), 'Must NOT call legacy /api/tickets/all');
  assert.strictEqual(app.getTickets().length, 12, 'Must combine paginated tickets from page 1 and page 2');
  assert.ok(maxConcurrentReplies >= 2 && maxConcurrentReplies <= 4, `Reply hydration concurrency must be bounded <= 4 (was ${maxConcurrentReplies})`);

  const first = app.getTickets()[0];
  assert.deepStrictEqual(first.replies, [
    { id: 'r_t_1_1', from: 'user', message: 'User follow-up', at: '2026-11-18T01:00:00Z' },
    { id: 'r_t_1_2', from: 'admin', message: 'Admin answer t_1', at: '2026-11-18T02:00:00Z' },
  ]);
  assert.strictEqual(app.getAdminLoadState().status, 'loaded');
  const html = app.getEl('admin-ticket-list').innerHTML;
  assert.ok(html.includes('Admin answer t_1'), 'Rendered admin tickets must display mapped replies');
  assert.ok(html.includes('Admin answer t_12'), 'Rendered admin tickets must include page 2 tickets');
});

test('R1-T1-02: fetchAdminTickets handles pagination errors and partial reply failures explicitly (never silent incomplete)', async () => {
  const appPageFail = instantiateAppTicketHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/tickets?page=1&limit=100') {
        return {
          status: 'success',
          total: 150,
          page: 1,
          limit: 100,
          has_more: true,
          tickets: [{ id: 't_1', user_id: '1', user_name: 'U1', title: 'T1', body: 'B1', status: 'open', created_at: '2026-11-18T00:00:00Z' }],
        };
      }
      if (urlPath === '/api/admin/tickets?page=2&limit=100') {
        throw new Error('HTTP 503');
      }
      throw new Error(`Unexpected: ${urlPath}`);
    },
  });

  await appPageFail.fetchAdminTickets();
  appPageFail.renderAdminTickets();
  assert.strictEqual(appPageFail.getAdminLoadState().status, 'error');
  assert.strictEqual(appPageFail.getTickets().length, 0);
  const errHtml = appPageFail.getEl('admin-ticket-list').innerHTML;
  assert.ok(errHtml.includes('adm_tk_load_error') && errHtml.includes('retry'), 'Page failure must show explicit error and retry button');
  assert.ok(!errHtml.includes('ticket_empty'), 'Page failure must NOT render empty state');

  const appReplyFail = instantiateAppTicketHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/tickets?page=1&limit=100') {
        return {
          status: 'success',
          total: 2,
          page: 1,
          limit: 100,
          has_more: false,
          tickets: [
            { id: 't_ok', user_id: '1', user_name: 'U1', title: 'OK', body: 'B1', status: 'open', created_at: '2026-11-18T00:00:00Z' },
            { id: 't_bad', user_id: '2', user_name: 'U2', title: 'BAD', body: 'B2', status: 'open', created_at: '2026-11-18T00:00:00Z' },
          ],
        };
      }
      if (urlPath === '/api/admin/tickets/t_ok/replies') {
        return { status: 'success', replies: [{ id: 'r1', ticket_id: 't_ok', user_id: '900001', body: 'Loaded reply', is_admin_reply: true, created_at: '2026-11-18T01:00:00Z' }] };
      }
      if (urlPath === '/api/admin/tickets/t_bad/replies') {
        throw new Error('Replies timeout');
      }
      throw new Error(`Unexpected: ${urlPath}`);
    },
  });

  await appReplyFail.fetchAdminTickets();
  appReplyFail.renderAdminTickets();
  assert.strictEqual(appReplyFail.getAdminLoadState().status, 'partial');
  assert.strictEqual(appReplyFail.getAdminLoadState().repliesFailedCount, 1);
  const partialHtml = appReplyFail.getEl('admin-ticket-list').innerHTML;
  assert.ok(partialHtml.includes('ticket-load-partial'), 'Must surface partial-load notice banner');
  assert.ok(partialHtml.includes('ticket-replies-error'), 'Must mark failed ticket thread instead of silently pretending 0 replies');
  assert.ok(partialHtml.includes('Loaded reply'));

  // Broken pagination claiming has_more: true with empty page -> truncated partial notice, never infinite loop
  const appBrokenPage = instantiateAppTicketHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/tickets?page=1&limit=100') {
        return {
          status: 'success',
          total: 50,
          page: 1,
          limit: 100,
          has_more: true,
          tickets: [{ id: 't_only', user_id: '1', user_name: 'U1', title: 'Only', body: 'B1', status: 'open', created_at: '2026-11-18T00:00:00Z' }],
        };
      }
      if (urlPath === '/api/admin/tickets?page=2&limit=100') {
        return { status: 'success', total: 50, page: 2, limit: 100, has_more: true, tickets: [] };
      }
      if (urlPath === '/api/admin/tickets/t_only/replies') {
        return { status: 'success', replies: [] };
      }
      throw new Error(`Unexpected: ${urlPath}`);
    },
  });
  await appBrokenPage.fetchAdminTickets();
  appBrokenPage.renderAdminTickets();
  assert.strictEqual(appBrokenPage.getAdminLoadState().truncated, true);
  assert.strictEqual(appBrokenPage.getAdminLoadState().status, 'partial');
  assert.ok(appBrokenPage.getEl('admin-ticket-list').innerHTML.includes('1/50'));
});

test('R1-T1-03: replyToTicket uses POST /api/admin/tickets/:id/reply + admin confirmation while user sendTicketMessage preserves strict confirmation', async () => {
  let mode = 'admin_string_msg';
  const app = instantiateAppTicketHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/tickets/t_1/reply') {
        if (mode === 'ambiguous_empty') return {};
        return { status: 'success', message: 'Reply sent' };
      }
      if (urlPath === '/api/admin/tickets?page=1&limit=100') {
        return { status: 'success', total: 0, page: 1, limit: 100, has_more: false, tickets: [] };
      }
      if (urlPath === '/api/tickets/t_1/messages') {
        return { status: 'success', message: 'Reply sent' };
      }
      throw new Error(`Unexpected path: ${urlPath}`);
    },
  });

  const adminTa = app.getEl('reply-t_1');
  adminTa.value = 'Admin reply text';
  const resAdmin = await app.replyToTicket('t_1');
  assert.deepStrictEqual(resAdmin, { status: 'success', message: 'Reply sent' });
  assert.strictEqual(adminTa.value, '', 'replyToTicket must clear draft on confirmed admin success');
  assert.strictEqual(app.apiCalls[0].path, '/api/admin/tickets/t_1/reply');
  assert.strictEqual(app.apiCalls[0].method, 'POST');
  assert.ok(app.apiCalls[0].headers['X-Idempotency-Key'], 'replyToTicket must preserve X-Idempotency-Key');

  mode = 'ambiguous_empty';
  adminTa.value = 'Retry admin draft';
  await app.replyToTicket('t_1');
  assert.strictEqual(adminTa.value, 'Retry admin draft', 'Ambiguous {} must keep admin draft');
  const firstKey = app.apiCalls.find((c) => c.body && c.body.message === 'Retry admin draft').body.client_message_id;
  mode = 'admin_string_msg';
  await app.replyToTicket('t_1');
  const secondKey = app.apiCalls[app.apiCalls.length - 2].body.client_message_id;
  assert.strictEqual(secondKey, firstKey, 'Retry after ambiguous admin response must reuse idempotency key');

  assert.strictEqual(app._isConfirmedTicketReplySuccess({ status: 'success', message: 'Reply sent' }), false);
  assert.strictEqual(app._isConfirmedAdminReplySuccess({ status: 'success', message: 'Reply sent' }), true);

  const userTa = app.getEl('ticket-msg-t_1');
  userTa.value = 'User follow-up message';
  await app.sendTicketMessage('t_1');
  assert.strictEqual(userTa.value, 'User follow-up message', 'User sendTicketMessage must NOT treat string-only message as confirmed success');
  assert.strictEqual(app.apiCalls.filter((c) => c.path === '/api/tickets/t_1/messages').length, 1);
});

test('R1-T1-04: deleteTicket separates admin (/api/admin/tickets/:id) vs user (/api/tickets/:id + optimistic removal) & documents backend permission contract', async () => {
  const app = instantiateAppTicketHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/tickets?page=1&limit=100') {
        return { status: 'success', total: 0, page: 1, limit: 100, has_more: false, tickets: [] };
      }
      return { status: 'success', deleted: true };
    },
  });

  app.setTickets([
    { id: 't_user', title: 'U', body: 'B', status: 'open' },
    { id: 't_adm', title: 'A', body: 'B', status: 'open' },
  ]);

  await app.deleteTicket('t_user');
  assert.strictEqual(app.apiCalls[0].path, '/api/tickets/t_user');
  assert.strictEqual(app.apiCalls[0].method, 'DELETE');
  assert.ok(app.getRecentlyDeleted().has('t_user'));
  assert.strictEqual(app.getTickets().some((x) => x.id === 't_user'), false);

  app.setAdmin(false);
  await app.deleteTicket('t_adm', true);
  assert.strictEqual(app.apiCalls.length, 1, 'Non-admin must NOT call /api/admin/tickets/:id when isAdminView === true');
  app.setAdmin(true);

  await app.deleteTicket('t_adm', true);
  assert.strictEqual(app.apiCalls[1].path, '/api/admin/tickets/t_adm');
  assert.strictEqual(app.apiCalls[1].method, 'DELETE');
  assert.strictEqual(app.apiCalls[2].path, '/api/admin/tickets?page=1&limit=100');

  // Verify backend RBAC contract without mutating backend:
  // B3a aligned handleDeleteTicket and /api/tickets/:id both on 'tickets.close',
  // while LEGACY_PERM_MAP preserves backward compatibility for 'manage_tickets'.
  assert.ok(ADMIN_CTRL_JS.includes("'manage_tickets':  ['tickets.view','tickets.reply','tickets.close']"));
  assert.match(ADMIN_CTRL_JS, /async function handleDeleteTicket\(request, env, ticketId\)\s*\{\s*const \{ error: authErr, admin \} = await requireAdmin\(request, env, 'tickets\.close'\);/);
  assert.ok(TICKETS_CTRL_JS.includes("await requireAdmin(request, env, 'tickets.close')"));
});

// ============================================================================
// Task 2 — Admin Loading Reliability (admin.js)
// ============================================================================

test('R1-T2-01: loadAdminDashboard & loadDashboardMaintenanceBanner discard stale success and stale error responses, and resolve activityList on error', async () => {
  let rejectDash1;
  let resolveBanner1;
  let dashAttempt = 0;

  const adm = instantiateAdminLoaderHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/dashboard') {
        dashAttempt++;
        if (dashAttempt === 1) {
          return new Promise((_res, rej) => { rejectDash1 = rej; });
        }
        throw new Error('Dashboard failed');
      }
      if (urlPath === '/api/system/status') {
        return new Promise((res) => { resolveBanner1 = res; });
      }
      return {};
    },
  });

  const pDash1 = adm.loadAdminDashboard();
  assert.ok(adm.getEl('admin-stats-grid').innerHTML.includes('adm-skeleton'));
  assert.ok(adm.getEl('admin-activity-list').innerHTML.includes('adm-skeleton'));

  adm.switchAdminSection('logs');
  adm.getEl('admin-stats-grid').innerHTML = 'NEWER_SECTION_STATE';
  adm.getEl('admin-activity-list').innerHTML = 'NEWER_ACTIVITY_STATE';
  adm.getEl('adm-maint-banner-title').textContent = 'NEWER_BANNER_TITLE';

  rejectDash1(new Error('Late dashboard failure'));
  resolveBanner1({ maintenance: { enabled: true, progress: 50 } });
  await pDash1;
  await Promise.resolve();

  assert.strictEqual(adm.getEl('admin-stats-grid').innerHTML, 'NEWER_SECTION_STATE', 'Stale dashboard error must NOT overwrite newer state');
  assert.strictEqual(adm.getEl('admin-activity-list').innerHTML, 'NEWER_ACTIVITY_STATE', 'Stale dashboard error must NOT overwrite activityList');
  assert.strictEqual(adm.getEl('adm-maint-banner-title').textContent, 'NEWER_BANNER_TITLE', 'Stale maintenance banner must NOT overwrite newer banner');

  adm.switchAdminSection('dashboard');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(adm.getEl('admin-stats-grid').innerHTML.includes('adm_act_load_failed'));
  assert.ok(adm.getEl('admin-activity-list').innerHTML.includes('adm_act_load_failed'), 'Dashboard failure must resolve activityList skeleton too');
  assert.ok(!adm.getEl('admin-activity-list').innerHTML.includes('adm-skeleton'));
});

test('R1-T2-02: loadDashboardMaintenanceBanner rapid reload protects against out-of-order responses within Dashboard', async () => {
  let resolveBanner1;
  let resolveBanner2;
  let bannerCalls = 0;

  const adm = instantiateAdminLoaderHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/system/status') {
        bannerCalls++;
        if (bannerCalls === 1) return new Promise((r) => { resolveBanner1 = r; });
        return new Promise((r) => { resolveBanner2 = r; });
      }
      return {};
    },
  });

  const p1 = adm.loadDashboardMaintenanceBanner();
  const p2 = adm.loadDashboardMaintenanceBanner();

  resolveBanner2({ maintenance: { enabled: false, progress: 0 } });
  await p2;
  assert.strictEqual(adm.getEl('adm-maint-banner-title').textContent, 'adm_maint_status_off_ok');
  assert.strictEqual(adm.getEl('adm-maint-banner').classList.contains('is-active'), false);

  resolveBanner1({ maintenance: { enabled: true, progress: 80 } });
  await p1;
  assert.strictEqual(adm.getEl('adm-maint-banner-title').textContent, 'adm_maint_status_off_ok', 'Older banner response must not overwrite newer state');
  assert.strictEqual(adm.getEl('adm-maint-banner').classList.contains('is-active'), false);
});

test('R1-T2-03: loadAdminUsers and loadAdminTickets ignore stale failures after section change and resolve skeletons on current failure', async () => {
  let rejectUsers1;
  let rejectTickets1;
  let userCalls = 0;
  let ticketCalls = 0;

  const adm = instantiateAdminLoaderHarness({
    apiHandler: async (urlPath) => {
      if (urlPath.startsWith('/api/admin/users')) {
        userCalls++;
        if (userCalls === 1) return new Promise((_r, rej) => { rejectUsers1 = rej; });
        throw new Error('Current users fail');
      }
      if (urlPath.startsWith('/api/admin/tickets')) {
        ticketCalls++;
        if (ticketCalls === 1) return new Promise((_r, rej) => { rejectTickets1 = rej; });
        throw new Error('Current tickets fail');
      }
      if (urlPath === '/api/admin/dashboard') return { stats: { total_users: 5 } };
      return {};
    },
  });

  const pUsers1 = adm.loadAdminUsers(1);
  adm.switchAdminSection('logs');
  adm.getEl('admin-users-list').innerHTML = 'SENTINEL_USERS';
  rejectUsers1(new Error('Late users fail'));
  await pUsers1;
  assert.strictEqual(adm.getEl('admin-users-list').innerHTML, 'SENTINEL_USERS');

  const pTickets1 = adm.loadAdminTickets(1);
  adm.switchAdminSection('logs');
  adm.getEl('admin-tickets-list').innerHTML = 'SENTINEL_TICKETS';
  rejectTickets1(new Error('Late tickets fail'));
  await pTickets1;
  assert.strictEqual(adm.getEl('admin-tickets-list').innerHTML, 'SENTINEL_TICKETS');

  await adm.loadAdminUsers(1);
  assert.ok(adm.getEl('admin-users-list').innerHTML.includes('adm_users_load_error'));
  assert.ok(!adm.getEl('admin-users-list').innerHTML.includes('adm-skeleton'));

  await adm.loadAdminTickets(1);
  assert.ok(adm.getEl('admin-tickets-list').innerHTML.includes('adm_tk_load_error'));
  assert.ok(!adm.getEl('admin-tickets-list').innerHTML.includes('adm-skeleton'));
});

test('R1-T2-04: loadVpnPurchases & filterVpnPurchases protect against out-of-order filter responses, section switches, and error loading resolution', async () => {
  let resolvePending;
  let resolveFulfilled;
  let rejectStaleSection;

  const adm = instantiateAdminLoaderHarness({
    apiHandler: async (urlPath) => {
      if (urlPath === '/api/admin/reward-purchases?status=pending') {
        return new Promise((r) => { resolvePending = r; });
      }
      if (urlPath === '/api/admin/reward-purchases?status=fulfilled') {
        return new Promise((r) => { resolveFulfilled = r; });
      }
      if (urlPath === '/api/admin/reward-purchases?status=cancelled') {
        return new Promise((_r, rej) => { rejectStaleSection = rej; });
      }
      if (urlPath === '/api/admin/reward-purchases') {
        return { status: 'invalid' };
      }
      return {};
    },
  });

  adm.filterVpnPurchases('pending', null);
  assert.ok(adm.getEl('vpn-purchases-body').innerHTML.includes('colspan="8"'), 'Loading row must use colspan="8"');
  adm.filterVpnPurchases('fulfilled', null);

  resolveFulfilled({
    status: 'success',
    purchases: [{ id: 2, user_id: '200', username: 'alice', plan_name: 'VPN 50GB', cost_ab: 100, duration_days: 30, tracking_id: 'TRK-NEW', created_at: '2026-11-18T00:00:00Z', status: 'fulfilled' }],
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(adm.getEl('vpn-purchases-body').innerHTML.includes('TRK-NEW'));

  resolvePending({
    status: 'success',
    purchases: [{ id: 1, user_id: '100', username: 'bob', plan_name: 'VPN 10GB', cost_ab: 50, duration_days: 7, tracking_id: 'TRK-OLD', created_at: '2026-11-18T00:00:00Z', status: 'pending' }],
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(adm.getEl('vpn-purchases-body').innerHTML.includes('TRK-NEW'), 'Newer fulfilled result must remain');
  assert.ok(!adm.getEl('vpn-purchases-body').innerHTML.includes('TRK-OLD'), 'Older pending response must NOT overwrite newer filter result');

  adm.filterVpnPurchases('cancelled', null);
  adm.switchAdminSection('logs');
  adm.getEl('vpn-purchases-body').innerHTML = 'SENTINEL_VPN';
  rejectStaleSection(new Error('Late cancelled fail'));
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(adm.getEl('vpn-purchases-body').innerHTML, 'SENTINEL_VPN');

  adm.filterVpnPurchases('all', null);
  await new Promise((r) => setTimeout(r, 0));
  const errRow = adm.getEl('vpn-purchases-body').innerHTML;
  assert.ok(errRow.includes('colspan="8"') && errRow.includes('adm-retry-btn') && errRow.includes('loadVpnPurchases'), 'Invalid VPN response must resolve loading with retry button');
});
