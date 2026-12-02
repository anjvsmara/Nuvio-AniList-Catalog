import test from "node:test";
import assert from "node:assert/strict";
import worker, { getAiringWatchdogDecision, resolveCatalogPath, runAiringWatchdog } from "../worker/index.js";

test("only exposes the manifest and known catalog JSON routes", () => {
  assert.equal(resolveCatalogPath("/"), "manifest.json");
  assert.equal(resolveCatalogPath("/manifest.json"), "manifest.json");
  assert.equal(resolveCatalogPath("/catalog/series/currently-airing.json"), "catalog/series/currently-airing.json");
  assert.equal(resolveCatalogPath("/catalog/movie/top-rated-movies.json"), "catalog/movie/top-rated-movies.json");
  assert.equal(resolveCatalogPath("/catalog/series/../../data/airing-cache.json"), null);
  assert.equal(resolveCatalogPath("/data/airing-cache.json"), null);
  assert.equal(resolveCatalogPath("/favicon.ico"), null);
});

test("Airing watchdog skips when a run is queued or in progress", () => {
  const result = getAiringWatchdogDecision([{ status: "in_progress" }]);
  assert.deepEqual(result, { action: "skip", reason: "workflow_active" });
});

test("Airing watchdog dispatches when there is no successful run", () => {
  assert.equal(getAiringWatchdogDecision([], Date.now()).action, "dispatch");
});

test("Airing watchdog dispatches when the last success is at least three hours old", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const result = getAiringWatchdogDecision([{
    status: "completed",
    conclusion: "success",
    updated_at: "2026-12-02T09:00:00Z"
  }], now);
  assert.equal(result.action, "dispatch");
  assert.equal(result.reason, "stale_success");
});

test("Airing watchdog skips while the latest manual dispatch is within cooldown", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const result = getAiringWatchdogDecision([
    { status: "completed", conclusion: "success", updated_at: "2026-12-02T07:00:00Z" },
    { event: "workflow_dispatch", status: "completed", created_at: "2026-12-02T11:30:00Z" }
  ], now);
  assert.equal(result.action, "skip");
  assert.equal(result.reason, "dispatch_cooldown");
});

test("Airing watchdog skips when the last successful run is fresh", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const result = getAiringWatchdogDecision([{
    status: "completed",
    conclusion: "success",
    updated_at: "2026-12-02T09:00:01Z"
  }], now);
  assert.equal(result.action, "skip");
  assert.equal(result.reason, "fresh");
});

test("Airing watchdog uses GitHub API to dispatch main when stale", async () => {
  const calls = [];
  const now = Date.parse("2026-12-02T12:00:00Z");
  const fetchMock = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (options.method === "POST") return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ workflow_runs: [{
      status: "completed",
      conclusion: "success",
      updated_at: "2026-12-02T07:00:00Z"
    }] }), { status: 200 });
  };
  const result = await runAiringWatchdog({ GITHUB_TOKEN: "test-secret" }, fetchMock, now);
  assert.deepEqual(result, { action: "dispatched", reason: "stale_success" });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes("/actions/workflows/update-airing.yml/runs?branch=main"));
  assert.ok(calls[1].url.endsWith("/actions/workflows/update-airing.yml/dispatches"));
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), { ref: "main" });
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-secret");
  assert.equal(calls[0].options.headers["User-Agent"], "Nuvio-Airing-Watchdog/1.0 (+https://github.com/anjvsmara/Nuvio-AniList-Catalog)");
  assert.equal(calls[1].options.headers["User-Agent"], calls[0].options.headers["User-Agent"]);
});

test("Airing watchdog never dispatches if GitHub API reports an active run", async () => {
  let calls = 0;
  const fetchMock = async () => {
    calls++;
    return new Response(JSON.stringify({ workflow_runs: [{ status: "queued" }] }), { status: 200 });
  };
  const result = await runAiringWatchdog({ GITHUB_TOKEN: "test-secret" }, fetchMock);
  assert.equal(result.reason, "workflow_active");
  assert.equal(calls, 1);
});

test("Airing watchdog reports missing token without making a request", async () => {
  let calls = 0;
  const result = await runAiringWatchdog({}, async () => { calls++; });
  assert.deepEqual(result, { action: "error", reason: "missing_token" });
  assert.equal(calls, 0);
});

test("scheduled handler awaits watchdog and records a completion result", async () => {
  const originalError = console.error;
  const messages = [];
  console.error = (...args) => messages.push(args.join(" "));
  try {
    await worker.scheduled(
      { cron: "*/15 * * * *", scheduledTime: Date.parse("2026-12-02T21:15:00Z") },
      {},
      {}
    );
    assert.ok(messages.some(message => message.includes("GITHUB_TOKEN secret is not configured")));
  } finally {
    console.error = originalError;
  }
});

