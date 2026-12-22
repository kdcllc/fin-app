/**
 * Month panel for one payee and month: bill fields, documents, payment links and matching.
 * All data goes through `repos.bills` / `repos.ledger`; money is integer cents.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  DateInput,
  Dialog,
  Field,
  InlineAlert,
  Money,
  Select,
  TextInput,
} from "../../components";
import type {
  BillDocument,
  BillPayGridCellPayment,
  BillWithDetails,
  Repositories,
} from "../../core";
import {
  deleteBillWithFiles,
  linkPaymentToBill,
  moveToBill,
  openLibraryFile,
  removeLibraryDocument,
  revealLibraryFile,
  rewriteIndexes,
} from "../../bill-library";
import { parseCurrencyToCents } from "../../ui-format";
import { accountNamesFor } from "./bill-matching-data";
import { FindPayment } from "./BillMatching";
import { RecordBillPayment } from "./RecordBillPayment";
import {
  MONTH_NAMES_LONG,
  centsToInputText,
  errorText,
  kindLabel,
  pagesReadText,
  periodOf,
} from "./bill-ui-helpers";

interface LinkView {
  transaction_id: number;
  amount_cents: number;
  date: string;
  account: string;
}

export interface BillMonthPanelProps {
  repos: Repositories;
  payeeId: number;
  payeeName: string;
  year: number;
  month: number;
  /** The bill to open (a month can hold several); default: the month's first bill. */
  billId?: number | null;
  /** Called after any change so the grid can refresh its status markers. */
  onChanged: () => void;
  onNotice: (message: string) => void;
  /** Upload a file to the bill shown (null when the month has no bill yet). */
  onUpload: (billId: number | null) => void;
  /** Show another bill of the same month. */
  onOpenBill?: (billId: number) => void;
  /** A payment clicked in the grid that no bill holds yet: the panel offers to link it. */
  payment?: BillPayGridCellPayment | null;
  /** The clicked payment was linked to this bill. */
  onPaymentLinked?: (billId: number) => void;
  /** The bill shown was deleted; the grid shows the month's next bill or closes the panel. */
  onBillDeleted?: () => void;
  onClose: () => void;
}

/** Short name of one bill among the month's bills. */
function billName(b: BillWithDetails, index: number): string {
  return b.statement_date !== null ? `Bill of ${b.statement_date}` : `Bill ${index + 1}`;
}

