// scripts/pages-config.mjs
// Pure Node helper for validating and resolving static Mini App / Pages build & proxy configuration.
// Zero external dependencies (no esbuild import) so build isolation and Pages proxy can be tested offline.

export const TELEGRAM_TEST_APP_ID = '8755978320';
export const TELEGRAM_TEST_WEBAPP_ORIGIN = 'https://app8755978320.tgcloud.ai';
export const TELEGRAM_TEST_WEBAPP_URL = 'https://app8755978320.tgcloud.ai/';

export const VALID_NON_PRODUCTION_TARGETS = Object.freeze([
  'staging',
  'telegram',
  'telegram-only',
  'development',
  'dev',
  'test',
]);

export const FORBIDDEN_PRODUCTION_HOSTS = Object.freeze([
  'api.amirbtc.com',
  'amirbtc.com',
  'amir-btc-assistant-api-production.amirkamari9939.workers.dev',
  'amir-btc-assistant-pages.pages.dev',
  'amir-btc.pages.dev',
]);

export function isForbiddenProductionHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (host === 'api.amirbtc.com' || host === 'amirbtc.com' || host.endsWith('.amirbtc.com')) {
    return true;
  }
  if (
    host === 'amir-btc-assistant-api-production' ||
    host.startsWith('amir-btc-assistant-api-production.') ||
    host.includes('amir-btc-assistant-api-production')
  ) {
    return true;
  }
  if (host === 'amir-btc-assistant-pages.pages.dev' || host === 'amir-btc.pages.dev') {
    return true;
  }
  return false;
}

export function isIpAddressLiteral(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase();
  if (!host) return false;
  if (host.includes(':') || (host.startsWith('[') && host.endsWith(']'))) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

export function isPagesOriginHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  return (
    host === 'pages.dev' ||
    host.endsWith('.pages.dev') ||
    host === 'amir-btc-assistant-pages' ||
    host.includes('amir-btc-assistant-pages')
  );
}

export function isTgCloudHost(rawHostname) {
  if (typeof rawHostname !== 'string') return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  return host === 'tgcloud.ai' || host.endsWith('.tgcloud.ai');
}

export function isNonProductionHostForProd(rawHostname, { allowPagesOrigin = false } = {}) {
  if (typeof rawHostname !== 'string') return true;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.test') ||
    host.endsWith('.example') ||
    host.endsWith('.invalid')
  ) {
    return true;
  }

  if (isIpAddressLiteral(host)) {
    return true;
  }

  if (isTgCloudHost(host)) {
    return true;
  }

  if (!allowPagesOrigin && isPagesOriginHost(host)) {
    return true;
  }

  const labels = host.split('.').filter(Boolean);
  const nonTldLabels = labels.length > 1 ? labels.slice(0, -1) : labels;
  const nonProdTokens = new Set(['staging', 'stage', 'test', 'dev', 'development', 'preview', 'sandbox', 'local', 'mock']);
  for (const label of nonTldLabels) {
    if (nonProdTokens.has(label)) {
      return true;
    }
    const parts = label.split('-').filter(Boolean);
    if (parts.some((p) => nonProdTokens.has(p))) {
      return true;
    }
  }

  return false;
}

export function resolvePagesDeployTarget(env = process.env) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const rawPagesTarget = sourceEnv.PAGES_DEPLOY_TARGET !== undefined && sourceEnv.PAGES_DEPLOY_TARGET !== null
    ? String(sourceEnv.PAGES_DEPLOY_TARGET).trim().toLowerCase()
    : '';
  const rawDeployTarget = sourceEnv.DEPLOY_TARGET !== undefined && sourceEnv.DEPLOY_TARGET !== null
    ? String(sourceEnv.DEPLOY_TARGET).trim().toLowerCase()
    : '';

  if (rawPagesTarget && rawDeployTarget && rawPagesTarget !== rawDeployTarget) {
    throw new Error(
      `CONFLICTING_DEPLOY_TARGET: PAGES_DEPLOY_TARGET="${rawPagesTarget}" disagrees with DEPLOY_TARGET="${rawDeployTarget}"`,
    );
  }

  const target = rawPagesTarget || rawDeployTarget;
  if (!target) {
    return 'staging';
  }
  if (target === 'production') {
    return 'production';
  }
  if (VALID_NON_PRODUCTION_TARGETS.includes(target)) {
    return target;
  }
  throw new Error(`INVALID_DEPLOY_TARGET: Unsupported deployment target "${target}"`);
}

