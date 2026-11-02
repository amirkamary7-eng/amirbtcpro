# Phase 3.2.2 — Backend S2S Telegram Webhook Endpoint Report

**Repository:** `amirkamary7-eng/amirbtcpro`  
**Branch:** `migration/phase-3.2.2-s2s-webhook-endpoint`  
**Base SHA:** `bdcdeba0635591d92e2a8460198c17fee5adaf0f`  

---

## 1. Overview & Implementation
This report documents the implementation of the dedicated backend S2S Telegram webhook endpoint (`POST /api/internal/s2s/telegram/webhook`) in `tgcloud/lib/s2s-webhook-handler.ts`.

---

## 2. Security & HMAC Contract
- **Canonical String Format:** `${timestamp}:${nonce}:${method}:${action}:${rawBody}`
- **Verification:** Uses Node.js `crypto.createHmac('sha256', secret)` and constant-time comparison `crypto.timingSafeEqual`.
- **Timestamp Freshness:** Enforces a 300-second acceptance window.
- **Nonce Replay Defense:** Enforces strict atomic deduplication using SQLite unique constraints on the `_s2s_nonces` table.

---

## 3. Durable Storage & Idempotency
- **Durable Persistence:** Validated Telegram Updates are durably inserted into the `telegram_updates` table.
- **Duplicate `update_id` Handling:** Duplicate updates (same `update_id`) trigger a SQLite unique constraint violation, which is handled idempotently, returning HTTP 200 with `{ duplicate: true }`.
- **Failure Isolation:** If database write fails or disk is full, the endpoint immediately returns HTTP 500, ensuring Telegram retries the delivery.

---

## 4. Test Results
- **Test Command:** `npx tsx tgcloud/lib/s2s-webhook-handler.test.ts`
- **Execution Results:** **5 / 5 Unit Tests Passed (0 failures)**:
  - `[PASS] Test 1: Valid HMAC acceptance & durable insert`
  - `[PASS] Test 2: Invalid Signature Rejection (401)`
  - `[PASS] Test 3: Nonce Replay Rejection (409)`
  - `[PASS] Test 4: Duplicate update_id Idempotency (200)`
  - `[PASS] Test 5: Persistence Failure -> Non-2xx (500)`

---

## 5. Threat Model Notes
1. **Replay Attacks:** Prevented by nonce tracking (`_s2s_nonces`) and strict 300s timestamp sliding windows.
2. **Duplicate Delivery:** Handled idempotently via atomic `update_id` primary/unique constraints in SQLite.
3. **Ambiguous Persistence:** Any database write failure immediately returns a non-2xx status code (HTTP 500), preventing false acknowledgments.
