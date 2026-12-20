/** Documents of one policy: open, show in folder, remove, and search their text. */
import { useState } from "react";
import { Button, ConfirmDialog, Field, InlineAlert, TextInput } from "../../components";
import type { DocumentPageHit, InsuranceDocument, Repositories } from "../../core";
import { openLibraryFile, removeLibraryDocument, revealLibraryFile } from "../../bill-library";
import { pagesReadText } from "./document-text";

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : "That did not work.";
}

export function PolicyDocuments({
  repos,
  policyId,
  documents,
  onChanged,
}: {
  repos: Repositories;
  policyId: number;
  documents: InsuranceDocument[];
  onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<InsuranceDocument | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<DocumentPageHit[] | null>(null);

  async function run(action: () => Promise<void>): Promise<void> {
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function remove(doc: InsuranceDocument): Promise<void> {
    setRemoving(null);
    await run(async () => {
      const result = await removeLibraryDocument(repos, "insurance", doc);
      onChanged();
      // The document is gone; say why its file stayed, if it did.
      const note = [result.fileNote, result.indexWarning].filter(Boolean).join(" ");
      if (!result.fileDeleted || result.indexWarning) setError(note === "" ? null : note);
    });
  }

  async function search(): Promise<void> {
    await run(async () => {
      const all = await repos.bills.searchPages(query, 100);
      const mine = new Set(documents.map((d) => d.id));
      setHits(
        all.filter(
          (h) => h.owner === "insurance" && h.parent_id === policyId && mine.has(h.document_id),
        ),
      );
    });
  }

  return (
    <section className="insurance-documents" aria-label="Policy documents">
      <h3>Documents</h3>
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {documents.length === 0 ? (
        <p>No documents yet.</p>
      ) : (
        <ul className="insurance-documents__list">
          {documents.map((doc) => (
            <li key={doc.id}>
              <span className="insurance-documents__name">{doc.original_name}</span>
              <span className="insurance-documents__kind">{doc.kind}</span>
              <span className="insurance-documents__pages">{pagesReadText(doc)}</span>
              <Button size="sm" onClick={() => void run(() => openLibraryFile(doc.archived_path))}>
                Open
              </Button>
              <Button
                size="sm"
                onClick={() => void run(() => revealLibraryFile(doc.archived_path))}
              >
                Show in folder
              </Button>
              <Button
                size="sm"
                variant="danger"
                aria-label={`Delete ${doc.original_name}`}
                onClick={() => setRemoving(doc)}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={removing !== null}
        title="Delete document"
        message={`Delete ${removing?.original_name ?? "this document"}? Its file is deleted from the insurance folder too. This cannot be undone.`}
        confirmLabel="Delete document"
        tone="danger"
        onConfirm={() => removing && void remove(removing)}
        onCancel={() => setRemoving(null)}
      />
      <form
        className="insurance-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <Field label="Search this policy">
          <TextInput value={query} onChange={(e) => setQuery(e.target.value)} />
        </Field>
        <Button type="submit" disabled={query.trim() === ""}>
          Search
        </Button>
      </form>
      {hits === null ? null : hits.length === 0 ? (
        <p>No matching pages.</p>
      ) : (
        <ul className="insurance-search__hits" aria-label="Search results">
          {hits.map((h) => (
            <li key={`${h.document_id}-${h.page_no}`}>
              <strong>{h.original_name}</strong>, page {h.page_no}: <span>{h.snippet}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
