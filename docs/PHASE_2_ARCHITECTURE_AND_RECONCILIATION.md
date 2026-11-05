# Phase 2 — Telegram Serverless Backend Foundation & Phase 1.1 Source Reconciliation

- **Repository:** `amirkamary7-eng/amirbtcpro`
- **Branch:** `migration/phase-2-backend-foundation`
- **Base Commit:** `f3d3e2f6` (`fix/phase-1.1-security-hardening`)

---

## 1. Phase 1.1 Report Discrepancy Reconciliation Against Actual Source Files

All counts and symbols below have been programmatically verified against the exact source files in commit `f3d3e2f6`:

| Category | Phase 1.1 Report Text | Actual Source File Truth (`f3d3e2f6`) | Source File Location |
| :--- | :--- | :--- | :--- |
| **SQLite Tables** | `56` tables | **`56` tables** (42 application + 14 system/ledger/queue/archive/VIP/cosmetic) | `tgcloud/schema.js` (`56` `table()` exports), `tgcloud/lib/migration-runner.js` (`TABLE_DEFINITIONS.length === 56`), `scripts/sqlite-schema.sql` (`56` `CREATE TABLE`) |
| **Explicit Indexes** | Mentioned as `121` in narrative summary | **`116` explicit indexes** (`18` `CREATE UNIQUE INDEX` + `98` `CREATE INDEX`). *(The `5` difference was from counting SQLite's internal `sqlite_autoindex_*` objects created for inline `UNIQUE`/`PRIMARY KEY` constraints).* | `tgcloud/lib/migration-runner.js` (`INDEX_DEFINITIONS.length === 116`, line 1711 doc comment), `scripts/sqlite-schema.sql` (`18` unique + `98` regular = `116`) |
| **SQLite Triggers** | `18` triggers | **`18` triggers** (2 on `_immutable_guard`, 4 on `token_transactions`, 3 on `token_balances`, 9 `updated_at` triggers) | `tgcloud/lib/migration-runner.js` (`TRIGGER_TEMPLATES.length === 18`), `scripts/sqlite-schema.sql` (`18` `CREATE TRIGGER`) |
| **FK Registry** | Referred to as `FK_CONSTRAINTS` (`36` rules) | **`FOREIGN_KEY_REGISTRY`** (`FOREIGN_KEY_REGISTRY.length === 36` rules) | `tgcloud/lib/fk-registry.js` (line 15 `export const FOREIGN_KEY_REGISTRY`) |
| **Baseline Seeded Tables (`seedDefaults`)** | Narrative listed inaccurate table names (`admin_Settings`, `support_settings`, `app_content`, `missions`, etc.) | **`10` tables (`18` total rows)** seeded by `seedDefaults()` in `tgcloud/lib/migration-runner.js` (lines 1624–1712):<br>1. `_immutable_guard` (1 row)<br>2. `alert_config` (2 rows: `price_target`, `percent_change`)<br>3. `wheel_config` (1 row)<br>4. `reward_emergency_controls` (1 row)<br>5. `membership_requirements` (1 row: `req_default_v1`)<br>6. `membership_rules` (1 row: `rule_default_v1`)<br>7. `profile_cosmetics` (2 rows: `cos_starter_aura`, `cos_vip_frame`)<br>8. `wheel_rewards` (4 rows: `10 AB`, `25 AB`, `50 AB`, `100 AB Jackpot`)<br>9. `notification_templates` (2 rows: `welcome`, `price_alert`)<br>10. `referral_reward_tiers` (4 rows: invite counts `1`, `3`, `5`, `10`) | `tgcloud/lib/migration-runner.js` (`seedDefaults`, lines `1624–1712`) |

---

## 2. Phase 2 Backend Foundation & Security Architecture

### 2.1 Mandatory `createPublicDbProxy(db)` Enforcement (`tgcloud/lib/security-boundary.js` & `tgcloud/router.js`)
- Every public, Mini App, Admin, Webhook, and S2S route handler receives `ctx.db = createPublicDbProxy(rawDb)` (`__isRestrictedPublicProxy === true`).
- `assertPublicDbProxyEnforced(db, routeContext)` executes at router initialization, before every HTTP request dispatch in `tgcloud/router.js`, inside `createSqliteQueryBridge`, inside `createCloudflareBridge`, and at the entry of every handler in `tgcloud/handlers/core-endpoints.js`.
- Raw `db` is never attached to `ctx`, `request`, or `env`.

### 2.2 Sealed Privileged Internal Gateway (`createPrivilegedGateway(rawDb)`)
- Privileged internal operations that require `rawDb` or `INTERNAL_VAULT_ACCESS` are encapsulated inside a frozen closure in `tgcloud/lib/security-boundary.js`:
  - `verifyTelegramInitData(initDataRaw)`: Validates Telegram WebApp `initData` HMAC-SHA256 (`WebAppData` derivation) and `auth_date` freshness using `BOT_TOKEN` from `_system_secrets`, returning only `{ ok, user, authDate, queryId, startParam }`.
  - `verifyWebhookSecretHeader(headerVal)`: Constant-time SHA-256 digest verification of `X-Telegram-Bot-Api-Secret-Token` against `TELEGRAM_WEBHOOK_SECRET`.
  - `verifyS2sInboundRequest(...)` & `signS2sOutboundRequest(...)`: Verifies and signs Cloudflare S2S requests (`${timestamp}.${nonce}.${METHOD}.${action}.${bodyRaw}`) with replay-protected `_s2s_nonces` without exposing `CF_S2S_SHARED_SECRET`.
  - `executeUserAccountDeletion(telegramId)`: Executes resumable `cascadeDeleteUser` inside the sealed boundary.

### 2.3 Hybrid Split Preservation (`tgcloud/lib/cloudflare-bridge.js`)
- **Telegram Serverless (`tgcloud/`):** Bot `/telegram` webhook, Mini App APIs, SQLite 56-table persistence, Immutable Wallet Ledger (`wallet-ledger.js`), Referrals, Watchlist, Price Alerts CRUD & Economy, Support Tickets, Analyses, Promo Campaigns & Admin CSV Export, Cosmetics, VIP Membership, and Notifications.
- **Cloudflare Specialized Services:** Price Alert Engine evaluation (triggering `/api/internal/s2s/alerts/trigger`), News AI processing (ingesting via `/api/internal/s2s/news/ingest` and queried via `/api/farsi-news`), AI Assistant Chatbot (`/api/assistant/chat` & `/api/assistant/limits`), Chart resolution (`/api/charts/resolve`), and Economic Calendar (`/api/calendar/events`).
