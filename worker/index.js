const REPO = "anjvsmara/Nuvio-AniList-Catalog";
const CACHE_SECONDS = 10 * 60;
const MANIFEST_CACHE_SECONDS = 60;
const CACHE_VERSION = "v7";
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "public, max-age=600, s-maxage=600"
};

export function resolveCatalogPath(pathname) {
  if (pathname === "/" || pathname === "/manifest.json") return "manifest.json";
  if (/^\/catalog\/(series|movie)\/[a-z0-9-]+\.json$/.test(pathname)) {
    return pathname.slice(1);
  }
  return null;
}

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      ...JSON_HEADERS,
      "Cache-Control": "no-store"
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonError(405, "Method not allowed");
    }

    const filePath = resolveCatalogPath(url.pathname);
    if (!filePath) return jsonError(404, "Catalog resource not found");

    const branch = env.CATALOG_BRANCH || "main";
    if (branch !== "main" && branch !== "testing") {
      return jsonError(500, "Invalid catalog branch configuration");
    }

    const isManifest = filePath === "manifest.json";
    const cacheSeconds = isManifest ? MANIFEST_CACHE_SECONDS : CACHE_SECONDS;
    // Bump this version to bypass old Worker response-cache entries.
    const cacheKey = new Request(url.origin + url.pathname + "?branch=" + branch + "&cache-version=" + CACHE_VERSION, { method: "GET" });
    const cache = caches.default;
    const cached = await cache.match(cacheKey);
    if (cached) {
      const headers = new Headers(cached.headers);
      headers.set("X-Catalog-Cache", "HIT");
      if (!isManifest) headers.set("Cache-Control", "no-cache, must-revalidate");
      return new Response(request.method === "HEAD" ? null : cached.body, {
        status: cached.status,
        headers
      });
    }

    // Query parameter also bypasses stale Cloudflare caching on the raw GitHub subrequest.
    const sourceUrl = "https://raw.githubusercontent.com/" + REPO + "/" +
      branch + "/" + filePath + "?catalog-cache-version=" + CACHE_VERSION;

    let upstream;
    try {
      upstream = await fetch(sourceUrl, {
        headers: { Accept: "application/json" },
        cf: { cacheTtl: cacheSeconds, cacheEverything: true }
      });
    } catch {
      return jsonError(502, "Catalog source is temporarily unavailable");
    }

    if (!upstream.ok) {
      return jsonError(upstream.status === 404 ? 404 : 502,
        upstream.status === 404 ? "Catalog file not found in source branch" : "Catalog source request failed");
    }

    const body = await upstream.text();
    try {
      JSON.parse(body);
    } catch {
      return jsonError(502, "Catalog source returned invalid JSON");
    }

    const headers = new Headers(JSON_HEADERS);
    headers.set("Cache-Control", isManifest
      ? "public, max-age=" + cacheSeconds + ", s-maxage=" + cacheSeconds
      : "no-cache, must-revalidate");
    headers.set("X-Catalog-Source-Branch", branch);
    headers.set("X-Catalog-Cache", "MISS");
    const response = new Response(body, { status: 200, headers });

    const storedHeaders = new Headers(headers);
    storedHeaders.set("Cache-Control", "public, max-age=" + cacheSeconds + ", s-maxage=" + cacheSeconds);
    await cache.put(cacheKey, new Response(body, { status: 200, headers: storedHeaders }));
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return response;
  }
};