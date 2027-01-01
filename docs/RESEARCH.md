# fin-app — Research Report

**Date:** 2026-07-28
**Purpose:** Foundation document for defining goals and tasks for a custom, cross-platform, local-first personal finance desktop app that replaces the `2026-bill-pay.xlsx` workflow and integrates with GnuCash.

---

## 1. Problem Statement

The user currently tracks monthly bill payments in an Excel workbook (`2026-bill-pay.xlsx`) and manages bank accounts in GnuCash. The goals:

1. Track expenses **over multiple years** (the spreadsheet resets per year and doesn't aggregate).
2. **Generate reports** (spending by category, payee, account, trends over time).
3. Run as a **desktop app on Windows, macOS, and Linux** — explicitly *not* a website.
4. **Two-way integration with GnuCash** so bank-account data and bill-pay data stay consistent.
5. **Local-only data** — no cloud, no server; all data stays on the machine. _[Implemented: in 0.4.0 a book can optionally live on a network share, edited by one computer at a time (others can open it read-only) via a lock file next to the book and a local working copy that is written back to the share (`src-tauri/src/shared_book.rs`, `shared_lock.rs`, `shared_sync.rs`). There is still no server, and the default is a local book; cloud-sync folders (Dropbox/OneDrive/iCloud) are not designed for or tested.]_

## 2. Analysis of the Current Spreadsheet

The workbook contains one sheet per year (currently `2025`), structured as a payee × month grid:

- **Rows** = payees/bills (city water, internet, mobile phone, electric, credit cards, insurance, charitable giving, quarterly taxes, pest control, etc.).
- **Columns** = months Jan–Dec.
- **Cells** = free text like `01/08 $48.58` (payment date + amount in one string).

### Weaknesses this app must solve

| Weakness | Consequence |
|---|---|
| Dates and amounts stored as text in one cell | No sums, no filtering, no math possible |
| Payment method/account embedded in payee name (e.g., "9002 (ExampleBank Personal Checking)", "pay w/CardOne") | Account is not queryable; two rows per payee when paid from two accounts |
| No category field | Cannot report "spending by category" without manual tagging |
| One sheet per year | No multi-year trends; history requires opening old files |
| Multiple payments in one month squeeze into one cell | Data loss / ambiguity |
| No link to actual bank data (GnuCash) | Manual double-entry; no reconciliation |

### Implicit data model discovered in the spreadsheet

Entities the app needs, derived directly from how the spreadsheet is used:

- **Payee** (biller): name, default category, notes.
- **Account / payment method**: ExampleBank Personal Checking (…9002), ExampleBank Business Checking (…9001), CardOne card, CardTwo card, CardThree card — these should map to GnuCash accounts.
- **Payment**: payee, date, amount, account used, optional memo.
- **Category**: utilities, telecom, credit-card payments, insurance, charitable giving, taxes, home services.
- **Recurring bill definition**: expected frequency (monthly, quarterly, annual) and expected amount — enables a "what's due / what's unpaid this month" view, which is the spreadsheet's core job.

## 3. Technology Stack Evaluation (2026)

Candidates compared for a local-first desktop app (Win/macOS/Linux) with SQLite storage, charts, PDF/Excel export, .xlsx import, and GnuCash interop.

### Summary table

| | Tauri 2.x | Avalonia (.NET) | Electron | Flutter desktop | Qt/PySide6 |
|---|---|---|---|---|---|
| Maturity for desktop | Stable since Oct 2024, rapidly growing | Production-grade (JetBrains, Autodesk; MS building MAUI-Linux on it) | Incumbent (VS Code, Actual Budget) | Weakest target of Flutter | Most battle-tested |
| Installer size / idle RAM | ~3–15 MB / 30–100 MB (best) | ~26–80 MB / 100–200 MB | 80–200 MB / 150–300 MB | ~190–210 MB / 270–310 MB (worst) | Large (Python bundling) |
| SQLite | Official `tauri-plugin-sql` w/ migrations, or `rusqlite` | Excellent (EF Core, Microsoft.Data.Sqlite, Dapper) | `better-sqlite3` (N-API, prebuilt) | drift / sqflite | sqlite3 stdlib |
| Charts | Entire JS ecosystem (ECharts, Chart.js, D3) — richest | LiveCharts2, ScottPlot | Same as Tauri | fl_chart, Syncfusion | QtCharts |
| .xlsx import/export | `calamine` (read) + `rust_xlsxwriter` (write), or SheetJS | ClosedXML (best-in-class free) | SheetJS/exceljs | thin (`excel` pkg) | pandas/openpyxl (excellent) |
| PDF reports | HTML print-to-PDF, `printpdf`, Typst | QuestPDF (free at personal scale) | `printToPDF()` built-in (easiest) | `pdf`+`printing` pkgs | reportlab |
| Packaging + auto-update, all 3 OSes | Built-in bundler + signed updater (MSI/NSIS/DMG/deb/rpm/AppImage) — best free story | Velopack (one command, delta updates) | electron-builder + electron-updater (mature) | No Linux auto-update; DIY packaging | Poor (PyInstaller pain, LGPL care) |
| GnuCash interop | Read SQLite in Rust; piecash Python sidecar (documented pattern) | Read SQLite via ADO.NET; piecash via Process | Read SQLite; piecash via child process | Weak interop story | **Native piecash** (same language) |

### Recommendation

**Top choice: Tauri 2.x** — Rust core + web UI (React or Svelte + TypeScript).

- Hits every requirement with the smallest footprint and the most complete free 3-OS packaging/auto-update pipeline (built-in signed updater serving from GitHub Releases).
- For a **reports-heavy** app, the JS charting ecosystem (Apache ECharts recommended) is the strongest argument — nothing in .NET/Flutter matches it.
- xlsx import is solved with `calamine` (pure-Rust reader — ideal for the one-time spreadsheet migration) and export with `rust_xlsxwriter`.
- Most application logic can live in TypeScript; Rust is needed only for thin backend commands, limiting the learning-curve risk.
- Accepted risks: WebKitGTK quirks on Linux; testing across three OS WebViews; some Rust required.

**Runner-up: Avalonia UI (.NET/C#)** — pick this instead if a single language and pixel-identical rendering (own Skia renderer, no WebView variance) outweigh footprint and charting breadth. EF Core + ClosedXML + QuestPDF + LiveCharts2 + Velopack is a complete, high-quality solution.

**Not recommended:** Electron (works — Actual Budget proves it — but 10–20× the footprint for no gain here); Flutter desktop (heaviest binaries, thinnest desktop/xlsx ecosystem, no Linux auto-update, and no mobile requirement to justify it); PySide6 (best piecash interop but the worst packaging/update/licensing story for a shipped desktop app).

### Architectural inspiration from existing open-source apps

- **Actual Budget** (TypeScript/Electron): one **SQLite file per budget book**; platform-agnostic core (`loot-core`) separated from the UI shell; DB access in a worker thread. → Adopt: one-SQLite-file data store, core/UI separation.
- **HomeBank** (C/GTK): report set worth copying — "Where your money goes," trend-over-time, budget-vs-actual.
- **KMyMoney** (C++/Qt): configurable report engine with chart types + CSV export of any report.

## 4. GnuCash Integration Strategy

### Feasibility verdict

Two-way integration is **feasible and proven, but officially unsupported** — safety comes from process discipline, not from any GnuCash guarantee.

Key facts from GnuCash's own documentation:

- GnuCash stores a book as compressed **XML** (default), **SQLite3**, PostgreSQL, or MySQL. **SQLite3 is the required backend for integration** _[Implemented: the one-time full-book import also reads XML books (plain or gzip) read-only; Mapping, Import, and writes remain sqlite3-only]_ — the wiki calls modifying the XML "risky and not recommended," while the SQL schema is stable and documented.
- GnuCash treats its file formats as **not a public API**; the wiki says correct SQL updates outside its API are "nearly impossible" in the general case. In practice this is mitigated by writing only the well-understood subset: `transactions`, `splits`, `accounts`, `prices`.
- **The critical constraint:** GnuCash loads the whole book into memory at startup and never re-reads the DB. Writing while GnuCash is open means it won't see the rows and its own commits can clobber them. Its `gnclock` lock table is "weak protection" (advisory only).
- **piecash** (Python, SQLAlchemy) is the de facto standard third-party read-write library for GnuCash SQL books — a decade in production, safety-first defaults (read-only open, auto-backup before writes, lock checks). Original repo last released v1.2.1 (July 2024); development continues in the community fork `gorf/piecash`. Rust (`rucash`) and JS libraries are read-only; .NET (`NetCash`) is an unstable work-in-progress.
- GnuCash makes **no automatic backups for SQL backends** (unlike XML), so the integrating app must own backups.

### Recommended integration design (three tiers)

1. **Read (any time)** — open the GnuCash SQLite file read-only to import bank transactions, account tree, and balances into fin-app. GnuCash docs confirm concurrent reads are safe. One-time prerequisite: user saves their book as sqlite3 (File → Save As in GnuCash). _[Implemented: the sqlite3 prerequisite still applies to Account mapping and Import a date range; Full import also accepts an XML book, read-only.]_
2. **Write (only when GnuCash is closed)** — to push bill payments into GnuCash: check the `gnclock` table and refuse if GnuCash holds the lock; take our own lock row; **copy the file as a backup first**; insert balanced transaction + splits (double-entry: debit the EXPENSE account, credit the funding BANK/CREDIT account, amounts as numerator/denominator rationals, 32-hex GUIDs); wrap in a single SQL transaction; verify the `versions` table schema version before writing and refuse on unknown versions; never touch `slots`. _[Shipped in 0.56.0 differently: copy-and-swap — no `gnclock` row is written and the original is never written in place; see `.claude/skills/gnucash-data-model/SKILL.md`. Since 0.58.0 the push links are kept per book (`gnucash_push_links`, primary key `(transaction_id, book_path_hash)`, migration `0051_stable_058.sql`; existing links were assigned to the book of their push), so linking another book does not show earlier pushes as done.]_
3. **Fallback (zero-risk)** — generate a **QIF/CSV file** and let the user run GnuCash's built-in import assistant, which provides duplicate detection and account matching. Use this whenever the write preconditions can't be met.

_[Implemented in v0.3: read-only sqlite3 reader (probe/accounts/transactions), account & category GUID mapping, transaction import with review, QIF/CSV export fallback, and reconciliation with manual overrides — see `src-tauri/src/gnucash_reader.rs`, `src/core/gnucash-*.ts`, `src/pages/GnuCashPage.tsx`; direct GnuCash write (tier 2) was deferred pending explicit go-ahead; the go-ahead came on 2026-12-09 and it shipped in 0.56.0 as **Push to GnuCash** (SQLite books only, copy-and-swap: `src-tauri/src/gnucash_writer.rs`, `src/core/gnucash-push.ts`). The QIF/CSV export fallback and reconciliation were later retired in the ledger-core goal; the GnuCash page then offered Link book, Account mapping, Import, and Full import (a one-time whole-book import, from sqlite3 or XML books, read-only) — see `src-tauri/src/gnucash_book.rs`, `src-tauri/src/gnucash_xml.rs`, `src/core/gnucash-full-import.ts`. In the one-import-screen goal (2026-12-18) the GnuCash page left the sidebar: Link book and Account mapping moved to Settings, on the GnuCash tab, and a GnuCash book chosen on the one Import page offers Full import or Import a date range (the former Import tab) — see `src/pages/gnucash/GnuCashSetupSection.tsx`, `src/pages/gnucash/GnuCashImportPanel.tsx`, `src/pages/import-hub/ImportHubPage.tsx`.]_

### Data-model essentials to honor

- Accounts form a tree with types (BANK, CREDIT, EXPENSE, …); each has a commodity (currency) with a fraction (e.g., 100 = cents).
- An "expense" is not a record type — it's a balanced transaction: one split with positive value on an EXPENSE account, one with negative value on the funding account. **Sum of split values per transaction must equal 0.**
- Map fin-app `accounts` and `categories` to GnuCash account GUIDs (asset/credit accounts ↔ payment methods; EXPENSE accounts ↔ categories) — this mapping table is the heart of the integration. _[Implemented: since the ledger-core goal, categories are EXPENSE accounts in fin-app's own ledger, so both funding and EXPENSE accounts carry `accounts.gnucash_guid`.]_

## 5. Proposed Application Scope (input for goals/tasks)

### Core data model (SQLite, one file = one book)

`accounts` (mapped to GnuCash account GUIDs where applicable) · `payees` · `categories` · `payments` (payee, account, category, date, amount, memo, source: manual|gnucash|xlsx) · `recurring_bills` (payee, frequency, expected amount, due day) · `import_log`.

_[Superseded by the ledger-core goal (schema v9, migration `0009_double_entry_ledger.sql`): `accounts` is now a typed tree (ASSET/LIABILITY/INCOME/EXPENSE/EQUITY, with `subtype`, `parent_id`, `placeholder`, `gnucash_guid`), `transactions` and `splits` replace `payments` (split `amount_cents` is debit-positive and a transaction's splits sum to 0), and `categories` became EXPENSE accounts (old ids kept in `legacy_category_map`). `payments`, `categories`, `payment_exports` and `gnucash_matches` were dropped; existing books migrate automatically after a verified backup. `payees`, `recurring_bills` and `import_log` remain. A "payment" is now a payment-shaped transaction: a payee plus exactly two splits, one EXPENSE and one ASSET/LIABILITY.]_

### MVP features (v0.1)

1. One-time **migration importer** for `2026-bill-pay.xlsx` (and prior-year files): parse `MM/DD $amount` cells, extract account hints from payee names, land clean rows for review before commit.
2. **Bill-pay grid view** replicating the payee × month layout users already know — but backed by real records.
3. Payment entry (quick-add), payee/account/category management.
4. **Due-this-month dashboard**: recurring bills vs. payments made.

### v0.2 — Reporting

5. Reports: spending by category / payee / account, month-over-month and **year-over-year trends**, calendar-year and trailing-12-month views.
6. Export: PDF report output, .xlsx/CSV export.

### v0.3 — GnuCash integration

7. Read-only GnuCash SQLite import (transactions → payments, account/category GUID mapping). _[Imports now land as payment-shaped ledger transactions.]_
8. ~~Reverse flow: export entered bill payments as QIF/CSV for GnuCash import (zero-risk path).~~ _[Retired in the ledger-core goal. QIF export returned in 0.48.0 on Data › Export, with QuickBooks IIF and CSV.]_
9. ~~Reconciliation view: fin-app payments vs. GnuCash transactions.~~ _[Retired in the ledger-core goal.]_

### v0.4 — GnuCash direct write (optional, guarded)

10. Direct write of bill payments into the GnuCash SQLite book, only when GnuCash is closed: `gnclock` check, schema-version check, automatic file backup, balanced transaction+splits in one SQL transaction (piecash semantics as the reference implementation). _[Shipped in 0.56.0 as Push to GnuCash (copy-and-swap, SQLite only).]_

### Non-functional requirements

- All data local (single SQLite file, user-chosen location, easy to back up/sync via Dropbox-style tools if desired). _[Implemented: for use across computers, 0.4.0 supports a shared book on a network share (lock file + local working copy, one computer editing at a time); keeping a live shared book in a cloud-sync folder (Dropbox/OneDrive/iCloud) is not designed for or tested.]_
- Signed installers + auto-update on Windows/macOS/Linux via Tauri updater + GitHub Releases. _(Amended 2026-08-25: shipped without OS code signing — no Windows/Apple certs; SmartScreen/Gatekeeper workarounds documented in `docs/RELEASING.md`. Updater bundles are minisign-signed and verified against the pubkey pinned in `src-tauri/tauri.conf.json` — see `docs/RELEASING.md`.)_
- Schema migrations from day one (`tauri-plugin-sql` migrations). _(Amended 2026-08-04: `tauri-plugin-sql` was replaced by an app-owned `rusqlite` backend with `PRAGMA user_version` migrations over the same SQL files — its sqlx connection pool broke transaction atomicity; see Goal 08, `goals/08-sqlite-backend-rework/GOAL.md`.)_

## 6. Sources

Stack comparison: Tauri 2.0 announcement & plugin docs (v2.tauri.app), rustify.rs Tauri-vs-Electron 2026, pkgpulse.com Electron-vs-Tauri 2026, Avalonia (avaloniaui.net, The Register on MAUI-Linux, Velopack, QuestPDF), electron-builder docs, Flutter desktop 2026 assessments (softaims.com, tomasrepcik.dev), drift docs, PySide licensing (pythonguis.com). Prior-art: actualbudget.org database docs & localfirst.fm interview, gethomebank.org, KMyMoney KDE docs. GnuCash: wiki.gnucash.org — [SQL backend & gnclock](https://wiki.gnucash.org/wiki/SQL), [Using the API](https://wiki.gnucash.org/wiki/Using_the_API), [external software interfaces](https://wiki.gnucash.org/wiki/List_of_external_software_interfaces), [Python bindings](https://wiki.gnucash.org/wiki/Python_Bindings), [Backup](https://wiki.gnucash.org/wiki/Backup); [GnuCash 5 import guide](https://www.gnucash.org/docs/v5/C/gnucash-guide/chapter_importing.html); [piecash docs & object model](https://piecash.readthedocs.io/en/master/object_model.html), [piecash GitHub](https://github.com/sdementen/piecash) + [community fork](https://github.com/gorf/piecash); [rucash (Rust, read-only)](https://github.com/z-Wind/rucash); [NetCash (.NET, WIP)](https://github.com/louietan/NetCash).

## 7. Local LLM agent (implemented)

_(Added 2026-12-08, goal `local-llm-agent`. Records what shipped; the research brief proposed more than was built, see "Not implemented".)_

- **Loop and transport.** The agent loop is TypeScript in the core (`src/core/agent-loop.ts`); tools call core functions, and Rust only carries the HTTP to Ollama (`src-tauri/src/llm_ollama.rs`). A turn is capped at 8 tool rounds (`MAX_TOOL_ROUNDS`), and a tool-less reply that is empty after a tool result gets one nudge re-prompt.
- **Ollama, loopback only.** The base URL must be plain `http` to a loopback host (127.0.0.0/8, `::1` or `localhost`) with no credentials, query or fragment; the client disables redirects and uses no proxy (`llm_ollama.rs`). Cloud models are refused: model names ending `-cloud` or `:cloud` are rejected, and the settings UI shows a "local-only mode" status (`on`/`off`/`unknown`) with `OLLAMA_NO_CLOUD=1` instructions when it is not `on` (`src/pages/AiSettingsSection.tsx`). Model-policy ignores installed remote/cloud models with a warning (`src/core/model-policy.ts`). AI settings are stored per machine, separate from `AppSettings` (`src/ai-settings.ts`).
- **Read-only, cents-exact tools.** The catalog (`createAgentToolCatalog`, `src/core/agent-tools.ts`) is typed and read-only; the `propose_*` tools are added only when `proposalsEnabled` and stage change sets without writing the book (see "Deferred work shipped"); SQL lives in `src/core/repositories/agent-queries.ts`, money is integer cents rendered with `formatMoney`, results carry provenance and are size-capped, and tool results reach the model wrapped as data in `<tool_result>` tags with a system-prompt rule to ignore instructions inside them. Tax-line questions use an app-defined `tax_lines` list and an `account_tax_lines` mapping (migration `0015_ledger_chat.sql`); the `txf_code` column is populated by migration `0017_txf_codes.sql` on 28 of the 30 seeded lines (the HSA lines stay NULL, as GnuCash defines no Form 8889 TXF code), and year-specific tax limits are not encoded (the agent describes open conditions in words and appends a fixed disclaimer, `TAX_DISCLAIMER`). Chat history is persisted in the book's SQLite file (`src/core/repositories/chat.ts`); on a read-only shared book, or a local book saved by a newer version of fin-app (read-only the same way), chat works but persistence is skipped with a notice.
- **Optional read-only SQL tool.** `run_readonly_sql` is off by default (`sqlToolEnabled`) and added to the catalog only when opted in. Design "M" (`src-tauri/src/readonly_sql.rs`): each call runs one model-written SELECT against a per-call in-memory snapshot containing only the rows of the four `v_ai_*` views (`v_ai_accounts`, `v_ai_transactions`, `v_ai_splits`, `v_ai_tax_lines`), copied through a separate read-only connection with fixed internal SQL; an authorizer stays installed as a second layer and a deny-list blocks functions such as `load_extension` and `readfile`. Caps: 200 rows by default, 500 maximum, 2 s query timeout. Base tables and chat tables are unreachable by construction.
- **Figure check and repair turn.** After a final answer, every money figure in the text is checked against the `display` strings tools returned during the turn; if some are not found, the loop makes one extra model turn asking for a rewrite without them (no tools), re-checks, and keeps a warning if figures remain (`agent-loop.ts`: `FIGURE_REPAIR_PREFIX`, `figureCheck`).
- **CSP.** `src-tauri/tauri.conf.json` sets a strict CSP (`default-src 'self'`, `connect-src ipc: http://ipc.localhost`, `object-src 'none'`, `frame-src 'none'`, `form-action 'none'`), plus a `devCsp` that additionally allows the Vite dev server on `localhost:1420`. The webview never contacts Ollama directly; it goes through Rust. Chat text renders as plain React elements (no `dangerouslySetInnerHTML`, no links).
- **Hardware-aware model profiles.** The Rust hardware probe (`src-tauri/src/hardware.rs`) feeds `classifyHardwareTier` and a per-tier table of candidate models and a recommended `num_ctx` (`src/core/model-policy.ts`; for example `vram-24plus` prefers `qwen3.6:35b` with 32768 recommended, `cpu-16` uses `qwen3.5:9b` with 8192). AI settings show the recommendation; the stored `num_ctx` defaults to 16384 on every tier (`src/ai-settings.ts`) and is adjustable there (4096–65536).
- **Evaluation.** A 36-question golden set (`tests/fixtures/agent/golden-questions.json`) is replayed in the default test run against the real tool catalog over a fixture ledger with a scripted provider, so CI needs no Ollama (`tests/core/agent-golden-replay.test.ts`). An opt-in live suite (`AGENT_LIVE=1 npx vitest run tests/live/agent-golden.live.test.ts`, excluded from the default run by `vitest.config.ts`) runs the same questions against a local Ollama model, loopback only. Thresholds: tool selection >= 95% and numeric exactness 100%.
- **Not implemented / deferred.** Embedding-based payee/category resolution (`nomic-embed-text`), encoded year-specific tax limits, and multiple Schedule C businesses are not part of the shipped feature. _(Amended 2026-12-16, goal business-tax-and-settings: each business can now have its own Schedule C report and TXF file in Business Reports; the assistant's tax tools still do not separate businesses.)_
- **Deferred work shipped (goal `llm-deferred-work`).** Four items listed as deferred above were later implemented:
  - _PDF statement import._ The first pass reads text runs from the PDF text layer; when the math gate fails, the Statements page offered retries the user picked: OCR of rendered pages, a model-proposed column layout (AI layout, validated strictly and applied by the deterministic parser; PDFs with a text layer only), or a model reading page images directly (vision) (`src/core/pdf-statement.ts`, `src/core/pdf-ai.ts`). Every method goes through the same math gate (`runPdfGate`: balance equation, running balance, statement period and coverage; vision marks running balance not applicable), so model output never reaches the ledger unchecked.
    - _Redesigned 2026-12-14, goal `pdf-statement-module`._ The retry buttons are gone; the core module `src/core/pdf-import/` runs one automatic read (`runPdfImport`, `pipeline.ts`): the text layer first, returned at once when its checks pass; then the vision model when a Statements model is set up and ready; OCR only for a scan (no text layer) when no vision model ran and the OCR models are installed. The best result is kept (all checks passed, then balance equation passed, then any statement). "Read again" re-runs the vision step when a model is ready, otherwise the whole read (`readPdfAgain`). The vision model's per-chunk reads (`readPdfVisionRaw`, `src/core/pdf-ai.ts`) are assembled locally (`assembleVisionStatement`, `vision.ts`), and the statement kind (bank or card) is settled by majority across chunks, a tie going to the first chunk (`majorityKind`); a kind change reassembles with no new model call (`reassembleRun`). A PDF whose checks fail still opens in Review once a statement was read (`pdfReviewReadiness`, `review.ts`: `ready` when every check passes, `warnings` when the balance equation passes, `needs_confirmation` when it fails or a balance is missing, `blocked` when no statement was read); import then needs the user's tick "I checked these lines against my statement" (`pdfImportAllowed`), and `commitStatementImport` (`src/core/statement-import.ts`) enforces the same rule, recording the tick as `confirmed_by_user` in `PdfImportMeta`. Setup diagnosis (`diagnosePdfSetup`, `pdfSetupMessage`, `setup.ts`) tells apart Ollama not running, no models, no Statements model chosen, the chosen model not installed, and a chosen model that cannot read images, and gives the next step (install Ollama from ollama.com, an `ollama pull` command for a vision model suited to the hardware (`visionPullCandidate`), choose the model in Settings → AI assistant, then Check again; for a scan without OCR models, a hint to download them). The UI is in `src/pages/statements/pdf-import/`.
    - _Setup made automatic 2026-12-14, goal `native-deps-setup`._ For a scan (no text layer) when no vision model is ready and the OCR models are not installed, the statement importer now downloads the OCR models first (about 12 MB, per-file progress in the status line) and then reads the PDF; a failed download shows an error and Check again retries it, and OCR models installed another way (for example in Settings) are picked up by Check again (`src/pages/statements/pdf-import/usePdfImport.ts`, `src/pages/StatementsPage.tsx`). When the PDFium library cannot be loaded, the PDF panel shows setup guidance instead of the raw error (`isPdfEngineMissing`, `pdfEngineMessage`, `setup.ts`): in a copy run with `npm run tauri dev`, "The PDF reader isn't installed yet" with the command `node scripts/fetch-pdfium.mjs`; in an installed build, "The PDF reader is missing" and a reinstall from the latest release; Check again opens the PDF again. A failed PDFium load is no longer cached: only a successful bind is kept, so the next PDF open retries and finds PDFium fetched while the app runs without a restart (`src-tauri/src/pdf.rs`).
    - _Statement import redesigned 2026-12-15, goal `statement-import-redesign`._ Import is one screen for PDF, OFX, QFX and CSV: the transactions show once the file is read, choosing an account opens the import list, and the Review step is gone. For a PDF, the text read now stands when its balance equation and running balance pass and it has at least one line, so the vision model no longer starts for a coverage or period failure alone, and its requests run with thinking off (`think: false`, `src/core/pdf-ai.ts`; `textIsTrustworthy`, `src/core/pdf-import/pipeline.ts`). The coverage rule is narrowed: only an unparsed line that may be a missed transaction fails it (`isPossibleMissedLine`, `src/core/pdf-statement.ts`), and prose after a table closed is a non-transaction line that is folded away, not dropped (`splitPdfUnparsed`, `src/core/pdf-import/review.ts`); this stops notes under the table from making a good read look failed while still flagging row-like lines outside the table and unread table lines that hold an amount or a date. A balance mismatch states what the lines add up to (`pdfBalanceGap`), and a saved CSV mapping is applied only when it fits the file (`csvMappingFitsTable`, `src/core/statement-csv.ts`). The OCR engine stays `ocrs`; see [the OCR engine comparison](../_memory/research/ocr-engine-comparison.md).
  - _PDFium and OCR licensing._ PDFium (BSD-3-Clause, with Apache-2.0 parts), `pdfium-render`, `ocrs` and `rten` (MIT or Apache-2.0) and the OCR models (downloaded on first use, not bundled; trained partly on CC-BY-SA data) are credited in `THIRD_PARTY_NOTICES.md`.
  - _TXF export._ Format v042, built from accounts' effective tax lines (`src/core/txf.ts`); the sign rule follows GnuCash `taxtxf.scm`: income exports positive and expenses/deductions negative.
  - _Proposal change sets._ The agent's `propose_*` tools stage a change set; nothing is written to the book until the user commits accepted items. Commit is atomic and fails as stale if the book changed since staging; committed sets can be undone, also with stale detection (`src/core/change-sets.ts`).
- **Business actions (added 2026-12-12, goal `business-ux-ai-invoicing`).** The Business module's assistant supplies the business read tools and the `prepare_*` tools, which join the same catalog as `moduleTools` (`createBusinessToolCatalog`, `src/core/business/agent-business-tools.ts`, appended in `src/core/agent-tools.ts`; the module wiring is in `src/modules/business/`); the `prepare_*` tools write nothing until the user confirms. Business actions do not use change sets: a `prepare_*` call returns a prepared action that the Ask page shows as an inline Confirm/Cancel card (`src/modules/business/BusinessActionCard.tsx`), and it runs only on Confirm. The action state is claim-first, persisted in `chat_tool_calls.action_status` (`pending`, `confirmed`, `cancelled`, `failed`; migration `0021_business_ux_ai.sql`): a click claims the row only while it is `pending`, and the outcome is recorded once afterwards (`src/core/repositories/chat.ts`). History sent to the model is trimmed to a budget of 0.75 x `num_ctx`, keeping the last exchange (`HISTORY_BUDGET_FRACTION`, `KEEP_EXCHANGE_FRACTION`, `src/core/agent-loop.ts`).
- **Statement search (added 2026-12-31, goal `statement-library`).** Stored statement text is chunked per page and embedded with a local Ollama embed model through `/api/embed` (`src-tauri/src/llm_ollama.rs`: loopback only, remote hosts refused, 120 s timeout). Embeddings are kept in the book as base64 TEXT in `statement_chunks` (migration 0050, `src-tauri/migrations/0050_statement_library.sql`) and ranked by brute-force cosine similarity in the core (`rankChunks`, `src/core/statement-library.ts`); there is no vector index. Ask gets a read-only `search_statements` module tool only when an embed model is set (`src/core/agent-statement-tools.ts`); the Ask page (`src/pages/ChatPage.tsx`) offers the tool only when `resolveEmbedModel` finds an embed model, so a statement is never searched, and nothing is embedded, without one (storing a statement without importing does not review its lines); since 0.58.0 the search first narrows the chunks with an FTS5 keyword index (`statement_chunks_fts`, migration `0051_stable_058.sql`; `ftsQueryFor`, up to 300 candidates) and falls back to ranking every chunk when fewer than 50 match; passages are capped at 800 characters, marked as untrusted DATA, and cited as `[statement:<id>#p<page>]`.
- **Modules (built in, no runtime plug-ins).** Business is a built-in module registered through `src/modules/` (see `src/modules/README.md`); modules are compiled into the app. Third-party code is not loaded at runtime, because any code in the main webview can run any SQL on the book and there is no outside demand yet. Funds would need a generic dimension on splits in the core; that is deferred, not shipped.

## 8. Book encryption at rest (implemented)

_(Added 2026-12-22, goal `book-encryption-at-rest`, research brief `_memory/research/app-security-at-rest.md`. Records what shipped in 0.37.0; research Phases 2–3 are not implemented.)_

- **Engine.** rusqlite is built with `bundled-sqlcipher-vendored-openssl` (SQLCipher 4.x, vendored OpenSSL), so every book file can be plain SQLite or SQLCipher. An encrypted book is keyed with a raw random 256-bit data key (no SQLCipher passphrase KDF); after `PRAGMA key` the connection sets `cipher_compatibility = 4`, `cipher_memory_security = ON`, `temp_store = MEMORY` and `secure_delete = ON`, then probes `sqlite_master` (`src-tauri/src/book_crypto/sqlcipher.rs`). GnuCash files and plain books still open unkeyed.
- **Envelope key header.** The data key is wrapped with XChaCha20-Poly1305 in a JSON header `<book>.keys` (`fin-app.db.keys`) with a passphrase slot (Argon2id, calibrated from m = 64 MiB, t = 3, p = 4 up to 256 MiB, parameters stored per slot) and a recovery slot (128-bit Crockford Base32 recovery key, 7 groups of 4 with a checksum, HKDF-SHA256). Copies live next to the book, in the app-data folder (`key-headers/<bookId>.keys`) and next to every backup (`src-tauri/src/book_crypto/keys.rs`). A passphrase change re-wraps the key; the data key is never rotated.
- **Device keychain.** "Remember on this computer" and the convenience recovery copy store the 32-byte data key in the OS password store (`book-dek:<bookId>`, `book-recovery:<bookId>`, `src-tauri/src/book_crypto/device.rs`). No Windows Hello or Touch ID binding yet.
- **Migration.** Turning encryption on is wizard-only. The book is backed up, checkpointed, exported with `sqlcipher_export` (keeping `user_version`) into `<book>.enc.tmp`, verified (row counts, table hashes, `integrity_check`, `cipher_integrity_check`), then the header is written and the encrypted file is renamed over the book under one hold of the book lock; a plaintext copy `<book>.plaintext-premigration` is kept. A crash at any step leaves either the plaintext or the verified encrypted book (`src-tauri/src/book_crypto/lifecycle.rs`, `migration_fault_tests.rs`).
- **Shared books.** The header travels with the shared copy and is published on every header change. The gate runs without a key (hash-only classification; an encrypted working copy with a non-empty `-wal` is never Clean; keyless conflict copies copy the file, `-wal` and header); deferred checks run at the first keyed open. `fin-app.db.lastwrite.json` gains `encrypted` and `minAppVersion`, and a newer `minAppVersion` is refused before any lock or copy for every intent (`shared_sync.rs`, `shared_book.rs`).
- **Lock.** Idle lock (default 15 minutes, 0 = never, max 60), lock on sleep (wall-clock jump) and on OS screen lock (Windows session notifications, macOS distributed notifications, Linux logind/ScreenSaver D-Bus signals) fire only while a key is held. Locking checkpoints, writes back a dirty shared book, closes the connection and wipes the key; after a failed lock-time write-back the book stays Unsaved and the share lock is kept (`session.rs`, `os_events.rs`).
- **Not implemented (follow-ups).** Re-encrypting old plaintext backups, the statements archive and the plaintext-premigration copy; full-disk-encryption status; Hello/Touch ID key binding; code signing; passkeys; data-key rotation.
