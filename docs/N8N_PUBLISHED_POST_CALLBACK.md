# n8n published-post callback

After n8n publishes an Instagram post it reports the Instagram post ID back to Content Studio. The ID is stored in `PublishedPost.callback_post_id` and shown read-only in the post detail modal.

## Endpoint

`POST /api/n8n/published-post-callback`

This is the only route that bypasses session login (exact path, `POST` only, see `proxy.js`). It authenticates itself with a shared secret.

## Environment variable

`N8N_CALLBACK_SECRET` (server-side only). Use a long random value, e.g. `openssl rand -base64 32`. If it is missing or empty the endpoint fails closed and returns `503`.

## Authentication

```
Authorization: Bearer <N8N_CALLBACK_SECRET>
Content-Type: application/json
```

## Request

```json
{
  "post_cuid": "<value of post_cuid from the publish payload>",
  "callback_post_id": "18012345678901234"
}
```

- `post_cuid`: the database ID, sent to n8n in the Instagram payload as `post_cuid`.
- `callback_post_id`: must be a JSON **string** (a JSON number is rejected; large IDs lose precision as numbers). 1-64 characters: letters, digits, `.`, `_`, `-`.

## Behaviour

- Write-once and atomic: the first ID stored wins. Only `callback_post_id` is changed; status, schedule, caption and `jsonPayload` are untouched.
- Repeating the same ID is a success (safe to retry).
- A different ID for a post that already has one is rejected with `409`.
- Instagram posts only.

## Responses

| Code | Meaning |
|---|---|
| 200 | Stored, or the same ID was already stored |
| 400 | Invalid JSON, missing/empty/non-string/over-long fields, or the post is not an Instagram post (`code: NOT_INSTAGRAM`) |
| 401 | Missing or incorrect bearer token |
| 404 | Unknown `post_cuid` |
| 409 | A different `callback_post_id` is already stored (`code: CALLBACK_POST_ID_CONFLICT`) |
| 503 | `N8N_CALLBACK_SECRET` is not configured on the server |

Success body:

```json
{
  "success": true,
  "post_cuid": "<post_cuid>",
  "callback_post_id": "18012345678901234",
  "updated": true
}
```

`updated` is `false` when the same ID had already been stored.

## n8n HTTP Request node

1. Add an **HTTP Request** node after the node that publishes to Instagram and returns the media ID.
2. Method: `POST`. URL: `https://<your-content-studio-host>/api/n8n/published-post-callback` (HTTPS in production).
3. Authentication: **Generic Credential Type > Header Auth**. Name `Authorization`, value `Bearer <N8N_CALLBACK_SECRET>` (keep it in an n8n credential, not in the workflow JSON).
4. Send Body: on, Body Content Type `JSON`, fields:
   - `post_cuid`: expression `{{ $('Webhook').item.json.body.post_cuid }}` (adjust to your trigger node name/path)
   - `callback_post_id`: expression `{{ String($json.id) }}`, so it is always a string
5. Only call it after a successful publication. Retrying on failure is safe.
