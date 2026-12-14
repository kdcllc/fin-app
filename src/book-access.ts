/** Whether the open book can be changed. Provided by the app shell; default is writable. */
import { createContext, useContext } from "react";

export const BookReadOnlyContext = createContext<boolean>(false);

export function useBookReadOnly(): boolean {
  return useContext(BookReadOnlyContext);
}
