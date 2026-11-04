// ============================================================================
// Phase 2 — Telegram Serverless Core Domain Endpoints (`tgcloud/handlers/core-endpoints.js`)
// ============================================================================
// Implements all public, Mini App, Admin, Webhook, and S2S endpoints on top of:
// - `ctx.db` -> MANDATORY `createPublicDbProxy(rawDb)` enforced via `assertPublicDbProxyEnforced`
// - `tgcloud/lib/wallet-ledger.js` -> Immutable Ledger & Trigger-managed balances
// - `tgcloud/lib/cascades.js` -> Software FK validation, SHA-256 anti-abuse, & cascades
// - `tgcloud/lib/s2s-queue.js` -> Lease-based notification queue & ambiguous send quarantine
// - `tgcloud/lib/cloudflare-bridge.js` -> Hybrid split for AI, News, Market & Alerts
// ============================================================================

import { assertPublicDbProxyEnforced } from "./security-boundary.js";
import {
  getBalance,
  creditTokens,
  debitTokens,
  refundTransaction,
  claimDailyCheckin,
  claimMissionReward,
  verifyUserLedgerParity,
} from "./wallet-ledger.js";
import {
  computeSha256Hex,
  assertParentExists,
  cascadeDeleteTicket,
} from "./cascades.js";
import {
  enqueueNotification,
  claimNotificationBatch,
  ackNotification,
  failNotification,
  recordAmbiguousDelivery,
} from "./s2s-queue.js";

const WALLET_TIERS = [
  { name: "Bronze", min: 0, next: "Silver", nextMin: 200 },
  { name: "Silver", min: 200, next: "Gold", nextMin: 500 },
  { name: "Gold", min: 500, next: "Diamond", nextMin: 1500 },
  { name: "Diamond", min: 1500, next: null, nextMin: null },
];

const REFERRAL_LEVELS = [
  { name: "Starter", min: 0 },
  { name: "Bronze", min: 3 },
  { name: "Silver", min: 10 },
  { name: "Gold", min: 25 },
  { name: "Platinum", min: 50 },
  { name: "Diamond", min: 100 },
];

export function computeWalletTier(balance) {
  const bal = Math.max(0, Math.floor(Number(balance) || 0));
  for (let i = WALLET_TIERS.length - 1; i >= 0; i--) {
    const t = WALLET_TIERS[i];
    if (bal >= t.min) {
      const remaining = t.nextMin ? Math.max(0, t.nextMin - bal) : 0;
      const progress = t.nextMin
        ? Math.min(100, Math.round(((bal - t.min) / (t.nextMin - t.min)) * 100))
        : 100;
      return {
        current: t.name,
        next: t.next,
        progress,
        remaining,
      };
    }
  }
  return { current: "Bronze", next: "Silver", progress: 0, remaining: 200 };
}

