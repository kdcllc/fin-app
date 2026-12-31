// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardPage } from "../src/pages/DashboardPage";
import {
  LAYOUT_STORAGE_KEY,
  defaultLayout,
  gridPositions,
  mergeSavedLayout,
  moveBlockedReason,
  moveWidget,
  moveWidgetBefore,
  moveWidgetDirection,
  moveWidgetRelative,
  normalizeLayout,
  readLayout,
  type WidgetInfo,
} from "../src/pages/dashboard/dashboard-layout";
import { openTestDb, type TestDb } from "./support/test-db";

const WIDGETS: WidgetInfo[] = [
  { id: "a", label: "A", defaultSize: "full" },
  { id: "b", label: "B", defaultSize: "half" },
  { id: "c", label: "C", defaultSize: "half", defaultHidden: true },
  { id: "d", label: "D", defaultSize: "half" },
];

describe("dashboard layout", () => {
  it("starts from the defaults", () => {
    expect(defaultLayout(WIDGETS)).toEqual([
      { id: "a", size: "full", hidden: false },
      { id: "b", size: "half", hidden: false },
      { id: "c", size: "half", hidden: true },
      { id: "d", size: "half", hidden: false },
    ]);
  });

  it("keeps a saved order, drops unknown widgets and slots new ones after their predecessor", () => {
    const saved = [
      { id: "d", size: "full", hidden: false },
      { id: "gone", size: "half", hidden: false },
      { id: "a", size: "bogus", hidden: true },
      { id: "d", size: "half", hidden: false },
    ];
    expect(normalizeLayout(saved, WIDGETS)).toEqual([
      { id: "d", size: "full", hidden: false },
      { id: "a", size: "full", hidden: true },
      { id: "b", size: "half", hidden: false },
      { id: "c", size: "half", hidden: true },
    ]);
    expect(normalizeLayout("not a list", WIDGETS)).toEqual(defaultLayout(WIDGETS));
  });

  it("moves among shown widgets and before a target", () => {
    const layout = defaultLayout(WIDGETS);
    expect(moveWidget(layout, "d", -1).map((i) => i.id)).toEqual(["a", "d", "b", "c"]);
    // Hidden widgets keep their slots: A passes B and lands before D.
    expect(moveWidget(layout, "a", 1).map((i) => i.id)).toEqual(["b", "c", "a", "d"]);
    expect(moveWidget(layout, "a", -1).map((i) => i.id)).toEqual(["a", "b", "c", "d"]);
    expect(moveWidgetBefore(layout, "a", null).map((i) => i.id)).toEqual(["b", "c", "d", "a"]);
    expect(moveWidgetBefore(layout, "d", "b").map((i) => i.id)).toEqual(["a", "d", "b", "c"]);
  });
});

