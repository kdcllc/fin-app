import { formatCents, type FormatCentsOptions } from "../ui-format";
import { cx } from "./cx";

export interface MoneyProps extends FormatCentsOptions {
  cents: number;
  /** `auto` colours negatives with `--color-negative`; the minus sign is always kept. */
  tone?: "auto" | "none";
  className?: string;
}

export function Money({ cents, tone = "auto", sign, currency, className }: MoneyProps) {
  return (
    <span
      className={cx("ui-money", tone === "auto" && cents < 0 && "ui-money--negative", className)}
    >
      {formatCents(cents, { sign, currency })}
    </span>
  );
}
