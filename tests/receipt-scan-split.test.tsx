// @vitest-environment jsdom
/**
 * Multi-receipt scans: one PDF holding several receipts is split into one receipt per page
 * range, each saved as its own PDF. Every value here is invented test data.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openTestDb, type TestDb } from "./support/test-db";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: vi.fn() }));

import {
  addReceiptScanParts,
  readReceiptScan,
  renameReceiptFile,
  splitSavedReceipt,
} from "../src/receipt-library";
import { ReceiptsTab } from "../src/modules/business/receipts/ReceiptsTab";
import { AccountChangesContext } from "../src/account-changes";

/** Invented receipt pages: a café receipt, then a supply receipt over two pages. */
const PAGES = [
  ["BLUE HERON CAFE", "04/02/2026", "Latte 4.50", "Bagel 8.00", "TOTAL 12.50"],
  ["NORTHWIND SUPPLY", "04/03/2026", "Paper 30.00"],
  ["Ink 15.25", "TOTAL 45.25"],
];

function textPage(index: number, lines: string[]) {
  return {
    index,
    width: 300,
    height: 400,
    runs: lines.map((text, i) => ({
      text,
      x: 10,
      y: 20 + i * 20,
      width: 100,
      height: 10,
      font_size: 10,
    })),
  };
}

let pages: string[][] = PAGES;
/** When set, the scan is this one page of runs (two receipts side by side). */
let customPage: ReturnType<typeof textPage> | null = null;
let ocrFails = false;
const renames: { relativePath: string; folder: string[]; targetName: string }[] = [];

/** Two invented receipts side by side on one 600x800 pt page. */
function sideBySidePage() {
  const receipt = (x: number, lines: string[]) =>
    lines.map((text, i) => ({
      text,
      x,
      y: 40 + i * 15,
      width: text.length * 5,
      height: 10,
      font_size: 10,
    }));
  return {
    index: 0,
    width: 600,
    height: 800,
    runs: [
      ...receipt(20, ["BLUE HERON CAFE", "2026-04-02", "Latte 4.50", "TOTAL 12.50"]),
      ...receipt(330, ["NORTHWIND SUPPLY", "2026-04-03", "Paper 30.00", "TOTAL 45.25"]),
    ],
  };
}
let t: TestDb;
const archived: { source: unknown; targetName: string; folder: string[] }[] = [];

function hash(text: string): string {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h.toString(16).padStart(64, "0");
}

