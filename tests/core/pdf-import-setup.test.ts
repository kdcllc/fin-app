import { afterEach, describe, expect, it, vi } from "vitest";
import type { GpuInfo, HardwareProfile, LlmModelInfo } from "../../src/core/llm-types";
import { recommendModel } from "../../src/core/model-policy";
import {
  diagnosePdfSetup,
  isPdfEngineMissing,
  pdfEngineMessage,
  pdfSetupMessage,
  visionPullCandidate,
} from "../../src/core/pdf-import/setup";
import type { PdfSetupInput, PdfSetupState } from "../../src/core/pdf-import/types";

vi.mock("../../src/core/model-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/model-policy")>();
  return { ...actual, recommendModel: vi.fn(actual.recommendModel) };
});

const GIB = 2 ** 30;

function gpu(vramGiB: number): GpuInfo {
  return {
    vendor: "nvidia",
    name: "gpu",
    vramBytes: vramGiB * GIB,
    unifiedMemory: false,
    discrete: true,
    driver: null,
    source: "nvml",
  };
}

function profile(ramGiB: number, primaryGpu: GpuInfo | null): HardwareProfile {
  return {
    os: "linux",
    arch: "x86_64",
    cpuModel: "cpu",
    physicalCores: 8,
    logicalCores: 16,
    totalRamBytes: ramGiB * GIB,
    cpuFeatures: [],
    gpus: primaryGpu ? [primaryGpu] : [],
    primaryGpu,
  };
}

const VRAM_12 = profile(62, gpu(12));
const VRAM_8 = profile(32, gpu(8));

function model(name: string, capabilities: string[], remote = false): LlmModelInfo {
  return {
    name,
    digest: name,
    sizeBytes: 1e9,
    capabilities,
    contextLength: null,
    parameterSize: null,
    quantization: null,
    family: null,
    license: null,
    remote,
  };
}

const TEXT = model("gpt-oss:20b", ["completion", "tools"]);
const VISION = model("gemma4:26b", ["completion", "vision"]);

function input(over: Partial<PdfSetupInput> = {}): PdfSetupInput {
  return {
    reachable: true,
    reachable_detail: null,
    models: [TEXT, VISION],
    chosen_model: "gemma4:26b",
    hardware: VRAM_12,
    has_text_layer: true,
    ocr_installed: false,
    ...over,
  };
}

const OCR_SENTENCE =
  " This PDF is a scan: you can also download the OCR models in Settings → AI assistant.";

afterEach(() => {
  vi.mocked(recommendModel).mockClear();
});

describe("visionPullCandidate", () => {
  it("picks qwen3.6:35b for a 12 GB VRAM profile", () => {
    expect(visionPullCandidate(VRAM_12)).toBe("qwen3.6:35b");
  });

  it("picks qwen3.5:9b for a 6-8 GB VRAM profile", () => {
    expect(visionPullCandidate(VRAM_8)).toBe("qwen3.5:9b");
  });

  it("falls back to qwen3.5:9b with no hardware profile", () => {
    expect(visionPullCandidate(null)).toBe("qwen3.5:9b");
    expect(vi.mocked(recommendModel)).not.toHaveBeenCalled();
  });

  it("skips tier candidates that are not vision models", () => {
    // cpu-32plus lists gpt-oss:20b and gpt-oss:latest before qwen3.6:35b.
    expect(recommendModel(profile(64, null), []).candidates[0]).toBe("gpt-oss:20b");
    expect(visionPullCandidate(profile(64, null))).toBe("qwen3.6:35b");
  });

  it("matches tier candidates ignoring a :latest suffix", () => {
    vi.mocked(recommendModel).mockReturnValueOnce({
      tier: "vram-12",
      candidates: ["gpt-oss:20b", "gemma4:26b:latest"],
      installedChoice: null,
      numCtx: 16384,
      reason: "",
      warnings: [],
    });
    expect(visionPullCandidate(VRAM_12)).toBe("gemma4:26b");
  });

  it("falls back to qwen3.5:9b when no tier candidate is a vision model", () => {
    vi.mocked(recommendModel).mockReturnValueOnce({
      tier: "vram-12",
      candidates: ["gpt-oss:20b", "gemma4:12b"],
      installedChoice: null,
      numCtx: 16384,
      reason: "",
      warnings: [],
    });
    expect(visionPullCandidate(VRAM_12)).toBe("qwen3.5:9b");
  });
});

