import fs from "node:fs/promises";
import path from "node:path";

const ANILIST_API = "https://graphql.anilist.co";
const KITSU_API = "https://kitsu.io/api/edge";
const SEASON_API = "https://jikan.lucashdo.com/v1";
const OUT = process.env.OUT_DIR || ".";
const PAGE_SIZE = 50;
const KITSU_DELAY = 400;
let lastKitsuRequest = 0;

const query = `
query ($page: Int, $perPage: Int, $sort: [MediaSort], $status: MediaStatus, $season: MediaSeason, $seasonYear: Int, $minScore: Int, $minPopularity: Int, $format: MediaFormat) {
  Page(page: $page, perPage: $perPage) {
    media(type: ANIME, format: $format, sort: $sort, status: $status, season: $season, seasonYear: $seasonYear, averageScore_greater: $minScore, popularity_greater: $minPopularity, isAdult: false) {
      id
      title { romaji english native }
      description(asHtml: false)
      coverImage { extraLarge large }
      bannerImage
      averageScore
      seasonYear
      genres
      duration
      nextAiringEpisode { airingAt episode }
    }
  }
}`;

let lastAniListRequest = 0;
const ANILIST_DELAY = 2500;

async function anilistPost(payload, label) {
  let lastError;
  for (let attempt = 0; attempt < 7; attempt++) {
    const wait = ANILIST_DELAY - (Date.now() - lastAniListRequest);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastAniListRequest = Date.now();

    let response;
    try {
      response = await fetch(ANILIST_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000)
      });
    } catch (error) {
      lastError = error;
      if (attempt === 6) break;
      const delay = Math.min(60000, 5000 * (2 ** attempt));
      console.warn((label || "AniList") + " network/timeout error; retry", attempt + 1, "in", delay, "ms:", error.message);
      await new Promise(resolve => setTimeout(resolve, delay));
      continue;
    }

    const bodyText = response.ok ? "" : await response.text();
    if (!response.ok) {
      // AniList documents HTTP 404 for a singular Media lookup when the
      // requested media does not exist. Accept only its structured GraphQL
      // not-found response; HTML/proxy/edge 404s remain retryable failures.
      if (response.status === 404) {
        let errorPayload;
        try { errorPayload = JSON.parse(bodyText); } catch {}
        const errors = errorPayload?.errors;
        const isGraphqlNotFound = Array.isArray(errors) && errors.length > 0 &&
          errors.every(x => Number(x.status) === 404 && /^not found\.?$/i.test(String(x.message || "").trim()) &&
            !/use POST request/i.test(String(x.hint || "")));
        if (isGraphqlNotFound) {
          const notFound = new Error((label || "AniList") + " confirmed GraphQL 404: Media not found");
          notFound.code = "ANILIST_MEDIA_NOT_FOUND";
          throw notFound;
        }
        if (errorPayload) {
          console.warn((label || "AniList") + " 404 GraphQL diagnostic:", JSON.stringify({
            hasData: Object.prototype.hasOwnProperty.call(errorPayload, "data"),
            dataIsNull: errorPayload.data === null,
            errors: Array.isArray(errors) ? errors.slice(0, 12).map(x => ({
              message: x.message, status: x.status, hint: x.hint || null
            })) : null
          }));
        }
      }

      lastError = new Error((label || "AniList") + " HTTP " + response.status + " :: " + bodyText.slice(0, 300));
      if (![404, 408, 429, 500, 502, 503, 504].includes(response.status)) throw lastError;
      const retryHeader = Number(response.headers.get("retry-after"));
      const delay = retryHeader > 0
        ? Math.min(retryHeader * 1000, 60000)
        : Math.min(60000, 5000 * (2 ** attempt));
      console.warn((label || "AniList") + " HTTP " + response.status + " (non-GraphQL response); retry", attempt + 1, "in", delay, "ms");
      if (attempt < 6) await new Promise(resolve => setTimeout(resolve, delay));
      continue;
    }

    const json = await response.json();
    if (json.errors?.length) {
      throw new Error((label || "AniList") + " GraphQL error: " + json.errors.map(x => x.message).join("; "));
    }
    if (!json.data) throw new Error((label || "AniList") + " returned HTTP 200 without GraphQL data");
    return json;
  }
  throw new Error((label || "AniList") + " failed after retries; no negative cache entry was written: " + (lastError?.message || "unknown error"));
}
async function anilist(variables) {
  const json = await anilistPost({ query, variables }, "AniList catalog");
  const media = json.data?.Page?.media;
  if (!Array.isArray(media)) throw new Error("AniList returned an invalid catalog payload");
  return media;
}

