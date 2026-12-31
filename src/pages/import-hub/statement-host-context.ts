/**
 * Gives the Settings AI section the open book's repositories without threading a prop through
 * the Settings page: the app shell provides it. Null when no book is open.
 */
import { createContext } from "react";
import type { Repositories } from "../../core";

export const StatementHostContext = createContext<Repositories | null>(null);
