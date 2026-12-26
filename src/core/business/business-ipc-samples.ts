/**
 * Canonical IPC samples. `tests/fixtures/business/*.json` equal `JSON.stringify(sample, null, 2)`
 * of these; the Rust tests deserialize the same fixtures, so both sides check one contract.
 */
import type {
  ArchivedInvoiceFile,
  ExistingInvoiceDocument,
  InvoiceArchiveError,
  InvoiceRenderSpec,
  StatementRenderSpec,
  TrackerReadError,
  TrackerWorkbook,
} from "./business-types";

/** A 1x1 transparent PNG. */
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

export const SAMPLE_RENDER_SPEC: InvoiceRenderSpec = {
  title: "Invoice",
  currency: "USD",
  business: {
    name: "Example Studio",
    addressLines: ["1 Sample Way", "Springfield, ST 00000"],
    email: "billing@example.test",
    phone: "555-0100",
    website: "https://example.test",
    taxId: "00-0000000",
    slogan: "Well made things",
    logoPngBase64: PNG_1X1_BASE64,
  },
  number: "20260001",
  issueDate: "2026-03-01",
  dueDate: "2026-03-31",
  customer: {
    name: "Sample Customer",
    company: "Sample Co",
    addressLines: ["2 Client Road", "Shelbyville, ST 00001"],
    emails: ["ap@sample.test", "owner@sample.test"],
    phone: "555-0101",
    externalId: "CUST-7",
  },
  periodStart: "2026-02-01",
  periodEnd: "2026-02-28",
  hourlyRateCents: 7500,
  lines: [
    {
      kind: "hourly",
      date: "2026-02-10",
      description: "Consulting",
      quantityMilli: 8500,
      unitPriceCents: 7500,
      amountCents: 63750,
      blank: false,
    },
    {
      kind: "item",
      date: "2026-02-15",
      description: "Setup fee",
      quantityMilli: 1000,
      unitPriceCents: 5000,
      amountCents: 5000,
      blank: false,
    },
  ],
  totalQuantityMilli: 9500,
  customFields: [{ label: "PO Number", value: "PO-123" }],
  subtotalCents: 68750,
  discountCents: 1000,
  discountLabel: "Loyalty discount",
  taxRateBp: 825,
  taxCents: 5569,
  totalCents: 73319,
  paidCents: 10000,
  balanceCents: 63319,
  paymentInstructions: "Wire to account 000",
  remitTo: "PO Box 1, Springfield",
  notes: "Net 30",
  termsText: "Late fees apply after 30 days.",
  thankYouMessage: "Thank you for your business!",
};

export const SAMPLE_ESTIMATE_RENDER_SPEC: InvoiceRenderSpec = {
  ...SAMPLE_RENDER_SPEC,
  title: "Estimate",
  number: "Q-20260001",
  paidCents: 0,
  balanceCents: 73319,
};

export const SAMPLE_STATEMENT_SPEC: StatementRenderSpec = {
  currency: "USD",
  asOf: "2026-04-15",
  business: SAMPLE_RENDER_SPEC.business,
  customer: SAMPLE_RENDER_SPEC.customer,
  openInvoices: [
    {
      number: "20260001",
      issueDate: "2026-03-01",
      dueDate: "2026-03-31",
      totalCents: 73319,
      paidCents: 10000,
      creditedCents: 0,
      balanceCents: 63319,
      daysOverdue: 15,
    },
    {
      number: "20260002",
      issueDate: "2026-04-01",
      dueDate: "2026-05-01",
      totalCents: 25000,
      paidCents: 0,
      creditedCents: 5000,
      balanceCents: 20000,
      daysOverdue: 0,
    },
  ],
  aging: [
    { label: "Current", amountCents: 20000 },
    { label: "1-30", amountCents: 63319 },
    { label: "31-60", amountCents: 0 },
    { label: "61-90", amountCents: 0 },
    { label: "90+", amountCents: 0 },
  ],
  recentPayments: [{ paidDate: "2026-03-20", invoiceNumber: "20260001", amountCents: 10000 }],
  paymentsSince: "2026-01-15",
  totalDueCents: 83319,
  paymentInstructions: "Wire to account 000",
  remitTo: "PO Box 1, Springfield",
};

export const SAMPLE_ARCHIVED_FILE: ArchivedInvoiceFile = {
  kind: "pdf",
  archivedPath: "/books/invoices/Sample Customer/2026/20260001.pdf",
  sha256: "0000000000000000000000000000000000000000000000000000000000000001",
  version: 2,
  deduplicated: false,
  specSha256: "0000000000000000000000000000000000000000000000000000000000000002",
};

export const SAMPLE_EXISTING_DOCUMENT: ExistingInvoiceDocument = {
  kind: "xlsx",
  specSha256: null,
  archivedPath: "/books/invoices/Sample Customer/2026/20260001.xlsx",
};

/** The `render-spec.json` fixture body. */
export const SAMPLE_RENDER_FIXTURE = {
  spec: SAMPLE_RENDER_SPEC,
  estimateSpec: SAMPLE_ESTIMATE_RENDER_SPEC,
  archived: SAMPLE_ARCHIVED_FILE,
  existing: SAMPLE_EXISTING_DOCUMENT,
};

export const SAMPLE_TRACKER_WORKBOOK: TrackerWorkbook = {
  fileSha256: "0000000000000000000000000000000000000000000000000000000000000003",
  sheets: [
    {
      name: "Tracker A",
      cells: [
        { row: 0, col: 0, kind: "string", text: "Date", isoDate: null, formula: null },
        { row: 0, col: 1, kind: "string", text: "Amount", isoDate: null, formula: null },
        { row: 1, col: 0, kind: "date", text: "3/1/2026", isoDate: "2026-03-01", formula: null },
        { row: 1, col: 1, kind: "number", text: "1250.5", isoDate: null, formula: null },
        { row: 2, col: 1, kind: "number", text: "2501", isoDate: null, formula: "B2*2" },
      ],
    },
    {
      name: "Tracker B",
      cells: [
        { row: 0, col: 0, kind: "bool", text: "TRUE", isoDate: null, formula: null },
        { row: 0, col: 1, kind: "error", text: "#DIV/0!", isoDate: null, formula: null },
      ],
    },
  ],
};

export const SAMPLE_IPC_ERRORS: { archive: InvoiceArchiveError[]; tracker: TrackerReadError[] } = {
  archive: [
    { kind: "no_book_open" },
    { kind: "io", message: "disk full" },
    { kind: "render", message: "pdf failed" },
    { kind: "invalid_logo" },
    { kind: "not_implemented" },
  ],
  tracker: [
    { kind: "missing_file", path: "/x/missing.xlsx" },
    { kind: "non_xlsx", path: "/x/file.csv" },
    { kind: "open_failed", path: "/x/a.xlsx", message: "corrupt" },
    { kind: "read_failed", path: "/x/a.xlsx", sheetName: "Tracker A", message: "bad cell" },
    { kind: "not_implemented" },
  ],
};
