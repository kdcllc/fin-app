// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LlmChatRequest,
  LlmChatResult,
  LlmModelInfo,
  LlmProvider,
  PdfPort,
  PdfTextDocument,
  PdfTextPage,
  Repositories,
} from "../src/core";
import { StatementsPage, type LlmConfig } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

const aiSettings = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return { ...actual, loadAiSettings: aiSettings.load };
});
vi.mock("../src/llm-bridge", () => ({
  llmStatus: vi.fn(async () => ({
    reachable: true,
    version: "0",
    baseUrl: "http://x",
    localOnly: "on",
    error: null,
  })),
  llmListModels: vi.fn(async () => []),
  hardwareProfile: vi.fn(async () => {
    throw new Error("no hardware probe in tests");
  }),
  createOllamaProvider: vi.fn(() => ({
    chat: async () => ({ message: { role: "assistant", content: "" }, cancelled: false }),
    cancel: async () => undefined,
  })),
}));

/** An installed local model with the vision capability. */
function visionModel(name: string): LlmModelInfo {
  return {
    name,
    digest: name,
    sizeBytes: 1,
    capabilities: ["completion", "vision"],
    contextLength: null,
    parameterSize: null,
    quantization: null,
    family: null,
    license: null,
    remote: false,
  };
}

const PDF_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/statements/pdf");
function loadRuns(name: string): PdfTextDocument {
  return JSON.parse(readFileSync(resolve(PDF_DIR, `${name}.runs.json`), "utf8")) as PdfTextDocument;
}

const SCAN3: PdfTextDocument = { ...loadRuns("bank-columns-scan"), page_count: 3 };
const SCAN4: PdfTextDocument = { ...loadRuns("bank-columns-scan"), page_count: 4 };
const DOCS: Record<string, PdfTextDocument> = {
  "/fx/scan3.pdf": SCAN3,
  "/fx/scan4.pdf": SCAN4,
  "/fx/scan1.pdf": loadRuns("bank-columns-scan"),
  "/fx/bad-total.pdf": loadRuns("bank-columns-bad-total"),
};
const OCR_PAGES = loadRuns("bank-columns").pages;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolveFn!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolveFn = r;
  });
  return { promise, resolve: resolveFn };
}

interface FakePort extends PdfPort {
  ocrCalls: number[];
  pending: Deferred<PdfTextPage>[];
}
function fakePort(ocrInstalled = true): FakePort {
  const port: FakePort = {
    ocrCalls: [],
    pending: [],
    async extractText(path) {
      const doc = DOCS[path];
      if (doc === undefined) throw new Error(`no fixture ${path}`);
      return doc;
    },
    async renderPage() {
      return new Uint8Array([1]);
    },
    ocrPage(_path, pageIndex) {
      port.ocrCalls.push(pageIndex);
      const d = deferred<PdfTextPage>();
      port.pending.push(d);
      return d.promise;
    },
    async ocrStatus() {
      return { installed: ocrInstalled, dir: "/m", models: [] };
    },
  };
  return port;
}

interface HangingProvider extends LlmProvider {
  cancelled: string[];
  requests: LlmChatRequest[];
  replies: Deferred<LlmChatResult>[];
}
function hangingProvider(): HangingProvider {
  const p: HangingProvider = {
    cancelled: [],
    requests: [],
    replies: [],
    chat(req: LlmChatRequest) {
      p.requests.push(req);
      const d = deferred<LlmChatResult>();
      p.replies.push(d);
      return d.promise;
    },
    async cancel(id: string) {
      p.cancelled.push(id);
    },
  } as HangingProvider;
  return p;
}

let t: TestDb;
let nextPath: string | null;

