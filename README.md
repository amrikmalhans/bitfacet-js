# bitfacet

Filter a catalog in the browser and show how many matches each option has. Bitfacet loads a
JSON feed or a packed catalog into a Web Worker. Once it is ready, filters run in the browser.

[Rivet](https://rivetrobot.vercel.app) uses it to filter 46,560 hardware parts by what fits a
robot build.

## How it works

The catalog stores each field as a typed array. Enum columns store dictionary codes; free-text
columns store UTF-8 bytes and offsets. Low-cardinality enums use a bitmap per value. Larger
dictionaries keep rows grouped by code instead.

Selecting M4 or M5 combines those masks with OR. Adding a material or price filter intersects
the masks with AND. To count available thread sizes, the engine applies the material and price
filters but leaves out the thread selection itself. The worker returns those counts and
decodes only the requested page of rows.

## Quickstart

Install the package in an existing browser app with a [supported bundler](#bundlers).
Node.js 22 or newer is supported for running the packaged Node APIs and building catalog files.
See [Develop](#develop) for the toolchain needed to work on this repository.

```sh
pnpm add bitfacet
```

For a pre-release tarball, use `pnpm add ./bitfacet-0.1.0.tgz` instead.

Save this as `public/screws.json` so your app serves it at `/screws.json`:

```json
[
  { "part": "A", "thread": "M4", "material": "A2 stainless", "price": 1 },
  { "part": "B", "thread": "M5", "material": "A2 stainless", "price": 3 },
  { "part": "C", "thread": "M6", "material": "A2 stainless", "price": 1.5 }
]
```

Run this from a browser entry point, for example from a button handler in a client component.
Keep the search client alive while the picker is open; call `destroy()` when done.

```js
import { createSearch } from 'bitfacet';

const schema = { fields: [
  { name: 'part', type: 'string', search: true },
  { name: 'thread', type: 'enum' },
  { name: 'material', type: 'enum' },
  { name: 'price', type: 'number', unit: 'USD' },
] };

const search = await createSearch({ json: '/screws.json', schema });
try {
  const result = await search.query({
    filters: { thread: ['M4', 'M5'], material: ['A2 stainless'], price: { max: 2 } },
    sort: { field: 'price' },
    limit: 10,
    facets: ['thread'],
  });
  const thread = result.facets.thread;
  console.log(search.mode, result.total, result.rows.map(row => row.part));
  // In a supported browser: worker, 1, ["A"]
  if (thread?.type === 'enum') {
    console.log(thread.values, Array.from(thread.counts));
    // ["M4", "M5", "M6"], [1, 0, 1]: counts exclude the selection on thread itself.
  }
} finally {
  search.destroy();
}
```

### Optional: build a packed catalog

Use JSON first if you already have a complete, bounded feed. If a packed catalog is better for your
workload, generate it from the same rows instead of maintaining a second catalog. Save this as
`build-catalog.mjs` and run it from the app root with `node build-catalog.mjs`:

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { encode } from 'bitfacet/encode';

const schema = { fields: [
  { name: 'part', type: 'string', search: true },
  { name: 'thread', type: 'enum' },
  { name: 'material', type: 'enum' },
  { name: 'price', type: 'number', unit: 'USD' },
] };

const rows = JSON.parse(readFileSync('public/screws.json', 'utf8'));
writeFileSync('public/screws.bfc', encode(rows, schema));
```

Use `await createSearch({ shard: '/screws.bfc' })` in place of the JSON load. The query is the same.

### More query examples

Several counts in one round trip (say, how many parts fit each of a robot's 23 needs):

```ts
const results = await search.queryMany(needs.map(filters => ({ filters, limit: 0, facets: [] })));
```

The TypeScript API examples in [`examples/`](examples) are type-checked with the library.

Queries run on **channels**. Within a channel, only the newest pending request runs, so a
slider being dragged computes its latest position and not every one in between. Different
channels never cancel each other: `query` defaults to `"default"`, `queryMany` to `"batch"`, and
you can name your own (`{ channel: 'preview' }`).

Field types:

| type | stored as | filter | facet result |
|---|---|---|---|
| `enum` | dictionary code (u8/u16/u32) | `['M4', 'M5']` (any of) | count per value |
| `number` | f32 (or f64) | `{ min, max }` (inclusive) | count, min, max |
| `string` | UTF-8 + offsets | prefix `search` if `search: true` | none |

### Comparing execution modes

```ts
createSearch(src, { worker: false });                               // same engine, main thread
createSearch({ json: '/screws.json', schema });                     // JSON parsed and encoded on load
createSearch({ json: '/screws.json', schema }, { engine: 'naive' }); // arrays of objects + .filter()
```

The reference engine scans plain rows. The tests check its rows and counts against the indexed engine.

Enum values are listed numbers first, then strings in natural order (M3 < M4 < M10). Give a field
an `order` to set it yourself: `{ name: 'stack', type: 'enum', order: ['Short', 'Medium', 'Long'] }`.

Live data, such as stock levels pushed from your server, patches one number column in place.
Queries sent after it see the new values; nothing is re-downloaded:

```ts
await search.update('stock', [12, 4031], [0, 250]);   // rows, new values
const [row] = await search.get([4031]);                // rows by number
```

## Rules worth knowing

- **Shard validation.** The loader checks column alignment and overlap, enum codes, numeric
  bounds, and UTF-8 text and row boundaries. It recovers missing bounds from older files.
- **Bound JSON separately.** The JSON loader reads the complete response before parsing and indexing it.
  Serve a bounded, cacheable feed; `maxBytes` applies to packed shards, not JSON.
- **Memory limits.** `maxBytes` (default 256 MiB) caps a binary response as it streams in and
  also caps gzip output. `maxIndexBytes` (default 512 MiB) budgets typed arrays for dictionary
  lookups, row orders, bitsets, cached filter masks and explicit sorting buffers, even for lazy
  indexes. The source shard, JavaScript heap overhead, query results and updated column copies
  use additional memory.
- **Updates are atomic.** The engine reads a shard in place and copies a number column on its
  first update. If an input row or value fails validation or throws while being read, the
  column and its cached indexes keep their previous values.
- **Keep stable IDs across revisions.** Use your own part ID for saved links and inventory.
  The returned `$index` is a row position inside one snapshot, not a persistent ID. Let your server
  confirm live stock, prices and checkout.
- **Row numbers are checked.** `Engine.row()`, `get()` and `update()` require integer row
  numbers in range. Invalid IDs raise a `RangeError`.
- **Enum values match exactly first.** A filter for `"20"` finds the string `"20"`; it finds
  the number `20` only when the field has no `"20"` (and the other way round).
- **Text is compared by code point.** Sorting follows Unicode code points (UTF-8 byte order).
  Search is a prefix match where ASCII letters ignore case and everything else must match
  exactly, so `é` doesn't find `É`. Both engines replace unpaired UTF-16 surrogates in string
  fields and search prefixes with U+FFFD when converting to Unicode text.
- **Metadata is a snapshot.** Metadata and enum value lists are frozen in both execution modes.
  Metadata describes bounds at load time. Query a number facet for its current bounds after an update.
- **Pending requests.** A query replaced by a newer one on its channel gets the newer
  result, or its error. `destroy()` and worker crashes reject everything still pending, and
  every later call.
- **Reserved names.** `$index` (the row number on every returned row) and `__proto__` can't be
  field names, and names must be unique.

## Bundlers

The default worker uses `new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })`.
If your bundler does not emit that worker, bundle the `bitfacet/worker` entry separately and pass
a factory: `createSearch(src, { worker: () => new Worker(workerUrl, { type: 'module' }) })`.
Without a global `Worker`, the default runs on the calling thread. An explicitly supplied worker
or factory still takes precedence.

## Develop

Use Node.js 24 (`nvm use`) and pnpm. The exact pnpm version is pinned in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm check        # lint, typecheck, tests, build, and package validation
pnpm pack         # local tarball, without publishing
pnpm bench        # 10k, 100k and 1M rows
pnpm dev          # watch and rebuild dist/
```

GitHub Actions runs the same checks on pull requests and pushes to main. It does not publish.

## File format

```
"BFC1" | u32 header length | JSON header | columns (each 8-byte aligned)
```

The header lists the row count and, per field, its type, dictionary, and where its column sits. See `src/format.ts`.

## Benchmarks

See the [benchmark results](docs/bench.md) for the measured workloads and machines. Run `pnpm run bench` to measure your own.
