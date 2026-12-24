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
  diffReports,
  issueItemKey,
  exitCodeFor,
  parseLastmod,
  extractDateModified,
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
        <url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url>
        <url><loc>https://example.com/about</loc><lastmod>2026-11-01</lastmod></url>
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
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });

  assert.equal(report.summary.totalUrlsCrawled, 2);
  assert.equal(report.summary.lastmodCoveragePct, 100);
  assert.equal(report.summary.linksProbed, 0);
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
    schema: { "@context": "https://schema.org", "@type": "FAQPage" }, // missing required mainEntity
  });
  const res = analyzePageHtml(html, "https://example.com/post");
  assert.equal(res.schema.present, true);
  assert.equal(res.schema.valid, false);
  assert.ok(res.schema.errors.some((e) => e.includes("mainEntity")));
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

// ---------------------------------------------------------------------------
// Off-sitemap link probing
// ---------------------------------------------------------------------------

function probeSiteRoutes() {
  return {
    "https://example.com/robots.txt": makeResponse(
      200,
      "User-agent: *\nDisallow: /admin\nSitemap: https://example.com/sitemap.xml\n",
    ),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url>
        <url><loc>https://example.com/about</loc><lastmod>2026-11-01</lastmod></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({
        title: "Home Page — Example Technical Site",
        canonical: "https://example.com/",
        // /about is only reachable through the /old redirect.
        links: ["/old", "/missing", "/hidden", "/private", "/admin/panel"],
      }),
    ),
    "https://example.com/about": makeResponse(
      200,
      makePageHtml({
        title: "About Us — Example Technical Site",
        canonical: "https://example.com/about",
        links: ["/"],
      }),
    ),
    "https://example.com/old": makeResponse(301, "", { location: "/about" }),
    "https://example.com/hidden": makeResponse(200, makePageHtml({ canonical: "https://example.com/hidden" }), {
      "content-type": "text/html",
    }),
    "https://example.com/private": makeResponse(
      200,
      makePageHtml({ robots: "noindex, follow", canonical: "https://example.com/private" }),
      { "content-type": "text/html" },
    ),
  };
}

test("runSiteCrawl: probes off-sitemap links for broken targets, redirects, and sitemap gaps", async () => {
  const routes = probeSiteRoutes();
  const fetched = [];
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => {
      fetched.push(url);
      return routes[url] || makeResponse(404);
    },
  });
  const byId = new Map(report.issues.map((i) => [i.id, i]));

  // /missing is not in the sitemap; before probing it was invisible.
  assert.ok(byId.has("broken_internal_link"));
  assert.ok(byId.get("broken_internal_link").urls.some((u) => u.includes("https://example.com/missing")));

  // /hidden is a real indexable page the sitemap forgot; /private is noindex, so not flagged.
  assert.deepEqual(byId.get("not_in_sitemap").urls, ["https://example.com/hidden"]);
  assert.equal(report.summary.notInSitemap, 1);

  // The link to /old redirects; flag it, and credit /about with the inbound link.
  assert.ok(
    byId.get("internal_link_redirect").urls[0].includes("https://example.com/old (301 to https://example.com/about)"),
  );
  assert.ok(!byId.has("orphan_page"), "redirected link must still count as inbound for its target");

  // robots-disallowed links are never fetched.
  assert.ok(!fetched.includes("https://example.com/admin/panel"));
  assert.equal(report.summary.linksProbed, 4);
});

test("runSiteCrawl: a link to /docs/ is not blamed for the site's /docs -> /docs/ slash redirect", async () => {
  // Regression from the brokenbranch.dev dogfood: hrefs were stored as
  // slash-stripped graph keys, so the probe requested /pcf for href="/pcf/",
  // hit the 308, and reported 16 correct links as redirects.
  const fetched = [];
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url>
        <url><loc>https://example.com/guide</loc><lastmod>2026-11-01</lastmod></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({ canonical: "https://example.com/", links: ["/docs/", "/guide/", "/legacy"] }),
    ),
    "https://example.com/guide": makeResponse(308, "", { location: "/guide/" }),
    "https://example.com/guide/": makeResponse(
      200,
      makePageHtml({ title: "Guide — Example Technical Site", canonical: "https://example.com/guide/", links: ["/"] }),
    ),
    "https://example.com/docs": makeResponse(308, "", { location: "/docs/" }),
    "https://example.com/docs/": makeResponse(200, makePageHtml({ canonical: "https://example.com/docs/" }), {
      "content-type": "text/html",
    }),
    "https://example.com/legacy": makeResponse(308, "", { location: "/legacy/" }),
    "https://example.com/legacy/": makeResponse(200, makePageHtml({ canonical: "https://example.com/legacy/" }), {
      "content-type": "text/html",
    }),
  };
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => {
      fetched.push(url);
      return routes[url] || makeResponse(404);
    },
  });
  const byId = new Map(report.issues.map((i) => [i.id, i]));
  assert.ok(fetched.includes("https://example.com/docs/"), "probe must request the href exactly as linked");
  assert.ok(!fetched.includes("https://example.com/docs"));
  // Only /legacy (linked without its slash) is a real redirecting link.
  assert.deepEqual(byId.get("internal_link_redirect").urls, [
    "https://example.com/ -> https://example.com/legacy (308 to https://example.com/legacy/)",
  ]);
  assert.deepEqual(byId.get("not_in_sitemap").urls.sort(), ["https://example.com/docs/", "https://example.com/legacy/"]);
});

