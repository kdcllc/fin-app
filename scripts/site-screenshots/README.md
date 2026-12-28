# Site screenshots

Regenerates the seventeen screenshots the website shows (`site/screenshots/*.png`) from the real
fin-app desktop app, running on a **fictitious demo book** that the script builds from
scratch. It never opens a real book.

## Regenerate

From the repository root, on Linux:

```sh
npm ci                                   # once
scripts/site-screenshots/capture.sh
```

That overwrites these seventeen files in `site/screenshots/` (1600×1000, light theme), in the order
they are captured:

| File                         | What it shows                                                                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts.png`               | Accounts: the account tree and balances, Sample Bank Checking selected.                                                                                                                |
| `register.png`               | The checking Register with the Check # column (numbered checks) and a split auto-loan payment open in the split editor.                                                                |
| `reconcile.png`              | Reconcile: the in-progress checking statement, most lines ticked, two still open.                                                                                                      |
| `search.png`                 | Search: every transaction for the payee Fresh Market across the book, newest first.                                                                                                    |
| `reports.png`                | Reports: "Where the money goes" for the calendar year, with its chart.                                                                                                                 |
| `import.png`                 | Import: the one Import page with Choose file and the statement import history (the Example Visa CSV statement) below it.                                                               |
| `invoices.png`               | Invoices: Sample Studio LLC's invoices, paid, partly paid, overdue, open, void and draft.                                                                                              |
| `business-reports.png`       | Business Reports, Profit & loss (cash basis): income and expense bars by month, income by source, expenses by category.                                                                |
| `manage-entities.png`        | Manage Entities, Categories: grouped by purpose (Sample Studio LLC, Personal folded, Needs review), with the transactions of Software Subscriptions in the details pane.               |
| `data-brokers.png`           | Data brokers, Replies: stored replies sorted for the family (done, confirmation link, needs more information, needs review); no Outlook is connected and Check replies is not pressed. |
| `data-brokers-sightings.png` | Data brokers, Sightings: stored listings for the family labelled Seen, Gone and Back, under the no-key notice; Search now is not pressed and nothing is sent.                          |
| `ask.png`                    | Ask: one saved chat about last month's groceries, opened from the chat list, ready with the stub's demo model. No question is sent.                                                    |
| `portfolio.png`              | Portfolio: the Current prices strip (stored prices on two dates, live prices off), Sample Brokerage with two holdings, and a closed brokerage.                                         |
| `metals.png`                 | Metals: spot prices, totals by metal and place, and the lots of a gold coin and a silver bar in Sample Home Safe.                                                                      |
| `retirement.png`             | Retirement: Sample Roth IRA with one contribution, its limit progress and Value (incl. cash).                                                                                          |
| `dashboard.png`              | Dashboard: Bills to pay (the unpaid water bill) and Recurring bills with the power bill shown as "Paid $X · usually about $Y".                                                         |
| `bills-grid.png`             | Bills Grid for the current year: recurring bills with the Due/Overdue marker and paid months.                                                                                          |

It takes well under a minute once the debug app is built; the first run builds it
(`npx tauri build --debug --no-bundle`, several minutes).

Options:

| Option          | Effect                                                                                                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--book <path>` | Where to create the demo book. Relative paths are taken inside the run's temp dir. A path that resolves outside the temp dir this run created (for example a real book) is refused with exit code 2, untouched. |
| `--rebuild`     | Rebuild the debug app first (default: build only when `src-tauri/target/debug/fin-app` is missing). Use it after changing the app.                                                                              |
| `--keep`        | Keep the temp dir (book, settings, logs, raw captures) and print its path.                                                                                                                                      |

## Prerequisites

- The [Linux prerequisites](../../README.md) for building fin-app (Rust, Node, WebKitGTK).
- `Xvfb` (`apt install xvfb`) — a private virtual display; no desktop session is needed.
- `WebKitWebDriver` (`apt install webkit2gtk-driver`).
- `tauri-driver` (`cargo install tauri-driver --locked`; found on `PATH` or in `~/.cargo/bin`).
- `setsid` (util-linux) and `realpath` (coreutils) — present on standard distros.

No npm or Cargo dependency is added: the seed step is bundled with the `esbuild` that `vite`
already installs and runs on the repo's `better-sqlite3`; the capture step uses Node's built-in
`fetch` to speak WebDriver.

