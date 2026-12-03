import test from "node:test";
import assert from "node:assert/strict";
import {
  getKitsuId, getAniListId, catalogItem, validateReleasingMedia,
  validateFinalCatalog, sortByLatestAired, validateMappingCoverage
} from "../scripts/build-airing.js";

test("parses Kitsu IDs including optional season suffixes", () => {
  assert.equal(getKitsuId({ id: "kitsu:210" }), "210");
  assert.equal(getKitsuId({ id: "kitsu:5443:-1" }), "5443");
  assert.equal(getKitsuId({ id: "tmdb:210" }), null);
  assert.equal(getKitsuId({ id: "" }), null);
});

test("extracts AniList IDs from cover URLs", () => {
  assert.equal(getAniListId({ poster: "https://s4.anilist.co/file/anime/cover/bx12345-Abc.jpg" }), 12345);
  assert.equal(getAniListId({ poster: "https://s4.anilist.co/file/anime/cover/b123-Abc.jpg" }), 123);
  assert.equal(getAniListId({ poster: "https://example.com/poster.jpg" }), null);
});

test("builds Nuvio-compatible catalog metadata", () => {
  const item = catalogItem({
    id: 123, title: { english: "Example", romaji: "Rei" },
    coverImage: { extraLarge: "https://img.example/poster.jpg" },
    bannerImage: null, description: "Description", seasonYear: 2026,
    genres: ["Action"], duration: 24, averageScore: 85
  }, "987");
  assert.equal(item.id, "kitsu:987");
  assert.equal(item.type, "series");
  assert.equal(item.name, "Example");
  assert.equal(item.imdbRating, "8.5");
  assert.equal(item.runtime, "24 min");
  assert.equal("background" in item, false);
});

test("rejects empty, duplicate, malformed, unsupported format and non-releasing AniList data", () => {
  assert.throws(() => validateReleasingMedia([]), /empty RELEASING/);
  const valid = { id: 1, type: "ANIME", format: "TV", status: "RELEASING", isAdult: false,
    title: { romaji: "A" }, coverImage: { large: "https://img.example/a.jpg" } };
  assert.equal(validateReleasingMedia([valid]).length, 1);
  assert.throws(() => validateReleasingMedia([valid, valid]), /duplicate/);
  assert.throws(() => validateReleasingMedia([{ ...valid, format: "ONA" }]), /outside/);
  assert.throws(() => validateReleasingMedia([{ ...valid, format: "MOVIE" }]), /outside/);
  assert.throws(() => validateReleasingMedia([{ ...valid, status: "FINISHED" }]), /outside/);
  assert.throws(() => validateReleasingMedia([{ ...valid, isAdult: true }]), /outside/);
  assert.throws(() => validateReleasingMedia([{ ...valid, coverImage: {} }]), /cover/);
});

test("rejects duplicate, excluded and malformed Kitsu IDs in final catalog", () => {
  const one = { id: "kitsu:10", name: "A", poster: "https://img.example/a.jpg" };
  assert.equal(validateFinalCatalog([one], new Set()).length, 1);
  assert.throws(() => validateFinalCatalog([one, one], new Set()), /Duplicate/);
  assert.throws(() => validateFinalCatalog([one], new Set(["10"])), /Excluded/);
  assert.throws(() => validateFinalCatalog([{ ...one, id: "tmdb:10" }], new Set()), /Invalid Kitsu/);
});

test("sorts by latest aired timestamp and keeps original order for ties/missing schedules", () => {
  const rows = [
    { aniListId: 1, item: { id: "kitsu:1" } },
    { aniListId: 2, item: { id: "kitsu:2" } },
    { aniListId: 3, item: { id: "kitsu:3" } },
    { aniListId: 4, item: { id: "kitsu:4" } }
  ];
  const schedules = new Map([
    [1, { airingAt: 100, episode: 4 }],
    [2, { airingAt: 300, episode: 2 }],
    [3, { airingAt: 300, episode: 9 }]
  ]);
  const sorted = sortByLatestAired(rows, schedules);
  assert.deepEqual(sorted.map(x => x.aniListId), [2, 3, 1, 4]);
});

test("mapping coverage counts mapped exclusions but still rejects low coverage and empty output", () => {
  const media = Array.from({ length: 10 }, (_, i) => ({ id: i + 1 }));
  const kitsu = new Map(media.map(m => [m.id, String(m.id)]));
  const excluded = new Set(["1", "2", "3", "4", "5", "6"]);
  const included = media.filter(m => kitsu.has(m.id) && !excluded.has(kitsu.get(m.id)));
  assert.equal(included.length, 4);
  assert.doesNotThrow(() => validateMappingCoverage(media, kitsu, included));
  const partial = new Map(media.slice(0, 4).map(m => [m.id, String(m.id)]));
  assert.throws(() => validateMappingCoverage(media, partial, media.slice(0, 4)), /4\/10/);
  assert.throws(() => validateMappingCoverage(media, kitsu, []), /No eligible/);
  const boundary = new Map(media.slice(0, 5).map(m => [m.id, String(m.id)]));
  assert.doesNotThrow(() => validateMappingCoverage(media, boundary, media.slice(0, 5)));
});
