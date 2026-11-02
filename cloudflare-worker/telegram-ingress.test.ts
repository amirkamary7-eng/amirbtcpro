/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import worker from './telegram-ingress.ts';
import assert from 'assert';

async function runTests() {
  console.log('=== Running Cloudflare Telegram Ingress Unit Tests ===');

  const env = {
    BACKEND_URL: 'http://localhost:3000',
    TELEGRAM_WEBHOOK_SECRET: 'sec_abc123',
    S2S_SIGNING_SECRET: 's2s_sig_secret_xyz',
  };

  const validUpdate = JSON.stringify({ update_id: 123456789, message: { text: '/start' } });

  // Test 1: Invalid Method (GET)
  {
    const req = new Request('https://worker.dev/webhook', { method: 'GET' });
    const res = await worker.fetch(req, env, {} as any);
    assert.strictEqual(res.status, 405);
    console.log('[PASS] Test 1: Invalid Method (405)');
  }

  // Test 2: Invalid Telegram Secret
  {
    const req = new Request('https://worker.dev/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong_secret' },
      body: validUpdate,
    });
    const res = await worker.fetch(req, env, {} as any);
    assert.strictEqual(res.status, 401);
    console.log('[PASS] Test 2: Invalid Telegram Secret (401)');
  }

  // Test 3: Invalid Payload (Not JSON)
  {
    const req = new Request('https://worker.dev/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'sec_abc123' },
      body: 'not-json-content',
    });
    const res = await worker.fetch(req, env, {} as any);
    assert.strictEqual(res.status, 400);
    console.log('[PASS] Test 3: Invalid Payload JSON (400)');
  }

  // Test 4: Missing update_id in Telegram update
  {
    const req = new Request('https://worker.dev/webhook', {
      method: 'POST',
      headers: { 'X-Telegram-Bot-Api-Secret-Token': 'sec_abc123' },
      body: JSON.stringify({ message: { text: 'no update id' } }),
    });
    const res = await worker.fetch(req, env, {} as any);
    assert.strictEqual(res.status, 400);
    console.log('[PASS] Test 4: Missing update_id structure (400)');
  }

  console.log('=== ALL CLOUDFLARE INGRESS TESTS PASSED ===');
}

runTests().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
