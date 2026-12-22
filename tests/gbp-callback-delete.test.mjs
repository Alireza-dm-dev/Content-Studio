// Google Business Profile: publication callback and delete webhook, through the
// REAL route handlers.
//
// Real: callback route, create / edit / delete / send-webhook routes, Prisma on
// a throwaway SQLite database built from prisma/migrations, the delete-webhook
// module, and real HTTP to local listeners standing in for n8n (publish and
// delete). Mocked: session/brand access and the SFTP media upload.
// Nothing here can reach n8n, SFTP or Google.
import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";

// ── Isolated database and upload directory (never ./dev.db or ./public) ──────
const migrations = new URL("../prisma/migrations/", import.meta.url);
const tmp = mkdtempSync(path.join(os.tmpdir(), "cs-gbp-cb-"));
const dbFile = path.join(tmp, "test.db");
const sqlite = new Database(dbFile);
for (const name of readdirSync(migrations).sort()) {
  const file = new URL(`${name}/migration.sql`, migrations);
  if (existsSync(file)) sqlite.exec(readFileSync(file, "utf8"));
}
sqlite.close();
process.env.DATABASE_URL = `file:${dbFile}`;
process.chdir(tmp);

// ── n8n listeners: publish (always 200) and delete (scriptable) ──────────────
function listener(handler) {
  const l = { requests: [] };
  l.server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      l.requests.push({ raw, headers: req.headers });
      handler(l, res);
    });
  });
  return l;
}
const prod = listener((l, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
const del = listener((l, res) => {
  const r = del.reply;
  res.writeHead(r.status, { "content-type": "application/json" });
  res.end(r.body ?? "");
});
del.reply = { status: 200, body: "{}" };
for (const l of [prod, del]) await new Promise((r) => l.server.listen(0, "127.0.0.1", r));
process.env.N8N_PUBLISHED_POST_WEBHOOK_URL = `http://127.0.0.1:${prod.server.address().port}/webhook/publish`;
process.env.N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL = `http://127.0.0.1:${del.server.address().port}/webhook/delete`;
const SECRET = "test-callback-secret-0123456789";
process.env.N8N_CALLBACK_SECRET = SECRET;

mock.module("@/lib/brand-access", { exports: { requireBrandAccess: async () => ({ ok: true, user: { id: "u", role: "admin" } }), getAccessibleBrandIds: async () => null, canUserAccessBrand: async () => true, isAdminUser: () => true } });
mock.module("@/lib/published-post-remote-media", {
  exports: {
    uploadPublishedPostMedia: async ({ post, mediaRecords }) => ({
      success: true,
      thumbnailUrl: null,
      media: mediaRecords.map((m) => ({ order: m.order, fileUrl: `https://files.leadsagna.com/${post.id}/${m.order}.jpg` })),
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
const detail = await import("../app/api/brands/[id]/published-posts/[postId]/route.js");
const callback = await import("../app/api/n8n/published-post-callback/route.js");
const { isValidGbpCallbackId } = await import("@/lib/gbp-callback-id");

const brand = await prisma.brand.create({ data: { name: "Acme", timezone: "America/Vancouver" } });
const GBP = "Google Business Profile";

after(async () => {
  await prisma.$disconnect();
  prod.server.close();
  del.server.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  prod.requests.length = 0;
  del.requests.length = 0;
  del.reply = { status: 200, body: "{}" };
  process.env.N8N_CALLBACK_SECRET = SECRET;
});

// ── Helpers ──────────────────────────────────────────────────────────────────
const params = (postId) => ({ params: Promise.resolve({ id: brand.id, postId }) });
const row = (id) => prisma.publishedPost.findUnique({ where: { id } });
const png = () => new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
let jpegBuf;
async function gbpImage() {
  jpegBuf ??= await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 30, g: 140, b: 90 } } }).jpeg().toBuffer();
  return new File([jpegBuf], "photo.jpg", { type: "image/jpeg" });
}

async function createPost(platform, { mode, extra = {} } = {}) {
  const fd = new FormData();
  fd.append("files", platform === GBP ? await gbpImage() : png());
  fd.append("platform", platform);
  fd.append("postType", "static");
  fd.append("caption", "Caption");
  if (mode) fd.append("publishingMode", mode);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), params());
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  return data.post.id;
}
const gbp = (mode = "save_only") => createPost(GBP, { mode });

function cb(body, { token = SECRET, raw, headers } = {}) {
  return callback.POST(new Request("http://x/api/n8n/published-post-callback", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
    body: raw ?? JSON.stringify(body),
  }));
}
async function callbackOk(postId, id) {
  const res = await cb({ post_cuid: postId, callback_post_id: id });
  return { res, data: await res.json() };
}
async function removePost(id) {
  const res = await detail.DELETE(new Request("http://x", { method: "DELETE" }), params(id));
  return { res, data: await res.json() };
}
const deleteBodies = () => del.requests.map((r) => JSON.parse(r.raw));

