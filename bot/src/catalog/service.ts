/**
 * catalog/service.ts
 *
 * Bootstraps the catalog for the bot process: pool, migrations, store,
 * embedder, retriever, query log, sync timer. Never throws; any problem
 * disables the catalog so the bot runs on the lexical path.
 */

import { Pool } from 'pg';
import type { NLSQLClient, TableRetriever } from 'nlsql';
import type { BotConfig } from '../config';
import { runCatalogMigrations, purgeCatalogLog } from './migrations';
import { CatalogStore } from './store';
import { GeminiEmbedder, type Embedder } from './embedder';
import { HybridTableRetriever } from './retriever';
import { CatalogQueryLog, type CatalogLog } from './queryLog';
import { syncCatalog, type SyncSummary } from './sync';

export interface LoggerLike {
  info(obj: any, msg?: string): void;
  warn(obj: any, msg?: string): void;
}

export interface CatalogRuntime {
  pool: Pool;
  store: CatalogStore;
  embedder: Embedder;
  retriever: TableRetriever;
  log: CatalogLog;
  databaseId: string;
  sync(opts?: { rebuild?: boolean }): Promise<SyncSummary>;
  startTimer(minutes: number): void;
  close(): Promise<void>;
}

export function makePool(url: string): Pool {
  const pool = new Pool({ connectionString: url });
  // Message only: pg errors can carry connection details.
  pool.on('error', (err) => console.error('Unexpected catalog pg error:', err.message));
  return pool;
}

export async function initCatalog(
  config: BotConfig,
  client: NLSQLClient,
  logger: LoggerLike,
  retentionDays = config.MEMORY_RETENTION_DAYS
): Promise<CatalogRuntime | null> {
  if (!config.CATALOG_ENABLED || !config.catalogDatabaseUrl) return null;

  const pool = makePool(config.catalogDatabaseUrl);
  try {
    const mig = await runCatalogMigrations(pool, config.EMBEDDING_DIM);
    if (!mig.catalogEnabled) {
      logger.warn({ reason: mig.message }, 'Catalog disabled; using lexical table selection');
      await pool.end().catch(() => undefined);
      return null;
    }

    const store = new CatalogStore(pool);
    const databaseId = config.catalogDatabaseId;
    const embedder = new GeminiEmbedder(
      config.GEMINI_API_KEY,
      config.EMBEDDING_MODEL,
      config.EMBEDDING_DIM
    );

    try {
      await store.assertEmbeddingCompatible(databaseId, embedder.model, embedder.dim);
    } catch (e) {
      logger.warn(
        { reason: e instanceof Error ? e.message : 'embedding mismatch' },
        'Catalog disabled; using lexical table selection'
      );
      await pool.end().catch(() => undefined);
      return null;
    }

    if ((await store.countItems(databaseId)) === 0) {
      logger.warn({ databaseId }, 'Catalog is empty; run `npm run catalog:sync`');
    }

    const retriever = new HybridTableRetriever(store, embedder, {
      databaseId,
      legDepth: config.RETRIEVAL_LEG_DEPTH,
      rrfK: config.RETRIEVAL_RRF_K,
      minSim: config.RETRIEVAL_MIN_SIM,
    });
    const log = new CatalogQueryLog(store, databaseId, (m) =>
      logger.warn({ error: m }, 'Catalog log write failed')
    );

    // Retention purge (non-fatal).
    purgeCatalogLog(pool, databaseId, retentionDays)
      .then((deleted) => logger.info({ deleted }, 'Catalog log retention cleanup done'))
      .catch(() => undefined);

    let timer: NodeJS.Timeout | null = null;
    const runtime: CatalogRuntime = {
      pool,
      store,
      embedder,
      retriever,
      log,
      databaseId,
      sync: (opts) =>
        syncCatalog({
          pool,
          store,
          embedder,
          databaseId,
          rebuild: opts?.rebuild,
          loadTables: () => client.getEnrichedSchema(),
          minBatchIntervalMs: 500,
        }),
      startTimer(minutes) {
        if (minutes <= 0 || timer) return;
        timer = setInterval(() => {
          runtime
            .sync()
            .then((s) => logger.info({ ...s }, 'Catalog sync finished'))
            .catch((e) =>
              logger.warn(
                { error: e instanceof Error ? e.message : 'sync failed' },
                'Catalog sync failed'
              )
            );
        }, minutes * 60_000);
        timer.unref();
      },
      async close() {
        if (timer) clearInterval(timer);
        await pool.end().catch(() => undefined);
      },
    };
    logger.info({ databaseId }, 'Catalog retrieval enabled');
    return runtime;
  } catch (e) {
    logger.warn(
      { error: e instanceof Error ? e.message : 'catalog init failed' },
      'Catalog disabled; using lexical table selection'
    );
    await pool.end().catch(() => undefined);
    return null;
  }
}
