// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const m = vi.hoisted(() => ({
  checkPassphrase: vi.fn(),
  prepareSetup: vi.fn(),
  enableEncryption: vi.fn(),
}));

vi.mock("../src/book-security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/book-security")>()),
  ...m,
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "9.9.9" }));

import { SecuritySetupWizard } from "../src/pages/security/SecuritySetupWizard";

const PATH = "/tmp/fin-app-test/fin-app.db";
const KEY = "7K2M-Q9XD-4HTA-R8WC-3NBE-5YJV-6PZG";
const PREPARED = {
  setupId: "setup-1",
  bookId: "book-test-1",
  recoveryKey: KEY,
  confirmIndexes: [1, 4] as [number, number],
  createdUnix: 1_800_000_000,
};
const PASS = "maple-river-2049";

function button(name: string): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.checkPassphrase.mockImplementation(async (p: string) => ({
    acceptable: p.length >= 8,
    score: p.length >= 12 ? 4 : 1,
    feedback: p.length >= 8 ? null : "Add more words.",
  }));
  m.prepareSetup.mockResolvedValue(PREPARED);
  m.enableEncryption.mockResolvedValue({
    bookId: "book-test-1",
    plaintextKeptAt: "/tmp/fin-app-test/fin-app.db.plain-kept",
    deviceRemembered: true,
    convenienceStored: true,
  });
});
afterEach(cleanup);

async function toStep2(user: ReturnType<typeof userEvent.setup>, shared: boolean) {
  if (shared)
    await user.click(
      await screen.findByLabelText(/My other computer runs fin-app 9\.9\.9 or newer/),
    );
  await user.click(button("Next"));
}

async function typePassphrase(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/^Passphrase\s*\*?$/), PASS);
  await user.type(screen.getByLabelText(/^Confirm passphrase/), PASS);
}

