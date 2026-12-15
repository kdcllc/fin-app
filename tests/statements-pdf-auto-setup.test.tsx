// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  OcrModelStatus,
  PdfInstallKind,
  PdfPort,
  PdfSetupProbeResult,
  PdfTextDocument,
} from "../src/core";
import { StatementsPage } from "../src/pages/StatementsPage";
import type { OcrDownloadProgress } from "../src/pages/statements/pdf-import/usePdfImport";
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

const TEXT_DOC = loadRuns("bank-columns");
const SCAN_DOC = loadRuns("bank-columns-scan");
/** What OCR "recovers" for a scan: the text twin's runs. */
const OCR_PAGES = TEXT_DOC.pages;
const ENGINE_ERROR = "PDFium library not found; tried: /x/libpdfium.so (LoadLibraryError(...))";
const DOWNLOAD_STATUS = "Downloading the OCR models (about 12 MB) — text-recognition.onnx 50%";
const FAILED_DOWNLOAD =
  "The OCR models couldn't be downloaded: offline. Check your internet connection and press Check again.";

interface FakePort extends PdfPort {
  extractCalls: string[];
  ocrCalls: number[];
  /** What the next `extractText` does: a document, or an error to reject with. */
  next: PdfTextDocument | Error;
}

function fakePort(next: PdfTextDocument | Error): FakePort {
  const port: FakePort = {
    extractCalls: [],
    ocrCalls: [],
    next,
    async extractText(path) {
      port.extractCalls.push(path);
      if (port.next instanceof Error) throw port.next;
      return port.next;
    },
    async renderPage() {
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
    async ocrPage(_path, pageIndex) {
      port.ocrCalls.push(pageIndex);
      return OCR_PAGES[pageIndex];
    },
    async ocrStatus() {
      return { installed: false, dir: "/models", models: [] };
    },
  };
  return port;
}

/** A probe with Ollama reachable but no model (never `ready`); `ocr` decides `ocr_installed`. */
function noVisionProbe(ocr: { installed: boolean }) {
  return vi.fn(async (): Promise<PdfSetupProbeResult> => ({
    input: {
      reachable: true,
      reachable_detail: null,
      models: [],
      chosen_model: null,
      hardware: null,
    },
    ocr_installed: ocr.installed,
    vision: null,
  }));
}

const INSTALLED: OcrModelStatus = { installed: true, dir: "/models", models: [] };

/** A fake OCR model download: each call emits 50% and waits for the test to settle it. */
function fakeDownload(ocr: { installed: boolean }) {
  let settle: ((outcome: Error | null) => void) | null = null;
  const fn = vi.fn((onProgress: (p: OcrDownloadProgress) => void) => {
    onProgress({ name: "text-recognition.onnx", received: 50, total: 100 });
    return new Promise<OcrModelStatus>((resolveDownload, rejectDownload) => {
      settle = (outcome) => {
        if (outcome === null) {
          ocr.installed = true;
          resolveDownload(INSTALLED);
        } else {
          rejectDownload(outcome);
        }
      };
    });
  });
  return {
    fn,
    /** Settles the download in flight: `null` succeeds, an Error rejects. */
    settle(outcome: Error | null) {
      if (settle === null) throw new Error("no download in flight");
      const s = settle;
      settle = null;
      s(outcome);
    },
  };
}

let t: TestDb;
let nextPath: string | null;

function renderPage(
  port: PdfPort,
  extra: {
    probe?: () => Promise<PdfSetupProbeResult>;
    download?: (onProgress: (p: OcrDownloadProgress) => void) => Promise<OcrModelStatus>;
    install?: PdfInstallKind;
  } = {},
) {
  return render(
    <StatementsPage
      repos={t.repos}
      pickStatementPath={async () => nextPath}
      pdfPort={port}
      llm={null}
      {...(extra.probe !== undefined ? { pdfSetupProbe: extra.probe } : {})}
      {...(extra.download !== undefined ? { downloadOcrModels: extra.download } : {})}
      {...(extra.install !== undefined ? { pdfInstall: extra.install } : {})}
    />,
  );
}

async function choose(user: ReturnType<typeof userEvent.setup>, path: string) {
  nextPath = path;
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

function methodLabel(): string {
  return document.querySelector(".statements-flag")?.textContent ?? "";
}

beforeEach(() => {
  t = openTestDb();
  nextPath = null;
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("StatementsPage PDF: missing PDF reader", () => {
  it("dev: shows the fetch command instead of the raw error, and Check again re-opens the PDF", async () => {
    const user = userEvent.setup();
    const port = fakePort(new Error(ENGINE_ERROR));
    renderPage(port, { install: "dev" });
    await choose(user, "/fx/statement.pdf");

    expect(await screen.findByText("The PDF reader isn't installed yet")).toBeTruthy();
    expect(screen.getByText("node scripts/fetch-pdfium.mjs")).toBeTruthy();
    expect(screen.queryByText(/PDFium library not found/)).toBeNull();
    expect(port.extractCalls).toEqual(["/fx/statement.pdf"]);

    port.next = TEXT_DOC;
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await screen.findByText(/Balances match/);
    expect(port.extractCalls).toEqual(["/fx/statement.pdf", "/fx/statement.pdf"]);
    expect(screen.queryByText("The PDF reader isn't installed yet")).toBeNull();
    expect(methodLabel()).toBe("Text");
  });

  it("release: tells the user to reinstall and shows no command", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(new Error(ENGINE_ERROR)), { install: "release" });
    await choose(user, "/fx/statement.pdf");

    expect(await screen.findByText("The PDF reader is missing")).toBeTruthy();
    expect(
      screen.getByText(/Reinstall fin-app from the latest release, then press Check again\./),
    ).toBeTruthy();
    expect(document.querySelector(".statements-pdf-setup__command")).toBeNull();
    expect(screen.queryByText("node scripts/fetch-pdfium.mjs")).toBeNull();
    expect(screen.queryByText(/PDFium library not found/)).toBeNull();
  });

  it("shows any other open error as it is, with no PDF-reader message", async () => {
    const user = userEvent.setup();
    renderPage(fakePort(new Error("PDF file not found: /x.pdf")), { install: "dev" });
    await choose(user, "/fx/statement.pdf");

    expect(await screen.findByText("PDF file not found: /x.pdf")).toBeTruthy();
    expect(screen.queryByText("The PDF reader isn't installed yet")).toBeNull();
    expect(screen.queryByText("The PDF reader is missing")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  });
});

describe("StatementsPage PDF: automatic OCR models", () => {
  it("downloads the OCR models for a scan with progress, then reads it with OCR", async () => {
    const user = userEvent.setup();
    const ocr = { installed: false };
    const probe = noVisionProbe(ocr);
    const download = fakeDownload(ocr);
    const port = fakePort(SCAN_DOC);
    renderPage(port, { probe, download: download.fn });
    await choose(user, "/fx/scan.pdf");

    expect(await screen.findByText(DOWNLOAD_STATUS)).toBeTruthy();
    expect(download.fn).toHaveBeenCalledTimes(1);
    // while the models download nothing is read yet: no Details and no Read again
    expect(screen.queryByRole("button", { name: "Read again" })).toBeNull();
    expect(screen.queryByText("Details")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(port.ocrCalls).toEqual([]);

    download.settle(null);
    await waitFor(() => expect(port.ocrCalls).toEqual([0]));
    await screen.findByText(/Balances match/);
    expect(methodLabel()).toBe("OCR");
    // probed once on open and once after the download
    expect(probe).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/download the OCR models in Settings/)).toBeNull();
    expect(download.fn).toHaveBeenCalledTimes(1);
  });

  it("shows a failed download, reads nothing, and Check again downloads and reads", async () => {
    const user = userEvent.setup();
    const ocr = { installed: false };
    const download = fakeDownload(ocr);
    const port = fakePort(SCAN_DOC);
    renderPage(port, { probe: noVisionProbe(ocr), download: download.fn });
    await choose(user, "/fx/scan.pdf");
    await screen.findByText(DOWNLOAD_STATUS);

    download.settle(new Error("offline"));
    expect(await screen.findByText(FAILED_DOWNLOAD)).toBeTruthy();
    expect(port.ocrCalls).toEqual([]);
    // the probe's setup message (with the Settings OCR hint) still shows
    expect(screen.getByText(/you can also download the OCR models in Settings/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(DOWNLOAD_STATUS)).toBeTruthy();
    expect(download.fn).toHaveBeenCalledTimes(2);
    download.settle(null);
    await waitFor(() => expect(port.ocrCalls).toEqual([0]));
    await screen.findByText(/Balances match/);
    expect(methodLabel()).toBe("OCR");
    expect(screen.queryByText(FAILED_DOWNLOAD)).toBeNull();
  });

  it("reads with OCR on Check again when the models were installed in Settings after a failed download", async () => {
    const user = userEvent.setup();
    const ocr = { installed: false };
    const download = fakeDownload(ocr);
    const port = fakePort(SCAN_DOC);
    renderPage(port, { probe: noVisionProbe(ocr), download: download.fn });
    await choose(user, "/fx/scan.pdf");
    await screen.findByText(DOWNLOAD_STATUS);
    download.settle(new Error("offline"));
    await screen.findByText(FAILED_DOWNLOAD);

    // the user downloads the models in Settings; still no vision model
    ocr.installed = true;
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(port.ocrCalls).toEqual([0]));
    await screen.findByText(/Balances match/);
    expect(methodLabel()).toBe("OCR");
    expect(download.fn).toHaveBeenCalledTimes(1);
  });
});
