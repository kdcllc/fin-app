// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { postTransaction, type CsvMapping, type LedgerAccount } from "../src/core";
import { ToastRegion } from "../src/components";
import { StatementsPage } from "../src/pages/StatementsPage";
import { openTestDb, type TestDb } from "./support/test-db";

const parseSpy = vi.hoisted(() => vi.fn());
vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  parseSpy.mockImplementation(actual.parseStatementFile);
  return { ...actual, parseStatementFile: parseSpy };
});

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/statements");

let t: TestDb;
let checking: LedgerAccount;
let card: LedgerAccount;
let onBusyChange: Mock<(busy: boolean) => void>;
let onReconcile: Mock<(accountId: number) => void>;
let nextPath: string | null;

async function sys(role: "root_asset" | "root_liability" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

const readFile = async (path: string): Promise<Uint8Array> => {
  if (path.endsWith("unreadable.ofx")) throw new Error("disk exploded");
  return new Uint8Array(readFileSync(path));
};

function renderPage(withReconcile = true) {
  return render(
    <StatementsPage
      repos={t.repos}
      onBusyChange={onBusyChange}
      onReconcile={withReconcile ? onReconcile : undefined}
      pickStatementPath={async () => nextPath}
      readFile={readFile}
    />,
  );
}

async function choose(user: ReturnType<typeof userEvent.setup>, relative: string | null) {
  nextPath = relative === null ? null : join(FIXTURES, relative);
  await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
}

/** Opens another file from the overview card's "Change file…" button. */
async function changeFile(user: ReturnType<typeof userEvent.setup>, relative: string) {
  nextPath = join(FIXTURES, relative);
  await user.click(screen.getByRole("button", { name: "Change file…" }));
}

function accountSelect(): HTMLSelectElement {
  return screen.getByLabelText("Import into") as HTMLSelectElement;
}

async function findAccountSelect(): Promise<HTMLSelectElement> {
  return (await screen.findByLabelText("Import into")) as HTMLSelectElement;
}

function lineRows(): HTMLElement[] {
  const table = document.querySelector(".statements-lines") as HTMLElement;
  return within(table).getAllByRole("row").slice(1);
}

function rowWith(text: string): HTMLElement {
  const row = lineRows().find((r) => (r.textContent ?? "").includes(text));
  if (row === undefined) throw new Error(`no review row containing ${text}`);
  return row;
}

/** Opens a line's category list; the options are in the portal list. */
async function openCategories(user: ReturnType<typeof userEvent.setup>, line: number) {
  const field = (await screen.findByLabelText(`Category for line ${line}`)) as HTMLInputElement;
  await user.click(field);
  return screen.getByRole("listbox", { name: `Category for line ${line} suggestions` });
}

async function pickCategory(user: ReturnType<typeof userEvent.setup>, line: number, name: string) {
  const list = await openCategories(user, line);
  await user.click(within(list).getByRole("option", { name }));
}

async function ledgerRows(accountId: number) {
  return t.db.select<{ date: string; amount_cents: number; memo: string | null }>(
    "SELECT t.date AS date, s.amount_cents AS amount_cents, t.memo AS memo FROM splits s JOIN transactions t ON t.id = s.transaction_id WHERE s.account_id = ? ORDER BY t.date, s.id",
    [accountId],
  );
}

async function importChecking(user: ReturnType<typeof userEvent.setup>) {
  await choose(user, "ofx/checking-v1.ofx");
  await user.selectOptions(await findAccountSelect(), "Checking Q");
  await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
  await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
}

beforeEach(async () => {
  parseSpy.mockReset();
  archiveSpy.mockReset();
  archiveSpy.mockResolvedValue({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  });
  const actualCore = await vi.importActual<typeof import("../src/core")>("../src/core");
  parseSpy.mockImplementation(actualCore.parseStatementFile);
  t = openTestDb();
  onBusyChange = vi.fn();
  onReconcile = vi.fn();
  nextPath = null;
  const ledger = t.repos.ledger;
  checking = await ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  card = await ledger.insertAccount({
    name: "Card Q",
    type: "LIABILITY",
    subtype: "credit_card",
    parent_id: (await sys("root_liability")).id,
  });
  await ledger.insertAccount({
    name: "Groceries Q",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

const archiveSpy = vi.hoisted(() => vi.fn());
vi.mock("../src/import-archive", () => ({ archiveImportFile: archiveSpy }));
const registerSpy = vi.hoisted(() =>
  vi.fn<(input: Record<string, unknown>) => Promise<void>>(() => Promise.resolve()),
);
const labelSpy = vi.hoisted(() =>
  vi.fn(async (_repos: unknown, _accountId: number, name: string) => name.trim() || "Unassigned"),
);
vi.mock("../src/statement-library", () => ({
  registerImportedStatement: registerSpy,
  archiveLabelFor: labelSpy,
}));

describe("StatementsPage", () => {
  it("preselects the account given by initialAccountId", async () => {
    nextPath = join(FIXTURES, "ofx/checking-v1.ofx");
    const user = userEvent.setup();
    render(
      <StatementsPage
        repos={t.repos}
        initialAccountId={card.id}
        pickStatementPath={async () => nextPath}
        readFile={readFile}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await screen.findByText("checking-v1.ofx");
    expect((await findAccountSelect()).value).toBe(String(card.id));
  });

  it("leaves the account unselected without initialAccountId", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await screen.findByText("checking-v1.ofx");
    expect((await findAccountSelect()).value).toBe("");
  });

  it("renders the heading and an empty history", async () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Statements" })).toBeTruthy();
    expect(await screen.findByText("No statements imported yet.")).toBeTruthy();
  });

  it("lists only open asset and liability accounts as targets and omits the target as counterpart", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await screen.findByText("checking-v1.ofx");
    const names = Array.from(accountSelect().options).map((o) => o.text);
    expect(names).toEqual(["Choose an account…", "Checking Q", "Card Q"]);
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    const list = await openCategories(user, 1);
    const options = within(list)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toContain("Groceries Q");
    expect(options).toContain("Card Q");
    expect(options).not.toContain("Checking Q");
  });

  it("ignores a cancelled file dialog", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, null);
    expect(document.querySelector(".statements-file-name")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("imports an OFX statement end to end and writes the rows", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    expect(await screen.findByText("checking-v1.ofx")).toBeTruthy();

    // Unreadable rows are listed with a reason before an account is chosen.
    expect(screen.getByText("These rows could not be read")).toBeTruthy();
    expect(document.querySelectorAll(".statements-unread__list li")).toHaveLength(2);

    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });

    expect(screen.getByText("5 new")).toBeTruthy();
    const rent = rowWith("-$80.00");
    expect(within(rent).getByText("1001")).toBeTruthy();
    // Every line is new: the Status column is not shown.
    const lines = within(screen.getByRole("table", { name: "Statement lines" }));
    expect(lines.queryByRole("columnheader", { name: "Status" })).toBeNull();
    expect(rowWith("-$45.67")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Import 5 transactions" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");

    expect(await ledgerRows(checking.id)).toEqual([
      { date: "2024-01-05", amount_cents: -4567, memo: "Lunch" },
      { date: "2024-01-08", amount_cents: 250000, memo: "Salary" },
      { date: "2024-01-10", amount_cents: -1250, memo: null },
      { date: "2024-01-10", amount_cents: -1250, memo: null },
      { date: "2024-01-20", amount_cents: -8000, memo: null },
    ]);
    // Plan cleared; history reloaded.
    expect(screen.queryByRole("button", { name: /^Import \d+ transactions?$/ })).toBeNull();
    expect(screen.getByText("checking-v1.ofx", { selector: "td" })).toBeTruthy();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it("keeps the unreadable rows after an account is chosen", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    expect(screen.getByText("These rows could not be read")).toBeTruthy();
    expect(document.querySelectorAll(".statements-unread__list li")).toHaveLength(2);
  });

  it("offers a Reconcile button for a statement with a balance", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await user.click(screen.getByRole("button", { name: "Reconcile Checking Q" }));
    expect(onReconcile).toHaveBeenCalledWith(checking.id);
  });

  it("omits the Reconcile button when no handler is given", async () => {
    const user = userEvent.setup();
    renderPage(false);
    await importChecking(user);
    expect(screen.queryByRole("button", { name: /^Reconcile/ })).toBeNull();
  });

  it("lists each statement of a multi-statement file and refuses a foreign currency", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/two-accounts.ofx");
    const select = (await screen.findByLabelText("Statement")) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.text)).toEqual([
      "CHECKING …AAA (1 lines)",
      "MONEYMRKT …BBB (1 lines)",
    ]);
    await user.selectOptions(select, "MONEYMRKT …BBB (1 lines)");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    expect((await screen.findByRole("alert")).textContent).toContain("EUR");
  });

  it("preselects the account of an already imported statement", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await choose(user, "ofx/checking-v1.ofx");
    await waitFor(() => expect(accountSelect().value).toBe(String(checking.id)));
  });

  it("shows a parse error and a read error in the alert", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/not-ofx.txt");
    expect((await screen.findByRole("alert")).textContent).toContain("Unsupported file");
    nextPath = join(FIXTURES, "unreadable.ofx");
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("disk exploded"));
  });

  it("defaults a matching line to Link and links it on commit", async () => {
    await postTransaction(t.repos.ledger, {
      date: "2024-01-11",
      memo: "Existing corner store",
      splits: [
        { account_id: checking.id, amount_cents: -1250 },
        {
          account_id: (await t.repos.ledger.getSystemAccount("uncategorized"))!.id,
          amount_cents: 1250,
        },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    const row = lineRows().find((r) => (r.textContent ?? "").includes("Matches existing"))!;
    expect(row.textContent).toContain("2024-01-11");
    const action = within(row).getByLabelText(/^Action for line/) as HTMLSelectElement;
    expect(action.value).toBe("link");
    expect(Array.from(action.options).map((o) => o.text)).toEqual([
      "Import",
      "Link to existing",
      "Skip",
    ]);
    await user.click(screen.getByRole("button", { name: "Import 5 transactions" }));
    await screen.findByText("Imported 4, linked 1, skipped 0, not read 2.");
  });

  it("creates a transaction when a matching line is switched to Import", async () => {
    await postTransaction(t.repos.ledger, {
      date: "2024-01-11",
      memo: "Existing corner store",
      splits: [
        { account_id: checking.id, amount_cents: -1250 },
        {
          account_id: (await t.repos.ledger.getSystemAccount("uncategorized"))!.id,
          amount_cents: 1250,
        },
      ],
    });
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    const row = lineRows().find((r) => (r.textContent ?? "").includes("Matches existing"))!;
    await user.selectOptions(within(row).getByLabelText(/^Action for line/), "Import");
    await user.click(screen.getByRole("button", { name: "Import 5 transactions" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
  });

  it("remembers skipped lines and recognises a re-import", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    await user.selectOptions(within(rowWith("-$80.00")).getByLabelText(/^Action for line/), "Skip");
    await user.click(screen.getByRole("button", { name: "Import 4 transactions" }));
    await screen.findByText("Imported 4, linked 0, skipped 1, not read 2.");

    await choose(user, "ofx/checking-v1.ofx");
    // IMP-B45: the balance was recorded by the first import, so it is not offered a second time.
    const zero = await screen.findByRole("button", { name: "Import 0 transactions" });
    expect((zero as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Record statement balance" })).toBeNull();
    expect(screen.getByText(/the statement balance is already recorded/)).toBeTruthy();
    expect(rowWith("-$80.00").textContent).toContain("Skipped before");
    expect(rowWith("-$45.67").textContent).toContain("Already imported");
    // Read-only rows have no controls.
    expect(within(rowWith("-$45.67")).queryByRole("combobox")).toBeNull();
    expect((await ledgerRows(checking.id)).length).toBe(4);
  });

  it("undoes an import after confirming in the Undo import dialog (Cancel keeps it)", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect(
      screen.getByText(
        "Undo this import? 5 created transaction(s) will be deleted and 0 linked transaction(s) restored.",
        { exact: false },
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect((await ledgerRows(checking.id)).length).toBe(5);

    await user.click(screen.getByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Undo import" }));
    await screen.findByText("Import undone.");
    expect(await ledgerRows(checking.id)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.getByText(/^Undone \d{4}-\d{2}-\d{2}$/)).toBeTruthy();
  });

  it("archives a statement with a period under a <Account> YYYY-MM target name", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledTimes(1));
    expect(archiveSpy.mock.calls[0][0].targetName).toBe("Checking Q 2024-01.ofx");
  });

  it("archives under the collision-safe folder label of the account (task 05)", async () => {
    labelSpy.mockResolvedValueOnce("Checking Q (9)");
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledTimes(1));
    expect(archiveSpy.mock.calls[0][0].accountLabel).toBe("Checking Q (9)");
    expect(labelSpy.mock.calls.at(-1)?.[2]).toBe("Checking Q");
    // The file name still carries the plain account name.
    expect(archiveSpy.mock.calls[0][0].targetName).toBe("Checking Q 2024-01.ofx");
  });

  it("registers the statement in the library even when the page unmounts before the archive resolves", async () => {
    let release: (v: {
      archivedPath: string;
      sha256: string;
      deduplicated: boolean;
    }) => void = () => {};
    archiveSpy.mockReset();
    archiveSpy.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    registerSpy.mockClear();
    const user = userEvent.setup();
    const view = renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledTimes(1));
    view.unmount();
    release({
      archivedPath: "/archive/statements/u.ofx",
      sha256: "b".repeat(64),
      deduplicated: false,
    });
    await waitFor(() => expect(registerSpy).toHaveBeenCalledTimes(1));
    expect(registerSpy.mock.calls[0][0]).toMatchObject({
      archivedPath: "/archive/statements/u.ofx",
      sha256: "b".repeat(64),
    });
  });

  it("omits targetName when the statement has no period", async () => {
    const actualCore = await vi.importActual<typeof import("../src/core")>("../src/core");
    parseSpy.mockImplementation(
      async (...args: Parameters<typeof actualCore.parseStatementFile>) => {
        const result = await actualCore.parseStatementFile(...args);
        if (result.kind !== "ofx") return result;
        return {
          ...result,
          parsed: {
            ...result.parsed,
            statements: result.parsed.statements.map((st) => ({
              ...st,
              period_start: null,
              period_end: null,
            })),
          },
        };
      },
    );
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
    await waitFor(() => expect(archiveSpy).toHaveBeenCalledTimes(1));
    expect(archiveSpy.mock.calls[0][0].targetName).toBeUndefined();
  });

  async function mapBankSigned(user: ReturnType<typeof userEvent.setup>) {
    await choose(user, "csv/bank-signed.csv");
    await screen.findByLabelText("Date column");
    await user.selectOptions(screen.getByLabelText("Date column"), "Date");
    await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
    await user.selectOptions(screen.getByLabelText("Description column"), "Description");
    await user.selectOptions(screen.getByLabelText("Memo column"), "Memo");
    await user.selectOptions(screen.getByLabelText("Amount column"), "Amount");
  }

  it("groups the amount-layout radios under a named radiogroup (audit 09#5)", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/bank-signed.csv");
    await screen.findByLabelText("Date column");
    const group = screen.getByRole("radiogroup", { name: "Amount layout" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("name"))).toEqual([
      "statements-amount-mode",
      "statements-amount-mode",
    ]);
    expect(within(group).getByRole("radio", { name: "One signed amount column" })).toBeTruthy();
    expect(
      within(group).getByRole("radio", { name: "Separate debit and credit columns" }),
    ).toBeTruthy();
  });

  it("maps CSV columns, reviews and commits", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    expect(
      within(screen.getByRole("table", { name: "CSV preview" })).getAllByRole("row"),
    ).toHaveLength(6); // header row + 5 preview rows
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 4 transactions" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    expect(await ledgerRows(checking.id)).toEqual([
      { date: "2024-01-05", amount_cents: -4510, memo: "weekly" },
      { date: "2024-01-06", amount_cents: -450, memo: null },
      { date: "2024-01-06", amount_cents: -450, memo: null },
      { date: "2024-01-31", amount_cents: 123456, memo: null },
    ]);
  });

  it("reports a mapping error in the alert", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/bank-signed.csv");
    await screen.findByLabelText("Date column");
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Choose the date");
  });

  it("re-parses the preview when the delimiter changes", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/card-debit-credit.csv");
    const preview = await screen.findByRole("table", { name: "CSV preview" });
    expect(within(preview).getByText("Details")).toBeTruthy();
    expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(";");
    await user.selectOptions(screen.getByLabelText("Delimiter"), "Comma");
    const refreshed = screen.getByRole("table", { name: "CSV preview" });
    expect(within(refreshed).getByText("Date;Details;Debit;Credit")).toBeTruthy();
    expect(within(refreshed).queryByText("Details")).toBeNull();
  });

  it("loads a saved mapping when the account changes and re-parses with its delimiter", async () => {
    const user = userEvent.setup();
    // Three commas and three semicolons in the first record: detected as ",", split by ";" it
    // has the four columns the saved mapping reads.
    const text = "A,B,C,D;Date;Details;Amount\nx,y,z,w;15/02/2024;Fuel;-40.25\n";
    await t.db.execute(
      "INSERT INTO csv_profiles (account_id, header_signature, mapping_json) VALUES (?, ?, ?)",
      [
        checking.id,
        "other|header",
        JSON.stringify({
          delimiter: ";",
          has_header: true,
          date_column: 1,
          date_format: "DD/MM/YYYY",
          description_column: 2,
          memo_column: null,
          amount: { kind: "signed", column: 3 },
          invert_sign: false,
        }),
      ],
    );
    render(
      <StatementsPage
        repos={t.repos}
        pickStatementPath={async () => nextPath}
        readFile={async () => new Uint8Array(Buffer.from(text))}
      />,
    );
    await choose(user, "csv/bank-signed.csv");
    await screen.findByRole("table", { name: "CSV preview" });
    expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(",");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await waitFor(() =>
      expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(";"),
    );
    expect((screen.getByLabelText("Date format") as HTMLSelectElement).value).toBe("DD/MM/YYYY");
    expect(
      within(screen.getByRole("table", { name: "CSV preview" })).getByText("Details"),
    ).toBeTruthy();
    void card;
  });

  it("keeps the status and Reconcile button when the dialog is cancelled", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await choose(user, null);
    expect(screen.getByText("Imported 5, linked 0, skipped 0, not read 2.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconcile Checking Q" })).toBeTruthy();
  });

  it("previews at most 5 rows of a longer CSV", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/bad-rows.csv");
    const preview = await screen.findByRole("table", { name: "CSV preview" });
    // Column header row plus at most 5 data rows.
    expect(within(preview).getAllByRole("row")).toHaveLength(6);
  });

  it("shows a commit failure in the alert and still clears busy", async () => {
    const spy = vi.spyOn(t.repos.statements, "commitImport").mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
    expect((await screen.findByRole("alert")).textContent).toBe("boom");
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
    spy.mockRestore();
  });

  it("omits archived accounts from the Account and Counterpart selects", async () => {
    const ledger = t.repos.ledger;
    const oldSavings = await ledger.insertAccount({
      name: "Old Savings",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sys("root_asset")).id,
    });
    const oldExpense = await ledger.insertAccount({
      name: "Old Expense",
      type: "EXPENSE",
      parent_id: (await sys("root_expense")).id,
    });
    await ledger.archiveAccount(oldSavings.id);
    await ledger.archiveAccount(oldExpense.id);
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await screen.findByText("checking-v1.ofx");
    await waitFor(() => expect(accountSelect().options.length).toBeGreaterThan(1));
    expect(Array.from(accountSelect().options).map((o) => o.text)).not.toContain("Old Savings");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    const list = await openCategories(user, 1);
    expect(within(list).getByRole("option", { name: "Groceries Q" })).toBeTruthy();
    expect(within(list).queryByText("Old Expense")).toBeNull();
  });

  it("shows no Reconcile button after a CSV import", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 4 transactions" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    expect(screen.queryByRole("button", { name: /^Reconcile/ })).toBeNull();
  });

  it("preselects the account and fills the form when a CSV is chosen again", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 4 transactions" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    await choose(user, "csv/bank-signed.csv");
    await waitFor(() => expect(accountSelect().value).toBe(String(checking.id)));
    expect((screen.getByLabelText("Date format") as HTMLSelectElement).value).toBe("MM/DD/YYYY");
  });

  it("writes an edited payee and counterpart", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    const row = rowWith("-$45.67");
    const payee = within(row).getByLabelText(/^Payee for line/);
    await user.clear(payee);
    await user.type(payee, "Edited Cafe");
    await pickCategory(user, 1, "Groceries Q");
    await user.click(screen.getByRole("button", { name: "Import 5 transactions" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
    const payees = await t.db.select<{ name: string }>("SELECT name FROM payees WHERE name = ?", [
      "Edited Cafe",
    ]);
    expect(payees).toEqual([{ name: "Edited Cafe" }]);
    const groceries = (await t.repos.ledger.listAccounts()).find((a) => a.name === "Groceries Q")!;
    expect((await ledgerRows(groceries.id)).map((r) => r.amount_cents)).toEqual([4567]);
  });

  it("omits the uncategorized hint when the account is already named Uncategorized", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    const field = screen.getByLabelText("Category for line 1") as HTMLInputElement;
    expect(field.value.toLowerCase().startsWith("uncategorized")).toBe(true);
    expect(screen.queryByText("(uncategorized)")).toBeNull();
  });

  describe("a late OFX account suggestion", () => {
    function deferredSuggestion() {
      let resolve: (id: number | null) => void = () => {};
      const promise = new Promise<number | null>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    it("never replaces the account the user picked", async () => {
      const late = deferredSuggestion();
      const spy = vi.spyOn(t.repos.statements, "findStatementAccount");
      spy.mockReturnValueOnce(late.promise);
      const user = userEvent.setup();
      renderPage();
      await choose(user, "ofx/checking-v1.ofx");
      await user.selectOptions(await findAccountSelect(), "Card Q");
      expect(spy).toHaveBeenCalledTimes(1);
      late.resolve(checking.id);
      await act(async () => {
        await late.promise;
      });
      expect(accountSelect().value).toBe(String(card.id));
    });

    it("never replaces the account picked after choosing another statement", async () => {
      const late = deferredSuggestion();
      const spy = vi.spyOn(t.repos.statements, "findStatementAccount");
      spy.mockResolvedValueOnce(null);
      const user = userEvent.setup();
      renderPage();
      await choose(user, "ofx/two-accounts.ofx");
      const statementSelect = (await screen.findByLabelText("Statement")) as HTMLSelectElement;
      await findAccountSelect();
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      spy.mockReturnValueOnce(late.promise);
      await user.selectOptions(statementSelect, "MONEYMRKT …BBB (1 lines)");
      expect(spy).toHaveBeenCalledTimes(2);
      await user.selectOptions(accountSelect(), "Checking Q");
      late.resolve(card.id);
      await act(async () => {
        await late.promise;
      });
      expect(accountSelect().value).toBe(String(checking.id));
    });

    it("still applies the suggestion of another statement picked afterwards", async () => {
      const spy = vi.spyOn(t.repos.statements, "findStatementAccount");
      spy.mockResolvedValueOnce(null);
      const user = userEvent.setup();
      renderPage();
      await choose(user, "ofx/two-accounts.ofx");
      const statementSelect = (await screen.findByLabelText("Statement")) as HTMLSelectElement;
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      expect(accountSelect().value).toBe(String(checking.id));
      spy.mockResolvedValueOnce(card.id);
      await user.selectOptions(statementSelect, "MONEYMRKT …BBB (1 lines)");
      await waitFor(() => expect(accountSelect().value).toBe(String(card.id)));
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  it("shows literal history counts after skipping one line", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await screen.findByRole("button", { name: "Import 5 transactions" });
    await user.selectOptions(within(rowWith("-$80.00")).getByLabelText(/^Action for line/), "Skip");
    await user.click(screen.getByRole("button", { name: "Import 4 transactions" }));
    await screen.findByText("Imported 4, linked 0, skipped 1, not read 2.");
    const history = document.querySelector(".statements-history") as HTMLElement;
    const row = within(history)
      .getAllByRole("row")
      .find((r) => (r.textContent ?? "").includes("checking-v1.ofx"))!;
    const cells = within(row)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells.slice(4, 8)).toEqual(["4", "0", "1", "2"]);

    // Skipped = ignored + skipped; a re-import adds no second history row (nothing left to do).
    await choose(user, "ofx/checking-v1.ofx");
    await screen.findByRole("button", { name: "Import 0 transactions" });
    const rows = within(history)
      .getAllByRole("row")
      .filter((r) => (r.textContent ?? "").includes("checking-v1.ofx"))
      .map((r) =>
        within(r)
          .getAllByRole("cell")
          .slice(4, 8)
          .map((c) => c.textContent)
          .join(","),
      );
    expect(rows).toEqual(["4,0,1,2"]);
  });

  it("shows each unreadable row with its reason as visible text", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    expect(await screen.findByText("These rows could not be read")).toBeTruthy();
    const reasons = document.querySelectorAll(".statements-unread__reason");
    expect(reasons).toHaveLength(2);
    for (const r of Array.from(reasons)) expect((r.textContent ?? "").length).toBeGreaterThan(0);
  });

  it("shows the load error and no empty-history message when the accounts fail to load", async () => {
    vi.spyOn(t.repos.ledger, "listAccounts").mockRejectedValue(new Error("load failed"));
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toBe("load failed");
    expect(screen.queryByText("No statements imported yet.")).toBeNull();
  });

  it("opens the Undo import dialog and keeps the import when Cancel is pressed", async () => {
    const user = userEvent.setup();
    renderPage();
    await importChecking(user);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect(screen.getByRole("heading", { name: "Undo import?" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("heading", { name: "Undo import?" })).toBeNull();
    expect((await ledgerRows(checking.id)).length).toBe(5);
  });

  it("reports an OFX file without statements", async () => {
    const user = userEvent.setup();
    renderPage();
    const real = await vi.importActual<typeof import("../src/core")>("../src/core");
    parseSpy.mockImplementationOnce(async (name, data) => {
      const result = await real.parseStatementFile(name, data);
      if (result.kind !== "ofx") return result;
      return { ...result, parsed: { ...result.parsed, statements: [] } };
    });
    await choose(user, "ofx/checking-v1.ofx");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This file contains no statements.",
    );
  });

  it("maps separate debit and credit columns and commits the signed amounts", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/card-debit-credit.csv");
    await screen.findByLabelText("Date column");
    await user.selectOptions(screen.getByLabelText("Date column"), "Date");
    await user.selectOptions(screen.getByLabelText("Date format"), "DD/MM/YYYY");
    await user.selectOptions(screen.getByLabelText("Description column"), "Details");
    expect(screen.queryByLabelText("Debit column")).toBeNull();
    await user.click(screen.getByLabelText("Separate debit and credit columns"));
    expect(screen.queryByLabelText("Amount column")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Debit column"), "Debit");
    await user.selectOptions(screen.getByLabelText("Credit column"), "Credit");
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Card Q");
    await screen.findByRole("button", { name: "Import 3 transactions" });
    expect(rowWith("2024-02-15").textContent).toContain("-$40.25");
    expect(rowWith("2024-02-16").textContent).toContain("$12.50");
    expect(rowWith("2024-02-16").textContent).not.toContain("-$12.50");
    expect(rowWith("2024-03-20").textContent).toContain("-$1,234.50");
    await user.click(screen.getByRole("button", { name: "Import 3 transactions" }));
    await screen.findByText("Imported 3, linked 0, skipped 0, not read 0.");
    expect((await ledgerRows(card.id)).map((r) => r.amount_cents)).toEqual([-4025, 1250, -123450]);
  });

  it("flips the sign of every amount when Invert sign is checked", async () => {
    const user = userEvent.setup();
    renderPage();
    await mapBankSigned(user);
    await user.click(screen.getByLabelText("Invert sign"));
    await user.click(screen.getByRole("button", { name: "Apply mapping" }));
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 4 transactions" }));
    await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
    expect((await ledgerRows(checking.id)).map((r) => r.amount_cents)).toEqual([
      4510, 450, 450, -123456,
    ]);
  });

  it("labels columns by header text, or Column N when the first row is not a header", async () => {
    const user = userEvent.setup();
    renderPage();
    await choose(user, "csv/bank-signed.csv");
    const dateColumn = (await screen.findByLabelText("Date column")) as HTMLSelectElement;
    const labels = () => Array.from(dateColumn.options).map((o) => o.text);
    expect(labels()).toEqual(["Choose…", "Date", "Description", "Memo", "Amount"]);
    await user.click(screen.getByLabelText("First row is a header"));
    expect(labels()).toEqual(["Choose…", "Column 1", "Column 2", "Column 3", "Column 4"]);
    await user.click(screen.getByLabelText("First row is a header"));
    expect(labels()).toContain("Date");
  });

  it("disables Change file and Import and shows a spinner while a commit is in flight", async () => {
    const original = t.repos.statements.commitImport.bind(t.repos.statements);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(t.repos.statements, "commitImport").mockImplementation(async (...args) => {
      await gate;
      return original(...args);
    });
    const user = userEvent.setup();
    renderPage();
    await choose(user, "ofx/checking-v1.ofx");
    await user.selectOptions(await findAccountSelect(), "Checking Q");
    await user.click(await screen.findByRole("button", { name: "Import 5 transactions" }));
    expect(await screen.findByText("Importing statement")).toBeTruthy();
    for (const name of ["Change file…", "Import 5 transactions"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    release();
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
    expect(screen.queryByText("Importing statement")).toBeNull();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
    spy.mockRestore();
  });

  describe("one-screen preview and late replies", () => {
    function deferred<T = void>() {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    async function saveBankSignedMapping(user: ReturnType<typeof userEvent.setup>) {
      renderPage();
      await mapBankSigned(user);
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await user.click(await screen.findByRole("button", { name: "Import 4 transactions" }));
      await screen.findByText("Imported 4, linked 0, skipped 0, not read 0.");
      cleanup();
    }

    it("previews OFX transactions before an account is chosen, with no Import button", async () => {
      const user = userEvent.setup();
      renderPage();
      await choose(user, "ofx/checking-v1.ofx");
      await screen.findByText("5 transactions");
      expect(lineRows()).toHaveLength(5);
      expect(screen.getByText("Choose an account to pick categories and import.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Import/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    });

    it("shows unreadable CSV rows with reasons before and after an account is chosen", async () => {
      const user = userEvent.setup();
      renderPage();
      await choose(user, "csv/bad-rows.csv");
      await screen.findByLabelText("Date column");
      await user.selectOptions(screen.getByLabelText("Date column"), "Date");
      await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
      await user.selectOptions(screen.getByLabelText("Description column"), "Desc");
      await user.click(screen.getByLabelText("Separate debit and credit columns"));
      await user.selectOptions(screen.getByLabelText("Debit column"), "Debit");
      await user.selectOptions(screen.getByLabelText("Credit column"), "Credit");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(lineRows()).toHaveLength(1));
      expect(screen.getByText("These rows could not be read")).toBeTruthy();
      const reasons = () =>
        Array.from(document.querySelectorAll(".statements-unread__reason")).map(
          (r) => r.textContent ?? "",
        );
      const before = reasons();
      expect(before.length).toBeGreaterThanOrEqual(3);
      for (const r of before) expect(r.length).toBeGreaterThan(0);

      await user.selectOptions(await findAccountSelect(), "Card Q");
      await screen.findByRole("button", { name: "Import 1 transaction" });
      expect(screen.getByText("These rows could not be read")).toBeTruthy();
      expect(reasons()).toEqual(before);
    });

    it("applies a saved CSV mapping on file open and preselects its account", async () => {
      const user = userEvent.setup();
      await saveBankSignedMapping(user);
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      expect((await findAccountSelect()).selectedOptions[0]?.textContent).toBe("Checking Q");
      // The same four lines were imported already, so the plan reports them as such.
      expect(await screen.findByText("4 already imported")).toBeTruthy();
    });

    it("shows CSV transactions after Apply mapping and keeps them when an account is chosen", async () => {
      const user = userEvent.setup();
      renderPage();
      await mapBankSigned(user);
      expect(document.querySelector(".statements-lines")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      await user.selectOptions(await findAccountSelect(), "Card Q");
      await screen.findByRole("button", { name: "Import 4 transactions" });
      expect(lineRows()).toHaveLength(4);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    const BANK_SIGNATURE = "date|description|memo|amount";

    /** Stores a CSV profile for an account; the mapping reads the bank-signed fixture. */
    async function seedProfile(
      accountId: number,
      signature: string,
      over: Record<string, unknown> = {},
    ) {
      const mapping = {
        delimiter: ",",
        has_header: true,
        date_column: 0,
        date_format: "MM/DD/YYYY",
        description_column: 1,
        memo_column: 2,
        amount: { kind: "signed", column: 3 },
        invert_sign: false,
        ...over,
      };
      await t.db.execute(
        "INSERT INTO csv_profiles (account_id, header_signature, mapping_json) VALUES (?, ?, ?)",
        [accountId, signature, JSON.stringify(mapping)],
      );
    }

    function fold(): HTMLDetailsElement {
      return document.querySelector(".statements-csv__fold") as HTMLDetailsElement;
    }

    const MISMATCH_NOTE =
      "The saved column mapping is for a different file layout. Check the columns, then choose Apply mapping.";

    it("clears an old mapping error when the chosen account has a saved mapping that fits", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, BANK_SIGNATURE);
      await seedProfile(card.id, BANK_SIGNATURE);
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      // The most recent profile (Card) was applied by itself.
      expect((await findAccountSelect()).selectedOptions[0]?.textContent).toBe("Card Q");
      await user.selectOptions(screen.getByLabelText("Date column"), "Choose…");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Choose the date");
      expect(fold().open).toBe(true);
      await user.selectOptions(accountSelect(), "Checking Q");
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(fold().open).toBe(false);
    });

    it("keeps an applied mapping when the chosen account's saved mapping has another header", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, "other|header", { invert_sign: true });
      const spy = vi.spyOn(t.repos.statements, "getCsvProfile");
      renderPage();
      await mapBankSigned(user);
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await waitFor(() => expect(spy).toHaveBeenCalledWith(checking.id));
      await spy.mock.results[0]?.value;
      await new Promise((r) => setTimeout(r, 20));
      expect((screen.getByLabelText("Invert sign") as HTMLInputElement).checked).toBe(false);
      expect(lineRows()).toHaveLength(4);
      expect(screen.queryByText(MISMATCH_NOTE)).toBeNull();
      spy.mockRestore();
    });

    it("does not apply a mapping saved without a header to a file whose first row is a header", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, "", { has_header: false });
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      await screen.findByLabelText("Date column");
      expect(screen.getByText(MISMATCH_NOTE)).toBeTruthy();
      expect(document.querySelector(".statements-lines")).toBeNull();
      expect(fold().open).toBe(true);
      // The form is prefilled from the saved mapping.
      expect((screen.getByLabelText("Amount column") as HTMLSelectElement).value).toBe("3");
      // No account was preselected.
      expect((await findAccountSelect()).value).toBe("");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(screen.queryByText(MISMATCH_NOTE)).toBeNull());
    });

    it("prefills an untouched form for a non-fitting saved mapping, and Apply mapping clears the line", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, "other|header");
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      await screen.findByLabelText("Date column");
      expect(screen.queryByText(MISMATCH_NOTE)).toBeNull();
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      expect(await screen.findByText(MISMATCH_NOTE)).toBeTruthy();
      expect((screen.getByLabelText("Amount column") as HTMLSelectElement).value).toBe("3");
      expect(document.querySelector(".statements-lines")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      expect(screen.queryByText(MISMATCH_NOTE)).toBeNull();
      expect(fold().open).toBe(false);
    });

    it("keeps an edited form when an account with a non-fitting saved mapping is chosen", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, "other|header");
      const spy = vi.spyOn(t.repos.statements, "getCsvProfile");
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      await screen.findByLabelText("Date column");
      await user.selectOptions(screen.getByLabelText("Date column"), "Description");
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await waitFor(() => expect(spy).toHaveBeenCalledWith(checking.id));
      await spy.mock.results[0]?.value;
      await new Promise((r) => setTimeout(r, 20));
      expect((screen.getByLabelText("Date column") as HTMLSelectElement).value).toBe("1");
      expect((screen.getByLabelText("Amount column") as HTMLSelectElement).value).toBe("");
      expect(screen.queryByText(MISMATCH_NOTE)).toBeNull();
      spy.mockRestore();
    });

    it("opens a fresh mapping card for the next file even when the last one was closed by hand", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, "", { has_header: false });
      renderPage();
      await choose(user, "csv/no-header.csv");
      await screen.findByLabelText("Date column");
      await user.click(screen.getByText("Column mapping"));
      expect(fold().open).toBe(false);
      await changeFile(user, "csv/bank-signed.csv");
      await screen.findByText("bank-signed.csv");
      await waitFor(() => expect(screen.getByText(MISMATCH_NOTE)).toBeTruthy());
      expect(fold().open).toBe(true);
      expect(screen.getByRole("button", { name: "Apply mapping" })).toBeTruthy();
    });

    it("leaves the form empty and the delimiter alone when a saved mapping needs columns the file lacks", async () => {
      const user = userEvent.setup();
      // Split with ";" the bank file has one column, so the saved columns do not exist.
      await seedProfile(checking.id, "other|header", { delimiter: ";" });
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      await screen.findByLabelText("Date column");
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      expect(await screen.findByText(MISMATCH_NOTE)).toBeTruthy();
      expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(",");
      expect((screen.getByLabelText("Amount column") as HTMLSelectElement).value).toBe("");
      expect(
        within(screen.getByRole("table", { name: "CSV preview" })).getAllByRole("columnheader"),
      ).toHaveLength(4);
    });

    it("does the same when the saved mapping is found on file open", async () => {
      const user = userEvent.setup();
      await seedProfile(checking.id, "", { has_header: false, delimiter: ";" });
      renderPage();
      await choose(user, "csv/bank-signed.csv");
      expect(await screen.findByText(MISMATCH_NOTE)).toBeTruthy();
      expect((screen.getByLabelText("Delimiter") as HTMLSelectElement).value).toBe(",");
      expect((screen.getByLabelText("Amount column") as HTMLSelectElement).value).toBe("");
      expect((await findAccountSelect()).value).toBe("");
    });

    describe("with a header row shorter than the data rows", () => {
      // The fourth column has no header cell; the saved mapping reads it as the memo.
      const SHORT_HEADER_CSV =
        "Date,Description,Amount\n" +
        "03/02/2031,Maple Bakery,-12.50,birthday cake\n" +
        "03/05/2031,Harbor Refund,40.00,returned lamp\n";
      const seedShortHeader = () =>
        seedProfile(checking.id, "date|description|amount", {
          memo_column: 3,
          amount: { kind: "signed", column: 2 },
        });

      function renderShortHeader() {
        render(
          <StatementsPage
            repos={t.repos}
            pickStatementPath={async () => nextPath}
            readFile={async () => new TextEncoder().encode(SHORT_HEADER_CSV)}
          />,
        );
      }

      async function expectApplied() {
        await waitFor(() => expect(lineRows()).toHaveLength(2));
        expect((screen.getByLabelText("Memo column") as HTMLSelectElement).value).toBe("3");
        expect(screen.queryByText(MISMATCH_NOTE)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        expect((await findAccountSelect()).selectedOptions[0]?.textContent).toBe("Checking Q");
      }

      it("applies a fitting saved mapping that reads the extra column on file open", async () => {
        const user = userEvent.setup();
        await seedShortHeader();
        renderShortHeader();
        await choose(user, "csv/short-header.csv");
        await expectApplied();
      });

      it("applies a fitting saved mapping that reads the extra column on account choice", async () => {
        const user = userEvent.setup();
        renderShortHeader();
        await choose(user, "csv/short-header.csv");
        await screen.findByLabelText("Date column");
        expect(document.querySelector(".statements-lines")).toBeNull();
        // Saved only now, so opening the file could not apply it.
        await seedShortHeader();
        await user.selectOptions(await findAccountSelect(), "Checking Q");
        await expectApplied();
      });
    });

    it("drops a mapping reply for the earlier file once a newer file is on screen", async () => {
      const user = userEvent.setup();
      // The second file has its own fitting profile for Checking.
      await seedProfile(checking.id, "date|details|debit|credit", {
        delimiter: ";",
        date_format: "DD/MM/YYYY",
        description_column: 1,
        memo_column: null,
        amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
      });
      const slowFile = deferred<Uint8Array>();
      const slowReply = deferred<{
        header_signature: string;
        mapping: CsvMapping;
      } | null>();
      const spy = vi
        .spyOn(t.repos.statements, "getCsvProfile")
        .mockImplementation(() => slowReply.promise);
      render(
        <StatementsPage
          repos={t.repos}
          pickStatementPath={async () => nextPath}
          readFile={(path) =>
            path.endsWith("card-debit-credit.csv") ? slowFile.promise : readFile(path)
          }
        />,
      );
      await mapBankSigned(user);
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      await changeFile(user, "csv/card-debit-credit.csv");
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await waitFor(() => expect(spy).toHaveBeenCalled());
      slowFile.resolve(new Uint8Array(readFileSync(join(FIXTURES, "csv/card-debit-credit.csv"))));
      await waitFor(() => expect(screen.getByText("card-debit-credit.csv")).toBeTruthy());
      await waitFor(() => expect(lineRows()).toHaveLength(3));
      // The late reply carries the first file's mapping, which fits the first file's table.
      slowReply.resolve({
        header_signature: BANK_SIGNATURE,
        mapping: {
          delimiter: ",",
          has_header: true,
          date_column: 0,
          date_format: "MM/DD/YYYY",
          description_column: 1,
          memo_column: 2,
          amount: { kind: "signed", column: 3 },
          invert_sign: false,
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(lineRows()).toHaveLength(3);
      expect(screen.getByText("card-debit-credit.csv")).toBeTruthy();
      spy.mockRestore();
    });

    it("folds the mapping card once applied and reopens it when the mapping is edited", async () => {
      const user = userEvent.setup();
      renderPage();
      await mapBankSigned(user);
      expect(fold().open).toBe(true);
      expect(fold().querySelector("summary")?.textContent).toBe("Column mapping");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await waitFor(() => expect(lineRows()).toHaveLength(4));
      expect(fold().open).toBe(false);
      fold().open = true;
      await user.click(screen.getByLabelText("Invert sign"));
      expect(fold().open).toBe(true);
    });

    it("drops a rejected saved-mapping lookup for an account no longer chosen", async () => {
      const user = userEvent.setup();
      renderPage();
      await mapBankSigned(user);
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      const slow = deferred<null>();
      const spy = vi
        .spyOn(t.repos.statements, "getCsvProfile")
        .mockImplementation(async (id: number) => (id === checking.id ? slow.promise : null));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await user.selectOptions(accountSelect(), "Card Q");
      await screen.findByRole("button", { name: "Import 4 transactions" });
      slow.reject(new Error("late profile failure"));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(accountSelect().selectedOptions[0]?.textContent).toBe("Card Q");
      spy.mockRestore();
    });

    it("drops a slow failed file read once a newer file is open", async () => {
      const slow = deferred<Uint8Array>();
      const user = userEvent.setup();
      render(
        <StatementsPage
          repos={t.repos}
          pickStatementPath={async () => nextPath}
          readFile={(path) =>
            path.endsWith("slow.ofx") ? slow.promise : Promise.resolve(readFileSync(path))
          }
        />,
      );
      nextPath = join(FIXTURES, "ofx/slow.ofx");
      await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
      await choose(user, "ofx/checking-v1.ofx");
      await screen.findByText("5 transactions");
      slow.reject(new Error("slow disk failure"));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("checking-v1.ofx")).toBeTruthy();
    });

    it("shows only the second account's plan when the account is switched while planning", async () => {
      const gate = deferred();
      const original = t.repos.ledger.getAccount.bind(t.repos.ledger);
      const spy = vi.spyOn(t.repos.ledger, "getAccount").mockImplementation(async (id: number) => {
        if (id === checking.id) await gate.promise;
        return original(id);
      });
      const user = userEvent.setup();
      renderPage();
      await choose(user, "ofx/checking-v1.ofx");
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await user.selectOptions(accountSelect(), "Card Q");
      const importBtn = await screen.findByRole("button", { name: "Import 5 transactions" });
      gate.resolve();
      await new Promise((r) => setTimeout(r, 20));
      await user.click(importBtn);
      await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
      expect(await ledgerRows(card.id)).toHaveLength(5);
      expect(await ledgerRows(checking.id)).toHaveLength(0);
      spy.mockRestore();
    });

    it("keeps an edited payee when the accounts reload on reactivation", async () => {
      const user = userEvent.setup();
      const props = {
        repos: t.repos,
        pickStatementPath: async () => nextPath,
        readFile,
      };
      const { rerender } = render(<StatementsPage {...props} active />);
      await choose(user, "ofx/checking-v1.ofx");
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      const payee = (await screen.findByLabelText("Payee for line 1")) as HTMLInputElement;
      await user.clear(payee);
      await user.type(payee, "Edited Payee");
      const listSpy = vi.spyOn(t.repos.ledger, "listAccounts");
      rerender(<StatementsPage {...props} active={false} />);
      rerender(<StatementsPage {...props} active />);
      await waitFor(() => expect(listSpy).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect((screen.getByLabelText("Payee for line 1") as HTMLInputElement).value).toBe(
        "Edited Payee",
      );
      listSpy.mockRestore();
    });
  });

  describe("payees, categories and kept edits", () => {
    interface Entry {
      id: string;
      day: string;
      amount: string;
      name: string;
    }
    /** An invented OFX bank statement. */
    function ofx(entries: Entry[], balance = "500.00"): string {
      const rows = entries.map(
        (e) =>
          `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>203105${e.day}<TRNAMT>${e.amount}<FITID>${e.id}<NAME>${e.name}</STMTTRN>`,
      );
      return `OFXHEADER:100
DATA:OFXSGML

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><BANKID>000<ACCTID>INVENTED1<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST><DTSTART>20310501<DTEND>20310531
${rows.join("\n")}
</BANKTRANLIST>
<LEDGERBAL><BALAMT>${balance}<DTASOF>20310531</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
`;
    }
    const e = (id: string, day: string, amount: string, name: string): Entry => ({
      id,
      day,
      amount,
      name,
    });

    function renderText(text: string) {
      nextPath = "/invented/may.ofx";
      render(
        <ToastRegion>
          <StatementsPage
            repos={t.repos}
            pickStatementPath={async () => nextPath}
            readFile={async () => new TextEncoder().encode(text)}
          />
        </ToastRegion>,
      );
    }
    async function openIn(user: ReturnType<typeof userEvent.setup>, account: string) {
      await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
      await user.selectOptions(await findAccountSelect(), account);
      await screen.findByLabelText("Action for line 1");
    }
    const payeeOf = (n: number) => screen.getByLabelText(`Payee for line ${n}`) as HTMLInputElement;
    const categoryOf = (n: number) =>
      screen.getByLabelText(`Category for line ${n}`) as HTMLInputElement;
    const actionOf = (n: number) =>
      screen.getByLabelText(`Action for line ${n}`) as HTMLSelectElement;
    async function retype(
      user: ReturnType<typeof userEvent.setup>,
      field: HTMLInputElement,
      text: string,
    ) {
      await user.clear(field);
      await user.type(field, text);
    }
    async function accountNamed(name: string): Promise<LedgerAccount> {
      return (await t.repos.ledger.listAccounts()).find((a) => a.name === name)!;
    }
    async function addExpense(name: string, parent?: number) {
      return t.repos.ledger.insertAccount({
        name,
        type: "EXPENSE",
        parent_id: parent ?? (await sys("root_expense")).id,
      });
    }
    async function addPayee(name: string, category?: number): Promise<number> {
      const p = await t.repos.payees.insert({ name, default_category_id: category ?? null });
      return typeof p === "number" ? p : (p as { id: number }).id;
    }
    const payeeNames = async () =>
      (await t.repos.payees.list()).map((p) => p.name).sort((a, b) => a.localeCompare(b));

    it("fills in a near match, shows the statement text and posts to the existing payee", async () => {
      await addPayee("Larkspur Nursery", (await accountNamed("Groceries Q")).id);
      const user = userEvent.setup();
      renderText(ofx([e("N1", "04", "-31.10", "SQ *LARKSPUR NURSERY 4417")]));
      await openIn(user, "Checking Q");
      expect(payeeOf(1).value).toBe("Larkspur Nursery");
      const row = lineRows()[0];
      expect(within(row).getByText("Matched")).toBeTruthy();
      expect(within(row).getByText("SQ *LARKSPUR NURSERY 4417")).toBeTruthy();
      expect(categoryOf(1).value).toBe("Groceries Q");
      await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
      await screen.findByText(/^Imported 1, linked 0/);
      expect(await payeeNames()).toEqual(["Larkspur Nursery"]);
      const rows = await t.db.select<{ name: string }>(
        "SELECT p.name AS name FROM transactions t JOIN payees p ON p.id = t.payee_id",
        [],
      );
      expect(rows).toEqual([{ name: "Larkspur Nursery" }]);
      // Only a payee the user set is remembered.
      expect(await t.db.select("SELECT * FROM payee_aliases", [])).toHaveLength(0);
    });

    it("lists the candidates first and then the other payees, and remembers a chosen one", async () => {
      await addPayee("Brindle Books");
      await addPayee("Aster Cycles");
      await addPayee("Brindle Bakery");
      const user = userEvent.setup();
      renderText(ofx([e("N1", "04", "-12.00", "BRINDLE 88")]));
      await openIn(user, "Checking Q");
      expect(within(lineRows()[0]).getByText("New payee")).toBeTruthy();
      await user.click(payeeOf(1));
      const list = screen.getByRole("listbox", { name: "Payee for line 1 suggestions" });
      const groups = within(list).getAllByRole("group");
      expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Suggested", "All payees"]);
      const names = groups.map((g) =>
        within(g)
          .getAllByRole("option")
          .map((o) => o.textContent)
          .sort(),
      );
      expect(names).toEqual([["Brindle Bakery", "Brindle Books"], ["Aster Cycles"]]);
      await user.click(within(list).getByRole("option", { name: "Brindle Books" }));
      expect(payeeOf(1).value).toBe("Brindle Books");
      expect(within(lineRows()[0]).queryByText("New payee")).toBeNull();
      await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
      await screen.findByText(/^Imported 1, linked 0/);
      const aliases = await t.db.select<{ alias_key: string }>(
        "SELECT alias_key FROM payee_aliases",
        [],
      );
      expect(aliases.map((a) => a.alias_key)).toEqual(["brindle"]);
    });

    it("keeps payee, category, skip and direction edits when the account changes", async () => {
      // Last used between the two accounts: each one suggests the other.
      const pewter = await addPayee("Pewter Transfer");
      await postTransaction(t.repos.ledger, {
        date: "2031-01-01",
        payee_id: pewter,
        splits: [
          { account_id: checking.id, amount_cents: -7700 },
          { account_id: card.id, amount_cents: 7700 },
        ],
      });
      await addPayee("Juniper Gym", (await accountNamed("Groceries Q")).id);
      const user = userEvent.setup();
      renderText(
        ofx([
          e("A1", "01", "-10.00", "FERN CAFE"),
          e("A2", "02", "-20.00", "MOSS MARKET"),
          e("A3", "03", "-30.00", "REED RADIO"),
          e("A4", "04", "40.00", "SLATE STUDIO"),
          e("A5", "05", "-50.00", "PEWTER TRANSFER"),
        ]),
      );
      await openIn(user, "Checking Q");
      await retype(user, payeeOf(1), "Juniper Gym");
      await waitFor(() => expect(categoryOf(1).value).toBe("Groceries Q"));
      await pickCategory(user, 2, "Groceries Q");
      await user.selectOptions(actionOf(3), "Skip");
      await user.click(screen.getByRole("button", { name: "Switch line 4 to money out" }));
      await waitFor(() => expect(lineRows()[3].textContent).toContain("-$40.00"));
      expect(categoryOf(5).value).toBe("Card Q");

      const check = async () => {
        await screen.findByLabelText("Action for line 1");
        expect(payeeOf(1).value).toBe("Juniper Gym");
        expect(categoryOf(1).value).toBe("Groceries Q");
        expect(payeeOf(2).value).toBe("MOSS MARKET");
        expect(categoryOf(2).value).toBe("Groceries Q");
        expect(actionOf(3).value).toBe("ignore");
        expect(lineRows()[3].textContent).toContain("-$40.00");
        expect(lineRows()[3].textContent).toContain("Money out");
      };
      await user.selectOptions(accountSelect(), "Card Q");
      await check();
      expect(categoryOf(5).value).toBe("Checking Q");

      // Through "Choose an account…" and back.
      await user.selectOptions(accountSelect(), "Choose an account…");
      expect(screen.queryByLabelText("Action for line 1")).toBeNull();
      await user.selectOptions(accountSelect(), "Checking Q");
      await check();
      expect(categoryOf(5).value).toBe("Card Q");

      await user.click(screen.getByRole("button", { name: "Import 4 transactions" }));
      await screen.findByText(/^Imported 4, linked 0, skipped 1/);
      expect((await ledgerRows(checking.id)).map((r) => r.amount_cents)).toEqual([
        -7700, -1000, -2000, -4000, -5000,
      ]);
    });

    it("says how many categories were cleared when they are the new account", async () => {
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      await pickCategory(user, 1, "Card Q");
      await user.selectOptions(accountSelect(), "Card Q");
      expect(await screen.findByText(/^1 category was cleared/)).toBeTruthy();
      expect(categoryOf(1).value.toLowerCase()).toContain("uncategorized");
    });

    it("clears the edits for a new file", async () => {
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      await retype(user, payeeOf(1), "Kept Not");
      await user.click(screen.getByRole("button", { name: "Switch line 1 to money in" }));
      await user.click(screen.getByRole("button", { name: "Change file…" }));
      await waitFor(() => expect(accountSelect().value).toBe(""));
      await user.selectOptions(accountSelect(), "Checking Q");
      await screen.findByLabelText("Action for line 1");
      expect(payeeOf(1).value).toBe("FERN CAFE");
      expect(lineRows()[0].textContent).toContain("Money out");
    });

    it("groups the categories, filters by a parent name and offers no new category", async () => {
      const pets = await addExpense("Pets Q");
      await addExpense("Vet Q", pets.id);
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await t.repos.ledger.insertAccount({
        name: "Royalties Q",
        type: "INCOME",
        parent_id: (await t.repos.ledger.getSystemAccount("root_income"))!.id,
      });
      cleanup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      const list = await openCategories(user, 1);
      const income = within(list).getByRole("group", { name: "Income" });
      expect(within(income).getByRole("option", { name: "Royalties Q" })).toBeTruthy();
      await retype(user, categoryOf(1), "pets");
      const shown = () =>
        within(screen.getByRole("listbox", { name: "Category for line 1 suggestions" }));
      const labels = shown()
        .getAllByRole("option")
        .map((o) => o.textContent ?? "");
      expect(labels.some((l) => l.startsWith("Vet Q"))).toBe(true);
      expect(labels.some((l) => l.startsWith("Royalties Q"))).toBe(false);
      await retype(user, categoryOf(1), "No Such Thing");
      expect(shown().queryAllByRole("option")).toHaveLength(0);
      expect(screen.queryByText(/^Create “/)).toBeNull();
    });

    it("applies an edit to similar lines only after the click and leaves set lines alone", async () => {
      await addPayee("Olive Press", (await accountNamed("Groceries Q")).id);
      const hobby = await addExpense("Hobby Q");
      const user = userEvent.setup();
      renderText(
        ofx([
          e("A1", "01", "-10.00", "QUARTZ MINERALS 11"),
          e("A2", "02", "-20.00", "QUARTZ MINERALS 22"),
          e("A3", "03", "-30.00", "QUARTZ MINERALS 33"),
          e("A4", "04", "-40.00", "TIDAL GLASS"),
        ]),
      );
      await openIn(user, "Checking Q");
      expect(screen.queryByRole("button", { name: /^Apply to/ })).toBeNull();
      await retype(user, payeeOf(2), "Own Choice");
      await pickCategory(user, 3, hobby.name);
      await retype(user, payeeOf(1), "Olive Press");
      const button = within(lineRows()[0]).getByRole("button", {
        name: "Apply to 1 similar line",
      });
      expect(payeeOf(3).value).toBe("QUARTZ MINERALS 33");
      await user.click(button);
      expect(payeeOf(3).value).toBe("Olive Press");
      // The category the user set stays; the payee they set on line 2 too.
      expect(categoryOf(3).value).toBe("Hobby Q");
      expect(payeeOf(2).value).toBe("Own Choice");
      expect(payeeOf(4).value).toBe("TIDAL GLASS");
      expect(within(lineRows()[0]).queryByRole("button", { name: /^Apply to/ })).toBeNull();
    });

    it("refreshes the suggested category of similar lines that got the payee", async () => {
      await addPayee("Olive Press", (await accountNamed("Groceries Q")).id);
      const user = userEvent.setup();
      renderText(
        ofx([
          e("A1", "01", "-10.00", "QUARTZ MINERALS 11"),
          e("A2", "02", "-20.00", "QUARTZ MINERALS 22"),
        ]),
      );
      await openIn(user, "Checking Q");
      await retype(user, payeeOf(1), "Olive Press");
      await user.click(screen.getByRole("button", { name: "Apply to 1 similar line" }));
      await waitFor(() => expect(categoryOf(2).value).toBe("Groceries Q"));
      await user.click(screen.getByRole("button", { name: "Import 2 transactions" }));
      await screen.findByText(/^Imported 2, linked 0/);
      expect(await t.db.select("SELECT * FROM payee_aliases", [])).toHaveLength(1);
    });

    it("does not change a category the user set when a payee is chosen", async () => {
      await addPayee("Olive Press", (await accountNamed("Groceries Q")).id);
      await addExpense("Hobby Q");
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      await pickCategory(user, 1, "Hobby Q");
      await retype(user, payeeOf(1), "Olive Press");
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(categoryOf(1).value).toBe("Hobby Q");
    });

    it("ignores a late category reply for an older payee choice or an earlier account", async () => {
      const slow = await addPayee("Slow Orchard", (await accountNamed("Groceries Q")).id);
      const hobby = await addExpense("Hobby Q");
      await addPayee("Quick Orchard", hobby.id);
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      const gates: Array<() => void> = [];
      const original = t.repos.statements.lastCounterparts.bind(t.repos.statements);
      const spy = vi
        .spyOn(t.repos.statements, "lastCounterparts")
        .mockImplementation(async (ids, account) => {
          if (ids.includes(slow) && account === checking.id) {
            await new Promise<void>((r) => gates.push(r));
          }
          return original(ids, account);
        });
      const settle = () =>
        act(async () => {
          gates.splice(0).forEach((open) => open());
          await new Promise((r) => setTimeout(r, 20));
        });

      await retype(user, payeeOf(1), "Slow Orchard");
      await waitFor(() => expect(gates).toHaveLength(1));
      await retype(user, payeeOf(1), "Quick Orchard");
      await waitFor(() => expect(categoryOf(1).value).toBe("Hobby Q"));
      await settle();
      expect(categoryOf(1).value).toBe("Hobby Q");

      // On the card the payee's own category is the card, so only the late reply could set it.
      await t.db.execute("UPDATE payees SET default_category_id = ? WHERE id = ?", [card.id, slow]);
      await retype(user, payeeOf(1), "Slow Orchard");
      await waitFor(() => expect(gates).toHaveLength(1));
      await user.selectOptions(accountSelect(), "Card Q");
      await screen.findByLabelText("Action for line 1");
      await settle();
      expect(payeeOf(1).value).toBe("Slow Orchard");
      expect(categoryOf(1).value.toLowerCase()).toContain("uncategorized");
      spy.mockRestore();
    });

    it("shows the import result as a dismissible message and lets page errors be dismissed", async () => {
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      const failing = vi
        .spyOn(t.repos.statements, "commitImport")
        .mockRejectedValueOnce(new Error("invented failure"));
      await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
      const alert = await screen.findByRole("alert");
      await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByRole("alert")).toBeNull();
      failing.mockRestore();
      await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
      const toast = (await screen.findByText(/^Imported 1, linked 0/)).closest(
        ".ui-toast-region .ui-toast",
      );
      expect(toast).not.toBeNull();
      const archived = await screen.findByText("Archived to /archive/statements/file");
      expect(archived.closest(".ui-toast-region .ui-toast")).not.toBeNull();
      await user.click(within(toast as HTMLElement).getByRole("button", { name: "Dismiss" }));
      expect(screen.queryByText(/^Imported 1, linked 0/)).toBeNull();
    });

    it("drops another payee's category when the typed name goes on to a new payee", async () => {
      await addPayee("Fern", (await accountNamed("Groceries Q")).id);
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "QUARTZ MINERALS")]));
      await openIn(user, "Checking Q");
      const before = categoryOf(1).value;
      await retype(user, payeeOf(1), "Fern");
      await waitFor(() => expect(categoryOf(1).value).toBe("Groceries Q"));
      await user.type(payeeOf(1), "dale Motors");
      expect(payeeOf(1).value).toBe("Ferndale Motors");
      await waitFor(() => expect(categoryOf(1).value).toBe(before));
      expect(before).not.toBe("Groceries Q");
      expect(screen.queryByText("(payee default)")).toBeNull();
    });

    it("keeps a category the user set when the payee becomes a new one", async () => {
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "QUARTZ MINERALS")]));
      await openIn(user, "Checking Q");
      await pickCategory(user, 1, "Groceries Q");
      await retype(user, payeeOf(1), "Ferndale Motors");
      expect(categoryOf(1).value).toBe("Groceries Q");
    });

    it("keeps Import off while the plan is made again for a switched line", async () => {
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      const original = t.repos.statements.listLineRecords.bind(t.repos.statements);
      let open: () => void = () => {};
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const spy = vi
        .spyOn(t.repos.statements, "listLineRecords")
        .mockImplementation(async (...args) => {
          await gate;
          return original(...args);
        });
      const button = screen.getByRole("button", {
        name: "Import 1 transaction",
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      await user.click(screen.getByRole("button", { name: "Switch line 1 to money in" }));
      await waitFor(() => expect(spy).toHaveBeenCalled());
      expect(button.disabled).toBe(true);
      await act(async () => open());
      await waitFor(() => expect(button.disabled).toBe(false));
      await user.click(button);
      await screen.findByText(/^Imported 1, linked 0/);
      expect((await ledgerRows(checking.id)).map((r) => r.amount_cents)).toEqual([1000]);
      spy.mockRestore();
    });

    it("keeps Import off until the category of a chosen payee is known", async () => {
      await addPayee("Slow Orchard", (await accountNamed("Groceries Q")).id);
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      const original = t.repos.statements.lastCounterparts.bind(t.repos.statements);
      let open: () => void = () => {};
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const spy = vi
        .spyOn(t.repos.statements, "lastCounterparts")
        .mockImplementation(async (...args) => {
          await gate;
          return original(...args);
        });
      const button = screen.getByRole("button", {
        name: "Import 1 transaction",
      }) as HTMLButtonElement;
      await retype(user, payeeOf(1), "Slow Orchard");
      await waitFor(() => expect(spy).toHaveBeenCalled());
      expect(button.disabled).toBe(true);
      await act(async () => open());
      await waitFor(() => expect(button.disabled).toBe(false));
      expect(categoryOf(1).value).toBe("Groceries Q");
      spy.mockRestore();
    });

    it("links instead of importing when a switched line matches another transaction", async () => {
      const other = (await accountNamed("Groceries Q")).id;
      for (const cents of [-1000, 1000]) {
        await postTransaction(t.repos.ledger, {
          date: "2031-05-01",
          splits: [
            { account_id: checking.id, amount_cents: cents },
            { account_id: other, amount_cents: -cents },
          ],
        });
      }
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      expect(actionOf(1).value).toBe("link");
      await user.selectOptions(actionOf(1), "Import");
      await user.click(screen.getByRole("button", { name: "Switch line 1 to money in" }));
      await waitFor(() => expect(actionOf(1).value).toBe("link"));
      await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
      await screen.findByText(/^Imported 0, linked 1/);
      expect(await ledgerRows(checking.id)).toHaveLength(2);
    });

    it("plans again after an undo while the file is open", async () => {
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
      await openIn(user, "Checking Q");
      await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
      await screen.findByText(/^Imported 1, linked 0/);
      await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
      await screen.findByRole("button", { name: "Import 0 transactions" });
      expect(screen.getByText("Already imported")).toBeTruthy();
      await user.click(await screen.findByRole("button", { name: "Undo" }));
      await user.click(screen.getByRole("button", { name: "Undo import" }));
      const again = await screen.findByRole("button", { name: "Import 1 transaction" });
      expect((again as HTMLButtonElement).disabled).toBe(false);
      expect(screen.queryByText("Already imported")).toBeNull();
    });

    it("saves skips when every line is set to Skip", async () => {
      const user = userEvent.setup();
      renderText(
        ofx([e("A1", "01", "-10.00", "FERN CAFE"), e("A2", "02", "-20.00", "MOSS MARKET")]),
      );
      await openIn(user, "Checking Q");
      await user.selectOptions(actionOf(1), "Skip");
      expect(screen.getByRole("button", { name: "Import 1 transaction" })).toBeTruthy();
      await user.selectOptions(actionOf(2), "Skip");
      await user.click(screen.getByRole("button", { name: "Save 2 skipped lines" }));
      await screen.findByText(/^Imported 0, linked 0, skipped 2/);
      await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
      await screen.findByRole("button", { name: "Import 0 transactions" });
      expect(screen.getAllByText("Skipped before")).toHaveLength(2);
    });

    it("records a statement that has only a balance and offers Reconcile", async () => {
      const user = userEvent.setup();
      nextPath = "/invented/may.ofx";
      render(
        <StatementsPage
          repos={t.repos}
          onReconcile={onReconcile}
          pickStatementPath={async () => nextPath}
          readFile={async () => new TextEncoder().encode(ofx([]))}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await user.click(await screen.findByRole("button", { name: "Record statement balance" }));
      await screen.findByText(/^Imported 0, linked 0, skipped 0/);
      expect(screen.getByRole("button", { name: "Reconcile Checking Q" })).toBeTruthy();
    });

    it("says why the button is off when no line is left and there is no balance", async () => {
      const user = userEvent.setup();
      const open = async () => {
        await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
        await user.selectOptions(await findAccountSelect(), "Checking Q");
      };
      renderText(
        ofx([e("A1", "01", "-10.00", "FERN CAFE")]).replace(/<LEDGERBAL>.*<\/LEDGERBAL>\n/, ""),
      );
      await open();
      await user.click(await screen.findByRole("button", { name: "Import 1 transaction" }));
      await screen.findByText(/^Imported 1, linked 0/);
      await open();
      const reason = await screen.findByText("Every line was imported or skipped before.");
      const button = document.querySelector(".statements-commit button") as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-describedby")).toBe(reason.id);
    });

    it("never gives a new payee the category of the payee the line matched", async () => {
      await addPayee("Larkspur Nursery", (await accountNamed("Groceries Q")).id);
      const user = userEvent.setup();
      renderText(ofx([e("A1", "01", "-10.00", "SQ *LARKSPUR NURSERY 4417")]));
      await openIn(user, "Checking Q");
      expect(categoryOf(1).value).toBe("Groceries Q");
      await retype(user, payeeOf(1), "Larkspur Lumber");
      await waitFor(() => expect(categoryOf(1).value).toBe("Uncategorized"));
      expect(screen.queryByText("(payee default)")).toBeNull();
      // Nor when the next account's plan suggests that payee's category again.
      await user.selectOptions(accountSelect(), "Card Q");
      await screen.findByLabelText("Action for line 1");
      expect(payeeOf(1).value).toBe("Larkspur Lumber");
      expect(categoryOf(1).value).toBe("Uncategorized");
    });

    it("shows the import result for 10 seconds", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
        renderText(ofx([e("A1", "01", "-10.00", "FERN CAFE")]));
        await openIn(user, "Checking Q");
        await user.click(screen.getByRole("button", { name: "Import 1 transaction" }));
        await screen.findByText(/^Imported 1, linked 0/);
        await screen.findByText("Archived to /archive/statements/file");
        await act(async () => vi.advanceTimersByTime(8500));
        expect(screen.getByText(/^Imported 1, linked 0/)).toBeTruthy();
        expect(screen.getByText("Archived to /archive/statements/file")).toBeTruthy();
        await act(async () => vi.advanceTimersByTime(1600));
        expect(screen.queryByText(/^Imported 1, linked 0/)).toBeNull();
        expect(screen.queryByText("Archived to /archive/statements/file")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a switched direction when a CSV mapping is applied again", async () => {
      const csv =
        "Date,Description,Amount\n05/01/2031,Fern Cafe,10.00\n05/02/2031,Moss Market,20.00\n";
      const user = userEvent.setup();
      nextPath = "/invented/may.csv";
      render(
        <StatementsPage
          repos={t.repos}
          pickStatementPath={async () => nextPath}
          readFile={async () => new TextEncoder().encode(csv)}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
      await user.selectOptions(await screen.findByLabelText("Date column"), "Date");
      await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
      await user.selectOptions(screen.getByLabelText("Description column"), "Description");
      await user.selectOptions(screen.getByLabelText("Amount column"), "Amount");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await screen.findByLabelText("Action for line 1");
      expect(screen.getByText(/whether money came in or went out on 2 lines/)).toBeTruthy();
      expect(screen.getAllByText("Check direction")).toHaveLength(2);

      await retype(user, payeeOf(1), "Mine");
      await user.click(screen.getByRole("button", { name: "Switch line 1 to money out" }));
      await waitFor(() => expect(lineRows()[0].textContent).toContain("-$10.00"));
      expect(payeeOf(1).value).toBe("Mine");
      expect(screen.getAllByText("Check direction")).toHaveLength(1);
      // Switched back, the line is still one the user decided.
      await user.click(screen.getByRole("button", { name: "Switch line 1 to money in" }));
      await waitFor(() => expect(lineRows()[0].textContent).not.toContain("-$10.00"));
      expect(screen.getByText(/whether money came in or went out on 1 line\./)).toBeTruthy();
      expect(screen.getAllByText("Check direction")).toHaveLength(1);
      await user.click(screen.getByRole("button", { name: "Switch line 1 to money out" }));
      await waitFor(() => expect(lineRows()[0].textContent).toContain("-$10.00"));

      // Inverted, every key and sign changes; the direction the user set still holds.
      await user.click(screen.getByLabelText("Invert sign"));
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await screen.findByLabelText("Action for line 1");
      expect(payeeOf(1).value).toBe("Mine");
      expect(lineRows()[0].textContent).toContain("-$10.00");
      expect(lineRows()[1].textContent).toContain("-$20.00");
      await user.click(screen.getByLabelText("Invert sign"));
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await screen.findByLabelText("Action for line 1");
      expect(lineRows()[0].textContent).toContain("-$10.00");
      expect(lineRows()[1].textContent).not.toContain("-$20.00");
    });
  });

  describe("check number column", () => {
    const CHECK_CSV =
      "Date,Description,Check No,Amount\n" +
      "03/02/2031,Maple Bakery,0012,-12.50\n" +
      "03/05/2031,Harbor Refund,,40.00\n";
    const SIGNATURE = "date|description|check no|amount";
    const MAPPING_BASE = {
      delimiter: ",",
      has_header: true,
      date_column: 0,
      date_format: "MM/DD/YYYY",
      description_column: 1,
      memo_column: null,
      amount: { kind: "signed", column: 3 },
      invert_sign: false,
    };

    function renderInline(csv = CHECK_CSV) {
      render(
        <StatementsPage
          repos={t.repos}
          pickStatementPath={async () => nextPath}
          readFile={async () => new TextEncoder().encode(csv)}
        />,
      );
    }
    const checkSelect = () => screen.getByLabelText("Check number column") as HTMLSelectElement;
    async function seed(mapping: Record<string, unknown>, signature = SIGNATURE) {
      await t.db.execute(
        "INSERT INTO csv_profiles (account_id, header_signature, mapping_json) VALUES (?, ?, ?)",
        [checking.id, signature, JSON.stringify(mapping)],
      );
    }
    async function mapColumns(user: ReturnType<typeof userEvent.setup>) {
      await user.selectOptions(screen.getByLabelText("Date column"), "Date");
      await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
      await user.selectOptions(screen.getByLabelText("Description column"), "Description");
      await user.selectOptions(screen.getByLabelText("Amount column"), "Amount");
    }

    it("preselects a header that looks like a check number column, and the user can clear it", async () => {
      const user = userEvent.setup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      expect(checkSelect().value).toBe("2");
      await user.selectOptions(checkSelect(), "(none)");
      expect(checkSelect().value).toBe("");
      // A later edit does not bring the preselection back.
      await user.click(screen.getByLabelText("Invert sign"));
      expect(checkSelect().value).toBe("");
    });

    it("shows the number in the review table with its zeros, and stores it", async () => {
      const user = userEvent.setup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      await mapColumns(user);
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await screen.findByLabelText("Action for line 1");
      expect(lineRows()[0].textContent).toContain("0012");
      await user.click(await screen.findByRole("button", { name: /^Import \d+ transactions?$/ }));
      await waitFor(async () => {
        const rows = await t.db.select<{ check_number: string | null }>(
          "SELECT check_number FROM transactions ORDER BY date",
        );
        expect(rows).toEqual([{ check_number: "0012" }, { check_number: null }]);
      });
      const [profile] = await t.db.select<{ mapping_json: string }>(
        "SELECT mapping_json FROM csv_profiles",
      );
      expect(JSON.parse(profile.mapping_json).check_column).toBe(2);
    });

    it("saves the choice of (none) and does not preselect it again", async () => {
      const user = userEvent.setup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      await mapColumns(user);
      await user.selectOptions(checkSelect(), "(none)");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await user.click(await screen.findByRole("button", { name: /^Import \d+ transactions?$/ }));
      await waitFor(async () => {
        const rows = await t.db.select<{ mapping_json: string }>(
          "SELECT mapping_json FROM csv_profiles",
        );
        expect(JSON.parse(rows[0].mapping_json).check_column).toBeNull();
      });
      cleanup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      await waitFor(() => expect(lineRows()).toHaveLength(2));
      expect(checkSelect().value).toBe("");
    });

    it("preselects for a saved mapping without the field, on opening a file", async () => {
      const user = userEvent.setup();
      await seed(MAPPING_BASE);
      renderInline();
      await choose(user, "csv/inline.csv");
      await waitFor(() => expect(lineRows()).toHaveLength(2));
      expect(checkSelect().value).toBe("2");
      // The preview rows come first; check numbers show once the import plan has loaded.
      await waitFor(() => expect(lineRows()[0].textContent).toContain("0012"));
    });

    it("preselects for a saved mapping without the field, on choosing the account", async () => {
      const user = userEvent.setup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      expect(document.querySelector(".statements-lines")).toBeNull();
      await seed(MAPPING_BASE);
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await waitFor(() => expect(lineRows()).toHaveLength(2));
      expect(checkSelect().value).toBe("2");
    });

    it("never preselects over a saved null", async () => {
      const user = userEvent.setup();
      await seed({ ...MAPPING_BASE, check_column: null });
      renderInline();
      await choose(user, "csv/inline.csv");
      await waitFor(() => expect(lineRows()).toHaveLength(2));
      expect(checkSelect().value).toBe("");
      expect(lineRows()[0].textContent).not.toContain("0012");
    });

    it("preselects only while the first row is a header", async () => {
      const user = userEvent.setup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      expect(checkSelect().value).toBe("2");
      await user.click(screen.getByLabelText("First row is a header"));
      expect(checkSelect().value).toBe("");
      await user.click(screen.getByLabelText("First row is a header"));
      expect(checkSelect().value).toBe("2");
    });

    it("clears the check column when its column is chosen for another field", async () => {
      const user = userEvent.setup();
      renderInline();
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      expect(checkSelect().value).toBe("2");
      await user.selectOptions(screen.getByLabelText("Memo column"), "Check No");
      expect(checkSelect().value).toBe("");
      // The user chose the check column explicitly: choosing it elsewhere clears it too.
      await user.selectOptions(screen.getByLabelText("Memo column"), "(none)");
      await user.selectOptions(checkSelect(), "Check No");
      expect(checkSelect().value).toBe("2");
      await user.selectOptions(screen.getByLabelText("Description column"), "Check No");
      expect(checkSelect().value).toBe("");
    });

    it("preselects in a later file after a mapping saved without any check column choice", async () => {
      const user = userEvent.setup();
      let csv = "Date,Description,Amount\n03/02/2031,Maple Bakery,-12.50\n";
      render(
        <StatementsPage
          repos={t.repos}
          pickStatementPath={async () => nextPath}
          readFile={async () => new TextEncoder().encode(csv)}
        />,
      );
      await choose(user, "csv/inline.csv");
      await screen.findByLabelText("Date column");
      await user.selectOptions(screen.getByLabelText("Date column"), "Date");
      await user.selectOptions(screen.getByLabelText("Date format"), "MM/DD/YYYY");
      await user.selectOptions(screen.getByLabelText("Description column"), "Description");
      await user.selectOptions(screen.getByLabelText("Amount column"), "Amount");
      await user.click(screen.getByRole("button", { name: "Apply mapping" }));
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await user.click(await screen.findByRole("button", { name: /^Import \d+ transactions?$/ }));
      await waitFor(async () => {
        const rows = await t.db.select<{ mapping_json: string }>(
          "SELECT mapping_json FROM csv_profiles",
        );
        expect(rows).toHaveLength(1);
        // Nothing was chosen, so the saved mapping has no check column field at all.
        expect("check_column" in JSON.parse(rows[0].mapping_json)).toBe(false);
      });
      cleanup();
      csv = "Date,Description,Amount,Check No\n03/02/2031,Maple Bakery,-12.50,0012\n";
      render(
        <StatementsPage
          repos={t.repos}
          pickStatementPath={async () => nextPath}
          readFile={async () => new TextEncoder().encode(csv)}
        />,
      );
      await choose(user, "csv/inline2.csv");
      await screen.findByLabelText("Date column");
      await user.selectOptions(await findAccountSelect(), "Checking Q");
      await waitFor(() => expect(checkSelect().value).toBe("3"));
    });
  });
});
