// Regression coverage for the shard reader, worker protocol, and engine parity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createSearch } from '../src/client.ts';
import { encode } from '../src/encode.ts';
import { Engine } from '../src/engine.ts';
import { createHost, gunzipIfNeeded, type Request, type Response } from '../src/host.ts';
import { NaiveEngine } from '../src/naive.ts';
import type { Row, Schema } from '../src/schema.ts';

// ---------- helpers ----------

const priceSchema: Schema = { fields: [{ name: 'part', type: 'string', search: true }, { name: 'size', type: 'enum' }, { name: 'price', type: 'number' }] };
const priceRows: Row[] = [{ part: 'A-1', size: 'S', price: 1.5 }, { part: 'B-2', size: 'M', price: 2.5 }, { part: 'C-3', size: 'S', price: 9 }];

/** Rewrite a shard's JSON header. Column offsets are relative to the data area, so it moves with it. */
function withHeader(shard: Uint8Array, edit: (h: any) => void): Uint8Array {
  const len = new DataView(shard.buffer, shard.byteOffset).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(shard.subarray(8, 8 + len)));
  edit(header);
  const bytes = new TextEncoder().encode(JSON.stringify(header));
  const oldData = Math.ceil((8 + len) / 8) * 8, newData = Math.ceil((8 + bytes.length) / 8) * 8;
  const out = new Uint8Array(newData + shard.byteLength - oldData);
  out.set(shard.subarray(0, 4));
  new DataView(out.buffer).setUint32(4, bytes.length, true);
  out.set(bytes, 8);
  out.set(shard.subarray(oldData), newData);
  return out;
}

