/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cloudflare Worker Telegram Webhook Ingress & S2S HMAC Signer
 * 
 * Requirements:
 * - Accept Telegram webhook POST requests.
 * - Validate X-Telegram-Bot-Api-Secret-Token against env.TELEGRAM_WEBHOOK_SECRET.
 * - Sign outbound S2S request using Web Crypto HMAC-SHA256 bound to timestamp, nonce, method, path, and raw body.
 * - Forward request to Telegram Serverless Backend.
 * - Handle backend timeout / failure safely without premature ACK.
 */

export interface Env {
  BACKEND_URL: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  S2S_SIGNING_SECRET: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 1. Enforce POST method
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ status: 'error', message: 'Method not allowed' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 2. Validate Telegram Bot API Secret Token
    const incomingSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!env.TELEGRAM_WEBHOOK_SECRET || incomingSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
      return new Response(JSON.stringify({ status: 'error', message: 'Unauthorized webhook secret' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 3. Read and validate raw request body size (< 1MB)
    const rawBody = await request.text();
    if (rawBody.length > 1024 * 1024) {
      return new Response(JSON.stringify({ status: 'error', message: 'Payload too large' }), {
        status: 413,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    let update: any;
    try {
      update = JSON.parse(rawBody);
    } catch {
      return new Response(JSON.stringify({ status: 'error', message: 'Invalid JSON payload' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (!update || typeof update.update_id !== 'number') {
      return new Response(JSON.stringify({ status: 'error', message: 'Invalid Telegram update structure' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // 4. Prepare S2S HMAC Signature using Web Crypto
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const method = 'POST';
    const action = '/api/internal/s2s/telegram/webhook';

    const canonicalString = `${timestamp}:${nonce}:${method}:${action}:${rawBody}`;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(env.S2S_SIGNING_SECRET || 'fallback_s2s_secret'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const signatureBuffer = await crypto.subtle.sign(
      'HMAC',
      key,
      enc.encode(canonicalString)
    );
    const signatureHex = Array.from(new Uint8Array(signatureBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');

    // 5. Forward to Telegram Serverless Backend
    const backendUrl = `${env.BACKEND_URL || 'http://localhost:3000'}${action}`;
    
    try {
      const backendRes = await fetch(backendUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-S2S-Timestamp': timestamp,
          'X-S2S-Nonce': nonce,
          'X-S2S-Action': action,
          'X-S2S-Signature': signatureHex,
        },
        body: rawBody,
      });

      const backendData = await backendRes.json().catch(() => ({}));

      if (!backendRes.ok) {
        // Return 502 Bad Gateway to Telegram so Telegram retries later if backend fails
        return new Response(JSON.stringify({ status: 'error', message: 'Backend delivery failed', details: backendData }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Durable acceptance confirmed by backend
      return new Response(JSON.stringify({ status: 'success', accepted: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    } catch (err: any) {
      // Network or timeout failure -> Return 503 so Telegram retries
      return new Response(JSON.stringify({ status: 'error', message: 'Backend connection error', error: err?.message }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  },
};
