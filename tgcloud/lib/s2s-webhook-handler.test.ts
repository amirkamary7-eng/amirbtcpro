/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { handleS2STelegramWebhook } from './s2s-webhook-handler.ts';
import assert from 'assert';
import crypto from 'crypto';

class MockContext {
  method: string;
  headers: Record<string, string>;
  body: any;
  rawBody: string;
  prefix: string;
  db: any;
  responseStatus: number = 200;
  responseBody: any = null;

  constructor(method: string, headers: Record<string, string>, body: any, rawBody: string, db: any) {
    this.method = method;
    this.headers = headers;
    this.body = body;
    this.rawBody = rawBody;
    this.prefix = '';
    this.db = db;
  }

  json(data: any, status = 200) {
    this.responseStatus = status;
    this.responseBody = data;
    return { status, data };
  }
}

class MockDB {
  nonces = new Set<string>();
  updates = new Map<number, string>();
  secrets = new Map<string, string>([['s2s_signing_secret', 'test_secret_key']]);
  failPersistence = false;

  async get(sql: string, params?: any) {
    if (sql.includes('_system_secrets')) {
      return { secret_value: this.secrets.get('s2s_signing_secret') };
    }
    return null;
  }

  async run(sql: string, params?: any) {
    if (sql.includes('_s2s_nonces')) {
      const nonce = params?.[':nonce'];
      if (this.nonces.has(nonce)) {
        throw new Error('UNIQUE constraint failed: _s2s_nonces.nonce');
      }
      this.nonces.add(nonce);
      return;
    }
    if (sql.includes('telegram_updates')) {
      if (this.failPersistence) {
        throw new Error('Database disk full / write error');
      }
      const uid = params?.[':uid'];
      if (this.updates.has(uid)) {
        throw new Error('UNIQUE constraint failed: telegram_updates.update_id');
      }
      this.updates.set(uid, params?.[':payload']);
      return;
    }
  }
}

async function runTests() {
  console.log('=== Running S2S Webhook Endpoint Unit Tests ===');

  const secret = 'test_secret_key';

  function signRequest(method: string, action: string, timestamp: string, nonce: string, rawBody: string) {
    const canonical = `${timestamp}:${nonce}:${method}:${action}:${rawBody}`;
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  // Test 1: Valid HMAC acceptance & durable insert
  {
    const db = new MockDB();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const body = JSON.stringify({ update_id: 111, message: { text: 'hello' } });
    const sig = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce, body);

    const ctx = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': sig,
      },
      JSON.parse(body),
      body,
      db
    );

    await handleS2STelegramWebhook(ctx);
    assert.strictEqual(ctx.responseStatus, 200);
    assert.strictEqual(ctx.responseBody.accepted, true);
    console.log('[PASS] Test 1: Valid HMAC acceptance & durable insert');
  }

  // Test 2: Invalid Signature Rejection (401)
  {
    const db = new MockDB();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const body = JSON.stringify({ update_id: 222 });

    const ctx = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': 'bad_signature_hex',
      },
      JSON.parse(body),
      body,
      db
    );

    await handleS2STelegramWebhook(ctx);
    assert.strictEqual(ctx.responseStatus, 401);
    console.log('[PASS] Test 2: Invalid Signature Rejection (401)');
  }

  // Test 3: Nonce Replay Rejection (409)
  {
    const db = new MockDB();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = 'replayed-nonce-123';
    const body = JSON.stringify({ update_id: 333 });
    const sig = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce, body);

    const ctx1 = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': sig,
      },
      JSON.parse(body),
      body,
      db
    );
    await handleS2STelegramWebhook(ctx1);
    assert.strictEqual(ctx1.responseStatus, 200);

    // Replay same nonce with new update_id
    const body2 = JSON.stringify({ update_id: 334 });
    const sig2 = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce, body2);
    const ctx2 = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': sig2,
      },
      JSON.parse(body2),
      body2,
      db
    );
    await handleS2STelegramWebhook(ctx2);
    assert.strictEqual(ctx2.responseStatus, 409);
    console.log('[PASS] Test 3: Nonce Replay Rejection (409)');
  }

  // Test 4: Duplicate update_id Idempotency (200)
  {
    const db = new MockDB();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce1 = crypto.randomUUID();
    const body = JSON.stringify({ update_id: 444 });
    const sig1 = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce1, body);

    const ctx1 = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce1,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': sig1,
      },
      JSON.parse(body),
      body,
      db
    );
    await handleS2STelegramWebhook(ctx1);
    assert.strictEqual(ctx1.responseStatus, 200);

    // Same update_id with new nonce
    const nonce2 = crypto.randomUUID();
    const sig2 = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce2, body);
    const ctx2 = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce2,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': sig2,
      },
      JSON.parse(body),
      body,
      db
    );
    await handleS2STelegramWebhook(ctx2);
    assert.strictEqual(ctx2.responseStatus, 200);
    assert.strictEqual(ctx2.responseBody.duplicate, true);
    console.log('[PASS] Test 4: Duplicate update_id Idempotency (200)');
  }

  // Test 5: Persistence Failure -> Non-2xx (500)
  {
    const db = new MockDB();
    db.failPersistence = true;
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const body = JSON.stringify({ update_id: 555 });
    const sig = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce, body);

    const ctx = new MockContext(
      'POST',
      {
        'x-s2s-timestamp': timestamp,
        'x-s2s-nonce': nonce,
        'x-s2s-action': '/api/internal/s2s/telegram/webhook',
        'x-s2s-signature': sig,
      },
      JSON.parse(body),
      body,
      db
    );
    await handleS2STelegramWebhook(ctx);
    assert.strictEqual(ctx.responseStatus, 500);
    console.log('[PASS] Test 5: Persistence Failure -> Non-2xx (500)');
  }

  console.log('=== ALL S2S WEBHOOK ENDPOINT TESTS PASSED ===');
}

runTests().catch(err => {
  console.error('S2S webhook test failed:', err);
  process.exit(1);
});
