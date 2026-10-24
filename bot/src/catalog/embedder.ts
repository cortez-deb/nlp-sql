/**
 * catalog/embedder.ts
 *
 * Embedder interface and Gemini implementation (via the same
 * `@langchain/google-genai` version the nlsql library pins).
 *
 * Items are embedded with the RETRIEVAL_DOCUMENT task type, questions with
 * RETRIEVAL_QUERY. Model and dimension come from config and are recorded in
 * `catalog_meta` so a mismatch can be detected.
 *
 * Privacy: only enriched-schema text (PII columns already removed) and the
 * user's question text are sent to Gemini.
 */

import { GoogleGenerativeAIEmbeddings, } from '@langchain/google-genai';
import { TaskType } from '@google/generative-ai';

export interface Embedder {
  readonly model: string;
  readonly dim: number;
  /** Embed catalog documents (document task type). Same order as input. */
  embedDocuments(texts: string[]): Promise<number[][]>;
  /** Embed a user question (query task type). */
  embedQuery(text: string): Promise<number[]>;
}

export class GeminiEmbedder implements Embedder {
  private readonly docs: GoogleGenerativeAIEmbeddings;
  private readonly query: GoogleGenerativeAIEmbeddings;

  constructor(
    apiKey: string,
    readonly model: string,
    readonly dim: number
  ) {
    const common = {
      apiKey,
      model,
      outputDimensionality: dim,
      stripNewLines: false,
    };
    this.docs = new GoogleGenerativeAIEmbeddings({
      ...common,
      taskType: TaskType.RETRIEVAL_DOCUMENT,
    });
    this.query = new GoogleGenerativeAIEmbeddings({
      ...common,
      taskType: TaskType.RETRIEVAL_QUERY,
    });
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out = await this.docs.embedDocuments(texts);
    this.assertValid(out, texts.length);
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const v = await this.query.embedQuery(text);
    this.assertValid([v], 1);
    return v;
  }

  private assertValid(vectors: number[][], expected: number): void {
    if (vectors.length !== expected || vectors.some((v) => v.length !== this.dim)) {
      // Message carries no text content.
      throw new Error(`Embedding API returned missing or wrong-sized vectors (expected dim ${this.dim})`);
    }
  }
}