test("runSiteCrawl: a link to index.html whose canonical is a sitemap page is a duplicate, not a sitemap gap", async () => {
  // Second brokenbranch.dev dogfood false alarm: /labs/microtubule/index.html
  // was reported not_in_sitemap although it canonicalizes to /labs/microtubule/.
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url>
        <url><loc>https://example.com/lab/</loc><lastmod>2026-11-01</lastmod></url>
      </urlset>`,
    ),
    "https://example.com/": makeResponse(
      200,
      makePageHtml({ canonical: "https://example.com/", links: ["/lab/index.html"] }),
    ),
    "https://example.com/lab/": makeResponse(
      200,
      makePageHtml({ title: "Lab — Example Technical Site", canonical: "https://example.com/lab/", links: ["/"] }),
    ),
    "https://example.com/lab/index.html": makeResponse(
      200,
      makePageHtml({ title: "Lab — Example Technical Site", canonical: "https://example.com/lab/", links: ["/"] }),
      { "content-type": "text/html; charset=utf-8" },
    ),
  };
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });
  const byId = new Map(report.issues.map((i) => [i.id, i]));
  assert.ok(!byId.has("not_in_sitemap"), "an alias of a sitemap page is not a sitemap gap");
  assert.deepEqual(byId.get("internal_link_non_canonical").urls, [
    "https://example.com/ -> https://example.com/lab/index.html (canonical is https://example.com/lab/)",
  ]);
  assert.ok(!byId.has("orphan_page"), "the alias link still credits the canonical page");
});

test("runSiteCrawl: --max-link-probes caps probing and 0 disables it", async () => {
  const routes = probeSiteRoutes();
  const off = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    maxLinkProbes: 0,
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });
  const offIds = new Set(off.issues.map((i) => i.id));
  assert.equal(off.summary.linksProbed, 0);
  assert.ok(!offIds.has("broken_internal_link"));
  assert.ok(!offIds.has("not_in_sitemap"));

  const capped = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    maxLinkProbes: 2,
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });
  assert.equal(capped.summary.linksProbed, 2);
  assert.equal(capped.summary.linkProbesSkipped, 2);
  assert.ok(formatTerminal(capped).includes("raise --max-link-probes"));
});

// ---------------------------------------------------------------------------
// Sitemap <lastmod> hygiene
// ---------------------------------------------------------------------------

test("extractSitemapXml: keeps each <lastmod> attached to its own <loc>", () => {
  const parsed = extractSitemapXml(`<urlset>
    <url><loc>https://example.com/a</loc><lastmod>2026-01-02</lastmod></url>
    <url><loc>https://example.com/b</loc></url>
    <url><loc><![CDATA[https://example.com/c]]></loc><lastmod>2026-03-04T05:06:07+00:00</lastmod></url>
  </urlset>`);
  assert.deepEqual(parsed.entries, [
    { loc: "https://example.com/a", lastmod: "2026-01-02" },
    { loc: "https://example.com/b", lastmod: null },
    { loc: "https://example.com/c", lastmod: "2026-03-04T05:06:07+00:00" },
  ]);
  assert.deepEqual(parsed.locs, ["https://example.com/a", "https://example.com/b", "https://example.com/c"]);
});

test("parseLastmod / extractDateModified: W3C Datetime only, newest dateModified wins", () => {
  assert.ok(parseLastmod("2026-11-22") !== null);
  assert.ok(parseLastmod("2026-11") !== null);
  assert.ok(parseLastmod("2026-11-22T10:00:00Z") !== null);
  assert.equal(parseLastmod("2026-11-22T10:00:00"), null, "date-time without a timezone is not W3C Datetime");
  assert.equal(parseLastmod("22/11/2026"), null);
  assert.equal(parseLastmod("Nov 22 2026"), null);
  assert.equal(parseLastmod(""), null);

  const html =
    '<script type="application/ld+json">{"@graph":[{"@type":"WebPage","dateModified":"2026-01-01"},{"@type":"Article","dateModified":"2026-05-05"}]}</script>';
  assert.equal(extractDateModified(html).raw, "2026-05-05");
  assert.equal(extractDateModified("<p>no schema</p>"), null);
});

test("runSiteCrawl: flags missing, invalid, future, and stale sitemap lastmod", async () => {
  const article = (dateModified) => ({ ...VALID_ARTICLE_SCHEMA, dateModified });
  const page = (path, schema) =>
    makeResponse(
      200,
      makePageHtml({
        title: `Page ${path} — Example Technical Site`,
        canonical: `https://example.com${path}`,
        links: ["/", "/missing-lastmod", "/bad", "/future", "/stale"],
        schema,
      }),
    );
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>
        <url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url>
        <url><loc>https://example.com/missing-lastmod</loc></url>
        <url><loc>https://example.com/bad</loc><lastmod>11/01/2026</lastmod></url>
        <url><loc>https://example.com/future</loc><lastmod>2027-06-01</lastmod></url>
        <url><loc>https://example.com/stale</loc><lastmod>2026-01-01</lastmod></url>
      </urlset>`,
    ),
    "https://example.com/": page("/", article("2026-11-01")),
    "https://example.com/missing-lastmod": page("/missing-lastmod", article("2026-11-01")),
    "https://example.com/bad": page("/bad", article("2026-11-01")),
    "https://example.com/future": page("/future", article("2026-11-01")),
    "https://example.com/stale": page("/stale", article("2026-10-15T12:00:00Z")),
  };
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });
  const byId = new Map(report.issues.map((i) => [i.id, i]));
  assert.deepEqual(byId.get("missing_lastmod").urls, ["https://example.com/missing-lastmod"]);
  assert.ok(byId.get("invalid_lastmod").urls[0].startsWith("https://example.com/bad"));
  assert.ok(byId.get("future_lastmod").urls[0].startsWith("https://example.com/future"));
  assert.deepEqual(byId.get("stale_lastmod").urls, [
    "https://example.com/stale (lastmod=2026-01-01, dateModified=2026-10-15T12:00:00Z)",
  ]);
  assert.equal(report.summary.lastmodCoveragePct, 80);
  assert.ok(!byId.has("uniform_lastmod"), "5 pages is below the uniform-lastmod floor");
});

test("runSiteCrawl: flags a sitemap where every lastmod is one build timestamp", async () => {
  const paths = Array.from({ length: 12 }, (_, i) => (i === 0 ? "/" : `/p${i}`));
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>${paths
        .map((p) => `<url><loc>https://example.com${p}</loc><lastmod>2026-11-20T08:00:00Z</lastmod></url>`)
        .join("")}</urlset>`,
    ),
  };
  for (const p of paths) {
    routes[`https://example.com${p}`] = makeResponse(
      200,
      makePageHtml({ title: `Page ${p} — Example Technical Site`, canonical: `https://example.com${p}`, links: paths }),
    );
  }
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => routes[url] || makeResponse(404),
  });
  const uniform = report.issues.find((i) => i.id === "uniform_lastmod");
  assert.ok(uniform, "expected uniform_lastmod");
  assert.equal(uniform.urls[0], "12 of 12 pages share lastmod=2026-11-20T08:00:00Z");
});

// ---------------------------------------------------------------------------
// Baseline diff & --fail-on
// ---------------------------------------------------------------------------

function fakeReport(issues, origin = "https://example.com") {
  return {
    summary: {
      origin,
      criticalIssueTypes: issues.filter((i) => i.severity === "critical").length,
    },
    issues: issues.map((i) => ({ count: i.urls.length, message: i.id, ...i })),
  };
}

