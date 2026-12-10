// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog, DateInput, Field, TextInput } from "../../src/components";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Harness(props: {
  initial?: string;
  min?: string;
  max?: string;
  onValue?: (iso: string) => void;
  extra?: boolean;
  before?: boolean;
}) {
  const [value, setValue] = useState(props.initial ?? "");
  return (
    <div>
      {props.before ? <TextInput aria-label="Before" /> : null}
      <DateInput
        aria-label="Start date"
        value={value}
        min={props.min}
        max={props.max}
        onChange={(iso) => {
          setValue(iso);
          props.onValue?.(iso);
        }}
      />
      {props.extra ? <TextInput aria-label="Other" /> : null}
      <output data-testid="value">{value}</output>
    </div>
  );
}

const field = () => screen.getByRole("textbox", { name: "Start date" }) as HTMLInputElement;
const openButton = () => screen.getByRole("button", { name: /open calendar/i });
const popover = () => screen.queryByRole("dialog", { name: /choose date/i });
const day = (iso: string) =>
  document.querySelector<HTMLButtonElement>(`button[data-iso="${iso}"]`)!;

describe("DateInput text entry", () => {
  it("renders an ISO text input with defaults", () => {
    render(<Harness initial="2026-03-04" />);
    expect(field().type).toBe("text");
    expect(field().inputMode).toBe("numeric");
    expect(field().value).toBe("2026-03-04");
    expect(field().className).toContain("ui-input");
    expect(field().required).toBe(false);
    expect(field().disabled).toBe(false);
    render(<DateInput value="" onChange={() => {}} aria-label="Blank" />);
    expect((screen.getByRole("textbox", { name: "Blank" }) as HTMLInputElement).placeholder).toBe(
      "yyyy-mm-dd",
    );
  });

  it("calls onChange immediately for a valid ISO date", () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    fireEvent.change(field(), { target: { value: "2026-03-04" } });
    expect(onValue).toHaveBeenLastCalledWith("2026-03-04");
    expect(screen.getByTestId("value").textContent).toBe("2026-03-04");
  });

  it("does not announce aria-invalid while a date is still being typed", () => {
    render(<Harness />);
    for (const partial of [
      "2",
      "2026",
      "2026-0",
      "2026-03-",
      "2026-03-0",
      "3/",
      "3/4/",
      "3/4/20",
    ]) {
      fireEvent.change(field(), { target: { value: partial } });
      expect(field().getAttribute("aria-invalid"), partial).toBeNull();
    }
    fireEvent.change(field(), { target: { value: "3/4/2x" } });
    expect(field().getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(field(), { target: { value: "2026-13-01" } });
    expect(field().getAttribute("aria-invalid")).toBe("true");
  });

  it("keeps partial or impossible text locally without calling onChange", () => {
    const onValue = vi.fn();
    render(<Harness onValue={onValue} />);
    fireEvent.change(field(), { target: { value: "2026-0" } });
    fireEvent.change(field(), { target: { value: "2026-02-30" } });
    expect(onValue).not.toHaveBeenCalled();
    expect(field().value).toBe("2026-02-30");
    expect(field().getAttribute("aria-invalid")).toBe("true");
  });

  it("calls onChange with an empty string when cleared", () => {
    const onValue = vi.fn();
    render(<Harness initial="2026-03-04" onValue={onValue} />);
    fireEvent.change(field(), { target: { value: "" } });
    expect(onValue).toHaveBeenLastCalledWith("");
  });

  it("normalises m/d/yyyy and mm/dd/yyyy to ISO on blur", async () => {
    const user = userEvent.setup();
    const onValue = vi.fn();
    render(<Harness onValue={onValue} extra />);
    await user.type(field(), "3/4/2026");
    expect(onValue).not.toHaveBeenCalled();
    await user.tab(); // to the calendar button -> input blur commits
    expect(onValue).toHaveBeenLastCalledWith("2026-03-04");
    expect(field().value).toBe("2026-03-04");
    await user.clear(field());
    await user.type(field(), "12/25/2027");
    await user.keyboard("{Enter}");
    expect(onValue).toHaveBeenLastCalledWith("2027-12-25");
  });

  it("reverts still-invalid text to the last valid value on blur and Enter", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" extra />);
    field().focus();
    fireEvent.change(field(), { target: { value: "13/45/2026" } });
    expect(field().getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("textbox", { name: "Other" }));
    expect(field().value).toBe("2026-03-04");
    expect(field().getAttribute("aria-invalid")).toBeNull();

    await user.click(field());
    fireEvent.change(field(), { target: { value: "garbage" } });
    await user.keyboard("{Enter}");
    expect(field().value).toBe("2026-03-04");
    expect(field().getAttribute("aria-invalid")).toBeNull();
  });

  it("enforces min and max on commit and treats absent bounds as unbounded", async () => {
    const user = userEvent.setup();
    const onValue = vi.fn();
    render(
      <Harness initial="2026-03-10" min="2026-03-05" max="2026-03-20" onValue={onValue} extra />,
    );
    field().focus();
    fireEvent.change(field(), { target: { value: "2026-03-01" } });
    expect(onValue).not.toHaveBeenCalled();
    expect(field().getAttribute("aria-invalid")).toBe("true");
    await user.click(screen.getByRole("textbox", { name: "Other" }));
    expect(field().value).toBe("2026-03-10");

    fireEvent.change(field(), { target: { value: "3/21/2026" } });
    fireEvent.blur(field());
    expect(field().value).toBe("2026-03-10");

    fireEvent.change(field(), { target: { value: "2026-03-20" } });
    expect(onValue).toHaveBeenLastCalledWith("2026-03-20");

    cleanup();
    const free = vi.fn();
    render(<Harness onValue={free} />);
    fireEvent.change(field(), { target: { value: "1999-01-01" } });
    fireEvent.change(field(), { target: { value: "2099-12-31" } });
    expect(free).toHaveBeenCalledTimes(2);
  });

  it("forwards the ref and aria props to the input and disables the button with the field", () => {
    const ref = React.createRef<HTMLInputElement>();
    render(
      <DateInput
        ref={ref}
        value=""
        onChange={() => {}}
        aria-label="Due"
        aria-describedby="hint"
        aria-invalid
        required
        disabled
        name="due"
      />,
    );
    const input = screen.getByRole("textbox", { name: "Due" }) as HTMLInputElement;
    expect(ref.current).toBe(input);
    expect(input.getAttribute("aria-describedby")).toBe("hint");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.required).toBe(true);
    expect(input.name).toBe("due");
    expect((openButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("names the calendar button after a wrapping Field label", () => {
    render(
      <Field label="Payment date">
        {(props) => <DateInput {...props} value="" onChange={() => {}} />}
      </Field>,
    );
    expect(screen.getByRole("textbox", { name: "Payment date" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open calendar, Payment date" })).toBeTruthy();
  });
});

describe("DateInput calendar popover", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 2, 15, 12, 0, 0) });
  });

  it("opens from the button as a portalled dialog with a month grid", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" />);
    expect(popover()).toBeNull();
    expect(openButton().getAttribute("aria-haspopup")).toBe("dialog");
    expect(openButton().getAttribute("aria-expanded")).toBe("false");
    await user.click(openButton());
    const pop = popover()!;
    expect(pop.parentElement).toBe(document.body);
    expect(openButton().getAttribute("aria-expanded")).toBe("true");
    expect(within(pop).getByRole("grid")).toBeTruthy();
    expect(within(pop).getByText("March 2026")).toBeTruthy();
    expect(day("2026-03-04").getAttribute("aria-label")).toBe("Wednesday, March 4, 2026");
    expect(day("2026-03-04").parentElement!.getAttribute("aria-selected")).toBe("true");
    expect(day("2026-03-15").getAttribute("aria-current")).toBe("date");
    expect(day("2026-03-15").className).toContain("--today");
    // focus moves to the selected day
    expect(document.activeElement).toBe(day("2026-03-04"));
  });

  it("opens with Alt+ArrowDown on the field and starts on today when empty", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    field().focus();
    await user.keyboard("{ArrowDown}");
    expect(popover()).toBeNull();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(popover()).not.toBeNull();
    expect(document.activeElement).toBe(day("2026-03-15"));
  });

  it("navigates with arrows, Page keys, Home and End, then selects with Enter", async () => {
    const user = userEvent.setup();
    const onValue = vi.fn();
    render(<Harness initial="2026-03-04" onValue={onValue} />);
    await user.click(openButton());
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(day("2026-03-05"));
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(document.activeElement).toBe(day("2026-03-03"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(day("2026-03-10"));
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(document.activeElement).toBe(day("2026-02-24"));
    expect(screen.getByText("February 2026")).toBeTruthy();
    await user.keyboard("{PageDown}");
    expect(document.activeElement).toBe(day("2026-03-24"));
    await user.keyboard("{PageUp}{PageUp}");
    expect(document.activeElement).toBe(day("2026-01-24"));
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(day("2026-01-18")); // Sunday
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(day("2026-01-24")); // Saturday
    await user.keyboard("{Enter}");
    expect(onValue).toHaveBeenLastCalledWith("2026-01-24");
    expect(field().value).toBe("2026-01-24");
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it("selects with Space and by clicking a day, returning focus to the field", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" />);
    await user.click(openButton());
    await user.keyboard("{ArrowRight} ");
    expect(screen.getByTestId("value").textContent).toBe("2026-03-05");
    expect(popover()).toBeNull();
    await user.click(openButton());
    await user.click(day("2026-03-20"));
    expect(screen.getByTestId("value").textContent).toBe("2026-03-20");
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it("changes month with the previous/next buttons without closing", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" />);
    await user.click(openButton());
    await user.click(screen.getByRole("button", { name: "Next month" }));
    expect(screen.getByText("April 2026")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Previous month" }));
    await user.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByText("February 2026")).toBeTruthy();
    expect(popover()).not.toBeNull();
  });

  it("disables out-of-range days and clamps keyboard navigation to the range", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-10" min="2026-03-08" max="2026-03-12" />);
    await user.click(openButton());
    expect(day("2026-03-07").disabled).toBe(true);
    expect(day("2026-03-13").disabled).toBe(true);
    expect(day("2026-03-09").disabled).toBe(false);
    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}");
    expect(document.activeElement).toBe(day("2026-03-12"));
    await user.keyboard("{PageDown}");
    expect(document.activeElement).toBe(day("2026-03-12"));
  });

  it("closes when focus moves to another input", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" extra />);
    await user.click(openButton());
    expect(popover()).not.toBeNull();
    await user.click(screen.getByRole("textbox", { name: "Other" }));
    expect(popover()).toBeNull();
  });

  it("closes on focusout to an outside element even without a pointer event", () => {
    render(<Harness initial="2026-03-04" extra />);
    fireEvent.click(openButton());
    expect(popover()).not.toBeNull();
    act(() => screen.getByRole("textbox", { name: "Other" }).focus()); // no pointerdown
    expect(popover()).toBeNull();
  });

  it("keeps the popover open when focusout has no related target", () => {
    render(<Harness initial="2026-03-04" />);
    fireEvent.click(openButton());
    fireEvent.blur(day("2026-03-04"), { relatedTarget: null });
    expect(popover()).not.toBeNull();
  });

  it("stays open when focus moves between the field, button and popover", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" extra />);
    await user.click(openButton());
    await user.click(field());
    expect(popover()).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Next month" }));
    expect(popover()).not.toBeNull();
  });

  it("closes on pointerdown (and mousedown) outside, but not inside", () => {
    render(<Harness initial="2026-03-04" extra />);
    fireEvent.click(openButton());
    fireEvent.pointerDown(within(popover()!).getByText("March 2026"));
    expect(popover()).not.toBeNull();
    fireEvent.pointerDown(openButton());
    expect(popover()).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(popover()).toBeNull();
    fireEvent.click(openButton());
    expect(popover()).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(popover()).toBeNull();
  });

  it("closes on Escape from the grid and from the field, returning focus to the field", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" />);
    await user.click(openButton());
    await user.keyboard("{Escape}");
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(field());
    await user.click(openButton());
    field().focus();
    await user.keyboard("{Escape}");
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe("2026-03-04");
  });

  it("does not let Escape reach an enclosing dialog while the popover is open", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open title="Edit" onClose={onClose}>
        <Harness initial="2026-03-04" />
      </Dialog>,
    );
    await user.click(openButton());
    // inside a modal dialog the popover is portalled into it so it stays interactive
    expect(popover()!.closest("dialog")).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(popover()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the calendar button out of the tab order and advertises Alt+ArrowDown", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" extra />);
    expect(openButton().tabIndex).toBe(-1);
    expect(field().getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowDown");
    field().focus();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Other" }));
  });

  it("keeps the calendar button name in sync when the Field label changes", async () => {
    function Labelled({ label }: { label: string }) {
      return (
        <Field label={label}>
          <DateInput value="" onChange={() => {}} />
        </Field>
      );
    }
    const { rerender } = render(<Labelled label="Due date" />);
    expect(await screen.findByRole("button", { name: "Open calendar, Due date" })).toBeTruthy();
    rerender(<Labelled label="Paid date" />);
    expect(await screen.findByRole("button", { name: "Open calendar, Paid date" })).toBeTruthy();
  });

  it("closes on Tab from the field and the calendar button", async () => {
    const user = userEvent.setup();
    render(<Harness initial="2026-03-04" extra before />);
    field().focus();
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}");
    expect(popover()).not.toBeNull();
    field().focus();
    await user.tab();
    expect(popover()).toBeNull();

    await user.click(openButton());
    openButton().focus();
    await user.tab();
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Other" }));

    await user.click(openButton());
    field().focus();
    await user.tab({ shift: true });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Before" }));
  });

  it("closes on Tab and Shift+Tab inside the popover and hands focus to the field controls", () => {
    render(<Harness initial="2026-03-04" extra before />);
    fireEvent.click(openButton());
    fireEvent.keyDown(day("2026-03-04"), { key: "Tab" });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(openButton()); // default Tab then moves on from here

    fireEvent.click(openButton());
    fireEvent.keyDown(day("2026-03-04"), { key: "Tab", shiftKey: true });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it("repositions from the anchor rect and flips above when there is no room below", () => {
    Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
    const rect = (top: number): DOMRect =>
      ({ top, bottom: top + 36, left: 40, right: 240, width: 200, height: 36 }) as DOMRect;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => rect(100));
    const heightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(() => 300);
    render(<Harness initial="2026-03-04" />);
    fireEvent.click(openButton());
    expect(popover()!.style.getPropertyValue("--ui-popover-top")).toBe("140px");
    expect(popover()!.dataset.placement).toBe("bottom");
    cleanup();

    rectSpy.mockImplementation(() => rect(500));
    render(<Harness initial="2026-03-04" />);
    fireEvent.click(openButton());
    expect(popover()!.dataset.placement).toBe("top");
    expect(popover()!.style.getPropertyValue("--ui-popover-top")).toBe("196px");
    rectSpy.mockImplementation(() => rect(200));
    fireEvent(window, new Event("scroll"));
    expect(popover()!.style.getPropertyValue("--ui-popover-top")).toBe("240px");
    heightSpy.mockRestore();
    rectSpy.mockRestore();
  });
});
