/**
 * The reviewed data-broker catalog overlay (`privacy_catalog_brokers`, migration 0045) layered
 * over the shipped list, and the history of catalog refreshes (`privacy_catalog_refreshes`).
 * A stored row that no longer parses is an error, never silently dropped. Planning and
 * validating a refresh lives in `data-broker-catalog-refresh.ts`; this file only stores.
 */
import type { Database } from "../../db";
import type { CatalogOverlayRow, CatalogRefreshRecord } from "../data-broker-catalog-refresh";
import { parseBroker } from "../data-broker-types";

export interface PrivacyCatalogRepo {
  /** Every overlay row, by id. */
  list(): Promise<CatalogOverlayRow[]>;
  /** The newest refresh record, or null when none was applied. */
  lastRefresh(): Promise<CatalogRefreshRecord | null>;
  /** Upsert every row and insert the record in one transaction (all or nothing). */
  applyRefresh(
    rows: readonly CatalogOverlayRow[],
    record: Omit<CatalogRefreshRecord, "id">,
  ): Promise<void>;
}

interface StoredRow {
  id: string;
  name: string;
  domain: string;
  kind: string;
  privacy_email: string | null;
  opt_out_url: string | null;
  mail_domain: string | null;
  tier: string;
  default_off: number;
  hurdles: string;
  aliases: string;
  status: string;
  updated_at: string;
}

interface StoredRefresh {
  id: number;
  applied_at: string;
  source_url: string;
  registry_dates: string;
  added: number;
  removed: number;
  changed: number;
  reactivated: number;
  unchanged: number;
  skipped: number;
}

const ROW_COLUMNS =
  "id, name, domain, kind, privacy_email, opt_out_url, mail_domain, tier, default_off, hurdles, aliases, status, updated_at";
const REFRESH_COLUMNS =
  "id, applied_at, source_url, registry_dates, added, removed, changed, reactivated, unchanged, skipped";

/** Parse a JSON column; the error names the column, never the stored text. */
function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what}: stored value is not valid JSON`);
  }
}

function toOverlayRow(r: StoredRow): CatalogOverlayRow {
  const where = "privacy_catalog_brokers";
  const broker = parseBroker(
    {
      id: r.id,
      name: r.name,
      domain: r.domain,
      kind: r.kind,
      privacy_email: r.privacy_email,
      opt_out_url: r.opt_out_url,
      mail_domain: r.mail_domain,
      tier: r.tier,
      default_off: r.default_off === 1,
      hurdles: parseJson(r.hurdles, `${where}.hurdles`),
      aliases: parseJson(r.aliases, `${where}.aliases`),
    },
    where,
  );
  if (r.status !== "active" && r.status !== "unregistered") {
    throw new Error(`${where}.status: not allowed`);
  }
  return { ...broker, status: r.status, updated_at: r.updated_at };
}

function toRefreshRecord(r: StoredRefresh): CatalogRefreshRecord {
  const d = parseJson(r.registry_dates, "privacy_catalog_refreshes.registry_dates");
  if (typeof d !== "object" || d === null || Array.isArray(d)) {
    throw new Error("privacy_catalog_refreshes.registry_dates: must be an object");
  }
  const o = d as Record<string, unknown>;
  for (const k of ["ca", "or", "tx"]) {
    if (typeof o[k] !== "string") {
      throw new Error(`privacy_catalog_refreshes.registry_dates.${k}: must be text`);
    }
  }
  return {
    id: r.id,
    applied_at: r.applied_at,
    source_url: r.source_url,
    registry_dates: { ca: o.ca as string, or: o.or as string, tx: o.tx as string },
    added: r.added,
    removed: r.removed,
    changed: r.changed,
    reactivated: r.reactivated,
    unchanged: r.unchanged,
    skipped: r.skipped,
  };
}

export function createPrivacyCatalogRepo(db: Database): PrivacyCatalogRepo {
  return {
    async list() {
      const rows = await db.select<StoredRow>(
        `SELECT ${ROW_COLUMNS} FROM privacy_catalog_brokers ORDER BY id`,
      );
      return rows.map(toOverlayRow);
    },

    async lastRefresh() {
      const rows = await db.select<StoredRefresh>(
        `SELECT ${REFRESH_COLUMNS} FROM privacy_catalog_refreshes ORDER BY id DESC LIMIT 1`,
      );
      return rows[0] === undefined ? null : toRefreshRecord(rows[0]);
    },

    async applyRefresh(rows, record) {
      await db.batch([
        ...rows.map((row) => ({
          sql: `INSERT INTO privacy_catalog_brokers (${ROW_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name, domain = excluded.domain, kind = excluded.kind,
                  privacy_email = excluded.privacy_email, opt_out_url = excluded.opt_out_url,
                  mail_domain = excluded.mail_domain, tier = excluded.tier,
                  default_off = excluded.default_off, hurdles = excluded.hurdles,
                  aliases = excluded.aliases, status = excluded.status,
                  updated_at = excluded.updated_at`,
          params: [
            row.id,
            row.name,
            row.domain,
            row.kind,
            row.privacy_email,
            row.opt_out_url,
            row.mail_domain,
            row.tier,
            row.default_off ? 1 : 0,
            JSON.stringify(row.hurdles),
            JSON.stringify(row.aliases),
            row.status,
            row.updated_at,
          ],
        })),
        {
          sql: `INSERT INTO privacy_catalog_refreshes
                  (applied_at, source_url, registry_dates, added, removed, changed, reactivated, unchanged, skipped)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            record.applied_at,
            record.source_url,
            JSON.stringify(record.registry_dates),
            record.added,
            record.removed,
            record.changed,
            record.reactivated,
            record.unchanged,
            record.skipped,
          ],
        },
      ]);
    },
  };
}
