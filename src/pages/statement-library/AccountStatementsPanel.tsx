/**
 * Statements panel of one account: month grid, bulk upload (store without importing), and per
 * month View, Replace, Remove from library and Set ending balance. Files are never deleted
 * from disk (the library only forgets them).
 */
import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Download, Upload } from "lucide-react";
import {
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  Spinner,
  TextInput,
} from "../../components";
import { isStatementLibraryFile, type Repositories, type StatementFile } from "../../core";
import { useFileDrop } from "../../file-drop";
import {
  guessMonthForFile,
  storeStatementFile,
  syncAccountStatements,
} from "../../statement-library";
import { parseCurrencyToCents } from "../../ui-format";
import { baseName, centsToInputText } from "../bills/bill-ui-helpers";
import { StatementMonthGrid } from "./StatementMonthGrid";
import { StatementPreviewDialog } from "./StatementPreviewDialog";
import { StatementUploadReview, type UploadRow } from "./StatementUploadReview";
import { MONTH_NAMES, libraryErrorText, useStatementLibrary } from "./use-statement-library";

export interface AccountStatementsPanelProps {
  repos: Repositories;
  account: { id: number; name: string };
  onClose: () => void;
  /** Starts a full import with this account preselected; the button is hidden when absent. */
  onImportStatement?: (accountId: number) => void;
}

function monthLabel(month: string): string {
  const [y, m] = month.split("-");
  return `${MONTH_NAMES[Number(m) - 1] ?? m} ${y}`;
}

/** How many skipped folders or files the panel names before "and N more". */
const SKIPPED_SHOWN = 3;

function sourceLabel(file: StatementFile): string {
  return file.source === "import" ? "Imported" : "Uploaded";
}

