/** Register toolbar action: assign the selected transaction to a business, or mark it not business. */
import { useEffect, useRef, useState } from "react";
import { Building2 } from "lucide-react";
import { Button, Dialog, Field, InlineAlert, Select, ToolbarButton } from "../../components";
import {
  getTransactionBusiness,
  listBusinesses,
  setTransactionBusiness,
  type Business,
  type TransactionBusinessInfo,
} from "../../core";
import type { RegisterActionProps } from "../types";

interface Lookup {
  transactionId: number;
  info: TransactionBusinessInfo;
}

function choiceOf(info: TransactionBusinessInfo): string {
  if (info.override === undefined) return "auto";
  return info.override === null ? "none" : String(info.override);
}

export function AssignBusinessAction({
  repos,
  transactionId,
  refreshKey,
  onStart,
  onDialogOpenChange,
  onDone,
}: RegisterActionProps) {
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("auto");
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const dialogChangeRef = useRef(onDialogOpenChange);
  useEffect(() => {
    dialogChangeRef.current = onDialogOpenChange;
  });

  // Every business (archived ones too, so an automatic result can still be named).
  useEffect(() => {
    let cancelled = false;
    void listBusinesses(repos, { includeArchived: true })
      .then((list) => {
        if (cancelled) return;
        setBusinesses(list);
        setLoadFailed(false);
      })
      .catch(() => {
        if (cancelled) return;
        setBusinesses([]);
        setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [repos, refreshKey]);

  // The selected transaction's current setting; a result for an earlier selection is never used.
  useEffect(() => {
    if (transactionId === null) return;
    let cancelled = false;
    void getTransactionBusiness(repos, transactionId)
      .then((info) => {
        if (!cancelled) setLookup({ transactionId, info });
      })
      .catch(() => {
        // The button stays disabled; no alert for a failed lookup.
      });
    return () => {
      cancelled = true;
    };
  }, [repos, transactionId, refreshKey]);

  // Dialog rule: true while the dialog is open; false on close and on unmount.
  useEffect(() => {
    if (!open) return;
    dialogChangeRef.current(true);
    return () => dialogChangeRef.current(false);
  }, [open]);

  const active = (businesses ?? []).filter((b) => !b.archived);
  const info =
    transactionId !== null && lookup?.transactionId === transactionId ? lookup.info : null;
  const reason =
    transactionId === null
      ? "Select a transaction to assign it to a business"
      : loadFailed
        ? "The businesses could not be loaded"
        : businesses !== null && active.length === 0
          ? "Add a business first"
          : info === null
            ? "Loading this transaction"
            : "Assign this transaction to a business";

  const accountBusiness =
    info?.account_business_id == null
      ? null
      : ((businesses ?? []).find((b) => b.id === info.account_business_id) ?? null);
  const businessName = (b: Business) => (b.archived ? `${b.name} (archived)` : b.name);
  const nameOf = (id: number | null) => {
    const found = (businesses ?? []).find((b) => b.id === id);
    return found ? businessName(found) : "a business";
  };
  // When categories decide lines, say what Automatic really does: each category once, then
  // what the other lines do.
  const categoryLines = [
    ...new Map((info?.category_lines ?? []).map((l) => [l.account_id, l])).values(),
  ];
  const otherLines =
    accountBusiness === null
      ? "any other line not business"
      : `any other line to ${businessName(accountBusiness)} (from the account)`;
  const automaticLabel =
    categoryLines.length > 0
      ? `Automatic: ${[
          ...categoryLines.map((l) =>
            l.business_id === null
              ? `${l.account_name} not business`
              : `${l.account_name} to ${nameOf(l.business_id)}`,
          ),
          otherLines,
        ].join(", ")}`
      : accountBusiness === null
        ? "Automatic (not business: no business account is involved)"
        : `Automatic (${businessName(accountBusiness)}, from the account)`;

  // No button without a business (archived ones count) and none before the lookup answered;
  // a failed lookup keeps it, disabled with its reason.
  const showButton = loadFailed || (businesses !== null && businesses.length > 0);

  function openDialog() {
    if (info === null) return;
    onStart();
    setChoice(choiceOf(info));
    setError(null);
    setOpen(true);
  }

  async function save() {
    if (transactionId === null) return;
    const value: "auto" | "none" | number =
      choice === "auto" || choice === "none" ? choice : Number(choice);
    try {
      await setTransactionBusiness(repos, transactionId, value);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    setOpen(false);
    onDone(
      value === "auto"
        ? "Business set to automatic."
        : value === "none"
          ? "Marked as not business."
          : `Assigned to ${(businesses ?? []).find((b) => b.id === value)?.name ?? "the business"}.`,
    );
  }

  return (
    <>
      {showButton && (
        <ToolbarButton
          label="Business…"
          icon={<Building2 size={16} />}
          disabled={info === null || active.length === 0}
          title={reason}
          onClick={openDialog}
        />
      )}
      <div className="module-action-dialogs" onKeyDown={(event) => event.stopPropagation()}>
        <Dialog
          open={open}
          title="Business for this transaction"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="secondary" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => void save()}>
                Save
              </Button>
            </>
          }
        >
          {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
          <Field
            label="Business"
            hint="A choice here applies to the whole payment, not to single lines."
          >
            <Select value={choice} onChange={(e) => setChoice(e.target.value)}>
              <option value="auto">{automaticLabel}</option>
              <option value="none">Not business</option>
              {(businesses ?? [])
                .filter((b) => !b.archived || b.id === info?.override)
                .map((b) => (
                  <option key={b.id} value={String(b.id)}>
                    {b.archived ? `${b.name} (archived)` : b.name}
                  </option>
                ))}
            </Select>
          </Field>
        </Dialog>
      </div>
    </>
  );
}
