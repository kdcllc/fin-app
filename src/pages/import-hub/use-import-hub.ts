/**
 * State of the Import page (goal one-import-screen): the files the user chose, what they were
 * detected as, the importer kind in use (detected or picked under **Not right?**), the stage the
 * running importer reports and whether it is busy. File access goes through injectable deps.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  IMPORT_KIND_LABELS,
  IMPORT_PICKER_EXTENSIONS,
  detectImportBatch,
  type ImportBatchDetection,
  type ImportDetector,
  type ImportFileSniff,
  type ImportKind,
  type ImportStage,
} from "../../core";
import { sniffImportFile } from "../../import-sniff";

export interface ImportHubDeps {
  /** Injectable file picker (tests); default is the Tauri open dialog, several files allowed. */
  pickPaths?: () => Promise<string[] | null>;
  /** Injectable file reader for detection (tests); default is `sniffImportFile`. */
  sniff?: (path: string) => Promise<ImportFileSniff>;
  /** Installed modules' importers; they take part in detection (none: core detection only). */
  detectors?: readonly ImportDetector[];
  /**
   * False while the installed modules are still being looked up: a file chosen meanwhile waits
   * for them, so a module's importer is never skipped. Default true.
   */
  detectorsReady?: boolean;
}

/** Opens the Tauri file dialog with one filter listing every extension the Import page reads. */
export async function defaultPickPaths(): Promise<string[] | null> {
  const picked = await open({
    multiple: true,
    filters: [{ name: "Files fin-app can import", extensions: [...IMPORT_PICKER_EXTENSIONS] }],
  });
  if (picked === null) return null;
  return Array.isArray(picked) ? picked : [picked];
}

