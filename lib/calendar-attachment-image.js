// Image support for post-specific reference files (JPG, JPEG, PNG, WebP).
// Server-only. ⚠ Do not import from client components.
//
//   1. validateImageAttachment — layered, nothing is trusted on its own:
//      a. the real format is read from the file's bytes (magic number) and must
//         agree with the extension and declared MIME type;
//      b. header dimensions are checked first, so an oversized
//         ("decompression bomb") image is refused before any decoding;
//      c. the container must be complete (PNG chunks up to IEND, JPEG end
//         marker, WebP RIFF length) and not animated;
//      d. the whole image is then decoded with sharp (bounded pixel budget), so
//         truncated or corrupt data, and headers that lie about the content,
//         are rejected; the decoded dimensions are the ones enforced.
//   2. interpretCalendarImageAttachment — the image bytes are sent to a vision
//      model (lib/ai.js `images: [{ data, mediaType }]`) and the answer is
//      normalised into the SAME interpretation schema the document interpreter
//      uses, so it is stored in UploadedFile.interpretationJson and reaches the
//      prompt through lib/calendar-attachment-context.js unchanged.
//
// Kept separate from calendar-attachment-utils.js on purpose: that module's
// SUPPORTED_FORMATS also gates Brand Knowledge uploads, which stay text-only.

import { MAX_ATTACHMENT_FILE_SIZE_BYTES, sanitizeAttachmentFileName } from "./calendar-attachment-utils.js";
import { normalizeCalendarAttachmentInterpretation } from "./calendar-attachment-interpreter.js";
import { CALENDAR_IMAGE_INTERPRETER_TEMPLATE_SLUG } from "./default-prompt-templates.js";
import { ensureImageInterpreterTemplateRow as ensureTemplate } from "./calendar-image-template.js";

export const IMAGE_ATTACHMENT_LIMITS = {
  MAX_BYTES: MAX_ATTACHMENT_FILE_SIZE_BYTES, // same 5 MB limit as documents
  MAX_DIMENSION: 8000,                      // px, either side
  MAX_PIXELS: 25_000_000,                   // ≈100 MB once decoded to RGBA
  MIN_DIMENSION: 16,                        // px, either side
};

const IMAGE_FORMATS = {
  jpeg: { mimeType: "image/jpeg", extensions: [".jpg", ".jpeg"], label: "JPEG" },
  png: { mimeType: "image/png", extensions: [".png"], label: "PNG" },
  webp: { mimeType: "image/webp", extensions: [".webp"], label: "WebP" },
};
export const IMAGE_ATTACHMENT_EXTENSIONS = Object.values(IMAGE_FORMATS).flatMap((f) => f.extensions);

function extensionOf(fileName) {
  const name = typeof fileName === "string" ? fileName : "";
  const i = name.lastIndexOf(".");
  return i === -1 ? "" : name.slice(i).toLowerCase();
}

/** True when the file name has an image extension handled by this module. */
export function isImageAttachmentName(fileName) {
  return IMAGE_ATTACHMENT_EXTENSIONS.includes(extensionOf(sanitizeAttachmentFileName(fileName)));
}

// ── Header parsing (no decoding) ─────────────────────────────────────────────

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b, i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

function pngInfo(b) {
  if (b.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!sig.every((v, i) => b[i] === v) || ascii(b, 12, 4) !== "IHDR") return null;
  return { format: "png", width: u32be(b, 16), height: u32be(b, 20) };
}

// SOF markers carry the frame size; DHT (C4), JPG (C8) and DAC (CC) do not.
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegInfo(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let i = 2;
  // Linear walk over marker segments; every step moves forward.
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return { format: "jpeg", width: 0, height: 0 }; // corrupt
    let marker = b[i + 1];
    while (marker === 0xff && i + 2 < b.length) { i++; marker = b[i + 1]; } // fill bytes
    if (marker === 0xd9 || marker === 0xda) break; // end of image / start of scan
    if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) { i += 2; continue; }
    const len = u16be(b, i + 2);
    if (len < 2) break;
    if (JPEG_SOF.has(marker)) {
      if (i + 8 >= b.length) break;
      return { format: "jpeg", height: u16be(b, i + 5), width: u16be(b, i + 7) };
    }
    i += 2 + len;
  }
  return { format: "jpeg", width: 0, height: 0 };
}