/** A Worker stand-in that runs the real host and clones messages like postMessage does. */
class FakeWorker {
  onmessage: ((e: { data: Response }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault?: () => void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  private host = createHost(msg => setTimeout(() => !this.terminated && this.onmessage?.({ data: structuredClone(msg) }), 0), fn => setTimeout(fn, 0));
  postMessage(msg: Request) { if (!this.terminated) void this.host(structuredClone(msg)); }
  terminate() { this.terminated = true; }
  /** Pretend the worker crashed. */
  crash() { this.onerror?.({ message: 'boom' }); }
}

async function fakeClient(rows = priceRows, schema = priceSchema) {
  const w = new FakeWorker();
  const client = await createSearch({ shard: encode(rows, schema) }, { worker: () => w as unknown as Worker });
  return { client, w };
}

// ---------- P1: shard reading ----------

test('a truncated shard is rejected, and updates never write outside the given bytes', () => {
  const shard = encode(priceRows, priceSchema);
  const headerOnly = shard.subarray(0, 8 + new DataView(shard.buffer).getUint32(4, true));
  assert.throws(() => Engine.load(headerOnly), /invalid shard/);

  // The shard inside a bigger slab, with bytes after it that must stay untouched.
  const slab = new Uint8Array(shard.byteLength + 64).fill(0xab);
  slab.set(shard, 0);
  const before = slab.slice();
  const e = Engine.load(slab.subarray(0, shard.byteLength));
  e.update('price', [0, 1, 2], [7, 8, 9]);
  assert.deepEqual(slab, before, 'the loaded bytes are never written to');
  assert.deepEqual(e.get([0, 1, 2]).map(r => r.price), [7, 8, 9]);
});

test('malformed headers are rejected instead of inventing or hiding rows', () => {
  const shard = encode(priceRows, priceSchema);
  const bad: [string, (h: any) => void][] = [
    ['more rows than columns', h => { h.rows = 1000; }],
    ['a column past the end', h => { h.fields[2].offset += 1 << 20; }],
    ['an unaligned column', h => { h.fields[2].offset += 4; }],
    ['an unknown type', h => { h.fields[1].type = 'set'; }],
    ['a duplicate name', h => { h.fields[1].name = 'part'; }],
    ['a reserved name', h => { h.fields[1].name = '$index'; }],
    ['a dictionary with duplicates', h => { h.fields[1].dict = ['S', 'S']; }],
    ['overlapping columns', h => { h.fields[2].offset = h.fields[1].offset; }],
    ['bad bounds', h => { h.fields[2].min = 'low'; }],
  ];
  for (const [what, edit] of bad) assert.throws(() => Engine.load(withHeader(shard, edit)), /invalid shard|reserved|duplicate/, what);
  // A 300-value dictionary declared as one-byte codes.
  const wide = encode(Array.from({ length: 300 }, (_, i) => ({ v: `v${i}` })), { fields: [{ name: 'v', type: 'enum' }] });
  assert.throws(() => Engine.load(withHeader(wide, h => { h.fields[0].width = 'u8'; })), /too big/);
  // Codes past the dictionary, and string offsets that go backwards.
  const h = JSON.parse(new TextDecoder().decode(shard.subarray(8, 8 + new DataView(shard.buffer).getUint32(4, true))));
  const data = Math.ceil((8 + new DataView(shard.buffer).getUint32(4, true)) / 8) * 8;
  const codes = shard.slice(); codes[data + h.fields[1].offset] = 9;
  assert.throws(() => Engine.load(codes), /code 9/);
  const offs = shard.slice(); new Uint32Array(offs.buffer, data + h.fields[0].offsets, 4)[1] = 999;
  assert.throws(() => Engine.load(offs), /offsets/);
});

test('a sort order stored in the file is ignored, so it cannot hide or duplicate rows', () => {
  const shard = encode(priceRows, priceSchema);
  const lying = withHeader(shard, h => { delete h.fields[2].min; delete h.fields[2].max; h.fields[0].order = 0; });
  const e = Engine.load(lying);
  assert.deepEqual(e.query({ search: { field: 'part', prefix: 'b' } }).rows.map(r => r.part), ['B-2']);
  assert.deepEqual(e.query({ sort: { field: 'part' } }).rows.map(r => r.$index), [0, 1, 2]);
});

test('high-cardinality enums use memory per row, not per row times values', () => {
  const n = 50_000;
  const schema: Schema = { fields: [{ name: 'sku', type: 'enum' }, { name: 'kind', type: 'enum' }] };
  const rows: Row[] = Array.from({ length: n }, (_, i) => ({ sku: `s${i}`, kind: i % 3 ? 'a' : 'b' }));
  // 50k bitsets of 50k bits would be ~312 MB; this must fit in a few MB.
  const e = Engine.load(encode(rows, schema), { maxIndexBytes: 16 * 1024 * 1024 });
  const naive = new NaiveEngine(rows, schema);
  for (const q of [{ filters: { sku: ['s7', 's49999', 'nope'] } }, { filters: { kind: ['b'], sku: ['s3', 's4', 's6'] } }, { sort: { field: 'sku' as const, dir: 'desc' as const }, limit: 5 }]) {
    const a = e.query(q), b = naive.query(q);
    assert.equal(a.total, b.total);
    assert.deepEqual(a.rows, b.rows);
    for (const f of ['sku', 'kind']) assert.deepEqual([...(a.facets[f] as any).counts], [...(b.facets[f] as any).counts]);
  }
  assert.throws(() => Engine.load(encode(rows, schema), { maxIndexBytes: 1024 }), /maxIndexBytes/);
});

test('gzip output is capped', async () => {
  const shard = encode(priceRows, priceSchema);
  const gz = gzipSync(new Uint8Array(1 << 20)); // 1 MiB of zeros, ~1 KB packed
  await assert.rejects(gunzipIfNeeded(gz, 64 * 1024), /maxBytes/);
  assert.deepEqual(await gunzipIfNeeded(gzipSync(shard)), shard);
});

// ---------- P1: client promises ----------

test('a failed query rejects every request it replaced on its channel', async () => {
  const { client } = await fakeClient();
  const first = client.query({ filters: { size: ['S'] } }, { channel: 'list' });
  const second = client.query({ filters: { nope: ['x'] } }, { channel: 'list' });
  await assert.rejects(second, /not an enum field/);
  await assert.rejects(first, /not an enum field/);
  client.destroy();
});

test('single and batch requests on one channel keep their own result shapes', async () => {
  const { client } = await fakeClient();
  const one = client.query({ filters: { size: ['S'] } }, { channel: 'c' });
  const many = client.queryMany([{ filters: { size: ['S'] } }, { filters: { size: ['M'] } }], { channel: 'c' });
  const [a, b] = await Promise.all([one, many]);
  assert.ok(!Array.isArray(a) && a.total === 2);
  assert.ok(Array.isArray(b) && b.length === 2 && b[1].total === 1);
  client.destroy();
});

test('destroy and worker crashes reject pending and later calls', async () => {
  const { client } = await fakeClient();
  const pending = client.query({});
  client.destroy();
  await assert.rejects(pending, /destroyed/);
  await assert.rejects(client.query({}), /destroyed/);
  await assert.rejects(client.get([0]), /destroyed/);

  const second = await fakeClient();
  const waiting = second.client.query({});
  second.w.crash();
  await assert.rejects(waiting, /worker failed/);
  await assert.rejects(second.client.update('price', [0], [1]), /worker failed/);
});

test('invalid row numbers are rejected before they reach the worker', async () => {
  const { client } = await fakeClient();
  for (const bad of [0.5, NaN, 2 ** 32, -1, 3]) {
    await assert.rejects(client.update('price', [bad], [99]), RangeError);
    await assert.rejects(client.get([bad]), RangeError);
  }
  assert.equal((await client.get([0]))[0].price, 1.5, 'row 0 was not overwritten');
  await client.update('price', [0], [4]);
  assert.equal((await client.get([0]))[0].price, 4);
  client.destroy();
});

// ---------- P1: ownership ----------

test('two engines loaded from the same bytes keep their own updates', () => {
  const shard = encode(priceRows, priceSchema);
  const a = Engine.load(shard), b = Engine.load(shard);
  assert.equal(b.query({ filters: { price: { max: 2 } } }).total, 1);
  a.update('price', [0], [123]);
  const r = b.query({ filters: { price: { max: 2 } } });
  assert.equal(r.total, 1);
  assert.equal(r.rows[0].price, 1.5);
  assert.equal(a.query({ filters: { price: { max: 2 } } }).total, 0);
});

// ---------- P2 ----------

test('range filters with infinite bounds are not confused by the cache, and NaN is an error', () => {
  const e = Engine.load(encode([{ part: 'a', size: 'S', price: 1 }, { part: 'b', size: 'S', price: 2 }], priceSchema));
  assert.equal(e.query({ filters: { price: { max: -Infinity } } }).total, 0);
  assert.equal(e.query({ filters: { price: { max: Infinity } } }).total, 2);
  assert.equal(e.query({ filters: { price: { min: -Infinity, max: 1 } } }).total, 1);
  assert.throws(() => e.query({ filters: { price: { max: NaN } } }), TypeError);
});

test('dictionaries in results and metadata cannot be changed', () => {
  for (const eng of [Engine.load(encode(priceRows, priceSchema)), new NaiveEngine(priceRows, priceSchema)]) {
    const f = eng.query({}).facets.size;
    assert.ok(f.type === 'enum');
    assert.throws(() => (f.values as unknown[]).reverse(), TypeError);
    assert.deepEqual(eng.query({ filters: { size: ['M'] } }).rows.map(r => r.size), ['M']);
  }
});

test('a number field with no values has no bounds, in both engines', () => {
  const rows: Row[] = [{ part: 'a', size: 'S', price: null }];
  for (const eng of [Engine.load(encode(rows, priceSchema)), new NaiveEngine(rows, priceSchema)]) {
    const price = eng.meta.fields.find(f => f.name === 'price')!;
    assert.ok(price.type === 'number');
    assert.equal(price.min, undefined);
    assert.equal(price.max, undefined);
  }
});

test('reserved and duplicate field names are refused', () => {
  for (const name of ['$index', '__proto__']) {
    const s: Schema = { fields: [{ name, type: 'enum' }] };
    assert.throws(() => encode([{ [name]: 'x' }], s), /reserved/);
    assert.throws(() => new NaiveEngine([], s), /reserved/);
  }
  assert.throws(() => encode([], { fields: [{ name: 'a', type: 'enum' }, { name: 'a', type: 'number' }] }), /duplicate/);
  // Inherited properties are not values.
  assert.throws(() => encode([{}], { fields: [{ name: 'constructor', type: 'enum' }] }), /string or finite number/);
});

test('every kind of byte input loads: gzipped views, unaligned Node buffers', async () => {
  const shard = encode(priceRows, priceSchema);
  const gz = new Uint8Array(gzipSync(shard));
  const viaView = await createSearch({ shard: gz }, { worker: false });
  assert.equal((await viaView.query({})).total, 3);
  const slab = Buffer.alloc(shard.byteLength + 3);
  Buffer.from(shard).copy(slab, 3);
  const unaligned = slab.subarray(3);
  assert.equal(Engine.load(unaligned).query({}).total, 3);
  const viaBuffer = await createSearch({ shard: unaligned }, { worker: false });
  assert.equal((await viaBuffer.query({ filters: { size: ['S'] } })).total, 2);
});

test('strings sort by code point in both engines, and a leading BOM survives', () => {
  const s: Schema = { fields: [{ name: 'name', type: 'string', search: true }] };
  const rows: Row[] = ['\u{10000}x', '', 'a', '﻿bom', 'A', 'É', 'é'].map(name => ({ name }));
  const e = Engine.load(encode(rows, s)), naive = new NaiveEngine(rows, s);
  for (const dir of ['asc', 'desc'] as const) {
    const q = { sort: { field: 'name', dir } };
    assert.deepEqual(e.query(q).rows.map(r => r.$index), naive.query(q).rows.map(r => r.$index));
  }
  const order = e.query({ sort: { field: 'name' } }).rows.map(r => r.name);
  assert.ok(order.indexOf('') < order.indexOf('\u{10000}x'));
  assert.equal(e.get([3])[0].name, '﻿bom');
  assert.deepEqual(e.query({ search: { field: 'name', prefix: '﻿' } }).rows.map(r => r.$index), [3]);
  assert.deepEqual(e.query({ search: { field: 'name', prefix: 'é' } }).rows.map(r => r.name), ['é']);
});

test('an exact enum value wins over a coerced one, in both engines', () => {
  const s: Schema = { fields: [{ name: 'len', type: 'enum' }] };
  const rows: Row[] = [{ len: 20 }, { len: '20' }, { len: 16 }];
  for (const eng of [Engine.load(encode(rows, s)), new NaiveEngine(rows, s)]) {
    assert.deepEqual(eng.query({ filters: { len: ['20'] } }).rows.map(r => r.$index), [1]);
    assert.deepEqual(eng.query({ filters: { len: [20] } }).rows.map(r => r.$index), [0]);
    assert.deepEqual(eng.query({ filters: { len: ['16'] } }).rows.map(r => r.$index), [2], 'falls back when there is no exact "16"');
  }
});

test('-0 and +0 tie in every number sort, so row order breaks the tie', () => {
  for (const precision of ['f32', 'f64'] as const) {
    const s: Schema = { fields: [{ name: 'x', type: 'number', precision }] };
    const rows: Row[] = [{ x: 0 }, { x: -0 }, { x: -1 }, { x: 0 }];
    const e = Engine.load(encode(rows, s)), naive = new NaiveEngine(rows, s);
    for (const dir of ['asc', 'desc'] as const) {
      const q = { sort: { field: 'x', dir } };
      assert.deepEqual(e.query(q).rows.map(r => r.$index), naive.query(q).rows.map(r => r.$index), `${precision} ${dir}`);
    }
  }
});

test('a cached enum mask follows edits to the caller’s selection array', () => {
  const engine = Engine.load(encode(priceRows, priceSchema));
  const size = ['S', 'S'];
  const query = { filters: { size } };
  assert.equal(engine.query(query).total, 2);
  size.splice(0, size.length, 'M');
  assert.deepEqual(engine.query(query).rows.map(r => r.$index), [1]);
  size.push('missing', 'M');
  assert.deepEqual(engine.query(query).rows.map(r => r.$index), [1]);
});

test('the index budget includes unused dictionary values and cached sort indexes', () => {
  const shard = encode([], { fields: [{ name: 'size', type: 'enum' }] });
  const manyLabels = withHeader(shard, h => {
    h.fields[0].dict = Array.from({ length: 20_000 }, (_, i) => i);
    h.fields[0].width = 'u16';
  });
  for (const indexes of ['eager', 'lazy'] as const) {
    for (const maxIndexBytes of [0, 64_000]) {
      assert.throws(() => Engine.load(manyLabels, { maxIndexBytes, indexes }), /maxIndexBytes/);
    }
  }
});

test('a download over maxBytes cancels the response before buffering the rest', async t => {
  let pulls = 0, cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(512));
      if (++pulls === 32) controller.close();
    },
    cancel() { cancelled = true; },
  })));
  await assert.rejects(createSearch({ shard: 'https://example.test/parts' }, { worker: false, maxBytes: 1024 }), /maxBytes/);
  assert.ok(cancelled && pulls < 32);
});

