import { describe, expect, it } from "vitest";
import {
  BROKER_CATALOG,
  brokersOff,
  defaultOffIds,
  enabledBrokers,
  hostAllowed,
  validateCatalog,
} from "../../src/core/privacy/data-broker-catalog";
import { parseBroker } from "../../src/core/privacy/data-broker-types";

const A = { id: "a", name: "A", domain: "a.test", kind: "people_search" };
const B = { id: "b", name: "B", domain: "b.test", kind: "people_search" };

const under = (host: string, domain: string): boolean =>
  host === domain || host.endsWith("." + domain);

describe("broker validation", () => {
  it("derives the tier from the kind and keeps defaults", () => {
    const b = parseBroker(A);
    expect(b.tier).toBe("people_search");
    expect(b.default_off).toBe(false);
    expect(b.mail_domain).toBeNull();
    expect(parseBroker({ ...A, kind: "registered_broker" }).tier).toBe("other");
    expect(parseBroker({ ...A, kind: "registered_broker", tier: "largest" }).tier).toBe("largest");
  });

  it.each(["Mail.Test", "mail", "a b.test", "https://x.test", "", "m.test\n"])(
    "refuses the mail_domain %j without echoing it",
    (bad) => {
      expect(() => parseBroker({ ...A, mail_domain: bad })).toThrow(/mail_domain/);
      try {
        parseBroker({ ...A, mail_domain: bad });
      } catch (e) {
        if (bad.length > 4) expect((e as Error).message).not.toContain(bad);
      }
    },
  );

  it("accepts a lowercase host as mail_domain", () => {
    expect(parseBroker({ ...A, mail_domain: "mail.example.test" }).mail_domain).toBe(
      "mail.example.test",
    );
  });

  it("checks aliases: hosts, not the domain, no repeats", () => {
    expect(() => parseBroker({ ...A, aliases: ["Bad.Test"] })).toThrow(/aliases/);
    expect(() => parseBroker({ ...A, aliases: ["a.test"] })).toThrow(/repeat the domain/);
    expect(() => parseBroker({ ...A, aliases: ["x.test", "x.test"] })).toThrow(/not repeat/);
    expect(parseBroker({ ...A, aliases: ["x.test"] }).aliases).toEqual(["x.test"]);
  });

  it("refuses unknown fields and bad ids", () => {
    expect(() => parseBroker({ ...A, extra: 1 })).toThrow(/unknown field/);
    expect(() => parseBroker({ ...A, id: "Bad Id" })).toThrow(/broker.id/);
  });
});

describe("validateCatalog", () => {
  it("checks unique ids, domains, aliases and mailboxes", () => {
    expect(validateCatalog({ brokers: [A, B] })).toHaveLength(2);
    expect(() => validateCatalog({ brokers: [A, { ...B, id: "a" }] })).toThrow(/ids/);
    expect(() => validateCatalog({ brokers: [A, { ...B, domain: "a.test" }] })).toThrow(/domains/);
    expect(() =>
      validateCatalog({
        brokers: [
          { ...A, privacy_email: "privacy@x.test" },
          { ...B, privacy_email: "Privacy@x.test" },
        ],
      }),
    ).toThrow(/mailboxes/);
  });

  it("refuses an alias that repeats another broker's domain or alias", () => {
    expect(() => validateCatalog({ brokers: [A, { ...B, aliases: ["a.test"] }] })).toThrow(
      /must be unique/,
    );
    expect(() =>
      validateCatalog({
        brokers: [
          { ...A, aliases: ["x.test"] },
          { ...B, aliases: ["x.test"] },
        ],
      }),
    ).toThrow(/must be unique/);
    const ok = validateCatalog({ brokers: [{ ...A, aliases: ["x.test"] }, B] });
    expect(ok[0].aliases).toEqual(["x.test"]);
  });
});

