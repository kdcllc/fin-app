import { save } from "@tauri-apps/plugin-dialog";
import { useEffect, useId, useMemo, useState } from "react";
import {
  Button,
  DataTable,
  Dialog,
  Field,
  InlineAlert,
  Money,
  Select,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  buildTxfExport,
  listTxfTaxYears,
  type Repositories,
  type TaxLine,
  type TxfExportResult,
  type TxfMode,
} from "../../core";
import { writeTxfFile } from "../../pdf-file";

export interface TxfExportDialogProps {
  repos: Repositories;
  onClose: () => void;
  /** Returns the chosen path or null when cancelled; defaults to the native save dialog. */
  pickSavePath?: (defaultName: string) => Promise<string | null>;
  /** Writes the export; defaults to the Rust `write_txf_file` command. */
  writeFile?: (path: string, contents: string) => Promise<void>;
}

interface TotalRow {
  code: string;
  label: string;
  txfCode: string;
  cents: number;
}

async function defaultPickSavePath(defaultName: string): Promise<string | null> {
  return (await save({
    title: "Export TXF",
    defaultPath: defaultName,
    filters: [{ name: "TXF", extensions: ["txf"] }],
  })) as string | null;
}

function todayIso(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** Pick a tax year and mode, preview what a TXF export contains, then write it to a file. */
export function TxfExportDialog({
  repos,
  onClose,
  pickSavePath = defaultPickSavePath,
  writeFile = writeTxfFile,
}: TxfExportDialogProps) {
  const modeName = useId();
  const [years, setYears] = useState<number[] | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const [mode, setMode] = useState<TxfMode>("summary");
  const [lines, setLines] = useState<TaxLine[]>([]);
  const [preview, setPreview] = useState<TxfExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [found, allLines] = await Promise.all([
          listTxfTaxYears(repos),
          repos.taxLines.list({ includeArchived: true }),
        ]);
        if (cancelled) return;
        const previous = new Date().getFullYear() - 1;
        setLines(allLines);
        setYears(found);
        setYear(found.includes(previous) ? previous : (found[0] ?? null));
      } catch (e) {
        if (cancelled) return;
        setYears([]);
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  useEffect(() => {
    if (year === null) return;
    let cancelled = false;
    void buildTxfExport(repos, { tax_year: year, mode, generated_on: todayIso() }).then(
      (result) => {
        if (!cancelled) setPreview(result);
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, year, mode]);

  const lineByCode = useMemo(() => new Map(lines.map((l) => [l.code, l])), [lines]);
  const totals: TotalRow[] = useMemo(
    () =>
      preview === null
        ? []
        : Object.entries(preview.total_cents_by_code).map(([code, cents]) => ({
            code,
            label: lineByCode.get(code)?.label ?? code,
            txfCode: lineByCode.get(code)?.txfCode ?? "",
            cents,
          })),
    [preview, lineByCode],
  );
  const empty = preview !== null && preview.records === 0;
  const canExport = preview !== null && preview.records > 0 && year !== null && !busy;

  function changeYear(next: number) {
    setPreview(null);
    setSaved(null);
    setYear(next);
  }

  function changeMode(next: TxfMode) {
    setPreview(null);
    setSaved(null);
    setMode(next);
  }

  async function handleExport() {
    if (preview === null || year === null || busy) return;
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const path = await pickSavePath(`fin-app-${year}-${mode}.txf`);
      if (path === null) return;
      await writeFile(path, preview.text);
      setSaved(fileName(path));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Export TXF"
      onClose={onClose}
      className="accounts-txf-dialog"
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={!canExport} loading={busy} onClick={handleExport}>
            Export
          </Button>
        </>
      }
    >
      <div className="accounts-txf">
        <Field label="Tax year">
          <Select
            value={year ?? ""}
            disabled={years === null || years.length === 0}
            onChange={(e) => changeYear(Number(e.target.value))}
          >
            {(years ?? []).map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        </Field>
        <fieldset className="accounts-txf__modes">
          <legend>Mode</legend>
          <label>
            <input
              type="radio"
              name={modeName}
              checked={mode === "summary"}
              onChange={() => changeMode("summary")}
            />{" "}
            Summary
            <span className="accounts-txf__hint">One total per tax line.</span>
          </label>
          <label>
            <input
              type="radio"
              name={modeName}
              checked={mode === "detail"}
              onChange={() => changeMode("detail")}
            />{" "}
            Detail
            <span className="accounts-txf__hint">One record per transaction.</span>
          </label>
        </fieldset>

        {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        <Toast
          message={saved !== null ? `Saved ${saved}` : null}
          durationMs={TOAST_LONG_DURATION_MS}
          onDismiss={() => setSaved(null)}
        />

        {years !== null && year === null ? (
          <p>Nothing to export: no transactions in accounts with a tax line.</p>
        ) : preview !== null ? (
          <>
            {empty ? (
              <p>Nothing to export for {year}</p>
            ) : (
              <p>
                {preview.records} {preview.records === 1 ? "record" : "records"}
              </p>
            )}
            {totals.length > 0 ? (
              <DataTable<TotalRow>
                aria-label="TXF totals"
                rows={totals}
                getRowId={(r) => r.code}
                columns={[
                  { id: "line", header: "Tax line", cell: (r) => r.label },
                  { id: "txf", header: "TXF code", cell: (r) => r.txfCode },
                  {
                    id: "total",
                    header: "Total",
                    align: "end",
                    cell: (r) => <Money cents={r.cents} />,
                  },
                ]}
              />
            ) : null}
            {preview.skipped.length > 0 ? (
              <div className="accounts-txf__skipped">
                <h3>Skipped</h3>
                <ul aria-label="Skipped tax lines">
                  {preview.skipped.map((s) => (
                    <li key={s.tax_line_code}>
                      {lineByCode.get(s.tax_line_code)?.label ?? s.tax_line_code}: {s.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        ) : null}

        <p className="accounts-txf__note">
          TXF is accepted by TurboTax and H&amp;R Block desktop imports. Review figures with your
          tax preparer.
        </p>
      </div>
    </Dialog>
  );
}
