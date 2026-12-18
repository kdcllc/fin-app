/**
 * State of the Import page (goal one-import-screen): the files the user chose, what they were
 * detected as, the importer kind in use (detected or picked under **Not right?**), the stage the
 * running importer reports and whether it is busy. File access goes through injectable deps.
 */
import { useCallback, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  IMPORT_KIND_LABELS,
  IMPORT_PICKER_EXTENSIONS,
  detectImportBatch,
  type ImportBatchDetection,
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
): string {
  const label = IMPORT_KIND_LABELS[kind];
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

/** The kinds offered under **Not right?**: every valid kind for a single file except the one in use. */
export function otherKinds(detection: ImportBatchDetection, kind: ImportKind | null): ImportKind[] {
  if (detection.files.length !== 1 || detection.problem !== null || detection.kind === null) {
    return [];
  }
  const valid = [detection.kind, ...detection.files[0].alternatives];
  return valid.filter((k) => k !== kind);
}

export interface ImportHubState {
  /** The chosen file paths; empty before a file is chosen. */
  paths: string[];
  detection: ImportBatchDetection | null;
  /** The importer in use; null when nothing can be imported. */
  kind: ImportKind | null;
  /** Grows with every new choice, so the importer re-mounts. */
  round: number;
}

const EMPTY: ImportHubState = { paths: [], detection: null, kind: null, round: 0 };

export function useImportHub({
  pickPaths = defaultPickPaths,
  sniff = defaultSniff,
}: ImportHubDeps) {
  const [state, setState] = useState<ImportHubState>(EMPTY);
  const [stage, setStage] = useState<ImportStage>("choose");
  const [importerBusy, setImporterBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);
  const chooseSeq = useRef(0);

  /** Opens the picker, reads what detection needs from each file and decides the importer. */
  const choose = useCallback(async () => {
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
      const detection = detectImportBatch(sniffs);
      const chosen = paths;
      setState((prev) => ({
        paths: chosen,
        detection,
        kind: detection.problem === null ? detection.kind : null,
        round: prev.round + 1,
      }));
      setImporterBusy(false);
      setStage(detection.problem === null && detection.kind !== null ? "check" : "choose");
    } catch (error) {
      if (seq === chooseSeq.current) setPickError(errorText(error));
    } finally {
      if (seq === chooseSeq.current) setReading(false);
    }
  }, [pickPaths, sniff]);

  /** Runs the importer of another kind on the same files (from **Not right?**). */
  const chooseKind = useCallback((kind: ImportKind) => {
    setState((prev) => ({ ...prev, kind, round: prev.round + 1 }));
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
