// Google Business Profile retention: 21 posts per Brand, GBP only, with
// protection for pending / scheduled / unconfirmed posts and no external calls.
//
// Real: Prisma on a throwaway SQLite database built from prisma/migrations, the
// real create route, real files under a temp dir, and real HTTP listeners that
// stand in for the n8n publish and delete webhooks (they must see nothing from
// retention). Mocked: session/brand access and the SFTP media upload.
import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const tmp = mkdtempSync(path.join(os.tmpdir(), "cs-gbp-ret-"));
const dbFile = path.join(tmp, "test.db");
const sqlite = new Database(dbFile);
for (const name of readdirSync(migrations).sort()) {
  const file = new URL(`${name}/migration.sql`, migrations);
  if (existsSync(file)) sqlite.exec(readFileSync(file, "utf8"));
}
sqlite.close();
process.env.DATABASE_URL = `file:${dbFile}`;
process.chdir(tmp);

function listener() {
  const l = { requests: [] };
  l.server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => { l.requests.push(req.url); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  });
  return l;
}
const publish = listener();
const del = listener();
for (const l of [publish, del]) await new Promise((r) => l.server.listen(0, "127.0.0.1", r));
process.env.N8N_PUBLISHED_POST_WEBHOOK_URL = `http://127.0.0.1:${publish.server.address().port}/webhook/publish`;
process.env.N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL = `http://127.0.0.1:${del.server.address().port}/webhook/delete`;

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
const retention = await import("@/lib/gbp-retention");
const { enforceGbpRetention, selectGbpRetentionDeletions, GBP_RETENTION_LIMIT } = retention;

const GBP = "Google Business Profile";
const TZ = "America/Vancouver";
const brandA = await prisma.brand.create({ data: { name: "A", timezone: TZ } });
const brandB = await prisma.brand.create({ data: { name: "B", timezone: TZ } });

after(async () => {
  await prisma.$disconnect();
  publish.server.close();
  del.server.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await prisma.publishedPost.deleteMany({});
  publish.requests.length = 0;
  del.requests.length = 0;
});

const DAY = 86_400_000;
const NOW = new Date();
let n = 0;
/** One post per call; createdAt strictly increasing so "oldest" is unambiguous. */
function seed(brand, platform, overrides = {}) {
  n += 1;
  return prisma.publishedPost.create({
    data: {
      brandId: brand.id,
      platform,
      postType: "static",
      caption: `post ${n}`,
      createdAt: new Date(NOW.getTime() - (10_000 - n) * 60_000),
      scheduledDate: new Date(NOW.getTime() - 5 * DAY), // past
      callback_post_id: `accounts/1/locations/2/localPosts/${n}`, // n8n-confirmed
      deliveryMode: "production",
      productionDeliveryAttemptedAt: new Date(NOW.getTime() - 5 * DAY),
      ...overrides,
    },
  });
}
const seedMany = async (count, brand, platform, overrides) => {
  const rows = [];
  for (let i = 0; i < count; i++) rows.push(await seed(brand, platform, overrides));
  return rows;
};
const ids = async (brand, platform) => (await prisma.publishedPost.findMany({ where: { brandId: brand.id, platform } })).map((p) => p.id).sort();
const countOf = (brand, platform) => prisma.publishedPost.count({ where: { brandId: brand.id, platform } });
const run = (brand, extra = {}) => enforceGbpRetention(brand.id, { timeZone: TZ, now: NOW, ...extra });
const noExternalCalls = () => {
  assert.equal(publish.requests.length, 0, "no publish webhook call");
  assert.equal(del.requests.length, 0, "no delete webhook call");
};

test("the limit is 21", () => assert.equal(GBP_RETENTION_LIMIT, 21));

test("boundary: 21 posts are kept, the 22nd removes exactly the oldest", async () => {
  const rows = await seedMany(21, brandA, GBP);
  assert.deepEqual((await run(brandA)).deletedIds, []);
  assert.equal(await countOf(brandA, GBP), 21);

  await seed(brandA, GBP);
  const { deletedIds } = await run(brandA);
  assert.deepEqual(deletedIds, [rows[0].id], "only the oldest goes");
  assert.equal(await countOf(brandA, GBP), 21);

  await seedMany(3, brandA, GBP);
  const more = await run(brandA);
  assert.deepEqual(more.deletedIds, [rows[1].id, rows[2].id, rows[3].id], "oldest first");
  assert.equal(await countOf(brandA, GBP), 21);
  noExternalCalls();
});

