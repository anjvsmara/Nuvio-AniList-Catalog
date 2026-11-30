# Nuvio AniList Catalog

Catalog-only Nuvio addon for anime discovery. AniList selects and sorts anime; Kitsu mappings provide compatible kitsu: IDs.

## Catalog order

1. **Airing Now** — dynamically discovers non-adult TV anime with AniList status RELEASING, resolves Kitsu IDs, removes titles that are no longer releasing, applies the manual exclusion list, and sorts by each title's latest episode that has actually aired.
2. **Fall 2026** — new seasonal TV anime, ordered by MAL members/popularity.
3. **Summer 2026** — new seasonal TV anime, ordered by MAL members/popularity.
4. **Spring 2026** — new seasonal TV anime, ordered by MAL members/popularity.
5. **Winter 2026** — new seasonal TV anime, ordered by MAL members/popularity.
6. **Top Rated (Series)** — TV anime, score above 70 and popularity above 5,000; ordered by popularity.
7. **Top Rated (Movies)** — anime movies, score above 65 and popularity above 2,500; ordered by popularity.

Seasonal lists use the Jikan Edge mirror and are mapped through AniList before Kitsu IDs are assigned. Continuing TV shows are intentionally excluded from seasonal lists.

This addon exposes catalog resources only; it does not provide metadata or episodes. Nuvio's configured metadata addons must resolve kitsu: IDs. Playback depends on a separate stream provider.

## Airing Now behavior

- AniList is queried every 6 hours for the complete paginated list of non-adult TV anime with status RELEASING.
- Every discovered AniList ID is resolved to a Kitsu ID. Successful mappings are cached for 180 days; confirmed missing mappings are cached for 14 days.
- Titles no longer returned as RELEASING automatically leave Airing Now on the next successful run.
- The manual exclusion list in data/airing-exclude.json removes Conan (210), Doraemon (5443), Crayon Shin-chan (856), Chibi Maruko-chan (4445), Ninjala the Animation (45575), Sore Ike! Anpanman (1766), Nintama Rantarou (1078), and Sirotan (51013).
- The latest actually-aired episode is used for sorting. Future episodes are never used. Titles without a schedule in the 365-day lookup window remain at the bottom in AniList popularity order.
- data/airing-cache.json stores schedule history and AniList-to-Kitsu mappings. Existing version-1 schedule cache is migrated in memory to version 2.
- API/network errors, invalid JSON/GraphQL payloads, incomplete pagination, unexpectedly low Kitsu mapping coverage, duplicate IDs, or empty results stop the build. The workflow does not commit a partial catalog or advance the successful-check checkpoint.
- Unit tests validate ID parsing, metadata conversion, source filtering, exclusions, duplicate protection, and stable schedule sorting.

## Cloudflare Worker delivery

The `catalogs` Worker serves only `manifest.json` and catalog JSON files from this repository. It does not modify or rebuild catalog data.

- Production Worker reads the `main` branch.
- Worker Preview reads the `testing` branch.
- Manifest responses use a 60-second HTTP/edge cache; catalog JSON responses use a six-hour cache (`max-age=21600`).
- Only the manifest and paths under `catalog/series/` or `catalog/movie/` are exposed. Cache and source data files are not public routes.
- The Worker returns an error rather than caching an invalid JSON response or a failed upstream request.
- The Cloudflare build check is `npm run worker:check`; do not use `npm run build` as the Worker build command because that command rebuilds the full static catalogs and calls the external anime APIs.

The Nuvio install URL after production deployment will be `https://catalogs.anjvsmara.workers.dev/manifest.json`. The Preview URL is separate and must be used only for testing.

## Update schedule

- **Airing Now:** dynamically discovers and refreshes the complete RELEASING list every 6 hours (04:00, 10:00, 16:00, 22:00 WIB) on `main`; the `testing` branch can be refreshed by push or manual dispatch. It publishes only catalog/series/currently-airing.json and data/airing-cache.json.
- **Seasonal + Top Rated:** weekly, Sunday at 05:00 WIB. Its workflow rebuilds and publishes only the six seasonal and Top Rated catalog files.
- The Airing Now workflow supports manual dispatch on the testing branch. Scheduled runs remain on the repository's default branch (main).

Both workflows share one publish concurrency group, so their commits cannot race each other. Each workflow stages only its own catalog/cache files.

## Install

Existing GitHub Raw URL: https://raw.githubusercontent.com/anjvsmara/Nuvio-AniList-Catalog/main/manifest.json

## Mapping cache

The weekly builder stores MAL-to-AniList media matches and AniList-to-Kitsu IDs in data/mapping-cache.json. Existing successful matches are reused between builds; new IDs are looked up and added automatically. Positive entries are refreshed after 180 days, while negative results expire after 14 days. Only confirmed missing mappings are cached as negative. Transient API failures stop the build rather than publishing partial catalogs.
