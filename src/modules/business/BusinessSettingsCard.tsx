/** Settings section body: the Business card linking to Business settings. */
import { useEffect, useState } from "react";
import { Button, Card } from "../../components";
import { listBusinesses } from "../../core";
import type { ModuleSlotProps } from "../types";

export function BusinessSettingsCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [businessCount, setBusinessCount] = useState<number | null>(null);

  useEffect(() => {
    if (repos === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await listBusinesses(repos);
        if (!cancelled) setBusinessCount(list.length);
      } catch {
        // Partial repos or a failed read: keep the neutral "moved" copy.
        if (!cancelled) setBusinessCount(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const noBusiness = businessCount === 0;

  return (
    <Card title="Business">
      <div className="settings-stack">
        <p className="settings-note">
          {noBusiness
            ? "Invoicing is off until you add a business."
            : "Business profile, invoice numbering and templates moved to Business settings."}
        </p>
        {onOpenPage !== undefined && (
          <div className="settings-actions">
            <Button
              variant={noBusiness ? "primary" : "secondary"}
              onClick={() => onOpenPage("business-settings")}
            >
              {noBusiness ? "Set up your business" : "Open Business settings"}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
