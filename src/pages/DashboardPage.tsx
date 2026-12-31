import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, LayoutGrid, RefreshCw } from "lucide-react";
import { useAccountChangeSync } from "../account-changes";
import { Button, IconButton, InlineAlert, PageHeader, Skeleton, Toast } from "../components";
import {
  DatabaseLockedError,
  ForeignKeyViolationError,
  ValidationError,
  formatLocalIsoDate,
  getDashboardOverview,
  getRecurringBillSuggestions,
  getRecurringDashboardMonth,
  type DashboardOverview,
  type RecurringBill,
  type RecurringBillSuggestion,
  type RecurringDashboardMonth,
  type Repositories,
} from "../core";
import { useShownAgain } from "../use-shown-again";
import { GettingStartedCard } from "./GettingStartedCard";
import { ModuleSlot } from "../modules/ModuleSlot";
import { BUILT_IN_MODULES } from "../modules/built-in";
import { dashboardCards, installedOnly } from "../modules/registry";
import { useInstalledModules } from "../modules/use-installed-modules";
import type { ModuleCard, OpenPage } from "../modules/types";
import { BillsToPay } from "./bills/BillsToPay";
import { useBillsToPay } from "./bills/bills-to-pay-data";
import { centsToInputText } from "./bills/bill-ui-helpers";
import { KeyFigures } from "./dashboard/KeyFigures";
import { RecurringMonth } from "./dashboard/RecurringMonth";
import { TopCategories } from "./dashboard/TopCategories";
import { DashboardWidgets } from "./dashboard/DashboardWidgets";
import { StatementsCard } from "./dashboard/StatementsCard";
import { RecurringSetup } from "./dashboard/RecurringSetup";
import type { WidgetInfo } from "./dashboard/dashboard-layout";

