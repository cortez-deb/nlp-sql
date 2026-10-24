/**
 * catalog/pgHelpers.ts
 *
 * Shared Postgres transaction helper used by the catalog store.
 * Extracted so that catalog/ code doesn't depend on memory.ts internals.
 *
 * Behaviour is identical to PostgresMemoryStore.withOwner() in memory.ts:
 * - Begins a transaction
 * - Sets `app.owner_id` session variable (local to the transaction) for RLS
 * - Commits on success, rolls back on error, always releases the client
 *
 * The owner scoping is ONLY applied when `ownerId` is non-null.
 * Catalog migrations and full-table operations pass `null`.
 */

import type { Pool, PoolClient } from 'pg';

/**
 * Run `fn` inside a transaction scoped to `ownerId` via Postgres RLS.
 * When `ownerId` is null the transaction is opened without RLS scoping.
 */
export async function withOwner<T>(
  pool: Pool,
  ownerId: string | null,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (ownerId !== null) {
      await client.query('SELECT set_config($1, $2, true)', ['app.owner_id', ownerId]);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
