# Goal: data-brokers-foundation (phase 1 of the data-broker removal module)

## Problem Statement

Data brokers publish household members' names, addresses, phones and relatives. The
data-broker-removal project sends them deletion requests, but it runs in Azure and
keeps every household's data in the cloud. This goal brings it into fin-app as a module,
so a household keeps its members, its letters and its broker history in its own book.
Phase 1 covers family members with consent, the broker catalog, letter previews and
sending through the user's Outlook connection, with a record of every letter. Replies,
follow-ups and sightings are phases 2 and 3 (see `../README.md`).

Already on main from the handoff PR (verify, do not redo): `src/core/data-broker-types.ts`,
`data-broker-catalog.ts` + `data-broker-catalog.json`, `data-broker-legal.ts`,
`data-broker-letters.ts`, and their tests in `tests/core/data-broker-*.test.ts`.

## Discovery Summary (Phase 1 Q&A)

These are the plan's defaults; confirm or change them in Phase 1 alignment before Phase 2.

| # | Question | Answer (default) |
|---|----------|------------------|
| 1 | Where does the data live? | In the open book: new tables (migration 0039), additive only |
| 2 | Who is a member? | A person with full name, other names, birth year, addresses, phones, emails, relatives and a consent value (`self`, `agreed`, `guardian`, `none`) |
| 3 | Which brokers get a letter? | Every enabled catalog broker with a privacy mailbox; people-search and largest brokers on by default, others opt-in per book |
| 4 | Letter wording | The ported fixed legal core plus the owner's optional intro and closing, checked by the ported allowlist |
| 5 | Legal basis | The ported rules: a state law only when the person lives there; minors and no-law states voluntary |
| 6 | Sending | Through fin-app's `outlook_send`, only after the owner reads the previews and presses Send; at most 10 letters a day; no background sending |
| 7 | Record | Each letter is recorded (member, broker, kind, legal basis, sent at, due at, Graph message id), so it is never sent twice |
| 8 | Out of scope | Reading replies, follow-ups, confirmation links (phase 2); sightings and import (phase 3) |
| 9 | Version | Next minor version when it ships, with a CHANGELOG section (non-negotiable 7) |
| 10 | Docs / PR | Help topic and README line; pull request yes |

## Success Criteria

- [ ] A book opened by this version upgrades to schema 39 with every existing row unchanged.
- [ ] The user can add family members with a consent value; `none` members are skipped everywhere.
- [ ] The Brokers page lists the catalog, shows which brokers are on, and lets the user turn brokers on or off for this book.
- [ ] The Letters page previews every letter the next send would make, with the right legal basis per person, and sends only what the user approved, at most 10 a day, never the same member and broker twice.
- [ ] No test or fixture contains real personal data; typecheck, lint, Prettier, vitest, Rust tests and clippy pass.

## Constraints

- fin-app non-negotiables (CLAUDE.md), in particular SQL only in `src/core` (2), fixtures and temp dirs only (4) and real data never leaks (6).
- The rules in `../README.md` "Rules to keep".
- Token budget per fin-app CLAUDE.md: at most 5 tasks, about 20 agent runs; estimate first.

```yaml
phases:
  align_docs: true
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip
  trace: blind   # adds an outward mail path
```

## Tasks (dependency order)

| # | Task file | Layer | Depends on |
|---|-----------|-------|------------|
| 01 | `01-schema.md` | Rust migration | — |
| 02 | `02-core.md` | core repositories and letter queue | 01 |
| 03 | `03-module-ui.md` | module pages | 02 |
| 04 | `04-sending.md` | Outlook sending and record | 02 |
| 05 | `05-tests-release.md` | tests, help, changelog | 03, 04 |
