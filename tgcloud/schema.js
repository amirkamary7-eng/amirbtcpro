// tgcloud/schema.js — Complete AmirBTC SQLite Schema for Telegram Serverless (Phase 1)
// Defines all 52 application tables from scripts/00-migrate.sql + 4 internal platform tables (56 total).
// Note: Foreign keys are not supported by Telegram Serverless runtime (PRAGMA foreign_keys = OFF)
// and are enforced via tgcloud/lib/fk-registry.js, tgcloud/lib/cascades.js, and SQLite triggers.

import {
  table,
  integer,
  text,
  real,
  boolean,
  json,
  index,
  uniqueIndex,
  unique,
  check,
  sql,
} from "sdk/db";

// ============================================================================
// SECTION 0: INTERNAL PLATFORM & SECURITY TABLES (4 Tables)
// ============================================================================

export const _immutableGuard = table("_immutable_guard", {
  id: integer("id").primaryKey().default(1),
  ledgerImmutable: integer("ledger_immutable").notNull().default(0),
  balanceDirectWriteForbidden: integer("balance_direct_write_forbidden").notNull().default(0),
  ledgerTriggerDepth: integer("ledger_trigger_depth").notNull().default(0),
}, (t) => ({
  singleRowChk: check("chk_immutable_guard_single_row", sql`${t.id} = 1`),
  ledgerImmutableChk: check("chk_ledger_immutable_zero", sql`${t.ledgerImmutable} = 0`),
  balanceDirectChk: check("chk_balance_direct_write_zero", sql`${t.balanceDirectWriteForbidden} = 0`),
  triggerDepthChk: check("chk_ledger_trigger_depth_nonneg", sql`${t.ledgerTriggerDepth} >= 0`),
}));

export const _systemSecrets = table("_system_secrets", {
  keyName: text("key_name").primaryKey(),
  secretVal: text("secret_val").notNull(),
  previousSecretVal: text("previous_secret_val"),
  keyVersion: integer("key_version").notNull().default(1),
  previousExpiresAt: integer("previous_expires_at", { mode: "timestamp" }),
  description: text("description"),
  rotatedAt: integer("rotated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

export const _s2sNonces = table("_s2s_nonces", {
  nonce: text("nonce").primaryKey(),
  action: text("action").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  expiresIdx: index("idx_s2s_nonces_expires").on(t.expiresAt),
}));

export const _schemaMigrations = table("_schema_migrations", {
  version: text("version").primaryKey(),
  name: text("name").notNull(),
  checksum: text("checksum").notNull(),
  status: text("status").notNull().default("applied"),
  appliedAt: integer("applied_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  rolledBackAt: integer("rolled_back_at", { mode: "timestamp" }),
});

// ============================================================================
// SECTION 1: CORE APPLICATION TABLES (52 Tables)
// ============================================================================

// 1. users
export const users = table("users", {
  telegramId: text("telegram_id").primaryKey(),
  username: text("username"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  lang: text("lang").default("fa"),
  channelJoined: boolean("channel_joined").default(false),
  channelVerifiedAt: integer("channel_verified_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
  lastActiveAt: integer("last_active_at", { mode: "timestamp" }),
  botJoinedAt: integer("bot_joined_at", { mode: "timestamp" }),
  miniAppOpenedAt: integer("mini_app_opened_at", { mode: "timestamp" }),
  isPremium: boolean("is_premium").default(false),
  betaPopupSeen: boolean("beta_popup_seen").notNull().default(false),
  createdByUpdateId: integer("created_by_update_id"),
}, (t) => ({
  lastActiveIdx: index("idx_users_last_active").on(t.lastActiveAt),
  createdAtIdx: index("idx_users_created_at").on(t.createdAt),
  channelJoinedIdx: index("idx_users_channel_joined").on(t.channelJoined).where(sql`channel_joined = 1`),
}));

// 2. admins
export const admins = table("admins", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  telegramId: text("telegram_id").notNull().unique(),
  role: text("role").notNull().default("admin"),
  permissions: json("permissions").notNull().default([]),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  telegramIdIdx: index("idx_admins_telegram_id").on(t.telegramId),
  activeIdx: index("idx_admins_active").on(t.active),
}));

// 3. app_content
export const appContent = table("app_content", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  sections: json("sections").notNull().default([]),
  titleEn: text("title_en"),
  sectionsEn: json("sections_en").notNull().default([]),
  version: text("version").default("1.0.0"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
  updatedBy: text("updated_by"),
});

// 4. alert_config
export const alertConfig = table("alert_config", {
  alertType: text("alert_type").primaryKey(),
  isEnabled: boolean("is_enabled").notNull().default(true),
  freePerDay: integer("free_per_day").notNull().default(3),
  costPerExtra: integer("cost_per_extra").notNull().default(5),
  premiumFreePerDay: integer("premium_free_per_day").notNull().default(10),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

// 5. alert_quota
export const alertQuota = table("alert_quota", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  alertType: text("alert_type").notNull().default("price_alert"),
  usedCount: integer("used_count").notNull().default(0),
  quotaDate: text("quota_date").notNull().default(sql`(date('now'))`),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqUserTypeDate: unique("uq_alert_quota_user_type_date").on(t.userId, t.alertType, t.quotaDate),
  userDateIdx: index("idx_alert_quota_user_date").on(t.userId, t.alertType, t.quotaDate),
}));

// 6. analyses
export const analyses = table("analyses", {
  id: text("id").primaryKey(),
  coin: text("coin").notNull(),
  timeframe: text("timeframe").notNull().default("1d"),
  image: text("image").default(""),
  text: text("text").notNull(),
  title: text("title").default(""),
  supportLevel: text("support_level").default(""),
  currentPrice: text("current_price").default(""),
  resistanceLevel: text("resistance_level").default(""),
  viewsCount: integer("views_count").notNull().default(0),
  featured: boolean("featured").notNull().default(false),
  category: text("category").notNull().default("crypto"),
  author: text("author").notNull().default(""),
  authorId: text("author_id").default(""),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  createdAtIdx: index("idx_analyses_created_at").on(t.createdAt),
  featuredIdx: index("idx_analyses_featured").on(t.featured).where(sql`featured = 1`),
}));

// 7. calendar_reminders
export const calendarReminders = table("calendar_reminders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  eventKey: text("event_key").notNull(),
  eventTitle: text("event_title").default(""),
  eventCountry: text("event_country").default(""),
  eventTimestamp: integer("event_timestamp", { mode: "timestamp" }),
  leadMinutes: integer("lead_minutes").notNull().default(60),
  firedAt: integer("fired_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqUserEvent: unique("uq_cal_reminders_user_event").on(t.userId, t.eventKey),
  userIdx: index("idx_cal_reminders_user").on(t.userId),
  pendingIdx: index("idx_cal_reminders_pending").on(t.eventTimestamp).where(sql`fired_at IS NULL`),
}));

// 8. campaigns
export const campaigns = table("campaigns", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  startDate: integer("start_date", { mode: "timestamp" }),
  endDate: integer("end_date", { mode: "timestamp" }),
  status: text("status").notNull().default("active"),
  priority: integer("priority").notNull().default(0),
  appliesToWheel: boolean("applies_to_wheel").notNull().default(false),
  appliesToReferral: boolean("applies_to_referral").notNull().default(false),
  appliesToMission: boolean("applies_to_mission").notNull().default(false),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  statusIdx: index("idx_campaigns_status").on(t.status, t.priority),
}));

