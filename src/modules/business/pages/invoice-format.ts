/** Text helpers shared by the invoice editor and detail (integer string arithmetic, no floats). */

/** Cents -> plain dollar text ("12.50", "-0.05"). */
export function centsToDollarText(cents: number): string {
  const abs = Math.abs(cents);
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${frac}`;
}

/** Thousandths -> quantity text ("8", "2.5", "-0.25", "0.125") by sign-magnitude arithmetic. */
export function milliToText(milli: number): string {
  const abs = Math.abs(milli);
  const whole = Math.floor(abs / 1000);
  const frac = String(abs % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  const text = frac === "" ? String(whole) : `${whole}.${frac}`;
  return milli < 0 ? `-${text}` : text;
}
