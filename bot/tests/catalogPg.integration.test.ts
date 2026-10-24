/**
 * Integration test against a real Postgres with `vector` and `pg_search`.
 *
 * Uses CATALOG_TEST_ADMIN_URL (default: MEMORY_DATABASE_URL from bot/.env) and a
 * throw-away schema (dropped afterwards), so no CREATEDB privilege is needed.
 * The extensions must already be installed in that database.
 * Skipped with an explicit reason when Postgres or the extensions are unavailable.
 * Once running, a wrong BM25 index or query syntax FAILS the test loudly.
 */
import { Pool } from 'pg';
import { runCatalogMigrations, purgeCatalogLog } from '../src/catalog/migrations';
import { CatalogStore } from '../src/catalog/store';
import { buildDocs } from '../src/catalog/docBuilder';

function envFromFile(key: string): string | undefined {
  try {
    const text = require('fs').readFileSync(require('path').resolve(__dirname, '../.env'), 'utf8');
    const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : undefined;
  } catch {
    return undefined;
  }
}

const adminUrl =
  process.env.CATALOG_TEST_ADMIN_URL ||
  process.env.MEMORY_DATABASE_URL ||
  envFromFile('MEMORY_DATABASE_URL');
const schemaName = `nlsql_catalog_test_${process.pid}`;

const mkTable = (name: string, biz: string, desc: string, cols: string[] = []): any => ({
  tableName: name,
  businessName: biz,
  description: desc,
  useCases: [],
  synonyms: [],
  columns: cols.map((c) => ({
    name: c,
    businessLabel: c,
    description: `${c} column`,
    synonyms: [],
    exampleQuestions: [],
    dataType: 'int',
    columnKey: '',
  })),
  foreignKeys: [],
  primaryKey: ['id'],
  rowCountApprox: 0,
  enrichedAt: '',
  schemaHash: 'h',
});

let skipReason: string | null = null;
let admin: Pool | undefined;
let pool: Pool;
let store: CatalogStore;

beforeAll(async () => {
  if (!adminUrl) {
    skipReason = 'no CATALOG_TEST_ADMIN_URL / MEMORY_DATABASE_URL configured';
    return;
  }
  try {
    admin = new Pool({ connectionString: adminUrl });
    const { rows } = await admin.query(
      "SELECT name FROM pg_available_extensions WHERE name IN ('vector','pg_search')"
    );
    if (rows.length < 2) {
      skipReason = 'extensions vector and pg_search are not both installed';
      return;
    }
    await admin.query(`CREATE SCHEMA ${schemaName}`);
    pool = new Pool({
      connectionString: adminUrl,
      options: `-c search_path=${schemaName},public`,
    });
    const mig = await runCatalogMigrations(pool, 3);
    if (!mig.catalogEnabled) throw new Error(`migrations failed: ${mig.message}`);
    store = new CatalogStore(pool);
  } catch (e) {
    if (admin && !pool!) {
      skipReason = `Postgres not usable for the integration test (${(e as Error).message})`;
      return;
    }
    throw e;
  }
}, 60_000);

afterAll(async () => {
  if (pool) await pool.end();
  if (admin) {
    await admin.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
    await admin.end();
  }
});

function itIfPg(name: string, fn: () => Promise<void>) {
  it(name, async () => {
    if (skipReason) {
      console.warn(`SKIPPED: ${name} — ${skipReason}`);
      return;
    }
    await fn();
  });
}

describe('catalog against real Postgres (vector + pg_search)', () => {
  itIfPg('BM25 and vector legs return the right items, scoped by database_id', async () => {
    const docs = buildDocs([
      mkTable('order_items', 'Order Items', 'Line items of customer orders', ['quantity']),
      mkTable('customers', 'Customers', 'People who buy products'),
    ]);
    const vecs = docs.map((d) => (d.tableName === 'customers' ? [0, 1, 0] : [1, 0, 0]));
    await store.upsertItems('dbA', docs, vecs);
    await store.upsertItems('dbA', docs, vecs); // idempotent
    await store.upsertItems('dbB', [docs[0]!], [[1, 0, 0]]);

    expect(await store.countItems('dbA')).toBe(docs.length);

    const bm = await store.bm25Search('dbA', 'order items', 10);
    expect(bm[0]!.tableName).toBe('order_items');
    expect(bm.every((h) => h.score > 0)).toBe(true);

    const vec = await store.vectorSearch('dbA', [0, 0.9, 0], 10);
    expect(vec[0]!.tableName).toBe('customers');
    expect(vec[0]!.score).toBeGreaterThan(0.9);

    // database_id isolation
    const other = await store.bm25Search('dbB', 'customers', 10);
    expect(other.every((h) => h.tableName === 'order_items')).toBe(true);
  });

  itIfPg('model/dim mismatch is detected after meta is written', async () => {
    await store.upsertMeta('dbA', 'model-x', 3, 'ok');
    await expect(store.assertEmbeddingCompatible('dbA', 'model-x', 3)).resolves.toBeUndefined();
    await expect(store.assertEmbeddingCompatible('dbA', 'model-y', 3)).rejects.toThrow(
      /catalog:rebuild/
    );
  });

  itIfPg('query log is owner-scoped; deleteOwnerLog and retention work', async () => {
    const entry = (owner: string) => ({
      databaseId: 'dbA',
      ownerId: owner,
      question: 'q',
      retrievedTables: ['a'],
      usedTables: ['a'],
      attempts: 1,
      outcome: 'ok',
    });
    await store.logQuery(entry('alice'));
    await store.logQuery(entry('bob'));

    // Unscoped read sees nothing (FORCE RLS).
    const raw = await pool.query('SELECT count(*)::int AS n FROM catalog_query_log');
    expect(raw.rows[0].n).toBe(0);

    expect(await store.deleteOwnerLog('dbA', 'alice')).toBe(1);
    // bob's row is untouched by alice's delete
    expect(await store.deleteOwnerLog('dbA', 'alice')).toBe(0);

    // Retention: bob's row is older than 0 days cutoff in the future.
    const deleted = await purgeCatalogLog(pool, 'dbA', 1, new Date(Date.now() + 3 * 86400_000));
    expect(deleted).toBe(1);
  });

  itIfPg('deleteItemsNotIn removes dropped tables', async () => {
    const n = await store.deleteItemsNotIn('dbA', ['customers']);
    expect(n).toBeGreaterThan(0);
    const left = await store.getTableFks('dbA');
    expect([...left.keys()]).toEqual(['customers']);
  });
});
