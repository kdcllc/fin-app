# Task 02: Core — sightings (queries, matching, seen / gone / back)

## Objective

`src/core` can run one sightings pass on **Search now**: for each consenting adult it
builds the source project's three queries (name, city and state only), calls an injected
search port, keeps only hits on catalog broker domains, labels them with the ported
matching rules, and stores URL + label per member and broker; a listing missed by two
passes in a row after its letter is marked gone, and back when found again.

## Dependencies

- 01-schema-tavily-export (schema 0041, `TavilySearchResult` shape)

```yaml
# --- task ownership contract ---
writes:
  - src/core/data-broker-sightings.ts
  - src/core/repositories/privacy-sightings.ts
  - src/core/repositories/privacy-settings.ts
  - src/core/index.ts
  - src/core/README.md
  - tests/core/data-broker-sightings.test.ts
  - tests/core/data-broker-repositories.test.ts
reads:
  - src/data-brokers-ipc.ts            # TavilySearchResult shape only (core defines its own structural type)
  - src/core/data-broker-catalog.ts    # BROKER_CATALOG, enabledBrokers
  - src/core/data-broker-types.ts      # Broker.kind/aliases, PersonProfile
  - src/core/data-broker-queue.ts      # bookHousehold
  - data-broker-removal/src/dbr/search/match.py   # port (code only)
  - data-broker-removal/src/dbr/sightings.py      # port (code only)
depends_on:
  - "01-schema-tavily-export"
owner: implementer
rewrite_semantics: whole-file   # new files; index.ts, README.md, privacy-settings.ts and the repositories test edited by targeted insertion
eval_depth: full   # interface consumed by tasks 04 and 05; privacy surface (what is sent outside)
```

## Requirements (exhaustive — the evaluator verifies every item)

### Ports and repositories

