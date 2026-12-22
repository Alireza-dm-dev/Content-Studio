import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireBrandAccess, getAccessibleBrandIds } from "@/lib/brand-access";
import {
  deletePublishedPostFiles,
  buildN8nPayload,
  parsePostTitle,
  buildRemoteAwareMedia,
  safeParseJson,
  isCanonicalMediaUrl,
  normalizePostType,
  isValidStatus,
  normalizePublishedPostPlatform,
  serializePublishedPost,
  GBP_PLATFORM,
  POST_TYPE_STATIC,
  POST_TYPE_CAROUSEL,
  POST_TYPE_REEL,
} from "@/lib/published-post-utils";
import {
  requiresExternalDeleteWebhook,
  sendPublishedPostDeleteToN8n,
} from "@/lib/published-post-delete-webhook";
import { resolveGbpPostType, gbpTitleViolation } from "@/lib/gbp-post-rules";
import { sendPublishedPostToN8n } from "@/lib/published-post-webhook";
import {
  allowsAutomaticProductionDelivery,
  isNonProductionDeliveryMode,
  PRODUCTION_DELIVERY_SKIPPED_CODE,
  PRODUCTION_DELIVERY_SKIPPED_MESSAGE,
} from "@/lib/publishing-mode";
import { parseScheduledDate, resolveBrandTimezone } from "@/lib/timezone";
import {
  COLLABORATION_INCLUDE,
  COLLABORATION_PLATFORM,
  COLLABORATOR_MANAGE_FORBIDDEN,
  viewablePublishedPostWhere,
  isCollaboratorOnlyPost,
  decorateCollaboration,
} from "@/lib/published-post-collaborators";
import {
  enforceLinkedInRetention,
  retentionResult,
  LINKEDIN_RETENTION_REMOVED_MESSAGE,
} from "@/lib/linkedin-retention";

// Mutations stay scoped to the PRIMARY brand ({ id, brandId }). When the post is
// only a collaboration of the URL brand, answer 403 rather than 404 so the
// client can tell "not yours to change" from "gone".
async function notFoundOrCollaboratorForbidden(brandId, postId) {
  if (await isCollaboratorOnlyPost(brandId, postId)) {
    return NextResponse.json({ error: COLLABORATOR_MANAGE_FORBIDDEN }, { status: 403 });
  }
  return NextResponse.json({ error: "Published post not found" }, { status: 404 });
}

// The local row survives every one of these, so the client can retry.
const DELETE_WEBHOOK_ERROR_STATUS = {
  DELETE_WEBHOOK_TIMEOUT: 504,
  DELETE_WEBHOOK_NOT_CONFIGURED: 500,
  DELETE_WEBHOOK_PAYLOAD_BUILD_FAILED: 500,
};

export async function GET(request, { params }) {
  const { id, postId } = await params;

  const brandAccess = await requireBrandAccess(id);
  if (!brandAccess.ok) {
    return NextResponse.json(
      { error: brandAccess.error },
      { status: brandAccess.status },
    );
  }

  const brand = await prisma.brand.findUnique({ where: { id } });
  if (!brand) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }

  // Read access: the post's own brand, or an Instagram collaborator brand.
  const post = await prisma.publishedPost.findFirst({
    where: viewablePublishedPostWhere(id, postId),
    include: {
      media: { orderBy: { order: "asc" } },
      _count: { select: { comments: true } },
      ...COLLABORATION_INCLUDE,
    },
  });

  if (!post) {
    return NextResponse.json({ error: "Published post not found" }, { status: 404 });
  }

  const accessibleBrandIds = await getAccessibleBrandIds(brandAccess.user);
  return NextResponse.json(
    decorateCollaboration(serializePublishedPost(post), post, {
      viewerBrandId: id,
      accessibleBrandIds,
    }),
  );
}

