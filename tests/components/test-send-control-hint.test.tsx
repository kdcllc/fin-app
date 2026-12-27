// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { TestSendControl } from "../../src/components/TestSendControl";

afterEach(cleanup);

const describedText = (el: HTMLElement) =>
  (el.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? "");

const renderControl = (disabledReason?: string | null) =>
  render(
    <TestSendControl
      defaultAddress="pat@example.test"
      send={vi.fn(async () => undefined)}
      errorText={String}
      disabledReason={disabledReason}
    />,
  );

describe("TestSendControl button description", () => {
  it("without a reason, the button points at the hint text and is not aria-disabled", () => {
    renderControl();
    const button = screen.getByTestId("test-send-button");
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect(describedText(button).join(" ")).toContain(
      "Sends this message to one address as a test",
    );
  });

  it("with a reason, the button is aria-disabled and described by the reason", () => {
    renderControl("Connect an Outlook account first.");
    const button = screen.getByTestId("test-send-button");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(describedText(button)).toContain("Connect an Outlook account first.");
  });
});
