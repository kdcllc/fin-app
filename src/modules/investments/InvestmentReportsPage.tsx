/**
 * Investment reports: capital gains by tax year, net worth over time, allocation and performance.
 * Each tab loads its report from core and exports CSV through the same save-file helper as Reports.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  Button,
  Card,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  DateInput,
  Tabs,
  type TabItem,
} from "../../components";
import { tabId, tabPanelId } from "../../components/tab-ids";
import {
  allocation,
  capitalGains,
  capitalGainsCsv,
  localToday,
  netWorth,
  performance,
  type AllocationReport,
  type CapitalGainRow,
  type CapitalGainsReport,
  type NetWorthReport,
  type PerformancePeriod,
  type PerformanceReport,
  type ReportFlag,
  type Repositories,
} from "../../core";
import { exportReportCsv } from "../../report-csv";
import type { ModulePageProps } from "../types";
import { errorText } from "./data";
import {
  NET_WORTH_MONTHS,
  PERIOD_LABELS,
  allocationCsv,
  flagText,
  formatBp,
  netWorthCsv,
  performanceCsv,
  rateText,
  sliceLabel,
} from "./investment-reports-helpers";

type TabKey = "gains" | "networth" | "allocation" | "performance";

const TABS: TabItem[] = [
  { id: "gains", label: "Capital gains" },
  { id: "networth", label: "Net worth" },
  { id: "allocation", label: "Allocation" },
  { id: "performance", label: "Performance" },
];
const PERIODS: PerformancePeriod[] = ["ytd", "1y", "3y", "all"];
const ID_PREFIX = "investment-reports";

export interface InvestmentReportsPageProps extends ModulePageProps {
  /** Test seams: the save dialog and the file writer. */
  pickSavePath?: (defaultPath: string) => Promise<string | null>;
  exportCsvFn?: (path: string, content: string) => Promise<void>;
}

type Loaded<T> = { data: T | null; error: string | null };

/**
 * Loads one report. The effect reruns only when `key` changes, so `key` must carry every input of
 * `load` that can change while the page is open (tab options, dates); `repos` is fixed for the
 * page's life and is not part of it.
 */
