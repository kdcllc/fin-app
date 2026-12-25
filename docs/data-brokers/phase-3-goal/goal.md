# Goal: data-brokers-sightings

## Problem Statement

After phases 1 and 2 (0.38.0, 0.39.0) the owner knows which brokers were asked and what
they answered, but not whether a listing actually disappeared, and a household already
using the standalone data-broker-removal project cannot bring its people, settings and
letter history into fin-app. This goal ships phase 3 of `docs/data-brokers/README.md`
(plan: `docs/data-brokers/phase-3-goal/goal.md`): opt-in **sightings** through the Tavily
search API (which catalog brokers list a consenting adult; seen / gone / back), and an
**import** of the source project's export folder, plus four phase-2 follow-ups.

## Discovery Summary (Phase 1 Q&A)

| # | Question | Answer |
|---|----------|--------|
| 1 | Who can be searched? | Only people with consent `self` or `agreed`; never `guardian` (minors) or `none`; sightings off until the owner turns them on after a notice that names and towns go to Tavily |
| 2 | When do searches run? | Only on **Search now**; nothing is sent in the background |
| 3 | What does "gone" change? | A label only (Gone, or Back when it reappears); follow-ups unchanged |
| 4 | Import conflicts (a person already in the book) | Ask for each: keep, replace, or add as a new person; nothing overwritten silently |
| 5 | Source ledger letters | Imported as `sent` letters with their dates (not re-sent; follow-ups by their deadline); closed threads do not get follow-ups |
| 6 | What can the import read? | The source project's export folder only (household YAML, settings YAML, ledger JSON) |
| 7 | Phase-2 follow-ups to fix | `compauth=fail` veto; hidden-text tokenizer gaps; only a rules-decided closing reply cancels a follow-up; help wording (Settings → AI assistant → Ask model) and a page note when Ollama is down |
| 8 | Delivery | 0.40.0; Phase 6 yes (docs + website text and screenshot); Phase 7 yes: PR after the headless e2e tests pass, merge when every CI gate passes, delete local and remote branches; budget 30 agent runs |
| 9 | YAML parser (orchestrator decision, reported) | Add the maintained `yaml` npm package; core parses; Rust only reads the chosen folder with size limits |
| 10 | Tavily key storage | The OS password store (same pattern as `price_quotes_set_key`); never in the book, a log or the UI after saving |
| 11 | Page text for matching (asked after Phase 3 attempt 3) | Ask Tavily for page text (source behaviour), read it only to match, keep only URL and label; nothing extra is sent to Tavily |

## Recalled memory

- 20261223T032635Z-367284ec (goal-summary data-brokers-foundation)
- 20261223T151749Z-1ea4addf (goal-summary data-brokers-replies)
- 20261223T032629Z-483c1684 (pitfall: core re-exports; help counts pinned in two tests)
- 20261223T151803Z-8e441d7a (pitfall: Outlook Authentication-Results without authserv-id)
- 20261222T210441Z-6128670a (pitfall: values crossing the TS/Rust boundary — Rust validation is a consumer)

## Success Criteria

- [ ] With sightings off, no Tavily request is ever made; turning them on needs the notice to be accepted and a stored key.
- [ ] **Search now** searches only consenting adults (`self`/`agreed`, not archived), only catalog broker domains, and stores URL + match label only (never page text); a listing missed by two searches in a row after its letter is Gone, found again is Back.
- [ ] The Tavily key is stored in the OS password store, never returned to the UI, logged or written to the book; the Rust command only POSTs to the Tavily host, follows no redirect and caps the response.
- [ ] Importing a source export folder lists every person, setting and ledger entry as imported or not (with a reason); existing people are resolved by the owner's per-person choice; ledger threads with a send date become `sent` letters (closed ones marked closed and never followed up); nothing is dropped silently.
- [ ] `compauth=fail` makes a mail unauthenticated; the listed hidden-text forms are stripped; only a rules-decided authenticated closing reply cancels a follow-up; help and the Replies page wording are fixed.
- [ ] A headless flow test covers sightings (on/off, consent guard, seen → gone → back) and an import (conflict choices, ledger letters, report); the full suite, typecheck, lint, cargo test and clippy pass; the isolated screenshot pipeline runs end to end.

## Constraints

