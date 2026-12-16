// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ActionReason,
  Button,
  ColumnChooser,
  ConfirmDialog,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  InlineAlert,
  Money,
  TabPanel,
  Tabs,
  TextInput,
  Toolbar,
  ToolbarButton,
} from "../../src/components";

afterEach(cleanup);

describe("ActionReason", () => {
  it("renders an empty status element without text and the text with it", () => {
    const { rerender } = render(<ActionReason id="why" className="extra" />);
    const el = screen.getByRole("status");
    expect(el.id).toBe("why");
    expect(el.textContent).toBe("");
    expect(el.className).toMatch(/ui-action-reason/);
    expect(el.className).toMatch(/extra/);
    rerender(<ActionReason id="why">Pick an account first.</ActionReason>);
    expect(screen.getByRole("status").textContent).toBe("Pick an account first.");
    rerender(<ActionReason id="why">{null}</ActionReason>);
    expect(screen.getByRole("status").textContent).toBe("");
  });
});

describe("IconButton", () => {
  it("exposes label as aria-label and title", () => {
    render(<IconButton label="Delete row" icon={<span />} />);
    const button = screen.getByRole("button", { name: "Delete row" });
    expect(button.getAttribute("aria-label")).toBe("Delete row");
    expect(button.getAttribute("title")).toBe("Delete row");
  });
});

describe("Toolbar", () => {
  it("uses roving focus with arrows, Home and End and skips disabled items", async () => {
    const user = userEvent.setup();
    render(
      <Toolbar aria-label="Actions">
        <ToolbarButton label="New" shortcut="Ctrl+N" />
        <ToolbarButton label="Edit" disabled />
        <ToolbarButton label="Delete" />
        <ToolbarButton label="Print" />
      </Toolbar>,
    );
    expect(screen.getByRole("toolbar", { name: "Actions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New" }).getAttribute("title")).toBe("New (Ctrl+N)");
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New" }));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Delete" }));
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Print" }));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New" }));
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Print" }));
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New" }));
    expect(screen.getByRole("button", { name: "Print" }).tabIndex).toBe(-1);
  });
});

function TabsHarness({ onClose }: { onClose: (id: string) => void }) {
  const [selected, setSelected] = useState("a");
  return (
    <>
      <Tabs
        aria-label="Views"
        idPrefix="t"
        selectedId={selected}
        onSelect={setSelected}
        onClose={onClose}
        tabs={[
          { id: "a", label: "Alpha", pinned: true, closable: true },
          { id: "b", label: "Beta", closable: true },
          { id: "c", label: "Gamma" },
        ]}
      />
      <TabPanel idPrefix="t" id="a" selected={selected === "a"}>
        panel-a
      </TabPanel>
      <TabPanel idPrefix="t" id="b" selected={selected === "b"}>
        panel-b
      </TabPanel>
    </>
  );
}

describe("TabPanel", () => {
  it("unmounts hidden children by default and keeps them with keepMounted", () => {
    render(
      <>
        <TabPanel idPrefix="p" id="a" selected={false}>
          <input aria-label="plain" />
        </TabPanel>
        <TabPanel idPrefix="p" id="b" selected={false} keepMounted>
          <input aria-label="kept" />
        </TabPanel>
      </>,
    );
    expect(screen.queryByLabelText("plain")).toBeNull();
    const kept = screen.getByLabelText("kept");
    expect(kept.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(true);
  });
});

describe("Tabs", () => {
  it("selects on click, navigates with arrows and closes closable tabs only", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<TabsHarness onClose={onClose} />);
    const alpha = screen.getByRole("tab", { name: "Alpha" });
    expect(alpha.getAttribute("aria-selected")).toBe("true");
    expect(alpha.getAttribute("aria-controls")).toBe("t-panel-a");
    expect(screen.getByText("panel-a")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "Beta" }));
    expect(screen.getByText("panel-b")).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Gamma" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Gamma" }));
    await user.keyboard("{Home}");
    expect(alpha.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowLeft}");
    const gamma = screen.getByRole("tab", { name: "Gamma" });
    expect(gamma.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(gamma);
    await user.keyboard("{Home}{End}");
    expect(gamma.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(gamma);
    await user.keyboard("{Home}");

    expect(screen.queryByRole("button", { name: "Close Alpha" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close Gamma" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Close Beta" }));
    expect(onClose).toHaveBeenCalledWith("b");
  });
});

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open it</button>
      <Dialog open={open} title="Edit thing" onClose={() => setOpen(false)}>
        <input aria-label="Name" />
      </Dialog>
    </>
  );
}

