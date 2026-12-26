/**
 * Pure helpers and constants for the business editor: defaults for a new business, tab ids,
 * legal structure / tax treatment choices and the account filter. No React, no SQL.
 */
import {
  EMAIL_PLACEHOLDERS,
  formatBpAsPercent,
  formatCentsDecimal,
  type Business,
  type EmailTemplateKind,
  type LateFeeKind,
  type LedgerAccount,
  type LegalStructure,
  type TaxTreatment,
} from "../../../../core";

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "invalid_logo") {
    return "Choose a PNG image of 1 MB or less.";
  }
  return String(e);
}

export function blankToNull(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

/** A not-yet-saved business, used only for the numbering preview and form defaults. */
export const NEW_BUSINESS_DEFAULTS: Business = {
  id: 0,
  name: "",
  legal_name: null,
  address: null,
  email: null,
  phone: null,
  website: null,
  tax_id: null,
  slogan: null,
  logo_png_base64: null,
  payment_terms_days: 30,
  payment_instructions: null,
  remit_to: null,
  default_notes: null,
  thank_you_message: "Thank you for your business!",
  number_pattern: "{YYYY}{SEQ:4}",
  next_seq: 1,
  seq_reset_yearly: true,
  seq_year: null,
  credit_number_pattern: "CN-{YYYY}{SEQ:4}",
  credit_next_seq: 1,
  credit_seq_year: null,
  default_tax_rate_bp: 0,
  currency: "USD",
  is_default: false,
  archived: false,
  created_at: "",
  updated_at: "",
  estimate_number_pattern: "Q-{YYYY}{SEQ:4}",
  estimate_next_seq: 1,
  estimate_seq_year: null,
  estimate_valid_days: 30,
  invoice_email_subject: null,
  invoice_email_body: null,
  reminder_email_subject: null,
  reminder_email_body: null,
  estimate_email_subject: null,
  estimate_email_body: null,
  late_fee_kind: "none",
  late_fee_value: 0,
  late_fee_after_days: 30,
  seq_scope: "business",
  legal_structure: null,
  tax_treatment: null,
};

export const EMAIL_KINDS: readonly { kind: EmailTemplateKind; label: string }[] = [
  { kind: "invoice", label: "Invoice" },
  { kind: "reminder", label: "Reminder" },
  { kind: "estimate", label: "Estimate" },
];

export type EmailDrafts = Record<EmailTemplateKind, { subject: string; body: string }>;

/**
 * Placeholders written in `text` that are neither built-in nor one of `customKeys` (the custom
 * field keys); a warning only, never blocks saving.
 */
export function unknownPlaceholders(text: string, customKeys: Iterable<string> = []): string[] {
  const known = new Set<string>([...EMAIL_PLACEHOLDERS, ...customKeys]);
  const found = new Set<string>();
  for (const match of text.matchAll(/\{([^{}\s]+)\}/g)) {
    if (!known.has(match[1])) found.add(`{${match[1]}}`);
  }
  return [...found];
}

export function lateFeeValueText(kind: LateFeeKind, value: number): string {
  if (kind === "percent") return formatBpAsPercent(value);
  if (kind === "flat") return formatCentsDecimal(value);
  return "";
}

// ---------------------------------------------------------------- tabs

export const EDITOR_TABS_PREFIX = "business-editor";

export type EditorTabId =
  "profile" | "tax" | "invoices" | "email" | "late" | "custom" | "categories";

export const EDITOR_TABS: readonly { id: EditorTabId; label: string }[] = [
  { id: "profile", label: "Profile" },
  { id: "tax", label: "Tax & accounts" },
  { id: "invoices", label: "Invoices & estimates" },
  { id: "email", label: "Email" },
  { id: "late", label: "Late fees" },
  { id: "custom", label: "Custom fields" },
  { id: "categories", label: "Categories" },
];

/** First tab (in tab order) that has an error, or null. */
export function firstErrorTab(tabsWithErrors: ReadonlySet<EditorTabId>): EditorTabId | null {
  return EDITOR_TABS.find((t) => tabsWithErrors.has(t.id))?.id ?? null;
}

// ---------------------------------------------------------------- tax

export const LEGAL_STRUCTURE_OPTIONS: readonly { value: LegalStructure; label: string }[] = [
  { value: "sole_proprietor", label: "Sole proprietor / DBA" },
  { value: "single_member_llc", label: "Single-member LLC" },
  { value: "multi_member_llc", label: "Multi-member LLC" },
  { value: "partnership", label: "Partnership" },
  { value: "corporation", label: "Corporation" },
];

export const TAX_TREATMENT_LABELS: Record<TaxTreatment, string> = {
  schedule_c: "Sole proprietor (Schedule C)",
  form_1065: "Partnership (Form 1065)",
  form_1120s: "S corporation (Form 1120-S)",
  form_1120: "C corporation (Form 1120)",
};

// ---------------------------------------------------------------- accounts

const BUSINESS_ACCOUNT_SUBTYPES: readonly string[] = [
  "bank",
  "savings",
  "cash",
  "credit_card",
  "loan",
];

/** Whether an account can be offered as a business account (open, real, a money account). */
export function isOfferedBusinessAccount(a: LedgerAccount): boolean {
  return (
    (a.type === "ASSET" || a.type === "LIABILITY") &&
    !a.placeholder &&
    !a.archived &&
    a.subtype !== null &&
    BUSINESS_ACCOUNT_SUBTYPES.includes(a.subtype)
  );
}

/** Chip labels for chosen accounts that are not offered (closed or no longer eligible). */
export function chosenAccountLabels(
  chosen: readonly string[],
  accounts: readonly LedgerAccount[],
  offered: ReadonlySet<string>,
): Record<string, string> {
  const byId = new Map(accounts.map((a) => [String(a.id), a]));
  const labels: Record<string, string> = {};
  for (const id of chosen) {
    if (offered.has(id)) continue;
    const a = byId.get(id);
    if (a) labels[id] = a.archived ? `${a.name} (closed)` : a.name;
  }
  return labels;
}