beforeEach(() => {
  // The fixtures date receipts in 2026 and the tab opens on the current year; pin only the Date
  // (timers stay real) so the suite does not depend on the year it runs in.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 12) });
  t = openTestDb();
  pages = PAGES;
  customPage = null;
  ocrFails = false;
  renames.length = 0;
  archived.length = 0;
  mocks.open.mockReset();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd, args = {}) => {
    switch (cmd) {
      case "pdf_extract_text":
        if (customPage !== null) {
          return {
            page_count: 1,
            pages: [customPage],
            has_text_layer: true,
            sha256: "0".repeat(64),
          };
        }
        return {
          page_count: pages.length,
          pages: pages.map((lines, i) => textPage(i, lines)),
          has_text_layer: true,
          sha256: "0".repeat(64),
        };
      case "ocr_image_file":
        if (ocrFails) throw new Error("OCR models are not installed");
        return customPage ?? textPage(0, PAGES[0]);
      case "image_extract_region": {
        const r = args.region as { x: number; y: number; width: number; height: number };
        return `photo-area:${String(args.path)}:${r.x},${r.y},${r.width},${r.height}`;
      }
      case "bills_rename_file": {
        const req = args.request as { relativePath: string; folder: string[]; targetName: string };
        const rel = ["receipts", ...req.folder, req.targetName].join("/");
        renames.push(req);
        return {
          relativePath: rel,
          absolutePath: `/book/${rel}`,
          renamed: rel !== req.relativePath,
        };
      }
      case "bills_library_file_path":
        return `/book/${String(args.relativePath)}`;
      case "pdf_extract_page_region": {
        const r = args.region as { x: number; y: number; width: number; height: number };
        return `area:${String(args.path)}:${String(args.pageIndex)}:${r.x},${r.y},${r.width},${r.height}`;
      }
      case "pdf_extract_page_range":
        return `part:${String(args.path)}:${String(args.firstPage)}-${String(args.lastPage)}`;
      case "bills_archive_file": {
        const req = args.request as {
          source: { path?: string; base64?: string };
          folder: string[];
          targetName: string;
        };
        archived.push({ source: req.source, targetName: req.targetName, folder: req.folder });
        const rel = ["receipts", ...req.folder, req.targetName].join("/");
        return {
          relativePath: rel,
          absolutePath: `/book/${rel}`,
          sha256: hash(req.source.path ?? req.source.base64 ?? ""),
          deduplicated: false,
        };
      }
      case "bills_write_index":
        return null;
      default:
        throw new Error(`unexpected command ${cmd}`);
    }
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("addReceiptScanParts", () => {
  it("saves each page range as its own PDF receipt with that range's text and fields", async () => {
    const scan = await readReceiptScan("/fixtures/scan.pdf");
    expect(scan).not.toBeNull();
    const results = await addReceiptScanParts(
      t.repos,
      scan!,
      [
        { first: 2, last: 3 },
        { first: 1, last: 1 },
      ],
      null,
    );
    expect(results.map((r) => r.added)).toEqual([true, true]);
    expect(archived.map((a) => a.source)).toEqual([
      { base64: "part:/fixtures/scan.pdf:0-0" },
      { base64: "part:/fixtures/scan.pdf:1-2" },
    ]);
    expect(archived.map((a) => a.targetName)).toEqual([
      "2026-04-02 BLUE HERON CAFE.pdf",
      "2026-04-03 NORTHWIND SUPPLY.pdf",
    ]);
    const rows = await t.repos.receipts.list();
    expect(
      rows
        .map((r) => [r.original_name, r.merchant, r.receipt_date, r.total_cents, r.page_count])
        .sort(),
    ).toEqual([
      ["scan.pdf (page 1)", "BLUE HERON CAFE", "2026-04-02", 1250, 1],
      ["scan.pdf (pages 2-3)", "NORTHWIND SUPPLY", "2026-04-03", 4525, 2],
    ]);
    expect(rows.find((r) => r.page_count === 2)?.text).toContain("Ink 15.25");
    expect(mocks.invoke.mock.calls.filter((c) => c[0] === "bills_write_index")).toHaveLength(1);
  });

  it("saves the original file whole when one range covers every page", async () => {
    const scan = await readReceiptScan("/fixtures/scan.pdf");
    await addReceiptScanParts(t.repos, scan!, [{ first: 1, last: 3 }], null);
    expect(archived.map((a) => a.source)).toEqual([{ path: "/fixtures/scan.pdf" }]);
    expect((await t.repos.receipts.list())[0].original_name).toBe("scan.pdf");
  });

  it("refuses ranges that skip, overlap or run past the pages, and saves nothing", async () => {
    const scan = (await readReceiptScan("/fixtures/scan.pdf"))!;
    for (const ranges of [
      [{ first: 1, last: 1 }],
      [
        { first: 1, last: 2 },
        { first: 2, last: 3 },
      ],
      [
        { first: 1, last: 1 },
        { first: 3, last: 3 },
      ],
      [{ first: 1, last: 4 }],
      [],
    ]) {
      await expect(addReceiptScanParts(t.repos, scan, ranges, null)).rejects.toThrow(
        /exactly one receipt/,
      );
    }
    expect(archived).toHaveLength(0);
    expect(await t.repos.receipts.list()).toHaveLength(0);
  });

  it("saves each area of a page holding several receipts as its own receipt", async () => {
    customPage = sideBySidePage();
    const scan = (await readReceiptScan("/fixtures/flatbed.pdf"))!;
    const left = { x: 0, y: 0, width: 0.5, height: 1 };
    const right = { x: 0.5, y: 0, width: 0.5, height: 1 };
    const results = await addReceiptScanParts(
      t.repos,
      scan,
      [
        { first: 1, last: 1, region: left },
        { first: 1, last: 1, region: right },
      ],
      null,
    );
    expect(archived.map((a) => a.source)).toEqual([
      { base64: "area:/fixtures/flatbed.pdf:0:0,0,0.5,1" },
      { base64: "area:/fixtures/flatbed.pdf:0:0.5,0,0.5,1" },
    ]);
    expect(
      results.map((r) => [
        r.receipt.original_name,
        r.receipt.merchant,
        r.receipt.total_cents,
        r.receipt.pages_unread,
      ]),
    ).toEqual([
      ["flatbed.pdf (page 1, receipt 1)", "BLUE HERON CAFE", 1250, 0],
      ["flatbed.pdf (page 1, receipt 2)", "NORTHWIND SUPPLY", 4525, 0],
    ]);
    expect(results[0].receipt.text).not.toContain("NORTHWIND");
  });

  it("counts unread pages in each receipt", async () => {
    pages = [PAGES[0], []];
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "ocr_pdf_page") throw new Error("OCR models are not installed");
      return original(cmd, args);
    });
    const scan = (await readReceiptScan("/fixtures/two.pdf"))!;
    expect(scan.problem).toBe("1 page(s) could not be read.");
    const results = await addReceiptScanParts(
      t.repos,
      scan,
      [
        { first: 1, last: 1 },
        { first: 2, last: 2 },
      ],
      null,
    );
    expect(results[1].receipt).toMatchObject({ pages_unread: 1, page_count: 1, text: "" });
    expect(results[1].warning).toContain("1 page(s) could not be read.");
    expect(results[0].receipt.pages_unread).toBe(0);
  });
});

