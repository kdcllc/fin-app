import { createContext } from "react";

export type ToastTone = "success" | "info" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

/** What a `Toast` hands to the mounted `ToastRegion`. */
export interface ToastEntry {
  message: string;
  tone: ToastTone;
  durationMs: number;
  action?: ToastAction;
  onDismiss: () => void;
}

export interface ToastRegionApi {
  set: (id: string, entry: ToastEntry) => void;
  remove: (id: string) => void;
}

/** `null` outside a `ToastRegion`: toasts then render in place. */
export const ToastRegionContext = createContext<ToastRegionApi | null>(null);
