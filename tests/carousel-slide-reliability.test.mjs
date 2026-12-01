// Task 3 — carousel slide-count reliability, end to end through the real
// routes (prisma, auth and AI mocked; an in-memory post with transaction
// rollback stands in for the DB):
//   explicit changes 5→3, 3→5, 2→10 · every regeneration mode keeps the count ·
//   Custom Instruction slide totals · retry + error on bad AI output (saved and
//   unsaved routes) · manual edits sync / refuse conflicts / stay atomic ·
//   single-slide image prompts (isolation, validation, 4:5) · parser + legacy.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

import {
  normalizePost,
  parseSlideCountFromContentStructure,
  formatOutputImageTextRequirementsForDisplay,
} from "../lib/calendar-post-utils.js";
import { inspectCarouselSlides, getPostSlideCount } from "../lib/calendar-slide-count.js";

const clone = (v) => JSON.parse(JSON.stringify(v));

// ── Fixtures ──────────────────────────────────────────────────────────────────
const ROLES = ["Hook", "Cost", "Payback", "Proof", "CTA", "Bonus", "FAQ", "Steps", "Myth", "Offer"];
const structureOf = (n, label = "Point") => Array.from({ length: n }, (_, i) => `Slide ${i + 1}: ${ROLES[i]} — ${label} ${i + 1} detail`).join("\n");
const visualOf = (n, label = "Scene") => ["Warm palette, bold type.", ...Array.from({ length: n }, (_, i) => `Slide ${i + 1}: ${label} ${i + 1}`)].join("\n");
const oitrOf = (n, prefix = "H") => ({
  type: "carousel",
  slides: Array.from({ length: n }, (_, i) => ({
    slideNumber: i + 1,
    slideRole: ROLES[i],
    fields: { main_headline: `${prefix}${i + 1} headline`, supporting_text: `${prefix}${i + 1} supporting detail` },
  })),
});

function postRow(n) {
  const oitr = oitrOf(n);
  const display = formatOutputImageTextRequirementsForDisplay(oitr);
  return {
    id: "p1", calendarId: "c1", postNumber: 1, date: "2026-11-02", platform: "Instagram", format: "Carousel", status: "draft",
    suggestedHook: "Solar cuts bills", suggestedCaption: "Book a survey today. #solar",
    mainAngleAndCoreMessage: "education. Solar pays back", hashtags: "#solar",
    contentStructure: structureOf(n), visualDirection: visualOf(n), outputImageTextRequirements: display,
    postData: JSON.stringify({
      hookTitle: "Solar cuts bills", caption: "Book a survey today. #solar", mainAngle: "education",
      coreMessage: "Solar pays back", hashtags: ["#solar"], imageText: display,
      outputImageTextRequirements: display, outputImageTextRequirementsStructured: oitr,
    }),
  };
}

// AI reply for the slide-count workflow: `sources[i]` = original slides feeding new slide i+1.
const slideChangeReply = (sources, label = "New") => JSON.stringify({
  postNumber: 1,
  overallVisualDirection: "Warm palette, bold type.",
  slides: sources.map((src, i) => ({
    slideNumber: i + 1, sourceSlides: src, slideRole: ROLES[i],
    contentStructure: `${label} content for slide ${i + 1}`,
    visualDirection: `${label} visual ${i + 1}`,
    fields: { main_headline: `${label} headline ${i + 1}`, supporting_text: `${label} support ${i + 1}` },
  })),
});
// AI reply for the other scopes, describing `n` slides.
const regenReply = (n, extra = {}) => JSON.stringify({
  postNumber: 1,
  hookTitle: "Regenerated hook", caption: "Regenerated caption with a CTA: book now.", coreMessage: "Regenerated core",
  contentStructure: structureOf(n, "Regen"), visualDirection: visualOf(n, "Regen scene"),
  outputImageTextRequirementsStructured: oitrOf(n, "R"),
  ...extra,
});

// ── Mocks ─────────────────────────────────────────────────────────────────────
const state = { post: null, media: [], prompts: [], cvds: [], writes: [], replies: [], aiCalls: [], txFail: false };

