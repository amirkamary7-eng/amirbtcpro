/**
 * P3-H.33-B3a — Admin RBAC & Security Regression Suite
 *
 * Covers:
 *   1. Real worker.fetch RBAC routing across /api/admin/trigger-alerts,
 *      /api/admin/maintenance*, /api/admin/membership/*, /api/tickets/*,
 *      /api/admin/alert-economy/*, /api/admin/system-health, /api/admin/logs.
 *   2. Preserved super-admin-only restrictions: /api/admin-diag & PUT /api/admin/content/:type.
 *   3. Controller & repository fixes: inactive super_admin leak in handleIsAdmin,
 *      updateAdmin empty patch row lookup via getAdminById + 422 in handleUpdateAdmin,
 *      fail-closed membership requireAdminUser, Web Crypto SHA-256 (zero require('node:crypto')).
 *   4. Frontend admin.js permission matrix alignment + adminApiFetch idempotency-safe
 *      retry policy + bounded cold-start auth readiness without raw initData retention.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const WORKER_PATH = path.join(ROOT, 'worker-proxy.js');
const WORKER_SRC = fs.readFileSync(WORKER_PATH, 'utf8');
const ADMIN_CTRL_SRC = fs.readFileSync(path.join(ROOT, 'src/controllers/admin.js'), 'utf8');
const ADMIN_REPO_SRC = fs.readFileSync(path.join(ROOT, 'src/repositories/admin.js'), 'utf8');
const MEMBERSHIP_CTRL_SRC = fs.readFileSync(path.join(ROOT, 'src/controllers/membership.js'), 'utf8');
const TICKETS_CTRL_SRC = fs.readFileSync(path.join(ROOT, 'src/controllers/tickets.js'), 'utf8');
const ALERT_ECO_CTRL_SRC = fs.readFileSync(path.join(ROOT, 'src/controllers/alert_economy.js'), 'utf8');
const ADMIN_JS_SRC = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');
const I18N_SRC = fs.readFileSync(path.join(ROOT, 'i18n.js'), 'utf8');

function createMemoryKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, value); },
    async delete(key) { store.delete(key); },
    _store: store,
  };
}

function buildInitData(botToken, user, options = {}) {
  const entries = [
    ['auth_date', String(options.authDate ?? Math.floor(Date.now() / 1000))],
    ['query_id', 'AAHdF6IQAAAAAN0XohDhrOrc'],
    ['user', JSON.stringify(user)],
  ];
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const params = new URLSearchParams();
  for (const [k, v] of entries) params.set(k, v);
  params.set('hash', hash);
  return params.toString();
}

function loadWorkerWithAdmins(adminsList, opts = {}) {
  const source = WORKER_SRC;
  const sqlCalls = [];
  const notificationsSent = [];
  const adminRows = adminsList.map((a, idx) => ({
    id: a.id ?? idx + 1,
    telegram_id: String(a.telegram_id),
    role: a.role || 'admin',
    permissions: Array.isArray(a.permissions) ? a.permissions : [],
    active: a.active !== undefined ? Boolean(a.active) : true,
    created_at: a.created_at || '2026-01-01T00:00:00Z',
    created_by: a.created_by || '831704732',
  }));
  const ticketRow = opts.ticketRow || {
    id: 77,
    user_id: '555000111',
    title: 'Help',
    message: 'Need help',
    status: 'open',
    created_at: '2026-01-01T00:00:00Z',
  };

  async function mockQuery(sql, params = []) {
    sqlCalls.push({ sql: String(sql || ''), params });
    const s = String(sql || '').toLowerCase();

    if (s.includes('from admins') && s.includes('where telegram_id =')) {
      const tid = String(params[0]);
      const found = adminRows.find((r) => String(r.telegram_id) === tid);
      return { rows: found ? [found] : [] };
    }
    if (s.includes('from admins') && s.includes('where id =')) {
      const numId = Number(params[0]);
      const found = adminRows.find((r) => Number(r.id) === numId);
      return { rows: found ? [found] : [] };
    }
    if (s.includes('from admins')) {
      return { rows: adminRows };
    }
    if (s.includes('from tickets') && s.includes('where id =')) {
      return { rows: Number(params[0]) === ticketRow.id ? [ticketRow] : [] };
    }
    if (s.includes('from tickets')) {
      return { rows: [ticketRow] };
    }
    if (s.includes('update tickets') && s.includes('returning')) {
      return { rows: [{ ...ticketRow, status: 'answered', admin_reply: params[0] || '' }] };
    }
    if (s.includes('delete from tickets')) {
      return { rows: [{ id: ticketRow.id }], rowCount: 1 };
    }
    if (s.includes('from alert_economy_config')) {
      return { rows: [{ alert_type: 'price_alert', is_enabled: true, free_per_day: 3, premium_free_per_day: 10, cost_per_extra: 5 }] };
    }
    if (s.includes('update alert_economy_config') || (s.includes('insert into alert_economy_config') && s.includes('returning'))) {
      return { rows: [{ alert_type: 'price_alert', is_enabled: true, free_per_day: 5, cost_per_extra: 5 }] };
    }
    if (s.includes('from membership_requirements')) {
      return { rows: [{ id: 'req-1', version: 1, exchange_name: 'Bitunix', status: 'ACTIVE' }] };
    }
    if (s.includes('from notifications') && s.includes('returning')) {
      notificationsSent.push({ sql: s, params });
      return { rows: [{ id: 'notif-1' }] };
    }
    if (s.includes('count(*)')) {
      return { rows: [{ count: 0, total: 0, c: 0, active: 0, pending: 0 }] };
    }
    return { rows: [], rowCount: 0 };
  }

  class MockPool {
    async query(sql, params) { return mockQuery(sql, params); }
    async connect() {
      return {
        async query(sql, params) { return mockQuery(sql, params); },
        release() {},
      };
    }
    end() { return Promise.resolve(); }
  }

  const defaultMocks = {
    'pg': { Pool: MockPool },
    '@neondatabase/serverless': {
      Pool: MockPool,
      neon: function () {
        const fn = async () => [];
        fn.query = mockQuery;
        fn.transaction = async (cb) => cb({ query: mockQuery });
        return fn;
      },
    },
  };

  const localModuleCache = {};
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(defaultMocks, id)) return defaultMocks[id];
    if (localModuleCache[id]) return localModuleCache[id];
    return require(id);
  };

  const localImportRe = /import\s+(?:\{([^}]*)\}|\*\s+as\s+(\w+)|(\w+))\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g;
  let localMatch;
  while ((localMatch = localImportRe.exec(source)) !== null) {
    const importPath = localMatch[4];
    if (localModuleCache[importPath]) continue;
    const resolvedPath = path.resolve(path.dirname(WORKER_PATH), importPath);
    let modSource = fs.readFileSync(resolvedPath, 'utf8');
    modSource = modSource
      .replace(/import\s+\{([^}]*)\}\s+from\s+['"]node:([^'"]+)['"];?/g, (_, named, mod) => `const { ${named} } = require('node:${mod}');`)
      .replace(/export\s+async\s+function\s+(\w+)/g, 'module.exports.$1 = async function $1')
      .replace(/export\s+function\s+(\w+)/g, 'module.exports.$1 = function $1')
      .replace(/export\s+default\s+/g, 'module.exports.default = ')
      .replace(/export\s+const\s+(\w+)\s*=/g, 'module.exports.$1 =')
      .replace(/export\s+let\s+(\w+)\s*=/g, 'module.exports.$1 =')
      .replace(/export\s+var\s+(\w+)\s*=/g, 'module.exports.$1 =')
      .replace(/export\s+\{\s*(\w+)\s*\};?/g, 'module.exports.$1 = $1;');
    const mod = { exports: {} };
    new Function('require', 'module', 'exports',
      'console.log = () => {}; console.warn = () => {}; console.error = () => {};\n' + modSource
    )(localRequire, mod, mod.exports);
    localModuleCache[importPath] = mod.exports;
  }

  const transformed = source
    .replace("import { createHmac, timingSafeEqual } from 'node:crypto';", "const { createHmac, timingSafeEqual } = require('node:crypto');")
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"]node:([^'"]+)['"];?/g, (_, named, mod) => `const { ${named} } = require('node:${mod}');`)
    .replace("import { Pool as NeonPool, neon } from '@neondatabase/serverless';", "const { Pool: NeonPool, neon } = require('@neondatabase/serverless');")
    .replace("import { Pool as PgPool } from 'pg';", "const { Pool: PgPool } = require('pg');")
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, named, p) => `const { ${named} } = require('${p}');`)
    .replace(/import\s+\*\s+as\s+(\w+)\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, name, p) => `const ${name} = require('${p}');`)
    .replace(/import\s+(\w+)\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, name, p) => `const ${name} = require('${p}');`)
    .replace('export default {', 'module.exports = {')
    .replace(/export\s+\{\s*(\w+)\s*\};?/g, 'module.exports.$1 = $1;');

  const mod = { exports: {} };
  new Function('require', 'module', 'exports',
    'console.log = () => {}; console.warn = () => {}; console.error = () => {};\n' + transformed
  )(localRequire, mod, mod.exports);
  return { worker: mod.exports, sqlCalls, notificationsSent };
}

function createWorkerEnv(overrides = {}) {
  return {
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    ADMIN_TELEGRAM_ID: '831704732',
    DATABASE_URL: 'postgres://mock:mock@localhost:5432/mock',
    APP_ENV: 'production',
    ALERTS_CRON_SHARED_SECRET: 'cron-secret-value-123456',
    REQUIRED_CHANNEL: '',
    APP_CACHE: createMemoryKv(),
    RATE_LIMITS: createMemoryKv(),
    JOIN_CACHE: createMemoryKv(),
    SESSION_CACHE: createMemoryKv(),
    ...overrides,
  };
}

async function sendReq(worker, env, method, pathname, { initData, body, headers } = {}) {
  const h = new Headers(headers || {});
  if (initData) h.set('X-Telegram-Init-Data', initData);
  const init = { method, headers: h };
  if (body !== undefined) {
    if (!h.has('Content-Type')) h.set('Content-Type', 'application/json');
    init.body = JSON.stringify(body);
  }
  const req = new Request('https://worker.example.com' + pathname, init);
  const res = await worker.fetch(req, env, { waitUntil: () => {} });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

function loadExportedFactory(src, fnName) {
  const cleaned = src
    .replace(new RegExp(`export\\s+(?:async\\s+)?function\\s+${fnName}`), `function ${fnName}`);
  const out = {};
  new Function('exports', `${cleaned}; exports.${fnName} = ${fnName};`)(out);
  return out[fnName];
}

const ENV_SUPER_USER = { id: 831704732, first_name: 'Super' };
const ALERTS_ADMIN = { id: 1001, first_name: 'Alerts' };
const MEM_ADMIN = { id: 1002, first_name: 'Membership' };
const TICKET_VIEW_ADMIN = { id: 1003, first_name: 'TicketView' };
const TICKET_REPLY_ADMIN = { id: 1004, first_name: 'TicketReply' };
const TICKET_CLOSE_ADMIN = { id: 1005, first_name: 'TicketClose' };
const MAINT_ADMIN = { id: 1006, first_name: 'Maint' };
const HEALTH_ADMIN = { id: 1007, first_name: 'Health' };
const LOGS_ADMIN = { id: 1008, first_name: 'Logs' };
const INACTIVE_SUPER_ADMIN = { id: 1009, first_name: 'InactiveSuper' };
const WILDCARD_DB_ADMIN = { id: 1010, first_name: 'WildcardDb' };
const REGULAR_USER = { id: 555000111, first_name: 'User' };

const DB_ADMINS = [
  { id: 1, telegram_id: '1001', role: 'market_analyst', permissions: ['market.alerts'], active: true },
  { id: 2, telegram_id: '1002', role: 'administrator', permissions: ['membership.manage'], active: true },
  { id: 3, telegram_id: '1003', role: 'moderator', permissions: ['tickets.view'], active: true },
  { id: 4, telegram_id: '1004', role: 'support_agent', permissions: ['tickets.view', 'tickets.reply'], active: true },
  { id: 5, telegram_id: '1005', role: 'moderator', permissions: ['tickets.view', 'tickets.close'], active: true },
  { id: 6, telegram_id: '1006', role: 'administrator', permissions: ['system.maintenance'], active: true },
  { id: 7, telegram_id: '1007', role: 'administrator', permissions: ['system.settings'], active: true },
  { id: 8, telegram_id: '1008', role: 'administrator', permissions: ['system.logs'], active: true },
  { id: 9, telegram_id: '1009', role: 'super_admin', permissions: ['*'], active: false },
  { id: 10, telegram_id: '1010', role: 'super_admin', permissions: ['*'], active: true },
];

// ============================================================================
// 1. /api/admin/trigger-alerts (Decision #1)
// ============================================================================

test('B3A-TRIGGER-01: /api/admin/trigger-alerts permits active DB admin with market.alerts and X-Cron-Secret, rejects inactive & non-alerts admins', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  const cronRes = await sendReq(worker, env, 'POST', '/api/admin/trigger-alerts', {
    headers: { 'X-Cron-Secret': env.ALERTS_CRON_SHARED_SECRET },
  });
  assert.notEqual(cronRes.status, 401);
  assert.notEqual(cronRes.status, 403);

  const dbAdminRes = await sendReq(worker, env, 'POST', '/api/admin/trigger-alerts', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, ALERTS_ADMIN),
  });
  assert.notEqual(dbAdminRes.status, 401, 'active DB admin with market.alerts must be permitted');
  assert.notEqual(dbAdminRes.status, 403);

  const wrongPermRes = await sendReq(worker, env, 'POST', '/api/admin/trigger-alerts', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_VIEW_ADMIN),
  });
  assert.equal(wrongPermRes.status, 401, 'DB admin without market.alerts must be rejected');

  const inactiveRes = await sendReq(worker, env, 'POST', '/api/admin/trigger-alerts', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, INACTIVE_SUPER_ADMIN),
  });
  assert.equal(inactiveRes.status, 401, 'inactive DB admin must be rejected');
});

// ============================================================================
// 2. Preserved super-admin-only restrictions (Decisions #2 & #4)
// ============================================================================

test('B3A-SUPER-01: /api/admin-diag stays restricted to env-configured super-admin only (rejects DB admins)', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  const envRes = await sendReq(worker, env, 'GET', '/api/admin-diag', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, ENV_SUPER_USER),
  });
  assert.equal(envRes.status, 200);

  const dbWildcardRes = await sendReq(worker, env, 'GET', '/api/admin-diag', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, WILDCARD_DB_ADMIN),
  });
  assert.equal(dbWildcardRes.status, 403, 'DB admin (not in env) must NOT access /api/admin-diag');

  const userRes = await sendReq(worker, env, 'GET', '/api/admin-diag', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, REGULAR_USER),
  });
  assert.equal(userRes.status, 403);
});

test('B3A-SUPER-02: PUT /api/admin/content/:type preserves intentional env super-admin-only restriction', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  const dbWildcardRes = await sendReq(worker, env, 'PUT', '/api/admin/content/about', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, WILDCARD_DB_ADMIN),
    body: { title: 'Test', sections: [] },
  });
  assert.equal(dbWildcardRes.status, 403, 'DB admin must NOT bypass super-admin-only /api/admin/content/:type');

  const envRes = await sendReq(worker, env, 'PUT', '/api/admin/content/about', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, ENV_SUPER_USER),
    body: { title: 'About', sections: [] },
  });
  assert.equal(envRes.status, 200);
});

// ============================================================================
// 3. Maintenance Routes (system.maintenance RBAC)
// ============================================================================

test('B3A-MAINT-01: /api/admin/maintenance and notif-texts permit active DB admin with system.maintenance, reject others', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  const okGet = await sendReq(worker, env, 'GET', '/api/admin/maintenance', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, MAINT_ADMIN),
  });
  assert.equal(okGet.status, 200);

  const okPut = await sendReq(worker, env, 'PUT', '/api/admin/maintenance', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, MAINT_ADMIN),
    body: { enabled: false },
  });
  assert.equal(okPut.status, 200);

  const okNotif = await sendReq(worker, env, 'GET', '/api/admin/maintenance/notif-texts', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, MAINT_ADMIN),
  });
  assert.equal(okNotif.status, 200);

  const deniedPerm = await sendReq(worker, env, 'GET', '/api/admin/maintenance', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_VIEW_ADMIN),
  });
  assert.equal(deniedPerm.status, 403);

  const deniedInactive = await sendReq(worker, env, 'PUT', '/api/admin/maintenance/notif-texts', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, INACTIVE_SUPER_ADMIN),
    body: { start_message: 'hi' },
  });
  assert.equal(deniedInactive.status, 403);
});

// ============================================================================
// 4. Membership Admin Routes (Decision #3 & #5)
// ============================================================================

test('B3A-MEM-01: Membership admin routes enforce membership.manage via requireAdmin (no fallback bypass)', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  const okRes = await sendReq(worker, env, 'GET', '/api/admin/membership/requirements', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, MEM_ADMIN),
  });
  assert.equal(okRes.status, 200);

  const noPermRes = await sendReq(worker, env, 'GET', '/api/admin/membership/requirements', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_VIEW_ADMIN),
  });
  assert.equal(noPermRes.status, 403);

  const inactiveRes = await sendReq(worker, env, 'GET', '/api/admin/membership/stats', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, INACTIVE_SUPER_ADMIN),
  });
  assert.equal(inactiveRes.status, 403);
});

test('B3A-MEM-02: createMembershipHandlers fails closed (403) if requireAdmin is missing (zero isAdminTelegramId fallback)', async () => {
  const createMembershipHandlers = loadExportedFactory(MEMBERSHIP_CTRL_SRC, 'createMembershipHandlers');
  const handlers = createMembershipHandlers({
    jsonResponse: (body, init) => ({ status: init?.status || 200, body }),
    authenticateTelegramRequest: async () => ({ user: { id: 831704732 }, error: null }),
    isAdminTelegramId: () => true, // MUST NOT grant access if requireAdmin is absent
    isDatabaseConfigured: () => true,
    readAppCache: async () => null,
    writeAppCache: async () => {},
    safeDbErrorResponse: (e) => ({ status: 503, body: { error: e.message } }),
    buildBodyFieldValidationError: (e) => ({ status: 422, body: e }),
    readJsonBody: async () => ({ payload: {}, error: null }),
    membershipRepo: { listRequirements: async () => [] },
    queryDbTransaction: async () => [],
  });
  const req = new Request('https://worker.example.com/api/admin/membership/requirements');
  const res = await handlers.handleListRequirements(req, {});
  assert.equal(res.status, 403);
});

// ============================================================================
// 5. Tickets RBAC + Owner Delete + Alert Economy + System Health/Logs
// ============================================================================

test('B3A-TICKETS-01: /api/tickets/all, reply, delete enforce tickets.view / tickets.reply / owner-or-tickets.close', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const joinMap = {
    'join:1001': '1',
    'join:1003': '1',
    'join:1004': '1',
    'join:1005': '1',
    'join:1009': '1',
    'join:555000111': '1',
  };
  const env = createWorkerEnv({ JOIN_CACHE: createMemoryKv(joinMap) });

  assert.equal((await sendReq(worker, env, 'GET', '/api/tickets/all', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_VIEW_ADMIN),
  })).status, 200);

  assert.equal((await sendReq(worker, env, 'GET', '/api/tickets/all', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, ALERTS_ADMIN),
  })).status, 403);

  assert.equal((await sendReq(worker, env, 'POST', '/api/tickets/77/reply', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_VIEW_ADMIN),
    body: { message: 'Cannot reply with view only' },
  })).status, 403);

  assert.equal((await sendReq(worker, env, 'POST', '/api/tickets/77/reply', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_REPLY_ADMIN),
    body: { message: 'Valid reply via Web Crypto hash' },
  })).status, 200);

  // Non-owner admin with only tickets.view cannot delete another user ticket
  assert.equal((await sendReq(worker, env, 'DELETE', '/api/tickets/77', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_VIEW_ADMIN),
  })).status, 403);

  // Inactive admin cannot delete another user ticket
  assert.equal((await sendReq(worker, env, 'DELETE', '/api/tickets/77', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, INACTIVE_SUPER_ADMIN),
  })).status, 403);

  // Admin with tickets.close can delete
  assert.equal((await sendReq(worker, env, 'DELETE', '/api/tickets/77', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, TICKET_CLOSE_ADMIN),
  })).status, 200);

  // Ticket owner (regular user) can still delete their own ticket
  assert.equal((await sendReq(worker, env, 'DELETE', '/api/tickets/77', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, REGULAR_USER),
  })).status, 200);
});

test('B3A-ALERTS-01: Alert economy enforces market.alerts (NOT manage_rewards / wallet.reward)', async () => {
  const walletOnlyAdmin = { id: 1011, telegram_id: '1011', role: 'wallet_manager', permissions: ['wallet.reward', 'manage_rewards'], active: true };
  const { worker } = loadWorkerWithAdmins([...DB_ADMINS, walletOnlyAdmin]);
  const env = createWorkerEnv();

  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/alert-economy/configs', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, ALERTS_ADMIN),
  })).status, 200);

  assert.equal((await sendReq(worker, env, 'PUT', '/api/admin/alert-economy/configs/price_alert', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, ALERTS_ADMIN),
    body: { free_per_day: 5 },
  })).status, 200);

  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/alert-economy/configs', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, walletOnlyAdmin),
  })).status, 403);

  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/alert-economy/dashboard', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, walletOnlyAdmin),
  })).status, 403);

  assert.ok(!ALERT_ECO_CTRL_SRC.includes('manage_rewards'), 'manage_rewards must be removed from alert_economy.js');
});

test('B3A-SYSTEM-01: /api/admin/system-health requires system.settings and /api/admin/logs requires system.logs', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/system-health', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, HEALTH_ADMIN),
  })).status, 200);
  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/system-health', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, LOGS_ADMIN),
  })).status, 403);

  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/logs', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, LOGS_ADMIN),
  })).status, 200);
  assert.equal((await sendReq(worker, env, 'GET', '/api/admin/logs', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, HEALTH_ADMIN),
  })).status, 403);
});

// ============================================================================
// 6. Admin Controller & Repo Bugs (AC 6, AC 7, Web Crypto)
// ============================================================================

test('B3A-CTRL-01: handleIsAdmin never exposes is_super=true / role / permissions for inactive DB super_admin', async () => {
  const { worker } = loadWorkerWithAdmins(DB_ADMINS);
  const env = createWorkerEnv();

  const res = await sendReq(worker, env, 'GET', '/api/admin/is-admin', {
    initData: buildInitData(env.TELEGRAM_BOT_TOKEN, INACTIVE_SUPER_ADMIN),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.is_admin, false);
  assert.equal(res.body.is_super, false);
  assert.equal(res.body.reason, 'admin_inactive');
  assert.equal(res.body.role, null);
  assert.deepEqual(res.body.permissions, []);
});

test('B3A-REPO-01: adminRepo.updateAdmin with empty patch resolves by id via getAdminById (NOT telegram_id)', async () => {
  const createAdminRepository = loadExportedFactory(ADMIN_REPO_SRC, 'createAdminRepository');
  const queries = [];
  const repo = createAdminRepository({
    queryDb: async (_env, sql, params) => {
      queries.push({ sql: String(sql), params });
      if (String(sql).includes('WHERE id = $1')) {
        return { rows: [{ id: 42, telegram_id: '777888999', role: 'moderator', permissions: ['tickets.view'], active: true, created_at: '2026-01-01', created_by: '831704732' }] };
      }
      return { rows: [] };
    },
    queryDbDirect: async () => ({ rows: [] }),
    normalizeOptionalString: (s) => (s == null ? null : String(s).trim()),
    isAdminTelegramId: () => false,
  });

  const row = await repo.updateAdmin({}, 42, {});
  assert.ok(row, 'updateAdmin({}, 42, {}) must resolve the row by id');
  assert.equal(row.id, 42);
  assert.equal(row.telegram_id, '777888999');
  assert.equal(queries.length, 1);
  assert.ok(queries[0].sql.includes('WHERE id = $1'), 'empty update patch must query WHERE id = $1');
  assert.ok(!queries[0].sql.includes('WHERE telegram_id'), 'empty update patch must NOT query WHERE telegram_id');
});

test('B3A-CTRL-02: handleUpdateAdmin rejects empty update patch with 422 without logging no-op audit entry', async () => {
  const createAdminHandlers = loadExportedFactory(ADMIN_CTRL_SRC, 'createAdminHandlers');
  const logged = [];
  const handlers = createAdminHandlers({
    jsonResponse: (body, init) => ({ status: init?.status || 200, body }),
    authenticateTelegramRequest: async () => ({ user: { id: 831704732 }, error: null }),
    optionalTelegramAuth: async () => ({ user: null }),
    readJsonBody: async () => ({ payload: {}, error: null }),
    safeDbErrorResponse: (e) => ({ status: 503, body: { error: e.message } }),
    safeError: (_s, e) => String(e),
    buildBodyFieldValidationError: (field, type, msg) => ({ detail: [{ loc: ['body', field], type, msg }] }),
    isDatabaseConfigured: () => true,
    isAdminTelegramId: (_env, id) => String(id) === '831704732',
    getAdminIds: () => ['831704732'],
    sendTelegramMessage: async () => {},
    normalizeOptionalString: (s) => (s == null ? null : String(s).trim()),
    adminRepo: {
      isSuperAdmin: (_env, id) => String(id) === '831704732',
      listAdmins: async () => [{ id: 5, telegram_id: '2002', role: 'support_agent', permissions: ['tickets.view'], active: true }],
      updateAdmin: async () => { throw new Error('updateAdmin should not be called for empty patch'); },
      logAdminAction: async (_env, entry) => { logged.push(entry); },
    },
    isUserRateLimited: async () => false,
  });

  const res = await handlers.handleUpdateAdmin(new Request('https://x/api/admin/admins/5', { method: 'PUT' }), {}, '5');
  assert.equal(res.status, 422);
  assert.equal(logged.length, 0);
});

test('B3A-ESM-01: ESM controllers contain zero require() / node:crypto references', () => {
  assert.ok(!ADMIN_CTRL_SRC.includes("require('node:crypto')") && !ADMIN_CTRL_SRC.includes('require("node:crypto")'),
    'src/controllers/admin.js must use Web Crypto instead of require(node:crypto)');
  assert.ok(!TICKETS_CTRL_SRC.includes("require('node:crypto')") && !TICKETS_CTRL_SRC.includes('require("node:crypto")'),
    'src/controllers/tickets.js must use Web Crypto instead of require(node:crypto)');
});

// ============================================================================
// 7. Frontend admin.js Permission Matrix & adminApiFetch (AC 8, 9, 10)
// ============================================================================

function loadAdminMatrix(lang = 'fa') {
  const i18nCtx = new Function(`${I18N_SRC}; currentLang = ${JSON.stringify(lang)}; return { t, currentLang };`)();
  const permsBlock = ADMIN_JS_SRC.slice(
    ADMIN_JS_SRC.indexOf('const ADMIN_PERMISSIONS = {'),
    ADMIN_JS_SRC.indexOf('function adminEscapeHtml')
  );
  return new Function('t', 'currentLang', '_adminData', `${permsBlock}; return { ADMIN_PERMISSIONS, ADMIN_ROLES, ADMIN_SECTION_PERMS, _adminHasPerm, _adminCanAccessSection };`)(
    i18nCtx.t,
    i18nCtx.currentLang,
    { is_admin: true, is_super: false, permissions: [] }
  );
}

test('B3A-FE-01: admin.js permission matrix includes campaigns.*, membership.manage, vpn-purchases & gates sections properly', () => {
  for (const lang of ['fa', 'en']) {
    const m = loadAdminMatrix(lang);
    assert.ok(m.ADMIN_PERMISSIONS['campaigns.view'], `${lang}: campaigns.view in ADMIN_PERMISSIONS`);
    assert.ok(m.ADMIN_PERMISSIONS['campaigns.manage'], `${lang}: campaigns.manage in ADMIN_PERMISSIONS`);
    assert.ok(m.ADMIN_PERMISSIONS['membership.manage'], `${lang}: membership.manage in ADMIN_PERMISSIONS`);
    assert.ok(m.ADMIN_ROLES.administrator.permissions.includes('campaigns.view'));
    assert.ok(m.ADMIN_ROLES.administrator.permissions.includes('campaigns.manage'));
    assert.ok(m.ADMIN_ROLES.administrator.permissions.includes('membership.manage'));
    assert.ok(m.ADMIN_ROLES.marketing_manager.permissions.includes('campaigns.view'));
    assert.ok(m.ADMIN_ROLES.marketing_manager.permissions.includes('campaigns.manage'));
    assert.deepEqual(m.ADMIN_SECTION_PERMS['campaigns'], ['campaigns.view', 'campaigns.manage']);
    assert.deepEqual(m.ADMIN_SECTION_PERMS['membership'], ['membership.manage']);
    assert.deepEqual(m.ADMIN_SECTION_PERMS['vpn-purchases'], ['wallet.view', 'wallet.manage']);
    assert.deepEqual(m.ADMIN_SECTION_PERMS['alert-economy'], ['market.alerts']);
  }

  // Behavioral _adminCanAccessSection check with restricted support_agent permissions
  const permsBlock = ADMIN_JS_SRC.slice(
    ADMIN_JS_SRC.indexOf('const ADMIN_PERMISSIONS = {'),
    ADMIN_JS_SRC.indexOf('function adminEscapeHtml')
  );
  const i18nCtx = new Function(`${I18N_SRC}; return { t, currentLang };`)();
  const check = new Function('t', 'currentLang', '_adminData', `${permsBlock}; return { can: _adminCanAccessSection, has: _adminHasPerm };`)(
    i18nCtx.t,
    'en',
    { is_admin: true, is_super: false, permissions: ['tickets.view', 'tickets.reply'] }
  );
  assert.equal(check.can('dashboard'), true);
  assert.equal(check.can('tickets'), true);
  assert.equal(check.can('membership'), false, 'support_agent must NOT see membership section');
  assert.equal(check.can('vpn-purchases'), false, 'support_agent must NOT see vpn-purchases section');
  assert.equal(check.can('campaigns'), false, 'support_agent must NOT see campaigns section');
});

function loadAdminApiFetchSandbox({ getTelegramInitData, ensureTelegramAuthReady, fetchImpl }) {
  const fnBlock = ADMIN_JS_SRC.slice(
    ADMIN_JS_SRC.indexOf('async function adminApiFetch(path, options = {}) {'),
    ADMIN_JS_SRC.indexOf('// Make adminApiFetch available globally')
  );
  const localStorageWrites = [];
  const sessionStorageWrites = [];
  const sandbox = {
    API_BASE: 'https://api.example.com',
    Headers,
    AbortController,
    setTimeout: (fn) => { return 0; },
    clearTimeout: () => {},
    Promise,
    Error,
    getTelegramInitData,
    ensureTelegramAuthReady,
    fetch: fetchImpl,
    localStorage: { setItem: (k, v) => localStorageWrites.push([k, v]), getItem: () => null },
    sessionStorage: { setItem: (k, v) => sessionStorageWrites.push([k, v]), getItem: () => null },
  };
  // Fast zero-delay promise backoff inside sandbox
  const patchedBlock = fnBlock.replace(/setTimeout\(r,\s*delay\)/g, 'r()');
  const factory = new vm.Script(`${patchedBlock}; adminApiFetch;`);
  const ctx = vm.createContext(sandbox);
  const adminApiFetch = factory.runInContext(ctx);
  return { adminApiFetch, ctx, localStorageWrites, sessionStorageWrites };
}

test('B3A-FE-02: adminApiFetch retries GET (3x), NEVER auto-retries POST/PUT/DELETE without X-Idempotency-Key, retries POST WITH X-Idempotency-Key', async () => {
  // 1. GET retries 3 times on 503 then succeeds
  let getCalls = 0;
  {
    const { adminApiFetch } = loadAdminApiFetchSandbox({
      getTelegramInitData: () => 'tg_init_12345678901234567890',
      fetchImpl: async () => {
        getCalls++;
        if (getCalls < 3) return new Response(JSON.stringify({ detail: 'Temporary' }), { status: 503 });
        return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
      },
    });
    const out = await adminApiFetch('/api/admin/dashboard');
    assert.equal(out.status, 'success');
    assert.equal(getCalls, 3);
  }

  // 2. POST/PUT/DELETE without X-Idempotency-Key MUST execute exactly 1 attempt
  for (const method of ['POST', 'PUT', 'DELETE']) {
    let mutCalls = 0;
    const { adminApiFetch } = loadAdminApiFetchSandbox({
      getTelegramInitData: () => 'tg_init_12345678901234567890',
      fetchImpl: async () => {
        mutCalls++;
        return new Response(JSON.stringify({ detail: 'Server Error' }), { status: 503 });
      },
    });
    await assert.rejects(() => adminApiFetch('/api/admin/admins', { method, body: '{}' }));
    assert.equal(mutCalls, 1, `${method} without X-Idempotency-Key must NOT auto-retry`);
  }

  // 3. POST WITH X-Idempotency-Key (even via Headers object) retries up to 3 times with identical key
  let idemCalls = 0;
  const seenKeys = [];
  {
    const { adminApiFetch } = loadAdminApiFetchSandbox({
      getTelegramInitData: () => 'tg_init_12345678901234567890',
      fetchImpl: async (_url, opts) => {
        idemCalls++;
        seenKeys.push(new Headers(opts.headers).get('X-Idempotency-Key'));
        if (idemCalls < 3) return new Response('err', { status: 503 });
        return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
      },
    });
    const res = await adminApiFetch('/api/admin/tickets/1/reply', {
      method: 'POST',
      headers: new Headers({ 'X-Idempotency-Key': 'tkadm_key_1' }),
      body: JSON.stringify({ message: 'hi' }),
    });
    assert.equal(res.status, 'success');
    assert.equal(idemCalls, 3);
    assert.deepEqual(seenKeys, ['tkadm_key_1', 'tkadm_key_1', 'tkadm_key_1']);
  }
});

test('B3A-FE-03: adminApiFetch waits boundedly for auth readiness, reads initData dynamically, and never retains raw initData', async () => {
  const SECRET_INIT_DATA = 'user=%7B%22id%22%3A831704732%7D&hash=raw_secret_initdata_token';
  let currentInitData = '';
  let waitCalls = 0;
  const sentHeaders = [];

  const { adminApiFetch, ctx, localStorageWrites, sessionStorageWrites } = loadAdminApiFetchSandbox({
    getTelegramInitData: () => currentInitData,
    ensureTelegramAuthReady: async () => {
      waitCalls++;
      currentInitData = SECRET_INIT_DATA;
      return true;
    },
    fetchImpl: async (_url, opts) => {
      sentHeaders.push(opts.headers['X-Telegram-Init-Data'] || '');
      return new Response(JSON.stringify({ status: 'success', is_admin: true }), { status: 200 });
    },
  });

  const data = await adminApiFetch('/api/admin/is-admin');
  assert.equal(data.is_admin, true);
  assert.equal(waitCalls, 1, 'should await bounded auth readiness when initData starts empty');
  assert.deepEqual(sentHeaders, [SECRET_INIT_DATA]);
  assert.equal(localStorageWrites.length, 0);
  assert.equal(sessionStorageWrites.length, 0);
  // Ensure sandbox globals did not capture raw initData
  for (const [k, v] of Object.entries(ctx)) {
    if (typeof v === 'string') {
      assert.ok(!v.includes('raw_secret_initdata_token'), `global ${k} must not retain raw initData`);
    }
  }

  // Also check 401 transition retry (at most 1 bounded retry if refreshed token differs)
  let stage = 0;
  let initVal = 'stale_init_data_payload_123456';
  let refreshCalls = 0;
  const attempts = [];
  const sb2 = loadAdminApiFetchSandbox({
    getTelegramInitData: () => initVal,
    ensureTelegramAuthReady: async () => {
      refreshCalls++;
      initVal = 'fresh_init_data_payload_789012';
      return true;
    },
    fetchImpl: async (_url, opts) => {
      stage++;
      attempts.push(opts.headers['X-Telegram-Init-Data']);
      if (stage === 1) return new Response(JSON.stringify({ detail: 'Expired' }), { status: 401 });
      return new Response(JSON.stringify({ status: 'success' }), { status: 200 });
    },
  });
  const res2 = await sb2.adminApiFetch('/api/admin/dashboard');
  assert.equal(res2.status, 'success');
  assert.equal(refreshCalls, 1);
  assert.deepEqual(attempts, ['stale_init_data_payload_123456', 'fresh_init_data_payload_789012']);
});
