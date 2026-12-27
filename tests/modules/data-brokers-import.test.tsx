// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  pick: vi.fn(),
  readExport: vi.fn(),
  apply: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: h.pick }));
vi.mock("../../src/modules/data-brokers/ipc", () => ({
  readExport: h.readExport,
  tavilyKeyStatus: vi.fn(async () => ({ stored: false })),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
}));
vi.mock("../../src/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core")>();
  h.apply.mockImplementation(real.applyImport);
  return { ...real, applyImport: h.apply };
});

import { FamilyPage } from "../../src/modules/data-brokers/FamilyPage";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented export under tests/fixtures/data-broker-export (CLAUDE.md rule 6).
const ROOT = resolve(__dirname, "../fixtures/data-broker-export");
const read = (p: string) => ({ path: p, text: readFileSync(resolve(ROOT, p), "utf8") });

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  h.pick.mockReset();
  h.pick.mockResolvedValue("/exports/sample");
  h.readExport.mockReset();
  h.readExport.mockResolvedValue({
    files: [
      read("testfam.yaml"),
      read("broken.yaml"),
      read("settings/testfam.yaml"),
      read("requests/testfam.json"),
    ],
    skipped: [{ path: "notes.bin", reason: "too large" }],
  });
  h.apply.mockClear();
});
afterEach(() => {
  cleanup();
  t.close();
});

const props = () => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params: null,
  onModuleChanged: vi.fn(),
});

async function seedAlex() {
  return t.repos.privacyMembers.create({
    full_name: "Alex Testperson",
    birth_year: 1980,
    phones: ["555-0100"],
    consent: "self",
  });
}

async function openReport(user: ReturnType<typeof userEvent.setup>) {
  render(<FamilyPage {...props()} />);
  await user.click(await screen.findByRole("button", { name: /Import from data-broker-removal/ }));
  await user.click(await screen.findByRole("button", { name: "Choose folder" }));
  return screen.findByText(/People to add/);
}

