// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LlmChatRequest,
  LlmChatResult,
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
  llmListModels: vi.fn(async () => []),
  createOllamaProvider: vi.fn(() => ({
    chat: async () => ({ message: { role: "assistant", content: "" }, cancelled: false }),
    cancel: async () => undefined,
  })),
}));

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
function fakePort(): FakePort {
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
      return { installed: true, dir: "/m", models: [] };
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
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  t = openTestDb();
  nextPath = null;
  aiSettings.load.mockReset();
  aiSettings.load.mockResolvedValue({ primaryModel: "", baseUrl: "http://x" });
});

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
  it("shows OCR page progress, and Cancel stops further ocrPage calls keeping the previous outcome", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan3.pdf");
    await screen.findByText("This PDF has no text layer (it is probably a scan).");
    await user.click(screen.getByRole("button", { name: "Try OCR" }));

    await screen.findByText(/Running OCR — page 1 of 3/);
    expect(port.ocrCalls).toEqual([0]);
    expect((screen.getByRole("button", { name: "Try OCR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.queryByRole("button", { name: "Learn layout with AI" }) as HTMLButtonElement | null)
        ?.disabled ?? true,
    ).toBe(true);

    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await screen.findByText(/Running OCR — page 2 of 3/);
    expect(port.ocrCalls).toEqual([0, 1]);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => port.pending[1].resolve(OCR_PAGES[0]));
    expect(await screen.findByText("Cancelled")).toBeTruthy();
    expect(port.ocrCalls).toEqual([0, 1]);
    expect(screen.queryByText(/Running OCR/)).toBeNull();
    // previous outcome kept: still the no-text-layer scan, extraction method unchanged
    expect(screen.getByText("This PDF has no text layer (it is probably a scan).")).toBeTruthy();
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
  });

  it("treats an OCR run whose last page resolves after Cancel as cancelled", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan1.pdf");
    await screen.findByText("This PDF has no text layer (it is probably a scan).");
    await user.click(screen.getByRole("button", { name: "Try OCR" }));
    await screen.findByText(/Running OCR — page 1 of 1/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    expect(await screen.findByText("Cancelled")).toBeTruthy();
    expect(screen.getByText("Text", { selector: ".statements-flag" })).toBeTruthy();
    expect(screen.queryByText("OCR", { selector: ".statements-flag" })).toBeNull();
  });

  it("shows the elapsed time as m:ss while busy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const port = fakePort();
    renderPage(port, null);
    await choose(user, "/fx/scan3.pdf");
    await screen.findByText("This PDF has no text layer (it is probably a scan).");
    await user.click(screen.getByRole("button", { name: "Try OCR" }));
    const line = await screen.findByText(/Running OCR — page 1 of 3/);
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).not.toMatch(/\d:\d\d/);
    expect(line.parentElement?.textContent).toMatch(/0:0[01]$/);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(65_000);
    });
    expect(screen.getByText(/Running OCR — page 1 of 3/).parentElement?.textContent).toMatch(
      /1:0[4-9]$/,
    );
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("shows 'Learning layout with AI…' while learnPdfLayout is pending", async () => {
    const user = userEvent.setup();
    const provider = hangingProvider();
    renderPage(fakePort(), { provider, model: "m", capabilities: null });
    await choose(user, "/fx/bad-total.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    const line = await screen.findByText(/Learning layout with AI…/);
    expect(line.getAttribute("role")).toBe("status");
    expect(provider.requests).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("shows vision part N of M", async () => {
    const user = userEvent.setup();
    const provider = hangingProvider();
    renderPage(fakePort(), { provider, model: "m", capabilities: ["vision"] });
    await choose(user, "/fx/scan4.pdf");
    await user.click(await screen.findByRole("button", { name: "Try vision model" }));
    await screen.findByText(/Reading pages with the vision model — part 1 of 2/);
    expect(provider.requests).toHaveLength(1);
  });

  it("re-loads on false to true without resetting the chosen file or outcome", async () => {
    const user = userEvent.setup();
    const { rerenderActive } = renderPage(fakePort(), undefined, { active: true });
    rerenderActive(false);
    await choose(user, "/fx/bad-total.pdf");
    await screen.findByLabelText("Balance checks");
    expect(screen.queryByRole("button", { name: "Learn layout with AI" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Savings R" })).toBeNull();

    const root = await t.repos.ledger.getSystemAccount("root_asset");
    await t.repos.ledger.insertAccount({
      name: "Savings R",
      type: "ASSET",
      subtype: "bank",
      parent_id: (root as { id: number }).id,
    });
    aiSettings.load.mockResolvedValue({ primaryModel: "qwen", baseUrl: "http://x" });
    rerenderActive(true);

    expect(await screen.findByRole("option", { name: "Savings R" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Learn layout with AI" })).toBeTruthy();
    expect(screen.getByText("bad-total.pdf")).toBeTruthy();
    expect(screen.getByLabelText("Balance checks")).toBeTruthy();
  });

  it("defers the active-refresh while a PDF run is busy, then runs it when the run ends", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    const { rerenderActive } = renderPage(port, undefined, { active: true });
    await choose(user, "/fx/scan1.pdf");
    await screen.findByText("This PDF has no text layer (it is probably a scan).");
    await user.click(screen.getByRole("button", { name: "Try OCR" }));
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
    await flush();
    await flush();
    expect(aiSettings.load.mock.calls.length).toBe(loads);
    expect(listSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: "Deferred Sav" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await screen.findByText("Cancelled");
    await screen.findByRole("option", { name: "Deferred Sav" });
    expect(listSpy).toHaveBeenCalled();
  });

  it("keeps OCR running while inactive and shows its progress when re-activated", async () => {
    const user = userEvent.setup();
    const port = fakePort();
    const { rerenderActive } = renderPage(port, null, { active: true });
    await choose(user, "/fx/scan3.pdf");
    await screen.findByText("This PDF has no text layer (it is probably a scan).");
    await user.click(screen.getByRole("button", { name: "Try OCR" }));
    await screen.findByText(/Running OCR — page 1 of 3/);
    expect(port.ocrCalls).toEqual([0]);

    rerenderActive(false);
    await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
    await flush();
    expect(port.ocrCalls).toEqual([0, 1]);

    rerenderActive(true);
    expect(await screen.findByText(/Running OCR — page 2 of 3/)).toBeTruthy();
    expect(port.ocrCalls).toEqual([0, 1]);

    await act(async () => port.pending[1].resolve(OCR_PAGES[0]));
    await flush();
    await act(async () => port.pending[2].resolve(OCR_PAGES[0]));
    await flush();
    expect(port.ocrCalls).toEqual([0, 1, 2]);
    expect(screen.queryByText("Cancelled")).toBeNull();
    expect(await screen.findByText("OCR", { selector: ".statements-flag" })).toBeTruthy();
  });

  it("does not load AI settings twice when mounted active", async () => {
    renderPage(fakePort(), undefined, { active: true });
    await flush();
    await flush();
    expect(aiSettings.load).toHaveBeenCalledTimes(1);
  });

  it("hints at Learn layout with AI for a text-layer failure when a model is configured", async () => {
    const user = userEvent.setup();
    const provider = hangingProvider();
    renderPage(fakePort(), { provider, model: "m", capabilities: null });
    await choose(user, "/fx/bad-total.pdf");
    const hint = await screen.findByText(/Learn layout with AI is the recommended retry/);
    expect(hint.textContent).toMatch(/Try OCR is for scanned PDFs/);
    expect(screen.getByRole("button", { name: "Try OCR" }).getAttribute("title")).toBe(
      "For scanned PDFs",
    );
  });

  it("points to Settings when no model is configured and the PDF has a text layer", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(), null);
    await choose(user, "/fx/bad-total.pdf");
    const hint = await screen.findByText(/Settings → AI assistant to use Learn layout with AI/);
    expect(hint.textContent).toMatch(/Try OCR is for scanned PDFs/);
    expect(screen.queryByText(/Learn layout with AI is the recommended retry/)).toBeNull();
  });

  it("recommends OCR for a scan (no text layer)", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(), null);
    await choose(user, "/fx/scan1.pdf");
    expect(await screen.findByText(/Try OCR is the recommended retry/)).toBeTruthy();
    expect(screen.queryByText(/Learn layout with AI/)).toBeNull();
  });

  it("aborts an OCR run on unmount: no further ocrPage calls, no console errors", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const port = fakePort();
      const view = renderPage(port, null);
      await choose(user, "/fx/scan3.pdf");
      await screen.findByText("This PDF has no text layer (it is probably a scan).");
      await user.click(screen.getByRole("button", { name: "Try OCR" }));
      await screen.findByText(/Running OCR — page 1 of 3/);
      view.unmount();
      await act(async () => port.pending[0].resolve(OCR_PAGES[0]));
      await flush();
      expect(port.ocrCalls).toEqual([0]);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("calls provider.cancel on unmount during an LLM run", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      const provider = hangingProvider();
      const view = renderPage(fakePort(), { provider, model: "m", capabilities: null });
      await choose(user, "/fx/bad-total.pdf");
      await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
      await screen.findByText(/Learning layout with AI…/);
      const id = provider.requests[0].requestId;
      view.unmount();
      expect(provider.cancelled).toEqual([id]);
      await act(async () =>
        provider.replies[0].resolve({
          message: { role: "assistant", content: "" },
          cancelled: true,
        }),
      );
      await flush();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("uses statementsModel when set, falls back to primaryModel, and errors when neither is set", async () => {
    const user = userEvent.setup();
    const llmBridge = await import("../src/llm-bridge");
    const listModels = vi.mocked(llmBridge.llmListModels);
    const asked: string[] = [];
    listModels.mockImplementation(async () => {
      asked.push("list");
      return [];
    });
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

    // neither set: the new error
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    expect(await screen.findByText("Choose a Statements model in Settings → AI.")).toBeTruthy();
    cleanup();

    // statementsModel wins over primaryModel
    aiSettings.load.mockResolvedValue({
      primaryModel: "ask-m",
      statementsModel: "stmt-m",
      baseUrl: "http://x",
    });
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    await vi.waitFor(() => expect(seen).toContain("stmt-m"));
    expect(seen).not.toContain("ask-m");
    cleanup();

    // fallback to primaryModel
    seen.length = 0;
    aiSettings.load.mockResolvedValue({ primaryModel: "ask-m", baseUrl: "http://x" });
    renderPage(fakePort(), undefined, { active: true });
    await choose(user, "/fx/bad-total.pdf");
    await user.click(await screen.findByRole("button", { name: "Learn layout with AI" }));
    await vi.waitFor(() => expect(seen).toContain("ask-m"));
  });
});
