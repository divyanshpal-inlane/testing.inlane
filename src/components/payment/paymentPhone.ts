/** Recover the leading '+' lost by URLSearchParams in older payment links. */
export function paymentPhoneFromQuery(value: string | null): string | null {
  if (value === null) return null;
  // Only repair an international number with the characteristic leading space.
  // Keep national numbers and correctly encoded numbers in their stored format.
  if (/^ \d{11,15}$/.test(value)) return `+${value.slice(1)}`;
  return value.trim();
}
