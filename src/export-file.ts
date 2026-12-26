import { invoke } from "@tauri-apps/api/core";
import { ValidationError, type ExportFormat } from "./core";

/**
 * Write an export to `path` through the Rust `write_export_file` command (UTF-8, atomic). A
 * wrong file extension is surfaced as a `ValidationError` so the page shows the plain message.
 */
export async function writeExportFile(
  path: string,
  contents: string,
  format: ExportFormat,
): Promise<void> {
  try {
    await invoke<void>("write_export_file", { path, contents, format });
  } catch (e) {
    if (typeof e === "string" && /^Choose a \.(qif|iif|csv) file name\.$/.test(e)) {
      throw new ValidationError(e);
    }
    throw e;
  }
}
