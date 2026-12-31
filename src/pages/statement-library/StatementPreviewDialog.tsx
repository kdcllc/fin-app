/**
 * Shows one page of a stored statement PDF (rendered by the Rust `pdf_render_page` command).
 * Exported for the Ask citations: `{ path, page? }` with a 1-based page.
 */
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, FolderOpen } from "lucide-react";
import { Button, Dialog, InlineAlert, Spinner } from "../../components";
import type { PdfPort } from "../../core";
import { tauriPdfPort } from "../../pdf-file";
import { revealStatementFile } from "../../statement-library";
import { libraryErrorText } from "./use-statement-library";

const PREVIEW_DPI = 110;

export interface StatementPreviewDialogProps {
  path: string;
  /** 1-based first page; default 1. */
  page?: number;
  /** Page count when known (disables Next on the last page). */
  pageCount?: number | null;
  title?: string;
  onClose: () => void;
  /** Renders pages (defaults to the Tauri PDF port). */
  port?: Pick<PdfPort, "renderPage">;
}

export function StatementPreviewDialog({
  path,
  page = 1,
  pageCount = null,
  title,
  onClose,
  port = tauriPdfPort,
}: StatementPreviewDialogProps) {
  const [current, setCurrent] = useState(Math.max(1, page));
  const [image, setImage] = useState<{ key: string; url: string } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const key = `${path}#${current}`;

  useEffect(() => {
    let live = true;
    let url: string | null = null;
    port.renderPage(path, current - 1, PREVIEW_DPI).then(
      (bytes) => {
        if (!live) return;
        url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
        setImage({ key, url });
      },
      (e: unknown) => {
        if (live) setFailure({ key, message: libraryErrorText(e) });
      },
    );
    return () => {
      live = false;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [port, path, current, key]);

  const shown = image !== null && image.key === key ? image.url : null;
  const failed = failure !== null && failure.key === key ? failure.message : null;
  const loading = shown === null && failed === null;
  const last = pageCount !== null && current >= pageCount;

  function next() {
    setNotice(null);
    setCurrent((n) => n + 1);
  }

  return (
    <Dialog
      open
      title={title ?? "Statement preview"}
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
      <div className="statement-preview__nav">
        <Button
          variant="secondary"
          size="sm"
          icon={<ChevronLeft size={14} aria-hidden="true" />}
          disabled={current <= 1}
          onClick={() => setCurrent((n) => Math.max(1, n - 1))}
        >
          Previous page
        </Button>
        <span aria-live="polite">
          {pageCount !== null ? `Page ${current} of ${pageCount}` : `Page ${current}`}
        </span>
        <Button
          variant="secondary"
          size="sm"
          icon={<ChevronRight size={14} aria-hidden="true" />}
          disabled={last}
          onClick={next}
        >
          Next page
        </Button>
      </div>
      {notice !== null ? <InlineAlert tone="warning">{notice}</InlineAlert> : null}
      <div className="statement-preview__page">
        {loading ? <Spinner label="Rendering the page" /> : null}
        {failed !== null ? (
          <InlineAlert tone="error">
            {current > 1 ? "No page here, or it could not be shown. " : ""}
            {failed}
          </InlineAlert>
        ) : null}
        {shown !== null ? <img src={shown} alt={`Page ${current} of the statement`} /> : null}
      </div>
    </Dialog>
  );
}
