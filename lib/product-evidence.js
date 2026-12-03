// Evidence model for Product Introduction. Pure: no network, no database.
//
// Three kinds of information are kept apart:
//   confirmed   — stated by a source (structured product data, an actual
//                 statement in the page text, a reference document, or text
//                 printed in an uploaded image), with the supporting text;
//   visual      — only observable in an image (appearance); never a basis for
//                 technical, performance, compatibility or price claims;
//   unavailable — not confirmed by any usable source.
// A keyword on a page is NOT evidence: "Compatibility" in a menu confirms
// nothing; "Compatible with iOS 15 and later" does.

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const clip = (v, max = 300) => { const t = clean(v); return t.length > max ? `${t.slice(0, max)}…` : t; };

// ── Statements in page text ──────────────────────────────────────────────────

const SECTIONS = [
  { category: "Technical specifications", heading: /^(?:technical\s+(?:specifications?|data|details)|specifications?|specs|مشخصات(?:\s+فنی)?)$/i },
  { category: "Key features", heading: /^(?:(?:key|main|product)\s+)?features$|^(?:ویژگی[‌ ]?ها(?:ی\s+کلیدی)?)$/i },
  { category: "Benefits", heading: /^(?:(?:key|main|product)\s+)?(?:benefits|advantages)$|^مزایا$/i },
  { category: "Applications / use cases", heading: /^(?:applications?|use cases?|uses|کاربرد(?:[‌ ]?ها)?)$/i },
  { category: "Compatibility", heading: /^(?:compatibility|compatible (?:devices|models|products)|سازگاری)$/i },
];
const OTHER_HEADING = /^(?:reviews?|related(?: products)?|you may also like|customers also .*|description|overview|faqs?|shipping.*|returns.*|contact.*|support|downloads?|warranty|about.*)$/i;

// Explicit statements that carry their own object.
const STATEMENTS = [
  { category: "Compatibility", re: /\b(?:in)?compatible with\s+\S+|\bworks with\s+\S+|سازگار با\s+\S+/i },
  { category: "Applications / use cases", re: /\b(?:ideal|suitable|designed|intended) for\s+\S+|مناسب برای\s+\S+/i },
];
// Shop interface text (wishlists, carts, accounts, consent banners).
const INTERFACE_TEXT = /\b(?:wish ?list|shopping cart|add to cart|my account|sign (?:in|up)|log ?in|cookies?|newsletter|subscribe)\b/i;
const unusable = (text) => NOT_A_STATEMENT.test(text) || INTERFACE_TEXT.test(text);
const INLINE_LABEL = /^(.{3,40}?)\s*[:：]\s*(\S.{4,})$/;
// Calls to action and navigation, not statements about the product.
const NOT_A_STATEMENT = /^(?:see|view|check|read|download|click|find|learn|discover|browse|shop|select|choose|compare|explore|add to|sign|contact)\b|[?؟]$/i;

const headingText = (line) => clean(line).replace(/[:：]$/, "").trim();
const sectionFor = (line) => SECTIONS.find((s) => s.heading.test(headingText(line)));
const isHeading = (line) => Boolean(sectionFor(line)) || OTHER_HEADING.test(headingText(line));
const wordCount = (line) => clean(line).split(" ").filter(Boolean).length;
const sentences = (line) => clean(line).split(/(?<=[.!؟?])\s+/).filter(Boolean);

/**
 * Finds real statements in page text. Returns { statements: [{category, quote}],
 * mentioned: Set<category> } — `mentioned` are categories whose keyword appears
 * without any statement.
 */
