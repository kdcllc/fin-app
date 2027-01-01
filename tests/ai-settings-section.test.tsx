// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { GpuInfo, HardwareProfile, LlmModelInfo, OllamaStatus } from "../src/core/llm-types";
import type { AiSettings } from "../src/ai-settings";

const llmStatusMock = vi.fn<(u: string) => Promise<OllamaStatus>>();
const llmListModelsMock = vi.fn<(u: string) => Promise<LlmModelInfo[]>>();
const llmLoadedModelsMock = vi.fn<(u: string) => Promise<unknown[]>>();
const hardwareProfileMock = vi.fn<() => Promise<HardwareProfile>>();
const loadAiSettingsMock = vi.fn<() => Promise<AiSettings>>();
const saveAiSettingsMock = vi.fn<(s: AiSettings) => Promise<void>>();

const libMock = vi.hoisted(() => ({
  backfill: vi.fn(),
  index: vi.fn(),
}));

vi.mock("../src/statement-library", () => ({
  backfillImportedStatements: libMock.backfill,
  indexPendingStatements: libMock.index,
}));

vi.mock("../src/llm-bridge", () => ({
  llmStatus: (u: string) => llmStatusMock(u),
  llmListModels: (u: string) => llmListModelsMock(u),
  llmLoadedModels: (u: string) => llmLoadedModelsMock(u),
  hardwareProfile: () => hardwareProfileMock(),
}));

vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return {
    ...actual,
    loadAiSettings: () => loadAiSettingsMock(),
    saveAiSettings: (s: AiSettings) => saveAiSettingsMock(s),
  };
});

import { AiSettingsSection } from "../src/pages/AiSettingsSection";

const GIB = 2 ** 30;

const DEFAULTS: AiSettings = {
  baseUrl: "http://127.0.0.1:11434",
  primaryModel: null,
  numCtx: 16384,
  sqlToolEnabled: false,
};

// Default profile (task 06): RTX 4000 Ada 12 GiB + Intel iGPU, 62 GiB RAM, 6 installed models.
const RTX: GpuInfo = {
  vendor: "nvidia",
  name: "RTX 4000 Ada",
  vramBytes: 12 * GIB,
  unifiedMemory: false,
  discrete: true,
  driver: null,
  source: "nvml",
};
const IGPU: GpuInfo = {
  vendor: "intel",
  name: "Intel UHD",
  vramBytes: null,
  unifiedMemory: false,
  discrete: false,
  driver: null,
  source: "sysfs",
};

const HARDWARE: HardwareProfile = {
  os: "linux",
  arch: "x86_64",
  cpuModel: "Test CPU 9000",
  physicalCores: 8,
  logicalCores: 16,
  totalRamBytes: 62 * GIB,
  cpuFeatures: [],
  gpus: [RTX, IGPU],
  primaryGpu: RTX,
};

function model(name: string, sizeGB: number, caps: string[], remote = false): LlmModelInfo {
  return {
    name,
    digest: name,
    sizeBytes: sizeGB * 1e9,
    capabilities: caps,
    contextLength: null,
    parameterSize: "9B",
    quantization: "Q4_K_M",
    family: null,
    license: null,
    remote,
  };
}

const MODELS = [
  model("qwen3.5:9b", 6.6, ["completion", "tools"]),
  model("qwen3.6:35b", 22, ["completion", "tools", "vision"]),
  model("gemma4:26b", 17, ["completion", "tools"]),
  model("gpt-oss:latest", 13, ["completion", "tools"]),
  model("qwen2.5-coder:1.5b", 1, ["completion"]),
  model("nomic-embed-text", 0.3, ["embedding"]),
];

function status(over: Partial<OllamaStatus> = {}): OllamaStatus {
  return {
    reachable: true,
    version: "0.9.1",
    baseUrl: DEFAULTS.baseUrl,
    localOnly: "on",
    error: null,
    ...over,
  };
}

