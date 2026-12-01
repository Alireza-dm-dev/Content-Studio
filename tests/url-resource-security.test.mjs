// Security + extraction tests for the shared URL fetcher (lib/url-resource-utils.js):
// SSRF validation, DNS-pinned lookup (rebinding), redirect re-validation,
// response caps, no third-party fallback, JSON-LD / main-text extraction.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { readFileSync } from "node:fs";

import {
  isPublicIpAddress,
  normalizeResourceUrl,
  createSafeLookup,
  createNodeTransport,
  fetchAndExtractResource,
  extractJsonLdProducts,
  PRIVATE_URL_ERROR,
} from "../lib/url-resource-utils.js";

// ── IP classification ─────────────────────────────────────────────────────────
test("private, reserved and special-purpose addresses are not public", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.10",
    "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "[::ffff:10.0.0.1]",
    "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2001:0:4136:e378::1", "fe80::1%eth0",
  ]) assert.equal(isPublicIpAddress(ip), false, ip);
});

test("ordinary public addresses are public", () => {
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2002:0808:0808::"]) {
    assert.equal(isPublicIpAddress(ip), true, ip);
  }
  assert.equal(isPublicIpAddress("not-an-ip"), false);
});

// ── URL validation ────────────────────────────────────────────────────────────
test("normalizeResourceUrl rejects local, private, credentialed and non-standard-port URLs", () => {
  for (const u of [
    "http://localhost/", "http://LOCALHOST./x", "http://127.0.0.1/", "http://2130706433/", "http://0x7f.0.0.1/",
    "http://017700000001/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://169.254.169.254/latest/meta-data",
    "http://10.0.0.5/", "http://intranet/", "http://printer.local/", "http://db.internal/", "http://router.home.arpa/",
  ]) assert.throws(() => normalizeResourceUrl(u), /not allowed/, u);
  assert.throws(() => normalizeResourceUrl("https://user:pass@example.com/"), /username or password/);
  assert.throws(() => normalizeResourceUrl("https://example.com:8080/"), /ports/);
  assert.throws(() => normalizeResourceUrl("ftp://example.com/"), /Only http/);
  assert.throws(() => normalizeResourceUrl("file:///etc/passwd"), /Only http/);
});

test("normalizeResourceUrl keeps ordinary public URLs (and bare domains) working", () => {
  assert.equal(normalizeResourceUrl("example.com/blog/"), "https://example.com/blog");
  assert.equal(normalizeResourceUrl("https://example.com:443/a#frag"), "https://example.com/a");
  assert.equal(normalizeResourceUrl("http://93.184.216.34/page"), "http://93.184.216.34/page");
});

// ── DNS-pinned lookup ─────────────────────────────────────────────────────────
function fakeResolver(answers) {
  return (hostname, opts, cb) => setImmediate(() => cb(null, answers[hostname] ?? []));
}

test("safe lookup blocks a hostname that resolves to a private address", async () => {
  const lookup = createSafeLookup(fakeResolver({ "evil.example": [{ address: "127.0.0.1", family: 4 }] }));
  const err = await new Promise((resolve) => lookup("evil.example", {}, (e) => resolve(e)));
  assert.equal(err.code, "URL_BLOCKED");
  assert.match(err.message, /non-public/);
});

test("safe lookup blocks when ANY answer is private (mixed records) and for mapped IPv6", async () => {
  const lookup = createSafeLookup(fakeResolver({
    "mixed.example": [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }],
    "v6.example": [{ address: "::ffff:169.254.169.254", family: 6 }],
  }));
  for (const host of ["mixed.example", "v6.example"]) {
    const err = await new Promise((resolve) => lookup(host, {}, (e) => resolve(e)));
    assert.equal(err?.code, "URL_BLOCKED", host);
  }
});

