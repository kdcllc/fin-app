/**
 * Settings section body: turns the Investments module on by adding a brokerage account; with a
 * brokerage, also this computer's Live prices settings.
 */
import { useEffect, useState } from "react";
import { Button, Card } from "../../components";
import type { ModuleSlotProps } from "../types";
import { hasBrokerage } from "./data";
import { LivePricesSettings } from "./LivePricesSettings";

export function InvestmentsSettingsCard({ repos, onOpenPage }: ModuleSlotProps) {
  // null while loading or after a failed read.
  const [active, setActive] = useState<boolean | null>(null);

  useEffect(() => {
    if (repos === undefined) return;
    let cancelled = false;
    void hasBrokerage(repos)
      .then((on) => {
        if (!cancelled) setActive(on);
      })
      .catch(() => {
        if (!cancelled) setActive(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  return (
    <Card title="Investments">
      <div className="settings-stack">
        <p className="settings-note">
          {active === true
            ? "Brokerage accounts, holdings and prices are on the Portfolio page."
            : "Investments are off until you add a brokerage account."}
        </p>
        {onOpenPage !== undefined && (
          <div className="settings-actions">
            {active === true ? (
              <Button variant="secondary" onClick={() => onOpenPage("investments-portfolio")}>
                Open Portfolio
              </Button>
            ) : (
              <Button
                variant="primary"
                onClick={() => onOpenPage("investments-portfolio", { setup: true })}
              >
                Add brokerage account
              </Button>
            )}
          </div>
        )}
        {active === true && <LivePricesSettings />}
      </div>
    </Card>
  );
}
