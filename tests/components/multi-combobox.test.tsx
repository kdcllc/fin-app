// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MultiCombobox } from "../../src/components/MultiCombobox";

function liveRegion(container: HTMLElement): HTMLElement | null {
  return container.querySelector("[aria-live='polite']");
}

describe("MultiCombobox live region", () => {
  afterEach(() => cleanup());

  it("is present from the start, empty, and announces 'no matches' when the text changes", async () => {
    const user = userEvent.setup();
    const { container, getByRole } = render(
      <MultiCombobox
        label="Pick"
        options={[{ value: "1", label: "Alpha" }]}
        selected={[]}
        onChange={() => {}}
        emptyText="Nothing here"
      />,
    );
    const region = liveRegion(container);
    expect(region).not.toBeNull();
    expect(region?.textContent).toBe("");

    await user.type(getByRole("combobox"), "zzz");
    // The same node stays in the page, so assistive tech announces the new text.
    expect(liveRegion(container)).toBe(region);
    expect(region?.textContent).toBe("Nothing here");
  });
});