test("safe lookup returns public answers in both callback shapes", async () => {
  const lookup = createSafeLookup(fakeResolver({ "ok.example": [{ address: "93.184.216.34", family: 4 }] }));
  const single = await new Promise((resolve) => lookup("ok.example", {}, (e, a, f) => resolve([e, a, f])));
  assert.deepEqual(single, [null, "93.184.216.34", 4]);
  const all = await new Promise((resolve) => lookup("ok.example", { all: true }, (e, a) => resolve([e, a])));
  assert.deepEqual(all, [null, [{ address: "93.184.216.34", family: 4 }]]);
});

test("DNS rebinding: the transport connects only through the checked lookup", async () => {
  // A host whose (only) DNS answer is loopback. The connection is refused by
  // the lookup itself, so no socket is ever opened to 127.0.0.1.
  let connections = 0;
  const server = http.createServer((req, res) => { connections++; res.end("secret"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const transport = createNodeTransport({
      lookup: createSafeLookup(fakeResolver({ "rebind.example": [{ address: "127.0.0.1", family: 4 }] })),
    });
    await assert.rejects(
      transport({ url: `http://rebind.example:${port}/`, timeoutMs: 2000 }),
      (err) => err.code === "URL_BLOCKED",
    );
    assert.equal(connections, 0);
  } finally {
    server.close();
  }
});

// ── Transport behaviour against a local server (permissive test lookup) ───────
const loopbackLookup = (hostname, opts, cb) => {
  if (typeof opts === "function") cb = opts;
  return opts?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
};

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://test.example:${server.address().port}`);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

test("transport caps the body after decompression and reports truncation", async () => {
  const big = "<p>" + "a".repeat(50_000) + "</p>";
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
    res.end(zlib.gzipSync(big));
  }, async (base) => {
    const transport = createNodeTransport({ lookup: loopbackLookup });
    const out = await transport({ url: `${base}/`, timeoutMs: 3000, maxBytes: 1000 });
    assert.equal(out.status, 200);
    assert.equal(out.bodyTruncated, true);
    assert.equal(Buffer.byteLength(out.body), 1000);
    const full = await transport({ url: `${base}/`, timeoutMs: 3000, maxBytes: 100_000 });
    assert.equal(full.bodyTruncated, false);
    assert.equal(full.body, big);
  });
});

test("transport times out slow servers", async () => {
  await withServer((req, res) => { setTimeout(() => res.end("late"), 2000); }, async (base) => {
    const transport = createNodeTransport({ lookup: loopbackLookup });
    const started = Date.now();
    await assert.rejects(transport({ url: `${base}/`, timeoutMs: 200 }), (e) => e.code === "URL_TIMEOUT");
    assert.ok(Date.now() - started < 1500);
  });
});

test("transport returns redirects without following them", async () => {
  await withServer((req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
    res.end();
  }, async (base) => {
    const transport = createNodeTransport({ lookup: loopbackLookup });
    const out = await transport({ url: `${base}/`, timeoutMs: 2000 });
    assert.equal(out.status, 302);
    assert.equal(out.headers.get("location"), "http://169.254.169.254/latest/meta-data");
  });
});

// ── fetchAndExtractResource with an injected transport ────────────────────────
function scriptedTransport(script) {
  const calls = [];
  const fn = async ({ url, timeoutMs, maxBytes }) => {
    calls.push({ url, timeoutMs, maxBytes });
    const step = typeof script === "function" ? script(url, calls.length) : script[url];
    if (!step) throw Object.assign(new Error(`connect ECONNREFUSED for ${url}`), { code: "ECONNREFUSED" });
    if (step instanceof Error) throw step;
    const headers = { "content-type": "text/html; charset=utf-8", ...(step.headers || {}) };
    return { status: step.status ?? 200, headers: { get: (n) => headers[n.toLowerCase()] ?? null }, body: step.body ?? "", bodyTruncated: Boolean(step.truncated) };
  };
  fn.calls = calls;
  return fn;
}

