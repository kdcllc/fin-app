// @vitest-environment jsdom
import React, { useReducer, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConfirmDialog } from "../../src/components";
import { initialTabState, tabReducer } from "../../src/shell/tab-model";
import { useShortcuts } from "../../src/shell/use-shortcuts";

let opened = 0;
let found = 0;

function Harness({ confirm = false }: { confirm?: boolean }) {
  const [state, dispatch] = useReducer(tabReducer, undefined, () => {
    let s = initialTabState();
    s = tabReducer(s, { type: "openRegister", accountId: 2 });
    s = tabReducer(s, { type: "openRegister", accountId: 3 });
    return s;
  });
  const [open, setOpen] = useState(confirm);
  useShortcuts({
    activeTabId: state.activeId,
    dispatch,
    onOpenPalette: () => {
      opened += 1;
    },
    onFind: () => {
      found += 1;
    },
  });
  return (
    <>
      <p data-testid="active">{state.activeId}</p>
      <p data-testid="count">{state.tabs.length}</p>
      <ConfirmDialog
        open={open}
        title="Sure?"
        message="Really"
        onConfirm={() => setOpen(false)}
        onCancel={() => setOpen(false)}
      />
    </>
  );
}

const active = () => screen.getByTestId("active").textContent;
const count = () => Number(screen.getByTestId("count").textContent);
const press = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);

afterEach(() => {
  cleanup();
  opened = 0;
  found = 0;
});

describe("shortcuts", () => {
  it("Ctrl+K and Cmd+K open the palette and are prevented", () => {
    render(<Harness />);
    expect(press({ key: "k", ctrlKey: true })).toBe(false);
    expect(press({ key: "k", metaKey: true })).toBe(false);
    expect(opened).toBe(2);
  });

  it("Ctrl+W closes the active tab and is prevented", () => {
    render(<Harness />);
    expect(active()).toBe("register:3");
    expect(press({ key: "w", ctrlKey: true })).toBe(false);
    expect(count()).toBe(2);
    expect(active()).toBe("register:2");
  });

  it("Ctrl+W on the pinned tab closes nothing but is still prevented", () => {
    render(<Harness />);
    press({ key: "Tab", ctrlKey: true });
    expect(active()).toBe("page");
    expect(press({ key: "w", ctrlKey: true })).toBe(false);
    expect(count()).toBe(3);
    expect(active()).toBe("page");
  });

  it("Ctrl+W on the pinned tab dispatches nothing", () => {
    const dispatch = vi.fn();
    function Spy() {
      useShortcuts({ activeTabId: "page", dispatch, onOpenPalette: () => {} });
      return null;
    }
    render(<Spy />);
    expect(press({ key: "w", ctrlKey: true })).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("Meta+W is not handled and not prevented", () => {
    render(<Harness />);
    expect(press({ key: "w", metaKey: true })).toBe(true);
    expect(count()).toBe(3);
  });

  it("Ctrl+Tab and Ctrl+Shift+Tab cycle with wrap-around", () => {
    render(<Harness />);
    press({ key: "Tab", ctrlKey: true });
    expect(active()).toBe("page");
    press({ key: "Tab", ctrlKey: true, shiftKey: true });
    expect(active()).toBe("register:3");
    press({ key: "Tab", ctrlKey: true, shiftKey: true });
    expect(active()).toBe("register:2");
  });

  it("are suppressed while a ConfirmDialog is open", () => {
    render(<Harness confirm />);
    expect(press({ key: "Tab", ctrlKey: true })).toBe(true);
    expect(press({ key: "w", ctrlKey: true })).toBe(true);
    expect(press({ key: "k", ctrlKey: true })).toBe(true);
    expect(press({ key: "f", ctrlKey: true })).toBe(true);
    expect(found).toBe(0);
    expect(active()).toBe("register:3");
    expect(count()).toBe(3);
    expect(opened).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    press({ key: "Tab", ctrlKey: true });
    expect(active()).toBe("page");
  });

  it("removes its listener on unmount", () => {
    const { unmount } = render(<Harness />);
    unmount();
    expect(press({ key: "k", ctrlKey: true })).toBe(true);
    expect(opened).toBe(0);
  });
  it("Ctrl+F and Cmd+F call onFind and are prevented", () => {
    render(<Harness />);
    expect(press({ key: "f", ctrlKey: true })).toBe(false);
    expect(press({ key: "F", metaKey: true })).toBe(false);
    expect(found).toBe(2);
    expect(active()).toBe("register:3");
    expect(count()).toBe(3);
  });

  it("Ctrl+F with Alt or Shift, or plain F, is not handled", () => {
    render(<Harness />);
    expect(press({ key: "f", ctrlKey: true, altKey: true })).toBe(true);
    expect(press({ key: "F", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(press({ key: "f" })).toBe(true);
    expect(found).toBe(0);
  });

  it("Ctrl+F is not handled or prevented without onFind", () => {
    function NoFind() {
      useShortcuts({ activeTabId: "page", dispatch: () => {}, onOpenPalette: () => {} });
      return null;
    }
    render(<NoFind />);
    expect(press({ key: "f", ctrlKey: true })).toBe(true);
  });
});
