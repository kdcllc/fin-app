/**
 * The data-broker module's Outlook sign-in, kept in the book (`privacy_outlook`, migration 0039):
 * one account for the whole book. The token is a secret; never log it or return it from an
 * agent tool.
 */
import type { Database } from "../../db";

export interface PrivacyOutlookConnection {
  connection_id: string;
  address: string;
  name: string | null;
  /** Alias of the account to send as (migration 0042); null sends as the account itself. */
  send_as: string | null;
  /** Latest refresh token copied from a computer that signed in or sent; null before the first copy. */
  refresh_token: string | null;
}

export interface PrivacyOutlookRepo {
  get(): Promise<PrivacyOutlookConnection | null>;
  /** Insert or replace the account; a new connection id clears the stored token. */
  upsert(c: Omit<PrivacyOutlookConnection, "refresh_token" | "send_as">): Promise<void>;
  /** Set the alias to send as; blank or null clears it. */
  setSendAs(sendAs: string | null): Promise<void>;
  remove(): Promise<void>;
  /** Store the token of a connection; does nothing when the account uses another connection. */
  setToken(connectionId: string, refreshToken: string): Promise<void>;
  tokenFor(connectionId: string): Promise<string | null>;
}

const COLUMNS = "connection_id, address, name, send_as, refresh_token";

export function createPrivacyOutlookRepo(db: Database): PrivacyOutlookRepo {
  return {
    async get() {
      const rows = await db.select<PrivacyOutlookConnection>(
        `SELECT ${COLUMNS} FROM privacy_outlook WHERE id = 1`,
      );
      return rows[0] ?? null;
    },

    async upsert(c) {
      await db.execute(
        `INSERT INTO privacy_outlook (id, connection_id, address, name)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           refresh_token = CASE WHEN connection_id = excluded.connection_id
                                THEN refresh_token ELSE NULL END,
           token_updated_at = CASE WHEN connection_id = excluded.connection_id
                                   THEN token_updated_at ELSE NULL END,
           send_as = CASE WHEN connection_id = excluded.connection_id THEN send_as ELSE NULL END,
           connection_id = excluded.connection_id,
           address = excluded.address,
           name = excluded.name,
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`,
        [c.connection_id, c.address, c.name],
      );
    },

    async setSendAs(sendAs) {
      const value = sendAs === null || sendAs.trim() === "" ? null : sendAs.trim();
      await db.execute("UPDATE privacy_outlook SET send_as = ? WHERE id = 1", [value]);
    },

    async remove() {
      await db.execute("DELETE FROM privacy_outlook WHERE id = 1");
    },

    async setToken(connectionId, refreshToken) {
      await db.execute(
        `UPDATE privacy_outlook
            SET refresh_token = ?, token_updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE connection_id = ? AND refresh_token IS NOT ?`,
        [refreshToken, connectionId, refreshToken],
      );
    },

    async tokenFor(connectionId) {
      const rows = await db.select<{ refresh_token: string | null }>(
        "SELECT refresh_token FROM privacy_outlook WHERE connection_id = ?",
        [connectionId],
      );
      return rows[0]?.refresh_token ?? null;
    },
  };
}
