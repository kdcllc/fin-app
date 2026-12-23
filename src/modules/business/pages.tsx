/** Stable module-level wrappers that adapt the Business pages to the module page props. */
import { useMemo } from "react";
import type { ModulePageProps } from "../types";
import { BusinessReportsPage } from "../../pages/business/BusinessReportsPage";
import { BusinessSettingsPage } from "../../pages/business/BusinessSettingsPage";
import { CustomersPage } from "../../pages/business/CustomersPage";
import { DepositMatchingPage } from "../../pages/business/DepositMatchingPage";
import { EstimatesPage } from "../../pages/business/EstimatesPage";
import { InvoicesPage } from "../../pages/business/InvoicesPage";
import { ReceivablesPage } from "../../pages/business/ReceivablesPage";
import { TimeLogPage } from "../../pages/business/TimeLogPage";

export function InvoicesModulePage({ repos, onOpenPage, params, onCloseTab }: ModulePageProps) {
  const invoiceId = params?.invoiceId;
  const businessId = params?.businessId;
  return (
    <InvoicesPage
      repos={repos}
      onOpenPage={onOpenPage}
      focusInvoiceId={typeof invoiceId === "number" ? invoiceId : null}
      tabBusinessId={typeof businessId === "number" ? businessId : null}
      onCloseTab={onCloseTab}
    />
  );
}

export function EstimatesModulePage({ repos, onOpenPage }: ModulePageProps) {
  return <EstimatesPage repos={repos} onOpenPage={onOpenPage} />;
}

export function CustomersModulePage({ repos, onOpenPage }: ModulePageProps) {
  return <CustomersPage repos={repos} onOpenPage={onOpenPage} />;
}

export function TimeLogModulePage({ repos, onOpenPage }: ModulePageProps) {
  return <TimeLogPage repos={repos} onOpenPage={onOpenPage} />;
}

export function DepositMatchingModulePage({ repos, onOpenPage }: ModulePageProps) {
  return <DepositMatchingPage repos={repos} onOpenPage={onOpenPage} />;
}

export function ReceivablesModulePage({ repos, onOpenPage }: ModulePageProps) {
  return <ReceivablesPage repos={repos} onOpenPage={onOpenPage} />;
}

export function BusinessReportsModulePage({ repos, onOpenPage }: ModulePageProps) {
  return <BusinessReportsPage repos={repos} onOpenPage={onOpenPage} />;
}

export function BusinessSettingsModulePage({
  repos,
  onOpenPage,
  onModuleChanged,
  params,
}: ModulePageProps) {
  const businessId = params?.businessId;
  const tab = params?.businessTab;
  const focus = useMemo(
    () => (typeof businessId === "number" && typeof tab === "string" ? { businessId, tab } : null),
    [businessId, tab],
  );
  return (
    <BusinessSettingsPage
      repos={repos}
      onOpenPage={onOpenPage}
      onBusinessesChanged={onModuleChanged}
      focus={focus}
    />
  );
}
