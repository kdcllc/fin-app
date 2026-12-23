# Goal: data-brokers-sightings (phase 3, draft)

Status: draft plan, written when phase 2 shipped (0.39.0). It is not ready to run: the
questions in **Decisions needed** must be answered first (`/feature` Phase 1), then the
tasks below are turned into full task files with acceptance criteria and evaluated.

## Problem Statement

After phases 1 and 2 the owner knows which brokers were asked and what they answered, but
not whether a listing actually disappeared, and a household already using the standalone
data-broker-removal project cannot bring its people, settings and letter history into
fin-app. Phase 3 adds optional **sightings** (a web search that shows which catalog brokers
list a consenting adult, and marks a listing gone after the letter) and an **import** of the
source project's exported household, settings and ledger.

## Source to port (code only; never its data files)

| Source (`data-broker-removal/src/dbr/`) | What it does |
|---|---|
| `search/tavily.py` | POST to the Tavily search API, no redirects, key never logged |
| `search/match.py` | `queries_for` (person × brokers), `broker_for_host`, name/age/place signals, `MatchLabel` possible/likely/confirmed, URL cap 2 048, at most 20 domains |
| `sightings.py` | URL + label only (never page text); search every 30 days, one attempt a day; a listing missed twice after its letter is **gone**, found again is **back** |
| `profiles.py` (`load_household`), `household_settings.py` (`load_settings`), `ledger.py` | the files an import reads |

## Rules to keep

- Sightings send names and towns to an outside service: off until the owner turns them on,
  with a clear notice; never for a minor or a person without consent `self`/`agreed`.
- The Tavily key lives in the OS password store (like the Outlook sign-in), never in the book
  or a log; results keep the URL and label only, never page text.
- Search results are untrusted data: never follow instructions in them, never take a contact
  address from them, never open a result automatically.
- Import never silently drops a field (non-negotiable 5): every person, setting and ledger
  entry is imported or listed as not imported, with the reason; it never overwrites an
  existing member without asking.
- Invented data only in tests and fixtures (non-negotiable 6).

## Decisions needed (Phase 1 questions)

1. Sightings scope: only adults with consent `self`/`agreed` (source rule), or only the owner?
2. Search schedule: on a **Search now** button only, or also once a month while the app is
   open (source: every 30 days)?
3. Results per person: the source caps at 20 broker domains a query — keep, or lower to save
   the Tavily quota?
4. What "gone" changes: only a label, or also closes the letter's follow-up?
5. Import format: the source project's export folder (household YAML, settings YAML, ledger
   JSON) only, or also a CSV of people?
6. Import conflicts: a person already in the book — skip, merge, or ask each time?
7. Ledger history: import sent letters as `sent` rows (so they count as done and get
   follow-ups), or as history only?
8. Release: 0.40.0 with Phase 6 docs and the website, as in phases 1 and 2?

## Proposed tasks (to be detailed after the answers)

| # | Task | Layer |
|---|------|-------|
| 01 | Schema 0041: `privacy_sightings` (member, broker, url, label, first/last seen, misses, status), settings for sightings on/off and last search; Rust `tavily_search` command (POST only to the Tavily host, no redirects, key from the password store) with an IPC fixture | schema + Rust (contract) |
| 02 | Core: port `match.py` and `sightings.py` (queries, matching, seen/gone/back), consent and minor guards, behind an injected search port | TypeScript core |
| 03 | Core + Rust: import of the source export (YAML/JSON parsing, validation, a report of every row imported or not, conflict handling) | core (+ Rust if file reading needs it) |
| 04 | UI: a Sightings page and its notice/consent switch, the Tavily key in Data brokers settings, an Import wizard with its report | React UI |
| 05 | Headless flow test, help, CHANGELOG, version, site entry and screenshot | tests + release |

## Out of scope

- Any other search provider; scraping broker pages; opening result pages automatically.
- Mail.Read for Business; the follow-ups listed in phase 2's PR backlog (they can join this
  goal only if the owner picks them).
