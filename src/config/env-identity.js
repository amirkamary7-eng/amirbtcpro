// src/config/env-identity.js
// Centralized Environment Identity & Fail-Closed Validation for Worker Runtime (H-3).
//
// Constraints:
// - Zero Node built-ins, zero external dependencies (runs identically in Cloudflare
//   Workers V8 isolate, Node.js ESM, and CJS test harnesses).
// - All internal constants/helpers are declared locally before export wrappers so
//   regex-based ESM->CJS test loaders can resolve sibling references safely.
// - Zero fallback from development/staging to production BOT_USERNAME or WEBAPP_URL.

const _VALID_APP_ENVS = Object.freeze(["production", "staging", "development"]);

const _FORBIDDEN_PRODUCTION_BOTS = Object.freeze([
  "amir_btc_assistantbot",
  "amirbtcassistantbot",
]);

const _FORBIDDEN_PRODUCTION_HOSTS = Object.freeze([
  "api.amirbtc.com",
  "amirbtc.com",
  "amir-btc-assistant-api-production.amirkamari9939.workers.dev",
  "amir-btc-assistant-pages.pages.dev",
  "amir-btc.pages.dev",
]);

const _NON_PROD_BOT_TOKENS = new Set([
  "staging",
  "stage",
  "test",
  "dev",
  "development",
  "preview",
  "sandbox",
  "local",
  "mock",
  "qa",
]);

const _NON_PROD_BOT_SUFFIXES = Object.freeze([
  "stagingbot",
  "stagebot",
  "testbot",
  "devbot",
  "previewbot",
  "sandboxbot",
  "localbot",
  "mockbot",
  "qabot",
]);

const _PROD_ONLY_BOT_TOKENS = new Set([
  "prod",
  "production",
]);

const _NON_PROD_HOST_TOKENS = new Set([
  "staging",
  "stage",
  "test",
  "dev",
  "development",
  "preview",
  "sandbox",
  "local",
  "mock",
]);

function _resolveAppEnv(env) {
  if (!env || typeof env !== "object") return "unknown";
  const raw = env.APP_ENV;
  if (typeof raw !== "string") return "unknown";
  if (raw === "production" || raw === "staging" || raw === "development") {
    return raw;
  }
  return "unknown";
}

