// tgcloud/handlers/callback_query.js
// Official Telegram Serverless Native Handler for `callback_query` updates.
// Signature: `export default async function(payload, ctx)`

import { db as nativeDb } from "sdk/db";
import { api as nativeApi } from "sdk/api";
import { handleNativeCallbackQueryUpdate } from "../lib/bot-dispatcher.js";
import { runOpportunisticOutboxDrain } from "../lib/outbox-runner.js";
import { resolveStagingConfig } from "../lib/staging-config.js";

export default async function (payload, ctx, options = {}) {
  const stagingConfig = resolveStagingConfig(options, ctx);
  const result = await handleNativeCallbackQueryUpdate(payload, ctx, {
    ...options,
    webAppUrl: stagingConfig.webAppUrl,
    requiredChannel: stagingConfig.requiredChannel,
    botUsername: stagingConfig.botUsername,
  });

  if (
    result &&
    result.ok === true &&
    result.dispatched === true &&
    options.disableOpportunisticOutboxDrain !== true
  ) {
    const effectiveDb = options.db || ctx?.db || nativeDb;
    const effectiveApi = options.api || options.apiClient || ctx?.api || nativeApi;
    const effectivePrefix = options.prefix ?? ctx?.prefix ?? "";
    const effectiveNowSec =
      options.nowSec !== undefined
        ? Number(options.nowSec)
        : ctx?.nowSec !== undefined
          ? Number(ctx.nowSec)
          : Math.floor(Date.now() / 1000);

    await runOpportunisticOutboxDrain(effectiveDb, {
      apiClient: effectiveApi,
      prefix: effectivePrefix,
      source: "handler_callback_query",
      nowSec: effectiveNowSec,
      batchSize: options.opportunisticOutboxBatchSize,
      sendTimeoutMs: options.opportunisticOutboxTimeoutMs,
      InputFileClass: options.InputFileClass,
    });
  }

  return result;
}
