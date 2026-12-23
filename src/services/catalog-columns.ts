import { serializedBytes } from '../utils/serialized-bytes';

type Row = Record<string, unknown>;
type Cell = string | number | string[] | boolean;
type Column = string | { same: Cell } | (Cell | null)[];

const MOVIE = ['accountId', 'streamId', 'name', 'poster', 'rating', 'categoryId', 'containerExtension'];
const SERIES = ['accountId', 'seriesId', 'name', 'poster', 'rating', 'categoryId'];
const OPTIONAL = ['addedAt', 'year', 'genre', 'backdrop', 'categoryIds', 'isAdult'];
const SEPARATOR = '|';

function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCell(field: string, value: unknown): value is Cell {
  if (field === 'isAdult') return typeof value === 'boolean';
  if (field === 'categoryIds') return Array.isArray(value) && value.every(id => typeof id === 'string');
  return field === 'addedAt' || field === 'year'
    ? typeof value === 'number' && Number.isFinite(value)
    : typeof value === 'string';
}

function hasOnlyCatalogFields(rows: unknown[], required: string[]): rows is Row[] {
  for (const row of rows) {
    if (!isRow(row)) return false;
    for (const field in row) {
      if (!required.includes(field) && !OPTIONAL.includes(field)) return false;
    }
  }
  return true;
}

// A missing optional field is a hole in its column. Explicit null, undefined
// and unknown fields keep the original object block instead of losing data.
function collectColumns(rows: unknown[], movie: boolean): Record<string, Column> | null {
  const required = movie ? MOVIE : SERIES;
  if (!hasOnlyCatalogFields(rows, required)) return null;
  const columns: Record<string, Column> = {};
  for (const field of required.concat(OPTIONAL)) {
    const optional = OPTIONAL.includes(field);
    let first: Cell | null = null;
    let values: (Cell | null)[] | undefined;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const raw = row[field];
      let value: Cell | null;
      if (isCell(field, raw)) value = raw;
      else if (optional && !Object.prototype.hasOwnProperty.call(row, field)) value = null;
      else return null;
      if (i === 0) first = value;
      if (!values) {
        if (value === first) continue;
        values = new Array<Cell | null>(rows.length).fill(first, 0, i);
      }
      values[i] = value;
    }
    if (values) columns[field] = values;
    else if (first !== null) columns[field] = { same: first };
  }
  return columns;
}

function joinable(column: Column): column is string[] {
  return Array.isArray(column) && column.every(value => typeof value === 'string' && !value.includes(SEPARATOR));
}

export function catalogBlockBytes(rows: unknown[], movie: boolean): number {
  const columns = collectColumns(rows, movie);
  if (!columns) return serializedBytes({ items: rows });
  let bytes = serializedBytes({ columns, count: rows.length });
  // Joining replaces commas with one-byte separators and removes two quotes
  // per string plus the brackets, keeping one pair of quotes around the result.
  for (const field of Object.keys(columns)) {
    if (joinable(columns[field])) bytes -= 2 * rows.length;
  }
  return bytes;
}

export function packCatalogBlock(rows: unknown[], movie: boolean) {
  const columns = collectColumns(rows, movie);
  if (!columns) return { items: rows };
  for (const field of Object.keys(columns)) {
    const column = columns[field];
    if (joinable(column)) columns[field] = column.join(SEPARATOR);
  }
  return { columns, count: rows.length };
}

export function unpackCatalogColumns(columns: unknown, count: number, movie: boolean): Row[] | null {
  if (!isRow(columns)) return null;
  const required = movie ? MOVIE : SERIES;
  const fields = Object.keys(columns);
  if (!required.every(field => fields.includes(field))) return null;
  const rows = new Array<Row>(count);
  for (let i = 0; i < count; i++) rows[i] = {};
  for (const field of fields) {
    const optional = OPTIONAL.includes(field);
    if (!optional && !required.includes(field)) return null;
    const column = columns[field];
    if (isRow(column)) {
      if (!isCell(field, column.same)) return null;
      for (let i = 0; i < count; i++) rows[i][field] = column.same;
      continue;
    }
    const cells = typeof column === 'string' ? column.split(SEPARATOR, count + 1) : column;
    if (!Array.isArray(cells) || cells.length !== count) return null;
    for (let i = 0; i < count; i++) {
      const value: unknown = cells[i];
      if (value === null && optional) continue;
      if (!isCell(field, value)) return null;
      rows[i][field] = value;
    }
  }
  return rows;
}