test("diffReports: separates fixed, new, and unchanged findings with stable item keys", () => {
  const before = fakeReport([
    { severity: "critical", id: "client_shell", urls: ["https://example.com/app"] },
    {
      severity: "warning",
      id: "long_title",
      urls: ["https://example.com/a (72 chars)", "https://example.com/b (64 chars)"],
    },
    { severity: "warning", id: "orphan_page", urls: ["https://example.com/lonely"] },
  ]);
  const after = fakeReport([
    // /a is still too long but by a different amount: same finding, not "new".
    { severity: "warning", id: "long_title", urls: ["https://example.com/a (66 chars)"] },
    {
      severity: "critical",
      id: "broken_internal_link",
      urls: ["https://example.com/ -> https://example.com/gone (HTTP 404)"],
    },
  ]);
  const diff = diffReports(before, after);
  assert.equal(diff.persisting, 1);
  assert.deepEqual(diff.resolved.map((r) => `${r.id}:${r.item}`).sort(), [
    "client_shell:https://example.com/app",
    "long_title:https://example.com/b (64 chars)",
    "orphan_page:https://example.com/lonely",
  ]);
  assert.deepEqual(
    diff.introduced.map((r) => r.id),
    ["broken_internal_link"],
  );
  assert.equal(diff.newCritical, 1);
  assert.equal(diff.sameOrigin, true);

  assert.equal(issueItemKey("https://example.com/a (72 chars)"), "https://example.com/a");
  assert.equal(
    issueItemKey("https://example.com/x -> https://example.com/y (HTTP 404)"),
    "https://example.com/x -> https://example.com/y",
  );

  const withDiff = { ...after, summary: { ...after.summary, totalUrlsCrawled: 1, okPages: 1 }, diff };
  assert.ok(formatTerminal(withDiff).includes("3 resolved, 1 new (1 critical), 1 unchanged"));
  assert.ok(formatMarkdown(withDiff).includes("## Changes since baseline"));

  assert.throws(() => diffReports({ summary: {} }, after), /baseline is not a site-crawl --json report/);
  assert.equal(diffReports(fakeReport([], "https://other.dev"), after).sameOrigin, false);
});

test("exitCodeFor: critical (default), warning, regression, never", () => {
  const warnOnly = fakeReport([{ severity: "warning", id: "long_title", urls: ["https://example.com/a (70 chars)"] }]);
  const crit = fakeReport([{ severity: "critical", id: "missing_title", urls: ["https://example.com/a"] }]);
  assert.equal(exitCodeFor(warnOnly), 0);
  assert.equal(exitCodeFor(crit), 1);
  assert.equal(exitCodeFor(warnOnly, "warning"), 1);
  assert.equal(exitCodeFor(fakeReport([]), "warning"), 0);
  assert.equal(exitCodeFor(crit, "never"), 0);

  // regression: an unchanged critical is not a regression; a new warning is.
  assert.equal(exitCodeFor({ ...crit, diff: diffReports(crit, crit) }, "regression"), 0);
  assert.equal(exitCodeFor({ ...warnOnly, diff: diffReports(fakeReport([]), warnOnly) }, "regression"), 1);
});

test("CLI: --fail-on validation and --baseline errors exit 2", () => {
  const run = (args) => {
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, ...args], { stdio: "pipe" });
      return 0;
    } catch (err) {
      return err.status;
    }
  };
  assert.equal(run(["https://example.com", "--fail-on", "sometimes"]), 2);
  assert.equal(run(["https://example.com", "--fail-on", "regression"]), 2);
  assert.equal(run(["https://example.com", "--baseline", path.join(__dirname, "does-not-exist.json")]), 2);
  assert.equal(run(["https://example.com", "--max-link-probes", "-1"]), 2);
});

// ---------------------------------------------------------------------------
// Hardening (2026-12-01): false alarms found by crawling unfamiliar sites
// (astro.build, www.gov.uk, nodejs.org, developer.mozilla.org).
// ---------------------------------------------------------------------------

function bigSitemapRoutes() {
  // A 6-URL sitemap crawled with --max-pages 2. /p5 is linked from the
  // crawled pages but sits past the page budget in the sitemap.
  const urls = ["/", "/p1", "/p2", "/p3", "/p4", "/p5"];
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>${urls.map((u) => `<url><loc>https://example.com${u}</loc><lastmod>2026-11-01</lastmod></url>`).join("")}</urlset>`,
    ),
  };
  for (const u of urls) {
    routes[`https://example.com${u}`] = makeResponse(
      200,
      makePageHtml({
        title: `Page ${u} — Example Technical Site Title`,
        description: `A unique, helpful meta description for page ${u} that is long enough to pass the length check.`,
        canonical: `https://example.com${u}`,
        links: ["/p5", "/chat"],
      }),
      { "content-type": "text/html" },
    );
  }
  // An internal shortlink that redirects off-site (astro.build/chat/ -> Discord).
  routes["https://example.com/chat"] = makeResponse(302, "", { location: "https://chat.example.net/invite" });
  routes["https://chat.example.net/invite"] = makeResponse(
    200,
    makePageHtml({ canonical: "https://chat.example.net/invite" }),
    { "content-type": "text/html" },
  );
  return routes;
}

async function crawlBigSitemap(options = {}) {
  const routes = bigSitemapRoutes();
  return runSiteCrawl("https://example.com", {
    delayMs: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => routes[url] || makeResponse(404),
    ...options,
  });
}

test("runSiteCrawl: a page listed past --max-pages in the sitemap is not 'not_in_sitemap'", async () => {
  const report = await crawlBigSitemap({ maxPages: 2 });
  const byId = new Map(report.issues.map((i) => [i.id, i]));
  const gaps = byId.has("not_in_sitemap") ? byId.get("not_in_sitemap").urls : [];
  assert.ok(!gaps.includes("https://example.com/p5"), `p5 is in the sitemap, got ${JSON.stringify(gaps)}`);
  assert.equal(report.summary.sitemapUrls, 6, "the whole sitemap is read even when the crawl is capped");
  assert.equal(report.summary.totalUrlsCrawled, 2);
});

test("runSiteCrawl: orphan detection is skipped on a partial crawl and reported as skipped", async () => {
  const report = await crawlBigSitemap({ maxPages: 2 });
  const ids = new Set(report.issues.map((i) => i.id));
  // /p1 has no inbound link from "/", but the 4 uncrawled pages might link it.
  assert.ok(!ids.has("orphan_page"), "cannot call a page orphaned from a partial link graph");
  assert.equal(report.summary.orphanCheck, "skipped (partial crawl: 2 of 6 sitemap URLs)");
  assert.match(formatTerminal(report), /partial crawl: 2 of 6/);
  assert.match(formatMarkdown(report), /partial crawl: 2 of 6/);
});

test("runSiteCrawl: an internal link that redirects off-site is not a sitemap gap", async () => {
  const report = await crawlBigSitemap();
  const byId = new Map(report.issues.map((i) => [i.id, i]));
  const gaps = byId.has("not_in_sitemap") ? byId.get("not_in_sitemap").urls : [];
  assert.ok(!gaps.some((u) => u.includes("chat.example.net")), `off-site URL reported: ${JSON.stringify(gaps)}`);
  // Full crawl: orphan detection runs.
  assert.equal(report.summary.orphanCheck, "ran");
});

// ---------------------------------------------------------------------------
// Hardening (2026-12-01): defects from the Codex outside review.
// ---------------------------------------------------------------------------

const zlib = require("node:zlib");

