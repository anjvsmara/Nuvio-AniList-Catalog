const REPO = "anjvsmara/Nuvio-AniList-Catalog";
const AIRING_WORKFLOW = "update-airing.yml";
const AIRING_FRESHNESS_MS = 4 * 60 * 60 * 1000;
const DISPATCH_COOLDOWN_MS = 60 * 60 * 1000;
const CACHE_SECONDS = 10 * 60;
const MANIFEST_CACHE_SECONDS = 60;
const CACHE_VERSION = "v11";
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

export function getAiringWatchdogDecision(runs, now = Date.now()) {
  const workflowRuns = Array.isArray(runs) ? runs : [];
  if (workflowRuns.some(run => run.status === "queued" || run.status === "in_progress")) {
    return { action: "skip", reason: "workflow_active" };
  }

  const lastSuccess = workflowRuns
    .filter(run => run.status === "completed" && run.conclusion === "success" && run.updated_at)
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];

  const lastDispatch = workflowRuns
    .filter(run => run.event === "workflow_dispatch" && run.created_at)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];

  if (lastDispatch && now - Date.parse(lastDispatch.created_at) < DISPATCH_COOLDOWN_MS) {
    return { action: "skip", reason: "dispatch_cooldown", lastSuccess: lastSuccess?.updated_at || null };
  }

  const lastSuccessTime = lastSuccess ? Date.parse(lastSuccess.updated_at) : 0;
  if (!lastSuccess || !Number.isFinite(lastSuccessTime) || now - lastSuccessTime >= AIRING_FRESHNESS_MS) {
    return { action: "dispatch", reason: lastSuccess ? "stale_success" : "no_success", lastSuccess: lastSuccess?.updated_at || null };
  }

  return { action: "skip", reason: "fresh", lastSuccess: lastSuccess.updated_at };
}

export async function runAiringWatchdog(env, fetchImpl = fetch, now = Date.now()) {
  if (!env.GITHUB_TOKEN) {
    console.error("Airing watchdog skipped: GITHUB_TOKEN secret is not configured.");
    return { action: "error", reason: "missing_token" };
  }

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: "Bearer " + env.GITHUB_TOKEN,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Nuvio-Airing-Watchdog/1.0 (+https://github.com/anjvsmara/Nuvio-AniList-Catalog)"
  };
  const runsUrl = "https://api.github.com/repos/" + REPO +
    "/actions/workflows/" + AIRING_WORKFLOW + "/runs?branch=main&per_page=30";

  let runsResponse;
  try {
    runsResponse = await fetchImpl(runsUrl, { headers });
  } catch (error) {
    console.error("Airing watchdog could not read GitHub Actions runs:", error);
    return { action: "error", reason: "runs_request_failed" };
  }

  if (!runsResponse.ok) {
    let errorBody = "";
    try {
      errorBody = (await runsResponse.text()).slice(0, 500);
    } catch {
      errorBody = "Could not read GitHub error response body.";
    }
    const diagnostics = {
      status: runsResponse.status,
      acceptedPermissions: runsResponse.headers.get("x-accepted-github-permissions"),
      rateLimitRemaining: runsResponse.headers.get("x-ratelimit-remaining"),
      rateLimitReset: runsResponse.headers.get("x-ratelimit-reset"),
      requestId: runsResponse.headers.get("x-github-request-id"),
      body: errorBody
    };
    console.error("Airing watchdog GitHub runs API request failed:", diagnostics);
    return { action: "error", reason: "runs_api_error", ...diagnostics };
  }

  let payload;
  try {
    payload = await runsResponse.json();
  } catch {
    console.error("Airing watchdog received invalid JSON from GitHub.");
    return { action: "error", reason: "invalid_runs_json" };
  }

  if (!Array.isArray(payload.workflow_runs)) {
    console.error("Airing watchdog response did not contain workflow_runs.");
    return { action: "error", reason: "invalid_runs_payload" };
  }

  const decision = getAiringWatchdogDecision(payload.workflow_runs, now);
  if (decision.action !== "dispatch") {
    console.log("Airing watchdog:", decision.reason, decision.lastSuccess || "");
    return decision;
  }

  const dispatchUrl = "https://api.github.com/repos/" + REPO +
    "/actions/workflows/" + AIRING_WORKFLOW + "/dispatches";
  let dispatchResponse;
  try {
    dispatchResponse = await fetchImpl(dispatchUrl, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main" })
    });
  } catch (error) {
    console.error("Airing watchdog dispatch request failed:", error);
    return { action: "error", reason: "dispatch_request_failed" };
  }

  if (dispatchResponse.status !== 204) {
    console.error("Airing watchdog dispatch API returned HTTP", dispatchResponse.status);
    return { action: "error", reason: "dispatch_api_error", status: dispatchResponse.status };
  }

  console.log("Airing watchdog dispatched update-airing.yml on main:", decision.reason);
  return { action: "dispatched", reason: decision.reason };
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
  async scheduled(controller, env) {
    const startedAt = Date.now();
    const scheduledAt = controller?.scheduledTime
      ? new Date(controller.scheduledTime).toISOString()
      : "unknown";
    console.log("Airing watchdog cron started:", {
      cron: controller?.cron || "unknown",
      scheduledAt
    });

    try {
      const result = await runAiringWatchdog(env);
      console.log("Airing watchdog cron finished:", {
        ...result,
        durationMs: Date.now() - startedAt
      });
    } catch (error) {
      console.error("Airing watchdog cron crashed:", error);
      throw error;
    }
  },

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

    const storedHeaders = new Headers(headers);
    storedHeaders.set("Cache-Control", "public, max-age=" + cacheSeconds + ", s-maxage=" + cacheSeconds);
    await cache.put(cacheKey, new Response(body, { status: 200, headers: storedHeaders }));

    const response = new Response(body, { status: 200, headers });
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    return response;
  }
};
