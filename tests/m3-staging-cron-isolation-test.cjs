'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const WORKER_PATH = path.join(ROOT, 'worker-proxy.js');
const WRANGLER_PATH = path.join(ROOT, 'wrangler.jsonc');

function loadEsmModule(relPath) {
  const absPath = path.resolve(ROOT, relPath);
  let ms = fs.readFileSync(absPath, 'utf8');
  ms = ms
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"]node:([^'"]+)['"];?/g, (_, named, mod) => `const { ${named} } = require('node:${mod}');`)
    .replace(/export\s+async\s+function\s+(\w+)/g, 'module.exports.$1 = async function $1')
    .replace(/export\s+function\s+(\w+)/g, 'module.exports.$1 = function $1')
    .replace(/export\s+default\s+/g, 'module.exports.default = ')
    .replace(/export\s+const\s+(\w+)\s*=/g, 'module.exports.$1 =')
    .replace(/export\s+let\s+(\w+)\s*=/g, 'module.exports.$1 =')
    .replace(/export\s+var\s+(\w+)\s*=/g, 'module.exports.$1 =')
    .replace(/export\s+\{\s*(\w+)\s*\};?/g, 'module.exports.$1 = $1;');
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', ms)(require, mod, mod.exports);
  return mod.exports;
}

function loadWorker() {
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  const defaultMocks = {
    'pg': {
      Pool: class {
        async query() { return { rows: [] }; }
        async connect() { return { async query() { return { rows: [] }; }, release() {} }; }
        end() { return Promise.resolve(); }
      },
    },
    '@neondatabase/serverless': {
      Pool: class Pool {
        async query() { return { rows: [] }; }
        async connect() { return { async query() { return { rows: [] }; }, release() {} }; }
        end() { return Promise.resolve(); }
      },
      neon: function () {
        const f = async () => [];
        f.query = async () => ({ rows: [] });
        f.transaction = async (cb) => cb({ query: f.query });
        return f;
      },
    },
  };
  const lmc = {};
  const lr = (id) => {
    if (defaultMocks[id]) return defaultMocks[id];
    if (lmc[id]) return lmc[id];
    return require(id);
  };
  const lire = /import\s+(?:\{([^}]*)\}|\*\s+as\s+(\w+)|(\w+))\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g;
  let m;
  while ((m = lire.exec(source)) !== null) {
    const ip = m[4];
    if (lmc[ip]) continue;
    lmc[ip] = loadEsmModule(ip);
  }
  const t = source
    .replace("import { createHmac, timingSafeEqual } from 'node:crypto';", "const { createHmac, timingSafeEqual } = require('node:crypto');")
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"]node:([^'"]+)['"];?/g, (_, named, mod) => `const { ${named} } = require('node:${mod}');`)
    .replace("import { Pool as NeonPool, neon } from '@neondatabase/serverless';", "const { Pool: NeonPool, neon } = require('@neondatabase/serverless');")
    .replace("import { Pool as PgPool } from 'pg';", "const { Pool: PgPool } = require('pg');")
    .replace(/import\s+\{([^}]*)\}\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, n, p) => `const { ${n} } = require('${p}');`)
    .replace(/import\s+\*\s+as\s+(\w+)\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, n, p) => `const ${n} = require('${p}');`)
    .replace(/import\s+(\w+)\s+from\s+['"](\.\/src\/[^'"]+)['"];?/g, (_, n, p) => `const ${n} = require('${p}');`)
    .replace('export default {', 'module.exports = {')
    .replace(/export\s+\{\s*(\w+)\s*\};?/g, 'module.exports.$1 = $1;');
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', t)(lr, mod, mod.exports);
  return mod.exports;
}

