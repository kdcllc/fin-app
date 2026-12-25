/** Key figures: cash, credit cards owed, spending and income with last month, overdue bills. */
import { Money, StatCard } from "../../components";
import { percentChange, type DashboardOverview } from "../../core";
import type { BillsToPayData } from "../bills/bills-to-pay-data";

export interface KeyFiguresProps {
  overview: DashboardOverview | null;
  toPay: BillsToPayData | null;
  /** The month shown is the current one ("so far" wording). */
  current: boolean;
  monthName: string;
}

function countText(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function KeyFigures({ overview, toPay, current, monthName }: KeyFiguresProps) {
  const overdue = toPay?.overdue ?? [];
  const overdueCents = overdue.reduce((sum, i) => sum + (i.left_cents ?? 0), 0);
  const spendChange =
    overview === null
      ? null
      : percentChange(overview.spending.cents, overview.spending.compare_cents);
  const net = overview === null ? 0 : overview.income.cents - overview.spending.cents;
  const compareWords = current ? "same days last month" : "the month before";

  return (
    <section className="dash-figures" aria-label="Key figures">
      <StatCard
        label="Cash available"
        value={overview === null ? "…" : <Money cents={overview.cash.cents} tone="none" />}
        delta={
          overview === null ? undefined : countText(overview.cash.accounts, "account", "accounts")
        }
      />
      <StatCard
        label="Credit cards owed"
        value={overview === null ? "…" : <Money cents={overview.cards.cents} tone="none" />}
        delta={overview === null ? undefined : countText(overview.cards.accounts, "card", "cards")}
      />
      <StatCard
        label={current ? "Spent so far" : `Spent in ${monthName}`}
        value={overview === null ? "…" : <Money cents={overview.spending.cents} tone="none" />}
        tone={spendChange === null ? "neutral" : spendChange > 0 ? "negative" : "positive"}
        delta={
          overview === null ? undefined : spendChange === null ? (
            "Nothing to compare yet"
          ) : (
            <>
              <span aria-hidden="true">{spendChange > 0 ? "▲ " : spendChange < 0 ? "▼ " : ""}</span>
              {`${Math.abs(spendChange)}% ${spendChange > 0 ? "more" : spendChange < 0 ? "less" : "same"} than ${compareWords}`}
            </>
          )
        }
      />
      <StatCard
        label={current ? "Income so far" : `Income in ${monthName}`}
        value={overview === null ? "…" : <Money cents={overview.income.cents} tone="none" />}
        tone={net > 0 ? "positive" : net < 0 ? "negative" : "neutral"}
        delta={
          overview === null ? undefined : (
            <>
              {"Net "}
              <Money cents={net} sign="always" tone="none" />
            </>
          )
        }
      />
      <StatCard
        label="Overdue bills"
        value={toPay === null ? "…" : overdue.length}
        tone={overdue.length > 0 ? "negative" : "positive"}
        delta={
          toPay === null ? undefined : overdue.length === 0 ? (
            "All caught up"
          ) : (
            <>
              <Money cents={overdueCents} tone="none" />
              {" to pay"}
            </>
          )
        }
      />
    </section>
  );
}
