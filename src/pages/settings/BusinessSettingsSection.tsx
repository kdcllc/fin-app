/**
 * Settings -> Business: list/add/archive businesses, set the default, and edit a profile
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
  TextInput,
  type MultiComboboxOption,
} from "../../components";
import {
  archiveBusiness,
  createBusiness,
  formatBpAsPercent,
  formatLocalIsoDate,
  listBusinesses,
  listCustomFields,
  listDepositAccounts,
  nextNumberPreview,
  parsePercentToBp,
  raiseNextSeq,
  saveCustomFields,
  setDefaultBusiness,
  setDepositAccounts,
  updateBusiness,
  validateLogoBase64,
  validateNumberPattern,
  type Business,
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
};

interface BusinessEditorProps {
  repos: Repositories;
  business: Business | null;
  accountOptions: MultiComboboxOption[];
  onSaved: (id: number, created: boolean, error?: string) => void;
}

function BusinessEditor({ repos, business, accountOptions, onSaved }: BusinessEditorProps) {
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
  const [resetYearly, setResetYearly] = useState(base.seq_reset_yearly);
  const effectiveSeq = resetYearly && base.seq_year !== currentYear ? 1 : base.next_seq;
  const [creditPattern, setCreditPattern] = useState(base.credit_number_pattern);
  const [paymentInstructions, setPaymentInstructions] = useState(base.payment_instructions ?? "");
  const [remitTo, setRemitTo] = useState(base.remit_to ?? "");
  const [notes, setNotes] = useState(base.default_notes ?? "");
  const [thankYou, setThankYou] = useState(base.thank_you_message ?? "");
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
    !Number.isSafeInteger(nextSeqValue) || nextSeqValue < 1
      ? "Enter a whole number of 1 or more"
      : nextSeqValue < effectiveSeq
        ? `The next number can only be raised (currently ${effectiveSeq})`
        : null;
  const logoStoredError = logo !== null ? validateLogoBase64(logo) : null;

  const preview = useMemo(() => {
    if (patternError !== null || creditPatternError !== null) return null;
    try {
      const sample: Business = {
        ...base,
        number_pattern: pattern,
        credit_number_pattern: creditPattern,
        seq_reset_yearly: resetYearly,
        next_seq: Number.isSafeInteger(nextSeqValue) && nextSeqValue >= 1 ? nextSeqValue : 1,
        // An edited next number is saved against the current year (see `raiseNextSeq`).
        seq_year: nextSeqValue !== effectiveSeq ? Number(today.slice(0, 4)) : base.seq_year,
      };
      return {
        invoice: nextNumberPreview(sample, today),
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
    nextSeqValue,
    effectiveSeq,
    patternError,
    creditPatternError,
    today,
  ]);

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
    if (hasErrors || taxBp === null) return;
    setSaving(true);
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
        credit_number_pattern: creditPattern,
        default_tax_rate_bp: taxBp,
        currency: currency.trim() === "" ? "USD" : currency.trim().toUpperCase(),
      };
      const saved =
        business === null
          ? await createBusiness(repos, fields)
          : await updateBusiness(repos, business.id, fields);
      createdId = business === null ? saved.id : null;
      if (nextSeqValue > effectiveSeq) {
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
        <Field
          label="Invoice number pattern"
          hint="Tokens: {YYYY} {YY} {MM} {SEQ:4} (exactly one {SEQ}), {CUST}"
          error={patternError}
        >
          <TextInput
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            disabled={disabled}
          />
        </Field>
        <Field label="Next invoice number" error={show(nextSeqError)}>
          <TextInput
            inputMode="numeric"
            value={nextSeq}
            onChange={(e) => setNextSeq(e.target.value)}
            disabled={disabled}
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

      {saveError !== null && <InlineAlert tone="error">{saveError}</InlineAlert>}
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
        {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
        {actionError !== null && <InlineAlert tone="error">{actionError}</InlineAlert>}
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
                onSaved={(id, created, error) => void handleSaved(id, created, error)}
              />
            )}
          </>
        )}
      </div>
    </Card>
  );
}
