// The README's "query it" examples. Type-checked by `pnpm run typecheck`.
import { createSearch, type Filters } from 'bitfacet';

const search = await createSearch({ shard: '/screws.bfc' }); // runs in a worker
const res = await search.query({
  filters: { thread: ['M4', 'M5'], material: ['A2 stainless'], price: { max: 2 } },
  sort: { field: 'price' },
  limit: 50,
});
console.log(res.total, res.rows); // count of every match, then the decoded page

const thread = res.facets.thread;
if (thread?.type === 'enum') console.log(thread.values, thread.counts); // per value, aligned with thread.values
const price = res.facets.price;
if (price?.type === 'number') console.log(price.max); // { count, min, max } of what's left

// Several counts in one round trip.
declare const needs: Filters[];
const counts = await search.queryMany(needs.map(filters => ({ filters, limit: 0, facets: [] })));
console.log(counts.map(r => r.total));

// Live data: patch a number column in place, read rows back by number.
await search.update('stock', [12, 4031], [0, 250]);
const [row] = await search.get([4031]);
console.log(row.$index);
