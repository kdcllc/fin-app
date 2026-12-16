/**
 * Business settings: list/add/archive businesses, set the default, and edit a profile
 * (identity, logo, numbering with a live preview, terms and texts, tax rate, currency, deposit
 * accounts and custom fields). All persistence goes through `src/core`.
 */
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Card,
  Checkbox,
  EmptyState,
  Field,
  InlineAlert,
  MultiCombobox,
  Select,
  TextInput,
  type MultiComboboxOption,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  archiveBusiness,
  createBusiness,
  DEFAULT_EMAIL_TEMPLATES,
  EMAIL_PLACEHOLDERS,
  formatBpAsPercent,
  formatCentsDecimal,
  formatLocalIsoDate,
  listBusinesses,
  listCustomFields,
  listDepositAccounts,
  nextEstimateNumberPreview,
  nextNumberPreview,
  parseMoneyToCents,
  parsePercentToBp,
  raiseNextSeq,
  resolveEmailTemplate,
  saveCustomFields,
  setDefaultBusiness,
  setDepositAccounts,
  updateBusiness,
  validateLogoBase64,
  validateNumberPattern,
  type Business,
  type Customer,
  type EmailTemplateKind,
  type LateFeeKind,
  type NewBusiness,
  type NewCustomField,
  type Repositories,
} from "../../core";
import { readLogoPng } from "../../invoice-files";
import { CustomFieldsEditor } from "../business/CustomFieldsEditor";

export interface BusinessSettingsSectionProps {
  repos: Repositories;
  onBusinessesChanged?: () => void;
}

type Selection = number | "new" | null;

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "invalid_logo") {
    return "Choose a PNG image of 1 MB or less.";
  }
  return String(e);
}

