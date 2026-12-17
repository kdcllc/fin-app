// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog } from "../../src/components";
import { HelpLink, HelpTopicDialog, HelpTopicView, helpTopic } from "../../src/help";

afterEach(cleanup);

describe("HelpTopicView", () => {
  const rich = {
    ...helpTopic("register"),
    body: [
      { kind: "heading", text: "Part" },
      { kind: "text", text: "Press **Save** now." },
      { kind: "steps", items: ["One", "Two"] },
      { kind: "list", items: ["A"] },
      { kind: "note", text: "Careful" },
    ],
  } as const;

  it("uses the heading level and renders every block kind", () => {
    render(<HelpTopicView topic={rich} headingLevel={3} />);
    expect(screen.getByRole("heading", { level: 3, name: "The register" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 4, name: "Part" })).toBeTruthy();
    expect(screen.getByText("Save").tagName).toBe("STRONG");
    const lists = screen.getAllByRole("list");
    expect(lists.map((l) => l.tagName)).toEqual(["OL", "UL"]);
    expect(screen.getByText("Careful")).toBeTruthy();
  });

  it("defaults to level 2 and shows related topics as buttons", async () => {
    const onSelectTopic = vi.fn();
    render(<HelpTopicView topic={helpTopic("register")} onSelectTopic={onSelectTopic} />);
    expect(screen.getByRole("heading", { level: 2, name: "The register" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Reconcile an account" }));
    expect(onSelectTopic).toHaveBeenCalledWith("reconcile");
  });

  it("shows the Open button only with a handler and an available page", async () => {
    const onOpenPage = vi.fn();
    const topic = helpTopic("register");
    const { rerender } = render(<HelpTopicView topic={topic} />);
    expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
    rerender(<HelpTopicView topic={topic} onOpenPage={onOpenPage} />);
    expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
    rerender(<HelpTopicView topic={topic} onOpenPage={onOpenPage} isPageAvailable={() => false} />);
    expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
    rerender(<HelpTopicView topic={topic} onOpenPage={onOpenPage} isPageAvailable={() => true} />);
    await userEvent.click(screen.getByRole("button", { name: "Open Accounts" }));
    expect(onOpenPage).toHaveBeenCalledWith("accounts");
  });

  it("shows no Open button for a topic without a page", () => {
    render(
      <HelpTopicView
        topic={helpTopic("import-payees")}
        onOpenPage={() => {}}
        isPageAvailable={() => true}
      />,
    );
    expect(screen.queryByRole("button", { name: /^Open/ })).toBeNull();
  });
});

describe("HelpLink", () => {
  it("is named after the topic and opens the dialog", async () => {
    const user = userEvent.setup();
    render(<HelpLink topic="register" />);
    const link = screen.getByRole("button", { name: "Help: The register" });
    expect(link.textContent).toContain("Help");
    await user.click(link);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { level: 3, name: "The register" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Open/ })).toBeNull();
  });

  it("uses a custom label", () => {
    render(<HelpLink topic="reports" label="About reports" />);
    const button = screen.getByRole("button", { name: "About reports" });
    expect(button.textContent).toContain("About reports");
    expect(button.getAttribute("aria-label")).toBeNull();
    expect(screen.queryByRole("button", { name: "Help: Reports" })).toBeNull();
  });

  it("opens related topics inside the dialog and goes back", async () => {
    const user = userEvent.setup();
    render(<HelpLink topic="register" />);
    await user.click(screen.getByRole("button", { name: "Help: The register" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Back" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Reconcile an account" }));
    expect(within(dialog).getByRole("heading", { name: "Reconcile an account" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(within(dialog).getByRole("heading", { name: "The register" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("closes and returns focus to the link", async () => {
    const user = userEvent.setup();
    render(<HelpLink topic="register" />);
    const link = screen.getByRole("button", { name: "Help: The register" });
    await user.click(link);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(link);
  });

  it("passes onOpenPage through and never navigates by itself", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    render(<HelpLink topic="register" onOpenPage={onOpenPage} isPageAvailable={() => true} />);
    await user.click(screen.getByRole("button", { name: "Help: The register" }));
    expect(onOpenPage).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Open Accounts" }));
    expect(onOpenPage).toHaveBeenCalledWith("accounts");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("moves focus to the topic after choosing a related topic", async () => {
    const user = userEvent.setup();
    render(<HelpLink topic="register" />);
    await user.click(screen.getByRole("button", { name: "Help: The register" }));
    await user.click(screen.getByRole("button", { name: "Reconcile an account" }));
    const active = document.activeElement as HTMLElement;
    expect(active.classList.contains("help-dialog__topic")).toBe(true);
    expect(within(active).getByRole("heading", { name: "Reconcile an account" })).toBeTruthy();
  });

  it("follows a changed topic prop", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<HelpTopicDialog topic="register" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Reconcile an account" }));
    rerender(<HelpTopicDialog topic="reports" onClose={() => {}} />);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Reports" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("inside another dialog, Escape and cancel close only the help", async () => {
    const user = userEvent.setup();
    const onParentClose = vi.fn();
    const onParentKey = vi.fn();
    render(
      <div onKeyDown={onParentKey}>
        <Dialog open title="Parent" onClose={onParentClose}>
          <HelpLink topic="register" />
        </Dialog>
      </div>,
    );
    const link = screen.getByRole("button", { name: "Help: The register" });
    await user.click(link);
    const dialogs = screen.getAllByRole("dialog");
    expect(dialogs).toHaveLength(2);
    const help = dialogs[1];
    fireEvent.keyDown(help, { key: "Escape" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(onParentClose).not.toHaveBeenCalled();
    expect(onParentKey).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(link);

    await user.click(link);
    fireEvent(screen.getAllByRole("dialog")[1], new Event("cancel", { cancelable: true }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(onParentClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(link);
  });
});
