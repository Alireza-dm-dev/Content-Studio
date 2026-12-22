// Google Business Profile image validation: the pure aspect-ratio rule and the
// server-side file check (real sharp-decoded images, no database or network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import {
  GBP_ALLOWED_RATIOS,
  GBP_RATIO_TOLERANCE,
  checkGbpAspectRatio,
  getEffectiveDimensions,
  gbpRatioErrorMessage,
} from "@/lib/gbp-aspect-ratio";
import { validateGbpImageFile, validateGbpImageUpload } from "@/lib/gbp-image-validation";

const MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function make(width, height, { format = "jpeg", orientation } = {}) {
  let img = sharp({ create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } } });
  img = img[format]();
  if (orientation) img = img.withMetadata({ orientation });
  return img.toBuffer();
}
const file = (buf, name = "photo.jpg", type = "image/jpeg") => new File([buf], name, { type });
async function image(width, height, opts = {}) {
  const format = opts.format || "jpeg";
  return file(await make(width, height, opts), `photo.${format === "jpeg" ? "jpg" : format}`, MIME[format]);
}
const ok = async (f) => {
  const r = await validateGbpImageUpload([f]);
  assert.equal(r.ok, true, r.error);
  return r.image;
};
const bad = async (files, code) => {
  const r = await validateGbpImageUpload(files);
  assert.equal(r.ok, false, "expected rejection");
  assert.equal(r.code, code, r.error);
  assert.equal(r.status, 400);
  return r;
};

// ── Pure ratio rule ──────────────────────────────────────────────────────────

test("constants: 16:9 and 4:3 with 1% tolerance", () => {
  assert.deepEqual(GBP_ALLOWED_RATIOS.map((r) => r.label), ["16:9", "4:3"]);
  assert.equal(GBP_RATIO_TOLERANCE, 0.01);
});

test("ratio rule: exact ratios", () => {
  assert.equal(checkGbpAspectRatio(1920, 1080).label, "16:9");
  assert.equal(checkGbpAspectRatio(1280, 720).label, "16:9");
  assert.equal(checkGbpAspectRatio(1200, 900).label, "4:3");
  assert.equal(checkGbpAspectRatio(1600, 1200).label, "4:3");
  assert.equal(checkGbpAspectRatio(1920, 1080).deviation, 0);
});

test("ratio rule: relative tolerance of 1% around each ratio", () => {
  assert.equal(checkGbpAspectRatio(1795, 1000).ok, true); // 16:9 +0.97%
  assert.equal(checkGbpAspectRatio(1796, 1000).ok, false); // 16:9 +1.03%
  assert.equal(checkGbpAspectRatio(1760, 1000).ok, true); // 16:9 -0.99%
  assert.equal(checkGbpAspectRatio(1759, 1000).ok, false); // 16:9 -1.05%
  assert.equal(checkGbpAspectRatio(1346, 1000).ok, true); // 4:3 +0.95%
  assert.equal(checkGbpAspectRatio(1347, 1000).ok, false); // 4:3 +1.02%
  assert.equal(checkGbpAspectRatio(1320, 1000).ok, true); // 4:3 -1.0%
  assert.equal(checkGbpAspectRatio(1319, 1000).ok, false);
});

test("ratio rule: rejected shapes carry the documented message", () => {
  for (const [w, h] of [[1080, 1080], [1080, 1350], [1080, 1920], [1920, 800], [1500, 1000], [1000, 1333]]) {
    const r = checkGbpAspectRatio(w, h);
    assert.equal(r.ok, false, `${w}x${h}`);
    assert.equal(r.code, "UNSUPPORTED_ASPECT_RATIO");
  }
  assert.equal(
    checkGbpAspectRatio(1080, 1080).error,
    "Google Business Profile requires a 16:9 or 4:3 image. Your image is 1080 × 1080.",
  );
  assert.equal(gbpRatioErrorMessage(1920, 800), "Google Business Profile requires a 16:9 or 4:3 image. Your image is 1920 × 800.");
});

