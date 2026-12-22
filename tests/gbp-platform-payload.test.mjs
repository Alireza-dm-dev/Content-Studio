// Google Business Profile (GBP) platform foundation: normalization and the
// outgoing n8n payload. Pure functions only: no database, network or routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GBP_PLATFORM,
  mapN8nPlatform,
  normalizePublishedPostPlatform,
  buildN8nPayload,
  buildCanonicalPublishPayload,
} from "@/lib/published-post-utils";

const SCHEDULED = new Date("2026-12-24T17:00:00.000Z");
const TZ = "America/Vancouver";

function post(platform, extra = {}) {
  return {
    id: "clx_real_database_id",
    postNumber: 7,
    platform,
    postType: "static",
    caption: "Holiday hours #open",
    title: null,
    status: "draft",
    scheduledDate: SCHEDULED,
    webhookSentAt: "2026-Dec-01 00:00",
    notes: "",
    thumbnailUrl: null,
    ...extra,
  };
}
const image = (n = 1) => ({ order: n, url: `https://files.example.com/p/img${n}.jpg`, mediaType: "IMAGE" });
const build = (p, media = [image()]) => buildN8nPayload(p, media, "Brand", TZ);
const keys = (o) => Object.keys(o).sort();

test("GBP_PLATFORM constant", () => {
  assert.equal(GBP_PLATFORM, "Google Business Profile");
});

test("normalization: all three platforms and their variants", () => {
  for (const v of ["Instagram", "instagram", " INSTAGRAM ", "", null, undefined]) {
    assert.equal(normalizePublishedPostPlatform(v), "Instagram", String(v));
  }
  for (const v of ["LinkedIn", "Linkedin", "linkedin", "LINKEDIN"]) {
    assert.equal(normalizePublishedPostPlatform(v), "LinkedIn", v);
  }
  for (const v of [
    "Google Business Profile", "google business profile", "GOOGLE BUSINESS PROFILE",
    "  Google   Business Profile ", "google_business_profile", "google-business-profile",
  ]) {
    assert.equal(normalizePublishedPostPlatform(v), GBP_PLATFORM, v);
  }
});

test("normalization still rejects unknown platforms", () => {
  for (const v of ["facebook", "google", "Google Business", "googlebusinessprofile", "gbp", "Google Business Profile 2"]) {
    assert.equal(normalizePublishedPostPlatform(v), null, v);
  }
});

test("mapN8nPlatform: GBP is never mapped to Instagram", () => {
  assert.equal(mapN8nPlatform(GBP_PLATFORM), "Google Business Profile");
  assert.notEqual(mapN8nPlatform(GBP_PLATFORM), "Instagram");
  assert.equal(mapN8nPlatform("Instagram"), "Instagram");
  assert.equal(mapN8nPlatform("LinkedIn"), "Linkedin");
});

test("buildN8nPayload: GBP values", () => {
  const p = build(post(GBP_PLATFORM, { title: "must never be sent" }));
  assert.equal(p.Platform, "Google Business Profile");
  assert.equal(p["Post Type"], "single_image");
  assert.equal(p.post_cuid, "clx_real_database_id");
  assert.equal(p.Caption, "Holiday hours #open");
  assert.equal(p.Title, "");
  assert.equal(p.media_count, 1);
  assert.equal(p.is_carousel, false);
  assert.equal(p.media_url, "https://files.example.com/p/img1.jpg");
  assert.deepEqual(p.files, [{ media_type: "IMAGE", image_url: "https://files.example.com/p/img1.jpg" }]);
  assert.deepEqual(p.media, [{ order: 1, url: "https://files.example.com/p/img1.jpg", media_type: "IMAGE" }]);
  assert.equal(p.scheduled_date_utc, "2026-12-24T17:00:00.000Z");
  assert.equal(p.brand_timezone, TZ);
  // Scheduling fields are platform-independent: identical to Instagram's.
  const ig = build(post("Instagram"));
  for (const k of ["Scheduled Date", "scheduled_date_utc", "brand_timezone", "brand_local_publish_datetime"]) {
    assert.equal(p[k], ig[k], k);
  }
  assert.match(p.brand_local_publish_datetime, /^2026-12-24T\d\d:00:00$/);
  assert.equal(p.brand, "Brand");
});

test("buildN8nPayload: GBP key structure is identical to Instagram", () => {
  const ig = build(post("Instagram", { title: "T" }));
  const gbp = build(post(GBP_PLATFORM));
  assert.deepEqual(keys(gbp), keys(ig));
  assert.deepEqual(Object.keys(gbp), Object.keys(ig), "same key order");
});

