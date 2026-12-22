// Browser-side GBP helpers (pure parts) and the shared platform constant.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GBP_ACCEPT,
  GBP_ONE_IMAGE_MESSAGE,
  GBP_TYPE_MESSAGE,
  classifyGbpFiles,
  judgeGbpDimensions,
} from "@/lib/gbp-client-image";
import { GBP_PLATFORM as CLIENT_PLATFORM } from "@/lib/gbp-constants";
import { GBP_PLATFORM as SERVER_PLATFORM } from "@/lib/published-post-utils";

const f = (name, type, size = 10) => ({ name, type, size });

test("the client and server share one platform constant", () => {
  assert.equal(CLIENT_PLATFORM, "Google Business Profile");
  assert.equal(SERVER_PLATFORM, CLIENT_PLATFORM);
});

test("the picker offers JPEG, PNG and WebP", () => {
  assert.deepEqual(GBP_ACCEPT.split(","), ["image/jpeg", "image/png", "image/webp"]);
});

test("classify: one valid image is accepted", () => {
  for (const type of ["image/jpeg", "image/png", "image/webp", "IMAGE/JPEG"]) {
    const file = f("a", type);
    assert.deepEqual(classifyGbpFiles([file]), { file });
  }
});

test("classify: nothing picked is a no-op", () => {
  assert.deepEqual(classifyGbpFiles([]), { empty: true });
  assert.deepEqual(classifyGbpFiles(undefined), { empty: true });
});

test("classify: several files are refused, valid or not", () => {
  assert.equal(classifyGbpFiles([f("a", "image/jpeg"), f("b", "image/png")]).error, GBP_ONE_IMAGE_MESSAGE);
  assert.equal(classifyGbpFiles([f("a", "image/jpeg"), f("b", "video/mp4")]).error, GBP_ONE_IMAGE_MESSAGE);
});

test("classify: videos, documents, SVG, GIF and unknown types are refused", () => {
  for (const type of ["video/mp4", "application/pdf", "image/svg+xml", "image/gif", "image/avif", "text/plain", ""]) {
    assert.equal(classifyGbpFiles([f("x", type)]).error, GBP_TYPE_MESSAGE, type);
  }
});

test("classify: empty and oversized files are refused", () => {
  assert.match(classifyGbpFiles([f("a", "image/jpeg", 0)]).error, /empty/);
  assert.match(classifyGbpFiles([f("a", "image/jpeg", 100 * 1024 * 1024 + 1)]).error, /100 MB/);
  assert.ok(classifyGbpFiles([f("a", "image/jpeg", 100 * 1024 * 1024)]).file);
});

test("dimension verdicts come from the shared ratio rule", () => {
  assert.deepEqual(judgeGbpDimensions(1920, 1080), { ok: true, width: 1920, height: 1080, label: "16:9" });
  assert.equal(judgeGbpDimensions(1200, 900).label, "4:3");
  const square = judgeGbpDimensions(1080, 1080);
  assert.equal(square.ok, false);
  assert.equal(square.error, "Google Business Profile requires a 16:9 or 4:3 image. Your image is 1080 × 1080.");
  assert.equal(judgeGbpDimensions(1080, 1920).ok, false);
  assert.equal(judgeGbpDimensions(1920, 800).ok, false);
  assert.equal(judgeGbpDimensions(0, 0).ok, false);
});

test("the client module imports nothing server-side", () => {
  const src = readFileSync(new URL("../lib/gbp-client-image.js", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import .* from "(.*)";/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["@/lib/gbp-aspect-ratio"]);
});
