/**
 * The selected receipt: edit its fields, link it to the transaction it documents (from
 * suggestions) or unlink, open the file, delete the record.
 */
import { useEffect, useId, useState } from "react";
import { ExternalLink, FolderOpen, Link2, Scissors, Trash2, Unlink } from "lucide-react";
import {
  receiptCandidates,
  type Business,
  type Payee,
  type ReceiptRow,
  type ReceiptTxnCandidate,
  type Repositories,
} from "../../../core";
import {
  Button,
  ConfirmDialog,
  DateInput,
  Field,
  InlineAlert,
  Money,
  Select,
  TextInput,
} from "../../../components";
import { openLibraryFile, revealLibraryFile } from "../../../bill-library";
import {
  isSplittableReceiptFile,
  renameReceiptFile,
  rewriteReceiptsIndex,
} from "../../../receipt-library";
import { formatCents, parseCurrencyToCents } from "../../../ui-format";
import type { OpenPage } from "../../types";
import { fundingAccountOf, receiptLabel } from "./receipt-view";

interface Props {
  repos: Repositories;
  receipt: ReceiptRow;
  businesses: Business[];
  /** Reload after a change; `message` is announced when given. */
  onChanged: (message?: string) => Promise<void>;
  onOpenPage: OpenPage;
  /** Split this receipt's file into several receipts (absent: not offered). */
  onSplit?: (receipt: ReceiptRow) => void;
  /** Shown inside a dialog whose title already names the receipt: no own heading or card frame. */
  inDialog?: boolean;
}

