// ============================================================================
// Phase 2 — PostgreSQL-to-SQLite Query Bridge (`createSqliteQueryBridge`)
// ============================================================================
// Provides a drop-in `{ queryDb, queryDbDirect, queryDbTransaction }` adapter
// for AmirBTC repositories that:
// 1. Strictly enforces `assertPublicDbProxyEnforced(publicDb)` so no public or
//    Mini App repository call can ever bypass `createPublicDbProxy(db)`.
// 2. Translates PostgreSQL positional parameters (`$1, $2, ...`) and common PG
//    expressions (`NOW()`, `ILIKE`, `::text`/`::int`/`::bigint` casts) into
//    SQLite-compatible syntax (`:p1, :p2, ...`, `unixepoch()`, `LIKE`).
// 3. Returns `{ rows, rowCount }` matching `pg.Pool.query` contract.
// ============================================================================

import { assertPublicDbProxyEnforced } from "./security-boundary.js";

/**
 * Translates PostgreSQL SQL text and positional parameter array (`$1..$N`)
 * into SQLite SQL and named parameter dictionary (`:p1..:pN`).
 */
export function translatePostgresToSqlite(sqlText, params = []) {
  if (typeof sqlText !== "string" || !sqlText.trim()) {
    throw new Error("SQL_ADAPTER_EMPTY_QUERY: SQL query string must be non-empty");
  }

  let translated = sqlText;

  // 1. Strip PostgreSQL type casts (e.g., ::text, ::bigint, ::int, ::integer, ::numeric, ::jsonb, ::timestamptz)
  translated = translated.replace(/::(?:text|varchar|int|integer|bigint|numeric|boolean|jsonb|json|timestamptz|timestamp)\b/gi, "");

  // 2. Replace ILIKE with LIKE (SQLite LIKE is case-insensitive for ASCII by default)
  translated = translated.replace(/\bILIKE\b/gi, "LIKE");

  // 3. Replace NOW() and CURRENT_TIMESTAMP with unixepoch()
  translated = translated.replace(/\bNOW\s*\(\s*\)/gi, "unixepoch()");

  // 4. Convert positional parameters $1, $2, ... to named parameters :p1, :p2, ...
  const bindParams = {};
  if (Array.isArray(params) && params.length > 0) {
    translated = translated.replace(/\$(\d+)\b/g, (_match, indexStr) => {
      const idx = Number(indexStr);
      if (idx < 1 || idx > params.length) {
        throw new Error(`SQL_ADAPTER_PARAM_OUT_OF_RANGE: Referenced $${idx} but only ${params.length} parameters provided`);
      }
      const key = `:p${idx}`;
      const rawVal = params[idx - 1];
      if (typeof rawVal === "boolean") {
        bindParams[key] = rawVal ? 1 : 0;
      } else if (rawVal instanceof Date) {
        bindParams[key] = Math.floor(rawVal.getTime() / 1000);
      } else if (rawVal !== null && typeof rawVal === "object") {
        bindParams[key] = JSON.stringify(rawVal);
      } else {
        bindParams[key] = rawVal === undefined ? null : rawVal;
      }
      return key;
    });
  } else if (params && typeof params === "object" && !Array.isArray(params)) {
    for (const [k, v] of Object.entries(params)) {
      const cleanKey = k.startsWith(":") ? k : `:${k}`;
      bindParams[cleanKey] = typeof v === "boolean" ? (v ? 1 : 0) : v;
    }
  }

  return { sql: translated, bindParams };
}

/**
 * Creates a PostgreSQL-compatible `{ queryDb, queryDbDirect, queryDbTransaction }`
 * bridge strictly backed by `createPublicDbProxy(rawDb)`.
 */
export function createSqliteQueryBridge(publicDbProxy) {
  assertPublicDbProxyEnforced(publicDbProxy, "createSqliteQueryBridge");

  async function executeOnProxy(sqlText, params = []) {
    assertPublicDbProxyEnforced(publicDbProxy, "executeOnProxy");
    const { sql, bindParams } = translatePostgresToSqlite(sqlText, params);
    const trimmedUpper = sql.trim().toUpperCase();

    const isReader =
      trimmedUpper.startsWith("SELECT") ||
      trimmedUpper.startsWith("WITH") ||
      /\bRETURNING\b/i.test(trimmedUpper);

    if (isReader) {
      const rows = await publicDbProxy.all(sql, bindParams);
      const safeRows = Array.isArray(rows) ? rows : [];
      return {
        rows: safeRows,
        rowCount: safeRows.length,
      };
    }

    const res = await publicDbProxy.run(sql, bindParams);
    return {
      rows: [],
      rowCount: Number(res?.rowsAffected || 0),
      lastInsertRowid: res?.lastInsertRowid ?? null,
    };
  }

  async function queryDb(_env, sqlText, params = []) {
    return await executeOnProxy(sqlText, params);
  }

  // On Telegram Serverless SQLite, all reads hit the primary SQLite instance
  // directly (no Hyperdrive 60s stale cache), so queryDbDirect is identical to queryDb.
  async function queryDbDirect(_env, sqlText, params = []) {
    return await executeOnProxy(sqlText, params);
  }

  // RUNTIME CONCURRENCY ARCHITECTURE & SAFETY INVARIANT (PHASE 5K-B1):
  // Telegram Serverless provides a single shared SQLite database handle (`import { db } from "sdk/db"`)
  // per worker isolate without per-request connection checkout.
  // DO NOT introduce raw `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT`, or `ROLLBACK` inside this shared adapter!
  // Emitting raw transaction commands across interleaved asynchronous requests causes catastrophic
  // `cannot start a transaction within a transaction` concurrency failures and isolates uncommitted locks.
  // Multi-table transactional invariants in this project are strictly enforced through synchronous
  // SQLite triggers (e.g. `trg_token_tx_after_insert`) and conditional atomic single statements
  // (`INSERT ... WHERE`, `ON CONFLICT DO UPDATE`), which execute within SQLite engine-level write boundaries.
  async function queryDbTransaction(_env, queries = []) {
    if (!Array.isArray(queries)) {
      throw new Error("SQL_ADAPTER_INVALID_TX_BATCH: queries must be an array");
    }
    const results = [];
    for (const item of queries) {
      const qText = typeof item === "string" ? item : item.text || item.sql;
      const qParams = typeof item === "string" ? [] : item.params || item.values || [];
      const r = await executeOnProxy(qText, qParams);
      results.push(r);
    }
    return results;
  }

  return Object.freeze({
    queryDb,
    queryDbDirect,
    queryDbTransaction,
  });
}
