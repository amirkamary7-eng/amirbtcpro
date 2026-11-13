// tgcloud/handlers/callback_query.js
// Official Telegram Serverless Native Handler for `callback_query` updates.
// Signature: `export default async function(payload, ctx)`

import { handleNativeCallbackQueryUpdate } from "../lib/bot-dispatcher.js";
import { resolveStagingConfig } from "../lib/staging-config.js";

export default async function (payload, ctx, options = {}) {
  const stagingConfig = resolveStagingConfig(options, ctx);
  return await handleNativeCallbackQueryUpdate(payload, ctx, {
    ...options,
    telegramAppId: stagingConfig.telegramAppId,
    webAppUrl: stagingConfig.webAppUrl,
    requiredChannel: stagingConfig.requiredChannel,
    botUsername: stagingConfig.botUsername,
  });
}
