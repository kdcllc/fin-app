/** Exact text of the investment report CSVs and the shared escape helper (invented values). */
import { describe, expect, it } from "vitest";
import { escapeCsvField, UTF8_BOM } from "../../src/core/csv-text";
import type { AllocationReport, NetWorthReport, PerformanceReport } from "../../src/core";
import {
  allocationCsv,
  netWorthCsv,
  performanceCsv,
} from "../../src/modules/investments/investment-reports-helpers";

describe("csv-text", () => {
  it("quotes commas, quotes and newlines and doubles quotes", () => {
    expect(escapeCsvField("plain")).toBe("plain");
    expect(escapeCsvField("a,b")).toBe('"a,b"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField("two\nlines")).toBe('"two\nlines"');
    expect(UTF8_BOM).toBe("\uFEFF");
  });
});

describe("investment report CSV text", () => {
  it("netWorthCsv", () => {
    const report: NetWorthReport = {
      points: [
        {
          date: "2025-01-31",
          assets_cents: 1_000_050,
          liabilities_cents: 30_000,
          net_cents: 970_050,
          flagged: 1,
        },
        {
          date: "2025-02-28",
          assets_cents: 20_000,
          liabilities_cents: 0,
          net_cents: 20_000,
          flagged: 0,
        },
      ],
      flags: [],
    };
    expect(netWorthCsv(report)).toBe(
      "\uFEFF" +
        [
          "Date,Assets,Liabilities,Net worth,Holdings without a current price",
          "2025-01-31,10000.50,300.00,9700.50,1",
          "2025-02-28,200.00,0.00,200.00,0",
          "",
        ].join("\r\n"),
    );
  });

  it("allocationCsv", () => {
    const report: AllocationReport = {
      date: "2025-06-30",
      total_cents: 100_000,
      byAssetType: [
        { key: "stock", value_cents: 75_000, percent_bp: 7500 },
        { key: "cash", value_cents: 25_000, percent_bp: 2500 },
      ],
      byTaxTreatment: [{ key: "tax_deferred", value_cents: 100_000, percent_bp: 10000 }],
      flags: [],
    };
    expect(allocationCsv(report)).toBe(
      "\uFEFF" +
        [
          "Group,Slice,Value,Percent",
          "Asset type,Stocks,750.00,75.00%",
          "Asset type,Cash,250.00,25.00%",
          "Tax treatment,Tax-deferred,1000.00,100.00%",
          "",
        ].join("\r\n"),
    );
  });

  it("performanceCsv", () => {
    const report: PerformanceReport = {
      rows: [
        {
          scope: 7,
          period: "all",
          start_value_cents: 0,
          end_value_cents: 121_000,
          net_flows_cents: 100_000,
          xirr: 0.21,
        },
        {
          scope: "all",
          period: "all",
          start_value_cents: 0,
          end_value_cents: 0,
          net_flows_cents: 0,
          xirr: null,
          reason: "no activity",
        },
      ],
      flags: [],
    };
    expect(performanceCsv(report, new Map([[7, "Sample, Brokerage"]]))).toBe(
      "\uFEFF" +
        [
          "Account,Period,Start value,End value,Net flows,Annualized return",
          '"Sample, Brokerage",Since the first deposit,0.00,1210.00,1000.00,21.00%',
          "All brokerages,Since the first deposit,0.00,0.00,0.00,No activity in this period",
          "",
        ].join("\r\n"),
    );
  });
});
