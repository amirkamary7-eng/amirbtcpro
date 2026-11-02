# Phase 3 — Migration Architecture Audit & Execution Plan

**Repository:** `amirkamary7-eng/amirbtcpro`  
**Base Branch:** `migration/phase-2-backend-foundation`  
**Expected Base SHA:** `1a8030d6e18f5dd34691dd3162043858b6f8d5ee`  

---

## 1. معماری فعلی و معماری هدف (Current vs Target Architecture)

### معماری فعلی (Legacy Cloudflare & Postgres Stack):
- **Frontend:** React SPA / Telegram Mini App interfacing with distributed serverless endpoints.
- **Backend / API:** Cloudflare Workers handling routing, auth, webhook ingestion, and proxying.
- **Database & State:** Hosted PostgreSQL database with Drizzle ORM, storing users, wallet ledger balances, missions, price alerts, support tickets, promo campaigns, and cron queues.
- **Async & Queues:** Cloudflare KV / Durable Objects / Cron Triggers for notifications, market updates, and price alert checks.

### معماری هدف (Telegram Serverless SQLite Stack):
- **Frontend / Mini App:** Telegram Web App client communicating directly with Telegram Serverless backend endpoints via `X-Telegram-Init-Data`.
- **Backend / Runtime:** Telegram Serverless embedded JS/TS runtime executing inside the bot/applet container, providing a hardened SQLite database engine (`tgcloud/schema.js`).
- **Data Persistence:** SQLite with 56 fully reconciled tables, 116 explicit indexes, 18 foreign key triggers, and strict immutable ledger semantics (`token_transactions` + `token_balances` triggers).
- **Security & Proxy:** Public DB Proxy (`createPublicDbProxy`), Telegram Auth HMAC verification, S2S HMAC with nonce replay protection, and CSP headers.
- **Hybrid AI & News Bridge:** Cloudflare Bridge (`cloudflare-bridge.js`) for S2S AI market analysis ingestion, calendar events, and Farsi news feeds.

---

## 2. جدول وضعیت قابلیت‌ها (Capability Migration Matrix)

| Capability / Feature | Legacy System (Cloudflare / Postgres) | Telegram Serverless Backend (`phase-2`) | Migration Status | Remaining Legacy / External Dependency |
| :--- | :--- | :--- | :--- | :--- |
| **Telegram Auth & Session** | Web App initData HMAC check | `verifyTelegramInitData` in `security-boundary.js` | **Migrated** | None |
| **User Bootstrap & Profile** | Postgres `users` table upsert | `handleUserBootstrap` / `handleGetMe` | **Migrated** | None |
| **Mandatory Channel Join** | Telegram Bot API / DB check | `handleCheckJoin` | **Migrated** | Telegram Bot API chat member lookup |
| **Watchlist Management** | Postgres `watchlist_items` | `handleGetWatchlist` / `handleReplaceWatchlist` | **Migrated** | None |
| **Wallet & Token Ledger** | Postgres balances + ledger table | Immutable ledger + atomic trigger in `wallet-ledger.js` | **Migrated** | None |
| **Daily Check-in & Streaks** | Postgres stored procedure | `claimDailyCheckin` (idempotent & crash-safe) | **Migrated** | None |
| **Missions & Rewards** | Postgres `mission_progress` | `claimMissionReward` | **Migrated** | None |
| **Referrals & Anti-Abuse** | Postgres referrals table | SHA-256 pair hash & anti-abuse checks | **Migrated** | None |
| **Price Alerts & Quotas** | Postgres `price_alerts` + KV quota | `handleCreateAlert`, `handleDeleteAlert`, Quota Economy | **Migrated** | External price feed ticker / S2S trigger |
| **Support Tickets** | Postgres tickets + replies | `handleCreateTicket`, `handleAdminReplyTicket` | **Migrated** | None |
| **Promo Campaigns & CSV** | Postgres campaigns + export | Campaign registration + Formula Injection Guard | **Migrated** | None |
| **Cosmetics & VIP Shop** | Postgres cosmetics table | `handleListCosmetics`, `handlePurchaseCosmetic` | **Migrated** | None |
| **AI Market Analysis & News** | Cloudflare Workers AI / KV | `cloudflare-bridge.js` (S2S HMAC bridge) | **Hybrid Bridge** | External AI provider / News API |
| **Calendar & Market Events** | External API / Postgres | `handleCalendarEvents` | **Endpoint Stub** | External calendar/event provider |

---

