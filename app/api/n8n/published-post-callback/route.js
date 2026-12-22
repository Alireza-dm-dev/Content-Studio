import { NextResponse } from "next/server";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { GBP_PLATFORM } from "@/lib/gbp-constants";
import { isValidGbpCallbackId } from "@/lib/gbp-callback-id";

// Machine-to-machine callback: n8n reports the external post ID (Instagram
// media ID, or Google Business Profile post resource name) after a successful
// publication. Session auth is bypassed for exactly this path in
// proxy.js, so this route authenticates itself with N8N_CALLBACK_SECRET.
// It writes ONLY PublishedPost.callback_post_id, once (write-once, atomic).

const MAX_BODY_BYTES = 4096;
const MAX_POST_CUID_LENGTH = 64;
const MAX_CALLBACK_ID_LENGTH = 64;
const ID_PATTERN = /^[A-Za-z0-9._-]+$/;

const NO_STORE = { "Cache-Control": "no-store" };

function json(body, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

// Constant-time comparison: hash both sides so lengths are equal and the
// comparison time does not depend on how much of the secret matches.
function secretMatches(provided, expected) {
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function bearerToken(request) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer ([^\s]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

// Instagram's rule is unchanged. Google Business Profile IDs are opaque
// resource names that contain '/' (see lib/gbp-callback-id.js).
function validCallbackIdFor(platform, value) {
  return platform === GBP_PLATFORM
    ? isValidGbpCallbackId(value)
    : validId(value, MAX_CALLBACK_ID_LENGTH);
}

const CALLBACK_ID_ERROR =
  "callback_post_id must be a non-empty string (max 64 characters; letters, digits, '.', '_' or '-').";

function validId(value, max) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    ID_PATTERN.test(value)
  );
}

export async function POST(request) {
  // 1. Fail closed when the secret is not configured.
  const secret = (process.env.N8N_CALLBACK_SECRET || "").trim();
  if (!secret) {
    console.error("[N8nCallback] N8N_CALLBACK_SECRET is not configured; rejecting callback");
    return json({ error: "Callback endpoint is not configured." }, 503);
  }

  // 2. Authenticate before reading or parsing the body.
  const token = bearerToken(request);
  if (!token || !secretMatches(token, secret)) {
    return json({ error: "Unauthorized" }, 401);
  }

  // 3. Bounded, validated JSON body.
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json({ error: "Request body too large." }, 400);
  }
  let raw;
  try {
    raw = await request.text();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }
  if (raw.length > MAX_BODY_BYTES) {
    return json({ error: "Request body too large." }, 400);
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Body must be a JSON object." }, 400);
  }

  // callback_post_id must be a string: a JSON number would already have lost
  // precision, and it is never converted to a number.
  const { post_cuid: postCuid, callback_post_id: callbackPostId } = body;
  if (!validId(postCuid, MAX_POST_CUID_LENGTH)) {
    return json({ error: "post_cuid must be a non-empty string (max 64 characters)." }, 400);
  }
  // The platform is only known after the lookup, so here accept anything
  // either platform could own; the platform-specific rule is applied below.
  if (!validCallbackIdFor("Instagram", callbackPostId) && !validCallbackIdFor(GBP_PLATFORM, callbackPostId)) {
    return json({ error: CALLBACK_ID_ERROR }, 400);
  }

  try {
    // 4. Lookup by the real database ID.
    const post = await prisma.publishedPost.findUnique({
      where: { id: postCuid },
      select: { id: true, platform: true, callback_post_id: true },
    });
    if (!post) return json({ error: "Published post not found." }, 404);
    if (post.platform !== "Instagram" && post.platform !== GBP_PLATFORM) {
      return json(
        { error: "Only Instagram and Google Business Profile posts accept a callback_post_id.", code: "NOT_INSTAGRAM" },
        400,
      );
    }
    // An Instagram post still gets the strict Instagram rule (no '/', 64 max).
    if (!validCallbackIdFor(post.platform, callbackPostId)) {
      return json({ error: CALLBACK_ID_ERROR }, 400);
    }

    // 5. Atomic write-once update: only succeeds while the field is still empty.
    const written = await prisma.publishedPost.updateMany({
      where: { id: post.id, platform: post.platform, callback_post_id: null },
      data: { callback_post_id: callbackPostId },
    });
    if (written.count === 1) {
      return json({ success: true, post_cuid: post.id, callback_post_id: callbackPostId, updated: true });
    }

    // 6. Not written: a value is already stored (possibly by a concurrent call).
    const current = await prisma.publishedPost.findUnique({
      where: { id: post.id },
      select: { callback_post_id: true },
    });
    if (!current) return json({ error: "Published post not found." }, 404);
    if (current.callback_post_id === callbackPostId) {
      return json({ success: true, post_cuid: post.id, callback_post_id: callbackPostId, updated: false });
    }
    return json(
      { error: "A different callback_post_id is already stored for this post.", code: "CALLBACK_POST_ID_CONFLICT" },
      409,
    );
  } catch (error) {
    console.error("[N8nCallback] callback failed", { message: error?.message });
    return json({ error: "Could not store callback_post_id." }, 500);
  }
}
