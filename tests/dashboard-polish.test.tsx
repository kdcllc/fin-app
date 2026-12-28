// @vitest-environment jsdom
/**
 * Dashboard polish: focus after a move (N2), 44 px move buttons (N1), the loading placeholder and
 * single-column drop halves (N3), stretched frames (N16); N4/N6 are in dashboard-recurring-setup.test.tsx.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, createEvent, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardWidgets } from "../src/pages/dashboard/DashboardWidgets";
import { LAYOUT_STORAGE_KEY, type WidgetInfo } from "../src/pages/dashboard/dashboard-layout";

const WIDGETS: WidgetInfo[] = [
  { id: "a", label: "Alpha", defaultSize: "half" },
  { id: "b", label: "Bravo", defaultSize: "half" },
  { id: "c", label: "Charlie", defaultSize: "half" },
];

const css = (name: string) => readFileSync(resolve("src/styles", name), "utf8");

function renderGrid(opts: { customizing?: boolean; loading?: boolean; empty?: boolean } = {}) {
  return render(
    <DashboardWidgets
      widgets={WIDGETS}
      renderWidget={(id) => (opts.empty ? null : <p>{`body of ${id}`}</p>)}
      customizing={opts.customizing ?? true}
      loading={opts.loading}
      onDone={() => {}}
    />,
  );
}

const frame = (id: string) => document.querySelector<HTMLElement>(`[data-widget="${id}"]`)!;
const moveBtn = (id: string, dir: string) =>
  frame(id).querySelector<HTMLButtonElement>(`[data-move="${dir}"]`)!;

beforeEach(() => window.localStorage.removeItem(LAYOUT_STORAGE_KEY));
afterEach(() => {
  cleanup();
  window.localStorage.removeItem(LAYOUT_STORAGE_KEY);
  // @ts-expect-error test cleanup of a stubbed matchMedia
  delete window.matchMedia;
});

describe("move buttons", () => {
  it("keep focus on the same button after the widget moves (reorder re-render)", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(moveBtn("a", "right"));
    const order = Array.from(
      document.querySelectorAll<HTMLElement>(".dash-grid > .dash-widget"),
    ).map((el) => el.dataset.widget);
    expect(order).toEqual(["b", "a", "c"]);
    expect(document.activeElement).toBe(moveBtn("a", "right"));
  });

  it("puts focus back on the same button even when the click itself did not focus it", () => {
    renderGrid();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    // fireEvent does not move focus, so only the widget's own restore can focus the button.
    fireEvent.click(moveBtn("a", "right"));
    const order = Array.from(
      document.querySelectorAll<HTMLElement>(".dash-grid > .dash-widget"),
    ).map((el) => el.dataset.widget);
    expect(order).toEqual(["b", "a", "c"]);
    expect(document.activeElement).toBe(moveBtn("a", "right"));
  });

  it("move to an edge lands focus on the first button that still works", async () => {
    const user = userEvent.setup();
    renderGrid();
    await user.click(moveBtn("b", "left"));
    // Bravo is now first, so Move left is blocked there; focus is on an enabled move button.
    const active = document.activeElement as HTMLElement;
    expect(frame("b").contains(active)).toBe(true);
    expect(active.getAttribute("aria-disabled")).not.toBe("true");
    expect(active.dataset.move).toBeTruthy();
  });

  it("a blocked move is aria-disabled, focusable, explained, and does nothing", async () => {
    const user = userEvent.setup();
    renderGrid();
    const left = moveBtn("a", "left");
    expect(left.getAttribute("aria-disabled")).toBe("true");
    expect(left.disabled).toBe(false);
    expect(
      document.getElementById(left.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toMatch(/\S/);
    await user.click(left);
    expect(frame("a").previousElementSibling).toBeNull();
  });

  it("have a 44 px hit target, kept to 24 px only at narrow widths", () => {
    const text = css("pages/dashboard.css");
    expect(text).toMatch(
      /\.dash-widget__bar \.ui-button \{\s*min-inline-size: 2\.75rem;\s*min-block-size: 2\.75rem;/,
    );
    expect(text).toMatch(
      /@media \(max-width: 480px\) \{\s*\.dash-widget__bar \.ui-button \{\s*min-inline-size: 1\.5rem;\s*min-block-size: 1\.5rem;/,
    );
  });
});

describe("loading placeholder and layout", () => {
  it("an empty card shows a placeholder while the dashboard loads, not after", () => {
    const { rerender } = renderGrid({ customizing: false, loading: true, empty: true });
    expect(frame("a").hasAttribute("data-empty")).toBe(true);
    expect(frame("a").getAttribute("data-loading")).toBe("true");
    expect(frame("a").querySelector(".dash-widget__loading")?.textContent).toBe("Loading…");
    const loadingNote = frame("a").querySelector(".dash-widget__loading");
    expect(loadingNote?.getAttribute("role")).toBe("status");
    expect(loadingNote?.hasAttribute("aria-hidden")).toBe(false);
    expect(frame("a").querySelectorAll(".dash-widget__loading")).toHaveLength(1);
    rerender(
      <DashboardWidgets
        widgets={WIDGETS}
        renderWidget={() => null}
        customizing={false}
        loading={false}
        onDone={() => {}}
      />,
    );
    expect(frame("a").hasAttribute("data-loading")).toBe(false);
    // CSS: hidden unless empty AND loading; placeholder is never shown otherwise.
    const text = css("pages/dashboard.css");
    expect(text).toMatch(
      /\.dash-widget\[data-empty\]:not\(\.dash-widget--editing\) \{\s*display: none;/,
    );
    expect(text).toMatch(
      /\.dash-widget\[data-empty\]\[data-loading\]:not\(\.dash-widget--editing\) \{\s*display: flex;/,
    );
    expect(text).toMatch(/\.dash-widget__loading \{\s*display: none;/);
  });

  it("frames stretch to the row height (no gap beside a taller card)", () => {
    const text = css("pages/dashboard.css");
    expect(text).toMatch(/\.dash-grid \{[^}]*align-items: stretch;/);
    expect(text).toMatch(/\.dash-widget \{\s*display: flex;\s*flex-direction: column;/);
    expect(text).toMatch(/\.dash-widget__body \{\s*flex: 1 1 auto;/);
  });
});

describe("drop halves", () => {
  function dropAt(target: HTMLElement, x: number, y: number) {
    target.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 200,
        height: 100,
        right: 200,
        bottom: 100,
        x: 0,
        y: 0,
      }) as DOMRect;
    const ev = createEvent.dragOver(target, { dataTransfer: { dropEffect: "" } });
    Object.defineProperty(ev, "clientX", { value: x });
    Object.defineProperty(ev, "clientY", { value: y });
    fireEvent(target, ev);
  }

  it("use left/right halves in the two-column view", () => {
    renderGrid();
    dropAt(frame("b"), 150, 10);
    expect(frame("b").getAttribute("data-drop-side")).toBe("after");
    dropAt(frame("b"), 150 - 100, 90);
    expect(frame("b").getAttribute("data-drop-side")).toBe("before");
  });

  it("use top/bottom halves in the single-column view", () => {
    window.matchMedia = ((q: string) => ({ matches: q.includes("960px"), media: q })) as never;
    renderGrid();
    dropAt(frame("b"), 190, 10);
    expect(frame("b").getAttribute("data-drop-side")).toBe("before");
    dropAt(frame("b"), 10, 90);
    expect(frame("b").getAttribute("data-drop-side")).toBe("after");
  });

  it("keeps a full-height card inside its frame (border-box, so padding and border do not spill)", () => {
    const text = css("pages/dashboard.css");
    expect(text).toMatch(
      /\.dash-widget__body > \.bills-to-pay \{[^}]*box-sizing: border-box;[^}]*block-size: 100%;/,
    );
  });
});