test("retained posts keep their external callback IDs untouched", async () => {
  await seedMany(24, brandA, GBP);
  await run(brandA);
  const kept = await prisma.publishedPost.findMany({ where: { brandId: brandA.id, platform: GBP }, orderBy: { createdAt: "asc" } });
  assert.equal(kept.length, 21);
  for (const p of kept) assert.match(p.callback_post_id, /^accounts\/1\/locations\/2\/localPosts\/\d+$/);
  assert.equal(new Set(kept.map((p) => p.callback_post_id)).size, 21);
});

test("each brand has its own independent limit of 21", async () => {
  const a = await seedMany(23, brandA, GBP);
  const b = await seedMany(21, brandB, GBP);
  const bBefore = await ids(brandB, GBP);

  const first = await run(brandA);
  assert.deepEqual(first.deletedIds, [a[0].id, a[1].id]);
  assert.equal(await countOf(brandA, GBP), 21);
  assert.deepEqual(await ids(brandB, GBP), bBefore, "other brand untouched");

  // 21 + 21 across brands is allowed: the limit is not shared.
  assert.equal((await run(brandB)).deletedIds.length, 0);
  assert.equal(await countOf(brandB, GBP), 21);

  // And a brand over its limit is trimmed on its own count, not the combined 42+.
  await seed(brandB, GBP);
  const second = await run(brandB);
  assert.deepEqual(second.deletedIds, [b[0].id]);
  assert.equal(await countOf(brandA, GBP), 21);
  noExternalCalls();
});

test("platforms are isolated: GBP never counts or removes Instagram / LinkedIn posts", async () => {
  const ig = await seedMany(30, brandA, "Instagram");
  const li = await seedMany(30, brandA, "LinkedIn");
  // Instagram / LinkedIn rows look maximally removable: old, confirmed, past.
  const gbpRows = await seedMany(21, brandA, GBP);
  const igBefore = await ids(brandA, "Instagram");
  const liBefore = await ids(brandA, "LinkedIn");

  assert.deepEqual((await run(brandA)).deletedIds, [], "51 foreign posts do not push GBP over its limit");
  assert.equal(await countOf(brandA, GBP), 21);

  await seed(brandA, GBP);
  const { deletedIds } = await run(brandA);
  assert.deepEqual(deletedIds, [gbpRows[0].id]);
  assert.deepEqual(await ids(brandA, "Instagram"), igBefore);
  assert.deepEqual(await ids(brandA, "LinkedIn"), liBefore);
  assert.equal(ig.length + li.length, 60);
  noExternalCalls();
});

test("pending, scheduled, unconfirmed and Save Only posts are protected", async () => {
  const future = new Date(NOW.getTime() + 3 * DAY);
  const protectedRows = [
    await seed(brandA, GBP, { callback_post_id: null }),                                    // delivery never confirmed
    await seed(brandA, GBP, { scheduledDate: future }),                                     // confirmed id but scheduled ahead
    await seed(brandA, GBP, { scheduledDate: future, callback_post_id: null }),             // pending
    await seed(brandA, GBP, { deliveryMode: "save_only", productionDeliveryAttemptedAt: null, callback_post_id: null }),
    await seed(brandA, GBP, { deliveryMode: "trial", productionDeliveryAttemptedAt: null, callback_post_id: null }),
    await seed(brandA, GBP, { status: "published", callback_post_id: null }),               // manual label is not proof
  ];
  // These are the OLDEST rows, so a plain "oldest first" rule would remove them.
  const rest = await seedMany(20, brandA, GBP); // total 26 → excess 5
  const { deletedIds } = await run(brandA);
  assert.equal(deletedIds.length, 5, "the 5 excess are covered by removable posts");
  for (const p of protectedRows) assert.ok(!deletedIds.includes(p.id), `protected ${p.id}`);
  assert.deepEqual(deletedIds, rest.slice(0, 5).map((p) => p.id));
  for (const p of protectedRows) assert.ok(await prisma.publishedPost.findUnique({ where: { id: p.id } }));
  noExternalCalls();
});

test("with nothing eligible, nothing is removed and the brand stays over the limit", async () => {
  const future = new Date(NOW.getTime() + 2 * DAY);
  await seedMany(12, brandA, GBP, { callback_post_id: null });
  await seedMany(12, brandA, GBP, { scheduledDate: future });
  const before = await ids(brandA, GBP);
  const result = await run(brandA);
  assert.deepEqual(result.deletedIds, []);
  assert.deepEqual(await ids(brandA, GBP), before);
  assert.equal(await countOf(brandA, GBP), 24);

  const sel = selectGbpRetentionDeletions(await prisma.publishedPost.findMany({ where: { brandId: brandA.id } }), { now: NOW, timeZone: TZ });
  assert.deepEqual(sel, { deleteIds: [], excess: 3, protectedCount: 24 });
  noExternalCalls();
});

