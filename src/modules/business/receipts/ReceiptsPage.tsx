/**
 * Receipts page: the receipt library (add, review, link to the transaction it documents) and,
 * per business, the expenses that still have no receipt.
 */
import { useEffect, useState } from "react";
import { listBusinesses, type Business } from "../../../core";
import { InlineAlert, PageHeader, TabPanel, Tabs } from "../../../components";
import type { ModulePageProps } from "../../types";
import { MissingReceiptsTab } from "./MissingReceiptsTab";
import { ReceiptsTab } from "./ReceiptsTab";

const TABS = [
  { id: "library", label: "Receipts" },
  { id: "missing", label: "Missing Receipts" },
];

export function ReceiptsPage({ repos, onOpenPage }: ModulePageProps) {
  const [tab, setTab] = useState("library");
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped after a receipt is added from the Missing tab so the library reloads.
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = (await listBusinesses(repos)).filter((b) => !b.archived);
        if (!cancelled) setBusinesses(list);
      } catch (e) {
        if (cancelled) return;
        setBusinesses([]);
        setError(`Could not load businesses: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  return (
    <section className="page receipts-page">
      <PageHeader
        title="Receipts"
        subtitle="Keep the receipt behind each expense. Business receipts back up your deductions; link each one to the transaction it documents."
      />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      <Tabs
        aria-label="Receipts views"
        idPrefix="receipts"
        tabs={TABS}
        selectedId={tab}
        onSelect={setTab}
      />
      <TabPanel idPrefix="receipts" id="library" selected={tab === "library"}>
        {businesses !== null && (
          <ReceiptsTab
            repos={repos}
            businesses={businesses}
            version={version}
            onOpenPage={onOpenPage}
          />
        )}
      </TabPanel>
      <TabPanel idPrefix="receipts" id="missing" selected={tab === "missing"}>
        {businesses !== null && (
          <MissingReceiptsTab
            repos={repos}
            businesses={businesses}
            onAdded={() => setVersion((v) => v + 1)}
            onOpenPage={onOpenPage}
          />
        )}
      </TabPanel>
    </section>
  );
}