describe("the bundled catalog", () => {
  const SEED_IDS = [
    "spokeo",
    "whitepages",
    "radaris",
    "intelius",
    "beenverified",
    "truepeoplesearch",
    "fastpeoplesearch",
    "infotracer",
    "mylife",
    "acxiom",
    "lexisnexis",
  ];

  it("holds the seeds first, then the imported brokers", () => {
    expect(BROKER_CATALOG.length).toBeGreaterThanOrEqual(400);
    expect(
      BROKER_CATALOG.slice(0, 11)
        .map((b) => b.id)
        .sort(),
    ).toEqual([...SEED_IDS].sort());
    const seeds = new Map(BROKER_CATALOG.slice(0, 11).map((b) => [b.id, b]));
    for (const [id, b] of seeds) {
      if (id !== "radaris") expect(b.privacy_email, id).toBeTruthy();
    }
    expect(seeds.get("radaris")?.privacy_email).toBeNull();
    expect(seeds.get("radaris")?.opt_out_url).toBeNull();
    expect(seeds.get("lexisnexis")?.tier).toBe("largest");
    expect(seeds.get("acxiom")?.tier).toBe("largest");
  });

  it("gives every imported broker a channel and turns the uncurated ones off", () => {
    const imported = BROKER_CATALOG.slice(11);
    expect(imported.filter((b) => b.privacy_email).length).toBeGreaterThanOrEqual(300);
    for (const b of imported) {
      expect(b.privacy_email !== null || (b.opt_out_url ?? "").startsWith("https://"), b.id).toBe(
        true,
      );
      expect(b.default_off, b.id).toBe(b.tier === "other");
    }
    expect(imported.filter((b) => b.tier === "other").length).toBeGreaterThan(300);
  });

  it("keeps a page on the broker's own domain, https", () => {
    for (const b of BROKER_CATALOG) {
      if (!b.opt_out_url) continue;
      const host = b.opt_out_url.split("/")[2].replace(/^www\./, "");
      expect(b.opt_out_url.startsWith("https://") && under(host, b.domain), b.id).toBe(true);
    }
  });

  it("gives Intelius its sister sites, none of them a broker's own domain", () => {
    const intelius = BROKER_CATALOG.find((b) => b.id === "intelius");
    const aliases = [
      "ussearch.com",
      "zabasearch.com",
      "addresses.com",
      "peoplelookup.com",
      "publicrecords.com",
    ];
    expect(intelius?.aliases).toEqual(aliases);
    const domains = new Set(BROKER_CATALOG.map((b) => b.domain));
    expect(aliases.some((a) => domains.has(a))).toBe(false);
  });
});

describe("enabled by default", () => {
  const rows = validateCatalog({
    brokers: [
      A,
      { ...B, kind: "registered_broker", default_off: true },
      { id: "c", name: "C", domain: "c.test", kind: "registered_broker", default_off: true },
    ],
  });

  it("starts with the default-off brokers off", () => {
    expect([...defaultOffIds(rows)].sort()).toEqual(["b", "c"]);
    expect(enabledBrokers(rows, [], []).map((b) => b.id)).toEqual(["a"]);
  });

  it("opts in to a default-off broker and honours the disabled list", () => {
    expect(enabledBrokers(rows, [], ["b"]).map((b) => b.id)).toEqual(["a", "b"]);
    expect([...brokersOff(rows, ["a"], ["b"])].sort()).toEqual(["a", "c"]);
  });

  it("puts every bundled uncurated broker off until the owner opts in", () => {
    const on = enabledBrokers(BROKER_CATALOG, [], []);
    expect(on.every((b) => !b.default_off)).toBe(true);
    expect(on.length).toBeLessThan(BROKER_CATALOG.length);
    expect(on.some((b) => b.tier === "people_search")).toBe(true);
  });
});

describe("hostAllowed", () => {
  it("allows https on the domain and its subdomains", () => {
    expect(hostAllowed("https://spokeo.com/x", "spokeo.com")).toBe(true);
    expect(hostAllowed("https://www.Spokeo.com/x", "spokeo.com")).toBe(true);
    expect(hostAllowed("https://spokeo.com./x", "spokeo.com")).toBe(true);
  });

  it.each([
    "http://spokeo.com/x",
    "https://evilspokeo.com/x",
    "https://spokeo.com.evil.test/x",
    "https://user:pw@spokeo.com/x",
    "https://spokeo.com\\@evil.test/x",
    "https://spokeo.com/a b",
    "https://spokeo.com:bad/x",
    "https://spo%6beo.com/x",
    "not a url",
    "",
  ])("refuses %j", (url) => {
    expect(hostAllowed(url, "spokeo.com")).toBe(false);
  });

  it("refuses an empty domain", () => {
    expect(hostAllowed("https://spokeo.com/x", "")).toBe(false);
  });
});