function snapshot() { return clone({ post: state.post, media: state.media, prompts: state.prompts, cvds: state.cvds }); }
function restore(s) { Object.assign(state, s); }

const txApi = () => ({
  calendarPost: {
    update: async ({ data }) => {
      if (state.txFail) throw new Error("disk I/O error");
      state.writes.push("tx.calendarPost.update");
      Object.assign(state.post, data);
      return clone(state.post);
    },
  },
  generatedMedia: {
    findMany: async ({ where }) => state.media.filter((m) => m.calendarPostId === where.calendarPostId && m.mediaType === where.mediaType),
    update: async ({ where, data }) => Object.assign(state.media.find((m) => m.id === where.id), data),
  },
  generatedPrompt: {
    findMany: async ({ where }) => state.prompts.filter((p) => p.calendarPostId === where.calendarPostId && p.type === where.type),
    update: async ({ where, data }) => Object.assign(state.prompts.find((p) => p.id === where.id), data),
  },
  combinedVisualDirection: {
    updateMany: async ({ where, data }) => {
      const hits = state.cvds.filter((c) => c.calendarPostId === where.calendarPostId);
      hits.forEach((c) => Object.assign(c, data));
      return { count: hits.length };
    },
  },
});

mock.module("@/lib/prisma", {
  exports: {
    prisma: {
      calendarPost: {
        findUnique: async () => (state.post ? { ...clone(state.post), calendar: { brandId: "b1", status: "draft", mainMonthlySubject: "Solar month", mainGoal: "", mainOfferOrMessage: "" } } : null),
        update: async ({ data }) => { state.writes.push("calendarPost.update"); Object.assign(state.post, data); return clone(state.post); },
      },
      $transaction: async (fn) => {
        const before = snapshot();
        try { return await fn(txApi()); } catch (err) { restore(before); throw err; }
      },
      uploadedFile: { findMany: async () => [] },
      brand: { findUnique: async () => ({ id: "b1", name: "SunCo", contentLanguage: "en" }) },
      brandIdentity: { findFirst: async () => ({ id: "i1", jsonOutput: "{}" }) },
      contentCalendar: { findUnique: async () => ({ id: "c1", brandId: "b1", mainMonthlySubject: "Solar month" }) },
      generatedPrompt: { create: async ({ data }) => ({ id: "g-new", ...data }) },
      combinedVisualDirection: { findUnique: async () => null },
      referenceImageAnalysis: { findUnique: async () => null },
      promptTemplate: { findUnique: async () => ({ id: "t1" }) },
    },
  },
});
const realKnowledge = await import("../lib/brand-knowledge.js");
mock.module("@/lib/brand-knowledge", { exports: { ...realKnowledge, getRelevantBrandKnowledge: async () => ({ block: "" }) } });
mock.module("@/lib/auth", {
  exports: {
    getCurrentUser: async () => ({ id: "u1", role: "admin" }),
    getBrandCalendarAccess: async () => ({ allowed: true, isAdmin: true, status: 200 }),
  },
});
mock.module("@/lib/brand-access", {
  exports: { requireResourceBrandAccess: async () => ({ ok: true, user: { id: "u1", role: "admin" }, status: 200 }) },
});
mock.module("@/lib/calendar-attachment-context", {
  exports: { resolveCalendarAttachmentContext: async () => ({ ok: true, block: "", attachmentIds: [], attachmentCount: 0, wasTruncated: false, attachments: [] }) },
});
mock.module("@/lib/post-regeneration-template", { exports: { ensurePostRegenerationTemplate: async () => "post-regeneration" } });
mock.module("@/lib/ai", {
  exports: {
    generateWithPromptTemplate: async (opts) => {
      state.aiCalls.push(opts);
      if (opts.templateSlug === "image-prompt-from-brand-and-post-without-reference") {
        return { content: "A warm flat-lay of a solar roof chart. Aspect ratio: 1:1 square." };
      }
      const next = state.replies.shift();
      if (next instanceof Error) throw next;
      return { content: null, raw: next ?? "{}", finishReason: "stop" };
    },
  },
});
for (const m of ["log", "info", "warn"]) mock.method(console, m, () => {});

