import { useEffect, useRef, useState, type FormEvent, type JSX, type ReactNode } from "react";
import { Button, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  bankDetailsFieldsFor,
  type BankDetailsField,
  type LedgerAccount,
  type TaxLine,
} from "../../core";
import {
  TYPE_HINTS,
  TYPE_LABELS,
  accountPath,
  describeSubtype,
  taxLineOptionText,
} from "./account-utils";
import {
  BANK_GROUP_FIELDS,
  CONTACT_GROUP_FIELDS,
  NOTES_GROUP_FIELDS,
  derivedLast4,
  fieldLabel,
  type DetailsFormErrors,
  type DetailsFormKey,
  type DetailsFormState,
  type FormShape,
} from "./account-details-form";

export interface AccountDetailsFormProps {
  formId: string;
  form: DetailsFormState;
  errors: DetailsFormErrors;
  shape: FormShape;
  accountsById: Map<number, LedgerAccount>;
  parentOptions: LedgerAccount[];
  editing: LedgerAccount | null;
  taxLineGroups: Array<{ form: string; lines: TaxLine[] }>;
  taxLoaded: boolean;
  bankLoaded: boolean;
  /** Stored details exist for fields the chosen subtype hides. */
  hiddenNote: boolean;
  /** Last characters of the statement-derived account number, or `null` with no suggestion. */
  suggestion: string | null;
  /** Which field takes focus when the form opens. */
  initialFocus: "name" | "bank_name";
  /** Called with the control name whenever the user edits a control. */
  onEdited: (name: string) => void;
  /** Top-of-form save error. */
  error: string | null;
  /** Id of the focusable wrapper around the save error. */
  errorId: string;
  readOnly: boolean;
  onChange: (next: DetailsFormState) => void;
  onBlurField: (key: DetailsFormKey) => void;
  onUseSuggestion: () => void;
  onSubmit: (event: FormEvent) => void;
}

const WIDE: readonly BankDetailsField[] = ["address", "notes"];
const NUMERIC: readonly BankDetailsField[] = ["routing_number", "wire_routing_number"];
const CODES: readonly BankDetailsField[] = [
  "routing_number",
  "wire_routing_number",
  "swift_code",
  "account_number",
];

/** A read-only value laid out like a field: label above, plain text below. */
function StaticField({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="ui-field">
      <span className="ui-field__label">{label}</span>
      <div className="account-details-form__static">{children}</div>
    </div>
  );
}

function Section({ legend, children }: { legend: string; children: ReactNode }): JSX.Element {
  return (
    <fieldset className="account-details-form__section">
      <legend>{legend}</legend>
      <div className="account-details-form__grid">{children}</div>
    </fieldset>
  );
}

