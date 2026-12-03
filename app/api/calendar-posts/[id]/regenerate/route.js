import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { generateWithPromptTemplate } from "@/lib/ai";
import { ensurePostRegenerationTemplate } from "@/lib/post-regeneration-template";
import { getCurrentUser, getBrandCalendarAccess } from "@/lib/auth";
import { resolveCalendarAttachmentContext } from "@/lib/calendar-attachment-context";
import { getRelevantBrandKnowledge, knowledgePurposeForScope, buildPostKnowledgeQuery, withKnowledgeBlock } from "@/lib/brand-knowledge";
import { normalizeLanguageCode } from "@/lib/content-language";
import { MAX_ATTACHMENT_FILES } from "@/lib/calendar-attachment-utils";
import { validateSlideCountRequest } from "@/lib/calendar-slide-count";
import { detachSlideSpecificOutputs, describeStaleOutputs } from "@/lib/calendar-slide-staleness";
import { runValidatedRegeneration, resolveCustomInstructionSlideChange } from "@/lib/calendar-slide-regeneration";
import {
  PRODUCT_INTRODUCTION_SCOPE,
  validateProductIntroductionRequest,
  prepareProductIntroduction,
} from "@/lib/product-introduction";
import {
  formatOutputImageTextRequirementsForDisplay,
  mergeHashtagsIntoCaption,
  preserveHashtagsInCaption,
} from "@/lib/calendar-post-utils";
import {
  SCOPE_FIELDS,
  instructionRequestsMainAngleChange,
  buildBrandSummary,
  buildCustomInstructionUserInput,
  buildImageTextOnlyUserInput,
  buildVisualOrEntirePostUserInput,
  buildEnrichPostUserInput,
  buildChangeSlideCountUserInput,
  scopeRewritesCaption,
  scopePreservesHashtags,
} from "@/lib/calendar-regeneration-prompt";

// ── Scope validation ──────────────────────────────────────────────────────────
// Scope → allowed updatable fields, merge policy, and all prompt assembly live
// in lib/calendar-regeneration-prompt.js (shared with the pre-save route).

const VALID_SCOPES = Object.keys(SCOPE_FIELDS);