const RESOURCE = "accounts/104857600123456789012/locations/18446744073709551615/localPosts/9876543210123456789";

// ═════════════════════════ Callback ═════════════════════════

test("GBP callback stores the external ID and returns the existing response contract", async () => {
  const id = await gbp();
  const { res, data } = await callbackOk(id, RESOURCE);
  assert.equal(res.status, 200);
  assert.deepEqual(data, { success: true, post_cuid: id, callback_post_id: RESOURCE, updated: true });
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await row(id)).callback_post_id, RESOURCE);
  assert.equal(prod.requests.length, 0, "a callback never triggers outgoing delivery");
});

test("valid GBP resource identifiers are stored byte for byte", async () => {
  const valid = [
    RESOURCE,
    "locations/18446744073709551615/localPosts/9876543210123456789",
    "9876543210123456789",
    "CAESBy9NZWRpYQ",
    "2f1b6a4e-3c9d-4f0e-9a51-0d6f3e7c8b21",
    "accounts/1/locations/2/localPosts/Ab.c_d-E",
    "a".repeat(255),
    `accounts/${"1".repeat(100)}/locations/${"2".repeat(100)}/localPosts/${"3".repeat(23)}`,
  ];
  assert.equal(valid[valid.length - 1].length, 255, "boundary value is exactly the maximum");
  for (const value of valid) {
    assert.ok(isValidGbpCallbackId(value), `helper accepts ${value.slice(0, 30)}`);
    const id = await gbp();
    const { res, data } = await callbackOk(id, value);
    assert.equal(res.status, 200, `${value.slice(0, 40)} → ${JSON.stringify(data)}`);
    assert.equal(data.callback_post_id, value, "response echoes the exact value");
    assert.equal((await row(id)).callback_post_id, value, "database holds the exact value");
  }
});

test("malformed GBP identifiers are refused and nothing is written", async () => {
  const invalid = [
    "", "/", "/accounts/1", "accounts/1/", "accounts//1", "a/../b", "a/./b", "..", ".",
    "a b", " accounts/1", "accounts/1 ", "a\nb", "a\tb", "a?x=1", "a#frag", "a%2Fb", "a\\b",
    "a:b", "a*b", "é/1", "a".repeat(256), "a/".repeat(128) + "a",
  ];
  const id = await gbp();
  for (const value of invalid) {
    assert.equal(isValidGbpCallbackId(value), false, `helper rejects ${JSON.stringify(value).slice(0, 40)}`);
    const { res } = await callbackOk(id, value);
    assert.equal(res.status, 400, `rejects ${JSON.stringify(value).slice(0, 40)}`);
  }
  for (const value of [123456, null, true, ["a"], { a: 1 }]) {
    const res = await cb({ post_cuid: id, callback_post_id: value });
    assert.equal(res.status, 400);
  }
  assert.equal((await row(id)).callback_post_id, null);
});

test("duplicate GBP callback with the same ID is idempotent", async () => {
  const id = await gbp();
  assert.equal((await callbackOk(id, RESOURCE)).data.updated, true);
  const second = await callbackOk(id, RESOURCE);
  assert.equal(second.res.status, 200);
  assert.deepEqual(second.data, { success: true, post_cuid: id, callback_post_id: RESOURCE, updated: false });
  assert.equal((await row(id)).callback_post_id, RESOURCE);
});

test("conflicting GBP callback is refused and the first value is kept (write-once)", async () => {
  const id = await gbp();
  await callbackOk(id, RESOURCE);
  const other = RESOURCE.replace("9876543210123456789", "1111111111111111111");
  const { res, data } = await callbackOk(id, other);
  assert.equal(res.status, 409);
  assert.equal(data.code, "CALLBACK_POST_ID_CONFLICT");
  assert.equal((await row(id)).callback_post_id, RESOURCE);
});

