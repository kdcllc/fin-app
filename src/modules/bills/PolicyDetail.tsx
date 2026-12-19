/** One policy: its documents, upload, premium bills and unindexed files. */
import { useEffect, useState } from "react";
import type { InsuranceDocument, InsurancePolicy, Payee, Repositories } from "../../core";
import { PackageUpload } from "./PackageUpload";
import { PolicyDocuments } from "./PolicyDocuments";
import { PremiumBills } from "./PremiumBills";
import { UnindexedFiles } from "./UnindexedFiles";

export function PolicyDetail({
  repos,
  policy,
  payees,
  onChanged,
}: {
  repos: Repositories;
  policy: InsurancePolicy;
  payees: Payee[];
  onChanged: () => void;
}) {
  const [documents, setDocuments] = useState<InsuranceDocument[]>([]);

  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void repos.insurance
      .listDocuments(policy.id)
      .then((docs) => {
        if (!cancelled) setDocuments(docs);
      })
      .catch(() => {
        if (!cancelled) setDocuments([]);
      });
    return () => {
      cancelled = true;
    };
  }, [repos, policy.id, tick]);

  const changed = (): void => {
    setTick((n) => n + 1);
    onChanged();
  };

  return (
    <div className="insurance-detail">
      <h2>{`${policy.insurer}: ${policy.label}`}</h2>
      <PackageUpload repos={repos} policyId={policy.id} onStored={changed} />
      <PolicyDocuments
        repos={repos}
        policyId={policy.id}
        documents={documents}
        onChanged={changed}
      />
      <UnindexedFiles repos={repos} policyId={policy.id} onImported={changed} />
      <PremiumBills repos={repos} policy={policy} payees={payees} onChanged={onChanged} />
    </div>
  );
}