function useReport<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<{ key: string; data: T | null; error: string | null }>({
    key: "",
    data: null,
    error: null,
  });
  useEffect(() => {
    let cancelled = false;
    void load().then(
      (data) => {
        if (!cancelled) setState({ key, data, error: null });
      },
      (e: unknown) => {
        if (!cancelled) setState({ key, data: null, error: errorText(e) });
      },
    );
    return () => {
      cancelled = true;
    };
    // `load` is rebuilt every render, so it is not a dependency; `key` stands for its inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  // A result for an older key is not shown as the current one.
  return state.key === key ? state : { data: null, error: null };
}

function FlagList({ flags }: { flags: readonly ReportFlag[] }) {
  if (flags.length === 0) return null;
  const seen = new Set<string>();
  const items = flags.filter((f) => {
    const text = flagText(f);
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
  return (
    <div className="investments-note" aria-label="Valuation notes">
      <p>Prices not current for these holdings:</p>
      <ul>
        {items.map((f) => (
          <li key={flagText(f)}>{flagText(f)}</li>
        ))}
      </ul>
    </div>
  );
}

function Status<T>({
  report,
  children,
}: {
  report: Loaded<T>;
  children: (data: T) => React.ReactNode;
}) {
  if (report.error !== null) return <InlineAlert tone="error">{report.error}</InlineAlert>;
  if (report.data === null) return <Spinner label="Loading the report…" />;
  return <>{children(report.data)}</>;
}

function GainsSection({
  title,
  rows,
  total,
}: {
  title: string;
  rows: CapitalGainRow[];
  total: number;
}) {
  return (
    <Card title={title}>
      {rows.length === 0 ? (
        <p className="investments-note">No sales.</p>
      ) : (
        <table className="investments-table" aria-label={title}>
          <thead>
            <tr>
              <th scope="col">Description</th>
              <th scope="col">Acquired</th>
              <th scope="col">Sold</th>
              <th scope="col" className="investments-num">
                Proceeds
              </th>
              <th scope="col" className="investments-num">
                Cost
              </th>
              <th scope="col" className="investments-num">
                Gain or loss
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.sold}-${r.acquired}-${i}`}>
                <td>{r.description}</td>
                <td className="investments-asof">{r.acquired}</td>
                <td className="investments-asof">{r.sold}</td>
                <td className="investments-num">
                  <Money cents={r.proceeds_cents} tone="none" />
                </td>
                <td className="investments-num">
                  <Money cents={r.cost_cents} tone="none" />
                </td>
                <td className="investments-num">
                  <Money cents={r.gain_cents} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="investments-totals" aria-label={`${title} total`}>
        <span>
          Total <Money cents={total} />
        </span>
      </p>
    </Card>
  );
}

function GainsTab({
  repos,
  onExport,
}: {
  repos: Repositories;
  onExport: (name: string, csv: string) => void;
}) {
  const years = useReport(() => repos.investmentReports.gainYears(), "years");
  const [picked, setPicked] = useState<number | null>(null);
  const latest = years.data !== null && years.data.length > 0 ? Math.max(...years.data) : null;
  const year = picked ?? latest;
  const report = useReport<CapitalGainsReport | null>(
    async () => (year === null ? null : capitalGains(repos, { taxYear: year })),
    `gains-${year ?? "none"}-${years.data === null ? "wait" : "ready"}`,
  );
  return (
    <Status report={years}>
      {(list) =>
        list.length === 0 ? (
          <EmptyState
            title="No sales yet"
            description="Realized gains show here once you sell a holding."
          />
        ) : (
          <>
            <div className="investments-actions">
              <Field label="Tax year">
                {(props) => (
                  <Select
                    {...props}
                    value={year ?? ""}
                    onChange={(e) => setPicked(Number(e.target.value))}
                  >
                    {[...list]
                      .sort((a, b) => b - a)
                      .map((y) => (
                        <option key={y} value={y}>
                          {y}
                        </option>
                      ))}
                  </Select>
                )}
              </Field>
              <Button
                variant="secondary"
                disabled={report.data === null}
                onClick={() =>
                  report.data &&
                  onExport(`capital-gains-${report.data.taxYear}.csv`, capitalGainsCsv(report.data))
                }
              >
                Export CSV
              </Button>
            </div>
            <Status report={report}>
              {(r) =>
                r === null ? null : (
                  <>
                    <GainsSection
                      title="Short-term"
                      rows={r.rows.filter((x) => !x.retirement && x.term === "short")}
                      total={r.totals.short_cents}
                    />
                    <GainsSection
                      title="Long-term"
                      rows={r.rows.filter((x) => !x.retirement && x.term === "long")}
                      total={r.totals.long_cents}
                    />
                    <GainsSection
                      title="Retirement (tax-sheltered)"
                      rows={r.rows.filter((x) => x.retirement)}
                      total={r.totals.retirement_cents}
                    />
                  </>
                )
              }
            </Status>
          </>
        )
      }
    </Status>
  );
}

function NetWorthTab({
  repos,
  onExport,
}: {
  repos: Repositories;
  onExport: (name: string, csv: string) => void;
}) {
  const [months, setMonths] = useState<number>(24);
  const report = useReport<NetWorthReport>(() => netWorth(repos, { months }), `nw-${months}`);
  return (
    <>
      <div className="investments-actions">
        <Field label="Months">
          {(props) => (
            <Select {...props} value={months} onChange={(e) => setMonths(Number(e.target.value))}>
              {NET_WORTH_MONTHS.map((m) => (
                <option key={m} value={m}>
                  {m} months
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Button
          variant="secondary"
          disabled={report.data === null}
          onClick={() => report.data && onExport("net-worth.csv", netWorthCsv(report.data))}
        >
          Export CSV
        </Button>
      </div>
      <Status report={report}>
        {(r) => (
          <>
            <table className="investments-table" aria-label="Net worth by month">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col" className="investments-num">
                    Assets
                  </th>
                  <th scope="col" className="investments-num">
                    Liabilities
                  </th>
                  <th scope="col" className="investments-num">
                    Net worth
                  </th>
                  <th scope="col">Note</th>
                </tr>
              </thead>
              <tbody>
                {r.points.map((p) => (
                  <tr key={p.date}>
                    <td className="investments-asof">{p.date}</td>
                    <td className="investments-num">
                      <Money cents={p.assets_cents} tone="none" />
                    </td>
                    <td className="investments-num">
                      <Money cents={p.liabilities_cents} tone="none" />
                    </td>
                    <td className="investments-num">
                      <Money cents={p.net_cents} />
                    </td>
                    <td>{p.flagged > 0 ? "Prices not current" : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <FlagList flags={r.flags} />
          </>
        )}
      </Status>
    </>
  );
}

function SliceTable({ title, slices }: { title: string; slices: AllocationReport["byAssetType"] }) {
  return (
    <Card title={title}>
      <table className="investments-table" aria-label={title}>
        <thead>
          <tr>
            <th scope="col">Slice</th>
            <th scope="col" className="investments-num">
              Value
            </th>
            <th scope="col" className="investments-num">
              Percent
            </th>
          </tr>
        </thead>
        <tbody>
          {slices.map((s) => (
            <tr key={s.key}>
              <td>{sliceLabel(s.key)}</td>
              <td className="investments-num">
                <Money cents={s.value_cents} tone="none" />
              </td>
              <td className="investments-num">{formatBp(s.percent_bp)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function AllocationTab({
  repos,
  onExport,
}: {
  repos: Repositories;
  onExport: (name: string, csv: string) => void;
}) {
  const [today] = useState(() => localToday());
  const [date, setDate] = useState(today);
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const report = useReport<AllocationReport | null>(
    async () => (valid ? allocation(repos, { date }) : null),
    `alloc-${valid ? date : "invalid"}`,
  );
  return (
    <>
      <div className="investments-actions">
        <Field label="As of">
          {(props) => <DateInput {...props} value={date} onChange={setDate} />}
        </Field>
        <Button
          variant="secondary"
          disabled={report.data === null}
          onClick={() =>
            report.data &&
            onExport(`allocation-${report.data.date}.csv`, allocationCsv(report.data))
          }
        >
          Export CSV
        </Button>
      </div>
      {!valid && <InlineAlert tone="warning">Pick a date.</InlineAlert>}
      {valid && (
        <Status report={report}>
          {(r) =>
            r === null ? null : (
              <>
                <p className="investments-totals" aria-label="Allocation total">
                  <span>
                    Total <Money cents={r.total_cents} tone="none" />
                  </span>
                </p>
                <SliceTable title="By asset type" slices={r.byAssetType} />
                <SliceTable title="By tax treatment" slices={r.byTaxTreatment} />
                <FlagList flags={r.flags} />
              </>
            )
          }
        </Status>
      )}
    </>
  );
}

function PerformanceTab({
  repos,
  onExport,
}: {
  repos: Repositories;
  onExport: (name: string, csv: string) => void;
}) {
  const [period, setPeriod] = useState<PerformancePeriod>("1y");
  const names = useReport(async () => {
    const accounts = await repos.ledger.listAccounts();
    return new Map(accounts.map((a) => [a.id, a.name] as const));
  }, "names");
  const report = useReport<PerformanceReport>(
    () => performance(repos, { period }),
    `perf-${period}`,
  );
  const nameMap = names.data ?? new Map<number, string>();
  return (
    <>
      <div className="investments-actions">
        <Field label="Period">
          {(props) => (
            <Select
              {...props}
              value={period}
              onChange={(e) => setPeriod(e.target.value as PerformancePeriod)}
            >
              {PERIODS.map((p) => (
                <option key={p} value={p}>
                  {PERIOD_LABELS[p]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Button
          variant="secondary"
          disabled={report.data === null}
          onClick={() =>
            report.data &&
            onExport(`performance-${period}.csv`, performanceCsv(report.data, nameMap))
          }
        >
          Export CSV
        </Button>
      </div>
      <Status report={report}>
        {(r) => (
          <>
            <table className="investments-table" aria-label="Performance by brokerage">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col" className="investments-num">
                    Start value
                  </th>
                  <th scope="col" className="investments-num">
                    End value
                  </th>
                  <th scope="col" className="investments-num">
                    Net flows
                  </th>
                  <th scope="col">Annualized return</th>
                </tr>
              </thead>
              <tbody>
                {r.rows.map((row) => (
                  <tr key={String(row.scope)}>
                    <td>
                      {row.scope === "all"
                        ? "All brokerages"
                        : (nameMap.get(row.scope) ?? `Account ${row.scope}`)}
                    </td>
                    <td className="investments-num">
                      <Money cents={row.start_value_cents} tone="none" />
                    </td>
                    <td className="investments-num">
                      <Money cents={row.end_value_cents} tone="none" />
                    </td>
                    <td className="investments-num">
                      <Money cents={row.net_flows_cents} />
                    </td>
                    <td>{rateText(row.xirr, row.reason, row.note)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <FlagList flags={r.flags} />
          </>
        )}
      </Status>
    </>
  );
}

export function InvestmentReportsPage({
  repos,
  pickSavePath,
  exportCsvFn = exportReportCsv,
}: InvestmentReportsPageProps) {
  const [tab, setTab] = useState<TabKey>("gains");
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const onExport = useCallback(
    (fileName: string, csv: string) => {
      void (async () => {
        try {
          const path =
            pickSavePath !== undefined
              ? await pickSavePath(fileName)
              : ((await save({
                  title: "Export report as CSV",
                  defaultPath: fileName,
                  filters: [{ name: "CSV", extensions: ["csv"] }],
                })) as string | null);
          if (!path) return;
          await exportCsvFn(path, csv);
          setNotice({ tone: "success", text: `Saved ${fileName}.` });
        } catch (e) {
          setNotice({ tone: "error", text: errorText(e) });
        }
      })();
    },
    [pickSavePath, exportCsvFn],
  );

  const panel = useMemo(() => {
    switch (tab) {
      case "gains":
        return <GainsTab repos={repos} onExport={onExport} />;
      case "networth":
        return <NetWorthTab repos={repos} onExport={onExport} />;
      case "allocation":
        return <AllocationTab repos={repos} onExport={onExport} />;
      case "performance":
        return <PerformanceTab repos={repos} onExport={onExport} />;
    }
  }, [tab, repos, onExport]);

  return (
    <section className="page investments-page">
      <PageHeader
        title="Investment reports"
        subtitle="Capital gains, net worth, allocation and performance. For your own records, not tax advice."
      />
      {notice !== null && <InlineAlert tone={notice.tone}>{notice.text}</InlineAlert>}
      <Tabs
        aria-label="Investment reports"
        idPrefix={ID_PREFIX}
        tabs={TABS}
        selectedId={tab}
        onSelect={(id) => {
          setTab(id as TabKey);
          setNotice(null);
        }}
      />
      <div role="tabpanel" id={tabPanelId(ID_PREFIX, tab)} aria-labelledby={tabId(ID_PREFIX, tab)}>
        {panel}
      </div>
    </section>
  );
}
