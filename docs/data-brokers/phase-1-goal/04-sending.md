# Task 04: Sending through Outlook and the letter record

## Objective

The Letters page's Send button sends the previewed letters through `outlook_send` and
records each one, so no letter is sent twice and the page shows what went out.

```yaml
# --- task ownership contract ---
writes:
  - src/core/data-broker-send.ts
  - src/modules/data-brokers/LettersPage.tsx
  - tests/core/data-broker-send.test.ts
reads:
  - src/outlook.ts
  - src/core/data-broker-queue.ts
depends_on: ["02-core"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # outward mail path
```

## Requirements

- [ ] Send asks for confirmation listing the count and recipients, then sends one letter at a time, recording `queued` → `sent` (with message id and `due_at` = sent + the legal response days) or `failed` with the error code only.
- [ ] Recipients only from the catalog; the From is the user's connected Outlook account; nothing is sent without a click.
- [ ] A failed send never retries by itself; the letter can be sent again from the page.

## Acceptance Criteria

1. With a fake `outlook_send`, three approved letters are sent and recorded; sending again sends nothing — verification: unit test.
2. A failure records `failed` with the code and no personal data in the log — verification: unit test.