test('URL shards load at the byte limit for both plain and gzip responses', async t => {
  const raw = encode(priceRows, priceSchema);
  const bodies = [raw, gzipSync(raw)];
  t.mock.method(globalThis, 'fetch', async () => {
    const bytes = bodies.shift()!;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 19) controller.enqueue(bytes.subarray(i, i + 19));
        controller.close();
      },
    }));
  });
  for (let i = 0; i < 2; i++) {
    const client = await createSearch({ shard: 'https://example.test/parts' }, { worker: false, maxBytes: raw.length });
    try { assert.deepEqual(await client.get([0]), [{ $index: 0, ...priceRows[0] }]); }
    finally { client.destroy(); }
  }
});

test('numeric bounds agree with stored values and missing bounds are recovered', () => {
  const shard = encode(priceRows, priceSchema);
  for (const [min, max] of [[99, -99], [0, 100]]) {
    assert.throws(() => Engine.load(withHeader(shard, h => Object.assign(h.fields[2], { min, max }))), /bounds/);
  }
  const legacy = Engine.load(withHeader(shard, h => { delete h.fields[2].min; delete h.fields[2].max; }));
  const f = legacy.meta.fields[2];
  assert.ok(f.type === 'number');
  assert.deepEqual([f.min, f.max], [1.5, 9]);
  const empty = encode([], { fields: [{ name: 'price', type: 'number' }] });
  const oldEmpty = Engine.load(withHeader(empty, h => Object.assign(h.fields[0], { min: 0, max: 0 })));
  assert.equal((oldEmpty.meta.fields[0] as { min?: number }).min, undefined);
});

