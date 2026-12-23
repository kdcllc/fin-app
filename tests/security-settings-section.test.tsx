// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SecurityStatus } from "../src/book-security";

const m = vi.hoisted(() => ({
  securityStatus: vi.fn(),
  checkPassphrase: vi.fn(),
  changePassphrase: vi.fn(),
  setConvenience: vi.fn(),
  lockBook: vi.fn(),
  forgetDevice: vi.fn(),
  setIdleMinutes: vi.fn(),
}));

vi.mock("../src/book-security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/book-security")>()),
  ...m,
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "9.9.9" }));
vi.mock("../src/settings", () => ({ IDLE_LOCK_CHOICES: [0, 1, 5, 15, 30, 60] }));

import { SecuritySettingsSection } from "../src/pages/security/SecuritySettingsSection";

const PATH = "/tmp/fin-app-test/fin-app.db";

function status(patch: Partial<SecurityStatus> = {}): SecurityStatus {
  return {
    encrypted: true,
    headerFound: true,
    bookId: "book-1",
    unlocked: true,
    deviceRemembered: true,
    convenienceCopy: false,
    convenienceEnabled: true,
    idleMinutes: 15,
    ...patch,
  };
}

function renderSection(props: Partial<React.ComponentProps<typeof SecuritySettingsSection>> = {}) {
  const onIdleMinutesChange = vi.fn(async () => {});
  const view = render(
    <SecuritySettingsSection
      path={PATH}
      shared={false}
      readOnly={false}
      idleMinutes={15}
      onIdleMinutesChange={onIdleMinutesChange}
      {...props}
    />,
  );
  return { ...view, onIdleMinutesChange };
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.securityStatus.mockResolvedValue(status());
  m.checkPassphrase.mockImplementation(async (p: string) => ({
    acceptable: p.length >= 8,
    score: 3,
    feedback: null,
  }));
  for (const fn of [
    m.changePassphrase,
    m.setConvenience,
    m.lockBook,
    m.forgetDevice,
    m.setIdleMinutes,
  ]) {
    fn.mockResolvedValue(undefined);
  }
});
afterEach(cleanup);

describe("SecuritySettingsSection", () => {
  it("shows the status of an encrypted book", async () => {
    renderSection();
    await screen.findByText("Encrypted");
    expect(screen.getByText(/Remembered on this computer: yes/)).toBeTruthy();
    expect(screen.getByText(/Recovery copy on this computer: no/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Encrypt this book/ })).toBeNull();
    expect(screen.getByText(/other computers\s+follow this choice the next time/i)).toBeTruthy();
  });

  it("toggles the convenience copy through securitySetConvenience", async () => {
    const user = userEvent.setup();
    renderSection();
    const box = (await screen.findByLabelText(
      "Keep a recovery copy on each of my computers",
    )) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await user.click(box);
    await waitFor(() => expect(m.setConvenience).toHaveBeenCalledWith(false));
  });

  it("locks now", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Lock now" }));
    expect(m.lockBook).toHaveBeenCalledTimes(1);
  });

  it("forgets this computer, optionally with its recovery copy", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Forget this computer" }));
    const dialog = await screen.findByRole("dialog");
    const alsoCopy = within(dialog).getByLabelText(
      "Also remove this computer's recovery copy",
    ) as HTMLInputElement;
    expect(alsoCopy.checked).toBe(false);
    await user.click(alsoCopy);
    await user.click(within(dialog).getByRole("button", { name: "Forget this computer" }));
    await waitFor(() => expect(m.forgetDevice).toHaveBeenCalledWith(PATH, true));
  });

  it("changes the passphrase after strength and confirmation checks", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByText("Encrypted");
    const submit = screen.getByRole("button", { name: "Change passphrase" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.type(screen.getByLabelText(/^Current passphrase/), "old-passphrase-1");
    await user.type(screen.getByLabelText(/^New passphrase/), "maple-river-2049");
    await user.type(screen.getByLabelText(/^Confirm passphrase/), "maple-river-2049");
    await screen.findByRole("meter", { name: "Passphrase strength" });
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    await waitFor(() =>
      expect(m.changePassphrase).toHaveBeenCalledWith("old-passphrase-1", "maple-river-2049"),
    );
    await screen.findByText("Passphrase changed.");
    expect((screen.getByLabelText(/^Current passphrase/) as HTMLInputElement).value).toBe("");
  });

  it("persists the idle-lock time and tells the backend", async () => {
    const user = userEvent.setup();
    const { onIdleMinutesChange } = renderSection({ idleMinutes: 15 });
    const select = (await screen.findByLabelText("Lock after")) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      "Never",
      "1 minute",
      "5 minutes",
      "15 minutes",
      "30 minutes",
      "60 minutes",
    ]);
    expect(select.value).toBe("15");
    await user.selectOptions(select, "5");
    await waitFor(() => expect(m.setIdleMinutes).toHaveBeenCalledWith(5));
    await waitFor(() => expect(onIdleMinutesChange).toHaveBeenCalledWith(5));
  });

  it("offers the wizard for a plain book and opens it", async () => {
    const user = userEvent.setup();
    m.securityStatus.mockResolvedValue(status({ encrypted: false, deviceRemembered: false }));
    renderSection();
    await screen.findByText("Not encrypted");
    await user.click(screen.getByRole("button", { name: "Encrypt this book…" }));
    await screen.findByRole("heading", { name: /Encrypt this book: What encryption does/ });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("Not encrypted");
  });

  it("disables the wizard with the reason when the book is read-only", async () => {
    m.securityStatus.mockResolvedValue(status({ encrypted: false }));
    renderSection({ readOnly: true });
    const open = (await screen.findByRole("button", {
      name: "Encrypt this book…",
    })) as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    expect(screen.getByText(/read-only, so it cannot be encrypted/)).toBeTruthy();
  });
});
