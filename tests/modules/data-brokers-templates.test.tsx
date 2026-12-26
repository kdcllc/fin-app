// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BookReadOnlyContext } from "../../src/book-access";
import { DataBrokersSettingsPage } from "../../src/modules/data-brokers/DataBrokersSettingsPage";
import { LetterTemplateEditor } from "../../src/modules/data-brokers/LetterTemplateEditor";
import { LettersPage } from "../../src/modules/data-brokers/LettersPage";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented people only (CLAUDE.md rule 6). Outlook and the network are mocked; a preview must
// never reach the mailer.

const mailer = vi.hoisted(() => ({ outlookSend: vi.fn(async () => undefined) }));
vi.mock("../../src/outlook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/outlook")>()),
  outlookSend: mailer.outlookSend,
}));
vi.mock("../../src/modules/data-brokers/ipc", () => ({
  tavilyKeyStatus: async () => ({ stored: false }),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
  readExport: vi.fn(),
}));

let t: TestDb;
beforeEach(() => {
  mailer.outlookSend.mockClear();
  t = openTestDb({ newBook: true, modules: ["data-brokers"] });
});
afterEach(() => {
  cleanup();
  t.close();
});

async function household(cap: number) {
  const s = await t.repos.privacySettings.get();
  await t.repos.privacySettings.save({ ...s, residence_state: "OR", daily_cap: cap });
  const mira = await t.repos.privacyMembers.create({
    full_name: "Mira Quillfeather",
    consent: "self",
  });
  const odo = await t.repos.privacyMembers.create({
    full_name: "Odo Quillfeather",
    consent: "agreed",
  });
  const pim = await t.repos.privacyMembers.create({
    full_name: "Pim Quillfeather",
    consent: "none",
  });
  return { mira, odo, pim };
}

const pageProps = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

describe("Letters page with a saved template and custom fields", () => {
  it("shows each consenting member's own value, a sample for the unqueued one, and sends nothing", async () => {
    const { mira, odo } = await household(1);
    await t.repos.privacyCustomFields.upsert({
      member_id: mira.id,
      key: "case_no",
      label: "Case",
      value: "MIRA-31",
    });
    await t.repos.privacyCustomFields.upsert({
      member_id: odo.id,
      key: "case_no",
      label: "Case",
      value: "ODO-77",
    });
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_body_template: "{request}\n\nCase ref {case_no}\n{signer}",
    });
    render(<LettersPage {...pageProps()} />);
    const miraSection = await screen.findByRole("region", {
      name: "Letters for Mira Quillfeather",
    });
    const odoSection = await screen.findByRole("region", { name: "Letters for Odo Quillfeather" });
    expect(screen.queryByRole("region", { name: "Letters for Pim Quillfeather" })).toBeNull();
    // cap 1: Mira's letter is the queued one; Odo's is a sample made from the same template
    const queued = within(miraSection).getAllByRole("heading", { name: /^Mira Quillfeather to / });
    expect(queued).toHaveLength(1);
    expect(within(miraSection).getByText(/Case ref MIRA-31/, { selector: "pre" })).toBeTruthy();
    expect(within(miraSection).queryByText(/ODO-77/)).toBeNull();
    expect(within(odoSection).getByText(/Preview only, not queued today/)).toBeTruthy();
    expect(within(odoSection).getByText(/Case ref ODO-77/, { selector: "pre" })).toBeTruthy();
    expect(within(odoSection).queryByText(/MIRA-31/)).toBeNull();
    // nothing sent, nothing recorded
    expect(mailer.outlookSend).not.toHaveBeenCalled();
    expect(await t.repos.privacyLetters.list()).toEqual([]);
  });
});

