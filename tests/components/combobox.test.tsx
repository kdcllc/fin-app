// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Combobox, Dialog, type ComboboxOption } from "../../src/components";

afterEach(cleanup);

const OPTIONS: ComboboxOption[] = [
  { id: 1, label: "Maple Checking", hint: "Bank accounts", group: "Assets" },
  { id: 2, label: "Birch Savings", group: "Assets" },
  { id: 3, label: "Fuel", group: "Expenses" },
  { id: 4, label: "Plain" },
];

function Harness(props: {
  initial?: string;
  mode?: "free" | "select";
  onCreate?: (t: string) => void;
  onSelect?: (o: ComboboxOption) => void;
  options?: ComboboxOption[];
  autoFocus?: boolean;
  selectedId?: number | null;
  onFormKey?: () => void;
  searchGroups?: boolean;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <div onKeyDown={(e) => e.key === "Enter" && props.onFormKey?.()}>
      <Combobox
        label="Account"
        value={value}
        onChange={setValue}
        options={props.options ?? OPTIONS}
        mode={props.mode}
        onCreate={props.onCreate}
        onSelect={props.onSelect}
        autoFocus={props.autoFocus}
        selectedId={props.selectedId}
        searchGroups={props.searchGroups}
      />
      <button>other</button>
      <button onClick={() => setValue("")}>reset</button>
      <button onClick={() => setValue("Plain")}>set plain</button>
    </div>
  );
}

const input = () => screen.getByRole("combobox", { name: "Account" }) as HTMLInputElement;

