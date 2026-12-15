import { z } from 'zod';
import { query } from './db.js';

// Query strings must be a single decimal integer. Number coercion would also
// accept arrays, empty strings, hexadecimal values and exponent notation.
export function queryInteger(max) {
  return z.union([z.string().regex(/^[1-9]\d*$/).transform(Number), z.number()])
    .pipe(z.number().int().min(1).max(max));
}
export const pageNumber = queryInteger(2147483647).default(1);

export async function pageTotal(rows, page, source, where, params) {
  if (rows.length || page === 1) return rows[0]?.total || 0;
  // The last page may have disappeared after deletes or a changed filter.
  // Keep the real count so clients can navigate back to a valid page.
  const condition = Array.isArray(where) ? where.join(' AND ') : where;
  const { rows: [count] } = await query(
    `SELECT count(*)::int AS total FROM ${source} WHERE ${condition || '1=1'}`, params.slice(0, -2)
  );
  return count.total;
}