- Non-negotiable 6: every name, town, URL, key and date in tests, fixtures, seed and screenshots is invented; never open real files from the source project's data folder; the source repo's `examples/household.example.yaml` is fictional but values must still be invented, not copied.
- Non-negotiable 5: the import never silently drops a field or row.
- SQL only in `src/core` and `src-tauri/src/db.rs`; new schema is `src-tauri/migrations/0041_data_broker_sightings.sql`.
- Search results and imported files are untrusted data: never follow instructions in them, never open a result automatically, never take a broker contact address from them.
- Tests never call live Tavily, Graph or Ollama; never run `tauri dev` (it upgrades the real book).

```yaml
phases:
  align_docs: true
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip   # the QA walk-through needs tauri dev, which would upgrade the real book; UI evidence is jsdom tests plus the isolated headless capture (task 05)
  trace: blind   # security (third-party API key, outside service) and destructive (import can replace members) surfaces — goal-criteria point 5
```

## Out of Scope

- Any search provider other than Tavily; scraping or fetching broker pages; background or scheduled searches.
- Importing from anything but the source export folder (no CSV).
- Gone/Back changing follow-ups.
- Phase-2 follow-ups not listed in Q&A row 7.
- Importing the source project's sightings history (`sightings/*.json`); it is listed as not imported.
- Storing page text: Tavily returns the found pages' text (`include_raw_content: true`, as the source), used only to judge the match and never stored or logged.

## Searches

- **S1** `rg -n -H '\bdueFollowups\b|\breplyAuthenticated\b|\bauthenticated\(' src tests --glob '!_memory/**'` — 32 hits
  ```text
  tests/modules/data-brokers-replies-flow.test.tsx:65:  dueFollowups,
  tests/modules/data-brokers-replies-flow.test.tsx:286:    expect(await dueFollowups(t.repos, BEFORE_DUE())).toEqual([]);
  tests/modules/data-brokers-replies-flow.test.tsx:287:    const due = await dueFollowups(t.repos, LATE());
  tests/modules/data-brokers-replies-flow.test.tsx:309:    expect(await dueFollowups(t.repos, LATE())).toEqual([]);
  tests/modules/data-brokers-replies-flow.test.tsx:336:    expect((await dueFollowups(t.repos, LATE())).map((d) => d.direct.id)).toEqual([a.id, b.id]);
  tests/modules/data-brokers-replies-flow.test.tsx:400:    expect((await dueFollowups(t.repos, LATE())).map((d) => d.direct.id)).toContain(b.id);
  tests/modules/data-brokers-replies-flow.test.tsx:402:    expect((await dueFollowups(t.repos, LATE())).map((d) => d.direct.id)).toContain(b.id);
  src/modules/data-brokers/LettersPage.tsx:7:  dueFollowups,
  src/modules/data-brokers/LettersPage.tsx:59:        dueFollowups(repos, now),
  tests/core/data-broker-replies.test.ts:9:  replyAuthenticated,
  tests/core/data-broker-replies.test.ts:66:describe("replyAuthenticated", () => {
  tests/core/data-broker-replies.test.ts:69:    replyAuthenticated([H("Authentication-Results", v), ...extra], from, B);
  tests/core/data-broker-replies.test.ts:80:    expect(replyAuthenticated(none, from, B)).toBe(false);
  tests/core/data-broker-replies.test.ts:81:    expect(replyAuthenticated([H("Subject", "x")], from, B)).toBe(false);
  tests/core/data-broker-replies.test.ts:86:      replyAuthenticated(
  tests/core/data-broker-replies.test.ts:120:    expect(replyAuthenticated([AUTH], "a@evil.test", B)).toBe(false);
  tests/core/data-broker-followups.test.ts:3:  dueFollowups,
  tests/core/data-broker-followups.test.ts:56:describe("dueFollowups", () => {
  tests/core/data-broker-followups.test.ts:59:    expect(await dueFollowups(t.repos, new Date("2026-03-11T00:00:00Z"))).toEqual([]);
  tests/core/data-broker-followups.test.ts:60:    const due = await dueFollowups(t.repos, LATER());
  tests/core/data-broker-followups.test.ts:76:    const ids = (await dueFollowups(t.repos, LATER())).map((d) => d.direct.id);
  tests/core/data-broker-followups.test.ts:80:    expect((await dueFollowups(t.repos, LATER())).map((d) => d.direct.id)).not.toContain(c.id);
  tests/core/data-broker-followups.test.ts:86:    expect(await dueFollowups(t.repos, LATER())).toEqual([]);
  tests/core/data-broker-followups.test.ts:122:    const shown = (await dueFollowups(t.repos, LATER()))
  tests/core/data-broker-followups.test.ts:171:    expect(await dueFollowups(t.repos, LATER())).toEqual([]);
  src/core/data-broker-followups.ts:28:export async function dueFollowups(repos: Repositories, now: Date): Promise<DueFollowup[]> {
  src/core/data-broker-followups.ts:60:    const due = await dueFollowups(repos, now());
  src/core/index.ts:430:  authenticated as replyAuthenticated,
  src/core/index.ts:445:export { dueFollowups, sendFollowups, type DueFollowup } from "./data-broker-followups";
  src/core/data-broker-replies.ts:325:export function authenticated(
  src/core/data-broker-replies.ts:1117:      const proved = authenticated(m.headers, m.fromAddress, broker);
  src/core/README.md:187:| `data-broker-followups.ts`                        | Follow-ups, no SQL: `dueFollowups(repos, now)` lists the sent direct letters past their stored `due_at` with no existing reminder row and no authenticated `done`, `no_record` or `refused` reply (an unsigned closing reply is shown but does not cancel), each with a `composeFollowup("reminder", ...)` letter; `sendFollowups(repos, send, now)` sends them through the same lock, claim, cap and record path, kind `reminder`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
  ```
