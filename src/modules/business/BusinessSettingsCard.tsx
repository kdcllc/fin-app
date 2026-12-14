/** Settings section body: the Business card linking to Business settings. */
import { useEffect, useState } from "react";
import { Button, Card } from "../../components";
import { listBusinesses } from "../../core";
import type { ModuleSlotProps } from "../types";

export function BusinessSettingsCard({ repos, onOpenPage }: ModuleSlotProps) {
  // null while loading or after a failed read; archived counts businesses hidden from the pickers.
  const [counts, setCounts] = useState<{ active: number; archived: number } | null>(null);

  useEffect(() => {
    if (repos === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await listBusinesses(repos, { includeArchived: true });
        const archived = list.filter((b) => b.archived === true).length;
        if (!cancelled) setCounts({ active: list.length - archived, archived });
      } catch {
        // Partial repos or a failed read: keep the neutral "moved" copy.
        if (!cancelled) setCounts(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const noBusiness = counts !== null && counts.active === 0 && counts.archived === 0;
  const onlyArchived = counts !== null && counts.active === 0 && counts.archived > 0;
  const many = counts !== null && counts.archived > 1;
  const note = noBusiness
    ? "Invoicing is off until you add a business."
    : onlyArchived
      ? `Invoicing is off because your ${many ? "businesses are" : "business is"} archived. Unarchive ${many ? "one" : "it"} in Business settings, or add a new one.`
      : "Business profile, invoice numbering and templates moved to Business settings.";

  return (
    <Card title="Business">
      <div className="settings-stack">
        <p className="settings-note">{note}</p>
        {onOpenPage !== undefined && (
          <div className="settings-actions">
            <Button
              variant={noBusiness || onlyArchived ? "primary" : "secondary"}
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
