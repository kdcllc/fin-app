import { describe, expect, it } from "vitest";
import {
  PdfAiError,
  PdfCancelledError,
  extractPdfStatement,
  extractPdfWithVision,
  type PdfPort,
  type PdfProgress,
  type PdfTextDocument,
  type PdfTextPage,
} from "../../src/core";
import type { Repositories } from "../../src/core";
import type { LlmChatResult, LlmProvider } from "../../src/core/llm-types";

const repos = {
  pdfLayouts: { findByFingerprint: async () => null },
} as unknown as Repositories;

function page(index: number): PdfTextPage {
  return { index, width: 600, height: 800, runs: [] };
}

function doc(pageCount: number): PdfTextDocument {
  return {
    page_count: pageCount,
    pages: Array.from({ length: pageCount }, (_, i) => page(i)),
    has_text_layer: true,
    sha256: "0".repeat(64),
  };
}

function fakePort(pageCount: number, onOcr?: (i: number) => void): PdfPort & { ocr: number[] } {
  const ocr: number[] = [];
  return {
    ocr,
    async extractText() {
      return doc(pageCount);
    },
    async renderPage() {
      return new Uint8Array([1, 2, 3]);
    },
    async ocrPage(_p, i) {
      ocr.push(i);
      onOcr?.(i);
      return page(i);
    },
    async ocrStatus() {
      return { installed: true, dir: "", models: [] };
    },
  };
}

const REPLY = JSON.stringify({
  period_start: null,
  period_end: null,
  opening_balance: null,
  closing_balance: null,
  statement_kind: "bank",
  lines: [],
});

function provider(): LlmProvider {
  return {
    async chat(): Promise<LlmChatResult> {
      return { message: { role: "assistant", content: REPLY }, cancelled: false };
    },
    async cancel() {},
  };
}

describe("OCR progress and cancel", () => {
  it("exports the new names from core", () => {
    expect(new PdfCancelledError().message).toBe("Cancelled");
    expect(new PdfCancelledError().name).toBe("PdfCancelledError");
  });

  it("reports 0/3..3/3 for a 3-page OCR run", async () => {
    const seen: PdfProgress[] = [];
    await extractPdfStatement(repos, fakePort(3), "a.pdf", {
      method: "ocr",
      onProgress: (p) => seen.push(p),
    });
    expect(seen).toEqual([0, 1, 2, 3].map((done) => ({ stage: "ocr", done, total: 3 })));
  });

  it("aborting after page 1 throws PdfCancelledError and skips later pages", async () => {
    const ac = new AbortController();
    const port = fakePort(3, (i) => {
      if (i === 0) ac.abort();
    });
    await expect(
      extractPdfStatement(repos, port, "a.pdf", { method: "ocr", signal: ac.signal }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
    expect(port.ocr).toEqual([0]);
  });

  it("aborting before start calls ocrPage zero times", async () => {
    const ac = new AbortController();
    ac.abort();
    const port = fakePort(3);
    await expect(
      extractPdfStatement(repos, port, "a.pdf", { method: "ocr", signal: ac.signal }),
    ).rejects.toBeInstanceOf(PdfCancelledError);
    expect(port.ocr).toEqual([]);
  });

  it("text path never calls onProgress", async () => {
    const seen: PdfProgress[] = [];
    await extractPdfStatement(repos, fakePort(3), "a.pdf", {
      onProgress: (p) => seen.push(p),
    });
    expect(seen).toEqual([]);
  });

  it("a throwing onProgress does not fail the OCR run", async () => {
    const port = fakePort(2);
    await extractPdfStatement(repos, port, "a.pdf", {
      method: "ocr",
      onProgress: () => {
        throw new Error("boom");
      },
    });
    expect(port.ocr).toEqual([0, 1]);
  });
});

describe("vision progress", () => {
  it("reports 0/2, 1/2, 2/2 over two chunks", async () => {
    const seen: PdfProgress[] = [];
    await extractPdfWithVision(provider(), "m", fakePort(4), doc(4), "a.pdf", {
      onProgress: (p) => seen.push(p),
    });
    expect(seen).toEqual([0, 1, 2].map((done) => ({ stage: "vision", done, total: 2 })));
  });

  it("a throwing onProgress does not fail the vision run", async () => {
    await expect(
      extractPdfWithVision(provider(), "m", fakePort(4), doc(4), "a.pdf", {
        onProgress: () => {
          throw new Error("boom");
        },
      }),
    ).resolves.toBeDefined();
  });
});

describe("vision cancel replies (F46)", () => {
  const cancelledProvider = (onChat?: () => void): LlmProvider => ({
    async chat(): Promise<LlmChatResult> {
      onChat?.();
      return { message: { role: "assistant", content: "" }, cancelled: true };
    },
    async cancel() {},
  });

  it("a cancelled reply with no abort signal is the provider's PdfAiError('Cancelled'), not a PdfCancelledError", async () => {
    const err = await extractPdfWithVision(
      cancelledProvider(),
      "m",
      fakePort(1),
      doc(1),
      "a.pdf",
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfAiError);
    expect(err).not.toBeInstanceOf(PdfCancelledError);
    expect(err).toMatchObject({ name: "PdfAiError", message: "Cancelled" });
  });

  it("the same cancelled reply while the signal is aborted is a PdfCancelledError", async () => {
    const ac = new AbortController();
    const err = await extractPdfWithVision(
      cancelledProvider(() => ac.abort()),
      "m",
      fakePort(1),
      doc(1),
      "a.pdf",
      { signal: ac.signal },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PdfCancelledError);
  });
});