function oneSitemapRoutes(pageRoutes, sitemapUrls = ["https://example.com/"]) {
  return {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      `<urlset>${sitemapUrls.map((u) => `<url><loc>${u}</loc><lastmod>2026-11-01</lastmod></url>`).join("")}</urlset>`,
    ),
    ...pageRoutes,
  };
}

async function crawlRoutes(routes, options = {}) {
  return runSiteCrawl("https://example.com", {
    delayMs: 0,
    maxLinkProbes: 0,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => routes[url] || makeResponse(404),
    ...options,
  });
}

test("hardening: a body that stalls after the headers times out instead of hanging", async () => {
  const stalled = makeResponse(200, "", { "content-type": "text/html" });
  stalled.text = () => new Promise(() => {}); // headers arrive, body never does
  const report = await crawlRoutes(oneSitemapRoutes({ "https://example.com/": stalled }), { timeoutMs: 50 });
  assert.equal(report.pages[0].status, 0);
  assert.ok(report.issues.some((i) => i.id === "sitemap_broken_url"));
});

test("hardening: an endless streamed body is cut off at the byte cap", async () => {
  let pulled = 0;
  const chunk = new TextEncoder().encode(`<p>${"word ".repeat(2000)}</p>`);
  const endless = makeResponse(200, "", { "content-type": "text/html" });
  endless.body = new ReadableStream({
    pull(controller) {
      pulled += chunk.length;
      controller.enqueue(chunk);
    },
  });
  endless.text = async () => {
    throw new Error("text() must not be used when a stream is available");
  };
  const report = await crawlRoutes(oneSitemapRoutes({ "https://example.com/": endless }), { maxBodyBytes: 100000 });
  assert.equal(report.pages[0].status, 200);
  assert.ok(pulled < 200000, `read ${pulled} bytes past a 100000-byte cap`);
  // Antigravity P1-7: without these, a reader that read nothing would also pass.
  assert.ok(pulled >= 100000, `stopped after ${pulled} bytes, before the cap`);
  assert.ok(report.pages[0].wordCount > 1000, "the streamed body was not analyzed");
});

test("hardening: binary sitemap entries are not downloaded into memory", async () => {
  let read = false;
  const pdf = makeResponse(200, "", { "content-type": "application/pdf" });
  pdf.text = async () => {
    read = true;
    return "%PDF";
  };
  const routes = oneSitemapRoutes(
    {
      "https://example.com/": makeResponse(200, makePageHtml(), { "content-type": "text/html" }),
      "https://example.com/report.pdf": pdf,
    },
    ["https://example.com/", "https://example.com/report.pdf"],
  );
  const report = await crawlRoutes(routes);
  assert.equal(read, false, "a PDF body was read");
  assert.ok(report.issues.some((i) => i.id === "non_html_in_sitemap"));
});

test("hardening: a redirect loop is a broken URL, not a passing redirect", async () => {
  const routes = oneSitemapRoutes({
    "https://example.com/": makeResponse(301, "", { location: "https://example.com/" }),
  });
  const report = await crawlRoutes(routes);
  assert.ok(report.issues.some((i) => i.id === "sitemap_broken_url"), JSON.stringify(report.issues.map((i) => i.id)));
  assert.equal(exitCodeFor(report, "critical"), 1);
});

test("hardening: an empty 200 HTML page is analyzed (missing title), not silently clean", async () => {
  const routes = oneSitemapRoutes({
    "https://example.com/": makeResponse(200, "", { "content-type": "text/html" }),
  });
  const report = await crawlRoutes(routes);
  assert.ok(report.issues.some((i) => i.id === "missing_title"));
});

test("hardening: a failed body read is an error, not an empty success", async () => {
  const broken = makeResponse(200, "", { "content-type": "text/html" });
  broken.text = async () => {
    throw new Error("socket hang up");
  };
  const report = await crawlRoutes(oneSitemapRoutes({ "https://example.com/": broken }));
  assert.equal(report.pages[0].status, 0);
  assert.ok(report.issues.some((i) => i.id === "sitemap_broken_url"));
});

test("hardening: commented-out markup does not count (no false noindex conflict)", () => {
  const html = makePageHtml({
    bodyExtra: '<!-- <meta name="robots" content="noindex"> <a href="/ghost">old</a> -->',
  }).replace("</head>", '<!-- <meta name="robots" content="noindex"> --></head>');
  const res = analyzePageHtml(html, "https://example.com/");
  assert.equal(res.metaNoindex, false);
  assert.ok(!res.internalLinks.includes("https://example.com/ghost"));
});

test("hardening: robots.txt rules for the crawler's own user-agent are honored", async () => {
  const routes = oneSitemapRoutes(
    {
      "https://example.com/robots.txt": makeResponse(
        200,
        "User-agent: *\nAllow: /\n\nUser-agent: seo-superpower-crawler\nDisallow: /private\n",
      ),
      "https://example.com/": makeResponse(200, makePageHtml(), { "content-type": "text/html" }),
      "https://example.com/private": makeResponse(200, makePageHtml({ canonical: "https://example.com/private" })),
    },
    ["https://example.com/", "https://example.com/private"],
  );
  const report = await crawlRoutes(routes);
  assert.ok(report.issues.some((i) => i.id === "sitemap_robots_conflict"));
});

test("hardening: a gzip-compressed sitemap file is decompressed", async () => {
  const xml = "<urlset><url><loc>https://example.com/</loc><lastmod>2026-11-01</lastmod></url></urlset>";
  const gz = makeResponse(200, "", { "content-type": "application/gzip" });
  const bytes = zlib.gzipSync(Buffer.from(xml));
  gz.arrayBuffer = async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
  gz.text = async () => bytes.toString("latin1");
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml.gz\n"),
    "https://example.com/sitemap.xml.gz": gz,
    "https://example.com/": makeResponse(200, makePageHtml(), { "content-type": "text/html" }),
  };
  const report = await crawlRoutes(routes);
  assert.equal(report.summary.totalUrlsCrawled, 1);
});

test("hardening: namespace-prefixed sitemaps parse", () => {
  const xml =
    '<sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:url><sm:loc>https://example.com/a</sm:loc><sm:lastmod>2026-11-01</sm:lastmod></sm:url></sm:urlset>';
  const parsed = extractSitemapXml(xml);
  assert.equal(parsed.kind, "urlset");
  assert.deepEqual(parsed.entries, [{ loc: "https://example.com/a", lastmod: "2026-11-01" }]);
  const idx = extractSitemapXml(
    '<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:sitemap><sm:loc>https://example.com/s1.xml</sm:loc></sm:sitemap></sm:sitemapindex>',
  );
  assert.equal(idx.kind, "index");
  assert.deepEqual(idx.locs, ["https://example.com/s1.xml"]);
});

