import { describe, expect, it } from "vitest";
import {
  RECOMMENDATIONS_VERSION,
  classifyHardwareTier,
  isToolCapableLocalModel,
  recommendModel,
} from "../../src/core/model-policy";
import type { GpuInfo, HardwareProfile, LlmModelInfo, LoadedModel } from "../../src/core/llm-types";

const GIB = 2 ** 30;

function gpu(over: Partial<GpuInfo> = {}): GpuInfo {
  return {
    vendor: "nvidia",
    name: "gpu",
    vramBytes: 12 * GIB,
    unifiedMemory: false,
    discrete: true,
    driver: null,
    source: "nvml",
    ...over,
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

function model(name: string, sizeGB: number, over: Partial<LlmModelInfo> = {}): LlmModelInfo {
  return {
    name,
    digest: name,
    sizeBytes: sizeGB * 1e9,
    capabilities: ["completion", "tools"],
    contextLength: null,
    parameterSize: null,
    quantization: null,
    family: null,
    license: null,
    remote: false,
    ...over,
  };
}

const vramTier = (vramGiB: number, ram = 62) =>
  classifyHardwareTier(profile(ram, gpu({ vramBytes: vramGiB * GIB })));

describe("classifyHardwareTier", () => {
  it("version constant", () => expect(RECOMMENDATIONS_VERSION).toBe("2026-12"));

  it.each([
    [6 - 1 / GIB, "cpu-32plus"],
    [6, "vram-6-8"],
    [10 - 1 / GIB, "vram-6-8"],
    [10, "vram-12"],
    [14 - 1 / GIB, "vram-12"],
    [14, "vram-16-24"],
    [24 - 1 / GIB, "vram-16-24"],
    [24, "vram-24plus"],
  ])("discrete VRAM %d GiB -> %s", (v, tier) => {
    expect(vramTier(v)).toBe(tier);
  });

  it("small VRAM falls to cpu rules by RAM", () => {
    expect(classifyHardwareTier(profile(16, gpu({ vramBytes: 4 * GIB })))).toBe("cpu-16");
  });

  it.each([
    [24 - 1 / GIB, "cpu-16"],
    [24, "cpu-32plus"],
    [8, "cpu-16"],
  ])("no gpu RAM %d GiB -> %s", (ram, tier) => {
    expect(classifyHardwareTier(profile(ram, null))).toBe(tier);
  });

  it("unknown VRAM on discrete gpu uses cpu rules", () => {
    expect(classifyHardwareTier(profile(16, gpu({ vramBytes: null })))).toBe("cpu-16");
    expect(classifyHardwareTier(profile(32, gpu({ vramBytes: null })))).toBe("cpu-32plus");
  });

  it("integrated non-apple gpu uses cpu rules", () => {
    const igpu = gpu({ vendor: "intel", discrete: false, vramBytes: 1 * GIB });
    expect(classifyHardwareTier(profile(16, igpu))).toBe("cpu-16");
  });

  it.each([
    [16, "apple-16"],
    [24 - 1 / GIB, "apple-16"],
    [24, "apple-32"],
    [48 - 1 / GIB, "apple-32"],
    [48, "apple-64plus"],
    [128, "apple-64plus"],
  ])("apple RAM %d GiB -> %s", (ram, tier) => {
    const a = gpu({ vendor: "apple", unifiedMemory: true, discrete: false, vramBytes: null });
    expect(classifyHardwareTier(profile(ram, a))).toBe(tier);
  });
});

describe("isToolCapableLocalModel", () => {
  it("requires tools and non-remote", () => {
    expect(isToolCapableLocalModel(model("a", 1))).toBe(true);
    expect(isToolCapableLocalModel(model("a", 1, { capabilities: ["completion"] }))).toBe(false);
    expect(isToolCapableLocalModel(model("a", 1, { remote: true }))).toBe(false);
  });
});

describe("recommendModel", () => {
  const installed = [
    model("qwen3.6:35b", 22, { capabilities: ["completion", "tools", "vision"] }),
    model("gemma4:26b", 17),
    model("gpt-oss:latest", 13),
    model("qwen3.5:9b", 6.6),
    model("qwen2.5-coder:1.5b", 1, { capabilities: ["completion"] }),
    model("nomic-embed-text", 0.3, { capabilities: ["embedding"] }),
  ];
  const igpu = gpu({ vendor: "intel", discrete: false, vramBytes: null, source: "sysfs" });
  const def = {
    ...profile(62, gpu({ name: "RTX 4000 Ada", vramBytes: 12 * GIB })),
    gpus: [gpu({ vramBytes: 12 * GIB }), igpu],
  };

  it("default profile picks qwen3.6:35b at vram-12", () => {
    const r = recommendModel(def, installed);
    expect(r.tier).toBe("vram-12");
    expect(r.installedChoice).toBe("qwen3.6:35b");
    expect(r.numCtx).toBe(16384);
    expect(r.reason).toContain("vram-12");
    // 22 GB > 12 GiB VRAM
    expect(r.warnings).toContain("model larger than GPU memory; expect slower responses");
  });

  it("normalizes :latest both ways", () => {
    const p = profile(62, gpu({ vramBytes: 12 * GIB }));
    const a = recommendModel(p, [model("gpt-oss", 13)]);
    expect(a.installedChoice).toBe("gpt-oss");
    const b = recommendModel(profile(32, null), [model("gpt-oss:latest", 13)]);
    expect(b.installedChoice).toBe("gpt-oss:latest");
  });

  it("falls back to largest installed model that fits", () => {
    const p = profile(16, null); // cpu-16, usable 12 GiB ~ 12.88e9
    const r = recommendModel(p, [model("foo:7b", 4), model("bar:13b", 8), model("huge", 40)]);
    expect(r.tier).toBe("cpu-16");
    expect(r.installedChoice).toBe("bar:13b");
  });

  it("fallback boundary: size equal to usable fits, above does not", () => {
    const p = profile(16, null);
    const usable = 0.75 * 16 * GIB;
    const fits = { ...model("fits", 1), sizeBytes: usable };
    const over = { ...model("over", 1), sizeBytes: usable + 1 };
    expect(recommendModel(p, [fits, over]).installedChoice).toBe("fits");
    expect(recommendModel(p, [over]).installedChoice).toBeNull();
  });

  it("discrete fallback usable = vram + 50% RAM", () => {
    const p = profile(20, gpu({ vramBytes: 8 * GIB })); // vram-6-8, usable 18 GiB
    const usable = 18 * GIB;
    const fits = { ...model("fits", 1), sizeBytes: usable };
    const over = { ...model("over", 1), sizeBytes: usable + 1 };
    expect(recommendModel(p, [fits]).installedChoice).toBe("fits");
    expect(recommendModel(p, [over]).installedChoice).toBeNull();
  });

  it("nothing installed -> null with pull hint", () => {
    const r = recommendModel(def, []);
    expect(r.installedChoice).toBeNull();
    expect(r.reason).toContain("no tool-capable local model installed — pull qwen3.6:35b");
    expect(r.reason).toContain("vram-12");
  });

  it("only non-tool models -> null", () => {
    const r = recommendModel(def, installed.slice(4));
    expect(r.installedChoice).toBeNull();
  });

  it("remote model ignored with warning", () => {
    const remote = model("qwen3.6:35b", 1, { remote: true });
    const r = recommendModel(def, [remote, model("qwen3.5:9b", 6.6)]);
    expect(r.installedChoice).toBe("qwen3.5:9b");
    expect(r.warnings).toContain("remote/cloud models are installed and will be ignored");
    expect(recommendModel(def, installed).warnings).not.toContain(
      "remote/cloud models are installed and will be ignored",
    );
  });

  it("partial offload warning from loaded", () => {
    const partial: LoadedModel[] = [
      { name: "qwen3.6:35b", sizeBytes: 22e9, sizeVramBytes: 10e9, contextLength: null },
    ];
    expect(recommendModel(def, installed, partial).warnings).toContain("partial CPU offload");
    const full: LoadedModel[] = [
      { name: "qwen3.6:35b", sizeBytes: 22e9, sizeVramBytes: 22e9, contextLength: null },
    ];
    expect(recommendModel(def, installed, full).warnings).not.toContain("partial CPU offload");
    expect(recommendModel(def, installed).warnings).not.toContain("partial CPU offload");
  });

  it("no GPU-size warning on cpu tiers", () => {
    const r = recommendModel(profile(62, null), [model("gpt-oss:20b", 13)]);
    expect(r.warnings).toEqual([]);
  });

  it("GPU-size warning only when the choice is larger than VRAM", () => {
    const p = profile(62, gpu({ vramBytes: 12 * GIB }));
    const msg = "model larger than GPU memory; expect slower responses";
    const at = { ...model("qwen3.5:9b", 1), sizeBytes: 12 * GIB };
    const over = { ...model("qwen3.5:9b", 1), sizeBytes: 12 * GIB + 1 };
    expect(recommendModel(p, [model("qwen3.5:9b", 6.6)]).warnings).not.toContain(msg);
    expect(recommendModel(p, [at]).warnings).not.toContain(msg);
    expect(recommendModel(p, [over]).warnings).toContain(msg);
  });

  const apple = gpu({ vendor: "apple", unifiedMemory: true, discrete: false, vramBytes: null });
  it.each([
    ["cpu-16", profile(16, null), ["qwen3.5:9b"], 8192],
    [
      "cpu-32plus",
      profile(62, null),
      ["gpt-oss:20b", "gpt-oss:latest", "qwen3.6:35b", "qwen3.5:9b"],
      8192,
    ],
    ["vram-6-8", profile(62, gpu({ vramBytes: 8 * GIB })), ["qwen3.5:9b"], 16384],
    [
      "vram-12",
      profile(62, gpu({ vramBytes: 12 * GIB })),
      ["qwen3.6:35b", "qwen3.5:9b", "gpt-oss:20b", "gpt-oss:latest", "gemma4:26b"],
      16384,
    ],
    [
      "vram-16-24",
      profile(62, gpu({ vramBytes: 16 * GIB })),
      ["qwen3.6:35b", "gemma4:26b", "gpt-oss:20b", "qwen3.5:9b"],
      16384,
    ],
    [
      "vram-24plus",
      profile(62, gpu({ vramBytes: 24 * GIB })),
      ["qwen3.6:35b", "gemma4:26b", "gpt-oss:20b"],
      32768,
    ],
    ["apple-16", profile(16, apple), ["qwen3.5:9b", "gemma4:12b"], 8192],
    ["apple-32", profile(32, apple), ["qwen3.6:35b-mlx", "qwen3.6:35b", "qwen3.5:9b"], 16384],
    ["apple-64plus", profile(64, apple), ["qwen3.6:35b", "gemma4:26b", "qwen3.5:9b"], 32768],
  ] as const)("recommendation table row %s", (tier, p, candidates, numCtx) => {
    const r = recommendModel(p, []);
    expect(r.tier).toBe(tier);
    expect(r.candidates).toEqual(candidates);
    expect(r.numCtx).toBe(numCtx);
    expect(r.reason).toContain(`pull ${candidates[0]}`);
    expect(r.reason).toContain(tier);
  });

  it("candidate order per tier is table order", () => {
    expect(recommendModel(profile(62, null), []).candidates).toEqual([
      "gpt-oss:20b",
      "gpt-oss:latest",
      "qwen3.6:35b",
      "qwen3.5:9b",
    ]);
  });
});
