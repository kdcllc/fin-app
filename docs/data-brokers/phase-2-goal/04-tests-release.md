# Task 04: Headless flow test, help topic and 0.39.0 release notes

## Objective

A headless end-to-end flow test proves the whole phase 2 path against a temp book with
faked Graph, opener and model. The Data brokers help topic explains replies, links and
follow-ups and carries the B12 fixes. `CHANGELOG.md` has the 0.39.0 section and the
version is 0.39.0 everywhere.

## Dependencies

- 01-schema-graph-read, 02-core-replies, 03-replies-ui

```yaml
# --- task ownership contract ---
writes:
  - tests/modules/data-brokers-replies-flow.test.tsx
  - src/help/topics/data-brokers.ts
  - CHANGELOG.md
  - package.json
  - package-lock.json
  - src-tauri/Cargo.toml
  - src-tauri/Cargo.lock
  - src-tauri/tauri.conf.json
reads:
  - tests/modules/data-brokers-flow.test.tsx
  - src/modules/data-brokers/
  - src/core/data-broker-replies.ts
  - src/core/data-broker-followups.ts
depends_on:
  - "01-schema-graph-read"
  - "02-core-replies"
  - "03-replies-ui"
owner: test-writer
rewrite_semantics: targeted-insertion
eval_depth: light
```

## Requirements (exhaustive — the evaluator verifies every item)

### Flow test (`tests/modules/data-brokers-replies-flow.test.tsx`)

- [ ] Uses a temp-dir book, the real module pages and core, with only IPC (`outlook_send`, `outlook_list_messages`, `outlook_connect`), the opener and the Ollama provider faked; every value invented.
- [ ] Path 1: a member and two brokers; letters sent; Graph returns (a) an authenticated confirmation mail from broker A with one on-domain link and one off-domain link, (b) an unsigned mail from broker B claiming "done"; the Replies page shows A's on-domain link only, B sorted without a link; opening A's link calls the opener once after confirming.
- [ ] Path 2: a reply rules cannot sort goes to the fake model, which returns a valid label (stored `decided_by: model`); a second one where the model returns garbage ends `needs_review`.
- [ ] Path 3: with the clock moved past `due_at`, the letter with no closing reply shows under Follow-ups due and the one with `done` does not; sending follow-ups asks for confirmation, sends one `Re:` letter with the same ref, records `reminder`, and a second check never proposes it again.
- [ ] Path 4: the daily cap counts a `send_unknown` letter (B1) and follow-ups stop at the cap.
- [ ] Path 5: a phase 1 sign-in shows the sign-in-again prompt in both forms of `needs_read_permission` (the list call's 403 and a refused read-scope refresh, both faked at the IPC boundary as that error code with their distinct messages), and the retry connects with `readMail: true`.
- [ ] Path 6: a forged closing reply (unsigned "done") is shown but does not cancel the letter's follow-up; two members with letters to the same broker and a reply without a ref ⇒ "Not matched to a letter".

### Help topic (`src/help/topics/data-brokers.ts`)

- [ ] New steps (including: a work or school Microsoft account may need Mail.Read added to the app registration; only the Inbox is read, so check Junk for broker mail), what each category means, opening a confirmation link yourself, follow-ups and approval, signing in again for Mail.Read; links to the Replies page.
- [ ] B12: consent shown with the app's labels (not raw values); the client-id step says where it is set (Business settings, Email tab) in the app's own words; a "set your state of residence first — no letters are built without it" step.
- [ ] Help topic counts pinned in `help-search.test.ts`/`help-page.test.tsx` stay valid (this edits an existing topic; no new topic).

### Release

- [ ] `CHANGELOG.md` gets `## [0.39.0] - <release date, YYYY-MM-DD>` at the top in the existing format (What's new, Upgrade note: schema 40, Data brokers sign-in asks once more to read replies; Business email unchanged).
- [ ] Version 0.39.0 in `package.json`, `package-lock.json` (root package entries only), `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (the `fin-app` package only) and `src-tauri/tauri.conf.json`.

## Acceptance Criteria

1. Flow test paths 1-6 pass headless — verification: integration test (`npx vitest run tests/modules/data-brokers-replies-flow.test.tsx`).
2. Help tests still pass — verification: unit test (`npx vitest run tests/help`).
3. Release notes extract — verification: command output (`node scripts/release-notes.mjs extract --version 0.39.0 --out "$(mktemp)"; echo rc=$?` prints `rc=0`).
4. Version consistent — verification: command output (`grep -c '"version": "0.39.0"' package.json src-tauri/tauri.conf.json` prints 1 each; `grep -A1 'name = "fin-app"' src-tauri/Cargo.lock | grep -c '0.39.0'` prints 1; `grep -c '^version = "0.39.0"' src-tauri/Cargo.toml` prints 1; `node -e "const l=require('./package-lock.json');console.log(l.version, l.packages[''].version)"` prints `0.39.0 0.39.0`).

## Files to Read

- `tests/modules/data-brokers-flow.test.tsx` — phase 1 flow test pattern.
- `src/help/topics/data-brokers.ts`, `tests/help/*` count pins.
- `CHANGELOG.md` top sections; the release-notes script referenced by CI (`.github/workflows/ci.yml`).
- `.claude/rules/tests.md`; skill `vitest`.

## Files to Create / Change

- `tests/modules/data-brokers-replies-flow.test.tsx` (new); `src/help/topics/data-brokers.ts`; `CHANGELOG.md`; version files listed above.

## Constraints

- Must: fake all IPC, opener and model; invented data only; edit only the fenced files.
- Must NOT: change product code outside the help topic; call live services; run `tauri dev`.

## Verification

- Targeted: `npx vitest run tests/modules/data-brokers-replies-flow.test.tsx tests/help`.
