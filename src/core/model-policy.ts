/** Hardware tiering and model recommendation. Pure: no I/O, no clock, no SQL. */
import type {
  HardwareProfile,
  HardwareTier,
  LlmModelInfo,
  LoadedModel,
  ModelRecommendation,
} from "./llm-types";

export const RECOMMENDATIONS_VERSION = "2026-12";

const GIB = 2 ** 30;

const TABLE: Record<HardwareTier, { candidates: string[]; numCtx: number }> = {
  "cpu-16": { candidates: ["qwen3.5:9b"], numCtx: 8192 },
  "cpu-32plus": {
    candidates: ["gpt-oss:20b", "gpt-oss:latest", "qwen3.6:35b", "qwen3.5:9b"],
    numCtx: 8192,
  },
  "vram-6-8": { candidates: ["qwen3.5:9b"], numCtx: 16384 },
  "vram-12": {
    candidates: ["qwen3.6:35b", "qwen3.5:9b", "gpt-oss:20b", "gpt-oss:latest", "gemma4:26b"],
    numCtx: 16384,
  },
  "vram-16-24": {
    candidates: ["qwen3.6:35b", "gemma4:26b", "gpt-oss:20b", "qwen3.5:9b"],
    numCtx: 16384,
  },
  "vram-24plus": { candidates: ["qwen3.6:35b", "gemma4:26b", "gpt-oss:20b"], numCtx: 32768 },
  "apple-16": { candidates: ["qwen3.5:9b", "gemma4:12b"], numCtx: 8192 },
  "apple-32": { candidates: ["qwen3.6:35b-mlx", "qwen3.6:35b", "qwen3.5:9b"], numCtx: 16384 },
  "apple-64plus": { candidates: ["qwen3.6:35b", "gemma4:26b", "qwen3.5:9b"], numCtx: 32768 },
};

export function classifyHardwareTier(p: HardwareProfile): HardwareTier {
  const ramGiB = p.totalRamBytes / GIB;
  const gpu = p.primaryGpu;
  if (gpu && gpu.vendor === "apple") {
    if (ramGiB < 24) return "apple-16";
    if (ramGiB < 48) return "apple-32";
    return "apple-64plus";
  }
  if (gpu && gpu.discrete && gpu.vramBytes !== null) {
    const v = gpu.vramBytes / GIB;
    if (v >= 24) return "vram-24plus";
    if (v >= 14) return "vram-16-24";
    if (v >= 10) return "vram-12";
    if (v >= 6) return "vram-6-8";
  }
  return ramGiB < 24 ? "cpu-16" : "cpu-32plus";
}

export function isToolCapableLocalModel(m: LlmModelInfo): boolean {
  return m.capabilities.includes("tools") && m.remote === false;
}

function normName(name: string): string {
  return name.endsWith(":latest") ? name.slice(0, -":latest".length) : name;
}

export function recommendModel(
  p: HardwareProfile,
  installed: LlmModelInfo[],
  loaded?: LoadedModel[],
): ModelRecommendation {
  const tier = classifyHardwareTier(p);
  const { candidates, numCtx } = TABLE[tier];
  const discrete = tier.startsWith("vram");
  const vram = p.primaryGpu?.vramBytes ?? 0;
  const usable = discrete ? vram + 0.5 * p.totalRamBytes : 0.75 * p.totalRamBytes;
  const capable = installed.filter(isToolCapableLocalModel);

  let choice: LlmModelInfo | null = null;
  for (const c of candidates) {
    const hit = capable.find((m) => normName(m.name) === normName(c));
    if (hit) {
      choice = hit;
      break;
    }
  }
  let fallback = false;
  if (!choice) {
    for (const m of capable) {
      if (m.sizeBytes <= usable && (!choice || m.sizeBytes > choice.sizeBytes)) choice = m;
    }
    fallback = choice !== null;
  }

  const warnings: string[] = [];
  let reason: string;
  if (choice) {
    reason = fallback
      ? `Tier ${tier}: no recommended model is installed, so the largest installed tool-capable model that fits (${choice.name}) was chosen.`
      : `Tier ${tier}: ${choice.name} is the best installed tool-capable local model for this hardware.`;
    const name = normName(choice.name);
    const entry = loaded?.find((l) => normName(l.name) === name);
    if (entry && entry.sizeVramBytes < entry.sizeBytes) warnings.push("partial CPU offload");
    if (discrete && choice.sizeBytes > vram) {
      warnings.push("model larger than GPU memory; expect slower responses");
    }
  } else {
    reason = `no tool-capable local model installed — pull ${candidates[0]} (tier ${tier})`;
  }
  if (installed.some((m) => m.remote)) {
    warnings.push("remote/cloud models are installed and will be ignored");
  }

  return {
    tier,
    candidates: [...candidates],
    installedChoice: choice ? choice.name : null,
    numCtx,
    reason,
    warnings,
  };
}
