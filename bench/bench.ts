/**
 * Benchmark: engine vs the naive array-of-objects approach, at 10k / 100k / 1M rows.
 *
 *   node bench/bench.ts            all sizes
 *   node bench/bench.ts 100000     one size
 *
 * Times engine queries, not browser input, worker messaging, or rendering.
 */
import { gzipSync, brotliCompressSync } from 'node:zlib';
import os from 'node:os';
import { encode } from '../src/encode.ts';
import { Engine } from '../src/engine.ts';
import { NaiveEngine } from '../src/naive.ts';
import type { Query } from '../src/schema.ts';
import { randomQuery } from '../test/helpers.ts';
import { makeRows, rng, schema } from './data.ts';

const now = () => performance.now();
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))];
const kb = (b: number) => (b / 1024 >= 1024 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
const ms = (x: number) => (x < 10 ? x.toFixed(2) : x.toFixed(0)) + ' ms';

function time<T>(fn: () => T, runs = 3): { value: T; ms: number } {
  let value!: T;
  const ts: number[] = [];
  for (let i = 0; i < runs; i++) { const t = now(); value = fn(); ts.push(now() - t); }
  return { value, ms: median(ts) };
}

/** What a typical shopper does: two or three facets, a price range, sorted by price. */
const typical: Query = {
  filters: { thread: ['M4', 'M5'], material: ['A2 stainless', 'A4 stainless'], length: [16, 20, 25], price: { max: 2 } },
  sort: { field: 'price' }, limit: 50,
};

const sizes = process.argv[2] ? [Number(process.argv[2])] : [10_000, 100_000, 1_000_000];
if (sizes.some(n => !Number.isSafeInteger(n) || n < 1)) throw new RangeError('Expected a positive integer row count');
console.log(`bitfacet bench · Node ${process.version} · ${os.cpus()[0]?.model ?? 'unknown CPU'} · ${new Date().toISOString().slice(0, 10)}\n`);

for (const n of sizes) {
  const rows = makeRows(n, 42);
  const shard = encode(rows, schema);
  const json = JSON.stringify(rows);

  const parse = time(() => JSON.parse(json) as unknown[]);
  const load = time(() => Engine.load(shard, { indexes: 'lazy' }));
  const prepared = time(() => Engine.load(shard));
  const engine = prepared.value;

  const r = rng(99);
  const queries = Array.from({ length: 300 }, () => randomQuery(r, rows));
  for (const q of queries.slice(0, 50)) engine.query(q); // warm up the JIT and on-demand sort orders
  const fast = queries.map(q => { const t = now(); engine.query(q); return now() - t; });
  const typicalFast = Array.from({ length: 50 }, () => { const t = now(); engine.query(typical); return now() - t; });

  const naive = new NaiveEngine(rows, schema);
  const naiveRuns = n >= 1_000_000 ? 12 : n >= 100_000 ? 40 : 150;
  for (const q of queries.slice(0, 5)) naive.query(q);
  const slow = queries.slice(0, naiveRuns).map(q => { const t = now(); naive.query(q); return now() - t; });
  const pairedFast = fast.slice(0, naiveRuns);
  const typicalSlow = Array.from({ length: Math.min(10, naiveRuns) }, () => { const t = now(); naive.query(typical); return now() - t; });

  console.log(`## ${n.toLocaleString('en')} rows`);
  console.log(`size     binary ${kb(shard.byteLength)} (gzip ${kb(gzipSync(shard).byteLength)}, brotli ${kb(brotliCompressSync(shard).byteLength)}) · JSON ${kb(Buffer.byteLength(json))} (gzip ${kb(gzipSync(json).byteLength)})`);
  console.log(`load     JSON.parse ${ms(parse.ms)} · engine lazy ${ms(load.ms)} · eager total ${ms(prepared.ms)}`);
  console.log(`query    engine p50 ${ms(median(fast))} · p95 ${ms(pct(fast, 0.95))} · max ${ms(Math.max(...fast))}   (${fast.length} random queries, 12 facets counted)`);
  console.log(`         paired engine p50 ${ms(median(pairedFast))} · p95 ${ms(pct(pairedFast, 0.95))}   (${naiveRuns} queries, same sample as naive)`);
  console.log(`         naive  p50 ${ms(median(slow))} · p95 ${ms(pct(slow, 0.95))} · max ${ms(Math.max(...slow))}   (${slow.length} of the same queries)`);
  console.log(`typical  engine ${ms(median(typicalFast))} · naive ${ms(median(typicalSlow))} · ${Math.round(median(typicalSlow) / median(typicalFast))}× faster   (${JSON.stringify(typical.filters)})\n`);
}
