import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PdfCancelledError,
  readPdfAgain,
  reassembleRun,
  runPdfImport,
  type PdfImportRun,
  type PdfImportStep,
  type PdfPort,
  type PdfTextDocument,
  type PdfTextPage,
  type PdfTextRun,
  type PdfVisionModel,
} from "../../src/core";
import type { LlmChatRequest, LlmChatResult, LlmProvider } from "../../src/core/llm-types";
import { openTestDb, type TestDb } from "../support/test-db";

// ---------------------------------------------------------------------------
// Text-layer documents (same builders as pdf-statement.test.ts; points, top-left origin)

function run(text: string, x: number, y: number): PdfTextRun {
  return { text, x, y, width: text.length * 6, height: 10, font_size: 10 };
}

function textPage(index: number, runs: PdfTextRun[]): PdfTextPage {
  return { index, width: 612, height: 792, runs };
}

const X = { date: 40, desc: 120, debit: 335, credit: 400, bal: 480 };

interface BankRow {
  date: string;
  desc: string;
  debit?: string;
  credit?: string;
  bal?: string;
}

const BANK_ROWS: BankRow[] = [
  { date: "01/05/2024", desc: "COFFEE SHOP", debit: "4.50", bal: "995.50" },
  { date: "01/10/2024", desc: "PAYROLL", credit: "2,000.00", bal: "2,995.50" },
  { date: "01/15/2024", desc: "GROCERY MART", debit: "120.25", bal: "2,875.25" },
];

function bankRuns(o: { rows?: BankRow[]; closing?: string } = {}): PdfTextRun[] {
  const runs: PdfTextRun[] = [
    run("First Example Bank", 40, 40),
    run("Statement Period 01/01/2024 - 01/31/2024", 40, 80),
    run("Beginning Balance", X.desc, 120),
    run("1,000.00", X.bal, 120),
    run("Date", X.date, 150),
    run("Description", X.desc, 150),
    run("Debit", 330, 150),
    run("Credit", X.credit, 150),
    run("Balance", X.bal, 150),
  ];
  let y = 170;
  for (const r of o.rows ?? BANK_ROWS) {
    runs.push(run(r.date, X.date, y), run(r.desc, X.desc, y));
    if (r.debit) runs.push(run(r.debit, X.debit, y));
    if (r.credit) runs.push(run(r.credit, X.credit, y));
    if (r.bal) runs.push(run(r.bal, X.bal, y));
    y += 20;
  }
  runs.push(run("Ending Balance", X.desc, y + 40), run(o.closing ?? "2,875.25", X.bal, y + 40));
  return runs;
}

function textDoc(runs: PdfTextRun[]): PdfTextDocument {
  return {
    page_count: 1,
    pages: [textPage(0, runs)],
    has_text_layer: true,
    sha256: "ab".repeat(32),
  };
}

/** Parses `ok` with the heuristic layout. */
const TEXT_OK = () => textDoc(bankRuns());
/** gate_failed, only balance_equation fails. */
const TEXT_UNBALANCED = () => textDoc(bankRuns({ closing: "2,875.26" }));
/** gate_failed, only running_balance fails: a statement with a passing balance equation. */
const TEXT_BALANCED_FAIL = () =>
  textDoc(bankRuns({ rows: BANK_ROWS.map((r, i) => (i === 1 ? { ...r, bal: "2,995.51" } : r)) }));
/** gate_failed, only coverage fails: a row-like stray amount after the table. */
const TEXT_COVERAGE_ONLY = () =>
  textDoc([...bankRuns(), run("35", X.debit, 400), run("Thank you", X.date, 420)]);
/** gate_failed with no lines: a table header and no rows, closing equals opening. */
const TEXT_ZERO_LINES = () =>
  textDoc([...bankRuns({ rows: [], closing: "1,000.00" }), run("35", X.debit, 400)]);
/** unknown_layout: text but no table header. */
const TEXT_NO_TABLE = () => textDoc([run("Just a letter, no table here.", 40, 40)]);

function scanDoc(pageCount = 1): PdfTextDocument {
  return {
    page_count: pageCount,
    pages: Array.from({ length: pageCount }, (_, i) => textPage(i, [])),
    has_text_layer: false,
    sha256: "cd".repeat(32),
  };
}