test("ratio rule: missing or invalid dimensions are INVALID_DIMENSIONS", () => {
  for (const [w, h] of [[0, 1080], [1920, 0], [-1920, 1080], [1920, -1080], [NaN, 1080], [1920, Infinity],
    [undefined, 1080], [1920, null], ["1920", "1080"], [{}, []]]) {
    const r = checkGbpAspectRatio(w, h);
    assert.equal(r.ok, false, `${w}x${h}`);
    assert.equal(r.code, "INVALID_DIMENSIONS");
  }
});

test("effective dimensions: orientations 5-8 swap, others do not", () => {
  for (const o of [5, 6, 7, 8]) assert.deepEqual(getEffectiveDimensions(1080, 1920, o), { width: 1920, height: 1080 });
  for (const o of [undefined, null, 0, 1, 2, 3, 4, 9, "x", NaN]) {
    assert.deepEqual(getEffectiveDimensions(1920, 1080, o), { width: 1920, height: 1080 });
  }
});

test("the ratio module is browser-safe: no imports at all", () => {
  const src = readFileSync(new URL("../lib/gbp-aspect-ratio.js", import.meta.url), "utf8");
  assert.equal(/^\s*import\s/m.test(src), false);
  assert.equal(/require\(|from\s+["']/.test(src), false);
});

// ── Accepted images ──────────────────────────────────────────────────────────

test("accepts 1920x1080, 1280x720, 1200x900 and 1600x1200", async () => {
  for (const [w, h, label] of [[1920, 1080, "16:9"], [1280, 720, "16:9"], [1200, 900, "4:3"], [1600, 1200, "4:3"]]) {
    const img = await ok(await image(w, h));
    assert.equal(img.ratioLabel, label);
    assert.equal(img.width, w);
    assert.equal(img.height, h);
    assert.equal(img.mimeType, "image/jpeg");
  }
});

test("accepts images within the 1% tolerance", async () => {
  for (const [w, h] of [[1920, 1072], [1920, 1070], [1200, 908], [1200, 892], [1000, 563]]) {
    await ok(await image(w, h));
  }
});

test("accepts PNG and WebP", async () => {
  assert.equal((await ok(await image(1600, 900, { format: "png" }))).mimeType, "image/png");
  assert.equal((await ok(await image(1600, 900, { format: "webp" }))).mimeType, "image/webp");
});

test("a valid image is not modified by validation", async () => {
  const buf = await make(1920, 1080);
  const before = Buffer.from(buf);
  const f = file(buf);
  await ok(f);
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), before);
});

// ── Rejected images ──────────────────────────────────────────────────────────

test("rejects square, portrait and other landscape ratios with the dimensions in the message", async () => {
  for (const [w, h] of [[1080, 1080], [1080, 1350], [1080, 1920], [1920, 800]]) {
    const r = await bad([await image(w, h)], "UNSUPPORTED_ASPECT_RATIO");
    assert.equal(r.error, `Google Business Profile requires a 16:9 or 4:3 image. Your image is ${w} × ${h}.`);
  }
});

test("rejects images outside the 1% tolerance", async () => {
  for (const [w, h] of [[1920, 1060], [1920, 1100], [1200, 890], [1200, 920], [1500, 1000]]) {
    await bad([await image(w, h)], "UNSUPPORTED_ASPECT_RATIO");
  }
});

test("rejects invalid image content, whatever the name or MIME type says", async () => {
  await bad([file(Buffer.from("this is not an image"), "photo.jpg", "image/jpeg")], "INVALID_IMAGE");
  await bad([file(Buffer.from("%PDF-1.4 fake"), "photo.png", "image/png")], "INVALID_IMAGE");
  const good = await make(1920, 1080);
  await bad([file(good.subarray(0, Math.floor(good.length / 2)), "cut.jpg", "image/jpeg")], "INVALID_IMAGE");
  await bad([file(Buffer.alloc(0), "empty.jpg", "image/jpeg")], "EMPTY_FILE");
});

test("rejects a declared type that disagrees with the real content", async () => {
  await bad([file(await make(1920, 1080, { format: "png" }), "photo.jpg", "image/jpeg")], "FORMAT_MISMATCH");
});

test("rejects videos, PDFs, documents and unsupported types", async () => {
  const bytes = Buffer.from("not read");
  for (const [name, type] of [
    ["clip.mp4", "video/mp4"], ["clip.mov", "video/quicktime"], ["doc.pdf", "application/pdf"],
    ["doc.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["notes.txt", "text/plain"], ["art.svg", "image/svg+xml"], ["x.bin", ""], ["y.bin", "application/octet-stream"],
  ]) {
    await bad([file(bytes, name, type)], "NOT_AN_IMAGE");
  }
});

test("rejects multiple images, even when each is valid, and no file at all", async () => {
  const a = await image(1920, 1080);
  const b = await image(1200, 900);
  await bad([a, b], "MULTIPLE_FILES");
  await bad([a, a, a], "MULTIPLE_FILES");
  await bad([a, file(Buffer.from("x"), "clip.mp4", "video/mp4")], "MULTIPLE_FILES");
  await bad([], "NO_FILE");
  await bad(undefined, "NO_FILE");
  await bad(["a string"], "NO_FILE");
});

test("rejects files over the 100 MB upload limit with status 413", async () => {
  const big = { type: "image/jpeg", name: "big.jpg", size: 100 * 1024 * 1024 + 1, arrayBuffer: async () => { throw new Error("must not be read"); } };
  const r = await validateGbpImageFile(big);
  assert.equal(r.ok, false);
  assert.equal(r.code, "FILE_TOO_LARGE");
  assert.equal(r.status, 413);
});

// ── EXIF orientation ─────────────────────────────────────────────────────────

test("EXIF: a portrait-stored image rotated by orientation 6 is accepted as landscape", async () => {
  const img = await ok(await image(1080, 1920, { orientation: 6 })); // displays as 1920x1080
  assert.equal(img.width, 1920);
  assert.equal(img.height, 1080);
  assert.equal(img.storedWidth, 1080);
  assert.equal(img.storedHeight, 1920);
  assert.equal(img.orientation, 6);
  assert.equal(img.ratioLabel, "16:9");
  await ok(await image(900, 1200, { orientation: 8 })); // 4:3 once rotated
});

test("EXIF: a landscape-stored image rotated to portrait is rejected with the rotated size", async () => {
  const r = await bad([await image(1920, 1080, { orientation: 6 })], "UNSUPPORTED_ASPECT_RATIO");
  assert.equal(r.error, "Google Business Profile requires a 16:9 or 4:3 image. Your image is 1080 × 1920.");
  await bad([await image(1200, 900, { orientation: 5 })], "UNSUPPORTED_ASPECT_RATIO");
});

test("EXIF: orientations that do not rotate a quarter turn keep the stored size", async () => {
  for (const o of [1, 2, 3, 4]) await ok(await image(1920, 1080, { orientation: o }));
});

// ── Missing or invalid dimensions (injected inspector) ───────────────────────

test("missing or invalid dimensions are rejected", async () => {
  const f = file(Buffer.from("bytes"), "p.jpg", "image/jpeg");
  const run = (info) => validateGbpImageFile(f, { inspectFn: async () => info });
  for (const info of [
    { format: "jpeg" },
    { format: "jpeg", width: 1920 },
    { format: "jpeg", width: 0, height: 1080 },
    { format: "jpeg", width: -5, height: 3 },
    { format: "jpeg", width: NaN, height: 1080 },
    { format: "jpeg", width: "1920", height: "1080" },
  ]) {
    const r = await run(info);
    assert.equal(r.ok, false, JSON.stringify(info));
    assert.equal(r.code, "INVALID_DIMENSIONS");
  }
  for (const info of [null, undefined, "x"]) {
    assert.equal((await run(info)).code, "INVALID_IMAGE");
  }
  const thrown = await validateGbpImageFile(f, { inspectFn: async () => { throw new Error("boom"); } });
  assert.equal(thrown.code, "INVALID_IMAGE");
});

test("unsupported real formats from the inspector are rejected (e.g. HEIC, TIFF)", async () => {
  const f = file(Buffer.from("bytes"), "p.jpg", "image/jpeg");
  const heic = await validateGbpImageFile(f, { inspectFn: async () => ({ format: "heif", compression: "hevc", width: 1920, height: 1080 }) });
  assert.equal(heic.code, "UNSUPPORTED_FORMAT");
  const tiff = await validateGbpImageFile(f, { inspectFn: async () => ({ format: "tiff", width: 1920, height: 1080 }) });
  assert.equal(tiff.code, "UNSUPPORTED_FORMAT");
});
