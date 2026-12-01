// Instagram calendar image prompts carry exactly ONE aspect-ratio instruction:
// 4:5 portrait by default (posts + carousel slides), 9:16 for Stories / Reels,
// only an explicit manual ratio overrides (preset ratios never apply). All
// other ratio / orientation / pixel-size text is stripped. Exercises the shared
// sanitizer plus the real route handlers (prisma, auth and AI mocked) for the
// saved-post, refinement, reference-image and fallback paths. Technical size
// settings and video routes are asserted unchanged.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const state = { capturedUserInput: null, aiContent: "", post: {}, cvd: {} };

mock.module("@/lib/brand-access", {
  exports: {
    requireResourceBrandAccess: async () => ({ ok: true, user: { id: "u1", role: "admin" }, status: 200 }),
  },
});
mock.module("@/lib/prisma", {
  exports: {
    prisma: {
      contentCalendar: { findUnique: async () => ({ id: "c1", brandId: "b1", mainMonthlySubject: "Coffee" }) },
      calendarPost: { findUnique: async () => state.post },
      brand: { findUnique: async () => ({ id: "b1", name: "Bloom" }) },
      brandIdentity: { findFirst: async () => ({ id: "i1", jsonOutput: "{}" }) },
      combinedVisualDirection: {
        findUnique: async () => state.cvd,
        update: async () => ({}),
        findMany: async () => [],
        deleteMany: async () => ({}),
      },
      referenceImageAnalysis: { findUnique: async () => null },
      generatedPrompt: { create: async ({ data }) => ({ id: "g1", ...data }) },
    },
  },
});
mock.module("@/lib/ai", {
  exports: {
    generateWithPromptTemplate: async (opts) => {
      state.capturedUserInput = opts.userInput;
      return { content: state.aiContent };
    },
  },
});

import {
  stripImageRatioText,
  isInstagramPlatform,
  isStoryOrReel,
  resolveInstagramImageRatio,
  buildImageRatioInstruction,
  imageRatioLine,
} from "@/lib/image-prompt-ratio";
import { IMAGE_PRESETS } from "@/lib/image-visual-controls";

const BANNED = [/1:1/, /1\*1/, /square/i, /1080\s*[x×]\s*1080/i, /1080\s*[x×]\s*1350/i, /aspect ratio/i, /4:5/, /9:16/, /16:9/, /portrait/i, /vertical/i];
function assertRatioFree(text) {
  for (const re of BANNED) assert.ok(!re.test(text), `still contains ${re}: ${text}`);
}
// Exactly one ratio instruction (the canonical last line), nothing contradictory elsewhere.
function assertSingleRatio(text, ratio) {
  const line = imageRatioLine(ratio);
  assert.equal(text.split(line).length - 1, 1, `expected exactly one "${line}" in: ${text}`);
  assert.ok(text.trimEnd().endsWith(line), `ratio line must be last: ${text}`);
  assert.equal((text.match(/aspect ratio/gi) || []).length, 1, `extra ratio text: ${text}`);
  assertRatioFree(text.replace(line, ""));
}
// Model input: stripped context + the one ratio instruction.
function assertInputHasOnlyRatio(input, ratio) {
  const instr = buildImageRatioInstruction(ratio);
  assert.ok(input.includes(instr), `missing ratio instruction for ${ratio}`);
  assertRatioFree(input.replace(instr, ""));
}

const DIRTY_EN = [
  "Create a professional Instagram post in 1:1 aspect ratio featuring a steaming latte on a marble table, warm window light.",
  "Square Instagram image with bold headline space at the top.",
  "Canvas: 1080x1080 px, ratio 1*1, square format.",
  "Visual Production Controls:",
  "- Lighting: soft golden hour",
  "- Aspect ratio / format: 4:5 portrait",
  "Also works at 9:16 vertical format.",
].join("\n");