describe("diagnosePdfSetup", () => {
  it("is ready when the chosen local model reads images", () => {
    expect(diagnosePdfSetup(input())).toEqual({ kind: "ready", model: "gemma4:26b" });
  });

  it("reports Ollama unreachable with its detail, ahead of every other check", () => {
    const state = diagnosePdfSetup(
      input({
        reachable: false,
        reachable_detail: "connection refused",
        models: [],
        chosen_model: null,
        has_text_layer: false,
      }),
    );
    expect(state).toEqual({
      kind: "ollama_unreachable",
      detail: "connection refused",
      ocr_hint: true,
    });
    // Even a fully ready model list loses to reachable === false.
    expect(diagnosePdfSetup(input({ reachable: false })).kind).toBe("ollama_unreachable");
  });

  it("reports Ollama unreachable when the model list could not be read", () => {
    expect(diagnosePdfSetup(input({ models: null, reachable_detail: "timeout" }))).toEqual({
      kind: "ollama_unreachable",
      detail: "timeout",
      ocr_hint: false,
    });
  });

  it("reports no models with the pull command for this hardware", () => {
    expect(diagnosePdfSetup(input({ models: [], chosen_model: null }))).toEqual({
      kind: "no_models",
      pull_command: "ollama pull qwen3.6:35b",
      ocr_hint: false,
    });
    expect(diagnosePdfSetup(input({ models: [], hardware: VRAM_8 }))).toMatchObject({
      pull_command: "ollama pull qwen3.5:9b",
    });
    expect(diagnosePdfSetup(input({ models: [], hardware: null }))).toMatchObject({
      pull_command: "ollama pull qwen3.5:9b",
    });
  });

  it("ignores remote models: only remote models counts as no models", () => {
    const cloud = model("qwen3.6:35b-cloud", ["completion", "vision"], true);
    expect(diagnosePdfSetup(input({ models: [cloud], chosen_model: null })).kind).toBe("no_models");
  });

  it("does not offer a remote vision model as the installed one", () => {
    const cloud = model("gemma4:26b-cloud", ["completion", "vision"], true);
    expect(diagnosePdfSetup(input({ models: [cloud, TEXT], chosen_model: null }))).toEqual({
      kind: "no_model_chosen",
      vision_installed: null,
      pull_command: "ollama pull qwen3.6:35b",
      ocr_hint: false,
    });
  });

  it("treats a chosen model that is only remote as missing", () => {
    const cloud = model("gemma4:26b-cloud", ["completion", "vision"], true);
    expect(
      diagnosePdfSetup(input({ models: [cloud, TEXT], chosen_model: "gemma4:26b-cloud" })),
    ).toMatchObject({ kind: "model_missing", model: "gemma4:26b-cloud" });
  });

  it("no model chosen: names the installed vision model and gives no command", () => {
    expect(diagnosePdfSetup(input({ chosen_model: null }))).toEqual({
      kind: "no_model_chosen",
      vision_installed: "gemma4:26b",
      pull_command: null,
      ocr_hint: false,
    });
  });

  it("no model chosen: names the first installed vision model", () => {
    const other = model("qwen3.5:9b", ["completion", "vision"]);
    expect(
      diagnosePdfSetup(input({ models: [TEXT, other, VISION], chosen_model: null })),
    ).toMatchObject({ vision_installed: "qwen3.5:9b", pull_command: null });
  });

  it("no model chosen and no vision model installed: gives the pull command", () => {
    expect(diagnosePdfSetup(input({ models: [TEXT], chosen_model: null }))).toEqual({
      kind: "no_model_chosen",
      vision_installed: null,
      pull_command: "ollama pull qwen3.6:35b",
      ocr_hint: false,
    });
  });

  it("model missing: names the installed vision model, or gives the command", () => {
    expect(diagnosePdfSetup(input({ chosen_model: "llava:13b" }))).toEqual({
      kind: "model_missing",
      model: "llava:13b",
      vision_installed: "gemma4:26b",
      pull_command: null,
      ocr_hint: false,
    });
    expect(diagnosePdfSetup(input({ models: [TEXT], chosen_model: "llava:13b" }))).toEqual({
      kind: "model_missing",
      model: "llava:13b",
      vision_installed: null,
      pull_command: "ollama pull qwen3.6:35b",
      ocr_hint: false,
    });
  });

  it("matches the chosen model ignoring a :latest suffix on either side", () => {
    const latest = model("llava:latest", ["completion", "vision"]);
    expect(diagnosePdfSetup(input({ models: [latest], chosen_model: "llava" }))).toEqual({
      kind: "ready",
      model: "llava",
    });
    const bare = model("llava", ["completion", "vision"]);
    expect(diagnosePdfSetup(input({ models: [bare], chosen_model: "llava:latest" }))).toEqual({
      kind: "ready",
      model: "llava:latest",
    });
    // A different tag is not a match.
    expect(diagnosePdfSetup(input({ models: [bare], chosen_model: "llava:13b" })).kind).toBe(
      "model_missing",
    );
  });

  it("no vision: names an installed vision model, or gives the command", () => {
    expect(diagnosePdfSetup(input({ chosen_model: "gpt-oss:20b" }))).toEqual({
      kind: "no_vision",
      model: "gpt-oss:20b",
      vision_installed: "gemma4:26b",
      pull_command: null,
      ocr_hint: false,
    });
    expect(diagnosePdfSetup(input({ models: [TEXT], chosen_model: "gpt-oss:20b" }))).toEqual({
      kind: "no_vision",
      model: "gpt-oss:20b",
      vision_installed: null,
      pull_command: "ollama pull qwen3.6:35b",
      ocr_hint: false,
    });
  });

  it("sets ocr_hint only for a scan when the OCR models are missing, on every non-ready kind", () => {
    const cases: Partial<PdfSetupInput>[] = [
      { reachable: false },
      { models: null },
      { models: [] },
      { chosen_model: null },
      { chosen_model: "llava:13b" },
      { chosen_model: "gpt-oss:20b" },
    ];
    for (const c of cases) {
      const scan = diagnosePdfSetup(input({ ...c, has_text_layer: false, ocr_installed: false }));
      expect(scan.kind).not.toBe("ready");
      expect(scan).toMatchObject({ ocr_hint: true });
      expect(
        diagnosePdfSetup(input({ ...c, has_text_layer: false, ocr_installed: true })),
      ).toMatchObject({ ocr_hint: false });
      expect(
        diagnosePdfSetup(input({ ...c, has_text_layer: true, ocr_installed: false })),
      ).toMatchObject({ ocr_hint: false });
    }
    expect(diagnosePdfSetup(input({ has_text_layer: false }))).toEqual({
      kind: "ready",
      model: "gemma4:26b",
    });
  });
});

