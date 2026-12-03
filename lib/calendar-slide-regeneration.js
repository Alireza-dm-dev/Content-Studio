// Slide-count safety for post regeneration, shared by the saved-post route
// (app/api/calendar-posts/[id]/regenerate) and the pre-save route
// (app/api/content-calendar/regenerate-post), so both apply identical rules:
//
//   • Visual Ideas Only, Entire Post, Enrich Post, Image Text Only and Custom
//     Instruction keep a carousel's slide count. The prompt states the count,
//     and the response is checked before anything is used.
//   • Custom Instruction changes the count ONLY when the instruction explicitly
//     asks for a number of slides; that request is then run through the
//     validated change_slide_count workflow (lib/calendar-slide-count.js).
//   • A response with the wrong number of slides, or fields that disagree,
//     gets ONE targeted retry that names the problems. If the retry also
//     fails, the caller returns an error and nothing is changed.
//
// Pure apart from the injected `generate` function — no DB access.

import {
  parseAiJson,
  applyScopedPostRegeneration,
} from "./calendar-regeneration-prompt.js";
import {
  parseSlideCountFromContentStructure,
  normalizeOutputImageTextRequirementsStructured,
  validateOutputImageTextRequirements,
  buildFallbackOutputImageTextRequirements,
  formatOutputImageTextRequirementsForDisplay,
} from "./calendar-post-utils.js";
import {
  isCarouselFormat,
  getPostSlideCount,
  countVisualSlideNotes,
  validateSlideCountRequest,
  buildSlideCountChangeFields,
} from "./calendar-slide-count.js";

export const MAX_REGENERATION_ATTEMPTS = 2; // first attempt + one targeted retry

// Scopes whose prompt gets the strict slide-count section (enrich_post never
// writes a slide field, so it needs no reminder — its fields are still checked).
const PINNED_SCOPES = new Set(["visual_only", "visual_ideas_only", "entire_post", "image_text_only", "custom_instruction", "product_introduction"]);
// Slide-based fields each scope may write (others are copied from the post).
const SCOPE_SLIDE_FIELDS = {
  visual_only: ["contentStructure", "visualDirection", "imageText"],
  visual_ideas_only: ["contentStructure", "visualDirection", "imageText"],
  entire_post: ["contentStructure", "visualDirection", "imageText"],
  custom_instruction: ["contentStructure", "visualDirection", "imageText"],
  product_introduction: ["contentStructure", "visualDirection", "imageText"],
  image_text_only: ["imageText"],
  enrich_post: [],
};

// ── Explicit slide-count requests in a Custom Instruction ─────────────────────

const WORD_NUMBERS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const NUM = "(\\d{1,2}|[\\u06F0-\\u06F9\\u0660-\\u0669]{1,2}|two|three|four|five|six|seven|eight|nine|ten)";
const toNumber = (raw) => {
  const lower = String(raw).toLowerCase();
  if (WORD_NUMBERS[lower]) return WORD_NUMBERS[lower];
  const ascii = lower.replace(/[۰-۹٠-٩]/g, (d) => String(d.charCodeAt(0) & 0xf));
  return parseInt(ascii, 10);
};
const REQUEST_PATTERNS = [
  new RegExp(`\\b(?:slide\\s*count|number\\s+of\\s+slides|slides?\\s+total)\\s*(?:to|of|=|:|be|is|at)?\\s*${NUM}\\b`, "gi"),
  new RegExp(`\\b(?:to|into|make\\s+it|make\\s+this|make\\s+the\\s+carousel|use|using|with|exactly|only|just|have|has|as|in|need)\\s+(?:a\\s+|an\\s+|exactly\\s+|only\\s+|just\\s+|total\\s+of\\s+)?${NUM}[\\s-]*slides?\\b`, "gi"),
  new RegExp(`\\b${NUM}[\\s-]*slides?\\s+(?:carousel|version|instead|total|in\\s+total|long|max(?:imum)?)\\b`, "gi"),
  new RegExp(`\\b${NUM}[\\s-]+slide\\s+carousel\\b`, "gi"),
  new RegExp(`(?:به|با)\\s*${NUM}\\s*اسلاید`, "g"),
];
// "Turn slide 2 into 2 slides" refers to splitting one slide, not a total.
const SLIDE_REFERENCE_BEFORE = /\bslides?\s+\d+\s*$/i;
const FORMAT_CHANGE = /\b(?:reels?|static|single[- ]image|single\s+post|video|stor(?:y|ies))\b|ریل|استوری|تک\s*تصویر/i;

