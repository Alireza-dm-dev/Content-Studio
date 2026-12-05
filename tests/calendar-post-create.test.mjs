// Adding a hand-written post to a saved calendar: POST /api/calendars/[id]/posts.
// Runs the real route and the real access checks against a temporary SQLite
// database built from the committed migrations; only the session cookie is faked.

import { test, mock, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";

import { PrismaClient } from "../lib/generated/prisma/client.ts";
import { normalizePost } from "../lib/calendar-post-utils.js";

const dir = mkdtempSync(path.join(tmpdir(), "cs-newpost-"));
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

let token = null;
mock.module("@/lib/prisma", { exports: { prisma } });
mock.module("next/headers", {
  exports: { cookies: async () => ({ get: () => (token ? { value: token } : undefined), set: () => {}, delete: () => {} }) },
});
for (const m of ["log", "warn", "error"]) mock.method(console, m, () => {});

const listRoute = await import("../app/api/calendars/[id]/posts/route.js");
const postRoute = await import("../app/api/calendar-posts/[id]/route.js");

const brand = await prisma.brand.create({ data: { name: "SunCo" } });
async function signIn(email, role, member) {
  const user = await prisma.user.create({ data: { email, passwordHash: "x", name: email, role } });
  if (member) await prisma.brandMembership.create({ data: { userId: user.id, brandId: brand.id } });
  const value = crypto.randomBytes(16).toString("hex");
  await prisma.authSession.create({
    data: { userId: user.id, tokenHash: crypto.createHash("sha256").update(value).digest("hex"), expiresAt: new Date(Date.now() + 3600_000) },
  });
  return value;
}
const admin = await signIn("admin@example.invalid", "admin", false);
const member = await signIn("member@example.invalid", "user", true);
const outsider = await signIn("outsider@example.invalid", "user", false);

const newCalendar = (data = {}) => prisma.contentCalendar.create({ data: { title: "Nov", brandId: brand.id, status: "draft", ...data } });
const rows = (calendarId) => prisma.calendarPost.findMany({ where: { calendarId }, orderBy: { postNumber: "asc" } });

async function add(calendarId, body) {
  const res = await listRoute.POST(
    new Request("http://x", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }),
    { params: Promise.resolve({ id: calendarId }) },
  );
  return { status: res.status, body: await res.json() };
}

beforeEach(() => { token = member; });

