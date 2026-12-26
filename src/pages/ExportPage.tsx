import { useCallback, useEffect, useMemo, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  Button,
  Card,
  Checkbox,
  DateInput,
  Field,
  InlineAlert,
  PageHeader,
  Select,
} from "../components";
import { GENERIC_ERROR_TEXT, validationMessage } from "../components/error-text";
import {
  listExportPickerAccounts,
  localToday,
  HOLDING_ACCOUNT_SKIP_REASON,
  type ExportFormat,
  type ExportRequest,
  type ExportSkip,
  type Repositories,
} from "../core";
import { writeExportFile } from "../export-file";
import { HelpLink } from "../help";
import { BUILT_IN_MODULES } from "../modules/built-in";
import { exporters, installedOnly } from "../modules/registry";
import { useInstalledModules } from "../modules/use-installed-modules";
import { TxfExportDialog } from "./accounts/TxfExportDialog";
import {
  collectSkips,
  runExport,
  type ExportKind,
  type ExportRunResult,
} from "./export/export-run";

export interface ExportPageProps {
  repos: Repositories;
  /** Returns the chosen path or null when cancelled; defaults to the native save dialog. */
  pickSavePath?: (defaultName: string, kind: ExportKind) => Promise<string | null>;
  /** Writes the export; defaults to the Rust `write_export_file` command. */
  writeFile?: (path: string, contents: string, format: ExportFormat) => Promise<void>;
}

const KIND_LABEL: Record<ExportKind, string> = {
  qif: "GnuCash QIF",
  iif: "QuickBooks IIF",
  csv: "QuickBooks Online CSV",
};

