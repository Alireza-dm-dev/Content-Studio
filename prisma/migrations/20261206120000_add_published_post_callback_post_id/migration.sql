-- Additive: Instagram post ID returned by n8n after publication. Existing rows stay NULL; no backfill.
ALTER TABLE "PublishedPost" ADD COLUMN "callback_post_id" TEXT;
