import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import { Toolbar, ToolbarButton } from "../../components";
import { KIND_LABEL, READ_ONLY_TITLE, type EntityKind } from "./entity-types";

interface EntityNewButtonProps {
  kind: EntityKind;
  onNew: () => void;
  readOnly: boolean;
  /** More buttons of the same row, such as Add tax categories. */
  children?: ReactNode;
}

/** The New button of a list header; accounts and categories cannot be created in a read-only book. */
export function EntityNewButton({ kind, onNew, readOnly, children }: EntityNewButtonProps) {
  const disabled = kind !== "payee" && readOnly;
  return (
    <Toolbar aria-label={`${KIND_LABEL[kind]} actions`}>
      <ToolbarButton
        label={`New ${KIND_LABEL[kind]}`}
        icon={<Plus size={16} />}
        variant="primary"
        onClick={onNew}
        disabled={disabled}
        title={disabled ? READ_ONLY_TITLE : undefined}
      />
      {children}
    </Toolbar>
  );
}