## 3. شکاف‌های مهاجرت (Migration Gaps)

1. **Telegram Bot Webhook & Message Handler:**  
   - *Gap:* The current Telegram Serverless foundation handles Mini App HTTP API requests and S2S bridges, but full Telegram Bot command parsing (`/start`, `/help`, inline keyboards) needs full integration with `handleTelegramWebhook`.
2. **Real-time Price Ticker & Alert Worker Cron:**  
   - *Gap:* Price alerts are stored and quota-managed in SQLite, but the periodic background price check worker that triggers `POST /api/internal/s2s/alerts/trigger` needs to be mapped to Telegram Serverless cron scheduling.
3. **Frontend API Client Re-pointing:**  
   - *Gap:* The React frontend (`src/App.tsx`) currently connects to legacy API base URLs or mocks. It must be configured to point to the new Telegram Serverless endpoints with `X-Telegram-Init-Data`.

---

## 4. ترتیب پیشنهادی مراحل مهاجرت (Proposed Migration Roadmap)

### Stage 1: Frontend API Client Re-pointing & Authentication Integration
- **Target:** Connect React frontend (`src/App.tsx` and API services) to Telegram Serverless endpoints.
- **Files Involved:** `src/App.tsx`, frontend API service files.
- **Risks:** CORS errors, missing `initData` headers in development mode.
- **Tests:** Verify successful `/api/users/bootstrap` call using Telegram WebApp mock initData.
- **Definition of Done:** Frontend successfully loads user profile, balance, watchlist, and daily check-in state from the Telegram Serverless backend.

### Stage 2: Telegram Bot Webhook & Command Routing
- **Target:** Migrate bot command handlers and webhook event dispatchers (`/start` with referral startparam, inline button callbacks) into the Telegram Serverless runtime.
- **Files Involved:** `tgcloud/lib/core-endpoints.js`, Telegram webhook handler.
- **Risks:** Webhook signature mismatch or duplicate updates.
- **Tests:** Test Telegram webhook HMAC verification and `/start` referral attribution.
- **Definition of Done:** Bot successfully processes incoming Telegram updates and attributes referrals automatically.

### Stage 3: Price Alert Background Ticker & S2S Notification Dispatcher
- **Target:** Wire up background price monitoring to invoke `/api/internal/s2s/alerts/trigger` and deliver Telegram notifications via the S2S queue.
- **Files Involved:** `tgcloud/lib/cloudflare-bridge.js`, `s2s-queue.js`.
- **Risks:** Nonce replay rejection or signature failure on scheduled triggers.
- **Tests:** Simulate price breach triggering alert execution and token refund/deduction.
- **Definition of Done:** Price alerts trigger correctly upon threshold breach with idempotent S2S request signatures.

### Stage 4: End-to-End User Journey & Regression Testing
- **Target:** Validate complete user flows (Onboarding -> Bootstrap -> Referral -> Daily Check-in -> Trading/Watchlist -> Alerts -> Support -> CSV Export).
- **Files Involved:** Acceptance test suites.
- **Risks:** Edge case concurrency conflicts.
- **Tests:** Run full acceptance test suite against staging Telegram Serverless environment.
- **Definition of Done:** 100% test pass rate across all modules with zero regressions.

---

## 5. وابستگی‌ها و ریسک‌ها (Dependencies & Risks)

- **Dependency on Telegram Bot API:** Chat member verification (`check-join`) and webhook delivery depend on Telegram Bot API availability.
- **Concurrency & SQLite Limits:** SQLite write serialization requires strict adherence to idempotent ledger patterns (already hardened in Phases 1 & 2).
- **Bridge Token / S2S Secret Management:** S2S HMAC communication between Cloudflare and Telegram Serverless relies on securely provisioned `_system_secrets`.

---

## 6. تست‌های ضروری (Essential Verification & Acceptance Tests)
1. **Frontend-to-Backend Integration Tests:** Cypress / Playwright or integration test harness verifying HTTP request/response cycles with `X-Telegram-Init-Data`.
2. **Idempotency & Concurrency Stress Tests:** Parallel request flooding for wallet debits and check-ins.
3. **Webhook HMAC & S2S Security Audits:** Penetration testing against unauthorized public access to privileged endpoints.

---

## 7. معیار تکمیل هر مرحله (Stage Completion Criteria)
- All unit and integration tests for the stage pass with 0 failures.
- Zero breaking changes to existing SQLite schema or immutable ledger guarantees.
- Clean code review adhering to security boundary policies.
