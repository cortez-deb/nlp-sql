/**
 * catalog/retriever.ts
 *
 * Hybrid table retriever: BM25 + vector, fused with reciprocal rank fusion,
 * rolled up to tables, expanded with FK / bridge neighbours.
 *
 * Retrieval ONLY changes what the LLM sees. Every failure (embedder,
 * Postgres) is thrown to NLSQLClient, which falls back to the lexical ranker.
 */

import type { TableRetriever, RetrievalResult } from 'nlsql';
import type { Embedder } from './embedder';
import type { ItemHit } from './store';

export interface FkInfo {
  columnName: string;
  referencedTable: string;
  referencedColumn: string;
}

/** The subset of CatalogStore the retriever needs (mockable in tests). */
export interface CatalogSearch {
  bm25Search(databaseId: string, text: string, depth: number): Promise<ItemHit[]>;
  vectorSearch(databaseId: string, embedding: number[], depth: number): Promise<ItemHit[]>;
  getTableFks(databaseId: string): Promise<Map<string, FkInfo[]>>;
}

export interface RetrieverOptions {
  databaseId: string;
  legDepth: number;
  rrfK: number;
  minSim: number;
  /** Weights of the BM25 and vector legs (equal by default). */
  bm25Weight?: number;
  vectorWeight?: number;
  maxColumnsPerTable?: number;
  /** Max FK neighbour + bridge tables added in total. */
  maxExpansion?: number;
}

const FOLLOW_UP_WORDS = 6;

/** Retrieval text: question, plus previous turn's question for short follow-ups. */
export function buildRetrievalText(
  question: string,
  history?: Array<{ question: string }>
): string {
  const words = question.trim().split(/\s+/).filter(Boolean).length;
  const prev = history && history.length > 0 ? history[history.length - 1]!.question : '';
  return words < FOLLOW_UP_WORDS && prev ? `${prev} ${question}` : question;
}

/** Reciprocal rank fusion over item ids. Returns id -> fused score. */
export function rrfFuse(
  legs: Array<{ hits: ItemHit[]; weight: number }>,
  k: number
): Map<number, number> {
  const scores = new Map<number, number>();
  for (const { hits, weight } of legs) {
    hits.forEach((h, i) => {
      scores.set(h.id, (scores.get(h.id) ?? 0) + weight / (k + i + 1));
    });
  }
  return scores;
}

/** Roll item scores up to tables: best + 0.25 * second best. Sorted desc. */
export function rollUpTables(
  items: ItemHit[],
  fused: Map<number, number>
): Array<{ table: string; score: number }> {
  const perTable = new Map<string, number[]>();
  for (const it of items) {
    const s = fused.get(it.id);
    if (s === undefined) continue;
    const arr = perTable.get(it.tableName) ?? [];
    arr.push(s);
    perTable.set(it.tableName, arr);
  }
  const out: Array<{ table: string; score: number }> = [];
  for (const [table, arr] of perTable) {
    arr.sort((a, b) => b - a);
    out.push({ table, score: arr[0]! + 0.25 * (arr[1] ?? 0) });
  }
  out.sort((a, b) => b.score - a.score || a.table.localeCompare(b.table));
  return out;
}

/**
 * Add FK neighbours of the selected tables, then bridge tables (a table linking
 * two selected tables that are not directly linked), capped at `cap` in total.
 * Returns only the added tables, in the order added.
 */
