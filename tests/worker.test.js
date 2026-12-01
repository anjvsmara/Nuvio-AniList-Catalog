import test from "node:test";
import assert from "node:assert/strict";
import worker, { resolveCatalogPath } from "../worker/index.js";

test("only exposes the manifest and known catalog JSON routes", () => {
  assert.equal(resolveCatalogPath("/"), "manifest.json");
  assert.equal(resolveCatalogPath("/manifest.json"), "manifest.json");
  assert.equal(resolveCatalogPath("/catalog/series/currently-airing.json"), "catalog/series/currently-airing.json");
  assert.equal(resolveCatalogPath("/catalog/movie/top-rated-movies.json"), "catalog/movie/top-rated-movies.json");
  assert.equal(resolveCatalogPath("/catalog/series/../../data/airing-cache.json"), null);
  assert.equal(resolveCatalogPath("/data/airing-cache.json"), null);
  assert.equal(resolveCatalogPath("/favicon.ico"), null);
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
