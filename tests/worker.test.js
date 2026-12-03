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
    assert.match(requestedUrl, /Nuvio-AniList-Catalog\/testing\/manifest\.json\?catalog-cache-version=v7$/);
    assert.deepEqual(await response.json(), { id: "test-addon" });
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.caches = oldCaches;
  }
});

test("catalog cache stays within a branch and clients revalidate", async () => {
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
  globalThis.fetch = async url => {
    calls++;
    const branch = String(url).includes("/testing/") ? "testing" : "main";
    return new Response(JSON.stringify({ metas: [{ id: branch }] }), { status: 200 });
  };

  try {
    const request = new Request("https://catalogs.example/catalog/series/currently-airing.json");
    const first = await worker.fetch(request, { CATALOG_BRANCH: "testing" });
    assert.equal(first.headers.get("Cache-Control"), "no-cache, must-revalidate");
    assert.equal(first.headers.get("X-Catalog-Cache"), "MISS");
    const second = await worker.fetch(request, { CATALOG_BRANCH: "testing" });
    assert.equal(calls, 1);
    assert.equal(second.headers.get("X-Catalog-Cache"), "HIT");
    assert.equal(second.headers.get("Cache-Control"), "no-cache, must-revalidate");
    assert.deepEqual(await second.json(), { metas: [{ id: "testing" }] });
    const main = await worker.fetch(request, { CATALOG_BRANCH: "main" });
    assert.equal(calls, 2);
    assert.equal(main.headers.get("X-Catalog-Source-Branch"), "main");
    assert.equal(main.headers.get("X-Catalog-Cache"), "MISS");
    assert.deepEqual(await main.json(), { metas: [{ id: "main" }] });
    assert.equal(stored.size, 2);
    for (const value of stored.values()) {
      assert.equal(value.headers.get("Cache-Control"), "public, max-age=600, s-maxage=600");
    }
    const head = await worker.fetch(new Request(request.url, { method: "HEAD" }), { CATALOG_BRANCH: "testing" });
    assert.equal(head.headers.get("X-Catalog-Cache"), "HIT");
    assert.equal(head.headers.get("Cache-Control"), "no-cache, must-revalidate");
    assert.equal(await head.text(), "");
    assert.equal(calls, 2);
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