test("hardening: relative links resolve against <base href>", () => {
  const html = makePageHtml({ links: ["start"] }).replace("<head>", '<head><base href="/docs/">');
  const res = analyzePageHtml(html, "https://example.com/guide/intro");
  assert.ok(res.internalLinks.includes("https://example.com/docs/start"), JSON.stringify(res.internalLinks));
});

test("hardening: impossible calendar dates are invalid lastmod", () => {
  assert.equal(parseLastmod("2026-02-31"), null);
  assert.equal(parseLastmod("2026-13-01"), null);
  assert.equal(parseLastmod("2026-02-30T10:00:00Z"), null);
  assert.ok(parseLastmod("2024-02-29") !== null, "a real leap day stays valid");
});

test("hardening: not_in_sitemap lists each page once and skips query-string views", async () => {
  // nodejs.org: /blog/x and /en/blog/x both land on /en/blog/x (listed twice).
  // astro.build: /integrations/?search=&categories[]=adapters is a filtered view.
  const page = (canonical) =>
    makeResponse(200, makePageHtml({ canonical }), { "content-type": "text/html" });
  const routes = oneSitemapRoutes({
    "https://example.com/": makeResponse(
      200,
      makePageHtml({ links: ["/blog/x", "/en/blog/x", "/list?search=&cat=adapters", "/post?p=123"] }),
      { "content-type": "text/html" },
    ),
    "https://example.com/blog/x": makeResponse(307, "", { location: "/en/blog/x" }),
    "https://example.com/en/blog/x": page("https://example.com/en/blog/x"),
    // A filtered view names the base listing as canonical: not a page of its own.
    "https://example.com/list?search=&cat=adapters": page("https://example.com/list"),
    // A query-routed page that names itself canonical IS a page (Antigravity P2).
    "https://example.com/post?p=123": page("https://example.com/post?p=123"),
  });
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const gaps = report.issues.find((i) => i.id === "not_in_sitemap");
  assert.deepEqual(gaps && gaps.urls.sort(), ["https://example.com/en/blog/x", "https://example.com/post?p=123"]);
});

test("hardening: a 404 on /docs is reported even though /docs/ is a healthy sitemap page", async () => {
  // Codex #5: slash-normalized keys merged /docs and /docs/, so the 404 was never fetched.
  const routes = oneSitemapRoutes(
    {
      "https://example.com/": makeResponse(200, makePageHtml({ links: ["/docs/", "/docs"] }), {
        "content-type": "text/html",
      }),
      "https://example.com/docs/": makeResponse(
        200,
        makePageHtml({ canonical: "https://example.com/docs/", links: ["/"] }),
        { "content-type": "text/html" },
      ),
    },
    ["https://example.com/", "https://example.com/docs/"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const broken = report.issues.find((i) => i.id === "broken_internal_link");
  assert.ok(broken, JSON.stringify(report.issues.map((i) => i.id)));
  assert.ok(broken.urls.some((u) => u.includes("-> https://example.com/docs (HTTP 404)")), JSON.stringify(broken.urls));
  assert.ok(!broken.urls.some((u) => u.includes("/docs/ ")), "the healthy /docs/ link is not blamed");
});

test("hardening: redirects are not followed into robots-disallowed paths or off-site", async () => {
  // Codex #10: robots.txt was checked only on the first URL, never on redirect hops.
  const fetched = [];
  const routes = oneSitemapRoutes(
    {
      "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nDisallow: /private\n"),
      "https://example.com/": makeResponse(200, makePageHtml({ links: ["/jump", "/chat"] }), {
        "content-type": "text/html",
      }),
      "https://example.com/go": makeResponse(301, "", { location: "/private/page" }),
      "https://example.com/jump": makeResponse(301, "", { location: "/private/other" }),
      "https://example.com/private/page": makeResponse(200, makePageHtml()),
      "https://example.com/private/other": makeResponse(200, makePageHtml()),
      "https://example.com/chat": makeResponse(302, "", { location: "https://chat.example.net/invite" }),
      "https://chat.example.net/invite": makeResponse(200, makePageHtml()),
    },
    ["https://example.com/", "https://example.com/go"],
  );
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    maxLinkProbes: 10,
    now: Date.parse("2026-11-22T00:00:00Z"),
    fetchImpl: async (url) => {
      fetched.push(url);
      return routes[url] || makeResponse(404);
    },
  });
  assert.ok(!fetched.some((u) => u.includes("/private/")), `fetched a disallowed path: ${fetched}`);
  assert.ok(!fetched.some((u) => u.includes("chat.example.net")), "followed a redirect off-site");
  const conflicts = report.issues.find((i) => i.id === "sitemap_robots_conflict");
  assert.ok(conflicts && conflicts.urls.some((u) => u.startsWith("https://example.com/go")), JSON.stringify(report.issues));
  // The off-site shortlink is still reported as a redirecting link.
  const redirects = report.issues.find((i) => i.id === "internal_link_redirect");
  assert.ok(redirects && redirects.urls.some((u) => u.includes("https://example.com/chat")));
  assert.ok(!report.issues.some((i) => i.id === "broken_internal_link"), "a robots-blocked hop is not a broken link");
});

test("hardening: --baseline sees a page joining a duplicate-title group", () => {
  // Codex #11: the page list sat inside the stripped "(N pages: ...)" annotation.
  const mk = (pages) => ({
    summary: { origin: "https://example.com" },
    issues: [
      {
        severity: "critical",
        id: "duplicate_title",
        urls: [`"Same Title" (${pages.length} pages: ${pages.slice(0, 3).join(", ")})`],
        members: pages.map((p) => `"Same Title" :: ${p}`),
      },
    ],
  });
  const before = mk(["https://example.com/a", "https://example.com/b"]);
  const after = mk(["https://example.com/a", "https://example.com/b", "https://example.com/c"]);
  const d = diffReports(before, after);
  assert.equal(d.introduced.length, 1, JSON.stringify(d));
  assert.match(d.introduced[0].item, /example\.com\/c/);
  assert.equal(exitCodeFor({ issues: after.issues, diff: d }, "regression"), 1);
});

test("hardening: --baseline against a pre-members report does not invent changes", () => {
  const old = {
    summary: {},
    issues: [{ severity: "critical", id: "duplicate_title", urls: ['"Same Title" (2 pages: https://example.com/a, https://example.com/b)'] }],
  };
  const cur = {
    summary: {},
    issues: [
      {
        severity: "critical",
        id: "duplicate_title",
        urls: ['"Same Title" (2 pages: https://example.com/a, https://example.com/b)'],
        members: ['"Same Title" :: https://example.com/a', '"Same Title" :: https://example.com/b'],
      },
    ],
  };
  const d = diffReports(old, cur);
  assert.equal(d.introduced.length + d.resolved.length, 0, JSON.stringify(d));
});

test("hardening: a URL ending in (draft) keeps its identity in --baseline", () => {
  // Codex #12: the annotation stripper also ate parentheses that belong to the URL.
  assert.notEqual(issueItemKey("https://example.com/post(draft)"), issueItemKey("https://example.com/post"));
  assert.equal(issueItemKey("https://example.com/post (72 chars)"), "https://example.com/post");
});