function webpInfo(b) {
  if (b.length < 30 || ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
    return { format: "webp", width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  if (chunk === "VP8L" && b[20] === 0x2f) {
    const b1 = b[21], b2 = b[22], b3 = b[23], b4 = b[24];
    return { format: "webp", width: 1 + (b1 | ((b2 & 0x3f) << 8)), height: 1 + ((b2 >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10)) };
  }
  if (chunk === "VP8X") {
    return { format: "webp", width: 1 + u24le(b, 24), height: 1 + u24le(b, 27) };
  }
  return { format: "webp", width: 0, height: 0 };
}

/** Reads the real image format and pixel size from the bytes, or null. */
export function inspectImageBytes(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  return pngInfo(b) || jpegInfo(b) || webpInfo(b);
}

const fail = (code, error) => ({ ok: false, code, error });

/**
 * Validates an uploaded image by its contents.
 * Resolves { ok:true, fileName, extension, mimeType, sizeBytes, width, height, format } or { ok:false, code, error }.
 */
export async function validateImageAttachment({ buffer, fileName, mimeType, limits: overrides = {}, decodeFn = decodeWithSharp }) {
  const limits = { ...IMAGE_ATTACHMENT_LIMITS, ...overrides };
  const safeName = sanitizeAttachmentFileName(fileName);
  const ext = extensionOf(safeName);
  const expected = Object.entries(IMAGE_FORMATS).find(([, f]) => f.extensions.includes(ext));
  if (!expected) return fail("UNSUPPORTED_TYPE", "Unsupported file type");

  const bytes = buffer instanceof Uint8Array ? buffer : null;
  if (!bytes) return fail("INVALID_CONTENT", "File content could not be read");
  if (bytes.length === 0) return fail("FILE_EMPTY", "File is empty");
  if (bytes.length > limits.MAX_BYTES) {
    return fail("FILE_TOO_LARGE", `File exceeds the ${Math.round(limits.MAX_BYTES / (1024 * 1024))} MB limit`);
  }

  const declared = String(mimeType || "").split(";")[0].trim().toLowerCase();
  const [expectedKey, expectedFormat] = expected;
  if (declared && declared !== "application/octet-stream" && declared !== expectedFormat.mimeType) {
    return fail("MIME_MISMATCH", "File extension and MIME type do not match");
  }

  const info = inspectImageBytes(bytes);
  if (!info) {
    return fail("INVALID_IMAGE", `This file is not a valid ${expectedFormat.label} image. Upload a real JPG, PNG or WebP file.`);
  }
  if (info.format !== expectedKey) {
    return fail("IMAGE_TYPE_MISMATCH", `The file is a ${IMAGE_FORMATS[info.format].label} image but is named ${ext}. Rename it with the correct extension and upload it again.`);
  }
  if (!info.width || !info.height) return fail("INVALID_IMAGE", "The image dimensions could not be read. The file may be corrupted.");
  const sizeProblem = checkDimensions(info.width, info.height, limits);
  if (sizeProblem) return sizeProblem;

  const structure = STRUCTURE[info.format](bytes);
  if (structure.animated) return fail("ANIMATED_IMAGE", "Animated images are not supported. Upload a still JPG, PNG or WebP image.");
  if (!structure.complete) return fail("CORRUPT_IMAGE", "The image file is incomplete or damaged. Export it again and re-upload.");

  let decoded;
  try {
    decoded = await decodeFn(bytes, { maxPixels: limits.MAX_PIXELS });
  } catch (err) {
    const message = String(err?.message || err);
    if (/Cannot find (module|package)|Could not load the "sharp" module|ERR_MODULE_NOT_FOUND/i.test(message)) {
      console.error("[calendar-attachment-image] image decoder unavailable:", message);
      return fail("IMAGE_VALIDATION_UNAVAILABLE", "Image uploads can't be checked on this server right now. Contact an administrator.");
    }
    if (/pixel limit/i.test(message)) return fail("IMAGE_TOO_LARGE", "The image is too large once decoded. Upload a smaller image.");
    return fail("CORRUPT_IMAGE", "The image file is incomplete or damaged and could not be decoded. Export it again and re-upload.");
  }
  if (decoded.format !== info.format) return fail("INVALID_IMAGE", "The image content does not match its file header.");
  if (decoded.pages > 1) return fail("ANIMATED_IMAGE", "Animated images are not supported. Upload a still JPG, PNG or WebP image.");
  // The decoded size is authoritative; the header alone is never trusted.
  const decodedProblem = checkDimensions(decoded.width, decoded.height, limits);
  if (decodedProblem) return decodedProblem;

  return {
    ok: true,
    fileName: safeName,
    extension: ext,
    mimeType: expectedFormat.mimeType,
    sizeBytes: bytes.length,
    width: decoded.width,
    height: decoded.height,
    format: info.format,
  };
}

function checkDimensions(width, height, limits) {
  if (!width || !height) return fail("INVALID_IMAGE", "The image dimensions could not be read. The file may be corrupted.");
  if (width < limits.MIN_DIMENSION || height < limits.MIN_DIMENSION) {
    return fail("IMAGE_TOO_SMALL", `The image is too small (${width}×${height} px). Upload an image at least ${limits.MIN_DIMENSION} px on each side.`);
  }
  if (width > limits.MAX_DIMENSION || height > limits.MAX_DIMENSION || width * height > limits.MAX_PIXELS) {
    return fail("IMAGE_TOO_LARGE", `The image is too large (${width}×${height} px). Upload an image up to ${limits.MAX_DIMENSION} px on each side and ${Math.round(limits.MAX_PIXELS / 1_000_000)} megapixels.`);
  }
  return null;
}

// ── Container completeness and animation (linear walks, no decoding) ─────────

function pngStructure(b) {
  let i = 8;
  let sawData = false;
  while (i + 8 <= b.length) {
    const len = u32be(b, i);
    const type = ascii(b, i + 4, 4);
    const next = i + 12 + len; // length + type + data + CRC
    if (next > b.length) return { complete: false, animated: false };
    if (type === "acTL") return { complete: true, animated: true };
    if (type === "IDAT") sawData = true;
    if (type === "IEND") return { complete: sawData, animated: false };
    i = next;
  }
  return { complete: false, animated: false };
}

function jpegStructure(b) {
  // The end-of-image marker must exist near the end (some cameras pad after it).
  for (let i = b.length - 2; i >= Math.max(0, b.length - 65536); i--) {
    if (b[i] === 0xff && b[i + 1] === 0xd9) return { complete: true, animated: false };
  }
  return { complete: false, animated: false };
}

function webpStructure(b) {
  const declared = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
  if (declared + 8 > b.length) return { complete: false, animated: false };
  let i = 12;
  while (i + 8 <= declared + 8) {
    const type = ascii(b, i, 4);
    const len = (b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24)) >>> 0;
    if (type === "ANIM" || type === "ANMF" || (type === "VP8X" && (b[i + 8] & 0x02))) return { complete: true, animated: true };
    const next = i + 8 + len + (len % 2);
    if (i + 8 + len > b.length) return { complete: false, animated: false };
    i = next;
  }
  return { complete: true, animated: false };
}

const STRUCTURE = { png: pngStructure, jpeg: jpegStructure, webp: webpStructure };

// ── Full decode ──────────────────────────────────────────────────────────────

async function loadSharp() {
  return (await import("sharp")).default;
}

/**
 * Decodes every pixel. Returns { format, width, height, pages }.
 * Throws on corrupt / truncated data or when the pixel budget is exceeded.
 */
async function decodeWithSharp(bytes, { maxPixels }) {
  const sharp = await loadSharp();
  const options = { limitInputPixels: maxPixels, failOn: "error", sequentialRead: true };
  const meta = await sharp(bytes, options).metadata();
  await sharp(bytes, options).stats(); // reads the full pixel data
  return { format: meta.format, width: meta.width, height: meta.height, pages: meta.pages ?? 1 };
}

// ── Privacy: what leaves the server ──────────────────────────────────────────

/**
 * Re-encodes an image for the AI provider without its metadata (EXIF incl. GPS,
 * XMP, IPTC, comments, embedded thumbnails). The EXIF orientation is applied to
 * the pixels first, an embedded colour profile is converted to sRGB, and
 * transparency is kept. The caller's buffer (the stored original) is untouched.
 * Resolves { data, mimeType, width, height }; throws when it cannot re-encode —
 * the original must then NOT be sent instead.
 */
export async function sanitizeImageForAI(buffer, mimeType) {
  const sharp = await loadSharp();
  const input = sharp(buffer, { limitInputPixels: IMAGE_ATTACHMENT_LIMITS.MAX_PIXELS, failOn: "error" }).rotate();
  let output;
  if (mimeType === "image/png") output = input.png();
  else if (mimeType === "image/webp") {
    const lossless = ascii(buffer, 12, 4) === "VP8L";
    output = input.webp(lossless ? { lossless: true } : { quality: 92, alphaQuality: 100 });
  } else if (mimeType === "image/jpeg") output = input.jpeg({ quality: 92, chromaSubsampling: "4:4:4" });
  else throw new Error(`Unsupported image type: ${mimeType}`);
  // sharp writes no metadata unless asked to keep it.
  const { data, info } = await output.toBuffer({ resolveWithObject: true });
  return { data, mimeType, width: info.width, height: info.height };
}

// ── Vision interpretation ────────────────────────────────────────────────────

async function defaultGenerateFn(...args) {
  const { generateWithPromptTemplate } = await import("./ai.js");
  return generateWithPromptTemplate(...args);
}

/**
 * First-use fallback for installations that were not (re)seeded. Create-only:
 * an existing template, customised or not, is never modified. Checked on every
 * upload (one indexed lookup), so a deleted template is recreated.
 */
export async function ensureImageInterpreterTemplate({ client } = {}) {
  try {
    const prisma = client || (await import("./prisma.js")).prisma;
    const result = await ensureTemplate(prisma);
    if (result === "created") console.log("[calendar-attachment-image] created default image interpreter template");
  } catch (err) {
    console.warn("[calendar-attachment-image] could not ensure template:", err?.message);
  }
  return CALENDAR_IMAGE_INTERPRETER_TEMPLATE_SLUG;
}

const interpretationFailed = (error = "The image could not be interpreted. Try again or upload a clearer image.") => ({
  ok: false,
  code: "INTERPRETATION_FAILED",
  interpretationStatus: "failed",
  error,
});

/**
 * Sends a metadata-free copy of the validated image (sanitizeImageForAI) to the
 * vision model and returns an interpretation in the shared attachment schema:
 *   { ok:true, interpretationStatus:"complete", interpretationJson, interpretationModel, interpretedAt }
 *   { ok:false, code, interpretationStatus:"failed", error }
 */
export async function interpretCalendarImageAttachment({
  buffer,
  fileName,
  mimeType,
  width,
  height,
  generateFn,
  ensureTemplateFn = ensureImageInterpreterTemplate,
  sanitizeFn = sanitizeImageForAI,
}) {
  if (!(buffer instanceof Uint8Array) || buffer.length === 0) return interpretationFailed("Image content is missing.");
  let safeImage;
  try {
    safeImage = await sanitizeFn(buffer, mimeType);
  } catch (err) {
    console.error("[calendar-attachment-image] could not strip image metadata:", err?.message);
    return interpretationFailed("The image could not be prepared for analysis. Export it again and re-upload.");
  }
  const fn = generateFn || defaultGenerateFn;
  let providerResult;
  try {
    providerResult = await fn({
      templateSlug: await ensureTemplateFn(),
      variables: {
        fileName: sanitizeAttachmentFileName(fileName),
        mimeType,
        width: String(safeImage.width ?? width),
        height: String(safeImage.height ?? height),
      },
      images: [{ data: safeImage.data, mediaType: safeImage.mimeType }],
      responseFormat: "json_object",
      model: "gpt-4o",
      maxTokens: 1500,
    });
  } catch (err) {
    const msg = err?.message || "";
    if (err?.code === "AI_NOT_CONFIGURED") {
      return {
        ok: false,
        code: "AI_NOT_CONFIGURED",
        interpretationStatus: "failed",
        error: "AI is not configured for image interpretation. Add an OpenAI API key in Settings.",
      };
    }
    if (/prompt template not found/i.test(msg)) {
      return {
        ok: false,
        code: "INTERPRETER_NOT_CONFIGURED",
        interpretationStatus: "failed",
        error: "Reference image interpretation is not set up on this server yet. Contact an administrator.",
      };
    }
    console.error("[calendar-attachment-image] Vision call failed:", msg);
    return interpretationFailed();
  }

  const raw = providerResult?.content ?? providerResult?.raw;
  if (!raw || (typeof raw === "string" && !raw.trim())) return interpretationFailed();
  const normalized = normalizeCalendarAttachmentInterpretation(raw);
  if (!normalized.ok) return interpretationFailed();

  const interpretation = normalized.interpretation;
  if (!/^image\b/i.test(interpretation.documentType)) {
    interpretation.documentType = `Image — ${interpretation.documentType === "Unknown" ? "photo" : interpretation.documentType}`.slice(0, 120);
  }
  return {
    ok: true,
    interpretationStatus: "complete",
    interpretationJson: interpretation,
    interpretationModel: providerResult.model || "unknown",
    // Dimensions as displayed (EXIF orientation applied).
    width: safeImage.width ?? width,
    height: safeImage.height ?? height,
    interpretedAt: new Date().toISOString(),
  };
}
