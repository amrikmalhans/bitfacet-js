// Encode a catalog at build time, or when a browser app loads JSON instead of a shard.
import { MAGIC, align, codeWidth, type ColumnHeader, type Header } from './format.ts';
import type { EnumValue, Row, Schema } from './schema.ts';
import { checkFieldNames, isEnumValue, sortDictionary } from './values.ts';

/** A row's own value for a field; inherited properties ("constructor") are not values. */
const valueOf = (row: Row, name: string) => (Object.hasOwn(row, name) ? row[name] : undefined);

export function encode(rows: readonly Row[], schema: Schema): Uint8Array<ArrayBuffer> {
  checkFieldNames(schema.fields.map(f => f.name));
  const n = rows.length;
  const enc = new TextEncoder();
  const fields: ColumnHeader[] = [];
  const chunks: { offset: number; data: ArrayBufferView }[] = [];
  let cursor = 0;
  const place = (data: ArrayBufferView) => {
    const offset = cursor;
    chunks.push({ offset, data });
    cursor = align(cursor + data.byteLength);
    return offset;
  };

  for (const spec of schema.fields) {
    const name = spec.name;
    if (spec.type === 'enum') {
      const seen = new Set<EnumValue>();
      for (let i = 0; i < n; i++) {
        const v = valueOf(rows[i], name);
        if (!isEnumValue(v)) throw new Error(`bitfacet: row ${i} needs a string or finite number for enum field "${name}" (got ${String(v)})`);
        seen.add(v);
      }
      const dict = sortDictionary(seen, spec.order);
      const index = new Map(dict.map((v, i) => [v, i]));
      const width = codeWidth(dict.length);
      const codes = width === 'u8' ? new Uint8Array(n) : width === 'u16' ? new Uint16Array(n) : new Uint32Array(n);
      for (let i = 0; i < n; i++) codes[i] = index.get(valueOf(rows[i], name) as EnumValue)!;
      fields.push({ name, type: 'enum', label: spec.label, dict, width, offset: place(codes), length: n });
    } else if (spec.type === 'number') {
      const precision = spec.precision ?? 'f32';
      const col = precision === 'f64' ? new Float64Array(n) : new Float32Array(n);
      // Missing values are NaN. The bounds cover finite values (JSON can't hold infinities);
      // both are null when there are none.
      let min = Infinity, max = -Infinity;
      for (let i = 0; i < n; i++) {
        const raw = valueOf(rows[i], name);
        col[i] = raw === null || raw === undefined ? NaN : Number(raw);
        const x = col[i];
        if (Number.isFinite(x)) { if (x < min) min = x; if (x > max) max = x; }
      }
      const some = min <= max;
      fields.push({ name, type: 'number', label: spec.label, unit: spec.unit, precision, offset: place(col), length: n, min: some ? min : null, max: some ? max : null });
    } else {
      const parts: Uint8Array[] = [];
      const offsets = new Uint32Array(n + 1);
      let total = 0;
      for (let i = 0; i < n; i++) {
        const raw = valueOf(rows[i], name);
        const bytes = enc.encode(raw === null || raw === undefined ? '' : String(raw));
        parts.push(bytes);
        total += bytes.byteLength;
        offsets[i + 1] = total;
      }
      const bytes = new Uint8Array(total);
      let at = 0;
      for (const p of parts) { bytes.set(p, at); at += p.byteLength; }
      fields.push({ name, type: 'string', label: spec.label, search: spec.search, offsets: place(offsets), bytes: place(bytes), byteLength: total });
    }
  }

  const header: Header = { version: 1, rows: n, fields };
  const headerBytes = enc.encode(JSON.stringify(header));
  const dataStart = align(8 + headerBytes.byteLength);
  const out = new Uint8Array(dataStart + cursor);
  out.set([...MAGIC].map(c => c.charCodeAt(0)), 0);
  new DataView(out.buffer).setUint32(4, headerBytes.byteLength, true);
  out.set(headerBytes, 8);
  for (const { offset, data } of chunks) out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), dataStart + offset);
  return out;
}