const DIRTY_FA = "ایجاد پست اینستاگرام با نسبت 1*1 و نور گرم، square format. یک فنجان قهوه روی میز با ابعاد 1080x1080";

test("sanitizer removes ratio text but keeps visual direction (English)", () => {
  const out = stripImageRatioText(DIRTY_EN);
  assertRatioFree(out);
  assert.match(out, /professional Instagram post featuring a steaming latte on a marble table/);
  assert.match(out, /warm window light/);
  assert.match(out, /Lighting: soft golden hour/);
  assert.match(out, /bold headline space at the top/);
});

test("sanitizer handles Persian posts", () => {
  const out = stripImageRatioText(DIRTY_FA);
  assertRatioFree(out);
  assert.match(out, /فنجان قهوه روی میز/);
  assert.match(out, /نور گرم/);
});

test("sanitizer leaves clock times and unrelated text alone", () => {
  const t = "Doors open at 10:30. Golden ratio layout.";
  assert.equal(stripImageRatioText(t), t);
  assert.ok(isInstagramPlatform("Instagram Reels"));
  assert.ok(!isInstagramPlatform("LinkedIn"));
});

let imageRoute;
async function callImageRoute({ platform, body = {}, ai = DIRTY_EN, post = {} }) {
  imageRoute ??= await import("../app/api/content-calendar/[calendarId]/posts/[postId]/image-prompt/route.js");
  state.post = {
    id: "p1", calendarId: "c1", platform, format: "Single image square 1:1", hookTitle: "Morning ritual",
    visualDirection: "Latte on marble, 1080x1080 square", coreMessage: "Start slow", ...post,
  };
  state.aiContent = ai;
  const req = new Request("http://x/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ brandId: "b1", ...body }),
  });
  const res = await imageRoute.POST(req, { params: Promise.resolve({ calendarId: "c1", postId: "p1" }) });
  return res.json();
}

test("ratio resolver: 4:5 default, Stories/Reels 9:16, manual wins, preset Instagram override", () => {
  const r = (platform, format, controls) => resolveInstagramImageRatio({ platform, format, controls });
  assert.equal(r("Instagram", "Single image"), "4:5");
  assert.equal(r("Instagram", "Carousel"), "4:5");
  assert.equal(r("Instagram", "Single image", { aspectRatio: "auto", preset: "custom" }), "4:5");
  assert.equal(r("Instagram", "Story"), "9:16");
  assert.equal(r("Instagram Reels", ""), "9:16");
  assert.equal(r("Instagram", "Reel"), "9:16");
  // Manual selections win (UI sets preset to "custom" on manual edits).
  assert.equal(r("Instagram", "Single image", { aspectRatio: "1:1", preset: "custom" }), "1:1");
  assert.equal(r("Instagram", "Story", { aspectRatio: "4:5", preset: "custom" }), "4:5");
  assert.equal(r("Instagram", "Single image", { aspectRatio: "16:9", preset: "natural-lifestyle" }), "16:9");
  // Preset-derived ratios never apply on Instagram: every preset gives 4:5 (feed) / 9:16 (Story/Reel).
  for (const p of IMAGE_PRESETS.filter((x) => x.value !== "custom")) {
    const controls = { aspectRatio: p.controls.aspectRatio, preset: p.value };
    assert.equal(r("Instagram", "Single image", controls), "4:5", p.value);
    assert.equal(r("Instagram", "Carousel", controls), "4:5", p.value);
    assert.equal(r("Instagram", "Story", controls), "9:16", p.value);
    assert.equal(r("Instagram Reels", "", controls), "9:16", p.value);
  }
  assert.equal(r("Instagram", "Single image", { aspectRatio: "3:2", preset: "editorial-documentary" }), "4:5");
  assert.ok(isStoryOrReel("Instagram Stories") && !isStoryOrReel("Single image storytelling post"));
  assert.match(imageRatioLine("4:5"), /4:5 portrait \(1080 × 1350 px\)/);
});

