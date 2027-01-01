// @vitest-environment jsdom
/**
 * The catalog review dialog with a large list: 330 invented brokers (.test domains only), filter
 * chips, search, bulk selection, counts, the empty state and the Apply reason.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CatalogChange, CatalogRefreshPlan } from "../../src/core";
import type { Broker } from "../../src/core/privacy/data-broker-types";
import { CatalogRefreshDialog } from "../../src/modules/data-brokers/CatalogRefreshDialog";

const STATES = ["CA", "OR", "TX"] as const;
const pad = (i: number) => String(i).padStart(3, "0");

function broker(i: number): Broker {
  return {
    id: `sample-${pad(i)}`,
    name: `Sample Data ${pad(i)}`,
    domain: `sample${pad(i)}.test`,
    kind: "registered_broker",
    privacy_email: `privacy@sample${pad(i)}.test`,
    opt_out_url: null,
    hurdles: [],
    tier: "other",
    default_off: false,
    mail_domain: null,
    aliases: [],
  };
}

function change(i: number, kind: CatalogChange["kind"], selected: boolean): CatalogChange {
  const b = broker(i);
  return {
    // Every tenth row carries a state, to cover the registry label and the state search.
    ...(i % 10 === 0 && kind !== "removed" ? { state: STATES[(i / 10) % 3] } : {}),
    kind,
    mailbox_off_domain: false,
    broker_id: b.id,
    name: b.name,
    before:
      kind === "added"
        ? null
        : { privacy_email: "old@x.test", mail_domain: null, opt_out_url: null },
    after:
      kind === "removed"
        ? null
        : { privacy_email: b.privacy_email, mail_domain: null, opt_out_url: null },
    broker: kind === "removed" ? null : b,
    default_selected: selected,
  };
}

// 300 added (ticked), 20 changed (not ticked), 10 removed (ticked) = 330 selectable, 3 skipped.
function bigPlan(): CatalogRefreshPlan {
  const changes: CatalogChange[] = [];
  for (let i = 0; i < 300; i++) changes.push(change(i, "added", true));
  for (let i = 300; i < 320; i++) changes.push(change(i, "changed", false));
  for (let i = 320; i < 330; i++) changes.push(change(i, "removed", true));
  return {
    source_url: "https://catalog.test/list.json",
    registry_dates: { ca: "2026-01-01", or: "2026-01-02", tx: "2026-01-03" },
    changes,
    outcomes: [
      {
        upstream_id: "clash-one",
        name: "Clash One",
        outcome: "skipped",
        broker_id: null,
        reason: "duplicate_domain",
      },
      {
        upstream_id: "clash-two",
        name: "Clash Two",
        outcome: "skipped",
        broker_id: null,
        reason: "no_channel",
      },
      {
        upstream_id: "clash-three",
        name: "Clash Three",
        outcome: "skipped",
        broker_id: null,
        reason: "bad_domain",
      },
    ],
    not_registry: [],
    counts: {
      added: 300,
      removed: 10,
      changed: 20,
      reactivated: 0,
      unchanged: 5,
      merged: 0,
      skipped: 3,
      not_registry: 0,
    },
  };
}

function setup(over: Partial<{ busy: boolean }> = {}) {
  const onApply = vi.fn();
  const onClose = vi.fn();
  render(
    <CatalogRefreshDialog
      plan={bigPlan()}
      busy={over.busy ?? false}
      onApply={onApply}
      onClose={onClose}
    />,
  );
  return { onApply, onClose, dlg: within(screen.getByRole("dialog")), user: userEvent.setup() };
}

afterEach(cleanup);

describe("CatalogRefreshDialog with 330 brokers", () => {
  it("shows a chip per kind with its count and the selected count", () => {
    const { dlg } = setup();
    const chips = within(dlg.getByRole("group", { name: "Show change kinds" }));
    expect(chips.getByRole("button", { name: "New brokers 300" })).toBeTruthy();
    expect(chips.getByRole("button", { name: "Changed contacts 20" })).toBeTruthy();
    expect(chips.getByRole("button", { name: "Removed brokers 10" })).toBeTruthy();
    expect(chips.getByRole("button", { name: "Skipped rows 3" })).toBeTruthy();
    expect(dlg.getByRole("status").textContent).toBe("310 of 330 selected");
    expect(dlg.getByRole("button", { name: "Apply 310 changes" })).toBeTruthy();
  });

  it("shows each broker's state next to its site, and searches by code and by name", async () => {
    const { dlg, user } = setup();
    // Row 0 is CA, row 10 is OR, row 20 is TX; row 1 has no state.
    expect(dlg.getByText("sample000.test · CA")).toBeTruthy();
    expect(dlg.getByText("sample010.test · OR")).toBeTruthy();
    expect(dlg.getByText("sample001.test")).toBeTruthy();
    await user.type(dlg.getByRole("searchbox"), "oregon");
    await waitFor(() => expect(dlg.queryByText("Sample Data 000")).toBeNull());
    expect(dlg.getByText("Sample Data 010")).toBeTruthy();
    expect(dlg.getByText("Sample Data 040")).toBeTruthy();
    expect(dlg.queryByText("Sample Data 020")).toBeNull();
    await user.clear(dlg.getByRole("searchbox"));
    await user.type(dlg.getByRole("searchbox"), "tx");
    await waitFor(() => expect(dlg.queryByText("Sample Data 010")).toBeNull());
    expect(dlg.getByText("Sample Data 020")).toBeTruthy();
  });

  it("filters by search text and by kind chip", async () => {
    const { dlg, user } = setup();
    await user.type(dlg.getByRole("searchbox"), "sample305");
    await waitFor(() => expect(dlg.queryByText("Sample Data 004")).toBeNull());
    expect(dlg.getByText("Sample Data 305")).toBeTruthy();
    expect(dlg.getByRole("heading", { name: "Contact changed (1)" })).toBeTruthy();
    expect(dlg.queryByRole("heading", { name: /^Added/ })).toBeNull();
    // Chip counts follow the search.
    expect(dlg.getByRole("button", { name: "New brokers 0" })).toBeTruthy();

    await user.clear(dlg.getByRole("searchbox"));
    await waitFor(() => expect(dlg.getByText("Sample Data 004")).toBeTruthy());
    await user.click(dlg.getByRole("button", { name: "Removed brokers 10" }));
    expect(dlg.getByRole("heading", { name: "No longer registered (10)" })).toBeTruthy();
    expect(dlg.queryByRole("heading", { name: /^Added/ })).toBeNull();
  });

  it("selects all shown and clears the selection, counting only selectable rows", async () => {
    const { dlg, user } = setup();
    await user.click(dlg.getByRole("button", { name: "Changed contacts 20" }));
    await user.click(dlg.getByRole("button", { name: "Select all shown" }));
    expect(dlg.getByRole("status").textContent).toBe("330 of 330 selected");
    expect(dlg.getByRole("button", { name: "Apply 330 changes" })).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Clear selection" }));
    expect(dlg.getByRole("status").textContent).toBe("0 of 330 selected");
  });

  it("lists skipped rows with their reason and no checkbox", async () => {
    const { dlg, user } = setup();
    await user.click(dlg.getByRole("button", { name: "Skipped rows 3" }));
    expect(dlg.getByText("Clash One")).toBeTruthy();
    expect(dlg.getByText("Skipped: same site as another row")).toBeTruthy();
    expect(dlg.queryAllByRole("checkbox")).toHaveLength(0);
    // Select all shown has nothing to select here, and says why.
    const btn = dlg.getByRole("button", { name: "Select all shown" });
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(dlg.getByText("No selectable brokers are shown.")).toBeTruthy();
  });

  it("shows a no-match state with a Clear filter action", async () => {
    const { dlg, user } = setup();
    await user.type(dlg.getByRole("searchbox"), "zzzz-nothing");
    expect(await dlg.findByText(/No brokers match “zzzz-nothing”\./)).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Clear filter" }));
    expect(await dlg.findByRole("heading", { name: "Added (300)" })).toBeTruthy();
    expect((dlg.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  });

  it("collapses a group", async () => {
    const { dlg, user } = setup();
    const toggle = dlg.getByRole("button", { name: /Added \(300\)/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById(toggle.getAttribute("aria-controls") ?? "")?.hidden).toBe(true);
  });

  it("disables Apply with a reason when nothing is selected, and ignores the click", async () => {
    const { dlg, user, onApply } = setup();
    await user.click(dlg.getByRole("button", { name: "Clear selection" }));
    const apply = dlg.getByRole("button", { name: "Apply 0 changes" });
    expect(apply.getAttribute("aria-disabled")).toBe("true");
    expect(apply.getAttribute("aria-describedby")).toBeTruthy();
    expect(dlg.getByText("Select at least one change to apply.")).toBeTruthy();
    await user.click(apply);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("applies the selection, and says Applying… while it runs", async () => {
    const first = setup();
    await first.user.click(first.dlg.getByRole("button", { name: "Apply 310 changes" }));
    expect(first.onApply).toHaveBeenCalledTimes(1);
    expect(first.onApply.mock.calls[0][0].size).toBe(310);
    cleanup();
    setup({ busy: true });
    const busyBtn = screen.getByRole("button", { name: "Applying…" });
    expect((busyBtn as HTMLButtonElement).disabled).toBe(true);
    expect(busyBtn.getAttribute("aria-busy")).toBe("true");
  });

  it("F9: Select all shown skips rows in a folded group, and the text says so", async () => {
    const { dlg, user } = setup();
    expect(dlg.getByText(/Select all shown skips groups that are folded/)).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Clear selection" }));
    await user.click(dlg.getByRole("button", { name: /Added \(300\)/ })); // fold Added
    await user.click(dlg.getByRole("button", { name: "Select all shown" }));
    // Only the 20 changed and 10 removed rows (unfolded) were ticked.
    expect(dlg.getByText("30 of 330 selected")).toBeTruthy();
  });

  it("F9: the search label mentions state", () => {
    const { dlg } = setup();
    expect(dlg.getByLabelText(/by name, site, mailbox or state/)).toBeTruthy();
  });

  it("F9: the empty text is correct when only chips filter", async () => {
    const { dlg, user } = setup();
    // 'Registered again' has no rows, so use a search that empties one chip's kind instead.
    await user.click(dlg.getByRole("button", { name: "Changed contacts 20" }));
    await user.type(dlg.getByRole("searchbox"), "sample000");
    expect(await dlg.findByText(/No brokers match “sample000” in the chosen kinds/)).toBeTruthy();
    await user.clear(dlg.getByRole("searchbox"));
    // Chips alone never produce the search advice (and with rows present, no empty text).
    await waitFor(() => expect(dlg.queryByText(/Try a shorter name/)).toBeNull());
  });

  it("F9: a row that would clash shows a marker before Apply", async () => {
    const plan = bigPlan();
    const [a, b] = plan.changes;
    const clashing: CatalogChange = {
      ...b,
      broker:
        b.broker === null
          ? null
          : {
              ...b.broker,
              domain: a.broker?.domain ?? "x.test",
              privacy_email: `other@${a.broker?.domain ?? "x.test"}`,
            },
    };
    const onApply = vi.fn();
    render(
      <CatalogRefreshDialog
        plan={{ ...plan, changes: [a, clashing, ...plan.changes.slice(2)] }}
        busy={false}
        onApply={onApply}
        onClose={vi.fn()}
      />,
    );
    const dlg = within(screen.getByRole("dialog"));
    expect(dlg.getAllByText(/Would clash with/).length).toBe(2);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("marks a row that clashes with an unselected existing catalog entry", () => {
    const plan = bigPlan();
    const a = plan.changes[0];
    const existing: Broker = { ...broker(900), domain: a.broker?.domain ?? "x.test" };
    render(
      <CatalogRefreshDialog
        plan={plan}
        catalog={[existing]}
        busy={false}
        onApply={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dlg = within(screen.getByRole("dialog"));
    expect(
      dlg.getAllByText(/Would clash with Sample Data 900: this one is skipped on Apply/).length,
    ).toBe(1);
  });

  it("F9: chip names include a noun", () => {
    const { dlg } = setup();
    for (const name of ["New brokers 300", "Changed contacts 20", "Removed brokers 10"]) {
      expect(dlg.getByRole("button", { name })).toBeTruthy();
    }
  });
});