async function kitsuFetch(url) {
  const wait = KITSU_DELAY - (Date.now() - lastKitsuRequest);
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  lastKitsuRequest = Date.now();

  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(url, {
      headers: { Accept: "application/vnd.api+json" },
      signal: AbortSignal.timeout(20000)
    });
    if (response.ok) return response.json();

    const body = await response.text();
    if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 3) {
      throw new Error("Kitsu HTTP " + response.status + " :: " + body.slice(0, 250));
    }
    const retryAfter = Number(response.headers.get("retry-after")) || (2 ** attempt);
    await new Promise(resolve => setTimeout(resolve, Math.min(retryAfter * 1000, 15000)));
  }
  throw new Error("Kitsu request retries exhausted");
}

let lastJikanRequest = 0;
const JIKAN_DELAY = 1100;

async function jikanRequest(url) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = JIKAN_DELAY - (Date.now() - lastJikanRequest);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastJikanRequest = Date.now();
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "Nuvio-AniList-Catalog/0.6.0" },
        signal: AbortSignal.timeout(30000)
      });
      if (response.ok) return response.json();
      const body = await response.text();
      lastError = new Error("Season source HTTP " + response.status + " :: " + body.slice(0, 180));
      if (![408, 429, 500, 502, 503, 504].includes(response.status)) throw lastError;
      const retryAfter = Number(response.headers.get("retry-after")) || (2 ** attempt * 2);
      await new Promise(resolve => setTimeout(resolve, Math.min(retryAfter * 1000, 30000)));
    } catch (error) {
      lastError = error;
      if (attempt === 4) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(2000 * (2 ** attempt), 30000)));
    }
  }
  throw new Error("Season source request failed after retries: " + (lastError?.message || "unknown error"));
}

async function jikanSeason(year, season, continuing) {
  const params = new URLSearchParams();
  if (!continuing) params.set("continuing", "false");
  const suffix = params.toString() ? "?" + params.toString() : "";
  const json = await jikanRequest(
    SEASON_API + "/seasons/" + year + "/" + season.toLowerCase() + suffix
  );
  if (!Array.isArray(json.data)) {
    throw new Error("Season API returned an invalid data payload for " + year + "/" + season);
  }
  return json.data.filter(x =>
    x.type === "TV" && (continuing ? x.continuing === true : x.continuing !== true)
  );
}

async function anilistByMalIds(entries) {
  const unique = [...new Set(entries.map(x => String(x.malId || "")).filter(Boolean))];
  const found = new Map();
  const pending = [];
  const now = Date.now();

  for (const id of unique) {
    const cached = mappingCache.malToAniList[id];
    const ttl = cached?.media ? POSITIVE_CACHE_TTL : NEGATIVE_CACHE_TTL;
    if (cached && now - Number(cached.cachedAt || 0) < ttl) {
      if (cached.media?.id) found.set(id, cached.media);
      continue;
    }
    pending.push(id);
  }

  const cacheHits = unique.length - pending.length;
  console.log("AniList MAL cache:", cacheHits + "/" + unique.length, "hits;", pending.length, "API lookups needed");

  const batchSize = 10;
  async function mapBatch(batch, label) {
    const fields = batch.map((id, index) =>
      "m" + index + ": Media(idMal: " + Number(id) + ", type: ANIME) { id title { romaji english native } description(asHtml: false) coverImage { extraLarge large } bannerImage averageScore seasonYear genres duration }"
    ).join("\n");

    let json;
    try {
      json = await anilistPost({ query: "query { " + fields + " }" }, label);
    } catch (error) {
      if (error.code === "ANILIST_MEDIA_NOT_FOUND" && batch.length > 1) {
        const middle = Math.ceil(batch.length / 2);
        console.warn(label + " contains a confirmed missing MAL mapping; splitting", batch.length, "IDs into", middle, "and", batch.length - middle);
        await mapBatch(batch.slice(0, middle), label + "a");
        await mapBatch(batch.slice(middle), label + "b");
        return;
      }
      if (error.code === "ANILIST_MEDIA_NOT_FOUND" && batch.length === 1) {
        mappingCache.malToAniList[batch[0]] = { cachedAt: Date.now(), notFound: true };
        console.warn("AniList confirmed no anime for MAL ID", batch[0], "- negative result cached");
        return;
      }
      throw error;
    }

    for (let j = 0; j < batch.length; j++) {
      const id = batch[j];
      const media = json.data?.["m" + j];
      if (media?.id) {
        found.set(id, media);
        mappingCache.malToAniList[id] = { cachedAt: Date.now(), media };
      } else {
        mappingCache.malToAniList[id] = { cachedAt: Date.now(), notFound: true };
      }
    }
  }

  for (let i = 0; i < pending.length; i += batchSize) {
    const batch = pending.slice(i, i + batchSize);
    await mapBatch(batch, "AniList MAL mapping batch " + (Math.floor(i / batchSize) + 1));
    await saveMappingCache();
    console.log("AniList MAL API mapping:", Math.min(i + batch.length, pending.length) + "/" + pending.length, "uncached IDs");
  }
  return found;
}

