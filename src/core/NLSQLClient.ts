/**
 * core/NLSQLClient.ts
 *
 * NLSQLClient is the main entry point for users of the nlsql library.
 */

import { MySQLAdapter } from '../db/MySQLAdapter';
import type { RowStream } from '../db/MySQLAdapter';
import { SqlRejectedError } from './errors';
import { GeminiLLM } from '../llm/GeminiLLM';
import { BaseLLM } from '../llm/BaseLLM';
import type { IEnrichmentStore } from '../storage/IEnrichmentStore';
import { FileEnrichmentStore } from '../storage/FileEnrichmentStore';
import { MySQLEnrichmentStore } from '../storage/EnrichmentStore';
import { SchemaEnricher } from './SchemaEnricher';
import { SQLValidator } from '../validation/SQLValidator';

import type {
  MySQLConnectionConfig,
  LLMConfig,
  QueryResult,
  QueryErrorKind,
  QueryOptions,
  EnrichmentOptions,
  EnrichedTable,
  TableRetriever,
} from '../types';

import type { EnrichmentSummary, EnrichmentProgress } from './SchemaEnricher';

export interface NLSQLClientConfig {
  db: MySQLConnectionConfig;
  llm: LLMConfig;
  storage?:
    | { type: 'file'; path?: string }
    | { type: 'mysql'; admin?: MySQLConnectionConfig };
  security?: { queryTimeoutMs?: number; maxRows?: number };
  schema?: { excludeTables?: string[]; excludeColumns?: string[] };
  /** Defaults used by openRowStream() (CSV export). */
  export?: { timeoutMs?: number };
  /**
   * Phase 6: optional hybrid retriever (BM25 + vector).
   * When set and the enriched table count exceeds `retrieval.minTables`,
   * this is called instead of the built-in lexical ranker.
   * Any failure falls back to the lexical ranker transparently.
   */
  retriever?: TableRetriever;
  /** Phase 6: tuning for the retrieval step. */
  retrieval?: {
    /**
     * Minimum number of enriched tables that triggers retrieval.
     * Below this threshold all tables are included (same as today).
     * Default: 12.
     */
    minTables?: number;
  };
}


function isTimeoutMySQLError(err: any): boolean {
  if (!err || typeof err !== 'object') return false;
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    err.code === 'PROTOCOL_SEQUENCE_TIMEOUT' ||
    err.code === 'ER_QUERY_TIMEOUT' ||
    err.code === 'ABORT_ERR' ||
    err.errno === 3024 ||
    err.errno === 1969 ||
    /timed out/i.test(err.message ?? '')
  );
}

export class NLSQLClient {
  private adapter!: MySQLAdapter;
  private adminAdapter?: MySQLAdapter;
  private llm!: BaseLLM;
  private store!: IEnrichmentStore;
  private enricher!: SchemaEnricher;
  private readonly validator: SQLValidator;
  private readonly config: NLSQLClientConfig;
  private initialised = false;

  constructor(config: NLSQLClientConfig) {
    this.config = config;
    this.validator = new SQLValidator();
  }

  async initialise(
    enrichOptions?: EnrichmentOptions,
    onProgress?: (progress: EnrichmentProgress) => void
  ): Promise<EnrichmentSummary | null> {
    this.adapter = await MySQLAdapter.create(this.config.db);
    this.llm = NLSQLClient.createLLM(this.config.llm);

    const storageConfig = this.config.storage ?? { type: 'file', path: './.nlsql/enrichment.json' };

    if (storageConfig.type === 'mysql') {
      if (storageConfig.admin) {
        this.adminAdapter = await MySQLAdapter.create(storageConfig.admin);
        this.store = new MySQLEnrichmentStore(this.adminAdapter);
      } else {
        this.store = new MySQLEnrichmentStore(this.adapter);
      }
    } else {
      this.store = new FileEnrichmentStore(storageConfig.path ?? './.nlsql/enrichment.json');
    }

    await this.store.initialise();

    this.enricher = new SchemaEnricher(
      this.adapter,
      this.llm,
      this.store,
      this.config.schema
    );

    this.initialised = true;

    if (enrichOptions !== undefined) {
      return this.enrich(enrichOptions, onProgress);
    }

    return null;
  }

