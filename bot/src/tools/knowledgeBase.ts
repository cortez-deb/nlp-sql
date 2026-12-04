/**
 * tools/knowledgeBase.ts
 *
 * "Search Knowledgebase" tool for the bot.
 *
 * Runs a hybrid BM25 + pgvector search over cp_document_chunks in the
 * nlsqlcontrol Postgres database, scoped to the company that owns the
 * chatId / ownerId that made the request.
 *
 * The company lookup works via cp_allowed_numbers (phone_id → company_id),
 * mirroring what the web control plane does for access control.
 */

import { Pool } from 'pg';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface KbHit {
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  content: string;
  score: number;
  pageNumber?: number | null;
  hasTable: boolean;
  hasImage: boolean;
}

export interface KbSearchResult {
  hits: KbHit[];
  companyId: string | null;
  error?: string;
}

// ─── BM25 helpers (same Okapi B M25 used in web/src/lib/bm25.ts) ─────────────

const STOP_WORDS = new Set([
  'a','an','the','and','or','but','in','on','at','to','for','of','with',
  'is','it','this','that','was','are','be','from','by','as','i','you',
  'he','she','we','they','what','which','who','how','when','where','why',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 1 && !STOP_WORDS.has(w));
}

/** BM25 corpus stats needed for scoring. */
interface CorpusStats {
  avgdl: number;
  docCount: number;
  df: Record<string, number>; // document frequency per term
}

async function fetchCorpusStats(pool: Pool, companyId: string, terms: string[]): Promise<CorpusStats> {
  // Approximate: use tf_json keys to count docs containing each term
  const [statsRes, dfRows] = await Promise.all([
    pool.query<{ count: string; avgdl: string }>(
      `SELECT count(*)::text AS count, avg(c.token_count)::text AS avgdl
         FROM cp_document_chunks c
         JOIN cp_documents d ON d.id = c.document_id
        WHERE c.company_id = $1
          AND d.status = 'indexed'`,
      [companyId],
    ),
    terms.length > 0
      ? pool.query<{ term: string; df: string }>(
          `SELECT term, count(*) AS df
             FROM cp_document_chunks c
             JOIN cp_documents d ON d.id = c.document_id,
                  jsonb_object_keys(c.tf_json) AS term
            WHERE c.company_id = $1
              AND d.status = 'indexed'
              AND term = ANY($2::text[])
            GROUP BY term`,
          [companyId, terms],
        )
      : Promise.resolve({ rows: [] as { term: string; df: string }[] }),
  ]);

  const docCount = parseInt(statsRes.rows[0]?.count ?? '0', 10);
  const avgdl = parseFloat(statsRes.rows[0]?.avgdl ?? '0');
  const df: Record<string, number> = {};
  for (const row of dfRows.rows) {
    df[row.term] = parseInt(row.df, 10);
  }
  return { docCount, avgdl, df };
}

function okapi(tf: number, df: number, docCount: number, dl: number, avgdl: number, k1 = 1.5, b = 0.75): number {
  if (docCount === 0 || df === 0) return 0;
  const idf = Math.log((docCount - df + 0.5) / (df + 0.5) + 1);
  return idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgdl))));
}

/** Fetch BM25 hits from Postgres using tf_json. */
async function bm25Search(
  pool: Pool,
  companyId: string,
  query: string,
  limit: number,
): Promise<Map<string, number>> {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return new Map();

  const stats = await fetchCorpusStats(pool, companyId, terms);
  if (stats.docCount === 0) return new Map();

  // Fetch candidate rows that contain at least one query term
  const rows = await pool.query<{
    id: string;
    token_count: number;
    tf_json: Record<string, number>;
  }>(
    `SELECT c.id, c.token_count,
            (SELECT jsonb_object_agg(key, value)
               FROM jsonb_each_text(c.tf_json) AS t(key, value)
              WHERE key = ANY($2::text[])) AS tf_json
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id
      WHERE c.company_id = $1
        AND d.status = 'indexed'
        AND c.tf_json ?| $2::text[]
      LIMIT ${limit * 5}`,
    [companyId, terms],
  );

  const scores = new Map<string, number>();
  for (const row of rows.rows) {
    const tf = row.tf_json ?? {};
    let score = 0;
    for (const term of terms) {
      const termTf = typeof tf[term] === 'number' ? tf[term] : (tf[term] ? parseFloat(tf[term] as unknown as string) : 0);
      score += okapi(termTf, stats.df[term] ?? 0, stats.docCount, row.token_count, stats.avgdl);
    }
    if (score > 0) scores.set(row.id, score);
  }
  return scores;
}

