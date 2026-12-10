// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  LedgerAccount,
  LlmChatRequest,
  LlmChatResult,
  LlmProvider,
  PdfLayout,
  PdfPort,
  PdfTextDocument,
  PdfTextRun,
} from "../src/core";
import { StatementsPage, type LlmConfig } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

const parseSpy = vi.hoisted(() => vi.fn());
vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  parseSpy.mockImplementation(actual.parseStatementFile);
  return { ...actual, parseStatementFile: parseSpy };
});

const PDF_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/statements/pdf");

interface Expected {
  opening_cents: number;
  closing_cents: number;
  period_start: string;
  period_end: string;
  lines: { date: string; amount_cents: number; payee: string }[];
}

function loadRuns(name: string): PdfTextDocument {
  return JSON.parse(readFileSync(resolve(PDF_DIR, `${name}.runs.json`), "utf8")) as PdfTextDocument;
}
function loadExpected(name: string): Expected {
  return JSON.parse(readFileSync(resolve(PDF_DIR, `${name}.expected.json`), "utf8")) as Expected;
}

function run(text: string, x: number, y: number): PdfTextRun {
  return { text, x, y, width: text.length * 6, height: 10, font_size: 10 };
}

/** A statement with no header row: the heuristic finds no table, the AI layout below fits it. */
const HEADERLESS: PdfTextDocument = {
  page_count: 1,
  pages: [
    {
      index: 0,
      width: 612,
      height: 792,
      runs: [
        run("First Example Bank", 40, 40),
        run("Statement Period 01/01/2024 - 01/31/2024", 40, 80),
        run("Beginning Balance", 120, 120),
        run("1,000.00", 400, 120),
        run("01/05/2024", 40, 160),
        run("COFFEE SHOP", 120, 160),
        run("-4.50", 400, 160),
        run("01/10/2024", 40, 180),
        run("PAYROLL", 120, 180),
        run("2,000.00", 400, 180),
        run("Ending Balance", 120, 220),
        run("2,995.50", 400, 220),
      ],
    },
  ],
  has_text_layer: true,
  sha256: "cd".repeat(32),
};

const GOOD_LAYOUT: PdfLayout = {
  columns: {
    date: [30, 100],
    description: [110, 300],
    amount: [380, 470],
    debit: null,
    credit: null,
    balance: null,
  },
  date_format: "MM/DD/YYYY",
  year_hint: "period_end",
  sign: "bank",
  opening_labels: ["Beginning Balance"],
  closing_labels: ["Ending Balance"],
  period_labels: ["Statement Period"],
  skip_patterns: [],
};

const DOCS: Record<string, PdfTextDocument> = {
  "/fx/bank-columns.pdf": loadRuns("bank-columns"),
  "/fx/bank-columns-bad-total.pdf": loadRuns("bank-columns-bad-total"),
  "/fx/bank-columns-scan.pdf": loadRuns("bank-columns-scan"),
  "/fx/headerless.pdf": HEADERLESS,
};
/** What OCR "recovers" for a scan: the text twin's runs. */
const OCR_PAGES = loadRuns("bank-columns").pages;

interface FakePort extends PdfPort {
  extractCalls: string[];
  ocrCalls: number[];
  rendered: number[];
}

