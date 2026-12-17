/**
 * The purpose and tax line fields of the category form (Business module). Options follow the
 * purpose; the notes say where the purpose comes from and what saving would take away.
 */
import { useEffect, useState } from "react";
import { Button, Field, InlineAlert, Select } from "../../../components";
import {
  businessTaxLineOptions,
  listBusinesses,
  listCategoryPurposes,
  listPersonalTaxLineOptions,
  taxFormLabel,
  type Business,
  type CategoryPurposeRow,
  type PersonalTaxLineOption,
} from "../../../core";
import type { CategoryFormFieldsProps } from "../../../modules/types";
import {
  PERSONAL_KEY,
  PERSONAL_LABEL,
  REVIEW_KEY,
  REVIEW_LABEL,
  businessKey,
  keyToPurpose,
} from "./purpose-text";

interface Loaded {
  businesses: Business[];
  rows: CategoryPurposeRow[];
  personal: PersonalTaxLineOption[];
}

export function CategoryFormFields({
  repos,
  accountId,
  value,
  onChange,
  onOpenPage,
}: CategoryFormFieldsProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The purpose the form was opened with: whether "Needs review" is still offered.
  const [openedAs] = useState(value.purpose);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      listBusinesses(repos, { includeArchived: true }),
      listCategoryPurposes(repos),
      listPersonalTaxLineOptions(repos),
    ]).then(
      ([businesses, rows, personal]) => {
        if (!cancelled) setLoaded({ businesses, rows, personal });
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos]);

  if (error !== null) return <InlineAlert tone="error">{error}</InlineAlert>;
  if (loaded === null) return null;

  const purpose = keyToPurpose(value.purpose);
  const business =
    purpose.kind === "business"
      ? (loaded.businesses.find((b) => b.id === purpose.business_id) ?? null)
      : null;
  const treatment = business?.tax_treatment ?? null;
  const year = new Date().getFullYear();
  const lines =
    purpose.kind === "business"
      ? treatment === null
        ? []
        : businessTaxLineOptions(treatment, year)
            .filter((o) => o.kind === "expense" || o.kind === "cogs")
            .map((o) => ({ value: o.key, text: `Line ${o.line} · ${o.label}` }))
      : loaded.personal.map((o) => ({
          value: o.code,
          text: `${o.form} · ${o.line ? `line ${o.line} · ` : ""}${o.label}`,
        }));

  const row = accountId === null ? null : loaded.rows.find((r) => r.account_id === accountId);
  const parent =
    row?.parent_id == null
      ? null
      : (loaded.rows.find((r) => r.account_id === row.parent_id) ?? null);
  const inheritedFrom =
    row?.inherited && row.inherited_from !== null
      ? (loaded.rows.find((r) => r.account_id === row.inherited_from) ?? null)
      : null;
  const ownLine = row?.tax_line != null && row.tax_line.from_account_id === accountId;
  // A line the purpose no longer offers, such as a Schedule C line without a business, still shows.
  if (
    ownLine &&
    row?.tax_line != null &&
    value.taxLine !== "" &&
    !lines.some((l) => l.value === value.taxLine)
  ) {
    const { number, label } = row.tax_line;
    lines.unshift({
      value: value.taxLine,
      text: `Current: ${number ? `line ${number} · ` : ""}${label}`,
    });
  }
  const removesLine = ownLine && value.taxLine === "";
  const reviewKeepsParent =
    value.purpose === REVIEW_KEY && parent !== null && parent.purpose.kind === "business";
  const parentBusiness =
    parent !== null && parent.purpose.kind === "business"
      ? loaded.businesses.find(
          (b) => b.id === (parent.purpose as { business_id: number }).business_id,
        )
      : undefined;

  const options = loaded.businesses.filter(
    (b) => !b.archived || businessKey(b.id) === value.purpose,
  );

  return (
    <>
      <Field label="Purpose">
        <Select
          value={value.purpose}
          onChange={(event) => onChange({ purpose: event.currentTarget.value, taxLine: "" })}
        >
          <option value={PERSONAL_KEY}>{PERSONAL_LABEL}</option>
          {options.map((b) => (
            <option key={b.id} value={businessKey(b.id)}>
              {b.archived ? `${b.name} (archived)` : b.name}
            </option>
          ))}
          {(openedAs === REVIEW_KEY || value.purpose === REVIEW_KEY) && (
            <option value={REVIEW_KEY}>{REVIEW_LABEL}</option>
          )}
        </Select>
      </Field>
      {inheritedFrom !== null && (
        <p className="category-form__note">
          {`Its purpose comes from “${inheritedFrom.name}”. Choosing one here sets it on this category itself.`}
        </p>
      )}
      {business !== null && treatment === null ? (
        <InlineAlert tone="warning">
          <p>{`${business.name} has no tax form set, so a tax line cannot be chosen yet.`}</p>
          {onOpenPage !== undefined && (
            <Button size="sm" onClick={() => onOpenPage("business-settings")}>
              Open Business settings
            </Button>
          )}
        </InlineAlert>
      ) : (
        <Field
          label="Tax line"
          hint={
            treatment !== null && business !== null
              ? `Lines of ${taxFormLabel(treatment)}.`
              : undefined
          }
        >
          <Select
            value={value.taxLine}
            onChange={(event) => onChange({ ...value, taxLine: event.currentTarget.value })}
          >
            <option value="">None</option>
            {lines.map((l) => (
              <option key={l.value} value={l.value}>
                {l.text}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {removesLine && row?.tax_line != null && (
        <InlineAlert tone="warning">
          {`Saving with None removes its tax line (${row.tax_line.number ? `line ${row.tax_line.number} · ` : ""}${row.tax_line.label}).`}
        </InlineAlert>
      )}
      {reviewKeepsParent && (
        <InlineAlert tone="warning">
          {`Needs review leaves this subcategory with its parent’s business${
            parentBusiness ? `, ${parentBusiness.name}` : ""
          }. Choose Personal or another business to change that.`}
        </InlineAlert>
      )}
    </>
  );
}
