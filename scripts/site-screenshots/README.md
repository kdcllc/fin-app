# Site screenshots

Regenerates the six screenshots the website shows (`site/screenshots/*.png`) from the real
fin-app desktop app, running on a **fictitious demo book** that the script builds from
scratch. It never opens a real book.

## Regenerate

From the repository root, on Linux:

```sh
npm ci                                   # once
scripts/site-screenshots/capture.sh
```

That overwrites `accounts.png`, `register.png`, `reconcile.png`, `reports.png`,
`statements.png` and `invoices.png` in `site/screenshots/` (1600×1000, light theme). It takes
well under a minute once the debug app is built; the first run builds it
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
   (split loan payments and grocery runs); one finished and one in-progress reconciliation of
   the checking account; a CSV card statement imported through the statement-import pipeline;
   and the business "Sample Studio LLC" with four customers (Acme Co, Globex Example Inc,
   Initech Demo Ltd, Umbrella Sample Corp) and invoices that are paid, partly paid, overdue,
   open, void and draft. Every name is made up; dates are relative to the day you run it;
   money is integer cents.
4. **Capture** (`capture.mjs`) — `tauri-driver` + `WebKitWebDriver` drive the real app window
   at 1600×1000: Accounts, the checking Register with a split transaction expanded, Reconcile
   (the in-progress statement), Reports, Statements (import history) and Invoices.
5. **Publish** — only when all six captures succeed are they copied to `site/screenshots/`.

On exit the script stops only the process groups it started (Xvfb, the app, tauri-driver and
its WebKitWebDriver) and deletes the temp dir unless `--keep` was given. If a capture fails it
leaves the existing screenshots alone and saves the page it got stuck on as `failure.png`
(rerun with `--keep` to see it).
