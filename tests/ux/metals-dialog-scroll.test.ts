import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "../../src/styles/pages/investments.css"), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (match === null) throw new Error(`no rule for ${selector}`);
  return match[1];
}

// WebKitGTK draws overlay scrollbars over content: a scrolling form covered the right edge of
// every field, and the dialog plus the form made two nested scroll areas.
describe("metal product dialog scrolling", () => {
  it("scrolls only the body, with a stable gutter for the scrollbar", () => {
    const body = rule(".metals-product-dialog .ui-dialog__body");
    expect(body).toMatch(/overflow-y:\s*auto/);
    expect(body).toMatch(/overflow-x:\s*hidden/);
    expect(body).toMatch(/scrollbar-gutter:\s*stable/);
    expect(body).toMatch(/min-height:\s*0/);
  });

  it("keeps the dialog and the form from scrolling on their own", () => {
    expect(rule(".ui-dialog.metals-product-dialog")).toMatch(/overflow:\s*hidden/);
    const form = rule(".metals-product-dialog .metals-form");
    expect(form).toMatch(/max-height:\s*none/);
    expect(form).toMatch(/overflow:\s*visible/);
  });
});