- [ ] Core defines `SearchHit { url; title; content; rawContent: string | null }` (matching reads title, content and page text; page text is never stored), `SearchResult { results; dropped; truncated }` and `type SearchPort = (query: string, includeDomains: readonly string[], maxResults: number) => Promise<SearchResult>` (structurally equal to task 01's wrapper; no Tauri import in core).
- [ ] `repositories/privacy-sightings.ts` (`repos.privacySightings`): `listFor(memberId)`, `list()`, `upsertSeen(row, at)`, `markMissed(id, at)`, `setStatus(id, status)`, `recordSearch(memberId, at, hits, errorCode)`, `lastSearches()` (newest per member) over `privacy_sightings` / `privacy_searches`; registered on `Repositories` in `src/core/index.ts`.
- [ ] `privacy-settings.ts` reads/writes `sightings_enabled` and `sightings_notice_at` (`setSightings(enabled, noticeAt)`); turning on without a notice timestamp is rejected. `save()` never writes `sightings_enabled`/`sightings_notice_at`; only `setSightings` does (test: `save()` with stale sightings values leaves them unchanged).

### Queries (port of `queries_for`)

- [ ] `queriesFor(person, brokers)`: the name has `"` removed and whitespace collapsed (source); none when the person has no address or an empty name; otherwise exactly three: `"<name>" <city> <state>`, `"<name>" <state>`, and the first limited to people-search broker domains and aliases (deduplicated, first 20). Only full name, first address city and state are ever sent — never other names, birth year, street, phone, email or relatives (a test inspects every query string for each of those invented values).

### Matching (port of `match_hit`, `broker_for_host`)

- [ ] `brokerForHost(host, brokers)`: host (lower-cased, trailing dot and leading `www.` removed) equals a broker domain/alias or is a dot-suffix of one; longest wins; no lookalikes (`spokeo.test.evil.test` ≠ `spokeo.test`).
- [ ] `matchHit(person, hit, brokers, year)` (`year` = UTC year of `runSightings`'s `now`): only `https?` URLs ≤ 2 048 chars whose authority has no `\` or `@`, on a catalog broker; labels `possible` / `likely` / `confirmed` and `not_me` from the source's name, street, city, age-near-name (age more than 2 years off ⇒ `not_me`) and relative signals with the source's precedence; `not_me` and non-catalog hits are dropped. Each label has at least one positive and one negative test with invented text; one test puts the only street/city signal in rawContent and gets the higher label.

### Pass (`runSightings`)

- [ ] `runSightings(repos, search, now)` throws `sightings_off` (no search call) when `sightings_enabled` is 0 or `sightings_notice_at` is null; a module-level flag rejects a second concurrent pass with `already_searching`.
- [ ] `queriesFor` and `brokerForHost` use the full catalog (`BROKER_CATALOG`, as the source does), not only the brokers enabled for letters.
- [ ] Eligible people: consent `self` or `agreed`, not archived; `guardian` and `none` are never searched (a test proves no query contains their name).
- [ ] Per person: runs the three queries (max 10 results each), matches, and for each kept hit upserts by (member, broker, url): new ⇒ `seen`; existing `seen`/`back` ⇒ last_seen updated, misses 0; existing `gone` ⇒ `back`. Existing sightings of that person not found this pass get `misses + 1` only when their label is not `possible` and a `sent` letter to that broker for that person has `sent_at` before `now` (otherwise misses are unchanged); at `misses >= 2` the status becomes `gone` (source `record_pass`). A URL found by more than one query keeps its highest label; a re-found sighting's label is raised, never lowered. A person whose three queries did not all succeed gets no upserts and no misses, only the `privacy_searches` row with the error code. Only URL, label, broker, dates and counts are stored — never title, content or page text (a test asserts no stored column contains the hit's title, content or rawContent).
- [ ] Each person's pass records a `privacy_searches` row (hits, or the error code); a search error for one person (`quota`, `invalid_key`, `no_key`, `offline`, `busy`) stops the pass for everyone with that code reported, keeping what was stored; `no_key`, `invalid_key` and `store_failed` stop before the next query; `rejected`, `too_large` and `invalid_request` for one person record that person's error and the pass continues with the next person.
- [ ] Returns `{ people, queries, kept, newSeen, gone, back, errorCode }`.
- [ ] Gone/Back never touch letters or follow-ups (a test asserts `privacy_letters` is unchanged after a pass).

### Exports and docs

- [ ] New names used by task 04 re-exported from `src/core/index.ts`; `src/core/README.md` rows for the new files and the privacy rule (what is sent).

## Acceptance Criteria

1. Queries, matching, labels and lookalike rejection behave as listed — verification: unit test (`npx vitest run tests/core/data-broker-sightings.test.ts`).
2. Nothing but name, city and state ever reaches the search port; ineligible people are never searched; off ⇒ no call — verification: unit test with a recording fake port.
3. Seen → gone (two misses after a sent letter) → back, no letter changes, only URL/label stored — verification: unit test against a temp-dir book.
4. Repository and settings round-trips — verification: unit test (`npx vitest run tests/core/data-broker-repositories.test.ts`).
5. Types and lint clean — verification: command output (`npx tsc --noEmit -p .` exit 0; `npx eslint src/core tests/core` exit 0).

## Files to Read

- `reads` above; `src/core/index.ts` (Repositories ~L1050-1160), `src/core/repositories/privacy-settings.ts`, `src/core/repositories/privacy-replies.ts` (pattern), `src/core/README.md`.
- Source port, code only: `search/match.py` (whole), `sightings.py` (whole).
- `.claude/rules/typescript-ui.md`, `.claude/rules/tests.md`; skills `tdd`, `vitest`.

## Files to Create / Change

- Exactly the `writes` list.

## Constraints

- Must: SQL only in repositories; no network, timers or Tauri in core; search results treated as untrusted data.
- Must NOT: store page text; open URLs; search ineligible people; touch letters/follow-ups; open the source project's data files.
- Non-negotiable 6: invented names and towns; a hit URL on a catalog broker uses that `BROKER_CATALOG` entry's public `domain` with an invented path (as `tests/modules/data-brokers-replies-flow.test.tsx` does); every other URL uses `.test`.

## Verification

- Targeted: `npx vitest run tests/core/data-broker-sightings.test.ts tests/core/data-broker-repositories.test.ts`.