function createSpyDeps(envIdentity) {
  const calls = [];
  const fakePool = { query: async () => ({ rows: [] }) };
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const deps = {
    resolveAppEnv: envIdentity.resolveAppEnv,
    withPhasePool: async (_env, fn) => {
      calls.push('withPhasePool');
      return fn(fakePool);
    },
    sendTelegramMessage: async () => { calls.push('sendTelegramMessage'); },
    queryDb: async () => { calls.push('queryDb'); return { rows: [] }; },
    createPool: () => { calls.push('createPool'); return { end: async () => {} }; },
    writeAppCache: async () => { calls.push('writeAppCache'); },
    processNewsAIBatch: async () => { calls.push('processNewsAIBatch'); },
    processOneArticleSummary: async () => { calls.push('processOneArticleSummary'); return { processed: false, empty: true }; },
    recordNewsAITick: async () => { calls.push('recordNewsAITick'); },
    runScheduledAlertsBaseline: async () => { calls.push('runScheduledAlertsBaseline'); },
    runCalendarAlertsCheck: async () => { calls.push('runCalendarAlertsCheck'); },
    retryFailedReferralRewards: async () => { calls.push('retryFailedReferralRewards'); },
    retryFailedWheelRewards: async () => { calls.push('retryFailedWheelRewards'); },
    retryFailedMissionRewards: async () => { calls.push('retryFailedMissionRewards'); },
    retryFailedRefunds: async () => { calls.push('retryFailedRefunds'); },
    fetchCalendarFeed: async () => { calls.push('fetchCalendarFeed'); return []; },
    fetchCalendarFeedWithMeta: async () => {
      calls.push('fetchCalendarFeedWithMeta');
      return {
        source: 'direct',
        events: [{ title: 'CPI', country: 'USD', date: futureIso, impact: 'High' }],
      };
    },
    normalizePreMappedEvents: (ev) => ev,
    mapCalendarEvent: (item) => ({ title: item.title, country: item.country, impact: 'high', timestamp: item.date, status: 'upcoming' }),
    notificationPlatformRepo: {
      requeueStaleQueueItems: async () => { calls.push('requeueStaleQueueItems'); return 0; },
      requeueStaleBroadcasts: async () => { calls.push('requeueStaleBroadcasts'); return 0; },
      processQueue: async (_env, _send, _pool, limit) => { calls.push(`processQueue:${limit}`); return { processed: 0 }; },
      processBroadcastBatch: async () => { calls.push('processBroadcastBatch'); return { processed: 0 }; },
    },
    marketOverviewSvc: {
      refreshOverview: async () => { calls.push('refreshOverview'); },
    },
    setCalendarIsolateCache: () => { calls.push('setCalendarIsolateCache'); },
    maintenanceNotificationTick: async () => { calls.push('maintenanceNotificationTick'); return {}; },
  };
  return { deps, calls };
}

describe('M-3 Staging Cron Isolation — wrangler.jsonc config guarantees', () => {
  it('disables staging/development crons, removes unsupported */30, sets STAGING_CRON_ENABLED=false, and preserves production', () => {
    const raw = fs.readFileSync(WRANGLER_PATH, 'utf8');
    const cfg = JSON.parse(raw);

    // Top-level development
    assert.deepEqual(cfg.triggers?.crons, [], 'development top-level triggers.crons must be empty');
    assert.equal(cfg.vars?.APP_ENV, 'development');
    assert.equal(cfg.vars?.ALERTS_CRON_ENABLED, 'false');
    assert.equal(cfg.vars?.STAGING_CRON_ENABLED, 'false');

    // Staging environment
    const staging = cfg.env?.staging;
    assert.ok(staging, 'staging environment must exist');
    assert.deepEqual(staging.triggers?.crons, [], 'staging triggers.crons must be empty (no duplicate or */30 crons)');
    assert.equal(staging.vars?.APP_ENV, 'staging');
    assert.equal(staging.vars?.ALERTS_CRON_ENABLED, 'false');
    assert.equal(staging.vars?.STAGING_CRON_ENABLED, 'false');

    // Production environment — MUST be preserved unchanged
    const prod = cfg.env?.production;
    assert.ok(prod, 'production environment must exist');
    assert.deepEqual(
      prod.triggers?.crons,
      ['* * * * *', '*/5 * * * *', '*/15 * * * *'],
      'production triggers.crons must remain the exact 3 supported schedules'
    );
    assert.equal(prod.vars?.APP_ENV, 'production');
    assert.equal(prod.vars?.ALERTS_CRON_ENABLED, 'true');
    assert.equal(raw.includes('*/30 * * * *'), false, 'unsupported */30 * * * * cron must not exist in wrangler.jsonc');
  });
});

