# Task 02: Core repositories and the letter queue

## Objective

`src/core` reads and writes members, settings and letters, and builds the list of letters
the next send would make from the ported catalog, legal and letter modules.

```yaml
# --- task ownership contract ---
writes:
  - src/core/repositories/privacy-members.ts
  - src/core/repositories/privacy-settings.ts
  - src/core/repositories/privacy-letters.ts
  - src/core/data-broker-queue.ts
  - src/core/index.ts
  - tests/core/data-broker-repositories.test.ts
  - tests/core/data-broker-queue.test.ts
reads:
  - src/core/data-broker-types.ts
  - src/core/data-broker-catalog.ts
  - src/core/data-broker-legal.ts
  - src/core/data-broker-letters.ts
depends_on: ["01-schema"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # contract for the UI and sending tasks
```

## Requirements

- [ ] Repositories for the three tables, wired into `Repositories` (no name collisions in the barrel).
- [ ] `nextLetters(repos, today)`: for each member with consent other than `none` and each enabled broker with a privacy mailbox that has no `sent` letter for that member, the composed letter (ported `data-broker-letters.ts`), with its legal basis; at most 10 per day counting letters already sent today.
- [ ] A letter's recipient comes only from the catalog (`privacy_email`), never from user input or a reply.

## Acceptance Criteria

1. Members with consent `none` produce no letters; a guardian letter is voluntary and signed by the owner — verification: unit test.
2. The daily cap of 10 holds across two calls on the same day — verification: unit test.
3. Broker choices (enabled/disabled) change the queue — verification: unit test.