const savedRoute = await import("../app/api/calendar-posts/[id]/regenerate/route.js");
const unsavedRoute = await import("../app/api/content-calendar/regenerate-post/route.js");
const editRoute = await import("../app/api/calendar-posts/[id]/route.js");
const imageRoute = await import("../app/api/content-calendar/[calendarId]/posts/[postId]/image-prompt/route.js");

function reset(n = 5) {
  state.post = postRow(n);
  state.media = [{ id: "m1", calendarPostId: "p1", mediaType: "image", brandId: "b1" }, { id: "m2", calendarPostId: "p1", mediaType: "video", brandId: "b1" }];
  state.prompts = [{ id: "gp1", calendarPostId: "p1", type: "image", rawInput: "{}" }];
  state.cvds = [{ id: "cv1", calendarPostId: "p1" }];
  state.writes = [];
  state.replies = [];
  state.aiCalls = [];
  state.txFail = false;
}

const json = (body) => new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const patch = (body) => new Request("http://localhost/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (id = "p1") => ({ params: Promise.resolve({ id }) });

async function regenSaved(body) {
  const res = await savedRoute.POST(json({ brandId: "b1", calendarId: "c1", ...body }), params());
  return { status: res.status, data: await res.json() };
}
async function regenUnsaved(body) {
  const current = normalizePost(state.post, 0);
  const res = await unsavedRoute.POST(json({ brandId: "b1", calendarContext: { mainMonthlySubject: "Solar month" }, post: current, ...body }));
  return { status: res.status, data: await res.json() };
}
/** Reload the saved post as the UI does after a refresh. */
const reloaded = () => normalizePost(clone(state.post), 0);

function assertConsistent(post, n) {
  const report = inspectCarouselSlides(post);
  assert.equal(report.structureCount, n, "content structure");
  assert.equal(report.imageTextCount, n, "image text");
  assert.ok(report.visualCount === 0 || report.visualCount === n, `visual notes ${report.visualCount}`);
  assert.equal(report.consistent, true, report.issues.join(" "));
}

// ── Explicit slide-count changes ──────────────────────────────────────────────
for (const [from, sources] of [
  [5, [[1], [2, 3], [4, 5]]],                                   // 5 → 3
  [3, [[1], [2], [2], [3], [3]]],                               // 3 → 5
  [2, [[1], [1], [1], [1], [1], [2], [2], [2], [2], [2]]],      // 2 → 10
]) {
  const to = sources.length;
  test(`change slide count ${from} → ${to}: exact count everywhere, persisted, stale outputs detached`, async () => {
    reset(from);
    state.replies = [slideChangeReply(sources)];
    const r = await regenSaved({ scope: "change_slide_count", newSlideCount: to });
    assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
    assert.equal(r.data.slideCount, to);
    const post = reloaded();
    assertConsistent(post, to);
    assert.equal(post.caption, "Book a survey today. #solar", "caption untouched");
    assert.deepEqual(post.outputImageTextRequirementsStructured.slides.map((s) => s.slideNumber), Array.from({ length: to }, (_, i) => i + 1));
    assert.equal(state.media.find((m) => m.id === "m1").calendarPostId, null, "image media detached, not deleted");
    assert.equal(state.media.find((m) => m.id === "m2").calendarPostId, "p1", "video media untouched");
    assert.equal(state.media.length, 2);
  });
}

// ── Every regeneration mode keeps the count ───────────────────────────────────
for (const [scope, extra] of [
  ["visual_only", {}],
  ["visual_ideas_only", {}],
  ["entire_post", {}],
  ["image_text_only", {}],
  ["custom_instruction", { customInstruction: "Make the tone warmer and more local" }],
]) {
  test(`${scope}: a 5-slide carousel stays at 5 slides and the prompt pins the count`, async () => {
    reset(5);
    state.replies = [regenReply(5)];
    const r = await regenSaved({ scope, ...extra });
    assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
    assert.match(state.aiCalls[0].userInput, /This carousel has exactly 5 slides and must keep exactly 5 slides/);
    assertConsistent(reloaded(), 5);
    assert.equal(state.aiCalls.length, 1);
  });
}

test("enrich_post: slide fields are untouched and the count is unchanged", async () => {
  reset(5);
  const before = reloaded();
  state.replies = [JSON.stringify({ postNumber: 1, hookTitle: "Deeper hook", coreMessage: "Deeper core", caption: "Deeper caption. Book now." })];
  const r = await regenSaved({ scope: "enrich_post" });
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  const after = reloaded();
  assert.equal(after.contentStructure, before.contentStructure);
  assert.equal(after.visualDirection, before.visualDirection);
  assert.deepEqual(after.outputImageTextRequirementsStructured, before.outputImageTextRequirementsStructured);
  assertConsistent(after, 5);
});

// ── Retry and failure ─────────────────────────────────────────────────────────
test("wrong slide count → one targeted retry with specific feedback → success", async () => {
  reset(5);
  state.replies = [regenReply(4), regenReply(5)];
  const r = await regenSaved({ scope: "visual_only" });
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  assert.equal(state.aiCalls.length, 2);
  const retry = state.aiCalls[1].userInput;
  assert.match(retry, /YOUR PREVIOUS RESPONSE WAS REJECTED/);
  assert.match(retry, /contentStructure describes 4 slides; it must list Slide 1 to Slide 5/);
  assert.match(retry, /exactly 5 slides/);
  assertConsistent(reloaded(), 5);
});

test("wrong slide count twice → 422, nothing written, original post preserved (saved and unsaved routes)", async () => {
  reset(5);
  const original = clone(state.post);
  state.replies = [regenReply(4), regenReply(6)];
  const saved = await regenSaved({ scope: "entire_post" });
  assert.equal(saved.status, 422);
  assert.equal(saved.data.code, "SLIDE_COUNT_MISMATCH");
  assert.match(saved.data.error, /The post was not changed/);
  assert.deepEqual(state.post, original);
  assert.deepEqual(state.writes, []);

  state.replies = [regenReply(4), regenReply(6)];
  const unsaved = await regenUnsaved({ scope: "entire_post" });
  assert.equal(unsaved.status, 422);
  assert.equal(unsaved.data.code, "SLIDE_COUNT_MISMATCH");
  assert.equal(unsaved.data.post, undefined);
});

test("inconsistent fields (structure right, image text wrong) are caught too", async () => {
  reset(5);
  state.replies = [regenReply(5, { outputImageTextRequirementsStructured: oitrOf(3, "R") }), regenReply(5)];
  const r = await regenSaved({ scope: "visual_only" });
  assert.equal(r.status, 200);
  assert.match(state.aiCalls[1].userInput, /outputImageTextRequirementsStructured has 3 slides; it must have exactly 5/);
});

test("invalid JSON → retry; change_slide_count with a wrong count is retried, then rejected", async () => {
  reset(5);
  state.replies = ["not json at all", regenReply(5)];
  assert.equal((await regenSaved({ scope: "visual_only" })).status, 200);

  reset(5);
  state.replies = [slideChangeReply([[1, 2], [3, 4]]), slideChangeReply([[1], [2, 3], [4, 5]])];
  const ok = await regenSaved({ scope: "change_slide_count", newSlideCount: 3 });
  assert.equal(ok.status, 200);
  assert.match(state.aiCalls[1].userInput, /AI returned 2 slides but 3 were requested/);

  reset(5);
  const original = clone(state.post);
  state.replies = [slideChangeReply([[1, 2], [3, 4]]), slideChangeReply([[1, 2], [3, 4]])];
  const bad = await regenSaved({ scope: "change_slide_count", newSlideCount: 3 });
  assert.equal(bad.status, 422);
  assert.deepEqual(state.post, original);
  assert.equal(state.media.find((m) => m.id === "m1").calendarPostId, "p1", "nothing detached on failure");
});

test("unsaved route applies the same retry rules", async () => {
  reset(5);
  state.replies = [regenReply(3), regenReply(5)];
  const r = await regenUnsaved({ scope: "visual_only" });
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  assert.equal(state.aiCalls.length, 2);
  assertConsistent(r.data.post, 5);
});

// ── Custom Instruction slide totals ───────────────────────────────────────────
test("Custom Instruction asking for a slide total runs the validated slide-count workflow", async () => {
  reset(5);
  state.replies = [slideChangeReply([[1], [2, 3], [4, 5]])];
  const r = await regenSaved({ scope: "custom_instruction", customInstruction: "Reduce this to 3 slides, keep the CTA last" });
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  assert.equal(r.data.appliedAs, "change_slide_count");
  assert.match(r.data.notice, /validated slide-count workflow/);
  assert.match(state.aiCalls[0].userInput, /=== TASK: CHANGE SLIDE COUNT FROM 5 TO 3 ===/);
  assert.match(state.aiCalls[0].userInput, /Reduce this to 3 slides, keep the CTA last/);
  assertConsistent(reloaded(), 3);
  assert.equal(reloaded().caption, "Book a survey today. #solar");

  reset(5);
  state.replies = [slideChangeReply([[1], [2], [3], [4], [5], [5]])];
  const unsaved = await regenUnsaved({ scope: "custom_instruction", customInstruction: "Make it 6 slides" });
  assert.equal(unsaved.status, 200);
  assert.equal(unsaved.data.appliedAs, "change_slide_count");
  assertConsistent(unsaved.data.post, 6);
});

test("Custom Instruction: ambiguous totals are refused before any AI call; same-count and slide references keep the count", async () => {
  reset(5);
  const amb = await regenSaved({ scope: "custom_instruction", customInstruction: "Expand to 6 slides or 8 slides" });
  assert.equal(amb.status, 400);
  assert.match(amb.data.error, /more than one slide count \(6 and 8\)/);
  assert.equal(state.aiCalls.length, 0);

  for (const instruction of ["Keep 5 slides but make it punchier", "Improve the headline on slide 3", "Make it 5 slides with warmer wording"]) {
    reset(5);
    state.replies = [regenReply(5)];
    const r = await regenSaved({ scope: "custom_instruction", customInstruction: instruction });
    assert.equal(r.status, 200, instruction);
    assert.equal(r.data.appliedAs, undefined, instruction);
    assert.match(state.aiCalls[0].userInput, /must keep exactly 5 slides/);
  }
});

// ── Manual edits ──────────────────────────────────────────────────────────────
const editDraft = (changes) => ({ ...normalizePost(clone(state.post), 0), ...changes });

test("manual decrease: deleted slides are removed, remaining slides keep their own visual note and image text", async () => {
  reset(5);
  const structure = structureOf(5).split("\n").filter((_, i) => i !== 1 && i !== 3)
    .map((line, i) => line.replace(/^Slide \d+/, `Slide ${i + 1}`)).join("\n");
  const res = await editRoute.PATCH(patch(editDraft({ contentStructure: structure })), params());
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data).slice(0, 300));
  const post = reloaded();
  assertConsistent(post, 3);
  assert.match(post.visualDirection, /Slide 1: Scene 1\nSlide 2: Scene 3\nSlide 3: Scene 5/);
  assert.deepEqual(post.outputImageTextRequirementsStructured.slides.map((s) => s.fields.main_headline), ["H1 headline", "H3 headline", "H5 headline"]);
  assert.deepEqual(data.slideSync.removed, [2, 4]);
  assert.match(data.slideSync.message, /Slides changed from 5 to 3/);
  assert.equal(state.media.find((m) => m.id === "m1").calendarPostId, null, "stale image media detached");
  assert.deepEqual(data.syncedFields.outputImageTextRequirementsStructured.slides.length, 3);
});

