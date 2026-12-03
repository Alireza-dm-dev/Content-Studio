// Final Task 1 corrections:
//   image metadata is stripped before anything reaches the AI provider ·
//   the five-reference cap holds under simultaneous uploads (real SQLite) ·
//   unsaved-post ids and references survive wizard navigation without ever
//   moving to another post.
import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import Database from "better-sqlite3";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

import { PrismaClient } from "../lib/generated/prisma/client.ts";
import * as wizard from "../lib/calendar-wizard-draft.js";
import { draftReferencePurpose } from "../lib/calendar-draft-references.js";

// ── A real, temporary database built from the committed migrations ────────────
const dir = mkdtempSync(path.join(tmpdir(), "cs-refs-"));
const dbFile = path.join(dir, "test.db");
{
  const db = new Database(dbFile);
  const migrations = new URL("../prisma/migrations/", import.meta.url);
  for (const name of readdirSync(migrations).sort()) {
    const sql = new URL(`${name}/migration.sql`, migrations);
    if (existsSync(sql)) db.exec(readFileSync(sql, "utf8"));
  }
  db.close();
}
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const brand = await prisma.brand.create({ data: { name: "SunCo" } });
const user = await prisma.user.create({ data: { email: "refs@example.invalid", passwordHash: "x", name: "Refs" } });
const calendar = await prisma.contentCalendar.create({ data: { title: "Nov", brandId: brand.id, status: "draft" } });
const newPost = (n) => prisma.calendarPost.create({ data: { calendarId: calendar.id, postNumber: n, status: "draft" } });

// ── Mocks ─────────────────────────────────────────────────────────────────────
const state = { aiCalls: [], stored: [], removed: [], aiDelayMs: 0 };
mock.module("@/lib/prisma", { exports: { prisma } });
mock.module("@/lib/auth", {
  exports: {
    getCurrentUser: async () => ({ id: user.id }),
    getBrandCalendarAccess: async () => ({ allowed: true, isAdmin: true, status: 200 }),
  },
});
mock.module("@/lib/ai", {
  exports: {
    generateWithPromptTemplate: async (opts) => {
      state.aiCalls.push(opts);
      // Holds every upload past the early count check before any insert happens.
      if (state.aiDelayMs) await new Promise((r) => setTimeout(r, state.aiDelayMs));
      return { content: JSON.stringify({ documentType: "Image — product photo", summary: "A product.", productsOrServices: [] }), model: "test" };
    },
  },
});
const realFs = await import("node:fs/promises");
mock.module("fs/promises", {
  exports: {
    ...Object.fromEntries(Object.entries(realFs).filter(([k]) => k !== "default")),
    mkdir: async () => {},
    writeFile: async (p, data) => { state.stored.push({ path: String(p), data: Buffer.from(data) }); },
    unlink: async (p) => { state.removed.push(String(p)); },
  },
});
for (const m of ["log", "info", "warn", "error"]) mock.method(console, m, () => {});

const uploadRoute = await import("../app/api/brands/[id]/attachments/route.js");
const imageLib = await import("../lib/calendar-attachment-image.js");

function reset() { Object.assign(state, { aiCalls: [], stored: [], removed: [], aiDelayMs: 0 }); }

async function upload({ bytes, name = "x.png", type = "image/png", calendarPostId, draftPostId }) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }));
  if (calendarPostId) { form.append("calendarId", calendar.id); form.append("calendarPostId", calendarPostId); }
  if (draftPostId) form.append("draftPostId", draftPostId);
  const res = await uploadRoute.POST(new Request("http://localhost/up", { method: "POST", body: form }), { params: Promise.resolve({ id: brand.id }) });
  return { status: res.status, data: await res.json() };
}

const rgb = (w, h, channels = 3, background = { r: 200, g: 30, b: 30, alpha: 1 }) => sharp({ create: { width: w, height: h, channels, background } });
const XMP = '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" dc:source="SECRET-XMP"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
const EXIF = {
  IFD0: { Copyright: "SECRET-OWNER", Make: "SECRET-CAMERA" },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 0/1", GPSLongitudeRef: "W", GPSLongitude: "0/1 7/1 0/1" },
};

async function assertNoMetadata(data) {
  const meta = await sharp(data).metadata();
  for (const key of ["exif", "xmp", "iptc", "icc", "comments", "orientation"]) assert.equal(meta[key], undefined, key);
  for (const secret of ["SECRET", "Exif", "xmpmeta", "GPS"]) assert.ok(!data.includes(secret), secret);
}
const pixel = async (data, x, y) => {
  const { data: raw, info } = await sharp(data).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [...raw.subarray(i, i + info.channels)];
};