// 9. deleted_users
export const deletedUsers = table("deleted_users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  telegramId: text("telegram_id").notNull().unique(),
  previousInviterId: text("previous_inviter_id"),
  deletedAt: integer("deleted_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  cooldownUntil: integer("cooldown_until", { mode: "timestamp" }).notNull().default(sql`(unixepoch() + 1296000)`),
}, (t) => ({
  tgIdUniqIdx: uniqueIndex("idx_deleted_users_telegram_id_uniq").on(t.telegramId),
}));

// 10. exchange_campaigns
export const exchangeCampaigns = table("exchange_campaigns", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  exchangeName: text("exchange_name").notNull(),
  requiredVolume: real("required_volume").notNull().default(0),
  rewardLevel: text("reward_level").notNull().default("VIP"),
  lifetime: boolean("lifetime").notNull().default(true),
  startsAt: integer("starts_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  endsAt: integer("ends_at", { mode: "timestamp" }),
  active: boolean("active").notNull().default(true),
  referralCode: text("referral_code"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  rewardLevelChk: check("chk_ec_reward_level", sql`${t.rewardLevel} IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')`),
  exchangeIdx: index("idx_ec_exchange").on(t.exchangeName),
  activeIdx: index("idx_ec_active").on(t.active),
  refcodeIdx: index("idx_ec_refcode").on(t.referralCode),
}));

