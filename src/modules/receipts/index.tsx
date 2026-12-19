/**
 * Receipts module: the chat assistant that records receipts as split transactions. The Receipts
 * page (library and missing business receipts) lives in the Business module.
 */
import type { AppModule } from "../types";
import { receiptsAssistant } from "./assistant";

export const receiptsModule: AppModule = {
  id: "receipts",
  navGroup: { label: "Receipts", after: "Books" },
  pages: [],
  isActive: async () => true,
  assistant: receiptsAssistant,
};
