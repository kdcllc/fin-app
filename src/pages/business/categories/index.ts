import type { ModuleCategoryTab } from "../../../modules/types";
import { AddTaxCategoriesAction } from "./AddTaxCategoriesAction";
import { BulkPurposeAction } from "./BulkPurposeAction";
import { loadCategoryForm, loadCategoryGrouping, saveCategoryForm } from "./category-tab";
import { CategoryFormFields } from "./CategoryFormFields";

/** What the Business module adds to the Categories tab of Manage Entities. */
export const businessCategoryTab: ModuleCategoryTab = {
  load: loadCategoryGrouping,
  loadForm: loadCategoryForm,
  saveForm: saveCategoryForm,
  FormFields: CategoryFormFields,
  BulkAction: BulkPurposeAction,
  AddAction: AddTaxCategoriesAction,
};
