// tgcloud/handlers/message.js
// Official Telegram Serverless Native Handler for `message` updates.
// Signature: `export default async function(payload, ctx)`

import { handleNativeMessageUpdate } from "../lib/bot-dispatcher.js";

export default async function (payload, ctx) {
  return await handleNativeMessageUpdate(payload, ctx);
}
