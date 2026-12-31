/**
 * Opens a stored statement: a PDF in the page preview, any other library file (OFX, QFX, CSV, TXT)
 * as plain text. A non-PDF never goes to `pdf_render_page`. Text is shown in a `<pre>` (no HTML).
 */
import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { Button, Dialog, InlineAlert, Spinner } from "../../components";
import type { PdfPort } from "../../core";
import { readStatementFile } from "../../statement-file";
import { revealStatementFile } from "../../statement-library";
import { StatementPreviewDialog } from "../statement-library/StatementPreviewDialog";
import { libraryErrorText } from "../statement-library/use-statement-library";

import { isPdfPath } from "./statement-helpers";

const MAX_SHOWN_CHARS = 200_000;

export interface StatementFileViewerProps {
  path: string;
  /** 1-based page of a PDF. */
  page?: number;
  pageCount?: number | null;
  title?: string;
  onClose: () => void;
  /** Renders PDF pages (tests). */
  port?: Pick<PdfPort, "renderPage">;
  /** Reads a text file's bytes (tests); default is the Tauri command. */
  readFile?: (path: string) => Promise<Uint8Array>;
}

export function StatementFileViewer({
  path,
  page,
  pageCount,
  title,
  onClose,
  port,
  readFile = readStatementFile,
}: StatementFileViewerProps) {
  if (isPdfPath(path)) {
    return (
      <StatementPreviewDialog
        path={path}
        {...(page !== undefined ? { page } : {})}
        {...(pageCount !== undefined ? { pageCount } : {})}
        {...(title !== undefined ? { title } : {})}
        {...(port !== undefined ? { port } : {})}
        onClose={onClose}
      />
    );
  }
  return <StatementTextDialog path={path} title={title} onClose={onClose} readFile={readFile} />;
}

function StatementTextDialog({
  path,
  title,
  onClose,
  readFile,
}: {
  path: string;
  title: string | undefined;
  onClose: () => void;
  readFile: (path: string) => Promise<Uint8Array>;
}) {
  const [state, setState] = useState<{ path: string; text: string | null; error: string | null }>({
    path: "",
    text: null,
    error: null,
  });
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    readFile(path).then(
      (bytes) => {
        if (!live) return;
        const text = new TextDecoder("utf-8").decode(bytes);
        setState({ path, text: text.slice(0, MAX_SHOWN_CHARS), error: null });
      },
      (e: unknown) => {
        if (live) setState({ path, text: null, error: libraryErrorText(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [path, readFile]);

  const current = state.path === path ? state : null;
  return (
    <Dialog
      open
      title={title ?? "Statement file"}
      onClose={onClose}
      className="statement-preview-dialog"
      footer={
        <>
          <Button
            variant="secondary"
            icon={<FolderOpen size={16} aria-hidden="true" />}
            onClick={() => {
              revealStatementFile(path).catch((e: unknown) => setNotice(libraryErrorText(e)));
            }}
          >
            Show in folder
          </Button>
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      {notice !== null ? <InlineAlert tone="warning">{notice}</InlineAlert> : null}
      {current === null ? <Spinner label="Reading the file" /> : null}
      {current?.error != null ? <InlineAlert tone="error">{current.error}</InlineAlert> : null}
      {current?.text != null ? (
        <pre className="statement-text-view" aria-label="Statement file text">
          {current.text}
        </pre>
      ) : null}
    </Dialog>
  );
}
