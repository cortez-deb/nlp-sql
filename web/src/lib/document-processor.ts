/**
 * document-processor.ts
 *
 * Ports the pipeline from advanced.doc.processor.ts into the web/Postgres stack.
 *
 * Pipeline:
 *  1. Unstructured API (hi_res) → structured elements with tables & images
 *     - PDFs > PDF_BATCH_THRESHOLD_PAGES are split into page-batches (pdf-lib)
 *       and processed concurrently, then re-joined in order.
 *  2. groupElementsIntoChunks() → semantic chunks (title boundaries / char cap)
 *  3. enhanceChunks() → AI summary (gemini-2.5-flash) for chunks with tables/images
 *  4. BM25: tokenize rawText → tf_json stored in Postgres (web/src/lib/bm25.ts)
 *  5. Vector: embed AI-enhanced text → pgvector (768-dim, gemini-embedding-001)
 *  6. Fallback for .txt / .md / .markdown / .csv / .json (plain-text chunking)
 */

import fs from "node:fs/promises";
import path from "node:path";
import mammoth from "mammoth";
import { PDFDocument } from "pdf-lib";
import { GoogleGenAI } from "@google/genai";
import { decryptSecret, pool } from "@/lib/control-plane";
import { bm25SearchPostgres, computeTermFreq, tokenize } from "@/lib/bm25";

// ─── Constants ────────────────────────────────────────────────────────────────

export const EMBEDDING_MODEL = "gemini-embedding-001";
export const EMBEDDING_DIM   = 768;
const AI_SUMMARY_MODEL       = "gemini-2.5-flash";

/** PDFs with more pages than this get split into batches. */
const PDF_BATCH_THRESHOLD_PAGES  = 20;
/** Pages per Unstructured request when batching. */
const PDF_BATCH_PAGES_PER_CHUNK  = 8;
/** Max concurrent Unstructured requests during batching. */
const PDF_BATCH_CONCURRENCY      = 2;

/** Chunk sizing for Unstructured output. */
const CHUNK_MAX_CHARS  = 3000;
const CHUNK_SOFT_BREAK = 2400;
const CHUNK_MIN_CHARS  = 500;

/** Chunk size for plain-text fallback. */
const PLAIN_CHUNK_SIZE    = 1000;
const PLAIN_CHUNK_OVERLAP = 200;

// ─── Types ────────────────────────────────────────────────────────────────────

interface UnstructuredElement {
  type: string;
  text: string;
  metadata: {
    page_number?: number;
    text_as_html?: string;
    image_base64?: string;
    filename?: string;
    [key: string]: unknown;
  };
}

interface ProcessedChunk {
  /** Text to embed — may be AI-enhanced when tables/images are present. */
  text: string;
  /** Original extracted text — used for BM25 tokenisation. */
  rawText: string;
  tables: string[];        // HTML table strings
  images: string[];        // base64 image strings
  types: string[];         // e.g. ["text"], ["text","table"]
  pageNumber?: number;
}

// ─── Unstructured API ────────────────────────────────────────────────────────

function unstructuredUrl(): string {
  return `${(process.env.UNSTRUCTURED_API_URL ?? "http://localhost:8000").replace(/\/+$/, "")}/general/v0/general`;
}

