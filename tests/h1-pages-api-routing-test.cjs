'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

describe('H-1 — Pages API routing and production API-origin validation', () => {
  it('1. Deployment target validation defaults safely to staging and rejects invalid/conflicting targets', async () => {
    const pagesCfg = await import('../scripts/pages-config.mjs');

    assert.equal(pagesCfg.resolvePagesDeployTarget({}), 'staging');
    assert.equal(pagesCfg.resolvePagesDeployTarget({ PAGES_DEPLOY_TARGET: '' }), 'staging');
    assert.equal(pagesCfg.resolvePagesDeployTarget({ PAGES_DEPLOY_TARGET: 'production' }), 'production');
    assert.equal(pagesCfg.resolvePagesDeployTarget({ DEPLOY_TARGET: 'PRODUCTION' }), 'production');
    assert.equal(pagesCfg.resolvePagesDeployTarget({ PAGES_DEPLOY_TARGET: 'staging', DEPLOY_TARGET: 'staging' }), 'staging');
    assert.equal(pagesCfg.resolvePagesDeployTarget({ PAGES_DEPLOY_TARGET: 'telegram-only' }), 'telegram-only');

    assert.throws(
      () => pagesCfg.resolvePagesDeployTarget({ PAGES_DEPLOY_TARGET: 'prod' }),
      /INVALID_DEPLOY_TARGET/,
    );
    assert.throws(
      () => pagesCfg.resolvePagesDeployTarget({ PAGES_DEPLOY_TARGET: 'production', DEPLOY_TARGET: 'staging' }),
      /CONFLICTING_DEPLOY_TARGET/,
    );
  });

  it('2. Production build requires an explicit valid HTTPS Worker API origin', async () => {
    const pagesCfg = await import('../scripts/pages-config.mjs');

    assert.throws(
      () => pagesCfg.resolvePagesBuildConfig({ PAGES_DEPLOY_TARGET: 'production' }),
      /MISSING_PRODUCTION_WORKER_API_URL/,
    );
    assert.throws(
      () => pagesCfg.resolvePagesBuildConfig({ PAGES_DEPLOY_TARGET: 'production', WORKER_API_URL: '   ' }),
      /MISSING_PRODUCTION_WORKER_API_URL/,
    );

    const prodWorker = pagesCfg.resolvePagesBuildConfig({
      PAGES_DEPLOY_TARGET: 'production',
      WORKER_API_URL: 'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev/',
    });
    assert.equal(prodWorker.deployTarget, 'production');
    assert.equal(prodWorker.mode, 'production-worker');
    assert.equal(prodWorker.telegramAppId, null);
    assert.equal(prodWorker.webAppOrigin, null);
    assert.equal(prodWorker.workerApiOrigin, 'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev');
    assert.equal(
      prodWorker.cspConnectSrc,
      "connect-src 'self' https://amir-btc-assistant-api-production.amirkamari9939.workers.dev https://scanner.tradingview.com",
    );

    const customDomain = pagesCfg.resolvePagesBuildConfig({
      PAGES_DEPLOY_TARGET: 'production',
      WORKER_API_URL: 'https://api.amirbtc.com',
      WEBAPP_URL: 'https://amir-btc-assistant-pages.pages.dev',
    });
    assert.equal(customDomain.workerApiOrigin, 'https://api.amirbtc.com');
    assert.equal(customDomain.webAppOrigin, 'https://amir-btc-assistant-pages.pages.dev');
  });

  it('3. Production target rejects localhost, IP literals, test, staging, tgcloud.ai, Pages origins, and test App ID', async () => {
    const pagesCfg = await import('../scripts/pages-config.mjs');

    const rejectedWorkerOrigins = [
      'http://amir-btc-assistant-api-production.amirkamari9939.workers.dev',
      'https://localhost:8787',
      'https://sub.localhost',
      'https://127.0.0.1:8787',
      'https://[::1]',
      'https://10.0.0.5',
      'https://192.168.1.10',
      'https://app8755978320.tgcloud.ai',
      'https://tgcloud.ai',
      'https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev',
      'https://staging-api.amirbtc.com',
      'https://test.amirbtc.com',
      'https://api-test.workers.dev',
      'https://example.test',
      'https://dev.amirbtc.com',
      'https://amir-btc-assistant-pages.pages.dev',
      'https://ebac5d41.amir-btc-assistant-pages.pages.dev',
      'https://amir-btc.pages.dev',
      'https://api.amirbtc.com/api',
      'https://user:pass@api.amirbtc.com',
    ];

    for (const url of rejectedWorkerOrigins) {
      assert.throws(
        () => pagesCfg.resolvePagesBuildConfig({ PAGES_DEPLOY_TARGET: 'production', WORKER_API_URL: url }),
        /(FORBIDDEN_NON_PRODUCTION|INVALID)_WORKER_API_URL/,
        `Expected rejection for production WORKER_API_URL=${url}`,
      );
    }

    for (const badWebApp of [
      'https://app8755978320.tgcloud.ai',
      'https://localhost:3000',
      'https://staging.amirbtc.com',
      'https://test.amirbtc.com',
    ]) {
      assert.throws(
        () =>
          pagesCfg.resolvePagesBuildConfig({
            PAGES_DEPLOY_TARGET: 'production',
            WORKER_API_URL: 'https://api.amirbtc.com',
            WEBAPP_URL: badWebApp,
          }),
        /(FORBIDDEN_NON_PRODUCTION|INVALID)_WEBAPP_URL/,
        `Expected rejection for production WEBAPP_URL=${badWebApp}`,
      );
    }

    assert.throws(
      () =>
        pagesCfg.resolvePagesBuildConfig({
          PAGES_DEPLOY_TARGET: 'production',
          WORKER_API_URL: 'https://api.amirbtc.com',
          TELEGRAM_APP_ID: '8755978320',
        }),
      /FORBIDDEN_TEST_TELEGRAM_APP_ID/,
    );
  });

  it('4. Telegram-only and staging behavior remain preserved and fail closed on production hosts', async () => {
    const pagesCfg = await import('../scripts/pages-config.mjs');

    const tgOnly = pagesCfg.resolvePagesBuildConfig({});
    assert.equal(tgOnly.deployTarget, 'staging');
    assert.equal(tgOnly.mode, 'telegram-only');
    assert.equal(tgOnly.telegramAppId, '8755978320');
    assert.equal(tgOnly.cspConnectSrc, "connect-src 'self' https://scanner.tradingview.com");

    const stagingHybrid = pagesCfg.resolvePagesBuildConfig({
      PAGES_DEPLOY_TARGET: 'staging',
      WORKER_API_URL: 'https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev',
    });
    assert.equal(stagingHybrid.mode, 'hybrid-worker');
    assert.equal(
      stagingHybrid.cspConnectSrc,
      "connect-src 'self' https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev https://scanner.tradingview.com",
    );

    assert.throws(
      () =>
        pagesCfg.resolvePagesBuildConfig({
          PAGES_DEPLOY_TARGET: 'staging',
          WORKER_API_URL: 'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev',
        }),
      /FORBIDDEN_PRODUCTION_WORKER_API_URL/,
    );
  });

  it('5. Pages API proxy function (/api/*) validates origin, fails closed when unconfigured/invalid, and proxies safely', async () => {
    const { onRequest } = await import('../functions/api/[[path]].js');

    // Non-/api/ route -> 404
    const nonApiRes = await onRequest({
      request: new Request('https://amir-btc-assistant-pages.pages.dev/other'),
      env: { WORKER_API_URL: 'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev' },
    });
    assert.equal(nonApiRes.status, 404);

    // Missing WORKER_API_URL -> fail-closed 503
    const unconfiguredRes = await onRequest({
      request: new Request('https://amir-btc-assistant-pages.pages.dev/api/health'),
      env: {},
    });
    assert.equal(unconfiguredRes.status, 503);
    const unconfiguredBody = await unconfiguredRes.json();
    assert.equal(unconfiguredBody.code, 'API_PROXY_UNCONFIGURED');

    // Forbidden non-production origins on production Pages host -> fail-closed 500
    for (const badOrigin of [
      'https://amir-btc-assistant-pages.pages.dev',
      'https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev',
      'https://app8755978320.tgcloud.ai',
      'https://localhost:8787',
      'http://api.amirbtc.com',
    ]) {
      const badRes = await onRequest({
        request: new Request('https://amir-btc-assistant-pages.pages.dev/api/health'),
        env: { PAGES_DEPLOY_TARGET: 'production', WORKER_API_URL: badOrigin },
      });
      assert.equal(badRes.status, 500, `Expected 500 for ${badOrigin}`);
      const badBody = await badRes.json();
      assert.equal(badBody.code, 'INVALID_API_PROXY_ORIGIN');
    }

    // Self-referential loop on staging host -> 500
    const selfLoopRes = await onRequest({
      request: new Request('https://preview.example.com/api/health'),
      env: { PAGES_DEPLOY_TARGET: 'staging', WORKER_API_URL: 'https://preview.example.com' },
    });
    assert.equal(selfLoopRes.status, 500);

    // Valid production proxy forwarding
    const seen = [];
    const okRes = await onRequest({
      request: new Request('https://amir-btc-assistant-pages.pages.dev/api/users/bootstrap?v=2', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': 'auth_date=1700000000',
          Host: 'amir-btc-assistant-pages.pages.dev',
        },
        body: JSON.stringify({ lang: 'fa' }),
      }),
      env: {
        PAGES_DEPLOY_TARGET: 'production',
        WORKER_API_URL: 'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev',
      },
      fetchImpl: async (url, init) => {
        seen.push({ url, init });
        return new Response(JSON.stringify({ status: 'success' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(seen.length, 1);
    assert.equal(
      seen[0].url,
      'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev/api/users/bootstrap?v=2',
    );
    assert.equal(seen[0].init.method, 'POST');
    assert.equal(seen[0].init.headers.get('X-Telegram-Init-Data'), 'auth_date=1700000000');
    assert.equal(seen[0].init.headers.get('X-Forwarded-Host'), 'amir-btc-assistant-pages.pages.dev');
    assert.equal(seen[0].init.headers.has('Host'), false);
    assert.equal(seen[0].init.redirect, 'manual');
  });

  it('6. prepare-pages production build emits API_BASE, CSP connect-src, and _routes.json without tgcloud.ai', () => {
    const os = require('node:os');
    const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amirbtc-h1-pages-'));
    try {
      execFileSync('node', ['scripts/prepare-pages.mjs'], {
        cwd: ROOT,
        env: {
          ...process.env,
          PAGES_OUTPUT_DIR: distDir,
          PAGES_DEPLOY_TARGET: 'production',
          WORKER_API_URL: 'https://amir-btc-assistant-api-production.amirkamari9939.workers.dev',
        },
        stdio: 'pipe',
      });

      const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
      assert.ok(
        html.includes('<script>window.API_BASE = "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev";</script>'),
        'Production index.html must inject production WORKER_API_URL as API_BASE',
      );
      assert.equal(html.includes('tgcloud.ai'), false, 'Production index.html must not contain tgcloud.ai fallback');

      const headers = fs.readFileSync(path.join(distDir, '_headers'), 'utf8');
      assert.ok(
        headers.includes("connect-src 'self' https://amir-btc-assistant-api-production.amirkamari9939.workers.dev https://scanner.tradingview.com"),
        'Production _headers CSP-RO must allow production Worker API origin',
      );

      const routes = JSON.parse(fs.readFileSync(path.join(distDir, '_routes.json'), 'utf8'));
      assert.deepEqual(routes, { version: 1, include: ['/api/*'], exclude: [] });
    } finally {
      fs.rmSync(distDir, { recursive: true, force: true });
    }
  });

  it('7. Production workflow passes explicit production target and Worker API origin to prepare-pages', () => {
    const prodWf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-production.yml'), 'utf8');
    assert.ok(prodWf.includes('PAGES_DEPLOY_TARGET: production'));
    assert.ok(
      prodWf.includes('WORKER_API_URL: https://amir-btc-assistant-api-production.amirkamari9939.workers.dev'),
    );
  });
});
