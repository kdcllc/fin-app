// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HelpTopicView, helpTopic } from "../../src/help";

afterEach(cleanup);

describe("a help topic that links several pages", () => {
  const topic = helpTopic("data-brokers");

  it("lists Replies and Sightings on the data-brokers topic", () => {
    expect((topic.pages ?? []).map((p) => p.id)).toEqual([
      "data-brokers-replies",
      "data-brokers-sightings",
    ]);
  });

  it("renders one Open button per available page and opens that page", async () => {
    const onOpenPage = vi.fn();
    render(<HelpTopicView topic={topic} onOpenPage={onOpenPage} isPageAvailable={() => true} />);
    expect(screen.getAllByRole("button", { name: /^Open/ }).map((b) => b.textContent)).toEqual([
      "Open Replies",
      "Open Sightings",
    ]);
    await userEvent.click(screen.getByRole("button", { name: "Open Sightings" }));
    expect(onOpenPage).toHaveBeenCalledWith("data-brokers-sightings");
  });

  it("hides a page that is not available and keeps `page` working with `pages`", () => {
    const both = { ...topic, page: { id: "accounts", label: "Accounts" } };
    render(
      <HelpTopicView
        topic={both}
        onOpenPage={vi.fn()}
        isPageAvailable={(id) => id !== "data-brokers-replies"}
      />,
    );
    expect(screen.getAllByRole("button", { name: /^Open/ }).map((b) => b.textContent)).toEqual([
      "Open Accounts",
      "Open Sightings",
    ]);
  });
});
