/**
 * The purpose and tax line fields of the category form (Business module). Options follow the
 * purpose; the notes say where the purpose comes from and what saving would take away.
 */
import { useEffect, useRef, useState } from "react";
import { Button, Field, InlineAlert, Select } from "../../../components";
import {
  businessTaxLineOptions,
  carryTaxLine,
  findTaxLineDef,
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
  purposeToKey,
} from "./purpose-text";

interface Loaded {
  businesses: Business[];
  rows: CategoryPurposeRow[];
  personal: PersonalTaxLineOption[];
}

export function CategoryFormFields({
  repos,
  accountId,
  parentId,
  value,
  onChange,
  onOpenPage,
}: CategoryFormFieldsProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What the form was opened with: whether "Needs review" is still offered, and the line to give
  // back when the first purpose is chosen again.
  const [opened] = useState(value);
  const openedAs = opened.purpose;
  const purposePicked = useRef(false);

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

  // A new subcategory starts with its parent's purpose, until one is chosen by hand.
  const proposed = loaded?.rows.find((r) => r.account_id === parentId)?.purpose;
  const proposedKey = proposed === undefined ? opened.purpose : purposeToKey(proposed);
  useEffect(() => {
    if (accountId !== null || loaded === null || purposePicked.current) return;
    if (value.purpose !== proposedKey) onChange({ purpose: proposedKey, taxLine: "" });
  }, [accountId, loaded, proposedKey, value.purpose, onChange]);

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
    parentId === null ? null : (loaded.rows.find((r) => r.account_id === parentId) ?? null);
  const moved = row !== undefined && row !== null && row.parent_id !== parentId;
  // Without a purpose of its own it takes the new parent's, or none at the top level.
  const followsMove =
    moved &&
    value.purpose === opened.purpose &&
    value.taxLine === opened.taxLine &&
    (row.inherited || row.purpose.kind === "review");
  const nextPurpose = parent?.purpose ?? { kind: "review" as const };
  const nextPurposeText =
    nextPurpose.kind === "business"
      ? (loaded.businesses.find((b) => b.id === nextPurpose.business_id)?.name ?? "a business")
      : nextPurpose.kind === "personal"
        ? PERSONAL_LABEL
        : REVIEW_LABEL;
  const inheritedFrom =
    row?.inherited && row.inherited_from !== null
      ? (loaded.rows.find((r) => r.account_id === row.inherited_from) ?? null)
      : null;
  const ownLine = row?.tax_line != null && row.tax_line.from_account_id === accountId;
  // With None it uses the tax line of the nearest category above it that has one.
  const lineText = (l: { number: string | null; label: string } | null | undefined) =>
    l == null ? null : `${l.number ? `line ${l.number} · ` : ""}${l.label}`;
  const linePlaced = moved || (accountId === null && parentId !== null);
  const lineNow = ownLine ? null : lineText(row?.tax_line);
  // The parent's line applies only when the category ends up with the parent's purpose.
  const parentLineApplies =
    parent !== null && (followsMove || value.purpose === purposeToKey(parent.purpose));
  const lineAfter = linePlaced ? (parentLineApplies ? lineText(parent?.tax_line) : null) : lineNow;
  const hasChildren = row != null && loaded.rows.some((r) => r.parent_id === row.account_id);
  const lineChange =
    linePlaced && parentLineApplies && value.taxLine === "" && !ownLine && lineAfter !== lineNow
      ? `Without a tax line of its own it uses its parent’s${hasChildren ? ", and so do its subcategories" : ""}: ${
          lineAfter ?? "none"
        }${accountId !== null ? ` (now ${lineNow ?? "none"})` : ""}. Choose a line here to keep one of its own.`
      : null;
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
  const stored = row?.stored_lines ?? [];
  /** The lines this category may bring to a business, best first: that business's own comes first. */
  const sourcesFor = (businessId: number) => [
    ...stored.filter((l) => l.business_id === businessId),
    ...(ownLine && row?.tax_line != null ? [row.tax_line] : []),
    ...stored.filter((l) => l.business_id === null),
    ...stored.filter((l) => l.business_id !== null && l.business_id !== businessId),
    ...(row?.tax_line != null ? [row.tax_line] : []),
  ];

  /** The line to propose for another purpose, or "" when nothing stored has a place there. */
  function lineFor(key: string): string {
    if (key === opened.purpose) return opened.taxLine;
    if (loaded === null) return "";
    const next = keyToPurpose(key);
    if (next.kind === "business") {
      const form = loaded.businesses.find((b) => b.id === next.business_id)?.tax_treatment;
      if (!form) return "";
      for (const source of sourcesFor(next.business_id)) {
        const carried = carryTaxLine(source, form, year);
        if (carried !== null) return carried;
      }
      return "";
    }
    const own = stored.find(
      (l) => l.code !== null && loaded.personal.some((o) => o.code === l.code),
    );
    return own?.code ?? "";
  }

  // Saving with None removes every stored line, shown before or not. An unchanged form stores only
  // the name, and a business without a tax form keeps what is stored.
  const changed = value.purpose !== opened.purpose || value.taxLine !== opened.taxLine;
  const formMissing = business !== null && treatment === null;
  /** Whether a stored line is the given line of the form shown, or lands on it. */
  const landsOn = (l: (typeof stored)[number], key: string) =>
    key !== "" &&
    (l.code === key ||
      l.line_key === key ||
      (treatment !== null && carryTaxLine(l, treatment, year) === key));
  const removed =
    changed && !formMissing
      ? stored.filter(
          (l) =>
            !landsOn(l, value.taxLine) &&
            (value.purpose !== opened.purpose ||
              ((value.taxLine === "" || !landsOn(l, opened.taxLine)) &&
                (purpose.kind === "personal" ||
                  l.business_id === null ||
                  (purpose.kind === "business" && l.business_id === purpose.business_id)))),
        )
      : [];
  const removedText = [
    ...new Set(removed.map((l) => `${l.number ? `line ${l.number} · ` : ""}${l.label}`)),
  ].join("; ");

  // "Deductible meals" has no line of its own on some forms: say where it goes.
  const chosen = treatment === null ? null : findTaxLineDef(treatment, value.taxLine);
  const landedFrom =
    chosen?.fallback === true
      ? stored.find(
          (l) =>
            l.code !== null &&
            l.label !== chosen.label &&
            treatment !== null &&
            carryTaxLine(l, treatment, year) === chosen.key,
        )
      : undefined;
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
      <Field
        label="Purpose"
        hint="Choose the business to count this category's spending in its reports and to pick from its tax lines. Personal keeps it out of business reports."
      >
        <Select
          value={value.purpose}
          onChange={(event) => {
            const next = event.currentTarget.value;
            purposePicked.current = true;
            onChange({ purpose: next, taxLine: lineFor(next) });
          }}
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
      {followsMove && (
        <p className="category-form__note">
          {`It has no purpose of its own, so ${
            parent === null ? "at the top level" : `inside “${parent.name}”`
          } its purpose is ${nextPurposeText}. Choosing one here sets it on this category itself.`}
        </p>
      )}
      {inheritedFrom !== null && !moved && (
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
            <option value="">
              {lineAfter === null ? "None" : `None (uses its parent’s: ${lineAfter})`}
            </option>
            {lines.map((l) => (
              <option key={l.value} value={l.value}>
                {l.text}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {lineChange !== null && <InlineAlert tone="warning">{lineChange}</InlineAlert>}
      {removed.length > 0 && (
        <InlineAlert tone="warning">
          {`Saving ${value.taxLine === "" ? "with None" : "also"} removes its tax line (${removedText}).`}
        </InlineAlert>
      )}
      {landedFrom !== undefined && chosen != null && treatment !== null && (
        <p className="category-form__note">
          {`${taxFormLabel(treatment)} has no separate line for “${landedFrom.label}”${
            landedFrom.number ? ` (Schedule C line ${landedFrom.number})` : ""
          }, so it goes on line ${chosen.lineNumber(year)}, ${chosen.label}.`}
        </p>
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
