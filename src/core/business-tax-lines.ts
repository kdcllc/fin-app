/**
 * Business legal structures, their allowed tax treatments, and the year-aware lines of the
 * IRS forms used for the business tax line report. Pure: no SQL, no I/O.
 *
 * Line numbers for 2022-2026 were read from the IRS forms; a year outside that range uses the
 * nearest supported year (see `lineYear`). The report is a worksheet, not a tax return.
 */
import type { LegalStructure, TaxTreatment } from "./business-types";

export type BusinessTaxLineKind = "income" | "cogs" | "expense";

const ALLOWED: Record<LegalStructure, TaxTreatment[]> = {
  sole_proprietor: ["schedule_c"],
  single_member_llc: ["schedule_c", "form_1120s", "form_1120"],
  multi_member_llc: ["form_1065", "form_1120s", "form_1120"],
  partnership: ["form_1065"],
  corporation: ["form_1120", "form_1120s"],
};

export function allowedTaxTreatments(structure: LegalStructure): TaxTreatment[] {
  return [...ALLOWED[structure]];
}

export function defaultTaxTreatment(structure: LegalStructure): TaxTreatment {
  return ALLOWED[structure][0];
}

const FORM_LABELS: Record<TaxTreatment, string> = {
  schedule_c: "Schedule C (Form 1040)",
  form_1065: "Form 1065",
  form_1120s: "Form 1120-S",
  form_1120: "Form 1120",
};

export function taxFormLabel(treatment: TaxTreatment): string {
  return FORM_LABELS[treatment];
}

export const FIRST_LINE_YEAR = 2022;
export const LAST_LINE_YEAR = 2026;

/** The last edition of each form whose line numbers were confirmed against the IRS form. */
const LAST_CONFIRMED_YEAR: Record<TaxTreatment, number> = {
  schedule_c: 2026,
  form_1065: 2026,
  form_1120s: 2025,
  form_1120: 2025,
};

export function lastConfirmedYear(treatment: TaxTreatment): number {
  return LAST_CONFIRMED_YEAR[treatment];
}

/**
 * The edition year whose line numbers are used, and whether it is the requested year. The form's
 * own last confirmed edition bounds the range.
 */
export function lineYear(year: number, treatment: TaxTreatment): { year: number; exact: boolean } {
  const last = LAST_CONFIRMED_YEAR[treatment];
  const used = Math.min(last, Math.max(FIRST_LINE_YEAR, year));
  return { year: used, exact: used === year };
}

export interface BusinessTaxLineDef {
  /** Stable key, prefixed with the form, e.g. `schedule_c.advertising`. */
  key: string;
  label: string;
  kind: BusinessTaxLineKind;
  /** True for a returns line: shown as a positive amount that reduces income. */
  reduces_income: boolean;
  /** Schedule C tax line codes (`tax_lines.code`) that map to this line on this form. */
  codes: string[];
  /** The catch-all line of a non-Schedule-C form for expense codes with no line of their own. */
  fallback: boolean;
  /** The line number for the year, or null when the line is not on the form that year. */
  lineNumber(year: number): string | null;
}

type Numbering = string | null | [fromYear: number, line: string | null][];

interface Spec {
  name: string;
  label: string;
  kind: BusinessTaxLineKind;
  line: Numbering;
  codes?: string[];
  returns?: boolean;
  fallback?: boolean;
}

function makeDefs(prefix: TaxTreatment, specs: Spec[]): BusinessTaxLineDef[] {
  return specs.map((s) => ({
    key: `${prefix}.${s.name}`,
    label: s.label,
    kind: s.kind,
    reduces_income: s.returns === true,
    codes: s.codes ?? [],
    fallback: s.fallback === true,
    lineNumber(year: number): string | null {
      if (!Array.isArray(s.line)) return s.line;
      const used = lineYear(year, prefix).year;
      let current: string | null = null;
      for (const [from, line] of s.line) if (from <= used) current = line;
      return current;
    },
  }));
}

const inc = "income" as const;
const exp = "expense" as const;

