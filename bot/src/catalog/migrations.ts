/**
 * catalog/migrations.ts
 *
 * Creates and migrates the catalog tables.
 *
 * Extension requirements (installed by a superuser before running):
 *   CREATE EXTENSION IF NOT EXISTS vector;
 *   CREATE EXTENSION IF NOT EXISTS pg_search;
 *
 * pg_search 0.24.x BM25 index syntax used here (confirmed with the installed
 * version). The BM25 index covers `name_text` and `doc_text`; `key_field` is
 * the integer PK `id`. Searching uses the `@@@` operator plus
 * `paradedb.match()` / `paradedb.boolean()` helpers.
 *
 * `shared_preload_libraries` must contain `pg_search` (verified in the
 * environment: it is already set).
 *
 * If extension creation or the BM25 index creation fails, the error is logged
 * (without secrets) and `catalogEnabled` is set to false so the bot continues
 * with the lexical fallback. Never crashes startup.
 */

import type { Pool, PoolClient } from 'pg';

export interface MigrationResult {
  /** true when all migrations ran and the BM25 + vector indexes exist. */
  catalogEnabled: boolean;
  /** Human-readable summary of what happened (no secrets). */
  message: string;
}

/**
 * Run catalog migrations.
 * @param pool  Postgres connection pool (must be able to CREATE EXTENSION or
 *              the extensions must already be installed by a superuser).
 * @param embeddingDim  Dimension of the embedding vector (from config).
 */
