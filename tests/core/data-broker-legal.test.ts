import { describe, expect, it } from "vitest";
import {
  STATES_WITH_DELETION_RIGHT,
  STATE_LAWS,
  legalBasis,
  stateLaw,
} from "../../src/core/privacy/data-broker-legal";
import { parsePersonProfile, type PersonProfile } from "../../src/core/privacy/data-broker-types";

function person(...states: string[]): PersonProfile {
  return parsePersonProfile({
    id: "p",
    full_name: "A B",
    consent: "self",
    addresses: states.map((s) => ({ city: "X", state: s })),
  });
}

describe("parsePersonProfile", () => {
  it("rejects the consent guardian", () => {
    expect(() =>
      parsePersonProfile({ id: "p", full_name: "A B", consent: "guardian", addresses: [] }),
    ).toThrow();
  });
});

describe("legalBasis", () => {
  it("makes North Carolina voluntary", () => {
    expect(legalBasis("NC", person("NC"))).toBe("voluntary");
  });
  it("gives a California resident the CCPA", () => {
    expect(legalBasis("CA", person("CA"))).toBe("ccpa");
  });
  it("never claims a residency the person lacks", () => {
    expect(legalBasis("CA", person("NC"))).toBe("voluntary");
  });
  it("uses the state privacy law for a state that has one", () => {
    expect(legalBasis("TX", person("TX"))).toBe("state_privacy_law");
  });
  it("is voluntary with no address on file", () => {
    expect(legalBasis("CA", person())).toBe("voluntary");
  });
});

describe("state law table", () => {
  it("keeps the deletion-right state set unchanged", () => {
    expect([...STATES_WITH_DELETION_RIGHT].sort()).toEqual(
      "CO CT DE IA IN KY MD MN MT NE NH NJ OR RI TN TX UT VA".split(" ").sort(),
    );
  });

  it("cites no law for a no-law state or a non-resident", () => {
    expect(stateLaw("NC", person("NC"))).toBeNull();
    expect(stateLaw("CA", person("NC"))).toBeNull();
  });

  it("finds a law for every listed state", () => {
    expect(STATE_LAWS.size).toBe(19);
    for (const st of STATE_LAWS.keys()) {
      const l = stateLaw(st, person(st));
      expect(l?.state).toBe(st);
      expect(l?.regulator).toBeTruthy();
      expect(l?.response_days).toBe(st === "IA" ? 90 : 45);
    }
    expect(stateLaw("IA", person("IA"))?.name).toContain("715D");
  });

  it("pins every row of the law table", () => {
    const rows = Object.fromEntries(
      [...STATE_LAWS].map(([s, l]) => [s, [l.name, l.regulator, l.response_days]]),
    );
    expect(rows).toEqual({
      CA: ["the California Consumer Privacy Act", "the California Privacy Protection Agency", 45],
      CO: ["the Colorado Privacy Act", "the Colorado Attorney General", 45],
      CT: ["the Connecticut Data Privacy Act", "the Connecticut Attorney General", 45],
      DE: ["the Delaware Personal Data Privacy Act", "the Delaware Department of Justice", 45],
      IA: [
        "Iowa's consumer data protection law (Iowa Code chapter 715D)",
        "the Iowa Attorney General",
        90,
      ],
      IN: ["the Indiana Consumer Data Protection Act", "the Indiana Attorney General", 45],
      KY: ["the Kentucky Consumer Data Protection Act", "the Kentucky Attorney General", 45],
      MD: [
        "the Maryland Online Data Privacy Act",
        "the Maryland Attorney General's Consumer Protection Division",
        45,
      ],
      MN: ["the Minnesota Consumer Data Privacy Act", "the Minnesota Attorney General", 45],
      MT: [
        "the Montana Consumer Data Privacy Act",
        "the Montana Office of Consumer Protection",
        45,
      ],
      NE: ["the Nebraska Data Privacy Act", "the Nebraska Attorney General", 45],
      NH: ["the New Hampshire Data Privacy Act", "the New Hampshire Attorney General", 45],
      NJ: ["the New Jersey Data Privacy Act", "the New Jersey Division of Consumer Affairs", 45],
      OR: ["the Oregon Consumer Privacy Act", "the Oregon Department of Justice", 45],
      RI: [
        "the Rhode Island Data Transparency and Privacy Protection Act",
        "the Rhode Island Attorney General",
        45,
      ],
      TN: ["the Tennessee Information Protection Act", "the Tennessee Attorney General", 45],
      TX: ["the Texas Data Privacy and Security Act", "the Texas Attorney General", 45],
      UT: ["the Utah Consumer Privacy Act", "the Utah Division of Consumer Protection", 45],
      VA: [
        "the Virginia Consumer Data Protection Act",
        "the Office of the Attorney General of Virginia",
        45,
      ],
    });
  });
});