// 11. promo_campaigns
export const promoCampaigns = table("promo_campaigns", {
  id: text("id").primaryKey(),
  titleFa: text("title_fa").notNull(),
  titleEn: text("title_en").notNull(),
  summaryFa: text("summary_fa"),
  summaryEn: text("summary_en"),
  bodyFa: text("body_fa").notNull().default(""),
  bodyEn: text("body_en").notNull().default(""),
  imageUrl: text("image_url"),
  registrationUrl: text("registration_url"),
  startsAt: integer("starts_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  endsAt: integer("ends_at", { mode: "timestamp" }),
  status: text("status").notNull().default("DRAFT"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  statusChk: check("chk_promo_campaigns_status", sql`${t.status} IN ('DRAFT', 'PUBLISHED', 'STOPPED', 'DELETED')`),
  listIdx: index("idx_promo_campaigns_list").on(t.startsAt).where(sql`status IN ('PUBLISHED', 'STOPPED')`),
}));

// 12. membership_admins
export const membershipAdmins = table("membership_admins", {
  id: text("id").primaryKey(),
  telegramId: text("telegram_id").notNull().unique(),
  username: text("username"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  role: text("role").notNull().default("ADMIN"),
  active: boolean("active").notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  tgidIdx: index("idx_ma_tgid").on(t.telegramId),
  roleIdx: index("idx_ma_role").on(t.role),
}));

// 13. membership_audit_logs
export const membershipAuditLogs = table("membership_audit_logs", {
  id: text("id").primaryKey(),
  adminId: text("admin_id").notNull(),
  adminUsername: text("admin_username"),
  targetTelegramId: text("target_telegram_id"),
  requestId: text("request_id"),
  action: text("action").notNull(),
  levelBefore: text("level_before"),
  levelAfter: text("level_after"),
  statusBefore: text("status_before"),
  statusAfter: text("status_after"),
  detail: text("detail"),
  ip: text("ip"),
  requirementId: text("requirement_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  adminIdx: index("idx_mal_admin").on(t.adminId),
  targetIdx: index("idx_mal_target").on(t.targetTelegramId),
  actionIdx: index("idx_mal_action").on(t.action),
  createdIdx: index("idx_mal_created").on(t.createdAt),
  reqIdx: index("idx_mal_requirement").on(t.requirementId).where(sql`requirement_id IS NOT NULL`),
}));

// 14. membership_requests
export const membershipRequests = table("membership_requests", {
  id: text("id").primaryKey(),
  telegramId: text("telegram_id").notNull(),
  exchangeName: text("exchange_name").notNull(),
  exchangeUid: text("exchange_uid").notNull(),
  status: text("status").notNull().default("PENDING"),
  note: text("note"),
  adminNote: text("admin_note"),
  submittedAt: integer("submitted_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
  reviewedBy: text("reviewed_by"),
  campaignId: text("campaign_id"),
  verificationStatus: text("verification_status").notNull().default("NONE"),
  verificationData: text("verification_data"),
  verifiedAt: integer("verified_at", { mode: "timestamp" }),
  rulesVersion: integer("rules_version"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  statusChk: check("chk_mr_status", sql`${t.status} IN ('PENDING', 'APPROVED', 'REJECTED')`),
  vstatusChk: check("chk_mr_vstatus", sql`${t.verificationStatus} IN ('NONE', 'PENDING', 'VERIFIED', 'FAILED', 'EXPIRED')`),
  tgidIdx: index("idx_mr_tgid").on(t.telegramId),
  uidIdx: index("idx_mr_uid").on(t.exchangeUid),
  statusIdx: index("idx_mr_status").on(t.status),
  submittedIdx: index("idx_mr_submitted").on(t.submittedAt),
  campaignIdx: index("idx_mr_campaign").on(t.campaignId),
  vstatusIdx: index("idx_mr_vstatus").on(t.verificationStatus),
  rulesVerIdx: index("idx_mr_rules_version").on(t.rulesVersion).where(sql`rules_version IS NOT NULL`),
}));

// 15. membership_requirements
export const membershipRequirements = table("membership_requirements", {
  id: text("id").primaryKey(),
  version: integer("version").notNull().unique(),
  label: text("label").notNull(),
  exchangeName: text("exchange_name").notNull(),
  exchangeRegisterUrl: text("exchange_register_url").notNull(),
  uidLabel: text("uid_label").notNull(),
  referralCode: text("referral_code"),
  requiresFirstTrade: boolean("requires_first_trade").notNull().default(false),
  requiredVolume: real("required_volume").notNull().default(0),
  rewardLevel: text("reward_level").notNull().default("PREMIUM"),
  gracePeriodDays: integer("grace_period_days").notNull().default(14),
  status: text("status").notNull().default("DRAFT"),
  effectiveAt: integer("effective_at", { mode: "timestamp" }),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  rewardLevelChk: check("chk_mreq_reward_level", sql`${t.rewardLevel} IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')`),
  statusChk: check("chk_mreq_status", sql`${t.status} IN ('DRAFT', 'ACTIVE', 'ARCHIVED')`),
  uqActiveIdx: uniqueIndex("uq_membership_req_active").on(t.status).where(sql`status = 'ACTIVE'`),
  statusIdx: index("idx_membership_req_status").on(t.status),
  exchangeIdx: index("idx_membership_req_exchange").on(t.exchangeName),
  versionIdx: index("idx_membership_req_version").on(t.version),
}));

// 16. membership_rule_acceptances
export const membershipRuleAcceptances = table("membership_rule_acceptances", {
  id: text("id").primaryKey(),
  telegramId: text("telegram_id").notNull(),
  rulesVersion: integer("rules_version").notNull(),
  requestId: text("request_id"),
  acceptedAt: integer("accepted_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  ip: text("ip"),
  userAgent: text("user_agent"),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqUserVersionIdx: uniqueIndex("uq_acceptance_user_version").on(t.telegramId, t.rulesVersion),
  tgidIdx: index("idx_acceptance_telegram_id").on(t.telegramId),
  rulesVerIdx: index("idx_acceptance_rules_version").on(t.rulesVersion),
}));

// 17. membership_rules
export const membershipRules = table("membership_rules", {
  id: text("id").primaryKey(),
  version: integer("version").notNull().unique(),
  title: text("title").notNull(),
  bodyMarkdown: text("body_markdown").notNull(),
  summary: text("summary"),
  titleEn: text("title_en"),
  bodyMarkdownEn: text("body_markdown_en"),
  summaryEn: text("summary_en"),
  status: text("status").notNull().default("DRAFT"),
  effectiveAt: integer("effective_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  createdBy: text("created_by"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  statusChk: check("chk_mrules_status", sql`${t.status} IN ('DRAFT', 'ACTIVE', 'ARCHIVED')`),
  uqActiveIdx: uniqueIndex("uq_membership_rules_active").on(t.status).where(sql`status = 'ACTIVE'`),
  statusIdx: index("idx_membership_rules_status").on(t.status),
  versionIdx: index("idx_membership_rules_version").on(t.version),
}));

// 18. membership_users
export const membershipUsers = table("membership_users", {
  id: text("id").primaryKey(),
  telegramId: text("telegram_id").notNull().unique(),
  username: text("username"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  membershipLevel: text("membership_level").notNull().default("FREE"),
  membershipStatus: text("membership_status").notNull().default("INACTIVE"),
  membershipSource: text("membership_source").notNull().default("MANUAL"),
  approvedBy: text("approved_by"),
  approvedAt: integer("approved_at", { mode: "timestamp" }),
  expireAt: integer("expire_at", { mode: "timestamp" }),
  premiumBadgeEnabled: boolean("premium_badge_enabled").notNull().default(true),
  referralCode: text("referral_code"),
  referralVerifiedAt: integer("referral_verified_at", { mode: "timestamp" }),
  profileMeta: text("profile_meta"),
  welcomeShown: boolean("welcome_shown").notNull().default(false),
  currentRequirementId: text("current_requirement_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  levelChk: check("chk_mu_level", sql`${t.membershipLevel} IN ('FREE', 'VIP', 'PREMIUM', 'ELITE')`),
  statusChk: check("chk_mu_status", sql`${t.membershipStatus} IN ('INACTIVE', 'PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED', 'EXPIRED')`),
  sourceChk: check("chk_mu_source", sql`${t.membershipSource} IN ('MANUAL', 'EXCHANGE', 'GIVEAWAY', 'SUBSCRIPTION', 'PARTNER')`),
  statusIdx: index("idx_mu_status").on(t.membershipStatus),
  levelIdx: index("idx_mu_level").on(t.membershipLevel),
  sourceIdx: index("idx_mu_source").on(t.membershipSource),
  tgidIdx: index("idx_mu_tgid").on(t.telegramId),
  refcodeIdx: index("idx_mu_refcode").on(t.referralCode),
  currentReqIdx: index("idx_mu_current_req").on(t.currentRequirementId).where(sql`current_requirement_id IS NOT NULL`),
}));

// 19. mission_progress
export const missionProgress = table("mission_progress", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  missionId: text("mission_id").notNull(),
  progressCount: integer("progress_count").notNull().default(0),
  targetCount: integer("target_count").notNull().default(1),
  completed: boolean("completed").notNull().default(false),
  rewarded: boolean("rewarded").notNull().default(false),
  dailyDate: text("daily_date").notNull().default(sql`(date('now'))`),
  weekStart: text("week_start"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqUserMissionDay: unique("uq_mission_progress_user_mission_day").on(t.userId, t.missionId, t.dailyDate),
  userIdx: index("idx_mission_progress_user").on(t.userId, t.dailyDate),
  completedIdx: index("idx_mission_progress_completed").on(t.userId, t.completed, t.dailyDate),
  weekUniqIdx: uniqueIndex("idx_mission_progress_week").on(t.userId, t.missionId, t.weekStart).where(sql`week_start IS NOT NULL`),
  weekUserIdx: index("idx_mission_progress_week_user").on(t.userId, t.weekStart).where(sql`week_start IS NOT NULL`),
}));

// 20. news_articles
export const newsArticles = table("news_articles", {
  id: text("id").primaryKey(),
  url: text("url").notNull().unique(),
  title: text("title").notNull(),
  titleEn: text("title_en"),
  source: text("source"),
  category: text("category").default("crypto"),
  summary: text("summary"),
  sentiment: text("sentiment").default("neutral"),
  impact: text("impact").default("low"),
  impactReason: text("impact_reason"),
  coins: text("coins"),
  provider: text("provider"),
  analyzedAt: integer("analyzed_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
  createdAt: integer("created_at", { mode: "timestamp" }).default(sql`(unixepoch())`),
  pubDate: integer("pub_date", { mode: "timestamp" }),
}, (t) => ({
  urlIdx: index("idx_news_articles_url").on(t.url),
  createdIdx: index("idx_news_articles_created").on(t.createdAt),
  pubDateIdx: index("idx_news_articles_pub_date").on(t.pubDate),
}));

// 21. notification_broadcasts
export const notificationBroadcasts = table("notification_broadcasts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adminId: text("admin_id").notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  category: text("category").notNull().default("announcement"),
  priority: text("priority").notNull().default("medium"),
  channel: text("channel").notNull().default("both"),
  targetType: text("target_type").notNull().default("all"),
  targetValue: json("target_value").default({}),
  scheduledAt: integer("scheduled_at", { mode: "timestamp" }),
  sentAt: integer("sent_at", { mode: "timestamp" }),
  status: text("status").notNull().default("pending"),
  totalSent: integer("total_sent").notNull().default(0),
  totalDelivered: integer("total_delivered").notNull().default(0),
  totalRead: integer("total_read").notNull().default(0),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  lastProcessedUserId: text("last_processed_user_id"),
  batchSize: integer("batch_size").notNull().default(5),
  batchDelayMs: integer("batch_delay_ms").notNull().default(500),
  claimedAt: integer("claimed_at", { mode: "timestamp" }),
}, (t) => ({
  statusIdx: index("idx_notif_broadcasts_status").on(t.status, t.scheduledAt),
  staleIdx: index("idx_notif_broadcasts_stale").on(t.claimedAt).where(sql`status = 'sending'`),
}));

// 22. notification_templates
export const notificationTemplates = table("notification_templates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  key: text("key").notNull().unique(),
  category: text("category").notNull().default("system"),
  titleFa: text("title_fa"),
  titleEn: text("title_en"),
  bodyFa: text("body_fa"),
  bodyEn: text("body_en"),
  icon: text("icon"),
  actionUrl: text("action_url"),
  priority: text("priority").notNull().default("medium"),
  channel: text("channel").notNull().default("mini_app"),
  variables: json("variables").default([]),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

// 23. profile_cosmetics
export const profileCosmetics = table("profile_cosmetics", {
  id: text("id").primaryKey(),
  cosmeticKey: text("cosmetic_key").notNull().unique(),
  title: text("title").notNull(),
  description: text("description"),
  rarity: text("rarity").notNull().default("common"),
  type: text("type").notNull().default("aura"),
  tokenCost: integer("token_cost").notNull().default(100),
  premiumRequired: boolean("premium_required").notNull().default(true),
  active: boolean("active").notNull().default(true),
  previewUrl: text("preview_url"),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  rarityChk: check("chk_cosmetics_rarity", sql`${t.rarity} IN ('common', 'rare', 'epic', 'legendary', 'mythic')`),
  typeChk: check("chk_cosmetics_type", sql`${t.type} IN ('aura', 'frame', 'background', 'badge_overlay', 'effect')`),
  activeIdx: index("idx_cosmetics_active").on(t.active),
  rarityIdx: index("idx_cosmetics_rarity").on(t.rarity),
}));

// 24. reward_emergency_controls
export const rewardEmergencyControls = table("reward_emergency_controls", {
  id: integer("id").primaryKey().default(1),
  disableWheel: boolean("disable_wheel").notNull().default(false),
  disableReferralRewards: boolean("disable_referral_rewards").notNull().default(false),
  disableMissionRewards: boolean("disable_mission_rewards").notNull().default(false),
  disableCampaigns: boolean("disable_campaigns").notNull().default(false),
  disableRewardEngine: boolean("disable_reward_engine").notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  singleRowChk: check("reward_emergency_single_row", sql`${t.id} = 1`),
}));

