#!/usr/bin/env node
"use strict";

/**
 * scripts/site-crawl.js — deterministic site-wide sitemap & internal link crawler.
 *
 * Zero dependencies, pure Node.js stdlib (Node 18+).
 * Complements baseline-check.js (Pass A, single-page) with Pass B: crawls every URL
 * in sitemap.xml (including <sitemapindex>) while honoring robots.txt and rate limits.
 *
 * Detects site-wide issues invisible to single-page checks:
 *   - Broken (4xx/5xx) and redirecting (3xx) URLs listed in sitemap.xml
 *   - Sitemap + noindex / robots.txt disallow conflicts
 *   - Duplicate <title> and duplicate <meta name="description"> across pages
 *   - Title / meta description length outliers
 *   - Missing, relative, or non-self <link rel="canonical">
 *   - Missing / multiple <h1>, thin pages, and JS-only client shells
 *   - Open Graph (og:title, og:description, og:image) gaps
 *   - Per-page JSON-LD schema validation (reuses scripts/schema-check.js)
 *   - Internal link graph: orphan sitemap pages (0 inbound links) & broken internal links
 *   - Off-sitemap link probes: broken targets, redirecting links, links to duplicate
 *     URLs (index.html aliases), and indexable pages missing from the sitemap
 *   - Sitemap <lastmod>: missing / invalid / future / older than JSON-LD dateModified /
 *     one build timestamp on every entry
 *   - --baseline diff against an earlier --json report (fixed / new / unchanged)
 *
 * Usage:
 *   node scripts/site-crawl.js <url> [options]
 *     --sitemap <url>       Explicit sitemap URL (default: from robots.txt or /sitemap.xml)
 *     --max-pages <n>       Maximum pages to crawl (default: 200)
 *     --concurrency <n>     Concurrent fetches (default: 4)
 *     --delay <ms>          Delay between requests per worker in ms (default: 100)
 *     --timeout <ms>        Per-request timeout in ms (default: 10000)
 *     --user-agent <ua>     Custom User-Agent (default: seo-superpower-crawler/0.6)
 *     --markdown            Render GitHub-flavored Markdown audit report
 *     --json                Render machine-readable JSON report
 *     --max-link-probes <n> Off-sitemap internal links to check (default: 100; 0 disables)
 *     --baseline <file>     Diff against an earlier --json report (fixed / new findings)
 *     --fail-on <mode>      critical (default) | warning | regression | never
 *     --help, -h            Print usage
 *
 * Exit codes:
 *   0 — Clean crawl (0 critical issues)
 *   1 — Critical SEO issues found
 *   2 — Bad arguments, unreachable origin, or empty/unparseable sitemap
 */

const zlib = require("node:zlib");
const { parseRobots, isAllowed, normalizeUrl } = require("./baseline-check.js");
const { validateJsonLd } = require("./schema-check.js");

const DEFAULT_UA = "seo-superpower-crawler/0.6 (+https://github.com/benskamps/seo-superpower)";
const DEFAULT_MAX_PAGES = 200;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_DELAY_MS = 100;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_REDIRECT_HOPS = 5;
const DEFAULT_MAX_LINK_PROBES = 100;
// The sitemap is read in full (not just the first --max-pages URLs) so that
// "is this page in the sitemap?" is answered against the whole list. These
// caps bound that read on very large sites (50,000 is the per-file limit in
// the sitemaps.org protocol); past them the sitemap set is marked incomplete
// and not_in_sitemap is skipped rather than guessed.
const MAX_SITEMAP_URLS = 50000;
const MAX_SITEMAP_FILES = 50;
// Byte cap per response body. 52 MB covers the sitemaps.org per-file limit
// (50 MB uncompressed); HTML pages are far below it.
const DEFAULT_MAX_BODY_BYTES = 52 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const UNIFORM_LASTMOD_MIN_URLS = 10;
const UNIFORM_LASTMOD_SHARE = 0.9;

const TITLE_MIN = 20;
const TITLE_MAX = 60;
const DESC_MIN = 50;
const DESC_MAX = 160;
const THIN_WORDS = 150;
const CLIENT_SHELL_WORDS = 30;

const STATIC_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|pdf|zip|gz|tar|mp4|mp3|webm|woff2?|ttf|eot|css|js|mjs|json|xml|txt|rss|atom)$/i;

// ---------------------------------------------------------------------------
// HTML & URL helpers
// ---------------------------------------------------------------------------

function decodeEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function parseAttributes(tag) {
  const attrs = Object.create(null);
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip the tag name itself
  const firstSpace = tag.search(/\s/);
  if (firstSpace === -1) return attrs;
  const rest = tag.slice(firstSpace);
  let m;
  while ((m = re.exec(rest)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function canonicalizeUrlForCompare(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    // Normalize trailing slash on non-root paths only for comparison?
    // Actually keep trailing slash exact EXCEPT root "" vs "/" which URL normalizes to "/".
    return u.toString();
  } catch {
    return String(rawUrl || "").trim();
  }
}

function normalizeGraphKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    // Strip common tracking query params so ?utm_source=... doesn't break link matching
    for (const key of [...u.searchParams.keys()]) {
      if (/^(?:utm_|ref$|fbclid$|gclid$)/i.test(key)) {
        u.searchParams.delete(key);
      }
    }
    // Normalize trailing slash on path (except root)
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return String(rawUrl || "").trim();
  }
}

// apex and www are one site (example.com and www.example.com).
function bareHostOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function sameSite(urlA, urlB) {
  const a = bareHostOf(urlA);
  return Boolean(a) && a === bareHostOf(urlB);
}

// The one answer to "may the crawler request this address?": same site (apex and
// www are one), http or https, same port. Another scheme or port is another
// service, even on the same hostname; http <-> https on default ports is not.
function isOnSite(rawUrl, siteOrigin) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return u.port === new URL(siteOrigin).port && sameSite(rawUrl, siteOrigin);
  } catch {
    return false;
  }
}

// Graph key with the www/apex difference removed, for sitemap membership.
function siteKey(rawUrl) {
  const key = normalizeGraphKey(rawUrl);
  try {
    const u = new URL(key);
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    return u.toString();
  } catch {
    return key;
  }
}

function hasQuery(rawUrl) {
  try {
    return new URL(rawUrl).search.length > 1;
  } catch {
    return false;
  }
}

function sameUrlString(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    return u.toString();
  } catch {
    return String(rawUrl || "").trim();
  }
}

function isSameHost(urlA, urlB) {
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    return a.hostname.toLowerCase() === b.hostname.toLowerCase();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sitemap XML parsing (handles <urlset> and <sitemapindex>)
// ---------------------------------------------------------------------------

function extractSitemapXml(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trim()) {
    return { kind: "empty", locs: [] };
  }
  // <sm:urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"> is the
  // same document as <urlset>. Drop only the prefix bound to the sitemap
  // namespace, so extension elements like <image:loc> never pose as <loc>.
  const nsPrefix = xmlText.match(/xmlns:([A-Za-z_][\w.-]*)\s*=\s*["']https?:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9\/?["']/i);
  if (nsPrefix) {
    const p = nsPrefix[1].replace(/[.]/g, "[.]");
    xmlText = xmlText.replace(new RegExp(`<(/?)${p}:`, "g"), "<$1");
  }
  const isIndex = /<sitemapindex[\s>]/i.test(xmlText);
  const isUrlset = /<urlset[\s>]/i.test(xmlText);
  if (!isIndex && !isUrlset) {
    return { kind: "invalid", locs: [] };
  }
  const unwrap = (s) => decodeEntities(String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).trim();
  const locs = [];
  const entries = [];
  // Walk each <url>/<sitemap> block so <lastmod> stays attached to its own <loc>.
  const blockRe = isIndex ? /<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi : /<url\b[^>]*>([\s\S]*?)<\/url>/gi;
  let b;
  while ((b = blockRe.exec(xmlText)) !== null) {
    const locMatch = b[1].match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
    if (!locMatch) continue;
    const loc = unwrap(locMatch[1]);
    if (!loc) continue;
    const lastmodMatch = b[1].match(/<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/i);
    locs.push(loc);
    entries.push({ loc, lastmod: lastmodMatch ? unwrap(lastmodMatch[1]) : null });
  }
  if (entries.length === 0) {
    // Fallback for malformed sitemaps that put bare <loc> elements in the root.
    const re = /<loc\b[^>]*>([\s\S]*?)<\/loc>/gi;
    let m;
    while ((m = re.exec(xmlText)) !== null) {
      const raw = unwrap(m[1]);
      if (raw) {
        locs.push(raw);
        entries.push({ loc: raw, lastmod: null });
      }
    }
  }
  return { kind: isIndex ? "index" : "urlset", locs, entries };
}

// W3C Datetime (the sitemap protocol's lastmod format): YYYY, YYYY-MM, YYYY-MM-DD,
// or a full date-time with a timezone designator.
const W3C_DATETIME_RE =
  /^\d{4}(?:-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?)?)?$/;

function parseLastmod(raw) {
  if (!raw || !W3C_DATETIME_RE.test(raw)) return null;
  // Date.parse rolls impossible dates forward (2026-02-31 becomes March 3),
  // so check the calendar fields before trusting it.
  const month = raw.length >= 7 ? Number(raw.slice(5, 7)) : 1;
  const day = raw.length >= 10 ? Number(raw.slice(8, 10)) : 1;
  const year = Number(raw.slice(0, 4));
  if (month < 1 || month > 12) return null;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > daysInMonth) return null;
  if (raw.length > 10) {
    const hh = Number(raw.slice(11, 13));
    const mi = Number(raw.slice(14, 16));
    const ss = raw.length > 16 && raw[16] === ":" ? Number(raw.slice(17, 19)) : 0;
    if (hh > 23 || mi > 59 || ss > 59) return null;
  }
  const t = Date.parse(raw.length === 4 ? `${raw}-01-01` : raw.length === 7 ? `${raw}-01` : raw);
  return Number.isFinite(t) ? t : null;
}

