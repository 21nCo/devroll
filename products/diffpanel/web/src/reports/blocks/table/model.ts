import type { ReportBlock } from "diffpanel";
import { HTML_LOSSY, unitHex } from "../../model";

// The table block's model: sorting and filtering as plain functions, so the component only holds state.

export type TableBlock = Extract<ReportBlock, { type: "table" }>;
export type TableRow = TableBlock["rows"][number];
export type SortKind = NonNullable<TableBlock["columns"][number]["sort"]>;
export type SortDir = "asc" | "desc";
export interface TableSort { readonly column: number; readonly dir: SortDir }

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const SEPARATOR = /[,_ \u00a0\u2009\u202f]/g;
const NUMBER = /[-+]?(?:\d+(?:[,_ \u00a0\u2009\u202f]\d{3}(?!\d))*(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?/i;

/**
 * The first number in a cell such as "1,204", "-3.5%", ".5 s", "12 ms" or "−2" (a typographic minus); undefined when
 * the cell has none, so it sorts as empty. Inside the number's integer part a separator (comma, underscore or space)
 * counts only before a group of three digits, so "1 204" reads as 1204 and "12, 14" as 12.
 */
export function parseNumber(cell: string): number | undefined {
  const match = NUMBER.exec(cell.replace(/\u2212/g, "-"));
  if (!match) return undefined;
  const value = Number(match[0].replace(SEPARATOR, ""));
  return Number.isFinite(value) ? value : undefined;
}

/**
 * A cell's sort key, or undefined when it is empty. `number` columns use the row's `sort` entry when it is given and
 * the number in the cell otherwise; `text` columns use the cell's text.
 */
export function sortKey(row: TableRow, column: number, kind: SortKind): number | string | undefined {
  const cell = row.cells[column] ?? "";
  if (kind === "number") return row.sort?.[column] ?? parseNumber(cell);
  const text = cell.trim();
  return text === "" ? undefined : text;
}

/** Whether a row has a cell holding `query`, ignoring case. A blank query matches every row. */
export function matchesFilter(row: TableRow, query: string): boolean {
  const needle = fold(query.trim());
  return needle === "" || row.cells.some((cell) => fold(cell).includes(needle));
}

/**
 * Text without case for matching: lower-casing first turns the capital "ẞ" into "ß", upper-casing then folds "ß" to
 * "ss", and final sigma (which lower-casing produces at the end of a word) counts as sigma, so "Σ" matches "ΟΣ".
 */
const fold = (text: string): string => text.toLowerCase().toUpperCase().toLowerCase().replace(/\u03c2/g, "\u03c3");

/**
 * The rows in display order: sorted by the column when there is one, ties kept in the agent's order, and empty values
 * last in both directions. The input is not changed.
 */
export function sortRows(table: TableBlock, requested: TableSort | undefined): TableRow[] {
  const rows = [...table.rows];
  const sort = activeSort(table, requested);
  const kind = sort === undefined ? undefined : table.columns[sort.column]?.sort;
  if (sort === undefined || kind === undefined) return rows;
  const sign = sort.dir === "asc" ? 1 : -1;
  const keys = new Map(rows.map((row) => [row, sortKey(row, sort.column, kind)]));
  return rows.sort((a, b) => {
    const x = keys.get(a), y = keys.get(b);
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
    const order = typeof x === "number" && typeof y === "number" ? x - y : collator.compare(String(x), String(y));
    return order * sign;
  });
}

/** What makes a table the same one across revisions: its id, or its title and column labels when it has none. */
export function tableKey(table: TableBlock): string {
  return JSON.stringify(table.id ?? [table.title, ...table.columns.map((column) => column.label)]);
}

/** Columns have no ids. Same-label positions help detect a shift independently of other columns' sort types. */
export function sortableColumnKey(table: TableBlock, index: number): string | undefined {
  const column = table.columns[index];
  if (!column?.sort) return undefined;
  const positions = table.columns.flatMap(({ label }, position) => label === column.label ? [position] : []);
  return JSON.stringify([column.label, column.sort, positions]);
}

/** The sort still in force: none once a revision makes its column unsortable or removes it. */
export function activeSort(table: TableBlock, sort: TableSort | undefined): TableSort | undefined {
  return sort !== undefined && table.columns[sort.column]?.sort !== undefined ? sort : undefined;
}

/** The next sort after a click on a column: a new column starts high-first for numbers and A to Z for text. */
export function nextSort(table: TableBlock, current: TableSort | undefined, column: number): TableSort {
  const active = activeSort(table, current);
  if (active?.column === column) return { column, dir: active.dir === "asc" ? "desc" : "asc" };
  return { column, dir: table.columns[column]?.sort === "number" ? "desc" : "asc" };
}

/**
 * The value a static HTML export sorts a cell by: the number for number columns, else the cell's text. A text
 * column's key writes a backslash, and each character a saved HTML file would read back as another, as "\u" and four
 * hex digits; export/inline-script.js reads them back.
 */
export function exportValue(row: TableRow, column: number, kind: SortKind | undefined): string {
  if (kind !== "number") {
    const cell = row.cells[column] ?? "";
    return kind === "text" ? cell.replaceAll("\\", "\\u005c").replace(HTML_LOSSY, (unit) => `\\u${unitHex(unit)}`) : cell;
  }
  const key = sortKey(row, column, kind);
  return key === undefined ? "" : String(key);
}
