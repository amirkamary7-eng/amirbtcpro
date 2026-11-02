/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { dispatchTelegramUpdate } from './bot-dispatcher.ts';
import assert from 'assert';

class MockDB {
  users = new Map<string, any>();
  referrals: any[] = [];

  async get(sql: string, params?: any) {
    if (sql.includes('referrals')) {
      const referee = params?.[':referee'];
      return this.referrals.find(r => r.referee_id === referee) || null;
    }
    return null;
  }

  async run(sql: string, params?: any) {
    if (sql.includes('users')) {
      const uid = params?.[':uid'];
      this.users.set(uid, {
        user_id: uid,
        first_name: params?.[':fn'],
        username: params?.[':un'],
      });
      return;
    }
    if (sql.includes('referrals')) {
      this.referrals.push({
        referrer_id: params?.[':referrer'],
        referee_id: params?.[':referee'],
        status: 'pending',
      });
      return;
    }
  }
}

async function runTests() {
  console.log('=== Running Bot Dispatcher Unit Tests ===');

  // Mock fetch capturing Telegram API requests
  let sentMessages: any[] = [];
  const mockFetch = async (url: string, init: any) => {
    sentMessages.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ ok: true, result: {} }) };
  };

  // Test 1: Valid /start command with referral startparam
  {
    sentMessages = [];
    const db = new MockDB();
    const update = {
      update_id: 1001,
      message: {
        chat: { id: 5001 },
        from: { id: 101, first_name: 'Alice', username: 'alice_trader' },
        text: '/start ref_999',
      },
    };

    const res = await dispatchTelegramUpdate(update, {
      db,
      botToken: 'dummy_token',
      fetchImpl: mockFetch,
    });

    assert.strictEqual(res.dispatched, true);
    assert.strictEqual(res.command, 'start');
    assert.strictEqual(db.users.has('101'), true);
    assert.strictEqual(db.referrals.length, 1);
    assert.strictEqual(db.referrals[0].referrer_id, '999');
    assert.strictEqual(db.referrals[0].referee_id, '101');
    assert.strictEqual(sentMessages.length, 1);
    console.log('[PASS] Test 1: Valid /start & Referral Attribution');
  }

  // Test 2: Valid /help command
  {
    sentMessages = [];
    const db = new MockDB();
    const update = {
      update_id: 1002,
      message: {
        chat: { id: 5002 },
        from: { id: 102, first_name: 'Bob', username: 'bob_trader' },
        text: '/help',
      },
    };

    const res = await dispatchTelegramUpdate(update, {
      db,
      botToken: 'dummy_token',
      fetchImpl: mockFetch,
    });

    assert.strictEqual(res.dispatched, true);
    assert.strictEqual(res.command, 'help');
    assert.strictEqual(sentMessages.length, 1);
    console.log('[PASS] Test 2: Valid /help Command');
  }

  // Test 3: Callback Query handling
  {
    sentMessages = [];
    const db = new MockDB();
    const update = {
      update_id: 1003,
      callback_query: {
        id: 'cb_query_1',
        from: { id: 101, first_name: 'Alice' },
        data: 'nav_watchlist',
        message: { chat: { id: 5001 } },
      },
    };

    const res = await dispatchTelegramUpdate(update, {
      db,
      botToken: 'dummy_token',
      fetchImpl: mockFetch,
    });

    assert.strictEqual(res.dispatched, true);
    assert.strictEqual(res.callback, 'nav_watchlist');
    // Should call answerCallbackQuery + sendMessage
    assert.strictEqual(sentMessages.length, 2);
    console.log('[PASS] Test 3: Callback Query Handling');
  }

  // Test 4: User Isolation Test
  {
    const db = new MockDB();
    const updateAlice = {
      update_id: 1004,
      message: {
        chat: { id: 5001 },
        from: { id: 101, first_name: 'Alice', username: 'alice_trader' },
        text: '/start',
      },
    };
    const updateBob = {
      update_id: 1005,
      message: {
        chat: { id: 5002 },
        from: { id: 102, first_name: 'Bob', username: 'bob_trader' },
        text: '/start',
      },
    };

    await dispatchTelegramUpdate(updateAlice, { db, botToken: 'dummy_token', fetchImpl: mockFetch });
    await dispatchTelegramUpdate(updateBob, { db, botToken: 'dummy_token', fetchImpl: mockFetch });

    assert.strictEqual(db.users.get('101').first_name, 'Alice');
    assert.strictEqual(db.users.get('102').first_name, 'Bob');
    console.log('[PASS] Test 4: User Isolation Verification');
  }

  console.log('=== ALL BOT DISPATCHER TESTS PASSED ===');
}

runTests().catch(err => {
  console.error('Bot dispatcher test failed:', err);
  process.exit(1);
});
