// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MultiCombobox } from "../src/components";

afterEach(cleanup);

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta", hint: "second" },
  { value: "g", label: "Gamma" },
];

function Harness({ initial = [] as string[] }) {
  const [selected, setSelected] = useState<string[]>(initial);
  return (
    <>
      <MultiCombobox
        label="Pick things"
        options={OPTIONS}
        selected={selected}
        onChange={setSelected}
        placeholder="Pick…"
        emptyText="Nothing here"
      />
      <output data-testid="value">{selected.join(",")}</output>
    </>
  );
}

const value = () => screen.getByTestId("value").textContent;

describe("MultiCombobox", () => {
  it("exposes combobox/listbox/option ARIA wiring", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["b"]} />);
    const input = screen.getByRole("combobox", { name: "Pick things" });
    expect(input.getAttribute("aria-expanded")).toBe("false");
    await user.click(input);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByRole("listbox");
    expect(input.getAttribute("aria-controls")).toBe(list.id);
    expect(list.getAttribute("aria-multiselectable")).toBe("true");
    const opts = within(list).getAllByRole("option");
    expect(opts.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    await user.keyboard("{ArrowDown}");
    expect(input.getAttribute("aria-activedescendant")).toBe(opts[0].id);
  });

  it("moves with arrows and toggles with Enter and Space; Esc closes", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("combobox"));
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(value()).toBe("b");
    await user.keyboard("{ArrowDown} ");
    expect(value()).toBe("b,g");
    await user.keyboard("{ArrowUp}{Enter}");
    expect(value()).toBe("g");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("combobox").getAttribute("aria-expanded")).toBe("false");
  });

  it("filters by typed text case-insensitively and shows the empty text", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(screen.getByRole("combobox"), "aMM");
    expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("option", { name: "Gamma" })).toBeTruthy();
    await user.clear(screen.getByRole("combobox"));
    await user.type(screen.getByRole("combobox"), "zzz");
    expect(screen.getByText("Nothing here")).toBeTruthy();
  });

  it("renders chips with Remove buttons and Backspace on empty input removes the last", async () => {
    const user = userEvent.setup();
    render(<Harness initial={["a", "g"]} />);
    await user.click(screen.getByRole("button", { name: "Remove Alpha" }));
    expect(value()).toBe("g");
    await user.click(screen.getByRole("combobox"));
    await user.type(screen.getByRole("combobox"), "x");
    await user.keyboard("{Backspace}");
    expect(value()).toBe("g");
    await user.keyboard("{Backspace}");
    expect(value()).toBe("");
  });

  it("is inert when disabled: input and chip removers disabled, list never opens", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <MultiCombobox
        label="Pick things"
        options={OPTIONS}
        selected={["a"]}
        onChange={onChange}
        disabled
      />,
    );
    const input = screen.getByRole("combobox", { name: "Pick things" }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    await user.click(input);
    await user.keyboard("{ArrowDown}");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect((screen.getByRole("listbox", { hidden: true }) as HTMLElement).hidden).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Remove Alpha" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Remove Alpha" }));
    expect(onChange).not.toHaveBeenCalled();
  });
});
