# Task 04: Module UI — Sightings page, Tavily key and switch, Import wizard, wording fixes

## Objective

The Privacy section has a **Sightings** page that runs a pass only on **Search now** and
lists each consenting adult's listings with Seen / Gone / Back. **Settings → Data brokers**
stores the Tavily key (never shown again) and turns sightings on only after the notice is
accepted. The Family page has **Import from data-broker-removal…**, a wizard that picks the
export folder, shows the full plan and report, asks keep / replace / add for each conflict,
and applies it. The Replies page notes rules-only sorting when Ollama is down.

## Dependencies

- 01-schema-tavily-export, 02-core-sightings, 03-core-import-fixes

```yaml
# --- task ownership contract ---
writes:
  - src/modules/data-brokers/SightingsPage.tsx
  - src/modules/data-brokers/ImportDialog.tsx
  - src/modules/data-brokers/FamilyPage.tsx
  - src/modules/data-brokers/SettingsCard.tsx
  - src/modules/data-brokers/RepliesPage.tsx
  - src/modules/data-brokers/labels.ts
  - src/modules/data-brokers/index.tsx
  - src/styles/pages/data-brokers.css
  - tests/modules/data-brokers-sightings.test.tsx
  - tests/modules/data-brokers-import.test.tsx
  - tests/modules/data-brokers.test.tsx
  - tests/modules/data-brokers-replies.test.tsx
  - tests/modules/shell-registry.test.tsx
reads:
  - src/core/index.ts               # tasks 02/03 exports
  - src/data-brokers-ipc.ts         # task 01 wrappers
depends_on:
  - "01-schema-tavily-export"
  - "02-core-sightings"
  - "03-core-import-fixes"
owner: implementer
rewrite_semantics: whole-file
eval_depth: light
```

## Requirements (exhaustive — the evaluator verifies every item)

### Settings → Data brokers

- [ ] A **Sightings (optional)** section: key field (password input) with **Save key** and **Remove key**; after saving, the field is cleared and only "A key is stored" is shown — the key is never read back or rendered; status from `tavilyKeyStatus`.
- [ ] **Turn on sightings** opens a confirmation that says, in plain words: names, city and state of consenting adults are sent to Tavily, an outside search service; nothing is sent for children or people marked Skipped; searches run only when you press Search now. Confirming calls `setSightings(true, now)`; **Turn off** sets it false. The switch is disabled while no key is stored.

### Sightings page (`data-brokers-sightings`, label "Sightings", Privacy nav after Replies)

- [ ] Off or no key ⇒ a notice linking to the settings section, and stored sightings are still listed under the notice; no search call on open, ever (no timers).
- [ ] **Search now** (disabled while running) calls `runSightings` with `tavilySearch` as the port; shows the summary (people searched, new, gone, back) and a plain-language error for each code (`no_key`, `invalid_key`, `quota`, `busy`, `offline`, `already_searching`, `sightings_off`).
- [ ] Per person: last search date; listings grouped by broker with label (Possible / Likely / Confirmed), status (Seen / Gone / Back) and the URL host shown as text; the full URL opens only via `openUrl` after a confirmation naming the host; nothing is fetched.
- [ ] People who are never searched (children, Skipped) are listed with the reason.

### Import wizard (Family page → **Import from data-broker-removal…**)

- [ ] Step 1: folder picker (`@tauri-apps/plugin-dialog` `open({ directory: true })`) → `readExport` → `readSourceExport` → `planImport`.
- [ ] Step 2: the full report — people to add, conflicts, not imported (with reasons, field by field), settings, letters to add / skipped, files not imported; each conflict has a required keep / replace / add choice (replace shows the fields that will change); **Import** stays disabled until every conflict has a choice.
- [ ] Step 3: confirmation listing counts, then `applyImport`; success shows the counts; any error shows a plain sentence and states that nothing was changed.

### Replies page wording (phase-2 follow-up)

- [ ] When a model is configured but the model failed (the check report has `modelCalls > 0` and `modelFailed === modelCalls`, task 03), the page shows the same rules-only note as when no model is configured; and that note names **Settings → AI assistant → Ask model**.

### Labels, registration, tests

- [ ] `labels.ts`: sightings labels/statuses and every new error code mapped to a sentence; no raw code rendered.
- [ ] `index.tsx` registers the Sightings page; `shell-registry.test.tsx` pins it.
- [ ] `tests/modules/data-brokers-sightings.test.tsx` (IPC, opener and dialog mocked, invented data): off ⇒ notice and no search call; key saved ⇒ field cleared and key never in the DOM; turn-on confirmation text; Search now runs once and renders statuses; error codes render as sentences; result link opens only after confirming; ineligible people listed with reason.
- [ ] `tests/modules/data-brokers-import.test.tsx`: plan rendered with every reason; Import disabled until each conflict is chosen; replace shows changed fields; apply called with the choices; error path says nothing changed.
- [ ] Existing module tests updated only where the new page, settings section or wording changes them.

## Acceptance Criteria

1. Sightings settings, page and import wizard behave as listed — verification: unit test (`npx vitest run tests/modules/data-brokers-sightings.test.tsx tests/modules/data-brokers-import.test.tsx`).
2. No timer, interval or fetch starts a search or opens a link — verification: command output (`rg -n 'setInterval|setTimeout|(^|[^A-Za-z_])fetch\(' src/modules/data-brokers/SightingsPage.tsx src/modules/data-brokers/ImportDialog.tsx` prints nothing) and unit test.
3. The Tavily key never appears in the DOM after saving — verification: unit test.
4. Replies wording fix — verification: unit test (`npx vitest run tests/modules/data-brokers-replies.test.tsx`).
5. Existing module tests pass — verification: unit test (`npx vitest run tests/modules`).
6. Types and lint clean — verification: command output (`npx tsc --noEmit -p .` exit 0; `npx eslint src/modules/data-brokers tests/modules` exit 0).

## Files to Read

- `src/modules/data-brokers/*.tsx`, `labels.ts`, `src/styles/pages/data-brokers.css`; `src/pages/SettingsPage.tsx:250-275` (directory picker pattern); the price-quote key UI for the key pattern (search `price_quotes_set_key` in `src/`).
- `src/core/index.ts` (tasks 02/03 exports), `src/data-brokers-ipc.ts`.
- `.claude/rules/typescript-ui.md`, `.claude/rules/tests.md`; skills `vercel-react-best-practices`, `vitest`; `docs/design-system.md`.

## Files to Create / Change

- Exactly the `writes` list.

## Constraints

- Must: core names from `../../core` only; shared components and tokens; plain text rendering of every imported or found value.
- Must NOT: issue SQL; render the key; search on open or on a timer; fetch URLs; run `tauri dev`.
- Non-negotiable 6: invented data only.

## Verification

- Targeted: `npx vitest run tests/modules/data-brokers-sightings.test.tsx tests/modules/data-brokers-import.test.tsx tests/modules/data-brokers-replies.test.tsx tests/modules/data-brokers.test.tsx tests/modules/shell-registry.test.tsx tests/modules/module-boundary.test.ts`.
