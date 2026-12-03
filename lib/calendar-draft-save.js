// Server-side: re-links unsaved posts' temporary reference files to the posts
// created by POST /api/calendars, in the same transaction as the calendar.

import { randomUUID } from "node:crypto";
import {
  isValidDraftPostId,
  draftReferencePurpose,
  SAVED_POST_REFERENCE_PURPOSE,
  SAVED_POST_REFERENCE_TTL_MS,
} from "./calendar-draft-references.js";

/**
 * Reads { draftPostId, draftReferenceIds } from the saved post payloads.
 * Returns { ok:true, bindings:[{ index, draftPostId, ids }] } or { ok:false, error }.
 */
export function collectDraftBindings(posts, maxFiles) {
  const bindings = [];
  const seenDrafts = new Set();
  const seenFiles = new Set();
  for (const [index, p] of posts.entries()) {
    const ids = p?.draftReferenceIds;
    if (ids === undefined || ids === null || (Array.isArray(ids) && ids.length === 0)) continue;
    if (!Array.isArray(ids) || ids.length > maxFiles || ids.some((v) => typeof v !== "string" || !v) || !isValidDraftPostId(p.draftPostId)) {
      return { ok: false, error: "Invalid post reference files." };
    }
    const draftPostId = p.draftPostId.toLowerCase();
    if (seenDrafts.has(draftPostId) || ids.some((v) => seenFiles.has(v))) {
      return { ok: false, error: "A post reference file can belong to only one post." };
    }
    seenDrafts.add(draftPostId);
    ids.forEach((v) => seenFiles.add(v));
    bindings.push({ index, draftPostId, ids: [...new Set(ids)] });
  }
  return { ok: true, bindings };
}

/**
 * Creates the calendar and moves each draft's files (same uploader, brand and
 * draft id, not expired) to its new post. Files that no longer qualify are left
 * untouched and counted. Linked files get the saved-post reference expiry.
 */
export async function createCalendarWithDraftReferences(prisma, createArgs, bindings, { brandId, userId, now = new Date() }) {
  const postData = createArgs.data.posts.create.map((p) => ({ ...p }));
  for (const b of bindings) postData[b.index].id = randomUUID();
  const args = { ...createArgs, data: { ...createArgs.data, posts: { create: postData } } };

  return prisma.$transaction(async (tx) => {
    const calendar = await tx.contentCalendar.create(args);
    const references = { requested: 0, linked: 0 };
    for (const b of bindings) {
      const result = await tx.uploadedFile.updateMany({
        where: {
          id: { in: b.ids },
          brandId,
          createdById: userId,
          purpose: draftReferencePurpose(b.draftPostId),
          calendarId: null,
          calendarPostId: null,
          expiresAt: { gt: now },
        },
        data: {
          calendarId: calendar.id,
          calendarPostId: postData[b.index].id,
          purpose: SAVED_POST_REFERENCE_PURPOSE,
          expiresAt: new Date(now.getTime() + SAVED_POST_REFERENCE_TTL_MS),
        },
      });
      references.requested += b.ids.length;
      references.linked += result.count;
    }
    return { calendar, references };
  });
}
