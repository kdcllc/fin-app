/**
 * Statements page: choose an OFX / QFX / CSV bank statement, map CSV columns, confirm the
 * target account, review every line, commit, and browse import history with undo.
 * Data access goes through `repos` and the core public entry only; money is integer cents.
 */
import { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  applyCsvMapping,
  commitStatementImport,
  decodeStatementBytes,
  listStatementImports,
  parseCsvTable,
  parseStatementFile,
  planStatementImport,
  suggestAccountForStatement,
  suggestCsvProfile,
  undoStatementImport,
  type AccountStatement,
  type CsvDateFormat,
  type CsvMapping,
  type CsvTable,
  type LedgerAccount,
  type LineDecision,
  type ParsedStatementFile,
  type PlanLineStatus,
  type Repositories,
  type StatementImportPlan,
  type StatementImportSummary,
  type UnparsedLine,
} from "../core";
import {
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  TextInput,
  type DataTableColumn,
} from "../components";
import { readStatementFile } from "../statement-file";
import { WizardSteps } from "./statements/WizardSteps";

export interface StatementsPageProps {
  repos: Repositories;
  onBusyChange?: (busy: boolean) => void;
  /** Offers a Reconcile shortcut after importing a statement that carries a balance. */
  onReconcile?: (accountId: number) => void;
  pickStatementPath?: () => Promise<string | null>;
  readFile?: (path: string) => Promise<Uint8Array>;
}

type Delimiter = "," | ";" | "\t";

interface CsvForm {
  delimiter: Delimiter;
  hasHeader: boolean;
  dateColumn: string;
  dateFormat: string;
  descriptionColumn: string;
  memoColumn: string;
  amountMode: "signed" | "debit_credit";
  signedColumn: string;
  debitColumn: string;
  creditColumn: string;
  invertSign: boolean;
}

interface LineChoice {
  action: "import" | "link" | "ignore";
  counterpart: string;
  payee: string;
}

const DATE_FORMATS: CsvDateFormat[] = [
  "YYYY-MM-DD",
  "MM/DD/YYYY",
  "DD/MM/YYYY",
  "M/D/YY",
  "D/M/YY",
];

const STATUS_LABELS: Record<PlanLineStatus, string> = {
  new: "New",
  match: "Matches existing",
  already_imported: "Already imported",
  ignored_before: "Skipped before",
};

const HINTS = {
  payee_default: "(payee default)",
  payee_history: "(last used)",
  uncategorized: "(uncategorized)",
} as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function emptyForm(delimiter: Delimiter): CsvForm {
  return {
    delimiter,
    hasHeader: true,
    dateColumn: "",
    dateFormat: "",
    descriptionColumn: "",
    memoColumn: "",
    amountMode: "signed",
    signedColumn: "",
    debitColumn: "",
    creditColumn: "",
    invertSign: false,
  };
}

function formFromMapping(m: CsvMapping): CsvForm {
  return {
    delimiter: m.delimiter,
    hasHeader: m.has_header,
    dateColumn: String(m.date_column),
    dateFormat: m.date_format,
    descriptionColumn: String(m.description_column),
    memoColumn: m.memo_column === null ? "" : String(m.memo_column),
    amountMode: m.amount.kind,
    signedColumn: m.amount.kind === "signed" ? String(m.amount.column) : "",
    debitColumn: m.amount.kind === "debit_credit" ? String(m.amount.debit_column) : "",
    creditColumn: m.amount.kind === "debit_credit" ? String(m.amount.credit_column) : "",
    invertSign: m.invert_sign,
  };
}

