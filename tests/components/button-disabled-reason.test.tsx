// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button } from "../../src/components";

afterEach(cleanup);

describe("Button disabledReason (N7)", () => {
  it("is aria-disabled, focusable, linked to its hidden reason, and ignores clicks", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <Button disabledReason="Pick an account first." onClick={onClick}>
        Save
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.disabled).toBe(false);
    const reason = document.getElementById(button.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("Pick an account first.");
    expect(reason?.className).toContain("ui-visually-hidden");
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.click(button);
    await user.keyboard("{Enter}");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps a caller's own aria-describedby next to the reason", () => {
    render(
      <Button disabledReason="Not now." aria-describedby="other-hint">
        Go
      </Button>,
    );
    const ids = (screen.getByRole("button").getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids[0]).toBe("other-hint");
    expect(ids).toHaveLength(2);
  });

  it("an empty or null reason is a normal, enabled button", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <>
        <Button disabledReason={null} onClick={onClick}>
          One
        </Button>
        <Button disabledReason="">Two</Button>
      </>,
    );
    const one = screen.getByRole("button", { name: "One" });
    expect(one.getAttribute("aria-disabled")).toBeNull();
    expect(one.getAttribute("aria-describedby")).toBeNull();
    await user.click(one);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Two" }).getAttribute("aria-disabled")).toBeNull();
  });

  it("plain disabled is unchanged: natively disabled, no reason element, click ignored", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <Button disabled onClick={onClick}>
        Plain
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Plain" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-disabled")).toBeNull();
    expect(document.querySelector(".ui-visually-hidden")).toBeNull();
    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("loading still disables natively and marks the button busy", () => {
    render(<Button loading>Busy</Button>);
    const button = screen.getByRole("button", { name: "Busy" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
  });

  it("a submit button with a reason never submits its form (click and Enter)", async () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const user = userEvent.setup();
    render(
      <form onSubmit={onSubmit}>
        <input aria-label="Name" />
        <Button type="submit" disabledReason="Fill in the name.">
          Send
        </Button>
      </form>,
    );
    const button = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(button.type).toBe("submit");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await user.click(button);
    button.focus();
    await user.keyboard("{Enter}");
    await user.click(screen.getByLabelText("Name"));
    await user.keyboard("{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a submit button without a reason still submits", async () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    const user = userEvent.setup();
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit">Send</Button>
      </form>,
    );
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