describe("Tabs icon", () => {
  it("renders a decorative icon before the label and keeps names label-only", () => {
    render(
      <Tabs
        aria-label="Views"
        idPrefix="i"
        selectedId="a"
        onSelect={() => {}}
        onClose={() => {}}
        tabs={[
          { id: "a", label: "Alpha", icon: <svg data-testid="ico" />, closable: true },
          { id: "b", label: "Beta" },
        ]}
      />,
    );
    const tab = screen.getByRole("tab", { name: "Alpha" });
    const icon = tab.querySelector(".ui-tab__icon");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.nextSibling?.textContent).toBe("Alpha");
    expect(screen.getByRole("button", { name: "Close Alpha" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Beta" }).querySelector(".ui-tab__icon")).toBeNull();
  });
});

describe("Tabs Delete key", () => {
  it("closes a selected closable tab and ignores pinned tabs", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<TabsHarness onClose={onClose} />);
    await user.click(screen.getByRole("tab", { name: "Alpha" }));
    await user.keyboard("{Delete}");
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("tab", { name: "Beta" }));
    await user.keyboard("{Delete}");
    expect(onClose).toHaveBeenCalledWith("b");
  });
});

describe("Dialog", () => {
  it("moves focus in, closes on Esc and returns focus to the opener", async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    const opener = screen.getByRole("button", { name: "Open it" });
    await user.click(opener);
    const dialog = document.querySelector("dialog") as HTMLDialogElement;
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
    expect(screen.getByText("Edit thing").id).toBe(dialog.getAttribute("aria-labelledby"));
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe("ConfirmDialog", () => {
  it("calls confirm and cancel callbacks", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Delete?"
        message="Really delete"
        confirmLabel="Delete"
        tone="danger"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

interface Row {
  id: string;
  name: string;
  cents: number;
}
const ROWS: Row[] = [
  { id: "1", name: "Rent", cents: -150000 },
  { id: "2", name: "Pay", cents: 300000 },
  { id: "3", name: "Food", cents: -4500 },
];

describe("DataTable", () => {
  const columns = [
    { id: "name", header: "Name", cell: (r: Row) => r.name, width: "lg" as const },
    {
      id: "amt",
      header: "Amount",
      cell: (r: Row) => <Money cents={r.cents} />,
      align: "end" as const,
      width: "sm" as const,
    },
  ];

  it("renders headers, rows, aria-rowcount and width classes without inline styles", () => {
    render(
      <DataTable aria-label="Rows" columns={columns} rows={ROWS} getRowId={(r) => r.id} zebra />,
    );
    const table = screen.getByRole("table", { name: "Rows" });
    expect(table.getAttribute("aria-rowcount")).toBe("4");
    expect(table.className).toContain("ui-table--zebra");
    expect(screen.getByRole("columnheader", { name: "Amount" }).className).toContain("ui-col--sm");
    expect(table.querySelector("col.ui-col--lg")).toBeTruthy();
    expect(table.querySelector("[style]")).toBeNull();
    expect(screen.getByText("Rent")).toBeTruthy();
  });

  it("shows the empty state slot", () => {
    render(
      <DataTable
        aria-label="Rows"
        columns={columns}
        rows={[]}
        getRowId={(r: Row) => r.id}
        emptyState={<EmptyState title="Nothing here" />}
      />,
    );
    expect(screen.getByText("Nothing here")).toBeTruthy();
  });

  it("selects by click and Up/Down keys", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <DataTable
        aria-label="Rows"
        columns={columns}
        rows={ROWS}
        getRowId={(r) => r.id}
        onSelect={onSelect}
      />,
    );
    await user.click(screen.getByText("Rent"));
    expect(onSelect).toHaveBeenLastCalledWith("1", ROWS[0]);
    await user.keyboard("{ArrowDown}");
    expect(onSelect).toHaveBeenLastCalledWith("2", ROWS[1]);
    expect(screen.getByText("Pay").closest("tr")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByText("Pay").closest("tr"));
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(onSelect).toHaveBeenLastCalledWith("1", ROWS[0]);
  });
});

describe("DataTable cell controls", () => {
  it("does not hijack Enter from a button inside a cell", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const onSelect = vi.fn();
    render(
      <DataTable
        aria-label="Rows"
        columns={[
          { id: "name", header: "Name", cell: (r: Row) => r.name },
          { id: "act", header: "Act", cell: () => <button onClick={onClick}>Go</button> },
        ]}
        rows={ROWS}
        getRowId={(r) => r.id}
        onSelect={onSelect}
      />,
    );
    screen.getAllByRole("button", { name: "Go" })[0].focus();
    await user.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("Button loading", () => {
  it("disables and sets aria-busy", () => {
    render(<Button loading>Save</Button>);
    const b = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.getAttribute("aria-busy")).toBe("true");
  });
});

describe("Money", () => {
  it("marks negatives with the negative class and keeps the sign", () => {
    render(
      <>
        <Money cents={-1234567} />
        <Money cents={500} />
        <Money cents={-500} tone="none" />
      </>,
    );
    const neg = screen.getByText("-$12,345.67");
    expect(neg.className).toContain("ui-money--negative");
    expect(screen.getByText("$5.00").className).not.toContain("ui-money--negative");
    expect(screen.getByText("-$5.00").className).not.toContain("ui-money--negative");
  });
});

describe("ColumnChooser", () => {
  const columns = [
    { id: "a", label: "Date" },
    { id: "b", label: "Payee" },
  ];

  it("toggles columns and never hides the last one", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Harness() {
      const [visible, setVisible] = useState(["a", "b"]);
      return (
        <ColumnChooser
          columns={columns}
          visible={visible}
          onChange={(v) => {
            onChange(v);
            setVisible(v);
          }}
        />
      );
    }
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(screen.getByRole("checkbox", { name: "Payee" }));
    expect(onChange).toHaveBeenLastCalledWith(["a"]);
    const last = screen.getByRole("checkbox", { name: "Date" }) as HTMLInputElement;
    expect(last.disabled).toBe(true);
    await user.click(last);
    expect(onChange).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("checkbox", { name: "Payee" }));
    expect(onChange).toHaveBeenLastCalledWith(["a", "b"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("checkbox", { name: "Date" })).toBeNull();
  });

  it("closes when focus leaves it", async () => {
    const user = userEvent.setup();
    render(
      <>
        <ColumnChooser columns={columns} visible={["a", "b"]} onChange={() => {}} />
        <button>Elsewhere</button>
      </>,
    );
    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.getByRole("checkbox", { name: "Date" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    expect(screen.queryByRole("checkbox", { name: "Date" })).toBeNull();
  });
});

describe("Field", () => {
  it("wires label, hint and error to the control", () => {
    render(
      <Field label="Amount" hint="Dollars" error="Required" required>
        {(props) => <TextInput {...props} />}
      </Field>,
    );
    const input = screen.getByLabelText(/Amount/);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    expect(describedBy.split(" ")).toHaveLength(2);
    expect(document.getElementById(describedBy.split(" ")[1])?.textContent).toBe("Required");
    expect(screen.getByRole("alert").textContent).toBe("Required");
  });

  it("clones props onto an element child and omits wiring when clean", () => {
    render(
      <Field label="Name">
        <TextInput />
      </Field>,
    );
    const input = screen.getByLabelText("Name");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("InlineAlert", () => {
  it("uses alert role for errors and status otherwise", () => {
    render(
      <>
        <InlineAlert tone="error">bad</InlineAlert>
        <InlineAlert tone="info">fyi</InlineAlert>
      </>,
    );
    expect(screen.getByRole("alert").textContent).toContain("bad");
    expect(screen.getByRole("status").textContent).toContain("fyi");
  });
});

describe("ConfirmDialog description", () => {
  it("points aria-describedby at the confirmation message", () => {
    render(
      <ConfirmDialog
        open
        title="Delete"
        message="This cannot be undone."
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    const dialog = document.querySelector("dialog")!;
    const message = screen.getByText("This cannot be undone.");
    expect(dialog.getAttribute("aria-describedby")).toBe(message.id);
    expect(message.id).not.toBe("");
  });
});
