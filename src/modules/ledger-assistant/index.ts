import type { AppModule } from "../types";
import { ledgerAssistant } from "./assistant";

/** Always-available chat assistant (no pages, no install block, so it cannot be removed). */
export const ledgerAssistantModule: AppModule = {
  id: "ledger-assistant",
  navGroup: { label: "Ledger assistant", after: "Books" },
  pages: [],
  assistant: ledgerAssistant,
};
