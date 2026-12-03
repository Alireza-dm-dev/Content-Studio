// Safe URL fetch + light HTML extraction, shared by the LinkedIn resource
// journey and by calendar / post-idea URL analysis (lib/url-context.js).
// No external dependencies — Node's own http/https/dns + regex-based tag
// stripping only. Not a general-purpose scraper: good enough to pull a
// title/description/body text, product structured data and candidate links
// out of a normal server-rendered HTML page.
//
// SSRF protection (server-only module — never import from client code):
//   1. normalizeResourceUrl  — http(s) only, ports 80/443 only, no embedded
//      credentials, no internal hostnames, no private/reserved IP literals.
//   2. createSafeLookup      — every DNS answer for the host is checked; if ANY
//      address is private/reserved the request is refused. The same lookup is
//      the one the socket connects with, so the checked address IS the
//      connected address (no DNS-rebinding window between check and connect).
//   3. Redirects are followed manually; every hop goes through 1 + 2 again.
//   4. Timeouts, a response-size cap (applied after decompression) and an
//      HTML-only content-type check.
// There is deliberately NO third-party fallback (e.g. a reader proxy): a page
// that cannot be fetched directly is reported as failed.

import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import zlib from "node:zlib";

const FETCH_TIMEOUT_MS = 20000;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_BODY_TEXT_CHARS = 12000;
const MAX_CANDIDATE_LINKS = 20;
const MAX_REDIRECTS = 3;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
// Status codes fetch's own redirect:"follow" mode treats as redirects — kept
// identical here so manual redirect handling doesn't change which responses
// are considered redirects, only how their targets get validated.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const LISTING_PATH_RE = /\/(blog|blogs|articles|news)(\/|$)/i;
const ARTICLE_PATH_HINTS_RE = /\b(blog|blogs|article|articles|news|insights|resources)\b/i;
const EXCLUDED_LINK_RE = /\b(login|signup|sign-up|register|cart|checkout|privacy|terms|cookie|contact|about|pricing|category|categories|tag|tags|author|page|search|feed|rss)\b/i;
const SOCIAL_HOST_RE = /(facebook|twitter|x\.com|linkedin|instagram|youtube|tiktok|pinterest)\.com$/i;

export const PRIVATE_URL_ERROR = "Local, private, or internal network URLs are not allowed.";
const INTERNAL_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa", ".lan", ".intranet", ".corp"];

function blockedError(detail) {
  const err = new Error(detail ? `${PRIVATE_URL_ERROR} ${detail}` : PRIVATE_URL_ERROR);
  err.code = "URL_BLOCKED";
  return err;
}

// ─── IP address classification ─────────────────────────────────────────────────

function parseIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.some((n) => n > 255) ? null : octets;
}

// [a, b, c, d, prefixBits] — loopback, private, CGNAT, link-local (incl. cloud
// metadata 169.254.169.254), benchmarking, documentation, multicast, reserved.
const BLOCKED_IPV4 = [
  [0, 0, 0, 0, 8], [10, 0, 0, 0, 8], [100, 64, 0, 0, 10], [127, 0, 0, 0, 8],
  [169, 254, 0, 0, 16], [172, 16, 0, 0, 12], [192, 0, 0, 0, 24], [192, 0, 2, 0, 24],
  [192, 88, 99, 0, 24], [192, 168, 0, 0, 16], [198, 18, 0, 0, 15], [198, 51, 100, 0, 24],
  [203, 0, 113, 0, 24], [224, 0, 0, 0, 4], [240, 0, 0, 0, 4],
];

function ipv4ToInt(o) {
  return ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
}

function isBlockedIPv4(octets) {
  const value = ipv4ToInt(octets);
  return BLOCKED_IPV4.some(([a, b, c, d, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((ipv4ToInt([a, b, c, d]) & mask) >>> 0);
  });
}

/** Expands any IPv6 text form (incl. "::", embedded IPv4, zone ids) to 8 hextets, or null. */
function expandIPv6(ip) {
  let s = String(ip).toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone !== -1) s = s.slice(0, zone);
  let tail = [];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const o = parseIPv4(v4[1]);
    if (!o) return null;
    tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    s = s.slice(0, -v4[1].length);
    if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part) => (part ? part.split(":") : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : null;
  const needed = 8 - tail.length;
  let groups;
  if (rest === null) {
    if (head.length !== needed) return null;
    groups = head;
  } else {
    const zeros = needed - head.length - rest.length;
    if (zeros < 0) return null;
    groups = [...head, ...Array(zeros).fill("0"), ...rest];
  }
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return [...out, ...tail];
}