test("when only some are eligible, only those are removed (never more than the excess)", async () => {
  await seedMany(21, brandA, GBP, { callback_post_id: null });
  const eligible = await seed(brandA, GBP);
  await seed(brandA, GBP, { callback_post_id: null });
  await seed(brandA, GBP, { callback_post_id: null }); // total 24, excess 3, one removable
  const { deletedIds } = await run(brandA);
  assert.deepEqual(deletedIds, [eligible.id]);
  assert.equal(await countOf(brandA, GBP), 23);
});

test("the post that triggered cleanup is exempt even when it is removable", async () => {
  await seedMany(21, brandA, GBP, { callback_post_id: null });
  const current = await seed(brandA, GBP); // confirmed + past: removable, and the only one
  const { deletedIds } = await run(brandA, { protectIds: [current.id] });
  assert.deepEqual(deletedIds, []);
  assert.ok(await prisma.publishedPost.findUnique({ where: { id: current.id } }));
});

test("a row that changed after it was selected is not removed (re-checked in the delete)", async () => {
  const rows = await seedMany(22, brandA, GBP);
  const racing = new Proxy(prisma, {
    get(target, prop) {
      if (prop !== "publishedPost") return target[prop];
      return new Proxy(target.publishedPost, {
        get(model, method) {
          if (method !== "findMany") return model[method].bind(model);
          return async (args) => {
            const found = await model.findMany(args);
            // Between the read and the delete, n8n's confirmation is cleared and the post moves to Instagram.
            await model.update({ where: { id: rows[0].id }, data: { callback_post_id: null } });
            return found;
          };
        },
      });
    },
  });
  const { deletedIds } = await enforceGbpRetention(brandA.id, { timeZone: TZ, now: NOW, prisma: racing });
  assert.deepEqual(deletedIds, []);
  assert.ok(await prisma.publishedPost.findUnique({ where: { id: rows[0].id } }));
});

test("removal deletes the row (media cascades) and the local upload folder only", async () => {
  const rows = await seedMany(22, brandA, GBP);
  const dir = (id) => path.join(tmp, "public", "uploads", brandA.id, "published-posts", id);
  for (const r of rows) {
    mkdirSync(dir(r.id), { recursive: true });
    writeFileSync(path.join(dir(r.id), "1.jpg"), "x");
  }
  await prisma.publishedPostMedia.create({ data: { publishedPostId: rows[0].id, url: "/x", mediaType: "IMAGE", order: 1 } });
  await run(brandA);
  // The shared helper unlinks files; it leaves the (now empty) folder, as for every other delete path.
  assert.deepEqual(existsSync(dir(rows[0].id)) ? readdirSync(dir(rows[0].id)) : [], [], "removed post's files are gone");
  assert.equal(await prisma.publishedPostMedia.count({ where: { publishedPostId: rows[0].id } }), 0, "media rows cascade");
  assert.deepEqual(readdirSync(dir(rows[1].id)), ["1.jpg"], "retained post's files are untouched");
  noExternalCalls();
});

test("a failing file cleanup or database error never throws or removes more", async () => {
  await seedMany(23, brandA, GBP);
  const { deletedIds } = await run(brandA, { deleteFiles: async () => { throw new Error("disk"); } });
  assert.equal(deletedIds.length, 2, "both excess rows are removed even though file cleanup throws for each");
  const broken = { brand: { findUnique: async () => { throw new Error("db"); } }, publishedPost: { findMany: async () => { throw new Error("db"); } } };
  assert.deepEqual(await enforceGbpRetention(brandA.id, { prisma: broken }), { deletedIds: [] });
  assert.deepEqual(await enforceGbpRetention(undefined), { deletedIds: [] });
});

