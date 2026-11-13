// scripts/pages-config.mjs
// Pure Node helper for validating and resolving static Mini App / Pages build configuration.
// Zero external dependencies (no esbuild import) so build isolation can be tested offline.

export const TELEGRAM_TEST_APP_ID = '8755978320';
export const TELEGRAM_TEST_WEBAPP_ORIGIN = 'https://app8755978320.tgcloud.ai';
export const TELEGRAM_TEST_WEBAPP_URL = 'https://app8755978320.tgcloud.ai/';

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

export function validateOptionalHttpsOriginUrl(rawValue, label = 'URL') {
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
  if (!parsed.hostname || !parsed.hostname.includes('.')) {
    throw new Error(`INVALID_${label}: Hostname must be a valid FQDN`);
  }
  if (isForbiddenProductionHost(parsed.hostname)) {
    throw new Error(`FORBIDDEN_PRODUCTION_${label}: Refusing Production host "${parsed.hostname}"`);
  }
  return {
    configured: true,
    url: trimmed.replace(/\/+$/, ''),
    origin: parsed.origin,
  };
}

export function validateTelegramAppId(rawValue) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return TELEGRAM_TEST_APP_ID;
  }
  const trimmed = String(rawValue).trim();
  if (!/^\d{5,20}$/.test(trimmed) || /^0+$/.test(trimmed)) {
    throw new Error(`INVALID_TELEGRAM_APP_ID: "${trimmed}" is not a valid numeric Telegram App ID`);
  }
  return trimmed;
}

export function resolvePagesBuildConfig(env = process.env) {
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const telegramAppId = validateTelegramAppId(sourceEnv.TELEGRAM_APP_ID);

  const webAppCheck = validateOptionalHttpsOriginUrl(
    sourceEnv.TELEGRAM_WEBAPP_URL ?? sourceEnv.WEBAPP_URL,
    'WEBAPP_URL',
  );
  const webAppOrigin = webAppCheck.configured ? webAppCheck.origin : TELEGRAM_TEST_WEBAPP_ORIGIN;
  const webAppUrl = webAppCheck.configured ? `${webAppCheck.url}/` : TELEGRAM_TEST_WEBAPP_URL;

  const workerCheck = validateOptionalHttpsOriginUrl(sourceEnv.WORKER_API_URL, 'WORKER_API_URL');
  const connectSources = ["'self'"];
  if (workerCheck.origin) {
    connectSources.push(workerCheck.origin);
  }
  connectSources.push('https://scanner.tradingview.com');

  return Object.freeze({
    mode: workerCheck.configured ? 'hybrid-worker' : 'telegram-only',
    telegramAppId,
    webAppOrigin,
    webAppUrl,
    workerApiUrl: workerCheck.url,
    workerApiOrigin: workerCheck.origin,
    cspConnectSrc: `connect-src ${connectSources.join(' ')}`,
  });
}

export function applyApiBaseToHtml(html, buildConfig) {
  if (!buildConfig || !buildConfig.workerApiUrl) {
    // Telegram-only mode: preserve same-origin / App 8755978320 API_BASE script in index.html.
    return html;
  }
  const apiBaseScript = `<script>window.API_BASE = ${JSON.stringify(buildConfig.workerApiUrl)};</script>`;
  return html.replace(
    /<script>window\.API_BASE = .*?<\/script>/,
    apiBaseScript,
  );
}

export function buildCspReportOnlyHeader(buildConfig) {
  const connectDirective = buildConfig?.cspConnectSrc || "connect-src 'self' https://scanner.tradingview.com";
  return `object-src 'none'; base-uri 'self'; script-src 'self' 'unsafe-inline' https://telegram.org https://s3.tradingview.com; img-src 'self' data: https:; ${connectDirective}; frame-src https://*.tradingview.com; form-action 'self'; worker-src 'none'; manifest-src 'none'; media-src 'none'`;
}