test("saved Instagram post: default 4:5 portrait, exactly one ratio instruction", async () => {
  const data = await callImageRoute({ platform: "Instagram", body: { visualControls: { lighting: "auto" } } });
  assert.equal(data.success, true);
  assertSingleRatio(data.generatedPrompt.finalPrompt, "4:5");
  assert.match(data.generatedPrompt.finalPrompt, /steaming latte on a marble table/);
  assertInputHasOnlyRatio(state.capturedUserInput, "4:5");
  assert.match(state.capturedUserInput, /Morning ritual/);
});

test("saved Instagram post: manual 1:1 selection is preserved", async () => {
  const data = await callImageRoute({
    platform: "Instagram",
    body: { visualControls: { aspectRatio: "1:1", preset: "custom", lighting: "auto" } },
  });
  assert.equal(data.success, true);
  assertSingleRatio(data.generatedPrompt.finalPrompt, "1:1");
  assertInputHasOnlyRatio(state.capturedUserInput, "1:1");
});

test("Instagram post with Editorial Documentary (3:2) preset defaults to 4:5", async () => {
  const data = await callImageRoute({
    platform: "Instagram",
    body: { visualControls: { preset: "editorial-documentary", aspectRatio: "3:2", composition: "rule-of-thirds" } },
  });
  assert.equal(data.success, true);
  assertSingleRatio(data.generatedPrompt.finalPrompt, "4:5");
  assertInputHasOnlyRatio(state.capturedUserInput, "4:5");
});

test("other platforms keep the preset's own ratio", async () => {
  const data = await callImageRoute({
    platform: "LinkedIn",
    body: { visualControls: { preset: "editorial-documentary", aspectRatio: "3:2" } },
  });
  assert.equal(data.success, true);
  assert.match(state.capturedUserInput, /Aspect ratio \/ format: 3:2/);
  assert.ok(!state.capturedUserInput.includes("Compose the image for a"));
});

test("Instagram post with 1:1 preset (Clean Social Ad) defaults to 4:5", async () => {
  const data = await callImageRoute({
    platform: "Instagram",
    body: { visualControls: { preset: "clean-social-ad", aspectRatio: "1:1", composition: "negative-space-ad" } },
  });
  assert.equal(data.success, true);
  assertSingleRatio(data.generatedPrompt.finalPrompt, "4:5");
  assertInputHasOnlyRatio(state.capturedUserInput, "4:5");
});

test("Instagram carousel slide defaults to 4:5", async () => {
  const data = await callImageRoute({
    platform: "Instagram", post: { format: "Carousel", contentStructure: "Slide 1: Hook\nSlide 2: Tip\nSlide 3: CTA" },
    body: { carouselMode: "exact_slide", carouselSlideNumber: 2 },
  });
  assert.equal(data.success, true);
  assertSingleRatio(data.generatedPrompt.finalPrompt, "4:5");
});

test("Instagram Story and Reel stay 9:16", async () => {
  for (const post of [{ format: "Story" }, { format: "Reel cover" }]) {
    const data = await callImageRoute({ platform: "Instagram", post });
    assert.equal(data.success, true);
    assertSingleRatio(data.generatedPrompt.finalPrompt, "9:16");
    assertInputHasOnlyRatio(state.capturedUserInput, "9:16");
  }
});

test("Instagram regeneration (refinement): old ratio replaced by single 4:5", async () => {
  const data = await callImageRoute({
    platform: "Instagram",
    body: { currentPrompt: "Old prompt, square 1:1 canvas.", refinementFeedback: "Make it warmer" },
  });
  assert.equal(data.success, true);
  assert.match(data.generatedPrompt.mode, /_refined$/);
  assertSingleRatio(data.generatedPrompt.finalPrompt, "4:5");
  assertInputHasOnlyRatio(state.capturedUserInput, "4:5");
});

