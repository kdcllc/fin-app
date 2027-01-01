---
name: gnucash-data-model
description: Canonical GnuCash integration reference for fin-app — storage backends, data model (accounts/transactions/splits/rationals), and the non-negotiable safety guardrails for reading and writing GnuCash books. MANDATORY reading for any task that opens, parses, or writes a GnuCash file. Distilled from docs/RESEARCH.md §4.
---

# GnuCash Data Model & Integration Guardrails

GnuCash's file formats are **not a public API** (per its own wiki). Everything here exists because safety comes from process discipline, not GnuCash guarantees. Full sources: `docs/RESEARCH.md` §4 and §6.

## Backends

- Books are compressed **XML** (default) or **SQLite3** (also PostgreSQL/MySQL). Reads support **sqlite3 and XML (gzip or plain)** books. XML is **read-only** — fin-app parses it for the one-time full import and never writes it. **Every write path (tier 2) remains sqlite3-only**; the per-account Import/mapping tabs also still need sqlite3.
- Detect format by magic bytes: `SQLite format 3\0` vs gzip (`\x1f\x8b`) vs a plain XML book starting with `<?xml`; anything else is refused as not a recognized book (`probe_book_path` in `src-tauri/src/gnucash_reader.rs`). For writes and for the per-account Import/mapping tabs, an XML book → guide the user: GnuCash → File → Save As → sqlite3 (one-time). The Full import accepts XML directly (see "XML backend (read-only)").
- GnuCash loads the whole book into memory at startup and **never re-reads the DB**; its `gnclock` lock table is advisory only ("weak protection").

## XML backend (read-only)

Implemented in `src-tauri/src/gnucash_xml.rs` (`read_book_xml`); output type `GnucashBook` in `src-tauri/src/gnucash_book.rs`, identical to the SQLite reader's (`read_book_sqlite`) for the same book, with `format` `xml` or `xml-gzip`. Used by the Full import only.

