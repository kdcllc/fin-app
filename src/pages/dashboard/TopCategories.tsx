/** "Where the money went": the top spending categories of the month as bars. */
import { Button, Card, Money } from "../../components";
import type { DashboardOverview } from "../../core";

export interface TopCategoriesProps {
  overview: DashboardOverview | null;
  onOpenReports?: () => void;
}

export function TopCategories({ overview, onOpenReports }: TopCategoriesProps) {
  const rows = overview?.top_categories ?? [];
  const total = overview?.spending.cents ?? 0;
  const max = rows.reduce((m, r) => Math.max(m, r.cents), 0);
  return (
    <Card
      title="Where the money went"
      actions={
        onOpenReports ? (
          <Button size="sm" variant="ghost" onClick={onOpenReports}>
            Open Reports
          </Button>
        ) : undefined
      }
    >
      {overview === null ? (
        <p className="muted">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="muted">No spending recorded this month yet.</p>
      ) : (
        <ul className="dash-bars" aria-label="Top spending categories">
          {rows.map((row) => {
            // The share is a display ratio of integer cents, never stored money.
            const share = total > 0 ? Math.round((row.cents * 100) / total) : 0;
            return (
              <li key={row.account_id} className="dash-bars__row">
                <span className="dash-bars__name" title={row.name}>
                  {row.name}
                </span>
                <span className="dash-bars__amount">
                  <Money cents={row.cents} tone="none" />
                  <span className="dash-bars__share">{` ${share}%`}</span>
                </span>
                {/* Decorative: the amount and share are in the text beside it. */}
                <meter
                  className="dash-bars__meter"
                  min={0}
                  max={max}
                  value={row.cents}
                  aria-hidden="true"
                />
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
