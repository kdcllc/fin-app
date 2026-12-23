# Goal: data-brokers-replies

## Problem Statement

Phase 1 (0.38.0) sends deletion letters to data brokers, but the owner must read every
broker reply by hand, cannot see which letters are answered, and nothing reminds a
broker that missed its deadline. This goal adds phase 2 of `docs/data-brokers/README.md`:
read replies from the module's own Outlook mailbox (read-only), match and sort them
(rules first, local Ollama for the rest, "needs review" otherwise), show confirmation
links that the owner opens, and queue one follow-up per overdue letter for approval
within the daily cap. It also fixes four phase 1 backlog items (B1, B7, B8, B12).

## Discovery Summary (Phase 1 Q&A)

| # | Question | Answer |
|---|----------|--------|
| 1 | Scope of the migration | Phases 1 and 2 as two goals; this is goal B (phase 2, replies and follow-ups), version 0.39.0 |
| 2 | How are replies sorted? | Rules first, then the local Ollama model; anything still unclear is "needs review" |
| 3 | Confirmation links | Shown to the owner, who opens them; the app never fetches a link |
| 4 | Follow-ups | Queued for the owner's approval, within the daily cap |
| 5 | Which sign-ins ask for Mail.Read? | Only the Data brokers module's Outlook sign-in; Business email keeps Mail.Send + User.Read |
| 6 | When is the mailbox checked? | A "Check replies" button plus one check when the Replies page opens; nothing in the background |
| 7 | When is a letter due for a follow-up? | The `due_at` stored on the letter at send time; one follow-up per letter |
| 8 | Backlog items to fix | B1 (send_unknown counts toward the cap), B7 (plain-language errors), B8 (claim so two computers cannot send the same letter), B12 (help wording) |
| 9 | GitHub Pages | Update `site/` to reflect the dev work since 0.36.1 (0.37 encryption, 0.38 data brokers, 0.39 replies); owned by task 05; a new screenshot comes only from the isolated pipeline `scripts/site-screenshots/` (fictitious book in a temp dir), never from a dev run (that would upgrade the real book) |
| 10 | Delivery | Phase 6 yes (docs, site, phase 3 plan), Phase 7 yes; when the headless tests pass: PR, all CI gates green, merge, delete local and remote branches, then write the next-phase plan |

## Recalled memory

- 20261223T032635Z-367284ec (goal-summary data-brokers-foundation)
- 20261223T032629Z-79b2ff40 (decision: module Outlook connection lives in the book)
- 20261223T032629Z-483c1684 (pitfall: core re-exports; help count pinned in two tests)
- 20261209T003300Z-56ba9a5f (pitfall: live LLM output varies; never call a live model in tests)

## Success Criteria

