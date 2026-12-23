import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, channels } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  channels: [] as { onmessage: (m: unknown) => void }[],
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  Channel: class {
    onmessage: (m: unknown) => void = () => {};
    constructor() {
      channels.push(this);
    }
  },
}));

import { downloadOcrModels, tauriPdfPort, writeTxfFile } from "../src/pdf-file";

describe("tauriPdfPort", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    channels.length = 0;
  });

  it("extractText invokes pdf_extract_text with {path} and returns the document", async () => {
    const doc = { page_count: 1, pages: [], has_text_layer: true, sha256: "ab" };
    invokeMock.mockResolvedValue(doc);
    expect(await tauriPdfPort.extractText("/tmp/a.pdf")).toBe(doc);
    expect(invokeMock).toHaveBeenCalledWith("pdf_extract_text", { path: "/tmp/a.pdf" });
  });

  it("renderPage invokes pdf_render_page and converts an ArrayBuffer", async () => {
    invokeMock.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
    const out = await tauriPdfPort.renderPage("/tmp/a.pdf", 2, 200);
    expect(invokeMock).toHaveBeenCalledWith("pdf_render_page", {
      path: "/tmp/a.pdf",
      pageIndex: 2,
      dpi: 200,
    });
    expect(out).toBeInstanceOf(Uint8Array);
    expect(Array.from(out)).toEqual([1, 2, 3]);
  });

  it("renderPage converts a number[] and rejects an unexpected value", async () => {
    invokeMock.mockResolvedValue([9, 255]);
    expect(Array.from(await tauriPdfPort.renderPage("/p", 0, 100))).toEqual([9, 255]);
    invokeMock.mockResolvedValue("nope");
    await expect(tauriPdfPort.renderPage("/p", 0, 100)).rejects.toThrow(
      "pdf_render_page returned an unexpected value",
    );
  });

  it("ocrPage invokes ocr_pdf_page with path, pageIndex and dpi", async () => {
    const page = { index: 1, width: 1, height: 1, runs: [] };
    invokeMock.mockResolvedValue(page);
    expect(await tauriPdfPort.ocrPage("/p", 1, 150)).toBe(page);
    expect(invokeMock).toHaveBeenCalledWith("ocr_pdf_page", {
      path: "/p",
      pageIndex: 1,
      dpi: 150,
    });
  });

  it("ocrStatus invokes ocr_models_status with no arguments", async () => {
    const status = { installed: false, dir: "/d", models: [] };
    invokeMock.mockResolvedValue(status);
    expect(await tauriPdfPort.ocrStatus()).toBe(status);
    expect(invokeMock).toHaveBeenCalledWith("ocr_models_status");
  });

  it("propagates invoke rejections unchanged", async () => {
    invokeMock.mockRejectedValue("pdf too large");
    await expect(tauriPdfPort.extractText("/x")).rejects.toBe("pdf too large");
  });
});

describe("downloadOcrModels", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    channels.length = 0;
  });

  it("invokes ocr_models_download with a Channel wired to onProgress and returns the status", async () => {
    const status = { installed: true, dir: "/d", models: [] };
    invokeMock.mockImplementation(async () => {
      channels[0].onmessage({ name: "det.onnx", received: 5, total: 10 });
      return status;
    });
    const seen: unknown[] = [];
    const out = await downloadOcrModels((p) => seen.push(p));
    expect(out).toBe(status);
    expect(seen).toEqual([{ name: "det.onnx", received: 5, total: 10 }]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = invokeMock.mock.calls[0];
    expect(cmd).toBe("ocr_models_download");
    // The Rust command takes the channel under the argument name `onProgress`.
    expect(Object.keys(args ?? {})).toEqual(["onProgress"]);
    expect((args as { onProgress: unknown }).onProgress).toBe(channels[0]);
  });
});

describe("writeTxfFile", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("invokes write_txf_file with path and contents", async () => {
    invokeMock.mockResolvedValue(undefined);
    await expect(writeTxfFile("/tmp/x.txf", "V042\n")).resolves.toBeUndefined();
    expect(invokeMock).toHaveBeenCalledWith("write_txf_file", {
      path: "/tmp/x.txf",
      contents: "V042\n",
    });
  });

  it("propagates rejections", async () => {
    invokeMock.mockRejectedValue("disk full");
    await expect(writeTxfFile("/x", "")).rejects.toBe("disk full");
  });
});
