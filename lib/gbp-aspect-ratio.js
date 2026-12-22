// Google Business Profile image aspect ratio rule.
//
// Pure functions, no imports: safe for browser code and for the server, so the
// upload form and the API route share one calculation. For the full server-side
// file check (content, EXIF, size) see lib/gbp-image-validation.js.

export const GBP_ALLOWED_RATIOS = Object.freeze([
  Object.freeze({ label: "16:9", value: 16 / 9 }),
  Object.freeze({ label: "4:3", value: 4 / 3 }),
]);

/** Maximum relative deviation from an allowed ratio (1%). */
export const GBP_RATIO_TOLERANCE = 0.01;

const RATIO_LIST = GBP_ALLOWED_RATIOS.map((r) => r.label).join(" or ");

export function gbpRatioErrorMessage(width, height) {
  return `Google Business Profile requires a ${RATIO_LIST} image. Your image is ${width} × ${height}.`;
}

function isValidDimension(n) {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/**
 * Pixel size after applying an EXIF orientation. Orientations 5-8 are rotated
 * a quarter turn, so width and height swap. Anything else (including missing
 * or invalid values) leaves the size as stored.
 */
export function getEffectiveDimensions(width, height, orientation) {
  const o = Number(orientation);
  if (Number.isInteger(o) && o >= 5 && o <= 8) return { width: height, height: width };
  return { width, height };
}

/**
 * Checks effective (already orientation-corrected) pixel dimensions.
 * Resolves to one of:
 *   { ok: true,  width, height, ratio, label, deviation }
 *   { ok: false, code: "INVALID_DIMENSIONS" | "UNSUPPORTED_ASPECT_RATIO", error, ... }
 * `deviation` is |ratio - target| / target for the closest allowed ratio.
 */
export function checkGbpAspectRatio(width, height) {
  if (!isValidDimension(width) || !isValidDimension(height)) {
    return {
      ok: false,
      code: "INVALID_DIMENSIONS",
      error: "The image dimensions could not be determined.",
    };
  }
  const ratio = width / height;
  let best = null;
  for (const allowed of GBP_ALLOWED_RATIOS) {
    const deviation = Math.abs(ratio - allowed.value) / allowed.value;
    if (!best || deviation < best.deviation) best = { label: allowed.label, deviation };
  }
  // Tiny epsilon so a value exactly on the 1% boundary is not lost to float error.
  if (best.deviation <= GBP_RATIO_TOLERANCE + 1e-12) {
    return { ok: true, width, height, ratio, label: best.label, deviation: best.deviation };
  }
  return {
    ok: false,
    code: "UNSUPPORTED_ASPECT_RATIO",
    error: gbpRatioErrorMessage(width, height),
    width,
    height,
    ratio,
  };
}
