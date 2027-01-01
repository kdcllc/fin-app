/** Chat repository. All chat-history SQL lives here. */
import type { Database } from "../db";
import type {
  ChatConversation,
  ChatMessageRecord,
  ChatToolCallRecord,
  NewChatMessage,
  NewChatToolCall,
} from "../chat-types";

export interface ChatRepo {
  createConversation(title: string, model: string | null): Promise<ChatConversation>;
  listConversations(): Promise<ChatConversation[]>;
  renameConversation(id: number, title: string): Promise<boolean>;
  deleteConversation(id: number): Promise<boolean>;
  getMessages(conversationId: number): Promise<ChatMessageRecord[]>;
  appendMessage(m: NewChatMessage): Promise<ChatMessageRecord>;
  appendToolCall(c: NewChatToolCall): Promise<ChatToolCallRecord>;
  listToolCalls(messageId: number): Promise<ChatToolCallRecord[]>;
  /** One stored tool call by id (its action status and result included), or null. */
  getToolCallAction(id: number): Promise<ChatToolCallRecord | null>;
  /** Claim or cancel a pending action; false when the row is not 'pending'. */
  setToolCallAction(
    id: number,
    status: "confirmed" | "cancelled" | "failed",
    resultJson: string | null,
  ): Promise<boolean>;
  /** Record a claimed action's outcome once; false unless 'confirmed' with no result yet. */
  finalizeToolCallAction(
    id: number,
    status: "confirmed" | "failed",
    resultJson: string,
  ): Promise<boolean>;
}

interface ConversationRow {
  id: number;
  title: string;
  model: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  seq: number;
  role: "user" | "assistant";
  content: string;
  figure_check_ok: number | null;
  created_at: string;
}

interface ToolCallRow {
  id: number;
  message_id: number;
  seq: number;
  tool_name: string;
  args_json: string;
  result_json: string;
  ok: number;
  transaction_ids_json: string;
  created_at: string;
  action_status: ChatToolCallRecord["actionStatus"];
  action_result_json: string | null;
  action_updated_at: string | null;
}

const CONVERSATION_COLUMNS = "id, title, model, created_at, updated_at";
const MESSAGE_COLUMNS = "id, conversation_id, seq, role, content, figure_check_ok, created_at";
const TOOL_CALL_COLUMNS =
  "id, message_id, seq, tool_name, args_json, result_json, ok, transaction_ids_json, created_at, action_status, action_result_json, action_updated_at";

function toConversation(row: ConversationRow): ChatConversation {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: MessageRow): ChatMessageRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    figureCheckOk: row.figure_check_ok === null ? null : row.figure_check_ok === 1,
    createdAt: row.created_at,
  };
}

function toToolCall(row: ToolCallRow): ChatToolCallRecord {
  return {
    id: row.id,
    messageId: row.message_id,
    seq: row.seq,
    toolName: row.tool_name,
    argsJson: row.args_json,
    resultJson: row.result_json,
    ok: row.ok === 1,
    transactionIds: JSON.parse(row.transaction_ids_json) as number[],
    createdAt: row.created_at,
    actionStatus: row.action_status,
    actionResultJson: row.action_result_json,
    actionUpdatedAt: row.action_updated_at,
  };
}

function toJson(value: unknown): string {
  return JSON.stringify(value) ?? "null";
}

