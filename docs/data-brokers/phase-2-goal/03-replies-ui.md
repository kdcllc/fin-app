# Task 03: Module UI — Replies page, follow-ups on Letters, read sign-in, plain errors

## Objective

The Privacy section has a **Replies** page that checks the mailbox (button, and once on
open), lists sorted replies per letter, shows a safe confirmation link as a button the
owner presses to open it in their browser, and lets the owner mark a reply handled. The
Letters page shows follow-ups that are due and sends them only after a confirmation,
within the daily cap. The module's Outlook card signs in with Mail.Read and asks for a
new sign-in when the mailbox cannot be read. Every module error shows plain language (B7).

## Dependencies

- 01-schema-graph-read, 02-core-replies

```yaml
# --- task ownership contract ---
writes:
  - src/modules/data-brokers/RepliesPage.tsx
  - src/modules/data-brokers/LettersPage.tsx
  - src/modules/data-brokers/DataBrokersOutlook.tsx
  - src/modules/data-brokers/labels.ts
  - src/modules/data-brokers/index.tsx
  - src/styles/pages/data-brokers.css
  - tests/modules/data-brokers-replies.test.tsx
  - tests/modules/data-brokers.test.tsx
  - tests/modules/data-brokers-send.test.tsx
  - tests/modules/shell-registry.test.tsx
reads:
  - src/core/index.ts               # task 02 exports
  - src/outlook.ts                  # task 01 outlookListMessages, readMail, needs_read_permission
  - src/ai-settings.ts              # loadAiSettings, resolveAskModel
  - src/llm-bridge.ts               # createOllamaProvider
depends_on:
  - "01-schema-graph-read"
  - "02-core-replies"
owner: implementer
rewrite_semantics: whole-file
eval_depth: light
```

## Requirements (exhaustive — the evaluator verifies every item)

### Replies page (`data-brokers-replies`, label "Replies", in the Privacy nav after Letters)

- [ ] On open it runs one `checkReplies` (no timer, no interval, nothing after the page closes); a **Check replies** button runs it again and is disabled while a check runs.
- [ ] When the module has no Outlook connection or no client id, the page says so and links to the Data brokers settings instead of checking; stored replies are still listed below this message.
- [ ] The model port is built from AI settings: `resolveAskModel(settings)` non-null ⇒ `{ provider: createOllamaProvider(settings.baseUrl), model }`; null or Ollama unreachable ⇒ `null` (rules only), with a one-line note that unsorted replies are marked "Needs review".
- [ ] After a check, a summary line: N new, N need review (and "some mail was too long to read fully" when `truncated` > 0).
- [ ] Replies list newest first, grouped or labelled by broker and person, each with date, sender, subject, a plain category label (Done, Needs more information, Confirmation link, Refused, No record, Acknowledged, Automatic reply, Needs review), who decided (rules / local model / not sorted) and a short excerpt rendered as plain text (never as HTML).
- [ ] A reply with `link_url` shows an **Open confirmation link** button with the link's host shown in text; pressing it asks for confirmation naming the host, then opens it with the opener plugin (`openUrl`); the app never fetches it. Replies without `link_url` show no link.
- [ ] **Mark handled** sets `handled_at`; handled replies move under a collapsed "Handled" list.
- [ ] Unmatched replies (no letter) show under "Not matched to a letter".

### Letters page — follow-ups

- [ ] A **Follow-ups due** section lists `dueFollowups` with a full preview of each letter; **Send follow-ups** asks for confirmation listing the recipients, then calls `sendFollowups`; the count shown respects the remaining daily cap and says how many wait for tomorrow.
- [ ] The daily count uses the B1 `sentCountOn` (send_unknown counted).
- [ ] The "Not sent" and "Sent" lists label each row "Letter" or "Follow-up" from its `kind`; Send again on a follow-up row sends the follow-up (core decides; the page passes the row).

### Outlook card

- [ ] `DataBrokersOutlook` connects with `readMail: true`.
- [ ] When a check fails with `needs_read_permission` (a 403, or a refused read-scope refresh) the Replies page shows "Sign in again so fin-app can read broker replies" with a button that starts the same sign-in.

