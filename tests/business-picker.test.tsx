// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createBusiness, type Repositories } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { BusinessPicker } from "../src/modules/business/pages/BusinessPicker";

let t: TestDb;
let repos: Repositories;

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("BusinessPicker", () => {
  it("shows an alert and calls no onChange when listBusinesses rejects", async () => {
    const onChange = vi.fn();
    const failing = {
      ...repos,
      businesses: {
        ...repos.businesses,
        listBusinesses: () => Promise.reject(new Error("db offline")),
      },
    } as unknown as Repositories;
    render(<BusinessPicker repos={failing} value={null} onChange={onChange} />);
    expect(await screen.findByText("Could not load businesses: db offline")).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("selects the default business and renders nothing for a single business", async () => {
    const biz = await createBusiness(repos, { name: "Acme" });
    const onChange = vi.fn();
    const { container } = render(<BusinessPicker repos={repos} value={null} onChange={onChange} />);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith(biz.id));
    expect(container.textContent).toBe("");
  });

  it("renders nothing for an empty list without emptyState once loading has finished", async () => {
    const listed = vi.fn(() => Promise.resolve([]));
    const empty = {
      ...repos,
      businesses: { ...repos.businesses, listBusinesses: listed },
    } as unknown as Repositories;
    const onChange = vi.fn();
    const { container } = render(<BusinessPicker repos={empty} value={null} onChange={onChange} />);
    await vi.waitFor(() => expect(listed).toHaveBeenCalled());
    await act(async () => {
      await Promise.all(listed.mock.results.map((r) => r.value));
    });
    expect(container.textContent).toBe("");
    expect(container.innerHTML).toBe("");
    expect(onChange).not.toHaveBeenCalled();
  });
});
