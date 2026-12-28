// Drive the real fin-app window over WebDriver (tauri-driver -> WebKitWebDriver) and save the
// site screenshots (and, when asked, the 1024 px layout checks). Started by capture.sh, which owns the display, the isolated HOME/XDG
// dirs, the demo book and every process; this file only talks HTTP to tauri-driver.
//
// Usage: node capture.mjs <tauri-driver url> <app binary> <output dir> [evidence dir]
// With an evidence dir it also measures the Metals page at 1024 px and writes checks.json there.
// No npm dependencies: Node's built-in fetch speaks the W3C WebDriver protocol.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [driverUrl, appBinary, outDir, evidenceDir] = process.argv.slice(2);
if (!driverUrl || !appBinary || !outDir) {
  console.error(
    "usage: node capture.mjs <tauri-driver url> <app binary> <output dir> [evidence dir]",
  );
  process.exit(2);
}
const WIDTH = 1600;
const HEIGHT = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Page-side test: the element is rendered and not inside a hidden (mounted) page. */
const VISIBLE = `const shown = (el) => !!el && el.offsetParent !== null;`;

async function wd(method, path, body, timeoutMs = 90_000) {
  const response = await fetch(driverUrl + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    // A wedged webview must fail the run, not hang it.
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json).slice(0, 400)}`);
  return json.value;
}

let session = null;
const s = (path) => `/session/${session}${path}`;
/** Run a script in the page; the body is a function body that may `return` a JSON value. */
const js = (script, ...args) => wd("POST", s("/execute/sync"), { script, args });

async function waitFor(label, script, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await js(script);
      if (last) return last;
    } catch (error) {
      last = String(error);
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
}

// Page-side helpers, shipped as strings (they run inside the app's webview).
const HELPERS = `
  const text = (el) => (el.textContent || "").replace(/\\s+/g, " ").trim();
  const button = (label, root = document) =>
    [...root.querySelectorAll("button")].filter((b) => text(b) === label || b.getAttribute("aria-label") === label);