export function expandTables(
  selected: string[],
  fks: Map<string, FkInfo[]>,
  cap: number,
  rank: (t: string) => number = () => 0
): string[] {
  const sel = new Set(selected);
  const known = (t: string) => fks.has(t);

  // Undirected adjacency from FK declarations.
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (!adj.has(a)) adj.set(a, new Set());
    adj.get(a)!.add(b);
  };
  for (const [t, list] of fks) {
    for (const fk of list) {
      if (known(fk.referencedTable) && fk.referencedTable !== t) {
        link(t, fk.referencedTable);
        link(fk.referencedTable, t);
      }
    }
  }

  const added: string[] = [];
  const add = (t: string) => {
    if (added.length < cap && !sel.has(t)) {
      sel.add(t);
      added.push(t);
    }
  };

  // 1. FK neighbours of top tables (retrieval rank first, then name).
  const neighbours = new Set<string>();
  for (const t of selected) for (const n of adj.get(t) ?? []) if (!sel.has(n)) neighbours.add(n);
  [...neighbours]
    .sort((a, b) => rank(b) - rank(a) || a.localeCompare(b))
    .forEach(add);

  // 2. Bridge tables between selected tables that are not directly linked.
  if (added.length < cap) {
    const orig = selected;
    const candidates: string[] = [];
    for (const [t, ns] of adj) {
      if (sel.has(t)) continue;
      const touching = orig.filter((o) => ns.has(o));
      if (touching.length < 2) continue;
      const needsBridge = touching.some((a, i) =>
        touching.slice(i + 1).some((b) => !adj.get(a)?.has(b))
      );
      if (needsBridge) candidates.push(t);
    }
    candidates.sort((a, b) => rank(b) - rank(a) || a.localeCompare(b)).forEach(add);
  }
  return added;
}

export class HybridTableRetriever implements TableRetriever {
  private readonly o: Required<RetrieverOptions>;

  constructor(
    private readonly search: CatalogSearch,
    private readonly embedder: Embedder,
    opts: RetrieverOptions
  ) {
    this.o = {
      bm25Weight: 1,
      vectorWeight: 1,
      maxColumnsPerTable: 15,
      maxExpansion: 2,
      ...opts,
    };
  }

  async retrieve(opts: {
    question: string;
    maxTables: number;
    history?: Array<{ question: string }>;
  }): Promise<RetrievalResult> {
    const text = buildRetrievalText(opts.question, opts.history);
    const o = this.o;

    const [bm25, vec] = await Promise.all([
      this.search.bm25Search(o.databaseId, text, o.legDepth),
      this.embedder
        .embedQuery(text)
        .then((v) => this.search.vectorSearch(o.databaseId, v, o.legDepth)),
    ]);

    return this.fuseAndSelect(bm25, vec, opts.maxTables);
  }

  /** Pure post-processing step (exposed for the eval harness and tests). */
  async fuseAndSelect(
    bm25: ItemHit[],
    vec: ItemHit[],
    maxTables: number
  ): Promise<RetrievalResult> {
    const o = this.o;
    const fused = rrfFuse(
      [
        { hits: bm25, weight: o.bm25Weight },
        { hits: vec, weight: o.vectorWeight },
      ],
      o.rrfK
    );
    const allItems = new Map<number, ItemHit>();
    for (const h of [...bm25, ...vec]) allItems.set(h.id, h);
    const ranked = rollUpTables([...allItems.values()], fused);

    if (ranked.length === 0) return { tables: [], confidence: 'low' };

    const bm25Tables = new Set(bm25.map((h) => h.tableName));
    const vecTables = new Set(vec.map((h) => h.tableName));
    const inBoth = [...bm25Tables].some((t) => vecTables.has(t));
    const bestSim = vec.reduce((m, h) => Math.max(m, h.score), 0);
    const low = !inBoth && bestSim < o.minSim;

    const take = low ? Math.min(maxTables * 2, 20) : maxTables;
    const top = ranked.slice(0, take).map((r) => r.table);
    const scoreOf = new Map(ranked.map((r) => [r.table, r.score]));

    let tables = top;
    try {
      const fks = await this.search.getTableFks(o.databaseId);
      const added = expandTables(top, fks, o.maxExpansion, (t) => scoreOf.get(t) ?? 0);
      tables = [...top, ...added];
    } catch {
      /* expansion is best-effort */
    }

    if (low) return { tables, confidence: 'low' };

    // Column pruning: matched columns per selected table, capped.
    const columnsByTable: Record<string, string[]> = {};
    const colItems = [...allItems.values()]
      .filter((h) => h.kind === 'column' && h.columnName && top.includes(h.tableName))
      .sort((a, b) => (fused.get(b.id) ?? 0) - (fused.get(a.id) ?? 0));
    for (const h of colItems) {
      const list = (columnsByTable[h.tableName] ??= []);
      if (list.length < o.maxColumnsPerTable && !list.includes(h.columnName!)) {
        list.push(h.columnName!);
      }
    }

    return {
      tables,
      columnsByTable: Object.keys(columnsByTable).length > 0 ? columnsByTable : undefined,
      confidence: 'high',
    };
  }
}