function _isIpAddressLiteral(rawHostname) {
  if (typeof rawHostname !== "string") return false;
  const host = rawHostname.trim().toLowerCase();
  if (!host) return false;
  if (host.includes(":") || (host.startsWith("[") && host.endsWith("]"))) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function _isLocalhostHostname(rawHostname) {
  if (typeof rawHostname !== "string") return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function _isTgCloudHost(rawHostname) {
  if (typeof rawHostname !== "string") return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  return host === "tgcloud.ai" || host.endsWith(".tgcloud.ai");
}

function _isWorkersDevHost(rawHostname) {
  if (typeof rawHostname !== "string") return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  return host === "workers.dev" || host.endsWith(".workers.dev");
}

function _isForbiddenProductionHost(rawHostname) {
  if (typeof rawHostname !== "string") return false;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  if (host === "api.amirbtc.com" || host === "amirbtc.com" || host.endsWith(".amirbtc.com")) {
    return true;
  }
  if (
    host === "amir-btc-assistant-api-production" ||
    host.startsWith("amir-btc-assistant-api-production.") ||
    host.includes("amir-btc-assistant-api-production")
  ) {
    return true;
  }
  if (
    host === "amir-btc-assistant-pages.pages.dev" ||
    host.endsWith(".amir-btc-assistant-pages.pages.dev") ||
    host === "amir-btc.pages.dev" ||
    host.endsWith(".amir-btc.pages.dev")
  ) {
    return true;
  }
  return false;
}

function _isNonProductionHostForProd(rawHostname) {
  if (typeof rawHostname !== "string") return true;
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return true;

  if (
    _isLocalhostHostname(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".test") ||
    host.endsWith(".example") ||
    host.endsWith(".invalid")
  ) {
    return true;
  }

  if (_isIpAddressLiteral(host)) {
    return true;
  }

  if (_isTgCloudHost(host)) {
    return true;
  }

  if (_isWorkersDevHost(host) || host === "api.amirbtc.com") {
    return true;
  }

  const labels = host.split(".").filter(Boolean);
  const nonTldLabels = labels.length > 1 ? labels.slice(0, -1) : labels;
  for (const label of nonTldLabels) {
    if (_NON_PROD_HOST_TOKENS.has(label)) {
      return true;
    }
    const parts = label.split("-").filter(Boolean);
    if (parts.some((p) => _NON_PROD_HOST_TOKENS.has(p))) {
      return true;
    }
  }

  return false;
}

function _normalizeBotHandleForCheck(rawBot) {
  let s = String(rawBot || "").trim();
  const lower = s.toLowerCase();
  if (lower.startsWith("https://t.me/")) {
    s = s.slice("https://t.me/".length);
  } else if (lower.startsWith("http://t.me/")) {
    s = s.slice("http://t.me/".length);
  } else if (lower.startsWith("t.me/")) {
    s = s.slice("t.me/".length);
  }
  const slashIdx = s.indexOf("/");
  if (slashIdx >= 0) s = s.slice(0, slashIdx);
  const qIdx = s.indexOf("?");
  if (qIdx >= 0) s = s.slice(0, qIdx);
  return s.replace(/^@+/, "").trim().toLowerCase();
}

function _isForbiddenProductionBot(rawBot) {
  if (typeof rawBot !== "string") return false;
  const normalized = _normalizeBotHandleForCheck(rawBot);
  if (!normalized) return false;
  if (_FORBIDDEN_PRODUCTION_BOTS.includes(normalized)) {
    return true;
  }
  const tokens = normalized.split(/[_-]+/).filter(Boolean);
  if (tokens.some((t) => _PROD_ONLY_BOT_TOKENS.has(t))) {
    return true;
  }
  return false;
}

function _isNonProductionBotForProd(rawBot) {
  if (typeof rawBot !== "string") return true;
  const normalized = _normalizeBotHandleForCheck(rawBot);
  if (!normalized) return true;
  const tokens = normalized.split(/[_-]+/).filter(Boolean);
  if (tokens.some((t) => _NON_PROD_BOT_TOKENS.has(t))) {
    return true;
  }
  if (_NON_PROD_BOT_SUFFIXES.some((sfx) => normalized === sfx || normalized.endsWith(sfx))) {
    return true;
  }
  return false;
}

function _validateBotUsername(rawValue, appEnv) {
  if (appEnv !== "production" && appEnv !== "staging" && appEnv !== "development") {
    return { ok: false, value: "", reason: "UNKNOWN_APP_ENV" };
  }
  if (rawValue === undefined || rawValue === null) {
    return { ok: false, value: "", reason: "MISSING_BOT_USERNAME" };
  }
  const raw = String(rawValue).trim();
  if (!raw) {
    return { ok: false, value: "", reason: "MISSING_BOT_USERNAME" };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, value: "", reason: "INVALID_BOT_USERNAME" };
  }
  const handle = raw.startsWith("@") ? raw.slice(1) : raw;
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(handle) || !/bot$/i.test(handle)) {
    return { ok: false, value: "", reason: "INVALID_BOT_USERNAME" };
  }

  if (appEnv === "production") {
    if (_isNonProductionBotForProd(handle)) {
      return { ok: false, value: "", reason: "FORBIDDEN_NON_PRODUCTION_BOT_USERNAME" };
    }
    return { ok: true, value: handle, reason: null };
  }

  if (_isForbiddenProductionBot(handle)) {
    return { ok: false, value: "", reason: "FORBIDDEN_PRODUCTION_BOT_USERNAME" };
  }
  return { ok: true, value: handle, reason: null };
}

function _validateWebAppUrl(rawValue, appEnv) {
  if (appEnv !== "production" && appEnv !== "staging" && appEnv !== "development") {
    return { ok: false, url: "", origin: "", reason: "UNKNOWN_APP_ENV" };
  }
  if (rawValue === undefined || rawValue === null) {
    return { ok: false, url: "", origin: "", reason: "MISSING_WEBAPP_URL" };
  }
  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return { ok: false, url: "", origin: "", reason: "MISSING_WEBAPP_URL" };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed) || trimmed.includes("@") || trimmed.includes("#") || trimmed.includes("..")) {
    return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL" };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL" };
  }

  const protocol = parsed.protocol;
  const hostname = parsed.hostname.toLowerCase();

  if (appEnv === "production") {
    if (protocol !== "https:") {
      return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_PROTOCOL" };
    }
    if (!hostname || !hostname.includes(".") || _isIpAddressLiteral(hostname)) {
      return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_HOST" };
    }
    if (_isNonProductionHostForProd(hostname)) {
      return { ok: false, url: "", origin: "", reason: "FORBIDDEN_NON_PRODUCTION_WEBAPP_URL" };
    }
    return { ok: true, url: trimmed, origin: parsed.origin, reason: null };
  }

  if (appEnv === "staging") {
    if (protocol !== "https:") {
      return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_PROTOCOL" };
    }
    if (!hostname || !hostname.includes(".") || _isLocalhostHostname(hostname) || _isIpAddressLiteral(hostname)) {
      return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_HOST" };
    }
    if (_isForbiddenProductionHost(hostname)) {
      return { ok: false, url: "", origin: "", reason: "FORBIDDEN_PRODUCTION_WEBAPP_URL" };
    }
    return { ok: true, url: trimmed, origin: parsed.origin, reason: null };
  }

  // development
  if (protocol === "http:") {
    if (!_isLocalhostHostname(hostname)) {
      return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_PROTOCOL" };
    }
  } else if (protocol !== "https:") {
    return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_PROTOCOL" };
  }

  if (!hostname) {
    return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_HOST" };
  }
  if (_isForbiddenProductionHost(hostname)) {
    return { ok: false, url: "", origin: "", reason: "FORBIDDEN_PRODUCTION_WEBAPP_URL" };
  }
  if (!_isLocalhostHostname(hostname) && !hostname.includes(".")) {
    return { ok: false, url: "", origin: "", reason: "INVALID_WEBAPP_URL_HOST" };
  }

  return { ok: true, url: trimmed, origin: parsed.origin, reason: null };
}