function words(id: string): string {
  const text = id.replace(/[-_]+/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Every widget in its default order and width (module cards of the installed modules). */
function buildWidgets(moduleCards: readonly ModuleCard[]): WidgetInfo[] {
  return [
    { id: "key-figures", label: "Key figures", defaultSize: "full" },
    { id: "bills-to-pay", label: "Bills to pay", defaultSize: "half" },
    { id: "top-categories", label: "Where the money went", defaultSize: "half" },
    { id: "recurring-month", label: "Recurring bills this month", defaultSize: "half" },
    ...moduleCards.map((card): WidgetInfo => ({
      id: `module:${card.id}`,
      label: card.label ?? words(card.id),
      defaultSize: "half",
      defaultHidden: card.defaultHidden,
    })),
    { id: "statements", label: "Statements", defaultSize: "half" },
    { id: "recurring-setup", label: "Recurring bills setup", defaultSize: "full" },
  ];
}

interface DashboardPageProps {
  repos: Repositories;
  initialYear?: number;
  initialMonth?: number;
  /** Navigate to another page (used by module cards). */
  onOpenPage?: OpenPage;
}

const MONTH_NAMES_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function toUiErrorMessage(error: unknown): string {
  if (error instanceof ValidationError) return error.message;
  if (error instanceof ForeignKeyViolationError) {
    return "A selected payee is no longer available. Refresh and try again.";
  }
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

function parsePositiveInt(input: string): number | null {
  if (!/^\d+$/.test(input.trim())) return null;
  const parsed = Number.parseInt(input, 10);
  return Number.isInteger(parsed) ? parsed : null;
}

function isValidYear(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value >= 1900 && value <= 2200;
}

export function DashboardPage({
  repos,
  initialYear,
  initialMonth,
  onOpenPage,
}: DashboardPageProps) {
  /** The month the Dashboard opened in ("This month" goes back to it). */
  const [thisMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
  });
  const [year, setYear] = useState(isValidYear(initialYear) ? initialYear : thisMonth.year);
  const [month, setMonth] = useState(initialMonth ?? thisMonth.month);
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [toPayVersion, setToPayVersion] = useState(0);
  const [customizing, setCustomizing] = useState(false);
  /** Null until the first load decides: open when no recurring bill is set up yet. */
  const [setupOpen, setSetupOpen] = useState<boolean | null>(null);
  const [toleranceText, setToleranceText] = useState("500");

  const [loadState, setLoadState] = useState<"loading" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const [dashboard, setDashboard] = useState<RecurringDashboardMonth | null>(null);
  const [recurringBills, setRecurringBills] = useState<RecurringBill[]>([]);
  const [payees, setPayees] = useState<Array<{ id: number; name: string; archived: boolean }>>([]);
  const [suggestions, setSuggestions] = useState<RecurringBillSuggestion[]>([]);

  const [emptyBook, setEmptyBook] = useState(false);
  const emptyBookRef = useRef(false);
  const checkSeq = useRef(0);
  const checkEmptyBook = useCallback(() => {
    const seq = ++checkSeq.current;
    Promise.resolve()
      .then(() => repos.entityActivity.years())
      .then((years) => years.length === 0)
      .catch(() => false)
      .then((empty) => {
        if (seq !== checkSeq.current) return;
        emptyBookRef.current = empty;
        setEmptyBook(empty);
      });
  }, [repos]);
  useEffect(() => {
    checkEmptyBook();
    const seq = checkSeq;
    return () => {
      seq.current++;
    };
  }, [checkEmptyBook]);
  const rootRef = useRef<HTMLElement>(null);
  // The Dashboard stays mounted behind other tabs: look again when it is shown again.
  useShownAgain(rootRef, () => {
    if (emptyBookRef.current) checkEmptyBook();
  });

  const refreshData = useCallback(async () => {
    const toleranceCents = parsePositiveInt(toleranceText);
    if (toleranceCents === null) {
      setError("Tolerance must be a whole number of cents (for example 500). ");
      setLoadState("idle");
      return;
    }

    setLoadState("loading");
    checkEmptyBook();
    setToPayVersion((v) => v + 1);
    try {
      const [nextDashboard, nextRecurringBills, nextPayees, nextSuggestions, nextOverview] =
        await Promise.all([
          getRecurringDashboardMonth(repos, { year, month, toleranceCents }),
          repos.recurringBills.list(),
          repos.payees.list({ includeArchived: true }),
          getRecurringBillSuggestions(repos),
          // The figures are an extra: a failure leaves them empty and never blocks the page.
          getDashboardOverview(repos.ledger, { year, month }).catch(() => null),
        ]);
      setOverview(nextOverview);
      setDashboard(nextDashboard);
      setRecurringBills(nextRecurringBills);
      setPayees(nextPayees);
      setSuggestions(nextSuggestions);
      setSetupOpen((open) => (open === null ? nextRecurringBills.length === 0 : open));
      setError(null);
    } catch (e) {
      setDashboard(null);
      setError(toUiErrorMessage(e));
    } finally {
      setLoadState("idle");
    }
  }, [repos, year, month, toleranceText, checkEmptyBook]);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void refreshData();
    }, 0);

    return () => {
      clearTimeout(timeoutId);
    };
  }, [refreshData]);
  const toPay = useBillsToPay(repos, toPayVersion);
  // Changes made on other pages show without reopening; typed input is kept.
  useAccountChangeSync(() => void refreshData());

  const { installedIds } = useInstalledModules(repos);
  const moduleCards = dashboardCards(installedOnly(BUILT_IN_MODULES, installedIds));
  const widgets = buildWidgets(moduleCards);
  const monthName = MONTH_NAMES_LONG[month - 1];
  const monthLabel = `${monthName} ${year}`;
  const isCurrentMonth = year === thisMonth.year && month === thisMonth.month;

  function shiftMonth(delta: -1 | 1) {
    const index = year * 12 + (month - 1) + delta;
    const nextYear = Math.floor(index / 12);
    if (!isValidYear(nextYear)) return;
    setYear(nextYear);
    setMonth((index % 12) + 1);
  }

  function renderWidget(id: string): ReactNode {
    switch (id) {
      case "key-figures":
        return (
          <KeyFigures
            overview={overview}
            toPay={toPay}
            current={isCurrentMonth}
            monthName={monthName}
          />
        );
      case "bills-to-pay":
        return (
          <BillsToPay
            data={toPay}
            emptyText="Nothing is overdue or due in the next 14 days."
            onOpenBill={(bill) =>
              onOpenPage?.("bills", {
                openBill: {
                  billId: bill.bill_id,
                  payeeId: bill.payee_id,
                  payeeName: bill.payee_name,
                  period: bill.period,
                },
              })
            }
            onRecordPayment={(item) => {
              const today = formatLocalIsoDate(new Date());
              onOpenPage?.("payments", {
                recordPayment: {
                  payeeName: item.payee_name,
                  amountText: centsToInputText(item.left_cents),
                  date: today.slice(0, 7) === item.period ? today : item.due_date,
                  payeeId: item.payee_id,
                  recurringBillId: item.recurring.recurring_bill_id,
                  period: item.period,
                },
              });
            }}
          />
        );
      case "top-categories":
        return (
          <TopCategories
            overview={overview}
            onOpenReports={onOpenPage ? () => onOpenPage("reports") : undefined}
          />
        );
      case "recurring-month":
        return <RecurringMonth month={dashboard} monthName={monthName} />;
      case "statements":
        return (
          <StatementsCard
            repos={repos}
            onUpload={onOpenPage ? () => onOpenPage("import") : undefined}
          />
        );
      case "recurring-setup":
        return (
          <RecurringSetup
            repos={repos}
            recurringBills={recurringBills}
            payees={payees}
            suggestions={suggestions}
            toleranceText={toleranceText}
            onToleranceChange={(text) => setToleranceText(text)}
            open={setupOpen === true}
            onOpenChange={(next) => setSetupOpen(next)}
            onChanged={() => refreshData()}
            onStatus={(message) => setStatus(message)}
            onError={(message) => setError(message)}
          />
        );
      default: {
        const card = moduleCards.find((c) => `module:${c.id}` === id);
        if (card === undefined) return null;
        return (
          <ModuleSlot modules={BUILT_IN_MODULES} slot={card}>
            <card.component repos={repos} onOpenPage={onOpenPage} />
          </ModuleSlot>
        );
      }
    }
  }

  return (
    <section className="page dashboard-page" ref={rootRef}>
      <PageHeader
        title="Dashboard"
        subtitle={`${monthLabel} at a glance`}
        actions={
          <div className="dashboard-filters">
            <div className="dash-month" role="group" aria-label="Dashboard month">
              <IconButton
                label="Previous month"
                icon={<ChevronLeft size={18} />}
                onClick={() => shiftMonth(-1)}
              />
              <span className="dash-month__label" aria-live="polite">
                {monthLabel}
              </span>
              <IconButton
                label="Next month"
                icon={<ChevronRight size={18} />}
                onClick={() => shiftMonth(1)}
              />
              {isCurrentMonth ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setYear(thisMonth.year);
                    setMonth(thisMonth.month);
                  }}
                >
                  This month
                </Button>
              )}
            </div>
            <Button
              aria-disabled={loadState === "loading" || undefined}
              icon={<RefreshCw size={16} />}
              onClick={() => {
                if (loadState !== "loading") void refreshData();
              }}
            >
              Refresh
            </Button>
            <Button
              aria-pressed={customizing}
              icon={<LayoutGrid size={16} />}
              onClick={() => setCustomizing((v) => !v)}
            >
              Customize
            </Button>
          </div>
        }
      />

      {emptyBook && onOpenPage !== undefined && <GettingStartedCard onOpenPage={onOpenPage} />}

      <Toast message={status} onDismiss={() => setStatus(null)} />
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {loadState === "idle" && error && (
        <div>
          <Button onClick={() => void refreshData()}>Retry</Button>
        </div>
      )}
      {/* Visual only: DashboardWidgets owns the one live region that announces the loading. */}
      {loadState === "loading" && (
        <div className="dashboard-loading" aria-hidden="true">
          <Skeleton size="full" />
          <span>Loading dashboard…</span>
        </div>
      )}
      {dashboard !== null && dashboard.warnings.length > 0 && (
        <InlineAlert tone="warning" title="Warnings">
          <ul className="dashboard-warnings">
            {dashboard.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </InlineAlert>
      )}

      <DashboardWidgets
        widgets={widgets}
        renderWidget={renderWidget}
        customizing={customizing}
        loading={loadState === "loading"}
        onDone={() => setCustomizing(false)}
      />
    </section>
  );
}
