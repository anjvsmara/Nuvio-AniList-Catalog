# ✨ AniList Anime Catalog for Nuvio

<p align="center">
  <strong>Dynamic anime discovery, powered by AniList and delivered through Cloudflare Workers.</strong>
  <br />
  A lightweight, catalog-only addon for <a href="https://github.com/anjvsmara/Nuvio-AniList-Catalog">Nuvio</a>.
</p>

<p align="center">
  <img alt="Catalog version" src="https://img.shields.io/badge/catalog-v0.7.1-7c3aed?style=for-the-badge" />
  <img alt="Data source" src="https://img.shields.io/badge/data-AniList%20%2B%20Kitsu-2563eb?style=for-the-badge" />
  <img alt="Delivery" src="https://img.shields.io/badge/delivery-Cloudflare%20Workers-f97316?style=for-the-badge" />
  <img alt="License" src="https://img.shields.io/badge/status-personal%20project-64748b?style=for-the-badge" />
</p>

---

## 🎬 What is this?

AniList Anime Catalog adds curated anime discovery lists to Nuvio. AniList is used to discover, score, and schedule titles; Kitsu IDs are used in catalog entries so compatible Nuvio metadata addons can resolve them.

**This project provides catalogs only.** It does not provide metadata, episode listings, or video streams. Those are handled by your separately configured Nuvio metadata addons and stream providers.

## 📚 Catalog lineup

The manifest exposes these catalogs in this order:

| # | Catalog | Content |
|---:|---|---|
| 1 | **Airing Now** | Currently releasing TV anime, dynamically refreshed and ordered by the latest episode that has actually aired |
| 2 | **Fall 2026** | Seasonal TV anime |
| 3 | **Summer 2026** | Seasonal TV anime |
| 4 | **Spring 2026** | Seasonal TV anime |
| 5 | **Winter 2026** | Seasonal TV anime |
| 6 | **Top Rated (Series)** | Highly rated TV anime, ranked by popularity |
| 7 | **Top Rated (Movies)** | Highly rated anime movies, ranked by popularity |

Seasonal catalogs use the Jikan Edge mirror as a source and are mapped through AniList before Kitsu IDs are assigned. Continuing TV shows are intentionally excluded from seasonal lists.

## ⚡ Airing Now: dynamic by design

Airing Now is built from AniList's paginated list of **non-adult TV anime with status `RELEASING`**.

- Discovers the currently releasing titles automatically.
- Resolves AniList IDs to Kitsu IDs for Nuvio compatibility.
- Removes titles that are no longer returned as `RELEASING` on the next successful build.
- Sorts by the most recent episode whose scheduled airing time has passed; future episodes are not used for ranking.
- Uses a manual exclusion list for long-running titles that should not appear in this catalog.
- Keeps schedule history and mapping data in `data/airing-cache.json`.
- Validates API responses, pagination, mapping coverage, duplicate IDs, and output before publishing. A failed or incomplete build must not publish a partial catalog.

### Manual exclusions

The following Kitsu IDs are intentionally excluded:

| Title | Kitsu ID |
|---|---:|
| Detective Conan | `210` |
| Doraemon | `5443` |
| Crayon Shin-chan | `856` |
| Chibi Maruko-chan | `4445` |
| Ninjala the Animation | `45575` |
| Sore Ike! Anpanman | `1766` |
| Nintama Rantarou | `1078` |
| Sirotan | `51013` |
| Sazae-san | `2182` |
| BEYBLADE X | `47546` |

Edit `data/airing-exclude.json` to maintain this list.

## 🔄 Automation & refresh schedule

GitHub Actions builds the catalog files and commits only the outputs/cache owned by each workflow.

| Workflow | Schedule (WIB) | Responsibility |
|---|---|---|
| **Update Airing Now catalog** | Every 3 hours: 01:00, 04:00, 07:00, 10:00, 13:00, 16:00, 19:00, 22:00 | Rebuilds Airing Now and updates its schedule/mapping cache |
| **Airing Now watchdog** | Every 15 minutes (00, 15, 30, 45) | Checks the latest successful Airing Now run; dispatches a recovery run on `main` if no success has occurred for 3 hours |
| **Update Seasonal and Top Rated catalogs** | Sunday, 05:00 | Rebuilds the four seasonal catalogs and both Top Rated catalogs |
| **Validate catalog Worker and project tests** | On relevant pushes or manual dispatch | Runs tests and validates the Worker/Wrangler configuration without deploying |

