import { invoke } from "@tauri-apps/api/core";

/** Read a statement file's raw bytes through the Rust `read_statement_file` command. */
export async function readStatementFile(path: string): Promise<Uint8Array> {
  const result = await invoke<unknown>("read_statement_file", { path });
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (Array.isArray(result)) return Uint8Array.from(result as number[]);
  throw new Error("read_statement_file returned an unexpected value");
}
