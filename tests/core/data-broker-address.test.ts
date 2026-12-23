import { describe, expect, it } from "vitest";
import { parseAddressLine, stateCode } from "../../src/core";

const ok = (text: string) => {
  const r = parseAddressLine(text);
  if ("error" in r) throw new Error(r.error);
  return r.address;
};
const A = (street: string | null, city: string, state: string, postal_code: string | null) => ({
  street,
  city,
  state,
  postal_code,
});

describe("parseAddressLine", () => {
  it.each([
    ["42 Birch Lane, Oakmere, WA, 99999", A("42 Birch Lane", "Oakmere", "WA", "99999")],
    ["42 Birch Lane, Oakmere, WA 99999", A("42 Birch Lane", "Oakmere", "WA", "99999")],
    ["42 Birch Lane, Oakmere WA 99999", A("42 Birch Lane", "Oakmere", "WA", "99999")],
    ["42 Birch Lane Oakmere WA 99999", A("42 Birch Lane", "Oakmere", "WA", "99999")],
    [
      "42 Birch Lane Apt 2 Oakmere WA 99999-1234",
      A("42 Birch Lane Apt 2", "Oakmere", "WA", "99999-1234"),
    ],
    ["7 Elm St. #4 Port Kessel NY 10001", A("7 Elm St. #4", "Port Kessel", "NY", "10001")],
    [
      "42 Birch Lane, Apt 2, Oakmere, wa 99999, USA",
      A("42 Birch Lane, Apt 2", "Oakmere", "WA", "99999"),
    ],
    ["Oakmere, Washington", A(null, "Oakmere", "WA", null)],
    ["Oakmere WA", A(null, "Oakmere", "WA", null)],
    ["Kessel Falls, West Virginia 25001", A(null, "Kessel Falls", "WV", "25001")],
    ["Ridgeport New York 10001 USA", A(null, "Ridgeport", "NY", "10001")],
    ["9 Quarry Rd, Washington, DC 20001", A("9 Quarry Rd", "Washington", "DC", "20001")],
  ])("%s", (text, address) => {
    expect(ok(text)).toEqual(address);
  });

  it("names the line and what was typed when no state ends it", () => {
    expect(parseAddressLine("42 Birch Lane, Oakmere, Narnia 99999", 2)).toEqual({
      error:
        "Line 2: no US state found at the end of “Narnia 99999”. End the line with the state's two-letter code, for example 42 Birch Lane, Oakmere, WA 99999.",
    });
  });

  it("asks for a comma when street and city cannot be told apart", () => {
    const r = parseAddressLine("42 Birch Oakmere WA");
    expect("error" in r && r.error).toContain("Put a comma between them");
  });

  it("needs a city", () => {
    const r = parseAddressLine("WA 99999");
    expect("error" in r && r.error).toContain("city is missing");
  });

  it("stateCode takes codes in any case and full names, and rejects others", () => {
    expect(stateCode("wa")).toBe("WA");
    expect(stateCode("New  Hampshire")).toBe("NH");
    expect(stateCode("Washington D.C.")).toBe("DC");
    expect(stateCode("ZZ")).toBeNull();
    expect(stateCode("Ontario")).toBeNull();
  });
});
