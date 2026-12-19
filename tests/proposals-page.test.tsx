// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ChangeSetStateError,
  commitChangeSet,
  stageChangeSet,
  updateTransaction,
  type ChangeSet,
  type Repositories,
} from "../src/core";
import { ProposalsPage } from "../src/pages/ProposalsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let bank: number;
let food: number;
let tx1: number;
let tx2: number;

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await ledger.getSystemAccount("root_asset"))!;
  const expense = (await ledger.getSystemAccount("root_expense"))!;
  bank = (
    await ledger.insertAccount({
      name: "Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    })
  ).id;
  food = (await ledger.insertAccount({ name: "Food", type: "EXPENSE", parent_id: expense.id })).id;
  const mk = async (memo: string) =>
    (
      await ledger.insertTransaction({
        date: "2026-01-05",
        memo,
        splits: [
          { account_id: bank, amount_cents: -500 },
          { account_id: food, amount_cents: 500 },
        ],
      })
    ).id;
  tx1 = await mk("one");
  tx2 = await mk("two");
});

afterEach(() => {
  cleanup();
  t.close();
  vi.restoreAllMocks();
});

async function stageMemos(title = "Tidy memos"): Promise<ChangeSet> {
  return stageChangeSet(t.repos, {
    title,
    origin: "agent",
    conversation_id: null,
    items: [
      {
        kind: "edit_transaction_memo",
        transaction_id: tx1,
        split_index: null,
        account_id: null,
        before: { memo: "one" },
        after: { memo: "ONE" },
      },
      {
        kind: "edit_transaction_memo",
        transaction_id: tx2,
        split_index: null,
        account_id: null,
        before: { memo: "two" },
        after: { memo: "TWO" },
      },
    ],
  });
}

async function editMemoElsewhere(id: number, memo: string): Promise<void> {
  const tx = (await t.repos.ledger.getTransaction(id))!;
  await updateTransaction(t.repos.ledger, id, {
    date: tx.date,
    payee_id: tx.payee_id,
    memo,
    source: tx.source,
    external_ref: tx.external_ref,
    source_sheet: tx.source_sheet,
    source_row: tx.source_row,
    source_col: tx.source_col,
    occurrence_index: tx.occurrence_index,
    import_account_id: tx.import_account_id,
    import_amount_cents: tx.import_amount_cents,
    splits: [...tx.splits]
      .sort((a, b) => a.id - b.id)
      .map((x) => ({
        account_id: x.account_id,
        amount_cents: x.amount_cents,
        memo: x.memo,
        reconcile_state: x.reconcile_state,
      })),
  });
}

const memoOf = async (id: number) => (await t.repos.ledger.getTransaction(id))!.memo;

async function renderPage(repos: Repositories = t.repos, focus?: number) {
  const user = userEvent.setup();
  const view = render(<ProposalsPage repos={repos} focusChangeSetId={focus ?? null} />);
  await screen.findByRole("table", { name: "Proposals" });
  return { user, root: within(view.container) };
}

const commitBtn = (root: ReturnType<typeof within>) =>
  root.getByRole("button", { name: "Commit accepted" }) as HTMLButtonElement;