// 25. reward_library
export const rewardLibrary = table("reward_library", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  rewardType: text("reward_type").notNull().default("token"),
  amount: integer("amount").notNull().default(0),
  icon: text("icon"),
  imageUrl: text("image_url"),
  description: text("description"),
  category: text("category").default("general"),
  isActive: boolean("is_active").notNull().default(true),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  activeIdx: index("idx_reward_library_active").on(t.isActive, t.category),
}));

// 26. reward_purchases
export const rewardPurchases = table("reward_purchases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  rewardType: text("reward_type").notNull().default("vpn"),
  planId: text("plan_id"),
  planName: text("plan_name"),
  vpnGb: integer("vpn_gb"),
  costAb: integer("cost_ab").notNull(),
  durationDays: integer("duration_days").notNull().default(7),
  status: text("status").notNull().default("pending"),
  trackingId: text("tracking_id"),
  txRefId: text("tx_ref_id"),
  vpnLink: text("vpn_link"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  fulfilledAt: integer("fulfilled_at", { mode: "timestamp" }),
  fulfilledBy: text("fulfilled_by"),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  userIdx: index("idx_rp_user").on(t.userId, t.createdAt),
  statusIdx: index("idx_rp_status").on(t.status, t.createdAt),
  trackingIdx: index("idx_rp_tracking").on(t.trackingId),
  userPlanStatusIdx: index("idx_rp_user_plan_status").on(t.userId, t.planId, t.status, t.createdAt),
  uqPendingPlanIdx: uniqueIndex("uq_rp_pending_plan").on(t.userId, t.rewardType, t.vpnGb).where(sql`status = 'pending'`),
}));

