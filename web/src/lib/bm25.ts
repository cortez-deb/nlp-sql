import type { Pool } from "pg";
import { PorterStemmer } from "natural";
import { removeStopwords } from "stopword";

export const BM25_K1 = 1.5; // term frequency saturation
export const BM25_B = 0.75; // length normalization factor

export interface Bm25Hit {
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  score: number;
  content: string;
}

/**
 * Tokenizes a given text string for indexing and searching.
 * Reused from bm25.ts:
 * 1. Lowercase
 * 2. Split on non-alphanumeric
 * 3. Filter terms with length <= 2
 * 4. Remove English stopwords
 * 5. Porter stemmer
 */
export function tokenize(text: string): string[] {
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2);
  const withoutStops = removeStopwords(raw);
  return withoutStops.map((t: string) => PorterStemmer.stem(t));
}

export function computeTermFreq(tokens: string[]): Record<string, number> {
  const tf: Record<string, number> = {};
  for (const token of tokens) {
    tf[token] = (tf[token] ?? 0) + 1;
  }
  return tf;
}

/**
 * Performs Okapi BM25 search against `cp_document_chunks` in Postgres
 * for a given company, reusing the scoring formula from bm25.ts.
 */
export async function bm25SearchPostgres(
  pool: Pool,
  companyId: string,
  query: string,
  topN = 15,
): Promise<Bm25Hit[]> {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return [];

  const uniqueQueryTokens = Array.from(new Set(queryTokens));

  // 1. Fetch corpus metadata for indexed documents of this company
  const metaRes = await pool.query<{ total_chunks: number; avg_length: number }>(
    `SELECT COUNT(*)::int AS total_chunks,
            COALESCE(AVG(c.token_count), 0)::float8 AS avg_length
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id
      WHERE c.company_id = $1
        AND d.status = 'indexed'
        AND c.token_count > 0`,
    [companyId],
  );

  const totalChunks = metaRes.rows[0]?.total_chunks ?? 0;
  const avgLength = metaRes.rows[0]?.avg_length ?? 0;
  if (totalChunks === 0 || avgLength === 0) return [];

  // 2. Fetch document frequencies (DF) for query terms
  const dfRes = await pool.query<{ term: string; df: number }>(
    `SELECT term, COUNT(*)::int AS df
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id,
            LATERAL jsonb_object_keys(c.tf_json) AS term
      WHERE c.company_id = $1
        AND d.status = 'indexed'
        AND c.tf_json ?| $2::text[]
        AND term = ANY($2::text[])
      GROUP BY term`,
    [companyId, uniqueQueryTokens],
  );

  const dfMap: Record<string, number> = {};
  for (const row of dfRes.rows) {
    dfMap[row.term] = row.df;
  }

  // 3. Fetch candidate chunks containing at least one query term
  const candRes = await pool.query<{
    id: string;
    document_id: string;
    document_name: string;
    chunk_index: number;
    content: string;
    token_count: number;
    tf_json: Record<string, number>;
  }>(
    `SELECT c.id, c.document_id, d.name AS document_name, c.chunk_index,
            c.content, c.token_count, c.tf_json
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id
      WHERE c.company_id = $1
        AND d.status = 'indexed'
        AND c.tf_json ?| $2::text[]`,
    [companyId, uniqueQueryTokens],
  );

  if (candRes.rows.length === 0) return [];

  // 4. Score each candidate using Okapi BM25
  const scored: Bm25Hit[] = [];
  for (const row of candRes.rows) {
    const docLength = row.token_count;
    if (docLength <= 0) continue;

    let score = 0;
    for (const term of queryTokens) {
      const tf = Number(row.tf_json?.[term] ?? 0);
      if (tf === 0) continue;

      const df = dfMap[term] ?? 0;
      if (df === 0) continue;

      const idf = Math.log((totalChunks - df + 0.5) / (df + 0.5) + 1);
      const tfNorm =
        (tf * (BM25_K1 + 1)) /
        (tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / avgLength)));

      score += idf * tfNorm;
    }

    if (score > 0) {
      scored.push({
        chunkId: row.id,
        documentId: row.document_id,
        documentName: row.document_name,
        chunkIndex: row.chunk_index,
        score,
        content: row.content,
      });
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, topN);
}
