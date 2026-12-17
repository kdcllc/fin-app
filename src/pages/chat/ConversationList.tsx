/** The chat list of the Ask page: search, groups by last activity, rename and delete in place. */
import { useEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import type { ChatConversation } from "../../core";
import { Button, Field, InlineAlert, OverflowMenu, TextInput } from "../../components";
import { filterConversations, groupConversations } from "./conversation-groups";

export const RENAME_FAILED = "Could not rename the chat.";

export interface ConversationListProps {
  conversations: readonly ChatConversation[];
  activeId: number | null;
  busy: boolean;
  /** Why the list could not be loaded. */
  notice: string | null;
  newChatRef?: Ref<HTMLButtonElement>;
  onNew: () => void;
  onOpen: (id: number) => void;
  /** Resolves true when the title was saved; false keeps the old title. */
  onRename: (id: number, title: string) => Promise<boolean>;
  onDelete: (id: number) => void;
  /** Reads the clock; tests pass a fixed one. */
  now?: () => Date;
}

function RenameField({
  title,
  onSave,
  onCancel,
}: {
  title: string;
  /** `byKey`: saved with Enter (focus goes back to the chat); false: left by clicking away. */
  onSave: (value: string, byKey: boolean) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(title);
  const doneRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  function finish(save: boolean, byKey: boolean): void {
    if (doneRef.current) return;
    doneRef.current = true;
    if (save) onSave(value, byKey);
    else onCancel();
  }
  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true, true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // the narrow list closes on Escape; this only ends the edit
      finish(false, true);
    }
  }
  return (
    <TextInput
      ref={inputRef}
      className="chat-rename"
      aria-label="Chat name"
      name="chat-name"
      autoComplete="off"
      spellCheck={false}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={() => finish(true, false)}
    />
  );
}

export function ConversationList({
  conversations,
  activeId,
  busy,
  notice,
  newChatRef,
  onNew,
  onOpen,
  onRename,
  onDelete,
  now = () => new Date(),
}: ConversationListProps) {
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The row whose chat button takes the focus once its rename field is gone.
  const refocusRef = useRef<number | null>(null);
  // True once the rename (and the list reload that follows) is over.
  const settledRef = useRef(true);
  const [settled, setSettled] = useState(0);

  // The row may move to another group after the reload, which drops its focus: give it back
  // when the focus was lost, never when the reader went somewhere else.
  useEffect(() => {
    const id = refocusRef.current;
    if (editingId !== null || id === null) return;
    const button = listRef.current?.querySelector<HTMLElement>(
      `[data-conversation-id="${id}"] .chat-conversation-open`,
    );
    const here = document.activeElement;
    if (button && (here === null || here === document.body)) button.focus();
    if (settledRef.current) refocusRef.current = null;
  }, [editingId, conversations, settled]);

  const shown = filterConversations(conversations, query);
  const groups = groupConversations(shown, now());

  async function save(c: ChatConversation, value: string, byKey: boolean): Promise<void> {
    const title = value.trim();
    refocusRef.current = byKey ? c.id : null;
    settledRef.current = title === "" || title === c.title;
    setEditingId(null);
    if (settledRef.current) return;
    setRenameError(null);
    const ok = await onRename(c.id, title).catch(() => false);
    if (!ok) setRenameError(RENAME_FAILED);
    settledRef.current = true;
    setSettled((n) => n + 1);
  }

  return (
    <div className="chat-list" ref={listRef}>
      <Button variant="primary" ref={newChatRef} onClick={onNew} disabled={busy}>
        New chat
      </Button>
      {conversations.length > 0 && (
        <Field label="Search chats">
          <TextInput
            type="search"
            name="search-chats"
            autoComplete="off"
            spellCheck={false}
            placeholder="Search by title…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </Field>
      )}
      {notice !== null && <InlineAlert tone="warning">{notice}</InlineAlert>}
      {renameError !== null && (
        <InlineAlert tone="error" onDismiss={() => setRenameError(null)}>
          {renameError}
        </InlineAlert>
      )}
      {conversations.length > 0 && shown.length === 0 && (
        <div className="chat-no-match" role="status">
          <p className="chat-muted">No chats match “{query.trim()}”.</p>
          <Button size="sm" onClick={() => setQuery("")}>
            Clear
          </Button>
        </div>
      )}
      {groups.map((g) => (
        <div key={g.key} className="chat-group">
          <h2 className="chat-group-title">{g.title}</h2>
          <ul className="chat-conversations">
            {g.items.map((c) => (
              <li
                key={c.id}
                data-conversation-id={c.id}
                className={c.id === activeId ? "chat-conversation active" : "chat-conversation"}
              >
                {editingId === c.id ? (
                  <RenameField
                    title={c.title}
                    onSave={(value, byKey) => void save(c, value, byKey)}
                    onCancel={() => {
                      refocusRef.current = c.id;
                      settledRef.current = true;
                      setEditingId(null);
                    }}
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      className="chat-conversation-open"
                      aria-current={c.id === activeId ? "true" : undefined}
                      title={c.title}
                      disabled={busy}
                      onClick={() => onOpen(c.id)}
                    >
                      {c.title}
                    </button>
                    <OverflowMenu
                      className="chat-conversation-menu"
                      label={`Actions for ${c.title}`}
                      items={[
                        {
                          label: "Rename",
                          disabled: busy,
                          onSelect: () => {
                            setRenameError(null);
                            setEditingId(c.id);
                          },
                        },
                        {
                          label: "Delete",
                          tone: "danger",
                          disabled: busy,
                          onSelect: () => onDelete(c.id),
                        },
                      ]}
                    />
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
