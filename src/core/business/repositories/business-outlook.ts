/**
 * Outlook connections kept in the book, so every computer that opens it can send: the
 * application (client) ID, each business's signed-in account and its latest refresh token.
 * The token is a secret; never log it or return it from an agent tool.
 */
import type { Database } from "../../db";

export interface SharedOutlookConnection {
  business_id: number;
  connection_id: string;
  address: string;
  name: string | null;
  /** Alias of the account to send as (migration 0042); null sends as the account itself. */
  send_as: string | null;
  /** Latest refresh token copied from a computer that signed in or sent; null before the first copy. */
  refresh_token: string | null;
}

export interface BusinessOutlookRepo {
  getClientId(): Promise<string | null>;
  setClientId(clientId: string | null): Promise<void>;
  list(): Promise<SharedOutlookConnection[]>;
  get(businessId: number): Promise<SharedOutlookConnection | null>;
  /** Insert or replace the account of a business; a new connection id clears the stored token. */
  upsert(c: Omit<SharedOutlookConnection, "refresh_token" | "send_as">): Promise<void>;
  /** Set the alias to send as; blank or null clears it. */
  setSendAs(businessId: number, sendAs: string | null): Promise<void>;
  remove(businessId: number): Promise<void>;
  /** Store the token of a connection; does nothing when no business uses that connection. */
  setToken(connectionId: string, refreshToken: string): Promise<void>;
  tokenFor(connectionId: string): Promise<string | null>;
}

const COLUMNS = "business_id, connection_id, address, name, send_as, refresh_token";

export function createBusinessOutlookRepo(db: Database): BusinessOutlookRepo {
  return {
    async getClientId() {
      const rows = await db.select<{ client_id: string | null }>(
        "SELECT client_id FROM outlook_settings WHERE id = 1",
      );
      return rows[0]?.client_id ?? null;
    },

    async setClientId(clientId) {
      await db.execute(
        `INSERT INTO outlook_settings (id, client_id) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET client_id = excluded.client_id`,
        [clientId],
      );
    },

    list() {
      return db.select<SharedOutlookConnection>(
        `SELECT ${COLUMNS} FROM outlook_connections ORDER BY business_id`,
      );
    },

    async get(businessId) {
      const rows = await db.select<SharedOutlookConnection>(
        `SELECT ${COLUMNS} FROM outlook_connections WHERE business_id = ?`,
        [businessId],
      );
      return rows[0] ?? null;
    },

    async upsert(c) {
      await db.execute(
        `INSERT INTO outlook_connections (business_id, connection_id, address, name)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(business_id) DO UPDATE SET
           refresh_token = CASE WHEN connection_id = excluded.connection_id
                                THEN refresh_token ELSE NULL END,
           token_updated_at = CASE WHEN connection_id = excluded.connection_id
                                   THEN token_updated_at ELSE NULL END,
           send_as = CASE WHEN connection_id = excluded.connection_id THEN send_as ELSE NULL END,
           connection_id = excluded.connection_id,
           address = excluded.address,
           name = excluded.name,
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`,
        [c.business_id, c.connection_id, c.address, c.name],
      );
    },

    async setSendAs(businessId, sendAs) {
      const value = sendAs === null || sendAs.trim() === "" ? null : sendAs.trim();
      await db.execute("UPDATE outlook_connections SET send_as = ? WHERE business_id = ?", [
        value,
        businessId,
      ]);
    },

    async remove(businessId) {
      await db.execute("DELETE FROM outlook_connections WHERE business_id = ?", [businessId]);
    },

    async setToken(connectionId, refreshToken) {
      await db.execute(
        `UPDATE outlook_connections
            SET refresh_token = ?, token_updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
          WHERE connection_id = ? AND refresh_token IS NOT ?`,
        [refreshToken, connectionId, refreshToken],
      );
    },

    async tokenFor(connectionId) {
      const rows = await db.select<{ refresh_token: string | null }>(
        "SELECT refresh_token FROM outlook_connections WHERE connection_id = ?",
        [connectionId],
      );
      return rows[0]?.refresh_token ?? null;
    },
  };
}
