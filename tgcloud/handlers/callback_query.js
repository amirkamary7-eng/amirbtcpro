// tgcloud/handlers/callback_query.js
// Official Telegram Serverless Native Handler for `callback_query` updates.
// Signature: `export default async function(payload, ctx)`

import { handleNativeCallbackQueryUpdate } from "../lib/bot-dispatcher.js";

export default async function (payload, ctx) {
  return await handleNativeCallbackQueryUpdate(payload, ctx);
}