export function extractPageStatements(text, { perCategory = 4 } = {}) {
  const lines = String(text || "").slice(0, 60_000).split("\n").map(clean).filter(Boolean);
  const found = new Map();
  const add = (category, quote) => {
    const list = found.get(category) ?? [];
    const q = clip(quote);
    if (list.length < perCategory && !list.includes(q)) { list.push(q); found.set(category, list); }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const section = sectionFor(line);
    if (section) {
      // Three or more headings stacked on each other are a menu or tab bar:
      // what follows cannot be attributed to any of them. (Two is a normal
      // heading + sub-heading.)
      if (i > 1 && isHeading(lines[i - 1]) && isHeading(lines[i - 2])) continue;
      for (let j = i + 1; j < lines.length && j <= i + 6; j++) {
        const next = lines[j];
        if (isHeading(next)) break;
        if (next.length > 600) continue;
        const stated = sentences(next).filter((s) => !unusable(s)).join(" ");
        if (wordCount(stated) < 2) continue;
        add(section.category, stated);
      }
      continue;
    }
    if (line.length > 2000) continue;
    const inline = INLINE_LABEL.exec(line);
    const labelled = inline && sectionFor(inline[1]);
    if (labelled && wordCount(inline[2]) >= 2 && !unusable(inline[2])) add(labelled.category, line);
    for (const sentence of sentences(line)) {
      if (unusable(sentence)) continue;
      for (const s of STATEMENTS) if (s.re.test(sentence)) add(s.category, sentence);
    }
  }

  const all = lines.join("\n");
  const KEYWORDS = {
    "Technical specifications": /\b(?:specifications?|specs)\b|مشخصات/i,
    "Key features": /\bfeatures?\b|ویژگی/i,
    "Benefits": /\b(?:benefits?|advantages?)\b|مزایا/i,
    "Applications / use cases": /\b(?:applications?|use cases?)\b|کاربرد/i,
    "Compatibility": /\bcompatib\w*|سازگار/i,
  };
  const mentioned = new Set(Object.entries(KEYWORDS).filter(([c, re]) => !found.has(c) && re.test(all)).map(([c]) => c));
  return {
    statements: [...found.entries()].flatMap(([category, quotes]) => quotes.map((quote) => ({ category, quote }))),
    mentioned,
  };
}

// ── Page facts ───────────────────────────────────────────────────────────────

const IDENTITY_CATEGORIES = new Set(["Product name", "Brand", "Model", "SKU / product identifier"]);
const TEXT_CATEGORIES = SECTIONS.map((s) => s.category);

/**
 * Facts the page actually confirms, each with its source and supporting text.
 * Returns { facts, confirmed, found, missing }.
 */
export function summarizeProductEvidence(extracted) {
  const ex = extracted || {};
  const product = (Array.isArray(ex.products) && ex.products[0]) || {};
  const offer = (product.offers || [])[0] || {};
  const props = Array.isArray(product.properties) ? product.properties : [];
  const modelProp = props.find((p) => /\bmodel\b/i.test(p.name))?.value || "";
  const text = ex.mainText || ex.bodyText || "";
  const images = [...new Set([...(product.images || []), ...(ex.ogImage ? [ex.ogImage] : [])])]
    .filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))
    .slice(0, 6);

  const facts = {
    productName: product.name || "",
    pageTitle: ex.title || "",
    brand: product.brand || "",
    model: product.model || modelProp || "",
    sku: product.sku || product.gtin || "",
    description: product.description || "",
    price: offer.price || [offer.lowPrice, offer.highPrice].filter(Boolean).join("–"),
    currency: offer.currency || "",
    availability: offer.availability || "",
    images,
    specificationCount: props.length,
  };

  const confirmed = [];
  const push = (category, value, source, quote = value, label = category) => {
    if (clean(value)) confirmed.push({ category, label, value: clip(value), source, quote: clip(quote) });
  };
  const structured = "page structured data";
  push("Product name", facts.productName, structured);
  push("Brand", facts.brand, structured);
  push("Model", facts.model, structured);
  push("SKU / product identifier", facts.sku, structured);
  if (clean(facts.description).length >= 30 && clean(facts.description) !== clean(facts.productName)) {
    push("Description", facts.description, structured);
  } else if (facts.productName && clean(ex.description).length >= 30) {
    // The meta description counts only on a page that declares a product.
    push("Description", ex.description, "page meta description");
  }
  push("Price", facts.price, structured, `price ${facts.price} ${facts.currency}`.trim());
  push("Currency", facts.price ? facts.currency : "", structured);
  push("Availability", facts.availability, structured);
  for (const p of props) push("Technical specifications", `${p.name}: ${p.value}`, structured, `${p.name}: ${p.value}`, p.name);

  const { statements, mentioned } = extractPageStatements(text);
  for (const s of statements) push(s.category, s.quote, "page text", s.quote);

  // Plain sentences that name this product's model describe it, even without headings.
  const tokens = modelTokens([facts.productName, facts.model, facts.pageTitle]);
  if (tokens.size) {
    const used = new Set(confirmed.map((c) => c.quote));
    const about = String(text).split("\n").map(clean)
      .filter((l) => l.length <= 600 && wordCount(l) >= 8 && !unusable(l) && !used.has(clip(l)))
      .filter((l) => [...modelTokens([l])].some((t) => tokens.has(t)))
      .slice(0, 3);
    for (const line of about) push("Page text about the product", line, "page text", line);
  }

  const foundMap = new Map();
  for (const c of confirmed) if (!foundMap.has(c.category)) foundMap.set(c.category, c.source);
  if (images.length) foundMap.set("Product images", "page data (listed only, not downloaded)");
  const checklist = ["Product name", "Brand", "Model", "SKU / product identifier", "Description", "Price", "Currency", "Availability", "Product images", ...TEXT_CATEGORIES];
  const missing = checklist.filter((c) => !foundMap.has(c)).map((c) => {
    if (c === "Product name" && facts.pageTitle) return `${c} (page title only)`;
    return mentioned.has(c) ? `${c} (mentioned, but nothing is stated)` : c;
  });
  return { facts, confirmed, found: [...foundMap.entries()].map(([label, source]) => ({ label, source })), missing };
}

