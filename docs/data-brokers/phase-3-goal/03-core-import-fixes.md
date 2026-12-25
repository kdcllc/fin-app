# Task 03: Core — import of the source export; phase-2 security fixes

## Objective

`src/core` can parse a data-broker-removal export (household YAML, settings YAML,
ledger JSON, as text read by task 01), build an import plan that lists every person,
setting and ledger entry as importable or not (with a reason) and every conflict with an
existing member, and apply it with the owner's per-person choices — ledger threads with
a send date become `sent` letters (closed ones marked `closed_at`), all recorded in
`privacy_imports`. It also fixes three phase-2 follow-ups: `compauth=fail` veto, the
hidden-text gaps, and rules-only cancel of follow-ups.

## Dependencies

- 01-schema-tavily-export (schema 0041 `closed_at`, `imported`, `privacy_imports`; `ExportRead` shape)
- 02-core-sightings (owns `src/core/index.ts` and `README.md` before this task)

```yaml
# --- task ownership contract ---
writes:
  - package.json
  - package-lock.json
  - src/core/data-broker-import.ts
  - src/core/repositories/privacy-imports.ts
  - src/core/repositories/privacy-letters.ts
  - src/core/repositories/privacy-members.ts
  - src/core/data-broker-followups.ts
  - src/core/data-broker-replies.ts
  - src/core/index.ts
  - src/core/README.md
  - tests/core/data-broker-import.test.ts
  - tests/core/data-broker-followups.test.ts
  - tests/core/data-broker-replies.test.ts
  - tests/modules/data-brokers-replies-flow.test.tsx
  - tests/fixtures/data-broker-export/
reads:
  - src/data-brokers-ipc.ts            # ExportRead shape only
  - src/core/data-broker-types.ts
  - src/core/data-broker-letters.ts    # subjectFor, lawStateFor, basisFor
  - src/core/data-broker-queue.ts      # dueAtFor
  - data-broker-removal/src/dbr/models.py               # PersonProfile/Household (code only)
  - data-broker-removal/src/dbr/profiles.py             # household YAML (code only)
  - data-broker-removal/src/dbr/household_settings.py   # settings YAML (code only)
  - data-broker-removal/src/dbr/ledger.py               # Thread/ThreadState, requests JSON (code only)
depends_on:
  - "01-schema-tavily-export"
  - "02-core-sightings"
owner: implementer
rewrite_semantics: whole-file   # new files; existing core files and tests edited by targeted insertion
eval_depth: full   # interface consumed by tasks 04/05; destructive surface (replace members) and security fixes
```

## Requirements (exhaustive — the evaluator verifies every item)

### Parsing (new dependency `yaml`, npm, pinned)

- [ ] Add `yaml` (eemeli/yaml) to `dependencies` in `package.json` and `package-lock.json` with a range that satisfies vite's optional peer range already in the lockfile (`^2.4.2`; no copy is installed today), so exactly one copy is installed; parse with its safe defaults (no custom tags, `maxAliasCount` bounded); a YAML/JSON syntax error is reported per file, never thrown past the plan.
- [ ] `readSourceExport(read: ExportRead)`: identifies the household file (a top-level `*.yaml`/`*.yml` with `members`), `settings/<id>.yaml` and `requests/<id>.json` for the same household id; more than one household, or files for another id, are reported as `not_imported` with a reason; `sightings/*.json` and every other file are reported as `not_imported: "not supported"`. Every file from `read.files` and `read.skipped` appears in the report.

### Plan (`planImport(repos, parsed)`)

