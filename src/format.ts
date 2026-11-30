/**
 * The shard format: one self-describing binary file per catalog (or per category).
 *
 *   bytes 0..3   "BFC1"
 *   bytes 4..7   header length H (u32, little endian)
 *   bytes 8..8+H header, UTF-8 JSON: row count, and for each field its type, dictionary and
 *                where its column sits
 *   then         the columns, each starting on an 8-byte boundary
 *
 * Columns are plain typed arrays, so loading is "make a view over the bytes": no parsing and
 * no per-row objects. Enum columns hold dictionary codes (u8/u16/u32 by dictionary size);
 * number columns are f32 or f64; string columns are a u32 offsets array plus UTF-8 bytes.
 *
 * A shard is untrusted input (it usually comes from a CDN), so `readShard` checks every part
 * of the header and every column against the bytes it was given before reading anything.
 */
import type { EnumValue } from './schema.ts';
import { checkFieldNames, indexDictionary, isEnumValue, type DictionaryIndex } from './values.ts';

export const MAGIC = 'BFC1';
export const ALIGN = 8;

export type CodeWidth = 'u8' | 'u16' | 'u32';

export type ColumnHeader =
  | { name: string; type: 'enum'; label?: string; dict: EnumValue[]; width: CodeWidth; offset: number; length: number }
  /** `min`/`max` are null when the column has no values. */
  | { name: string; type: 'number'; label?: string; unit?: string; precision: 'f32' | 'f64'; offset: number; length: number; min: number | null; max: number | null }
  | { name: string; type: 'string'; label?: string; search?: boolean; offsets: number; bytes: number; byteLength: number };

export type Header = { version: 1; rows: number; fields: ColumnHeader[] };

export const align = (n: number) => Math.ceil(n / ALIGN) * ALIGN;

export function codeWidth(dictSize: number): CodeWidth {
  return dictSize <= 0xff ? 'u8' : dictSize <= 0xffff ? 'u16' : 'u32';
}

export const BYTES: Record<CodeWidth | 'f32' | 'f64', number> = { u8: 1, u16: 2, u32: 4, f32: 4, f64: 8 };

export type Columns = {
  header: Header;
  enums: Map<string, { dict: readonly EnumValue[]; index: DictionaryIndex; codes: Uint8Array | Uint16Array | Uint32Array }>;
  numbers: Map<string, Float32Array | Float64Array>;
  strings: Map<string, { offsets: Uint32Array; bytes: Uint8Array }>;
};

/** The exact byte window of an ArrayBuffer or any typed array / DataView / Node Buffer. */
export function bytesOf(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('bitfacet: a shard must be an ArrayBuffer or a typed array');
}

const fail = (why: string): never => { throw new Error(`bitfacet: invalid shard: ${why}`); };
const isUint = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 0xffffffff;
const isOptString = (x: unknown) => x === undefined || typeof x === 'string';

/** Check the parsed header's shape. Spans are checked against the bytes separately. */
function checkHeader(h: unknown): Header {
  if (!h || typeof h !== 'object') fail('header is not an object');
  const { version, rows, fields } = h as Record<string, unknown>;
  if (version !== 1) throw new Error(`bitfacet: unsupported shard version ${JSON.stringify(version)}`);
  if (!isUint(rows) || rows > 0x7fffffff) fail('row count');
  if (!Array.isArray(fields)) fail('fields is not a list');
  checkFieldNames((fields as { name?: unknown }[]).map(f => (f && typeof f === 'object' ? f.name : undefined)));
  for (const f of fields as Record<string, unknown>[]) {
    const where = `field "${String(f.name)}"`;
    if (!isOptString(f.label)) fail(`${where} label`);
    if (f.type === 'enum') {
      if (!Array.isArray(f.dict) || !f.dict.every(isEnumValue)) fail(`${where} dictionary`);
      const dict = f.dict as EnumValue[];
      if (f.width !== 'u8' && f.width !== 'u16' && f.width !== 'u32') fail(`${where} code width`);
      if (dict.length > 2 ** (8 * BYTES[f.width as CodeWidth])) fail(`${where} dictionary is too big for ${String(f.width)}`);
      if (!isUint(f.offset) || f.length !== rows) fail(`${where} column`);
    } else if (f.type === 'number') {
      if (f.precision !== 'f32' && f.precision !== 'f64') fail(`${where} precision`);
      if (!isOptString(f.unit)) fail(`${where} unit`);
      for (const b of [f.min, f.max]) if (b !== null && b !== undefined && (typeof b !== 'number' || !Number.isFinite(b))) fail(`${where} bounds`);
      if (!isUint(f.offset) || f.length !== rows) fail(`${where} column`);
    } else if (f.type === 'string') {
      if (f.search !== undefined && typeof f.search !== 'boolean') fail(`${where} search flag`);
      if (!isUint(f.offsets) || !isUint(f.bytes) || !isUint(f.byteLength)) fail(`${where} columns`);
    } else fail(`${where} has unknown type ${JSON.stringify(f.type)}`);
  }
  return h as Header;
}

