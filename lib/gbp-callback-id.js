// Google Business Profile external post identifier (callback_post_id).
//
// The Business Profile API names a local post by resource name, e.g.
//   accounts/{accountId}/locations/{locationId}/localPosts/{localPostId}
//   locations/{locationId}/localPosts/{localPostId}
// so, unlike an Instagram media ID, a valid value contains '/' characters and
// is longer than 64 characters. The value is OPAQUE to Content Studio: it is
// validated for shape only, stored byte for byte, and never parsed, trimmed,
// truncated or normalised. Instagram keeps its own, stricter rule in the
// callback route; nothing here applies to it.

export const GBP_CALLBACK_ID_MAX_LENGTH = 255;

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Accepts one or more '/'-separated segments of letters, digits, '.', '_' and
 * '-'. Rejected: empty values, empty segments (leading, trailing or doubled
 * '/'), '.' / '..' segments (path traversal if a workflow ever interpolates the
 * value into a URL), whitespace, control characters, percent-escapes, query
 * or fragment characters, and anything over 255 characters.
 */
export function isValidGbpCallbackId(value) {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > GBP_CALLBACK_ID_MAX_LENGTH) return false;
  return value.split("/").every((segment) => segment !== "." && segment !== ".." && SEGMENT.test(segment));
}