// ── Product identity comparison ──────────────────────────────────────────────

const STOP = new Set(["the", "a", "an", "of", "for", "with", "and", "new", "product", "shop", "store", "buy", "online", "official"]);
const UNIT_LIKE = /^\d+(?:\.\d+)?[a-z]{1,4}$/;

const words = (text) => clean(text).toLowerCase().match(/[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu) || [];

/** Model-like identifiers (letters + digits, not measurements): x200, sc-x200. */
export function modelTokens(names) {
  const out = new Set();
  for (const name of names) {
    for (const word of words(name)) {
      for (const part of [word.replace(/[-_.]/g, ""), ...word.split(/[-_.]/)]) {
        if (part.length >= 2 && /\p{L}/u.test(part) && /\p{N}/u.test(part) && !UNIT_LIKE.test(part)) out.add(part);
      }
    }
  }
  return out;
}

// x200 ≈ x200h ≈ scx200, but x100 ≠ x1000.
const sameToken = (a, b) => {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (s === l) return true;
  if (l.startsWith(s)) return /^\p{L}{1,3}$/u.test(l.slice(s.length));
  if (l.endsWith(s)) return /^\p{L}{1,4}$/u.test(l.slice(0, -s.length));
  return false;
};

/**
 * "same" | "different" | "unknown" for two identities { names, brand }.
 * Model identifiers decide when both sides have them; otherwise the
 * distinctive words of the two names are compared.
 */
export function compareProductIdentity(a, b) {
  const at = modelTokens(a.names), bt = modelTokens(b.names);
  if (at.size && bt.size) return [...at].some((x) => [...bt].some((y) => sameToken(x, y))) ? "same" : "different";
  const brandWords = new Set([...words(a.brand), ...words(b.brand)]);
  const distinct = (names) => new Set(names.flatMap(words).filter((w) => w.length > 1 && !STOP.has(w) && !brandWords.has(w)));
  const aw = distinct(a.names), bw = distinct(b.names);
  if (!aw.size || !bw.size) return "unknown";
  const [small, large] = aw.size <= bw.size ? [aw, bw] : [bw, aw];
  const overlap = [...small].filter((w) => large.has(w)).length / small.size;
  return overlap > 0.5 ? "same" : "different";
}

// ── Reference files ──────────────────────────────────────────────────────────

const PRINTED = /^text in (?:the )?image\s*:\s*/i;
export const isImageReference = (a) => /^image\b/i.test(a?.documentType || "");
const namesOf = (a) => (Array.isArray(a?.productsOrServices) ? a.productsOrServices.map(clean).filter(Boolean) : []);

/**
 * How one reference file relates to the primary product:
 *   match | other (different product) | mixed (several products) | unidentified
 */
function relate(ref, primary) {
  const names = namesOf(ref);
  if (!names.length) return "unidentified";
  const results = names.map((n) => compareProductIdentity({ names: [n], brand: primary.brand }, primary));
  const same = results.includes("same");
  if (same) {
    const others = names.filter((n, i) => results[i] === "different" && modelTokens([n]).size > 0);
    return others.length ? "mixed" : "match";
  }
  if (!results.includes("different")) return "unidentified";
  // A document without model identifiers may just list services; only an
  // image's printed name or conflicting model numbers prove another product.
  if (!isImageReference(ref) && !(modelTokens(names).size && modelTokens(primary.names).size)) return "unidentified";
  return "other";
}

function referenceFacts(ref) {
  const file = ref.fileName || "reference file";
  const confirmed = [];
  const visual = [];
  const names = namesOf(ref).map((n) => n.toLowerCase());
  const push = (label, value, source) => {
    if (clean(value)) confirmed.push({ category: label, label, value: clip(value), source, quote: clip(value) });
  };
  if (isImageReference(ref)) {
    for (const fact of ref.keyFacts || []) {
      if (PRINTED.test(fact)) {
        const text = clean(fact.replace(PRINTED, ""));
        // The product name printed on the product confirms identity only.
        if (text && !names.includes(text.toLowerCase())) push("Printed in image", text, `text visible in ${file}`);
      } else if (clean(fact)) {
        visual.push({ value: clip(fact), source: file });
      }
    }
    for (const claim of ref.claims || []) push("Claim printed in image", claim, `printed in ${file} (not independently verified)`);
  } else {
    for (const fact of [...(ref.keyFacts || []), ...(ref.claims || [])]) push("Reference document", fact, `AI reading of ${file}`);
  }
  return { confirmed, visual };
}

// ── Sufficiency and mismatch ─────────────────────────────────────────────────

const unique = (list) => [...new Set(list)];

/**
 * @param {object}  p
 * @param {object|null} p.pageReport  analyzeProductPage().report
 * @param {Array}   p.referenceAttachments  post-specific references
 * @param {Array}   p.calendarAttachments   calendar-level references (background)
 * @param {string}  [p.sourceChoice]  "page" or "file:<attachmentId>", chosen by
 *                                    the user after a mismatch warning
 * @returns {{ status: "ok"|"insufficient"|"mismatch", sufficient, level, basis,
 *             productName, confirmed, visual, unavailable, warnings, mismatch,
 *             usePage, includedReferenceIds, excludedAttachmentIds,
 *             referenceProducts, error }}
 */
export function assessProductEvidence({ pageReport, referenceAttachments = [], calendarAttachments = [], sourceChoice = "" }) {
  const pageRead = pageReport?.status === "analysed";
  const facts = pageRead ? pageReport.facts || {} : {};
  const pageNames = [facts.productName || facts.pageTitle, facts.model, facts.sku].filter(Boolean);
  const pageIdentity = pageRead && pageNames.length ? { names: pageNames, brand: facts.brand || "" } : null;
  const identifying = referenceAttachments.filter((a) => namesOf(a).length > 0);

  // The primary product: the user's choice, else the page, else the first file.
  let primary = null;
  let primaryKey = "";
  const chosenFile = sourceChoice.startsWith("file:") ? identifying.find((a) => `file:${a.id}` === sourceChoice) : null;
  if (chosenFile) { primary = { names: namesOf(chosenFile), brand: "" }; primaryKey = sourceChoice; }
  else if (pageIdentity) { primary = pageIdentity; primaryKey = "page"; }
  else if (identifying.length) { primary = { names: namesOf(identifying[0]), brand: "" }; primaryKey = `file:${identifying[0].id}`; }

  const usePage = pageRead && (primaryKey === "page" || (pageIdentity && primary && compareProductIdentity(pageIdentity, primary) !== "different"));
  const relations = referenceAttachments.map((ref) => ({
    ref,
    relation: !primary ? "unidentified" : `file:${ref.id}` === primaryKey ? "match" : relate(ref, primary),
  }));
  const conflicting = relations.filter((r) => r.relation === "other");
  const pageConflicts = pageRead && !usePage && Boolean(pageIdentity);

  const base = {
    sufficient: false, level: "none", basis: "none", productName: "", confirmed: [], visual: [],
    unavailable: pageRead ? pageReport.missing || [] : [], warnings: [], mismatch: null, usePage: false,
    includedReferenceIds: [], excludedAttachmentIds: [], referenceProducts: [],
  };

  // Different products and no decision from the user: warn, merge nothing.
  const decided = sourceChoice === primaryKey && Boolean(sourceChoice);
  if ((conflicting.length || pageConflicts) && !decided) {
    const options = [];
    if (pageIdentity) options.push({ value: "page", label: `Use the product page (${clip(pageNames[0], 80)})` });
    for (const a of identifying) {
      if (a.id && (conflicting.some((c) => c.ref.id === a.id) || `file:${a.id}` === primaryKey || pageConflicts)) {
        options.push({ value: `file:${a.id}`, label: `Use ${a.fileName} (${clip(namesOf(a)[0], 80)})` });
      }
    }
    const described = [
      ...(pageIdentity ? [`the product page describes "${clip(pageNames[0], 80)}"`] : []),
      ...identifying.map((a) => `${a.fileName} shows "${clip(namesOf(a).join(", "), 80)}"`),
    ];
    const message = `The sources appear to describe different products: ${described.join("; ")}. Their information was not combined and the post was not changed. Choose which source is the right product, or correct the URL or files.`;
    return { ...base, status: "mismatch", mismatch: { message, options }, warnings: [message], error: message };
  }

  const confirmed = usePage ? [...(pageReport.confirmed || [])] : [];
  const visual = [];
  const warnings = [];
  const included = [];
  const excluded = [];
  for (const { ref, relation } of relations) {
    const file = ref.fileName || "a reference file";
    if (relation === "other") {
      excluded.push(ref.id);
      warnings.push(`${file} was left out: it appears to show a different product (${clip(namesOf(ref).join(", "), 80)}).`);
      continue;
    }
    included.push(ref.id);
    const f = referenceFacts(ref);
    if (relation === "match") { confirmed.push(...f.confirmed); visual.push(...f.visual); }
    else if (isImageReference(ref)) {
      visual.push(...f.visual);
      warnings.push(`${file} could not be matched to a product name; it is used for appearance only.`);
    } else {
      warnings.push(relation === "mixed"
        ? `${file} covers several products; its facts are treated as background, not as confirmed facts about this product.`
        : `${file} does not name this product; its facts are treated as background only.`);
    }
  }
  if (pageRead && !usePage) warnings.push("The product page was left out: it appears to describe a different product.");
  // Calendar-level files are campaign background; ones about another product are dropped.
  for (const ref of calendarAttachments) {
    if (primary && relate(ref, primary) === "other") {
      excluded.push(ref.id);
      warnings.push(`Calendar reference ${ref.fileName} was left out: it appears to describe a different product.`);
    }
  }

  const matched = relations.filter((r) => r.relation === "match");
  const referenceProducts = unique(matched.flatMap((r) => namesOf(r.ref))).slice(0, 5);
  const structuredName = usePage ? facts.productName : "";
  const titleName = usePage && !structuredName && confirmed.some((c) => c.source.startsWith("page text")) ? facts.pageTitle : "";
  const productName = structuredName || referenceProducts[0] || titleName || "";

  const details = confirmed.filter((c) => !IDENTITY_CATEGORIES.has(c.category) && c.category !== "Currency" && c.value.toLowerCase() !== productName.toLowerCase());
  const technical = details.filter((c) => !["Price", "Availability", "Description"].includes(c.category));
  let level = "none";
  if (productName && technical.length >= 2 && !(titleName && productName === titleName)) level = "full";
  else if (productName && (details.length >= 1 || visual.length >= 2)) level = "limited";

  if (level === "none") {
    const problems = [];
    if (!pageReport) problems.push("No product page URL was given.");
    else if (!pageRead) problems.push(`The product page could not be analysed (${pageReport.reason || "unknown reason"}).`);
    else if (!productName) problems.push("The page was read, but it does not clearly identify a product.");
    else problems.push("A product name was found, but nothing reliable is stated about the product.");
    if (!referenceAttachments.length) problems.push("No post-specific reference files were uploaded.");
    else if (!productName) problems.push("The uploaded reference files do not name a product (a name or model must be legible in an image, or stated in a document).");
    else if (pageReport && !pageRead) problems.push("The uploaded files add too little beyond the name.");
    return {
      ...base, status: "insufficient", productName, warnings,
      error: `${problems.join(" ")} There is not enough reliable product information, so the post was not changed. Add a product page with details, or upload product photos or documents that show the product.`,
    };
  }

  const usedRefs = matched.length > 0 || visual.length > 0;
  const confirmedCategories = new Set(confirmed.map((c) => c.category));
  return {
    status: "ok",
    sufficient: true,
    level,
    basis: usePage && usedRefs ? "page_and_references" : usePage ? "page" : "references",
    productName,
    confirmed: confirmed.slice(0, 40),
    visual: visual.slice(0, 20),
    unavailable: (usePage ? pageReport.missing || [] : ["Price", "Availability", "Technical specifications", "Compatibility"])
      .filter((m) => !confirmedCategories.has(m)),
    warnings,
    mismatch: null,
    usePage: Boolean(usePage),
    includedReferenceIds: included,
    excludedAttachmentIds: excluded,
    referenceProducts,
    error: null,
  };
}