- **S2** `rg -n -H 'LATEST_VERSION, 40|latest migration should be version 40|user_version\(&conn\)\.unwrap\(\), 40' src-tauri/src --glob '!_memory/**'` — 3 hits
  ```text
  src-tauri/src/db.rs:1641:        assert_eq!(LATEST_VERSION, 40, "latest migration should be version 40");
  src-tauri/src/db.rs:2849:        assert_eq!(user_version(&conn).unwrap(), 40);
  src-tauri/src/db.rs:2976:        assert_eq!(user_version(&conn).unwrap(), 40);
  ```
- **S3** `rg -n -H '"data-brokers-replies"' src tests --glob '!_memory/**'` — 3 hits
  ```text
  src/help/topics/data-brokers.ts:94:    page: { id: "data-brokers-replies", label: "Replies" },
  tests/modules/shell-registry.test.tsx:147:      "data-brokers-replies",
  src/modules/data-brokers/index.tsx:17:    { id: "data-brokers-replies", label: "Replies", icon: Inbox, component: RepliesPage },
  ```
- **S4** `rg -n -H '\bPrivacyLetter\b' src tests --glob '!_memory/**'` — 23 hits
  ```text
  src/core/index.ts:415:  PrivacyLetter,
  src/core/data-broker-replies.ts:14:import type { PrivacyLetter } from "./repositories/privacy-letters";
  src/core/data-broker-replies.ts:1039:  letters: readonly PrivacyLetter[],
  src/core/data-broker-replies.ts:1041:): PrivacyLetter | null {
  src/core/data-broker-followups.ts:15:import type { PrivacyLetter } from "./repositories/privacy-letters";
  src/core/data-broker-followups.ts:22:  direct: PrivacyLetter;
  src/core/data-broker-send.ts:19:import type { PrivacyLetter, PrivacyLetterInput } from "./repositories/privacy-letters";
  src/core/data-broker-send.ts:223:  row: Pick<PrivacyLetter, "id" | "kind" | "state">,
  src/core/data-broker-queue.ts:17:import type { PrivacyLetter } from "./repositories/privacy-letters";
  src/core/data-broker-queue.ts:45:  letter: PrivacyLetter;
  src/core/data-broker-queue.ts:160:  const wrap = (letter: PrivacyLetter): RetryableLetter => ({
  src/core/data-broker-queue.ts:181:export function threadFactsOf(direct: PrivacyLetter): ThreadFacts | null {
  src/core/data-broker-queue.ts:199:  direct: PrivacyLetter,
  src/core/repositories/privacy-letters.ts:13:export interface PrivacyLetter {
  src/core/repositories/privacy-letters.ts:49:  list(): Promise<PrivacyLetter[]>;
  src/core/repositories/privacy-letters.ts:51:  record(input: PrivacyLetterInput): Promise<PrivacyLetter>;
  src/core/repositories/privacy-letters.ts:99:      return db.select<PrivacyLetter>(`SELECT ${COLUMNS} FROM privacy_letters ORDER BY id`);
  src/core/repositories/privacy-letters.ts:137:      const rows = await db.select<PrivacyLetter>(
  src/modules/data-brokers/LettersPage.tsx:17:  type PrivacyLetter,
  src/modules/data-brokers/LettersPage.tsx:43:  const [sentRows, setSentRows] = useState<PrivacyLetter[]>([]);
  tests/core/data-broker-replies.test.ts:16:  type PrivacyLetter,
  tests/core/data-broker-replies.test.ts:232:  const letter = (id: number, member: number, ref: string, over: Partial<PrivacyLetter> = {}) =>
  tests/core/data-broker-replies.test.ts:242:    }) as PrivacyLetter;
  ```