function mappingFromForm(f: CsvForm): CsvMapping | null {
  if (f.dateColumn === "" || f.dateFormat === "" || f.descriptionColumn === "") return null;
  let amount: CsvMapping["amount"];
  if (f.amountMode === "signed") {
    if (f.signedColumn === "") return null;
    amount = { kind: "signed", column: Number(f.signedColumn) };
  } else {
    if (f.debitColumn === "" || f.creditColumn === "") return null;
    amount = {
      kind: "debit_credit",
      debit_column: Number(f.debitColumn),
      credit_column: Number(f.creditColumn),
    };
  }
  return {
    delimiter: f.delimiter,
    has_header: f.hasHeader,
    date_column: Number(f.dateColumn),
    date_format: f.dateFormat as CsvDateFormat,
    description_column: Number(f.descriptionColumn),
    memo_column: f.memoColumn === "" ? null : Number(f.memoColumn),
    amount,
    invert_sign: f.invertSign,
  };
}

function statementLabel(s: AccountStatement): string {
  const key = s.key;
  const tail = key === null ? "" : key.acct_id.slice(-4);
  return `${key?.acct_type ?? "STATEMENT"} …${tail} (${s.lines.length} lines)`;
}

type UnparsedRow = UnparsedLine & { id: string };
type PlannedLine = StatementImportPlan["lines"][number];

type StatementsPhase = "choose" | "account" | "review" | "result";

function lineNumber(plan: StatementImportPlan, line: PlannedLine): number {
  return plan.lines.indexOf(line) + 1;
}

