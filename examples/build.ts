// The README's "build the file" example. Type-checked by `pnpm run typecheck`.
import { writeFileSync } from 'node:fs';
import type { Row, Schema } from 'bitfacet';
import { encode } from 'bitfacet/encode';

declare const rows: Row[];

const schema = {
  fields: [
    { name: 'part', type: 'string', search: true },
    { name: 'thread', type: 'enum' },
    { name: 'length', type: 'enum' },
    { name: 'material', type: 'enum' },
    { name: 'price', type: 'number', unit: 'USD' },
  ],
} satisfies Schema;

writeFileSync('public/screws.bfc', encode(rows, schema));