describe("Settings preview per member", () => {
  it("previews each person's own letter, labels the member without consent, and sends nothing", async () => {
    const { mira, odo, pim } = await household(50);
    await t.repos.privacyCustomFields.upsert({
      member_id: mira.id,
      key: "case_no",
      label: "Case",
      value: "MIRA-31",
    });
    await t.repos.privacyCustomFields.upsert({
      member_id: odo.id,
      key: "case_no",
      label: "Case",
      value: "ODO-77",
    });
    await t.repos.privacySettings.save({
      ...(await t.repos.privacySettings.get()),
      letter_subject_template: "Please remove {first_name}",
      letter_body_template: "{request}\n\nCase ref {case_no}\n{signer}",
    });
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} />);
    const body = () => screen.findByTestId("letter-preview-body");
    await waitFor(async () => expect((await body()).textContent).toContain("Case ref MIRA-31"));
    expect(screen.getByTestId("letter-preview-subject").textContent).toMatch(
      /^Please remove Mira \[ref [0-9a-f]{10}\]$/,
    );
    await user.selectOptions(screen.getByLabelText("Preview for person"), String(odo.id));
    await waitFor(async () => expect((await body()).textContent).toContain("Case ref ODO-77"));
    expect((await body()).textContent).toContain("Odo Quillfeather");
    expect((await body()).textContent).not.toContain("MIRA-31");
    expect(screen.getByTestId("letter-preview-subject").textContent).toMatch(
      /^Please remove Odo \[ref /,
    );
    expect(
      (screen.getByRole("option", { name: "Pim Quillfeather (no consent)" }) as HTMLOptionElement)
        .value,
    ).toBe(String(pim.id));
    await user.selectOptions(screen.getByLabelText("Preview for person"), String(pim.id));
    await waitFor(() => expect(screen.queryByTestId("letter-preview-body")).toBeNull());
    expect(screen.getByText(/No letter:/)).toBeTruthy();
    expect(mailer.outlookSend).not.toHaveBeenCalled();
    expect(await t.repos.privacyLetters.list()).toEqual([]);
  });
});

describe("LetterTemplateEditor chips", () => {
  it("inserts a chip at the cursor of the focused field and leaves the other field alone", async () => {
    await household(50);
    const user = userEvent.setup();
    render(<LetterTemplateEditor repos={t.repos} />);
    const body = (await screen.findByLabelText("Letter body template")) as HTMLTextAreaElement;
    const subject = screen.getByLabelText("Letter subject template") as HTMLInputElement;

    await user.click(body);
    await user.paste("AB");
    body.setSelectionRange(1, 1);
    await user.click(screen.getByRole("button", { name: "{broker}" }));
    expect(body.value).toBe("A{broker}B");
    expect(subject.value).toBe("");

    await user.click(subject);
    await user.paste("XY");
    subject.setSelectionRange(1, 1);
    await user.click(screen.getByRole("button", { name: "{first_name}" }));
    expect(subject.value).toBe("X{first_name}Y");
    expect(body.value).toBe("A{broker}B");
  });
});

describe("read-only book", () => {
  it("disables Save, Reset, the template inputs, chips and every custom field control", async () => {
    await household(50);
    await t.repos.privacyCustomFields.upsert({
      member_id: null,
      key: "case_no",
      label: "Case",
      value: "HOUSE-7",
    });
    const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;
    const controls = () => [
      screen.getByRole("button", { name: "Save template" }),
      screen.getByRole("button", { name: "Reset to default" }),
      screen.getByLabelText("Letter subject template"),
      screen.getByLabelText("Letter body template"),
      screen.getByRole("button", { name: "{broker}" }),
      screen.getByRole("button", { name: "Insert custom field {case_no}" }),
      screen.getByLabelText("Field 1 label"),
      screen.getByLabelText("Field 1 key"),
      screen.getByLabelText("Field 1 value"),
      screen.getByRole("button", { name: "Save field 1" }),
      screen.getByRole("button", { name: "Delete field 1" }),
      screen.getByRole("button", { name: "Add a custom field" }),
    ];

    const writable = render(<DataBrokersSettingsPage {...pageProps()} />);
    await screen.findByLabelText("Field 1 label");
    await screen.findByRole("button", { name: "Insert custom field {case_no}" });
    expect(controls().filter(isDisabled)).toHaveLength(0);
    writable.unmount();

    render(
      <BookReadOnlyContext.Provider value={true}>
        <DataBrokersSettingsPage {...pageProps()} />
      </BookReadOnlyContext.Provider>,
    );
    await screen.findByLabelText("Field 1 label");
    await screen.findByRole("button", { name: "Insert custom field {case_no}" });
    const all = controls();
    expect(all.filter((el) => !isDisabled(el))).toEqual([]);
  });
});