async function defaultPickSavePath(defaultName: string, kind: ExportKind): Promise<string | null> {
  return (await save({
    title: `Export ${KIND_LABEL[kind]}`,
    defaultPath: defaultName,
    filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
  })) as string | null;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function lastFullYear(): { from: string; to: string } {
  const y = Number(localToday().slice(0, 4)) - 1;
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

interface PickerAccount {
  id: number;
  name: string;
  kind: string;
}

interface Outcome {
  kind: ExportKind;
  result: ExportRunResult;
}

function skipLine(s: ExportSkip): string {
  const n = s.count ?? 0;
  const count = n === 1 ? "1 transaction left out" : `${n} transactions left out`;
  return `${s.name}: ${s.reason} (${count})`;
}

/** Data > Export: write the book as GnuCash QIF, QuickBooks IIF or CSV, or open the TurboTax TXF export. */
export function ExportPage({
  repos,
  pickSavePath = defaultPickSavePath,
  writeFile = writeExportFile,
}: ExportPageProps) {
  const { installedIds, loaded } = useInstalledModules(repos);
  const hooks = useMemo(
    () => exporters(installedOnly(BUILT_IN_MODULES, installedIds)),
    [installedIds],
  );
  const [range] = useState(lastFullYear);
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);
  const [accounts, setAccounts] = useState<PickerAccount[] | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<number>>(new Set());
  const [skippedAccounts, setSkippedAccounts] = useState<{ id: number; reason: string }[]>([]);
  const [skippedNames, setSkippedNames] = useState<Map<number, string>>(new Map());
  const [csvAccount, setCsvAccount] = useState<number | null>(null);
  const [busy, setBusy] = useState<ExportKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [txfOpen, setTxfOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await listExportPickerAccounts(repos);
        if (cancelled) return;
        setAccounts(list);
        setChosen(new Set(list.map((a) => a.id)));
        setCsvAccount(list.find((a) => a.kind === "bank" || a.kind === "credit_card")?.id ?? null);
      } catch {
        if (!cancelled) {
          setAccounts([]);
          setError(GENERIC_ERROR_TEXT);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  // The accounts the export leaves out, named: the installed modules' skips plus holding accounts.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [skips, rows] = await Promise.all([
          collectSkips(repos, hooks),
          repos.exportData.listAccounts(),
        ]);
        if (cancelled) return;
        const reasons = new Map(skips.map((s) => [s.id, s.reason]));
        for (const a of rows) if (a.holding) reasons.set(a.id, HOLDING_ACCOUNT_SKIP_REASON);
        setSkippedAccounts([...reasons].map(([id, reason]) => ({ id, reason })));
        setSkippedNames(new Map(rows.map((a) => [a.id, a.name])));
      } catch {
        if (!cancelled) setSkippedAccounts([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, hooks]);

  // Accounts that are always left out are not offered; they are listed under "Always left out".
  const offered = useMemo(() => {
    if (accounts === null) return null;
    const skipIds = new Set(skippedAccounts.map((s) => s.id));
    return accounts.filter((a) => !skipIds.has(a.id));
  }, [accounts, skippedAccounts]);
  const chosenOffered = useMemo(
    () => new Set((offered ?? []).filter((a) => chosen.has(a.id)).map((a) => a.id)),
    [offered, chosen],
  );
  const csvAccounts = useMemo(
    () => (offered ?? []).filter((a) => a.kind === "bank" || a.kind === "credit_card"),
    [offered],
  );
  const csvChoice = csvAccounts.some((a) => a.id === csvAccount)
    ? csvAccount
    : (csvAccounts[0]?.id ?? null);
  const rangeValid = from !== "" && to !== "" && from <= to;
  const allChosen = offered !== null && chosenOffered.size === offered.length;

  const request = useCallback(
    (ids?: number[]): ExportRequest => ({
      from,
      to,
      accountIds: ids ?? (allChosen ? "all" : [...chosenOffered]),
    }),
    [from, to, allChosen, chosenOffered],
  );

  function toggle(id: number) {
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function run(kind: ExportKind) {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    setOutcome(null);
    try {
      const result = await runExport({
        repos,
        kind,
        request: kind === "csv" && csvChoice !== null ? request([csvChoice]) : request(),
        hooks,
        csvAccountId: csvChoice ?? undefined,
        pickSavePath,
        writeFile,
      });
      if (result.status !== "cancelled") setOutcome({ kind, result });
    } catch (e) {
      setError(validationMessage(e) ?? GENERIC_ERROR_TEXT);
    } finally {
      setBusy(null);
    }
  }

  const noAccounts = offered !== null && offered.length === 0;
  const canRun =
    loaded &&
    rangeValid &&
    busy === null &&
    offered !== null &&
    (allChosen || chosenOffered.size > 0);

  return (
    <section className="page export-page">
      <PageHeader
        title="Export"
        subtitle="Write your book to a file for GnuCash, QuickBooks or TurboTax. Exporting only reads your book, so it works on a read-only book too."
        actions={<HelpLink topic="export" />}
      />

      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}

      <Card title="What to export">
        <div className="export-page__range">
          <Field label="From">
            <DateInput value={from} onChange={setFrom} />
          </Field>
          <Field label="To">
            <DateInput value={to} onChange={setTo} />
          </Field>
        </div>
        {!rangeValid && (
          <InlineAlert tone="warning">
            Choose a start date that is not after the end date.
          </InlineAlert>
        )}
        <fieldset className="export-page__accounts">
          <legend>Accounts</legend>
          {noAccounts ? (
            <p className="export-page__hint">There are no bank, card or loan accounts yet.</p>
          ) : (
            <>
              <div className="export-page__account-actions">
                <Button
                  size="sm"
                  onClick={() => setChosen(new Set((offered ?? []).map((a) => a.id)))}
                >
                  Select all
                </Button>
                <Button size="sm" onClick={() => setChosen(new Set())}>
                  Select none
                </Button>
              </div>
              <ul className="export-page__account-list">
                {(offered ?? []).map((a) => (
                  <li key={a.id}>
                    <Checkbox
                      label={a.name}
                      checked={chosen.has(a.id)}
                      onChange={() => toggle(a.id)}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </fieldset>
        {skippedAccounts.length > 0 && (
          <div className="export-page__skipped" data-testid="export-skipped-accounts">
            <h3>Always left out</h3>
            <ul>
              {skippedAccounts.map((s) => (
                <li key={s.id}>
                  {skippedNames.get(s.id) ?? `Account ${s.id}`}: {s.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <Card title="GnuCash">
        <p className="export-page__hint">
          In GnuCash, open File, Import, then Import QIF and choose the file.
        </p>
        <Button
          variant="primary"
          disabled={!canRun}
          loading={busy === "qif"}
          onClick={() => run("qif")}
        >
          Export QIF…
        </Button>
        <Result outcome={outcome} kind="qif" />
      </Card>

      <Card title="QuickBooks">
        <p className="export-page__hint">
          QuickBooks Desktop: File, Utilities, Import, IIF Files. QuickBooks Online: Transactions,
          then Bank transactions, then Upload from file.
        </p>
        <div className="export-page__buttons">
          <Button
            variant="primary"
            disabled={!canRun}
            loading={busy === "iif"}
            onClick={() => run("iif")}
          >
            Export IIF for QuickBooks Desktop…
          </Button>
        </div>
        <Result outcome={outcome} kind="iif" />
        <div className="export-page__csv">
          <Field label="Account for the Online CSV (one bank or card account)">
            <Select
              value={csvChoice ?? ""}
              disabled={csvAccounts.length === 0 || busy !== null}
              onChange={(e) => setCsvAccount(Number(e.target.value))}
            >
              {csvAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <Button
            variant="primary"
            disabled={!canRun || csvChoice === null}
            loading={busy === "csv"}
            onClick={() => run("csv")}
          >
            Export CSV for QuickBooks Online…
          </Button>
        </div>
        <Result outcome={outcome} kind="csv" />
      </Card>

      <Card title="TurboTax">
        <p className="export-page__hint">Tax lines for a tax year, as a TXF file.</p>
        <Button onClick={() => setTxfOpen(true)}>Export TXF…</Button>
      </Card>

      {txfOpen && <TxfExportDialog repos={repos} onClose={() => setTxfOpen(false)} />}
    </section>
  );
}

function Result({ outcome, kind }: { outcome: Outcome | null; kind: ExportKind }) {
  if (outcome === null || outcome.kind !== kind) return null;
  const { result } = outcome;
  if (result.status === "empty") {
    return (
      <InlineAlert tone="info">
        Nothing to export for these dates and accounts. No file was written.
      </InlineAlert>
    );
  }
  if (result.status !== "saved") return null;
  const n = result.transactions;
  return (
    <div className="export-page__result" role="status">
      <InlineAlert tone="success">
        Saved {fileName(result.path)}: {n === 1 ? "1 transaction" : `${n} transactions`}.
      </InlineAlert>
      {result.notes.map((note) => (
        <InlineAlert key={note} tone="info">
          {note}
        </InlineAlert>
      ))}
      {kind === "csv" && (
        <InlineAlert tone="info">
          Card charges are negative. If QuickBooks Online shows them the wrong way round, change the
          sign option when you upload.
        </InlineAlert>
      )}
      {result.skipped.length > 0 && (
        <div className="export-page__skipped">
          <h3>Left out</h3>
          <ul>
            {result.skipped.map((s) => (
              <li key={`${s.kind}-${s.id}`}>{skipLine(s)}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
