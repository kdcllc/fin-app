/**
 * Refreshing the data-broker catalog from the upstream list (contract). Types, constants and
 * signatures are frozen for the planner and the review dialog; the bodies come with the core
 * refresh task. Upstream content is untrusted data: validated, never followed.
 */
import type { Repositories } from "./index";
import type { Broker } from "./data-broker-types";

/** The one upstream address (the Rust command fetches exactly this; it is never a parameter). */
export const CATALOG_SOURCE_URL =
  "https://raw.githubusercontent.com/gary23w/f-ck_data_brokers/main/src/fuck_data_brokers/data/brokers.json";

export type CatalogStatus = "active" | "unregistered";

/** A broker of the book's overlay: the catalog fields plus whether it is still registered. */
export type CatalogOverlayRow = Broker & {
  readonly status: CatalogStatus;
  readonly updated_at: string;
};

export interface CatalogRegistryDates {
  readonly ca: string;
  readonly or: string;
  readonly tx: string;
}

/** One applied refresh, as kept in the book. */
export interface CatalogRefreshRecord {
  readonly id: number;
  readonly applied_at: string;
  readonly source_url: string;
  readonly registry_dates: CatalogRegistryDates;
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly reactivated: number;
  readonly unchanged: number;
  readonly skipped: number;
}

export type UpstreamOutcomeKind =
  "added" | "changed" | "reactivated" | "unchanged" | "merged" | "skipped";

/** What happened to one upstream registry row (one per row; none disappears silently). */
export interface UpstreamOutcome {
  readonly upstream_id: string;
  readonly name: string;
  readonly outcome: UpstreamOutcomeKind;
  readonly broker_id: string | null;
  readonly reason: string | null;
}

/** Upstream rows outside the three registries, counted per `source` value. */
export interface NotRegistryCount {
  readonly source: string;
  readonly count: number;
}

export interface CatalogContact {
  readonly privacy_email: string | null;
  readonly opt_out_url: string | null;
}

export interface CatalogChange {
  readonly kind: "added" | "removed" | "changed" | "reactivated";
  /** The new mailbox is on a host other than the broker's domain. */
  readonly mailbox_off_domain: boolean;
  readonly broker_id: string;
  readonly name: string;
  readonly before: CatalogContact | null;
  readonly after: CatalogContact | null;
  /** Ticked by default in the review. */
  readonly default_selected: boolean;
}

export interface CatalogRefreshCounts {
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly reactivated: number;
  readonly unchanged: number;
  readonly merged: number;
  readonly skipped: number;
  readonly not_registry: number;
}

export interface CatalogRefreshPlan {
  readonly source_url: string;
  readonly registry_dates: CatalogRegistryDates;
  readonly changes: readonly CatalogChange[];
  readonly outcomes: readonly UpstreamOutcome[];
  readonly not_registry: readonly NotRegistryCount[];
  readonly counts: CatalogRefreshCounts;
}

export type CatalogRefreshErrorCode = "shape" | "missing_registry" | "too_small";

/** The upstream file cannot be used; nothing is staged. */
export class CatalogRefreshError extends Error {
  readonly code: CatalogRefreshErrorCode;

  constructor(code: CatalogRefreshErrorCode, message: string) {
    super(message);
    this.name = "CatalogRefreshError";
    this.code = code;
  }
}

/**
 * Turn the upstream body into a plan against the current catalog. Throws `CatalogRefreshError`
 * (`shape`, `missing_registry`, `too_small`).
 */
export function planCatalogRefresh(
  _body: string,
  _current: readonly Broker[],
  _unregistered: ReadonlySet<string>,
  _now: Date,
): CatalogRefreshPlan {
  throw new Error("not implemented");
}

/** Write the ticked changes and the refresh record in one transaction. */
export async function applyCatalogRefresh(
  _repos: Repositories,
  _plan: CatalogRefreshPlan,
  _selectedBrokerIds: ReadonlySet<string>,
  _now: Date,
): Promise<CatalogRefreshRecord> {
  throw new Error("not implemented");
}

/** Fetch the upstream body and plan the refresh (nothing is written). */
export async function refreshCatalog(
  _repos: Repositories,
  _fetchBody: () => Promise<string>,
  _now: Date,
): Promise<CatalogRefreshPlan> {
  throw new Error("not implemented");
}
