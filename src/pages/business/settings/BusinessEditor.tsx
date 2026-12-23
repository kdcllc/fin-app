/**
 * The business editor: one form with tabs (Profile, Tax & accounts, Invoices & estimates, Email,
 * Late fees, Custom fields) and a single Save button below them. All field state lives here, so
 * switching tabs (which unmounts a panel) never loses an edit. Persistence goes through `src/core`.
 */
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Button,
  Checkbox,
  Field,
  InlineAlert,
  MultiCombobox,
  Select,
  TabPanel,
  Tabs,
  TextInput,
  type MultiComboboxOption,
} from "../../../components";
import { tabPanelId } from "../../../components/tab-ids";
import {
  allowedTaxTreatments,
  createBusiness,
  DEFAULT_EMAIL_TEMPLATES,
  defaultTaxTreatment,
  EMAIL_PLACEHOLDERS,
  formatBpAsPercent,
  formatLocalIsoDate,
  listBusinessAccounts,
  listCustomFields,
  listDepositAccounts,
  nextEstimateNumberPreview,
  nextNumberPreview,
  parseMoneyToCents,
  parsePercentToBp,
  raiseNextSeq,
  resolveEmailTemplate,
  saveCustomFields,
  setBusinessAccounts,
  setDepositAccounts,
  taxFormLabel,
  updateBusiness,
  validateLogoBase64,
  validateNumberPattern,
  type Business,
  type Customer,
  type LateFeeKind,
  type LedgerAccount,
  type LegalStructure,
  type NewBusiness,
  type NewCustomField,
  type Repositories,
  type TaxTreatment,
} from "../../../core";
import { readLogoPng } from "../../../invoice-files";
import { CategoriesTab } from "./CategoriesTab";
import { NumberPatternHelper } from "./NumberPatternHelper";
import { OutlookConnection } from "./OutlookConnection";
import { CustomFieldsEditor } from "../CustomFieldsEditor";
import {
  blankToNull,
  chosenAccountLabels,
  EDITOR_TABS,
  EDITOR_TABS_PREFIX,
  EMAIL_KINDS,
  errorMessage,
  firstErrorTab,
  isOfferedBusinessAccount,
  LEGAL_STRUCTURE_OPTIONS,
  lateFeeValueText,
  NEW_BUSINESS_DEFAULTS,
  TAX_TREATMENT_LABELS,
  unknownPlaceholders,
  type EditorTabId,
  type EmailDrafts,
} from "./business-editor-state";

type SeqScope = Business["seq_scope"];

/** A stand-in customer so the numbering preview shows a realistic `{CUST}`. */
const PREVIEW_CUSTOMER = { external_id: "ACME", next_seq: 1, seq_year: null } as Customer;

export interface BusinessEditorProps {
  repos: Repositories;
  business: Business | null;
  /** Every ledger account; the editor filters what each field offers. */
  accounts: LedgerAccount[];
  /** The open tab; owned by the parent so it survives the remount after a save. */
  tab: EditorTabId;
  onTabChange: (tab: EditorTabId) => void;
  /** Tells the parent whether the form has edits that a save has not written yet. */
  onDirtyChange?: (dirty: boolean) => void;
  onSaveStart?: () => void;
  onSaved: (id: number, created: boolean, error?: string) => void;
}

