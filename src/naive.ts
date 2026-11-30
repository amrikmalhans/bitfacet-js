// Reference implementation: scan the rows again for each facet, omitting its own filter.
import type { EnumFacet, EnumValue, Facet, Filters, Meta, MetaField, NumberFacet, Query, Result, Row, Schema, SearchEngine } from './schema.ts';
import { checkFieldNames, checkedRow, readUpdate, compareCodePoints, foldAscii, isEnumValue, normaliseRange, pageValue, resolveValue, sortDictionary } from './values.ts';

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const valueOf = (row: Row, name: string) => (Object.hasOwn(row, name) ? row[name] : undefined);

const unpairedSurrogate = /[\uD800-\uDFFF]/gu;
const scalarText = (s: string) => s.replace(unpairedSurrogate, '\uFFFD');

export class NaiveEngine implements SearchEngine {
  readonly meta: Meta;
  private readonly dicts = new Map<string, { values: readonly EnumValue[]; index: Map<EnumValue, number> }>();
  private readonly data: readonly Row[];
  private readonly schema: Schema;
  /** Number columns changed by `update()`; the caller's row objects are never written to. */
  private readonly updated = new Map<string, Float64Array>();

  constructor(data: readonly Row[], schema: Schema) {
    checkFieldNames(schema.fields.map(f => f.name));
    this.data = data;
    this.schema = schema;
    const fields: MetaField[] = schema.fields.map(f => {
      if (f.type === 'enum') {
        const seen = new Set<EnumValue>();
        data.forEach((r, i) => {
          const v = valueOf(r, f.name);
          if (!isEnumValue(v)) throw new Error(`bitfacet: row ${i} needs a string or finite number for enum field "${f.name}" (got ${String(v)})`);
          seen.add(v);
        });
        const values = Object.freeze(sortDictionary(seen, f.order));
        this.dicts.set(f.name, { values, index: new Map(values.map((v, i) => [v, i])) });
        return { name: f.name, type: 'enum', label: f.label, values };
      }
      if (f.type === 'number') {
        let min = Infinity, max = -Infinity;
        for (let i = 0; i < data.length; i++) {
          const x = this.num(i, f.name);
          if (Number.isFinite(x)) { if (x < min) min = x; if (x > max) max = x; }
        }
        const some = min <= max;
        return { name: f.name, type: 'number', label: f.label, unit: f.unit, min: some ? min : undefined, max: some ? max : undefined };
      }
      return { name: f.name, type: 'string', label: f.label, search: f.search === true };
    });
    this.meta = Object.freeze({ rows: data.length, fields: Object.freeze(fields.map(field => Object.freeze(field))) });
  }

  private spec(field: string) {
    return this.schema.fields.find(f => f.name === field);
  }

  private num(i: number, field: string): number {
    const u = this.updated.get(field);
    const raw = u ? u[i] : valueOf(this.data[i], field);
    const x = raw === null || raw === undefined ? NaN : Number(raw);
    const spec = this.spec(field);
    return spec?.type === 'number' && spec.precision === 'f64' ? x : Math.fround(x);
  }

  private text(i: number, field: string): string {
    const v = valueOf(this.data[i], field);
    return v === null || v === undefined ? '' : scalarText(String(v));
  }

