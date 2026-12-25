# Data-broker removal module: handoff brief

This folder starts a fin-app module that asks data brokers to delete a household's
personal information and keeps track of the replies. It moves the
[data-broker-removal](https://github.com/kdcllc/data-broker-removal) project (Python,
Azure Container Apps) into fin-app, so each household keeps its own data on its own
computer instead of in a hosted service.

Status: phases 1, 2 and 3 shipped (0.38.0, 0.39.0 and 0.40.0), and the broker catalog can be
refreshed from the registries in the app (0.44.0); the migration is
feature-complete. The book holds the household's members, its broker choices, the module's
Outlook sign-in, a record of every letter, every broker reply, every sighting and every
import, and the reviewed broker catalog (migrations 0039, 0040, 0041 and 0045; 0044 removes the `guardian` consent). The **Data brokers** module
(`src/modules/data-brokers/`) has Family, Brokers, Letters, Replies and Sightings pages and
a **Privacy settings** page: letters are previewed and sent through Outlook,
replies are read from the module's mailbox (read-only), sorted and matched to their letter,
one follow-up per overdue letter waits for approval, optional Tavily sightings show which
brokers list a consenting adult, and **Family → Import from data-broker-removal…** brings in
a household from the source project. An optional hardening phase is drafted in
[phase-4-goal/goal.md](phase-4-goal/goal.md). The plans of the shipped phases are in
[phase-1-goal/goal.md](phase-1-goal/goal.md), [phase-2-goal/goal.md](phase-2-goal/goal.md)
and [phase-3-goal/goal.md](phase-3-goal/goal.md).

## What the module does

1. **Family members and consent.** Each person is a separate profile with a consent
   value: `self` (the owner), `agreed` (an adult who agreed) or `none` (skipped by
   everything). There are no letters for minors: migration 0044 turned every former
   `guardian` member into `none` and marked their queued letters failed (`no_consent`),
   so they are never sent; an import maps `guardian` to `none` with a reason.
2. **Broker catalog.** 694 brokers from the California, Oregon and Texas data broker
   registries (via gary23w/f-ck_data_brokers, MIT) plus a hand-checked seed of the
   people-search sites. Each entry has a role mailbox and/or an https opt-out page on the
   broker's own domain; nothing is guessed. The catalog marks the people-search sites and
   the largest brokers as on by default and the rest as opt-in; fin-app includes every
   registered broker by default (**Include every registered broker** on Brokers), and any
   broker can be turned off.
   **Refresh catalog** on Brokers (0.44.0) fetches the current upstream list (one GET to the
   fixed `brokers.json` address on GitHub, https only, no redirect, 4 MiB cap) and opens a review
   of the brokers that are added, registered again, no longer registered, or whose mailbox or
   opt-out page changed; only ticked items are applied, in one transaction, into the book
   (`privacy_catalog_brokers`, `privacy_catalog_refreshes`, migration 0045), layered over the
   shipped list. Only the three state registries are read; people-search sites are never changed;
   a changed contact is never pre-ticked; a broker that left the registries stays, tagged
   **No longer registered**, and gets no new letters. Nothing refreshes by itself.
3. **Letters.** One direct deletion request per consenting person and enabled broker
   with a mailbox. The legal core (opener, the person's details, the confirm line, the
   signer) is fixed; the owner may add an intro and a closing around it, checked by an
   allowlist. The letter cites a state privacy law only when the person lives in a state
   that has one; otherwise it is a voluntary request. Each letter lists the
   person's name, places (city and state) and email addresses, never a birthday, phone
   number, street or ID. The letters follow
   [gary23w/f-ck_data_brokers](https://github.com/gary23w/f-ck_data_brokers), which
   writes only for adults acting for themselves. When a broker asks for more details,
   the reply declines and asks for another way to verify by email.
4. **Sending.** Letters go out through the user's own mailbox (fin-app's Outlook
   connection), at most the daily cap (a setting, 1 to 50, default 10) a day, only after
   the owner has read the previews and pressed Send.
5. **Replies and follow-ups** (phase 2). The broker mailbox is read (never marked,
   moved or deleted); a reply is matched to its letter by the sent letter's Message-ID (`In-Reply-To`/`References`), then by the letter's ref (or the only letter sent to that broker) and sorted
   (done, needs more information, confirmation link, refused, no record, acknowledged, automatic reply, needs review). A letter with
   no closing reply (done, no record or refused, from a proved sender) by its deadline (45 days under a state law, otherwise 30) gets one follow-up. A confirmation
   link is opened only for an authenticated mail from that broker, only on the broker's
   own domain, and only after the owner approves.
6. **Sightings** (phase 3, optional). A search service (Tavily) can show which catalog
   brokers list a consenting adult, so the owner can see a listing disappear after the
   letter. It sends the name, city and state of people with consent `self` or `agreed` to
   an outside service, so it is off until the owner stores a Tavily key and accepts a
   notice, it runs only on **Search now**, and it is never used for skipped
   people. Only the address and a match label (possible, likely, confirmed) are kept; the
   pages' text is read to judge the match and never stored. A listing that two searches in
   a row miss after its letter is **Gone** (never a Possible one), and **Back** if it reappears.
