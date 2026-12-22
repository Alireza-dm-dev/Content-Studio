// Browser-side helpers for the Google Business Profile upload form.
// No server imports. The server (lib/gbp-image-validation.js) is authoritative:
// everything here only gives the user an early, friendly answer.

import { checkGbpAspectRatio } from "@/lib/gbp-aspect-ratio";

/** What the file picker offers: the formats GBP posts are documented to use. */
export const GBP_ACCEPT = "image/jpeg,image/png,image/webp";
const ACCEPTED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
// Same limit as every published-post upload (the server enforces it).
const MAX_BYTES = 100 * 1024 * 1024;

export const GBP_ONE_IMAGE_MESSAGE =
  "Google Business Profile posts accept exactly one image. Choose a single file.";
export const GBP_TYPE_MESSAGE =
  "Only JPEG, PNG or WebP images are accepted. Videos, PDFs and documents are not supported.";

/**
 * Pure: decides what to do with the files the user picked or dropped.
 * Returns { empty: true } | { error } | { file }.
 */
export function classifyGbpFiles(files) {
  const list = Array.from(files || []).filter(Boolean);
  if (list.length === 0) return { empty: true };
  if (list.length > 1) return { error: GBP_ONE_IMAGE_MESSAGE };
  const file = list[0];
  const type = String(file.type || "").toLowerCase();
  if (!ACCEPTED_TYPES.has(type)) return { error: GBP_TYPE_MESSAGE };
  if (file.size > MAX_BYTES) return { error: "File exceeds 100 MB limit." };
  if (file.size === 0) return { error: "The image file is empty." };
  return { file };
}

/**
 * Pure: the user-facing verdict for decoded dimensions.
 * { ok: true, width, height, label } | { ok: false, width, height, error }
 */
export function judgeGbpDimensions(width, height) {
  const r = checkGbpAspectRatio(width, height);
  if (r.ok) return { ok: true, width, height, label: r.label };
  return { ok: false, width, height, error: r.error };
}

/**
 * Browser only: the natural pixel size of an image file. Browsers apply the
 * EXIF orientation to naturalWidth/naturalHeight, matching what the server
 * computes. Rejects when the file cannot be decoded as an image.
 */
export function readImageDimensions(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error("The image could not be read."));
    img.src = url;
  });
}
