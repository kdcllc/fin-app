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
});