/**
 * The slide total an instruction explicitly asks for.
 * Returns { count } | { ambiguous: [n, m] } | null.
 */
export function detectRequestedSlideCount(instruction) {
  const text = typeof instruction === "string" ? instruction : "";
  if (!text.trim()) return null;
  const found = new Set();
  for (const re of REQUEST_PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (SLIDE_REFERENCE_BEFORE.test(text.slice(Math.max(0, m.index - 30), m.index))) continue;
      const n = toNumber(m[1]);
      if (Number.isInteger(n) && n > 0) found.add(n);
    }
  }
  if (!found.size) return null;
  // Any other "N slides" mention (except "from N slides") makes the total unclear.
  for (const m of text.matchAll(new RegExp(`\\b${NUM}[\\s-]*slides?\\b`, "gi"))) {
    if (/\bfrom\s+$/i.test(text.slice(Math.max(0, m.index - 6), m.index))) continue;
    const n = toNumber(m[1]);
    if (Number.isInteger(n) && n > 0) found.add(n);
  }
  if (found.size > 1) return { ambiguous: [...found].sort((a, b) => a - b) };
  return { count: [...found][0] };
}

/**
 * Decides whether a Custom Instruction on this post is an explicit slide-count
 * change. Returns { kind: "none" } | { kind: "change", request, notice } |
 * { kind: "invalid", error }.
 */
export function resolveCustomInstructionSlideChange(post, instruction) {
  if (!isCarouselFormat(post?.format)) return { kind: "none" };
  if (FORMAT_CHANGE.test(instruction || "")) return { kind: "none" };
  const detected = detectRequestedSlideCount(instruction);
  if (!detected) return { kind: "none" };
  if (detected.ambiguous) {
    return {
      kind: "invalid",
      error: `Your instruction mentions more than one slide count (${detected.ambiguous.join(" and ")}). Say exactly how many slides you want, or use "Change slide count".`,
    };
  }
  const currentCount = getPostSlideCount(post);
  if (currentCount > 0 && detected.count === currentCount) return { kind: "none" };
  const request = validateSlideCountRequest(post, detected.count, instruction);
  if (!request.ok) return { kind: "invalid", error: request.error };
  return {
    kind: "change",
    request,
    notice: `Your instruction asked for ${detected.count} slides, so the validated slide-count workflow was used: content structure, per-slide visual notes and image text were restructured. Caption, hashtags and other fields were not changed — run any other changes as a separate Custom Instruction.`,
  };
}

// ── Prompt section and response validation ────────────────────────────────────

export function buildSlideCountPinBlock(count, scope) {
  const fields = scope === "image_text_only"
    ? "`outputImageTextRequirementsStructured.slides` (slideNumber 1 to " + count + ")"
    : "`contentStructure` (Slide 1 to Slide " + count + "), the per-slide notes in `visualDirection` (Slide 1 to Slide " + count + ") and `outputImageTextRequirementsStructured.slides` (slideNumber 1 to " + count + ")";
  return [
    "=== CAROUSEL SLIDE COUNT (STRICT — machine-checked) ===",
    `This carousel has exactly ${count} slides and must keep exactly ${count} slides.`,
    `Every slide-based field you return must describe the same ${count} slides: ${fields}.`,
    "Never add, remove, merge or split slides, and never mention other slide numbers as extra slides. A response with a different number of slides is rejected.",
  ].join("\n");
}

/**
 * Checks that a post's slide-based fields describe `targetCount` slides.
 * `fields` limits which fields are checked; `original` lets fields that were
 * left untouched and were already inconsistent (legacy data) pass unchanged.
 */