function embeddedIPv4(h, hiIndex) {
  return [h[hiIndex] >> 8, h[hiIndex] & 0xff, h[hiIndex + 1] >> 8, h[hiIndex + 1] & 0xff];
}

function isBlockedIPv6(h) {
  const zeroUntil = (n) => h.slice(0, n).every((x) => x === 0);
  if (zeroUntil(8)) return true;                                     // ::
  if (zeroUntil(7) && h[7] === 1) return true;                       // ::1
  if (zeroUntil(5) && h[5] === 0xffff) return isBlockedIPv4(embeddedIPv4(h, 6)); // ::ffff:a.b.c.d (mapped)
  if (zeroUntil(6)) return isBlockedIPv4(embeddedIPv4(h, 6));        // ::a.b.c.d (compatible)
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
    return isBlockedIPv4(embeddedIPv4(h, 6));                        // 64:ff9b::/96 NAT64
  }
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return true;   // 64:ff9b:1::/48 local NAT64
  if (h[0] === 0x2002) return isBlockedIPv4(embeddedIPv4(h, 1));     // 2002::/16 6to4
  if (h[0] === 0x2001 && h[1] === 0) return true;                    // 2001::/32 Teredo
  if (h[0] === 0x2001 && h[1] === 0xdb8) return true;                // documentation
  if (h[0] === 0x100 && h.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 discard
  if ((h[0] & 0xfe00) === 0xfc00) return true;                       // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80) return true;                       // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true;                       // fec0::/10 site-local
  if ((h[0] & 0xff00) === 0xff00) return true;                       // ff00::/8 multicast
  return false;
}

/** True only for a syntactically valid, publicly routable IPv4/IPv6 address. */
export function isPublicIpAddress(address) {
  const ip = String(address ?? "").replace(/^\[|\]$/g, "");
  const family = net.isIP(ip.split("%")[0]);
  if (family === 4) {
    const o = parseIPv4(ip);
    return Boolean(o) && !isBlockedIPv4(o);
  }
  if (family === 6) {
    const h = expandIPv6(ip);
    return Boolean(h) && !isBlockedIPv6(h);
  }
  return false;
}

function isInternalHostname(host) {
  if (host === "localhost" || INTERNAL_HOST_SUFFIXES.some((s) => host.endsWith(s))) return true;
  // Single-label names ("intranet", "db") only resolve on internal networks.
  return !host.includes(".");
}

