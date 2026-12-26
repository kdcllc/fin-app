/**
 * QuickBooks customer list (`!CUST`) for the IIF export. Invoices and payments are not exported.
 *
 * - Header: NAME, COMPANYNAME, BADDR1..BADDR5, EMAIL, PHONE1 (QuickBooks' field name for the
 *   main phone number).
 * - NAME is unique (case-insensitive) and at most 41 characters (QuickBooks' limit). Tabs and
 *   line breaks become a space; ":" becomes "-" (QuickBooks reads ":" as a sub-customer).
 *   Businesses are walked in listing order; the first customer keeps its name. A later one with
 *   the same name becomes "Name (Business)"; if that is also taken, " 2", " 3", ... is appended.
 *   Truncation shortens the name part and keeps the suffix, so the result is stable.
 * - COMPANYNAME is `company`. BADDR1..BADDR4 are the first four non-empty address lines;
 *   BADDR5 is the fifth line with any further lines joined to it by ", ".
 * - EMAIL is the first address of `billing_emails` (split on commas, semicolons and whitespace);
 *   the others are dropped. PHONE1 is `phone`.
 * - Archived customers (and archived businesses) are included only with `includeArchived`.
 */
import type { Repositories } from "../index";
import type { IifExtraBlocks } from "../export/types";

export const QB_NAME_LIMIT = 41;

export interface IifCustomersOptions {
  /** Include archived customers and businesses. Default false. */
  includeArchived?: boolean;
}

const HEADER = [
  "!CUST",
  "NAME",
  "COMPANYNAME",
  "BADDR1",
  "BADDR2",
  "BADDR3",
  "BADDR4",
  "BADDR5",
  "EMAIL",
  "PHONE1",
];

function clean(value: string | null | undefined): string {
  return (value ?? "")
    .replace(/[\t\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fit(base: string, suffix: string): string {
  const room = QB_NAME_LIMIT - suffix.length;
  return `${base.slice(0, Math.max(room, 0)).trimEnd()}${suffix}`;
}

function addressLines(address: string | null): string[] {
  const lines = (address ?? "")
    .split(/\r\n|\r|\n/)
    .map(clean)
    .filter((l) => l !== "");
  const out = lines.slice(0, 4);
  if (lines.length > 4) out.push(lines.slice(4).join(", "));
  while (out.length < 5) out.push("");
  return out;
}

function firstEmail(emails: string | null): string {
  return (emails ?? "").split(/[,;\s]+/).find((e) => e !== "") ?? "";
}

export async function buildIifCustomers(
  repos: Repositories,
  options: IifCustomersOptions = {},
): Promise<IifExtraBlocks> {
  const includeArchived = options.includeArchived ?? false;
  const used = new Set<string>();
  const rows: string[][] = [];
  const businesses = await repos.businesses.listBusinesses(includeArchived);
  for (const business of businesses) {
    const customers = await repos.businesses.listCustomers(business.id, includeArchived);
    for (const c of customers) {
      const base = clean(c.name).replace(/:/g, "-");
      let name = fit(base, "");
      if (used.has(name.toLowerCase())) {
        const tagged = ` (${clean(business.name).replace(/:/g, "-")})`;
        name = fit(base, tagged);
        for (let n = 2; used.has(name.toLowerCase()); n++) name = fit(base + tagged, ` ${n}`);
      }
      used.add(name.toLowerCase());
      const addr = addressLines(c.address);
      rows.push([
        "CUST",
        name,
        clean(c.company),
        ...addr,
        firstEmail(c.billing_emails),
        clean(c.phone),
      ]);
    }
  }
  return {
    lists: rows.length > 0 ? [{ header: HEADER, rows }] : [],
    notes: [rows.length === 1 ? "1 customer exported" : `${rows.length} customers exported`],
  };
}
