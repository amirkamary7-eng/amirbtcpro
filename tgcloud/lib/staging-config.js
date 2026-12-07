// tgcloud/lib/staging-config.js
// Centralized, non-secret Telegram Serverless staging configuration & fail-closed validators.
//
// Constraints (Telegram Serverless V8 isolate):
// - Zero Node built-ins, zero `process.env`, zero browser APIs, zero npm packages.
// - Zero secrets: tokens and shared secrets live exclusively in `_system_secrets`.
// - Confirmed environment: Telegram App ID 8755978320 / https://app8755978320.tgcloud.ai/.
// - Bot username and required channel remain explicitly null until provisioned;
//   Cloudflare Worker URL targets the official Staging Worker only (fail-closed against Production).

export const TELEGRAM_TEST_APP_ID = "8755978320";
export const TELEGRAM_TEST_WEBAPP_ORIGIN = "https://app8755978320.tgcloud.ai";
export const TELEGRAM_TEST_WEBAPP_URL = "https://app8755978320.tgcloud.ai/";
export const STAGING_ENVIRONMENT_NAME = "telegram-staging";

export const DEFAULT_REQUIRED_CHANNEL = null;
export const DEFAULT_BOT_USERNAME = null;
export const DEFAULT_CLOUDFLARE_BASE_URL = "https://amir-btc-assistant-api-staging.amirkamari9939.workers.dev";

export const FORBIDDEN_PRODUCTION_HOSTS = Object.freeze([
  "api.amirbtc.com",
  "amirbtc.com",
  "amir-btc-assistant-api-production.amirkamari9939.workers.dev",
  "amir-btc-assistant-pages.pages.dev",
  "amir-btc.pages.dev",
]);

export const FORBIDDEN_PRODUCTION_CHANNELS = Object.freeze([
  "amir_btc_2024",
]);

export const FORBIDDEN_PRODUCTION_BOTS = Object.freeze([
  "amir_btc_assistantbot",
  "amirbtcassistantbot",
]);

function stripTelegramLinkPrefix(rawValue) {
  let s = String(rawValue || "").trim();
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

export function isForbiddenProductionHost(rawHostname) {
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
  if (host === "amir-btc-assistant-pages.pages.dev" || host === "amir-btc.pages.dev") {
    return true;
  }
  return false;
}

export function isForbiddenProductionChannel(rawChannel) {
  if (typeof rawChannel !== "string" && typeof rawChannel !== "number") return false;
  const normalized = stripTelegramLinkPrefix(String(rawChannel));
  if (!normalized) return false;
  return FORBIDDEN_PRODUCTION_CHANNELS.includes(normalized);
}

export function isForbiddenProductionBot(rawBot) {
  if (typeof rawBot !== "string") return false;
  const normalized = stripTelegramLinkPrefix(rawBot);
  if (!normalized) return false;
  return FORBIDDEN_PRODUCTION_BOTS.includes(normalized);
}

export function parseValidatedHttpsUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.includes("@") || trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("..")) {
    return null;
  }
  const match = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?(\/[A-Za-z0-9._~\/-]*)?$/i.exec(trimmed);
  if (!match) return null;
  const hostname = match[1].toLowerCase();
  const portStr = match[2] || "";
  if (portStr) {
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }
  if (isForbiddenProductionHost(hostname)) {
    return null;
  }
  const origin = `https://${hostname}${portStr ? `:${portStr}` : ""}`;
  const pathname = match[3] || "";
  if (hostname === "t.me" || hostname === "telegram.me") {
    const seg = pathname.replace(/^\/+/, "").split("/")[0].toLowerCase();
    if (seg && (FORBIDDEN_PRODUCTION_BOTS.includes(seg) || FORBIDDEN_PRODUCTION_CHANNELS.includes(seg))) {
      return null;
    }
  }
  return {
    href: trimmed,
    origin,
    hostname,
    pathname,
  };
}

export function validateCloudflareBaseUrl(rawUrl) {
  const parsed = parseValidatedHttpsUrl(rawUrl);
  if (!parsed) return null;
  return parsed.href.replace(/\/+$/, "");
}

export function validateWebAppUrl(rawUrl) {
  const parsed = parseValidatedHttpsUrl(rawUrl);
  if (!parsed) return null;
  return parsed.href;
}

