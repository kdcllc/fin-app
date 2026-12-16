// @vitest-environment jsdom
/** An open Combobox list never stays drawn after its field loses focus or its page is hidden. */
import React, { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Combobox } from "../src/components/Combobox";

const OPTIONS = [
  { id: 1, label: "Groceries" },
  { id: 2, label: "Rent" },
];

function Field() {
  const [value, setValue] = useState("");
  return <Combobox label="Category" value={value} onChange={setValue} options={OPTIONS} />;
}

function Page({ hidden }: { hidden: boolean }) {
  return (
    <div data-testid="page" hidden={hidden}>
      <table>
        <tbody>
          <tr>
            <td>
              <Field />
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

afterEach(cleanup);

async function openList() {
  const input = screen.getByRole("combobox", { name: "Category" });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
  act(() => input.focus());
  await screen.findByRole("listbox");
  return input;
}

describe("Combobox list", () => {
  it("closes when its page is hidden without a blur event", async () => {
    render(<Page hidden={false} />);
    await openList();
    act(() => screen.getByTestId("page").setAttribute("hidden", ""));
    await waitFor(() => expect(screen.queryByRole("listbox", { hidden: true })).toBeNull());
  });

  it("stays open when an unrelated element is hidden", async () => {
    render(
      <>
        <Page hidden={false} />
        <div data-testid="other" />
      </>,
    );
    await openList();
    act(() => screen.getByTestId("other").setAttribute("hidden", ""));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("closes when the field loses focus", async () => {
    render(<Page hidden={false} />);
    const input = await openList();
    fireEvent.blur(input);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });
});