describe("Import wizard", () => {
  it("reads the picked folder and renders the full report with every reason", async () => {
    await seedAlex();
    const user = userEvent.setup();
    await openReport(user);
    expect(h.pick).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(h.readExport).toHaveBeenCalledWith("/exports/sample");
    const dialog = screen.getByRole("dialog");
    const text = dialog.textContent ?? "";
    expect(text).toMatch(/People to add \(1\)/);
    expect(text).toMatch(/Cy Testperson/);
    expect(text).toMatch(/Already in the book \(1\)/);
    expect(text).toMatch(/not imported: nickname/);
    expect(text).toMatch(/Not imported: people/);
    expect(text).toMatch(/Bea Testperson/);
    expect(text).toMatch(/Settings/);
    expect(text).toMatch(/Letters to add/);
    expect(text).toMatch(/Files and fields not imported/);
    expect(text).toMatch(/notes\.bin: too large/);
    expect(text).toMatch(/broken\.yaml/);
  });

  it("keeps Import disabled until every conflict has a choice and shows the fields a replace changes", async () => {
    const existing = await seedAlex();
    const user = userEvent.setup();
    await openReport(user);
    const importBtn = screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;
    expect(importBtn.disabled).toBe(true);
    expect(screen.queryByRole("list", { name: /Fields that will change/ })).toBeNull();

    await user.click(screen.getByLabelText("Replace it with the imported one"));
    const list = screen.getByRole("list", { name: /Fields that will change for Alex/ });
    expect(within(list).getByText(/Phone numbers: 555-0100 → none/)).toBeTruthy();
    expect(within(list).getByText(/Email addresses: none → alex@example\.test/)).toBeTruthy();
    expect(importBtn.disabled).toBe(false);

    await user.click(screen.getByLabelText("Keep the one in the book"));
    expect(screen.queryByRole("list", { name: /Fields that will change/ })).toBeNull();
    expect(importBtn.disabled).toBe(false);
    expect((await t.repos.privacyMembers.list()).map((m) => m.id)).toEqual([existing.id]);
  });

  it("D17: Import stays disabled when nothing would be imported", async () => {
    h.readExport.mockResolvedValue({ files: [], skipped: [] });
    const user = userEvent.setup();
    render(<FamilyPage {...props()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    await screen.findByText(/People to add \(0\)/);
    const importBtn = screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;
    expect(importBtn.disabled).toBe(true);
    // DBS-17: the reason is said, and the button points at it.
    const reason = screen.getByText(
      /There is nothing to import: no new people, letters or settings/,
    );
    expect(importBtn.getAttribute("aria-describedby")).toBe(reason.id);
  });

  it("D17: a conflict kept as it is, with nothing else to import, leaves Import disabled", async () => {
    await seedAlex();
    h.readExport.mockResolvedValue({
      files: [
        {
          path: "solo.yaml",
          text: [
            "id: solo",
            "members:",
            "  - id: alex-t",
            "    full_name: Alex Testperson",
            "    birth_year: 1980",
            "    consent: self",
            "",
          ].join("\n"),
        },
      ],
      skipped: [],
    });
    const user = userEvent.setup();
    render(<FamilyPage {...props()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    await screen.findByText(/Already in the book/);
    await user.click(screen.getByLabelText("Keep the one in the book"));
    const importBtn = screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;
    expect(screen.getByText(/People to add \(0\)/)).toBeTruthy();
    expect(importBtn.disabled).toBe(true);
    await user.click(screen.getByLabelText("Replace it with the imported one"));
    expect(importBtn.disabled).toBe(false);
  });

  it("D17: a replace shows the consent label, not the stored value", async () => {
    await t.repos.privacyMembers.create({
      full_name: "Alex Testperson",
      birth_year: 1980,
      consent: "agreed",
    });
    const user = userEvent.setup();
    await openReport(user);
    await user.click(screen.getByLabelText("Replace it with the imported one"));
    const list = screen.getByRole("list", { name: /Fields that will change for Alex/ });
    expect(within(list).getByText("Consent: Agreed — adult family member → Myself")).toBeTruthy();
    expect(within(list).queryByText(/agreed → self/)).toBeNull();
  });

  it("applies with the choices and shows the counts", async () => {
    await seedAlex();
    const user = userEvent.setup();
    await openReport(user);
    await user.click(screen.getByLabelText("Replace it with the imported one"));
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByText(/This will change your book/)).toBeTruthy();
    expect(h.apply).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm import" }));
    expect(await screen.findByText("Import finished.")).toBeTruthy();
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.apply.mock.calls[0]?.[2]).toEqual({ "alex-t": "replace" });
    expect(screen.getByText(/1 replaced, 0 kept/)).toBeTruthy();
    const names = (await t.repos.privacyMembers.list()).map((m) => m.full_name).sort();
    expect(names).toEqual(["Alex Testperson", "Cy Testperson"]);
  });

  it("says nothing was changed when applying fails", async () => {
    await seedAlex();
    h.apply.mockRejectedValueOnce(new Error("boom"));
    const user = userEvent.setup();
    await openReport(user);
    await user.click(screen.getByLabelText("Keep the one in the book"));
    await user.click(screen.getByRole("button", { name: "Import" }));
    await user.click(await screen.findByRole("button", { name: "Confirm import" }));
    expect(await screen.findByText(/Nothing was changed/)).toBeTruthy();
    expect(screen.queryByText(/boom/)).toBeNull();
    expect((await t.repos.privacyMembers.list()).map((m) => m.full_name)).toEqual([
      "Alex Testperson",
    ]);
  });

  it("explains an unreadable folder in import words, never the reader's message", async () => {
    h.readExport.mockRejectedValue({ code: "invalid_request", message: "raw reader text" });
    const user = userEvent.setup();
    render(<FamilyPage {...props()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    expect(await screen.findByText(/That folder can't be read/)).toBeTruthy();
    expect(screen.queryByText(/raw reader text/)).toBeNull();
    await waitFor(() => expect(h.apply).not.toHaveBeenCalled());
  });

  it("does nothing when the folder picker is dismissed", async () => {
    h.pick.mockResolvedValue(null);
    const user = userEvent.setup();
    render(<FamilyPage {...props()} />);
    await user.click(
      await screen.findByRole("button", { name: /Import from data-broker-removal/ }),
    );
    await user.click(await screen.findByRole("button", { name: "Choose folder" }));
    expect(h.readExport).not.toHaveBeenCalled();
  });
});