export function validateOptionalHttpsOriginUrl(rawValue, label = 'URL', options = {}) {
  const {
    target = 'staging',
    allowPagesOrigin = false,
    requireOriginOnly = false,
  } = options && typeof options === 'object' ? options : {};

  if (rawValue === undefined || rawValue === null) {
    return { configured: false, url: null, origin: null };
  }
  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return { configured: false, url: null, origin: null };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`INVALID_${label}: Contains whitespace or control characters`);
  }
  if (trimmed.includes('@') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('..')) {
    throw new Error(`INVALID_${label}: Credentials, query strings, fragments, or path traversal are forbidden`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`INVALID_${label}: Malformed URL "${trimmed}"`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`INVALID_${label}: Must use https:// protocol`);
  }
  if (!parsed.hostname || !parsed.hostname.includes('.') || isIpAddressLiteral(parsed.hostname)) {
    if (target === 'production' || !parsed.hostname || !parsed.hostname.includes('.')) {
      throw new Error(`INVALID_${label}: Hostname must be a valid FQDN`);
    }
  }
  if (requireOriginOnly && parsed.pathname && parsed.pathname !== '/') {
    throw new Error(`INVALID_${label}: Origin URL must not contain a path ("${parsed.pathname}")`);
  }

  if (target === 'production') {
    if (isNonProductionHostForProd(parsed.hostname, { allowPagesOrigin })) {
      throw new Error(
        `FORBIDDEN_NON_PRODUCTION_${label}: Refusing non-production host "${parsed.hostname}" for production target`,
      );
    }
  } else if (isForbiddenProductionHost(parsed.hostname)) {
    throw new Error(`FORBIDDEN_PRODUCTION_${label}: Refusing Production host "${parsed.hostname}"`);
  }

  return {
    configured: true,
    url: trimmed.replace(/\/+$/, ''),
    origin: parsed.origin,
  };
}

export function validateTelegramAppId(rawValue, { target = 'staging' } = {}) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return target === 'production' ? null : TELEGRAM_TEST_APP_ID;
  }
  const trimmed = String(rawValue).trim();
  if (!/^\d{5,20}$/.test(trimmed) || /^0+$/.test(trimmed)) {
    throw new Error(`INVALID_TELEGRAM_APP_ID: "${trimmed}" is not a valid numeric Telegram App ID`);
  }
  if (target === 'production' && trimmed === TELEGRAM_TEST_APP_ID) {
    throw new Error(`FORBIDDEN_TEST_TELEGRAM_APP_ID: Refusing test Telegram App ID "${trimmed}" in production`);
  }
  return trimmed;
}

export function resolvePagesBuildConfig(env = process.env) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const deployTarget = resolvePagesDeployTarget(sourceEnv);
  const isProd = deployTarget === 'production';

  const telegramAppId = validateTelegramAppId(sourceEnv.TELEGRAM_APP_ID, { target: deployTarget });
  const webAppCheck = validateOptionalHttpsOriginUrl(
    sourceEnv.TELEGRAM_WEBAPP_URL ?? sourceEnv.WEBAPP_URL,
    'WEBAPP_URL',
    { target: deployTarget, allowPagesOrigin: isProd },
  );

  const webAppOrigin = webAppCheck.configured
    ? webAppCheck.origin
    : (isProd ? null : TELEGRAM_TEST_WEBAPP_ORIGIN);
  const webAppUrl = webAppCheck.configured
    ? `${webAppCheck.url}/`
    : (isProd ? null : TELEGRAM_TEST_WEBAPP_URL);

  const workerCheck = validateOptionalHttpsOriginUrl(
    sourceEnv.WORKER_API_URL,
    'WORKER_API_URL',
    { target: deployTarget, allowPagesOrigin: false, requireOriginOnly: isProd },
  );

  if (isProd && !workerCheck.configured) {
    throw new Error('MISSING_PRODUCTION_WORKER_API_URL: Production Pages build requires an explicit HTTPS WORKER_API_URL');
  }

  const connectSources = ["'self'"];
  if (workerCheck.origin) {
    connectSources.push(workerCheck.origin);
  }
  connectSources.push('https://scanner.tradingview.com');

  const mode = isProd
    ? 'production-worker'
    : (workerCheck.configured ? 'hybrid-worker' : 'telegram-only');

  return Object.freeze({
    deployTarget,
    mode,
    telegramAppId,
    webAppOrigin,
    webAppUrl,
    workerApiUrl: workerCheck.url,
    workerApiOrigin: workerCheck.origin,
    cspConnectSrc: `connect-src ${connectSources.join(' ')}`,
  });
}

