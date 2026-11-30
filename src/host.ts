// Catalog loading and request scheduling, shared by the worker and test harness.
import { encode } from './encode.ts';
import { Engine, type EngineOptions } from './engine.ts';
import { bytesOf } from './format.ts';
import { NaiveEngine } from './naive.ts';
import type { Meta, Query, Result, Row, Schema, SearchEngine } from './schema.ts';

/**
 * Where the catalog comes from.
 *  - `shard`: the binary file (URL or bytes). The fast path.
 *  - `json`: rows as JSON plus their schema. Encoded on load for the `bitset` engine (the
 *    "binary off" comparison), or used as objects by the `naive` engine.
 */
export type Source =
  | { shard: string | ArrayBuffer | ArrayBufferView }
  | { json: string | readonly Row[]; schema: Schema };

export type HostOptions = {
  /** `bitset` is the engine; `naive` is the array-of-objects baseline (needs a json source). */
  engine?: 'bitset' | 'naive';
  counts?: EngineOptions['counts'];
  maxIndexBytes?: EngineOptions['maxIndexBytes'];
  /** Maximum bytes in a downloaded shard and its unpacked contents (default 256 MiB). */
  maxBytes?: number;
};

export type LoadTimings = { fetch: number; decode: number; index: number; bytes: number };

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const MiB = 1024 * 1024;

const DEFAULT_MAX_BYTES = 256 * MiB;

function checkByteLimit(limit: number): void {
  if (!(limit >= 0)) throw new RangeError('bitfacet: maxBytes must be non-negative');
}

const oversized = (limit: number) => new RangeError(`bitfacet: shard exceeds maxBytes (${limit} bytes)`);

/** Both the response body (possibly HTTP-decoded) and manual gzip output use this limit. */
async function readLimited(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  let out = new Uint8Array(0);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out.subarray(0, used);
      const next = used + value.byteLength;
      if (next > limit) {
        await reader.cancel();
        throw oversized(limit);
      }
      if (next > out.length) {
        const capacity = Math.min(limit, Math.max(next, out.length * 2));
        const grown = new Uint8Array(capacity);
        grown.set(out.subarray(0, used));
        out = grown;
      }
      out.set(value, used);
      used = next;
    }
  } finally {
    reader.releaseLock();
  }
}

async function fetchBytes(url: string, limit: number): Promise<Uint8Array> {
  checkByteLimit(limit);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`bitfacet: ${url} responded ${res.status}`);
  if (!res.body) throw new Error('bitfacet: empty shard response');
  return readLimited(res.body, limit);
}