- **S5** `rg -n -H '\bPrivacySettings\b' src tests --glob '!_memory/**'` — 16 hits
  ```text
  src/core/index.ts:413:export type { PrivacySettings, PrivacySettingsRepo } from "./repositories/privacy-settings";
  src/core/repositories/privacy-settings.ts:10:export interface PrivacySettings {
  src/core/repositories/privacy-settings.ts:24:export const DEFAULT_PRIVACY_SETTINGS: Readonly<PrivacySettings> = {
  src/core/repositories/privacy-settings.ts:36:  get(): Promise<PrivacySettings>;
  src/core/repositories/privacy-settings.ts:38:  save(input: PrivacySettings): Promise<PrivacySettings>;
  src/core/repositories/privacy-settings.ts:76:  async function get(): Promise<PrivacySettings> {
  src/core/data-broker-queue.ts:19:import type { PrivacySettings } from "./repositories/privacy-settings";
  src/core/data-broker-queue.ts:77:  settings: Pick<PrivacySettings, "residence_state">,
  src/core/data-broker-queue.ts:89:export function emailBrokersOn(settings: PrivacySettings): Broker[] {
  src/modules/data-brokers/BrokersPage.tsx:4:import { BROKER_CATALOG, brokersOff, defaultOffIds, type PrivacySettings } from "../../core";
  src/modules/data-brokers/BrokersPage.tsx:15:function offIds(s: PrivacySettings): Set<string> {
  src/modules/data-brokers/BrokersPage.tsx:21:  const [settings, setSettings] = useState<PrivacySettings | null>(null);
  src/modules/data-brokers/BrokersPage.tsx:33:    async (next: PrivacySettings) => {
  src/modules/data-brokers/SettingsCard.tsx:4:import { MAX_DAILY_CAP, MIN_DAILY_CAP, checkWording, type PrivacySettings } from "../../core";
  src/modules/data-brokers/SettingsCard.tsx:9:  const [settings, setSettings] = useState<PrivacySettings | null>(null);
  src/modules/data-brokers/SettingsCard.tsx:34:  const patch = (p: Partial<PrivacySettings>) => {
  ```
- **S6** `rg -n -H 'generate_handler!' src-tauri/src --glob '!_memory/**'` — 3 hits
  ```text
  src-tauri/src/price_quotes_ipc_tests.rs:161:/// `price_quotes_*` names registered in lib.rs's `generate_handler!`.
  src-tauri/src/price_quotes_ipc_tests.rs:163:    let start = LIB_SOURCE.find("generate_handler![").unwrap();
  src-tauri/src/lib.rs:236:        .invoke_handler(tauri::generate_handler![
  ```
- **S7** `rg -n -H '\bvisibleText\b' src tests --glob '!_memory/**'` — 9 hits
  ```text
  src/core/index.ts:439:  visibleText,
  src/core/data-broker-replies.ts:200:export function visibleText(message: Pick<InboxMessage, "body" | "bodyType">): string {
  src/core/data-broker-replies.ts:1116:      const text = visibleText(m);
  src/core/README.md:188:| `data-broker-replies.ts`                          | Reading the module mailbox through an injected `ListInbox` (no Tauri, no fetch): `checkReplies(repos, list, model, now)` lists up to 200 messages oldest first from `replies_checked_at` (none: 60 days), skips senders that are not catalog brokers, sorts (`ruleCategory`: whole-sentence rules ported from the source project's `inbox.py`; else an optional `ReplyModel` that can only pick one fixed label, temperature 0, 30 s timeout, else `needs_review`), matches by the `[ref ...]` token (`matchLetter`), keeps a confirmation link only when `authenticated` and `confirmLink` agree, and stores each mail once (`message_key`); a second concurrent check throws `already_checking`. `authenticated` reads only the topmost `Authentication-Results` header (the first in Graph's header order; an assumption) and does not check the authserv-id: Microsoft adds its own topmost header, a known limit; its format has no authserv-id (`spf=pass ...; dkim=pass ...;dmarc=pass ... header.from=...`) and the first segment is read as a result; `visibleText` strips hidden text with a regex tokenizer, not a DOM parser, a known limit; the source's raw-byte line-ending checks do not apply to Graph's parsed headers and are dropped. `visibleText` drops hidden HTML and quoted history. Mail text is data: nothing is fetched or followed, no address is taken from a mail.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
  tests/core/data-broker-replies.test.ts:11:  visibleText,
  tests/core/data-broker-replies.test.ts:124:describe("visibleText and links", () => {
  tests/core/data-broker-replies.test.ts:131:    const out = visibleText({ bodyType: "html", body: html });
  tests/core/data-broker-replies.test.ts:146:    expect(visibleText({ bodyType: "text", body: plain })).toBe("New line");
  tests/core/data-broker-replies.test.ts:149:    expect(visibleText({ bodyType: "text", body: "a".repeat(30_000) })).toHaveLength(20_000);
  ```