export function AccountDetailsForm(props: AccountDetailsFormProps): JSX.Element {
  const { form, errors, shape, editing, onChange, onBlurField } = props;
  const [showNumber, setShowNumber] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const readOnlyRef = useRef<HTMLDivElement>(null);

  // When the book turns read-only mid-edit, bring the reason into view; focus stays put.
  useEffect(() => {
    if (props.readOnly) readOnlyRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [props.readOnly]);

  useEffect(() => {
    const wanted =
      props.initialFocus === "bank_name"
        ? formRef.current?.querySelector<HTMLElement>('[name="bank_name"]')
        : null;
    (wanted ?? nameRef.current)?.focus();
    // Only the first render decides where focus starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const derived = derivedLast4(form, shape);
  const last4Value = derived ?? form.last4;

  function setDetail(field: BankDetailsField, value: string) {
    onChange({ ...form, details: { ...form.details, [field]: value } });
  }

  function bankField(field: BankDetailsField): JSX.Element {
    const label = fieldLabel(field, shape.subtype);
    const common = {
      name: field,
      value: form.details[field],
      autoComplete: "off",
      onBlur: () => onBlurField(field),
    };
    const isAccount = field === "account_number";
    return (
      <Field
        key={field}
        label={label}
        error={errors[field]}
        hint={isAccount ? "Stored unencrypted in your book and its backups." : undefined}
        className={
          field === "notes"
            ? "account-details-form__wide account-details-form__notes"
            : WIDE.includes(field)
              ? "account-details-form__wide"
              : undefined
        }
      >
        {(p) =>
          WIDE.includes(field) ? (
            <textarea
              {...p}
              {...common}
              rows={field === "notes" ? 4 : 3}
              className="ui-input account-details-form__textarea"
              onChange={(e) => setDetail(field, e.target.value)}
            />
          ) : isAccount ? (
            <span className="account-details-form__secret">
              <TextInput
                {...p}
                {...common}
                type={showNumber ? "text" : "password"}
                spellCheck={false}
                className="account-details-form__code"
                onChange={(e) => setDetail(field, e.target.value)}
              />
              <Button
                size="sm"
                aria-label={showNumber ? "Hide account number" : "Show account number"}
                onClick={() => setShowNumber((s) => !s)}
              >
                {showNumber ? "Hide" : "Show"}
              </Button>
            </span>
          ) : (
            <TextInput
              {...p}
              {...common}
              type={field === "phone" ? "tel" : "text"}
              inputMode={NUMERIC.includes(field) ? "numeric" : undefined}
              spellCheck={CODES.includes(field) ? false : undefined}
              className={CODES.includes(field) ? "account-details-form__code" : undefined}
              onChange={(e) => setDetail(field, e.target.value)}
            />
          )
        }
      </Field>
    );
  }

  function group(title: string, fields: readonly BankDetailsField[]): JSX.Element | null {
    const shown = fields.filter((f) => shape.fields.includes(f));
    if (shown.length === 0) return null;
    return <Section legend={title}>{shown.map(bankField)}</Section>;
  }

  return (
    <form
      id={props.formId}
      ref={formRef}
      onChange={(e) => {
        const name = (e.target as unknown as HTMLInputElement).name;
        if (name) props.onEdited(name);
      }}
      onSubmit={props.onSubmit}
      aria-label="Account form"
      className="account-details-form"
      noValidate
    >
      {props.error !== null ? (
        <div id={props.errorId} tabIndex={-1} className="account-details-form__error">
          <InlineAlert tone="error">{props.error}</InlineAlert>
        </div>
      ) : null}
      {props.readOnly ? (
        <div ref={readOnlyRef} data-read-only-note="">
          <InlineAlert tone="info">
            This book is read-only, so details can&apos;t be changed.
          </InlineAlert>
        </div>
      ) : null}
      <Section legend="General">
        {editing === null ? (
          <InlineAlert tone="info">
            Choose the parent by what the account is. A checking, savings or cash account goes under
            Assets (then pick its subtype: Bank for checking). A credit card or a loan goes under
            Liabilities. Spending categories go under Expenses, and money you earn under Income.
            After saving, use Opening balance on the toolbar to enter its starting balance.
          </InlineAlert>
        ) : null}
        <Field label="Name" error={errors.name}>
          {(p) => (
            <TextInput
              {...p}
              ref={nameRef}
              name="name"
              autoComplete="off"
              value={form.name}
              onChange={(e) => onChange({ ...form, name: e.target.value })}
              onBlur={() => onBlurField("name")}
            />
          )}
        </Field>
        <Field
          label="Parent"
          error={errors.parentId}
          hint={shape.formType === null ? undefined : TYPE_HINTS[shape.formType]}
        >
          {(p) => (
            <Select
              {...p}
              name="parent_id"
              value={form.parentId}
              onChange={(e) =>
                onChange({
                  ...form,
                  parentId: e.target.value,
                  // Edit mode keeps the type (and so the subtype); add mode may change type.
                  subtype: editing !== null ? form.subtype : "",
                })
              }
              onBlur={() => onBlurField("parentId")}
            >
              <option value="">Select a parent…</option>
              {props.parentOptions.map((account) => (
                <option key={account.id} value={account.id}>
                  {accountPath(account, props.accountsById)}
                  {account.id === editing?.parent_id ? " (current)" : ""}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <StaticField label="Type">
          {shape.formType === null ? "—" : TYPE_LABELS[shape.formType]}
        </StaticField>
        {shape.subtypeChoices !== undefined ? (
          <Field label="Subtype">
            {(p) => (
              <Select
                {...p}
                name="subtype"
                value={form.subtype}
                onChange={(e) => onChange({ ...form, subtype: e.target.value })}
              >
                <option value="">None</option>
                {shape.subtypeChoices?.map((subtype) => (
                  <option key={subtype} value={subtype}>
                    {describeSubtype(subtype)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        ) : (
          <StaticField label="Subtype">
            <span className="account-details__unset">Not set</span>
          </StaticField>
        )}
        <Field
          label="Last 4 digits"
          error={errors.last4}
          hint={derived !== null ? "Taken from the account number." : undefined}
        >
          {(p) => (
            <TextInput
              {...p}
              name="last4"
              autoComplete="off"
              inputMode="numeric"
              value={last4Value}
              readOnly={derived !== null}
              className={derived !== null ? "account-details-form__derived" : undefined}
              onChange={(e) => onChange({ ...form, last4: e.target.value })}
              onBlur={() => onBlurField("last4")}
            />
          )}
        </Field>
        <Field label="Tax line">
          {(p) => (
            <Select
              {...p}
              name="tax_line"
              value={form.taxLineId}
              disabled={!props.taxLoaded}
              onChange={(e) => onChange({ ...form, taxLineId: e.target.value })}
            >
              <option value="">None</option>
              {props.taxLineGroups.map((g) => (
                <optgroup key={g.form} label={g.form}>
                  {g.lines.map((line) => (
                    <option key={line.id} value={line.id}>
                      {taxLineOptionText(line)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </Select>
          )}
        </Field>
      </Section>
      {!props.bankLoaded &&
      editing !== null &&
      !editing.placeholder &&
      bankDetailsFieldsFor(shape.subtype).length > 0 ? (
        <p className="account-details__note">Bank details couldn&apos;t be loaded.</p>
      ) : null}
      {shape.needsSubtype ? (
        <p className="account-details__note">Choose a subtype to add bank details.</p>
      ) : null}
      {props.suggestion !== null ? (
        <InlineAlert tone="info">
          <p>
            fin-app found this account&apos;s numbers in an imported statement (account ending in{" "}
            {props.suggestion}).
          </p>
          <Button size="sm" onClick={props.onUseSuggestion}>
            Use these numbers
          </Button>
        </InlineAlert>
      ) : null}
      {group("Bank details", BANK_GROUP_FIELDS)}
      {group("Contact", CONTACT_GROUP_FIELDS)}
      {group("Notes", NOTES_GROUP_FIELDS)}
      {props.hiddenNote ? (
        <p className="account-details__note">
          Saved bank details are kept but hidden for this subtype.
        </p>
      ) : null}
    </form>
  );
}
