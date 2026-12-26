// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BROKER_CATALOG, previewLetters } from "../../src/core";
import { codeText } from "../../src/modules/data-brokers/labels";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { BrokersPage } from "../../src/modules/data-brokers/BrokersPage";
import { CustomFieldsCard } from "../../src/modules/data-brokers/CustomFieldsCard";
import { FamilyPage } from "../../src/modules/data-brokers/FamilyPage";
import { LetterTemplateEditor } from "../../src/modules/data-brokers/LetterTemplateEditor";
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

describe("Letter template editor and custom fields", () => {
  // A version 2 book: the template columns and privacy_custom_fields exist.
  async function v2(): Promise<void> {
    t.close();
    t = openTestDb({ newBook: true, modules: ["data-brokers"] });
    const s = await t.repos.privacySettings.get();
    await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: 50 });
  }
  const preview = () => screen.findByTestId("letter-preview-body");

  it("refuses {nope} naming the field, saves a valid template and previews the filled letter", async () => {
    await v2();
    await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} />);
    const body = await screen.findByLabelText("Letter body template");
    await user.click(body);
    await user.paste("{request}\n{nope}");
    await user.click(screen.getByRole("button", { name: "Save template" }));
    await waitFor(() =>
      expect(
        screen.getAllByRole("alert").some((a) => /letter_body_template/.test(a.textContent ?? "")),
      ).toBe(true),
    );
    expect(document.body.textContent).not.toContain("nope}:");
    expect((await t.repos.privacySettings.get()).letter_body_template).toBeNull();

    await user.clear(body);
    await user.click(body);
    await user.paste("Dear {broker},\n\n{request}\n\nKind regards,\n{signer}");
    const subject = screen.getByLabelText("Letter subject template");
    await user.click(subject);
    await user.paste("Removal for {name}");
    await user.click(screen.getByRole("button", { name: "Save template" }));
    expect(await screen.findByText("Saved.")).toBeTruthy();
    const stored = await t.repos.privacySettings.get();
    expect(stored.letter_subject_template).toBe("Removal for {name}");
    expect(stored.letter_body_template).toContain("Dear {broker},");
    await waitFor(async () => expect((await preview()).textContent).toMatch(/^Dear .+,\n\n/));
    expect((await preview()).textContent).toContain("Kind regards,\nSam Testperson");
    expect(screen.getByTestId("letter-preview-subject").textContent).toMatch(
      /^Removal for Sam Testperson \[ref /,
    );

    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(async () =>
      expect((await t.repos.privacySettings.get()).letter_body_template).toBeNull(),
    );
  });

  it("switching the person changes the preview to that member's name and custom values", async () => {
    await v2();
    await t.repos.privacyMembers.create({ full_name: "Sam Testperson", consent: "self" });
    const robin = await t.repos.privacyMembers.create({
      full_name: "Robin Testperson",
      consent: "agreed",
    });
    await t.repos.privacyCustomFields.upsert({
      member_id: null,
      key: "case_no",
      label: "Case",
      value: "HOUSE-7",
    });
    await t.repos.privacyCustomFields.upsert({
      member_id: robin.id,
      key: "case_no",
      label: "Case",
      value: "ROBIN-9",
    });
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_body_template: "{request}\n\nCase {case_no}\n{signer}",
    });
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} />);
    await waitFor(async () => expect((await preview()).textContent).toContain("Case HOUSE-7"));
    expect(screen.getByRole("button", { name: "Insert custom field {case_no}" })).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Preview for person"), String(robin.id));
    await waitFor(async () => expect((await preview()).textContent).toContain("Case ROBIN-9"));
    expect((await preview()).textContent).toContain("Robin Testperson");
    expect((await preview()).textContent).not.toContain("HOUSE-7");
  });

  it("the Family page saves a member's custom field and it fills that member's letter", async () => {
    await v2();
    const sam = await t.repos.privacyMembers.create({
      full_name: "Sam Testperson",
      consent: "self",
    });
    const user = userEvent.setup();
    render(<FamilyPage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Edit Sam Testperson" }));
    expect(await screen.findByText(/beats a household field/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add a custom field" }));
    await user.type(screen.getByLabelText("Field 1 label"), "Case Number");
    expect((screen.getByLabelText("Field 1 key") as HTMLInputElement).value).toBe("case_number");
    await user.type(screen.getByLabelText("Field 1 value"), "J-42");
    await user.click(screen.getByRole("button", { name: "Save field 1" }));
    expect(await screen.findByText("Saved.")).toBeTruthy();
    const [field] = await t.repos.privacyCustomFields.list();
    expect(field).toMatchObject({ member_id: sam.id, key: "case_number", value: "J-42" });

    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_body_template: "{request}\n\nCase {case_number}\n{signer}",
    });
    const [p] = await previewLetters(t.repos, { memberId: sam.id });
    expect(p.status).toBe("letter");
    expect(p.body).toContain("Case J-42\n");

    await user.click(screen.getByRole("button", { name: "Delete field 1" }));
    await waitFor(async () => expect(await t.repos.privacyCustomFields.list()).toEqual([]));
  });

  it("shows a core error on a custom field row and saves nothing", async () => {
    await v2();
    const user = userEvent.setup();
    render(
      <CustomFieldsCard repos={t.repos} memberId={null} title="Household custom fields" hint="h" />,
    );
    await user.click(await screen.findByRole("button", { name: "Add a custom field" }));
    await user.type(screen.getByLabelText("Field 1 label"), "Name");
    await user.click(screen.getByRole("button", { name: "Save field 1" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/key: is already a built-in/);
    expect(await t.repos.privacyCustomFields.list()).toEqual([]);
  });
});
