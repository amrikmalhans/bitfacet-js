import { and, count, countAnd, forEachSet, full, isSet, orInto, set, wordsFor, type Bits } from './bitset.ts';
import { readShard, type Columns, type Header } from './format.ts';
import { compareFolded, orderFolded, startsWithFolded } from './text.ts';
import type { EnumFacet, EnumValue, Facet, Filters, Meta, MetaField, NumberFacet, Query, Result, Row, SearchEngine } from './schema.ts';
import { checkedRow, readUpdate, normaliseRange, pageValue, resolveValue, type DictionaryIndex } from './values.ts';

export type EngineOptions = {
  /** How facets are counted. `adaptive` picks per facet; the others force one method (for benchmarks). */
  counts?: 'adaptive' | 'bitset' | 'tally';
  /**
   * Build sort and search indexes at load (default) or defer work until the first query that needs it.
   */
  indexes?: 'eager' | 'lazy';
  /**
   * Budget for index typed arrays, cached masks and explicit sort buffers, in bytes
   * (default 512 MiB). The source shard, JS heap and query results use additional memory.
   */
  maxIndexBytes?: number;
};

/**
 * An enum column keeps one bitset per value when that's cheap (up to ~16 bytes per row in
 * total), and otherwise its rows grouped by value (`starts` + `rows`, 4 bytes per row), so
 * memory grows with rows, never rows times values.
 */
type EnumCol = {
  dict: readonly EnumValue[];
  codes: Uint8Array | Uint16Array | Uint32Array;
  index: DictionaryIndex;
  bits: Bits | null;
  cached?: { codes: Uint32Array; mask: Bits };
  /** Rows sorted by value (stable): also the sort order for this field. */
  order?: Uint32Array;
  /** Where each value's rows start in `order` (length dict + 1). */
  starts?: Uint32Array;
};
type NumCol = {
  values: Float32Array | Float64Array;
  owned: boolean;
  order?: Uint32Array;
  finite?: number;
  cached?: { min: number; max: number; mask: Bits };
};
type StrCol = { offsets: Uint32Array; bytes: Uint8Array; search: boolean; order?: Uint32Array };

const DENSE_BYTES_PER_ROW = 16;
const MiB = 1024 * 1024;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
// ignoreBOM keeps a leading U+FEFF, which the search index also keeps.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

function useDenseIndex(rows: number, values: number): boolean {
  return wordsFor(rows) * 4 * values <= DENSE_BYTES_PER_ROW * rows + 4096;
}

/** Reserve the typed-array indexes, cached masks and explicit sort buffers, including lazy ones. */
function checkIndexBudget({ rows, fields }: Header, limit: number): void {
  if (!(limit >= 0)) throw new RangeError('bitfacet: maxIndexBytes must be non-negative');
  const rowBytes = rows * 4;
  const maskBytes = wordsFor(rows) * 4;
  let bytes = maskBytes; // the mask containing every row
  for (const f of fields) {
    if (f.type === 'enum') {
      const n = f.dict.length;
      // Dictionary lookup and cached selection, start offsets and their sorting copy, row order.
      bytes += n * 8 + (n + 1) * 8 + rowBytes + maskBytes;
      if (useDenseIndex(rows, n)) bytes += n * maskBytes;
    } else if (f.type === 'number') {
      const sortBytes = f.precision === 'f32' ? rowBytes * 3 + 257 * 4 : rowBytes;
      bytes += sortBytes + maskBytes;
    } else bytes += rowBytes;
  }
  if (bytes > limit) throw new RangeError(`bitfacet: catalog indexes need ${bytes} bytes, exceeding maxIndexBytes (${limit})`);
}

export class Engine implements SearchEngine {
  readonly meta: Meta;
  readonly rows: number;
  private readonly words: number;
  private readonly all: Bits;
  private readonly enums = new Map<string, EnumCol>();
  private readonly numbers = new Map<string, NumCol>();
  private readonly strings = new Map<string, StrCol>();
  private readonly fieldOrder: string[];
  private readonly counting: NonNullable<EngineOptions['counts']>;

