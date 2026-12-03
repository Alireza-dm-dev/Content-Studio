# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Claude Code Working Rules

### Token Saving Rules

When working on this project:

1. Do not scan the entire codebase unless explicitly requested.
2. Before editing, identify the smallest set of files needed.
3. Use search/grep before opening large files.
4. If a file is very large, inspect only the relevant sections.
5. Do not re-read files already inspected in the same session unless necessary.
6. For large features, propose a plan first, then wait for approval.
7. Refactor large files into smaller feature-based components before adding more logic.
8. Preserve existing architecture and avoid unnecessary dependencies.
9. Do not modify unrelated files.
10. After changes, summarize:
   - files changed
   - reason for change
   - testing command/result

### Large File Handling

If a requested change touches a large page or component:

1. First identify the exact functions, components, routes, or API handlers involved.
2. Avoid loading the full file unless required.
3. Prefer small, targeted edits.
4. If the same large file is edited repeatedly, recommend splitting it into smaller files before continuing.
5. When refactoring, preserve current behaviour and UI unless the task specifically asks for changes.

### Before Editing

Before making code changes, briefly state:

1. Which files need to be inspected.
2. Why those files are needed.
3. Whether the task can be completed without scanning the whole project.

## Commands

```bash
npm run dev          # start dev server (default port 3000)
npm run dev -- --port 3030   # start on a specific port
npm run build        # production build (also used to catch compile errors)
npm run lint         # run ESLint
npx prisma migrate dev --name <name>   # create and apply a new migration
npx prisma generate  # regenerate Prisma client after schema changes
npx prisma studio    # open Prisma Studio GUI
```

No test suite is configured.

## Architecture

### Stack quirks to know

- **Next.js 16 / Turbopack** — Read `node_modules/next/dist/docs/` before writing Next.js code; APIs may differ from training data (see AGENTS.md).
- **shadcn/ui uses Base UI**, not Radix UI primitives. Most components in `components/ui/` are built on `@base-ui/react`. The `Button` component is a special case: it wraps `@base-ui/react/button` but adds `asChild` support via `@radix-ui/react-slot` — always use `<Button asChild>` for link-as-button patterns, do **not** use Base UI's `render` prop on Button.
- **Tailwind CSS v4** — config is in `app/globals.css` via `@import "tailwindcss"`, not `tailwind.config.js`.
- **Fonts** — use `geist` npm package (`geist/font/sans`, `geist/font/mono`), NOT `next/font/google`. The Google Fonts path fails in offline/build environments.

### Prisma 7 + SQLite setup

Prisma 7 has a split configuration: schema is in `prisma/schema.prisma` (no `url` field in datasource), and the DB URL lives in `prisma.config.ts` (reads `DATABASE_URL` from `.env`).

- **Migrations** use `DATABASE_URL="file:./dev.db"` which resolves to the **project root** (`dev.db`), not `prisma/dev.db`.
- **Runtime client** (`lib/prisma.js`) uses `@prisma/adapter-better-sqlite3` with a `{ url: "file:<abs-path>" }` config. The absolute path must point to the root `dev.db`.
- After any schema change: run `prisma migrate dev` then `prisma generate`. The generated client lands in `lib/generated/prisma/`.

### Data flow

All database access goes through `lib/prisma.js` (singleton). Server Components and API Route Handlers import `prisma` directly from there. Client Components call API routes via `fetch`.

- **Server Components** (pages that fetch data) use `export const dynamic = "force-dynamic"` to prevent static caching.
- **API routes** are in `app/api/` and follow REST conventions.
- `searchParams` in server page components must be awaited: `const params = await searchParams`.

### Local file storage

Uploaded files are stored under `public/uploads/` with three subdirectories: `images/`, `videos/`, `logos/`. Paths stored in the DB (`filePath` fields) are relative to `public/`.

### Web page references (URL analysis)

Calendar generation and post-idea routes fetch links found in their fields via `lib/url-context.js` → `lib/url-resource-utils.js`.

- Never fetch a user-supplied URL with global `fetch`; use `fetchAndExtractResource` (SSRF checks, DNS-pinned lookup, redirect re-validation, size/time caps).
- Fetched page text is untrusted: it only enters prompts through `buildUrlContextBlock` (delimited, sanitised, "data not instructions"). Unreadable links are listed so the model never describes them.
- HTML parsing in `url-resource-utils.js` must stay linear (indexOf scans). Do not add lazy `[\s\S]*?</tag>` or `<[^>]+>` regexes — they block the event loop on hostile pages.

### Carousel slide count

Slide count is not stored: it is derived from Content Structure headings (`findSlideHeadings` / `parseSlideCountFromContentStructure` in `lib/calendar-post-utils.js`) and must agree with the per-slide Visual Direction notes and the on-image text slides.

- Regeneration (both routes) goes through `runValidatedRegeneration` in `lib/calendar-slide-regeneration.js`: every scope keeps the count, an explicit slide total in a Custom Instruction is routed to the `change_slide_count` workflow, and a wrong-count response gets one targeted retry, then a 422 with nothing written.
- Manual edits that change the count are synced by `lib/calendar-slide-sync.js` (PATCH route + unsaved review table); conflicting hand edits are refused, stale image outputs are detached in the same transaction (never deleted).
- Single-slide image prompts use `selectCarouselSlide` / `scopePostToSlide` so the AI only sees the selected slide.
- Unverified browser / live-AI checks are tracked in `docs/PRE_DEPLOYMENT_CHECKS.md`.

### Product Introduction and image references

- `product_introduction` is a regular regeneration scope (`SCOPE_FIELDS`, same writable fields as `entire_post`); flow and prompt in `lib/product-introduction.js` (`prepareProductIntroduction`, shared by both routes), evidence rules in `lib/product-evidence.js`.
- Evidence is split into confirmed (with supporting text), visual-only (appearance) and unavailable. Keywords or headings never confirm anything; a product name alone is insufficient (422). Conflicting products return 409 `PRODUCT_MISMATCH` until the user picks a source; nothing is merged. Saved posts write + detach image outputs in one transaction.
- Post reference images (JPG/PNG/WebP) go through `lib/calendar-attachment-image.js`: byte format, header limits, container completeness, no animation, then a full `sharp` decode. Only a metadata-free re-encoded copy (`sanitizeImageForAI`: EXIF/GPS/XMP removed, orientation applied) is sent to the vision model; the stored original is untouched. Never send the uploaded buffer to a provider.
- The five-per-post cap is enforced atomically by `createReferenceWithinLimit` (`lib/calendar-reference-limit.js`: insert, then count, in one transaction).
- Unsaved posts: each has a `draftPostId`; its files use purpose `calendar_draft_post_reference:<draftPostId>` (`lib/calendar-draft-references.js`) and are usable only with that id by the uploader in that brand. `POST /api/calendars` re-links them to the created post (`lib/calendar-draft-save.js`).
- The creation page owns the unsaved calendar (`lib/calendar-wizard-draft.js`), so step navigation keeps ids and references. Never copy references to another `draftPostId`; removed or replaced posts drop theirs. Deferred improvements are listed in `docs/ROADMAP.md`.
- Every Prompt Library template created at runtime must also be listed in `prisma/seed.js` `TEMPLATES`: the seed deletes unlisted slugs.

### Settings

App settings (e.g., `OPENAI_API_KEY`) are stored in the `Settings` table as key-value pairs via `/api/settings`. The `OPENAI_API_KEY` in `.env` is a fallback placeholder only.
