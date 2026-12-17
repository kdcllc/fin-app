import { useEffect, useRef, useState } from "react";
import type { EntityPeriod, Repositories } from "../../core";
import { EntityDetailsPane } from "./EntityDetailsPane";
import { EntityListPane, type EntityListPaneProps } from "./EntityListPane";
import type { EntityDetailsInfo, EntityDetailsSlots, EntityKind } from "./entity-types";

interface EntityWorkspaceProps {
  repos: Repositories;
  kind: EntityKind;
  period: EntityPeriod;
  list: Omit<EntityListPaneProps, "onActivate" | "onOpen">;
  details: EntityDetailsInfo | null;
  slots?: EntityDetailsSlots;
}

type FocusTarget = { target: "details" | "row" };

/**
 * List and details side by side (CSS container query), one at a time below 760px. The
 * hidden pane keeps its layout (`visibility`), so the list keeps its scroll position.
 */
export function EntityWorkspace({
  repos,
  kind,
  period,
  list,
  details,
  slots,
}: EntityWorkspaceProps) {
  const [view, setView] = useState<"list" | "details">("list");
  const [focusRequest, setFocusRequest] = useState<FocusTarget | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLElement>(null);

  // The shown entity is gone (deleted): one-pane layouts go back to the list.
  if (details === null && view === "details") {
    setView("list");
    setFocusRequest({ target: "row" });
  }

  // Runs after the view change is rendered, so the target is visible when it takes focus.
  useEffect(() => {
    if (!focusRequest) return;
    if (focusRequest.target === "details") detailsRef.current?.focus();
    else {
      const row = rootRef.current?.querySelector<HTMLElement>(
        '[role="listbox"] [role="option"][aria-selected="true"]',
      );
      (
        row ?? rootRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')
      )?.focus();
    }
  }, [focusRequest]);

  function activate(id: number, focusDetails: boolean) {
    list.onSelect(id);
    setView("details");
    if (focusDetails) setFocusRequest({ target: "details" });
  }

  /** Same action as the Edit button; the double-click's first click already selected the row. */
  function open(id: number) {
    const edit = details?.actions.primary;
    if (details?.id === id && edit && !edit.disabled) edit.onClick();
  }

  function back() {
    setView("list");
    setFocusRequest({ target: "row" });
  }

  return (
    <div className="entity-host">
      <div ref={rootRef} className="entity-workspace" data-view={view}>
        <EntityListPane {...list} onActivate={activate} onOpen={open} />
        <EntityDetailsPane
          ref={detailsRef}
          repos={repos}
          kind={kind}
          info={details}
          period={period}
          onBack={back}
          {...slots}
        />
      </div>
    </div>
  );
}