// ══ 1. Image privacy ══════════════════════════════════════════════════════════
test("JPEG: EXIF, GPS and XMP are removed, orientation is applied, the stored original is untouched", async () => {
  reset();
  // Landscape pixels, left red / right blue, flagged "rotate 90° clockwise".
  const half = await rgb(100, 100, 3, "#0000ff").png().toBuffer();
  const original = await rgb(200, 100, 3, "#ff0000").composite([{ input: half, left: 100, top: 0 }])
    .withExif(EXIF).withXmp(XMP).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
  const before = await sharp(original).metadata();
  assert.ok(before.exif && before.xmp && before.orientation === 6, "fixture carries metadata");

  const r = await upload({ bytes: original, name: "photo.jpg", type: "image/jpeg", draftPostId: "33333333-3333-4333-8333-333333333333" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const sent = Buffer.from(state.aiCalls[0].images[0].data);
  await assertNoMetadata(sent);
  const meta = await sharp(sent).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ["jpeg", 100, 200]);
  assert.deepEqual([r.data.attachment.width, r.data.attachment.height], [100, 200]);
  assert.equal(state.aiCalls[0].variables.height, "200");
  const top = await pixel(sent, 50, 20), bottom = await pixel(sent, 50, 180);
  assert.ok(top[0] > 200 && top[2] < 60, `top is red ${top}`);
  assert.ok(bottom[2] > 200 && bottom[0] < 60, `bottom is blue ${bottom}`);
  assert.ok(state.stored[0].data.equals(original), "original saved byte for byte");
});

test("PNG and WebP: metadata removed, transparency and appearance kept", async () => {
  for (const [name, type, encode] of [
    ["a.png", "image/png", (s) => s.png()],
    ["a.webp", "image/webp", (s) => s.webp({ lossless: true })],
    ["b.webp", "image/webp", (s) => s.webp({ quality: 90 })],
  ]) {
    reset();
    const original = await encode(rgb(64, 64, 4, { r: 20, g: 180, b: 40, alpha: 0.5 }).withExif(EXIF).withXmp(XMP)).toBuffer();
    assert.ok((await sharp(original).metadata()).exif, `${name} fixture carries metadata`);
    const r = await upload({ bytes: original, name, type, draftPostId: "44444444-4444-4444-8444-444444444444" });
    assert.equal(r.status, 201, `${name} ${JSON.stringify(r.data)}`);
    const sent = Buffer.from(state.aiCalls[0].images[0].data);
    await assertNoMetadata(sent);
    assert.equal(state.aiCalls[0].images[0].mediaType, type);
    assert.equal((await sharp(sent).metadata()).hasAlpha, true, `${name} alpha`);
    const [red, green, blue, alpha] = await pixel(sent, 10, 10);
    assert.ok(Math.abs(red - 20) < 8 && Math.abs(green - 180) < 8 && Math.abs(blue - 40) < 8 && Math.abs(alpha - 128) < 3, `${name} ${[red, green, blue, alpha]}`);
    assert.ok(state.stored[0].data.equals(original));
  }
});

test("if metadata cannot be stripped, nothing is sent to the AI", async () => {
  reset();
  const r = await imageLib.interpretCalendarImageAttachment({
    buffer: await rgb(32, 32).png().toBuffer(), fileName: "x.png", mimeType: "image/png", width: 32, height: 32,
    ensureTemplateFn: async () => "t", sanitizeFn: async () => { throw new Error("boom"); },
    generateFn: async (o) => { state.aiCalls.push(o); return {}; },
  });
  assert.equal(r.ok, false);
  assert.equal(state.aiCalls.length, 0);
});

// ══ 2. Concurrent uploads (real database) ═════════════════════════════════════
async function race(target, count) {
  const bytes = await rgb(32, 32).png().toBuffer();
  state.aiDelayMs = 150;
  const results = await Promise.all(Array.from({ length: count }, (_, i) => upload({ bytes, name: `r${i}.png`, ...target })));
  return {
    created: results.filter((r) => r.status === 201).length,
    refused: results.filter((r) => r.data.code === "TOO_MANY_FILES").length,
    other: results.filter((r) => r.status !== 201 && r.data.code !== "TOO_MANY_FILES").map((r) => `${r.status} ${r.data.error}`),
  };
}

test("saved post: 12 simultaneous uploads store exactly five; refused files are removed", async () => {
  reset();
  const post = await newPost(1);
  const r = await race({ calendarPostId: post.id }, 12);
  assert.deepEqual(r, { created: 5, refused: 7, other: [] });
  assert.equal(state.aiCalls.length, 12, "all passed the early check, so the atomic one decided");
  assert.equal(await prisma.uploadedFile.count({ where: { calendarPostId: post.id } }), 5);
  assert.equal(state.removed.length, 7);
});

test("saved post with three files: only two of six simultaneous uploads are accepted", async () => {
  reset();
  const post = await newPost(2);
  for (let i = 0; i < 3; i++) await race({ calendarPostId: post.id }, 1);
  const r = await race({ calendarPostId: post.id }, 6);
  assert.deepEqual(r, { created: 2, refused: 4, other: [] });
});

test("unsaved posts: the cap is five per draft, independently, under simultaneous uploads", async () => {
  reset();
  const a = "55555555-5555-4555-8555-555555555555", b = "66666666-6666-4666-8666-666666666666";
  const [ra, rb] = await Promise.all([race({ draftPostId: a }, 9), race({ draftPostId: b }, 4)]);
  assert.deepEqual(ra, { created: 5, refused: 4, other: [] });
  assert.deepEqual(rb, { created: 4, refused: 0, other: [] });
  assert.equal(await prisma.uploadedFile.count({ where: { purpose: draftReferencePurpose(a) } }), 5);
});

test("expired files do not occupy a slot", async () => {
  reset();
  const post = await newPost(3);
  for (let i = 0; i < 5; i++) await prisma.uploadedFile.create({ data: { brandId: brand.id, calendarId: calendar.id, calendarPostId: post.id, fileName: "old", filePath: "x", purpose: "calendar_post_regeneration_reference", interpretationStatus: "complete", expiresAt: new Date(Date.now() - 1000) } });
  assert.deepEqual(await race({ calendarPostId: post.id }, 7), { created: 5, refused: 2, other: [] });
});

// ══ 3. Wizard draft: ids and references across navigation ═════════════════════
const generated = () => wizard.createCalendarDraft([{ postNumber: 1, hookTitle: "A" }, { postNumber: 2, hookTitle: "B" }], "Nov", 1);
const file = (id) => ({ id, name: `${id}.png` });

test("ids and references persist through edits, title changes and being re-read after navigation", () => {
  let d = generated();
  const [a, b] = d.posts;
  assert.notEqual(a.draftPostId, b.draftPostId);
  d = wizard.addDraftReference(d, a.draftPostId, file("f1"));
  d = wizard.addDraftReference(d, a.draftPostId, file("f1"));
  d = wizard.addDraftReference(d, b.draftPostId, file("f2"));
  d = wizard.setDraftTitle(d, "Renamed");
  // A regeneration result may not overwrite identity.
  d = wizard.updateDraftPost(d, a._id, { hookTitle: "A2", draftPostId: b.draftPostId, _id: "zzz" });
  assert.equal(d.posts[0].draftPostId, a.draftPostId);
  assert.equal(d.posts[0]._id, a._id);
  assert.deepEqual(wizard.draftReferencesFor(d, a.draftPostId), [file("f1")]);
  assert.deepEqual(wizard.draftSaveFields(d, d.posts[1]), { draftPostId: b.draftPostId, draftReferenceIds: ["f2"] });
  assert.equal(d.title, "Renamed");
});

test("removed or replaced posts never pass their references on; late uploads for them are ignored", () => {
  let d = generated();
  const [a, b] = d.posts;
  d = wizard.addDraftReference(d, a.draftPostId, file("f1"));
  d = wizard.removeDraftPost(d, a._id);
  assert.equal(d.posts[0].draftPostId, b.draftPostId);
  assert.equal(d.posts[0].postNumber, 1, "renumbered");
  assert.deepEqual(wizard.draftSaveFields(d, d.posts[0]), {}, "the post that took number 1 gets nothing");
  d = wizard.addDraftPost(d, wizard.withNewIdentity({ postNumber: 2 }, "new-1"));
  assert.deepEqual(wizard.draftReferencesFor(d, d.posts[1].draftPostId), []);
  assert.equal(wizard.addDraftReference(d, a.draftPostId, file("late")), d);
  d = wizard.addDraftReference(d, b.draftPostId, file("f2"));
  const replaced = wizard.replaceDraftPosts(d, [wizard.withNewIdentity(b, "parsed-1")]);
  assert.notEqual(replaced.posts[0].draftPostId, b.draftPostId);
  assert.deepEqual(replaced.references, {});
  const regenerated = generated();
  assert.deepEqual(regenerated.references, {});
  assert.ok(!regenerated.posts.some((p) => [a.draftPostId, b.draftPostId].includes(p.draftPostId)));
  // Raw output that happens to carry an id does not keep it.
  assert.notEqual(wizard.createCalendarDraft([{ draftPostId: a.draftPostId }], "t").posts[0].draftPostId, a.draftPostId);
});

test("the creation page owns the draft, offers a return without regenerating, and clears it on brand change", () => {
  const page = readFileSync(new URL("../app/content-calendar/create/page.js", import.meta.url), "utf8");
  assert.match(page, /const \[calendarDraft, setCalendarDraft\] = useState\(null\)/);
  assert.match(page, /Return to calendar review/);
  assert.match(page, /brand\.id !== b\.id\) \{\s*setReferenceAttachments\(\[\]\);\s*setCalendarDraft\(null\);/);
  const output = readFileSync(new URL("../app/content-calendar/create/StepCalendarOutput.jsx", import.meta.url), "utf8");
  assert.ok(!/useState\(\(\) =>\s*initialPosts/.test(output), "the step keeps no private copy of the posts");
});