export async function DELETE(request, { params }) {
  const { id, postId } = await params;

  const brandAccess = await requireBrandAccess(id);
  if (!brandAccess.ok) {
    return NextResponse.json(
      { error: brandAccess.error },
      { status: brandAccess.status },
    );
  }

  const brand = await prisma.brand.findUnique({ where: { id } });
  if (!brand) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }

  const post = await prisma.publishedPost.findFirst({
    where: { id: postId, brandId: id },
    include: { media: { orderBy: { order: "asc" } } },
  });

  if (!post) {
    return notFoundOrCollaboratorForbidden(id, postId);
  }

  // Instagram, LinkedIn and Google Business Profile posts also exist externally, and n8n owns
  // deleting them there. Ask n8n first and only delete locally once it confirms:
  // this row carries the identifiers n8n needs, so removing it before the
  // external delete succeeds would strand a live post with no way to find it.
  // No DB transaction is open across this call.
  //
  // V1.3.56: a Trial / Save Only post that never had a production publish
  // request initiated (productionDeliveryAttemptedAt null) cannot exist in the
  // production workflow, so it is deleted locally only. Any recorded attempt
  // (even a failed or timed-out one) keeps the normal delete webhook, as do
  // legacy and Production posts.
  const neverSentToProduction =
    isNonProductionDeliveryMode(post.deliveryMode) && !post.productionDeliveryAttemptedAt;
  if (requiresExternalDeleteWebhook(post.platform) && !neverSentToProduction) {
    const webhookResult = await sendPublishedPostDeleteToN8n({
      post,
      media: post.media || [],
      brand,
      user: brandAccess.user,
    });

    if (!webhookResult.success) {
      console.error("[PublishedPosts] external delete refused, keeping local post", {
        postId,
        brandId: id,
        platform: post.platform,
        code: webhookResult.code,
        httpStatus: webhookResult.webhookStatus ?? null,
        durationMs: webhookResult.durationMs ?? null,
      });
      return NextResponse.json(
        { error: webhookResult.error, code: webhookResult.code },
        { status: DELETE_WEBHOOK_ERROR_STATUS[webhookResult.code] || 502 },
      );
    }
  }

  // Delete DB records first (media, comments and collaborator rows cascade from
  // publishedPost). One row, so one webhook and one file cleanup, however many
  // brand grids showed it.
  await prisma.publishedPost.delete({ where: { id: postId } });

  // Best-effort cleanup of uploaded files from disk
  await deletePublishedPostFiles(postId, id);

  return NextResponse.json({ success: true, ...(neverSentToProduction ? { externalDelete: "skipped_never_sent_to_production" } : {}) });
}