test("redirects to private addresses are rejected at every hop", async () => {
  for (const location of ["http://169.254.169.254/latest/meta-data", "http://localhost/admin", "http://[::1]/", "http://example.com:8080/"]) {
    const transport = scriptedTransport({ "https://public.example/start": { status: 301, headers: { location } } });
    await assert.rejects(
      fetchAndExtractResource("https://public.example/start", { transport }),
      /Redirect target was rejected/,
      location,
    );
    assert.equal(transport.calls.length, 1, "the private target is never requested");
  }
});

test("redirect chains are capped and relative redirects resolved", async () => {
  const loop = scriptedTransport((url, n) => ({ status: 302, headers: { location: `/hop${n}` } }));
  await assert.rejects(fetchAndExtractResource("https://public.example/", { transport: loop }), /Too many redirects/);
  const ok = scriptedTransport({
    "https://public.example/a": { status: 301, headers: { location: "/b" } },
    "https://public.example/b": { body: "<title>B</title><p>Hello</p>" },
  });
  const out = await fetchAndExtractResource("https://public.example/a", { transport: ok });
  assert.equal(out.finalUrl, "https://public.example/b");
  assert.equal(out.title, "B");
});

test("failures surface with the messages the LinkedIn routes classify — no third-party fallback", async () => {
  const cases = [
    [new Error("socket hang up"), /Could not fetch https:\/\/down\.example\/: socket hang up$/],
    [Object.assign(new Error("timeout"), { code: "URL_TIMEOUT" }), /Timed out fetching/],
    [Object.assign(new Error(`${PRIVATE_URL_ERROR} (x resolves to a non-public address.)`), { code: "URL_BLOCKED" }), /not allowed/],
  ];
  for (const [error, re] of cases) {
    const transport = scriptedTransport(() => error);
    await assert.rejects(fetchAndExtractResource("https://down.example/", { transport }), re);
    assert.equal(transport.calls.length, 1, "exactly one request: no retry through another service");
    assert.ok(transport.calls.every((c) => c.url.startsWith("https://down.example")));
  }
  await assert.rejects(
    fetchAndExtractResource("https://down.example/", { transport: scriptedTransport(() => ({ status: 403 })) }),
    /failed with status 403/,
  );
  await assert.rejects(
    fetchAndExtractResource("https://down.example/", { transport: scriptedTransport(() => ({ headers: { "content-type": "application/pdf" } })) }),
    /Unsupported content type/,
  );
  const src = readFileSync(new URL("../lib/url-resource-utils.js", import.meta.url), "utf8");
  assert.ok(!/jina/i.test(src.replace(/^\/\/.*$/gm, "")), "no reader-proxy code remains");
});

// ── Extraction ────────────────────────────────────────────────────────────────
const PRODUCT_PAGE = `<!doctype html><html><head><title>Solar Kit X200</title>
<meta name="description" content="A 5 kW rooftop kit.">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"SunCo"},
{"@type":"Product","name":"Solar Kit X200","brand":{"@type":"Brand","name":"SunCo"},"sku":"X200","description":"Five kilowatt kit &amp; inverter",
"additionalProperty":[{"@type":"PropertyValue","name":"Panel efficiency","value":"21.4%"}],
"offers":{"@type":"Offer","price":"4999.00","priceCurrency":"EUR","availability":"https://schema.org/InStock"}}]}</script>
<script type="application/ld+json">{ not json </script>
<script>var tracking = "ignore me";</script></head>
<body><nav>Home | Shop | Cart</nav><header>Big banner</header>
<main><h1>Solar Kit X200</h1><p>Generates up to 5 kW.</p><ul><li>25-year warranty</li><li>Installs in one day</li></ul></main>
<footer>© SunCo · Privacy</footer></body></html>`;