// ---------------------------------------------------------------------------
// Fake port and provider

type CountingPort = PdfPort & { calls: { extractText: number; renderPage: number; ocr: number[] } };

function fakePort(
  doc: PdfTextDocument,
  o: { ocrRuns?: PdfTextRun[]; onOcr?: (i: number) => void } = {},
): CountingPort {
  const calls = { extractText: 0, renderPage: 0, ocr: [] as number[] };
  return {
    calls,
    async extractText() {
      calls.extractText += 1;
      return doc;
    },
    async renderPage() {
      calls.renderPage += 1;
      return new Uint8Array([1, 2, 3]);
    },
    async ocrPage(_path, i) {
      calls.ocr.push(i);
      o.onOcr?.(i);
      return textPage(i, o.ocrRuns ?? bankRuns());
    },
    async ocrStatus() {
      return { installed: true, dir: "", models: [] };
    },
  };
}

interface VisionReply {
  statement_kind?: "bank" | "card";
  closing_balance?: string | null;
  lines?: unknown[];
}

const VISION_LINES = [
  { date: "2024-01-05", description: "COFFEE SHOP", amount: "-4.50", page: 1 },
  { date: "2024-01-10", description: "PAYROLL", amount: "2,000.00", page: 1 },
  { date: "2024-01-15", description: "GROCERY MART", amount: "-120.25", page: 1 },
];

function visionJson(r: VisionReply = {}): string {
  return JSON.stringify({
    period_start: "2024-01-01",
    period_end: "2024-01-31",
    opening_balance: "1,000.00",
    closing_balance: r.closing_balance === undefined ? "2,875.25" : r.closing_balance,
    statement_kind: r.statement_kind ?? "bank",
    lines: r.lines ?? VISION_LINES,
  });
}

type Reply =
  | { content: string }
  | { cancelled: true; before?: () => void }
  | { throws: Error; before?: () => void };

function fakeProvider(replies: Reply[]): LlmProvider & { requests: LlmChatRequest[] } {
  const requests: LlmChatRequest[] = [];
  return {
    requests,
    async chat(req): Promise<LlmChatResult> {
      requests.push(req);
      const r = replies[requests.length - 1];
      if (r === undefined) throw new Error("unexpected model call");
      if ("throws" in r) {
        r.before?.();
        throw r.throws;
      }
      if ("cancelled" in r) {
        r.before?.();
        return { message: { role: "assistant", content: "" }, cancelled: true };
      }
      return { message: { role: "assistant", content: r.content }, cancelled: false };
    },
    async cancel() {},
  };
}

function vision(provider: LlmProvider, capabilities: string[] | null = null): PdfVisionModel {
  return { provider, model: "m", capabilities };
}

const statuses = (r: PdfImportRun) => r.steps.map((s) => `${s.step}:${s.status}`);

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

// ---------------------------------------------------------------------------

