/**
 * Business Reports "Tax" tab: the year by line of the form the business files, a list of items
 * that still need a line, per-business line assignment, and CSV, Excel, PDF and (Schedule C only)
 * TXF export. It helps prepare a return; it is not a return or tax advice.
 *
 * Props follow the other report tabs: `repos`, `businessId`, `year` and `basis` come from the
 * page's shared state; `onOpenPage` links to Business settings; the export functions are
 * injectable for tests.
 */
import { Fragment, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Button,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  Select,
  Spinner,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../../../components";
import {
  businessTaxLineOptions,
  businessTaxReport,
  businessTaxTable,
  exportBusinessTxf,
  getBusiness,
  listCategoryBusiness,
  taxLineStatements,
  localToday,
  setBusinessTaxLine,
  type AccountingBasis,
  type BusinessReportTable,
  type BusinessTaxLineTotal,
  type BusinessTaxReport,
  type Repositories,
} from "../../../../core";
import type { BusinessPageProps } from "../../page-props";
import { formatReportDollars } from "../../../../pages/report-charts";
import { writeTxfFile } from "../../../../pdf-file";
import {
  buildReportPdfSpec,
  pickReportPath,
  reportBaseName,
  reportExportErrorMessage,
  runReportExport,
  useGuardedLoad,
  type ExportFormat,
  type PdfSection,
  type ReportExportDeps,
} from "./report-export";

const TAX_DISCLAIMER =
  "This report helps you prepare a return. It is not a tax return or tax advice. It does not cover K-1s, depreciation schedules or balance sheets.";

export interface TaxTabProps extends ReportExportDeps {
  repos: Repositories;
  businessId: number;
  year: number;
  basis: AccountingBasis;
  onBasisChange: (basis: AccountingBasis) => void;
  onOpenPage: BusinessPageProps["onOpenPage"];
  /** Changes when the page is shown again; the tab then reads the book again. */
  refreshKey?: number;
  /** Writes the TXF text to a path; defaults to the Rust `write_txf_file` command. */
  writeTxfFileFn?: (path: string, contents: string) => Promise<void>;
}

type TaxLoad =
  | { kind: "not-set" }
  | {
      kind: "ready";
      report: BusinessTaxReport;
      /** Accounts with a line chosen for this business (the only ones Reset can undo). */
      ownAccountIds: ReadonlySet<number>;
      hasBusinessAccounts: boolean;
    };

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Invoices and unapplied deposits carry no transaction count in the core report. */
const hasUncounted = (l: BusinessTaxLineTotal) => l.items.some((i) => i.account_id === null);

type FocusTarget =
  | { kind: "picker"; key: string }
  | { kind: "heading"; id: string }
  | { kind: "line"; lineKey: string; fallbackHeading: string };

const itemKey = (u: { kind: string; account_id: number | null; label: string }) =>
  `${u.kind}:${u.account_id ?? u.label}`;

const SECTIONS: Array<{ kind: BusinessTaxLineTotal["kind"]; title: string }> = [
  { kind: "income", title: "Income" },
  { kind: "cogs", title: "Cost of goods sold" },
  { kind: "expense", title: "Expenses" },
];

const BASIS_NAME: Record<AccountingBasis, string> = { cash: "Cash", accrual: "Accrual" };

const reportTitle = (r: BusinessTaxReport) =>
  `${r.form_label}, year ${r.year}, ${BASIS_NAME[r.basis]} basis`;

/** The core table led by a row naming the form, year and basis and closed by the disclaimer. */
function taxExportTable(report: BusinessTaxReport): BusinessReportTable {
  const base = businessTaxTable(report);
  const text = (value: string) => ({ kind: "text", value }) as const;
  return {
    sheetName: `${base.sheetName} ${BASIS_NAME[report.basis]}`,
    headers: base.headers,
    rows: [
      { cells: [text("Report"), text(""), text(reportTitle(report)), text("")] },
      ...base.rows.map((row) => ({
        cells: row.cells.map((c) =>
          c.kind === "text" && c.value === "Total expenses" ? text(totalExpensesLabel(report)) : c,
        ),
      })),
      { cells: [text("Note"), text(""), text(TAX_DISCLAIMER), text("")] },
    ],
  };
}

function pdfSections(report: BusinessTaxReport): PdfSection[] {
  const sections: PdfSection[] = [
    {
      heading: "Summary",
      notes: [TAX_DISCLAIMER, ...report.notes],
      rows: [
        { label: "Total income", cents: report.income_cents },
        { label: totalExpensesLabel(report), cents: report.expense_cents },
        { label: report.net_cents < 0 ? "Net loss" : "Net profit", cents: report.net_cents },
      ],
    },
  ];
  if (report.unassigned.length > 0) {
    sections.push({
      heading: `Needs a tax line (${report.unassigned.length})`,
      rows: report.unassigned.map((u) => ({
        label: `${u.label} (${u.kind})`,
        cents: u.total_cents,
      })),
    });
  }
  for (const s of SECTIONS) {
    const lines = report.lines.filter((l) => l.kind === s.kind);
    if (lines.length === 0) continue;
    sections.push({
      heading: s.title,
      rows: lines.map((l) => ({
        label: `Line ${l.line}  ${l.label}`,
        cents: l.total_cents,
        count: hasUncounted(l) ? null : l.transaction_count,
      })),
    });
  }
  for (const s of taxLineStatements(report)) {
    sections.push({
      heading: s.title,
      rows: [
        ...s.items.map((i) => ({ label: i.label, cents: i.total_cents })),
        { label: `Total of line ${s.line}`, cents: s.total_cents },
      ],
    });
  }
  return sections;
}

function totalExpensesLabel(report: BusinessTaxReport): string {
  return report.lines.some((l) => l.kind === "cogs")
    ? "Total expenses (includes cost of goods sold)"
    : "Total expenses";
}

const optionLabel = (o: { line: string; label: string }) => `Line ${o.line}  ${o.label}`;

export function TaxTab({
  repos,
  businessId,
  year,
  basis,
  onBasisChange,
  onOpenPage,
  refreshKey,
  writeTxfFileFn = writeTxfFile,
  ...exportDeps
}: TaxTabProps) {
  const load = useCallback(async (): Promise<TaxLoad> => {
    const business = await getBusiness(repos, businessId);
    if (business === null) throw new Error("The business could not be loaded");
    if (!business.tax_treatment) return { kind: "not-set" };
    const [report, own, businessAccounts, categoryList] = await Promise.all([
      businessTaxReport(repos, businessId, { year, basis }),
      repos.businessFinance.listTaxLineMappings(businessId),
      repos.businessFinance.listBusinessAccounts(businessId),
      listCategoryBusiness(repos),
    ]);
    return {
      kind: "ready",
      report,
      ownAccountIds: new Set(own.map((m) => m.account_id)),
      hasBusinessAccounts:
        businessAccounts.length > 0 || categoryList.some((r) => r.choice === businessId),
    };
  }, [repos, businessId, year, basis]);
  const { data, error, loading, refreshing, reload, hold, release } = useGuardedLoad(
    load,
    refreshKey,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [txfSkipped, setTxfSkipped] = useState<string[] | null>(null);
  const [txfUnassigned, setTxfUnassigned] = useState<string | null>(null);
  // Messages belong to one business, year and basis; drop them when any of these changes.
  const scope = `${businessId}:${year}:${basis}`;
  const [messageScope, setMessageScope] = useState(scope);
  if (messageScope !== scope) {
    setMessageScope(scope);
    setActionError(null);
    setNotice(null);
    setTxfSkipped(null);
    setTxfUnassigned(null);
  }
  const pickers = useRef(new Map<string, HTMLSelectElement>());
  const pendingFocus = useRef<FocusTarget | null>(null);
  const scopeRef = useRef(scope);
  useEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

  const report = data?.kind === "ready" ? data.report : null;

  const assign = async (
    accountId: number,
    lineKey: string | null,
    message: string,
    focus: FocusTarget,
  ): Promise<boolean> => {
    const startScope = scopeRef.current;
    hold();
    setSaving(true);
    setActionError(null);
    setNotice(null);
    const before = data?.kind === "ready" ? lineByAccount(data.report) : null;
    try {
      await setBusinessTaxLine(repos, businessId, accountId, lineKey);
      // Categories below a parent follow its new line; compare every line before and after.
      // The line is saved by now; a failed read here only loses the count, not the save.
      let moved = 0;
      if (before !== null) {
        try {
          const after = lineByAccount(await businessTaxReport(repos, businessId, { year, basis }));
          for (const [id, line] of after) {
            if (id !== accountId && before.has(id) && before.get(id) !== line) moved += 1;
          }
        } catch {
          moved = 0;
        }
      }
      // The business, year or basis changed while saving: the save stands, its message does not.
      if (scopeRef.current !== startScope) {
        reload();
        return true;
      }
      pendingFocus.current = focus;
      setNotice(
        moved > 0
          ? `${message} ${plural(moved, "subcategory", "subcategories")} moved with it.`
          : message,
      );
      reload();
      return true;
    } catch (e) {
      pendingFocus.current = null;
      release();
      if (scopeRef.current === startScope) setActionError(reportExportErrorMessage(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  // After a save and reload, put focus where the user continues.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null || data === null) return;
    pendingFocus.current = null;
    const heading = (id: string) => document.getElementById(id)?.focus();
    if (target.kind === "picker") {
      const el = pickers.current.get(target.key);
      if (el) el.focus();
      else heading("tax-needs-line");
    } else if (target.kind === "line") {
      const el = document.querySelector<HTMLElement>(`[data-line-toggle="${target.lineKey}"]`);
      if (el) el.focus();
      else if (document.getElementById(target.fallbackHeading)) heading(target.fallbackHeading);
      else heading("tax-needs-line");
    } else {
      heading(target.id);
    }
  }, [data]);

  const toggle = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const runExport = async (format: ExportFormat) => {
    if (report === null) return;
    setActionError(null);
    setNotice(null);
    const table = taxExportTable(report);
    try {
      const path = await runReportExport(exportDeps, {
        format,
        baseName: reportBaseName(table.sheetName),
        table,
        buildPdf: () =>
          buildReportPdfSpec({
            title: `Business tax lines, ${report.form_label}`,
            periodLabel: `Calendar year ${report.year}, ${basis} basis`,
            columnHeaders: ["Item", "Amount", "Transactions"],
            sections: pdfSections(report),
          }),
      });
      if (path !== null) setNotice(`Exported ${table.sheetName} to ${path}.`);
    } catch (e) {
      setActionError(reportExportErrorMessage(e));
    }
  };

  const runTxf = async () => {
    if (report === null) return;
    setActionError(null);
    setNotice(null);
    setTxfSkipped(null);
    setTxfUnassigned(null);
    try {
      const path = await pickReportPath(
        exportDeps.pickSavePath,
        `${reportBaseName(`Tax lines ${report.year} ${BASIS_NAME[report.basis]}`)}.txf`,
        "txf",
      );
      if (path === null) return;
      const result = await exportBusinessTxf(repos, report, { generated_on: localToday() });
      await writeTxfFileFn(path, result.text);
      const labelOf = new Map(
        report.lines.map((l) => [
          l.line_key,
          `Line ${l.line} ${l.label} (${formatReportDollars(l.total_cents)})`,
        ]),
      );
      setTxfSkipped(
        result.skipped.map((s) => `${labelOf.get(s.line_key) ?? s.line_key}: ${s.reason}`),
      );
      if (report.unassigned.length > 0) {
        const sum = (kind: "income" | "expense") =>
          report.unassigned.filter((u) => u.kind === kind).reduce((n, u) => n + u.total_cents, 0);
        setTxfUnassigned(
          `Not in the TXF file: ${plural(report.unassigned.length, "item")} without a tax line (${formatReportDollars(sum("income"))} of income, ${formatReportDollars(sum("expense"))} of expenses).`,
        );
      }
      setNotice(`Exported ${plural(result.records, "TXF record")} to ${path}.`);
    } catch (e) {
      setActionError(reportExportErrorMessage(e));
    }
  };

  const settingsButton = (
    <Button variant="secondary" size="sm" onClick={() => onOpenPage("business-settings")}>
      Open Business settings
    </Button>
  );

  const lineSelect = (
    r: BusinessTaxReport,
    args: {
      pickerLabel: string;
      buttonLabel: string;
      accountId: number;
      kind: "income" | "expense";
      current: string | null;
      placeholder: string;
      pickerKey: string;
      /** Where focus goes after the save. */
      focusAfter: (lineKey: string) => FocusTarget;
      item: string;
    },
  ) => (
    <LinePicker
      pickerLabel={args.pickerLabel}
      buttonLabel={args.buttonLabel}
      placeholder={args.placeholder}
      disabled={saving}
      registerPicker={(el) => {
        if (el) pickers.current.set(args.pickerKey, el);
        else pickers.current.delete(args.pickerKey);
      }}
      options={businessTaxLineOptions(r.treatment, r.year)
        .filter((o) => (args.kind === "income" ? o.kind === "income" : o.kind !== "income"))
        .filter((o) => o.key !== args.current)
        .map((o) => ({ key: o.key, label: optionLabel(o) }))}
      onSet={(key, label) =>
        assign(args.accountId, key, `${args.item} is now on ${label}.`, args.focusAfter(key))
      }
    />
  );

  const body = (): React.ReactNode => {
    if (error !== null) return null;
    if (loading || data === null) return <Spinner />;
    if (data.kind === "not-set") {
      return (
        <EmptyState
          title="No tax treatment set for this business"
          description="The Tax report needs to know which form the business files (Schedule C, Form 1065, Form 1120-S or Form 1120). Choose it in Business settings."
          action={settingsButton}
        />
      );
    }
    const r = data.report;
    const accountsNotice = data.hasBusinessAccounts ? null : (
      <InlineAlert tone="warning">
        This business has no business accounts. Some expenses may be missing, so the net may be too
        high. Choose its accounts in the Tax & accounts tab, or mark expense categories as business
        in the Categories tab, in Business settings.{" "}
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onOpenPage("business-settings", { businessId, businessTab: "categories" })}
        >
          Open Business settings
        </Button>
      </InlineAlert>
    );
    if (r.lines.length === 0 && r.unassigned.length === 0) {
      return (
        <>
          {accountsNotice}
          <EmptyState
            title={`Nothing to report for ${r.year}`}
            description="Income and expenses appear here once the business has invoices or transactions in this year."
          />
        </>
      );
    }
    return (
      <>
        {accountsNotice}
        <section aria-labelledby="tax-needs-line" className="business-reports__tax-needs">
          <h3
            id="tax-needs-line"
            tabIndex={-1}
            className="business-reports__heading business-reports__focus-target"
          >
            Needs a tax line ({r.unassigned.length})
          </h3>
          {r.unassigned.length === 0 ? (
            <p className="business-reports__muted">Every item has a tax line.</p>
          ) : (
            <table className="business-reports__tax-table" aria-labelledby="tax-needs-line">
              <thead>
                <tr>
                  <th scope="col">Item</th>
                  <th scope="col" className="business-reports__num">
                    Amount
                  </th>
                  <th scope="col">Tax line</th>
                </tr>
              </thead>
              <tbody>
                {r.unassigned.map((u, index) => (
                  <tr key={itemKey(u)}>
                    <td>
                      {u.label} <span className="business-reports__muted">({u.kind})</span>
                    </td>
                    <td className="business-reports__num">
                      <Money cents={u.total_cents} />
                    </td>
                    <td>
                      {u.assignable && u.account_id !== null ? (
                        lineSelect(r, {
                          pickerLabel: `Tax line for ${u.label}`,
                          buttonLabel: `Set line for ${u.label}`,
                          accountId: u.account_id,
                          kind: u.kind,
                          current: null,
                          placeholder: "Choose a line",
                          pickerKey: itemKey(u),
                          item: u.label,
                          focusAfter: () => {
                            const others = r.unassigned
                              .map((o, i) => ({ o, i }))
                              .filter(
                                (x) => x.i !== index && x.o.assignable && x.o.account_id !== null,
                              );
                            const next = (
                              others.find((x) => x.i > index) ?? others[others.length - 1]
                            )?.o;
                            return next
                              ? { kind: "picker", key: itemKey(next) }
                              : { kind: "heading", id: "tax-needs-line" };
                          },
                        })
                      ) : (
                        <span className="business-reports__muted">
                          Categorize these transactions to give them a tax line.
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        {SECTIONS.map((s) => {
          const lines = r.lines.filter((l) => l.kind === s.kind);
          if (lines.length === 0) return null;
          const headingId = `tax-section-${s.kind}`;
          return (
            <section key={s.kind} aria-labelledby={headingId}>
              <h3
                id={headingId}
                tabIndex={-1}
                className="business-reports__heading business-reports__focus-target"
              >
                {s.title}
              </h3>
              <table className="business-reports__tax-table" aria-labelledby={headingId}>
                <thead>
                  <tr>
                    <th scope="col">Line</th>
                    <th scope="col">Description</th>
                    <th scope="col" className="business-reports__num">
                      Transactions
                    </th>
                    <th scope="col" className="business-reports__num">
                      Amount
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => {
                    const open = expanded.has(l.line_key);
                    return (
                      <Fragment key={l.line_key}>
                        <tr>
                          <td>{l.line}</td>
                          <td>
                            <Button
                              variant="ghost"
                              size="sm"
                              data-line-toggle={l.line_key}
                              aria-expanded={open}
                              aria-label={`${open ? "Hide" : "Show"} categories for line ${l.line} ${l.label}`}
                              onClick={() => toggle(l.line_key)}
                            >
                              <span aria-hidden="true">{open ? "▾" : "▸"}</span>{" "}
                              <span>{l.label}</span>
                            </Button>
                          </td>
                          <td className="business-reports__num">
                            {hasUncounted(l) ? "—" : l.transaction_count}
                          </td>
                          <td className="business-reports__num">
                            <Money cents={l.total_cents} />
                          </td>
                        </tr>
                        {open
                          ? l.items.map((item) => (
                              <tr
                                key={`${l.line_key}:${item.account_id ?? item.label}`}
                                className="business-reports__tax-item"
                              >
                                <td />
                                <td>
                                  <span className="business-reports__tax-item-label">
                                    {item.label}
                                  </span>
                                  {item.account_id !== null ? (
                                    <span className="business-reports__tax-actions">
                                      {lineSelect(r, {
                                        pickerLabel: `Move ${item.label} to another line`,
                                        buttonLabel: `Set line to move ${item.label}`,
                                        accountId: item.account_id,
                                        kind: l.kind === "income" ? "income" : "expense",
                                        current: l.line_key,
                                        placeholder: "Move to line",
                                        pickerKey: `move:${l.line_key}:${item.account_id}`,
                                        item: item.label,
                                        focusAfter: (key) => ({
                                          kind: "line",
                                          lineKey: key,
                                          fallbackHeading: `tax-section-${l.kind}`,
                                        }),
                                      })}
                                      {data.ownAccountIds.has(item.account_id) ? (
                                        <Button
                                          variant="secondary"
                                          size="sm"
                                          disabled={saving}
                                          aria-label={`Reset the line for ${item.label}`}
                                          onClick={() =>
                                            void assign(
                                              item.account_id as number,
                                              null,
                                              `Reset the line for ${item.label}.`,
                                              {
                                                kind: "line",
                                                lineKey: l.line_key,
                                                fallbackHeading: `tax-section-${l.kind}`,
                                              },
                                            )
                                          }
                                        >
                                          Reset
                                        </Button>
                                      ) : null}
                                    </span>
                                  ) : null}
                                </td>
                                <td />
                                <td className="business-reports__num">
                                  <Money cents={item.total_cents} />
                                </td>
                              </tr>
                            ))
                          : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </section>
          );
        })}
        <dl className="business-reports__figures" aria-label="Tax line totals">
          <div>
            <dt>Total income</dt>
            <dd>
              <Money cents={r.income_cents} />
            </dd>
          </div>
          <div>
            <dt>{totalExpensesLabel(r)}</dt>
            <dd>
              <Money cents={r.expense_cents} />
            </dd>
          </div>
          <div>
            <dt>{r.net_cents < 0 ? "Net loss" : "Net profit"}</dt>
            <dd>
              <Money cents={r.net_cents} />
            </dd>
          </div>
        </dl>
        {r.notes.length > 0 ? (
          <ul className="business-reports__notes" aria-label="Report notes">
            {r.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
      </>
    );
  };

  return (
    <div className="business-reports__tab">
      <div className="business-reports__toolbar">
        <Field label="Basis">
          <Select value={basis} onChange={(e) => onBasisChange(e.target.value as AccountingBasis)}>
            <option value="cash">Cash</option>
            <option value="accrual">Accrual</option>
          </Select>
        </Field>
        <div className="business-reports__actions">
          {(["csv", "xlsx", "pdf"] as const).map((f) => (
            <Button
              key={f}
              variant="secondary"
              size="sm"
              disabled={report === null || refreshing}
              onClick={() => void runExport(f)}
            >
              {f === "csv" ? "Export CSV" : f === "xlsx" ? "Export XLSX" : "Export PDF"}
            </Button>
          ))}
          {report?.treatment === "schedule_c" ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={refreshing}
              onClick={() => void runTxf()}
            >
              Export TXF
            </Button>
          ) : null}
        </div>
      </div>
      {report !== null ? (
        <p className="business-reports__basis-line">{reportTitle(report)}</p>
      ) : null}
      {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {actionError !== null ? (
        <InlineAlert tone="error" onDismiss={() => setActionError(null)}>
          {actionError}
        </InlineAlert>
      ) : null}
      {txfUnassigned !== null ? (
        <InlineAlert tone="warning" onDismiss={() => setTxfUnassigned(null)}>
          {txfUnassigned}
        </InlineAlert>
      ) : null}
      {txfSkipped !== null && txfSkipped.length > 0 ? (
        <InlineAlert tone="warning" onDismiss={() => setTxfSkipped(null)}>
          These lines have no TXF code and were not exported: {txfSkipped.join("; ")}.
        </InlineAlert>
      ) : null}
      <Toast
        message={notice}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setNotice(null)}
      />
      {body()}
      <p className="business-reports__disclaimer">{TAX_DISCLAIMER}</p>
    </div>
  );
}

/** The line each account sits on (null when unassigned) in a report. */
function lineByAccount(report: BusinessTaxReport): Map<number, string | null> {
  const map = new Map<number, string | null>();
  for (const l of report.lines) {
    for (const i of l.items) if (i.account_id !== null) map.set(i.account_id, l.line_key);
  }
  for (const u of report.unassigned) if (u.account_id !== null) map.set(u.account_id, null);
  return map;
}

/**
 * A line picker with a "Set line" button. Choosing in the picker saves nothing; the button is
 * disabled, with its reason, until a line is chosen.
 */
function LinePicker({
  pickerLabel,
  buttonLabel,
  placeholder,
  options,
  disabled,
  registerPicker,
  onSet,
}: {
  pickerLabel: string;
  buttonLabel: string;
  placeholder: string;
  options: Array<{ key: string; label: string }>;
  disabled: boolean;
  registerPicker: (el: HTMLSelectElement | null) => void;
  onSet: (key: string, label: string) => Promise<boolean>;
}) {
  const [chosen, setChosen] = useState("");
  const reasonId = useId();
  const reason = "Choose a line first";
  const ready = chosen !== "" && options.some((o) => o.key === chosen);
  return (
    <span className="business-reports__tax-actions">
      <Select
        ref={registerPicker}
        aria-label={pickerLabel}
        value={chosen}
        disabled={disabled}
        onChange={(e) => setChosen(e.target.value)}
      >
        <option value="">{placeholder}</option>
        {options.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
      </Select>
      <Button
        variant="secondary"
        size="sm"
        disabled={disabled || !ready}
        aria-label={buttonLabel}
        aria-describedby={ready ? undefined : reasonId}
        title={ready ? undefined : reason}
        onClick={() => {
          const o = options.find((x) => x.key === chosen);
          if (o) {
            // A failed save keeps the chosen line.
            void onSet(o.key, o.label).then((saved) => {
              if (saved) setChosen("");
            });
          }
        }}
      >
        Set line
      </Button>
      {ready ? null : (
        <span id={reasonId} className="ui-visually-hidden">
          {reason}
        </span>
      )}
    </span>
  );
}
