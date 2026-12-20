/**
 * Files dropped on the app window. In the desktop app the webview never gets the browser's
 * drop events for files (Tauri takes them and reports the paths), so a plain drop zone or
 * `<input type="file">` does nothing there; this hook listens to Tauri's drag-and-drop event
 * instead. Outside Tauri (a plain browser) it does nothing, and the page's own HTML drop
 * handlers are used.
 */
import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/**
 * While `enabled`, calls `onPaths` with the paths of files dropped anywhere on the window,
 * and reports whether files are being dragged over it (to highlight the drop zone).
 */
export function useFileDrop(enabled: boolean, onPaths: (paths: string[]) => void): boolean {
  const [dragging, setDragging] = useState(false);
  const handler = useRef(onPaths);
  useEffect(() => {
    handler.current = onPaths;
  });
  useEffect(() => {
    if (!enabled) return;
    let unlisten: (() => void) | null = null;
    let stopped = false;
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          const p = event.payload;
          if (p.type === "enter" || p.type === "over") setDragging(true);
          else if (p.type === "leave") setDragging(false);
          else {
            setDragging(false);
            if (p.paths.length > 0) handler.current(p.paths);
          }
        })
        .then(
          (fn) => {
            if (stopped) fn();
            else unlisten = fn;
          },
          () => undefined,
        );
    } catch {
      // Not running in Tauri: the HTML drop handlers cover the browser.
    }
    return () => {
      stopped = true;
      unlisten?.();
      setDragging(false);
    };
  }, [enabled]);
  return dragging;
}
