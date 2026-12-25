/**
 * An ECharts canvas for the Business Reports tabs. The option is built per theme by the caller
 * (`buildOption`), the chart follows theme changes and container size, and it is disposed on
 * unmount. `label` is the text alternative; it names the data table that carries the same figures.
 *
 * Props: `buildOption(theme)` option factory; `label` text alternative; `tableName` the data
 * table's accessible name; `rows` (1 to 9) picks a bar-chart height from the stylesheet, default 280px tall. The ref exposes `getPngBytes()` for PDFs.
 */
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import * as echarts from "echarts";
import type { EChartsOption } from "echarts";
import { useResolvedTheme } from "../../../../ui-preferences";
import type { ChartTheme } from "../../../../pages/report-charts";
import { captureChartPngBytes } from "./report-export";

const EXPORT_FALLBACK_WIDTH = 640;
const EXPORT_FALLBACK_HEIGHT = 280;

export interface BusinessChartHandle {
  /** PNG bytes on a white background, or null when the chart could not draw. */
  getPngBytes: () => number[] | null;
}

export interface BusinessChartProps {
  buildOption: (theme: ChartTheme) => EChartsOption;
  label: string;
  tableName: string;
  /** Number of bars; sizes the chart through a stylesheet class. Omit for the default height. */
  rows?: number;
}

export const BusinessChart = forwardRef<BusinessChartHandle, BusinessChartProps>(
  function BusinessChart({ buildOption, label, tableName, rows }, ref) {
    const theme = useResolvedTheme();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const chartRef = useRef<echarts.ECharts | null>(null);

    const buildOptionRef = useRef(buildOption);
    useEffect(() => {
      buildOptionRef.current = buildOption;
    });

    // The export is drawn on a separate, detached chart in the light theme (a printable page in
    // every theme), so the chart on screen is not touched.
    useImperativeHandle(
      ref,
      () => ({
        getPngBytes: () => {
          const container = containerRef.current;
          if (container === null) return null;
          let exportChart: echarts.ECharts | null = null;
          try {
            exportChart = echarts.init(document.createElement("div"), null, {
              width: container.clientWidth || EXPORT_FALLBACK_WIDTH,
              height: container.clientHeight || EXPORT_FALLBACK_HEIGHT,
            });
            exportChart.setOption({ ...buildOptionRef.current("light"), animation: false }, true);
            return captureChartPngBytes(exportChart);
          } catch {
            return null;
          } finally {
            exportChart?.dispose();
          }
        },
      }),
      [],
    );

    // Drawn on mount and again on every option or theme change.
    useEffect(() => {
      const container = containerRef.current;
      if (container === null) return;
      try {
        const chart = chartRef.current ?? echarts.init(container);
        chartRef.current = chart;
        chart.setOption(
          {
            ...buildOption(theme),
            animation: !(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false),
          },
          true,
        );
      } catch {
        chartRef.current?.dispose();
        chartRef.current = null;
      }
    }, [buildOption, theme]);

    // Resize with the container; dispose with the component.
    useEffect(() => {
      const container = containerRef.current;
      let observer: ResizeObserver | null = null;
      if (container !== null && typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => chartRef.current?.resize());
        observer.observe(container);
      }
      return () => {
        observer?.disconnect();
        chartRef.current?.dispose();
        chartRef.current = null;
      };
    }, []);

    return (
      <div
        ref={containerRef}
        className={
          rows === undefined
            ? "business-chart"
            : `business-chart business-chart--rows-${Math.min(9, Math.max(1, rows))}`
        }
        role="img"
        aria-label={`${label} The same figures are in the table "${tableName}".`}
      />
    );
  },
);
