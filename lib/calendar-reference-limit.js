// Server-side cap on reference files per post, safe under simultaneous uploads.
//
// Insert first, then count, inside one transaction: the insert takes SQLite's
// single write lock, so concurrent uploads are counted one after another and
// the upload that would exceed the cap is rolled back.

class LimitReached extends Error {}

/**
 * Creates an UploadedFile unless `where` (the post's usable references,
 * including the new row) would then exceed `limit`.
 * Resolves { ok:true, record } or { ok:false }.
 */
export async function createReferenceWithinLimit(prisma, { data, where, limit }) {
  try {
    const record = await prisma.$transaction(async (tx) => {
      const created = await tx.uploadedFile.create({ data });
      if ((await tx.uploadedFile.count({ where })) > limit) throw new LimitReached();
      return created;
    }, { maxWait: 15_000, timeout: 15_000 });
    return { ok: true, record };
  } catch (err) {
    if (err instanceof LimitReached) return { ok: false };
    throw err;
  }
}