test("OPTIONS responds with CORS headers without reading upstream", async () => {
  const response = await worker.fetch(new Request("https://catalogs.example/manifest.json", { method: "OPTIONS" }), {});
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
});

test("GET reads the configured branch and applies the short manifest cache", async () => {
  const oldFetch = globalThis.fetch;
  const oldCaches = globalThis.caches;
  const stored = new Map();
  globalThis.caches = {
    default: {
      async match(key) { return stored.get(key.url)?.clone(); },
      async put(key, value) { stored.set(key.url, value.clone()); }
    }
  };
  let requestedUrl = "";
  globalThis.fetch = async url => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({ id: "test-addon" }), { status: 200 });
  };

  try {
    const request = new Request("https://catalogs.example/manifest.json");
    const response = await worker.fetch(request, { CATALOG_BRANCH: "testing" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "public, max-age=60, s-maxage=60");
    assert.equal(response.headers.get("X-Catalog-Source-Branch"), "testing");
    assert.equal(response.headers.get("X-Catalog-Cache"), "MISS");
    assert.ok(requestedUrl.endsWith("Nuvio-AniList-Catalog/testing/manifest.json?catalog-cache-version=v11"));
    assert.deepEqual(await response.json(), { id: "test-addon" });
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.caches = oldCaches;
  }
});

test("catalog JSON responses use a ten-minute internal cache", async () => {
  const oldFetch = globalThis.fetch;
  const oldCaches = globalThis.caches;
  const stored = new Map();
  globalThis.caches = {
    default: {
      async match(key) { return stored.get(key.url)?.clone(); },
      async put(key, value) { stored.set(key.url, value.clone()); }
    }
  };
  globalThis.fetch = async () => new Response(JSON.stringify({ metas: [] }), { status: 200 });

  try {
    const request = new Request("https://catalogs.example/catalog/series/currently-airing.json");
    const response = await worker.fetch(request, { CATALOG_BRANCH: "main" });
    assert.equal(response.headers.get("Cache-Control"), "no-cache, must-revalidate");
    const cacheEntry = [...stored.values()][0];
    assert.equal(cacheEntry.headers.get("Cache-Control"), "public, max-age=600, s-maxage=600");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.caches = oldCaches;
  }
});

test("cached responses are served without a second upstream request", async () => {
  const oldFetch = globalThis.fetch;
  const oldCaches = globalThis.caches;
  const stored = new Map();
  globalThis.caches = {
    default: {
      async match(key) { return stored.get(key.url)?.clone(); },
      async put(key, value) { stored.set(key.url, value.clone()); }
    }
  };
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ metas: [] }), { status: 200 });
  };

  try {
    const request = new Request("https://catalogs.example/catalog/series/currently-airing.json");
    await worker.fetch(request, { CATALOG_BRANCH: "testing" });
    const second = await worker.fetch(request, { CATALOG_BRANCH: "testing" });
    assert.equal(calls, 1);
    assert.equal(second.headers.get("X-Catalog-Cache"), "HIT");
    assert.equal(second.headers.get("Cache-Control"), "no-cache, must-revalidate");
    assert.deepEqual(await second.json(), { metas: [] });
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.caches = oldCaches;
  }
});

test("main and testing branches never share cached catalog responses", async () => {
  const oldFetch = globalThis.fetch;
  const oldCaches = globalThis.caches;
  const stored = new Map();
  globalThis.caches = {
    default: {
      async match(key) { return stored.get(key.url)?.clone(); },
      async put(key, value) { stored.set(key.url, value.clone()); }
    }
  };
  const requested = [];
  globalThis.fetch = async url => {
    requested.push(String(url));
    return new Response(JSON.stringify({ source: String(url).includes("/testing/") ? "testing" : "main" }), { status: 200 });
  };

  try {
    const request = new Request("https://catalogs.example/catalog/series/currently-airing.json");
    const main = await worker.fetch(request, { CATALOG_BRANCH: "main" });
    const testing = await worker.fetch(request, { CATALOG_BRANCH: "testing" });
    assert.deepEqual(await main.json(), { source: "main" });
    assert.deepEqual(await testing.json(), { source: "testing" });
    assert.equal(requested.length, 2);
    assert.equal(main.headers.get("X-Catalog-Source-Branch"), "main");
    assert.equal(testing.headers.get("X-Catalog-Source-Branch"), "testing");
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.caches = oldCaches;
  }
});

test("invalid branch and unsupported methods fail safely", async () => {
  const invalidBranch = await worker.fetch(
    new Request("https://catalogs.example/manifest.json"),
    { CATALOG_BRANCH: "other" }
  );
  assert.equal(invalidBranch.status, 500);

  const post = await worker.fetch(
    new Request("https://catalogs.example/manifest.json", { method: "POST" }),
    { CATALOG_BRANCH: "testing" }
  );
  assert.equal(post.status, 405);
});
