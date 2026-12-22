// Server-side validation of a Google Business Profile post image.
// Server-only (uses sharp). ⚠ Do not import from client components; browser code
// should use lib/gbp-aspect-ratio.js, which holds the same ratio rule.
//
// A GBP post takes exactly ONE image, landscape 16:9 or 4:3 (±1%). Nothing is
// trusted on its own:
//   - the declared MIME type must be a supported image type (the same set and
//     the same size limit as every other published-post upload);
//   - the file is then decoded in full with sharp, so corrupt or truncated data
//     is refused and the REAL format and pixel size come from the content;
//   - the real format must agree with the declared MIME type;
//   - the EXIF orientation is applied to the dimensions before the ratio check.
// The image is never cropped, resized or otherwise modified.
//
// Result: { ok: true, image } or { ok: false, code, error, status }. `status` is
// the HTTP status a route should answer with (400, or 413 for oversize files).

import { IMAGE_TYPES, MAX_FILE_SIZE, getMediaTypeFromMime } from "@/lib/published-post-utils";
import { checkGbpAspectRatio, getEffectiveDimensions } from "@/lib/gbp-aspect-ratio";

// Header-declared pixel budget: refuses decompression bombs before decoding.
const MAX_INPUT_PIXELS = 100_000_000;

// sharp's format name -> the MIME type that must have been declared.
const MIME_BY_SHARP_FORMAT = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heif: "image/avif", // AVIF only; HEIC is checked via `compression` below
};

const fail = (code, error, status = 400) => ({ ok: false, code, error, status });

export const GBP_NOT_AN_IMAGE_MESSAGE =
  "Google Business Profile posts accept a single image. Videos, PDFs and documents are not supported.";

/** Default inspector: full decode with sharp. Throws on corrupt or oversize data. */
async function inspectWithSharp(bytes) {
  const { default: sharp } = await import("sharp");
  const options = { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error", sequentialRead: true };
  const meta = await sharp(bytes, options).metadata();
  await sharp(bytes, options).stats(); // reads every pixel: truncated/corrupt files throw
  return {
    format: meta.format,
    compression: meta.compression,
    width: meta.width,
    height: meta.height,
    orientation: meta.orientation,
    pages: meta.pages ?? 1,
  };
}

/**
 * Validates one uploaded file (a File/Blob-like with `type`, `size`, and
 * `arrayBuffer()`). Prefer validateGbpImageUpload for the full file list.
 * `inspectFn` exists for tests; it defaults to sharp.
 */
export async function validateGbpImageFile(file, { inspectFn = inspectWithSharp } = {}) {
  if (!file || typeof file === "string" || typeof file.arrayBuffer !== "function") {
    return fail("NO_FILE", "Add one image for the Google Business Profile post.");
  }

  const declaredMime = String(file.type || "").split(";")[0].trim().toLowerCase();
  if (getMediaTypeFromMime(declaredMime) !== "IMAGE" || !IMAGE_TYPES.has(declaredMime)) {
    return fail("NOT_AN_IMAGE", GBP_NOT_AN_IMAGE_MESSAGE);
  }

  if (file.size > MAX_FILE_SIZE) {
    return fail("FILE_TOO_LARGE", "File exceeds 100 MB limit.", 413);
  }

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return fail("INVALID_IMAGE", "The image file could not be read.");
  }
  if (bytes.length === 0) return fail("EMPTY_FILE", "The image file is empty.");
  if (bytes.length > MAX_FILE_SIZE) {
    return fail("FILE_TOO_LARGE", "File exceeds 100 MB limit.", 413);
  }

  let info;
  try {
    info = await inspectFn(bytes);
  } catch {
    return fail("INVALID_IMAGE", "The file is not a valid image or is corrupted.");
  }
  if (!info || typeof info !== "object") {
    return fail("INVALID_IMAGE", "The file is not a valid image or is corrupted.");
  }

  const actualMime = MIME_BY_SHARP_FORMAT[info.format];
  const isHeic = info.format === "heif" && info.compression && info.compression !== "av1";
  if (!actualMime || isHeic) {
    return fail("UNSUPPORTED_FORMAT", "This image format is not supported. Use JPEG, PNG or WebP.");
  }
  if (actualMime !== declaredMime) {
    return fail("FORMAT_MISMATCH", "The file content does not match its declared image type.");
  }

  const effective = getEffectiveDimensions(info.width, info.height, info.orientation);
  const ratio = checkGbpAspectRatio(effective.width, effective.height);
  if (!ratio.ok) return fail(ratio.code, ratio.error);

  return {
    ok: true,
    image: {
      mimeType: declaredMime,
      format: info.format,
      sizeBytes: bytes.length,
      width: effective.width,
      height: effective.height,
      storedWidth: info.width,
      storedHeight: info.height,
      orientation: info.orientation ?? 1,
      ratio: ratio.ratio,
      ratioLabel: ratio.label,
      deviation: ratio.deviation,
    },
  };
}

/**
 * Validates the files submitted for one GBP post: exactly one file, and it must
 * be a valid 16:9 / 4:3 image. Several files are refused before any is read.
 */
export async function validateGbpImageUpload(files, options) {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f !== "string");
  if (list.length === 0) return fail("NO_FILE", "Add one image for the Google Business Profile post.");
  if (list.length > 1) {
    return fail("MULTIPLE_FILES", "Google Business Profile posts accept exactly one image.");
  }
  return validateGbpImageFile(list[0], options);
}
