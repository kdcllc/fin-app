// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GettingStartedCard } from "../src/pages/GettingStartedCard";
import { PAGES } from "../src/shell/pages";

afterEach(cleanup);

describe("GettingStartedCard", () => {
  it.each([
    ["Import a file", "import"],
    ["Set up your accounts", "accounts"],
  ])("%s opens %s", async (name, page) => {
    const onOpenPage = vi.fn();
    render(<GettingStartedCard onOpenPage={onOpenPage} />);
    await userEvent.click(screen.getByRole("button", { name }));
    expect(onOpenPage).toHaveBeenCalledWith(page);
  });

  it("opens the getting started topic in Help", async () => {
    const onOpenPage = vi.fn();
    render(<GettingStartedCard onOpenPage={onOpenPage} />);
    await userEvent.click(screen.getByRole("button", { name: "Read the getting started guide" }));
    expect(onOpenPage).toHaveBeenCalledWith("help", { topic: "getting-started" });
  });

  it("offers one import choice that names every kind of file", () => {
    render(<GettingStartedCard onOpenPage={vi.fn()} />);
    expect(
      screen.queryByRole("button", { name: /statement|spreadsheet|GnuCash|QuickBooks/ }),
    ).toBeNull();
    expect(
      screen.getByText(
        "Use this when you have a bank statement, an Excel workbook, QuickBooks exports or a GnuCash book.",
      ),
    ).toBeTruthy();
  });

  it("says when to use each choice and never names a button like a sidebar page", () => {
    render(<GettingStartedCard onOpenPage={vi.fn()} />);
    expect(screen.getAllByText(/^Use this/)).toHaveLength(2);
    const sidebarNames = new Set(PAGES.map((p) => p.label));
    for (const button of screen.getAllByRole("button")) {
      expect(sidebarNames.has(button.textContent ?? "")).toBe(false);
    }
  });
});
