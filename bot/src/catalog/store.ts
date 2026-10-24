/**
 * catalog/store.ts
 *
 * Postgres access for the catalog. EVERY read and write is filtered by
 * `database_id` and fully parameterized. The query log is owner-scoped via RLS
 * (same `withOwner` pattern as the memory store).
 */

import type { Pool } from 'pg';
import { withOwner } from './pgHelpers';
import type { CatalogDoc } from './docBuilder';

export interface CatalogMeta {
  databaseId: string;
  embeddingModel: string;
  embeddingDim: number;
  lastSyncAt: Date | null;
  lastSyncStatus: string | null;
}

export interface StoredItemState {
  contentHash: string;
  hasEmbedding: boolean;
}

export interface ItemHit {
  id: number;
  kind: 'table' | 'column';
  tableName: string;
  columnName: string | null;
  /** BM25 score or cosine similarity depending on the leg. */
  score: number;
}

export interface QueryLogEntry {
  databaseId: string;
  ownerId: string;
  question: string;
  retrievalMode?: string;
  retrievedTables: string[];
  usedTables: string[];
  attempts: number;
  outcome: string;
}

export const itemKey = (kind: string, table: string, column?: string | null): string =>
  `${kind}|${table}|${column ?? ''}`;

export function toVectorLiteral(v: number[]): string {
  return `[${v.join(',')}]`;
}

export class CatalogStore {
  constructor(private readonly pool: Pool) {}

