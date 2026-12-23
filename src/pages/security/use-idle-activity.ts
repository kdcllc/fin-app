/**
 * Tells the backend the user is active so its idle timer restarts. Pointer, key and wheel events
 * are throttled to one call per 30 seconds; listeners are removed on unmount.
 */
import { useEffect } from "react";
import { reportActivity } from "../../book-security";

export const ACTIVITY_THROTTLE_MS = 30_000;
const EVENTS = ["pointerdown", "pointermove", "keydown", "wheel"] as const;

export function useIdleActivity(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let last = -Infinity;
    const onActivity = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_THROTTLE_MS) return;
      last = now;
      reportActivity().catch(() => {});
    };
    for (const name of EVENTS) window.addEventListener(name, onActivity, { passive: true });
    return () => {
      for (const name of EVENTS) window.removeEventListener(name, onActivity);
    };
  }, [enabled]);
}
