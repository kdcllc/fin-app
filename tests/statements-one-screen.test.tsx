// @vitest-environment jsdom
// The one-screen statement import: a PDF shows its transactions as soon as it is read, an account
// turns the same table into the editable import list, and nothing read is silently dropped.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  parsePdfText,
  savePdfLayout,
  type LedgerAccount,
  type LlmChatRequest,
  type LlmChatResult,
  type LlmProvider,
  type PdfPort,
  type PdfTextDocument,
  type PdfTextRun,
  type Repositories,
} from "../src/core";
import { StatementsPage, type LlmConfig } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

const PDF_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/statements/pdf");
function loadRuns(name: string): PdfTextDocument {
  return JSON.parse(readFileSync(resolve(PDF_DIR, `${name}.runs.json`), "utf8")) as PdfTextDocument;
}

// ---------------------------------------------------------------------------
// Synthetic Footnote document (single amount column, a footnote below the closed table)

function wrun(text: string, x: number, y: number, width: number): PdfTextRun {
  return { text, x, y, width, height: 10, font_size: 10 };
}

const FOOTNOTE = "$2,750.00+ minimum monthly deposits waive the fee for the whole cycle";

function footnoteDoc(
  tail: PdfTextRun[] = [wrun("•", 52, 320, 6), wrun(FOOTNOTE, 70, 320, 414)],
  rowBalance = "2,915.65",
  sha = "ab",
): PdfTextDocument {
  return {
    page_count: 1,
    has_text_layer: true,
    sha256: sha.repeat(32),
    pages: [
      {
        index: 0,
        width: 595,
        height: 842,
        runs: [
          wrun("Example Checking Statement", 52, 56, 156),
          wrun("April 8, 2025 through May 7, 2025", 52, 90, 198),
          wrun("DATE", 52, 180, 24),
          wrun("DESCRIPTION", 112, 180, 66),
          wrun("AMOUNT", 364, 180, 36),
          wrun("BALANCE", 458, 180, 42),
          wrun("Beginning Balance", 112, 208, 102),
          wrun("$1,640.25", 446, 208, 54),
          wrun("04/17", 52, 236, 30),
          wrun("Branch Cash Deposit", 112, 236, 114),
          wrun("1,275.40", 352, 236, 48),
          wrun(rowBalance, 452, 236, 48),
          wrun("Ending Balance", 112, 264, 84),
          wrun("$2,915.65", 446, 264, 54),
          ...tail,
        ],
      },
    ],
  };
}

const HEADERLESS: PdfTextDocument = {
  page_count: 1,
  has_text_layer: true,
  sha256: "cd".repeat(32),
  pages: [
    {
      index: 0,
      width: 612,
      height: 792,
      runs: [
        wrun("First Example Bank", 40, 40, 100),
        wrun("Statement Period 01/01/2024 - 01/31/2024", 40, 80, 240),
        wrun("Beginning Balance", 120, 120, 100),
        wrun("1,000.00", 400, 120, 50),
        wrun("01/05/2024", 40, 160, 60),
        wrun("COFFEE SHOP", 120, 160, 70),
        wrun("-4.50", 400, 160, 30),
        wrun("Ending Balance", 120, 220, 90),
        wrun("995.50", 400, 220, 40),
      ],
    },
  ],
};

const SCAN = loadRuns("bank-columns-scan");

const DOCS: Record<string, PdfTextDocument> = {};

// ---------------------------------------------------------------------------
// Fakes

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolveFn: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolveFn = r;
  });
  return { promise, resolve: resolveFn };
}