export function StatementsPage({
  repos,
  onBusyChange,
  onReconcile,
  pickStatementPath,
  readFile,
}: StatementsPageProps) {
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [fileName, setFileName] = useState<string | null>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [contentHash, setContentHash] = useState("");
  const [format, setFormat] = useState<"ofx" | "csv" | null>(null);
  const [parsed, setParsed] = useState<ParsedStatementFile | null>(null);
  const [statementIndex, setStatementIndex] = useState(0);
  const [table, setTable] = useState<CsvTable | null>(null);
  const [form, setForm] = useState<CsvForm>(emptyForm(","));
  const [applied, setApplied] = useState<{ file: ParsedStatementFile; mapping: CsvMapping } | null>(
    null,
  );
  const [accountId, setAccountId] = useState("");
  const [plan, setPlan] = useState<StatementImportPlan | null>(null);
  const [choices, setChoices] = useState<Record<string, LineChoice>>({});
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<StatementImportSummary[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [committed, setCommitted] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState<number | null>(null);
  const [reconcileOffer, setReconcileOffer] = useState<{ id: number; name: string } | null>(null);

  const reloadHistory = useCallback(async () => {
    try {
      setHistory(await listStatementImports(repos));
      setHistoryLoaded(true);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [repos]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [all, hist] = await Promise.all([
          repos.ledger.listAccounts(),
          listStatementImports(repos),
        ]);
        if (cancelled) return;
        setAccounts(all);
        setHistory(hist);
        setHistoryLoaded(true);
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const openAccounts = accounts.filter((a) => !a.placeholder && !a.archived);
  const targetAccounts = openAccounts.filter((a) => a.type === "ASSET" || a.type === "LIABILITY");
  const targetId = accountId === "" ? null : Number(accountId);

  const statement: AccountStatement | null =
    format === "ofx"
      ? (parsed?.statements[statementIndex] ?? null)
      : format === "csv"
        ? (applied?.file.statements[0] ?? null)
        : null;

  function clearReview() {
    setPlan(null);
    setChoices({});
  }

  async function handleChoose() {
    try {
      const path = await (pickStatementPath
        ? pickStatementPath()
        : open({
            multiple: false,
            directory: false,
            title: "Choose a bank statement",
            filters: [{ name: "Bank statement", extensions: ["ofx", "qfx", "csv"] }],
          }));
      if (path === null || path === undefined) return;
      setError(null);
      setStatus(null);
      setReconcileOffer(null);
      setCommitted(false);
      const name = basename(path);
      const data = await (readFile ?? readStatementFile)(path);
      const result = await parseStatementFile(name, data);
      clearReview();
      setApplied(null);
      setFileName(name);
      setBytes(data);
      setContentHash(result.content_hash);
      setStatementIndex(0);
      if (result.kind === "ofx") {
        setFormat("ofx");
        setParsed(result.parsed);
        setTable(null);
        const first = result.parsed.statements[0];
        if (first === undefined) {
          setAccountId("");
          setError("This file contains no statements.");
          return;
        }
        const suggested = await suggestAccountForStatement(repos, first);
        setAccountId(suggested === null ? "" : String(suggested));
      } else {
        setFormat("csv");
        setParsed(null);
        let next = result.table;
        let nextForm = emptyForm(result.table.delimiter);
        let nextAccount = "";
        const profile = await suggestCsvProfile(repos, result.table);
        if (profile !== null) {
          nextForm = formFromMapping(profile.mapping);
          nextAccount = String(profile.account_id);
          if (profile.mapping.delimiter !== next.delimiter) {
            next = parseCsvTable(decodeStatementBytes(data), profile.mapping.delimiter);
          }
        }
        setTable(next);
        setForm(nextForm);
        setAccountId(nextAccount);
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function handleStatementChange(index: number) {
    setStatementIndex(index);
    clearReview();
    const s = parsed?.statements[index];
    if (s === undefined) return;
    void suggestAccountForStatement(repos, s)
      .then((id) => setAccountId(id === null ? "" : String(id)))
      .catch((e: unknown) => setError(errorMessage(e)));
  }

  async function handleAccountChange(value: string) {
    setAccountId(value);
    clearReview();
    if (format !== "csv" || value === "" || bytes === null || table === null) return;
    try {
      const saved = await repos.statements.getCsvProfile(Number(value));
      if (saved === null) return;
      if (saved.mapping.delimiter !== table.delimiter) {
        setTable(parseCsvTable(decodeStatementBytes(bytes), saved.mapping.delimiter));
      }
      setForm(formFromMapping(saved.mapping));
      setApplied(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function editForm(patch: Partial<CsvForm>) {
    setForm((f) => ({ ...f, ...patch }));
    setApplied(null);
    clearReview();
  }

  function handleDelimiterChange(delimiter: Delimiter) {
    editForm({ delimiter });
    if (bytes !== null && table !== null && delimiter !== table.delimiter) {
      try {
        setTable(parseCsvTable(decodeStatementBytes(bytes), delimiter));
      } catch (e) {
        setError(errorMessage(e));
      }
    }
  }

  function handleApplyMapping() {
    setError(null);
    const mapping = mappingFromForm(form);
    if (mapping === null || table === null) {
      setError("Choose the date, date format, description and amount columns.");
      return;
    }
    try {
      setApplied({ file: applyCsvMapping(table, mapping), mapping });
      clearReview();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function handleReview() {
    if (statement === null || targetId === null || fileName === null) return;
    setError(null);
    setStatus(null);
    setReconcileOffer(null);
    try {
      const next = await planStatementImport(repos, {
        account_id: targetId,
        format: format ?? "ofx",
        source_file: fileName,
        content_hash: contentHash,
        statement,
        csv_profile:
          format === "csv" && applied !== null && table !== null
            ? {
                header_signature: applied.mapping.has_header ? table.header_signature : "",
                mapping: applied.mapping,
              }
            : null,
      });
      const initial: Record<string, LineChoice> = {};
      for (const line of next.lines) {
        initial[line.line_key] = {
          action: line.status === "match" ? "link" : "import",
          counterpart: String(line.suggestion.account_id),
          payee: line.payee ?? "",
        };
      }
      setChoices(initial);
      setPlan(next);
    } catch (e) {
      clearReview();
      setError(errorMessage(e));
    }
  }

  function setChoice(key: string, patch: Partial<LineChoice>) {
    setChoices((c) => ({ ...c, [key]: { ...c[key], ...patch } }));
  }

  const reviewable = plan?.lines.filter((l) => l.status === "new" || l.status === "match") ?? [];
  const importCount = reviewable.filter((l) => choices[l.line_key]?.action !== "ignore").length;

  async function handleCommit() {
    if (plan === null) return;
    const lines: Record<string, LineDecision> = {};
    for (const line of reviewable) {
      const c = choices[line.line_key];
      if (c === undefined) continue;
      if (c.action === "ignore") lines[line.line_key] = { action: "ignore" };
      else if (c.action === "link") lines[line.line_key] = { action: "link" };
      else {
        lines[line.line_key] = {
          action: "import",
          counterpart_account_id: Number(c.counterpart),
          payee_name: c.payee.trim() === "" ? null : c.payee,
        };
      }
    }
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    setStatus(null);
    try {
      const result = await commitStatementImport(repos, plan, { lines });
      setStatus(
        `Imported ${result.created_count}, linked ${result.linked_count}, skipped ${
          result.ignored_count + result.skipped_count
        }, not read ${result.unparsed_count}.`,
      );
      if (plan.ledger_balance !== null && onReconcile) {
        const name = accounts.find((a) => a.id === plan.account_id)?.name ?? "account";
        setReconcileOffer({ id: plan.account_id, name });
      }
      clearReview();
      setCommitted(true);
      await reloadHistory();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  async function handleUndo(id: number) {
    setConfirmUndo(null);
    setError(null);
    setStatus(null);
    try {
      await undoStatementImport(repos, id);
      setStatus("Import undone.");
      await reloadHistory();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const columnCount = table === null ? 0 : Math.max(0, ...table.rows.map((r) => r.length));
  const columnLabel = (i: number): string =>
    form.hasHeader && table !== null && (table.rows[0]?.[i] ?? "").trim() !== ""
      ? table.rows[0][i]
      : `Column ${i + 1}`;
  const columnOptions = (optionalLabel?: string) => (
    <>
      <option value="">{optionalLabel ?? "Choose…"}</option>
      {Array.from({ length: columnCount }, (_, i) => (
        <option key={i} value={String(i)}>
          {columnLabel(i)}
        </option>
      ))}
    </>
  );

  const unparsedRows: UnparsedLine[] =
    plan !== null
      ? [...(parsed?.file_unparsed ?? []), ...plan.unparsed]
      : [...(parsed?.file_unparsed ?? []), ...(statement?.unparsed ?? [])];

  const counts = { new: 0, match: 0, already_imported: 0, ignored_before: 0 };
  for (const l of plan?.lines ?? []) counts[l.status] += 1;

  const phase: StatementsPhase =
    plan !== null ? "review" : committed ? "result" : format !== null ? "account" : "choose";

  const unparsedTableRows: UnparsedRow[] = unparsedRows.map((u, i) => ({ ...u, id: String(i) }));

  const previewColumns: Array<DataTableColumn<string[]>> = Array.from(
    { length: columnCount },
    (_, c) => ({
      id: String(c),
      header: `Column ${c + 1}`,
      cell: (row: string[]) => row[c] ?? "",
    }),
  );
  const previewRows = table?.rows.slice(0, 5) ?? [];

  const unparsedColumns: Array<DataTableColumn<UnparsedRow>> = [
    { id: "location", header: "Location", cell: (u) => u.location, width: "md" },
    {
      id: "reason",
      header: "Reason",
      width: "lg",
      cell: (u) => (
        <>
          <span className="statements-flag">Not read</span> {u.reason}
        </>
      ),
    },
    { id: "raw", header: "Raw", cell: (u) => u.raw, width: "lg" },
  ];

  const lineColumns: Array<DataTableColumn<PlannedLine>> = plan
    ? [
        { id: "date", header: "Date", width: "sm", cell: (line) => line.date },
        { id: "check", header: "Check", width: "xs", cell: (line) => line.check_number ?? "" },
        {
          id: "payee",
          header: "Payee",
          width: "lg",
          cell: (line) => {
            const choice = choices[line.line_key];
            const readOnly = line.status === "already_imported" || line.status === "ignored_before";
            if (!readOnly && choice?.action === "import") {
              return (
                <TextInput
                  aria-label={`Payee for line ${lineNumber(plan, line)}`}
                  value={choice.payee}
                  onChange={(e) => setChoice(line.line_key, { payee: e.target.value })}
                />
              );
            }
            return line.payee ?? "";
          },
        },
        { id: "memo", header: "Memo", width: "md", cell: (line) => line.memo ?? "" },
        {
          id: "amount",
          header: "Amount",
          width: "sm",
          align: "end",
          cell: (line) => <Money cents={line.amount_cents} />,
        },
        {
          id: "status",
          header: "Status",
          width: "md",
          cell: (line) => (
            <>
              {STATUS_LABELS[line.status]}
              {line.status === "match" && line.match !== null && (
                <span className="statements-match">
                  {` ${line.match.date} ${line.match.payee_name ?? ""}`}
                </span>
              )}
            </>
          ),
        },
        {
          id: "action",
          header: "Action",
          width: "md",
          cell: (line) => {
            const choice = choices[line.line_key];
            const readOnly = line.status === "already_imported" || line.status === "ignored_before";
            if (readOnly || choice === undefined) return null;
            return (
              <Select
                aria-label={`Action for line ${lineNumber(plan, line)}`}
                value={choice.action}
                onChange={(e) =>
                  setChoice(line.line_key, { action: e.target.value as LineChoice["action"] })
                }
              >
                <option value="import">Import</option>
                {line.status === "match" && <option value="link">Link to existing</option>}
                <option value="ignore">Skip</option>
              </Select>
            );
          },
        },
        {
          id: "account",
          header: "Account",
          width: "lg",
          cell: (line) => {
            const choice = choices[line.line_key];
            const readOnly = line.status === "already_imported" || line.status === "ignored_before";
            if (readOnly || choice?.action !== "import") return null;
            return (
              <>
                <Select
                  aria-label={`Counterpart for line ${lineNumber(plan, line)}`}
                  value={choice.counterpart}
                  onChange={(e) => setChoice(line.line_key, { counterpart: e.target.value })}
                >
                  {openAccounts
                    .filter((a) => a.id !== plan.account_id)
                    .map((a) => (
                      <option key={a.id} value={String(a.id)}>
                        {a.name}
                      </option>
                    ))}
                </Select>
                {choice.counterpart === String(line.suggestion.account_id) && (
                  <span className="statements-hint">{` ${HINTS[line.suggestion.source]}`}</span>
                )}
              </>
            );
          },
        },
      ]
    : [];

  const historyColumns: Array<DataTableColumn<StatementImportSummary>> = [
    { id: "imported", header: "Imported", width: "sm", cell: (h) => h.imported_at.slice(0, 10) },
    { id: "account", header: "Account", width: "md", cell: (h) => h.account_name },
    { id: "file", header: "File", width: "lg", cell: (h) => h.source_file },
    {
      id: "period",
      header: "Period",
      width: "md",
      cell: (h) =>
        h.period_start !== null && h.period_end !== null
          ? `${h.period_start} – ${h.period_end}`
          : "",
    },
    { id: "created", header: "Created", width: "xs", align: "end", cell: (h) => h.created_count },
    { id: "linked", header: "Linked", width: "xs", align: "end", cell: (h) => h.linked_count },
    {
      id: "skipped",
      header: "Skipped",
      width: "xs",
      align: "end",
      cell: (h) => h.ignored_count + h.skipped_count,
    },
    {
      id: "unparsed",
      header: "Not read",
      width: "xs",
      align: "end",
      cell: (h) => h.unparsed_count,
    },
    {
      id: "status",
      header: "Status",
      width: "md",
      cell: (h) => (h.undone_at !== null ? `Undone ${h.undone_at.slice(0, 10)}` : ""),
    },
    {
      id: "actions",
      header: "Actions",
      width: "sm",
      cell: (h) =>
        h.undoable ? (
          <Button size="sm" onClick={() => setConfirmUndo(h.id)}>
            Undo
          </Button>
        ) : null,
    },
  ];

  const undoTarget = history.find((h) => h.id === confirmUndo) ?? null;

  return (
    <section className="page statements-page">
      <PageHeader
        title="Statements"
        subtitle="Choose a bank statement, pick the account, review every line, then import."
      />

      <WizardSteps
        current={phase}
        steps={[
          { id: "choose", label: "Choose file" },
          { id: "account", label: "Account" },
          { id: "review", label: "Review and match" },
          { id: "result", label: "Result" },
        ]}
      />

      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      {reconcileOffer !== null && onReconcile && (
        <div>
          <Button variant="primary" onClick={() => onReconcile(reconcileOffer.id)}>
            {`Reconcile ${reconcileOffer.name}`}
          </Button>
        </div>
      )}

      <Card title="Statement file">
        <div className="statements-file">
          <Button variant="primary" disabled={busy} onClick={() => void handleChoose()}>
            Choose statement file…
          </Button>
          {fileName !== null && <span className="statements-file-name"> {fileName}</span>}
          {busy && <Spinner label="Importing statement" />}
        </div>
        {format === "ofx" && parsed !== null && parsed.statements.length > 1 && (
          <Field label="Statement" className="statements-field">
            {(props) => (
              <Select
                {...props}
                value={String(statementIndex)}
                onChange={(e) => handleStatementChange(Number(e.target.value))}
              >
                {parsed.statements.map((s, i) => (
                  <option key={i} value={String(i)}>
                    {statementLabel(s)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
      </Card>

      {format === "csv" && table !== null && (
        <Card title="Map CSV columns" className="statements-csv">
          <DataTable
            aria-label="CSV preview"
            className="statements-preview"
            columns={previewColumns}
            rows={previewRows}
            getRowId={(row) => String(previewRows.indexOf(row))}
          />
          <div className="statements-mapping">
            <Field label="Delimiter">
              {(props) => (
                <Select
                  {...props}
                  value={form.delimiter}
                  onChange={(e) => handleDelimiterChange(e.target.value as Delimiter)}
                >
                  <option value=",">Comma</option>
                  <option value=";">Semicolon</option>
                  <option value={"\t"}>Tab</option>
                </Select>
              )}
            </Field>
            <Checkbox
              label="First row is a header"
              checked={form.hasHeader}
              onChange={(e) => editForm({ hasHeader: e.target.checked })}
            />
            <Field label="Date column">
              {(props) => (
                <Select
                  {...props}
                  value={form.dateColumn}
                  onChange={(e) => editForm({ dateColumn: e.target.value })}
                >
                  {columnOptions()}
                </Select>
              )}
            </Field>
            <Field label="Date format">
              {(props) => (
                <Select
                  {...props}
                  value={form.dateFormat}
                  onChange={(e) => editForm({ dateFormat: e.target.value })}
                >
                  <option value="">Choose…</option>
                  {DATE_FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Description column">
              {(props) => (
                <Select
                  {...props}
                  value={form.descriptionColumn}
                  onChange={(e) => editForm({ descriptionColumn: e.target.value })}
                >
                  {columnOptions()}
                </Select>
              )}
            </Field>
            <Field label="Memo column">
              {(props) => (
                <Select
                  {...props}
                  value={form.memoColumn}
                  onChange={(e) => editForm({ memoColumn: e.target.value })}
                >
                  {columnOptions("(none)")}
                </Select>
              )}
            </Field>
            <label className="statements-radio">
              <input
                type="radio"
                name="statements-amount-mode"
                checked={form.amountMode === "signed"}
                onChange={() => editForm({ amountMode: "signed" })}
              />
              One signed amount column
            </label>
            <label className="statements-radio">
              <input
                type="radio"
                name="statements-amount-mode"
                checked={form.amountMode === "debit_credit"}
                onChange={() => editForm({ amountMode: "debit_credit" })}
              />
              Separate debit and credit columns
            </label>
            {form.amountMode === "signed" ? (
              <Field label="Amount column">
                {(props) => (
                  <Select
                    {...props}
                    value={form.signedColumn}
                    onChange={(e) => editForm({ signedColumn: e.target.value })}
                  >
                    {columnOptions()}
                  </Select>
                )}
              </Field>
            ) : (
              <>
                <Field label="Debit column">
                  {(props) => (
                    <Select
                      {...props}
                      value={form.debitColumn}
                      onChange={(e) => editForm({ debitColumn: e.target.value })}
                    >
                      {columnOptions()}
                    </Select>
                  )}
                </Field>
                <Field label="Credit column">
                  {(props) => (
                    <Select
                      {...props}
                      value={form.creditColumn}
                      onChange={(e) => editForm({ creditColumn: e.target.value })}
                    >
                      {columnOptions()}
                    </Select>
                  )}
                </Field>
              </>
            )}
            <Checkbox
              label="Invert sign"
              checked={form.invertSign}
              onChange={(e) => editForm({ invertSign: e.target.checked })}
            />
            <Button onClick={handleApplyMapping}>Apply mapping</Button>
          </div>
        </Card>
      )}

      {format !== null && (
        <Card title="Target account">
          <div className="statements-target">
            <Field label="Account">
              {(props) => (
                <Select
                  {...props}
                  value={accountId}
                  onChange={(e) => void handleAccountChange(e.target.value)}
                >
                  <option value="">Choose an account…</option>
                  {targetAccounts.map((a) => (
                    <option key={a.id} value={String(a.id)}>
                      {a.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Button
              variant="primary"
              disabled={statement === null || targetId === null || busy}
              onClick={() => void handleReview()}
            >
              Review
            </Button>
          </div>
        </Card>
      )}

      {unparsedTableRows.length > 0 && (
        <Card title="Lines that could not be read" className="statements-unparsed">
          <DataTable
            aria-label="Lines that could not be read"
            columns={unparsedColumns}
            rows={unparsedTableRows}
            getRowId={(u) => u.id}
          />
        </Card>
      )}

      {plan !== null && (
        <Card title="Review lines" className="statements-review">
          <p className="statements-summary">
            {`${counts.new} new, ${counts.match} matching, ${counts.already_imported} already imported, ${counts.ignored_before} skipped before, ${plan.unparsed.length} not read`}
          </p>
          <DataTable
            aria-label="Statement lines"
            className="statements-lines"
            columns={lineColumns}
            rows={plan.lines}
            getRowId={(line) => line.line_key}
            zebra
          />
          <div className="statements-commit">
            <Button variant="primary" disabled={busy} onClick={() => void handleCommit()}>
              {`Import ${importCount} lines`}
            </Button>
          </div>
        </Card>
      )}

      <Card title="Import history">
        {!historyLoaded && error === null ? (
          <Spinner label="Loading import history" />
        ) : (
          <DataTable
            aria-label="Import history"
            className="statements-history"
            columns={historyColumns}
            rows={history}
            getRowId={(h) => String(h.id)}
            emptyState={
              error === null && historyLoaded ? (
                <EmptyState
                  title="No statements imported yet."
                  description="Choose a statement file above to import your first one."
                />
              ) : undefined
            }
          />
        )}
      </Card>

      <ConfirmDialog
        open={undoTarget !== null}
        title="Undo import?"
        tone="danger"
        message={
          undoTarget === null
            ? ""
            : `Undo this import? ${undoTarget.created_count} created transaction(s) will be deleted and ${undoTarget.linked_count} linked transaction(s) restored.`
        }
        confirmLabel="Undo import"
        onConfirm={() => void handleUndo(undoTarget?.id ?? 0)}
        onCancel={() => setConfirmUndo(null)}
      />
    </section>
  );
}
