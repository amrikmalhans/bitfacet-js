/**
 * A schema says how each field of a row is stored and what you can do with it.
 *
 *  - `enum`   A value from a set (thread "M4", material "A2", length 20): a string or a
 *             finite number. Stored as a dictionary code. Filter by picking values; counts
 *             are returned per value.
 *  - `number` A measurement (price, torque). Stored as float; missing values are NaN and come
 *             back as null. Filter by `{ min, max }`; min/max of the matching rows are returned
 *             so a slider can show what's left.
 *  - `string` Free text such as a part number or title. Stored, returned with rows, and
 *             optionally searchable by prefix. Not a facet.
 *
 * Field names must be unique and can't be `$index` (every returned row carries its row number
 * there) or `__proto__`.
 */
export type FieldSpec =
  /** `order` lists values in display order (e.g. Short, Medium, Long); others follow, sorted naturally. */
  | { readonly name: string; readonly type: 'enum'; readonly label?: string; readonly order?: readonly EnumValue[] }
  | { readonly name: string; readonly type: 'number'; readonly label?: string; readonly unit?: string; readonly precision?: 'f32' | 'f64' }
  | { readonly name: string; readonly type: 'string'; readonly label?: string; readonly search?: boolean };

export type Schema = { readonly fields: readonly FieldSpec[] };

export type EnumValue = string | number;
export type Row = Record<string, EnumValue | null | undefined>;

/**
 * Filters, keyed by field name. Enum: any of these values (OR). An exact value wins; a numeric
 * string also finds the number (and a number its string) when there's no exact match. Number:
 * inclusive range; a missing bound is open, NaN is an error.
 */
export type Filters = { [field: string]: EnumValue[] | { min?: number; max?: number } | undefined };

export type Query = {
  filters?: Filters;
  /**
   * Prefix match on a `string` field marked `search: true`. ASCII letters match regardless of
   * case; every other character must match exactly ("é" doesn't find "É").
   */
  search?: { field: string; prefix: string };
  /**
   * Sort by any field. Strings sort by Unicode code point with ASCII letters case-folded;
   * enums by dictionary order; numbers ascending with missing values last. Ties keep row
   * order. `desc` reverses the whole order.
   */
  sort?: { field: string; dir?: 'asc' | 'desc' };
  /** Rows to skip. Default 0. Negative values clamp to 0; fractions are truncated. */
  offset?: number;
  /** Rows to return. Default 50; clamped and truncated like offset. Counts ignore pagination. */
  limit?: number;
  /** Which facets to count. Default: every enum and number field. */
  facets?: readonly string[];
};

/** `values` is the field's dictionary (shared and frozen); `counts` lines up with it. */
export type EnumFacet = { type: 'enum'; field: string; values: readonly EnumValue[]; counts: Uint32Array };
/** `min` and `max` are NaN when `count` is 0. */
export type NumberFacet = { type: 'number'; field: string; count: number; min: number; max: number };
export type Facet = EnumFacet | NumberFacet;

export type Result = {
  total: number;
  /** Row number in the catalog plus the decoded fields, for the requested page only. */
  rows: (Row & { $index: number })[];
  facets: Record<string, Facet>;
  /** Milliseconds spent computing this result (excludes message passing). */
  ms: number;
};

export type MetaField =
  | { readonly name: string; readonly type: 'enum'; readonly label?: string; readonly values: readonly EnumValue[] }
  /**
   * `min`/`max`: the finite values' bounds when the catalog was loaded (undefined when there
   * are none). They don't follow `update()`; a query's number facet does.
   */
  | { readonly name: string; readonly type: 'number'; readonly label?: string; readonly unit?: string; readonly min?: number; readonly max?: number }
  | { readonly name: string; readonly type: 'string'; readonly label?: string; readonly search: boolean };

/** What the engine knows up front, so a UI can render facet labels before the first query. */
export type Meta = { readonly rows: number; readonly fields: readonly MetaField[] };

/** The common surface of the fast engine and the naive baseline, so either can be swapped in. */
export interface SearchEngine {
  readonly meta: Meta;
  query(q?: Query): Result;
  /** Rows by catalog row number. Throws a RangeError unless every number names a row. */
  get(indices: readonly number[]): (Row & { $index: number })[];
  /**
   * Overwrite a number field for some rows, e.g. live stock levels. Throws a RangeError unless
   * every row number names a row. The field's sort index is rebuilt on its next use and cached
   * filters on it are dropped; nothing else is touched.
   */
  update(field: string, rows: ArrayLike<number>, values: ArrayLike<number>): void;
}