// 27. wheel_config
export const wheelConfig = table("wheel_config", {
  id: integer("id").primaryKey().default(1),
  isEnabled: boolean("is_enabled").notNull().default(true),
  dailySpinEnabled: boolean("daily_spin_enabled").notNull().default(true),
  referralSpinEnabled: boolean("referral_spin_enabled").notNull().default(false),
  missionSpinEnabled: boolean("mission_spin_enabled").notNull().default(false),
  premiumSpinEnabled: boolean("premium_spin_enabled").notNull().default(true),
  campaignSpinEnabled: boolean("campaign_spin_enabled").notNull().default(true),
  maintenanceMode: boolean("maintenance_mode").notNull().default(false),
  segmentCount: integer("segment_count").notNull().default(8),
  version: text("version").notNull().default("1.0.0"),
  theme: text("theme").notNull().default("default"),
  maxSpinsPerUser: integer("max_spins_per_user").notNull().default(3),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(0),
  maxRewardPerDay: integer("max_reward_per_day").notNull().default(1000),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  singleRowChk: check("wheel_config_single_row", sql`${t.id} = 1`),
}));

// 28. wheel_rewards
export const wheelRewards = table("wheel_rewards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  rewardType: text("reward_type").notNull(),
  rewardAmount: integer("reward_amount").notNull().default(0),
  rewardLabel: text("reward_label"),
  weight: integer("weight").notNull().default(1),
  isActive: boolean("is_active").notNull().default(true),
  campaignId: text("campaign_id"),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  activeIdx: index("idx_wheel_rewards_active").on(t.isActive, t.campaignId),
}));

// 29. wheel_spins
export const wheelSpins = table("wheel_spins", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  spinType: text("spin_type").notNull().default("daily"),
  source: text("source").notNull().default("daily_free"),
  status: text("status").notNull().default("available"),
  campaignId: text("campaign_id"),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
  usedAt: integer("used_at", { mode: "timestamp" }),
  spinDate: text("spin_date").notNull().default(sql`(date('now'))`),
}, (t) => ({
  userIdx: index("idx_wheel_spins_user").on(t.userId, t.status),
}));

// 30. ad_campaigns
export const adCampaigns = table("ad_campaigns", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  title: text("title").notNull(),
  status: text("status").notNull().default("draft"),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  typeChk: check("chk_ad_campaigns_type", sql`${t.type} IN ('channel_join','popup','message')`),
  statusChk: check("chk_ad_campaigns_status", sql`${t.status} IN ('draft','active','paused','archived')`),
  typeStatusIdx: index("idx_ad_campaigns_type_status").on(t.type, t.status, t.sortOrder),
}));

// 31. referrals
export const referrals = table("referrals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  inviterId: text("inviter_id").notNull(),
  inviteeId: text("invitee_id").notNull().unique(),
  channelVerified: boolean("channel_verified").notNull().default(false),
  rewarded: boolean("rewarded").notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  status: text("status").notNull().default("active"),
  metadata: json("metadata").default({}),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  source: text("source").notNull().default("direct"),
  campaignId: text("campaign_id"),
}, (t) => ({
  inviterCreatedIdx: index("idx_referrals_inviter_created").on(t.inviterId, t.createdAt),
  statusIdx: index("idx_referrals_status").on(t.status),
  campaignIdx: index("idx_referrals_campaign").on(t.campaignId),
  inviteeIdx: index("idx_referrals_invitee").on(t.inviteeId),
  inviterIdx: index("idx_referrals_inviter").on(t.inviterId),
}));

// 32. token_balances (Managed exclusively by trg_token_tx_after_insert)
export const tokenBalances = table("token_balances", {
  userId: text("user_id").primaryKey(),
  balance: integer("balance").notNull().default(0),
  seq: integer("seq").notNull().default(0),
  lastTxId: integer("last_tx_id").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  nonNegativeChk: check("chk_token_balances_non_negative", sql`${t.balance} >= 0`),
  ledgerOriginChk: check("chk_token_balances_ledger_origin", sql`(${t.seq} = 0 AND ${t.balance} = 0 AND ${t.lastTxId} = 0) OR (${t.seq} > 0 AND ${t.lastTxId} > 0)`),
}));