  /**
   * Load a shard. The engine reads the bytes in place and never writes to them: a column you
   * `update()` is copied first. Throws if the shard is malformed (see format.ts).
   */
  static load(shard: ArrayBuffer | ArrayBufferView, options?: EngineOptions): Engine {
    const limit = options?.maxIndexBytes ?? 512 * MiB;
    const cols = readShard(shard, header => checkIndexBudget(header, limit));
    return new Engine(cols, options);
  }

  private constructor(cols: Columns, options: EngineOptions = {}) {
    const { header } = cols;
    this.rows = header.rows;
    this.words = wordsFor(this.rows);
    this.counting = options.counts ?? 'adaptive';
    this.fieldOrder = header.fields.map(f => f.name);

    this.all = full(this.rows);
    for (const [name, column] of cols.enums) {
      const { dict, codes } = column;
      const e: EnumCol = { ...column, bits: null };
      if (useDenseIndex(this.rows, dict.length)) {
        // Each contiguous group of words is one value's bitset.
        const bits = new Uint32Array(dict.length * this.words);
        for (let i = 0; i < codes.length; i++) bits[codes[i] * this.words + (i >>> 5)] |= 1 << (i & 31);
        e.bits = bits;
      } else enumOrder(e);
      this.enums.set(name, e);
    }
    const fields: MetaField[] = [];
    for (const f of header.fields) {
      if (f.type === 'enum') {
        fields.push(Object.freeze({ name: f.name, type: 'enum', label: f.label, values: this.enums.get(f.name)!.dict }));
      } else if (f.type === 'number') {
        this.numbers.set(f.name, { values: cols.numbers.get(f.name)!, owned: false });
        fields.push(Object.freeze({ name: f.name, type: 'number', label: f.label, unit: f.unit, min: f.min ?? undefined, max: f.max ?? undefined }));
      } else {
        this.strings.set(f.name, { ...cols.strings.get(f.name)!, search: f.search === true });
        fields.push(Object.freeze({ name: f.name, type: 'string', label: f.label, search: f.search === true }));
      }
    }
    this.meta = Object.freeze({ rows: this.rows, fields: Object.freeze(fields) });
    if (options.indexes !== 'lazy') this.prepare();
  }

  /** Build every sort and search index now. Runs at load unless `indexes: 'lazy'`. */
  prepare(): void {
    for (const nc of this.numbers.values()) this.numberOrder(nc);
    for (const e of this.enums.values()) enumOrder(e);
    // Prefix search uses byte order, so indexing does not decode the strings.
    for (const s of this.strings.values()) if (s.search) this.stringOrder(s);
  }