export function validateSlideAgreement({ post, targetCount, fields = ["contentStructure", "visualDirection", "imageText"], original = null }) {
  const problems = [];
  const unchanged = (key) => original && JSON.stringify(post[key] ?? null) === JSON.stringify(original[key] ?? null);

  if (fields.includes("contentStructure")) {
    const n = parseSlideCountFromContentStructure(post.contentStructure);
    if (n !== targetCount && !unchanged("contentStructure")) {
      problems.push(`contentStructure describes ${n || "no recognisable"} slides; it must list Slide 1 to Slide ${targetCount}.`);
    }
  }
  if (fields.includes("visualDirection")) {
    const n = countVisualSlideNotes(post.visualDirection);
    const legacy = original && unchanged("visualDirection") && countVisualSlideNotes(original.visualDirection) !== targetCount;
    if (n > 0 && n !== targetCount && !legacy) {
      problems.push(`visualDirection has per-slide notes for ${n} slides; it must have notes for Slide 1 to Slide ${targetCount} (or no per-slide notes).`);
    }
  }
  if (fields.includes("imageText")) {
    const structured =
      normalizeOutputImageTextRequirementsStructured(post.outputImageTextRequirementsStructured) ||
      normalizeOutputImageTextRequirementsStructured(post.outputImageTextRequirements);
    const legacy = original
      && unchanged("outputImageTextRequirementsStructured")
      && unchanged("outputImageTextRequirements")
      && (() => {
        const o = normalizeOutputImageTextRequirementsStructured(original.outputImageTextRequirementsStructured ?? original.outputImageTextRequirements);
        return o?.type !== "carousel" || o.slides.length !== targetCount;
      })();
    if (structured && !legacy) {
      if (structured.type !== "carousel") {
        problems.push(`outputImageTextRequirementsStructured must be { type: "carousel", slides: [...] } with ${targetCount} slides.`);
      } else if (structured.slides.length !== targetCount) {
        problems.push(`outputImageTextRequirementsStructured has ${structured.slides.length} slides; it must have exactly ${targetCount} (slideNumber 1 to ${targetCount}).`);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

export function buildRetryFeedback(problems, targetCount) {
  return [
    "",
    "=== YOUR PREVIOUS RESPONSE WAS REJECTED — FIX THESE PROBLEMS ===",
    ...problems.map((p) => `- ${p}`),
    targetCount
      ? `Return the complete JSON again in the same format. It must describe exactly ${targetCount} slides, numbered 1 to ${targetCount}, consistently in every slide-based field.`
      : "Return the complete JSON again in the same format, with every slide-based field describing the same slides.",
  ].join("\n");
}

// ── The regeneration run ──────────────────────────────────────────────────────

const fail = (status, error, details, code) => ({ ok: false, status, error, details, ...(code ? { code } : {}) });

/**
 * Runs the AI call(s) for one regeneration and returns validated output.
 *   { ok: true, kind: "slide_change", result, attempts }
 *   { ok: true, kind: "merged", merged, attempts }
 *   { ok: false, status, error, details }   — nothing may be written
 */
export async function runValidatedRegeneration({
  scope,
  current,
  userInput,
  generate,
  slideCountRequest = null,
  allowMainAngleChange = false,
  contentLanguage,
  logPrefix = "[Regenerate]",
}) {
  const carouselTarget = scope !== "change_slide_count" && isCarouselFormat(current.format) ? getPostSlideCount(current) : 0;
  const baseInput = carouselTarget >= 2 && PINNED_SCOPES.has(scope)
    ? `${userInput}\n\n${buildSlideCountPinBlock(carouselTarget, scope)}`
    : userInput;
  let input = baseInput;
  let lastProblems = [];

  for (let attempt = 1; attempt <= MAX_REGENERATION_ATTEMPTS; attempt++) {
    const isLast = attempt === MAX_REGENERATION_ATTEMPTS;

    let aiResult;
    try {
      aiResult = await generate(input);
    } catch (err) {
      return fail(500, "AI generation failed. Please try again.", err?.message);
    }

    let aiPost;
    try {
      const raw = aiResult.raw ?? (typeof aiResult.content === "string" ? aiResult.content : JSON.stringify(aiResult.content));
      const parsed = parseAiJson(raw);
      aiPost = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!aiPost || typeof aiPost !== "object") throw new Error("AI response was not a JSON object.");
    } catch (err) {
      if (isLast) return fail(500, "AI could not regenerate this post. Please try again.", err?.message);
      lastProblems = ["The response was not valid JSON. Return only the JSON object, with no markdown or commentary."];
      input = baseInput + buildRetryFeedback(lastProblems, slideCountRequest?.targetCount ?? carouselTarget);
      continue;
    }

    // Explicit slide-count change — strict, all-or-nothing.
    if (scope === "change_slide_count") {
      const result = buildSlideCountChangeFields({
        aiPost,
        targetCount: slideCountRequest.targetCount,
        currentCount: slideCountRequest.currentCount,
        instruction: slideCountRequest.instruction,
        current,
      });
      if (result.ok) return { ok: true, kind: "slide_change", result, attempts: attempt };
      console.log(`${logPrefix} change_slide_count attempt ${attempt} rejected:`, result.details ?? result.error);
      if (isLast) {
        return fail(422, `${result.error} The post was not changed. Please try again.`, result.details ?? result.error);
      }
      lastProblems = [result.details && result.details !== result.error ? `${result.error} ${result.details}` : result.error];
      input = baseInput + buildRetryFeedback(lastProblems, slideCountRequest.targetCount);
      continue;
    }

    const merged = applyScopedPostRegeneration(current, aiPost, scope, { allowMainAngleChange });

    // Slide agreement for carousels (skipped when a Custom Instruction turned
    // the post into a non-carousel format).
    // A carousel whose slide count cannot be determined (no recognisable
    // structure) is left to the on-image text safety net below, as before.
    const targetCount = isCarouselFormat(merged.format)
      ? carouselTarget || parseSlideCountFromContentStructure(merged.contentStructure)
      : 0;
    if (targetCount >= 2) {
      const check = validateSlideAgreement({
        post: merged,
        targetCount,
        fields: SCOPE_SLIDE_FIELDS[scope] ?? SCOPE_SLIDE_FIELDS.entire_post,
        original: carouselTarget ? current : null,
      });
      if (!check.ok) {
        console.log(`${logPrefix} ${scope} attempt ${attempt} slide check failed:`, check.problems.join(" | "));
        if (isLast) {
          return fail(
            422,
            `The AI response did not keep the carousel slides consistent (${check.problems[0]}) even after a retry. The post was not changed. Please try again.`,
            check.problems.join(" "),
            "SLIDE_COUNT_MISMATCH",
          );
        }
        lastProblems = check.problems;
        input = baseInput + buildRetryFeedback(lastProblems, targetCount);
        continue;
      }
    }

    // On-image text quality safety net (unchanged behaviour): enrichment never
    // touches image text; otherwise normalize, validate against the post's own
    // structure and fall back to a derived object when it is unusable. The
    // fallback is built from contentStructure, so it keeps the slide count.
    if (scope !== "enrich_post") {
      const candidateStructured =
        normalizeOutputImageTextRequirementsStructured(merged.outputImageTextRequirementsStructured) ||
        normalizeOutputImageTextRequirementsStructured(merged.outputImageTextRequirements);
      const oitrCheck = validateOutputImageTextRequirements({
        format: merged.format,
        contentStructure: merged.contentStructure,
        outputImageTextRequirementsStructured: candidateStructured,
        outputImageTextRequirements: null,
      });
      let finalOitrStructured = candidateStructured;
      if (!oitrCheck.valid) {
        console.log(`${logPrefix} outputImageTextRequirements validation failed (${oitrCheck.reason}), applying fallback`);
        finalOitrStructured = buildFallbackOutputImageTextRequirements({
          format: merged.format,
          contentStructure: merged.contentStructure,
          hookTitle: merged.hookTitle,
          coreMessage: merged.coreMessage,
          mainAngle: merged.mainAngle,
          caption: merged.caption,
        }, { contentLanguage });
      }
      merged.outputImageTextRequirementsStructured = finalOitrStructured;
      merged.outputImageTextRequirements = formatOutputImageTextRequirementsForDisplay(finalOitrStructured) || "";
    }

    return { ok: true, kind: "merged", merged, attempts: attempt };
  }
  return fail(422, "The AI response could not be validated. The post was not changed. Please try again.", lastProblems.join(" "));
}