// ── POST /api/calendar-posts/[id]/regenerate ──────────────────────────────────
export async function POST(request, { params }) {
  const { id } = await params;
  console.log("[PostRegenerate] POST postId:", id);

  try {
    // ── 1. Authenticate before anything else ─────────────────────────────
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json(
        { success: false, error: "Authentication required." },
        { status: 401 }
      );
    }

    // ── 2. Load post with parent calendar to determine brand ownership ────
    const post = await prisma.calendarPost.findUnique({
      where: { id },
      include: {
        calendar: {
          select: {
            brandId: true, status: true,
            mainMonthlySubject: true, mainGoal: true, mainOfferOrMessage: true,
          },
        },
      },
    });
    if (!post) {
      return NextResponse.json({ success: false, error: "Selected post not found." }, { status: 404 });
    }

    // ── 3. Verify brand access ───────────────────────────────────────────
    const access = await getBrandCalendarAccess(post.calendar.brandId);
    if (!access.allowed) {
      return NextResponse.json(
        { success: false, error: access.error },
        { status: access.status }
      );
    }

    // Calendar status does not restrict regeneration: brand access (step 3) is the gate.

    // ── 5. Load post-specific attachment IDs ─────────────────────────────
    const postSpecificAttachments = await prisma.uploadedFile.findMany({
      where: {
        brandId: post.calendar.brandId,
        calendarId: post.calendarId,
        calendarPostId: id,
        purpose: "calendar_post_regeneration_reference",
        interpretationStatus: "complete",
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: new Date() } },
        ],
      },
      orderBy: [
        { createdAt: "asc" },
        { id: "asc" },
      ],
      select: { id: true },
      take: MAX_ATTACHMENT_FILES,
    });

    const postSpecificAttachmentIds = postSpecificAttachments.map(a => a.id);

    // ── 6. Load calendar-level attachment IDs (remaining capacity) ───────
    const remainingCalendarSlots =
      MAX_ATTACHMENT_FILES - postSpecificAttachmentIds.length;

    let calendarAttachmentIds = [];
    if (remainingCalendarSlots > 0) {
      const calendarAttachments = await prisma.uploadedFile.findMany({
        where: {
          brandId: post.calendar.brandId,
          calendarId: post.calendarId,
          calendarPostId: null,
          purpose: "calendar_reference",
          interpretationStatus: "complete",
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: new Date() } },
          ],
        },
        orderBy: [
          { createdAt: "asc" },
          { id: "asc" },
        ],
        select: { id: true },
        take: remainingCalendarSlots,
      });
      calendarAttachmentIds = calendarAttachments.map(a => a.id);
    }

    // ── 7. Combine with post-specific priority ───────────────────────────
    const seenIds = new Set();
    const combinedAttachmentIds = [];
    for (const attId of [...postSpecificAttachmentIds, ...calendarAttachmentIds]) {
      if (!seenIds.has(attId)) {
        seenIds.add(attId);
        combinedAttachmentIds.push(attId);
      }
    }

    // ── 8. Resolve interpreted attachment context (post mode) ────────────
    const attachmentContext = await resolveCalendarAttachmentContext({
      attachmentIds: combinedAttachmentIds,
      brandId: post.calendar.brandId,
      mode: "post",
      calendarId: post.calendarId,
      calendarPostId: id,
    });

    if (!attachmentContext.ok) {
      return NextResponse.json(
        { success: false, error: attachmentContext.error },
        { status: attachmentContext.status }
      );
    }

    // ── 9. Parse request body ────────────────────────────────────────────
    let body;
    try { body = await request.json(); }
    catch (e) {
      return NextResponse.json(
        { success: false, error: "Invalid request body.", details: e.message },
        { status: 400 }
      );
    }

    const { scope = "visual_only", brandId: bodyBrandId, calendarId, customInstruction, guidedReason, guidedReasons, guidedFeatures, imageTextInstruction, enrichmentInstruction, newSlideCount, slideCountInstruction, currentPost, productUrl, productInstruction, productSourceChoice } = body;

    // ── 6. Reject context mismatches ─────────────────────────────────────
    if (bodyBrandId && bodyBrandId !== post.calendar.brandId) {
      return NextResponse.json(
        { success: false, error: "Brand mismatch." },
        { status: 400 }
      );
    }
    if (calendarId && calendarId !== post.calendarId) {
      return NextResponse.json(
        { success: false, error: "Calendar mismatch." },
        { status: 400 }
      );
    }
    if (currentPost?.id && currentPost.id !== id) {
      return NextResponse.json(
        { success: false, error: "Post ID mismatch." },
        { status: 400 }
      );
    }

    // ── 7. Validate scope ────────────────────────────────────────────────
    if (!VALID_SCOPES.includes(scope)) {
      return NextResponse.json(
        { success: false, error: `Invalid scope. Must be one of: ${VALID_SCOPES.join(", ")}.` },
        { status: 400 }
      );
    }

    if (scope === "custom_instruction") {
      if (!customInstruction?.trim() || customInstruction.trim().length < 5) {
        return NextResponse.json(
          { success: false, error: "Please write what you want AI to change." },
          { status: 400 }
        );
      }
    }

    // Product Introduction: validate the URL before any network or AI call.
    const isProductIntro = scope === PRODUCT_INTRODUCTION_SCOPE;
    let productRequest = null;
    // Post-specific references only (calendar-level files are general context).
    const postReferences = (attachmentContext.attachments || []).filter((a) => a.calendarPostId === id);
    if (isProductIntro) {
      productRequest = validateProductIntroductionRequest({ productUrl, productInstruction, productSourceChoice });
      if (!productRequest.ok) {
        return NextResponse.json({ success: false, code: "INVALID_PRODUCT_URL", error: productRequest.error }, { status: 400 });
      }
      if (!productRequest.url && postReferences.length === 0) {
        return NextResponse.json({
          success: false,
          code: "PRODUCT_INFO_REQUIRED",
          error: "Add the product page URL, or upload product images or documents for this post, before running Product Introduction.",
        }, { status: 400 });
      }
    }

    // ── 8. Load brand & identity from the post's own brand ────────────────
    const brandId = post.calendar.brandId;
    const [brand, identity] = await Promise.all([
      prisma.brand.findUnique({ where: { id: brandId } }),
      prisma.brandIdentity.findFirst({ where: { brandId }, orderBy: { createdAt: "desc" } }),
    ]);
    if (!brand) return NextResponse.json({ success: false, error: "Brand not found." }, { status: 404 });

    const contentLanguage = normalizeLanguageCode(brand.contentLanguage);

    const calendar = calendarId ? post.calendar : null;

    // ── Merge postData JSON string into current post fields ───────────────────
    let meta = {};
    if (post.postData) {
      try { meta = typeof post.postData === "string" ? JSON.parse(post.postData) : post.postData; }
      catch {}
    }
    const current = { ...meta, ...post };
    // If the frontend sent the current in-memory post state, use its content
    // fields as the source of truth for the AI prompt. This preserves unsaved
    // edits the user made before triggering regeneration.
    const CURRENT_EDITABLE_FIELDS = new Set([
      "hookTitle", "mainAngle", "coreMessage", "caption", "hashtags",
      "contentStructure", "visualDirection", "imageText",
      "outputImageTextRequirements", "outputImageTextRequirementsStructured",
      "structure", "inspiration",
      "videoConceptTitleAndThumbnailTitleIdea", "videoRawIdea",
      "mainIntegratedScenario", "thumbnailIdeaForReel",
      "narrationOrDialogueOfCharacterOrCharacters", "rawImageIdeaForFirstFrame",
      "whatHappens", "characterObjectOrEnvironmentAction",
      "cameraMovement", "speedRamp", "camera", "lens", "focalLength", "aperture",
      "visualMood", "textOnVideo", "format", "platform",
    ]);
    if (currentPost && typeof currentPost === "object") {
      for (const key of CURRENT_EDITABLE_FIELDS) {
        if (currentPost[key] !== undefined && currentPost[key] !== null) {
          current[key] = currentPost[key];
        }
      }
    }
    const currentOitrDisplay = formatOutputImageTextRequirementsForDisplay(
      current.outputImageTextRequirementsStructured ?? current.outputImageTextRequirements
    );

    // Slide-count changes are validated against the post before any AI call.
    let slideCountRequest = null;
    if (scope === "change_slide_count") {
      slideCountRequest = validateSlideCountRequest(current, newSlideCount, slideCountInstruction);
      if (!slideCountRequest.ok) {
        return NextResponse.json({ success: false, error: slideCountRequest.error }, { status: 400 });
      }
    }

    // A Custom Instruction that explicitly asks for a number of slides runs
    // through the validated slide-count workflow; any other Custom Instruction
    // keeps the carousel's slide count (lib/calendar-slide-regeneration.js).
    let effectiveScope = scope;
    let scopeNotice = null;
    if (scope === "custom_instruction") {
      const slideChange = resolveCustomInstructionSlideChange(current, customInstruction);
      if (slideChange.kind === "invalid") {
        return NextResponse.json({ success: false, error: slideChange.error }, { status: 400 });
      }
      if (slideChange.kind === "change") {
        effectiveScope = "change_slide_count";
        slideCountRequest = slideChange.request;
        scopeNotice = slideChange.notice;
      }
    }
    const brandSummary = buildBrandSummary(identity, brand);

    // ── Build AI prompt ───────────────────────────────────────────────────────
    const knowledge = await getRelevantBrandKnowledge({
      brandId: brandId,
      purpose: knowledgePurposeForScope(scope),
      query: buildPostKnowledgeQuery(current, customInstruction, enrichmentInstruction, imageTextInstruction, slideCountInstruction),
    });
    const attachmentBlockFor = (block) => withKnowledgeBlock(
      knowledge.block,
      block ? `\n=== INTERPRETED UPLOADED REFERENCE MATERIAL ===\n${block}` : null,
    );
    const attachmentBlock = attachmentBlockFor(attachmentContext.block);

    // Main Angle may change only on an explicit Custom Instruction request.
    const allowMainAngleChange = scope === "custom_instruction" && instructionRequestsMainAngleChange(customInstruction);

    const promptContext = {
      current,
      currentOitrDisplay,
      brandSummary,
      contentLanguage,
      calendarContext: calendar,
      attachmentBlock,
    };

    let userInput;
    let productAnalysis = null;

    if (effectiveScope === PRODUCT_INTRODUCTION_SCOPE) {
      // Page analysis, evidence rules and prompt (lib/product-introduction.js).
      const prepared = await prepareProductIntroduction({
        request: productRequest,
        attachments: attachmentContext.attachments || [],
        promptContext,
        attachmentBlockFor,
        resolveAttachments: (ids) => resolveCalendarAttachmentContext({
          attachmentIds: ids, brandId, mode: "post", calendarId: post.calendarId, calendarPostId: id,
        }),
        isPostReference: (a) => a.calendarPostId === id,
      });
      productAnalysis = prepared.productAnalysis;
      if (!prepared.ok) {
        return NextResponse.json({
          success: false,
          ...(prepared.code ? { code: prepared.code } : {}),
          error: prepared.error,
          productAnalysis,
        }, { status: prepared.status });
      }
      userInput = prepared.userInput;
    } else if (effectiveScope === "custom_instruction") {
      userInput = buildCustomInstructionUserInput({
        ...promptContext,
        customInstruction,
        allowMainAngleChange,
      });
    } else if (effectiveScope === "image_text_only") {
      // Normalize: accept new array guidedReasons or fall back to legacy string guidedReason
      userInput = buildImageTextOnlyUserInput({
        ...promptContext,
        guidedReasons: Array.isArray(guidedReasons) && guidedReasons.length
          ? guidedReasons
          : (guidedReason ? [guidedReason] : []),
        guidedFeatures,
        imageTextInstruction,
      });
    } else if (effectiveScope === "enrich_post") {
      userInput = buildEnrichPostUserInput({
        ...promptContext,
        enrichmentInstruction,
      });
    } else if (effectiveScope === "change_slide_count") {
      userInput = buildChangeSlideCountUserInput({
        ...promptContext,
        currentCount: slideCountRequest.currentCount,
        targetCount: slideCountRequest.targetCount,
        slideCountInstruction: slideCountRequest.instruction,
      });
    } else {
      userInput = buildVisualOrEntirePostUserInput({
        ...promptContext,
        scope,
      });
    }
 
    // ── Call AI with validation (one targeted retry) ──────────────────────
    // Parsing, slide-count agreement, the change_slide_count contract and the
    // on-image text safety net are shared with the pre-save route.
    const run = await runValidatedRegeneration({
      scope: effectiveScope,
      current,
      userInput,
      generate: async (input) => generateWithPromptTemplate({
        templateSlug: await ensurePostRegenerationTemplate(),
        variables: {},
        userInput: input,
        maxTokens: 8192,
      }),
      slideCountRequest,
      allowMainAngleChange,
      contentLanguage,
      logPrefix: "[PostRegenerate]",
    });
    if (!run.ok) {
      return NextResponse.json({
        success: false,
        ...(run.code ? { code: run.code } : {}),
        error: run.error,
        details: run.details,
        ...(productAnalysis ? { productAnalysis } : {}),
      }, { status: run.status });
    }

    // ── Slide-count change: all-or-nothing, only the slide-based fields ───────
    // Caption, hashtags, hook, angle, schedule, platform, status, format and
    // video fields are never read from the AI result or rewritten: the update
    // below carries the five slide fields and a postData that is the stored
    // postData plus those same fields.
    if (run.kind === "slide_change") {
      const result = run.result;
      const { fields } = result;
      const newMeta = {
        ...meta,
        imageText: fields.imageText,
        outputImageTextRequirements: fields.outputImageTextRequirements,
        outputImageTextRequirementsStructured: fields.outputImageTextRequirementsStructured,
      };
      // Post update and detaching of old-layout outputs commit together or not at all.
      const { updated, staleOutputs } = await prisma.$transaction(async (tx) => {
        const row = await tx.calendarPost.update({
          where: { id },
          data: {
            contentStructure: fields.contentStructure,
            visualDirection: fields.visualDirection,
            outputImageTextRequirements: fields.outputImageTextRequirements,
            postData: JSON.stringify(newMeta),
          },
        });
        const detached = await detachSlideSpecificOutputs(tx, {
          postId: id,
          brandId: post.calendar.brandId,
          previousSlideCount: slideCountRequest.currentCount,
          newSlideCount: slideCountRequest.targetCount,
        });
        return { updated: row, staleOutputs: detached };
      });
      console.log("[PostRegenerate] Saved post id:", updated.id, "scope:", scope, "applied as:", effectiveScope, "slides:", slideCountRequest.targetCount, "attempts:", run.attempts, "detached:", JSON.stringify(staleOutputs));
      return NextResponse.json({
        success: true,
        post: { ...updated, postData: undefined, ...meta, ...fields },
        scope,
        ...(effectiveScope !== scope ? { appliedAs: effectiveScope, notice: scopeNotice } : {}),
        slideCount: slideCountRequest.targetCount,
        sourceMapping: result.sourceMapping,
        staleOutputs,
        staleOutputsMessage: describeStaleOutputs(staleOutputs),
      });
    }

    const merged = run.merged;
    // Keep the displayed Image Text column in sync with regenerated OITR.
    if (scope !== "enrich_post") merged.imageText = merged.outputImageTextRequirements;

    // ── Prepare DB update ─────────────────────────────────────────────────────
    // Only scopes that actually regenerate caption/hashtags run the merge —
    // visual_only/visual_ideas_only/image_text_only promise to leave caption
    // and hashtags untouched, so re-running the merge there would risk
    // silently reformatting an old-format post's caption outside its scope.
    // Which scopes rewrite the caption, and which of those may also change the
    // hashtag list, is decided by lib/calendar-regeneration-prompt.
    const scopeTouchesCaption = scopeRewritesCaption(scope);
    let hashtags;
    let hashtagsMergedIntoCaption;
    if (scopePreservesHashtags(scope)) {
      // Enrichment rewrites the wording, never the hashtags: re-attach the
      // post's own list verbatim, with no Instagram padding.
      const preserved = preserveHashtagsInCaption(merged.caption, merged.hashtags);
      merged.caption = preserved.caption;
      hashtags = preserved.hashtags;
      hashtagsMergedIntoCaption = hashtags.length > 0;
    } else if (scopeTouchesCaption) {
      const mergeResult = mergeHashtagsIntoCaption(merged.caption, merged.hashtags, {
        platform: merged.platform,
        context: {
          brandName:              brand.name,
          mainServicesOrProducts: brand.mainServicesOrProducts,
          businessLocation:       brand.businessLocation,
          businessType:           brand.businessType,
          campaignSubject:        post.calendar?.mainMonthlySubject,
          mainAngle:              merged.mainAngle,
        },
      });
      merged.caption = mergeResult.caption;
      hashtags = mergeResult.hashtags;
      hashtagsMergedIntoCaption = hashtags.length > 0;
    } else {
      hashtags = (() => {
        const v = merged.hashtags;
        if (Array.isArray(v)) return v;
        if (typeof v === "string" && v.trim()) return v.split(/[\s,]+/).filter(Boolean);
        return [];
      })();
      hashtagsMergedIntoCaption = current.hashtagsMergedIntoCaption ?? false;
    }

    const newMeta = {
      mainAngle:   merged.mainAngle   || null,
      coreMessage: merged.coreMessage || null,
      hookTitle:   merged.hookTitle   || null,
      caption:     merged.caption     || null,
      hashtags,
      hashtagsMergedIntoCaption,
      imageText:   merged.imageText   || null,
      outputImageTextRequirements: merged.outputImageTextRequirements || null,
      outputImageTextRequirementsStructured: merged.outputImageTextRequirementsStructured || null,
      structure:   merged.structure   || null,
      inspiration: merged.inspiration || null,
      videoConceptTitleAndThumbnailTitleIdea: merged.videoConceptTitleAndThumbnailTitleIdea || null,
      videoRawIdea:           merged.videoRawIdea           || null,
      mainIntegratedScenario: merged.mainIntegratedScenario || null,
      thumbnailIdeaForReel:   merged.thumbnailIdeaForReel   || null,
      narrationOrDialogueOfCharacterOrCharacters: merged.narrationOrDialogueOfCharacterOrCharacters || null,
      rawImageIdeaForFirstFrame: merged.rawImageIdeaForFirstFrame || null,
      whatHappens:               merged.whatHappens               || null,
      characterObjectOrEnvironmentAction: merged.characterObjectOrEnvironmentAction || null,
      cameraMovement: merged.cameraMovement || null,
      speedRamp:      merged.speedRamp      || null,
      camera:         merged.camera         || null,
      lens:           merged.lens           || null,
      focalLength:    merged.focalLength    || null,
      aperture:       merged.aperture       || null,
      visualMood:     merged.visualMood     || null,
      textOnVideo:    merged.textOnVideo    || null,
      // Where the last Product Introduction got its facts (kept across later edits).
      ...(isProductIntro
        ? { productIntroduction: productAnalysis.source }
        : merged.productIntroduction ? { productIntroduction: merged.productIntroduction } : {}),
    };

    const dbData = {
      suggestedHook:           merged.hookTitle   || undefined,
      mainAngleAndCoreMessage: [merged.mainAngle, merged.coreMessage].filter(Boolean).join(". ") || undefined,
      suggestedCaption:        merged.caption     || undefined,
      hashtags:                hashtags.join(" ") || undefined,
      visualDirection:         merged.visualDirection         || undefined,
      contentStructure:        merged.contentStructure        || undefined,
      outputImageTextRequirements: merged.outputImageTextRequirements || undefined,
      postData:                JSON.stringify(newMeta),
    };

    // custom_instruction may change format — update the dedicated DB column
    if (scope === "custom_instruction" && merged.format) {
      dbData.format = merged.format;
    }

    if (isProductIntro) {
      // The post now shows a different subject: the update and the detaching
      // of image outputs made for the old version commit together or not at all.
      const { updated, staleOutputs } = await prisma.$transaction(async (tx) => {
        const row = await tx.calendarPost.update({ where: { id }, data: dbData });
        const detached = await detachSlideSpecificOutputs(tx, {
          postId: id,
          brandId: post.calendar.brandId,
          previousSlideCount: null,
          newSlideCount: null,
          reason: PRODUCT_INTRODUCTION_SCOPE,
        });
        return { updated: row, staleOutputs: detached };
      });
      console.log("[PostRegenerate] Saved post id:", updated.id, "scope:", scope, "basis:", productAnalysis.basis, "attempts:", run.attempts, "detached:", JSON.stringify(staleOutputs));
      return NextResponse.json({
        success: true,
        post: { ...updated, postData: undefined, ...newMeta, format: updated.format },
        scope,
        productAnalysis,
        staleOutputs,
        staleOutputsMessage: describeStaleOutputs(staleOutputs, { reason: PRODUCT_INTRODUCTION_SCOPE }),
      });
    }

    const updated = await prisma.calendarPost.update({ where: { id }, data: dbData });

    console.log("[PostRegenerate] Saved post id:", updated.id, "scope:", scope);

    return NextResponse.json({
      success: true,
      post: { ...updated, postData: undefined, ...newMeta, format: merged.format ?? updated.format },
      scope,
    });

  } catch (err) {
    // The shared image-text fallback could not build a structurally valid
    // result from the post's own text (see buildFallbackOutputImageTextRequirements).
    // Thrown before any write, so nothing was changed.
    if (err?.code === "CALENDAR_OUTPUT_INVALID") {
      console.error("[PostRegenerate] CALENDAR_OUTPUT_INVALID:", err.message);
      return NextResponse.json({
        success: false,
        code: "CALENDAR_OUTPUT_INVALID",
        error: "The AI response could not be validated. The post was not changed. Please try again.",
      }, { status: 422 });
    }
    console.error("[PostRegenerate] Unhandled error:", err);
    return NextResponse.json({
      success: false,
      error: "Post regeneration failed. Please try again.",
      details: err instanceof Error ? err.message : String(err),
    }, { status: 500 });
  }
}
