import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

import { readTrackerWorkbook } from "../src/modules/business/invoice-files";
import { readWorkbook } from "../src/workbook-reader";

const WORKBOOK = { fileSha256: "abc", sheets: [{ name: "S", cells: [] }] };

describe("readWorkbook", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("calls read_tracker_workbook with the path and returns the workbook", async () => {
    invokeMock.mockResolvedValue(WORKBOOK);
    await expect(readWorkbook("C:\\x\\a.xlsx")).resolves.toEqual(WORKBOOK);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("read_tracker_workbook", { path: "C:\\x\\a.xlsx" });
  });

  it("passes errors through unchanged", async () => {
    const failure = new Error("file too large");
    invokeMock.mockRejectedValue(failure);
    await expect(readWorkbook("a.xlsx")).rejects.toBe(failure);
  });

  it("readTrackerWorkbook delegates to the same command", async () => {
    invokeMock.mockResolvedValue(WORKBOOK);
    await expect(readTrackerWorkbook("b.xlsx")).resolves.toEqual(WORKBOOK);
    expect(invokeMock).toHaveBeenCalledWith("read_tracker_workbook", { path: "b.xlsx" });
  });
});
