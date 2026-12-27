import { formatLongDate, parseIso } from "../../components/date-utils";

/** A stored `yyyy-mm-dd` date for display ("Thursday, March 5, 2026"); anything else is returned as it is. The stored value is never changed. */
export function displayDate(iso: string): string {
  const ymd = parseIso(iso);
  return ymd === null ? iso : formatLongDate(ymd);
}
