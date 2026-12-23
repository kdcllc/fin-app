import type { ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton } from "./Button";
import { cx } from "./cx";

export interface StatusBarItem {
  id: string;
  label: string;
  /** Plain content, or a `Money` element. */
  value: ReactNode;
}

export function StatusBar({ items, className }: { items: StatusBarItem[]; className?: string }) {
  return (
    <dl className={cx("ui-status-bar", className)}>
      {items.map((item) => (
        <div key={item.id} className="ui-status-bar__item">
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface EmptyStateProps {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ title, description, icon, action }: EmptyStateProps) {
  return (
    <div className="ui-empty-state">
      {icon ? (
        <div className="ui-empty-state__icon" aria-hidden="true">
          {icon}
        </div>
      ) : null}
      <p className="ui-empty-state__title">{title}</p>
      {description ? <p className="ui-empty-state__description">{description}</p> : null}
      {action ? <div className="ui-empty-state__action">{action}</div> : null}
    </div>
  );
}

export interface ActionReasonProps {
  id: string;
  children?: string | null;
  className?: string;
}

/** Live region that says why an action is disabled; stays mounted, empty it takes no room. */
export function ActionReason({ id, children, className }: ActionReasonProps) {
  return (
    <span id={id} role="status" className={cx("ui-action-reason", className)}>
      {children}
    </span>
  );
}

export function Spinner({
  label = "Loading…",
  decorative = false,
}: {
  label?: string;
  /** Hidden from assistive technology, for a spinner beside text that already says what is going on. */
  decorative?: boolean;
}) {
  if (decorative) {
    return (
      <span className="ui-spinner" aria-hidden="true">
        <span className="ui-spinner__dot" />
      </span>
    );
  }
  return (
    <span role="status" className="ui-spinner">
      <span className="ui-spinner__dot" aria-hidden="true" />
      <span className="ui-visually-hidden">{label}</span>
    </span>
  );
}

export function Skeleton({ size = "md" }: { size?: "sm" | "md" | "lg" | "full" }) {
  return <span className={`ui-skeleton ui-skeleton--${size}`} aria-hidden="true" />;
}

export type AlertTone = "info" | "success" | "warning" | "error";

export interface InlineAlertProps {
  tone?: AlertTone;
  title?: string;
  children: ReactNode;
  className?: string;
  /** Shows an icon-only close button; absent = no button. */
  onDismiss?: () => void;
}

export function InlineAlert({
  tone = "info",
  title,
  children,
  className,
  onDismiss,
}: InlineAlertProps) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cx(
        "ui-alert",
        `ui-alert--${tone}`,
        onDismiss && "ui-alert--dismissible",
        className,
      )}
    >
      {title ? <strong className="ui-alert__title">{title}</strong> : null}
      <div className="ui-alert__body">{children}</div>
      {onDismiss ? (
        <IconButton
          size="sm"
          label="Dismiss"
          icon={<X size={14} />}
          className="ui-alert__dismiss"
          onClick={onDismiss}
        />
      ) : null}
    </div>
  );
}

export interface PageHeaderProps {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}

export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  return (
    <header className="ui-page-header">
      <div className="ui-page-header__text">
        <h1 className="ui-page-header__title">{title}</h1>
        {subtitle ? <p className="ui-page-header__subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="ui-page-header__actions">{actions}</div> : null}
    </header>
  );
}