test("manual increase: new slides get starter content from the user's own structure and are flagged for review", async () => {
  reset(3);
  const res = await editRoute.PATCH(patch(editDraft({ contentStructure: `${structureOf(3)}\nSlide 4: Bonus — Free battery check\nSlide 5: CTA — Book a survey` })), params());
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data).slice(0, 300));
  const post = reloaded();
  assertConsistent(post, 5);
  assert.deepEqual(post.outputImageTextRequirementsStructured.slides.slice(0, 3).map((s) => s.fields.main_headline), ["H1 headline", "H2 headline", "H3 headline"]);
  assert.deepEqual(post.outputImageTextRequirementsStructured.slides[3].fields, { main_headline: "Bonus", supporting_text: "Free battery check" });
  assert.match(data.slideSync.message, /Slides 4, 5 got starter visual notes \/ image text from your Content Structure — please review/);
});

test("manual edit conflicts are refused without writing (user-written content is never overwritten)", async () => {
  reset(5);
  const original = clone(state.post);
  const res = await editRoute.PATCH(patch(editDraft({ contentStructure: structureOf(3), visualDirection: `${visualOf(5)} (my own edit)` })), params());
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.equal(data.code, "SLIDE_SYNC_CONFLICT");
  assert.match(data.error, /Visual Direction has notes for 5 slides, but Content Structure now has 3/);
  assert.deepEqual(state.post, original);
  assert.deepEqual(state.writes, []);
});

