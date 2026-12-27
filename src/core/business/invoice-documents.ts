/**
 * Generated invoice/estimate documents: which versions may be deleted and the delete itself.
 * A PDF or Excel version that was never emailed can go (row + archived file); an emailed version,
 * a legacy one of an already-sent parent (backfilled as emailed), and a user-added attachment stay.
 * The archived file is shared when another row of either table has the same path or the same
 * sha256 (memory fd03578f), and then it is not removed from disk.
 */
import type { Repositories } from "../index";
import type { EstimateDocument, InvoiceDocument } from "./business-types";

export type DocumentDeleteCode = "not_found" | "emailed" | "not_generated" | "elsewhere";

/** A refused document delete; `code` says why. */
export class DocumentDeleteError extends Error {
  readonly code: DocumentDeleteCode;
  constructor(code: DocumentDeleteCode, message: string) {
    super(message);
    this.name = "DocumentDeleteError";
    this.code = code;
  }
}

/** The file operations the delete needs, injected so core never touches the disk. */
export interface DocumentFileIo {
  /** Removes the archived file; `"missing"` when there was nothing at the path. A failure throws. */
  removeFile(path: string): Promise<"deleted" | "missing">;
  /** Whether `path` lies inside the current book's invoice archive folder. */
  inBookArchive(path: string): boolean;
}

type AnyDocument = Pick<InvoiceDocument | EstimateDocument, "kind" | "emailed_at">;

/** True for a generated PDF/Excel version that was never emailed. */
export function documentDeletable(doc: AnyDocument): boolean {
  return (doc.kind === "pdf" || doc.kind === "xlsx") && doc.emailed_at === null;
}

/**
 * `fileRemoved`: the archived file was deleted from disk. `sharedFileKept`: the row went but the
 * file stayed because another record (same path or same content) still uses it.
 */
export interface DocumentDeleteResult {
  fileRemoved: boolean;
  sharedFileKept: boolean;
}

interface DeleteTarget {
  table: "invoice_documents" | "estimate_documents";
  get(tx: Repositories): Promise<InvoiceDocument | EstimateDocument | null>;
  remove(tx: Repositories, docId: number): Promise<void>;
}

/** Reads, checks and deletes the row in one transaction; the file removal stays before the row delete. */
function deleteDocument(
  repos: Repositories,
  target: DeleteTarget,
  docId: number,
  io: DocumentFileIo,
): Promise<DocumentDeleteResult> {
  return repos.withTransaction((tx) => deleteDocumentIn(tx, target, docId, io));
}

async function deleteDocumentIn(
  repos: Repositories,
  target: DeleteTarget,
  docId: number,
  io: DocumentFileIo,
): Promise<DocumentDeleteResult> {
  const doc = await target.get(repos);
  if (!doc) throw new DocumentDeleteError("not_found", "That file no longer exists.");
  if (doc.kind !== "pdf" && doc.kind !== "xlsx") {
    throw new DocumentDeleteError(
      "not_generated",
      "Only generated PDF and Excel files can be deleted.",
    );
  }
  if (doc.emailed_at !== null) {
    throw new DocumentDeleteError("emailed", "This file was emailed, so it is kept.");
  }
  const used = await repos.invoices.isArchivedFileUsedElsewhere(
    target.table,
    doc.id,
    doc.archived_path,
    doc.sha256,
  );
  if (used) {
    await target.remove(repos, docId);
    return { fileRemoved: false, sharedFileKept: true };
  }
  const outcome = await io.removeFile(doc.archived_path);
  if (outcome === "missing" && !io.inBookArchive(doc.archived_path)) {
    throw new DocumentDeleteError(
      "elsewhere",
      "The file was saved from another computer, so it was not deleted.",
    );
  }
  await target.remove(repos, docId);
  return { fileRemoved: outcome === "deleted", sharedFileKept: false };
}

/** Deletes an unsent generated document of an invoice: the file first, the row only after it. */
export function deleteInvoiceDocument(
  repos: Repositories,
  invoiceId: number,
  docId: number,
  io: DocumentFileIo,
): Promise<DocumentDeleteResult> {
  return deleteDocument(
    repos,
    {
      table: "invoice_documents",
      get: (tx) => tx.invoices.getDocument(invoiceId, docId),
      remove: (tx, id) => tx.invoices.deleteDocument(id),
    },
    docId,
    io,
  );
}

/** Deletes an unsent generated document of an estimate. */
export function deleteEstimateDocument(
  repos: Repositories,
  estimateId: number,
  docId: number,
  io: DocumentFileIo,
): Promise<DocumentDeleteResult> {
  return deleteDocument(
    repos,
    {
      table: "estimate_documents",
      get: (tx) => tx.estimates.getDocument(estimateId, docId),
      remove: (tx, id) => tx.estimates.deleteDocument(id),
    },
    docId,
    io,
  );
}

/**
 * Marks the generated documents (pdf/xlsx) whose archived path is in `paths` as emailed in both
 * tables; returns the rows changed.
 */
export function markDocumentsEmailed(
  repos: Repositories,
  paths: string[],
  at: string,
): Promise<number> {
  return repos.withTransaction(async (tx) => {
    const invoices = await tx.invoices.markDocumentsEmailed(paths, at);
    const estimates = await tx.estimates.markDocumentsEmailed(paths, at);
    return invoices + estimates;
  });
}
