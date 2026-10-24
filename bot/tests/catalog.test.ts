import { splitIdentifier, buildDocs, buildDocsForTable } from '../src/catalog/docBuilder';
import {
  buildRetrievalText,
  rrfFuse,
  rollUpTables,
  expandTables,
  HybridTableRetriever,
  type CatalogSearch,
  type FkInfo,
} from '../src/catalog/retriever';
import type { ItemHit } from '../src/catalog/store';
import { deriveDatabaseId } from '../src/config';
import { recallAtK, reciprocalRank, percentile, summarise } from '../eval/metrics';

const hit = (
  id: number,
  table: string,
  score = 0,
  kind: 'table' | 'column' = 'table',
  col: string | null = null
): ItemHit => ({ id, kind, tableName: table, columnName: col, score });

const table: any = {
  tableName: 'order_items2',
  businessName: 'Order Items',
  description: 'Line items',
  useCases: ['sales'],
  synonyms: ['lines'],
  columns: [
    {
      name: 'unitPrice',
      businessLabel: 'Unit Price',
      description: 'Price per unit',
      synonyms: ['cost'],
      exampleQuestions: [],
      dataType: 'decimal',
      columnKey: '',
    },
  ],
  foreignKeys: [{ columnName: 'order_id', referencedTable: 'orders', referencedColumn: 'id' }],
  primaryKey: ['id'],
  rowCountApprox: 1,
  enrichedAt: '',
  schemaHash: 'h',
};

describe('docBuilder', () => {
  it('splits identifiers on underscores, camelCase and digits', () => {
    expect(splitIdentifier('order_items2')).toBe('order items 2');
    expect(splitIdentifier('unitPrice')).toBe('unit price');
  });

  it('emits table + column docs with split and raw names', () => {
    const docs = buildDocsForTable(table);
    expect(docs.map((d) => d.kind)).toEqual(['table', 'column']);
    expect(docs[0]!.nameText).toContain('order items 2');
    expect(docs[0]!.nameText).toContain('order_items2');
    expect(docs[1]!.nameText).toContain('unit price');
    expect(docs[1]!.nameText).toContain('unitPrice');
    expect(docs[0]!.fksJson).toContain('orders');
  });

  it('only indexes columns present in the enriched schema (PII already removed)', () => {
    const docs = buildDocs([table]);
    const text = JSON.stringify(docs);
    expect(text).not.toMatch(/email|password|phone/i);
    expect(docs.filter((d) => d.kind === 'column')).toHaveLength(table.columns.length);
  });

  it('content hash changes when content changes', () => {
    const a = buildDocsForTable(table)[0]!.contentHash;
    const b = buildDocsForTable({ ...table, description: 'Other' })[0]!.contentHash;
    expect(a).not.toBe(b);
  });
});

describe('retrieval text', () => {
  it('appends previous question for short follow-ups only', () => {
    expect(buildRetrievalText('and last month?', [{ question: 'total sales' }])).toBe(
      'total sales and last month?'
    );
    const long = 'show me all the orders placed during the last quarter';
    expect(buildRetrievalText(long, [{ question: 'x' }])).toBe(long);
    expect(buildRetrievalText('short one', [])).toBe('short one');
  });
});

describe('RRF and roll-up', () => {
  it('fuses fixed rankings', () => {
    const fused = rrfFuse(
      [
        { hits: [hit(1, 'a'), hit(2, 'b')], weight: 1 },
        { hits: [hit(2, 'b'), hit(3, 'c')], weight: 1 },
      ],
      60
    );
    expect(fused.get(2)).toBeCloseTo(1 / 62 + 1 / 61);
    expect(fused.get(1)).toBeCloseTo(1 / 61);
    expect(fused.get(3)).toBeCloseTo(1 / 62);
  });

  it('rolls up to best + 0.25 * second best', () => {
    const items = [hit(1, 't', 0, 'table'), hit(2, 't', 0, 'column', 'x'), hit(3, 'u')];
    const fused = new Map([
      [1, 0.4],
      [2, 0.2],
      [3, 0.5],
    ]);
    const r = rollUpTables(items, fused);
    expect(r[0]).toEqual({ table: 'u', score: 0.5 });
    expect(r[1]!.table).toBe('t');
    expect(r[1]!.score).toBeCloseTo(0.45);
  });
});