test("manual edit: Image Text the user rewrote for the new count is kept verbatim", async () => {
  reset(5);
  // What the user types in the Image Text field (its display format).
  const mine = "Slide 1:\nHeadline: Mine one\n\nSlide 2:\nHeadline: Mine two\nSupporting text: Mine two detail\n\nSlide 3:\nHeadline: Mine three";
  const res = await editRoute.PATCH(patch(editDraft({ contentStructure: structureOf(3), imageText: mine })), params());
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data).slice(0, 300));
  assert.equal(data.slideSync.userImageTextKept, true);
  assert.equal(reloaded().imageText, mine);
  assert.deepEqual(reloaded().outputImageTextRequirementsStructured.slides.map((s) => s.fields.main_headline), ["Mine one", "Mine two", "Mine three"]);
});

test("manual edit is atomic: a failed write keeps the original post and detaches nothing", async () => {
  reset(5);
  const original = clone(state.post);
  state.txFail = true;
  const res = await editRoute.PATCH(patch(editDraft({ contentStructure: structureOf(3) })), params());
  assert.equal(res.status, 500);
  assert.deepEqual(state.post, original);
  assert.equal(state.media.find((m) => m.id === "m1").calendarPostId, "p1");
});

test("manual edit that keeps the slide count is a plain save (no sync, no detaching)", async () => {
  reset(5);
  const res = await editRoute.PATCH(patch(editDraft({ contentStructure: structureOf(5, "Reworded") })), params());
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.equal(data.slideSync, undefined);
  assert.deepEqual(state.writes, ["calendarPost.update"]);
  assert.equal(state.media.find((m) => m.id === "m1").calendarPostId, "p1");
});

