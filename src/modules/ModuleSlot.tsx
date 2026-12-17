/** Error boundary around one module slot, so a failing module cannot take down a core page. */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { InlineAlert } from "../components";

export interface ModuleSlotBoundaryProps {
  /** Installed modules; the one owning `slot` is named in the alert. */
  modules: readonly SlotOwner[];
  /** The slot object (card, section or action) being rendered. */
  slot: object;
  /** Called once when the slot throws while rendering. */
  onError?: () => void;
  children: ReactNode;
}

interface BoundaryState {
  failed: boolean;
}

export class ModuleSlot extends Component<ModuleSlotBoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`Module "${this.moduleId()}" failed to render`, error, info.componentStack);
    this.props.onError?.();
  }

  private moduleId(): string {
    return slotModuleId(this.props.modules, this.props.slot);
  }

  render() {
    if (this.state.failed) {
      return (
        <InlineAlert tone="error">
          The {this.moduleId()} module failed to display. The rest of the page still works.
        </InlineAlert>
      );
    }
    return this.props.children;
  }
}

export interface SlotOwner {
  id: string;
  dashboardCards?: readonly object[];
  settingsSections?: readonly object[];
  registerActions?: readonly object[];
  categorySettings?: readonly object[];
}

/** Id of the module that owns a slot object returned by the registry functions. */
function slotModuleId(modules: readonly SlotOwner[], slot: object): string {
  const owner = modules.find(
    (m) =>
      m.dashboardCards?.includes(slot) ||
      m.settingsSections?.includes(slot) ||
      m.registerActions?.includes(slot) ||
      m.categorySettings?.includes(slot),
  );
  return owner?.id ?? "unknown";
}
