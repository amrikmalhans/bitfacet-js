import type { HostOptions, LoadTimings, Request, Response, Source } from './host.ts';
import type { Meta, Query, Result } from './schema.ts';
import { checkedRow, readUpdate } from './values.ts';

export type SearchOptions = HostOptions & {
  /**
   * Use the browser's Worker by default, or supply a Worker or factory.
   * Set to false to run on the calling thread.
   */
  worker?: boolean | Worker | (() => Worker);
};

export type SearchClient = {
  readonly meta: Meta;
  readonly timings: LoadTimings;
  readonly mode: 'worker' | 'main-thread';
  /**
   * Resolves with the newest result on this query's channel (default "default"). If a later query
   * on the same channel overtakes this one, both resolve with the later result (or both reject
   * with its error).
   */
  query(q: Query, options?: { channel?: string }): Promise<Result>;
  /**
   * Several queries in one round trip, computed together (default channel "batch"). Batches
   * and single queries never replace each other, even on a channel with the same name.
   */
  queryMany(qs: readonly Query[], options?: { channel?: string }): Promise<Result[]>;
  /** Rows by catalog row number. Rejects with a RangeError unless every number names a row. */
  get(rows: readonly number[]): Promise<Result['rows']>;
  /**
   * Overwrite a number field for some rows, e.g. stock levels pushed from your server. Queries
   * sent after this see the new values. Resolves with the time it took to apply. Rejects with
   * a RangeError unless every row number names a row.
   */
  update(field: string, rows: ArrayLike<number>, values: ArrayLike<number>): Promise<{ ms: number }>;
  /** Stop the worker. Anything still pending, and every later call, rejects. */
  destroy(): void;
};

const closedError = () => new Error('bitfacet: this search was destroyed');

