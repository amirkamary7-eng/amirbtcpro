# Phase 5G — Functionality-Preservation Baseline & End-to-End Parity Matrix

**Repository:** `amirkamary7-eng/amirbtcpro`  
**Base Commit:** `103ab2ac789ae4176c6d7d593c7a18614b2d951f`  
**Branch:** `fix/phase-5g-miniapp-api-connectivity`  
**Target Platform:** Telegram Serverless (`app8755978320`)  

---

## 1. Architectural Overview & Transport Equivalence

In Telegram Serverless (`*.tgcloud.ai`), HTTP requests to `/api/<name>` map to flat endpoint modules at `tgcloud/endpoints/<name>.js` invoked with:
- Method: `POST /api/<name>`
- Header: `Authorization: TMA <base64(window.Telegram.WebApp.initData)>`
- Payload: JSON `input` object
- Platform-verified context: `ctx.initData` (cryptographically verified at the Telegram Serverless edge before invoking the function)

To preserve 100% of existing AmirBTC frontend code, UI flows, business logic, and backend route handlers without regression:
1. **Backend RPC Gateway (`tgcloud/endpoints/rpc.js` + `tgcloud/lib/rpc-gateway.js`):**
   - Exposes `POST /api/rpc`.
   - Validates the RPC request envelope (`method`, `path`, `query`, `headers`, `body`) against an explicit method allowlist (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`), path traversal guards, payload size limits (`256 KB`), and route allowlist.
   - Injects the platform-verified `ctx.initData` into `tgcloud/lib/router.js` via an unforgeable capability symbol (`TRUSTED_PLATFORM_AUTH_SYMBOL`), preventing any client-supplied header or body field from spoofing `user.id`, `is_admin`, or `channel_joined`.
   - Dispatches the request through `createTelegramServerlessApp().handleRequest(...)` and returns `{ __rpc_envelope: true, status, headers, body }`.
2. **Transparent Frontend Transport Adapter (`shared-utils.js` + `index.html`):**
   - Sets `window.API_BASE = ""` (same-origin empty prefix).
   - Intercepts `window.fetch` for all `/api/*` requests (excluding `/api/rpc` itself) and transparently tunnels them through `POST /api/rpc` with `Authorization: "TMA " + encodeTmaInitData(initData)`.
   - Reconstructs a standard `Response` instance (`status`, `ok`, `headers`, `.json()`, `.text()`, `.blob()`, `.clone()`) so `apiFetch`, `sharedFetch`, and all direct `fetch()` calls across every frontend module work with zero modifications to feature or UI code.

---

## 2. Frontend Module & Direct `fetch()` Call-Site Audit

| Frontend File | Transport Helper / Caller | Target Path(s) | Routed via `POST /api/rpc`? | Notes |
|---|---|---|---|---|
| `shared-utils.js` | Global `window.fetch` RPC transport wrapper | All `/api/*` paths | **YES** | Wraps `window.fetch` before any other script executes; passes non-`/api/*` URLs (`version.json`, TradingView, static assets) directly to native `fetch`. |
| `app.js` | `apiFetch(path, opts)` | `/api/users/*`, `/api/watchlist/*`, `/api/alerts/*`, `/api/analyses/*`, `/api/tickets/*`, `/api/wheel/*`, `/api/missions/*`, `/api/market/*`, `/api/forex/*`, `/api/news*`, `/api/calendar/*`, `/api/system/*`, `/api/announcement/*`, `/api/admin/*` | **YES** | Calls `window.fetch(`${API_BASE}${path}`, fetchOpts)` which is intercepted by the RPC transport layer. |
| `app.js` | `sharedFetch(url, opts)` | `/api/market/prices`, `/api/market/indices`, `/api/market/sentiment`, `/api/market/global`, `/api/forex/factory` | **YES** | Deduplicates in-flight GETs and delegates to `window.fetch(url, ...)`. |
| `app.js` | Direct `fetch()` calls | `/api/health`, `/api/system/status`, `/api/analyses`, `/api/market/search`, `/api/users/me` (`DELETE`), `/api/notif-diag-report`, `/api/calendar/events` | **YES** | Intercepted by global `window.fetch` RPC transport wrapper. |
| `app.js` | External direct `fetch()` calls | `version.json`, `https://scanner.tradingview.com/crypto/scan`, `https://proxyserveramirbtc.amirkamary7.workers.dev/?url=` | **NO (Passthrough)** | Non-`/api/*` paths bypass RPC and use native browser `fetch`. |
| `notifications.js` | `window.apiFetch` | `/api/notifications`, `/api/notifications/unread-count`, `/api/notifications/read-all`, `/api/notifications/:id/read`, `/api/notifications/:id` (`DELETE`) | **YES** | Uses `window.apiFetch`. |
| `wallet.js` | `window.apiFetch` | `/api/wallet/balance`, `/api/wallet/ledger`, `/api/wallet/withdrawals`, `/api/wallet/withdraw` | **YES** | Uses `window.apiFetch`. |
| `referral.js` | `window.apiFetch` | `/api/referral/summary`, `/api/referral/list` | **YES** | Uses `window.apiFetch`. |
| `campaigns.js` | Direct `fetch()` | `/api/campaigns`, `/api/campaigns/:id/register` | **YES** | Intercepted by global `window.fetch` RPC transport wrapper (image asset fetches bypass RPC). |
| `membership-user.js` | Local `apiFetch()` -> `fetch()` | `/api/membership/status`, `/api/membership/UID`, `/api/membership/admin-Requests`, `/api/membership/admin-Users` | **YES** | Intercepted by global `window.fetch` RPC transport wrapper. |
| `membership-admin.js` | Local `apiFetch()` & direct `fetch()` | `/api/admin/membership/*` (including CSV export `/api/admin/membership/requests/export`) | **YES** | Intercepted by global `window.fetch` RPC transport wrapper; preserves text/blob responses for CSV export. |
| `cosmetics.js` | Local `apiFetch()` -> `fetch()` | `/api/cosmetics/catalog`, `/api/cosmetics/me`, `/api/cosmetics/purchase`, `/api/cosmetics/equip`, `/api/cosmetics/avatar/upload` | **YES** | Intercepted by global `window.fetch` RPC transport wrapper. |
| `assistant.js` | `window.apiFetch` | `/api/assistant/Info`, `/api/assistant/analyze`, `/api/assistant/pro` | **YES** | Uses `window.apiFetch`. |
| `admin.js` | `adminApiFetch()` & direct `fetch()` | `/api/admin/*`, `/api/system/maintenance`, `/api/announcement` | **YES** | Intercepted by global `window.fetch` RPC transport wrapper; preserves CSV export responses. |

---

## 3. Complete Backend Endpoint Parity Matrix

### 3A. Core User, Social, Rewards, Content & Support Endpoints (35 Core Endpoint Patterns + Additional Active Routes)

| # | Method & Path | Frontend Consumer | Auth & Permission | Expected Response Shape | Execution Target & Phase 5G Status |
|---|---|---|---|---|---|
| 1 | `GET /` & `GET /api/health` | `app.js` (`checkBackendHealth`) | Public (Zone 2) | `{ status: "ok", timestamp, platform: "tgcloud" }` | **Telegram Serverless Native** (`tgcloud/lib/router.js`) — **Implemented & Verified** |
| 2 | `GET /api/system/status` | `app.js` (`checkMaintenanceMode`, `loadSystemStatus`) | Public (Zone 2) | `{ status: "ok", maintenance: { enabled, message }, features: {...} }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 3 | `GET /api/announcement/active` | `app.js` (`checkActiveAnnouncement`) | Public (Zone 2) | `{ status: "success", announcement: {...} \| null }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 4 | `POST /api/users/bootstrap` | `app.js` (`_bootstrapUserImpl`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", user: { id, user_id, telegram_id, username, first_name, last_name, lang, channel_joined, is_premium, is_admin, beta_popup_seen }, watchlist, channel_joined, is_admin, is_premium, wallet_balance, wallet_changed, referral_attributed }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Enhanced in Phase 5G** |
| 5 | `GET /api/users/me` | `app.js` (profile / fallback bootstrap) | Verified `ctx.initData` (Zone 3) | `{ status: "success", user: {...}, watchlist, channel_joined, is_admin, is_premium, wallet_balance, wallet_changed }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Enhanced in Phase 5G** |
| 6 | `POST /api/users/lang` | `app.js` (`setLanguage`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", lang }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 7 | `POST /api/users/beta-seen` | `app.js` (beta modal dismiss) | Verified `ctx.initData` (Zone 3) | `{ status: "success", beta_popup_seen: true }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 8 | `DELETE /api/users/me` | `app.js` (`deleteAccount`) | Verified `ctx.initData` (Zone 3) | `{ status: "success" }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented in Phase 5G** |
| 9 | `POST /api/watchlist` | `app.js` (`toggleWatchlist`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", symbol, action: "added", watchlist }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 10 | `DELETE /api/watchlist/:symbol` | `app.js` (`toggleWatchlist`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", symbol, action: "removed", watchlist }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 11 | `GET /api/alerts` | `app.js` (`loadPriceAlerts`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", alerts: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 12 | `POST /api/alerts` | `app.js` (`createPriceAlert`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", id }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 13 | `DELETE /api/alerts/:id` | `app.js` (`deletePriceAlert`) | Verified `ctx.initData` (Zone 3) | `{ status: "success" }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 14 | `GET /api/analyses` | `app.js` (`fetchAnalyses`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", analyses: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 15 | `POST /api/analyses` | `app.js` (`saveAnalysisToServer`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", id }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 16 | `DELETE /api/analyses/:id` | `app.js` (`deleteAnalysis`) | Verified `ctx.initData` (Zone 3) | `{ status: "success" }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 17 | `GET /api/tickets` | `app.js` (`loadTickets`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", tickets: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 18 | `POST /api/tickets` | `app.js` (`submitNewTicket`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", ticket_id }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 19 | `GET /api/tickets/:id/messages` | `app.js` (`openTicketDetail`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", ticket, messages: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 20 | `POST /api/tickets/:id/reply` | `app.js` (`sendUserTicketReply`) | Verified `ctx.initData` (Zone 3) | `{ status: "success" }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 21 | `GET /api/notifications` | `notifications.js` (`fetchNotifications`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", items: [...], next_cursor }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 22 | `GET /api/notifications/unread-count` | `notifications.js` (`pollUnreadCount`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", unread_count }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 23 | `POST /api/notifications/:id/read` & `POST /api/notifications/read-all` | `notifications.js` | Verified `ctx.initData` (Zone 3) | `{ status: "success" }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 24 | `DELETE /api/notifications/:id` | `notifications.js` (`deleteNotification`) | Verified `ctx.initData` (Zone 3) | `{ status: "success" }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented in Phase 5G** |
| 25 | `GET /api/wallet/balance` | `wallet.js` (`loadWalletData`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", balance, total_earned, total_withdrawn, total_spent, unlocked, min_withdrawal }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 26 | `GET /api/wallet/ledger` | `wallet.js` (`loadWalletData`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", entries: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 27 | `GET /api/wallet/withdrawals` | `wallet.js` (`loadWalletData`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", withdrawals: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 28 | `POST /api/wallet/withdraw` | `wallet.js` (`submitWithdrawRequest`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", request_id, amount, balance_after }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 29 | `GET /api/wheel/status` & `POST /api/wheel/spin` | `app.js` (`loadWheelStatus`, `spinLuckyWheel`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", can_spin, next_spin_at, ... }` / `{ status: "success", segment, reward_amount, balance_after }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 30 | `GET /api/missions` & `POST /api/missions/:id/claim` | `app.js` (`loadMissions`, `claimMission`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", missions: [...] }` / `{ status: "success", reward_amount, balance_after }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 31 | `GET /api/referral/summary` & `GET /api/referral/list` | `referral.js` (`loadReferralData`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", referral_code, total_referrals, qualified_referrals, total_rewards_usdt }` / `{ status: "success", referrals: [...] }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 32 | `GET /api/campaigns` & `POST /api/campaigns/:id/register` | `campaigns.js` (`fetchCampaigns`, `submitRegistration`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", campaigns: [...] }` / `{ status: "success", registration_id }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 33 | `GET /api/membership/status` & `POST /api/membership/UID` (and `/request`) | `membership-user.js` (`loadMembershipStatus`, `submitUid`) | Verified `ctx.initData` (Zone 3) | `{ status: "success", membership: {...}, latest_request: {...} }` / `{ status: "success", request_id }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified (with alias parity in Phase 5G)** |
| 34 | `GET /api/cosmetics/catalog` & `GET /api/cosmetics/me` | `cosmetics.js` (`loadCatalog`, `loadMyCosmetics`) | Public / Verified `ctx.initData` | `{ status: "success", items: [...] }` / `{ status: "success", owned: [...], equipped: {...} }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| 35 | `POST /api/cosmetics/purchase`, `POST /api/cosmetics/equip`, `POST /api/cosmetics/avatar/upload` | `cosmetics.js` | Verified `ctx.initData` (Zone 3) | `{ status: "success", ... }` | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |

---

### 3B. Admin & Specialized Operational Endpoint Groups (12 Groups)

| Group # | Endpoint Pattern(s) | Frontend Consumer | Auth & Permission | Execution Target & Phase 5G Status |
|---|---|---|---|---|
| A1 | `GET /api/admin/stats` | `admin.js` (`loadAdminStats`) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| A2 | `GET /api/admin/users`, `POST /api/admin/users/premium`, `POST /api/admin/users/Points` | `admin.js` (`loadAdminUsers`, `toggleUserPremium`, `adjustUserPoints`) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented (with sub-route parity)** |
| A3 | `GET /api/admin/withdrawals`, `POST /api/admin/withdrawals/:id/approve`, `POST /api/admin/withdrawals/:id/reject`, `POST /api/admin/withdrawals/:id/mark-paid` | `admin.js` (`loadAdminWithdrawals`, action handlers) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| A4 | `GET /api/admin/tickets`, `POST /api/admin/tickets/:id/reply`, `POST /api/admin/tickets/:id/close`, `DELETE /api/admin/tickets/:id` | `admin.js` (`loadAdminTickets`, reply/close/delete) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| A5 | `POST /api/admin/broadcast`, `POST /api/admin/notifications/broadcast` | `admin.js` (`sendBroadcast`) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented & Verified** |
| A6 | `GET /api/admin/campaigns`, `POST /api/admin/campaigns`, `PUT /api/admin/campaigns/:id`, `DELETE /api/admin/campaigns/:id`, `GET /api/admin/campaigns/:id/registrations`, `GET /api/admin/campaigns/:id/registrations/export` | `admin.js` (campaign management) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** — Scheduled for full admin campaign CRUD parity in subsequent phase; core campaign listing/registration active. |
| A7 | `GET /api/admin/membership/*`, `POST /api/admin/membership/requests/:id/approve`, `POST /api/admin/membership/requests/:id/reject`, `POST /api/admin/membership/users/:id/*`, `GET /api/admin/membership/settings`, `PUT /api/admin/membership/settings` | `membership-admin.js`, `membership-user.js` | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — Core approve/reject/list implemented; extended settings/bulk actions scheduled for subsequent phase. |
| A8 | `GET /api/admin/wallet/config`, `PUT /api/admin/wallet/config`, `GET /api/admin/wallet/stats`, `GET /api/admin/wallet/users`, `POST /api/admin/wallet/adjust`, `POST /api/admin/wallet/freeze`, `POST /api/admin/wallet/unfreeze`, `GET /api/admin/wallet/audit-log` | `admin.js` (wallet admin tab) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** — Core wallet ledger/withdrawals active; specialized wallet admin overrides scheduled for subsequent phase. |
| A9 | `GET /api/admin/wheel/config`, `PUT /api/admin/wheel/config`, `GET /api/admin/wheel/history` | `admin.js` (wheel admin tab) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** — Core wheel spin/status active; admin wheel config editor scheduled for subsequent phase. |
| A10 | `GET /api/admin/referral/stats`, `GET /api/admin/referral/list`, `POST /api/admin/referral/invalidate` | `admin.js` (referral admin tab) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** — Core referral attribution/summary/list active; admin referral invalidation scheduled for subsequent phase. |
| A11 | `GET /api/admin/cosmetics/items`, `POST /api/admin/cosmetics/items`, `PUT /api/admin/cosmetics/items/:id`, `POST /api/admin/cosmetics/grant`, `POST /api/admin/cosmetics/revoke` | `admin.js` (cosmetics admin tab) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** — Core cosmetics catalog/me/purchase/equip/avatar active; admin catalog editor scheduled for subsequent phase. |
| A12 | `POST /api/system/maintenance`, `GET /api/announcement`, `POST /api/announcement`, `DELETE /api/announcement/:id`, `POST /api/admin/Settings` | `admin.js` (system settings & announcements) | Verified `ctx.initData` + Admin RBAC | **Telegram Serverless Native** (`tgcloud/lib/core-endpoints.js`) — **Implemented in Phase 5G** |

---

### 3C. External Utility, Market, Forex, News, Calendar & AI Groups (5 Groups)

| Group # | Endpoint Pattern(s) | Frontend Consumer | Auth & Permission | Execution Target & Phase 5G Status |
|---|---|---|---|---|
| E1 | `GET /api/market/prices`, `GET /api/market/indices`, `GET /api/market/sentiment`, `GET /api/market/global`, `GET /api/market/search`, `GET /api/market/chart` | `app.js` (`loadMarketData`, `loadGlobalMarketBar`, `loadSentimentData`, `filterCoinList`, `loadCoinDetailChart`) | Public (Zone 2) | **Telegram Serverless Native / Bridge (`tgcloud/lib/router.js`)** — Routed via `POST /api/rpc`; served from `market_cache` SQLite table or bridged/fetched via `sdk.fetch`. |
| E2 | `GET /api/forex/factory`, `GET /api/forex/sessions` | `app.js` (`loadForexData`) | Public (Zone 2) | **Telegram Serverless Native / Bridge (`tgcloud/lib/router.js`)** — Routed via `POST /api/rpc`. |
| E3 | `GET /api/news`, `POST /api/news/translate`, `POST /api/news/Reactions` | `app.js` (`loadCryptoNews`, `translateNewsItem`, `reactToNews`) | Public / Verified `ctx.initData` | **Telegram Serverless Native / Bridge (`tgcloud/lib/router.js`)** — Routed via `POST /api/rpc`; `/api/news/Reactions` persisted in SQLite. |
| E4 | `GET /api/calendar/events` | `app.js` (`loadCalendarEvents`) | Public (Zone 2) | **Telegram Serverless Native / Bridge (`tgcloud/lib/router.js`)** — Routed via `POST /api/rpc` (with frontend static fallback to `calendar-data.json`). |
| E5 | `GET /api/assistant/Info`, `POST /api/assistant/analyze`, `POST /api/assistant/pro` | `assistant.js`, `app.js` (`loadAiQuota`, `runAiAnalysis`) | Verified `ctx.initData` (Zone 3) | **Telegram Serverless Native / Bridge (`tgcloud/lib/router.js`)** — Routed via `POST /api/rpc`. |
