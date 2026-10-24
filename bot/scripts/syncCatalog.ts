/**
 * npm run catalog:sync      incremental sync (only changed items are embedded)
 * npm run catalog:rebuild   wipe and re-embed everything
 */
import { loadConfig } from '../src/config';
import { makePool } from '../src/catalog/service';
import { runCatalogMigrations } from '../src/catalog/migrations';
import { CatalogStore } from '../src/catalog/store';
import { GeminiEmbedder } from '../src/catalog/embedder';
import { syncCatalog } from '../src/catalog/sync';
import { buildClient } from './common';

async function main() {
  const rebuild = process.argv.includes('--rebuild');
  const config = loadConfig();
  if (!config.catalogDatabaseUrl) {
    console.error('[catalog] CATALOG_DATABASE_URL (or MEMORY_DATABASE_URL) is required.');
    process.exit(1);
  }

  const pool = makePool(config.catalogDatabaseUrl);
  try {
    const mig = await runCatalogMigrations(pool, config.EMBEDDING_DIM);
    if (!mig.catalogEnabled) {
      console.error(`[catalog] ${mig.message}`);
      process.exit(1);
    }

    const client = await buildClient(config);
    const store = new CatalogStore(pool);
    const embedder = new GeminiEmbedder(
      config.GEMINI_API_KEY,
      config.EMBEDDING_MODEL,
      config.EMBEDDING_DIM
    );

    const summary = await syncCatalog({
      pool,
      store,
      embedder,
      databaseId: config.catalogDatabaseId,
      rebuild,
      loadTables: () => client.getEnrichedSchema(),
      minBatchIntervalMs: 500,
      onProgress: ({ embedded, total }) =>
        console.log(`[catalog] embedded ${embedded}/${total}`),
    });
    await client.close();

    if (summary.skipped) {
      console.log('[catalog] Another sync holds the lock; skipped.');
    } else {
      console.log(
        `[catalog] ${rebuild ? 'Rebuild' : 'Sync'} done: ${summary.total} items, ` +
          `${summary.embedded} embedded, ${summary.deleted} deleted.`
      );
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  // Message only: never print config, keys or connection strings.
  console.error('[catalog] Sync failed:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});
