import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  archiveEstimateDocuments,
  archiveStatementPdf,
} from "../src/modules/business/invoice-files";
import {
  SAMPLE_ESTIMATE_RENDER_SPEC,
  SAMPLE_STATEMENT_SPEC,
} from "../src/core/business/business-ipc-samples";

beforeEach(() => invokeMock.mockClear());

describe("estimate and statement IPC wrappers", () => {
  it("archiveEstimateDocuments invokes archive_estimate_documents with camelCase keys", async () => {
    invokeMock.mockResolvedValueOnce([]);
    const existing = [{ kind: "pdf" as const, specSha256: null, archivedPath: "/x.pdf" }];
    const out = await archiveEstimateDocuments({
      spec: SAMPLE_ESTIMATE_RENDER_SPEC,
      formats: ["pdf", "xlsx"],
      customerLabel: "Sample Customer",
      year: 2026,
      existing,
    });
    expect(out).toEqual([]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [cmd, args] = invokeMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(cmd).toBe("archive_estimate_documents");
    expect(Object.keys(args).sort()).toEqual([
      "customerLabel",
      "existing",
      "formats",
      "spec",
      "year",
    ]);
    expect(args.spec).toBe(SAMPLE_ESTIMATE_RENDER_SPEC);
    expect(args.year).toBe(2026);
  });

  it("archiveStatementPdf invokes archive_statement_pdf with camelCase keys", async () => {
    const file = {
      kind: "pdf",
      archivedPath: "/s.pdf",
      sha256: "a",
      version: 1,
      deduplicated: false,
      specSha256: null,
    };
    invokeMock.mockResolvedValueOnce(file);
    const out = await archiveStatementPdf({
      spec: SAMPLE_STATEMENT_SPEC,
      customerLabel: "Sample Customer",
      year: 2026,
    });
    expect(out).toEqual(file);
    const [cmd, args] = invokeMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(cmd).toBe("archive_statement_pdf");
    expect(Object.keys(args).sort()).toEqual(["customerLabel", "spec", "year"]);
    expect(args.spec).toBe(SAMPLE_STATEMENT_SPEC);
  });
});