const SCHEDULE_C = makeDefs("schedule_c", [
  {
    name: "gross_receipts",
    label: "Gross receipts or sales",
    kind: inc,
    line: "1",
    codes: ["SCH_C_GROSS_RECEIPTS"],
  },
  { name: "returns", label: "Returns and allowances", kind: inc, line: "2", returns: true },
  { name: "other_income", label: "Other income", kind: inc, line: "6" },
  { name: "cogs", label: "Cost of goods sold", kind: "cogs", line: "4" },
  { name: "advertising", label: "Advertising", kind: exp, line: "8", codes: ["SCH_C_ADVERTISING"] },
  {
    name: "car_truck",
    label: "Car and truck expenses",
    kind: exp,
    line: "9",
    codes: ["SCH_C_CAR_TRUCK"],
  },
  {
    name: "commissions",
    label: "Commissions and fees",
    kind: exp,
    line: "10",
    codes: ["SCH_C_COMMISSIONS"],
  },
  {
    name: "contract_labor",
    label: "Contract labor",
    kind: exp,
    line: "11",
    codes: ["SCH_C_CONTRACT_LABOR"],
  },
  { name: "depletion", label: "Depletion", kind: exp, line: "12" },
  { name: "depreciation", label: "Depreciation and section 179", kind: exp, line: "13" },
  { name: "employee_benefits", label: "Employee benefit programs", kind: exp, line: "14" },
  {
    name: "insurance",
    label: "Insurance (other than health)",
    kind: exp,
    line: "15",
    codes: ["SCH_C_INSURANCE"],
  },
  { name: "interest_mortgage", label: "Mortgage interest", kind: exp, line: "16a" },
  {
    name: "interest_vehicle",
    label: "Vehicle loan interest",
    kind: exp,
    line: [
      [2022, null],
      [2026, "16b"],
    ],
  },
  {
    name: "interest_other",
    label: "Interest (other)",
    kind: exp,
    line: [
      [2022, "16b"],
      [2026, "16c"],
    ],
    codes: ["SCH_C_INTEREST_OTHER"],
  },
  {
    name: "legal_professional",
    label: "Legal and professional services",
    kind: exp,
    line: "17",
    codes: ["SCH_C_LEGAL_PROFESSIONAL"],
  },
  { name: "office", label: "Office expense", kind: exp, line: "18", codes: ["SCH_C_OFFICE"] },
  { name: "pension", label: "Pension and profit-sharing plans", kind: exp, line: "19" },
  {
    name: "rent_vehicle",
    label: "Rent or lease (vehicles, machinery, equipment)",
    kind: exp,
    line: "20a",
  },
  {
    name: "rent_other",
    label: "Rent or lease (other business property)",
    kind: exp,
    line: "20b",
    codes: ["SCH_C_RENT_OTHER"],
  },
  {
    name: "repairs",
    label: "Repairs and maintenance",
    kind: exp,
    line: "21",
    codes: ["SCH_C_REPAIRS"],
  },
  { name: "supplies", label: "Supplies", kind: exp, line: "22", codes: ["SCH_C_SUPPLIES"] },
  {
    name: "taxes_licenses",
    label: "Taxes and licenses",
    kind: exp,
    line: "23",
    codes: ["SCH_C_TAXES_LICENSES"],
  },
  { name: "travel", label: "Travel", kind: exp, line: "24a", codes: ["SCH_C_TRAVEL"] },
  { name: "meals", label: "Deductible meals", kind: exp, line: "24b", codes: ["SCH_C_MEALS"] },
  { name: "utilities", label: "Utilities", kind: exp, line: "25", codes: ["SCH_C_UTILITIES"] },
  { name: "wages", label: "Wages", kind: exp, line: "26" },
  {
    name: "other_expenses",
    label: "Other expenses",
    kind: exp,
    line: [
      [2022, "27a"],
      [2025, "27b"],
    ],
    codes: ["SCH_C_OTHER"],
  },
]);

/** Lines shared by the three entity forms; the numbers differ per form. */
function entity(
  prefix: TaxTreatment,
  n: {
    gross: string;
    returns: string;
    cogs: string;
    other_income: string;
    interest_income?: string;
    officers?: string;
    salaries: string;
    guaranteed?: string;
    repairs: string;
    bad_debts: string;
    rent: string;
    taxes: string;
    interest: string;
    charitable?: string;
    depreciation: string;
    depletion: string;
    advertising?: string;
    pension: string;
    benefits: string;
    other: Numbering;
  },
): BusinessTaxLineDef[] {
  const specs: Spec[] = [
    {
      name: "gross_receipts",
      label: "Gross receipts or sales",
      kind: inc,
      line: n.gross,
      codes: ["SCH_C_GROSS_RECEIPTS"],
    },
    { name: "returns", label: "Returns and allowances", kind: inc, line: n.returns, returns: true },
    { name: "cogs", label: "Cost of goods sold", kind: "cogs", line: n.cogs },
  ];
  if (n.interest_income) {
    specs.push({
      name: "interest_income",
      label: "Interest income",
      kind: inc,
      line: n.interest_income,
    });
  }
  specs.push({ name: "other_income", label: "Other income", kind: inc, line: n.other_income });
  if (n.officers) {
    specs.push({
      name: "officer_pay",
      label: "Compensation of officers",
      kind: exp,
      line: n.officers,
    });
  }
  specs.push({ name: "salaries", label: "Salaries and wages", kind: exp, line: n.salaries });
  if (n.guaranteed) {
    specs.push({
      name: "guaranteed_payments",
      label: "Guaranteed payments to partners",
      kind: exp,
      line: n.guaranteed,
    });
  }
  specs.push(
    {
      name: "repairs",
      label: "Repairs and maintenance",
      kind: exp,
      line: n.repairs,
      codes: ["SCH_C_REPAIRS"],
    },
    { name: "bad_debts", label: "Bad debts", kind: exp, line: n.bad_debts },
    { name: "rent", label: "Rent", kind: exp, line: n.rent, codes: ["SCH_C_RENT_OTHER"] },
    {
      name: "taxes",
      label: "Taxes and licenses",
      kind: exp,
      line: n.taxes,
      codes: ["SCH_C_TAXES_LICENSES"],
    },
    {
      name: "interest",
      label: "Interest",
      kind: exp,
      line: n.interest,
      codes: ["SCH_C_INTEREST_OTHER"],
    },
  );
  if (n.charitable) {
    specs.push({
      name: "charitable",
      label: "Charitable contributions",
      kind: exp,
      line: n.charitable,
    });
  }
  specs.push(
    { name: "depreciation", label: "Depreciation", kind: exp, line: n.depreciation },
    { name: "depletion", label: "Depletion", kind: exp, line: n.depletion },
  );
  if (n.advertising) {
    specs.push({
      name: "advertising",
      label: "Advertising",
      kind: exp,
      line: n.advertising,
      codes: ["SCH_C_ADVERTISING"],
    });
  }
  specs.push(
    {
      name: "pension",
      label: "Pension, profit-sharing, retirement plans",
      kind: exp,
      line: n.pension,
    },
    { name: "employee_benefits", label: "Employee benefit programs", kind: exp, line: n.benefits },
    {
      name: "other_deductions",
      label: "Other deductions",
      kind: exp,
      line: n.other,
      fallback: true,
    },
  );
  return makeDefs(prefix, specs);
}