test("empty calendar: the first post is number 1 with server-owned defaults", async () => {
  const cal = await newCalendar({ platform: "Instagram" });
  const r = await add(cal.id, { hookTitle: "First post", date: "2026-12-10", hashtags: "#one #two", coreMessage: "Core" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [row] = await rows(cal.id);
  assert.equal(r.body.post.id, row.id);
  assert.equal(row.postNumber, 1);
  assert.equal(row.status, "draft");
  assert.equal(row.contentOrigin, "original");
  assert.equal(row.platform, "Instagram");
  assert.equal(row.date.toISOString(), "2026-12-10T00:00:00.000Z");
  assert.equal(row.suggestedHook, "First post");
  assert.equal(row.hashtags, "#one #two");
  const post = normalizePost(r.body.post, 0);
  assert.equal(post.hookTitle, "First post");
  assert.equal(post.coreMessage, "Core");
  assert.equal(post.date, "2026-12-10");
  assert.deepEqual(post.hashtags, ["#one", "#two"]);
});

test("populated calendar: next number is the highest plus one, others untouched", async () => {
  const cal = await newCalendar({ platform: "Instagram, LinkedIn" });
  await prisma.calendarPost.createMany({ data: [{ calendarId: cal.id, postNumber: 2, suggestedHook: "two" }, { calendarId: cal.id, postNumber: 7, suggestedHook: "seven" }] });
  const before = await rows(cal.id);
  const r = await add(cal.id, { caption: "Only a caption" });
  assert.equal(r.status, 201);
  assert.equal(r.body.post.postNumber, 8);
  assert.equal(r.body.post.platform, null, "a list of platforms is not used as one platform");
  assert.equal(r.body.post.date, null);
  assert.deepEqual((await rows(cal.id)).slice(0, 2), before);
});

test("rapid adds get distinct, consecutive post numbers", async () => {
  const cal = await newCalendar();
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => add(cal.id, { hookTitle: `Rapid ${i}` })));
  assert.deepEqual(results.map((r) => r.status), Array(8).fill(201));
  assert.deepEqual((await rows(cal.id)).map((p) => p.postNumber), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a hook, title or caption is required and nothing is written without one", async () => {
  const cal = await newCalendar();
  for (const body of [{}, { hookTitle: "   ", caption: "\n " }, { coreMessage: "Core only", date: "2026-12-10" }]) {
    const r = await add(cal.id, body);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /hook \/ title or a caption/);
  }
  for (const body of ["not json", "[]", "null", { hookTitle: 5 }, { hookTitle: "x", hashtags: [1] }, { hookTitle: "x", caption: {} }]) {
    assert.equal((await add(cal.id, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await rows(cal.id)).length, 0);
  assert.equal((await add(cal.id, { title: "Titled" })).body.post.suggestedHook, "Titled");
});

test("invalid dates are rejected; blank is stored as no date", async () => {
  const cal = await newCalendar();
  for (const date of ["10/12/2026", "2026-13-01", "2026-02-30", "2026-12-10T09:00:00Z", " 2026-12-10", "tomorrow", 20261210]) {
    const r = await add(cal.id, { hookTitle: "x", date });
    assert.equal(r.status, 400, String(date));
    assert.match(r.body.error, /YYYY-MM-DD/);
  }
  assert.equal((await rows(cal.id)).length, 0);
  assert.equal((await add(cal.id, { hookTitle: "x", date: "" })).body.post.date, null);
  assert.equal((await add(cal.id, { hookTitle: "x", date: "2028-02-29" })).body.post.date, "2028-02-29T00:00:00.000Z");
});

test("protected and unknown fields from the client are ignored", async () => {
  const cal = await newCalendar();
  const other = await newCalendar();
  const r = await add(cal.id, {
    hookTitle: "Mine", id: "chosen-id", calendarId: other.id, postNumber: 99, status: "approved", contentOrigin: "ai",
    postData: JSON.stringify({ hookTitle: "Injected", productIntroduction: { fake: true } }),
    productIntroduction: { fake: true }, adaptationNote: "x", createdAt: "2001-01-01", uploadedFiles: { create: [] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const p = r.body.post;
  assert.notEqual(p.id, "chosen-id");
  assert.equal(p.calendarId, cal.id);
  assert.equal(p.postNumber, 1);
  assert.equal(p.status, "draft");
  assert.equal(p.contentOrigin, "original");
  assert.equal(p.adaptationNote, null);
  assert.ok(!p.postData.includes("Injected") && !p.postData.includes("productIntroduction"));
  assert.notEqual(new Date(p.createdAt).getUTCFullYear(), 2001);
  assert.equal((await rows(other.id)).length, 0);
});

test("permissions match editing: members write drafts only, admins any status, others nothing", async () => {
  const draft = await newCalendar();
  const approved = await newCalendar({ status: "approved" });
  const orphan = await newCalendar({ brandId: null });
  const body = { hookTitle: "x" };

  token = null;
  assert.equal((await add(draft.id, body)).status, 401);
  token = outsider;
  assert.equal((await add(draft.id, body)).status, 403);
  token = member;
  const denied = await add(approved.id, body);
  assert.equal(denied.status, 403);
  assert.match(denied.body.error, /Only draft calendars/);
  assert.equal((await add(orphan.id, body)).status, 403);
  assert.equal((await add("missing", body)).status, 404);
  assert.equal(await prisma.calendarPost.count({ where: { calendarId: { in: [draft.id, approved.id, orphan.id] } } }), 0);

  assert.equal((await add(draft.id, body)).status, 201);
  token = admin;
  assert.equal((await add(approved.id, body)).status, 201);
  assert.equal((await add(orphan.id, body)).status, 201);
});

test("carousels: listed slides must be a valid, matching set", async () => {
  const cal = await newCalendar();
  const base = { hookTitle: "Slides", format: "Carousel" };
  const bad = [
    { contentStructure: "Slide 1: only one" },
    { contentStructure: Array.from({ length: 11 }, (_, i) => `Slide ${i + 1}: s`).join("\n") },
    { contentStructure: "Slide 1: a\nSlide 2: b", visualDirection: "Slide 1: x\nSlide 2: y\nSlide 3: z" },
    { contentStructure: "Slide 1: a\nSlide 2: b", imageText: "Slide 1: Headline: A\nSlide 2: Headline: B\nSlide 3: Headline: C" },
    { contentStructure: "Slide 1: a\nSlide 2: b", imageText: "just one line of text" },
    { contentStructure: "no slides listed here" },
  ];
  for (const extra of bad) {
    const r = await add(cal.id, { ...base, ...extra });
    assert.equal(r.status, 409, JSON.stringify(extra));
    assert.equal(r.body.code, "SLIDE_SYNC_CONFLICT");
  }
  assert.equal((await rows(cal.id)).length, 0);
  assert.equal((await add(cal.id, base)).status, 201, "an unplanned carousel draft is allowed");
  const good = await add(cal.id, {
    ...base, contentStructure: "Slide 1: a\nSlide 2: b", visualDirection: "Slide 1: x\nSlide 2: y",
    imageText: "Slide 1: Headline: A\nSlide 2: Headline: B",
  });
  assert.equal(good.status, 201, JSON.stringify(good.body));
});

test("the new post edits through the normal PATCH route and keeps its number", async () => {
  const cal = await newCalendar();
  const created = (await add(cal.id, { hookTitle: "Before", caption: "Old caption", date: "2026-12-10" })).body.post;
  const draft = { ...normalizePost(created, 0), _dbId: created.id }; // what the editor sends
  const res = await postRoute.PATCH(
    new Request("http://x", { method: "PATCH", body: JSON.stringify({ ...draft, hookTitle: "After", caption: "New caption", date: "2026-12-12" }) }),
    { params: Promise.resolve({ id: created.id }) },
  );
  assert.equal(res.status, 200, await res.clone().text());
  const [row] = await rows(cal.id);
  const post = normalizePost(row, 0);
  assert.equal(post.hookTitle, "After");
  assert.equal(post.caption, "New caption");
  assert.equal(post.date, "2026-12-12");
  assert.equal(row.postNumber, 1);
  assert.equal(row.status, "draft");
});

// ── Hashtags through the edit route ──────────────────────────────────────────
async function patchPost(id, body) {
  const res = await postRoute.PATCH(
    new Request("http://x", { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, body: await res.json() };
}
/** What a reload shows: the stored column, the stored blob and the merged view. */
async function reload(id) {
  const row = await prisma.calendarPost.findUnique({ where: { id } });
  return { row, meta: JSON.parse(row.postData), view: normalizePost(row, 0) };
}
const editorDraft = async (id) => ({ ...(await reload(id)).view, _dbId: id });

test("hashtags: a post that never had any can be edited and stays empty", async () => {
  const cal = await newCalendar();
  const { id } = (await add(cal.id, { hookTitle: "No tags" })).body.post;
  for (const hookTitle of ["Edited once", "Edited twice"]) {
    const r = await patchPost(id, { ...(await editorDraft(id)), hookTitle });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await reload(id);
    assert.equal(after.row.hashtags, null);
    assert.deepEqual(after.meta.hashtags, []);
    assert.deepEqual(after.view.hashtags, []);
    assert.equal(after.view.hookTitle, hookTitle);
  }
});

test("hashtags: removing the last one clears column and postData, and stays cleared", async () => {
  const cal = await newCalendar();
  for (const empty of [[], "", "  ", [""]]) {
    const { id } = (await add(cal.id, { hookTitle: "Tagged", hashtags: "#one #two" })).body.post;
    let r = await patchPost(id, { ...(await editorDraft(id)), hashtags: ["#one"] });
    assert.deepEqual((await reload(id)).view.hashtags, ["#one"]);
    r = await patchPost(id, { ...(await editorDraft(id)), hashtags: empty });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let after = await reload(id);
    assert.equal(after.row.hashtags, null, JSON.stringify(empty));
    assert.deepEqual(after.meta.hashtags, []);
    assert.deepEqual(after.view.hashtags, []);
    // a later edit from the reloaded post does not bring them back
    await patchPost(id, { ...(await editorDraft(id)), caption: "Later" });
    after = await reload(id);
    assert.equal(after.row.hashtags, null);
    assert.deepEqual(after.view.hashtags, []);
  }
});

test("hashtags: an older row that only has the column can be cleared", async () => {
  const cal = await newCalendar();
  const { id } = await prisma.calendarPost.create({ data: { calendarId: cal.id, postNumber: 1, suggestedHook: "Old", hashtags: "#old" } });
  assert.equal((await patchPost(id, { ...(await prisma.calendarPost.findUnique({ where: { id } }).then((p) => normalizePost(p, 0))), hashtags: [] })).status, 200);
  assert.deepEqual((await reload(id)).view.hashtags, []);
});

test("hashtags: editing another field keeps them, whether resent, omitted or null", async () => {
  const cal = await newCalendar();
  const { id } = (await add(cal.id, { hookTitle: "Keep", hashtags: "#one #two" })).body.post;
  const bodies = [
    { ...(await editorDraft(id)), hookTitle: "Resent" },
    { hookTitle: "Omitted" },
    { hookTitle: "Null", hashtags: null },
  ];
  for (const body of bodies) {
    assert.equal((await patchPost(id, body)).status, 200);
    const after = await reload(id);
    assert.equal(after.row.hashtags, "#one #two", body.hookTitle);
    assert.deepEqual(after.meta.hashtags, ["#one", "#two"], body.hookTitle);
    assert.equal(after.view.hookTitle, body.hookTitle);
  }
});

test("hashtags: a wrong type is rejected and nothing is written", async () => {
  const cal = await newCalendar();
  const { id } = (await add(cal.id, { hookTitle: "Typed", hashtags: "#one" })).body.post;
  const before = (await reload(id)).row;
  for (const hashtags of [5, {}, true, [1], ["#a", null]]) {
    assert.equal((await patchPost(id, { hookTitle: "Changed", hashtags })).status, 400, JSON.stringify(hashtags));
  }
  assert.deepEqual((await reload(id)).row, before);
});