describe("runPdfImport: text step", () => {
  it("returns an ok text result at once, with no model call and one extraction", async () => {
    const port = fakePort(TEXT_OK());
    const provider = fakeProvider([{ content: visionJson() }]);
    const seen: PdfImportStep[] = [];
    const out = await runPdfImport(t.repos, port, "a.pdf", {
      vision: vision(provider),
      ocr_installed: true,
      onStep: (s) => seen.push(s),
    });
    expect(out.outcome.status).toBe("ok");
    expect(out.outcome.method).toBe("text");
    expect(provider.requests).toHaveLength(0);
    expect(port.calls.renderPage).toBe(0);
    expect(port.calls.ocr).toEqual([]);
    expect(port.calls.extractText).toBe(1);
    expect(seen).toEqual(["text"]);
    expect(statuses(out)).toEqual(["text:ok"]);
    expect(out.steps[0].message).toBeNull();
    expect(out.vision).toBeNull();
    expect(out.kind).toBeNull();
    expect(out.page_summary).toBeNull();
  });

  it("keeps a coverage-only text failure with balances that add up, with no model call", async () => {
    const port = fakePort(TEXT_COVERAGE_ONLY());
    const provider = fakeProvider([{ content: visionJson() }]);
    const out = await runPdfImport(t.repos, port, "a.pdf", { vision: vision(provider) });
    expect(out.outcome.status).toBe("gate_failed");
    const checks = out.outcome.gate?.checks ?? [];
    expect(checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(["coverage"]);
    expect(provider.requests).toHaveLength(0);
    expect(statuses(out)).toEqual(["text:gate_failed"]);
  });

  it("the zero-line fixture is a gate-failed statement with no lines", async () => {
    const out = await runPdfImport(t.repos, fakePort(TEXT_ZERO_LINES()), "a.pdf");
    expect(out.outcome.status).toBe("gate_failed");
    expect(out.outcome.statement?.lines).toHaveLength(0);
  });

  it.each([
    ["a failed balance equation", TEXT_UNBALANCED],
    ["a failed running balance", TEXT_BALANCED_FAIL],
    ["a gate-failed statement with zero lines", TEXT_ZERO_LINES],
  ])("still runs vision for %s", async (_n, doc) => {
    const provider = fakeProvider([{ content: visionJson() }]);
    const out = await runPdfImport(t.repos, fakePort(doc()), "a.pdf", {
      vision: vision(provider),
    });
    expect(provider.requests).toHaveLength(1);
    expect(out.steps.map((s) => s.step)).toEqual(["text", "vision"]);
  });

  it("without vision, returns the text failure and never runs OCR on a text PDF", async () => {
    const port = fakePort(TEXT_UNBALANCED());
    const out = await runPdfImport(t.repos, port, "a.pdf", { ocr_installed: true });
    expect(out.outcome.status).toBe("gate_failed");
    expect(statuses(out)).toEqual(["text:gate_failed"]);
    expect(out.steps[0].message).toMatch(/balance_equation/);
    expect(port.calls.ocr).toEqual([]);
    expect(port.calls.extractText).toBe(1);
  });
});

describe("runPdfImport: vision step", () => {
  it("uses vision when the text parser fails, with one extraction", async () => {
    const port = fakePort(TEXT_NO_TABLE());
    const provider = fakeProvider([{ content: visionJson() }]);
    const seen: PdfImportStep[] = [];
    const progress: number[] = [];
    const out = await runPdfImport(t.repos, port, "a.pdf", {
      vision: vision(provider, ["vision"]),
      onStep: (s) => seen.push(s),
      onProgress: (p) => progress.push(p.done),
      requestId: "req-1",
    });
    expect(seen).toEqual(["text", "vision"]);
    expect(statuses(out)).toEqual(["text:unknown_layout", "vision:ok"]);
    expect(out.outcome.status).toBe("ok");
    expect(out.outcome.method).toBe("vision");
    expect(out.outcome.statement?.lines.map((l) => l.amount_cents)).toEqual([-450, 200000, -12025]);
    expect(out.vision?.chunks).toHaveLength(1);
    expect(out.kind).toBe("bank");
    expect(out.page_summary).toEqual([
      { page: 1, lines: 3, unread: 0, kind_label: "bank", kind_mismatch: false },
    ]);
    expect(provider.requests.map((r) => r.requestId)).toEqual(["req-1"]);
    expect(progress).toEqual([0, 1]);
    expect(port.calls.extractText).toBe(1);
    expect(port.calls.renderPage).toBe(1);
  });

  it("passes null capabilities as unknown (no vision pre-check)", async () => {
    const provider = fakeProvider([{ content: visionJson() }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_NO_TABLE()), "a.pdf", {
      vision: vision(provider, null),
    });
    expect(out.outcome.method).toBe("vision");
  });

  it("assembles with options.kind over the chunk majority", async () => {
    const provider = fakeProvider([{ content: visionJson({ statement_kind: "bank" }) }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_NO_TABLE()), "a.pdf", {
      vision: vision(provider),
      kind: "card",
    });
    expect(out.kind).toBe("card");
    expect(out.outcome.statement?.lines.map((l) => l.amount_cents)).toEqual([450, -200000, 12025]);
    expect(out.page_summary?.[0].kind_mismatch).toBe(true);
  });

  it("assembles with the chunk majority when no kind is given", async () => {
    const provider = fakeProvider([{ content: visionJson({ statement_kind: "card" }) }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_NO_TABLE()), "a.pdf", {
      vision: vision(provider),
    });
    expect(out.kind).toBe("card");
    expect(out.page_summary?.[0].kind_mismatch).toBe(false);
  });

  it("keeps a text statement with a passing balance over a vision gate failure without one", async () => {
    const provider = fakeProvider([{ content: visionJson({ closing_balance: "9.99" }) }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_BALANCED_FAIL()), "a.pdf", {
      vision: vision(provider),
    });
    expect(statuses(out)).toEqual(["text:gate_failed", "vision:gate_failed"]);
    expect(out.outcome.method).toBe("text");
    const ids = (out.outcome.gate?.checks ?? []).filter((c) => !c.ok).map((c) => c.id);
    expect(ids).toEqual(["running_balance"]);
    expect(out.vision).toBeNull();
    expect(out.kind).toBeNull();
    expect(out.page_summary).toBeNull();
  });

  it("a tie in rank goes to the later (vision) step", async () => {
    const lines = [...VISION_LINES, "not an item"];
    const provider = fakeProvider([{ content: visionJson({ lines }) }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_BALANCED_FAIL()), "a.pdf", {
      vision: vision(provider),
    });
    // Both are gate_failed with a passing balance equation (rank 2).
    expect(statuses(out)).toEqual(["text:gate_failed", "vision:gate_failed"]);
    const passed = out.outcome.gate?.checks.find((c) => c.id === "balance_equation")?.ok;
    expect(passed).toBe(true);
    expect(out.outcome.method).toBe("vision");
    expect(out.vision).not.toBeNull();
  });

  it("a vision statement with a passing balance beats a text statement without one", async () => {
    const lines = [...VISION_LINES, "not an item"];
    const provider = fakeProvider([{ content: visionJson({ lines }) }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", {
      vision: vision(provider),
    });
    expect(out.outcome.status).toBe("gate_failed");
    expect(out.outcome.method).toBe("vision");
  });

  it("records a vision error and keeps the earlier text result", async () => {
    const provider = fakeProvider([{ content: "not json" }]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", {
      vision: vision(provider),
    });
    expect(out.outcome.method).toBe("text");
    expect(out.outcome.status).toBe("gate_failed");
    expect(out.steps).toEqual([
      { step: "text", status: "gate_failed", message: expect.stringMatching(/balance_equation/) },
      { step: "vision", status: "error", message: "The model did not return valid JSON." },
    ]);
    expect(out.vision).toBeNull();
  });

  it("records a vision capability error and keeps a statement-less text result", async () => {
    const provider = fakeProvider([]);
    const out = await runPdfImport(t.repos, fakePort(TEXT_NO_TABLE()), "a.pdf", {
      vision: vision(provider, ["tools"]),
    });
    expect(out.outcome.status).toBe("unknown_layout");
    expect(statuses(out)).toEqual(["text:unknown_layout", "vision:error"]);
    expect(out.steps[1].message).toMatch(/cannot read images/);
  });

  it("rethrows a vision error when no step produced an outcome (scan)", async () => {
    const provider = fakeProvider([{ content: "not json" }]);
    const port = fakePort(scanDoc());
    await expect(
      runPdfImport(t.repos, port, "a.pdf", { vision: vision(provider), ocr_installed: true }),
    ).rejects.toThrow("The model did not return valid JSON.");
    // OCR never runs once a vision step ran.
    expect(port.calls.ocr).toEqual([]);
  });

  it("reads a scan with vision and skips OCR", async () => {
    const provider = fakeProvider([{ content: visionJson() }]);
    const port = fakePort(scanDoc());
    const seen: PdfImportStep[] = [];
    const out = await runPdfImport(t.repos, port, "a.pdf", {
      vision: vision(provider),
      ocr_installed: true,
      onStep: (s) => seen.push(s),
    });
    expect(seen).toEqual(["vision"]);
    expect(statuses(out)).toEqual(["vision:ok"]);
    expect(out.outcome.method).toBe("vision");
    expect(port.calls.ocr).toEqual([]);
    expect(port.calls.extractText).toBe(1);
  });
});