  query(q: Query = {}): Result {
    const t0 = now();
    const W = this.words;

    // 1. One mask per active filter (cached per field).
    const active: { field: string; mask: Bits }[] = [];
    for (const [field, value] of Object.entries(q.filters ?? {})) {
      const mask = this.filterMask(field, value);
      if (mask) active.push({ field, mask });
    }
    let searchMask: Bits | null = null;
    if (q.search && q.search.prefix) searchMask = this.prefixMask(q.search.field, q.search.prefix);

    // 2. Prefix/suffix ANDs give "everything" and "everything but filter i" in O(k) passes.
    //    The search box isn't a facet, so it narrows every count.
    const k = active.length;
    const base = searchMask ?? this.all;
    // oxlint-disable unicorn/no-new-array -- Reserve one slot per active filter.
    const prefix: Bits[] = new Array(k);
    const suffix: Bits[] = new Array(k);
    // oxlint-enable unicorn/no-new-array
    for (let i = 0; i < k; i++) prefix[i] = and(new Uint32Array(W), i ? prefix[i - 1] : base, active[i].mask);
    for (let i = k - 1; i >= 0; i--) suffix[i] = i === k - 1 ? active[i].mask : and(new Uint32Array(W), suffix[i + 1], active[i].mask);
    const matches = k ? prefix[k - 1] : base;
    const others = (i: number): Bits => {
      if (k === 1) return base;
      if (i === 0) return searchMask ? and(new Uint32Array(W), base, suffix[1]) : suffix[1];
      if (i === k - 1) return prefix[k - 2];
      return and(new Uint32Array(W), prefix[i - 1], suffix[i + 1]);
    };
    const totalOf = new Map<Bits, number>();
    const totalFor = (b: Bits) => {
      let t = totalOf.get(b);
      if (t === undefined) totalOf.set(b, (t = b === this.all ? this.rows : count(b)));
      return t;
    };

    // 3. Facets.
    const facets: Record<string, Facet> = {};
    const wanted = q.facets ?? this.fieldOrder.filter(f => this.enums.has(f) || this.numbers.has(f));
    for (const field of wanted) {
      const idx = active.findIndex(a => a.field === field);
      const scope = idx >= 0 ? others(idx) : matches;
      const e = this.enums.get(field);
      if (e) facets[field] = this.countEnum(field, e, scope, totalFor(scope));
      const nc = this.numbers.get(field);
      if (nc) facets[field] = this.statsNumber(field, nc, scope);
    }

    // 4. The page of rows.
    const total = totalFor(matches);
    const offset = pageValue(q.offset, 0);
    const limit = pageValue(q.limit, 50);
    if (q.sort) {
      const { field } = q.sort;
      if (!this.numbers.has(field) && !this.enums.has(field) && !this.strings.has(field)) {
        throw new Error(`bitfacet: unknown sort field "${field}"`);
      }
    }
    const ids: number[] = [];
    if (limit > 0 && offset < total) {
      if (q.sort) {
        const order = this.sortOrder(q.sort.field);
        const desc = q.sort.dir === 'desc';
        let skipped = 0;
        for (let j = 0; j < order.length && ids.length < limit; j++) {
          const r = order[desc ? order.length - 1 - j : j];
          if (!isSet(matches, r)) continue;
          if (skipped++ < offset) continue;
          ids.push(r);
        }
      } else {
        let skipped = 0;
        forEachSet(matches, r => {
          if (skipped++ < offset) return;
          ids.push(r);
          return ids.length >= limit;
        });
      }
    }

    return { total, rows: ids.map(r => this.row(r)), facets, ms: now() - t0 };
  }

  get(indices: readonly number[]): (Row & { $index: number })[] {
    return Array.from(indices, r => this.row(r));
  }

  update(field: string, rows: ArrayLike<number>, values: ArrayLike<number>): void {
    const nc = this.numbers.get(field);
    if (!nc) throw new Error(`bitfacet: "${field}" is not a number field`);
    const { indices, numbers } = readUpdate(rows, values, this.rows);
    // The loaded bytes are borrowed; the first update gives this engine its own copy.
    if (!nc.owned) { nc.values = nc.values.slice(); nc.owned = true; }
    const v = nc.values;
    for (let i = 0; i < indices.length; i++) v[indices[i]] = numbers[i];
    // Rebuild the sort index on demand, not after every stock update.
    nc.order = undefined;
    nc.finite = undefined;
    nc.cached = undefined;
  }

  /** Decode one row into a plain object. */
  row(r: number): Row & { $index: number } {
    checkedRow(r, this.rows);
    const out: Row & { $index: number } = { $index: r };
    for (const name of this.fieldOrder) {
      const e = this.enums.get(name);
      if (e) { out[name] = e.dict[e.codes[r]]; continue; }
      const nc = this.numbers.get(name);
      if (nc) { const v = nc.values[r]; out[name] = Number.isNaN(v) ? null : v; continue; }
      const s = this.strings.get(name)!;
      out[name] = decoder.decode(s.bytes.subarray(s.offsets[r], s.offsets[r + 1]));
    }
    return out;
  }

