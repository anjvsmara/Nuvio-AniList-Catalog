import fs from "node:fs/promises";

const FILE = "catalog/series/currently-airing.json";
const API = "https://graphql.anilist.co";
const PAGE_SIZE = 50;
const BATCH_SIZE = 20;
const MAX_PAGES_PER_BATCH = 30;
const LOOKBACK_SECONDS = 365 * 24 * 60 * 60;
const REQUEST_DELAY_MS = 2100;
let lastRequestAt = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function anilist(query, label) {
  const wait = REQUEST_DELAY_MS - (Date.now() - lastRequestAt);
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();

  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const response = await fetch(API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(30000)
      });
      const bodyText = await response.text();
      let body;
      try { body = JSON.parse(bodyText); }
      catch { throw new Error("AniList returned invalid JSON: " + bodyText.slice(0, 200)); }

      if (response.ok && !body.errors?.length) return body.data;
      const message = body.errors?.map(x => x.message).join("; ") || bodyText.slice(0, 200);
      lastError = new Error((label || "AniList") + " HTTP " + response.status + ": " + message);
      if (![408, 429, 500, 502, 503, 504].includes(response.status)) throw lastError;
    } catch (error) {
      lastError = error;
      if (attempt === 5 || !/HTTP (408|429|5\d\d)|fetch failed|timeout/i.test(error.message)) throw error;
    }
    const backoff = Math.min(60000, 4000 * (2 ** attempt));
    console.warn((label || "AniList") + " retry", attempt + 1, "in", backoff, "ms:", lastError.message);
    await sleep(backoff);
  }
  throw lastError || new Error("AniList request failed");
}

function getAniListId(item) {
  const match = String(item.poster || "").match(/b(?:x)?(\d+)-/);
  return match ? Number(match[1]) : null;
}

async function latestAiredSchedules(ids, now) {
  const latestById = new Map();
  const batches = [];
  for (let i = 0; i < ids.length; i += BATCH_SIZE) batches.push(ids.slice(i, i + BATCH_SIZE));

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    let page = 1;
    const found = new Set();

    while (page <= MAX_PAGES_PER_BATCH && found.size < batch.length) {
      const query = `query {
        Page(page: ${page}, perPage: ${PAGE_SIZE}) {
          pageInfo { hasNextPage }
          airingSchedules(
            notYetAired: false
            airingAt_greater: ${now - LOOKBACK_SECONDS}
            airingAt_lesser: ${now}
            sort: TIME_DESC
            mediaId_in: [${batch.join(",")}]
          ) {
            episode
            airingAt
            media { id }
          }
        }
      }`;
      const data = await anilist(query, "Airing Now batch " + (batchIndex + 1) + " page " + page);
      const result = data?.Page;
      if (!result || !Array.isArray(result.airingSchedules)) {
        throw new Error("AniList returned an invalid airingSchedules response");
      }

      for (const schedule of result.airingSchedules) {
        const id = schedule.media?.id;
        if (id && !latestById.has(id)) {
          // TIME_DESC means the first schedule seen for each title is its latest aired episode.
          latestById.set(id, schedule);
          found.add(id);
        }
      }

      if (!result.pageInfo?.hasNextPage || result.airingSchedules.length === 0) break;
      page++;
    }

    console.log("Airing schedules batch", batchIndex + 1 + "/" + batches.length + ":", found.size + "/" + batch.length, "titles matched");
  }

  return latestById;
}

async function main() {
  const source = JSON.parse(await fs.readFile(FILE, "utf8"));
  if (!Array.isArray(source.metas)) throw new Error("Airing Now catalog has no metas array");

  const rows = source.metas.map((item, index) => ({
    item,
    index,
    anilistId: getAniListId(item)
  }));
  const ids = [...new Set(rows.map(x => x.anilistId).filter(Boolean))];
  if (!ids.length) throw new Error("Could not extract AniList IDs from Airing Now poster URLs");

  const now = Math.floor(Date.now() / 1000);
  const schedules = await latestAiredSchedules(ids, now);
  const sorted = rows.slice().sort((a, b) => {
    const aTime = schedules.get(a.anilistId)?.airingAt || 0;
    const bTime = schedules.get(b.anilistId)?.airingAt || 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.index - b.index;
  });

  const output = {
    ...source,
    metas: sorted.map(x => x.item)
  };

  if (output.metas.length !== source.metas.length) {
    throw new Error("Airing Now sort changed the catalog item count; refusing to write");
  }

  await fs.writeFile(FILE, JSON.stringify(output, null, 2) + "\n");
  const missing = rows.filter(x => !schedules.has(x.anilistId)).map(x => x.item.name);
  console.log(JSON.stringify({
    sourceCount: source.metas.length,
    outputCount: output.metas.length,
    uniqueAniListIds: ids.length,
    schedulesMatched: schedules.size,
    schedulesMissing: ids.length - schedules.size,
    missingTitles: missing,
    firstTen: sorted.slice(0, 10).map(x => ({
      name: x.item.name,
      latestEpisode: schedules.get(x.anilistId)?.episode ?? null,
      latestAiredAt: schedules.get(x.anilistId)?.airingAt
        ? new Date(schedules.get(x.anilistId).airingAt * 1000).toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" })
        : null
    }))
  }, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
