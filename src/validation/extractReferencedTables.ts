/**
 * validation/extractReferencedTables.ts
 *
 * Extracts the real database table names referenced by a SQL query.
 * CTE names are excluded; only names that appear in the provided
 * `knownTables` set (when given) are returned.
 *
 * Does NOT call validate() and has no side-effects on validation behaviour.
 */

import { Parser } from 'node-sql-parser';

const parser = new Parser();

/**
 * Returns the set of real table names referenced by `sql`.
 *
 * - Strips the `select::<db>::` prefix that node-sql-parser adds.
 * - Excludes CTE names (common-table expressions defined in a WITH clause).
 * - When `knownTables` is supplied, only names present in that set are returned
 *   (this lets callers intersect against the enriched schema, which is the
 *   canonical source of truth).
 *
 * Returns an empty array on any parse error — callers must tolerate that.
 */
export function extractReferencedTables(
  sql: string,
  knownTables?: string[]
): string[] {
  if (!sql || sql.trim().length === 0) return [];

  let tableList: string[];
  let ast: any;

  try {
    tableList = parser.tableList(sql, { database: 'MySQL' }) || [];
    ast = parser.parse(sql, { database: 'MySQL' });
  } catch {
    return [];
  }

  // Collect CTE names from the top-level WITH clause so we can exclude them.
  const cteNames = new Set<string>();
  const rawAst = ast?.ast ?? ast;
  const topNode = Array.isArray(rawAst) ? rawAst[0] : rawAst;
  if (topNode?.with && Array.isArray(topNode.with)) {
    for (const cte of topNode.with) {
      const name = cte?.name?.value ?? cte?.name;
      if (typeof name === 'string') {
        cteNames.add(name.toLowerCase());
      }
    }
  }

  const knownSet = knownTables
    ? new Set(knownTables.map((t) => t.toLowerCase()))
    : null;

  const result: string[] = [];
  const seen = new Set<string>();

  for (const entry of tableList) {
    // Entry format from node-sql-parser: "select::<db|null>::<table>"
    const parts = entry.split('::');
    const tablePart =
      parts.length >= 3 ? parts[2] : parts[parts.length - 1];

    if (!tablePart) continue;

    const lower = tablePart.toLowerCase();

    // Exclude CTEs and duplicates
    if (cteNames.has(lower) || seen.has(lower)) continue;
    seen.add(lower);

    // When knownTables provided, intersect
    if (knownSet && !knownSet.has(lower)) continue;

    result.push(tablePart);
  }

  return result;
}
