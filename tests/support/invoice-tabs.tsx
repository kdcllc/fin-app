/**
 * Test host for the Invoices page that mirrors the shell's tabs: an `openInTab` request from the
 * list shows that invoice in a second, closable InvoicesPage and hides the list (as the shell
 * hides the pinned tab panel), so list -> invoice -> back flows run without the whole App.
 */
import React from "react";
import type { Repositories } from "../../src/core";
import type { BusinessPageProps } from "../../src/modules/business/page-props";
import { InvoicesPage } from "../../src/modules/business/pages/InvoicesPage";

type OpenPage = BusinessPageProps["onOpenPage"];

export function InvoicesWithTabs({
  repos,
  onOpenPage = () => {},
}: {
  repos: Repositories;
  onOpenPage?: OpenPage;
}) {
  const [tab, setTab] = React.useState<{ invoiceId: number; businessId: number | null } | null>(
    null,
  );
  const open: OpenPage = (id, opts) => {
    if (opts === undefined) onOpenPage(id);
    else onOpenPage(id, opts);
    if (id === "invoices" && opts?.openInTab !== undefined && opts.invoiceId !== undefined) {
      setTab({ invoiceId: opts.invoiceId, businessId: opts.businessId ?? null });
    }
  };
  return (
    <>
      <div hidden={tab !== null}>
        <InvoicesPage repos={repos} onOpenPage={open} />
      </div>
      {tab !== null && (
        <InvoicesPage
          key={tab.invoiceId}
          repos={repos}
          onOpenPage={open}
          focusInvoiceId={tab.invoiceId}
          tabBusinessId={tab.businessId}
          onCloseTab={() => setTab(null)}
        />
      )}
    </>
  );
}
