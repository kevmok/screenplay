# GitHub

Public GitHub repository pages, recorded signed out, such as a repo's README for a how-to. The facts below come from a quick-tips video recorded in the cold-start test on 2026-09-30, and a headless check of a public repo page the same day.

## Prep answers

1. **Side effects:** none when signed out and read-only. Leave Star, Fork, Watch, and Sign in alone.
2. **Seeded data:** none.
3. **Test run:** not needed. The page is static, so the pre-flight check and the dry run are enough.
4. **Privacy check:** yes, if the taste file asks for one. A README's code samples show `localhost` URLs, which the privacy check ignores by default. Signed out, no email shows.

## Access

- URL: the repo's page, `https://github.com/<owner>/<repo>`. There's no config key; the brief names the URL.
- Sign-in: none. The site stays out of `signin.sites`, as [sign-in.md](../sign-in.md#public-pages) describes for public pages.
- Page data: none.

## Targets

| Element             | Target                                                               |
| ------------------- | -------------------------------------------------------------------- |
| The rendered README | `article.markdown-body`                                              |
| A README section    | `{ role: "heading", name: "<heading text>" }`, such as "Get started" |
| A code block        | `article.markdown-body pre`, picked by its text in `page.evaluate`   |

Each README heading has an anchor: `<repo url>#<heading-slug>`, such as `#get-started`, opens the page scrolled to that heading.

## Behavior

- Signed out, the headless page shows no cookie banner, sign-in prompt, or dialog over the content (2026-09-30).
- The README's tab bar ("README", "License") is sticky, 48 px tall, and covers the top of the viewport once the page scrolls. An anchor URL puts the heading just below it. When scrolling a heading into view, leave a margin of 100 px or more above it, or the bar hides it.
- A fork's page shows a line such as "This branch is up to date with `<upstream>`:main". It's page text, not a dialog.
- Relative dates ("5 days ago") and counts (stars, forks) change between takes, so the narration leaves them out.

## Cleanup

Nothing to clean up.

## Test runs

- 2026-09-30: headless Chromium, 1920 × 1080, signed out. The README rendered within 3 seconds, and every heading and code block was readable.