export async function createSearch(source: Source, options: SearchOptions = {}): Promise<SearchClient> {
  const { worker = true, ...hostOptions } = options;

  if (worker === false || (worker === true && typeof Worker === 'undefined')) {
    const { loadEngine } = await import('./host.ts');
    const { engine, timings } = await loadEngine(source, hostOptions);
    let closed = false;
    async function run<T>(fn: () => T): Promise<T> {
      if (closed) throw closedError();
      return fn();
    }
    return {
      meta: engine.meta, timings, mode: 'main-thread',
      query: q => run(() => engine.query(q)),
      queryMany: qs => run(() => qs.map(q => engine.query(q))),
      get: rows => run(() => engine.get(rows)),
      update: (field, rows, values) => run(() => {
        const start = performance.now();
        engine.update(field, rows, values);
        return { ms: performance.now() - start };
      }),
      destroy() { closed = true; },
    };
  }

  const w = worker === true
    ? new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
    : typeof worker === 'function' ? worker() : worker;
  let nextId = 1;
  let failure: Error | null = null;

  type Settle<T> = { resolve: (v: T) => void; reject: (e: Error) => void };
  /** Queries, answered per channel and kind: one result settles every request it replaced. */
  const queries = new Map<number, { channel: string; many: boolean } & Settle<Result | Result[]>>();
  const rowsWaiting = new Map<number, Settle<Result['rows']>>();
  const updatesWaiting = new Map<number, Settle<{ ms: number }>>();

  const settleGroup = (channel: string, many: boolean, upTo: number, fn: (p: Settle<Result | Result[]>) => void) => {
    for (const [id, request] of queries) {
      if (id > upTo || request.channel !== channel || request.many !== many) continue;
      queries.delete(id);
      fn(request);
    }
  };
  const failAll = (e: Error) => {
    failure ??= e;
    for (const map of [queries, rowsWaiting, updatesWaiting] as Map<number, Settle<never>>[]) {
      for (const p of map.values()) p.reject(failure);
      map.clear();
    }
  };

  let onReady!: (v: { meta: Meta; timings: LoadTimings }) => void;
  let onLoadError!: (e: Error) => void;
  const ready = new Promise<{ meta: Meta; timings: LoadTimings }>((res, rej) => { onReady = res; onLoadError = rej; });

  w.onmessage = (e: MessageEvent<Response>) => {
    const msg = e.data;
    switch (msg.type) {
      case 'ready':
        // Structured cloning restores writable properties on the receiving side.
        for (const field of msg.meta.fields) {
          if (field.type === 'enum') Object.freeze(field.values);
          Object.freeze(field);
        }
        Object.freeze(msg.meta.fields);
        Object.freeze(msg.meta);
        onReady(msg);
        break;
      case 'fatal': { const err = new Error(msg.message); onLoadError(err); failAll(err); w.terminate(); break; }
      case 'result':
        for (const result of msg.many ? msg.result : [msg.result]) {
          for (const facet of Object.values(result.facets)) {
            if (facet.type === 'enum') Object.freeze(facet.values);
          }
        }
        settleGroup(msg.channel, msg.many, msg.id, p => p.resolve(msg.result));
        break;
      case 'rows': { const p = rowsWaiting.get(msg.id); rowsWaiting.delete(msg.id); p?.resolve(msg.rows); break; }
      case 'updated': { const p = updatesWaiting.get(msg.id); updatesWaiting.delete(msg.id); p?.resolve({ ms: msg.ms }); break; }
      case 'error': {
        const err = new Error(msg.message);
        if (msg.channel !== undefined) settleGroup(msg.channel, msg.many === true, msg.id, p => p.reject(err));
        for (const map of [rowsWaiting, updatesWaiting] as Map<number, Settle<never>>[]) { map.get(msg.id)?.reject(err); map.delete(msg.id); }
        break;
      }
    }
  };
  const crash = (why: string) => { const err = new Error(`bitfacet: worker failed: ${why}`); onLoadError(err); failAll(err); w.terminate(); };
  w.onerror = event => {
    event.preventDefault?.();
    crash(event.message || 'error');
  };
  w.onmessageerror = () => crash('a message could not be read');

  // A shard passed as an ArrayBuffer is transferred, not copied.
  const transfer = 'shard' in source && source.shard instanceof ArrayBuffer ? [source.shard] : [];
  try {
    w.postMessage({ type: 'load', source, options: hostOptions } satisfies Request, transfer);
  } catch (error) {
    w.terminate();
    throw error;
  }
  const { meta, timings } = await ready;

  const open = () => { if (failure) throw failure; };
  const send = (query: Query | readonly Query[], many: boolean, channel: string) => new Promise<Result | Result[]>((resolve, reject) => {
    open();
    const id = nextId++;
    w.postMessage((many ? { type: 'query', id, channel, many: true, query: query as readonly Query[] } : { type: 'query', id, channel, many: false, query: query as Query }) satisfies Request);
    queries.set(id, { channel, many, resolve, reject });
  });

  return {
    meta, timings, mode: 'worker',
    query: (q, opts) => send(q, false, opts?.channel ?? 'default') as Promise<Result>,
    queryMany: (qs, opts) => send(qs, true, opts?.channel ?? 'batch') as Promise<Result[]>,
    get(rows) {
      return new Promise((resolve, reject) => {
        open();
        const indices = Array.from(rows, r => checkedRow(r, meta.rows));
        const id = nextId++;
        w.postMessage({ type: 'get', id, rows: indices } satisfies Request);
        rowsWaiting.set(id, { resolve, reject });
      });
    },
    update(field, rows, values) {
      return new Promise((resolve, reject) => {
        open();
        const { indices, numbers } = readUpdate(rows, values, meta.rows);
        const id = nextId++;
        w.postMessage({ type: 'update', id, field, rows: indices, values: numbers } satisfies Request, [indices.buffer, numbers.buffer]);
        updatesWaiting.set(id, { resolve, reject });
      });
    },
    destroy() {
      failAll(closedError());
      w.terminate();
    },
  };
}