// ─── normalizeResourceUrl ──────────────────────────────────────────────────────
// Validates and normalizes a user-supplied resource URL. Throws on anything
// that isn't a safe, well-formed http(s) URL. Synchronous: DNS answers are
// checked at connection time by createSafeLookup.
export function normalizeResourceUrl(inputUrl, { keepTrailingSlash = false } = {}) {
  if (typeof inputUrl !== "string" || !inputUrl.trim()) {
    throw new Error("A resource URL is required.");
  }

  const trimmed = inputUrl.trim();

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    // A bare domain or domain+path ("example.com", "example.com/blog") has no
    // scheme, so it isn't a parseable absolute URL on its own — that's what
    // users naturally paste, so retry assuming https:// before giving up.
    // URLs with an explicit (even disallowed) scheme, like "ftp://example.com",
    // already parsed successfully above and never reach this fallback.
    try {
      parsed = new URL(`https://${trimmed}`);
    } catch {
      throw new Error(
        `Enter a valid website URL, for example https://example.com/blog or example.com/blog. ("${trimmed}" isn't a usable URL.)`
      );
    }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

  if (!parsed.hostname) {
    throw new Error(
      "Enter a valid website URL, for example https://example.com/blog or example.com/blog."
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("URLs with an embedded username or password are not allowed.");
  }

  if (!ALLOWED_PORTS.has(parsed.port)) {
    throw new Error("Only standard web ports (80 and 443) are allowed.");
  }

  // WHATWG URL parsing already canonicalises decimal/hex/octal IPv4 forms
  // ("2130706433", "0x7f.1") to dotted quads, so one check covers them all.
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const literal = host.replace(/^\[|\]$/g, "");
  if (net.isIP(literal)) {
    if (!isPublicIpAddress(literal)) throw blockedError();
  } else if (isInternalHostname(host)) {
    throw blockedError();
  }

  // Drop the fragment — it never affects server-rendered content — and any
  // trailing slash duplication, but keep query string as-is (some listing
  // pages page through query params).
  parsed.hash = "";
  let normalized = parsed.toString();
  if (!keepTrailingSlash && normalized.endsWith("/") && parsed.pathname !== "/") {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

// ─── DNS-pinned lookup ─────────────────────────────────────────────────────────
// Used as the `lookup` option of http(s).request, so the address that passes
// the check is the address the socket connects to. Rejects the host if ANY of
// its addresses is non-public (defeats mixed public/private record tricks).
export function createSafeLookup(resolver = dns.lookup) {
  return function safeLookup(hostname, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const opts = typeof options === "number" ? { family: options } : (options || {});
    resolver(hostname, { all: true, family: opts.family || 0 }, (err, addresses) => {
      if (err) return callback(err);
      const list = (Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }])
        .filter((a) => a && a.address);
      if (!list.length) {
        const notFound = new Error(`Could not resolve ${hostname}.`);
        notFound.code = "ENOTFOUND";
        return callback(notFound);
      }
      if (list.some((a) => !isPublicIpAddress(a.address))) {
        return callback(blockedError(`(${hostname} resolves to a non-public address.)`));
      }
      if (opts.all) return callback(null, list.map((a) => ({ address: a.address, family: a.family })));
      return callback(null, list[0].address, list[0].family);
    });
  };
}

// ─── Transport ─────────────────────────────────────────────────────────────────
// One GET, no redirect following. Resolves to
//   { status, headers: { get(name) }, body: string, bodyTruncated: boolean }
// The body is capped at maxBytes AFTER decompression (bounded zip bombs).
export function createNodeTransport({ lookup = createSafeLookup() } = {}) {
  return function nodeTransport({ url, headers = {}, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_BODY_BYTES }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };

      let target;
      try { target = new URL(url); } catch (err) { finish(reject, err); return; }
      const mod = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
      if (!mod) { finish(reject, new Error("Only http:// and https:// URLs are supported.")); return; }

      const req = mod.request(target, { method: "GET", headers, lookup, agent: false }, (res) => {
        const getHeader = (name) => {
          const v = res.headers[String(name).toLowerCase()];
          return Array.isArray(v) ? v.join(", ") : (v ?? null);
        };
        const status = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(status)) {
          res.resume();
          finish(resolve, { status, headers: { get: getHeader }, body: "", bodyTruncated: false });
          return;
        }

        let stream = res;
        const encoding = String(getHeader("content-encoding") || "").toLowerCase().trim();
        if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(zlib.createGunzip());
        else if (encoding === "deflate") stream = res.pipe(zlib.createInflate());
        else if (encoding === "br") stream = res.pipe(zlib.createBrotliDecompress());

        const chunks = [];
        let size = 0;
        let truncated = false;
        const done = () => finish(resolve, {
          status,
          headers: { get: getHeader },
          body: Buffer.concat(chunks).toString("utf8"),
          bodyTruncated: truncated,
        });
        stream.on("data", (chunk) => {
          if (settled) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size > maxBytes) {
            truncated = true;
            const over = size - maxBytes;
            chunks[chunks.length - 1] = chunk.subarray(0, chunk.length - over);
            done();
            res.destroy();
          }
        });
        stream.on("end", done);
        stream.on("error", (err) => finish(reject, err));
        res.on("error", (err) => finish(reject, err));
      });

      timer = setTimeout(() => {
        const err = new Error("timeout");
        err.code = "URL_TIMEOUT";
        req.destroy(err);
        finish(reject, err);
      }, timeoutMs);
      req.on("error", (err) => finish(reject, err));
      req.end();
    });
  };
}

