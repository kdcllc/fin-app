/**
 * `useShownAgain(ref, onShown)` calls `onShown` when the element behind `ref` becomes visible
 * again, that is when a `hidden` attribute is removed from it or one of its ancestors. The app
 * keeps pages mounted behind a `hidden` wrapper, so this is how a page learns it is on screen
 * again. One MutationObserver per use, disconnected on unmount. No call on the first mount or
 * while the element is still hidden.
 */
import { useEffect, useRef, type RefObject } from "react";

export function useShownAgain(ref: RefObject<Element | null>, onShown: () => void): void {
  const latest = useRef(onShown);
  useEffect(() => {
    latest.current = onShown;
  });
  useEffect(() => {
    // A change of `hidden` on the element or an ancestor that leaves it visible. Several changes
    // in one batch (hidden, then shown) count once, as the page was shown again.
    const observer = new MutationObserver((records) => {
      const el = ref.current;
      if (el === null || el.closest("[hidden]") !== null) return;
      if (records.some((r) => r.target.contains(el))) latest.current();
    });
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    return () => observer.disconnect();
  }, [ref]);
}
