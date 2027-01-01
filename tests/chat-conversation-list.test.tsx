// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChatConversation } from "../src/core";
import { ConversationList } from "../src/pages/chat/ConversationList";
import {
  filterConversations,
  groupConversations,
  parseStoredTime,
} from "../src/pages/chat/conversation-groups";

afterEach(cleanup);

/** The stored form (UTC `YYYY-MM-DD HH:MM:SS`) of a local moment. */
function stored(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}
const NOW = new Date(2026, 5, 15, 12, 0, 0); // local noon
const at = (days: number, h = 9, mi = 0) =>
  stored(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - days, h, mi, 0));
let nextId = 1;
const chat = (title: string, updatedAt: string): ChatConversation => ({
  id: nextId++,
  title,
  model: null,
  createdAt: updatedAt,
  updatedAt,
});

describe("groupConversations", () => {
  it("groups by local date and hides empty groups", () => {
    const list = [
      chat("a", at(0)),
      chat("b", at(1)),
      chat("c", at(5)),
      chat("d", at(20)),
      chat("e", at(80)),
    ];
    const groups = groupConversations(list, NOW, "en-US");
    expect(groups.map((g) => g.title)).toEqual([
      "Today",
      "Yesterday",
      "Previous 7 days",
      "Previous 30 days",
      new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" }).format(
        new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 80, 9),
      ),
    ]);
    expect(groupConversations([chat("x", at(0))], NOW).map((g) => g.title)).toEqual(["Today"]);
  });

  it("splits at local midnight, not at 24 hours", () => {
    const justAfter = chat("after", at(0, 0, 5));
    const justBefore = chat("before", at(1, 23, 55));
    const groups = groupConversations(
      [justAfter, justBefore],
      new Date(2026, 5, 15, 0, 20),
      "en-US",
    );
    expect(groups.map((g) => [g.title, g.items.map((c) => c.title)])).toEqual([
      ["Today", ["after"]],
      ["Yesterday", ["before"]],
    ]);
  });

  it("puts day 7 in the week group and day 8 in the month group", () => {
    const groups = groupConversations([chat("w", at(7)), chat("m", at(8))], NOW);
    expect(groups.map((g) => g.title)).toEqual(["Previous 7 days", "Previous 30 days"]);
  });

  it("reads stored UTC times and rejects other text", () => {
    expect(parseStoredTime("2026-03-04 05:06:07")?.toISOString()).toBe("2026-03-04T05:06:07.000Z");
    expect(parseStoredTime("not a time")).toBeNull();
    expect(groupConversations([chat("odd", "not a time")], NOW)[0].title).toBe("Earlier");
  });

  it("filters titles case-insensitively", () => {
    const list = [chat("Garden budget", at(0)), chat("Tax notes", at(0))];
    expect(filterConversations(list, "  GARDEN ").map((c) => c.title)).toEqual(["Garden budget"]);
    expect(filterConversations(list, "")).toHaveLength(2);
  });
});

function setup(over: Partial<React.ComponentProps<typeof ConversationList>> = {}) {
  const list = [chat("Garden budget", at(0)), chat("Tax notes", at(1))];
  const props = {
    conversations: list,
    activeId: list[0].id,
    busy: false,
    notice: null,
    onNew: vi.fn(),
    onOpen: vi.fn(),
    onRename: vi.fn(async () => true),
    onDelete: vi.fn(),
    now: () => NOW,
    ...over,
  };
  const user = userEvent.setup();
  render(<ConversationList {...props} />);
  return { user, props, list };
}

