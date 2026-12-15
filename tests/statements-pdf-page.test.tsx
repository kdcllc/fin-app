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
  PdfPort,
  PdfSetupProbeResult,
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
        run("1,640.25", 400, 180),
        run("Ending Balance", 120, 220),
        run("2,995.50", 400, 220),
      ],
    },
  ],
  has_text_layer: true,
  sha256: "cd".repeat(32),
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

function renderPage(
  port: PdfPort,
  llm: LlmConfig | null,
  extra: { probe?: () => Promise<PdfSetupProbeResult>; onOpenPage?: (id: string) => void } = {},
) {
  return render(
    <StatementsPage
      repos={t.repos}
      pickStatementPath={async () => nextPath}
      pdfPort={port}
      llm={llm}
      {...(extra.probe !== undefined ? { pdfSetupProbe: extra.probe } : {})}
      {...(extra.onOpenPage !== undefined ? { onOpenPage: extra.onOpenPage } : {})}
    />,
  );
}

async function choose(user: ReturnType<typeof userEvent.setup>, path: string) {
  nextPath = path;
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

async function findAccountSelect(): Promise<HTMLSelectElement> {
  return (await screen.findByLabelText("Import into")) as HTMLSelectElement;
}

function buttonNames(): string[] {
  return screen.getAllByRole("button").map((b) => b.textContent ?? "");
}

async function importAll(user: ReturnType<typeof userEvent.setup>, count: number) {
  await user.selectOptions(await findAccountSelect(), "Checking Q");
  await user.click(
    await screen.findByRole("button", {
      name: `Import ${count} ${count === 1 ? "transaction" : "transactions"}`,
    }),
  );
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

/** A synthetic six-page scan: read by vision in two chunks of three pages. */
const SCAN6: PdfTextDocument = { ...loadRuns("bank-columns-scan"), page_count: 6 };
DOCS["/fx/scan6.pdf"] = SCAN6;

/** One vision chunk reply. */
function chunkReply(fields: {
  kind: "bank" | "card";
  period_start?: string | null;
  period_end?: string | null;
  opening?: string | null;
  closing?: string | null;
  lines: { date: string; description: string; amount: string; page?: number }[];
}): string {
  return JSON.stringify({
    period_start: fields.period_start ?? null,
    period_end: fields.period_end ?? null,
    opening_balance: fields.opening ?? null,
    closing_balance: fields.closing ?? null,
    statement_kind: fields.kind,
    lines: fields.lines,
  });
}

/** Mixed labels: pages 1-3 labelled bank, pages 4-6 labelled card; 1640.25 + 1275.40 = 2915.65. */
const SYNTHETIC_SCAN: string[] = [
  chunkReply({
    kind: "bank",
    period_start: "2026-11-01",
    opening: "1,640.25",
    lines: [
      { date: "2026-11-03", description: "PAYROLL", amount: "1,195.40", page: 1 },
      { date: "2026-11-10", description: "REFUND", amount: "50.00", page: 2 },
    ],
  }),
  chunkReply({
    kind: "card",
    period_end: "2026-11-30",
    closing: "2,915.65",
    lines: [{ date: "2026-11-20", description: "INTEREST", amount: "30.00", page: 5 }],
  }),
];

async function insertCard(): Promise<LedgerAccount> {
  return t.repos.ledger.insertAccount({
    name: "Visa Q",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
}

/** The Read again buttons: one outside the closed Details (blocked read), one inside it. */
function readAgainButtons(): HTMLButtonElement[] {
  return screen.getAllByRole("button", { name: "Read again" }) as HTMLButtonElement[];
}
function readAgainButton(): HTMLButtonElement {
  const all = readAgainButtons();
  return all.find((b) => b.closest("details") === null) ?? all[0];
}
function detailsReadAgain(): HTMLButtonElement {
  return readAgainButtons().find((b) => b.closest("details") !== null) as HTMLButtonElement;
}

describe("StatementsPage PDF path", () => {
  it("imports a gated PDF end to end and shows PDF / Text in the history", async () => {
    const user = userEvent.setup();
    const port = fakePort(false);
    renderPage(port, null);
    await choose(user, "/fx/bank-columns.pdf");

    await screen.findByText("14 transactions · Balances match");
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
    const checks = within(screen.getByLabelText("Balance checks")).getAllByRole("listitem");
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((li) => li.textContent?.includes("✓"))).toBe(true);
    expect(screen.getByText("2025-03-01 – 2025-03-31")).toBeTruthy();
    expect(screen.getByText("$1,234.56")).toBeTruthy();
    expect(screen.getByText("$5,757.35")).toBeTruthy();
    // read in one automatic run: no setup help, Read again available, no old retry buttons
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(readAgainButton().disabled).toBe(false);
    expect(buttonNames()).not.toContain("Try OCR");
    expect(parseSpy).not.toHaveBeenCalled();
    expect(port.extractCalls).toEqual(["/fx/bank-columns.pdf"]);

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

  it("opens Review for a PDF whose balances fail, and the tick gates Import", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(false), null);
    await choose(user, "/fx/bank-columns-bad-total.pdf");

    const list = await screen.findByLabelText("Balance checks");
    expect(
      within(list)
        .getAllByRole("listitem")
        .some((li) => li.textContent?.includes("✗") && /Balance equation/.test(li.textContent)),
    ).toBe(true);
    expect(screen.getByText(/Balances don't match/)).toBeTruthy();
    // no model: setup guidance with the pull command, and no gate-failed Review block
    expect(await screen.findByText("No AI model installed")).toBeTruthy();
    expect(screen.getByText("ollama pull qwen3.5:9b")).toBeTruthy();
    expect(screen.queryByLabelText("Save this layout for future statements")).toBeNull();

    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    await user.selectOptions(await findAccountSelect(), "Checking Q");

    const tick = (await screen.findByLabelText(
      "I checked these lines against my statement",
    )) as HTMLInputElement;
    const importButton = screen.getByRole("button", { name: /^Import \d+ transactions$/ });
    expect(tick.checked).toBe(false);
    expect((importButton as HTMLButtonElement).disabled).toBe(true);
    await user.click(tick);
    expect((importButton as HTMLButtonElement).disabled).toBe(false);
    await user.click(importButton);
    await screen.findByText(/^Imported \d+, linked 0/);
    const rows = await t.db.select<{ checks_json: string }>(
      "SELECT checks_json FROM statement_imports",
      [],
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].checks_json).confirmed_by_user).toBe(true);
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
      const block = (await screen.findByText("These lines may be missed transactions")).closest(
        "section",
      ) as HTMLElement;
      expect(within(block).getByText(/MYSTERY ROW/)).toBeTruthy();
    } finally {
      delete DOCS["/fx/unreadable.pdf"];
    }
  });

  it("blocks a scan with no model and no OCR, then reads it by OCR automatically when installed", async () => {
    const user = userEvent.setup();
    const noModels = fakePort(false);
    const first = renderPage(noModels, null);
    await choose(user, "/fx/bank-columns-scan.pdf");
    expect(await screen.findByText("This PDF has no text layer (it looks scanned).")).toBeTruthy();
    expect(
      screen.getByText(/This PDF is a scan: you can also download the OCR models/),
    ).toBeTruthy();
    // nothing can be read again without a model or OCR: no Read again button at all
    expect(screen.queryByRole("button", { name: "Read again" })).toBeNull();
    expect(noModels.ocrCalls).toEqual([]);
    first.unmount();

    const port = fakePort(true);
    renderPage(port, null);
    await choose(user, "/fx/bank-columns-scan.pdf");
    await waitFor(() =>
      expect(screen.getByText("OCR", { selector: ".statements-flag" })).toBeTruthy(),
    );
    expect(port.ocrCalls).toEqual([0]);
    expect(screen.queryByText("This PDF has no text layer (it looks scanned).")).toBeNull();
    expect(readAgainButton().disabled).toBe(false);
    await importAll(user, 14);
    expect(await ledgerCount(checking.id)).toBe(14);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByText("PDF (OCR)")).toBeTruthy();
  });

  it("reads a scan with the vision model automatically, offers no layout to save and saves none", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply("bank-columns")]);
    const port = fakePort(true);
    renderPage(port, { provider, model: "vis", capabilities: ["vision"] });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await waitFor(() =>
      expect(screen.getByText("Vision", { selector: ".statements-flag" })).toBeTruthy(),
    );
    // vision is ready, so OCR is not used
    expect(port.ocrCalls).toEqual([]);
    expect(port.rendered).toEqual([0]);
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].requestId).toMatch(/^statements-pdf-/);
    expect(provider.requests[0].model).toBe("vis");
    expect(screen.getByRole("table", { name: "Lines per page" })).toBeTruthy();
    expect(screen.queryByLabelText("Save this layout for future statements")).toBeNull();

    await importAll(user, 14);
    expect(await ledgerCount(checking.id)).toBe(14);
    expect(await layoutCount()).toBe(0);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(history.getByText("PDF (Vision)")).toBeTruthy();
  });

  it("mixed labels: a bank/card label mismatch still opens Review with Import enabled, no tick", async () => {
    const user = userEvent.setup();
    const provider = scripted(SYNTHETIC_SCAN);
    renderPage(fakePort(false), { provider, model: "vis", capabilities: ["vision"] });
    await choose(user, "/fx/scan6.pdf");

    await screen.findByText("3 transactions · Balances match");
    expect(provider.requests).toHaveLength(2);
    expect(screen.queryByText("These lines may be missed transactions")).toBeNull();
    const pages = within(screen.getByRole("table", { name: "Lines per page" }));
    expect(pages.getAllByText("labelled card, read as bank")).toHaveLength(3);

    await user.selectOptions(await findAccountSelect(), "Checking Q");
    const importButton = (await screen.findByRole("button", {
      name: "Import 3 transactions",
    })) as HTMLButtonElement;
    expect(importButton.disabled).toBe(false);
    expect(screen.queryByLabelText("I checked these lines against my statement")).toBeNull();
    await user.click(importButton);
    await screen.findByText(/^Imported 3, linked 0/);
    expect(await ledgerCount(checking.id)).toBe(3);
  });

  it("re-assembles a vision result for a card account with no new model call", async () => {
    const user = userEvent.setup();
    await insertCard();
    const provider = scripted(SYNTHETIC_SCAN);
    renderPage(fakePort(false), { provider, model: "vis", capabilities: ["vision"] });
    await choose(user, "/fx/scan6.pdf");
    const pages = () => within(screen.getByRole("table", { name: "Lines per page" }));
    await waitFor(() =>
      expect(pages().getAllByText("labelled card, read as bank")).toHaveLength(3),
    );

    await user.selectOptions(await findAccountSelect(), "Visa Q");
    await waitFor(() =>
      expect(pages().getAllByText("labelled bank, read as card")).toHaveLength(3),
    );
    expect(provider.requests).toHaveLength(2);

    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await waitFor(() =>
      expect(pages().getAllByText("labelled card, read as bank")).toHaveLength(3),
    );
    expect(provider.requests).toHaveLength(2);
  });

  it("shows the warnings above the review table when only another check fails", async () => {
    const user = userEvent.setup();
    const replies = [
      chunkReply({
        kind: "bank",
        period_start: "2026-11-01",
        period_end: "2026-11-30",
        opening: "100.00",
        closing: "150.00",
        lines: [
          { date: "2026-11-03", description: "DEPOSIT", amount: "50.00" },
          { date: "not a date", description: "SMUDGED", amount: "1.00" },
        ],
      }),
    ];
    renderPage(fakePort(false), {
      provider: scripted(replies),
      model: "vis",
      capabilities: ["vision"],
    });
    await choose(user, "/fx/bank-columns-scan.pdf");
    const attention = (await screen.findByText("These lines may be missed transactions")).closest(
      "section",
    ) as HTMLElement;
    expect(within(attention).getByText(/SMUDGED/)).toBeTruthy();
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    const lines = await screen.findByRole("table", { name: "Statement lines" });
    // the attention block comes before the lines table, and Coverage is not repeated as a warning
    expect(
      attention.compareDocumentPosition(lines) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText("Check these before importing")).toBeNull();
    const importButton = (await screen.findByRole("button", {
      name: "Import 1 transaction",
    })) as HTMLButtonElement;
    expect(importButton.disabled).toBe(false);
    expect(screen.queryByLabelText("I checked these lines against my statement")).toBeNull();
  });

  it("explains a model that cannot read images and makes no model call", async () => {
    const user = userEvent.setup();
    const provider = scripted([]);
    renderPage(fakePort(false), { provider, model: "plain", capabilities: ["completion"] });
    await choose(user, "/fx/bank-columns-scan.pdf");
    expect(await screen.findByText("plain can't read statement pages")).toBeTruthy();
    expect(screen.getByText("This PDF has no text layer (it looks scanned).")).toBeTruthy();
    expect(provider.requests).toHaveLength(0);
  });

  it("shows a model failure as text, keeps the text result, and Read again re-runs vision", async () => {
    const user = userEvent.setup();
    const provider = scripted(["not json", visionReply("bank-columns")]);
    renderPage(fakePort(false), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/headerless.pdf");
    expect(await screen.findByText("The model did not return valid JSON.")).toBeTruthy();
    // nothing was read: one error (the model's), and two Read again buttons, one inside Details
    expect(readAgainButtons()).toHaveLength(2);
    expect(detailsReadAgain().closest("details")?.open).toBe(false);
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
    expect(provider.requests).toHaveLength(1);

    await user.click(readAgainButton());
    await waitFor(() =>
      expect(screen.getByText("Vision", { selector: ".statements-flag" })).toBeTruthy(),
    );
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].requestId).not.toBe(provider.requests[0].requestId);
    expect(screen.queryByText("The model did not return valid JSON.")).toBeNull();
    expect(await layoutCount()).toBe(0);
  });

  it("disables Read again while busy and Cancel calls the provider, keeping the previous result", async () => {
    const user = userEvent.setup();
    const provider = scripted(["not json", "hang"]);
    renderPage(fakePort(true), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/headerless.pdf");
    await screen.findByText("The model did not return valid JSON.");
    await user.click(readAgainButton());
    await waitFor(() => expect(provider.requests).toHaveLength(2));
    // while reading, the details, transactions and account picker are hidden
    expect(screen.queryByRole("button", { name: "Read again" })).toBeNull();
    expect(screen.queryByLabelText("Import into")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(provider.cancelled).toContain(provider.requests[1].requestId);
    expect(await screen.findByText("Reading was cancelled.")).toBeTruthy();
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(readAgainButton().disabled).toBe(false);
  });

  it("offers no Cancel when the provider cannot cancel", async () => {
    const user = userEvent.setup();
    const provider = scripted(["hang"], false);
    renderPage(fakePort(false), { provider, model: "m" });
    await choose(user, "/fx/headerless.pdf");
    await waitFor(() => expect(provider.requests).toHaveLength(1));
    expect(screen.getByRole("status").textContent).toMatch(/vision model/);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("Check again re-probes and continues the read when a model is now ready", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply("bank-columns")]);
    const port = fakePort(false);
    let ready = false;
    const probe = vi.fn(async (): Promise<PdfSetupProbeResult> => ({
      input: {
        reachable: true,
        reachable_detail: null,
        models: ready
          ? [
              {
                name: "vis",
                digest: "",
                sizeBytes: 1,
                capabilities: ["vision"],
                contextLength: null,
                parameterSize: null,
                quantization: null,
                family: null,
                license: null,
                remote: false,
              },
            ]
          : [],
        chosen_model: ready ? "vis" : null,
        hardware: null,
      },
      ocr_installed: false,
      vision: ready ? { provider, model: "vis", capabilities: ["vision"] } : null,
    }));
    renderPage(port, null, { probe });
    await choose(user, "/fx/bank-columns-scan.pdf");
    expect(await screen.findByText("No AI model installed")).toBeTruthy();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(provider.requests).toHaveLength(0);

    ready = true;
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() =>
      expect(screen.getByText("Vision", { selector: ".statements-flag" })).toBeTruthy(),
    );
    expect(probe).toHaveBeenCalledTimes(2);
    expect(provider.requests).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  });

  it("shows Open AI settings only when the page can open Settings", async () => {
    const user = userEvent.setup();
    const opened: string[] = [];
    const plain = { provider: scripted([]), model: "plain", capabilities: ["completion"] };
    const view = renderPage(fakePort(false), plain, { onOpenPage: (id) => opened.push(id) });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await user.click(await screen.findByRole("button", { name: "Open AI settings" }));
    expect(opened).toEqual(["settings"]);
    view.unmount();

    renderPage(fakePort(false), plain);
    await choose(user, "/fx/bank-columns-scan.pdf");
    await screen.findByText("plain can't read statement pages");
    expect(screen.queryByRole("button", { name: "Open AI settings" })).toBeNull();
  });
});