const FORM_1065 = entity("form_1065", {
  gross: "1a",
  returns: "1b",
  cogs: "2",
  other_income: "7",
  salaries: "9",
  guaranteed: "10",
  repairs: "11",
  bad_debts: "12",
  rent: "13",
  taxes: "14",
  interest: "15",
  depreciation: "16a",
  depletion: "17",
  pension: "18",
  benefits: "19",
  other: [
    [2022, "20"],
    [2023, "21"],
  ],
});

const FORM_1120S = entity("form_1120s", {
  gross: "1a",
  returns: "1b",
  cogs: "2",
  other_income: "5",
  officers: "7",
  salaries: "8",
  repairs: "9",
  bad_debts: "10",
  rent: "11",
  taxes: "12",
  interest: "13",
  depreciation: "14",
  depletion: "15",
  advertising: "16",
  pension: "17",
  benefits: "18",
  other: [
    [2022, "19"],
    [2023, "20"],
  ],
});

const FORM_1120 = entity("form_1120", {
  gross: "1a",
  returns: "1b",
  cogs: "2",
  interest_income: "5",
  other_income: "10",
  officers: "12",
  salaries: "13",
  repairs: "14",
  bad_debts: "15",
  rent: "16",
  taxes: "17",
  interest: "18",
  charitable: "19",
  depreciation: "20",
  depletion: "21",
  advertising: "22",
  pension: "23",
  benefits: "24",
  other: "26",
});

const DEFS: Record<TaxTreatment, BusinessTaxLineDef[]> = {
  schedule_c: SCHEDULE_C,
  form_1065: FORM_1065,
  form_1120s: FORM_1120S,
  form_1120: FORM_1120,
};

/** Every line of the form in form order, whether or not it exists in a given year. */
export function taxLineDefs(treatment: TaxTreatment): BusinessTaxLineDef[] {
  return DEFS[treatment];
}

export function findTaxLineDef(treatment: TaxTreatment, key: string): BusinessTaxLineDef | null {
  return DEFS[treatment].find((d) => d.key === key) ?? null;
}

/**
 * The line a Schedule C tax line code (`SCH_C_*`) lands on for the form: its own line where
 * the form has one, else the form's other-deductions line; null when no line fits (a code on
 * a Schedule C expense line has no home on a form without a catch-all).
 */
export function crosswalkTaxLineCode(
  treatment: TaxTreatment,
  code: string,
): BusinessTaxLineDef | null {
  const defs = DEFS[treatment];
  const direct = defs.find((d) => d.codes.includes(code));
  if (direct) return direct;
  if (!code.startsWith("SCH_C_")) return null;
  return defs.find((d) => d.fallback) ?? null;
}

/**
 * The line of `treatment`'s form that a category's present line lands on when the category moves
 * to a business with that form, or null when there is no clear match. Takes a form line key or a
 * `tax_lines.code`; only expense and cost of goods lines of that year are returned.
 */
export function carryTaxLine(
  line: { line_key: string | null; code: string | null },
  treatment: TaxTreatment,
  year: number,
): string | null {
  const usable = (def: BusinessTaxLineDef | null | undefined): string | null =>
    def && def.kind !== "income" && def.lineNumber(year) !== null ? def.key : null;
  if (line.line_key === null) {
    return line.code === null ? null : usable(crosswalkTaxLineCode(treatment, line.code));
  }
  const [form, name] = line.line_key.split(".") as [TaxTreatment, string | undefined];
  const from = DEFS[form]?.find((d) => d.key === line.line_key);
  if (from === undefined) return null;
  if (form === treatment) return usable(from);
  const sameName = usable(DEFS[treatment].find((d) => d.key === `${treatment}.${name}`));
  if (sameName !== null) return sameName;
  const targets = new Set(from.codes.map((c) => usable(crosswalkTaxLineCode(treatment, c))));
  return targets.size === 1 ? [...targets][0] : null;
}