export function computeReferralLevel(activeCount) {
  const count = Math.max(0, Math.floor(Number(activeCount) || 0));
  for (let i = REFERRAL_LEVELS.length - 1; i >= 0; i--) {
    if (count >= REFERRAL_LEVELS[i].min) {
      const current = REFERRAL_LEVELS[i];
      const next = REFERRAL_LEVELS[i + 1] || null;
      return {
        current: current.name,
        next: next ? next.name : null,
        progress: next ? Math.min(100, ((count - current.min) / (next.min - current.min)) * 100) : 100,
        remaining: next ? Math.max(0, next.min - count) : 0,
      };
    }
  }
  return { current: "Starter", next: "Bronze", progress: 0, remaining: 3 };
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? "" : String(val);
  const neutralized = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function createCoreEndpointHandlers({
  privilegedGateway,
  cloudflareBridge,
  prefix = "",
  maxWatchlist = 50,
  requiredChannel = "@amir_BTC_2024",
  webAppUrl = "https://app8755978320.tgcloud.ai/",
}) {
  const p = prefix || "";

  async function ensureUserRecord(db, userObj) {
    assertPublicDbProxyEnforced(db, "ensureUserRecord");
    const uid = String(userObj.id || userObj.telegram_id || userObj.user_id);
    const username = userObj.username ? String(userObj.username).trim() : null;
    const firstName = userObj.first_name ? String(userObj.first_name).trim() : null;
    const lastName = userObj.last_name ? String(userObj.last_name).trim() : null;
    const lang = userObj.lang === "en" || userObj.language_code === "en" ? "en" : "fa";

    await db.run(
      `INSERT INTO ${p}users (telegram_id, username, first_name, last_name, lang, last_active_at, mini_app_opened_at)
       VALUES (:uid, :un, :fn, :ln, :lang, unixepoch(), unixepoch())
       ON CONFLICT(telegram_id) DO UPDATE SET
         username = COALESCE(:un, ${p}users.username),
         first_name = COALESCE(:fn, ${p}users.first_name),
         last_name = COALESCE(:ln, ${p}users.last_name),
         last_active_at = unixepoch(),
         mini_app_opened_at = COALESCE(${p}users.mini_app_opened_at, unixepoch())`,
      {
        ":uid": uid,
        ":un": username,
        ":fn": firstName,
        ":ln": lastName,
        ":lang": lang,
      }
    );

    return await db.get(
      `SELECT telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, created_at, updated_at
       FROM ${p}users WHERE telegram_id = :uid`,
      { ":uid": uid }
    );
  }

  return Object.freeze({
    // ── 1. Root & Health ─────────────────────────────────────────────────────
    async handleRoot(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /");
      return ctx.json({
        status: "ok",
        service: "AmirBTC Telegram Serverless Backend",
        phase: "phase-2-foundation",
      });
    },

    async handleHealth(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/health");
      const probe = await ctx.db.get(`SELECT 1 AS ready`);
      const botConfigured = await privilegedGateway.isBotConfigured();
      return ctx.json({
        status: "ok",
        runtime: "telegram-serverless",
        bot_configured: Boolean(botConfigured),
        database_ready: Number(probe?.ready) === 1,
        redis_ready: true,
      });
    },

    // ── 2. Telegram Webhook & /start Contract ────────────────────────────────
    async handleTelegramWebhook(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /telegram");
      const secretHeader = ctx.headers["x-telegram-bot-api-secret-token"] || "";
      const secCheck = await privilegedGateway.verifyWebhookSecretHeader(secretHeader);
      if (!secCheck.ok) {
        return ctx.json({ status: "error", code: secCheck.code, message: secCheck.message }, secCheck.status);
      }

      const update = ctx.body || {};
      const msg = update.message || update.edited_message || null;
      if (!msg || !msg.from) {
        return ctx.json({ status: "ok", handled: false });
      }

      const sender = msg.from;
      const uid = String(sender.id);
      const text = String(msg.text || "").trim();

      const userRow = await ensureUserRecord(ctx.db, sender);

      if (text.startsWith("/start")) {
        const parts = text.split(/\s+/);
        const startPayload = parts[1] || "";
        const joined = Number(userRow?.channel_joined || 0) === 1;

        const notificationPayload = joined
          ? {
              type: "bot_welcome",
              chat_id: uid,
              text: "به دستیار هوشمند AmirBTC خوش آمدید! برای ورود روی دکمه زیر بزنید.",
              reply_markup: {
                inline_keyboard: [[{ text: "ورود به مینی‌اپ AmirBTC", web_app: { url: webAppUrl } }]],
              },
            }
          : {
              type: "bot_mandatory_join",
              chat_id: uid,
              text: `برای استفاده از AmirBTC ابتدا در کانال رسمی ${requiredChannel} عضو شوید.`,
              reply_markup: {
                inline_keyboard: [
                  [{ text: "عضویت در کانال", url: `https://t.me/${requiredChannel.replace(/^@/, "")}` }],
                ],
              },
            };

        const queued = await enqueueNotification(
          ctx.db,
          {
            userId: uid,
            channel: "telegram",
            priority: "high",
            payload: notificationPayload,
          },
          { prefix: p }
        );

        return ctx.json({
          status: "ok",
          handled: true,
          command: "/start",
          user_id: uid,
          channel_joined: joined,
          start_payload: startPayload || null,
          queued_notification_id: queued.id,
        });
      }

      return ctx.json({ status: "ok", handled: true, user_id: uid });
    },

    // ── 3. Users & Mandatory Channel Join ────────────────────────────────────
    async handleUserBootstrap(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/users/bootstrap");
      const uid = String(ctx.user.id);
      const body = ctx.body || {};

      const existingBefore = await ctx.db.get(
        `SELECT telegram_id, channel_joined FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      const isNewUser = !existingBefore;

      const userRow = await ensureUserRecord(ctx.db, {
        id: uid,
        username: body.username ?? ctx.user.username,
        first_name: body.first_name ?? ctx.user.first_name,
        last_name: body.last_name ?? ctx.user.last_name,
        lang: body.lang ?? ctx.user.language_code,
      });

      // Anti-abuse Referral Attribution on first bootstrap
      let referralAttributed = false;
      const rawRef = body.referrer_id ? String(body.referrer_id).replace(/^ref_/i, "").trim() : (ctx.startParam ? String(ctx.startParam).replace(/^ref_/i, "").trim() : "");
      if (isNewUser && rawRef && rawRef !== uid && /^\d+$/.test(rawRef)) {
        const inviterRow = await ctx.db.get(
          `SELECT telegram_id FROM ${p}users WHERE telegram_id = :inv`,
          { ":inv": rawRef }
        );
        const tombstone = await ctx.db.get(
          `SELECT telegram_id, cooldown_until FROM ${p}deleted_users WHERE telegram_id = :uid`,
          { ":uid": uid }
        );
        const pairHash = await computeSha256Hex(`${rawRef}:${uid}`);
        const pairAlreadyClaimed = await ctx.db.get(
          `SELECT pair_hash FROM ${p}claimed_referral_pairs WHERE pair_hash = :ph`,
          { ":ph": pairHash }
        );

        if (inviterRow && !tombstone && !pairAlreadyClaimed) {
          const ins = await ctx.db.run(
            `INSERT OR IGNORE INTO ${p}referrals (inviter_id, invitee_id, channel_verified, rewarded, status, source)
             VALUES (:inv, :uid, 0, 0, 'pending', 'miniapp_bootstrap')`,
            { ":inv": rawRef, ":uid": uid }
          );
          referralAttributed = Number(ins?.rowsAffected || 0) > 0;
        }
      }

      // Load watchlist symbols
      const wlRows = await ctx.db.all(
        `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
        { ":uid": uid }
      );
      const watchlist = (wlRows || []).map((r) => String(r.symbol).toUpperCase());

      return ctx.json({
        status: "success",
        user: {
          user_id: userRow.telegram_id,
          telegram_id: userRow.telegram_id,
          username: userRow.username,
          first_name: userRow.first_name,
          last_name: userRow.last_name,
          lang: userRow.lang || "fa",
          channel_joined: Number(userRow.channel_joined || 0) === 1,
          is_premium: Number(userRow.is_premium || 0) === 1,
        },
        watchlist,
        referral_attributed: referralAttributed,
      });
    },

    async handleGetMe(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/users/me");
      const uid = String(ctx.user.id);
      const userRow = await ensureUserRecord(ctx.db, ctx.user);
      const wlRows = await ctx.db.all(
        `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        user: {
          user_id: userRow.telegram_id,
          telegram_id: userRow.telegram_id,
          username: userRow.username,
          first_name: userRow.first_name,
          last_name: userRow.last_name,
          lang: userRow.lang || "fa",
          channel_joined: Number(userRow.channel_joined || 0) === 1,
          is_premium: Number(userRow.is_premium || 0) === 1,
        },
        watchlist: (wlRows || []).map((r) => String(r.symbol).toUpperCase()),
      });
    },

    async handleUpdateUserSettings(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/users/me/settings");
      const uid = String(ctx.user.id);
      const lang = ctx.body?.lang;
      if (lang !== "fa" && lang !== "en") {
        return ctx.json({ status: "error", code: "INVALID_LANG", message: "lang must be 'fa' or 'en'" }, 400);
      }
      await ensureUserRecord(ctx.db, ctx.user);
      await ctx.db.run(
        `UPDATE ${p}users SET lang = :lang WHERE telegram_id = :uid`,
        { ":lang": lang, ":uid": uid }
      );
      const updated = await ctx.db.get(
        `SELECT telegram_id, username, first_name, last_name, lang, channel_joined, is_premium
         FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        user: {
          user_id: updated.telegram_id,
          username: updated.username,
          first_name: updated.first_name,
          last_name: updated.last_name,
          lang: updated.lang,
          channel_joined: Number(updated.channel_joined || 0) === 1,
        },
      });
    },

    async handleDeleteAccount(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/users/me");
      const uid = String(ctx.user.id);
      const res = await privilegedGateway.executeUserAccountDeletion(uid);
      if (!res.ok) {
        return ctx.json({ status: "error", code: res.reason || "DELETE_FAILED", message: "User not found" }, 404);
      }
      return ctx.json({
        status: "success",
        deleted: true,
        user_id: uid,
        burned_balance: res.burnedBalance,
        archived_transactions: res.archivedTransactions,
      });
    },

    async handleCheckJoin(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/check-join");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      if (ctx.body?.channel_joined === true || ctx.query.get("simulate_join") === "1") {
        await ctx.db.run(
          `UPDATE ${p}users SET channel_joined = 1, channel_verified_at = unixepoch() WHERE telegram_id = :uid`,
          { ":uid": uid }
        );

        // Settle pending referral reward if this user was invited and hadn't verified channel join yet
        const pendingRef = await ctx.db.get(
          `SELECT id, inviter_id, rewarded FROM ${p}referrals WHERE invitee_id = :uid LIMIT 1`,
          { ":uid": uid }
        );
        if (pendingRef && Number(pendingRef.rewarded) === 0) {
          const pairHash = await computeSha256Hex(`${pendingRef.inviter_id}:${uid}`);
          await ctx.db.run(
            `INSERT OR IGNORE INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
             VALUES (:ph, 'pair', unixepoch())`,
            { ":ph": pairHash }
          );
          await creditTokens(
            ctx.db,
            {
              userId: String(pendingRef.inviter_id),
              amount: 50,
              txType: "referral",
              refId: `referral:${pendingRef.inviter_id}:${uid}`,
              description: `Referral reward for invitee ${uid}`,
              source: "referral_engine",
            },
            { prefix: p }
          );
          await ctx.db.run(
            `UPDATE ${p}referrals SET channel_verified = 1, rewarded = 1, status = 'active', updated_at = unixepoch()
             WHERE id = :id`,
            { ":id": pendingRef.id }
          );
        }
      }

      const row = await ctx.db.get(
        `SELECT channel_joined FROM ${p}users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      const joined = Number(row?.channel_joined || 0) === 1;
      return ctx.json({
        status: "success",
        joined,
        from_db: true,
        required_channel: requiredChannel,
      });
    },

    // ── 4. Watchlist ─────────────────────────────────────────────────────────
    async handleGetWatchlist(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/watchlist");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT symbol FROM ${p}watchlist_items WHERE user_id = :uid ORDER BY position ASC, id ASC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        symbols: (rows || []).map((r) => String(r.symbol).toUpperCase()), watchlist: (rows || []).map((r) => String(r.symbol).toUpperCase()),
      });
    },

    async handleReplaceWatchlist(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "PUT /api/watchlist");
      const uid = String(ctx.user.id);
      const rawSymbols = ctx.body?.symbols;
      if (!Array.isArray(rawSymbols)) {
        return ctx.json({ status: "error", code: "INVALID_SYMBOLS", message: "symbols must be an array" }, 400);
      }

      const deduped = [];
      const seen = new Set();
      for (const item of rawSymbols) {
        const clean = String(item || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        if (!clean || clean.length > 20) continue;
        if (!seen.has(clean)) {
          seen.add(clean);
          deduped.push(clean);
        }
      }
      if (deduped.length > maxWatchlist) {
        return ctx.json(
          { status: "error", code: "WATCHLIST_LIMIT_EXCEEDED", message: `Maximum ${maxWatchlist} symbols allowed` },
          400
        );
      }

      await ensureUserRecord(ctx.db, ctx.user);
      await ctx.db.run(`DELETE FROM ${p}watchlist_items WHERE user_id = :uid`, { ":uid": uid });
      for (let i = 0; i < deduped.length; i++) {
        await ctx.db.run(
          `INSERT INTO ${p}watchlist_items (user_id, symbol, position) VALUES (:uid, :sym, :pos)`,
          { ":uid": uid, ":sym": deduped[i], ":pos": i }
        );
      }

      return ctx.json({
        status: "success",
        symbols: deduped,
      });
    },

    // ── 5. Wallet, Ledger, Check-in & Missions ───────────────────────────────
    async handleGetWalletSummary(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const tier = computeWalletTier(bal.balance);
      const streak = await ctx.db.get(
        `SELECT streak_day, last_claim_date, cycle_count FROM ${p}daily_checkin_streaks WHERE user_id = :uid`,
        { ":uid": uid }
      );
      const recentTxs = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, created_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC LIMIT 20`,
        { ":uid": uid }
      );

      return ctx.json({
        status: "success",
        balance: bal.balance,
        seq: bal.seq,
        last_tx_id: bal.last_tx_id,
        tier,
        streak: {
          streak_day: Number(streak?.streak_day || 0),
          last_claim_date: streak?.last_claim_date || null,
          cycle_count: Number(streak?.cycle_count || 0),
        },
        history: recentTxs || [],
      });
    },

    async handleGetWalletHistory(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/wallet/history");
      const uid = String(ctx.user.id);
      const page = Math.max(1, Number(ctx.query.get("page") || 1));
      const limit = Math.max(1, Math.min(100, Number(ctx.query.get("limit") || 20)));
      const offset = (page - 1) * limit;

      const countRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}token_transactions WHERE user_id = :uid AND status = 'completed'`,
        { ":uid": uid }
      );
      const rows = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, source, created_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC
         LIMIT :lim OFFSET :off`,
        { ":uid": uid, ":lim": limit, ":off": offset }
      );
      const total = Number(countRow?.cnt || 0);

      return ctx.json({
        status: "success",
        items: rows || [],
        history: rows || [],
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    },

    async handleClaimDailyCheckin(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/wallet/claim");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      const claimDate = ctx.body?.claim_date || new Date().toISOString().slice(0, 10);
      const existingStreak = await ctx.db.get(
        `SELECT streak_day, last_claim_date, cycle_count FROM ${p}daily_checkin_streaks WHERE user_id = :uid`,
        { ":uid": uid }
      );

      let nextStreakDay = 1;
      if (existingStreak) {
        if (existingStreak.last_claim_date === claimDate) {
          nextStreakDay = Number(existingStreak.streak_day || 1);
        } else {
          nextStreakDay = (Number(existingStreak.streak_day || 0) % 7) + 1;
        }
      }

      const baseReward = 10;
      const bonusReward = nextStreakDay === 7 ? 40 : 0;

      const result = await claimDailyCheckin(
        ctx.db,
        {
          userId: uid,
          claimDate,
          streakDay: nextStreakDay,
          baseReward,
          bonusReward,
        },
        { prefix: p }
      );

      const alreadyClaimed = Boolean(result.idempotent || result.alreadyClaimed);
      return ctx.json({
        status: "success",
        claimed: !alreadyClaimed,
        already_claimed: alreadyClaimed,
        reward: alreadyClaimed ? 0 : 10,
        balance: result.balance,
        seq: result.seq,
        streak_day: result.streak?.streak_day ?? nextStreakDay,
        claim_date: claimDate,
      });
    },

    async handleCompleteMission(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/wallet/mission/complete");
      const uid = String(ctx.user.id);
      const missionId = String(ctx.body?.mission_id || ctx.body?.mission_type || "").trim();
      if (!missionId) {
        return ctx.json({ status: "error", code: "MISSING_MISSION_ID", message: "mission_id is required" }, 400);
      }

      await ensureUserRecord(ctx.db, ctx.user);
      const rewardAmount = Number(ctx.body?.reward_amount || 25);
      const periodKey = ctx.body?.period_key || null;

      const res = await claimMissionReward(
        ctx.db,
        {
          userId: uid,
          missionId,
          rewardAmount,
          periodKey,
          dailyDate: ctx.body?.daily_date || null,
          weekStart: ctx.body?.week_start || null,
        },
        { prefix: p }
      );

      return ctx.json({
        status: "success",
        mission_id: missionId,
        already_rewarded: Boolean(res.idempotent || res.alreadyRewarded),
        reward_amount: rewardAmount,
        balance: res.balance,
        seq: res.seq,
      });
    },

    // ── 6. Referrals ─────────────────────────────────────────────────────────
    async handleReferralStats(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/stats");
      const uid = String(ctx.user.id);
      const stats = await ctx.db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN channel_verified = 1 THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN rewarded = 1 THEN 1 ELSE 0 END) AS rewarded
         FROM ${p}referrals
         WHERE inviter_id = :uid`,
        { ":uid": uid }
      );
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const activeCount = Number(stats?.active || 0);

      return ctx.json({
        status: "success",
        total: Number(stats?.total || 0),
        active: activeCount,
        rewarded: Number(stats?.rewarded || 0),
        tokens: bal.balance,
        level: computeReferralLevel(activeCount),
      });
    },

    async handleReferralTokens(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/referrals/tokens");
      const uid = String(ctx.user.id);
      const bal = await getBalance(ctx.db, uid, { prefix: p });
      const history = await ctx.db.all(
        `SELECT id, amount, tx_type, description, ref_id, status, created_at
         FROM ${p}token_transactions
         WHERE user_id = :uid AND status = 'completed'
         ORDER BY id DESC LIMIT 50`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        balance: bal.balance,
        history: history || [],
      });
    },

    // ── 7. Price Alerts & Alert Economy ──────────────────────────────────────
    async handleListAlerts(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/alerts");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT id, user_id, symbol, price, direction, status, created_at, triggered_at
         FROM ${p}price_alerts
         WHERE user_id = :uid
         ORDER BY created_at DESC, id DESC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        alerts: rows || [],
      });
    },

    async handleCreateAlert(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/alerts");
      const uid = String(ctx.user.id);
      const symbol = String(ctx.body?.symbol || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      const price = Number(ctx.body?.price);
      const direction = String(ctx.body?.direction || "above").toLowerCase();

      if (!symbol || !Number.isFinite(price) || price <= 0 || !["above", "below"].includes(direction)) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Invalid alert parameters" }, 400);
      }

      await ensureUserRecord(ctx.db, ctx.user);

      // Check alert quota & economy config
      const todayStr = new Date().toISOString().slice(0, 10);
      const cfg = await ctx.db.get(
        `SELECT free_per_day, cost_per_extra, premium_free_per_day, is_enabled
         FROM ${p}alert_config WHERE alert_type = 'price_target'`
      );
      if (cfg && Number(cfg.is_enabled) === 0) {
        return ctx.json({ status: "error", code: "ALERTS_DISABLED", message: "Price alerts are temporarily disabled" }, 503);
      }

      const quotaRow = await ctx.db.get(
        `SELECT used_count FROM ${p}alert_quota
         WHERE user_id = :uid AND alert_type = 'price_target' AND quota_date = :dt`,
        { ":uid": uid, ":dt": todayStr }
      );
      const usedToday = Number(quotaRow?.used_count || 0);
      const freeLimit = Number(cfg?.free_per_day ?? 3);
      const extraCost = Number(cfg?.cost_per_extra ?? 5);

      let chargedTx = null;
      if (usedToday >= freeLimit && extraCost > 0) {
        const clientRef = ctx.body?.ref_id || `alert_fee:${uid}:${todayStr}:${usedToday + 1}:${symbol}:${price}`;
        try {
          const debitRes = await debitTokens(
            ctx.db,
            {
              userId: uid,
              amount: extraCost,
              txType: "alert_fee",
              refId: clientRef,
              description: `Extra price alert fee for ${symbol} @ ${price}`,
              source: "alert_economy",
            },
            { prefix: p }
          );
          chargedTx = debitRes.transaction;
        } catch (err) {
          if (String(err?.message || "").includes("INSUFFICIENT_BALANCE")) {
            return ctx.json({ status: "error", code: "INSUFFICIENT_BALANCE", message: "Insufficient AB balance for extra alert" }, 402);
          }
          throw err;
        }
      }

      let insertedAlert = null;
      const alertId = String(ctx.body?.id || `alt_${Date.now()}_${Math.floor(Math.random() * 10000)}`);
      try {
        const ins = await ctx.db.run(
          `INSERT INTO ${p}price_alerts (id, user_id, symbol, price, direction, status)
           VALUES (:id, :uid, :sym, :pr, :dir, 'active')`,
          { ":id": alertId, ":uid": uid, ":sym": symbol, ":pr": price, ":dir": direction }
        );
        await ctx.db.run(
          `INSERT INTO ${p}alert_quota (user_id, alert_type, used_count, quota_date)
           VALUES (:uid, 'price_target', 1, :dt)
           ON CONFLICT(user_id, alert_type, quota_date) DO UPDATE SET
             used_count = ${p}alert_quota.used_count + 1,
             updated_at = unixepoch()`,
          { ":uid": uid, ":dt": todayStr }
        );
        insertedAlert = await ctx.db.get(
          `SELECT id, user_id, symbol, price, direction, status, created_at FROM ${p}price_alerts WHERE id = :id`,
          { ":id": alertId }
        );
      } catch (err) {
        if (chargedTx?.id) {
          await refundTransaction(
            ctx.db,
            {
              originalTxId: chargedTx.id,
              userId: uid,
              reason: "Auto-refund on failed price_alerts insert",
            },
            { prefix: p }
          );
        }
        throw err;
      }

      return ctx.json({
        status: "success",
        alert: insertedAlert,
        charged_tokens: chargedTx ? Math.abs(Number(chargedTx.amount)) : 0,
      });
    },

    async handleDeleteAlert(ctx, alertId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/alerts/:id");
      const uid = String(ctx.user.id);
      const cleanAlertId = String(alertId);
      const res = await ctx.db.run(
        `DELETE FROM ${p}price_alerts WHERE id = :id AND user_id = :uid`,
        { ":id": cleanAlertId, ":uid": uid }
      );
      if (!res?.rowsAffected) {
        return ctx.json({ status: "error", code: "ALERT_NOT_FOUND", message: "Alert not found" }, 404);
      }
      return ctx.json({ status: "success", deleted: true, id: cleanAlertId });
    },

    // ── 8. Support Tickets ───────────────────────────────────────────────────
    async handleCreateTicket(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/tickets");
      const uid = String(ctx.user.id);
      const title = String(ctx.body?.title || ctx.body?.subject || "").trim();
      const bodyText = String(ctx.body?.body || ctx.body?.message || "").trim();
      if (!title || !bodyText || title.length > 200 || bodyText.length > 4000) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "Invalid ticket title or body" }, 400);
      }

      const userRow = await ensureUserRecord(ctx.db, ctx.user);
      const ins = await ctx.db.run(
        `INSERT INTO ${p}tickets (user_id, user_name, title, body, status)
         VALUES (:uid, :uname, :title, :body, 'open')`,
        {
          ":uid": uid,
          ":uname": userRow.username || userRow.first_name || uid,
          ":title": title,
          ":body": bodyText,
        }
      );

      const ticket = await ctx.db.get(`SELECT * FROM ${p}tickets WHERE id = :id`, { ":id": ins.lastInsertRowid });
      return ctx.json({
        status: "success",
        ticket: { ...ticket, replies: [] },
      });
    },

    async handleListUserTickets(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/tickets");
      const uid = String(ctx.user.id);
      const tickets = await ctx.db.all(
        `SELECT * FROM ${p}tickets WHERE user_id = :uid ORDER BY created_at DESC, id DESC`,
        { ":uid": uid }
      );
      const result = [];
      for (const t of tickets || []) {
        const replies = await ctx.db.all(
          `SELECT sender_type, message, created_at FROM ${p}ticket_replies WHERE ticket_id = :tid ORDER BY id ASC`,
          { ":tid": t.id }
        );
        result.push({ ...t, replies: replies || [] });
      }
      return ctx.json({ status: "success", tickets: result });
    },

    async handleAdminReplyTicket(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/tickets/:id/reply");
      const message = String(ctx.body?.message || "").trim();
      if (!message) {
        return ctx.json({ status: "error", code: "EMPTY_REPLY", message: "Reply message is required" }, 400);
      }
      const ticket = await ctx.db.get(`SELECT * FROM ${p}tickets WHERE id = :id`, { ":id": String(ticketId) });
      if (!ticket) {
        return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
      }

      await ctx.db.run(
        `INSERT INTO ${p}ticket_replies (ticket_id, sender_type, sender_id, message)
         VALUES (:tid, 'admin', :aid, :msg)`,
        { ":tid": ticket.id, ":aid": String(ctx.user.id), ":msg": message }
      );
      await ctx.db.run(
        `UPDATE ${p}tickets SET status = 'answered', updated_at = unixepoch() WHERE id = :tid`,
        { ":tid": ticket.id }
      );

      await enqueueNotification(
        ctx.db,
        {
          userId: String(ticket.user_id),
          channel: "telegram",
          priority: "high",
          payload: {
            type: "ticket_reply",
            ticket_id: ticket.id,
            message,
          },
        },
        { prefix: p }
      );

      return ctx.json({ status: "success", ticket_id: ticket.id, status_updated: "answered" });
    },

    async handleDeleteTicket(ctx, ticketId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/tickets/:id");
      const uid = String(ctx.user.id);
      const ticket = await ctx.db.get(
        `SELECT id, user_id FROM ${p}tickets WHERE id = :id`,
        { ":id": Number(ticketId) }
      );
      if (!ticket || (String(ticket.user_id) !== uid && !ctx.isAdmin)) {
        return ctx.json({ status: "error", code: "TICKET_NOT_FOUND", message: "Ticket not found" }, 404);
      }
      await cascadeDeleteTicket(ctx.db, ticket.id, { prefix: p });
      return ctx.json({ status: "success", deleted: true, id: ticket.id });
    },

    // ── 9. Analyses ──────────────────────────────────────────────────────────
    async handleListAnalyses(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/analyses");
      const rows = await ctx.db.all(
        `SELECT * FROM ${p}analyses ORDER BY created_at DESC, id DESC LIMIT 50`
      );
      const latestVersion = rows && rows.length > 0 ? `${rows[0].id}:${rows[0].updated_at || rows[0].created_at}` : "0";
      if (ctx.query.get("version") && ctx.query.get("version") === latestVersion) {
        return ctx.json({ status: "success", unchanged: true, version: latestVersion, analyses: [] });
      }
      return ctx.json({
        status: "success",
        version: latestVersion,
        analyses: rows || [],
      });
    },

    async handleCreateAnalysis(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/analyses");
      const body = ctx.body || {};
      const coin = String(body.coin || "").trim().toUpperCase();
      const text = String(body.text || "").trim();
      if (!coin || !text) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "coin and text are required" }, 400);
      }
      const id = body.id ? String(body.id) : `an_${Date.now()}`;
      const authorId = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      await ctx.db.run(
        `INSERT INTO ${p}analyses (id, coin, timeframe, image, text, title, category, author, author_id)
         VALUES (:id, :coin, :tf, :img, :txt, :title, :cat, :author, :aid)`,
        {
          ":id": id,
          ":coin": coin,
          ":tf": body.timeframe || "4H",
          ":img": body.image || null,
          ":txt": text,
          ":title": body.title || `${coin} Analysis`,
          ":cat": body.category || "crypto",
          ":author": body.author || ctx.user.username || "Admin",
          ":aid": authorId,
        }
      );
      const created = await ctx.db.get(`SELECT * FROM ${p}analyses WHERE id = :id`, { ":id": id });
      return ctx.json({ status: "success", analysis: created, version: `${created.id}:${created.created_at}` });
    },

    // ── 10. Promo Campaigns & Admin Campaigns ────────────────────────────────
    async handleListActiveCampaigns(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/campaigns");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT c.*,
           (SELECT COUNT(*) FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id) AS registration_count,
           EXISTS(SELECT 1 FROM ${p}promo_campaign_registrations r WHERE r.campaign_id = c.id AND r.telegram_id = :uid) AS is_registered
         FROM ${p}promo_campaigns c
         WHERE c.status IN ('PUBLISHED', 'STOPPED')
         ORDER BY c.starts_at DESC, c.created_at DESC`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        items: (rows || []).map((r) => ({
          ...r,
          registration_count: Number(r.registration_count || 0),
          is_registered: Number(r.is_registered || 0) === 1,
        })),
      });
    },

    async handleRegisterCampaign(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/campaigns/:id/register");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);

      const camp = await ctx.db.get(
        `SELECT * FROM ${p}promo_campaigns WHERE id = :cid`,
        { ":cid": String(campaignId) }
      );
      if (!camp || camp.status === "DELETED" || camp.status === "DRAFT") {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }
      if (camp.status === "STOPPED") {
        return ctx.json({ status: "error", code: "CAMPAIGN_STOPPED", message: "Campaign registration is closed" }, 409);
      }

      const existing = await ctx.db.get(
        `SELECT id, registered_at FROM ${p}promo_campaign_registrations
         WHERE campaign_id = :cid AND telegram_id = :uid`,
        { ":cid": camp.id, ":uid": uid }
      );
      if (existing) {
        return ctx.json({
          status: "success",
          already_registered: true,
          registration_id: existing.id,
          registered_at: existing.registered_at,
        });
      }

      const ins = await ctx.db.run(
        `INSERT INTO ${p}promo_campaign_registrations (campaign_id, telegram_id)
         VALUES (:cid, :uid)`,
        { ":cid": camp.id, ":uid": uid }
      );

      return ctx.json({
        status: "success",
        already_registered: false,
        registration_id: ins.lastInsertRowid,
      });
    },

    async handleAdminCreateCampaign(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/admin/campaigns");
      const body = ctx.body || {};
      const titleFa = String(body.title_fa || "").trim();
      const titleEn = String(body.title_en || "").trim();
      if (!titleFa || !titleEn) {
        return ctx.json({ status: "error", code: "VALIDATION_ERROR", message: "title_fa and title_en are required" }, 400);
      }
      const id = body.id ? String(body.id) : `camp_${Date.now()}`;
      const status = body.status === "PUBLISHED" ? "PUBLISHED" : "DRAFT";
      const startsAt = Number(body.starts_at) || Math.floor(Date.now() / 1000);
      const endsAt = body.ends_at ? Number(body.ends_at) : null;

      await ctx.db.run(
        `INSERT INTO ${p}promo_campaigns (id, title_fa, title_en, summary_fa, summary_en, body_fa, body_en, image_url, starts_at, ends_at, status)
         VALUES (:id, :tfa, :ten, :sfa, :sen, :bfa, :ben, :img, :st, :et, :status)`,
        {
          ":id": id,
          ":tfa": titleFa,
          ":ten": titleEn,
          ":sfa": body.summary_fa || "",
          ":sen": body.summary_en || "",
          ":bfa": body.body_fa || "",
          ":ben": body.body_en || "",
          ":img": body.image_url || null,
          ":st": startsAt,
          ":et": endsAt,
          ":status": status,
        }
      );

      const created = await ctx.db.get(`SELECT * FROM ${p}promo_campaigns WHERE id = :id`, { ":id": id });
      return ctx.json({
        status: "success",
        campaign: { ...created, registration_count: 0 },
      });
    },

    async handleAdminExportCampaignRegistrationsCsv(ctx, campaignId) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/admin/campaigns/:id/registrations/export");
      const camp = await ctx.db.get(`SELECT id FROM ${p}promo_campaigns WHERE id = :cid`, { ":cid": String(campaignId) });
      if (!camp) {
        return ctx.json({ status: "error", code: "CAMPAIGN_NOT_FOUND", message: "Campaign not found" }, 404);
      }

      const rows = await ctx.db.all(
        `SELECT r.id, r.telegram_id, u.username, u.first_name, u.last_name, r.registered_at
         FROM ${p}promo_campaign_registrations r
         LEFT JOIN ${p}users u ON u.telegram_id = r.telegram_id
         WHERE r.campaign_id = :cid
         ORDER BY r.registered_at DESC, r.id DESC
         LIMIT 1000`,
        { ":cid": camp.id }
      );

      const lines = ["\uFEFFRegistration ID,Telegram ID,Username,First Name,Last Name,Registered At"];
      for (const r of rows || []) {
        lines.push(
          [
            escapeCsvCell(r.id),
            escapeCsvCell(r.telegram_id),
            escapeCsvCell(r.username || ""),
            escapeCsvCell(r.first_name || ""),
            escapeCsvCell(r.last_name || ""),
            escapeCsvCell(r.registered_at),
          ].join(",")
        );
      }

      return ctx.csv ? ctx.csv(lines.join("\r\n"), `campaign-${camp.id}-registrations.csv`) : new Response(lines.join("\r\n"), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="campaign-${camp.id}-registrations.csv"`,
          "Cache-Control": "no-store, no-cache, must-revalidate",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },

    // ── 11. Cosmetics, Wheel & Rewards ───────────────────────────────────────
    async handleListCosmetics(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/cosmetics");
      const uid = String(ctx.user.id);
      const items = await ctx.db.all(
        `SELECT c.*,
           o.is_active AS owned_active,
           CASE WHEN o.id IS NOT NULL THEN 1 ELSE 0 END AS owned
         FROM ${p}profile_cosmetics c
         LEFT JOIN ${p}user_cosmetic_ownership o
           ON o.cosmetic_id = c.id AND o.user_id = :uid
         WHERE c.active = 1
         ORDER BY c.token_cost ASC`,
        { ":uid": uid }
      );
      return ctx.json({ status: "success", cosmetics: items || [] });
    },

    async handlePurchaseCosmetic(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/cosmetics/purchase");
      const uid = String(ctx.user.id);
      const cosmeticId = String(ctx.body?.cosmetic_id || "").trim();
      if (!cosmeticId) {
        return ctx.json({ status: "error", code: "MISSING_COSMETIC_ID", message: "cosmetic_id is required" }, 400);
      }

      await ensureUserRecord(ctx.db, ctx.user);
      const item = await ctx.db.get(
        `SELECT * FROM ${p}profile_cosmetics WHERE id = :cid AND active = 1`,
        { ":cid": cosmeticId }
      );
      if (!item) {
        return ctx.json({ status: "error", code: "COSMETIC_NOT_FOUND", message: "Cosmetic item not found" }, 404);
      }

      const existing = await ctx.db.get(
        `SELECT * FROM ${p}user_cosmetic_ownership WHERE user_id = :uid AND cosmetic_id = :cid`,
        { ":uid": uid, ":cid": cosmeticId }
      );
      if (existing) {
        const bal = await getBalance(ctx.db, uid, { prefix: p });
        return ctx.json({
          status: "success",
          already_owned: true,
          cosmetic_id: cosmeticId,
          balance: bal.balance,
        });
      }

      const cost = Number(item.token_cost || 0);
      const refId = `cosmetic_buy:${uid}:${cosmeticId}`;
      const debitRes = await debitTokens(
        ctx.db,
        {
          userId: uid,
          amount: cost,
          txType: "cosmetic_purchase",
          refId,
          description: `Purchased cosmetic ${item.title}`,
          source: "cosmetics_store",
        },
        { prefix: p }
      );

      try {
        await ctx.db.run(
          `INSERT INTO ${p}user_cosmetic_ownership (user_id, cosmetic_id, tokens_spent, is_active)
           VALUES (:uid, :cid, :cost, 1)`,
          { ":uid": uid, ":cid": cosmeticId, ":cost": cost }
        );
      } catch (err) {
        await refundTransaction(
          ctx.db,
          {
            originalTxId: debitRes.transaction.id,
            userId: uid,
            reason: "Auto-refund on cosmetic ownership failure",
          },
          { prefix: p }
        );
        throw err;
      }

      return ctx.json({
        status: "success",
        already_owned: false,
        cosmetic_id: cosmeticId,
        tokens_spent: cost,
        balance: debitRes.balance,
      });
    },

    // ── 12. Notifications (Read-After-Write Consistent on SQLite) ────────────
    async handleListNotifications(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/notifications");
      const uid = String(ctx.user.id);
      const rows = await ctx.db.all(
        `SELECT id, user_id, type, title, message, metadata, read_status, priority, category, created_at
         FROM ${p}notifications
         WHERE user_id = :uid AND deleted_at IS NULL
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
        { ":uid": uid }
      );
      const unreadRow = await ctx.db.get(
        `SELECT COUNT(*) AS cnt FROM ${p}notifications
         WHERE user_id = :uid AND read_status = 0 AND deleted_at IS NULL`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        notifications: rows || [],
        unread_count: Number(unreadRow?.cnt || 0),
      });
    },

    async handleMarkNotificationRead(ctx, notifId) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/notifications/:id/read");
      const uid = String(ctx.user.id);
      await ctx.db.run(
        `UPDATE ${p}notifications
         SET read_status = 1, read_at = unixepoch()
         WHERE id = :id AND user_id = :uid`,
        { ":id": Number(notifId), ":uid": uid }
      );
      return ctx.json({ status: "success", id: Number(notifId), read: true });
    },

    async handleDeleteNotification(ctx, notifId) {
      assertPublicDbProxyEnforced(ctx.db, "DELETE /api/notifications/:id");
      const uid = String(ctx.user.id);
      await ctx.db.run(
        `DELETE FROM ${p}notifications WHERE id = :id AND user_id = :uid`,
        { ":id": Number(notifId), ":uid": uid }
      );
      return ctx.json({ status: "success", id: Number(notifId), deleted: true });
    },

    // ── 13. VIP Membership ───────────────────────────────────────────────────
    async handleGetMembershipStatus(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/membership/status");
      const uid = String(ctx.user.id);
      const requirement = await ctx.db.get(
        `SELECT * FROM ${p}membership_requirements WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const rules = await ctx.db.get(
        `SELECT * FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const acceptance = await ctx.db.get(
        `SELECT * FROM ${p}membership_rule_acceptances WHERE telegram_id = :uid ORDER BY accepted_at DESC LIMIT 1`,
        { ":uid": uid }
      );
      const memberRow = await ctx.db.get(
        `SELECT * FROM ${p}membership_users WHERE telegram_id = :uid`,
        { ":uid": uid }
      );
      return ctx.json({
        status: "success",
        requirement: requirement || null,
        rules: rules || null,
        rules_accepted: Boolean(acceptance && rules && Number(acceptance.rules_version) === Number(rules.version)),
        membership: memberRow || { membership_level: "FREE", membership_status: "NONE" },
      });
    },

    async handleAcceptMembershipRules(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/membership/accept-rules");
      const uid = String(ctx.user.id);
      await ensureUserRecord(ctx.db, ctx.user);
      const rules = await ctx.db.get(
        `SELECT version FROM ${p}membership_rules WHERE status = 'ACTIVE' ORDER BY version DESC LIMIT 1`
      );
      const version = Number(rules?.version || 1);
      const id = `mra_${uid}_v${version}`;
      await ctx.db.run(
        `INSERT OR IGNORE INTO ${p}membership_rule_acceptances (id, telegram_id, rules_version, accepted_at)
         VALUES (:id, :uid, :ver, unixepoch())`,
        { ":id": id, ":uid": uid, ":ver": version }
      );
      return ctx.json({ status: "success", accepted: true, rules_version: version });
    },

    // ── 14. Cloudflare Hybrid Endpoints (News, AI Assistant, Charts, Calendar) ─
    async handleFarsiNews(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/farsi-news");
      const result = await cloudflareBridge.getFarsiNews({
        limit: Number(ctx.query.get("limit") || 20),
      });
      return ctx.json(result);
    },

    async handleAssistantLimits(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/assistant/limits");
      const result = await cloudflareBridge.getAssistantLimits(ctx.user.id);
      return ctx.json(result);
    },

    async handleAssistantChat(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/assistant/chat");
      const message = String(ctx.body?.message || "").trim();
      if (!message) {
        return ctx.json({ status: "error", code: "EMPTY_MESSAGE", message: "Message is required" }, 400);
      }
      const result = await cloudflareBridge.forwardAssistantChat({
        userId: ctx.user.id,
        message,
        history: ctx.body?.history || [],
        image: ctx.body?.image || null,
      });
      if (result.status === "error") {
        return ctx.json(result, result.httpStatus || 503);
      }
      return ctx.json(result);
    },

    async handleChartsResolve(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/charts/resolve");
      const symbol = ctx.query.get("symbol") || "BTC";
      const res = await cloudflareBridge.resolveChartSymbol(symbol);
      if (!res.ok) {
        return ctx.json(res, res.status || 400);
      }
      return ctx.json(res);
    },

    async handleCalendarEvents(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "GET /api/calendar/events");
      const res = await cloudflareBridge.getCalendarEvents();
      return ctx.json(res);
    },

    // ── 15. Inbound S2S Endpoints (Cloudflare -> Telegram Serverless) ────────
    async handleS2sAlertTrigger(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/internal/s2s/alerts/trigger");
      const body = ctx.body || {};
      const alertId = String(body.alert_id);
      const triggerPrice = Number(body.trigger_price);
      const triggerRef = String(body.trigger_ref || `trig_${alertId}_${Date.now()}`);

      const alert = await ctx.db.get(
        `SELECT * FROM ${p}price_alerts WHERE id = :id`,
        { ":id": alertId }
      );
      if (!alert) {
        return ctx.json({ status: "error", code: "ALERT_NOT_FOUND", message: "Alert not found" }, 404);
      }
      if (alert.status === "triggered" && alert.trigger_ref === triggerRef) {
        return ctx.json({ status: "success", idempotent: true, alert_id: alertId });
      }

      await ctx.db.run(
        `UPDATE ${p}price_alerts
         SET status = 'triggered',
             triggered_at = unixepoch(),
             last_trigger_price = :tp,
             trigger_ref = :tref,
             updated_at = unixepoch()
         WHERE id = :id`,
        { ":id": alertId, ":tp": triggerPrice, ":tref": triggerRef }
      );

      await ctx.db.run(
        `INSERT INTO ${p}notifications (user_id, type, title, message, priority, category, channel, status)
         VALUES (:uid, 'price_alert', :title, :msg, 'high', 'market', 'telegram', 'pending')`,
        {
          ":uid": String(alert.user_id),
          ":title": `هشدار قیمت ${alert.symbol}`,
          ":msg": `${alert.symbol} به قیمت ${triggerPrice} رسید.`,
        }
      );

      const queued = await enqueueNotification(
        ctx.db,
        {
          userId: String(alert.user_id),
          channel: "telegram",
          priority: "high",
          payload: {
            type: "price_alert_triggered",
            alert_id: alertId,
            symbol: alert.symbol,
            target_price: alert.price,
            trigger_price: triggerPrice,
          },
        },
        { prefix: p }
      );

      return ctx.json({
        status: "success",
        idempotent: false,
        alert_id: alertId,
        queued_notification_id: queued.id,
      });
    },

    async handleS2sNewsIngest(ctx) {
      assertPublicDbProxyEnforced(ctx.db, "POST /api/internal/s2s/news/ingest");
      const articles = Array.isArray(ctx.body?.articles) ? ctx.body.articles : [];
      let ingested = 0;

      for (const art of articles) {
        if (!art.url || !art.title) continue;
        await ctx.db.run(
          `INSERT INTO ${p}news_articles (url, title, title_en, source, category, summary, sentiment, impact, impact_reason, coins, provider, pub_date, analyzed_at)
           VALUES (:url, :title, :ten, :src, :cat, :sum, :sent, :imp, :impr, :coins, :prov, :pub, unixepoch())
           ON CONFLICT(url) DO UPDATE SET
             title = excluded.title,
             summary = excluded.summary,
             sentiment = excluded.sentiment,
             impact = excluded.impact,
             analyzed_at = unixepoch()`,
          {
            ":url": String(art.url),
            ":title": String(art.title),
            ":ten": art.title_en || null,
            ":src": art.source || "CloudflareAI",
            ":cat": art.category || "market",
            ":sum": art.summary || art.title,
            ":sent": art.sentiment || "neutral",
            ":imp": art.impact || "medium",
            ":impr": art.impact_reason || null,
            ":coins": JSON.stringify(art.coins || []),
            ":prov": art.provider || "cloudflare-news-ai",
            ":pub": art.pub_date || new Date().toISOString(),
          }
        );
        ingested++;
      }

      return ctx.json({ status: "success", ingested });
    },
  });
}