function omitEmpty(value) {
  return JSON.parse(JSON.stringify(value, (k, v) =>
    v === undefined || v === "" ? undefined : v
  ));
}

function catalogItem(m, kitsuId, type = "series") {
  return omitEmpty({
    id: "kitsu:" + kitsuId,
    type,
    name: m.title.english || m.title.romaji || m.title.native || ("AniList " + m.id),
    poster: m.coverImage.extraLarge || m.coverImage.large || undefined,
    posterShape: "poster",
    background: m.bannerImage || undefined,
    description: m.description || undefined,
    releaseInfo: m.seasonYear ? String(m.seasonYear) : undefined,
    genres: m.genres || [],
    runtime: m.duration ? String(m.duration) + " min" : undefined,
    imdbRating: m.averageScore ? (m.averageScore / 10).toFixed(1) : undefined
  });
}

async function findKitsuId(anilistId) {
  const params = new URLSearchParams({
    "filter[externalSite]": "anilist/anime",
    "filter[externalId]": String(anilistId),
    include: "item"
  });
  const json = await kitsuFetch(KITSU_API + "/mappings?" + params.toString());
  const mapping = json.data?.find(x => x.relationships?.item?.data?.type === "anime");
  return mapping?.relationships?.item?.data?.id || null;
}

async function writeJson(file, data) {
  const full = path.join(OUT, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, JSON.stringify(data, null, 2) + "\n");
}

const CACHE_PATH = path.join(OUT, "data", "mapping-cache.json");
const POSITIVE_CACHE_TTL = 180 * 24 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL = 14 * 24 * 60 * 60 * 1000;

async function loadMappingCache() {
  try {
    const parsed = JSON.parse(await fs.readFile(CACHE_PATH, "utf8"));
    if (parsed.version !== 1 || !parsed.malToAniList || !parsed.anilistToKitsu) {
      throw new Error("Unsupported mapping cache structure");
    }
    console.log("Loaded mapping cache:",
      Object.keys(parsed.malToAniList).length, "MAL entries;",
      Object.keys(parsed.anilistToKitsu).length, "Kitsu entries");
    return parsed;
  } catch (error) {
    if (error.code === "ENOENT") {
      console.log("No mapping cache yet; this build will warm it.");
      return { version: 1, updatedAt: null, malToAniList: {}, anilistToKitsu: {} };
    }
    throw new Error("Cannot read mapping cache safely: " + error.message);
  }
}

const mappingCache = await loadMappingCache();

async function saveMappingCache() {
  mappingCache.updatedAt = new Date().toISOString();
  await fs.mkdir(path.dirname(CACHE_PATH), { recursive: true });
  const temp = CACHE_PATH + ".tmp";
  await fs.writeFile(temp, JSON.stringify(mappingCache, null, 2) + String.fromCharCode(10));
  await fs.rename(temp, CACHE_PATH);
}

const seasonalDefinitions = [
  { season: "fall", year: 2026, id: "fall-2026" },
  { season: "summer", year: 2026, id: "summer-2026" },
  { season: "spring", year: 2026, id: "spring-2026" },
  { season: "winter", year: 2026, id: "winter-2026" }
];