// 33. token_transactions (Immutable Financial Ledger — Single Source of Truth)
export const tokenTransactions = table("token_transactions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  amount: integer("amount").notNull(),
  txType: text("tx_type").notNull(),
  description: text("description"),
  refId: text("ref_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  status: text("status").notNull().default("completed"),
  source: text("source").notNull().default("system"),
  metadata: json("metadata").default({}),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  nonZeroAmountChk: check("chk_token_tx_non_zero", sql`${t.amount} != 0`),
  statusChk: check("chk_token_tx_status", sql`${t.status} IN ('pending', 'completed', 'failed', 'cancelled')`),
  userCreatedIdx: index("idx_token_tx_user_created").on(t.userId, t.createdAt),
  typeIdx: index("idx_token_tx_type").on(t.userId, t.txType),
  statusIdx: index("idx_token_tx_status").on(t.userId, t.status),
  userTransactionsCreatedIdx: index("idx_token_transactions_user_created").on(t.userId, t.createdAt),
  uqUserTypeRefIdx: uniqueIndex("idx_token_tx_user_type_ref").on(t.userId, t.txType, t.refId).where(sql`ref_id IS NOT NULL AND status = 'completed'`),
  uqGlobalRefIdx: uniqueIndex("uq_token_tx_ref_id").on(t.refId).where(sql`ref_id IS NOT NULL`),
}));

// 34. token_transactions_archive
export const tokenTransactionsArchive = table("token_transactions_archive", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  originalTxId: integer("original_tx_id").notNull().unique(),
  accountTombstoneId: text("account_tombstone_id").notNull(),
  amount: integer("amount").notNull(),
  txType: text("tx_type").notNull(),
  source: text("source").notNull().default("system"),
  status: text("status").notNull().default("completed"),
  description: text("description"),
  refId: text("ref_id"),
  metadata: json("metadata").default({}),
  originalCreatedAt: integer("original_created_at", { mode: "timestamp" }).notNull(),
  archivedAt: integer("archived_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  tombstoneIdx: index("idx_tt_archive_tombstone").on(t.accountTombstoneId),
  typeIdx: index("idx_tt_archive_type").on(t.txType),
  archivedAtIdx: index("idx_tt_archive_archived_at").on(t.archivedAt),
}));

// 35. claimed_referral_pairs
export const claimedReferralPairs = table("claimed_referral_pairs", {
  pairHash: text("pair_hash").primaryKey(),
  claimType: text("claim_type").notNull().default("pair"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  createdIdx: index("idx_claimed_referral_pairs_created").on(t.createdAt),
}));

// 36. pending_refunds
export const pendingRefunds = table("pending_refunds", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  amount: integer("amount").notNull(),
  refundRefId: text("refund_ref_id").notNull(),
  originalRefId: text("original_ref_id"),
  source: text("source").notNull().default("alert"),
  description: text("description"),
  metadata: json("metadata").default({}),
  status: text("status").notNull().default("pending"),
  retryCount: integer("retry_count").notNull().default(0),
  lastRetryAt: integer("last_retry_at", { mode: "timestamp" }),
  claimToken: text("claim_token"),
  claimedAt: integer("claimed_at", { mode: "timestamp" }),
  nextRetryAt: integer("next_retry_at", { mode: "timestamp" }),
  lastError: text("last_error"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqRefIdPendingIdx: uniqueIndex("idx_pending_refunds_ref_id").on(t.refundRefId).where(sql`status = 'pending'`),
  statusCreatedIdx: index("idx_pending_refunds_status_created").on(t.status, t.createdAt),
}));

// 37. watchlist_items
export const watchlistItems = table("watchlist_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  symbol: text("symbol").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  userIdIdx: index("idx_watchlist_items_user_id").on(t.userId),
}));

// 38. promo_campaign_registrations
export const promoCampaignRegistrations = table("promo_campaign_registrations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  campaignId: text("campaign_id").notNull(),
  telegramId: text("telegram_id").notNull(),
  registeredAt: integer("registered_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqCampaignUser: unique("uq_pcr_campaign_telegram").on(t.campaignId, t.telegramId),
  userIdx: index("idx_pcr_user").on(t.telegramId),
}));

// 39. price_alerts
export const priceAlerts = table("price_alerts", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  symbol: text("symbol").notNull(),
  price: real("price").notNull(),
  direction: text("direction").notNull().default("above"),
  status: text("status").notNull().default("active"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  triggeredAt: integer("triggered_at", { mode: "timestamp" }),
  lastPrice: real("last_price"),
  lastCheckedAt: integer("last_checked_at", { mode: "timestamp" }),
  lastTriggerPrice: real("last_trigger_price"),
  triggerRef: text("trigger_ref"),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  userStatusIdx: index("idx_price_alerts_user_status").on(t.userId, t.status),
  dedupUniqIdx: uniqueIndex("idx_price_alerts_dedup_unique").on(t.userId, t.symbol, t.price, t.direction).where(sql`status = 'active'`),
  statusCreatedIdx: index("idx_price_alerts_status_created").on(t.status, t.createdAt),
  statusSymbolIdx: index("idx_price_alerts_status_symbol").on(t.status, t.symbol),
}));