describe("Combobox", () => {
  it("opens on focus showing every option, filtering only once the user types", async () => {
    const user = userEvent.setup();
    render(<Harness initial="Fuel" />);
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.click(input());
    expect(screen.getAllByRole("option")).toHaveLength(4);
    expect(document.querySelector("[data-current='true']")?.textContent).toContain("Fuel");
    await user.clear(input());
    await user.type(input(), "sav birch");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Birch Savings"]);
  });

  it("matches words in label, hint or group in any order", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(input(), "bank maple");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.clear(input());
    await user.type(input(), "expenses");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Fuel"]);
  });

  it("leaves the group name out of the search when searchGroups is false", async () => {
    const user = userEvent.setup();
    render(<Harness searchGroups={false} />);
    await user.type(input(), "assets");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    await user.clear(input());
    await user.type(input(), "bank maple");
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("does not open on autofocus at mount", () => {
    render(<Harness autoFocus />);
    expect(document.activeElement).toBe(input());
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
  });

  it("renders groups in first-appearance order with labels", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(input());
    expect(screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual([
      "Assets",
      "Expenses",
    ]);
  });

  it("lets Enter pass through with no highlighted option, but consumes it when highlighted", async () => {
    const user = userEvent.setup();
    const onFormKey = vi.fn();
    const onSelect = vi.fn();
    render(<Harness onFormKey={onFormKey} onSelect={onSelect} />);
    await user.click(input());
    await user.keyboard("{Enter}");
    expect(onFormKey).toHaveBeenCalledTimes(1);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onFormKey).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 4 }));
    expect(input().value).toBe("Plain");
  });

  it("chooses the highlighted option on Tab", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    await user.click(input());
    await user.keyboard("{ArrowDown}{Tab}");
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("Escape closes an open list and stops, but propagates when closed", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    render(
      <div onKeyDown={(e) => e.key === "Escape" && outer()}>
        <Harness />
      </div>,
    );
    await user.click(input());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("adds a Create row for text equal to no label, reachable by keyboard", async () => {
    const user = userEvent.setup();
    const onCreate = vi.fn();
    render(<Harness onCreate={onCreate} />);
    await user.type(input(), "Newbie");
    const rows = screen.getAllByRole("option");
    expect(rows[rows.length - 1].textContent).toBe("Create “Newbie”");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onCreate).toHaveBeenCalledWith("Newbie");
    await user.clear(input());
    await user.type(input(), "fuel");
    expect(screen.queryByText(/Create/)).toBeNull();
  });

  it("select mode reverts text that is not an option label on blur", async () => {
    const user = userEvent.setup();
    render(<Harness mode="select" initial="Fuel" />);
    await user.click(input());
    await user.clear(input());
    await user.type(input(), "zzz");
    await user.click(screen.getByText("other"));
    expect(input().value).toBe("Fuel");
  });

  it("select mode reverts on Escape; free mode keeps typed text", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness mode="select" initial="Fuel" />);
    await user.click(input());
    await user.type(input(), "zz");
    await user.keyboard("{Escape}");
    expect(input().value).toBe("Fuel");
    unmount();
    render(<Harness initial="Fuel" />);
    await user.click(input());
    await user.type(input(), "zz");
    await user.click(screen.getByText("other"));
    expect(input().value).toBe("Fuelzz");
  });

  it("caps the list at 200 options with a keep-typing line", async () => {
    const many = Array.from({ length: 230 }, (_, i) => ({ id: i, label: `Item ${i}` }));
    const user = userEvent.setup();
    render(<Harness options={many} />);
    await user.click(input());
    expect(screen.getAllByRole("option")).toHaveLength(200);
    expect(screen.getByText("30 more, keep typing")).toBeTruthy();
  });

  it("opens on ArrowDown and shows the empty text", async () => {
    const user = userEvent.setup();
    render(<Harness options={[]} />);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    expect(screen.getByText("No matches")).toBeTruthy();
    await user.keyboard("{Escape}");
  });

  it("requires every typed word to match the same option", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(input(), "maple fuel");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("No matches")).toBeTruthy();
  });

  it("select mode: a duplicate label is never chosen silently and Escape always reverts", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const dup = [
      { id: 1, label: "Same" },
      { id: 2, label: "Same" },
      { id: 3, label: "Other" },
    ];
    render(<Harness mode="select" initial="Other" options={dup} onSelect={onSelect} />);
    await user.clear(input());
    await user.type(input(), "Same");
    await user.click(screen.getByText("reset").previousSibling as HTMLElement);
    expect(input().value).toBe("Other");
    expect(onSelect).not.toHaveBeenCalled();
    await user.clear(input());
    await user.type(input(), "Other2");
    await user.keyboard("{Escape}");
    expect(input().value).toBe("Other");
  });

  it("select mode: a unique exact label commits on blur and on Escape it reverts", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Harness mode="select" initial="Fuel" onSelect={onSelect} />);
    await user.clear(input());
    await user.type(input(), "birch savings");
    await user.keyboard("{Escape}");
    expect(input().value).toBe("Fuel");
    await user.clear(input());
    await user.type(input(), "birch savings");
    await user.click(screen.getByText("other"));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }));
    expect(input().value).toBe("Birch Savings");
  });

  it("select mode: Enter on the label of exactly one option chooses it and is consumed", async () => {
    const user = userEvent.setup();
    const onFormKey = vi.fn();
    const onSelect = vi.fn();
    render(<Harness mode="select" initial="Fuel" onFormKey={onFormKey} onSelect={onSelect} />);
    await user.clear(input());
    await user.type(input(), "plain");
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 4 }));
    expect(onFormKey).not.toHaveBeenCalled();
    await user.clear(input());
    await user.type(input(), "nothing");
    await user.keyboard("{Enter}");
    expect(onFormKey).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("select mode: Enter on a label shared by several options chooses none and reaches the form", async () => {
    const user = userEvent.setup();
    const onFormKey = vi.fn();
    const onSelect = vi.fn();
    const dup = [
      { id: 1, label: "Same" },
      { id: 2, label: "Same" },
      { id: 3, label: "Other" },
    ];
    render(
      <Harness
        mode="select"
        initial="Other"
        options={dup}
        onFormKey={onFormKey}
        onSelect={onSelect}
      />,
    );
    await user.clear(input());
    await user.type(input(), "Same");
    await user.keyboard("{Enter}");
    expect(onSelect).not.toHaveBeenCalled();
    expect(onFormKey).toHaveBeenCalledTimes(1);
  });

  it("select mode: text the parent sets is not a typed choice, even if it was typed before", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<Harness mode="select" initial="Fuel" onSelect={onSelect} />);
    await user.clear(input());
    await user.type(input(), "Plain");
    // fireEvent keeps the focus in the field, so no blur commits in between.
    fireEvent.click(screen.getByText("reset"));
    fireEvent.click(screen.getByText("set plain"));
    await user.click(screen.getByText("other"));
    expect(input().value).toBe("Plain");
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("select mode: a parent reset becomes the value to revert to", async () => {
    const user = userEvent.setup();
    render(<Harness mode="select" initial="Fuel" />);
    await user.click(input());
    await user.type(input(), "x");
    await user.keyboard("{Backspace}");
    await user.click(screen.getByText("reset"));
    expect(input().value).toBe("");
    await user.click(input());
    await user.click(screen.getByText("other"));
    expect(input().value).toBe("");
  });

  it("Escape is preventDefault-ed so a surrounding dialog stays open", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(input());
    expect(fireEvent.keyDown(input(), { key: "Escape" })).toBe(false);
  });

  it("does not open when a dialog autofocuses it", async () => {
    render(
      <Dialog open title="T" onClose={() => undefined}>
        <Harness />
      </Dialog>,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(document.activeElement).toBe(input());
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("selectedId marks only that option as current", async () => {
    const user = userEvent.setup();
    const dup = [
      { id: 1, label: "Same" },
      { id: 2, label: "Same" },
    ];
    render(<Harness initial="Same" options={dup} selectedId={2} />);
    await user.click(input());
    const rows = screen.getAllByRole("option");
    expect(rows.map((r) => r.getAttribute("data-current"))).toEqual([null, "true"]);
  });

  it("pressing a group heading keeps the list open", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(input());
    const heading = screen.getByText("Assets", { selector: "li" });
    expect(fireEvent.mouseDown(heading)).toBe(false);
    expect(screen.getByRole("listbox")).toBeTruthy();
  });
  it("finds an account by its typed path, splitting at colons and spaces", async () => {
    const user = userEvent.setup();
    const opts: ComboboxOption[] = [
      { id: 1, label: "Consulting Income", hint: "Business", group: "Income" },
      { id: 2, label: "Fuel", group: "Expenses" },
    ];
    render(<Harness options={opts} />);
    await user.click(input());
    expect(screen.getAllByRole("option")).toHaveLength(2);
    for (const text of ["Income : Consu", "Income:Consu", "Business : Cons", "Consu"]) {
      await user.clear(input());
      await user.type(input(), text);
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "Consulting IncomeBusiness",
      ]);
    }
    await user.clear(input());
    await user.type(input(), "Expenses : Consu");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    await user.clear(input());
    await user.type(input(), " : :");
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  it("finds an option whose own label holds a colon by typing that label", async () => {
    const user = userEvent.setup();
    const opts: ComboboxOption[] = [
      { id: 1, label: "Tax: Federal" },
      { id: 2, label: "Fuel" },
    ];
    render(<Harness options={opts} />);
    await user.type(input(), "Tax: Federal");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Tax: Federal"]);
  });

  describe("selects the whole text on entering the field", () => {
    const opts: ComboboxOption[] = [
      { id: 1, label: "Uncategorized" },
      { id: 2, label: "Pet Supplies" },
      { id: 3, label: "Fuel" },
    ];

    it("a click then typing replaces the text", async () => {
      const user = userEvent.setup();
      render(<Harness mode="select" initial="Uncategorized" options={opts} />);
      await user.click(input());
      await user.keyboard("Pet");
      expect(input().value).toBe("Pet");
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Pet Supplies"]);
    });

    it("Tab into the field then typing replaces the text", async () => {
      const user = userEvent.setup();
      render(
        <div>
          <button>before</button>
          <Harness mode="select" initial="Uncategorized" options={opts} />
        </div>,
      );
      screen.getByText("before").focus();
      await user.tab();
      expect(document.activeElement).toBe(input());
      await user.keyboard("Pet");
      expect(input().value).toBe("Pet");
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Pet Supplies"]);
    });

    it("a second click in the focused field does not select again", async () => {
      const user = userEvent.setup();
      render(<Harness mode="select" initial="Uncategorized" options={opts} />);
      await user.click(input());
      await user.keyboard("Pet");
      await user.click(input());
      expect(input().selectionStart).toBe(input().selectionEnd);
    });
  });

  it("makes options at least one control height tall", () => {
    const css = readFileSync("src/styles/components.css", "utf8");
    const block = /\.ui-combobox__option\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(block).toContain("min-height: var(--control-height)");
  });
});
