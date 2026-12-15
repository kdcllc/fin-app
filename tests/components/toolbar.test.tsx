// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { createRef, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Toolbar, ToolbarButton } from "../../src/components";

afterEach(cleanup);

type State = Record<string, boolean | undefined>;
let setHarness: (s: State) => void = () => undefined;

// Holder holds its own state, so the Toolbar itself never re-renders.
function Holder({ initial }: { initial: State }) {
  const [state, setState] = useState(initial);
  useEffect(() => {
    setHarness = setState;
  }, []);
  return (
    <>
      {Object.entries(state).map(([name, disabled]) =>
        disabled === undefined ? null : (
          <ToolbarButton key={name} label={name} disabled={disabled} />
        ),
      )}
    </>
  );
}
function Harness({ initial }: { initial: State }) {
  return (
    <Toolbar aria-label="T">
      <Holder initial={initial} />
    </Toolbar>
  );
}
function set(next: State) {
  act(() => setHarness(next));
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}
function stops(): string[] {
  return screen
    .getAllByRole("button", { hidden: true })
    .filter((b) => !(b as HTMLButtonElement).disabled && (b as HTMLButtonElement).tabIndex === 0)
    .map((b) => b.textContent ?? "");
}

describe("Toolbar tab stop without toolbar re-render", () => {
  it("enable an item keeps the current stop", async () => {
    render(<Harness initial={{ A: false, B: true }} />);
    expect(stops()).toEqual(["A"]);
    set({ A: false, B: false });
    await flush();
    expect(stops()).toEqual(["A"]);
  });

  it("enable an item before the current stop keeps the current stop", async () => {
    render(<Harness initial={{ A: true, B: false }} />);
    expect(stops()).toEqual(["B"]);
    set({ A: false, B: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("disable the current stop moves it to the first enabled item", async () => {
    render(<Harness initial={{ A: false, B: false, C: false }} />);
    set({ A: true, B: false, C: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("disable then re-enable the stop keeps the new stop", async () => {
    render(<Harness initial={{ A: false, B: false }} />);
    set({ A: true, B: false });
    await flush();
    set({ A: false, B: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("disable another item keeps the stop", async () => {
    render(<Harness initial={{ A: false, B: false }} />);
    set({ A: false, B: true });
    await flush();
    expect(stops()).toEqual(["A"]);
  });

  it("add an item keeps one stop", async () => {
    render(<Harness initial={{ B: false, C: undefined }} />);
    set({ B: false, C: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("add an item before the current stop keeps the current stop", async () => {
    render(<Harness initial={{ A: undefined, B: false }} />);
    set({ A: false, B: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("remove the current stop moves it to the first enabled item", async () => {
    render(<Harness initial={{ A: false, B: false }} />);
    set({ A: undefined, B: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("all disabled then one enabled makes it the stop", async () => {
    render(<Harness initial={{ A: true, B: true }} />);
    expect(stops()).toEqual([]);
    set({ A: true, B: false });
    await flush();
    expect(stops()).toEqual(["B"]);
  });

  it("never moves focus by itself", async () => {
    render(<Harness initial={{ A: false, B: false }} />);
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    set({ A: true, B: false });
    await flush();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("disconnects the observer on unmount", () => {
    const spy = vi.spyOn(MutationObserver.prototype, "disconnect");
    const { unmount } = render(<Harness initial={{ A: false }} />);
    unmount();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("ToolbarButton variant", () => {
  it.each([
    [undefined, "ui-button--secondary"],
    ["primary" as const, "ui-button--primary"],
    ["danger" as const, "ui-button--danger"],
  ])("variant %s renders %s and no variant attribute", (variant, cls) => {
    render(
      <Toolbar aria-label="V">
        <ToolbarButton label="Go" variant={variant} className="extra" />
      </Toolbar>,
    );
    const button = screen.getByRole("button", { name: "Go" });
    expect(button.classList.contains("ui-button")).toBe(true);
    expect(button.classList.contains(cls)).toBe(true);
    expect(button.classList.contains("ui-button--md")).toBe(true);
    expect(button.classList.contains("ui-toolbar-button")).toBe(true);
    expect(button.classList.contains("extra")).toBe(true);
    expect(button.hasAttribute("variant")).toBe(false);
    expect(button.getAttribute("type")).toBe("button");
  });
});

describe("ToolbarButton markup", () => {
  it("forwards its ref to the button element", () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <Toolbar aria-label="R">
        <ToolbarButton ref={ref} label="Go" />
      </Toolbar>,
    );
    expect(ref.current).toBe(screen.getByRole("button", { name: "Go" }));
    expect(ref.current?.tagName).toBe("BUTTON");
  });

  it("titles the button with the label, or label (shortcut)", () => {
    render(
      <Toolbar aria-label="T2">
        <ToolbarButton label="Plain" />
        <ToolbarButton label="Save" shortcut="Ctrl+S" />
      </Toolbar>,
    );
    expect(screen.getByRole("button", { name: "Plain" }).getAttribute("title")).toBe("Plain");
    expect(screen.getByRole("button", { name: "Save" }).getAttribute("title")).toBe(
      "Save (Ctrl+S)",
    );
  });

  it("puts the icon in an aria-hidden span before the label", () => {
    render(
      <Toolbar aria-label="I">
        <ToolbarButton label="Go" icon={<svg data-testid="ico" />} />
      </Toolbar>,
    );
    const button = screen.getByRole("button", { name: "Go" });
    const icon = button.querySelector(".ui-toolbar-button__icon");
    const label = button.querySelector(".ui-toolbar-button__label");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.querySelector("[data-testid=ico]")).not.toBeNull();
    expect(label?.textContent).toBe("Go");
    expect(icon?.compareDocumentPosition(label as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});