describe("dashboard layout moves", () => {
  // Rows: [a] [b d] [e] [f g]  (c hidden; "a" and "e" are full width)
  const MIXED: WidgetInfo[] = [
    { id: "a", label: "A", defaultSize: "full" },
    { id: "b", label: "B", defaultSize: "half" },
    { id: "c", label: "C", defaultSize: "half", defaultHidden: true },
    { id: "d", label: "D", defaultSize: "half" },
    { id: "e", label: "E", defaultSize: "full" },
    { id: "f", label: "F", defaultSize: "half" },
    { id: "g", label: "G", defaultSize: "half" },
  ];
  const ids = (l: { id: string }[]) => l.map((i) => i.id);

  it("flows half and full widgets into rows and columns", () => {
    const shown = defaultLayout(MIXED).filter((i) => !i.hidden);
    expect(Object.fromEntries(gridPositions(shown))).toEqual({
      a: { row: 0, col: 0 },
      b: { row: 1, col: 0 },
      d: { row: 1, col: 1 },
      e: { row: 2, col: 0 },
      f: { row: 3, col: 0 },
      g: { row: 3, col: 1 },
    });
  });

  it("drops before or after a target by side", () => {
    const layout = defaultLayout(MIXED);
    expect(ids(moveWidgetRelative(layout, "g", "b", "before"))).toEqual([
      "a",
      "g",
      "b",
      "c",
      "d",
      "e",
      "f",
    ]);
    // Right half of D: B passes D and lands after it.
    expect(ids(moveWidgetRelative(layout, "b", "d", "after"))).toEqual([
      "a",
      "c",
      "d",
      "b",
      "e",
      "f",
      "g",
    ]);
    expect(ids(moveWidgetRelative(layout, "a", "g", "after"))).toEqual([
      "b",
      "c",
      "d",
      "e",
      "f",
      "g",
      "a",
    ]);
    expect(ids(moveWidgetRelative(layout, "a", "a", "after"))).toEqual(ids(layout));
  });

  it("moves left, right, up and down on a mixed layout", () => {
    const layout = defaultLayout(MIXED);
    expect(ids(moveWidgetDirection(layout, "d", "left"))).toEqual([
      "a",
      "d",
      "b",
      "c",
      "e",
      "f",
      "g",
    ]);
    expect(ids(moveWidgetDirection(layout, "b", "right"))).toEqual([
      "a",
      "c",
      "d",
      "b",
      "e",
      "f",
      "g",
    ]);
    // Up: same column in the row above (a full row above is the only choice).
    expect(ids(moveWidgetDirection(layout, "d", "up"))).toEqual([
      "d",
      "a",
      "b",
      "c",
      "e",
      "f",
      "g",
    ]);
    // Down from the right column lands in the right column of the next row pair.
    expect(ids(moveWidgetDirection(layout, "g", "up"))).toEqual([
      "a",
      "b",
      "c",
      "d",
      "g",
      "e",
      "f",
    ]);
    expect(ids(moveWidgetDirection(layout, "b", "down"))).toEqual([
      "a",
      "c",
      "d",
      "e",
      "b",
      "f",
      "g",
    ]);
    // A full widget going down passes the last widget of the row below.
    expect(ids(moveWidgetDirection(layout, "a", "down"))).toEqual([
      "b",
      "c",
      "d",
      "a",
      "e",
      "f",
      "g",
    ]);
  });

  it("disables moves that cannot act and says why", () => {
    const layout = defaultLayout(MIXED);
    expect(moveBlockedReason(layout, "a", "left")).toBe("Already first.");
    expect(moveBlockedReason(layout, "a", "up")).toBe("Already in the top row.");
    expect(moveBlockedReason(layout, "g", "right")).toBe("Already last.");
    expect(moveBlockedReason(layout, "g", "down")).toBe("Already in the bottom row.");
    expect(moveBlockedReason(layout, "c", "left")).toBe("This widget is hidden.");
    expect(moveBlockedReason(layout, "b", "right")).toBeNull();
    expect(ids(moveWidgetDirection(layout, "a", "up"))).toEqual(ids(layout));
  });

  it("loads a layout saved by 0.50.0 unchanged and keeps entries of missing widgets on save", () => {
    const saved = [
      { id: "d", size: "full", hidden: false },
      { id: "x-module", size: "half", hidden: true },
      { id: "a", size: "half", hidden: false },
    ];
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(saved));
    const loaded = readLayout(MIXED);
    expect(loaded.slice(0, 2)).toEqual([
      { id: "d", size: "full", hidden: false },
      { id: "a", size: "half", hidden: false },
    ]);
    const merged = mergeSavedLayout(loaded, saved, MIXED);
    expect(merged.map((m) => (m as { id: string }).id)).toEqual([
      "d",
      "x-module",
      "a",
      "b",
      "c",
      "e",
      "f",
      "g",
    ]);
    expect(normalizeLayout(merged, MIXED)).toEqual(loaded);
    window.localStorage.clear();
  });
});