  // ── meta ────────────────────────────────────────────────────────────────
  async getMeta(databaseId: string): Promise<CatalogMeta | null> {
    const { rows } = await this.pool.query(
      `SELECT database_id, embedding_model, embedding_dim, last_sync_at, last_sync_status
         FROM catalog_meta WHERE database_id = $1`,
      [databaseId]
    );
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      databaseId: r.database_id,
      embeddingModel: r.embedding_model,
      embeddingDim: r.embedding_dim,
      lastSyncAt: r.last_sync_at,
      lastSyncStatus: r.last_sync_status,
    };
  }

  async upsertMeta(
    databaseId: string,
    model: string,
    dim: number,
    status: string
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO catalog_meta (database_id, embedding_model, embedding_dim, last_sync_at, last_sync_status)
       VALUES ($1, $2, $3, now(), $4)
       ON CONFLICT (database_id) DO UPDATE SET
         embedding_model = EXCLUDED.embedding_model,
         embedding_dim = EXCLUDED.embedding_dim,
         last_sync_at = now(),
         last_sync_status = EXCLUDED.last_sync_status`,
      [databaseId, model, dim, status]
    );
  }

  /**
   * Throws when stored model/dim differ from the configured ones.
   * A database with no meta row is fine (first sync).
   */
  async assertEmbeddingCompatible(
    databaseId: string,
    model: string,
    dim: number
  ): Promise<void> {
    const meta = await this.getMeta(databaseId);
    if (meta && (meta.embeddingModel !== model || meta.embeddingDim !== dim)) {
      throw new Error(
        `Catalog was built with embedding model "${meta.embeddingModel}" (${meta.embeddingDim} dims) ` +
          `but config is "${model}" (${dim} dims). Run \`npm run catalog:rebuild\`.`
      );
    }
  }

  // ── items ───────────────────────────────────────────────────────────────
  async listItemStates(databaseId: string): Promise<Map<string, StoredItemState>> {
    const { rows } = await this.pool.query(
      `SELECT kind, table_name, column_name, content_hash, (embedding IS NOT NULL) AS has_emb
         FROM catalog_items WHERE database_id = $1`,
      [databaseId]
    );
    const m = new Map<string, StoredItemState>();
    for (const r of rows) {
      m.set(itemKey(r.kind, r.table_name, r.column_name), {
        contentHash: r.content_hash,
        hasEmbedding: r.has_emb,
      });
    }
    return m;
  }

  /** Upsert one committed batch (idempotent). `embeddings[i]` pairs with `docs[i]`. */
  async upsertItems(
    databaseId: string,
    docs: CatalogDoc[],
    embeddings: (number[] | null)[]
  ): Promise<void> {
    if (docs.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < docs.length; i++) {
        const d = docs[i]!;
        const emb = embeddings[i];
        await client.query(
          `INSERT INTO catalog_items
             (database_id, kind, table_name, column_name, name_text, doc_text, fks_json,
              embedding, content_hash, schema_hash, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::vector,$9,$10, now())
           ON CONFLICT (database_id, kind, table_name, COALESCE(column_name, ''))
           DO UPDATE SET
             name_text = EXCLUDED.name_text,
             doc_text = EXCLUDED.doc_text,
             fks_json = EXCLUDED.fks_json,
             embedding = EXCLUDED.embedding,
             content_hash = EXCLUDED.content_hash,
             schema_hash = EXCLUDED.schema_hash,
             updated_at = now()`,
          [
            databaseId,
            d.kind,
            d.tableName,
            d.columnName ?? null,
            d.nameText,
            d.docText,
            d.fksJson ?? null,
            emb ? toVectorLiteral(emb) : null,
            d.contentHash,
            d.schemaHash,
          ]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** Delete every item whose table is not in `keepTables`. Returns rows deleted. */
  async deleteItemsNotIn(databaseId: string, keepTables: string[]): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM catalog_items
        WHERE database_id = $1 AND NOT (table_name = ANY($2::text[]))`,
      [databaseId, keepTables]
    );
    return res.rowCount ?? 0;
  }

  /** Delete column items of tables whose columns no longer exist. */
  async deleteItemsByKeys(databaseId: string, keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const res = await this.pool.query(
      `DELETE FROM catalog_items
        WHERE database_id = $1
          AND (kind || '|' || table_name || '|' || COALESCE(column_name, '')) = ANY($2::text[])`,
      [databaseId, keys]
    );
    return res.rowCount ?? 0;
  }

  async clearItems(databaseId: string): Promise<void> {
    await this.pool.query('DELETE FROM catalog_items WHERE database_id = $1', [databaseId]);
  }

  async countItems(databaseId: string): Promise<number> {
    const { rows } = await this.pool.query(
      'SELECT count(*)::int AS n FROM catalog_items WHERE database_id = $1',
      [databaseId]
    );
    return rows[0].n;
  }

  /** FK lists of all table rows: table -> parsed foreign keys. */
  async getTableFks(
    databaseId: string
  ): Promise<Map<string, Array<{ columnName: string; referencedTable: string; referencedColumn: string }>>> {
    const { rows } = await this.pool.query(
      `SELECT table_name, fks_json FROM catalog_items
        WHERE database_id = $1 AND kind = 'table'`,
      [databaseId]
    );
    const m = new Map<string, any[]>();
    for (const r of rows) {
      let fks: any[] = [];
      try {
        fks = r.fks_json ? JSON.parse(r.fks_json) : [];
      } catch {
        fks = [];
      }
      m.set(r.table_name, fks);
    }
    return m;
  }

  // ── search legs ─────────────────────────────────────────────────────────
  /**
   * BM25 over name_text and doc_text (pg_search `|||` match-disjunction).
   * name_text gets a x2 boost. Verified against pg_search 0.24.1.
   */
  async bm25Search(databaseId: string, text: string, depth: number): Promise<ItemHit[]> {
    const { rows } = await this.pool.query(
      `SELECT id, kind, table_name, column_name, pdb.score(id) AS score
         FROM catalog_items
        WHERE database_id = $1
          AND (name_text ||| ($2::text)::pdb.boost(2) OR doc_text ||| $2::text)
        ORDER BY score DESC
        LIMIT $3`,
      [databaseId, text, depth]
    );
    return rows.map(toHit);
  }

  /** Exact cosine search; score = cosine similarity. */
  async vectorSearch(
    databaseId: string,
    embedding: number[],
    depth: number
  ): Promise<ItemHit[]> {
    const { rows } = await this.pool.query(
      `SELECT id, kind, table_name, column_name,
              1 - (embedding <=> $2::vector) AS score
         FROM catalog_items
        WHERE database_id = $1 AND embedding IS NOT NULL
        ORDER BY embedding <=> $2::vector
        LIMIT $3`,
      [databaseId, toVectorLiteral(embedding), depth]
    );
    return rows.map(toHit);
  }

  // ── query log (owner scoped) ────────────────────────────────────────────
  async logQuery(e: QueryLogEntry): Promise<void> {
    await withOwner(this.pool, e.ownerId, (c) =>
      c.query(
        `INSERT INTO catalog_query_log
           (database_id, owner_id, question, retrieval_mode, retrieved_tables, used_tables, attempts, outcome)
         VALUES ($1,$2,$3,$4,$5::text[],$6::text[],$7,$8)`,
        [
          e.databaseId,
          e.ownerId,
          e.question,
          e.retrievalMode ?? null,
          e.retrievedTables,
          e.usedTables,
          e.attempts,
          e.outcome,
        ]
      )
    );
  }

  async deleteOwnerLog(databaseId: string, ownerId: string): Promise<number> {
    return withOwner(this.pool, ownerId, async (c) => {
      const r = await c.query(
        'DELETE FROM catalog_query_log WHERE database_id = $1 AND owner_id = $2',
        [databaseId, ownerId]
      );
      return r.rowCount ?? 0;
    });
  }
}

function toHit(r: any): ItemHit {
  return {
    id: Number(r.id),
    kind: r.kind,
    tableName: r.table_name,
    columnName: r.column_name,
    score: Number(r.score),
  };
}