// robots.txt matches groups by product token: "seo-superpower-crawler/0.6 (+url)"
// is the "seo-superpower-crawler" agent. Browser-style strings name the bot
// inside the comment: "Mozilla/5.0 (compatible; Googlebot/2.1; +url)" is Googlebot.
function robotsAgentToken(userAgent) {
  const ua = String(userAgent || "").trim();
  const compatible = ua.match(/\(compatible;\s*([A-Za-z][\w.-]*)/i);
  if (/^Mozilla\//i.test(ua) && compatible) return compatible[1];
  const token = ua.split(/[\/\s]/)[0];
  return token || "*";
}

// Pull the newest JSON-LD dateModified value from a page (any node, any depth).
function extractDateModified(html) {
  let newest = null;
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node.dateModified === "string") {
      const t = Date.parse(node.dateModified);
      if (Number.isFinite(t) && (newest === null || t > newest.time)) {
        newest = { raw: node.dateModified, time: t };
      }
    }
    for (const v of Object.values(node)) visit(v);
  };
  while ((m = re.exec(html)) !== null) {
    try {
      visit(JSON.parse(m[1]));
    } catch {
      // invalid JSON-LD is reported by schema-check; ignore here
    }
  }
  return newest;
}

// ---------------------------------------------------------------------------
// Per-page HTML analysis
// ---------------------------------------------------------------------------

function analyzePageHtml(html, pageUrl) {
  // Commented-out markup is not part of the page: a commented
  // <meta name="robots" content="noindex"> must not raise a noindex conflict.
  // Scripts are matched first and kept whole, so a "<!--" inside JavaScript
  // or JSON-LD cannot open a fake comment that swallows the rest of the page.
  const source = (typeof html === "string" ? html : "").replace(
    /<script\b[^>]*>[\s\S]*?<\/script>|<!--[\s\S]*?-->/gi,
    (m) => (m.startsWith("<!--") ? " " : m),
  );

  // Relative hrefs resolve against the first <base> that has an href (HTML
  // ignores a <base target> without one), looked for outside <script>.
  let linkBase = pageUrl;
  const markupOnly = source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  const baseRe = /<base\b[^>]*>/gi;
  let bm;
  while ((bm = baseRe.exec(markupOnly)) !== null) {
    const baseHref = (parseAttributes(bm[0]).href || "").trim();
    if (!baseHref) continue;
    try {
      linkBase = new URL(baseHref, pageUrl).toString();
    } catch {
      linkBase = pageUrl;
    }
    break;
  }

  // Title
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  // Meta tags
  let description = "";
  let robotsMeta = "";
  let googlebotMeta = "";
  let ogTitle = "";
  let ogDescription = "";
  let ogImage = "";

  const metaRe = /<meta\b[^>]*>/gi;
  let mm;
  while ((mm = metaRe.exec(source)) !== null) {
    const attrs = parseAttributes(mm[0]);
    const name = (attrs.name || "").toLowerCase().trim();
    const prop = (attrs.property || "").toLowerCase().trim();
    const content = (attrs.content || "").trim();
    if (name === "description" && !description) description = content;
    if (name === "robots") robotsMeta = robotsMeta ? `${robotsMeta}, ${content}` : content;
    if (name === "googlebot") googlebotMeta = googlebotMeta ? `${googlebotMeta}, ${content}` : content;
    if (prop === "og:title" && !ogTitle) ogTitle = content;
    if (prop === "og:description" && !ogDescription) ogDescription = content;
    if (prop === "og:image" && !ogImage) ogImage = content;
  }

  // Canonical link
  let canonical = "";
  const linkRe = /<link\b[^>]*>/gi;
  let lm;
  while ((lm = linkRe.exec(source)) !== null) {
    const attrs = parseAttributes(lm[0]);
    const relTokens = (attrs.rel || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.includes("canonical") && attrs.href) {
      canonical = attrs.href.trim();
      break;
    }
  }

  // H1 count
  const h1Matches = source.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/gi) || [];
  const h1Count = h1Matches.length;

  // Body visible text & word count
  const bodyMatch = source.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : source;
  const stripped = bodyHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
  const plainText = decodeEntities(stripped).replace(/\s+/g, " ").trim();
  const wordCount = plainText ? plainText.split(/\s+/).filter(Boolean).length : 0;

  // Client-shell detection
  const hasSpaMount = /id=["'](?:root|app|__next|__nuxt)["']/i.test(bodyHtml);
  const hasScript = /<script\b/i.test(source);
  const isClientShell = wordCount < CLIENT_SHELL_WORDS && hasSpaMount && hasScript;

  // JSON-LD schema validation
  let schema = { present: false, valid: true, types: [], errors: [], warnings: [], hasDateModified: false };
  if (/<script[^>]*type=["']application\/ld\+json["'][^>]*>/i.test(source)) {
    const res = validateJsonLd(source);
    schema = {
      present: true,
      valid: res.valid,
      types: res.types || [],
      errors: res.errors || [],
      warnings: res.warnings || [],
      hasDateModified: /"dateModified"\s*:/i.test(source),
      dateModified: extractDateModified(source),
    };
  }

  // Internal links (same host)
  const internalLinks = new Set();
  const internalLinkHrefs = Object.create(null);
  const internalLinkVariants = Object.create(null);
  const aRe = /<a\b[^>]*>/gi;
  let am;
  while ((am = aRe.exec(source)) !== null) {
    const attrs = parseAttributes(am[0]);
    const href = (attrs.href || "").trim();
    if (!href || href.startsWith("#") || /^(?:mailto:|tel:|javascript:|data:)/i.test(href)) {
      continue;
    }
    try {
      const resolved = new URL(href, linkBase);
      if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;
      if (!isSameHost(resolved.toString(), pageUrl)) continue;
      if (STATIC_EXT_RE.test(resolved.pathname)) continue;
      const key = normalizeGraphKey(resolved.toString());
      internalLinks.add(key);
      // Keep the URL exactly as linked (trailing slash included): probing the
      // normalized key instead would request /pcf for an href of /pcf/ and
      // report the site's own slash redirect as a bad link.
      resolved.hash = "";
      const exact = resolved.toString();
      if (!(key in internalLinkHrefs)) internalLinkHrefs[key] = exact;
      // /docs and /docs/ share a graph key but are different requests: one can
      // 404 while the other is fine, so every exact form is kept and checked.
      if (!internalLinkVariants[key]) internalLinkVariants[key] = [];
      if (!internalLinkVariants[key].includes(exact)) internalLinkVariants[key].push(exact);
    } catch {
      // ignore malformed href
    }
  }

  const metaNoindex =
    /\b(?:noindex|none)\b/i.test(robotsMeta) || /\b(?:noindex|none)\b/i.test(googlebotMeta);

  return {
    title,
    titleLength: title.length,
    description,
    descriptionLength: description.length,
    canonical,
    h1Count,
    wordCount,
    isClientShell,
    metaNoindex,
    og: {
      title: Boolean(ogTitle),
      description: Boolean(ogDescription),
      image: Boolean(ogImage),
    },
    schema,
    internalLinks: [...internalLinks],
    internalLinkHrefs,
    internalLinkVariants,
  };
}

// ---------------------------------------------------------------------------
// Fetching with manual redirect tracking & timeout
// ---------------------------------------------------------------------------

// Only bodies we can analyze are downloaded; a PDF or video listed in a
// sitemap is classified from its content-type without buffering it.
const READABLE_TYPE_RE = /html|xml|text\/|json/i;
// Sitemap files may also arrive as a compressed or generic binary download.
const SITEMAP_TYPE_RE = /html|xml|text\/|json|gzip|compressed|octet-stream/i;

function isGzipBytes(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

// Read a response body with a hard byte cap, racing the request deadline so a
// server that sends headers and then stalls cannot hang the crawl.
async function readBody(res, { maxBytes, deadline }) {
  let reader = null;
  const read = (async () => {
    if (res.body && typeof res.body.getReader === "function") {
      reader = res.body.getReader();
      const chunks = [];
      let size = 0;
      let truncated = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.length;
        if (size >= maxBytes) {
          truncated = true;
          try {
            await reader.cancel();
          } catch {
            // already closed
          }
          break;
        }
      }
      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      return { buf: buf.subarray(0, maxBytes), truncated };
    }
    if (typeof res.arrayBuffer === "function") {
      const buf = Buffer.from(await res.arrayBuffer());
      return { buf: buf.subarray(0, maxBytes), truncated: buf.length > maxBytes };
    }
    const buf = Buffer.from(await res.text(), "utf8");
    return { buf: buf.subarray(0, maxBytes), truncated: buf.length > maxBytes };
  })();
  return Promise.race([read, deadline]).catch((err) => {
    // On timeout, release the stream instead of leaving it locked and open.
    if (reader) reader.cancel().catch(() => {});
    throw err;
  });
}

function decodeBody(buf, maxBytes) {
  if (isGzipBytes(buf)) {
    // A file-level .gz sitemap (HTTP Content-Encoding is already undone by fetch).
    return zlib.gunzipSync(buf, { maxOutputLength: maxBytes }).toString("utf8");
  }
  return buf.toString("utf8");
}

// allowHop(nextUrl) -> "ok" | "robots" | "offsite" is asked before following
// each redirect. Every caller passes one: what a site publishes must not be
// able to send the crawler to another host.
async function fetchWithRedirects(
  url,
  {
    fetchImpl,
    userAgent,
    timeoutMs,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    allowHop = null,
    readTypeRe = READABLE_TYPE_RE,
  },
) {
  let currentUrl = url;
  const chain = [];

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const controller = new AbortController();
    let onTimeout;
    const deadline = new Promise((_, reject) => {
      onTimeout = () => reject(Object.assign(new Error(`timeout after ${timeoutMs}ms`), { name: "AbortError" }));
    });
    deadline.catch(() => {}); // handled where it is raced
    const timer = setTimeout(() => {
      controller.abort();
      onTimeout();
    }, timeoutMs);
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent": userAgent,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      return {
        ok: false,
        status: 0,
        finalUrl: currentUrl,
        redirected: chain.length > 0,
        redirectChain: chain,
        error: err && err.name === "AbortError" ? `timeout after ${timeoutMs}ms` : String(err.message || err),
        headers: {},
        body: "",
      };
    }
    const status = res.status;
    const location = res.headers && typeof res.headers.get === "function" ? res.headers.get("location") : null;
    if (status >= 300 && status < 400 && location) {
      clearTimeout(timer);
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        nextUrl = location;
      }
      chain.push({ status, from: currentUrl, to: nextUrl });
      const verdict = allowHop ? allowHop(nextUrl) : "ok";
      if (verdict !== "ok") {
        // Stop here: never fetch a robots-disallowed path, and never crawl
        // another site because a link bounced there. The redirect itself is
        // still recorded, so redirect findings keep working.
        if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
        return {
          ok: false,
          status: verdict === "robots" ? 0 : status,
          finalUrl: nextUrl,
          redirected: true,
          redirectChain: chain,
          blockedByRobots: verdict === "robots",
          offsite: verdict === "offsite",
          error: verdict === "robots" ? `redirects to ${nextUrl}, which robots.txt disallows` : null,
          headers: {},
          body: "",
        };
      }
      // Release the redirect's body so the connection is not held open.
      if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
      currentUrl = nextUrl;
      continue;
    }

    const xRobots =
      res.headers && typeof res.headers.get === "function" ? res.headers.get("x-robots-tag") || "" : "";
    const contentType =
      res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") || "" : "";
    const headers = { "x-robots-tag": xRobots, "content-type": contentType };

    let body = "";
    let truncated = false;
    if (contentType && !readTypeRe.test(contentType)) {
      // Binary resource: classify from the header, never download it.
      if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {});
    } else {
      try {
        const got = await readBody(res, { maxBytes: maxBodyBytes, deadline });
        truncated = got.truncated;
        body = decodeBody(got.buf, maxBodyBytes);
      } catch (err) {
        clearTimeout(timer);
        // A body we could not read is a failed fetch, not an empty success.
        // A real 4xx/5xx keeps its own status: that is the more useful fact.
        // Error texts carry no parentheses so --baseline keys stay stable.
        return {
          ok: false,
          status: status >= 400 ? status : 0,
          finalUrl: currentUrl,
          redirected: chain.length > 0,
          redirectChain: chain,
          error:
            err && err.name === "AbortError"
              ? `timeout after ${timeoutMs}ms while reading body`
              : `body read failed: ${String((err && err.message) || err).replace(/[()]/g, "")}`,
          headers,
          body: "",
        };
      }
    }
    clearTimeout(timer);

    return {
      ok: status >= 200 && status < 300,
      status,
      finalUrl: currentUrl,
      redirected: chain.length > 0,
      redirectChain: chain,
      error: null,
      truncated,
      headers,
      body,
    };
  }

  // Redirect exhaustion (usually a loop) is a failed fetch: status 0 so the
  // broken-page and broken-link checks see it, with the chain kept for context.
  return {
    ok: false,
    status: 0,
    finalUrl: currentUrl,
    redirected: true,
    redirectChain: chain,
    error: `too many redirects, more than ${MAX_REDIRECT_HOPS}`,
    headers: {},
    body: "",
  };
}

