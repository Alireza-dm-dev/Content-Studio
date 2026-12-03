// State of the not-yet-saved calendar in the creation wizard. Pure and
// client-safe. The page owns it, so moving between wizard steps keeps the posts,
// their draftPostIds and each post's reference files.
//
// References are keyed by draftPostId only. A removed or replaced post takes its
// references with it; a new post always gets a new id and starts with none.

import { newDraftPostId } from "./calendar-draft-references.js";

/** A post that has never had references: fresh local and draft ids. */
export function withNewIdentity(post, localId) {
  return { ...post, _id: localId, draftPostId: newDraftPostId() };
}

/** The draft for a newly generated calendar. Nothing carries over from an earlier one. */
export function createCalendarDraft(posts, title, stamp = Date.now()) {
  return { title, posts: (posts || []).map((p, i) => withNewIdentity(p, p._id ?? `cal-${stamp}-${i}`)), references: {} };
}

export const setDraftTitle = (draft, title) => ({ ...draft, title });

/** Applies an edit or regeneration result; identity fields never change. */
export function updateDraftPost(draft, localId, updated) {
  return {
    ...draft,
    posts: draft.posts.map((p) => (p._id === localId ? { ...p, ...updated, _id: p._id, draftPostId: p.draftPostId } : p)),
  };
}

export function removeDraftPost(draft, localId) {
  const removed = draft.posts.find((p) => p._id === localId);
  if (!removed) return draft;
  const references = { ...draft.references };
  delete references[removed.draftPostId];
  return {
    ...draft,
    references,
    posts: draft.posts.filter((p) => p._id !== localId).map((p, i) => ({ ...p, postNumber: i + 1 })),
  };
}

export const addDraftPost = (draft, post) => ({ ...draft, posts: [...draft.posts, post] });

/** Replaces every post (e.g. parsed raw output); old references are dropped. */
export const replaceDraftPosts = (draft, posts) => ({ ...draft, posts, references: {} });

const hasPost = (draft, draftPostId) => draft.posts.some((p) => p.draftPostId === draftPostId);

export const draftReferencesFor = (draft, draftPostId) => draft.references[draftPostId] || [];

/** Sets one post's list. Ignored when that post no longer exists. */
export function setDraftReferences(draft, draftPostId, list) {
  if (!hasPost(draft, draftPostId)) return draft;
  return { ...draft, references: { ...draft.references, [draftPostId]: list } };
}

/** Appends a finished upload, even one that completes after the panel closed. */
export function addDraftReference(draft, draftPostId, attachment) {
  const list = draftReferencesFor(draft, draftPostId);
  if (list.some((a) => a.id === attachment.id)) return draft;
  return setDraftReferences(draft, draftPostId, [...list, attachment]);
}

/** The { draftPostId, draftReferenceIds } fields POST /api/calendars needs for one post. */
export function draftSaveFields(draft, post) {
  const ids = draftReferencesFor(draft, post.draftPostId).map((a) => a.id).filter(Boolean);
  return ids.length ? { draftPostId: post.draftPostId, draftReferenceIds: ids } : {};
}
