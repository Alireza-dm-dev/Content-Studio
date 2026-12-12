// Instagram "Title" on the OUTGOING n8n request body.
//
// Real: create / edit / send-webhook / trial-webhook / payload preview routes,
// Prisma on a throwaway SQLite database built from prisma/migrations, payload
// builders, and real HTTP to two local listeners standing in for n8n.
// Mocked: session/brand access, SFTP media upload, the caption save gate.
// Assertions are on the bytes the listeners receive.
import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

// ── Isolated database and upload directory (never ./dev.db or ./public) ──────
const migrations = new URL("../prisma/migrations/", import.meta.url);
const tmp = mkdtempSync(path.join(os.tmpdir(), "cs-title-"));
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

mock.module("@/lib/brand-access", { exports: { requireBrandAccess: async () => ({ ok: true, user: { id: "u", role: "admin" } }), getAccessibleBrandIds: async () => null, canUserAccessBrand: async () => true, isAdminUser: () => true } });
mock.module("@/lib/published-post-remote-media", {
  exports: {
    uploadPublishedPostMedia: async ({ post, mediaRecords }) => ({
      success: true,
      thumbnailUrl: null,
      media: mediaRecords.map((m) => ({ order: m.order, fileUrl: `https://files.leadsagna.com/${post.id}/${m.order}.png` })),
    }),
    isCanonicalMediaUrl: (u) => typeof u === "string" && u.startsWith("https://files.leadsagna.com/"),
    getEnvConfig: () => ({}),
  },
});
mock.module("@/lib/instagram-caption-check", {
  exports: { validateInstagramCaptionForBrand: async () => ({ ok: true, failures: [], warnings: [] }), captionRulesErrorBody: (v) => v },
});

const { prisma } = await import("@/lib/prisma");
const create = await import("../app/api/brands/[id]/published-posts/route.js");
const edit = await import("../app/api/brands/[id]/published-posts/[postId]/route.js");
const resend = await import("../app/api/brands/[id]/published-posts/[postId]/send-webhook/route.js");
const trialSend = await import("../app/api/brands/[id]/published-posts/[postId]/trial-webhook/route.js");
const preview = await import("../app/api/brands/[id]/published-posts/[postId]/payload/route.js");

const brand = await prisma.brand.create({ data: { name: "Acme" } });
await prisma.settings.create({ data: { key: "N8N_PUBLISHED_POST_TRIAL_WEBHOOK_URL", value: TRIAL_URL } });

after(async () => {
  await prisma.$disconnect();
  prod.server.close();
  trial.server.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { prod.requests.length = 0; trial.requests.length = 0; });

// ── Helpers ──────────────────────────────────────────────────────────────────
const params = (postId) => ({ params: Promise.resolve({ id: brand.id, postId }) });
const jsonRequest = (body) => new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const sent = (l = prod) => {
  assert.equal(l.requests.length, 1, "exactly one outbound n8n request");
  return JSON.parse(l.requests.pop());
};
const row = (id) => prisma.publishedPost.findUnique({ where: { id } });

async function createPost({ title, platform = "Instagram", mode } = {}) {
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
  fd.append("platform", platform);
  fd.append("postType", "static");
  fd.append("caption", "Caption");
  if (title !== undefined) fd.append("title", title);
  if (mode) fd.append("publishingMode", mode);
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), params());
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  return data.post.id;
}

async function editPost(id, body) {
  const res = await edit.POST(jsonRequest(body), params(id));
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
}

async function manualResend(id, body = {}) {
  const res = await resend.POST(jsonRequest(body), params(id));
  const data = await res.json();
  assert.equal(data.success, true, JSON.stringify(data));
}

async function previewPayload(id) {
  const res = await preview.GET(new Request("http://x"), params(id));
  return (await res.json()).payload;
}

