/**
 * Tracker import wizard: backfill prior invoices from a Keep-Track-style xlsx.
 * Steps: file + customer + sheets -> column mapping + year -> review (every row, every unparsed
 * cell, every deposit group) -> commit results. Nothing is written before the Commit button;
 * Cancel at any step writes nothing. No SQL here — only the core tracker-import API.
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { Button, Dialog, Field, InlineAlert, Money, Select, Spinner } from "../../../components";
import {
  commitTrackerImport,
  detectColumnMap,
  detectTrackerSheets,
  listCustomers,
  listDepositCandidates,
  parseTrackerDateCell,
  planTrackerImport,
  type Customer,
  type DepositCandidate,
  type Repositories,
  type TrackerColumnMap,
  type TrackerCommitResult,
  type TrackerImportPlanWithOwner,
  type TrackerSheet,
  type TrackerSheetScore,
  type TrackerWorkbook,
} from "../../../core";
import { displayDate } from "../display-date";
import { HelpLink } from "../../../help";
import { readTrackerWorkbook } from "../invoice-files";
import { WizardSteps, type WizardStepItem } from "../../../pages/statements/WizardSteps";

export interface TrackerImportWizardProps {
  open: boolean;
  onClose(): void;
  businessId: number;
  repos: Repositories;
  /** Sample-value builder; injectable so tests can count how often it runs. */
  sampler?: SheetSampler;
}

type StepId = "file" | "columns" | "review" | "results";

const STEPS: Array<WizardStepItem<StepId>> = [
  { id: "file", label: "File" },
  { id: "columns", label: "Columns" },
  { id: "review", label: "Review" },
  { id: "results", label: "Results" },
];

const FIELD_LABELS: Array<{ key: keyof TrackerColumnMap; label: string; optional: boolean }> = [
  { key: "invoice_date", label: "Invoice date", optional: false },
  { key: "amount", label: "Amount", optional: false },
  { key: "number", label: "Invoice number", optional: false },
  { key: "paid_date", label: "Paid date", optional: true },
  { key: "deposit_amount", label: "Deposit amount", optional: true },
];

const NO_LINK = "none";
const ALL_YEARS = "all";
const SAMPLE_ROWS = 3;

function colLetter(col: number): string {
  let n = col;
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown; path?: unknown; sheetName?: unknown };
    switch (obj.kind) {
      case "missing_file":
        return `The file was not found: ${String(obj.path)}`;
      case "non_xlsx":
        return `Not an .xlsx workbook: ${String(obj.path)}`;
      case "open_failed":
        return `Could not open ${String(obj.path)}: ${String(obj.message)}`;
      case "read_failed":
        return `Could not read sheet "${String(obj.sheetName)}" of ${String(obj.path)}: ${String(obj.message)}`;
      case "not_implemented":
        return "Reading tracker workbooks is not available in this build.";
    }
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string") return obj.kind;
  }
  return String(e);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** 1-based "Sheet!C5" reference of a 0-based cell. */
function cellRef(sheet: string, row: number, col: number): string {
  return `${sheet}!${colLetter(col)}${row + 1}`;
}

/** Up to SAMPLE_ROWS non-empty cell texts per column, below the header row. */
function sampleValues(sheet: TrackerSheet, afterRow: number | null): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const cells = sheet.cells
    .filter((c) => c.text.trim() !== "" && (afterRow === null || c.row > afterRow))
    .sort((a, b) => a.row - b.row);
  for (const cell of cells) {
    const list = out.get(cell.col) ?? [];
    if (list.length < SAMPLE_ROWS) {
      list.push(cell.text.trim());
      out.set(cell.col, list);
    }
  }
  return out;
}

type SheetSampler = typeof sampleValues;

function workbookYears(
  workbook: TrackerWorkbook,
  mappings: Record<string, SheetMapping>,
): number[] {
  const years = new Set<number>([new Date().getFullYear()]);
  for (const sheet of workbook.sheets) {
    const entry = mappings[sheet.name];
    const dateCols = new Set<number>();
    if (entry?.map.invoice_date != null) dateCols.add(entry.map.invoice_date);
    if (entry?.map.paid_date != null) dateCols.add(entry.map.paid_date);
    for (const cell of sheet.cells) {
      if (cell.isoDate) {
        years.add(Number(cell.isoDate.slice(0, 4)));
        continue;
      }
      if (!dateCols.has(cell.col)) continue;
      if (entry?.headerRow != null && cell.row <= entry.headerRow) continue;
      const iso = parseTrackerDateCell(cell);
      if (iso) years.add(Number(iso.slice(0, 4)));
    }
  }
  return [...years].sort((a, b) => b - a);
}