## What it does

`capture.sh` makes one fresh temp dir (`mktemp -d`, `fin-app-site-shots.*`) and keeps
everything in it:

1. **Isolation** — a private Xvfb display, `HOME` and `XDG_*` dirs inside the temp dir, and an
   app `settings.json` whose `bookPath` is the temp book (backups off, light theme). Outbound
   HTTP(S) from the app goes to a dead proxy, so the update check cannot reach the network.
2. **The app creates the book** — the debug app is launched once; it creates the book and
   applies its own migrations. The script waits for `PRAGMA user_version` to reach the latest
   migration, then stops the app.
3. **Seed** (`seed.ts`) — through the public core API (`src/core`), over a file-backed
   better-sqlite3 adapter: Sample Bank checking and savings, an Example Visa card, a Demo Auto
   Loan, income and expense accounts with opening balances; about three months of transactions
   (split loan payments and grocery runs), with check numbers (1041 onwards) on the coworking,
   rent, utility and insurance payments from checking; one finished and one in-progress
   reconciliation of the checking account; a CSV card statement imported through the
   statement-import pipeline; the business "Sample Studio LLC" (single-member LLC, Schedule C)
   with four expense categories set to it with their Schedule C lines (Coworking Space,
   Software Subscriptions, Studio Supplies, Client Travel) and monthly spending on them, the
   household categories set to Personal, and Household Supplies (fed by the imported
   statement) left in Needs review; four customers (Acme Co, Globex Example Inc, Initech Demo
   Ltd, Umbrella Sample Corp) and invoices that are paid, partly paid, overdue, open, void and
   draft, every payment linked to a deposit in checking; one brokerage with two securities and prices on two dates, a closed brokerage, two metal products with spot prices, a Roth IRA with a contribution, and a Data brokers household (two invented members, four sent letters to catalog brokers and four stored replies), and one saved Ask chat (a question and an answer whose figures come from the
   imported statement). Every name is made up; dates are relative to the day you run it;
   money is integer cents.
4. **Ollama stub** (`ollama-stub.mjs`) — a Node built-ins server bound to a free `127.0.0.1` port (the isolated app settings point Ask at it, so a real Ollama on 11434 is never used)
   that answers only the metadata calls Ask's readiness check makes (`/api/version`,
   `/api/tags`, `/api/show`, `/api/ps`) with one fictitious tool-capable model,
   `demo-model:latest`. `/api/chat`, `/api/generate` and every other path get 404, so it never
   produces an answer. The stub is stopped with the other process groups.
5. **Capture** (`capture.mjs`) — `tauri-driver` + `WebKitWebDriver` drive the real app window
   at 1600×1000 and takes the seventeen screenshots in the table above. The sidebar list scrolls above its footer, so before each screenshot the script folds the nav groups that do not hold the open page (last first) until the whole list fits, then scrolls it to the top; this is a capture-only fix, the app layout is unchanged. Each step waits for content
   from its own page (pages left open in tabs stay mounted but hidden, so it checks that the
   element is visible). Ask only opens the saved chat and waits for the ready badge with the
   demo model; nothing is typed or sent.
6. **Publish** — only when all seventeen captures succeed are they copied to `site/screenshots/`.

On exit the script stops only the process groups it started (Xvfb, the Ollama stub, the app,
tauri-driver and its WebKitWebDriver) and deletes the temp dir unless `--keep` was given. If a capture fails it
leaves the existing screenshots alone and saves the page it got stuck on as `failure.png`
(rerun with `--keep` to see it).

## Layout checks (optional)

`SITE_SHOTS_EVIDENCE=<dir> scripts/site-screenshots/capture.sh` also resizes the window to 1024×768
after the captures, measures `.content.shell-panel` and `.metals-form` (scrollWidth against
clientWidth) on Metals and in the Edit product dialog, opens Closed brokerages on Portfolio, checks
Retirement's "Value (incl. cash)" and a dark-theme colour, and writes `checks.json` plus those
screenshots to `<dir>` (never to `site/screenshots/`).

If WebKitGTK stops answering a WebDriver screenshot request (it sometimes does partway through a
run), `capture.mjs` reads the pixels of the private Xvfb display with ImageMagick's `import`
instead.
