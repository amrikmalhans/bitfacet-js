// Value rules shared by the encoder and both search engines.
import type { EnumValue } from './schema.ts';

/** Field names that can't be used: `$index` is the row number on every returned row. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['$index', '__proto__']);

export function checkFieldNames(names: readonly unknown[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || name === '') throw new Error('bitfacet: every field needs a non-empty string name');
    if (RESERVED_NAMES.has(name)) throw new Error(`bitfacet: "${name}" is a reserved field name`);
    if (seen.has(name)) throw new Error(`bitfacet: duplicate field name "${name}"`);
    seen.add(name);
  }
}

export const isEnumValue = (v: unknown): v is EnumValue => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** Dictionary order: numbers ascending, then strings in natural order (M3 < M4 < M10). */
const collator = new Intl.Collator('en', { numeric: true });

function compareValues(a: EnumValue, b: EnumValue): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'number') return -1;
  if (typeof b === 'number') return 1;
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** Dictionary order: values listed in `order` first, as listed; the rest sorted naturally. */
export function sortDictionary(values: Iterable<EnumValue>, order?: readonly EnumValue[]): EnumValue[] {
  const rank = new Map((order ?? []).map((v, i) => [v, i]));
  return [...values].sort((a, b) => {
    const ra = rank.get(a), rb = rank.get(b);
    if (ra !== undefined || rb !== undefined) return (ra ?? Infinity) - (rb ?? Infinity);
    return compareValues(a, b);
  });
}

export type DictionaryIndex = Pick<ReadonlyMap<EnumValue, number>, 'get'>;

/** Search by exact value independently of the dictionary's display order. */
export function indexDictionary(dict: readonly EnumValue[], name: string): DictionaryIndex {
  const order = new Uint32Array(dict.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  const compare = (a: EnumValue, b: EnumValue) => {
    if (a === b) return 0;
    if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1;
    return a < b ? -1 : 1;
  };
  order.sort((a, b) => compare(dict[a], dict[b]));
  for (let i = 1; i < order.length; i++) {
    if (dict[order[i - 1]] === dict[order[i]]) throw new Error(`bitfacet: invalid shard: "${name}" dictionary has duplicates`);
  }
  return {
    get(value) {
      let lo = 0, hi = order.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const comparison = compare(dict[order[mid]], value);
        if (!comparison) return order[mid];
        if (comparison < 0) lo = mid + 1;
        else hi = mid;
      }
      return undefined;
    },
  };
}

/**
 * Which dictionary entry a filter value names. An exact match always wins; otherwise a numeric
 * string finds the number and a number finds its string ("20" finds 20 when there's no "20").
 */
export function resolveValue(index: DictionaryIndex, v: EnumValue): number | undefined {
  const hit = index.get(v);
  if (hit !== undefined) return hit;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return index.get(Number(v));
  if (typeof v === 'number') return index.get(String(v));
  return undefined;
}

/** Return a row number after checking it, before any unsigned conversion. */
export function checkedRow(index: number, rowCount: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= rowCount) {
    throw new RangeError(`bitfacet: ${String(index)} is not a row number (0 to ${rowCount - 1})`);
  }
  return index;
}

/** Snapshot caller-owned inputs once, so a failed read cannot leave a partial update. */
export function readUpdate(rows: ArrayLike<number>, values: ArrayLike<number>, rowCount: number) {
  const length = rows.length;
  if (length !== values.length || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('bitfacet: update needs one value per row');
  }
  const indices = new Uint32Array(length);
  const numbers = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    indices[i] = checkedRow(rows[i], rowCount);
    numbers[i] = Number(values[i]);
  }
  return { indices, numbers };
}

/** A number range with both ends as numbers; null when it doesn't narrow anything. */
export function normaliseRange(value: { min?: number; max?: number }): { min: number; max: number } | null {
  const min = value.min ?? -Infinity, max = value.max ?? Infinity;
  if (typeof min !== 'number' || typeof max !== 'number' || Number.isNaN(min) || Number.isNaN(max)) {
    throw new TypeError('bitfacet: range bounds must be numbers (not NaN)');
  }
  return min === -Infinity && max === Infinity ? null : { min, max };
}

/** ASCII-only lower-casing, matching the engine's byte comparison. */
export const foldAscii = (s: string) => s.replace(/[A-Z]+/g, m => m.toLowerCase());

/**
 * Compare strings by Unicode code point, which is the order of their UTF-8 bytes (what the
 * engine sorts by). Plain `<` compares UTF-16 code units and puts U+10000 before U+E000.
 */
export function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    const xs = x >= 0xd800 && x <= 0xdfff, ys = y >= 0xd800 && y <= 0xdfff;
    // A surrogate (part of a code point above U+FFFF) sorts after every BMP character.
    if (xs !== ys) return xs ? 1 : -1;
    return x - y;
  }
  return a.length - b.length;
}

export function pageValue(value: number | undefined, fallback: number): number {
  return Number.isNaN(value) ? 0 : Math.max(0, Math.trunc(value ?? fallback));
}