test('text columns require valid UTF-8 within every row', () => {
  const schema: Schema = { fields: [{ name: 's', type: 'string', search: true }] };
  const shard = encode([{ s: 'é' }, { s: 'B' }], schema);
  const headerLength = new DataView(shard.buffer).getUint32(4, true);
  const data = Math.ceil((8 + headerLength) / 8) * 8;
  const header = JSON.parse(new TextDecoder().decode(shard.subarray(8, 8 + headerLength)));
  const { bytes, offsets } = header.fields[0];
  const invalid = shard.slice();
  invalid[data + bytes] = 0xff;
  assert.throws(() => Engine.load(invalid), /UTF-8/);
  const split = shard.slice();
  new DataView(split.buffer).setUint32(data + offsets + 4, 1, true);
  assert.throws(() => Engine.load(split), /UTF-8/);
  const rows = [{ s: '\ud800' }, { s: '\ufffd' }];
  for (const engine of [Engine.load(encode(rows, schema)), new NaiveEngine(rows, schema)]) {
    assert.equal(engine.get([0])[0].s, '\ufffd');
    for (const prefix of ['\ufffd', '\ud800']) assert.equal(engine.query({ search: { field: 's', prefix } }).total, 2);
  }
});

test('row() rejects invalid IDs and multi-row updates are atomic on input errors', () => {
  const fast = Engine.load(encode(priceRows, priceSchema));
  for (const r of [-1, 0.5, NaN, 3]) assert.throws(() => fast.row(r), RangeError);
  const q = { filters: { price: { max: 2 } }, sort: { field: 'price' } };
  for (const engine of [fast, new NaiveEngine(priceRows, priceSchema)]) {
    for (const initial of [1.5, 1.75]) {
      if (initial !== 1.5) engine.update('price', [0], [initial]);
      const before = engine.query(q).rows;
      const broken = { length: 2, 0: 99, get 1(): number { throw new Error('bad feed'); } };
      assert.throws(() => engine.update('price', [0, 1], broken), /bad feed/);
      assert.deepEqual(engine.query(q).rows, before);
      assert.equal(engine.get([0])[0].price, initial);
    }
  }
});

