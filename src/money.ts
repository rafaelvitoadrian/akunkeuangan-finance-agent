import Decimal from "decimal.js";

const MoneyDecimal = Decimal.clone({
  precision: 60,
  rounding: Decimal.ROUND_HALF_UP,
});
export function money(value: string | number) {
  const text = String(value);
  // JSON numeric values already passed through the existing API parser. Reject
  // values outside its reliable precision; never guess lost digits.
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) ||
      Math.abs(value) > Number.MAX_SAFE_INTEGER ||
      text.replace(/[^0-9]/g, "").length > 15)
  )
    throw new Error(
      "Presisi nominal tidak dapat diverifikasi; backend perlu mengirim string desimal.",
    );
  if (!/^\d+(?:\.\d{1,12})?$/.test(text) || text.length > 40)
    throw new Error(
      "Nominal harus desimal non-negatif dengan maksimal 12 angka pecahan.",
    );
  return new MoneyDecimal(text);
}
/** Balances and differences may be negative; amounts of transactions may not. */
export function signedMoney(value: string | number) {
  if (typeof value === "number" && value < 0) return money(-value).negated();
  const text = String(value).trim();
  return typeof value === "string" && text.startsWith("-")
    ? money(text.slice(1)).negated()
    : money(value);
}
export const zero = () => new MoneyDecimal(0);
export const decimalText = (value: Decimal) => value.toFixed();
