# Pending pre-deployment checks

Checks that could not be run in the development environment and must be done
manually (with a browser and a configured OpenAI key) before deploying.
Tick each item and note the date and result.

## Task 2 — Web page references in calendar creation (commit `508eee2`)

Automated coverage: `tests/url-resource-security.test.mjs`, `tests/url-context.test.mjs`,
`tests/url-context-routes.test.mjs`; live fetching of real product/service pages was
verified from Node without the UI or AI.

- [ ] **Browser — post ideas:** enter a product page URL, a service page URL, an
      inaccessible URL (e.g. one that returns 403), the same URL twice (once with
      `?utm_source=…`) and URLs in several fields. Confirm the "Web pages used as
      references" panel lists each link once with the right status (analysed /
      failed / skipped / partial) and source fields, and the warning toast appears
      for unreadable links.
- [ ] **Browser — More Ideas:** click "More Ideas"; the panel switches to the latest
      run's statuses and reopens when a link failed.
- [ ] **Browser — calendar creation:** same inputs in the calendar form; the panel
      appears on the review step and stays visible after the toast disappears.
- [ ] **Live OpenAI — influence:** with fetching on, generated ideas/posts use facts
      that exist only on the fetched page (e.g. product name, price, availability
      from `https://www.adafruit.com/product/5812`).
- [ ] **Live OpenAI — no invention:** for an inaccessible URL, the output does not
      describe that page or attribute facts to it.

## Task 3 — Carousel slide-count reliability

Automated coverage: `tests/carousel-slide-reliability.test.mjs`, `tests/slide-count.test.mjs`,
`tests/carousel-fallback-routes.test.mjs`.

- [ ] **Browser — regeneration:** on a 5-slide carousel run Visual ideas only, Entire
      post, Enrich post, Image text only and a Custom Instruction; each keeps 5 slides
      after a page refresh.
- [ ] **Browser — Change slide count:** 5 → 3, 3 → 5 and 2 → 10 show the right number of
      slides in the calendar table and post detail after refresh; previously generated
      slide images move off the post (still on /generated-media).
- [ ] **Browser — Custom Instruction "make it 6 slides":** the info toast explains the
      slide-count workflow was used.
- [ ] **Browser — manual edit:** delete a slide line in Content Structure and save; the
      remaining slides keep their own visual notes and image text, and the toast lists
      the change. Editing Visual Direction for the wrong number of slides shows the
      conflict message and saves nothing. Same checks in the unsaved review table.
- [ ] **Browser — single-slide image prompt:** the slide picker lists exactly the
      post's slides; the generated prompt describes only that slide and ends with the
      4:5 line (or the manually chosen ratio).
- [ ] **Browser — legacy carousel:** a post whose fields disagree shows the amber
      warning in the regenerate panel and is not changed by opening it.
- [ ] **Live OpenAI — retry:** watch the server log for `attempt 1 rejected` /
      `slide check failed` lines; a retry should normally succeed, and a double failure
      should show the "post was not changed" error with the post unchanged.

## Task 1 — Product Introduction regeneration and image reference files

Automated coverage: `tests/product-introduction.test.mjs` (real routes, real HTML /
JSON-LD extraction and SSRF validation with a fake socket, image byte validation,
vision payload, post isolation, authorization, retry, stale outputs, ratios).

- [ ] **Browser — saved post:** open a saved post's regenerate panel, choose Product
      introduction, enter a real product page URL and upload a product photo. The
      upload shows the image icon, dimensions and a "complete" interpretation; the
      Product information panel lists the page as analysed with found / missing facts;
      the post's title, structure, visuals, Image Text, caption and hashtags are about
      that product after a page refresh; platform, format, date, number and status are
      unchanged; previously generated images move off the post (still on
      /generated-media).
- [ ] **Browser — unsaved post:** same flow in the calendar review step; the uploaded
      image appears only in that post's panel (open another post: its panel is empty).
      Select two files at once: both appear. Save the calendar and open that post: the
      files are listed as its post-specific references, and only there.
- [ ] **Browser — step navigation:** on the review step upload files to two posts and
      edit one, click Back, then "Return to calendar review": edits and each post's files
      are still there. Delete a post, add a row: the new row has no files. Generate the
      calendar again: no files carry over. Changing the Brand removes the draft. (A page
      reload still discards the unsaved calendar.)
- [ ] **Browser — upload limit:** drop more than five files at once on a post; at most
      five are stored, the others show the limit message.
- [ ] **Browser — photo privacy / orientation:** upload a phone photo taken in portrait
      with location on; it is interpreted the right way up.
- [ ] **Browser — different products:** a product page plus a photo of another product
      shows the "Different products?" warning, changes nothing, and after choosing a
      source and re-running, the post mentions only that product.
- [ ] **Browser — thin evidence:** a page with only a product name is refused; a photo
      without a spec sheet gives a short introduction with the "limited information"
      note.
- [ ] **Browser — failures:** an unreachable URL with no files shows the 422 message and
      the "could not be analysed" report; a renamed text file (`fake.png`), a JPEG named
      `.png` and a very large image show clear upload errors; the Introduce Product
      button is disabled with no URL and no files.
- [ ] **Browser — carousel / ratios:** a carousel keeps its slide count; its image prompt
      ends with the 4:5 line (Stories / Reels 9:16, manual ratio when chosen).
- [ ] **Live OpenAI — vision:** a real product photo produces a sensible interpretation
      (visible text copied, no specifications guessed from appearance); a photo without
      legible branding gets an empty product list.
- [ ] **Live OpenAI — no invention:** with a product page that has no price or
      specifications, the generated post mentions neither; with a page that has them,
      the post uses the exact values.
- [ ] **Live product pages:** try 2–3 real shop pages (e.g. Shopify / WooCommerce) to
      confirm JSON-LD extraction and the found / missing checklist on real markup;
      pages that need JavaScript are reported as having too little readable text.
- [ ] **Template provisioning:** on the production database run
      `npm run template:calendar-image-interpreter:apply` (create-only), or confirm the
      template appears in the Prompt Library after the first image upload. Do **not**
      run `npm run seed` on production for this: the seed also edits seed data and
      removes templates it does not list.
- [ ] **Server image decoder:** `sharp` is now a direct dependency. After `npm ci` on the
      server, upload one JPG, PNG and WebP; an `IMAGE_VALIDATION_UNAVAILABLE` error
      means the platform binary is missing.
- [ ] **Real photos:** upload a few phone-camera JPEGs (including large ones) and
      exported PNG / WebP files to confirm none is wrongly reported as damaged.

Run in development (not a browser or live-AI check): evidence extraction on public pages
from Node (2026-12-03) — `adafruit.com/product/5812` gave full evidence with correct
price, specifications and features; the shop home page was refused as insufficient;
`raspberrypi.com` returned HTTP 403. Template provisioning and calendar-save
re-linking were run against a temporary SQLite database.