test("Persian Instagram post: single 4:5 instruction, content kept", async () => {
  const data = await callImageRoute({
    platform: "Instagram", ai: DIRTY_FA,
    post: { hookTitle: "صبح قهوه", visualDirection: "فنجان قهوه، قالب مربع" },
  });
  assertSingleRatio(data.generatedPrompt.finalPrompt, "4:5");
  assert.match(data.generatedPrompt.finalPrompt, /فنجان قهوه/);
});

test("other platforms are unchanged", async () => {
  const data = await callImageRoute({
    platform: "LinkedIn", body: { visualControls: { aspectRatio: "1:1" } },
  });
  assert.equal(data.generatedPrompt.finalPrompt, DIRTY_EN);
  assert.ok(!state.capturedUserInput.includes("Compose the image for a"));
  assert.match(state.capturedUserInput, /Aspect ratio \/ format: 1:1/);
});

test("reference-image / fallback composition path (Instagram calendar): single 4:5", async () => {
  const cvdRoute = await import("../app/api/image/combined-visual-direction/[id]/create-nanobanana-prompt/route.js");
  state.cvd = {
    id: "v1", brandId: "b1", calendarPostId: "p1", sourceFlow: "calendar_post_reference_image_mode",
    rawIdeaOrPostInformation: "Hook: Morning ritual\nPlatform: Instagram",
    combinedVisualDirectionJson: JSON.stringify({ combined_visual_direction: { summary: "Latte, 1:1 square layout" } }),
    textRequirements: "Headline: Start slow",
  };
  state.aiContent = DIRTY_EN;
  const req = new Request("http://x/api", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  const res = await cvdRoute.POST(req, { params: Promise.resolve({ id: "v1" }) });
  const data = await res.json();
  assert.equal(data.success, true, JSON.stringify(data));
  assertSingleRatio(data.finalNanobananaPrompt, "4:5");
  assert.match(data.finalNanobananaPrompt, /steaming latte/);
  assertInputHasOnlyRatio(state.capturedUserInput, "4:5");
});

test("reference-image path: Instagram Story stays 9:16, manual ratio preserved", async () => {
  const cvdRoute = await import("../app/api/image/combined-visual-direction/[id]/create-nanobanana-prompt/route.js");
  const run = async (info, visualControls) => {
    state.cvd = {
      id: "v1", brandId: "b1", calendarPostId: "p1", sourceFlow: "calendar_post_reference_image_mode",
      rawIdeaOrPostInformation: info,
      combinedVisualDirectionJson: JSON.stringify({ combined_visual_direction: { summary: "Latte, 1:1 square layout" } }),
      textRequirements: "Headline: Start slow",
    };
    state.aiContent = DIRTY_EN;
    const req = new Request("http://x/api", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(visualControls ? { visualControls } : {}),
    });
    const res = await cvdRoute.POST(req, { params: Promise.resolve({ id: "v1" }) });
    return res.json();
  };
  const story = await run("Hook: Morning ritual\nPlatform: Instagram\nFormat: Story");
  assert.equal(story.success, true, JSON.stringify(story));
  assertSingleRatio(story.finalNanobananaPrompt, "9:16");
  const manual = await run("Platform: Instagram", { aspectRatio: "1:1", preset: "custom" });
  assertSingleRatio(manual.finalNanobananaPrompt, "1:1");
});

test("technical size settings and video prompts are untouched", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const openai = read("app/api/openai/generate-image/route.js");
  assert.match(openai, /"ig-post-4-5": "an Instagram Post \(4:5\)"/);
  assert.match(openai, /square: "a Square post"/);
  assert.match(read("lib/higgsfield.js"), /aspect_ratio: aspectRatio \?\? "9:16"/);
  assert.match(read("lib/image-visual-controls.js"), /\{ value: "1:1", label: "1:1" \}/);
  for (const f of [
    "app/api/content-calendar/[calendarId]/posts/[postId]/video-prompt/route.js",
    "app/api/content-calendar/[calendarId]/posts/[postId]/video-storyboard/route.js",
  ]) {
    const src = read(f);
    assert.ok(!src.includes("image-prompt-ratio"));
    assert.match(src, /`Aspect ratio: \$\{aspectRatio\}`/);
  }
});

