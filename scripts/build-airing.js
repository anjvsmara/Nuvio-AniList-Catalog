import fs from "node:fs/promises";
import { pathToFileURL } from "node:url";

const FILE = "catalog/series/currently-airing.json";
const CACHE_FILE = "data/airing-cache.json";
const EXCLUDE_FILE = "data/airing-exclude.json";
const ANILIST_API = "https://graphql.anilist.co";
const KITSU_API = "https://kitsu.io/api/edge";
const PAGE_SIZE = 50, MAX_MEDIA_PAGES = 20, BATCH_SIZE = 20, MAX_SCHEDULE_PAGES = 30;
const FULL_LOOKBACK = 365 * 86400, INCREMENTAL_LOOKBACK = 30 * 86400;
const POSITIVE_TTL = 180 * 86400, NEGATIVE_TTL = 14 * 86400;
const ANILIST_DELAY = 2500, KITSU_DELAY = 400;
let lastAniListRequest = 0, lastKitsuRequest = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function getKitsuId(item) {
  const m = String(item?.id || "").match(/^kitsu:(\d+)(?::.*)?$/);
  return m ? m[1] : null;
}
export function getAniListId(item) {
  const m = String(item?.poster || "").match(/b(?:x)?(\d+)-/);
  return m ? Number(m[1]) : null;
}
export function catalogItem(m, kitsuId) {
  const t = m.title || {}, c = m.coverImage || {};
  const value = {
    id: "kitsu:" + kitsuId, type: "series",
    name: t.english || t.romaji || t.native || ("AniList " + m.id),
    poster: c.extraLarge || c.large, posterShape: "poster",
    background: m.bannerImage || undefined, description: m.description || undefined,
    releaseInfo: m.seasonYear ? String(m.seasonYear) : undefined,
    genres: Array.isArray(m.genres) ? m.genres : [],
    runtime: m.duration ? String(m.duration) + " min" : undefined,
    imdbRating: m.averageScore ? (m.averageScore / 10).toFixed(1) : undefined
  };
  return JSON.parse(JSON.stringify(value, (k, v) => v === undefined || v === "" ? undefined : v));
}
export function validateReleasingMedia(media) {
  if (!Array.isArray(media) || !media.length) throw new Error("AniList returned an empty RELEASING TV catalog; refusing to publish");
  const seen = new Set();
  for (const m of media) {
    if (!Number.isInteger(m?.id) || m.id <= 0 || seen.has(m.id)) throw new Error("AniList returned an invalid or duplicate media ID");
    seen.add(m.id);
    if (m.type !== "ANIME" || m.format !== "TV" || m.status !== "RELEASING" || m.isAdult) {
      throw new Error("AniList returned media outside the RELEASING non-adult TV filter: " + m.id);
    }
    if (!m.title || !(m.coverImage?.extraLarge || m.coverImage?.large)) throw new Error("AniList media " + m.id + " lacks title/cover metadata");
  }
  return media;
}
export function validateFinalCatalog(metas, excluded) {
  if (!Array.isArray(metas) || !metas.length) throw new Error("Final Airing Now catalog is empty; refusing to publish");
  const seen = new Set();
  for (const item of metas) {
    const id = getKitsuId(item);
    if (!id) throw new Error("Invalid Kitsu ID in final catalog: " + String(item?.id));
    if (excluded.has(id)) throw new Error("Excluded Kitsu ID leaked into catalog: " + id);
    if (seen.has(id)) throw new Error("Duplicate Kitsu ID in final catalog: " + id);
    seen.add(id);
    if (!item.name || !item.poster) throw new Error("Catalog item lacks name/poster: " + item.id);
  }
  return metas;
}
export function sortByLatestAired(rows, schedules) {
  return rows.map((row, index) => ({ row, index })).sort((a, b) => {
    const at = schedules.get(a.row.aniListId)?.airingAt || 0;
    const bt = schedules.get(b.row.aniListId)?.airingAt || 0;
    return bt - at || a.index - b.index;
  }).map(x => x.row);
}

