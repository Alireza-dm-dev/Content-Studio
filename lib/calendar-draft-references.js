// Temporary reference files of posts that are not saved yet.
// Pure and client-safe.
//
// No migration: each unsaved post gets a random draftPostId, and its uploads are
// ordinary temporary UploadedFile rows (no calendar / post id, 24 h expiry)
// whose `purpose` carries that id. Every reader of the other purposes ignores
// them, so they can only be used by naming the same draftPostId — and the
// server also requires the same uploader and brand. Saving the calendar
// re-links them to the created post.

const PREFIX = "calendar_draft_post_reference:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SAVED_POST_REFERENCE_PURPOSE = "calendar_post_regeneration_reference";
export const SAVED_POST_REFERENCE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const isValidDraftPostId = (value) => typeof value === "string" && UUID.test(value);
export const draftReferencePurpose = (draftPostId) => `${PREFIX}${draftPostId.toLowerCase()}`;
export const newDraftPostId = () => globalThis.crypto.randomUUID();
