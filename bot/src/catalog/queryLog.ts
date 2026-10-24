/**
 * catalog/queryLog.ts
 *
 * Fire-and-forget logging of each database question into catalog_query_log,
 * plus owner deletion for /forget. Never delays or breaks a reply.
 */

import { extractReferencedTables, type QueryResult } from 'nlsql';
import type { CatalogStore } from './store';

export interface CatalogLog {
  /** Fire-and-forget. Never throws and never rejects. */
  record(ownerId: string, question: string, result: QueryResult): void;
  /** Delete all logged questions of one owner (used by /forget). */
  deleteOwner(ownerId: string): Promise<void>;
}

export class CatalogQueryLog implements CatalogLog {
  constructor(
    private readonly store: Pick<CatalogStore, 'logQuery' | 'deleteOwnerLog'>,
    private readonly databaseId: string,
    private readonly onError: (message: string) => void = () => undefined
  ) {}

  record(ownerId: string, question: string, result: QueryResult): void {
    let used: string[] = [];
    try {
      if (result.sql) used = extractReferencedTables(result.sql);
    } catch {
      used = [];
    }
    this.store
      .logQuery({
        databaseId: this.databaseId,
        ownerId,
        question,
        retrievalMode: result.retrievalMode,
        retrievedTables: result.contextTables ?? [],
        usedTables: used,
        attempts: result.attempts,
        outcome: result.error ? (result.errorKind ?? 'error') : 'ok',
      })
      // Error text only (no question content, no connection details).
      .catch((e: unknown) =>
        this.onError(e instanceof Error ? e.name : 'catalog log write failed')
      );
  }

  async deleteOwner(ownerId: string): Promise<void> {
    await this.store.deleteOwnerLog(this.databaseId, ownerId);
  }
}