test("the module never reaches an n8n webhook (source check)", () => {
  const src = readFileSync(new URL("../lib/gbp-retention.js", import.meta.url), "utf8");
  assert.ok(!/delete-webhook|sendPublishedPostDeleteToN8n|published-post-webhook|fetch\(/.test(src.replace(/\/\/.*$/gm, "")));
});

// ── Through the real create route ────────────────────────────────────────────
let jpegBuf;
async function createGbpViaRoute(brand, { mode = "save_only", scheduledDate } = {}) {
  jpegBuf ??= await sharp({ create: { width: 1920, height: 1080, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();
  const fd = new FormData();
  fd.append("files", new File([jpegBuf], "p.jpg", { type: "image/jpeg" }));
  fd.append("platform", GBP);
  fd.append("postType", "static");
  fd.append("caption", "via route");
  fd.append("publishingMode", mode);
  if (scheduledDate) fd.append("scheduledDate", scheduledDate);
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), { params: Promise.resolve({ id: brand.id }) });
  return { res, data: await res.json() };
}

test("creating the 22nd GBP post through the route trims only confirmed old GBP posts, with no webhook", async () => {
  const rows = await seedMany(21, brandA, GBP);
  const igRows = await seedMany(21, brandA, "Instagram");
  const igBefore = await ids(brandA, "Instagram");
  const { res, data } = await createGbpViaRoute(brandA, { mode: "save_only" });
  assert.equal(res.status, 201, JSON.stringify(data));
  assert.deepEqual(data.gbpRetention.deletedIds, [rows[0].id]);
  assert.ok(await prisma.publishedPost.findUnique({ where: { id: data.post.id } }), "the new post is kept");
  assert.equal(await countOf(brandA, GBP), 21);
  assert.deepEqual(await ids(brandA, "Instagram"), igBefore, "Instagram rows untouched by GBP retention");
  assert.equal(igRows.length, 21);
  noExternalCalls();
});

test("production-mode creation also applies retention, and still sends only the publish request", async () => {
  await seedMany(21, brandB, GBP);
  const { res, data } = await createGbpViaRoute(brandB, { mode: "production" });
  assert.equal(res.status, 201, JSON.stringify(data));
  assert.equal(data.gbpRetention.deletedIds.length, 1);
  assert.equal(publish.requests.length, 1, "exactly the normal publish of the new post");
  assert.equal(del.requests.length, 0, "retention sent no delete webhook");
  assert.equal(await countOf(brandB, GBP), 21);
});

test("creating a GBP post never trims Instagram, even with more than 21 Instagram posts (rows, media, files)", async () => {
  const ig = await seedMany(30, brandA, "Instagram");
  const li = await seedMany(8, brandA, "LinkedIn");
  const dir = (id) => path.join(tmp, "public", "uploads", brandA.id, "published-posts", id);
  for (const r of ig) {
    mkdirSync(dir(r.id), { recursive: true });
    writeFileSync(path.join(dir(r.id), "1.jpg"), "x");
    await prisma.publishedPostMedia.create({ data: { publishedPostId: r.id, url: `/uploads/${r.id}/1.jpg`, mediaType: "IMAGE", order: 1 } });
  }
  const igBefore = await ids(brandA, "Instagram");
  const liBefore = await ids(brandA, "LinkedIn");

  for (const mode of ["save_only", "production", "save_only"]) {
    const { res, data } = await createGbpViaRoute(brandA, { mode });
    assert.equal(res.status, 201, JSON.stringify(data));
  }

  assert.deepEqual(await ids(brandA, "Instagram"), igBefore, "all 30 Instagram rows survive");
  assert.deepEqual(await ids(brandA, "LinkedIn"), liBefore);
  assert.equal(await prisma.publishedPostMedia.count({ where: { publishedPostId: { in: ig.map((r) => r.id) } } }), 30, "Instagram media rows survive");
  for (const r of ig) assert.deepEqual(readdirSync(dir(r.id)), ["1.jpg"], "Instagram files survive");
  assert.equal(del.requests.length, 0);
});

test("below the limit and with unconfirmed posts, creation removes nothing", async () => {
  await seedMany(21, brandA, GBP, { callback_post_id: null });
  const { res, data } = await createGbpViaRoute(brandA);
  assert.equal(res.status, 201);
  assert.deepEqual(data.gbpRetention.deletedIds, []);
  assert.equal(await countOf(brandA, GBP), 22, "kept over the limit rather than delete unconfirmed posts");
  noExternalCalls();
});

test("Instagram creation still applies Instagram's own limit and returns no GBP field", async () => {
  await seedMany(21, brandA, "Instagram");
  const gbpRows = await seedMany(25, brandA, GBP);
  const fd = new FormData();
  fd.append("files", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
  fd.append("platform", "Instagram");
  fd.append("postType", "static");
  fd.append("caption", "ig");
  fd.append("publishingMode", "save_only");
  const res = await create.POST(new Request("http://x", { method: "POST", body: fd }), { params: Promise.resolve({ id: brandA.id }) });
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  assert.ok(!("gbpRetention" in data));
  assert.equal(await countOf(brandA, "Instagram"), 21, "existing Instagram cleanup unchanged");
  assert.equal(await countOf(brandA, GBP), gbpRows.length, "and it does not touch GBP posts");
  noExternalCalls();
});
