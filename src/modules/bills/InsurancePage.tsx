/** Insurance page: policies, their documents, package upload and premium bills. */
import { useCallback, useEffect, useState } from "react";
import { Button, EmptyState, InlineAlert, PageHeader } from "../../components";
import { HelpLink } from "../../help";
import type { InsuranceDocument, InsurancePolicy, Payee } from "../../core";
import { useAccountChanges } from "../../account-changes";
import type { ModulePageProps } from "../types";
import { pagesReadText } from "./document-text";
import { PolicyDetail } from "./PolicyDetail";
import { PolicyForm } from "./PolicyForm";

type OwnerFilter = "all" | "personal" | "business";

type Mode = { kind: "none" } | { kind: "new" } | { kind: "edit"; policy: InsurancePolicy };

function term(p: InsurancePolicy): string {
  if (p.term_start === null && p.term_end === null) return "No term";
  return `${p.term_start ?? "?"} to ${p.term_end ?? "?"}`;
}

function readSummary(docs: InsuranceDocument[]): string {
  if (docs.length === 0) return "No documents";
  const unread = docs.reduce((n, d) => n + d.pages_unread, 0);
  const read = docs.reduce(
    (n, d) => n + (d.page_count ?? 0) - Math.min(d.pages_unread, d.page_count ?? 0),
    0,
  );
  if (unread === 0) return `${read} pages read`;
  if (docs.every((d) => d.page_count === null)) return pagesReadText(docs[0]);
  return `${read} pages read, ${unread} ${unread === 1 ? "page" : "pages"} not read`;
}

export function InsurancePage({ repos }: ModulePageProps) {
  const [policies, setPolicies] = useState<InsurancePolicy[]>([]);
  const [docs, setDocs] = useState<Record<number, InsuranceDocument[]>>({});
  const [payees, setPayees] = useState<Payee[]>([]);
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>("all");
  const [selected, setSelected] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: "none" });
  const [error, setError] = useState<string | null>(null);

  const [tick, setTick] = useState(0);
  const load = useCallback((): void => setTick((n) => n + 1), []);
  /** Payees changed on another page: reload the policy payee picker. */
  const { version: changes } = useAccountChanges();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await repos.insurance.listPolicies();
        const entries = await Promise.all(
          list.map(async (p) => [p.id, await repos.insurance.listDocuments(p.id)] as const),
        );
        const all = await repos.payees.list();
        if (cancelled) return;
        setPolicies(list);
        setDocs(Object.fromEntries(entries));
        setPayees(all);
      } catch (e) {
        if (!cancelled)
          setError(e instanceof Error ? e.message : "The policies could not be loaded.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, tick, changes]);

  const current = policies.find((p) => p.id === selected) ?? null;
  const shown = policies.filter((p) => ownerFilter === "all" || p.owner === ownerFilter);
  const coversText = (p: InsurancePolicy): string =>
    p.owner === "business" ? "Business" : "Personal";

  return (
    <section className="page insurance-page">
      <PageHeader
        title="Insurance"
        subtitle="Policies, their documents and premium bills."
        actions={
          <>
            <HelpLink topic="insurance" />
            <Button variant="primary" onClick={() => setMode({ kind: "new" })}>
              New policy
            </Button>
          </>
        }
      />
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {mode.kind !== "none" ? (
        <PolicyForm
          key={mode.kind === "edit" ? mode.policy.id : "new"}
          repos={repos}
          policy={mode.kind === "edit" ? mode.policy : null}
          payees={payees}
          onCancel={() => setMode({ kind: "none" })}
          onSaved={(saved) => {
            setMode({ kind: "none" });
            setSelected(saved.id);
            load();
          }}
        />
      ) : null}
      {policies.length > 0 ? (
        <div role="group" aria-label="Show policies" className="entity-actions-cell">
          {(["all", "personal", "business"] as const).map((f) => (
            <Button
              key={f}
              size="sm"
              variant={ownerFilter === f ? "primary" : undefined}
              aria-pressed={ownerFilter === f}
              onClick={() => setOwnerFilter(f)}
            >
              {f === "all" ? "All" : f === "personal" ? "Personal" : "Business"}
            </Button>
          ))}
        </div>
      ) : null}
      {policies.length === 0 ? (
        <EmptyState title="No policies yet" description="Create a policy to store its documents." />
      ) : (
        <table className="insurance-table">
          <thead>
            <tr>
              <th scope="col">Covers</th>
              <th scope="col">Insurer</th>
              <th scope="col">Policy</th>
              <th scope="col">Policy number</th>
              <th scope="col">Term</th>
              <th scope="col">Documents</th>
              <th scope="col">Pages</th>
              <th scope="col">
                <span className="ui-visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id} aria-selected={p.id === selected}>
                <td>{coversText(p)}</td>
                <td>{p.insurer}</td>
                <td>{p.label}</td>
                <td>{p.policy_number ?? ""}</td>
                <td>{term(p)}</td>
                <td>{(docs[p.id] ?? []).length}</td>
                <td>{readSummary(docs[p.id] ?? [])}</td>
                <td>
                  <Button size="sm" onClick={() => setSelected(p.id)}>
                    {`Open ${p.label}`}
                  </Button>
                  <Button size="sm" onClick={() => setMode({ kind: "edit", policy: p })}>
                    {`Edit ${p.label}`}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {current ? (
        <PolicyDetail
          key={current.id}
          repos={repos}
          policy={current}
          payees={payees}
          onChanged={load}
        />
      ) : null}
    </section>
  );
}
