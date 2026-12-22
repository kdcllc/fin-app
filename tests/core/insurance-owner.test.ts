import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

describe("insurance policy owner", () => {
  // Fails if a policy cannot be told apart as personal or business.
  it("defaults to personal and stores business when asked", async () => {
    const home = await t.repos.insurance.createPolicy({ insurer: "Fabrikam", label: "Home" });
    const shop = await t.repos.insurance.createPolicy({
      insurer: "Fabrikam",
      label: "General liability",
      owner: "business",
    });
    expect(home.owner).toBe("personal");
    expect(shop.owner).toBe("business");
    const changed = await t.repos.insurance.updatePolicy(home.id, { owner: "business" });
    expect(changed?.owner).toBe("business");
  });

  it("refuses an unknown owner", async () => {
    await expect(
      t.repos.insurance.createPolicy({
        insurer: "Fabrikam",
        label: "Boat",
        owner: "family" as never,
      }),
    ).rejects.toThrow(/Unknown policy owner/);
  });
});