describe('M-3 Staging Cron Isolation — evaluateCronPolicy & isStagingCronEnabled unit tests', () => {
  it('isStagingCronEnabled is strictly fail-closed (exact string "true" only)', () => {
    const sched = loadEsmModule('./src/cron/scheduler.js');
    assert.equal(sched.isStagingCronEnabled({ STAGING_CRON_ENABLED: 'true' }), true);

    for (const bad of [
      undefined,
      null,
      {},
      { STAGING_CRON_ENABLED: 'false' },
      { STAGING_CRON_ENABLED: '' },
      { STAGING_CRON_ENABLED: '   ' },
      { STAGING_CRON_ENABLED: 'TRUE' },
      { STAGING_CRON_ENABLED: 'True' },
      { STAGING_CRON_ENABLED: '1' },
      { STAGING_CRON_ENABLED: 'yes' },
      { STAGING_CRON_ENABLED: true },
      { STAGING_CRON_ENABLED: 1 },
    ]) {
      assert.equal(sched.isStagingCronEnabled(bad), false, `must fail closed for ${JSON.stringify(bad)}`);
    }
  });

  it('rejects unsupported or missing cron schedules in ALL environments (including production)', () => {
    const sched = loadEsmModule('./src/cron/scheduler.js');
    const envIdentity = loadEsmModule('./src/config/env-identity.js');

    for (const badCron of ['*/30 * * * *', '0 * * * *', '*/2 * * * *', '', '   ', null, undefined]) {
      for (const env of [
        { APP_ENV: 'production' },
        { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'false' },
        { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'true' },
        { APP_ENV: 'development' },
        {},
      ]) {
        const res = sched.evaluateCronPolicy({ cron: badCron }, env, { resolveAppEnv: envIdentity.resolveAppEnv });
        assert.equal(res.allowed, false, `unsupported cron ${JSON.stringify(badCron)} must be blocked in ${JSON.stringify(env)}`);
        assert.equal(res.allowProductionJobs, false);
        assert.equal(res.reason, 'UNSUPPORTED_CRON_EXPRESSION');
      }
    }
  });

  it('enforces environment boundaries across production, staging, development, and unknown APP_ENV', () => {
    const sched = loadEsmModule('./src/cron/scheduler.js');
    const envIdentity = loadEsmModule('./src/config/env-identity.js');
    const opts = { resolveAppEnv: envIdentity.resolveAppEnv };

    // Production + supported crons -> allowed + production jobs enabled
    for (const cron of ['* * * * *', '*/5 * * * *', '*/15 * * * *']) {
      const res = sched.evaluateCronPolicy({ cron }, { APP_ENV: 'production' }, opts);
      assert.equal(res.allowed, true);
      assert.equal(res.allowProductionJobs, true);
      assert.equal(res.appEnv, 'production');
      assert.equal(res.reason, null);
    }

    // Staging fail-closed when STAGING_CRON_ENABLED is false/unset/non-exact
    for (const stagingEnv of [
      { APP_ENV: 'staging' },
      { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'false' },
      { APP_ENV: 'staging', STAGING_CRON_ENABLED: '' },
      { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'TRUE' },
      { APP_ENV: 'staging', STAGING_CRON_ENABLED: '1' },
      { APP_ENV: 'staging', STAGING_CRON_ENABLED: true },
    ]) {
      const res = sched.evaluateCronPolicy({ cron: '*/5 * * * *' }, stagingEnv, opts);
      assert.equal(res.allowed, false);
      assert.equal(res.allowProductionJobs, false);
      assert.equal(res.appEnv, 'staging');
      assert.equal(res.reason, 'STAGING_CRON_DISABLED');
    }

    // Staging even with STAGING_CRON_ENABLED="true" still blocks Production jobs
    const stagingOptIn = sched.evaluateCronPolicy(
      { cron: '*/5 * * * *' },
      { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'true' },
      opts
    );
    assert.equal(stagingOptIn.allowed, true);
    assert.equal(stagingOptIn.allowProductionJobs, false);
    assert.equal(stagingOptIn.reason, 'PRODUCTION_JOBS_BLOCKED_IN_STAGING');

    // Development always blocked (even with flags set)
    const devRes = sched.evaluateCronPolicy(
      { cron: '* * * * *' },
      { APP_ENV: 'development', STAGING_CRON_ENABLED: 'true', ALERTS_CRON_ENABLED: 'true' },
      opts
    );
    assert.equal(devRes.allowed, false);
    assert.equal(devRes.allowProductionJobs, false);
    assert.equal(devRes.reason, 'DEVELOPMENT_CRON_DISABLED');

    // Missing / unknown / mixed-case APP_ENV fail closed (never fall back to production)
    for (const badEnv of [{}, { APP_ENV: '' }, { APP_ENV: 'prod' }, { APP_ENV: 'PRODUCTION' }, { APP_ENV: ' Production ' }, { APP_ENV: 'qa' }]) {
      const res = sched.evaluateCronPolicy({ cron: '* * * * *' }, badEnv, opts);
      assert.equal(res.allowed, false);
      assert.equal(res.allowProductionJobs, false);
      assert.equal(res.appEnv, 'unknown');
      assert.equal(res.reason, 'UNKNOWN_APP_ENV');
    }
  });
});

