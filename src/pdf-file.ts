import { Channel, invoke } from "@tauri-apps/api/core";
import type { OcrModelStatus, PdfPort, PdfTextDocument, PdfTextPage } from "./core";

function toBytes(result: unknown, command: string): Uint8Array {
  if (result instanceof Uint8Array) return result;
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (Array.isArray(result)) return Uint8Array.from(result as number[]);
  throw new Error(`${command} returned an unexpected value`);
}

/** PDF access through the Rust `pdf_*` / `ocr_*` commands. */
export const tauriPdfPort: PdfPort = {
  extractText(path) {
    return invoke<PdfTextDocument>("pdf_extract_text", { path });
  },
  async renderPage(path, pageIndex, dpi) {
    const result = await invoke<unknown>("pdf_render_page", { path, pageIndex, dpi });
    return toBytes(result, "pdf_render_page");
  },
  ocrPage(path, pageIndex, dpi) {
    return invoke<PdfTextPage>("ocr_pdf_page", { path, pageIndex, dpi });
  },
  ocrStatus() {
    return invoke<OcrModelStatus>("ocr_models_status");
  },
};

/** Download the OCR models, reporting per-file progress over a Tauri channel. */
export function downloadOcrModels(
  onProgress: (p: { name: string; received: number; total: number }) => void,
): Promise<OcrModelStatus> {
  const channel = new Channel<{ name: string; received: number; total: number }>();
  channel.onmessage = onProgress;
  return invoke<OcrModelStatus>("ocr_models_download", { onProgress: channel });
}

/** Write a TXF export to `path` through the Rust `write_txf_file` command. */
export async function writeTxfFile(path: string, contents: string): Promise<void> {
  await invoke<void>("write_txf_file", { path, contents });
}