// ─── Vector search ────────────────────────────────────────────────────────────

async function vectorSearch(
  pool: Pool,
  companyId: string,
  queryEmbedding: number[],
  limit: number,
): Promise<Map<string, number>> {
  const literal = `[${queryEmbedding.join(',')}]`;
  const rows = await pool.query<{ id: string; score: number }>(
    `SELECT c.id, 1 - (c.embedding <=> $2::vector) AS score
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id
      WHERE c.company_id = $1
        AND d.status = 'indexed'
        AND c.embedding IS NOT NULL
      ORDER BY c.embedding <=> $2::vector ASC
      LIMIT $3`,
    [companyId, literal, limit],
  );
  const scores = new Map<string, number>();
  for (const row of rows.rows) {
    scores.set(row.id, typeof row.score === 'number' ? row.score : parseFloat(row.score as unknown as string));
  }
  return scores;
}

// ─── Embedding ────────────────────────────────────────────────────────────────

async function getEmbedding(apiKey: string, text: string): Promise<number[] | null> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'models/gemini-embedding-001',
          content: { parts: [{ text }] },
          taskType: 'RETRIEVAL_QUERY',
        }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return null;
    const json = await res.json() as { embedding?: { values?: number[] } };
    return json.embedding?.values ?? null;
  } catch {
    return null;
  }
}

// ─── Company lookup ───────────────────────────────────────────────────────────

export interface AllowedSenderMatch {
  companyId: string;
  ownerId: string;
}

function buildPhoneCandidates(rawIds: Array<string | undefined>): string[] {
  const candidates = new Set<string>();
  for (const raw of rawIds) {
    if (!raw) continue;
    const bare = raw.replace(/@c\.us$|@lid$/, '').trim();
    if (!bare) continue;
    candidates.add(raw.trim());
    candidates.add(bare);
    candidates.add(`${bare}@c.us`);
    if (bare.startsWith('254') && bare.length === 12) {
      candidates.add(`0${bare.slice(3)}`);
    }
  }
  return [...candidates];
}

/**
 * Resolves a WhatsApp sender (chatId / senderId / senderPhone) against
 * cp_allowed_numbers joined with active cp_companies.
 */
