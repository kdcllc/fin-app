import { useId, useState } from "react";
import { Button, Dialog, Field, TextInput } from "../../../components";

export interface DeleteInvoiceDialogProps {
  open: boolean;
  /** The invoice number, or `null` for an unnumbered draft (then the user types DELETE). */
  invoiceNumber: string | null;
  /** Archived file names that will be removed with the invoice. */
  fileNames: string[];
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Typed-confirmation dialog for the permanent deletion of an invoice and its archived files. */
export function DeleteInvoiceDialog({
  open,
  invoiceNumber,
  fileNames,
  busy,
  onConfirm,
  onCancel,
}: DeleteInvoiceDialogProps) {
  const [typed, setTyped] = useState("");
  const [wasOpen, setWasOpen] = useState(open);
  const messageId = useId();
  // Start every opening with an empty confirmation (adjust state during render).
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setTyped("");
  }

  const expected = invoiceNumber ?? "DELETE";
  const matches = typed.trim() === expected;
  const title = invoiceNumber !== null ? `Delete invoice ${invoiceNumber}?` : "Delete invoice?";

  return (
    <Dialog
      open={open}
      title={title}
      onClose={busy ? () => {} : onCancel}
      describedBy={messageId}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={!matches || busy} loading={busy} onClick={onConfirm}>
            Delete invoice
          </Button>
        </>
      }
    >
      <div className="settings-stack">
        <p id={messageId}>
          This permanently deletes the invoice. Its invoice number is not reused. This cannot be
          undone.
        </p>
        {fileNames.length > 0 ? (
          <div>
            <p>These archived files will also be removed:</p>
            <ul aria-label="Files to be removed" className="delete-invoice__files">
              {fileNames.map((name, i) => (
                <li key={`${i}:${name}`}>{name}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <Field
          label={invoiceNumber !== null ? `Type ${expected} to confirm` : "Type DELETE to confirm"}
        >
          <TextInput
            name="confirm-delete"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      </div>
    </Dialog>
  );
}