describe("Customize dashboard", () => {
  let t: TestDb;

  beforeEach(() => {
    window.localStorage.clear();
    t = openTestDb();
  });

  afterEach(() => {
    cleanup();
    t.close();
    window.localStorage.clear();
  });

  /** Widget ids in the order shown. */
  function order(): string[] {
    return Array.from(document.querySelectorAll<HTMLElement>(".dash-grid > .dash-widget")).map(
      (el) => el.dataset.widget ?? "",
    );
  }

  async function ready() {
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={3} />);
    await screen.findByRole("heading", { name: "Recurring bills in March" });
  }

  it("shows the default layout with the statement Bills due card hidden", async () => {
    await ready();
    expect(order().slice(0, 4)).toEqual([
      "key-figures",
      "bills-to-pay",
      "top-categories",
      "recurring-month",
    ]);
    expect(order()).not.toContain("module:bills-due");
    expect(order().at(-1)).toBe("recurring-setup");
  });

  it("lists the Statements widget before Recurring bills setup, which stays last, and can hide it", async () => {
    const user = userEvent.setup();
    await ready();
    const ids = order();
    expect(ids).toContain("statements");
    expect(ids.indexOf("statements")).toBeLessThan(ids.indexOf("recurring-setup"));
    expect(ids.at(-1)).toBe("recurring-setup");
    await user.click(screen.getByRole("button", { name: "Customize" }));
    await user.click(screen.getByRole("button", { name: "Hide Statements" }));
    expect(order()).not.toContain("statements");
    const hidden = screen.getByRole("group", { name: "Hidden widgets" });
    expect(within(hidden).getByRole("button", { name: "Show Statements" })).toBeTruthy();
  });

  it("moves, resizes, hides and shows widgets, saves the layout and resets it", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Customize" }));
    expect(screen.getByRole("button", { name: "Customize" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    const upButton = screen.getByRole("button", { name: "Move Key figures up" });
    expect(upButton.getAttribute("aria-disabled")).toBe("true");
    expect(upButton.getAttribute("aria-describedby")).toBeTruthy();
    await user.click(upButton);
    expect(order()[0]).toBe("key-figures");

    await user.click(screen.getByRole("button", { name: "Move Bills to pay up" }));
    expect(order().slice(0, 2)).toEqual(["bills-to-pay", "key-figures"]);
    expect(screen.getByText("Bills to pay moved to position 1 of", { exact: false })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Make Bills to pay wider" }));
    expect(document.querySelector('[data-widget="bills-to-pay"]')?.getAttribute("data-size")).toBe(
      "full",
    );

    await user.click(screen.getByRole("button", { name: "Hide Where the money went" }));
    expect(order()).not.toContain("top-categories");
    const hidden = screen.getByRole("group", { name: "Hidden widgets" });
    expect(within(hidden).getByRole("button", { name: "Show Where the money went" })).toBeTruthy();

    const saved = JSON.parse(window.localStorage.getItem(LAYOUT_STORAGE_KEY) ?? "[]");
    expect(saved[0]).toEqual({ id: "bills-to-pay", size: "full", hidden: false });

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("region", { name: "Customize dashboard" })).toBeNull();

    // The saved layout comes back after a remount.
    cleanup();
    await ready();
    expect(order()[0]).toBe("bills-to-pay");
    expect(order()).not.toContain("top-categories");

    await user.click(screen.getByRole("button", { name: "Customize" }));
    await user.click(screen.getByRole("button", { name: "Show Where the money went" }));
    expect(order()).toContain("top-categories");
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Reset" }),
    );
    expect(order().slice(0, 2)).toEqual(["key-figures", "bills-to-pay"]);
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY)).toBeNull();
  });

  it("asks before resetting and keeps the saved layout exactly when cancelled", async () => {
    const user = userEvent.setup();
    const previous = JSON.stringify([
      { id: "bills-to-pay", size: "full", hidden: false },
      { id: "key-figures", hidden: true },
      { id: "module:not-installed", hidden: false },
    ]);
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, previous);
    await ready();
    await user.click(screen.getByRole("button", { name: "Customize" }));
    const before = order();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    const dialog = await screen.findByRole("dialog");
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY)).toBe(previous);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(order()).toEqual(before);
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY)).toBe(previous);
  });

  it("moves a widget by dragging its bar onto the left or right half of another", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Customize" }));
    const bar = (id: string) =>
      document.querySelector(`[data-widget="${id}"] .dash-widget__bar`) as HTMLElement;
    const frame = (id: string) => document.querySelector(`[data-widget="${id}"]`) as HTMLElement;
    const dataTransfer = { setData: () => {}, effectAllowed: "", dropEffect: "" };
    /** jsdom has no DragEvent, so the pointer position is set on the event itself. */
    const drag = (type: "dragOver" | "drop", id: string, clientX: number) => {
      const event = createEvent[type](frame(id), { dataTransfer });
      Object.defineProperty(event, "clientX", { value: clientX });
      fireEvent(frame(id), event);
    };
    const stub = (id: string) => {
      frame(id).getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
    };
    stub("top-categories");

    // Right half: the dragged widget lands after the target, and the edge shows it.
    fireEvent.dragStart(bar("key-figures"), { dataTransfer });
    drag("dragOver", "top-categories", 90);
    expect(frame("top-categories").getAttribute("data-drop-side")).toBe("after");
    drag("drop", "top-categories", 90);
    await waitFor(() =>
      expect(order().slice(0, 3)).toEqual(["bills-to-pay", "top-categories", "key-figures"]),
    );

    // Left half: it lands before the target.
    stub("bills-to-pay");
    fireEvent.dragStart(bar("recurring-month"), { dataTransfer });
    drag("dragOver", "bills-to-pay", 10);
    expect(frame("bills-to-pay").getAttribute("data-drop-side")).toBe("before");
    drag("drop", "bills-to-pay", 10);
    await waitFor(() => expect(order()[0]).toBe("recurring-month"));
    expect(document.querySelector("[data-drop-side]")).toBeNull();
  });

  it("makes widget contents inert while arranging", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Customize" }));
    const body = document.querySelector('[data-widget="recurring-setup"] .dash-widget__body');
    expect(body?.hasAttribute("inert")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(body?.hasAttribute("inert")).toBe(false);
  });
});
