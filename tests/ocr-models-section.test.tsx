// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OcrModelStatus } from "../src/core";
import { OcrModelsSection } from "../src/pages/OcrModelsSection";
import { AiSettingsSection } from "../src/pages/AiSettingsSection";

const settingsStatus = vi.hoisted(() => vi.fn());
vi.mock("../src/pdf-file", () => ({
  tauriPdfPort: { ocrStatus: () => settingsStatus() },
  downloadOcrModels: vi.fn(),
}));
vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: false,
    version: null,
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "unknown",
    error: null,
  }),
  llmListModels: async () => [],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => null,
}));
vi.mock("../src/ai-settings", () => ({
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  }),
  saveAiSettings: async () => {},
  validateAiSettings: () => ({ ok: true }),
}));

const MISSING: OcrModelStatus = {
  installed: false,
  dir: "/data/ocr",
  models: [
    { name: "text-detection.rten", bytes: 2 * 2 ** 20, sha256: "aa", present: false },
    { name: "text-recognition.rten", bytes: 10 * 2 ** 20, sha256: "bb", present: false },
  ],
};
const INSTALLED: OcrModelStatus = {
  ...MISSING,
  installed: true,
  models: MISSING.models.map((m) => ({ ...m, present: true })),
};

type Progress = (p: { name: string; received: number; total: number }) => void;

afterEach(cleanup);

describe("OcrModelsSection", () => {
  it("shows status, the license notice and downloads with progress until installed", async () => {
    const user = userEvent.setup();
    const statuses = [MISSING, INSTALLED];
    const port = { ocrStatus: vi.fn(async () => statuses.shift() ?? INSTALLED) };
    let emit: Progress = () => {};
    let finish: (s: OcrModelStatus) => void = () => {};
    const download = vi.fn((onProgress: Progress) => {
      emit = onProgress;
      return new Promise<OcrModelStatus>((resolve) => {
        finish = resolve;
      });
    });
    render(<OcrModelsSection port={port} download={download} />);

    expect(await screen.findByText("Not installed")).toBeTruthy();
    expect(screen.getByText(/text-detection\.rten — 2\.0 MiB/)).toBeTruthy();
    expect(screen.getByText("/data/ocr")).toBeTruthy();
    expect(
      screen.getByText(
        "OCR models are downloaded from the ocrs project on first use. They were trained partly on CC-BY-SA data; see THIRD_PARTY_NOTICES.md.",
      ),
    ).toBeTruthy();

    const button = screen.getByRole("button", { name: "Download models" }) as HTMLButtonElement;
    await user.click(button);
    expect(download).toHaveBeenCalledTimes(1);
    // in-flight guard: a second click while downloading starts nothing
    expect(
      (screen.getByRole("button", { name: "Downloading…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Downloading…" }));
    expect(download).toHaveBeenCalledTimes(1);

    expect(
      screen.getAllByRole("status").some((el) => el.textContent === "Downloading OCR models…"),
    ).toBe(true);
    emit({ name: "text-detection.rten", received: 1 * 2 ** 20, total: 2 * 2 ** 20 });
    emit({ name: "text-recognition.rten", received: 0, total: 10 * 2 ** 20 });
    const bar = (await screen.findByLabelText(
      "Download progress for text-detection.rten",
    )) as HTMLProgressElement;
    expect(bar.value).toBe(1 * 2 ** 20);
    expect(bar.max).toBe(2 * 2 ** 20);
    expect(screen.getByLabelText("Download progress for text-recognition.rten")).toBeTruthy();
    expect(screen.getByText(/text-detection\.rten: 1\.0 MiB \/ 2\.0 MiB/)).toBeTruthy();

    finish(INSTALLED);
    expect(await screen.findByText("Installed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Download models|Downloading/ })).toBeNull();
    expect(screen.queryByLabelText(/Download progress/)).toBeNull();
  });

  it("the in-flight ref alone stops a second start fired before the button re-renders disabled (F22)", async () => {
    const port = { ocrStatus: vi.fn(async () => MISSING) };
    const download = vi.fn(() => new Promise<OcrModelStatus>(() => {}));
    render(<OcrModelsSection port={port} download={download} />);
    const button = await screen.findByRole("button", { name: "Download models" });
    // Both clicks land in one batch: React has not yet re-rendered the button as disabled.
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("the disabled button alone stops a click once the download is running (F22)", async () => {
    const user = userEvent.setup();
    const port = { ocrStatus: vi.fn(async () => MISSING) };
    const download = vi.fn(() => new Promise<OcrModelStatus>(() => {}));
    render(<OcrModelsSection port={port} download={download} />);
    await user.click(await screen.findByRole("button", { name: "Download models" }));
    const busy = screen.getByRole("button", { name: "Downloading…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute("disabled")).not.toBeNull();
    fireEvent.click(busy);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("shows the error and allows a retry", async () => {
    const user = userEvent.setup();
    const port = { ocrStatus: vi.fn(async () => MISSING) };
    const download = vi
      .fn<(p: Progress) => Promise<OcrModelStatus>>()
      .mockRejectedValueOnce(new Error("network unreachable"))
      .mockResolvedValueOnce(INSTALLED);
    render(<OcrModelsSection port={port} download={download} />);
    await user.click(await screen.findByRole("button", { name: "Download models" }));
    expect(await screen.findByText("network unreachable")).toBeTruthy();
    expect(screen.getByText("Not installed")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Download models" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    await user.click(retry);
    await waitFor(() => expect(screen.getByText("Installed")).toBeTruthy());
    expect(screen.queryByText("network unreachable")).toBeNull();
  });

  it("hides the download button when the models are installed", async () => {
    const port = { ocrStatus: vi.fn(async () => INSTALLED) };
    render(<OcrModelsSection port={port} download={vi.fn()} />);
    expect(await screen.findByText("Installed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download models" })).toBeNull();
  });

  it("reports an unavailable status without crashing", async () => {
    const port = { ocrStatus: vi.fn(async () => Promise.reject(new Error("no backend"))) };
    render(<OcrModelsSection port={port} download={vi.fn()} />);
    expect(await screen.findByText(/OCR model status unavailable: no backend/)).toBeTruthy();
  });
});

describe("AiSettingsSection OCR subsection", () => {
  it("offers a Statement OCR subsection that loads the status when opened", async () => {
    const user = userEvent.setup();
    settingsStatus.mockResolvedValue(INSTALLED);
    render(<AiSettingsSection />);
    const summary = await screen.findByText("Statement OCR");
    expect(settingsStatus).not.toHaveBeenCalled();
    await user.click(summary);
    expect(await screen.findByText("Installed")).toBeTruthy();
    expect(settingsStatus).toHaveBeenCalledTimes(1);
  });
});