- **S8** `rg -n -H '"yaml"' package.json package-lock.json --glob '!_memory/**'` — 2 hits
  ```text
  package-lock.json:4581:        "yaml": "^2.4.2"
  package-lock.json:4617:        "yaml": {
  ```
- **S9** `rg -n -H '\bFamilyPage\b|\bDataBrokersSettingsCard\b' src tests --glob '!_memory/**'` — 11 hits
  ```text
  tests/modules/data-brokers.test.tsx:8:import { FamilyPage } from "../../src/modules/data-brokers/FamilyPage";
  tests/modules/data-brokers.test.tsx:10:import { DataBrokersSettingsCard } from "../../src/modules/data-brokers/SettingsCard";
  tests/modules/data-brokers.test.tsx:36:    render(<FamilyPage {...pageProps()} />);
  tests/modules/data-brokers.test.tsx:64:    render(<FamilyPage {...pageProps()} />);
  tests/modules/data-brokers.test.tsx:164:    render(<DataBrokersSettingsCard repos={t.repos} onOpenPage={vi.fn()} />);
  src/modules/data-brokers/FamilyPage.tsx:111:export function FamilyPage({ repos, onModuleChanged }: ModulePageProps) {
  src/modules/data-brokers/SettingsCard.tsx:8:export function DataBrokersSettingsCard({ repos, onOpenPage }: ModuleSlotProps) {
  src/modules/data-brokers/index.tsx:5:import { FamilyPage } from "./FamilyPage";
  src/modules/data-brokers/index.tsx:8:import { DataBrokersSettingsCard } from "./SettingsCard";
  src/modules/data-brokers/index.tsx:14:    { id: "data-brokers-family", label: "Family", icon: Users, component: FamilyPage },
  src/modules/data-brokers/index.tsx:21:    { id: "settings-data-brokers", label: "Data brokers", component: DataBrokersSettingsCard },
  ```
- **S10** `rg -n -H '\bCheckReport\b' src tests --glob '!_memory/**'` — 6 hits
  ```text
  src/core/index.ts:440:  type CheckReport,
  src/core/data-broker-replies.ts:1056:export interface CheckReport {
  src/core/data-broker-replies.ts:1085:): Promise<CheckReport> {
  src/core/data-broker-replies.ts:1094:    const report: CheckReport = {
  src/modules/data-brokers/RepliesPage.tsx:9:  type CheckReport,
  src/modules/data-brokers/RepliesPage.tsx:47:  const [report, setReport] = useState<CheckReport | null>(null);
  ```

## Consumers

