/** AI setup diagnosis for reading a PDF, and the guidance shown for it. No SQL, no I/O. */
import type { HardwareProfile, LlmModelInfo } from "../llm-types";
import { recommendModel } from "../model-policy";
import {
  DEFAULT_VISION_PULL,
  VISION_MODEL_CANDIDATES,
  type PdfInstallKind,
  type PdfSetupInput,
  type PdfSetupMessage,
  type PdfSetupState,
} from "./types";

const OCR_HINT =
  " This PDF is a scan: you can also download the OCR models in Settings → AI assistant.";

/** A model name without a trailing `:latest` tag, for comparisons. */
function stripLatest(name: string): string {
  return name.endsWith(":latest") ? name.slice(0, -":latest".length) : name;
}

function hasVision(m: LlmModelInfo): boolean {
  return m.capabilities.includes("vision");
}

/** Diagnoses whether a vision model is ready, and if not, why. */
export function diagnosePdfSetup(input: PdfSetupInput): PdfSetupState {
  const ocr_hint = !input.has_text_layer && !input.ocr_installed;
  if (!input.reachable || input.models === null) {
    return { kind: "ollama_unreachable", detail: input.reachable_detail, ocr_hint };
  }
  const local = input.models.filter((m) => m.remote === false);
  const pull = `ollama pull ${visionPullCandidate(input.hardware)}`;
  if (local.length === 0) {
    return { kind: "no_models", pull_command: pull, ocr_hint };
  }
  const visionModel = local.find(hasVision);
  const vision_installed = visionModel ? visionModel.name : null;
  const pull_command = vision_installed === null ? pull : null;
  const chosen = input.chosen_model;
  if (chosen === null) {
    return { kind: "no_model_chosen", vision_installed, pull_command, ocr_hint };
  }
  const info = local.find((m) => stripLatest(m.name) === stripLatest(chosen));
  if (!info) {
    return { kind: "model_missing", model: chosen, vision_installed, pull_command, ocr_hint };
  }
  if (!hasVision(info)) {
    return { kind: "no_vision", model: chosen, vision_installed, pull_command, ocr_hint };
  }
  return { kind: "ready", model: chosen };
}

/** Guidance for choosing a vision model: name the installed one, or the command to run first. */
function chooseGuidance(vision_installed: string | null): string {
  return vision_installed !== null
    ? `Choose ${vision_installed} as the Statements model in Settings → AI assistant, then press Check again.`
    : "Run this command in a terminal first, then choose the new model as the Statements model in Settings → AI assistant and press Check again.";
}

/** The plain-text guidance for a setup state; null when the state is `ready`. */
export function pdfSetupMessage(state: PdfSetupState): PdfSetupMessage | null {
  let msg: PdfSetupMessage;
  switch (state.kind) {
    case "ready":
      return null;
    case "ollama_unreachable": {
      let body =
        "The vision model that reads PDF statements runs in Ollama on this computer. If Ollama isn't installed, install it from ollama.com. Start Ollama, then press Check again.";
      if (state.detail !== null) body += ` (${state.detail})`;
      msg = { title: "Ollama isn't running", body, command: null, open_settings: true };
      break;
    }
    case "no_models":
      msg = {
        title: "No AI model installed",
        body: "Ollama has no models yet. Run this command in a terminal, then press Check again.",
        command: state.pull_command,
        open_settings: false,
      };
      break;
    case "no_model_chosen":
      msg = {
        title: "Choose a Statements model",
        body: `No model is chosen for reading statements. ${chooseGuidance(state.vision_installed)}`,
        command: state.pull_command,
        open_settings: true,
      };
      break;
    case "model_missing":
      msg = {
        title: `${state.model} isn't installed`,
        body: `The Statements model you chose is not installed in Ollama. ${chooseGuidance(state.vision_installed)}`,
        command: state.pull_command,
        open_settings: true,
      };
      break;
    case "no_vision":
      msg = {
        title: `${state.model} can't read statement pages`,
        body: `PDF statements need a model that reads images. ${chooseGuidance(state.vision_installed)}`,
        command: state.pull_command,
        open_settings: true,
      };
      break;
  }
  if (state.ocr_hint) msg = { ...msg, body: msg.body + OCR_HINT };
  return msg;
}

/** The prefix of the Rust error returned when the PDFium library cannot be loaded. */
export const PDF_ENGINE_MISSING = "PDFium library not found";

/** True when an error message says the PDFium library (the PDF reader) is missing. */
export function isPdfEngineMissing(message: string): boolean {
  return message.includes(PDF_ENGINE_MISSING);
}

/** The setup guidance shown when the PDFium library is missing, for a dev or installed copy. */
export function pdfEngineMessage(install: PdfInstallKind): PdfSetupMessage {
  if (install === "dev") {
    return {
      title: "The PDF reader isn't installed yet",
      body: "fin-app reads PDFs with the PDFium library, which npm install and npm run tauri dev download automatically. That download didn't finish on this computer. Run this command in the fin-app folder, then press Check again.",
      command: "node scripts/fetch-pdfium.mjs",
      open_settings: false,
    };
  }
  return {
    title: "The PDF reader is missing",
    body: "This copy of fin-app is missing the PDFium library it uses to read PDFs. Reinstall fin-app from the latest release, then press Check again.",
    command: null,
    open_settings: false,
  };
}

/** The vision model to suggest pulling for this hardware (fallback `DEFAULT_VISION_PULL`). */
export function visionPullCandidate(hardware: HardwareProfile | null): string {
  if (hardware === null) return DEFAULT_VISION_PULL;
  const vision = new Set(VISION_MODEL_CANDIDATES.map(stripLatest));
  const hit = recommendModel(hardware, []).candidates.find((c) => vision.has(stripLatest(c)));
  return hit === undefined ? DEFAULT_VISION_PULL : stripLatest(hit);
}
