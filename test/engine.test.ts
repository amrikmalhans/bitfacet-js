import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeRows, rng, schema, values } from '../bench/data.ts';
import { encode } from '../src/encode.ts';
import { Engine } from '../src/engine.ts';
import { readShard } from '../src/format.ts';
import { createHost, type Response } from '../src/host.ts';
import { NaiveEngine } from '../src/naive.ts';
import { randomQuery, same } from './helpers.ts';
import type { Result } from '../src/schema.ts';

test('shard round-trips every field', () => {
  const rows = makeRows(257, 7);
  const cols = readShard(encode(rows, schema));
  assert.equal(cols.header.rows, 257);
  const thread = cols.enums.get('thread')!;
  rows.forEach((r, i) => assert.equal(thread.dict[thread.codes[i]], r.thread));
  const price = cols.numbers.get('price')!;
  rows.forEach((r, i) => (r.price === null ? assert.ok(Number.isNaN(price[i])) : assert.equal(price[i], Math.fround(r.price as number))));
  const engine = Engine.load(encode(rows, schema));
  assert.equal(engine.row(5).part, rows[5].part);
  // Dictionaries sort numbers numerically and strings naturally.
  assert.deepEqual(cols.enums.get('length')!.dict, [...values.length].sort((a, b) => a - b).filter(v => rows.some(r => r.length === v)));
  assert.ok(thread.dict.indexOf('M2.5') < thread.dict.indexOf('M10'));
});

for (const n of [1, 31, 32, 33, 999, 6000]) {
  test(`engine matches the naive baseline on 250 random queries (${n} rows)`, () => {
    const rows = makeRows(n, n);
    const shard = encode(rows, schema);
    const engines = [Engine.load(shard), Engine.load(shard, { counts: 'bitset' }), Engine.load(shard, { counts: 'tally', indexes: 'lazy' })];
    const naive = new NaiveEngine(rows, schema);
    assert.deepEqual(engines[0].meta, naive.meta);
    const r = rng(1000 + n);
    for (let i = 0; i < 250; i++) {
      const q = randomQuery(r, rows);
      const expected = naive.query(q);
      for (const e of engines) same(e.query(q), expected, q);
    }
  });
}

test('counts are disjunctive: a facet ignores its own selection', () => {
  const rows = makeRows(5000, 3);
  const e = Engine.load(encode(rows, schema));
  const res = e.query({ filters: { thread: ['M4'], material: ['Brass'] } });
  const thread = res.facets.thread;
  assert.equal(thread.type, 'enum');
  if (thread.type !== 'enum') return;
  // Thread counts show every thread among brass parts, not just M4.
  const brassM5 = rows.filter(r => r.material === 'Brass' && r.thread === 'M5').length;
  assert.equal(thread.counts[thread.values.indexOf('M5')], brassM5);
  assert.ok(brassM5 > 0);
  assert.equal(res.total, rows.filter(r => r.material === 'Brass' && r.thread === 'M4').length);
});

test('empty and unknown filter values are ignored, numeric strings match numbers', () => {
  const rows = makeRows(800, 4);
  const e = Engine.load(encode(rows, schema));
  assert.equal(e.query({ filters: { thread: [] } }).total, 800);
  assert.equal(e.query({ filters: { thread: ['nope'] } }).total, 0);
  assert.equal(e.query({ filters: { length: ['20'] } }).total, rows.filter(r => r.length === 20).length);
  assert.equal(e.query({ filters: { price: {} } }).total, 800);
});

test('an empty catalog answers queries', () => {
  const e = Engine.load(encode([], schema));
  const res = e.query({ filters: { thread: ['M4'], price: { min: 1 } }, sort: { field: 'price' } });
  assert.equal(res.total, 0);
  assert.deepEqual(res.rows, []);
});

