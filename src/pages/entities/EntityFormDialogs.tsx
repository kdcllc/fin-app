import { useId, useState, type Dispatch, type SetStateAction } from "react";
import {
  ActionReason,
  Button,
  Dialog,
  Field,
  InlineAlert,
  Select,
  TextInput,
} from "../../components";
import type { Account, Category, Payee, Repositories } from "../../core";
import { ModuleSlot } from "../../modules/ModuleSlot";
import { INSTALLED_MODULES } from "../../modules/installed";
import type { ModuleCategorySetting, ModuleCategoryTab, OpenPage } from "../../modules/types";

import type { CategoryFormState, PayeeFormState } from "./entity-forms";

function FormFooter({
  formId,
  submitLabel,
  onCancel,
}: {
  formId: string;
  submitLabel: string;
  onCancel: () => void;
}) {
  return (
    <>
      <Button onClick={onCancel}>Cancel</Button>
      <Button type="submit" form={formId} variant="primary">
        {submitLabel}
      </Button>
    </>
  );
}

interface PayeeFormDialogProps {
  open: boolean;
  form: PayeeFormState;
  setForm: Dispatch<SetStateAction<PayeeFormState>>;
  accounts: Account[];
  categories: Category[];
  error: string | null;
  onSubmit: () => void;
  onClose: () => void;
}

export function PayeeFormDialog({
  open,
  form,
  setForm,
  accounts,
  categories,
  error,
  onSubmit,
  onClose,
}: PayeeFormDialogProps) {
  return (
    <Dialog
      open={open}
      title={form.editingId === null ? "New payee" : "Edit payee"}
      onClose={onClose}
      footer={
        <FormFooter
          formId="payee-form"
          submitLabel={form.editingId === null ? "Create payee" : "Save payee"}
          onCancel={onClose}
        />
      }
    >
      <form
        id="payee-form"
        className="entity-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {error && <InlineAlert tone="error">{error}</InlineAlert>}
        <Field label="Name">
          <TextInput
            autoComplete="off"
            value={form.name}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setForm((current) => ({ ...current, name: value }));
            }}
          />
        </Field>
        <Field label="Default account">
          <Select
            value={form.defaultAccountId}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setForm((current) => ({ ...current, defaultAccountId: value }));
            }}
          >
            <option value="">(none)</option>
            {accounts
              .filter((a) => !a.archived || String(a.id) === form.defaultAccountId)
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.archived ? " (closed)" : ""}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="Default category">
          <Select
            value={form.defaultCategoryId}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setForm((current) => ({ ...current, defaultCategoryId: value }));
            }}
          >
            <option value="">(none)</option>
            {categories
              .filter((c) => !c.archived || String(c.id) === form.defaultCategoryId)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.archived ? " (closed)" : ""}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="Notes">
          <TextInput
            autoComplete="off"
            value={form.notes}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setForm((current) => ({ ...current, notes: value }));
            }}
          />
        </Field>
      </form>
    </Dialog>
  );
}

interface CategoryFormDialogProps {
  open: boolean;
  form: CategoryFormState;
  setForm: Dispatch<SetStateAction<CategoryFormState>>;
  activeSettings: ReadonlyArray<ModuleCategorySetting>;
  /** What an active module adds to the form: purpose and tax line. Name only without. */
  moduleTab: ModuleCategoryTab | null;
  repos: Repositories;
  error: string | null;
  onSubmit: () => void;
  onClose: () => void;
  onSettingChanged: () => void;
  onOpenPage?: OpenPage;
}

export function CategoryFormDialog({
  open,
  form,
  setForm,
  activeSettings,
  moduleTab,
  repos,
  error,
  onSubmit,
  onClose,
  onSettingChanged,
  onOpenPage,
}: CategoryFormDialogProps) {
  return (
    <Dialog
      open={open}
      title={form.editingId === null ? "New category" : "Edit category"}
      onClose={onClose}
      footer={
        <FormFooter
          formId="category-form"
          submitLabel={form.editingId === null ? "Create category" : "Save category"}
          onCancel={onClose}
        />
      }
    >
      <form
        id="category-form"
        className="entity-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {error && <InlineAlert tone="error">{error}</InlineAlert>}
        <Field label="Name">
          <TextInput
            autoComplete="off"
            value={form.name}
            onChange={(event) => {
              const { value } = event.currentTarget;
              setForm((current) => ({ ...current, name: value }));
            }}
          />
        </Field>
        {open && moduleTab !== null ? (
          <ModuleSlot
            modules={INSTALLED_MODULES}
            slot={activeSettings.find((setting) => setting.tab === moduleTab) ?? moduleTab}
          >
            <moduleTab.FormFields
              repos={repos}
              accountId={form.editingId}
              value={{ purpose: form.purpose, taxLine: form.taxLine }}
              onChange={(value) => setForm((current) => ({ ...current, ...value }))}
              onOpenPage={onOpenPage}
            />
          </ModuleSlot>
        ) : null}
      </form>
      {moduleTab === null && activeSettings.length > 0 ? (
        <div className="entity-category-settings">
          {form.editingId === null ? (
            <p className="entity-category-settings__note">
              {activeSettings.map((s) => s.label).join(", ")} can be set after the category is
              saved.
            </p>
          ) : (
            activeSettings.map((setting) => (
              <ModuleSlot key={setting.id} modules={INSTALLED_MODULES} slot={setting}>
                <setting.component
                  repos={repos}
                  accountId={form.editingId as number}
                  onChanged={onSettingChanged}
                />
              </ModuleSlot>
            ))
          )}
        </div>
      ) : null}
    </Dialog>
  );
}

interface MergePayeeDialogProps {
  /** The payee being merged away; null keeps the dialog closed. */
  source: Payee | null;
  payees: Payee[];
  onMerge: (survivorId: number, sourceId: number) => Promise<void>;
  onClose: () => void;
}

/** Merge one payee into another: choose the payee to keep, then confirm in plain words. */
export function MergePayeeDialog({ source, payees, onMerge, onClose }: MergePayeeDialogProps) {
  const [survivorId, setSurvivorId] = useState("");
  const reasonId = useId();
  const survivor = payees.find((p) => String(p.id) === survivorId) ?? null;
  const reason = source && survivor === null ? "Choose the payee to merge into." : null;
  const candidates = payees.filter((p) => !p.archived && p.id !== source?.id);

  return (
    <Dialog
      open={source !== null}
      title="Merge payee"
      onClose={() => {
        setSurvivorId("");
        onClose();
      }}
      footer={
        <>
          <Button
            onClick={() => {
              setSurvivorId("");
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={source === null || survivor === null}
            aria-describedby={reason !== null ? reasonId : undefined}
            onClick={() => {
              if (source && survivor) {
                const sourceId = source.id;
                const keepId = survivor.id;
                setSurvivorId("");
                void onMerge(keepId, sourceId);
              }
            }}
          >
            Merge payees
          </Button>
        </>
      }
    >
      <div className="entity-form">
        <Field label="Merge into">
          <Select value={survivorId} onChange={(event) => setSurvivorId(event.currentTarget.value)}>
            <option value="">Select payee</option>
            {candidates.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <ActionReason id={reasonId}>{reason}</ActionReason>
        {source && survivor ? (
          <p>
            {`Merge “${source.name}” into “${survivor.name}”? Its payments move to “${survivor.name}” and “${source.name}” is archived. This cannot be undone.`}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
