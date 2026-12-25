// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardPage } from "../src/pages/DashboardPage";
import {
  LAYOUT_STORAGE_KEY,
  defaultLayout,
  moveWidget,
  moveWidgetBefore,
  normalizeLayout,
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

  it("moves, resizes, hides and shows widgets, saves the layout and resets it", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Customize" }));
    expect(screen.getByRole("button", { name: "Customize" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Move Key figures up" })).toHaveProperty(
      "disabled",
      true,
    );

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
    expect(order().slice(0, 2)).toEqual(["key-figures", "bills-to-pay"]);
    expect(window.localStorage.getItem(LAYOUT_STORAGE_KEY)).toBeNull();
  });

  it("moves a widget by dragging its bar onto another widget", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Customize" }));
    const bar = (id: string) =>
      document.querySelector(`[data-widget="${id}"] .dash-widget__bar`) as HTMLElement;
    const frame = (id: string) => document.querySelector(`[data-widget="${id}"]`) as HTMLElement;
    const dataTransfer = { setData: () => {}, effectAllowed: "", dropEffect: "" };

    // Down: the dragged widget lands after the target.
    fireEvent.dragStart(bar("key-figures"), { dataTransfer });
    fireEvent.dragOver(frame("top-categories"), { dataTransfer });
    fireEvent.drop(frame("top-categories"), { dataTransfer });
    await waitFor(() =>
      expect(order().slice(0, 3)).toEqual(["bills-to-pay", "top-categories", "key-figures"]),
    );

    // Up: it lands before the target.
    fireEvent.dragStart(bar("recurring-month"), { dataTransfer });
    fireEvent.drop(frame("bills-to-pay"), { dataTransfer });
    await waitFor(() => expect(order()[0]).toBe("recurring-month"));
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