  // ---------- filters ----------

  private filterMask(field: string, value: Filters[string]): Bits | null {
    if (value === undefined) return null;
    if (Array.isArray(value)) {
      const e = this.enums.get(field);
      if (!e) throw new Error(`bitfacet: "${field}" is not an enum field`);
      if (!value.length) return null;
      const selected = new Set<number>();
      for (const v of value) {
        const code = resolveValue(e.index, v);
        if (code !== undefined) selected.add(code);
      }
      const hit = e.cached;
      if (hit && selected.size === hit.codes.length && hit.codes.every(code => selected.has(code))) return hit.mask;
      const mask = new Uint32Array(this.words);
      for (const c of selected) {
        if (e.bits) orInto(mask, e.bits, c * this.words);
        else for (let j = e.starts![c]; j < e.starts![c + 1]; j++) set(mask, e.order![j]);
      }
      e.cached = { codes: Uint32Array.from(selected), mask };
      return mask;
    }
    const nc = this.numbers.get(field);
    if (!nc) throw new Error(`bitfacet: "${field}" is not a number field`);
    const range = normaliseRange(value);
    if (!range) return null;
    const hit = nc.cached;
    if (hit && hit.min === range.min && hit.max === range.max) return hit.mask;
    const mask = this.rangeMask(nc, range.min, range.max);
    nc.cached = { ...range, mask };
    return mask;
  }

  private rangeMask(nc: NumCol, min: number, max: number): Bits {
    const order = this.numberOrder(nc);
    const v = nc.values;
    const end = nc.finite!;
    // First position with value >= min, first with value > max.
    let lo = 0, hi = end;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (v[order[m]] < min) lo = m + 1; else hi = m; }
    const start = lo;
    lo = start; hi = end;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (v[order[m]] <= max) lo = m + 1; else hi = m; }
    const mask = new Uint32Array(this.words);
    for (let j = start; j < lo; j++) set(mask, order[j]);
    return mask;
  }

  private prefixMask(field: string, prefix: string): Bits {
    const s = this.strings.get(field);
    if (!s || !s.search) throw new Error(`bitfacet: "${field}" is not a searchable string field`);
    const order = this.stringOrder(s);
    const { offsets, bytes } = s;
    const p = encoder.encode(prefix);
    let lo = 0, hi = order.length;
    while (lo < hi) {
      const m = (lo + hi) >>> 1, r = order[m];
      if (compareFolded(bytes, offsets[r], offsets[r + 1], p, 0, p.length) < 0) lo = m + 1; else hi = m;
    }
    const mask = new Uint32Array(this.words);
    for (let j = lo; j < order.length && startsWithFolded(bytes, offsets[order[j]], offsets[order[j] + 1], p); j++) set(mask, order[j]);
    return mask;
  }

  // ---------- facets ----------

  private countEnum(field: string, e: EnumCol, scope: Bits, total: number): EnumFacet {
    const counts = new Uint32Array(e.dict.length);
    if (scope === this.all && e.starts) {
      for (let v = 0; v < counts.length; v++) counts[v] = e.starts[v + 1] - e.starts[v];
      return { type: 'enum', field, values: e.dict, counts };
    }
    // Popcounting costs ~one word op per value per word; tallying costs a few ops per match.
    const tally = !e.bits || this.counting === 'tally' || (this.counting === 'adaptive' && this.words + total * 3 < e.dict.length * this.words);
    if (tally) {
      const codes = e.codes;
      forEachSet(scope, r => { counts[codes[r]]++; });
    } else if (scope === this.all) {
      for (let v = 0; v < counts.length; v++) counts[v] = count(e.bits!, v * this.words, this.words);
    } else {
      for (let v = 0; v < counts.length; v++) counts[v] = countAnd(scope, e.bits!, v * this.words);
    }
    return { type: 'enum', field, values: e.dict, counts };
  }

  private statsNumber(field: string, nc: NumCol, scope: Bits): NumberFacet {
    let n = 0, min = Infinity, max = -Infinity;
    const v = nc.values;
    forEachSet(scope, r => {
      const x = v[r];
      if (x === x) { n++; if (x < min) min = x; if (x > max) max = x; }
    });
    return { type: 'number', field, count: n, min: n ? min : NaN, max: n ? max : NaN };
  }

  // ---------- sort orders (built on first use) ----------

  private sortOrder(field: string): Uint32Array {
    const nc = this.numbers.get(field);
    if (nc) return this.numberOrder(nc);
    const e = this.enums.get(field);
    if (e) return enumOrder(e);
    const s = this.strings.get(field);
    if (s) return this.stringOrder(s);
    throw new Error(`bitfacet: unknown sort field "${field}"`);
  }

  private numberOrder(nc: NumCol): Uint32Array {
    if (nc.order) return nc.order;
    const n = nc.values.length;
    const order = nc.values instanceof Float32Array ? radixOrderF32(nc.values) : comparatorOrder(nc.values);
    let finite = n;
    while (finite > 0 && Number.isNaN(nc.values[order[finite - 1]])) finite--;
    nc.order = order;
    nc.finite = finite;
    return order;
  }

  // Recompute the order from the column; it is not part of the shard format.
  private stringOrder(s: StrCol): Uint32Array {
    return (s.order ??= orderFolded(s.offsets, s.bytes));
  }

}