function renderPage(
  port: PdfPort,
  llm: LlmConfig | null | undefined,
  extra: { repos?: Repositories; active?: boolean } = {},
) {
  const ui = (active: boolean | undefined) => (
    <StatementsPage
      repos={extra.repos ?? t.repos}
      pickStatementPath={async () => nextPath}
      pdfPort={port}
      {...(llm !== undefined ? { llm } : {})}
      {...(active !== undefined ? { active } : {})}
    />
  );
  const result = render(ui(extra.active));
  return { ...result, rerenderActive: (a: boolean) => result.rerender(ui(a)) };
}

async function choose(user: ReturnType<typeof userEvent.setup>, path: string) {
  nextPath = path;
  // Once a file is open, the overview card's Change file… replaces the first-file card.
  const first = screen.queryByRole("button", { name: "Choose statement file…" });
  await user.click(first ?? screen.getByRole("button", { name: "Change file…" }));
}

/** Lets every pending promise chain and timer-0 callback finish; for "nothing else happens" checks. */
async function settle() {
  await act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

beforeEach(async () => {
  t = openTestDb();
  nextPath = null;
  aiSettings.load.mockReset();
  aiSettings.load.mockResolvedValue({ primaryModel: "", baseUrl: "http://x" });
  const llmBridge = await import("../src/llm-bridge");
  vi.mocked(llmBridge.llmListModels).mockReset();
  vi.mocked(llmBridge.llmListModels).mockImplementation(async () => []);
});

const SCAN_REASON = "This PDF has no text layer (it looks scanned).";

afterEach(() => {
  vi.useRealTimers();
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

describe("Statements PDF progress, cancel and guidance", () => {
  it("shows OCR page progress of the automatic run, and Cancel stops further ocrPage calls", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan3.pdf");

    await screen.findByText(/Running OCR — page 1 of 3/);
    expect(port.ocrCalls).toEqual([0]);
    // while reading, Read again, the details and the account picker are hidden
    expect(screen.queryByRole("button", { name: "Read again" })).toBeNull();
    expect(screen.queryByLabelText("Import into")).toBeNull();

    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await screen.findByText(/Running OCR — page 2 of 3/);
    expect(port.ocrCalls).toEqual([0, 1]);

    await user.click(screen.getByRole("button", { name: "Cancel reading statement" }));
    await act(async () => port.pending[1].resolve(OCR_PAGES[0]));
    expect(await screen.findByText("Reading was cancelled.")).toBeTruthy();
    expect(port.ocrCalls).toEqual([0, 1]);
    expect(screen.queryByText(/Running OCR/)).toBeNull();
    // nothing was read before this run, so there is still no statement
    expect(screen.queryByText("No statement could be read from this PDF.")).toBeNull();
    expect(screen.queryByLabelText("Import into")).toBeNull();
    expect(screen.getByRole("button", { name: "Read again" })).toBeTruthy();
    expect(screen.queryByText("OCR", { selector: ".statements-flag" })).toBeNull();
  });

  it("Cancel during Read again keeps the previous result", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan1.pdf");
    await screen.findByText(/Running OCR — page 1 of 1/);
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await screen.findByText("OCR", { selector: ".statements-flag" });
    await screen.findByText(/14 transactions · Balances match/);

    await user.click(screen.getByRole("button", { name: "Read again" }));
    await screen.findByText(/Running OCR — page 1 of 1/);
    await user.click(screen.getByRole("button", { name: "Cancel reading statement" }));
    await act(async () => port.pending[1].resolve(OCR_PAGES[0]));
    expect(
      await screen.findByText("Reading was cancelled. The earlier result was kept."),
    ).toBeTruthy();
    expect(port.ocrCalls).toEqual([0, 0]);
    expect(screen.getByText("OCR", { selector: ".statements-flag" })).toBeTruthy();
    expect(screen.getByText(/14 transactions · Balances match/)).toBeTruthy();
    expect(screen.getByText("2025-03-01 – 2025-03-31")).toBeTruthy();
  });

  it("treats an OCR run whose last page resolves after Cancel as cancelled", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan1.pdf");
    await screen.findByText(/Running OCR — page 1 of 1/);
    await user.click(screen.getByRole("button", { name: "Cancel reading statement" }));
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    expect(await screen.findByText("Reading was cancelled.")).toBeTruthy();
    expect(screen.queryByText("OCR", { selector: ".statements-flag" })).toBeNull();
    expect(screen.queryByText(/Balances match/)).toBeNull();
  });

  it("shows the elapsed time as m:ss while busy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan3.pdf");
    const line = await screen.findByText(/Running OCR — page 1 of 3/);
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).not.toMatch(/\d:\d\d/);
    expect(line.parentElement?.textContent).toMatch(/0:0[01]Cancel$/);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(65_000);
    });
    expect(screen.getByText(/Running OCR — page 1 of 3/).parentElement?.textContent).toMatch(
      /1:0[4-9]Cancel$/,
    );
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("shows 'Reading the text layer…' while the text parser runs", async () => {
    const user = userEvent.setup();
    const gate = deferred<null>();
    const pdfLayouts = Object.assign(Object.create(t.repos.pdfLayouts), {
      findByFingerprint: () => gate.promise,
    });
    renderPage(fakePort(), null, { repos: { ...t.repos, pdfLayouts } });
    await choose(user, "/fx/bad-total.pdf");
    const line = await screen.findByText("Reading the text layer…");
    expect(line.getAttribute("role")).toBe("status");
    expect(screen.queryByRole("button", { name: "Cancel reading statement" })).toBeNull();
    await act(async () => gate.resolve(null));
    await screen.findByLabelText("Balance checks");
    expect(screen.queryByText("Reading the text layer…")).toBeNull();
  });

  it("shows vision part N of M", async () => {
    const user = userEvent.setup();
    const provider = hangingProvider();
    renderPage(fakePort(), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/scan4.pdf");
    await screen.findByText(/Reading pages with the vision model — part 1 of 2/);
    expect(provider.requests).toHaveLength(1);
    // still reading: the details with the method are not shown yet
    expect(screen.queryByText("Details")).toBeNull();
  });

  it("Cancel of a multi-chunk vision read cancels the base and every chunk request id", async () => {
    const user = userEvent.setup();
    const provider = hangingProvider();
    renderPage(fakePort(), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/scan4.pdf");
    await screen.findByText(/part 1 of 2/);
    const chunkId = provider.requests[0].requestId as string;
    expect(chunkId).toMatch(/^statements-pdf-\d+-1$/);
    const base = chunkId.slice(0, -"-1".length);
    await user.click(screen.getByRole("button", { name: "Cancel reading statement" }));
    expect([...provider.cancelled].sort()).toEqual([base, `${base}-1`, `${base}-2`].sort());
    await act(async () =>
      provider.replies[0].resolve({ message: { role: "assistant", content: "" }, cancelled: true }),
    );
    expect(await screen.findByText("Reading was cancelled.")).toBeTruthy();
    expect(provider.requests).toHaveLength(1);
  });

  it("ignores a stale run: a newer PDF wins over an older read still in flight", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan3.pdf");
    await screen.findByText(/Running OCR — page 1 of 3/);
    await choose(user, "/fx/bad-total.pdf");
    await screen.findByLabelText("Balance checks");
    expect(screen.getByText("bad-total.pdf")).toBeTruthy();
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await settle();
    expect(port.ocrCalls).toEqual([0]);
    expect(screen.queryByText(/Running OCR/)).toBeNull();
    expect(screen.queryByText("OCR", { selector: ".statements-flag" })).toBeNull();
    expect(screen.queryByText(/Reading was cancelled/)).toBeNull();
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
  });

  it("re-probes on false to true without resetting the chosen file or outcome", async () => {
    const user = userEvent.setup();
    const llmBridge = await import("../src/llm-bridge");
    const { rerenderActive } = renderPage(fakePort(), undefined, { active: true });
    rerenderActive(false);
    await choose(user, "/fx/bad-total.pdf");
    await screen.findByLabelText("Balance checks");
    expect(await screen.findByText("No AI model installed")).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Savings R" })).toBeNull();
    const loads = aiSettings.load.mock.calls.length;

    const root = await t.repos.ledger.getSystemAccount("root_asset");
    await t.repos.ledger.insertAccount({
      name: "Savings R",
      type: "ASSET",
      subtype: "bank",
      parent_id: (root as { id: number }).id,
    });
    aiSettings.load.mockResolvedValue({ primaryModel: "qwen", baseUrl: "http://x" });
    vi.mocked(llmBridge.llmListModels).mockImplementation(async () => [visionModel("qwen")]);
    rerenderActive(true);

    expect(await screen.findByRole("option", { name: "Savings R" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("No AI model installed")).toBeNull());
    expect(aiSettings.load.mock.calls.length).toBe(loads + 1);
    expect(screen.getByText("bad-total.pdf")).toBeTruthy();
    expect(screen.getByLabelText("Balance checks")).toBeTruthy();
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
  });

  it("defers the active-refresh while a PDF run is busy, then runs it when the run ends", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    const { rerenderActive } = renderPage(port, undefined, { active: true });
    await choose(user, "/fx/scan1.pdf");
    await screen.findByText(/Running OCR — page 1 of 1/);

    const root = await t.repos.ledger.getSystemAccount("root_asset");
    await t.repos.ledger.insertAccount({
      name: "Deferred Sav",
      type: "ASSET",
      subtype: "bank",
      parent_id: (root as { id: number }).id,
    });
    const loads = aiSettings.load.mock.calls.length;
    const listSpy = vi.spyOn(t.repos.ledger, "listAccounts");
    rerenderActive(false);
    rerenderActive(true);
    await settle();
    expect(aiSettings.load.mock.calls.length).toBe(loads);
    expect(listSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: "Deferred Sav" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Cancel reading statement" }));
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await screen.findByText("Reading was cancelled.");
    // no statement is open, so the picker is not shown; the reload itself is the outcome
    await waitFor(() => expect(listSpy).toHaveBeenCalled());
    await waitFor(() => expect(aiSettings.load.mock.calls.length).toBe(loads + 1));
  });

  it("keeps OCR running while inactive and shows its progress when re-activated", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    const { rerenderActive } = renderPage(port, null, { active: true });
    await choose(user, "/fx/scan3.pdf");
    await screen.findByText(/Running OCR — page 1 of 3/);
    expect(port.ocrCalls).toEqual([0]);

    rerenderActive(false);
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await waitFor(() => expect(port.ocrCalls).toEqual([0, 1]));

    rerenderActive(true);
    expect(await screen.findByText(/Running OCR — page 2 of 3/)).toBeTruthy();
    expect(port.ocrCalls).toEqual([0, 1]);

    await act(async () => port.pending[1].resolve(OCR_PAGES[0]));
    await waitFor(() => expect(port.pending).toHaveLength(3));
    await act(async () => port.pending[2].resolve(OCR_PAGES[0]));
    expect(await screen.findByText("OCR", { selector: ".statements-flag" })).toBeTruthy();
    expect(port.ocrCalls).toEqual([0, 1, 2]);
    expect(screen.queryByText(/Reading was cancelled/)).toBeNull();
    expect(await screen.findByText("OCR", { selector: ".statements-flag" })).toBeTruthy();
  });

  it("does not load AI settings until a PDF is opened (CSV/OFX never probe)", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(), undefined, { active: true });
    await settle();
    expect(aiSettings.load).not.toHaveBeenCalled();
    await choose(user, "/fx/bad-total.pdf");
    await screen.findByLabelText("Balance checks");
    expect(aiSettings.load).toHaveBeenCalledTimes(1);
  });

  it("guides to a vision model when the chosen model cannot read images", async () => {
    const user = userEvent.setup();
    const provider = hangingProvider();
    renderPage(fakePort(), { provider, model: "m", capabilities: ["completion"] });
    await choose(user, "/fx/bad-total.pdf");
    expect(await screen.findByText("m can't read statement pages")).toBeTruthy();
    expect(screen.getByText(/PDF statements need a model that reads images/)).toBeTruthy();
    expect(screen.getByText("ollama pull qwen3.5:9b")).toBeTruthy();
    expect(provider.requests).toHaveLength(0);
    // the text layer can still be read again
    expect((screen.getByRole("button", { name: "Read again" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("explains that Ollama isn't running when it cannot be reached", async () => {
    const user = userEvent.setup();
    const llmBridge = await import("../src/llm-bridge");
    vi.mocked(llmBridge.llmStatus).mockImplementationOnce(async () => {
      throw { kind: "unreachable", message: "connection refused" };
    });
    aiSettings.load.mockResolvedValue({ primaryModel: "qwen", baseUrl: "http://x" });
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    expect(await screen.findByText("Ollama isn't running")).toBeTruthy();
    expect(screen.getByText(/\(connection refused\)/)).toBeTruthy();
  });

  it("points a scan without OCR models to the OCR download", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(false), null);
    await choose(user, "/fx/scan1.pdf");
    expect(await screen.findByText(SCAN_REASON)).toBeTruthy();
    expect(
      screen.getByText(/This PDF is a scan: you can also download the OCR models in Settings/),
    ).toBeTruthy();
    // nothing can be read again until the models are installed
    expect(screen.queryByRole("button", { name: "Read again" })).toBeNull();
  });

  it("aborts an OCR run on unmount: no further ocrPage calls, no console errors", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const port = fakePort();
      const view = renderPage(port, null);
      await choose(user, "/fx/scan3.pdf");
      await screen.findByText(/Running OCR — page 1 of 3/);
      view.unmount();
      await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
      await settle();
      expect(port.ocrCalls).toEqual([0]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("calls provider.cancel on unmount during a vision run", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const provider = hangingProvider();
      const view = renderPage(fakePort(), { provider, model: "m", capabilities: null });
      await choose(user, "/fx/bad-total.pdf");
      await screen.findByText(/Reading pages with the vision model/);
      const id = provider.requests[0].requestId;
      view.unmount();
      expect(provider.cancelled).toContain(id);
      await act(async () =>
        provider.replies[0].resolve({
          message: { role: "assistant", content: "" },
          cancelled: true,
        }),
      );
      await settle();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("uses statementsModel when set, falls back to primaryModel, and guides when neither is set", async () => {
    const user = userEvent.setup();
    const llmBridge = await import("../src/llm-bridge");
    vi.mocked(llmBridge.llmListModels).mockImplementation(async () => [
      visionModel("ask-m"),
      visionModel("stmt-m"),
    ]);
    const seen: string[] = [];
    vi.mocked(llmBridge.createOllamaProvider).mockImplementation(
      () =>
        ({
          chat: async (req: LlmChatRequest) => {
            seen.push(req.model);
            return { message: { role: "assistant", content: "" }, cancelled: false };
          },
          cancel: async () => undefined,
        }) as unknown as LlmProvider,
    );

    // neither set: the setup guidance names the installed vision model
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    expect(await screen.findByText("Choose a Statements model")).toBeTruthy();
    expect(seen).toEqual([]);
    cleanup();

    // statementsModel wins over primaryModel; vision runs automatically
    aiSettings.load.mockResolvedValue({
      primaryModel: "ask-m",
      statementsModel: "stmt-m",
      baseUrl: "http://x",
    });
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    await vi.waitFor(() => expect(seen).toContain("stmt-m"));
    expect(seen).not.toContain("ask-m");
    cleanup();

    // fallback to primaryModel
    seen.length = 0;
    aiSettings.load.mockResolvedValue({ primaryModel: "ask-m", baseUrl: "http://x" });
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    await vi.waitFor(() => expect(seen).toContain("ask-m"));
  });
});
