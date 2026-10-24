/**
 * tests/unit/retrieval.test.ts  (Phase 6)
 */
import { NLSQLClient } from '../../src/core/NLSQLClient';
import type { NLSQLClientConfig } from '../../src/core/NLSQLClient';
import { extractReferencedTables } from '../../src/validation/extractReferencedTables';

jest.mock('../../src/db/MySQLAdapter', () => ({ MySQLAdapter: { create: jest.fn() } }));
jest.mock('../../src/llm/GeminiLLM', () => ({ GeminiLLM: jest.fn() }));
jest.mock('../../src/storage/EnrichmentStore', () => ({
  EnrichmentStore: jest.fn(),
  MySQLEnrichmentStore: jest.fn(),
}));
jest.mock('../../src/storage/FileEnrichmentStore', () => ({ FileEnrichmentStore: jest.fn() }));
jest.mock('../../src/core/SchemaEnricher', () => ({ SchemaEnricher: jest.fn() }));

import { MySQLAdapter } from '../../src/db/MySQLAdapter';
import { GeminiLLM } from '../../src/llm/GeminiLLM';
import { FileEnrichmentStore } from '../../src/storage/FileEnrichmentStore';
import { SchemaEnricher } from '../../src/core/SchemaEnricher';
import type { EnrichedTable, TableRetriever } from '../../src/types';

const baseConfig: NLSQLClientConfig = {
  db: { host: 'localhost', user: 'u', password: 'p', database: 'test_db' },
  llm: { provider: 'gemini', apiKey: 'k', model: 'm' },
};

const col = (name: string) => ({
  name,
  businessLabel: name,
  description: name,
  synonyms: [],
  exampleQuestions: [],
  dataType: 'int',
  columnKey: '',
});

function table(name: string): EnrichedTable {
  return {
    tableName: name,
    businessName: name,
    description: name,
    useCases: [],
    synonyms: [],
    columns: [col('id'), col('owner_id'), col('amount'), col('notes')],
    foreignKeys: [{ columnName: 'owner_id', referencedTable: 't0', referencedColumn: 'id' }],
    primaryKey: ['id'],
    rowCountApprox: 1,
    enrichedAt: '',
    schemaHash: 'h',
  };
}

const many = (n: number) => Array.from({ length: n }, (_, i) => table(`t${i}`));

function setup(tables: EnrichedTable[], generate: (i: any) => Promise<string>) {
  const adapter = {
    executeQuery: jest.fn().mockResolvedValue({ rows: [{ id: 1 }], truncated: false }),
    close: jest.fn().mockResolvedValue(undefined),
  };
  (MySQLAdapter.create as jest.Mock).mockResolvedValue(adapter);
  const llm = { generateSQL: jest.fn().mockImplementation(generate), summarizeResult: jest.fn() };
  (GeminiLLM as unknown as jest.Mock).mockImplementation(() => llm);
  (FileEnrichmentStore as unknown as jest.Mock).mockImplementation(() => ({
    initialise: jest.fn().mockResolvedValue(undefined),
    loadAll: jest.fn().mockResolvedValue(tables),
  }));
  const enricher = {
    findRelevantTables: jest.fn().mockImplementation(async (_q: string, n: number) =>
      tables.slice(0, n)
    ),
    getEnrichedTables: jest.fn().mockResolvedValue(tables),
    enrich: jest.fn(),
  };
  (SchemaEnricher as unknown as jest.Mock).mockImplementation(() => enricher);
  return { llm, enricher };
}

async function run(
  tables: EnrichedTable[],
  retriever: TableRetriever | undefined,
  generate: (i: any) => Promise<string> = async () => 'SELECT t1.id FROM t1 LIMIT 5',
  cfg: Partial<NLSQLClientConfig> = {}
) {
  const mocks = setup(tables, generate);
  const client = new NLSQLClient({ ...baseConfig, ...(retriever ? { retriever } : {}), ...cfg });
  await client.initialise();
  const result = await client.query('how many things', { maxRetries: 2 });
  return { ...mocks, result };
}