function errorText(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

export function ReceiptDetail({
  repos,
  receipt,
  businesses,
  onChanged,
  onOpenPage,
  onSplit,
  inDialog = false,
}: Props) {
  const headingId = useId();
  const [payees, setPayees] = useState<Payee[]>([]);
  const [merchant, setMerchant] = useState(receipt.merchant ?? "");
  const [payeeId, setPayeeId] = useState(receipt.payee_id === null ? "" : String(receipt.payee_id));
  const [date, setDate] = useState(receipt.receipt_date ?? "");
  const [total, setTotal] = useState(
    receipt.total_cents === null ? "" : formatCents(receipt.total_cents, { currency: false }),
  );
  const [business, setBusiness] = useState(
    receipt.business_id === null ? "personal" : String(receipt.business_id),
  );
  const [notes, setNotes] = useState(receipt.notes ?? "");
  const [totalError, setTotalError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ReceiptTxnCandidate[] | null>(null);
  const [linked, setLinked] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        // Active payees, plus this receipt's own payee when it was archived since.
        const list = (await repos.payees.list({ includeArchived: true })).filter(
          (p) => !p.archived || p.id === receipt.payee_id,
        );
        if (live) {
          setPayees(list);
          // A payee deleted while this receipt was open can no longer be chosen.
          setPayeeId((cur) => (cur === "" || list.some((p) => String(p.id) === cur) ? cur : ""));
        }
        if (receipt.transaction_id === null) {
          const found = await receiptCandidates(repos, receipt);
          if (live) setCandidates(found);
        } else {
          const tx = await repos.ledger.getTransaction(receipt.transaction_id);
          const payee = tx?.payee_id == null ? null : await repos.payees.get(tx.payee_id);
          if (live && tx) {
            setLinked(`${tx.date} · ${payee?.name ?? tx.memo ?? "No payee"}`);
          }
        }
      } catch (e) {
        if (live) setError(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [repos, receipt]);

  async function run(work: () => Promise<string | undefined>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const message = await work();
      try {
        await rewriteReceiptsIndex(repos);
      } catch {
        // The index file is a convenience copy; the database is the record.
      }
      await onChanged(message);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function save(): void {
    const cents = total.trim() === "" ? null : parseCurrencyToCents(total);
    if (total.trim() !== "" && (cents === null || cents < 0)) {
      setTotalError("Enter an amount like 42.50.");
      return;
    }
    setTotalError(null);
    void run(async () => {
      await repos.receipts.update(receipt.id, {
        merchant: merchant.trim() === "" ? null : merchant.trim(),
        payee_id: payeeId === "" ? null : Number(payeeId),
        receipt_date: date === "" ? null : date,
        total_cents: cents,
        business_id: business === "personal" ? null : Number(business),
        notes: notes.trim() === "" ? null : notes.trim(),
      });
      // Keep the file named after the receipt: date, payee (else merchant), business and year.
      try {
        const { receipt: after, renamed } = await renameReceiptFile(repos, receipt.id);
        if (renamed) {
          return `Receipt saved; its file is now ${after.archived_path.split("/").pop() ?? ""}`;
        }
      } catch (e) {
        return `Receipt saved, but its file could not be renamed: ${errorText(e)}`;
      }
      return "Receipt saved";
    });
  }

  function link(transactionId: number | null): void {
    void run(async () => {
      await repos.receipts.setTransaction(receipt.id, transactionId);
      return transactionId === null ? "Receipt unlinked" : "Receipt linked";
    });
  }

  async function openRegister(): Promise<void> {
    if (receipt.transaction_id === null) return;
    const accountId = await fundingAccountOf(repos, receipt.transaction_id);
    if (accountId !== null) {
      onOpenPage("register", { accountId, transactionId: receipt.transaction_id });
    }
  }

  async function openFile(reveal: boolean): Promise<void> {
    setError(null);
    try {
      await (reveal ? revealLibraryFile : openLibraryFile)(receipt.archived_path);
    } catch (e) {
      setError(`Could not open ${receipt.archived_path}: ${errorText(e)}`);
    }
  }

  const label = receiptLabel(receipt);
  return (
    <article
      className="receipts-detail"
      data-in-dialog={inDialog || undefined}
      aria-labelledby={inDialog ? undefined : headingId}
      aria-label={inDialog ? label : undefined}
    >
      <header className="receipts-detail__header">
        {!inDialog && <h2 id={headingId}>{label}</h2>}
        <div className="receipts-detail__file">
          <span className="receipts-muted" title={receipt.archived_path}>
            {receipt.archived_path}
          </span>
          <Button size="sm" onClick={() => void openFile(false)}>
            <ExternalLink size={16} aria-hidden="true" /> Open File
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void openFile(true)}>
            <FolderOpen size={16} aria-hidden="true" /> Show in Folder
          </Button>
          {onSplit !== undefined && isSplittableReceiptFile(receipt.archived_path) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || receipt.transaction_id !== null}
              title={
                receipt.transaction_id !== null
                  ? "Unlink the receipt from its transaction to split it"
                  : "The file holds several receipts: save each one separately"
              }
              onClick={() => onSplit(receipt)}
            >
              <Scissors size={16} aria-hidden="true" /> Split into Several Receipts…
            </Button>
          )}
        </div>
      </header>
      {receipt.pages_unread > 0 && (
        <InlineAlert tone="warning">
          Some of this receipt could not be read, so its fields may be empty. Check them against the
          file.
        </InlineAlert>
      )}
      <div className="receipts-detail__form">
        <Field label="Merchant">
          <TextInput
            name="merchant"
            autoComplete="off"
            value={merchant}
            onChange={(e) => setMerchant(e.target.value)}
          />
        </Field>
        <Field label="Payee">
          <Select name="payee" value={payeeId} onChange={(e) => setPayeeId(e.target.value)}>
            <option value="">None</option>
            {payees.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.archived ? `${p.name} (archived)` : p.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Date">
          {(props) => <DateInput {...props} name="receipt-date" value={date} onChange={setDate} />}
        </Field>
        <Field label="Total" error={totalError ?? undefined}>
          <TextInput
            name="total"
            inputMode="decimal"
            autoComplete="off"
            value={total}
            onChange={(e) => setTotal(e.target.value)}
          />
        </Field>
        <Field label="Business">
          <Select name="business" value={business} onChange={(e) => setBusiness(e.target.value)}>
            <option value="personal">Personal</option>
            {businesses.map((b) => (
              <option key={b.id} value={String(b.id)}>
                {b.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Notes" className="receipts-detail__notes">
          <TextInput
            name="notes"
            autoComplete="off"
            placeholder="Business purpose, who attended…"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </Field>
      </div>
      <div className="receipts-detail__actions">
        <Button variant="primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Save Receipt"}
        </Button>
      </div>

      <section className="receipts-detail__link" aria-label="Transaction">
        <h3>Transaction</h3>
        {receipt.transaction_id !== null ? (
          <div className="receipts-detail__linked">
            <p>
              Linked to {linked ?? "a transaction"}
              {receipt.total_cents !== null && (
                <>
                  {" · "}
                  <Money cents={receipt.total_cents} />
                </>
              )}
            </p>
            <Button size="sm" onClick={() => void openRegister()}>
              Open in Register
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => link(null)}>
              <Unlink size={16} aria-hidden="true" /> Unlink
            </Button>
          </div>
        ) : candidates === null ? (
          <p className="receipts-muted">Looking for matching transactions…</p>
        ) : candidates.length === 0 ? (
          <p className="receipts-muted">
            {receipt.total_cents === null || receipt.receipt_date === null
              ? "Add the date and total to find the matching transaction."
              : `No unlinked transaction of ${formatCents(receipt.total_cents)} within a week. To record it (split by category), attach the receipt in Ask and say “Record this receipt”.`}
          </p>
        ) : (
          <ul className="receipts-candidates">
            {candidates.map((c) => (
              <li key={c.transaction_id}>
                <span>
                  {c.date} · {c.payee_name ?? c.memo ?? "No payee"} ·{" "}
                  <Money cents={c.amount_cents} />
                  {c.day_gap > 0 && (
                    <span className="receipts-muted">
                      {" "}
                      ({c.day_gap} {c.day_gap === 1 ? "day" : "days"} apart)
                    </span>
                  )}
                </span>
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={`Link to ${c.date} ${c.payee_name ?? "transaction"}`}
                  onClick={() => link(c.transaction_id)}
                >
                  <Link2 size={16} aria-hidden="true" /> Link
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {receipt.text.trim() !== "" && (
        <details className="receipts-detail__text">
          <summary>Receipt Text</summary>
          <pre>{receipt.text}</pre>
        </details>
      )}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      <div className="receipts-detail__danger">
        <Button variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)}>
          <Trash2 size={16} aria-hidden="true" /> Delete Receipt
        </Button>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title={`Delete the receipt from ${label}?`}
        message={`It is removed from the library. The file stays in the book folder at ${receipt.archived_path}, and the transaction is not changed.`}
        confirmLabel="Delete Receipt"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => {
          setConfirmDelete(false);
          void run(async () => {
            await repos.receipts.delete(receipt.id);
            return "Receipt deleted";
          });
        }}
        onCancel={() => setConfirmDelete(false)}
      />
    </article>
  );
}
