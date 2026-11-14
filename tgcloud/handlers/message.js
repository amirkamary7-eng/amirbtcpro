// tgcloud/handlers/message.js
// Official Telegram Serverless Native Handler for `message` updates.
// Signature: `export default async function(payload, ctx)`

import { handleNativeMessageUpdate } from "../lib/bot-dispatcher.js";
import { resolveStagingConfig } from "../lib/staging-config.js";

export default async function (payload, ctx, options = {}) {
  const stagingConfig = resolveStagingConfig(options, ctx);
  return await handleNativeMessageUpdate(payload, ctx, {
    ...options,
    telegramAppId: stagingConfig.telegramAppId,
    webAppUrl: stagingConfig.webAppUrl,
    requiredChannel: stagingConfig.requiredChannel,
    botUsername: stagingConfig.botUsername,
  });
}
