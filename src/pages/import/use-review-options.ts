/** What the review rows show besides their own fields: payee and category options, counts. */
import { useMemo } from "react";
import type { ImportReviewRow, LedgerAccount, Payee, PayeeMatch } from "../../core";
import type { ComboboxOption } from "../../components";
import { accountOptions } from "../account-options";
import { categoryStatesOf, ownAccountId } from "./categories";
import { nameKey } from "./duplicates";

export function useReviewOptions(
  rows: ImportReviewRow[],
  payees: Payee[],
  payeeMatches: ReadonlyMap<string, PayeeMatch>,
  accounts: LedgerAccount[],
  categorySetIds: ReadonlySet<string>,
) {
  const payeeKeys = useMemo(() => new Set(payees.map((p) => nameKey(p.name))), [payees]);

  /** Payee options per workbook name: its candidates first, then every other payee. */
  const payeeOptions = useMemo(() => {
    const all: ComboboxOption[] = payees
      .filter((p) => !p.archived)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({ id: p.id, label: p.name, group: "All payees" }));
    const byLabel = new Map<string, ComboboxOption[]>();
    for (const [label, match] of payeeMatches) {
      const suggested = new Map<number, ComboboxOption>();
      const suggest = (id: number, name: string) => {
        if (!suggested.has(id)) suggested.set(id, { id, label: name, group: "Suggested" });
      };
      if (match.payee_id !== null && match.name !== null) suggest(match.payee_id, match.name);
      for (const candidate of match.candidates) suggest(candidate.payee_id, candidate.name);
      byLabel.set(label, [...suggested.values(), ...all.filter((o) => !suggested.has(o.id))]);
    }
    return { all, byLabel };
  }, [payees, payeeMatches]);

  const allCategoryOptions = useMemo(() => accountOptions(accounts), [accounts]);
  const categoryOptionById = useMemo(
    () => new Map(allCategoryOptions.map((o) => [o.id, o])),
    [allCategoryOptions],
  );

  /** Per account name: the category options without the account itself. */
  const categoryOptionsFor = useMemo(() => {
    const result = new Map<string, ComboboxOption[]>();
    for (const { account_name } of rows) {
      if (result.has(account_name)) continue;
      const ownId = ownAccountId(account_name, accounts);
      result.set(
        account_name,
        ownId === undefined ? allCategoryOptions : allCategoryOptions.filter((o) => o.id !== ownId),
      );
    }
    return result;
  }, [rows, accounts, allCategoryOptions]);

  const categoryStates = useMemo(() => categoryStatesOf(rows, accounts), [rows, accounts]);

  /** How many rows `Apply to N similar rows` at each row would change. */
  const similarCounts = useMemo(() => {
    const bySource = new Map<string, ImportReviewRow[]>();
    for (const row of rows) {
      if (row.source_payee_label == null) continue;
      const group = bySource.get(row.source_payee_label);
      if (group) group.push(row);
      else bySource.set(row.source_payee_label, [row]);
    }
    const counts = new Map<string, number>();
    for (const group of bySource.values()) {
      const total = group.length;
      const payeeUnset = group.filter((r) => r.payee_set_by_user !== true).length;
      const categoryUnset = group.filter((r) => !categorySetIds.has(r.id)).length;
      const bothSet = group.filter(
        (r) => r.payee_set_by_user === true && categorySetIds.has(r.id),
      ).length;
      for (const row of group) {
        const payee = row.payee_set_by_user === true && row.payee_name.trim() !== "";
        const category = categorySetIds.has(row.id);
        if (payee && category) counts.set(row.id, total - bothSet);
        else if (payee) counts.set(row.id, payeeUnset);
        else if (category) counts.set(row.id, categoryUnset);
      }
    }
    return counts;
  }, [rows, categorySetIds]);

  return {
    payeeKeys,
    payeeOptions,
    allCategoryOptions,
    categoryOptionById,
    categoryOptionsFor,
    categoryStates,
    similarCounts,
  };
}

export type ReviewOptions = ReturnType<typeof useReviewOptions>;
