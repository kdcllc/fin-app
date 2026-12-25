import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core";
import { outlookErrorText } from "../../src/components";
import { OutlookError } from "../../src/outlook";
import { errorText } from "../../src/modules/data-brokers/labels";

describe("data brokers errorText with the letters core's sentences", () => {
  it("shows the no-consent sentence", () => {
    const s = "This person hasn't given consent, so no letter is sent for them.";
    expect(errorText(new ValidationError(s))).toBe(s);
  });

  it("shows the final-notice sentence", () => {
    const s = "A final notice needs a privacy law that applies to this person.";
    expect(errorText(new ValidationError(s))).toBe(s);
  });
});

describe("outlookErrorText", () => {
  it("outlookErrorText gives one neutral sentence for an unknown code, empty message or not", () => {
    const neutral = "Outlook couldn't complete this. Try again.";
    expect(outlookErrorText(new OutlookError("rejected", ""))).toBe(neutral);
    expect(outlookErrorText(new OutlookError("rejected", "Refused xyz"))).toBe(neutral);
  });
});
