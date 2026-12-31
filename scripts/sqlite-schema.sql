-- scripts/sqlite-schema.sql
-- AmirBTC Batch 4D-D Recovery & Retention Hardened SQLite Schema (1.5.0-batch4d-d-recovery-retention, checksum: ad0816d913d33470)
-- 60 Tables | 125 Explicit Indexes | 18 Triggers | Baseline Seed Data

-- ============================================================================
-- 1. TABLES (60)
-- ============================================================================
CREATE TABLE IF NOT EXISTS _immutable_guard (
  id INTEGER PRIMARY KEY DEFAULT 1,
  ledger_immutable INTEGER NOT NULL DEFAULT 0,
  balance_direct_write_forbidden INTEGER NOT NULL DEFAULT 0,
  ledger_trigger_depth INTEGER NOT NULL DEFAULT 0,
  CHECK (id = 1),
  CHECK (ledger_immutable = 0),
  CHECK (balance_direct_write_forbidden = 0),
  CHECK (ledger_trigger_depth >= 0)
);

CREATE TABLE IF NOT EXISTS _system_secrets (
  key_name TEXT PRIMARY KEY,
  secret_val TEXT NOT NULL,
  previous_secret_val TEXT,
  key_version INTEGER NOT NULL DEFAULT 1,
  previous_expires_at INTEGER,
  description TEXT,
  rotated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS _s2s_nonces (
  nonce TEXT PRIMARY KEY,
  "action" TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS _schema_migrations (
  version TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'applied',
  applied_at INTEGER NOT NULL DEFAULT (unixepoch()),
  rolled_back_at INTEGER
);

CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  lang TEXT DEFAULT 'fa',
  channel_joined INTEGER DEFAULT 0,
  channel_verified_at INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  last_active_at INTEGER,
  bot_joined_at INTEGER,
  mini_app_opened_at INTEGER,
  is_premium INTEGER DEFAULT 0,
  beta_popup_seen INTEGER NOT NULL DEFAULT 0,
  created_by_update_id INTEGER
);

CREATE TABLE IF NOT EXISTS ad_campaigns (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (type IN ('channel_join','popup','message')),
  CHECK (status IN ('draft','active','paused','archived'))
);

CREATE TABLE IF NOT EXISTS ad_channels (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  channel_username TEXT NOT NULL,
  channel_title TEXT NOT NULL,
  join_url TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS ad_messages (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body_text TEXT NOT NULL,
  button_label TEXT NOT NULL DEFAULT '',
  button_url TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  destinations TEXT NOT NULL DEFAULT 'both',
  target_audience TEXT NOT NULL DEFAULT 'all',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_processed_at INTEGER,
  broadcast_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (destinations IN ('mini_app','telegram','both')),
  CHECK (target_audience IN ('free','premium','all'))
);

CREATE TABLE IF NOT EXISTS ad_popups (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body_text TEXT NOT NULL,
  button_label TEXT NOT NULL DEFAULT '',
  button_url TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  cooldown_seconds INTEGER NOT NULL DEFAULT 86400,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'admin',
  permissions TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS alert_config (
  alert_type TEXT PRIMARY KEY,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  free_per_day INTEGER NOT NULL DEFAULT 3,
  cost_per_extra INTEGER NOT NULL DEFAULT 5,
  premium_free_per_day INTEGER NOT NULL DEFAULT 10,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS alert_quota (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  alert_type TEXT NOT NULL DEFAULT 'price_alert',
  used_count INTEGER NOT NULL DEFAULT 0,
  quota_date TEXT NOT NULL DEFAULT (date('now')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (user_id, alert_type, quota_date)
);

CREATE TABLE IF NOT EXISTS analyses (
  id TEXT PRIMARY KEY,
  coin TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT '1d',
  image TEXT DEFAULT '',
  text TEXT NOT NULL,
  title TEXT DEFAULT '',
  support_level TEXT DEFAULT '',
  current_price TEXT DEFAULT '',
  resistance_level TEXT DEFAULT '',
  views_count INTEGER NOT NULL DEFAULT 0,
  featured INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT 'crypto',
  author TEXT NOT NULL DEFAULT '',
  author_id TEXT DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS app_content (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  sections TEXT NOT NULL DEFAULT '[]',
  title_en TEXT,
  sections_en TEXT NOT NULL DEFAULT '[]',
  version TEXT DEFAULT '1.0.0',
  updated_at INTEGER DEFAULT (unixepoch()),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS calendar_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  event_title TEXT DEFAULT '',
  event_country TEXT DEFAULT '',
  event_timestamp INTEGER,
  lead_minutes INTEGER NOT NULL DEFAULT 60,
  fired_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (user_id, event_key)
);

CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  start_date INTEGER,
  end_date INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  priority INTEGER NOT NULL DEFAULT 0,
  applies_to_wheel INTEGER NOT NULL DEFAULT 0,
  applies_to_referral INTEGER NOT NULL DEFAULT 0,
  applies_to_mission INTEGER NOT NULL DEFAULT 0,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS claimed_referral_pairs (
  pair_hash TEXT PRIMARY KEY,
  claim_type TEXT NOT NULL DEFAULT 'pair',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS daily_checkin_streaks (
  user_id TEXT PRIMARY KEY,
  streak_day INTEGER NOT NULL DEFAULT 0,
  last_claim_date TEXT NOT NULL DEFAULT '1970-01-01',
  cycle_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS deleted_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL UNIQUE,
  previous_inviter_id TEXT,
  deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  cooldown_until INTEGER NOT NULL DEFAULT (unixepoch() + 1296000)
);

CREATE TABLE IF NOT EXISTS exchange_campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exchange_name TEXT NOT NULL,
  required_volume REAL NOT NULL DEFAULT 0,
  reward_level TEXT NOT NULL DEFAULT 'VIP',
  lifetime INTEGER NOT NULL DEFAULT 1,
  starts_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ends_at INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  referral_code TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (reward_level IN ('FREE', 'VIP', 'PREMIUM', 'ELITE'))
);

CREATE TABLE IF NOT EXISTS membership_admins (
  id TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL UNIQUE,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  role TEXT NOT NULL DEFAULT 'ADMIN',
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS membership_audit_logs (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  admin_username TEXT,
  target_telegram_id TEXT,
  request_id TEXT,
  "action" TEXT NOT NULL,
  level_before TEXT,
  level_after TEXT,
  status_before TEXT,
  status_after TEXT,
  detail TEXT,
  ip TEXT,
  requirement_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS membership_requests (
  id TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL,
  exchange_name TEXT NOT NULL,
  exchange_uid TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  note TEXT,
  admin_note TEXT,
  submitted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  reviewed_at INTEGER,
  reviewed_by TEXT,
  campaign_id TEXT,
  verification_status TEXT NOT NULL DEFAULT 'NONE',
  verification_data TEXT,
  verified_at INTEGER,
  rules_version INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  CHECK (verification_status IN ('NONE', 'PENDING', 'VERIFIED', 'FAILED', 'EXPIRED'))
);

CREATE TABLE IF NOT EXISTS membership_requirements (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE,
  label TEXT NOT NULL,
  exchange_name TEXT NOT NULL,
  exchange_register_url TEXT NOT NULL,
  uid_label TEXT NOT NULL,
  referral_code TEXT,
  requires_first_trade INTEGER NOT NULL DEFAULT 0,
  required_volume REAL NOT NULL DEFAULT 0,
  reward_level TEXT NOT NULL DEFAULT 'PREMIUM',
  grace_period_days INTEGER NOT NULL DEFAULT 14,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  effective_at INTEGER,
  expires_at INTEGER,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (reward_level IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')),
  CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED'))
);

CREATE TABLE IF NOT EXISTS membership_rule_acceptances (
  id TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL,
  rules_version INTEGER NOT NULL,
  request_id TEXT,
  accepted_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ip TEXT,
  user_agent TEXT,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS membership_rules (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL,
  body_markdown TEXT NOT NULL,
  summary TEXT,
  title_en TEXT,
  body_markdown_en TEXT,
  summary_en TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  effective_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  created_by TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED'))
);

CREATE TABLE IF NOT EXISTS membership_users (
  id TEXT PRIMARY KEY,
  telegram_id TEXT NOT NULL UNIQUE,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  membership_level TEXT NOT NULL DEFAULT 'FREE',
  membership_status TEXT NOT NULL DEFAULT 'INACTIVE',
  membership_source TEXT NOT NULL DEFAULT 'MANUAL',
  approved_by TEXT,
  approved_at INTEGER,
  expire_at INTEGER,
  premium_badge_enabled INTEGER NOT NULL DEFAULT 1,
  referral_code TEXT,
  referral_verified_at INTEGER,
  profile_meta TEXT,
  welcome_shown INTEGER NOT NULL DEFAULT 0,
  current_requirement_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (membership_level IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')),
  CHECK (membership_status IN ('INACTIVE', 'PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED', 'EXPIRED')),
  CHECK (membership_source IN ('MANUAL', 'EXCHANGE', 'GIVEAWAY', 'SUBSCRIPTION', 'PARTNER'))
);

CREATE TABLE IF NOT EXISTS mission_progress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  progress_count INTEGER NOT NULL DEFAULT 0,
  target_count INTEGER NOT NULL DEFAULT 1,
  completed INTEGER NOT NULL DEFAULT 0,
  rewarded INTEGER NOT NULL DEFAULT 0,
  daily_date TEXT NOT NULL DEFAULT (date('now')),
  week_start TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (user_id, mission_id, daily_date)
);

CREATE TABLE IF NOT EXISTS mission_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mission_id TEXT NOT NULL UNIQUE,
  mission_name TEXT NOT NULL,
  reward_library_id INTEGER,
  token_amount INTEGER NOT NULL DEFAULT 0,
  bonus_spins INTEGER NOT NULL DEFAULT 0,
  campaign_id TEXT,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS news_articles (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  title_en TEXT,
  source TEXT,
  category TEXT DEFAULT 'crypto',
  summary TEXT,
  sentiment TEXT DEFAULT 'neutral',
  impact TEXT DEFAULT 'low',
  impact_reason TEXT,
  coins TEXT,
  provider TEXT,
  analyzed_at INTEGER DEFAULT (unixepoch()),
  created_at INTEGER DEFAULT (unixepoch()),
  pub_date INTEGER
);

CREATE TABLE IF NOT EXISTS notification_broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'announcement',
  priority TEXT NOT NULL DEFAULT 'medium',
  channel TEXT NOT NULL DEFAULT 'both',
  target_type TEXT NOT NULL DEFAULT 'all',
  target_value TEXT DEFAULT '{}',
  scheduled_at INTEGER,
  sent_at INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  total_sent INTEGER NOT NULL DEFAULT 0,
  total_delivered INTEGER NOT NULL DEFAULT 0,
  total_read INTEGER NOT NULL DEFAULT 0,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_processed_user_id TEXT,
  batch_size INTEGER NOT NULL DEFAULT 5,
  batch_delay_ms INTEGER NOT NULL DEFAULT 500,
  claimed_at INTEGER
);

CREATE TABLE IF NOT EXISTS notification_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'mini_app',
  priority TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at INTEGER,
  payload TEXT DEFAULT '{}',
  error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  processed_at INTEGER,
  telegram_message_id INTEGER,
  claimed_at INTEGER,
  claim_token TEXT,
  UNIQUE (notification_id, user_id)
);

CREATE TABLE IF NOT EXISTS notification_settings (
  user_id TEXT PRIMARY KEY,
  analysis INTEGER NOT NULL DEFAULT 1,
  calendar INTEGER NOT NULL DEFAULT 0,
  price_alert INTEGER NOT NULL DEFAULT 0,
  market INTEGER NOT NULL DEFAULT 0,
  news INTEGER NOT NULL DEFAULT 0,
  referral INTEGER NOT NULL DEFAULT 0,
  reward INTEGER NOT NULL DEFAULT 0,
  ticket INTEGER NOT NULL DEFAULT 0,
  system INTEGER NOT NULL DEFAULT 0,
  marketing INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ch_referral TEXT NOT NULL DEFAULT 'mini_app',
  ch_wallet TEXT NOT NULL DEFAULT 'both',
  ch_price_alert TEXT NOT NULL DEFAULT 'both',
  ch_analysis TEXT NOT NULL DEFAULT 'both',
  ch_breaking_news TEXT NOT NULL DEFAULT 'both',
  ch_announcements TEXT NOT NULL DEFAULT 'mini_app',
  ch_promotions TEXT NOT NULL DEFAULT 'none',
  ch_challenges TEXT NOT NULL DEFAULT 'mini_app',
  ch_tickets TEXT NOT NULL DEFAULT 'both',
  ch_calendar TEXT NOT NULL DEFAULT 'both',
  ch_news TEXT NOT NULL DEFAULT 'both',
  ch_market TEXT NOT NULL DEFAULT 'both',
  ch_wheel TEXT NOT NULL DEFAULT 'mini_app',
  ch_mission TEXT NOT NULL DEFAULT 'both',
  ch_security TEXT NOT NULL DEFAULT 'both',
  ch_system TEXT NOT NULL DEFAULT 'mini_app'
);

CREATE TABLE IF NOT EXISTS notification_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  "key" TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL DEFAULT 'system',
  title_fa TEXT,
  title_en TEXT,
  body_fa TEXT,
  body_en TEXT,
  icon TEXT,
  action_url TEXT,
  priority TEXT NOT NULL DEFAULT 'medium',
  channel TEXT NOT NULL DEFAULT 'mini_app',
  variables TEXT DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  metadata TEXT,
  read_status INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  deleted_at INTEGER,
  priority TEXT NOT NULL DEFAULT 'medium',
  category TEXT NOT NULL DEFAULT 'system',
  channel TEXT NOT NULL DEFAULT 'mini_app',
  status TEXT NOT NULL DEFAULT 'delivered',
  archived INTEGER NOT NULL DEFAULT 0,
  action_url TEXT,
  icon TEXT,
  read_at INTEGER,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS pending_refunds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  refund_ref_id TEXT NOT NULL,
  original_ref_id TEXT,
  source TEXT NOT NULL DEFAULT 'alert',
  description TEXT,
  metadata TEXT DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_retry_at INTEGER,
  claim_token TEXT,
  claimed_at INTEGER,
  next_retry_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS price_alerts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  price REAL NOT NULL,
  direction TEXT NOT NULL DEFAULT 'above',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  triggered_at INTEGER,
  last_price REAL,
  last_checked_at INTEGER,
  last_trigger_price REAL,
  trigger_ref TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS profile_cosmetics (
  id TEXT PRIMARY KEY,
  cosmetic_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  rarity TEXT NOT NULL DEFAULT 'common',
  type TEXT NOT NULL DEFAULT 'aura',
  token_cost INTEGER NOT NULL DEFAULT 100,
  premium_required INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  preview_url TEXT,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (rarity IN ('common', 'rare', 'epic', 'legendary', 'mythic')),
  CHECK (type IN ('aura', 'frame', 'background', 'badge_overlay', 'effect'))
);

CREATE TABLE IF NOT EXISTS promo_campaign_registrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id TEXT NOT NULL,
  telegram_id TEXT NOT NULL,
  registered_at INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (campaign_id, telegram_id)
);

CREATE TABLE IF NOT EXISTS promo_campaigns (
  id TEXT PRIMARY KEY,
  title_fa TEXT NOT NULL,
  title_en TEXT NOT NULL,
  summary_fa TEXT,
  summary_en TEXT,
  body_fa TEXT NOT NULL DEFAULT '',
  body_en TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  registration_url TEXT,
  starts_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ends_at INTEGER,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (status IN ('DRAFT', 'PUBLISHED', 'STOPPED', 'DELETED'))
);

CREATE TABLE IF NOT EXISTS referral_reward_tiers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invite_count INTEGER NOT NULL UNIQUE,
  reward_library_id INTEGER,
  token_amount INTEGER NOT NULL DEFAULT 0,
  bonus_spins INTEGER NOT NULL DEFAULT 0,
  campaign_id TEXT,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  inviter_id TEXT NOT NULL,
  invitee_id TEXT NOT NULL UNIQUE,
  channel_verified INTEGER NOT NULL DEFAULT 0,
  rewarded INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  status TEXT NOT NULL DEFAULT 'active',
  metadata TEXT DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  source TEXT NOT NULL DEFAULT 'direct',
  campaign_id TEXT
);

CREATE TABLE IF NOT EXISTS reward_emergency_controls (
  id INTEGER PRIMARY KEY DEFAULT 1,
  disable_wheel INTEGER NOT NULL DEFAULT 0,
  disable_referral_rewards INTEGER NOT NULL DEFAULT 0,
  disable_mission_rewards INTEGER NOT NULL DEFAULT 0,
  disable_campaigns INTEGER NOT NULL DEFAULT 0,
  disable_reward_engine INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (id = 1)
);

CREATE TABLE IF NOT EXISTS reward_library (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  reward_type TEXT NOT NULL DEFAULT 'token',
  amount INTEGER NOT NULL DEFAULT 0,
  icon TEXT,
  image_url TEXT,
  description TEXT,
  category TEXT DEFAULT 'general',
  is_active INTEGER NOT NULL DEFAULT 1,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS reward_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  reward_type TEXT NOT NULL DEFAULT 'vpn',
  plan_id TEXT,
  plan_name TEXT,
  vpn_gb INTEGER,
  cost_ab INTEGER NOT NULL,
  duration_days INTEGER NOT NULL DEFAULT 7,
  status TEXT NOT NULL DEFAULT 'pending',
  tracking_id TEXT,
  tx_ref_id TEXT,
  vpn_link TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  fulfilled_at INTEGER,
  fulfilled_by TEXT,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS ticket_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  sender_id TEXT,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  idempotency_key TEXT
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS token_balances (
  user_id TEXT PRIMARY KEY,
  balance INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  last_tx_id INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (balance >= 0),
  CHECK ((seq = 0 AND balance = 0 AND last_tx_id = 0) OR (seq > 0 AND last_tx_id > 0))
);

CREATE TABLE IF NOT EXISTS token_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  tx_type TEXT NOT NULL,
  description TEXT,
  ref_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  status TEXT NOT NULL DEFAULT 'completed',
  source TEXT NOT NULL DEFAULT 'system',
  metadata TEXT DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (amount != 0),
  CHECK (status IN ('pending', 'completed', 'failed', 'cancelled'))
);

CREATE TABLE IF NOT EXISTS token_transactions_archive (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  original_tx_id INTEGER NOT NULL UNIQUE,
  account_tombstone_id TEXT NOT NULL,
  amount INTEGER NOT NULL,
  tx_type TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'system',
  status TEXT NOT NULL DEFAULT 'completed',
  description TEXT,
  ref_id TEXT,
  metadata TEXT DEFAULT '{}',
  original_created_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS user_cosmetic_ownership (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  cosmetic_id TEXT NOT NULL,
  tokens_spent INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 0,
  purchased_at INTEGER NOT NULL DEFAULT (unixepoch()),
  activated_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS watchlist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS wheel_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  daily_spin_enabled INTEGER NOT NULL DEFAULT 1,
  referral_spin_enabled INTEGER NOT NULL DEFAULT 0,
  mission_spin_enabled INTEGER NOT NULL DEFAULT 0,
  premium_spin_enabled INTEGER NOT NULL DEFAULT 1,
  campaign_spin_enabled INTEGER NOT NULL DEFAULT 1,
  maintenance_mode INTEGER NOT NULL DEFAULT 0,
  segment_count INTEGER NOT NULL DEFAULT 8,
  version TEXT NOT NULL DEFAULT '1.0.0',
  theme TEXT NOT NULL DEFAULT 'default',
  max_spins_per_user INTEGER NOT NULL DEFAULT 3,
  cooldown_seconds INTEGER NOT NULL DEFAULT 0,
  max_reward_per_day INTEGER NOT NULL DEFAULT 1000,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (id = 1)
);

CREATE TABLE IF NOT EXISTS wheel_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  spin_id INTEGER,
  reward_type TEXT NOT NULL,
  reward_amount INTEGER NOT NULL DEFAULT 0,
  reward_label TEXT,
  spin_type TEXT NOT NULL DEFAULT 'daily',
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS wheel_rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reward_type TEXT NOT NULL,
  reward_amount INTEGER NOT NULL DEFAULT 0,
  reward_label TEXT,
  weight INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  campaign_id TEXT,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS wheel_spins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  spin_type TEXT NOT NULL DEFAULT 'daily',
  source TEXT NOT NULL DEFAULT 'daily_free',
  status TEXT NOT NULL DEFAULT 'available',
  campaign_id TEXT,
  metadata TEXT DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER,
  used_at INTEGER,
  spin_date TEXT NOT NULL DEFAULT (date('now'))
);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id INTEGER PRIMARY KEY,
  update_type TEXT NOT NULL DEFAULT 'message',
  user_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  claim_token TEXT,
  claimed_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS admin_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT 'all',
  target_value TEXT,
  message_type TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS rewards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  prize_type TEXT,
  prize_value TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  claimed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK (status IN ('pending', 'approved', 'rejected', 'delivered', 'claimed'))
);

-- ============================================================================
-- 2. EXPLICIT INDEXES (125)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_s2s_nonces_expires ON _s2s_nonces (expires_at);
CREATE INDEX IF NOT EXISTS idx_users_last_active ON users (last_active_at);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at);
CREATE INDEX IF NOT EXISTS idx_users_channel_joined ON users (channel_joined) WHERE channel_joined = 1;
CREATE INDEX IF NOT EXISTS idx_admins_telegram_id ON admins (telegram_id);
CREATE INDEX IF NOT EXISTS idx_admins_active ON admins (active);
CREATE UNIQUE INDEX IF NOT EXISTS uq_alert_quota_user_type_date ON alert_quota (user_id, alert_type, quota_date);
CREATE INDEX IF NOT EXISTS idx_alert_quota_user_date ON alert_quota (user_id, alert_type, quota_date);
CREATE INDEX IF NOT EXISTS idx_analyses_created_at ON analyses (created_at);
CREATE INDEX IF NOT EXISTS idx_analyses_featured ON analyses (featured) WHERE featured = 1;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cal_reminders_user_event ON calendar_reminders (user_id, event_key);
CREATE INDEX IF NOT EXISTS idx_cal_reminders_user ON calendar_reminders (user_id);
CREATE INDEX IF NOT EXISTS idx_cal_reminders_pending ON calendar_reminders (event_timestamp) WHERE fired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns (status, priority);
CREATE UNIQUE INDEX IF NOT EXISTS idx_deleted_users_telegram_id_uniq ON deleted_users (telegram_id);
CREATE INDEX IF NOT EXISTS idx_ec_exchange ON exchange_campaigns (exchange_name);
CREATE INDEX IF NOT EXISTS idx_ec_active ON exchange_campaigns (active);
CREATE INDEX IF NOT EXISTS idx_ec_refcode ON exchange_campaigns (referral_code);
CREATE INDEX IF NOT EXISTS idx_promo_campaigns_list ON promo_campaigns (starts_at) WHERE status IN ('PUBLISHED', 'STOPPED');
CREATE INDEX IF NOT EXISTS idx_ma_tgid ON membership_admins (telegram_id);
CREATE INDEX IF NOT EXISTS idx_ma_role ON membership_admins (role);
CREATE INDEX IF NOT EXISTS idx_mal_admin ON membership_audit_logs (admin_id);
CREATE INDEX IF NOT EXISTS idx_mal_target ON membership_audit_logs (target_telegram_id);
CREATE INDEX IF NOT EXISTS idx_mal_action ON membership_audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_mal_created ON membership_audit_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_mal_requirement ON membership_audit_logs (requirement_id) WHERE requirement_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mr_tgid ON membership_requests (telegram_id);
CREATE INDEX IF NOT EXISTS idx_mr_uid ON membership_requests (exchange_uid);
CREATE INDEX IF NOT EXISTS idx_mr_status ON membership_requests (status);
CREATE INDEX IF NOT EXISTS idx_mr_submitted ON membership_requests (submitted_at);
CREATE INDEX IF NOT EXISTS idx_mr_campaign ON membership_requests (campaign_id);
CREATE INDEX IF NOT EXISTS idx_mr_vstatus ON membership_requests (verification_status);
CREATE INDEX IF NOT EXISTS idx_mr_rules_version ON membership_requests (rules_version) WHERE rules_version IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_req_active ON membership_requirements (status) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_membership_req_status ON membership_requirements (status);
CREATE INDEX IF NOT EXISTS idx_membership_req_exchange ON membership_requirements (exchange_name);
CREATE INDEX IF NOT EXISTS idx_membership_req_version ON membership_requirements (version);
CREATE UNIQUE INDEX IF NOT EXISTS uq_acceptance_user_version ON membership_rule_acceptances (telegram_id, rules_version);
CREATE INDEX IF NOT EXISTS idx_acceptance_telegram_id ON membership_rule_acceptances (telegram_id);
CREATE INDEX IF NOT EXISTS idx_acceptance_rules_version ON membership_rule_acceptances (rules_version);
CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_rules_active ON membership_rules (status) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_membership_rules_status ON membership_rules (status);
CREATE INDEX IF NOT EXISTS idx_membership_rules_version ON membership_rules (version);
CREATE INDEX IF NOT EXISTS idx_mu_status ON membership_users (membership_status);
CREATE INDEX IF NOT EXISTS idx_mu_level ON membership_users (membership_level);
CREATE INDEX IF NOT EXISTS idx_mu_source ON membership_users (membership_source);
CREATE INDEX IF NOT EXISTS idx_mu_tgid ON membership_users (telegram_id);
CREATE INDEX IF NOT EXISTS idx_mu_refcode ON membership_users (referral_code);
CREATE INDEX IF NOT EXISTS idx_mu_current_req ON membership_users (current_requirement_id) WHERE current_requirement_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_mission_progress_user_mission_day ON mission_progress (user_id, mission_id, daily_date);
CREATE INDEX IF NOT EXISTS idx_mission_progress_user ON mission_progress (user_id, daily_date);
CREATE INDEX IF NOT EXISTS idx_mission_progress_completed ON mission_progress (user_id, completed, daily_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_progress_week ON mission_progress (user_id, mission_id, week_start) WHERE week_start IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mission_progress_week_user ON mission_progress (user_id, week_start) WHERE week_start IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_news_articles_url ON news_articles (url);
CREATE INDEX IF NOT EXISTS idx_news_articles_created ON news_articles (created_at);
CREATE INDEX IF NOT EXISTS idx_news_articles_pub_date ON news_articles (pub_date);
CREATE INDEX IF NOT EXISTS idx_notif_broadcasts_status ON notification_broadcasts (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_notif_broadcasts_stale ON notification_broadcasts (claimed_at) WHERE status = 'sending';
CREATE INDEX IF NOT EXISTS idx_cosmetics_active ON profile_cosmetics (active);
CREATE INDEX IF NOT EXISTS idx_cosmetics_rarity ON profile_cosmetics (rarity);
CREATE INDEX IF NOT EXISTS idx_reward_library_active ON reward_library (is_active, category);
CREATE INDEX IF NOT EXISTS idx_rp_user ON reward_purchases (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rp_status ON reward_purchases (status, created_at);
CREATE INDEX IF NOT EXISTS idx_rp_tracking ON reward_purchases (tracking_id);
CREATE INDEX IF NOT EXISTS idx_rp_user_plan_status ON reward_purchases (user_id, plan_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_rp_pending_plan ON reward_purchases (user_id, reward_type, vpn_gb) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_wheel_rewards_active ON wheel_rewards (is_active, campaign_id);
CREATE INDEX IF NOT EXISTS idx_wheel_spins_user ON wheel_spins (user_id, status);
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_type_status ON ad_campaigns (type, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_referrals_inviter_created ON referrals (inviter_id, created_at);
CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals (status);
CREATE INDEX IF NOT EXISTS idx_referrals_campaign ON referrals (campaign_id);
CREATE INDEX IF NOT EXISTS idx_referrals_invitee ON referrals (invitee_id);
CREATE INDEX IF NOT EXISTS idx_referrals_inviter ON referrals (inviter_id);
CREATE INDEX IF NOT EXISTS idx_token_tx_user_created ON token_transactions (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_token_tx_type ON token_transactions (user_id, tx_type);
CREATE INDEX IF NOT EXISTS idx_token_tx_status ON token_transactions (user_id, status);
CREATE INDEX IF NOT EXISTS idx_token_transactions_user_created ON token_transactions (user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_token_tx_user_type_ref ON token_transactions (user_id, tx_type, ref_id) WHERE ref_id IS NOT NULL AND status = 'completed';
CREATE UNIQUE INDEX IF NOT EXISTS uq_token_tx_ref_id ON token_transactions (ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tt_archive_tombstone ON token_transactions_archive (account_tombstone_id);
CREATE INDEX IF NOT EXISTS idx_tt_archive_type ON token_transactions_archive (tx_type);
CREATE INDEX IF NOT EXISTS idx_tt_archive_archived_at ON token_transactions_archive (archived_at);
CREATE INDEX IF NOT EXISTS idx_claimed_referral_pairs_created ON claimed_referral_pairs (created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_refunds_ref_id ON pending_refunds (refund_ref_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_pending_refunds_status_created ON pending_refunds (status, created_at);
CREATE INDEX IF NOT EXISTS idx_watchlist_items_user_id ON watchlist_items (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pcr_campaign_telegram ON promo_campaign_registrations (campaign_id, telegram_id);
CREATE INDEX IF NOT EXISTS idx_pcr_user ON promo_campaign_registrations (telegram_id);
CREATE INDEX IF NOT EXISTS idx_price_alerts_user_status ON price_alerts (user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_price_alerts_dedup_unique ON price_alerts (user_id, symbol, price, direction) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_price_alerts_status_created ON price_alerts (status, created_at);
CREATE INDEX IF NOT EXISTS idx_price_alerts_status_symbol ON price_alerts (status, symbol);
CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications (user_id) WHERE read_status = 0;
CREATE INDEX IF NOT EXISTS idx_notifications_user_active ON notifications (user_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_notif_category ON notifications (category);
CREATE INDEX IF NOT EXISTS idx_notif_priority ON notifications (priority);
CREATE INDEX IF NOT EXISTS idx_notif_user_unread_active ON notifications (user_id) WHERE read_status = 0 AND deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_queue_dedup ON notification_queue (notification_id, user_id);
CREATE INDEX IF NOT EXISTS idx_notif_queue_pending ON notification_queue (status, priority, next_retry_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_notif_queue_processing ON notification_queue (claimed_at) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_checkin_streaks_last_claim ON daily_checkin_streaks (last_claim_date);
CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON tickets (user_id);
CREATE INDEX IF NOT EXISTS idx_ticket_replies_ticket_id ON ticket_replies (ticket_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ticket_replies_idempotency ON ticket_replies (ticket_id, sender_type, COALESCE(sender_id, ''), idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_referral_tiers_count ON referral_reward_tiers (invite_count, is_enabled);
CREATE INDEX IF NOT EXISTS idx_mission_rewards_enabled ON mission_rewards (is_enabled, sort_order);
CREATE INDEX IF NOT EXISTS idx_ad_channels_active ON ad_channels (is_active, display_order);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_channels_username ON ad_channels (lower(channel_username)) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_ad_popups_active ON ad_popups (is_active, display_order);
CREATE INDEX IF NOT EXISTS idx_ad_messages_active ON ad_messages (is_active, target_audience);
CREATE INDEX IF NOT EXISTS idx_wheel_history_user ON wheel_history (user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cosmetic_ownership_user_cosmetic ON user_cosmetic_ownership (user_id, cosmetic_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cosmetic_active_per_user ON user_cosmetic_ownership (user_id) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_cosmetic_ownership_user ON user_cosmetic_ownership (user_id);
CREATE INDEX IF NOT EXISTS idx_telegram_updates_status_claimed ON telegram_updates (status, claimed_at);
CREATE INDEX IF NOT EXISTS idx_admin_logs_created_at ON admin_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_admin_logs_action ON admin_logs (action);
CREATE INDEX IF NOT EXISTS idx_admin_logs_admin_id ON admin_logs (admin_id);
CREATE INDEX IF NOT EXISTS idx_broadcasts_created_at ON broadcasts (created_at);
CREATE INDEX IF NOT EXISTS idx_broadcasts_status ON broadcasts (status);
CREATE INDEX IF NOT EXISTS idx_rewards_status_created ON rewards (status, created_at);
CREATE INDEX IF NOT EXISTS idx_rewards_user_id ON rewards (user_id);

-- ============================================================================
-- 3. TRIGGERS (18)
-- ============================================================================
CREATE TRIGGER IF NOT EXISTS trg_immutable_guard_no_update
BEFORE UPDATE ON _immutable_guard
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_GUARD_PROTECTED: UPDATE on _immutable_guard is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_immutable_guard_no_delete
BEFORE DELETE ON _immutable_guard
BEGIN
  SELECT RAISE(ABORT, 'IMMUTABLE_GUARD_PROTECTED: DELETE on _immutable_guard is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_token_tx_only_completed
BEFORE INSERT ON token_transactions
WHEN NEW.status != 'completed'
BEGIN
  SELECT RAISE(ABORT, 'LEDGER_SETTLEMENT_REQUIRED: non-completed transactions cannot enter token_transactions');
END;

CREATE TRIGGER IF NOT EXISTS trg_token_tx_after_insert
AFTER INSERT ON token_transactions
WHEN NEW.status = 'completed'
BEGIN
  INSERT INTO token_balances (user_id, balance, seq, last_tx_id, created_at, updated_at)
  SELECT NEW.user_id,
         0,
         (SELECT COUNT(*) - 1 FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed'),
         COALESCE((SELECT MAX(id) FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed' AND id < NEW.id), 0),
         unixepoch(),
         unixepoch()
  WHERE NOT EXISTS (SELECT 1 FROM token_balances WHERE user_id = NEW.user_id);
  UPDATE token_balances
  SET balance = balance + NEW.amount,
      seq = seq + 1,
      last_tx_id = NEW.id,
      updated_at = unixepoch()
  WHERE user_id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_token_tx_no_update
BEFORE UPDATE ON token_transactions
BEGIN
  SELECT RAISE(ABORT, 'ledger_immutable = 0: UPDATE on token_transactions is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_token_tx_no_delete
BEFORE DELETE ON token_transactions
BEGIN
  SELECT RAISE(ABORT, 'ledger_immutable = 0: DELETE on token_transactions is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_token_balances_no_direct_insert
BEFORE INSERT ON token_balances
WHEN NOT (
  NEW.balance = 0
  AND NOT EXISTS (SELECT 1 FROM token_balances WHERE user_id = NEW.user_id)
  AND (SELECT COUNT(*) FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed') = NEW.seq + 1
  AND COALESCE((SELECT SUM(amount) FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed'), 0) != 0
)
BEGIN
  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct INSERT on token_balances is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_token_balances_no_direct_update
BEFORE UPDATE ON token_balances
WHEN NOT (
  NEW.seq = OLD.seq + 1
  AND NEW.balance = COALESCE((SELECT SUM(amount) FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed'), 0)
  AND NEW.seq = (SELECT COUNT(*) FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed')
  AND NEW.last_tx_id = COALESCE((SELECT MAX(id) FROM token_transactions WHERE user_id = NEW.user_id AND status = 'completed'), 0)
)
BEGIN
  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct UPDATE on token_balances is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_token_balances_no_nonzero_delete
BEFORE DELETE ON token_balances
WHEN OLD.balance != 0
  OR COALESCE((SELECT SUM(amount) FROM token_transactions WHERE user_id = OLD.user_id AND status = 'completed'), 0) != 0
  OR NOT EXISTS (SELECT 1 FROM deleted_users WHERE telegram_id = OLD.user_id)
BEGIN
  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct DELETE on token_balances is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_users_updated_at
AFTER UPDATE ON users
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE users SET updated_at = unixepoch() WHERE "telegram_id" = NEW."telegram_id";
END;

CREATE TRIGGER IF NOT EXISTS trg_price_alerts_updated_at
AFTER UPDATE ON price_alerts
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE price_alerts SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_notification_settings_updated_at
AFTER UPDATE ON notification_settings
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE notification_settings SET updated_at = unixepoch() WHERE "user_id" = NEW."user_id";
END;

CREATE TRIGGER IF NOT EXISTS trg_app_content_updated_at
AFTER UPDATE ON app_content
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE app_content SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_tickets_updated_at
AFTER UPDATE ON tickets
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE tickets SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_membership_requirements_updated_at
AFTER UPDATE ON membership_requirements
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE membership_requirements SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_membership_users_updated_at
AFTER UPDATE ON membership_users
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE membership_users SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_membership_requests_updated_at
AFTER UPDATE ON membership_requests
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE membership_requests SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

CREATE TRIGGER IF NOT EXISTS trg_membership_rules_updated_at
AFTER UPDATE ON membership_rules
WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE membership_rules SET updated_at = unixepoch() WHERE "id" = NEW."id";
END;

-- ============================================================================
-- 4. BASELINE SEED DATA
-- ============================================================================
INSERT OR IGNORE INTO _immutable_guard (id, ledger_immutable, balance_direct_write_forbidden, ledger_trigger_depth) VALUES (1, 0, 0, 0);
INSERT OR IGNORE INTO alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day) VALUES ('price_target', 1, 3, 5, 10), ('percent_change', 1, 2, 5, 10);
INSERT OR IGNORE INTO wheel_config (id, is_enabled, daily_spin_enabled, premium_spin_enabled, campaign_spin_enabled, segment_count, version, theme, max_spins_per_user, max_reward_per_day) VALUES (1, 1, 1, 1, 1, 8, '1.0.0', 'default', 3, 1000);
INSERT OR IGNORE INTO reward_emergency_controls (id, disable_wheel, disable_referral_rewards, disable_mission_rewards, disable_campaigns, disable_reward_engine) VALUES (1, 0, 0, 0, 0, 0);
INSERT OR IGNORE INTO membership_requirements (id, version, label, exchange_name, exchange_register_url, uid_label, reward_level, status) VALUES ('req_default_v1', 1, 'VIP Exchange Requirement', 'BingX', 'https://bingx.com', 'UID', 'PREMIUM', 'ACTIVE');
INSERT OR IGNORE INTO membership_rules (id, version, title, body_markdown, summary, title_en, body_markdown_en, summary_en, status, effective_at) VALUES ('rule_default_v1', 1, 'قوانین عضویت VIP', 'رعایت قوانین کانال و ثبت UID معتبر الزامی است.', 'قوانین پایه VIP', 'VIP Membership Rules', 'Valid exchange UID and community compliance required.', 'Core VIP Rules', 'ACTIVE', unixepoch());
INSERT OR IGNORE INTO profile_cosmetics (id, cosmetic_key, title, description, rarity, type, token_cost, premium_required, active) VALUES ('cos_starter_aura', 'starter_neon_aura', 'Neon Trader Aura', 'Default starter aura', 'common', 'aura', 50, 0, 1), ('cos_vip_frame', 'vip_emerald_frame', 'Emerald VIP Frame', 'Exclusive VIP avatar frame', 'epic', 'frame', 250, 1, 1);
INSERT INTO wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active) SELECT 'tokens', 10, '10 AB', 40, 1 WHERE NOT EXISTS (SELECT 1 FROM wheel_rewards);
INSERT INTO wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active) SELECT 'tokens', 25, '25 AB', 30, 1 WHERE (SELECT COUNT(*) FROM wheel_rewards) = 1;
INSERT INTO wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active) SELECT 'tokens', 50, '50 AB', 20, 1 WHERE (SELECT COUNT(*) FROM wheel_rewards) = 2;
INSERT INTO wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active) SELECT 'tokens', 100, '100 AB Jackpot', 10, 1 WHERE (SELECT COUNT(*) FROM wheel_rewards) = 3;
INSERT OR IGNORE INTO notification_templates (key, category, title_fa, title_en, body_fa, body_en, priority, channel, is_active) VALUES ('welcome', 'system', 'خوش آمدید', 'Welcome to AmirBTC', 'به دستیار هوشمند AmirBTC خوش آمدید.', 'Welcome to AmirBTC Assistant.', 'medium', 'mini_app', 1), ('price_alert', 'market', 'هشدار قیمت', 'Price Alert Triggered', 'قیمت به هدف تعیین‌شده رسید.', 'Target price reached.', 'high', 'telegram', 1);
INSERT OR IGNORE INTO referral_reward_tiers (invite_count, token_amount, bonus_spins, is_enabled, sort_order) VALUES (1, 50, 0, 1, 1), (3, 150, 1, 1, 2), (5, 300, 2, 1, 3), (10, 750, 5, 1, 4);
INSERT INTO _schema_migrations (version, name, checksum, status, applied_at, rolled_back_at) VALUES ('1.5.0-batch4d-d-recovery-retention', 'batch4d_d_pending_refunds_recovery', 'ad0816d913d33470', 'applied', unixepoch(), NULL) ON CONFLICT(version) DO UPDATE SET checksum = excluded.checksum, status = 'applied', applied_at = unixepoch(), rolled_back_at = NULL;