describe("Add Receipts with a multi-receipt scan", () => {
  async function pickScan(name = "scan.pdf") {
    mocks.open.mockResolvedValue([`/fixtures/${name}`]);
    const user = userEvent.setup();
    render(<ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /Add Receipts/ }));
    return user;
  }

  it("suggests where each receipt starts, shows what it read, and saves one receipt per part", async () => {
    const user = await pickScan();
    const dialog = await screen.findByRole("dialog", { name: "Split scan.pdf into receipts" });
    const boxes = within(dialog).getAllByRole("checkbox", { name: "Starts a new receipt" });
    expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([true, true, false]);
    expect((boxes[0] as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByTestId("receipt-summary-1").textContent).toMatch(
      /Receipt 1: BLUE HERON CAFE · 2026-04-02 · \$12\.50/,
    );
    expect(within(dialog).getByTestId("receipt-summary-2").textContent).toMatch(
      /Receipt 2 \(pages 2-3\): NORTHWIND SUPPLY · 2026-04-03 · \$45\.25/,
    );

    await user.click(within(dialog).getByRole("button", { name: "Save 2 receipts" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(2));
    expect((await t.repos.receipts.list()).map((r) => r.original_name).sort()).toEqual([
      "scan.pdf (page 1)",
      "scan.pdf (pages 2-3)",
    ]);
  });

  it("lets the person mark another start page", async () => {
    const user = await pickScan();
    const dialog = await screen.findByRole("dialog");
    const boxes = within(dialog).getAllByRole("checkbox", { name: "Starts a new receipt" });
    await user.click(boxes[2]);
    await user.click(within(dialog).getByRole("button", { name: "Save 3 receipts" }));
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(3));
  });

  it("keeps the scan as one receipt or skips it", async () => {
    const user = await pickScan();
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Keep as one receipt",
      }),
    );
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(1));
    expect(archived[0].source).toEqual({ path: "/fixtures/scan.pdf" });

    cleanup();
    archived.length = 0;
    const again = await pickScan("other.pdf");
    await again.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Skip this file" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(archived).toHaveLength(0);
    expect(await t.repos.receipts.list()).toHaveLength(1);
  });

  it("opens the window for one page holding two receipts, with a box around each", async () => {
    customPage = sideBySidePage();
    const user = await pickScan("flatbed.pdf");
    const dialog = await screen.findByRole("dialog", {
      name: "Split flatbed.pdf into receipts",
    });
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(within(dialog).getByTestId("receipt-summary-1").textContent).toMatch(
      /Receipt 1: BLUE HERON CAFE · 2026-04-02 · \$12\.50/,
    );
    expect(within(dialog).getByTestId("receipt-summary-2").textContent).toMatch(
      /Receipt 2: NORTHWIND SUPPLY · 2026-04-03 · \$45\.25/,
    );
    await user.click(within(dialog).getByRole("button", { name: "Save 2 receipts" }));
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(2));
    expect(
      archived.every((a) => String((a.source as { base64?: string }).base64).startsWith("area:")),
    ).toBe(true);
  });

  it("marks several receipts on a page by hand, then back to one", async () => {
    const user = await pickScan();
    const dialog = await screen.findByRole("dialog");
    const pageItems = within(dialog).getAllByRole("listitem");
    await user.click(
      within(pageItems[0]).getByRole("button", { name: "Several receipts on this page" }),
    );
    const editor = within(dialog).getByRole("group", { name: "Receipts on page 1" });
    expect(within(editor).getByRole("button", { name: "Suggest boxes" })).toHaveProperty(
      "disabled",
      true,
    );
    await user.click(within(editor).getByRole("button", { name: "Top and bottom" }));
    expect(within(dialog).getByRole("button", { name: "Save 3 receipts" })).toBeTruthy();
    await user.click(within(editor).getByRole("button", { name: "Remove box 2" }));
    expect(within(dialog).getByRole("button", { name: "Save 2 receipts" })).toBeTruthy();
    await user.click(within(editor).getByRole("button", { name: "Side by side" }));
    await user.click(within(editor).getByRole("button", { name: "Done" }));
    expect(
      within(pageItems[0]).getByRole("button", { name: "Change receipts on this page (2)" }),
    ).toBeTruthy();
    // Page 2 must start a new receipt after a page of boxes.
    const boxes = within(dialog).getAllByRole("checkbox", { name: "Starts a new receipt" });
    expect((boxes[1] as HTMLInputElement).disabled).toBe(true);

    await user.click(within(dialog).getByRole("button", { name: "Save 3 receipts" }));
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(3));
    expect((await t.repos.receipts.list()).map((r) => r.original_name).sort()).toEqual([
      "scan.pdf (page 1, receipt 1)",
      "scan.pdf (page 1, receipt 2)",
      "scan.pdf (pages 2-3)",
    ]);
  });

  it("adds a one-page PDF without asking and reads it once", async () => {
    pages = [PAGES[0]];
    await pickScan("single.pdf");
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.invoke.mock.calls.filter((c) => c[0] === "pdf_extract_text")).toHaveLength(1);
    expect((await t.repos.receipts.list())[0].original_name).toBe("single.pdf");
  });
});

