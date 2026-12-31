// tgcloud/lib/migration-runner.js
// Complete SQLite Schema Migration, Trigger Installer, Verification, and Rollback Engine
// for AmirBTC on Telegram Serverless (Phase 1).
//
// Supports an optional `prefix` (e.g. "" for production/main schema or "p1test_" for isolated lab testing).

import { computeSha256Hex } from "./cascades.js";

export const SCHEMA_VERSION = "1.5.0-batch4d-d-recovery-retention";
export const SCHEMA_CHECKSUM = "ad0816d913d33470";

export const INCREMENTAL_COLUMNS = Object.freeze([
  {
    table: "users",
    column: "created_by_update_id",
    typeDef: "INTEGER",
  },
  {
    table: "ticket_replies",
    column: "idempotency_key",
    typeDef: "TEXT",
  },
  {
    table: "pending_refunds",
    column: "claim_token",
    typeDef: "TEXT",
  },
  {
    table: "pending_refunds",
    column: "claimed_at",
    typeDef: "INTEGER",
  },
  {
    table: "pending_refunds",
    column: "next_retry_at",
    typeDef: "INTEGER",
  },
  {
    table: "pending_refunds",
    column: "last_error",
    typeDef: "TEXT",
  },
]);

export const TABLE_DEFINITIONS = Object.freeze([
  {
    "table": "_immutable_guard",
    "sql": "CREATE TABLE _immutable_guard (\n  id INTEGER PRIMARY KEY DEFAULT 1,\n  ledger_immutable INTEGER NOT NULL DEFAULT 0,\n  balance_direct_write_forbidden INTEGER NOT NULL DEFAULT 0,\n  ledger_trigger_depth INTEGER NOT NULL DEFAULT 0,\n  CHECK (id = 1),\n  CHECK (ledger_immutable = 0),\n  CHECK (balance_direct_write_forbidden = 0),\n  CHECK (ledger_trigger_depth >= 0)\n)"
  },
  {
    "table": "_system_secrets",
    "sql": "CREATE TABLE _system_secrets (\n  key_name TEXT PRIMARY KEY,\n  secret_val TEXT NOT NULL,\n  previous_secret_val TEXT,\n  key_version INTEGER NOT NULL DEFAULT 1,\n  previous_expires_at INTEGER,\n  description TEXT,\n  rotated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "_s2s_nonces",
    "sql": "CREATE TABLE _s2s_nonces (\n  nonce TEXT PRIMARY KEY,\n  \"action\" TEXT NOT NULL,\n  expires_at INTEGER NOT NULL,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "_schema_migrations",
    "sql": "CREATE TABLE _schema_migrations (\n  version TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  checksum TEXT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'applied',\n  applied_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  rolled_back_at INTEGER\n)"
  },
  {
    "table": "users",
    "sql": "CREATE TABLE users (\n  telegram_id TEXT PRIMARY KEY,\n  username TEXT,\n  first_name TEXT,\n  last_name TEXT,\n  lang TEXT DEFAULT 'fa',\n  channel_joined INTEGER DEFAULT 0,\n  channel_verified_at INTEGER,\n  created_at INTEGER DEFAULT (unixepoch()),\n  updated_at INTEGER DEFAULT (unixepoch()),\n  last_active_at INTEGER,\n  bot_joined_at INTEGER,\n  mini_app_opened_at INTEGER,\n  is_premium INTEGER DEFAULT 0,\n  beta_popup_seen INTEGER NOT NULL DEFAULT 0,\n  created_by_update_id INTEGER\n)"
  },
  {
    "table": "ad_campaigns",
    "sql": "CREATE TABLE ad_campaigns (\n  id TEXT PRIMARY KEY,\n  type TEXT NOT NULL,\n  title TEXT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'draft',\n  sort_order INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (type IN ('channel_join','popup','message')),\n  CHECK (status IN ('draft','active','paused','archived'))\n)"
  },
  {
    "table": "ad_channels",
    "sql": "CREATE TABLE ad_channels (\n  id TEXT PRIMARY KEY,\n  campaign_id TEXT NOT NULL,\n  channel_username TEXT NOT NULL,\n  channel_title TEXT NOT NULL,\n  join_url TEXT NOT NULL,\n  display_order INTEGER NOT NULL DEFAULT 0,\n  is_active INTEGER NOT NULL DEFAULT 1,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "ad_messages",
    "sql": "CREATE TABLE ad_messages (\n  id TEXT PRIMARY KEY,\n  campaign_id TEXT NOT NULL,\n  title TEXT NOT NULL,\n  body_text TEXT NOT NULL,\n  button_label TEXT NOT NULL DEFAULT '',\n  button_url TEXT NOT NULL DEFAULT '',\n  image_url TEXT NOT NULL DEFAULT '',\n  destinations TEXT NOT NULL DEFAULT 'both',\n  target_audience TEXT NOT NULL DEFAULT 'all',\n  is_active INTEGER NOT NULL DEFAULT 1,\n  last_processed_at INTEGER,\n  broadcast_id TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (destinations IN ('mini_app','telegram','both')),\n  CHECK (target_audience IN ('free','premium','all'))\n)"
  },
  {
    "table": "ad_popups",
    "sql": "CREATE TABLE ad_popups (\n  id TEXT PRIMARY KEY,\n  campaign_id TEXT NOT NULL,\n  title TEXT NOT NULL,\n  body_text TEXT NOT NULL,\n  button_label TEXT NOT NULL DEFAULT '',\n  button_url TEXT NOT NULL DEFAULT '',\n  image_url TEXT NOT NULL DEFAULT '',\n  display_order INTEGER NOT NULL DEFAULT 0,\n  is_active INTEGER NOT NULL DEFAULT 1,\n  cooldown_seconds INTEGER NOT NULL DEFAULT 86400,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "admins",
    "sql": "CREATE TABLE admins (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  telegram_id TEXT NOT NULL UNIQUE,\n  role TEXT NOT NULL DEFAULT 'admin',\n  permissions TEXT NOT NULL DEFAULT '[]',\n  active INTEGER NOT NULL DEFAULT 1,\n  created_by TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "alert_config",
    "sql": "CREATE TABLE alert_config (\n  alert_type TEXT PRIMARY KEY,\n  is_enabled INTEGER NOT NULL DEFAULT 1,\n  free_per_day INTEGER NOT NULL DEFAULT 3,\n  cost_per_extra INTEGER NOT NULL DEFAULT 5,\n  premium_free_per_day INTEGER NOT NULL DEFAULT 10,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "alert_quota",
    "sql": "CREATE TABLE alert_quota (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  alert_type TEXT NOT NULL DEFAULT 'price_alert',\n  used_count INTEGER NOT NULL DEFAULT 0,\n  quota_date TEXT NOT NULL DEFAULT (date('now')),\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  UNIQUE (user_id, alert_type, quota_date)\n)"
  },
  {
    "table": "analyses",
    "sql": "CREATE TABLE analyses (\n  id TEXT PRIMARY KEY,\n  coin TEXT NOT NULL,\n  timeframe TEXT NOT NULL DEFAULT '1d',\n  image TEXT DEFAULT '',\n  text TEXT NOT NULL,\n  title TEXT DEFAULT '',\n  support_level TEXT DEFAULT '',\n  current_price TEXT DEFAULT '',\n  resistance_level TEXT DEFAULT '',\n  views_count INTEGER NOT NULL DEFAULT 0,\n  featured INTEGER NOT NULL DEFAULT 0,\n  category TEXT NOT NULL DEFAULT 'crypto',\n  author TEXT NOT NULL DEFAULT '',\n  author_id TEXT DEFAULT '',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "app_content",
    "sql": "CREATE TABLE app_content (\n  id TEXT PRIMARY KEY,\n  title TEXT NOT NULL,\n  sections TEXT NOT NULL DEFAULT '[]',\n  title_en TEXT,\n  sections_en TEXT NOT NULL DEFAULT '[]',\n  version TEXT DEFAULT '1.0.0',\n  updated_at INTEGER DEFAULT (unixepoch()),\n  updated_by TEXT\n)"
  },
  {
    "table": "calendar_reminders",
    "sql": "CREATE TABLE calendar_reminders (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  event_key TEXT NOT NULL,\n  event_title TEXT DEFAULT '',\n  event_country TEXT DEFAULT '',\n  event_timestamp INTEGER,\n  lead_minutes INTEGER NOT NULL DEFAULT 60,\n  fired_at INTEGER,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  UNIQUE (user_id, event_key)\n)"
  },
  {
    "table": "campaigns",
    "sql": "CREATE TABLE campaigns (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  description TEXT,\n  start_date INTEGER,\n  end_date INTEGER,\n  status TEXT NOT NULL DEFAULT 'active',\n  priority INTEGER NOT NULL DEFAULT 0,\n  applies_to_wheel INTEGER NOT NULL DEFAULT 0,\n  applies_to_referral INTEGER NOT NULL DEFAULT 0,\n  applies_to_mission INTEGER NOT NULL DEFAULT 0,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "claimed_referral_pairs",
    "sql": "CREATE TABLE claimed_referral_pairs (\n  pair_hash TEXT PRIMARY KEY,\n  claim_type TEXT NOT NULL DEFAULT 'pair',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "daily_checkin_streaks",
    "sql": "CREATE TABLE daily_checkin_streaks (\n  user_id TEXT PRIMARY KEY,\n  streak_day INTEGER NOT NULL DEFAULT 0,\n  last_claim_date TEXT NOT NULL DEFAULT '1970-01-01',\n  cycle_count INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "deleted_users",
    "sql": "CREATE TABLE deleted_users (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  telegram_id TEXT NOT NULL UNIQUE,\n  previous_inviter_id TEXT,\n  deleted_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  cooldown_until INTEGER NOT NULL DEFAULT (unixepoch() + 1296000)\n)"
  },
  {
    "table": "exchange_campaigns",
    "sql": "CREATE TABLE exchange_campaigns (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  exchange_name TEXT NOT NULL,\n  required_volume REAL NOT NULL DEFAULT 0,\n  reward_level TEXT NOT NULL DEFAULT 'VIP',\n  lifetime INTEGER NOT NULL DEFAULT 1,\n  starts_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  ends_at INTEGER,\n  active INTEGER NOT NULL DEFAULT 1,\n  referral_code TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (reward_level IN ('FREE', 'VIP', 'PREMIUM', 'ELITE'))\n)"
  },
  {
    "table": "membership_admins",
    "sql": "CREATE TABLE membership_admins (\n  id TEXT PRIMARY KEY,\n  telegram_id TEXT NOT NULL UNIQUE,\n  username TEXT,\n  first_name TEXT,\n  last_name TEXT,\n  role TEXT NOT NULL DEFAULT 'ADMIN',\n  active INTEGER NOT NULL DEFAULT 1,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "membership_audit_logs",
    "sql": "CREATE TABLE membership_audit_logs (\n  id TEXT PRIMARY KEY,\n  admin_id TEXT NOT NULL,\n  admin_username TEXT,\n  target_telegram_id TEXT,\n  request_id TEXT,\n  \"action\" TEXT NOT NULL,\n  level_before TEXT,\n  level_after TEXT,\n  status_before TEXT,\n  status_after TEXT,\n  detail TEXT,\n  ip TEXT,\n  requirement_id TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "membership_requests",
    "sql": "CREATE TABLE membership_requests (\n  id TEXT PRIMARY KEY,\n  telegram_id TEXT NOT NULL,\n  exchange_name TEXT NOT NULL,\n  exchange_uid TEXT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'PENDING',\n  note TEXT,\n  admin_note TEXT,\n  submitted_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  reviewed_at INTEGER,\n  reviewed_by TEXT,\n  campaign_id TEXT,\n  verification_status TEXT NOT NULL DEFAULT 'NONE',\n  verification_data TEXT,\n  verified_at INTEGER,\n  rules_version INTEGER,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),\n  CHECK (verification_status IN ('NONE', 'PENDING', 'VERIFIED', 'FAILED', 'EXPIRED'))\n)"
  },
  {
    "table": "membership_requirements",
    "sql": "CREATE TABLE membership_requirements (\n  id TEXT PRIMARY KEY,\n  version INTEGER NOT NULL UNIQUE,\n  label TEXT NOT NULL,\n  exchange_name TEXT NOT NULL,\n  exchange_register_url TEXT NOT NULL,\n  uid_label TEXT NOT NULL,\n  referral_code TEXT,\n  requires_first_trade INTEGER NOT NULL DEFAULT 0,\n  required_volume REAL NOT NULL DEFAULT 0,\n  reward_level TEXT NOT NULL DEFAULT 'PREMIUM',\n  grace_period_days INTEGER NOT NULL DEFAULT 14,\n  status TEXT NOT NULL DEFAULT 'DRAFT',\n  effective_at INTEGER,\n  expires_at INTEGER,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (reward_level IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')),\n  CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED'))\n)"
  },
  {
    "table": "membership_rule_acceptances",
    "sql": "CREATE TABLE membership_rule_acceptances (\n  id TEXT PRIMARY KEY,\n  telegram_id TEXT NOT NULL,\n  rules_version INTEGER NOT NULL,\n  request_id TEXT,\n  accepted_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  ip TEXT,\n  user_agent TEXT,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "membership_rules",
    "sql": "CREATE TABLE membership_rules (\n  id TEXT PRIMARY KEY,\n  version INTEGER NOT NULL UNIQUE,\n  title TEXT NOT NULL,\n  body_markdown TEXT NOT NULL,\n  summary TEXT,\n  title_en TEXT,\n  body_markdown_en TEXT,\n  summary_en TEXT,\n  status TEXT NOT NULL DEFAULT 'DRAFT',\n  effective_at INTEGER,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  created_by TEXT,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED'))\n)"
  },
  {
    "table": "membership_users",
    "sql": "CREATE TABLE membership_users (\n  id TEXT PRIMARY KEY,\n  telegram_id TEXT NOT NULL UNIQUE,\n  username TEXT,\n  first_name TEXT,\n  last_name TEXT,\n  membership_level TEXT NOT NULL DEFAULT 'FREE',\n  membership_status TEXT NOT NULL DEFAULT 'INACTIVE',\n  membership_source TEXT NOT NULL DEFAULT 'MANUAL',\n  approved_by TEXT,\n  approved_at INTEGER,\n  expire_at INTEGER,\n  premium_badge_enabled INTEGER NOT NULL DEFAULT 1,\n  referral_code TEXT,\n  referral_verified_at INTEGER,\n  profile_meta TEXT,\n  welcome_shown INTEGER NOT NULL DEFAULT 0,\n  current_requirement_id TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (membership_level IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')),\n  CHECK (membership_status IN ('INACTIVE', 'PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED', 'EXPIRED')),\n  CHECK (membership_source IN ('MANUAL', 'EXCHANGE', 'GIVEAWAY', 'SUBSCRIPTION', 'PARTNER'))\n)"
  },
  {
    "table": "mission_progress",
    "sql": "CREATE TABLE mission_progress (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  mission_id TEXT NOT NULL,\n  progress_count INTEGER NOT NULL DEFAULT 0,\n  target_count INTEGER NOT NULL DEFAULT 1,\n  completed INTEGER NOT NULL DEFAULT 0,\n  rewarded INTEGER NOT NULL DEFAULT 0,\n  daily_date TEXT NOT NULL DEFAULT (date('now')),\n  week_start TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  UNIQUE (user_id, mission_id, daily_date)\n)"
  },
  {
    "table": "mission_rewards",
    "sql": "CREATE TABLE mission_rewards (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  mission_id TEXT NOT NULL UNIQUE,\n  mission_name TEXT NOT NULL,\n  reward_library_id INTEGER,\n  token_amount INTEGER NOT NULL DEFAULT 0,\n  bonus_spins INTEGER NOT NULL DEFAULT 0,\n  campaign_id TEXT,\n  is_enabled INTEGER NOT NULL DEFAULT 1,\n  sort_order INTEGER NOT NULL DEFAULT 0,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "news_articles",
    "sql": "CREATE TABLE news_articles (\n  id TEXT PRIMARY KEY,\n  url TEXT NOT NULL UNIQUE,\n  title TEXT NOT NULL,\n  title_en TEXT,\n  source TEXT,\n  category TEXT DEFAULT 'crypto',\n  summary TEXT,\n  sentiment TEXT DEFAULT 'neutral',\n  impact TEXT DEFAULT 'low',\n  impact_reason TEXT,\n  coins TEXT,\n  provider TEXT,\n  analyzed_at INTEGER DEFAULT (unixepoch()),\n  created_at INTEGER DEFAULT (unixepoch()),\n  pub_date INTEGER\n)"
  },
  {
    "table": "notification_broadcasts",
    "sql": "CREATE TABLE notification_broadcasts (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  admin_id TEXT NOT NULL,\n  title TEXT NOT NULL,\n  message TEXT NOT NULL,\n  category TEXT NOT NULL DEFAULT 'announcement',\n  priority TEXT NOT NULL DEFAULT 'medium',\n  channel TEXT NOT NULL DEFAULT 'both',\n  target_type TEXT NOT NULL DEFAULT 'all',\n  target_value TEXT DEFAULT '{}',\n  scheduled_at INTEGER,\n  sent_at INTEGER,\n  status TEXT NOT NULL DEFAULT 'pending',\n  total_sent INTEGER NOT NULL DEFAULT 0,\n  total_delivered INTEGER NOT NULL DEFAULT 0,\n  total_read INTEGER NOT NULL DEFAULT 0,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  last_processed_user_id TEXT,\n  batch_size INTEGER NOT NULL DEFAULT 5,\n  batch_delay_ms INTEGER NOT NULL DEFAULT 500,\n  claimed_at INTEGER\n)"
  },
  {
    "table": "notification_queue",
    "sql": "CREATE TABLE notification_queue (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  notification_id TEXT NOT NULL,\n  user_id TEXT NOT NULL,\n  channel TEXT NOT NULL DEFAULT 'mini_app',\n  priority TEXT NOT NULL DEFAULT 'medium',\n  status TEXT NOT NULL DEFAULT 'pending',\n  attempts INTEGER NOT NULL DEFAULT 0,\n  max_attempts INTEGER NOT NULL DEFAULT 3,\n  next_retry_at INTEGER,\n  payload TEXT DEFAULT '{}',\n  error TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  processed_at INTEGER,\n  telegram_message_id INTEGER,\n  claimed_at INTEGER,\n  claim_token TEXT,\n  UNIQUE (notification_id, user_id)\n)"
  },
  {
    "table": "notification_settings",
    "sql": "CREATE TABLE notification_settings (\n  user_id TEXT PRIMARY KEY,\n  analysis INTEGER NOT NULL DEFAULT 1,\n  calendar INTEGER NOT NULL DEFAULT 0,\n  price_alert INTEGER NOT NULL DEFAULT 0,\n  market INTEGER NOT NULL DEFAULT 0,\n  news INTEGER NOT NULL DEFAULT 0,\n  referral INTEGER NOT NULL DEFAULT 0,\n  reward INTEGER NOT NULL DEFAULT 0,\n  ticket INTEGER NOT NULL DEFAULT 0,\n  system INTEGER NOT NULL DEFAULT 0,\n  marketing INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  ch_referral TEXT NOT NULL DEFAULT 'mini_app',\n  ch_wallet TEXT NOT NULL DEFAULT 'both',\n  ch_price_alert TEXT NOT NULL DEFAULT 'both',\n  ch_analysis TEXT NOT NULL DEFAULT 'both',\n  ch_breaking_news TEXT NOT NULL DEFAULT 'both',\n  ch_announcements TEXT NOT NULL DEFAULT 'mini_app',\n  ch_promotions TEXT NOT NULL DEFAULT 'none',\n  ch_challenges TEXT NOT NULL DEFAULT 'mini_app',\n  ch_tickets TEXT NOT NULL DEFAULT 'both',\n  ch_calendar TEXT NOT NULL DEFAULT 'both',\n  ch_news TEXT NOT NULL DEFAULT 'both',\n  ch_market TEXT NOT NULL DEFAULT 'both',\n  ch_wheel TEXT NOT NULL DEFAULT 'mini_app',\n  ch_mission TEXT NOT NULL DEFAULT 'both',\n  ch_security TEXT NOT NULL DEFAULT 'both',\n  ch_system TEXT NOT NULL DEFAULT 'mini_app'\n)"
  },
  {
    "table": "notification_templates",
    "sql": "CREATE TABLE notification_templates (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  \"key\" TEXT NOT NULL UNIQUE,\n  category TEXT NOT NULL DEFAULT 'system',\n  title_fa TEXT,\n  title_en TEXT,\n  body_fa TEXT,\n  body_en TEXT,\n  icon TEXT,\n  action_url TEXT,\n  priority TEXT NOT NULL DEFAULT 'medium',\n  channel TEXT NOT NULL DEFAULT 'mini_app',\n  variables TEXT DEFAULT '[]',\n  is_active INTEGER NOT NULL DEFAULT 1,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "notifications",
    "sql": "CREATE TABLE notifications (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL,\n  type TEXT NOT NULL,\n  title TEXT NOT NULL DEFAULT '',\n  message TEXT NOT NULL DEFAULT '',\n  metadata TEXT,\n  read_status INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  deleted_at INTEGER,\n  priority TEXT NOT NULL DEFAULT 'medium',\n  category TEXT NOT NULL DEFAULT 'system',\n  channel TEXT NOT NULL DEFAULT 'mini_app',\n  status TEXT NOT NULL DEFAULT 'delivered',\n  archived INTEGER NOT NULL DEFAULT 0,\n  action_url TEXT,\n  icon TEXT,\n  read_at INTEGER,\n  expires_at INTEGER\n)"
  },
  {
    "table": "pending_refunds",
    "sql": "CREATE TABLE pending_refunds (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  amount INTEGER NOT NULL,\n  refund_ref_id TEXT NOT NULL,\n  original_ref_id TEXT,\n  source TEXT NOT NULL DEFAULT 'alert',\n  description TEXT,\n  metadata TEXT DEFAULT '{}',\n  status TEXT NOT NULL DEFAULT 'pending',\n  retry_count INTEGER NOT NULL DEFAULT 0,\n  last_retry_at INTEGER,\n  claim_token TEXT,\n  claimed_at INTEGER,\n  next_retry_at INTEGER,\n  last_error TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "price_alerts",
    "sql": "CREATE TABLE price_alerts (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL,\n  symbol TEXT NOT NULL,\n  price REAL NOT NULL,\n  direction TEXT NOT NULL DEFAULT 'above',\n  status TEXT NOT NULL DEFAULT 'active',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  triggered_at INTEGER,\n  last_price REAL,\n  last_checked_at INTEGER,\n  last_trigger_price REAL,\n  trigger_ref TEXT,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "profile_cosmetics",
    "sql": "CREATE TABLE profile_cosmetics (\n  id TEXT PRIMARY KEY,\n  cosmetic_key TEXT NOT NULL UNIQUE,\n  title TEXT NOT NULL,\n  description TEXT,\n  rarity TEXT NOT NULL DEFAULT 'common',\n  type TEXT NOT NULL DEFAULT 'aura',\n  token_cost INTEGER NOT NULL DEFAULT 100,\n  premium_required INTEGER NOT NULL DEFAULT 1,\n  active INTEGER NOT NULL DEFAULT 1,\n  preview_url TEXT,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (rarity IN ('common', 'rare', 'epic', 'legendary', 'mythic')),\n  CHECK (type IN ('aura', 'frame', 'background', 'badge_overlay', 'effect'))\n)"
  },
  {
    "table": "promo_campaign_registrations",
    "sql": "CREATE TABLE promo_campaign_registrations (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  campaign_id TEXT NOT NULL,\n  telegram_id TEXT NOT NULL,\n  registered_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  UNIQUE (campaign_id, telegram_id)\n)"
  },
  {
    "table": "promo_campaigns",
    "sql": "CREATE TABLE promo_campaigns (\n  id TEXT PRIMARY KEY,\n  title_fa TEXT NOT NULL,\n  title_en TEXT NOT NULL,\n  summary_fa TEXT,\n  summary_en TEXT,\n  body_fa TEXT NOT NULL DEFAULT '',\n  body_en TEXT NOT NULL DEFAULT '',\n  image_url TEXT,\n  registration_url TEXT,\n  starts_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  ends_at INTEGER,\n  status TEXT NOT NULL DEFAULT 'DRAFT',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (status IN ('DRAFT', 'PUBLISHED', 'STOPPED', 'DELETED'))\n)"
  },
  {
    "table": "referral_reward_tiers",
    "sql": "CREATE TABLE referral_reward_tiers (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  invite_count INTEGER NOT NULL UNIQUE,\n  reward_library_id INTEGER,\n  token_amount INTEGER NOT NULL DEFAULT 0,\n  bonus_spins INTEGER NOT NULL DEFAULT 0,\n  campaign_id TEXT,\n  is_enabled INTEGER NOT NULL DEFAULT 1,\n  sort_order INTEGER NOT NULL DEFAULT 0,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "referrals",
    "sql": "CREATE TABLE referrals (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  inviter_id TEXT NOT NULL,\n  invitee_id TEXT NOT NULL UNIQUE,\n  channel_verified INTEGER NOT NULL DEFAULT 0,\n  rewarded INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  status TEXT NOT NULL DEFAULT 'active',\n  metadata TEXT DEFAULT '{}',\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  source TEXT NOT NULL DEFAULT 'direct',\n  campaign_id TEXT\n)"
  },
  {
    "table": "reward_emergency_controls",
    "sql": "CREATE TABLE reward_emergency_controls (\n  id INTEGER PRIMARY KEY DEFAULT 1,\n  disable_wheel INTEGER NOT NULL DEFAULT 0,\n  disable_referral_rewards INTEGER NOT NULL DEFAULT 0,\n  disable_mission_rewards INTEGER NOT NULL DEFAULT 0,\n  disable_campaigns INTEGER NOT NULL DEFAULT 0,\n  disable_reward_engine INTEGER NOT NULL DEFAULT 0,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (id = 1)\n)"
  },
  {
    "table": "reward_library",
    "sql": "CREATE TABLE reward_library (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL,\n  reward_type TEXT NOT NULL DEFAULT 'token',\n  amount INTEGER NOT NULL DEFAULT 0,\n  icon TEXT,\n  image_url TEXT,\n  description TEXT,\n  category TEXT DEFAULT 'general',\n  is_active INTEGER NOT NULL DEFAULT 1,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "reward_purchases",
    "sql": "CREATE TABLE reward_purchases (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  reward_type TEXT NOT NULL DEFAULT 'vpn',\n  plan_id TEXT,\n  plan_name TEXT,\n  vpn_gb INTEGER,\n  cost_ab INTEGER NOT NULL,\n  duration_days INTEGER NOT NULL DEFAULT 7,\n  status TEXT NOT NULL DEFAULT 'pending',\n  tracking_id TEXT,\n  tx_ref_id TEXT,\n  vpn_link TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  fulfilled_at INTEGER,\n  fulfilled_by TEXT,\n  expires_at INTEGER,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "ticket_replies",
    "sql": "CREATE TABLE ticket_replies (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  ticket_id TEXT NOT NULL,\n  sender_type TEXT NOT NULL,\n  sender_id TEXT,\n  message TEXT NOT NULL,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  idempotency_key TEXT\n)"
  },
  {
    "table": "tickets",
    "sql": "CREATE TABLE tickets (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL,\n  user_name TEXT NOT NULL,\n  title TEXT NOT NULL,\n  body TEXT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'open',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "token_balances",
    "sql": "CREATE TABLE token_balances (\n  user_id TEXT PRIMARY KEY,\n  balance INTEGER NOT NULL DEFAULT 0,\n  seq INTEGER NOT NULL DEFAULT 0,\n  last_tx_id INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (balance >= 0),\n  CHECK ((seq = 0 AND balance = 0 AND last_tx_id = 0) OR (seq > 0 AND last_tx_id > 0))\n)"
  },
  {
    "table": "token_transactions",
    "sql": "CREATE TABLE token_transactions (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  amount INTEGER NOT NULL,\n  tx_type TEXT NOT NULL,\n  description TEXT,\n  ref_id TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  status TEXT NOT NULL DEFAULT 'completed',\n  source TEXT NOT NULL DEFAULT 'system',\n  metadata TEXT DEFAULT '{}',\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (amount != 0),\n  CHECK (status IN ('pending', 'completed', 'failed', 'cancelled'))\n)"
  },
  {
    "table": "token_transactions_archive",
    "sql": "CREATE TABLE token_transactions_archive (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  original_tx_id INTEGER NOT NULL UNIQUE,\n  account_tombstone_id TEXT NOT NULL,\n  amount INTEGER NOT NULL,\n  tx_type TEXT NOT NULL,\n  source TEXT NOT NULL DEFAULT 'system',\n  status TEXT NOT NULL DEFAULT 'completed',\n  description TEXT,\n  ref_id TEXT,\n  metadata TEXT DEFAULT '{}',\n  original_created_at INTEGER NOT NULL,\n  archived_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "user_cosmetic_ownership",
    "sql": "CREATE TABLE user_cosmetic_ownership (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL,\n  cosmetic_id TEXT NOT NULL,\n  tokens_spent INTEGER NOT NULL DEFAULT 0,\n  is_active INTEGER NOT NULL DEFAULT 0,\n  purchased_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  activated_at INTEGER,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "watchlist_items",
    "sql": "CREATE TABLE watchlist_items (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  symbol TEXT NOT NULL,\n  position INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "wheel_config",
    "sql": "CREATE TABLE wheel_config (\n  id INTEGER PRIMARY KEY DEFAULT 1,\n  is_enabled INTEGER NOT NULL DEFAULT 1,\n  daily_spin_enabled INTEGER NOT NULL DEFAULT 1,\n  referral_spin_enabled INTEGER NOT NULL DEFAULT 0,\n  mission_spin_enabled INTEGER NOT NULL DEFAULT 0,\n  premium_spin_enabled INTEGER NOT NULL DEFAULT 1,\n  campaign_spin_enabled INTEGER NOT NULL DEFAULT 1,\n  maintenance_mode INTEGER NOT NULL DEFAULT 0,\n  segment_count INTEGER NOT NULL DEFAULT 8,\n  version TEXT NOT NULL DEFAULT '1.0.0',\n  theme TEXT NOT NULL DEFAULT 'default',\n  max_spins_per_user INTEGER NOT NULL DEFAULT 3,\n  cooldown_seconds INTEGER NOT NULL DEFAULT 0,\n  max_reward_per_day INTEGER NOT NULL DEFAULT 1000,\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (id = 1)\n)"
  },
  {
    "table": "wheel_history",
    "sql": "CREATE TABLE wheel_history (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  spin_id INTEGER,\n  reward_type TEXT NOT NULL,\n  reward_amount INTEGER NOT NULL DEFAULT 0,\n  reward_label TEXT,\n  spin_type TEXT NOT NULL DEFAULT 'daily',\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "wheel_rewards",
    "sql": "CREATE TABLE wheel_rewards (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  reward_type TEXT NOT NULL,\n  reward_amount INTEGER NOT NULL DEFAULT 0,\n  reward_label TEXT,\n  weight INTEGER NOT NULL DEFAULT 1,\n  is_active INTEGER NOT NULL DEFAULT 1,\n  campaign_id TEXT,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "wheel_spins",
    "sql": "CREATE TABLE wheel_spins (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  spin_type TEXT NOT NULL DEFAULT 'daily',\n  source TEXT NOT NULL DEFAULT 'daily_free',\n  status TEXT NOT NULL DEFAULT 'available',\n  campaign_id TEXT,\n  metadata TEXT DEFAULT '{}',\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  expires_at INTEGER,\n  used_at INTEGER,\n  spin_date TEXT NOT NULL DEFAULT (date('now'))\n)"
  },
  {
    "table": "telegram_updates",
    "sql": "CREATE TABLE telegram_updates (\n  update_id INTEGER PRIMARY KEY,\n  update_type TEXT NOT NULL DEFAULT 'message',\n  user_id TEXT,\n  status TEXT NOT NULL DEFAULT 'pending',\n  claim_token TEXT,\n  claimed_at INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  payload TEXT NOT NULL,\n  error TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  updated_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "admin_logs",
    "sql": "CREATE TABLE admin_logs (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  admin_id TEXT NOT NULL,\n  action TEXT NOT NULL,\n  target_type TEXT,\n  target_id TEXT,\n  details TEXT,\n  ip TEXT,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "broadcasts",
    "sql": "CREATE TABLE broadcasts (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  sender_id TEXT NOT NULL,\n  target_type TEXT NOT NULL DEFAULT 'all',\n  target_value TEXT,\n  message_type TEXT NOT NULL DEFAULT 'text',\n  content TEXT NOT NULL DEFAULT '',\n  status TEXT NOT NULL DEFAULT 'pending',\n  sent_count INTEGER NOT NULL DEFAULT 0,\n  failed_count INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch())\n)"
  },
  {
    "table": "rewards",
    "sql": "CREATE TABLE rewards (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  user_id TEXT NOT NULL,\n  prize_type TEXT,\n  prize_value TEXT,\n  status TEXT NOT NULL DEFAULT 'pending',\n  claimed_at INTEGER,\n  created_at INTEGER NOT NULL DEFAULT (unixepoch()),\n  CHECK (status IN ('pending', 'approved', 'rejected', 'delivered', 'claimed'))\n)"
  }
]);