describe("pdfSetupMessage", () => {
  it("is null when ready", () => {
    expect(pdfSetupMessage({ kind: "ready", model: "gemma4:26b" })).toBeNull();
  });

  it("ollama_unreachable: install and start Ollama, with the detail", () => {
    const msg = pdfSetupMessage({
      kind: "ollama_unreachable",
      detail: "connection refused",
      ocr_hint: false,
    });
    expect(msg).toEqual({
      title: "Ollama isn't running",
      body: "The vision model that reads PDF statements runs in Ollama on this computer. If Ollama isn't installed, install it from ollama.com. Start Ollama, then press Check again. (connection refused)",
      command: null,
      open_settings: true,
    });
    const noDetail = pdfSetupMessage({ kind: "ollama_unreachable", detail: null, ocr_hint: false });
    expect(noDetail?.body.endsWith("press Check again.")).toBe(true);
    expect(noDetail?.body).not.toContain("(");
  });

  it("no_models: run the command, then Check again", () => {
    expect(
      pdfSetupMessage({
        kind: "no_models",
        pull_command: "ollama pull qwen3.5:9b",
        ocr_hint: false,
      }),
    ).toEqual({
      title: "No AI model installed",
      body: "Ollama has no models yet. Run this command in a terminal, then press Check again.",
      command: "ollama pull qwen3.5:9b",
      open_settings: false,
    });
  });

  it("no_model_chosen: names the installed vision model to choose in Settings", () => {
    expect(
      pdfSetupMessage({
        kind: "no_model_chosen",
        vision_installed: "gemma4:26b",
        pull_command: null,
        ocr_hint: false,
      }),
    ).toEqual({
      title: "Choose a Statements model",
      body: "No model is chosen for reading statements. Choose gemma4:26b as the Statements model in Settings → AI assistant, then press Check again.",
      command: null,
      open_settings: true,
    });
  });

  it("no_model_chosen: with none installed, run the command first", () => {
    expect(
      pdfSetupMessage({
        kind: "no_model_chosen",
        vision_installed: null,
        pull_command: "ollama pull qwen3.6:35b",
        ocr_hint: false,
      }),
    ).toEqual({
      title: "Choose a Statements model",
      body: "No model is chosen for reading statements. Run this command in a terminal first, then choose the new model as the Statements model in Settings → AI assistant and press Check again.",
      command: "ollama pull qwen3.6:35b",
      open_settings: true,
    });
  });

  it("model_missing: titled with the model, same guidance", () => {
    expect(
      pdfSetupMessage({
        kind: "model_missing",
        model: "llava:13b",
        vision_installed: "gemma4:26b",
        pull_command: null,
        ocr_hint: false,
      }),
    ).toEqual({
      title: "llava:13b isn't installed",
      body: "The Statements model you chose is not installed in Ollama. Choose gemma4:26b as the Statements model in Settings → AI assistant, then press Check again.",
      command: null,
      open_settings: true,
    });
    const none = pdfSetupMessage({
      kind: "model_missing",
      model: "llava:13b",
      vision_installed: null,
      pull_command: "ollama pull qwen3.6:35b",
      ocr_hint: false,
    });
    expect(none?.command).toBe("ollama pull qwen3.6:35b");
    expect(none?.body).toContain("Run this command in a terminal first");
  });

  it("no_vision: explains that statements need a model that reads images", () => {
    expect(
      pdfSetupMessage({
        kind: "no_vision",
        model: "gpt-oss:20b",
        vision_installed: "gemma4:26b",
        pull_command: null,
        ocr_hint: false,
      }),
    ).toEqual({
      title: "gpt-oss:20b can't read statement pages",
      body: "PDF statements need a model that reads images. Choose gemma4:26b as the Statements model in Settings → AI assistant, then press Check again.",
      command: null,
      open_settings: true,
    });
    const none = pdfSetupMessage({
      kind: "no_vision",
      model: "gpt-oss:20b",
      vision_installed: null,
      pull_command: "ollama pull qwen3.5:9b",
      ocr_hint: false,
    });
    expect(none?.command).toBe("ollama pull qwen3.5:9b");
    expect(none?.body).toContain("PDF statements need a model that reads images.");
    expect(none?.body).toContain("Run this command in a terminal first");
  });

  it("ends every non-ready body with the OCR sentence when ocr_hint is set", () => {
    const states: PdfSetupState[] = [
      { kind: "ollama_unreachable", detail: "refused", ocr_hint: true },
      { kind: "ollama_unreachable", detail: null, ocr_hint: true },
      { kind: "no_models", pull_command: "ollama pull qwen3.5:9b", ocr_hint: true },
      { kind: "no_model_chosen", vision_installed: null, pull_command: "x", ocr_hint: true },
      {
        kind: "model_missing",
        model: "m",
        vision_installed: "v",
        pull_command: null,
        ocr_hint: true,
      },
      { kind: "no_vision", model: "m", vision_installed: null, pull_command: "x", ocr_hint: true },
    ];
    for (const s of states) {
      const withHint = pdfSetupMessage(s);
      const without = pdfSetupMessage({ ...s, ocr_hint: false } as PdfSetupState);
      expect(withHint?.body.endsWith(OCR_SENTENCE)).toBe(true);
      expect(withHint?.body).toBe(`${without?.body}${OCR_SENTENCE}`);
      expect(without?.body).not.toContain("OCR");
    }
  });

  it("uses no em dashes in any message", () => {
    const states: PdfSetupState[] = [
      { kind: "ollama_unreachable", detail: "refused", ocr_hint: true },
      { kind: "no_models", pull_command: "ollama pull qwen3.5:9b", ocr_hint: true },
      { kind: "no_model_chosen", vision_installed: "v", pull_command: null, ocr_hint: true },
      { kind: "no_model_chosen", vision_installed: null, pull_command: "x", ocr_hint: true },
      {
        kind: "model_missing",
        model: "m",
        vision_installed: "v",
        pull_command: null,
        ocr_hint: true,
      },
      { kind: "no_vision", model: "m", vision_installed: null, pull_command: "x", ocr_hint: true },
    ];
    for (const s of states) {
      const msg = pdfSetupMessage(s);
      expect(msg).not.toBeNull();
      expect(`${msg?.title}${msg?.body}`).not.toMatch(/[—–]/);
    }
  });
});

