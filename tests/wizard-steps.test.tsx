// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { WizardSteps } from "../src/pages/statements/WizardSteps";

const steps = [
  { id: "a", label: "First" },
  { id: "b", label: "Second" },
] as const;

afterEach(cleanup);

describe("statements WizardSteps", () => {
  it("defaults the landmark label to the statement import text", () => {
    render(<WizardSteps steps={[...steps]} current="a" />);
    expect(screen.getByRole("navigation", { name: "Statement import progress" })).toBeTruthy();
  });

  it("uses a custom ariaLabel when given", () => {
    render(<WizardSteps steps={[...steps]} current="b" ariaLabel="Tracker import progress" />);
    expect(screen.getByRole("navigation", { name: "Tracker import progress" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Statement import progress" })).toBeNull();
  });
});
