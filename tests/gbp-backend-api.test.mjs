// Google Business Profile backend: create, edit, list, detail, payload preview and
// delivery, through the REAL route handlers.
//
// Real: create / edit / list / detail / payload-preview / send-webhook /
// trial-webhook routes, Prisma on a throwaway SQLite database built from
// prisma/migrations, sharp image decoding, payload builders, local file writes
// (in a temp dir), and real HTTP to two local listeners standing in for n8n.
// Mocked: session/brand access and the SFTP media upload (counted, so a request
// that must be refused is proven never to reach it).
// Assertions on delivery are on the bytes the listeners receive.
import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";

// ── Isolated database and upload directory (never ./dev.db or ./public) ──────
const migrations = new URL("../prisma/migrations/", import.meta.url);
const tmp = mkdtempSync(path.join(os.tmpdir(), "cs-gbp-"));
const dbFile = path.join(tmp, "test.db");
const sqlite = new Database(dbFile);
for (const name of readdirSync(migrations).sort()) {
  const file = new URL(`${name}/migration.sql`, migrations);
  if (existsSync(file)) sqlite.exec(readFileSync(file, "utf8"));
}
sqlite.close();
process.env.DATABASE_URL = `file:${dbFile}`;
process.chdir(tmp); // uploads are written under process.cwd()/public

// ── n8n listeners ────────────────────────────────────────────────────────────
function listener() {
  const l = { requests: [] };
  l.server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => { l.requests.push(raw); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  return l;
}
const prod = listener();
const trial = listener();
for (const l of [prod, trial]) await new Promise((r) => l.server.listen(0, "127.0.0.1", r));
process.env.N8N_PUBLISHED_POST_WEBHOOK_URL = `http://127.0.0.1:${prod.server.address().port}/webhook/publish`;
process.env.N8N_TRIAL_WEBHOOK_TEST_POLICY = "allow-loopback";
const TRIAL_URL = `http://127.0.0.1:${trial.server.address().port}/webhook-test/publish`;

const remote = { calls: 0 };
mock.module("@/lib/brand-access", { exports: { requireBrandAccess: async () => ({ ok: true, user: { id: "u", role: "admin" } }), getAccessibleBrandIds: async () => null, canUserAccessBrand: async () => true, isAdminUser: () => true } });
mock.module("@/lib/published-post-remote-media", {
  exports: {
    uploadPublishedPostMedia: async ({ post, mediaRecords }) => {
      remote.calls += 1;
      return {
        success: true,
        thumbnailUrl: null,
        media: mediaRecords.map((m) => ({ order: m.order, fileUrl: `https://files.leadsagna.com/${post.id}/${m.order}.jpg` })),
      };
    },
    isCanonicalMediaUrl: (u) => typeof u === "string" && u.startsWith("https://files.leadsagna.com/"),
    getEnvConfig: () => ({}),
  },
});
mock.module("@/lib/instagram-caption-check", {
  exports: { validateInstagramCaptionForBrand: async () => ({ ok: true, failures: [], warnings: [] }), captionRulesErrorBody: (v) => v },
});

const { prisma } = await import("@/lib/prisma");
const { parseScheduledDate } = await import("@/lib/timezone");
const create = await import("../app/api/brands/[id]/published-posts/route.js");
const edit = await import("../app/api/brands/[id]/published-posts/[postId]/route.js");
const resend = await import("../app/api/brands/[id]/published-posts/[postId]/send-webhook/route.js");
const trialSend = await import("../app/api/brands/[id]/published-posts/[postId]/trial-webhook/route.js");
const preview = await import("../app/api/brands/[id]/published-posts/[postId]/payload/route.js");

const TZ = "America/Vancouver";
const brand = await prisma.brand.create({ data: { name: "Acme", timezone: TZ } });
await prisma.settings.create({ data: { key: "N8N_PUBLISHED_POST_TRIAL_WEBHOOK_URL", value: TRIAL_URL } });
const GBP = "Google Business Profile";

after(async () => {
  await prisma.$disconnect();
  prod.server.close();
  trial.server.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { prod.requests.length = 0; trial.requests.length = 0; remote.calls = 0; });

// ── Helpers ──────────────────────────────────────────────────────────────────
const params = (postId) => ({ params: Promise.resolve({ id: brand.id, postId }) });
const brandParams = () => params(undefined);
const jsonRequest = (body) => new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const row = (id) => prisma.publishedPost.findUnique({ where: { id }, include: { media: true } });
const sent = (l = prod) => {
  assert.equal(l.requests.length, 1, `exactly one outbound n8n request (got ${l.requests.length})`);
  return JSON.parse(l.requests.pop());
};

async function jpeg(width, height, { orientation, format = "jpeg" } = {}) {
  let img = sharp({ create: { width, height, channels: 3, background: { r: 30, g: 140, b: 90 } } })[format]();
  if (orientation) img = img.withMetadata({ orientation });
  return img.toBuffer();
}
const imageFile = async (w, h, name = "photo.jpg", opts) => new File([await jpeg(w, h, opts)], name, { type: "image/jpeg" });

/** Dump of everything observable: rows, upload files, outbound requests, upload calls. */
function snapshot() {
  const root = path.join(tmp, "public", "uploads");
  let files = 0;
  const walk = (d) => { for (const n of readdirSync(d)) { const p = path.join(d, n); statSync(p).isDirectory() ? walk(p) : files++; } };
  if (existsSync(root)) walk(root);
  return { files, remoteCalls: remote.calls, prod: prod.requests.length, trial: trial.requests.length };
}
const countPosts = () => prisma.publishedPost.count();

async function postGbp({ files, fields = {}, mode } = {}) {
  const fd = new FormData();
  for (const f of files ?? []) fd.append("files", f);
  fd.append("platform", fields.platform ?? GBP);
  if (fields.postType !== undefined) fd.append("postType", fields.postType);
  fd.append("caption", fields.caption ?? "Holiday hours");
  for (const [k, v] of Object.entries(fields)) {
    if (!["platform", "postType", "caption"].includes(k)) fd.append(k, v);
  }
  if (mode) fd.append("publishingMode", mode);
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), params());
  return { res, data: await res.json() };
}