function _resolveBotUsername(env) {
  const appEnv = _resolveAppEnv(env);
  return _validateBotUsername(env ? env.BOT_USERNAME : undefined, appEnv).value;
}

function _resolveValidatedWebAppUrl(env, options = {}) {
  const cacheBust = options && options.cacheBust !== undefined ? Boolean(options.cacheBust) : true;
  const appEnv = _resolveAppEnv(env);
  const check = _validateWebAppUrl(env ? env.WEBAPP_URL : undefined, appEnv);
  if (!check.ok || !check.url) return "";
  if (!cacheBust) return check.url;
  try {
    const dayStamp = Math.floor(Date.now() / 86400000).toString(36);
    const url = new URL(check.url);
    url.searchParams.set("_v", dayStamp);
    return url.toString();
  } catch {
    return "";
  }
}

function _resolveWebAppOrigin(env) {
  const appEnv = _resolveAppEnv(env);
  return _validateWebAppUrl(env ? env.WEBAPP_URL : undefined, appEnv).origin;
}

function _getEnvironmentIdentity(env) {
  const appEnv = _resolveAppEnv(env);
  const botCheck = _validateBotUsername(env ? env.BOT_USERNAME : undefined, appEnv);
  const webAppCheck = _validateWebAppUrl(env ? env.WEBAPP_URL : undefined, appEnv);
  return Object.freeze({
    appEnv,
    isProduction: appEnv === "production",
    isStaging: appEnv === "staging",
    isDevelopment: appEnv === "development",
    isKnownEnv: appEnv !== "unknown",
    botUsername: botCheck.value,
    botUsernameValid: botCheck.ok,
    botUsernameReason: botCheck.reason,
    webAppUrl: webAppCheck.url,
    webAppOrigin: webAppCheck.origin,
    webAppUrlValid: webAppCheck.ok,
    webAppUrlReason: webAppCheck.reason,
  });
}

export const VALID_APP_ENVS = _VALID_APP_ENVS;
export const FORBIDDEN_PRODUCTION_BOTS = _FORBIDDEN_PRODUCTION_BOTS;
export const FORBIDDEN_PRODUCTION_HOSTS = _FORBIDDEN_PRODUCTION_HOSTS;

export function resolveAppEnv(env) {
  return _resolveAppEnv(env);
}

export function isForbiddenProductionBot(rawBot) {
  return _isForbiddenProductionBot(rawBot);
}

export function isNonProductionBotForProd(rawBot) {
  return _isNonProductionBotForProd(rawBot);
}

export function isForbiddenProductionHost(rawHostname) {
  return _isForbiddenProductionHost(rawHostname);
}

export function isNonProductionHostForProd(rawHostname) {
  return _isNonProductionHostForProd(rawHostname);
}

export function validateBotUsername(rawValue, appEnv) {
  return _validateBotUsername(rawValue, appEnv);
}

export function validateWebAppUrl(rawValue, appEnv) {
  return _validateWebAppUrl(rawValue, appEnv);
}

export function resolveBotUsername(env) {
  return _resolveBotUsername(env);
}

export function resolveValidatedWebAppUrl(env, options = {}) {
  return _resolveValidatedWebAppUrl(env, options);
}

export function resolveWebAppOrigin(env) {
  return _resolveWebAppOrigin(env);
}

export function getEnvironmentIdentity(env) {
  return _getEnvironmentIdentity(env);
}