describe('Phase 6 retrieval in NLSQLClient', () => {
  beforeEach(() => jest.clearAllMocks());

  it('no retriever: lexical path above threshold (unchanged behaviour)', async () => {
    const { enricher, result } = await run(many(15), undefined);
    expect(enricher.findRelevantTables).toHaveBeenCalledWith('how many things', 5);
    expect(result.retrievalMode).toBe('lexical');
  });

  it('uses the retriever above the threshold', async () => {
    const retriever = {
      retrieve: jest.fn().mockResolvedValue({ tables: ['t3', 't1'], confidence: 'high' }),
    };
    const { llm, enricher, result } = await run(many(15), retriever);
    expect(retriever.retrieve).toHaveBeenCalled();
    expect(enricher.findRelevantTables).not.toHaveBeenCalled();
    expect(llm.generateSQL.mock.calls[0]![0].contextTables.map((t: any) => t.tableName)).toEqual([
      't3',
      't1',
    ]);
    expect(result.retrievalMode).toBe('retriever');
    expect(result.contextTables).toEqual(['t3', 't1']);
  });

  it('ignores the retriever at or below the threshold', async () => {
    const retriever = { retrieve: jest.fn() };
    const { llm, result } = await run(many(12), retriever);
    expect(retriever.retrieve).not.toHaveBeenCalled();
    expect(llm.generateSQL.mock.calls[0]![0].contextTables).toHaveLength(12);
    expect(result.retrievalMode).toBe('all');
  });

  it('honours retrieval.minTables', async () => {
    const retriever = { retrieve: jest.fn().mockResolvedValue({ tables: ['t1'], confidence: 'high' }) };
    await run(many(6), retriever, undefined, { retrieval: { minTables: 5 } });
    expect(retriever.retrieve).toHaveBeenCalled();
  });

  it.each([
    ['throws', () => Promise.reject(new Error('boom'))],
    ['returns nothing', () => Promise.resolve({ tables: [], confidence: 'high' })],
    ['returns unknown names', () => Promise.resolve({ tables: ['ghost'], confidence: 'high' })],
  ])('falls back to lexical when the retriever %s', async (_n, impl) => {
    const retriever = { retrieve: jest.fn().mockImplementation(impl as any) };
    const { enricher, result } = await run(many(15), retriever as any);
    expect(enricher.findRelevantTables).toHaveBeenCalled();
    expect(result.retrievalMode).toBe('lexical');
    expect(result.error).toBeNull();
  });

  it('column pruning keeps PK and FK columns', async () => {
    const retriever = {
      retrieve: jest.fn().mockResolvedValue({
        tables: ['t2'],
        columnsByTable: { t2: ['amount'] },
        confidence: 'high',
      }),
    };
    const { llm } = await run(many(15), retriever);
    const cols = llm.generateSQL.mock.calls[0]![0].contextTables[0].columns.map((c: any) => c.name);
    expect(cols.sort()).toEqual(['amount', 'id', 'owner_id']);
  });

  it('low confidence widens to 2x without column pruning', async () => {
    const retriever = {
      retrieve: jest.fn().mockResolvedValue({
        tables: Array.from({ length: 12 }, (_, i) => `t${i}`),
        columnsByTable: { t1: ['amount'] },
        confidence: 'low',
      }),
    };
    const { llm } = await run(many(15), retriever);
    const ctx = llm.generateSQL.mock.calls[0]![0].contextTables;
    expect(ctx).toHaveLength(10);
    expect(ctx[1].columns).toHaveLength(4);
  });

  it('retry widens context (cap 20) and drops pruning', async () => {
    const retriever = {
      retrieve: jest.fn().mockResolvedValue({
        tables: ['t1'],
        columnsByTable: { t1: ['amount'] },
        confidence: 'high',
      }),
    };
    let n = 0;
    const { llm, enricher, result } = await run(many(30), retriever, async () =>
      n++ === 0 ? 'SELECT * FROM missing_table' : 'SELECT t1.id FROM t1 LIMIT 5'
    );
    expect(enricher.findRelevantTables).toHaveBeenCalledWith('how many things', 10);
    const second = llm.generateSQL.mock.calls[1]![0].contextTables;
    expect(second.length).toBe(10);
    expect(second[0].columns).toHaveLength(4);
    expect(result.retrievalMode).toBe('widened');
    expect(result.attempts).toBe(2);
  });

  it('retrieval cannot widen allowedTables', async () => {
    const retriever = {
      retrieve: jest.fn().mockResolvedValue({ tables: ['ghost', 't1'], confidence: 'high' }),
    };
    const { result } = await run(many(15), retriever, async () => 'SELECT * FROM ghost');
    expect(result.error).toBeTruthy();
    expect(result.results).toBeNull();
  });
});

describe('extractReferencedTables', () => {
  it('handles joins and aliases', () => {
    expect(
      extractReferencedTables('SELECT * FROM orders o JOIN customers c ON c.id = o.cid').sort()
    ).toEqual(['customers', 'orders']);
  });

  it('excludes CTE names', () => {
    expect(
      extractReferencedTables('WITH recent AS (SELECT * FROM orders) SELECT * FROM recent JOIN items ON 1=1').sort()
    ).toEqual(['items', 'orders']);
  });

  it('strips database prefixes', () => {
    expect(extractReferencedTables('SELECT * FROM shop.orders')).toEqual(['orders']);
  });

  it('intersects with known tables when given', () => {
    expect(extractReferencedTables('SELECT * FROM a JOIN b ON 1=1', ['A'])).toEqual(['a']);
  });

  it('returns [] on parse errors and empty input', () => {
    expect(extractReferencedTables('not sql ((')).toEqual([]);
    expect(extractReferencedTables('')).toEqual([]);
  });
});
