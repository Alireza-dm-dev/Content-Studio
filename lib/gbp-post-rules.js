// Request-level rules for Google Business Profile (GBP) published posts, shared
// by the create and edit routes. Pure; the image itself is checked by
// lib/gbp-image-validation.js.
//
// A GBP post is a single-image post: stored with the internal "static" post
// type, no title, no cover image, no collaborators.

import { POST_TYPE_STATIC } from "@/lib/published-post-utils";

export const GBP_POST_TYPE_ERROR =
  "Google Business Profile posts are single-image posts. Carousel, video and document posts are not supported.";
export const GBP_TITLE_ERROR = "Google Business Profile posts do not have a title.";
export const GBP_COVER_ERROR = "Google Business Profile posts do not support a cover image.";

/** A missing/blank post type means "the only one there is"; only static is accepted. */
export function resolveGbpPostType(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "" || value === POST_TYPE_STATIC) return { ok: true, postType: POST_TYPE_STATIC };
  return { ok: false, code: "GBP_POST_TYPE_NOT_SUPPORTED", error: GBP_POST_TYPE_ERROR };
}

/** Null when the submitted title is absent/blank; otherwise a structured error. */
export function gbpTitleViolation(raw) {
  if (raw == null) return null;
  if (typeof raw === "string" && raw.trim() === "") return null;
  return { code: "GBP_TITLE_NOT_SUPPORTED", error: GBP_TITLE_ERROR };
}
