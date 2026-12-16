// @vitest-environment jsdom
import React, { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useShownAgain } from "../src/use-shown-again";

function Probe({ onShown }: { onShown: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useShownAgain(ref, onShown);
  return <div ref={ref} data-testid="probe" />;
}

function mount(hidden: boolean, onShown: () => void) {
  const outer = document.createElement("div");
  outer.hidden = hidden;
  document.body.appendChild(outer);
  const view = render(<Probe onShown={onShown} />, {
    container: outer.appendChild(document.createElement("div")),
  });
  return { outer, view };
}

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("useShownAgain", () => {
  it("does not call back on the first mount", async () => {
    const onShown = vi.fn();
    mount(false, onShown);
    await flush();
    expect(onShown).not.toHaveBeenCalled();
  });

  it("calls back once when an ancestor's hidden attribute is removed", async () => {
    const onShown = vi.fn();
    const { outer } = mount(true, onShown);
    await flush();
    expect(onShown).not.toHaveBeenCalled();
    outer.hidden = false;
    await waitFor(() => expect(onShown).toHaveBeenCalledTimes(1));
  });

  it("does not call back while it is still hidden", async () => {
    const onShown = vi.fn();
    const { outer } = mount(true, onShown);
    const inner = document.createElement("div");
    document.body.appendChild(inner);
    inner.hidden = true;
    inner.hidden = false; // an unrelated element is shown
    await flush();
    outer.setAttribute("hidden", "");
    await flush();
    expect(onShown).not.toHaveBeenCalled();
  });

  it("calls back again after being hidden and shown a second time", async () => {
    const onShown = vi.fn();
    const { outer } = mount(false, onShown);
    outer.hidden = true;
    await flush();
    outer.hidden = false;
    await waitFor(() => expect(onShown).toHaveBeenCalledTimes(1));
    outer.hidden = true;
    await flush();
    outer.hidden = false;
    await waitFor(() => expect(onShown).toHaveBeenCalledTimes(2));
  });

  it("uses one observer and disconnects it on unmount", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const onShown = vi.fn();
    const { outer, view } = mount(true, onShown);
    expect(observe).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
    outer.hidden = false;
    await flush();
    expect(onShown).not.toHaveBeenCalled();
  });
});