### Plain-language errors (B7)

- [ ] `labels.ts` maps every module error code (`already_sending`, `already_checking`, `record_failed`, `send_unknown`, `needs_read_permission`, `sign_in_expired`, `admin_approval`, `denied`, busy, `not_connected`, every other `OutlookErrorCode`, unknown) to a sentence; no raw code string is ever rendered; an unknown code shows a generic sentence.

### Registration and tests

- [ ] `index.tsx` registers the page; `shell-registry.test.tsx` pins the new page id.
- [ ] `tests/modules/data-brokers-replies.test.tsx` (jsdom, IPC and opener mocked, invented data) proves: one check on open and none on a timer (fake timers advanced 2 h ⇒ still one call); button re-check; categories and excerpts render as text (an excerpt containing `<img onerror>` renders literally); link button only when `link_url`, confirmation names the host, `openUrl` called only after confirming and never a fetch; mark handled; `needs_read_permission` shows the sign-in-again prompt; no model ⇒ note shown and check still runs; follow-ups send only after confirmation and stop at the cap; no raw error code appears in the DOM for each mapped code.
- [ ] Existing `data-brokers.test.tsx` and `data-brokers-send.test.tsx` updated only where the new page, labels or `readMail` change their expectations.

## Acceptance Criteria

1. Replies page behaviours listed above — verification: unit test (`npx vitest run tests/modules/data-brokers-replies.test.tsx`); follow-up row labels and Send again on a follow-up row in `tests/modules/data-brokers-send.test.tsx`.
2. No timer or interval starts a mailbox check — verification: unit test (fake timers) and command output (`rg -n 'setInterval|setTimeout' src/modules/data-brokers/RepliesPage.tsx` prints nothing, or only a debounce unrelated to checking, explained in the report).
3. Links are opened only via the opener after confirmation, never fetched — verification: unit test and command output (`rg -n '(^|[^A-Za-z_])fetch\(' src/modules/data-brokers` prints nothing).
4. No raw error codes rendered — verification: unit test.
5. Existing module and shell tests pass — verification: unit test (`npx vitest run tests/modules`).
6. Types and lint clean — verification: command output (`npx tsc --noEmit -p .` exit 0; `npx eslint src/modules/data-brokers tests/modules` exit 0).

## Files to Read

- `src/modules/data-brokers/*.tsx`, `labels.ts`, `src/styles/pages/data-brokers.css`.
- `src/core/index.ts` (task 02 exports), `src/outlook.ts` (task 01 additions), `src/ai-settings.ts`, `src/llm-bridge.ts`.
- How another page opens an external URL with the opener plugin (search `openUrl`).
- `tests/modules/data-brokers-send.test.tsx` — mocking pattern.
- `.claude/rules/typescript-ui.md`, `.claude/rules/tests.md`; skills `vercel-react-best-practices`, `vitest`; `docs/design-system.md`.

## Files to Create / Change

- `src/modules/data-brokers/RepliesPage.tsx` (new); `LettersPage.tsx`, `DataBrokersOutlook.tsx`, `labels.ts`, `index.tsx`; `src/styles/pages/data-brokers.css`.
- `tests/modules/data-brokers-replies.test.tsx` (new); `data-brokers.test.tsx`, `data-brokers-send.test.tsx`, `shell-registry.test.tsx` updated.

## Constraints

- Must: import core names from `../../core` only; reuse shared components (`Button`, `Card`, `InlineAlert`, …) and design tokens.
- Must NOT: issue SQL; render reply text as HTML; fetch links; start background checks; run `tauri dev` (it would upgrade the real book).
- Non-negotiable 6: invented names and `.test` domains only.

## Verification

- Targeted: `npx vitest run tests/modules/data-brokers-replies.test.tsx tests/modules/data-brokers.test.tsx tests/modules/data-brokers-send.test.tsx tests/modules/shell-registry.test.tsx tests/modules/module-boundary.test.ts`.