async function readCache() {
  try {
    const c = JSON.parse(await fs.readFile(CACHE_FILE, "utf8"));
    if (![1, 2].includes(c?.version) || !c.byAniListId || typeof c.byAniListId !== "object") throw new Error("Unsupported Airing cache structure");
    return { version: 2, lastSuccessfulCheckAt: Number(c.lastSuccessfulCheckAt) || 0,
      byAniListId: c.byAniListId, kitsuByAniListId: c.kitsuByAniListId || {} };
  } catch (e) {
    if (e.code !== "ENOENT") throw new Error("Cannot read Airing cache safely: " + e.message);
    return { version: 2, lastSuccessfulCheckAt: 0, byAniListId: {}, kitsuByAniListId: {} };
  }
}
async function readExclusions() {
  const c = JSON.parse(await fs.readFile(EXCLUDE_FILE, "utf8"));
  if (!c || !Array.isArray(c.exclude) || c.exclude.some(x => typeof x !== "string" || !/^\d+$/.test(x))) {
    throw new Error("Invalid Airing exclusion file");
  }
  if (new Set(c.exclude).size !== c.exclude.length) throw new Error("Duplicate Kitsu ID in exclusion file");
  return new Set(c.exclude);
}
async function anilist(query, label) {
  let last;
  for (let attempt = 0; attempt < 6; attempt++) {
    const wait = ANILIST_DELAY - (Date.now() - lastAniListRequest);
    if (wait > 0) await sleep(wait);
    lastAniListRequest = Date.now();
    let response;
    try {
      response = await fetch(ANILIST_API, { method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query }), signal: AbortSignal.timeout(30000) });
    } catch (e) {
      last = e;
      if (attempt === 5) break;
      const delay = Math.min(60000, 4000 * (2 ** attempt));
      console.warn(label, "network retry", attempt + 1, delay, e.message); await sleep(delay); continue;
    }
    const raw = await response.text();
    if (!response.ok) {
      last = new Error(label + " HTTP " + response.status + ": " + raw.slice(0, 250));
      if (![404, 408, 429, 500, 502, 503, 504].includes(response.status)) throw last;
      const retry = Number(response.headers.get("retry-after"));
      const delay = retry > 0 ? Math.min(retry * 1000, 60000) : Math.min(60000, 4000 * (2 ** attempt));
      console.warn(label, "HTTP", response.status, "retry", attempt + 1, delay); if (attempt < 5) await sleep(delay); continue;
    }
    let body;
    try { body = JSON.parse(raw); } catch { throw new Error(label + " returned invalid JSON"); }
    if (body.errors?.length) throw new Error(label + " GraphQL error: " + body.errors.map(x => x.message).join("; "));
    if (!body.data) throw new Error(label + " returned no GraphQL data");
    return body.data;
  }
  throw new Error(label + " failed after retries: " + (last?.message || "unknown error"));
}
async function discoverReleasing() {
  const all = [];
  for (let page = 1; page <= MAX_MEDIA_PAGES; page++) {
    const query = "query { Page(page: " + page + ", perPage: " + PAGE_SIZE + ") { " +
      "pageInfo { hasNextPage } media(type: ANIME, format: TV, status: RELEASING, isAdult: false, sort: POPULARITY_DESC) { " +
      "id type format status isAdult title { romaji english native } description(asHtml: false) " +
      "coverImage { extraLarge large } bannerImage averageScore seasonYear genres duration } } }";
    const result = (await anilist(query, "AniList RELEASING page " + page))?.Page;
    if (!result || !Array.isArray(result.media) || typeof result.pageInfo?.hasNextPage !== "boolean") {
      throw new Error("Invalid AniList RELEASING pagination response at page " + page);
    }
    all.push(...result.media);
    console.log("AniList RELEASING page", page, "items", result.media.length, "total", all.length);
    if (!result.pageInfo.hasNextPage) return validateReleasingMedia(all);
    if (!result.media.length || page === MAX_MEDIA_PAGES) throw new Error("AniList RELEASING pagination incomplete; refusing publish");
  }
  throw new Error("AniList RELEASING pagination ended unexpectedly");
}
async function kitsuFetch(url, label) {
  let last;
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = KITSU_DELAY - (Date.now() - lastKitsuRequest);
    if (wait > 0) await sleep(wait);
    lastKitsuRequest = Date.now();
    let response;
    try {
      response = await fetch(url, { headers: { Accept: "application/vnd.api+json" }, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      last = e; if (attempt === 4) break;
      await sleep(Math.min(30000, 2000 * (2 ** attempt))); continue;
    }
    if (response.ok) {
      let json; try { json = await response.json(); } catch { throw new Error(label + " invalid JSON"); }
      if (!Array.isArray(json?.data)) throw new Error(label + " invalid JSON:API data array");
      return json;
    }
    const raw = await response.text();
    last = new Error(label + " HTTP " + response.status + ": " + raw.slice(0, 200));
    if (![408, 429, 500, 502, 503, 504].includes(response.status)) throw last;
    const retry = Number(response.headers.get("retry-after")) || (2 ** attempt);
    if (attempt < 4) await sleep(Math.min(retry * 1000, 30000));
  }
  throw new Error(label + " failed after retries: " + (last?.message || "unknown error"));
}
async function findKitsuId(id) {
  const params = new URLSearchParams({ "filter[externalSite]": "anilist/anime", "filter[externalId]": String(id), include: "item" });
  const json = await kitsuFetch(KITSU_API + "/mappings?" + params, "Kitsu mapping " + id);
  const mapping = json.data.find(x => x.relationships?.item?.data?.type === "anime");
  const kitsuId = mapping?.relationships?.item?.data?.id;
  return kitsuId && /^\d+$/.test(String(kitsuId)) ? String(kitsuId) : null;
}
async function resolveKitsu(media, cache, now) {
  const found = new Map(); let hits = 0, lookups = 0;
  for (const m of media) {
    const key = String(m.id), c = cache.kitsuByAniListId[key], age = now - Number(c?.cachedAt || 0);
    const ttl = c?.kitsuId ? POSITIVE_TTL : NEGATIVE_TTL;
    if (c && age >= 0 && age < ttl) { if (c.kitsuId) found.set(m.id, String(c.kitsuId)); hits++; continue; }
    const id = await findKitsuId(m.id);
    cache.kitsuByAniListId[key] = id ? { cachedAt: now, kitsuId: id } : { cachedAt: now, notFound: true };
    if (id) found.set(m.id, id); else console.warn("No Kitsu mapping for AniList ID", m.id);
    lookups++;
  }
  console.log("Kitsu cache", hits, "hits;", lookups, "lookups;", found.size + "/" + media.length, "mapped");
  return found;
}
async function latestSchedules(ids, now, cache) {
  const latest = new Map(), batches = [];
  for (let i = 0; i < ids.length; i += BATCH_SIZE) batches.push(ids.slice(i, i + BATCH_SIZE));
  const last = Number(cache.lastSuccessfulCheckAt) || 0;
  const recent = last > 0 && now >= last && now - last < INCREMENTAL_LOOKBACK;
  let read = 0;
  for (let bi = 0; bi < batches.length; bi++) {
    const batch = batches[bi], fresh = batch.filter(id => !cache.byAniListId[id]);
    const lookback = recent && !fresh.length ? INCREMENTAL_LOOKBACK : FULL_LOOKBACK;
    const found = new Set(); let page = 1;
    while (page <= MAX_SCHEDULE_PAGES && found.size < batch.length) {
      const query = "query { Page(page: " + page + ", perPage: 50) { pageInfo { hasNextPage } airingSchedules(" +
        "notYetAired: false airingAt_greater: " + (now - lookback) + " airingAt_lesser: " + now +
        " sort: TIME_DESC mediaId_in: [" + batch.join(",") + "]) { episode airingAt media { id } } } }";
      const result = (await anilist(query, "Airing schedule batch " + (bi + 1) + " page " + page))?.Page;
      if (!result || !Array.isArray(result.airingSchedules) || !result.pageInfo) throw new Error("Invalid AniList airingSchedules response");
      read += result.airingSchedules.length;
      for (const s of result.airingSchedules) {
        const id = s.media?.id;
        if (!batch.includes(id) || !Number.isFinite(s.airingAt) || !Number.isFinite(s.episode) || s.airingAt > now) {
          throw new Error("Invalid/out-of-batch aired schedule returned by AniList");
        }
        const prev = latest.get(id) || cache.byAniListId[id];
        if (!prev || s.airingAt > prev.airingAt) latest.set(id, s);
        found.add(id);
      }
      if (!result.pageInfo.hasNextPage || !result.airingSchedules.length) break;
      if (page === MAX_SCHEDULE_PAGES) throw new Error("Airing schedule pagination incomplete; refusing publish");
      page++;
    }
    for (const id of batch) {
      if (!latest.has(id) && cache.byAniListId[id]) latest.set(id, cache.byAniListId[id]);
      else if (latest.has(id) && cache.byAniListId[id]?.airingAt > latest.get(id).airingAt) latest.set(id, cache.byAniListId[id]);
    }
    console.log("Schedule batch", bi + 1 + "/" + batches.length, found.size + "/" + batch.length, "IDs found");
  }
  return { latest, read };
}
export function validateMappingCoverage(media, kitsu, included) {
  if (!included.length) throw new Error("No eligible Kitsu-mapped RELEASING anime; refusing publish");
  if (media.length >= 10 && kitsu.size < Math.ceil(media.length * 0.5)) {
    throw new Error("Kitsu mapping coverage unexpectedly low (" + kitsu.size + "/" + media.length + "); refusing publish");
  }
}

export async function main() {
  const excluded = await readExclusions(), now = Math.floor(Date.now() / 1000), cache = await readCache();
  console.log("Airing cache", Object.keys(cache.byAniListId).length, "schedule entries;", Object.keys(cache.kitsuByAniListId).length, "mapping entries");
  const media = await discoverReleasing();
  console.log("Discovered RELEASING TV anime:", media.length);
  const kitsu = await resolveKitsu(media, cache, now);
  const unmapped = media.filter(m => !kitsu.has(m.id));
  const included = media.filter(m => kitsu.has(m.id) && !excluded.has(kitsu.get(m.id)));
  const excludedItems = media.filter(m => kitsu.has(m.id) && excluded.has(kitsu.get(m.id)));
  validateMappingCoverage(media, kitsu, included);
  const scheduleResult = await latestSchedules(included.map(m => m.id), now, cache);
  const rows = included.map(m => ({ aniListId: m.id, item: catalogItem(m, kitsu.get(m.id)) }));
  const sorted = sortByLatestAired(rows, scheduleResult.latest).map(x => x.item);
  validateFinalCatalog(sorted, excluded);
  const nextCache = { version: 2, lastSuccessfulCheckAt: now, byAniListId: {}, kitsuByAniListId: cache.kitsuByAniListId };
  for (const m of included) {
    const s = scheduleResult.latest.get(m.id);
    if (s && Number.isFinite(s.airingAt) && Number.isFinite(s.episode)) nextCache.byAniListId[m.id] = { episode: s.episode, airingAt: s.airingAt };
  }
  const outputTemp = FILE + ".tmp", cacheTemp = CACHE_FILE + ".tmp";
  await fs.mkdir("catalog/series", { recursive: true }); await fs.mkdir("data", { recursive: true });
  await fs.writeFile(outputTemp, JSON.stringify({ metas: sorted }, null, 2) + "\n");
  await fs.writeFile(cacheTemp, JSON.stringify(nextCache, null, 2) + "\n");
  await fs.rename(outputTemp, FILE); await fs.rename(cacheTemp, CACHE_FILE);
  const noSchedule = included.filter(m => !scheduleResult.latest.has(m.id));
  console.log(JSON.stringify({
    discoveredReleasing: media.length, mappedToKitsu: kitsu.size, unmappedCount: unmapped.length,
    unmappedTitles: unmapped.map(m => m.title.english || m.title.romaji || String(m.id)),
    excludedCount: excludedItems.length, excludedKitsuIds: [...excluded],
    outputCount: sorted.length, uniqueKitsuIds: new Set(sorted.map(getKitsuId)).size,
    schedulesMatched: scheduleResult.latest.size, schedulesMissing: noSchedule.length,
    missingScheduleTitles: noSchedule.map(m => m.title.english || m.title.romaji || String(m.id)),
    apiSchedulesRead: scheduleResult.read, cacheEntriesWritten: Object.keys(nextCache.byAniListId).length,
    firstTen: sorted.slice(0, 10).map(item => ({
      name: item.name, latestEpisode: scheduleResult.latest.get(getAniListId(item))?.episode ?? null,
      latestAiredAt: scheduleResult.latest.get(getAniListId(item))?.airingAt
        ? new Date(scheduleResult.latest.get(getAniListId(item)).airingAt * 1000).toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }) : null
    }))
  }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
