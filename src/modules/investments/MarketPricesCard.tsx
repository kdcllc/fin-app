/**
 * Dashboard card "Market prices": a compact current-prices strip (held securities and the four
 * metal spots) with a link to Portfolio. Hidden without a brokerage.
 */
import { useEffect, useState } from "react";
import { Button, Card } from "../../components";
import type { ModuleSlotProps } from "../types";
import { CurrentPricesStrip } from "./CurrentPricesStrip";
import { hasBrokerage } from "./data";

export function MarketPricesCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (repos === undefined || repos.investmentAccounts === undefined) return;
    let cancelled = false;
    void hasBrokerage(repos)
      .then((has) => {
        if (!cancelled) setShow(has);
      })
      .catch(() => {
        if (!cancelled) setShow(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  if (!show || repos === undefined) return null;
  return (
    <Card
      title="Market prices"
      actions={
        onOpenPage ? (
          <Button size="sm" onClick={() => onOpenPage("investments-portfolio")}>
            Open Portfolio
          </Button>
        ) : undefined
      }
    >
      <CurrentPricesStrip
        repos={repos}
        section="all"
        compact
        onOpenSettings={
          onOpenPage
            ? () => onOpenPage("settings", { settingsTab: "settings-investments" })
            : undefined
        }
      />
    </Card>
  );
}
