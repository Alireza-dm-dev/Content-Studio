-- Additive: optional Instagram post title. Existing rows stay NULL; no backfill.
ALTER TABLE "PublishedPost" ADD COLUMN "title" TEXT;
