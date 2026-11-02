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
  botToken: string;
  fetchImpl: any;
  responseStatus: number = 200;
  responseBody: any = null;

  constructor(method: string, headers: Record<string, string>, body: any, rawBody: string, db: any, fetchImpl?: any) {
    this.method = method;
    this.headers = headers;
    this.body = body;
    this.rawBody = rawBody;
    this.prefix = '';
    this.db = db;
    this.botToken = 'test_token';
    this.fetchImpl = fetchImpl || (async () => ({ ok: true, json: async () => ({ ok: true }) }));
  }

  json(data: any, status = 200) {
    this.responseStatus = status;
    this.responseBody = data;
    return { status, data };
  }
}

class MockDB {
  nonces = new Set<string>();
  updates = new Map<number, { payload: string; status: string; locked_by: string | null; updated_at: number }>();
  users = new Map<string, any>();
  secrets = new Map<string, string>([['s2s_signing_secret', 'test_secret_key']]);
  failPersistence = false;

  async get(sql: string, params?: any) {
    if (sql.includes('_system_secrets')) {
      return { secret_value: this.secrets.get('s2s_signing_secret') };
    }
    if (sql.includes('telegram_updates') && sql.includes('SELECT status')) {
      const row = this.updates.get(params?.[':uid']);
      return row ? { status: row.status, locked_by: row.locked_by } : null;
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
      return { changes: 1 };
    }
    if (sql.includes('telegram_updates')) {
      if (this.failPersistence) {
        throw new Error('Database disk full / write error');
      }
      const uid = params?.[':uid'];
      if (sql.includes('INSERT INTO')) {
        if (this.updates.has(uid)) {
          throw new Error('UNIQUE constraint failed: telegram_updates.update_id');
        }
        this.updates.set(uid, {
          payload: params?.[':payload'],
          status: 'pending',
          locked_by: null,
          updated_at: Math.floor(Date.now() / 1000),
        });
        return { changes: 1 };
      }
      if (sql.includes('UPDATE')) {
        const row = this.updates.get(uid);
        if (!row) return { changes: 0 };

        const token = params?.[':token'];
        if (sql.includes("status = 'processing'")) {
          if (row.status === 'pending' || row.status === 'failed' || (row.status === 'processing' && row.updated_at < Math.floor(Date.now() / 1000) - 300)) {
            row.status = 'processing';
            row.locked_by = token || null;
            row.updated_at = Math.floor(Date.now() / 1000);
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        if (sql.includes("status = 'completed'")) {
          if (!token || row.locked_by === token) {
            row.status = 'completed';
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        if (sql.includes("status = 'failed'")) {
          if (!token || row.locked_by === token) {
            row.status = 'failed';
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        return { changes: 0 };
      }
    }
    if (sql.includes('users')) {
      const uid = params?.[':uid'];
      this.users.set(uid, { user_id: uid, first_name: params?.[':fn'] });
      return { changes: 1 };
    }
    return { changes: 0 };
  }
}

async function runTests() {
  console.log('=== Running End-to-End Integration Tests (S2S -> Dispatcher) ===');

  const secret = 'test_secret_key';
  function signRequest(method: string, action: string, timestamp: string, nonce: string, rawBody: string) {
    const canonical = `${timestamp}:${nonce}:${method}:${action}:${rawBody}`;
    return crypto.createHmac('sha256', secret).update(canonical).digest('hex');
  }

  // Test 1: Valid S2S Update -> Durable insert -> Bot Dispatcher invocation (/start)
  {
    const db = new MockDB();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const body = JSON.stringify({
      update_id: 9901,
      message: {
        chat: { id: 8888 },
        from: { id: 777, first_name: 'IntegrationUser', username: 'integ_test' },
        text: '/start ref_123',
      },
    });
    const sig = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce, body);

    let telegramApiCalled = false;
    const mockFetch = async () => {
      telegramApiCalled = true;
      return { ok: true, json: async () => ({ ok: true }) };
    };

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
      db,
      mockFetch
    );

    await handleS2STelegramWebhook(ctx);
    assert.strictEqual(ctx.responseStatus, 200);
    assert.strictEqual(ctx.responseBody.accepted, true);
    assert.strictEqual(db.updates.has(9901), true);
    assert.strictEqual(db.users.has('777'), true);
    assert.strictEqual(telegramApiCalled, true);
    console.log('[PASS] Test 1: Valid S2S Update -> Durable Insert -> Bot Dispatcher Invocation');
  }

  // Test 2: Duplicate update_id -> No second dispatch (Idempotency)
  {
    const db = new MockDB();
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce1 = crypto.randomUUID();
    const body = JSON.stringify({
      update_id: 9902,
      message: { chat: { id: 8888 }, from: { id: 777, first_name: 'Alice' }, text: '/help' },
    });
    const sig1 = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce1, body);

    let apiCallCount = 0;
    const mockFetch = async () => {
      apiCallCount++;
      return { ok: true, json: async () => ({ ok: true }) };
    };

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
      db,
      mockFetch
    );
    await handleS2STelegramWebhook(ctx1);
    assert.strictEqual(ctx1.responseStatus, 200);
    assert.strictEqual(apiCallCount, 1);

    // Duplicate submission with new nonce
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
      db,
      mockFetch
    );
    await handleS2STelegramWebhook(ctx2);
    assert.strictEqual(ctx2.responseStatus, 200);
    assert.strictEqual(ctx2.responseBody.duplicate, true);
    assert.strictEqual(apiCallCount, 1);
    console.log('[PASS] Test 2: Duplicate update_id -> No Second Dispatch');
  }

  // Test 3: Persistence failure -> Non-2xx response and no dispatch
  {
    const db = new MockDB();
    db.failPersistence = true;
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const body = JSON.stringify({ update_id: 9903, message: { chat: { id: 1 }, from: { id: 1, first_name: 'Test' }, text: '/start' } });
    const sig = signRequest('POST', '/api/internal/s2s/telegram/webhook', timestamp, nonce, body);

    let apiCalled = false;
    const mockFetch = async () => {
      apiCalled = true;
      return { ok: true };
    };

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
      db,
      mockFetch
    );

    await handleS2STelegramWebhook(ctx);
    assert.strictEqual(ctx.responseStatus, 500);
    assert.strictEqual(db.updates.has(9903), false);
    assert.strictEqual(apiCalled, false);
    console.log('[PASS] Test 3: Persistence Failure -> Non-2xx and No Dispatch');
  }

  console.log('=== ALL INTEGRATION E2E TESTS PASSED ===');
}

runTests().catch(err => {
  console.error('Integration test failed:', err);
  process.exit(1);
});
