/**
 * Business settings: list/add/archive businesses, set the default, and edit a profile in tabs
 * (see `BusinessEditor`). All persistence goes through `src/core`.
 */
import { useEffect, useState } from "react";
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  InlineAlert,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import {
  archiveBusiness,
  listBusinesses,
  setDefaultBusiness,
  type Business,
  type LedgerAccount,
  type Repositories,
} from "../../core";
import { useAccountChanges } from "../../account-changes";
import { BusinessEditor } from "./pages/settings/BusinessEditor";
import {
  EDITOR_TABS,
  errorMessage,
  type EditorTabId,
} from "./pages/settings/business-editor-state";

export interface BusinessSettingsSectionProps {
  repos: Repositories;
  onBusinessesChanged?: () => void;
  /**
   * A business and editor tab to open. Applied once per distinct business and tab; an unknown business or tab
   * is ignored. Unsaved edits are protected by the "Discard changes?" question.
   */
  focus?: { businessId: number; tab: string } | null;
}

type Selection = number | "new" | null;

/** The business and tab a focus request names, or null when either is unknown. */
function focusTarget(
  focus: BusinessSettingsSectionProps["focus"],
  list: Business[],
): { businessId: number; tab: EditorTabId } | null {
  if (focus === null || focus === undefined) return null;
  const tab = EDITOR_TABS.find((t) => t.id === focus.tab)?.id;
  if (tab === undefined || !list.some((b) => b.id === focus.businessId)) return null;
  return { businessId: focus.businessId, tab };
}