| Surface | Consumer | Class | Evidence |
|---------|----------|-------|----------|
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `src/core/README.md` | changes | task 03 |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `src/core/data-broker-followups.ts` | changes | task 03 |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `src/core/data-broker-replies.ts` | changes | task 03 |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `src/core/index.ts` | changes | task 03 |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `src/modules/data-brokers/LettersPage.tsx` | unaffected | test: `tests/modules/data-brokers-send.test.tsx` |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `tests/core/data-broker-followups.test.ts` | changes | task 03 |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `tests/core/data-broker-replies.test.ts` | changes | task 03 |
| `dueFollowups` (rules-only cancel, closed letters) / `authenticated` (compauth veto) | `tests/modules/data-brokers-replies-flow.test.tsx` | unaffected | test: `tests/modules/data-brokers-replies-flow.test.tsx` |
| `LATEST_VERSION` 40 → 41 | `src-tauri/src/db.rs` | changes | task 01 |
| Privacy nav pages (new `data-brokers-sightings`) | `src/help/topics/data-brokers.ts` | changes | task 05 |
| Privacy nav pages (new `data-brokers-sightings`) | `src/modules/data-brokers/index.tsx` | changes | task 04 |
| Privacy nav pages (new `data-brokers-sightings`) | `tests/modules/shell-registry.test.tsx` | changes | task 04 |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/core/data-broker-followups.ts` | changes | task 03 |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/core/data-broker-queue.ts` | unaffected | test: `tests/core/data-broker-queue.test.ts` |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/core/data-broker-replies.ts` | changes | task 03 |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/core/data-broker-send.ts` | unaffected | test: `tests/core/data-broker-send.test.ts` |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/core/index.ts` | changes | task 03 |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/core/repositories/privacy-letters.ts` | changes | task 03 |
| `PrivacyLetter` (+`closed_at`, `imported`) | `src/modules/data-brokers/LettersPage.tsx` | unaffected | test: `tests/modules/data-brokers-send.test.tsx` |
| `PrivacyLetter` (+`closed_at`, `imported`) | `tests/core/data-broker-replies.test.ts` | changes | task 03 |
| `PrivacySettings` (unchanged; sightings read via `sightings()`/`setSightings()`) | `src/core/data-broker-queue.ts` | unaffected | test: `tests/core/data-broker-queue.test.ts` |
| `PrivacySettings` (unchanged; switch via `sightings()`/`setSightings()`) | `src/core/index.ts` | changes | task 02 |
| `PrivacySettings` (unchanged; switch via `sightings()`/`setSightings()`) | `src/core/repositories/privacy-settings.ts` | changes | task 02 |
| `PrivacySettings` (unchanged; switch via `sightings()`/`setSightings()`) | `src/modules/data-brokers/BrokersPage.tsx` | unaffected | test: `tests/modules/data-brokers.test.tsx` |
| `PrivacySettings` (unchanged; switch via `sightings()`/`setSightings()`) | `src/modules/data-brokers/SettingsCard.tsx` | changes | task 04 |
| `generate_handler!` (new `data_brokers_*` commands) | `src-tauri/src/lib.rs` | changes | task 01 |
| `generate_handler!` (new `data_brokers_*` commands) | `src-tauri/src/price_quotes_ipc_tests.rs` | unaffected | test: `src-tauri/src/price_quotes_ipc_tests.rs` |
| `visibleText` (hidden-text gaps) | `src/core/README.md` | changes | task 03 |
| `visibleText` (hidden-text gaps) | `src/core/data-broker-replies.ts` | changes | task 03 |
| `visibleText` (hidden-text gaps) | `src/core/index.ts` | changes | task 03 |
| `visibleText` (hidden-text gaps) | `tests/core/data-broker-replies.test.ts` | changes | task 03 |
| `package.json` dependencies (+`yaml`) | `package-lock.json` | changes | task 03 |
| Family page (Import) / Data brokers settings (Tavily key) | `src/modules/data-brokers/FamilyPage.tsx` | changes | task 04 |
| Family page (Import) / Data brokers settings (Tavily key) | `src/modules/data-brokers/SettingsCard.tsx` | changes | task 04 |
| Family page (Import) / Data brokers settings (Tavily key) | `src/modules/data-brokers/index.tsx` | changes | task 04 |
| Family page (Import) / Data brokers settings (Tavily key) | `tests/modules/data-brokers.test.tsx` | changes | task 04 |
| `CheckReport` (+`modelCalls`, `modelFailed`) | `src/core/data-broker-replies.ts` | changes | task 03 |
| `CheckReport` (+`modelCalls`, `modelFailed`) | `src/core/index.ts` | changes | task 03 |
| `CheckReport` (+`modelCalls`, `modelFailed`) | `src/modules/data-brokers/RepliesPage.tsx` | changes | task 04 |

## Tasks (dependency order)

| # | Task file | Layer | Depends on |
|---|-----------|-------|------------|
| 01 | `01-schema-tavily-export.md` | schema + Rust + IPC wrapper (contract) | — |
| 02 | `02-core-sightings.md` | TypeScript core | 01 |
| 03 | `03-core-import-fixes.md` | TypeScript core | 01, 02 |
| 04 | `04-sightings-import-ui.md` | React UI (module) | 01, 02, 03 |
| 05 | `05-tests-release-site.md` | tests, help, release, site | 01, 02, 03, 04 |