export function BusinessEditor({
  repos,
  business,
  accounts,
  tab,
  onTabChange: setTab,
  onDirtyChange,
  onSaveStart,
  onSaved,
}: BusinessEditorProps) {
  const base = business ?? NEW_BUSINESS_DEFAULTS;
  const [focusTick, setFocusTick] = useState(0);
  const [name, setName] = useState(base.name);
  const [legalName, setLegalName] = useState(base.legal_name ?? "");
  const [address, setAddress] = useState(base.address ?? "");
  const [email, setEmail] = useState(base.email ?? "");
  const [phone, setPhone] = useState(base.phone ?? "");
  const [website, setWebsite] = useState(base.website ?? "");
  const [taxId, setTaxId] = useState(base.tax_id ?? "");
  const [slogan, setSlogan] = useState(base.slogan ?? "");
  const [structure, setStructure] = useState<LegalStructure | "">(base.legal_structure ?? "");
  const [treatment, setTreatment] = useState<TaxTreatment | null>(base.tax_treatment);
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
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [takenIds, setTakenIds] = useState<ReadonlySet<string>>(new Set());
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [customFields, setCustomFields] = useState<NewCustomField[]>([]);
  const [childrenLoaded, setChildrenLoaded] = useState(business === null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const businessId = business?.id ?? null;
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      repos.businessFinance.listAllBusinessAccounts(),
      businessId === null ? Promise.resolve(null) : listDepositAccounts(repos, businessId),
      businessId === null ? Promise.resolve(null) : listBusinessAccounts(repos, businessId),
      businessId === null
        ? Promise.resolve(null)
        : listCustomFields(repos, { business_id: businessId }),
    ])
      .then(([all, deposits, own, fields]) => {
        if (cancelled) return;
        setTakenIds(
          new Set(all.filter((r) => r.business_id !== businessId).map((r) => String(r.account_id))),
        );
        if (deposits !== null) setDepositIds(deposits.map(String));
        if (own !== null) setAccountIds(own.map(String));
        if (fields !== null) {
          setCustomFields(
            fields.map((f) => ({
              label: f.label,
              value: f.value,
              print_on_invoice: f.print_on_invoice,
            })),
          );
        }
        setChildrenLoaded(true);
      })
      .catch((e: unknown) => {
        if (!cancelled) setSaveError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, businessId]);

  // After a failed save the first tab with an error is open; focus its first invalid field.
  useEffect(() => {
    if (focusTick === 0) return;
    const panel = document.getElementById(tabPanelId(EDITOR_TABS_PREFIX, tab));
    const target =
      panel?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      (tab === "custom"
        ? panel?.querySelector<HTMLElement>(
            `[aria-label="Custom field ${customFields.findIndex((f) => f.label.trim() === "") + 1} label"]`,
          )
        : null) ??
      panel?.querySelector<HTMLElement>("[data-error-target] input") ??
      panel?.querySelector<HTMLElement>("[data-error-target]");
    target?.focus();
    // Only a new save attempt moves focus; switching tabs by hand must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTick]);

  const depositOptions = useMemo<MultiComboboxOption[]>(
    () =>
      accounts
        .filter((a) => a.type === "ASSET" && !a.placeholder && !a.archived)
        .map((a) => ({ value: String(a.id), label: a.name })),
    [accounts],
  );
  const businessAccountOptions = useMemo<MultiComboboxOption[]>(
    () =>
      accounts
        .filter((a) => isOfferedBusinessAccount(a) && !takenIds.has(String(a.id)))
        .map((a) => ({ value: String(a.id), label: a.name })),
    [accounts, takenIds],
  );
  const accountChipLabels = useMemo(
    () =>
      chosenAccountLabels(
        accountIds,
        accounts,
        new Set(businessAccountOptions.map((o) => o.value)),
      ),
    [accountIds, accounts, businessAccountOptions],
  );

  const depositChipLabels = useMemo(
    () => chosenAccountLabels(depositIds, accounts, new Set(depositOptions.map((o) => o.value))),
    [depositIds, accounts, depositOptions],
  );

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
  const customFieldsError = customFields.some((f) => f.label.trim() === "")
    ? "Every custom field needs a label"
    : null;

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

  const errorTabs = new Set<EditorTabId>();
  if (nameError !== null || logoStoredError !== null) errorTabs.add("profile");
  if (
    termsError !== null ||
    taxError !== null ||
    patternError !== null ||
    creditPatternError !== null ||
    nextSeqError !== null ||
    estimatePatternError !== null ||
    estimateDaysError !== null
  ) {
    errorTabs.add("invoices");
  }
  if (lateDaysError !== null || lateValueError !== null) errorTabs.add("late");
  if (customFieldsError !== null) errorTabs.add("custom");
  const hasErrors = errorTabs.size > 0;
  const markedTabs = new Set<EditorTabId>(submitted ? errorTabs : []);
  if (accountsError !== null) markedTabs.add("tax");
  const show = (message: string | null) => (submitted ? message : null);

  // Unsaved edits: the form compared with its state once the stored values were loaded.
  const snapshot = JSON.stringify([
    name,
    legalName,
    address,
    email,
    phone,
    website,
    taxId,
    slogan,
    structure,
    treatment,
    logo,
    terms,
    taxRate,
    currency,
    pattern,
    nextSeq,
    scope,
    resetYearly,
    creditPattern,
    paymentInstructions,
    remitTo,
    notes,
    thankYou,
    estimatePattern,
    estimateDays,
    emails,
    lateKind,
    lateValue,
    lateDays,
    [...depositIds].sort(),
    [...accountIds].sort(),
    customFields,
  ]);
  const [baseline, setBaseline] = useState<string | null>(null);
  if (childrenLoaded && baseline === null) setBaseline(snapshot);
  const dirty = baseline !== null && snapshot !== baseline;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const allowedTreatments = structure === "" ? [] : allowedTaxTreatments(structure);

  function changeStructure(value: LegalStructure | "") {
    setStructure(value);
    // Keep the current choice when the new structure still allows it.
    setTreatment((current) =>
      value === ""
        ? null
        : current !== null && allowedTaxTreatments(value).includes(current)
          ? current
          : defaultTaxTreatment(value),
    );
  }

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

  function showTab(id: EditorTabId) {
    setTab(id);
    setFocusTick((n) => n + 1);
  }

  /** A chosen account another business uses, checked fresh before anything is written. */
  async function findAccountConflict(): Promise<string | null> {
    const all = await repos.businessFinance.listAllBusinessAccounts();
    const taken = all.find(
      (r) => r.business_id !== businessId && accountIds.includes(String(r.account_id)),
    );
    if (taken === undefined) return null;
    const account = accounts.find((a) => a.id === taken.account_id);
    const owner = await repos.businesses.getBusiness(taken.business_id);
    return `${account?.name ?? "This account"} is already used by the business "${owner?.name ?? ""}". Remove it to save.`;
  }

  async function save() {
    setSubmitted(true);
    setSaveError(null);
    setAccountsError(null);
    if (hasErrors || taxBp === null || lateValueCents === null) {
      const first = firstErrorTab(errorTabs);
      if (first !== null) showTab(first);
      return;
    }
    setSaving(true);
    onSaveStart?.();
    let createdId: number | null = null;
    try {
      const conflict = await findAccountConflict();
      if (conflict !== null) {
        setSaving(false);
        setAccountsError(conflict);
        showTab("tax");
        return;
      }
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
        // Saved together or both null; core refuses a lone one.
        legal_structure: structure === "" ? null : structure,
        tax_treatment: structure === "" ? null : treatment,
      };
      const saved =
        business === null
          ? await createBusiness(repos, fields)
          : await updateBusiness(repos, business.id, fields);
      createdId = business === null ? saved.id : null;
      if (scope === "business" && nextSeqValue > effectiveSeq) {
        await raiseNextSeq(repos, saved.id, nextSeqValue, Number(today.slice(0, 4)));
      }
      if (business !== null || accountIds.length > 0) {
        try {
          await setBusinessAccounts(repos, saved.id, accountIds.map(Number));
        } catch (e) {
          if (business === null) throw e;
          // An edit stays on the form: the conflict is shown next to the accounts field.
          setSaving(false);
          setAccountsError(errorMessage(e));
          showTab("tax");
          return;
        }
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
        if (scope === "customer" && !pattern.includes("{CUST}")) showTab("invoices");
      }
    }
  }

  const disabled = saving || !childrenLoaded;
  // The core guard (customer scope without {CUST}) is shown next to the numbering controls.
  const scopeGuardError =
    saveError !== null && scope === "customer" && !pattern.includes("{CUST}") ? saveError : null;
  if (scopeGuardError !== null) markedTabs.add("invoices");

  // The Categories tab covers the whole book and saves at once, so it needs a saved business.
  const tabItems = EDITOR_TABS.filter((t) => t.id !== "categories" || business !== null).map(
    (t) => ({
      id: t.id,
      label: markedTabs.has(t.id) ? `${t.label} (has errors)` : t.label,
    }),
  );
  const panel = (id: EditorTabId, children: ReactNode) => (
    <TabPanel idPrefix={EDITOR_TABS_PREFIX} id={id} selected={tab === id}>
      <div className="settings-stack">{children}</div>
    </TabPanel>
  );

  return (
    <form
      className="settings-stack business-editor"
      aria-label="Business profile"
      noValidate
      data-error-tabs={[...markedTabs].join(" ")}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Tabs
        aria-label="Business settings sections"
        idPrefix={EDITOR_TABS_PREFIX}
        tabs={tabItems}
        selectedId={tab}
        onSelect={(id) => setTab(id as EditorTabId)}
        className="business-editor__tabs"
      />

      {panel(
        "profile",
        <>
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
            <TextInput
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              disabled={disabled}
            />
          </Field>
          <Field label="Website">
            <TextInput
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              disabled={disabled}
            />
          </Field>
          <Field label="Slogan">
            <TextInput
              value={slogan}
              onChange={(e) => setSlogan(e.target.value)}
              disabled={disabled}
            />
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
        </>,
      )}

      {panel(
        "tax",
        <>
          {structure === "" && (
            <InlineAlert tone="info">
              Choose a legal structure to get the tax report for this business.
            </InlineAlert>
          )}
          <Field
            label="Legal structure"
            hint="A DBA is a trade name, not a separate taxpayer: it is taxed as its owner. An LLC can elect to be taxed as a corporation. Check with a tax professional."
          >
            <Select
              value={structure}
              onChange={(e) => changeStructure(e.target.value as LegalStructure | "")}
              disabled={disabled}
            >
              <option value="">Not set</option>
              {LEGAL_STRUCTURE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Taxed as">
            <Select
              value={treatment ?? ""}
              onChange={(e) => setTreatment(e.target.value as TaxTreatment)}
              disabled={disabled || allowedTreatments.length <= 1}
            >
              {structure === "" && <option value="">Not set</option>}
              {allowedTreatments.map((value) => (
                <option key={value} value={value}>
                  {TAX_TREATMENT_LABELS[value]}
                </option>
              ))}
            </Select>
          </Field>
          {treatment !== null && structure !== "" ? (
            <p role="status" aria-label="Tax form">
              {`Form filed: ${taxFormLabel(treatment)}`}
            </p>
          ) : null}
          <Field label="Tax ID">
            <TextInput
              value={taxId}
              onChange={(e) => setTaxId(e.target.value)}
              disabled={disabled}
            />
          </Field>

          <div data-error-target={accountsError !== null ? "" : undefined}>
            <MultiCombobox
              label="Business accounts"
              showLabel
              options={businessAccountOptions}
              selected={accountIds}
              onChange={(next) => {
                setAccountIds(next);
                setAccountsError(null);
              }}
              chipLabels={accountChipLabels}
              placeholder="Search bank, savings, cash, credit card and loan accounts"
              disabled={disabled}
            />
            <p className="ui-field__hint">
              Spending in these accounts counts as this business&apos;s expenses. Accounts used by
              another business are not offered.
            </p>
            {accountsError !== null && <InlineAlert tone="error">{accountsError}</InlineAlert>}
          </div>

          <div>
            <MultiCombobox
              label="Deposit accounts"
              showLabel
              options={depositOptions}
              selected={depositIds}
              onChange={setDepositIds}
              chipLabels={depositChipLabels}
              placeholder="Search asset accounts"
              disabled={disabled}
            />
            <p className="ui-field__hint">
              Payment matching only looks at deposits into these accounts.
            </p>
          </div>
        </>,
      )}

      {panel(
        "invoices",
        <>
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
              error={patternError ?? scopeGuardError}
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
            <NumberPatternHelper
              disabled={disabled}
              canSetNext={scope !== "customer"}
              onUse={(next, seq) => {
                setPattern(next);
                if (seq !== null) setNextSeq(String(seq));
                setSaveError(null);
              }}
            />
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
        </>,
      )}

      {panel(
        "email",
        <>
          <OutlookConnection businessId={business?.id ?? null} />
          <fieldset className="settings-radio-group">
            <legend>Email templates</legend>
            <p className="ui-field__hint">
              Leave a field blank to use the default. Placeholders:{" "}
              {EMAIL_PLACEHOLDERS.map((placeholder) => (
                <code
                  key={placeholder}
                  className="business-settings-placeholder"
                >{`{${placeholder}}`}</code>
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
        </>,
      )}

      {panel(
        "late",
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
        </fieldset>,
      )}

      {panel(
        "custom",
        <fieldset className="settings-radio-group">
          <legend>Custom fields</legend>
          <CustomFieldsEditor
            owner={{ business_id: business?.id ?? 0 }}
            fields={customFields}
            onChange={setCustomFields}
            disabled={disabled}
          />
          {submitted && customFieldsError !== null && (
            <div data-error-target="" tabIndex={-1}>
              <InlineAlert tone="error">{customFieldsError}</InlineAlert>
            </div>
          )}
        </fieldset>,
      )}

      {business !== null && panel("categories", <CategoriesTab repos={repos} />)}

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