const catalogs = {
  "top-rated": await anilist({
    page: 1, perPage: PAGE_SIZE, sort: ["POPULARITY_DESC"],
    minScore: 70, minPopularity: 5000, format: "TV"
  }),
  "top-rated-movies": await anilist({
    page: 1, perPage: PAGE_SIZE, sort: ["POPULARITY_DESC"],
    minScore: 65, minPopularity: 2500, format: "MOVIE"
  })
};
if (!catalogs["top-rated"].length || !catalogs["top-rated-movies"].length) {
  throw new Error("AniList returned an empty Top Rated catalog; refusing to publish");
}

const seasonalMal = {};
for (const item of seasonalDefinitions) {
  const fresh = (await jikanSeason(item.year, item.season, false))
    .sort((a, b) => Number(b.members || 0) - Number(a.members || 0));
  if (!fresh.length) throw new Error("Season source returned an empty seasonal list for " + item.id + "; refusing to publish");
  seasonalMal[item.id] = fresh;
  console.log(item.id + " MAL TV New:", fresh.length);
}

const allSeasonalMal = Object.values(seasonalMal).flat();
const anilistByMal = await anilistByMalIds(allSeasonalMal);

for (const item of seasonalDefinitions) {
  const entries = seasonalMal[item.id];
  catalogs[item.id] = entries.map(x => anilistByMal.get(String(x.malId))).filter(Boolean);
  console.log(item.id, "AniList matches:", catalogs[item.id].length + "/" + entries.length);
  if (entries.length && !catalogs[item.id].length) {
    throw new Error("No AniList matches for MAL seasonal catalog " + item.id + ". Refusing to publish incomplete seasonal list.");
  }
}

const uniqueAniList = new Map();
for (const entries of Object.values(catalogs)) {
  for (const m of entries) uniqueAniList.set(m.id, m);
}

const idByAniList = new Map();
let kitsuCacheHits = 0;
let kitsuLookups = 0;
for (const m of uniqueAniList.values()) {
  const key = String(m.id);
  const cached = mappingCache.anilistToKitsu[key];
  const ttl = cached?.kitsuId ? POSITIVE_CACHE_TTL : NEGATIVE_CACHE_TTL;
  if (cached && Date.now() - Number(cached.cachedAt || 0) < ttl) {
    if (cached.kitsuId) idByAniList.set(m.id, String(cached.kitsuId));
    kitsuCacheHits++;
    continue;
  }

  try {
    const kitsuId = await findKitsuId(m.id);
    mappingCache.anilistToKitsu[key] = kitsuId
      ? { cachedAt: Date.now(), kitsuId: String(kitsuId) }
      : { cachedAt: Date.now(), notFound: true };
    if (kitsuId) idByAniList.set(m.id, String(kitsuId));
    else console.warn("No Kitsu mapping for AniList ID", m.id, "- negative result cached");
  } catch (error) {
    throw new Error("Kitsu mapping lookup failed for AniList ID " + m.id + "; refusing to publish a partial catalog: " + error.message);
  }

  kitsuLookups++;
  if (kitsuLookups % 25 === 0) await saveMappingCache();
}
await saveMappingCache();
console.log("Kitsu mapping cache:", kitsuCacheHits, "hits;", kitsuLookups, "API lookups;");
console.log("Kitsu IDs resolved:", idByAniList.size + "/" + uniqueAniList.size);

let totalBuilt = 0;
for (const [catalogId, entries] of Object.entries(catalogs)) {
  const type = catalogId === "top-rated-movies" ? "movie" : "series";
  const metas = entries
    .filter(m => idByAniList.has(m.id))
    .map(m => catalogItem(m, idByAniList.get(m.id), type));

  if (entries.length > 0 && metas.length === 0) {
    throw new Error("No Kitsu mappings for " + catalogId + ". Refusing to publish an empty catalog.");
  }

  await writeJson("catalog/" + type + "/" + catalogId + ".json", { metas });
  console.log(catalogId + ":", metas.length + "/" + entries.length, "entries");
  totalBuilt += metas.length;
}

if (totalBuilt === 0) {
  throw new Error("No AniList entries could be mapped to Kitsu. Refusing to publish empty catalogs.");
}

console.log(
  "Built catalog-only AniList catalogs with Kitsu IDs:",
  totalBuilt, "total entries;",
  idByAniList.size, "unique Kitsu mappings."
);

// Cache verification run: intentionally no behavior change.
