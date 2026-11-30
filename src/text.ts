/**
 * Byte-level text helpers. Searchable strings are compared as UTF-8 bytes with ASCII letters
 * folded to lower case, so search and sort never decode a string. UTF-8 byte order is Unicode
 * code point order, which the naive engine reproduces with `compareCodePoints` (plain JS `<`
 * compares UTF-16 code units and differs above U+FFFF). Case folding is ASCII-only: other
 * characters compare as-is, identically in Node and every browser.
 */
const fold = (b: number) => (b >= 65 && b <= 90 ? b + 32 : b);

/** Compare a[as..ae) with b[bs..be), ASCII case-insensitively. */
export function compareFolded(a: Uint8Array, as: number, ae: number, b: Uint8Array, bs: number, be: number): number {
  const n = Math.min(ae - as, be - bs);
  for (let i = 0; i < n; i++) {
    const d = fold(a[as + i]) - fold(b[bs + i]);
    if (d !== 0) return d;
  }
  return ae - as - (be - bs);
}

export function startsWithFolded(a: Uint8Array, as: number, ae: number, prefix: Uint8Array): boolean {
  if (ae - as < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (fold(a[as + i]) !== fold(prefix[i])) return false;
  return true;
}

/** Row numbers sorted by their string, ties by row number. */
export function orderFolded(offsets: Uint32Array, bytes: Uint8Array): Uint32Array {
  const n = offsets.length - 1;
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  return order.sort((x, y) => compareFolded(bytes, offsets[x], offsets[x + 1], bytes, offsets[y], offsets[y + 1]) || x - y);
}
