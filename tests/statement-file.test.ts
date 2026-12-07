import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import { readStatementFile } from "../src/statement-file";

describe("readStatementFile", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("invokes read_statement_file with the path and converts an ArrayBuffer", async () => {
    const bytes = new Uint8Array([0x61, 0xe9, 0x00, 0xff]);
    invokeMock.mockResolvedValue(bytes.buffer);
    const out = await readStatementFile("/tmp/s.csv");
    expect(invokeMock).toHaveBeenCalledWith("read_statement_file", { path: "/tmp/s.csv" });
    expect(out).toBeInstanceOf(Uint8Array);
    expect(Array.from(out)).toEqual([0x61, 0xe9, 0x00, 0xff]);
  });

  it("converts a number[] result", async () => {
    invokeMock.mockResolvedValue([1, 2, 255]);
    const out = await readStatementFile("/tmp/s.csv");
    expect(Array.from(out)).toEqual([1, 2, 255]);
  });

  it("throws on an unexpected value", async () => {
    invokeMock.mockResolvedValue("nope");
    await expect(readStatementFile("/tmp/s.csv")).rejects.toThrow(
      "read_statement_file returned an unexpected value",
    );
  });

  it("propagates invoke rejections unchanged", async () => {
    invokeMock.mockRejectedValue("statement file not found: /x");
    await expect(readStatementFile("/x")).rejects.toBe("statement file not found: /x");
  });
});
