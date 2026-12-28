// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardWidgets } from "../src/pages/dashboard/DashboardWidgets";
import { LAYOUT_STORAGE_KEY, type WidgetInfo } from "../src/pages/dashboard/dashboard-layout";

const CORE: WidgetInfo[] = [
  { id: "one", label: "One", defaultSize: "full" },
  { id: "two", label: "Two", defaultSize: "half" },
];
const LATE: WidgetInfo = { id: "module:late", label: "Late card", defaultSize: "half" };
const HIDDEN_LATE: WidgetInfo = {
  id: "module:quiet",
  label: "Quiet card",
  defaultSize: "half",
  defaultHidden: true,
};

/** A grid whose widget list can grow, like module cards once their install state is known. */
function Harness({ initial, extra }: { initial: WidgetInfo[]; extra: WidgetInfo[] }) {
  const [widgets, setWidgets] = useState(initial);
  const [customizing, setCustomizing] = useState(false);
  return (
    <>
      <button onClick={() => setWidgets([...CORE, ...extra])}>Modules loaded</button>
      <button onClick={() => setCustomizing((v) => !v)}>Toggle</button>
      <DashboardWidgets
        widgets={widgets}
        renderWidget={(id) => <p>{`body of ${id}`}</p>}
        customizing={customizing}
        onDone={() => setCustomizing(false)}
      />
    </>
  );
}

function order(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".dash-grid > .dash-widget")).map(
    (el) => el.dataset.widget ?? "",
  );
}

describe("dashboard tiles that join after the first render", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("announces loading once for several loading tiles", () => {
    render(
      <DashboardWidgets
        widgets={[...CORE, { id: "three", label: "Three", defaultSize: "half" }]}
        renderWidget={() => null}
        customizing={false}
        loading={true}
        onDone={() => {}}
      />,
    );
    expect(document.querySelectorAll(".dash-widget__loading")).toHaveLength(3);
    // One live region for the whole grid, from the first render, carrying the loading text.
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toBe("Loading dashboard…");
    for (const note of document.querySelectorAll(".dash-widget__loading")) {
      expect(note.getAttribute("role")).toBeNull();
    }
  });

  it("shows a widget that joins later without opening Customize", async () => {
    const user = userEvent.setup();
    render(<Harness initial={CORE} extra={[LATE, HIDDEN_LATE]} />);
    expect(order()).toEqual(["one", "two"]);
    await user.click(screen.getByRole("button", { name: "Modules loaded" }));
    expect(order()).toEqual(["one", "two", "module:late"]);
    expect(screen.getByText("body of module:late")).toBeTruthy();
    // A widget that is hidden by default stays hidden; nothing was written to storage.
    expect(order()).not.toContain("module:quiet");
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY)).toBeNull();
  });

  it("keeps the saved order, sizes and hidden flags when a widget joins", async () => {
    window.localStorage.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify([
        { id: "two", size: "full", hidden: false },
        { id: "one", size: "half", hidden: true },
      ]),
    );
    const user = userEvent.setup();
    render(<Harness initial={CORE} extra={[LATE]} />);
    await user.click(screen.getByRole("button", { name: "Modules loaded" }));
    expect(order()).toEqual(["two", "module:late"]);
    expect(document.querySelector('[data-widget="two"]')?.getAttribute("data-size")).toBe("full");
  });

  it("keeps the saved entry of a widget that is not available, through later changes", async () => {
    window.localStorage.setItem(
      LAYOUT_STORAGE_KEY,
      JSON.stringify([
        { id: "one", size: "full", hidden: false },
        { id: "module:late", size: "full", hidden: true },
        { id: "two", size: "half", hidden: false },
      ]),
    );
    const user = userEvent.setup();
    render(<Harness initial={CORE} extra={[LATE]} />);
    expect(order()).toEqual(["one", "two"]);
    await user.click(screen.getByRole("button", { name: "Toggle" }));
    await user.click(screen.getByRole("button", { name: "Hide Two" }));
    const stored = JSON.parse(window.localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "[]");
    expect(stored).toEqual([
      { id: "one", size: "full", hidden: false },
      { id: "module:late", size: "full", hidden: true },
      { id: "two", size: "half", hidden: true },
    ]);
    // When the module comes back, its saved flags apply (hidden, full width).
    await user.click(screen.getByRole("button", { name: "Modules loaded" }));
    expect(order()).toEqual(["one"]);
    expect(screen.getByRole("button", { name: "Show Late card" })).toBeTruthy();
  });

  it("shows a tile whose body fills in later without opening Customize", async () => {
    const control = { fill: () => {} };
    function Late() {
      const [ready, setReady] = useState(false);
      useEffect(() => {
        control.fill = () => setReady(true);
      });
      return ready ? <p>late content</p> : null;
    }
    render(
      <DashboardWidgets
        widgets={CORE}
        renderWidget={(id) => (id === "one" ? <Late /> : <p>{`body of ${id}`}</p>)}
        customizing={false}
        onDone={() => {}}
      />,
    );
    const tile = document.querySelector('[data-widget="one"]') as HTMLElement;
    expect(tile.hasAttribute("data-empty")).toBe(true);
    await act(async () => {
      control.fill();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("late content")).toBeTruthy();
    expect(tile.hasAttribute("data-empty")).toBe(false);
  });
});
