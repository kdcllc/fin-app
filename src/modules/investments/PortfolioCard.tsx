/**
 * Dashboard card: portfolio market value and unrealized gain; hidden without a brokerage. With
 * live prices on, one line counts the held prices that are out of date.
 */
import { useEffect, useState } from "react";
import { Button, Card, Money, StatCard } from "../../components";
import { holdings, localToday, type Commodity } from "../../core";
import type { ModuleSlotProps } from "../types";
import { gainPercent, hasBrokerage } from "./data";
import { freshnessById, useLivePrices } from "./live-prices";

interface Summary {
  valueCents: number;
  basisCents: number;
  gainCents: number;
  unpriced: number;
  /** Held commodities (distinct), for the stale count. */
  held: Commodity[];
}

export function PortfolioCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const live = useLivePrices().enabled === true;
  const [staleCount, setStaleCount] = useState(0);

  useEffect(() => {
    if (repos === undefined || repos.investmentAccounts === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!(await hasBrokerage(repos))) return;
        const s: Summary = { valueCents: 0, basisCents: 0, gainCents: 0, unpriced: 0, held: [] };
        for (const p of await holdings(repos, { asOf: localToday() })) {
          if (p.quantity !== 0) s.held.push(p.commodity);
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

  useEffect(() => {
    if (!live || repos === undefined || summary === null || summary.held.length === 0) return;
    let cancelled = false;
    void freshnessById(repos, summary.held, new Date())
      .then((m) => {
        if (!cancelled) setStaleCount([...m.values()].filter((v) => v === "stale").length);
      })
      .catch(() => {
        if (!cancelled) setStaleCount(0);
      });
    return () => {
      cancelled = true;
    };
  }, [repos, summary, live]);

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
      {live && staleCount > 0 && (
        <p className="investments-note" role="status">
          {staleCount === 1 ? "1 price is out of date" : `${staleCount} prices are out of date`}
        </p>
      )}
    </Card>
  );
}
