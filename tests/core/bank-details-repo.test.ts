import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  saveAccountWithBankDetails,
  type BankDetails,
  type NewLedgerAccount,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

describe("bank details repo", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  async function root(role: "root_asset" | "root_liability" | "root_income"): Promise<number> {
    return (await t.repos.ledger.getSystemAccount(role))!.id;
  }

  async function newAccount(
    name = "Checking",
    type: "ASSET" | "LIABILITY" | "INCOME" = "ASSET",
    subtype: string | null = "bank",
    extra = "",
  ): Promise<number> {
    const parent = await root(
      type === "ASSET" ? "root_asset" : type === "LIABILITY" ? "root_liability" : "root_income",
    );
    const r = await t.db.execute(
      `INSERT INTO accounts (name, type, subtype, parent_id${extra ? ", " + extra.split("=")[0] : ""})
       VALUES (?, ?, ?, ?${extra ? ", " + extra.split("=")[1] : ""})`,
      [name, type, subtype, parent],
    );
    return r.lastInsertId;
  }

  async function rowCount(): Promise<number> {
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM account_bank_details");
    return rows[0].n;
  }

  async function accountCount(): Promise<number> {
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM accounts");
    return rows[0].n;
  }

  describe("get and save", () => {
    it("returns null when there is no row", async () => {
      const id = await newAccount();
      expect(await t.repos.bankDetails.get(id)).toBeNull();
    });

    it("stores a row and reads it back with every column", async () => {
      const id = await newAccount();
      const saved = await t.repos.bankDetails.save(id, {
        bank_name: "Chase",
        routing_number: "021000021",
        account_number: "123456789",
        website: "chase.com",
      });
      expect(saved).toEqual({
        bank_name: "Chase",
        holder_name: null,
        routing_number: "021000021",
        wire_routing_number: null,
        swift_code: null,
        account_number: "123456789",
        phone: null,
        website: "https://chase.com",
        address: null,
        notes: null,
      });
      expect(await t.repos.bankDetails.get(id)).toEqual(saved);
    });

    it("keeps fields that are not in the patch and refreshes updated_at", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { bank_name: "Chase", phone: "555-1234" });
      await t.db.execute(
        "UPDATE account_bank_details SET updated_at = '2000-01-01 00:00:00' WHERE account_id = ?",
        [id],
      );
      const saved = await t.repos.bankDetails.save(id, { phone: "555-9999", notes: undefined });
      expect(saved).toMatchObject({ bank_name: "Chase", phone: "555-9999", notes: null });
      const rows = await t.db.select<{ updated_at: string }>(
        "SELECT updated_at FROM account_bank_details WHERE account_id = ?",
        [id],
      );
      expect(rows[0].updated_at).not.toBe("2000-01-01 00:00:00");
    });

    it("clears one field with null while keeping the others", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { bank_name: "Chase", phone: "555" });
      const saved = await t.repos.bankDetails.save(id, { phone: null });
      expect(saved).toMatchObject({ bank_name: "Chase", phone: null });
    });

    it("deletes the row and returns null when every column ends up null", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { bank_name: "Chase" });
      expect(await rowCount()).toBe(1);
      expect(await t.repos.bankDetails.save(id, { bank_name: null })).toBeNull();
      expect(await rowCount()).toBe(0);
      expect(await t.repos.bankDetails.get(id)).toBeNull();
    });

    it("does not create a row for an all-null patch", async () => {
      const id = await newAccount();
      expect(await t.repos.bankDetails.save(id, { bank_name: null })).toBeNull();
      expect(await t.repos.bankDetails.save(id, {})).toBeNull();
      expect(await rowCount()).toBe(0);
    });

    it("re-validates present values and never stores a bad one", async () => {
      const id = await newAccount();
      await expect(
        t.repos.bankDetails.save(id, { routing_number: "021000022" }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(t.repos.bankDetails.save(id, { swift_code: "XX" })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(
        t.repos.bankDetails.save(id, { website: "javascript:alert(1)" }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        t.repos.bankDetails.save(id, { notes: "n".repeat(2001) }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await rowCount()).toBe(0);
    });

    it("keeps account and routing numbers out of error messages", async () => {
      const id = await newAccount();
      for (const patch of [
        { routing_number: "021000022" },
        { account_number: "123-456_789" },
        { wire_routing_number: "999999999" },
      ] as Partial<BankDetails>[]) {
        const error = await t.repos.bankDetails.save(id, patch).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as Error).message).not.toMatch(/\d{4}/);
      }
      const missing = await t.repos.bankDetails.save(987654, { bank_name: "x" }).catch((e) => e);
      expect((missing as Error).message).not.toContain("987654");
    });

    it("throws ValidationError for an unknown account", async () => {
      await expect(t.repos.bankDetails.save(987654, { bank_name: "x" })).rejects.toBeInstanceOf(
        ValidationError,
      );
    });

    it("throws ValidationError for income accounts, system accounts and placeholders", async () => {
      const income = await newAccount("Salary", "INCOME", null);
      await expect(t.repos.bankDetails.save(income, { bank_name: "x" })).rejects.toBeInstanceOf(
        ValidationError,
      );
      const system = await root("root_asset");
      await expect(t.repos.bankDetails.save(system, { bank_name: "x" })).rejects.toBeInstanceOf(
        ValidationError,
      );
      const placeholder = await newAccount("Group", "ASSET", null, "placeholder=1");
      await expect(
        t.repos.bankDetails.save(placeholder, { bank_name: "x" }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await rowCount()).toBe(0);
    });

    it("refuses a non-placeholder asset account only because it is a system account (F4)", async () => {
      // Re-type the system "uncategorized" account so that the type and placeholder checks both
      // pass and the system-role check is the only thing left that can refuse it.
      await t.db.execute("UPDATE accounts SET type = 'ASSET' WHERE system_role = 'uncategorized'");
      const row = (
        await t.db.select<{ id: number; type: string; placeholder: number; system_role: string }>(
          "SELECT id, type, placeholder, system_role FROM accounts WHERE system_role = 'uncategorized'",
        )
      )[0];
      expect(row).toMatchObject({ type: "ASSET", placeholder: 0, system_role: "uncategorized" });
      const error = await t.repos.bankDetails.save(row.id, { bank_name: "x" }).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toBe(
        "Bank details can only be saved on a bank, card or loan account.",
      );
      expect(await rowCount()).toBe(0);
      // The same account without its system role is accepted: the role alone decided it.
      await t.db.execute("UPDATE accounts SET system_role = NULL WHERE id = ?", [row.id]);
      expect(await t.repos.bankDetails.save(row.id, { bank_name: "x" })).toMatchObject({
        bank_name: "x",
      });
    });

    it("accepts a liability account", async () => {
      const id = await newAccount("Visa", "LIABILITY", "credit_card");
      const saved = await t.repos.bankDetails.save(id, { account_number: "4111111111111111" });
      expect(saved?.account_number).toBe("4111111111111111");
    });

    it("keeps stored details when the account subtype changes", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { routing_number: "021000021", bank_name: "Chase" });
      await t.repos.ledger.updateAccount(id, { subtype: "cash" });
      expect(await t.repos.bankDetails.get(id)).toMatchObject({
        routing_number: "021000021",
        bank_name: "Chase",
      });
    });

    it("removes the row when the account is deleted", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { bank_name: "Chase" });
      await t.repos.ledger.deleteAccount(id);
      expect(await rowCount()).toBe(0);
    });
  });

  describe("statementNumbers", () => {
    async function addKey(accountId: number, key: string, updatedAt: string): Promise<void> {
      await t.db.execute(
        "INSERT INTO statement_accounts (statement_key, account_id, updated_at) VALUES (?, ?, ?)",
        [key, accountId, updatedAt],
      );
    }

    it("returns null when there are no statement keys", async () => {
      const id = await newAccount();
      expect(await t.repos.bankDetails.statementNumbers(id)).toBeNull();
    });

    it("skips a newer masked key and uses the newest usable one", async () => {
      const id = await newAccount();
      await addKey(id, "ofx:021000021:11112222", "2026-01-01 00:00:00");
      await addKey(id, "ofx:021000021:33334444", "2026-02-01 00:00:00");
      await addKey(id, "ofx::XXXX5555", "2026-03-01 00:00:00");
      await addKey(id, "csv:something", "2026-04-01 00:00:00");
      expect(await t.repos.bankDetails.statementNumbers(id)).toEqual({
        routing_number: "021000021",
        account_number: "33334444",
      });
    });

    it("breaks an updated_at tie with the highest id", async () => {
      const id = await newAccount();
      await addKey(id, "ofx::11112222", "2026-01-01 00:00:00");
      await addKey(id, "ofx::33334444", "2026-01-01 00:00:00");
      expect((await t.repos.bankDetails.statementNumbers(id))?.account_number).toBe("33334444");
    });

    it("ignores keys that belong to another account", async () => {
      const a = await newAccount("A");
      const b = await newAccount("B");
      await addKey(a, "ofx::11112222", "2026-01-01 00:00:00");
      expect(await t.repos.bankDetails.statementNumbers(b)).toBeNull();
    });
  });

  describe("saveAccountWithBankDetails", () => {
    async function newAccountInput(name: string): Promise<NewLedgerAccount> {
      return { name, type: "ASSET", subtype: "bank", parent_id: await root("root_asset") };
    }

    it("inserts the account and its details together and sets last4", async () => {
      const account = await saveAccountWithBankDetails(t.repos, {
        id: null,
        account: { ...(await newAccountInput("Checking")), last4: "0000" },
        details: { bank_name: "Chase", account_number: "1234 5678 9012" },
      });
      expect(account.last4).toBe("9012");
      expect((await t.repos.ledger.getAccount(account.id))?.last4).toBe("9012");
      expect(await t.repos.bankDetails.get(account.id)).toMatchObject({
        bank_name: "Chase",
        account_number: "123456789012",
      });
    });

    it("keeps the caller's last4 when the account number has no four-digit ending", async () => {
      const account = await saveAccountWithBankDetails(t.repos, {
        id: null,
        account: { ...(await newAccountInput("Checking")), last4: "4321" },
        details: { account_number: "ABCDEFGH" },
      });
      expect(account.last4).toBe("4321");
    });

    it("rolls the account insert back when the details fail", async () => {
      const before = await accountCount();
      await expect(
        saveAccountWithBankDetails(t.repos, {
          id: null,
          account: await newAccountInput("Doomed"),
          details: { routing_number: "021000022" },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await accountCount()).toBe(before);
      expect(await rowCount()).toBe(0);
    });

    it("stores nothing when the account update fails", async () => {
      const id = await newAccount();
      await expect(
        saveAccountWithBankDetails(t.repos, {
          id,
          account: { name: "   " },
          details: { bank_name: "Chase" },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await rowCount()).toBe(0);
    });

    it("updates the account and details, leaving other detail fields alone", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { bank_name: "Chase", phone: "555" });
      const account = await saveAccountWithBankDetails(t.repos, {
        id,
        account: { name: "Renamed" },
        details: { phone: "777" },
      });
      expect(account.name).toBe("Renamed");
      expect(await t.repos.bankDetails.get(id)).toMatchObject({
        bank_name: "Chase",
        phone: "777",
      });
    });

    it("sets last4 from the account number on update, overriding the caller's", async () => {
      const id = await newAccount();
      const account = await saveAccountWithBankDetails(t.repos, {
        id,
        account: { last4: "2222" },
        details: { account_number: "9999-8888" },
      });
      expect(account.last4).toBe("8888");
      expect((await t.repos.ledger.getAccount(id))?.last4).toBe("8888");
    });

    it("rolls an update back when the details fail", async () => {
      const id = await newAccount("Original");
      await t.db.execute("UPDATE accounts SET last4 = '1111' WHERE id = ?", [id]);
      await t.repos.bankDetails.save(id, { bank_name: "Chase" });
      await expect(
        saveAccountWithBankDetails(t.repos, {
          id,
          account: { name: "Changed" },
          details: { routing_number: "021000022", account_number: "5555" },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      const stored = await t.repos.ledger.getAccount(id);
      expect(stored?.name).toBe("Original");
      expect(stored?.last4).toBe("1111");
      expect(await t.repos.bankDetails.get(id)).toMatchObject({
        bank_name: "Chase",
        routing_number: null,
        account_number: null,
      });
    });

    it("leaves details untouched when details are absent or empty", async () => {
      const id = await newAccount();
      await t.repos.bankDetails.save(id, { bank_name: "Chase" });
      await saveAccountWithBankDetails(t.repos, { id, account: { name: "A" } });
      await saveAccountWithBankDetails(t.repos, { id, account: { name: "B" }, details: {} });
      expect(await t.repos.bankDetails.get(id)).toMatchObject({ bank_name: "Chase" });
    });

    it("throws the exact message for a missing account", async () => {
      await expect(
        saveAccountWithBankDetails(t.repos, { id: 987654, account: { name: "x" } }),
      ).rejects.toThrow("This account no longer exists.");
    });
  });
});
