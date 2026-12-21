// Card lines carry a new reference on every charge ("<merchant>*<ref> <city> <state>"): the
// payee is named and matched on the merchant part only, so repeated charges do not make a
// new payee each time. All names below are invented.
import { describe, expect, it } from "vitest";
import {
  duplicatePayeeGroups,
  matchPayee,
  payeeDuplicateKey,
  statementPayeeName,
} from "../../src/core";

describe("statementPayeeName", () => {
  it("keeps the merchant before the reference star", () => {
    expect(statementPayeeName("Northwind.com*7Q2XK91 Bellevue WA")).toBe("Northwind.com");
    expect(statementPayeeName("NORTHWIND MKTP*AB12CD34")).toBe("NORTHWIND MKTP");
  });

  it("keeps the merchant after a processor tag", () => {
    expect(statementPayeeName("SQ *Blue Heron Cafe")).toBe("Blue Heron Cafe");
    expect(statementPayeeName("TST* Harbor Grill")).toBe("Harbor Grill");
    expect(statementPayeeName("PAYPAL *LANTERNWORKS*R5T6Y7")).toBe("LANTERNWORKS");
  });

  it("leaves text without a star alone, apart from spacing and a card tail", () => {
    expect(statementPayeeName("  Riverbend   Water  ")).toBe("Riverbend Water");
    expect(statementPayeeName("Payment to Riverbend Water paid with Visa card")).toBe(
      "Payment to Riverbend Water",
    );
    expect(statementPayeeName("Loan 3333")).toBe("Loan 3333");
  });

  it("falls back to the whole text when the star leaves nothing", () => {
    expect(statementPayeeName("SQ *")).toBe("SQ *");
  });
});

describe("matching a card line to a one-word payee", () => {
  const payees = [
    { id: 1, name: "Northwind" },
    { id: 2, name: "Blue Heron Cafe" },
  ];

  it("matches the existing payee whatever the reference and place", () => {
    for (const text of [
      "NORTHWIND.COM*7Q2XK91 BELLEVUE WA",
      "Northwind.com*K3L9M2P8 Seattle WA",
      "NORTHWIND*7Q2XK91 BELLEVUE WA", // the help example
    ]) {
      const m = matchPayee(text, payees, new Map());
      expect(m.payee_id, text).toBe(1);
      expect(m.kind).toBe("strong");
    }
  });

  it("still does not match a different merchant that only contains the word", () => {
    const m = matchPayee("NORTHWIND HARBOR TOURS*7Q2XK91 BELLEVUE WA", payees, new Map());
    expect(m.payee_id).toBeNull();
  });

  it("matches the merchant after a processor tag", () => {
    expect(matchPayee("SQ *BLUE HERON CAFE*55A1 PORTLAND OR", payees, new Map()).payee_id).toBe(2);
  });
});

describe("possible duplicates group names that differ by reference or suffix", () => {
  it("shares one key for the payee, its .com spelling and its card lines", () => {
    const key = payeeDuplicateKey("Northwind");
    expect(payeeDuplicateKey("Northwind.com")).toBe(key);
    expect(payeeDuplicateKey("NORTHWIND.COM*7Q2XK91 BELLEVUE WA")).toBe(key);
    expect(payeeDuplicateKey("Northwind.com*K3L9M2P8 Seattle WA")).toBe(key);
    expect(payeeDuplicateKey("Northwind Harbor Tours")).not.toBe(key);
  });

  it("lists the copies together and leaves archived payees out", () => {
    const groups = duplicatePayeeGroups([
      { id: 5, name: "NORTHWIND.COM*7Q2XK91 BELLEVUE WA", archived: false },
      { id: 2, name: "Northwind", archived: false },
      { id: 7, name: "Northwind.com*K3L9M2P8 Seattle WA", archived: false },
      { id: 9, name: "Northwind.com*Z9Z9Z9Z9 Tacoma WA", archived: true },
      { id: 3, name: "Blue Heron Cafe", archived: false },
    ]);
    expect(groups.map((g) => g.map((p) => p.id))).toEqual([[2, 5, 7]]);
  });
});