/**
 * Read a shard. Columns are typed-array views over the input (no copy), unless the input
 * doesn't start on an 8-byte boundary, in which case it's copied once. Nothing here writes to
 * the input; an engine that updates a column copies that column first.
 */
export function readShard(input: ArrayBuffer | ArrayBufferView, checkBudget?: (header: Header) => void): Columns {
  let u8 = bytesOf(input);
  if (u8.byteOffset % ALIGN !== 0) u8 = new Uint8Array(u8); // a real copy, at offset 0
  const size = u8.byteLength;
  if (size < 8) fail('too short');
  const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (magic !== MAGIC) throw new Error(`bitfacet: not a shard (magic ${JSON.stringify(magic)})`);
  const headerLength = new DataView(u8.buffer, u8.byteOffset, size).getUint32(4, true);
  if (8 + headerLength > size) fail('header runs past the end of the file');
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(u8.subarray(8, 8 + headerLength))); }
  catch { fail('header is not JSON'); }
  const header = checkHeader(parsed);
  checkBudget?.(header);
  const { rows } = header;
  const data = align(8 + headerLength);
  if (data > size) fail('truncated header padding');

  // Every column must sit inside the file, aligned, and not overlap another.
  const spans: [number, number, string][] = [];
  const span = (offset: number, bytes: number, what: string) => {
    const start = data + offset, end = start + bytes;
    if (offset % ALIGN !== 0) fail(`${what} is not 8-byte aligned`);
    if (!Number.isSafeInteger(end) || end > size) fail(`${what} runs past the end of the file`);
    if (bytes > 0) spans.push([start, end, what]);
  };
  for (const f of header.fields) {
    if (f.type === 'string') {
      span(f.offsets, (rows + 1) * 4, `"${f.name}" offsets`);
      span(f.bytes, f.byteLength, `"${f.name}" text`);
    } else {
      const width = f.type === 'enum' ? f.width : f.precision;
      span(f.offset, rows * BYTES[width], `"${f.name}" values`);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++) if (spans[i][0] < spans[i - 1][1]) fail(`${spans[i][2]} overlaps ${spans[i - 1][2]}`);

  const base = u8.byteOffset + data;
  const buf = u8.buffer as ArrayBuffer;
  const cols: Columns = { header, enums: new Map(), numbers: new Map(), strings: new Map() };
  for (const f of header.fields) {
    if (f.type === 'enum') {
      const C = f.width === 'u8' ? Uint8Array : f.width === 'u16' ? Uint16Array : Uint32Array;
      const codes = new C(buf, base + f.offset, rows);
      const n = f.dict.length;
      for (let i = 0; i < rows; i++) if (codes[i] >= n) fail(`"${f.name}" row ${i} has code ${codes[i]} of ${n}`);
      cols.enums.set(f.name, { dict: Object.freeze(f.dict), index: indexDictionary(f.dict, f.name), codes });
    } else if (f.type === 'number') {
      const C = f.precision === 'f64' ? Float64Array : Float32Array;
      const values = new C(buf, base + f.offset, rows);
      let min = Infinity, max = -Infinity;
      for (const value of values) {
        if (!Number.isFinite(value)) continue;
        if (value < min) min = value;
        if (value > max) max = value;
      }
      const low = min <= max ? min : null, high = min <= max ? max : null;
      // Early encoders wrote 0/0 for zero rows and JSON null for infinite bounds.
      const legacyEmpty = rows === 0 && f.min === 0 && f.max === 0;
      if (!legacyEmpty && ((f.min != null && f.min !== low) || (f.max != null && f.max !== high))) {
        fail(`"${f.name}" bounds disagree with its values`);
      }
      f.min = low;
      f.max = high;
      cols.numbers.set(f.name, values);
    } else {
      const offsets = new Uint32Array(buf, base + f.offsets, rows + 1);
      const bytes = new Uint8Array(buf, base + f.bytes, f.byteLength);
      if (offsets[0] !== 0 || offsets[rows] !== f.byteLength) fail(`"${f.name}" offsets don't cover the text`);
      for (let i = 0; i < rows; i++) if (offsets[i] > offsets[i + 1]) fail(`"${f.name}" offsets go backwards at row ${i}`);
      // A valid byte stream can still contain a row boundary inside a multibyte character.
      for (let i = 1; i < rows; i++) {
        if ((bytes[offsets[i]] & 0xc0) === 0x80) fail(`"${f.name}" row ${i} splits a UTF-8 character`);
      }
      // Bound the temporary decoded string even for very large text columns.
      const decoder = new TextDecoder('utf-8', { fatal: true });
      try {
        for (let at = 0; at < bytes.length; at += 65536) {
          decoder.decode(bytes.subarray(at, at + 65536), { stream: true });
        }
        decoder.decode();
      } catch { fail(`"${f.name}" contains invalid UTF-8`); }
      cols.strings.set(f.name, { offsets, bytes });
    }
  }
  return cols;
}
