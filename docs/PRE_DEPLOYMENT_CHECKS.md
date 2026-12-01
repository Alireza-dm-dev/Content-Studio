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