- **Read-only**: the file is only opened with `File::open` for reading, never written.
- **gzip by magic bytes** (`0x1f 0x8b`), otherwise plain XML.
- **512 MiB cap** on both the plain file and the decompressed stream (`MAX_XML_BYTES`); exceeding it is an error.
- **No DTD / external entities**: a DOCTYPE is refused and unknown entities are errors; predefined and numeric character references are decoded. Streamed through `quick_xml`.
- All errors are prefixed `GnuCash XML:`.
- **Mapping**: `gnc:account` (`act:name`, `act:id`, `act:type`, `act:parent`, `act:description`, `act:commodity` `cmdty:space`/`cmdty:id`) → account fields; `act:commodity-scu` → `commodity_fraction`; namespace `ISO4217` → `CURRENCY`. The root is the account with `act:type` `ROOT` outside `gnc:template-transactions` (never by name). `gnc:transaction` (`trn:id`, `trn:currency`, `trn:num`, `trn:description`, `trn:date-posted/ts:date` date part, UTC) and `trn:split` (`split:id`, `split:account`, `split:memo`, `split:action`, `split:reconciled-state`, `split:value`) → transaction/splits.
- **Amounts**: `split:value` `num/denom` → `value_cents = num * 100 / denom` of the split value (transaction currency), exact or the transaction is skipped with a reason (shared `value_to_cents`; same rule in both backends — not the account's scu).
- **Slots**: only direct `slot` children of `act:slots` with keys `placeholder` and `hidden` (value `true`) are read; nested frames and all other slots are ignored.
- **Not imported, reported in `skipped`**: template transactions (`gnc:template-transactions`), prices (`gnc:pricedb`), scheduled transactions (`gnc:schedxaction`), budgets (`gnc:budget`).

## The three integration tiers

1. **Read — any time.** Open with SQLite **read-only flag** (enforced in code, not convention). Concurrent reads while GnuCash runs are safe per its docs (may be momentarily stale).
2. **Write — only when GnuCash is closed**, via the write-session sequence below.
3. **Fallback — QIF/CSV export** for GnuCash's built-in importer (duplicate detection included). Zero risk; a design option only — fin-app no longer ships it (retired in the ledger-core goal).

## Write-session sequence: copy-and-swap (all steps mandatory, in order)

The original book is never written in place (user decision, goal gnucash-push, 0.56.0), so every refusal before the swap leaves it byte-identical and books on network shares are safe. Implemented in `src-tauri/src/gnucash_writer.rs` (SQLite books only; XML stays read-only).

1. A file whose first 16 bytes are not the SQLite magic (an XML or gzip book, or any other file) → **refuse** `not_sqlite` before anything else is read. Open the original **read-only**. Any open/query error, any `-journal`/`-wal`/`-shm` sidecar, or a WAL header → **refuse** (locked). `gnclock` has any row → **refuse** ("Close GnuCash first"). No force option, ever.
2. `versions` table schema version unknown (or not the expected one) → **refuse** (`unknown_schema`). Then record the file's SHA-256 (H0); every later check compares against it.
3. Copy the book file to a timestamped backup beside it, **fsync** the backup, and verify the copy (hash = H0) before proceeding; a failed or mismatching backup is removed and the push is refused (`backup_failed`). (GnuCash makes NO automatic backups for SQL backends.)
4. Copy the original to a private local working copy (hash = H0). Validate the payload against it (balance as exact rationals, accounts exist and are not placeholders or under Template Root, one currency commodity, GUIDs new, value denominator = currency fraction, quantity denominator = account SCU).
5. In the working copy, one exclusive transaction: write only `transactions` and `splits` (`accounts` only if a future feature explicitly requires it; 0.56.0 never writes accounts). **Never touch `slots` or `versions`** — GnuCash rewrites an object's slots wholesale on edit; out-of-band slot writes vanish or corrupt. No `gnclock` row is written (the copy is private).
6. Verify the working copy (written rows, balances, every other table and `sqlite_master` unchanged by dump hash). Copy it to `<book>.fin-app-tmp` beside the original, fsync, verify; then, immediately before the rename, re-check the original (hash = H0, `gnclock` empty, no sidecars) and atomically rename the tmp file over it.
7. Verify: re-open read-only, re-read written GUIDs, compare the hash with the verified working copy. A failure here is `verify_failed` (the book was replaced; the backup is the way back).

Push links are kept **per book**: `gnucash_push_links` is keyed by `(transaction_id, book_path_hash)` with `UNIQUE (book_path_hash, txn_guid)` (migration 0051), so a transaction pushed to one book is not shown as pushed to another; a moved or renamed book (new path hash) is recognised because the links' `txn_guid`s are found in it, and those links are adopted under the new hash (`planPush` in `src/core/gnucash-push.ts`).

Remaining windows, accepted: GnuCash opening the book in the moment between the re-check and the rename, and two fin-app computers pushing the same book at once.

Reference implementation for field-level semantics: **piecash** (github.com/sdementen/piecash, community fork github.com/gorf/piecash).

## Data model essentials

- **Accounts**: a tree (every non-root has a parent); types include BANK, CASH, CREDIT, LIABILITY, INCOME, **EXPENSE**, EQUITY, ROOT. Each account has a commodity (currency) with a `fraction` (100 = cents). Placeholder accounts may not carry splits.
- **Transactions & splits (double-entry)**: a transaction has currency, `post_date`/`enter_date`, description, and 2+ splits. Each split references one account and stores `value` and `quantity` as integer **numerator/denominator rationals** (denominator = commodity fraction). **Invariant: sum of `value` across a transaction's splits = 0.** Violations create Imbalance-* artifacts in GnuCash.
- **An "expense" is not a record type**: it's a balanced transaction — positive-value split on an EXPENSE account, negative-value split on the funding BANK/CREDIT account.
- **GUIDs**: every object keyed by a 32-char lowercase hex GUID; generate new ones for inserts (UUID4 without dashes).
- **Dates**: SQLite `post_date` is stored as `YYYY-MM-DD HH:MM:SS` since GnuCash 2.7/3.0; the legacy `YYYYMMDDHHMMSS` (and `YYYYMMDD`) form is still accepted, range-checked — see `normalize_post_date` in `src-tauri/src/gnucash_reader.rs`. XML stores `trn:date-posted/ts:date` as e.g. `2026-02-14 10:59:00 +0000`; the reader converts it to UTC and takes the date part (`ts_to_stored_utc` in `gnucash_xml.rs`), which keeps XML and SQLite in parity. Writers must match what GnuCash 5.x itself writes (check the fixture book, don't guess).
- **fin-app mapping**: `accounts.gnucash_guid` ↔ BANK/CREDIT accounts; categories are EXPENSE accounts in the ledger, so `accounts.gnucash_guid` ↔ EXPENSE accounts as well. The mapping table is the heart of the integration.

## Testing rules

- All GnuCash tests run against a **fixture sqlite3 book** committed to the repo — never the user's real book.
- XML reader tests use `tests/fixtures/gnucash/full-book.gnucash.xml` (uncompressed; tests gzip a temp copy); it describes the same book as `full-book.sql`, and the golden output is `full-book-output.json`.
- Round-trip test for every writer: write → re-open in read-only → validate balance invariant → (manually, once per release) open in real GnuCash and run Check & Repair.
- Amounts asserted exact to the cent, including edge values ($10,673.91; $0.01).
