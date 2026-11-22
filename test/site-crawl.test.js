"use strict";

/**
 * test/site-crawl.test.js — hermetic offline unit tests for scripts/site-crawl.js.
 *
 * Uses an injected mock fetch — zero network calls.
 * Run with: node --test test/site-crawl.test.js
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const {
  extractSitemapXml,
  analyzePageHtml,
  runSiteCrawl,
  formatTerminal,
  formatMarkdown,
} = require("../scripts/site-crawl.js");

const SCRIPT_PATH = path.resolve(__dirname, "../scripts/site-crawl.js");

function makeResponse(status, body = "", headers = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(headers)) {
    map.set(k.toLowerCase(), v);
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => map.get(String(name).toLowerCase()) || null,
    },
    text: async () => body,
  };
}

function makePageHtml({
  title = "Example Page Title — Brokenbranch Lab",
  description = "A detailed, helpful meta description that sits comfortably between fifty and one hundred sixty characters.",
  canonical = "https://example.com/",
  h1 = "Example Heading",
  ogImage = "https://example.com/og.png",
  links = [],
  schema = null,
  robots = "",
  bodyExtra = "",
  rawBody = null,
} = {}) {
  const filler =
    "This is real server-rendered body content written for technical builders who care about deterministic checks, fast feedback loops, structured data, crawlability, and clear internal linking across every route in a production web application. ".repeat(
      6,
    );
  const linkTags = links.map((href) => `<a href="${href}">Link to ${href}</a>`).join("\n");
  const schemaTag = schema
    ? `<script type="application/ld+json">${JSON.stringify(schema)}</script>`
    : "";
  const robotsTag = robots ? `<meta name="robots" content="${robots}">` : "";
  const canonTag = canonical ? `<link rel="canonical" href="${canonical}">` : "";
  const descTag = description ? `<meta name="description" content="${description}">` : "";
  const ogTag = ogImage ? `<meta property="og:image" content="${ogImage}">` : "";
  const body = rawBody !== null ? rawBody : `<h1>${h1}</h1><p>${filler}</p>${linkTags}${bodyExtra}`;
  return `<!doctype html><html><head>${title ? `<title>${title}</title>` : ""}${descTag}${canonTag}${robotsTag}${ogTag}${schemaTag}</head><body>${body}</body></html>`;
}

const VALID_ARTICLE_SCHEMA = {
  "@context": "https://schema.org",
  "@type": "Article",
  headline: "Clean Article",
  author: { "@type": "Person", name: "Ben" },
  datePublished: "2026-01-01",
  dateModified: "2026-11-01",
  image: "https://example.com/og.png",
  publisher: { "@type": "Organization", name: "Example" },
};

test("extractSitemapXml: parses urlset, sitemapindex, and rejects non-XML", () => {
  const urlset = extractSitemapXml(
    `<?xml version="1.0"?><urlset><url><loc>https://example.com/</loc></url></urlset>`,
  );
  assert.equal(urlset.kind, "urlset");
  assert.deepEqual(urlset.locs, ["https://example.com/"]);

  const index = extractSitemapXml(
    `<sitemapindex><sitemap><loc>https://example.com/sitemap-posts.xml</loc></sitemap></sitemapindex>`,
  );
  assert.equal(index.kind, "index");
  assert.deepEqual(index.locs, ["https://example.com/sitemap-posts.xml"]);

  assert.equal(extractSitemapXml("<html>not a sitemap</html>").kind, "invalid");
});

test("runSiteCrawl: clean multi-page site with sitemapindex passes with 0 issues", async () => {
  const routes = {
    "https://example.com/robots.txt": makeResponse(
      200,
      "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap-index.xml\n",
    ),
    "https://example.com/sitemap-index.xml": makeResponse(
      200,
      `<sitemapindex><sitemap><loc>https://example.com/sitemap-pages.xml</loc></sitemap></sitemapindex>`,
    ),
    "https://example.com/sitemap-pages.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/about</loc></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({
        title: "Home Page — Example Technical Site",
        description: "Homepage description with plenty of useful context for search engines and AI citation engines.",
        canonical: "https://example.com/",
        links: ["/about"],
        schema: VALID_ARTICLE_SCHEMA,
      }),
    ),
    "https://example.com/about": makeResponse(
      200,
      makePageHtml({
        title: "About Us — Example Technical Site",
        description: "About page description explaining the mission and architecture of the Example Technical Site.",
        canonical: "https://example.com/about",
        links: ["/"],
        schema: VALID_ARTICLE_SCHEMA,
      }),
    ),
  };

  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });

  assert.equal(report.summary.totalUrlsCrawled, 2);
  assert.equal(report.summary.okPages, 2);
  assert.equal(report.summary.criticalIssueTypes, 0);
  assert.equal(report.summary.warningIssueTypes, 0);
  assert.equal(report.summary.orphanPages, 0);
  assert.equal(report.summary.schemaCoveragePct, 100);
  assert.equal(report.summary.dateModifiedCoveragePct, 100);
  assert.ok(formatTerminal(report).includes("[PASS]"));
  assert.ok(formatMarkdown(report).includes("All checks passed"));
});

test("runSiteCrawl: detects broken sitemap URLs, broken internal links, and redirects", async () => {
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/old-slug</loc></url>
        <url><loc>https://example.com/missing</loc></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({
        canonical: "https://example.com/",
        links: ["/missing", "/new-slug"],
        schema: VALID_ARTICLE_SCHEMA,
      }),
    ),
    "https://example.com/old-slug": makeResponse(301, "", { location: "https://example.com/new-slug" }),
    "https://example.com/new-slug": makeResponse(
      200,
      makePageHtml({
        title: "New Slug Page — Example Technical Site",
        description: "The canonical destination page after the 301 redirect from the legacy slug.",
        canonical: "https://example.com/new-slug",
        links: ["/"],
        schema: VALID_ARTICLE_SCHEMA,
      }),
    ),
    "https://example.com/missing": makeResponse(404, "Not found"),
  };

  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });

  const ids = new Set(report.issues.map((i) => i.id));
  assert.ok(ids.has("sitemap_broken_url"));
  assert.ok(ids.has("broken_internal_link"));
  assert.ok(ids.has("sitemap_redirect"));
  assert.equal(report.summary.brokenPages, 1);
  assert.equal(report.summary.redirectPages, 1);
});

test("runSiteCrawl: flags sitemap+robots.txt conflict without fetching disallowed URL", async () => {
  const fetched = [];
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nDisallow: /private/\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/private/secret</loc></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(200, makePageHtml({ canonical: "https://example.com/" })),
  };

  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    fetchImpl: async (url) => {
      fetched.push(url);
      return routes[url] || makeResponse(404);
    },
  });

  assert.ok(!fetched.includes("https://example.com/private/secret"));
  assert.ok(report.issues.some((i) => i.id === "sitemap_robots_conflict" && i.severity === "critical"));
  assert.equal(report.summary.robotsBlocked, 1);
});

test("runSiteCrawl: detects noindex conflicts (meta and X-Robots-Tag), client shells, duplicates, and orphans", async () => {
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/dup-a</loc></url>
        <url><loc>https://example.com/dup-b</loc></url>
        <url><loc>https://example.com/spa</loc></url>
        <url><loc>https://example.com/orphan</loc></url>
        <url><loc>https://example.com/xrobots-noindex</loc></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({
        title: "Home — Example Site Technical Index",
        canonical: "https://example.com/",
        links: ["/dup-a", "/dup-b", "/spa", "/xrobots-noindex"],
      }),
    ),
    "https://example.com/dup-a": makeResponse(
      200,
      makePageHtml({
        title: "Identical Duplicate Title For Two Pages",
        description: "Identical duplicate meta description shared across two completely different routes.",
        canonical: "/dup-a", // relative canonical!
      }),
    ),
    "https://example.com/dup-b": makeResponse(
      200,
      makePageHtml({
        title: "Identical Duplicate Title For Two Pages",
        description: "Identical duplicate meta description shared across two completely different routes.",
        canonical: "https://example.com/dup-a", // non-self canonical!
      }),
    ),
    "https://example.com/spa": makeResponse(
      200,
      makePageHtml({
        title: "Client Rendered SPA Shell Page",
        canonical: "https://example.com/spa",
        rawBody: `<div id="root"></div><script src="/bundle.js"></script>`,
      }),
    ),
    "https://example.com/orphan": makeResponse(
      200,
      makePageHtml({
        title: "Orphan Page Nobody Links To At All",
        canonical: "https://example.com/orphan",
        links: ["/orphan"], // self-link must NOT prevent orphan detection
        robots: "noindex, follow",
      }),
    ),
    "https://example.com/xrobots-noindex": makeResponse(
      200,
      makePageHtml({
        title: "Header Noindex Page In Sitemap",
        canonical: "https://example.com/xrobots-noindex",
      }),
      { "x-robots-tag": "noindex" },
    ),
  };

  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });

  const byId = new Map(report.issues.map((i) => [i.id, i]));
  assert.ok(byId.has("duplicate_title"));
  assert.ok(byId.has("duplicate_description"));
  assert.ok(byId.has("client_shell"));
  assert.ok(byId.has("orphan_page"));
  assert.deepEqual(byId.get("orphan_page").urls, ["https://example.com/orphan"]);
  assert.ok(byId.has("sitemap_noindex_conflict"));
  assert.equal(byId.get("sitemap_noindex_conflict").count, 2);
  assert.ok(byId.has("relative_canonical"));
  assert.ok(byId.has("non_self_canonical"));
});

test("analyzePageHtml: flags invalid JSON-LD schema errors", () => {
  const html = makePageHtml({
    schema: { "@context": "https://schema.org", "@type": "Article" }, // missing headline
  });
  const res = analyzePageHtml(html, "https://example.com/post");
  assert.equal(res.schema.present, true);
  assert.equal(res.schema.valid, false);
  assert.ok(res.schema.errors.some((e) => e.includes("headline")));
});

test("runSiteCrawl: classifies non-HTML sitemap entries as non_html_in_sitemap without bogus HTML errors", async () => {
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/llms.txt</loc></url>
        <url><loc>https://example.com/feed.xml</loc></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({
        title: "Home Page — Example Technical Site",
        description: "Homepage description with plenty of useful context for search engines and AI citation engines.",
        canonical: "https://example.com/",
        schema: VALID_ARTICLE_SCHEMA,
      }),
      { "content-type": "text/html; charset=utf-8" },
    ),
    "https://example.com/llms.txt": makeResponse(200, "# Example LLMs\n", {
      "content-type": "text/plain; charset=utf-8",
    }),
    "https://example.com/feed.xml": makeResponse(200, "<rss><channel><title>Feed</title></channel></rss>", {
      "content-type": "application/rss+xml",
    }),
  };

  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });

  const ids = new Set(report.issues.map((i) => i.id));
  assert.ok(ids.has("non_html_in_sitemap"));
  assert.ok(!ids.has("missing_title"));
  assert.ok(!ids.has("missing_h1"));
  assert.ok(!ids.has("missing_canonical"));
  assert.ok(!ids.has("missing_og_image"));
  assert.ok(!ids.has("orphan_page"));
  assert.equal(report.summary.criticalIssueTypes, 0);
  assert.equal(report.summary.canonicalCoveragePct, 100);
});

test("CLI: --help exits 0 and bad arguments exit 2", () => {
  const helpOut = execFileSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
  assert.ok(helpOut.includes("Usage: node scripts/site-crawl.js"));

  let missingCode = 0;
  try {
    execFileSync(process.execPath, [SCRIPT_PATH], { stdio: "pipe" });
  } catch (err) {
    missingCode = err.status;
  }
  assert.equal(missingCode, 2);

  let badFlagCode = 0;
  try {
    execFileSync(process.execPath, [SCRIPT_PATH, "https://example.com", "--bogus"], { stdio: "pipe" });
  } catch (err) {
    badFlagCode = err.status;
  }
  assert.equal(badFlagCode, 2);
});
