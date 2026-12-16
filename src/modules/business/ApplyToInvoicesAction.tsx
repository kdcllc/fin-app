/** Register toolbar action: apply the selected business deposit to invoices. */
import { useEffect, useRef, useState } from "react";
import { FileCheck } from "lucide-react";
import { Button, Dialog, Field, Select, ToolbarButton } from "../../components";
import {
  findDepositContexts,
  listBusinesses,
  type DepositCandidate,
  type DepositContext,
} from "../../core";
import { LinkDepositDialog } from "../../pages/business/LinkDepositDialog";
import type { RegisterActionProps } from "../types";

/** The business deposit rows of one selected transaction, as found by `findDepositContexts`. */
interface DepositLookup {
  transactionId: number;
  contexts: DepositContext[];
}

/** The open "Which business is this deposit for?" chooser. */
interface BusinessChooser {
  contexts: DepositContext[];
  businessId: string;
}

export function ApplyToInvoicesAction({
  repos,
  transactionId,
  refreshKey,
  onStart,
  onDialogOpenChange,
  onDone,
}: RegisterActionProps) {
  // Whether any business exists (archived ones count): null until the lookup answered.
  const [businessLookup, setBusinessLookup] = useState<"some" | "none" | "failed" | null>(null);
  const [depositLookup, setDepositLookup] = useState<DepositLookup | null>(null);
  const [businessChooser, setBusinessChooser] = useState<BusinessChooser | null>(null);
  const [linkTarget, setLinkTarget] = useState<{
    businessId: number;
    deposit: DepositCandidate;
  } | null>(null);
  const dialogChangeRef = useRef(onDialogOpenChange);
  useEffect(() => {
    dialogChangeRef.current = onDialogOpenChange;
  });

  // The button only shows once at least one business exists; nothing shows before the answer.
  useEffect(() => {
    let cancelled = false;
    void listBusinesses(repos, { includeArchived: true })
      .then((list) => {
        if (!cancelled) setBusinessLookup(list.length > 0 ? "some" : "none");
      })
      .catch(() => {
        if (!cancelled) setBusinessLookup("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [repos, refreshKey]);

  // The selected transaction's business deposit rows. A lookup that fails leaves the
  // button disabled; a result for an earlier selection is never used.
  useEffect(() => {
    if (transactionId === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const contexts = await findDepositContexts(repos, transactionId);
        if (!cancelled) setDepositLookup({ transactionId, contexts });
      } catch {
        // The button stays disabled; no alert for a failed lookup.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, transactionId, refreshKey]);

  // Dialog rule: true while a dialog is open; false on close and on unmount.
  const dialogOpen = businessChooser !== null || linkTarget !== null;
  useEffect(() => {
    if (!dialogOpen) return;
    dialogChangeRef.current(true);
    return () => dialogChangeRef.current(false);
  }, [dialogOpen]);

  const depositContexts =
    transactionId !== null && depositLookup?.transactionId === transactionId
      ? depositLookup.contexts
      : null;
  const applicableContexts = (depositContexts ?? []).filter((c) => c.deposit.remaining_cents > 0);
  const applyTitle =
    businessLookup === "failed"
      ? "The businesses could not be loaded"
      : depositContexts === null || depositContexts.length === 0
        ? "Select a deposit into a business deposit account"
        : applicableContexts.length === 0
          ? "This deposit is fully applied to invoices"
          : "Apply this deposit to business invoices";

  function openApplyToInvoices() {
    if (applicableContexts.length === 0) return;
    onStart();
    if (applicableContexts.length === 1) {
      const [only] = applicableContexts;
      setLinkTarget({ businessId: only.business_id, deposit: only.deposit });
    } else {
      setBusinessChooser({
        contexts: applicableContexts,
        businessId: String(applicableContexts[0].business_id),
      });
    }
  }

  function continueWithBusiness(chooser: BusinessChooser) {
    const picked = chooser.contexts.find((c) => String(c.business_id) === chooser.businessId);
    setBusinessChooser(null);
    if (picked !== undefined) {
      setLinkTarget({ businessId: picked.business_id, deposit: picked.deposit });
    }
  }

  function handleDepositLinked(count: number) {
    setLinkTarget(null);
    onStart();
    onDone(`Deposit applied to ${count} invoice(s).`);
  }

  const showButton = businessLookup === "some" || businessLookup === "failed";

  return (
    <>
      {showButton && (
        <ToolbarButton
          label="Apply to invoices"
          icon={<FileCheck size={16} />}
          disabled={businessLookup === "failed" || applicableContexts.length === 0}
          title={applyTitle}
          onClick={openApplyToInvoices}
        />
      )}
      {/* The dialogs sit inside the toolbar, so they keep their key events from its handlers
          and from the register's. */}
      <div className="module-action-dialogs" onKeyDown={(event) => event.stopPropagation()}>
        <Dialog
          open={businessChooser !== null}
          title="Which business is this deposit for?"
          onClose={() => setBusinessChooser(null)}
          footer={
            <>
              <Button variant="secondary" onClick={() => setBusinessChooser(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => businessChooser !== null && continueWithBusiness(businessChooser)}
              >
                Continue
              </Button>
            </>
          }
        >
          {businessChooser !== null && (
            <Field label="Business">
              <Select
                value={businessChooser.businessId}
                onChange={(e) => {
                  const businessId = e.target.value;
                  setBusinessChooser((c) => (c === null ? c : { ...c, businessId }));
                }}
              >
                {businessChooser.contexts.map((c) => (
                  <option key={c.business_id} value={String(c.business_id)}>
                    {c.business_name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </Dialog>
        {linkTarget !== null && (
          <LinkDepositDialog
            repos={repos}
            businessId={linkTarget.businessId}
            deposit={linkTarget.deposit}
            onClose={() => setLinkTarget(null)}
            onLinked={handleDepositLinked}
          />
        )}
      </div>
    </>
  );
}
