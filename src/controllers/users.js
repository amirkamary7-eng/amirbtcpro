/**
 * User Controllers — HTTP Layer
 *
 * Responsible ONLY for HTTP concerns: authentication, body parsing,
 * validation, response building, and cross-domain orchestration (referrals, watchlist).
 *
 * Database operations are fully delegated to the repository.
 *
 * Dependencies are injected via the factory function to avoid circular imports.
 */
export function createUserHandlers(deps) {
  const {
    jsonResponse,
    optionalTelegramAuth,
    readJsonBody,
    safeDbErrorResponse,
    safeError,
    buildBodyFieldValidationError,
    isDatabaseConfigured,
    normalizeOptionalString,
    isDevMode,
    isAdminTelegramId,
    processReferralOnBootstrap,
    resolveChannelMembership,
    userRepo,
    watchlistRepo,
    adminRepo,
    // [BOOTSTRAP-E2E] diagnostic logging — traces admin detection + join check
    logBootstrapE2E,
    // MembershipGateway — central membership decision authority (Step 5 migration)
    membershipGateway,
    // MISSION-ABUSE FIX: auto-fire daily_login mission on bootstrap
    fireDailyLoginMission,
    // PHASE 3 (Watchlist premium fix): central premium authority — used to
    // include an is_premium flag in the bootstrap response so the frontend
    // (getMaxWatchlist()) can use the correct watchlist limit (7 vs 20) from
    // the very first render, without waiting for MembershipApp.loadCard().
    membershipAuthority,
    // H-3 FIX: validated BOT_USERNAME resolver injected from worker-proxy.js.
    resolveBotUsername,
  } = deps;

  /**
   * POST /api/users/bootstrap — Create or update user profile on first launch.
   * Also processes referral and returns the watchlist.
   *
   * Auth: prefers X-Telegram-Init-Data header; falls back to body.user_id
   * for development/testing outside Telegram Webview.
   */
  async function handleBootstrap(request, env) {
    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'DB_ERROR',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }

    // Parse body first — readJsonBody consumes the stream, so it must run
    // before any subsequent reads.  authenticateTelegramRequest only reads
    // headers, so calling it after body parsing is safe.
    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    // Auth: prefer initData, fall back to ?user_id= query param, then body.user_id
    let userId;
    let tgUser = null;
    let auth = null;

    auth = await optionalTelegramAuth(request, env);
    if (auth.user) {
      userId = String(auth.user.id);
      tgUser = auth.user;
    } else {
      if (isDevMode(env)) {
        const fallbackId = payload.user_id;
        if (fallbackId && /^\d+$/.test(String(fallbackId).trim())) {
          userId = String(fallbackId).trim();
        }
      }
      if (!userId) {
        void logBootstrapE2E(env, { phase: 'auth_failed', userId: payload.user_id, authError: auth.error ? 'present' : 'absent' });
        return auth.error;
      }
    }

    // [BOOTSTRAP-E2E] Log auth success
    void logBootstrapE2E(env, { phase: 'auth_ok', userId, authMethod: auth.authMethod || 'initData', has_tg_user: Boolean(tgUser) });

    payload.user_id = userId;
    try {
      if (typeof userRepo.ensureTable === 'function') {
        try { await userRepo.ensureTable(env); } catch (e) {
          // ensureTable is best-effort — fall through so subsequent operations
          // can surface the real error if the table truly is missing.
        }
      }

      // ═══════════════════════════════════════════════════════════════════════
      // PHASE 2 FIX: Parallelize independent operations in handleBootstrap
      // ═══════════════════════════════════════════════════════════════════════
      // ROOT CAUSE: Previously 6 sequential DB queries + 1 Telegram API call
      // made bootstrap slow on cold starts (~2-3s total). Of these, 4
      // operations are INDEPENDENT (only need userId, not the result of the
      // getById→bootstrap→processReferral chain):
      //   - watchlist.getSymbols              (DB read)
      //   - membershipGateway.check           (Telegram API + KV cache)
      //   - adminRepo.getAdminByTelegramId    (DB read, after ensureSchema)
      //   - membershipAuthority.isPremium     (DB read)
      //
      // FIX: Fire these 4 in PARALLEL with chainA (getById → bootstrap →
      // processReferral). Total cold-start latency drops from
      //   sum(chainA, watchlist, membership, admin, premium)
      // to
      //   max(chainA, watchlist, membership, admin, premium)
      // which saves ~600-1500ms on cold start.
      //
      // SECURITY & SIDE-EFFECTS PRESERVED:
      //   - processReferralOnBootstrap still runs AFTER bootstrap (chainA
      //     is internally sequential) — referral side effects unchanged.
      //   - fireDailyLoginMission still runs AFTER channelJoined is known
      //     (after chainC completes) — mission reward logic unchanged.
      //   - No new subrequests — same DB queries + same Telegram API call,
      //     just overlapped in time.
      //   - Error handling preserved: chainA and watchlist failures are
      //     fatal (propagate to outer catch); membership, admin, premium
      //     failures default to safe values (DB row, env check, false).
      //   - All logBootstrapE2E calls preserved (fire-and-forget via void).
      // ═══════════════════════════════════════════════════════════════════════

      // SEC-07 FIX (fail-closed referral attribution):
      // The referrer is accepted ONLY from the SIGNED start_param inside the
      // HMAC-validated Telegram initData (auth.startParam — covered by the
      // initData hash, cannot be tampered with by the client).
      // The unsigned request-body payload.referrer_id is NO LONGER trusted
      // outside development mode: any client could previously attribute a
      // new registration to an arbitrary Telegram ID (referral-reward
      // farming via self-referral of alt accounts).
      // Legitimate flows are unaffected:
      //   - Mini App launched via a ref deep link -> Telegram places
      //     start_param=ref_<id> INSIDE the signed initData (same value the
      //     frontend used to mirror into the body).
      //   - Bot /start ref_<id> deep link -> the worker re-attaches
      //     startapp=ref_<id> to the WebApp button URL it sends, which
      //     Telegram then signs into initData.
      //   - Organic launches carry no referrer at all.
      // In development mode (isDevMode) the body value is still honored for
      // local testing outside the Telegram Webview (same fail-closed idiom
      // as SEC-03/SEC-04).
      let signedReferrerId = null;
      if (auth?.startParam && typeof auth.startParam === 'string') {
        const match = auth.startParam.match(/^ref_(\d+)$/);
        if (match) signedReferrerId = match[1];
      }
      if (!signedReferrerId && isDevMode(env)) {
        // Dev-only fallback: unsigned body referrer_id for local testing.
        signedReferrerId = normalizeOptionalString(payload.referrer_id);
      }

      // ── chainA: getById → bootstrap → processReferral (sequential, side effects) ──
      // These MUST stay sequential because processReferralOnBootstrap needs
      // userRow.channel_joined + isNewUser from the previous steps, and writes
      // to referrals/token_transactions/token_balances (side effects).
      const chainA = (async () => {
        let preExistingUser;
        try {
          preExistingUser = await userRepo.getById(env, userId);
        } catch (e) {
          throw e;
        }
        const isNewUser = !preExistingUser;
        let userRow;
        try {
          userRow = await userRepo.bootstrap(env, userId, {
            username: normalizeOptionalString(payload.username) || normalizeOptionalString(tgUser?.username),
            first_name: normalizeOptionalString(payload.first_name) || normalizeOptionalString(tgUser?.first_name),
            last_name: normalizeOptionalString(payload.last_name) || normalizeOptionalString(tgUser?.last_name),
            lang: normalizeOptionalString(payload.lang) || normalizeOptionalString(tgUser?.language_code),
            is_premium: Boolean(tgUser?.is_premium),
          }, preExistingUser);
        } catch (e) {
          throw e;
        }
        try {
          await processReferralOnBootstrap(env, userId, signedReferrerId, Boolean(userRow?.channel_joined), isNewUser);
        } catch (e) {
          throw e;
        }
        return userRow;
      })();

      // ── chainB: watchlist.getSymbols (read-only, fatal on failure) ──
      // Only needs userId. Independent of chainA. Rethrows on failure to
      // preserve the original behavior (watchlist failure was fatal).
      const chainB = (async () => {
        try {
          return await watchlistRepo.getSymbols(env, userId);
        } catch (e) {
          throw e;
        }
      })();

      // ── chainC: membershipGateway.check (Telegram API + KV cache, non-fatal) ──
      // Only needs userId. Independent of chainA. Returns:
      //   - true/false  if membership check succeeded
      //   - null        if tgUser.id is missing OR check failed (signal fallback)
      // The main code resolves null → userRow.channel_joined (from chainA)
      // after both chains complete.
      const chainC = (async () => {
        if (tgUser?.id) {
          try {
            void logBootstrapE2E(env, { phase: 'membership_check_start', userId });
            // STEP 5: single Gateway call replaces TWO sequential resolveChannelMembership calls.
            const membership = await membershipGateway.check(env, String(tgUser?.id || userId), { forceRefresh: false });
            const joined = Boolean(membership?.joined);
            void logBootstrapE2E(env, { phase: 'membership_check_1', userId, joined, reason: membership?.reason || null, admin: Boolean(membership?.admin) });
            return joined;
          } catch (e) {
            // On error, fall back to the DB row (best-effort). This is safe because
            // requireChannelJoin middleware will re-check on every protected API call.
            void logBootstrapE2E(env, { phase: 'membership_error', userId, error: String(e?.message || e).slice(0, 200) });
            return null; // signal: main code should fall back to userRow.channel_joined
          }
        }
        // ROOT-CAUSE FIX (AUDIT-P1 / Bug #1) — preserved:
        // freshUserRow.channel_joined (DB column from bootstrap() RETURNING) reflects
        // the user's join state AT SOME POINT IN THE PAST — it does NOT reflect
        // channels added by an admin AFTER the user last joined. When admin adds
        // a new required channel, the user's users.channel_joined column is still
        // 'true' (stale). The forceRefresh:true fallback is applied elsewhere;
        // here we just signal the main code to fall back to the DB row when
        // tgUser.id is missing (no Telegram API call possible).
        return null; // signal: no tg user, fall back to userRow.channel_joined
      })();

      // ── chainD: adminRepo.getAdminByTelegramId (read-only, non-fatal) ──
      // Only needs userId. Independent of chainA. Returns the final admin
      // status (env check | db check). Internal errors keep env-check result.
      const chainD = (async () => {
        let isUserAdmin = isAdminTelegramId(env, userId);
        void logBootstrapE2E(env, { phase: 'admin_env_check', userId, is_admin_env: isUserAdmin });
        if (!isUserAdmin && isDatabaseConfigured(env) && adminRepo) {
          try {
            await adminRepo.ensureSchema(env).catch(() => {});
            const dbAdmin = await adminRepo.getAdminByTelegramId(env, userId);
            if (dbAdmin && dbAdmin.active) isUserAdmin = true;
            void logBootstrapE2E(env, { phase: 'admin_db_check', userId, db_admin_found: Boolean(dbAdmin), db_admin_active: Boolean(dbAdmin?.active), is_admin_final: isUserAdmin });
          } catch (e) {
            console.warn('[BOOTSTRAP] Admin DB check failed:', e?.message);
            void logBootstrapE2E(env, { phase: 'admin_db_error', userId, error: String(e?.message || e).slice(0, 200) });
          }
        }
        return isUserAdmin;
      })();

      // ── chainE: membershipAuthority.isPremium (read-only, non-fatal) ──
      // Only needs userId. Independent of chainA. Defaults to false on error.
      // Watchlist premium fix: resolve is_premium from the central authority
      // so the frontend can use the correct watchlist limit (7 vs 20) from
      // the first render. Non-fatal: defaults to false on any error so
      // bootstrap still succeeds even if the membership DB is down.
      const chainE = (async () => {
        let isPremiumUser = false;
        if (membershipAuthority && typeof membershipAuthority.isPremium === 'function') {
          try { isPremiumUser = await membershipAuthority.isPremium(env, String(userId)); }
          catch (e) { /* non-fatal — default false */ }
        }
        return isPremiumUser;
      })();

      // ── Await chainA (userRow) + chainB (watchlist) — both fatal ──
      // PHASE 1 SAFE OPTIMIZATION (preserved): Removed redundant getById call
      // (was line 105). bootstrap() returns the full 13-column row via
      // RETURNING clause — identical to what getById returns. No mutation of
      // the users table happens between bootstrap() and the old getById #3
      // (processReferralOnBootstrap only touches referrals + token_transactions
      // + token_balances, not users). Using userRow directly saves 1 DB
      // round-trip per bootstrap with zero behavior change.
      // ── Single Promise.all for all 5 chains (A/B fatal, C/D/E non-fatal) ──
      const [userRow, watchlist, chainCResult, isUserAdmin, isPremiumUser] = await Promise.all([chainA, chainB, chainC, chainD, chainE]);

      // ── Resolve chainC (membership) — fall back to DB row on null ──
      let channelJoined;
      if (chainCResult === null) {
        // Fallback: either tgUser.id was missing OR membership check failed.
        // Use userRow.channel_joined (from chainA) as the best-effort value.
        channelJoined = Boolean(userRow?.channel_joined);
        if (!tgUser?.id) {
          void logBootstrapE2E(env, { phase: 'no_tg_user_id', userId, fallback_channel_joined: channelJoined });
        }
      } else {
        channelJoined = chainCResult;
      }

      // MISSION-ABUSE FIX (WALLET-002): auto-fire the daily_login mission.
      // Bootstrap itself IS proof of login — no event_token needed for this mission.
      // Only fire for channel members (missions are for members) and when DB is configured.
      // Idempotency: mission_progress UNIQUE(user_id, mission_id, daily_date) + rewarded flag
      // + token_transactions UNIQUE(user_id, tx_type, ref_id) ensure no double-reward across
      // multiple bootstrap calls in the same day.
      //
      // PHASE 1 FIX (WALLET-REWARDS): capture the result of fireDailyLoginMission so we
      // can include wallet_balance + wallet_changed in the bootstrap response. Previously
      // the return value was discarded — frontend had no way to know a daily_login reward
      // was credited, causing the wallet UI to show a stale balance for up to 30s (cache TTL).
      let dailyLoginReward = null;
      if (channelJoined && isDatabaseConfigured(env) && typeof fireDailyLoginMission === 'function') {
        try {
          dailyLoginReward = await fireDailyLoginMission(env, userId);
        } catch (e) {
          // Non-fatal — bootstrap must succeed even if mission reward fails.
          console.warn('[BOOTSTRAP] fireDailyLoginMission failed (non-fatal):', e?.message);
        }
      }

      // [BOOTSTRAP-E2E] Log final response
      void logBootstrapE2E(env, { phase: 'response', userId, channel_joined: channelJoined, is_admin: isUserAdmin });
      // PHASE 1 FIX: surface wallet_balance + wallet_changed to the frontend.
      // Only included when daily_login actually granted a NEW reward (not idempotent).
      // Frontend uses `wallet_changed` to invalidate its cache and refresh immediately.
      // NOTE: isPremiumUser is already resolved above via Promise.all([chainD, chainE]).
      const walletChanged = Boolean(dailyLoginReward?.rewardGranted);
      const walletBalance = (dailyLoginReward && typeof dailyLoginReward.newBalance === 'number')
        ? dailyLoginReward.newBalance
        : null;
      return jsonResponse({
        status: 'success',
        user: userRepo.normalizeRow(userRow || { telegram_id: userId, lang: 'fa', channel_joined: false }, watchlist),
        watchlist, bot_username: typeof resolveBotUsername === 'function' ? resolveBotUsername(env) : String(env.BOT_USERNAME || '').trim().replace(/^@+/, ''), channel_joined: channelJoined, is_admin: isUserAdmin,
        // Watchlist premium fix: frontend reads this to set MembershipApp cache
        // eagerly (no waiting for lazy loadCard() on profile open).
        is_premium: isPremiumUser,
        // PHASE 1 (WALLET-REWARDS): wallet balance signal for frontend cache invalidation.
        // `wallet_balance` is null when no reward was granted (normal bootstrap).
        // `wallet_changed` is true only when a NEW reward was credited this bootstrap.
        wallet_balance: walletBalance,
        wallet_changed: walletChanged,
      }, {}, env);
    } catch (error) {
      console.warn(safeError('bootstrap-user', error));
      // [BOOTSTRAP-E2E] Log bootstrap failure
      void logBootstrapE2E(env, { phase: 'handler_error', userId, error: String(error?.message || error).slice(0, 300), error_type: error?.constructor?.name || 'Error' });
      return safeDbErrorResponse(error, { statusValue: 'DB_ERROR' }, env);
    }
  }

  /**
   * GET /api/users/me — Return the authenticated user's profile with watchlist.
   */
  async function handleMe(request, env) {
    const auth = await optionalTelegramAuth(request, env);
    if (!auth.user) {
      return auth.error;
    }
    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }
    const userId = String(auth.user.id);
    try {
      const userRow = await userRepo.getById(env, userId);
      if (!userRow) {
        return jsonResponse(
          {
            status: 'error',
            message: 'User not found',
          },
          { status: 404 }, env);
      }
      const watchlist = await watchlistRepo.getSymbols(env, userId);
      return jsonResponse({
        status: 'success',
        user: userRepo.normalizeRow(userRow, watchlist),
        watchlist,
      }, {}, env);
    } catch (error) {
      console.warn(safeError('get-current-user', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  /**
   * PUT /api/users/me/settings — Update the authenticated user's language setting.
   */
  async function handleMeSettings(request, env) {
    const auth = await optionalTelegramAuth(request, env);
    if (!auth.user) {
      return auth.error;
    }

    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    const userId = String(auth.user.id);
    payload.user_id = userId;
    try {
      const userRow = await userRepo.updateSettings(env, userId, payload);
      if (!userRow) {
        return jsonResponse(
          {
            status: 'error',
            message: 'User not found',
          },
          { status: 404 }, env);
      }
      return jsonResponse({ status: 'success', user: userRepo.normalizeRow(userRow) }, {}, env);
    } catch (error) {
      console.warn(safeError('update-user-settings', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  /**
   * DELETE /api/users/me — Permanently delete the authenticated user's account.
   *
   * ── ROOT-CAUSE FIX: Delete Account with full cascade ──
   *
   * This endpoint allows a user to permanently delete their account and ALL
   * associated data. After deletion, the user can re-register via a referral
   * link and the referral will be properly registered (because the old
   * referral row is cascade-deleted, so the "first inviter wins" check
   * won't block the new referral).
   *
   * Security:
   *   - Requires cryptographic initData authentication (no body.user_id fallback)
   *   - Requires a confirmation payload: { confirm: "DELETE" } to prevent
   *     accidental deletion via CSRF or misclick.
   *
   * Flow:
   *   1. Authenticate user via initData
   *   2. Parse body — require { confirm: "DELETE" }
   *   3. Call userRepo.deleteAccount(env, userId) — cascades to all tables
   *   4. Return summary of what was deleted
   */
  async function handleDeleteAccount(request, env) {
    // ── DEBUG: Log every step of the delete-account flow ──
    const t0 = Date.now();

    const auth = await optionalTelegramAuth(request, env);
    if (!auth.user) {
      return auth.error;
    }

    const userId = String(auth.user.id);

    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        { status: 'error', message: 'Database not configured' },
        { status: 503 }, env);
    }

    // Parse body — require confirmation
    const bodyResult = await readJsonBody(request, 10240, env);
    if (bodyResult.error) return bodyResult.error;
    const payload = bodyResult.payload;

    if (!payload || payload.confirm !== 'DELETE') {
      return jsonResponse({
        status: 'error',
        message: 'Confirmation required. Send { "confirm": "DELETE" } in the request body to confirm account deletion.',
      }, { status: 400 }, env);
    }


    try {
      // Verify user exists before deleting
      const existingUser = await userRepo.getById(env, userId);
      if (!existingUser) {
        return jsonResponse({ status: 'error', message: 'User not found' }, { status: 404 }, env);
      }


      // ── CASCADE DELETE ──
      const summary = await userRepo.deleteAccount(env, userId);


      return jsonResponse({
        status: 'success',
        message: 'Account permanently deleted. You can re-register anytime via the Telegram bot.',
        deleted: summary,
      }, {}, env);
    } catch (error) {
      return safeDbErrorResponse(error, { statusValue: 'DB_ERROR' }, env);
    }
  }

  return Object.freeze({ handleBootstrap, handleMe, handleMeSettings, handleDeleteAccount });
}