// ---------------------------------------------------------------------------
// Sitemap discovery & recursive loading
// ---------------------------------------------------------------------------

async function discoverSitemapUrls(
  origin,
  explicitSitemap,
  { fetchImpl, userAgent, timeoutMs, maxBodyBytes, maxSitemapUrls = MAX_SITEMAP_URLS, maxSitemapFiles = MAX_SITEMAP_FILES },
) {
  // Fetch robots.txt first (follow redirects so apex -> www resolves cleanly)
  const robotsUrl = new URL("/robots.txt", origin).toString();
  const robotsFetch = await fetchWithRedirects(robotsUrl, {
    fetchImpl,
    userAgent,
    timeoutMs,
    maxBodyBytes,
    allowHop: (next) => (isOnSite(next, origin) ? "ok" : "offsite"),
  });
  if (robotsFetch.offsite) {
    // Going on would mean crawling another site, or this one without its rules.
    throw new Error(`${robotsUrl} redirects to another site (${robotsFetch.finalUrl}). Crawl that address instead if you meant it.`);
  }
  const effectiveOrigin = (() => {
    try {
      return new URL(robotsFetch.finalUrl).origin;
    } catch {
      return new URL(origin).origin;
    }
  })();

  const robotsParsed = robotsFetch.ok ? parseRobots(robotsFetch.body) : { groups: [], sitemaps: [] };

  const seedSitemaps = [];
  if (explicitSitemap) {
    seedSitemaps.push(explicitSitemap);
  } else if (robotsParsed.sitemaps && robotsParsed.sitemaps.length > 0) {
    seedSitemaps.push(...robotsParsed.sitemaps);
  } else {
    seedSitemaps.push(new URL("/sitemap.xml", effectiveOrigin).toString());
  }

  const visitedSitemaps = new Set();
  const discoveredUrls = [];
  const seenUrls = new Set();
  const lastmodByUrl = new Map();
  const sitemapErrors = [];
  const offsiteUrls = [];
  let truncated = false;

  // A sitemap file may be fetched from the crawled site, or from the host the
  // person named with --sitemap. A host that only robots.txt or a sitemap names
  // is never requested.
  const mayFetchSitemap = (u) =>
    isOnSite(u, effectiveOrigin) || Boolean(explicitSitemap && isOnSite(u, explicitSitemap));

  async function loadSitemap(smUrl, depth) {
    if (visitedSitemaps.has(smUrl)) return;
    // Every skipped file is a hole in the URL list, so each one marks the
    // read incomplete (nesting deeper than 2, or past a cap).
    if (depth > 2 || discoveredUrls.length >= maxSitemapUrls || visitedSitemaps.size >= maxSitemapFiles) {
      truncated = true;
      return;
    }
    if (!mayFetchSitemap(smUrl)) {
      sitemapErrors.push(`Sitemap ${smUrl} is on another host and was not fetched. Pass it with --sitemap to read it.`);
      return;
    }
    visitedSitemaps.add(smUrl);

    const res = await fetchWithRedirects(smUrl, {
      allowHop: (next) => (mayFetchSitemap(next) ? "ok" : "offsite"),
      fetchImpl,
      userAgent,
      timeoutMs,
      maxBodyBytes,
      readTypeRe: SITEMAP_TYPE_RE,
    });
    if (res.offsite) {
      sitemapErrors.push(`Sitemap ${smUrl} redirects to another host (${res.finalUrl}) and was not followed.`);
      return;
    }
    if (!res.ok) {
      sitemapErrors.push(`Failed to fetch sitemap ${smUrl}: HTTP ${res.status}${res.error ? `, ${res.error}` : ""}`);
      return;
    }
    if (res.truncated) truncated = true; // body cut at the byte cap: the tail is unread
    const parsed = extractSitemapXml(res.body);
    if (parsed.kind === "index") {
      for (const child of parsed.locs) {
        await loadSitemap(child, depth + 1);
      }
    } else if (parsed.kind === "urlset") {
      for (const { loc, lastmod } of parsed.entries) {
        if (discoveredUrls.length >= maxSitemapUrls) {
          truncated = true;
          break;
        }
        if (!seenUrls.has(loc)) {
          seenUrls.add(loc);
          if (!isOnSite(loc, effectiveOrigin)) {
            if (offsiteUrls.length < maxSitemapUrls) offsiteUrls.push(loc);
            continue;
          }
          discoveredUrls.push(loc);
          lastmodByUrl.set(loc, lastmod);
        }
      }
    } else {
      sitemapErrors.push(`Sitemap ${smUrl} is not valid XML (<urlset> or <sitemapindex> missing).`);
    }
  }

  for (const sm of seedSitemaps) {
    await loadSitemap(sm, 0);
  }

  return {
    effectiveOrigin,
    robotsParsed,
    robotsFound: robotsFetch.ok,
    sitemapsChecked: [...visitedSitemaps],
    urls: discoveredUrls,
    lastmodByUrl,
    sitemapErrors,
    offsiteUrls, // listed in a sitemap but on another host: reported, never fetched
    // false when a cap cut the read short, or a sitemap file failed to load:
    // either way some listed URLs may be missing from `urls`.
    sitemapComplete: !truncated && sitemapErrors.length === 0,
  };
}