describe("ProposalsPage", () => {
  it("lists a staged set with pending rows and Commit disabled until one is accepted", async () => {
    await stageMemos();
    const { user, root } = await renderPage();
    expect(root.getByRole("heading", { name: "Tidy memos" })).toBeTruthy();
    expect(root.getAllByText("Edit transaction memo")).toHaveLength(2);
    expect(commitBtn(root).disabled).toBe(true);
    const accept = root.getByRole("button", { name: "Accept row 1: Edit transaction memo" });
    expect(accept.getAttribute("aria-pressed")).toBe("false");
    await user.click(accept);
    expect(accept.getAttribute("aria-pressed")).toBe("true");
    expect(commitBtn(root).disabled).toBe(false);
  });

  it("commits accepted rows only, reports the count and moves the set to History", async () => {
    await stageMemos();
    const { user, root } = await renderPage();
    await user.click(root.getByRole("button", { name: "Accept row 1: Edit transaction memo" }));
    await user.click(root.getByRole("button", { name: "Reject row 2: Edit transaction memo" }));
    await user.click(commitBtn(root));
    expect((await root.findByRole("status")).textContent).toBe("Applied 1 change");
    expect(await memoOf(tx1)).toBe("ONE");
    expect(await memoOf(tx2)).toBe("two");
    expect(root.getByRole("article", { name: "History: Tidy memos" })).toBeTruthy();
    expect(root.queryByRole("button", { name: "Commit accepted" })).toBeNull();
  });

  it("Accept all then commit applies every row", async () => {
    await stageMemos();
    const { user, root } = await renderPage();
    await user.click(root.getByRole("button", { name: "Accept all" }));
    await user.click(commitBtn(root));
    await root.findByText("Applied 2 changes");
    expect(await memoOf(tx2)).toBe("TWO");
  });

  it("Reject set asks for confirmation; Keep cancels, confirming lists the set in History", async () => {
    await stageMemos();
    const { user, root } = await renderPage();
    await user.click(root.getByRole("button", { name: "Reject set" }));
    expect(await screen.findByText("Reject this set?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect((await t.repos.changeSets.list())[0].status).toBe("staged");
    await user.click(root.getByRole("button", { name: "Reject set" }));
    await user.click(await screen.findByRole("button", { name: "Confirm reject" }));
    await root.findByRole("article", { name: "History: Tidy memos" });
    expect(await memoOf(tx1)).toBe("one");
    expect((await t.repos.changeSets.list())[0].status).toBe("rejected");
  });

  it("Undo asks for confirmation, then restores the book", async () => {
    const set = await stageMemos();
    await t.repos.changeSets.setDecisions(
      set.id,
      set.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
    );
    await commitChangeSet(t.repos, set.id);
    expect(await memoOf(tx1)).toBe("ONE");
    const { user, root } = await renderPage();
    await user.click(root.getByRole("button", { name: "Undo Tidy memos" }));
    expect(await screen.findByText("Undo 2 changes?")).toBeTruthy();
    expect(await memoOf(tx1)).toBe("ONE");
    await user.click(screen.getByRole("button", { name: "Confirm undo" }));
    await root.findByText("Undid 2 changes");
    expect(await memoOf(tx1)).toBe("one");
    expect(root.queryByRole("button", { name: "Undo Tidy memos" })).toBeNull();
  });

  it("a stale commit lists the affected row and keeps the set staged", async () => {
    await stageMemos();
    const { user, root } = await renderPage();
    await editMemoElsewhere(tx1, "edited elsewhere");
    await user.click(root.getByRole("button", { name: "Accept all" }));
    await user.click(commitBtn(root));
    const alert = await root.findByRole("alert");
    expect(alert.textContent).toContain("changed since it was proposed");
    expect(alert.textContent).toContain("Row 1: Edit transaction memo");
    expect(root.getByRole("button", { name: "Commit accepted" })).toBeTruthy();
    expect(await memoOf(tx2)).toBe("two");
  });

  it("a stale undo lists the affected rows and keeps the set committed", async () => {
    const set = await stageMemos();
    await t.repos.changeSets.setDecisions(
      set.id,
      set.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
    );
    await commitChangeSet(t.repos, set.id);
    const { user, root } = await renderPage();
    await editMemoElsewhere(tx2, "edited elsewhere");
    await user.click(root.getByRole("button", { name: "Undo Tidy memos" }));
    await user.click(await screen.findByRole("button", { name: "Confirm undo" }));
    const alert = await root.findByRole("alert");
    expect(alert.textContent).toContain(
      "Row 2: Edit transaction memo — changed since it was proposed",
    );
    expect(await memoOf(tx1)).toBe("ONE");
    expect(root.getByRole("button", { name: "Undo Tidy memos" })).toBeTruthy();
  });

  it("shows other errors by message", async () => {
    const set = await stageMemos();
    const repos = {
      ...t.repos,
      changeSets: {
        ...t.repos.changeSets,
        markRejected: async () => {
          throw new ChangeSetStateError(`Change set ${set.id} exploded.`);
        },
      },
    } as Repositories;
    const { user, root } = await renderPage(repos);
    await user.click(root.getByRole("button", { name: "Reject set" }));
    await user.click(await screen.findByRole("button", { name: "Confirm reject" }));
    expect((await root.findByRole("alert")).textContent).toContain("exploded");
  });

  it("disables the buttons while a call is in flight", async () => {
    await stageMemos();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const real = t.repos.changeSets.markRejected;
    const repos = {
      ...t.repos,
      changeSets: {
        ...t.repos.changeSets,
        markRejected: async (id: number, at: string) => {
          await gate;
          return real(id, at);
        },
      },
    } as Repositories;
    const { user, root } = await renderPage(repos);
    await user.click(root.getByRole("button", { name: "Reject set" }));
    await user.click(await screen.findByRole("button", { name: "Confirm reject" }));
    await waitFor(() => {
      expect((root.getByRole("button", { name: "Reject set" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
    });
    expect((root.getByRole("button", { name: "Accept all" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (
        root.getByRole("button", {
          name: "Accept row 1: Edit transaction memo",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await act(async () => {
      release();
      await gate;
    });
    await root.findByRole("article", { name: "History: Tidy memos" });
  });

  it("highlights the focused set and gives controls keyboard-reachable names", async () => {
    const set = await stageMemos();
    const { user, root } = await renderPage(t.repos, set.id);
    const article = root.getByRole("article", { name: "Staged: Tidy memos" });
    expect(article.className).toContain("proposal-set--focused");
    // The status filter is the first stop, then the grid; the detail controls follow.
    await user.tab();
    expect(document.activeElement).toBe(root.getByRole("combobox", { name: "Show" }));
    for (const name of ["Accept all", "Reject all", "Commit accepted", "Reject set"]) {
      expect(root.getByRole("button", { name })).toBeTruthy();
    }
  });
});

async function commitAll(set: ChangeSet): Promise<void> {
  await t.repos.changeSets.setDecisions(
    set.id,
    set.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
  );
  await commitChangeSet(t.repos, set.id);
}

describe("ProposalsPage grid and delete", () => {
  it("lists every set as one grid row and filters by status", async () => {
    await stageMemos("New memos");
    await commitAll(await stageMemos("Old memos"));
    const { user, root } = await renderPage();
    const grid = root.getByRole("table", { name: "Proposals" });
    expect(within(grid).getByText("Old memos")).toBeTruthy();
    expect(within(grid).getByText("New memos")).toBeTruthy();
    // the newest staged set opens by default
    expect(root.getByRole("article", { name: "Staged: New memos" })).toBeTruthy();

    await user.selectOptions(root.getByRole("combobox", { name: "Show" }), "committed");
    expect(within(grid).queryByText("New memos")).toBeNull();
    expect(within(grid).getByText("Old memos")).toBeTruthy();
  });

  it("deletes checked sets after confirmation; Keep deletes nothing; the ledger keeps applied changes", async () => {
    await stageMemos("New memos");
    await commitAll(await stageMemos("Old memos"));
    const { user, root } = await renderPage();
    const del = () => root.getByRole("button", { name: /Delete Selected/ }) as HTMLButtonElement;
    expect(del().disabled).toBe(true);

    await user.click(root.getByRole("checkbox", { name: "Select Old memos" }));
    await user.click(root.getByRole("checkbox", { name: "Select New memos" }));
    expect(del().textContent).toContain("Delete Selected (2)");

    await user.click(del());
    expect(await screen.findByText("Delete 2 proposals?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect(await t.repos.changeSets.list()).toHaveLength(2);

    await user.click(del());
    await user.click(await screen.findByRole("button", { name: "Delete Proposals" }));
    await root.findByText("Deleted 2 proposals");
    expect(await t.repos.changeSets.list()).toHaveLength(0);
    expect(await memoOf(tx1)).toBe("ONE");
    expect(await root.findByText("Nothing to review")).toBeTruthy();
  });

  it("deletes the open set from its detail panel", async () => {
    await stageMemos("New memos");
    const { user, root } = await renderPage();
    await user.click(root.getByRole("button", { name: "Delete New memos" }));
    expect(await screen.findByText("Delete “New memos”?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Delete Proposals" }));
    await root.findByText("Deleted 1 proposal");
    expect(await memoOf(tx1)).toBe("one");
  });
});

describe("changeSets.delete", () => {
  it("removes sets with their items, ignores unknown ids and reports the count", async () => {
    const a = await stageMemos("A");
    const b = await stageMemos("B");
    expect(await t.repos.changeSets.delete([a.id, 9999, a.id])).toBe(1);
    expect(await t.repos.changeSets.get(a.id)).toBeNull();
    expect((await t.repos.changeSets.get(b.id))?.items).toHaveLength(2);
    expect(await t.repos.changeSets.delete([])).toBe(0);
  });
});