  /** Filters with enum values resolved to dictionary entries and ranges normalised. */
  private compile(filters: Filters) {
    const out: { field: string; test: (i: number) => boolean }[] = [];
    for (const [field, value] of Object.entries(filters)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        const d = this.dicts.get(field);
        if (!d) throw new Error(`bitfacet: "${field}" is not an enum field`);
        if (!value.length) continue;
        const wanted = new Set(value.map(v => resolveValue(d.index, v)).filter(c => c !== undefined).map(c => d.values[c!]));
        out.push({ field, test: i => wanted.has(valueOf(this.data[i], field) as EnumValue) });
      } else {
        if (this.spec(field)?.type !== 'number') throw new Error(`bitfacet: "${field}" is not a number field`);
        const range = normaliseRange(value as { min?: number; max?: number });
        if (!range) continue;
        out.push({ field, test: i => { const x = this.num(i, field); return x >= range.min && x <= range.max; } });
      }
    }
    return out;
  }

  query(q: Query = {}): Result {
    const t0 = now();
    const tests = this.compile(q.filters ?? {});
    let search: ((i: number) => boolean) | null = null;
    if (q.search?.prefix) {
      const { field } = q.search, p = foldAscii(scalarText(q.search.prefix));
      const spec = this.spec(field);
      if (spec?.type !== 'string' || !spec.search) throw new Error(`bitfacet: "${field}" is not a searchable string field`);
      search = i => foldAscii(this.text(i, field)).startsWith(p);
    }
    const passes = (i: number, skip: string | null) => (!search || search(i)) && tests.every(t => t.field === skip || t.test(i));

    const matchIdx: number[] = [];
    for (let i = 0; i < this.data.length; i++) if (passes(i, null)) matchIdx.push(i);

    const facets: Record<string, Facet> = {};
    const wanted = q.facets ?? this.schema.fields.filter(f => f.type !== 'string').map(f => f.name);
    for (const field of wanted) {
      const spec = this.spec(field);
      if (!spec || spec.type === 'string') continue;
      const scope: number[] = [];
      for (let i = 0; i < this.data.length; i++) if (passes(i, field)) scope.push(i);
      if (spec.type === 'enum') {
        const d = this.dicts.get(field)!;
        const counts = new Uint32Array(d.values.length);
        for (const i of scope) counts[d.index.get(valueOf(this.data[i], field) as EnumValue)!]++;
        facets[field] = { type: 'enum', field, values: d.values, counts } satisfies EnumFacet;
      } else {
        let n = 0, min = Infinity, max = -Infinity;
        for (const i of scope) { const x = this.num(i, field); if (x === x) { n++; if (x < min) min = x; if (x > max) max = x; } }
        facets[field] = { type: 'number', field, count: n, min: n ? min : NaN, max: n ? max : NaN } satisfies NumberFacet;
      }
    }

    let order = matchIdx;
    if (q.sort) {
      const field = q.sort.field;
      const spec = this.spec(field);
      if (!spec) throw new Error(`bitfacet: unknown sort field "${field}"`);
      order = [...matchIdx].sort((a, b) => {
        let c: number;
        if (spec.type === 'number') {
          const x = this.num(a, field), y = this.num(b, field);
          c = Number.isNaN(x) ? (Number.isNaN(y) ? 0 : 1) : Number.isNaN(y) ? -1 : x - y;
        } else if (spec.type === 'enum') {
          const d = this.dicts.get(field)!;
          c = d.index.get(valueOf(this.data[a], field) as EnumValue)! - d.index.get(valueOf(this.data[b], field) as EnumValue)!;
        } else c = compareCodePoints(foldAscii(this.text(a, field)), foldAscii(this.text(b, field)));
        return c || a - b;
      });
      if (q.sort.dir === 'desc') order.reverse();
    }
    const offset = pageValue(q.offset, 0);
    const limit = pageValue(q.limit, 50);
    const rows = limit === 0 ? [] : order.slice(offset, offset + limit).map(i => this.rowAt(i));
    return { total: matchIdx.length, rows, facets, ms: now() - t0 };
  }

  get(indices: readonly number[]): (Row & { $index: number })[] {
    return Array.from(indices, i => this.rowAt(checkedRow(i, this.data.length)));
  }

  update(field: string, rows: ArrayLike<number>, values: ArrayLike<number>): void {
    if (this.spec(field)?.type !== 'number') throw new Error(`bitfacet: "${field}" is not a number field`);
    const { indices, numbers } = readUpdate(rows, values, this.data.length);
    let col = this.updated.get(field);
    if (!col) {
      col = new Float64Array(this.data.length);
      for (let i = 0; i < col.length; i++) { const v = valueOf(this.data[i], field); col[i] = v === null || v === undefined ? NaN : Number(v); }
      this.updated.set(field, col);
    }
    for (let i = 0; i < indices.length; i++) col[indices[i]] = numbers[i];
  }

  private rowAt(i: number): Row & { $index: number } {
    const out: Row & { $index: number } = { $index: i };
    for (const f of this.schema.fields) {
      if (f.type === 'number') { const x = this.num(i, f.name); out[f.name] = Number.isNaN(x) ? null : x; }
      else if (f.type === 'string') out[f.name] = this.text(i, f.name);
      else out[f.name] = valueOf(this.data[i], f.name) as EnumValue;
    }
    return out;
  }
}
