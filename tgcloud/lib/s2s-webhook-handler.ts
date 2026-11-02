/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Telegram Serverless S2S Webhook Endpoint Handler
 * Path: POST /api/internal/s2s/telegram/webhook
 * 
 * Requirements:
 * - Verify HMAC-SHA256 signature using canonical format: ${timestamp}:${nonce}:${method}:${action}:${rawBody}
 * - Enforce timestamp freshness (e.g. within 300 seconds) and constant-time comparison.
 * - Validate headers, signature format, payload size (< 1MB), JSON structure, and update_id.
 * - Enforce replay protection and atomic update_id deduplication using SQLite unique constraints.
 * - Store accepted Telegram Updates durably before invoking Bot Dispatcher and returning HTTP 200.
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

  // 8. Durable Storage & Atomic update_id Deduplication (Idempotency)
  try {
    await ctx.db.run(
      `CREATE TABLE IF NOT EXISTS ${p}telegram_updates (
         update_id INTEGER PRIMARY KEY,
         payload TEXT NOT NULL,
         status TEXT DEFAULT 'processed',
         created_at INTEGER NOT NULL
       )`
    );

    await ctx.db.run(
      `INSERT INTO ${p}telegram_updates (update_id, payload, status, created_at)
       VALUES (:uid, :payload, 'processed', unixepoch())`,
      { ':uid': updateId, ':payload': rawBody }
    );
  } catch (err: any) {
    if (err?.message?.includes('UNIQUE constraint failed')) {
      // Duplicate update_id -> Idempotent success acknowledgment without redispatching
      return ctx.json({ status: 'success', duplicate: true, update_id: updateId }, 200);
    }
    // Persistence failure -> Return 500 so ingress retries
    return ctx.json({ status: 'error', message: 'Durable persistence failure', error: err?.message }, 500);
  }

  // 9. Invoke Bot Dispatcher immediately after durable persistence
  try {
    await dispatchTelegramUpdate(update, {
      db: ctx.db,
      prefix: ctx.prefix,
      botToken: ctx.botToken || process.env.TELEGRAM_BOT_TOKEN,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (dispatchErr: any) {
    // Log dispatch error but do not fail S2S response if update is durably stored
    console.error('Bot dispatcher error after durable persist:', dispatchErr);
  }

  return ctx.json({ status: 'success', accepted: true, update_id: updateId }, 200);
}