describe("AiSettingsSection", () => {
  beforeEach(() => {
    for (const m of [
      llmStatusMock,
      llmListModelsMock,
      llmLoadedModelsMock,
      hardwareProfileMock,
      loadAiSettingsMock,
      saveAiSettingsMock,
    ]) {
      m.mockReset();
    }
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS });
    saveAiSettingsMock.mockResolvedValue();
    llmStatusMock.mockResolvedValue(status());
    llmListModelsMock.mockResolvedValue(MODELS);
    llmLoadedModelsMock.mockResolvedValue([]);
    hardwareProfileMock.mockResolvedValue(HARDWARE);
  });

  afterEach(() => cleanup());

  it("reachable: preselects the recommended model and lists only tool-capable local models", async () => {
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Ask model")) as HTMLSelectElement;
    expect(select.value).toBe("qwen3.6:35b");
    const labels = Array.from(select.options).map((o) => o.textContent ?? "");
    expect(labels).toHaveLength(4);
    expect(labels.find((l) => l.startsWith("qwen3.6:35b"))).toContain("(recommended)");
    expect(labels.find((l) => l.startsWith("qwen3.5:9b"))).not.toContain("(recommended)");
    expect(labels.some((l) => l.startsWith("qwen2.5-coder"))).toBe(false);
    expect(labels.some((l) => l.startsWith("nomic-embed"))).toBe(false);
    expect(screen.getByText(/Ollama 0\.9\.1 at/)).toBeTruthy();
    expect(screen.getByText("Logical cores: 16")).toBeTruthy();
    expect(screen.getByText("RAM: 62.0 GiB")).toBeTruthy();
    expect(screen.getByText(/RTX 4000 Ada — VRAM: 12\.0 GiB/)).toBeTruthy();
    expect(screen.getByText("Hardware tier: vram-12")).toBeTruthy();
    expect(screen.getByText(/^Recommended: qwen3\.6:35b — Tier vram-12: /)).toBeTruthy();
    expect(screen.getByText("model larger than GPU memory; expect slower responses")).toBeTruthy();
    expect(screen.getByText("Recommended for this hardware: 16384")).toBeTruthy();
  });

  it("remote models are never listed and the ignored-models warning is shown", async () => {
    llmListModelsMock.mockResolvedValue([
      ...MODELS,
      model("cloud-big:cloud", 1, ["completion", "tools"], true),
    ]);
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Ask model")) as HTMLSelectElement;
    expect(select.options).toHaveLength(4);
    expect(screen.queryByText(/cloud-big/)).toBeNull();
    expect(screen.getByText("remote/cloud models are installed and will be ignored")).toBeTruthy();
  });

  it("status probe rejection is shown inline with the setup help", async () => {
    llmStatusMock.mockRejectedValue({ kind: "unreachable", message: "connection refused" });
    render(<AiSettingsSection />);
    expect(await screen.findByText(/Ollama not detected at/)).toBeTruthy();
    expect(screen.getByText("connection refused")).toBeTruthy();
    expect(llmListModelsMock).not.toHaveBeenCalled();
  });

  it("model-list failure is shown inline", async () => {
    llmListModelsMock.mockRejectedValue({ kind: "http", message: "tags failed" });
    render(<AiSettingsSection />);
    expect(await screen.findByText("tags failed")).toBeTruthy();
    expect(screen.getByText(/No tool-capable local model installed/)).toBeTruthy();
  });

  it("loaded-model failure is shown inline and the picker still renders", async () => {
    llmLoadedModelsMock.mockRejectedValue({ kind: "http", message: "ps failed" });
    render(<AiSettingsSection />);
    expect(await screen.findByText("Loaded-model details unavailable: ps failed")).toBeTruthy();
    expect(screen.getByLabelText("Ask model")).toBeTruthy();
  });

  it("unreachable: shows setup help, still renders hardware, and the empty-model hint", async () => {
    llmStatusMock.mockResolvedValue(
      status({ reachable: false, version: null, localOnly: "unknown" }),
    );
    render(<AiSettingsSection />);
    expect(await screen.findByText(/Ollama not detected at/)).toBeTruthy();
    expect(screen.getByText(/ollama\.com\/download/)).toBeTruthy();
    expect(screen.getByText("CPU: Test CPU 9000")).toBeTruthy();
    expect(llmListModelsMock).not.toHaveBeenCalled();
    expect(
      screen.getByText(/No tool-capable local model installed\. Run `ollama pull/),
    ).toBeTruthy();
  });

  it("status probe that rejects or returns undefined counts as unavailable", async () => {
    llmStatusMock.mockResolvedValue(undefined as unknown as OllamaStatus);
    hardwareProfileMock.mockResolvedValue(undefined as unknown as HardwareProfile);
    render(<AiSettingsSection />);
    expect(await screen.findByText(/Ollama not detected at/)).toBeTruthy();
    expect(screen.getByText(/Hardware details unavailable/)).toBeTruthy();
  });

  it("hardware probe rejection shows 'Hardware details unavailable'", async () => {
    hardwareProfileMock.mockRejectedValue({ kind: "protocol", message: "probe blew up" });
    render(<AiSettingsSection />);
    expect(await screen.findByText(/Hardware details unavailable: probe blew up/)).toBeTruthy();
    expect(await screen.findByLabelText("Ask model")).toBeTruthy();
  });

  it("renders unknown VRAM as 'unknown', never 0", async () => {
    hardwareProfileMock.mockResolvedValue({
      ...HARDWARE,
      primaryGpu: { ...HARDWARE.primaryGpu!, vramBytes: null },
    });
    render(<AiSettingsSection />);
    expect(await screen.findByText(/VRAM: unknown/)).toBeTruthy();
  });

  it("shows 'No dedicated GPU detected' without a GPU", async () => {
    hardwareProfileMock.mockResolvedValue({ ...HARDWARE, primaryGpu: null });
    render(<AiSettingsSection />);
    expect(await screen.findByText("No dedicated GPU detected")).toBeTruthy();
  });

  it("invalid endpoint shows an error and disables Save", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    const input = (await screen.findByLabelText("Ollama endpoint")) as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await user.clear(input);
    await user.type(input, "http://example.com:11434");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(save.disabled).toBe(true);
    await user.click(save);
    expect(saveAiSettingsMock).not.toHaveBeenCalled();
  });

  it("SQL toggle defaults off and saves true", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    const box = (await screen.findByLabelText(
      "Allow the assistant to run read-only SQL",
    )) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveAiSettingsMock).toHaveBeenCalledTimes(1));
    expect(saveAiSettingsMock.mock.calls[0]![0]).toMatchObject({
      sqlToolEnabled: true,
      primaryModel: "qwen3.6:35b",
      numCtx: 16384,
    });
    expect(await screen.findByText("AI settings saved.")).toBeTruthy();
  });

  it("save failure message is shown", async () => {
    saveAiSettingsMock.mockRejectedValue(new Error("disk full"));
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    await screen.findByLabelText("Ask model");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("disk full")).toBeTruthy();
    expect(screen.queryByText("AI settings saved.")).toBeNull();
  });

  it("privacy badge: unknown shows cloud-block help; on hides it", async () => {
    llmStatusMock.mockResolvedValue(status({ localOnly: "unknown" }));
    const { unmount } = render(<AiSettingsSection />);
    expect(
      await screen.findByText(
        "Local model · Ask · qwen3.6:35b · Statements · same as Ask · 127.0.0.1:11434 · local-only mode: unknown",
      ),
    ).toBeTruthy();
    expect(screen.getByText(/set OLLAMA_NO_CLOUD=1/)).toBeTruthy();
    unmount();

    llmStatusMock.mockResolvedValue(status({ localOnly: "on" }));
    render(<AiSettingsSection />);
    expect(await screen.findByText(/local-only mode: on$/)).toBeTruthy();
    expect(screen.queryByText(/set OLLAMA_NO_CLOUD=1/)).toBeNull();
  });

  it("privacy badge: off shows cloud-block help", async () => {
    llmStatusMock.mockResolvedValue(status({ localOnly: "off" }));
    render(<AiSettingsSection />);
    expect(await screen.findByText(/local-only mode: off$/)).toBeTruthy();
    expect(screen.getByText(/set OLLAMA_NO_CLOUD=1/)).toBeTruthy();
  });

  it("Refresh re-probes", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    await screen.findByLabelText("Ask model");
    expect(llmStatusMock).toHaveBeenCalledTimes(1);
    expect(hardwareProfileMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(llmStatusMock).toHaveBeenCalledTimes(2));
    expect(hardwareProfileMock).toHaveBeenCalledTimes(2);
    expect(llmListModelsMock).toHaveBeenCalledTimes(2);
  });

  it("Statements model: offers Same as Ask plus every local model, labels vision, helper text", async () => {
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Statements model")) as HTMLSelectElement;
    expect(select.value).toBe("");
    const labels = Array.from(select.options).map((o) => o.textContent ?? "");
    expect(labels[0]).toBe("Same as Ask model");
    expect(labels).toHaveLength(1 + MODELS.length);
    expect(labels.find((l) => l.startsWith("qwen3.6:35b"))).toContain("· vision");
    expect(labels.find((l) => l.startsWith("qwen3.5:9b"))).not.toContain("vision");
    expect(
      screen.getByText(
        "Reads PDF statements, including scanned pages. Choose a vision model for image-only statements.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Answers questions on the Ask page. A smaller tool-capable model keeps answers fast.",
      ),
    ).toBeTruthy();
  });

  it("saves the chosen Statements model with primaryModel unchanged; Same as Ask saves null", async () => {
    const user = userEvent.setup();
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, primaryModel: "qwen3.5:9b" });
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Statements model")) as HTMLSelectElement;
    await user.selectOptions(select, "qwen3.6:35b");
    expect(select.value).toBe("qwen3.6:35b");
    expect(screen.getByText(/Statements · qwen3\.6:35b/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveAiSettingsMock).toHaveBeenCalledTimes(1));
    expect(saveAiSettingsMock.mock.calls[0]![0]).toMatchObject({
      statementsModel: "qwen3.6:35b",
      primaryModel: "qwen3.5:9b",
    });
    await user.selectOptions(select, "");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveAiSettingsMock).toHaveBeenCalledTimes(2));
    expect(saveAiSettingsMock.mock.calls[1]![0]).toMatchObject({
      statementsModel: null,
      primaryModel: "qwen3.5:9b",
    });
  });

  it("a stored Statements model reloads into the picker", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, statementsModel: "qwen3.6:35b" });
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Statements model")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("qwen3.6:35b"));
  });

  it("warns, without blocking Save, when a non-vision Statements model is chosen", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Statements model")) as HTMLSelectElement;
    expect(
      screen.queryByText(/image-only pages need a vision model|cannot read image-only/),
    ).toBeNull();
    await user.selectOptions(select, "qwen3.5:9b");
    expect(screen.getByText(/cannot read image-only pages/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    await user.selectOptions(select, "qwen3.6:35b");
    expect(screen.queryByText(/cannot read image-only pages/)).toBeNull();
  });

  it("Clarify model: Off first, chat models smallest first, no embedding models, help text", async () => {
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Clarify model")) as HTMLSelectElement;
    expect(select.value).toBe("");
    const labels = Array.from(select.options).map((o) => o.textContent ?? "");
    expect(labels[0]).toBe("Off");
    expect(labels).toHaveLength(1 + MODELS.length - 1);
    expect(labels.some((l) => l.startsWith("nomic-embed"))).toBe(false);
    const names = labels.slice(1).map((l) => l.split(" ")[0]);
    expect(names).toEqual([
      "qwen2.5-coder:1.5b",
      "qwen3.5:9b",
      "gpt-oss:latest",
      "gemma4:26b",
      "qwen3.6:35b",
    ]);
    expect(labels[1]).toContain("0.9 GiB");
    expect(
      screen.getByText(
        "A small, fast model that tidies up unclear questions before the Ask model answers. Off skips this step.",
      ),
    ).toBeTruthy();
  });

  it("choosing a Clarify model saves it; Off saves null", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Clarify model")) as HTMLSelectElement;
    await user.selectOptions(select, "qwen2.5-coder:1.5b");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveAiSettingsMock).toHaveBeenCalledTimes(1));
    expect(saveAiSettingsMock.mock.calls[0]![0]).toMatchObject({
      clarifyModel: "qwen2.5-coder:1.5b",
    });
    await user.selectOptions(select, "");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saveAiSettingsMock).toHaveBeenCalledTimes(2));
    expect(saveAiSettingsMock.mock.calls[1]![0]).toMatchObject({ clarifyModel: null });
  });

  it("the save message shows as a toast that can be dismissed", async () => {
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    await screen.findByLabelText("Ask model");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const msg = await screen.findByText("AI settings saved.");
    const toast = msg.closest(".ui-toast") as HTMLElement;
    expect(toast).not.toBeNull();
    await user.click(within(toast).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("AI settings saved.")).toBeNull();
  });

  it("a saved Clarify model that is not installed stays selected, marked not installed", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, clarifyModel: "gone:3b" });
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Clarify model")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("gone:3b"));
    await waitFor(() =>
      expect(select.selectedOptions[0]!.textContent).toBe("gone:3b (not installed)"),
    );
  });

  it("a saved Clarify model stays selected without the suffix when the model list is unknown", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, clarifyModel: "gone:3b" });
    llmStatusMock.mockResolvedValue(status({ reachable: false, version: null }));
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Clarify model")) as HTMLSelectElement;
    await screen.findByText(/Ollama not detected at/);
    expect(select.value).toBe("gone:3b");
    expect(select.selectedOptions[0]!.textContent).toBe("gone:3b");
  });

  it("IMP-B33: a saved Ask model that is no longer installed stays selected, marked not installed", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, primaryModel: "gone-ask:7b" });
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Ask model")) as HTMLSelectElement;
    await waitFor(() =>
      expect(select.selectedOptions[0]!.textContent).toBe("gone-ask:7b (not installed)"),
    );
    expect(select.value).toBe("gone-ask:7b");
  });

  it("IMP-B33: a saved Statements model that is no longer installed stays selected, marked not installed", async () => {
    loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, statementsModel: "gone-read:3b" });
    render(<AiSettingsSection />);
    const select = (await screen.findByLabelText("Statements model")) as HTMLSelectElement;
    await waitFor(() =>
      expect(select.selectedOptions[0]!.textContent).toBe("gone-read:3b (not installed)"),
    );
    expect(select.value).toBe("gone-read:3b");
  });

  it("the save error can be dismissed", async () => {
    saveAiSettingsMock.mockRejectedValue(new Error("disk full"));
    const user = userEvent.setup();
    render(<AiSettingsSection />);
    await screen.findByLabelText("Ask model");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("disk full");
    const alert = screen.getByText("disk full").closest(".ui-alert") as HTMLElement;
    await user.click(within(alert).getByRole("button"));
    expect(screen.queryByText("disk full")).toBeNull();
  });

  describe("statement library", () => {
    const repos = { marker: "repos" } as never;

    it("saves the embed model and runs backfill and indexing with progress", async () => {
      loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, embedModel: "nomic-embed-text" });
      libMock.backfill.mockReset().mockResolvedValue({ added: 4, skipped: 2 });
      libMock.index
        .mockReset()
        .mockImplementation(async (a: { onProgress: (p: unknown) => void }) => {
          a.onProgress({ done: 1, total: 2 });
          return { indexed: 1, failed: 1 };
        });
      const user = userEvent.setup();
      render(<AiSettingsSection repos={repos} />);
      const embed = (await screen.findByLabelText("Embed model")) as HTMLSelectElement;
      await waitFor(() => expect(embed.value).toBe("nomic-embed-text"));
      await user.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(saveAiSettingsMock).toHaveBeenCalledWith(
          expect.objectContaining({ embedModel: "nomic-embed-text" }),
        ),
      );
      await user.click(screen.getByRole("button", { name: "Add imported statements" }));
      expect(await screen.findByText("Added 4 imported statements, skipped 2.")).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Index statements" }));
      expect(libMock.index).toHaveBeenCalledWith(
        expect.objectContaining({ repos, model: "nomic-embed-text" }),
      );
      expect(
        await screen.findByText(/1 failed; failed files are tried again next time/),
      ).toBeTruthy();
    });

    it("explains why the buttons are disabled without an embed model or a book", async () => {
      const { unmount } = render(<AiSettingsSection repos={repos} />);
      await screen.findByLabelText("Embed model");
      expect(screen.getByText("Choose an embed model and save first.")).toBeTruthy();
      expect(
        (screen.getByRole("button", { name: "Index statements" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      unmount();
      loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, embedModel: "nomic-embed-text" });
      render(<AiSettingsSection repos={null} />);
      await screen.findByLabelText("Embed model");
      expect(screen.getByText("Open a book to add or index statements.")).toBeTruthy();
    });

    it("SL-F18: the embed select lists embedding models only", async () => {
      render(<AiSettingsSection repos={repos} />);
      const embed = (await screen.findByLabelText("Embed model")) as HTMLSelectElement;
      await waitFor(() => expect(embed.options.length).toBeGreaterThan(1));
      expect(Array.from(embed.options).map((o) => o.textContent)).toEqual([
        "Off",
        "nomic-embed-text",
      ]);
    });

    it("SL-F18: Add imported statements works without an embed model; Index statements does not", async () => {
      libMock.backfill.mockReset().mockResolvedValue({ added: 1, skipped: 0 });
      const user = userEvent.setup();
      render(<AiSettingsSection repos={repos} />);
      await screen.findByLabelText("Embed model");
      const add = screen.getByRole("button", { name: "Add imported statements" });
      expect((add as HTMLButtonElement).disabled).toBe(false);
      expect(
        (screen.getByRole("button", { name: "Index statements" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      await user.click(add);
      expect(await screen.findByText("Added 1 imported statements, skipped 0.")).toBeTruthy();
    });

    it("SL-F17: aria-describedby only points at the reason when that reason is on screen", async () => {
      loadAiSettingsMock.mockResolvedValue({ ...DEFAULTS, embedModel: "nomic-embed-text" });
      render(<AiSettingsSection repos={repos} />);
      const embed = (await screen.findByLabelText("Embed model")) as HTMLSelectElement;
      await waitFor(() => expect(embed.value).toBe("nomic-embed-text"));
      // A book and a saved embed model: nothing blocks, so no reason is rendered or referenced.
      for (const name of ["Add imported statements", "Index statements"]) {
        const button = screen.getByRole("button", { name });
        expect(button.hasAttribute("aria-describedby")).toBe(false);
      }
      expect(document.getElementById("ai-library-reason")).toBeNull();
    });

    it("SL-F17: a blocked button references the rendered reason", async () => {
      render(<AiSettingsSection repos={repos} />);
      await screen.findByLabelText("Embed model");
      const index = screen.getByRole("button", { name: "Index statements" });
      const id = index.getAttribute("aria-describedby");
      expect(id).toBe("ai-library-reason");
      expect(document.getElementById(id as string)?.textContent).toBe(
        "Choose an embed model and save first.",
      );
      expect(
        screen
          .getByRole("button", { name: "Add imported statements" })
          .hasAttribute("aria-describedby"),
      ).toBe(false);
    });

    it("notes that a model change re-indexes the statements", async () => {
      const user = userEvent.setup();
      render(<AiSettingsSection repos={repos} />);
      const embed = await screen.findByLabelText("Embed model");
      await user.selectOptions(embed, "nomic-embed-text");
      expect(screen.getByText(/statements are re-indexed with this model/)).toBeTruthy();
    });
  });
});