describe("runPdfImport: scans without vision", () => {
  it("runs OCR for a scan when the OCR models are installed", async () => {
    const port = fakePort(scanDoc(2));
    const seen: PdfImportStep[] = [];
    const out = await runPdfImport(t.repos, port, "a.pdf", {
      ocr_installed: true,
      onStep: (s) => seen.push(s),
      onProgress: () => undefined,
    });
    expect(seen).toEqual(["ocr"]);
    expect(port.calls.ocr).toEqual([0, 1]);
    expect(out.outcome.method).toBe("ocr");
    expect(statuses(out)).toEqual([`ocr:${out.outcome.status}`]);
    expect(out.vision).toBeNull();
    expect(port.calls.extractText).toBe(1);
  });

  it("returns no_text_layer with the new message when nothing can read the scan", async () => {
    const port = fakePort(scanDoc());
    const seen: PdfImportStep[] = [];
    const out = await runPdfImport(t.repos, port, "a.pdf", { onStep: (s) => seen.push(s) });
    expect(out.outcome.status).toBe("no_text_layer");
    expect(out.outcome.statement).toBeNull();
    expect(out.outcome.status !== "ok" && out.outcome.message).toBe(
      "This PDF has no text layer (it looks scanned).",
    );
    expect(out.steps).toEqual([]);
    expect(seen).toEqual([]);
    expect(port.calls.ocr).toEqual([]);
    expect(port.calls.extractText).toBe(1);
  });

  it("treats an absent ocr_installed as false", async () => {
    const port = fakePort(scanDoc());
    const out = await runPdfImport(t.repos, port, "a.pdf");
    expect(out.outcome.status).toBe("no_text_layer");
    expect(port.calls.ocr).toEqual([]);
  });

  it("rethrows an OCR error when no step produced an outcome", async () => {
    const port = fakePort(scanDoc());
    port.ocrPage = async () => {
      throw new Error("ocr broke");
    };
    await expect(runPdfImport(t.repos, port, "a.pdf", { ocr_installed: true })).rejects.toThrow(
      "ocr broke",
    );
  });
});

