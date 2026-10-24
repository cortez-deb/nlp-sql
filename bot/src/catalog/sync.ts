/**
 * catalog/sync.ts
 *
 * Syncs the enriched schema into `catalog_items`.
 *
 * lock -> build docs -> diff by content_hash -> embed only changed items in
 * batches (backoff + rate cap) -> upsert in committed batches (resumable,
 * idempotent) -> delete dropped items -> update catalog_meta.
 */

import type { Pool } from 'pg';
import type { EnrichedTable } from 'nlsql';
import { buildDocs, type CatalogDoc } from './docBuilder';
import type { Embedder } from './embedder';
import { CatalogStore, itemKey } from './store';

export interface SyncOptions {
  pool: Pool;
  store: CatalogStore;
  embedder: Embedder;
  databaseId: string;
  /** Returns the current enriched schema (after the client's freshness logic). */
  loadTables: () => Promise<EnrichedTable[]>;
  /** Re-embed everything (wipes existing items first). */
  rebuild?: boolean;
  batchSize?: number;
  /** Minimum ms between embedding calls (rate cap). */
  minBatchIntervalMs?: number;
  /** Retries per batch on embedding failure. */
  maxRetries?: number;
  backoffMs?: number;
  onProgress?: (p: { embedded: number; total: number }) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface SyncSummary {
  skipped: boolean;
  total: number;
  changed: number;
  embedded: number;
  deleted: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function embeddingText(d: CatalogDoc): string {
  return `${d.nameText}\n${d.docText}`;
}

export async function syncCatalog(o: SyncOptions): Promise<SyncSummary> {
  const sleep = o.sleep ?? defaultSleep;
  const batchSize = o.batchSize ?? 16;
  const maxRetries = o.maxRetries ?? 3;
  const backoff = o.backoffMs ?? 1000;
  const minInterval = o.minBatchIntervalMs ?? 0;

  // Advisory lock keyed on database_id; skip if another sync holds it.
  const lockClient = await o.pool.connect();
  try {
    const { rows } = await lockClient.query(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok',
      [`catalog-sync:${o.databaseId}`]
    );
    if (!rows[0].ok) {
      return { skipped: true, total: 0, changed: 0, embedded: 0, deleted: 0 };
    }
    try {
      return await runSync(o, { sleep, batchSize, maxRetries, backoff, minInterval });
    } finally {
      await lockClient
        .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
          `catalog-sync:${o.databaseId}`,
        ])
        .catch(() => undefined);
    }
  } finally {
    lockClient.release();
  }
}

async function runSync(
  o: SyncOptions,
  c: {
    sleep: (ms: number) => Promise<void>;
    batchSize: number;
    maxRetries: number;
    backoff: number;
    minInterval: number;
  }
): Promise<SyncSummary> {
  const { store, embedder, databaseId } = o;

  if (o.rebuild) {
    await store.clearItems(databaseId);
  } else {
    // Refuses to run on model/dim mismatch.
    await store.assertEmbeddingCompatible(databaseId, embedder.model, embedder.dim);
  }

  const tables = await o.loadTables();
  const docs = buildDocs(tables);
  const states = await store.listItemStates(databaseId);

  const changed = docs.filter((d) => {
    const s = states.get(itemKey(d.kind, d.tableName, d.columnName));
    return !s || s.contentHash !== d.contentHash || !s.hasEmbedding;
  });

  let embedded = 0;
  let lastCall = 0;
  try {
    for (let i = 0; i < changed.length; i += c.batchSize) {
      const batch = changed.slice(i, i + c.batchSize);
      const wait = lastCall + c.minInterval - Date.now();
      if (wait > 0) await c.sleep(wait);
      lastCall = Date.now();

      let vectors: number[][] | null = null;
      for (let attempt = 0; attempt <= c.maxRetries; attempt++) {
        try {
          vectors = await embedder.embedDocuments(batch.map(embeddingText));
          break;
        } catch (e) {
          if (attempt === c.maxRetries) throw e;
          await c.sleep(c.backoff * 2 ** attempt);
        }
      }
      if (!vectors || vectors.length !== batch.length) {
        throw new Error('Embedder returned an unexpected number of vectors');
      }
      await store.upsertItems(databaseId, batch, vectors);
      embedded += batch.length;
      o.onProgress?.({ embedded, total: changed.length });
    }
  } catch (e) {
    await store
      .upsertMeta(databaseId, embedder.model, embedder.dim, 'failed')
      .catch(() => undefined);
    throw e;
  }

  // Delete items that no longer exist (dropped tables or columns).
  const liveKeys = new Set(docs.map((d) => itemKey(d.kind, d.tableName, d.columnName)));
  const stale = [...states.keys()].filter((k) => !liveKeys.has(k));
  const deleted = await store.deleteItemsByKeys(databaseId, stale);

  await store.upsertMeta(databaseId, embedder.model, embedder.dim, 'ok');
  return { skipped: false, total: docs.length, changed: changed.length, embedded, deleted };
}