/** Detect gzip on the given byte window and bound the decompressed output. */
export async function gunzipIfNeeded(input: ArrayBuffer | ArrayBufferView, maxBytes = DEFAULT_MAX_BYTES): Promise<Uint8Array> {
  checkByteLimit(maxBytes);
  const u8 = bytesOf(input);
  if (u8.byteLength > maxBytes) throw oversized(maxBytes);
  if (u8[0] !== 0x1f || u8[1] !== 0x8b) return u8;
  const stream = new Blob([u8 as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'));
  return readLimited(stream, maxBytes);
}

export async function loadEngine(source: Source, options: HostOptions = {}): Promise<{ engine: SearchEngine; timings: LoadTimings }> {
  const t0 = now();
  const engineOptions = { counts: options.counts, maxIndexBytes: options.maxIndexBytes };
  if ('shard' in source) {
    if (options.engine === 'naive') throw new Error('bitfacet: the naive engine needs a json source');
    const limit = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const raw = typeof source.shard === 'string' ? await fetchBytes(source.shard, limit) : source.shard;
    const bytes = await gunzipIfNeeded(raw, limit);
    const t1 = now();
    const engine = Engine.load(bytes, engineOptions);
    return { engine, timings: { fetch: t1 - t0, decode: 0, index: now() - t1, bytes: bytes.byteLength } };
  }
  let rows: readonly Row[];
  let size = 0;
  let t1 = t0, t2: number;
  if (typeof source.json === 'string') {
    const res = await fetch(source.json);
    if (!res.ok) throw new Error(`bitfacet: ${source.json} responded ${res.status}`);
    const text = await res.text();
    size = text.length;
    t1 = now();
    rows = JSON.parse(text) as Row[];
    t2 = now();
  } else {
    rows = source.json;
    t2 = now();
  }
  if (options.engine === 'naive') {
    const engine = new NaiveEngine(rows, source.schema);
    return { engine, timings: { fetch: t1 - t0, decode: t2 - t1, index: now() - t2, bytes: size } };
  }
  const engine = Engine.load(encode(rows, source.schema), engineOptions);
  return { engine, timings: { fetch: t1 - t0, decode: t2 - t1, index: now() - t2, bytes: size } };
}

export type Request =
  | { type: 'load'; source: Source; options?: HostOptions }
  /**
   * One query, or a batch (`many`). Within a channel only the newest pending request runs;
   * single and batch requests never share a channel, so each gets the shape it asked for.
   */
  | { type: 'query'; id: number; channel: string; many: false; query: Query }
  | { type: 'query'; id: number; channel: string; many: true; query: readonly Query[] }
  /** Overwrite a number field for some rows (live stock, prices). Applied before any later query. */
  | { type: 'update'; id: number; field: string; rows: Uint32Array; values: Float64Array }
  | { type: 'get'; id: number; rows: number[] };

export type Response =
  | { type: 'ready'; meta: Meta; timings: LoadTimings }
  | { type: 'result'; id: number; channel: string; many: false; result: Result }
  | { type: 'result'; id: number; channel: string; many: true; result: Result[] }
  | { type: 'updated'; id: number; ms: number }
  | { type: 'rows'; id: number; rows: Result['rows'] }
  /** A failed query answers every request it replaced on its channel (`channel` and `many` set). */
  | { type: 'error'; id: number; channel?: string; many?: boolean; message: string }
  /** Loading failed, or the host can't go on: every pending and future request fails. */
  | { type: 'fatal'; message: string };

type Job = Extract<Request, { type: 'query' }>;
const queueKey = (channel: string, many: boolean) => `${many ? 'many' : 'one'}\u0000${channel}`;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * A message handler with "latest request wins" per channel: requests that arrive while one is
 * pending on the same channel are collapsed, so dragging a slider computes the newest position,
 * not every position in between. Different channels (say, the results list and a batch of
 * counts) never cancel each other.
 */
export function createHost(post: (msg: Response, transfer?: Transferable[]) => void, schedule: (fn: () => void) => void = queueTask) {
  let engine: SearchEngine | null = null;
  const pending = new Map<string, Job>();
  let scheduled = false;

  const run = () => {
    scheduled = false;
    if (!engine) return;
    const jobs = [...pending.values()];
    pending.clear();
    for (const job of jobs) {
      try {
        const counts = (r: Result) => Object.values(r.facets).flatMap(f => (f.type === 'enum' ? [f.counts.buffer as ArrayBuffer] : []));
        if (job.many) {
          const result = job.query.map(q => engine!.query(q));
          post({ type: 'result', id: job.id, channel: job.channel, many: true, result }, result.flatMap(counts));
        } else {
          const result = engine.query(job.query);
          post({ type: 'result', id: job.id, channel: job.channel, many: false, result }, counts(result));
        }
      } catch (e) {
        post({ type: 'error', id: job.id, channel: job.channel, many: job.many, message: message(e) });
      }
    }
  };
  const kick = () => { if (!scheduled && engine && pending.size) { scheduled = true; schedule(run); } };

  return async (msg: Request) => {
    if (msg.type === 'load') {
      try {
        const { engine: e, timings } = await loadEngine(msg.source, msg.options);
        engine = e;
        post({ type: 'ready', meta: e.meta, timings });
        kick();
      } catch (e) {
        post({ type: 'fatal', message: message(e) });
      }
      return;
    }
    if (msg.type === 'update' || msg.type === 'get') {
      // Answered straight away, in arrival order: queries are computed later (see run), so a
      // query sent after an update always sees it.
      if (!engine) { post({ type: 'error', id: msg.id, message: 'bitfacet: not loaded' }); return; }
      try {
        if (msg.type === 'get') post({ type: 'rows', id: msg.id, rows: engine.get(msg.rows) });
        else {
          const t0 = now();
          engine.update(msg.field, msg.rows, msg.values);
          post({ type: 'updated', id: msg.id, ms: now() - t0 });
        }
      } catch (e) {
        post({ type: 'error', id: msg.id, message: message(e) });
      }
      return;
    }
    pending.set(queueKey(msg.channel, msg.many), msg);
    kick();
  };
}

// Yield to let incoming messages accumulate before running the next batch.
function queueTask(fn: () => void) {
  if (typeof MessageChannel !== 'undefined') {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      ch.port2.close();
      fn();
    };
    ch.port2.postMessage(null);
  } else setTimeout(fn, 0);
}