describe("photos holding several receipts", () => {
  const left = { x: 0, y: 0, width: 0.5, height: 1 };
  const right = { x: 0.5, y: 0, width: 0.5, height: 1 };

  it("cuts each box out of the photo in the photo's own format", async () => {
    customPage = sideBySidePage();
    const scan = (await readReceiptScan("/fixtures/table.JPG"))!;
    expect(scan.kind).toBe("image");
    const results = await addReceiptScanParts(
      t.repos,
      scan,
      [
        { first: 1, last: 1, region: left },
        { first: 1, last: 1, region: right },
      ],
      null,
    );
    expect(archived.map((a) => [a.source, a.targetName])).toEqual([
      [{ base64: "photo-area:/fixtures/table.JPG:0,0,0.5,1" }, "2026-04-02 BLUE HERON CAFE.jpg"],
      [{ base64: "photo-area:/fixtures/table.JPG:0.5,0,0.5,1" }, "2026-04-03 NORTHWIND SUPPLY.jpg"],
    ]);
    expect(results.map((r) => r.receipt.original_name)).toEqual([
      "table.JPG (page 1, receipt 1)",
      "table.JPG (page 1, receipt 2)",
    ]);
  });

  it("keeps a photo whole, and says why when its text could not be read", async () => {
    ocrFails = true;
    const scan = (await readReceiptScan("/fixtures/lunch.png"))!;
    expect(scan).toMatchObject({ kind: "image", pageCount: 1, pages: [] });
    const [result] = await addReceiptScanParts(t.repos, scan, [{ first: 1, last: 1 }], null);
    expect(archived[0]).toMatchObject({ source: { path: "/fixtures/lunch.png" } });
    expect(archived[0].targetName).toMatch(/\.png$/);
    expect(result.warning).toContain("OCR models are not installed");
    expect(result.receipt.pages_unread).toBe(1);
  });
});