const defaultTransport = createNodeTransport();

// ─── fetchAndExtractResource ───────────────────────────────────────────────────
// Fetches a normalized URL and extracts a lightweight content summary from it.
// Options are for URL analysis and tests; the LinkedIn routes call it with the
// URL only and keep their previous defaults and error messages.
export async function fetchAndExtractResource(inputUrl, { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_BODY_BYTES, transport = defaultTransport } = {}) {
  let url = normalizeResourceUrl(inputUrl);
  const deadline = Date.now() + timeoutMs;

  // redirects are followed manually — a public URL can redirect to a private/
  // internal one (e.g. http://169.254.169.254/); every hop is re-validated by
  // normalizeResourceUrl and, at connect time, by the DNS-pinned lookup.
  let response;
  let redirectCount = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out fetching ${url} after ${timeoutMs}ms.`);
    let attempt;
    try {
      attempt = await transport({
        url,
        timeoutMs: remaining,
        maxBytes,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; ContentStudioBot/1.0; +resource-import)",
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Encoding": "gzip, deflate, br",
        },
      });
    } catch (err) {
      if (err?.code === "URL_BLOCKED") throw new Error(err.message);
      if (err?.code === "URL_TIMEOUT" || err?.name === "AbortError") {
        throw new Error(`Timed out fetching ${url} after ${timeoutMs}ms.`);
      }
      const message = err?.message || String(err);
      if (/blocked|cors|forbidden|429|403/i.test(message)) {
        throw new Error(`Request blocked or rate limited while fetching ${url}. The website may have rejected the request.`);
      }
      throw new Error(`Could not fetch ${url}: ${message}`);
    }

    if (!REDIRECT_STATUSES.has(attempt.status)) {
      response = attempt;
      break;
    }

    redirectCount += 1;
    if (redirectCount > MAX_REDIRECTS) {
      throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}) while fetching ${inputUrl}.`);
    }

    const location = attempt.headers.get("location");
    if (!location || !location.trim()) {
      throw new Error(`Redirect from ${url} did not include a usable Location header.`);
    }

    let resolved;
    try {
      resolved = new URL(location.trim(), url);
    } catch {
      throw new Error(`Redirect from ${url} pointed to an invalid URL: "${location.trim()}".`);
    }

    try {
      // Redirect targets are used exactly as given (only validated): stripping a
      // trailing slash here loops forever on servers that redirect /a → /a/.
      url = normalizeResourceUrl(resolved.toString(), { keepTrailingSlash: true });
    } catch (err) {
      throw new Error(`Redirect target was rejected: ${err.message}`);
    }
  }

  if (response.status < 200 || response.status > 299) {
    throw new Error(`Fetching ${url} failed with status ${response.status}.`);
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
    throw new Error(`Unsupported content type for ${url}: "${contentType}". Expected an HTML page.`);
  }

  const finalUrl = url;
  const html = response.body || "";
  const rawHtmlLength = html.length;

  const title = extractTitle(html);
  const description = extractMetaDescription(html);
  const fullBodyText = extractFullBodyText(html);
  const bodyText = fullBodyText.length > MAX_BODY_TEXT_CHARS ? fullBodyText.slice(0, MAX_BODY_TEXT_CHARS) : fullBodyText;
  const links = extractLinks(html, finalUrl);
  const ogTitle = extractOgTitle(html);
  const ogImage = extractOgImage(html);
  const ogSiteName = extractOgSiteName(html);

  return {
    url,
    finalUrl,
    title: title || ogTitle,
    description,
    bodyText,
    links,
    ogImage,
    ogSiteName,
    rawHtmlLength,
    // Additions for URL analysis (ignored by the LinkedIn journey).
    mainText: extractMainText(html),
    products: extractJsonLdProducts(html),
    htmlTruncated: Boolean(response.bodyTruncated),
    bodyTextTruncated: fullBodyText.length > MAX_BODY_TEXT_CHARS,
  };
}