export function createChatRepo(db: Database): ChatRepo {
  async function getConversation(id: number): Promise<ChatConversation> {
    const rows = await db.select<ConversationRow>(
      `SELECT ${CONVERSATION_COLUMNS} FROM chat_conversations WHERE id = ?`,
      [id],
    );
    return toConversation(rows[0]);
  }

  return {
    async createConversation(title, model) {
      const result = await db.execute(
        "INSERT INTO chat_conversations (title, model) VALUES (?, ?)",
        [title, model],
      );
      return getConversation(result.lastInsertId);
    },

    async listConversations() {
      const rows = await db.select<ConversationRow>(
        `SELECT ${CONVERSATION_COLUMNS} FROM chat_conversations ORDER BY updated_at DESC, id DESC`,
      );
      return rows.map(toConversation);
    },

    /** Keeps `updated_at`: renaming is not new activity, so the chat stays in its date group. */
    async renameConversation(id, title) {
      const result = await db.execute("UPDATE chat_conversations SET title = ? WHERE id = ?", [
        title,
        id,
      ]);
      return result.rowsAffected > 0;
    },

    async deleteConversation(id) {
      const result = await db.execute("DELETE FROM chat_conversations WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },

    async getMessages(conversationId) {
      const rows = await db.select<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM chat_messages WHERE conversation_id = ? ORDER BY seq`,
        [conversationId],
      );
      return rows.map(toMessage);
    },

    async appendMessage(m) {
      const figure =
        m.figureCheckOk === undefined || m.figureCheckOk === null ? null : m.figureCheckOk ? 1 : 0;
      return db.transaction(async (tx) => {
        const result = await tx.execute(
          `INSERT INTO chat_messages (conversation_id, seq, role, content, figure_check_ok)
           VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM chat_messages WHERE conversation_id = ?), ?, ?, ?)`,
          [m.conversationId, m.conversationId, m.role, m.content, figure],
        );
        await tx.execute(
          "UPDATE chat_conversations SET updated_at = datetime('now') WHERE id = ?",
          [m.conversationId],
        );
        const rows = await tx.select<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM chat_messages WHERE id = ?`,
          [result.lastInsertId],
        );
        return toMessage(rows[0]);
      });
    },

    async appendToolCall(c) {
      return db.transaction(async (tx) => {
        const result = await tx.execute(
          `INSERT INTO chat_tool_calls (message_id, seq, tool_name, args_json, result_json, ok, transaction_ids_json, action_status)
           VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM chat_tool_calls WHERE message_id = ?), ?, ?, ?, ?, ?, ?)`,
          [
            c.messageId,
            c.messageId,
            c.toolName,
            toJson(c.args),
            toJson(c.result),
            c.ok ? 1 : 0,
            JSON.stringify(c.transactionIds),
            c.actionStatus ?? null,
          ],
        );
        const rows = await tx.select<ToolCallRow>(
          `SELECT ${TOOL_CALL_COLUMNS} FROM chat_tool_calls WHERE id = ?`,
          [result.lastInsertId],
        );
        return toToolCall(rows[0]);
      });
    },

    async listToolCalls(messageId) {
      const rows = await db.select<ToolCallRow>(
        `SELECT ${TOOL_CALL_COLUMNS} FROM chat_tool_calls WHERE message_id = ? ORDER BY seq`,
        [messageId],
      );
      return rows.map(toToolCall);
    },

    async getToolCallAction(id) {
      const rows = await db.select<ToolCallRow>(
        `SELECT ${TOOL_CALL_COLUMNS} FROM chat_tool_calls WHERE id = ?`,
        [id],
      );
      return rows.length === 0 ? null : toToolCall(rows[0]);
    },

    async setToolCallAction(id, status, resultJson) {
      const result = await db.execute(
        `UPDATE chat_tool_calls SET action_status = ?, action_result_json = ?, action_updated_at = ?
         WHERE id = ? AND action_status = 'pending'`,
        [status, resultJson, new Date().toISOString(), id],
      );
      return result.rowsAffected > 0;
    },

    async finalizeToolCallAction(id, status, resultJson) {
      const result = await db.execute(
        `UPDATE chat_tool_calls SET action_status = ?, action_result_json = ?, action_updated_at = ?
         WHERE id = ? AND action_status = 'confirmed' AND action_result_json IS NULL`,
        [status, resultJson, new Date().toISOString(), id],
      );
      return result.rowsAffected > 0;
    },
  };
}
