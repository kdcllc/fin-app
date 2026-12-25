/**
 * Past-invoice xlsx import wizard. Steps: choose files -> review each planned file (every
 * mapped field, line and unparsed cell) -> done (per-file results). Nothing is written before
 * "Import"; planning and commit logic live in core, this page only drives them.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { Button, Dialog, Field, InlineAlert, Money, Select, Spinner } from "../../../components";
import {
  commitInvoiceXlsxImport,
  listCustomers,
  planInvoiceXlsxImportBatch,
  recordInvoiceDocument,
  type Customer,
  type InvoiceXlsxFilePlan,
  type Repositories,
  type TrackerWorkbook,
} from "../../../core";
import { HelpLink } from "../../../help";
import { attachInvoiceFile, readTrackerWorkbook } from "../invoice-files";
import { WizardSteps, type WizardStepItem } from "../../../pages/statements/WizardSteps";

export interface InvoiceXlsxImportWizardProps {
  open: boolean;
  onClose(): void;
  businessId: number;
  repos: Repositories;
  onImported?(invoiceIds: number[]): void;
}

type StepId = "files" | "review" | "done";

const STEPS: Array<WizardStepItem<StepId>> = [
  { id: "files", label: "Choose files" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
];

interface PickedFile {
  path: string;
  workbook: TrackerWorkbook | null;
  error: string | null;
}

type FileOutcome =
  | { path: string; kind: "created"; number: string; invoiceId: number }
  | { path: string; kind: "attach_failed"; number: string; invoiceId: number; error: string }
  | { path: string; kind: "skipped"; number: string | null; reason: string; message?: string }
  | { path: string; kind: "excluded"; number: string | null }
  | { path: string; kind: "read_failed"; error: string };

const SKIP_REASONS: Record<string, string> = {
  duplicate_number: "duplicate invoice number",
  no_customer: "no customer chosen",
  unparsed: "could not be parsed",
};

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown; path?: unknown };
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string") {
      return obj.path === undefined ? obj.kind : `${obj.kind}: ${String(obj.path)}`;
    }
  }
  return String(e);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function colLetter(col: number): string {
  let n = col;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** 1-based "Sheet!C5" reference of a 0-based cell. */
function cellRef(sheet: string, row: number, col: number): string {
  return `${sheet}!${colLetter(col)}${row + 1}`;
}

/** Whether the plan is handed to commit (core reports duplicates itself). */
function isIncluded(plan: InvoiceXlsxFilePlan): boolean {
  if (plan.status === "duplicate") return true;
  if (plan.status === "new") return true;
  return plan.status === "needs_customer" && plan.customer_id !== null;
}

function matchLabel(plan: InvoiceXlsxFilePlan): string {
  switch (plan.customer_match) {
    case "external_id":
      return `matched by customer id${plan.customer_external_id ? ` ${plan.customer_external_id}` : ""}`;
    case "name":
      return `matched by name${plan.bill_to.company ? ` ${plan.bill_to.company}` : ""}`;
    case "given":
      return "customer chosen";
    default:
      return plan.customer_external_id
        ? `no match for ${plan.customer_external_id}`
        : "no matching customer";
  }
}

export function InvoiceXlsxImportWizard(props: InvoiceXlsxImportWizardProps) {
  return props.open ? <WizardBody {...props} /> : null;
}