// ---------------------------------------------------------------------------
// Core crawl & site-wide aggregation
// ---------------------------------------------------------------------------

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function aggregateFindings(pages, siteMeta) {
  const issues = [];
  // `members` (optional) lists every affected item with a stable identity, for
  // findings whose display line summarizes a group (duplicate titles show 3 of
  // N pages). --baseline diffs on members when both reports carry them.
  const addIssue = (severity, id, message, urls = [], members) => {
    const issue = { severity, id, message, count: urls.length, urls };
    if (members) issue.members = members;
    issues.push(issue);
  };

  // Buckets
  const brokenSitemapUrls = [];
  const redirectSitemapUrls = [];
  const robotsConflicts = [];
  const noindexConflicts = [];
  const nonHtmlSitemapUrls = [];
  const clientShellUrls = [];
  const schemaErrorUrls = [];
  const schemaWarningUrls = [];
  const missingTitleUrls = [];
  const shortTitleUrls = [];
  const longTitleUrls = [];
  const missingDescUrls = [];
  const shortDescUrls = [];
  const longDescUrls = [];
  const missingCanonicalUrls = [];
  const relativeCanonicalUrls = [];
  const nonSelfCanonicalUrls = [];
  const missingH1Urls = [];
  const multiH1Urls = [];
  const thinContentUrls = [];
  const missingOgImageUrls = [];

  const titleMap = new Map();
  const descMap = new Map();
  const statusByKey = new Map();
  const statusByExact = new Map(); // exact URL as requested -> status
  const robotsBlockedExact = new Set();

  for (const p of pages) {
    if (p.blockedByRobots) {
      // Not fetched (or stopped at a disallowed hop): its status is unknown,
      // so links to it are neither broken nor fine.
      robotsBlockedExact.add(sameUrlString(p.url));
      if (p.finalUrl) robotsBlockedExact.add(sameUrlString(p.finalUrl));
      robotsConflicts.push(p.finalUrl && p.finalUrl !== p.url ? `${p.url} (redirects to ${p.finalUrl})` : p.url);
      continue;
    }

    statusByKey.set(normalizeGraphKey(p.url), p.status);
    statusByExact.set(sameUrlString(p.url), p.status);
    // On status 0 after redirects (out of hops), finalUrl was never fetched:
    // its status is unknown, so it must not be recorded as broken.
    if (p.finalUrl && p.finalUrl !== p.url && p.status !== 0) {
      statusByKey.set(normalizeGraphKey(p.finalUrl), p.status);
      statusByExact.set(sameUrlString(p.finalUrl), p.status);
    }

    if (p.status === 0 || p.status >= 400) {
      brokenSitemapUrls.push(`${p.url} (HTTP ${p.status}${p.error ? `: ${p.error}` : ""})`);
      continue;
    }

    if (p.redirected) {
      const firstHop = p.redirectChain[0];
      redirectSitemapUrls.push(`${p.url} -> ${p.finalUrl} (${firstHop ? firstHop.status : "3xx"})`);
    }

    if (p.noindex) {
      noindexConflicts.push(p.url);
    }

    if (p.isNonHtml) {
      nonHtmlSitemapUrls.push(`${p.url} (${p.contentType || "non-HTML"})`);
      continue;
    }

    const a = p.analysis;
    if (!a) continue;

    if (a.isClientShell) {
      clientShellUrls.push(p.url);
    } else if (a.wordCount < THIN_WORDS) {
      thinContentUrls.push(`${p.url} (${a.wordCount} words)`);
    }

    // Titles
    if (!a.title) {
      missingTitleUrls.push(p.url);
    } else {
      if (a.titleLength < TITLE_MIN) shortTitleUrls.push(`${p.url} (${a.titleLength} chars)`);
      if (a.titleLength > TITLE_MAX) longTitleUrls.push(`${p.url} (${a.titleLength} chars)`);
      if (!p.noindex) {
        const key = a.title.toLowerCase();
        if (!titleMap.has(key)) titleMap.set(key, { value: a.title, urls: [] });
        titleMap.get(key).urls.push(p.url);
      }
    }

    // Meta descriptions
    if (!a.description) {
      missingDescUrls.push(p.url);
    } else {
      if (a.descriptionLength < DESC_MIN) shortDescUrls.push(`${p.url} (${a.descriptionLength} chars)`);
      if (a.descriptionLength > DESC_MAX) longDescUrls.push(`${p.url} (${a.descriptionLength} chars)`);
      if (!p.noindex) {
        const key = a.description.toLowerCase();
        if (!descMap.has(key)) descMap.set(key, { value: a.description, urls: [] });
        descMap.get(key).urls.push(p.url);
      }
    }

    // Canonicals
    if (!a.canonical) {
      missingCanonicalUrls.push(p.url);
    } else if (!/^https?:\/\//i.test(a.canonical)) {
      relativeCanonicalUrls.push(`${p.url} (canonical="${a.canonical}")`);
    } else {
      const targetNorm = canonicalizeUrlForCompare(p.finalUrl || p.url);
      const canonNorm = canonicalizeUrlForCompare(a.canonical);
      if (targetNorm !== canonNorm) {
        // When the sitemap URL redirected, name the page actually served, or
        // "X -> X" hides that the canonical points back at a redirecting URL.
        const served = p.finalUrl && p.finalUrl !== p.url ? ` (served from ${p.finalUrl})` : "";
        nonSelfCanonicalUrls.push(`${p.url} -> ${a.canonical}${served}`);
      }
    }

    // H1
    if (a.h1Count === 0) missingH1Urls.push(p.url);
    else if (a.h1Count > 1) multiH1Urls.push(`${p.url} (${a.h1Count} H1s)`);

    // OG image
    if (!a.og.image) missingOgImageUrls.push(p.url);

    // Schema
    if (a.schema.present) {
      if (!a.schema.valid) {
        schemaErrorUrls.push(`${p.url}: ${a.schema.errors[0]}`);
      } else if (a.schema.warnings.length > 0) {
        schemaWarningUrls.push(`${p.url}: ${a.schema.warnings[0]}`);
      }
    }
  }

  // Duplicate titles & descriptions
  const duplicateTitleGroups = [];
  const duplicateTitleMembers = [];
  // members key on the case-folded grouping key, so a casing change on the
  // first page of a group does not churn every member in --baseline.
  for (const [groupKey, group] of titleMap.entries()) {
    if (group.urls.length >= 2) {
      duplicateTitleGroups.push(`"${group.value}" (${group.urls.length} pages: ${group.urls.slice(0, 3).join(", ")})`);
      for (const u of group.urls) duplicateTitleMembers.push(`"${groupKey}" :: ${u}`);
    }
  }
  const duplicateDescGroups = [];
  const duplicateDescMembers = [];
  for (const [groupKey, group] of descMap.entries()) {
    if (group.urls.length >= 2) {
      duplicateDescGroups.push(`"${group.value.slice(0, 60)}..." (${group.urls.length} pages: ${group.urls.slice(0, 3).join(", ")})`);
      // The full description, not the 60-char display prefix: two groups can share a prefix.
      for (const u of group.urls) duplicateDescMembers.push(`"${groupKey}" :: ${u}`);
    }
  }

  // Off-sitemap link probes (phase 2) feed the same status/redirect maps.
  const probeData = siteMeta.linkProbes || { results: [], skipped: 0, robotsSkipped: 0 };
  const redirectByKey = new Map(); // link key -> { finalKey, finalUrl, status } (graph credit)
  const redirectByExact = new Map(); // exact URL -> same entry (blame: /old and /old/ can both redirect)
  const aliasByExact = new Map();
  const addRedirect = (key, entry) => {
    if (!redirectByKey.has(key)) redirectByKey.set(key, entry);
    redirectByExact.set(entry.href, entry);
  };
  for (const p of pages) {
    // status 0 = the redirect chain failed (a loop): that is a broken URL, not
    // a "link straight to the final URL" case.
    if (p.redirected && p.finalUrl && !p.blockedByRobots && p.status !== 0) {
      const first = p.redirectChain && p.redirectChain[0];
      addRedirect(normalizeGraphKey(p.url), {
        href: sameUrlString(p.url),
        finalKey: normalizeGraphKey(p.finalUrl),
        finalUrl: p.finalUrl,
        status: first ? first.status : 301,
      });
    }
  }
  const sitemapPageKeys = new Set(); // crawled sitemap pages (the link graph's nodes)
  for (const p of pages) {
    if (!p.blockedByRobots && !p.isNonHtml && p.status >= 200 && p.status < 300) {
      sitemapPageKeys.add(normalizeGraphKey(p.finalUrl || p.url));
    }
  }
  // Every URL the sitemap lists, crawled or not. "Missing from the sitemap"
  // must be judged against this, not against the --max-pages crawl sample.
  // Keys here ignore a leading "www." so a sitemap listing apex URLs still
  // matches links on www pages (and vice versa): one site, two hostnames.
  const listedKeys = new Set([...sitemapPageKeys].map(siteKey));
  for (const u of siteMeta.urls || []) listedKeys.add(siteKey(u));
  for (const p of pages) if (p.finalUrl && !p.blockedByRobots) listedKeys.add(siteKey(p.finalUrl));
  const sitemapComplete = siteMeta.sitemapComplete !== false;
  const sitemapTotal = Array.isArray(siteMeta.urls) ? siteMeta.urls.length : pages.length;
  // A failed or cut-off child sitemap means the URL list itself is partial.
  const fullCrawl = sitemapComplete && pages.length >= sitemapTotal;
  const siteHost = siteMeta.effectiveOrigin || (pages[0] && pages[0].url);
  const notInSitemapUrls = [];
  const aliasByKey = new Map(); // link key -> canonical sitemap page it duplicates
  const gapKeys = new Set();
  for (const probe of probeData.results) {
    const key = normalizeGraphKey(probe.url);
    statusByExact.set(sameUrlString(probe.url), probe.status);
    if (probe.blockedByRobots) {
      // Redirected into a robots-disallowed path: we stopped, so its status is
      // unknown, not broken.
      robotsBlockedExact.add(sameUrlString(probe.url));
      continue;
    }
    if (!statusByKey.has(key)) statusByKey.set(key, probe.status);
    if (probe.redirected && probe.finalUrl && probe.status !== 0) {
      const first = probe.redirectChain && probe.redirectChain[0];
      addRedirect(key, {
        href: sameUrlString(probe.url),
        finalKey: normalizeGraphKey(probe.finalUrl),
        finalUrl: probe.finalUrl,
        status: first ? first.status : 301,
      });
    }
    const finalKey = normalizeGraphKey(probe.finalUrl || probe.url);
    const canonicalKey = probe.canonical ? normalizeGraphKey(probe.canonical) : null;
    const isOk = probe.status >= 200 && probe.status < 300 && !probe.isNonHtml;
    const finalUrl = probe.finalUrl || probe.url;
    // Tracking parameters are noise; a query left after removing them is a
    // parameterized view, unless the page names itself canonical.
    const isQueryView =
      hasQuery(normalizeGraphKey(finalUrl)) && !(probe.canonical && sameUrlString(probe.canonical) === sameUrlString(finalUrl));
    if (isOk && canonicalKey && canonicalKey !== finalKey && listedKeys.has(siteKey(canonicalKey))) {
      // e.g. /labs/x/index.html canonicalizing to /labs/x/ (which IS in the
      // sitemap): not a sitemap gap, just a link to a duplicate URL.
      // A prefilled view of the same path (/design?prompt=...) still credits
      // /design in the link graph, but linking it is deliberate, not a fault.
      let queryOnly = false;
      try {
        const f = new URL(finalUrl);
        const c = new URL(probe.canonical, finalUrl);
        queryOnly = f.search.length > 1 && f.pathname.replace(/\/$/, "") === c.pathname.replace(/\/$/, "");
      } catch {
        queryOnly = false;
      }
      const aliasEntry = { canonicalKey, canonical: probe.canonical, href: sameUrlString(probe.url), queryOnly };
      if (!aliasByKey.has(key)) aliasByKey.set(key, aliasEntry);
      aliasByExact.set(aliasEntry.href, aliasEntry);
    } else if (
      isOk &&
      sitemapComplete &&
      !probe.noindex &&
      // A shortlink that redirects off-site (e.g. /chat -> Discord) is not a
      // page this site's sitemap should list.
      (!siteHost || sameSite(finalUrl, siteHost)) &&
      !listedKeys.has(siteKey(finalKey)) &&
      !(canonicalKey && listedKeys.has(siteKey(canonicalKey))) &&
      // ?search=&filter=... is a parameterized view of a listed page, not a
      // page that belongs in the sitemap on its own.
      !isQueryView &&
      // Two links that redirect to one page are one sitemap gap, not two.
      !gapKeys.has(siteKey(finalKey))
    ) {
      gapKeys.add(siteKey(finalKey));
      notInSitemapUrls.push(probe.finalUrl || probe.url);
    }
  }

  // Internal link graph: inbound counts & broken internal links (HTML pages only)
  const inboundCount = new Map();
  for (const key of sitemapPageKeys) inboundCount.set(key, 0);

  const brokenInternalLinks = [];
  const brokenLinkSeen = new Set();
  const redirectingLinks = [];
  const redirectLinkSeen = new Set();
  const nonCanonicalLinks = [];
  const aliasLinkSeen = new Set();

  for (const p of pages) {
    if (!p.analysis || !Array.isArray(p.analysis.internalLinks)) continue;
    const sourceKey = normalizeGraphKey(p.finalUrl || p.url);
    for (const linkKey of p.analysis.internalLinks) {
      // A link to a redirecting URL still delivers its visitor to the final page,
      // so inbound credit goes to the redirect target (avoids false orphans).
      const redirect = redirectByKey.get(linkKey);
      const alias = aliasByKey.get(linkKey);
      const targetKey = redirect ? redirect.finalKey : alias ? alias.canonicalKey : linkKey;
      // A self-link earns no inbound credit, but it is still checked below: on
      // /docs/, a link to /docs shares this page's key and can be a 404.
      if (targetKey !== sourceKey && inboundCount.has(targetKey)) {
        inboundCount.set(targetKey, inboundCount.get(targetKey) + 1);
      }
      // Blame each exact form the page links, never its slash twin: a page
      // linking /pcf/ is not at fault because /pcf redirects to /pcf/, and
      // /old and /old/ redirecting separately are two findings.
      const linkVariants = p.analysis.internalLinkVariants && p.analysis.internalLinkVariants[linkKey];
      const blames = [];
      if (linkVariants) {
        for (const h of linkVariants) {
          const exact = sameUrlString(h);
          blames.push({ href: exact, redirect: redirectByExact.get(exact), alias: aliasByExact.get(exact) });
        }
      } else {
        // Analyses without per-variant data (older callers): keyed behavior.
        const linkedHref = p.analysis.internalLinkHrefs ? p.analysis.internalLinkHrefs[linkKey] : undefined;
        blames.push({
          href: linkedHref || linkKey,
          redirect: redirect && (linkedHref === undefined || sameUrlString(linkedHref) === redirect.href) ? redirect : undefined,
          alias,
        });
      }
      for (const b of blames) {
        if (b.alias && !b.alias.queryOnly) {
          const pair = `${p.url} -> ${b.href}`;
          if (!aliasLinkSeen.has(pair)) {
            aliasLinkSeen.add(pair);
            nonCanonicalLinks.push(`${pair} (canonical is ${b.alias.canonical})`);
          }
        }
        if (b.redirect) {
          const pair = `${p.url} -> ${b.href}`;
          if (!redirectLinkSeen.has(pair)) {
            redirectLinkSeen.add(pair);
            redirectingLinks.push(`${pair} (${b.redirect.status} to ${b.redirect.finalUrl})`);
          }
        }
      }
      // Judge each exact form the page links (/docs and /docs/ separately). An
      // exact URL that was never fetched (probe budget spent) is unknown: it
      // must not inherit the status of its slash twin. Only analyses without
      // per-variant data fall back to the merged key.
      const variants = (p.analysis.internalLinkVariants && p.analysis.internalLinkVariants[linkKey]) || null;
      for (const href of variants || [linkKey]) {
        const exact = sameUrlString(href);
        if (robotsBlockedExact.has(exact)) continue;
        const targetStatus = statusByExact.has(exact)
          ? statusByExact.get(exact)
          : variants
            ? undefined
            : statusByKey.get(linkKey);
        if (targetStatus !== undefined && (targetStatus === 0 || targetStatus >= 400)) {
          const pair = `${p.url} -> ${exact}`;
          if (!brokenLinkSeen.has(pair)) {
            brokenLinkSeen.add(pair);
            brokenInternalLinks.push(`${pair} (HTTP ${targetStatus})`);
          }
        }
      }
    }
  }

  // Sitemap <lastmod> hygiene (HTML 200 pages only)
  const now = Number.isFinite(siteMeta.now) ? siteMeta.now : Date.now();
  const missingLastmodUrls = [];
  const invalidLastmodUrls = [];
  const futureLastmodUrls = [];
  const staleLastmodUrls = [];
  const lastmodValues = new Map();
  let lastmodPages = 0;
  for (const p of pages) {
    if (p.blockedByRobots || p.isNonHtml || !(p.status >= 200 && p.status < 300) || !p.analysis) continue;
    lastmodPages++;
    if (!p.lastmod) {
      missingLastmodUrls.push(p.url);
      continue;
    }
    lastmodValues.set(p.lastmod, (lastmodValues.get(p.lastmod) || 0) + 1);
    const lm = parseLastmod(p.lastmod);
    if (lm === null) {
      invalidLastmodUrls.push(`${p.url} (lastmod="${p.lastmod}")`);
      continue;
    }
    if (lm > now + DAY_MS) {
      futureLastmodUrls.push(`${p.url} (lastmod=${p.lastmod})`);
    }
    const dm = p.analysis.schema && p.analysis.schema.dateModified;
    if (dm && dm.time - lm > DAY_MS) {
      staleLastmodUrls.push(`${p.url} (lastmod=${p.lastmod}, dateModified=${dm.raw})`);
    }
  }
  let uniformLastmod = null;
  const datedCount = lastmodPages - missingLastmodUrls.length;
  if (datedCount >= UNIFORM_LASTMOD_MIN_URLS) {
    for (const [value, count] of lastmodValues.entries()) {
      if (count / datedCount >= UNIFORM_LASTMOD_SHARE) {
        uniformLastmod = `${count} of ${datedCount} pages share lastmod=${value}`;
      }
    }
  }

  // A page is only an orphan if NO page links to it. On a partial crawl the
  // uncrawled pages may well link it, so the check would just list most of
  // the sample (21 of 25 on gov.uk and nodejs.org). Skip it and say so.
  const orphanUrls = [];
  const orphanCheck = fullCrawl
    ? "ran"
    : !sitemapComplete
      ? "skipped (sitemap only partly read)"
      : `skipped (partial crawl: ${pages.length} of ${sitemapTotal} sitemap URLs)`;
  const homeKey = normalizeGraphKey(`${siteMeta.effectiveOrigin}/`);
  // A page whose canonical names another URL is a duplicate (scoutsplus.org's
  // /premium lands on /?winddown=1, canonical = home): links go to the
  // canonical, so "nothing links here" is expected, not an orphan.
  const duplicateKeys = new Set();
  for (const p of pages) {
    const a = p.analysis;
    if (!a || !a.canonical || !/^https?:\/\//i.test(a.canonical)) continue;
    if (canonicalizeUrlForCompare(p.finalUrl || p.url) !== canonicalizeUrlForCompare(a.canonical)) {
      duplicateKeys.add(normalizeGraphKey(p.finalUrl || p.url));
    }
  }
  if (fullCrawl) {
    for (const [key, count] of inboundCount.entries()) {
      if (key === homeKey || duplicateKeys.has(key)) continue;
      if (count === 0) orphanUrls.push(key);
    }
  }

  // Critical issues (exit 1)
  if (brokenSitemapUrls.length)
    addIssue("critical", "sitemap_broken_url", "Sitemap contains broken (4xx/5xx/unreachable) URLs", brokenSitemapUrls);
  if (robotsConflicts.length)
    addIssue("critical", "sitemap_robots_conflict", "Sitemap URLs are blocked by robots.txt", robotsConflicts);
  if (noindexConflicts.length)
    addIssue("critical", "sitemap_noindex_conflict", "Sitemap URLs have noindex (meta robots or X-Robots-Tag)", noindexConflicts);
  if (clientShellUrls.length)
    addIssue("critical", "client_shell", "Pages render as JS-only client shells (invisible to AI crawlers)", clientShellUrls);
  if (schemaErrorUrls.length)
    addIssue("critical", "schema_error", "Pages have invalid JSON-LD schema errors", schemaErrorUrls);
  if (missingTitleUrls.length)
    addIssue("critical", "missing_title", "Pages are missing a <title> tag", missingTitleUrls);
  if (duplicateTitleGroups.length)
    addIssue("critical", "duplicate_title", "Duplicate <title> tags shared across multiple pages", duplicateTitleGroups, duplicateTitleMembers);
  if (brokenInternalLinks.length)
    addIssue("critical", "broken_internal_link", "Internal links point to broken (4xx/5xx) pages", brokenInternalLinks);

  // Warnings (non-fatal, high leverage)
  if (redirectSitemapUrls.length)
    addIssue("warning", "sitemap_redirect", "Sitemap lists redirecting URLs (should list final canonical 200 URLs)", redirectSitemapUrls);
  if (siteMeta.offsiteUrls && siteMeta.offsiteUrls.length)
    addIssue("warning", "sitemap_offsite_url", "Sitemap lists URLs on another host (not fetched)", siteMeta.offsiteUrls);
  if (nonHtmlSitemapUrls.length)
    addIssue("warning", "non_html_in_sitemap", "Sitemap lists non-HTML resources (e.g. .txt, .xml feeds) — sitemaps should contain canonical HTML pages", nonHtmlSitemapUrls);
  if (missingCanonicalUrls.length)
    addIssue("warning", "missing_canonical", "Pages are missing <link rel=\"canonical\">", missingCanonicalUrls);
  if (relativeCanonicalUrls.length)
    addIssue("warning", "relative_canonical", "Pages use relative canonical URLs (must be absolute)", relativeCanonicalUrls);
  if (nonSelfCanonicalUrls.length)
    addIssue("warning", "non_self_canonical", "Sitemap pages canonicalize to a different URL", nonSelfCanonicalUrls);
  if (missingDescUrls.length)
    addIssue("warning", "missing_description", "Pages are missing <meta name=\"description\">", missingDescUrls);
  if (duplicateDescGroups.length)
    addIssue("warning", "duplicate_description", "Duplicate <meta name=\"description\"> shared across pages", duplicateDescGroups, duplicateDescMembers);
  if (longTitleUrls.length)
    addIssue("warning", "long_title", `Titles exceed ${TITLE_MAX} characters (may truncate in SERPs)`, longTitleUrls);
  if (shortTitleUrls.length)
    addIssue("warning", "short_title", `Titles are shorter than ${TITLE_MIN} characters`, shortTitleUrls);
  if (longDescUrls.length)
    addIssue("warning", "long_description", `Meta descriptions exceed ${DESC_MAX} characters`, longDescUrls);
  if (shortDescUrls.length)
    addIssue("warning", "short_description", `Meta descriptions are shorter than ${DESC_MIN} characters`, shortDescUrls);
  if (missingH1Urls.length)
    addIssue("warning", "missing_h1", "Pages are missing an <h1> heading", missingH1Urls);
  if (multiH1Urls.length)
    addIssue("warning", "multiple_h1", "Pages have more than one <h1> heading", multiH1Urls);
  if (orphanUrls.length)
    addIssue("warning", "orphan_page", "Orphan sitemap pages (0 inbound internal links from other crawled pages)", orphanUrls);
  if (thinContentUrls.length)
    addIssue("warning", "thin_content", `Pages have thin content (<${THIN_WORDS} words)`, thinContentUrls);
  if (missingOgImageUrls.length)
    addIssue("warning", "missing_og_image", "Pages are missing og:image", missingOgImageUrls);
  if (schemaWarningUrls.length)
    addIssue("warning", "schema_warning", "Pages have JSON-LD schema warnings (missing recommended fields)", schemaWarningUrls);
  if (redirectingLinks.length)
    addIssue("warning", "internal_link_redirect", "Internal links point at redirecting URLs (link straight to the final URL)", redirectingLinks);
  if (nonCanonicalLinks.length)
    addIssue("warning", "internal_link_non_canonical", "Internal links point at a duplicate URL whose canonical is a different sitemap page (link the canonical)", nonCanonicalLinks);
  if (notInSitemapUrls.length)
    addIssue("warning", "not_in_sitemap", "Indexable pages are linked internally but missing from sitemap.xml", notInSitemapUrls);
  if (missingLastmodUrls.length)
    addIssue("warning", "missing_lastmod", "Sitemap entries have no <lastmod> (crawlers cannot prioritize fresh pages)", missingLastmodUrls);
  if (invalidLastmodUrls.length)
    addIssue("warning", "invalid_lastmod", "Sitemap <lastmod> values are not W3C Datetime (YYYY-MM-DD or full ISO 8601 with timezone)", invalidLastmodUrls);
  if (futureLastmodUrls.length)
    addIssue("warning", "future_lastmod", "Sitemap <lastmod> values are in the future", futureLastmodUrls);
  if (staleLastmodUrls.length)
    addIssue("warning", "stale_lastmod", "Sitemap <lastmod> is older than the page's own JSON-LD dateModified", staleLastmodUrls);
  if (uniformLastmod)
    addIssue("warning", "uniform_lastmod", "Nearly every sitemap entry shares one <lastmod> (looks like a build timestamp; Google ignores lastmod it cannot trust)", [uniformLastmod]);
  if (siteMeta.sitemapErrors && siteMeta.sitemapErrors.length)
    addIssue("warning", "sitemap_fetch_error", "Some sitemaps could not be fetched or parsed", siteMeta.sitemapErrors);

  // Summary metrics (HTML-only denominator for HTML coverage stats)
  const okPages = pages.filter((p) => !p.blockedByRobots && p.status >= 200 && p.status < 300);
  const okHtmlPages = okPages.filter((p) => !p.isNonHtml);
  const okCount = okPages.length;
  const htmlCount = okHtmlPages.length;
  const pct = (n) => (htmlCount === 0 ? 0 : Math.round((n / htmlCount) * 100));

  const withSchema = okHtmlPages.filter((p) => p.analysis && p.analysis.schema.present).length;
  const withCanonical = okHtmlPages.filter((p) => p.analysis && Boolean(p.analysis.canonical)).length;
  const withOgImage = okHtmlPages.filter((p) => p.analysis && p.analysis.og.image).length;
  const withDateModified = okHtmlPages.filter((p) => p.analysis && p.analysis.schema.hasDateModified).length;

  const criticalCount = issues.filter((i) => i.severity === "critical").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;

  return {
    summary: {
      origin: siteMeta.effectiveOrigin,
      sitemapsChecked: siteMeta.sitemapsChecked,
      sitemapUrls: sitemapTotal,
      sitemapComplete,
      totalUrlsCrawled: pages.length,
      okPages: okCount,
      redirectPages: redirectSitemapUrls.length,
      brokenPages: brokenSitemapUrls.length,
      robotsBlocked: robotsConflicts.length,
      orphanPages: orphanUrls.length,
      orphanCheck,
      schemaCoveragePct: pct(withSchema),
      canonicalCoveragePct: pct(withCanonical),
      ogImageCoveragePct: pct(withOgImage),
      dateModifiedCoveragePct: pct(withDateModified),
      lastmodCoveragePct: lastmodPages === 0 ? 0 : Math.round(((lastmodPages - missingLastmodUrls.length) / lastmodPages) * 100),
      linksProbed: probeData.results.length,
      linkProbesSkipped: probeData.skipped,
      notInSitemap: notInSitemapUrls.length,
      notInSitemapCheck: sitemapComplete ? "ran" : "skipped (sitemap only partly read)",
      criticalIssueTypes: criticalCount,
      warningIssueTypes: warningCount,
    },
    issues,
    pages: pages.map((p) => ({
      url: p.url,
      finalUrl: p.finalUrl,
      status: p.status,
      redirected: p.redirected,
      blockedByRobots: p.blockedByRobots,
      noindex: p.noindex,
      lastmod: p.lastmod || null,
      title: p.analysis ? p.analysis.title : "",
      titleLength: p.analysis ? p.analysis.titleLength : 0,
      descriptionLength: p.analysis ? p.analysis.descriptionLength : 0,
      canonical: p.analysis ? p.analysis.canonical : "",
      h1Count: p.analysis ? p.analysis.h1Count : 0,
      wordCount: p.analysis ? p.analysis.wordCount : 0,
      isClientShell: p.analysis ? p.analysis.isClientShell : false,
      schemaTypes: p.analysis ? p.analysis.schema.types : [],
      inboundLinks: inboundCount.has(normalizeGraphKey(p.finalUrl || p.url))
        ? inboundCount.get(normalizeGraphKey(p.finalUrl || p.url))
        : null,
    })),
  };
}

async function runSiteCrawl(targetUrl, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const userAgent = options.userAgent || DEFAULT_UA;
  const maxPages = options.maxPages || DEFAULT_MAX_PAGES;
  const concurrency = Math.max(1, options.concurrency || DEFAULT_CONCURRENCY);
  const delayMs = options.delayMs !== undefined ? options.delayMs : DEFAULT_DELAY_MS;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const explicitSitemap = options.sitemap || null;
  const maxBodyBytes = options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES;
  // robots.txt groups are matched by product token ("seo-superpower-crawler"),
  // so a site's rules for this crawler apply, not just the "*" group.
  const robotsAgent = robotsAgentToken(userAgent);

  const origin = normalizeUrl(targetUrl);
  if (!origin) {
    throw new Error(`Invalid URL: ${targetUrl}`);
  }

  const discovery = await discoverSitemapUrls(origin, explicitSitemap, {
    fetchImpl,
    userAgent,
    timeoutMs,
    maxBodyBytes,
    maxSitemapUrls: options.maxSitemapUrls,
    maxSitemapFiles: options.maxSitemapFiles,
  });

  if (discovery.urls.length === 0) {
    const detail = discovery.sitemapErrors.length
      ? discovery.sitemapErrors.join("; ")
      : discovery.offsiteUrls.length
        ? `Every URL in the sitemap is on another host (e.g. ${discovery.offsiteUrls[0]}); none were fetched`
        : "No URLs found in sitemap.xml";
    throw new Error(detail);
  }

  // Every redirect hop is re-checked: stay on this site (apex and www count as
  // one site) and never step into a path robots.txt disallows.
  const allowHop = (nextUrl) => {
    if (!isOnSite(nextUrl, discovery.effectiveOrigin)) return "offsite";
    const u = new URL(nextUrl);
    if (discovery.robotsFound && !isAllowed(discovery.robotsParsed.groups, robotsAgent, u.pathname + u.search)) {
      return "robots";
    }
    return "ok";
  };

  const queue = discovery.urls.slice(0, maxPages);
  const results = new Array(queue.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= queue.length) break;
      const url = queue[idx];

      // Check robots.txt before fetching
      let urlPath = "/";
      try {
        const u = new URL(url);
        urlPath = u.pathname + u.search;
      } catch {
        urlPath = "/";
      }

      if (discovery.robotsFound && !isAllowed(discovery.robotsParsed.groups, robotsAgent, urlPath)) {
        results[idx] = {
          url,
          finalUrl: url,
          status: 0,
          redirected: false,
          redirectChain: [],
          blockedByRobots: true,
          noindex: false,
          error: "Blocked by robots.txt",
          analysis: null,
        };
        continue;
      }

      const res = await fetchWithRedirects(url, { fetchImpl, userAgent, timeoutMs, maxBodyBytes, allowHop });
      if (res.blockedByRobots) {
        results[idx] = {
          url,
          finalUrl: res.finalUrl,
          status: 0,
          redirected: true,
          redirectChain: res.redirectChain,
          blockedByRobots: true,
          noindex: false,
          error: res.error,
          analysis: null,
        };
        continue;
      }
      const xRobotsNoindex = /\b(?:noindex|none)\b/i.test(res.headers["x-robots-tag"] || "");
      const contentType = (res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const urlExtNonHtml = STATIC_EXT_RE.test(urlPath.split("?")[0]);
      const headerNonHtml =
        Boolean(contentType) && !contentType.includes("html") && !contentType.includes("xhtml");
      const isNonHtml = res.ok && (headerNonHtml || (!contentType && urlExtNonHtml));

      let analysis = null;
      // An empty 200 HTML page is analyzed too: it should report a missing
      // title and thin content, not pass as clean.
      if (res.ok && !isNonHtml) {
        analysis = analyzePageHtml(res.body || "", res.finalUrl || url);
      }

      results[idx] = {
        url,
        finalUrl: res.finalUrl || url,
        status: res.status,
        redirected: res.redirected,
        redirectChain: res.redirectChain,
        blockedByRobots: false,
        isNonHtml,
        contentType,
        noindex: xRobotsNoindex || Boolean(analysis && analysis.metaNoindex),
        error: res.error,
        lastmod: discovery.lastmodByUrl ? discovery.lastmodByUrl.get(url) || null : null,
        analysis,
      };

      if (delayMs > 0 && cursor < queue.length) {
        await sleep(delayMs);
      }
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(concurrency, queue.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  // Phase 2: probe internal links that point OUTSIDE the sitemap. Without this,
  // a link to a 404 page that is not in sitemap.xml is invisible, and so is a
  // real, indexable page the sitemap forgot to list.
  const linkProbes = await probeOffSitemapLinks(results, discovery, {
    fetchImpl,
    userAgent,
    timeoutMs,
    concurrency,
    delayMs,
    maxBodyBytes,
    robotsAgent,
    allowHop,
    maxLinkProbes: options.maxLinkProbes !== undefined ? options.maxLinkProbes : DEFAULT_MAX_LINK_PROBES,
  });

  return aggregateFindings(results, { ...discovery, linkProbes, now: options.now });
}

async function probeOffSitemapLinks(results, discovery, opts) {
  const { fetchImpl, userAgent, timeoutMs, concurrency, delayMs, maxLinkProbes, maxBodyBytes, robotsAgent = "*", allowHop = null } = opts;
  const probes = { results: [], skipped: 0, robotsSkipped: 0 };
  if (!maxLinkProbes || maxLinkProbes <= 0) return probes;

  // Known by exact URL: a sitemap page at /docs/ says nothing about /docs.
  const known = new Set();
  for (const p of results) {
    if (!p) continue;
    known.add(sameUrlString(p.url));
    if (p.finalUrl) known.add(sameUrlString(p.finalUrl));
  }

  const targets = [];
  const queued = new Set();
  for (const p of results) {
    if (!p || !p.analysis) continue;
    for (const key of p.analysis.internalLinks) {
      const variants = (p.analysis.internalLinkVariants && p.analysis.internalLinkVariants[key]) || [
        (p.analysis.internalLinkHrefs && p.analysis.internalLinkHrefs[key]) || key,
      ];
      for (const href of variants) {
        const exact = sameUrlString(href);
        if (known.has(exact) || queued.has(exact)) continue;
        queued.add(exact);
        if (!isOnSite(href, discovery.effectiveOrigin)) continue; // e.g. another port on this hostname
        let path = "/";
        try {
          const u = new URL(href);
          path = u.pathname + u.search;
        } catch {
          continue;
        }
        if (discovery.robotsFound && !isAllowed(discovery.robotsParsed.groups, robotsAgent, path)) {
          probes.robotsSkipped++;
          continue;
        }
        targets.push(href);
      }
    }
  }

  const work = targets.slice(0, maxLinkProbes);
  probes.skipped = targets.length - work.length;
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= work.length) break;
      const url = work[idx];
      const res = await fetchWithRedirects(url, { fetchImpl, userAgent, timeoutMs, maxBodyBytes, allowHop });
      const contentType = (res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const isNonHtml = res.ok && Boolean(contentType) && !contentType.includes("html");
      let metaNoindex = false;
      let canonical = "";
      if (res.ok && !isNonHtml && res.body) {
        const a = analyzePageHtml(res.body, res.finalUrl || url);
        metaNoindex = a.metaNoindex;
        if (a.canonical) {
          try {
            canonical = new URL(a.canonical, res.finalUrl || url).toString();
          } catch {
            canonical = "";
          }
        }
      }
      probes.results.push({
        url,
        finalUrl: res.finalUrl || url,
        status: res.status,
        redirected: res.redirected,
        redirectChain: res.redirectChain,
        error: res.error,
        blockedByRobots: Boolean(res.blockedByRobots),
        isNonHtml,
        noindex: metaNoindex || /\b(?:noindex|none)\b/i.test(res.headers["x-robots-tag"] || ""),
        canonical,
      });
      if (delayMs > 0 && cursor < work.length) await sleep(delayMs);
    }
  }
  const workers = [];
  for (let w = 0; w < Math.min(concurrency, work.length); w++) workers.push(worker());
  await Promise.all(workers);
  return probes;
}

// ---------------------------------------------------------------------------
// Baseline diff: did the fixes land, and did anything regress?
// ---------------------------------------------------------------------------

// Items carry volatile annotations ("(12 chars)", "(HTTP 404)"); the stable key
// is the item with its trailing parenthetical removed, so a title that changes
// from 72 to 66 chars is still the same finding.
function issueItemKey(item, issueId) {
  // uniform_lastmod is one site-wide finding; its text carries the build
  // timestamp, which changes every deploy and is not a new problem.
  if (issueId === "uniform_lastmod") return "uniform_lastmod";
  // Annotations are always separated by whitespace; a parenthetical glued to
  // the URL ("/post(draft)") is part of the URL and must survive.
  return String(item).replace(/\s+\([^()]*\)\s*$/, "").trim();
}

function diffReports(baseline, current) {
  if (!baseline || !Array.isArray(baseline.issues)) {
    throw new Error("baseline is not a site-crawl --json report (no issues array)");
  }
  // Group findings (duplicate titles) diff per member page, but only when both
  // reports carry members; a baseline from before members existed falls back
  // to display lines so an upgrade does not read as a wave of changes.
  const memberIds = new Set();
  const hasMembers = (report, id) => report.issues.some((i) => i.id === id && Array.isArray(i.members));
  for (const issue of current.issues) {
    if (hasMembers(current, issue.id) && (hasMembers(baseline, issue.id) || !baseline.issues.some((i) => i.id === issue.id))) {
      memberIds.add(issue.id);
    }
  }
  for (const issue of baseline.issues) {
    if (hasMembers(baseline, issue.id) && !current.issues.some((i) => i.id === issue.id)) memberIds.add(issue.id);
  }
  const index = (report) => {
    const map = new Map();
    for (const issue of report.issues) {
      const items = new Map();
      if (memberIds.has(issue.id) && Array.isArray(issue.members)) {
        for (const m of issue.members) items.set(m, m);
      } else {
        for (const u of issue.urls || []) items.set(issueItemKey(u, issue.id), u);
      }
      map.set(issue.id, { severity: issue.severity, message: issue.message, items });
    }
    return map;
  };
  const before = index(baseline);
  const after = index(current);
  const introduced = [];
  const resolved = [];
  let persisting = 0;

  for (const [id, cur] of after.entries()) {
    const prev = before.get(id);
    for (const [key, item] of cur.items.entries()) {
      if (prev && prev.items.has(key)) persisting++;
      else introduced.push({ id, severity: cur.severity, item });
    }
  }
  for (const [id, prev] of before.entries()) {
    const cur = after.get(id);
    for (const [key, item] of prev.items.entries()) {
      if (!cur || !cur.items.has(key)) resolved.push({ id, severity: prev.severity, item });
    }
  }

  const sameOrigin =
    baseline.summary && current.summary ? baseline.summary.origin === current.summary.origin : true;
  return {
    baselineOrigin: baseline.summary ? baseline.summary.origin : null,
    sameOrigin,
    introduced,
    resolved,
    persisting,
    newCritical: introduced.filter((i) => i.severity === "critical").length,
  };
}

function formatDiffLines(diff, { markdown = false } = {}) {
  const lines = [];
  const head = markdown ? "## Changes since baseline" : "CHANGES SINCE BASELINE:";
  lines.push(head);
  if (markdown) lines.push("");
  if (!diff.sameOrigin) {
    lines.push(`${markdown ? "> " : "  "}Note: baseline was crawled from ${diff.baselineOrigin}, a different origin.`);
  }
  lines.push(
    `${markdown ? "" : "  "}${diff.resolved.length} resolved, ${diff.introduced.length} new (${diff.newCritical} critical), ${diff.persisting} unchanged`,
  );
  if (markdown) lines.push("");
  const section = (label, list, tag) => {
    if (list.length === 0) return;
    lines.push(markdown ? `**${label}**` : `  ${label}:`);
    if (markdown) lines.push("");
    for (const entry of list.slice(0, markdown ? 30 : 10)) {
      lines.push(markdown ? `- \`${entry.id}\` ${entry.item}` : `    [${tag}] ${entry.id}: ${entry.item}`);
    }
    const cap = markdown ? 30 : 10;
    if (list.length > cap) lines.push(markdown ? `- *...and ${list.length - cap} more*` : `    ... (+${list.length - cap} more)`);
    if (markdown) lines.push("");
  };
  section("New", diff.introduced, "NEW");
  section("Resolved", diff.resolved, "FIXED");
  lines.push("");
  return lines;
}

// ---------------------------------------------------------------------------
// Formatters (terminal & Markdown)
// ---------------------------------------------------------------------------

function formatTerminal(report) {
  const s = report.summary;
  const lines = [];
  lines.push(`Site Crawl Audit — ${s.origin}`);
  lines.push("");
  lines.push(
    `Pages crawled: ${s.totalUrlsCrawled}  (200 OK: ${s.okPages}, redirects: ${s.redirectPages}, broken: ${s.brokenPages}, robots-blocked: ${s.robotsBlocked})`,
  );
  lines.push(
    `Coverage:      canonical ${s.canonicalCoveragePct}% | JSON-LD ${s.schemaCoveragePct}% | og:image ${s.ogImageCoveragePct}% | dateModified ${s.dateModifiedCoveragePct}% | lastmod ${s.lastmodCoveragePct}%`,
  );
  lines.push(`Sitemap URLs:  ${s.sitemapUrls}${s.sitemapComplete === false ? " (sitemap only partly read; not-in-sitemap check skipped)" : ""}`);
  lines.push(`Orphan pages:  ${s.orphanCheck && s.orphanCheck !== "ran" ? s.orphanCheck : s.orphanPages}`);
  lines.push(
    `Link probes:   ${s.linksProbed} off-sitemap internal links checked${s.linkProbesSkipped ? ` (${s.linkProbesSkipped} more skipped; raise --max-link-probes)` : ""}, ${s.notInSitemapCheck && s.notInSitemapCheck !== "ran" ? `not-in-sitemap check ${s.notInSitemapCheck}` : `${s.notInSitemap} indexable but not in sitemap`}`,
  );
  lines.push("");

  if (report.diff) lines.push(...formatDiffLines(report.diff));

  const critical = report.issues.filter((i) => i.severity === "critical");
  const warnings = report.issues.filter((i) => i.severity === "warning");

  if (critical.length === 0 && warnings.length === 0) {
    lines.push("[PASS] Clean crawl — 0 critical issues and 0 warnings.");
    return lines.join("\n") + "\n";
  }

  if (critical.length > 0) {
    lines.push(`CRITICAL ISSUES (${critical.length} categories):`);
    for (const issue of critical) {
      lines.push(`  [FAIL] ${issue.id} (${issue.count}): ${issue.message}`);
      for (const u of issue.urls.slice(0, 5)) {
        lines.push(`         - ${u}`);
      }
      if (issue.urls.length > 5) {
        lines.push(`         ... (+${issue.urls.length - 5} more)`);
      }
    }
    lines.push("");
  } else {
    lines.push("CRITICAL ISSUES: 0");
    lines.push("");
  }

  if (warnings.length > 0) {
    lines.push(`WARNINGS (${warnings.length} categories):`);
    for (const issue of warnings) {
      lines.push(`  [WARN] ${issue.id} (${issue.count}): ${issue.message}`);
      for (const u of issue.urls.slice(0, 5)) {
        lines.push(`         - ${u}`);
      }
      if (issue.urls.length > 5) {
        lines.push(`         ... (+${issue.urls.length - 5} more)`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [];
  lines.push(`# Site Crawl Audit — ${s.origin}`);
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("|---|---|");
  lines.push(`| Pages crawled | ${s.totalUrlsCrawled} |`);
  lines.push(`| 200 OK / Redirects / Broken | ${s.okPages} / ${s.redirectPages} / ${s.brokenPages} |`);
  lines.push(`| Canonical coverage | ${s.canonicalCoveragePct}% |`);
  lines.push(`| JSON-LD coverage | ${s.schemaCoveragePct}% |`);
  lines.push(`| OG image coverage | ${s.ogImageCoveragePct}% |`);
  lines.push(`| dateModified coverage | ${s.dateModifiedCoveragePct}% |`);
  lines.push(`| Sitemap lastmod coverage | ${s.lastmodCoveragePct}% |`);
  lines.push(`| Sitemap URLs | ${s.sitemapUrls}${s.sitemapComplete === false ? " (partly read; not-in-sitemap check skipped)" : ""} |`);
  lines.push(`| Orphan sitemap pages | ${s.orphanCheck && s.orphanCheck !== "ran" ? s.orphanCheck : s.orphanPages} |`);
  lines.push(`| Off-sitemap links probed | ${s.linksProbed}${s.linkProbesSkipped ? ` (+${s.linkProbesSkipped} skipped)` : ""} |`);
  lines.push(`| Indexable pages missing from sitemap | ${s.notInSitemapCheck && s.notInSitemapCheck !== "ran" ? s.notInSitemapCheck : s.notInSitemap} |`);
  lines.push("");

  if (report.diff) lines.push(...formatDiffLines(report.diff, { markdown: true }));

  if (report.issues.length === 0) {
    lines.push("All checks passed with 0 critical issues and 0 warnings.");
    return lines.join("\n") + "\n";
  }

  lines.push("## Findings");
  lines.push("");
  for (const issue of report.issues) {
    const badge = issue.severity === "critical" ? "CRITICAL" : "WARNING";
    lines.push(`### [${badge}] \`${issue.id}\` (${issue.count})`);
    lines.push(issue.message);
    lines.push("");
    for (const u of issue.urls.slice(0, 15)) {
      lines.push(`- ${u}`);
    }
    if (issue.urls.length > 15) {
      lines.push(`- *...and ${issue.urls.length - 15} more*`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

const FAIL_ON_MODES = ["critical", "warning", "regression", "never"];

function parseArgs(argv) {
  const opts = {
    url: null,
    sitemap: null,
    maxPages: DEFAULT_MAX_PAGES,
    concurrency: DEFAULT_CONCURRENCY,
    delayMs: DEFAULT_DELAY_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    userAgent: DEFAULT_UA,
    format: "terminal",
    maxLinkProbes: DEFAULT_MAX_LINK_PROBES,
    baseline: null,
    failOn: "critical",
    help: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.format = "json";
    } else if (arg === "--markdown") {
      opts.format = "markdown";
    } else if (arg === "--sitemap") {
      opts.sitemap = argv[++i];
    } else if (arg === "--max-pages") {
      opts.maxPages = Number(argv[++i]);
    } else if (arg === "--concurrency") {
      opts.concurrency = Number(argv[++i]);
    } else if (arg === "--delay") {
      opts.delayMs = Number(argv[++i]);
    } else if (arg === "--timeout") {
      opts.timeoutMs = Number(argv[++i]);
    } else if (arg === "--user-agent") {
      opts.userAgent = argv[++i];
    } else if (arg === "--max-link-probes") {
      opts.maxLinkProbes = Number(argv[++i]);
    } else if (arg === "--baseline") {
      opts.baseline = argv[++i];
    } else if (arg === "--fail-on") {
      opts.failOn = argv[++i];
      if (!FAIL_ON_MODES.includes(opts.failOn)) {
        throw new Error(`--fail-on must be one of: ${FAIL_ON_MODES.join(", ")}`);
      }
    } else if (!arg.startsWith("-") && !opts.url) {
      opts.url = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const USAGE = `Usage: node scripts/site-crawl.js <url> [options]

Options:
  --sitemap <url>       Explicit sitemap URL (default: from robots.txt or /sitemap.xml)
  --max-pages <n>       Maximum pages to crawl (default: ${DEFAULT_MAX_PAGES})
  --concurrency <n>     Concurrent fetches (default: ${DEFAULT_CONCURRENCY})
  --delay <ms>          Delay between requests per worker in ms (default: ${DEFAULT_DELAY_MS})
  --timeout <ms>        Per-request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --user-agent <ua>     Custom User-Agent string
  --max-link-probes <n> Off-sitemap internal links to check (default: ${DEFAULT_MAX_LINK_PROBES}; 0 disables)
  --baseline <file>     Diff against an earlier --json report (shows fixed / new findings)
  --fail-on <mode>      Exit 1 on: critical (default) | warning | regression (new
                        findings vs --baseline) | never
  --markdown            Output GitHub-flavored Markdown report
  --json                Output machine-readable JSON report
  --help, -h            Show this help message
`;

async function main(argv = process.argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`site-crawl: ${err.message}\n${USAGE}`);
    return 2;
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (!opts.url) {
    process.stderr.write(`site-crawl: missing <url>\n${USAGE}`);
    return 2;
  }

  if (!Number.isFinite(opts.maxPages) || opts.maxPages < 1) {
    process.stderr.write("site-crawl: --max-pages must be a positive integer\n");
    return 2;
  }

  if (!Number.isFinite(opts.maxLinkProbes) || opts.maxLinkProbes < 0) {
    process.stderr.write("site-crawl: --max-link-probes must be 0 or a positive integer\n");
    return 2;
  }
  if (opts.failOn === "regression" && !opts.baseline) {
    process.stderr.write("site-crawl: --fail-on regression needs --baseline <file>\n");
    return 2;
  }

  let baseline = null;
  if (opts.baseline) {
    try {
      baseline = JSON.parse(require("node:fs").readFileSync(opts.baseline, "utf8"));
      if (!Array.isArray(baseline.issues)) throw new Error("no issues array");
    } catch (err) {
      process.stderr.write(`site-crawl: cannot read --baseline ${opts.baseline}: ${err.message}\n`);
      return 2;
    }
  }

  let report;
  try {
    report = await runSiteCrawl(opts.url, opts);
    if (baseline) report.diff = diffReports(baseline, report);
  } catch (err) {
    process.stderr.write(`site-crawl: error: ${err.message}\n`);
    return 2;
  }

  if (opts.format === "json") {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else if (opts.format === "markdown") {
    process.stdout.write(formatMarkdown(report));
  } else {
    process.stdout.write(formatTerminal(report));
  }

  return exitCodeFor(report, opts.failOn);
}

function exitCodeFor(report, failOn = "critical") {
  if (failOn === "never") return 0;
  if (failOn === "warning") return report.issues.length > 0 ? 1 : 0;
  if (failOn === "regression") return report.diff && report.diff.introduced.length > 0 ? 1 : 0;
  return report.summary.criticalIssueTypes > 0 ? 1 : 0;
}

if (require.main === module) {
  main(process.argv).then((code) => process.exit(code));
}

module.exports = {
  extractSitemapXml,
  analyzePageHtml,
  aggregateFindings,
  runSiteCrawl,
  formatTerminal,
  formatMarkdown,
  diffReports,
  issueItemKey,
  exitCodeFor,
  parseLastmod,
  extractDateModified,
  normalizeGraphKey,
  parseArgs,
  main,
};