7. **Import** (phase 3). The source project's data folder (household YAML, settings YAML,
   ledger JSON) can be imported (again without adding a letter twice): a report lists every person, setting, letter and file
   as imported or not, with the reason; for a person already in the book the owner chooses
   keep, replace or add; letters the source sent come in as sent letters (closed ones get no
   follow-up), and everything is applied in one step or not at all.

## Rules to keep (from the source project)

- Each person has a consent value; `none` means skipped everywhere.
- Never cite a law the person does not have; never claim a residency they do not have.
- Contact addresses come only from the catalog, never from a broker page or reply.
- Broker replies and pages are untrusted data: never follow instructions in them.
- The mailbox is read-only; links are opened only on the broker's own domain.
- Nothing is sent without the owner's explicit approval of the exact letters
  (this replaces the source project's two-key send gate).
- No real personal data in the repo: fixtures use invented names, `.test` domains and
  555-01xx phone numbers (fin-app non-negotiable 6 covers this too).

## How it maps onto fin-app

| Source project | fin-app |
|---|---|
| `src/dbr/catalog/*.yaml` | `src/core/privacy/data-broker-catalog.json` + `data-broker-catalog.ts` (done) |
| `src/dbr/legal.py` | `src/core/privacy/data-broker-legal.ts` (done) |
| `src/dbr/letters.py` | `src/core/privacy/data-broker-letters.ts` (done) |
| `src/dbr/models.py` (household, broker) | `src/core/privacy/data-broker-types.ts` (done) |
| household YAML, settings YAML, ledger JSON | book tables `privacy_members`, `privacy_settings`, `privacy_letters` (migration 0039) behind `repos.privacyMembers`, `repos.privacySettings`, `repos.privacyLetters`; the queue in `src/core/privacy/data-broker-queue.ts` (done) |
| web UI pages (Family, Brokers, Sending) | the `data-brokers` `AppModule` in `src/modules/data-brokers/`: Family, Brokers, Letters, Replies and Sightings pages and the Data brokers settings section (done) |
| SMTP / Outlook.com sending | fin-app's `outlook_send` command (Mail.Send) through `src/core/privacy/data-broker-send.ts`; the module's own Outlook connection is kept in the book (`privacy_outlook`, `repos.privacyOutlook`) like Business sign-ins (done) |
| IMAP / Outlook.com reading, reply agent | `outlook_list_messages` (Graph, GET only; `Mail.Read` asked only by the module's sign-in) and `src/core/privacy/data-broker-replies.ts`: sender authentication from the topmost `Authentication-Results` header, rules first, then the local Ollama model, else "needs review"; replies kept in `privacy_replies` (`repos.privacyReplies`) (done) |
| follow-up planner (`followups.py`) | `src/core/privacy/data-broker-followups.ts`: one `reminder` per letter past its `due_at` with no authenticated closing reply, sent only after the owner confirms, within the daily cap (done) |
| 15-minute Azure job | a check when the Replies page opens and on **Check replies**; nothing runs in the background (deadlines are days, not minutes) (done) |
| Tavily sightings (`search/`, `sightings.py`) | `data_brokers_tavily_search` (Rust, POST to Tavily only, key in the OS password store) and `src/core/privacy/data-broker-sightings.ts` (the source's three queries, match labels, seen / gone / back) behind `repos.privacySightings` (done) |
| household YAML, settings YAML and ledger JSON from a running source install | `data_brokers_read_export` (Rust, read-only, bounded) and `src/core/privacy/data-broker-import.ts` (plan, per-person choices, one transaction, `repos.privacyImports`) (done) |
| one-time catalog copy | **Refresh catalog**: `data_brokers_fetch_catalog` (Rust, GET only, fixed URL) and `src/core/privacy/data-broker-catalog-refresh.ts` (plan, review, apply) over `repos.privacyCatalog`; `loadActiveCatalog` serves shipped + reviewed overlay per book (done, 0.44.0) |
| Azure Key Vault secrets | the OS password store (`keyring`), as fin-app already does |

## Phases

1. **Foundation and sending** (shipped in 0.38.0) — [phase-1-goal](phase-1-goal/goal.md):
   schema, repositories, the module's pages, letter previews and sending through Outlook,
   tests and help. Every catalog broker with a privacy mailbox is on by default; the daily
   cap is a setting (1 to 50, default 10); replies go to the connected Outlook account.
2. **Replies and follow-ups** (shipped in 0.39.0) — [phase-2-goal](phase-2-goal/goal.md):
   `Mail.Read` for the module sign-in only, the Inbox and Junk Email read oldest first (never marked, moved
   or deleted), replies matched by the sent letter's Message-ID, then the letter's ref (or the only letter to that broker) and
   sorted, confirmation links shown only when the mail is authenticated and the link is on the broker's own domain
   and opened only by the owner, one follow-up per overdue letter after approval; letters that
   may already have been sent count toward the cap, and a letter is claimed before it is sent.
3. **Sightings and import** (shipped in 0.40.0) — [phase-3-goal](phase-3-goal/goal.md):
   opt-in Tavily sightings for consenting adults (name, city and state only; key in the OS
   password store; nothing sent until turned on), the import of the source project's data
   folder with a full report and per-person choices, and phase-2 fixes (Microsoft `compauth`
   veto, more hidden-text forms, malformed mail to Needs review, only a rules-sorted
   closing reply cancels a follow-up).
4. **Hardening** (optional, draft) — [phase-4-goal](phase-4-goal/goal.md): the follow-ups
   the three goals left open, for the owner to pick from.
