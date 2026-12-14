import { invoke } from "@tauri-apps/api/core";
import type { RawWorkbook } from "./core";

/** Read an xlsx workbook into typed cells via the Rust reader. */
export async function readWorkbook(path: string): Promise<RawWorkbook> {
  return invoke<RawWorkbook>("read_tracker_workbook", { path });
}