test('prefix search on part numbers', () => {
  const rows = makeRows(3000, 5);
  const e = Engine.load(encode(rows, schema));
  const prefix = String(rows[1234].part).slice(0, 9);
  const res = e.query({ search: { field: 'part', prefix }, limit: 1000 });
  assert.equal(res.total, rows.filter(r => String(r.part).toLowerCase().startsWith(prefix.toLowerCase())).length);
  assert.ok(res.rows.every(r => String(r.part).startsWith(prefix)));
});

test('the host runs only the newest request per channel, and channels never cancel each other', async () => {
  const sent: Response[] = [];
  const tasks: (() => void)[] = [];
  const host = createHost(m => sent.push(m), fn => tasks.push(fn));
  await host({ type: 'load', source: { json: makeRows(500, 6), schema } });
  assert.equal(sent[0].type, 'ready');
  await host({ type: 'query', id: 1, channel: 'list', many: false, query: { filters: { thread: ['M3'] } } });
  await host({ type: 'query', id: 2, channel: 'list', many: false, query: { filters: { thread: ['M4'] } } });
  await host({ type: 'query', id: 3, channel: 'counts', many: true, query: [{ filters: { thread: ['M5'] } }, { filters: { thread: ['M6'] } }] });
  await host({ type: 'query', id: 4, channel: 'list', many: false, query: { filters: { thread: ['M5'] } } });
  assert.equal(tasks.length, 1);
  tasks.shift()!();
  const results = sent.filter(m => m.type === 'result');
  // One result per channel: the newest list query, and the batch untouched by it.
  assert.deepEqual(results.map(r => r.type === 'result' && [r.channel, r.id]), [['list', 4], ['counts', 3]]);
  const batch = results.find(r => r.type === 'result' && r.channel === 'counts');
  assert.ok(batch && batch.type === 'result' && Array.isArray(batch.result) && batch.result.length === 2);
});

test('json source with the naive engine gives the same answers', async () => {
  const rows = makeRows(700, 8);
  const sent: Response[] = [];
  const host = createHost(m => sent.push(m), fn => fn());
  await host({ type: 'load', source: { json: rows, schema }, options: { engine: 'naive' } });
  await host({ type: 'query', id: 1, channel: 'default', many: false, query: { filters: { material: ['Titanium'] }, sort: { field: 'price' } } });
  const res = sent.find(m => m.type === 'result');
  assert.ok(res && res.type === 'result' && !Array.isArray(res.result));
  same(res.result as Result, Engine.load(encode(rows, schema)).query({ filters: { material: ['Titanium'] }, sort: { field: 'price' } }), {});
});

test('string search and sort agree with the baseline on mixed case and non-ASCII', () => {
  const words = ['Bolt', 'bolt', 'BOLT-2', 'Écrou', 'écrou', 'ecrou', 'Zinc', 'zinc', '', 'Ω-ring', 'a', 'A', 'ab', 'Ab'];
  const s = { fields: [{ name: 'name', type: 'string' as const, search: true }, { name: 'kind', type: 'enum' as const }] };
  const rows = words.map((name, i) => ({ name, kind: i % 2 ? 'x' : 'y' }));
  const e = Engine.load(encode(rows, s));
  const naive = new NaiveEngine(rows, s);
  for (const prefix of ['b', 'BO', 'bolt', 'é', 'É', 'e', 'z', 'a', 'Ω', 'nope']) {
    for (const dir of ['asc', 'desc'] as const) {
      const q = { search: { field: 'name', prefix }, sort: { field: 'name', dir }, limit: 50 };
      same(e.query(q), naive.query(q), q);
    }
  }
  const all = { sort: { field: 'name' }, limit: 50 };
  same(e.query(all), naive.query(all), all);
});