// ── Optional visualControls ───────────────────────────────────────────────────
for (const [label, body] of [
  ["omitted", {}],
  ["null", { visualControls: null }],
  ["empty object", { visualControls: {} }],
  ["real selections", { visualControls: { aspectRatio: "1:1", lighting: "natural-soft", cinematicStyle: "auto" } }],
]) {
  test(`visualControls ${label}: route succeeds with a single Instagram ratio`, async () => {
    const data = await callImageRoute({ platform: "Instagram", body });
    assert.equal(data.success, true, JSON.stringify(data));
    const ratio = body.visualControls?.aspectRatio ?? "4:5";
    assertSingleRatio(data.generatedPrompt.finalPrompt, ratio);
    assertInputHasOnlyRatio(state.capturedUserInput, ratio);
  });
}

test("LinkedIn with omitted visualControls still succeeds, unchanged", async () => {
  const data = await callImageRoute({ platform: "LinkedIn" });
  assert.equal(data.success, true);
  assert.equal(data.generatedPrompt.finalPrompt, DIRTY_EN);
});

test("non-object visualControls is still rejected with 400", async () => {
  imageRoute ??= await import("../app/api/content-calendar/[calendarId]/posts/[postId]/image-prompt/route.js");
  const req = new Request("http://x/api", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ brandId: "b1", visualControls: "nope" }),
  });
  const res = await imageRoute.POST(req, { params: Promise.resolve({ calendarId: "c1", postId: "p1" }) });
  assert.equal(res.status, 400);
});

// ── Contextual sanitization ───────────────────────────────────────────────────
test("visual ratio notation is removed in context", () => {
  for (const t of [
    "Soft light, aspect ratio 1:1, warm tones.",
    "Warm tones with ratio 1:1 and soft light.",
    "Warm tones, 1:1 aspect ratio, soft light.",
    "A square 1:1 image of a cafe at dawn.",
    "An Instagram 1:1 format cafe scene at dawn.",
    "Canvas 1:1 with a latte on a marble table.",
    "Output 1:1 with moody cafe lighting inside.",
    "Delivery format: 1:1 plus warm cafe lighting here.",
    "Latte on marble in 4:5 with warm light.",
    "Cafe interior in 9:16 with warm light.",
    "Cafe interior at 16:9 cinematic framing wide.",
    "Latte on marble, 1080x1080, warm light.",
    "Cafe scene in portrait format with warm light.",
    "Cafe scene in landscape format with warm light.",
    "Cafe scene in square format with warm light.",
    "- Aspect ratio / format: 1:1\n- Lighting: soft",
  ]) assertRatioFree(stripImageRatioText(t));
  assert.equal(stripImageRatioText("- Aspect ratio / format: 1:1\n- Lighting: soft"), "- Lighting: soft");
});

test("legitimate non-image 1:1, times and square objects survive", () => {
  for (const t of [
    "Offer 1:1 coaching to every founder.",
    "Book a 1:1 consultation this week.",
    "Free 1:1 support for members.",
    "One-to-one / 1:1 training sessions daily.",
    "Doors open at 10:30 sharp.",
    "A square logo sits in the corner.",
  ]) assert.equal(stripImageRatioText(t), t);
});

test("Persian: ratio instructions removed, normal numeric text preserved", () => {
  assertRatioFree(stripImageRatioText("ابعاد 1:1 با نور گرم، نسبت 1:1 و نسبت 4:5 پست"));
  assert.match(stripImageRatioText("ابعاد 1:1 با نور گرم"), /نور گرم/);
  const keep = "جلسه 1:1 مشاوره ساعت 10:30 با لوگوی مربع";
  assert.equal(stripImageRatioText(keep), keep);
});