function defaultSniff(path: string): Promise<ImportFileSniff> {
  return sniffImportFile(path);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The one line that names what the chosen files are, such as "Bank statement · PDF · march.pdf". */
export function detectionLine(
  kind: ImportKind,
  paths: string[],
  detection: ImportBatchDetection,
  moduleLabel: string | null = null,
): string {
  const label = kind === "module" && moduleLabel !== null ? moduleLabel : IMPORT_KIND_LABELS[kind];
  if (paths.length > 1) return `${label} · ${paths.length} files`;
  let format = detection.files[0]?.formatLabel ?? "";
  // "GnuCash book (SQLite)" under the label "GnuCash book" reads as "SQLite".
  if (format.startsWith(label))
    format = format
      .slice(label.length)
      .replace(/^\s*\((.*)\)$/, "$1")
      .trim();
  return [label, format, baseName(paths[0] ?? "")].filter((part) => part !== "").join(" · ");
}

/** An importer the user can run on the chosen file: a core kind, or one installed module's importer. */
export interface ImportChoice {
  kind: ImportKind;
  /** The module importer id when `kind` is "module"; null otherwise. */
  moduleId: string | null;
  label: string;
}

/**
 * The importers offered under **Not right?**: every valid choice for a single file except the one
 * in use. A module choice is named by its importer's label.
 */
export function otherKinds(
  detection: ImportBatchDetection,
  kind: ImportKind | null,
  moduleId: string | null = null,
): ImportChoice[] {
  if (detection.files.length !== 1 || detection.problem !== null || detection.kind === null) {
    return [];
  }
  const file = detection.files[0];
  const all: ImportChoice[] = [];
  const primaryModule = file.moduleImporterId;
  const named = (id: string): string =>
    file.moduleAlternatives?.find((m) => m.id === id)?.label ?? id;
  if (detection.kind === "module" && primaryModule !== null) {
    all.push({ kind: "module", moduleId: primaryModule, label: named(primaryModule) });
  } else {
    all.push({ kind: detection.kind, moduleId: null, label: IMPORT_KIND_LABELS[detection.kind] });
  }
  for (const k of file.alternatives) {
    if (k === "module") {
      for (const m of file.moduleAlternatives ?? []) {
        all.push({ kind: "module", moduleId: m.id, label: m.label });
      }
    } else all.push({ kind: k, moduleId: null, label: IMPORT_KIND_LABELS[k] });
  }
  return all.filter((c) => !(c.kind === kind && c.moduleId === moduleId));
}

export interface ImportHubState {
  /** The chosen file paths; empty before a file is chosen. */
  paths: string[];
  detection: ImportBatchDetection | null;
  /** The importer in use; null when nothing can be imported. */
  kind: ImportKind | null;
  /** The module importer in use when `kind` is "module"; null otherwise. */
  moduleId: string | null;
  /** Grows with every new choice, so the importer re-mounts. */
  round: number;
}

const EMPTY: ImportHubState = { paths: [], detection: null, kind: null, moduleId: null, round: 0 };

export function useImportHub({
  pickPaths = defaultPickPaths,
  sniff = defaultSniff,
  detectors,
  detectorsReady = true,
}: ImportHubDeps) {
  const [state, setState] = useState<ImportHubState>(EMPTY);
  const [stage, setStage] = useState<ImportStage>("choose");
  const [importerBusy, setImporterBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const chooseSeq = useRef(0);
  // The newest detectors, and the choices waiting for them to be ready.
  const latest = useRef({ detectors, ready: detectorsReady });
  const waiting = useRef<Array<() => void>>([]);
  useEffect(() => {
    latest.current = { detectors, ready: detectorsReady };
    if (detectorsReady) for (const resume of waiting.current.splice(0)) resume();
  }, [detectors, detectorsReady]);

  /** Opens the picker, reads what detection needs from each file and decides the importer. */
  const choose = useCallback(
    async (options: { preferStatement?: boolean } = {}) => {
      const seq = ++chooseSeq.current;
      setPickError(null);
      let paths: string[] | null;
      try {
        paths = await pickPaths();
      } catch (error) {
        if (seq === chooseSeq.current) setPickError(errorText(error));
        return;
      }
      if (seq !== chooseSeq.current || paths === null || paths.length === 0) return;
      setReading(true);
      try {
        const sniffs = await Promise.all(paths.map((path) => sniff(path)));
        if (seq !== chooseSeq.current) return;
        if (!latest.current.ready) {
          await new Promise<void>((resume) => waiting.current.push(resume));
          if (seq !== chooseSeq.current) return;
        }
        const detection = detectImportBatch(sniffs, latest.current.detectors);
        const chosen = paths;
        // The bank statement card asks for the statement importer when the sniff agrees with it.
        const forceStatement =
          options.preferStatement === true &&
          detection.problem === null &&
          detection.files.length > 0 &&
          detection.files.every((f) => f.alternatives.includes("statement")) &&
          detection.kind !== "statement";
        const useStatement = options.preferStatement === true && detection.kind === "statement";
        setState((prev) => ({
          paths: chosen,
          detection,
          kind:
            detection.problem !== null
              ? null
              : forceStatement || useStatement
                ? "statement"
                : detection.kind,
          moduleId:
            detection.problem !== null || forceStatement || useStatement
              ? null
              : detection.moduleImporterId,
          round: prev.round + 1,
        }));
        setImporterBusy(false);
        setStage(detection.problem === null && detection.kind !== null ? "check" : "choose");
      } catch (error) {
        if (seq === chooseSeq.current) setPickError(errorText(error));
      } finally {
        if (seq === chooseSeq.current) setReading(false);
      }
    },
    [pickPaths, sniff],
  );

  /** Runs the importer of another kind on the same files (from **Not right?**). */
  const chooseKind = useCallback((kind: ImportKind, moduleId: string | null = null) => {
    setState((prev) => ({ ...prev, kind, moduleId, round: prev.round + 1 }));
    setImporterBusy(false);
    setStage("check");
  }, []);

  /** An embedded importer moved to another stage; a finished import refreshes the history. */
  const handleStage = useCallback((next: ImportStage) => {
    setStage(next);
    if (next === "done") setHistoryKey((n) => n + 1);
  }, []);

  const refreshHistory = useCallback(() => setHistoryKey((n) => n + 1), []);

  return {
    ...state,
    stage,
    importerBusy,
    setImporterBusy,
    reading,
    pickError,
    clearPickError: () => setPickError(null),
    historyKey,
    refreshHistory,
    choose,
    chooseKind,
    handleStage,
  };
}
