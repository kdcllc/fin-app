# Task 05: GitHub Pages site and headless screenshots for 0.37–0.39

## Objective

The website (`site/`, deployed by `.github/workflows/pages.yml`) describes the work
shipped since its last refresh (0.36.1): book encryption (0.37.0), the Data brokers
module's sending (0.38.0) and replies/follow-ups (0.39.0). The isolated screenshot
pipeline (`scripts/site-screenshots/`, fictitious demo book in a temp dir, Xvfb +
tauri-driver) seeds an invented household with letters and replies and captures a new
`data-brokers.png` of the Replies page, and the full capture runs headless end to end.

## Dependencies

- 01-schema-graph-read, 02-core-replies, 03-replies-ui, 04-tests-release (the debug build must contain the final code)

```yaml
# --- task ownership contract ---
writes:
  - site/index.html
  - site/screenshots/
  - scripts/site-screenshots/seed.ts
  - scripts/site-screenshots/capture.mjs
  - scripts/site-screenshots/capture.sh
  - scripts/site-screenshots/README.md
  - site/screenshots/README.md
reads:
  - CHANGELOG.md                     # 0.37.0, 0.38.0, 0.39.0 sections
  - src/modules/data-brokers/
  - src/core/index.ts
  - docs/data-brokers/README.md
depends_on:
  - "01-schema-graph-read"
  - "02-core-replies"
  - "03-replies-ui"
  - "04-tests-release"   # sequential: the rebuild must include the final version and help
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: light
```

## Requirements (exhaustive — the evaluator verifies every item)

### Site text (`site/index.html`)

- [ ] "For your household" (or "Also in the box", whichever fits the existing structure) gains a Data brokers entry: ask data brokers to delete your family's personal information, letters you read before they go, sent from your own Outlook, a daily cap, replies sorted for you (rules, then your local model), confirmation links you open yourself, follow-ups you approve. Plain words, same tone and markup patterns as neighbouring entries.
- [ ] "Private by design" or the security area mentions book encryption (passphrase, printed recovery key, encrypted shared books) from 0.37.0.
- [ ] The screenshots section gains a `data-brokers.png` figure with alt text and caption in the existing pattern.
- [ ] No claim the app does not make (e.g. no "removes you from the internet", no automatic sending).
- [ ] HTML stays valid: every tag balanced, existing anchors (`#features-title`, `#download-title`, …) unchanged.

### Screenshot pipeline

- [ ] `seed.ts` adds, through the public core API only: privacy settings with a residence state, two invented members (owner + one adult family member with consent), a few sent letters to catalog brokers, and replies covering at least Done, Confirmation link (with an on-domain `link_url`), Needs more information and Needs review; every name invented, `.test` or catalog broker domains only, no real person.
- [ ] `capture.mjs` captures `data-brokers.png` on the Replies page after it renders; the Replies page's on-open mailbox check must not reach the network — the isolated app has no Outlook connection, so the page shows its "not connected" state above the stored replies (or the seed's state makes the page skip the check); the shot is taken without pressing Check replies.
- [ ] `capture.sh`, `scripts/site-screenshots/README.md` and `site/screenshots/README.md` say fourteen screenshots and list `data-brokers.png` in the table.
- [ ] The full pipeline runs headless: `scripts/site-screenshots/capture.sh --rebuild` exits 0 and writes all fourteen PNGs at 1600×1000; the run's isolation (temp HOME, refusal of a book outside the temp dir, dead proxy) is unchanged.

## Acceptance Criteria

1. The headless capture succeeds end to end — verification: command output (`scripts/site-screenshots/capture.sh --rebuild; echo rc=$?` ends with `rc=0` and 14 `captured *.png 1600x1000` lines).
2. `site/screenshots/data-brokers.png` exists, is 1600×1000 and shows the Replies page — verification: command output (`file site/screenshots/data-brokers.png`) and screenshot (the evaluator opens the PNG).
3. Site text covers encryption and data brokers with no over-claim, HTML balanced — verification: command output (`python3 _memory/work/goals/data-brokers-replies/tagcheck.py site/index.html` prints `balanced`) and evaluator read.
4. Seed data is invented — verification: evaluator read of `seed.ts` diff (names, domains, no real data).
5. Isolation unchanged — verification: command output (`git diff main -- scripts/site-screenshots/capture.sh | grep -E '^-.*(mktemp|HOME=|XDG_|proxy|refus)'` prints nothing).

## Files to Read

- `scripts/site-screenshots/README.md`, `capture.sh`, `capture.mjs`, `seed.ts` — the pipeline and its isolation.
- `site/index.html`, `site/style.css` — structure and patterns.
- `CHANGELOG.md` 0.37.0 and 0.38.0 sections; `docs/data-brokers/README.md`.
- `src/modules/data-brokers/RepliesPage.tsx` (task 03) — what renders and when it checks.

## Files to Create / Change

- `site/index.html`; `site/screenshots/*.png` (all fourteen regenerated by the run, `data-brokers.png` new).
- `scripts/site-screenshots/seed.ts`, `capture.mjs`, `capture.sh`, `README.md`.

## Constraints

- Must: run only the isolated pipeline; invented data only; keep every isolation step.
- Must NOT: run `tauri dev` or open any real book; edit app source; touch `CHANGELOG.md` or version files (task 04).

## Verification

- `scripts/site-screenshots/capture.sh --rebuild` (several minutes for the debug build).
