import { describe, expect, it, vi } from "vitest";
import { ValidationError } from "../../src/core";
import { outlookErrorText } from "../../src/components";
import { OutlookError } from "../../src/outlook";
import { DATA_BROKERS_TOPICS } from "../../src/help/topics/data-brokers";
import {
  CATALOG_LOAD_ERROR_TEXT,
  errorText,
  refreshErrorText,
} from "../../src/modules/data-brokers/labels";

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

describe("DBR-15: plain sentences, details to the console only", () => {
  it("never shows a raw database or exception message", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const raw = "SQLITE_CONSTRAINT: UNIQUE failed privacy_members.full_name = Pat Example";
    expect(errorText(new Error(raw))).toBe("Something went wrong. Try again.");
    expect(errorText("boom")).toBe("Something went wrong. Try again.");
    expect(errorText(new OutlookError("rejected", raw))).toBe(
      "Outlook couldn't complete this. Try again.",
    );
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("Pat Example");
    expect(logged).not.toContain("SQLITE_CONSTRAINT");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps the sentence for a known code", () => {
    expect(errorText(new Error("already_checking"))).toMatch(/already running/);
  });
});

describe("help topic wording (DBR-16, DBS-20, DBS-22)", () => {
  const topic = DATA_BROKERS_TOPICS[0];
  const text = JSON.stringify(topic.body);

  it("names the real path to the Ask model", () => {
    expect(text).toContain("Settings → AI assistant → Ask model");
    expect(text).not.toContain("the Ask settings");
  });

  it("uses the import wizard's exact choice labels", () => {
    expect(text).toContain("Keep the one in the book");
    expect(text).toContain("Replace it with the imported one");
    expect(text).toContain("Add the imported one as another person");
    expect(text).not.toContain("**Keep**");
  });

  it("links both the Replies and Sightings pages", () => {
    expect(topic.pages?.map((p) => p.id)).toEqual([
      "data-brokers-replies",
      "data-brokers-sightings",
    ]);
  });
});

describe("refreshErrorText (CR-12)", () => {
  it("names the saved list only when neither the fetch nor the planner ran", () => {
    expect(refreshErrorText(new Error("boom"), false, false)).toBe(CATALOG_LOAD_ERROR_TEXT);
  });

  it("does not blame the saved list for a planner failure after a good fetch", () => {
    const text = refreshErrorText(new TypeError("x is not iterable"), false, true);
    expect(text).not.toBe(CATALOG_LOAD_ERROR_TEXT);
    expect(text).toMatch(/could not be used, so nothing was changed/);
    expect(text).not.toMatch(/iterable/);
  });

  it("keeps the fetch wording for a failed fetch", () => {
    expect(refreshErrorText({ code: "offline" }, true)).toMatch(/Could not reach the broker list/);
  });
});
