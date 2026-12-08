"use strict";

/**
 * Batch 4A — Full-Fidelity RPC Transport Remediation Acceptance & Security Suite
 *
 * Covers all 12 required Batch 4A scenarios:
 * 1. Correct API Base selection in Staging (even when location.origin is Cloudflare Pages).
 * 2. Production isolation & zero fallback to Staging host in Production.
 * 3. Routing of relative and absolute `/api/*` requests from Cloudflare Pages to the active RPC backend.
 * 4. Accurate Base64 decoding (`x-rpc-body-encoding: base64`) to real `Uint8Array` binary bytes.
 * 5. Exact byte-for-byte equality of `response.blob()` and `response.arrayBuffer()` with original binary images.
 * 6. Preservation of `Content-Type`, `status`, and security/cache headers on binary and JSON responses.
 * 7. Loading `/api/advertisements/image/:id` in `<img>` elements via authenticated RPC transport and bounded Object URL cache.
 * 8. End-to-end campaign list/detail images, admin previews/thumbnails, popup ads, and Campaign Share (`fetch(imgUrl).then(r => r.blob())`).
 * 9. Blocking unauthorized access to `/api/advertisements/image/:id` over RPC (`401` on missing/expired `initData` + `img.onerror`).
 * 10. Acceptance of a full 1 MB (`1,048,576` bytes) binary image in `POST /api/assistant/chat` after Base64 expansion + JSON envelope.
 * 11. Fail-closed rejection (`413 RPC_PAYLOAD_TOO_LARGE`) of decoded chat images > 1 MB, text-only chat > 256 KB, and other routes > 256 KB.
 * 12. Full preservation of non-`/api/*` requests (`version.json`, assets, external URLs) and existing RPC APIs.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const mod = require("node:module");
const vm = require("node:vm");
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
          export async function fetch(...args) {
            if (typeof globalThis.__TEST_SDK_FETCH__ === "function") {
              return await globalThis.__TEST_SDK_FETCH__(...args);
            }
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
          export const api = new Proxy({}, {
            get(_t, prop) {
              const active = globalThis.__TEST_SDK_API__;
              if (active && typeof active[prop] === "function") {
                return (...args) => active[prop](...args);
              }
              return undefined;
            }
          });
          export default api;
        `,
      };
    }
    if (url === "virtual:sdk") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export default {};`,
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

function createSqliteSdkAdapter(sqliteDb) {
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
    async run(sql, params) {
      const trimmed = String(sql).trim();
      if (!params || Object.keys(params).length === 0) {
        sqliteDb.exec(trimmed);
        return { rowsAffected: 1, lastInsertRowid: 0 };
      }
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const info = stmt.run(bound);
      return {
        rowsAffected: Number(info.changes ?? 0),
        lastInsertRowid: Number(info.lastInsertRowid ?? 0),
      };
    },
    async get(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const row = Object.keys(bound).length > 0 ? stmt.get(bound) : stmt.get();
      return row ?? null;
    },
    async all(sql, params) {
      const trimmed = String(sql).trim();
      const stmt = sqliteDb.prepare(trimmed);
      const bound = normalizeParams(trimmed, params);
      const rows = Object.keys(bound).length > 0 ? stmt.all(bound) : stmt.all();
      return rows ?? [];
    },
  };
}

const sharedUtilsSrc = fs.readFileSync(path.join(__dirname, "..", "shared-utils.js"), "utf8");

function createBrowserVmScope(overrides = {}) {
  const createdObjectUrls = new Map();
  const revokedObjectUrls = [];
  let blobCounter = 0;

  const scope = {
    location: {
      origin: "https://staging-amir-btc.pages.dev",
      hostname: "staging-amir-btc.pages.dev",
      hash: "",
    },
    API_BASE: "https://staging-amir-btc.pages.dev",
    Telegram: {
      WebApp: {
        initData: "query_id=AAH1&user=%7B%22id%22%3A76599340%7D&auth_date=1776000000&hash=abc",
      },
    },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (b) => Buffer.from(b, "base64").toString("binary"),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    URL,
    URLSearchParams,
    Response,
    Blob,
    fetch: async () => new Response("{}", { status: 200 }),
    ...overrides,
  };

  if (!overrides.URL) {
    const CustomURL = function (...args) {
      return new URL(...args);
    };
    CustomURL.createObjectURL = (blob) => {
      blobCounter += 1;
      const u = `blob:https://staging-amir-btc.pages.dev/img-blob-${blobCounter}`;
      createdObjectUrls.set(u, blob);
      return u;
    };
    CustomURL.revokeObjectURL = (u) => {
      revokedObjectUrls.push(u);
      createdObjectUrls.delete(u);
    };
    scope.URL = CustomURL;
  }

  scope.__createdObjectUrls = createdObjectUrls;
  scope.__revokedObjectUrls = revokedObjectUrls;
  scope.window = scope;
  scope.globalThis = scope;

  vm.runInNewContext(sharedUtilsSrc, scope);
  return scope;
}

describe("Batch 4A — Full-Fidelity RPC Transport, Binary Image Decoding & AI Chat Payload Limit Suite", () => {
  it("1 & 3. Staging API Base selection & Cloudflare Pages `/api/*` routing: fixes `locOrigin || apiBase` inversion and routes Pages `/api/*` to `https://app8755978320.tgcloud.ai/api/rpc`", async () => {
    const capturedCalls = [];
    const scope = createBrowserVmScope({
      location: {
        origin: "https://staging-amir-btc.pages.dev",
        hostname: "staging-amir-btc.pages.dev",
        hash: "",
      },
      // Simulate index.html setting API_BASE = location.origin on Cloudflare Pages
      API_BASE: "https://staging-amir-btc.pages.dev",
      fetch: async (url, init = {}) => {
        capturedCalls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              __rpc_envelope: true,
              status: 200,
              headers: { "content-type": "application/json" },
              body: { status: "ok", routed: true },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    // API_BASE must be normalized to the Staging Telegram Serverless backend, NOT the static Pages origin
    assert.strictEqual(scope.API_BASE, "https://app8755978320.tgcloud.ai");
    assert.strictEqual(scope.resolveFrontendEnv(scope), "staging");

    // Relative `/api/health` request from Cloudflare Pages must target `https://app8755978320.tgcloud.ai/api/rpc`
    const relTarget = scope.parseRpcApiTarget("/api/health", scope);
    assert.ok(relTarget);
    assert.strictEqual(relTarget.blocked, undefined);
    assert.strictEqual(relTarget.path, "/api/health");
    assert.strictEqual(relTarget.rpcEndpoint, "https://app8755978320.tgcloud.ai/api/rpc");

    // Absolute Pages `/api/market/prices?symbols=BTC` request must also route to `https://app8755978320.tgcloud.ai/api/rpc`
    const absPagesTarget = scope.parseRpcApiTarget(
      "https://staging-amir-btc.pages.dev/api/market/prices?symbols=BTC",
      scope
    );
    assert.ok(absPagesTarget);
    assert.strictEqual(absPagesTarget.path, "/api/market/prices?symbols=BTC");
    assert.strictEqual(absPagesTarget.rpcEndpoint, "https://app8755978320.tgcloud.ai/api/rpc");

    // Execute real fetch through wrapped window.fetch
    const res = await scope.fetch("/api/health");
    assert.strictEqual(res.status, 200);
    assert.strictEqual(capturedCalls.length, 1);
    assert.strictEqual(capturedCalls[0].url, "https://app8755978320.tgcloud.ai/api/rpc");
    const rpcBody = JSON.parse(capturedCalls[0].init.body);
    assert.strictEqual(rpcBody.method, "GET");
    assert.strictEqual(rpcBody.path, "/api/health");
  });

  it("2. Production isolation & zero fallback to Staging host in Production: preserves valid Production API_BASE and fails closed (503) if Production API_BASE is missing, Pages-only, or Staging-contaminated", async () => {
    const prodCalls = [];
    // Case A: Valid Production API_BASE on Production Pages origin
    const prodScopeValid = createBrowserVmScope({
      APP_ENV: "production",
      location: {
        origin: "https://amir-btc-assistant-pages.pages.dev",
        hostname: "amir-btc-assistant-pages.pages.dev",
        hash: "",
      },
      API_BASE: "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
      fetch: async (url, init = {}) => {
        prodCalls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            __rpc_envelope: true,
            status: 200,
            headers: { "content-type": "application/json" },
            body: { status: "ok", env: "production" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    assert.strictEqual(prodScopeValid.resolveFrontendEnv(prodScopeValid), "production");
    assert.strictEqual(
      prodScopeValid.API_BASE,
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev"
    );

    const prodTarget = prodScopeValid.parseRpcApiTarget("/api/system/status", prodScopeValid);
    assert.strictEqual(
      prodTarget.rpcEndpoint,
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev/api/rpc"
    );

    const validRes = await prodScopeValid.fetch("/api/system/status");
    assert.strictEqual(validRes.status, 200);
    assert.strictEqual(prodCalls.length, 1);
    assert.strictEqual(
      prodCalls[0].url,
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev/api/rpc"
    );

    // Explicit Staging URL called inside Production must be blocked fail-closed (503) without network call
    const crossEnvRes = await prodScopeValid.fetch("https://app8755978320.tgcloud.ai/api/health");
    assert.strictEqual(crossEnvRes.status, 503);
    const crossEnvJson = await crossEnvRes.json();
    assert.strictEqual(crossEnvJson.code, "FORBIDDEN_STAGING_TARGET_IN_PRODUCTION");
    assert.strictEqual(prodCalls.length, 1); // No network call made to staging!

    // Case B: Production environment where API_BASE was accidentally left as Pages origin or Staging host
    const contaminatedCalls = [];
    const prodScopeContaminated = createBrowserVmScope({
      APP_ENV: "production",
      location: {
        origin: "https://amir-btc-assistant-pages.pages.dev",
        hostname: "amir-btc-assistant-pages.pages.dev",
        hash: "",
      },
      API_BASE: "https://app8755978320.tgcloud.ai",
      fetch: async (url) => {
        contaminatedCalls.push(String(url));
        return new Response("{}", { status: 200 });
      },
    });

    // Must NOT fall back to app8755978320.tgcloud.ai in production; must fail closed!
    assert.strictEqual(prodScopeContaminated.API_BASE, "");
    const failClosedRes = await prodScopeContaminated.fetch("/api/users/me");
    assert.strictEqual(failClosedRes.status, 503);
    const failClosedBody = await failClosedRes.json();
    assert.strictEqual(failClosedBody.code, "API_BASE_UNCONFIGURED");
    assert.strictEqual(contaminatedCalls.length, 0);
  });

  it("4, 5 & 6. Base64 binary decoding (`x-rpc-body-encoding: base64`), byte-for-byte equality of `response.blob()` and `response.arrayBuffer()`, and preservation of `Content-Type`, `status`, and headers", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    globalThis.__TEST_SDK_DB__ = rawDb;

    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const SUPER_ADMIN_ID = "76599340";
    const nowSec = Math.floor(Date.now() / 1000);
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:tid, 'super_admin', '["*"]', 1, :nowSec, :nowSec)`,
      { tid: SUPER_ADMIN_ID, nowSec }
    );
    const rpcHandler = createRpcEndpointHandler({
      rawDb,
      adminTelegramIds: [SUPER_ADMIN_ID],
    });

    // Real binary VP8 WebP image with non-ASCII high bytes (0x80..0xFF, 0x00, etc.)
    const totalBytes = 512;
    const webpBuf = Buffer.alloc(totalBytes, 0x00);
    webpBuf.write("RIFF", 0, "ascii");
    webpBuf.writeUInt32LE(totalBytes - 8, 4);
    webpBuf.write("WEBP", 8, "ascii");
    webpBuf.write("VP8 ", 12, "ascii");
    webpBuf.writeUInt32LE(totalBytes - 20, 16);
    for (let i = 20; i < totalBytes; i++) {
      webpBuf[i] = (i * 73 + 19) & 0xff;
    }
    const originalBinaryBytes = new Uint8Array(webpBuf);
    const base64DataUri = "data:image/webp;base64," + webpBuf.toString("base64");

    const adminInitData = {
      user: { id: Number(SUPER_ADMIN_ID), username: "amir_admin", first_name: "Amir" },
      auth_date: nowSec,
    };

    // Upload image via RPC `POST /api/admin/campaigns/upload-image`
    const uploadRpcRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/campaigns/upload-image",
        body: { data_uri: base64DataUri, image: base64DataUri, mime_type: "image/webp" },
      },
      { initData: adminInitData, nowSec }
    );
    assert.strictEqual(uploadRpcRes.status, 200);
    assert.strictEqual(uploadRpcRes.body.status, "success");
    const imageUrlPath = uploadRpcRes.body.url || uploadRpcRes.body.image_url;
    assert.ok(imageUrlPath && imageUrlPath.startsWith("/api/advertisements/image/"));

    // Create frontend VM scope connected to rpcHandler
    const scope = createBrowserVmScope({
      fetch: async (url, init = {}) => {
        const rpcInput = JSON.parse(init.body);
        const result = await rpcHandler(rpcInput, { initData: adminInitData, nowSec });
        return new Response(JSON.stringify({ ok: true, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    // Fetch binary image through frontend RPC transport
    const imgResponse = await scope.fetch(imageUrlPath);
    assert.strictEqual(imgResponse.ok, true);
    assert.strictEqual(imgResponse.status, 200);
    assert.strictEqual(imgResponse.headers.get("content-type"), "image/webp");
    assert.strictEqual(imgResponse.headers.get("x-rpc-body-encoding"), "base64");
    assert.strictEqual(imgResponse.headers.get("x-content-type-options"), "nosniff");
    assert.ok(String(imgResponse.headers.get("cache-control") || "").includes("max-age="));

    // Verify response.arrayBuffer() matches originalBinaryBytes byte-for-byte
    const ab = await imgResponse.clone().arrayBuffer();
    const abBytes = new Uint8Array(ab);
    assert.strictEqual(abBytes.byteLength, originalBinaryBytes.byteLength);
    assert.deepStrictEqual(Array.from(abBytes), Array.from(originalBinaryBytes));

    // Verify response.blob() has exact binary byte size, MIME type, and identical bytes
    const blob = await imgResponse.blob();
    assert.strictEqual(blob.type, "image/webp");
    assert.strictEqual(blob.size, originalBinaryBytes.byteLength);
    const blobBytes = new Uint8Array(await blob.arrayBuffer());
    assert.deepStrictEqual(Array.from(blobBytes), Array.from(originalBinaryBytes));

    // Also verify pure-JS Base64 decoder works when `atob` is unavailable
    const noAtobScope = createBrowserVmScope({ atob: undefined });
    const decodedWithoutAtob = noAtobScope.decodeBase64ToUint8Array(
      webpBuf.toString("base64")
    );
    assert.deepStrictEqual(Array.from(decodedWithoutAtob), Array.from(originalBinaryBytes));
  });

  it("7, 8 & 9. Authenticated `<img src>` loading, campaign/admin/popup/share flows, Object URL cache management & revocation, and 401 unauthorized rejection over RPC", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const rawDb = createSqliteSdkAdapter(sqlite);
    globalThis.__TEST_SDK_DB__ = rawDb;

    const { migrateUp } = await import("../tgcloud/lib/migration-runner.js");
    await migrateUp(rawDb);

    const { createRpcEndpointHandler } = await import("../tgcloud/endpoints/rpc.js");
    const SUPER_ADMIN_ID = "76599340";
    const nowSec = Math.floor(Date.now() / 1000);
    await rawDb.run(
      `INSERT INTO admins (telegram_id, role, permissions, active, created_at, updated_at)
       VALUES (:tid, 'super_admin', '["*"]', 1, :nowSec, :nowSec)`,
      { tid: SUPER_ADMIN_ID, nowSec }
    );
    const rpcHandler = createRpcEndpointHandler({
      rawDb,
      adminTelegramIds: [SUPER_ADMIN_ID],
    });

    const validInitData = {
      user: { id: Number(SUPER_ADMIN_ID), username: "amir_admin", first_name: "Amir" },
      auth_date: nowSec,
    };

    const sampleWebpBuf = Buffer.alloc(64, 0x00);
    sampleWebpBuf.write("RIFF", 0, "ascii");
    sampleWebpBuf.writeUInt32LE(64 - 8, 4);
    sampleWebpBuf.write("WEBP", 8, "ascii");
    sampleWebpBuf.write("VP8 ", 12, "ascii");
    sampleWebpBuf.writeUInt32LE(64 - 20, 16);
    for (let i = 20; i < 64; i++) {
      sampleWebpBuf[i] = (0xa0 + i) & 0xff;
    }
    const sampleWebpBytes = new Uint8Array(sampleWebpBuf);

    const uploadRes = await rpcHandler(
      {
        method: "POST",
        path: "/api/admin/advertisements/upload-image",
        body: {
          data_uri: "data:image/webp;base64," + sampleWebpBuf.toString("base64"),
          image: "data:image/webp;base64," + sampleWebpBuf.toString("base64"),
          mime_type: "image/webp",
        },
      },
      { initData: validInitData, nowSec }
    );
    assert.strictEqual(uploadRes.status, 201);
    const adImgPath = uploadRes.body.image_url;

    // Scenario 9A: Unauthenticated RPC call to GET /api/advertisements/image/:id MUST fail with 401
    const unauthRpcRes = await rpcHandler(
      { method: "GET", path: adImgPath },
      { initData: null, nowSec }
    );
    assert.strictEqual(unauthRpcRes.status, 401);
    assert.strictEqual(unauthRpcRes.ok, false);

    // Scenario 9B: Expired initData (older than maxAgeSeconds) to GET /api/advertisements/image/:id MUST fail with 401
    const expiredRpcRes = await rpcHandler(
      { method: "GET", path: adImgPath },
      {
        initData: {
          user: { id: 123456, username: "old_session" },
          auth_date: nowSec - 90000,
        },
        nowSec,
      }
    );
    assert.strictEqual(expiredRpcRes.status, 401);
    assert.strictEqual(expiredRpcRes.body.code, "EXPIRED_INIT_DATA");

    // Scenario 7 & 8: Authenticated frontend scope loads `<img>` via RPC, caches Object URL, supports Campaign Share blob, and revokes on invalidation
    let activeInitData = validInitData;
    let rpcImageFetchCount = 0;
    const scope = createBrowserVmScope({
      fetch: async (_url, init = {}) => {
        const rpcInput = JSON.parse(init.body);
        if (String(rpcInput.path).startsWith("/api/advertisements/image/")) {
          rpcImageFetchCount += 1;
        }
        const result = await rpcHandler(rpcInput, { initData: activeInitData, nowSec });
        return new Response(JSON.stringify({ ok: true, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    // Simulate `<img src="/api/advertisements/image/:id">` in Campaign card / Admin preview / Popup ad
    let loadFired = false;
    let errorFired = false;
    const mockImgEl = {
      tagName: "IMG",
      src: `https://staging-amir-btc.pages.dev${adImgPath}`,
      getAttribute(name) {
        return name === "src" ? this.src : null;
      },
      setAttribute(name, val) {
        if (name === "src") this.src = val;
        this[name] = val;
      },
      onload() {
        loadFired = true;
      },
      onerror() {
        errorFired = true;
      },
    };

    const hydrated = await scope.hydrateRpcImageElement(mockImgEl);
    assert.strictEqual(hydrated.ok, true);
    assert.strictEqual(hydrated.status, 200);
    assert.strictEqual(loadFired, true);
    assert.strictEqual(errorFired, false);
    assert.ok(mockImgEl.src.startsWith("blob:https://staging-amir-btc.pages.dev/img-blob-"));
    assert.strictEqual(rpcImageFetchCount, 1);

    // Verify second `<img>` pointing to the same image hits the bounded cache without a duplicate RPC request
    const secondImgEl = {
      tagName: "IMG",
      src: adImgPath,
      getAttribute(name) {
        return name === "src" ? this.src : null;
      },
      setAttribute(name, val) {
        if (name === "src") this.src = val;
      },
    };
    const cachedHydrated = await scope.hydrateRpcImageElement(secondImgEl);
    assert.strictEqual(cachedHydrated.ok, true);
    assert.strictEqual(cachedHydrated.fromCache, true);
    assert.strictEqual(secondImgEl.src, mockImgEl.src);
    assert.strictEqual(rpcImageFetchCount, 1);

    // Campaign Share flow (`fetch(imgUrl).then(r => r.blob())` as in campaigns.js:652)
    const shareRes = await scope.fetch(`${scope.API_BASE}${adImgPath}`);
    assert.strictEqual(shareRes.ok, true);
    const shareBlob = await shareRes.blob();
    assert.strictEqual(shareBlob.type, "image/webp");
    assert.strictEqual(shareBlob.size, sampleWebpBytes.byteLength);
    assert.deepStrictEqual(
      Array.from(new Uint8Array(await shareBlob.arrayBuffer())),
      Array.from(sampleWebpBytes)
    );

    // Verify cache revocation (`revokeRpcImageCache`) calls `URL.revokeObjectURL` to prevent memory leaks
    const firstBlobUrl = mockImgEl.src;
    scope.revokeRpcImageCache(adImgPath);
    const statsAfterRevoke = scope.getRpcImageCacheStats();
    assert.strictEqual(statsAfterRevoke.size, 0);
    assert.ok(scope.__revokedObjectUrls.includes(firstBlobUrl));

    // Scenario 9C: When unauthenticated in frontend, `hydrateRpcImageElement` fails closed and triggers `img.onerror`
    activeInitData = null;
    scope.Telegram.WebApp.initData = "";
    let unauthErrorFired = false;
    const unauthImgEl = {
      tagName: "IMG",
      src: adImgPath,
      getAttribute(name) {
        return name === "src" ? this.src : null;
      },
      setAttribute(name, val) {
        if (name === "src") this.src = val;
      },
      onerror() {
        unauthErrorFired = true;
      },
    };
    const unauthHydrate = await scope.hydrateRpcImageElement(unauthImgEl);
    assert.strictEqual(unauthHydrate.ok, false);
    assert.strictEqual(unauthHydrate.status, 401);
    assert.strictEqual(unauthErrorFired, true);
  });

  it("10 & 11. AI Assistant Chat (`POST /api/assistant/chat`) payload limits: accepts full 1 MB binary image (Base64 + JSON envelope) and rejects > 1 MB decoded image, > 256 KB text-only chat, and > 256 KB on other routes with 413", async () => {
    const {
      validateRpcInputEnvelope,
      MAX_RPC_BODY_BYTES,
      MAX_ASSISTANT_CHAT_IMAGE_BYTES,
      MAX_ASSISTANT_CHAT_RPC_BODY_BYTES,
    } = await import("../tgcloud/endpoints/rpc.js");

    assert.strictEqual(MAX_RPC_BODY_BYTES, 262144);
    assert.strictEqual(MAX_ASSISTANT_CHAT_IMAGE_BYTES, 1048576);
    assert.ok(MAX_ASSISTANT_CHAT_RPC_BODY_BYTES >= 1500000);

    // 10. Exact 1 MB (1,048,576 bytes) binary image encoded as Base64 data URI (~1.398 MB) + message + history + context
    const exact1MbBinary = Buffer.alloc(1048576, 0xab);
    const exact1MbDataUri = "data:image/png;base64," + exact1MbBinary.toString("base64");
    const valid1MbChatInput = {
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "لطفاً این چارت بیت‌کوین در تایم‌فریم ۴ ساعته را تحلیل کن",
        image: exact1MbDataUri,
        history: [
          { role: "user", content: "سلام" },
          { role: "assistant", content: "سلام! چطور می‌توانم کمکتان کنم؟" },
        ],
        context: {
          btcPrice: "$92,400",
          fngValue: 68,
          fngClass: "Greed",
        },
      },
    };

    const valid1MbCheck = validateRpcInputEnvelope(valid1MbChatInput);
    assert.strictEqual(valid1MbCheck.ok, true, "1 MB binary image must be accepted on POST /api/assistant/chat");
    assert.strictEqual(valid1MbCheck.pathname, "/api/assistant/chat");
    assert.strictEqual(valid1MbCheck.body.image, exact1MbDataUri);

    // 11A. Decoded image of 1 MB + 1 byte (1,048,577 bytes) on POST /api/assistant/chat MUST fail closed with 413 RPC_PAYLOAD_TOO_LARGE
    const over1MbBinary = Buffer.alloc(1048577, 0xcd);
    const over1MbDataUri = "data:image/png;base64," + over1MbBinary.toString("base64");
    const over1MbCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "Analyze oversized image",
        image: over1MbDataUri,
      },
    });
    assert.strictEqual(over1MbCheck.ok, false);
    assert.strictEqual(over1MbCheck.status, 413);
    assert.strictEqual(over1MbCheck.code, "RPC_PAYLOAD_TOO_LARGE");

    // 11B. Text-only POST /api/assistant/chat without image exceeding 256 KB MUST still fail closed with 413 RPC_PAYLOAD_TOO_LARGE
    const over256KbTextOnlyCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "A".repeat(MAX_RPC_BODY_BYTES + 100),
      },
    });
    assert.strictEqual(over256KbTextOnlyCheck.ok, false);
    assert.strictEqual(over256KbTextOnlyCheck.status, 413);
    assert.strictEqual(over256KbTextOnlyCheck.code, "RPC_PAYLOAD_TOO_LARGE");

    // 11C. Non-chat routes exceeding 256 KB MUST still fail closed with 413 RPC_PAYLOAD_TOO_LARGE
    const otherRouteOver256Kb = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/tickets",
      body: {
        title: "Ticket",
        description: "B".repeat(MAX_RPC_BODY_BYTES + 100),
      },
    });
    assert.strictEqual(otherRouteOver256Kb.ok, false);
    assert.strictEqual(otherRouteOver256Kb.status, 413);
    assert.strictEqual(otherRouteOver256Kb.code, "RPC_PAYLOAD_TOO_LARGE");
  });

  it("12. Non-`/api/*` pass-through & existing RPC endpoint preservation: `version.json`, `calendar-data.json`, and external URLs bypass `/api/rpc` untouched", async () => {
    const passthroughCalls = [];
    const scope = createBrowserVmScope({
      fetch: async (url, init = {}) => {
        passthroughCalls.push({ url: String(url), init });
        return new Response(JSON.stringify({ direct: true, url: String(url) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    for (const nonApiUrl of [
      "version.json?_t=1776000000",
      "/calendar-data.json",
      "https://s3.tradingview.com/tv.js",
      "https://cdn.example.com/images/banner.webp",
    ]) {
      assert.strictEqual(scope.parseRpcApiTarget(nonApiUrl, scope), null);
      const res = await scope.fetch(nonApiUrl);
      assert.strictEqual(res.status, 200);
      const data = await res.json();
      assert.strictEqual(data.direct, true);
      assert.strictEqual(data.url, nonApiUrl);
    }
    assert.strictEqual(passthroughCalls.length, 4);
  });

  it("13. Remediation Finding 1 (Image Hydration Lifecycle): re-hydration of same `<img>`, re-hydration after `revokeRpcImageCache`, `forceRefresh: true`, premature `onerror` visibility recovery, intentional `display: none` preservation, and zero revoked Blob URL reuse", async () => {
    const sampleWebpBuf = Buffer.alloc(64, 0x00);
    sampleWebpBuf.write("RIFF", 0, "ascii");
    sampleWebpBuf.writeUInt32LE(64 - 8, 4);
    sampleWebpBuf.write("WEBP", 8, "ascii");
    sampleWebpBuf.write("VP8 ", 12, "ascii");
    sampleWebpBuf.writeUInt32LE(64 - 20, 16);
    for (let i = 20; i < 64; i++) {
      sampleWebpBuf[i] = (0xb0 + i) & 0xff;
    }

    let rpcFetchCalls = 0;
    const adImgPath = "/api/advertisements/image/ad_lifecycle_42";

    const scope = createBrowserVmScope({
      fetch: async (_url, init = {}) => {
        const rpcInput = JSON.parse(init.body);
        if (rpcInput.path === adImgPath) {
          rpcFetchCalls += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                __rpc_envelope: true,
                status: 200,
                headers: {
                  "content-type": "image/webp",
                  "x-rpc-body-encoding": "base64",
                },
                body: sampleWebpBuf.toString("base64"),
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("{}", { status: 404 });
      },
    });

    function createMockImgElement(initialSrc, options = {}) {
      const attrs = new Map();
      if (initialSrc) attrs.set("src", initialSrc);
      if (options.onerrorAttr) attrs.set("onerror", options.onerrorAttr);
      if (options.styleAttr) attrs.set("style", options.styleAttr);

      const el = {
        tagName: "IMG",
        isConnected: options.isConnected !== undefined ? options.isConnected : true,
        src: initialSrc || "",
        style: {
          display: options.initialDisplay !== undefined ? options.initialDisplay : "",
        },
        getAttribute(name) {
          if (name === "src") return attrs.has("src") ? attrs.get("src") : this.src;
          return attrs.has(name) ? attrs.get(name) : null;
        },
        setAttribute(name, val) {
          const strVal = String(val);
          attrs.set(name, strVal);
          if (name === "src") this.src = strVal;
        },
        removeAttribute(name) {
          attrs.delete(name);
        },
        onload: options.onload || null,
        onerror: options.onerror || null,
      };
      return el;
    }

    // (A) Premature direct load failure & inline `onerror="this.style.display='none'"` BEFORE RPC hydration completes
    const imgWithInlineOnError = createMockImgElement(
      `https://staging-amir-btc.pages.dev${adImgPath}`,
      {
        onerrorAttr: "this.style.display='none'",
        initialDisplay: "none",
      }
    );

    const firstHydrate = await scope.hydrateRpcImageElement(imgWithInlineOnError);
    assert.strictEqual(firstHydrate.ok, true);
    assert.strictEqual(firstHydrate.fromCache, false);
    assert.strictEqual(rpcFetchCalls, 1);

    const blobUrl1 = imgWithInlineOnError.src;
    assert.ok(blobUrl1.startsWith("blob:https://staging-amir-btc.pages.dev/img-blob-"));
    assert.strictEqual(imgWithInlineOnError.getAttribute("data-rpc-image-path"), adImgPath);
    assert.strictEqual(imgWithInlineOnError.__rpcCanonicalPath, adImgPath);
    assert.strictEqual(imgWithInlineOnError.style.display, "");

    // (B) Re-hydration of the SAME `<img>` element when `src` is already `blob:...`
    const reHydrateSame = await scope.hydrateRpcImageElement(imgWithInlineOnError);
    assert.strictEqual(reHydrateSame.ok, true);
    assert.strictEqual(reHydrateSame.fromCache, true);
    assert.strictEqual(reHydrateSame.objectUrl, blobUrl1);
    assert.strictEqual(imgWithInlineOnError.src, blobUrl1);
    assert.strictEqual(rpcFetchCalls, 1);

    // (C) Re-hydration after `revokeRpcImageCache`
    scope.revokeRpcImageCache(adImgPath);
    assert.strictEqual(scope.isRpcImageObjectUrlRevoked(blobUrl1, scope), true);
    assert.ok(scope.__revokedObjectUrls.includes(blobUrl1));

    const reHydrateAfterRevoke = await scope.hydrateRpcImageElement(imgWithInlineOnError);
    assert.strictEqual(reHydrateAfterRevoke.ok, true);
    assert.strictEqual(reHydrateAfterRevoke.fromCache, false);
    assert.strictEqual(rpcFetchCalls, 2);
    const blobUrl2 = imgWithInlineOnError.src;
    assert.ok(blobUrl2.startsWith("blob:https://staging-amir-btc.pages.dev/img-blob-"));
    assert.notStrictEqual(blobUrl2, blobUrl1, "Must NEVER reuse a revoked Blob URL");
    assert.strictEqual(scope.isRpcImageObjectUrlRevoked(blobUrl2, scope), false);

    // (D) `forceRefresh: true` on an already-hydrated `<img>` element
    const forceRefreshResult = await scope.hydrateRpcImageElement(imgWithInlineOnError, {
      forceRefresh: true,
    });
    assert.strictEqual(forceRefreshResult.ok, true);
    assert.strictEqual(forceRefreshResult.fromCache, false);
    assert.strictEqual(rpcFetchCalls, 3);
    const blobUrl3 = imgWithInlineOnError.src;
    assert.ok(blobUrl3.startsWith("blob:https://staging-amir-btc.pages.dev/img-blob-"));
    assert.notStrictEqual(blobUrl3, blobUrl2);
    assert.strictEqual(scope.isRpcImageObjectUrlRevoked(blobUrl2, scope), true);
    assert.ok(scope.__revokedObjectUrls.includes(blobUrl2));

    // (E) Preserving intentional UI `display: none` state
    const intentionallyHiddenImg = createMockImgElement(adImgPath, {
      styleAttr: "display: none; border-radius: 8px;",
      initialDisplay: "none",
    });
    const hiddenHydrate = await scope.hydrateRpcImageElement(intentionallyHiddenImg);
    assert.strictEqual(hiddenHydrate.ok, true);
    assert.strictEqual(intentionallyHiddenImg.src, blobUrl3);
    assert.strictEqual(
      intentionallyHiddenImg.style.display,
      "none",
      "Intentional UI display:none must be preserved"
    );

    // (F) Detached element pruning
    intentionallyHiddenImg.isConnected = false;
    const statsAfterDetach = scope.getRpcImageCacheStats(scope);
    assert.strictEqual(statsAfterDetach.trackedElementCount, 1);
  });

  it("14. Remediation Finding 2 (Production Environment Detection & HTTPS-only enforcement): `resolveFrontendEnv` never infers Production from `API_BASE`, and `http://` in Production fails closed (503)", async () => {
    // (A) In Staging, a contaminated Production `API_BASE` must NOT flip `resolveFrontendEnv` to 'production'
    const stagingWithContaminatedApiBase = createBrowserVmScope({
      location: {
        origin: "https://staging-amir-btc.pages.dev",
        hostname: "staging-amir-btc.pages.dev",
        hash: "",
      },
      API_BASE: "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
    });
    assert.strictEqual(
      stagingWithContaminatedApiBase.resolveFrontendEnv(stagingWithContaminatedApiBase),
      "staging",
      "resolveFrontendEnv must not infer production from API_BASE"
    );
    assert.strictEqual(
      stagingWithContaminatedApiBase.API_BASE,
      "https://app8755978320.tgcloud.ai"
    );

    // (B) Production detected via authoritative location.origin without explicit APP_ENV
    const prodByLocationScope = createBrowserVmScope({
      location: {
        origin: "https://amir-btc-assistant-pages.pages.dev",
        hostname: "amir-btc-assistant-pages.pages.dev",
        hash: "",
      },
      API_BASE: "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
    });
    assert.strictEqual(prodByLocationScope.resolveFrontendEnv(prodByLocationScope), "production");
    assert.strictEqual(
      prodByLocationScope.API_BASE,
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev"
    );

    // (C) In Production, insecure `http://` API_BASE is rejected fail-closed (`API_BASE = ""` -> `503 API_BASE_UNCONFIGURED`)
    const prodHttpCalls = [];
    const prodWithHttpApiBase = createBrowserVmScope({
      APP_ENV: "production",
      location: {
        origin: "https://amir-btc-assistant-pages.pages.dev",
        hostname: "amir-btc-assistant-pages.pages.dev",
        hash: "",
      },
      API_BASE: "http://amir-btc-assistant-api-production.amirkamari9939.workers.dev",
      fetch: async (url) => {
        prodHttpCalls.push(String(url));
        return new Response("{}", { status: 200 });
      },
    });
    assert.strictEqual(prodWithHttpApiBase.resolveFrontendEnv(prodWithHttpApiBase), "production");
    assert.strictEqual(prodWithHttpApiBase.API_BASE, "");
    const httpBaseRes = await prodWithHttpApiBase.fetch("/api/system/status");
    assert.strictEqual(httpBaseRes.status, 503);
    const httpBaseJson = await httpBaseRes.json();
    assert.strictEqual(httpBaseJson.code, "API_BASE_UNCONFIGURED");
    assert.strictEqual(prodHttpCalls.length, 0);

    // (D) In Production with valid `https://` API_BASE, a direct `http://.../api/*` call is also rejected fail-closed (503 INSECURE_HTTP_FORBIDDEN_IN_PRODUCTION)
    const directHttpRes = await prodByLocationScope.fetch(
      "http://amir-btc-assistant-api-production.amirkamari9939.workers.dev/api/health"
    );
    assert.strictEqual(directHttpRes.status, 503);
    const directHttpJson = await directHttpRes.json();
    assert.strictEqual(directHttpJson.code, "INSECURE_HTTP_FORBIDDEN_IN_PRODUCTION");
  });

  it("15. Remediation Finding 3 (Base64 Payload Accounting & Strict Validation): rejects invalid Base64 length (`length % 4 === 1`), bad padding, malformed Data URL prefix, and prevents whitespace-padded `image` from bypassing the 256 KB `nonImageBytes` ceiling", async () => {
    const {
      validateRpcInputEnvelope,
      MAX_RPC_BODY_BYTES,
    } = await import("../tgcloud/endpoints/rpc.js");

    // (A) Base64 with `strippedB64.length % 4 === 1` MUST fail closed with 400 INVALID_IMAGE_PAYLOAD
    const mod4Eq1Check = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "Check invalid base64 length",
        image: "data:image/png;base64,QUJDR",
      },
    });
    assert.strictEqual(mod4Eq1Check.ok, false);
    assert.strictEqual(mod4Eq1Check.status, 400);
    assert.strictEqual(mod4Eq1Check.code, "INVALID_IMAGE_PAYLOAD");

    // (B) Base64 with padding `=` where `length % 4 !== 0` MUST fail closed with 400 INVALID_IMAGE_PAYLOAD
    const badPaddingCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "Check invalid base64 padding",
        image: "data:image/png;base64,QU=",
      },
    });
    assert.strictEqual(badPaddingCheck.ok, false);
    assert.strictEqual(badPaddingCheck.status, 400);
    assert.strictEqual(badPaddingCheck.code, "INVALID_IMAGE_PAYLOAD");

    // (C) Malformed or non-image `data:` URL prefix MUST fail closed with 400 INVALID_IMAGE_PAYLOAD
    const badDataPrefixCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "Check invalid data prefix",
        image: "data:text/html;base64,QUJDRA==",
      },
    });
    assert.strictEqual(badDataPrefixCheck.ok, false);
    assert.strictEqual(badDataPrefixCheck.status, 400);
    assert.strictEqual(badDataPrefixCheck.code, "INVALID_IMAGE_PAYLOAD");

    // (D) Whitespace-padding attack inside `image` with oversized non-image fields (> 256 KB) MUST fail closed with 413 RPC_PAYLOAD_TOO_LARGE
    const smallValidB64 = Buffer.alloc(64, 0x42).toString("base64");
    const paddedImageWithSpaces =
      "data:image/png;base64," + smallValidB64 + " ".repeat(400 * 1024);
    const oversizedMessage = "M".repeat(MAX_RPC_BODY_BYTES + 20000);

    const whitespaceBypassAttempt = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: oversizedMessage,
        image: paddedImageWithSpaces,
      },
    });
    assert.strictEqual(whitespaceBypassAttempt.ok, false);
    assert.strictEqual(whitespaceBypassAttempt.status, 413);
    assert.strictEqual(whitespaceBypassAttempt.code, "RPC_PAYLOAD_TOO_LARGE");

    // (E) Excessive non-canonical whitespace inside `image` (> 256 KB overhead) is also rejected with 413 RPC_PAYLOAD_TOO_LARGE
    const excessiveWhitespaceOnlyAttempt = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "Hello",
        image: "data:image/png;base64," + smallValidB64 + " ".repeat(MAX_RPC_BODY_BYTES + 1024),
      },
    });
    assert.strictEqual(excessiveWhitespaceOnlyAttempt.ok, false);
    assert.strictEqual(excessiveWhitespaceOnlyAttempt.status, 413);
    assert.strictEqual(excessiveWhitespaceOnlyAttempt.code, "RPC_PAYLOAD_TOO_LARGE");

    // (F) Valid Base64 with standard line breaks and normal non-image fields (< 256 KB) succeeds and normalizes `body.image`
    const mimeWrappedB64 =
      "data:image/webp;base64," +
      smallValidB64.slice(0, 32) +
      "\r\n" +
      smallValidB64.slice(32);
    const validWrappedCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: {
        message: "Valid wrapped base64",
        image: mimeWrappedB64,
      },
    });
    assert.strictEqual(validWrappedCheck.ok, true);
    assert.strictEqual(
      validWrappedCheck.body.image,
      "data:image/webp;base64," + smallValidB64
    );
  });

  it("16. Round 2 — Group A (Image Lifecycle): Shared Blob URL consumer ref-counting, non-RPC src reassignment cleanup, intentional display:none preservation, and RPC error retry recovery", async () => {
    let rpcCallCount = 0;
    let shouldFailWith401 = false;
    const pngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64");

    const scope = createBrowserVmScope({
      fetch: async () => {
        rpcCallCount += 1;
        if (shouldFailWith401) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: {
                __rpc_envelope: true,
                status: 401,
                headers: { "content-type": "application/json" },
                body: { error: "UNAUTHORIZED" },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              __rpc_envelope: true,
              status: 200,
              headers: {
                "content-type": "image/png",
                "x-rpc-body-encoding": "base64",
              },
              body: pngBase64,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    function createMockImgElement(initialSrc, options = {}) {
      const attrs = new Map();
      if (initialSrc) attrs.set("src", initialSrc);
      if (options.onerrorAttr) attrs.set("onerror", options.onerrorAttr);
      if (options.styleAttr) attrs.set("style", options.styleAttr);

      const el = {
        tagName: "IMG",
        isConnected: options.isConnected !== undefined ? options.isConnected : true,
        src: initialSrc || "",
        style: {
          display: options.initialDisplay !== undefined ? options.initialDisplay : "",
        },
        getAttribute(name) {
          if (name === "src") return attrs.has("src") ? attrs.get("src") : this.src;
          return attrs.has(name) ? attrs.get(name) : null;
        },
        setAttribute(name, val) {
          const strVal = String(val);
          attrs.set(name, strVal);
          if (name === "src") {
            this.src = strVal;
            if (!this.__rpcBypassSetter) {
              const canon = scope.extractAdImageApiPath(strVal, scope);
              if (!canon && !strVal.startsWith("blob:") && !strVal.startsWith("data:")) {
                scope.clearRpcImageElementMetadata(this, scope);
              }
            }
          }
        },
        removeAttribute(name) {
          attrs.delete(name);
        },
        onload: options.onload || null,
        onerror: options.onerror || null,
      };
      return el;
    }

    // (1, 2, 3) Two active elements sharing a Blob URL: forceRefresh on one keeps the shared Blob URL alive for the second until the last consumer releases it
    const sharedPath = "/api/advertisements/image/banner_shared_refcount";
    const imgA = createMockImgElement(sharedPath);
    const imgB = createMockImgElement(sharedPath);

    const res1A = await scope.hydrateRpcImageElement(imgA);
    const res1B = await scope.hydrateRpcImageElement(imgB);
    assert.strictEqual(res1A.ok, true);
    assert.strictEqual(res1B.ok, true);
    assert.strictEqual(res1B.fromCache, true);
    const sharedBlobUrl1 = imgA.src;
    assert.strictEqual(imgB.src, sharedBlobUrl1);
    assert.strictEqual(rpcCallCount, 1, "Second consumer reuses cached Blob URL");
    assert.strictEqual(scope.__revokedObjectUrls.includes(sharedBlobUrl1), false);

    // forceRefresh on imgA ONLY: imgA transitions to a new Blob URL, while imgB STILL uses sharedBlobUrl1
    const res2A = await scope.hydrateRpcImageElement(imgA, { forceRefresh: true });
    assert.strictEqual(res2A.ok, true);
    assert.strictEqual(res2A.fromCache, false);
    const newBlobUrl2 = imgA.src;
    assert.notStrictEqual(newBlobUrl2, sharedBlobUrl1);
    assert.strictEqual(imgB.src, sharedBlobUrl1);
    assert.strictEqual(
      scope.__revokedObjectUrls.includes(sharedBlobUrl1),
      false,
      "sharedBlobUrl1 MUST NOT be revoked while imgB is still an active consumer"
    );

    // Detaching / releasing imgB drops active consumer count of sharedBlobUrl1 to 0 and revokes it
    imgB.isConnected = false;
    scope.releaseRpcImageElement(imgB, scope);
    assert.strictEqual(
      scope.__revokedObjectUrls.includes(sharedBlobUrl1),
      true,
      "sharedBlobUrl1 MUST be revoked once the last active consumer (imgB) is released"
    );
    assert.strictEqual(
      scope.__revokedObjectUrls.includes(newBlobUrl2),
      false,
      "newBlobUrl2 remains active on imgA"
    );

    // (4) Reassigning `src` from an RPC ad image to a normal CDN/external URL clears all RPC metadata and prevents stale ad re-hydration
    imgA.setAttribute("src", "https://cdn.example.com/static/public-logo.png");
    assert.strictEqual(imgA.src, "https://cdn.example.com/static/public-logo.png");
    assert.strictEqual(imgA.__rpcCanonicalPath, "");
    assert.strictEqual(imgA.__rpcRawSrc, "");
    assert.strictEqual(imgA.__rpcHydratedUrl, "");
    assert.strictEqual(imgA.getAttribute("data-rpc-image-path"), null);
    assert.strictEqual(imgA.getAttribute("data-rpc-original-src"), null);
    assert.strictEqual(
      scope.getObjectUrlActiveConsumerCount(newBlobUrl2, scope),
      0,
      "Reassigning imgA to a non-RPC URL unbinds it as an active consumer of newBlobUrl2"
    );

    const callsBeforeNonRpcHydrate = rpcCallCount;
    const nonRpcResult = await scope.hydrateRpcImageElement(imgA, { forceRefresh: true });
    assert.strictEqual(nonRpcResult.ok, false, "Non-RPC image must not re-hydrate old ad path");
    assert.strictEqual(rpcCallCount, callsBeforeNonRpcHydrate, "Zero RPC calls for non-RPC src");
    assert.strictEqual(imgA.src, "https://cdn.example.com/static/public-logo.png");

    // (5) Intentional `style="display:none"` combined with `onerror="this.style.display='none'"` MUST remain `display: 'none'` after hydration
    const imgIntentionalHidden = createMockImgElement(
      "/api/advertisements/image/banner_intentionally_hidden",
      {
        initialDisplay: "none",
        styleAttr: "display: none; border-radius: 8px;",
        onerrorAttr: "this.style.display='none'",
      }
    );
    const hiddenHydrateRes = await scope.hydrateRpcImageElement(imgIntentionalHidden);
    assert.strictEqual(hiddenHydrateRes.ok, true);
    assert.strictEqual(
      imgIntentionalHidden.style.display,
      "none",
      "Element intentionally hidden via initial style='display:none' must keep display:none even if onerror attribute was present"
    );

    // (6) Initial RPC failure (401) hides element via inline onerror semantics, and subsequent successful retry restores style.display
    shouldFailWith401 = true;
    const imgRetry = createMockImgElement("/api/advertisements/image/banner_retry_after_401", {
      initialDisplay: "",
      onerrorAttr: "this.style.display='none'",
    });
    const firstAttemptRes = await scope.hydrateRpcImageElement(imgRetry);
    assert.strictEqual(firstAttemptRes.ok, false, "Initial 401 failure returns ok: false");
    assert.strictEqual(
      imgRetry.style.display,
      "none",
      "Initial 401 failure applies inline onerror hiding"
    );

    // Now auth succeeds on retry
    shouldFailWith401 = false;
    const secondAttemptRes = await scope.hydrateRpcImageElement(imgRetry);
    assert.strictEqual(secondAttemptRes.ok, true);
    assert.strictEqual(
      imgRetry.style.display,
      "",
      "Subsequent successful retry MUST restore style.display after prior RPC error hid the element"
    );
  });

  it("17. Round 2 — Group B (Production Isolation): Production vs Staging conflict resolution fail-closed and hostname-based HTTP blocking in Production", async () => {
    const prodBackendOrigin =
      "https://amir-btc-assistant-api-production.amirkamari9939.workers.dev";

    // (7) Conflicting APP_ENV='staging' + PAGES_DEPLOY_TARGET='production' (or unrecognized tag) MUST resolve to 'production' fail-closed
    const conflictScope = createBrowserVmScope({
      APP_ENV: "staging",
      PAGES_DEPLOY_TARGET: "production",
      location: {
        origin: "https://neutral-host.example.org",
        hostname: "neutral-host.example.org",
        hash: "",
      },
      API_BASE: prodBackendOrigin,
    });
    assert.strictEqual(
      conflictScope.resolveFrontendEnv(conflictScope),
      "production",
      "Any Production signal (PAGES_DEPLOY_TARGET='production') must override conflicting APP_ENV='staging'"
    );
    assert.strictEqual(
      conflictScope.API_BASE,
      prodBackendOrigin,
      "Conflicting env tags must fail closed to Production and never route to Staging"
    );

    const reverseConflictScope = createBrowserVmScope({
      APP_ENV: "production",
      PAGES_DEPLOY_TARGET: "staging",
      location: {
        origin: "https://neutral-host.example.org",
        hostname: "neutral-host.example.org",
        hash: "",
      },
      API_BASE: prodBackendOrigin,
    });
    assert.strictEqual(reverseConflictScope.resolveFrontendEnv(reverseConflictScope), "production");
    assert.strictEqual(reverseConflictScope.API_BASE, prodBackendOrigin);

    const unknownTagScope = createBrowserVmScope({
      APP_ENV: "canary-unknown-env",
      location: {
        origin: "https://neutral-host.example.org",
        hostname: "neutral-host.example.org",
        hash: "",
      },
      API_BASE: prodBackendOrigin,
    });
    assert.strictEqual(
      unknownTagScope.resolveFrontendEnv(unknownTagScope),
      "production",
      "Unrecognized non-empty environment tag must fail closed to 'production'"
    );

    // (8) Production Cloudflare Pages domain with conflicting APP_ENV='staging' resolves to 'production' and never falls back to Staging
    const pagesConflictScope = createBrowserVmScope({
      APP_ENV: "staging",
      PAGES_DEPLOY_TARGET: "staging",
      location: {
        origin: "https://amir-btc-assistant-pages.pages.dev",
        hostname: "amir-btc-assistant-pages.pages.dev",
        hash: "",
      },
      API_BASE: "https://amir-btc-assistant-pages.pages.dev",
    });
    assert.strictEqual(
      pagesConflictScope.resolveFrontendEnv(pagesConflictScope),
      "production",
      "Production Pages hostname must override conflicting staging tags and resolve to 'production'"
    );
    assert.strictEqual(
      pagesConflictScope.API_BASE,
      "",
      "Production Pages without valid backend API_BASE must fail closed to empty string, never Staging"
    );

    // (9) HTTP request to a custom Production domain (http://api.custom-prod.example.com/api/...) is blocked with 503 INSECURE_HTTP_FORBIDDEN_IN_PRODUCTION and zero network calls
    let customProdNetworkCalls = 0;
    const customProdScope = createBrowserVmScope({
      APP_ENV: "production",
      location: {
        origin: "https://api.custom-prod.example.com",
        hostname: "api.custom-prod.example.com",
        hash: "",
      },
      API_BASE: "https://api.custom-prod.example.com",
      fetch: async () => {
        customProdNetworkCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });

    const httpCustomProdRes = await customProdScope.fetch(
      "http://api.custom-prod.example.com/api/market/overview"
    );
    assert.strictEqual(httpCustomProdRes.status, 503);
    const httpCustomProdBody = await httpCustomProdRes.json();
    assert.strictEqual(httpCustomProdBody.code, "INSECURE_HTTP_FORBIDDEN_IN_PRODUCTION");
    assert.strictEqual(
      customProdNetworkCalls,
      0,
      "Zero network calls must occur when blocking http:// to custom Production domain"
    );
  });

  it("18. Round 2 — Group C (RPC Validation): JSON body plain-object enforcement and explicit Base64 contract (padded, unpadded, invalid padding, non-canonical bits, mixed alphabet)", async () => {
    const { validateRpcInputEnvelope } = await import("../tgcloud/endpoints/rpc.js");

    // (10) JSON body of type null, array, string, number, and boolean MUST be rejected with 400 INVALID_JSON_BODY
    const nonObjectBodies = [
      "null",
      null,
      "[]",
      ["item1", "item2"],
      JSON.stringify("plain-string-body"),
      "12345",
      12345,
      "true",
      true,
      "false",
      false,
    ];

    for (const invalidBody of nonObjectBodies) {
      const check = validateRpcInputEnvelope({
        method: "POST",
        path: "/api/assistant/chat",
        body: invalidBody,
      });
      assert.strictEqual(
        check.ok,
        false,
        `Expected body=${JSON.stringify(invalidBody)} to be rejected`
      );
      assert.strictEqual(check.status, 400);
      assert.strictEqual(check.code, "INVALID_JSON_BODY");
    }

    // Also verify JSON string bodies representing null/array/primitive on non-chat POST routes fail with 400 INVALID_JSON_BODY
    for (const invalidJsonStr of ["null", "[]", '"hello"', "42", "true"]) {
      const checkOtherRoute = validateRpcInputEnvelope({
        method: "POST",
        path: "/api/watchlist",
        body: invalidJsonStr,
      });
      assert.strictEqual(checkOtherRoute.ok, false);
      assert.strictEqual(checkOtherRoute.status, 400);
      assert.strictEqual(checkOtherRoute.code, "INVALID_JSON_BODY");
    }

    // (11-A) Valid standard padded Base64 (1-byte -> '==', 2-byte -> '=', 3-byte -> no '=')
    const oneBytePadded = Buffer.from([0x61]).toString("base64"); // "YQ=="
    const twoBytesPadded = Buffer.from([0x61, 0x62]).toString("base64"); // "YWI="
    const threeBytesPadded = Buffer.from([0x61, 0x62, 0x63]).toString("base64"); // "YWJj"

    for (const validPadded of [oneBytePadded, twoBytesPadded, threeBytesPadded]) {
      const res = validateRpcInputEnvelope({
        method: "POST",
        path: "/api/assistant/chat",
        body: { message: "test padded", image: "data:image/png;base64," + validPadded },
      });
      assert.strictEqual(res.ok, true, `Valid padded Base64 (${validPadded}) must be accepted`);
    }

    // (11-B) Valid canonical unpadded Base64 (length % 4 === 2 and length % 4 === 3 with canonical zero trailing bits)
    const oneByteUnpadded = oneBytePadded.replace(/=+$/, ""); // "YQ" (len 2)
    const twoBytesUnpadded = twoBytesPadded.replace(/=+$/, ""); // "YWI" (len 3)
    for (const validUnpadded of [oneByteUnpadded, twoBytesUnpadded]) {
      const res = validateRpcInputEnvelope({
        method: "POST",
        path: "/api/assistant/chat",
        body: { message: "test unpadded", image: "data:image/png;base64," + validUnpadded },
      });
      assert.strictEqual(
        res.ok,
        true,
        `Valid canonical unpadded Base64 (${validUnpadded}) must be accepted`
      );
    }

    // (11-C) Invalid padding (e.g. single '=' on 2-char data 'YQ=', mid-string '=', 3 '=' signs, or non-canonical trailing bits like 'YR==' / 'YR')
    const invalidPaddingCases = [
      "YQ=",   // length 3 with '=' (length % 4 !== 0)
      "Y=Q=",  // '=' in non-trailing position
      "YQ===", // 3 '=' padding characters
      "A",     // length % 4 === 1
      "YR==",  // 'R' = 17 (010001_2), bottom 4 bits non-zero for 2-char quantum
      "YR",    // unpadded 2-char quantum with non-zero bottom 4 bits
      "YWJ=",  // 'J' = 9 (001001_2), bottom 2 bits non-zero for 3-char quantum
      "YWJ",   // unpadded 3-char quantum with non-zero bottom 2 bits
    ];

    for (const badB64 of invalidPaddingCases) {
      const res = validateRpcInputEnvelope({
        method: "POST",
        path: "/api/assistant/chat",
        body: { message: "test invalid b64", image: "data:image/png;base64," + badB64 },
      });
      assert.strictEqual(
        res.ok,
        false,
        `Invalid Base64 (${badB64}) must be rejected with 400 INVALID_IMAGE_PAYLOAD`
      );
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.code, "INVALID_IMAGE_PAYLOAD");
    }

    // (11-D) Mixed alphabet (combining standard '+','/' with URL-safe '-','_' in the same payload) MUST be rejected with 400 INVALID_IMAGE_PAYLOAD
    const mixedAlphabetB64 = "ab+cdef_ghij/klm-nop"; // 20 chars, mixes + / with _ -
    const mixedCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: { message: "mixed alphabet", image: "data:image/jpeg;base64," + mixedAlphabetB64 },
    });
    assert.strictEqual(mixedCheck.ok, false);
    assert.strictEqual(mixedCheck.status, 400);
    assert.strictEqual(mixedCheck.code, "INVALID_IMAGE_PAYLOAD");

    // Pure URL-safe Base64 (without + or /) and canonical trailing bits is accepted
    const pureUrlSafeB64 = "ab-cdef_ghij-klm_nop";
    const pureUrlSafeCheck = validateRpcInputEnvelope({
      method: "POST",
      path: "/api/assistant/chat",
      body: { message: "pure url-safe", image: "data:image/jpeg;base64," + pureUrlSafeB64 },
    });
    assert.strictEqual(pureUrlSafeCheck.ok, true);
  });
});