export const INDEX_DEFINITIONS = Object.freeze([
  {
    "table": "_s2s_nonces",
    "name": "idx_s2s_nonces_expires",
    "unique": false,
    "cols": [
      "expires_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_s2s_nonces_expires ON _s2s_nonces (expires_at)"
  },
  {
    "table": "users",
    "name": "idx_users_last_active",
    "unique": false,
    "cols": [
      "last_active_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_users_last_active ON users (last_active_at)"
  },
  {
    "table": "users",
    "name": "idx_users_created_at",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at)"
  },
  {
    "table": "users",
    "name": "idx_users_channel_joined",
    "unique": false,
    "cols": [
      "channel_joined"
    ],
    "whereClause": "channel_joined = 1",
    "sql": "CREATE INDEX IF NOT EXISTS idx_users_channel_joined ON users (channel_joined) WHERE channel_joined = 1"
  },
  {
    "table": "admins",
    "name": "idx_admins_telegram_id",
    "unique": false,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_admins_telegram_id ON admins (telegram_id)"
  },
  {
    "table": "admins",
    "name": "idx_admins_active",
    "unique": false,
    "cols": [
      "active"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_admins_active ON admins (active)"
  },
  {
    "table": "alert_quota",
    "name": "uq_alert_quota_user_type_date",
    "unique": true,
    "cols": [
      "user_id",
      "alert_type",
      "quota_date"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_alert_quota_user_type_date ON alert_quota (user_id, alert_type, quota_date)"
  },
  {
    "table": "alert_quota",
    "name": "idx_alert_quota_user_date",
    "unique": false,
    "cols": [
      "user_id",
      "alert_type",
      "quota_date"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_alert_quota_user_date ON alert_quota (user_id, alert_type, quota_date)"
  },
  {
    "table": "analyses",
    "name": "idx_analyses_created_at",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_analyses_created_at ON analyses (created_at)"
  },
  {
    "table": "analyses",
    "name": "idx_analyses_featured",
    "unique": false,
    "cols": [
      "featured"
    ],
    "whereClause": "featured = 1",
    "sql": "CREATE INDEX IF NOT EXISTS idx_analyses_featured ON analyses (featured) WHERE featured = 1"
  },
  {
    "table": "calendar_reminders",
    "name": "uq_cal_reminders_user_event",
    "unique": true,
    "cols": [
      "user_id",
      "event_key"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_cal_reminders_user_event ON calendar_reminders (user_id, event_key)"
  },
  {
    "table": "calendar_reminders",
    "name": "idx_cal_reminders_user",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_cal_reminders_user ON calendar_reminders (user_id)"
  },
  {
    "table": "calendar_reminders",
    "name": "idx_cal_reminders_pending",
    "unique": false,
    "cols": [
      "event_timestamp"
    ],
    "whereClause": "fired_at IS NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_cal_reminders_pending ON calendar_reminders (event_timestamp) WHERE fired_at IS NULL"
  },
  {
    "table": "campaigns",
    "name": "idx_campaigns_status",
    "unique": false,
    "cols": [
      "status",
      "priority"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns (status, priority)"
  },
  {
    "table": "deleted_users",
    "name": "idx_deleted_users_telegram_id_uniq",
    "unique": true,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_deleted_users_telegram_id_uniq ON deleted_users (telegram_id)"
  },
  {
    "table": "exchange_campaigns",
    "name": "idx_ec_exchange",
    "unique": false,
    "cols": [
      "exchange_name"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ec_exchange ON exchange_campaigns (exchange_name)"
  },
  {
    "table": "exchange_campaigns",
    "name": "idx_ec_active",
    "unique": false,
    "cols": [
      "active"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ec_active ON exchange_campaigns (active)"
  },
  {
    "table": "exchange_campaigns",
    "name": "idx_ec_refcode",
    "unique": false,
    "cols": [
      "referral_code"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ec_refcode ON exchange_campaigns (referral_code)"
  },
  {
    "table": "promo_campaigns",
    "name": "idx_promo_campaigns_list",
    "unique": false,
    "cols": [
      "starts_at"
    ],
    "whereClause": "status IN ('PUBLISHED', 'STOPPED')",
    "sql": "CREATE INDEX IF NOT EXISTS idx_promo_campaigns_list ON promo_campaigns (starts_at) WHERE status IN ('PUBLISHED', 'STOPPED')"
  },
  {
    "table": "membership_admins",
    "name": "idx_ma_tgid",
    "unique": false,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ma_tgid ON membership_admins (telegram_id)"
  },
  {
    "table": "membership_admins",
    "name": "idx_ma_role",
    "unique": false,
    "cols": [
      "role"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ma_role ON membership_admins (role)"
  },
  {
    "table": "membership_audit_logs",
    "name": "idx_mal_admin",
    "unique": false,
    "cols": [
      "admin_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mal_admin ON membership_audit_logs (admin_id)"
  },
  {
    "table": "membership_audit_logs",
    "name": "idx_mal_target",
    "unique": false,
    "cols": [
      "target_telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mal_target ON membership_audit_logs (target_telegram_id)"
  },
  {
    "table": "membership_audit_logs",
    "name": "idx_mal_action",
    "unique": false,
    "cols": [
      "action"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mal_action ON membership_audit_logs (action)"
  },
  {
    "table": "membership_audit_logs",
    "name": "idx_mal_created",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mal_created ON membership_audit_logs (created_at)"
  },
  {
    "table": "membership_audit_logs",
    "name": "idx_mal_requirement",
    "unique": false,
    "cols": [
      "requirement_id"
    ],
    "whereClause": "requirement_id IS NOT NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_mal_requirement ON membership_audit_logs (requirement_id) WHERE requirement_id IS NOT NULL"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_tgid",
    "unique": false,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_tgid ON membership_requests (telegram_id)"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_uid",
    "unique": false,
    "cols": [
      "exchange_uid"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_uid ON membership_requests (exchange_uid)"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_status",
    "unique": false,
    "cols": [
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_status ON membership_requests (status)"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_submitted",
    "unique": false,
    "cols": [
      "submitted_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_submitted ON membership_requests (submitted_at)"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_campaign",
    "unique": false,
    "cols": [
      "campaign_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_campaign ON membership_requests (campaign_id)"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_vstatus",
    "unique": false,
    "cols": [
      "verification_status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_vstatus ON membership_requests (verification_status)"
  },
  {
    "table": "membership_requests",
    "name": "idx_mr_rules_version",
    "unique": false,
    "cols": [
      "rules_version"
    ],
    "whereClause": "rules_version IS NOT NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_mr_rules_version ON membership_requests (rules_version) WHERE rules_version IS NOT NULL"
  },
  {
    "table": "membership_requirements",
    "name": "uq_membership_req_active",
    "unique": true,
    "cols": [
      "status"
    ],
    "whereClause": "status = 'ACTIVE'",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_req_active ON membership_requirements (status) WHERE status = 'ACTIVE'"
  },
  {
    "table": "membership_requirements",
    "name": "idx_membership_req_status",
    "unique": false,
    "cols": [
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_membership_req_status ON membership_requirements (status)"
  },
  {
    "table": "membership_requirements",
    "name": "idx_membership_req_exchange",
    "unique": false,
    "cols": [
      "exchange_name"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_membership_req_exchange ON membership_requirements (exchange_name)"
  },
  {
    "table": "membership_requirements",
    "name": "idx_membership_req_version",
    "unique": false,
    "cols": [
      "version"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_membership_req_version ON membership_requirements (version)"
  },
  {
    "table": "membership_rule_acceptances",
    "name": "uq_acceptance_user_version",
    "unique": true,
    "cols": [
      "telegram_id",
      "rules_version"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_acceptance_user_version ON membership_rule_acceptances (telegram_id, rules_version)"
  },
  {
    "table": "membership_rule_acceptances",
    "name": "idx_acceptance_telegram_id",
    "unique": false,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_acceptance_telegram_id ON membership_rule_acceptances (telegram_id)"
  },
  {
    "table": "membership_rule_acceptances",
    "name": "idx_acceptance_rules_version",
    "unique": false,
    "cols": [
      "rules_version"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_acceptance_rules_version ON membership_rule_acceptances (rules_version)"
  },
  {
    "table": "membership_rules",
    "name": "uq_membership_rules_active",
    "unique": true,
    "cols": [
      "status"
    ],
    "whereClause": "status = 'ACTIVE'",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_membership_rules_active ON membership_rules (status) WHERE status = 'ACTIVE'"
  },
  {
    "table": "membership_rules",
    "name": "idx_membership_rules_status",
    "unique": false,
    "cols": [
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_membership_rules_status ON membership_rules (status)"
  },
  {
    "table": "membership_rules",
    "name": "idx_membership_rules_version",
    "unique": false,
    "cols": [
      "version"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_membership_rules_version ON membership_rules (version)"
  },
  {
    "table": "membership_users",
    "name": "idx_mu_status",
    "unique": false,
    "cols": [
      "membership_status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mu_status ON membership_users (membership_status)"
  },
  {
    "table": "membership_users",
    "name": "idx_mu_level",
    "unique": false,
    "cols": [
      "membership_level"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mu_level ON membership_users (membership_level)"
  },
  {
    "table": "membership_users",
    "name": "idx_mu_source",
    "unique": false,
    "cols": [
      "membership_source"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mu_source ON membership_users (membership_source)"
  },
  {
    "table": "membership_users",
    "name": "idx_mu_tgid",
    "unique": false,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mu_tgid ON membership_users (telegram_id)"
  },
  {
    "table": "membership_users",
    "name": "idx_mu_refcode",
    "unique": false,
    "cols": [
      "referral_code"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mu_refcode ON membership_users (referral_code)"
  },
  {
    "table": "membership_users",
    "name": "idx_mu_current_req",
    "unique": false,
    "cols": [
      "current_requirement_id"
    ],
    "whereClause": "current_requirement_id IS NOT NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_mu_current_req ON membership_users (current_requirement_id) WHERE current_requirement_id IS NOT NULL"
  },
  {
    "table": "mission_progress",
    "name": "uq_mission_progress_user_mission_day",
    "unique": true,
    "cols": [
      "user_id",
      "mission_id",
      "daily_date"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_mission_progress_user_mission_day ON mission_progress (user_id, mission_id, daily_date)"
  },
  {
    "table": "mission_progress",
    "name": "idx_mission_progress_user",
    "unique": false,
    "cols": [
      "user_id",
      "daily_date"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mission_progress_user ON mission_progress (user_id, daily_date)"
  },
  {
    "table": "mission_progress",
    "name": "idx_mission_progress_completed",
    "unique": false,
    "cols": [
      "user_id",
      "completed",
      "daily_date"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mission_progress_completed ON mission_progress (user_id, completed, daily_date)"
  },
  {
    "table": "mission_progress",
    "name": "idx_mission_progress_week",
    "unique": true,
    "cols": [
      "user_id",
      "mission_id",
      "week_start"
    ],
    "whereClause": "week_start IS NOT NULL",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_progress_week ON mission_progress (user_id, mission_id, week_start) WHERE week_start IS NOT NULL"
  },
  {
    "table": "mission_progress",
    "name": "idx_mission_progress_week_user",
    "unique": false,
    "cols": [
      "user_id",
      "week_start"
    ],
    "whereClause": "week_start IS NOT NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_mission_progress_week_user ON mission_progress (user_id, week_start) WHERE week_start IS NOT NULL"
  },
  {
    "table": "news_articles",
    "name": "idx_news_articles_url",
    "unique": false,
    "cols": [
      "url"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_news_articles_url ON news_articles (url)"
  },
  {
    "table": "news_articles",
    "name": "idx_news_articles_created",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_news_articles_created ON news_articles (created_at)"
  },
  {
    "table": "news_articles",
    "name": "idx_news_articles_pub_date",
    "unique": false,
    "cols": [
      "pub_date"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_news_articles_pub_date ON news_articles (pub_date)"
  },
  {
    "table": "notification_broadcasts",
    "name": "idx_notif_broadcasts_status",
    "unique": false,
    "cols": [
      "status",
      "scheduled_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_broadcasts_status ON notification_broadcasts (status, scheduled_at)"
  },
  {
    "table": "notification_broadcasts",
    "name": "idx_notif_broadcasts_stale",
    "unique": false,
    "cols": [
      "claimed_at"
    ],
    "whereClause": "status = 'sending'",
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_broadcasts_stale ON notification_broadcasts (claimed_at) WHERE status = 'sending'"
  },
  {
    "table": "profile_cosmetics",
    "name": "idx_cosmetics_active",
    "unique": false,
    "cols": [
      "active"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_cosmetics_active ON profile_cosmetics (active)"
  },
  {
    "table": "profile_cosmetics",
    "name": "idx_cosmetics_rarity",
    "unique": false,
    "cols": [
      "rarity"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_cosmetics_rarity ON profile_cosmetics (rarity)"
  },
  {
    "table": "reward_library",
    "name": "idx_reward_library_active",
    "unique": false,
    "cols": [
      "is_active",
      "category"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_reward_library_active ON reward_library (is_active, category)"
  },
  {
    "table": "reward_purchases",
    "name": "idx_rp_user",
    "unique": false,
    "cols": [
      "user_id",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_rp_user ON reward_purchases (user_id, created_at)"
  },
  {
    "table": "reward_purchases",
    "name": "idx_rp_status",
    "unique": false,
    "cols": [
      "status",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_rp_status ON reward_purchases (status, created_at)"
  },
  {
    "table": "reward_purchases",
    "name": "idx_rp_tracking",
    "unique": false,
    "cols": [
      "tracking_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_rp_tracking ON reward_purchases (tracking_id)"
  },
  {
    "table": "reward_purchases",
    "name": "idx_rp_user_plan_status",
    "unique": false,
    "cols": [
      "user_id",
      "plan_id",
      "status",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_rp_user_plan_status ON reward_purchases (user_id, plan_id, status, created_at)"
  },
  {
    "table": "reward_purchases",
    "name": "uq_rp_pending_plan",
    "unique": true,
    "cols": [
      "user_id",
      "reward_type",
      "vpn_gb"
    ],
    "whereClause": "status = 'pending'",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_rp_pending_plan ON reward_purchases (user_id, reward_type, vpn_gb) WHERE status = 'pending'"
  },
  {
    "table": "wheel_rewards",
    "name": "idx_wheel_rewards_active",
    "unique": false,
    "cols": [
      "is_active",
      "campaign_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_wheel_rewards_active ON wheel_rewards (is_active, campaign_id)"
  },
  {
    "table": "wheel_spins",
    "name": "idx_wheel_spins_user",
    "unique": false,
    "cols": [
      "user_id",
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_wheel_spins_user ON wheel_spins (user_id, status)"
  },
  {
    "table": "ad_campaigns",
    "name": "idx_ad_campaigns_type_status",
    "unique": false,
    "cols": [
      "type",
      "status",
      "sort_order"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ad_campaigns_type_status ON ad_campaigns (type, status, sort_order)"
  },
  {
    "table": "referrals",
    "name": "idx_referrals_inviter_created",
    "unique": false,
    "cols": [
      "inviter_id",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_referrals_inviter_created ON referrals (inviter_id, created_at)"
  },
  {
    "table": "referrals",
    "name": "idx_referrals_status",
    "unique": false,
    "cols": [
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals (status)"
  },
  {
    "table": "referrals",
    "name": "idx_referrals_campaign",
    "unique": false,
    "cols": [
      "campaign_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_referrals_campaign ON referrals (campaign_id)"
  },
  {
    "table": "referrals",
    "name": "idx_referrals_invitee",
    "unique": false,
    "cols": [
      "invitee_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_referrals_invitee ON referrals (invitee_id)"
  },
  {
    "table": "referrals",
    "name": "idx_referrals_inviter",
    "unique": false,
    "cols": [
      "inviter_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_referrals_inviter ON referrals (inviter_id)"
  },
  {
    "table": "token_transactions",
    "name": "idx_token_tx_user_created",
    "unique": false,
    "cols": [
      "user_id",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_token_tx_user_created ON token_transactions (user_id, created_at)"
  },
  {
    "table": "token_transactions",
    "name": "idx_token_tx_type",
    "unique": false,
    "cols": [
      "user_id",
      "tx_type"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_token_tx_type ON token_transactions (user_id, tx_type)"
  },
  {
    "table": "token_transactions",
    "name": "idx_token_tx_status",
    "unique": false,
    "cols": [
      "user_id",
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_token_tx_status ON token_transactions (user_id, status)"
  },
  {
    "table": "token_transactions",
    "name": "idx_token_transactions_user_created",
    "unique": false,
    "cols": [
      "user_id",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_token_transactions_user_created ON token_transactions (user_id, created_at)"
  },
  {
    "table": "token_transactions",
    "name": "idx_token_tx_user_type_ref",
    "unique": true,
    "cols": [
      "user_id",
      "tx_type",
      "ref_id"
    ],
    "whereClause": "ref_id IS NOT NULL AND status = 'completed'",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_token_tx_user_type_ref ON token_transactions (user_id, tx_type, ref_id) WHERE ref_id IS NOT NULL AND status = 'completed'"
  },
  {
    "table": "token_transactions",
    "name": "uq_token_tx_ref_id",
    "unique": true,
    "cols": [
      "ref_id"
    ],
    "whereClause": "ref_id IS NOT NULL",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_token_tx_ref_id ON token_transactions (ref_id) WHERE ref_id IS NOT NULL"
  },
  {
    "table": "token_transactions_archive",
    "name": "idx_tt_archive_tombstone",
    "unique": false,
    "cols": [
      "account_tombstone_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_tt_archive_tombstone ON token_transactions_archive (account_tombstone_id)"
  },
  {
    "table": "token_transactions_archive",
    "name": "idx_tt_archive_type",
    "unique": false,
    "cols": [
      "tx_type"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_tt_archive_type ON token_transactions_archive (tx_type)"
  },
  {
    "table": "token_transactions_archive",
    "name": "idx_tt_archive_archived_at",
    "unique": false,
    "cols": [
      "archived_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_tt_archive_archived_at ON token_transactions_archive (archived_at)"
  },
  {
    "table": "claimed_referral_pairs",
    "name": "idx_claimed_referral_pairs_created",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_claimed_referral_pairs_created ON claimed_referral_pairs (created_at)"
  },
  {
    "table": "pending_refunds",
    "name": "idx_pending_refunds_ref_id",
    "unique": true,
    "cols": [
      "refund_ref_id"
    ],
    "whereClause": "status = 'pending'",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_refunds_ref_id ON pending_refunds (refund_ref_id) WHERE status = 'pending'"
  },
  {
    "table": "pending_refunds",
    "name": "idx_pending_refunds_status_created",
    "unique": false,
    "cols": [
      "status",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_pending_refunds_status_created ON pending_refunds (status, created_at)"
  },
  {
    "table": "watchlist_items",
    "name": "idx_watchlist_items_user_id",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_watchlist_items_user_id ON watchlist_items (user_id)"
  },
  {
    "table": "promo_campaign_registrations",
    "name": "uq_pcr_campaign_telegram",
    "unique": true,
    "cols": [
      "campaign_id",
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_pcr_campaign_telegram ON promo_campaign_registrations (campaign_id, telegram_id)"
  },
  {
    "table": "promo_campaign_registrations",
    "name": "idx_pcr_user",
    "unique": false,
    "cols": [
      "telegram_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_pcr_user ON promo_campaign_registrations (telegram_id)"
  },
  {
    "table": "price_alerts",
    "name": "idx_price_alerts_user_status",
    "unique": false,
    "cols": [
      "user_id",
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_price_alerts_user_status ON price_alerts (user_id, status)"
  },
  {
    "table": "price_alerts",
    "name": "idx_price_alerts_dedup_unique",
    "unique": true,
    "cols": [
      "user_id",
      "symbol",
      "price",
      "direction"
    ],
    "whereClause": "status = 'active'",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS idx_price_alerts_dedup_unique ON price_alerts (user_id, symbol, price, direction) WHERE status = 'active'"
  },
  {
    "table": "price_alerts",
    "name": "idx_price_alerts_status_created",
    "unique": false,
    "cols": [
      "status",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_price_alerts_status_created ON price_alerts (status, created_at)"
  },
  {
    "table": "price_alerts",
    "name": "idx_price_alerts_status_symbol",
    "unique": false,
    "cols": [
      "status",
      "symbol"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_price_alerts_status_symbol ON price_alerts (status, symbol)"
  },
  {
    "table": "notifications",
    "name": "idx_notifications_user_created",
    "unique": false,
    "cols": [
      "user_id",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications (user_id, created_at)"
  },
  {
    "table": "notifications",
    "name": "idx_notifications_user_unread",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": "read_status = 0",
    "sql": "CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications (user_id) WHERE read_status = 0"
  },
  {
    "table": "notifications",
    "name": "idx_notifications_user_active",
    "unique": false,
    "cols": [
      "user_id",
      "created_at"
    ],
    "whereClause": "deleted_at IS NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_notifications_user_active ON notifications (user_id, created_at) WHERE deleted_at IS NULL"
  },
  {
    "table": "notifications",
    "name": "idx_notif_category",
    "unique": false,
    "cols": [
      "category"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_category ON notifications (category)"
  },
  {
    "table": "notifications",
    "name": "idx_notif_priority",
    "unique": false,
    "cols": [
      "priority"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_priority ON notifications (priority)"
  },
  {
    "table": "notifications",
    "name": "idx_notif_user_unread_active",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": "read_status = 0 AND deleted_at IS NULL",
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_user_unread_active ON notifications (user_id) WHERE read_status = 0 AND deleted_at IS NULL"
  },
  {
    "table": "notification_queue",
    "name": "uq_notification_queue_dedup",
    "unique": true,
    "cols": [
      "notification_id",
      "user_id"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_queue_dedup ON notification_queue (notification_id, user_id)"
  },
  {
    "table": "notification_queue",
    "name": "idx_notif_queue_pending",
    "unique": false,
    "cols": [
      "status",
      "priority",
      "next_retry_at"
    ],
    "whereClause": "status = 'pending'",
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_queue_pending ON notification_queue (status, priority, next_retry_at) WHERE status = 'pending'"
  },
  {
    "table": "notification_queue",
    "name": "idx_notif_queue_processing",
    "unique": false,
    "cols": [
      "claimed_at"
    ],
    "whereClause": "status = 'processing'",
    "sql": "CREATE INDEX IF NOT EXISTS idx_notif_queue_processing ON notification_queue (claimed_at) WHERE status = 'processing'"
  },
  {
    "table": "daily_checkin_streaks",
    "name": "idx_checkin_streaks_last_claim",
    "unique": false,
    "cols": [
      "last_claim_date"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_checkin_streaks_last_claim ON daily_checkin_streaks (last_claim_date)"
  },
  {
    "table": "tickets",
    "name": "idx_tickets_user_id",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON tickets (user_id)"
  },
  {
    "table": "ticket_replies",
    "name": "idx_ticket_replies_ticket_id",
    "unique": false,
    "cols": [
      "ticket_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ticket_replies_ticket_id ON ticket_replies (ticket_id)"
  },
  {
    "table": "ticket_replies",
    "name": "uq_ticket_replies_idempotency",
    "unique": true,
    "cols": [
      "ticket_id",
      "sender_type",
      "COALESCE(sender_id, '')",
      "idempotency_key"
    ],
    "whereClause": "idempotency_key IS NOT NULL",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_ticket_replies_idempotency ON ticket_replies (ticket_id, sender_type, COALESCE(sender_id, ''), idempotency_key) WHERE idempotency_key IS NOT NULL"
  },
  {
    "table": "referral_reward_tiers",
    "name": "idx_referral_tiers_count",
    "unique": false,
    "cols": [
      "invite_count",
      "is_enabled"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_referral_tiers_count ON referral_reward_tiers (invite_count, is_enabled)"
  },
  {
    "table": "mission_rewards",
    "name": "idx_mission_rewards_enabled",
    "unique": false,
    "cols": [
      "is_enabled",
      "sort_order"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_mission_rewards_enabled ON mission_rewards (is_enabled, sort_order)"
  },
  {
    "table": "ad_channels",
    "name": "idx_ad_channels_active",
    "unique": false,
    "cols": [
      "is_active",
      "display_order"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ad_channels_active ON ad_channels (is_active, display_order)"
  },
  {
    "table": "ad_channels",
    "name": "uq_ad_channels_username",
    "unique": true,
    "cols": [
      "lower(channel_username)"
    ],
    "whereClause": "is_active = 1",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_channels_username ON ad_channels (lower(channel_username)) WHERE is_active = 1"
  },
  {
    "table": "ad_popups",
    "name": "idx_ad_popups_active",
    "unique": false,
    "cols": [
      "is_active",
      "display_order"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ad_popups_active ON ad_popups (is_active, display_order)"
  },
  {
    "table": "ad_messages",
    "name": "idx_ad_messages_active",
    "unique": false,
    "cols": [
      "is_active",
      "target_audience"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_ad_messages_active ON ad_messages (is_active, target_audience)"
  },
  {
    "table": "wheel_history",
    "name": "idx_wheel_history_user",
    "unique": false,
    "cols": [
      "user_id",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_wheel_history_user ON wheel_history (user_id, created_at)"
  },
  {
    "table": "user_cosmetic_ownership",
    "name": "uq_cosmetic_ownership_user_cosmetic",
    "unique": true,
    "cols": [
      "user_id",
      "cosmetic_id"
    ],
    "whereClause": null,
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_cosmetic_ownership_user_cosmetic ON user_cosmetic_ownership (user_id, cosmetic_id)"
  },
  {
    "table": "user_cosmetic_ownership",
    "name": "uq_cosmetic_active_per_user",
    "unique": true,
    "cols": [
      "user_id"
    ],
    "whereClause": "is_active = 1",
    "sql": "CREATE UNIQUE INDEX IF NOT EXISTS uq_cosmetic_active_per_user ON user_cosmetic_ownership (user_id) WHERE is_active = 1"
  },
  {
    "table": "user_cosmetic_ownership",
    "name": "idx_cosmetic_ownership_user",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_cosmetic_ownership_user ON user_cosmetic_ownership (user_id)"
  },
  {
    "table": "telegram_updates",
    "name": "idx_telegram_updates_status_claimed",
    "unique": false,
    "cols": [
      "status",
      "claimed_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_telegram_updates_status_claimed ON telegram_updates (status, claimed_at)"
  },
  {
    "table": "admin_logs",
    "name": "idx_admin_logs_created_at",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_admin_logs_created_at ON admin_logs (created_at)"
  },
  {
    "table": "admin_logs",
    "name": "idx_admin_logs_action",
    "unique": false,
    "cols": [
      "action"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_admin_logs_action ON admin_logs (action)"
  },
  {
    "table": "admin_logs",
    "name": "idx_admin_logs_admin_id",
    "unique": false,
    "cols": [
      "admin_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_admin_logs_admin_id ON admin_logs (admin_id)"
  },
  {
    "table": "broadcasts",
    "name": "idx_broadcasts_created_at",
    "unique": false,
    "cols": [
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_broadcasts_created_at ON broadcasts (created_at)"
  },
  {
    "table": "broadcasts",
    "name": "idx_broadcasts_status",
    "unique": false,
    "cols": [
      "status"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_broadcasts_status ON broadcasts (status)"
  },
  {
    "table": "rewards",
    "name": "idx_rewards_status_created",
    "unique": false,
    "cols": [
      "status",
      "created_at"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_rewards_status_created ON rewards (status, created_at)"
  },
  {
    "table": "rewards",
    "name": "idx_rewards_user_id",
    "unique": false,
    "cols": [
      "user_id"
    ],
    "whereClause": null,
    "sql": "CREATE INDEX IF NOT EXISTS idx_rewards_user_id ON rewards (user_id)"
  }
]);

export const TRIGGER_TEMPLATES = Object.freeze([
  {
    "name": "trg_immutable_guard_no_update",
    "table": "_immutable_guard",
    "category": "guard_self_protection",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_immutable_guard_no_update\nBEFORE UPDATE ON {{P}}_immutable_guard\nBEGIN\n  SELECT RAISE(ABORT, 'IMMUTABLE_GUARD_PROTECTED: UPDATE on _immutable_guard is forbidden');\nEND"
  },
  {
    "name": "trg_immutable_guard_no_delete",
    "table": "_immutable_guard",
    "category": "guard_self_protection",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_immutable_guard_no_delete\nBEFORE DELETE ON {{P}}_immutable_guard\nBEGIN\n  SELECT RAISE(ABORT, 'IMMUTABLE_GUARD_PROTECTED: DELETE on _immutable_guard is forbidden');\nEND"
  },
  {
    "name": "trg_token_tx_only_completed",
    "table": "token_transactions",
    "category": "ledger_settlement_enforcement",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_tx_only_completed\nBEFORE INSERT ON {{P}}token_transactions\nWHEN NEW.status != 'completed'\nBEGIN\n  SELECT RAISE(ABORT, 'LEDGER_SETTLEMENT_REQUIRED: non-completed transactions cannot enter token_transactions');\nEND"
  },
  {
    "name": "trg_token_tx_after_insert",
    "table": "token_transactions",
    "category": "wallet_atomic_ledger",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_tx_after_insert\nAFTER INSERT ON {{P}}token_transactions\nWHEN NEW.status = 'completed'\nBEGIN\n  INSERT INTO {{P}}token_balances (user_id, balance, seq, last_tx_id, created_at, updated_at)\n  SELECT NEW.user_id,\n         0,\n         (SELECT COUNT(*) - 1 FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed'),\n         COALESCE((SELECT MAX(id) FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed' AND id < NEW.id), 0),\n         unixepoch(),\n         unixepoch()\n  WHERE NOT EXISTS (SELECT 1 FROM {{P}}token_balances WHERE user_id = NEW.user_id);\n  UPDATE {{P}}token_balances\n  SET balance = balance + NEW.amount,\n      seq = seq + 1,\n      last_tx_id = NEW.id,\n      updated_at = unixepoch()\n  WHERE user_id = NEW.user_id;\nEND"
  },
  {
    "name": "trg_token_tx_no_update",
    "table": "token_transactions",
    "category": "ledger_immutability",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_tx_no_update\nBEFORE UPDATE ON {{P}}token_transactions\nBEGIN\n  SELECT RAISE(ABORT, 'ledger_immutable = 0: UPDATE on token_transactions is forbidden');\nEND"
  },
  {
    "name": "trg_token_tx_no_delete",
    "table": "token_transactions",
    "category": "ledger_immutability",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_tx_no_delete\nBEFORE DELETE ON {{P}}token_transactions\nBEGIN\n  SELECT RAISE(ABORT, 'ledger_immutable = 0: DELETE on token_transactions is forbidden');\nEND"
  },
  {
    "name": "trg_token_balances_no_direct_insert",
    "table": "token_balances",
    "category": "wallet_direct_write_guard",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_balances_no_direct_insert\nBEFORE INSERT ON {{P}}token_balances\nWHEN NOT (\n  NEW.balance = 0\n  AND NOT EXISTS (SELECT 1 FROM {{P}}token_balances WHERE user_id = NEW.user_id)\n  AND (SELECT COUNT(*) FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed') = NEW.seq + 1\n  AND COALESCE((SELECT SUM(amount) FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed'), 0) != 0\n)\nBEGIN\n  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct INSERT on token_balances is forbidden');\nEND"
  },
  {
    "name": "trg_token_balances_no_direct_update",
    "table": "token_balances",
    "category": "wallet_direct_write_guard",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_balances_no_direct_update\nBEFORE UPDATE ON {{P}}token_balances\nWHEN NOT (\n  NEW.seq = OLD.seq + 1\n  AND NEW.balance = COALESCE((SELECT SUM(amount) FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed'), 0)\n  AND NEW.seq = (SELECT COUNT(*) FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed')\n  AND NEW.last_tx_id = COALESCE((SELECT MAX(id) FROM {{P}}token_transactions WHERE user_id = NEW.user_id AND status = 'completed'), 0)\n)\nBEGIN\n  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct UPDATE on token_balances is forbidden');\nEND"
  },
  {
    "name": "trg_token_balances_no_nonzero_delete",
    "table": "token_balances",
    "category": "wallet_direct_write_guard",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_token_balances_no_nonzero_delete\nBEFORE DELETE ON {{P}}token_balances\nWHEN OLD.balance != 0\n  OR COALESCE((SELECT SUM(amount) FROM {{P}}token_transactions WHERE user_id = OLD.user_id AND status = 'completed'), 0) != 0\n  OR NOT EXISTS (SELECT 1 FROM {{P}}deleted_users WHERE telegram_id = OLD.user_id)\nBEGIN\n  SELECT RAISE(ABORT, 'balance_direct_write_forbidden = 0: direct DELETE on token_balances is forbidden');\nEND"
  },
  {
    "name": "trg_users_updated_at",
    "table": "users",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_users_updated_at\nAFTER UPDATE ON {{P}}users\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}users SET updated_at = unixepoch() WHERE \"telegram_id\" = NEW.\"telegram_id\";\nEND"
  },
  {
    "name": "trg_price_alerts_updated_at",
    "table": "price_alerts",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_price_alerts_updated_at\nAFTER UPDATE ON {{P}}price_alerts\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}price_alerts SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  },
  {
    "name": "trg_notification_settings_updated_at",
    "table": "notification_settings",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_notification_settings_updated_at\nAFTER UPDATE ON {{P}}notification_settings\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}notification_settings SET updated_at = unixepoch() WHERE \"user_id\" = NEW.\"user_id\";\nEND"
  },
  {
    "name": "trg_app_content_updated_at",
    "table": "app_content",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_app_content_updated_at\nAFTER UPDATE ON {{P}}app_content\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}app_content SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  },
  {
    "name": "trg_tickets_updated_at",
    "table": "tickets",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_tickets_updated_at\nAFTER UPDATE ON {{P}}tickets\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}tickets SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  },
  {
    "name": "trg_membership_requirements_updated_at",
    "table": "membership_requirements",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_membership_requirements_updated_at\nAFTER UPDATE ON {{P}}membership_requirements\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}membership_requirements SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  },
  {
    "name": "trg_membership_users_updated_at",
    "table": "membership_users",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_membership_users_updated_at\nAFTER UPDATE ON {{P}}membership_users\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}membership_users SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  },
  {
    "name": "trg_membership_requests_updated_at",
    "table": "membership_requests",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_membership_requests_updated_at\nAFTER UPDATE ON {{P}}membership_requests\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}membership_requests SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  },
  {
    "name": "trg_membership_rules_updated_at",
    "table": "membership_rules",
    "category": "updated_at_timestamp",
    "sqlTemplate": "CREATE TRIGGER IF NOT EXISTS {{P}}trg_membership_rules_updated_at\nAFTER UPDATE ON {{P}}membership_rules\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n  UPDATE {{P}}membership_rules SET updated_at = unixepoch() WHERE \"id\" = NEW.\"id\";\nEND"
  }
]);

export async function safeExecDDL(db, sqlStmt) {
  try {
    return await db.run(sqlStmt);
  } catch (err) {
    const msg = String(err.message || err);
    if (msg.includes("Write query looks like a read one")) {
      return await db.all(sqlStmt);
    }
    throw err;
  }
}

export function renderCreateTableSQL(tableDef, prefix = "") {
  return tableDef.sql.replace(
    /^CREATE TABLE (\S+)/i,
    `CREATE TABLE IF NOT EXISTS ${prefix}$1`
  );
}

export function renderCreateIndexSQL(indexDef, prefix = "") {
  const uq = indexDef.unique ? "UNIQUE " : "";
  const colsExpr = indexDef.cols.join(", ");
  const wherePart = indexDef.whereClause ? ` WHERE ${indexDef.whereClause}` : "";
  return `CREATE ${uq}INDEX IF NOT EXISTS ${prefix}${indexDef.name} ON ${prefix}${indexDef.table} (${colsExpr})${wherePart}`;
}

export function renderCreateTriggerSQL(triggerDef, prefix = "") {
  return triggerDef.sqlTemplate.replace(/\{\{P\}\}/g, prefix);
}

/**
 * Builds the canonical unprefixed DDL string across all tables, indexes, and triggers,
 * and computes the deterministic 16-hex-character SHA-256 schema checksum.
 */
export function buildCanonicalSchemaDDL() {
  return [
    ...TABLE_DEFINITIONS.map((t) => renderCreateTableSQL(t, "")),
    ...INDEX_DEFINITIONS.map((i) => renderCreateIndexSQL(i, "")),
    ...TRIGGER_TEMPLATES.map((t) => renderCreateTriggerSQL(t, "")),
  ].join("\n;\n");
}

export async function computeCanonicalSchemaChecksum() {
  const fullHex = await computeSha256Hex(buildCanonicalSchemaDDL());
  return fullHex.slice(0, 16);
}

/**
 * Ensures incremental columns (such as `users.created_by_update_id`) exist on databases
 * upgraded from prior schema versions without dropping or recreating existing tables.
 */
export async function ensureIncrementalColumns(db, options = {}) {
  const p = options.prefix || "";
  for (const colSpec of INCREMENTAL_COLUMNS) {
    const alterSql = `ALTER TABLE ${p}${colSpec.table} ADD COLUMN ${colSpec.column} ${colSpec.typeDef}`;
    try {
      await safeExecDDL(db, alterSql);
    } catch (err) {
      const msg = String(err?.message || err).toLowerCase();
      if (msg.includes("duplicate column name")) {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Installs or refreshes the singleton `_immutable_guard` row and all 18 SQLite triggers.
 */
export async function ensureTriggers(db, options = {}) {
  const p = options.prefix || "";

  await db.run(
    `INSERT OR IGNORE INTO ${p}_immutable_guard
     (id, ledger_immutable, balance_direct_write_forbidden, ledger_trigger_depth)
     VALUES (1, 0, 0, 0)`
  );

  for (const trg of TRIGGER_TEMPLATES) {
    const sqlStmt = renderCreateTriggerSQL(trg, p);
    await safeExecDDL(db, sqlStmt);
  }

  return {
    installedTriggers: TRIGGER_TEMPLATES.length,
  };
}

/**
 * Seeds required singleton & baseline catalog rows (`_immutable_guard`, `alert_config`,
 * `wheel_config`, `wheel_rewards`, `profile_cosmetics`, `membership_rules`,
 * `notification_templates`, `reward_emergency_controls`, `membership_requirements`,
 * `referral_reward_tiers`).
 */
export async function seedDefaults(db, options = {}) {
  const p = options.prefix || "";

  await db.run(
    `INSERT OR IGNORE INTO ${p}_immutable_guard
     (id, ledger_immutable, balance_direct_write_forbidden, ledger_trigger_depth)
     VALUES (1, 0, 0, 0)`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}alert_config (alert_type, is_enabled, free_per_day, cost_per_extra, premium_free_per_day)
     VALUES ('price_target', 1, 3, 5, 10),
            ('percent_change', 1, 2, 5, 10)`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}wheel_config
     (id, is_enabled, daily_spin_enabled, premium_spin_enabled, campaign_spin_enabled, segment_count, version, theme, max_spins_per_user, max_reward_per_day)
     VALUES (1, 1, 1, 1, 1, 8, '1.0.0', 'default', 3, 1000)`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}reward_emergency_controls
     (id, disable_wheel, disable_referral_rewards, disable_mission_rewards, disable_campaigns, disable_reward_engine)
     VALUES (1, 0, 0, 0, 0, 0)`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}membership_requirements
     (id, version, label, exchange_name, exchange_register_url, uid_label, reward_level, status)
     VALUES ('req_default_v1', 1, 'VIP Exchange Requirement', 'BingX', 'https://bingx.com', 'UID', 'PREMIUM', 'ACTIVE')`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}membership_rules
     (id, version, title, body_markdown, summary, title_en, body_markdown_en, summary_en, status, effective_at)
     VALUES ('rule_default_v1', 1, 'قوانین عضویت VIP', 'رعایت قوانین کانال و ثبت UID معتبر الزامی است.', 'قوانین پایه VIP', 'VIP Membership Rules', 'Valid exchange UID and community compliance required.', 'Core VIP Rules', 'ACTIVE', unixepoch())`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}profile_cosmetics
     (id, cosmetic_key, title, description, rarity, type, token_cost, premium_required, active)
     VALUES
       ('cos_starter_aura', 'starter_neon_aura', 'Neon Trader Aura', 'Default starter aura', 'common', 'aura', 50, 0, 1),
       ('cos_vip_frame', 'vip_emerald_frame', 'Emerald VIP Frame', 'Exclusive VIP avatar frame', 'epic', 'frame', 250, 1, 1)`
  );

  await db.run(
    `INSERT INTO ${p}wheel_rewards (reward_type, reward_amount, reward_label, weight, is_active)
     SELECT reward_type, reward_amount, reward_label, weight, is_active
     FROM (
       SELECT 'tokens' AS reward_type, 10 AS reward_amount, '10 AB' AS reward_label, 40 AS weight, 1 AS is_active, 1 AS ord
       UNION ALL
       SELECT 'tokens', 25, '25 AB', 30, 1, 2
       UNION ALL
       SELECT 'tokens', 50, '50 AB', 20, 1, 3
       UNION ALL
       SELECT 'tokens', 100, '100 AB Jackpot', 10, 1, 4
     ) AS seed_rows
     WHERE NOT EXISTS (SELECT 1 FROM ${p}wheel_rewards)
     ORDER BY ord ASC`
  );

  await db.run(
    `INSERT OR IGNORE INTO ${p}notification_templates
     (key, category, title_fa, title_en, body_fa, body_en, priority, channel, is_active)
     VALUES
       ('welcome', 'system', 'خوش آمدید', 'Welcome to AmirBTC', 'به دستیار هوشمند AmirBTC خوش آمدید.', 'Welcome to AmirBTC Assistant.', 'medium', 'mini_app', 1),
       ('price_alert', 'market', 'هشدار قیمت', 'Price Alert Triggered', 'قیمت به هدف تعیین‌شده رسید.', 'Target price reached.', 'high', 'telegram', 1)`
  );

  const defaultTiers = [
    [1, 3, 1, 1],
    [5, 20, 2, 2],
    [10, 50, 3, 3],
    [25, 150, 6, 4],
    [50, 400, 12, 5],
    [100, 1200, 30, 6],
  ];
  for (const [invCount, tokAmt, spins, sortOrd] of defaultTiers) {
    await db.run(
      `INSERT OR IGNORE INTO ${p}referral_reward_tiers
       (invite_count, token_amount, bonus_spins, is_enabled, sort_order)
       VALUES (:inv, :tok, :sp, 1, :ord)`,
      { ":inv": invCount, ":tok": tokAmt, ":sp": spins, ":ord": sortOrd }
    );
  }
}

/**
 * Repeatable, interruption-safe Migration Up:
 * 1. Creates `_schema_migrations` first and records `status = "applying"` for `SCHEMA_VERSION`
 *    while preserving all historical migration rows.
 * 2. Applies all 57 tables, incremental columns (`users.created_by_update_id`, `ticket_replies.idempotency_key`), 118 explicit indexes, and 18 triggers idempotently.
 * 3. Seeds baseline configuration rows.
 * 4. Verifies schema integrity via `verifySchema` before marking `status = "applied"`.
 */
export async function migrateUp(db, options = {}) {
  const p = options.prefix || "";

  const migrationsTableDef = TABLE_DEFINITIONS.find((t) => t.table === "_schema_migrations");
  if (migrationsTableDef) {
    await safeExecDDL(db, renderCreateTableSQL(migrationsTableDef, p));
    await db.run(
      `INSERT INTO ${p}_schema_migrations (version, name, checksum, status, applied_at, rolled_back_at)
       VALUES (:ver, 'batch4d_d_pending_refunds_recovery', :chk, 'applying', unixepoch(), NULL)
       ON CONFLICT(version) DO UPDATE SET
         checksum = :chk,
         status = 'applying',
         applied_at = unixepoch()`,
      { ":ver": SCHEMA_VERSION, ":chk": SCHEMA_CHECKSUM }
    );
  }

  for (const tbl of TABLE_DEFINITIONS) {
    await safeExecDDL(db, renderCreateTableSQL(tbl, p));
  }

  await ensureIncrementalColumns(db, options);

  if (options.simulateInterruptAfterTables) {
    throw new Error("MIGRATION_INTERRUPTED_AFTER_TABLES");
  }

  const existingIdemIdx = await db.get(
    `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = :idxName`,
    { ":idxName": `${p}uq_ticket_replies_idempotency` }
  );
  if (
    existingIdemIdx &&
    typeof existingIdemIdx.sql === "string" &&
    existingIdemIdx.sql.length > 0 &&
    !existingIdemIdx.sql.toUpperCase().includes("COALESCE(SENDER_ID")
  ) {
    await safeExecDDL(db, `DROP INDEX IF EXISTS ${p}uq_ticket_replies_idempotency`);
  }

  for (const idx of INDEX_DEFINITIONS) {
    await safeExecDDL(db, renderCreateIndexSQL(idx, p));
  }

  await ensureTriggers(db, options);
  await seedDefaults(db, options);

  const check = await verifySchema(db, options);
  if (!check.ok) {
    throw new Error(`MIGRATION_VERIFICATION_FAILED: Missing objects after migrateUp: ${JSON.stringify(check)}`);
  }

  await db.run(
    `UPDATE ${p}_schema_migrations
     SET status = 'applied',
         applied_at = unixepoch(),
         rolled_back_at = NULL
     WHERE version = :ver`,
    { ":ver": SCHEMA_VERSION }
  );

  return {
    ok: true,
    version: SCHEMA_VERSION,
    checksum: SCHEMA_CHECKSUM,
    status: "applied",
    tablesCreated: TABLE_DEFINITIONS.length,
    indexesCreated: INDEX_DEFINITIONS.length,
    triggersCreated: TRIGGER_TEMPLATES.length,
  };
}

/**
 * Protected Phase 1 Down Rollback:
 * - Requires explicit confirmation (`confirm: "CONFIRM_DESTRUCTIVE_ROLLBACK"` or `confirmRollback: true`).
 * - Refuses to drop unprefixed tables (`prefix === ""`) unless `allowUnprefixed: true` is explicitly set.
 */
export async function migrateDown(db, options = {}) {
  const p = options.prefix || "";
  const confirmed =
    options.confirm === "CONFIRM_DESTRUCTIVE_ROLLBACK" ||
    options.confirmRollback === true;

  if (!confirmed) {
    throw new Error(
      "MIGRATE_DOWN_CONFIRMATION_REQUIRED: Pass confirm: 'CONFIRM_DESTRUCTIVE_ROLLBACK' to execute destructive rollback"
    );
  }

  if (p === "" && options.allowUnprefixed !== true) {
    throw new Error(
      "MIGRATE_DOWN_UNPREFIXED_FORBIDDEN: Refusing to drop unprefixed tables without allowUnprefixed: true"
    );
  }

  for (const trg of [...TRIGGER_TEMPLATES].reverse()) {
    await safeExecDDL(db, `DROP TRIGGER IF EXISTS ${p}${trg.name}`);
  }

  for (const idx of [...INDEX_DEFINITIONS].reverse()) {
    await safeExecDDL(db, `DROP INDEX IF EXISTS ${p}${idx.name}`);
  }

  for (const tbl of [...TABLE_DEFINITIONS].reverse()) {
    await safeExecDDL(db, `DROP TABLE IF EXISTS ${p}${tbl.table}`);
  }

  return {
    ok: true,
    version: SCHEMA_VERSION,
    tablesDropped: TABLE_DEFINITIONS.length,
    indexesDropped: INDEX_DEFINITIONS.length,
    triggersDropped: TRIGGER_TEMPLATES.length,
  };
}

/**
 * Audits `sqlite_master` to verify that all 57 tables, incremental columns, 117 explicit indexes, and 18 triggers exist.
 */
export async function verifySchema(db, options = {}) {
  const p = options.prefix || "";

  const masterRows = await db.all(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name LIKE :pat`,
    { ":pat": `${p}%` }
  );

  const existingTables = new Set(
    masterRows.filter((r) => r.type === "table").map((r) => r.name)
  );
  const existingIndexes = new Set(
    masterRows.filter((r) => r.type === "index").map((r) => r.name)
  );
  const existingTriggers = new Set(
    masterRows.filter((r) => r.type === "trigger").map((r) => r.name)
  );

  const missingTables = TABLE_DEFINITIONS
    .map((t) => `${p}${t.table}`)
    .filter((name) => !existingTables.has(name));

  const missingIndexes = INDEX_DEFINITIONS
    .map((i) => `${p}${i.name}`)
    .filter((name) => !existingIndexes.has(name));

  const idemIdxName = `${p}uq_ticket_replies_idempotency`;
  const idemIdxRow = masterRows.find((r) => r.type === "index" && r.name === idemIdxName);
  if (
    idemIdxRow &&
    typeof idemIdxRow.sql === "string" &&
    idemIdxRow.sql.length > 0 &&
    !idemIdxRow.sql.toUpperCase().includes("COALESCE(SENDER_ID") &&
    !missingIndexes.includes(idemIdxName)
  ) {
    missingIndexes.push(idemIdxName);
  }

  const missingTriggers = TRIGGER_TEMPLATES
    .map((t) => `${p}${t.name}`)
    .filter((name) => !existingTriggers.has(name));

  const missingColumns = [];
  for (const colSpec of INCREMENTAL_COLUMNS) {
    const tblName = `${p}${colSpec.table}`;
    const tblRow = masterRows.find((r) => r.type === "table" && r.name === tblName);
    if (tblRow && typeof tblRow.sql === "string" && tblRow.sql.length > 0) {
      const colRegex = new RegExp(`\\b${colSpec.column}\\b`, "i");
      if (!colRegex.test(tblRow.sql)) {
        missingColumns.push(`${tblName}.${colSpec.column}`);
      }
    }
  }

  return {
    ok:
      missingTables.length === 0 &&
      missingIndexes.length === 0 &&
      missingTriggers.length === 0 &&
      missingColumns.length === 0,
    version: SCHEMA_VERSION,
    checksum: SCHEMA_CHECKSUM,
    expectedCounts: {
      tables: TABLE_DEFINITIONS.length,
      indexes: INDEX_DEFINITIONS.length,
      triggers: TRIGGER_TEMPLATES.length,
    },
    actualCounts: {
      tables: TABLE_DEFINITIONS.length - missingTables.length,
      indexes: INDEX_DEFINITIONS.length - missingIndexes.length,
      triggers: TRIGGER_TEMPLATES.length - missingTriggers.length,
    },
    missingTables,
    missingIndexes,
    missingTriggers,
    missingColumns,
  };
}