  async enrich(
    options: EnrichmentOptions = {},
    onProgress?: (progress: EnrichmentProgress) => void
  ): Promise<EnrichmentSummary> {
    this.assertInitialised('enrich');
    return this.enricher.enrich(options, onProgress);
  }

  async query(
    question: string,
    options: QueryOptions = {}
  ): Promise<QueryResult> {
    this.assertInitialised('query');

    const startTime = Date.now();
    const maxRows = options.maxRows ?? this.config.security?.maxRows ?? 1000;
    const maxContextTables = options.maxContextTables ?? 5;
    const maxRetries = options.maxRetries ?? 2;
    const queryTimeoutMs = options.timeoutMs ?? this.config.security?.queryTimeoutMs ?? 10000;
    const minTables = this.config.retrieval?.minTables ?? 12;

    const currentDate =
      options.currentDate ?? new Date().toLocaleDateString('en-CA');

    // ── Step 1: Retrieve schema context ──────────────────────────────────────
    const retrievalStart = Date.now();
    let allEnrichedTables: EnrichedTable[];
    try {
      allEnrichedTables = await this.enricher.getEnrichedTables();
    } catch (err) {
      return this.errorResult(
        `Failed to retrieve schema context: ${err instanceof Error ? err.message : String(err)}`,
        startTime,
        'config'
      );
    }

    if (allEnrichedTables.length === 0) {
      return this.errorResult(
        'No enriched schema found. Please run client.enrich() before querying.',
        startTime,
        'config'
      );
    }

    const allTablesMap = new Map<string, EnrichedTable>(
      allEnrichedTables.map((t) => [t.tableName.toLowerCase(), t])
    );

    // Mutable context state — may be widened on retryable errors.
    let contextTables: EnrichedTable[];
    let columnsByTable: Record<string, string[]> | undefined;
    let retrievalMode: QueryResult['retrievalMode'];
    let wasNarrowed = false; // true when context is a subset (enables widening)

    if (allEnrichedTables.length <= minTables) {
      // Below threshold: use all tables (byte-for-byte old behaviour).
      contextTables = allEnrichedTables;
      retrievalMode = 'all';
    } else if (this.config.retriever) {
      // Hybrid retriever path.
      try {
        const history = (options.history ?? []).slice(-1); // last turn only
        const rr = await this.config.retriever.retrieve({
          question,
          maxTables: maxContextTables,
          history,
        });

        const resolved = rr.tables
          .map((name) => allTablesMap.get(name.toLowerCase()))
          .filter((t): t is EnrichedTable => t !== undefined);

        if (resolved.length === 0) {
          const wideMax = Math.min(maxContextTables * 2, 20);
          contextTables = await this.enricher.findRelevantTables(question, wideMax);
          columnsByTable = undefined;
          retrievalMode = 'lexical';
          wasNarrowed = contextTables.length < allEnrichedTables.length;
        } else if (rr.confidence === 'low') {
          // Low confidence: wider context, no column pruning.
          const wideMax = Math.min(maxContextTables * 2, 20);
          contextTables = resolved.slice(0, wideMax);
          columnsByTable = undefined;
          retrievalMode = 'retriever';
          wasNarrowed = contextTables.length < allEnrichedTables.length;
        } else {
          contextTables = resolved;
          columnsByTable = rr.columnsByTable;
          retrievalMode = 'retriever';
          wasNarrowed = true;
        }
      } catch {
        // Retriever failed: fall back to lexical ranker.
        contextTables = await this.enricher.findRelevantTables(question, maxContextTables);
        columnsByTable = undefined;
        retrievalMode = 'lexical';
        wasNarrowed = contextTables.length < allEnrichedTables.length;
      }
    } else {
      // No retriever configured: built-in lexical ranker.
      contextTables = await this.enricher.findRelevantTables(question, maxContextTables);
      retrievalMode = 'lexical';
      wasNarrowed = contextTables.length < allEnrichedTables.length;
    }

    // Apply column pruning when retriever provided column subsets.
    if (columnsByTable) {
      contextTables = NLSQLClient.pruneColumns(contextTables, columnsByTable);
    }

    const retrievalMs = Date.now() - retrievalStart;

    const allowedTables = allEnrichedTables.map((t) => t.tableName);

    // ── Step 2: Retry Loop for Generation, Validation, and Execution ────────
    let attempts = 0;
    let previousAttempt: { sql: string; error: string } | undefined;
    let lastSQL: string | null = null;
    let generationMs = 0;
    let validationMs = 0;
    let executionMs = 0;

    let successfulRows: Record<string, unknown>[] | null = null;
    let isTruncated = false;
    // Track widening so we can set retrievalMode = 'widened' on the result.
    let didWiden = false;

    while (attempts <= maxRetries) {
      attempts++;

      // Generation
      const genStart = Date.now();
      let sql: string;
      try {
        sql = await this.llm.generateSQL({
          question,
          contextTables,
          fewShotExamples: options.fewShotExamples ?? [],
          dialect: options.dialect ?? 'mysql',
          history: options.history ?? [],
          previousAttempt,
          currentDate,
          ...(options.userContext !== undefined ? { userContext: options.userContext } : {}),
        });
      } catch (err) {
        generationMs += Date.now() - genStart;
        return this.errorResult(
          `LLM SQL generation failed: ${err instanceof Error ? err.message : String(err)}`,
          startTime,
          'llm',
          retrievalMs,
          generationMs,
          attempts
        );
      }
      generationMs += Date.now() - genStart;
      lastSQL = sql;

      // Validation
      const valStart = Date.now();
      const validation = this.validator.validate(sql, {
        allowedTables,
        allowedDatabase: this.config.db.database,
      });
      validationMs += Date.now() - valStart;

      console.log('[nlsql] generated SQL:', {
        attempt: attempts,
        question,
        sql,
        isValid: validation.isValid,
        ...(validation.isValid ? {} : { kind: validation.kind, reason: validation.reason }),
      });

      if (!validation.isValid) {
        if (validation.kind === 'unable') {
          return {
            sql,
            results: null,
            error: validation.reason,
            errorKind: 'unable',
            attempts,
            truncated: false,
            rowCount: 0,
            timing: {
              retrievalMs,
              generationMs,
              validationMs,
              executionMs,
              totalMs: Date.now() - startTime,
            },
          };
        }
        if (validation.kind === 'empty') {
          return {
            sql,
            results: null,
            error: validation.reason ?? 'Empty SQL',
            errorKind: 'rejected',
            attempts,
            truncated: false,
            rowCount: 0,
            timing: {
              retrievalMs,
              generationMs,
              validationMs,
              executionMs,
              totalMs: Date.now() - startTime,
            },
          };
        }
        previousAttempt = { sql, error: validation.reason || 'Validation failed' };
        if (wasNarrowed && !didWiden) {
          const wideMax = Math.min(maxContextTables * 2, 20);
          const wider = await this.enricher
            .findRelevantTables(question, wideMax)
            .catch(() => contextTables);
          if (wider.length > contextTables.length) {
            contextTables = wider;
            columnsByTable = undefined;
            retrievalMode = 'widened';
            didWiden = true;
          }
        }
        continue;
      }

      // Execution
      const execStart = Date.now();
      try {
        const execRes = await this.adapter.executeQuery(sql, maxRows, {
          hasTopLevelLimit: validation.hasTopLevelLimit,
          timeoutMs: queryTimeoutMs,
        });
        executionMs += Date.now() - execStart;

        // If the query returned 0 rows on the first attempt, feed that back so
        // the LLM can reconsider table / column names. Only retry once for
        // empty results to avoid looping on legitimately empty data.
        const emptyRetryLimit = 2;
        if (execRes.rows.length === 0 && attempts <= emptyRetryLimit && attempts <= maxRetries) {
          console.log('[nlsql] query returned 0 rows — feeding back to LLM for retry', { attempt: attempts, sql });
          previousAttempt = {
            sql,
            error:
              'Query executed but returned 0 rows. ' +
              'Double-check that every table and column name is an exact match ' +
              'from the schema provided — do not guess or invent names. ' +
              'Only use table names listed in the schema context.',
          };
          continue;
        }

        successfulRows = execRes.rows;
        isTruncated = execRes.truncated;
        break;
      } catch (err) {
        executionMs += Date.now() - execStart;
        const errMsg = err instanceof Error ? err.message : String(err);

        const isTimeout = isTimeoutMySQLError(err);
        if (isTimeout) {
          return {
            sql,
            results: null,
            error: `Query execution failed: ${errMsg}`,
            errorKind: 'timeout',
            attempts,
            truncated: false,
            rowCount: 0,
            contextTables: contextTables.map((t) => t.tableName),
            retrievalMode,
            timing: {
              retrievalMs,
              generationMs,
              validationMs,
              executionMs,
              totalMs: Date.now() - startTime,
            },
          };
        }

        // All non-timeout DB errors (table not found, bad column, parse
        // error, etc.) are fed back to the LLM as a retry hint.
        // Retry widening: if context was narrowed, expand it for next attempt.
        console.log('[nlsql] DB execution error — retrying with feedback', { attempt: attempts, error: errMsg, sql });
        if (wasNarrowed && !didWiden) {
          const wideMax = Math.min(maxContextTables * 2, 20);
          const wider = await this.enricher
            .findRelevantTables(question, wideMax)
            .catch(() => contextTables);
          if (wider.length > contextTables.length) {
            contextTables = wider;
            columnsByTable = undefined; // no column pruning on widened context
            retrievalMode = 'widened';
            didWiden = true;
          }
        }
        previousAttempt = { sql, error: errMsg };
        continue;
      }
    }

    if (successfulRows === null) {
      return {
        sql: lastSQL,
        results: null,
        error: previousAttempt
          ? `Query failed after ${attempts} attempts. Last error: ${previousAttempt.error}`
          : 'Query failed to generate valid SQL.',
        errorKind: 'rejected',
        attempts,
        truncated: false,
        rowCount: 0,
        contextTables: contextTables.map((t) => t.tableName),
        retrievalMode,
        timing: {
          retrievalMs,
          generationMs,
          validationMs,
          executionMs,
          totalMs: Date.now() - startTime,
        },
      };
    }

    // ── Step 3: Summarization (if requested) ───────────────────────────────
    let summary: string | undefined;
    let summaryMs: number | undefined;

    if (options.summarize) {
      if (successfulRows.length === 0) {
        summary = 'No matching records found.';
      } else {
        const summaryStart = Date.now();
        const truncatedForSummary = successfulRows.slice(0, 30).map((row) => {
          const newRow: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            const s = String(v ?? '');
            newRow[k] = s.length > 100 ? s.slice(0, 100) + '...' : v;
          }
          return newRow;
        });

        try {
          summary = await this.llm.summarizeResult({
            question,
            sql: lastSQL!,
            rows: truncatedForSummary,
            totalRowCount: successfulRows.length,
            truncated: isTruncated,
            maxChars: options.summaryMaxChars ?? 600,
          });
          summaryMs = Date.now() - summaryStart;
        } catch {
          // If summarization fails, leave summary undefined and return results
        }
      }
    }