export function BillMonthPanel({
  repos,
  payeeId,
  payeeName,
  year,
  month,
  billId = null,
  onChanged,
  onNotice,
  onUpload,
  onOpenBill,
  payment = null,
  onPaymentLinked,
  onBillDeleted,
  onClose,
}: BillMonthPanelProps) {
  const period = periodOf(year, month);
  const [bill, setBill] = useState<BillWithDetails | null>(null);
  const [monthBills, setMonthBills] = useState<BillWithDetails[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [links, setLinks] = useState<LinkView[]>([]);
  const [policyLabel, setPolicyLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [amountText, setAmountText] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [statementDate, setStatementDate] = useState("");
  const [notes, setNotes] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<BillDocument | null>(null);
  const [pendingUnlink, setPendingUnlink] = useState<LinkView | null>(null);
  const [pendingDelete, setPendingDelete] = useState(false);

  const load = useCallback(async () => {
    try {
      const monthBills = (await repos.bills.listForYear(year)).filter(
        (b) => b.payee_id === payeeId && b.period === period,
      );
      const found =
        (billId === null ? undefined : monthBills.find((b) => b.id === billId)) ??
        monthBills[0] ??
        null;
      setBill(found);
      setMonthBills(monthBills);
      if (found === null) {
        setLinks([]);
        setPolicyLabel(null);
      } else {
        const accounts = await accountNamesFor(
          repos,
          found.links.map((l) => l.transaction_id),
        );
        const views: LinkView[] = [];
        for (const l of found.links) {
          const txn = await repos.ledger.getTransaction(l.transaction_id);
          views.push({
            transaction_id: l.transaction_id,
            amount_cents: l.amount_cents,
            date: txn?.date ?? "",
            account: accounts.get(l.transaction_id) ?? "",
          });
        }
        setLinks(views);
        if (found.insurance_policy_id !== null) {
          const policy = await repos.insurance.getPolicy(found.insurance_policy_id);
          setPolicyLabel(policy ? `${policy.insurer} - ${policy.label}` : null);
        } else {
          setPolicyLabel(null);
        }
      }
      setError(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoaded(true);
    }
  }, [repos, year, payeeId, period, billId]);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  async function changed() {
    await load();
    onChanged();
  }

  async function refreshIndexes(): Promise<string> {
    try {
      await rewriteIndexes(repos);
      return "";
    } catch (e) {
      return ` The index files could not be updated: ${errorText(e)}`;
    }
  }

  function beginEdit() {
    if (bill === null) return;
    setAmountText(centsToInputText(bill.amount_due_cents));
    setDueDate(bill.due_date ?? "");
    setStatementDate(bill.statement_date ?? "");
    setNotes(bill.notes ?? "");
    setReviewed(bill.fields_reviewed);
    setEditing(true);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (bill === null) return;
    let cents: number | null = null;
    if (amountText.trim() !== "") {
      cents = parseCurrencyToCents(amountText);
      if (cents === null) {
        setError("Enter the amount due as currency (for example: 45.67).");
        return;
      }
    }
    try {
      await repos.bills.updateFields(bill.id, {
        amount_due_cents: cents,
        due_date: dueDate === "" ? null : dueDate,
        statement_date: statementDate === "" ? null : statementDate,
        notes: notes.trim() === "" ? null : notes.trim(),
        reviewed,
      });
      setEditing(false);
      const warn = await refreshIndexes();
      onNotice(`Bill saved.${warn}`);
      await changed();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function removeDocument(doc: BillDocument) {
    setPendingRemove(null);
    try {
      const result = await removeLibraryDocument(repos, "bill", doc);
      const note = [
        result.fileDeleted
          ? `Deleted ${doc.original_name} and its file.`
          : `Deleted ${doc.original_name}. ${result.fileNote ?? ""}`.trim(),
        result.indexWarning,
      ]
        .filter(Boolean)
        .join(" ");
      onNotice(note);
      await changed();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function unlink(link: LinkView) {
    setPendingUnlink(null);
    if (bill === null) return;
    try {
      await repos.bills.unlinkPayment(bill.id, link.transaction_id);
      const warn = await refreshIndexes();
      onNotice(`Payment unlinked.${warn}`);
      await changed();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function deleteBill() {
    setPendingDelete(false);
    if (bill === null) return;
    try {
      const { notes } = await deleteBillWithFiles(repos, bill.id);
      onNotice(["Bill deleted.", ...notes].join(" "));
      onChanged();
      if (onBillDeleted) onBillDeleted();
      else await load();
    } catch (e) {
      setError(errorText(e));
    }
  }

  /** Link the payment clicked in the grid to the bill shown or to a new bill. */
  async function linkClicked(target: number | "new") {
    if (payment === null) return;
    try {
      const result = await linkPaymentToBill(
        repos,
        target,
        { payeeId, period },
        { transactionId: payment.id, amountCents: Math.abs(payment.amount_cents) },
      );
      onNotice(
        `Payment of ${payment.date} linked to ${target === "new" ? "a new bill" : "this bill"}.${
          result.warning ? ` ${result.warning}` : ""
        }`,
      );
      onChanged();
      onPaymentLinked?.(result.bill.id);
    } catch (e) {
      setError(errorText(e));
    }
  }

  /** Move one payment or document to another bill of the month, or to a new one. */
  async function move(
    value: string,
    items: { transactionIds?: number[]; documentIds?: number[] },
    what: string,
  ) {
    if (bill === null || value === "") return;
    try {
      const target = value === "new" ? "new" : Number(value);
      const result = await moveToBill(repos, bill, target, items);
      onNotice(
        `${what} moved to ${value === "new" ? "a new bill" : "the other bill"} for this month.${
          result.warning ? ` ${result.warning}` : ""
        }`,
      );
      await changed();
    } catch (e) {
      setError(errorText(e));
    }
  }

  const otherBills = monthBills
    .map((b, index) => ({ b, name: billName(b, index) }))
    .filter(({ b }) => b.id !== bill?.id);
  /** Moving makes sense when this bill holds more than one item or the month has more bills. */
  const canMove =
    bill !== null && (otherBills.length > 0 || links.length + bill.documents.length > 1);

  function moveSelect(label: string, onPick: (value: string) => void) {
    return (
      <Select aria-label={label} value="" onChange={(e) => onPick(e.currentTarget.value)}>
        <option value="">Move to…</option>
        {otherBills.map(({ b, name }) => (
          <option key={b.id} value={String(b.id)}>
            {name}
          </option>
        ))}
        <option value="new">A new bill</option>
      </Select>
    );
  }

  async function fileAction(action: "open" | "reveal", doc: BillDocument) {
    try {
      if (action === "open") await openLibraryFile(doc.archived_path);
      else await revealLibraryFile(doc.archived_path);
    } catch (e) {
      setError(errorText(e));
    }
  }

  const title = `${payeeName} - ${MONTH_NAMES_LONG[month - 1]} ${year}`;

  return (
    <Dialog
      open
      title={`Bill: ${title}`}
      className="bills-panel-dialog"
      onClose={onClose}
      footer={
        <>
          <Button onClick={() => onUpload(bill?.id ?? null)}>Upload file</Button>
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      <div className="bills-panel">
        {error && (
          <InlineAlert tone="error" onDismiss={() => setError(null)}>
            {error}
          </InlineAlert>
        )}
        {loaded && bill === null && (
          <p className="muted">No bill for this month yet. Upload a statement or payment file.</p>
        )}
        {payment !== null && loaded && (
          <InlineAlert tone="info">
            <span>
              The payment of {payment.date} (<Money cents={Math.abs(payment.amount_cents)} />) is
              not linked to a bill yet. Link it to give it its own bill and files.
            </span>{" "}
            <span className="entity-actions-cell">
              {bill !== null && (
                <Button size="sm" onClick={() => void linkClicked(bill.id)}>
                  Link to this bill
                </Button>
              )}
              <Button size="sm" variant="primary" onClick={() => void linkClicked("new")}>
                Link to a new bill
              </Button>
            </span>
          </InlineAlert>
        )}
        {monthBills.length > 1 && bill !== null && (
          <div className="entity-actions-cell" role="group" aria-label="Bills this month">
            {monthBills.map((b, index) => (
              <Button
                key={b.id}
                size="sm"
                variant={b.id === bill.id ? "primary" : undefined}
                aria-pressed={b.id === bill.id}
                onClick={() => (b.id === bill.id ? undefined : onOpenBill?.(b.id))}
              >
                {billName(b, index)}
              </Button>
            ))}
          </div>
        )}
        {canMove && (
          <p className="muted">
            Two separate payments on one bill? Use Move to on a payment or file to give it its own
            bill.
          </p>
        )}
        {bill !== null && (
          <>
            {!editing ? (
              <dl className="bills-panel__fields">
                <div>
                  <dt>Amount due</dt>
                  <dd>
                    {bill.amount_due_cents === null ? (
                      "Not set"
                    ) : (
                      <Money cents={bill.amount_due_cents} />
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Due date</dt>
                  <dd>{bill.due_date ?? "Not set"}</dd>
                </div>
                <div>
                  <dt>Statement date</dt>
                  <dd>{bill.statement_date ?? "Not set"}</dd>
                </div>
                <div>
                  <dt>Fields</dt>
                  <dd>{bill.fields_reviewed ? "Reviewed" : "Not reviewed"}</dd>
                </div>
                {policyLabel !== null && (
                  <div>
                    <dt>Insurance policy</dt>
                    <dd>{policyLabel}</dd>
                  </div>
                )}
                <div>
                  <dt>Paid</dt>
                  <dd>
                    <Money cents={bill.paid_cents} />
                    {bill.amount_due_cents !== null && (
                      <>
                        {" of "}
                        <Money cents={bill.amount_due_cents} />
                      </>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Notes</dt>
                  <dd>{bill.notes ?? "None"}</dd>
                </div>
                <div>
                  <div className="entity-actions-cell">
                    <Button onClick={beginEdit}>Edit bill</Button>
                    <Button variant="danger" onClick={() => setPendingDelete(true)}>
                      Delete bill
                    </Button>
                  </div>
                </div>
              </dl>
            ) : (
              <form className="grid-cell-form" onSubmit={(e) => void save(e)}>
                <Field label="Amount due">
                  <TextInput
                    inputMode="decimal"
                    value={amountText}
                    onChange={(e) => setAmountText(e.currentTarget.value)}
                  />
                </Field>
                <Field label="Due date">
                  <DateInput value={dueDate} onChange={setDueDate} />
                </Field>
                <Field label="Statement date">
                  <DateInput value={statementDate} onChange={setStatementDate} />
                </Field>
                <Field label="Notes">
                  <TextInput value={notes} onChange={(e) => setNotes(e.currentTarget.value)} />
                </Field>
                <Checkbox
                  label="Fields reviewed"
                  checked={reviewed}
                  onChange={(e) => setReviewed(e.currentTarget.checked)}
                />
                <div className="entity-actions-cell">
                  <Button type="submit" variant="primary">
                    Save bill
                  </Button>
                  <Button onClick={() => setEditing(false)}>Cancel</Button>
                </div>
              </form>
            )}

            <section className="bills-panel-section" aria-label="Linked payments">
              <h3 className="bills-panel-section__title">Linked payments</h3>
              {links.length === 0 && <p className="muted">No payments linked.</p>}
              <ul className="bills-doc-list">
                {links.map((l) => (
                  <li key={l.transaction_id} className="bills-doc-list__item">
                    <span>
                      {l.date} - {l.account} - <Money cents={l.amount_cents} />
                    </span>
                    <div className="entity-actions-cell">
                      {canMove &&
                        moveSelect(
                          `Move payment ${l.date}`,
                          (v) => void move(v, { transactionIds: [l.transaction_id] }, "Payment"),
                        )}
                      <Button
                        size="sm"
                        aria-label={`Unlink payment ${l.date}`}
                        onClick={() => setPendingUnlink(l)}
                      >
                        Unlink
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>

            <FindPayment repos={repos} bill={bill} onChanged={() => void changed()} />
            <RecordBillPayment
              repos={repos}
              bill={bill}
              onRecorded={(message) => {
                onNotice(message);
                void changed();
              }}
            />

            <section className="bills-panel-section" aria-label="Documents">
              <h3 className="bills-panel-section__title">Documents</h3>
              {bill.documents.length === 0 && <p className="muted">No documents yet.</p>}
              <ul className="bills-doc-list">
                {bill.documents.map((doc) => (
                  <li key={doc.id} className="bills-doc-list__item">
                    <div>
                      <strong>{kindLabel(doc.kind)}</strong> {doc.original_name}
                      <div className="muted">
                        {doc.archived_path.split("/").pop()} - {pagesReadText(doc)}
                      </div>
                    </div>
                    <div className="entity-actions-cell">
                      {canMove &&
                        moveSelect(
                          `Move ${doc.original_name}`,
                          (v) => void move(v, { documentIds: [doc.id] }, doc.original_name),
                        )}
                      <Button
                        size="sm"
                        aria-label={`Open ${doc.original_name}`}
                        onClick={() => void fileAction("open", doc)}
                      >
                        Open
                      </Button>
                      <Button
                        size="sm"
                        aria-label={`Show ${doc.original_name} in folder`}
                        onClick={() => void fileAction("reveal", doc)}
                      >
                        Show in folder
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        aria-label={`Delete ${doc.original_name}`}
                        onClick={() => setPendingRemove(doc)}
                      >
                        Delete
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}

        <ConfirmDialog
          open={pendingRemove !== null}
          title="Delete document"
          message={
            pendingRemove
              ? `Delete ${pendingRemove.original_name}? Its file ${pendingRemove.archived_path} is deleted from the bills folder too. This cannot be undone.`
              : ""
          }
          confirmLabel="Delete document"
          tone="danger"
          onConfirm={() => {
            if (pendingRemove) void removeDocument(pendingRemove);
          }}
          onCancel={() => setPendingRemove(null)}
        />
        <ConfirmDialog
          open={pendingDelete && bill !== null}
          title="Delete bill"
          message={
            bill === null
              ? ""
              : `Delete this ${title} bill?${
                  bill.documents.length > 0
                    ? ` Its ${bill.documents.length === 1 ? "file is" : `${bill.documents.length} files are`} deleted from the bills folder too.`
                    : ""
                }${
                  links.length > 0
                    ? ` ${links.length === 1 ? "Its payment is" : "Its payments are"} unlinked; the transactions stay in your books.`
                    : ""
                } This cannot be undone.`
          }
          confirmLabel="Delete bill"
          tone="danger"
          onConfirm={() => void deleteBill()}
          onCancel={() => setPendingDelete(false)}
        />
        <ConfirmDialog
          open={pendingUnlink !== null}
          title="Unlink payment"
          message="Unlink this payment from the bill? The transaction itself is not changed."
          confirmLabel="Unlink payment"
          onConfirm={() => {
            if (pendingUnlink) void unlink(pendingUnlink);
          }}
          onCancel={() => setPendingUnlink(null)}
        />
      </div>
    </Dialog>
  );
}