describe("ConversationList", () => {
  it("shows group headings and marks the active chat", () => {
    setup();
    expect(screen.getByRole("heading", { name: "Today" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Yesterday" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Garden budget" }).getAttribute("aria-current")).toBe(
      "true",
    );
    expect(
      screen.getByRole("button", { name: "Tax notes" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("searches, says when nothing matches and clears", async () => {
    const { user } = setup();
    await user.type(screen.getByRole("searchbox", { name: "Search chats" }), "TAX");
    expect(screen.queryByRole("button", { name: "Garden budget" })).toBeNull();
    expect(screen.getByRole("button", { name: "Tax notes" })).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: "Search chats" }));
    await user.type(screen.getByRole("searchbox", { name: "Search chats" }), "zzz");
    expect(screen.getByText("No chats match “zzz”.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.getByRole("button", { name: "Garden budget" })).toBeTruthy();
  });

  it("hides the search field when there are no chats", () => {
    setup({ conversations: [] });
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  async function startRename(user: ReturnType<typeof userEvent.setup>, title: string) {
    await user.click(screen.getByRole("button", { name: `Actions for ${title}` }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    return screen.getByRole("textbox", { name: "Chat name" }) as HTMLInputElement;
  }

  it("renames in place on Enter and returns focus to the chat", async () => {
    const { user, props, list } = setup();
    const field = await startRename(user, "Tax notes");
    expect(field.value).toBe("Tax notes");
    await user.clear(field);
    await user.type(field, "Filing notes{Enter}");
    expect(props.onRename).toHaveBeenCalledWith(list[1].id, "Filing notes");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Tax notes" })),
    );
  });

  it("saves on blur, cancels on Escape and keeps the title when blank", async () => {
    const { user, props } = setup();
    let field = await startRename(user, "Tax notes");
    await user.type(field, " two");
    await user.tab();
    expect(props.onRename).toHaveBeenCalledTimes(1);

    field = await startRename(user, "Garden budget");
    await user.type(field, " x{Escape}");
    expect(screen.queryByRole("textbox", { name: "Chat name" })).toBeNull();
    expect(props.onRename).toHaveBeenCalledTimes(1);

    field = await startRename(user, "Garden budget");
    await user.clear(field);
    await user.keyboard("{Enter}");
    expect(props.onRename).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Garden budget" })).toBeTruthy();
  });

  it("clicking elsewhere saves the rename without taking the focus back", async () => {
    const { user, props, list } = setup();
    const field = await startRename(user, "Tax notes");
    await user.type(field, " two");
    // Focus leaves the field (to nothing in particular); the saved row must not pull it back.
    fireEvent.blur(field);
    expect(props.onRename).toHaveBeenCalledWith(list[1].id, "Tax notes two");
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Tax notes" }));
    await user.click(screen.getByRole("searchbox", { name: "Search chats" }));
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search chats" }));
  });

  it("gives the focus back after the list reload moves the renamed row to another group", async () => {
    const list = [chat("Garden budget", at(0)), chat("Old notes", at(40))];
    const user = userEvent.setup();
    const base = {
      activeId: null,
      busy: false,
      notice: null,
      onNew: vi.fn(),
      onOpen: vi.fn(),
      onDelete: vi.fn(),
      now: () => NOW,
    };
    let rerenderList: (next: ChatConversation[]) => void = () => {};
    const onRename = vi.fn(async (_id: number, title: string) => {
      // The page reloads the list after the save; the renamed chat now counts as today's activity.
      await new Promise((resolve) => setTimeout(resolve, 0));
      rerenderList([{ ...list[1], title, updatedAt: at(0, 11) }, list[0]]);
      return true;
    });
    const view = render(<ConversationList {...base} conversations={list} onRename={onRename} />);
    rerenderList = (next) =>
      view.rerender(<ConversationList {...base} conversations={next} onRename={onRename} />);
    await user.click(screen.getByRole("button", { name: "Actions for Old notes" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename" }));
    const field = screen.getByRole("textbox", { name: "Chat name" });
    await user.clear(field);
    await user.type(field, "Fresh notes{Enter}");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Fresh notes" })),
    );
  });

  it("says so when the rename fails and keeps the old title", async () => {
    const { user } = setup({
      onRename: vi.fn(async () => {
        throw new Error("read-only");
      }),
    });
    const field = await startRename(user, "Tax notes");
    await user.type(field, " more{Enter}");
    expect(await screen.findByText("Could not rename the chat.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Tax notes" })).toBeTruthy();
  });

  it("offers Delete in the menu and hands the id over", async () => {
    const { user, props, list } = setup();
    await user.click(screen.getByRole("button", { name: "Actions for Tax notes" }));
    const menu = screen.getByRole("menu");
    await user.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith(list[1].id);
  });

  it("disables chat buttons and actions while a turn runs", async () => {
    setup({ busy: true });
    expect((screen.getByRole("button", { name: "Tax notes" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "New chat" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
