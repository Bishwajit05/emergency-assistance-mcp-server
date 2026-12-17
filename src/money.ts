// REQ-MN-01: integer cents only. Display strings are built with integer
// arithmetic, never float formatting.
export function formatCents(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error(`not an integer cent amount: ${cents}`);
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const dollars = Math.trunc(abs / 100);
  const rem = abs % 100;
  const grouped = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${grouped}.${rem.toString().padStart(2, "0")}`;
}

export const MAX_AMOUNT_CENTS = 2_500_000; // [A-1] $25,000.00