describe('M-3 Staging Cron Isolation — runScheduled() & worker.scheduled() behavioral tests', () => {
  it('blocks ALL side-effect jobs and waitUntil calls in staging, development, unknown env, and unsupported crons', async () => {
    const sched = loadEsmModule('./src/cron/scheduler.js');
    const envIdentity = loadEsmModule('./src/config/env-identity.js');

    const blockedScenarios = [
      { label: 'staging default (STAGING_CRON_ENABLED=false) * * * * *', cron: '* * * * *', env: { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'false' }, reason: 'STAGING_CRON_DISABLED' },
      { label: 'staging missing flag */5 * * * *', cron: '*/5 * * * *', env: { APP_ENV: 'staging' }, reason: 'STAGING_CRON_DISABLED' },
      { label: 'staging opt-in STAGING_CRON_ENABLED=true still blocks prod jobs */15 * * * *', cron: '*/15 * * * *', env: { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'true' }, reason: 'PRODUCTION_JOBS_BLOCKED_IN_STAGING' },
      { label: 'staging unsupported */30 * * * *', cron: '*/30 * * * *', env: { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'true' }, reason: 'UNSUPPORTED_CRON_EXPRESSION' },
      { label: 'development * * * * *', cron: '* * * * *', env: { APP_ENV: 'development', STAGING_CRON_ENABLED: 'true', ALERTS_CRON_ENABLED: 'true' }, reason: 'DEVELOPMENT_CRON_DISABLED' },
      { label: 'development unsupported */30 * * * *', cron: '*/30 * * * *', env: { APP_ENV: 'development' }, reason: 'UNSUPPORTED_CRON_EXPRESSION' },
      { label: 'unknown APP_ENV */5 * * * *', cron: '*/5 * * * *', env: {}, reason: 'UNKNOWN_APP_ENV' },
      { label: 'production unsupported */30 * * * *', cron: '*/30 * * * *', env: { APP_ENV: 'production' }, reason: 'UNSUPPORTED_CRON_EXPRESSION' },
      { label: 'production missing cron expression', cron: undefined, env: { APP_ENV: 'production' }, reason: 'UNSUPPORTED_CRON_EXPRESSION' },
    ];

    for (const s of blockedScenarios) {
      const { deps, calls } = createSpyDeps(envIdentity);
      const waitPromises = [];
      const policy = await sched.runScheduled(
        { cron: s.cron },
        s.env,
        { waitUntil: (p) => waitPromises.push(p) },
        deps
      );
      assert.equal(policy.reason, s.reason, s.label);
      assert.equal(waitPromises.length, 0, `${s.label}: must not schedule ctx.waitUntil`);
      assert.deepEqual(calls, [], `${s.label}: must not invoke any DB/Telegram/AI/KV/job helper`);
    }
  });

  it('preserves full Production cron execution for * * * * *, */5 * * * *, and */15 * * * *', async () => {
    const sched = loadEsmModule('./src/cron/scheduler.js');
    const envIdentity = loadEsmModule('./src/config/env-identity.js');

    // 1-min Production cron
    {
      const { deps, calls } = createSpyDeps(envIdentity);
      const waitPromises = [];
      await sched.runScheduled(
        { cron: '* * * * *' },
        { APP_ENV: 'production', ALERTS_CRON_ENABLED: 'true' },
        { waitUntil: (p) => waitPromises.push(p) },
        deps
      );
      await Promise.all(waitPromises);
      assert.ok(calls.includes('withPhasePool'));
      assert.ok(calls.includes('runScheduledAlertsBaseline'));
      assert.ok(calls.includes('processQueue:5'));
      assert.equal(calls.includes('processNewsAIBatch'), false);
    }

    // 5-min Production cron
    {
      const { deps, calls } = createSpyDeps(envIdentity);
      const waitPromises = [];
      await sched.runScheduled(
        { cron: '*/5 * * * *' },
        { APP_ENV: 'production' },
        { waitUntil: (p) => waitPromises.push(p) },
        deps
      );
      await Promise.all(waitPromises);
      assert.ok(calls.includes('withPhasePool'));
      assert.ok(calls.includes('requeueStaleQueueItems'));
      assert.ok(calls.includes('requeueStaleBroadcasts'));
      assert.ok(calls.includes('processQueue:15'));
      assert.ok(calls.includes('maintenanceNotificationTick'));
      assert.ok(calls.includes('runCalendarAlertsCheck'));
      assert.ok(calls.includes('processBroadcastBatch'));
    }

    // 15-min Production cron
    {
      const { deps, calls } = createSpyDeps(envIdentity);
      const waitPromises = [];
      await sched.runScheduled(
        { cron: '*/15 * * * *' },
        { APP_ENV: 'production' },
        { waitUntil: (p) => waitPromises.push(p) },
        deps
      );
      await Promise.all(waitPromises);
      assert.ok(calls.includes('withPhasePool'));
      assert.ok(calls.includes('fetchCalendarFeedWithMeta'));
      assert.ok(calls.includes('writeAppCache'));
      assert.ok(calls.includes('processNewsAIBatch'));
    }
  });

  it('worker-proxy.js scheduled() end-to-end enforces fail-closed isolation via H-3 resolveAppEnv', async () => {
    const worker = loadWorker();

    for (const tc of [
      { cron: '* * * * *', env: { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'false' }, expectedReason: 'STAGING_CRON_DISABLED' },
      { cron: '*/30 * * * *', env: { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'true' }, expectedReason: 'UNSUPPORTED_CRON_EXPRESSION' },
      { cron: '*/5 * * * *', env: { APP_ENV: 'staging', STAGING_CRON_ENABLED: 'true' }, expectedReason: 'PRODUCTION_JOBS_BLOCKED_IN_STAGING' },
      { cron: '*/15 * * * *', env: { APP_ENV: 'development' }, expectedReason: 'DEVELOPMENT_CRON_DISABLED' },
      { cron: '* * * * *', env: {}, expectedReason: 'UNKNOWN_APP_ENV' },
      { cron: '*/30 * * * *', env: { APP_ENV: 'production' }, expectedReason: 'UNSUPPORTED_CRON_EXPRESSION' },
    ]) {
      globalThis._cronMonitorLog = [];
      const waitPromises = [];
      const res = await worker.scheduled(
        { cron: tc.cron },
        tc.env,
        { waitUntil: (p) => waitPromises.push(p) }
      );
      assert.equal(waitPromises.length, 0, `worker.scheduled must not enqueue work for ${tc.expectedReason}`);
      assert.equal(res.reason, tc.expectedReason);
      assert.ok(
        globalThis._cronMonitorLog.some((e) => e.phase === 'cron-guard' && e.reason === tc.expectedReason),
        `monitor log must record cron-guard reason ${tc.expectedReason}`
      );
    }
  });
});
