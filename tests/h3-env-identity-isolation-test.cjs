'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const WORKER_PATH = path.join(ROOT, 'worker-proxy.js');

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

function createMemoryKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { store.delete(key); },
  };
}

function createBaseEnv(overrides = {}) {
  return {
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    REQUIRED_CHANNEL: 'amir_btc_staging_channel',
    ADMIN_TELEGRAM_ID: '831704732',
    DATABASE_URL: '',
    APP_ENV: 'staging',
    BOT_USERNAME: 'AmirBtcStagingBot',
    WEBAPP_URL: 'https://staging-amir-btc.pages.dev',
    REFERRAL_SECRET_SALT: 'test-referral-salt-for-h3-unit-tests',
    APP_CACHE: createMemoryKv(),
    RATE_LIMITS: createMemoryKv(),
    JOIN_CACHE: createMemoryKv(),
    SESSION_CACHE: createMemoryKv(),
    ...overrides,
  };
}

describe('H-3 Environment Identity — src/config/env-identity.js unit tests', () => {
  it('resolveAppEnv strictly separates production, staging, development and fails unknown cleanly', () => {
    const mod = loadEsmModule('./src/config/env-identity.js');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'production' }), 'production');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'staging' }), 'staging');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'development' }), 'development');

    // Missing, padded, mixed-case, or unrecognized values must NEVER fall back to production
    assert.equal(mod.resolveAppEnv({}), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: '' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: '   ' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: ' Production ' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'STAGING' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'prod' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'stage' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'dev' }), 'unknown');
    assert.equal(mod.resolveAppEnv({ APP_ENV: 'qa' }), 'unknown');
    assert.equal(mod.resolveAppEnv(null), 'unknown');
    assert.equal(mod.resolveAppEnv(undefined), 'unknown');
  });

  it('validateBotUsername & resolveBotUsername enforce strict environment separation', () => {
    const mod = loadEsmModule('./src/config/env-identity.js');

    // Valid Production
    assert.deepEqual(mod.validateBotUsername('Amir_BTC_AssistantBot', 'production'), {
      ok: true,
      value: 'Amir_BTC_AssistantBot',
      reason: null,
    });
    assert.equal(
      mod.resolveBotUsername({ APP_ENV: 'production', BOT_USERNAME: '@Amir_BTC_AssistantBot' }),
      'Amir_BTC_AssistantBot'
    );

    // Production rejects non-production bot handles
    for (const nonProdBot of [
      'AmirStagingBot',
      'amir_staging_bot',
      'amir_dev_bot',
      'amir_test_bot',
      'AmirPreviewBot',
      'amir_sandbox_bot',
      'amir_local_bot',
      'amir_qa_bot',
    ]) {
      const res = mod.validateBotUsername(nonProdBot, 'production');
      assert.equal(res.ok, false, `production must reject ${nonProdBot}`);
      assert.equal(res.value, '');
      assert.equal(res.reason, 'FORBIDDEN_NON_PRODUCTION_BOT_USERNAME');
    }

    // Valid Staging & Development (including official Staging bot AMIRBTCprobot + wrangler.jsonc contract)
    assert.deepEqual(mod.validateBotUsername('AMIRBTCprobot', 'staging'), {
      ok: true,
      value: 'AMIRBTCprobot',
      reason: null,
    });
    assert.equal(
      mod.resolveBotUsername({ APP_ENV: 'staging', BOT_USERNAME: 'AMIRBTCprobot' }),
      'AMIRBTCprobot'
    );
    const wranglerCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8'));
    assert.equal(wranglerCfg.env.staging.vars.BOT_USERNAME, 'AMIRBTCprobot');
    assert.equal(wranglerCfg.env.production.vars.BOT_USERNAME, 'Amir_BTC_AssistantBot');
    assert.equal(wranglerCfg.vars.BOT_USERNAME, 'Amir_BTC_AssistantBot');
    assert.equal(
      mod.resolveBotUsername({ APP_ENV: 'staging', BOT_USERNAME: '@AmirBtcStagingBot' }),
      'AmirBtcStagingBot'
    );
    assert.equal(
      mod.resolveBotUsername({ APP_ENV: 'development', BOT_USERNAME: 'amir_dev_assistant_bot' }),
      'amir_dev_assistant_bot'
    );

    // Staging & Development reject Production bot handles (zero fallback)
    for (const envName of ['staging', 'development']) {
      for (const prodBot of [
        'Amir_BTC_AssistantBot',
        '@Amir_BTC_AssistantBot',
        'amir_btc_assistantbot',
        'amirbtcassistantbot',
        'amir_prod_bot',
        'amir_production_bot',
      ]) {
        const res = mod.validateBotUsername(prodBot, envName);
        assert.equal(res.ok, false, `${envName} must reject production bot ${prodBot}`);
        assert.equal(res.value, '');
        assert.equal(res.reason, 'FORBIDDEN_PRODUCTION_BOT_USERNAME');
        assert.equal(mod.resolveBotUsername({ APP_ENV: envName, BOT_USERNAME: prodBot }), '');
      }
    }

    // Missing / malformed / unknown APP_ENV fail closed
    assert.equal(mod.validateBotUsername('', 'production').reason, 'MISSING_BOT_USERNAME');
    assert.equal(mod.validateBotUsername(undefined, 'staging').reason, 'MISSING_BOT_USERNAME');
    assert.equal(mod.validateBotUsername('bad bot!', 'staging').reason, 'INVALID_BOT_USERNAME');
    assert.equal(mod.validateBotUsername('not_ending_properly', 'staging').reason, 'INVALID_BOT_USERNAME');
    assert.equal(mod.validateBotUsername('12345bot', 'staging').reason, 'INVALID_BOT_USERNAME');
    assert.equal(mod.validateBotUsername('https://t.me/AmirBtcStagingBot', 'staging').reason, 'INVALID_BOT_USERNAME');
    assert.equal(mod.validateBotUsername('Amir_BTC_AssistantBot', 'unknown').reason, 'UNKNOWN_APP_ENV');
    assert.equal(mod.resolveBotUsername({ BOT_USERNAME: 'Amir_BTC_AssistantBot' }), '');
  });

  it('validateWebAppUrl & resolveValidatedWebAppUrl enforce strict environment separation', () => {
    const mod = loadEsmModule('./src/config/env-identity.js');

    // Valid Production (including Cloudflare Pages deployment hash subdomains)
    const prodCheck = mod.validateWebAppUrl('https://amir-btc-assistant-pages.pages.dev', 'production');
    assert.equal(prodCheck.ok, true);
    assert.equal(prodCheck.origin, 'https://amir-btc-assistant-pages.pages.dev');
    assert.equal(
      mod.resolveValidatedWebAppUrl(
        { APP_ENV: 'production', WEBAPP_URL: 'https://ebac5d41.amir-btc-assistant-pages.pages.dev' },
        { cacheBust: false }
      ),
      'https://ebac5d41.amir-btc-assistant-pages.pages.dev'
    );
    const prodBusted = mod.resolveValidatedWebAppUrl({
      APP_ENV: 'production',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    assert.match(prodBusted, /^https:\/\/amir-btc-assistant-pages\.pages\.dev\/\?_v=[a-z0-9]+$/);
    assert.equal(
      mod.resolveWebAppOrigin({ APP_ENV: 'production', WEBAPP_URL: 'https://amirbtc.com/app' }),
      'https://amirbtc.com'
    );

    // Production rejects insecure, local, IP, API/worker, tgcloud, and non-prod hosts
    for (const badProdUrl of [
      'http://amir-btc-assistant-pages.pages.dev',
      'https://localhost:3000',
      'http://localhost:3000',
      'https://127.0.0.1:8787',
      'https://staging-amir-btc.pages.dev',
      'https://dev-amir-btc.pages.dev',
      'https://preview.amir-btc-assistant-pages.pages.dev',
      'https://app.test',
      'https://foo.tgcloud.ai',
      'https://amir-btc-assistant-api-production.example.workers.dev',
      'https://api.amirbtc.com',
    ]) {
      const res = mod.validateWebAppUrl(badProdUrl, 'production');
      assert.equal(res.ok, false, `production must reject ${badProdUrl}`);
      assert.equal(res.url, '');
      assert.equal(res.origin, '');
    }

    // Valid Staging
    assert.equal(
      mod.resolveValidatedWebAppUrl(
        { APP_ENV: 'staging', WEBAPP_URL: 'https://staging-amir-btc.pages.dev' },
        { cacheBust: false }
      ),
      'https://staging-amir-btc.pages.dev'
    );

    // Staging rejects Production hosts (including Pages deployment subdomains), HTTP, localhost, and IP literals
    for (const badStagingUrl of [
      'https://amir-btc-assistant-pages.pages.dev',
      'https://ebac5d41.amir-btc-assistant-pages.pages.dev',
      'https://amir-btc.pages.dev',
      'https://abc123.amir-btc.pages.dev',
      'https://amirbtc.com',
      'https://app.amirbtc.com',
      'https://amir-btc-assistant-api-production.example.workers.dev',
      'http://staging-amir-btc.pages.dev',
      'https://localhost:3000',
      'https://127.0.0.1',
    ]) {
      const res = mod.validateWebAppUrl(badStagingUrl, 'staging');
      assert.equal(res.ok, false, `staging must reject ${badStagingUrl}`);
      assert.equal(res.url, '');
      assert.equal(res.origin, '');
    }

    // Valid Development (localhost HTTP/HTTPS + non-prod HTTPS)
    assert.equal(
      mod.resolveValidatedWebAppUrl(
        { APP_ENV: 'development', WEBAPP_URL: 'http://localhost:3000' },
        { cacheBust: false }
      ),
      'http://localhost:3000'
    );
    assert.equal(
      mod.resolveValidatedWebAppUrl(
        { APP_ENV: 'development', WEBAPP_URL: 'https://dev-amir-btc.pages.dev' },
        { cacheBust: false }
      ),
      'https://dev-amir-btc.pages.dev'
    );

    // Development rejects Production hosts (including Pages subdomains), non-local HTTP, and malformed URLs
    for (const badDevUrl of [
      'https://amir-btc-assistant-pages.pages.dev',
      'https://ebac5d41.amir-btc-assistant-pages.pages.dev',
      'https://amirbtc.com',
      'https://www.amirbtc.com',
      'https://amir-btc.pages.dev',
      'https://abc123.amir-btc.pages.dev',
      'http://dev-amir-btc.pages.dev',
      'javascript:alert(1)',
      'https://user:pass@dev-amir-btc.pages.dev',
      'https://dev-amir-btc.pages.dev/#frag',
    ]) {
      const res = mod.validateWebAppUrl(badDevUrl, 'development');
      assert.equal(res.ok, false, `development must reject ${badDevUrl}`);
      assert.equal(res.url, '');
    }

    // Missing / unknown APP_ENV fails closed
    assert.equal(
      mod.resolveValidatedWebAppUrl({ WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev' }),
      ''
    );
    assert.equal(
      mod.resolveWebAppOrigin({ APP_ENV: 'qa', WEBAPP_URL: 'https://staging-amir-btc.pages.dev' }),
      ''
    );
  });

  it('getEnvironmentIdentity returns frozen summary reflecting exact validity', () => {
    const mod = loadEsmModule('./src/config/env-identity.js');
    const okProd = mod.getEnvironmentIdentity({
      APP_ENV: 'production',
      BOT_USERNAME: 'Amir_BTC_AssistantBot',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    assert.equal(Object.isFrozen(okProd), true);
    assert.equal(okProd.isKnownEnv, true);
    assert.equal(okProd.isProduction, true);
    assert.equal(okProd.isStaging, false);
    assert.equal(okProd.isDevelopment, false);
    assert.equal(okProd.botUsernameValid, true);
    assert.equal(okProd.webAppUrlValid, true);
    assert.equal(okProd.botUsername, 'Amir_BTC_AssistantBot');
    assert.equal(okProd.webAppOrigin, 'https://amir-btc-assistant-pages.pages.dev');

    const contaminatedStaging = mod.getEnvironmentIdentity({
      APP_ENV: 'staging',
      BOT_USERNAME: 'Amir_BTC_AssistantBot',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    assert.equal(contaminatedStaging.isKnownEnv, true);
    assert.equal(contaminatedStaging.isStaging, true);
    assert.equal(contaminatedStaging.botUsernameValid, false);
    assert.equal(contaminatedStaging.webAppUrlValid, false);
    assert.equal(contaminatedStaging.botUsername, '');
    assert.equal(contaminatedStaging.webAppUrl, '');
    assert.equal(contaminatedStaging.botUsernameReason, 'FORBIDDEN_PRODUCTION_BOT_USERNAME');
    assert.equal(contaminatedStaging.webAppUrlReason, 'FORBIDDEN_PRODUCTION_WEBAPP_URL');
  });
});

describe('H-3 Environment Identity — runtime integration (worker-proxy, users, referral-rewards)', () => {
  it('worker-proxy /api/health and CORS fail closed on cross-environment WEBAPP_URL mismatch', async () => {
    const worker = loadWorker();

    // 1. Valid Staging
    const resStagingOk = await worker.fetch(
      new Request('https://staging-api.example.workers.dev/api/health', {
        headers: { Origin: 'https://staging-amir-btc.pages.dev' },
      }),
      createBaseEnv({
        APP_ENV: 'staging',
        WEBAPP_URL: 'https://staging-amir-btc.pages.dev',
      })
    );
    assert.equal(resStagingOk.status, 200);
    assert.equal(resStagingOk.headers.get('Access-Control-Allow-Origin'), 'https://staging-amir-btc.pages.dev');
    const bodyStagingOk = await resStagingOk.json();
    assert.equal(bodyStagingOk.webapp_url_set, true);

    // 2. Staging contaminated with Production WEBAPP_URL -> fail closed (webapp_url_set: false, ACAO: "")
    const resStagingBad = await worker.fetch(
      new Request('https://staging-api.example.workers.dev/api/health', {
        headers: { Origin: 'https://amir-btc-assistant-pages.pages.dev' },
      }),
      createBaseEnv({
        APP_ENV: 'staging',
        WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
      })
    );
    assert.equal(resStagingBad.status, 200);
    assert.equal(resStagingBad.headers.get('Access-Control-Allow-Origin'), '');
    const bodyStagingBad = await resStagingBad.json();
    assert.equal(bodyStagingBad.webapp_url_set, false);

    // 3. Development contaminated with Production WEBAPP_URL -> fail closed
    const resDevBad = await worker.fetch(
      new Request('https://dev-api.example.workers.dev/api/health', {
        headers: { Origin: 'https://amirbtc.com' },
      }),
      createBaseEnv({
        APP_ENV: 'development',
        WEBAPP_URL: 'https://amirbtc.com',
      })
    );
    assert.equal(resDevBad.status, 200);
    assert.equal(resDevBad.headers.get('Access-Control-Allow-Origin'), '');
    const bodyDevBad = await resDevBad.json();
    assert.equal(bodyDevBad.webapp_url_set, false);

    // 4. Valid Production -> preserves Production behavior
    const resProdOk = await worker.fetch(
      new Request('https://api.amirbtc.com/api/health', {
        headers: { Origin: 'https://amir-btc-assistant-pages.pages.dev' },
      }),
      createBaseEnv({
        APP_ENV: 'production',
        BOT_USERNAME: 'Amir_BTC_AssistantBot',
        WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
      })
    );
    assert.equal(resProdOk.status, 200);
    assert.equal(resProdOk.headers.get('Access-Control-Allow-Origin'), 'https://amir-btc-assistant-pages.pages.dev');
    const bodyProdOk = await resProdOk.json();
    assert.equal(bodyProdOk.webapp_url_set, true);

    // 5. Production contaminated with Staging WEBAPP_URL -> fail closed
    const resProdBad = await worker.fetch(
      new Request('https://api.amirbtc.com/api/health', {
        headers: { Origin: 'https://staging-amir-btc.pages.dev' },
      }),
      createBaseEnv({
        APP_ENV: 'production',
        WEBAPP_URL: 'https://staging-amir-btc.pages.dev',
      })
    );
    assert.equal(resProdBad.status, 200);
    assert.equal(resProdBad.headers.get('Access-Control-Allow-Origin'), '');
    const bodyProdBad = await resProdBad.json();
    assert.equal(bodyProdBad.webapp_url_set, false);

    // 6. Unknown / missing APP_ENV -> fail closed
    const resUnknown = await worker.fetch(
      new Request('https://unknown-api.example.workers.dev/api/health'),
      createBaseEnv({
        APP_ENV: '',
        WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
      })
    );
    assert.equal(resUnknown.status, 200);
    assert.equal(resUnknown.headers.get('Access-Control-Allow-Origin'), '');
    const bodyUnknown = await resUnknown.json();
    assert.equal(bodyUnknown.webapp_url_set, false);
  });

  it('src/controllers/users.js handleBootstrap returns validated bot_username and blocks cross-env leakage', async () => {
    const envIdentity = loadEsmModule('./src/config/env-identity.js');
    const { createUserHandlers } = loadEsmModule('./src/controllers/users.js');

    const handlers = createUserHandlers({
      jsonResponse: (data, init = {}) => new Response(JSON.stringify(data), {
        status: init.status || 200,
        headers: { 'Content-Type': 'application/json' },
      }),
      safeDbErrorResponse: (err) => new Response(JSON.stringify({ status: 'DB_ERROR', error: String(err) }), { status: 500 }),
      safeError: (tag, err) => `${tag}: ${err?.message || err}`,
      readJsonBody: async () => ({ payload: {} }),
      normalizeOptionalString: (v) => (v == null ? null : String(v).trim() || null),
      normalizeUserId: (v) => (v ? String(v) : null),
      normalizeLanguageCode: (v) => (v === 'en' ? 'en' : 'fa'),
      buildUserIdValidationError: () => new Response('bad user', { status: 400 }),
      buildBodyFieldValidationError: () => new Response('bad field', { status: 400 }),
      optionalTelegramAuth: async () => ({ user: { id: 123456, username: 'alice', first_name: 'Alice' }, authMethod: 'initData' }),
      authenticateTelegramRequest: async () => ({ ok: true, user: { id: 123456, username: 'alice', first_name: 'Alice' } }),
      isDevMode: () => false,
      isDatabaseConfigured: () => true,
      isAdminTelegramId: () => false,
      parseReferralStartParam: () => null,
      processReferralOnBootstrap: async () => null,
      isJoinedMember: () => true,
      persistChannelJoined: async () => {},
      queryDb: async () => ({ rows: [] }),
      userRepo: {
        getById: async () => ({ telegram_id: '123456', lang: 'fa', channel_joined: true }),
        bootstrap: async () => ({ telegram_id: '123456', lang: 'fa', channel_joined: true }),
        upsert: async () => ({ telegram_id: '123456', lang: 'fa', channel_joined: true }),
        normalizeRow: (row, watchlist) => ({ ...row, watchlist }),
      },
      watchlistRepo: { getSymbols: async () => [], list: async () => [] },
      adminRepo: { ensureSchema: async () => {}, isAdmin: async () => false },
      logBootstrapE2E: async () => {},
      membershipGateway: { check: async () => ({ joined: true, status: 'member' }) },
      fireDailyLoginMission: async () => ({ rewardGranted: false }),
      membershipAuthority: { isPremium: async () => false, getStatus: async () => ({ is_premium: false }) },
      resolveBotUsername: envIdentity.resolveBotUsername,
    });

    async function runBootstrap(envOverrides) {
      const req = new Request('https://example.workers.dev/api/users/bootstrap', { method: 'POST' });
      const res = await handlers.handleBootstrap(req, createBaseEnv(envOverrides));
      assert.equal(res.status, 200);
      return res.json();
    }

    // Valid Staging
    const stagingOk = await runBootstrap({ APP_ENV: 'staging', BOT_USERNAME: '@AmirBtcStagingBot' });
    assert.equal(stagingOk.bot_username, 'AmirBtcStagingBot');

    // Staging contaminated with Production bot -> empty string (no Production leakage)
    const stagingBad = await runBootstrap({ APP_ENV: 'staging', BOT_USERNAME: 'Amir_BTC_AssistantBot' });
    assert.equal(stagingBad.bot_username, '');

    // Development contaminated with Production bot -> empty string
    const devBad = await runBootstrap({ APP_ENV: 'development', BOT_USERNAME: '@Amir_BTC_AssistantBot' });
    assert.equal(devBad.bot_username, '');

    // Valid Production -> preserved
    const prodOk = await runBootstrap({
      APP_ENV: 'production',
      BOT_USERNAME: 'Amir_BTC_AssistantBot',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    assert.equal(prodOk.bot_username, 'Amir_BTC_AssistantBot');

    // Production contaminated with staging bot -> empty string
    const prodBad = await runBootstrap({
      APP_ENV: 'production',
      BOT_USERNAME: 'Amir_Staging_Bot',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    assert.equal(prodBad.bot_username, '');

    // Unknown APP_ENV -> empty string
    const unknownEnv = await runBootstrap({ APP_ENV: '', BOT_USERNAME: 'Amir_BTC_AssistantBot' });
    assert.equal(unknownEnv.bot_username, '');
  });

  it('src/services/referral-rewards.js emits validated env links and suppresses cross-env Production links', async () => {
    const envIdentity = loadEsmModule('./src/config/env-identity.js');
    const { createReferralRewardsService } = loadEsmModule('./src/services/referral-rewards.js');

    async function runReferralReward(envOverrides) {
      const notifications = [];
      const service = createReferralRewardsService({
        queryDb: async (env, sql) => {
          if (sql.includes('FROM referrals')) {
            return {
              rows: [{ id: 77, inviter_id: '111', rewarded: false }],
            };
          }
          if (sql.includes('COUNT(*)') && sql.includes('referrals')) {
            return { rows: [{ cnt: '1' }] };
          }
          return { rows: [] };
        },
        queryDbTransaction: async (env, fn) => fn(async () => ({ rows: [] })),
        notificationService: {
          create: async (env, payload) => {
            notifications.push(payload);
            return { ok: true };
          },
        },
        walletRepo: { getBalance: async () => 50 },
        rewardCenterRepo: { isSubsystemDisabled: async () => false, syncMissionProgress: async () => {} },
        getReferralRewardPerInvite: async () => 10,
        isDatabaseConfigured: () => true,
        normalizeOptionalString: (v) => (v == null ? null : String(v).trim() || null),
        resolveWebAppUrl: envIdentity.resolveValidatedWebAppUrl,
        resolveBotUsername: envIdentity.resolveBotUsername,
        safeError: (tag, err) => `${tag}: ${err?.message || err}`,
        getMissionRewardAmount: () => 5,
        economyService: {
          grantReward: async () => ({ ok: true, idempotent: false, newBalance: 60 }),
        },
        membershipAuthority: { isPremium: async () => false },
        ENTITLEMENT: { FREE: {} },
        getUserRepo: () => ({ getById: async () => ({ telegram_id: '222', channel_joined: true }) }),
      });

      const env = createBaseEnv({ DATABASE_URL: 'postgres://mock', ...envOverrides });
      await service.processPendingReferralReward(env, '222', true);
      return notifications;
    }

    // 1. Valid Staging -> emits staging web_app url (single ? + &startapp=) and staging bot link
    const stagingNotifs = await runReferralReward({
      APP_ENV: 'staging',
      BOT_USERNAME: '@AmirBtcStagingBot',
      WEBAPP_URL: 'https://staging-amir-btc.pages.dev',
    });
    const stagingRich = stagingNotifs.find((d) => d.skipInApp === true);
    assert.ok(stagingRich, 'rich Telegram referral message should be dispatched');
    const stagingButtons = stagingRich.telegramExtra.reply_markup.inline_keyboard.flat();
    assert.equal(stagingButtons.length, 2);
    assert.match(stagingButtons[0].web_app.url, /^https:\/\/staging-amir-btc\.pages\.dev\/\?_v=[a-z0-9]+&startapp=referral_center$/);
    assert.equal(stagingButtons[0].web_app.url.split('?').length - 1, 1, 'URL must not contain duplicate ? query delimiters');
    assert.equal(stagingButtons[1].url, 'https://t.me/AmirBtcStagingBot?start=ref_111');

    // 2. Staging contaminated with Production BOT_USERNAME & Production WEBAPP_URL -> ZERO Production links emitted
    const contaminatedNotifs = await runReferralReward({
      APP_ENV: 'staging',
      BOT_USERNAME: 'Amir_BTC_AssistantBot',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    const contaminatedRich = contaminatedNotifs.find((d) => d.skipInApp === true);
    assert.ok(contaminatedRich, 'reward notification text still sends without Production links');
    assert.equal(
      contaminatedRich.telegramExtra.reply_markup,
      undefined,
      'no inline keyboard buttons may leak Production URL or bot'
    );

    // 3. Valid Production -> preserves Production web_app url and Production bot link
    const prodNotifs = await runReferralReward({
      APP_ENV: 'production',
      BOT_USERNAME: 'Amir_BTC_AssistantBot',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    const prodRich = prodNotifs.find((d) => d.skipInApp === true);
    assert.ok(prodRich);
    const prodButtons = prodRich.telegramExtra.reply_markup.inline_keyboard.flat();
    assert.equal(prodButtons.length, 2);
    assert.match(prodButtons[0].web_app.url, /^https:\/\/amir-btc-assistant-pages\.pages\.dev\/\?_v=[a-z0-9]+&startapp=referral_center$/);
    assert.equal(prodButtons[1].url, 'https://t.me/Amir_BTC_AssistantBot?start=ref_111');
  });

  it('worker-proxy /telegram /start with startParam and fail-closed WEBAPP_URL does not throw Invalid URL', async () => {
    const worker = loadWorker();
    const sentPayloads = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes('/getChatMember')) {
        return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: 555001 } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/sendMessage')) {
        sentPayloads.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 10 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const env = createBaseEnv({
        APP_ENV: 'staging',
        WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev', // Production URL rejected in staging -> ""
        TELEGRAM_WEBHOOK_SECRET: 'test-webhook-secret-123',
      });
      const req = new Request('https://staging-api.example.workers.dev/telegram', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': 'test-webhook-secret-123',
        },
        body: JSON.stringify({
          update_id: 9001,
          message: {
            message_id: 1,
            from: { id: 555001, first_name: 'Tester' },
            chat: { id: 555001, type: 'private' },
            text: '/start ref_999',
          },
        }),
      });
      const res = await worker.fetch(req, env, { waitUntil: () => {} });
      assert.equal(res.status, 200);
      assert.ok(sentPayloads.length >= 1, 'sendMessage should still be invoked without throwing');
      const webAppBtnUrl = sentPayloads[0]?.reply_markup?.inline_keyboard?.[0]?.[0]?.web_app?.url;
      assert.equal(webAppBtnUrl, '', 'Production WEBAPP_URL must NOT leak into staging /start button');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