test("callback authentication: every failure is rejected before anything is read or written", async () => {
  const id = await gbp();
  const body = { post_cuid: id, callback_post_id: RESOURCE };
  assert.equal((await cb(body, { token: null })).status, 401, "no header");
  assert.equal((await cb(body, { token: "wrong-secret" })).status, 401, "wrong secret");
  assert.equal((await cb(body, { token: SECRET + "x" })).status, 401, "secret with a suffix");
  assert.equal((await cb(body, { token: null, headers: { authorization: `Basic ${SECRET}` } })).status, 401, "wrong scheme");
  assert.equal((await cb(null, { token: "wrong-secret", raw: "{not json" })).status, 401, "auth precedes body parsing");
  assert.equal((await row(id)).callback_post_id, null);

  process.env.N8N_CALLBACK_SECRET = "";
  assert.equal((await cb(body)).status, 503, "fails closed when no secret is configured");
  assert.equal((await row(id)).callback_post_id, null);
});

test("concurrent GBP callbacks with different IDs: exactly one wins, the rest conflict", async () => {
  const id = await gbp();
  const candidates = Array.from({ length: 12 }, (_, i) => `accounts/1/locations/2/localPosts/${1000 + i}`);
  const results = await Promise.all(candidates.map((value) => callbackOk(id, value)));
  const wins = results.filter((r) => r.res.status === 200);
  const conflicts = results.filter((r) => r.res.status === 409);
  assert.equal(wins.length, 1, "exactly one writer succeeds");
  assert.equal(conflicts.length, candidates.length - 1);
  assert.equal(wins[0].data.updated, true);
  assert.equal((await row(id)).callback_post_id, wins[0].data.callback_post_id);
});

test("concurrent GBP callbacks with the same ID: all succeed, exactly one writes", async () => {
  const id = await gbp();
  const results = await Promise.all(Array.from({ length: 10 }, () => callbackOk(id, RESOURCE)));
  assert.ok(results.every((r) => r.res.status === 200));
  assert.equal(results.filter((r) => r.data.updated).length, 1);
  assert.equal((await row(id)).callback_post_id, RESOURCE);
});

test("Instagram callback behaves exactly as before, with its strict ID rule", async () => {
  const id = await createPost("Instagram");
  const ok = await callbackOk(id, "17895695668004550");
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.data, { success: true, post_cuid: id, callback_post_id: "17895695668004550", updated: true });
  assert.equal((await callbackOk(id, "17895695668004550")).data.updated, false, "duplicate is idempotent");
  assert.equal((await callbackOk(id, "999")).res.status, 409, "different value conflicts");

  const fresh = await createPost("Instagram");
  const expected = "callback_post_id must be a non-empty string (max 64 characters; letters, digits, '.', '_' or '-').";
  for (const bad of [RESOURCE, "a/b", "a".repeat(65), "has space"]) {
    const r = await callbackOk(fresh, bad);
    assert.equal(r.res.status, 400, `Instagram refuses ${bad.slice(0, 30)}`);
    assert.equal(r.data.error, expected, "original error message");
  }
  assert.equal((await callbackOk(fresh, "a".repeat(64))).res.status, 200, "64 characters still accepted");
  assert.equal((await row(fresh)).callback_post_id, "a".repeat(64));
});

test("LinkedIn and unsupported platforms are still rejected", async () => {
  const linkedin = await createPost("LinkedIn");
  const r = await callbackOk(linkedin, "7123456789");
  assert.equal(r.res.status, 400);
  assert.equal(r.data.code, "NOT_INSTAGRAM");
  assert.equal((await row(linkedin)).callback_post_id, null);

  const slash = await callbackOk(linkedin, RESOURCE);
  assert.equal(slash.res.status, 400);
  assert.equal(slash.data.code, "NOT_INSTAGRAM");
  assert.equal((await row(linkedin)).callback_post_id, null);

  const odd = await prisma.publishedPost.create({ data: { brandId: brand.id, platform: "TikTok", postType: "static", caption: "x" } });
  const t = await callbackOk(odd.id, "123");
  assert.equal(t.data.code, "NOT_INSTAGRAM");
  assert.equal((await row(odd.id)).callback_post_id, null);

  assert.equal((await callbackOk("does-not-exist", "123")).res.status, 404);
});

