---
description: One-call SEO. Diagnoses the site, routes to the right skill, ships a PR or a ranked list. Use without arguments to triage from scratch, or pass a phrase like "audit", "underserved keywords", "refresh stale content", or "bootstrap".
argument-hint: "[optional intent: audit | crawl | bootstrap | underserved | refresh | brief | mirror | hreflang | geo-check | geo-diff]"
---

You're being invoked via the `/seo` slash command. Trigger the `seo-superpower` meta-skill to diagnose and route.

## Quick paths

- `/seo` — full diagnostic (recommended after `/seo-setup`).
- `/seo audit <url>` — no-OAuth quick audit. Lands in <60s. Routes to the No-MCP fallback path; no `/seo-setup` required. Best entry point for first-time users who want signal before committing to OAuth.
- `/seo <intent>` — skip diagnosis, route directly (see intent list below).

If `$ARGUMENTS` is empty, run the full diagnostic flow from `seo-superpower` (live URL? GSC connected? sitemap present? Lighthouse score?) and route based on results.

If `$ARGUMENTS` contains an explicit intent, skip diagnosis and route directly:
- `audit <url>` → **no-OAuth quick path.** Routes to the No-MCP fallback documented in `skills/seo-superpower/SKILL.md` (Pass A baseline + `skills/auditing-technical-seo/SKILL.md` No-MCP fallback section). Lands in <60s with a partial `SEO_AUDIT.md`, no `/seo-setup` required. If `PSI_API_KEY` is set, `scripts/psi-quick.py` adds CWV; otherwise the audit notes "CWV skipped — run /seo-setup to unlock." Use this when the user wants signal before committing to OAuth.
- `audit` or `technical` (no URL) → `auditing-technical-seo` (full MCP path if connected, else the same No-MCP fallback above)
- `crawl <url>` → `auditing-technical-seo` (Pass B site-wide sitemap & internal-link crawler via `scripts/site-crawl.js`: reads the whole sitemap, then checks up to `--max-pages` URLs (default 200) for 4xx/5xx, redirects, robots/noindex conflicts, duplicate titles/descriptions, client-shell rendering, and JSON-LD errors; probes off-sitemap links; reports orphan pages only when every sitemap URL was crawled — on a sample it says the orphan check was skipped)
- `bootstrap` → `seo-bootstrap`
- `measure` or `setup` → `setting-up-seo-measurement`
- `underserved` or `keywords` → `finding-underserved-keywords`
- `cold-start` or `pre-launch` → `researching-keywords-pre-launch`
- `clusters` or `topics` → `planning-topic-clusters`
- `refresh` → `refreshing-stale-content`
- `on-page` or `polish` → `optimizing-on-page`
- `schema` or `json-ld` → `adding-schema-markup`
- `hreflang` or `international` or `multilingual` → `generating-hreflang` (validates syntax/reciprocal links/x-default and generates tags via `scripts/hreflang-tool.js`)
- `gap` or `competitor` → `analyzing-content-gaps`
- `mirror` or `codebase-mirror` → `mirroring-competitor-codebases` (parses the HTML both sites serve and reports the template patterns they ship and you don't — schema, heading shape, internal links, meta coverage, rendering — ranked by SERP delta; runs `scripts/codebase-mirror.js`). Prose-level diff for one query is `analyzing-content-gaps`; this is the template-level diff.
- `eeat` or `authority` → `building-eeat-and-authority`
- `programmatic` or `scale` → `generating-programmatic-seo`
- `geo-check` or `geo` → `optimizing-for-generative-engines` (uses geo-check MCP)
- `geo-diff` or `citation-diff` or `citations` → `tracking-citation-diffs` (diffs two geo-check snapshots + correlates each citation change to the commit that caused it; runs `scripts/geo-diff-bot.js`)
- `brief` → `generating-content-briefs` (topic → research-grounded brief + a draft, then the draft-to-PR path; composes `finding-underserved-keywords` for the striking-distance angle and `analyzing-content-gaps` for the SERP diff)

Follow the 1-call rule: at most one clarifying question. Default to running diagnostics in parallel when ambiguous. Output a routing report (what you found, what you're doing, what the user gets), then execute.

Persona reminder: technical founder, lives in Claude Code, wants PRs and ranked lists — not strategy decks.
