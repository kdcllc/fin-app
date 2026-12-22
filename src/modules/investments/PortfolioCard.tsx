/** Dashboard card: portfolio market value and unrealized gain; hidden without a brokerage. */
import { useEffect, useState } from "react";
import { Button, Card, Money, StatCard } from "../../components";
import { holdings, localToday } from "../../core";
import type { ModuleSlotProps } from "../types";
import { gainPercent, hasBrokerage } from "./data";

interface Summary {
  valueCents: number;
  basisCents: number;
  gainCents: number;
  unpriced: number;
}

export function PortfolioCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [summary, setSummary] = useState<Summary | null>(null);

  useEffect(() => {
    if (repos === undefined || repos.investmentAccounts === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!(await hasBrokerage(repos))) return;
        const s: Summary = { valueCents: 0, basisCents: 0, gainCents: 0, unpriced: 0 };
        for (const p of await holdings(repos, { asOf: localToday() })) {
          if (p.marketValueCents === null) {
            if (p.quantity !== 0) s.unpriced += 1;
            continue;
          }
          s.valueCents += p.marketValueCents;
          s.basisCents += p.costBasisCents;
          s.gainCents += p.unrealizedGainCents ?? 0;
        }
        if (!cancelled) setSummary(s);
      } catch {
        // Partial repositories or a failed read: hide the card, no error UI.
        if (!cancelled) setSummary(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  if (summary === null) return null;
  const pct = gainPercent(summary.gainCents, summary.basisCents);
  return (
    <Card
      title="Portfolio"
      actions={
        onOpenPage ? (
          <Button size="sm" onClick={() => onOpenPage("investments-portfolio")}>
            Open Portfolio
          </Button>
        ) : undefined
      }
    >
      <section className="dashboard-kpis" aria-label="Portfolio summary">
        <StatCard
          label="Market value"
          value={<Money cents={summary.valueCents} tone="none" />}
          delta={
            summary.unpriced > 0
              ? `${summary.unpriced} holding${summary.unpriced === 1 ? "" : "s"} without a price`
              : undefined
          }
        />
        <StatCard
          label="Unrealized gain"
          value={<Money cents={summary.gainCents} />}
          delta={pct ?? undefined}
        />
      </section>
    </Card>
  );
}