test("JSON-LD products are extracted (incl. @graph, offers, properties); malformed blocks ignored", () => {
  const [p, ...rest] = extractJsonLdProducts(PRODUCT_PAGE);
  assert.equal(rest.length, 0);
  assert.equal(p.name, "Solar Kit X200");
  assert.equal(p.brand, "SunCo");
  assert.equal(p.sku, "X200");
  assert.equal(p.description, "Five kilowatt kit & inverter");
  assert.deepEqual(p.offers[0], { price: "4999.00", lowPrice: "", highPrice: "", currency: "EUR", availability: "InStock" });
  assert.deepEqual(p.properties, [{ name: "Panel efficiency", value: "21.4%" }]);
});

test("main text keeps paragraphs and drops nav, header, footer and scripts; flags truncation", async () => {
  const transport = scriptedTransport({ "https://shop.example/x200": { body: PRODUCT_PAGE, truncated: true } });
  const out = await fetchAndExtractResource("https://shop.example/x200", { transport });
  assert.equal(out.mainText, "Solar Kit X200\nGenerates up to 5 kW.\n25-year warranty\nInstalls in one day");
  assert.ok(!/Cart|banner|Privacy|tracking/.test(out.mainText));
  assert.equal(out.products.length, 1);
  assert.equal(out.htmlTruncated, true);
  assert.equal(out.bodyTextTruncated, false);
  // Fields the LinkedIn journey relies on are unchanged in shape.
  for (const key of ["url", "finalUrl", "title", "description", "bodyText", "links", "ogImage", "ogSiteName", "rawHtmlLength"]) {
    assert.ok(key in out, key);
  }
});

// ── Denial of service: hostile markup must not block the event loop ──────────
test("extraction stays linear on hostile markup (unclosed tags, huge tags, many links)", async () => {
  const cases = {
    meta: '<meta name="description" content="' + "a ".repeat(40000),
    nav: "<nav>x ".repeat(60000),
    script: "<script>x ".repeat(60000),
    anchor: '<a href="/x">t '.repeat(60000),
    title: "<title>x ".repeat(60000),
    main: "<main>x ".repeat(60000),
    jsonld: '<script type="application/ld+json">{ '.repeat(30000),
    tags: "<div ".repeat(150000),
    comment: "<!-- x ".repeat(100000),
    metaMany: '<meta name="x" '.repeat(60000),
  };
  for (const [name, body] of Object.entries(cases)) {
    const html = body.slice(0, 1_000_000);
    const started = Date.now();
    const transport = async () => ({ status: 200, headers: { get: () => "text/html" }, body: html, bodyTruncated: false });
    await fetchAndExtractResource("https://hostile.example/", { transport });
    assert.ok(Date.now() - started < 1500, `${name} took ${Date.now() - started}ms`);
  }
});

test("meta tags are read by attribute regardless of order or quoting", async () => {
  const html = `<head><meta content='Desc &amp; more' name=description><meta property="og:title" content="OG T">
<meta name="twitter:image" content="https://cdn.example/i.png"><meta property=og:site_name content="Site"></head>`;
  const transport = async () => ({ status: 200, headers: { get: () => "text/html" }, body: html, bodyTruncated: false });
  const out = await fetchAndExtractResource("https://m.example/", { transport });
  assert.equal(out.description, "Desc & more");
  assert.equal(out.title, "OG T");
  assert.equal(out.ogImage, "https://cdn.example/i.png");
  assert.equal(out.ogSiteName, "Site");
});

test("a redirect that only adds a trailing slash is followed, not looped", async () => {
  const transport = scriptedTransport({
    "https://saas.example/pricing": { status: 301, headers: { location: "https://saas.example/pricing/" } },
    "https://saas.example/pricing/": { body: "<title>Pricing</title><main><p>Plans from 10 EUR.</p></main>" },
  });
  const out = await fetchAndExtractResource("https://saas.example/pricing/", { transport });
  assert.equal(out.finalUrl, "https://saas.example/pricing/");
  assert.equal(out.title, "Pricing");
  assert.equal(transport.calls.length, 2);
});
