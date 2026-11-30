# Bitfacet

Bitfacet is a JavaScript library for filtering catalogs in the browser. A query returns matching rows and facet counts, so a product picker can show how many results each option would give.

[Demo](https://rivetrobot.vercel.app/picker) · [Catalogs and queries](docs/catalogs.md) · [Benchmarks](docs/bench.md)

## Install

```sh
npm install bitfacet
```

Or run `pnpm add bitfacet`. The browser examples use a bundler that supports [module workers](docs/catalogs.md#bundlers). For the Node APIs, use Node.js 22 or later.

## Quick start

Serve this file at `/screws.json`:

```json
[
  { "part": "A", "thread": "M4", "price": 1 },
  { "part": "B", "thread": "M5", "price": 3 },
  { "part": "C", "thread": "M6", "price": 1.5 }
]
```

From your browser code:

```js
import { createSearch } from 'bitfacet';

const schema = {
  fields: [
    { name: 'part', type: 'string' },
    { name: 'thread', type: 'enum' },
    { name: 'price', type: 'number' },
  ],
};

const search = await createSearch({ json: '/screws.json', schema });

const { rows, total, facets } = await search.query({
  filters: { thread: ['M4', 'M5'], price: { max: 2 } },
  facets: ['thread'],
  limit: 10,
});

console.log(total, rows.map(row => row.part)); // 1, ['A']
console.log(facets.thread.values);             // ['M4', 'M5', 'M6']
console.log(Array.from(facets.thread.counts));  // [1, 0, 1]
```

The thread counts apply the price filter but leave out the thread filter. That’s why the picker can still show one M6 option even while M4 and M5 are selected.

Reuse the search client for subsequent queries. Call `search.destroy()` when the picker closes.

## Using it in a storefront

Bitfacet loads the whole dataset you give it. Start with one product family or a bounded catalog and measure download time and memory on the devices you support. Queries run in a Web Worker by default when workers are available. You can also [generate a packed catalog in Node](docs/catalogs.md#build-a-packed-catalog) and serve it as a static file.

Use your own part IDs in saved selections. Bitfacet’s `$index` is a row position in the loaded snapshot and can change when you replace it. Confirm current price and inventory on the server before checkout.

## Development

Use Node.js 24 and the pnpm version pinned in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm bench
```

## License

[MIT](LICENSE)
