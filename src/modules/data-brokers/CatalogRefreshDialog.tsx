/**
 * Review of a broker catalog refresh: every proposed change with a checkbox, and everything the
 * upstream list held that was not imported. Upstream values are shown as plain text only (never
 * links, never HTML). Nothing is written until Apply.
 */
import { useState } from "react";
import { Button, Checkbox, Dialog } from "../../components";
import type { CatalogChange, CatalogContact, CatalogRefreshPlan } from "../../core";
import { outcomeReasonText } from "./labels";

type Kind = CatalogChange["kind"];

const SECTIONS: readonly { kind: Kind; title: string; bulk: boolean }[] = [
  { kind: "added", title: "Added", bulk: true },
  { kind: "reactivated", title: "Registered again", bulk: true },
  { kind: "removed", title: "No longer registered", bulk: true },
  { kind: "changed", title: "Contact changed", bulk: false },
];

const val = (v: string | null): string => v ?? "none";

function contactLines(before: CatalogContact | null, after: CatalogContact | null): string[] {
  if (after === null) {
    return before === null ? [] : [`Mailbox: ${val(before.privacy_email)}`];
  }
  if (before === null) {
    return [`Mailbox: ${val(after.privacy_email)}`, `Opt-out page: ${val(after.opt_out_url)}`];
  }
  const out: string[] = [];
  if (before.privacy_email !== after.privacy_email) {
    out.push(`Mailbox: ${val(before.privacy_email)} → ${val(after.privacy_email)}`);
  }
  if (before.opt_out_url !== after.opt_out_url) {
    out.push(`Opt-out page: ${val(before.opt_out_url)} → ${val(after.opt_out_url)}`);
  }
  return out;
}

export interface CatalogRefreshDialogProps {
  plan: CatalogRefreshPlan;
  busy: boolean;
  onApply: (brokerIds: ReadonlySet<string>) => void;
  onClose: () => void;
}

export function CatalogRefreshDialog({ plan, busy, onApply, onClose }: CatalogRefreshDialogProps) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(plan.changes.filter((c) => c.default_selected).map((c) => c.broker_id)),
  );
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const setKind = (kind: Kind, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const c of plan.changes) {
        if (c.kind !== kind) continue;
        if (on) next.add(c.broker_id);
        else next.delete(c.broker_id);
      }
      return next;
    });

  const n = selected.size;
  const notImported = plan.outcomes.filter(
    (o) => o.outcome === "merged" || o.outcome === "skipped",
  );
  const upToDate = plan.changes.length === 0;

  const footer = upToDate ? (
    <Button variant="primary" onClick={onClose}>
      Close
    </Button>
  ) : (
    <>
      <Button variant="secondary" onClick={onClose} disabled={busy}>
        Cancel
      </Button>
      <Button variant="primary" disabled={n === 0 || busy} onClick={() => onApply(selected)}>
        {`Apply ${n} ${n === 1 ? "change" : "changes"}`}
      </Button>
    </>
  );

  return (
    <Dialog
      open
      title="Review the broker list"
      onClose={onClose}
      footer={footer}
      className="catalog-refresh-dialog"
    >
      {upToDate && <p>The catalog is up to date.</p>}
      {SECTIONS.map(({ kind, title, bulk }) => {
        const rows = plan.changes.filter((c) => c.kind === kind);
        if (rows.length === 0) return null;
        return (
          <section key={kind} className="catalog-refresh__section" aria-label={title}>
            <h3>{`${title} (${rows.length})`}</h3>
            {bulk && (
              <div className="catalog-refresh__bulk">
                <Button variant="secondary" onClick={() => setKind(kind, true)}>
                  {`Select all: ${title}`}
                </Button>
                <Button variant="secondary" onClick={() => setKind(kind, false)}>
                  {`Select none: ${title}`}
                </Button>
              </div>
            )}
            <ul className="catalog-refresh__list">
              {rows.map((c) => (
                <li key={c.broker_id} className="catalog-refresh__row">
                  <Checkbox
                    label={c.name}
                    checked={selected.has(c.broker_id)}
                    onChange={(e) => toggle(c.broker_id, e.target.checked)}
                  />
                  <div className="catalog-refresh__detail">
                    {contactLines(c.before, c.after).map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                    {c.mailbox_off_domain && (
                      <div className="catalog-refresh__warn">Mailbox on another domain</div>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <p className="catalog-refresh__note">
        Hand-checked people-search sites are never changed by a refresh.
      </p>
      <p className="catalog-refresh__note">
        {`${plan.counts.unchanged} unchanged, ${plan.counts.merged} merged into another row, ${plan.counts.skipped} skipped.`}
      </p>
      <details className="catalog-refresh__not-imported">
        <summary>{`Not imported (${notImported.length + plan.counts.not_registry})`}</summary>
        {notImported.length > 0 && (
          <ul>
            {notImported.map((o) => (
              <li key={o.upstream_id}>
                {`${o.name}: ${o.outcome === "merged" ? "merged" : "skipped"}${
                  o.reason ? ` (${outcomeReasonText(o.reason)})` : ""
                }`}
              </li>
            ))}
          </ul>
        )}
        {plan.not_registry.length > 0 && (
          <>
            <p>Rows from other sources, not part of the three state registries:</p>
            <ul>
              {plan.not_registry.map((r) => (
                <li key={r.source}>{`${r.source}: ${r.count}`}</li>
              ))}
            </ul>
          </>
        )}
      </details>
    </Dialog>
  );
}
