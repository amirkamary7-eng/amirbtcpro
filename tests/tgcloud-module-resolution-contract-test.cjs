"use strict";

/**
 * Phase 1 — Telegram Serverless Module Resolution & Packaging Contract Suite
 *
 * CLASSIFICATION: LOCAL-RUNTIME / STATIC PACKAGING TEST (NOT live Telegram Serverless proof).
 *
 * Directly exercises the actual installed `@tgcloud/cli` scanner, project-layout,
 * snapshot, and runnable-path resolver implementations against the real `tgcloud/`
 * source tree on disk, and verifies the real `loadSources()` + `CLOUD_RUNNER_ENDPOINT`
 * transitive import closures of both cloud acceptance test suites without making
 * any network requests or database writes:
 *
 * 1. `@tgcloud/cli` `findStrayFiles()` returns `[]` (and obsolete `tgcloud/router.js` is absent).
 * 2. `@tgcloud/cli` `scanFiles()`, `findDisallowedModules()`, and `resolveRunnablePath("endpoints/rpc", ...)`
 *    resolve `endpoints/rpc.js` and all deployable modules cleanly.
 * 3. Collecting the `{ module: "endpoints/rpc", sources }` map via `@tgcloud/cli` `scanFiles()` + `pathToModule()`
 *    includes `endpoints/rpc` and its complete relative transitive dependency closure, with zero Node built-ins,
 *    zero npm package imports, and zero executable `process.env` references.
 * 4. Every runnable module in `endpoints/` and `handlers/` exposes `export default async function (input, ctx)`.
 * 5. The real hand-written `loadSources()` functions and `CLOUD_RUNNER_ENDPOINT` templates in BOTH
 *    `tests/phase1-sqlite-schema-acceptance-test.cjs` and `tests/phase2-backend-endpoints-test.cjs`
 *    form complete transitive closures (specifically proving `lib/staging-config` is present in Phase 2
 *    and that omitting `lib/staging-config` deterministically fails closure verification).
 * 6. Cloud-write acceptance suites fail closed when `TGCLOUD_TOKEN` is absent and contain zero hardcoded tokens.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..");
const TGCLOUD_ROOT = path.join(REPO_ROOT, "tgcloud");
const CLI_SRC_ROOT = path.join(REPO_ROOT, "node_modules", "@tgcloud", "cli", "src");

async function loadInstalledTgcloudCli() {
  const [scanner, layout, snapshot, runCmd] = await Promise.all([
    import(pathToFileURL(path.join(CLI_SRC_ROOT, "core", "scanner.js")).href),
    import(pathToFileURL(path.join(CLI_SRC_ROOT, "core", "project-layout.js")).href),
    import(pathToFileURL(path.join(CLI_SRC_ROOT, "core", "snapshot.js")).href),
    import(pathToFileURL(path.join(CLI_SRC_ROOT, "commands", "run.js")).href),
  ]);
  return { scanner, layout, snapshot, runCmd };
}

function withRepoCwd(fn) {
  const prevCwd = process.cwd();
  process.chdir(REPO_ROOT);
  try {
    return fn();
  } finally {
    process.chdir(prevCwd);
  }
}

function extractStaticImportSpecifiers(source) {
  const specs = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function resolveRelativeModuleKey(fromModuleKey, specifier) {
  const fromVirtualPosix = `${fromModuleKey}.js`;
  const fromDir = path.posix.dirname(fromVirtualPosix);
  const resolvedPosix = path.posix.normalize(path.posix.join(fromDir, specifier));
  assert.ok(
    !resolvedPosix.startsWith("..") && !path.posix.isAbsolute(resolvedPosix),
    `Module "${fromModuleKey}" import "${specifier}" escapes tgcloud/ module root (${resolvedPosix})`
  );
  return resolvedPosix.replace(/\.js$/, "");
}

function assertTransitiveClosureComplete(sourcesMap, entryModuleKeys, label) {
  const visited = new Set();
  const stack = [...entryModuleKeys];
  while (stack.length > 0) {
    const modKey = stack.pop();
    if (visited.has(modKey)) continue;
    assert.ok(
      Object.prototype.hasOwnProperty.call(sourcesMap, modKey),
      `[${label}] Missing module "${modKey}" in sources map`
    );
    visited.add(modKey);
    const specs = extractStaticImportSpecifiers(sourcesMap[modKey]);
    for (const spec of specs) {
      if (spec === "sdk" || spec.startsWith("sdk/")) {
        assert.ok(
          ["sdk", "sdk/db", "sdk/api", "sdk/fetch"].includes(spec),
          `[${label}] Unexpected sdk specifier "${spec}" in module "${modKey}"`
        );
        continue;
      }
      assert.ok(
        spec.startsWith("./") || spec.startsWith("../"),
        `[${label}] Module "${modKey}" has non-relative import "${spec}"`
      );
      assert.ok(
        spec.endsWith(".js"),
        `[${label}] Module "${modKey}" relative import "${spec}" must end with .js`
      );
      const targetModKey = resolveRelativeModuleKey(modKey, spec);
      assert.ok(
        Object.prototype.hasOwnProperty.call(sourcesMap, targetModKey),
        `[${label}] Module "${modKey}" imports "${spec}" -> "${targetModKey}" which is missing from sources map`
      );
      stack.push(targetModKey);
    }
  }
  return visited;
}

/**
 * Extracts and executes the real `loadSources()` function and `CLOUD_RUNNER_ENDPOINT`
 * template from an existing cloud acceptance test file in an isolated VM context
 * (zero network requests, zero live database calls, reads real `tgcloud/` files on disk).
 */
