// @vitest-environment jsdom
/**
 * End-to-end flow of the redesigned PDF import (goal pdf-statement-module, task 08): the real
 * Statements page, the real `src/core/pdf-import` module and in-memory repositories, with a fake
 * PDF port and a scripted model provider. Fixtures only; nothing touches a real book or Ollama.
 *
 * The readiness wording (the "confirmation state" text) is deliberately not asserted: the
 * checkbox label and the Import button's state carry those checks instead.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  HardwareProfile,
  LedgerAccount,
  LlmChatRequest,
  LlmChatResult,
  LlmModelInfo,
  LlmProvider,
  PdfPort,
  PdfSetupProbeResult,
  PdfTextDocument,
  PdfTextRun,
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
const GIB = 1024 ** 3;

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

/** A text PDF with no header row: the text parser finds no table (its parse fails). */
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
  sha256: "ef".repeat(32),
};

/** The synthetic bank-columns document with its closing balance changed, so the totals differ. */
function withClosing(text: string): PdfTextDocument {
  const doc = loadRuns("bank-columns");
  return {
    ...doc,
    pages: doc.pages.map((p) => ({
      ...p,
      runs: p.runs.map((r) => (r.text === "$5,757.35" ? { ...r, text } : r)),
    })),
  };
}

/** The off-by-ten document without its period line: the statement then stores no balances. */
function withoutPeriod(): PdfTextDocument {
  const doc = withClosing("$5,767.35");
  return {
    ...doc,
    pages: doc.pages.map((p) => ({
      ...p,
      runs: p.runs.filter((r) => !r.text.startsWith("Statement Period")),
    })),
  };
}

/** The same document without its closing balance amount. */
function withoutClosing(): PdfTextDocument {
  const doc = loadRuns("bank-columns");
  return {
    ...doc,
    pages: doc.pages.map((p) => ({ ...p, runs: p.runs.filter((r) => r.text !== "$5,757.35") })),
  };
}

const DOCS: Record<string, PdfTextDocument> = {
  "/fx/no-period.pdf": withoutPeriod(),
  "/fx/no-closing.pdf": withoutClosing(),
  "/fx/off-by-ten.pdf": withClosing("$5,767.35"),
  "/fx/bank-columns.pdf": loadRuns("bank-columns"),
  "/fx/bank-columns-scan.pdf": loadRuns("bank-columns-scan"),
  /** A synthetic six-page scan: vision reads it in two requests of three pages. */
  "/fx/scan6.pdf": { ...loadRuns("bank-columns-scan"), page_count: 6 },
  "/fx/headerless.pdf": HEADERLESS,
};

interface FakePort extends PdfPort {
  extractCalls: string[];
  ocrCalls: number[];
  rendered: number[];
}

function fakePort(ocrInstalled = false): FakePort {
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
      return loadRuns("bank-columns").pages[pageIndex];
    },
    async ocrStatus() {
      return { installed: ocrInstalled, dir: "/models", models: [] };
    },
  };
  return port;
}

interface ScriptedProvider extends LlmProvider {
  requests: LlmChatRequest[];
}

/** A model provider that answers each chat with the next scripted reply. */
function scripted(replies: string[]): ScriptedProvider {
  const requests: LlmChatRequest[] = [];
  return {
    requests,
    async chat(req: LlmChatRequest): Promise<LlmChatResult> {
      requests.push(req);
      const next = replies[requests.length - 1];
      if (next === undefined) throw new Error("script exhausted");
      return { message: { role: "assistant", content: next }, cancelled: false };
    },
    async cancel() {
      // nothing hangs in this file
    },
  } as ScriptedProvider;
}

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

