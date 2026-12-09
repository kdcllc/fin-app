import type { ReactNode } from "react";
import { cx } from "./cx";

export interface CardProps {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Card({ title, actions, children, className }: CardProps) {
  return (
    <section className={cx("ui-card", className)}>
      {title || actions ? (
        <header className="ui-card__header">
          {title ? <h2 className="ui-card__title">{title}</h2> : <span />}
          {actions ? <div className="ui-card__actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className="ui-card__body">{children}</div>
    </section>
  );
}

export interface StatCardProps {
  label: string;
  value: ReactNode;
  delta?: ReactNode;
  tone?: "neutral" | "positive" | "negative";
  className?: string;
}

export function StatCard({ label, value, delta, tone = "neutral", className }: StatCardProps) {
  return (
    <div className={cx("ui-stat-card", className)}>
      <div className="ui-stat-card__label">{label}</div>
      <div className="ui-stat-card__value">{value}</div>
      {delta ? <div className={cx("ui-stat-card__delta", `ui-tone--${tone}`)}>{delta}</div> : null}
    </div>
  );
}
