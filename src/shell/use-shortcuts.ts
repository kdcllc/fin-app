/** Global keyboard shortcuts for the shell: one window keydown listener. */
import { useEffect, type Dispatch } from "react";
import { PINNED_TAB_ID, type TabAction } from "./tab-model";

/** Class on the palette's dialog; it is the only modal that does not suppress shortcuts. */
export const PALETTE_DIALOG_CLASS = "command-palette";

export interface ShortcutOptions {
  activeTabId: string;
  dispatch: Dispatch<TabAction>;
  onOpenPalette: () => void;
  /** Ctrl/Cmd+F: find. Absent = the key is not handled. */
  onFind?: () => void;
}

function otherModalOpen(): boolean {
  return document.querySelector(`dialog[open]:not(.${PALETTE_DIALOG_CLASS})`) !== null;
}

/**
 * Ctrl/Cmd+K opens the palette; Ctrl+W closes the active tab; Ctrl+Tab and
 * Ctrl+Shift+Tab cycle tabs. Cmd+W is never handled so macOS keeps its native
 * Close Window command (D11). Ctrl/Cmd+F calls `onFind` when given.
 */
export function useShortcuts({
  activeTabId,
  dispatch,
  onOpenPalette,
  onFind,
}: ShortcutOptions): void {
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (otherModalOpen()) return;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === "k") {
        event.preventDefault();
        if (document.querySelector(`dialog[open].${PALETTE_DIALOG_CLASS}`) === null) {
          onOpenPalette();
        }
        return;
      }
      if (
        onFind &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        key === "f"
      ) {
        event.preventDefault();
        onFind();
        return;
      }
      if (!event.ctrlKey || event.metaKey) return;
      if (key === "w" && !event.shiftKey && !event.altKey) {
        // Always swallow Ctrl+W so the webview never acts on it; the pinned tab just stays open.
        event.preventDefault();
        if (activeTabId !== PINNED_TAB_ID) dispatch({ type: "closeActive" });
      } else if (key === "tab") {
        event.preventDefault();
        dispatch({ type: "cycle", delta: event.shiftKey ? -1 : 1 });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTabId, dispatch, onOpenPalette, onFind]);
}