export async function POST(request, { params }) {
  try {
    const { id, postId } = await params;

  const brandAccess = await requireBrandAccess(id);
  if (!brandAccess.ok) {
    return NextResponse.json(
      { error: brandAccess.error },
      { status: brandAccess.status },
    );
  }

    const brand = await prisma.brand.findUnique({ where: { id } });
    if (!brand) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }

    const existing = await prisma.publishedPost.findFirst({
      where: { id: postId, brandId: id },
      include: {
        media: { orderBy: { order: "asc" } },
        _count: { select: { comments: true } },
      },
    });

    if (!existing) {
      return notFoundOrCollaboratorForbidden(id, postId);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    // PATCH must not accept client-provided media or payload fields. Media URLs
    // are owned by the server (remote SFTP) and must be preserved from the
    // stored jsonPayload, never supplied by the client.
    const FORBIDDEN_FIELDS = [
      "media",
      "files",
      "jsonPayload",
      "media_url",
      "video_url",
      "thumbnail_url",
    ];
    const forbidden = FORBIDDEN_FIELDS.filter((f) => f in body);
    if (forbidden.length > 0) {
      return NextResponse.json(
        { error: `Cannot edit protected fields: ${forbidden.join(", ")}.` },
        { status: 400 },
      );
    }

    // ── Validate editable fields ──────────────────────────────────────────────
    const updateData = {};

    // Platform: normalize case, reject unsupported values. Fall back to existing
    // platform when not provided in the request body.
    const rawPlatform = body.platform !== undefined ? body.platform : existing.platform;
    const finalPlatform = normalizePublishedPostPlatform(rawPlatform);
    if (!finalPlatform) {
      return NextResponse.json(
        { error: "Unsupported platform. Must be Instagram, LinkedIn or Google Business Profile." },
        { status: 400 },
      );
    }

    // Google Business Profile: the platform is fixed for the life of the post.
    // A post cannot be converted to or from it, because the image was only
    // validated (16:9 / 4:3) when a GBP post was created.
    const existingPlatform = normalizePublishedPostPlatform(existing.platform);
    const isGbpPost = finalPlatform === GBP_PLATFORM;
    if (existingPlatform === GBP_PLATFORM && !isGbpPost) {
      return NextResponse.json(
        { error: "The platform of a Google Business Profile post cannot be changed.", code: "GBP_PLATFORM_LOCKED" },
        { status: 400 },
      );
    }
    if (isGbpPost && existingPlatform !== GBP_PLATFORM) {
      return NextResponse.json(
        { error: "An existing post cannot be converted to Google Business Profile. Create a new post with a 16:9 or 4:3 image.", code: "GBP_CONVERSION_NOT_SUPPORTED" },
        { status: 400 },
      );
    }
    if (isGbpPost && body.postType !== undefined) {
      const gbpType = resolveGbpPostType(body.postType);
      if (!gbpType.ok) {
        return NextResponse.json({ error: gbpType.error, code: gbpType.code }, { status: 400 });
      }
    }

    // Post type: normalize (video -> reel). Fall back to existing when not provided.
    let finalPostType = isGbpPost ? POST_TYPE_STATIC : existing.postType;
    if (body.postType !== undefined && !isGbpPost) {
      const normalized = normalizePostType(body.postType);
      if (!normalized) {
        return NextResponse.json({
          error: "Invalid postType. Must be one of: static, carousel, reel, video",
        }, { status: 400 });
      }
      finalPostType = normalized;
    }

    // ── Validate resulting platform + postType against existing media ──────────
    // PATCH does not replace media, so the existing media must already be
    // compatible with the requested platform/postType combination.
    const existingMedia = existing.media || [];
    const isPdfLike = (m) =>
      (m.fileType && m.fileType.toLowerCase() === "application/pdf") ||
      (m.fileName && m.fileName.toLowerCase().endsWith(".pdf")) ||
      (m.url && m.url.toLowerCase().endsWith(".pdf"));
    const isPdfDocument =
      existingMedia.length === 1 &&
      existingMedia[0].mediaType === "document" &&
      isPdfLike(existingMedia[0]);

    if (finalPlatform === "LinkedIn") {
      // PATCH does not replace media, so the existing single media record must
      // already match the requested LinkedIn post type exactly.
      if (finalPostType === POST_TYPE_CAROUSEL) {
        if (!isPdfDocument) {
          return NextResponse.json(
            {
              error:
                "This post's existing media is not compatible with a LinkedIn PDF carousel.",
            },
            { status: 400 },
          );
        }
      } else if (finalPostType === POST_TYPE_REEL) {
        if (
          existingMedia.length !== 1 ||
          existingMedia[0].mediaType !== "VIDEO"
        ) {
          return NextResponse.json(
            { error: "LinkedIn video posts require exactly one video file." },
            { status: 400 },
          );
        }
      } else if (finalPostType === POST_TYPE_STATIC) {
        if (
          existingMedia.length !== 1 ||
          existingMedia[0].mediaType !== "IMAGE"
        ) {
          return NextResponse.json(
            { error: "LinkedIn single-image posts require exactly one image file." },
            { status: 400 },
          );
        }
      } else {
        return NextResponse.json(
          { error: "Unsupported LinkedIn post type." },
          { status: 400 },
        );
      }
    } else if (isGbpPost) {
      // Google Business Profile: media is never replaced, so the stored media
      // must still be exactly the one validated image.
      if (existingMedia.length !== 1 || existingMedia[0].mediaType !== "IMAGE") {
        return NextResponse.json(
          { error: "Google Business Profile posts require exactly one image.", code: "GBP_MEDIA_INVALID" },
          { status: 400 },
        );
      }
    } else {
      // Instagram
      if (isPdfDocument) {
        return NextResponse.json(
          {
            error:
              "LinkedIn PDF media cannot be converted to an Instagram post without replacing the media.",
          },
          { status: 400 },
        );
      }
      if (finalPostType === POST_TYPE_REEL) {
        if (
          existingMedia.length === 0 ||
          !existingMedia.some((m) => m.mediaType === "VIDEO")
        ) {
          return NextResponse.json(
            { error: "Instagram reel posts require video media." },
            { status: 400 },
          );
        }
      } else if (
        finalPostType === POST_TYPE_STATIC ||
        finalPostType === POST_TYPE_CAROUSEL
      ) {
        if (
          existingMedia.length > 0 &&
          !existingMedia.some((m) => m.mediaType === "IMAGE")
        ) {
          return NextResponse.json(
            { error: "Instagram image posts require image media." },
            { status: 400 },
          );
        }
      }
    }

    updateData.platform = finalPlatform;
    updateData.postType = finalPostType;

    if (body.caption !== undefined) {
      updateData.caption = body.caption || null;
    }

    // Optional title: omitted → keep existing; blank/null → clear.
    // Google Business Profile has no title: a blank value is a no-op, anything
    // else is refused, so the title stays null.
    if (body.title !== undefined && isGbpPost) {
      const titleViolation = gbpTitleViolation(body.title);
      if (titleViolation) {
        return NextResponse.json({ error: titleViolation.error, code: titleViolation.code }, { status: 400 });
      }
    } else if (body.title !== undefined) {
      const titleParse = parsePostTitle(body.title);
      if (!titleParse.ok) {
        return NextResponse.json({ error: titleParse.error }, { status: 400 });
      }
      updateData.title = titleParse.value;
    }

    if (body.scheduledDate !== undefined) {
      if (!body.scheduledDate || body.scheduledDate === "") {
        updateData.scheduledDate = null;
      } else {
        const parsed = parseScheduledDate(body.scheduledDate, resolveBrandTimezone(brand));
        if (!parsed.ok) {
          return NextResponse.json({ error: parsed.error }, { status: 400 });
        }
        updateData.scheduledDate = parsed.date;
      }
    }

    if (body.notes !== undefined) {
      updateData.notes = body.notes || null;
    }

    if (body.status !== undefined) {
      updateData.status = isValidStatus(body.status) ? body.status : "draft";
    }

    // Collaboration is Instagram-only: moving a post to another platform drops
    // its collaborator rows (never the post or its media).
    if (finalPlatform !== COLLABORATION_PLATFORM) {
      await prisma.publishedPostCollaborator.deleteMany({ where: { publishedPostId: postId } });
    }

    // ── Update post ───────────────────────────────────────────────────────────
    const updated = await prisma.publishedPost.update({
      where: { id: postId },
      data: updateData,
      include: COLLABORATION_INCLUDE,
    });

    // ── Rebuild jsonPayload with updated fields ───────────────────────────────
    // Preserve the exact public media URLs already stored in jsonPayload. The
    // Prisma media rows hold local /uploads paths, so we must NOT rebuild from
    // them directly during a metadata-only edit.
    const existingPayload = safeParseJson(existing.jsonPayload);
    if (!existingPayload) {
      console.warn(
        `[PublishedPosts] post ${postId} missing or invalid jsonPayload;` +
          ` falling back to Prisma media URLs for rebuild.`,
      );
    }

    const remoteAwareMedia = buildRemoteAwareMedia(existing.media, existingPayload);

    // Prefer the stored public thumbnail URL; fall back to the DB thumbnail.
    const storedThumb = existingPayload?.thumbnail_url;
    const thumbnailUrl = isCanonicalMediaUrl(storedThumb)
      ? storedThumb
      : existing.thumbnailUrl;

    const payload = buildN8nPayload(
      {
        ...updated,
        thumbnailUrl,
        webhookSentAt: existingPayload?.["Webhook Sent At"],
        errorLog: existingPayload?.["Error Log"],
        payloadData: existingPayload?.data,
        payloadOutput: existingPayload?.output,
        fromSmartcc: existingPayload?.from_smartcc,
      },
      remoteAwareMedia,
      brand.name,
      brand.timezone,
    );
    const payloadJson = payload ? JSON.stringify(payload, null, 2) : null;

    await prisma.publishedPost.update({
      where: { id: postId },
      data: { jsonPayload: payloadJson },
    });

    // ── LinkedIn retention after a relevant edit ───────────────────────────────
    // The schedule moved, or the post became a LinkedIn post. Metadata-only
    // edits (caption/notes/status) skip it. No exemption for the edited post:
    // if it now falls outside the newest 5 historical posts it is removed, and
    // that happens BEFORE n8n is notified so a removed post is never sent.
    const timeOf = (d) => (d ? new Date(d).getTime() : null);
    const scheduleChanged =
      updateData.scheduledDate !== undefined &&
      timeOf(updateData.scheduledDate) !== timeOf(existing.scheduledDate);
    const becameLinkedIn = normalizePublishedPostPlatform(existing.platform) !== "LinkedIn";
    let linkedInRetention = null;
    if (finalPlatform === "LinkedIn" && (scheduleChanged || becameLinkedIn)) {
      const { deletedIds } = await enforceLinkedInRetention(id, { timeZone: brand.timezone ?? null });
      linkedInRetention = retentionResult(deletedIds, postId);
      if (linkedInRetention.currentPostRemoved) {
        return NextResponse.json({
          id: postId,
          kept: false,
          webhookResult: null,
          linkedInRetention,
          message: LINKEDIN_RETENTION_REMOVED_MESSAGE,
        });
      }
    }

    // ── Notify n8n of the edit ───────────────────────────────────────────────
    // Same fire-and-forget contract as publish: the edit is already saved above,
    // so a webhook failure is reported back but never rolls back or blocks it.
    // Trial / Save Only posts are NOT in production delivery: no edit of any
    // kind (including a no-op save) may reach the production webhook. Enforced
    // here on the server; only the explicit Send to n8n operation promotes.
    let webhookResult = null;
    if (!allowsAutomaticProductionDelivery(existing.deliveryMode)) {
      webhookResult = {
        success: null,
        skipped: true,
        code: PRODUCTION_DELIVERY_SKIPPED_CODE,
        deliveryMode: existing.deliveryMode,
        message: PRODUCTION_DELIVERY_SKIPPED_MESSAGE,
      };
      console.log("[PublishedPosts] edit saved; production delivery skipped", { postId, deliveryMode: existing.deliveryMode });
    } else {
      try {
        webhookResult = await sendPublishedPostToN8n({
          post: { ...updated, jsonPayload: payloadJson },
          media: remoteAwareMedia,
          brandName: brand.name,
          brandTimezone: brand.timezone,
        });
      } catch (webhookError) {
        webhookResult = { success: false, error: "Failed to send to n8n webhook." };
        console.error("[PublishedPosts] n8n webhook send failed on edit", {
          postId,
          error: webhookError?.message,
        });
      }
    }

    // Same serializer as the list/single-item read paths, so an edited post is
    // shaped exactly like it will be on the next page load.
    // The editor passed requireBrandAccess on the primary brand: canManage.
    const result = decorateCollaboration(
      serializePublishedPost({
        ...updated,
        jsonPayload: payloadJson,
        media: remoteAwareMedia,
        _count: existing._count,
      }, { brandTimezone: brand.timezone ?? null }),
      updated,
      { viewerBrandId: id, accessibleBrandIds: null },
    );

    return NextResponse.json({ ...result, webhookResult, linkedInRetention });
  } catch (error) {
    console.error("[PublishedPosts] update failed", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Update failed" },
      { status: 500 },
    );
  }
}