test('worker metadata and dictionaries are frozen after message cloning', async () => {
  const { client } = await fakeClient();
  try {
    for (const { meta } of [client, Engine.load(encode(priceRows, priceSchema)), new NaiveEngine(priceRows, priceSchema)]) {
      assert.ok(Object.isFrozen(meta) && Object.isFrozen(meta.fields));
      assert.ok(meta.fields.every(Object.isFrozen));
      assert.ok(Object.isFrozen(meta.fields.find(f => f.type === 'enum')!.values));
    }
    for (const result of [await client.query({}), ...await client.queryMany([{}, {}])]) {
      const facet = result.facets.size;
      assert.ok(facet.type === 'enum');
      assert.ok(Object.isFrozen(facet.values));
    }
  } finally { client.destroy(); }
});

test('an explicit worker works without a global Worker constructor', async () => {
  assert.equal(typeof globalThis.Worker, 'undefined');
  const { client, w } = await fakeClient();
  try {
    assert.equal(client.mode, 'worker');
    assert.equal((await client.query({ filters: { size: ['S'] } })).total, 2);
  } finally {
    client.destroy();
  }
  assert.equal(w.terminated, true);
});

test('the indexed and reference engines agree on pagination and sort validation', () => {
  for (const engine of [Engine.load(encode(priceRows, priceSchema)), new NaiveEngine(priceRows, priceSchema)]) {
    const ids = (offset: number, limit: number) => engine.query({ offset, limit }).rows.map(row => row.$index);
    assert.deepEqual(ids(1.9, 1.9), [1]);
    assert.deepEqual(ids(-4, Infinity), [0, 1, 2]);
    assert.deepEqual(ids(Infinity, Infinity), []);
    assert.deepEqual(ids(0, NaN), []);
    assert.throws(() => engine.query({ limit: 0, sort: { field: 'unknown' } }), /unknown sort field/);
  }
});
