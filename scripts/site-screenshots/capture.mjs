// Drive the real fin-app window over WebDriver (tauri-driver -> WebKitWebDriver) and save the
// ten site screenshots. Started by capture.sh, which owns the display, the isolated HOME/XDG
// dirs, the demo book and every process; this file only talks HTTP to tauri-driver.
//
// Usage: node capture.mjs <tauri-driver url> <app binary> <output dir>
// No npm dependencies: Node's built-in fetch speaks the W3C WebDriver protocol.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [driverUrl, appBinary, outDir] = process.argv.slice(2);
if (!driverUrl || !appBinary || !outDir) {
  console.error("usage: node capture.mjs <tauri-driver url> <app binary> <output dir>");
  process.exit(2);
}
const WIDTH = 1600;
const HEIGHT = 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Page-side test: the element is rendered and not inside a hidden (mounted) page. */
const VISIBLE = `const shown = (el) => !!el && el.offsetParent !== null;`;

async function wd(method, path, body) {
  const response = await fetch(driverUrl + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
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

async function shot(name) {
  // Settle: no spinner or loading text, fonts loaded, two animation frames, then a pause for
  // chart animations to finish.
  await waitFor(
    `${name} to settle`,
    `return document.fonts.status === "loaded" &&
       !document.querySelector('[role="progressbar"], .spinner, [aria-busy="true"]');`,
    15_000,
  ).catch(() => {});
  await sleep(1200);
  const png = Buffer.from(await wd("GET", s("/screenshot")), "base64");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width < 1200) throw new Error(`${name}.png is only ${width}px wide`);
  writeFileSync(join(outDir, `${name}.png`), png);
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
  await shot("ask");

  await wd("DELETE", s("")).catch(() => {});
  session = null;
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
