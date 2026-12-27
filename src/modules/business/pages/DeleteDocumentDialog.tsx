import { Button, Dialog } from "../../../components";

/** Why Delete is disabled while the book cannot be written. */
export const DELETE_READ_ONLY_REASON =
  "This book is read-only, so files cannot be deleted. Reopen it for writing first.";

export interface DeleteDocumentDialogProps {
  open: boolean;
  /** The file's name in the archive folder. */
  fileName: string;
  /** "PDF" or "XLSX". */
  kind: string;
  version: number;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Confirms the deletion of one unsent generated invoice or estimate file. */
export function DeleteDocumentDialog({
  open,
  fileName,
  kind,
  version,
  busy,
  onConfirm,
  onCancel,
}: DeleteDocumentDialogProps) {
  return (
    <Dialog
      open={open}
      title={`Delete ${kind} v${version}?`}
      onClose={busy ? () => {} : onCancel}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" loading={busy} onClick={onConfirm}>
            Delete
          </Button>
        </>
      }
    >
      <div className="settings-stack">
        <p>
          <strong>{fileName}</strong> ({kind} version {version}) was never emailed. Deleting it
          removes the file from the archive folder and from this list. This cannot be undone; you
          can generate the document again.
        </p>
      </div>
    </Dialog>
  );
}