function fakePort(ocrInstalled: boolean): FakePort {
  const port: FakePort = {
    extractCalls: [],
    ocrCalls: [],
    rendered: [],
    async extractText(path) {
      port.extractCalls.push(path);
      const doc = DOCS[path];
      if (doc === undefined) throw new Error(`no fixture for ${path}`);
      return doc;
    },
    async renderPage(_path, pageIndex) {
      port.rendered.push(pageIndex);
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
    async ocrPage(_path, pageIndex) {
      port.ocrCalls.push(pageIndex);
      return OCR_PAGES[pageIndex];
    },
    async ocrStatus() {
      return { installed: ocrInstalled, dir: "/models", models: [] };
    },
  };
  return port;
}

type Reply = string | Error | "hang";

interface ScriptedProvider extends LlmProvider {
  requests: LlmChatRequest[];
  cancelled: string[];
}

function scripted(replies: Reply[], withCancel = true): ScriptedProvider {
  const requests: LlmChatRequest[] = [];
  const cancelled: string[] = [];
  let release: ((r: LlmChatResult) => void) | null = null;
  const provider = {
    requests,
    cancelled,
    async chat(req: LlmChatRequest): Promise<LlmChatResult> {
      requests.push(req);
      const next = replies[requests.length - 1];
      if (next === undefined) throw new Error("script exhausted");
      if (next instanceof Error) throw next;
      if (next === "hang") {
        return new Promise<LlmChatResult>((resolveChat) => {
          release = resolveChat;
        });
      }
      return { message: { role: "assistant", content: next }, cancelled: false };
    },
    async cancel(id: string) {
      cancelled.push(id);
      release?.({ message: { role: "assistant", content: "" }, cancelled: true });
    },
  } as ScriptedProvider;
  if (!withCancel) (provider as unknown as { cancel?: unknown }).cancel = undefined;
  return provider;
}

function visionReply(name: string): string {
  const e = loadExpected(name);
  const money = (c: number) =>
    `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
  return JSON.stringify({
    period_start: e.period_start,
    period_end: e.period_end,
    opening_balance: money(e.opening_cents),
    closing_balance: money(e.closing_cents),
    statement_kind: "bank",
    lines: e.lines.map((l) => ({
      date: l.date,
      description: l.payee,
      amount: money(l.amount_cents),
    })),
  });
}

let t: TestDb;
let checking: LedgerAccount;
let nextPath: string | null;

async function sys(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

function renderPage(port: PdfPort, llm: LlmConfig | null) {
  return render(
    <StatementsPage
      repos={t.repos}
      pickStatementPath={async () => nextPath}
      pdfPort={port}
      llm={llm}
    />,
  );
}

async function choose(user: ReturnType<typeof userEvent.setup>, path: string) {
  nextPath = path;
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

async function findAccountSelect(): Promise<HTMLSelectElement> {
  return (await screen.findByLabelText("Account")) as HTMLSelectElement;
}

function buttonNames(): string[] {
  return screen.getAllByRole("button").map((b) => b.textContent ?? "");
}

async function importAll(user: ReturnType<typeof userEvent.setup>, count: number) {
  await user.selectOptions(await findAccountSelect(), "Checking Q");
  await user.click(screen.getByRole("button", { name: "Review" }));
  await user.click(await screen.findByRole("button", { name: `Import ${count} lines` }));
  await screen.findByText(new RegExp(`^Imported ${count}, linked 0`));
}

async function ledgerCount(accountId: number): Promise<number> {
  const rows = await t.db.select<{ n: number }>(
    "SELECT COUNT(*) AS n FROM splits WHERE account_id = ?",
    [accountId],
  );
  return rows[0].n;
}

async function layoutCount(): Promise<number> {
  const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM pdf_layouts", []);
  return rows[0].n;
}

beforeEach(async () => {
  parseSpy.mockClear();
  t = openTestDb();
  nextPath = null;
  checking = await t.repos.ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

describe("StatementsPage PDF path", () => {
  it("imports a gated PDF end to end and shows PDF / Text in the history", async () => {
    const user = userEvent.setup();
    const port = fakePort(false);
    renderPage(port, null);
    await choose(user, "/fx/bank-columns.pdf");

    await screen.findByText("Extraction:");
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
    const checks = within(screen.getByLabelText("Balance checks")).getAllByRole("listitem");
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((li) => li.textContent?.includes("✓"))).toBe(true);
    expect(screen.getByText("2025-03-01 – 2025-03-31")).toBeTruthy();
    expect(screen.getByText("$1,234.56")).toBeTruthy();
    expect(screen.getByText("$5,757.35")).toBeTruthy();
    expect(screen.getByText("14")).toBeTruthy();
    // gate passed: no retry actions and the PDF never goes through parseStatementFile
    expect(buttonNames()).not.toContain("Try OCR");
    expect(parseSpy).not.toHaveBeenCalled();

    await importAll(user, 14);
    expect(await ledgerCount(checking.id)).toBe(14);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByText("PDF (Text)")).toBeTruthy();
    expect(history.getByText("bank-columns.pdf")).toBeTruthy();
    // the heuristic layout is only saved when the user opts in
    expect(await layoutCount()).toBe(0);
    const imports = await t.db.select<{ format: string; content_hash: string }>(
      "SELECT format, content_hash FROM statement_imports",
      [],
    );
    expect(imports).toEqual([{ format: "pdf", content_hash: DOCS["/fx/bank-columns.pdf"].sha256 }]);
  });

  it("saves a heuristic layout only when opted in and then pre-selects the account", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(false), null);
    await choose(user, "/fx/bank-columns.pdf");
    const box = (await screen.findByLabelText(
      "Save this layout for future statements",
    )) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.click(box);
    await importAll(user, 14);
    expect(await layoutCount()).toBe(1);

    await choose(user, "/fx/bank-columns.pdf");
    await waitFor(async () => expect((await findAccountSelect()).value).toBe(String(checking.id)));
  });

  it("blocks a gate-failed PDF: ✗ check, unparsed rows, retry actions and no Review", async () => {
    const user = userEvent.setup();
    const provider = scripted([]);
    renderPage(fakePort(false), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/bank-columns-bad-total.pdf");

    const list = await screen.findByLabelText("Balance checks");
    const items = within(list).getAllByRole("listitem");
    expect(
      items.some(
        (li) => li.textContent?.includes("✗") && /Balance equation/.test(li.textContent ?? ""),
      ),
    ).toBe(true);
    expect(screen.getByText("Try OCR")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Try OCR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("Download OCR models in Settings → AI assistant")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Learn layout with AI" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try vision model" })).toBeTruthy();

    const review = screen.getByRole("button", { name: "Review" }) as HTMLButtonElement;
    expect(review.disabled).toBe(true);
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    expect(review.disabled).toBe(true);
    expect(screen.queryByRole("table", { name: "Statement lines" })).toBeNull();
    expect(screen.queryByLabelText("Save this layout for future statements")).toBeNull();
  });

  it("lists unreadable rows of a gate-failed PDF instead of dropping them", async () => {
    const user = userEvent.setup();
    const doc = structuredClone(DOCS["/fx/bank-columns-bad-total.pdf"]);
    // a dated row whose amount cell is unreadable
    doc.pages[0].runs.push(
      run("03/30", 50, 600),
      run("MYSTERY ROW", 110, 600),
      run("N/A", 374, 600),
    );
    DOCS["/fx/unreadable.pdf"] = doc;
    try {
      renderPage(fakePort(false), null);
      await choose(user, "/fx/unreadable.pdf");
      await screen.findByLabelText("Balance checks");
      const table = within(screen.getByRole("table", { name: "Lines that could not be read" }));
      expect(table.getAllByText("Not read").length).toBeGreaterThan(0);
      expect(table.getByText(/MYSTERY ROW/)).toBeTruthy();
      expect((screen.getByRole("button", { name: "Review" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
    } finally {
      delete DOCS["/fx/unreadable.pdf"];
    }
  });

  it("shows the no-text message for a scan; OCR is disabled without models and retries when installed", async () => {
    const user = userEvent.setup();
    const noModels = fakePort(false);
    const first = renderPage(noModels, null);
    await choose(user, "/fx/bank-columns-scan.pdf");
    expect(
      await screen.findByText("This PDF has no text layer (it is probably a scan)."),
    ).toBeTruthy();
    expect((screen.getByRole("button", { name: "Try OCR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByRole("button", { name: "Learn layout with AI" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try vision model" })).toBeNull();
    expect(noModels.ocrCalls).toEqual([]);
    first.unmount();

    const port = fakePort(true);
    renderPage(port, null);
    await choose(user, "/fx/bank-columns-scan.pdf");
    const ocr = (await screen.findByRole("button", { name: "Try OCR" })) as HTMLButtonElement;
    expect(ocr.disabled).toBe(false);
    expect(screen.queryByText("Download OCR models in Settings → AI assistant")).toBeNull();
    await user.click(ocr);
    await waitFor(() =>
      expect(screen.getByText("OCR", { selector: ".statements-flag" })).toBeTruthy(),
    );
    expect(port.ocrCalls).toEqual([0]);
    expect(screen.queryByText("This PDF has no text layer (it is probably a scan).")).toBeNull();
    await importAll(user, 14);
    expect(await ledgerCount(checking.id)).toBe(14);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByText("PDF (OCR)")).toBeTruthy();
  });

  it("learns a layout with AI, replaces the outcome and persists the saved layout", async () => {
    const user = userEvent.setup();
    const provider = scripted([JSON.stringify(GOOD_LAYOUT)]);
    renderPage(fakePort(false), {
      provider,
      model: "qwen",
      capabilities: ["completion", "vision"],
    });
    await choose(user, "/fx/headerless.pdf");
    expect(await screen.findByText(/No transaction table header/)).toBeTruthy();
    expect(buttonNames()).toContain("Learn layout with AI");
    expect((screen.getByRole("button", { name: "Review" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    await user.click(screen.getByRole("button", { name: "Learn layout with AI" }));
    await waitFor(() =>
      expect(screen.getByText("AI layout", { selector: ".statements-flag" })).toBeTruthy(),
    );
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].requestId).toMatch(/^statements-pdf-/);
    expect(provider.requests[0].model).toBe("qwen");
    const box = screen.getByLabelText("Save this layout for future statements") as HTMLInputElement;
    expect(box.checked).toBe(true);
    // retry actions disappear once the gate passes
    expect(buttonNames()).not.toContain("Learn layout with AI");

    await importAll(user, 2);
    const fingerprint = await t.db.select<{
      fingerprint: string;
      account_id: number;
      source: string;
    }>("SELECT fingerprint, account_id, source FROM pdf_layouts", []);
    expect(fingerprint).toHaveLength(1);
    expect(fingerprint[0].account_id).toBe(checking.id);
    expect(fingerprint[0].source).toBe("layout_ai");
    const saved = await t.repos.pdfLayouts.findByFingerprint(fingerprint[0].fingerprint);
    expect(saved?.layout).toEqual(GOOD_LAYOUT);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByText("PDF (AI layout)")).toBeTruthy();
  });

  it("does not save a layout when the user unticks it", async () => {
    const user = userEvent.setup();
    const provider = scripted([JSON.stringify(GOOD_LAYOUT)]);
    renderPage(fakePort(false), { provider, model: "qwen" });
    await choose(user, "/fx/headerless.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    const box = (await screen.findByLabelText(
      "Save this layout for future statements",
    )) as HTMLInputElement;
    await user.click(box);
    await importAll(user, 2);
    expect(await layoutCount()).toBe(0);
  });

  it("reads a scan with the vision model, offers no layout to save and saves none", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply("bank-columns")]);
    const port = fakePort(false);
    renderPage(port, { provider, model: "vis", capabilities: ["vision"] });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await screen.findByRole("button", { name: "Try vision model" });
    expect(screen.queryByRole("button", { name: "Learn layout with AI" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try vision model" }));
    await waitFor(() =>
      expect(screen.getByText("Vision", { selector: ".statements-flag" })).toBeTruthy(),
    );
    expect(port.rendered).toEqual([0]);
    expect(provider.requests[0].requestId).toMatch(/^statements-pdf-/);
    expect(screen.queryByLabelText("Save this layout for future statements")).toBeNull();

    await importAll(user, 14);
    expect(await ledgerCount(checking.id)).toBe(14);
    expect(await layoutCount()).toBe(0);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByText("PDF (Vision)")).toBeTruthy();
  });

  it("shows the no-vision error as plain text and keeps the previous outcome", async () => {
    const user = userEvent.setup();
    const provider = scripted([]);
    renderPage(fakePort(false), { provider, model: "plain", capabilities: ["completion"] });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await user.click(await screen.findByRole("button", { name: "Try vision model" }));
    expect(
      await screen.findByText(
        "The selected model cannot read images. Choose a vision-capable model in Settings → AI assistant.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("This PDF has no text layer (it is probably a scan).")).toBeTruthy();
    expect(provider.requests).toHaveLength(0);
    expect(
      (screen.getByRole("button", { name: "Try vision model" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows a model failure as text and keeps the previous outcome", async () => {
    const user = userEvent.setup();
    const provider = scripted(["not json"]);
    renderPage(fakePort(false), { provider, model: "m" });
    await choose(user, "/fx/headerless.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    expect(await screen.findByText("The model did not return valid JSON.")).toBeTruthy();
    expect(screen.getByText(/No transaction table header/)).toBeTruthy();
    expect(await layoutCount()).toBe(0);
  });

  it("disables all retry buttons while busy and Cancel calls the provider", async () => {
    const user = userEvent.setup();
    const provider = scripted(["hang"]);
    renderPage(fakePort(true), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/headerless.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    await waitFor(() => expect(provider.requests).toHaveLength(1));
    for (const name of ["Try OCR", "Learn layout with AI", "Try vision model"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(provider.cancelled).toEqual([provider.requests[0].requestId]);
    expect(await screen.findByText("Cancelled")).toBeTruthy();
    expect(screen.getByText(/No transaction table header/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Try vision model" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("offers no Cancel when the provider cannot cancel", async () => {
    const user = userEvent.setup();
    const provider = scripted(["hang"], false);
    renderPage(fakePort(false), { provider, model: "m" });
    await choose(user, "/fx/headerless.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    await waitFor(() => expect(provider.requests).toHaveLength(1));
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("hides the LLM actions when no model is configured", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(true), null);
    await choose(user, "/fx/headerless.pdf");
    await screen.findByText(/No transaction table header/);
    expect(buttonNames()).toContain("Try OCR");
    expect(buttonNames()).not.toContain("Learn layout with AI");
    expect(buttonNames()).not.toContain("Try vision model");
  });
});