test("callback ID is exposed by the API but cannot be edited through it, and is not in the publish payload", async () => {
  const id = await gbp();
  await callbackOk(id, RESOURCE);
  const res = await detail.GET(new Request("http://x"), params(id));
  assert.equal((await res.json()).callback_post_id, RESOURCE);

  const attempt = await detail.POST(
    new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callback_post_id: "hijack", caption: "edited" }) }),
    params(id),
  );
  assert.equal(attempt.status, 200);
  const after = await row(id);
  assert.equal(after.caption, "edited");
  assert.equal(after.callback_post_id, RESOURCE, "edit route cannot overwrite it");

  const create = await createPost(GBP, { mode: "save_only", extra: { callback_post_id: "from-form" } });
  assert.equal((await row(create)).callback_post_id, null, "create route ignores it");
});

// ═════════════════════════ Detail modal (read-only ID) ═════════════════════════

test("GBP modal shows the saved ID, labelled, as text only", () => {
  const src = readFileSync(new URL("../components/GoogleBusinessProfilePostModal.jsx", import.meta.url), "utf8");
  assert.match(src, /label="Google Business Profile Post ID"/);
  assert.match(src, /post\.callback_post_id && \(/, "rendered only when a value is saved");
  assert.match(src, /testId="gbp-callback-post-id"/);
  // Display only: callback_post_id never appears in editable state, an input, or a request body.
  const uses = src.split("\n").filter((l) => l.includes("callback_post_id"));
  assert.equal(uses.length, 2, `only the guard and the display reference it:\n${uses.join("\n")}`);
  assert.ok(!/<(input|textarea|select)[^>]*callback_post_id/.test(src));
  assert.ok(!/body:[^\n]*callback_post_id/.test(src));
  // No new outgoing webhook trigger for it.
  assert.ok(!/callback_post_id[^\n]*(fetch|webhook)/i.test(src));
});

// ═════════════════════════ Delete webhook ═════════════════════════

test("deleting a delivered GBP post sends the delete event, then removes the row", async () => {
  const id = await gbp("production");
  const delivered = await row(id);
  assert.ok(delivered.productionDeliveryAttemptedAt, "production creation records a delivery attempt");
  assert.equal(prod.requests.length, 1);
  await callbackOk(id, RESOURCE);

  const { res, data } = await removePost(id);
  assert.equal(res.status, 200);
  assert.deepEqual(data, { success: true });
  assert.equal(del.requests.length, 1);
  assert.equal(await row(id), null, "local row removed after n8n confirmed");

  const sentHeaders = del.requests[0].headers;
  assert.equal(sentHeaders["idempotency-key"], `published-post-delete:${id}`);
  assert.equal(sentHeaders["x-event-id"], `published-post-delete:${id}`);
  const body = deleteBodies()[0];
  assert.equal(body.event, "published_post.delete");
  assert.equal(body.action, "delete");
  assert.equal(body.eventId, `published-post-delete:${id}`);
  assert.equal(body.Platform, GBP);
  assert.equal(body.platform, GBP);
  assert.equal(body.postId, id);
  assert.equal(body.post.post_cuid, id, "embedded publish payload carries the internal ID");
  assert.equal(body.post.Platform, GBP);
  assert.equal(body.post["Post Type"], "single_image");
  assert.equal(body.callback_post_id, RESOURCE, "external ID included, untouched");
  assert.equal(body.brandId, brand.id);
  assert.equal(body.postType, "static");
  console.log("CAPTURED GBP DELETE WEBHOOK:\n" + JSON.stringify({ headers: { "Idempotency-Key": sentHeaders["idempotency-key"], "X-Event-Id": sentHeaders["x-event-id"] }, body }, null, 2));
});

test("a delivered GBP post without a stored external ID still deletes, with no callback_post_id key", async () => {
  const id = await gbp("production");
  const { res } = await removePost(id);
  assert.equal(res.status, 200);
  const body = deleteBodies()[0];
  assert.equal(body.postId, id);
  assert.ok(!("callback_post_id" in body), "not required, not invented");
  assert.equal(await row(id), null);
});

test("Save Only posts that were never delivered are deleted locally with no external request", async () => {
  const id = await gbp("save_only");
  assert.equal((await row(id)).productionDeliveryAttemptedAt, null);
  const { res, data } = await removePost(id);
  assert.equal(res.status, 200);
  assert.equal(data.externalDelete, "skipped_never_sent_to_production");
  assert.equal(del.requests.length, 0, "no deletion request for a post that never left");
  assert.equal(prod.requests.length, 0);
  assert.equal(await row(id), null);
});

test("a Save Only GBP post later sent to production uses the delete webhook", async () => {
  const id = await gbp("save_only");
  await prisma.publishedPost.update({ where: { id }, data: { productionDeliveryAttemptedAt: new Date() } });
  const { res } = await removePost(id);
  assert.equal(res.status, 200);
  assert.equal(del.requests.length, 1);
  assert.equal(await row(id), null);
});

test("delete webhook failures keep the GBP post and report the failure", async () => {
  const id = await gbp("production");
  await callbackOk(id, RESOURCE);

  for (const reply of [
    { status: 500, body: "boom" },
    { status: 404, body: "" },
    { status: 200, body: JSON.stringify({ success: false }) },
    { status: 200, body: JSON.stringify({ deleted: false }) },
    { status: 200, body: JSON.stringify({ error: "Google refused" }) },
  ]) {
    del.reply = reply;
    del.requests.length = 0;
    const { res, data } = await removePost(id);
    assert.ok(res.status >= 400, `failure surfaced for ${JSON.stringify(reply)}`);
    assert.match(data.code, /^DELETE_WEBHOOK_/);
    assert.match(data.error, /Google Business Profile/);
    assert.equal(del.requests.length, 1);
    const kept = await row(id);
    assert.ok(kept, "local row survives so the delete can be retried");
    assert.equal(kept.callback_post_id, RESOURCE, "external ID survives too");
  }

  // Retry after the service recovers: same deterministic event ID, so n8n can de-duplicate.
  del.reply = { status: 200, body: "" };
  del.requests.length = 0;
  const retry = await removePost(id);
  assert.equal(retry.res.status, 200);
  assert.equal(deleteBodies()[0].eventId, `published-post-delete:${id}`);
  assert.equal(await row(id), null);
});

test("an unreachable delete webhook keeps the GBP post", async () => {
  const id = await gbp("production");
  const original = process.env.N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL;
  process.env.N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL = "http://127.0.0.1:1/webhook/delete";
  try {
    const { res, data } = await removePost(id);
    assert.equal(res.status, 502);
    assert.equal(data.code, "DELETE_WEBHOOK_NETWORK_ERROR");
    assert.ok(await row(id));
    process.env.N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL = "";
    const none = await removePost(id);
    assert.equal(none.res.status, 500);
    assert.equal(none.data.code, "DELETE_WEBHOOK_NOT_CONFIGURED");
    assert.ok(await row(id));
  } finally {
    process.env.N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL = original;
  }
  assert.equal((await removePost(id)).res.status, 200);
});

test("Instagram and LinkedIn deletion are unchanged, and carry no new field", async () => {
  const ig = await createPost("Instagram", { mode: "production" });
  await callbackOk(ig, "17895695668004550");
  assert.equal((await removePost(ig)).res.status, 200);
  const li = await createPost("LinkedIn", { mode: "production" });
  assert.equal((await removePost(li)).res.status, 200);

  const [igBody, liBody] = deleteBodies();
  assert.equal(igBody.Platform, "Instagram");
  assert.equal(igBody.postId, ig);
  assert.equal(liBody.Platform, "LinkedIn");
  assert.equal(liBody.postId, li);
  assert.ok(!("callback_post_id" in igBody) && !("callback_post_id" in liBody), "payload shape unchanged for existing platforms");

  // Failure policy is unchanged too.
  const ig2 = await createPost("Instagram", { mode: "production" });
  del.reply = { status: 500, body: "" };
  const failed = await removePost(ig2);
  assert.equal(failed.res.status, 502);
  assert.equal(failed.data.code, "DELETE_WEBHOOK_FAILED");
  assert.ok(await row(ig2));
  del.reply = { status: 200, body: "{}" };
  await removePost(ig2);

  // Save Only Instagram never delivered: still local-only.
  del.requests.length = 0;
  const igSave = await createPost("Instagram", { mode: "save_only" });
  const local = await removePost(igSave);
  assert.equal(local.data.externalDelete, "skipped_never_sent_to_production");
  assert.equal(del.requests.length, 0);
});

test("deletion wording never claims a Google post was deleted unless n8n confirmed", () => {
  const src = readFileSync(new URL("../components/GoogleBusinessProfilePostModal.jsx", import.meta.url), "utf8");
  assert.ok(!/n8n is not notified/.test(src), "stale local-only claim removed");
  assert.match(src, /neverSentToProduction/);
  assert.match(src, /No deletion request is sent to n8n/);
  assert.match(src, /only\s+removes the saved post and its image here if n8n confirms/);
  assert.match(src, /Content Studio cannot check Google itself/);
  assert.ok(!/deleted from Google/i.test(src), "no unconditional claim about Google");
  assert.match(src, /n8n confirmed the deletion request/);
});
