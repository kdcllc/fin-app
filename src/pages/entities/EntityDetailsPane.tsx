import { forwardRef, useCallback, useId, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft } from "lucide-react";
import {
  ActionReason,
  Button,
  EmptyState,
  Money,
  OverflowMenu,
  type OverflowMenuItem,
} from "../../components";
import type { EntityPeriod, Repositories } from "../../core";
import { EntityTransactionsPane } from "./EntityTransactionsPane";
import { formatPeriodLabel } from "./entity-search";
import {
  KIND_LABEL,
  KIND_PLURAL,
  KIND_TITLE,
  type EntityDetailsInfo,
  type EntityDetailsSlots,
  type EntityKind,
} from "./entity-types";

export interface EntityDetailsPaneProps extends EntityDetailsSlots {
  repos: Repositories;
  kind: EntityKind;
  /** The selected entity; null shows the empty state. */
  info: EntityDetailsInfo | null;
  period: EntityPeriod;
  /** Escape inside the details, and the Back button of the one-pane layout. */
  onBack: () => void;
}

interface Summary {
  ref: string;
  count: number;
  totalCents: number;
}

/** Header (always visible) plus a transactions body that scrolls on its own. */
export const EntityDetailsPane = forwardRef<HTMLElement, EntityDetailsPaneProps>(
  function EntityDetailsPane({ repos, kind, info, period, onBack, readOnly, onChanged }, ref) {
    const reasonId = useId();
    const actionsRef = useRef<HTMLDivElement>(null);
    const [summary, setSummary] = useState<Summary | null>(null);
    const ref0 = info ? `${kind}:${info.id}` : "";
    const onSummary = useCallback(
      (next: { count: number; totalCents: number } | null) =>
        setSummary(next && ref0 ? { ref: ref0, ...next } : null),
      [ref0],
    );

    if (info === null) {
      return (
        <aside
          ref={ref}
          tabIndex={-1}
          className="entity-details entity-details--empty"
          aria-label={`${KIND_TITLE[kind]} details`}
        >
          <EmptyState
            title={`Select ${kind === "account" ? "an" : "a"} ${KIND_LABEL[kind]}`}
            description={`Its details and transactions appear here. Use the arrow keys to move through the ${KIND_PLURAL[kind]}.`}
          />
        </aside>
      );
    }

    const { actions } = info;
    // The menu item unmounts on use; focus its button first so a dialog returns focus there.
    const menu: OverflowMenuItem[] = actions.menu.map((item) => ({
      ...item,
      onSelect: () => {
        actionsRef.current?.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus();
        item.onSelect();
      },
    }));
    const shown = summary?.ref === ref0 ? summary : null;

    function onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        onBack();
      }
    }

    return (
      <aside
        ref={ref}
        tabIndex={-1}
        className="entity-details"
        aria-label={`${info.name} transactions`}
        onKeyDown={onKeyDown}
      >
        <header className="entity-details__header">
          <Button size="sm" className="entity-details__back" onClick={onBack}>
            <ArrowLeft size={14} aria-hidden="true" />
            {`Back to ${KIND_PLURAL[kind]}`}
          </Button>
          <div className="entity-details__row">
            <div className="entity-details__titles">
              <p className="entity-details__kind">
                {KIND_TITLE[kind]}
                {info.badge ? ` · ${info.badge}` : ""}
              </p>
              <h2 className="entity-details__title" title={info.name}>
                {info.name}
              </h2>
              <p className="entity-details__summary">
                <span>{formatPeriodLabel(period)}</span>
                {shown ? (
                  <>
                    <span>{`${shown.count} transaction${shown.count === 1 ? "" : "s"}`}</span>
                    <span>
                      Total <Money cents={shown.totalCents} />
                    </span>
                  </>
                ) : (
                  <span aria-hidden="true">…</span>
                )}
              </p>
              {info.note ? <p className="entity-details__note">{info.note}</p> : null}
            </div>
            <div ref={actionsRef} className="entity-details__actions">
              <Button
                variant="primary"
                aria-label={actions.primary.ariaLabel}
                aria-describedby={actions.reason ? reasonId : undefined}
                disabled={actions.primary.disabled}
                title={actions.primary.title}
                onClick={actions.primary.onClick}
              >
                {actions.primary.label}
              </Button>
              {menu.length > 0 && <OverflowMenu label="More actions" items={menu} />}
            </div>
          </div>
          <ActionReason id={reasonId}>{actions.reason}</ActionReason>
        </header>
        <div className="entity-details__body" data-entity-scroll="">
          <EntityTransactionsPane
            repos={repos}
            kind={kind}
            id={info.id}
            name={info.name}
            period={period}
            onSummary={onSummary}
            readOnly={readOnly}
            onChanged={onChanged}
          />
        </div>
      </aside>
    );
  },
);
