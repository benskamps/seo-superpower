# Changelog

All notable changes to **seo-superpower** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versioning convention (see [DEVELOPING.md](DEVELOPING.md#releasing)): bugfixes and
small additions ship as patch releases (`0.3.x`); new skills ship as minor releases
(`0.x.0`). The canonical version lives in
[`.claude-plugin/plugin.json`](.claude-plugin/plugin.json).

## [Unreleased]

### Added

- **Site-Wide Sitemap & Internal Link Crawler** (`scripts/site-crawl.js`) + `/seo crawl <url>` — Pass B companion to `baseline-check.js`. Recursively discovers URLs from `robots.txt` / `sitemap.xml` / `<sitemapindex>`, respects `robots.txt` groups (reusing `baseline-check.js`), tracks redirects manually, and audits every page for broken/redirecting sitemap URLs, sitemap+`noindex` / `robots.txt` conflicts, non-HTML resources in `sitemap.xml`, duplicate `<title>` and `<meta name="description">`, canonical hygiene, JS-only client shells, per-page JSON-LD validation (reusing `schema-check.js`), `dateModified` GEO freshness coverage, broken internal links, and orphan pages (0 inbound internal links). Outputs terminal, `--markdown`, and `--json`; 8 hermetic offline unit tests (`test/site-crawl.test.js`).
- **site-crawl: off-sitemap link probing** (`--max-link-probes`, default 100) — internal links to URLs outside the sitemap are now fetched (robots.txt honored, exactly as linked). New findings: `broken_internal_link` for targets the sitemap never listed, `internal_link_redirect`, `internal_link_non_canonical` (link to a duplicate whose canonical is a sitemap page), and `not_in_sitemap` (indexable pages the sitemap forgot). Links through a redirect or alias credit the final page in the orphan graph.
- **site-crawl: sitemap `<lastmod>` audit** — `missing_lastmod`, `invalid_lastmod` (not W3C Datetime), `future_lastmod`, `stale_lastmod` (older than the page's JSON-LD `dateModified`), `uniform_lastmod` (≥90% of ≥10 entries share one value), plus `lastmodCoveragePct`. Partially failed sitemaps now surface as `sitemap_fetch_error` instead of being dropped silently.
- **site-crawl: `--baseline <report.json>` and `--fail-on critical|warning|regression|never`** — diff a crawl against an earlier `--json` report to see which findings were fixed, which are new, and which persist; `regression` fails CI only on new findings. Items are matched by URL, not by their volatile `(N chars)` / `(HTTP 404)` annotation. 11 new hermetic tests; a 10-mutant check confirms each new rule turns a test red.
- **`ProfilePage` & `SoftwareApplication` schema validation** (`scripts/schema-check.js`, `scripts/schema-quick.py`) — Added Google Rich Result required/recommended checks for `ProfilePage` (`mainEntity`, `dateCreated`, `dateModified`) and `SoftwareApplication` (`name`, `offers`/`aggregateRating`, `applicationCategory`, `operatingSystem`).

### Fixed

- **site-crawl only requests the site it was given** — page URLs, child sitemaps, `robots.txt` `Sitemap:` lines and robots/sitemap redirects on another host or port used to be fetched, so a sitemap could point the crawler at an internal address. They are now reported (`sitemap_offsite_url`, `sitemap_fetch_error`) and never requested. A sitemap on another host still works when named with `--sitemap`.
- **site-crawl hardening: false alarms on unfamiliar sites** — found by crawling astro.build, www.gov.uk, nodejs.org, developer.mozilla.org and docs.github.com (25 pages each) and by a Codex review; each fix has a test that was seen red first.
  - The whole sitemap is now read (bounded at 50,000 URLs / 50 files), not just the first `--max-pages` URLs. Before, any linked page listed past the crawl budget was reported `not_in_sitemap` (30 of 30 probes on gov.uk and MDN). When the read is cut short, `not_in_sitemap` is skipped and the report says so.
  - `orphan_page` only runs on a full crawl. On a partial crawl the uncrawled pages may link the page, so it was flagging most of the sample (21 of 25 on gov.uk and nodejs.org); the report now shows `skipped (partial crawl: N of M sitemap URLs)`.
  - `not_in_sitemap` ignores links that redirect off-site (astro.build `/chat/` to Discord) and query-string views (`?search=&categories[]=…`), and lists a page once when two links redirect to it.
  - Article/BlogPosting/NewsArticle `headline` is recommended, not required ([Google's Article docs](https://developers.google.com/search/docs/appearance/structured-data/article) list no required properties). gov.uk's NewsArticles use `name` and were raising 21 critical `schema_error`s. Same change in `schema-quick.py`.
  - A body that stalls after the headers now times out (the deadline used to be cleared before the body was read, so it could hang forever); bodies are streamed with a 52 MB cap, and binary sitemap entries (PDF, images) are classified from `content-type` without being downloaded.
  - A redirect loop and a failed body read now count as broken (status 0) instead of passing; an empty 200 HTML page is analyzed (missing title) instead of reading as clean.
  - Commented-out markup is ignored (a commented `<meta name="robots" content="noindex">` raised a critical noindex conflict); relative links resolve against `<base href>`.
  - robots.txt is matched for the crawler's own token (`seo-superpower-crawler`), not only `*`.
  - File-level gzipped sitemaps (`.xml.gz` served as `application/gzip`) and namespace-prefixed sitemaps (`<sm:urlset>`) parse; impossible lastmod dates like `2026-02-31` are `invalid_lastmod` instead of silently rolling to March 3.
  - `--baseline`: a new build timestamp no longer shows `uniform_lastmod` as one fixed plus one new finding.
  - Links are checked by the exact URL linked: a 404 on `/docs` is no longer hidden because `/docs/` is a healthy sitemap page.
  - Every redirect hop is re-checked: the crawler never follows a redirect into a robots-disallowed path (reported as `sitemap_robots_conflict … (redirects to …)`) or off the site (the redirect is still reported; the other site is not fetched).
  - `--baseline` diffs duplicate-title/description groups per page (`members` in `--json`), so a page joining a duplicate group is a regression; a baseline saved before `members` existed falls back to the old matching instead of reporting a wave of changes. A parenthetical glued to a URL (`/post(draft)`) is no longer stripped as an annotation.
- **site-crawl: fixes from the Antigravity outside review** of the hardening above (7 P1, 11 P2 raised; every one fixed here was first reproduced as a failing test):
  - A link to a robots-blocked sitemap URL is no longer a critical `broken_internal_link (HTTP 0)`; its status is unknown, not broken.
  - A failed or cut-off child sitemap (HTTP error, byte cap, nesting deeper than 2) marks the sitemap partly read, so the orphan and not-in-sitemap checks skip, and terminal/Markdown print "skipped" instead of `0`.
  - On `/docs/`, a link to a broken `/docs` is reported (the self-link shortcut skipped it); an unprobed `/docs/` no longer inherits the 404 of a listed `/docs`.
  - apex and `www` are one site for sitemap membership and redirect hops; another scheme (`ftp:`) or port is off-site.
  - Page fetches no longer buffer `application/octet-stream`/`gzip` downloads (only sitemap fetches read those); a 503 whose body fails keeps its 503; redirect and timed-out bodies are released.
  - A redirect loop is no longer also reported as "link straight to the final URL"; error texts carry no parentheses, so `--baseline` keys stay stable.
  - `<!--` inside a script no longer swallows the page; `<base>` uses the first one with an `href`.
  - Tracking parameters (`?utm_source=`) no longer hide a sitemap gap; a query-routed page that names itself canonical (`?p=123`) is checked like any page.
  - Duplicate-group `members` key on the case-folded full value, so a casing change or a shared 60-char prefix does not churn `--baseline`.
  - The streamed-body test now fails if the reader stops before the cap (checked with a mutant).
  - From Antigravity's re-review of those fixes: `/old` and `/old/` redirecting separately are two findings (redirect and duplicate-URL blame is per exact URL); a chain that runs out of hops no longer marks its unfetched last target broken; two tests that passed with their fix reverted now fail without it (each checked with a mutant).
- **site-crawl: false alarms found by crawling every product site** (thelongway.ai, vibecrafting.ai, visualinventory.ai, scarecares.com, scoutsplus.org, exp-lore.ai, brokenbranch.dev), each reproduced as a failing test first:
  - A page whose canonical names another URL is a duplicate, not an orphan (scoutsplus.org's `/premium` lands on `/?winddown=1`, canonical = home).
  - Prefilled `?query` links to a sitemap page (vibecrafting.ai's 57 `/design?prompt=…` links) are no longer flagged as duplicate-URL links; a different path that canonicalizes elsewhere still is.
  - `non_self_canonical` names the URL actually served when the sitemap URL redirected (it printed "X -> X").
- **robots.txt: repeated groups for one agent are merged** (RFC 9309 2.2.1) in the shared `baseline-check.js` parser, so a second `User-agent: *` block is no longer ignored by `site-crawl.js` and `codebase-mirror.js`; a browser-style `--user-agent` (`Mozilla/5.0 (compatible; Googlebot/2.1; …)`) matches robots.txt as `Googlebot`.
- **Schema validators agree on more inputs:** the `schema-validate` MCP server now validates entities inside `@graph`, checks every type in an `@type` array, treats whitespace-only values as missing, reports wrong `@type` casing, and errors on a missing schema.org `@context`; `schema-check.js` treats an empty object as missing, like the other two.
- **Schema rule parity across all three validators** — the `schema-validate` MCP server also required Article `headline` and had no rules for `BlogPosting`/`NewsArticle`; it now matches `schema-check.js` and `schema-quick.py`, enforced by `test/test_schema_validate_server.py` (run in the `mcp-smoke` CI job with `REQUIRE_MCP=1` so it cannot pass by skipping). `skills/adding-schema-markup/SOURCES.md` no longer lists four Article fields as required.
- **Docs match the crawler** — `/seo crawl` and `auditing-technical-seo` no longer say every sitemap URL is checked: the sitemap is read in full, `--max-pages` (default 200) are crawled, and a skipped orphan check is reported as "not checked", never "no orphans".
- **schema validators: removed retired `WebSite.potentialAction` warning** (`scripts/schema-check.js`, `scripts/schema-quick.py`) — Google retired the Sitelinks Searchbox rich result on 2024-11-21; `WebSite` with `name` and `url` now validates cleanly without a false-alarm warning.

## [0.5.1] — 2026-09-04

Correctness pass on the v0.5.0 toolchain. Four defects where a tool reported a
confident `[PASS]` on input it had not actually checked. Total skills: 18.

### Fixed

- **hreflang: a missing self-referential link silently disabled the reciprocity check** (`scripts/hreflang-tool.js`) — The self-reference test was used as the *guard* around the reciprocity loop rather than as an assertion of its own, so a cluster with both defects reported `[PASS] All hreflang links are fully compliant, reciprocal, and syntax-valid`. Both checks are now independent, and a missing self-reference is reported as `missing_self_reference`.
- **hreflang: region subtags were never validated** (`scripts/hreflang-tool.js`, `scripts/iso-codes.js`) — Only the language half of a tag was checked; the region half was uppercased and accepted unread, so `en-UK`, `en-XX` and `en-ZZ` all passed clean. Regions are now checked against the 249 officially assigned ISO 3166-1 alpha-2 codes, with withdrawn (`AN`, `YU`, `SU`) and never-assigned (`UK`, `EU`, `UN`) codes rejected and the correct code suggested — `en-UK` → `en-GB`. UN M.49 numeric areas (`es-419`) remain valid.
- **decay sweep: every failure mode was indistinguishable from "healthy"** (`scripts/decay-automation.js`, `.github/workflows/decay-sweep.yml`) — No data source, a missing data file, and a data file whose rows carried the wrong field names all printed `[PASS] No decaying pages detected. All content is performing within normal bounds.` and exited 0. The scheduled workflow ran the first of those weekly, so the cron could not have gone red if the runner were completely broken. `--data` is now required, all three cases exit 2 with an actionable message, and partially-unreadable inputs report a skip count instead of quietly dropping rows.
- **hreflang: one broken reciprocal pair emitted one error per group membership** — a single non-reciprocal link produced three identical error lines. Each pair is now reported once.
- **cross-site-compare: the AI-crawler check reported correctly-configured sites as Blocked** (`scripts/cross-site-compare.js`) — bot access was matched with `User-agent:\s*<bot>[\s\S]*?Disallow:\s*(.*)`, which searches forward across group boundaries for the next `Disallow:` anywhere in the file. On a robots.txt that explicitly allows the AI crawlers and then disallows one unrelated scraper, that unrelated `Disallow: /` was attributed to every allowed bot above it. `brokenbranch.dev` — which allows `OAI-SearchBot` and `PerplexityBot` by name — was reported as blocking both. robots.txt is now parsed into real rule groups, with longest-match precedence and Allow winning ties.
- **cross-site-compare: route-generated `robots.txt` was reported as missing** (`scripts/cross-site-compare.js`) — a Next.js app generating robots from `app/robots.ts` has no static file but does have a robots.txt. The dynamic *sitemap* equivalent was already handled; robots was not. Now detected, and since the emitted rules are only knowable from the deployed response, AI-bot access reports `Unknown (dynamic)` rather than guessing.
- **cross-site-compare: `src/app/sitemap.ts` was not recognised** — only the `app/` variant was checked, so every src-layout project was reported as having no sitemap.
- **cross-site-compare: JSON-LD in self-closing JSX script tags was invisible** — the extractor required a closing `</script>`, but React sources overwhelmingly emit `<script type="application/ld+json" dangerouslySetInnerHTML={…} />`. `road-trip/web` carries 25 such files and was reported as `Schema.org: Missing`.
- **cross-site-compare: HTML scanning sampled only 5 files at depth ≤3** — concluding "no schema, no canonical" from five arbitrary files is a coin flip on any real app, and the health score deducted points for it. Raised to 400 files at depth 8 with a wider skip list; an 11-site portfolio sweep still completes in ~0.2s. Real-world effect of these four fixes together: `woodwright` 25 → 100, `visualinventory.ai` 15 → 90, `thelongway.ai` 35 → 75.
- **cross-site-compare: framework detection never worked** (`scripts/cross-site-compare.js`) — the module imported `detectFramework`, a name `detect-framework.js` does not export, and read a nested `fw.framework.label` that does not exist. Every lookup threw `TypeError`, the surrounding `catch` swallowed it, and every site in every comparison reported `Unknown` — which also silently cost each site the 15-point framework bonus in its health score. Now calls `detectProject` and reads the documented shape.

### Added

- **`scripts/iso-codes.js`** — Generated ISO reference tables: 249 assigned ISO 3166-1 alpha-2 regions, 183 assigned ISO 639-1 languages, 203 ISO 15924 script subtags, plus deprecated/reserved classifications with successor codes. Derived from the runtime's bundled ICU/CLDR data rather than transcribed by hand; the plugin needs no ICU at runtime.
- **`test/iso-codes.test.js`** — Re-derives the tables from ICU on every run and fails if the committed file drifts, so the tables are a re-runnable claim rather than an assertion. Skips cleanly on a reduced-ICU Node.
- **Script subtag support** — `zh-Hans`, `zh-Hant-TW`, `sr-Latn-RS` are validated against ISO 15924 and canonicalised (`zh-hans` → `zh-Hans`). Previously the tag was returned uncanonicalised.
- **Full ISO 639-1 language coverage** — the old hard-coded 71-code subset raised a bogus "rare code" warning for assigned languages including `nb`, `nn`, `gu`, `mt`, `lb`, `fo`, `gd`, `or` and `as`. Deprecated codes (`iw`, `in`, `jw`, `mo`, `sh`) are now rejected with the modern equivalent.
- **`fixtures/decay/`** — Committed decaying and stable impression fixtures backing the workflow self-test.
- **Decay sweep CI self-test** — `.github/workflows/decay-sweep.yml` now asserts that the runner detects a decaying page (exit 1), passes clean data (exit 0), and refuses to report health with no data source (exit 2). The live sweep runs only when a real export is wired, and says so loudly when it is not.
- **45 regression tests** (248 → 293 Node tests) covering every case above, including the three decay inputs that previously read as healthy.

### Changed

- `skills/generating-hreflang/SKILL.md` — documents exactly what the validator enforces, and adds `en-UK` to the anti-patterns list.

## [0.5.0] — 2026-09-04

Foundational charter, multi-language/hreflang support, cross-site portfolio comparison, automated content decay sweeps, and pure stdlib verification toolchain. Total skills: 18.

### Added

- **Foundational Product Charter** (`soul.md`) — Establishes the 5 Inviolable Tenets: The Dev Loop Mandate (PRs over dashboards), The $0 Wedge (Free-Tier Law), Ruthless Empirical Pragmatism (facts over fads), The 1-Call Rule & Triage Discipline, and Deterministic Core & Trust Boundaries.
- **Multi-Language & hreflang Skill** (`skills/generating-hreflang/SKILL.md`) + CLI tool (`scripts/hreflang-tool.js`) — 18th skill in the registry. Pure Node.js stdlib tool for international SEO: validates BCP 47 codes, self-referential links, reciprocal link symmetry, and x-default fallback targets. Generates HTML `<link rel="alternate">`, XML sitemaps, and Next.js `metadata.alternates`. 10 unit tests.
- **Cross-Site Portfolio Comparison Engine** (`scripts/cross-site-compare.js`) — Compares 2+ sites or audit JSONs side-by-side: tech stack fingerprint, health score, robots.txt, AI search bot accessibility (`OAI-SearchBot`, `PerplexityBot`), sitemap bounds, and JSON-LD schema richness. Supports terminal tables, markdown, and JSON. 6 unit tests.
- **Automated Content Decay Sweep** (`scripts/decay-automation.js`, `.github/workflows/decay-sweep.yml`, `hooks/seo-decay-check.json`) — Automates weekly detection of decaying pages (>20% YoY / 90-day loss), tracks `last_decay_sweep` in `.seoconfig.json`, and activates the Claude Code decay hook with real automation.
- **Offline Stdlib Verification Toolchain** — `schema-quick.py` (Python stdlib JSON-LD validator for 11 schema types), `schema-check.js` (Node.js stdlib JSON-LD validator), `baseline-check.js --dir` (offline directory auditor), `seo-lint.js` (pre-commit placeholder and SEO tag linter), and `check.py` (cross-platform readiness checker). Runs in <5 seconds with zero external dependencies.
- **Competitor Codebase Mirror** (`scripts/codebase-mirror.js`) + `mirroring-competitor-codebases` — Moat #4 from [VISION.md](VISION.md). Reads the HTML both sites serve and reverse-engineers each side's *template*: schema types, heading shape, internal links, meta coverage, and client-shell vs SSR detection. Swapping sides yields no false gaps; ranked by severity × SERP delta. 38 unit tests.
- **Rendering as a first-class SEO gap axis** — A page delivered as an empty `<div id="root">` plus scripts is scored `client-shell` and reported at high severity. AI-search crawlers do not execute JS, so that page is invisible to them regardless of copy quality.
- **`/seo mirror` & `/seo hreflang`** — New routing intents in `commands/seo.md`.

### Notes

- Total skill count is now 18.
- All core scripts remain 100% pure standard library in Node.js 18+ and Python 3.10+, requiring zero npm or pip package installations.


## [0.4.0] — 2026-07-23

Makes the checks that gate routing executable, and closes a hole in the AI-citation
promise. Findings from the four-site dogfood pass in `DOGFOOD-2026-07-23.md`.

### Added

- **Executable framework detection** (`scripts/detect-framework.js`) — `seo-bootstrap`
  Steps 1–2 were a prose table a model eyeballed; they are now one deterministic,
  stdlib-only script that reports the framework, the template directory, the canonical
  site URL (and where it came from), and a present/missing verdict for sitemap, robots,
  OG image and JSON-LD at framework-idiomatic paths. Supports Next.js App Router,
  Next.js Pages Router, Astro, SvelteKit, and a Vite + React Router static fallback;
  exits `0`/`1`/`2` and speaks `--json`. Unit-tested against real project fixtures
  (`fixtures/`, `test/detect-framework.test.js`, 41 tests) so detection can no longer
  drift from what the templates actually support.
- **Monorepo support in detection** — when the root `package.json` has no framework, the
  detector searches conventional app directories (`web/`, `apps/*`, `site/`, …) two levels
  deep, skipping `node_modules/` and build output, and reports `detectedIn`. Found by
  dogfooding: a real repo whose Next app lives in `web/` previously reported `unknown` and
  silently downgraded the user to the static fallback.
- **`templates/nextjs/`, `templates/astro/`, `templates/sveltekit/`** — the framework
  templates `seo-bootstrap` Step 3 has instructed users to copy since the initial commit.
  They had never actually been written; `templates/` contained one unrelated file. Each
  directory ships its files plus a README mapping template to destination path.
- **`README.md` → "Supported frameworks"** — an honest matrix of what is detected, what
  templates ship per framework, and an explicit not-detected list (Nuxt, Remix, SolidStart,
  Eleventy, Hugo, Jekyll, `package.json`-less static sites).

- **Executable Pass A** (`scripts/baseline-check.js`) — the meta-router's 10-point
  baseline health check was a prose checklist whose *tally* gated a branch
  ("≥8/10 → skip bootstrap, route to growth"). Ten fuzzy conditions counted by a
  model, driving a routing decision. It is now one deterministic, stdlib-only
  script: fetches `/`, `/robots.txt` and the declared sitemap, parses head tags
  and JSON-LD (counting blocks that actually *parse*, not merely appear),
  resolves robots.txt groups per spec (most-specific agent, longest-path rule,
  Allow wins ties), scores Pass A, and returns the route in its exit code
  (`0` healthy / `1` incomplete / `2` unfetchable). Speaks `--json`.
  54 unit tests, all hermetic — no network in CI.
- **AI *citation* readiness, distinct from AI-bot naming** — `baseline-check.js`
  reports whether retrieval crawlers can *effectively* reach a site rather than
  whether their names appear in `robots.txt`. An unnamed bot inherits
  `User-agent: *`; a permissive wildcard means allowed-by-luck, which breaks
  silently the day someone tightens it. Surfaced as its own block in the report.

- **Brief-to-PR flow** (`scripts/brief-assembly.js`) + `generating-content-briefs`
  skill — the `/seo brief "<topic>"` moat. Turns a topic (+ optional keyword/URL)
  into a research-grounded `CONTENT_BRIEF.md` (target keyword + intent, the
  striking-distance angle from your GSC, a headline moat of title + H2 outline
  with 40–50 word AIO-answer stubs, entities/PAA questions, internal-link
  suggestions ranked from your own repo content, and a competitor-median ±20%
  word-count target) **plus a `draft: true` content file**, then prints the
  draft-to-PR wiring (branch → commit → `gh pr create` with the brief as the PR
  body). The brief ASSEMBLY is a pure, deterministic, fully unit-tested core
  (`test/brief-assembly.test.js`, 31 tests incl. a real temp-dir content scan);
  the live GSC/SERP data and the draft's prose are documented seams (`--gsc`,
  `--serp`, and the writer) — no LLM/network call in the deterministic core, so
  green CI can't hide a stub. Reuses the `finding-underserved-keywords`
  striking-distance method (in code) and composes `analyzing-content-gaps` for
  the SERP diff. Routed via `/seo brief` (repointed from `analyzing-content-gaps`,
  which stays reachable via `/seo gap`). Brings the shipped skill count to 16.
- **GEO Diff Bot** (`scripts/geo-diff-bot.js`) + `tracking-citation-diffs` skill —
  daily AI-citation diff correlated to the git commit that caused each change.
  Diffs two `geo-check` snapshots into gained/lost/unchanged citations, then
  git-blames the content files that changed in the window to attribute each
  gained/lost citation to the content commit(s) that plausibly caused it — or
  flags it `external` (model update / competitor / crawl refresh) when no
  content changed in the repo. Pure, offline, deterministic engine (no LLM
  calls); the live snapshot fetch remains the existing `geo_track` MCP tool.
  Fully unit-tested (`test/geo-diff-bot.test.js`, incl. against a real temp
  git repo). Routed via `/seo geo-diff`. Brings the shipped skill count to 15.
- `geo_track` now stamps each snapshot with the current git commit (`commit`
  field), enabling the Diff Bot's commit correlation. Null outside a git repo
  (the Diff Bot degrades gracefully to a diff-only report).

### Fixed

- **`OAI-SearchBot` was absent from the entire repository.** Per OpenAI's crawler
  docs it "is used to surface websites in search results in ChatGPT's search
  features," and sites blocking it "will not be shown in ChatGPT search answers."
  `templates/robots-ai-bots.txt` shipped `GPTBot` (training-only) and
  `ChatGPT-User` but not the search bot — two of OpenAI's three tokens — while
  giving Anthropic's three-bot split full coverage. For a plugin whose headline
  promise is AI citation, this was the load-bearing omission. The template is now
  grouped by crawler **job** (retrieval / user / training) rather than by vendor,
  because the job determines whether blocking costs citations; `OAI-SearchBot`
  and `Perplexity-User` added, legacy `anthropic-ai` demoted to a note.
  Found by dogfooding: all three healthy sites in `DOGFOOD-2026-07-23.md` had
  the same hole in production.
- **Sitemap size limit was ~100× too strict.** `auditing-technical-seo` checked
  "sitemap < 500 KiB (Google's hard cap)" in two places. 500 KiB is the
  **robots.txt** parse cap; a single sitemap's limits are 50,000 URLs / 50 MB
  uncompressed. The skill's own `SOURCES.md` had both facts right and separate,
  and `generating-programmatic-seo` stated the correct limit — the plugin
  contradicted itself, with the wrong number in the path that runs on every
  audited site. Corrected in both places and locked by a regression test
  asserting a 600 KiB sitemap is legal and the two constants differ.
- **One PSI key, two names.** `scripts/psi-quick.py` read `PSI_API_KEY` while
  `.mcp.json` wired `PAGESPEED_API_KEY`; a user who followed `MCP_SETUP.md` and
  set only the latter got a silent "CWV skipped" with nothing explaining why.
  `load_api_key()` now accepts either, canonical name first, in both env and
  `.env` lookup.
- **Router no longer treats an 8/10 as unqualified good news.** All ten Pass A
  checks weigh one point, but a missing canonical and a missing AI-bot policy
  are not worth the same as a duplicate `<h1>`. The threshold is unchanged (a
  product decision, not a bug), but the skill now requires naming those two
  misses plainly instead of burying them in a cleanup bullet.
- **Dangling template references shipped silently for months.** `scripts/ci-validate.py`
  advertised a "no dangling references" smoke test but only ever read manifests, commands
  and hook configs — never a `SKILL.md` body, which is the text users actually execute. It
  now resolves in-repo paths referenced from skill bodies (including brace sets like
  `templates/{nextjs,astro,sveltekit}/`) and fails on any that are missing or empty.
  67 → 74 checks.
- **`metadataBase` could resolve to the wrong origin.** Detection originally scanned
  forward from the word `metadataBase` for the next URL in the file, which on a real repo
  returned a `nextjs.org` docs link sitting in a comment. It now parses the two real shapes
  (`new URL("literal")` and `new URL(IDENT)` resolved against a same-file `const`) and
  reports `null` otherwise, so the skill asks rather than ships a wrong canonical.

### Documentation

- **Adopter onboarding path** — `QUICKSTART.md` (five-minute path from install to
  first audit), `skills/REGISTRY.md` (the one-line-per-skill index), and
  `MCP_SERVERS.md` (bundled-tool navigator). Marketplace + README repointed at
  them (#6).
- **Per-skill adopter READMEs** — a short "what this does / when it fires" README
  in each core skill directory so the plugin reads well browsed straight on
  GitHub, not just through the meta-router (#7, #8, #9).
- `CHANGELOG.md` (this file) — reconstructed history from `v0.1.0` onward.
- `CONTRIBUTING.md` — the skill-contribution path, repo layout, validation
  expectations, and PR conventions.

### Tests

- Unit tests for the `seo-decay-check` hook scripts (`test/decay-check.test.js`),
  wired into CI (#10).
- Unit tests for `scripts/psi-quick.py`'s pure functions
  (`test/test_psi_quick.py`), wired into CI (#11).

## [0.3.1] — 2026-05-12

Closes the demo-grade gap surfaced by the 2026-05-12 dogfood pass against
[vibecrafting.ai](https://vibecrafting.ai) (see `DOGFOOD-2026-05-12.md`).
Time-to-first-signal is no longer gated on the `/seo-setup` OAuth wizard.

### Added

- **No-MCP audit path** — `/seo audit <url>` quick path that needs no OAuth.
  Routes to the No-MCP fallback in the meta-router (curl robots/sitemap +
  head-tag parse + AI-bot stanza check + partial `SEO_AUDIT.md`).
- `scripts/psi-quick.py` — PageSpeed Insights helper. Reads `PSI_API_KEY`,
  prints LCP/INP/CLS/TTFB, prefers CrUX field data with Lighthouse-lab
  fallback. `--json` for machine output. Exit codes `0/1/2/3`.
- `templates/robots-ai-bots.txt` — paste-ready AI-bot stanza.
- `DEVELOPING.md` — maintainer-facing dogfood mode (`--plugin-dir`, symlink
  with Windows caveat, manual `Read` fallback) plus the release process.
- `SEO_AUDIT_OUTPUT` env var — redirects audit output away from foreign repos.
- Pass A "already-healthy" branch in the `seo-superpower` meta-router — healthy
  sites skip bootstrap and route straight to growth.

### Changed

- `skills/auditing-technical-seo/SKILL.md` — adds the No-MCP fallback section.
- `commands/seo.md` — adds the `/seo audit <url>` argument pattern.
- `.gitignore` added to keep `.kickoff.md` and ephemeral `SEO_AUDIT.md` out of
  the tree.

### Post-release docs

- CI added after this release: GitHub Actions plugin + skill validator, a
  dangling-reference smoke test, and MCP server import smoke tests
  (`.github/workflows/ci.yml`, `scripts/ci-validate.py`).
- Truth pass on README badges/status; launch-plan and enrichment KB docs.

## [0.3.0] — 2026-04-27

Completes the v3 roadmap — the 12-skill registry is now complete. Built via 6
parallel build agents.

### Added

- **5 new skills:**
  - `researching-keywords-pre-launch` — cold-start keyword discovery via 5 free
    signals (search-surface, Trends, Reddit/HN/IH, competitor SERP overlap, LLM
    query patterns). Runs at bootstrap before GSC has data.
  - `planning-topic-clusters` — pillar + spoke architecture (3–5K pillar /
    1.5–2.5K spokes / 8–15 spokes per pillar).
  - `analyzing-content-gaps` — competitor SERP diff with entity extraction across
    7 axes. Foundation for the "Competitor Codebase Mirror" feature.
  - `building-eeat-and-authority` — E-E-A-T playbook with Person/Organization
    schema, off-page authority moves, solo-founder paths, YMYL gates.
  - `generating-programmatic-seo` — template + data + LLM enrichment with 4
    quality gates. Foundation for the "Programmatic Page Forge" feature.
- **`schema-validate` MCP server** — working Python (FastMCP, ~640 LOC). Tools:
  `validate_jsonld`, `extract_schema_from_html`, `validate_url_schema`,
  `check_required_fields`. Uses `pyld` + `extruct` with Google rich-result field
  checks for 9 types. Auto-enabled in `.mcp.json`.

### Changed

- Meta-router gains 5 new intent → skill mappings.
- `/seo` command gains 7 new explicit intents (cold-start, clusters, gap, eeat,
  programmatic, brief, scale).
- `VISION.md` marks 12/12 skills shipped; README updated.
- **vibecrafting.ai** replaces roadtripper.ai as the public example domain across
  all skill content.

## [0.2.0] — 2026-04-27

Ships the v2 roadmap via 6 parallel build agents.

### Added

- **5 new skills:**
  - `optimizing-on-page` — per-page workhorse (title/meta/H/internal links/alt
    text) with pixel-width title rules and featured-snippet capture.
  - `adding-schema-markup` — JSON-LD decision tree, `@graph` pattern, validator
    flow.
  - `optimizing-for-generative-engines` — the GEO moat: 7 citation patterns with
    per-platform tuning (ChatGPT / Perplexity / Claude / Gemini).
  - `refreshing-stale-content` — decay detection at >20% YoY impressions with an
    IndexNow-ping refresh playbook.
  - `setting-up-seo-measurement` — GSC verification, sitemap submission, GA4 vs
    Plausible, Bing Webmaster, IndexNow.
- **`geo-check` MCP server** — working Python (FastMCP, ~560 LOC). Three async
  tools: `geo_check`, `geo_track`, `geo_diff`. Polls Anthropic, OpenAI,
  Perplexity Sonar, and Gemini with `asyncio.gather` fan-out and per-call cost
  logging. Auto-enabled in `.mcp.json`.
- `hooks/seo-decay-check.json` — documented spec for the SessionStart nudge,
  `/seo refresh` trigger, and disabled-by-default automation paths.

### Changed

- Meta-router and `/seo` command updated with the new intents (refresh, on-page,
  schema, geo).
- `VISION.md` marks v2 complete; README updated to 9 skills.

## [0.1.1] — 2026-04-27

Adds the dead-easy install path for non-technical users.

### Added

- `/seo-setup` — conversational 5-minute installer wizard. Opens browser tabs at
  exact Google Cloud URLs, takes minimal input, and validates each step.
- `scripts/check.sh` — readiness verification with green/red per check.
- `scripts/wire-credentials.sh` — safe env writer (gsc / psi / check).
- `INSTALL.md` — leads with the easy path; DIY path linked secondarily.

### Changed

- README + `VISION.md` surface `/seo-setup` as the entry point.

## [0.1.0] — 2026-04-27

Initial release.

### Added

- Plugin manifest (`.claude-plugin/plugin.json` + `marketplace.json`).
- **4 skills:** `seo-superpower` (meta-router), `seo-bootstrap`,
  `auditing-technical-seo`, `finding-underserved-keywords` (migrated from its
  standalone repo).
- Single slash command: `/seo` (with optional intent argument).
- MCP integration via `.mcp.json`: `gsc`, `pagespeed` (active);
  `lighthouse-local`, `geo-check`, `schema-validate` (stubs, planned for v2/v3).
- Framework templates for Next.js / Astro / SvelteKit.
- `MCP_SETUP.md` for the credential bootstrap.
- `VISION.md` roadmap (v1 shipped / v2 / v3).

[Unreleased]: https://github.com/benskamps/seo-superpower/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/benskamps/seo-superpower/releases/tag/v0.3.1
[0.3.0]: https://github.com/benskamps/seo-superpower/releases/tag/v0.3.0
[0.2.0]: https://github.com/benskamps/seo-superpower/releases/tag/v0.2.0
[0.1.1]: https://github.com/benskamps/seo-superpower/releases/tag/v0.1.1
[0.1.0]: https://github.com/benskamps/seo-superpower/releases/tag/v0.1.0