- [ ] People: each source member maps to `privacy_members` fields (`full_name`, `other_names`, `birth_year`, `addresses`, `phones`, `emails`, `relatives`, `consent`); a field that fails validation (e.g. birth year out of range, bad state code) makes that person `not_imported` with the field named; unknown source fields are listed under the person as `not imported: <field>` — nothing dropped silently; the person's source `id` slug and any address subfield beyond the fin-app address shape are listed as not imported too. A person whose normalized full name (case/space-insensitive) and birth year (when both present) match an existing member is a **conflict** with the existing id; when only one side has a birth year, the match is by normalized full name alone (stated in the report).
- [ ] Household fields: `residence_state` is imported (from the household YAML); `id` and `contact_email` are listed as not imported. The household YAML must be inside the chosen folder; with none, the plan reports "no household file in this folder" and offers nothing to apply. Settings: the import never writes `sightings_enabled`/`sightings_notice_at` and source `search_requested*` is listed as not imported (test); letter intro/closing (through the existing wording checks), disabled/enabled brokers that exist in the catalog; other settings and unknown brokers listed as not imported with a reason.
- [ ] Ledger: each thread of kind `direct`, `listing` or `relisted` (the source's first letters) in state `sent`, `uncertain` or a closed state (`confirmed`, `no_record`, `no_answer`, `refused`, `unresolved`) with `sent_at` maps to one `direct` row, and each `reminder` message of that thread's current `epoch` with status `sent`/`uncertain` maps to one `reminder` row (`sent_at` = `done_at ?? reserved_at`); other message kinds (`answer_*`, `final_notice`), other states, and every unmapped thread or document field (`listing_url`, `reply_keys`, `pending_answer`, `inbox_read_at`, `dropped`, …) are listed with a reason; each row: (`state: "sent"`, `sent_at`, `due_at` from the thread or `dueAtFor`, `law_state`, `legal_basis`, `recipient` from the catalog (never from the ledger), `subject` via `subjectFor`, `imported: 1`); threads in a closed state get `closed_at` (the thread's `closed_at`, else its `sent_at`); threads without `sent_at`, other kinds, unknown brokers, catalog brokers with no `privacy_email` (reason "no email address in the catalog"), or people not imported are listed with a reason (test: such a thread is listed and apply succeeds); a pair that already has a letter of that kind is `letters_skipped: "already in the book"`; when several source threads map to the same (person, broker) — legacy `listing` threads are one per listing — only the one with the earliest `sent_at` becomes the `direct` row (with its reminders) and the others are listed `letters_skipped: "another letter to this broker in the import"` (test: two listing threads for one pair import as one row and apply succeeds). A thread whose `legal_basis` or `law_state` is null takes them from `basisFor`/`lawStateFor` for that person.
- [ ] The plan is pure (no writes) and returns `{ people: [{ source, action: "add" | "conflict" | "not_imported", existingId?, reasons }], settings, letters, notImported }`.

### Apply (`applyImport(repos, plan, choices, now)`)

- [ ] `choices` maps each conflict to `keep` (existing unchanged, its letters attach to the existing id), `replace` (existing member's fields overwritten with the source person's; id kept) or `add` (a new member); a conflict without a choice throws `missing_choice` before any write; two `replace` choices pointing at the same existing member throw `duplicate_replace`; an archived member is never matched as a conflict (the source person is added). `privacy_imports.report` holds paths, counts and reasons only — never raw file text.
- [ ] Runs in one transaction: members, settings, letters, then one `privacy_imports` row with counts and the full JSON report; any failure rolls back everything (a test injects a failure after members and proves nothing was written).
- [ ] Imported letters are never sent: they are not in `nextLetters` (pair already has a row) and `sendNextLetters` makes no call for them (test).
- [ ] `repositories/privacy-imports.ts` (`repos.privacyImports.list()`), `privacy-members.ts` gains `replace(id, fields)`; `privacy-letters.ts` gains `recordImported(row)` (insert-only) and exposes `closed_at`, `imported` on `PrivacyLetter`.

### Follow-ups and the phase-2 fixes

- [ ] `dueFollowups` skips letters with `closed_at` set; and only a closing reply with `authenticated` and `decided_by = "rules"` cancels a follow-up (a model-decided `done` no longer does) — tests for both; `tests/modules/data-brokers-replies-flow.test.tsx` updated only if a path relied on a model-decided cancel.
- [ ] `authenticated()`: a `compauth=fail` (or `compauth=softfail`) in the topmost header makes the result false even when `dmarc=pass` or an aligned `spf`/`dkim` pass is present; tests for both Microsoft-format forms.
- [ ] `visibleText`: also drops text hidden by `display:/*…*/none` (CSS comments removed before matching), `visibility:collapse`, `font-size` of 0–1px (any unit equal to ≤ 1px: `0`, `1px`, `0.5pt`, `0em`), `color` equal to the background or white on white (`#fff`/`#ffffff`/`white` with no background or a white background), `opacity:0`; an unclosed `<!--` drops everything after it (its URLs are not collected); a tag with an unbalanced quote is treated as hidden to the end of the tag. One test per form; existing tests stay green.

- [ ] `CheckReport` gains `modelCalls` (model calls attempted) and `modelFailed` (calls that ended `decided_by: "none"` because of an error, invalid output or timeout — not an `unknown` answer); a test covers both counts with a fake provider that fails, and the existing `CheckReport` `toEqual` assertion (`tests/core/data-broker-replies.test.ts:~369`) is updated.

### Exports and docs

- [ ] New names re-exported from `src/core/index.ts`; `src/core/README.md` rows for the import, the new repositories and the changed follow-up/auth rules.

## Acceptance Criteria

1. Parsing, plan and report cover every file, person, setting and thread with a reason — verification: unit test (`npx vitest run tests/core/data-broker-import.test.ts`) using an invented export fixture in `tests/fixtures/data-broker-export/`.
2. Apply honours keep / replace / add, refuses a missing choice, is all-or-nothing, never sends imported letters, and skips closed ones for follow-ups — verification: unit test against a temp-dir book.
3. compauth veto, hidden-text forms and rules-only cancel behave as listed — verification: unit test (`npx vitest run tests/core/data-broker-replies.test.ts tests/core/data-broker-followups.test.ts`).
4. Existing data-broker tests still pass — verification: unit test (`npx vitest run tests/core tests/modules/data-brokers-replies-flow.test.tsx tests/modules/data-brokers-send.test.tsx`).
5. Types, lint and the dependency are clean — verification: command output (`npx tsc --noEmit -p .` exit 0; `npx eslint src/core tests/core` exit 0; `node -e "require('yaml')"` exit 0; `npm ls yaml --all --parseable | sort -u | wc -l` prints `1` — one installed copy).

## Files to Read

- `reads` above; `src/core/repositories/privacy-*.ts`, `src/core/data-broker-followups.ts`, `src/core/data-broker-replies.ts` (auth ~L270-360, visible text), `src/core/index.ts`, `src/core/README.md`.
- `.claude/rules/typescript-ui.md`, `.claude/rules/tests.md`; skills `tdd`, `vitest`.

## Files to Create / Change

- Exactly the `writes` list (fixture folder: an invented household YAML, settings YAML and ledger JSON in the source format, plus one malformed file).

## Constraints

- Must: SQL only in repositories; one transaction for apply; recipients only from the catalog; imported files treated as untrusted data.
- Must NOT: copy values from the source repo's `examples/` or any real file (invent every value); open the source project's data folder; send anything.
- Non-negotiable 5 and 6.

## Verification

- Targeted: `npx vitest run tests/core/data-broker-import.test.ts tests/core/data-broker-replies.test.ts tests/core/data-broker-followups.test.ts tests/modules/data-brokers-replies-flow.test.tsx`.