// ---------------------------------------------------------------------------
// Antigravity review of the hardening (2026-12-01).
// ---------------------------------------------------------------------------

const html = (opts) => makeResponse(200, makePageHtml(opts), { "content-type": "text/html" });

test("agy P1-1: a link to a robots-blocked sitemap URL is not a broken link", async () => {
  const routes = oneSitemapRoutes(
    {
      "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nDisallow: /private\n"),
      "https://example.com/": html({ links: ["/go", "/private/x"] }),
      "https://example.com/go": makeResponse(301, "", { location: "/private/page" }),
    },
    ["https://example.com/", "https://example.com/go", "https://example.com/private/x"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  assert.ok(!report.issues.some((i) => i.id === "broken_internal_link"), JSON.stringify(report.issues));
  assert.ok(report.issues.some((i) => i.id === "sitemap_robots_conflict"));
});

test("agy P1-2/P1-5: orphan and sitemap-gap checks skip when a child sitemap failed or was cut off", async () => {
  const base = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      "<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap><sitemap><loc>https://example.com/s2.xml</loc></sitemap></sitemapindex>",
    ),
    "https://example.com/s1.xml": makeResponse(
      200,
      "<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/lonely</loc></url></urlset>",
    ),
    "https://example.com/s2.xml": makeResponse(500, ""),
    "https://example.com/": html({ links: ["/elsewhere"] }),
    "https://example.com/lonely": html({ canonical: "https://example.com/lonely" }),
    "https://example.com/elsewhere": html({ canonical: "https://example.com/elsewhere" }),
  };
  const report = await crawlRoutes(base, { maxLinkProbes: 10 });
  const ids = new Set(report.issues.map((i) => i.id));
  assert.ok(!ids.has("orphan_page"), "s2.xml failed, so the link graph is incomplete");
  assert.ok(!ids.has("not_in_sitemap"), "/elsewhere may be listed in the unread s2.xml");
  assert.match(report.summary.orphanCheck, /^skipped/);
  assert.match(formatTerminal(report), /not-in-sitemap check skipped|skipped \(sitemap only partly read\)/);
  assert.match(formatMarkdown(report), /skipped \(sitemap only partly read\)/);

  // A sitemap cut off at the byte cap is incomplete too.
  const big = oneSitemapRoutes({ "https://example.com/": html({ links: ["/elsewhere"] }) }, [
    "https://example.com/",
    ...Array.from({ length: 300 }, (_, i) => `https://example.com/p${i}`),
  ]);
  const cut = await crawlRoutes(big, { maxBodyBytes: 4000, maxPages: 1 });
  assert.equal(cut.summary.sitemapComplete, false);
});

test("agy P1-3: /docs/ linking to a broken /docs is reported", async () => {
  const routes = oneSitemapRoutes(
    { "https://example.com/": html({ links: ["/docs/"] }), "https://example.com/docs/": html({ canonical: "https://example.com/docs/", links: ["/", "/docs"] }) },
    ["https://example.com/", "https://example.com/docs/"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const broken = report.issues.find((i) => i.id === "broken_internal_link");
  assert.ok(broken && broken.urls.some((u) => u.startsWith("https://example.com/docs/ -> https://example.com/docs ")), JSON.stringify(report.issues));
});

test("agy P1-4: an unprobed /docs/ does not inherit the 404 of a listed /docs", async () => {
  const routes = oneSitemapRoutes(
    { "https://example.com/": html({ links: ["/docs/"] }), "https://example.com/docs": makeResponse(404, "") },
    ["https://example.com/", "https://example.com/docs"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 0 });
  const broken = report.issues.find((i) => i.id === "broken_internal_link");
  assert.ok(!broken, JSON.stringify(broken));
});

test("agy P1-6: apex and www count as one site for sitemap gaps", async () => {
  // robots.txt answers on the apex; pages live on www.
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      "<urlset><url><loc>https://www.example.com/</loc></url><url><loc>https://example.com/listed</loc></url></urlset>",
    ),
    "https://www.example.com/": html({ canonical: "https://www.example.com/", links: ["/hidden", "/listed"] }),
    "https://example.com/listed": makeResponse(301, "", { location: "https://www.example.com/listed" }),
    "https://www.example.com/listed": html({ canonical: "https://www.example.com/listed" }),
    "https://www.example.com/hidden": html({ canonical: "https://www.example.com/hidden" }),
  };
  const report = await crawlRoutes(routes, { maxLinkProbes: 10, maxPages: 1 });
  const gaps = report.issues.find((i) => i.id === "not_in_sitemap");
  assert.deepEqual(gaps && gaps.urls, ["https://www.example.com/hidden"], JSON.stringify(report.issues));
});

test("agy P2: redirects to another protocol or port are off-site", async () => {
  const fetched = [];
  const routes = oneSitemapRoutes({
    "https://example.com/": html({ links: ["/a", "/b"] }),
    "https://example.com/a": makeResponse(302, "", { location: "ftp://example.com/file" }),
    "https://example.com/b": makeResponse(302, "", { location: "https://example.com:8443/admin" }),
  });
  const report = await runSiteCrawl("https://example.com", {
    delayMs: 0,
    maxLinkProbes: 10,
    fetchImpl: async (url) => {
      fetched.push(url);
      return routes[url] || makeResponse(404);
    },
  });
  assert.ok(!fetched.some((u) => u.startsWith("ftp:") || u.includes(":8443")), fetched.join(" "));
  assert.ok(!report.issues.some((i) => i.id === "broken_internal_link"), JSON.stringify(report.issues));
});

test("agy P2: a page's octet-stream download is not buffered, and a 503 keeps its status when the body fails", async () => {
  let read = false;
  const bin = makeResponse(200, "", { "content-type": "application/octet-stream" });
  bin.text = async () => {
    read = true;
    return "x";
  };
  const flaky = makeResponse(503, "", { "content-type": "text/html" });
  flaky.text = async () => {
    throw new Error("reset");
  };
  const routes = oneSitemapRoutes(
    { "https://example.com/": html(), "https://example.com/app.bin": bin, "https://example.com/flaky": flaky },
    ["https://example.com/", "https://example.com/app.bin", "https://example.com/flaky"],
  );
  const report = await crawlRoutes(routes);
  assert.equal(read, false);
  const broken = report.issues.find((i) => i.id === "sitemap_broken_url");
  assert.ok(broken.urls.some((u) => u.startsWith("https://example.com/flaky (HTTP 503")), JSON.stringify(broken.urls));
});

