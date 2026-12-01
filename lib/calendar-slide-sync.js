// Keeps a carousel's slide-based fields in step when the user changes the
// number of slides by editing Content Structure by hand.
//
// Pure and client-safe: used by the saved-post PATCH route (which also detaches
// stale image outputs in the same transaction) and by the unsaved calendar
// review table.
//
// Rules
//   • Slides are matched old → new by their Content Structure text first, then
//     by position, so deleting or reordering a slide keeps each slide's own
//     visual note and on-image text.
//   • Slides beyond the new count are removed; new slides get starter content
//     derived only from the user's own Content Structure entry (never invented)
//     and are listed for review.
//   • Visual Direction / Image Text the user edited in the same save are kept
//     when they already describe the new number of slides; when they do not,
//     the edit is refused with a clear message instead of being overwritten.

import {
  parseSlideCountFromContentStructure,
  normalizeOutputImageTextRequirementsStructured,
  formatOutputImageTextRequirementsForDisplay,
  parseImageTextAny,
} from "./calendar-post-utils.js";
import {
  isCarouselFormat,
  getPostSlideCount,
  extractSourceSlides,
  extractOverallVisualDirection,
  countVisualSlideNotes,
  MIN_SLIDE_COUNT,
  MAX_SLIDE_COUNT,
} from "./calendar-slide-count.js";

const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const key = (v) => clean(v).toLowerCase();

function oitrOf(post) {
  return normalizeOutputImageTextRequirementsStructured(post?.outputImageTextRequirementsStructured)
    || normalizeOutputImageTextRequirementsStructured(post?.outputImageTextRequirements);
}

/** Splits a structure entry ("Role — detail", "Role: detail") into head + detail. */
function splitEntry(entry) {
  const text = clean(entry);
  const m = /^(.{2,80}?)\s*(?:[—–]|\s-\s|:)\s*(.+)$/.exec(text);
  return m ? { head: m[1].trim(), detail: m[2].trim() } : { head: text.slice(0, 80), detail: text.length > 80 ? text : "" };
}

/** Maps every new slide number to an old slide number (or null). */
function mapSlides(oldSlides, newSlides) {
  const used = new Set();
  const map = new Map();
  const byText = new Map();
  for (const s of oldSlides) if (s.structure && !byText.has(key(s.structure))) byText.set(key(s.structure), s.slideNumber);
  for (const s of newSlides) {
    const match = byText.get(key(s.structure));
    if (match && !used.has(match)) { map.set(s.slideNumber, match); used.add(match); }
  }
  for (const s of newSlides) {
    if (map.has(s.slideNumber)) continue;
    const positional = oldSlides.find((o) => o.slideNumber === s.slideNumber);
    if (positional && !used.has(positional.slideNumber)) {
      map.set(s.slideNumber, positional.slideNumber);
      used.add(positional.slideNumber);
    } else {
      map.set(s.slideNumber, null);
    }
  }
  return map;
}

/**
 * previous: the saved (or current) post; next: the edited draft.
 * Returns
 *   { kind: "unchanged" }
 *   { kind: "synced", fields, summary }
 *   { kind: "conflict", error }
 */
