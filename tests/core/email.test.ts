import { describe, expect, it } from "vitest";
import {
  DEFAULT_EMAIL_TEMPLATES,
  EMAIL_PLACEHOLDERS,
  ValidationError,
  buildMailto,
  fillTemplate,
  parseEmailList,
  resolveEmailTemplate,
  type Business,
} from "../../src/core";

describe("buildMailto", () => {
  it("encodes per RFC 6068 (pinned literal)", () => {
    expect(
      buildMailto({
        to: ["a@x.com", "b@y.org"],
        cc: ["c@z.com"],
        subject: "Invoice #1 & more",
        body: "Hi,\nTotal: 50% off+tax",
      }),
    ).toBe(
      "mailto:a@x.com,b@y.org?subject=Invoice%20%231%20%26%20more&body=Hi%2C%0D%0ATotal%3A%2050%25%20off%2Btax&cc=c@z.com",
    );
  });

  it("never uses + for spaces", () => {
    const url = buildMailto({ to: ["a@x.com"], subject: "a b c", body: "d e" });
    expect(url).toBe("mailto:a@x.com?subject=a%20b%20c&body=d%20e");
    expect(url).not.toContain("+");
  });

  it("normalizes CRLF and lone LF to %0D%0A", () => {
    expect(buildMailto({ to: [], subject: "s", body: "a\r\nb\nc" })).toBe(
      "mailto:?subject=s&body=a%0D%0Ab%0D%0Ac",
    );
  });

  it("allows an empty to list and encodes non-ASCII as UTF-8", () => {
    expect(buildMailto({ to: [], subject: "Café", body: "" })).toBe("mailto:?subject=Caf%C3%A9");
  });

  it("omits empty parts without a trailing ? or &", () => {
    expect(buildMailto({ to: ["a@x.com"], subject: "", body: "" })).toBe("mailto:a@x.com");
    expect(buildMailto({ to: ["a@x.com"], cc: [], subject: "s", body: "" })).toBe(
      "mailto:a@x.com?subject=s",
    );
  });

  it("rejects header-injection characters and empty entries", () => {
    const bad = [
      "a@x.com\nBcc: evil@x.com",
      "a@x.com\r",
      "Name <a@x.com>",
      "a@x.com>",
      "a@x,b@y",
      "",
    ];
    for (const address of bad) {
      expect(() => buildMailto({ to: [address], subject: "s", body: "b" })).toThrow(
        ValidationError,
      );
      expect(() => buildMailto({ to: [], cc: [address], subject: "s", body: "b" })).toThrow(
        ValidationError,
      );
    }
  });
});

describe("fillTemplate", () => {
  it("replaces all seven placeholders, including repeats", () => {
    const values = {
      customer: "Globex",
      number: "INV-1",
      total: "$10.00",
      balance: "$5.00",
      due_date: "2026-03-01",
      days_overdue: "3",
      business: "Acme",
    };
    expect(EMAIL_PLACEHOLDERS).toHaveLength(7);
    const template = EMAIL_PLACEHOLDERS.map((p) => `{${p}}`).join(" ") + " {number}";
    expect(fillTemplate(template, values)).toBe(
      "Globex INV-1 $10.00 $5.00 2026-03-01 3 Acme INV-1",
    );
  });

  it("leaves unknown and value-less placeholders verbatim", () => {
    expect(fillTemplate("{unknown} {number} {customer}", { customer: "Bob" })).toBe(
      "{unknown} {number} Bob",
    );
  });

  it("does not re-scan substituted values", () => {
    expect(fillTemplate("Hi {customer} re {number}", { customer: "{number}", number: "7" })).toBe(
      "Hi {number} re 7",
    );
  });
});

describe("resolveEmailTemplate", () => {
  const base = {
    invoice_email_subject: null,
    invoice_email_body: null,
    reminder_email_subject: null,
    reminder_email_body: null,
    estimate_email_subject: null,
    estimate_email_body: null,
  } as unknown as Business;

  it("falls back to defaults for NULL and blank, independently", () => {
    expect(resolveEmailTemplate(base, "invoice")).toEqual(DEFAULT_EMAIL_TEMPLATES.invoice);
    const mixed = { ...base, reminder_email_subject: "  ", reminder_email_body: "Custom body" };
    expect(resolveEmailTemplate(mixed, "reminder")).toEqual({
      subject: DEFAULT_EMAIL_TEMPLATES.reminder.subject,
      body: "Custom body",
    });
    const other = { ...base, estimate_email_subject: "Custom subj", estimate_email_body: "" };
    expect(resolveEmailTemplate(other, "estimate")).toEqual({
      subject: "Custom subj",
      body: DEFAULT_EMAIL_TEMPLATES.estimate.body,
    });
  });

  it("uses a custom template verbatim", () => {
    const custom = { ...base, invoice_email_subject: " S {number} ", invoice_email_body: "B\n" };
    expect(resolveEmailTemplate(custom, "invoice")).toEqual({
      subject: " S {number} ",
      body: "B\n",
    });
  });
});

describe("parseEmailList", () => {
  it("splits on , ; and newlines, trims and dedupes case-insensitively", () => {
    expect(parseEmailList("A@x.com; a@x.com, b@x.com")).toEqual(["A@x.com", "b@x.com"]);
    expect(parseEmailList("a@x.com\nb@y.org\r\n c@z.com ")).toEqual([
      "a@x.com",
      "b@y.org",
      "c@z.com",
    ]);
  });

  it("drops empty and invalid entries and handles null", () => {
    expect(parseEmailList(null)).toEqual([]);
    expect(parseEmailList("")).toEqual([]);
    expect(parseEmailList("nope; ; <a@x.com>; a@x.com")).toEqual(["a@x.com"]);
  });
});