export async function runCatalogMigrations(
  pool: Pool,
  embeddingDim: number
): Promise<MigrationResult> {
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();

    // Create extensions — these may require superuser in some setups.
    // We catch errors here so a missing extension doesn't crash the bot.
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS vector');
    } catch (e: any) {
      return {
        catalogEnabled: false,
        message: `Failed to create extension "vector": ${e?.message ?? e}. ` +
          'Ask a superuser to run: CREATE EXTENSION vector;',
      };
    }
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_search');
    } catch (e: any) {
      return {
        catalogEnabled: false,
        message: `Failed to create extension "pg_search": ${e?.message ?? e}. ` +
          'Ask a superuser to run: CREATE EXTENSION pg_search; ' +
          'and ensure pg_search is in shared_preload_libraries.',
      };
    }

    await client.query('BEGIN');

    // Own version table — never touches bot_memory_schema_version.
    await client.query(`
      CREATE TABLE IF NOT EXISTS bot_catalog_schema_version (
        version INTEGER PRIMARY KEY
      )
    `);

    const { rows } = await client.query(
      'SELECT MAX(version) AS v FROM bot_catalog_schema_version'
    );
    let currentVersion: number = rows[0]?.v ?? 0;

    if (currentVersion < 1) {
      // catalog_meta: one row per database_id
      await client.query(`
        CREATE TABLE IF NOT EXISTS catalog_meta (
          database_id      TEXT PRIMARY KEY,
          embedding_model  TEXT NOT NULL,
          embedding_dim    INTEGER NOT NULL,
          last_sync_at     TIMESTAMP WITH TIME ZONE,
          last_sync_status TEXT
        )
      `);

      // catalog_items: one row per table or column in the data dictionary
      await client.query(`
        CREATE TABLE IF NOT EXISTS catalog_items (
          id            BIGSERIAL PRIMARY KEY,
          database_id   TEXT NOT NULL,
          kind          TEXT NOT NULL CHECK (kind IN ('table','column')),
          table_name    TEXT NOT NULL,
          column_name   TEXT,
          name_text     TEXT NOT NULL,
          doc_text      TEXT NOT NULL,
          fks_json      TEXT,
          embedding     vector(${embeddingDim}),
          content_hash  TEXT NOT NULL,
          schema_hash   TEXT NOT NULL,
          updated_at    TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )
      `);

      await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS catalog_items_unique_idx
          ON catalog_items (database_id, kind, table_name, COALESCE(column_name, ''))
      `);

      // catalog_query_log: one row per database question
      await client.query(`
        CREATE TABLE IF NOT EXISTS catalog_query_log (
          id               BIGSERIAL,
          database_id      TEXT NOT NULL,
          owner_id         TEXT NOT NULL,
          ts               TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          question         TEXT NOT NULL,
          retrieval_mode   TEXT,
          retrieved_tables TEXT[],
          used_tables      TEXT[],
          attempts         INTEGER,
          outcome          TEXT,
          feedback         SMALLINT,
          feedback_ts      TIMESTAMP WITH TIME ZONE,
          PRIMARY KEY (id)
        )
      `);

      // RLS on catalog_query_log (same pattern as bot_memory_* tables)
      await client.query(`
        ALTER TABLE catalog_query_log ENABLE ROW LEVEL SECURITY
      `);
      await client.query(`
        ALTER TABLE catalog_query_log FORCE ROW LEVEL SECURITY
      `);
      await client.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE tablename = 'catalog_query_log'
              AND policyname = 'catalog_query_log_owner_policy'
          ) THEN
            CREATE POLICY catalog_query_log_owner_policy ON catalog_query_log
            FOR ALL
            USING (owner_id = current_setting('app.owner_id', true))
            WITH CHECK (owner_id = current_setting('app.owner_id', true));
          END IF;
        END
        $$
      `);

      await client.query(
        'INSERT INTO bot_catalog_schema_version (version) VALUES (1)'
      );
      currentVersion = 1;
    }

    if (currentVersion < 2) {
      // Add ts index for retention purges on catalog_query_log
      await client.query(`
        CREATE INDEX IF NOT EXISTS catalog_query_log_ts_idx
          ON catalog_query_log (database_id, ts)
      `);
      await client.query(
        'INSERT INTO bot_catalog_schema_version (version) VALUES (2)'
      );
      currentVersion = 2;
    }

    if (currentVersion < 3) {
      // FORCE RLS hides every row from an unscoped session, so the cross-owner
      // retention purge needs its own policy. It is only satisfied inside the
      // purge transaction (transaction-local app.purge_log = 'on') and grants
      // SELECT (needed to evaluate the WHERE clause) and DELETE, never INSERT/UPDATE.
      for (const cmd of ['SELECT', 'DELETE']) {
        const name = `catalog_query_log_purge_${cmd.toLowerCase()}`;
        await client.query(`
          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_policies
              WHERE tablename = 'catalog_query_log'
                AND policyname = '${name}'
                AND schemaname = current_schema()
            ) THEN
              CREATE POLICY ${name} ON catalog_query_log
              FOR ${cmd}
              USING (current_setting('app.purge_log', true) = 'on');
            END IF;
          END
          $$
        `);
      }
      await client.query(
        'INSERT INTO bot_catalog_schema_version (version) VALUES (3)'
      );
      currentVersion = 3;
    }

    await client.query('COMMIT');

    // BM25 index on catalog_items — created outside the transaction because
    // some DDL cannot run inside one. pg_search 0.24.x syntax:
    //   CREATE INDEX ... USING bm25(id, text_cols...) WITH (key_field='id')
    // If this fails (e.g. shared_preload_libraries not set) we disable the
    // catalog rather than crashing.
    try {
      await client.query(`
        CREATE INDEX IF NOT EXISTS catalog_items_bm25
          ON catalog_items
          USING bm25 (id, name_text, doc_text)
          WITH (key_field = 'id')
      `);
    } catch (e: any) {
      return {
        catalogEnabled: false,
        message:
          `Failed to create BM25 index: ${e?.message ?? e}. ` +
          'Ensure pg_search is in shared_preload_libraries and restart Postgres.',
      };
    }

    return { catalogEnabled: true, message: 'Catalog migrations complete.' };
  } catch (e: any) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    return {
      catalogEnabled: false,
      message: `Catalog migration failed: ${e?.message ?? e}`,
    };
  } finally {
    if (client) client.release();
  }
}

/**
 * Purge catalog_query_log rows older than `retentionDays` for all owners.
 * Returns the number of rows deleted. Never throws.
 */
export async function purgeCatalogLog(
  pool: Pool,
  databaseId: string,
  retentionDays: number,
  now: Date = new Date()
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  let client: PoolClient | null = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Transaction-local flag satisfying the purge-only policies (migration v3).
    await client.query('SELECT set_config($1, $2, true)', ['app.purge_log', 'on']);
    const res = await client.query(
      'DELETE FROM catalog_query_log WHERE database_id = $1 AND ts < $2',
      [databaseId, cutoff]
    );
    await client.query('COMMIT');
    return res.rowCount ?? 0;
  } catch {
    if (client) await client.query('ROLLBACK').catch(() => undefined);
    return 0;
  } finally {
    if (client) client.release();
  }
}
