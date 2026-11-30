// Row i is bit (i & 31) in word (i >>> 5). 100,000 rows take 12,500 bytes.
export type Bits = Uint32Array;

export const wordsFor = (rows: number) => (rows + 31) >>> 5;

/** All rows set; bits past the last row stay clear so counts are exact. */
export function full(rows: number): Bits {
  const b = new Uint32Array(wordsFor(rows)).fill(0xffffffff);
  const tail = rows & 31;
  if (tail) b[b.length - 1] = (1 << tail) - 1;
  return b;
}

export function popcount32(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

export function count(a: Bits, start = 0, length = a.length - start): number {
  let c = 0;
  for (let i = start, end = start + length; i < end; i++) c += popcount32(a[i]);
  return c;
}

/** Count the intersection without allocating a third bitset. */
export function countAnd(a: Bits, b: Bits, offset = 0): number {
  let c = 0;
  for (let i = 0; i < a.length; i++) c += popcount32(a[i] & b[offset + i]);
  return c;
}

/** out = a AND b (out may alias a). */
export function and(out: Bits, a: Bits, b: Bits): Bits {
  for (let i = 0; i < out.length; i++) out[i] = a[i] & b[i];
  return out;
}

/** out |= b */
export function orInto(out: Bits, b: Bits, offset = 0): Bits {
  for (let i = 0; i < out.length; i++) out[i] |= b[offset + i];
  return out;
}

export function isSet(b: Bits, i: number): boolean {
  return (b[i >>> 5] & (1 << (i & 31))) !== 0;
}

export function set(b: Bits, i: number): void {
  b[i >>> 5] |= 1 << (i & 31);
}

/** Call fn(row) for each set bit, in row order. Stops early if fn returns true. */
export function forEachSet(b: Bits, fn: (row: number) => boolean | void): void {
  for (let w = 0; w < b.length; w++) {
    let word = b[w];
    while (word !== 0) {
      const low = word & -word;
      if (fn((w << 5) + 31 - Math.clz32(low)) === true) return;
      word ^= low;
    }
  }
}
