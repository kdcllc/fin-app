# Data-broker removal module: handoff brief

This folder starts a fin-app module that asks data brokers to delete a household's
personal information and keeps track of the replies. It moves the
[data-broker-removal](https://github.com/kdcllc/data-broker-removal) project (Python,
Azure Container Apps) into fin-app, so each household keeps its own data on its own
computer instead of in a hosted service.

Status: phase 1 shipped in 0.38.0. The book holds the household's members, its broker
choices, the module's Outlook sign-in and a record of every letter (migration 0039). The
**Data brokers** module (`src/modules/data-brokers/`) has Family, Brokers and Letters pages
and a **Settings → Data brokers** section; letters are previewed and sent through Outlook.
Phase 2 (replies and follow-ups) is next. The phase 1 plan is in
[phase-1-goal/goal.md](phase-1-goal/goal.md).

## What the module does

1. **Family members and consent.** Each person is a separate profile with a consent
   value: `self` (the owner), `agreed` (an adult who agreed), `guardian` (a minor the
   owner acts for) or `none` (skipped by everything).
2. **Broker catalog.** 694 brokers from the California, Oregon and Texas data broker
   registries (via gary23w/f-ck_data_brokers, MIT) plus a hand-checked seed of the
   people-search sites. Each entry has a role mailbox and/or an https opt-out page on the
   broker's own domain; nothing is guessed. The catalog marks the people-search sites and
   the largest brokers as on by default and the rest as opt-in; fin-app includes every
   registered broker by default (**Include every registered broker** on Brokers), and any
   broker can be turned off.
3. **Letters.** One direct deletion request per consenting person and enabled broker
   with a mailbox. The legal core (opener, the person's details, the confirm line, the
   signer) is fixed; the owner may add an intro and a closing around it, checked by an
   allowlist. The letter cites a state privacy law only when the person lives in a state
   that has one; otherwise it is a voluntary request. Letters for a minor are signed by
   the parent or guardian and are always voluntary.
4. **Sending.** Letters go out through the user's own mailbox (fin-app's Outlook
   connection), at most the daily cap (a setting, 1 to 50, default 10) a day, only after
   the owner has read the previews and pressed Send.
5. **Replies and follow-ups** (phase 2). The broker mailbox is read (never marked,
   moved or deleted); a reply is matched to its letter by the broker's domain and sorted
   (done, needs more information, confirmation link, refused, no record). A letter with
   no answer by its legal deadline (usually 45 days) gets one follow-up. A confirmation
   link is opened only for an authenticated mail from that broker, only on the broker's
   own domain, and only after the owner approves.
6. **Sightings** (phase 3, optional). A search service (Tavily) can show which catalog
   brokers list a consenting adult, so the owner can see a listing disappear after the
   letter. It sends names and towns to an outside service, so it is off unless the user
   turns it on, and it is never used for minors.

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
| `src/dbr/catalog/*.yaml` | `src/core/data-broker-catalog.json` + `data-broker-catalog.ts` (done) |
| `src/dbr/legal.py` | `src/core/data-broker-legal.ts` (done) |
| `src/dbr/letters.py` | `src/core/data-broker-letters.ts` (done) |
| `src/dbr/models.py` (household, broker) | `src/core/data-broker-types.ts` (done) |
| household YAML, settings YAML, ledger JSON | book tables `privacy_members`, `privacy_settings`, `privacy_letters` (migration 0039) behind `repos.privacyMembers`, `repos.privacySettings`, `repos.privacyLetters`; the queue in `src/core/data-broker-queue.ts` (done) |
| web UI pages (Family, Brokers, Sending) | the `data-brokers` `AppModule` in `src/modules/data-brokers/`: Family, Brokers, Letters and the Data brokers settings section (done) |
| SMTP / Outlook.com sending | fin-app's `outlook_send` command (Mail.Send) through `src/core/data-broker-send.ts`; the module's own Outlook connection is kept in the book (`privacy_outlook`, `repos.privacyOutlook`) like Business sign-ins (done) |
| IMAP / Outlook.com reading, reply agent | phase 2: Graph `Mail.Read` scope, rules + the local Ollama model (`llm-bridge`) |
| 15-minute Azure job | checks while the app is open (deadlines are days, not minutes) |
| Tavily sightings | phase 3, opt-in |
| Azure Key Vault secrets | the OS password store (`keyring`), as fin-app already does |

## Phases

1. **Foundation and sending** (shipped in 0.38.0) — [phase-1-goal](phase-1-goal/goal.md):
   schema, repositories, the module's pages, letter previews and sending through Outlook,
   tests and help. Every catalog broker with a privacy mailbox is on by default; the daily
   cap is a setting (1 to 50, default 10); replies go to the connected Outlook account.
2. **Replies and follow-ups** — add `Mail.Read`, read the mailbox, match and sort
   replies (rules first, local Ollama for the rest), follow-ups by deadline, confirmation
   links behind approval.
3. **Sightings and import** — optional Tavily search with a clear notice; import a
   household, settings and ledger exported from the source project.
