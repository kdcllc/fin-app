# Goal: data-brokers-hardening (phase 4, completed)

Status: completed. Every candidate item below shipped across 0.47.1 (reply reading, Tavily
transport, import polish), 0.51.0, 0.52.0 and 0.53.x (conversation matching, the Junk
label, the per-run model budget); the kit-guard and README schema items are also resolved.
Checked against the code on 2027-01-01. The list is kept as the record of what phase 4 covered.

## Candidate items

### Reply reading (from phases 2 and 3)

- Browser-style quote tokenizing, so benign sloppy HTML with a stray quote
  (`<img alt=Dave's …>`) sorts normally instead of going to Needs review.
- `display:none!important;display:block` precedence; a `compauth` segment with a duplicate
  property skipping the veto.
- Match replies by Graph `conversationId` / `In-Reply-To` as well as the ref token; imported
  letters carry fin-app's ref, so replies to letters the old project sent match only through
  the one-letter-per-broker fallback.
- Read the Junk folder as well as the Inbox (needs a decision: more mail, more noise).
- A per-run model budget (worst case today: 200 messages × 30 s timeout).

### Sightings (phase 3)

- Tests for the production Tavily transport's no-redirect, 2 MB cap and timeout (code-read
  only today); a mid-body drop reported as "too large".
- The 2 MB response cap is reached before page text is cut, so a few large pages make a person `too_large` for that search.
- Check Tavily's `Authorization: Bearer` header and quota codes 432/433 against Tavily's documentation (taken from the source client).
- Close the export reader's small time-of-check/time-of-use gap (`O_NOFOLLOW`).
- A lint rule against console output in `src/core` (nothing logs page text today, but nothing
  enforces it); per-person writes in one transaction.

### Import (phase 3)

- Import stays enabled for a plan with nothing to import; React keys built from text; the
  replace preview shows raw consent values; message-level `id`/`response_days` not listed.

### Tests and wording

- Sightings error-code test coverage (`store_failed`, `rejected`, `too_large`,
  `invalid_request`); flow-test assertions listed in the phase 3 PR backlog; help labels for
  the import choices; the help topic's page link (now Sightings) could list Replies too.

### Housekeeping

- The kit guard flags `_kit/memory.sh` (unchanged since phase 1): decide which
  copy is canonical and re-run `/agent-kit`.
- `README.md` schema-version history stops at version 33.

## Decisions needed

1. Which groups above to include (all, reply reading only, …)?
2. Read Junk as well as the Inbox?
3. Release as 0.40.x patches or one 0.41.0?

The full lists, with the evaluator that raised each item, are in the PRs that shipped
0.39.0 and 0.40.0 (sections "Backlog (not fixed here)").