test("agy P2: new error messages keep --baseline keys stable (no nested parentheses)", async () => {
  const stalled = makeResponse(200, "", { "content-type": "text/html" });
  stalled.text = () => new Promise(() => {});
  const loop = makeResponse(301, "", { location: "https://example.com/loop" });
  const report = await crawlRoutes(
    oneSitemapRoutes({ "https://example.com/": stalled, "https://example.com/loop": loop }, ["https://example.com/", "https://example.com/loop"]),
    { timeoutMs: 50 },
  );
  const broken = report.issues.find((i) => i.id === "sitemap_broken_url");
  for (const u of broken.urls) assert.match(issueItemKey(u), /^https:\/\/example\.com\/(loop)?$/, u);
});

test("agy re-review: a link to a redirect loop is broken, not 'link straight to the final URL'", async () => {
  // A healthy page must actually link the loop, or this proves nothing.
  const routes = oneSitemapRoutes(
    {
      "https://example.com/": html({ links: ["/loop", "/spin"] }),
      "https://example.com/loop": makeResponse(301, "", { location: "https://example.com/loop" }),
      "https://example.com/spin": makeResponse(301, "", { location: "https://example.com/spin" }),
    },
    ["https://example.com/", "https://example.com/loop"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const ids = report.issues.map((i) => i.id);
  assert.ok(ids.includes("broken_internal_link"), JSON.stringify(ids));
  assert.ok(!ids.includes("internal_link_redirect"), JSON.stringify(report.issues));
});

test("agy re-review: two redirecting forms of one URL are both reported", async () => {
  const routes = oneSitemapRoutes(
    {
      "https://example.com/": html({ links: ["/old", "/old/", "/new"] }),
      "https://example.com/old": makeResponse(301, "", { location: "/new" }),
      "https://example.com/old/": makeResponse(301, "", { location: "/new" }),
      "https://example.com/new": html({ canonical: "https://example.com/new" }),
    },
    ["https://example.com/", "https://example.com/new"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const red = report.issues.find((i) => i.id === "internal_link_redirect");
  assert.equal(red && red.urls.length, 2, JSON.stringify(red));
});

test("agy re-review: a redirect chain that runs out of hops does not mark its last target broken", async () => {
  const hops = {};
  for (let i = 0; i < 7; i++) hops[`https://example.com/r${i}`] = makeResponse(301, "", { location: `/r${i + 1}` });
  const routes = oneSitemapRoutes(
    {
      ...hops,
      "https://example.com/": html({ links: ["/r6"] }),
      "https://example.com/r6": html({ canonical: "https://example.com/r6" }),
    },
    // /r6 is crawled first (200); /r0 then runs out of hops at /r6 and must not overwrite it.
    ["https://example.com/", "https://example.com/r6", "https://example.com/r0"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const broken = report.issues.find((i) => i.id === "broken_internal_link");
  assert.ok(!broken, JSON.stringify(broken));
});

test("agy re-review: terminal and Markdown print the skipped gap check, not 0", async () => {
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(
      200,
      "<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap><sitemap><loc>https://example.com/s2.xml</loc></sitemap></sitemapindex>",
    ),
    "https://example.com/s1.xml": makeResponse(200, "<urlset><url><loc>https://example.com/</loc></url></urlset>"),
    "https://example.com/s2.xml": makeResponse(500, ""),
    "https://example.com/": html(),
  };
  const report = await crawlRoutes(routes);
  assert.match(formatTerminal(report), /Link probes:.*not-in-sitemap check skipped \(sitemap only partly read\)/);
  assert.doesNotMatch(formatTerminal(report), /0 indexable but not in sitemap/);
  assert.match(formatMarkdown(report), /\| Indexable pages missing from sitemap \| skipped \(sitemap only partly read\) \|/);
});

test("agy P2: '<!--' inside a script does not swallow the page; base href skips a <base> without href", () => {
  const page = makePageHtml({ links: ["start"] })
    .replace("<head>", '<head><base target="_blank"><base href="/docs/"><script>var s = "<!--";</script>')
    .replace("</body>", "<!-- note --></body>");
  const res = analyzePageHtml(page, "https://example.com/guide/x");
  assert.ok(res.title.length > 0, "title was swallowed");
  assert.ok(res.internalLinks.includes("https://example.com/docs/start"), JSON.stringify(res.internalLinks));
});

test("agy P2: tracking parameters do not hide a sitemap gap", async () => {
  const routes = oneSitemapRoutes({
    "https://example.com/": html({ links: ["/new-guide?utm_source=nav"] }),
    "https://example.com/new-guide?utm_source=nav": html({ canonical: "https://example.com/new-guide" }),
  });
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const gaps = report.issues.find((i) => i.id === "not_in_sitemap");
  assert.ok(gaps && gaps.urls.length === 1, JSON.stringify(report.issues));
});

test("agy P2: duplicate-title members do not churn when the first page's casing changes", async () => {
  const mk = async (firstTitle) => {
    const routes = oneSitemapRoutes(
      {
        "https://example.com/": html({ title: firstTitle, canonical: "https://example.com/" }),
        "https://example.com/b": html({ title: "Shared Title For Two Pages Here", canonical: "https://example.com/b" }),
      },
      ["https://example.com/", "https://example.com/b"],
    );
    return crawlRoutes(routes);
  };
  const before = await mk("Shared Title For Two Pages Here");
  const after = await mk("SHARED TITLE FOR TWO PAGES HERE");
  const d = diffReports(before, after);
  assert.equal(d.introduced.filter((x) => x.id === "duplicate_title").length, 0, JSON.stringify(d.introduced));
});

test("deferred: a browser-style --user-agent matches robots.txt by its bot token", async () => {
  // "Mozilla/5.0 (compatible; Googlebot/2.1; ...)" is Googlebot, not "Mozilla".
  const routes = oneSitemapRoutes(
    {
      "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nDisallow: /private\n"),
      "https://example.com/": html(),
      "https://example.com/private": html({ canonical: "https://example.com/private" }),
    },
    ["https://example.com/", "https://example.com/private"],
  );
  const report = await crawlRoutes(routes, {
    userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  });
  assert.ok(report.issues.some((i) => i.id === "sitemap_robots_conflict"), JSON.stringify(report.issues.map((i) => i.id)));
});

test("product crawl: a sitemap URL redirecting to the homepage with a query is not an orphan", async () => {
  // scoutsplus.org: /premium -> /?winddown=1, whose canonical is the home page.
  const routes = oneSitemapRoutes(
    {
      "https://example.com/": html({ canonical: "https://example.com/", links: ["/about"] }),
      "https://example.com/about": html({ canonical: "https://example.com/about", links: ["/"] }),
      "https://example.com/premium": makeResponse(307, "", { location: "/?winddown=1" }),
      "https://example.com/?winddown=1": html({ canonical: "https://example.com/", links: ["/about"] }),
    },
    ["https://example.com/", "https://example.com/about", "https://example.com/premium"],
  );
  const report = await crawlRoutes(routes);
  const orphans = report.issues.find((i) => i.id === "orphan_page");
  assert.ok(!orphans, JSON.stringify(orphans));
  assert.ok(report.issues.some((i) => i.id === "sitemap_redirect"), "the redirecting sitemap entry is still reported");
});

test("product crawl: prefilled ?query links to a sitemap page are not duplicate-URL links", async () => {
  // vibecrafting.ai: /design?prompt=... canonicalizes to /design on purpose.
  const routes = oneSitemapRoutes(
    {
      "https://example.com/": html({ links: ["/design?prompt=bookshelf", "/old-design"] }),
      "https://example.com/design": html({ canonical: "https://example.com/design", links: ["/"] }),
      "https://example.com/design?prompt=bookshelf": html({ canonical: "https://example.com/design" }),
      "https://example.com/old-design": html({ canonical: "https://example.com/design" }),
    },
    ["https://example.com/", "https://example.com/design"],
  );
  const report = await crawlRoutes(routes, { maxLinkProbes: 10 });
  const dup = report.issues.find((i) => i.id === "internal_link_non_canonical");
  assert.ok(dup, "a different path that canonicalizes elsewhere is still a duplicate link");
  assert.deepEqual(dup.urls.map((u) => u.split(" -> ")[1].split(" ")[0]), ["https://example.com/old-design"]);
});

test("product crawl: a non-self canonical names the URL actually served", async () => {
  // scoutsplus.org: sitemap lists the apex, it 307s to www, canonical names the apex.
  const routes = {
    "https://example.com/robots.txt": makeResponse(200, "User-agent: *\nAllow: /\n"),
    "https://example.com/sitemap.xml": makeResponse(200, "<urlset><url><loc>https://example.com/about</loc></url></urlset>"),
    "https://example.com/about": makeResponse(307, "", { location: "https://www.example.com/about" }),
    "https://www.example.com/about": html({ canonical: "https://example.com/about" }),
  };
  const report = await crawlRoutes(routes);
  const ns = report.issues.find((i) => i.id === "non_self_canonical");
  assert.ok(ns, JSON.stringify(report.issues.map((i) => i.id)));
  assert.match(ns.urls[0], /served from https:\/\/www\.example\.com\/about/);
  assert.equal(issueItemKey(ns.urls[0]), "https://example.com/about -> https://example.com/about");
});

test("hardening: a new build timestamp is not a uniform_lastmod regression", () => {
  const mk = (ts) => ({
    summary: {},
    issues: [{ severity: "warning", id: "uniform_lastmod", urls: [`24 of 24 pages share lastmod=${ts}`] }],
  });
  const d = diffReports(mk("2026-11-01T00:00:00Z"), mk("2026-11-30T23:47:42.796Z"));
  assert.equal(d.introduced.length, 0, JSON.stringify(d));
  assert.equal(d.resolved.length, 0, JSON.stringify(d));
});

// ---------------------------------------------------------------------------
// The crawler only ever requests the site it was given.
// ---------------------------------------------------------------------------

const INTERNAL = "http://169.254.169.254/latest/meta-data/";

async function crawlRecording(routes, options = {}) {
  const fetched = [];
  const run = runSiteCrawl("https://example.com", {
    delayMs: 0,
    maxLinkProbes: 10,
    ...options,
    fetchImpl: async (url) => {
      fetched.push(url);
      return routes[url] || makeResponse(404);
    },
  });
  const [out] = await Promise.allSettled([run]);
  const elsewhere = fetched.filter((u) => !/^https:\/\/(www\.)?example\.com\//.test(u));
  return { report: out.value, error: out.reason, fetched, elsewhere };
}

const urlsetOf = (...locs) => makeResponse(200, `<urlset>${locs.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`);
const indexOf = (...locs) =>
  makeResponse(200, `<sitemapindex>${locs.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`);

test("same site only: a page URL on another host is reported, never fetched", async () => {
  const { report, elsewhere } = await crawlRecording(
    oneSitemapRoutes({ "https://example.com/": html() }, ["https://example.com/", INTERNAL, "https://example.com:8443/admin"]),
  );
  assert.deepEqual(elsewhere, []);
  const issue = report.issues.find((i) => i.id === "sitemap_offsite_url");
  assert.deepEqual(issue.urls, [INTERNAL, "https://example.com:8443/admin"]);
  assert.ok(!report.issues.some((i) => i.id === "sitemap_broken_url"), "not fetched is not broken");
});

test("same site only: a child sitemap on another host is not fetched", async () => {
  const { report, elsewhere } = await crawlRecording({
    ...oneSitemapRoutes({ "https://example.com/": html() }),
    "https://example.com/sitemap.xml": indexOf("https://example.com/pages.xml", INTERNAL),
    "https://example.com/pages.xml": urlsetOf("https://example.com/"),
  });
  assert.deepEqual(elsewhere, []);
  assert.equal(report.summary.sitemapComplete, false);
  assert.ok(report.issues.some((i) => i.id === "sitemap_fetch_error" && i.urls.some((t) => t.includes(INTERNAL))));
});

test("same site only: a robots.txt Sitemap line on another host is not fetched", async () => {
  const { error, elsewhere } = await crawlRecording({
    "https://example.com/robots.txt": makeResponse(200, `User-agent: *\nAllow: /\nSitemap: ${INTERNAL}\n`),
  });
  assert.deepEqual(elsewhere, []);
  assert.match(error.message, /another host/);
});

test("same site only: robots.txt and sitemap redirects to another host are not followed", async () => {
  const away = makeResponse(302, "", { location: INTERNAL });
  const robots = await crawlRecording({ "https://example.com/robots.txt": away });
  assert.deepEqual(robots.elsewhere, []);
  assert.match(robots.error.message, /redirects to another site/);

  const sitemap = await crawlRecording({ "https://example.com/sitemap.xml": away });
  assert.deepEqual(sitemap.elsewhere, []);
  assert.match(sitemap.error.message, /redirects to another host/);
});

test("same site only: a link to another port of the same host is not probed", async () => {
  const { elsewhere } = await crawlRecording(
    oneSitemapRoutes({ "https://example.com/": html({ links: ["https://example.com:8443/admin"] }) }),
  );
  assert.deepEqual(elsewhere, []);
});

test("same site only: a sitemap host the person names with --sitemap is read, its other hosts are not", async () => {
  const cdn = "https://cdn.example.net/sitemap.xml";
  const { report, elsewhere } = await crawlRecording(
    {
      ...oneSitemapRoutes({ "https://example.com/": html() }),
      [cdn]: indexOf("https://cdn.example.net/pages.xml", INTERNAL),
      "https://cdn.example.net/pages.xml": urlsetOf("https://example.com/", "https://cdn.example.net/page"),
    },
    { sitemap: cdn },
  );
  assert.deepEqual(elsewhere, [cdn, "https://cdn.example.net/pages.xml"]);
  assert.equal(report.pages.length, 1);
});
