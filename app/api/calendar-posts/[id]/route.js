import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { normalizeOutputImageTextRequirementsStructured, normalizePost } from "@/lib/calendar-post-utils";
import { syncSlideFieldsForEdit, describeSlideSync } from "@/lib/calendar-slide-sync";
import { detachSlideSpecificOutputs, describeStaleOutputs } from "@/lib/calendar-slide-staleness";
import { getBrandCalendarAccess } from "@/lib/auth";

export async function PATCH(request, { params }) {
  const { id } = await params;

  const post = await prisma.calendarPost.findUnique({
    where: { id },
    select: {
      id: true, postData: true, format: true, contentStructure: true, visualDirection: true,
      outputImageTextRequirements: true,
      calendar: { select: { brandId: true, status: true } },
    },
  });
  if (!post) return NextResponse.json({ error: "Post not found" }, { status: 404 });

  const access = await getBrandCalendarAccess(post.calendar.brandId);
  if (!access.allowed) return NextResponse.json({ error: access.error }, { status: access.status });

  if (!access.isAdmin && post.calendar.status !== "draft") {
    return NextResponse.json({ error: "Only draft calendars can be edited" }, { status: 403 });
  }

  let body;
  try { body = await request.json(); }
  catch (e) {
    return NextResponse.json({ success: false, error: "Invalid request body.", details: e.message }, { status: 400 });
  }

  const sentHashtags = body?.hashtags;
  if (
    sentHashtags !== undefined && sentHashtags !== null && typeof sentHashtags !== "string" &&
    !(Array.isArray(sentHashtags) && sentHashtags.every((t) => typeof t === "string"))
  ) {
    return NextResponse.json({ success: false, error: "hashtags must be text or a list of text." }, { status: 400 });
  }

  // ── Carousel slide-count edits ────────────────────────────────────────────
  // When the edit changes how many slides Content Structure lists, the other
  // slide-based fields are brought into step (lib/calendar-slide-sync.js) and
  // stale image outputs are detached in the same transaction as the update.
  // A conflicting hand edit is refused and nothing is written.
  const previous = normalizePost(post, 0);
  const slideSync = syncSlideFieldsForEdit({
    previous,
    next: {
      format: body.format ?? previous.format,
      contentStructure: body.contentStructure ?? previous.contentStructure,
      visualDirection: body.visualDirection ?? previous.visualDirection,
      imageText: body.imageText ?? previous.imageText,
      outputImageTextRequirements: body.outputImageTextRequirements ?? previous.outputImageTextRequirements,
      outputImageTextRequirementsStructured: body.outputImageTextRequirementsStructured ?? previous.outputImageTextRequirementsStructured,
    },
  });
  if (slideSync.kind === "conflict") {
    return NextResponse.json({ success: false, code: "SLIDE_SYNC_CONFLICT", error: slideSync.error }, { status: 409 });
  }
  if (slideSync.kind === "synced") {
    body = { ...body, ...slideSync.fields };
  }

  // Hashtags: omitted (or null) keeps the saved ones; a list or space-separated
  // string replaces them, and an empty one clears them. undefined = keep.
  const hashtags = (() => {
    const v = body.hashtags;
    if (v === undefined || v === null) return undefined;
    return (Array.isArray(v) ? v : v.split(/[\s,]+/)).filter((t) => t.trim());
  })();

  // Manual edits from the (legacy) hashtags/caption UI fields don't know about
  // the merged-caption format — preserve whatever flag value already existed
  // on the record unless the caller explicitly sends one, so a plain metadata
  // edit (e.g. just changing the date) can't silently reset it.
  let existingMeta = {};
  if (post.postData) {
    try { existingMeta = typeof post.postData === "string" ? JSON.parse(post.postData) : post.postData; }
    catch { /* ignore malformed JSON */ }
  }

  // Build postData object (Prisma Json field) with all camelCase fields
  const meta = {
    mainAngle:   body.mainAngle   ?? null,
    coreMessage: body.coreMessage ?? null,
    hookTitle:   body.hookTitle   ?? null,
    caption:     body.caption     ?? null,
    hashtags:    hashtags ?? existingMeta.hashtags,
    hashtagsMergedIntoCaption: body.hashtagsMergedIntoCaption ?? existingMeta.hashtagsMergedIntoCaption ?? false,
    imageText:   body.imageText   ?? null,
    outputImageTextRequirements: body.outputImageTextRequirements ?? null,
    // If the edit form supplies a structured object directly, use it; otherwise
    // re-derive it from whatever string the user just saved — this keeps the
    // two fields from ever drifting apart, and means a manual edit to the
    // clean text "wins" and propagates into the structured source too.
    outputImageTextRequirementsStructured: body.outputImageTextRequirementsStructured !== undefined
      ? normalizeOutputImageTextRequirementsStructured(body.outputImageTextRequirementsStructured)
      : normalizeOutputImageTextRequirementsStructured(body.outputImageTextRequirements),
    structure:   body.structure   ?? null,
    inspiration: body.inspiration ?? null,
    videoConceptTitleAndThumbnailTitleIdea: body.videoConceptTitleAndThumbnailTitleIdea ?? null,
    videoRawIdea:           body.videoRawIdea           ?? null,
    mainIntegratedScenario: body.mainIntegratedScenario ?? null,
    thumbnailIdeaForReel:   body.thumbnailIdeaForReel   ?? null,
    narrationOrDialogueOfCharacterOrCharacters: body.narrationOrDialogueOfCharacterOrCharacters ?? null,
    rawImageIdeaForFirstFrame: body.rawImageIdeaForFirstFrame ?? null,
    whatHappens:               body.whatHappens               ?? null,
    characterObjectOrEnvironmentAction: body.characterObjectOrEnvironmentAction ?? null,
    cameraMovement: body.cameraMovement ?? null,
    speedRamp:      body.speedRamp      ?? null,
    camera:         body.camera         ?? null,
    lens:           body.lens           ?? null,
    focalLength:    body.focalLength    ?? null,
    aperture:       body.aperture       ?? null,
    visualMood:     body.visualMood     ?? null,
    textOnVideo:    body.textOnVideo    ?? null,
    // Product Introduction provenance is not editable; keep it across edits.
    ...(existingMeta.productIntroduction ? { productIntroduction: existingMeta.productIntroduction } : {}),
  };

  try {
    const data = {
        // postNumber is owned by the reorder endpoint (PATCH /api/calendars/[id]/posts/reorder);
        // an edit form holding a stale number must never overwrite the calendar's order.
        date:       body.date ? new Date(body.date) : null,
        platform:   body.platform   ?? undefined,
        format:     body.format     ?? undefined,
        // Keep backward-compat columns updated so old code still reads them
        suggestedHook:           (body.hookTitle ?? body.suggestedHook)     ?? undefined,
        mainAngleAndCoreMessage: ([body.mainAngle, body.coreMessage].filter(Boolean).join(". ") || body.mainAngleAndCoreMessage) || undefined,
        suggestedCaption:        (body.caption ?? body.suggestedCaption)    ?? undefined,
        // Same convention as serializePostForSave: space-joined, null when empty.
        hashtags:                hashtags === undefined ? undefined : hashtags.join(" ") || null,
        visualDirection:         body.visualDirection         ?? undefined,
        contentStructure:        body.contentStructure        ?? undefined,
        // Save outputImageTextRequirements to its own dedicated DB column
        outputImageTextRequirements: body.outputImageTextRequirements ?? body.imageText ?? undefined,
        inspirationSource:       (body.inspiration ?? body.inspirationSource) ?? undefined,
        contentOrigin:           body.contentOrigin            ?? undefined,
        referenceLink:           body.referenceLink            ?? undefined,
        status:                  body.status ? body.status.toLowerCase() : undefined,
        postData:                JSON.stringify(meta),
    };

    if (slideSync.kind !== "synced") {
      const updated = await prisma.calendarPost.update({ where: { id }, data });
      return NextResponse.json({ success: true, post: updated });
    }

    // Slide count changed: update + detach old-layout outputs atomically.
    const { updated, staleOutputs } = await prisma.$transaction(async (tx) => {
      const row = await tx.calendarPost.update({ where: { id }, data });
      const detached = await detachSlideSpecificOutputs(tx, {
        postId: id,
        brandId: post.calendar.brandId,
        previousSlideCount: slideSync.summary.previousCount,
        newSlideCount: slideSync.summary.newCount,
      });
      return { updated: row, staleOutputs: detached };
    });
    return NextResponse.json({
      success: true,
      post: updated,
      syncedFields: { ...slideSync.fields },
      slideSync: { ...slideSync.summary, message: describeSlideSync(slideSync.summary) },
      staleOutputs,
      staleOutputsMessage: describeStaleOutputs(staleOutputs),
    });
  } catch (err) {
    console.error("[CalendarPost PATCH] Error:", err.message);
    return NextResponse.json(
      { success: false, error: "Failed to update post.", details: err.message },
      { status: 500 }
    );
  }
}

export async function DELETE(request, { params }) {
  const { id } = await params;
  try {
    const post = await prisma.calendarPost.findUnique({
      where: { id },
      select: { id: true, calendar: { select: { brandId: true, status: true } } },
    });
    if (!post) return NextResponse.json({ error: "Post not found" }, { status: 404 });

    const access = await getBrandCalendarAccess(post.calendar.brandId);
    if (!access.allowed) return NextResponse.json({ error: access.error }, { status: access.status });

    if (!access.isAdmin && post.calendar.status !== "draft") {
      return NextResponse.json({ error: "Only draft calendars can be edited" }, { status: 403 });
    }

    await prisma.calendarPost.delete({ where: { id } });
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[CalendarPost DELETE] Error:", err.message);
    return NextResponse.json(
      { success: false, error: "Failed to delete post.", details: err.message },
      { status: 500 }
    );
  }
}