> **Scheduling note:** GitHub scheduled workflows are best-effort and may be delayed. Cloudflare Cron provides an external watchdog scheduler; it dispatches the GitHub Actions build when needed, while the native GitHub schedule remains enabled. A watchdog check does not rebuild the catalog when the latest successful run is still within the 3-hour freshness window.

### Safe publishing

- Airing Now publishes only `catalog/series/currently-airing.json` and `data/airing-cache.json`.
- The weekly builder publishes only the four seasonal files, `catalog/series/top-rated.json`, `catalog/movie/top-rated-movies.json`, and `data/mapping-cache.json`.
- Both build workflows share a branch-specific concurrency group to avoid competing commits.
- If generated files have not changed, no catalog commit is created.

## 🧠 Mapping and cache data

| File | Purpose |
|---|---|
| `data/airing-cache.json` | Airing Now schedule history and AniList-to-Kitsu mapping cache |
| `data/mapping-cache.json` | Mapping cache used by the seasonal and Top Rated builder |
| `data/airing-exclude.json` | Explicit Kitsu IDs excluded from Airing Now |

Successful mappings are cached for 180 days; confirmed missing mappings are cached for 14 days. Transient API failures are treated as errors, not as confirmed missing mappings.

## ☁️ Cloudflare Worker delivery

The `catalogs` Worker serves the manifest and catalog JSON from this repository. **It does not build or modify catalog data.**

| Setting | Production | Preview |
|---|---|---|
| Source branch | `main` | `testing` |
| Manifest | [Open manifest](https://catalogs.anjvsmara.workers.dev/manifest.json) | [Preview manifest](https://raw.githubusercontent.com/anjvsmara/Nuvio-AniList-Catalog/testing/manifest.json) |

**Production endpoints**
- Manifest: [`/manifest.json`](https://catalogs.anjvsmara.workers.dev/manifest.json)
- Airing Now: [`/catalog/series/currently-airing.json`](https://catalogs.anjvsmara.workers.dev/catalog/series/currently-airing.json)

The Worker exposes only `manifest.json` and paths under `catalog/series/` or `catalog/movie/`. Internal cache and source data files are not public routes. It rejects failed upstream responses and invalid JSON rather than caching them.

### Cache behavior

- Manifest HTTP/edge cache: 60 seconds.
- Catalog internal Worker cache: 10 minutes.
- Catalog responses instruct clients to revalidate rather than relying on a long-lived browser cache.
- Nuvio may maintain its own local cache, separate from the Worker cache. If an updated catalog does not appear in the app, refresh the addon/catalog or clear the relevant Nuvio cache.

## 🧰 Project structure

```text
.
├── .github/workflows/   # Build, watchdog, and validation automation
├── catalog/             # Generated catalog JSON served to Nuvio
│   ├── movie/
│   └── series/
├── data/                # Persistent mapping, schedule, and exclusion data
├── scripts/             # Catalog generation scripts
├── tests/               # Automated tests
├── worker/              # Cloudflare Worker request handler
├── manifest.json        # Nuvio addon manifest
├── package.json         # Node scripts and Wrangler dependency
└── wrangler.toml        # Cloudflare Worker configuration
```

Generated catalog files and cache JSON are intentional repository data, not disposable build leftovers.

## 🧪 Development & validation

Requirements: Node.js 22 and npm.

```bash
npm install
npm test
npm run worker:check
```

Useful commands:

| Command | Purpose |
|---|---|
| `npm test` | Run the project test suite |
| `npm run worker:check` | Check Worker JavaScript syntax and run tests |
| `npm run build` | Rebuild seasonal and Top Rated catalogs |
| `npm run preview` | Start Wrangler preview |
| `npm run deploy` | Deploy the Worker |

The GitHub Worker validation workflow also runs `npx wrangler deploy --dry-run`. It validates the deployment bundle but does not deploy it.

## 📲 Install in Nuvio

Use the production manifest URL:

```text
https://catalogs.anjvsmara.workers.dev/manifest.json
```

After adding the addon, Nuvio should display the seven catalogs listed above. Metadata resolution and playback require separately configured addons/providers.

---

<p align="center">
  <strong>Built for anime discovery in Nuvio.</strong><br />
  <sub>Catalog data • Automated builds • Cloudflare delivery</sub>
</p>