function blankToNull(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

/** A not-yet-saved business, used only for the numbering preview and form defaults. */
const NEW_BUSINESS_DEFAULTS: Business = {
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
};

type SeqScope = Business["seq_scope"];

/** A stand-in customer so the numbering preview shows a realistic `{CUST}`. */
const PREVIEW_CUSTOMER = { external_id: "ACME", next_seq: 1, seq_year: null } as Customer;

const EMAIL_KINDS: readonly { kind: EmailTemplateKind; label: string }[] = [
  { kind: "invoice", label: "Invoice" },
  { kind: "reminder", label: "Reminder" },
  { kind: "estimate", label: "Estimate" },
];

/** Placeholders written in `text` that core does not know (warning only, never blocks saving). */
function unknownPlaceholders(text: string): string[] {
  const known: readonly string[] = EMAIL_PLACEHOLDERS;
  const found = new Set<string>();
  for (const match of text.matchAll(/\{([^{}\s]+)\}/g)) {
    if (!known.includes(match[1])) found.add(`{${match[1]}}`);
  }
  return [...found];
}

function lateFeeValueText(kind: LateFeeKind, value: number): string {
  if (kind === "percent") return formatBpAsPercent(value);
  if (kind === "flat") return formatCentsDecimal(value);
  return "";
}

type EmailDrafts = Record<EmailTemplateKind, { subject: string; body: string }>;

interface BusinessEditorProps {
  repos: Repositories;
  business: Business | null;
  accountOptions: MultiComboboxOption[];
  onSaveStart?: () => void;
  onSaved: (id: number, created: boolean, error?: string) => void;
}

function BusinessEditor({
  repos,
  business,
  accountOptions,
  onSaveStart,
  onSaved,
}: BusinessEditorProps) {
  const base = business ?? NEW_BUSINESS_DEFAULTS;
  const [name, setName] = useState(base.name);
  const [legalName, setLegalName] = useState(base.legal_name ?? "");
  const [address, setAddress] = useState(base.address ?? "");
  const [email, setEmail] = useState(base.email ?? "");
  const [phone, setPhone] = useState(base.phone ?? "");
  const [website, setWebsite] = useState(base.website ?? "");
  const [taxId, setTaxId] = useState(base.tax_id ?? "");
  const [slogan, setSlogan] = useState(base.slogan ?? "");
  const [logo, setLogo] = useState<string | null>(base.logo_png_base64);
  const [logoError, setLogoError] = useState<string | null>(null);
  const [terms, setTerms] = useState(String(base.payment_terms_days));
  const [taxRate, setTaxRate] = useState(formatBpAsPercent(base.default_tax_rate_bp));
  const [currency, setCurrency] = useState(base.currency);
  const [pattern, setPattern] = useState(base.number_pattern);
  const currentYear = Number(formatLocalIsoDate(new Date()).slice(0, 4));
  const [nextSeq, setNextSeq] = useState(
    String(base.seq_reset_yearly && base.seq_year !== currentYear ? 1 : base.next_seq),
  );
  const [scope, setScope] = useState<SeqScope>(base.seq_scope);
  const [resetYearly, setResetYearly] = useState(base.seq_reset_yearly);
  const effectiveSeq = resetYearly && base.seq_year !== currentYear ? 1 : base.next_seq;
  const [creditPattern, setCreditPattern] = useState(base.credit_number_pattern);
  const [paymentInstructions, setPaymentInstructions] = useState(base.payment_instructions ?? "");
  const [remitTo, setRemitTo] = useState(base.remit_to ?? "");
  const [notes, setNotes] = useState(base.default_notes ?? "");
  const [thankYou, setThankYou] = useState(base.thank_you_message ?? "");
  const [estimatePattern, setEstimatePattern] = useState(base.estimate_number_pattern);
  const [estimateDays, setEstimateDays] = useState(String(base.estimate_valid_days));
  const [emails, setEmails] = useState<EmailDrafts>({
    invoice: { subject: base.invoice_email_subject ?? "", body: base.invoice_email_body ?? "" },
    reminder: { subject: base.reminder_email_subject ?? "", body: base.reminder_email_body ?? "" },
    estimate: { subject: base.estimate_email_subject ?? "", body: base.estimate_email_body ?? "" },
  });
  const [lateKind, setLateKind] = useState<LateFeeKind>(base.late_fee_kind);
  const [lateValue, setLateValue] = useState(
    lateFeeValueText(base.late_fee_kind, base.late_fee_value),
  );
  const [lateDays, setLateDays] = useState(String(base.late_fee_after_days));
  const [depositIds, setDepositIds] = useState<string[]>([]);
  const [customFields, setCustomFields] = useState<NewCustomField[]>([]);
  const [childrenLoaded, setChildrenLoaded] = useState(business === null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const businessId = business?.id ?? null;
  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void Promise.all([
      listDepositAccounts(repos, businessId),
      listCustomFields(repos, { business_id: businessId }),
    ])
      .then(([ids, fields]) => {
        if (cancelled) return;
        setDepositIds(ids.map(String));
        setCustomFields(
          fields.map((f) => ({
            label: f.label,
            value: f.value,
            print_on_invoice: f.print_on_invoice,
          })),
        );
        setChildrenLoaded(true);
      })
      .catch((e: unknown) => {
        if (!cancelled) setSaveError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, businessId]);

  const today = formatLocalIsoDate(new Date());
  const nameError = name.trim() === "" ? "Name is required" : null;
  const termsError = /^\d+$/.test(terms.trim()) && Number(terms) <= 365 ? null : "Enter 0 to 365";
  const taxBp = parsePercentToBp(taxRate);
  const taxError = taxBp === null ? "Enter a percentage from 0 to 100, e.g. 8.25" : null;
  const patternError = validateNumberPattern(pattern);
  const creditPatternError = validateNumberPattern(creditPattern);
  const nextSeqValue = /^\d+$/.test(nextSeq.trim()) ? Number(nextSeq) : NaN;
  const nextSeqError =
    scope === "customer"
      ? null
      : !Number.isSafeInteger(nextSeqValue) || nextSeqValue < 1
        ? "Enter a whole number of 1 or more"
        : nextSeqValue < effectiveSeq
          ? `The next number can only be raised (currently ${effectiveSeq})`
          : null;
  const estimatePatternError = validateNumberPattern(estimatePattern);
  const estimateDaysError =
    /^\d+$/.test(estimateDays.trim()) && Number(estimateDays) <= 365 ? null : "Enter 0 to 365";
  const lateDaysError =
    /^\d+$/.test(lateDays.trim()) && Number(lateDays) <= 365 ? null : "Enter 0 to 365";
  let lateValueCents: number | null = 0;
  let lateValueError: string | null = null;
  if (lateKind === "percent") {
    lateValueCents = parsePercentToBp(lateValue);
    if (lateValueCents === null) {
      lateValueError = "Enter a percentage from 0 to 100 with at most 2 decimals, e.g. 1.5";
    }
  } else if (lateKind === "flat") {
    lateValueCents = parseMoneyToCents(lateValue);
    if (lateValueCents === null || lateValueCents < 0 || lateValueCents > 100_000_000) {
      lateValueCents = null;
      lateValueError = "Enter a dollar amount of 0 or more, e.g. 25.00";
    }
  }
  const logoStoredError = logo !== null ? validateLogoBase64(logo) : null;

  const preview = useMemo(() => {
    if (patternError !== null || creditPatternError !== null) return null;
    try {
      const sample: Business = {
        ...base,
        number_pattern: pattern,
        credit_number_pattern: creditPattern,
        seq_reset_yearly: resetYearly,
        seq_scope: scope,
        next_seq: Number.isSafeInteger(nextSeqValue) && nextSeqValue >= 1 ? nextSeqValue : 1,
        // An edited next number is saved against the current year (see `raiseNextSeq`).
        seq_year: nextSeqValue !== effectiveSeq ? Number(today.slice(0, 4)) : base.seq_year,
      };
      return {
        invoice: nextNumberPreview(sample, today, "invoice", PREVIEW_CUSTOMER),
        credit: nextNumberPreview(sample, today, "credit_note"),
      };
    } catch {
      return null;
    }
  }, [
    base,
    pattern,
    creditPattern,
    resetYearly,
    scope,
    nextSeqValue,
    effectiveSeq,
    patternError,
    creditPatternError,
    today,
  ]);

  const estimatePreview = useMemo(() => {
    if (estimatePatternError !== null) return null;
    try {
      return nextEstimateNumberPreview(
        { ...base, estimate_number_pattern: estimatePattern },
        today,
      );
    } catch {
      return null;
    }
  }, [base, estimatePattern, estimatePatternError, today]);
  const emailPreviews = EMAIL_KINDS.map(({ kind }) =>
    resolveEmailTemplate(
      {
        ...base,
        [`${kind}_email_subject`]: blankToNull(emails[kind].subject),
        [`${kind}_email_body`]: blankToNull(emails[kind].body),
      },
      kind,
    ),
  );

  const customFieldsError = customFields.some((f) => f.label.trim() === "")
    ? "Every custom field needs a label"
    : null;
  const hasErrors =
    customFieldsError !== null ||
    nameError !== null ||
    termsError !== null ||
    taxError !== null ||
    patternError !== null ||
    creditPatternError !== null ||
    nextSeqError !== null ||
    estimatePatternError !== null ||
    estimateDaysError !== null ||
    lateDaysError !== null ||
    lateValueError !== null ||
    logoStoredError !== null;
  const show = (message: string | null) => (submitted ? message : null);

  async function chooseLogo() {
    setLogoError(null);
    try {
      const picked = await open({
        multiple: false,
        directory: false,
        title: "Choose a PNG logo",
        filters: [{ name: "PNG image", extensions: ["png"] }],
      });
      if (typeof picked !== "string") return;
      const b64 = await readLogoPng(picked);
      const problem = validateLogoBase64(b64);
      if (problem !== null) {
        setLogoError(problem);
        return;
      }
      setLogo(b64);
    } catch (e) {
      setLogoError(errorMessage(e));
    }
  }

  async function save() {
    setSubmitted(true);
    setSaveError(null);
    if (hasErrors || taxBp === null || lateValueCents === null) return;
    setSaving(true);
    onSaveStart?.();
    let createdId: number | null = null;
    try {
      const fields: NewBusiness = {
        name: name.trim(),
        legal_name: blankToNull(legalName),
        address: blankToNull(address),
        email: blankToNull(email),
        phone: blankToNull(phone),
        website: blankToNull(website),
        tax_id: blankToNull(taxId),
        slogan: blankToNull(slogan),
        logo_png_base64: logo,
        payment_terms_days: Number(terms),
        payment_instructions: blankToNull(paymentInstructions),
        remit_to: blankToNull(remitTo),
        default_notes: blankToNull(notes),
        thank_you_message: blankToNull(thankYou),
        number_pattern: pattern,
        seq_reset_yearly: resetYearly,
        seq_scope: scope,
        credit_number_pattern: creditPattern,
        default_tax_rate_bp: taxBp,
        estimate_number_pattern: estimatePattern,
        estimate_valid_days: Number(estimateDays),
        invoice_email_subject: blankToNull(emails.invoice.subject),
        invoice_email_body: blankToNull(emails.invoice.body),
        reminder_email_subject: blankToNull(emails.reminder.subject),
        reminder_email_body: blankToNull(emails.reminder.body),
        estimate_email_subject: blankToNull(emails.estimate.subject),
        estimate_email_body: blankToNull(emails.estimate.body),
        late_fee_kind: lateKind,
        late_fee_value: lateKind === "none" ? 0 : lateValueCents,
        late_fee_after_days: Number(lateDays),
        currency: currency.trim() === "" ? "USD" : currency.trim().toUpperCase(),
      };
      const saved =
        business === null
          ? await createBusiness(repos, fields)
          : await updateBusiness(repos, business.id, fields);
      createdId = business === null ? saved.id : null;
      if (scope === "business" && nextSeqValue > effectiveSeq) {
        await raiseNextSeq(repos, saved.id, nextSeqValue, Number(today.slice(0, 4)));
      }
      if (business !== null || depositIds.length > 0) {
        await setDepositAccounts(repos, saved.id, depositIds.map(Number));
      }
      if (business !== null || customFields.length > 0) {
        await saveCustomFields(repos, { business_id: saved.id }, customFields);
      }
      onSaved(saved.id, business === null);
    } catch (e) {
      setSaving(false);
      if (createdId !== null) {
        // The business already exists: switch to it (and notify) so a retry edits, not duplicates.
        onSaved(createdId, true, errorMessage(e));
      } else {
        setSaveError(errorMessage(e));
      }
    }
  }

  const disabled = saving || !childrenLoaded;
  // The core guard (customer scope without {CUST}) is shown next to the numbering controls.
  const scopeGuardError =
    saveError !== null && scope === "customer" && !pattern.includes("{CUST}") ? saveError : null;

  return (
    <form
      className="settings-stack"
      aria-label="Business profile"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Field label="Business name" required error={show(nameError)}>
        <TextInput value={name} onChange={(e) => setName(e.target.value)} disabled={disabled} />
      </Field>
      <Field label="Legal name">
        <TextInput
          value={legalName}
          onChange={(e) => setLegalName(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Address">
        <textarea
          rows={3}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Email">
        <TextInput
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Phone">
        <TextInput value={phone} onChange={(e) => setPhone(e.target.value)} disabled={disabled} />
      </Field>
      <Field label="Website">
        <TextInput
          value={website}
          onChange={(e) => setWebsite(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Tax ID">
        <TextInput value={taxId} onChange={(e) => setTaxId(e.target.value)} disabled={disabled} />
      </Field>
      <Field label="Slogan">
        <TextInput value={slogan} onChange={(e) => setSlogan(e.target.value)} disabled={disabled} />
      </Field>

      <fieldset className="settings-radio-group">
        <legend>Logo</legend>
        {logo !== null && logoStoredError === null && (
          <img
            alt="Logo preview"
            src={`data:image/png;base64,${logo}`}
            className="business-logo-preview"
          />
        )}
        <div className="settings-radio-options">
          <Button onClick={() => void chooseLogo()} disabled={disabled}>
            Choose logo…
          </Button>
          <Button
            onClick={() => {
              setLogo(null);
              setLogoError(null);
            }}
            disabled={disabled || logo === null}
          >
            Remove logo
          </Button>
        </div>
        {(logoError ?? logoStoredError) !== null && (
          <InlineAlert tone="error">{logoError ?? logoStoredError}</InlineAlert>
        )}
      </fieldset>

      <fieldset className="settings-radio-group">
        <legend>Invoice numbering</legend>
        <div className="settings-radio-options">
          <label className="settings-radio">
            <input
              type="radio"
              name="invoice-seq-scope"
              checked={scope === "business"}
              onChange={() => {
                setScope("business");
                setSaveError(null);
              }}
              disabled={disabled}
            />
            One sequence for the business
          </label>
          <label className="settings-radio">
            <input
              type="radio"
              name="invoice-seq-scope"
              checked={scope === "customer"}
              onChange={() => {
                setScope("customer");
                setSaveError(null);
              }}
              disabled={disabled}
            />
            Separate sequence per customer
          </label>
        </div>
        <Field
          label="Invoice number pattern"
          hint="Tokens: {YYYY} {YY} {MM} {CUST} {SEQ:n}. {CUST} is the customer code."
          error={patternError}
        >
          <TextInput
            value={pattern}
            onChange={(e) => {
              setPattern(e.target.value);
              setSaveError(null);
            }}
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        {scopeGuardError !== null && <InlineAlert tone="error">{scopeGuardError}</InlineAlert>}
        <Field
          label="Next invoice number"
          error={show(nextSeqError)}
          hint={
            scope === "customer"
              ? "Each customer has its own invoice sequence (set it on the customer). Credit notes and estimates keep their own counters."
              : undefined
          }
        >
          <TextInput
            inputMode="numeric"
            value={nextSeq}
            onChange={(e) => setNextSeq(e.target.value)}
            disabled={disabled || scope === "customer"}
          />
        </Field>
        <Checkbox
          label="Restart numbering every year"
          checked={resetYearly}
          onChange={(e) => setResetYearly(e.target.checked)}
          disabled={disabled}
        />
        <Field label="Credit note number pattern" error={creditPatternError}>
          <TextInput
            value={creditPattern}
            onChange={(e) => setCreditPattern(e.target.value)}
            disabled={disabled}
          />
        </Field>
        <p role="status" aria-label="Next number preview">
          {preview !== null
            ? `Next invoice: ${preview.invoice} · Next credit note: ${preview.credit}`
            : "Fix the pattern to see a preview."}
        </p>
      </fieldset>

      <fieldset className="settings-radio-group">
        <legend>Estimates</legend>
        <Field
          label="Estimate number pattern"
          hint="Same tokens as invoices, e.g. Q-{YYYY}{SEQ:4}"
          error={estimatePatternError}
        >
          <TextInput
            value={estimatePattern}
            placeholder="Q-{YYYY}{SEQ:4}"
            onChange={(e) => setEstimatePattern(e.target.value)}
            disabled={disabled}
          />
        </Field>
        <Field label="Estimate valid for (days)" error={show(estimateDaysError)}>
          <TextInput
            inputMode="numeric"
            value={estimateDays}
            onChange={(e) => setEstimateDays(e.target.value)}
            disabled={disabled}
          />
        </Field>
        <p role="status" aria-label="Next estimate number preview">
          {estimatePreview !== null
            ? `Next estimate number: ${estimatePreview}`
            : "Fix the estimate pattern to see a preview."}
        </p>
      </fieldset>

      <fieldset className="settings-radio-group">
        <legend>Email templates</legend>
        <p className="ui-field__hint">
          Leave a field blank to use the default. Placeholders:{" "}
          {EMAIL_PLACEHOLDERS.map((name) => (
            <code key={name} className="business-settings-placeholder">{`{${name}}`}</code>
          ))}
        </p>
        {EMAIL_KINDS.map(({ kind, label }, index) => {
          const draft = emails[kind];
          const unknown = unknownPlaceholders(`${draft.subject}\n${draft.body}`);
          const setDraft = (patch: Partial<{ subject: string; body: string }>) =>
            setEmails((current) => ({ ...current, [kind]: { ...current[kind], ...patch } }));
          return (
            <div key={kind} className="business-settings-template">
              <Field label={`${label} email subject`}>
                <TextInput
                  value={draft.subject}
                  placeholder={DEFAULT_EMAIL_TEMPLATES[kind].subject}
                  onChange={(e) => setDraft({ subject: e.target.value })}
                  disabled={disabled}
                />
              </Field>
              <Field label={`${label} email body`}>
                <textarea
                  rows={5}
                  value={draft.body}
                  placeholder={DEFAULT_EMAIL_TEMPLATES[kind].body}
                  onChange={(e) => setDraft({ body: e.target.value })}
                  disabled={disabled}
                />
              </Field>
              {unknown.length > 0 && (
                <InlineAlert tone="warning">{`Unknown placeholder: ${unknown.join(", ")}`}</InlineAlert>
              )}
              <div
                className="business-settings-template__preview"
                aria-label={`${label} email preview`}
              >
                <p>{`Subject: ${emailPreviews[index].subject}`}</p>
                <pre>{emailPreviews[index].body}</pre>
              </div>
              <Button
                disabled={disabled}
                onClick={() =>
                  setEmails((current) => ({ ...current, [kind]: { subject: "", body: "" } }))
                }
              >
                {`Reset ${label.toLowerCase()} email to default`}
              </Button>
            </div>
          );
        })}
      </fieldset>

      <fieldset className="settings-radio-group">
        <legend>Late fees</legend>
        <Field label="Late fee rule">
          <Select
            value={lateKind}
            onChange={(e) => setLateKind(e.target.value as LateFeeKind)}
            disabled={disabled}
          >
            <option value="none">No late fee</option>
            <option value="percent">Percent of balance</option>
            <option value="flat">Flat amount</option>
          </Select>
        </Field>
        {lateKind !== "none" && (
          <Field
            label="Late fee value"
            hint={lateKind === "percent" ? "Percent, e.g. 1.5" : "Dollars, e.g. 25.00"}
            error={show(lateValueError)}
          >
            <TextInput
              inputMode="decimal"
              value={lateValue}
              onChange={(e) => setLateValue(e.target.value)}
              disabled={disabled}
            />
          </Field>
        )}
        <Field label="Late fee after (days)" error={show(lateDaysError)}>
          <TextInput
            inputMode="numeric"
            value={lateDays}
            onChange={(e) => setLateDays(e.target.value)}
            disabled={disabled}
          />
        </Field>
      </fieldset>

      <Field label="Payment terms (days)" error={show(termsError)}>
        <TextInput
          inputMode="numeric"
          value={terms}
          onChange={(e) => setTerms(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Default tax rate (%)" error={show(taxError)}>
        <TextInput
          inputMode="decimal"
          value={taxRate}
          onChange={(e) => setTaxRate(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Currency" hint="ISO code, e.g. USD">
        <TextInput
          value={currency}
          onChange={(e) => setCurrency(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Payment instructions">
        <textarea
          rows={3}
          value={paymentInstructions}
          onChange={(e) => setPaymentInstructions(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Remit to">
        <textarea
          rows={3}
          value={remitTo}
          onChange={(e) => setRemitTo(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Default notes">
        <textarea
          rows={3}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          disabled={disabled}
        />
      </Field>
      <Field label="Thank-you message">
        <textarea
          rows={2}
          value={thankYou}
          onChange={(e) => setThankYou(e.target.value)}
          disabled={disabled}
        />
      </Field>

      <div>
        <MultiCombobox
          label="Deposit accounts"
          options={accountOptions}
          selected={depositIds}
          onChange={setDepositIds}
          placeholder="Search asset accounts"
          disabled={disabled}
        />
        <p className="ui-field__hint">
          Payment matching only looks at deposits into these accounts.
        </p>
      </div>

      <fieldset className="settings-radio-group">
        <legend>Custom fields</legend>
        <CustomFieldsEditor
          owner={{ business_id: business?.id ?? 0 }}
          fields={customFields}
          onChange={setCustomFields}
          disabled={disabled}
        />
        {submitted && customFieldsError !== null && (
          <InlineAlert tone="error">{customFieldsError}</InlineAlert>
        )}
      </fieldset>

      {saveError !== null && scopeGuardError === null && (
        <InlineAlert tone="error">{saveError}</InlineAlert>
      )}
      <div>
        <Button type="submit" variant="primary" disabled={disabled} loading={saving}>
          {business === null ? "Create business" : "Save business"}
        </Button>
      </div>
    </form>
  );
}

export function BusinessSettingsSection({
  repos,
  onBusinessesChanged,
}: BusinessSettingsSectionProps) {
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [accountOptions, setAccountOptions] = useState<MultiComboboxOption[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [version, setVersion] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function refresh(preferId?: number) {
    const list = await listBusinesses(repos, { includeArchived: true });
    setBusinesses(list);
    setSelection((current) => {
      if (preferId !== undefined) return preferId;
      if (current === "new") return current;
      if (typeof current === "number" && list.some((b) => b.id === current)) return current;
      return (list.find((b) => b.is_default) ?? list[0])?.id ?? null;
    });
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [list, accounts] = await Promise.all([
          listBusinesses(repos, { includeArchived: true }),
          repos.ledger.listAccounts(),
        ]);
        if (cancelled) return;
        setAccountOptions(
          accounts
            .filter((a) => a.type === "ASSET" && !a.placeholder && !a.archived)
            .map((a) => ({ value: String(a.id), label: a.name })),
        );
        setBusinesses(list);
        setSelection((list.find((b) => b.is_default) ?? list[0])?.id ?? null);
      } catch (e) {
        if (!cancelled) {
          setBusinesses([]);
          setActionError(errorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  if (businesses === null) {
    return (
      <Card title="Business">
        <p role="status">Loading…</p>
      </Card>
    );
  }

  const selected =
    typeof selection === "number" ? (businesses.find((b) => b.id === selection) ?? null) : null;

  async function runAction(action: () => Promise<void>, message: string, notify: boolean) {
    setActionError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
      setVersion((v) => v + 1);
      setNotice(message);
      if (notify) onBusinessesChanged?.();
    } catch (e) {
      setActionError(errorMessage(e));
    }
  }

  async function handleSaved(id: number, created: boolean, error?: string) {
    setActionError(null);
    try {
      await refresh(id);
      setVersion((v) => v + 1);
      if (error !== undefined) {
        setNotice(null);
        setActionError(`The business was created, but saving its details failed: ${error}`);
      } else {
        setNotice("Business saved.");
      }
      if (created) onBusinessesChanged?.();
    } catch (e) {
      setNotice(null);
      setActionError(errorMessage(e));
    }
  }

  const empty = businesses.length === 0 && selection !== "new";

  return (
    <Card
      title="Business"
      actions={
        !empty ? (
          <Button
            onClick={() => {
              setNotice(null);
              setActionError(null);
              setSelection("new");
            }}
          >
            Add business
          </Button>
        ) : undefined
      }
    >
      <div className="settings-stack">
        <Toast
          message={notice}
          durationMs={/\d/.test(notice ?? "") ? TOAST_LONG_DURATION_MS : undefined}
          onDismiss={() => setNotice(null)}
        />
        {actionError !== null && (
          <InlineAlert tone="error" onDismiss={() => setActionError(null)}>
            {actionError}
          </InlineAlert>
        )}
        {empty ? (
          <EmptyState
            title="No business yet"
            description="Create a business to start invoicing."
            action={
              <Button variant="primary" onClick={() => setSelection("new")}>
                Create business
              </Button>
            }
          />
        ) : (
          <>
            {businesses.length > 0 && (
              <ul aria-label="Businesses" className="settings-radio-options">
                {businesses.map((b) => (
                  <li key={b.id} className="business-list-item">
                    <Button
                      variant={selection === b.id ? "primary" : "secondary"}
                      aria-pressed={selection === b.id}
                      onClick={() => {
                        setNotice(null);
                        setActionError(null);
                        setSelection(b.id);
                      }}
                    >
                      {b.name}
                      {b.is_default ? " (default)" : ""}
                      {b.archived ? " (archived)" : ""}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {selected !== null && (
              <div className="settings-radio-options">
                <Button
                  disabled={selected.is_default || selected.archived}
                  onClick={() =>
                    void runAction(
                      () => setDefaultBusiness(repos, selected.id),
                      `${selected.name} is now the default business.`,
                      false,
                    )
                  }
                >
                  Make default
                </Button>
                <Button
                  onClick={() =>
                    void runAction(
                      () => archiveBusiness(repos, selected.id, !selected.archived),
                      selected.archived
                        ? `${selected.name} was restored.`
                        : `${selected.name} was archived.`,
                      true,
                    )
                  }
                >
                  {selected.archived ? "Unarchive" : "Archive"}
                </Button>
              </div>
            )}
            {(selection === "new" || selected !== null) && (
              <BusinessEditor
                key={`${selection}:${version}`}
                repos={repos}
                business={selected}
                accountOptions={accountOptions}
                onSaveStart={() => setNotice(null)}
                onSaved={(id, created, error) => void handleSaved(id, created, error)}
              />
            )}
          </>
        )}
      </div>
    </Card>
  );
}