function inspectRealAcceptanceTestSources(relTestPath, runnerModuleKey) {
  const absPath = path.join(REPO_ROOT, relTestPath);
  const src = fs.readFileSync(absPath, "utf8");

  const fnMatch = src.match(/function loadSources\(\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, `${relTestPath} must define loadSources()`);

  const runnerMatch = src.match(/const CLOUD_RUNNER_ENDPOINT = `([\s\S]*?)`;/);
  assert.ok(runnerMatch, `${relTestPath} must define CLOUD_RUNNER_ENDPOINT`);

  const sandbox = {
    fs,
    path,
    ROOT: REPO_ROOT,
    TGCLOUD_DIR: TGCLOUD_ROOT,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${fnMatch[0]}\nthis.__sources = loadSources();`, sandbox);

  const collectedSources = sandbox.__sources;
  assert.ok(
    collectedSources && typeof collectedSources === "object",
    `${relTestPath} loadSources() must return a sources object`
  );

  const fullRequestSources = {
    ...collectedSources,
    [runnerModuleKey]: runnerMatch[1],
  };

  return { collectedSources, fullRequestSources };
}

describe("Phase 1 — Telegram Serverless Module Resolution & Packaging Contract (Local Static + @tgcloud/cli Check)", () => {
  it("1. Installed @tgcloud/cli findStrayFiles() reports zero strays (obsolete tgcloud/router.js removed)", async () => {
    const { scanner, layout } = await loadInstalledTgcloudCli();

    assert.strictEqual(layout.MODULE_ROOT, "tgcloud", "Installed @tgcloud/cli MODULE_ROOT must be tgcloud");
    assert.deepStrictEqual(layout.ROOT_FILES, ["schema.js"], "Installed @tgcloud/cli ROOT_FILES must be [schema.js]");
    assert.strictEqual(
      fs.existsSync(path.join(TGCLOUD_ROOT, "router.js")),
      false,
      "Obsolete stray root file tgcloud/router.js must not exist"
    );

    const strays = withRepoCwd(() => scanner.findStrayFiles());
    assert.deepStrictEqual(
      strays,
      [],
      `@tgcloud/cli findStrayFiles() must return [], found: ${strays.join(", ")}`
    );
  });

  it("2. Installed @tgcloud/cli scanFiles(), findDisallowedModules(), and resolveRunnablePath(\"endpoints/rpc\") succeed on real tgcloud/", async () => {
    const { scanner, layout, snapshot, runCmd } = await loadInstalledTgcloudCli();

    const scanned = withRepoCwd(() => scanner.scanFiles());
    assert.ok(scanned.length >= 20, `Expected >= 20 scanned tgcloud modules, got ${scanned.length}`);

    const disallowed = withRepoCwd(() => layout.findDisallowedModules(scanned));
    assert.deepStrictEqual(
      disallowed,
      [],
      `@tgcloud/cli findDisallowedModules() must return [], found: ${JSON.stringify(disallowed)}`
    );

    const runnable = withRepoCwd(() => layout.runnableDirs());
    const resolvedRpc = withRepoCwd(() =>
      runCmd.resolveRunnablePath("endpoints/rpc", { scanned, runnable })
    );
    assert.deepStrictEqual(
      resolvedRpc,
      { path: "endpoints/rpc.js" },
      `@tgcloud/cli resolveRunnablePath("endpoints/rpc") must resolve to endpoints/rpc.js`
    );

    // Also verify all other runnable endpoints and handlers resolve via real CLI resolver
    for (const target of [
      "endpoints/bootstrap",
      "endpoints/ledger_snapshot",
      "handlers/message",
      "handlers/callback_query",
    ]) {
      const res = withRepoCwd(() => runCmd.resolveRunnablePath(target, { scanned, runnable }));
      assert.deepStrictEqual(
        res,
        { path: `${target}.js` },
        `@tgcloud/cli resolveRunnablePath("${target}") must resolve cleanly`
      );
    }

    // Build exact POST /manage/run sources map exactly as @tgcloud/cli commands/run.js does
    const moduleName = snapshot.pathToModule(resolvedRpc.path);
    assert.strictEqual(moduleName, "endpoints/rpc");

    const sources = {};
    for (const rel of scanned) {
      sources[snapshot.pathToModule(rel)] = fs.readFileSync(path.join(TGCLOUD_ROOT, rel), "utf8");
    }
    assert.ok(
      Object.prototype.hasOwnProperty.call(sources, moduleName),
      `CLI-collected sources map must include "${moduleName}"`
    );
  });

  it("3. CLI-collected sources map satisfies full transitive import closure for endpoints/rpc and all modules with V8 isolate purity", async () => {
    const { scanner, snapshot } = await loadInstalledTgcloudCli();
    const scanned = withRepoCwd(() => scanner.scanFiles());

    const sources = {};
    for (const rel of scanned) {
      sources[snapshot.pathToModule(rel)] = fs.readFileSync(path.join(TGCLOUD_ROOT, rel), "utf8");
    }

    // Verify full closure of every scanned module
    const allKeys = Object.keys(sources);
    assertTransitiveClosureComplete(sources, allKeys, "@tgcloud/cli scanFiles()");

    // Explicitly verify endpoints/rpc transitive closure includes key runtime dependencies
    const rpcClosure = assertTransitiveClosureComplete(sources, ["endpoints/rpc"], "endpoints/rpc");
    for (const requiredDep of [
      "endpoints/rpc",
      "lib/router",
      "lib/core-endpoints",
      "lib/cloudflare-bridge",
      "lib/security-boundary",
      "lib/secrets-vault",
      "lib/staging-config",
      "lib/wallet-ledger",
      "lib/cascades",
      "lib/s2s-queue",
      "lib/sql-adapter",
    ]) {
      assert.ok(
        rpcClosure.has(requiredDep),
        `endpoints/rpc transitive closure must include "${requiredDep}"`
      );
    }

    // Enforce zero executable process.env or node: built-ins in all deployable modules
    for (const [modKey, src] of Object.entries(sources)) {
      const codeOnly = stripJsComments(src);
      assert.ok(
        !/\bprocess\.env\b/.test(codeOnly),
        `tgcloud/${modKey}.js must not reference process.env (unsupported in Telegram Serverless V8 isolate)`
      );
      assert.ok(
        !/["']node:[a-z]+["']/.test(codeOnly),
        `tgcloud/${modKey}.js must not import Node built-ins`
      );
    }
  });

  it("4. Every runnable module discovered by @tgcloud/cli exposes export default async function(input, ctx)", async () => {
    const { scanner, layout } = await loadInstalledTgcloudCli();
    const scanned = withRepoCwd(() => scanner.scanFiles());
    const runnableDirs = withRepoCwd(() => layout.runnableDirs());
    const runnableFiles = scanned.filter((rel) =>
      runnableDirs.some((dir) => rel.startsWith(`${dir}/`))
    );
    assert.ok(runnableFiles.length >= 5, "Expected at least 5 runnable modules across endpoints/ and handlers/");

    for (const rel of runnableFiles) {
      const src = fs.readFileSync(path.join(TGCLOUD_ROOT, rel), "utf8");
      assert.match(
        src,
        /export\s+default\s+async\s+function\s*\(/,
        `Runnable module tgcloud/${rel} must expose "export default async function (input, ctx)"`
      );
    }
  });

  it("5. Real hand-written loadSources() in phase1 and phase2 cloud acceptance tests form complete transitive closures (including lib/staging-config in phase2)", () => {
    // Phase 1 acceptance suite real loadSources() + CLOUD_RUNNER_ENDPOINT
    const phase1 = inspectRealAcceptanceTestSources(
      "tests/phase1-sqlite-schema-acceptance-test.cjs",
      "endpoints/p1_acceptance_runner"
    );
    const p1Closure = assertTransitiveClosureComplete(
      phase1.fullRequestSources,
      ["endpoints/p1_acceptance_runner"],
      "phase1 loadSources()"
    );
    assert.ok(p1Closure.has("lib/migration-runner"), "Phase 1 runner closure must include lib/migration-runner");
    assert.ok(p1Closure.has("lib/wallet-ledger"), "Phase 1 runner closure must include lib/wallet-ledger");

    // Phase 2 acceptance suite real loadSources() + CLOUD_RUNNER_ENDPOINT
    const phase2 = inspectRealAcceptanceTestSources(
      "tests/phase2-backend-endpoints-test.cjs",
      "endpoints/p2_backend_runner"
    );
    assert.ok(
      Object.prototype.hasOwnProperty.call(phase2.collectedSources, "lib/staging-config"),
      "Phase 2 loadSources() must include lib/staging-config (required by lib/router, lib/core-endpoints, lib/cloudflare-bridge)"
    );
    const p2Closure = assertTransitiveClosureComplete(
      phase2.fullRequestSources,
      ["endpoints/p2_backend_runner"],
      "phase2 loadSources()"
    );
    assert.ok(p2Closure.has("lib/router"), "Phase 2 runner closure must include lib/router");
    assert.ok(p2Closure.has("lib/core-endpoints"), "Phase 2 runner closure must include lib/core-endpoints");
    assert.ok(p2Closure.has("lib/cloudflare-bridge"), "Phase 2 runner closure must include lib/cloudflare-bridge");
    assert.ok(p2Closure.has("lib/staging-config"), "Phase 2 runner closure must include lib/staging-config");

    // Regression proof: removing lib/staging-config from Phase 2 sources map MUST fail closure verification
    const brokenPhase2Sources = { ...phase2.fullRequestSources };
    delete brokenPhase2Sources["lib/staging-config"];
    assert.throws(
      () =>
        assertTransitiveClosureComplete(
          brokenPhase2Sources,
          ["endpoints/p2_backend_runner"],
          "phase2 missing staging-config regression check"
        ),
      /lib\/staging-config.*missing from sources map/,
      "Closure check must fail loudly if lib/staging-config is omitted from Phase 2 sources map"
    );
  });

  it("6. Cloud-write acceptance tests fail closed without TGCLOUD_TOKEN and contain zero hardcoded tokens", () => {
    const cloudTests = [
      "tests/phase1-sqlite-schema-acceptance-test.cjs",
      "tests/phase2-backend-endpoints-test.cjs",
    ];
    for (const rel of cloudTests) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      assert.ok(
        /process\.env\.TGCLOUD_TOKEN/.test(src),
        `${rel} must read TGCLOUD_TOKEN from environment`
      );
      assert.ok(
        !/app\d+:[A-Za-z0-9_-]{20,}/.test(src),
        `${rel} must NOT contain a hardcoded fallback TGCLOUD_TOKEN credential`
      );
      assert.ok(
        /TGCLOUD_TOKEN.*required|throw new Error/.test(src),
        `${rel} must fail closed when TGCLOUD_TOKEN is missing`
      );
    }
  });
});