    const columns =
      successfulRows.length > 0 ? Object.keys(successfulRows[0]!) : undefined;

    return {
      sql: lastSQL,
      results: successfulRows,
      error: null,
      attempts,
      truncated: isTruncated,
      rowCount: successfulRows.length,
      summary,
      columns,
      contextTables: contextTables.map((t) => t.tableName),
      retrievalMode,
      timing: {
        retrievalMs,
        generationMs,
        validationMs,
        executionMs,
        summaryMs,
        totalMs: Date.now() - startTime,
      },
    };
  }

  /**
   * Prune contextTables columns to the subset requested by the retriever.
   * PK and FK columns are always kept regardless of the subset.
   */
  private static pruneColumns(
    tables: EnrichedTable[],
    columnsByTable: Record<string, string[]>
  ): EnrichedTable[] {
    return tables.map((table) => {
      const subset = columnsByTable[table.tableName.toLowerCase()] ??
        columnsByTable[table.tableName];
      if (!subset) return table;

      const keepSet = new Set(subset.map((c) => c.toLowerCase()));
      // Always keep PK and FK columns.
      for (const pk of table.primaryKey ?? []) {
        keepSet.add(pk.toLowerCase());
      }
      for (const fk of table.foreignKeys ?? []) {
        keepSet.add(fk.columnName.toLowerCase());
      }

      return {
        ...table,
        columns: table.columns.filter((c) => keepSet.has(c.name.toLowerCase())),
      };
    });
  }

  async getEnrichedSchema(): Promise<EnrichedTable[]> {
    this.assertInitialised('getEnrichedSchema');
    return this.enricher.getEnrichedTables();
  }

  /**
   * Re-validates `sql` and opens it as a row stream (no LIMIT is appended; the
   * caller enforces any cap while reading). Throws SqlRejectedError if the SQL
   * fails validation, before any connection is taken.
   *
   * Always re-validates: never trust SQL that was stored in chat state.
   */
  async openRowStream(sql: string, opts?: { timeoutMs?: number }): Promise<RowStream> {
    this.assertInitialised('openRowStream');

    const allowedTables = (await this.enricher.getEnrichedTables()).map((t) => t.tableName);
    const validation = this.validator.validate(sql, {
      allowedTables,
      allowedDatabase: this.config.db.database,
    });
    if (!validation.isValid) {
      throw new SqlRejectedError(validation.reason ?? 'SQL rejected', validation.kind);
    }

    const timeoutMs = opts?.timeoutMs ?? this.config.export?.timeoutMs ?? 60_000;
    return this.adapter.openStream(sql, { timeoutMs });
  }

  validateSQL(sql: string) {
    return this.validator.validate(sql);
  }

  async close(): Promise<void> {
    if (this.adapter) {
      await this.adapter.close().catch(() => {});
    }
    if (this.adminAdapter) {
      await this.adminAdapter.close().catch(() => {});
    }
    this.initialised = false;
  }

  private static createLLM(config: LLMConfig): BaseLLM {
    switch (config.provider) {
      case 'gemini':
        return new GeminiLLM(config);

      default: {
        const _exhaustive: never = config.provider;
        throw new Error(
          `[nlsql] Unsupported LLM provider: "${_exhaustive}". Supported providers: "gemini"`
        );
      }
    }
  }

  private assertInitialised(methodName: string): void {
    if (!this.initialised) {
      throw new Error(
        `[nlsql] NLSQLClient.${methodName}() was called before initialise(). ` +
          `Please call await client.initialise() first.`
      );
    }
  }

  private errorResult(
    error: string,
    startTime: number,
    errorKind: QueryErrorKind = 'config',
    retrievalMs = 0,
    generationMs = 0,
    attempts = 0
  ): QueryResult {
    return {
      sql: null,
      results: null,
      error,
      errorKind,
      attempts,
      truncated: false,
      rowCount: 0,
      timing: {
        retrievalMs,
        generationMs,
        validationMs: 0,
        executionMs: 0,
        totalMs: Date.now() - startTime,
      },
    };
  }
}