async function partitionBufferWithUnstructured(
  buffer: Buffer,
  filename: string,
  mimeType: string,
  timeoutMs = 1_000_000,
): Promise<UnstructuredElement[]> {
  const formData = new FormData();
  formData.append("files", new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
  formData.append("strategy", "hi_res");
  formData.append("infer_table_structure", "true");
  formData.append("extract_image_block_types", "Image");
  formData.append("extract_image_block_to_payload", "true");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(unstructuredUrl(), {
      method: "POST",
      headers: {
        "unstructured-api-key": process.env.UNSTRUCTURED_API_KEY ?? "",
      },
      body: formData,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Unstructured API ${res.status}: ${await res.text()}`);
    }
    return res.json() as Promise<UnstructuredElement[]>;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`Unstructured API timed out after ${timeoutMs / 1000}s (${filename})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function splitPdfIntoBatches(buffer: Buffer, pagesPerBatch: number): Promise<Buffer[]> {
  const srcDoc = await PDFDocument.load(buffer);
  const totalPages = srcDoc.getPageCount();
  const batches: Buffer[] = [];

  for (let start = 0; start < totalPages; start += pagesPerBatch) {
    const end = Math.min(start + pagesPerBatch, totalPages);
    const batch = await PDFDocument.create();
    const indices = Array.from({ length: end - start }, (_, i) => start + i);
    const copied = await batch.copyPages(srcDoc, indices);
    copied.forEach((p) => batch.addPage(p));
    batches.push(Buffer.from(await batch.save()));
  }

  return batches;
}

async function partitionPdfInBatches(buffer: Buffer, filename: string): Promise<UnstructuredElement[]> {
  const batches = await splitPdfIntoBatches(buffer, PDF_BATCH_PAGES_PER_CHUNK);
  const results: UnstructuredElement[][] = new Array(batches.length);

  let next = 0;
  async function worker() {
    while (next < batches.length) {
      const i = next++;
      const pageOffset = i * PDF_BATCH_PAGES_PER_CHUNK;
      const elements = await partitionBufferWithUnstructured(
        batches[i]!,
        `batch_${i}_${filename}`,
        "application/pdf",
        180_000,
      );
      for (const el of elements) {
        if (typeof el.metadata.page_number === "number") {
          el.metadata.page_number += pageOffset;
        }
      }
      results[i] = elements;
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(PDF_BATCH_CONCURRENCY, batches.length) }, worker),
  );

  return results.flat();
}

function mimeTypeFor(ext: string): string {
  const map: Record<string, string> = {
    ".pdf":  "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc":  "application/msword",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".txt":  "text/plain",
    ".md":   "text/markdown",
    ".html": "text/html",
  };
  return map[ext] ?? "application/octet-stream";
}

// ─── Semantic chunking ────────────────────────────────────────────────────────

function groupElementsIntoChunks(elements: UnstructuredElement[]): ProcessedChunk[] {
  const chunks: ProcessedChunk[] = [];

  let rawText = "";
  let tables: string[] = [];
  let images: string[] = [];
  let types = new Set<string>(["text"]);
  let pageNumber: number | undefined;

  const flush = () => {
    if (!rawText.trim() && !tables.length && !images.length) return;
    chunks.push({
      text: rawText,
      rawText,
      tables: [...tables],
      images: [...images],
      types: [...types],
      pageNumber,
    });
    rawText = "";
    tables = [];
    images = [];
    types = new Set(["text"]);
    pageNumber = undefined;
  };

  for (const el of elements) {
    if (pageNumber === undefined && el.metadata.page_number !== undefined) {
      pageNumber = el.metadata.page_number;
    }

    // Start a new chunk on section titles (unless the current chunk is tiny)
    if (el.type === "Title" && rawText.length > CHUNK_MIN_CHARS) {
      flush();
    }

    if (el.type === "Table") {
      types.add("table");
      tables.push(el.metadata.text_as_html ?? el.text);
      rawText += `\n[TABLE]\n${el.text}\n`;
    } else if (el.type === "Image") {
      types.add("image");
      if (el.metadata.image_base64) images.push(el.metadata.image_base64);
      rawText += `\n[IMAGE: ${el.text ?? ""}]\n`;
    } else {
      rawText += `\n${el.text}`;
    }

    if (rawText.length >= CHUNK_MAX_CHARS) {
      flush();
    } else if (rawText.length >= CHUNK_SOFT_BREAK && el.type === "NarrativeText") {
      flush();
    }
  }

  flush();
  return chunks;
}

// ─── Plain-text fallback chunker ─────────────────────────────────────────────

function plainTextToChunks(text: string, chunkSize = PLAIN_CHUNK_SIZE, overlap = PLAIN_CHUNK_OVERLAP): ProcessedChunk[] {
  const normalized = text.trim();
  if (!normalized) return [];
  const chunks: ProcessedChunk[] = [];
  let start = 0;
  while (start < normalized.length) {
    const end = Math.min(start + chunkSize, normalized.length);
    const raw = normalized.slice(start, end);
    chunks.push({ text: raw, rawText: raw, tables: [], images: [], types: ["text"] });
    if (end === normalized.length) break;
    start += chunkSize - overlap;
  }
  return chunks;
}

// ─── AI-enhanced summaries ────────────────────────────────────────────────────

async function createAiEnhancedSummary(
  apiKey: string,
  chunk: ProcessedChunk,
  precedingText?: string,
): Promise<string> {
  try {
    const ai = new GoogleGenAI({ apiKey });
    let prompt = "You are creating a searchable description for document retrieval.\n";
    if (precedingText?.trim()) {
      prompt += `\nPRECEDING CONTEXT:\n${precedingText.trim()}\n`;
    }
    prompt += `\nTEXT CONTENT:\n${chunk.rawText}\n`;
    if (chunk.tables.length) {
      prompt += "\nTABLES (HTML):\n";
      chunk.tables.forEach((t, i) => (prompt += `Table ${i + 1}:\n${t}\n\n`));
    }
    prompt += `\nYOUR TASK:\nWrite a comprehensive, searchable description covering:\n1. Key facts, numbers, and data points from text and tables\n2. Main topics and concepts discussed\n3. Questions this content could answer\n4. Visual content analysis (charts, diagrams)\n5. Alternative search terms users might use\n\nBe detailed and optimise for findability.\n\nSEARCHABLE DESCRIPTION:`;

    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
      { text: prompt },
    ];
    for (const b64 of chunk.images) {
      parts.push({ inlineData: { mimeType: "image/jpeg", data: b64 } });
    }

    const result = await ai.models.generateContent({
      model: AI_SUMMARY_MODEL,
      contents: [{ role: "user", parts }],
    });
    return result.text ?? chunk.rawText;
  } catch {
    let fallback = chunk.rawText.slice(0, 300);
    if (chunk.tables.length) fallback += ` [${chunk.tables.length} table(s)]`;
    if (chunk.images.length) fallback += ` [${chunk.images.length} image(s)]`;
    return fallback;
  }
}

async function enhanceChunks(apiKey: string, chunks: ProcessedChunk[]): Promise<ProcessedChunk[]> {
  const enhanced: ProcessedChunk[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = { ...chunks[i]! };
    const hasText = chunk.text.trim().length >= 50;
    if ((chunk.tables.length || chunk.images.length) && hasText) {
      chunk.text = await createAiEnhancedSummary(
        apiKey,
        chunk,
        i > 0 ? chunks[i - 1]!.text : undefined,
      );
    }
    enhanced.push(chunk);
  }
  return enhanced;
}

// ─── Embedding & helpers ──────────────────────────────────────────────────────

async function getEmbedding(apiKey: string, text: string): Promise<number[]> {
  const ai = new GoogleGenAI({ apiKey });
  const res = await ai.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: text,
    config: { outputDimensionality: EMBEDDING_DIM },
  });
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length !== EMBEDDING_DIM) {
    throw new Error(`Embedding API returned missing or wrong-sized vector (expected ${EMBEDDING_DIM})`);
  }
  return values;
}

