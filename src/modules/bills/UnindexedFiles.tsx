/** Insurance files in the book folder that no policy lists yet, offered for import. */
import { useEffect, useState } from "react";
import { Button, InlineAlert, Select } from "../../components";
import type { InsuranceDocumentKind, Repositories } from "../../core";
import {
  findUnindexedLibraryFiles,
  indexLibraryInsuranceFile,
  type UnindexedLibraryFile,
} from "../../bill-library";

export function UnindexedFiles({
  repos,
  policyId,
  onImported,
}: {
  repos: Repositories;
  policyId: number;
  onImported: () => void;
}) {
  const [files, setFiles] = useState<UnindexedLibraryFile[]>([]);
  const [kinds, setKinds] = useState<Record<string, InsuranceDocumentKind>>({});
  const [error, setError] = useState<string | null>(null);

  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void findUnindexedLibraryFiles(repos)
      .then((found) => {
        if (!cancelled) setFiles(found.filter((f) => f.area === "insurance"));
      })
      .catch((e: unknown) => {
        if (!cancelled)
          setError(e instanceof Error ? e.message : "The folder could not be scanned.");
      });
    return () => {
      cancelled = true;
    };
  }, [repos, tick]);

  async function importFile(file: UnindexedLibraryFile): Promise<void> {
    setError(null);
    try {
      // The file is already in the book folder: record it in place and read its text.
      await indexLibraryInsuranceFile(repos, file, {
        policyId,
        kind: kinds[file.relativePath] ?? "other",
      });
      setTick((n) => n + 1);
      onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The file could not be imported.");
    }
  }

  if (files.length === 0 && error === null) return null;
  return (
    <section className="insurance-unindexed" aria-label="Files not in the index">
      <h3>Files not in the index</h3>
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      <ul>
        {files.map((f) => (
          <li key={f.relativePath}>
            <span>{f.relativePath}</span>
            <Select
              aria-label={`Kind of ${f.relativePath}`}
              value={kinds[f.relativePath] ?? "other"}
              onChange={(e) =>
                setKinds((k) => ({
                  ...k,
                  [f.relativePath]: e.target.value as InsuranceDocumentKind,
                }))
              }
            >
              <option value="declarations">Declarations</option>
              <option value="policy">Policy</option>
              <option value="endorsement">Endorsement</option>
              <option value="other">Other</option>
            </Select>
            <Button size="sm" onClick={() => void importFile(f)}>
              {`Import ${f.relativePath}`}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
