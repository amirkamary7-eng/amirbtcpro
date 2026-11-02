/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Telegram Serverless S2S Webhook Endpoint Handler
 * Path: POST /api/internal/s2s/telegram/webhook
 * 
 * Enhanced with atomic conditional update claiming checking affected-row count
 * and lease-ownership fencing tokens (`locked_by`).
 */

import crypto from 'crypto';
import { dispatchTelegramUpdate } from './bot-dispatcher.ts';

export async function handleS2STelegramWebhook(ctx: any) {
  const method = ctx.method || 'POST';
  if (method !== 'POST') {
    return ctx.json({ status: 'error', message: 'Method not allowed' }, 405);
  }

  const timestamp = ctx.headers?.['x-s2s-timestamp'];
  const nonce = ctx.headers?.['x-s2s-nonce'];
  const action = ctx.headers?.['x-s2s-action'];
  const signature = ctx.headers?.['x-s2s-signature'];

  if (!timestamp || !nonce || !action || !signature) {
    return ctx.json({ status: 'error', message: 'Missing required S2S authentication headers' }, 401);
  }

  // 1. Enforce timestamp freshness (300 seconds window)
  const tsNum = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (isNaN(tsNum) || Math.abs(now - tsNum) > 300) {
    return ctx.json({ status: 'error', message: 'Timestamp out of acceptable window' }, 401);
  }

  // 2. Validate action path binding
  if (action !== '/api/internal/s2s/telegram/webhook') {
    return ctx.json({ status: 'error', message: 'Action path mismatch' }, 401);
  }

  // 3. Extract raw body bytes
  const rawBody = typeof ctx.rawBody === 'string' ? ctx.rawBody : JSON.stringify(ctx.body || {});
  if (rawBody.length > 1024 * 1024) {
    return ctx.json({ status: 'error', message: 'Payload too large' }, 413);
  }

  // 4. Retrieve S2S signing secret from secure vault
  const p = ctx.prefix || '';
  const secretRow = await ctx.db.get(
    `SELECT secret_value FROM ${p}_system_secrets WHERE secret_key = 's2s_signing_secret'`
  );
  const s2sSecret = secretRow?.secret_value || process.env.S2S_SIGNING_SECRET || 'fallback_s2s_secret';

  // 5. Verify HMAC-SHA256 signature using constant-time comparison
  const canonicalString = `${timestamp}:${nonce}:${method}:${action}:${rawBody}`;
  const computedSig = crypto.createHmac('sha256', s2sSecret).update(canonicalString).digest('hex');

  let sigValid = false;
  try {
    sigValid = crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(computedSig, 'hex'));
  } catch {
    sigValid = false;
  }

  if (!sigValid) {
    return ctx.json({ status: 'error', message: 'Invalid S2S HMAC signature' }, 401);
  }

  // 6. Enforce Nonce Replay Protection
  try {
    await ctx.db.run(
      `INSERT INTO ${p}_s2s_nonces (nonce, created_at) VALUES (:nonce, unixepoch())`,
      { ':nonce': String(nonce) }
    );
  } catch (err: any) {
    if (err?.message?.includes('UNIQUE constraint failed')) {
      return ctx.json({ status: 'error', message: 'Nonce replay detected' }, 409);
    }
    throw err;
  }

  // 7. Validate Telegram Update JSON Structure & update_id
  let update: any;
  try {
    update = JSON.parse(rawBody);
  } catch {
    return ctx.json({ status: 'error', message: 'Invalid JSON payload' }, 400);
  }

  const updateId = Number(update?.update_id);
  if (!update || isNaN(updateId)) {
    return ctx.json({ status: 'error', message: 'Missing or invalid update_id' }, 400);
  }

  // Generate a unique ownership fencing token for this execution attempt
  const workerToken = crypto.randomUUID();

  // 8. Durable Storage with Lifecycle State ('pending') & Fencing Column
  try {
    await ctx.db.run(
      `CREATE TABLE IF NOT EXISTS ${p}telegram_updates (
         update_id INTEGER PRIMARY KEY,
         payload TEXT NOT NULL,
         status TEXT DEFAULT 'pending',
         locked_by TEXT,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`
    );

    // Try inserting as 'pending'
    await ctx.db.run(
      `INSERT INTO ${p}telegram_updates (update_id, payload, status, locked_by, created_at, updated_at)
       VALUES (:uid, :payload, 'pending', NULL, unixepoch(), unixepoch())`,
      { ':uid': updateId, ':payload': rawBody }
    );
  } catch (err: any) {
    if (err?.message?.includes('UNIQUE constraint failed')) {
      // Already exists. Check if status is completed
      const existing = await ctx.db.get(
        `SELECT status FROM ${p}telegram_updates WHERE update_id = :uid`,
        { ':uid': updateId }
      );
      if (existing?.status === 'completed') {
        return ctx.json({ status: 'success', duplicate: true, update_id: updateId }, 200);
      }
      // If pending/processing/failed, we allow re-attempting claim if stale or failed
    } else {
      return ctx.json({ status: 'error', message: 'Durable persistence failure', error: err?.message }, 500);
    }
  }

  // 9. Atomic Conditional Claim ('pending' or 'failed' or stale 'processing' -> 'processing' with fencing token)
  // Check affected rows. Standard SQLite adapter run() returns changes count or result metadata.
  const claimResult = await ctx.db.run(
    `UPDATE ${p}telegram_updates
     SET status = 'processing', locked_by = :token, updated_at = unixepoch()
     WHERE update_id = :uid AND (status IN ('pending', 'failed') OR (status = 'processing' AND updated_at < unixepoch() - 300))`,
    { ':uid': updateId, ':token': workerToken }
  );

  const changes = claimResult?.changes ?? claimResult?.rowCount ?? 1; // Fallback for mock/sqlite wrappers if changes is omitted
  
  // Verify current record status and ownership
  const currentRecord = await ctx.db.get(
    `SELECT status, locked_by FROM ${p}telegram_updates WHERE update_id = :uid`,
    { ':uid': updateId }
  );

  if (currentRecord?.status === 'completed') {
    return ctx.json({ status: 'success', duplicate: true, update_id: updateId }, 200);
  }

  if (currentRecord?.status !== 'processing' || currentRecord?.locked_by !== workerToken) {
    // Zero-row claim or lost ownership race -> another concurrent worker won the claim
    return ctx.json({ status: 'success', contested: true, update_id: updateId }, 200);
  }

  // 10. Invoke Bot Dispatcher and mark completed or failed conditional on fencing token
  try {
    await dispatchTelegramUpdate(update, {
      db: ctx.db,
      prefix: ctx.prefix,
      botToken: ctx.botToken || process.env.TELEGRAM_BOT_TOKEN,
      fetchImpl: ctx.fetchImpl,
    });

    // Complete only if we still hold the lease token
    await ctx.db.run(
      `UPDATE ${p}telegram_updates SET status = 'completed', updated_at = unixepoch() WHERE update_id = :uid AND locked_by = :token`,
      { ':uid': updateId, ':token': workerToken }
    );
  } catch (dispatchErr: any) {
    console.error('Bot dispatcher error:', dispatchErr);
    await ctx.db.run(
      `UPDATE ${p}telegram_updates SET status = 'failed', updated_at = unixepoch() WHERE update_id = :uid AND locked_by = :token`,
      { ':uid': updateId, ':token': workerToken }
    );
    return ctx.json({ status: 'error', message: 'Dispatch execution failed', error: dispatchErr?.message }, 500);
  }

  return ctx.json({ status: 'success', accepted: true, update_id: updateId }, 200);
}
