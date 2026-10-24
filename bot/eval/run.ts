/**
 * npm run catalog:eval [-- --min-recall 0.8]
 *
 * Retrieval-only evaluation (no SQL generation) of four configurations:
 * lexical baseline, BM25 only, vector only, hybrid. Reads bot/eval/golden.json.
 * Exits non-zero when hybrid recall@5 < --min-recall.
 */
import fs from 'fs';
import path from 'path';
import { loadConfig } from '../src/config';
import { makePool } from '../src/catalog/service';
import { CatalogStore } from '../src/catalog/store';
import { GeminiEmbedder } from '../src/catalog/embedder';
import { HybridTableRetriever, rrfFuse, rollUpTables } from '../src/catalog/retriever';
import { buildClient } from '../scripts/common';
import { summarise, type CaseOutcome } from './metrics';

interface Golden {
  question: string;
  expectedTables: string[];
}

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = process.hrtime.bigint();
  const r = await fn();
  return [r, Number(process.hrtime.bigint() - t) / 1e6];
}

async function main() {
  const argv = process.argv.slice(2);
  const mi = argv.indexOf('--min-recall');
  const minRecall = mi >= 0 ? Number(argv[mi + 1]) : undefined;

  const config = loadConfig();
  if (!config.catalogDatabaseUrl) {
    console.error('[eval] CATALOG_DATABASE_URL (or MEMORY_DATABASE_URL) is required.');
    process.exit(1);
  }
  const golden: Golden[] = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, 'golden.json'), 'utf8')
  );
  if (golden.length === 0) {
    console.error('[eval] golden.json is empty.');
    process.exit(1);
  }

  const pool = makePool(config.catalogDatabaseUrl);
  const client = await buildClient(config);
  const store = new CatalogStore(pool);
  const embedder = new GeminiEmbedder(
    config.GEMINI_API_KEY,
    config.EMBEDDING_MODEL,
    config.EMBEDDING_DIM
  );
  const o = {
    databaseId: config.catalogDatabaseId,
    legDepth: config.RETRIEVAL_LEG_DEPTH,
    rrfK: config.RETRIEVAL_RRF_K,
    minSim: config.RETRIEVAL_MIN_SIM,
  };
  const retriever = new HybridTableRetriever(store, embedder, o);
  const enricher = (client as any).enricher;
  const K = 8;

  const single = (hits: any[]) =>
    rollUpTables(hits, rrfFuse([{ hits, weight: 1 }], o.rrfK)).map((r) => r.table);

  const runners: Record<string, (q: string) => Promise<string[]>> = {
    lexical: async (q) => (await enricher.findRelevantTables(q, K)).map((t: any) => t.tableName),
    'bm25-only': async (q) => single(await store.bm25Search(o.databaseId, q, o.legDepth)).slice(0, K),
    'vector-only': async (q) =>
      single(
        await store.vectorSearch(o.databaseId, await embedder.embedQuery(q), o.legDepth)
      ).slice(0, K),
    hybrid: async (q) => (await retriever.retrieve({ question: q, maxTables: K })).tables,
  };

  const reports: Record<string, ReturnType<typeof summarise>> = {};
  for (const [name, run] of Object.entries(runners)) {
    const cases: CaseOutcome[] = [];
    for (const g of golden) {
      try {
        const [returned, ms] = await timed(() => run(g.question));
        cases.push({ returned, expected: g.expectedTables, ms });
      } catch {
        cases.push({ returned: [], expected: g.expectedTables, ms: 0 });
      }
    }
    reports[name] = summarise(cases);
  }

  console.log(`\nGolden cases: ${golden.length}\n`);
  console.table(
    Object.fromEntries(
      Object.entries(reports).map(([n, r]) => [
        n,
        {
          'recall@3': r.recall3.toFixed(3),
          'recall@5': r.recall5.toFixed(3),
          'recall@8': r.recall8.toFixed(3),
          MRR: r.mrr.toFixed(3),
          'avg tables': r.avgTables.toFixed(1),
          'p50 ms': r.p50.toFixed(0),
          'p95 ms': r.p95.toFixed(0),
        },
      ])
    )
  );

  await client.close();
  await pool.end();

  if (minRecall !== undefined && reports.hybrid!.recall5 < minRecall) {
    console.error(`[eval] hybrid recall@5 ${reports.hybrid!.recall5.toFixed(3)} < ${minRecall}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('[eval] failed:', e instanceof Error ? e.message : 'unknown error');
  process.exit(1);
});