`;

async function sidebar(label) {
  await js(
    `const b = document.querySelector('nav[aria-label="Main"] button[aria-label="' + arguments[0] + '"]');
     if (!b) throw new Error("no sidebar button " + arguments[0]); b.click(); return true;`,
    label,
  );
}

/** Click the last visible button with this label (tabs keep earlier pages mounted but hidden). */
async function clickButton(label) {
  const ok = await js(
    `${HELPERS}
     const all = button(arguments[0]).filter((b) => b.offsetParent !== null && !b.disabled);
     if (all.length === 0) return false;
     all[all.length - 1].click(); return true;`,
    label,
  );
  if (!ok) throw new Error(`no enabled button "${label}"`);
}

/** Click the visible tab (role="tab") with this label. */
async function clickTab(label) {
  const ok = await js(
    `${HELPERS}
     const tab = [...document.querySelectorAll('[role="tab"]')]
       .find((t) => t.offsetParent !== null && text(t) === arguments[0]);
     if (!tab) return false;
     tab.click(); return true;`,
    label,
  );
  if (!ok) throw new Error(`no visible tab "${label}"`);
}

/** Type into the field that matches a CSS selector (WebDriver keys, so React sees input events). */
async function typeInto(css, text) {
  const found = await wd("POST", s("/element"), { using: "css selector", value: css });
  const id = Object.values(found)[0];
  await wd("POST", s(`/element/${id}/value`), { text });
}

/** The window size we last asked for (the X fallback crops to it). */
let windowSize = { width: WIDTH, height: HEIGHT };

/**
 * WebKitGTK can stop answering WebDriver screenshot requests partway through a run. After one
 * short retry, read the pixels of the private Xvfb display instead (the window sits at 0,0).
 */
async function takeScreenshot() {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return Buffer.from(await wd("GET", s("/screenshot"), undefined, 15_000), "base64");
    } catch {
      await sleep(500);
    }
  }
  if (!process.env.DISPLAY)
    throw new Error("WebDriver screenshot timed out and DISPLAY is not set");
  console.log("WebDriver screenshot timed out; reading the Xvfb display instead");
  const { width, height } = windowSize;
  return execFileSync(
    "import",
    ["-window", "root", "-crop", `${width}x${height}+0+0`, "+repage", "png:-"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
}

/**
 * The sidebar list scrolls above its footer (correct app behaviour), so with every group open the
 * window cut the last item in half. Before a site screenshot, fold the groups that do not hold the
 * active page, last first, until the whole list fits, and scroll it to the top.
 */
async function fitSidebar() {
  const foldOne = `const nav = document.querySelector('nav[aria-label="Main"] .sidebar__nav');
     if (!nav) return false;
     if (nav.scrollHeight <= nav.clientHeight + 1) return false;
     const toggles = [...nav.querySelectorAll('.nav-group__toggle[aria-expanded="true"]')]
       .filter((t) => !t.closest(".nav-group").querySelector("[data-active]"));
     const last = toggles[toggles.length - 1];
     if (!last) return false;
     last.click(); return true;`;
  for (let i = 0; i < 12; i += 1) {
    if (!(await js(foldOne))) break;
    await sleep(100);
  }
  await js(
    `const nav = document.querySelector('nav[aria-label="Main"] .sidebar__nav'); if (nav) nav.scrollTop = 0; return true;`,
  );
  const fits = await js(
    `const nav = document.querySelector('nav[aria-label="Main"] .sidebar__nav');
     return !nav || nav.scrollHeight <= nav.clientHeight + 1;`,
  );
  if (!fits) throw new Error("the sidebar list still overflows after folding groups");
}

async function shot(name, dir = outDir) {
  console.log(`capturing ${name}...`);
  // Settle: no spinner or loading text, fonts loaded, two animation frames, then a pause for
  // chart animations to finish.
  await waitFor(
    `${name} to settle`,
    `return document.fonts.status === "loaded" &&
       !document.querySelector('[role="progressbar"], .spinner, [aria-busy="true"]');`,
    15_000,
  ).catch(() => {});
  if (dir === outDir) await fitSidebar();
  await sleep(1200);
  const png = await takeScreenshot();
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (dir === outDir && width < 1200) throw new Error(`${name}.png is only ${width}px wide`);
  writeFileSync(join(dir, `${name}.png`), png);
  console.log(`captured ${name}.png ${width}x${height}`);
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  // tauri-driver may need a moment to listen.
  for (let attempt = 0; ; attempt += 1) {
    try {
      const value = await wd("POST", "/session", {
        capabilities: { alwaysMatch: { "tauri:options": { application: appBinary } } },
      });
      session = value.sessionId;
      break;
    } catch (error) {
      if (attempt >= 40) throw error;
      await sleep(500);
    }
  }
  await wd("POST", s("/window/rect"), { x: 0, y: 0, width: WIDTH, height: HEIGHT });
  await waitFor(
    "the app shell",
    `return !!document.querySelector('nav[aria-label="Main"]');`,
    60_000,
  );
  const theme = await js(`return document.documentElement.getAttribute("data-theme");`);
  if (theme !== "light") throw new Error(`expected the light theme, got ${theme}`);

  // Accounts: the account tree, with the checking account selected.
  await sidebar("Accounts");
  await waitFor(
    "the account tree",
    `return [...document.querySelectorAll('tr[role="row"]')].some((r) => r.textContent.includes("Sample Bank Checking"));`,
  );
  await js(`[...document.querySelectorAll('tr[role="row"]')]
    .find((r) => r.textContent.includes("Sample Bank Checking")).click(); return true;`);
  await shot("accounts");

  // Register: open the checking register and expand the latest loan payment (a split).
  await clickButton("Open");
  // The register opens on the current month; show every date so the sample rows are visible.
  await waitFor(
    "the Show all dates button",
    `return [...document.querySelectorAll("button")].some((b) => b.offsetParent !== null && !b.disabled && b.textContent.trim() === "Show all dates");`,
  );
  await clickButton("Show all dates");
  await waitFor(
    "the register",
    `return [...document.querySelectorAll("tr.register-row")].some((r) => r.offsetParent !== null && r.textContent.includes("Auto loan payment"));`,
  );
  await js(`const rows = [...document.querySelectorAll("tr.register-row")]
      .filter((r) => r.offsetParent !== null && r.textContent.includes("Auto loan payment"));
    const row = rows[rows.length - 1]; row.scrollIntoView({ block: "center" }); row.click(); return true;`);
  await clickButton("Split");
  await waitFor("the split editor", `return document.body.innerText.includes("Imbalance");`);
  await js(`document.activeElement && document.activeElement.blur(); return true;`);
  // The Check # column, with a seeded check number in view.
  await waitFor(
    "the Check # column with numbers",
    `${VISIBLE}
     const grid = [...document.querySelectorAll(".register-grid--check")].find(shown);
     if (!grid || !grid.textContent.includes("Check #")) return false;
     return [...grid.querySelectorAll("tr.register-row td")].some(
       (td) => shown(td) && /^10[4-9][0-9]$/.test(td.textContent.trim()));`,
  );
  await shot("register");
  await clickButton("Cancel");

  // Reconcile: resume the in-progress statement for the checking account.
  await clickButton("Reconcile");
  await waitFor(
    "the reconcile page",
    `return document.body.innerText.includes("Transactions to clear") && document.body.innerText.includes("Difference");`,
  );
  await shot("reconcile");

  // Search: every transaction for one invented payee, newest first.
  await sidebar("Search");
  await waitFor(
    "the search box",
    `${VISIBLE} return shown(document.querySelector('input[name="transaction-search"]'));`,
  );
  await typeInto('input[name="transaction-search"]', "Fresh Market");
  await waitFor(
    "search results",
    `${VISIBLE}
     const grid = document.querySelector('[aria-label="Search results"]');
     return shown(grid) && grid.innerText.includes("Fresh Market");`,
  );
  await shot("search");

  // Reports, Import (the one Import page with the statement history), Invoices.
  await sidebar("Reports");
  await waitFor(
    "the report chart",
    `return document.body.innerText.includes("Where the money goes") && !!document.querySelector("canvas, svg path");`,
  );
  await shot("reports");

  await sidebar("Import");
  await waitFor(
    "the Import page with its history",
    `return document.body.innerText.includes("Choose file") && document.body.innerText.includes("example-visa-");`,
  );
  await shot("import");

  await sidebar("Invoices");
  await waitFor(
    "the invoice list",
    `return document.body.innerText.includes("Acme Co") && document.body.innerText.includes("Overdue");`,
  );
  await shot("invoices");

  // Business Reports: the Profit & loss tab (the default) with its monthly chart.
  await sidebar("Business Reports");
  await waitFor(
    "the profit and loss chart",
    `${VISIBLE}
     const table = [...document.querySelectorAll('[aria-label="Expenses by category"]')].find(shown);
     const chart = [...document.querySelectorAll("canvas")].find(shown);
     return !!table && table.textContent.includes("Software Subscriptions") && !!chart;`,
  );
  await shot("business-reports");

  // Manage Entities: Categories grouped by purpose, one business category's transactions open.
  await sidebar("Manage Entities");
  await clickTab("Categories");
  await waitFor(
    "the category groups",
    `${VISIBLE}
     const list = [...document.querySelectorAll('section.entity-list')].find(shown);
     return !!list && list.textContent.includes("Sample Studio LLC") &&
       list.textContent.includes("Personal") && list.textContent.includes("Needs review");`,
  );
  await js(
    `${HELPERS}
     const row = [...document.querySelectorAll('[role="option"].entity-row')].find(
       (r) => r.offsetParent !== null && text(r.querySelector(".entity-row__name")) === arguments[0]);
     if (!row) throw new Error("no category row " + arguments[0]);
     row.click(); return true;`,
    "Software Subscriptions",
  );
  await waitFor(
    "the category's transactions",
    `${VISIBLE}
     const table = [...document.querySelectorAll('[aria-label="Transactions for Software Subscriptions"]')].find(shown);
     return !!table && table.textContent.includes("Cloudnine Demo Software");`,
  );
  // Fold Personal so the Needs review group shows too, then scroll the list to the groups.
  await js(
    `${HELPERS}
     const list = [...document.querySelectorAll("section.entity-list")].find((l) => l.offsetParent !== null);
     const toggle = [...list.querySelectorAll(".entity-list__group-toggle")]
       .find((b) => text(b).toLowerCase().startsWith("personal"));
     if (!toggle) throw new Error("no Personal group toggle");
     if (toggle.getAttribute("aria-expanded") !== "false") toggle.click();
     return true;`,
  );
  await waitFor(
    "the Needs review group",
    `${VISIBLE}
     const list = [...document.querySelectorAll("section.entity-list")].find(shown);
     return [...list.querySelectorAll(".entity-row__name")].some(
       (n) => shown(n) && n.textContent.trim() === "Household Supplies");`,
  );
  await js(
    `const list = [...document.querySelectorAll("section.entity-list")].find((l) => l.offsetParent !== null);
     for (const el of [list, ...list.querySelectorAll("*")]) {
       if (el.scrollHeight > el.clientHeight + 4 && getComputedStyle(el).overflowY !== "visible") {
         el.scrollTop = el.scrollHeight;
       }
     }
     return true;`,
  );
  await shot("manage-entities");

  // Portfolio: the Current prices strip, holdings with prices on two dates, Closed brokerages.
  await sidebar("Portfolio");
  await waitFor(
    "the portfolio with current prices",
    `${VISIBLE}
     const page = [...document.querySelectorAll("section.page")].find(shown);
     return !!page && page.innerText.includes("Current prices") && page.innerText.includes("Example Corp") &&
       page.innerText.includes("Closed brokerages");`,
  );
  await shot("portfolio");

  // Metals: spot prices, totals by metal and place, the lots of each product.
  await sidebar("Metals");
  await waitFor(
    "the metals page",
    `${VISIBLE}
     const page = [...document.querySelectorAll("section.page")].find(shown);
     return !!page && page.innerText.includes("Sample Gold Coin 1 oz") && page.innerText.includes("Sample Home Safe");`,
  );
  await shot("metals");

  // Retirement: the Roth IRA with its contribution and limit progress.
  await sidebar("Retirement");
  await waitFor(
    "the retirement page",
    `${VISIBLE}
     const page = [...document.querySelectorAll("section.page")].find(shown);
     return !!page && page.innerText.includes("Sample Roth IRA") && page.innerText.includes("Value (incl. cash)");`,
  );
  await shot("retirement");

  // Data brokers: the Replies page lists the stored replies. The isolated app has no Outlook
  // connection, so the mailbox check is skipped and Check replies is not pressed.
  await sidebar("Replies");
  await waitFor(
    "the Replies page with its stored replies",
    `${VISIBLE}
     const page = [...document.querySelectorAll("section.page")].find(shown);
     return !!page && page.innerText.includes("Please confirm your request") &&
       page.innerText.includes("Open confirmation link") &&
       page.innerText.includes("No Outlook account is connected");`,
  );
  await js(`document.activeElement && document.activeElement.blur(); return true;`);
  await shot("data-brokers");

  // Data brokers, Sightings: stored listings (Seen, Gone, Back). The isolated app has no Tavily
  // key, so the page shows its no-key notice and Search now is disabled; nothing is searched.
  await sidebar("Sightings");
  await waitFor(
    "the Sightings page with its stored listings",
    `${VISIBLE}
     const page = [...document.querySelectorAll("section.page")].find(shown);
     return !!page && page.innerText.includes("Sightings") &&
       page.innerText.includes("No Tavily key is stored") &&
       page.innerText.includes("Seen") && page.innerText.includes("Gone") &&
       page.innerText.includes("Back");`,
  );
  await js(`document.activeElement && document.activeElement.blur(); return true;`);
  await shot("data-brokers-sightings");

  // Ask: open the saved chat (stored messages; nothing is sent to a model).
  await sidebar("Ask");
  await waitFor(
    "the saved chat in the list",
    `${VISIBLE}
     return [...document.querySelectorAll(".chat-conversation-open")].some(
       (b) => shown(b) && b.textContent.includes("Groceries last month"));`,
  );
  await js(`const b = [...document.querySelectorAll(".chat-conversation-open")]
      .find((x) => x.offsetParent !== null && x.textContent.includes("Groceries last month"));
    b.click(); return true;`);
  await waitFor(
    "the saved answer",
    `${VISIBLE}
     const page = [...document.querySelectorAll(".chat-page")].find(shown);
     return !!page && page.innerText.includes("How much did I spend on groceries") &&
       page.innerText.includes("Fresh Market on the Example Visa card");`,
  );
  // The loopback stub (ollama-stub.mjs) offers one demo model: wait for the ready badge and no
  // setup notice. Only metadata is read; no question is sent.
  await waitFor(
    "Ask ready with the demo model",
    `${VISIBLE}
     const page = [...document.querySelectorAll(".chat-page")].find(shown);
     if (!page) return false;
     const badge = [...page.querySelectorAll(".chat-badge")].find(shown);
     return !!badge && badge.textContent.includes("demo-model") &&
       !page.innerText.includes("needs a local Ollama model");`,
  );
  await js(`document.activeElement && document.activeElement.blur(); return true;`);
  // WebKitGTK can stop answering screenshot requests on this page while it animates.
  await js(`const st = document.createElement("style");
    st.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }";
    document.head.appendChild(st); return true;`);
  await shot("ask");

  // Dashboard: Bills to pay (the unpaid water bill) and Recurring bills (the power bill paid at a
  // different amount than usual).
  await sidebar("Dashboard");
  await waitFor(
    "the Dashboard with Bills to pay and Recurring bills",
    `${VISIBLE}
     const page = [...document.querySelectorAll("section.page")].find(shown);
     return !!page && page.innerText.includes("Bills to pay") && page.innerText.includes("Lakeside Water Co") &&
       page.innerText.includes("Recurring bills in") && page.innerText.includes("usually about");`,
  );
  await js(`document.activeElement && document.activeElement.blur(); return true;`);
  await shot("dashboard");

  // Bills Grid: the current year with the recurring Due/Overdue marker and paid months.
  await sidebar("Bills Grid");
  await waitFor(
    "the Bills Grid",
    `${VISIBLE}
     const grid = [...document.querySelectorAll('table.bills-grid-table')].find((g) => g.getClientRects().length > 0);
     return !!grid;`,
  );
  // The page starts filtered to open bills; clear the status chips so paid months show too.
  await js(`for (const c of document.querySelectorAll(".bills-status-chip")) {
      if (c.offsetParent !== null && c.getAttribute("aria-pressed") === "true") c.click();
    }
    return true;`);
  await waitFor(
    "the Bills Grid with recurring bills",
    `${VISIBLE}
     const grid = [...document.querySelectorAll('table.bills-grid-table')].find((g) => g.getClientRects().length > 0);
     return !!grid && grid.textContent.includes("City Power & Light") && grid.textContent.includes("Lakeside Water Co");`,
  );
  await js(`document.activeElement && document.activeElement.blur(); return true;`);
  // Start the frame at the Bills to pay panel (so the page title is not cut in half), then make
  // sure the unpaid recurring bill's row (the Due marker) is fully inside the frame.
  const framed = await js(`const card = [...document.querySelectorAll(".bills-to-pay")]
      .find((e) => e.offsetParent !== null);
    const row = [...document.querySelectorAll("table.bills-grid-table tbody tr")]
      .find((r) => r.textContent.includes("Lakeside Water Co"));
    if (card) {
      card.scrollIntoView({ block: "start" });
      let p = card.parentElement;
      while (p && p.scrollHeight <= p.clientHeight) p = p.parentElement;
      if (p) p.scrollTop -= 12;
    }
    if (row && row.getBoundingClientRect().bottom > window.innerHeight - 16) {
      row.scrollIntoView({ block: "center" });
    }
    return !!row && row.getBoundingClientRect().bottom <= window.innerHeight - 16;`);
  if (!framed) throw new Error("the Lakeside Water Co row does not fit in the Bills Grid frame");
  await sleep(300);
  await shot("bills-grid");

  if (evidenceDir) await verifyLayout();

  await wd("DELETE", s("")).catch(() => {});
  session = null;
}

/** Page-script measurements for this goal's checks (not published): 1024 px layout, dark theme. */
async function verifyLayout() {
  mkdirSync(evidenceDir, { recursive: true });
  const checks = {};
  const measure = (css) =>
    js(
      `const el = [...document.querySelectorAll(arguments[0])].find((e) => e.offsetParent !== null);
       return el ? { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth } : null;`,
      css,
    );
  await wd("POST", s("/window/rect"), { x: 0, y: 0, width: 1024, height: 768 });
  windowSize = { width: 1024, height: 768 };
  await sleep(800);
  checks.windowInner = await js(`return [window.innerWidth, window.innerHeight];`);
  await sidebar("Metals");
  await waitFor(
    "the metals page at 1024 px",
    `return [...document.querySelectorAll("section.page")].some((p) => p.offsetParent !== null && p.innerText.includes("Sample Gold Coin 1 oz"));`,
  );
  await sleep(500);
  checks.metalsPageContent = await measure(".content.shell-panel");
  await shot("metals-1024", evidenceDir);
  await clickButton("Edit product Sample Gold Coin 1 oz");
  await waitFor(
    "the Edit product dialog",
    `return !!document.querySelector(".metals-form") && [...document.querySelectorAll(".metals-form")].some((e) => e.offsetParent !== null);`,
  );
  await sleep(500);
  checks.metalsForm = await measure(".metals-form");
  checks.contentWithDialog = await measure(".content.shell-panel");
  await shot("metals-edit-product-1024", evidenceDir);
  await clickButton("Cancel").catch(() => {});

  await sidebar("Portfolio");
  await waitFor(
    "the portfolio at 1024 px",
    `return [...document.querySelectorAll("section.page")].some((p) => p.offsetParent !== null && p.innerText.includes("Closed brokerages"));`,
  );
  await js(`const d = [...document.querySelectorAll("details.investments-closed")].find((e) => e.offsetParent !== null);
    if (d) d.open = true; return true;`);
  checks.closedBrokerages = await js(
    `const d = [...document.querySelectorAll("details.investments-closed")].find((e) => e.offsetParent !== null);
     return d ? { text: d.innerText.replace(/\\s+/g, " ").trim(), reopenButtons: d.querySelectorAll("button").length } : null;`,
  );
  await shot("portfolio-closed-1024", evidenceDir);

  await sidebar("Retirement");
  await waitFor(
    "the retirement page at 1024 px",
    `return [...document.querySelectorAll("section.page")].some((p) => p.offsetParent !== null && p.innerText.includes("Value (incl. cash)"));`,
  );
  checks.retirementHasValueInclCash = true;
  await shot("retirement-1024", evidenceDir);

  // Dark theme: the app reads data-theme on <html>; compare a card/table border in both themes.
  const borderOf = () =>
    js(
      `const el = [...document.querySelectorAll(".investments-table, .card")].find((e) => e.offsetParent !== null);
       if (!el) return null;
       const cs = getComputedStyle(el);
       return { tag: el.className, border: cs.borderTopColor, borderWidth: cs.borderTopWidth, background: cs.backgroundColor };`,
    );
  checks.lightBorder = await borderOf();
  await js(`document.documentElement.setAttribute("data-theme", "dark"); return true;`);
  await sleep(500);
  checks.darkBorder = await borderOf();
  await shot("retirement-dark-1024", evidenceDir);
  await js(`document.documentElement.setAttribute("data-theme", "light"); return true;`);

  // Accounts: Reconcile is only disabled in a read-only book, which this unlocked demo book is not.
  await sidebar("Accounts");
  checks.accountsReconcileDisabled = await js(
    `return [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && b.textContent.trim() === "Reconcile").map((b) => b.disabled);`,
  );
  writeFileSync(join(evidenceDir, "checks.json"), JSON.stringify(checks, null, 2));
  console.log(`checks: ${JSON.stringify(checks)}`);
}

main().catch(async (error) => {
  console.error(`capture failed: ${error instanceof Error ? error.message : String(error)}`);
  if (session !== null) {
    try {
      const png = Buffer.from(await wd("GET", s("/screenshot")), "base64");
      writeFileSync(join(outDir, "failure.png"), png);
      console.error(`state at failure saved to ${join(outDir, "failure.png")}`);
    } catch {
      // ignore
    }
    await wd("DELETE", s("")).catch(() => {});
  }
  process.exit(1);
});