export function validateTelegramAppId(rawAppId) {
  if (rawAppId === undefined || rawAppId === null) return null;
  const trimmed = String(rawAppId).trim();
  if (!/^\d{5,20}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return trimmed;
}

export function normalizeRequiredChannelHandle(rawChannel) {
  if (rawChannel === undefined || rawChannel === null) return null;
  const raw = String(rawChannel).trim();
  if (!raw || /[\s\u0000-\u001f\u007f\/?#]/.test(raw)) return null;
  if (/^-?\d{5,20}$/.test(raw)) {
    if (/^-?0+$/.test(raw)) return null;
    return raw;
  }
  if (raw.startsWith("@@")) return null;
  const handle = raw.startsWith("@") ? raw.slice(1) : raw;
  if (!/^[A-Za-z][A-Za-z0-9_]{3,63}$/.test(handle)) return null;
  if (FORBIDDEN_PRODUCTION_CHANNELS.includes(handle.toLowerCase())) return null;
  return `@${handle}`;
}

export function buildChannelJoinUrl(rawChannel) {
  const normalized = normalizeRequiredChannelHandle(rawChannel);
  if (!normalized || !normalized.startsWith("@")) return null;
  return `https://t.me/${normalized.slice(1)}`;
}

export function validateBotUsername(rawBot) {
  if (typeof rawBot !== "string") return null;
  const raw = rawBot.trim();
  if (!raw || /[\s\u0000-\u001f\u007f\/?#]/.test(raw)) return null;
  if (raw.startsWith("@@")) return null;
  const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
  if (!/^[A-Za-z0-9_]{3,64}$/.test(cleaned)) return null;
  if (FORBIDDEN_PRODUCTION_BOTS.includes(cleaned.toLowerCase())) return null;
  return cleaned;
}

export function resolveStagingConfig(options = {}, ctx = null) {
  const opts = options && typeof options === "object" ? options : {};
  const context = ctx && typeof ctx === "object" ? ctx : {};

  const hasExplicitAppId = opts.telegramAppId !== undefined || context.telegramAppId !== undefined;
  const rawAppId = opts.telegramAppId !== undefined ? opts.telegramAppId : context.telegramAppId;
  const telegramAppId = hasExplicitAppId ? validateTelegramAppId(rawAppId) : TELEGRAM_TEST_APP_ID;

  const hasExplicitWebAppUrl = opts.webAppUrl !== undefined || context.webAppUrl !== undefined;
  const rawWebAppUrl = opts.webAppUrl !== undefined ? opts.webAppUrl : context.webAppUrl;
  const webAppUrl = hasExplicitWebAppUrl ? validateWebAppUrl(rawWebAppUrl) : TELEGRAM_TEST_WEBAPP_URL;

  const rawRequiredChannel =
    opts.requiredChannel !== undefined
      ? opts.requiredChannel
      : context.requiredChannel !== undefined
        ? context.requiredChannel
        : DEFAULT_REQUIRED_CHANNEL;
  const requiredChannel = normalizeRequiredChannelHandle(rawRequiredChannel);

  const rawBotUsername =
    opts.botUsername !== undefined
      ? opts.botUsername
      : context.botUsername !== undefined
        ? context.botUsername
        : DEFAULT_BOT_USERNAME;
  const botUsername = validateBotUsername(rawBotUsername);

  const rawCloudflareBaseUrl =
    opts.cloudflareBaseUrl !== undefined
      ? opts.cloudflareBaseUrl
      : context.cloudflareBaseUrl !== undefined
        ? context.cloudflareBaseUrl
        : DEFAULT_CLOUDFLARE_BASE_URL;
  const cloudflareBaseUrl = validateCloudflareBaseUrl(rawCloudflareBaseUrl);

  return Object.freeze({
    environment: STAGING_ENVIRONMENT_NAME,
    telegramAppId,
    webAppUrl,
    requiredChannel,
    botUsername,
    cloudflareBaseUrl,
  });
}

export const EXPECTED_STAGING_APP_ID = TELEGRAM_TEST_APP_ID;
export const EXPECTED_STAGING_WEBAPP_ORIGIN = "https://app8755978320.tgcloud.ai";

export function normalizeWebAppOrigin(rawValue) {
  const validated = validateWebAppUrl(rawValue);
  if (!validated) return null;
  try {
    return new URL(validated).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isVerifiedStagingIdentity(identity) {
  if (!identity || typeof identity !== "object") return false;
  const appId = validateTelegramAppId(identity.telegramAppId);
  const origin = normalizeWebAppOrigin(identity.webAppOrigin ?? identity.webAppUrl);
  return appId === EXPECTED_STAGING_APP_ID && origin === EXPECTED_STAGING_WEBAPP_ORIGIN;
}

export const STAGING_DEFAULT_CONFIG = resolveStagingConfig();

export function getDefaultStagingConfig() {
  return STAGING_DEFAULT_CONFIG;
}
