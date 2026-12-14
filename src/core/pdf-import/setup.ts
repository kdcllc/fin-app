/* eslint-disable @typescript-eslint/no-unused-vars -- stub with final signatures; task 04 replaces the bodies and removes this line. */
/** AI setup diagnosis for reading a PDF, and the guidance shown for it. No SQL, no I/O. */
import type { HardwareProfile } from "../llm-types";
import type { PdfSetupInput, PdfSetupMessage, PdfSetupState } from "./types";

/** Diagnoses whether a vision model is ready, and if not, why. */
export function diagnosePdfSetup(_input: PdfSetupInput): PdfSetupState {
  throw new Error("not implemented");
}

/** The plain-text guidance for a setup state; null when the state is `ready`. */
export function pdfSetupMessage(_state: PdfSetupState): PdfSetupMessage | null {
  throw new Error("not implemented");
}

/** The vision model to suggest pulling for this hardware (fallback `DEFAULT_VISION_PULL`). */
export function visionPullCandidate(_hardware: HardwareProfile | null): string {
  throw new Error("not implemented");
}