interface FakePort extends PdfPort {
  extractCalls: string[];
  gate: Deferred<void> | null;
}
function fakePort(): FakePort {
  const port: FakePort = {
    extractCalls: [],
    gate: null,
    async extractText(path) {
      port.extractCalls.push(path);
      if (port.gate !== null) await port.gate.promise;
      const doc = DOCS[path];
      if (doc === undefined) throw new Error(`no fixture for ${path}`);
      return doc;
    },
    async renderPage() {
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
    async ocrPage() {
      throw new Error("no OCR in these tests");
    },
    async ocrStatus() {
      return { installed: false, dir: "/models", models: [] };
    },
  };
  return port;
}

type Reply = string | Error | "hang";
interface ScriptedProvider extends LlmProvider {
  requests: LlmChatRequest[];
  cancelled: string[];
}
function scripted(replies: Reply[]): ScriptedProvider {
  const requests: LlmChatRequest[] = [];
  const cancelled: string[] = [];
  let release: ((r: LlmChatResult) => void) | null = null;
  return {
    requests,
    cancelled,
    async chat(req: LlmChatRequest): Promise<LlmChatResult> {
      requests.push(req);
      const next = replies[requests.length - 1];
      if (next === undefined) throw new Error("script exhausted");
      if (next instanceof Error) throw next;
      if (next === "hang") {
        return new Promise<LlmChatResult>((r) => {
          release = r;
        });
      }
      return { message: { role: "assistant", content: next }, cancelled: false };
    },
    async cancel(id: string) {
      cancelled.push(id);
      release?.({ message: { role: "assistant", content: "" }, cancelled: true });
    },
  } as ScriptedProvider;
}

function visionReply(o: {
  start?: string | null;
  end?: string | null;
  opening?: string;
  closing?: string;
  lines?: { date: string; description: string; amount: string }[];
}): string {
  return JSON.stringify({
    period_start: o.start === undefined ? "2025-04-08" : o.start,
    period_end: o.end === undefined ? "2025-05-07" : o.end,
    opening_balance: o.opening ?? "1,640.25",
    closing_balance: o.closing ?? "2,915.65",
    statement_kind: "bank",
    lines: o.lines ?? [
      { date: "2025-04-17", description: "Branch Cash Deposit", amount: "1,275.40" },
    ],
  });
}

const vis = (provider: LlmProvider): LlmConfig => ({
  provider,
  model: "vis",
  capabilities: ["vision"],
});

// ---------------------------------------------------------------------------
// Harness

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;
let nextPath: string | null;

async function root(role: "root_asset") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

function renderPage(port: PdfPort, llm: LlmConfig | null, repos: Repositories = t.repos) {
  return render(
    <StatementsPage
      repos={repos}
      pickStatementPath={async () => nextPath}
      pdfPort={port}
      llm={llm}
    />,
  );
}

type User = ReturnType<typeof userEvent.setup>;

async function choose(user: User, path: string) {
  nextPath = path;
  const first = screen.queryByRole("button", { name: "Choose statement file…" });
  await user.click(first ?? screen.getByRole("button", { name: "Change file…" }));
}

async function accountSelect(): Promise<HTMLSelectElement> {
  return (await screen.findByLabelText("Import into")) as HTMLSelectElement;
}

function importButton(label: RegExp | string): HTMLButtonElement {
  return screen.getByRole("button", { name: label }) as HTMLButtonElement;
}

function readAgainButtons(): HTMLButtonElement[] {
  return screen.queryAllByRole("button", { name: "Read again" }) as HTMLButtonElement[];
}

const TICK = "I checked these lines against my statement";
const ATTENTION = "These lines may be missed transactions";

/** Rows listed under the page's unread-text sections (attention block plus Other text). */
function unreadItems(): string[] {
  return Array.from(document.querySelectorAll(".statements-unread li")).map(
    (li) => li.textContent ?? "",
  );
}

async function splitsOf(accountId: number) {
  return t.db.select<{ amount_cents: number }>(
    "SELECT amount_cents FROM splits WHERE account_id = ? ORDER BY id",
    [accountId],
  );
}

beforeEach(async () => {
  t = openTestDb();
  nextPath = null;
  for (const k of Object.keys(DOCS)) delete DOCS[k];
  DOCS["/fx/footnote.pdf"] = footnoteDoc();
  DOCS["/fx/scan.pdf"] = SCAN;
  DOCS["/fx/headerless.pdf"] = HEADERLESS;
  DOCS["/fx/bad-total.pdf"] = loadRuns("bank-columns-bad-total");
  const parent = (await root("root_asset")).id;
  checking = await t.repos.ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: parent,
  });
  savings = await t.repos.ledger.insertAccount({
    name: "Savings Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: parent,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

// ---------------------------------------------------------------------------

describe("one-screen PDF import (R2)", () => {
  it("shows the Footnote transaction at once, keeps the footnote closed, then imports 127540 cents", async () => {
    const user = userEvent.setup();
    const provider = scripted([]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/footnote.pdf");

    // no account chosen yet: headline, preview table, hint
    expect(await screen.findByText("1 transaction · Balances match")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    const preview = within(screen.getByRole("table", { name: "Statement lines" }));
    expect(preview.getByText("Branch Cash Deposit")).toBeTruthy();
    expect(preview.getByText("$1,275.40")).toBeTruthy();
    expect(screen.getByText("Choose an account to pick categories and import.")).toBeTruthy();
    expect((await accountSelect()).value).toBe("");
    // no warning of any kind, and the model was never called
    expect(screen.queryByText("Check these before importing")).toBeNull();
    expect(screen.queryByText(ATTENTION)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(provider.requests).toHaveLength(0);
    // the footnote sits inside the closed "Other text in this file (N)"
    const summary = screen.getByText(/^Other text in this file \(\d+\)$/);
    const other = summary.closest("details") as HTMLDetailsElement;
    expect(other.open).toBe(false);
    expect(within(other).getByText(/minimum monthly deposits/)).toBeTruthy();
    const count = /\((\d+)\)/.exec(summary.textContent ?? "");
    expect(Number(count?.[1])).toBe(other.querySelectorAll("li").length);

    // an account turns the table into the editable import list
    await userEvent.setup().selectOptions(await accountSelect(), "Checking Q");
    const payee = (await screen.findByLabelText("Payee for line 1")) as HTMLInputElement;
    expect(payee.value).toBe("Branch Cash Deposit");
    expect(screen.queryByText("Choose an account to pick categories and import.")).toBeNull();
    const button = importButton("Import 1 transaction");
    expect(button.disabled).toBe(false);
    expect(screen.queryByLabelText(TICK)).toBeNull();

    await user.click(button);
    await screen.findByText(/^Imported 1, linked 0/);
    expect(await splitsOf(checking.id)).toEqual([{ amount_cents: 127540 }]);
    expect(provider.requests).toHaveLength(0);
    // after the commit the table and the file section are replaced by the choose card
    expect(screen.getByRole("button", { name: "Choose statement file…" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Statement lines" })).toBeNull();
  });
});

describe("while a read is pending (R3)", () => {
  it("shows no failure text and no transactions, then the transactions when the read ends", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    port.gate = deferred<void>();
    renderPage(port, null);
    await choose(user, "/fx/footnote.pdf");
    await waitFor(() => expect(port.extractCalls).toEqual(["/fx/footnote.pdf"]));

    expect(screen.getByRole("status").textContent).toMatch(/\S/);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/could not|couldn't|failed|No statement could be read/i)).toBeNull();
    expect(screen.queryByRole("table", { name: "Statement lines" })).toBeNull();
    expect(screen.queryByLabelText("Import into")).toBeNull();
    expect(screen.queryByText(/transactions? ·/)).toBeNull();

    port.gate.resolve();
    expect(await screen.findByText("1 transaction · Balances match")).toBeTruthy();
    expect(screen.getByRole("table", { name: "Statement lines" })).toBeTruthy();
  });
});

describe("balance and check gating (R6)", () => {
  it("needs the tick when the balances do not match", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply({ closing: "4,000.00" })]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/scan.pdf");
    expect(await screen.findByText("1 transaction · Balances don't match")).toBeTruthy();

    await user.selectOptions(await accountSelect(), "Checking Q");
    const button = await screen.findByRole("button", { name: "Import 1 transaction" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const tick = screen.getByLabelText(TICK) as HTMLInputElement;
    // the tick sits directly above the button
    expect(tick.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(tick);
    expect((button as HTMLButtonElement).disabled).toBe(false);
    await user.click(button);
    await screen.findByText(/^Imported 1, linked 0/);
    const rows = await t.db.select<{ checks_json: string }>(
      "SELECT checks_json FROM statement_imports",
      [],
    );
    expect(rows[0].checks_json).toContain('"confirmed_by_user":true');
  });

  it("shows a failed period check outside Details, with no tick, when the balances match", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply({ start: null, end: null })]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/scan.pdf");

    const headline = await screen.findByText(/1 transaction · Balances match/);
    expect(headline.textContent).not.toContain("✓");
    const warnings = (await screen.findByText("Check these before importing")).closest(
      ".statements-overview__warnings",
    ) as HTMLElement;
    expect(warnings.closest("details")).toBeNull();
    expect(within(warnings).getByText(/^Statement period: /)).toBeTruthy();

    await user.selectOptions(await accountSelect(), "Checking Q");
    const button = await screen.findByRole("button", { name: "Import 1 transaction" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByLabelText(TICK)).toBeNull();
  });

  it("shows a failed running-balance check outside Details, with no tick, when the balances match", async () => {
    const user = userEvent.setup();
    DOCS["/fx/running.pdf"] = footnoteDoc([], "5,000.00", "ef");
    renderPage(fakePort(), null);
    await choose(user, "/fx/running.pdf");

    const headline = await screen.findByText(/1 transaction · Balances match/);
    expect(headline.textContent).not.toContain("✓");
    const warnings = (await screen.findByText("Check these before importing")).closest(
      ".statements-overview__warnings",
    ) as HTMLElement;
    expect(warnings.closest("details")).toBeNull();
    expect(within(warnings).getByText(/^Running balance: /)).toBeTruthy();

    await user.selectOptions(await accountSelect(), "Checking Q");
    const button = await screen.findByRole("button", { name: "Import 1 transaction" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByLabelText(TICK)).toBeNull();
  });
});

describe("unread lines are never dropped (R7)", () => {
  it("shows a possible missed line in the warning block and keeps every unread row, before and after choosing an account", async () => {
    const user = userEvent.setup();
    DOCS["/fx/missed.pdf"] = footnoteDoc(
      [
        wrun("•", 52, 320, 6),
        wrun(FOOTNOTE, 70, 320, 414),
        wrun("04/18 Branch Cash Deposit 1,275.40 4,191.05", 52, 348, 448),
        wrun("04/19", 52, 376, 30),
        wrun("Zero fee", 112, 376, 48),
        wrun("0.00", 352, 376, 24),
        wrun("2,915.65", 452, 376, 48),
      ],
      "2,915.65",
      "12",
    );
    renderPage(fakePort(), null);
    await choose(user, "/fx/missed.pdf");

    const block = (await screen.findByText(ATTENTION)).closest("section") as HTMLElement;
    // the failed coverage check is shown by this block, not repeated as a warning
    expect(screen.queryByText("Check these before importing")).toBeNull();
    expect(within(block).getByText(/04\/18 Branch Cash Deposit 1,275.40 4,191.05/)).toBeTruthy();
    const summary = screen.getByText(/^Other text in this file \(\d+\)$/);
    const other = summary.closest("details") as HTMLDetailsElement;
    expect(within(other).getByText(/minimum monthly deposits/)).toBeTruthy();
    // the missed line is not hidden in the closed block
    expect(within(other).queryByText(/4,191.05/)).toBeNull();
    const attentionRows = block.querySelectorAll("li").length;
    const otherRows = other.querySelectorAll("li").length;
    expect(attentionRows).toBeGreaterThanOrEqual(1);
    expect(Number(/\((\d+)\)/.exec(summary.textContent ?? "")?.[1])).toBe(otherRows);
    const before = unreadItems();
    expect(before).toHaveLength(parsePdfText(DOCS["/fx/missed.pdf"], {}).unparsed.length);
    expect(before).toHaveLength(attentionRows + otherRows);
    // the zero-amount line is still an ordinary line of the statement before planning
    expect(before.some((x) => x.includes("Zero fee"))).toBe(false);

    await user.selectOptions(await accountSelect(), "Checking Q");
    await screen.findByRole("button", { name: /^Import \d+ transactions?$/ });
    await waitFor(() => expect(screen.queryByLabelText("Payee for line 1")).not.toBeNull());
    // planning moved the zero-amount line to the plan's unread rows: all earlier rows remain
    const after = unreadItems();
    expect(after.some((x) => x.includes("Zero fee"))).toBe(true);
    expect(after).toHaveLength(before.length + 1);
    for (const row of before) expect(after).toContain(row);
    expect(screen.getByText(ATTENTION)).toBeTruthy();
    const totalAfter =
      (screen.getByText(ATTENTION).closest("section") as HTMLElement).querySelectorAll("li")
        .length +
      (
        screen.getByText(/^Other text in this file/).closest("details") as HTMLElement
      ).querySelectorAll("li").length;
    expect(totalAfter).toBe(after.length);
  });
});

describe("read failures (R9)", () => {
  it("a model failure with a kept text result is a warning, not an error", async () => {
    const user = userEvent.setup();
    const provider = scripted([new Error("model offline")]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/bad-total.pdf");

    const warning = await screen.findByText(
      /^The AI model could not read this PDF, so the text in the file was used\. /,
    );
    expect(warning.textContent).toContain("model offline");
    expect(warning.closest("[role='status']")).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    // the text result is still on screen
    expect(screen.getByRole("table", { name: "Statement lines" })).toBeTruthy();
    expect(provider.requests).toHaveLength(1);
  });

  it("a failed Read again after a vision read keeps the editable plan and the edited payee", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply({}), new Error("second read broke")]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/scan.pdf");
    await screen.findByText("1 transaction · Balances match");
    await user.selectOptions(await accountSelect(), "Checking Q");
    const payee = (await screen.findByLabelText("Payee for line 1")) as HTMLInputElement;
    await user.clear(payee);
    await user.type(payee, "Edited payee");

    await user.click(readAgainButtons()[0]);
    const warning = await screen.findByText(
      /^Reading again did not work, so the earlier result was kept\. /,
    );
    expect(warning.textContent).toContain("second read broke");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(provider.requests).toHaveLength(2);
    // still the editable plan with the edit, and Import still works
    expect((screen.getByLabelText("Payee for line 1") as HTMLInputElement).value).toBe(
      "Edited payee",
    );
    expect((await accountSelect()).value).toBe(String(checking.id));
    await user.click(importButton("Import 1 transaction"));
    await screen.findByText(/^Imported 1, linked 0/);
    const payees = await t.db.select<{ name: string }>("SELECT name FROM payees", []);
    expect(payees.map((p) => p.name)).toContain("Edited payee");
  });

  it("cancelling Read again keeps the earlier result and hides the attention block while reading", async () => {
    const user = userEvent.setup();
    const first = visionReply({
      lines: [
        { date: "2025-04-17", description: "Branch Cash Deposit", amount: "1,275.40" },
        { date: "not a date", description: "SMUDGED", amount: "1.00" },
      ],
    });
    const provider = scripted([first, "hang"]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/scan.pdf");
    expect(await screen.findByText(ATTENTION)).toBeTruthy();
    expect(screen.getByText(/SMUDGED/)).toBeTruthy();

    await user.click(readAgainButtons()[0]);
    await waitFor(() => expect(provider.requests).toHaveLength(2));
    // while reading again: no attention block, no table, no Details
    expect(screen.queryByText(ATTENTION)).toBeNull();
    expect(screen.queryByText(/SMUDGED/)).toBeNull();
    expect(screen.queryByRole("table", { name: "Statement lines" })).toBeNull();

    await user.click(await screen.findByRole("button", { name: "Cancel reading statement" }));
    expect(
      await screen.findByText("Reading was cancelled. The earlier result was kept."),
    ).toBeTruthy();
    expect(provider.cancelled).toContain(provider.requests[1].requestId);
    expect(screen.queryByRole("alert")).toBeNull();
    // the earlier result and its attention block are back
    expect(screen.getByText(ATTENTION)).toBeTruthy();
    expect(screen.getByText(/SMUDGED/)).toBeTruthy();
    expect(screen.getByRole("table", { name: "Statement lines" })).toBeTruthy();
  });

  it("cancelling a first read with no result shows 'Reading was cancelled.' and Read again", async () => {
    const user = userEvent.setup();
    const provider = scripted(["hang"]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/scan.pdf");
    await waitFor(() => expect(provider.requests).toHaveLength(1));
    await user.click(await screen.findByRole("button", { name: "Cancel reading statement" }));

    expect(await screen.findByText("Reading was cancelled.")).toBeTruthy();
    expect(screen.queryByText(/earlier result was kept/)).toBeNull();
    expect(readAgainButtons().length).toBeGreaterThan(0);
    expect(screen.queryByRole("table", { name: "Statement lines" })).toBeNull();
  });

  it("a blocked read shows one error and two Read again buttons, one inside the closed Details", async () => {
    const user = userEvent.setup();
    const provider = scripted(["not json"]);
    renderPage(fakePort(), vis(provider));
    await choose(user, "/fx/headerless.pdf");

    expect(await screen.findByText("The model did not return valid JSON.")).toBeTruthy();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    const buttons = readAgainButtons();
    expect(buttons).toHaveLength(2);
    const inside = buttons.filter((b) => b.closest("details") !== null);
    expect(inside).toHaveLength(1);
    expect((inside[0].closest("details") as HTMLDetailsElement).open).toBe(false);
    expect(screen.queryByRole("table", { name: "Statement lines" })).toBeNull();
  });

  it("a blocked scan without a model or OCR shows the reason as the single error", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(), null);
    await choose(user, "/fx/scan.pdf");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("This PDF has no text layer (it looks scanned).");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("planning that throws keeps the preview and shows one error", async () => {
    const user = userEvent.setup();
    const statements = Object.assign(Object.create(t.repos.statements), {
      listLineRecords: async () => {
        throw new Error("plan broke");
      },
    });
    renderPage(fakePort(), null, { ...t.repos, statements } as Repositories);
    await choose(user, "/fx/footnote.pdf");
    await screen.findByText("1 transaction · Balances match");
    await user.selectOptions(await accountSelect(), "Checking Q");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("plan broke");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    // the read-only preview and the unread text stay
    expect(screen.getByRole("table", { name: "Statement lines" })).toBeTruthy();
    expect(screen.queryByLabelText("Payee for line 1")).toBeNull();
    expect(screen.getByText(/^Other text in this file/)).toBeTruthy();
    expect((importButton(/^Import/) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a suggested account never replaces a chosen one", async () => {
    const user = userEvent.setup();
    const parsed = parsePdfText(DOCS["/fx/footnote.pdf"], {});
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") throw new Error("expected the fixture to parse");
    await savePdfLayout(t.repos, {
      fingerprint: parsed.fingerprint,
      account_id: savings.id,
      name: "saved",
      layout: parsed.layout,
      source: "heuristic",
    });
    renderPage(fakePort(), null);
    await choose(user, "/fx/footnote.pdf");
    // with no account chosen, the saved layout's account is suggested
    await waitFor(async () => expect((await accountSelect()).value).toBe(String(savings.id)));

    // the user's own choice wins over the suggestion when the file is read again
    await user.selectOptions(await accountSelect(), "Checking Q");
    await user.click(readAgainButtons()[0]);
    await screen.findByText("1 transaction · Balances match");
    await waitFor(() => expect(readAgainButtons().length).toBeGreaterThan(0));
    expect((await accountSelect()).value).toBe(String(checking.id));
  });
});

describe("a late account suggestion (task 04 R12)", () => {
  /** Saves a layout for the footnote document that points to Savings, and holds the suggestion. */
  async function holdSuggestion() {
    const parsed = parsePdfText(DOCS["/fx/footnote.pdf"], {});
    expect(parsed.status).toBe("ok");
    if (parsed.status !== "ok") throw new Error("expected the fixture to parse");
    await savePdfLayout(t.repos, {
      fingerprint: parsed.fingerprint,
      account_id: savings.id,
      name: "saved",
      layout: parsed.layout,
      source: "heuristic",
    });
    const gate = deferred<void>();
    const asked: number[] = [];
    const ledger = Object.assign(Object.create(t.repos.ledger), {
      getAccount: async (id: number) => {
        if (id === savings.id) {
          asked.push(id);
          await gate.promise;
        }
        return t.repos.ledger.getAccount(id);
      },
    });
    return { gate, asked, repos: { ...t.repos, ledger } as Repositories };
  }

  async function flush() {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  it("is dropped when the user chose an account while it was pending", async () => {
    const user = userEvent.setup();
    const { gate, asked, repos } = await holdSuggestion();
    renderPage(fakePort(), null, repos);
    await choose(user, "/fx/footnote.pdf");
    await screen.findByText("1 transaction · Balances match");
    await waitFor(() => expect(asked).toEqual([savings.id]));

    await user.selectOptions(await accountSelect(), "Checking Q");
    await act(async () => gate.resolve());
    await flush();
    expect((await accountSelect()).value).toBe(String(checking.id));
  });

  it("is dropped when another file was opened while it was pending", async () => {
    const user = userEvent.setup();
    const { gate, asked, repos } = await holdSuggestion();
    DOCS["/fx/other.pdf"] = loadRuns("bank-columns");
    renderPage(fakePort(), null, repos);
    await choose(user, "/fx/footnote.pdf");
    await screen.findByText("1 transaction · Balances match");
    await waitFor(() => expect(asked).toEqual([savings.id]));

    await choose(user, "/fx/other.pdf");
    await screen.findByText("14 transactions · Balances match");
    await act(async () => gate.resolve());
    await flush();
    expect((await accountSelect()).value).toBe("");
  });
});
