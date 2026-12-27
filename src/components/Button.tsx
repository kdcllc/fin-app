import { Fragment, forwardRef, useId, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ReactNode;
  loading?: boolean;
  /**
   * Why the button cannot be used right now. When set the button is aria-disabled instead of
   * natively disabled: it stays focusable, ignores activation, and the reason is read with it
   * (visually hidden, linked by aria-describedby). Wins over `disabled`.
   */
  disabledReason?: string | null;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "secondary",
    size = "md",
    icon,
    loading = false,
    disabled,
    disabledReason,
    className,
    children,
    onClick,
    type = "button",
    ...rest
  },
  ref,
) {
  const reasonId = useId();
  const reasoned = disabledReason !== undefined && disabledReason !== null && disabledReason !== "";
  const describedBy = reasoned
    ? [rest["aria-describedby"], reasonId].filter(Boolean).join(" ")
    : rest["aria-describedby"];
  return (
    <Fragment>
      <button
        {...rest}
        type={type}
        ref={ref}
        className={cx("ui-button", `ui-button--${variant}`, `ui-button--${size}`, className)}
        disabled={(reasoned ? false : disabled) || loading}
        aria-disabled={reasoned ? "true" : rest["aria-disabled"]}
        aria-describedby={describedBy}
        onClick={
          reasoned
            ? (e) => {
                // Stays a submit button in the DOM (Enter and click both route here), but never submits.
                e.preventDefault();
              }
            : onClick
        }
        aria-busy={loading || undefined}
      >
        {icon ? (
          <span className="ui-button__icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        {children}
      </button>
      {reasoned ? (
        <span id={reasonId} className="ui-visually-hidden">
          {disabledReason}
        </span>
      ) : null}
    </Fragment>
  );
});

export interface IconButtonProps extends Omit<ButtonProps, "children" | "icon"> {
  /** Accessible name; also used as the tooltip. */
  label: string;
  icon: ReactNode;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, className, variant = "ghost", ...rest },
  ref,
) {
  return (
    <Button
      {...rest}
      ref={ref}
      variant={variant}
      className={cx("ui-icon-button", className)}
      aria-label={label}
      title={label}
      icon={icon}
    />
  );
});