// ── Single-slide image prompts ────────────────────────────────────────────────
async function slidePrompt(body) {
  const res = await imageRoute.POST(json({ brandId: "b1", carouselMode: "exact_slide", ...body }), { params: Promise.resolve({ calendarId: "c1", postId: "p1" }) });
  return { status: res.status, data: await res.json() };
}

test("single-slide prompt sees only the selected slide's content, note and image text (with overall style + outline)", async () => {
  reset(5);
  const r = await slidePrompt({ carouselSlideNumber: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  const input = state.aiCalls.at(-1).userInput;
  assert.match(input, /H3 headline/);
  assert.match(input, /Payback — Point 3 detail/);
  assert.match(input, /Scene 3/);
  assert.match(input, /Warm palette, bold type\./);
  assert.match(input, /slide 3 of 5 only/);
  assert.match(input, /Slide 1 \(Hook\), Slide 2 \(Cost\), Slide 3 \(Payback\) ← this image/);
  for (const other of ["H2 headline", "H4 headline", "Point 2 detail", "Point 5 detail", "Scene 2", "Scene 4"]) {
    assert.ok(!input.includes(other), `must not include ${other}`);
  }
});

test("single-slide prompt keeps the Instagram 4:5 default and manual ratio overrides", async () => {
  reset(5);
  const r = await slidePrompt({ carouselSlideNumber: 2 });
  assert.match(r.data.generatedPrompt.finalPrompt, /Aspect ratio \/ format: 4:5 portrait \(1080 × 1350 px\) composition\.$/);
  const manual = await slidePrompt({ carouselSlideNumber: 2, visualControls: { aspectRatio: "1:1", preset: "custom" } });
  assert.match(manual.data.generatedPrompt.finalPrompt, /Aspect ratio \/ format: 1:1 square \(1080 × 1080 px\) composition\.$/);
});

test("single-slide prompt: an edited full image-text block is narrowed to the selected slide", async () => {
  reset(5);
  // The modal sends the full Image Text in its display format.
  const edited = formatOutputImageTextRequirementsForDisplay(oitrOf(5)).replace("H3 headline", "Edited slide three");
  await slidePrompt({ carouselSlideNumber: 3, outputImageTextRequirements: edited });
  const input = state.aiCalls.at(-1).userInput;
  assert.match(input, /Edited slide three/);
  assert.ok(!input.includes("H2 headline") && !input.includes("H4 headline"));
});

test("invalid and out-of-range slide numbers are rejected by the server", async () => {
  for (const n of [0, 6, -1, 2.5, "abc", null, "3 "]) {
    reset(5);
    const r = await slidePrompt({ carouselSlideNumber: n });
    if (n === "3 ") { assert.equal(r.status, 200, "numeric strings are accepted"); continue; }
    assert.equal(r.status, 400, `slide ${JSON.stringify(n)}`);
    assert.equal(r.data.code, "INVALID_SLIDE_NUMBER");
    assert.match(r.data.error, /Choose a slide number from 1 to 5/);
  }
  reset(5);
  state.post.format = "Single image";
  const notCarousel = await slidePrompt({ carouselSlideNumber: 1 });
  assert.equal(notCarousel.status, 400);
  assert.match(notCarousel.data.error, /only available for carousel posts/);
});

// ── Parser and legacy data ────────────────────────────────────────────────────
test("slide detection: references and intro lines are not slides; saved formats still parse", () => {
  const cases = [
    ["Slide 1: Hook\nSlide 2: Problem (answered on slide 9)\nSlide 3: CTA", 3],
    ["Slide 1: Hook. Swipe to Slide 5 for the offer.\nSlide 2: CTA", 2],
    ["A carousel about solar savings\n- Cost\n- Payback\n- CTA", 3],
    ["Carousel flow:\nHook\nBody\nCTA", 3],
    ["Slide 1 — Hook / Slide 2 — Tips / Slide 3 — CTA", 3],
    ["**Slide 1:** Hook\n**Slide 2:** Body\n**Slide 3:** CTA", 3],
    ["Slide 1-2: Hook\nSlide 3: CTA", 3],
    ["Slide 1: a Slide 2: b", 2],
    ["1. Hook\n2. Tip\n3. CTA", 3],
    ["اسلاید ۱: مشکل\nاسلاید ۲: راه‌حل\nاسلاید ۳: اقدام", 3],
    ["See slide 2. Then slide 4.", 0],
  ];
  for (const [text, n] of cases) assert.equal(parseSlideCountFromContentStructure(text), n, text);
});

test("inconsistent legacy carousels are reported, not modified", () => {
  const legacy = {
    format: "Carousel",
    contentStructure: structureOf(5),
    visualDirection: visualOf(4),
    outputImageTextRequirementsStructured: oitrOf(3),
  };
  const before = clone(legacy);
  const report = inspectCarouselSlides(legacy);
  assert.equal(report.consistent, false);
  assert.deepEqual([report.structureCount, report.visualCount, report.imageTextCount], [5, 4, 3]);
  assert.equal(report.issues.length, 2);
  assert.deepEqual(legacy, before);
  assert.equal(getPostSlideCount(legacy), 5, "the Content Structure count stays authoritative");
});

test("Image Text display format round-trips into slides (what users edit in the form)", async () => {
  const { parseImageTextDisplay } = await import("../lib/calendar-post-utils.js");
  const oitr = oitrOf(4);
  const parsed = parseImageTextDisplay(formatOutputImageTextRequirementsForDisplay(oitr));
  assert.deepEqual(parsed.slides.map((s) => s.fields), oitr.slides.map((s) => s.fields));
  assert.equal(parseImageTextDisplay("Just some free text"), null);
});