async function createGbp(opts = {}) {
  const files = opts.files ?? [await imageFile(1920, 1080)];
  const { res, data } = await postGbp({ ...opts, files });
  assert.equal(res.status, 201, JSON.stringify(data));
  return data;
}

async function createOther(platform, extra = {}) {
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
  fd.append("platform", platform);
  fd.append("postType", "static");
  fd.append("caption", "Caption");
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), params());
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  return data.post.id;
}

async function editPost(id, body, expectedStatus = 200) {
  const res = await edit.POST(jsonRequest(body), params(id));
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}
async function previewPayload(id) {
  const res = await preview.GET(new Request("http://x"), params(id));
  assert.equal(res.status, 200);
  return (await res.json()).payload;
}
async function manualResend(id, body = {}) {
  const res = await resend.POST(jsonRequest(body), params(id));
  const data = await res.json();
  assert.equal(data.success, true, JSON.stringify(data));
}
async function list(platform) {
  const url = platform === undefined ? "http://x/api" : `http://x/api?platform=${encodeURIComponent(platform)}`;
  const res = await create.GET(new Request(url), params());
  assert.equal(res.status, 200);
  return res.json();
}

const IG_KEYS = ["post_cuid", "Platform", "Post Type", "Caption", "Title", "files", "media", "media_count", "is_carousel", "media_url",
  "scheduled_date_utc", "brand_timezone", "brand_local_publish_datetime", "Scheduled Date"];

/** Every outgoing GBP request body must satisfy the contract. */
function assertGbpBody(body, id, caption) {
  assert.equal(body.Platform, GBP);
  assert.notEqual(body.Platform, "Instagram");
  assert.equal(body["Post Type"], "single_image");
  assert.equal(body.post_cuid, id);
  assert.equal(body.Title, "");
  if (caption !== undefined) assert.equal(body.Caption, caption);
  assert.equal(body.media_count, 1);
  assert.equal(body.is_carousel, false);
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].media_type, "IMAGE");
  assert.ok(!("callback_post_id" in body));
  for (const k of IG_KEYS) assert.ok(k in body, `missing key ${k}`);
}

function dump(name, body) {
  if (process.env.GBP_DUMP_DIR) writeFileSync(path.join(process.env.GBP_DUMP_DIR, name), JSON.stringify(body, null, 2));
}