export function AccountStatementsPanel({
  repos,
  account,
  onClose,
  onImportStatement,
}: AccountStatementsPanelProps) {
  const lib = useStatementLibrary(repos, account.id);
  const [selectedMonth, setSelectedMonth] = useState<string | null>(null);
  const [rows, setRows] = useState<UploadRow[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [storeWithoutMonth, setStoreWithoutMonth] = useState(false);
  const [presetMonth, setPresetMonth] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<StatementFile | null>(null);
  const [removing, setRemoving] = useState<StatementFile | null>(null);
  const [balanceFor, setBalanceFor] = useState<StatementFile | null>(null);
  const [balanceText, setBalanceText] = useState("");
  const [balanceError, setBalanceError] = useState<string | null>(null);
  const [replaceTarget, setReplaceTarget] = useState<StatementFile | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const syncSeq = useRef(0);
  const nextKey = useRef(0);
  const presetRef = useRef<string | null>(null);

  const { reload } = lib;
  useEffect(() => {
    // Sync the library with the account's imports and folder; the grid is already painting.
    syncSeq.current += 1;
    const mine = syncSeq.current;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSyncNote(null);
    setSyncWarning(null);
    void (async () => {
      try {
        const r = await syncAccountStatements({
          repos,
          accountId: account.id,
          accountLabel: account.name,
        });
        if (mine !== syncSeq.current) return;
        const parts: string[] = [];
        // Say where the rows came from: the import history and the folder are different sources.
        if (r.fromImports > 0) {
          parts.push(
            `Added ${r.fromImports} ${r.fromImports === 1 ? "statement" : "statements"} from the import history.`,
          );
        }
        if (r.fromFolder > 0) {
          parts.push(
            `Added ${r.fromFolder} ${r.fromFolder === 1 ? "statement" : "statements"} found in the account folder.`,
          );
        }
        if (r.monthsFilled > 0) {
          parts.push(
            `Set the month for ${r.monthsFilled} ${r.monthsFilled === 1 ? "statement" : "statements"}.`,
          );
        }
        setSyncNote(parts.length > 0 ? parts.join(" ") : null);
        const problems: string[] = [];
        if (r.failed > 0) {
          problems.push(`${r.failed} ${r.failed === 1 ? "file" : "files"} could not be added.`);
        }
        if (r.skipped.length > 0) {
          const shown = r.skipped.slice(0, SKIPPED_SHOWN).join("; ");
          const more = r.skipped.length - SKIPPED_SHOWN;
          problems.push(`Not checked: ${shown}${more > 0 ? `; and ${more} more` : ""}.`);
        }
        setSyncWarning(problems.length > 0 ? problems.join(" ") : null);
        await reload();
      } catch (e) {
        if (mine !== syncSeq.current) return;
        setSyncWarning(`Could not check the statement folder: ${libraryErrorText(e)}`);
      }
    })();
    return () => {
      syncSeq.current += 1;
    };
  }, [repos, account.id, account.name, reload]);

  const selectedFiles =
    selectedMonth === null ? [] : lib.files.filter((f) => f.periodMonth === selectedMonth);
  const monthFilesRef = useRef<HTMLElement | null>(null);
  const hasSelectedFiles = selectedFiles.length > 0;
  useEffect(() => {
    // The month's file actions open below the grid: bring them into view.
    const el = monthFilesRef.current;
    if (selectedMonth !== null && hasSelectedFiles && el !== null) {
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedMonth, hasSelectedFiles]);

  async function addPaths(paths: string[], preset: string | null): Promise<void> {
    lib.setError(null);
    const fresh: UploadRow[] = [];
    const skip: string[] = [];
    for (const path of paths) {
      const name = baseName(path);
      if (!isStatementLibraryFile(name)) {
        skip.push(name);
        continue;
      }
      let month = "";
      let basis: UploadRow["basis"] = "none";
      try {
        const guess = await guessMonthForFile(path);
        // The gap cell the user clicked says which month this is: a guess from the file name
        // never overrides it (the statement's own text still does, as it is the stronger proof).
        if (guess.month !== null && !(preset !== null && guess.basis === "filename")) {
          month = guess.month;
          basis = guess.basis;
        }
      } catch {
        // Not readable: the month stays empty and is entered by hand.
      }
      if (month === "" && preset !== null) {
        month = preset;
        basis = "chosen";
      }
      nextKey.current += 1;
      fresh.push({
        key: `u${nextKey.current}`,
        path,
        name,
        month,
        basis,
        balanceText: "",
        status: "pending",
        message: null,
      });
    }
    setRows((list) => [...list, ...fresh.filter((f) => !list.some((r) => r.path === f.path))]);
    setSkipped((list) => [...list, ...skip]);
    setReviewOpen(true);
  }

  const dragging = useFileDrop(replaceTarget === null && preview === null, (paths) => {
    void addPaths(paths, presetRef.current);
  });

  async function chooseFiles(preset: string | null) {
    presetRef.current = preset;
    setPresetMonth(preset);
    setReviewOpen(true);
    try {
      const picked = await open({ multiple: true, directory: false });
      const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
      if (paths.length > 0) await addPaths(paths, preset);
    } catch (e) {
      lib.setError(libraryErrorText(e));
    }
  }

  function patchRow(key: string, change: Partial<UploadRow>) {
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...change } : r)));
  }

  async function storeAll() {
    if (busy) return;
    setBusy(true);
    lib.setError(null);
    let stored = 0;
    const current = rows.filter((r) => r.status === "pending" || r.status === "error");
    for (const r of current) {
      let cents: number | null = null;
      if (r.balanceText.trim() !== "") {
        cents = parseCurrencyToCents(r.balanceText);
        if (cents === null) {
          patchRow(r.key, { status: "error", message: "Ending balance is not an amount." });
          continue;
        }
      }
      try {
        const result = await storeStatementFile({
          repos,
          sourcePath: r.path,
          accountId: account.id,
          accountLabel: account.name,
          month: r.month === "" ? null : r.month,
          endingBalanceCents: cents,
        });
        if (result.deduplicated) patchRow(r.key, { status: "already", message: null });
        else {
          stored += 1;
          patchRow(r.key, { status: "stored", message: null });
        }
      } catch (e) {
        patchRow(r.key, { status: "error", message: libraryErrorText(e) });
      }
    }
    await lib.reload();
    setNotice(stored > 0 ? `Stored ${stored} ${stored === 1 ? "statement" : "statements"}.` : null);
    setBusy(false);
  }

  async function replaceWith(old: StatementFile) {
    if (busy) return;
    // Busy before the picker opens, so no second picker or import starts while it is up.
    setBusy(true);
    setReplaceTarget(old);
    try {
      const picked = await open({ multiple: false, directory: false });
      const path = Array.isArray(picked) ? (picked[0] ?? null) : picked;
      if (path === null) return;
      if (!isStatementLibraryFile(baseName(path))) {
        lib.setError(`${baseName(path)} is not a statement file.`);
        return;
      }
      const result = await storeStatementFile({
        repos,
        sourcePath: path,
        accountId: account.id,
        accountLabel: account.name,
        month: old.periodMonth,
        endingBalanceCents: old.endingBalanceCents,
      });
      // The same file stored again returns the same row: nothing to remove.
      if (result.file.id !== old.id) await repos.statementLibrary.remove(old.id);
      await lib.reload();
      setNotice("Statement replaced. The old file stays in its folder.");
    } catch (e) {
      lib.setError(libraryErrorText(e));
    } finally {
      setBusy(false);
      setReplaceTarget(null);
    }
  }

  async function removeFile(file: StatementFile) {
    setRemoving(null);
    setBusy(true);
    try {
      await repos.statementLibrary.remove(file.id);
      await lib.reload();
      setNotice("Removed from the library. The file stays in its folder.");
    } catch (e) {
      lib.setError(libraryErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveBalance() {
    if (balanceFor === null) return;
    const text = balanceText.trim();
    const cents = text === "" ? null : parseCurrencyToCents(text);
    if (text !== "" && cents === null) {
      setBalanceError("Enter an amount such as 1234.56.");
      return;
    }
    setBusy(true);
    try {
      await repos.statementLibrary.setEndingBalance(balanceFor.id, cents);
      await lib.reload();
      setBalanceFor(null);
    } catch (e) {
      setBalanceError(libraryErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function setMonth(file: StatementFile, month: string) {
    if (month === "") return;
    setBusy(true);
    try {
      await repos.statementLibrary.setMonth(file.id, month);
      await lib.reload();
    } catch (e) {
      lib.setError(libraryErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={`Statements: ${account.name}`}
      onClose={onClose}
      className="statement-library-dialog"
      footer={
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="statement-panel">
        <div className="statement-panel__actions" role="group" aria-label="Statement actions">
          <Button
            variant="secondary"
            icon={<Upload size={16} aria-hidden="true" />}
            disabled={busy}
            onClick={() => void chooseFiles(null)}
          >
            Upload statements
          </Button>
          {onImportStatement !== undefined ? (
            <Button
              variant="secondary"
              icon={<Download size={16} aria-hidden="true" />}
              disabled={busy}
              onClick={() => onImportStatement(account.id)}
            >
              Import statement
            </Button>
          ) : null}
        </div>
        <div
          className={`statement-dropzone${dragging ? " statement-dropzone--active" : ""}`}
          role="note"
        >
          Drop PDF, OFX, QFX, CSV or TXT files here to store them without importing.
        </div>

        {lib.error !== null ? (
          <InlineAlert tone="error" onDismiss={() => lib.setError(null)}>
            {lib.error}
          </InlineAlert>
        ) : null}
        {syncWarning !== null ? (
          <InlineAlert tone="warning" onDismiss={() => setSyncWarning(null)}>
            {syncWarning}
          </InlineAlert>
        ) : null}
        {syncNote !== null ? (
          <InlineAlert tone="info" onDismiss={() => setSyncNote(null)}>
            {syncNote}
          </InlineAlert>
        ) : null}
        {notice !== null ? (
          <InlineAlert tone="success" onDismiss={() => setNotice(null)}>
            {notice}
          </InlineAlert>
        ) : null}

        {reviewOpen ? (
          <>
            {presetMonth !== null ? (
              <p className="statement-panel__hint">
                Files without a readable month are set to {monthLabel(presetMonth)}.
              </p>
            ) : null}
            <StatementUploadReview
              rows={rows}
              skipped={skipped}
              storeWithoutMonth={storeWithoutMonth}
              onStoreWithoutMonth={setStoreWithoutMonth}
              onChange={patchRow}
              onRemove={(key) => setRows((list) => list.filter((r) => r.key !== key))}
              onStore={() => void storeAll()}
              onCancel={() => {
                setReviewOpen(false);
                setRows([]);
                setSkipped([]);
                setPresetMonth(null);
                presetRef.current = null;
              }}
              busy={busy}
            />
            {rows.length === 0 && skipped.length === 0 ? (
              <EmptyState
                title="No files chosen yet"
                description="Choose or drop statement files; nothing is stored until you confirm."
              />
            ) : null}
          </>
        ) : null}

        {!lib.loading && lib.files.length === 0 ? (
          <p className="statement-panel__empty" role="status">
            No statements yet. Upload files, or pick a month below to add one.
          </p>
        ) : null}
        {lib.loading ? (
          <Spinner label="Loading statements" />
        ) : (
          <StatementMonthGrid
            grid={lib.grid}
            selectedMonth={selectedMonth}
            busy={busy}
            onSelectStored={(m) => setSelectedMonth((cur) => (cur === m ? null : m))}
            onUploadMonth={(m) => void chooseFiles(m)}
          />
        )}

        {selectedMonth !== null && selectedFiles.length > 0 ? (
          <section
            ref={monthFilesRef}
            className="statement-month-files"
            aria-label={`${monthLabel(selectedMonth)} statements`}
          >
            <h3>{monthLabel(selectedMonth)}</h3>
            <ul>
              {selectedFiles.map((f) => (
                <li key={f.id}>
                  <div className="statement-month-files__info">
                    <strong title={f.archivedPath}>{f.originalName}</strong>
                    <span>{sourceLabel(f)}</span>
                    <span>
                      {f.endingBalanceCents === null ? (
                        "No ending balance"
                      ) : (
                        <>
                          Ending balance <Money cents={f.endingBalanceCents} />
                        </>
                      )}
                    </span>
                  </div>
                  <div role="group" aria-label={`Actions for ${f.originalName}`}>
                    <Button variant="secondary" size="sm" onClick={() => setPreview(f)}>
                      View
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => void replaceWith(f)}
                    >
                      Replace
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setBalanceFor(f);
                        setBalanceText(centsToInputText(f.endingBalanceCents));
                        setBalanceError(null);
                      }}
                    >
                      Set ending balance
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={busy}
                      onClick={() => setRemoving(f)}
                    >
                      Remove from library
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {lib.undated.length > 0 ? (
          <section className="statement-undated" aria-label="Month not set">
            <h3>Month not set</h3>
            <ul>
              {lib.undated.map((f) => (
                <li key={f.id}>
                  <span title={f.archivedPath}>{f.originalName}</span>
                  <span>{sourceLabel(f)}</span>
                  <TextInput
                    type="month"
                    aria-label={`Month of ${f.originalName}`}
                    value=""
                    disabled={busy}
                    onChange={(e) => void setMonth(f, e.currentTarget.value)}
                  />
                  <Button variant="secondary" size="sm" onClick={() => setPreview(f)}>
                    View
                  </Button>
                  <Button variant="danger" size="sm" disabled={busy} onClick={() => setRemoving(f)}>
                    Remove from library
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      {preview !== null ? (
        <StatementPreviewDialog
          path={preview.archivedPath}
          pageCount={preview.pageCount}
          title={preview.originalName}
          onClose={() => setPreview(null)}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title="Remove from library"
        message={`Remove ${removing?.originalName ?? "this statement"} from the library? The file stays in the folder and will not be added back automatically; only the library entry is removed.`}
        confirmLabel="Remove from library"
        tone="danger"
        onConfirm={() => removing !== null && void removeFile(removing)}
        onCancel={() => setRemoving(null)}
      />
      <Dialog
        open={balanceFor !== null}
        title="Set ending balance"
        onClose={() => setBalanceFor(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setBalanceFor(null)}>
              Cancel
            </Button>
            <Button variant="primary" disabled={busy} onClick={() => void saveBalance()}>
              Save balance
            </Button>
          </>
        }
      >
        <Field
          label="Ending balance"
          hint="Leave empty to clear it."
          error={balanceError ?? undefined}
        >
          <TextInput
            inputMode="decimal"
            value={balanceText}
            onChange={(e) => setBalanceText(e.currentTarget.value)}
          />
        </Field>
      </Dialog>
    </Dialog>
  );
}