export function resolvePagesApiProxyConfig(env = {}, requestUrl = null) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  let reqOrigin = null;
  let reqHostname = '';
  if (requestUrl) {
    try {
      const parsedReq = new URL(String(requestUrl));
      reqOrigin = parsedReq.origin;
      reqHostname = parsedReq.hostname.toLowerCase();
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_REQUEST_URL',
        message: 'Malformed Pages request URL',
      };
    }
  }

  let target;
  try {
    const rawTarget = sourceEnv.PAGES_DEPLOY_TARGET ?? sourceEnv.DEPLOY_TARGET;
    if (rawTarget !== undefined && rawTarget !== null && String(rawTarget).trim() !== '') {
      target = resolvePagesDeployTarget(sourceEnv);
    } else if (
      String(sourceEnv.APP_ENV || '').trim().toLowerCase() === 'production' ||
      reqHostname === 'amir-btc-assistant-pages.pages.dev' ||
      reqHostname === 'amir-btc.pages.dev'
    ) {
      target = 'production';
    } else {
      target = 'staging';
    }
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'INVALID_DEPLOY_TARGET',
      message: err?.message || 'Invalid deployment target',
    };
  }

  const rawWorkerUrl = sourceEnv.WORKER_API_URL ?? sourceEnv.API_ORIGIN;
  if (rawWorkerUrl === undefined || rawWorkerUrl === null || String(rawWorkerUrl).trim() === '') {
    return {
      ok: false,
      status: 503,
      code: 'API_PROXY_UNCONFIGURED',
      message: 'Worker API origin is not configured',
    };
  }

  try {
    const check = validateOptionalHttpsOriginUrl(rawWorkerUrl, 'WORKER_API_URL', {
      target,
      allowPagesOrigin: false,
      requireOriginOnly: true,
    });
    if (!check.configured || !check.origin) {
      return {
        ok: false,
        status: 503,
        code: 'API_PROXY_UNCONFIGURED',
        message: 'Worker API origin is not configured',
      };
    }
    if (reqOrigin && check.origin === reqOrigin) {
      return {
        ok: false,
        status: 500,
        code: 'INVALID_API_PROXY_ORIGIN',
        message: 'Refusing self-referential Pages API proxy origin',
      };
    }
    return {
      ok: true,
      target,
      targetOrigin: check.origin,
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'INVALID_API_PROXY_ORIGIN',
      message: err?.message || 'Invalid Worker API origin',
    };
  }
}

export function applyApiBaseToHtml(html, buildConfig) {
  if (!buildConfig || !buildConfig.workerApiUrl) {
    // Telegram-only mode: preserve same-origin / App 8755978320 API_BASE script in index.html.
    return html;
  }
  const pattern = /<script>window\.API_BASE = .*?<\/script>/;
  if (!pattern.test(html)) {
    throw new Error('MISSING_API_BASE_PLACEHOLDER: index.html does not contain window.API_BASE script tag');
  }
  const apiBaseScript = `<script>window.API_BASE = ${JSON.stringify(buildConfig.workerApiUrl)};</script>`;
  return html.replace(pattern, apiBaseScript);
}

export function buildCspReportOnlyHeader(buildConfig) {
  const connectDirective = buildConfig?.cspConnectSrc || "connect-src 'self' https://scanner.tradingview.com";
  return `object-src 'none'; base-uri 'self'; script-src 'self' 'unsafe-inline' https://telegram.org https://s3.tradingview.com; img-src 'self' data: https:; ${connectDirective}; frame-src https://*.tradingview.com; form-action 'self'; worker-src 'none'; manifest-src 'none'; media-src 'none'`;
}