/** Overwrite the stored payload as an older release or a failed rebuild would leave it. */
async function setStoredTitle(id, storedTitle) {
  const stored = JSON.parse((await row(id)).jsonPayload);
  delete stored.Title;
  if (storedTitle !== undefined) stored.Title = storedTitle;
  await prisma.publishedPost.update({ where: { id }, data: { jsonPayload: JSON.stringify(stored) } });
}

// ── Tests ────────────────────────────────────────────────────────────────────
test("production create with a title: request body and stored payload carry it after remote upload", async () => {
  const id = await createPost({ title: "  Summer launch — تابستان  " });
  const body = sent();
  assert.equal(body.Title, "Summer launch — تابستان");
  assert.equal(body.post_cuid, id);
  assert.match(body.media_url, /^https:\/\/files\.leadsagna\.com\//, "payload was rebuilt after upload");
  assert.ok(!("callback_post_id" in body));
  assert.equal(JSON.parse((await row(id)).jsonPayload).Title, body.Title);
});

test("create without a title sends Title \"\"", async () => {
  await createPost();
  assert.equal(sent().Title, "");
});

test("editing and then clearing a title sends the current value; callback_post_id is preserved", async () => {
  const id = await createPost({ title: "Old" });
  sent();
  await prisma.publishedPost.update({ where: { id }, data: { callback_post_id: "ig_123" } });

  await editPost(id, { title: "New" });
  assert.equal(sent().Title, "New");

  await editPost(id, { caption: "Only the caption changed" });
  assert.equal(sent().Title, "New", "an edit that omits title keeps it");

  await editPost(id, { title: "" });
  const cleared = sent();
  assert.equal(cleared.Title, "");
  assert.equal(cleared.post_cuid, id);
  assert.equal((await row(id)).callback_post_id, "ig_123");
});

test("Save Only → edit (nothing sent) → manual send rebuilds after upload with the current title", async () => {
  const id = await createPost({ title: "Draft", mode: "save_only" });
  await editPost(id, { title: "Final" });
  assert.equal(prod.requests.length, 0);

  await manualResend(id, { confirmPromotion: true });
  const body = sent();
  assert.equal(body.Title, "Final");
  assert.match(body.media_url, /^https:/);
});

for (const [label, storedTitle] of [["missing", undefined], ["empty", ""], ["outdated", "Outdated"]]) {
  test(`legacy stored payload with ${label} Title: resend and preview use the database title`, async () => {
    const id = await createPost({ title: "Current" });
    sent();
    await setStoredTitle(id, storedTitle);

    assert.equal((await previewPayload(id)).Title, "Current");
    await manualResend(id);
    assert.equal(sent().Title, "Current");
  });
}

test("cleared title: an outdated stored Title is not resent", async () => {
  const id = await createPost();
  sent();
  await setStoredTitle(id, "Outdated");
  await manualResend(id);
  assert.equal(sent().Title, "");
});

test("trial delivery sends the database title to the trial webhook only", async () => {
  const id = await createPost({ title: "Trial title", mode: "save_only" });
  const upload = async () => {
    const pre = await (await trialSend.GET(new Request("http://x"), params(id))).json();
    const res = await trialSend.POST(jsonRequest({ uploadMedia: pre.canUploadMedia, confirmFingerprint: pre.fingerprint }), params(id));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  };

  await upload();
  assert.equal(sent(trial).Title, "Trial title");

  await setStoredTitle(id, "Outdated");
  await upload();
  assert.equal(sent(trial).Title, "Trial title");
  assert.equal(prod.requests.length, 0);
});

test("LinkedIn request body has neither Title nor post_cuid, on create and resend", async () => {
  const id = await createPost({ title: "Ignored", platform: "LinkedIn" });
  const created = sent();
  await manualResend(id);
  for (const body of [created, sent()]) {
    assert.ok(!("Title" in body));
    assert.ok(!("post_cuid" in body));
  }
  assert.equal((await row(id)).title, null);
});
