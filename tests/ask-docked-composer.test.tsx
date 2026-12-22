// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { Repositories } from "../src/core";
import type { PageId } from "../src/shell/pages";

vi.mock("../src/pages/ChatPage", () => ({
  ChatPage: () => (
    <section className="chat-page">
      <h1>Ask</h1>
    </section>
  ),
}));
vi.mock("../src/pages/DashboardPage", () => ({
  DashboardPage: () => (
    <section>
      <h1>Dashboard</h1>
    </section>
  ),
}));

import { KeepAlivePinnedPages } from "../src/App";

afterEach(cleanup);

const repos = {} as unknown as Repositories;
const props = (pageId: PageId) =>
  ({
    pageId,
    repos,
    db: {},
    settings: {},
    appBusy: false,
    onBusyChange: () => {},
    onSettingsUpdate: async () => {},
    onOpenRegister: () => {},
    onReconcile: () => {},
    onOpenProposals: () => {},
    focusChangeSetId: null,
  }) as unknown as React.ComponentProps<typeof KeepAlivePinnedPages>;

const css = (file: string): string =>
  readFileSync(resolve(__dirname, "../src/styles", file), "utf8");
const rule = (text: string, selector: string): string => {
  const at = text.indexOf(`${selector} {`);
  expect(at, `rule ${selector}`).toBeGreaterThanOrEqual(0);
  return text.slice(at, text.indexOf("}", at));
};

describe("Ask page docked composer", () => {
  it("marks the kept-alive Ask wrapper for the stylesheet and keeps it hidden when another page is active", () => {
    const view = render(<KeepAlivePinnedPages {...props("ask")} />);
    const visible = document.querySelector("[data-keep-alive]") as HTMLElement;
    expect(visible.hasAttribute("hidden")).toBe(false);
    expect(visible.querySelector(".chat-page")).not.toBeNull();
    view.rerender(<KeepAlivePinnedPages {...props("dashboard")} />);
    const hidden = document.querySelector("[data-keep-alive]") as HTMLElement;
    expect(hidden.hasAttribute("hidden")).toBe(true);
  });

  it("bounds the panel height so only the message list scrolls", () => {
    const shell = css("shell.css");
    const panel = rule(
      shell,
      ".content:not([hidden]):has(> [data-keep-alive]:not([hidden]) > .chat-page)",
    );
    expect(panel).toContain("overflow: hidden");
    expect(panel).toContain("padding-block-end: 0");
    const wrapper = rule(shell, ".content > [data-keep-alive]:not([hidden]):has(> .chat-page)");
    expect(wrapper).toContain("flex: 1");
    expect(wrapper).toContain("min-height: 0");
    expect(rule(shell, ".content > [data-keep-alive] > .chat-page")).toContain("flex: 1");
    // Hidden stays effective: no rule sets display on a wrapper without the :not([hidden]) guard.
    expect(shell).not.toMatch(/\[data-keep-alive\](?!:not\(\[hidden\]\))[^{]*\{[^}]*display/);
    expect(rule(css("pages/chat.css"), ".chat-messages")).toContain("overflow-y: auto");
  });
});
