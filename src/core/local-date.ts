/** Calendar dates in the user's time zone. `toISOString()` gives the UTC day, which can differ. */

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatLocalIsoDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Today as `YYYY-MM-DD` in the user's local time zone. */
export function localToday(): string {
  return formatLocalIsoDate(new Date());
}