// ─── Linear-time HTML helpers ───────────────────────────────────────────────────
// Every helper below walks the document with indexOf and only moves forward,
// so cost is linear in the page size whatever the markup looks like. Lazy
// regexes such as /<x[\s\S]*?<\/x>/ or /<[^>]+>/ are quadratic on pages with
// many unclosed tags and can block the Node event loop for minutes.

const MAX_TAG_CHARS = 4000;
const MAX_META_TAGS = 500;
const MAX_LINKS_SCANNED = 3000;
const BODY_BREAK_CLOSERS = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "br", "section", "article", "header", "footer"]);
const MAIN_BREAK_CLOSERS = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dt", "dd", "tr", "section", "article", "blockquote", "pre", "table", "ul", "ol"]);
const MAIN_BREAK_OPENERS = new Set(["br", "hr"]);

/** ASCII-only lower-casing: same length as the input, so indexes line up. */
function asciiLower(str) {
  return str.replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

const isNameChar = (ch) => Boolean(ch) && /[a-z0-9-]/.test(ch);

/** Index of the next "<name" whose tag name is exactly `name`, or -1. */
function findOpenTag(lc, name, from) {
  const needle = `<${name}`;
  let i = lc.indexOf(needle, from);
  while (i !== -1 && isNameChar(lc[i + needle.length])) i = lc.indexOf(needle, i + needle.length);
  return i;
}

/** Removes <name …>…</name> elements. An unclosed element runs to the end of the page. */
function removeElements(html, name) {
  const lc = asciiLower(html);
  const parts = [];
  let i = 0;
  for (;;) {
    const start = findOpenTag(lc, name, i);
    if (start === -1) { parts.push(html.slice(i)); break; }
    parts.push(html.slice(i, start), " ");
    const close = lc.indexOf(`</${name}`, start + name.length + 1);
    if (close === -1) break;
    const gt = lc.indexOf(">", close);
    i = gt === -1 ? html.length : gt + 1;
  }
  return parts.join("");
}

function removeComments(html) {
  const parts = [];
  let i = 0;
  for (;;) {
    const start = html.indexOf("<!--", i);
    if (start === -1) { parts.push(html.slice(i)); break; }
    parts.push(html.slice(i, start), " ");
    const end = html.indexOf("-->", start + 4);
    if (end === -1) break;
    i = end + 3;
  }
  return parts.join("");
}

function tagNameAt(html, lt) {
  const m = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 40));
  return m ? { name: m[1].toLowerCase(), closing: html[lt + 1] === "/" } : null;
}

/**
 * Replaces tags with a space (or a newline for the given block tags). Text
 * after a "<" with no later ">" is kept as text, matching the old regex.
 */
function stripTags(html, { closers = null, openers = null } = {}) {
  const parts = [];
  let i = 0;
  for (;;) {
    const lt = html.indexOf("<", i);
    if (lt === -1) { parts.push(html.slice(i)); break; }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) { parts.push(html.slice(i)); break; }
    parts.push(html.slice(i, lt));
    let sep = " ";
    if (closers || openers) {
      const tag = tagNameAt(html, lt);
      if (tag && ((tag.closing && closers?.has(tag.name)) || (!tag.closing && openers?.has(tag.name)))) sep = "\n";
    }
    parts.push(sep);
    i = gt + 1;
  }
  return parts.join("");
}

/** Inner HTML of the first <name> element (to the end of the page if unclosed), or null. */
function firstElementInner(html, lc, name) {
  const start = findOpenTag(lc, name, 0);
  if (start === -1) return null;
  const gt = lc.indexOf(">", start);
  if (gt === -1) return null;
  const close = lc.indexOf(`</${name}`, gt + 1);
  return html.slice(gt + 1, close === -1 ? html.length : close);
}

/** Each "<name …>" opening tag (capped length), in order. */
function* openingTags(html, lc, name, limit) {
  let i = 0;
  let count = 0;
  while (count < limit) {
    const start = findOpenTag(lc, name, i);
    if (start === -1) return;
    const gt = lc.indexOf(">", start);
    if (gt === -1) return;
    count++;
    yield { start, end: gt + 1, tag: html.slice(start, Math.min(gt + 1, start + MAX_TAG_CHARS)) };
    i = gt + 1;
  }
}

