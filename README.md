# Nuvio AniList Catalog

Catalog-only Nuvio addon for anime discovery. AniList selects and sorts anime; Kitsu mappings provide compatible `kitsu:` IDs.

## Catalog order

1. **Airing Now** — currently releasing TV anime; all existing titles are retained and sorted by the timestamp of each title's latest aired episode.
2. **Fall 2026** — new seasonal TV anime, ordered by MAL members/popularity.
3. **Summer 2026** — new seasonal TV anime, ordered by MAL members/popularity.
4. **Spring 2026** — new seasonal TV anime, ordered by MAL members/popularity.
5. **Winter 2026** — new seasonal TV anime, ordered by MAL members/popularity.
6. **Top Rated (Series)** — TV anime, score above 70 and popularity above 5,000; ordered by popularity.
7. **Top Rated (Movies)** — anime movies, score above 65 and popularity above 2,500; ordered by popularity.

Seasonal lists use the Jikan Edge mirror and are mapped through AniList before Kitsu IDs are assigned. Continuing TV shows are intentionally excluded.

This addon exposes catalog resources only; it does not provide metadata or episodes. Nuvio's configured metadata addons must resolve the `kitsu:` IDs. Playback depends on a separate stream provider.

## Update schedule

- **Airing Now:** every 6 hours (04:00, 10:00, 16:00, 22:00 WIB). Its workflow only sorts and publishes `catalog/series/currently-airing.json`; it does not rebuild the other catalogs.
- **Seasonal + Top Rated:** weekly, Sunday at 05:00 WIB. Its workflow rebuilds and publishes only the six seasonal and Top Rated catalog files.

Both workflows share one publish concurrency group, so their commits cannot race each other. Each workflow still publishes only its own catalog files.

## Install

`https://raw.githubusercontent.com/anjvsmara/Nuvio-AniList-Catalog/main/manifest.json`

## Notes

- Anime without an AniList-to-Kitsu mapping are skipped in the weekly catalogs.
- If mappings fail entirely, the weekly build fails rather than publishing empty catalogs.
- Airing Now titles without a matching aired schedule in the latest 365 days remain in the catalog at the bottom, preserving their original relative order.


### Airing Now schedule cache

- Airing Now keeps a separate `data/airing-cache.json` containing the latest known aired episode per AniList ID. On the first run or after a long gap it checks up to 365 days; on regular runs within 30 days it checks only the recent 30-day window and merges newer schedules with the cached latest episode. This keeps the six-hour ordering fresh while avoiding repeated scans of old schedule history. Temporary API failures stop the build and do not advance the cache checkpoint.

### Mapping cache

The weekly builder stores MAL-to-AniList media matches and AniList-to-Kitsu IDs in
`data/mapping-cache.json`. Existing successful matches are reused between builds;
new IDs are looked up and added automatically. Positive entries are refreshed after
180 days, while negative results expire after 14 days. Only a confirmed structured AniList GraphQL 404 for a missing `Media` result, or a successful HTTP 200 response with a null alias, is cached as a negative mapping. Unstructured HTTP 404 responses and other API failures are retried and fail the build if unresolved; they are never cached as missing mappings. Kitsu lookup failures also stop the build rather than publishing partial catalogs. The first build warms the cache; subsequent weekly builds should require
far fewer AniList and Kitsu mapping requests.