describe("SecuritySetupWizard", () => {
  it("explains the protection and requires the other-computer box for a shared book", async () => {
    const user = userEvent.setup();
    render(<SecuritySetupWizard path={PATH} shared onClose={() => {}} />);
    expect(screen.getByText(/does not stop malware/)).toBeTruthy();
    expect(screen.getByText(/Old unencrypted backups and statement files stay/)).toBeTruthy();
    expect(button("Next").disabled).toBe(true);
    await user.click(await screen.findByLabelText(/fin-app 9\.9\.9 or newer/));
    expect(button("Next").disabled).toBe(false);
  });

  it("has no other-computer box for a local book", () => {
    render(<SecuritySetupWizard path={PATH} shared={false} onClose={() => {}} />);
    expect(screen.queryByLabelText(/My other computer/)).toBeNull();
    expect(button("Next").disabled).toBe(false);
  });

  it("gates Next on an acceptable, matching passphrase and focuses the first field", async () => {
    const user = userEvent.setup();
    render(<SecuritySetupWizard path={PATH} shared={false} onClose={() => {}} />);
    await toStep2(user, false);
    const first = screen.getByLabelText(/^Passphrase\s*\*?$/);
    await waitFor(() => expect(document.activeElement).toBe(first));
    expect(button("Next").disabled).toBe(true);
    await user.type(first, "short");
    await user.type(screen.getByLabelText(/^Confirm passphrase/), "short");
    await screen.findByText(/too weak to use/);
    expect(screen.getByText(/Add more words/)).toBeTruthy();
    expect(button("Next").disabled).toBe(true);
    await user.clear(first);
    await user.clear(screen.getByLabelText(/^Confirm passphrase/));
    await user.type(first, PASS);
    await user.type(screen.getByLabelText(/^Confirm passphrase/), `${PASS}x`);
    await screen.findByRole("meter", { name: "Passphrase strength" });
    expect(screen.getByText("The two passphrases do not match.")).toBeTruthy();
    expect(button("Next").disabled).toBe(true);
    await user.clear(screen.getByLabelText(/^Confirm passphrase/));
    await user.type(screen.getByLabelText(/^Confirm passphrase/), PASS);
    await waitFor(() => expect(button("Next").disabled).toBe(false));
  });

  it("runs the whole wizard and enables with the chosen options", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onEncrypted = vi.fn();
    render(<SecuritySetupWizard path={PATH} shared onClose={onClose} onEncrypted={onEncrypted} />);
    await toStep2(user, true);
    await typePassphrase(user);
    await waitFor(() => expect(button("Next").disabled).toBe(false));
    await user.click(button("Next"));

    // Step 3: the key in 7 groups; Next needs the saved box.
    await screen.findByTestId("recovery-key");
    expect(m.prepareSetup).toHaveBeenCalledWith(PATH, PASS);
    expect(screen.getByTestId("recovery-key").querySelectorAll("span")).toHaveLength(7);
    expect(screen.getByTestId("recovery-kit-sheet").textContent).toContain("fin-app Recovery Kit");
    expect(screen.getByTestId("recovery-kit-sheet").textContent).toContain("book-test-1");
    expect(button("Next").disabled).toBe(true);
    await user.click(screen.getByLabelText("I printed or saved my recovery kit"));
    await user.click(button("Next"));

    // Step 4: groups 2 and 5 are asked for; Encrypt needs both plus the acknowledgement.
    await screen.findByLabelText(/^Group 2 of your recovery key/);
    expect(screen.getByLabelText(/^Group 5 of your recovery key/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Group 1 of/)).toBeNull();
    expect((screen.getByLabelText("Remember on this computer") as HTMLInputElement).checked).toBe(
      true,
    );
    expect(
      (screen.getByLabelText("Keep a recovery copy on each of my computers") as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(screen.getByText(/weaker if a laptop without disk encryption is stolen/)).toBeTruthy();
    expect(button("Encrypt this book").disabled).toBe(true);
    await user.type(screen.getByLabelText(/^Group 2 of/), "q9xd");
    await user.type(screen.getByLabelText(/^Group 5 of/), "3 nbe");
    expect(button("Encrypt this book").disabled).toBe(true);
    await user.click(screen.getByLabelText(/my data cannot be recovered/));
    expect(button("Encrypt this book").disabled).toBe(false);
    await user.click(screen.getByLabelText("Remember on this computer"));
    await user.click(button("Encrypt this book"));

    // Step 6: done.
    await screen.findByText("Your book is now encrypted.");
    expect(m.enableEncryption).toHaveBeenCalledWith("setup-1", ["Q9XD", "3NBE"], {
      rememberDevice: false,
      convenienceCopy: true,
      otherComputerConfirmed: true,
    });
    expect(screen.getByText("/tmp/fin-app-test/fin-app.db.plain-kept")).toBeTruthy();
    expect(onEncrypted).toHaveBeenCalledTimes(1);
    await user.click(button("Close"));
    expect(onClose).toHaveBeenCalled();
  });

  it("shows an enable error and keeps the wizard open", async () => {
    const user = userEvent.setup();
    m.enableEncryption.mockRejectedValue({
      kind: "recovery_confirm_mismatch",
      message: "mismatch",
    });
    render(<SecuritySetupWizard path={PATH} shared={false} onClose={() => {}} />);
    await toStep2(user, false);
    await typePassphrase(user);
    await waitFor(() => expect(button("Next").disabled).toBe(false));
    await user.click(button("Next"));
    await user.click(await screen.findByLabelText("I printed or saved my recovery kit"));
    await user.click(button("Next"));
    await user.type(await screen.findByLabelText(/^Group 2 of/), "AAAA");
    await user.type(screen.getByLabelText(/^Group 5 of/), "BBBB");
    await user.click(screen.getByLabelText(/my data cannot be recovered/));
    await user.click(button("Encrypt this book"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/do not match your recovery key/);
    // Still on the confirm step, ready to retry; the book is untouched.
    expect(button("Encrypt this book").disabled).toBe(false);
    expect(screen.queryByText("Your book is now encrypted.")).toBeNull();
  });

  it("shows a prepare error and stays on the passphrase step", async () => {
    const user = userEvent.setup();
    m.prepareSetup.mockRejectedValue({ kind: "read_only", message: "The book is read-only." });
    render(<SecuritySetupWizard path={PATH} shared={false} onClose={() => {}} />);
    await toStep2(user, false);
    await typePassphrase(user);
    await waitFor(() => expect(button("Next").disabled).toBe(false));
    await user.click(button("Next"));
    expect((await screen.findByRole("alert")).textContent).toBe("The book is read-only.");
    expect(screen.getByLabelText(/^Passphrase\s*\*?$/)).toBeTruthy();
  });
});