function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}

async function resolveCompanyGeminiKey(companyId: string): Promise<string> {
  const res = await pool.query<{ llm_api_key_ciphertext: string | null }>(
    `SELECT llm_api_key_ciphertext FROM cp_companies WHERE id = $1`,
    [companyId],
  );
  const encrypted = res.rows[0]?.llm_api_key_ciphertext;
  if (encrypted) {
    try { return decryptSecret(encrypted); } catch { /* fall through */ }
  }
  const envKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!envKey) {
    throw new Error("No Gemini API key configured for this company or in GEMINI_API_KEY / GOOGLE_API_KEY");
  }
  return envKey;
}

// ─── Extraction entry-point ───────────────────────────────────────────────────

const UNSTRUCTURED_TYPES = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xls", ".html", ".md", ".markdown"]);

async function extractAndChunk(
  filePath: string,
  originalName: string,
  apiKey: string,
  options?: { chunkSize?: number; chunkOverlap?: number },
): Promise<ProcessedChunk[]> {
  const ext = path.extname(originalName || filePath).toLowerCase();

  if (UNSTRUCTURED_TYPES.has(ext)) {
    const buffer = await fs.readFile(filePath);
    let elements: UnstructuredElement[];

    if (ext === ".pdf") {
      const srcDoc = await PDFDocument.load(buffer);
      const pageCount = srcDoc.getPageCount();
      if (pageCount > PDF_BATCH_THRESHOLD_PAGES) {
        elements = await partitionPdfInBatches(buffer, path.basename(originalName));
      } else {
        elements = await partitionBufferWithUnstructured(buffer, path.basename(originalName), "application/pdf");
      }
    } else {
      // For .md / .markdown processed via Unstructured, check if server is configured
      const unstructuredConfigured = !!process.env.UNSTRUCTURED_API_URL;
      if (!unstructuredConfigured && (ext === ".md" || ext === ".markdown" || ext === ".txt")) {
        // Plain-text fallback
        const text = await fs.readFile(filePath, "utf-8");
        return plainTextToChunks(text, options?.chunkSize, options?.chunkOverlap);
      }
      elements = await partitionBufferWithUnstructured(
        buffer,
        path.basename(originalName),
        mimeTypeFor(ext),
      );
    }

    const chunks = groupElementsIntoChunks(elements);
    return enhanceChunks(apiKey, chunks);
  }

  // Plain-text fallback: .txt, .csv, .json
  if (ext === ".docx") {
    const buffer = await fs.readFile(filePath);
    const { value } = await mammoth.extractRawText({ buffer });
    return plainTextToChunks(value, options?.chunkSize, options?.chunkOverlap);
  }

  const text = await fs.readFile(filePath, "utf-8");
  return plainTextToChunks(text, options?.chunkSize, options?.chunkOverlap);
}

