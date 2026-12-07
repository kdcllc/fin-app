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
import { readStatementFile } from "../statement-file";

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

/** Integer cents to `-$12.50` / `$1,234.56` with no float arithmetic. */
function formatDollars(cents: number): string {
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const rest = (abs % 100).toString().padStart(2, "0");
  return `${cents < 0 ? "-" : ""}$${dollars}.${rest}`;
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

function UnparsedTable({ rows }: { rows: UnparsedLine[] }) {
  return (
    <table className="statements-unparsed">
      <caption>Lines that could not be read</caption>
      <thead>
        <tr>
          <th scope="col">Location</th>
          <th scope="col">Reason</th>
          <th scope="col">Raw</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((u, i) => (
          <tr key={i}>
            <td>{u.location}</td>
            <td>{u.reason}</td>
            <td>{u.raw}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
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
  const [confirmUndo, setConfirmUndo] = useState<number | null>(null);
  const [reconcileOffer, setReconcileOffer] = useState<{ id: number; name: string } | null>(null);

  const reloadHistory = useCallback(async () => {
    try {
      setHistory(await listStatementImports(repos));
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

  return (
    <section className="statements-page">
      <h1>Statements</h1>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {status !== null && (
        <p className="statements-success" role="status">
          {status}
        </p>
      )}
      {reconcileOffer !== null && onReconcile && (
        <p>
          <button type="button" onClick={() => onReconcile(reconcileOffer.id)}>
            {`Reconcile ${reconcileOffer.name}`}
          </button>
        </p>
      )}

      <div className="statements-file">
        <button type="button" disabled={busy} onClick={() => void handleChoose()}>
          Choose statement file…
        </button>
        {fileName !== null && <span className="statements-file-name"> {fileName}</span>}
      </div>

      {format === "ofx" && parsed !== null && parsed.statements.length > 1 && (
        <label>
          Statement
          <select
            value={String(statementIndex)}
            onChange={(e) => handleStatementChange(Number(e.target.value))}
          >
            {parsed.statements.map((s, i) => (
              <option key={i} value={String(i)}>
                {statementLabel(s)}
              </option>
            ))}
          </select>
        </label>
      )}

      {format === "csv" && table !== null && (
        <div className="statements-csv">
          <table className="statements-preview" aria-label="CSV preview">
            <tbody>
              {table.rows.slice(0, 5).map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="statements-mapping">
            <label>
              Delimiter
              <select
                value={form.delimiter}
                onChange={(e) => handleDelimiterChange(e.target.value as Delimiter)}
              >
                <option value=",">Comma</option>
                <option value=";">Semicolon</option>
                <option value={"\t"}>Tab</option>
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={form.hasHeader}
                onChange={(e) => editForm({ hasHeader: e.target.checked })}
              />
              First row is a header
            </label>
            <label>
              Date column
              <select
                value={form.dateColumn}
                onChange={(e) => editForm({ dateColumn: e.target.value })}
              >
                {columnOptions()}
              </select>
            </label>
            <label>
              Date format
              <select
                value={form.dateFormat}
                onChange={(e) => editForm({ dateFormat: e.target.value })}
              >
                <option value="">Choose…</option>
                {DATE_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Description column
              <select
                value={form.descriptionColumn}
                onChange={(e) => editForm({ descriptionColumn: e.target.value })}
              >
                {columnOptions()}
              </select>
            </label>
            <label>
              Memo column
              <select
                value={form.memoColumn}
                onChange={(e) => editForm({ memoColumn: e.target.value })}
              >
                {columnOptions("(none)")}
              </select>
            </label>
            <label>
              <input
                type="radio"
                name="statements-amount-mode"
                checked={form.amountMode === "signed"}
                onChange={() => editForm({ amountMode: "signed" })}
              />
              One signed amount column
            </label>
            <label>
              <input
                type="radio"
                name="statements-amount-mode"
                checked={form.amountMode === "debit_credit"}
                onChange={() => editForm({ amountMode: "debit_credit" })}
              />
              Separate debit and credit columns
            </label>
            {form.amountMode === "signed" ? (
              <label>
                Amount column
                <select
                  value={form.signedColumn}
                  onChange={(e) => editForm({ signedColumn: e.target.value })}
                >
                  {columnOptions()}
                </select>
              </label>
            ) : (
              <>
                <label>
                  Debit column
                  <select
                    value={form.debitColumn}
                    onChange={(e) => editForm({ debitColumn: e.target.value })}
                  >
                    {columnOptions()}
                  </select>
                </label>
                <label>
                  Credit column
                  <select
                    value={form.creditColumn}
                    onChange={(e) => editForm({ creditColumn: e.target.value })}
                  >
                    {columnOptions()}
                  </select>
                </label>
              </>
            )}
            <label>
              <input
                type="checkbox"
                checked={form.invertSign}
                onChange={(e) => editForm({ invertSign: e.target.checked })}
              />
              Invert sign
            </label>
            <button type="button" onClick={handleApplyMapping}>
              Apply mapping
            </button>
          </div>
        </div>
      )}

      {format !== null && (
        <div className="statements-target">
          <label>
            Account
            <select value={accountId} onChange={(e) => void handleAccountChange(e.target.value)}>
              <option value="">Choose an account…</option>
              {targetAccounts.map((a) => (
                <option key={a.id} value={String(a.id)}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>{" "}
          <button
            type="button"
            disabled={statement === null || targetId === null || busy}
            onClick={() => void handleReview()}
          >
            Review
          </button>
        </div>
      )}

      {unparsedRows.length > 0 && <UnparsedTable rows={unparsedRows} />}

      {plan !== null && (
        <div className="statements-review">
          <p className="statements-summary">
            {`${counts.new} new, ${counts.match} matching, ${counts.already_imported} already imported, ${counts.ignored_before} skipped before, ${plan.unparsed.length} not read`}
          </p>
          <table className="statements-lines">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Check</th>
                <th scope="col">Payee</th>
                <th scope="col">Memo</th>
                <th scope="col">Amount</th>
                <th scope="col">Status</th>
                <th scope="col">Action</th>
                <th scope="col">Account</th>
              </tr>
            </thead>
            <tbody>
              {plan.lines.map((line, i) => {
                const choice = choices[line.line_key];
                const readOnly =
                  line.status === "already_imported" || line.status === "ignored_before";
                const n = i + 1;
                return (
                  <tr key={line.line_key}>
                    <td className="statements-date">{line.date}</td>
                    <td>{line.check_number ?? ""}</td>
                    <td>
                      {!readOnly && choice?.action === "import" ? (
                        <input
                          type="text"
                          aria-label={`Payee for line ${n}`}
                          value={choice.payee}
                          onChange={(e) => setChoice(line.line_key, { payee: e.target.value })}
                        />
                      ) : (
                        (line.payee ?? "")
                      )}
                    </td>
                    <td>{line.memo ?? ""}</td>
                    <td className="statements-amount">{formatDollars(line.amount_cents)}</td>
                    <td>
                      {STATUS_LABELS[line.status]}
                      {line.status === "match" && line.match !== null && (
                        <span className="statements-match">
                          {` ${line.match.date} ${line.match.payee_name ?? ""}`}
                        </span>
                      )}
                    </td>
                    <td>
                      {!readOnly && choice !== undefined && (
                        <select
                          aria-label={`Action for line ${n}`}
                          value={choice.action}
                          onChange={(e) =>
                            setChoice(line.line_key, {
                              action: e.target.value as LineChoice["action"],
                            })
                          }
                        >
                          <option value="import">Import</option>
                          {line.status === "match" && (
                            <option value="link">Link to existing</option>
                          )}
                          <option value="ignore">Skip</option>
                        </select>
                      )}
                    </td>
                    <td>
                      {!readOnly && choice?.action === "import" && (
                        <>
                          <select
                            aria-label={`Counterpart for line ${n}`}
                            value={choice.counterpart}
                            onChange={(e) =>
                              setChoice(line.line_key, { counterpart: e.target.value })
                            }
                          >
                            {openAccounts
                              .filter((a) => a.id !== plan.account_id)
                              .map((a) => (
                                <option key={a.id} value={String(a.id)}>
                                  {a.name}
                                </option>
                              ))}
                          </select>
                          {choice.counterpart === String(line.suggestion.account_id) && (
                            <span className="statements-hint">
                              {` ${HINTS[line.suggestion.source]}`}
                            </span>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <button type="button" disabled={busy} onClick={() => void handleCommit()}>
            {`Import ${importCount} lines`}
          </button>
        </div>
      )}

      <h2>Import history</h2>
      <table className="statements-history">
        <thead>
          <tr>
            <th scope="col">Imported</th>
            <th scope="col">Account</th>
            <th scope="col">File</th>
            <th scope="col">Period</th>
            <th scope="col">Created</th>
            <th scope="col">Linked</th>
            <th scope="col">Skipped</th>
            <th scope="col">Not read</th>
            <th scope="col">Status</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {history.length === 0 && (
            <tr>
              <td colSpan={10}>No statements imported yet.</td>
            </tr>
          )}
          {history.map((h) => (
            <tr key={h.id}>
              <td className="statements-date">{h.imported_at.slice(0, 10)}</td>
              <td>{h.account_name}</td>
              <td>{h.source_file}</td>
              <td className="statements-date">
                {h.period_start !== null && h.period_end !== null
                  ? `${h.period_start} – ${h.period_end}`
                  : ""}
              </td>
              <td>{h.created_count}</td>
              <td>{h.linked_count}</td>
              <td>{h.ignored_count + h.skipped_count}</td>
              <td>{h.unparsed_count}</td>
              <td className="statements-date">
                {h.undone_at !== null ? `Undone ${h.undone_at.slice(0, 10)}` : ""}
              </td>
              <td>
                {h.undoable && confirmUndo !== h.id && (
                  <button type="button" onClick={() => setConfirmUndo(h.id)}>
                    Undo
                  </button>
                )}
                {h.undoable && confirmUndo === h.id && (
                  <span className="statements-confirm" role="group" aria-label="Confirm undo">
                    {`Undo this import? ${h.created_count} created transaction(s) will be deleted and ${h.linked_count} linked transaction(s) restored.`}{" "}
                    <button type="button" onClick={() => void handleUndo(h.id)}>
                      Undo import
                    </button>{" "}
                    <button type="button" onClick={() => setConfirmUndo(null)}>
                      Cancel
                    </button>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