export function BusinessSettingsSection({
  repos,
  onBusinessesChanged,
  focus = null,
}: BusinessSettingsSectionProps) {
  const { notify: notifyOpenPages } = useAccountChanges();
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [discardPending, setDiscardPending] = useState<(() => void) | null>(null);
  const [editorTab, setEditorTab] = useState<EditorTabId>("profile");
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // The focus request already applied, so an unchanged one is not applied again.
  const [appliedFocusKey, setAppliedFocusKey] = useState<string | null>(null);

  async function refresh(preferId?: number) {
    const list = await listBusinesses(repos, { includeArchived: true });
    setBusinesses(list);
    setSelection((current) => {
      if (preferId !== undefined) return preferId;
      if (current === "new") return current;
      if (typeof current === "number" && list.some((b) => b.id === current)) return current;
      return (list.find((b) => b.is_default) ?? list[0])?.id ?? null;
    });
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [list, allAccounts] = await Promise.all([
          listBusinesses(repos, { includeArchived: true }),
          repos.ledger.listAccounts(),
        ]);
        if (cancelled) return;
        setAccounts(allAccounts);
        setBusinesses(list);
        const target = focusTarget(focus, list);
        setAppliedFocusKey(focus === null ? null : `${focus.businessId}:${focus.tab}`);
        if (target !== null) setEditorTab(target.tab);
        setSelection(target?.businessId ?? (list.find((b) => b.is_default) ?? list[0])?.id ?? null);
      } catch (e) {
        if (!cancelled) {
          setBusinesses([]);
          setActionError(errorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // The focus is read once, on load; a later change is handled below, while rendering.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos]);

  // A focus request after the page is open: select that business and tab, after the discard
  // question when the form has unsaved edits. Handled while rendering, once per request.
  const focusKey = focus === null ? null : `${focus.businessId}:${focus.tab}`;
  if (businesses !== null && focusKey !== appliedFocusKey) {
    setAppliedFocusKey(focusKey);
    const target = focusTarget(focus, businesses);
    if (target !== null) {
      const apply = () => {
        setNotice(null);
        setActionError(null);
        setSelection(target.businessId);
        setEditorTab(target.tab);
        setVersion((v) => v + 1);
      };
      if (dirty) setDiscardPending(() => apply);
      else apply();
    }
  }

  if (businesses === null) {
    return (
      <Card title="Business">
        <p role="status">Loading…</p>
      </Card>
    );
  }

  const selected =
    typeof selection === "number" ? (businesses.find((b) => b.id === selection) ?? null) : null;

  async function runAction(action: () => Promise<void>, message: string, notify: boolean) {
    setActionError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
      setVersion((v) => v + 1);
      setNotice(message);
      if (notify) {
        onBusinessesChanged?.();
        notifyOpenPages();
      }
    } catch (e) {
      setActionError(errorMessage(e));
    }
  }

  async function handleSaved(id: number, created: boolean, error?: string) {
    setActionError(null);
    try {
      await refresh(id);
      setVersion((v) => v + 1);
      if (error !== undefined) {
        setNotice(null);
        setActionError(`The business was created, but saving its details failed: ${error}`);
      } else {
        setNotice("Business saved.");
      }
      if (created) {
        onBusinessesChanged?.();
        notifyOpenPages();
      }
    } catch (e) {
      setNotice(null);
      setActionError(errorMessage(e));
    }
  }

  /** Runs `action` now, or after a "Discard changes?" confirm when the form has unsaved edits. */
  function guarded(action: () => void) {
    if (dirty) setDiscardPending(() => action);
    else action();
  }

  const empty = businesses.length === 0 && selection !== "new";
  const allArchived = businesses.length > 0 && businesses.every((b) => b.archived === true);
  const manyArchived = businesses.length > 1;

  return (
    <Card
      title="Business"
      actions={
        !empty ? (
          <Button
            onClick={() =>
              guarded(() => {
                setNotice(null);
                setActionError(null);
                setSelection("new");
                setVersion((v) => v + 1);
                setEditorTab("profile");
              })
            }
          >
            Add business
          </Button>
        ) : undefined
      }
    >
      <div className="settings-stack">
        <Toast
          message={notice}
          durationMs={/\d/.test(notice ?? "") ? TOAST_LONG_DURATION_MS : undefined}
          onDismiss={() => setNotice(null)}
        />
        {actionError !== null && (
          <InlineAlert tone="error" onDismiss={() => setActionError(null)}>
            {actionError}
          </InlineAlert>
        )}
        {empty ? (
          <EmptyState
            title="No business yet"
            description="Create a business to start invoicing."
            action={
              <Button variant="primary" onClick={() => setSelection("new")}>
                Create business
              </Button>
            }
          />
        ) : (
          <>
            {allArchived && (
              <InlineAlert tone="info">
                {manyArchived
                  ? "Invoicing is off because your businesses are archived. Unarchive one below, or add a new one."
                  : "Invoicing is off because your business is archived. Unarchive it below, or add a new one."}
              </InlineAlert>
            )}
            {businesses.length > 0 && (
              <ul aria-label="Businesses" className="settings-radio-options">
                {businesses.map((b) => (
                  <li key={b.id} className="business-list-item">
                    <Button
                      variant={selection === b.id ? "primary" : "secondary"}
                      aria-pressed={selection === b.id}
                      onClick={() => {
                        if (selection === b.id) return;
                        guarded(() => {
                          setNotice(null);
                          setActionError(null);
                          setSelection(b.id);
                          setEditorTab("profile");
                        });
                      }}
                    >
                      {b.name}
                      {b.is_default ? " (default)" : ""}
                      {b.archived ? " (archived)" : ""}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {selected !== null && (
              <div className="settings-radio-options">
                <Button
                  disabled={selected.is_default || selected.archived}
                  onClick={() =>
                    guarded(
                      () =>
                        void runAction(
                          () => setDefaultBusiness(repos, selected.id),
                          `${selected.name} is now the default business.`,
                          false,
                        ),
                    )
                  }
                >
                  Make default
                </Button>
                <Button
                  onClick={() =>
                    guarded(
                      () =>
                        void runAction(
                          () => archiveBusiness(repos, selected.id, !selected.archived),
                          selected.archived
                            ? `${selected.name} was restored.`
                            : `${selected.name} was archived.`,
                          true,
                        ),
                    )
                  }
                >
                  {selected.archived ? "Unarchive" : "Archive"}
                </Button>
              </div>
            )}
            {(selection === "new" || selected !== null) && (
              <BusinessEditor
                key={`${selection}:${version}`}
                repos={repos}
                business={selected}
                accounts={accounts}
                tab={editorTab}
                onTabChange={setEditorTab}
                onDirtyChange={setDirty}
                onSaveStart={() => setNotice(null)}
                onSaved={(id, created, error) => void handleSaved(id, created, error)}
              />
            )}
          </>
        )}
      </div>
      <ConfirmDialog
        open={discardPending !== null}
        title="Discard changes?"
        message="The business has unsaved changes. Discard them?"
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={() => {
          const pending = discardPending;
          setDiscardPending(null);
          pending?.();
        }}
        onCancel={() => setDiscardPending(null)}
      />
    </Card>
  );
}