describe("runPdfImport: cancel", () => {
  it("a cancelled vision reply while aborted throws PdfCancelledError", async () => {
    const ac = new AbortController();
    const provider = fakeProvider([{ cancelled: true, before: () => ac.abort() }]);
    await expect(
      runPdfImport(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", {
        vision: vision(provider),
        signal: ac.signal,
      }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
  });

  it('a PdfAiError "Cancelled" (not aborted) is a cancel, not a recorded error', async () => {
    const provider = fakeProvider([{ cancelled: true }]);
    await expect(
      runPdfImport(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", { vision: vision(provider) }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
  });

  it("any error thrown while aborted is a cancel", async () => {
    const ac = new AbortController();
    const provider = fakeProvider([
      { throws: new Error("socket closed"), before: () => ac.abort() },
    ]);
    await expect(
      runPdfImport(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", {
        vision: vision(provider),
        signal: ac.signal,
      }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
  });

  it("aborting OCR throws PdfCancelledError and stops", async () => {
    const ac = new AbortController();
    const port = fakePort(scanDoc(3), {
      onOcr: (i) => {
        if (i === 0) ac.abort();
      },
    });
    await expect(
      runPdfImport(t.repos, port, "a.pdf", { ocr_installed: true, signal: ac.signal }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
    expect(port.calls.ocr).toEqual([0]);
  });

  it("drops a result that arrives after the abort", async () => {
    const ac = new AbortController();
    const port = fakePort(scanDoc(1), { onOcr: () => ac.abort() });
    await expect(
      runPdfImport(t.repos, port, "a.pdf", { ocr_installed: true, signal: ac.signal }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
    expect(port.calls.ocr).toEqual([0]);
  });
});

describe("readPdfAgain", () => {
  async function textRun(doc: PdfTextDocument): Promise<PdfImportRun> {
    return runPdfImport(t.repos, fakePort(doc), "a.pdf");
  }

  it("with vision, runs only the vision step and takes a better new result", async () => {
    const previous = await textRun(TEXT_UNBALANCED());
    const port = fakePort(TEXT_UNBALANCED());
    const provider = fakeProvider([{ content: visionJson() }]);
    const seen: PdfImportStep[] = [];
    const out = await readPdfAgain(t.repos, port, "a.pdf", previous, {
      vision: vision(provider),
      onStep: (s) => seen.push(s),
    });
    expect(seen).toEqual(["vision"]);
    expect(statuses(out)).toEqual(["vision:ok"]);
    expect(out.outcome.method).toBe("vision");
    expect(out.kind).toBe("bank");
    expect(out.vision).not.toBeNull();
    expect(provider.requests).toHaveLength(1);
    expect(port.calls.extractText).toBe(1);
  });

  it("with vision, keeps a previous result that ranks higher", async () => {
    const previous = await textRun(TEXT_OK());
    const provider = fakeProvider([{ content: visionJson({ closing_balance: "9.99" }) }]);
    const out = await readPdfAgain(t.repos, fakePort(TEXT_OK()), "a.pdf", previous, {
      vision: vision(provider),
    });
    expect(provider.requests).toHaveLength(1);
    expect(out.outcome).toBe(previous.outcome);
    expect(out.vision).toBeNull();
    expect(statuses(out)).toEqual(["vision:gate_failed"]);
  });

  it("with vision, a tie in rank goes to the new result", async () => {
    const previous = await textRun(TEXT_UNBALANCED());
    const provider = fakeProvider([{ content: visionJson({ closing_balance: "9.99" }) }]);
    const out = await readPdfAgain(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", previous, {
      vision: vision(provider),
    });
    expect(out.outcome.status).toBe("gate_failed");
    expect(out.outcome.method).toBe("vision");
  });

  it("with vision, a vision error is recorded and the previous result kept", async () => {
    const previous = await textRun(TEXT_UNBALANCED());
    const provider = fakeProvider([{ content: "not json" }]);
    const out = await readPdfAgain(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", previous, {
      vision: vision(provider),
    });
    expect(out.outcome).toBe(previous.outcome);
    expect(statuses(out)).toEqual(["vision:error"]);
  });

  it("with vision, a cancel throws PdfCancelledError", async () => {
    const previous = await textRun(TEXT_UNBALANCED());
    const provider = fakeProvider([{ cancelled: true }]);
    await expect(
      readPdfAgain(t.repos, fakePort(TEXT_UNBALANCED()), "a.pdf", previous, {
        vision: vision(provider),
      }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
  });

  it("without vision, runs the whole automatic read again", async () => {
    const previous = await textRun(TEXT_UNBALANCED());
    const port = fakePort(scanDoc(1));
    const seen: PdfImportStep[] = [];
    const out = await readPdfAgain(t.repos, port, "a.pdf", previous, {
      vision: null,
      ocr_installed: true,
      onStep: (s) => seen.push(s),
    });
    expect(seen).toEqual(["ocr"]);
    expect(out.outcome.method).toBe("ocr");
    expect(port.calls.ocr).toEqual([0]);
    expect(port.calls.extractText).toBe(1);
  });
});

describe("reassembleRun", () => {
  it("flips a vision run's kind locally, with no model or port calls", async () => {
    const provider = fakeProvider([{ content: visionJson({ statement_kind: "bank" }) }]);
    const port = fakePort(TEXT_NO_TABLE());
    const bank = await runPdfImport(t.repos, port, "a.pdf", { vision: vision(provider) });
    expect(bank.kind).toBe("bank");
    const before = { requests: provider.requests.length, ...port.calls, ocr: [...port.calls.ocr] };

    const card = reassembleRun(bank, "card");
    expect(card).not.toBe(bank);
    expect(card.kind).toBe("card");
    expect(card.vision).toBe(bank.vision);
    expect(card.steps).toEqual(bank.steps);
    expect(card.outcome.statement?.lines.map((l) => l.amount_cents)).toEqual([450, -200000, 12025]);
    expect(card.page_summary?.[0]).toMatchObject({ kind_label: "bank", kind_mismatch: true });
    expect(bank.kind).toBe("bank");
    expect(provider.requests.length).toBe(before.requests);
    expect(port.calls).toEqual({
      extractText: before.extractText,
      renderPage: before.renderPage,
      ocr: before.ocr,
    });
  });

  it("returns a non-vision run unchanged", async () => {
    const textOnly = await runPdfImport(t.repos, fakePort(TEXT_OK()), "a.pdf");
    expect(reassembleRun(textOnly, "card")).toBe(textOnly);
  });
});
