# Task 05: Headless flow test, help, 0.40.0 release, website text and screenshot

## Objective

A headless flow test proves sightings and import end to end against a temp book with
faked IPC, opener and dialog. The Data brokers help topic explains sightings, the key,
the notice and the import, and fixes the Ask-model wording. `CHANGELOG.md` has 0.40.0, the
version is 0.40.0 everywhere, the website describes sightings and import, and the
isolated screenshot pipeline captures a new `data-brokers-sightings.png` and runs end to end.

## Dependencies

- 01, 02, 03, 04

```yaml
# --- task ownership contract ---
writes:
  - tests/modules/data-brokers-sightings-flow.test.tsx
  - src/help/topics/data-brokers.ts
  - CHANGELOG.md
  - package.json
  - package-lock.json
  - src-tauri/Cargo.toml
  - src-tauri/Cargo.lock
  - src-tauri/tauri.conf.json
  - site/index.html
  - site/screenshots/
  - scripts/site-screenshots/seed.ts
  - scripts/site-screenshots/capture.mjs
  - scripts/site-screenshots/capture.sh
  - scripts/site-screenshots/README.md
  - site/screenshots/README.md
reads:
  - tests/modules/data-brokers-replies-flow.test.tsx
  - tests/fixtures/data-broker-export/
  - src/modules/data-brokers/
  - src/core/data-broker-sightings.ts
  - src/core/data-broker-import.ts
depends_on:
  - "01-schema-tavily-export"
  - "02-core-sightings"
  - "03-core-import-fixes"
  - "04-sightings-import-ui"
owner: test-writer
rewrite_semantics: targeted-insertion
eval_depth: light
```

## Requirements (exhaustive — the evaluator verifies every item)

### Flow test (`tests/modules/data-brokers-sightings-flow.test.tsx`)

- [ ] Temp-dir book, real pages and core; only IPC (`data_brokers_*`), the opener, the dialog and the settings store faked; every value invented.
- [ ] Path 1: sightings off ⇒ Search now unavailable and zero `data_brokers_tavily_search` calls; key saved and notice accepted ⇒ on.
- [ ] Path 2: two consenting adults and one child; a pass sends queries only for the adults, only name/city/state (assert every recorded query string); hits on a catalog domain stored as Seen with a label; an off-catalog hit dropped; no hit text stored.
- [ ] Path 3: with a sent letter for a listing, two passes without it ⇒ Gone; a third pass with it ⇒ Back; letters and follow-ups unchanged.
- [ ] Path 4: import an invented export (from `tests/fixtures/data-broker-export/`) through the wizard: report shows every not-imported item; a conflict needs a choice; `replace` updates the existing person; ledger letters appear as sent (closed one has no follow-up); a second import of the same folder adds no letters.
- [ ] Path 5: Tavily errors (`quota`, `invalid_key`) render as sentences and the pass stops.

### Help topic

- [ ] Sightings steps (what is sent and to whom, the key, turning on, Search now, Seen/Gone/Back, children never searched), import steps (folder, report, conflicts, letters), the Ask model path **Settings → AI assistant → Ask model**, and that fin-app asks Tavily for the found pages' text only to judge the match and never keeps it (only the address and the label are saved); links to the Sightings page; no new topic (help counts unchanged).

### Release

- [ ] `CHANGELOG.md` `## [0.40.0] - <release date>` in the existing format (What's new; Upgrade note: schema 41, sightings off until turned on, nothing sent to Tavily without a key and the notice).
- [ ] Version 0.40.0 in `package.json`, `package-lock.json` (root entries only), `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (`fin-app` only), `src-tauri/tauri.conf.json`.

### Website and screenshot

- [ ] `site/index.html` Data brokers entry mentions optional sightings (off until you turn it on; names and towns go to Tavily only then) and the import; no over-claims.
- [ ] `seed.ts` adds invented sightings (Seen, Gone, Back) for the demo members through the public core API; `capture.mjs` captures `data-brokers-sightings.png` on the Sightings page without pressing Search now (the seeded book has sightings turned on with a notice time; the isolated app has no Tavily key, so the page must still list stored sightings under its no-key notice — if it does not, report it instead of changing app code); `capture.sh`, both READMEs say fifteen screenshots; isolation unchanged.
- [ ] `scripts/site-screenshots/capture.sh --rebuild` exits 0 with fifteen `captured … 1600x1000` lines.

## Acceptance Criteria

1. Flow paths 1-5 pass headless — verification: integration test (`npx vitest run tests/modules/data-brokers-sightings-flow.test.tsx`).
2. Help tests pass — verification: unit test (`npx vitest run tests/help`).
3. Release notes extract — verification: command output (`node scripts/release-notes.mjs extract --version 0.40.0 --out "$(mktemp)"; echo rc=$?` prints `rc=0`).
4. Version consistent — verification: command output (`grep -c '"version": "0.40.0"' package.json src-tauri/tauri.conf.json` prints 1 each; `grep -A1 'name = "fin-app"' src-tauri/Cargo.lock | grep -c '0.40.0'` prints 1; `grep -c '^version = "0.40.0"' src-tauri/Cargo.toml` prints 1; `node -e "const l=require('./package-lock.json');console.log(l.version, l.packages[''].version)"` prints `0.40.0 0.40.0`).
5. Headless capture end to end — verification: command output (`scripts/site-screenshots/capture.sh --rebuild; echo rc=$?` ends `rc=0` with 15 captured lines) and screenshot (`site/screenshots/data-brokers-sightings.png`).
6. Site HTML balanced and isolation unchanged — verification: command output (`python3 _memory/work/goals/data-brokers-sightings/tagcheck.py site/index.html` prints `balanced`; `git diff main -- scripts/site-screenshots/capture.sh | grep -E '^-.*(mktemp|HOME=|XDG_|proxy|refus)'` prints nothing).

## Files to Read

- `tests/modules/data-brokers-replies-flow.test.tsx` (pattern), the module pages, `src/help/topics/data-brokers.ts`, `CHANGELOG.md` top, `scripts/site-screenshots/README.md`, `seed.ts`, `capture.mjs`, `capture.sh`, `site/index.html`.
- `.claude/rules/tests.md`; skill `vitest`.

## Constraints

- Must: fake IPC, opener, dialog; invented data; only the isolated pipeline for screenshots.
- Must NOT: change product code outside the help topic; run `tauri dev`; call live services.

## Verification

- Targeted: `npx vitest run tests/modules/data-brokers-sightings-flow.test.tsx tests/help`; `scripts/site-screenshots/capture.sh --rebuild`.