// 40. notifications
export const notifications = table("notifications", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  type: text("type").notNull(),
  title: text("title").notNull().default(""),
  message: text("message").notNull().default(""),
  metadata: json("metadata"),
  readStatus: boolean("read_status").notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  priority: text("priority").notNull().default("medium"),
  category: text("category").notNull().default("system"),
  channel: text("channel").notNull().default("mini_app"),
  status: text("status").notNull().default("delivered"),
  archived: boolean("archived").notNull().default(false),
  actionUrl: text("action_url"),
  icon: text("icon"),
  readAt: integer("read_at", { mode: "timestamp" }),
  expiresAt: integer("expires_at", { mode: "timestamp" }),
}, (t) => ({
  userCreatedIdx: index("idx_notifications_user_created").on(t.userId, t.createdAt),
  userUnreadIdx: index("idx_notifications_user_unread").on(t.userId).where(sql`read_status = 0`),
  userActiveIdx: index("idx_notifications_user_active").on(t.userId, t.createdAt).where(sql`deleted_at IS NULL`),
  categoryIdx: index("idx_notif_category").on(t.category),
  priorityIdx: index("idx_notif_priority").on(t.priority),
  userUnreadActiveIdx: index("idx_notif_user_unread_active").on(t.userId).where(sql`read_status = 0 AND deleted_at IS NULL`),
}));

// 41. notification_settings
export const notificationSettings = table("notification_settings", {
  userId: text("user_id").primaryKey(),
  analysis: boolean("analysis").notNull().default(true),
  calendar: boolean("calendar").notNull().default(false),
  priceAlert: boolean("price_alert").notNull().default(false),
  market: boolean("market").notNull().default(false),
  news: boolean("news").notNull().default(false),
  referral: boolean("referral").notNull().default(false),
  reward: boolean("reward").notNull().default(false),
  ticket: boolean("ticket").notNull().default(false),
  system: boolean("system").notNull().default(false),
  marketing: boolean("marketing").notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  chReferral: text("ch_referral").notNull().default("mini_app"),
  chWallet: text("ch_wallet").notNull().default("both"),
  chPriceAlert: text("ch_price_alert").notNull().default("both"),
  chAnalysis: text("ch_analysis").notNull().default("both"),
  chBreakingNews: text("ch_breaking_news").notNull().default("both"),
  chAnnouncements: text("ch_announcements").notNull().default("mini_app"),
  chPromotions: text("ch_promotions").notNull().default("none"),
  chChallenges: text("ch_challenges").notNull().default("mini_app"),
  chTickets: text("ch_tickets").notNull().default("both"),
  chCalendar: text("ch_calendar").notNull().default("both"),
  chNews: text("ch_news").notNull().default("both"),
  chMarket: text("ch_market").notNull().default("both"),
  chWheel: text("ch_wheel").notNull().default("mini_app"),
  chMission: text("ch_mission").notNull().default("both"),
  chSecurity: text("ch_security").notNull().default("both"),
  chSystem: text("ch_system").notNull().default("mini_app"),
});

// 42. notification_queue
export const notificationQueue = table("notification_queue", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  notificationId: text("notification_id").notNull(),
  userId: text("user_id").notNull(),
  channel: text("channel").notNull().default("mini_app"),
  priority: text("priority").notNull().default("medium"),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  nextRetryAt: integer("next_retry_at", { mode: "timestamp" }),
  payload: json("payload").default({}),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  processedAt: integer("processed_at", { mode: "timestamp" }),
  telegramMessageId: integer("telegram_message_id"),
  claimedAt: integer("claimed_at", { mode: "timestamp" }),
  claimToken: text("claim_token"),
}, (t) => ({
  uqNotifUser: unique("uq_notification_queue_dedup").on(t.notificationId, t.userId),
  pendingIdx: index("idx_notif_queue_pending").on(t.status, t.priority, t.nextRetryAt).where(sql`status = 'pending'`),
  processingIdx: index("idx_notif_queue_processing").on(t.claimedAt).where(sql`status = 'processing'`),
}));

// 43. daily_checkin_streaks
export const dailyCheckinStreaks = table("daily_checkin_streaks", {
  userId: text("user_id").primaryKey(),
  streakDay: integer("streak_day").notNull().default(0),
  lastClaimDate: text("last_claim_date").notNull().default("1970-01-01"),
  cycleCount: integer("cycle_count").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  lastClaimIdx: index("idx_checkin_streaks_last_claim").on(t.lastClaimDate),
}));

// 44. tickets
export const tickets = table("tickets", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  userName: text("user_name").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  status: text("status").notNull().default("open"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  userIdIdx: index("idx_tickets_user_id").on(t.userId),
}));

// 45. ticket_replies
export const ticketReplies = table("ticket_replies", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ticketId: text("ticket_id").notNull(),
  senderType: text("sender_type").notNull(),
  senderId: text("sender_id"),
  message: text("message").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  idempotencyKey: text("idempotency_key"),
}, (t) => ({
  ticketIdIdx: index("idx_ticket_replies_ticket_id").on(t.ticketId),
  uqIdempotencyIdx: uniqueIndex("uq_ticket_replies_idempotency")
    .on(t.ticketId, t.senderType, sql`COALESCE(${t.senderId}, '')`, t.idempotencyKey)
    .where(sql`idempotency_key IS NOT NULL`),
}));

// 46. referral_reward_tiers
export const referralRewardTiers = table("referral_reward_tiers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  inviteCount: integer("invite_count").notNull().unique(),
  rewardLibraryId: integer("reward_library_id"),
  tokenAmount: integer("token_amount").notNull().default(0),
  bonusSpins: integer("bonus_spins").notNull().default(0),
  campaignId: text("campaign_id"),
  isEnabled: boolean("is_enabled").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  countIdx: index("idx_referral_tiers_count").on(t.inviteCount, t.isEnabled),
}));

// 47. mission_rewards
export const missionRewards = table("mission_rewards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  missionId: text("mission_id").notNull().unique(),
  missionName: text("mission_name").notNull(),
  rewardLibraryId: integer("reward_library_id"),
  tokenAmount: integer("token_amount").notNull().default(0),
  bonusSpins: integer("bonus_spins").notNull().default(0),
  campaignId: text("campaign_id"),
  isEnabled: boolean("is_enabled").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  enabledIdx: index("idx_mission_rewards_enabled").on(t.isEnabled, t.sortOrder),
}));