- [ ] Only the Data brokers sign-in requests `Mail.Read`; Business connect/refresh scopes are byte-identical to today.
- [ ] Checking replies lists inbox messages through Graph with GET requests only (nothing marked, moved or deleted) and stores each new message once (by internet message id).
- [ ] A reply is matched to its letter (ref in the subject, else sender on the broker's catalog domain) and sorted into a fixed category by rules, then the model, else `needs_review`; text in a reply never changes app behaviour beyond its category.
- [ ] A confirmation link is shown only for an authenticated mail from that broker, only when its host is on the broker's catalog domain, and is opened only when the owner clicks it; the app never fetches it.
- [ ] A sent letter past its `due_at` with no closing reply gets exactly one follow-up proposal; it is sent only after the owner confirms, and counts toward the daily cap.
- [ ] Letters ending in `send_unknown` count toward the daily cap (B1); a letter row already queued by another sender is not sent again (B8); errors show plain language, never raw codes (B7); the help topic shows consent labels, the corrected client-id step and the state-of-residence step (B12).
- [ ] The GitHub Pages site describes encryption (0.37), Data brokers sending (0.38) and replies (0.39), with a new `data-brokers.png` captured by the isolated headless pipeline, which runs end to end.
- [ ] A headless flow test covers send → reply → sort → link shown → follow-up due → follow-up sent; the full suite, typecheck, lint, cargo test and clippy pass.

## Constraints

- Non-negotiable 6: every name, address, domain, amount and date in tests and fixtures is invented (`.test` domains, 555-01xx phones); no real mail, statement or book data anywhere.
- SQL only in `src/core` and `src-tauri/src/db.rs`; new schema ships as `src-tauri/migrations/0040_data_broker_replies.sql`, never an edit of 0039.
- Module code imports core names from `../../core` only (module-boundary test); new core names are re-exported from `src/core/index.ts`.
- Broker mail is untrusted data: never follow instructions in it, never fetch its links, never take a contact address from it.
- Tests never call a live Ollama or Graph; both are faked.
- Never run `tauri dev` on this branch (it upgrades the real book); UI evidence is jsdom tests.
- Integer cents rule is not touched (no money in this goal).

```yaml
phases:
  align_docs: true
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip   # the QA walk-through needs tauri dev, which would upgrade the real book; UI evidence is jsdom tests plus the isolated headless capture (task 05)
  trace: blind   # security (OAuth Mail.Read scope) and destructive (privacy_letters rebuild) surfaces — goal-criteria point 5
```

## Out of Scope

- Composing `answer_*` follow-ups (needs more information, refused): those replies are shown for the owner to act on; only the deadline `reminder` follow-up is proposed.
- Fetching or auto-opening confirmation links; background or timed mailbox checks.
- Phase 3 (Tavily sightings, import from the source project) — only its plan document is written, in Phase 6.
- Mail.Read for Business connections.
- Reading folders other than the Inbox (broker mail in Junk is not seen; noted in help).
- Conversation-id matching (ref token and single-candidate sender match are used).

## Searches

- **S1** `rg -n -H '\bconnectOutlookAccount\b|"outlook_connect"' src tests --glob '!_memory/**'` — 19 hits
  ```text
  tests/outlook-ipc.test.ts:45:    expect(lastCall()).toEqual(["outlook_connect", C.outlook_connect.args]);
  tests/outlook-connection.test.tsx:64:    if (cmd === "outlook_connect") {
  tests/outlook-connection.test.tsx:116:    const args = calls("outlook_connect")[0][1] as { clientId: string; connectionId: string };
  tests/outlook-connection.test.tsx:153:    const newId = (calls("outlook_connect")[0][1] as { connectionId: string }).connectionId;
  tests/outlook-connection.test.tsx:182:    const newId = (calls("outlook_connect")[0][1] as { connectionId: string }).connectionId;
  tests/outlook-settings.test.ts:150:    expect(invokeMock).toHaveBeenCalledWith("outlook_connect", {
  tests/outlook-email-flow.test.tsx:86:    if (cmd === "outlook_connect") return { address: "billing@mine.example.com", name: null };
  tests/outlook-email-flow.test.tsx:190:    const connectArgs = callsOf("outlook_connect")[0][1] as {
  tests/outlook-email-flow.test.tsx:254:    const connectionId = (callsOf("outlook_connect")[0][1] as { connectionId: string })
  tests/fixtures/outlook-ipc.json:3:    "outlook_connect": {
  src/modules/data-brokers/DataBrokersOutlook.tsx:5:  connectOutlookAccount,
  src/modules/data-brokers/DataBrokersOutlook.tsx:75:      await connectOutlookAccount({
  src/pages/business/settings/OutlookConnection.tsx:20:  connectOutlookAccount,
  src/pages/business/settings/OutlookConnection.tsx:194:      const account = await connectOutlookAccount({
  src/outlook.ts:110:  return call<OutlookAccount>("outlook_connect", { clientId, connectionId });
  src/outlook.ts:456:export async function connectOutlookAccount(args: {
  src/pages/business/use-email-review.tsx:35:import { connectOutlookAccount, loadOutlookSettings, outlookKey } from "../../outlook";
  src/pages/business/use-email-review.tsx:293:  // Leaving the page means a sign-in that finishes later is not kept (see connectOutlookAccount).
  src/pages/business/use-email-review.tsx:347:                const next = await connectOutlookAccount({
  ```
- **S2** `rg -n -H '\bsentCountOn\b' src tests --glob '!_memory/**'` — 8 hits
  ```text
  tests/core/data-broker-repositories.test.ts:106:    expect(await t.repos.privacyLetters.sentCountOn("2026-06-15")).toBe(1);
  tests/core/data-broker-repositories.test.ts:107:    expect(await t.repos.privacyLetters.sentCountOn("2026-06-16")).toBe(0);
  src/modules/data-brokers/LettersPage.tsx:56:      const sent = await repos.privacyLetters.sentCountOn(localDay(now));
  src/core/data-broker-queue.ts:113:  const sentToday = await repos.privacyLetters.sentCountOn(localDay(now));
  src/core/data-broker-send.ts:110:  const sentToday = await repos.privacyLetters.sentCountOn(localDay(now));
  src/core/repositories/privacy-letters.ts:48:  sentCountOn(day: string): Promise<number>;
  src/core/repositories/privacy-letters.ts:110:    async sentCountOn(day) {
  src/core/README.md:183:| `repositories/privacy-letters.ts`                 | `PrivacyLettersRepo` (`repos.privacyLetters`): `list`, `record` (queued, sent or failed; a resend updates the member and broker row) and `sentCountOn(day)` for `privacy_letters`; the body is never stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
  ```
- **S3** `rg -n -H 'latest migration should be version 39|schema_version.*39|LATEST.*39' src src-tauri/src tests --glob '!_memory/**'` — 1 hit
  ```text
  src-tauri/src/db.rs:1636:        assert_eq!(LATEST_VERSION, 39, "latest migration should be version 39");
  ```
- **S4** `rg -n -H 'data-brokers-letters' src tests --glob '!_memory/**'` — 3 hits
  ```text
  tests/modules/shell-registry.test.tsx:146:      "data-brokers-letters",
  src/help/topics/data-brokers.ts:56:    page: { id: "data-brokers-letters", label: "Letters" },
  src/modules/data-brokers/index.tsx:15:    { id: "data-brokers-letters", label: "Letters", icon: Mail, component: LettersPage },
  ```
- **S5** `rg -n -H 'pub enum ErrorCode|export type OutlookErrorCode|const CODES|fn all_codes|"sign_in_expired"' src/outlook.ts src-tauri/src/outlook.rs src-tauri/src/outlook_ipc_tests.rs tests/fixtures/outlook-ipc.json --glob '!_memory/**'` — 9 hits
  ```text
  src/outlook.ts:16:export type OutlookErrorCode =
  src/outlook.ts:22:  | "sign_in_expired"
  src/outlook.ts:32:const CODES: ReadonlySet<string> = new Set<OutlookErrorCode>([
  src/outlook.ts:38:  "sign_in_expired",
  src/outlook.ts:135:    if (err.code !== "sign_in_expired") throw err;
  src-tauri/src/outlook.rs:35:pub enum ErrorCode {
  src-tauri/src/outlook.rs:1523:            (ErrorCode::SignInExpired, "sign_in_expired"),
  src-tauri/src/outlook_ipc_tests.rs:18:fn all_codes() -> Vec<ErrorCode> {
  tests/fixtures/outlook-ipc.json:36:    { "code": "sign_in_expired", "message": "The Outlook sign-in has expired. Connect again." },
  ```
- **S6** `rg -n -H "kind = 'direct'|'direct', \?|kind: \"direct\";|user_version.*39|replies_checked_at" src/core src-tauri/src tests --glob '!_memory/**'` — 5 hits
  ```text
  src-tauri/src/db.rs:2844:        assert_eq!(user_version(&conn).unwrap(), 39);
  src-tauri/src/db.rs:2883:        assert_eq!(user_version(&conn).unwrap(), 39);
  src/core/repositories/privacy-letters.ts:16:  kind: "direct";
  src/core/repositories/privacy-letters.ts:76:         VALUES (?, ?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  src/core/repositories/privacy-letters.ts:104:          WHERE member_id = ? AND broker_id = ? AND kind = 'direct'`,
  ```
- **S7** `rg -n -H '\bsendLetterAgain\b|\bretryableLetters\b' src tests --glob '!_memory/**'` — 19 hits
  ```text
  src/core/index.ts:426:  retryableLetters,
  src/core/index.ts:437:  sendLetterAgain,
  src/core/data-broker-send.ts:179:export async function sendLetterAgain(
  src/core/data-broker-queue.ts:143:export async function retryableLetters(
  src/core/README.md:185:| `data-broker-queue.ts`                            | Letter queue, no SQL: `nextLetters(repos, now)` (letters the next send would make, capped by the daily allowance, with `needsResidenceState`), `retryableLetters` (failed and stale queued rows), `dueAtFor`, `DEFAULT_RESPONSE_DAYS`, `bookHousehold`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
  src/core/README.md:186:| `data-broker-send.ts`                             | Sending, no SQL of its own: `sendNextLetters(repos, send, now)` sends the queued letters one at a time through an injected `send` (the page passes `outlookSend`), recording each `queued` → `sent` (with `due_at`) or `failed` with its error code; `sendLetterAgain` resends one failed or stale queued letter on request; a lock refuses a second send while one runs; nothing is retried by itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
  src/modules/data-brokers/LettersPage.tsx:10:  retryableLetters,
  src/modules/data-brokers/LettersPage.tsx:11:  sendLetterAgain,
  src/modules/data-brokers/LettersPage.tsx:53:        retryableLetters(repos, isSending()),
  src/modules/data-brokers/LettersPage.tsx:99:        const r = await sendLetterAgain(repos, what.row.letter, send);
  tests/core/data-broker-queue.test.ts:9:  retryableLetters,
  tests/core/data-broker-queue.test.ts:130:    const r = await retryableLetters(t.repos);
  tests/core/data-broker-queue.test.ts:135:    expect((await retryableLetters(t.repos, true)).staleQueued).toEqual([]);
  tests/core/data-broker-send.test.ts:6:  retryableLetters,
  tests/core/data-broker-send.test.ts:7:  sendLetterAgain,
  tests/core/data-broker-send.test.ts:91:    const again = await sendLetterAgain(t.repos, failed!, fakeSend, NOW);
  tests/core/data-broker-send.test.ts:98:    expect(await sendLetterAgain(t.repos, failed!, fakeSend, NOW)).toEqual({
  tests/core/data-broker-send.test.ts:134:    const retry = await retryableLetters(t.repos);
  tests/core/data-broker-send.test.ts:139:    expect((await retryableLetters(t.repos, true)).staleQueued).toEqual([]);
  ```
- **S8** `rg -n -H '"admin_approval"' src src-tauri/src tests --glob '!_memory/**'` — 6 hits
  ```text
  src/outlook.ts:21:  | "admin_approval"
  src/outlook.ts:37:  "admin_approval",
  src-tauri/src/outlook.rs:1522:            (ErrorCode::AdminApproval, "admin_approval"),
  tests/outlook-connection.test.tsx:261:    gate.reject({ code: "admin_approval", message: "x" });
  src/components/EmailReviewDialog.tsx:91:    case "admin_approval":
  tests/fixtures/outlook-ipc.json:35:    { "code": "admin_approval", "message": "Your organization needs an administrator to approve this app." },
  ```

## Consumers

| Surface | Consumer | Class | Evidence |
|---------|----------|-------|----------|
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `src/outlook.ts` | changes | task 01 |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `src/modules/data-brokers/DataBrokersOutlook.tsx` | changes | task 03 |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `src/pages/business/settings/OutlookConnection.tsx` | unaffected | test: `tests/outlook-connection.test.tsx` |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `src/pages/business/use-email-review.tsx` | unaffected | test: `tests/outlook-email-flow.test.tsx` |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `tests/outlook-ipc.test.ts` | changes | task 01 |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `tests/fixtures/outlook-ipc.json` | changes | task 01 |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `tests/outlook-connection.test.tsx` | unaffected | test: `tests/outlook-connection.test.tsx` |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `tests/outlook-settings.test.ts` | unaffected | test: `tests/outlook-settings.test.ts` |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `tests/outlook-email-flow.test.tsx` | unaffected | test: `tests/outlook-email-flow.test.tsx` |
| `sentCountOn` (counts send_unknown, B1) | `src/core/repositories/privacy-letters.ts` | changes | task 02 |
| `sentCountOn` (counts send_unknown, B1) | `src/core/data-broker-queue.ts` | changes | task 02 |
| `sentCountOn` (counts send_unknown, B1) | `src/core/data-broker-send.ts` | changes | task 02 |
| `sentCountOn` (counts send_unknown, B1) | `src/modules/data-brokers/LettersPage.tsx` | changes | task 03 |
| `sentCountOn` (counts send_unknown, B1) | `tests/core/data-broker-repositories.test.ts` | changes | task 02 |
| `sentCountOn` (counts send_unknown, B1) | `src/core/README.md` | changes | task 02 |
| `LATEST_VERSION` 39 → 40 | `src-tauri/src/db.rs` | changes | task 01 |
| Privacy nav pages (new `data-brokers-replies`) | `src/modules/data-brokers/index.tsx` | changes | task 03 |
| Privacy nav pages (new `data-brokers-replies`) | `tests/modules/shell-registry.test.tsx` | changes | task 03 |
| Privacy nav pages (new `data-brokers-replies`) | `src/help/topics/data-brokers.ts` | changes | task 04 |
| `ErrorCode` / `OutlookErrorCode` (+`needs_read_permission`) | `src/outlook.ts` | changes | task 01 |
| `ErrorCode` / `OutlookErrorCode` (+`needs_read_permission`) | `src-tauri/src/outlook.rs` | changes | task 01 |
| `ErrorCode` / `OutlookErrorCode` (+`needs_read_permission`) | `src-tauri/src/outlook_ipc_tests.rs` | changes | task 01 |
| `ErrorCode` / `OutlookErrorCode` (+`needs_read_permission`) | `tests/fixtures/outlook-ipc.json` | changes | task 01 |
| `ErrorCode` / `OutlookErrorCode` (+`needs_read_permission`) | `src/components/EmailReviewDialog.tsx` | changes | task 01 |
| `ErrorCode` / `OutlookErrorCode` (+`needs_read_permission`) | `tests/outlook-connection.test.tsx` | unaffected | test: `tests/outlook-connection.test.tsx` |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `src-tauri/src/outlook_auth.rs` | changes | task 01 |
| `outlook_connect` / `connectOutlookAccount` (optional `readMail`) | `src-tauri/src/lib.rs` | changes | task 01 |
| `privacy_letters.kind` rebuild, `user_version` 40, `replies_checked_at` | `src/core/repositories/privacy-settings.ts` | changes | task 02 |
| `privacy_letters.kind` rebuild, `user_version` 40, `replies_checked_at` | `src-tauri/src/db.rs` | changes | task 01 |
| `privacy_letters.kind` rebuild, `user_version` 40, `replies_checked_at` | `src/core/repositories/privacy-letters.ts` | changes | task 02 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `src/core/data-broker-send.ts` | changes | task 02 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `src/core/data-broker-queue.ts` | changes | task 02 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `src/core/index.ts` | changes | task 02 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `src/core/README.md` | changes | task 02 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `src/modules/data-brokers/LettersPage.tsx` | changes | task 03 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `tests/core/data-broker-queue.test.ts` | changes | task 02 |
| `sendLetterAgain` / `retryableLetters` (row id + kind; reminders) | `tests/core/data-broker-send.test.ts` | changes | task 02 |

## Tasks (dependency order)

| # | Task file | Layer | Depends on |
|---|-----------|-------|------------|
| 01 | `01-schema-graph-read.md` | schema + Rust + IPC wrapper (contract) | — |
| 02 | `02-core-replies.md` | TypeScript core | 01 |
| 03 | `03-replies-ui.md` | React UI (module) | 01, 02 |
| 04 | `04-tests-release.md` | tests, help, release | 01, 02, 03 |
| 05 | `05-site-screenshots.md` | GitHub Pages site + headless screenshot pipeline | 01, 02, 03, 04 |
