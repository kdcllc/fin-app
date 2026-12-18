// @vitest-environment jsdom
/**
 * Embedded mode of the statement, bills-workbook and QuickBooks importers (goal
 * one-import-screen, task 02): inside the Import page each importer reads the paths that page
 * chose without a click, hides its own header and picker, and reports its stage once per change.
 * Every file, name and amount below is invented.
 */
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ImportStage, LedgerAccount, QuickbooksFileInput } from "../src/core";
import { ImportPage } from "../src/pages/ImportPage";
import { QuickBooksPage } from "../src/pages/QuickBooksPage";
import { StatementsPage } from "../src/pages/StatementsPage";
import { StatementImportHistory } from "../src/pages/statements/StatementImportHistory";
import type { EmbeddedImporterProps } from "../src/pages/import-hub/embedded";
import type { RawWorkbookPayload } from "../src/xlsx-reader";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/invented/file",
    sha256: "b".repeat(64),
    deduplicated: false,
  })),
}));

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  cleanup();
  t.close();
});

/** An embedded prop set whose callbacks record what the importer reported. */
function embeddedProps(paths: string[]) {
  const stages: ImportStage[] = [];
  const busy: boolean[] = [];
  const props: EmbeddedImporterProps = {
    paths,
    onStageChange: (stage) => stages.push(stage),
    onBusyChange: (value) => busy.push(value),
  };
  return { props, stages, busy };
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

function ofx(
  acctId: string,
  lines: Array<{ fitid: string; date: string; amount: string; name: string }>,
) {
  const trns = lines
    .map(
      (l) =>
        `<STMTTRN>\n<TRNTYPE>${l.amount.startsWith("-") ? "DEBIT" : "CREDIT"}\n<DTPOSTED>${l.date}120000\n<TRNAMT>${l.amount}\n<FITID>${l.fitid}\n<NAME>${l.name}\n</STMTTRN>`,
    )
    .join("\n");
  return [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:102",
    "SECURITY:NONE",
    "ENCODING:USASCII",
    "CHARSET:1252",
    "COMPRESSION:NONE",
    "OLDFILEUID:NONE",
    "NEWFILEUID:NONE",
    "",
    "<OFX>",
    "<BANKMSGSRSV1>",
    "<STMTTRNRS>",
    "<TRNUID>1",
    "<STATUS><CODE>0<SEVERITY>INFO</STATUS>",
    "<STMTRS>",
    "<CURDEF>USD",
    "<BANKACCTFROM>",
    "<BANKID>111000999",
    `<ACCTID>${acctId}`,
    "<ACCTTYPE>CHECKING",
    "</BANKACCTFROM>",
    "<BANKTRANLIST>",
    "<DTSTART>20250301000000",
    "<DTEND>20250331000000",
    trns,
    "</BANKTRANLIST>",
    "</STMTRS>",
    "</STMTTRNRS>",
    "</BANKMSGSRSV1>",
    "</OFX>",
    "",
  ].join("\n");
}

const STATEMENT_FILES: Record<string, string> = {
  "/in/maple-march.ofx": ofx("55501234", [
    { fitid: "M1", date: "20250304", amount: "-23.45", name: "Juniper Grocer" },
    { fitid: "M2", date: "20250311", amount: "+410.00", name: "Pinecone Payroll" },
  ]),
  "/in/birch-april.ofx": ofx("55509876", [
    { fitid: "B1", date: "20250402", amount: "-7.10", name: "Thistle Cafe" },
  ]),
};

describe("StatementsPage embedded", () => {
  let checking: LedgerAccount;
  let readFile: ReturnType<typeof vi.fn<(path: string) => Promise<Uint8Array>>>;
  let pickStatementPath: ReturnType<typeof vi.fn<() => Promise<string | null>>>;

  beforeEach(async () => {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    if (root === null) throw new Error("missing root_asset");
    checking = await t.repos.ledger.insertAccount({
      name: "Maple Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: root.id,
    });
    readFile = vi.fn(async (path: string) => {
      if (path === "/in/unreadable.ofx") throw new Error("invented read failure");
      const text = STATEMENT_FILES[path];
      if (text === undefined) throw new Error(`no invented file at ${path}`);
      return new TextEncoder().encode(text);
    });
    pickStatementPath = vi.fn(async () => null);
  });

  function lineRows(): HTMLElement[] {
    const table = document.querySelector(".statements-lines") as HTMLElement;
    return within(table).getAllByRole("row").slice(1);
  }

  it("reads paths[0] without a click, hides its own chrome and reports check, review, done once each", async () => {
    const user = userEvent.setup();
    const { props, stages, busy } = embeddedProps(["/in/maple-march.ofx"]);
    const ownBusy = vi.fn();
    const { container } = render(
      <StatementsPage
        repos={t.repos}
        readFile={readFile}
        pickStatementPath={pickStatementPath}
        onBusyChange={ownBusy}
        embedded={props}
      />,
    );

    // Reading starts from paths without any click.
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/in/maple-march.ofx"));
    await screen.findByText("Juniper Grocer");
    expect(lineRows()).toHaveLength(2);
    expect(pickStatementPath).not.toHaveBeenCalled();

    // No page header, no own picker card, no import history.
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose statement file…" })).toBeNull();
    expect(screen.queryByRole("table", { name: "Import history" })).toBeNull();
    const root = container.querySelector("section") as HTMLElement;
    expect(root.classList.contains("statements-page")).toBe(true);
    expect(root.classList.contains("page")).toBe(false);

    // Waiting for the account is the check stage.
    expect(stages).toEqual(["check"]);
    await user.selectOptions(await screen.findByLabelText("Import into"), "Maple Checking");
    await waitFor(() => expect(stages).toEqual(["check", "review"]));

    await user.click(await screen.findByRole("button", { name: "Import 2 transactions" }));
    await screen.findByText("Imported 2, linked 0, skipped 0, not read 0.");
    await waitFor(() => expect(stages).toEqual(["check", "review", "done"]));

    // The embedded busy callback wins over the page's own.
    expect(busy).toEqual([true, false]);
    expect(ownBusy).not.toHaveBeenCalled();
    const imports = await t.repos.statements.listImports(checking.id);
    expect(imports).toHaveLength(1);
  });

  it("resets and reads the new file when paths change", async () => {
    const user = userEvent.setup();
    const first = embeddedProps(["/in/maple-march.ofx"]);
    const view = render(
      <StatementsPage repos={t.repos} readFile={readFile} embedded={first.props} />,
    );
    await screen.findByText("Juniper Grocer");
    await user.selectOptions(await screen.findByLabelText("Import into"), "Maple Checking");
    await waitFor(() => expect(first.stages).toEqual(["check", "review"]));

    view.rerender(
      <StatementsPage
        repos={t.repos}
        readFile={readFile}
        embedded={{ ...first.props, paths: ["/in/birch-april.ofx"] }}
      />,
    );
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/in/birch-april.ofx"));
    await screen.findByText("Thistle Cafe");
    expect(screen.queryByText("Juniper Grocer")).toBeNull();
    expect(lineRows()).toHaveLength(1);
    // The account choice belonged to the earlier file.
    expect((screen.getByLabelText("Import into") as HTMLSelectElement).value).toBe("");
    expect(first.stages).toEqual(["check", "review", "check"]);
  });

  it("drops the earlier file's lines when the new path cannot be read", async () => {
    const first = embeddedProps(["/in/maple-march.ofx"]);
    const view = render(
      <StatementsPage repos={t.repos} readFile={readFile} embedded={first.props} />,
    );
    await screen.findByText("Juniper Grocer");
    view.rerender(
      <StatementsPage
        repos={t.repos}
        readFile={readFile}
        embedded={{ ...first.props, paths: ["/in/unreadable.ofx"] }}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toBe("invented read failure");
    expect(screen.queryByText("Juniper Grocer")).toBeNull();
    expect(screen.queryByLabelText("Import into")).toBeNull();
  });

  it("shows a read failure in embedded mode", async () => {
    const { props, stages } = embeddedProps(["/in/unreadable.ofx"]);
    render(<StatementsPage repos={t.repos} readFile={readFile} embedded={props} />);
    expect((await screen.findByRole("alert")).textContent).toBe("invented read failure");
    expect(stages).toEqual(["check"]);
  });

  it("keeps the header, picker and import history without the embedded prop", async () => {
    render(
      <StatementsPage repos={t.repos} readFile={readFile} pickStatementPath={pickStatementPath} />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Statements" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose statement file…" })).toBeTruthy();
    expect(await screen.findByText("No statements imported yet.")).toBeTruthy();
    expect(readFile).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// StatementImportHistory
// ---------------------------------------------------------------------------

describe("StatementImportHistory", () => {
  beforeEach(async () => {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    if (root === null) throw new Error("missing root_asset");
    await t.repos.ledger.insertAccount({
      name: "Maple Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: root.id,
    });
  });

  const readFile = async (path: string) => new TextEncoder().encode(STATEMENT_FILES[path]);

  /** An embedded import next to a history card; the card reloads only when `key` changes. */
  function Harness({ bumpOnDone }: { bumpOnDone: boolean }) {
    const [key, setKey] = useState(0);
    return (
      <>
        <StatementsPage
          repos={t.repos}
          readFile={readFile}
          embedded={{
            paths: ["/in/maple-march.ofx"],
            onStageChange: (stage) => {
              if (stage === "done" && bumpOnDone) setKey((k) => k + 1);
            },
          }}
        />
        <button type="button" onClick={() => setKey((k) => k + 1)}>
          Bump history key
        </button>
        <StatementImportHistory repos={t.repos} refreshKey={key} />
      </>
    );
  }

  async function importMarch(user: ReturnType<typeof userEvent.setup>) {
    await screen.findByText("Juniper Grocer");
    await user.selectOptions(await screen.findByLabelText("Import into"), "Maple Checking");
    await user.click(await screen.findByRole("button", { name: "Import 2 transactions" }));
    await screen.findByText("Imported 2, linked 0, skipped 0, not read 0.");
  }

  it("re-loads only when refreshKey changes", async () => {
    const user = userEvent.setup();
    render(<Harness bumpOnDone={false} />);
    expect(await screen.findByText("No statements imported yet.")).toBeTruthy();
    await importMarch(user);
    // The import is in the book, but the card keeps what it loaded until the key changes.
    expect((await t.repos.statements.listImports()).length).toBe(1);
    expect(screen.getByText("No statements imported yet.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Bump history key" }));
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    expect(await history.findByText("maple-march.ofx")).toBeTruthy();
  });

  it("shows the committed import's row after an embedded done and undoes it", async () => {
    const user = userEvent.setup();
    render(<Harness bumpOnDone />);
    await importMarch(user);
    const history = within(await screen.findByRole("table", { name: "Import history" }));
    const row = (await history.findByText("maple-march.ofx")).closest("tr") as HTMLElement;
    const cells = within(row)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    // Account, file, created 2, linked 0, skipped 0, not read 0, OFX.
    expect(cells).toEqual(
      expect.arrayContaining(["Maple Checking", "maple-march.ofx", "2", "0", "OFX"]),
    );

    await user.click(within(row).getByRole("button", { name: "Undo" }));
    expect(
      screen.getByText(
        "Undo this import? 2 created transaction(s) will be deleted and 0 linked transaction(s) restored.",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Undo import" }));
    await screen.findByText("Import undone.");
    await waitFor(() => expect(screen.getByText(/^Undone \d{4}-\d{2}-\d{2}$/)).toBeTruthy());
    expect(history.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Bills workbook (ImportPage)
// ---------------------------------------------------------------------------

function workbook(payee: string, cells: string[], hash: string): RawWorkbookPayload {
  const header = ["Payee", ...cells.map((_, i) => `M${i + 1}`)];
  return {
    fileSha256: hash,
    sheets: [
      {
        name: "2025",
        rows: [header, [payee, ...cells]],
        nonEmptyCells: [
          ...header.map((value, i) => ({ row: 1, col: i + 1, value })),
          { row: 2, col: 1, value: payee },
          ...cells.map((value, i) => ({ row: 2, col: i + 2, value })),
        ],
      },
    ],
    warnings: [],
  } as RawWorkbookPayload;
}

const WORKBOOKS: Record<string, RawWorkbookPayload> = {
  "/in/bills-a.xlsx": workbook("Willow Water", ["01/05 $12.34", "02/06 $56.78"], "hash-bills-a"),
  "/in/bills-b.xlsx": workbook("Heron Gas", ["03/07 $9.10"], "hash-bills-b"),
};

describe("ImportPage embedded", () => {
  let readWorkbook: ReturnType<typeof vi.fn<(path: string) => Promise<RawWorkbookPayload>>>;
  let pickWorkbookPath: ReturnType<typeof vi.fn<() => Promise<string | null>>>;

  beforeEach(() => {
    readWorkbook = vi.fn(async (path: string) => {
      if (path === "/in/broken.xlsx") throw new Error("invented workbook failure");
      return WORKBOOKS[path];
    });
    pickWorkbookPath = vi.fn(async () => null);
  });

  function paymentRows(): HTMLElement[] {
    const table = screen.getByRole("table", { name: "Payment rows" });
    return within(table).getAllByRole("row").slice(1);
  }

  it("reads paths[0] without a click, hides its own chrome and reports check, review, done once each", async () => {
    const user = userEvent.setup();
    const { props, stages, busy } = embeddedProps(["/in/bills-a.xlsx"]);
    const ownBusy = vi.fn();
    const { container } = render(
      <ImportPage
        repos={t.repos}
        readWorkbook={readWorkbook}
        pickWorkbookPath={pickWorkbookPath}
        onBusyChange={ownBusy}
        embedded={props}
      />,
    );

    await waitFor(() => expect(readWorkbook).toHaveBeenCalledWith("/in/bills-a.xlsx"));
    await waitFor(() => expect(paymentRows()).toHaveLength(2));
    expect(pickWorkbookPath).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Import progress" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose workbook" })).toBeNull();
    const root = container.querySelector("section") as HTMLElement;
    expect(root.classList.contains("import-page")).toBe(true);
    expect(root.classList.contains("page")).toBe(false);
    await waitFor(() => expect(stages).toEqual(["check", "review"]));

    const commit = screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
    await waitFor(() => expect(commit.disabled).toBe(false));
    await user.click(commit);
    await screen.findByText(/Imported 2 rows/);
    await waitFor(() => expect(stages).toEqual(["check", "review", "done"]));
    expect(busy).toEqual([true, false]);
    expect(ownBusy).not.toHaveBeenCalled();
  });

  it("resets and reads the new workbook when paths change", async () => {
    const first = embeddedProps(["/in/bills-a.xlsx"]);
    const view = render(
      <ImportPage repos={t.repos} readWorkbook={readWorkbook} embedded={first.props} />,
    );
    await waitFor(() => expect(paymentRows()).toHaveLength(2));
    await waitFor(() => expect(first.stages).toEqual(["check", "review"]));

    view.rerender(
      <ImportPage
        repos={t.repos}
        readWorkbook={readWorkbook}
        embedded={{ ...first.props, paths: ["/in/bills-b.xlsx"] }}
      />,
    );
    await waitFor(() => expect(readWorkbook).toHaveBeenCalledWith("/in/bills-b.xlsx"));
    await waitFor(() => expect(paymentRows()).toHaveLength(1));
    expect(screen.getByText("/in/bills-b.xlsx")).toBeTruthy();
    expect(first.stages).toEqual(["check", "review", "check", "review"]);
  });

  it("drops the earlier workbook's rows when the new path cannot be read", async () => {
    const first = embeddedProps(["/in/bills-a.xlsx"]);
    const view = render(
      <ImportPage repos={t.repos} readWorkbook={readWorkbook} embedded={first.props} />,
    );
    await waitFor(() => expect(paymentRows()).toHaveLength(2));
    view.rerender(
      <ImportPage
        repos={t.repos}
        readWorkbook={readWorkbook}
        embedded={{ ...first.props, paths: ["/in/broken.xlsx"] }}
      />,
    );
    expect(await screen.findByText("invented workbook failure")).toBeTruthy();
    expect(screen.queryByText("/in/bills-a.xlsx")).toBeNull();
    expect(screen.queryAllByLabelText(/^Payee for /)).toHaveLength(0);
    await waitFor(() => expect(first.stages).toEqual(["check", "review", "check"]));
  });

  it("shows a read failure in embedded mode", async () => {
    const { props, stages } = embeddedProps(["/in/broken.xlsx"]);
    render(<ImportPage repos={t.repos} readWorkbook={readWorkbook} embedded={props} />);
    expect(await screen.findByText("invented workbook failure")).toBeTruthy();
    expect(stages).toEqual(["check"]);
  });

  it("keeps the header, step indicator and picker without the embedded prop", () => {
    render(
      <ImportPage
        repos={t.repos}
        readWorkbook={readWorkbook}
        pickWorkbookPath={pickWorkbookPath}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Import" })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Import progress" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose workbook" })).toBeTruthy();
    expect(readWorkbook).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// QuickBooks
// ---------------------------------------------------------------------------

const IIF_LISTS = [
  "!ACCNT\tNAME\tACCNTTYPE\tOBAMOUNT",
  "ACCNT\tLarch Checking\tBANK\t0.00",
  "ACCNT\tCandle Sales\tINC\t",
].join("\r\n");

const IIF_TRANSACTIONS = [
  "!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tMEMO",
  "!SPL\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tMEMO",
  "!ENDTRNS",
  "TRNS\t1\tDEPOSIT\t04/02/2025\tLarch Checking\t\t64.00\tWax market",
  "SPL\t\tDEPOSIT\t04/02/2025\tCandle Sales\t\t-64.00\tWax market",
  "ENDTRNS",
  "TRNS\t2\tDEPOSIT\t04/09/2025\tLarch Checking\t\t31.50\tWick fair",
  "SPL\t\tDEPOSIT\t04/09/2025\tCandle Sales\t\t-31.50\tWick fair",
  "ENDTRNS",
].join("\r\n");

const QB_FILES: Record<string, string> = {
  "/qb/lists.iif": IIF_LISTS,
  "/qb/transactions.iif": IIF_TRANSACTIONS,
  "/qb/other-lists.iif": [
    "!ACCNT\tNAME\tACCNTTYPE\tOBAMOUNT",
    "ACCNT\tOtter Savings\tBANK\t0.00",
  ].join("\r\n"),
};

describe("QuickBooksPage embedded", () => {
  let readFile: ReturnType<typeof vi.fn<(path: string) => Promise<QuickbooksFileInput>>>;
  let pickFiles: ReturnType<typeof vi.fn<() => Promise<string[] | null>>>;
  let backup: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    readFile = vi.fn(async (path: string): Promise<QuickbooksFileInput> => {
      if (path === "/qb/broken.iif") throw new Error("invented export failure");
      const name = path.split("/").pop() as string;
      return { name, kind: "text", text: QB_FILES[path] };
    });
    pickFiles = vi.fn(async () => null);
    backup = vi.fn(async () => undefined);
  });

  it("reads every path together without a click, waits for the mode, and reports check, review, done once each", async () => {
    const user = userEvent.setup();
    const { props, stages, busy } = embeddedProps(["/qb/lists.iif", "/qb/transactions.iif"]);
    const { container } = render(
      <QuickBooksPage
        repos={t.repos}
        pickFiles={pickFiles}
        readFile={readFile}
        backup={backup}
        embedded={props}
      />,
    );

    // Both files are read at once, before any click.
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    expect(readFile.mock.calls.map((c) => c[0])).toEqual(["/qb/lists.iif", "/qb/transactions.iif"]);
    expect(pickFiles).not.toHaveBeenCalled();
    const chosen = screen.getByRole("list", { name: "Chosen files" });
    expect(
      within(chosen)
        .getAllByRole("listitem")
        .map((li) => li.firstChild?.textContent),
    ).toEqual(["lists.iif", "transactions.iif"]);

    // No page header, step heading, file picker or Remove buttons.
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: "Choose files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Choose files" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    const root = container.querySelector("section") as HTMLElement;
    expect(root.classList.contains("quickbooks-page")).toBe(true);
    expect(root.classList.contains("page")).toBe(false);

    // The review waits for the mode choice: the check stage.
    expect(stages).toEqual(["check"]);
    const review = screen.getByRole("button", { name: "Review import" }) as HTMLButtonElement;
    await waitFor(() => expect(review.disabled).toBe(false));
    await user.click(review);
    await screen.findByText(/Transactions: 2 new/);
    // The review used the files read on mount.
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("heading", { level: 2, name: "Review import" })).toBeNull();
    await waitFor(() => expect(stages).toEqual(["check", "review"]));

    await user.click(screen.getByRole("button", { name: "Back up and import 2 transactions" }));
    await screen.findByText("Transactions: 2 imported, 0 linked, 0 already imported.");
    expect(backup).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Import more files" })).toBeNull();
    await waitFor(() => expect(stages).toEqual(["check", "review", "done"]));
    // Reading on mount, planning the review, then backing up and importing.
    expect(busy).toEqual([true, false, true, false, true, false]);
  });

  it("resets and reads the new paths when they change", async () => {
    const user = userEvent.setup();
    const first = embeddedProps(["/qb/lists.iif", "/qb/transactions.iif"]);
    const view = render(
      <QuickBooksPage repos={t.repos} readFile={readFile} backup={backup} embedded={first.props} />,
    );
    const review = screen.getByRole("button", { name: "Review import" }) as HTMLButtonElement;
    await waitFor(() => expect(review.disabled).toBe(false));
    await user.click(review);
    await screen.findByText(/Transactions: 2 new/);
    await waitFor(() => expect(first.stages).toEqual(["check", "review"]));

    view.rerender(
      <QuickBooksPage
        repos={t.repos}
        readFile={readFile}
        backup={backup}
        embedded={{ ...first.props, paths: ["/qb/other-lists.iif"] }}
      />,
    );
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/qb/other-lists.iif"));
    await waitFor(() => expect(first.stages).toEqual(["check", "review", "check"]));
    const chosen = screen.getByRole("list", { name: "Chosen files" });
    expect(
      within(chosen)
        .getAllByRole("listitem")
        .map((li) => li.firstChild?.textContent),
    ).toEqual(["other-lists.iif"]);
    const again = screen.getByRole("button", { name: "Review import" }) as HTMLButtonElement;
    await waitFor(() => expect(again.disabled).toBe(false));
    await user.click(again);
    await screen.findByText(/Transactions: 0 new/);
    expect(screen.getByText(/Otter Savings/)).toBeTruthy();
    expect(readFile).toHaveBeenCalledTimes(3);
  });

  it("shows a read failure in embedded mode", async () => {
    const { props, stages } = embeddedProps(["/qb/lists.iif", "/qb/broken.iif"]);
    render(<QuickBooksPage repos={t.repos} readFile={readFile} embedded={props} />);
    expect(
      await screen.findByText("Could not read broken.iif: invented export failure"),
    ).toBeTruthy();
    expect(stages).toEqual(["check"]);
  });

  it("keeps the header, step heading and picker without the embedded prop", () => {
    render(<QuickBooksPage repos={t.repos} pickFiles={pickFiles} readFile={readFile} />);
    expect(screen.getByRole("heading", { level: 1, name: "QuickBooks" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Choose files" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose files" })).toBeTruthy();
    expect(readFile).not.toHaveBeenCalled();
  });
});