describe('expansion', () => {
  const fk = (referencedTable: string): FkInfo => ({
    columnName: 'x',
    referencedTable,
    referencedColumn: 'id',
  });

  it('adds FK neighbours capped at 2 total', () => {
    const fks = new Map<string, FkInfo[]>([
      ['orders', [fk('customers'), fk('stores'), fk('regions')]],
      ['customers', []],
      ['stores', []],
      ['regions', []],
    ]);
    expect(expandTables(['orders'], fks, 2)).toHaveLength(2);
  });

  it('adds a bridge table between two unlinked selected tables, within the cap', () => {
    const fks = new Map<string, FkInfo[]>([
      ['orders', []],
      ['products', []],
      ['order_items', [fk('orders'), fk('products')]],
      ['extra1', [fk('orders')]],
      ['extra2', [fk('orders')]],
    ]);
    const added = expandTables(['orders', 'products'], fks, 2, (t) => (t === 'order_items' ? 1 : 0));
    expect(added).toContain('order_items');
    expect(added.length).toBeLessThanOrEqual(2);
  });
});

describe('HybridTableRetriever', () => {
  const embedder = {
    model: 'm',
    dim: 3,
    embedDocuments: async () => [],
    embedQuery: async () => [1, 0, 0],
  };
  const make = (bm25: ItemHit[], vec: ItemHit[]) => {
    const search: CatalogSearch = {
      bm25Search: async () => bm25,
      vectorSearch: async () => vec,
      getTableFks: async () => new Map(),
    };
    return new HybridTableRetriever(search, embedder, {
      databaseId: 'db',
      legDepth: 30,
      rrfK: 60,
      minSim: 0.5,
    });
  };

  it('returns high confidence with column pruning when legs agree', async () => {
    const r = await make(
      [hit(1, 'orders', 3), hit(2, 'orders', 2, 'column', 'total')],
      [hit(1, 'orders', 0.9), hit(3, 'customers', 0.8)]
    ).retrieve({ question: 'orders total', maxTables: 5 });
    expect(r.confidence).toBe('high');
    expect(r.tables[0]).toBe('orders');
    expect(r.columnsByTable).toEqual({ orders: ['total'] });
  });

  it('is low confidence and widens to 2x without pruning when nothing agrees', async () => {
    const bm25 = Array.from({ length: 8 }, (_, i) => hit(i + 1, `a${i}`, 1));
    const vec = Array.from({ length: 8 }, (_, i) => hit(i + 100, `b${i}`, 0.1));
    const r = await make(bm25, vec).retrieve({ question: 'weird', maxTables: 3 });
    expect(r.confidence).toBe('low');
    expect(r.tables).toHaveLength(6);
    expect(r.columnsByTable).toBeUndefined();
  });

  it('empty result is low confidence', async () => {
    const r = await make([], []).retrieve({ question: 'x', maxTables: 3 });
    expect(r).toEqual({ tables: [], confidence: 'low' });
  });

  it('propagates embedder failures so the client can fall back', async () => {
    const search: CatalogSearch = {
      bm25Search: async () => [],
      vectorSearch: async () => [],
      getTableFks: async () => new Map(),
    };
    const bad = { ...embedder, embedQuery: async () => Promise.reject(new Error('down')) };
    const r = new HybridTableRetriever(search, bad, {
      databaseId: 'db',
      legDepth: 5,
      rrfK: 60,
      minSim: 0.5,
    });
    await expect(r.retrieve({ question: 'x', maxTables: 3 })).rejects.toThrow();
  });
});

describe('config helpers', () => {
  it('derives a 16-hex database id deterministically', () => {
    const a = deriveDatabaseId('h', 3306, 'db');
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(deriveDatabaseId('h', 3306, 'db')).toBe(a);
    expect(deriveDatabaseId('h', 3307, 'db')).not.toBe(a);
  });
});

describe('eval metrics', () => {
  it('computes recall@K, MRR and percentiles on fixtures', () => {
    expect(recallAtK(['a', 'b', 'c'], ['a', 'c'], 2)).toBe(0.5);
    expect(recallAtK(['a', 'b', 'c'], ['a', 'c'], 3)).toBe(1);
    expect(reciprocalRank(['x', 'b'], ['b'])).toBe(0.5);
    expect(reciprocalRank(['x'], ['b'])).toBe(0);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    const s = summarise([
      { returned: ['a', 'b'], expected: ['a'], ms: 10 },
      { returned: ['x', 'a'], expected: ['a'], ms: 20 },
    ]);
    expect(s.mrr).toBeCloseTo(0.75);
    expect(s.recall3).toBe(1);
    expect(s.avgTables).toBe(2);
  });
});