/** Codes are in dictionary order, so a counting sort by code is a stable value sort. */
function enumOrder(e: EnumCol): Uint32Array {
  if (e.order) return e.order;
  const starts = new Uint32Array(e.dict.length + 1);
  for (let i = 0; i < e.codes.length; i++) starts[e.codes[i] + 1]++;
  for (let v = 0; v < e.dict.length; v++) starts[v + 1] += starts[v];
  const fill = starts.slice();
  const order = new Uint32Array(e.codes.length);
  for (let i = 0; i < e.codes.length; i++) order[fill[e.codes[i]]++] = i;
  e.starts = starts;
  return (e.order = order);
}

/**
 * Stable LSD radix sort of row numbers by f32 value, NaN last. Four 8-bit passes: about 4n
 * steps, so 1M rows sort in tens of milliseconds where a comparator sort takes hundreds.
 */
function radixOrderF32(values: Float32Array): Uint32Array {
  const n = values.length;
  const bits = new Uint32Array(values.buffer, values.byteOffset, n);
  const keys = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const b = bits[i];
    // Map IEEE floats to unsigned ints with the same order; NaN goes to the top, and -0 ties
    // with +0 (as it does for the comparator sort) so row order breaks the tie.
    const x = values[i];
    keys[i] = x !== x ? 0xffffffff : x === 0 ? 0x80000000 : b & 0x80000000 ? ~b >>> 0 : (b | 0x80000000) >>> 0;
  }
  let order = new Uint32Array(n), tmp = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  const bucket = new Uint32Array(257);
  for (let shift = 0; shift < 32; shift += 8) {
    bucket.fill(0);
    for (let i = 0; i < n; i++) bucket[((keys[order[i]] >>> shift) & 0xff) + 1]++;
    for (let b = 0; b < 256; b++) bucket[b + 1] += bucket[b];
    for (let i = 0; i < n; i++) { const r = order[i]; tmp[bucket[(keys[r] >>> shift) & 0xff]++] = r; }
    [order, tmp] = [tmp, order];
  }
  return order;
}

function comparatorOrder(values: Float32Array | Float64Array): Uint32Array {
  const order = new Uint32Array(values.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  return order.sort((a, b) => {
    const x = values[a], y = values[b];
    if (x !== x) return y !== y ? a - b : 1;
    if (y !== y) return -1;
    return x - y || a - b;
  });
}
