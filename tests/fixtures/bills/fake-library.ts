/**
 * In-memory stand-in for the Rust bills commands (archive, scans, index write) and the PDF text
 * commands, installed on a mocked Tauri `invoke`. All values are invented.
 */
import type { SourceScanEntry } from "../../../src/core";

export interface FakeFile {
  sha256: string;
  /** Text of each page; `""` is a scanned page with no text layer. */
  pages: string[];
}

export interface FakeLibrary {
  /** Files available as upload / backfill sources, keyed by absolute path. */
  sources: Map<string, FakeFile>;
  /** Files on the "disk" below the book folder, keyed by relative path. */
  stored: Map<string, FakeFile & { absolutePath: string }>;
  sourceEntries: SourceScanEntry[];
  indexWrites: Array<{ area: string; csvText: string }>;
  archiveCalls: number;
  /** Put a file straight into the library (as if the user copied it there). */
  addLibraryFile(relativePath: string, file: FakeFile): string;
  handle(cmd: string, args?: Record<string, unknown>): unknown;
}

export const BOOK_DIR = "/invented-book";

function pdfPage(index: number, text: string) {
  return {
    index,
    width: 100,
    height: 100,
    runs:
      text === "" ? [] : [{ text, x: 0, y: 0, width: 10, height: 10, font_size: 10 }],
  };
}

export function createFakeLibrary(): FakeLibrary {
  const lib: FakeLibrary = {
    sources: new Map(),
    stored: new Map(),
    sourceEntries: [],
    indexWrites: [],
    archiveCalls: 0,
    addLibraryFile(relativePath, file) {
      const absolutePath = `${BOOK_DIR}/${relativePath}`;
      lib.stored.set(relativePath, { ...file, absolutePath });
      return absolutePath;
    },
    handle(cmd, args) {
      switch (cmd) {
        case "bills_archive_file": {
          lib.archiveCalls += 1;
          const request = args?.request as {
            source: { path?: string };
            area: string;
            folder: string[];
            targetName: string;
          };
          const file =
            request.source.path === undefined ? undefined : lib.sources.get(request.source.path);
          if (file === undefined) throw new Error(`cannot read ${String(request.source.path)}`);
          const base = `${request.area}/${request.folder.join("/")}/${request.targetName}`;
          const existing = lib.stored.get(base);
          if (existing !== undefined && existing.sha256 === file.sha256) {
            return {
              relativePath: base,
              absolutePath: existing.absolutePath,
              sha256: file.sha256,
              deduplicated: true,
            };
          }
          let relativePath = base;
          for (let n = 2; lib.stored.has(relativePath); n += 1) {
            const dot = base.lastIndexOf(".");
            relativePath = `${base.slice(0, dot)} (${n})${base.slice(dot)}`;
          }
          const absolutePath = lib.addLibraryFile(relativePath, file);
          return { relativePath, absolutePath, sha256: file.sha256, deduplicated: false };
        }
        case "bills_scan_source":
          return lib.sourceEntries;
        case "bills_scan_library":
          return [...lib.stored.entries()].map(([relativePath, f]) => ({
            area: relativePath.split("/")[0],
            relativePath,
            sha256: f.sha256,
            absolutePath: f.absolutePath,
          }));
        case "bills_write_index":
          lib.indexWrites.push({ area: String(args?.area), csvText: String(args?.csvText) });
          return undefined;
        case "pdf_extract_text": {
          const path = String(args?.path);
          const file =
            [...lib.stored.values()].find((f) => f.absolutePath === path) ?? lib.sources.get(path);
          if (file === undefined) throw new Error(`cannot open ${path}`);
          return {
            page_count: file.pages.length,
            pages: file.pages.map((text, i) => pdfPage(i, text)),
            has_text_layer: file.pages.some((t) => t !== ""),
            sha256: file.sha256,
          };
        }
        case "ocr_pdf_page":
          throw new Error("OCR models are not installed");
        case "bills_open_file":
        case "bills_reveal_file":
          return undefined;
        default:
          throw new Error(`unexpected command ${cmd}`);
      }
    },
  };
  return lib;
}
