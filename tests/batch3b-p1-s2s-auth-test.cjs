// ============================================================================
// Batch 3B / Phase 1 — Critical S2S Authentication Fail-Closed Test Suite
// (`tests/batch3b-p1-s2s-auth-test.cjs`)
// ============================================================================
// Covers all 16 mandatory security scenarios across BOTH:
//   - Direct gateway contract: `privilegedGateway.verifyS2sInboundRequest(...)`
//   - Full HTTP router boundary: `app.handleRequest(...)` (`tgcloud/lib/router.js`)
// Runs completely offline using isolated in-memory SQLite (`node:sqlite` +
// `migrateUp`) and synthetic test-only secrets.
// ============================================================================

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

mod.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "sdk/db" ||
      specifier === "sdk/api" ||
      specifier === "sdk/fetch" ||
      specifier === "sdk"
    ) {
      return { url: `virtual:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:sdk/db") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const db = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_DB__;
              if (!active || typeof active[prop] !== "function") {
                throw new Error("Virtual sdk/db." + String(prop) + " is not configured");
              }
              return (...args) => active[prop](...args);
            }
          });
          export default db;
        `,
      };
    }
    if (url === "virtual:sdk/fetch") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function fetch() {
            throw new Error("Unexpected external fetch in Batch 3B Phase 1 tests");
          }
          export default fetch;
        `,
      };
    }
    if (url === "virtual:sdk/api") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const api = {};
          export default api;
        `,
      };
    }
    if (url === "virtual:sdk") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const api = {};
          export const db = {};
          export default { api, db };
        `,
      };
    }
    if (url.startsWith("file://") && url.includes("/tgcloud/") && url.endsWith(".js")) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(new URL(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});

const TEST_S2S_SECRET = "test_only_cf_s2s_shared_secret_v1_32bytes";
const TEST_S2S_SECRET_ROTATED = "test_only_cf_s2s_shared_secret_v2_32bytes";
const TEST_LEGACY_SECRET = "test_only_legacy_hmac_secret_must_not_be_used";
const DEFAULT_NOW_SEC = 1_760_000_000;

function createTestSqliteDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  function normalizeParams(sql, params) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return params ?? {};
    }
    const used = {};
    for (const [k, v] of Object.entries(params)) {
      const bare = k.replace(/^[:@$]/, "");
      if (new RegExp(`[:@$]${bare}\\b`).test(sql)) {
        used[`:${bare}`] = v === undefined ? null : v;
      }
    }
    return used;
  }

  return {
    _sqlite: sqlite,
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        if (/^UPDATE\s/i.test(trimmed) || /^DELETE\s/i.test(trimmed) || /^INSERT\s/i.test(trimmed)) {
          const stmt = sqlite.prepare(trimmed);
          const info = stmt.run();
          const ch = Number(info.changes ?? 0);
          return { rowsAffected: ch, changes: ch, lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
        }
        sqlite.exec(trimmed);
        return { rowsAffected: 1, changes: 1, lastInsertRowid: 0 };
      }
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      if (/\bRETURNING\b/i.test(trimmed)) {
        const rows = stmt.all(bound) ?? [];
        return { rows, rowsAffected: rows.length, changes: rows.length, lastInsertRowid: 0 };
      }
      const info = stmt.run(bound);
      const ch = Number(info.changes ?? 0);
      return { rowsAffected: ch, changes: ch, lastInsertRowid: Number(info.lastInsertRowid ?? 0) };
    },
    async get(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row ?? null;
    },
    async all(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqlite.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return rows ?? [];
    },
    async exec(rawSql) {
      sqlite.exec(rawSql);
      return { ok: true };
    },
  };
}

async function setupHarness({ seedSharedSecret = true, seedLegacySecret = false } = {}) {
  const rawDb = createTestSqliteDb();
  const migrationMod = await import("../tgcloud/lib/migration-runner.js");
  const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
  const securityMod = await import("../tgcloud/lib/security-boundary.js");
  const s2sQueueMod = await import("../tgcloud/lib/s2s-queue.js");
  const routerMod = await import("../tgcloud/lib/router.js");

  await migrationMod.migrateUp(rawDb);

  if (seedSharedSecret) {
    await vaultMod.setSecret(
      rawDb,
      { keyName: "CF_S2S_SHARED_SECRET", secretVal: TEST_S2S_SECRET, description: "Test S2S shared secret" },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
    );
  }
  if (seedLegacySecret) {
    await vaultMod.setSecret(
      rawDb,
      { keyName: "CF_S2S_HMAC_SECRET", secretVal: TEST_LEGACY_SECRET, description: "Legacy unused secret" },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS }
    );
  }

  // Seed user + active price_alert so any unauthorized handler execution creates observable DB state change
  await rawDb.run(
    `INSERT INTO users (telegram_id, username, first_name, lang, channel_joined, created_at, updated_at, last_active_at)
     VALUES ('7001', 's2s_test_user', 'Ali', 'fa', 1, :now, :now, :now)`,
    { ":now": DEFAULT_NOW_SEC - 1000 }
  );
  await rawDb.run(
    `INSERT INTO price_alerts (id, user_id, symbol, price, direction, status, created_at, updated_at)
     VALUES ('alert_s2s_1', '7001', 'BTCUSDT', 90000, 'above', 'active', :now, :now)`,
    { ":now": DEFAULT_NOW_SEC - 500 }
  );

  const privilegedGateway = securityMod.createPrivilegedGateway(rawDb);
  const app = routerMod.createTelegramServerlessApp({
    rawDb,
    nowMs: DEFAULT_NOW_SEC * 1000,
  });

  async function countTable(tbl) {
    const row = await rawDb.get(`SELECT COUNT(*) AS cnt FROM ${tbl}`);
    return Number(row?.cnt || 0);
  }

  async function signRequest({
    secret = TEST_S2S_SECRET,
    timestamp = DEFAULT_NOW_SEC,
    nonce = "nonce_valid_0001",
    method = "POST",
    path = "/api/internal/s2s/alerts/trigger",
    action = "trigger_alert",
    bodyObj = { alert_id: "alert_s2s_1", trigger_price: 90500, trigger_ref: "trig_ref_1" },
    bodyRaw = undefined,
  } = {}) {
    const rawBody = bodyRaw !== undefined ? bodyRaw : JSON.stringify(bodyObj);
    const canonical = vaultMod.buildS2sCanonicalString({
      timestamp,
      nonce,
      method,
      path,
      action,
      bodyRaw: rawBody,
    });
    const sig = await vaultMod.computeHmacSha256Hex(secret, canonical);
    return {
      method,
      path,
      bodyRaw: rawBody,
      timestamp,
      nonce,
      action,
      signatureHex: sig,
      headers: {
        "Content-Type": "application/json",
        "X-S2S-Timestamp": String(timestamp),
        "X-S2S-Nonce": nonce,
        "X-S2S-Action": action,
        "X-S2S-Signature": sig,
      },
    };
  }

  async function assertZeroBusinessSideEffects() {
    const alertRow = await rawDb.get(`SELECT status, triggered_at, trigger_ref FROM price_alerts WHERE id = 'alert_s2s_1'`);
    assert.strictEqual(alertRow.status, "active", "price_alerts must stay active when S2S auth fails");
    assert.strictEqual(alertRow.triggered_at, null);
    assert.strictEqual(alertRow.trigger_ref, null);
    assert.strictEqual(await countTable("notifications"), 0, "notifications must remain empty");
    assert.strictEqual(await countTable("notification_queue"), 0, "notification_queue must remain empty");
    assert.strictEqual(await countTable("news_articles"), 0, "news_articles must remain empty");
  }

  return {
    rawDb,
    vaultMod,
    securityMod,
    s2sQueueMod,
    routerMod,
    privilegedGateway,
    app,
    countTable,
    signRequest,
    assertZeroBusinessSideEffects,
  };
}

describe("Batch 3B Phase 1 — Critical S2S Authentication Fail-Closed Suite", () => {
  it("1. Rejects requests with NO S2S headers (both router 401 and verifyS2sInboundRequest)", async () => {
    const { app, privilegedGateway, countTable, assertZeroBusinessSideEffects } = await setupHarness();
    const bodyRaw = JSON.stringify({ alert_id: "alert_s2s_1", trigger_price: 91000, trigger_ref: "t_nohdr" });

    // Direct gateway
    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          { method: "POST", path: "/api/internal/s2s/alerts/trigger", bodyRaw },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && String(err.code).startsWith("S2S_INVALID_")
    );

    // Router endpoint
    const res = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: { "Content-Type": "application/json" },
      body: bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(res.status, 401);
    const json = await res.json();
    assert.strictEqual(json.code, "S2S_UNAUTHORIZED");

    // Also on root /api/internal/s2s without headers
    const resRoot = await app.handleRequest({
      method: "GET",
      url: "/api/internal/s2s",
      headers: {},
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resRoot.status, 401);

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("2. Fails closed with 503 S2S_SECRET_NOT_CONFIGURED when CF_S2S_SHARED_SECRET is absent (even if legacy CF_S2S_HMAC_SECRET exists)", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness({
      seedSharedSecret: false,
      seedLegacySecret: true,
    });

    const signedWithLegacy = await signRequest({
      secret: TEST_LEGACY_SECRET,
      nonce: "nonce_unconfigured_001",
    });

    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: signedWithLegacy.timestamp,
            nonce: signedWithLegacy.nonce,
            method: signedWithLegacy.method,
            path: signedWithLegacy.path,
            action: signedWithLegacy.action,
            bodyRaw: signedWithLegacy.bodyRaw,
            signatureHex: signedWithLegacy.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 503 && err.code === "S2S_SECRET_NOT_CONFIGURED"
    );

    const res = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: signedWithLegacy.headers,
      body: signedWithLegacy.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(res.status, 503);
    const json = await res.json();
    assert.strictEqual(json.code, "S2S_SECRET_NOT_CONFIGURED");
    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("3. Rejects forged, tampered-body, and malformed signatures with 401 without claiming nonce", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();
    const signed = await signRequest({ nonce: "nonce_forged_001" });
    const badHexSig = "a".repeat(64);

    // Wrong 64-char hex signature
    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: signed.timestamp,
            nonce: "nonce_forged_direct",
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: signed.bodyRaw,
            signatureHex: badHexSig,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && err.code === "S2S_INVALID_SIGNATURE"
    );

    // Malformed non-hex signature
    const resNonHex = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: { ...signed.headers, "X-S2S-Nonce": "nonce_malformed_hex", "X-S2S-Signature": "not-valid-hex" },
      body: signed.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resNonHex.status, 401);

    // Body tampering after signing
    const tamperedBody = JSON.stringify({ alert_id: "alert_s2s_1", trigger_price: 99999, trigger_ref: "tamper" });
    const resTamper = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: signed.headers,
      body: tamperedBody,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resTamper.status, 401);
    assert.strictEqual((await resTamper.json()).code, "S2S_UNAUTHORIZED");

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("4. Accepts valid signature with CF_S2S_SHARED_SECRET, enforces keyName unification, and supports secret rotation grace window", async () => {
    const { rawDb, vaultMod, privilegedGateway, app, countTable } = await setupHarness();

    assert.strictEqual(vaultMod.DEFAULT_S2S_SECRET_KEY_NAME, "CF_S2S_SHARED_SECRET");

    // Legacy `secretKeyName` argument must be explicitly rejected (no silent fallback)
    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            secretKeyName: "CF_S2S_HMAC_SECRET",
            timestamp: DEFAULT_NOW_SEC,
            nonce: "nonce_legacy_arg_001",
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: "{}",
            signatureHex: "b".repeat(64),
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && err.code === "S2S_INVALID_SECRET_KEY_ARG"
    );

    const legacyHmacRes = await vaultMod.verifyS2sHmac(
      rawDb,
      {
        secretKeyName: "CF_S2S_HMAC_SECRET",
        timestamp: DEFAULT_NOW_SEC,
        nonce: "nonce_legacy_arg_002",
        method: "POST",
        path: "/api/internal/s2s/alerts/trigger",
        action: "trigger_alert",
        bodyRaw: "{}",
        signatureHex: "b".repeat(64),
      },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS, nowSec: DEFAULT_NOW_SEC }
    );
    assert.strictEqual(legacyHmacRes.ok, false);
    assert.strictEqual(legacyHmacRes.error, "LEGACY_SECRET_KEY_NAME_UNSUPPORTED");

    // Sign with signS2sOutboundRequest({ ..., path }) using unified default CF_S2S_SHARED_SECRET
    const bodyObj = { alert_id: "alert_s2s_1", trigger_price: 92000, trigger_ref: "trig_rot_1" };
    const bodyRaw = JSON.stringify(bodyObj);
    const preRotationOutbound = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/alerts/trigger",
      action: "trigger_alert",
      bodyRaw,
      timestamp: DEFAULT_NOW_SEC,
      nonce: "nonce_prerot_001",
    });
    assert.strictEqual(preRotationOutbound.pathBound, true);

    // Rotate secret with 600s grace window at DEFAULT_NOW_SEC
    await vaultMod.rotateSecret(
      rawDb,
      { keyName: "CF_S2S_SHARED_SECRET", newSecretVal: TEST_S2S_SECRET_ROTATED, gracePeriodSeconds: 600 },
      { callerToken: vaultMod.INTERNAL_VAULT_ACCESS, nowSec: DEFAULT_NOW_SEC }
    );

    // Signature created with previous secret still passes within grace period (DEFAULT_NOW_SEC + 100)
    const graceCheck = await privilegedGateway.verifyS2sInboundRequest(
      {
        timestamp: DEFAULT_NOW_SEC,
        nonce: preRotationOutbound.nonce,
        method: "POST",
        path: "/api/internal/s2s/alerts/trigger",
        action: "trigger_alert",
        bodyRaw,
        signatureHex: preRotationOutbound.headers["X-S2S-Signature"],
      },
      { nowSec: DEFAULT_NOW_SEC + 100 }
    );
    assert.strictEqual(graceCheck.ok, true);
    assert.strictEqual(graceCheck.keyVersion, 1);

    // Signature created with new rotated secret succeeds end-to-end via router
    const postRotationOutbound = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/alerts/trigger",
      action: "trigger_alert",
      bodyRaw,
      timestamp: DEFAULT_NOW_SEC + 10,
      nonce: "nonce_postrot_002",
    });
    const res = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: postRotationOutbound.headers,
      body: bodyRaw,
      nowMs: (DEFAULT_NOW_SEC + 10) * 1000,
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.status, "success");
    assert.strictEqual(await countTable("_s2s_nonces"), 2);
  });

  it("5. Rejects invalid timestamps (NaN, empty, 'abc', 0, negative, float, undefined, overflow) fail-closed", async () => {
    const { app, privilegedGateway, rawDb, countTable, assertZeroBusinessSideEffects } = await setupHarness();
    const vaultMod = await import("../tgcloud/lib/secrets-vault.js");
    const bodyRaw = JSON.stringify({ alert_id: "alert_s2s_1", trigger_price: 90500, trigger_ref: "t_badts" });
    const dummySig = "c".repeat(64);

    const invalidTimestamps = [undefined, null, "", "   ", "abc", "NaN", NaN, 0, "0", -100, "-100", 1760000000.5, "1760000000.5", "99999999999999999999", Infinity];

    for (let i = 0; i < invalidTimestamps.length; i++) {
      const badTs = invalidTimestamps[i];
      await assert.rejects(
        () =>
          privilegedGateway.verifyS2sInboundRequest(
            {
              timestamp: badTs,
              nonce: `nonce_badts_${i}`,
              method: "POST",
              path: "/api/internal/s2s/alerts/trigger",
              action: "trigger_alert",
              bodyRaw,
              signatureHex: dummySig,
            },
            { nowSec: DEFAULT_NOW_SEC }
          ),
        (err) => err.status === 401 && err.code === "S2S_INVALID_TIMESTAMP"
      );

      const headers = {
        "Content-Type": "application/json",
        "X-S2S-Nonce": `nonce_badts_http_${i}`,
        "X-S2S-Action": "trigger_alert",
        "X-S2S-Signature": dummySig,
      };
      if (badTs !== undefined && badTs !== null) {
        headers["X-S2S-Timestamp"] = String(badTs);
      }
      const res = await app.handleRequest({
        method: "POST",
        url: "/api/internal/s2s/alerts/trigger",
        headers,
        body: bodyRaw,
        nowMs: DEFAULT_NOW_SEC * 1000,
      });
      assert.strictEqual(res.status, 401, `Expected 401 for bad timestamp ${String(badTs)}`);
      assert.strictEqual((await res.json()).code, "S2S_UNAUTHORIZED");
    }

    // verifyS2sHmac and verifyAndClaimS2sNonce must also reject invalid timestamps independently
    const hmacBadTs = await vaultMod.verifyS2sHmac(
      rawDb,
      {
        timestamp: NaN,
        nonce: "nonce_badts_direct",
        method: "POST",
        path: "/api/internal/s2s/alerts/trigger",
        action: "trigger_alert",
        bodyRaw,
        signatureHex: dummySig,
      },
      { nowSec: DEFAULT_NOW_SEC }
    );
    assert.strictEqual(hmacBadTs.ok, false);
    assert.strictEqual(hmacBadTs.error, "INVALID_TIMESTAMP");

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("6. Rejects expired timestamps (nowSec - 301) while allowing boundary (nowSec - 300)", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();

    const expiredSig = await signRequest({
      timestamp: DEFAULT_NOW_SEC - 301,
      nonce: "nonce_expired_301",
    });

    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: expiredSig.timestamp,
            nonce: expiredSig.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: expiredSig.bodyRaw,
            signatureHex: expiredSig.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && err.code === "S2S_TIMESTAMP_OUT_OF_WINDOW"
    );

    const resExpired = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: expiredSig.headers,
      body: expiredSig.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resExpired.status, 401);
    assert.strictEqual((await resExpired.json()).code, "S2S_TIMESTAMP_OUT_OF_WINDOW");
    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();

    // Boundary check: exactly 300s old succeeds
    const boundarySig = await signRequest({
      timestamp: DEFAULT_NOW_SEC - 300,
      nonce: "nonce_boundary_300",
    });
    const resBoundary = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: boundarySig.headers,
      body: boundarySig.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resBoundary.status, 200);
  });

  it("7. Rejects future timestamps outside skew window (nowSec + 301)", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();
    const futureSig = await signRequest({
      timestamp: DEFAULT_NOW_SEC + 301,
      nonce: "nonce_future_301",
    });

    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: futureSig.timestamp,
            nonce: futureSig.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: futureSig.bodyRaw,
            signatureHex: futureSig.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && err.code === "S2S_TIMESTAMP_OUT_OF_WINDOW"
    );

    const res = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: futureSig.headers,
      body: futureSig.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(res.status, 401);
    assert.strictEqual((await res.json()).code, "S2S_TIMESTAMP_OUT_OF_WINDOW");
    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("8. Rejects empty, whitespace, too-short, or reserved 'mev:' nonces without mutating _s2s_nonces", async () => {
    const { app, privilegedGateway, s2sQueueMod, rawDb, countTable, assertZeroBusinessSideEffects } = await setupHarness();
    const bodyRaw = JSON.stringify({ alert_id: "alert_s2s_1", trigger_price: 90500, trigger_ref: "t_badnonce" });
    const badNonces = [undefined, null, "", "   ", "ab", "bad nonce with spaces", "mev:7001:mission_1"];

    for (const badNonce of badNonces) {
      await assert.rejects(
        () =>
          privilegedGateway.verifyS2sInboundRequest(
            {
              timestamp: DEFAULT_NOW_SEC,
              nonce: badNonce,
              method: "POST",
              path: "/api/internal/s2s/alerts/trigger",
              action: "trigger_alert",
              bodyRaw,
              signatureHex: "d".repeat(64),
            },
            { nowSec: DEFAULT_NOW_SEC }
          ),
        (err) => err.status === 401 && err.code === "S2S_INVALID_NONCE"
      );

      const qRes = await s2sQueueMod.verifyAndClaimS2sNonce(
        rawDb,
        {
          nonce: badNonce,
          method: "POST",
          path: "/api/internal/s2s/alerts/trigger",
          action: "trigger_alert",
          timestamp: DEFAULT_NOW_SEC,
        },
        { nowSec: DEFAULT_NOW_SEC }
      );
      assert.strictEqual(qRes.ok, false);

      const headers = {
        "Content-Type": "application/json",
        "X-S2S-Timestamp": String(DEFAULT_NOW_SEC),
        "X-S2S-Action": "trigger_alert",
        "X-S2S-Signature": "d".repeat(64),
      };
      if (badNonce !== undefined && badNonce !== null) {
        headers["X-S2S-Nonce"] = String(badNonce);
      }
      const res = await app.handleRequest({
        method: "POST",
        url: "/api/internal/s2s/alerts/trigger",
        headers,
        body: bodyRaw,
        nowMs: DEFAULT_NOW_SEC * 1000,
      });
      assert.strictEqual(res.status, 401);
    }

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("9. Blocks replayed nonces with 409 S2S_NONCE_REPLAY / S2S_NONCE_REPLAY_DETECTED (handler executes ONCE)", async () => {
    const { app, privilegedGateway, rawDb, signRequest, countTable } = await setupHarness();
    const bodyObj = { alert_id: "alert_s2s_1", trigger_price: 92500, trigger_ref: "trig_replay_1" };
    const signed = await signRequest({
      nonce: "nonce_replay_once_001",
      bodyObj,
    });

    // First router request succeeds
    const r1 = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: signed.headers,
      body: signed.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(await countTable("notifications"), 1);
    assert.strictEqual(await countTable("notification_queue"), 1);

    // Second router request with exact same nonce MUST return 409 and NOT add duplicate notifications/queue entries
    const r2 = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: signed.headers,
      body: signed.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(r2.status, 409);
    const r2Json = await r2.json();
    assert.strictEqual(r2Json.code, "S2S_NONCE_REPLAY");

    // Direct gateway replay throws 409 S2S_NONCE_REPLAY_DETECTED
    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: signed.timestamp,
            nonce: signed.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: signed.bodyRaw,
            signatureHex: signed.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 409 && err.code === "S2S_NONCE_REPLAY_DETECTED"
    );

    assert.strictEqual(await countTable("notifications"), 1);
    assert.strictEqual(await countTable("notification_queue"), 1);
    const nonceRows = await rawDb.all(`SELECT nonce, action FROM _s2s_nonces`);
    assert.strictEqual(nonceRows.length, 1);
    assert.strictEqual(nonceRows[0].action, "POST:/api/internal/s2s/alerts/trigger:trigger_alert");
  });

  it("10. Blocks Method Confusion (valid POST signature replayed as GET, and validly signed GET) with 403", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();

    const postSigned = await signRequest({
      method: "POST",
      path: "/api/internal/s2s/alerts/trigger",
      action: "trigger_alert",
      nonce: "nonce_method_conf_1",
    });

    // Replay POST signature over GET in router
    const resReplayGet = await app.handleRequest({
      method: "GET",
      url: "/api/internal/s2s/alerts/trigger",
      headers: postSigned.headers,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resReplayGet.status, 403);
    assert.strictEqual((await resReplayGet.json()).code, "S2S_METHOD_NOT_ALLOWED");

    // Attacker even signs a GET request properly with shared secret -> still blocked 403 S2S_METHOD_NOT_ALLOWED
    const getSigned = await signRequest({
      method: "GET",
      path: "/api/internal/s2s/alerts/trigger",
      action: "trigger_alert",
      nonce: "nonce_method_conf_2",
      bodyRaw: "",
    });
    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: getSigned.timestamp,
            nonce: getSigned.nonce,
            method: "GET",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: "",
            signatureHex: getSigned.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 403 && err.code === "S2S_METHOD_NOT_ALLOWED"
    );

    const resValidGet = await app.handleRequest({
      method: "GET",
      url: "/api/internal/s2s/alerts/trigger",
      headers: getSigned.headers,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resValidGet.status, 403);
    assert.strictEqual((await resValidGet.json()).code, "S2S_METHOD_NOT_ALLOWED");

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("11. Blocks Path Confusion, unregistered S2S paths, and path traversal attacks", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();

    // Valid signature for news/ingest replayed to alerts/trigger with original action -> 403 S2S_ACTION_MISMATCH
    const newsBody = JSON.stringify({ articles: [{ url: "https://example.com/1", title: "BTC" }] });
    const newsSigned = await signRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "ingest_news",
      nonce: "nonce_path_conf_1",
      bodyRaw: newsBody,
    });

    const resCrossPathSameAction = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: newsSigned.headers,
      body: newsBody,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resCrossPathSameAction.status, 403);
    assert.strictEqual((await resCrossPathSameAction.json()).code, "S2S_ACTION_MISMATCH");

    // Cross-path replay where attacker swaps X-S2S-Action header to target's action -> 401 S2S_INVALID_SIGNATURE
    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: newsSigned.timestamp,
            nonce: newsSigned.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: newsBody,
            signatureHex: newsSigned.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && err.code === "S2S_INVALID_SIGNATURE"
    );

    const resCrossPathSwappedAction = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: { ...newsSigned.headers, "X-S2S-Action": "trigger_alert" },
      body: newsBody,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resCrossPathSwappedAction.status, 401);
    assert.strictEqual((await resCrossPathSwappedAction.json()).code, "S2S_UNAUTHORIZED");

    // Unregistered S2S route -> 403 S2S_PATH_NOT_ALLOWED
    const unknownPathSigned = await signRequest({
      method: "POST",
      path: "/api/internal/s2s/admin/grant",
      action: "trigger_alert",
      nonce: "nonce_path_unknown_1",
      bodyRaw: newsBody,
    });
    const resUnknownPath = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/admin/grant",
      headers: unknownPathSigned.headers,
      body: newsBody,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resUnknownPath.status, 403);
    assert.strictEqual((await resUnknownPath.json()).code, "S2S_PATH_NOT_ALLOWED");

    // Path traversal / double slash / encoded dot / fragment -> 401 S2S_UNAUTHORIZED (S2S_INVALID_PATH)
    for (const badUrl of [
      "/api/internal/s2s/alerts/trigger/../news/ingest",
      "/api/internal/s2s/alerts/trigger/%2e%2e/news/ingest",
      "/api/internal/s2s//alerts/trigger",
      "/api/internal/s2s/alerts/trigger#spoof",
    ]) {
      const resTrav = await app.handleRequest({
        method: "POST",
        url: badUrl,
        headers: newsSigned.headers,
        body: newsBody,
        nowMs: DEFAULT_NOW_SEC * 1000,
      });
      assert.strictEqual(resTrav.status, 401, `Expected 401 for traversal path ${badUrl}`);
      assert.strictEqual((await resTrav.json()).code, "S2S_UNAUTHORIZED");
    }

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("12. Blocks Action Mismatch (validly signed wrong action for target path) with 403 S2S_ACTION_MISMATCH", async () => {
    const { app, privilegedGateway, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();

    const mismatchedSigned = await signRequest({
      method: "POST",
      path: "/api/internal/s2s/alerts/trigger",
      action: "ingest_news",
      nonce: "nonce_action_mismatch_1",
    });

    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: mismatchedSigned.timestamp,
            nonce: mismatchedSigned.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "ingest_news",
            bodyRaw: mismatchedSigned.bodyRaw,
            signatureHex: mismatchedSigned.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 403 && err.code === "S2S_ACTION_MISMATCH"
    );

    const res = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: mismatchedSigned.headers,
      body: mismatchedSigned.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(res.status, 403);
    assert.strictEqual((await res.json()).code, "S2S_ACTION_MISMATCH");
    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("13. Rejects signatures WITHOUT path binding (legacy dot-joined v1 & fail-closed outbound without path)", async () => {
    const { rawDb, app, privilegedGateway, vaultMod, countTable, assertZeroBusinessSideEffects } = await setupHarness();
    const bodyRaw = JSON.stringify({ alert_id: "alert_s2s_1", trigger_price: 90500, trigger_ref: "t_nopath" });

    // Legacy v1 dot-joined canonical format (no path)
    const legacyCanonicalV1 = `${DEFAULT_NOW_SEC}.nonce_legacy_v1_001.POST.trigger_alert.${bodyRaw}`;
    const legacyV1Sig = await vaultMod.computeHmacSha256Hex(TEST_S2S_SECRET, legacyCanonicalV1);
    const resLegacyV1 = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: {
        "Content-Type": "application/json",
        "X-S2S-Timestamp": String(DEFAULT_NOW_SEC),
        "X-S2S-Nonce": "nonce_legacy_v1_001",
        "X-S2S-Action": "trigger_alert",
        "X-S2S-Signature": legacyV1Sig,
      },
      body: bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resLegacyV1.status, 401);
    assert.strictEqual((await resLegacyV1.json()).code, "S2S_UNAUTHORIZED");

    // Outbound signing WITHOUT path must fail closed immediately (no allowUnboundPath fallback)
    await assert.rejects(
      () =>
        privilegedGateway.signS2sOutboundRequest({
          method: "POST",
          action: "trigger_alert",
          bodyRaw,
          timestamp: DEFAULT_NOW_SEC,
          nonce: "nonce_unbound_out_001",
        }),
      /S2S_OUTBOUND_PATH_REQUIRED/
    );

    // Manually forged unbound v2 signature (empty path segment) must ALSO fail closed on inbound verification
    const manualUnboundCanonical = `v2\n${DEFAULT_NOW_SEC}\nnonce_unbound_out_001\nPOST\n\ntrigger_alert\n${bodyRaw}`;
    const manualUnboundSig = await vaultMod.computeHmacSha256Hex(TEST_S2S_SECRET, manualUnboundCanonical);
    const resUnbound = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: {
        "Content-Type": "application/json",
        "X-S2S-Timestamp": String(DEFAULT_NOW_SEC),
        "X-S2S-Nonce": "nonce_unbound_out_001",
        "X-S2S-Action": "trigger_alert",
        "X-S2S-Signature": manualUnboundSig,
      },
      body: bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resUnbound.status, 401);
    assert.strictEqual((await resUnbound.json()).code, "S2S_UNAUTHORIZED");

    // Direct buildS2sCanonicalString / verifyS2sHmac / verifyS2sInboundRequest require path
    assert.throws(
      () =>
        vaultMod.buildS2sCanonicalString({
          timestamp: DEFAULT_NOW_SEC,
          nonce: "nonce_direct_nopath",
          method: "POST",
          action: "trigger_alert",
          bodyRaw,
        }),
      /S2S_CANONICAL_PATH_REQUIRED/
    );

    const directHmacNoPath = await vaultMod.verifyS2sHmac(
      rawDb,
      {
        timestamp: DEFAULT_NOW_SEC,
        nonce: "nonce_direct_nopath",
        method: "POST",
        action: "trigger_alert",
        bodyRaw,
        signatureHex: manualUnboundSig,
      },
      { nowSec: DEFAULT_NOW_SEC }
    );
    assert.strictEqual(directHmacNoPath.ok, false);
    assert.strictEqual(directHmacNoPath.error, "MISSING_OR_INVALID_PATH");

    await assert.rejects(
      () =>
        privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: DEFAULT_NOW_SEC,
            nonce: "nonce_direct_nopath",
            method: "POST",
            action: "trigger_alert",
            bodyRaw,
            signatureHex: manualUnboundSig,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) => err.status === 401 && err.code === "S2S_INVALID_PATH"
    );

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
  });

  it("14. Fails closed with 500 on internal DB errors during verification without leaking SQL/stack/secrets", async () => {
    const base = await setupHarness();
    const { vaultMod, securityMod, routerMod, signRequest, rawDb, assertZeroBusinessSideEffects } = base;

    const sensitiveMarker = "SENSITIVE_SQLITE_INTERNAL_TOKEN_LEAK_TEST";
    const faultyDb = {
      async get(sql, params) {
        if (String(sql).includes("_system_secrets")) {
          throw new Error(`SQLITE_BUSY: locked while reading ${sensitiveMarker}`);
        }
        return await rawDb.get(sql, params);
      },
      async all(sql, params) {
        return await rawDb.all(sql, params);
      },
      async run(sql, params) {
        if (String(sql).includes("_s2s_nonces")) {
          throw new Error(`SQLITE_IOERR: disk fault ${sensitiveMarker}`);
        }
        return await rawDb.run(sql, params);
      },
      async exec(sql) {
        return await rawDb.exec(sql);
      },
    };

    const faultyGw = securityMod.createPrivilegedGateway(faultyDb);
    const faultyApp = routerMod.createTelegramServerlessApp({
      rawDb: faultyDb,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });

    const validSigned = await signRequest({ nonce: "nonce_internal_err_1" });

    // Direct gateway throws sanitized 500 S2S_VERIFICATION_INTERNAL_ERROR
    await assert.rejects(
      () =>
        faultyGw.verifyS2sInboundRequest(
          {
            timestamp: validSigned.timestamp,
            nonce: validSigned.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: validSigned.bodyRaw,
            signatureHex: validSigned.signatureHex,
          },
          { nowSec: DEFAULT_NOW_SEC }
        ),
      (err) =>
        err.status === 500 &&
        err.code === "S2S_VERIFICATION_INTERNAL_ERROR" &&
        !String(err.message).includes(sensitiveMarker)
    );

    // Router returns sanitized 500 S2S_VERIFICATION_UNAVAILABLE with zero internal leaks
    const resDbFail = await faultyApp.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: validSigned.headers,
      body: validSigned.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resDbFail.status, 500);
    const textDbFail = await resDbFail.text();
    assert.ok(!textDbFail.includes(sensitiveMarker), "Response must never leak internal error details");
    assert.ok(!textDbFail.includes("SQLITE_"), "Response must never leak SQLite codes");
    assert.ok(!textDbFail.includes(TEST_S2S_SECRET), "Response must never leak shared secret");
    const jsonDbFail = JSON.parse(textDbFail);
    assert.strictEqual(jsonDbFail.code, "S2S_VERIFICATION_UNAVAILABLE");

    // Also test internal error specifically during nonce claim (after HMAC succeeds)
    const nonceFailDb = {
      ...rawDb,
      async run(sql, params) {
        if (String(sql).includes("_s2s_nonces")) {
          throw new Error(`SQLITE_CORRUPT: nonce error ${sensitiveMarker}`);
        }
        return await rawDb.run(sql, params);
      },
    };
    const nonceFailApp = routerMod.createTelegramServerlessApp({
      rawDb: nonceFailDb,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    const resNonceFail = await nonceFailApp.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: validSigned.headers,
      body: validSigned.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resNonceFail.status, 500);
    const textNonceFail = await resNonceFail.text();
    assert.ok(!textNonceFail.includes(sensitiveMarker));
    assert.strictEqual(JSON.parse(textNonceFail).code, "S2S_VERIFICATION_UNAVAILABLE");

    // Also test fail-closed when server reference clock `nowSec` is invalid (direct gateway)
    await assert.rejects(
      () =>
        base.privilegedGateway.verifyS2sInboundRequest(
          {
            timestamp: validSigned.timestamp,
            nonce: validSigned.nonce,
            method: "POST",
            path: "/api/internal/s2s/alerts/trigger",
            action: "trigger_alert",
            bodyRaw: validSigned.bodyRaw,
            signatureHex: validSigned.signatureHex,
          },
          { nowSec: NaN }
        ),
      (err) => err.status === 500 && err.code === "S2S_INVALID_SERVER_TIME"
    );

    void vaultMod;
    await assertZeroBusinessSideEffects();
  });

  it("15. Guarantees zero business handler execution across mixed sequential/parallel invalid attempts", async () => {
    const { app, rawDb, signRequest, countTable, assertZeroBusinessSideEffects } = await setupHarness();

    const validForNews = await signRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "ingest_news",
      nonce: "nonce_mix_news_1",
      bodyObj: { articles: [{ url: "https://example.com/a1", title: "Invalid Path Test" }] },
    });

    const attempts = [
      app.handleRequest({
        method: "POST",
        url: "/api/internal/s2s/alerts/trigger",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alert_id: "alert_s2s_1", trigger_price: 91000 }),
        nowMs: DEFAULT_NOW_SEC * 1000,
      }),
      app.handleRequest({
        method: "POST",
        url: "/api/internal/s2s/alerts/trigger",
        headers: validForNews.headers,
        body: validForNews.bodyRaw,
        nowMs: DEFAULT_NOW_SEC * 1000,
      }),
      app.handleRequest({
        method: "PUT",
        url: "/api/internal/s2s/news/ingest",
        headers: validForNews.headers,
        body: validForNews.bodyRaw,
        nowMs: DEFAULT_NOW_SEC * 1000,
      }),
      app.handleRequest({
        method: "POST",
        url: "/api/internal/s2s/news/ingest",
        headers: { ...validForNews.headers, "X-S2S-Signature": "e".repeat(64) },
        body: validForNews.bodyRaw,
        nowMs: DEFAULT_NOW_SEC * 1000,
      }),
    ];

    const responses = await Promise.all(attempts);
    for (const r of responses) {
      assert.ok(r.status >= 400 && r.status < 500, `Unexpected non-error status: ${r.status}`);
    }

    assert.strictEqual(await countTable("_s2s_nonces"), 0);
    await assertZeroBusinessSideEffects();
    assert.strictEqual((await rawDb.all(`SELECT id FROM news_articles`)).length, 0);
  });

  it("16. Valid end-to-end requests succeed for both registered S2S routes and preserve mission_evidence nonces during pruning", async () => {
    const { app, privilegedGateway, rawDb, signRequest, countTable } = await setupHarness();

    // Seed expired mission_evidence row (expires_at <= nowSec) + active mission_evidence row
    await rawDb.run(
      `INSERT INTO _s2s_nonces (nonce, action, expires_at, created_at)
       VALUES ('mev:7001:daily_task:old', 'mission_evidence:daily_task', :exp, :cre)`,
      { ":exp": DEFAULT_NOW_SEC - 10, ":cre": DEFAULT_NOW_SEC - 100 }
    );

    // 1. Valid POST /api/internal/s2s/alerts/trigger
    const alertSigned = await signRequest({
      method: "POST",
      path: "/api/internal/s2s/alerts/trigger",
      action: "trigger_alert",
      nonce: "nonce_valid_e2e_alert_1",
      bodyObj: { alert_id: "alert_s2s_1", trigger_price: 93000, trigger_ref: "trig_e2e_1" },
    });
    const resAlert = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/alerts/trigger",
      headers: alertSigned.headers,
      body: alertSigned.bodyRaw,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resAlert.status, 200);
    const alertJson = await resAlert.json();
    assert.strictEqual(alertJson.status, "success");
    assert.strictEqual(alertJson.alert_id, "alert_s2s_1");

    const updatedAlert = await rawDb.get(`SELECT status, trigger_ref FROM price_alerts WHERE id = 'alert_s2s_1'`);
    assert.strictEqual(updatedAlert.status, "triggered");
    assert.strictEqual(updatedAlert.trigger_ref, "trig_e2e_1");
    assert.strictEqual(await countTable("notifications"), 1);
    assert.strictEqual(await countTable("notification_queue"), 1);

    // 2. Valid POST /api/internal/s2s/news/ingest (signed with outbound helper)
    const newsBody = JSON.stringify({
      articles: [
        {
          url: "https://news.example.com/btc-93k",
          title: "Bitcoin 93k",
          category: "bitcoin",
          sentiment: "bullish",
          impact: "high",
          pub_date: "2026-12-05T12:00:00Z",
        },
      ],
    });
    const newsOutbound = await privilegedGateway.signS2sOutboundRequest({
      method: "POST",
      path: "/api/internal/s2s/news/ingest",
      action: "ingest_news",
      bodyRaw: newsBody,
      timestamp: DEFAULT_NOW_SEC,
      nonce: "nonce_valid_e2e_news_2",
    });
    const resNews = await app.handleRequest({
      method: "POST",
      url: "/api/internal/s2s/news/ingest",
      headers: newsOutbound.headers,
      body: newsBody,
      nowMs: DEFAULT_NOW_SEC * 1000,
    });
    assert.strictEqual(resNews.status, 200);
    const newsJson = await resNews.json();
    assert.strictEqual(newsJson.status, "success");
    assert.strictEqual(newsJson.ingested, 1);
    assert.strictEqual(await countTable("news_articles"), 1);

    // Verify mission_evidence row was preserved despite opportunistic prune
    const mevRow = await rawDb.get(`SELECT nonce, action FROM _s2s_nonces WHERE nonce = 'mev:7001:daily_task:old'`);
    assert.ok(mevRow, "Opportunistic S2S nonce pruning must never delete mission_evidence rows");
  });
});
