# Phase 3.2.4-C — Minimal Dispatch Recovery Implementation Report

**Repository:** `amirkamary7-eng/amirbtcpro`  
**Branch:** `migration/phase-3.2.4-integration`  
**Current HEAD:** `88c7309624e99976ca8d2ce977a4e9ef8de242cd` (New Commit Created)  

---

## 1. Minimal State Management & Lifecycle
To eliminate silent-drop risks and ensure strict dispatch tracking, the `telegram_updates` table lifecycle states have been enhanced in `tgcloud/lib/s2s-webhook-handler.ts`:
- **`pending`**: Initial state when the update is durably saved.
- **`processing`**: Active state when a worker claims the update for dispatch.
- **`completed`**: Terminal success state when the bot dispatcher finishes successfully.
- **`failed`**: Terminal or retryable error state when execution throws.

---

## 2. Atomic Conditional Claim Mechanism
- **Implementation (`tgcloud/lib/s2s-webhook-handler.ts`, lines 134-139):**
  ```sql
  UPDATE telegram_updates
  SET status = 'processing', updated_at = unixepoch()
  WHERE update_id = :uid AND (status = 'pending' OR (status = 'processing' AND updated_at < unixepoch() - 300))
  ```
- **Concurrency Safety:** Prevents multiple worker instances from simultaneously dispatching the same `update_id`, while safely reclaiming stale processing jobs older than 300 seconds.

---

## 3. Failure Semantics & Recovery Matrix
- **Crash after persistence, before claim:** Record remains `pending`. Re-delivery or stale sweep can claim and process it.
- **Crash after claim, before Telegram API:** Record is `processing`. Stale recovery (>300s) allows reprocessing.
- **Dispatcher Failure:** Record transitions to `status = 'failed'` and returns HTTP 500 so Telegram retries delivery.
- **Duplicate Delivery:** Completed or processing updates are identified and acknowledged idempotently with HTTP 200 `{ duplicate: true }`.

---

## 4. Test Results
- **Integration Tests:** `npx tsx tgcloud/lib/s2s-integration.test.ts` → **3 / 3 PASS**
- **Lifecycle Tests:** `npx tsx tgcloud/lib/s2s-lifecycle.test.ts` → **3 / 3 PASS**
- **Working Tree:** Clean (with untracked documentation reports).
