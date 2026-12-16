// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));

import { createBusiness } from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { ReportsPage } from "../src/pages/ReportsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  cleanup();
  t.close();
});

function buttonsOf(toolbar: HTMLElement): HTMLButtonElement[] {
  return within(toolbar).getAllByRole("button") as HTMLButtonElement[];
}

function expectAllIcons(toolbar: HTMLElement) {
  for (const button of buttonsOf(toolbar)) {
    expect(
      button.querySelector(".ui-toolbar-button__icon svg"),
      button.textContent ?? "",
    ).not.toBeNull();
  }
}

function variantOf(toolbar: HTMLElement, name: string): string {
  const button = within(toolbar).getByRole("button", { name });
  const match = /ui-button--(primary|secondary|danger)/.exec(button.className);
  return match === null ? "none" : match[1];
}

describe("toolbar icons and variants", () => {
  it("Register: Enter is primary, Delete is danger, every button has an icon", async () => {
    const asset = await t.repos.ledger.getSystemAccount("root_asset");
    if (asset === null) throw new Error("missing root_asset");
    const checking = await t.repos.ledger.insertAccount({
      name: "Checking V",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    });
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    const toolbar = await screen.findByRole("toolbar", { name: "Register actions" });
    expect(variantOf(toolbar, "Enter")).toBe("primary");
    expect(variantOf(toolbar, "Delete")).toBe("danger");
    expect(variantOf(toolbar, "Edit")).toBe("secondary");
    expect(variantOf(toolbar, "Cancel")).toBe("secondary");
    expectAllIcons(toolbar);
  });

  it("Register: Apply to invoices has an icon and is secondary", async () => {
    const asset = await t.repos.ledger.getSystemAccount("root_asset");
    if (asset === null) throw new Error("missing root_asset");
    const checking = await t.repos.ledger.insertAccount({
      name: "Checking A",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    });
    // The business buttons only show once a business exists.
    await createBusiness(t.repos, { name: "Test Shop" });
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    const toolbar = await screen.findByRole("toolbar", { name: "Register actions" });
    const apply = await within(toolbar).findByRole("button", { name: "Apply to invoices" });
    expect(apply.querySelector(".ui-toolbar-button__icon svg")).not.toBeNull();
    expect(variantOf(toolbar, "Apply to invoices")).toBe("secondary");
  });

  it("Reports: Export PDF is primary, every export button has an icon", async () => {
    render(<ReportsPage repos={t.repos} asOfDate={new Date(2026, 7, 16)} initialYear={2026} />);
    const toolbar = await screen.findByRole("toolbar", { name: "Export" });
    expect(variantOf(toolbar, "Export PDF")).toBe("primary");
    expect(variantOf(toolbar, "Export report table as CSV")).toBe("secondary");
    expect(buttonsOf(toolbar)).toHaveLength(7);
    expectAllIcons(toolbar);
  });

  it("Accounts: New is primary, every button has an icon", async () => {
    render(
      <AccountsPage
        repos={t.repos}
        onOpenRegister={() => undefined}
        onReconcile={() => undefined}
      />,
    );
    const toolbar = await screen.findByRole("toolbar", { name: /actions/i });
    expect(variantOf(toolbar, "New")).toBe("primary");
    expect(variantOf(toolbar, "Close account")).toBe("secondary");
    expectAllIcons(toolbar);
  });

  it("Entities: New payee is primary with an icon", async () => {
    await t.repos.payees.insert({ name: "Corner Store" });
    render(<EntityManagementPage repos={t.repos} />);
    const toolbar = await screen.findByRole("toolbar", { name: "payee actions" });
    expect(variantOf(toolbar, "New payee")).toBe("primary");
    expectAllIcons(toolbar);
  });
});
