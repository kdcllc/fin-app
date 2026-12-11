import type { ReactNode } from "react";

export interface WizardStepItem<Id extends string> {
  id: Id;
  label: ReactNode;
}

interface WizardStepsProps<Id extends string> {
  steps: Array<WizardStepItem<Id>>;
  current: Id;
  /** Accessible name of the progress landmark. */
  ariaLabel?: string;
}

/** Step indicator: completed steps are marked with text as well as style; the current one has aria-current. */
export function WizardSteps<Id extends string>({
  steps,
  current,
  ariaLabel = "Statement import progress",
}: WizardStepsProps<Id>) {
  const currentIndex = steps.findIndex((step) => step.id === current);
  return (
    <nav aria-label={ariaLabel}>
      <ol className="statements-steps">
        {steps.map((step, index) => {
          const state = index < currentIndex ? "done" : index === currentIndex ? "current" : "todo";
          return (
            <li
              key={step.id}
              className={`statements-steps__item statements-steps__item--${state}`}
              aria-current={state === "current" ? "step" : undefined}
            >
              <span className="statements-steps__number" aria-hidden="true">
                {index + 1}
              </span>
              <span>{step.label}</span>
              {state === "done" ? <span className="ui-visually-hidden"> (completed)</span> : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