// 48. ad_channels
export const adChannels = table("ad_channels", {
  id: text("id").primaryKey(),
  campaignId: text("campaign_id").notNull(),
  channelUsername: text("channel_username").notNull(),
  channelTitle: text("channel_title").notNull(),
  joinUrl: text("join_url").notNull(),
  displayOrder: integer("display_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  activeIdx: index("idx_ad_channels_active").on(t.isActive, t.displayOrder),
  uqUsernameIdx: uniqueIndex("uq_ad_channels_username").on(sql`lower(${t.channelUsername})`).where(sql`is_active = 1`),
}));

// 49. ad_popups
export const adPopups = table("ad_popups", {
  id: text("id").primaryKey(),
  campaignId: text("campaign_id").notNull(),
  title: text("title").notNull(),
  bodyText: text("body_text").notNull(),
  buttonLabel: text("button_label").notNull().default(""),
  buttonUrl: text("button_url").notNull().default(""),
  imageUrl: text("image_url").notNull().default(""),
  displayOrder: integer("display_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  cooldownSeconds: integer("cooldown_seconds").notNull().default(86400),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  activeIdx: index("idx_ad_popups_active").on(t.isActive, t.displayOrder),
}));

// 50. ad_messages
export const adMessages = table("ad_messages", {
  id: text("id").primaryKey(),
  campaignId: text("campaign_id").notNull(),
  title: text("title").notNull(),
  bodyText: text("body_text").notNull(),
  buttonLabel: text("button_label").notNull().default(""),
  buttonUrl: text("button_url").notNull().default(""),
  imageUrl: text("image_url").notNull().default(""),
  destinations: text("destinations").notNull().default("both"),
  targetAudience: text("target_audience").notNull().default("all"),
  isActive: boolean("is_active").notNull().default(true),
  lastProcessedAt: integer("last_processed_at", { mode: "timestamp" }),
  broadcastId: text("broadcast_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  destChk: check("chk_ad_messages_destinations", sql`${t.destinations} IN ('mini_app','telegram','both')`),
  audienceChk: check("chk_ad_messages_audience", sql`${t.targetAudience} IN ('free','premium','all')`),
  activeIdx: index("idx_ad_messages_active").on(t.isActive, t.targetAudience),
}));

// 51. wheel_history
export const wheelHistory = table("wheel_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  spinId: integer("spin_id"),
  rewardType: text("reward_type").notNull(),
  rewardAmount: integer("reward_amount").notNull().default(0),
  rewardLabel: text("reward_label"),
  spinType: text("spin_type").notNull().default("daily"),
  metadata: json("metadata").default({}),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  userIdx: index("idx_wheel_history_user").on(t.userId, t.createdAt),
}));

// 52. user_cosmetic_ownership
export const userCosmeticOwnership = table("user_cosmetic_ownership", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  cosmeticId: text("cosmetic_id").notNull(),
  tokensSpent: integer("tokens_spent").notNull().default(0),
  isActive: boolean("is_active").notNull().default(false),
  purchasedAt: integer("purchased_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  activatedAt: integer("activated_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  uqUserCosmeticIdx: uniqueIndex("uq_cosmetic_ownership_user_cosmetic").on(t.userId, t.cosmeticId),
  uqActivePerUserIdx: uniqueIndex("uq_cosmetic_active_per_user").on(t.userId).where(sql`is_active = 1`),
  userIdx: index("idx_cosmetic_ownership_user").on(t.userId),
}));

// 53. telegram_updates
export const telegramUpdates = table("telegram_updates", {
  updateId: integer("update_id").primaryKey(),
  updateType: text("update_type").notNull().default("message"),
  userId: text("user_id"),
  status: text("status").notNull().default("pending"),
  claimToken: text("claim_token"),
  claimedAt: integer("claimed_at", { mode: "timestamp" }),
  attempts: integer("attempts").notNull().default(0),
  payload: text("payload").notNull(),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  statusClaimedIdx: index("idx_telegram_updates_status_claimed").on(t.status, t.claimedAt),
}));

// 54. admin_logs (Batch 2A — Admin Audit Trail)
export const adminLogs = table("admin_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  adminId: text("admin_id").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: text("target_id"),
  details: json("details"),
  ip: text("ip"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  createdAtIdx: index("idx_admin_logs_created_at").on(t.createdAt),
  actionIdx: index("idx_admin_logs_action").on(t.action),
  adminIdIdx: index("idx_admin_logs_admin_id").on(t.adminId),
}));

// 55. broadcasts (Batch 2A — Admin Broadcast Persistence)
export const broadcasts = table("broadcasts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  senderId: text("sender_id").notNull(),
  targetType: text("target_type").notNull().default("all"),
  targetValue: text("target_value"),
  messageType: text("message_type").notNull().default("text"),
  content: text("content").notNull().default(""),
  status: text("status").notNull().default("pending"),
  sentCount: integer("sent_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  createdAtIdx: index("idx_broadcasts_created_at").on(t.createdAt),
  statusIdx: index("idx_broadcasts_status").on(t.status),
}));

// 56. rewards (Batch 2A — Admin Rewards Fulfillment Queue)
export const rewards = table("rewards", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  prizeType: text("prize_type"),
  prizeValue: text("prize_value"),
  status: text("status").notNull().default("pending"),
  claimedAt: integer("claimed_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (t) => ({
  statusChk: check("chk_rewards_status", sql`${t.status} IN ('pending', 'approved', 'rejected', 'delivered', 'claimed')`),
  statusCreatedIdx: index("idx_rewards_status_created").on(t.status, t.createdAt),
  userIdIdx: index("idx_rewards_user_id").on(t.userId),
}));