describe("splitSavedReceipt", () => {
  async function saved(extra: { transaction_id?: number | null } = {}) {
    const { receipt } = await t.repos.receipts.insert({
      business_id: null,
      archived_path: "receipts/Personal/2026/2026-04-02 BLUE HERON CAFE.pdf",
      sha256: "f".repeat(64),
      original_name: "flatbed.pdf",
      ...extra,
    });
    return (await t.repos.receipts.get(receipt.id))!;
  }

  it("replaces the original record with one receipt per box", async () => {
    const original = await saved();
    customPage = sideBySidePage();
    const scan = (await readReceiptScan("/book/x.pdf", original.original_name))!;
    const results = await splitSavedReceipt(t.repos, original, scan, [
      { first: 1, last: 1, region: left() },
      { first: 1, last: 1, region: right() },
    ]);
    expect(results).toHaveLength(2);
    expect(await t.repos.receipts.get(original.id)).toBeNull();
    expect((await t.repos.receipts.list()).map((r) => r.original_name).sort()).toEqual([
      "flatbed.pdf (page 1, receipt 1)",
      "flatbed.pdf (page 1, receipt 2)",
    ]);
  });

  it("changes nothing for a whole file, and refuses a linked receipt", async () => {
    const original = await saved();
    customPage = sideBySidePage();
    const scan = (await readReceiptScan("/book/x.pdf", "flatbed.pdf"))!;
    expect(await splitSavedReceipt(t.repos, original, scan, [{ first: 1, last: 1 }])).toEqual([]);
    expect(await t.repos.receipts.get(original.id)).not.toBeNull();
    await expect(
      splitSavedReceipt(t.repos, { ...original, transaction_id: 7 }, scan, [
        { first: 1, last: 1, region: left() },
        { first: 1, last: 1, region: right() },
      ]),
    ).rejects.toThrow(/Unlink/);
    expect(archived).toHaveLength(0);
  });

  function left() {
    return { x: 0, y: 0, width: 0.5, height: 1 };
  }
  function right() {
    return { x: 0.5, y: 0, width: 0.5, height: 1 };
  }
});

describe("Receipts tab: photos and Split into Several Receipts", () => {
  it("opens a photo of two receipts with the boxes drawn, and saves one picture per receipt", async () => {
    customPage = sideBySidePage();
    mocks.open.mockResolvedValue(["/fixtures/table.jpg"]);
    const user = userEvent.setup();
    render(<ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /Add Receipts/ }));
    const dialog = await screen.findByRole("dialog", { name: "Split table.jpg into receipts" });
    expect(within(dialog).getByRole("group", { name: "Receipts on page 1" })).toBeTruthy();
    expect(dialog.textContent).toContain("the photo is not changed");
    await user.click(within(dialog).getByRole("button", { name: "Save 2 receipts" }));
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(2));
    expect(archived.map((a) => a.targetName.slice(-4))).toEqual([".jpg", ".jpg"]);
  });

  it("adds a photo of one receipt without asking", async () => {
    mocks.open.mockResolvedValue(["/fixtures/lunch.png"]);
    const user = userEvent.setup();
    render(<ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /Add Receipts/ }));
    await waitFor(async () => expect(await t.repos.receipts.list()).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(archived[0].source).toEqual({ path: "/fixtures/lunch.png" });
  });

  it("splits a saved receipt from its detail, replacing it", async () => {
    const { receipt } = await t.repos.receipts.insert({
      business_id: null,
      receipt_date: "2026-04-02",
      archived_path: "receipts/Personal/2026/2026-04-02 flatbed.pdf",
      sha256: "e".repeat(64),
      original_name: "flatbed.pdf",
    });
    customPage = sideBySidePage();
    const user = userEvent.setup();
    render(<ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /^Edit receipt/ }));
    await user.click(await screen.findByRole("button", { name: /Split into Several Receipts/ }));
    const dialog = await screen.findByRole("dialog", { name: "Split flatbed.pdf into receipts" });
    expect(within(dialog).queryByRole("button", { name: "Keep as one receipt" })).toBeNull();
    const editor = within(dialog).getByRole("group", { name: "Receipts on page 1" });
    await user.click(within(editor).getByRole("button", { name: "One receipt on this page" }));
    expect(
      (within(dialog).getByRole("button", { name: "Save 1 receipt" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await user.click(within(editor).getByRole("button", { name: "Suggest boxes" }));
    await user.click(within(dialog).getByRole("button", { name: "Save 2 receipts" }));
    await waitFor(async () => expect(await t.repos.receipts.get(receipt.id)).toBeNull());
    expect(mocks.invoke.mock.calls.find((c) => c[0] === "pdf_extract_text")?.[1]).toEqual({
      path: "/book/receipts/Personal/2026/2026-04-02 flatbed.pdf",
    });
    expect((await t.repos.receipts.list()).map((r) => r.original_name).sort()).toEqual([
      "flatbed.pdf (page 1, receipt 1)",
      "flatbed.pdf (page 1, receipt 2)",
    ]);
  });
});

