import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

import {
  archiveImportFile,
  deleteStatementFiles,
  renameArchivedStatements,
} from "../src/import-archive";
import { deleteInvoiceFiles } from "../src/modules/business/invoice-files";
import { archiveSource } from "../src/pages/import/archive-source";

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue({
    archivedPath: "/b/statements/A/2024/x.pdf",
    sha256: "h",
    deduplicated: false,
  });
});

describe("archive file wrappers", () => {
  it("omits targetName when undefined", async () => {
    await archiveImportFile({ sourcePath: "/s/a.pdf", accountLabel: "A", year: 2024 });
    expect(invoke).toHaveBeenCalledWith("archive_import_file", {
      sourcePath: "/s/a.pdf",
      accountLabel: "A",
      year: 2024,
    });
    expect(Object.keys(invoke.mock.calls[0][1])).not.toContain("targetName");
  });

  it("passes targetName when defined", async () => {
    await archiveImportFile({
      sourcePath: "/s/a.pdf",
      accountLabel: "A",
      year: 2024,
      targetName: "n.pdf",
    });
    expect(invoke).toHaveBeenCalledWith("archive_import_file", {
      sourcePath: "/s/a.pdf",
      accountLabel: "A",
      year: 2024,
      targetName: "n.pdf",
    });
  });

  it("archiveSource threads targetName through and defaults to undefined", async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    await archiveSource({
      sourcePath: "/s/a.pdf",
      accountLabel: "A",
      year: 2024,
      targetName: "n.pdf",
      record,
    });
    expect(invoke.mock.calls[0][1]).toMatchObject({ targetName: "n.pdf" });
    invoke.mockClear();
    await archiveSource({ sourcePath: "/s/a.pdf", accountLabel: "A", year: 2024, record });
    expect(Object.keys(invoke.mock.calls[0][1])).not.toContain("targetName");
  });

  it("renameArchivedStatements invokes rename_archived_statements with renames", async () => {
    const results = [{ from: "/x/a.pdf", to: "/x/b.pdf", status: "renamed", message: null }];
    invoke.mockResolvedValue(results);
    const renames = [{ from: "/x/a.pdf", toName: "b.pdf" }];
    await expect(renameArchivedStatements(renames)).resolves.toEqual(results);
    expect(invoke).toHaveBeenCalledWith("rename_archived_statements", { renames });
  });

  it("deleteInvoiceFiles invokes delete_invoice_files with paths", async () => {
    const results = [{ path: "/x/i.pdf", status: "deleted", message: null }];
    invoke.mockResolvedValue(results);
    await expect(deleteInvoiceFiles(["/x/i.pdf"])).resolves.toEqual(results);
    expect(invoke).toHaveBeenCalledWith("delete_invoice_files", { paths: ["/x/i.pdf"] });
  });

  it("deleteStatementFiles invokes delete_statement_files with paths", async () => {
    const results = [{ path: "/x/s.pdf", status: "deleted", message: null }];
    invoke.mockResolvedValue(results);
    await expect(deleteStatementFiles(["/x/s.pdf"])).resolves.toEqual(results);
    expect(invoke).toHaveBeenCalledWith("delete_statement_files", { paths: ["/x/s.pdf"] });
  });
});
