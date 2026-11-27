"use strict";

/**
 * P3-B.12 — Deployable Source Tree Guard & Read-Only Audit Engine Verification
 *
 * Ensures the unsafe public CLI-only wrapper (`tgcloud/endpoints/remote-readonly-audit.js`)
 * is absent from the deployable source tree (independent of Git tracking status),
 * while verifying that `tgcloud/lib/remote-readonly-audit.js` preserves strict
 * SELECT-only, fail-closed, secret-redacting, V8/SDK-compatible behavior.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");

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
          export async function fetch(...args) {
            return await globalThis.fetch(...args);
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
          export class EndpointError extends Error {
            constructor(description, parameters = {}) {
              super(description);
              this.name = "EndpointError";
              this.parameters = parameters || {};
            }
          }
          export default { EndpointError };
        `,
      };
    }
    if (
      url.startsWith("file://") &&
      url.includes("/tgcloud/") &&
      url.endsWith(".js")
    ) {
      return {
        format: "module",
        shortCircuit: true,
        source: fs.readFileSync(new URL(url), "utf8"),
      };
    }
    return nextLoad(url, context);
  },
});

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

function createWritableSqliteAdapter(sqliteDb) {
  return {
    async run(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      const res = stmt.run(bound);
      return {
        rowsAffected: Number(res.changes || 0),
        lastInsertRowid: Number(res.lastInsertRowid || 0),
        rows: [],
      };
    },
    async get(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.get(bound) || null;
    },
    async all(sql, params) {
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.all(bound);
    },
  };
}

function createStrictReadOnlySpyAdapter(sqliteDb) {
  const executedQueries = [];

  function recordAndAssertSelect(method, sql, params) {
    const sqlStr = String(sql || "").trim();
    executedQueries.push({ method, sql: sqlStr, params: params || null });
    assert.match(sqlStr, /^SELECT\b/i);
    assert.equal(
      /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE)\b/i.test(
        sqlStr
      ),
      false
    );
  }

  return {
    executedQueries,
    async run(sql) {
      executedQueries.push({ method: "run", sql: String(sql || ""), params: null });
      throw new Error("SPY_WRITE_FORBIDDEN: db.run() must never be called");
    },
    async get(sql, params) {
      recordAndAssertSelect("get", sql, params);
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.get(bound) || null;
    },
    async all(sql, params) {
      recordAndAssertSelect("all", sql, params);
      const stmt = sqliteDb.prepare(sql);
      const bound = normalizeParams(sql, params);
      return stmt.all(bound);
    },
  };
}

async function createFullyBootstrappedDb() {
  const sqliteDb = new DatabaseSync(":memory:");
  const writable = createWritableSqliteAdapter(sqliteDb);
  const bootstrapMod = await import("../tgcloud/lib/bootstrap.js");
  await bootstrapMod.runSecureBootstrap(writable, { nowSec: 1700000000 });
  sqliteDb
    .prepare(
      `INSERT INTO admins (telegram_id, role, active, created_at)
       VALUES (:tid, :role, :active, :ts)`
    )
    .run({
      ":tid": "831704732",
      ":role": "super_admin",
      ":active": 1,
      ":ts": 1700000000,
    });
  return sqliteDb;
}

describe("P3-B.12 — Audit Endpoint Removal & Library Read-Only Verification", () => {
  it("regression guard: tgcloud/endpoints/remote-readonly-audit.js is absent from the deployable source tree and CLI scanFiles()", async () => {
    const removedEndpointPath = path.join(
      ROOT,
      "tgcloud/endpoints/remote-readonly-audit.js"
    );
    assert.equal(
      fs.existsSync(removedEndpointPath),
      false,
      "Unsafe unauthenticated tgcloud/endpoints/remote-readonly-audit.js must not exist in deployable tree"
    );

    const endpointFiles = fs.readdirSync(path.join(ROOT, "tgcloud/endpoints"));
    assert.equal(
      endpointFiles.some((f) => f.toLowerCase().includes("remote-readonly-audit")),
      false,
      "No remote-readonly-audit endpoint file may reside under tgcloud/endpoints/"
    );

    const handlerFiles = fs.readdirSync(path.join(ROOT, "tgcloud/handlers"));
    assert.equal(
      handlerFiles.some((f) => f.toLowerCase().includes("remote-readonly-audit")),
      false,
      "No remote-readonly-audit handler file may reside under tgcloud/handlers/"
    );

    // Verify directly via @tgcloud/cli scanner (independent of Git tracking status)
    const prevCwd = process.cwd();
    let scanned;
    let runnable;
    try {
      process.chdir(ROOT);
      const scannerMod = await import(
        "../node_modules/@tgcloud/cli/src/core/scanner.js"
      );
      const layoutMod = await import(
        "../node_modules/@tgcloud/cli/src/core/project-layout.js"
      );
      scanned = scannerMod.scanFiles();
      runnable = layoutMod.runnableDirs();
    } finally {
      process.chdir(prevCwd);
    }

    assert.equal(
      scanned.includes("endpoints/remote-readonly-audit.js"),
      false,
      "CLI scanFiles() must not discover endpoints/remote-readonly-audit.js"
    );
    assert.equal(
      scanned.includes("lib/remote-readonly-audit.js"),
      true,
      "Library module lib/remote-readonly-audit.js must remain preserved"
    );
    assert.equal(runnable.includes("lib"), false);
    assert.deepEqual(runnable, ["handlers", "endpoints"]);
  });

  it("preserves runRemoteReadOnlyAudit with strictly SELECT-only execution and zero write exposure", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");

    const result = await auditMod.runRemoteReadOnlyAudit({
      db: spyDb,
      targetAppId: "8755978320",
    });

    assert.equal(result.ok, true);
    assert.equal(result.readOnly, true);
    assert.equal(result.queryMode, "SELECT_ONLY");
    assert.equal(result.bootstrapState, "already_bootstrapped");
    assert.equal(result.schema.actualCounts.tables, 57);
    assert.equal(result.triggers.matchedSqlCount, 18);
    assert.equal(result.seeds.verifiedCount, 10);
    assert.ok(spyDb.executedQueries.length > 0);
    assert.equal(
      spyDb.executedQueries.every((q) => q.method !== "run" && /^SELECT\b/i.test(q.sql)),
      true
    );

    const proxy = auditMod.createReadOnlyDbProxy(spyDb);
    await assert.rejects(
      () => proxy.run("SELECT 1"),
      /READONLY_AUDIT_WRITE_FORBIDDEN/
    );
    for (const badSql of [
      "INSERT INTO admins (telegram_id) VALUES ('1')",
      "UPDATE admins SET active = 0",
      "DELETE FROM admins",
      "DROP TABLE admins",
      "PRAGMA table_info(admins)",
      "SELECT 1; DELETE FROM admins",
    ]) {
      assert.throws(() => auditMod.assertReadOnlySelectSql(badSql), /READONLY_SQL_/);
      await assert.rejects(() => proxy.get(badSql), /READONLY_SQL_/);
      await assert.rejects(() => proxy.all(badSql), /READONLY_SQL_/);
    }
  });

  it("fails closed on mismatched or Production target claims with zero SQL queries", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");

    const untrustedCases = [
      { targetAppId: "999999999" },
      { telegramAppId: "111111111" },
      { ctx: { appId: "222222222" } },
      { input: { targetAppId: "333333333" } },
      { environment: "production" },
      { webAppUrl: "https://api.amirbtc.com/" },
      { cloudflareBaseUrl: "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev" },
      { requiredChannel: "@amir_btc_2024" },
      { botUsername: "@amirbtcassistantbot" },
    ];

    for (const badCase of untrustedCases) {
      const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
      const res = await auditMod.runRemoteReadOnlyAudit({
        db: spyDb,
        ...badCase,
      });
      assert.equal(res.ok, false);
      assert.equal(res.appIdVerification.verified, false);
      assert.equal(res.readyForBootstrap, false);
      assert.equal(res.queriesExecuted, 0);
      assert.equal(spyDb.executedQueries.length, 0);
    }
  });

  it("redacts tokens/secrets on DB errors and never leaks Telegram IDs, PII, or nonces", async () => {
    const sqliteDb = await createFullyBootstrappedDb();
    sqliteDb
      .prepare(
        `INSERT INTO users (telegram_id, username, first_name, created_at, updated_at)
         VALUES (:tid, :uname, :fname, :ts, :ts)`
      )
      .run({
        ":tid": "998877665",
        ":uname": "private_user_handle",
        ":fname": "SensitiveFirstName",
        ":ts": 1700000000,
      });
    sqliteDb
      .prepare(
        `INSERT INTO _system_secrets (key_name, secret_val, rotated_at, updated_at)
         VALUES (:k, :v, :ts, :ts)`
      )
      .run({
        ":k": "internal_bot_secret_key",
        ":v": "sk_test_sensitive_secret_value_999",
        ":ts": 1700000000,
      });
    sqliteDb
      .prepare(
        `INSERT INTO _s2s_nonces (nonce, "action", expires_at, created_at)
         VALUES (:nonce, :action, :exp, :ts)`
      )
      .run({
        ":nonce": "__bootstrap_lock__:default",
        ":action": "bootstrap_lock:secret_lock_owner_uuid_12345",
        ":exp": 9999999999,
        ":ts": 1700000000,
      });

    const spyDb = createStrictReadOnlySpyAdapter(sqliteDb);
    const auditMod = await import("../tgcloud/lib/remote-readonly-audit.js");
    const res = await auditMod.runRemoteReadOnlyAudit({
      db: spyDb,
      targetAppId: "8755978320",
    });

    const serialized = JSON.stringify(res);
    for (const secretStr of [
      "831704732",
      "998877665",
      "private_user_handle",
      "SensitiveFirstName",
      "internal_bot_secret_key",
      "sk_test_sensitive_secret_value_999",
      "secret_lock_owner_uuid_12345",
      "__bootstrap_lock__:default",
    ]) {
      assert.equal(serialized.includes(secretStr), false);
    }

    const failingDb = {
      async get() {
        throw new Error(
          "Failure with 123456789:BotTokenSecretValueXYZ and Bearer SecretBearerTokenXYZ"
        );
      },
      async all() {
        throw new Error("Failure with sk_live_secret_value_123456");
      },
    };
    const errRes = await auditMod.runRemoteReadOnlyAudit({
      db: failingDb,
      targetAppId: "8755978320",
    });
    assert.equal(errRes.ok, false);
    const errSerialized = JSON.stringify(errRes);
    assert.equal(errSerialized.includes("BotTokenSecretValueXYZ"), false);
    assert.equal(errSerialized.includes("SecretBearerTokenXYZ"), false);
    assert.equal(errSerialized.includes("sk_live_secret_value_123456"), false);
  });

  it("confirms lib/remote-readonly-audit.js maintains V8/SDK compliance and zero Production/Cloudflare literals", async () => {
    const src = fs.readFileSync(
      path.join(ROOT, "tgcloud/lib/remote-readonly-audit.js"),
      "utf8"
    );
    assert.match(src, /from\s+"sdk\/db"/);
    assert.equal(/\bnode:(fs|path|crypto|sqlite|os|child_process)\b/.test(src), false);
    assert.equal(/\bprocess\.env\b/.test(src), false);
    assert.equal(/\bctx\.env\b/.test(src), false);
    assert.equal(/\bdb\.run\s*\(/.test(src), false);
    assert.equal(/\b(BEGIN|COMMIT|ROLLBACK)\b/.test(src), false);
    assert.equal(
      /amirbtc\.com|amir_btc_2024|amirbtcassistantbot|amir_btc_assistantbot|workers\.dev|pages\.dev/i.test(
        src
      ),
      false
    );
  });
});