/** A whole-statement vision reply built from a fixture's expected values. */
function visionReply(name: string): string {
  const e = loadExpected(name);
  const money = (c: number) =>
    `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
  return chunkReply({
    kind: "bank",
    period_start: e.period_start,
    period_end: e.period_end,
    opening: money(e.opening_cents),
    closing: money(e.closing_cents),
    lines: e.lines.map((l) => ({
      date: l.date,
      description: l.payee,
      amount: money(l.amount_cents),
    })),
  });
}

/**
 * Mixed labels: pages 1-3 labelled bank, pages 4-6 labelled card; opening 1640.25, one line
 * of 1275.40 (on page 5, inside the card-labelled chunk), closing 2915.65.
 */
const SYNTHETIC_SCAN: string[] = [
  chunkReply({ kind: "bank", period_start: "2026-11-01", opening: "1,640.25", lines: [] }),
  chunkReply({
    kind: "card",
    period_end: "2026-11-30",
    closing: "2,915.65",
    lines: [{ date: "2026-11-20", description: "PAYROLL DEPOSIT", amount: "1,275.40", page: 5 }],
  }),
];

/** One chunk whose balances don't add up: 100.00 + 50.00 is not 999.00. */
const UNBALANCED = chunkReply({
  kind: "bank",
  period_start: "2026-11-01",
  period_end: "2026-11-30",
  opening: "100.00",
  closing: "999.00",
  lines: [{ date: "2026-11-03", description: "DEPOSIT", amount: "50.00" }],
});

function modelInfo(name: string, capabilities: string[]): LlmModelInfo {
  return {
    name,
    digest: "",
    sizeBytes: 1,
    capabilities,
    contextLength: null,
    parameterSize: null,
    quantization: null,
    family: null,
    license: null,
    remote: false,
  };
}

/** A workstation with a 12 GB discrete GPU (hardware tier vram-12). */
const RTX_12GB = {
  vendor: "nvidia",
  name: "RTX 4000 Ada",
  vramBytes: 12 * GIB,
  unifiedMemory: false,
  discrete: true,
  driver: null,
  source: "nvml",
} as const;
const HARDWARE_12GB: HardwareProfile = {
  os: "linux",
  arch: "x86_64",
  cpuModel: "Test CPU",
  physicalCores: 8,
  logicalCores: 16,
  totalRamBytes: 64 * GIB,
  cpuFeatures: [],
  gpus: [RTX_12GB],
  primaryGpu: RTX_12GB,
};

let t: TestDb;
let checking: LedgerAccount;
let nextPath: string | null;

async function sys(role: "root_asset" | "root_liability") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function insertCard(): Promise<LedgerAccount> {
  return t.repos.ledger.insertAccount({
    name: "Visa Q",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
}

function renderPage(
  port: PdfPort,
  extra: {
    llm?: LlmConfig | null;
    probe?: () => Promise<PdfSetupProbeResult>;
    onOpenPage?: (id: string) => void;
  },
) {
  return render(
    <StatementsPage
      repos={t.repos}
      pickStatementPath={async () => nextPath}
      pdfPort={port}
      {...("llm" in extra ? { llm: extra.llm } : {})}
      {...(extra.probe !== undefined ? { pdfSetupProbe: extra.probe } : {})}
      {...(extra.onOpenPage !== undefined ? { onOpenPage: extra.onOpenPage } : {})}
    />,
  );
}

const visionLlm = (provider: LlmProvider): LlmConfig => ({
  provider,
  model: "vis",
  capabilities: ["vision"],
});

async function choose(user: ReturnType<typeof userEvent.setup>, path: string) {
  nextPath = path;
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

async function accountSelect(): Promise<HTMLSelectElement> {
  return (await screen.findByLabelText("Import into")) as HTMLSelectElement;
}

function button(name: string | RegExp): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

function methodFlag(): string {
  const flag = document.querySelector(".statements-details .statements-flag");
  return flag?.textContent ?? "";
}

/** The check lines inside Details, e.g. "✓Passed Balance equation: …". */
function checkLines(): string[] {
  return within(screen.getByLabelText("Balance checks"))
    .getAllByRole("listitem")
    .map((li) => li.textContent ?? "");
}

/** The overview card's Period / Opening balance / Closing balance / Parsed lines. */
function facts(): Record<string, string> {
  const headline = document.querySelector(".statements-overview__headline")?.textContent ?? "";
  const facts = document.querySelector(".statements-overview__facts")?.textContent ?? "";
  const out: Record<string, string> = {};
  const lines = /(\d+) transactions?/.exec(headline);
  if (lines !== null) out["Parsed lines"] = lines[1];
  const period = /(\d{4}-\d{2}-\d{2} – \d{4}-\d{2}-\d{2})/.exec(facts);
  if (period !== null) out.Period = period[1];
  const opening = /Opening balance (-?\$[\d,.]+)/.exec(facts);
  if (opening !== null) out["Opening balance"] = opening[1];
  const closing = /Closing balance (-?\$[\d,.]+)/.exec(facts);
  if (closing !== null) out["Closing balance"] = closing[1];
  return out;
}

/** Page number → its label cell's text, from the "Lines per page" table. */
function pageLabels(): Record<number, string> {
  const table = screen.getByRole("table", { name: "Lines per page" });
  const out: Record<number, string> = {};
  for (const row of within(table).getAllByRole("row").slice(1)) {
    const cells = within(row).getAllByRole("cell");
    const label = cells[3].querySelector(".statements-pdf-pages__label > span");
    out[Number(cells[0].textContent)] = label?.textContent ?? "";
  }
  return out;
}

const BANK_READ_LABELS = {
  1: "bank",
  2: "bank",
  3: "bank",
  4: "labelled card, read as bank",
  5: "labelled card, read as bank",
  6: "labelled card, read as bank",
};

async function splitsOf(accountId: number) {
  return t.db.select<{ amount_cents: number }>(
    "SELECT amount_cents FROM splits WHERE account_id = ? ORDER BY id",
    [accountId],
  );
}

/** Reads the synthetic six-page scan with vision and waits for the result. */
async function readSyntheticScan(
  user: ReturnType<typeof userEvent.setup>,
  provider: ScriptedProvider,
) {
  renderPage(fakePort(), { llm: visionLlm(provider) });
  await choose(user, "/fx/scan6.pdf");
  await waitFor(() => expect(methodFlag()).toBe("Vision"));
  await waitFor(() => expect(pageLabels()).toEqual(BANK_READ_LABELS));
}

beforeEach(async () => {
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

describe("PDF statement module flow", () => {
  it("A: a bank/card scan is read by vision on open and imports one 1275.40 line", async () => {
    const user = userEvent.setup();
    const provider = scripted(SYNTHETIC_SCAN);
    await readSyntheticScan(user, provider);

    // vision ran by itself: two requests (pages 1-3, 4-6), no button was pressed
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests.every((r) => r.model === "vis")).toBe(true);
    // no failed check: the label mismatch is only a hint
    const checks = checkLines();
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.includes("✓") && !c.includes("✗"))).toBe(true);
    expect(screen.queryByText("These lines may be missed transactions")).toBeNull();
    expect(facts()).toMatchObject({
      Period: "2026-11-01 – 2026-11-30",
      "Opening balance": "$1,640.25",
      "Closing balance": "$2,915.65",
      "Parsed lines": "1",
    });

    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    await user.selectOptions(await accountSelect(), "Checking Q");
    const importButton = (await screen.findByRole("button", {
      name: "Import 1 transaction",
    })) as HTMLButtonElement;
    expect(importButton.disabled).toBe(false);
    expect(screen.queryByLabelText("I checked these lines against my statement")).toBeNull();

    await user.click(importButton);
    await screen.findByText(/^Imported 1, linked 0/);
    expect(await splitsOf(checking.id)).toEqual([{ amount_cents: 127540 }]);
    const txns = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions", []);
    expect(txns[0].n).toBe(1);
    expect(provider.requests).toHaveLength(2);
  });

  it("B: unbalanced vision lines show the transactions, and Import needs the tick, which is stored", async () => {
    const user = userEvent.setup();
    const provider = scripted([UNBALANCED]);
    renderPage(fakePort(), { llm: visionLlm(provider) });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await waitFor(() => expect(methodFlag()).toBe("Vision"));
    expect(checkLines().some((c) => c.includes("✗") && c.includes("Balance equation"))).toBe(true);

    await user.selectOptions(await accountSelect(), "Checking Q");
    const tick = (await screen.findByLabelText(
      "I checked these lines against my statement",
    )) as HTMLInputElement;
    const importButton = (await screen.findByRole("button", {
      name: "Import 1 transaction",
    })) as HTMLButtonElement;
    expect(tick.checked).toBe(false);
    expect(importButton.disabled).toBe(true);

    await user.click(tick);
    expect(importButton.disabled).toBe(false);
    await user.click(importButton);
    await screen.findByText(/^Imported 1, linked 0/);
    expect(await splitsOf(checking.id)).toEqual([{ amount_cents: 5000 }]);
    const rows = await t.db.select<{ checks_json: string }>(
      "SELECT checks_json FROM statement_imports",
      [],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].checks_json).toContain('"confirmed_by_user":true');
  });

  it("B2: unbalanced lines say what the transactions add up to, before and after an account is chosen", async () => {
    const user = userEvent.setup();
    const provider = scripted([UNBALANCED]);
    renderPage(fakePort(), { llm: visionLlm(provider) });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await waitFor(() => expect(methodFlag()).toBe("Vision"));
    const note = () => document.querySelector(".statements-overview__note")?.textContent ?? "";
    const gap =
      /^With the opening balance, the transactions add up to \$[\d,.]+, but the statement says \$[\d,.]+\. Check the rows, then tick the box above Import\.$/;
    expect(note()).toMatch(gap);
    await user.selectOptions(await accountSelect(), "Checking Q");
    await screen.findByLabelText("I checked these lines against my statement");
    expect(note()).toMatch(gap);
  });

  it("B3: with rows read and an AI model missing, the setup help sits inside Details", async () => {
    const user = userEvent.setup();
    const probe = vi.fn(async (): Promise<PdfSetupProbeResult> => ({
      input: {
        reachable: false,
        reachable_detail: null,
        models: null,
        chosen_model: null,
        hardware: null,
      },
      ocr_installed: false,
      vision: null,
    }));
    renderPage(fakePort(), { probe });
    await choose(user, "/fx/off-by-ten.pdf");
    const help = await screen.findByText("Ollama isn't running");
    const details = document.querySelector(".statements-details") as HTMLElement;
    expect(details.contains(help)).toBe(true);
    expect(within(details).getByText("An AI model can try reading this file again.")).toBeTruthy();
    expect(document.querySelector(".statements-overview__note")?.textContent).toBe(
      "With the opening balance, the transactions add up to $5,757.35, but the statement says $5,767.35. Check the rows, then tick the box above Import.",
    );
  });

  it("B4: a missing closing balance says so, before and after an account is chosen", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(), {});
    await choose(user, "/fx/no-closing.pdf");
    const note = () => document.querySelector(".statements-overview__note")?.textContent ?? "";
    const text =
      "The opening or closing balance was not found. Check the rows, then tick the box above Import.";
    await waitFor(() => expect(note()).toBe(text));
    await user.selectOptions(await accountSelect(), "Checking Q");
    await screen.findByLabelText("I checked these lines against my statement");
    expect(note()).toBe(text);
  });

  it("B5: a mismatch without stored balances asks to check the rows against the statement", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(), {});
    await choose(user, "/fx/no-period.pdf");
    const note = () => document.querySelector(".statements-overview__note")?.textContent ?? "";
    const text = "Check the rows against your statement, then tick the box above Import.";
    await waitFor(() => expect(note()).toBe(text));
    await user.selectOptions(await accountSelect(), "Checking Q");
    await screen.findByRole("button", { name: /^Import/ });
    expect(note()).toBe(text);
  });

  it("C: Ollama unreachable shows setup help; Check again then reads with vision by itself", async () => {
    const user = userEvent.setup();
    const provider = scripted([visionReply("bank-columns")]);
    const opened: string[] = [];
    let ready = false;
    const probe = vi.fn(async (): Promise<PdfSetupProbeResult> =>
      ready
        ? {
            input: {
              reachable: true,
              reachable_detail: null,
              models: [modelInfo("vis", ["vision", "completion"])],
              chosen_model: "vis",
              hardware: null,
            },
            ocr_installed: false,
            vision: { provider, model: "vis", capabilities: ["vision", "completion"] },
          }
        : {
            input: {
              reachable: false,
              reachable_detail: null,
              models: null,
              chosen_model: null,
              hardware: null,
            },
            ocr_installed: false,
            vision: null,
          },
    );
    renderPage(fakePort(), { probe, onOpenPage: (id) => opened.push(id) });
    await choose(user, "/fx/headerless.pdf");

    expect(await screen.findByText("Ollama isn't running")).toBeTruthy();
    expect(methodFlag()).toBe("Text");
    expect(document.querySelector(".statements-details")?.textContent).not.toContain("running");
    expect(document.querySelector(".statements-overview__note")).toBeNull();
    expect(provider.requests).toHaveLength(0);
    await user.click(button("Open AI settings"));
    expect(opened).toEqual(["settings"]);

    ready = true;
    await user.click(button("Check again"));
    await waitFor(() => expect(methodFlag()).toBe("Vision"));
    expect(provider.requests).toHaveLength(1);
    expect(probe.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("Ollama isn't running")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(facts()["Parsed lines"]).toBe(String(loadExpected("bank-columns").lines.length));
  });

  it("D: a chosen model without vision on a 12 GB GPU suggests qwen3.6:35b with Copy", async () => {
    const user = userEvent.setup();
    const provider = scripted([]);
    const probe = vi.fn(async (): Promise<PdfSetupProbeResult> => ({
      input: {
        reachable: true,
        reachable_detail: null,
        models: [modelInfo("plain", ["completion", "tools"])],
        chosen_model: "plain",
        hardware: HARDWARE_12GB,
      },
      ocr_installed: false,
      vision: { provider, model: "plain", capabilities: ["completion", "tools"] },
    }));
    renderPage(fakePort(), { probe });
    await choose(user, "/fx/headerless.pdf");

    expect(await screen.findByText("plain can't read statement pages")).toBeTruthy();
    expect(screen.getByText("ollama pull qwen3.6:35b")).toBeTruthy();
    await user.click(button("Copy"));
    expect(await navigator.clipboard.readText()).toBe("ollama pull qwen3.6:35b");
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect(provider.requests).toHaveLength(0);
  });

  it("E: a PDF the text parser reads with every check passing makes no model call", async () => {
    const user = userEvent.setup();
    const provider = scripted([]);
    const port = fakePort(true);
    renderPage(port, { llm: visionLlm(provider) });
    await choose(user, "/fx/bank-columns.pdf");

    await waitFor(() =>
      expect(facts()["Parsed lines"]).toBe(String(loadExpected("bank-columns").lines.length)),
    );
    expect(methodFlag()).toBe("Text");
    expect(checkLines().every((c) => c.includes("✓"))).toBe(true);
    expect(provider.requests).toHaveLength(0);
    expect(port.rendered).toEqual([]);
    expect(port.ocrCalls).toEqual([]);
    expect(screen.queryByRole("table", { name: "Lines per page" })).toBeNull();
  });

  it("F: choosing a card account re-assembles the read as card with no new model call", async () => {
    const user = userEvent.setup();
    await insertCard();
    const provider = scripted(SYNTHETIC_SCAN);
    await readSyntheticScan(user, provider);
    expect(facts()["Opening balance"]).toBe("$1,640.25");

    await user.selectOptions(await accountSelect(), "Visa Q");
    await waitFor(() =>
      expect(pageLabels()).toEqual({
        1: "labelled bank, read as card",
        2: "labelled bank, read as card",
        3: "labelled bank, read as card",
        4: "card",
        5: "card",
        6: "card",
      }),
    );
    expect(provider.requests).toHaveLength(2);
    expect(facts()).toMatchObject({
      "Opening balance": "-$1,640.25",
      "Closing balance": "-$2,915.65",
      "Parsed lines": "1",
    });

    const lines = within(await screen.findByRole("table", { name: "Statement lines" }));
    expect(lines.getByText("-$1,275.40")).toBeTruthy();
    expect(lines.queryByText("$1,275.40")).toBeNull();
    expect(provider.requests).toHaveLength(2);
  });

  it("G: Read again after a vision read calls the model again and keeps the better result", async () => {
    const user = userEvent.setup();
    const lineCount = String(loadExpected("bank-columns").lines.length);

    // a worse second read: the balanced first read stays
    const keep = scripted([visionReply("bank-columns"), UNBALANCED]);
    const first = renderPage(fakePort(), { llm: visionLlm(keep) });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await waitFor(() => expect(facts()["Parsed lines"]).toBe(lineCount));
    await user.click(button("Read again"));
    await waitFor(() => expect(keep.requests).toHaveLength(2));
    await waitFor(() => expect(button("Read again").disabled).toBe(false));
    expect(keep.requests[1].requestId).not.toBe(keep.requests[0].requestId);
    expect(methodFlag()).toBe("Vision");
    expect(facts()["Parsed lines"]).toBe(lineCount);
    expect(checkLines().every((c) => c.includes("✓"))).toBe(true);
    first.unmount();

    // a better second read replaces the unbalanced first one
    const replace = scripted([UNBALANCED, visionReply("bank-columns")]);
    renderPage(fakePort(), { llm: visionLlm(replace) });
    await choose(user, "/fx/bank-columns-scan.pdf");
    await waitFor(() => expect(facts()["Parsed lines"]).toBe("1"));
    expect(checkLines().some((c) => c.includes("✗"))).toBe(true);
    await user.click(button("Read again"));
    await waitFor(() => expect(facts()["Parsed lines"]).toBe(lineCount));
    expect(replace.requests).toHaveLength(2);
    expect(checkLines().every((c) => c.includes("✓"))).toBe(true);
  });

  it("H: choosing no account returns to the majority kind with no model call and returns to the preview", async () => {
    const user = userEvent.setup();
    await insertCard();
    const provider = scripted(SYNTHETIC_SCAN);
    await readSyntheticScan(user, provider);

    await user.selectOptions(await accountSelect(), "Visa Q");
    await waitFor(() => expect(pageLabels()[1]).toBe("labelled bank, read as card"));
    expect(await screen.findByRole("button", { name: "Import 1 transaction" })).toBeTruthy();

    await user.selectOptions(await accountSelect(), "");
    await waitFor(() => expect(pageLabels()).toEqual(BANK_READ_LABELS));
    expect(facts()).toMatchObject({
      "Opening balance": "$1,640.25",
      "Closing balance": "$2,915.65",
    });
    expect(provider.requests).toHaveLength(2);
    // no account: the same table is the read-only preview, with no Import button
    expect(screen.getByText("Choose an account to pick categories and import.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Import \d+ transactions?$/ })).toBeNull();
  });
});
