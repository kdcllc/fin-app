import { open } from "@tauri-apps/plugin-dialog";
import {
  decodeStatementBytes,
  PDF_MAX_PAGES,
  PDF_RENDER_DPI,
  type AskAttachment,
  type PdfPort,
  type PdfTextDocument,
  type PdfTextPage,
  type RawCell,
  type RawWorkbook,
} from "./core";
import { tauriPdfPort } from "./pdf-file";
import { readStatementFile } from "./statement-file";
import { readWorkbook } from "./workbook-reader";

/** Most files one Ask question can carry. */
export const ASK_MAX_FILES = 5;
const MAX_BYTES = 10 * 1024 * 1024;
const OCR_PAGES = 10;
const IMAGE_PAGES = 3;

const TEXT_EXT = ["csv", "txt", "md", "ofx", "qfx"];
const IMAGE_EXT = ["png", "jpg", "jpeg", "webp"];
const PICK_EXT = ["pdf", "csv", "xlsx", "ofx", "qfx", "txt", "md", ...IMAGE_EXT];

export interface AskFileDeps {
  readBytes(path: string): Promise<Uint8Array>;
  readWorkbook(path: string): Promise<RawWorkbook>;
  pdf: PdfPort;
}

export interface AskFileOptions {
  visionAvailable: boolean;
  deps?: AskFileDeps;
}

export type ReadAskFileResult =
  { ok: true; attachment: AskAttachment } | { ok: false; name: string; message: string };

const defaultDeps: AskFileDeps = {
  readBytes: readStatementFile,
  readWorkbook,
  pdf: tauriPdfPort,
};

/** Choose files with the Tauri dialog; an empty list on cancel. */
export async function pickAskFiles(): Promise<string[]> {
  const chosen = await open({
    multiple: true,
    directory: false,
    title: "Attach files to your question",
    filters: [{ name: "Documents and images", extensions: PICK_EXT }],
  });
  if (chosen === null || chosen === undefined) return [];
  return Array.isArray(chosen) ? chosen : [chosen];
}

class AskFileError extends Error {}

const NAME_MAX = 120;

