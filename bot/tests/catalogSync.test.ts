import { syncCatalog } from '../src/catalog/sync';
import { buildDocs } from '../src/catalog/docBuilder';
import { itemKey, type StoredItemState } from '../src/catalog/store';
import { CatalogQueryLog } from '../src/catalog/queryLog';

const mkTable = (name: string, desc = 'd'): any => ({
  tableName: name,
  businessName: name,
  description: desc,
  useCases: [],
  synonyms: [],
  columns: [],
  foreignKeys: [],
  primaryKey: [],
  rowCountApprox: 0,
  enrichedAt: '',
  schemaHash: 'h',
});

function fakePool(lockOk = true): any {
  return {
    connect: async () => ({
      query: async () => ({ rows: [{ ok: lockOk }] }),
      release: () => undefined,
    }),
  };
}

function fakeStore(states: Map<string, StoredItemState>, meta?: { model: string; dim: number }) {
  const calls = { upserts: [] as string[][], deleted: [] as string[], cleared: false };
  return {
    calls,
    store: {
      assertEmbeddingCompatible: async (_: string, model: string, dim: number) => {
        if (meta && (meta.model !== model || meta.dim !== dim)) {
          throw new Error('Run `npm run catalog:rebuild`');
        }
      },
      listItemStates: async () => states,
      upsertItems: async (_: string, docs: any[]) => {
        calls.upserts.push(docs.map((d) => d.tableName));
      },
      deleteItemsByKeys: async (_: string, keys: string[]) => {
        calls.deleted.push(...keys);
        return keys.length;
      },
      clearItems: async () => {
        calls.cleared = true;
      },
      upsertMeta: async () => undefined,
    } as any,
  };
}

const embedder = (counter: { texts: number }) => ({
  model: 'm',
  dim: 2,
  embedDocuments: async (t: string[]) => {
    counter.texts += t.length;
    return t.map(() => [0, 1]);
  },
  embedQuery: async () => [0, 1],
});

describe('syncCatalog', () => {
  it('re-embeds only changed items and deletes dropped tables', async () => {
    const same = buildDocs([mkTable('keep')])[0]!;
    const states = new Map<string, StoredItemState>([
      [itemKey('table', 'keep'), { contentHash: same.contentHash, hasEmbedding: true }],
      [itemKey('table', 'old'), { contentHash: 'x', hasEmbedding: true }],
      [itemKey('table', 'chg'), { contentHash: 'stale', hasEmbedding: true }],
    ]);
    const { store, calls } = fakeStore(states);
    const counter = { texts: 0 };
    const res = await syncCatalog({
      pool: fakePool(),
      store,
      embedder: embedder(counter),
      databaseId: 'db',
      loadTables: async () => [mkTable('keep'), mkTable('chg'), mkTable('new')],
      sleep: async () => undefined,
    });
    expect(counter.texts).toBe(2);
    expect(calls.upserts.flat().sort()).toEqual(['chg', 'new']);
    expect(calls.deleted).toEqual([itemKey('table', 'old')]);
    expect(res).toMatchObject({ changed: 2, embedded: 2, deleted: 1, skipped: false });
  });

  it('refuses to run on embedding model/dim mismatch', async () => {
    const { store } = fakeStore(new Map(), { model: 'other', dim: 2 });
    await expect(
      syncCatalog({
        pool: fakePool(),
        store,
        embedder: embedder({ texts: 0 }),
        databaseId: 'db',
        loadTables: async () => [],
      })
    ).rejects.toThrow(/catalog:rebuild/);
  });

  it('skips when the advisory lock is held', async () => {
    const { store } = fakeStore(new Map());
    const res = await syncCatalog({
      pool: fakePool(false),
      store,
      embedder: embedder({ texts: 0 }),
      databaseId: 'db',
      loadTables: async () => [mkTable('a')],
    });
    expect(res.skipped).toBe(true);
  });

  it('rebuild clears items and re-embeds everything', async () => {
    const same = buildDocs([mkTable('keep')])[0]!;
    const states = new Map([[itemKey('table', 'keep'), { contentHash: same.contentHash, hasEmbedding: true }]]);
    const { store, calls } = fakeStore(states);
    // After clear, a real store would report no items; emulate that.
    store.clearItems = async () => {
      calls.cleared = true;
      states.clear();
    };
    const counter = { texts: 0 };
    await syncCatalog({
      pool: fakePool(),
      store,
      embedder: embedder(counter),
      databaseId: 'db',
      rebuild: true,
      loadTables: async () => [mkTable('keep')],
    });
    expect(calls.cleared).toBe(true);
    expect(counter.texts).toBe(1);
  });

  it('retries embedding with backoff', async () => {
    const { store } = fakeStore(new Map());
    let n = 0;
    const emb = {
      ...embedder({ texts: 0 }),
      embedDocuments: async (t: string[]) => {
        if (n++ < 2) throw new Error('rate');
        return t.map(() => [0, 1]);
      },
    };
    const sleeps: number[] = [];
    await syncCatalog({
      pool: fakePool(),
      store,
      embedder: emb,
      databaseId: 'db',
      loadTables: async () => [mkTable('a')],
      backoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([10, 20]);
  });
});

describe('CatalogQueryLog', () => {
  it('logs retrieved vs used tables and never throws on write failure', async () => {
    const entries: any[] = [];
    const errors: string[] = [];
    const log = new CatalogQueryLog(
      {
        logQuery: async (e: any) => {
          entries.push(e);
          throw new Error('secret connection string');
        },
        deleteOwnerLog: async () => 0,
      },
      'db',
      (m) => errors.push(m)
    );
    log.record('owner', 'q', {
      sql: 'SELECT * FROM orders o JOIN customers c ON c.id=o.cid',
      contextTables: ['orders', 'customers', 'x'],
      retrievalMode: 'retriever',
      attempts: 1,
      error: null,
    } as any);
    await new Promise((r) => setImmediate(r));
    expect(entries[0].usedTables.sort()).toEqual(['customers', 'orders']);
    expect(entries[0].retrievedTables).toHaveLength(3);
    expect(entries[0].outcome).toBe('ok');
    // error message content must not leak into logs
    expect(errors[0]).toBe('Error');
  });
});
