// SQL helpers for D1's limit of 100 bound parameters per statement. `inArray()` binds one
// parameter per value, so a list of 150 report ids would be refused.
import { sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

/** D1 refuses a statement that binds more parameters than this. */
const MAX_PARAMETERS = 100;

/**
 * `column IN (…values)` for a list of any length: the values are bound as one JSON array and
 * unpacked by `json_each`. An empty list matches nothing.
 */
export function inList(column: SQLiteColumn | SQL, values: readonly (string | number)[]): SQL {
  if (values.length === 0) return sql`false`;
  return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/**
 * Splits rows for a multi-row insert into chunks that each bind at most 100 parameters.
 * `columnsPerRow` is how many parameters one row binds. drizzle binds every column that has a
 * default in TypeScript (`.default(value)` or `$defaultFn`) even when the row leaves it out, so
 * the table's column count is the safe value.
 */
export function chunkRows<T>(rows: readonly T[], columnsPerRow: number): T[][] {
  if (!Number.isInteger(columnsPerRow) || columnsPerRow < 1 || columnsPerRow > MAX_PARAMETERS) {
    throw new RangeError(`columnsPerRow must be an integer from 1 to ${MAX_PARAMETERS}, got ${columnsPerRow}.`);
  }
  const size = Math.floor(MAX_PARAMETERS / columnsPerRow);
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
  return chunks;
}