/** One-line, control-free file name from a path, uncut (same rule as the core name cleaner). */
function flatName(path: string): string {
  const last = path.split(/[\\/]/).pop() ?? "";
  return last
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** The shown name: flat, cut to 120 UTF-16 units without splitting a surrogate pair. */
function shortName(flat: string): string {
  let cut = flat.slice(0, NAME_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (cut.length < flat.length && last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut || "file";
}

/** File name without its folder, as shown in messages and attachments. */
export function askFileName(path: string): string {
  return shortName(flatName(path));
}

function extension(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

/** Short, path-free message for a failure; the raw error text is never shown. */
function describeFailure(name: string, err: unknown): string {
  if (err instanceof AskFileError) return err.message;
  let kind = "";
  let raw = "";
  if (err instanceof Error) raw = err.message;
  else if (typeof err === "string") raw = err;
  else if (typeof err === "object" && err !== null) {
    const o = err as { kind?: unknown; message?: unknown };
    kind = typeof o.kind === "string" ? o.kind : "";
    raw = typeof o.message === "string" ? o.message : "";
  }
  // Only the start of the text is matched: the rest may hold the file path.
  const text = raw.trim().toLowerCase();
  const starts = (...p: string[]): boolean => p.some((x) => text.startsWith(x));
  if (starts("pdfium library not found")) {
    return `${name} could not be read because the PDF reader is missing.`;
  }
  if (kind === "missing_file" || starts("statement file not found", "pdf file not found")) {
    return `${name} was not found.`;
  }
  if (starts("this pdf is password-protected", "xlsx error: workbook is password protected")) {
    return `${name} is password-protected; remove the password and try again.`;
  }
  if (starts("statement file is too large")) return `${name} is too large (limit 10 MB).`;
  if (starts("pdf is too large")) return `${name} is too large (limit 25 MB).`;
  if (starts("statement file is empty")) return `${name} is empty.`;
  if (starts("pdf has ") && text.includes(" pages; the limit is ")) {
    return `${name} has more than ${PDF_MAX_PAGES} pages (limit ${PDF_MAX_PAGES}).`;
  }
  if (text === "not a pdf") return `${name} is empty or not a valid PDF.`;
  if (kind === "non_xlsx" || kind === "open_failed") {
    return `${name} is not a valid Excel (.xlsx) file.`;
  }
  return `${name} could not be read.`;
}

function checkBytes(name: string, bytes: Uint8Array, limit: number): void {
  if (bytes.length === 0) throw new AskFileError(`${name} is empty.`);
  if (bytes.length > limit) {
    throw new AskFileError(`${name} is too large (limit ${limit / 1024 / 1024} MB).`);
  }
}

/** RIFF....WEBP: the container signature of a WebP file. */
function isWebp(bytes: Uint8Array): boolean {
  const at = (i: number, text: string): boolean =>
    [...text].every((ch, k) => bytes[i + k] === ch.charCodeAt(0));
  return bytes.length >= 12 && at(0, "RIFF") && at(8, "WEBP");
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function makeAttachment(name: string, p: Partial<AskAttachment>): AskAttachment {
  return {
    id: crypto.randomUUID(),
    name,
    kind: "text",
    text: null,
    images: [],
    note: null,
    ...p,
  };
}

/**
 * A number cell's text without float noise: digits beyond the 2nd decimal that are a run of 0s
 * or 9s (within 1e-6 of a whole cent) round to the nearest cent. String and BigInt work only;
 * real long decimals such as 0.3333 stay as they are.
 */
function cleanNumber(text: string): string {
  const m = /^(-?)(\d+)\.(\d{2})(\d+)$/.exec(text.trim());
  if (!m) return text;
  if ((m[2] + m[3] + m[4]).replace(/^0+/, "").length < 15) return text;
  const rest = m[4];
  const head = rest.padEnd(6, "0").slice(0, 6);
  let cents = BigInt(m[2]) * 100n + BigInt(m[3]);
  if (head === "999999" && /[1-9]/.test(rest.slice(6))) cents += 1n;
  else if (head !== "000000") return text;
  const whole = (cents / 100n).toString();
  const frac = (cents % 100n).toString().padStart(2, "0");
  return `${m[1] === "-" && cents !== 0n ? "-" : ""}${whole}.${frac}`;
}

function cellText(c: RawCell): string {
  const v =
    c.kind === "date" ? (c.isoDate ?? c.text) : c.kind === "number" ? cleanNumber(c.text) : c.text;
  return v.replace(/[\t\r\n]+/g, " ");
}

function workbookText(wb: RawWorkbook): string {
  return wb.sheets
    .map((sheet) => {
      const rows = new Map<number, string[]>();
      for (const c of sheet.cells) {
        const row = rows.get(c.row) ?? [];
        while (row.length <= c.col) row.push("");
        row[c.col] = cellText(c);
        rows.set(c.row, row);
      }
      const lines = [...rows.keys()].sort((a, b) => a - b).map((r) => rows.get(r)!.join("\t"));
      return [`Sheet: ${sheet.name}`, ...lines].join("\n");
    })
    .join("\n\n");
}

/** Runs of one page as lines: top to bottom, then left to right. */
function pageText(page: PdfTextPage): string {
  const runs = [...page.runs].filter((r) => r.text.trim() !== "").sort((a, b) => a.y - b.y);
  const lines: { y: number; runs: typeof runs }[] = [];
  for (const run of runs) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(run.y - line.y) <= Math.max(2, run.height / 2)) line.runs.push(run);
    else lines.push({ y: run.y, runs: [run] });
  }
  return lines
    .map((l) =>
      l.runs
        .sort((a, b) => a.x - b.x)
        .map((r) => r.text.trim())
        .join(" "),
    )
    .join("\n");
}

function pagesText(pages: { number: number; text: string }[]): string {
  return pages.map((p) => `--- Page ${p.number} ---\n${p.text}`).join("\n\n");
}

/** "Page 2 has no readable text." for the pages that came out blank. */
function blankPagesNote(pages: { number: number; text: string }[]): string | null {
  const blank = pages.filter((p) => p.text.trim() === "").map((p) => p.number);
  if (blank.length === 0) return null;
  return blank.length === 1
    ? `Page ${blank[0]} has no readable text.`
    : `Pages ${blank.join(", ")} have no readable text.`;
}

function joinNotes(...notes: (string | null)[]): string | null {
  const kept = notes.filter((n): n is string => n !== null);
  return kept.length === 0 ? null : kept.join(" ");
}

async function readPdf(
  name: string,
  path: string,
  visionAvailable: boolean,
  pdf: PdfPort,
): Promise<AskAttachment> {
  const doc: PdfTextDocument = await pdf.extractText(path);
  if (doc.has_text_layer) {
    const pages = doc.pages.map((p) => ({ number: p.index + 1, text: pageText(p) }));
    if (pages.every((p) => p.text.trim() === "")) {
      throw new AskFileError(`${name} has no readable text.`);
    }
    const cut =
      doc.pages.length < doc.page_count
        ? `Only ${doc.pages.length} of ${doc.page_count} pages were read.`
        : null;
    return makeAttachment(name, {
      text: pagesText(pages),
      note: joinNotes(cut, blankPagesNote(pages)),
    });
  }
  const ocrInstalled = (await pdf.ocrStatus()).installed;
  if (ocrInstalled) {
    const count = Math.min(doc.page_count, OCR_PAGES);
    const pages: { number: number; text: string }[] = [];
    for (let i = 0; i < count; i += 1) {
      pages.push({ number: i + 1, text: pageText(await pdf.ocrPage(path, i, PDF_RENDER_DPI)) });
    }
    if (pages.some((p) => p.text.trim() !== "")) {
      const cut =
        doc.page_count > count ? `Only ${count} of ${doc.page_count} pages were read (OCR).` : null;
      return makeAttachment(name, {
        text: pagesText(pages),
        note: joinNotes(cut, blankPagesNote(pages)),
      });
    }
  }
  if (visionAvailable) {
    const count = Math.min(doc.page_count, IMAGE_PAGES);
    const images: string[] = [];
    for (let i = 0; i < count; i += 1) {
      images.push(toBase64(await pdf.renderPage(path, i, PDF_RENDER_DPI)));
    }
    const note =
      doc.page_count > count ? `Only ${count} of ${doc.page_count} pages were attached.` : null;
    return makeAttachment(name, { kind: "image", images, note });
  }
  throw new AskFileError(
    ocrInstalled
      ? `${name} has no readable text. Use a model that reads images in Settings to attach it.`
      : `${name} has no text layer. Install OCR in Settings or use a model that reads images.`,
  );
}

/** Read one chosen file into an Ask attachment on this computer. Never throws. */
export async function readAskFile(
  path: string,
  options: AskFileOptions,
): Promise<ReadAskFileResult> {
  const flat = flatName(path);
  const name = shortName(flat);
  const deps = options.deps ?? defaultDeps;
  const ext = extension(flat);
  const fail = (message: string): ReadAskFileResult => ({ ok: false, name, message });
  try {
    if (IMAGE_EXT.includes(ext)) {
      if (!options.visionAvailable) {
        return fail(
          `${name} is an image. Choose a model that reads images in Settings to attach it.`,
        );
      }
      const bytes = await deps.readBytes(path);
      checkBytes(name, bytes, MAX_BYTES);
      // The chat command forwards the bytes unchanged and vision models read PNG and JPEG only, so
      // a WebP (by its extension or by its content) is refused with the way out.
      if (ext === "webp" || isWebp(bytes)) {
        return fail(
          `${name} is a WebP image, which the image model cannot read. Save it as PNG or JPEG and attach that.`,
        );
      }
      return {
        ok: true,
        attachment: makeAttachment(name, { kind: "image", images: [toBase64(bytes)] }),
      };
    }
    if (ext === "pdf") {
      return { ok: true, attachment: await readPdf(name, path, options.visionAvailable, deps.pdf) };
    }
    if (ext === "xlsx") {
      checkBytes(name, await deps.readBytes(path), MAX_BYTES);
      const text = workbookText(await deps.readWorkbook(path));
      if (text.replace(/^Sheet: .*$/gm, "").trim() === "") return fail(`${name} is empty.`);
      return { ok: true, attachment: makeAttachment(name, { text }) };
    }
    if (TEXT_EXT.includes(ext)) {
      const bytes = await deps.readBytes(path);
      checkBytes(name, bytes, MAX_BYTES);
      const utf16 =
        bytes.length >= 2 &&
        ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
      if (!utf16 && bytes.includes(0)) return fail(`${name} is not a text file.`);
      const text = decodeStatementBytes(bytes);
      if (text.trim() === "") return fail(`${name} is empty.`);
      return { ok: true, attachment: makeAttachment(name, { text }) };
    }
    return fail(
      `${name} is not a supported file type. Use PDF, CSV, Excel, OFX, QFX, text, Markdown or an image.`,
    );
  } catch (err) {
    return fail(describeFailure(name, err));
  }
}
