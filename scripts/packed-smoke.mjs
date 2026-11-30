// Executed from a scratch consumer with only the extracted package installed.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createSearch, Engine } from 'bitfacet';
import { encode } from 'bitfacet/encode';
import { NaiveEngine } from 'bitfacet/naive';

const schema = { fields: [
  { name: 'part', type: 'string' },
  { name: 'thread', type: 'enum' },
] };
const rows = [{ part: 'A', thread: 'M4' }, { part: 'B', thread: 'M5' }];
const shard = encode(rows, schema);
const query = { filters: { thread: ['M5'] }, facets: ['thread'] };
const engine = Engine.load(shard);
assert.equal(typeof NaiveEngine, 'function');
const expected = engine.query(query);
assert.equal(expected.total, 1);
assert.equal(expected.rows[0].part, 'B');
assert.deepEqual([...expected.facets.thread.counts], [1, 1]);
for (const source of [{ json: rows, schema }, { shard: gzipSync(shard) }]) {
  const search = await createSearch(source, { worker: false });
  try {
    const actual = await search.query(query);
    assert.deepEqual(actual.rows, expected.rows);
    assert.deepEqual(actual.facets, expected.facets);
  } finally { search.destroy(); }
}
console.log('Packed consumer passed on Node ' + process.version);
