// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { renderChatText } from "../src/pages/chat-render";

function html(text: string): HTMLElement {
  const { container } = render(<div>{renderChatText(text)}</div>);
  return container;
}

describe("renderChatText", () => {
  afterEach(cleanup);

  it("renders paragraphs split on blank lines", () => {
    const c = html("First paragraph.\n\nSecond paragraph.");
    const ps = c.querySelectorAll("p");
    expect(ps).toHaveLength(2);
    expect(ps[0].textContent).toBe("First paragraph.");
    expect(ps[1].textContent).toBe("Second paragraph.");
  });

  it("renders - and * bullets as one list", () => {
    const c = html("- one\n* two\n- three");
    const items = c.querySelectorAll("ul > li");
    expect(Array.from(items).map((i) => i.textContent)).toEqual(["one", "two", "three"]);
  });

  it("renders text before a list as a paragraph and the bullets as a list", () => {
    const c = html("Intro line\n- a\n- b");
    expect(c.querySelectorAll("p")).toHaveLength(1);
    expect(c.querySelectorAll("li")).toHaveLength(2);
  });

  it("renders **bold** as strong and leaves unmatched markers literal", () => {
    const c = html("Total was **$1,234.50** today and **open");
    expect(c.querySelector("strong")?.textContent).toBe("$1,234.50");
    expect(c.textContent).toBe("Total was $1,234.50 today and **open");
  });

  it("renders a script tag as literal text", () => {
    const c = html("<script>alert(1)</script>");
    expect(c.querySelector("script")).toBeNull();
    expect(c.textContent).toBe("<script>alert(1)</script>");
  });

  it("renders an img onerror payload as literal text", () => {
    const c = html('<img src=x onerror="alert(1)">');
    expect(c.querySelector("img")).toBeNull();
    expect(c.textContent).toBe('<img src=x onerror="alert(1)">');
  });

  it("renders markdown links and bare URLs as plain text with no anchors", () => {
    const c = html("[x](http://evil) and http://evil.example/path");
    expect(c.querySelectorAll("a")).toHaveLength(0);
    expect(c.textContent).toBe("[x](http://evil) and http://evil.example/path");
  });

  it("keeps a bold marker adjacent to a star bullet from becoming a list", () => {
    const c = html("**Heading**");
    expect(c.querySelector("ul")).toBeNull();
    expect(c.querySelector("strong")?.textContent).toBe("Heading");
  });

  describe("tables", () => {
    const TABLE =
      "| Item | Qty | Price |\n| --- | :---: | ---: |\n| **Pens** | 2 | $4.00 |\n| Ink | 1 | $9.50 |";

    it("renders a pipe table with header cells, alignment and bold in cells", () => {
      const c = html(`Here it is:\n\n${TABLE}`);
      const table = c.querySelector("table.chat-table") as HTMLTableElement;
      expect(table).not.toBeNull();
      expect(Array.from(table.querySelectorAll("th")).map((h) => h.textContent)).toEqual([
        "Item",
        "Qty",
        "Price",
      ]);
      expect(table.querySelectorAll("th")[0].getAttribute("scope")).toBe("col");
      expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
      expect(table.querySelector("tbody td strong")?.textContent).toBe("Pens");
      const price = table.querySelectorAll("tbody tr")[0].querySelectorAll("td")[2];
      expect(price.classList.contains("chat-amount")).toBe(true);
      expect(price.textContent).toBe("$4.00");
      expect(table.querySelectorAll("tbody td")[0].classList.contains("chat-amount")).toBe(false);
      expect(c.querySelector(".chat-table-wrap")).not.toBeNull();
      expect(c.querySelectorAll("p")).toHaveLength(1);
    });

    it("keeps a table without its separator row as text (still streaming)", () => {
      const c = html("| Item | Qty |\n| Pens | 2 |");
      expect(c.querySelector("table")).toBeNull();
      expect(c.querySelector("p")?.textContent).toContain("| Item | Qty |");
    });

    it("accepts one- and two-dash separators such as |:-:| and |:--|", () => {
      const c = html("| A | B |\n|:-:|:--|\n| 1 | 2 |");
      expect(c.querySelector("table")).not.toBeNull();
      expect(c.querySelectorAll("th")).toHaveLength(2);
    });

    it("widens the table for a row with more cells than the header", () => {
      const c = html("| A | B |\n|---|---|\n| 1 | 2 | $7.00 |");
      expect(c.querySelectorAll("th")).toHaveLength(3);
      const tds = c.querySelectorAll("tbody tr")[0].querySelectorAll("td");
      expect(tds).toHaveLength(3);
      expect(tds[2].textContent).toBe("$7.00");
    });

    it("keeps a separator row with the wrong number of cells as text", () => {
      const c = html("| A | B |\n| --- |\n| 1 | 2 |");
      expect(c.querySelector("table")).toBeNull();
    });

    it("pads short rows and keeps escaped pipes and markup literal", () => {
      const c = html("| A | B |\n|---|---|\n| x \\| y |\n| <b>z</b> | 2 |");
      const rows = c.querySelectorAll("tbody tr");
      expect(rows[0].querySelectorAll("td")).toHaveLength(2);
      expect(rows[0].querySelectorAll("td")[0].textContent).toBe("x | y");
      expect(rows[0].querySelectorAll("td")[1].textContent).toBe("");
      expect(rows[1].querySelector("b")).toBeNull();
      expect(rows[1].textContent).toContain("<b>z</b>");
    });

    it("renders text and a bullet list around a table", () => {
      const c = html("Before\n- a\n- b\n| H |\n| --- |\n| v |\nAfter");
      expect(c.querySelectorAll("ul > li")).toHaveLength(2);
      expect(c.querySelectorAll("table")).toHaveLength(1);
      expect(c.textContent).toContain("After");
    });
  });
});
