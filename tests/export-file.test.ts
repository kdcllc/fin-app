import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { ValidationError } from "../src/core";
import { writeExportFile } from "../src/export-file";

describe("writeExportFile", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("invokes write_export_file with path, contents and format", async () => {
    invokeMock.mockResolvedValue(undefined);
    await expect(writeExportFile("/tmp/x.qif", "!Type:Bank\n", "qif")).resolves.toBeUndefined();
    expect(invokeMock).toHaveBeenCalledWith("write_export_file", {
      path: "/tmp/x.qif",
      contents: "!Type:Bank\n",
      format: "qif",
    });
  });

  it("turns the extension message into a ValidationError", async () => {
    invokeMock.mockRejectedValue("Choose a .iif file name.");
    const err = await writeExportFile("/tmp/x.txt", "", "iif").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe("Choose a .iif file name.");
  });

  it("propagates other failures unchanged", async () => {
    invokeMock.mockRejectedValue("Folder does not exist: /nope");
    await expect(writeExportFile("/nope/x.csv", "", "csv")).rejects.toBe(
      "Folder does not exist: /nope",
    );
  });
});
