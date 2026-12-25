/** Page ids and props of the Business pages; types only, so the pages need no shell import. */
import type { Repositories } from "../../core";

/** The eight Business page ids, plus the core page ids Business navigates to. */
export type BusinessPageId =
  | "invoices"
  | "estimates"
  | "customers"
  | "time-log"
  | "deposit-matching"
  | "receivables"
  | "business-reports"
  | "business-settings"
  | "settings";

/** Props shared by the Business pages (Invoices, Estimates, Customers, Time Log, Deposits & Matching, Receivables, Business Reports). */
export interface BusinessPageProps {
  repos: Repositories;
  onOpenPage: (
    id: BusinessPageId,
    opts?: {
      invoiceId?: number;
      settingsTab?: string;
      businessId?: number;
      businessTab?: string;
      /** Open the page in its own tab, one per key (see `ModulePageProps.onCloseTab`). */
      openInTab?: { key: string; label: string };
    },
  ) => void;
  focusInvoiceId?: number | null;
}
