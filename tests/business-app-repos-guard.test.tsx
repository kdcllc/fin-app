// @vitest-environment jsdom
/**
 * BIE-10: the repos-changed guard of the pinned-page host in App.tsx. A page kept alive for one
 * book must never be shown for another book, whichever page is in front. Pages are stubs.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { Repositories } from "../src/core";

const mounts: Record<string, number> = {};
const seenRepos: Record<string, unknown> = {};

function stub(name: string) {
  return (props: Record<string, unknown>) => {
    seenRepos[name] = props.repos;
    React.useEffect(() => {
      mounts[name] = (mounts[name] ?? 0) + 1;
    }, []);
    return <h1>{name}</h1>;
  };
}

vi.mock("../src/pages/ChatPage", () => ({ ChatPage: stub("Ask") }));
vi.mock("../src/pages/DashboardPage", () => ({ DashboardPage: stub("Dashboard") }));

import { KeepAlivePinnedPages } from "../src/App";

const bookA = { name: "book A" } as unknown as Repositories;
const bookB = { name: "book B" } as unknown as Repositories;

const props = (repos: Repositories, pageId: string) =>
  ({
    pageId,
    repos,
    db: {},
    settings: { bookPath: "/tmp/fin-app/fin-app.db", bookMode: "local" },
    appBusy: false,
    onBusyChange: () => {},
    onSettingsUpdate: async () => {},
    onOpenRegister: () => {},
    onReconcile: () => {},
    onOpenProposals: () => {},
    focusChangeSetId: null,
  }) as unknown as React.ComponentProps<typeof KeepAlivePinnedPages>;

beforeEach(() => {
  for (const k of Object.keys(mounts)) delete mounts[k];
  for (const k of Object.keys(seenRepos)) delete seenRepos[k];
});
afterEach(cleanup);

describe("pinned pages and a book change (BIE-10)", () => {
  it("re-rendering with the same repositories keeps the page instance", () => {
    const view = render(<KeepAlivePinnedPages {...props(bookA, "ask")} />);
    view.rerender(<KeepAlivePinnedPages {...props(bookA, "ask")} />);
    expect(mounts.Ask).toBe(1);
  });

  it("a different book remounts the page in front and hands it the new repositories", () => {
    const view = render(<KeepAlivePinnedPages {...props(bookA, "ask")} />);
    expect(seenRepos.Ask).toBe(bookA);
    view.rerender(<KeepAlivePinnedPages {...props(bookB, "ask")} />);
    expect(mounts.Ask).toBe(2);
    expect(seenRepos.Ask).toBe(bookB);
    expect(document.querySelectorAll("[data-keep-alive]")).toHaveLength(1);
  });

  it("a hidden kept-alive page of the old book is dropped, not shown for the new book", () => {
    const view = render(<KeepAlivePinnedPages {...props(bookA, "ask")} />);
    view.rerender(<KeepAlivePinnedPages {...props(bookA, "dashboard")} />);
    expect(document.querySelectorAll("[data-keep-alive][hidden]")).toHaveLength(1);
    view.rerender(<KeepAlivePinnedPages {...props(bookB, "dashboard")} />);
    expect(document.querySelectorAll("[data-keep-alive]")).toHaveLength(0);
    expect(seenRepos.Dashboard).toBe(bookB);
  });
});
