# Nuvio AniList Catalog

Catalog-only Nuvio addon for anime discovery. AniList selects and sorts anime; Kitsu mappings provide compatible `kitsu:` IDs.

## Catalog order

1. **Airing Now** — currently releasing TV anime, score above 65 and popularity above 20,000.
2. **Fall 2026** — new seasonal TV anime.
3. **Summer 2026** — new seasonal TV anime.
4. **Spring 2026** — new seasonal TV anime.
5. **Winter 2025** — new seasonal TV anime.
6. **Top Rated (Series)** — TV anime, score above 80 and popularity above 20,000.
7. **Top Rated (Movies)** — anime movies, score above 80 and popularity above 10,000.

Seasonal lists use the Jikan Edge mirror and are mapped through AniList before Kitsu IDs are assigned. Continuing TV shows are intentionally excluded.

This addon exposes catalog resources only; it does not provide metadata or episodes. Nuvio's configured metadata addons must resolve the `kitsu:` IDs. Playback depends on a separate stream provider.

GitHub Actions rebuilds the catalogs every six hours and after pushes to `main`.

## Install

`https://raw.githubusercontent.com/anjvsmara/Nuvio-AniList-Catalog/main/manifest.json`

## Notes

- Anime without an AniList-to-Kitsu mapping are skipped.
- If mappings fail entirely, the build fails rather than publishing empty catalogs.
