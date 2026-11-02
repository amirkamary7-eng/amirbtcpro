/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Telegram Bot Dispatcher
 * Routes accepted Telegram Updates (messages, commands, callback queries) to SQLite handlers
 * and interacts with Telegram Bot API (sendMessage, answerCallbackQuery).
 */

export interface BotContext {
  db: any;
  prefix?: string;
  botToken?: string;
  fetchImpl?: typeof fetch;
}

export async function dispatchTelegramUpdate(update: any, ctx: BotContext) {
  const p = ctx.prefix || '';
  const fetchFn = ctx.fetchImpl || fetch;
  const botToken = ctx.botToken || process.env.TELEGRAM_BOT_TOKEN || 'test_bot_token';

  if (!update || typeof update !== 'object') {
    return { dispatched: false, reason: 'Invalid update object' };
  }

  // 1. Handle Message / Commands (/start, /help)
  const message = update.message || update.edited_message;
  if (message && message.from) {
    const user = message.from;
    const userId = String(user.id);
    const firstName = user.first_name || 'Trader';
    const username = user.username || null;
    const text = (message.text || '').trim();

    // Ensure user record exists in SQLite (user onboarding / bootstrap)
    await ctx.db.run(
      `INSERT INTO ${p}users (user_id, first_name, username, created_at, updated_at)
       VALUES (:uid, :fn, :un, unixepoch(), unixepoch())
       ON CONFLICT(user_id) DO UPDATE SET
         first_name = :fn,
         username = :un,
         updated_at = unixepoch()`,
      { ':uid': userId, ':fn': firstName, ':un': username }
    );

    if (text.startsWith('/start')) {
      const parts = text.split(' ');
      const startParam = parts[1] || null;

      // Handle referral startparam if present
      if (startParam && startParam.startsWith('ref_')) {
        const referrerId = startParam.replace('ref_', '').trim();
        if (referrerId && referrerId !== userId) {
          // Record referral relationship if not already exists
          const existingRef = await ctx.db.get(
            `SELECT * FROM ${p}referrals WHERE referee_id = :referee`,
            { ':referee': userId }
          );
          if (!existingRef) {
            await ctx.db.run(
              `INSERT INTO ${p}referrals (referrer_id, referee_id, status, created_at)
               VALUES (:referrer, :referee, 'pending', unixepoch())`,
              { ':referrer': referrerId, ':referee': userId }
            );
          }
        }
      }

      const welcomeText = `🚀 Welcome to AmirBTC Pro, ${firstName}!\n\nYour gateway to decentralized Bitcoin trading, missions, alerts, and rewards on Telegram.`;
      await sendTelegramMessage(fetchFn, botToken, message.chat.id, welcomeText, {
        inline_keyboard: [
          [{ text: '💎 Open AmirBTC Mini App', web_app: { url: 'https://amirbtc.pro' } }],
          [{ text: '📊 Market Watchlist', callback_data: 'nav_watchlist' }, { text: '🎁 Daily Check-in', callback_data: 'nav_checkin' }]
        ]
      });

      return { dispatched: true, command: 'start', userId };
    }

    if (text.startsWith('/help')) {
      const helpText = `📖 *AmirBTC Pro Help Center*\n\n• /start - Launch AmirBTC Ecosystem\n• /help - Show this help message\n• Check-in daily to earn AB tokens!`;
      await sendTelegramMessage(fetchFn, botToken, message.chat.id, helpText, { parse_mode: 'Markdown' });
      return { dispatched: true, command: 'help', userId };
    }

    // Default echo / general message
    return { dispatched: true, command: 'unknown_message', userId };
  }

  // 2. Handle Callback Queries (Inline keyboard button clicks)
  const callbackQuery = update.callback_query;
  if (callbackQuery && callbackQuery.from) {
    const user = callbackQuery.from;
    const userId = String(user.id);
    const data = callbackQuery.data;

    // Answer callback query to remove loading state on button
    await answerCallbackQuery(fetchFn, botToken, callbackQuery.id, `Action received: ${data}`);

    if (data === 'nav_checkin') {
      await sendTelegramMessage(fetchFn, botToken, callbackQuery.message.chat.id, `🎁 To claim your daily check-in reward, open the AmirBTC Mini App below!`, {
        inline_keyboard: [[{ text: '💎 Open Mini App', web_app: { url: 'https://amirbtc.pro' } }]]
      });
    } else if (data === 'nav_watchlist') {
      await sendTelegramMessage(fetchFn, botToken, callbackQuery.message.chat.id, `📊 Your real-time Bitcoin watchlist is active in the Mini App.`, {
        inline_keyboard: [[{ text: '📊 Open Watchlist', web_app: { url: 'https://amirbtc.pro' } }]]
      });
    }

    return { dispatched: true, callback: data, userId };
  }

  return { dispatched: false, reason: 'Unsupported update type' };
}

async function sendTelegramMessage(fetchFn: typeof fetch, botToken: string, chatId: number | string, text: string, replyMarkup?: any) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body: any = {
    chat_id: chatId,
    text,
  };
  if (replyMarkup) {
    body.reply_markup = replyMarkup;
  }

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await res.json().catch(() => ({}));
  } catch (err) {
    console.error('Telegram sendMessage error:', err);
    return { ok: false, error: 'Network failure' };
  }
}

async function answerCallbackQuery(fetchFn: typeof fetch, botToken: string, callbackQueryId: string, text?: string) {
  const url = `https://api.telegram.org/bot${botToken}/answerCallbackQuery`;
  const body: any = { callback_query_id: callbackQueryId };
  if (text) body.text = text;

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await res.json().catch(() => ({}));
  } catch (err) {
    console.error('Telegram answerCallbackQuery error:', err);
    return { ok: false };
  }
}
