/**
 * Reconcile's "Attach statement" control: stores a file in the statement library for the
 * account, with the month of the statement date and the entered ending balance (integer cents).
 * When the library already holds a file for that month it shows "Statement on file" and View.
 */
import { useCallback, useEffect, useId, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Paperclip } from "lucide-react";
import { Button, InlineAlert } from "../../components";
import { isStatementMonth, type Repositories, type StatementFile } from "../../core";
import { storeStatementFile } from "../../statement-library";
import { libraryErrorText } from "../statement-library/use-statement-library";
import { StatementFileViewer } from "./StatementFileViewer";

export interface AttachStatementProps {
  repos: Repositories;
  account: { id: number; name: string };
  /** The statement date as `YYYY-MM-DD` (may be incomplete while typing). */
  statementDate: string;
  /** The entered ending balance in integer cents, or null when not entered. */
  endingBalanceCents: number | null;
  /** Picks the file to store (tests); default is the Tauri open dialog. */
  pickFile?: () => Promise<string | null>;
}

async function defaultPickFile(): Promise<string | null> {
  const picked = await open({
    multiple: false,
    filters: [{ name: "Statements", extensions: ["pdf", "ofx", "qfx", "csv", "txt"] }],
  });
  return typeof picked === "string" ? picked : null;
}

export function AttachStatement({
  repos,
  account,
  statementDate,
  endingBalanceCents,
  pickFile = defaultPickFile,
}: AttachStatementProps) {
  const [files, setFiles] = useState<StatementFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [viewing, setViewing] = useState<StatementFile | null>(null);
  const noteId = useId();
  const month = statementDate.slice(0, 7);
  const monthOk = isStatementMonth(month);

  const reload = useCallback(async () => {
    try {
      setFiles(await repos.statementLibrary.listByAccount(account.id));
    } catch (e) {
      setError(libraryErrorText(e));
    }
  }, [repos, account.id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  const onFile = monthOk ? files.find((f) => f.periodMonth === month) : undefined;

  async function attach() {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const path = await pickFile();
      if (path === null) return;
      const { deduplicated } = await storeStatementFile({
        repos,
        sourcePath: path,
        accountId: account.id,
        accountLabel: account.name,
        month,
        endingBalanceCents,
      });
      setNotice(
        deduplicated ? "That statement was already stored." : `Statement stored for ${month}.`,
      );
      await reload();
    } catch (e) {
      setError(libraryErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="reconcile-attach" role="group" aria-label="Statement file">
      {onFile !== undefined ? (
        <>
          <span className="reconcile-attach__on-file">Statement on file</span>
          <Button variant="secondary" size="sm" onClick={() => setViewing(onFile)}>
            View
          </Button>
        </>
      ) : null}
      <Button
        variant="secondary"
        size="sm"
        icon={<Paperclip size={14} aria-hidden="true" />}
        disabled={busy || !monthOk}
        aria-describedby={!monthOk ? noteId : undefined}
        onClick={() => void attach()}
      >
        Attach statement
      </Button>
      {!monthOk ? (
        <span id={noteId} className="muted">
          Enter the statement date to attach a file for its month.
        </span>
      ) : null}
      {error !== null ? (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      ) : null}
      {notice !== null ? (
        <InlineAlert tone="success" onDismiss={() => setNotice(null)}>
          {notice}
        </InlineAlert>
      ) : null}
      {viewing !== null ? (
        <StatementFileViewer
          path={viewing.archivedPath}
          pageCount={viewing.pageCount}
          title={viewing.originalName}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </div>
  );
}
