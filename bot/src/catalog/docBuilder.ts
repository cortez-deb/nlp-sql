/**
 * catalog/docBuilder.ts
 *
 * Converts an EnrichedTable (from the nlsql library) into the plain-text
 * documents stored in `catalog_items` and later indexed by BM25 + vector.
 *
 * Two kinds of document are produced per table:
 *   - 'table' — the table-level document (used as the primary retrieval unit)
 *   - 'column' — one document per column (higher precision for narrow queries)
 *
 * The spec keeps this simple: only column-level docs are optionally produced
 * (controlled by `includeColumnDocs` flag). The table-level doc always includes
 * all column names + descriptions so that a single BM25 hit can match any
 * column term.
 *
 * PII columns (those filtered out by SchemaEnricher) never appear in the
 * enriched schema, so docBuilder cannot accidentally index them.
 */

import type { EnrichedTable } from 'nlsql';

export interface CatalogDoc {
  /** 'table' or 'column' */
  kind: 'table' | 'column';
  /** technical table name */
  tableName: string;
  /** technical column name, only set when kind === 'column' */
  columnName?: string;
  /**
   * Short display name (business name or column label).
   * This is stored in `name_text` and tokenised for BM25 name matching.
   */
  nameText: string;
  /**
   * Longer descriptive document tokenised by BM25 and embedded.
   * Concatenates description, useCases, synonyms, and sample values.
   */
  docText: string;
  /**
   * JSON-serialised FK list from the table — stored so the retriever can
   * suggest join paths without an extra DB round-trip.
   */
  fksJson?: string;
  /**
   * SHA-1 / xxhash of the source content. Used to skip unchanged rows during
   * incremental sync. This implementation uses a simple deterministic string
   * hash (not crypto-strength) — we only need change detection, not security.
   */
  contentHash: string;
  /**
   * The enrichedAt + schemaHash from EnrichedTable. Lets the sync script
   * skip rows whose underlying raw schema hasn't changed.
   */
  schemaHash: string;
}

/**
 * Build a deterministic, collision-resistant content hash from arbitrary text.
 * Uses a modified djb2 + FNV-style mix to keep it dependency-free.
 */
function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = (Math.imul(h1 ^ c, 0x9e3779b9) >>> 0);
    h2 = (Math.imul(h2 ^ c, 0x85ebca77) >>> 0);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0'));
}

function truncate(s: string, maxLen: number): string {
  return s.length <= maxLen ? s : s.slice(0, maxLen - 3) + '…';
}

/**
 * Split an identifier on underscores, camelCase boundaries and digit runs.
 * `order_items2`, `orderItems2` -> `order items 2`.
 */
export function splitIdentifier(id: string): string {
  return id
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .replace(/[_\W]+/g, ' ')
    .trim()
    .toLowerCase();
}

/** name_text: readable label, split identifier and raw identifier. */
function buildNameText(label: string, rawName: string, extra = ''): string {
  return [label, splitIdentifier(rawName), rawName, extra]
    .filter(Boolean)
    .join(' ');
}

/**
 * Build catalog documents from one enriched table.
 *
 * @param table            Enriched table from the nlsql library.
 * @param includeColumnDocs If true, emit one 'column' doc per column in addition
 *                         to the 'table' doc. Default: false.
 * @param maxDocChars      Soft character limit per doc. Default: 2000.
 */
export function buildDocsForTable(
  table: EnrichedTable,
  includeColumnDocs = true,
  maxDocChars = 2000
): CatalogDoc[] {
  const docs: CatalogDoc[] = [];

  // ── Table-level document ─────────────────────────────────────────────────
  const tableParts = [
    table.description,
    table.useCases.length > 0 ? 'Use cases: ' + table.useCases.join('; ') : '',
    table.synonyms.length > 0 ? 'Also known as: ' + table.synonyms.join(', ') : '',
    table.columns.length > 0
      ? 'Columns: ' +
        table.columns
          .map((c) => `${c.businessLabel} (${c.name}): ${c.description}`)
          .join('. ')
      : '',
    table.foreignKeys.length > 0
      ? 'References: ' +
        table.foreignKeys
          .map((fk) => `${fk.columnName} → ${fk.referencedTable}.${fk.referencedColumn}`)
          .join(', ')
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  const tableDocText = truncate(tableParts, maxDocChars);
  const tableFksJson =
    table.foreignKeys.length > 0 ? JSON.stringify(table.foreignKeys) : undefined;

  const tableNameText = buildNameText(
    table.businessName,
    table.tableName,
    table.synonyms.join(' ')
  );
  docs.push({
    kind: 'table',
    tableName: table.tableName,
    nameText: tableNameText,
    docText: tableDocText,
    fksJson: tableFksJson,
    contentHash: contentHash(`${table.tableName}|${tableNameText}|${tableDocText}`),
    schemaHash: table.schemaHash,
  });

  // ── Column-level documents ───────────────────────────────────────────────
  if (includeColumnDocs) {
    for (const col of table.columns) {
      const colParts = [
        col.description,
        col.synonyms.length > 0 ? 'Also: ' + col.synonyms.join(', ') : '',
        col.exampleQuestions.length > 0
          ? 'Example questions: ' + col.exampleQuestions.join('; ')
          : '',
        col.sampleValues ? 'Sample values: ' + col.sampleValues : '',
      ]
        .filter(Boolean)
        .join(' ');

      const colDocText = truncate(
        `Column ${col.name} in table ${table.tableName}. ${colParts}`,
        maxDocChars
      );

      docs.push({
        kind: 'column',
        tableName: table.tableName,
        columnName: col.name,
        nameText: buildNameText(
          `${table.businessName} ${col.businessLabel}`,
          col.name,
          col.synonyms.join(' ')
        ),
        docText: colDocText,
        contentHash: contentHash(`${table.tableName}.${col.name}|${colDocText}`),
        schemaHash: table.schemaHash,
      });
    }
  }

  return docs;
}

/**
 * Build catalog documents for all enriched tables.
 * Convenience wrapper around `buildDocsForTable`.
 */
export function buildDocs(
  tables: EnrichedTable[],
  includeColumnDocs = true
): CatalogDoc[] {
  return tables.flatMap((t) => buildDocsForTable(t, includeColumnDocs));
}