export async function resolveAllowedSender(
  pool: Pool,
  chatId: string,
  senderId?: string,
  senderPhone?: string,
): Promise<AllowedSenderMatch | null> {
  const candidates = buildPhoneCandidates([chatId, senderId, senderPhone]);
  if (candidates.length === 0) return null;

  const res = await pool.query<{ company_id: string; owner_id: string }>(
    `SELECT n.company_id, n.owner_id
       FROM cp_allowed_numbers n
       JOIN cp_companies c ON c.id = n.company_id
      WHERE n.phone_id = ANY($1::text[])
        AND n.active = true
        AND c.active = true
      ORDER BY n.created_at DESC
      LIMIT 1`,
    [candidates],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { companyId: row.company_id, ownerId: row.owner_id };
}

/**
 * Resolves a WhatsApp chatId → company_id via cp_allowed_numbers.
 * The chatId stored in cp_allowed_numbers is the phone_id (e.g. "254712345678")
 * or with @c.us suffix. We try both.
 */
export async function resolveCompanyId(pool: Pool, chatId: string): Promise<string | null> {
  const match = await resolveAllowedSender(pool, chatId);
  return match?.companyId ?? null;
}

// ─── Chunk fetch ──────────────────────────────────────────────────────────────

async function fetchChunks(
  pool: Pool,
  ids: string[],
): Promise<Map<string, { documentId: string; documentName: string; chunkIndex: number; content: string; pageNumber: number | null; hasTable: boolean; hasImage: boolean }>> {
  if (ids.length === 0) return new Map();

  const rows = await pool.query<{
    id: string;
    document_id: string;
    document_name: string;
    chunk_index: number;
    content: string;
    page_number: number | null;
    has_table: boolean;
    has_image: boolean;
  }>(
    `SELECT c.id, c.document_id, d.name AS document_name, c.chunk_index,
            c.content, c.page_number, c.has_table, c.has_image
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id
      WHERE c.id = ANY($1::uuid[])`,
    [ids],
  );

  const map = new Map<string, { documentId: string; documentName: string; chunkIndex: number; content: string; pageNumber: number | null; hasTable: boolean; hasImage: boolean }>();
  for (const row of rows.rows) {
    map.set(row.id, {
      documentId: row.document_id,
      documentName: row.document_name,
      chunkIndex: row.chunk_index,
      content: row.content,
      pageNumber: row.page_number,
      hasTable: row.has_table,
      hasImage: row.has_image,
    });
  }
  return map;
}

// ─── Main search ──────────────────────────────────────────────────────────────

export async function searchKnowledgeBase(
  pool: Pool,
  chatId: string,
  query: string,
  geminiApiKey: string,
  topN = 5,
  companyIdOverride?: string | null,
): Promise<KbSearchResult> {
  try {
    const companyId = companyIdOverride ?? (await resolveCompanyId(pool, chatId));
    if (!companyId) {
      return { hits: [], companyId: null, error: 'No company found for this chat.' };
    }

    const legDepth = Math.max(topN * 4, 20);
    const rrfK = 60;

    // Run BM25 and embedding in parallel
    const [bm25Scores, queryVec] = await Promise.all([
      bm25Search(pool, companyId, query, legDepth),
      getEmbedding(geminiApiKey, query),
    ]);

    const vecScores = queryVec
      ? await vectorSearch(pool, companyId, queryVec, legDepth)
      : new Map<string, number>();

    // RRF fusion
    const rrfScores = new Map<string, number>();

    const bm25Sorted = [...bm25Scores.entries()].sort((a, b) => b[1] - a[1]);
    bm25Sorted.forEach(([id], idx) => {
      rrfScores.set(id, (rrfScores.get(id) ?? 0) + 1 / (rrfK + idx + 1));
    });

    const vecSorted = [...vecScores.entries()].sort((a, b) => b[1] - a[1]);
    vecSorted.forEach(([id], idx) => {
      rrfScores.set(id, (rrfScores.get(id) ?? 0) + 1 / (rrfK + idx + 1));
    });

    const topIds = [...rrfScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, topN)
      .map(([id]) => id);

    const chunks = await fetchChunks(pool, topIds);

    const hits: KbHit[] = topIds
      .map((id): KbHit | null => {
        const chunk = chunks.get(id);
        if (!chunk) return null;
        return {
          chunkId: id,
          documentId: chunk.documentId,
          documentName: chunk.documentName,
          chunkIndex: chunk.chunkIndex,
          content: chunk.content,
          score: rrfScores.get(id) ?? 0,
          pageNumber: chunk.pageNumber,
          hasTable: chunk.hasTable,
          hasImage: chunk.hasImage,
        };
      })
      .filter((h): h is KbHit => h !== null);

    return { hits, companyId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { hits: [], companyId: null, error: message };
  }
}

// ─── Format reply ─────────────────────────────────────────────────────────────

/**
 * Formats knowledge base search results into a WhatsApp-friendly reply.
 * Content is capped to avoid huge messages.
 */
export function formatKbReply(result: KbSearchResult, query: string): string {
  if (result.error && result.hits.length === 0) {
    return `❌ Knowledge base search failed: ${result.error}`;
  }
  if (result.hits.length === 0) {
    return `🔍 No documents found for: _"${query}"_\n\nTry uploading relevant documents through the dashboard first.`;
  }

  const lines: string[] = [`🔍 *Knowledge Base Results for:* _"${query}"_\n`];

  for (let i = 0; i < result.hits.length; i++) {
    const hit = result.hits[i];
    const badge = hit.hasTable ? ' 📊' : hit.hasImage ? ' 🖼️' : '';
    const page = hit.pageNumber != null ? ` · p.${hit.pageNumber}` : '';
    const preview = hit.content.length > 400
      ? hit.content.slice(0, 397) + '…'
      : hit.content;

    lines.push(`*${i + 1}. ${hit.documentName}*${badge}${page}`);
    lines.push(preview);
    if (i < result.hits.length - 1) lines.push('');
  }

  return lines.join('\n');
}