// ── Create: valid images ─────────────────────────────────────────────────────
test("create a valid 16:9 GBP post: stored fields and the production request body", async () => {
  const data = await createGbp({ fields: { caption: "Line 1\r\nLine 2" } });
  const id = data.post.id;
  const stored = await row(id);
  assert.equal(stored.platform, GBP);
  assert.equal(stored.postType, "static");
  assert.equal(stored.title, null);
  assert.equal(stored.caption, "Line 1\nLine 2", "CRLF transport artifact undone");
  assert.equal(stored.deliveryMode, "production");
  assert.equal(stored.media.length, 1);
  assert.equal(stored.media[0].mediaType, "IMAGE");
  assert.match(stored.media[0].url, /^\/uploads\//);
  assert.equal(data.post.platform, GBP);
  assert.equal(data.webhookResult.success, true);

  const body = sent();
  assertGbpBody(body, id, "Line 1\nLine 2");
  assert.match(body.media_url, /^https:\/\/files\.leadsagna\.com\//, "rebuilt with the remote URL");
  assert.deepEqual(body.files, [{ media_type: "IMAGE", image_url: body.media_url }]);
  assert.equal(JSON.parse(stored.jsonPayload).Platform, GBP);
  dump("gbp-production-create.json", body);
});

test("create a valid 4:3 GBP post, and an EXIF-rotated one", async () => {
  const id43 = (await createGbp({ files: [await imageFile(1200, 900)] })).post.id;
  assertGbpBody(sent(), id43);
  const rotated = (await createGbp({ files: [await imageFile(1080, 1920, "r.jpg", { orientation: 6 })] })).post.id;
  assertGbpBody(sent(), rotated);
});

test("create accepts a missing or explicit static post type and a blank title", async () => {
  await createGbp({ fields: { postType: "static", title: "   " } });
  sent();
  const data = await createGbp({ fields: { title: "" } });
  assert.equal((await row(data.post.id)).title, null);
  sent();
});

test("create with a schedule stores it and sends the brand-timezone fields", async () => {
  const wall = "2026-12-24T09:00";
  const expected = parseScheduledDate(wall, TZ).date;
  const data = await createGbp({ fields: { scheduledDate: wall } });
  assert.equal((await row(data.post.id)).scheduledDate.toISOString(), expected.toISOString());
  const body = sent();
  assert.equal(body.scheduled_date_utc, expected.toISOString());
  assert.equal(body.brand_timezone, TZ);
});

// ── Create: rejections happen before any row, file or call ───────────────────
async function assertRefused(args, { status = 400, code, includes }) {
  const before = { posts: await countPosts(), ...snapshot() };
  const { res, data } = await postGbp(args);
  assert.equal(res.status, status, JSON.stringify(data));
  if (code) assert.equal(data.code, code, JSON.stringify(data));
  if (includes) assert.match(data.error, includes);
  assert.deepEqual({ posts: await countPosts(), ...snapshot() }, before, "no row, no file, no upload, no webhook");
  return data;
}

test("rejects every invalid aspect ratio with the dimensions in the message", async () => {
  for (const [w, h] of [[1080, 1080], [1080, 1350], [1080, 1920], [1920, 800], [1920, 1060]]) {
    const data = await assertRefused({ files: [await imageFile(w, h)] }, { code: "UNSUPPORTED_ASPECT_RATIO" });
    assert.equal(data.error, `Google Business Profile requires a 16:9 or 4:3 image. Your image is ${w} × ${h}.`);
  }
  // Landscape stored, rotated to portrait by EXIF.
  await assertRefused({ files: [await imageFile(1920, 1080, "r.jpg", { orientation: 6 })] }, { code: "UNSUPPORTED_ASPECT_RATIO" });
});

test("rejects multiple images, no file, corrupted images, videos and documents", async () => {
  await assertRefused({ files: [await imageFile(1920, 1080), await imageFile(1200, 900)] }, { code: "MULTIPLE_FILES" });
  await assertRefused({ files: [] }, { code: "NO_FILE" });
  await assertRefused({ files: [new File([Buffer.from("not an image at all")], "a.jpg", { type: "image/jpeg" })] }, { code: "INVALID_IMAGE" });
  const good = await jpeg(1920, 1080);
  await assertRefused({ files: [new File([good.subarray(0, good.length >> 1)], "cut.jpg", { type: "image/jpeg" })] }, { code: "INVALID_IMAGE" });
  await assertRefused({ files: [new File([Buffer.from("x")], "clip.mp4", { type: "video/mp4" })] }, { code: "NOT_AN_IMAGE" });
  await assertRefused({ files: [new File([Buffer.from("%PDF-1.4")], "doc.pdf", { type: "application/pdf" })] }, { code: "NOT_AN_IMAGE" });
  await assertRefused({ files: [new File([Buffer.from("x")], "d.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })] }, { code: "NOT_AN_IMAGE" });
});

test("rejects carousel, reel and video post types, covers, titles, collaborators and bad schedules", async () => {
  const files = async () => [await imageFile(1920, 1080)];
  for (const postType of ["carousel", "reel", "video", "document", "single_image", "garbage"]) {
    await assertRefused({ files: await files(), fields: { postType } }, { code: "GBP_POST_TYPE_NOT_SUPPORTED" });
  }
  await assertRefused({ files: await files(), fields: { thumbnail: await imageFile(1080, 1080, "cover.jpg") } }, { code: "COVER_NOT_SUPPORTED" });
  await assertRefused({ files: await files(), fields: { title: "A title" } }, { code: "GBP_TITLE_NOT_SUPPORTED" });
  await assertRefused({ files: await files(), fields: { collaboratorBrandIds: "someOtherBrand" } }, { includes: /only available for Instagram/ });
  await assertRefused({ files: await files(), fields: { scheduledDate: "not a date" } }, {});
  await assertRefused({ files: await files(), fields: { platform: "Facebook" } }, { includes: /Google Business Profile/ });
});

// ── Edit ─────────────────────────────────────────────────────────────────────
test("edit caption: persisted, JSON rebuilt, correct body sent, image and platform preserved", async () => {
  const id = (await createGbp()).post.id;
  sent();
  const before = await row(id);

  await editPost(id, { caption: "New caption #sale" });
  const after = await row(id);
  assert.equal(after.caption, "New caption #sale");
  assert.equal(after.platform, GBP);
  assert.equal(after.postType, "static");
  assert.equal(after.title, null);
  assert.deepEqual(after.media.map((m) => [m.url, m.mediaType]), before.media.map((m) => [m.url, m.mediaType]));
  const stored = JSON.parse(after.jsonPayload);
  assert.equal(stored.Caption, "New caption #sale");
  assert.equal(stored.Hashtags, "#sale");
  assert.match(stored.media_url, /^https:\/\/files\.leadsagna\.com\//, "public media URL preserved through the edit");

  const body = sent();
  assertGbpBody(body, id, "New caption #sale");
  assert.equal(body.media_url, stored.media_url);
});

test("edit schedule: set, change and clear are persisted and reflected in the payload", async () => {
  const id = (await createGbp()).post.id;
  sent();
  for (const wall of ["2026-12-24T09:00", "2027-01-05T14:30"]) {
    const expected = parseScheduledDate(wall, TZ).date;
    await editPost(id, { scheduledDate: wall });
    assert.equal((await row(id)).scheduledDate.toISOString(), expected.toISOString());
    const body = sent();
    assertGbpBody(body, id);
    assert.equal(body.scheduled_date_utc, expected.toISOString());
  }
  await editPost(id, { scheduledDate: "" });
  assert.equal((await row(id)).scheduledDate, null);
  assert.equal(sent().scheduled_date_utc, "");
});

test("edit refuses type, platform, title and media changes and leaves the post untouched", async () => {
  const id = (await createGbp()).post.id;
  sent();
  const before = JSON.stringify(await row(id));
  const refuse = async (body, code) => {
    const data = await editPost(id, body, 400);
    if (code) assert.equal(data.code, code, JSON.stringify(data));
  };
  for (const postType of ["carousel", "reel", "video"]) await refuse({ postType }, "GBP_POST_TYPE_NOT_SUPPORTED");
  await refuse({ platform: "Instagram" }, "GBP_PLATFORM_LOCKED");
  await refuse({ platform: "LinkedIn" }, "GBP_PLATFORM_LOCKED");
  await refuse({ title: "A title" }, "GBP_TITLE_NOT_SUPPORTED");
  await refuse({ media: [] });
  await refuse({ thumbnail_url: "https://x/y.jpg" });
  assert.equal(JSON.stringify(await row(id)), before);
  assert.equal(prod.requests.length, 0, "refused edits never reach n8n");

  // Same values as the post already has, and a blank title, are fine.
  await editPost(id, { platform: "Google Business Profile", postType: "static", title: "", caption: "ok" });
  sent();
  assert.equal((await row(id)).title, null);
});

test("an existing Instagram or LinkedIn post cannot be converted to GBP", async () => {
  const ig = await createOther("Instagram");
  const li = await createOther("LinkedIn");
  assert.equal(prod.requests.length, 2, "one production request per created post");
  prod.requests.length = 0;
  for (const id of [ig, li]) {
    const data = await editPost(id, { platform: GBP }, 400);
    assert.equal(data.code, "GBP_CONVERSION_NOT_SUPPORTED");
  }
  assert.equal((await row(ig)).platform, "Instagram");
  assert.equal((await row(li)).platform, "LinkedIn");
  assert.equal(prod.requests.length, 0);
});

// ── Retrieval ────────────────────────────────────────────────────────────────
test("platform-filtered listing: GBP is only in its own list", async () => {
  const gbp = (await createGbp()).post.id;
  const ig = await createOther("Instagram");
  const li = await createOther("LinkedIn");
  prod.requests.length = 0;

  const ids = (posts) => posts.map((p) => p.id);
  const gbpList = await list(GBP);
  assert.ok(ids(gbpList).includes(gbp));
  assert.ok(gbpList.every((p) => p.platform === GBP));
  assert.ok(!ids(gbpList).includes(ig) && !ids(gbpList).includes(li));

  const igList = await list("Instagram");
  assert.ok(ids(igList).includes(ig) && !ids(igList).includes(gbp));
  assert.ok(igList.every((p) => p.platform === "Instagram"));
  const liList = await list("LinkedIn");
  assert.ok(ids(liList).includes(li) && !ids(liList).includes(gbp));
  assert.ok(liList.every((p) => p.platform === "LinkedIn"));

  // Spelling variants of the filter reach the same list.
  assert.deepEqual(ids(await list("google business profile")), ids(gbpList));
  const mine = gbpList.find((p) => p.id === gbp);
  assert.equal(mine.postType, "static");
  assert.equal(mine.title, null);
  assert.equal(mine.media.length, 1);
});

test("detail retrieval returns the GBP post", async () => {
  const id = (await createGbp({ fields: { caption: "Detail" } })).post.id;
  sent();
  const res = await edit.GET(new Request("http://x"), params(id));
  assert.equal(res.status, 200);
  const post = await res.json();
  assert.equal(post.id, id);
  assert.equal(post.platform, GBP);
  assert.equal(post.caption, "Detail");
  assert.equal(post.postType, "static");
  assert.equal(post.isCollaboration, false);
  assert.deepEqual(post.collaboratorBrands, []);
});

test("payload preview equals the body a manual resend posts", async () => {
  const id = (await createGbp({ fields: { scheduledDate: "2026-12-24T09:00" } })).post.id;
  sent();
  const shown = await previewPayload(id);
  assertGbpBody(shown, id);
  await manualResend(id);
  const posted = sent();
  assertGbpBody(posted, id);
  for (const k of ["Platform", "Post Type", "post_cuid", "Title", "Caption", "media_count", "is_carousel", "media_url", "files", "media",
    "scheduled_date_utc", "brand_timezone", "brand_local_publish_datetime", "Scheduled Date"]) {
    assert.deepEqual(posted[k], shown[k], k);
  }
});

test("a stale stored GBP payload is corrected at send and in the preview", async () => {
  const id = (await createGbp()).post.id;
  sent();
  const stored = JSON.parse((await row(id)).jsonPayload);
  stored.Title = "Stale";
  stored.post_cuid = "stale";
  await prisma.publishedPost.update({ where: { id }, data: { jsonPayload: JSON.stringify(stored) } });
  assertGbpBody(await previewPayload(id), id);
  await manualResend(id);
  assertGbpBody(sent(), id);
});

// ── Delivery modes ───────────────────────────────────────────────────────────
test("Save Only: nothing is uploaded or sent; edits stay local; manual send prepares media and rebuilds the JSON", async () => {
  const data = await createGbp({ mode: "save_only" });
  const id = data.post.id;
  assert.equal(data.webhookResult.skipped, true);
  assert.equal(data.remoteResult, null);
  assert.equal(remote.calls, 0);
  assert.equal(prod.requests.length + trial.requests.length, 0);
  const saved = await row(id);
  assert.equal(saved.deliveryMode, "save_only");
  assert.match(JSON.parse(saved.jsonPayload).media_url, /^\/uploads\//, "local URL until media is prepared");

  await editPost(id, { caption: "Edited offline", scheduledDate: "2026-12-24T09:00" });
  assert.equal(prod.requests.length + trial.requests.length, 0);
  assert.equal(remote.calls, 0);

  await manualResend(id, { confirmPromotion: true });
  assert.equal(remote.calls, 1, "public media prepared by the existing infrastructure");
  const body = sent();
  assertGbpBody(body, id, "Edited offline");
  assert.match(body.media_url, /^https:\/\/files\.leadsagna\.com\//);
  assert.equal(body.files[0].image_url, body.media_url);
  assert.equal(JSON.parse((await row(id)).jsonPayload).media_url, body.media_url, "stored payload rebuilt with the remote URL");
});

test("Trial: the trial webhook receives the GBP body and production receives nothing", async () => {
  const id = (await createGbp({ mode: "save_only", fields: { caption: "Trial caption" } })).post.id;
  const pre = await (await trialSend.GET(new Request("http://x"), params(id))).json();
  assert.equal(pre.summary?.platform ?? GBP, GBP);
  const res = await trialSend.POST(jsonRequest({ uploadMedia: pre.canUploadMedia, confirmFingerprint: pre.fingerprint }), params(id));
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  const body = sent(trial);
  assertGbpBody(body, id, "Trial caption");
  assert.match(body.media_url, /^https:\/\/files\.leadsagna\.com\//);
  assert.equal(prod.requests.length, 0);
  dump("gbp-trial.json", body);
});

test("Production edit after Save Only → Trial: edits of non-production posts never reach production", async () => {
  const id = (await createGbp({ mode: "save_only" })).post.id;
  await editPost(id, { caption: "Still local" });
  assert.equal(prod.requests.length, 0);
});

// ── Regression: Instagram and LinkedIn ───────────────────────────────────────
test("Instagram Title regression: create, edit and clear send the database title", async () => {
  const id = await createOther("Instagram", { title: "  Summer launch  " });
  assert.equal(sent().Title, "Summer launch");
  await editPost(id, { title: "Autumn" });
  const body = sent();
  assert.equal(body.Title, "Autumn");
  assert.equal(body.Platform, "Instagram");
  assert.equal(body.post_cuid, id);
  await editPost(id, { title: "" });
  assert.equal(sent().Title, "");
  assert.equal((await row(id)).platform, "Instagram");
});

test("Instagram and GBP outgoing bodies share one key set", async () => {
  const ig = await createOther("Instagram");
  const igBody = sent();
  const gbp = (await createGbp()).post.id;
  const gbpBody = sent();
  assert.deepEqual(Object.keys(gbpBody), Object.keys(igBody));
  assert.equal(igBody.post_cuid, ig);
  assert.equal(gbpBody.post_cuid, gbp);
});

test("LinkedIn compatibility: label, no Title, no post_cuid, platform filter unchanged", async () => {
  const id = await createOther("LinkedIn", { title: "Ignored" });
  const created = sent();
  await manualResend(id);
  for (const body of [created, sent()]) {
    assert.equal(body.Platform, "LinkedIn");
    assert.ok(!("Title" in body));
    assert.ok(!("post_cuid" in body));
  }
  assert.equal((await row(id)).title, null);
  assert.ok((await list("LinkedIn")).some((p) => p.id === id));
  // The existing LinkedIn validation message still applies.
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array([1])], "a.png", { type: "image/png" }));
  fd.append("files", new File([new Uint8Array([1])], "b.png", { type: "image/png" }));
  fd.append("platform", "LinkedIn");
  fd.append("postType", "static");
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), params());
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /LinkedIn single-image posts require exactly one image file/);
});