// ─── Public: ingest a document ───────────────────────────────────────────────

export interface IngestResult {
  documentId: string;
  chunkCount: number;
  status: "indexed" | "failed";
  error?: string;
}

/**
 * Ingests a single cp_documents record using the advanced pipeline:
 *  - Unstructured API (hi_res) for structured extraction
 *  - Semantic chunking on title boundaries
 *  - AI-enhanced summaries for table/image chunks (gemini-2.5-flash)
 *  - BM25 tf_json (from rawText) + pgvector embedding (from AI-enhanced text)
 *  - Stores full metadata (content_types, page_number, tables_html, has_table, has_image)
 *  - Updates cp_documents.status → 'indexed' or 'failed'
 */
export async function ingestDocument(
  documentId: string,
  options?: { chunkSize?: number; chunkOverlap?: number },
): Promise<IngestResult> {
  const docRes = await pool.query<{
    id: string;
    company_id: string;
    name: string;
    original_name: string;
    mime_type: string;
    byte_size: number;
    storage_key: string;
  }>(
    `SELECT id, company_id, name, original_name, mime_type, byte_size, storage_key
       FROM cp_documents WHERE id = $1 AND status != 'removed'`,
    [documentId],
  );

  const doc = docRes.rows[0];
  if (!doc) throw new Error(`Document ${documentId} not found`);

  await pool.query(
    `UPDATE cp_documents SET status = 'processing', status_detail = NULL WHERE id = $1`,
    [documentId],
  );

  try {
    const storageRoot = path.resolve(
      /*turbopackIgnore: true*/ process.env.DOCUMENT_STORAGE_DIR ?? "./storage/documents",
    );
    const filePath = path.join(/*turbopackIgnore: true*/ storageRoot, doc.company_id, doc.storage_key);

    const apiKey = await resolveCompanyGeminiKey(doc.company_id);
    const chunks = await extractAndChunk(filePath, doc.original_name, apiKey, options);

    if (chunks.length === 0) throw new Error("Document contains no extractable text");

    // Build BM25 term-frequencies + embeddings (using AI-enhanced text for vectors)
    const prepared = await Promise.all(
      chunks.map(async (chunk, index) => {
        const tokens = tokenize(chunk.rawText);        // BM25 on rawText
        const tf = computeTermFreq(tokens);
        const embedding = await getEmbedding(apiKey, chunk.text); // vector on enhanced text
        return {
          index,
          content: chunk.text,
          rawText: chunk.rawText,
          tokenCount: tokens.length,
          tf,
          embeddingLiteral: toVectorLiteral(embedding),
          contentTypes: chunk.types.join("+"),
          pageNumber: chunk.pageNumber ?? null,
          hasTable: chunk.tables.length > 0,
          hasImage: chunk.images.length > 0,
          tablesHtml: chunk.tables.length > 0 ? JSON.stringify(chunk.tables) : null,
          // Images are stored as base64 in metadata_json (not persisted to disk here)
          metadata: {
            filename: doc.original_name,
            mimeType: doc.mime_type,
            byteSize: Number(doc.byte_size),
            contentTypes: chunk.types,
            pageNumber: chunk.pageNumber ?? null,
            hasTable: chunk.tables.length > 0,
            hasImage: chunk.images.length > 0,
            imageCount: chunk.images.length,
          },
        };
      }),
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM cp_document_chunks WHERE document_id = $1`, [documentId]);

      for (const item of prepared) {
        await client.query(
          `INSERT INTO cp_document_chunks
             (document_id, company_id, chunk_index, content, raw_text, token_count,
              tf_json, embedding, content_types, page_number, has_table, has_image,
              tables_html, metadata_json)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::vector,$9,$10,$11,$12,$13,$14::jsonb)`,
          [
            documentId,
            doc.company_id,
            item.index,
            item.content,
            item.rawText,
            item.tokenCount,
            JSON.stringify(item.tf),
            item.embeddingLiteral,
            item.contentTypes,
            item.pageNumber,
            item.hasTable,
            item.hasImage,
            item.tablesHtml,
            JSON.stringify(item.metadata),
          ],
        );
      }

      await client.query(
        `UPDATE cp_documents
            SET status = 'indexed', status_detail = $2, indexed_at = now()
          WHERE id = $1`,
        [documentId, `${prepared.length} chunks indexed`],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    return { documentId, chunkCount: prepared.length, status: "indexed" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await pool
      .query(
        `UPDATE cp_documents SET status = 'failed', status_detail = $2 WHERE id = $1`,
        [documentId, message.slice(0, 500)],
      )
      .catch(() => undefined);
    return { documentId, chunkCount: 0, status: "failed", error: message };
  }
}

// ─── Public: hybrid search ────────────────────────────────────────────────────

export interface HybridSearchHit {
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  content: string;
  score: number;
  bm25Score: number | null;
  vectorScore: number | null;
  contentTypes?: string;
  pageNumber?: number | null;
  hasTable?: boolean;
  hasImage?: boolean;
}

/**
 * Hybrid search over cp_document_chunks: BM25 (Postgres tf_json) + pgvector cosine,
 * fused with RRF (k=60).
 */
export async function hybridSearchDocuments(
  companyId: string,
  query: string,
  topN = 10,
): Promise<HybridSearchHit[]> {
  const legDepth = Math.max(topN * 3, 20);
  const rrfK = 60;

  const apiKey = await resolveCompanyGeminiKey(companyId);
  const [bm25Hits, queryVec] = await Promise.all([
    bm25SearchPostgres(pool, companyId, query, legDepth),
    getEmbedding(apiKey, query),
  ]);

  const vecRes = await pool.query<{
    id: string;
    document_id: string;
    document_name: string;
    chunk_index: number;
    content: string;
    score: number;
    content_types: string | null;
    page_number: number | null;
    has_table: boolean;
    has_image: boolean;
  }>(
    `SELECT c.id, c.document_id, d.name AS document_name, c.chunk_index, c.content,
            1 - (c.embedding <=> $2::vector) AS score,
            c.content_types, c.page_number, c.has_table, c.has_image
       FROM cp_document_chunks c
       JOIN cp_documents d ON d.id = c.document_id
      WHERE c.company_id = $1
        AND d.status = 'indexed'
        AND c.embedding IS NOT NULL
      ORDER BY c.embedding <=> $2::vector ASC
      LIMIT $3`,
    [companyId, toVectorLiteral(queryVec), legDepth],
  );

  const combined = new Map<string, HybridSearchHit>();

  bm25Hits.forEach((hit, idx) => {
    const rrf = 1 / (rrfK + idx + 1);
    combined.set(hit.chunkId, {
      chunkId: hit.chunkId,
      documentId: hit.documentId,
      documentName: hit.documentName,
      chunkIndex: hit.chunkIndex,
      content: hit.content,
      score: rrf,
      bm25Score: hit.score,
      vectorScore: null,
    });
  });

  vecRes.rows.forEach((row, idx) => {
    const rrf = 1 / (rrfK + idx + 1);
    const existing = combined.get(row.id);
    if (existing) {
      existing.score += rrf;
      existing.vectorScore = row.score;
      existing.contentTypes = row.content_types ?? undefined;
      existing.pageNumber = row.page_number;
      existing.hasTable = row.has_table;
      existing.hasImage = row.has_image;
    } else {
      combined.set(row.id, {
        chunkId: row.id,
        documentId: row.document_id,
        documentName: row.document_name,
        chunkIndex: row.chunk_index,
        content: row.content,
        score: rrf,
        bm25Score: null,
        vectorScore: row.score,
        contentTypes: row.content_types ?? undefined,
        pageNumber: row.page_number,
        hasTable: row.has_table,
        hasImage: row.has_image,
      });
    }
  });

  return Array.from(combined.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);
}
