export interface PayeeFormState {
  editingId: number | null;
  name: string;
  defaultAccountId: string;
  defaultCategoryId: string;
  notes: string;
}

export interface CategoryFormState {
  editingId: number | null;
  name: string;
  /** Kept as it is when a category is edited without module fields. */
  parentId: string;
  /** Module fields (opaque text); empty without a module. */
  purpose: string;
  taxLine: string;
}

export const EMPTY_PAYEE_FORM: PayeeFormState = {
  editingId: null,
  name: "",
  defaultAccountId: "",
  defaultCategoryId: "",
  notes: "",
};

export const EMPTY_CATEGORY_FORM: CategoryFormState = {
  editingId: null,
  name: "",
  parentId: "",
  purpose: "",
  taxLine: "",
};
