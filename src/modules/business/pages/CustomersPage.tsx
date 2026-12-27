/**
 * Customers: manage the active business's customers — list with open/overdue balances,
 * add/edit/archive, per-customer defaults and custom fields. All persistence goes through
 * `src/core`; money is integer cents and rates are entered as dollar text.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Plus } from "lucide-react";
import {
  Button,
  ConfirmDialog,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Checkbox,
  Select,
  TextInput,
  type DataTableColumn,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../../components";
import {
  archiveCustomer,
  buildCustomerReminderEmail,
  buildStatementEmail,
  createCustomer,
  customerBalances,
  effectiveTermsDays,
  formatBpAsPercent,
  formatLocalIsoDate,
  getBusiness,
  listCustomFields,
  listCustomers,
  parseMoneyToCents,
  parsePercentToBp,
  recordReminder,
  saveCustomFields,
  updateCustomer,
  type Business,
  type Customer,
  type CustomerBalance,
  type LateFeeKind,
  type NewCustomField,
  type NewCustomer,
} from "../../../core";
import type { BusinessPageProps } from "../page-props";
import { BusinessPicker } from "./BusinessPicker";
import { CustomFieldsEditor } from "./CustomFieldsEditor";
import { archiveCustomerStatement, invoicePdfs, useEmailReview } from "./use-email-review";

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function blankToNull(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

/** Comma/newline-separated addresses: normalized to ", " joined, or an error message. */
function parseEmails(text: string): { value: string | null; error: string | null } {
  const parts = text
    .split(/[,\n]/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const bad = parts.find((p) => !EMAIL_RE.test(p));
  if (bad !== undefined) return { value: null, error: `"${bad}" is not a valid email address` };
  return { value: parts.length === 0 ? null : parts.join(", "), error: null };
}

/** Cents -> plain dollar text by integer string arithmetic (no float math). */
function centsToDollarText(cents: number): string {
  const abs = Math.abs(cents);
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${frac}`;
}

interface FormState {
  name: string;
  company: string;
  externalId: string;
  rate: string;
  nextSeq: string;
  terms: string;
  billingEmails: string;
  address: string;
  phone: string;
  linePrefix: string;
  payerMatch: string;
  notes: string;
  lateOverride: boolean;
  lateKind: LateFeeKind;
  lateValue: string;
  lateDays: string;
}

/** The business's own late fee rule, shown as a hint and used to prefill a new override. */
interface LateFeeDefault {
  kind: LateFeeKind;
  value: number;
  afterDays: number;
}

function lateValueText(kind: LateFeeKind, value: number): string {
  if (kind === "percent") return formatBpAsPercent(value).replace(/%$/, "");
  if (kind === "flat") return centsToDollarText(value);
  return "";
}

/** One sentence describing a late fee rule, e.g. "1.5% of the balance, added 30 days after the due date". */
function describeLateFee(rule: LateFeeDefault): string {
  if (rule.kind === "none") return "no late fee";
  const amount =
    rule.kind === "percent"
      ? `${formatBpAsPercent(rule.value)} of the balance`
      : `$${centsToDollarText(rule.value)} flat`;
  return `${amount}, added ${rule.afterDays} ${rule.afterDays === 1 ? "day" : "days"} after the due date`;
}

const EMPTY_FORM: FormState = {
  name: "",
  company: "",
  externalId: "",
  rate: "",
  nextSeq: "1",
  terms: "",
  billingEmails: "",
  address: "",
  phone: "",
  linePrefix: "",
  payerMatch: "",
  notes: "",
  lateOverride: false,
  lateKind: "percent",
  lateValue: "",
  lateDays: "",
};

function formFromCustomer(c: Customer, fee: LateFeeDefault | null): FormState {
  const kind = c.late_fee_kind ?? fee?.kind ?? "percent";
  return {
    name: c.name,
    company: c.company ?? "",
    externalId: c.external_id ?? "",
    rate: c.default_rate_cents === null ? "" : centsToDollarText(c.default_rate_cents),
    nextSeq: String(c.next_seq),
    terms: c.payment_terms_days === null ? "" : String(c.payment_terms_days),
    billingEmails: c.billing_emails ?? "",
    address: c.address ?? "",
    phone: c.phone ?? "",
    linePrefix: c.line_prefix ?? "",
    payerMatch: c.payer_match ?? "",
    notes: c.notes ?? "",
    lateOverride: c.late_fee_override,
    lateKind: kind,
    lateValue: c.late_fee_value === null ? "" : lateValueText(kind, c.late_fee_value),
    lateDays: String(c.late_fee_after_days ?? fee?.afterDays ?? ""),
  };
}

type FieldErrors = Partial<
  Record<
    | "name"
    | "externalId"
    | "rate"
    | "nextSeq"
    | "terms"
    | "billingEmails"
    | "lateValue"
    | "lateDays",
    string
  >
>;

/** Validates and converts the form; returns field errors or the core input fields. */
function convertForm(
  form: FormState,
  seqScope: Business["seq_scope"],
  editing: Customer | null,
): { errors: FieldErrors } | { fields: Omit<NewCustomer, "business_id"> } {
  const errors: FieldErrors = {};
  if (form.name.trim() === "") errors.name = "Name is required.";

  let rate: number | null = null;
  if (form.rate.trim() !== "") {
    rate = parseMoneyToCents(form.rate);
    if (rate === null || rate < 0) errors.rate = "Enter a dollar amount such as 125.00.";
  }

  let terms: number | null = null;
  if (form.terms.trim() !== "") {
    if (!/^\d+$/.test(form.terms.trim()) || Number(form.terms.trim()) > 365) {
      errors.terms = "Enter whole days from 0 to 365, or leave blank to use the business default.";
    } else {
      terms = Number(form.terms.trim());
    }
  }

  // Only a per-customer scope uses the sequence; it is sent when new or changed.
  let nextSeq: number | undefined;
  if (seqScope === "customer") {
    const text = form.nextSeq.trim();
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1) {
      errors.nextSeq = "Enter a whole number of 1 or more.";
    } else if (editing === null || Number(text) !== editing.next_seq) {
      nextSeq = Number(text);
    }
  }

  const emails = parseEmails(form.billingEmails);
  if (emails.error !== null) errors.billingEmails = emails.error;

  // Late fee override: percent in basis points, flat in integer cents, days a whole number.
  // Core re-validates the ranges; these checks only turn the text into numbers.
  let lateValue: number | null = null;
  let lateDays: number | null = null;
  if (form.lateOverride) {
    if (form.lateKind === "none") {
      lateValue = 0;
    } else if (form.lateKind === "percent") {
      lateValue = parsePercentToBp(form.lateValue);
      if (lateValue === null) {
        errors.lateValue = "Enter a percentage from 0 to 100 with at most 2 decimals, e.g. 1.5";
      }
    } else {
      lateValue = parseMoneyToCents(form.lateValue);
      if (lateValue === null || lateValue < 0) {
        lateValue = null;
        errors.lateValue = "Enter a dollar amount of 0 or more, e.g. 25.00";
      }
    }
    // "No late fee" hides the days field, so it is not checked; a valid typed value is kept.
    const days = form.lateDays.trim();
    if (form.lateKind === "none") {
      lateDays = /^\d+$/.test(days) && Number(days) <= 365 ? Number(days) : null;
    } else if (!/^\d+$/.test(days) || Number(days) > 365) {
      errors.lateDays = "Enter whole days from 0 to 365.";
    } else {
      lateDays = Number(days);
    }
  }

  if (Object.keys(errors).length > 0) return { errors };
  return {
    fields: {
      late_fee_override: form.lateOverride,
      late_fee_kind: form.lateOverride ? form.lateKind : null,
      late_fee_value: form.lateOverride ? lateValue : null,
      late_fee_after_days: form.lateOverride ? lateDays : null,
      name: form.name.trim(),
      company: blankToNull(form.company),
      external_id: blankToNull(form.externalId),
      default_rate_cents: rate,
      ...(nextSeq === undefined ? {} : { next_seq: nextSeq }),
      payment_terms_days: terms,
      billing_emails: emails.value,
      address: blankToNull(form.address),
      phone: blankToNull(form.phone),
      line_prefix: blankToNull(form.linePrefix),
      payer_match: blankToNull(form.payerMatch),
      notes: blankToNull(form.notes),
    },
  };
}

type EditorTarget = { kind: "new" } | { kind: "edit"; customer: Customer };

interface CustomerEditorProps {
  repos: BusinessPageProps["repos"];
  businessId: number;
  defaultTermsDays: number | null;
  lateFeeDefault: LateFeeDefault | null;
  seqScope: Business["seq_scope"];
  target: EditorTarget;
  onClose: () => void;
  onSaved: (message: string) => void;
}

function CustomerEditor({
  repos,
  businessId,
  defaultTermsDays,
  lateFeeDefault,
  seqScope,
  target,
  onClose,
  onSaved,
}: CustomerEditorProps) {
  const editing = target.kind === "edit" ? target.customer : null;
  const [form, setForm] = useState<FormState>(
    editing
      ? formFromCustomer(editing, lateFeeDefault)
      : {
          ...EMPTY_FORM,
          lateKind: lateFeeDefault?.kind ?? "percent",
          lateDays: lateFeeDefault === null ? "" : String(lateFeeDefault.afterDays),
        },
  );
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [customFields, setCustomFields] = useState<NewCustomField[]>([]);
  const [fieldsLoaded, setFieldsLoaded] = useState(editing === null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const focusFirstError = useRef(false);

  // After a failed submit, move focus to the first invalid field.
  useEffect(() => {
    if (!focusFirstError.current) return;
    focusFirstError.current = false;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [fieldErrors]);

  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    void listCustomFields(repos, { customer_id: editing.id })
      .then((rows) => {
        if (cancelled) return;
        setCustomFields(
          rows.map((r) => ({
            label: r.label,
            value: r.value,
            print_on_invoice: r.print_on_invoice,
          })),
        );
        setFieldsLoaded(true);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, editing]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const converted = convertForm(form, seqScope, editing);
    if ("errors" in converted) {
      focusFirstError.current = true;
      setFieldErrors(converted.errors);
      return;
    }
    setFieldErrors({});
    setSaving(true);
    let customerId: number | null = editing ? editing.id : null;
    try {
      if (editing) {
        await updateCustomer(repos, editing.id, converted.fields);
      } else {
        const created = await createCustomer(repos, {
          business_id: businessId,
          ...converted.fields,
        });
        customerId = created.id;
      }
      if (customerId !== null && fieldsLoaded) {
        await saveCustomFields(repos, { customer_id: customerId }, customFields);
      }
      onSaved(editing ? "Customer saved." : "Customer added.");
    } catch (e) {
      const message = errorMessage(e);
      if (editing === null && customerId !== null) {
        onSaved(`Customer added, but saving custom fields failed: ${message}`);
      } else if (/^customer code/.test(message)) {
        setFieldErrors({ externalId: message });
      } else if (/late_fee_value/.test(message)) {
        setFieldErrors({ lateValue: message });
      } else if (/late_fee_after_days/.test(message)) {
        setFieldErrors({ lateDays: message });
      } else {
        setError(message);
      }
    } finally {
      setSaving(false);
    }
  }

  const formId = "customer-editor-form";
  return (
    <Dialog
      open
      title={editing ? "Edit customer" : "Add customer"}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={saving}
            disabled={!fieldsLoaded}
          >
            Save customer
          </Button>
        </>
      }
    >
      <form
        ref={formRef}
        id={formId}
        className="settings-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        <Field label="Name" required error={fieldErrors.name}>
          <TextInput
            autoComplete="off"
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field label="Company">
          <TextInput
            autoComplete="off"
            value={form.company}
            onChange={(e) => set("company", e.target.value)}
          />
        </Field>
        <Field
          label="Customer code"
          hint="Used for {CUST} in invoice numbers; letters, digits, - and _"
          error={fieldErrors.externalId}
        >
          <TextInput
            value={form.externalId}
            onChange={(e) => set("externalId", e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Default hourly rate ($)"
          hint="Dollars, e.g. 125.00. Leave blank for no default."
          error={fieldErrors.rate}
        >
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={form.rate}
            onChange={(e) => set("rate", e.target.value)}
          />
        </Field>
        {seqScope === "customer" && (
          <Field
            label="Next invoice sequence"
            hint="The next number for this customer's invoices."
            error={fieldErrors.nextSeq}
          >
            <TextInput
              autoComplete="off"
              inputMode="numeric"
              value={form.nextSeq}
              onChange={(e) => set("nextSeq", e.target.value)}
            />
          </Field>
        )}
        <Field
          label="Payment terms (days)"
          hint={
            defaultTermsDays === null
              ? "Leave blank to use the business default."
              : `Leave blank to use the business default (${defaultTermsDays} days).`
          }
          error={fieldErrors.terms}
        >
          <TextInput
            autoComplete="off"
            inputMode="numeric"
            value={form.terms}
            onChange={(e) => set("terms", e.target.value)}
          />
        </Field>
        <Field
          label="Billing emails"
          hint="Separate addresses with commas or new lines. Invoices, estimates, reminders and statements go to all of them; you can change them before sending."
          error={fieldErrors.billingEmails}
        >
          <textarea
            rows={2}
            spellCheck={false}
            autoComplete="off"
            value={form.billingEmails}
            onChange={(e) => set("billingEmails", e.target.value)}
          />
        </Field>
        <Field label="Address">
          <textarea
            rows={3}
            value={form.address}
            onChange={(e) => set("address", e.target.value)}
          />
        </Field>
        <Field label="Phone">
          <TextInput
            autoComplete="off"
            value={form.phone}
            inputMode="tel"
            onChange={(e) => set("phone", e.target.value)}
          />
        </Field>
        <Field label="Line prefix" hint="Prepended to this customer's invoice line descriptions.">
          <TextInput
            autoComplete="off"
            value={form.linePrefix}
            onChange={(e) => set("linePrefix", e.target.value)}
          />
        </Field>
        <Field
          label="Payer match text"
          hint="Text that appears in the deposit payee, memo or check number, e.g. ACME"
        >
          <TextInput
            autoComplete="off"
            value={form.payerMatch}
            onChange={(e) => set("payerMatch", e.target.value)}
          />
        </Field>
        <Field label="Notes">
          <textarea rows={2} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
        </Field>
        <fieldset className="settings-fieldset">
          <legend>Late fee</legend>
          <Checkbox
            label="Use this customer's own late fee"
            checked={form.lateOverride}
            onChange={(e) => set("lateOverride", e.target.checked)}
          />
          {form.lateOverride ? (
            <>
              <Field label="Late fee rule">
                <Select
                  value={form.lateKind}
                  onChange={(e) => set("lateKind", e.target.value as LateFeeKind)}
                >
                  <option value="none">No late fee</option>
                  <option value="percent">Percent of balance</option>
                  <option value="flat">Flat amount</option>
                </Select>
              </Field>
              {form.lateKind !== "none" && (
                <Field
                  label="Late fee value"
                  hint={form.lateKind === "percent" ? "Percent, e.g. 1.5" : "Dollars, e.g. 25.00"}
                  error={fieldErrors.lateValue}
                >
                  <TextInput
                    inputMode="decimal"
                    autoComplete="off"
                    value={form.lateValue}
                    onChange={(e) => set("lateValue", e.target.value)}
                  />
                </Field>
              )}
              {form.lateKind !== "none" && (
                <Field
                  label="Late fee after (days)"
                  hint="Days after the due date."
                  error={fieldErrors.lateDays}
                >
                  <TextInput
                    inputMode="numeric"
                    autoComplete="off"
                    value={form.lateDays}
                    onChange={(e) => set("lateDays", e.target.value)}
                  />
                </Field>
              )}
            </>
          ) : (
            <p className="customer-late-fee-hint">
              {lateFeeDefault === null
                ? "The business late fee applies."
                : `The business late fee applies: ${describeLateFee(lateFeeDefault)}.`}
            </p>
          )}
        </fieldset>
        <fieldset className="settings-fieldset">
          <legend>Custom fields</legend>
          <CustomFieldsEditor
            owner={editing ? { customer_id: editing.id } : { customer_id: 0 }}
            fields={customFields}
            onChange={setCustomFields}
            disabled={!fieldsLoaded}
          />
        </fieldset>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </form>
    </Dialog>
  );
}

export function CustomersPage({ repos, onOpenPage }: BusinessPageProps) {
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [balances, setBalances] = useState<Map<number, CustomerBalance>>(new Map());
  const [loaded, setLoaded] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [filter, setFilter] = useState("");
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<Customer | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [notePath, setNotePath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A success notice waits here until the reload that follows the action commits. */
  const pendingNotice = useRef<{ text: string; path: string | null } | null>(null);

  const [reloadTick, setReloadTick] = useState(0);
  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  const emailReview = useEmailReview({
    repos,
    onDone: (text) => {
      setPageError(null);
      setNotice(null);
      setNotePath(null);
      pendingNotice.current = { text, path: null };
      reload();
    },
    onChanged: reload,
    onError: (message) => {
      setNotice(null);
      setPageError(message);
    },
    onOpenSettings: () =>
      onOpenPage("business-settings", {
        businessTab: "email",
        businessId: businessId ?? undefined,
      }),
  });

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const today = formatLocalIsoDate(new Date());
        const [biz, list, bal] = await Promise.all([
          getBusiness(repos, businessId),
          listCustomers(repos, businessId, { includeArchived: showArchived }),
          customerBalances(repos, businessId, today),
        ]);
        if (cancelled) return;
        setBusiness(biz);
        setCustomers(list);
        setBalances(new Map(bal.map((b) => [b.customer_id, b])));
        setLoaded(true);
        setPageError(null);
        setNotice(pendingNotice.current?.text ?? null);
        setNotePath(pendingNotice.current?.path ?? null);
        pendingNotice.current = null;
      } catch (e) {
        if (cancelled) return;
        pendingNotice.current = null;
        setNotice(null);
        setNotePath(null);
        setPageError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, showArchived, reloadTick]);

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (needle === "") return customers;
    return customers.filter((c) =>
      [c.name, c.company, c.external_id, c.billing_emails, c.payer_match].some((v) =>
        (v ?? "").toLowerCase().includes(needle),
      ),
    );
  }, [customers, filter]);

  /** Runs an action; success reloads and the notice follows the reload, failure shows the error. */
  async function run(action: () => Promise<{ text: string; path?: string }>) {
    setBusy(true);
    setPageError(null);
    setNotice(null);
    setNotePath(null);
    pendingNotice.current = null;
    try {
      const result = await action();
      pendingNotice.current = { text: result.text, path: result.path ?? null };
      reload();
    } catch (e) {
      setPageError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function statement(c: Customer) {
    void run(async () => {
      const today = formatLocalIsoDate(new Date());
      const file = await archiveCustomerStatement(repos, c.id, c.name, today);
      return {
        text: file.deduplicated
          ? "Statement already archived."
          : `Statement archived: ${file.archivedPath}`,
        path: file.archivedPath,
      };
    });
  }

  function emailStatement(c: Customer) {
    const today = formatLocalIsoDate(new Date());
    void emailReview.start({
      businessId: c.business_id,
      title: `Email statement to ${c.name}`,
      load: () => buildStatementEmail(repos, c.id, today),
      prepare: async () => {
        const file = await archiveCustomerStatement(repos, c.id, c.name, today);
        return [
          {
            name: file.archivedPath.split(/[\\/]/).pop() ?? file.archivedPath,
            path: file.archivedPath,
          },
        ];
      },
      record: async () => {},
      notices: {
        sent: (to) => `Statement sent with Outlook to ${to}.`,
        mail: () => "Statement email opened. Attach the statement PDF manually in your mail app.",
      },
    });
  }

  function remindAll(c: Customer) {
    const today = formatLocalIsoDate(new Date());
    let ids: number[] = [];
    void emailReview.start({
      businessId: c.business_id,
      title: `Remind ${c.name} of overdue invoices`,
      load: async () => {
        const draft = await buildCustomerReminderEmail(repos, c.id, today);
        ids = draft.invoice_ids;
        return draft;
      },
      prepare: () => invoicePdfs(repos, ids, today),
      record: async () => {
        for (const id of ids) await recordReminder(repos, id, today);
      },
      notices: {
        sent: (to) =>
          `Reminder sent with Outlook to ${to} for ${ids.length} overdue invoice${ids.length === 1 ? "" : "s"}.`,
        mail: () =>
          `Reminder email opened for ${ids.length} overdue invoice${ids.length === 1 ? "" : "s"}.`,
      },
    });
  }

  async function reveal(path: string) {
    try {
      await revealItemInDir(path);
    } catch (e) {
      setPageError(errorMessage(e));
    }
  }

  function canRemind(c: Customer): boolean {
    return (balances.get(c.id)?.overdue_cents ?? 0) > 0 && (c.billing_emails ?? "").trim() !== "";
  }

  function remindTitle(c: Customer): string | undefined {
    if ((balances.get(c.id)?.overdue_cents ?? 0) <= 0) return "No overdue invoices";
    if ((c.billing_emails ?? "").trim() === "") return "No billing email on file";
    return undefined;
  }

  const columns: Array<DataTableColumn<Customer>> = [
    {
      id: "name",
      header: "Name",
      cell: (c) => (c.archived ? `${c.name} (archived)` : c.name),
      sortValue: (c) => c.name.toLowerCase(),
    },
    { id: "company", header: "Company", cell: (c) => c.company ?? "" },
    { id: "external_id", header: "Customer code", cell: (c) => c.external_id ?? "" },
    {
      id: "rate",
      header: "Default rate",
      align: "end",
      cell: (c) =>
        c.default_rate_cents === null ? "" : <Money cents={c.default_rate_cents} tone="none" />,
    },
    {
      id: "terms",
      header: "Terms",
      cell: (c) =>
        c.payment_terms_days !== null
          ? `${c.payment_terms_days} days`
          : business
            ? `Business default (${effectiveTermsDays(c, business)} days)`
            : "Business default",
    },
    {
      id: "open",
      header: "Open balance",
      align: "end",
      cell: (c) => <Money cents={balances.get(c.id)?.open_cents ?? 0} tone="none" />,
    },
    {
      id: "overdue",
      header: "Overdue",
      align: "end",
      cell: (c) => <Money cents={balances.get(c.id)?.overdue_cents ?? 0} tone="none" />,
    },
    {
      id: "actions",
      header: "Actions",
      cell: (c) => (
        <span className="ui-toolbar-inline collections-actions">
          <Button size="sm" onClick={() => setEditor({ kind: "edit", customer: c })}>
            Edit
          </Button>
          <Button size="sm" onClick={() => setArchiveTarget(c)}>
            {c.archived ? "Unarchive" : "Archive"}
          </Button>
          <Button
            size="sm"
            disabled={busy}
            aria-label={`Statement for ${c.name}`}
            onClick={() => statement(c)}
          >
            Statement
          </Button>
          <Button
            size="sm"
            disabled={busy || emailReview.starting}
            aria-label={`Email statement to ${c.name}`}
            onClick={() => emailStatement(c)}
          >
            Email statement
          </Button>
          <Button
            size="sm"
            disabled={busy || emailReview.starting || !canRemind(c)}
            title={remindTitle(c)}
            aria-label={`Remind all overdue for ${c.name}`}
            onClick={() => remindAll(c)}
          >
            Remind all overdue
          </Button>
        </span>
      ),
    },
  ];

  async function confirmArchive() {
    const target = archiveTarget;
    if (!target) return;
    setArchiveTarget(null);
    await run(async () => {
      await archiveCustomer(repos, target.id, !target.archived);
      return { text: target.archived ? "Customer unarchived." : "Customer archived." };
    });
  }

  return (
    <section className="page">
      <PageHeader
        title="Customers"
        actions={
          <Button
            variant="primary"
            icon={<Plus size={14} />}
            disabled={businessId === null}
            onClick={() => setEditor({ kind: "new" })}
          >
            Add customer
          </Button>
        }
      />
      <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
      <Toast
        message={notice}
        durationMs={TOAST_LONG_DURATION_MS}
        action={
          notePath !== null
            ? { label: "Reveal in folder", onClick: () => void reveal(notePath) }
            : undefined
        }
        onDismiss={() => setNotice(null)}
      />
      {pageError !== null && (
        <InlineAlert tone="error" onDismiss={() => setPageError(null)}>
          {pageError}
        </InlineAlert>
      )}
      <div className="toolbar-row">
        <Field label="Filter customers">
          <TextInput
            autoComplete="off"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </Field>
        <Checkbox
          label="Show archived"
          checked={showArchived}
          onChange={(e) => setShowArchived(e.target.checked)}
        />
      </div>
      {loaded && (
        <DataTable
          aria-label="Customers"
          columns={columns}
          rows={rows}
          getRowId={(c) => String(c.id)}
          zebra
          emptyState={
            <EmptyState title="No customers" description="Add a customer to start invoicing." />
          }
        />
      )}
      {editor !== null && businessId !== null && (
        <CustomerEditor
          key={editor.kind === "edit" ? editor.customer.id : "new"}
          repos={repos}
          businessId={businessId}
          defaultTermsDays={business?.payment_terms_days ?? null}
          lateFeeDefault={
            business
              ? {
                  kind: business.late_fee_kind,
                  value: business.late_fee_value,
                  afterDays: business.late_fee_after_days,
                }
              : null
          }
          seqScope={business?.seq_scope ?? "business"}
          target={editor}
          onClose={() => setEditor(null)}
          onSaved={(message) => {
            setEditor(null);
            setPageError(null);
            setNotice(null);
            setNotePath(null);
            pendingNotice.current = { text: message, path: null };
            reload();
          }}
        />
      )}
      <ConfirmDialog
        open={archiveTarget !== null}
        title={archiveTarget?.archived ? "Unarchive customer" : "Archive customer"}
        message={
          archiveTarget?.archived
            ? `Unarchive ${archiveTarget.name}?`
            : `Archive ${archiveTarget?.name ?? ""}? It will be hidden from the list and from new invoices.`
        }
        confirmLabel={archiveTarget?.archived ? "Unarchive" : "Archive"}
        onConfirm={() => void confirmArchive()}
        onCancel={() => setArchiveTarget(null)}
      />
      {emailReview.dialog}
    </section>
  );
}
