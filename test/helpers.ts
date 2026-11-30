import assert from 'node:assert/strict';
import { values } from '../bench/data.ts';
import type { Query, Result, Row } from '../src/schema.ts';

/** A random but realistic query: a few facets, maybe a range, a search, a sort and a page. */
export function randomQuery(r: () => number, rows: Row[]): Query {
  const q: Query = { filters: {} };
  const enumFields = Object.keys(values) as (keyof typeof values)[];
  const nFilters = Math.floor(r() * 4);
  for (let i = 0; i < nFilters; i++) {
    const f = enumFields[Math.floor(r() * enumFields.length)];
    const pool: (string | number)[] = [...values[f], 'not-a-value'];
    const k = 1 + Math.floor(r() * 3);
    q.filters![f] = Array.from({ length: k }, () => pool[Math.floor(r() * pool.length)]);
  }
  // Boundaries taken from real stored values (as float32) so inclusive ends get exercised.
  const stored = (field: string) => {
    const v = rows.length ? rows[Math.floor(r() * rows.length)][field] : null;
    return typeof v === 'number' ? Math.fround(v) : r() * 3;
  };
  if (r() < 0.4) {
    const exact = r() < 0.5;
    const x = exact ? stored('price') : r() * 3, y = exact ? stored('price') : r() * 7;
    const [a, b] = x <= y ? [x, y] : [y, x];
    q.filters!.price = r() < 0.2 ? { min: a } : r() < 0.2 ? { max: b } : { min: a, max: b };
  }
  if (r() < 0.15) q.filters!.torque = r() < 0.5 ? { min: stored('torque') } : { max: stored('torque') };
  if (r() < 0.2 && rows.length) {
    const p = String(rows[Math.floor(r() * rows.length)].part);
    q.search = { field: 'part', prefix: p.slice(0, 2 + Math.floor(r() * 6)).toLowerCase() };
  }
  if (r() < 0.6) {
    const sortable = ['price', 'weight', 'torque', 'thread', 'length', 'part', 'material'];
    q.sort = { field: sortable[Math.floor(r() * sortable.length)], dir: r() < 0.5 ? 'asc' : 'desc' };
  }
  q.offset = r() < 0.3 ? Math.floor(r() * 40) : 0;
  q.limit = Math.floor(r() * 30);
  return q;
}

export function same(a: Result, b: Result, q: Query) {
  const ctx = JSON.stringify(q);
  assert.equal(a.total, b.total, `total for ${ctx}`);
  assert.deepEqual(a.rows.map(r => r.$index), b.rows.map(r => r.$index), `page for ${ctx}`);
  assert.deepEqual(a.rows, b.rows, `decoded rows for ${ctx}`);
  assert.deepEqual(Object.keys(a.facets).sort(), Object.keys(b.facets).sort());
  for (const [field, fa] of Object.entries(a.facets)) {
    const fb = b.facets[field];
    if (fa.type === 'enum' && fb.type === 'enum') {
      assert.deepEqual(fa.values, fb.values, `${field} values`);
      assert.deepEqual([...fa.counts], [...fb.counts], `${field} counts for ${ctx}`);
    } else if (fa.type === 'number' && fb.type === 'number') {
      assert.equal(fa.count, fb.count, `${field} count for ${ctx}`);
      assert.ok(Object.is(fa.min, fb.min) && Object.is(fa.max, fb.max), `${field} min/max for ${ctx}: ${fa.min},${fa.max} vs ${fb.min},${fb.max}`);
    } else assert.fail(`${field} facet types differ`);
  }
}