const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function parseAttributes(tag) {
  const attrs = {};
  for (const a of tag.matchAll(ATTR_RE)) {
    const name = a[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = a[2] ?? a[3] ?? a[4] ?? "";
  }
  return attrs;
}

function extractTitle(html) {
  const inner = firstElementInner(html, asciiLower(html), "title");
  return inner ? decodeEntities(collapseWhitespace(stripTags(inner))) : "";
}

function readMetaTags(html) {
  const lc = asciiLower(html);
  return [...openingTags(html, lc, "meta", MAX_META_TAGS)].map((t) => parseAttributes(t.tag));
}

// First matching tag in `keys` priority order, keyed by name= or property=.
function metaContent(html, keys) {
  const tags = readMetaTags(html);
  for (const key of keys) {
    for (const t of tags) {
      const id = (t.name ?? t.property ?? "").toLowerCase();
      if (id === key && typeof t.content === "string") return decodeEntities(collapseWhitespace(t.content));
    }
  }
  return "";
}

function extractMetaDescription(html) {
  return metaContent(html, ["description", "og:description"]);
}

function extractOgTitle(html) {
  return metaContent(html, ["og:title", "twitter:title"]);
}

function extractOgImage(html) {
  return metaContent(html, ["og:image", "twitter:image"]);
}

function extractOgSiteName(html) {
  return metaContent(html, ["og:site_name"]);
}

function extractFullBodyText(html) {
  // Block-level closing tags become line breaks so paragraphs/headings don't
  // run together, then all whitespace is collapsed (LinkedIn's bodyText shape).
  const text = stripTags(stripNonContentTags(html), { closers: BODY_BREAK_CLOSERS });
  return decodeEntities(collapseWhitespace(text));
}

// Main readable content with paragraph breaks preserved: prefers <main>, then
// <article>, then <body>, and drops navigation, headers, footers, sidebars and forms.
function extractMainText(html) {
  let cleaned = stripNonContentTags(html);
  for (const name of ["nav", "header", "footer", "aside", "form"]) cleaned = removeElements(cleaned, name);
  const lc = asciiLower(cleaned);
  const main =
    firstElementInner(cleaned, lc, "main") ??
    firstElementInner(cleaned, lc, "article") ??
    firstElementInner(cleaned, lc, "body") ??
    cleaned;
  return decodeEntities(stripTags(main, { closers: MAIN_BREAK_CLOSERS, openers: MAIN_BREAK_OPENERS }))
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

// ─── JSON-LD product data ───────────────────────────────────────────────────────
// Reads schema.org Product / ProductGroup objects from
// <script type="application/ld+json"> blocks (incl. @graph and nested
// mainEntity / itemListElement). Values are plain-text only and capped.
const PRODUCT_TYPES = new Set(["product", "productgroup", "individualproduct", "productmodel"]);

function ldText(value, max = 300) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if (Array.isArray(value)) return value.map((v) => ldText(v, max)).filter(Boolean).join(", ").slice(0, max);
    return ldText(value.name ?? value["@value"] ?? "", max);
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "";
  const text = decodeEntities(collapseWhitespace(stripTags(String(value).slice(0, 20000))));
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function ldTypes(node) {
  return [].concat(node?.["@type"] ?? []).map((t) => String(t).toLowerCase().replace(/^.*[/#]/, ""));
}

function normalizeLdOffer(offer) {
  if (!offer || typeof offer !== "object") return null;
  const isAggregate = ldTypes(offer).includes("aggregateoffer");
  const out = {
    price: ldText(offer.price ?? offer.priceSpecification?.price, 40),
    lowPrice: isAggregate ? ldText(offer.lowPrice, 40) : "",
    highPrice: isAggregate ? ldText(offer.highPrice, 40) : "",
    currency: ldText(offer.priceCurrency ?? offer.priceSpecification?.priceCurrency, 10),
    availability: ldText(offer.availability, 80).replace(/^https?:\/\/schema\.org\//i, ""),
  };
  return Object.values(out).some(Boolean) ? out : null;
}

function normalizeLdProduct(p) {
  const offers = [].concat(p.offers ?? []).map(normalizeLdOffer).filter(Boolean).slice(0, 5);
  const properties = [].concat(p.additionalProperty ?? [])
    .map((x) => ({ name: ldText(x?.name, 80), value: ldText(x?.value ?? x?.valueReference, 200) }))
    .filter((x) => x.name && x.value)
    .slice(0, 20);
  const rating = p.aggregateRating && typeof p.aggregateRating === "object"
    ? { value: ldText(p.aggregateRating.ratingValue, 10), count: ldText(p.aggregateRating.reviewCount ?? p.aggregateRating.ratingCount, 12) }
    : null;
  return {
    name: ldText(p.name, 200),
    description: ldText(p.description, 1200),
    brand: ldText(p.brand, 120),
    model: ldText(p.model, 120),
    sku: ldText(p.sku, 60),
    gtin: ldText(p.gtin13 ?? p.gtin12 ?? p.gtin14 ?? p.gtin8 ?? p.gtin ?? p.mpn, 60),
    category: ldText(p.category, 160),
    material: ldText(p.material, 120),
    color: ldText(p.color, 80),
    offers,
    properties,
    rating: rating && rating.value ? rating : null,
    // Listed only (never fetched): absolute http(s) URLs from `image`.
    images: ldImageUrls(p.image),
  };
}

function ldImageUrls(value) {
  const out = [];
  for (const item of [].concat(value ?? []).slice(0, 20)) {
    const raw = typeof item === "string" ? item : (item && typeof item === "object" ? item.url ?? item.contentUrl : null);
    if (typeof raw !== "string" || raw.length > 500) continue;
    try {
      const u = new URL(raw.trim());
      if ((u.protocol === "http:" || u.protocol === "https:") && !out.includes(u.href)) out.push(u.href);
    } catch {
      // not an absolute URL — ignore
    }
    if (out.length >= 5) break;
  }
  return out;
}

export function extractJsonLdProducts(html) {
  const products = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 5 || products.length >= 3) return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, depth + 1)); return; }
    if (ldTypes(node).some((t) => PRODUCT_TYPES.has(t))) {
      const product = normalizeLdProduct(node);
      if (product.name || product.description) products.push(product);
    }
    for (const key of ["@graph", "mainEntity", "itemListElement", "item", "hasVariant"]) {
      if (node[key]) visit(node[key], depth + 1);
    }
  };
  const lc = asciiLower(html);
  let i = 0;
  while (products.length < 3) {
    const start = findOpenTag(lc, "script", i);
    if (start === -1) break;
    const gt = lc.indexOf(">", start);
    if (gt === -1) break;
    const close = lc.indexOf("</script", gt + 1);
    if (close === -1) break;
    const tag = lc.slice(start, Math.min(gt + 1, start + MAX_TAG_CHARS));
    if (/type\s*=\s*["']?application\/ld\+json/.test(tag)) {
      try {
        visit(JSON.parse(html.slice(gt + 1, close).trim()), 0);
      } catch {
        // Malformed JSON-LD is common; ignore that block.
      }
    }
    i = close + 8;
  }
  return products;
}

function stripNonContentTags(html) {
  let out = removeComments(html);
  for (const name of ["script", "style", "noscript", "svg"]) out = removeElements(out, name);
  return out;
}

function extractLinks(html, baseUrl) {
  const cleaned = stripNonContentTags(html);
  const lc = asciiLower(cleaned);
  const seen = new Set();
  const links = [];

  let i = 0;
  let scanned = 0;
  while (scanned < MAX_LINKS_SCANNED) {
    let start = lc.indexOf("<a", i);
    while (start !== -1 && !/\s/.test(lc[start + 2] || "")) start = lc.indexOf("<a", start + 2);
    if (start === -1) break;
    const gt = lc.indexOf(">", start);
    if (gt === -1) break;
    const close = lc.indexOf("</a", gt + 1);
    if (close === -1) break;
    scanned++;
    i = close + 3;

    const hrefMatch = /\shref\s*=\s*["']([^"'#][^"']*)["']/i.exec(cleaned.slice(start, Math.min(gt + 1, start + MAX_TAG_CHARS)));
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[1].trim();
    const text = decodeEntities(collapseWhitespace(stripTags(cleaned.slice(gt + 1, close))));

    let resolved;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;

    resolved.hash = "";
    const href = resolved.toString();
    const key = `${href}::${text}`;
    if (seen.has(key)) continue;
    seen.add(key);

    links.push({ href, text });
  }

  return links;
}

// ─── classifyResourceType ───────────────────────────────────────────────────────
// Best-effort classification of a resource URL as a single article, a blog
// listing page, or a general website — used to decide how suggestion
// generation should treat the resource.
export function classifyResourceType(inputUrl, extracted) {
  let path = "";
  try { path = new URL(inputUrl).pathname; } catch { path = ""; }

  const candidateLinks = extractCandidateArticleLinks(inputUrl, extracted);
  const bodyText = extracted?.bodyText || "";
  const hasSubstantialBody = bodyText.length > 800;
  const hasClearTitle = Boolean(extracted?.title && extracted.title.trim());

  if (LISTING_PATH_RE.test(path) || candidateLinks.length >= 6) {
    return "listing";
  }

  if (hasSubstantialBody && hasClearTitle && candidateLinks.length < 6) {
    return "article";
  }

  return "website";
}

// ─── extractCandidateArticleLinks ───────────────────────────────────────────────
// Filters extracted.links down to links that plausibly point at blog/article
// content, ranked by how strongly their path suggests an article, deduped
// and capped to a reasonable number for downstream LLM ranking.
export function extractCandidateArticleLinks(inputUrl, extracted) {
  const links = extracted?.links;
  if (!Array.isArray(links) || !links.length) return [];

  let originHost = "";
  try { originHost = new URL(inputUrl).hostname; } catch {}

  const seenUrls = new Set();
  const candidates = [];

  for (const { href, text } of links) {
    let parsed;
    try { parsed = new URL(href); } catch { continue; }

    // Keep to the same site — cross-site links in nav/footers are never the
    // "next article" a listing page is pointing at.
    if (originHost && parsed.hostname !== originHost) continue;
    if (SOCIAL_HOST_RE.test(parsed.hostname)) continue;

    const path = parsed.pathname || "/";
    if (path === "/" || path === "") continue;
    if (EXCLUDED_LINK_RE.test(path)) continue;

    const title = (text || "").trim();
    if (!title || title.length < 8) continue; // nav/icon links rarely have real titles

    const normalizedUrl = `${parsed.origin}${path}`;
    if (seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(normalizedUrl);

    const looksLikeArticle = ARTICLE_PATH_HINTS_RE.test(path);
    // Slugs with several hyphen-separated words are a strong article signal
    // (e.g. /blog/five-tips-for-x) beyond just the section name.
    const lastSegment = path.split("/").filter(Boolean).pop() || "";
    const slugWordCount = lastSegment.split("-").filter(Boolean).length;

    candidates.push({
      url: normalizedUrl,
      title,
      snippet: title,
      _score: (looksLikeArticle ? 2 : 0) + (slugWordCount >= 3 ? 1 : 0),
    });
  }

  candidates.sort((a, b) => b._score - a._score);

  return candidates.slice(0, MAX_CANDIDATE_LINKS).map(({ url, title, snippet }) => ({ url, title, snippet }));
}

function collapseWhitespace(str) {
  return (str || "").replace(/\s+/g, " ").trim();
}

const NAMED_ENTITIES = {
  bull: "•", middot: "·", times: "×", reg: "®", trade: "™", copy: "©", ndash: "–", mdash: "—",
  hellip: "…", deg: "°", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", euro: "€", pound: "£",
};

function decodeEntities(str) {
  if (!str) return "";
  return str
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&(bull|middot|times|reg|trade|copy|ndash|mdash|hellip|deg|rsquo|lsquo|rdquo|ldquo|euro|pound);/g, (_, name) => NAMED_ENTITIES[name])
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}