test('enum fields can declare their value order', () => {
  const s = { fields: [{ name: 'stack', type: 'enum' as const, order: ['Short', 'Medium', 'Long'] }, { name: 'n', type: 'number' as const }] };
  const rows = ['Long', 'Short', 'Extra', 'Medium', 'Long', 'Short'].map((stack, n) => ({ stack, n }));
  const e = Engine.load(encode(rows, s));
  const stack = e.meta.fields[0];
  assert.ok(stack.type === 'enum');
  assert.deepEqual(stack.values, ['Short', 'Medium', 'Long', 'Extra']);
  const naive = new NaiveEngine(rows, s);
  for (const dir of ['asc', 'desc'] as const) {
    const q = { sort: { field: 'stack', dir } };
    same(e.query(q), naive.query(q), q);
  }
});

test('gzipped shards load the same as plain ones', async () => {
  const { gzipSync } = await import('node:zlib');
  const rows = makeRows(2000, 11);
  const shard = encode(rows, schema);
  const gz = gzipSync(shard);
  const sent: Response[] = [];
  const host = createHost(m => sent.push(m), fn => fn());
  await host({ type: 'load', source: { shard: gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) } });
  await host({ type: 'query', id: 1, channel: 'default', many: false, query: { filters: { thread: ['M4'] } } });
  const res = sent.find(m => m.type === 'result');
  assert.ok(res && res.type === 'result' && !Array.isArray(res.result));
  same(res.result as Result, Engine.load(shard).query({ filters: { thread: ['M4'] } }), {});
});

test('updates to a number field match the baseline, including sorts and cached filters', () => {
  const rows = makeRows(3000, 11);
  const e = Engine.load(encode(rows, schema));
  const naive = new NaiveEngine(rows.map(r => ({ ...r })), schema);
  const r = rng(77);
  const q = { filters: { price: { min: 1, max: 4 } }, sort: { field: 'price', dir: 'desc' as const }, limit: 40 };
  same(e.query(q), naive.query(q), q); // warms the price mask and sort index
  for (let round = 0; round < 20; round++) {
    const n = 1 + Math.floor(r() * 200);
    const idx = Array.from({ length: n }, () => Math.floor(r() * rows.length));
    const vals = idx.map(() => Math.round(r() * 600) / 100);
    e.update('price', idx, vals);
    naive.update('price', idx, vals);
    same(e.query(q), naive.query(q), q);
    for (let i = 0; i < 10; i++) { const rq = randomQuery(r, rows); same(e.query(rq), naive.query(rq), rq); }
  }
  assert.deepEqual(e.get([5, 2999]).map(x => x.$index), [5, 2999]);
  for (const bad of [3000, -1, 0.5, NaN, 2 ** 32]) {
    assert.throws(() => e.get([bad]), RangeError);
    assert.throws(() => naive.get([bad]), RangeError);
  }
  assert.deepEqual(e.get([7]), naive.get([7]));
  assert.throws(() => e.update('thread', [1], [2]));
});

test('the host applies updates before queries that come after them', async () => {
  const rows = makeRows(500, 12);
  const out: Response[] = [];
  const tasks: (() => void)[] = [];
  const handle = createHost(m => out.push(m), fn => tasks.push(fn));
  await handle({ type: 'load', source: { shard: encode(rows, schema) } });
  await handle({ type: 'query', id: 1, channel: 'list', many: false, query: { filters: { price: { min: 1000 } }, limit: 0, facets: [] } });
  await handle({ type: 'update', id: 2, field: 'price', rows: Uint32Array.from([3, 4]), values: Float64Array.from([2000, 3000]) });
  await handle({ type: 'get', id: 3, rows: [3] });
  while (tasks.length) tasks.shift()!();
  const result = out.find(m => m.type === 'result') as Extract<Response, { type: 'result' }>;
  assert.equal((result.result as Result).total, 2);
  assert.ok(out.some(m => m.type === 'updated' && m.id === 2));
  const got = out.find(m => m.type === 'rows') as Extract<Response, { type: 'rows' }>;
  assert.equal(got.rows[0].price, 2000);
});