export function syncSlideFieldsForEdit({ previous, next }) {
  if (!isCarouselFormat(next?.format)) return { kind: "unchanged" };
  const newCount = parseSlideCountFromContentStructure(next.contentStructure);
  const previousCount = isCarouselFormat(previous?.format) ? getPostSlideCount(previous) : 0;
  const structureChanged = clean(next.contentStructure) !== clean(previous?.contentStructure);

  if (!structureChanged || newCount === previousCount) return { kind: "unchanged" };
  if (newCount < MIN_SLIDE_COUNT) {
    return { kind: "conflict", error: `A carousel needs at least ${MIN_SLIDE_COUNT} slides. Write the Content Structure as "Slide 1: …", "Slide 2: …" (one line per slide).` };
  }
  if (newCount > MAX_SLIDE_COUNT) {
    return { kind: "conflict", error: `A carousel can have at most ${MAX_SLIDE_COUNT} slides; the Content Structure now lists ${newCount}.` };
  }
  if (!previousCount) return { kind: "unchanged" }; // nothing slide-based to keep in step

  const oldSlides = extractSourceSlides(previous);
  const newSlides = extractSourceSlides({ ...next, format: next.format, visualDirection: "", outputImageTextRequirements: "", outputImageTextRequirementsStructured: null });
  const mapping = mapSlides(oldSlides, newSlides);
  const oldBy = new Map(oldSlides.map((s) => [s.slideNumber, s]));
  const summary = {
    previousCount,
    newCount,
    kept: [],
    added: [],
    removed: [],
    derivedVisual: [],
    derivedImageText: [],
    userVisualKept: false,
    userImageTextKept: false,
  };
  for (const [to, from] of mapping) (from ? summary.kept.push({ slide: to, from }) : summary.added.push(to));
  const usedOld = new Set([...mapping.values()].filter(Boolean));
  summary.removed = oldSlides.map((s) => s.slideNumber).filter((n) => !usedOld.has(n));

  const fields = {};

  // ── Visual Direction ────────────────────────────────────────────────────────
  const visualEdited = clean(next.visualDirection) !== clean(previous.visualDirection);
  if (visualEdited) {
    const notes = countVisualSlideNotes(next.visualDirection);
    if (notes && notes !== newCount) {
      return {
        kind: "conflict",
        error: `Visual Direction has notes for ${notes} slides, but Content Structure now has ${newCount}. Update the per-slide notes to match, or undo your Visual Direction edit so it can be synced automatically.`,
      };
    }
    fields.visualDirection = next.visualDirection;
    summary.userVisualKept = true;
  } else if (countVisualSlideNotes(previous.visualDirection) > 0) {
    const lines = [];
    const overall = extractOverallVisualDirection(previous.visualDirection);
    if (overall) lines.push(overall);
    for (const s of newSlides) {
      const from = mapping.get(s.slideNumber);
      const note = from ? oldBy.get(from)?.visual : null;
      if (note) {
        lines.push(`Slide ${s.slideNumber}: ${note}`);
      } else {
        summary.derivedVisual.push(s.slideNumber);
        lines.push(`Slide ${s.slideNumber}: Same visual system as the other slides, showing: ${splitEntry(s.structure).head || "this slide's point"}.`);
      }
    }
    fields.visualDirection = lines.join("\n");
  } else {
    fields.visualDirection = previous.visualDirection ?? "";
  }

  // ── Image Text ──────────────────────────────────────────────────────────────
  const previousStructured = oitrOf(previous);
  const previousDisplay = formatOutputImageTextRequirementsForDisplay(previousStructured) || "";
  const imageTextEdited = clean(next.imageText) !== clean(previous.imageText);
  if (imageTextEdited) {
    const parsed = parseImageTextAny(next.imageText);
    if (parsed?.type !== "carousel" || parsed.slides.length !== newCount) {
      const has = parsed?.type === "carousel" ? `${parsed.slides.length} slides` : "no recognisable slide layout";
      return {
        kind: "conflict",
        error: `Image Text has ${has}, but Content Structure now has ${newCount} slides. Write Image Text for Slide 1 to Slide ${newCount}, or undo your Image Text edit so it can be synced automatically.`,
      };
    }
    fields.outputImageTextRequirementsStructured = parsed;
    fields.outputImageTextRequirements = formatOutputImageTextRequirementsForDisplay(parsed) || "";
    fields.imageText = next.imageText;
    summary.userImageTextKept = true;
  } else {
    // A hand-written Image Text that differs from the structured copy is the
    // user's own layout: sync from it, or refuse if it cannot be read as slides.
    const handWritten = clean(previous.imageText) && clean(previous.imageText) !== clean(previousDisplay);
    const source = handWritten ? parseImageTextAny(previous.imageText) : previousStructured;
    if (handWritten && source?.type !== "carousel") {
      return {
        kind: "conflict",
        error: `Your hand-written Image Text can't be matched to ${newCount} slides automatically. Update it for Slide 1 to Slide ${newCount} in the same edit.`,
      };
    }
    if (source?.type === "carousel") {
      const oldFields = new Map(source.slides.map((s) => [s.slideNumber, s]));
      const slides = newSlides.map((s) => {
        const from = mapping.get(s.slideNumber);
        const old = from ? oldFields.get(from) : null;
        if (old?.fields && Object.keys(old.fields).length) {
          return { slideNumber: s.slideNumber, slideRole: old.slideRole ?? s.role ?? null, fields: old.fields };
        }
        summary.derivedImageText.push(s.slideNumber);
        const { head, detail } = splitEntry(s.structure);
        return {
          slideNumber: s.slideNumber,
          slideRole: s.role ?? null,
          fields: { main_headline: head || `Slide ${s.slideNumber}`, ...(detail ? { supporting_text: detail.slice(0, 200) } : {}) },
        };
      });
      const structured = normalizeOutputImageTextRequirementsStructured({ type: "carousel", slides });
      if (!structured || structured.slides.length !== newCount) {
        return { kind: "conflict", error: `Image Text could not be updated to ${newCount} slides. Edit it for Slide 1 to Slide ${newCount} and save again.` };
      }
      const display = formatOutputImageTextRequirementsForDisplay(structured) || "";
      fields.outputImageTextRequirementsStructured = structured;
      fields.outputImageTextRequirements = display;
      fields.imageText = display;
    } else {
      fields.outputImageTextRequirementsStructured = previousStructured ?? null;
      fields.outputImageTextRequirements = previous.outputImageTextRequirements ?? "";
      fields.imageText = next.imageText ?? "";
    }
  }

  return { kind: "synced", fields, summary };
}

/** One-line, user-facing description of a sync. */
export function describeSlideSync(summary) {
  if (!summary) return "";
  const list = (ns) => ns.join(", ");
  const parts = [`Slides changed from ${summary.previousCount} to ${summary.newCount}.`];
  if (summary.removed.length) parts.push(`Removed slide${summary.removed.length > 1 ? "s" : ""} ${list(summary.removed)} (old numbering).`);
  const review = [...new Set([...summary.derivedVisual, ...summary.derivedImageText])].sort((a, b) => a - b);
  if (review.length) parts.push(`Slide${review.length > 1 ? "s" : ""} ${list(review)} got starter visual notes / image text from your Content Structure — please review.`);
  if (summary.userVisualKept) parts.push("Your Visual Direction edit was kept.");
  if (summary.userImageTextKept) parts.push("Your Image Text edit was kept.");
  return parts.join(" ");
}
