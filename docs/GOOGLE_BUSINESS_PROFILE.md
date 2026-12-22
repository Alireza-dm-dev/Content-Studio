# Google Business Profile posts

Content Studio can store and deliver single-image Google Business Profile (GBP)
posts. It reuses the Instagram upload, scheduling, publishing-mode and n8n
infrastructure. Publishing to Google itself is done by your n8n workflow, never
by this app.

- Platform value stored and sent everywhere: `Google Business Profile` (a plain
  string in `PublishedPost.platform`, so **no database migration is needed**).
- Where it appears: Brand workspace, between **Story Contents** and
  **LinkedIn Published Posts**.
- Not supported (refused by the API): title, carousel, reel/video, story, cover
  image, collaborators, Instagram caption checks.

## Images

| Rule | Value |
|---|---|
| Files per post | exactly 1 |
| Formats | JPEG, PNG, WebP (declared type must match the real format) |
| Aspect ratio | 16:9 or 4:3, at most **1 %** relative deviation |
| Orientation | EXIF rotation is applied before measuring (a phone photo stored sideways is judged as displayed) |
| Max file size | 100 MB (the app-wide published-post limit) |
| Max pixels | 100 million (decoded) |
| Processing | none: the image is never cropped, resized or re-encoded |

Validation runs in the browser (instant feedback) and again on the server
before anything is written, so a rejected image creates no row, no file and no
webhook. These limits are the app's current limits, **not** confirmed Google
limits; check Google's current media requirements before relying on them.

## Publishing payload

Same shape as Instagram. Only `Platform`, `Post Type`, `Title` and
`is_carousel` are GBP-specific. Real output of the payload builder:

```json
{
  "brand": "Acme Dental",
  "row_number": 12,
  "Post ID": "POST-0012",
  "post_cuid": "cm0gbpexamplepost000000001",
  "Platform": "Google Business Profile",
  "Post Type": "single_image",
  "Scheduled Date": "24/12/2026 10:00:00",
  "scheduled_date_utc": "2026-12-24T17:00:00.000Z",
  "brand_timezone": "America/Vancouver",
  "brand_local_publish_datetime": "2026-12-24T10:00:00",
  "Caption": "Holiday hours: open 10-4 on Dec 24.",
  "Title": "",
  "Hashtags": "",
  "Account / Profile": "",
  "Status": "draft",
  "Webhook Sent At": "2026-Dec-22 10:03",
  "Error Log": "",
  "Notes": "",
  "data": "",
  "output": "",
  "from_smartcc": false,
  "media_url": "https://files.example.com/cm0gbpexamplepost000000001/1.jpg",
  "files": [{ "media_type": "IMAGE", "image_url": "https://files.example.com/cm0gbpexamplepost000000001/1.jpg" }],
  "media": [{ "order": 1, "url": "https://files.example.com/cm0gbpexamplepost000000001/1.jpg", "media_type": "IMAGE" }],
  "media_count": 1,
  "is_carousel": false,
  "video_url": "",
  "thumbnail_url": ""
}
```

`post_cuid` is the real database ID of the post. `callback_post_id` is never
part of the publishing payload.

### Publishing modes (unchanged)

| Mode | Sends to production n8n | Uploads media |
|---|---|---|
| Production | yes (when public media is available) | yes |
| Trial | trial webhook only, after an explicit confirmation | yes |
| Save Only | no | no, until a manual send |

## n8n platform-routing requirements

The workflow behind `N8N_PUBLISHED_POST_WEBHOOK_URL` **must be updated before
GBP posts are sent to it**. Existing workflows commonly treat anything that is
not `LinkedIn` as Instagram, which would publish a GBP post to Instagram.

1. Add an explicit branch on `Platform == "Google Business Profile"`; do not
   rely on a default or fallthrough branch.
2. Make the default branch fail loudly for unknown platforms.
3. Use `Caption`, the single `media_url` / `files[0].image_url`, and
   `scheduled_date_utc` (or `brand_local_publish_datetime` + `brand_timezone`).
4. After a successful Google publish, call the callback below with `post_cuid`
   and the Google post resource name.
5. Handle the delete event (below) for this platform.

Verify with the Trial mode first: a Trial post goes only to the trial webhook.

## Callback

`POST /api/n8n/published-post-callback`, authenticated with
`Authorization: Bearer <N8N_CALLBACK_SECRET>` (the endpoint answers 503 if the
secret is not configured, 401 for a missing or wrong one).

```json
{
  "post_cuid": "cm0gbpexamplepost000000001",
  "callback_post_id": "accounts/104857600123456789012/locations/18446744073709551615/localPosts/9876543210123456789"
}
```

Success: `200 {"success":true,"post_cuid":"…","callback_post_id":"…","updated":true}`
(`updated:false` when the same ID is sent again). A different ID for a post
that already has one: `409 CALLBACK_POST_ID_CONFLICT` (write-once; the first
value is kept). Platforms other than Instagram and Google Business Profile
(for example LinkedIn): `400 NOT_INSTAGRAM`.

