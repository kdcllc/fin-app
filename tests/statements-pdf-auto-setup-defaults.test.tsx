// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OcrModelStatus, PdfPort, PdfSetupProbeResult, PdfTextDocument } from "../src/core";
import { StatementsPage } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

/** The module-level defaults the page falls back to: a fake Tauri port and a download spy. */
const mocks = vi.hoisted(() => ({
  port: null as PdfPort | null,
  ocr: { installed: false },
  download: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock("../src/pdf-file", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/pdf-file")>();
  const port = (): PdfPort => {
    if (mocks.port === null) throw new Error("no fake Tauri port set");
    return mocks.port;
  };
  mocks.download = vi.fn(async (): Promise<OcrModelStatus> => {
    mocks.ocr.installed = true;
    return { installed: true, dir: "/models", models: [] };
  });
  return {
    ...actual,
    tauriPdfPort: {
      extractText: (path: string) => port().extractText(path),
      renderPage: (path: string, pageIndex: number, dpi: number) =>
        port().renderPage(path, pageIndex, dpi),
      ocrPage: (path: string, pageIndex: number, dpi: number) =>
        port().ocrPage(path, pageIndex, dpi),
      ocrStatus: () => port().ocrStatus(),
    } satisfies PdfPort,
    downloadOcrModels: mocks.download,
  };
});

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

const SCAN_DOC = loadRuns("bank-columns-scan");
const OCR_PAGES = loadRuns("bank-columns").pages;

interface FakePort extends PdfPort {
  ocrCalls: number[];
}

/** A port that serves the scan; `ocrStatus` reports `installed`. */
function scanPort(installed: boolean): FakePort {
  const port: FakePort = {
    ocrCalls: [],
    async extractText() {
      return SCAN_DOC;
    },
    async renderPage() {
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
    async ocrPage(_path, pageIndex) {
      port.ocrCalls.push(pageIndex);
      return OCR_PAGES[pageIndex];
    },
    async ocrStatus() {
      return { installed, dir: "/models", models: [] };
    },
  };
  return port;
}

/** Ollama reachable with no model; `ocr_installed` follows the mocked download. */
const probe = vi.fn(async (): Promise<PdfSetupProbeResult> => ({
  input: {
    reachable: true,
    reachable_detail: null,
    models: [],
    chosen_model: null,
    hardware: null,
  },
  ocr_installed: mocks.ocr.installed,
  vision: null,
}));

let t: TestDb;

async function chooseScan(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

beforeEach(() => {
  t = openTestDb();
  mocks.ocr.installed = false;
  mocks.port = null;
  mocks.download.mockClear();
  probe.mockClear();
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("StatementsPage PDF: default OCR model download", () => {
  it("downloads with the real default when no pdfPort or downloadOcrModels is given", async () => {
    const user = userEvent.setup();
    const port = scanPort(false);
    mocks.port = port;
    render(
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => "/fx/scan.pdf"}
        pdfSetupProbe={probe}
      />,
    );
    await chooseScan(user);

    await waitFor(() => expect(port.ocrCalls).toEqual([0]));
    await screen.findByText("All checks passed.");
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(screen.getByText("OCR", { selector: ".statements-flag" })).toBeTruthy();
  });

  it("never calls the default download when a fake pdfPort is given without a downloader", async () => {
    const user = userEvent.setup();
    const port = scanPort(false);
    render(
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => "/fx/scan.pdf"}
        pdfPort={port}
        llm={null}
      />,
    );
    await chooseScan(user);

    expect(
      await screen.findByText(/you can also download the OCR models in Settings/),
    ).toBeTruthy();
    expect(screen.getByText("This PDF has no text layer (it looks scanned).")).toBeTruthy();
    expect(mocks.download).not.toHaveBeenCalled();
    expect(port.ocrCalls).toEqual([]);
  });
});