function WizardBody({
  open,
  onClose,
  businessId,
  repos,
  onImported,
}: InvoiceXlsxImportWizardProps) {
  const [step, setStep] = useState<StepId>("files");
  const [picked, setPicked] = useState<PickedFile[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [plans, setPlans] = useState<InvoiceXlsxFilePlan[]>([]);
  const [outcomes, setOutcomes] = useState<FileOutcome[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const importedCb = useRef(onImported);
  useLayoutEffect(() => {
    importedCb.current = onImported;
  }, [onImported]);

  useEffect(() => {
    let cancelled = false;
    listCustomers(repos, businessId)
      .then((list) => {
        if (!cancelled) setCustomers(list);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, businessId]);

  // onImported fires only after the results list has rendered
  useEffect(() => {
    if (outcomes === null) return;
    const ids = outcomes.flatMap((o) =>
      o.kind === "created" || o.kind === "attach_failed" ? [o.invoiceId] : [],
    );
    importedCb.current?.(ids);
  }, [outcomes]);

  const readable = picked.filter((p) => p.workbook !== null);

  async function chooseFiles() {
    setError(null);
    setBusy(true);
    try {
      const chosen = await openFileDialog({
        multiple: true,
        directory: false,
        title: "Choose invoice workbooks",
        filters: [{ name: "Excel workbook", extensions: ["xlsx", "xls"] }],
      });
      if (chosen === null || chosen === undefined) return;
      const paths = Array.isArray(chosen) ? chosen : [chosen];
      const files: PickedFile[] = [];
      for (const path of paths) {
        try {
          files.push({ path, workbook: await readTrackerWorkbook(path), error: null });
        } catch (e) {
          files.push({ path, workbook: null, error: errorMessage(e) });
        }
      }
      setPicked(files);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function buildPlans() {
    setError(null);
    setBusy(true);
    try {
      const items = readable.map((p) => ({
        sourcePath: p.path,
        workbook: p.workbook as TrackerWorkbook,
      }));
      const built = await planInvoiceXlsxImportBatch(repos, items, { businessId });
      setPlans(built);
      setStep("review");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function chooseCustomer(path: string, raw: string) {
    setPlans((cur) =>
      cur.map((p) =>
        p.source_path === path ? { ...p, customer_id: raw === "" ? null : Number(raw) } : p,
      ),
    );
  }

  async function commit() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const included = plans.filter(isIncluded);
      const result = await commitInvoiceXlsxImport(repos, businessId, included);
      const next: FileOutcome[] = picked
        .filter((p) => p.workbook === null)
        .map((p) => ({ path: p.path, kind: "read_failed", error: p.error ?? "" }));
      for (const plan of plans) {
        if (!isIncluded(plan)) {
          next.push({ path: plan.source_path, kind: "excluded", number: plan.number });
          continue;
        }
        const created = result.created.find((c) => c.source_path === plan.source_path);
        if (created) {
          const customer = customers.find((c) => c.id === plan.customer_id);
          try {
            const file = await attachInvoiceFile({
              sourcePath: plan.source_path,
              invoiceNumber: created.number,
              customerLabel: customer?.name ?? "",
              year: Number((plan.issue_date ?? "").slice(0, 4)),
            });
            await recordInvoiceDocument(repos, created.invoice_id, {
              kind: "attachment",
              archived_path: file.archivedPath,
              sha256: file.sha256,
              version: file.version,
              original_name: basename(plan.source_path),
              spec_sha256: null,
            });
            next.push({
              path: plan.source_path,
              kind: "created",
              number: created.number,
              invoiceId: created.invoice_id,
            });
          } catch (e) {
            next.push({
              path: plan.source_path,
              kind: "attach_failed",
              number: created.number,
              invoiceId: created.invoice_id,
              error: errorMessage(e),
            });
          }
          continue;
        }
        const skipped = result.skipped.find((s) => s.source_path === plan.source_path);
        next.push({
          path: plan.source_path,
          kind: "skipped",
          number: skipped?.number ?? plan.number,
          reason: SKIP_REASONS[skipped?.reason ?? "unparsed"] ?? skipped?.reason ?? "skipped",
          message: skipped?.message,
        });
      }
      setOutcomes(next);
      setStep("done");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function close() {
    if (busy) return;
    onClose();
  }

  const excludedCount = plans.filter((p) => !isIncluded(p)).length;
  const importCount = plans
    .filter((p) => p.status === "new" || p.status === "needs_customer")
    .filter(isIncluded).length;

  let footer;
  if (step === "files") {
    footer = (
      <>
        <Button onClick={close}>Cancel</Button>
        <Button
          variant="primary"
          disabled={readable.length === 0 || busy}
          onClick={() => void buildPlans()}
        >
          Next
        </Button>
      </>
    );
  } else if (step === "review") {
    footer = (
      <>
        <Button onClick={close}>Cancel</Button>
        <Button
          icon={<ArrowLeft size={16} />}
          disabled={busy}
          onClick={() => {
            setError(null);
            setStep("files");
          }}
        >
          Back
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void commit()}>
          {busy ? "Importing…" : "Import"}
        </Button>
      </>
    );
  } else {
    footer = (
      <Button variant="secondary" onClick={onClose}>
        Close
      </Button>
    );
  }

  const created = outcomes?.filter((o) => o.kind === "created" || o.kind === "attach_failed") ?? [];

  return (
    <Dialog
      open={open}
      title="Import past invoices"
      onClose={close}
      footer={
        <>
          <HelpLink topic="import-invoices" />
          {footer}
        </>
      }
    >
      <WizardSteps steps={STEPS} current={step} ariaLabel="Invoice import progress" />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {busy && step !== "review" && <Spinner label="Working…" />}

      {step === "files" && (
        <div>
          <p>
            <Button disabled={busy} onClick={() => void chooseFiles()}>
              Choose invoice files…
            </Button>
          </p>
          {picked.length > 0 && (
            <ul className="invoice-import__files" aria-label="Chosen files">
              {picked.map((p) => (
                <li key={p.path}>
                  {basename(p.path)}
                  {p.error !== null && (
                    <span className="invoice-import__error">
                      {" "}
                      — could not be read, skipped: {p.error}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {step === "review" && (
        <div>
          <p role="status" aria-label="Import summary">
            {importCount} to import, {plans.filter((p) => p.status === "duplicate").length}{" "}
            duplicate, {excludedCount} excluded
          </p>
          {plans.map((plan) => (
            <PlanSection
              key={plan.source_path}
              plan={plan}
              customers={customers}
              onChooseCustomer={(raw) => chooseCustomer(plan.source_path, raw)}
            />
          ))}
        </div>
      )}

      {step === "done" && outcomes !== null && (
        <div role="status" aria-label="Import results">
          <h3>Import complete</h3>
          <p>
            {created.length} invoice{created.length === 1 ? "" : "s"} created
          </p>
          <ul aria-label="Results by file">
            {outcomes.map((o) => (
              <li key={o.path}>
                <strong>{basename(o.path)}</strong>: <OutcomeText outcome={o} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </Dialog>
  );
}

function OutcomeText({ outcome }: { outcome: FileOutcome }) {
  switch (outcome.kind) {
    case "created":
      return <>created invoice {outcome.number}</>;
    case "attach_failed":
      return (
        <>
          imported {outcome.number}, attachment failed: {outcome.error}
        </>
      );
    case "skipped":
      return (
        <>
          skipped ({outcome.reason}
          {outcome.message ? `: ${outcome.message}` : ""})
        </>
      );
    case "excluded":
      return <>excluded (not imported)</>;
    case "read_failed":
      return <>read failed: {outcome.error}</>;
  }
}

function PlanSection({
  plan,
  customers,
  onChooseCustomer,
}: {
  plan: InvoiceXlsxFilePlan;
  customers: Customer[];
  onChooseCustomer(raw: string): void;
}) {
  const name = basename(plan.source_path);
  return (
    <details className="invoice-import__file" open aria-label={`File ${name}`}>
      <summary>
        {name} — {plan.number ?? "no number"}
        {plan.status === "duplicate" && " (will be skipped)"}
        {plan.status === "unparsed" && " (blocked)"}
      </summary>
      <p role="status" aria-label={`Counts for ${name}`}>
        {plan.fields.length} fields mapped, {plan.unparsed_cells.length} unparsed cells
      </p>
      {plan.status === "duplicate" && <p>Will be skipped: this invoice number already exists.</p>}
      {plan.status === "unparsed" && (
        <InlineAlert tone="warning">
          Blocked: this file cannot be imported and is excluded.
        </InlineAlert>
      )}
      <dl className="invoice-import__facts">
        <dt>Invoice number</dt>
        <dd>{plan.number ?? "—"}</dd>
        <dt>Issue date</dt>
        <dd>{plan.issue_date ?? "—"}</dd>
        <dt>Customer</dt>
        <dd>{matchLabel(plan)}</dd>
        <dt>Total</dt>
        <dd>
          {plan.total_cents === null ? "—" : <Money cents={plan.total_cents} />} (lines{" "}
          <Money cents={plan.lines_total_cents} />)
        </dd>
      </dl>
      {plan.status === "needs_customer" && (
        <>
          <Field label={`Customer for ${name}`} required>
            <Select
              value={plan.customer_id === null ? "" : String(plan.customer_id)}
              onChange={(e) => onChooseCustomer(e.target.value)}
            >
              <option value="">Choose a customer…</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          {plan.customer_id === null && <p>Excluded until a customer is chosen.</p>}
        </>
      )}
      {plan.warnings.length > 0 && (
        <InlineAlert tone="warning">
          <ul>
            {plan.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </InlineAlert>
      )}
      <table className="ui-table" aria-label={`Lines of ${name}`}>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Description</th>
            <th scope="col">Hours</th>
            <th scope="col">Amount</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {plan.lines.map((l, i) => (
            <tr key={i}>
              <td>{l.service_date ?? ""}</td>
              <td>{l.description}</td>
              <td>{l.quantity_milli === null ? "" : l.quantity_milli / 1000}</td>
              <td>{l.amount_cents === null ? "" : <Money cents={l.amount_cents} />}</td>
              <td>{l.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <section aria-label={`Unparsed cells of ${name}`}>
        <h3>Unparsed cells ({plan.unparsed_cells.length})</h3>
        {plan.unparsed_cells.length === 0 ? (
          <p>Every cell was parsed.</p>
        ) : (
          <table className="ui-table" aria-label={`Unparsed cells list of ${name}`}>
            <thead>
              <tr>
                <th scope="col">Cell</th>
                <th scope="col">Text</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {plan.unparsed_cells.map((c, i) => (
                <tr key={i} data-testid="unparsed-cell">
                  <td>{cellRef(c.sheet, c.row, c.col)}</td>
                  <td>{c.text}</td>
                  <td>{c.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </details>
  );
}