function statusLabel(status: string): string {
  switch (status) {
    case "new":
      return "New";
    case "duplicate":
      return "Duplicate";
    case "excluded_year":
      return "Excluded (year)";
    case "unparsed":
      return "Unparsed";
    default:
      return status;
  }
}

interface SheetMapping {
  map: TrackerColumnMap;
  headerRow: number | null;
}

export function TrackerImportWizard(props: TrackerImportWizardProps) {
  return props.open ? <WizardBody {...props} /> : null;
}

function WizardBody({
  open,
  onClose,
  businessId,
  repos,
  sampler = sampleValues,
}: TrackerImportWizardProps) {
  const [step, setStep] = useState<StepId>("file");
  const [path, setPath] = useState<string | null>(null);
  const [workbook, setWorkbook] = useState<TrackerWorkbook | null>(null);
  const [scores, setScores] = useState<TrackerSheetScore[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerId, setCustomerId] = useState<string>("");
  const [selected, setSelected] = useState<string[]>([]);
  const [mappings, setMappings] = useState<Record<string, SheetMapping>>({});
  const [samples, setSamples] = useState<Record<string, Map<number, string[]>>>({});
  const [year, setYear] = useState<string>(String(new Date().getFullYear()));
  const [plan, setPlan] = useState<TrackerImportPlanWithOwner | null>(null);
  const [candidates, setCandidates] = useState<Map<number, DepositCandidate>>(new Map());
  const [links, setLinks] = useState<Record<string, string>>({});
  const [result, setResult] = useState<TrackerCommitResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // the body is mounted only while open, so every open starts from fresh state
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

  const years = useMemo(
    () => (workbook ? workbookYears(workbook, mappings) : []),
    [workbook, mappings],
  );

  async function chooseFile() {
    setError(null);
    setBusy(true);
    try {
      const picked = await openFileDialog({
        multiple: false,
        directory: false,
        title: "Choose an invoice tracker workbook",
        filters: [{ name: "Excel workbook", extensions: ["xlsx"] }],
      });
      if (picked === null || picked === undefined) return;
      const file = Array.isArray(picked) ? picked[0] : picked;
      const wb = await readTrackerWorkbook(file);
      const ranked = detectTrackerSheets(wb);
      const maps: Record<string, SheetMapping> = {};
      const sampled: Record<string, Map<number, string[]>> = {};
      for (const sheet of wb.sheets) {
        const detected = detectColumnMap(sheet);
        maps[sheet.name] = { map: detected.map, headerRow: detected.header_row };
        sampled[sheet.name] = sampler(sheet, detected.header_row);
      }
      setSamples(sampled);
      setPath(file);
      setWorkbook(wb);
      setScores(ranked);
      setMappings(maps);
      setSelected(ranked.length > 0 ? [ranked[0].name] : []);
      setPlan(null);
    } catch (e) {
      setWorkbook(null);
      setScores([]);
      setSelected([]);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function toggleSheet(name: string, on: boolean) {
    setSelected((cur) => (on ? [...cur, name] : cur.filter((n) => n !== name)));
  }

  function setColumn(sheet: string, key: keyof TrackerColumnMap, raw: string) {
    setMappings((cur) => {
      const entry = cur[sheet];
      if (!entry) return cur;
      const value = raw === "" ? null : Number(raw);
      return { ...cur, [sheet]: { ...entry, map: { ...entry.map, [key]: value } } };
    });
  }

  async function buildPlan() {
    if (!workbook) return;
    setError(null);
    setBusy(true);
    try {
      const sheets = workbook.sheets
        .filter((s) => selected.includes(s.name))
        .map((s) => ({ name: s.name, column_map: mappings[s.name]?.map }));
      const built = await planTrackerImport(repos, workbook, {
        business_id: businessId,
        customer_id: Number(customerId),
        sheets,
        year: year === ALL_YEARS ? null : Number(year),
      });
      const deposits = await listDepositCandidates(repos, businessId);
      setCandidates(new Map(deposits.map((d) => [d.transaction_id, d])));
      const initial: Record<string, string> = {};
      for (const group of built.groups) {
        initial[group.id] =
          group.proposed_transaction_id === null ? NO_LINK : String(group.proposed_transaction_id);
      }
      setLinks(initial);
      setPlan(built);
      setStep("review");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (!plan || busy) return;
    setError(null);
    setBusy(true);
    try {
      const acceptGroups: Record<string, number | null> = {};
      for (const group of plan.groups) {
        const choice = links[group.id] ?? NO_LINK;
        acceptGroups[group.id] = choice === NO_LINK ? null : Number(choice);
      }
      const done = await commitTrackerImport(repos, plan, { acceptGroups });
      setResult(done);
      setStep("results");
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

  const canLeaveFile = workbook !== null && customerId !== "" && selected.length > 0 && !busy;

  const counts = plan
    ? {
        new: plan.rows.filter((r) => r.status === "new").length,
        duplicate: plan.rows.filter((r) => r.status === "duplicate").length,
        excluded: plan.rows.filter((r) => r.status === "excluded_year").length,
        unparsedRows: plan.rows.filter((r) => r.status === "unparsed").length,
        unparsedCells: plan.unparsed_cells.length,
      }
    : null;

  let footer;
  if (step === "file") {
    footer = (
      <>
        <Button onClick={close}>Cancel</Button>
        <Button variant="primary" disabled={!canLeaveFile} onClick={() => setStep("columns")}>
          Next
        </Button>
      </>
    );
  } else if (step === "columns") {
    footer = (
      <>
        <Button onClick={close}>Cancel</Button>
        <Button
          icon={<ArrowLeft size={16} />}
          disabled={busy}
          onClick={() => {
            setError(null);
            setStep("file");
          }}
        >
          Back
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void buildPlan()}>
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
            setStep("columns");
          }}
        >
          Back
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void commit()}>
          {busy ? "Committing…" : "Commit import"}
        </Button>
      </>
    );
  } else {
    footer = (
      <Button variant="secondary" onClick={onClose}>
        Done
      </Button>
    );
  }

  return (
    <Dialog
      open={open}
      title="Import invoices from tracker"
      onClose={close}
      footer={
        <>
          <HelpLink topic="import-invoices" />
          {footer}
        </>
      }
    >
      <WizardSteps steps={STEPS} current={step} ariaLabel="Tracker import progress" />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {busy && step !== "review" && <Spinner label="Working…" />}

      {step === "file" && (
        <div>
          <p>
            <Button disabled={busy} onClick={() => void chooseFile()}>
              Choose .xlsx file…
            </Button>{" "}
            {path !== null && <span>{basename(path)}</span>}
          </p>
          <Field label="Customer" required>
            <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">Choose a customer…</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          {workbook !== null && (
            <fieldset>
              <legend>Sheets to import</legend>
              <table className="ui-table" aria-label="Workbook sheets">
                <thead>
                  <tr>
                    <th scope="col">Import</th>
                    <th scope="col">Sheet</th>
                    <th scope="col">Score</th>
                    <th scope="col">Rows</th>
                  </tr>
                </thead>
                <tbody>
                  {scores.map((s) => (
                    <tr key={s.name}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Import sheet ${s.name}`}
                          checked={selected.includes(s.name)}
                          onChange={(e) => toggleSheet(s.name, e.target.checked)}
                        />
                      </td>
                      <td>{s.name}</td>
                      <td>{s.score}</td>
                      <td>{s.candidate_rows}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="ui-field__hint">
                The highest-scoring sheet is preselected; tick any other sheets to include them.
              </p>
            </fieldset>
          )}
        </div>
      )}

      {step === "columns" && workbook !== null && (
        <div>
          {workbook.sheets
            .filter((s) => selected.includes(s.name))
            .map((sheet) => {
              const entry = mappings[sheet.name];
              if (!entry) return null;
              const maxCol = Math.max(
                4,
                sheet.cells.reduce((m, c) => Math.max(m, c.col), -1),
                ...Object.values(entry.map).filter((c): c is number => c !== null),
              );
              const columns = Array.from({ length: maxCol + 1 }, (_, i) => i);
              return (
                <fieldset key={sheet.name}>
                  <legend>Columns for sheet {sheet.name}</legend>
                  {FIELD_LABELS.map(({ key, label, optional }) => (
                    <Field key={key} label={`${sheet.name}: ${label} column`}>
                      <Select
                        value={entry.map[key] === null ? "" : String(entry.map[key])}
                        onChange={(e) => setColumn(sheet.name, key, e.target.value)}
                      >
                        {optional && <option value="">None</option>}
                        {columns.map((col) => {
                          const sampleList = samples[sheet.name]?.get(col) ?? [];
                          return (
                            <option key={col} value={col}>
                              {colLetter(col)}
                              {sampleList.length > 0 ? ` — ${sampleList.join(", ")}` : " — (empty)"}
                            </option>
                          );
                        })}
                      </Select>
                    </Field>
                  ))}
                </fieldset>
              );
            })}
          <Field label="Year">
            <Select value={year} onChange={(e) => setYear(e.target.value)}>
              {years.map((y) => (
                <option key={y} value={String(y)}>
                  {y}
                </option>
              ))}
              <option value={ALL_YEARS}>All years</option>
            </Select>
          </Field>
        </div>
      )}

      {step === "review" && plan !== null && counts !== null && (
        <div>
          <p role="status" aria-label="Import counts">
            {counts.new} new, {counts.duplicate} duplicate, {counts.excluded} excluded,{" "}
            {counts.unparsedRows} unparsed rows, {counts.unparsedCells} unparsed cells
          </p>
          {plan.warnings.length > 0 && (
            <InlineAlert tone="warning">
              <ul>
                {plan.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </InlineAlert>
          )}

          <h3>Rows</h3>
          <table className="ui-table" aria-label="Tracker rows">
            <thead>
              <tr>
                <th scope="col">Sheet</th>
                <th scope="col">Row</th>
                <th scope="col">Status</th>
                <th scope="col">Date</th>
                <th scope="col">Number</th>
                <th scope="col">Amount</th>
                <th scope="col">Paid</th>
                <th scope="col">Deposit</th>
              </tr>
            </thead>
            <tbody>
              {plan.rows.map((r) => (
                <tr key={`${r.sheet}!${r.row}`}>
                  <td>{r.sheet}</td>
                  <td>{r.row + 1}</td>
                  <td>
                    <span
                      className={`invoice-status invoice-status--${r.status}`}
                      data-status={r.status}
                    >
                      {statusLabel(r.status)}
                    </span>
                  </td>
                  <td>{r.invoice_date ?? ""}</td>
                  <td>{r.number ?? ""}</td>
                  <td>{r.amount_cents === null ? "" : <Money cents={r.amount_cents} />}</td>
                  <td>{r.paid_date ?? ""}</td>
                  <td>{r.deposit_cents === null ? "" : <Money cents={r.deposit_cents} />}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <section aria-label="Unparsed cells">
            <h3>Unparsed cells ({plan.unparsed_cells.length})</h3>
            {plan.unparsed_cells.length === 0 ? (
              <p>Every cell was parsed.</p>
            ) : (
              <table className="ui-table" aria-label="Unparsed cells list">
                <thead>
                  <tr>
                    <th scope="col">Cell</th>
                    <th scope="col">Text</th>
                    <th scope="col">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.unparsed_cells.map((c, i) => (
                    <tr key={i}>
                      <td>{cellRef(c.sheet, c.row, c.col)}</td>
                      <td>{c.text}</td>
                      <td>{c.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {plan.header_cells.length > 0 && (
              <p className="ui-field__hint">
                {plan.header_cells.length} header cells were recognised as column headings.
              </p>
            )}
          </section>

          <section aria-label="Deposit groups">
            <h3>Deposit groups ({plan.groups.length})</h3>
            {plan.groups.length === 0 && <p>No paid invoices to group.</p>}
            {plan.groups.map((group) => {
              const options = [...group.candidate_transaction_ids];
              if (
                group.proposed_transaction_id !== null &&
                !options.includes(group.proposed_transaction_id)
              ) {
                options.push(group.proposed_transaction_id);
              }
              return (
                <div key={group.id} role="group" aria-label={`Deposit group ${group.id}`}>
                  <p>
                    Paid {group.paid_date ?? "(no date)"}: {group.row_refs.length} invoice(s), sum{" "}
                    <Money cents={group.invoices_sum_cents} /> vs deposit{" "}
                    <Money cents={group.deposit_cents} />
                  </p>
                  <p className="ui-field__hint">
                    {group.row_refs.map((ref) => `${ref.sheet} row ${ref.row + 1}`).join(", ")}
                  </p>
                  {group.mismatch && (
                    <InlineAlert tone="warning">
                      Invoice total does not match the deposit amount.
                    </InlineAlert>
                  )}
                  <Field label={`Ledger deposit for ${group.id}`}>
                    <Select
                      value={links[group.id] ?? NO_LINK}
                      onChange={(e) => setLinks((cur) => ({ ...cur, [group.id]: e.target.value }))}
                    >
                      <option value={NO_LINK}>Record without linking</option>
                      {options.map((id) => {
                        const c = candidates.get(id);
                        return (
                          <option key={id} value={String(id)}>
                            {c
                              ? `${displayDate(c.date)} — ${c.payee_name ?? c.account_name} (#${id})`
                              : `Transaction #${id}`}
                            {id === group.proposed_transaction_id ? " (proposed)" : ""}
                          </option>
                        );
                      })}
                    </Select>
                  </Field>
                </div>
              );
            })}
          </section>
        </div>
      )}

      {step === "results" && result !== null && (
        <div role="status" aria-label="Import results">
          <h3>Import complete</h3>
          <ul>
            <li>Imported: {result.imported}</li>
            <li>Duplicates skipped: {result.duplicates}</li>
            <li>Payments linked: {result.payments_linked}</li>
            <li>Payments unlinked: {result.payments_unlinked}</li>
            <li>Next invoice number: {result.next_seq}</li>
          </ul>
        </div>
      )}
    </Dialog>
  );
}
