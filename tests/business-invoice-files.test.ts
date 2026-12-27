/**
 * The document-delete file helpers: where the book's invoice archive is, and the file operations
 * handed to core (TSD-12). The backend call is mocked; every path is invented.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  loadSettings: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../src/settings", () => ({ loadSettings: h.loadSettings }));

import { documentFileIo, pathInBookArchive } from "../src/modules/business/invoice-files";

beforeEach(() => {
  h.invoke.mockReset();
  h.loadSettings.mockReset();
});

describe("pathInBookArchive", () => {
  it("is true inside <book folder>/invoices/ and false elsewhere", () => {
    const book = "/books/sample/fin-app.db";
    expect(pathInBookArchive("/books/sample/invoices/Alpha/2026/a.pdf", book)).toBe(true);
    expect(pathInBookArchive("/books/sample/other/a.pdf", book)).toBe(false);
    expect(pathInBookArchive("/books/elsewhere/invoices/a.pdf", book)).toBe(false);
    expect(pathInBookArchive("/books/sample/invoices", book)).toBe(false);
    expect(pathInBookArchive("/books/sample/invoices-old/a.pdf", book)).toBe(false);
  });

  it("is false without a book path or with a path that has no folder", () => {
    expect(pathInBookArchive("/books/sample/invoices/a.pdf", null)).toBe(false);
    expect(pathInBookArchive("/books/sample/invoices/a.pdf", "")).toBe(false);
    expect(pathInBookArchive("/books/sample/invoices/a.pdf", "book.db")).toBe(false);
  });

  it("compares Windows paths with either separator and without case", () => {
    const book = "C:\\Users\\sample\\Finance\\fin-app.db";
    expect(pathInBookArchive("C:\\Users\\sample\\Finance\\invoices\\a.pdf", book)).toBe(true);
    expect(pathInBookArchive("c:/users/SAMPLE/finance/Invoices/a.pdf", book)).toBe(true);
    expect(pathInBookArchive("C:\\Users\\sample\\Other\\invoices\\a.pdf", book)).toBe(false);
  });

  it("is case sensitive for a non-Windows book", () => {
    expect(pathInBookArchive("/books/sample/Invoices/a.pdf", "/books/sample/fin-app.db")).toBe(
      false,
    );
  });
});

describe("documentFileIo", () => {
  it("maps the backend result: deleted, missing, and an error that throws", async () => {
    h.loadSettings.mockResolvedValue({ bookPath: "/books/sample/fin-app.db" });
    const io = await documentFileIo();
    h.invoke.mockResolvedValueOnce([{ path: "/p/a.pdf", status: "deleted" }]);
    expect(await io.removeFile("/p/a.pdf")).toBe("deleted");
    expect(h.invoke).toHaveBeenCalledWith("delete_invoice_files", { paths: ["/p/a.pdf"] });
    h.invoke.mockResolvedValueOnce([{ path: "/p/b.pdf", status: "missing" }]);
    expect(await io.removeFile("/p/b.pdf")).toBe("missing");
    h.invoke.mockResolvedValueOnce([
      { path: "/p/c.pdf", status: "error", message: "share offline" },
    ]);
    await expect(io.removeFile("/p/c.pdf")).rejects.toThrow("share offline");
    h.invoke.mockResolvedValueOnce([{ path: "/p/d.pdf", status: "error" }]);
    await expect(io.removeFile("/p/d.pdf")).rejects.toThrow("The file could not be deleted.");
    h.invoke.mockResolvedValueOnce([]);
    await expect(io.removeFile("/p/e.pdf")).rejects.toThrow("The file could not be deleted.");
  });

  it("answers inBookArchive from the open book's folder", async () => {
    h.loadSettings.mockResolvedValue({ bookPath: "/books/sample/fin-app.db" });
    const io = await documentFileIo();
    expect(io.inBookArchive("/books/sample/invoices/a.pdf")).toBe(true);
    expect(io.inBookArchive("/books/other/invoices/a.pdf")).toBe(false);
  });

  it("with no book path nothing is inside the archive", async () => {
    h.loadSettings.mockResolvedValue({ bookPath: null });
    const io = await documentFileIo();
    expect(io.inBookArchive("/books/sample/invoices/a.pdf")).toBe(false);
  });
});
