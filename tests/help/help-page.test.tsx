// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Repositories } from "../../src/core";
import { pageDef } from "../../src/shell/page-registry";
import { HELP_TOPICS } from "../../src/help";
import { HelpPage } from "../../src/pages/HelpPage";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;
beforeAll(() => {
  t = openTestDb();
  repos = t.repos;
});
afterAll(() => t.close());
afterEach(cleanup);

const list = () => screen.getByRole("navigation", { name: "Help topics" });

describe("HelpPage", () => {
  it("lists topics by section with a count and a labelled search", async () => {
    render(<HelpPage repos={repos} params={null} onOpenPage={() => {}} />);
    expect(screen.getByRole("heading", { level: 1, name: "Help" })).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: "Search help" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("31 topics");
    const sections = within(list())
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    expect(sections).toEqual(["Start", "Import", "Books", "Business", "Ask"]);
    expect(within(list()).getByRole("button", { name: "Business tax" })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("status")).toBeTruthy());
  });

  it("filters while typing and updates the count", async () => {
    const user = userEvent.setup();
    render(<HelpPage repos={repos} params={null} onOpenPage={() => {}} />);
    await user.type(screen.getByRole("searchbox", { name: "Search help" }), "reconcile");
    expect(screen.getByRole("status").textContent).toMatch(/^\d+ topics?$/);
    expect(within(list()).getByRole("button", { name: "Reconcile an account" })).toBeTruthy();
    expect(within(list()).queryByRole("button", { name: "Business tax" })).toBeNull();
  });

  it("says nothing matches and clears the search", async () => {
    const user = userEvent.setup();
    render(<HelpPage repos={repos} params={null} onOpenPage={() => {}} />);
    await user.type(screen.getByRole("searchbox", { name: "Search help" }), "zzzunknown");
    expect(screen.getByText("No topic matches")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("0 topics");
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("status").textContent).toBe("31 topics");
  });

  it("shows the chosen topic and moves focus to it", async () => {
    const user = userEvent.setup();
    render(<HelpPage repos={repos} params={null} onOpenPage={() => {}} />);
    expect(screen.getByText("Choose a topic from the list.")).toBeTruthy();
    await user.click(within(list()).getByRole("button", { name: "Reports" }));
    const detail = screen.getByRole("region", { name: "Help topic" });
    expect(within(detail).getByRole("heading", { level: 2, name: "Reports" })).toBeTruthy();
    expect(document.activeElement).toBe(detail);
    expect(
      within(list()).getByRole("button", { name: "Reports" }).getAttribute("aria-current"),
    ).toBe("true");
  });

  it("opens the topic in params, also when params change", () => {
    const { rerender } = render(
      <HelpPage repos={repos} params={{ topic: "reconcile" }} onOpenPage={() => {}} />,
    );
    const detail = () => screen.getByRole("region", { name: "Help topic" });
    expect(within(detail()).getByRole("heading", { name: "Reconcile an account" })).toBeTruthy();
    rerender(<HelpPage repos={repos} params={{ topic: "reports" }} onOpenPage={() => {}} />);
    expect(within(detail()).getByRole("heading", { name: "Reports" })).toBeTruthy();
    expect(document.activeElement).toBe(detail());
  });

  it("shows the list for an unknown topic", () => {
    render(<HelpPage repos={repos} params={{ topic: "nope" }} onOpenPage={() => {}} />);
    expect(screen.getByText("Choose a topic from the list.")).toBeTruthy();
    expect(within(list()).getAllByRole("button").length).toBe(31);
  });

  it("opens core pages but offers Business pages only while the module is active", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    render(
      <HelpPage repos={repos} params={{ topic: "business-invoices" }} onOpenPage={onOpenPage} />,
    );
    // Business topics stay listed; the book has no Business data, so the module is not active.
    expect(within(list()).getByRole("button", { name: "Invoices" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Open Invoices/ })).toBeNull(),
    );
    await user.click(within(list()).getByRole("button", { name: "The register" }));
    await user.click(screen.getByRole("button", { name: "Open Accounts" }));
    expect(onOpenPage).toHaveBeenCalledWith("accounts");
  });

  it("offers Open for a Business page while the module is active", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    const spy = vi
      .spyOn(repos.businesses!, "listBusinesses")
      .mockResolvedValue([{ id: 1 } as never]);
    try {
      render(
        <HelpPage repos={repos} params={{ topic: "business-invoices" }} onOpenPage={onOpenPage} />,
      );
      await user.click(await screen.findByRole("button", { name: "Open Invoices" }));
      expect(onOpenPage).toHaveBeenCalledWith("invoices");
    } finally {
      spy.mockRestore();
    }
  });

  it("moves focus again when the shown topic is chosen again", async () => {
    const user = userEvent.setup();
    render(<HelpPage repos={repos} params={null} onOpenPage={() => {}} />);
    const detail = () => screen.getByRole("region", { name: "Help topic" });
    await user.click(within(list()).getByRole("button", { name: "Reports" }));
    expect(document.activeElement).toBe(detail());
    screen.getByRole("searchbox", { name: "Search help" }).focus();
    await user.click(within(list()).getByRole("button", { name: "Reports" }));
    expect(document.activeElement).toBe(detail());
  });

  it("moves focus to the topic after a related topic is chosen", async () => {
    const user = userEvent.setup();
    render(<HelpPage repos={repos} params={{ topic: "register" }} onOpenPage={() => {}} />);
    screen.getByRole("searchbox", { name: "Search help" }).focus();
    const detail = screen.getByRole("region", { name: "Help topic" });
    await user.click(within(detail).getByRole("button", { name: "Reconcile an account" }));
    expect(document.activeElement).toBe(detail);
  });

  it("focuses the search field when the search is cleared", async () => {
    const user = userEvent.setup();
    render(<HelpPage repos={repos} params={null} onOpenPage={() => {}} />);
    const box = screen.getByRole("searchbox", { name: "Search help" });
    await user.type(box, "zzzunknown");
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(document.activeElement).toBe(box);
  });

  it("labels each topic's page as the app does", () => {
    for (const t of HELP_TOPICS) {
      if (t.page) expect([t.id, t.page.label]).toEqual([t.id, pageDef(t.page.id).label]);
    }
  });
});
