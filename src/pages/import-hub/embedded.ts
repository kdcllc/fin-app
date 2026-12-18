/**
 * The contract every importer follows when the Import page embeds it (goal
 * one-import-screen): the props it takes and the stages it reports to the page's one
 * step bar (Choose file, Check, Review, Done).
 */
import type { ImportStage } from "../../core";
import type { WizardStepItem } from "../import/WizardSteps";

/** Props of an importer running inside the Import page. */
export interface EmbeddedImporterProps {
  /** The file paths the user chose on the Import page. */
  paths: string[];
  /** Called whenever the importer moves to another stage. */
  onStageChange: (stage: ImportStage) => void;
  /** Called while the importer is reading or saving, so the page can hold other actions. */
  onBusyChange?: (busy: boolean) => void;
  /** Opens another page, for example Settings on its GnuCash tab. */
  onOpenPage?: (pageId: string, params?: { settingsTab?: string }) => void;
}

const STAGE_LABELS: Record<ImportStage, string> = {
  choose: "Choose file",
  check: "Check",
  review: "Review",
  done: "Done",
};

/** The step-bar label of an import stage. */
export function importerStageLabel(stage: ImportStage): string {
  return STAGE_LABELS[stage];
}

/** The Import page's four steps in order, shaped for `WizardSteps`. */
export const IMPORT_HUB_STEPS: Array<WizardStepItem<ImportStage> & { label: string }> = (
  ["choose", "check", "review", "done"] as const
).map((id) => ({ id, label: STAGE_LABELS[id] }));