describe("receipt file names follow the receipt", () => {
  it("names a new receipt's file after the payee it matched", async () => {
    await t.repos.payees.insert({ name: "Blue Heron Cafe" });
    pages = [PAGES[0]];
    const single = (await readReceiptScan("/fixtures/one.pdf"))!;
    const [result] = await addReceiptScanParts(t.repos, single, [{ first: 1, last: 1 }], null);
    expect(archived[0].targetName).toBe("2026-04-02 Blue Heron Cafe.pdf");
    expect(result.receipt).toMatchObject({ payee_name: "Blue Heron Cafe" });
  });

  it("renames and moves the file to match the receipt, and records the new path", async () => {
    const { receipt } = await t.repos.receipts.insert({
      business_id: null,
      merchant: "Sold To",
      archived_path: "receipts/Personal/Undated/undated Sold To.pdf",
      sha256: "d".repeat(64),
      original_name: "scan.pdf",
    });
    await t.repos.receipts.update(receipt.id, {
      merchant: "Contoso Office",
      receipt_date: "2026-03-14",
    });
    const out = await renameReceiptFile(t.repos, receipt.id);
    expect(renames).toEqual([
      {
        relativePath: "receipts/Personal/Undated/undated Sold To.pdf",
        area: "receipts",
        folder: ["Personal", "2026"],
        targetName: "2026-03-14 Contoso Office.pdf",
      },
    ]);
    expect(out.renamed).toBe(true);
    expect((await t.repos.receipts.get(receipt.id))?.archived_path).toBe(
      "receipts/Personal/2026/2026-03-14 Contoso Office.pdf",
    );
    const again = await renameReceiptFile(t.repos, receipt.id);
    expect(again.renamed).toBe(false);
  });

  it("renames the file when the receipt is saved with a new merchant and date", async () => {
    await t.repos.receipts.insert({
      business_id: null,
      merchant: "Sold To",
      receipt_date: "2026-04-02",
      archived_path: "receipts/Personal/2026/2026-04-02 Sold To.pdf",
      sha256: "c".repeat(64),
      original_name: "scan.pdf",
    });
    const user = userEvent.setup();
    render(<ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /^Edit receipt/ }));
    const merchant = await screen.findByRole("textbox", { name: "Merchant" });
    await user.clear(merchant);
    await user.type(merchant, "Litware Garage");
    await user.click(screen.getByRole("button", { name: "Save Receipt" }));
    await waitFor(async () =>
      expect((await t.repos.receipts.list())[0].archived_path).toBe(
        "receipts/Personal/2026/2026-04-02 Litware Garage.pdf",
      ),
    );
    expect(renames.map((r) => r.targetName)).toEqual(["2026-04-02 Litware Garage.pdf"]);
    expect(
      mocks.invoke.mock.calls.some(
        (c) =>
          c[0] === "bills_write_index" &&
          String((c[1] as { csvText?: string }).csvText).includes("2026-04-02 Litware Garage.pdf"),
      ),
    ).toBe(true);
  });
});

