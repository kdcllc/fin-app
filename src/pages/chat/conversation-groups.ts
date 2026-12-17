/** Groups the chat list by last activity in the reader's local time. */
import type { ChatConversation } from "../../core";

export interface ConversationGroup {
  key: string;
  title: string;
  items: ChatConversation[];
}

const STORED_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;

/** Stored times are UTC `YYYY-MM-DD HH:MM:SS`; anything else gives null. */
export function parseStoredTime(value: string): Date | null {
  const m = STORED_TIME.exec(value);
  if (m === null) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Whole calendar days between two local dates (so 23:59 and 00:01 are one day apart). */
function daysBetween(now: Date, then: Date): number {
  const a = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const b = Date.UTC(then.getFullYear(), then.getMonth(), then.getDate());
  return Math.round((a - b) / 86_400_000);
}

function groupFor(
  now: Date,
  then: Date | null,
  locale: string | undefined,
): { key: string; title: string } {
  if (then === null) return { key: "earlier", title: "Earlier" };
  const days = daysBetween(now, then);
  if (days <= 0) return { key: "today", title: "Today" };
  if (days === 1) return { key: "yesterday", title: "Yesterday" };
  if (days <= 7) return { key: "week", title: "Previous 7 days" };
  if (days <= 30) return { key: "month", title: "Previous 30 days" };
  const title = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(then);
  return { key: `m-${then.getFullYear()}-${then.getMonth()}`, title };
}

/** Groups in the order their newest chat appears; empty groups do not exist. */
export function groupConversations(
  list: readonly ChatConversation[],
  now: Date = new Date(),
  locale?: string,
): ConversationGroup[] {
  const groups: ConversationGroup[] = [];
  for (const c of list) {
    const { key, title } = groupFor(now, parseStoredTime(c.updatedAt), locale);
    let group = groups.find((g) => g.key === key);
    if (group === undefined) {
      group = { key, title, items: [] };
      groups.push(group);
    }
    group.items.push(c);
  }
  return groups;
}

/** Chats whose title holds the words typed, ignoring case; a blank query keeps all. */
export function filterConversations(
  list: readonly ChatConversation[],
  query: string,
): ChatConversation[] {
  const q = query.trim().toLowerCase();
  return q === "" ? [...list] : list.filter((c) => c.title.toLowerCase().includes(q));
}
