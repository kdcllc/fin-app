/** "Add tax categories…": pick lines of a business's tax form and create one category per line. */
import { useEffect, useId, useState } from "react";
import { ListPlus } from "lucide-react";
import {
  Button,
  Checkbox,
  Dialog,
  Field,
  InlineAlert,
  Select,
  ToolbarButton,
} from "../../../components";
import {
  createTaxCategories,
  listBusinesses,
  listStarterTaxCategories,
  type Business,
  type StarterTaxCategory,
} from "../../../core";
import type { CategoryAddActionProps } from "../../../modules/types";

const LABEL = "Add tax categories…";

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface DialogProps extends CategoryAddActionProps {
  onClose: () => void;
}

function AddDialog({ repos, groupKey, onOpenPage, onChanged, onClose }: DialogProps) {
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [lines, setLines] = useState<StarterTaxCategory[] | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const selectId = useId();

  useEffect(() => {
    let cancelled = false;
    listBusinesses(repos).then(
      (all) => {
        if (cancelled) return;
        setBusinesses(all);
        const fromGroup = groupKey?.startsWith("business:")
          ? Number(groupKey.slice("business:".length))
          : null;
        setBusinessId(fromGroup ?? (all.length === 1 ? all[0].id : null));
      },
      (e: unknown) => {
        if (!cancelled) setError(messageOf(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, groupKey]);

  const business = businesses?.find((b) => b.id === businessId) ?? null;
  const noForm = business !== null && business.tax_treatment === null;

  useEffect(() => {
    if (businessId === null || noForm || business === null) return;
    let cancelled = false;
    listStarterTaxCategories(repos, businessId, new Date().getFullYear()).then(
      (list) => {
        if (cancelled) return;
        setLines(list);
        setPicked(new Set());
        setError(null);
      },
      (e: unknown) => {
        if (!cancelled) setError(messageOf(e));
      },
    );
    return () => {
      cancelled = true;
    };
    // `business` only changes with `businessId` or the loaded list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, businessId, noForm, business === null]);

  const open = (lines ?? []).filter((l) => l.already === null);
  const allPicked = open.length > 0 && open.every((l) => picked.has(l.line_key));

  function toggle(key: string, on: boolean) {
    const next = new Set(picked);
    if (on) next.add(key);
    else next.delete(key);
    setPicked(next);
  }

  async function save() {
    if (businessId === null || picked.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createTaxCategories(repos, businessId, [...picked]);
      const n = result.created.length;
      onChanged(
        `Added ${n} tax ${n === 1 ? "category" : "categories"}${
          business ? ` to ${business.name}` : ""
        }.`,
        result.created.map((c) => c.account_id),
      );
      onClose();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Add tax categories"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={busy || picked.size === 0}
            onClick={() => void save()}
          >
            {picked.size === 0
              ? "Create categories"
              : `Create ${picked.size} ${picked.size === 1 ? "category" : "categories"}`}
          </Button>
        </>
      }
    >
      <div className="entity-form tax-starter">
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
        {businesses !== null && businesses.length === 0 && (
          <InlineAlert tone="info">There is no business yet.</InlineAlert>
        )}
        {businesses !== null && groupKey === null && businesses.length > 1 && (
          <Field label="Business">
            <Select
              id={selectId}
              value={businessId === null ? "" : String(businessId)}
              onChange={(event) => {
                const next = event.currentTarget.value;
                setLines(null);
                setBusinessId(next === "" ? null : Number(next));
              }}
            >
              <option value="">Choose a business</option>
              {businesses.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {noForm && business !== null && (
          <InlineAlert tone="warning">
            <p>{`${business.name} has no tax form set, so there are no lines to add yet.`}</p>
            {onOpenPage !== undefined && (
              <Button size="sm" onClick={() => onOpenPage("business-settings")}>
                Open Business settings
              </Button>
            )}
          </InlineAlert>
        )}
        {lines !== null && (
          <>
            <Checkbox
              label="Select all lines"
              checked={allPicked}
              disabled={open.length === 0}
              onChange={(event) =>
                setPicked(
                  event.currentTarget.checked ? new Set(open.map((l) => l.line_key)) : new Set(),
                )
              }
            />
            <ul className="tax-starter__list" aria-label="Tax lines">
              {lines.map((l) => (
                <li key={l.line_key} className="tax-starter__item">
                  <Checkbox
                    label={`${l.line ? `Line ${l.line} · ` : ""}${l.label}`}
                    checked={l.already !== null || picked.has(l.line_key)}
                    disabled={l.already !== null}
                    onChange={(event) => toggle(l.line_key, event.currentTarget.checked)}
                  />
                  {l.already !== null && (
                    <span className="tax-starter__done">{`Done: ${l.already.name}`}</span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function AddTaxCategoriesAction(props: CategoryAddActionProps) {
  const [open, setOpen] = useState(false);
  const { placement, disabledReason } = props;
  const disabled = disabledReason !== undefined;
  return (
    <>
      {placement === "toolbar" ? (
        <ToolbarButton
          label={LABEL}
          icon={<ListPlus size={16} />}
          disabled={disabled}
          title={disabledReason}
          onClick={() => setOpen(true)}
        />
      ) : (
        <Button size="sm" disabled={disabled} title={disabledReason} onClick={() => setOpen(true)}>
          {LABEL}
        </Button>
      )}
      {open && <AddDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}
