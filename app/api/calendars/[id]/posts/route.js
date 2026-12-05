import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { assertCalendarAccess } from "@/lib/auth";
import { normalizePost, serializePostForSave, parseImageTextAny } from "@/lib/calendar-post-utils";
import { syncSlideFieldsForEdit } from "@/lib/calendar-slide-sync";
import { inspectCarouselSlides, isCarouselFormat } from "@/lib/calendar-slide-count";

// The only fields a client may set on a hand-written post. Everything else
// (ids, postNumber, status, contentOrigin, postData, …) is decided here.
const TEXT_FIELDS = [
  "platform", "format", "hookTitle", "mainAngle", "coreMessage", "caption",
  "contentStructure", "visualDirection", "imageText", "structure", "inspiration",
  "videoConceptTitleAndThumbnailTitleIdea", "videoRawIdea", "mainIntegratedScenario", "thumbnailIdeaForReel",
  "narrationOrDialogueOfCharacterOrCharacters", "rawImageIdeaForFirstFrame", "whatHappens",
  "characterObjectOrEnvironmentAction", "cameraMovement", "speedRamp", "camera", "lens", "focalLength",
  "aperture", "visualMood", "textOnVideo", "referenceLink",
];

/** → { fields, date } or { error }. Blank or absent date → null; otherwise YYYY-MM-DD at UTC midnight. */
function readNewPost(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Invalid request body." };
  const fields = {};
  for (const key of [...TEXT_FIELDS, "title"]) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { error: `${key} must be text.` };
    fields[key] = value;
  }
  const { title = "", ...allowed } = fields;
  if (!allowed.hookTitle?.trim()) allowed.hookTitle = title.trim() ? title : "";
  if (!allowed.hookTitle.trim() && !allowed.caption?.trim()) {
    return { error: "Add a hook / title or a caption before saving the post." };
  }

  const tags = body.hashtags;
  if (tags !== undefined && tags !== null) {
    if (typeof tags === "string") allowed.hashtags = tags.split(/[\s,]+/).filter(Boolean);
    else if (Array.isArray(tags) && tags.every((t) => typeof t === "string")) allowed.hashtags = tags.filter(Boolean);
    else return { error: "hashtags must be text or a list of text." };
  }

  const rawDate = body.date;
  let date = null;
  if (rawDate !== undefined && rawDate !== null && rawDate !== "") {
    const parsed = typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? new Date(`${rawDate}T00:00:00.000Z`) : null;
    // The round trip rejects days that do not exist, such as 2026-02-30.
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== rawDate) {
      return { error: "Date must be a real date written as YYYY-MM-DD." };
    }
    date = parsed;
  }
  return { fields: allowed, date };
}

/** A carousel that lists its slides must list a valid number, matched by any per-slide notes and image text. */
function carouselProblem(post) {
  if (!isCarouselFormat(post.format) || !post.contentStructure.trim()) return null;
  const limits = syncSlideFieldsForEdit({ previous: {}, next: post });
  if (limits.kind === "conflict") return limits.error;
  const imageText = post.imageText.trim() ? parseImageTextAny(post.imageText) : null;
  if (post.imageText.trim() && imageText?.type !== "carousel") return "Image Text is not laid out as carousel slides.";
  const slides = inspectCarouselSlides({ ...post, outputImageTextRequirementsStructured: imageText });
  return slides.consistent ? null : slides.issues.join(" ");
}

export async function GET(request, { params }) {
  const { id } = await params;
  const access = await assertCalendarAccess(id);
  if (!access.allowed) return NextResponse.json({ error: access.error }, { status: access.status });

  const posts = await prisma.calendarPost.findMany({
    where: { calendarId: id },
    orderBy: [{ postNumber: "asc" }, { date: "asc" }],
  });
  return NextResponse.json(posts);
}

// POST /api/calendars/[id]/posts — add one hand-written draft post. No AI, no publishing.
export async function POST(request, { params }) {
  const { id: calendarId } = await params;
  const access = await assertCalendarAccess(calendarId);
  if (!access.allowed) return NextResponse.json({ success: false, error: access.error }, { status: access.status });

  let body;
  try { body = await request.json(); }
  catch { return NextResponse.json({ success: false, error: "Invalid request body." }, { status: 400 }); }

  const input = readNewPost(body);
  if (input.error) return NextResponse.json({ success: false, error: input.error }, { status: 400 });

  const normalized = normalizePost(input.fields, 0);
  const problem = carouselProblem(normalized);
  if (problem) return NextResponse.json({ success: false, code: "SLIDE_SYNC_CONFLICT", error: problem }, { status: 409 });

  try {
    // Status check, next number and insert share one transaction.
    const result = await prisma.$transaction(async (tx) => {
      const calendar = await tx.contentCalendar.findUnique({ where: { id: calendarId }, select: { status: true, platform: true } });
      if (!calendar) return { status: 404, error: "Calendar not found" };
      if (!access.isAdmin && calendar.status !== "draft") return { status: 403, error: "Only draft calendars can be edited" };

      const { _max } = await tx.calendarPost.aggregate({ where: { calendarId }, _max: { postNumber: true } });
      // A calendar may list several platforms; only a single one is a safe default.
      const defaultPlatform = calendar.platform && !calendar.platform.includes(",") ? calendar.platform.trim() : null;
      const post = await tx.calendarPost.create({
        data: {
          ...serializePostForSave(normalized, defaultPlatform),
          calendarId,
          date: input.date,
          postNumber: Math.max(_max.postNumber ?? 0, 0) + 1,
          status: "draft",
          contentOrigin: "original",
        },
      });
      return { post };
    });

    if (result.error) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    return NextResponse.json({ success: true, post: result.post }, { status: 201 });
  } catch (err) {
    console.error("[CalendarPost create] Error:", err.message);
    return NextResponse.json({ success: false, error: "Could not add the post." }, { status: 500 });
  }
}
