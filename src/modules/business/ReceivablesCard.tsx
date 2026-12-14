/** Dashboard card: accounts receivable summary with a link to the Receivables page. */
import { useEffect, useState } from "react";
import { Button, Card, Money, StatCard } from "../../components";
import { formatLocalIsoDate, receivablesSummary, type ReceivablesSummary } from "../../core";
import type { ModuleSlotProps } from "../types";

export function ReceivablesCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [receivables, setReceivables] = useState<ReceivablesSummary | null>(null);

  useEffect(() => {
    // Partial repository stubs (no business tables) or any failure: hide the card, no error UI.
    if (!repos || !repos.businesses || !repos.invoicePayments || !repos.invoices) return;
    let cancelled = false;
    void receivablesSummary(repos, null, formatLocalIsoDate(new Date()))
      .then((summary) => {
        if (!cancelled) setReceivables(summary);
      })
      .catch(() => {
        if (!cancelled) setReceivables(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  if (
    receivables === null ||
    !repos ||
    !repos.businesses ||
    !repos.invoicePayments ||
    !repos.invoices ||
    !(receivables.open_count > 0 || receivables.unmatched_deposit_count > 0)
  ) {
    return null;
  }

  return (
    <Card
      title="Accounts receivable"
      actions={
        onOpenPage ? (
          <Button size="sm" onClick={() => onOpenPage("receivables")}>
            Open Receivables
          </Button>
        ) : undefined
      }
    >
      <section className="dashboard-kpis" aria-label="Accounts receivable summary">
        <StatCard
          label="Overdue receivables"
          value={<Money cents={receivables.overdue_cents} tone="none" />}
          delta={
            receivables.overdue_count > 0
              ? `${receivables.overdue_count} overdue invoice${receivables.overdue_count === 1 ? "" : "s"}`
              : undefined
          }
          tone={receivables.overdue_count > 0 ? "negative" : "neutral"}
        />
        <StatCard
          label="Open receivables"
          value={<Money cents={receivables.open_cents} tone="none" />}
          delta={`${receivables.open_count} open invoice${receivables.open_count === 1 ? "" : "s"}`}
        />
        <StatCard label="Unmatched deposits" value={receivables.unmatched_deposit_count} />
      </section>
    </Card>
  );
}
