import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser, getBrandCalendarAccess } from "@/lib/auth";
import { generateWithPromptTemplate } from "@/lib/ai";
import { ensurePostRegenerationTemplate } from "@/lib/post-regeneration-template";
import { resolveCalendarAttachmentContext } from "@/lib/calendar-attachment-context";
import { getRelevantBrandKnowledge, knowledgePurposeForScope, buildPostKnowledgeQuery, withKnowledgeBlock } from "@/lib/brand-knowledge";
import { normalizeLanguageCode } from "@/lib/content-language";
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
import { validateSlideCountRequest } from "@/lib/calendar-slide-count";
import { runValidatedRegeneration, resolveCustomInstructionSlideChange } from "@/lib/calendar-slide-regeneration";

// ── Scope validation ──────────────────────────────────────────────────────────
// Scope → allowed updatable fields, merge policy, and all prompt assembly live
// in lib/calendar-regeneration-prompt.js (shared with the saved-post route).

const VALID_SCOPES = Object.keys(SCOPE_FIELDS);

// ── POST /api/content-calendar/regenerate-post ────────────────────────────────
// Regenerates an unsaved calendar post during the Review Calendar step.
// Accepts the full post object inline — does not load from or write to DB.
export async function POST(request) {
  console.log("[RegeneratePost] POST /api/content-calendar/regenerate-post");

  // ── 1. Authenticate ────────────────────────────────────────────────────────
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ success: false, error: "Authentication required" }, { status: 401 });
  }

  try {
    // ── 2. Parse request body ────────────────────────────────────────────────
    let body;
    try { body = await request.json(); }
    catch (e) {
      return NextResponse.json(
        { success: false, error: "Invalid request body.", details: e.message },
        { status: 400 }
      );
    }

    // ── 3. Validate required fields ──────────────────────────────────────────
    const { post, brandId, calendarContext, scope = "visual_only", customInstruction, guidedReason, guidedReasons, guidedFeatures, imageTextInstruction, enrichmentInstruction, newSlideCount, slideCountInstruction, attachmentIds } = body;

    if (!post || typeof post !== "object") {
      return NextResponse.json(
        { success: false, error: "post is required." },
        { status: 400 }
      );
    }
    if (!brandId) {
      return NextResponse.json(
        { success: false, error: "brandId is required." },
        { status: 400 }
      );
    }

    // ── 4. Authorize brand access ────────────────────────────────────────────
    const access = await getBrandCalendarAccess(brandId);
    if (!access.allowed) {
      return NextResponse.json({ success: false, error: access.error }, { status: access.status });
    }

    // ── 5. Resolve calendar attachment context (creation mode) ───────────────
    const attachmentContext = await resolveCalendarAttachmentContext({
      attachmentIds,
      brandId,
      mode: "creation",
    });

    if (!attachmentContext.ok) {
      return NextResponse.json(
        { success: false, error: attachmentContext.error },
        { status: attachmentContext.status }
      );
    }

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

    // ── Load brand and identity from DB ───────────────────────────────────────
    const [brand, identity] = await Promise.all([
      prisma.brand.findUnique({ where: { id: brandId } }),
      prisma.brandIdentity.findFirst({ where: { brandId }, orderBy: { createdAt: "desc" } }),
    ]);

    if (!brand) {
      return NextResponse.json({ success: false, error: "Brand not found." }, { status: 404 });
    }

    const contentLanguage = normalizeLanguageCode(brand.contentLanguage);

    // ── Use the inline post directly — no DB lookup or postData merge needed ──
    const current = post;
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

    // Same rule as the saved-post route: an explicit slide total in a Custom
    // Instruction uses the validated slide-count workflow.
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
    const attachmentBlock = withKnowledgeBlock(
      knowledge.block,
      attachmentContext.block
        ? `\n=== INTERPRETED UPLOADED REFERENCE MATERIAL ===\n${attachmentContext.block}`
        : null,
    );

    // Main Angle may change only on an explicit Custom Instruction request.
    const allowMainAngleChange = scope === "custom_instruction" && instructionRequestsMainAngleChange(customInstruction);

    const promptContext = {
      current,
      currentOitrDisplay,
      brandSummary,
      contentLanguage,
      calendarContext,
      attachmentBlock,
    };

    let userInput;

    if (effectiveScope === "custom_instruction") {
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

    // ── Call AI with validation (one targeted retry) — shared with the saved route ──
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
      logPrefix: "[RegeneratePost]",
    });
    if (!run.ok) {
      return NextResponse.json({
        success: false,
        ...(run.code ? { code: run.code } : {}),
        error: run.error,
        details: run.details,
      }, { status: run.status });
    }

    // ── Slide-count change: all-or-nothing, only the slide-based fields ───────
    // Everything else on the inline post (caption, hashtags, hook, angle,
    // schedule, platform, status, format, video fields) is returned untouched.
    if (run.kind === "slide_change") {
      return NextResponse.json({
        success: true,
        post: { ...current, ...run.result.fields },
        scope,
        ...(effectiveScope !== scope ? { appliedAs: effectiveScope, notice: scopeNotice } : {}),
        slideCount: slideCountRequest.targetCount,
        sourceMapping: run.result.sourceMapping,
      });
    }

    const merged = run.merged;

    // ── Normalize hashtags ────────────────────────────────────────────────────
    // Only scopes that actually regenerate caption/hashtags run the merge —
    // visual_only/visual_ideas_only/image_text_only promise to leave caption
    // and hashtags untouched, so re-running the merge there would risk
    // silently reformatting an old-format post's caption outside its scope.
    // Which scopes rewrite the caption, and which of those may also change the
    // hashtag list, is decided by lib/calendar-regeneration-prompt.
    const scopeTouchesCaption = scopeRewritesCaption(scope);
    if (scopePreservesHashtags(scope)) {
      // Enrichment rewrites the wording, never the hashtags: re-attach the
      // post's own list verbatim, with no Instagram padding.
      const preserved = preserveHashtagsInCaption(merged.caption, merged.hashtags);
      merged.caption = preserved.caption;
      merged.hashtags = preserved.hashtags;
      merged.hashtagsMergedIntoCaption = preserved.hashtags.length > 0;
    } else if (scopeTouchesCaption) {
      const mergeResult = mergeHashtagsIntoCaption(merged.caption, merged.hashtags, {
        platform: merged.platform,
        context: {
          brandName:              brand.name,
          mainServicesOrProducts: brand.mainServicesOrProducts,
          businessLocation:       brand.businessLocation,
          businessType:           brand.businessType,
          campaignSubject:        calendarContext?.mainMonthlySubject,
          mainAngle:              merged.mainAngle,
        },
      });
      merged.caption = mergeResult.caption;
      merged.hashtags = mergeResult.hashtags;
      merged.hashtagsMergedIntoCaption = mergeResult.hashtags.length > 0;
    } else {
      merged.hashtags = (() => {
        const v = merged.hashtags;
        if (Array.isArray(v)) return v;
        if (typeof v === "string" && v.trim()) return v.split(/[\s,]+/).filter(Boolean);
        return [];
      })();
      merged.hashtagsMergedIntoCaption = current.hashtagsMergedIntoCaption ?? false;
    }

    // ── Return regenerated post — no DB write ─────────────────────────────────
    console.log("[RegeneratePost] Done. scope:", scope, "postNumber:", merged.postNumber);
    return NextResponse.json({ success: true, post: merged, scope });

  } catch (err) {
    // The shared image-text fallback could not build a structurally valid
    // result from the post's own text (see buildFallbackOutputImageTextRequirements).
    // Thrown before any write, so nothing was changed.
    if (err?.code === "CALENDAR_OUTPUT_INVALID") {
      console.error("[RegeneratePost] CALENDAR_OUTPUT_INVALID:", err.message);
      return NextResponse.json({
        success: false,
        code: "CALENDAR_OUTPUT_INVALID",
        error: "The AI response could not be validated. The post was not changed. Please try again.",
      }, { status: 422 });
    }
    console.error("[RegeneratePost] Unhandled error:", err);
    return NextResponse.json({
      success: false,
      error: "Post regeneration failed. Please try again.",
      details: err instanceof Error ? err.message : String(err),
    }, { status: 500 });
  }
}