Accepted `callback_post_id` for a GBP post: an opaque string, stored exactly as
sent, of one or more `/`-separated segments made of letters, digits, `.`, `_`
and `-`, at most 255 characters. No empty segments, no `.`/`..` segments, no
whitespace, `?`, `#`, `%` or `\`. Instagram keeps its stricter rule (64
characters, no `/`). The ID is shown read-only in the GBP post detail as
"Google Business Profile Post ID".

## Delete webhook

Deleting a GBP post uses the existing `N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL`
(Settings table first, then environment; no hardcoded fallback).

| Post state | What happens |
|---|---|
| Save Only or Trial, never sent to production | Deleted locally. No request is sent. |
| Any post with a recorded production attempt, Production, or legacy | The delete event is sent first. The local post is removed only if n8n answers 2xx without reporting failure. |
| n8n unreachable, non-2xx, timeout, or `success:false` / `ok:false` / `deleted:false` / `error` in the body | The local post, its media and its callback ID are kept; the user sees the error and can retry. |

The event is identical in shape to the Instagram/LinkedIn one, with
`Platform: "Google Business Profile"`, `postId` = the internal post ID, the
embedded publishing payload under `post`, and `callback_post_id` **only when one
was saved** (GBP only). Headers `Idempotency-Key` and `X-Event-Id` carry
`published-post-delete:<postId>`, identical on every retry.

```json
{
  "event": "published_post.delete",
  "action": "delete",
  "eventId": "published-post-delete:cm0gbpexamplepost000000001",
  "requestedAt": "2026-12-22T08:28:42.765Z",
  "postId": "cm0gbpexamplepost000000001",
  "postRef": "POST-0012",
  "row_number": 12,
  "platform": "Google Business Profile",
  "Platform": "Google Business Profile",
  "brandId": "…",
  "brandName": "Acme Dental",
  "brand": "Acme Dental",
  "postType": "static",
  "status": "draft",
  "scheduledDate": "2026-12-24T17:00:00.000Z",
  "createdAt": "…",
  "deletedBy": { "userId": "…", "role": "admin" },
  "callback_post_id": "accounts/…/locations/…/localPosts/…",
  "post": { "…": "the publishing payload above" }
}
```

The app cannot verify Google itself. "n8n confirmed" is the only evidence a
Google post is gone, and the interface says so. The workflow must actually
delete the Google post and answer a non-2xx (or `success:false`) if it fails.

## Retention

Independent of Instagram and LinkedIn: at most **21 GBP posts per brand**.
Implemented in `lib/gbp-retention.js`, run once after a GBP post is created
(never on a page load), and never from an Instagram or LinkedIn action.

- Only the excess over 21 is removed, oldest first (upload date).
- A post is **removable only if n8n confirmed it published** (it has a
  `callback_post_id`) **and** it is not scheduled for today or later in the
  brand's timezone.
- Everything else is protected: drafts, Save Only and Trial posts, failed or
  pending deliveries, scheduled posts, posts without a callback, and the post
  that triggered the cleanup.
- Removal deletes the local row and its local files only. **No n8n delete
  webhook is sent, nothing is removed from Google, and remote media-server
  files are not touched.**
- The delete re-checks every protection in the same statement, so a post that
  changed in the meantime is not removed.

Limitations:

- If your workflow does not call the callback, GBP posts are never confirmed
  and are never auto-removed, so a brand can hold more than 21. This is
  deliberate: no delivery proof other than the callback exists.
- A removed post loses its stored Google post ID, so it can no longer be
  deleted from Google through this app. The Google post stays live.
- A protected post that later becomes removable is cleaned up at the next GBP
  upload, not at the moment it changes.
- Instagram's own cleanup (newest 21 by upload date, no protections) is
  unchanged. It still runs when an Instagram or LinkedIn post is created, and no
  longer runs when a GBP post is created.

## Deployment and integration checklist

1. No migration; deploy the code only. The app needs no new environment
   variable beyond those already used by Instagram: `N8N_PUBLISHED_POST_WEBHOOK_URL`,
   `N8N_PUBLISHED_POST_DELETE_WEBHOOK_URL` (or the Settings entries) and
   `N8N_CALLBACK_SECRET`.
2. **Update the n8n publish workflow first** (routing section above) and the
   delete workflow, then enable use of the section.
3. In a staging brand, create a GBP post in **Trial** mode and confirm the trial
   webhook receives `Platform: "Google Business Profile"`, `Post Type:
   "single_image"`, `Title: ""`, one image URL.
4. Send one production post. Confirm it appears on the right Google location,
   then confirm the workflow calls the callback and that the post detail shows
   the "Google Business Profile Post ID".
5. Delete that post and confirm the workflow receives the delete event with
   `callback_post_id`, deletes the Google post, and that the app removes its
   copy only after the workflow succeeds. Repeat once with the workflow failing
   and confirm the post is kept.
6. Delete a Save Only post and confirm **no** delete event arrives.
7. Confirm Instagram and LinkedIn publishing and deletion still route correctly.
8. Confirm the Today page and public review links are unchanged. They list only
   Instagram and LinkedIn and do not yet include GBP posts.