describe("PDF engine (PDFium) missing", () => {
  it("isPdfEngineMissing matches the Rust PDFium load error and nothing else", () => {
    expect(
      isPdfEngineMissing(
        "PDFium library not found; tried: /a/libpdfium.so (LoadLibraryError(...))",
      ),
    ).toBe(true);
    expect(isPdfEngineMissing("PDF file not found: /x.pdf")).toBe(false);
    expect(isPdfEngineMissing("not a PDF")).toBe(false);
    expect(isPdfEngineMissing("")).toBe(false);
  });

  it("pdfEngineMessage('dev') gives the fetch command to run", () => {
    expect(pdfEngineMessage("dev")).toEqual({
      title: "The PDF reader isn't installed yet",
      body: "fin-app reads PDFs with the PDFium library, which npm install and npm run tauri dev download automatically. That download didn't finish on this computer. Run this command in the fin-app folder, then press Check again.",
      command: "node scripts/fetch-pdfium.mjs",
      open_settings: false,
    });
  });

  it("pdfEngineMessage('release') says to reinstall, with no command", () => {
    expect(pdfEngineMessage("release")).toEqual({
      title: "The PDF reader is missing",
      body: "This copy of fin-app is missing the PDFium library it uses to read PDFs. Reinstall fin-app from the latest release, then press Check again.",
      command: null,
      open_settings: false,
    });
  });
});
