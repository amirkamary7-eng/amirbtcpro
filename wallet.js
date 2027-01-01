// ============================================================
// AB Token Wallet — Premium Frontend Logic (W-UI redesign)
// IIFE pattern preserved; public interface preserved.
// Full FA/EN localization via WT(key). Tier-aware accents.
// RTL aware via dir="rtl|ltr" on containers.
// ============================================================

const WalletApp = (() => {
  // =============================================
  // Localization (FA / EN)
  // =============================================
  const WT_FA = {
    wallet_title: 'کیف پول توکن AB',
    // aria-label keys (a11y P2 fix): were hardcoded English 'Back'/'Close'.
    back_aria: 'بازگشت',
    close_aria: 'بستن',
    wallet_subtitle: 'مرکز مدیریت دارایی‌های شما',
    ab_token_wallet: 'کیف پول توکن AB',
    current_balance: 'موجودی فعلی',
    available_balance: 'موجودی قابل استفاده',
    member_tier: 'سطح عضویت',
    progress_to: 'پیشرفت تا سطح',
    remaining: 'باقی‌مانده',
    ab_remaining: 'AB باقی‌مانده',
    earn_tokens: 'کسب توکن AB',
    daily_checkin: 'چک‌این روزانه',
    claim: 'دریافت',
    claimed: 'دریافت شد',
    claiming: 'در حال دریافت...',
    claim_success: 'جایزه روزانه با موفقیت دریافت شد!',
    claim_error: 'دریافت جایزه ناموفق بود',
    // BE-102 fix (UX copy audit): map backend code ALREADY_CLAIMED (409) to a
    // friendly message instead of leaking the raw English `result.message`
    // ('Already claimed today') into the Persian popup.
    already_claimed: 'جایزه امروز را قبلاً دریافت کرده‌اید. فردا دوباره سر بزنید.',
    // Task 79 (T78-BE-01 class): RATE_LIMITED (429 — claim rate window) and
    // DAILY_DISABLED (403 — reward-engine kill switch) previously leaked their
    // raw English server messages into the Persian popup as well.
    claim_rate_limited: 'درخواست‌های شما بیش از حد مجاز است. کمی صبر کنید و دوباره تلاش کنید.',
    claim_disabled: 'دریافت جایزه روزانه موقتاً غیرفعال است. کمی بعد دوباره تلاش کنید.',
    referral_program: 'برنامه دعوت دوستان',
    ref_link: 'لینک دعوت',
    invited_users: 'دعوت‌شده‌ها',
    active: 'فعال',
    total_earned: 'مجموع درآمد',
    pending_rewards: 'جایزه‌های در انتظار',
    rewards_marketplace: 'بازار جایزه‌ها',
    view_all: 'مشاهده همه',
    transaction_history: 'تاریخچه تراکنش‌ها',
    load_more: 'بارگذاری بیشتر',
    loading: 'در حال بارگذاری...',
    no_transactions: 'هنوز تراکنشی ثبت نشده',
    start_earning: 'اولین توکن‌های AB خود را کسب کنید',
    complete_tasks: 'وظایف را تکمیل کنید و دوستان را دعوت کنید تا جایزه بگیرید',
    premium_analysis: 'تحلیل ویژه',
    unlock_premium: 'دسترسی به تحلیل‌های اختصاصی بازار',
    vip_features: 'امکانات VIP',
    vip_status: 'دریافت وضعیت VIP با امکانات اختصاصی',
    exclusive_reports: 'گزارش‌های اختصاصی',
    future_utilities: 'کاربردهای آینده',
    available: 'در دسترس',
    locked: 'قفل شده',
    coming_soon: 'به‌زودی',
    copied: 'کپی شد',
    ref_copied: 'لینک دعوت کپی شد!',
    join_amir: 'به AmirBTC بپیوندید و توکن AB کسب کنید!',
    open_wallet: 'باز کردن کیف پول',
    login_to_view: 'برای مشاهده کیف پول وارد شوید',
    build_future: 'آینده را بسازید',
    just_now: 'همین حالا',
    m_ago: 'دقیقه پیش',
    h_ago: 'ساعت پیش',
    d_ago: 'روز پیش',
    referral_reward: 'جایزه دعوت',
    daily_claim: 'چک‌این روزانه',
    mission_reward: 'جایزه ماموریت',
    purchase: 'خرید',
    airdrop: 'ایردراپ',
    admin_credit: 'افزایش اعتبار',
    admin_debit: 'کسر اعتبار',
    reversed: 'برگشت خورده',
    completed: 'تکمیل شد',
    pending: 'در انتظار',
    failed: 'ناموفق',
    summary: 'خلاصه',
    total_earned_ab: 'مجموع دریافتی',
    total_spent_ab: 'مجموع خرج شده',
    tx_count: 'تعداد تراکنش',
    earn: 'کسب',
    referral: 'دعوت',
    rewards: 'جایزه‌ها',
    history: 'تاریخچه',
    brand_quote: 'امیر بیت‌کوین — دستیار حرفه‌ای بازار',
    token_slogan: 'توکن AB، واحد پاداش داخلی اپ — برای دسترسی به خدمات ویژه، جوایز و امکانات اختصاصی.',
    token_info_title: 'توکن AB چیست؟',
    token_info_body: 'توکن AB یک دارایی دیجیتال داخلی مینی‌اپ است که جایزه فعالیت‌های شماست. این توکن فقط در محیط اپ کاربرد دارد و قابلیت برداشت یا انتقال به کیف پول خارجی را ندارد. از توکن AB برای استفاده از خدمات ویژه، دریافت جوایز و دسترسی به امکانات اختصاصی مینی‌اپ استفاده کنید.',
    tier_bronze: 'برنز',
    tier_silver: 'نقره',
    tier_gold: 'طلایی',
    tier_platinum: 'پلاتین',
    tier_diamond: 'الماس',
    max_tier: 'به بالاترین سطح رسیدید',
    read_analysis: 'مطالعه تحلیل',
    view_news: 'مشاهده اخبار',
    open_app_daily: 'باز کردن روزانه',
    invite_friend: 'دعوت دوست',
    view_premium_reports: 'مشاهده گزارش‌های ویژه بازار',
    stay_updated: 'با آخرین اخبار بازار به‌روز بمانید',
    active_daily: 'پاداش استفاده روزانه از برنامه',
    earn_per_referral: 'از هر دعوت موفق پاداش بگیرید',
    success: 'موفقیت',
    error: 'خطا',
    loading_wallet: 'در حال بارگذاری...',
    staking_discounts: 'استیکینگ، تخفیف معاملات و بیشتر',
    wheel_reward: 'پاداش چرخ شانس',
    bonus_reward: 'پاداش تشویقی',
    cosmetic_purchase: 'خرید کازمتیک',
    alert_debit: 'هشدار اضافه',
    vpn_purchase: 'خرید VPN',
    marketplace_refund: 'بازگشت مبلغ',
    campaign_reward: 'پاداش کمپین',
    event_reward: 'پاداش رویداد',
    tx_generic: 'تراکنش توکن',
    status_unknown: 'نامشخص',
    checkin_subtitle: 'هر روز وارد شو و پاداش بگیر',
    premium_only_upgrade: 'ویژه اعضای Premium — برای خرید ارتقا دهید',
    view_full_history: 'مشاهده تاریخچه کامل',
    wallet_load_failed: 'بارگذاری کیف پول ناموفق بود',
    retry_btn: 'تلاش مجدد',
    claimed_label: 'دریافت شد',
    come_back_tomorrow_hint: 'فردا برگرد و ادامه بده!',
    come_back_tomorrow_full: 'فردا برگرد و ادامه بده!',
    available_label: 'قابل دریافت',
    locked_label: 'قفل',
    day_label: 'روز',
    day_label_full: 'روز {n}: +{reward} AB',
    // MO-006 fix (UX copy audit): daily check-in card reward label was a
    // hardcoded English template literal ('Day 2/7 · +3 AB') on the FA card.
    day_cycle: 'روز {n} از ۷',
    coming_soon_label: 'به‌زودی',
    vpn_month_plan: 'اشتراک یک ماهه',
    vpn_week_plan: 'اشتراک یک هفته‌ای',
    purchased_label: 'خریداری شده',
    days_left: '{n} روز دیگر',
    premium_only_short: 'مخصوص Premium',
    buy_btn: 'خرید',
    confirm_purchase_title: 'تأیید خرید',
    price_label: 'قیمت:',
    duration_label: 'مدت:',
    current_balance_label: 'موجودی فعلی:',
    after_purchase_label: 'پس از خرید:',
    insufficient_balance: 'موجودی کافی نیست',
    cancel_btn: 'انصراف',
    confirm_and_buy: 'تأیید و خرید',
    vpn_pending_error: 'شما یک درخواست در انتظار برای این پلن دارید. لطفاً منتظر بمانید.',
    vpn_insufficient_ab: 'موجودی AB کافی نیست. {n} AB لازم است.',
    // BE-118 fix (UX copy audit): PLAN_LIMIT_REACHED + generic fallback were
    // shown as raw English `resp.message` in the else branch.
    vpn_plan_limit: 'این پلن را قبلاً خریده‌اید. {n} روز دیگر تا خرید مجدد.',
    vpn_unknown_error: 'خطا در خرید. لطفاً دوباره تلاش کنید.',
    vpn_premium_required: 'این پلن ویژه اعضای Premium است. لطفاً ابتدا ارتقا دهید.',
    vpn_invalid_plan: 'پلن نامعتبر است.',
    vpn_purchase_error: 'خطا در خرید. لطفاً دوباره تلاش کنید.',
    vpn_connection_error: 'خطا در برقراری ارتباط. لطفاً دوباره تلاش کنید.',
    vpn_success_title: 'خرید با موفقیت انجام شد',
    paid_label: 'پرداخت شد',
    tracking_id_label: 'شماره پیگیری:',
    vpn_success_note: 'درخواست شما ثبت شد. لینک اشتراک پس از آماده‌سازی ارسال می‌شود.',
    got_it_btn: 'متوجه شدم',
    streak_label: '{n} روز پشت سر هم',
  };

  const WT_EN = {
    wallet_title: 'AB Token Wallet',
    back_aria: 'Back',
    close_aria: 'Close',
    wallet_subtitle: 'Amir BTC Assistant',
    ab_token_wallet: 'AB Token Wallet',
    current_balance: 'Current Balance',
    available_balance: 'Available Balance',
    member_tier: 'Member Tier',
    progress_to: 'Progress To',
    remaining: 'remaining',
    ab_remaining: 'AB Remaining',
    earn_tokens: 'Earn AB Tokens',
    daily_checkin: 'Daily Check-in',
    claim: 'Claim',
    claimed: 'Claimed',
    claiming: 'Claiming...',
    claim_success: 'Daily reward claimed successfully!',
    claim_error: 'Failed to claim daily reward',
    // BE-102 fix (UX copy audit): ALREADY_CLAIMED (409) friendly message.
    already_claimed: 'You have already claimed today’s reward. Come back tomorrow.',
    // Task 79 (T78-BE-01 class): RATE_LIMITED / DAILY_DISABLED friendly messages.
    claim_rate_limited: 'Too many requests. Please wait a moment and try again.',
    claim_disabled: 'Daily rewards are temporarily disabled. Please try again later.',
    referral_program: 'Referral Program',
    ref_link: 'Referral Link',
    invited_users: 'Invited Users',
    active: 'Active',
    total_earned: 'Total Earned',
    pending_rewards: 'Pending Rewards',
    rewards_marketplace: 'Rewards Marketplace',
    view_all: 'View All',
    transaction_history: 'Transaction History',
    load_more: 'Load More',
    loading: 'Loading...',
    no_transactions: 'No transactions yet',
    start_earning: 'Start earning your first AB Tokens',
    complete_tasks: 'Complete tasks and invite friends to unlock rewards',
    premium_analysis: 'Premium Analysis',
    unlock_premium: 'Unlock access to exclusive market analysis',
    vip_features: 'VIP Features',
    vip_status: 'Get VIP status with exclusive features',
    exclusive_reports: 'Exclusive Reports',
    future_utilities: 'Future Utilities',
    available: 'Available',
    locked: 'Locked',
    coming_soon: 'Coming Soon',
    copied: 'Copied',
    ref_copied: 'Referral link copied!',
    join_amir: 'Join Amir BTC Assistant and earn AB Tokens!',
    open_wallet: 'Open Wallet',
    login_to_view: 'Login to view wallet',
    build_future: 'Build the Future',
    just_now: 'Just now',
    m_ago: 'm ago',
    h_ago: 'h ago',
    d_ago: 'd ago',
    referral_reward: 'Referral Reward',
    daily_claim: 'Daily Check-in',
    mission_reward: 'Mission Reward',
    purchase: 'Purchase',
    airdrop: 'Airdrop',
    admin_credit: 'Admin Credit',
    admin_debit: 'Admin Debit',
    reversed: 'Reversed',
    completed: 'Completed',
    pending: 'Pending',
    failed: 'Failed',
    summary: 'Summary',
    total_earned_ab: 'Total Earned AB',
    total_spent_ab: 'Total Spent AB',
    tx_count: 'Transactions',
    earn: 'Earn',
    referral: 'Referral',
    rewards: 'Rewards',
    history: 'History',
    brand_quote: 'AmirBTC — Your Professional Market Assistant',
    token_slogan: 'AB Token is the in-app reward unit — for premium features, rewards, and exclusive access.',
    token_info_title: 'What is AB Token?',
    token_info_body: 'AB Token is an internal mini-app digital asset that rewards your activity. It can only be used within the app and cannot be withdrawn or transferred to external wallets. Use AB Token to access premium features, claim rewards, and unlock exclusive in-app capabilities.',
    tier_bronze: 'Bronze',
    tier_silver: 'Silver',
    tier_gold: 'Gold',
    tier_platinum: 'Platinum',
    tier_diamond: 'Diamond',
    max_tier: 'You have reached the highest tier',
    read_analysis: 'Read Analysis',
    view_news: 'View News',
    open_app_daily: 'Open App Daily',
    invite_friend: 'Invite Friend',
    view_premium_reports: 'View premium market analysis reports',
    stay_updated: 'Stay updated with market news',
    active_daily: 'Active daily usage reward',
    earn_per_referral: 'Earn from each successful referral',
    success: 'Success',
    error: 'Error',
    loading_wallet: 'Loading...',
    staking_discounts: 'Staking, trading discounts, and more',
    wheel_reward: 'Wheel Reward',
    bonus_reward: 'Bonus Reward',
    cosmetic_purchase: 'Cosmetic Purchase',
    alert_debit: 'Extra Alert',
    vpn_purchase: 'VPN Purchase',
    marketplace_refund: 'Refund',
    campaign_reward: 'Campaign Reward',
    event_reward: 'Event Reward',
    tx_generic: 'Token Transaction',
    status_unknown: 'Unknown',
    checkin_subtitle: 'Come back daily for rewards',
    premium_only_upgrade: 'Premium members only — upgrade to purchase',
    view_full_history: 'View Full History',
    wallet_load_failed: 'Couldn\'t load wallet',
    retry_btn: 'Retry',
    claimed_label: 'Claimed',
    come_back_tomorrow_hint: 'Come back tomorrow!',
    come_back_tomorrow_full: 'Come back tomorrow to continue!',
    available_label: 'Available',
    locked_label: 'Locked',
    day_label: 'Day',
    day_label_full: 'Day {n}: +{reward} AB',
    // MO-006 fix (UX copy audit): localized daily check-in cycle label.
    day_cycle: 'Day {n}/7',
    coming_soon_label: 'Coming soon',
    vpn_month_plan: 'Monthly subscription',
    vpn_week_plan: 'Weekly subscription',
    purchased_label: 'Purchased',
    days_left: '{n} days left',
    premium_only_short: 'Premium only',
    buy_btn: 'Buy',
    confirm_purchase_title: 'Confirm Purchase',
    price_label: 'Price:',
    duration_label: 'Duration:',
    current_balance_label: 'Current:',
    after_purchase_label: 'After:',
    insufficient_balance: 'Insufficient balance',
    cancel_btn: 'Cancel',
    confirm_and_buy: 'Confirm',
    vpn_pending_error: 'You already have a pending purchase for this plan.',
    vpn_insufficient_ab: 'Insufficient AB balance. {n} AB needed.',
    // BE-118 fix (UX copy audit): localized PLAN_LIMIT_REACHED + generic fallback.
    vpn_plan_limit: 'You already purchased this plan. {n} days until next purchase.',
    vpn_unknown_error: 'Purchase failed. Please try again.',
    vpn_premium_required: 'This plan requires Premium membership.',
    vpn_invalid_plan: 'Invalid plan.',
    vpn_purchase_error: 'Purchase failed. Please try again.',
    vpn_connection_error: 'Connection error. Please try again.',
    vpn_success_title: 'Purchase Successful',
    paid_label: 'paid',
    tracking_id_label: 'Tracking ID:',
    vpn_success_note: 'Your request has been submitted. The subscription link will be sent after preparation.',
    got_it_btn: 'Got it',
    streak_label: '{n} days in a row',
  };

  function detectLang() {
    try {
      if (typeof window !== 'undefined' && typeof window.currentLang === 'string' && window.currentLang) {
        return window.currentLang;
      }
    } catch (e) {}
    try {
      if (typeof currentLang === 'string' && currentLang) return currentLang;
    } catch (e) {}
    return 'en';
  }

  /**
   * Wallet-local translation function.
   * Returns FA string when currentLang === 'fa', EN otherwise.
   * Falls back to app's window.t(key) if key is not in our dictionary.
   */
  function WT(key, params) {
    const lang = detectLang();
    const dict = (lang === 'fa') ? WT_FA : WT_EN;
    let s = dict[key] != null ? dict[key] : (WT_EN[key] != null ? WT_EN[key] : null);
    if (s == null) {
      try {
        if (typeof window !== 'undefined' && typeof window.t === 'function') {
          const v = window.t(key);
          if (v && v !== key) s = v;
        }
      } catch (e) {}
    }
    if (s == null) return key;
    if (params && typeof s === 'string') {
      for (const pk in params) { s = s.split('{' + pk + '}').join(params[pk]); }
    }
    return s;
  }

  // =============================================
  // Tier System
  // =============================================
  // TIER_DATA, getTierKey, getTierColor, getTierRgb, applyTierVars
  // are now loaded from shared-utils.js (loaded before wallet.js).
  // displayTier remains here (uses WT() which is wallet-specific).

  function displayTier(name) {
    return WT('tier_' + getTierKey(name));
  }

  // =============================================
  // State
  // =============================================
  let walletData = null;
  let claimStatus = null;
  let walletSummary = null;
  let historyLoading = false;
  let historyOffset = 0;
  let _tokenLogo = 'assets/token-logo.webp';
  // P0 RACE FIX: mutation sequence counter — incremented BEFORE any balance
  // mutation (claim, purchase, reward). fetchWallet and refreshWalletBalance
  // capture this before their API call and reject stale responses after a
  // mutation has occurred. This prevents an in-flight GET (started before a
  // POST mutation) from overwriting the fresh balance with stale data.
  let _walletMutationSeq = 0;

  // AUTHORITATIVE BALANCE GUARD: after a successful mutation (POST), the
  // response's newBalance is authoritative. We record the mutation seq at
  // the time of the authoritative response. Any background fetchWallet
  // that started with the SAME seq (i.e., started AFTER the mutation) but
  // returns a stale DB snapshot (e.g., Neon read replica lag) will be
  // detected: if the GET's myMutationSeq is <= _authoritativeBalanceSeq,
  // it means the GET started at or before the authoritative mutation —
  // its balance data may be stale. We reject the balance update but still
  // accept the rest of the wallet data (tier, history).
  let _authoritativeBalanceSeq = 0;
  let _authoritativeBalance = null;
  // PHASE 2 (TIER FRESHNESS): the authoritative (balance, tier) pair. The
  // tier is recorded together with the balance from the same mutation
  // response — they are always from the same DB snapshot, so the guard in
  // fetchWallet can never mix a fresh balance with a stale tier (RC-3 fix).
  let _authoritativeTier = null;

  // Call this after ANY successful mutation (POST) that returns newBalance
  // (+ new_tier when the endpoint provides it). It records the authoritative
  // balance/tier + the mutation seq at the time of the response. Background
  // fetchWallet calls that started at or before this seq will have their
  // balance AND tier overwritten with the authoritative values (protecting
  // against Neon read replica lag returning a stale snapshot).
  function _setAuthoritativeBalance(newBalance, newTier) {
    if (typeof newBalance === 'number' && newBalance >= 0) {
      _authoritativeBalance = newBalance;
      // Pair rule: a caller that has a fresh balance but NO tier must not
      // leave an older authoritative tier behind — that would re-create the
      // exact mixed state (new balance + old tier) this guard prevents.
      _authoritativeTier = (newTier && newTier.current) ? newTier : null;
      _authoritativeBalanceSeq = _walletMutationSeq;
    }
  }
  // W-STAB-2 FIX: monotonic sequence token to guard loadWalletData against
  // out-of-order promise resolution. Previously, rapid open/close/reopen of
  // the wallet could fire multiple loadWalletData invocations concurrently.
  // If an earlier (stale) fetch resolved AFTER a later (fresh) one, the stale
  // data would overwrite the fresh render — showing wrong balance / old state.
  // Each invocation increments _loadWalletSeq and captures its own token; the
  // .then() callback bails out if the token no longer matches the latest call.
  let _loadWalletSeq = 0;
  // PHASE UX-V2.1: removed dead constant DAILY_REWARD = 10.
  // Reward amount is server-authoritative (result.amount from API response).

  /** Escape HTML to prevent XSS when rendering dynamic content. */
  function esc(str) {
    if (str == null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * Get the token logo URL from the DOM (already hash-replaced by build script),
   * falling back to the default path.
   */
  function getTokenLogo() {
    if (_tokenLogo !== 'assets/token-logo.webp') return _tokenLogo;
    const img = document.querySelector('#wallet-preview-card .wallet-watermark img');
    if (img && img.src) {
      _tokenLogo = img.src;
    }
    return _tokenLogo;
  }

  // SVG icons (inline, no emojis)
  const ICONS = {
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
    arrowRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    gift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L9.09 8.26 2 9.27l5.18 5.11L6 21.02 12 17.77l6 3.25-1.18-6.64L22 9.27l-7.09-1.01L12 2z"/></svg>',
    sparkles: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.912 5.813L20 10l-5.18 2.18L12 18l-2.82-5.82L4 10l6.088-1.187L12 3z"/></svg>',
    chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    rocket: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    airdrop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v2"/><path d="M5 5l1.5 1.5"/><path d="M19 5l-1.5 1.5"/><circle cx="12" cy="14" r="6"/><path d="M8 20l-2 2"/><path d="M16 20l2 2"/></svg>',
    target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>',
    news: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8"/><path d="M15 18h-5"/><path d="M10 6h8v4h-8V6z"/></svg>',
    trending: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>',
  };

  // formatNumber is now loaded from shared-utils.js (loaded before wallet.js)

  function formatTime(isoStr) {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const diff = now - d;
    if (diff < 0) return WT('just_now');
    if (diff < 60000) return WT('just_now');
    if (diff < 3600000) return `${Math.floor(diff / 60000)} ${WT('m_ago')}`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} ${WT('h_ago')}`;
    if (diff < 604800000) return `${Math.floor(diff / 86400000)} ${WT('d_ago')}`;
    try {
      return d.toLocaleDateString(detectLang() === 'fa' ? 'fa-IR' : 'en-US', { month: 'short', day: 'numeric' });
    } catch (e) {
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
  }

  function getTxIcon(type) {
    const map = {
      daily_claim: 'claim',
      claim: 'claim',
      referral_reward: 'referral',
      mission_reward: 'mission',
      mission: 'mission',
      purchase: 'purchase',
      redeem: 'redeem',
      airdrop: 'airdrop',
      admin_credit: 'admin',
      admin_debit: 'admin',
    };
    return map[type] || 'other';
  }

  function getTxIconSvg(type) {
    const iconType = getTxIcon(type);
    const svgMap = {
      claim: ICONS.gift,
      referral: ICONS.users,
      mission: ICONS.target,
      purchase: ICONS.chart,
      redeem: ICONS.rocket,
      airdrop: ICONS.airdrop,
      admin: ICONS.shield,
      other: ICONS.info,
    };
    return svgMap[iconType] || ICONS.info;
  }

  function getTxLabel(type) {
    const map = {
      daily_claim: WT('daily_claim'),
      claim: WT('daily_claim'),
      referral_reward: WT('referral_reward'),
      mission_reward: WT('mission_reward'),
      purchase: WT('purchase'),
      redeem: WT('purchase'),
      airdrop: WT('airdrop'),
      admin_credit: WT('admin_credit'),
      admin_debit: WT('admin_debit'),
      wheel_reward: WT('wheel_reward'),
      bonus_reward: WT('bonus_reward'),
      cosmetic_purchase: WT('cosmetic_purchase'),
      alert_debit: WT('alert_debit'),
      vpn_purchase: WT('vpn_purchase'),
      marketplace_refund: WT('marketplace_refund'),
      campaign_reward: WT('campaign_reward'),
      event_reward: WT('event_reward'),
    };
    // FIX 4: never show raw type/undefined/null — always a human label
    return map[type] || WT('tx_generic');
  }

  function getTxStatusLabel(status) {
    const map = {
      completed: WT('completed'),
      pending: WT('pending'),
      failed: WT('failed'),
      reversed: WT('reversed'),
    };
    return map[status] || WT('status_unknown');
  }

  function applyDir(root) {
    const dir = detectLang() === 'fa' ? 'rtl' : 'ltr';
    if (root) root.setAttribute('dir', dir);
    const page = document.getElementById('wallet-full-page');
    if (page) page.setAttribute('dir', dir);
    const card = document.getElementById('wallet-preview-card');
    if (card) card.setAttribute('dir', dir);
  }

  // =============================================
  // Profile Card Rendering
  // =============================================
  function renderProfileCard(data) {
    const card = document.getElementById('wallet-preview-card');
    if (!card) return;
    applyDir(card);

    const tier = data.tier || { current: 'Bronze', next: 'Silver', progress: 0, remaining: 1000 };
    const balance = data.balance || 0;
    applyTierVars(card, tier.current);

    const progressPct = tier.progress != null ? Number(tier.progress).toFixed(0) : '0';
    const progressText = tier.next
      ? `${progressPct}% ${WT('progress_to')} ${displayTier(tier.next)}`
      : WT('max_tier');

    card.classList.remove('skeleton-loading');
    card.innerHTML = `
      <div class="wallet-watermark"><img src="${getTokenLogo()}" alt=""></div>
      <button class="wallet-info-btn" onclick="event.stopPropagation(); WalletApp.showTokenInfo()" aria-label="${esc(WT('wallet_title'))}">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
      </button>
      <div class="wallet-preview-top">
        <div class="wallet-preview-logo"><img src="${getTokenLogo()}" alt="AB Token"></div>
        <div class="wallet-preview-info">
          <div class="wallet-preview-title">
            ${esc(WT('ab_token_wallet'))}
            <span class="tier-badge">${esc(displayTier(tier.current))}</span>
          </div>
          <div class="wallet-preview-subtitle">${esc(WT('wallet_subtitle'))}</div>
        </div>
      </div>
      <div class="wallet-preview-balance">
        <div class="balance-label">${esc(WT('current_balance'))}</div>
        <div class="balance-value">${formatNumber(balance)} <span class="balance-ticker">AB</span></div>
      </div>
      <div class="wallet-preview-progress">
        <div class="progress-info">
          <span>${esc(progressText)}</span>
          <span class="progress-pct">${progressPct}%</span>
        </div>
        <div class="wallet-progress-bar">
          <div class="wallet-progress-fill" style="width: 0%"></div>
        </div>
      </div>
      <button class="wallet-open-btn" onclick="event.stopPropagation(); WalletApp.openWallet()">
        ${esc(WT('open_wallet'))}
        ${ICONS.arrowRight}
      </button>
    `;

    // Animate progress bar
    requestAnimationFrame(() => {
      const fill = card.querySelector('.wallet-progress-fill');
      if (fill) fill.style.width = `${tier.progress || 0}%`;
    });
  }

  // PHASE 2 (TIER FRESHNESS): targeted DOM sync of every tier visual — badge
  // texts, tier CSS vars (colors/borders/glows via the wallet.css --w-tier-*
  // bridge), progress bars/ring/labels — WITHOUT a full page re-render. Used
  // by refreshWalletBalance() and claimDaily() so a tier change is visible
  // immediately on BOTH surfaces (Profile preview card + open Wallet page).
  // Selectors mirror renderProfileCard and buildWalletHTML; every query is
  // null-guarded because either surface may not be in the DOM at call time
  // (e.g., tier sync while the wallet page is closed).
  function _syncTierVisuals(tier) {
    if (!tier || !tier.current) return;
    const tierName = displayTier(tier.current);
    const progressPct = tier.progress != null ? Number(tier.progress).toFixed(0) : '0';
    const progressText = tier.next
      ? `${progressPct}% ${WT('progress_to')} ${displayTier(tier.next)}`
      : WT('max_tier');

    // ── Profile preview card (#wallet-preview-card) ──
    const card = document.getElementById('wallet-preview-card');
    if (card) {
      applyTierVars(card, tier.current);
      const badge = card.querySelector('.tier-badge');
      if (badge) badge.textContent = tierName;
      const progressLabel = card.querySelector('.progress-info span');
      if (progressLabel) progressLabel.textContent = progressText;
      const progressPctEl = card.querySelector('.progress-pct');
      if (progressPctEl) progressPctEl.textContent = `${progressPct}%`;
      const fill = card.querySelector('.wallet-progress-fill');
      if (fill) fill.style.width = `${tier.progress || 0}%`;
    }

    // ── Wallet full page (#wallet-full-page) ──
    const page = document.getElementById('wallet-full-page');
    if (page) {
      applyTierVars(page, tier.current);
      // Header chip is "<span><span class='tier-dot'></span> NAME</span>" —
      // update the text node that follows the dot (the dot itself is CSS-only).
      const dot = page.querySelector('.wallet-page-header-text .tier-dot');
      if (dot && dot.nextSibling) dot.nextSibling.textContent = ` ${tierName}`;
      const heroBadge = page.querySelector('.hero-tier-badge');
      if (heroBadge) heroBadge.textContent = tierName;
      const miniBadge = page.querySelector('.mini-tier-badge');
      if (miniBadge) miniBadge.textContent = tierName;
      // Progress ring (only rendered when tier.next exists)
      const ring = page.querySelector('.tier-progress-ring-fill');
      if (ring) {
        ring.setAttribute('stroke', getTierColor(tier.current));
        const r = parseFloat(ring.getAttribute('r')) || 26;
        const c = 2 * Math.PI * r;
        ring.style.strokeDasharray = c;
        ring.style.strokeDashoffset = c * (1 - (tier.progress || 0) / 100);
      }
      const ringPct = page.querySelector('.ring-pct');
      if (ringPct) ringPct.textContent = `${progressPct}%`;
      if (tier.next) {
        const progressHeader = page.querySelector('.tier-progress-header span');
        if (progressHeader) progressHeader.textContent = `${WT('progress_to')} ${displayTier(tier.next)}`;
        const remaining = page.querySelector('.tier-remaining');
        if (remaining) remaining.textContent = `${formatNumber(tier.remaining)} ${WT('ab_remaining')}`;
      }
      const barFill = page.querySelector('.tier-bar-fill');
      if (barFill) barFill.style.width = `${tier.progress || 0}%`;
      const bannerP = page.querySelector('.wallet-smart-banner p');
      if (bannerP) {
        bannerP.innerHTML = tier.next
          ? `${esc(WT('ab_remaining'))}: <strong>${formatNumber(tier.remaining)} AB</strong>`
          : esc(WT('max_tier'));
      }
    }
  }

  function renderProfileCardSkeleton() {
    const card = document.getElementById('wallet-preview-card');
    if (!card) return;
    applyDir(card);
    card.classList.add('skeleton-loading');
    card.innerHTML = `
      <div class="wallet-watermark"><img src="${getTokenLogo()}" alt=""></div>
      <div class="wallet-preview-top">
        <div class="wallet-preview-logo"><img src="${getTokenLogo()}" alt="AB Token"></div>
        <div class="wallet-preview-info">
          <div class="wallet-preview-title">${esc(WT('ab_token_wallet'))}</div>
          <div class="wallet-preview-subtitle">${esc(WT('wallet_subtitle'))}</div>
        </div>
      </div>
      <div class="wallet-preview-balance">
        <div class="balance-label">${esc(WT('current_balance'))}</div>
        <div class="balance-value skeleton-text" style="width:160px;height:34px;">&nbsp;</div>
      </div>
      <div class="wallet-preview-progress">
        <div class="progress-info">
          <span class="skeleton-text" style="width:55%;">&nbsp;</span>
          <span class="skeleton-text" style="width:34px;">&nbsp;</span>
        </div>
        <div class="wallet-progress-bar">
          <div class="wallet-progress-fill" style="width:0%"></div>
        </div>
      </div>
      <button class="wallet-open-btn" disabled>${esc(WT('open_wallet'))} ${ICONS.arrowRight}</button>
    `;
  }

  // =============================================
  // Full Wallet Page
  // =============================================
  function renderWalletPage(data) {
    const page = document.getElementById('wallet-full-page');
    if (!page) return;
    applyDir(page);

    const tier = data.tier || { current: 'Bronze', next: 'Silver', progress: 0, remaining: 1000 };
    const balance = data.balance || 0;
    const history = data.history || [];
    applyTierVars(page, tier.current);

    page.innerHTML = buildWalletHTML(tier, balance, history);

    // Re-render mission cards into the new grid (the page innerHTML was
    // completely replaced, so any previously rendered cards are gone —
    // updateMissionCards is a global from app.js that rebuilds the
    // #wallet-earn-grid from cached backend mission data)
    if (typeof window.updateMissionCards === 'function') {
      try { window.updateMissionCards(); } catch (_) {}
    }
    // VPN market also needs re-rendering (the grid container was replaced)
    // — but isPremium is not known here; it will be re-rendered by
    // loadWalletData's vpnPromise after fetchClaimStatus resolves.

    // Animate elements (tier progress bar + ring)
    requestAnimationFrame(() => {
      const heroFill = page.querySelector('.tier-bar-fill');
      if (heroFill) heroFill.style.width = `${tier.progress || 0}%`;
      const ring = page.querySelector('.tier-progress-ring-fill');
      if (ring) {
        const r = parseFloat(ring.getAttribute('r')) || 26;
        const c = 2 * Math.PI * r;
        ring.style.strokeDasharray = c;
        ring.style.strokeDashoffset = c * (1 - (tier.progress || 0) / 100);
      }
    });
  }

  function buildWalletHTML(tier, balance, history) {
    const tierColor = getTierColor(tier.current);

    return `
      <!-- Header -->
      <div class="wallet-page-header">
        <button class="wallet-back-btn" onclick="WalletApp.closeWallet()" aria-label="${esc(WT('back_aria'))}">${ICONS.back}</button>
        <div class="wallet-page-header-info">
          <div class="wallet-page-header-logo"><img src="${getTokenLogo()}" alt="AB"></div>
          <div class="wallet-page-header-text">
            <h2>${esc(WT('ab_token_wallet'))}</h2>
            <span><span class="tier-dot"></span> ${esc(displayTier(tier.current))}</span>
          </div>
        </div>
      </div>

      <!-- PHASE 3 FIX: removed brand_quote + token_slogan (decorative, no UX value).
           Token info is available via showTokenInfo() popup if user taps the info icon. -->

      <!-- Hero Balance Card -->
      <div class="wallet-hero-card">
        <div class="hero-watermark"><img src="${getTokenLogo()}" alt=""></div>
        <div class="hero-reflection"></div>
        <div class="wallet-hero-top">
          <div class="wallet-hero-token">
            <div class="wallet-hero-token-img"><img src="${getTokenLogo()}" alt="AB"></div>
            <div class="wallet-hero-token-meta">
              <div class="hero-token-name">AB Token</div>
              <div class="hero-tier-badge">${esc(displayTier(tier.current))}</div>
            </div>
          </div>
          ${tier.next ? `
          <div class="wallet-hero-ring" aria-hidden="true">
            <svg viewBox="0 0 60 60" width="56" height="56">
              <circle cx="30" cy="30" r="26" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="4"/>
              <circle class="tier-progress-ring-fill" cx="30" cy="30" r="26" fill="none" stroke="${tierColor}" stroke-width="4" stroke-linecap="round" transform="rotate(-90 30 30)" style="transition: stroke-dashoffset 1.2s cubic-bezier(0.16,1,0.3,1);"/>
            </svg>
            <span class="ring-pct">${Number(tier.progress || 0).toFixed(0)}%</span>
          </div>` : ''}
        </div>
        <div class="wallet-hero-balance-label">${esc(WT('available_balance'))}</div>
        <div class="wallet-hero-balance-value">${formatNumber(balance)} <span class="hero-ticker">AB</span></div>
        <div class="wallet-hero-divider"></div>
        <div class="wallet-hero-details">
          <div class="wallet-hero-detail-item">
            <div class="detail-label">${esc(WT('member_tier'))}</div>
            <div class="detail-value"><span class="mini-tier-badge">${esc(displayTier(tier.current))}</span></div>
          </div>
          <div class="wallet-hero-detail-item">
            <div class="detail-label">${esc(WT('available_balance'))}</div>
            <div class="detail-value">${formatNumber(balance)} <span class="detail-unit">AB</span></div>
          </div>
          ${tier.next ? `
          <div class="wallet-hero-tier-progress">
            <div class="tier-progress-header">
              <span>${esc(WT('progress_to'))} ${esc(displayTier(tier.next))}</span>
              <span class="tier-remaining">${formatNumber(tier.remaining)} ${esc(WT('ab_remaining'))}</span>
            </div>
            <div class="wallet-hero-tier-bar">
              <div class="tier-bar-fill" style="width: 0%"></div>
            </div>
          </div>` : ''}
        </div>
      </div>

      <!-- Smart Banner -->
      <div class="wallet-smart-banner">
        ${ICONS.sparkles}
        <p>${tier.next
          ? `${esc(WT('ab_remaining'))}: <strong>${formatNumber(tier.remaining)} AB</strong>`
          : esc(WT('max_tier'))}</p>
      </div>

      <!-- Summary Strip -->
      ${buildSummaryStrip()}

      <!-- Quick Actions -->
      <div class="wallet-quick-actions">
        <button class="wallet-action-btn" onclick="WalletApp.scrollToSection('wallet-earn-section')">
          <div class="wallet-action-icon earn-icon">${ICONS.gift}</div>
          <span>${esc(WT('earn'))}</span>
        </button>
        <button class="wallet-action-btn" onclick="WalletApp.scrollToSection('wallet-marketplace-section')">
          <div class="wallet-action-icon rewards-icon">${ICONS.star}</div>
          <span>${esc(WT('rewards'))}</span>
        </button>
        <button class="wallet-action-btn" onclick="WalletApp.scrollToSection('wallet-history-section')">
          <div class="wallet-action-icon history-icon">${ICONS.clock}</div>
          <span>${esc(WT('history'))}</span>
        </button>
      </div>

      <!-- Earn Section -->
      <div class="wallet-section" id="wallet-earn-section">
        <div class="wallet-section-header">
          <h3>${esc(WT('earn_tokens'))}</h3>
          <span class="weekly-reset-countdown" id="weekly-reset-countdown"></span>
        </div>
        <div class="wallet-earn-grid" id="wallet-earn-grid">
          <!-- Compact Daily Check-in card (opens the 7-day streak modal) -->
          <div class="wallet-earn-card daily-checkin" id="daily-checkin-card" onclick="WalletApp.openDailyCheckinModal()">
            <div class="checkin-icon">${ICONS.calendar}</div>
            <div class="checkin-info">
              <div class="checkin-title">${esc(WT('daily_checkin'))}</div>
              <div class="checkin-subtitle">${WT('checkin_subtitle')}</div>
              <div class="checkin-reward" id="daily-reward-amount">—</div>
            </div>
            <div class="checkin-arrow">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
            </div>
          </div>
          <!-- Mission cards are rendered dynamically by updateMissionCards()
               from backend data (mission_id, reward, status, trigger) -->
        </div>
      </div>

      <!-- Reward Market (VPN) -->
      <div class="wallet-section" id="wallet-marketplace-section">
        <div class="wallet-section-header">
          <h3>${esc(WT('rewards_marketplace'))}</h3>
        </div>
        <div id="reward-market-premium-banner" class="reward-market-premium-banner" style="display:none;">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          <span>${WT('premium_only_upgrade')}</span>
        </div>
        <div class="vpn-market-grid" id="vpn-market-grid">
          <!-- VPN plan cards rendered dynamically by WalletApp.renderVpnMarket() -->
        </div>
      </div>

            <!-- Transaction History — PHASE 3 UI: compact (first 5 by default) -->
      <div class="wallet-section" id="wallet-history-section">
        <div class="wallet-section-header">
          <h3>${esc(WT('transaction_history'))}</h3>
          ${history.length > 5 ? `<span class="tx-count-badge">${history.length}</span>` : ''}
        </div>
        <div id="wallet-tx-list" class="wallet-tx-list">
          ${history.length > 0
            ? history.slice(0, 5).map(tx => buildTxItemHTML(tx)).join('')
            : buildEmptyStateHTML()
          }
        </div>
        ${history.length > 5 ? `
          <div class="wallet-load-more-wrap">
            <button class="wallet-load-more-btn" onclick="WalletApp.showFullHistory()">
              ${WT('view_full_history')}
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" style="margin-inline-start:4px;"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
          </div>
        ` : ''}
      </div>
    `;
  }

  function buildSummaryStrip() {
    if (!walletSummary || !walletSummary.stats) return '';
    const s = walletSummary.stats || {};
    return `
      <div class="wallet-summary-strip">
        <div class="summary-item">
          <div class="summary-label">${esc(WT('total_earned_ab'))}</div>
          <div class="summary-value positive">+${formatNumber(s.total_earned || 0)}</div>
        </div>
        <div class="summary-divider"></div>
        <div class="summary-item">
          <div class="summary-label">${esc(WT('total_spent_ab'))}</div>
          <div class="summary-value negative">−${formatNumber(s.total_spent || 0)}</div>
        </div>
        <div class="summary-divider"></div>
        <div class="summary-item">
          <div class="summary-label">${esc(WT('tx_count'))}</div>
          <div class="summary-value neutral">${formatNumber(s.transaction_count || 0)}</div>
        </div>
      </div>
    `;
  }

  function buildEmptyStateHTML() {
    return `
      <div class="wallet-empty-state">
        <div class="empty-orb">
          <div class="empty-orb-glow"></div>
          <img src="${getTokenLogo()}" alt="AB">
        </div>
        <h4>${esc(WT('no_transactions'))}</h4>
        <p class="empty-title">${esc(WT('start_earning'))}</p>
        <p class="empty-sub">${esc(WT('complete_tasks'))}</p>
        <button class="empty-cta" onclick="WalletApp.scrollToSection('wallet-earn-section')">${esc(WT('earn'))}</button>
      </div>
    `;
  }

  // NT-006/007/009/010 fix (UX copy audit): transaction descriptions are
  // written by backend services in English ('Invite reward for user 123',
  // 'Wheel reward: …', 'Extra price alert: …', 'Refund: …', raw type strings
  // via the economy default) and were rendered verbatim in the Persian
  // wallet history. Translation happens at RENDER time so old DB rows and
  // new ones are covered alike; only our own deterministic description
  // shapes are matched — Persian and unknown text passes through untouched.
  // English UI keeps the originals.
  function translateTxDesc(desc) {
    if (!desc) return '';
    if (detectLang() !== 'fa') return desc;
    let m;
    if (desc === 'Daily check-in reward') return 'جایزه چک‌این روزانه';
    if (desc === 'Daily Reward') return 'جایزه روزانه';
    if ((m = desc.match(/^Invite reward for user (\S+)$/))) return 'پاداش دعوت کاربر ' + m[1];
    if ((m = desc.match(/^Wheel reward( \(retry\))?: (.*)$/))) return (m[1] ? 'پاداش گردونه (تلاش مجدد): ' : 'پاداش گردونه: ') + m[2];
    if ((m = desc.match(/^Extra price alert: (.*)$/))) return 'هشدار قیمت اضافه: ' + m[1];
    if ((m = desc.match(/^Purchase: (.*) \((common|rare|epic|legendary|mythic)\)$/))) {
      const rarityFa = { common: 'معمولی', rare: 'کمیاب', epic: 'حماسی', legendary: 'افسانه‌ای', mythic: 'اسطوره‌ای' }[m[2]];
      return 'خرید: ' + m[1] + ' (' + rarityFa + ')';
    }
    if ((m = desc.match(/^Refund: VPN (\d+)GB purchase failed$/))) return 'بازگشت وجه: خرید VPN ' + m[1] + ' گیگابایتی ناموفق بود';
    if ((m = desc.match(/^Refund: VPN (\d+)GB already pending$/))) return 'بازگشت وجه: درخواست VPN ' + m[1] + ' گیگابایتی قبلاً در انتظار بوده است';
    // 'Refund: VPN {n}GB duplicate pending' is the description persisted in
    // pending_refunds when the immediate duplicate refund fails; the retry
    // cron replays it verbatim into the wallet ledger. Map it before the
    // generic Refund fallback so it does not render as mixed-language text.
    if ((m = desc.match(/^Refund: VPN (\d+)GB duplicate pending$/))) return 'بازگشت وجه: درخواست تکراری VPN ' + m[1] + ' گیگابایتی در انتظار بود';
    if ((m = desc.match(/^Refund: Cosmetic purchase failed \(.*\)$/))) return 'بازگشت وجه: خرید ظاهر ناموفق بود';
    if ((m = desc.match(/^Refund: alert creation failed \((.*)\)$/))) return 'بازگشت وجه: ثبت هشدار ناموفق بود (' + m[1] + ')';
    if ((m = desc.match(/^Refund: alert reactivated — concurrent paid request \((.*)\)$/))) return 'بازگشت وجه: هشدار مجدداً فعال شد — درخواست همزمان پرداخت‌شده (' + m[1] + ')';
    if ((m = desc.match(/^Refund retry \((.*)\)$/))) return 'بازگشت وجه — تلاش مجدد (' + m[1] + ')';
    if ((m = desc.match(/^Refund: (.*)$/))) return 'بازگشت وجه: ' + m[1];
    // NT-010: economy default description is the raw reward/debit type string
    // (description || rewardType) — map exactly-known types, never guess.
    if (/^[a-z_]+$/.test(desc)) {
      const known = ['daily_claim','referral_reward','mission_reward','purchase','redeem','airdrop','admin_credit','admin_debit','wheel_reward','bonus_reward','cosmetic_purchase','alert_debit','vpn_purchase','marketplace_refund','campaign_reward','event_reward'];
      if (known.includes(desc)) return getTxLabel(desc);
    }
    return desc;
  }

  function buildTxItemHTML(tx) {
    // FIX 4: guard against null/undefined/NaN — always show clean values
    const amount = Number(tx.amount) || 0;
    const isPositive = amount > 0;
    const type = tx.type || 'unknown';
    const desc = translateTxDesc((tx.description && String(tx.description).trim()) || '');
    const time = tx.created_at ? formatTime(tx.created_at) : '';
    const status = tx.status
      ? `<span class="tx-status status-${esc(tx.status)}">${esc(getTxStatusLabel(tx.status))}</span>`
      : '';
    return `
      <div class="wallet-tx-item">
        <div class="wallet-tx-icon tx-${getTxIcon(type)}">${getTxIconSvg(type)}</div>
        <div class="wallet-tx-info">
          <div class="tx-type">${esc(getTxLabel(type))}</div>
          ${desc ? `<div class="tx-desc">${esc(desc)}</div>` : ''}
          ${status ? `<div class="tx-status-row">${status}</div>` : ''}
        </div>
        <div class="wallet-tx-right">
          <div class="tx-amount ${isPositive ? 'positive' : 'negative'}">${isPositive ? '+' : '−'}${formatNumber(Math.abs(amount))} <span class="tx-unit">AB</span></div>
          ${time ? `<div class="tx-time">${esc(time)}</div>` : ''}
        </div>
      </div>
    `;
  }

  function buildWalletSkeleton() {
    return `
      <div class="wallet-page-header">
        <button class="wallet-back-btn" onclick="WalletApp.closeWallet()" aria-label="${esc(WT('back_aria'))}">${ICONS.back}</button>
        <div class="wallet-page-header-info">
          <div class="wallet-page-header-logo"><img src="${getTokenLogo()}" alt="AB"></div>
          <div class="wallet-page-header-text">
            <h2>${esc(WT('ab_token_wallet'))}</h2>
            <span>${esc(WT('loading_wallet'))}</span>
          </div>
        </div>
      </div>
      <div class="wallet-skeleton">
        <div class="wallet-skeleton-hero">
          <div class="wallet-skeleton-row">
            <div class="sk-circle"></div>
            <div class="sk-stack">
              <div class="sk-line w-30"></div>
              <div class="sk-line w-50"></div>
            </div>
            <div class="sk-circle"></div>
          </div>
          <div class="sk-line w-40 h-sm"></div>
          <div class="sk-line w-80 h-xl"></div>
          <div class="sk-line w-100 h-sm"></div>
          <div class="sk-bar"></div>
        </div>
        <div class="wallet-skeleton-strip">
          <div class="sk-pill"></div>
          <div class="sk-pill"></div>
          <div class="sk-pill"></div>
          <div class="sk-pill"></div>
        </div>
        <div class="wallet-skeleton-card">
          <div class="sk-line w-40"></div>
          <div class="wallet-skeleton-tx">
            <div class="sk-circle sm"></div>
            <div class="sk-stack grow">
              <div class="sk-line w-50"></div>
              <div class="sk-line w-30"></div>
            </div>
            <div class="sk-line w-20"></div>
          </div>
          <div class="wallet-skeleton-tx">
            <div class="sk-circle sm"></div>
            <div class="sk-stack grow">
              <div class="sk-line w-50"></div>
              <div class="sk-line w-30"></div>
            </div>
            <div class="sk-line w-20"></div>
          </div>
          <div class="wallet-skeleton-tx">
            <div class="sk-circle sm"></div>
            <div class="sk-stack grow">
              <div class="sk-line w-50"></div>
              <div class="sk-line w-30"></div>
            </div>
            <div class="sk-line w-20"></div>
          </div>
        </div>
      </div>
    `;
  }

  // =============================================
  // Frontend Tehran Date Helper
  // =============================================
  // ROOT-CAUSE FIX (Daily Claim stuck UI + stale streak on reopen):
  // The backend-only symbol `_getTehranDateString` (defined in
  // src/repositories/wallet.js, which the browser never loads) was called
  // at two sites in this file. That threw ReferenceError inside the claim
  // success path BEFORE invalidateWalletCache() ran — leaving the button
  // stuck on "Claiming…" and a stale pre-claim GET response in the 60s
  // cache, which then rendered Day 1 ticked + Day 2 available on bfcache
  // reopen.
  // This local helper mirrors the backend's Tehran-date logic so the
  // frontend can compute the same 'YYYY-MM-DD' string without relying
  // on a backend-only symbol.
  function _feGetTehranDateString() {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Tehran',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
    } catch (_) {
      return new Date().toISOString().slice(0, 10);
    }
  }

  // Mirrors backend getTehranYesterdayString — computes yesterday's
  // Tehran date as 'YYYY-MM-DD'. Used by streak gap detection to
  // determine whether the streak is still alive (last_claim_date ===
  // yesterday) or broken (gap > 1 day → reset to Day 1).
  function _feGetTehranYesterdayString() {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Tehran',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(Date.now() - 24 * 60 * 60 * 1000));
    } catch (_) {
      return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }
  }

  // =============================================
  // API Calls
  // =============================================
  // ── DASHBOARD SPEED OPTIMIZATION: In-memory cache for wallet responses ──
  // Wallet data changes rarely (only on claim/transaction). Caching eliminates
  // redundant API calls on openWallet/closeWallet, cutting latency from
  // ~250-600ms to ~0-30ms for repeat opens within the TTL window.
  const _walletCache = {
    wallet: null,      // /api/wallet response
    claim: null,       // /api/wallet/claim response
    summary: null,     // /api/wallet/summary response
    walletAt: 0,
    claimAt: 0,
    summaryAt: 0,
  };
  // PHASE 6 FIX: reduced WALLET_CACHE_TTL from 30s to 15s.
  // 30s was too long — after a reward credit (e.g., daily_login on bootstrap),
  // the cached balance could be stale for up to 30s if invalidateWalletCache
  // wasn't called. 15s is a better balance: still eliminates redundant API
  // calls on rapid wallet open/close, but reduces stale window by 50%.
  // The bootstrap wallet_changed flag (Phase 1 fix) + refreshWalletAfterMission
  // (Phase 3 fix) already invalidate cache on explicit reward events — the TTL
  // is just a safety net for cases where no explicit event fires.
  const WALLET_CACHE_TTL = 15;   // seconds — wallet balance/history
  const CLAIM_CACHE_TTL = 60;    // seconds — daily claim status (changes once/day)
  const SUMMARY_CACHE_TTL = 60;  // seconds — aggregate stats

  function invalidateWalletCache() {
    _walletCache.wallet = null;
    _walletCache.claim = null;
    _walletCache.summary = null;
    _walletCache.walletAt = 0;
    _walletCache.claimAt = 0;
    _walletCache.summaryAt = 0;
    // F4/F6 FIX: also invalidate the localStorage wallet_state_cache. Without
    // this, the next loadProfileCard reads a stale localStorage balance and
    // instant-renders it, then jumps when fetchWallet returns fresh data.
    // Mirrors the closeWallet localStorage invalidation.
    try { localStorage.removeItem('wallet_state_cache'); } catch (_) {}
  }

  // FA-15 FIX: inject a non-blocking retry banner at the top of the wallet
  // page when fetchWallet returned null (API failure). The banner tells the
  // user that the wallet couldn't be loaded and provides a tap-to-retry
  // action. Without this, the user sees a Bronze/0-balance fallback and
  // might think their tokens are lost.
  function _injectWalletRetryBanner() {
    const page = document.getElementById('wallet-full-page');
    if (!page) return;
    // Avoid duplicate banners
    const existing = document.getElementById('wallet-retry-banner');
    if (existing) existing.remove();
    const fa = detectLang() === 'fa';
    const banner = document.createElement('div');
    banner.id = 'wallet-retry-banner';
    banner.className = 'wallet-retry-banner';
    banner.innerHTML = `
      <div class="wallet-retry-banner-content">
        <span class="wallet-retry-banner-text">${WT('wallet_load_failed')}</span>
        <button class="wallet-retry-banner-btn" onclick="WalletApp._refreshWalletData()">${WT('retry_btn')}</button>
      </div>
    `;
    // Insert at the top of the wallet page content
    page.insertBefore(banner, page.firstChild);
  }

  async function fetchWallet() {
    // Cache-first: if we have fresh data, return it without a network call
    if (_walletCache.wallet && (Date.now() - _walletCache.walletAt < WALLET_CACHE_TTL * 1000)) {
      return _walletCache.wallet;
    }
    // P0 RACE FIX: capture mutation sequence before API call. If a mutation
    // (claim, purchase) occurs while this GET is in-flight, the seq will have
    // changed when the response arrives — we must NOT overwrite the fresh
    // balance with stale data from the pre-mutation GET.
    const myMutationSeq = _walletMutationSeq;
    try {
      const data = await window.apiFetch('/api/wallet');
      // P0 RACE FIX: reject stale response if a mutation occurred during the GET
      if (myMutationSeq !== _walletMutationSeq) {
        console.warn('[WALLET] fetchWallet: stale response rejected (mutation occurred during GET)');
        return _walletCache.wallet || walletData;
      }
      if (data.status === 'success') {
        // AUTHORITATIVE BALANCE GUARD: if a mutation response (POST) has set
        // an authoritative balance, and this GET's mutation seq is <= the
        // authoritative seq, the GET's balance may be stale (Neon read
        // replica lag). We preserve the authoritative balance but accept
        // the rest of the data (tier, history, etc.).
        if (_authoritativeBalance !== null && myMutationSeq <= _authoritativeBalanceSeq) {
          console.warn('[WALLET] fetchWallet: stale balance rejected (authoritative balance from mutation seq', _authoritativeBalanceSeq, 'overrides GET seq', myMutationSeq, ')');
          // Overwrite balance in the response with authoritative value
          data.balance = _authoritativeBalance;
          // PHASE 2 (TIER FRESHNESS — RC-3 fix): the GET snapshot is stale for
          // balance, so its tier is stale by the same token. Overwrite tier
          // with the authoritative pair value so a fresh balance can never be
          // rendered next to a pre-mutation tier.
          if (_authoritativeTier && _authoritativeTier.current) {
            data.tier = _authoritativeTier;
          }
        } else {
          // GET is fresh enough — clear authoritative guard so future
          // GETs (without intervening mutations) can update normally
          _authoritativeBalance = null;
          _authoritativeTier = null;
        }
        walletData = data;
        _walletCache.wallet = data;
        _walletCache.walletAt = Date.now();
        // P1-6b FIX: store mutation seq at cache write time so closeWallet
        // can detect if a mutation occurred after the cache was written
        _walletCache._mutationSeq = _walletMutationSeq;
        return data;
      }
    } catch (e) {
      console.warn('WalletApp: fetchWallet error', e);
    }
    return null;
  }

  async function fetchClaimStatus() {
    if (_walletCache.claim && (Date.now() - _walletCache.claimAt < CLAIM_CACHE_TTL * 1000)) {
      return _walletCache.claim;
    }
    // P2 FIX: capture mutation seq before API call — reject stale response
    const myMutationSeq = _walletMutationSeq;
    try {
      const data = await window.apiFetch('/api/wallet/claim');
      if (myMutationSeq !== _walletMutationSeq) {
        console.warn('[WALLET] fetchClaimStatus: stale response rejected');
        return _walletCache.claim || claimStatus;
      }
      if (data.status === 'success') {
        claimStatus = data;
        _walletCache.claim = data;
        _walletCache.claimAt = Date.now();
        return data;
      }
    } catch (e) {
      console.warn('WalletApp: fetchClaimStatus error', e);
    }
    return null;
  }

  async function fetchSummary() {
    if (_walletCache.summary && (Date.now() - _walletCache.summaryAt < SUMMARY_CACHE_TTL * 1000)) {
      return _walletCache.summary;
    }
    // P2 FIX: capture mutation seq before API call — reject stale response
    const myMutationSeq = _walletMutationSeq;
    try {
      const data = await window.apiFetch('/api/wallet/summary');
      if (myMutationSeq !== _walletMutationSeq) {
        console.warn('[WALLET] fetchSummary: stale response rejected');
        return _walletCache.summary || walletSummary;
      }
      if (data && data.status === 'success') {
        walletSummary = data;
        _walletCache.summary = data;
        _walletCache.summaryAt = Date.now();
        return data;
      }
    } catch (e) {
      // silent fail — summary is optional
    }
    return null;
  }

  // BE-102 / Task 79: map the known backend claim-error codes to localized
  // messages. Previously only ALREADY_CLAIMED was mapped — RATE_LIMITED (429,
  // 5 claims/60s — reachable by re-tapping the claim button) and DAILY_DISABLED
  // (403 kill-switch) leaked their raw English server messages, and non-JSON
  // failures surfaced the frontend's own 'Network error' literal (now the
  // claimDailyRewardAPI catch returns a code instead of an English string).
  // Unknown codes keep the documented server-message-first fallback.
  function _claimErrorText(result) {
    if (result) {
      if (result.code === 'ALREADY_CLAIMED') return WT('already_claimed');
      if (result.code === 'RATE_LIMITED') return WT('claim_rate_limited');
      if (result.code === 'DAILY_DISABLED') return WT('claim_disabled');
    }
    return (result && result.message) || WT('claim_error');
  }

  async function claimDailyRewardAPI() {
    try {
      const data = await window.apiFetch('/api/wallet/claim', { method: 'POST' });
      return data;
    } catch (e) {
      console.warn('WalletApp: claimDailyRewardAPI error', e);
      try { return JSON.parse(e.message); } catch (_) {}
      // Task 79 (T78-BE-03): non-JSON failure — return a machine-readable code
      // (mapped by _claimErrorText to the localized claim_error), not an
      // English 'Network error' string that would leak into the popup.
      return { status: 'error', code: 'NETWORK_ERROR' };
    }
  }

  async function fetchHistory(offset = 0) {
    try {
      const data = await window.apiFetch(`/api/wallet/history?offset=${offset}&limit=20`);
      if (data.status === 'success') return data;
    } catch (e) {
      console.warn('WalletApp: fetchHistory error', e);
    }
    return null;
  }

  // =============================================
  // Public Actions
  // =============================================
  async function loadProfileCard() {
    const card = document.getElementById('wallet-preview-card');
    if (!card) return;
    applyDir(card);

    // Guest or pending users — show access-denied state, not skeleton
    const uid = window.getUserId?.();
    if (window.isGuestUserId?.(uid) || window.isPendingTelegramUserId?.(uid) || window.UserContext?.isPending?.()) {
      card.classList.remove('skeleton-loading');
      card.innerHTML = `
        <div class="wallet-watermark"><img src="${getTokenLogo()}" alt=""></div>
        <div class="wallet-preview-top">
          <div class="wallet-preview-logo"><img src="${getTokenLogo()}" alt="AB Token"></div>
          <div class="wallet-preview-info">
            <div class="wallet-preview-title">${esc(WT('ab_token_wallet'))}</div>
            <div class="wallet-preview-subtitle">${esc(WT('wallet_subtitle'))}</div>
          </div>
        </div>
        <div class="wallet-preview-balance">
          <div class="balance-label">${esc(WT('current_balance'))}</div>
          <div class="balance-value login-prompt">${esc(WT('login_to_view'))}</div>
        </div>
        <button class="wallet-open-btn" disabled>${esc(WT('open_wallet'))} ${ICONS.arrowRight}</button>
      `;
      return;
    }

    // ROOT CAUSE FIX (wallet P0): Hydrate from localStorage BEFORE fetching.
    // Other dashboard sections (Market, News, Analysis, Calendar) all hydrate
    // from localStorage and render instantly. Wallet was the only section
    // that showed skeleton until the API responded (150-300ms).
    // Now we render from cached wallet data immediately, then refresh in
    // background — matching the perceived speed of other sections.
    try {
      const cachedStr = localStorage.getItem('wallet_state_cache');
      if (cachedStr) {
        const cached = JSON.parse(cachedStr);
        // P1-7 FIX: check TTL — reject expired cache (forces fresh fetch).
        // Old cache format (no _expiresAt) is treated as expired.
        const isExpired = !cached._expiresAt || Date.now() > cached._expiresAt;
        if (cached && cached.data && cached.data.status === 'success' && !isExpired) {
          // Render from cache immediately — no skeleton
          renderProfileCard(cached.data);
        }
      }
    } catch (_) { /* bad cache — fall through to skeleton + fetch */ }

    // If cache didn't render, show skeleton
    if (card.classList.contains('skeleton-loading') || !card.querySelector('.wallet-preview-balance')) {
      renderProfileCardSkeleton();
    }

    const data = await fetchWallet();
    if (data) {
      renderProfileCard(data);
      // Persist to localStorage for instant render on next open
      try {
        const _WALLET_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
        localStorage.setItem('wallet_state_cache', JSON.stringify({
          data, ts: Date.now(), _expiresAt: Date.now() + _WALLET_CACHE_TTL_MS,
        }));
      } catch (_) {}
    } else {
      // API error — show fallback only if no cached data was rendered
      if (!card.querySelector('.wallet-preview-balance')) {
        card.classList.remove('skeleton-loading');
        const fallbackData = { balance: 0, tier: { current: 'Bronze', next: 'Silver', progress: 0, remaining: 1000 } };
        renderProfileCard(fallbackData);
      }
    }
  }

  function openWallet() {
    const page = document.getElementById('wallet-full-page');
    if (!page) return;
    // Guard removed: skeleton-loading on profile card should not block opening
    // the wallet page. The user may click the card before data loads.
    applyDir(page);
    page.innerHTML = buildWalletSkeleton();
    page.classList.add('open');
    document.body.style.overflow = 'hidden';

    // Load wallet data
    loadWalletData();

    // FIX 3: Trigger mission status reload so mission cards render into
    // the fresh #wallet-earn-grid. reloadMissions resets the loaded flag
    // and re-fetches, then calls updateMissionCards() which finds the
    // new #wallet-earn-grid in the re-rendered page.
    if (typeof window.reloadMissions === 'function') {
      window.reloadMissions();
    } else if (typeof window.loadMissionStatus === 'function') {
      window.loadMissionStatus();
    }
  }

  function closeWallet() {
    const page = document.getElementById('wallet-full-page');
    if (!page) return;
    page.classList.remove('open');
    document.body.style.overflow = '';
    // PHASE UX-V2.1 FIX: stop weekly countdown timer to prevent memory leak.
    // Without this, the setInterval continues running after the wallet page
    // is closed, consuming battery/CPU on mobile devices.
    _stopWeeklyCountdown();
    // WALLET/CRON H1 FIX: Previously closeWallet rendered from cached walletData
    // if < 15s old — but a cron reward (referral/mission/wheel retry) could have
    // credited tokens during those 15s, making the cache stale. The mutation seq
    // guard (P1-6b) only catches frontend-initiated mutations — cron runs
    // server-side and CANNOT increment the frontend seq. So if the wallet was
    // open for any time, the cache may be stale. Fix: invalidate the wallet cache
    // on close so the NEXT openWallet/loadProfileCard fetches fresh data from the
    // API. This adds 1 API call on the next open (not on close), ensuring the
    // profile card always shows the current balance.
    if (_walletCache.wallet) {
      _walletCache.wallet = null;
      _walletCache.walletAt = 0;
    }
    // F4/F6 FIX: also invalidate the localStorage wallet_state_cache. The
    // in-memory _walletCache invalidation above is insufficient — on the next
    // loadProfileCard, the stale localStorage balance would be instant-rendered
    // and then overwritten by fetchWallet's fresh response, causing a visible
    // balance jump. Removing localStorage here forces a clean skeleton+fetch
    // on next open (no stale-render, no jump). This complements the canonical
    // invalidation in invalidateWalletCache() (called after mutations).
    try { localStorage.removeItem('wallet_state_cache'); } catch (_) {}
    // Still render the profile card (from walletData if available, or skeleton)
    // so the UI doesn't flash empty while the next fetch is in-flight.
    if (walletData) {
      try { renderProfileCard(walletData); } catch (_) {}
    }
  }

  async function loadWalletData() {
    walletSummary = null;

    // W-STAB-2 FIX: capture a sequence token for this invocation. The .then()
    // callbacks below bail out if `_loadWalletSeq` no longer matches — meaning
    // a newer loadWalletData() call superseded this one. This prevents a stale
    // fetch (e.g. from a rapid wallet close+reopen) from overwriting a fresh
    // render with old data.
    const mySeq = ++_loadWalletSeq;
    const isStale = () => mySeq !== _loadWalletSeq;

    // ROOT CAUSE FIX (wallet P1): Progressive rendering.
    // Previously, Promise.all waited for ALL 3 API calls before rendering
    // anything. The slowest call (usually fetchSummary with its aggregate
    // SQL query) blocked the entire wallet page.
    //
    // Now we fire all 3 in parallel but render each section independently
    // as soon as it resolves:
    //   1. fetchWallet resolves first (often cached) → render full page immediately
    //   2. fetchClaimStatus resolves → update claim button
    //   3. fetchSummary resolves → update summary strip
    //
    // This cuts perceived time-to-content from max(call1,call2,call3)
    // to just call1 (typically 30-50ms from in-memory cache).

    // Fire all 3 in parallel
    const walletPromise = fetchWallet();
    const claimPromise = fetchClaimStatus();
    const summaryPromise = fetchSummary();

    // ROOT CAUSE FIX (VPN Market invisible for regular users):
    // Previously vpnPromise ran in PARALLEL with walletPromise.
    // When vpnPromise resolved FIRST (cached claim status = fast), it
    // populated the VPN grid. Then walletPromise resolved and
    // renderWalletPage() REPLACED the entire innerHTML — wiping the
    // already-populated VPN market. This was a race condition that
    // affected users with cached claim status (all returning users).
    //
    // Fix: chain VPN market rendering AFTER renderWalletPage completes.
    walletPromise.then(walletRes => {
      if (isStale()) return; // W-STAB-2: a newer loadWalletData superseded this one
      if (walletRes) {
        renderWalletPage(walletRes);
        walletData = walletRes;
        _lastKnownBalance = Number(walletRes.balance) || 0;
        // Render VPN market AFTER the page is built (grid exists)
        claimPromise.then(claimRes => {
          if (isStale()) return; // W-STAB-2
          renderVpnMarket(claimRes?.is_premium || false);
        }).catch(() => {
          if (!isStale()) renderVpnMarket(false);
        });
        // Persist to localStorage for instant render on next open
        // P1-7 FIX: Add TTL (10 min) to wallet_state_cache. Previously this
        // cache had no expiry and could serve stale balance for hours if the
        // API failed. Now the cache includes a _expiresAt timestamp and is
        // rejected on read if expired. Old cache format (without _expiresAt)
        // is safely ignored (treated as expired → forces fresh fetch).
        try {
          const _WALLET_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
          localStorage.setItem('wallet_state_cache', JSON.stringify({
            data: walletRes,
            ts: Date.now(),
            _expiresAt: Date.now() + _WALLET_CACHE_TTL_MS,
          }));
        } catch (_) {}
      } else {
        // API error — show fallback
        const fallbackData = {
          balance: 0,
          tier: { current: 'Bronze', next: 'Silver', progress: 0, remaining: 1000 },
          history: [],
        };
        renderWalletPage(fallbackData);
        // FA-15 FIX: show a retry banner when wallet data failed to load.
        // Previously the user saw a Bronze/0-balance wallet with no indication
        // that it was an error state — they might think their tokens are gone.
        // Now we inject a non-blocking retry banner at the top of the wallet
        // page. The banner calls loadWalletData() on tap. Safe no-op if the
        // page element doesn't exist (closed wallet).
        _injectWalletRetryBanner();
        // Still render VPN market even on wallet data failure
        claimPromise.then(claimRes => {
          if (isStale()) return; // W-STAB-2
          renderVpnMarket(claimRes?.is_premium || false);
        }).catch(() => {
          if (!isStale()) renderVpnMarket(false);
        });
      }
    }).catch(() => {
      if (isStale()) return; // W-STAB-2
      const fallbackData = {
        balance: 0,
        tier: { current: 'Bronze', next: 'Silver', progress: 0, remaining: 1000 },
        history: [],
      };
      renderWalletPage(fallbackData);
      // FA-15 FIX: show retry banner on wallet fetch rejection too
      _injectWalletRetryBanner();
      // Still render VPN market on wallet error
      claimPromise.then(claimRes => {
        if (isStale()) return; // W-STAB-2
        renderVpnMarket(claimRes?.is_premium || false);
      }).catch(() => {
        if (!isStale()) renderVpnMarket(false);
      });
    });

    // Update claim button when claim status arrives
    // PHASE UX-V2.1: cache streak state for Daily Check-in modal
    claimPromise.then(claimRes => {
      if (isStale()) return; // W-STAB-2
      if (claimRes) {
        // Cache state for modal + card rendering
        _dailyCheckinState = {
          streak_day: claimRes.streak_day || 0,
          streak_rewards: claimRes.streak_rewards || [1, 3, 6, 10, 18, 30, 50],
          claimed_today: claimRes.claimed_today || false,
          last_claim_date: claimRes.last_claim_date || null,
        };
        // Update the compact card summary
        _updateDailyCheckinCard();
      }
    }).catch(() => {});

    // PHASE UX-V2.1: Start weekly countdown timer
    _startWeeklyCountdown();

    // Update summary strip when summary arrives (optional — buildSummaryStrip
    // handles null walletSummary gracefully)
    summaryPromise.then(summaryRes => {
      if (isStale()) return; // W-STAB-2
      if (summaryRes) {
        walletSummary = summaryRes;
        // Re-render just the summary strip if the page is open
        const summaryStrip = document.querySelector('.wallet-summary-strip');
        if (summaryStrip && walletData) {
          // Only update if the wallet page is already rendered
          const newHtml = buildSummaryStrip(summaryRes.tier || walletData.tier);
          if (newHtml) {
            const temp = document.createElement('div');
            temp.innerHTML = newHtml;
            const newStrip = temp.firstElementChild;
            if (newStrip) summaryStrip.replaceWith(newStrip);
          }
        }
      }
    }).catch(() => {});
  }

  // loadWalletReferralStats removed — referral moved to Referral Center module

  // PHASE UX-V2.1: Old _renderStreakUI removed — 7-day streak now rendered
  // inside the Daily Check-in Modal (see _renderStreakDaysHTML below).
  // PHASE UX-V2.1 FIX: removed dead function updateClaimButton (never called
  // after _dailyCheckinState + _updateDailyCheckinCard replaced it).

  // DAILY CHECK FIX: _isClaiming guard prevents double-click from firing
  // two POST /api/wallet/claim requests. Previously only btn.disabled was used,
  // but it fails when btn is null (modal path) or when rapid clicks bypass the
  // disabled state before JS executes. The flag is independent of the DOM.
  let _isClaiming = false;

  async function claimDaily() {
    // Guard: if a claim is already in-flight, return immediately.
    if (_isClaiming) return;
    _isClaiming = true;

    try {
      // P0-2 FIX: button selector — check BOTH the card button and modal button.
      // Previously only looked for #daily-claim-btn but the modal renders .dcm-claim-btn.
      // If btn is null in the modal path, the claim flow crashes on btn.disabled.
      const btn = document.getElementById('daily-claim-btn')
               || document.querySelector('.dcm-claim-btn');
      // P0-2 FIX: disable immediately + guard against null DOM element
      if (btn) { btn.disabled = true; btn.textContent = WT('claiming'); }

      // P0-1 FIX: increment mutation sequence BEFORE the API call so any in-flight
      // GET requests (fetchWallet / refreshWalletBalance) will reject their stale
      // responses when they resolve after this mutation.
      _walletMutationSeq++;

      const result = await claimDailyRewardAPI();

      if (result.status === 'success') {
        // P1 UI FIX: Mark local state as claimed IMMEDIATELY — before any
        // rendering. Even if rendering throws below, the internal state
        // (_dailyCheckinState, _isClaiming) is already correct so the next
        // wallet open or refresh shows the claimed state.
        _dailyCheckinState = {
          streak_day: result.streak_day || 1,
          streak_rewards: result.streak_rewards || [1, 3, 6, 10, 18, 30, 50],
          claimed_today: true,
          last_claim_date: _feGetTehranDateString(),
        };

        // P0-1 FIX: invalidate wallet cache + update balance immediately from API response
        invalidateWalletCache();
        if (typeof result.newBalance === 'number' && result.newBalance >= 0) {
          // P0-3 FIX: update _lastKnownBalance so VPN modal and other consumers
          // see the fresh balance immediately — not stale pre-claim value.
          _lastKnownBalance = result.newBalance;
          // AUTHORITATIVE BALANCE GUARD: record this balance (and the post-claim
          // tier from the same response) as authoritative so background
          // fetchWallet cannot overwrite them with stale DB data.
          _setAuthoritativeBalance(result.newBalance, result.new_tier || null);
          if (walletData) {
            walletData.balance = result.newBalance;
            // RC-4 FIX: the claim response now carries new_tier. Patch it onto
            // the in-memory walletData BEFORE re-caching, and ONLY re-cache when
            // we actually have a fresh tier — re-caching the pre-claim object
            // (old tier) under a fresh timestamp is exactly the stale-tier bug
            // this fixes. Without a tier, leave the cache invalidated so the
            // next fetchWallet() pulls fresh data from the API.
            if (result.new_tier && result.new_tier.current) {
              walletData.tier = result.new_tier;
              _walletCache.wallet = walletData;
              _walletCache.walletAt = Date.now();
            }
          }
          // DOM-FIX: add .balance-value (Profile preview card) so the claim
          // also updates the Profile tab's balance, not just the Wallet hero.
          const balanceEl = document.querySelector('.balance-value, .wallet-hero-balance-value, .wallet-balance-value, .hero-balance, .wallet-balance-amount, #wallet-balance-amount');
          if (balanceEl) {
            const currentBalance = parseFloat(balanceEl.textContent?.replace(/[^0-9.]/g, '')) || 0;
            if (typeof animateBalanceChange === 'function') {
              animateBalanceChange(balanceEl, currentBalance, result.newBalance);
            } else {
              // Phase 31 Issue 2: span-preserving write (see shared-utils.js).
              setBalanceAmountText(balanceEl, result.newBalance.toLocaleString('en-US'));
            }
          }
          // RC-4 FIX (visual): sync badge/colors/progress on both surfaces right
          // away when the claim crossed a tier boundary (e.g., 999 → 1000+).
          _syncTierVisuals(result.new_tier);
        }

        // PERF FIX: refreshWalletAfterMutation fires _refreshWalletData which
        // calls loadWalletData which does renderWalletPage (full innerHTML rewrite)
        // + 3 API calls. This is unnecessary after a claim — we already have
        // the authoritative balance from the POST response (updated above).
        // The full page refresh would OVERWRITE the streak card we just
        // rendered, causing a visible flash.
        //
        // Instead: just refresh profile card + notification badge (fast,
        // no innerHTML rewrite). The wallet page will get fresh data on
        // next open (invalidateWalletCache already called above).
        if (typeof window.WalletApp?.loadProfileCard === 'function') {
          try { window.WalletApp.loadProfileCard(); } catch (_) {}
        }
        if (typeof updateNotifBadge === 'function') {
          try { updateNotifBadge(); } catch (_) {}
        }

        // P1 UI FIX: Wrap ALL rendering in try/catch. If any rendering
        // function throws, we fall back to refreshing claim status from
        // the server (GET /api/wallet/claim) so the UI recovers to the
        // correct claimed state — instead of staying stuck on "Claiming...".
        try {
          // PHASE UX-V2.1: Update daily check-in card summary
          _updateDailyCheckinCard();

          // PHASE UX-V2.1: If modal is open, re-render streak days to show ✓ on today
          const daysGrid = document.getElementById('dcm-days-grid');
          if (daysGrid) {
            daysGrid.innerHTML = _renderStreakDaysHTML(
              result.streak_day || 1,
              result.streak_rewards || [1, 3, 6, 10, 18, 30, 50],
              true
            );
            // Update reward display + hint
            const rewardDisplay = daysGrid.parentElement.querySelector('.dcm-reward-display');
            if (rewardDisplay) {
              rewardDisplay.innerHTML = `<span class="dcm-claimed"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> ${WT('claimed_label')}</span>`;
            }
            const hintEl = daysGrid.parentElement.querySelector('.dcm-hint');
            if (!hintEl) {
              const hint = document.createElement('div');
              hint.className = 'dcm-hint';
              hint.textContent = WT('come_back_tomorrow_hint');
              daysGrid.parentElement.appendChild(hint);
            }
            // Remove claim button from modal
            const claimBtn = daysGrid.parentElement.querySelector('.dcm-claim-btn');
            if (claimBtn) claimBtn.remove();
          }
        } catch (renderErr) {
          // P1 UI FIX: Rendering failed — but the claim SUCCEEDED on the server.
          // Don't leave the button stuck on "Claiming...". Refresh claim
          // status from the server to show the correct claimed state.
          console.warn('[claimDaily] rendering after success threw — falling back to server refresh:', renderErr?.message || renderErr);
          try {
            // Re-enable button first so it's not stuck
            if (btn) { btn.disabled = false; }
            // Fire-and-forget: fetch fresh claim status to update UI
            fetchClaimStatus().then(freshStatus => {
              if (freshStatus && freshStatus.status === 'success') {
                _dailyCheckinState = {
                  streak_day: freshStatus.streak_day || 1,
                  streak_rewards: freshStatus.streak_rewards || result.streak_rewards || [1, 3, 6, 10, 18, 30, 50],
                  claimed_today: true,
                  last_claim_date: _feGetTehranDateString(),
                };
                _updateDailyCheckinCard();
              }
            }).catch(() => {});
          } catch (_) {}
        }

        // P3-1 FIX: Removed duplicate updateNotifBadge() call. It was already
        // called at line 1474 above (in the same success block). The second
        // call at line 1507 was redundant — apiFetch GET dedup prevented an
        // extra network request, but the function call itself was wasted.
        // Notification badge behavior is unchanged.

        // FA-9 FIX: refresh transaction history after successful daily claim.
        // DAILY CHECK FIX: fire-and-forget (non-blocking) — previously this was
        // `await fetchHistory(0)` which blocked the success popup by 200-500ms.
        // The popup now shows immediately after the POST completes. The history
        // list updates in the background when the GET resolves.
        fetchHistory(0).then(freshHistory => {
          if (freshHistory && freshHistory.transactions && freshHistory.transactions.length > 0) {
            if (walletData) {
              walletData.history = freshHistory.transactions;
            }
            const txList = document.getElementById('wallet-tx-list');
            const walletPage = document.getElementById('wallet-full-page');
            if (txList && walletPage && walletPage.classList.contains('open')) {
              txList.innerHTML = freshHistory.transactions.slice(0, 5).map(tx => buildTxItemHTML(tx)).join('');
            }
          }
        }).catch(() => { /* non-fatal — history will refresh on next wallet open */ });

        // Show success popup — use actual amount from API
        // DAILY CHECK FIX: popup shows immediately now (no longer blocked by fetchHistory)
        const tg = window.getTg?.();
        try { tg?.HapticFeedback?.notificationOccurred?.('success'); } catch (_) {}
        const rewardAmount = result.amount || result.daily_reward || 0;
        tg?.showPopup?.({ title: WT('success'), message: `+${rewardAmount} AB — ${WT('claim_success')}`, buttons: [{ type: 'ok' }] });
      } else {
        // P0-2 FIX: guard against null btn — if the button wasn't found, don't crash
        if (btn) { btn.disabled = false; btn.textContent = WT('claim'); }
        const tg = window.getTg?.();
        try { tg?.HapticFeedback?.notificationOccurred?.('error'); } catch (_) {}
        // BE-102 fix (UX copy audit) + Task 79: map the known backend codes
        // (ALREADY_CLAIMED / RATE_LIMITED / DAILY_DISABLED / NETWORK_ERROR via
        // generic) to friendly localized messages; unknown codes keep the
        // previous behavior (server message, then generic claim_error).
        const claimErrorMsg = _claimErrorText(result);
        tg?.showPopup?.({ title: WT('error'), message: claimErrorMsg, buttons: [{ type: 'ok' }] });
      }
    } finally {
      // DAILY CHECK FIX: always reset the claiming flag so the user can retry
      // after an error or timeout. Without this, a network failure would leave
      // _isClaiming=true forever, permanently locking the claim button.
      _isClaiming = false;
    }
  }

  // PHASE 3 UI: Show full history — expands to show ALL cached transactions
  // and starts pagination for more (Load More)
  function showFullHistory() {
    const list = document.getElementById('wallet-tx-list');
    if (!list || !walletData?.history) return;

    // Render all transactions from the initial wallet data (up to 20 from API)
    list.innerHTML = walletData.history.map(tx => buildTxItemHTML(tx)).join('');

    // Replace the "view full" button with Load More (if more pages exist)
    const btnWrap = document.querySelector('#wallet-history-section .wallet-load-more-wrap');
    if (walletData.history.length >= 20 && btnWrap) {
      btnWrap.innerHTML = `<button class="wallet-load-more-btn" onclick="WalletApp.loadMoreHistory()">${esc(WT('load_more'))}</button>`;
      btnWrap.id = 'wallet-load-more';
    } else if (btnWrap) {
      btnWrap.remove();
    }
  }

  async function loadMoreHistory() {
    if (historyLoading) return;
    historyLoading = true;
    const btn = document.querySelector('#wallet-load-more button');
    if (btn) btn.textContent = WT('loading');

    historyOffset += 20;
    const result = await fetchHistory(historyOffset);

    if (result && result.transactions && result.transactions.length > 0) {
      const list = document.getElementById('wallet-tx-list');
      // Remove empty state if present
      const empty = list?.querySelector('.wallet-empty-state');
      if (empty) empty.remove();

      const html = result.transactions.map(tx => buildTxItemHTML(tx)).join('');
      list?.insertAdjacentHTML('beforeend', html);
    } else {
      // FA-8 FIX: revert offset on empty/error result so next retry starts
      // from the correct position.
      historyOffset -= 20;
    }

    // FA-8 FIX: move the hasMore check OUTSIDE the length > 0 branch.
    // Previously, when the server returned { transactions: [], hasMore: false }
    // (which happens when total is an exact multiple of 20), the Load More
    // button was NOT removed — causing an infinite click loop with no feedback.
    // Now: if hasMore is false (regardless of transactions length), remove
    // the button. If result is null (network error), keep the button for retry.
    if (result && !result.hasMore) {
      const loadMore = document.getElementById('wallet-load-more');
      if (loadMore) loadMore.remove();
    }

    if (btn) btn.textContent = WT('load_more');
    historyLoading = false;
  }

  // copyRefLink and shareRefLink removed — referral moved to Referral Center module

  function scrollToSection(id) {
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /**
   * Show a popup explaining what AB Token is.
   * Called when the user taps the info icon on the wallet card.
   */
  function showTokenInfo() {
    // Remove any existing popup
    const existing = document.getElementById('token-info-popup');
    if (existing) { existing.remove(); return; }

    const popup = document.createElement('div');
    popup.id = 'token-info-popup';
    popup.className = 'token-info-popup';
    popup.setAttribute('dir', detectLang() === 'fa' ? 'rtl' : 'ltr');
    popup.innerHTML = `
      <div class="token-info-popup-overlay" onclick="WalletApp.closeTokenInfo()"></div>
      <div class="token-info-popup-card">
        <div class="token-info-popup-header">
          <div class="token-info-popup-icon">
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
          </div>
          <h3>${esc(WT('token_info_title'))}</h3>
          <button class="token-info-popup-close" onclick="WalletApp.closeTokenInfo()" aria-label="${esc(WT('close_aria'))}">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div class="token-info-popup-body">${esc(WT('token_info_body'))}</div>
      </div>
    `;
    document.body.appendChild(popup);
    requestAnimationFrame(() => popup.classList.add('visible'));
    // Haptic feedback
    try { window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('light'); } catch (_) {}
  }

  function closeTokenInfo() {
    const popup = document.getElementById('token-info-popup');
    if (!popup) return;
    popup.classList.remove('visible');
    setTimeout(() => popup.remove(), 250);
  }

  // ════════════════════════════════════════════════════════════════════
  // PHASE UX-V2.1: Daily Check-in Modal + Weekly Countdown
  // ════════════════════════════════════════════════════════════════════

  // State for daily check-in modal (cached from GET /api/wallet/claim)
  let _dailyCheckinState = null; // { streak_day, streak_rewards, claimed_today, last_claim_date }
  let _weeklyCountdownTimer = null;

  function openDailyCheckinModal() {
    // Remove existing modal
    const existing = document.getElementById('daily-checkin-modal');
    if (existing) { existing.remove(); return; }

    // Use cached state if available, otherwise show loading
    const state = _dailyCheckinState;
    const streakDay = state?.streak_day || 0;
    const streakRewards = state?.streak_rewards || [1, 3, 6, 10, 18, 30, 50];
    const claimedToday = state?.claimed_today || false;

    // Build modal
    const modal = document.createElement('div');
    modal.id = 'daily-checkin-modal';
    modal.className = 'daily-checkin-modal';
    modal.setAttribute('dir', detectLang() === 'fa' ? 'rtl' : 'ltr');
    modal.innerHTML = `
      <div class="dcm-overlay" onclick="WalletApp.closeDailyCheckinModal()"></div>
      <div class="dcm-sheet">
        <div class="dcm-header">
          <h3>${esc(WT('daily_checkin'))}</h3>
          <button class="dcm-close" onclick="WalletApp.closeDailyCheckinModal()" aria-label="${esc(WT('close_aria'))}">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div class="dcm-streak-summary">
          ${streakDay > 0 ? `<span class="dcm-streak-flame"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg> ${WT('streak_label', {n: streakDay})}</span>` : ''}
        </div>
        <div class="dcm-days-grid" id="dcm-days-grid">
          ${_renderStreakDaysHTML(streakDay, streakRewards, claimedToday)}
        </div>
        <div class="dcm-reward-display">
          ${claimedToday
            ? `<span class="dcm-claimed"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> ${WT('claimed_label')}</span>`
            : `<span class="dcm-today-reward">+${streakRewards[Math.max(0, Math.min(6, (streakDay > 0 ? streakDay : 0)))]} AB</span>`
          }
        </div>
        ${claimedToday
          ? `<div class="dcm-hint">${WT('come_back_tomorrow_full')}</div>`
          : `<button class="dcm-claim-btn" onclick="WalletApp.claimDaily()">
              ${esc(WT('claim'))}
            </button>`
        }
      </div>
    `;
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('visible'));
    try { window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('light'); } catch (_) {}
  }

  function closeDailyCheckinModal() {
    const modal = document.getElementById('daily-checkin-modal');
    if (!modal) return;
    modal.classList.remove('visible');
    setTimeout(() => modal.remove(), 250);
  }

  // Render 7-day streak HTML — PHASE 1: explicit rewards + clear statuses
  function _renderStreakDaysHTML(currentStreakDay, streakRewards, claimedToday) {
    const days = (streakRewards && streakRewards.length >= 7) ? streakRewards.slice(0, 7) : [1, 3, 6, 10, 18, 30, 50];
    const fa = detectLang() === 'fa';
    // FIX: when claimedToday=false and streak_day > 0, the user has a
    // streak from previous day(s) but hasn't claimed today yet. The "today"
    // day should be streak_day + 1 (the next day to claim), NOT streak_day
    // (which was already claimed on a previous day).
    // Example: streak_day=1, claimed_today=false → Day 1 is ticked
    // (claimed yesterday), Day 2 is available (today's claim).
    //
    // GAP DETECTION FIX: If last_claim_date is NOT yesterday (Tehran),
    // the streak is broken — the backend will reset to Day 1 on claim.
    // The UI must show Day 1 (not streak_day + 1) to match backend behavior.
    // Without this check, a user who missed ≥1 day sees "Day N+1 available"
    // but receives Day 1 reward — perceived as a "streak reset" bug.
    const _yesterday = _feGetTehranYesterdayString();
    const _lastClaim = _dailyCheckinState?.last_claim_date || null;
    const _streakAlive = claimedToday || (_lastClaim === _yesterday);
    // Day 7 wrap: (streak_day % 7) + 1 — matches backend claimDailyRewardWithStreak
    // Day 7 + yesterday → Day 1 (wrap), Day 6 + yesterday → Day 7, etc.
    const todayDay = _streakAlive
      ? (claimedToday ? currentStreakDay : (currentStreakDay > 0 ? (currentStreakDay % 7) + 1 : 1))
      : 1;
    let html = '';
    for (let i = 0; i < 7; i++) {
      const day = i + 1;
      const reward = days[i] || 0;
      // Day is claimed if it's before today's day, OR if it's today and
      // the user has already claimed today.
      const isClaimed = day < todayDay || (claimedToday && day === currentStreakDay);
      const isToday = day === todayDay;
      const isDay7 = day === 7;

      let stateClass = '';
      let stateLabel = '';
      let stateSvg = '';
      if (isClaimed) {
        stateClass = 'dcm-day-claimed';
        stateLabel = WT('claimed_label');
        stateSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>';
      } else if (isToday && !claimedToday) {
        stateClass = 'dcm-day-today';
        stateLabel = WT('available_label');
        stateSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><circle cx="12" cy="12" r="6"/></svg>';
      } else if (isToday && claimedToday) {
        stateClass = 'dcm-day-claimed';
        stateLabel = WT('claimed_label');
        stateSvg = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>';
      } else {
        stateClass = 'dcm-day-locked';
        stateLabel = WT('locked_label');
        stateSvg = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
      }

      html += `
        <div class="dcm-day ${stateClass} ${isDay7 ? 'dcm-day-7' : ''}" title="${WT('day_label_full', {n: day, reward: reward})}">
          <div class="dcm-day-label">${WT('day_label')} ${day}</div>
          <div class="dcm-day-reward">+${reward} AB</div>
          <div class="dcm-day-state">${stateSvg}<span>${stateLabel}</span></div>
        </div>`;
    }
    return html;
  }

  // Update daily check-in card summary in wallet page
  function _updateDailyCheckinCard() {
    const state = _dailyCheckinState;
    if (!state) return;
    const rewardEl = document.getElementById('daily-reward-amount');
    if (rewardEl) {
      const rewards = state.streak_rewards || [1, 3, 6, 10, 18, 30, 50];
      if (state.claimed_today) {
        // MO-006 fix: localized label (was hardcoded English `Day N/7 · ✓`).
        rewardEl.textContent = `${WT('day_cycle', { n: state.streak_day })} · ✓`;
        rewardEl.style.color = '#22C55E';
      } else {
        // FIX: when claimed_today=false and streak_day > 0, the user has a
        // streak from previous day(s) but hasn't claimed today yet. The card
        // should show the NEXT day to claim (streak_day + 1), not the last
        // claimed day. This matches _renderStreakDaysHTML's todayDay logic.
        // Example: streak_day=1, claimed_today=false → card shows "Day 2/7"
        // (the day they need to claim now), not "Day 1/7" (which was claimed
        // yesterday and is already ticked).
        //
        // GAP DETECTION FIX: If last_claim_date is NOT yesterday (Tehran),
        // the streak is broken — show Day 1 to match backend behavior.
        const _yesterday = _feGetTehranYesterdayString();
        const _lastClaim = state.last_claim_date || null;
        const _streakAlive = _lastClaim === _yesterday;
        // Day 7 wrap: (streak_day % 7) + 1 — matches backend + _renderStreakDaysHTML
        const day = _streakAlive
          ? (state.streak_day > 0 ? (state.streak_day % 7) + 1 : 1)
          : 1;
        const nextReward = rewards[Math.max(0, Math.min(6, day - 1))] || 1;
        // MO-006 fix: localized label (was hardcoded English `Day N/7 · +N AB`).
        rewardEl.textContent = `${WT('day_cycle', { n: day })} · +${nextReward} AB`;
        rewardEl.style.color = '#f5a623';
      }
    }
  }

  // Weekly countdown to Saturday 00:00 Tehran
  function _startWeeklyCountdown() {
    if (_weeklyCountdownTimer) clearInterval(_weeklyCountdownTimer);
    const el = document.getElementById('weekly-reset-countdown');
    if (!el) return;

    function update() {
      // Calculate next Saturday 00:00 Tehran
      const now = new Date();
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Tehran', weekday: 'short',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false,
      });
      const parts = fmt.formatToParts(now);
      const weekday = parts.find(p => p.type === 'weekday')?.value || 'Sat';
      const weekdayMap = { 'Sat': 0, 'Sun': 1, 'Mon': 2, 'Tue': 3, 'Wed': 4, 'Thu': 5, 'Fri': 6 };
      const daysToSaturday = (7 - (weekdayMap[weekday] ?? 0)) % 7;

      // Target: next Saturday 00:00 Tehran = Saturday minus current time in Tehran
      const target = new Date(now);
      target.setDate(target.getDate() + daysToSaturday);
      target.setHours(0, 0, 0, 0);
      if (daysToSaturday === 0) {
        // Today is Saturday — check if already past midnight Tehran
        // If current Tehran time is past midnight, next Saturday is 7 days away
        const tehranHour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
        const tehranMinute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
        if (tehranHour > 0 || tehranMinute > 0) {
          // Already past midnight — next Saturday is 7 days away
          target.setDate(target.getDate() + 7);
        }
      }

      let diff = target.getTime() - now.getTime();
      // F1 FIX: previous code recursively called _startWeeklyCountdown() here
      // when diff <= 0. At Saturday 00:00:00-00:00:59 Tehran, the +7-day
      // branch above is NOT taken (tehranHour=0, tehranMinute=0), so target
      // == now → diff <= 0 → _startWeeklyCountdown() → update() synchronously
      // → same conditions → infinite synchronous recursion → stack overflow
      // → tab freeze for the full 60s window. Replace the recursion with a
      // bounded advance: move target to next Saturday and recompute. The
      // weekly calculation logic above is unchanged.
      if (diff <= 0) {
        target.setDate(target.getDate() + 7);
        diff = target.getTime() - now.getTime();
      }
      // Defensive: if still non-positive after +7d (clock skew), hide to
      // avoid rendering a negative/broken countdown. No recursion.
      if (diff <= 0) {
        el.textContent = '';
        return;
      }

      const days = Math.floor(diff / 86400000);
      const hours = Math.floor((diff % 86400000) / 3600000);
      const mins = Math.floor((diff % 3600000) / 60000);

      if (days > 0) {
        el.textContent = `⟳ ${days}d ${String(hours).padStart(2, '0')}h`;
      } else if (hours > 0) {
        el.textContent = `⟳ ${hours}h ${String(mins).padStart(2, '0')}m`;
      } else {
        el.textContent = `⟳ ${mins}m`;
      }
    }

    update();
    _weeklyCountdownTimer = setInterval(update, 60000); // Update every 1 min
  }

  function _stopWeeklyCountdown() {
    if (_weeklyCountdownTimer) { clearInterval(_weeklyCountdownTimer); _weeklyCountdownTimer = null; }
  }

  // ═══════════════════════════════════════════════════════════════════
  // PHASE 5-7: VPN Reward Market (Premium-only purchase)
  // ═══════════════════════════════════════════════════════════════════

  let _vpnPlansCache = null;
  let _isPremiumUser = false;
  let _lastKnownBalance = 0;
  let _purchaseInFlight = false;

  function _vpnIconSvg(size) {
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>`;
  }

  async function renderVpnMarket(isPremium) {
    // FIX 5: isPremium is used only as fallback — the actual plan states
    // (eligible, purchased, premium_only) come from the backend API response.
    const grid = document.getElementById('vpn-market-grid');
    const banner = document.getElementById('reward-market-premium-banner');
    if (!grid) return;
    if (banner) banner.style.display = 'none';

    // Always fetch fresh plans (server-authoritative, includes eligibility)
    let plansData = null;
    try {
      const resp = await window.apiFetch('/api/rewards/vpn/plans');
      if (resp?.status === 'success' && Array.isArray(resp.plans)) {
        plansData = resp;
      }
    } catch (_) {}
    if (!plansData || plansData.plans.length === 0) {
      grid.innerHTML = `<div class="vpn-market-empty">${WT('coming_soon_label')}</div>`;
      return;
    }

    _vpnPlansCache = plansData.plans;
    const fa = detectLang() === 'fa';

    grid.innerHTML = plansData.plans.map(plan => {
      // FIX 3+9: Server-authoritative states with priority:
      // Purchased > Eligible > Premium Locked > Available
      const isPurchased = plan.purchased === true;
      const isEligible = plan.eligible === true;
      const isPremiumLocked = !isPurchased && !isEligible && plan.premium_only;

      // FIX 8: Duration text from backend catalog
      const durText = plan.duration_days >= 30 ? WT('vpn_month_plan') : WT('vpn_week_plan');

      let cardClass = 'vpn-card';
      let badgeHtml = '';
      let actionHtml = '';

      if (isPurchased) {
        // State C — Purchased (FIX 2+9: subdued, badge, no buy button)
        cardClass += ' vpn-card-purchased';
        badgeHtml = `<span class="vpn-purchased-badge">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>
          ${WT('purchased_label')}
        </span>`;
        if (plan.days_remaining > 0) {
          actionHtml = `<span class="vpn-purchased-days">${WT('days_left', {n: plan.days_remaining})}</span>`;
        }
      } else if (isPremiumLocked) {
        // State B — Premium Locked
        cardClass += ' vpn-card-locked';
        badgeHtml = `<span class="vpn-premium-badge">
          <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 6.91-1.01L12 2z"/></svg>
          PREMIUM
        </span>`;
        actionHtml = `<span class="vpn-locked-badge">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          ${WT('premium_only_short')}
        </span>`;
      } else {
        // State A — Available (also State D — eligible again after cooldown)
        if (plan.premium_only) {
          badgeHtml = `<span class="vpn-premium-badge active">
            <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 6.91-1.01L12 2z"/></svg>
            PREMIUM
          </span>`;
        }
        actionHtml = `<button class="vpn-buy-btn" onclick="WalletApp.purchaseVpn('${plan.id}')">${WT('buy_btn')}</button>`;
      }

      return `
      <div class="${cardClass}" data-plan="${plan.id}">
        ${badgeHtml}
        <div class="vpn-card-icon">${_vpnIconSvg(28)}</div>
        <div class="vpn-card-info">
          <div class="vpn-card-title">VPN ${plan.gb}GB</div>
          <div class="vpn-card-desc">${durText}</div>
        </div>
        <div class="vpn-card-footer">
          <span class="vpn-card-cost">${plan.cost_ab} AB</span>
          ${actionHtml}
        </div>
      </div>`;
    }).join('');
  }

  // FIX 6: Two-step purchase flow — Confirmation Modal → Purchase → Success Modal
  let _confirmModalPlan = null;

  function showVpnConfirmModal(plan) {
    _confirmModalPlan = plan;
    const fa = detectLang() === 'fa';
    const existing = document.getElementById('vpn-confirm-modal');
    if (existing) existing.remove();
    const currentBalance = _lastKnownBalance || 0;
    const costAb = plan.cost_ab || plan.costAb || 0;
    const afterBalance = currentBalance - costAb;
    const dur = plan.duration_fa || plan.duration_en || '';
    const modal = document.createElement('div');
    modal.id = 'vpn-confirm-modal';
    modal.className = 'daily-checkin-modal';
    modal.setAttribute('dir', fa ? 'rtl' : 'ltr');
    modal.innerHTML = `
      <div class="dcm-overlay" onclick="WalletApp.closeVpnConfirmModal()"></div>
      <div class="dcm-sheet vpn-confirm-sheet">
        <div class="dcm-header">
          <h3>${WT('confirm_purchase_title')}</h3>
          <button class="dcm-close" onclick="WalletApp.closeVpnConfirmModal()" aria-label="${esc(WT('close_aria'))}">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          </button>
        </div>
        <div class="vpn-confirm-body">
          <div class="vpn-confirm-icon">${_vpnIconSvg(36)}</div>
          <div class="vpn-confirm-title">VPN ${plan.gb}GB</div>
          ${dur ? `<div class="vpn-confirm-desc">${dur}</div>` : ''}
          <div class="vpn-confirm-row"><span>${WT('price_label')}</span><strong>${costAb} AB</strong></div>
          ${dur ? `<div class="vpn-confirm-row"><span>${WT('duration_label')}</span><strong>${dur}</strong></div>` : ''}
          <div class="vpn-confirm-row"><span>${WT('current_balance_label')}</span><strong>${formatNumber(currentBalance)} AB</strong></div>
          <div class="vpn-confirm-row ${afterBalance < 0 ? 'vpn-insufficient' : ''}"><span>${WT('after_purchase_label')}</span><strong>${formatNumber(Math.max(0, afterBalance))} AB</strong></div>
          ${afterBalance < 0 ? `<div class="vpn-insufficient-warning">${WT('insufficient_balance')}</div>` : ''}
        </div>
        <div class="vpn-confirm-actions">
          <button class="vpn-cancel-btn" onclick="WalletApp.closeVpnConfirmModal()">${WT('cancel_btn')}</button>
          <button class="vpn-confirm-btn ${afterBalance < 0 ? 'disabled' : ''}" ${afterBalance < 0 ? 'disabled' : ''} onclick="WalletApp.executeVpnPurchase('${plan.id}')">${WT('confirm_and_buy')}</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('visible'));
    try { window.Telegram?.WebApp?.HapticFeedback?.impactOccurred('medium'); } catch (_) {}
  }

  function closeVpnConfirmModal() {
    const modal = document.getElementById('vpn-confirm-modal');
    if (!modal) return;
    modal.classList.remove('visible');
    setTimeout(() => modal.remove(), 250);
  }

  async function purchaseVpn(planId) {
    // Step 1: show confirmation modal (NOT the purchase itself)
    const plan = _vpnPlansCache ? _vpnPlansCache.find(p => p.id === planId) : null;
    if (!plan) return;
    showVpnConfirmModal(plan);
  }

  // BE-118 live-path fix (UX copy audit): window.apiFetch throws on ALL
  // non-2xx responses, and the backend returns 422 (INVALID_PLAN /
  // MISSING_PLAN_ID), 403 (PREMIUM_REQUIRED), 429 (PLAN_LIMIT_REACHED),
  // 402 (PAYMENT_FAILED) and 409 (DUPLICATE_PENDING) for VPN purchases —
  // so these errors reach the catch block with the raw JSON body as
  // e.message and the resp?.code branches in executeVpnPurchase could
  // never fire. This shared mapper is called from BOTH paths (parsed thrown
  // body in catch + any hypothetical non-throwing response) so the two can
  // never diverge. Display-layer only: success/payment/plan-limit/duplicate
  // BEHAVIOR is entirely server-side and unchanged.
  function _showVpnPurchaseError(j) {
    if (j && j.code === 'DUPLICATE_PENDING') { showToast(WT('vpn_pending_error')); return; }
    if (j && j.code === 'PAYMENT_FAILED') { showToast(WT('vpn_insufficient_ab', { n: j.required_tokens || '' })); return; }
    if (j && j.code === 'PREMIUM_REQUIRED') { showToast(WT('vpn_premium_required')); return; }
    if (j && j.code === 'INVALID_PLAN') { showToast(WT('vpn_invalid_plan')); return; }
    if (j && j.code === 'PLAN_LIMIT_REACHED') { showToast(WT('vpn_plan_limit', { n: j.days_remaining || '' })); return; }
    // Unknown/missing code: log server detail for support, never show it raw.
    if (j && j.message) console.warn('VPN purchase error:', j.code || 'no-code', j.message);
    showToast(WT('vpn_unknown_error'));
  }

  async function executeVpnPurchase(planId) {
    closeVpnConfirmModal();
    if (_purchaseInFlight) return;
    _purchaseInFlight = true;
    const fa = detectLang() === 'fa';
    // P0-1 FIX: increment mutation sequence before the API call
    _walletMutationSeq++;

    // D UX: disable the buy button on the VPN card IMMEDIATELY so the user
    // gets visual feedback that the purchase is in flight (no infinite
    // loading — the button shows "..." while waiting, re-enabled on error).
    // The card is updated to "purchased" state on success without re-fetch.
    const _buyBtn = document.querySelector(`.vpn-card[data-plan="${planId}"] .vpn-buy-btn`);
    if (_buyBtn) {
      _buyBtn.disabled = true;
      _buyBtn.dataset.originalText = _buyBtn.textContent;
      _buyBtn.textContent = fa ? 'در حال...' : 'Processing...';
    }

    try {
      // FIX 5: Frontend sends ONLY plan_id — price/eligibility are
      // server-side authoritative (backend uses its own catalog price).
      const resp = await window.apiFetch('/api/rewards/vpn/purchase', {
        method: 'POST',
        body: JSON.stringify({ plan_id: planId }),
      });
      if (resp?.status === 'success' && resp.purchase) {
        // D UX: immediately mark this card as "purchased ✓" in the DOM
        // without re-fetching from the server. This gives instant feedback.
        // The next renderVpnMarket() call will show the authoritative
        // state (with days_remaining + next_eligible_at from backend).
        _markVpnCardPurchased(planId);

        showVpnSuccessModal(resp.purchase);
        // PART 10: use the AUTHORITATIVE balance from the server response
        // (not a frontend guess). Falls back to refreshWalletBalance() if
        // the server didn't return new_balance (e.g., idempotent path).
        if (typeof resp.new_balance === 'number') {
          _lastKnownBalance = resp.new_balance;
          // AUTHORITATIVE BALANCE GUARD: protect against stale GET overwriting
          // the post-purchase balance with a pre-purchase DB snapshot. The
          // post-purchase tier (new_tier) travels with the same response.
          _setAuthoritativeBalance(resp.new_balance, resp.new_tier || null);
          // DOM-FIX: target the real balance elements (.balance-value /
          // .wallet-hero-balance-value) — see refreshWalletBalance for the
          // canonical selector list. getElementById('wallet-balance-amount')
          // was a no-op (that id never exists in the DOM).
          const balEl = document.querySelector('.balance-value, .wallet-hero-balance-value, .wallet-balance-value, .hero-balance, .wallet-balance-amount, #wallet-balance-amount');
          // Phase 31 Issue 2: span-preserving write (see shared-utils.js) —
          // a bare textContent assignment destroyed the AB ticker span.
          if (balEl) setBalanceAmountText(balEl, resp.new_balance.toLocaleString('en-US'));
          // FA-6 FIX: keep walletData.balance in sync with the authoritative
          // server response so closeWallet's profile card render (which uses
          // walletData when _walletCache.wallet is fresh) shows the new
          // balance immediately, not the stale pre-purchase value. The tier is
          // patched from the same response so the pair stays coherent.
          if (walletData) {
            walletData.balance = resp.new_balance;
            if (resp.new_tier && resp.new_tier.current) {
              walletData.tier = resp.new_tier;
            }
          }
          // PHASE 2 (TIER FRESHNESS): a large debit can DROP a tier — sync the
          // badge/colors/progress immediately on both surfaces.
          _syncTierVisuals(resp.new_tier);
        }
        // FA-6 FIX: invalidate the wallet cache BEFORE refreshWalletBalance.
        // Without this, _walletCache.wallet retains the OLD balance for up
        // to 15s (WALLET_CACHE_TTL). When the user closes the wallet,
        // closeWallet() (line ~1055) renders the profile card from the
        // stale cached walletData — showing the pre-purchase balance.
        // invalidateWalletCache() nulls all three caches (wallet/claim/summary)
        // so the next fetchWallet() call hits the API and gets fresh data.
        // This mirrors the pattern used by claimDaily() (line 1218) which
        // correctly invalidates cache after a balance mutation.
        // Note: _purchaseInFlight is still set (cleared in finally block below),
        // so no double-purchase race is introduced. The refreshWalletBalance()
        // call below is idempotent and just re-fetches the balance for safety.
        invalidateWalletCache();
        // Always refresh from server as final source of truth
        refreshWalletBalance();
        // FA-21 FIX: refresh notification badge after VPN purchase. The backend
        // creates a high-priority admin-queue notification on purchase
        // (reward_purchases.js:294-324). Without this call, the badge wouldn't
        // update until the next polling cycle. Mirrors the pattern in claimDaily
        // (line 1265) and refreshWalletAfterMission (app.js:5901).
        if (typeof updateNotifBadge === 'function') {
          try { updateNotifBadge(); } catch (_) {}
        }
      } else if (resp?.code) {
        // Non-2xx normally throws (see _showVpnPurchaseError) — this only
        // fires if apiFetch ever returns a coded error without throwing.
        _showVpnPurchaseError(resp);
      } else {
        // 2xx without a recognizable success/coded shape — generic message.
        console.warn('VPN purchase unexpected response:', resp);
        showToast(WT('vpn_unknown_error'));
      }
    } catch (e) {
      // BE-118 live path: apiFetch threw (all VPN purchase errors are
      // non-2xx). Parse the thrown body — it is the backend's
      // {status:'error', code, message} JSON (no `detail` field, so
      // apiFetch's j.detail shortcut leaves the raw body as e.message) —
      // and route through the shared mapper. Non-JSON bodies (network
      // failures, HTML error pages, plain 'HTTP 500') fall back to the
      // connection-error message. Mirrors the BE-102/BE-112 pattern.
      let j = null;
      try { j = JSON.parse(e && e.message); } catch (_) {}
      if (j && typeof j === 'object') {
        _showVpnPurchaseError(j);
      } else {
        console.warn('WalletApp: VPN purchase error', e);
        showToast(WT('vpn_connection_error'));
      }
    } finally {
      _purchaseInFlight = false;
      // D UX: re-enable the buy button on error (only if it was not
      // already marked as purchased by the success path).
      // On success, the button is replaced by a "purchased" badge —
      // _buyBtn no longer exists in the DOM, so this is a no-op.
      const _btn = document.querySelector(`.vpn-card[data-plan="${planId}"] .vpn-buy-btn`);
      if (_btn && _btn.dataset.originalText) {
        _btn.disabled = false;
        _btn.textContent = _btn.dataset.originalText;
        delete _btn.dataset.originalText;
      }
    }
  }

  // D UX: immediately mark a VPN card as "purchased ✓" in the DOM without
  // re-fetching from the server. This replaces the buy button with a
  // purchased badge and updates the in-memory _vpnPlansCache for consistency.
  // The next renderVpnMarket() call will show the authoritative state with
  // accurate days_remaining + next_eligible_at from the backend.
  function _markVpnCardPurchased(planId) {
    const card = document.querySelector(`.vpn-card[data-plan="${planId}"]`);
    if (!card) return;
    card.classList.add('vpn-card-purchased');
    const buyBtn = card.querySelector('.vpn-buy-btn');
    if (buyBtn) {
      const badge = document.createElement('span');
      badge.className = 'vpn-purchased-badge';
      badge.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg> ${WT('purchased_label')}`;
      buyBtn.replaceWith(badge);
    }
    // Update in-memory cache for consistency (so reloadMissions / re-renders match)
    if (_vpnPlansCache) {
      const idx = _vpnPlansCache.findIndex(p => p.id === planId);
      if (idx >= 0) {
        _vpnPlansCache[idx].purchased = true;
        _vpnPlansCache[idx].eligible = false;
      }
    }
  }

  function showVpnSuccessModal(purchase) {
    const fa = detectLang() === 'fa';
    const existing = document.getElementById('vpn-success-modal');
    if (existing) existing.remove();

    const modal = document.createElement('div');
    modal.id = 'vpn-success-modal';
    modal.className = 'daily-checkin-modal';
    modal.setAttribute('dir', fa ? 'rtl' : 'ltr');
    modal.innerHTML = `
      <div class="dcm-overlay" onclick="WalletApp.closeVpnSuccessModal()"></div>
      <div class="dcm-sheet vpn-success-sheet">
        <div class="vpn-success-icon">
          <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="#22C55E" stroke-width="2.5">
            <circle cx="12" cy="12" r="10"/>
            <polyline points="8 12 11 15 16 9" stroke-width="3"/>
          </svg>
        </div>
        <div class="vpn-success-title">${WT('vpn_success_title')}</div>
        <div class="vpn-success-product">
          <div class="vpn-success-product-icon">${_vpnIconSvg(24)}</div>
          <div>
            <div class="vpn-success-product-name">VPN ${purchase.vpn_gb}GB</div>
            <div class="vpn-success-product-cost">${purchase.cost_ab} AB ${WT('paid_label')}</div>
          </div>
        </div>
        <div class="vpn-success-tracking">
          <span class="tracking-label">${WT('tracking_id_label')}</span>
          <span class="tracking-value">${purchase.tracking_id || 'VPN-' + String(purchase.id).padStart(8, '0')}</span>
        </div>
        <div class="vpn-success-note">${WT('vpn_success_note')}</div>
        <button class="vpn-success-close-btn" onclick="WalletApp.closeVpnSuccessModal()">${WT('got_it_btn')}</button>
      </div>
    `;
    document.body.appendChild(modal);
    requestAnimationFrame(() => modal.classList.add('visible'));
    try { window.Telegram?.WebApp?.HapticFeedback?.notificationOccurred('success'); } catch (_) {}
  }

  function closeVpnSuccessModal() {
    const modal = document.getElementById('vpn-success-modal');
    if (!modal) return;
    modal.classList.remove('visible');
    setTimeout(() => modal.remove(), 250);
  }

  async function refreshWalletBalance() {
    // P0 RACE FIX: capture mutation sequence before API call
    const myMutationSeq = _walletMutationSeq;
    try {
      const resp = await window.apiFetch('/api/wallet/balance');
      // P0 RACE FIX: reject stale response if a mutation occurred during the GET
      if (myMutationSeq !== _walletMutationSeq) {
        console.warn('[WALLET] refreshWalletBalance: stale response rejected');
        return;
      }
      if (resp?.status === 'success') {
        _lastKnownBalance = Number(resp.balance) || 0;
        // DOM-FIX: target the ACTUAL rendered balance elements. The previous
        // getElementById('wallet-balance-amount') was a no-op — that id never
        // existed in the DOM, so the polled/foreground balance was fetched
        // (fresh via queryDbDirect) but never displayed. The real elements are
        // .balance-value (Profile preview card) and .wallet-hero-balance-value
        // (Wallet hero). Legacy selectors are retained for compatibility.
        const el = document.querySelector('.balance-value, .wallet-hero-balance-value, .wallet-balance-value, .hero-balance, .wallet-balance-amount, #wallet-balance-amount');
        // Phase 31 Issue 2: span-preserving write — el.textContent = <number>
        // destroyed the sibling <span class="balance-ticker">AB</span> /
        // <span class="hero-ticker">AB</span> on every poll-driven refresh.
        if (el) setBalanceAmountText(el, Number(resp.balance).toLocaleString('en-US'));
        // PHASE 2 (TIER FRESHNESS — RC-2 fix): /api/wallet/balance now returns
        // the tier computed from the SAME balance value above. Sync badge,
        // tier color vars, progress AND the in-memory/localStorage caches so
        // this lightweight path (foreground return, bfcache, Profile revisit)
        // can no longer leave a new balance rendered next to an old tier.
        if (resp.tier && resp.tier.current) {
          if (walletData) {
            walletData.balance = Number(resp.balance) || 0;
            walletData.tier = resp.tier;
          }
          if (_walletCache.wallet) {
            _walletCache.wallet.balance = Number(resp.balance) || 0;
            _walletCache.wallet.tier = resp.tier;
          }
          try {
            const raw = localStorage.getItem('wallet_state_cache');
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed && parsed.data) {
                parsed.data.balance = Number(resp.balance) || 0;
                parsed.data.tier = resp.tier;
                localStorage.setItem('wallet_state_cache', JSON.stringify(parsed));
              }
            }
          } catch (_) { /* bad/unavailable cache — ignore */ }
          _syncTierVisuals(resp.tier);
        }
      }
    } catch (_) {}
  }

  return {
    loadProfileCard,
    openWallet,
    closeWallet,
    refresh: loadWalletData,
    openDailyCheckinModal,
    renderVpnMarket,
    purchaseVpn,
    executeVpnPurchase,
    closeVpnConfirmModal,
    closeVpnSuccessModal,
    refreshWalletBalance,
    // W-STAB-1 FIX: previously mapped to claimDailyRewardAPI (bare API call)
    // which gave NO UI feedback. The Daily Check-in modal's Claim button calls
    // WalletApp.claimDaily() (wallet.js:1398). With the old mapping, clicking
    // Claim sent the API request but skipped button-disable, cache invalidate,
    // balance animate, streak re-render, and success popup — so users clicked
    // again and got ALREADY_CLAIMED. Now map to the local claimDaily() function
    // (wallet.js:1172) which wraps claimDailyRewardAPI with full UI feedback.
    claimDaily: claimDaily,
    closeDailyCheckinModal,
    scrollToSection,
    _invalidateCache: invalidateWalletCache,
    // P0-1 FIX: expose mutation seq incrementer for external callers
    // (app.js refreshWalletAfterMutation, referral.js wheel spin, cosmetics.js purchase)
    _incrementMutationSeq: () => { _walletMutationSeq++; },
    // AUTHORITATIVE BALANCE GUARD: expose for external mutation callers
    // (app.js refreshWalletAfterMutation for mission/wheel/referral rewards)
    _setAuthoritativeBalance,
    _refreshWalletData: loadWalletData,
    _updateDailyCheckinCard,
    _startWeeklyCountdown,
    _stopWeeklyCountdown,
    showTokenInfo,
    closeTokenInfo,
  };
})();

// Expose globally
window.WalletApp = WalletApp;

// Expose globally
window.WalletApp = WalletApp;
