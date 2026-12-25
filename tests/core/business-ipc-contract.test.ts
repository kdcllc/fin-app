import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SAMPLE_ARCHIVED_FILE,
  SAMPLE_ESTIMATE_RENDER_SPEC,
  SAMPLE_EXISTING_DOCUMENT,
  SAMPLE_IPC_ERRORS,
  SAMPLE_RENDER_SPEC,
  SAMPLE_STATEMENT_SPEC,
  SAMPLE_TRACKER_WORKBOOK,
} from "../../src/core/business/business-ipc-samples";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/business");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

describe("business IPC contract fixtures", () => {
  it("render-spec.json equals the TS samples", () => {
    const sample = {
      spec: SAMPLE_RENDER_SPEC,
      estimateSpec: SAMPLE_ESTIMATE_RENDER_SPEC,
      archived: SAMPLE_ARCHIVED_FILE,
      existing: SAMPLE_EXISTING_DOCUMENT,
    };
    expect(JSON.parse(fixture("render-spec.json"))).toEqual(sample);
    expect(fixture("render-spec.json")).toBe(JSON.stringify(sample, null, 2));
  });

  it("tracker-workbook.json equals the TS sample", () => {
    expect(JSON.parse(fixture("tracker-workbook.json"))).toEqual(SAMPLE_TRACKER_WORKBOOK);
    expect(fixture("tracker-workbook.json")).toBe(JSON.stringify(SAMPLE_TRACKER_WORKBOOK, null, 2));
  });

  it("ipc-errors.json equals the TS sample and covers every error kind", () => {
    expect(JSON.parse(fixture("ipc-errors.json"))).toEqual(SAMPLE_IPC_ERRORS);
    expect(fixture("ipc-errors.json")).toBe(JSON.stringify(SAMPLE_IPC_ERRORS, null, 2));
    expect(SAMPLE_IPC_ERRORS.archive.map((e) => e.kind)).toEqual([
      "no_book_open",
      "io",
      "render",
      "invalid_logo",
      "not_implemented",
    ]);
    expect(SAMPLE_IPC_ERRORS.tracker.map((e) => e.kind)).toEqual([
      "missing_file",
      "non_xlsx",
      "open_failed",
      "read_failed",
      "not_implemented",
    ]);
  });

  it("the render spec sample populates every field", () => {
    for (const [key, value] of Object.entries(SAMPLE_RENDER_SPEC)) {
      expect(value, key).not.toBeNull();
    }
    expect(SAMPLE_RENDER_SPEC.lines.some((l) => l.kind === "hourly")).toBe(true);
    expect(SAMPLE_RENDER_SPEC.lines).toHaveLength(2);
  });

  it("the render spec sample populates every line field", () => {
    for (const line of SAMPLE_RENDER_SPEC.lines) {
      for (const [key, value] of Object.entries(line)) {
        expect(value, key).not.toBeNull();
      }
    }
    expect(SAMPLE_RENDER_SPEC.lines[1].date).toBe("2026-02-15");
  });

  it("the estimate sample is an unpaid Estimate", () => {
    expect(SAMPLE_ESTIMATE_RENDER_SPEC.title).toBe("Estimate");
    expect(SAMPLE_ESTIMATE_RENDER_SPEC.number).toBe("Q-20260001");
    expect(SAMPLE_ESTIMATE_RENDER_SPEC.paidCents).toBe(0);
    expect(SAMPLE_ESTIMATE_RENDER_SPEC.balanceCents).toBe(73319);
    expect(SAMPLE_ESTIMATE_RENDER_SPEC.dueDate).toBe("2026-03-31");
  });

  it("statement-spec.json equals the TS sample", () => {
    expect(JSON.parse(fixture("statement-spec.json"))).toEqual(SAMPLE_STATEMENT_SPEC);
    expect(fixture("statement-spec.json")).toBe(JSON.stringify(SAMPLE_STATEMENT_SPEC, null, 2));
  });

  it("the statement sample is fully populated and internally consistent", () => {
    const s = SAMPLE_STATEMENT_SPEC;
    for (const [key, value] of Object.entries(s)) expect(value, key).not.toBeNull();
    expect(s.openInvoices.length).toBeGreaterThanOrEqual(2);
    expect(s.recentPayments.length).toBeGreaterThanOrEqual(1);
    expect(s.aging.map((b) => b.label)).toEqual(["Current", "1-30", "31-60", "61-90", "90+"]);
    const open = s.openInvoices.reduce((n, i) => n + i.balanceCents, 0);
    expect(s.totalDueCents).toBe(open);
    expect(s.aging.reduce((n, b) => n + b.amountCents, 0)).toBe(open);
  });
});