test("buildN8nPayload: GBP is single_image / non-carousel even for a mismatched postType", () => {
  for (const postType of ["carousel", "reel", "video", "static"]) {
    const p = build(post(GBP_PLATFORM, { postType }));
    assert.equal(p["Post Type"], "single_image", postType);
    assert.equal(p.is_carousel, false, postType);
    assert.equal(p.Platform, "Google Business Profile", postType);
  }
});

test("buildN8nPayload: GBP accepts platform spelling variants", () => {
  const p = build(post("google business profile"));
  assert.equal(p.Platform, "Google Business Profile");
  assert.equal(p.post_cuid, "clx_real_database_id");
  assert.equal(p.Title, "");
});

test("Instagram Title behaviour is unchanged", () => {
  assert.equal(build(post("Instagram", { title: "Saved title" })).Title, "Saved title");
  assert.equal(build(post("Instagram", { title: null })).Title, "");
  const ig = build(post("Instagram", { title: "x" }));
  assert.equal(ig.Platform, "Instagram");
  assert.equal(ig.post_cuid, "clx_real_database_id");
  assert.equal(ig["Post Type"], "single_image");
  // Legacy rows without a platform are still Instagram.
  assert.equal(build(post(undefined, { title: "t" })).Platform, "Instagram");
});

test("LinkedIn payload is unchanged: no Title, no post_cuid, no media_url", () => {
  const doc = { order: 1, url: "https://files.example.com/p/doc.pdf", mediaType: "document" };
  const li = build(post("LinkedIn", { postType: "carousel", title: "ignored" }), [doc]);
  assert.equal(li.Platform, "LinkedIn");
  assert.equal(li["Post Type"], "carousel");
  assert.equal("Title" in li, false);
  assert.equal("post_cuid" in li, false);
  assert.equal("media_url" in li, false);
  assert.equal(li.is_carousel, true);
  assert.deepEqual(li.files, [{ media_type: "document", document_url: doc.url }]);
});

// ── buildCanonicalPublishPayload ─────────────────────────────────────────────

function canonical(p, media = [image()]) {
  const r = buildCanonicalPublishPayload({ post: p, media, brandName: "Brand", brandTimezone: TZ });
  assert.equal(r.ok, true, r.error);
  return r;
}

test("canonical: GBP rebuilt from the database record", () => {
  const { payload, rebuilt } = canonical(post(GBP_PLATFORM, { title: "ignored" }));
  assert.equal(rebuilt, true);
  assert.equal(payload.Platform, "Google Business Profile");
  assert.equal(payload["Post Type"], "single_image");
  assert.equal(payload.post_cuid, "clx_real_database_id");
  assert.equal(payload.Title, "");
  assert.equal(payload.Caption, "Holiday hours #open");
  assert.equal(payload.media_count, 1);
  assert.equal(payload.is_carousel, false);
});

test("canonical: a stale stored GBP payload gets the real id and an empty Title", () => {
  const stale = { ...build(post(GBP_PLATFORM)), post_cuid: "stale_id", Title: "stale title" };
  const { payload, rebuilt } = canonical(post(GBP_PLATFORM, { jsonPayload: JSON.stringify(stale) }));
  assert.equal(rebuilt, false);
  assert.equal(payload.post_cuid, "clx_real_database_id");
  assert.equal(payload.Title, "");
  assert.equal(payload.Platform, "Google Business Profile");
});

test("canonical: a stored GBP payload missing post_cuid and Title gets both", () => {
  const legacy = build(post(GBP_PLATFORM));
  delete legacy.post_cuid;
  delete legacy.Title;
  const { payload } = canonical(post(GBP_PLATFORM, { jsonPayload: legacy }));
  assert.equal(payload.post_cuid, "clx_real_database_id");
  assert.equal(payload.Title, "");
});

test("canonical: GBP key structure matches Instagram", () => {
  const ig = canonical(post("Instagram", { title: "T" })).payload;
  const gbp = canonical(post(GBP_PLATFORM)).payload;
  assert.deepEqual(keys(gbp), keys(ig));
});

test("canonical: Instagram database title stays authoritative over a stored value", () => {
  const stored = { ...build(post("Instagram", { title: "Old" })), Title: "Old" };
  const { payload } = canonical(post("Instagram", { title: "Current", jsonPayload: JSON.stringify(stored) }));
  assert.equal(payload.Title, "Current");
  const cleared = canonical(post("Instagram", { title: null, jsonPayload: JSON.stringify(stored) })).payload;
  assert.equal(cleared.Title, "");
});

test("canonical: LinkedIn gets neither Title nor post_cuid", () => {
  const doc = { order: 1, url: "https://files.example.com/p/doc.pdf", mediaType: "document" };
  const { payload } = canonical(post("LinkedIn", { postType: "carousel", title: "x" }), [doc]);
  assert.equal(payload.Platform, "LinkedIn");
  assert.equal("Title" in payload, false);
  assert.equal("post_cuid" in payload, false);
});
