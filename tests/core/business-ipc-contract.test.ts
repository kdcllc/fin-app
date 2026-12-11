import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SAMPLE_ARCHIVED_FILE,
  SAMPLE_EXISTING_DOCUMENT,
  SAMPLE_IPC_ERRORS,
  SAMPLE_RENDER_SPEC,
  SAMPLE_TRACKER_WORKBOOK,
} from "../../src/core/business-ipc-samples";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/business");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

describe("business IPC contract fixtures", () => {
  it("render-spec.json equals the TS samples", () => {
    const sample = {
      spec: SAMPLE_RENDER_SPEC,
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
});
