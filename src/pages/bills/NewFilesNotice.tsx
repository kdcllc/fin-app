/**
 * Notice for files in the book's bills/insurance folders that no document row points at.
 * Recognised bill files import with one click (source `sync`); others are assigned or left out.
 * The file stays where it is: only the index entry is added and its text is read in place.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  statementNameKey,
  type BillDocumentKind,
  type Repositories,
  type SourceClassification,
} from "../../core";
import {
  findUnindexedLibraryFiles,
  indexLibraryBillFile,
  rewriteIndexes,
  type UnindexedLibraryFile,
} from "../../bill-library";
import { useAccountChanges } from "../../account-changes";
import { MONTH_OPTIONS, errorText, kindLabel, periodOf } from "./bill-ui-helpers";
import { invokeUnavailable } from "./bills-to-pay-data";

export interface NewFilesNoticeProps {
  repos: Repositories;
  /** Increases each time the user presses "Check for new files". */
  checkSignal: number;
  onImported: (message: string) => void;
}

interface Assign {
  payee: string;
  month: number;
  year: string;
  kind: BillDocumentKind;
}

function pathLabel(file: UnindexedLibraryFile): string {
  return file.relativePath;
}

function NewFileRow({
  file,
  payees,
  onImport,
  onLeave,
}: {
  file: UnindexedLibraryFile;
  payees: Array<{ id: number; name: string }>;
  onImport: (file: UnindexedLibraryFile, assign: Assign | null) => Promise<void>;
  onLeave: (file: UnindexedLibraryFile) => void;
}) {
  const label = pathLabel(file);
  const [assign, setAssign] = useState<Assign>({
    payee: "",
    month: 1,
    year: String(new Date().getFullYear()),
    kind: "statement",
  });
  if (file.area === "insurance") {
    return <li>{`${label} - insurance file: add it from the Insurance page.`}</li>;
  }
  const recognised: SourceClassification | null = file.classification;
  if (recognised !== null && recognised.status === "recognised") {
    return (
      <li className="bills-doc-list__item">
        <span>{`${label} - ${recognised.payeeLabel} ${periodOf(recognised.year, recognised.month)} ${recognised.kind}`}</span>
        <span className="entity-actions-cell">
          <Button
            size="sm"
            aria-label={`Import ${label}`}
            onClick={() => void onImport(file, null)}
          >
            Import
          </Button>
          <Button size="sm" aria-label={`Leave out ${label}`} onClick={() => onLeave(file)}>
            Leave out
          </Button>
        </span>
      </li>
    );
  }
  const year = Number.parseInt(assign.year, 10);
  const ready = assign.payee !== "" && Number.isInteger(year) && year > 1900 && year < 2200;
  return (
    <li>
      <div>{`${label} - name not recognised`}</div>
      <div className="grid-cell-form">
        <Field label={`Payee for ${label}`}>
          <Select
            value={assign.payee}
            onChange={(e) => setAssign({ ...assign, payee: e.currentTarget.value })}
          >
            <option value="">Choose a payee</option>
            {payees.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={`Month for ${label}`}>
          <Select
            value={String(assign.month)}
            onChange={(e) => setAssign({ ...assign, month: Number(e.currentTarget.value) })}
          >
            {MONTH_OPTIONS.map((m) => (
              <option key={m.value} value={String(m.value)}>
                {m.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={`Year for ${label}`}>
          <TextInput
            inputMode="numeric"
            value={assign.year}
            onChange={(e) => setAssign({ ...assign, year: e.currentTarget.value })}
          />
        </Field>
        <Field label={`Kind for ${label}`}>
          <Select
            value={assign.kind}
            onChange={(e) =>
              setAssign({ ...assign, kind: e.currentTarget.value as BillDocumentKind })
            }
          >
            <option value="statement">{kindLabel("statement")}</option>
            <option value="payment">{kindLabel("payment")}</option>
            <option value="other">{kindLabel("other")}</option>
          </Select>
        </Field>
        <div className="entity-actions-cell">
          <Button
            size="sm"
            disabled={!ready}
            aria-label={`Assign ${label}`}
            onClick={() => void onImport(file, assign)}
          >
            Assign
          </Button>
          <Button size="sm" aria-label={`Leave out ${label}`} onClick={() => onLeave(file)}>
            Leave out
          </Button>
        </div>
      </div>
    </li>
  );
}

export function NewFilesNotice({ repos, checkSignal, onImported }: NewFilesNoticeProps) {
  const [files, setFiles] = useState<UnindexedLibraryFile[]>([]);
  const [payees, setPayees] = useState<Array<{ id: number; name: string }>>([]);
  const [reviewing, setReviewing] = useState(false);
  const [checkedNone, setCheckedNone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(
    async (explicit: boolean) => {
      if (!repos.bills || !repos.insurance) return;
      // Catch-all: payee merges and transaction deletes change index rows elsewhere.
      try {
        await rewriteIndexes({ bills: repos.bills, insurance: repos.insurance });
      } catch (e) {
        // Without the desktop backend (plain browser, tests) there is nothing to update.
        if (!invokeUnavailable(e))
          console.warn(`Index files could not be updated: ${errorText(e)}`);
      }
      try {
        const found = await findUnindexedLibraryFiles(repos);
        setFiles(found);
        setCheckedNone(explicit && found.length === 0);
        setPayees((await repos.payees.list()).map((p) => ({ id: p.id, name: p.name })));
        setError(null);
      } catch (e) {
        // On page open a missing library (no book folder, plain browser) is not an error.
        if (explicit) setError(`Could not check for new files: ${errorText(e)}`);
      }
    },
    [repos],
  );

  useEffect(() => {
    const id = setTimeout(() => void check(checkSignal > 0), 0);
    return () => clearTimeout(id);
  }, [check, checkSignal]);

  /** Payees changed on another page: reload the payee picker (the file check stays as is). */
  const { version: changes } = useAccountChanges();
  useEffect(() => {
    if (changes === 0) return;
    let live = true;
    void repos.payees.list().then(
      (list) => {
        if (live) setPayees(list.map((p) => ({ id: p.id, name: p.name })));
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [repos, changes]);

  async function importFile(file: UnindexedLibraryFile, assign: Assign | null) {
    try {
      let payeeId: number;
      let year: number;
      let month: number;
      let kind: BillDocumentKind;
      const c = file.classification;
      if (assign === null) {
        if (c === null || c.status !== "recognised") return;
        const key = statementNameKey(c.payeeLabel);
        const hit = payees.find((p) => key !== null && statementNameKey(p.name) === key);
        payeeId = hit ? hit.id : (await repos.payees.insert({ name: c.payeeLabel })).id;
        year = c.year;
        month = c.month;
        kind = c.kind;
      } else {
        payeeId = Number(assign.payee);
        year = Number.parseInt(assign.year, 10);
        month = assign.month;
        kind = assign.kind;
      }
      const result = await indexLibraryBillFile(repos, file, {
        payeeId,
        period: periodOf(year, month),
        kind,
      });
      let note = `Imported ${file.relativePath}.`;
      if (result.warning !== undefined) note += ` ${result.warning}`;
      setFiles((cur) => cur.filter((f) => f.relativePath !== file.relativePath));
      onImported(note);
    } catch (e) {
      setError(errorText(e));
    }
  }

  function leaveOut(file: UnindexedLibraryFile) {
    setFiles((cur) => cur.filter((f) => f.relativePath !== file.relativePath));
  }

  return (
    <div className="bills-new-files">
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {files.length > 0 && (
        <InlineAlert tone="info">
          <span>{`${files.length} ${files.length === 1 ? "file" : "files"} in the bills folder ${files.length === 1 ? "is" : "are"} not in the app. `}</span>
          <Button size="sm" onClick={() => setReviewing((r) => !r)}>
            {reviewing ? "Hide" : "Review"}
          </Button>
        </InlineAlert>
      )}
      {checkedNone && files.length === 0 && (
        <p role="status" className="muted">
          No new files found.
        </p>
      )}
      {reviewing && files.length > 0 && (
        <ul className="bills-doc-list" aria-label="New files">
          {files.map((f) => (
            <NewFileRow
              key={f.relativePath}
              file={f}
              payees={payees}
              onImport={importFile}
              onLeave={leaveOut}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
