// Google Business Profile retention: at most GBP_RETENTION_LIMIT posts per Brand,
// GBP only, with protection for anything not safely finished.
//
// Unlike the Instagram cleanup (newest 21 by createdAt, no protection) this
// never removes a post just because it is old:
//
//   REMOVABLE  only a post that n8n has CONFIRMED as published (callback_post_id
//              present: the one proof of delivery, since
//              productionDeliveryAttemptedAt also survives a failed attempt)
//              AND is not scheduled in the future (Brand timezone, same
//              start-of-today rule as LinkedIn; an unscheduled, confirmed post
//              counts as published).
//   PROTECTED  everything else: drafts, Save Only and Trial posts, failed or
//              pending deliveries, future-scheduled posts, and the post whose
//              creation triggered the cleanup.
//
// Only the excess over the limit is removed (total - limit), oldest first
// (createdAt, then id). If the excess cannot be covered by removable posts the
// Brand simply stays over the limit: nothing unsafe is deleted to make room.
//
// Local housekeeping only, like LinkedIn: row delete (media/comments cascade),
// then the post's local upload folder. NO n8n delete webhook (these are live on
// Google and must stay there), and remote SFTP media is not touched. Runs only
// after an intentional create, never from a GET. Best-effort: never throws.
import { DateTime } from "luxon";
import { prisma as defaultPrisma } from "@/lib/prisma";
import { resolveBrandTimezone } from "@/lib/timezone";
import { GBP_PLATFORM } from "@/lib/gbp-constants";
import { deletePublishedPostFiles as defaultDeleteFiles } from "@/lib/published-post-utils";

export const GBP_RETENTION_LIMIT = 21;

function validTime(value) {
  if (value == null) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

/** Start of the Brand-local calendar day containing `now`. */
export function gbpDayStart(now, timeZone) {
  return DateTime.fromJSDate(new Date(now), { zone: resolveBrandTimezone(timeZone) })
    .startOf("day")
    .toJSDate();
}

/** n8n has reported a Google post for this row. */
export function isConfirmedPublished(post) {
  return typeof post?.callback_post_id === "string" && post.callback_post_id.length > 0;
}

/** Not scheduled for today-or-later in the Brand timezone (null = never scheduled). */
export function isNotScheduledAhead(post, { now = new Date(), timeZone } = {}) {
  const t = validTime(post?.scheduledDate);
  return t === null || t < gbpDayStart(now, timeZone).getTime();
}

export function isRemovableGbpPost(post, ctx) {
  return isConfirmedPublished(post) && isNotScheduledAhead(post, ctx);
}

/**
 * Pure selection. `posts` must already be one Brand's GBP posts.
 * Returns { deleteIds, excess, protectedCount }.
 */
export function selectGbpRetentionDeletions(
  posts,
  { now = new Date(), timeZone, limit = GBP_RETENTION_LIMIT, protectIds = [] } = {},
) {
  const list = (posts || []).filter((p) => p && p.platform === GBP_PLATFORM);
  const excess = list.length - limit;
  if (excess <= 0) return { deleteIds: [], excess: 0, protectedCount: 0 };

  const exempt = new Set(protectIds.filter(Boolean));
  const oldestFirst = [...list].sort(
    (a, b) => (validTime(a.createdAt) ?? 0) - (validTime(b.createdAt) ?? 0) || String(a.id).localeCompare(String(b.id)),
  );
  const removable = oldestFirst.filter((p) => !exempt.has(p.id) && isRemovableGbpPost(p, { now, timeZone }));
  return {
    deleteIds: removable.slice(0, excess).map((p) => p.id),
    excess,
    protectedCount: list.length - removable.length,
  };
}

/**
 * Enforce the limit for one Brand. Returns { deletedIds }.
 */
export async function enforceGbpRetention(
  brandId,
  {
    timeZone,
    now = new Date(),
    protectIds = [],
    prisma = defaultPrisma,
    deleteFiles = defaultDeleteFiles,
  } = {},
) {
  const deletedIds = [];
  if (!brandId) return { deletedIds };
  try {
    let zone = timeZone;
    if (zone === undefined) {
      const brand = await prisma.brand.findUnique({ where: { id: brandId } });
      zone = brand?.timezone ?? null;
    }

    const posts = await prisma.publishedPost.findMany({
      where: { brandId, platform: GBP_PLATFORM },
      select: { id: true, platform: true, scheduledDate: true, createdAt: true, callback_post_id: true },
    });
    const { deleteIds } = selectGbpRetentionDeletions(posts, { now, timeZone: zone, protectIds });
    if (deleteIds.length === 0) return { deletedIds };

    const dayStart = gbpDayStart(now, zone);
    for (const id of deleteIds) {
      try {
        // Every safety condition is re-checked in the delete itself, so a row
        // that changed since the read (platform moved, callback cleared, newly
        // scheduled ahead) is not removed.
        const { count } = await prisma.publishedPost.deleteMany({
          where: {
            id,
            brandId,
            platform: GBP_PLATFORM,
            callback_post_id: { not: null },
            OR: [{ scheduledDate: null }, { scheduledDate: { lt: dayStart } }],
          },
        });
        if (count > 0) {
          deletedIds.push(id);
          await deleteFiles(id, brandId);
        }
      } catch (err) {
        console.error("[GbpRetention] cleanup failed for post", id, err?.message);
      }
    }
    if (deletedIds.length > 0) {
      console.log(`[GbpRetention] removed ${deletedIds.length} old Google Business Profile posts for brand ${brandId}`);
    }
  } catch (err) {
    console.error("[GbpRetention] enforce failed", err?.message);
  }
  return { deletedIds };
}
