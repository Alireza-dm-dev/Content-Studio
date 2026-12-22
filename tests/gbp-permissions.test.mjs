// Google Business Profile routes enforce the same brand permissions as every other
// published-post route. The REAL lib/brand-access runs against a throwaway SQLite
// database; only the session lookup (getCurrentUser) is stubbed.
import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";

const migrations = new URL("../prisma/migrations/", import.meta.url);
const tmp = mkdtempSync(path.join(os.tmpdir(), "cs-gbp-perm-"));
const dbFile = path.join(tmp, "test.db");
const sqlite = new Database(dbFile);
for (const name of readdirSync(migrations).sort()) {
  const file = new URL(`${name}/migration.sql`, migrations);
  if (existsSync(file)) sqlite.exec(readFileSync(file, "utf8"));
}
sqlite.close();
process.env.DATABASE_URL = `file:${dbFile}`;
process.chdir(tmp);

let session = null;
mock.module("@/lib/auth", { exports: { getCurrentUser: async () => session, SESSION_COOKIE_NAME: "content_studio_session" } });
mock.module("@/lib/published-post-remote-media", {
  exports: {
    uploadPublishedPostMedia: async () => ({ success: false, error: "no media server in tests", detailCode: "TEST" }),
    isCanonicalMediaUrl: () => false,
    getEnvConfig: () => ({}),
  },
});

const { prisma } = await import("@/lib/prisma");
const list = await import("../app/api/brands/[id]/published-posts/route.js");
const one = await import("../app/api/brands/[id]/published-posts/[postId]/route.js");

const GBP = "Google Business Profile";
const mk = (id, role) => prisma.user.create({ data: { id, email: `${id}@example.test`, name: id, passwordHash: "x", role, isActive: true } });
const admin = await mk("admin", "admin");
const member = await mk("member", "user");
const outsider = await mk("outsider", "user");
const brandA = await prisma.brand.create({ data: { name: "A" } });
const brandB = await prisma.brand.create({ data: { name: "B" } });
await prisma.brandMembership.create({ data: { userId: member.id, brandId: brandA.id } });

after(async () => { await prisma.$disconnect(); rmSync(tmp, { recursive: true, force: true }); });

const params = (brandId, postId) => ({ params: Promise.resolve({ id: brandId, postId }) });
const buf = await sharp({ create: { width: 1920, height: 1080, channels: 3, background: "#123456" } }).jpeg().toBuffer();
function form() {
  const fd = new FormData();
  fd.append("files", new File([buf], "p.jpg", { type: "image/jpeg" }));
  fd.append("platform", GBP);
  fd.append("postType", "static");
  fd.append("caption", "perm test");
  fd.append("publishingMode", "save_only");
  return fd;
}
const createAs = (user, brand) => { session = user; return list.POST(new Request("http://x", { method: "POST", body: form() }), params(brand.id)); };
const listAs = (user, brand) => { session = user; return list.GET(new Request("http://x/api?platform=Google%20Business%20Profile"), params(brand.id)); };
const getAs = (user, brand, id) => { session = user; return one.GET(new Request("http://x"), params(brand.id, id)); };
const editAs = (user, brand, id) => { session = user; return one.POST(new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ caption: "changed" }) }), params(brand.id, id)); };
const deleteAs = (user, brand, id) => { session = user; return one.DELETE(new Request("http://x", { method: "DELETE" }), params(brand.id, id)); };

test("signed-out requests are refused on every GBP route and write nothing", async () => {
  assert.equal((await createAs(null, brandA)).status, 401);
  assert.equal((await listAs(null, brandA)).status, 401);
  assert.equal(await prisma.publishedPost.count(), 0);
});

test("a user without membership is refused (403) and cannot create, read, edit or delete", async () => {
  const mine = await (await createAs(member, brandA)).json();
  const id = mine.post.id;
  assert.equal((await createAs(outsider, brandA)).status, 403);
  assert.equal((await listAs(outsider, brandA)).status, 403);
  assert.equal((await getAs(outsider, brandA, id)).status, 403);
  assert.equal((await editAs(outsider, brandA, id)).status, 403);
  assert.equal((await deleteAs(outsider, brandA, id)).status, 403);
  const row = await prisma.publishedPost.findUnique({ where: { id } });
  assert.equal(row.caption, "perm test", "unchanged");
});

test("a member can manage GBP posts of their own brand only", async () => {
  const created = await createAs(member, brandA);
  assert.equal(created.status, 201);
  const id = (await created.json()).post.id;
  assert.equal((await listAs(member, brandA)).status, 200);
  assert.equal((await editAs(member, brandA, id)).status, 200);

  assert.equal((await createAs(member, brandB)).status, 403, "no membership in brand B");
  assert.equal((await listAs(member, brandB)).status, 403);

  assert.equal((await deleteAs(member, brandA, id)).status, 200, "never-delivered Save Only post: local delete");
  assert.equal(await prisma.publishedPost.findUnique({ where: { id } }), null);
});

test("a GBP post is never reachable through another brand's URL", async () => {
  const id = (await (await createAs(admin, brandB)).json()).post.id;
  assert.equal((await getAs(admin, brandA, id)).status, 404);
  assert.equal((await editAs(admin, brandA, id)).status, 404);
  assert.equal((await deleteAs(admin, brandA, id)).status, 404);
  assert.ok(await prisma.publishedPost.findUnique({ where: { id } }), "still there");
  // A member of A, with no membership in B, cannot see B's post by guessing the id either.
  assert.equal((await getAs(member, brandB, id)).status, 403);
  const listA = await (await listAs(admin, brandA)).json();
  assert.ok(!listA.some((p) => p.id === id), "brand A's GBP grid never contains brand B's post");
});

test("admins can manage GBP posts in any brand", async () => {
  const res = await createAs(admin, brandA);
  assert.equal(res.status, 201);
  const id = (await res.json()).post.id;
  assert.equal((await deleteAs(admin, brandA, id)).status, 200);
});
