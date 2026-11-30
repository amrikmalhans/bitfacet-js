/**
 * A seeded synthetic fastener catalog for tests and benchmarks: 9 enum facets, 3 numbers and
 * a part number. Shaped like the real thing (a dozen specs, values correlated, a few gaps).
 */
import type { Row, Schema } from '../src/schema.ts';

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const schema: Schema = {
  fields: [
    { name: 'part', type: 'string', search: true },
    { name: 'category', type: 'enum' },
    { name: 'thread', type: 'enum' },
    { name: 'length', type: 'enum' },
    { name: 'material', type: 'enum' },
    { name: 'finish', type: 'enum' },
    { name: 'head', type: 'enum' },
    { name: 'drive', type: 'enum' },
    { name: 'standard', type: 'enum' },
    { name: 'grade', type: 'enum' },
    { name: 'price', type: 'number', unit: 'USD' },
    { name: 'weight', type: 'number', unit: 'g' },
    { name: 'torque', type: 'number', unit: 'N·m' },
  ],
};

export const values = {
  category: ['Socket head screw', 'Hex bolt', 'Button head screw', 'Flat head screw', 'Set screw', 'Shoulder screw', 'Thumb screw', 'Stud'],
  thread: ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M14', 'M16', 'M20'],
  length: [4, 5, 6, 8, 10, 12, 16, 20, 25, 30, 35, 40, 50, 60, 80],
  material: ['Alloy steel', 'A2 stainless', 'A4 stainless', 'Brass', 'Titanium'],
  finish: ['Black oxide', 'Zinc plated', 'Plain', 'Passivated'],
  head: ['Cylindrical', 'Hex', 'Button', 'Countersunk'],
  drive: ['Hex socket', 'Torx', 'Slotted'],
  standard: ['ISO 4762', 'DIN 912', 'ISO 7380', 'ISO 10642', 'DIN 933', 'ISO 4026'],
  grade: ['8.8', '10.9', '12.9'],
};

const pick = <T,>(r: () => number, xs: readonly T[]) => xs[Math.floor(r() * xs.length)];

export function makeRows(n: number, seed = 1): Row[] {
  const r = rng(seed);
  // oxlint-disable-next-line unicorn/no-new-array -- Reserve one slot per fixture row.
  const rows: Row[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const t = Math.floor(Math.pow(r(), 1.4) * values.thread.length); // small threads are more common
    const thread = values.thread[t];
    const length = pick(r, values.length);
    const material = pick(r, values.material);
    const priceBase = { 'Alloy steel': 0.08, 'A2 stainless': 0.14, 'A4 stainless': 0.2, Brass: 0.25, Titanium: 1.9 }[material]!;
    const d = parseFloat(thread.slice(1));
    rows[i] = {
      part: `${91000 + (i % 9000)}A${String(i).padStart(7, '0')}`,
      category: pick(r, values.category),
      thread,
      length,
      material,
      finish: pick(r, values.finish),
      head: pick(r, values.head),
      drive: pick(r, values.drive),
      standard: pick(r, values.standard),
      grade: pick(r, values.grade),
      price: r() < 0.01 ? null : Math.round(priceBase * d * length * (0.8 + r() * 0.4)) / 100 + 0.05,
      weight: Math.round(d * d * length * 0.0062 * 100) / 100,
      torque: Math.round(0.2 * d * d * d * (1 + t / 20) * 10) / 10,
    };
  }
  return rows;
}
