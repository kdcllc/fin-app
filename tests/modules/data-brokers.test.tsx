// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BROKER_CATALOG } from "../../src/core";
import { codeText } from "../../src/modules/data-brokers/labels";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { BrokersPage } from "../../src/modules/data-brokers/BrokersPage";
import { FamilyPage } from "../../src/modules/data-brokers/FamilyPage";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { DataBrokersSettingsCard } from "../../src/modules/data-brokers/SettingsCard";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people, .test domains and 555-01xx phones only (CLAUDE.md rule 6).

vi.mock("../../src/modules/data-brokers/ipc", () => ({
  tavilyKeyStatus: async () => ({ stored: false }),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
  readExport: vi.fn(),
}));

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

const onModuleChanged = vi.fn();
const pageProps = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged,
});

describe("Family page", () => {
  it("adds, edits and archives a member, and shows consent none as skipped", async () => {
    onModuleChanged.mockReset();
    const user = userEvent.setup();
    render(<FamilyPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Add a person" }));
    await user.type(screen.getByLabelText(/Full name/), "Alex Testperson");
    await user.type(screen.getByLabelText("Phone numbers"), "555-0101");
    await user.selectOptions(screen.getByLabelText(/Consent/), "none");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Skipped — no consent")).toBeTruthy();
    expect(onModuleChanged).toHaveBeenCalledTimes(1);
    expect(await dataBrokersModule.install?.hasData(t.repos)).toBe(true);

    await user.click(screen.getByRole("button", { name: "Edit Alex Testperson" }));
    const name = screen.getByLabelText(/Full name/);
    await user.clear(name);
    await user.type(name, "Alex Renamed");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Alex Renamed")).toBeTruthy();
    expect((await t.repos.privacyMembers.list())[0]?.phones).toEqual(["555-0101"]);

    await user.click(screen.getByRole("button", { name: "Archive Alex Renamed" }));
    await waitFor(() => expect(screen.queryByText("Alex Renamed")).toBeNull());
    expect(onModuleChanged).toHaveBeenCalledTimes(2);
    expect(await dataBrokersModule.install?.hasData(t.repos)).toBe(false);
  });
});

describe("Family consent choices", () => {
  it("offers only Myself, Agreed and Skipped, and no guardian option", async () => {
    const user = userEvent.setup();
    render(<FamilyPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Add a person" }));
    const select = screen.getByLabelText(/Consent/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["self", "agreed", "none"]);
    expect([...select.options].map((o) => o.text)).toEqual([
      "Myself",
      "Agreed — adult family member",
      "Skipped — no consent",
    ]);
  });
});

describe("no_consent error text", () => {
  it("says a skipped person's letter is not sent", () => {
    expect(codeText("no_consent")).toBe("Not sent: this person is skipped, so no letter goes out.");
  });
});

describe("Family page errors", () => {
  it("shows a core error next to its field", async () => {
    const user = userEvent.setup();
    render(<FamilyPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Add a person" }));
    await user.type(screen.getByLabelText(/Full name/), "Alex Testperson");
    await user.type(screen.getByLabelText("Birth year"), "12");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const field = screen.getByLabelText("Birth year").closest(".ui-field") as HTMLElement;
    const alert = await within(field).findByRole("alert");
    expect(alert.textContent).not.toContain("member.birth_year");
    expect(alert.textContent?.length).toBeGreaterThan(0);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });
});

describe("Family page addresses", () => {
  it("saves an address typed without commas and names the line it cannot read", async () => {
    const user = userEvent.setup();
    const props = pageProps();
    render(<FamilyPage {...props} />);
    await user.click(await screen.findByRole("button", { name: "Add a person" }));
    await user.type(screen.getByLabelText(/Full name/), "Alex Testperson");
    const addresses = screen.getByLabelText("Addresses");
    await user.type(addresses, "42 Birch Lane Oakmere wa 99999{Enter}Ridgeport, Narnia");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const field = addresses.closest(".ui-field") as HTMLElement;
    const alert = await within(field).findByRole("alert");
    expect(alert.textContent).toContain("Line 2:");
    expect(alert.textContent).toContain("Narnia");

    await user.clear(addresses);
    await user.type(addresses, "42 Birch Lane Oakmere wa 99999");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () => {
      const [m] = await props.repos.privacyMembers.list();
      expect(m.addresses).toEqual([
        { street: "42 Birch Lane", city: "Oakmere", state: "WA", postal_code: "99999" },
      ]);
    });
  });
});

async function setUpMember() {
  await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR" });
}

describe("Brokers and Letters", () => {
  it("removes a broker's letters when it is turned off, and default-off ones with include-all off", async () => {
    await setUpMember();
    const mailbox = BROKER_CATALOG.filter((b) => b.privacy_email && !b.default_off);
    const target = mailbox[0];
    if (target === undefined) throw new Error("no mailbox broker in catalog");
    const user = userEvent.setup();
    const letters = render(<LettersPage {...pageProps()} />);
    expect(await screen.findByText(`Sam Testperson to ${target.name}`)).toBeTruthy();
    expect(screen.getAllByText(target.privacy_email as string).length).toBeGreaterThan(0);
    letters.unmount();

    const brokers = render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByLabelText(`${target.name} on`));
    await waitFor(async () =>
      expect((await t.repos.privacySettings.get()).disabled_brokers).toContain(target.id),
    );
    brokers.unmount();

    render(<LettersPage {...pageProps()} />);
    await screen.findByText(/letters left to send today/);
    expect(screen.queryByText(`Sam Testperson to ${target.name}`)).toBeNull();
  });

  it("turning include-all off removes default-off brokers from the preview", async () => {
    await setUpMember();
    const off = BROKER_CATALOG.find((b) => b.default_off && b.privacy_email);
    if (off === undefined) return;
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      daily_cap: 50,
    });
    const user = userEvent.setup();
    const letters = render(<LettersPage {...pageProps()} />);
    expect(await screen.findByText(`Sam Testperson to ${off.name}`)).toBeTruthy();
    letters.unmount();
    const brokers = render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByLabelText("Include every registered broker"));
    await waitFor(async () =>
      expect((await t.repos.privacySettings.get()).include_default_off).toBe(false),
    );
    brokers.unmount();
    render(<LettersPage {...pageProps()} />);
    await screen.findByText(/letters left to send today/);
    expect(screen.queryByText(`Sam Testperson to ${off.name}`)).toBeNull();
  });

  it("lets a default-off broker be turned off while include-all is on", async () => {
    await setUpMember();
    const off = BROKER_CATALOG.find((b) => b.default_off && b.privacy_email);
    if (off === undefined) throw new Error("no default-off mailbox broker in catalog");
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      daily_cap: 50,
      include_default_off: true,
    });
    const user = userEvent.setup();
    const letters = render(<LettersPage {...pageProps()} />);
    expect(await screen.findByText(`Sam Testperson to ${off.name}`)).toBeTruthy();
    letters.unmount();
    const brokers = render(<BrokersPage {...pageProps()} />);
    await user.click(await screen.findByLabelText(`${off.name} on`));
    await waitFor(async () =>
      expect((await t.repos.privacySettings.get()).disabled_brokers).toContain(off.id),
    );
    brokers.unmount();
    render(<LettersPage {...pageProps()} />);
    await screen.findByText(/letters left to send today/);
    expect(screen.queryByText(`Sam Testperson to ${off.name}`)).toBeNull();
  });

  it("asks for the residence state when it is missing", async () => {
    await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
    render(<LettersPage {...pageProps()} />);
    expect(await screen.findByText(/Set your state of residence/)).toBeTruthy();
  });
});

describe("Settings section", () => {
  it("refuses a cap of 0 and 51 and an intro outside the allowlist, showing core's message", async () => {
    const user = userEvent.setup();
    render(<DataBrokersSettingsCard repos={t.repos} onOpenPage={vi.fn()} />);
    const cap = await screen.findByLabelText("Letters per day");
    for (const bad of ["0", "51"]) {
      await user.clear(cap);
      await user.type(cap, bad);
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect((await screen.findAllByRole("alert"))[0]?.textContent).toMatch(/daily_cap: must be/);
    }
    await user.clear(cap);
    await user.type(cap, "5");
    await user.type(screen.getByLabelText("Letter intro"), "See http://x.test now");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((a) => /letter_intro:/.test(a.textContent ?? ""))).toBe(true);
    expect((await t.repos.privacySettings.get()).daily_cap).toBe(10);
    within(document.body);
  });
});
