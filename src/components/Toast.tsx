/** Declarative toast and the single region that stacks them. */
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { Button, IconButton } from "./Button";
import { ToastRegionContext, type ToastEntry, type ToastTone } from "./toast-context";

export const TOAST_DURATION_MS = 5000;
/** For messages that carry counts or file paths. */
export const TOAST_LONG_DURATION_MS = 10000;
export const TOAST_MAX_VISIBLE = 3;

const ICONS = {
  success: CheckCircle2,
  info: Info,
  warning: AlertTriangle,
  error: XCircle,
} as const;

function ToastCard({
  entry,
  inPlace,
  onHold,
}: {
  entry: ToastEntry;
  inPlace: boolean;
  /** Tells the region the toast is hovered or focused, so the cap never hides it. */
  onHold?: (held: boolean) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  useEffect(() => {
    onHold?.(paused);
  }, [paused, onHold]);
  const dismiss = useRef(entry.onDismiss);
  useEffect(() => {
    dismiss.current = entry.onDismiss;
  });
  const { message, durationMs } = entry;

  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => dismiss.current(), durationMs);
    return () => clearTimeout(timer);
  }, [message, durationMs, paused]);

  const Icon = ICONS[entry.tone];
  return (
    <div
      className={`ui-toast ui-toast--${entry.tone}`}
      role={inPlace ? "status" : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <Icon size={16} aria-hidden="true" className="ui-toast__icon" />
      <span className="ui-toast__message">{entry.message}</span>
      {entry.action ? (
        <Button size="sm" className="ui-toast__action" onClick={entry.action.onClick}>
          {entry.action.label}
        </Button>
      ) : null}
      <IconButton
        size="sm"
        className="ui-toast__close"
        label="Dismiss"
        icon={<X size={14} />}
        onClick={entry.onDismiss}
      />
    </div>
  );
}

export interface ToastProps {
  message: string | null;
  onDismiss: () => void;
  tone?: ToastTone;
  durationMs?: number;
  action?: { label: string; onClick: () => void };
}

export function Toast({
  message,
  onDismiss,
  tone = "success",
  durationMs = TOAST_DURATION_MS,
  action,
}: ToastProps) {
  const region = useContext(ToastRegionContext);
  const id = useId();
  const latest = useRef(onDismiss);
  useEffect(() => {
    latest.current = onDismiss;
  });
  const stableDismiss = useCallback(() => latest.current(), []);

  // The corner region sits under a modal dialog, so inside one the toast shows in place.
  const anchor = useRef<HTMLSpanElement>(null);
  const [inDialog, setInDialog] = useState(false);
  useLayoutEffect(() => {
    setInDialog(anchor.current?.closest("dialog") != null);
  }, []);
  const target = inDialog ? null : region;

  useEffect(() => {
    if (!target || message === null) return;
    return () => target.remove(id);
  }, [target, id, message]);
  useEffect(() => {
    if (!target || message === null) return;
    target.set(id, { message, tone, durationMs, action, onDismiss: stableDismiss });
  }, [target, id, message, tone, durationMs, action, stableDismiss]);

  return (
    <>
      <span ref={anchor} hidden />
      {!target && message !== null ? (
        <ToastCard
          inPlace
          entry={{ message, tone, durationMs, action, onDismiss: stableDismiss }}
        />
      ) : null}
    </>
  );
}

/** Mount once near the app root: wraps the app and shows up to three toasts, newest last. */
export function ToastRegion({ children }: { children?: ReactNode }) {
  const [entries, setEntries] = useState<[string, ToastEntry][]>([]);
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const [api] = useState(() => ({
    set: (id: string, entry: ToastEntry) =>
      setEntries((prev) => {
        const i = prev.findIndex(([k]) => k === id);
        if (i < 0) return [...prev, [id, entry]];
        const next = prev.slice();
        next[i] = [id, entry];
        return next;
      }),
    remove: (id: string) => setEntries((prev) => prev.filter(([k]) => k !== id)),
  }));

  // Held toasts take their slots first; the newest others fill what is left.
  const others = entries.filter(([id]) => !held.has(id));
  const slots = Math.max(0, TOAST_MAX_VISIBLE - (entries.length - others.length));
  const newest = new Set(others.slice(Math.max(0, others.length - slots)).map(([id]) => id));

  return (
    <ToastRegionContext.Provider value={api}>
      {children}
      <div className="ui-toast-region" aria-live="polite">
        {entries
          .filter(([id]) => held.has(id) || newest.has(id))
          .map(([id, entry]) => (
            <HeldCard key={id} id={id} entry={entry} setHeld={setHeld} />
          ))}
      </div>
    </ToastRegionContext.Provider>
  );
}

export type { ToastTone };

function HeldCard({
  id,
  entry,
  setHeld,
}: {
  id: string;
  entry: ToastEntry;
  setHeld: (update: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void;
}) {
  const onHold = useCallback(
    (on: boolean) =>
      setHeld((prev) => {
        if (prev.has(id) === on) return prev;
        const next = new Set(prev);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      }),
    [id, setHeld],
  );
  useEffect(() => () => onHold(false), [onHold]);
  return <ToastCard entry={entry} inPlace={false} onHold={onHold} />;
}