describe("Receipts tab: detail dialog", () => {
  it("opens the receipt detail in a dialog from the grid, not below it", async () => {
    await t.repos.receipts.insert({
      business_id: null,
      merchant: "Blue Heron Cafe",
      receipt_date: "2026-05-09",
      archived_path: "receipts/Personal/2026/2026-05-09 Blue Heron Cafe.pdf",
      sha256: "d".repeat(64),
      original_name: "scan.pdf",
    });
    const user = userEvent.setup();
    render(<ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />);
    await screen.findByRole("table", { name: "Receipts" });
    expect(screen.queryByRole("textbox", { name: "Merchant" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Edit receipt Blue Heron Cafe" }));
    const dialog = await screen.findByRole("dialog", { name: "Blue Heron Cafe" });
    expect(within(dialog).getByRole("textbox", { name: "Merchant" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Save Receipt" })).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Clicking the row itself opens it too.
    await user.click(screen.getByText("2026-05-09"));
    expect(await screen.findByRole("dialog", { name: "Blue Heron Cafe" })).toBeTruthy();
  });
});

describe("payee picker on an open Receipts page", () => {
  function Host() {
    const [version, setVersion] = React.useState(0);
    return (
      <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
        <button type="button" onClick={() => setVersion((n) => n + 1)}>
          Change elsewhere
        </button>
        <ReceiptsTab repos={t.repos} businesses={[]} version={0} onOpenPage={vi.fn()} />
      </AccountChangesContext.Provider>
    );
  }

  const options = () =>
    within(screen.getByRole("combobox", { name: "Payee" }))
      .getAllByRole("option")
      .map((o) => o.textContent);

  it("drops payees archived or deleted on another page, and marks the receipt's own archived payee", async () => {
    const own = await t.repos.payees.insert({ name: "Blue Heron Cafe" });
    const other = await t.repos.payees.insert({ name: "Northwind Supply" });
    const gone = await t.repos.payees.insert({ name: "Litware Garage" });
    await t.repos.receipts.insert({
      business_id: null,
      payee_id: own.id,
      receipt_date: "2026-04-02",
      archived_path: "receipts/Personal/2026/2026-04-02 Blue Heron Cafe.pdf",
      sha256: "b".repeat(64),
      original_name: "scan.pdf",
    });
    const user = userEvent.setup();
    render(<Host />);
    await user.click(await screen.findByRole("button", { name: /^Edit receipt/ }));
    await waitFor(() =>
      expect(options()).toEqual(["None", "Blue Heron Cafe", "Litware Garage", "Northwind Supply"]),
    );

    await t.repos.payees.archive(own.id);
    await t.repos.payees.archive(other.id);
    await t.repos.payees.delete(gone.id);
    await user.click(screen.getByRole("button", { name: "Change elsewhere" }));
    await waitFor(() => expect(options()).toEqual(["None", "Blue Heron Cafe (archived)"]));
  });

  it("resets a chosen payee that was deleted elsewhere, so Save does not fail", async () => {
    const gone = await t.repos.payees.insert({ name: "Litware Garage" });
    await t.repos.receipts.insert({
      business_id: null,
      receipt_date: "2026-04-02",
      archived_path: "receipts/Personal/2026/2026-04-02 receipt.pdf",
      sha256: "a".repeat(64),
      original_name: "scan.pdf",
    });
    const user = userEvent.setup();
    render(<Host />);
    await user.click(await screen.findByRole("button", { name: /^Edit receipt/ }));
    await waitFor(() => expect(options()).toContain("Litware Garage"));
    await user.selectOptions(screen.getByRole("combobox", { name: "Payee" }), "Litware Garage");
    await t.repos.payees.delete(gone.id);
    await user.click(screen.getByRole("button", { name: "Change elsewhere" }));
    await waitFor(() => expect(options()).toEqual(["None"]));
    expect((screen.getByRole("combobox", { name: "Payee" }) as HTMLSelectElement).value).toBe("");
    await user.click(screen.getByRole("button", { name: "Save Receipt" }));
    await waitFor(async () => expect(renames).toHaveLength(1));
    expect((await t.repos.receipts.list())[0].payee_id).toBeNull();
  });
});
