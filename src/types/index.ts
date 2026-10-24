/**
 * types/index.ts
 *
 * This file defines the shared "shapes" (interfaces and types) used
 * throughout the nlsql library. Think of these as contracts — every
 * class and function agrees to speak the same language by referencing
 * these types.
 */

// ─────────────────────────────────────────────────────────────────────────────
// DATABASE CONNECTION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything needed to open a connection to a MySQL database.
 *
 * @example
 * const config: MySQLConnectionConfig = {
 *   host: 'localhost',
 *   port: 3306,
 *   user: 'my_user',
 *   password: 'my_password',
 *   database: 'my_database',
 * };
 */
export interface MySQLConnectionConfig {
  /** Hostname or IP address of the MySQL server. Defaults to 'localhost'. */
  host: string;

  /** Port the MySQL server is listening on. Defaults to 3306. */
  port?: number;

  /** MySQL username. */
  user: string;

  /** MySQL password. */
  password: string;

  /** The name of the database to connect to. */
  database: string;

  /**
   * Optional: Maximum number of simultaneous connections in the pool.
   * A pool reuses connections instead of creating a new one for every query.
   * Defaults to 5.
   */
  connectionLimit?: number;

  /**
   * Optional: Connection timeout in milliseconds.
   * If the database doesn't respond within this time, an error is thrown.
   * Defaults to 10000 (10 seconds).
   */
  connectTimeout?: number;

  /**
   * Optional SSL configuration passed to mysql2.
   */
  ssl?: any;
}

// ─────────────────────────────────────────────────────────────────────────────
// LLM (LARGE LANGUAGE MODEL) CONFIGURATION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Supported LLM providers.
 *  - 'gemini'  → Google Gemini (requires API key from https://aistudio.google.com)
 */
export type LLMProvider = 'gemini';

/**
 * Configuration for the LLM (AI model) used to understand natural language
 * and generate SQL queries.
 *
 * @example
 * const llmConfig: LLMConfig = {
 *   provider: 'gemini',
 *   apiKey: process.env.GEMINI_API_KEY!,
 *   model: process.env.GEMINI_MODEL!,
 * };
 */
export interface LLMConfig {
  /** Which AI provider to use: 'gemini'. */
  provider: LLMProvider;

  /**
   * Your API key for Google Gemini.
   * Best practice: load this from an environment variable, never hardcode it.
   */
  apiKey: string;

  /**
   * The specific model name to use.
   */
  model: string;

  /**
   * Optional: Controls how "creative" the LLM's responses are.
   * - 0.0 = very deterministic (same input → same output, best for SQL)
   * - 1.0 = very creative/random (bad for SQL generation)
   * Defaults to 0.1 for predictable SQL output.
   */
  temperature?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMA & ENRICHMENT
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Raw information about a single column, as read directly from MySQL's
 * INFORMATION_SCHEMA system tables.
 */
export interface RawColumn {
  /** The column's technical name (e.g. "cust_acq_dt"). */
  columnName: string;

  /** MySQL data type (e.g. "int", "varchar", "datetime", "decimal"). */
  dataType: string;

  /** Whether this column can contain NULL values. "YES" or "NO". */
  isNullable: string;

  /** The column's position in the table (1-based). */
  ordinalPosition: number;

  /** Default value if any, or null. */
  columnDefault: string | null;

  /** Additional flags like "auto_increment". */
  extra: string;

  /** Whether this column is a primary key, unique key, or regular. */
  columnKey: string;

  /** Human-written comment on the column, if any was added in MySQL. */
  columnComment: string;

  /** Full column type definition (e.g. "enum('pending','shipped')"). */
  columnType?: string;

  /**
   * A comma-separated list of sample values from the actual data.
   * These help the LLM understand what kind of data lives in this column.
   * Example: "pending, shipped, delivered, cancelled"
   */
  sampleValues?: string;
}

/**
 * Raw information about a single database table, as read from INFORMATION_SCHEMA.
 */
export interface RawTable {
  /** The table's technical name (e.g. "cust_master"). */
  tableName: string;

  /** Human-written comment on the table, if any was added in MySQL. */
  tableComment: string;

  /** Approximate number of rows in the table. */
  tableRows: number;

  /** All columns that belong to this table. */
  columns: RawColumn[];

  /**
   * Foreign key relationships: which columns in this table
   * reference columns in other tables.
   */
  foreignKeys: ForeignKeyInfo[];
}

/**
 * Describes a foreign key relationship between two tables.
 * Example: orders.customer_id → customers.id
 */
export interface ForeignKeyInfo {
  /** The column in this table that holds the foreign key. */
  columnName: string;

  /** The table being referenced. */
  referencedTable: string;

  /** The column in the referenced table (usually its primary key). */
  referencedColumn: string;
}

/**
 * An LLM-enriched description of a single column.
 * This is the business-friendly version of RawColumn.
 */
export interface EnrichedColumn {
  /** Original technical column name. */
  name: string;

  /** Plain English label a business user would use (e.g. "Customer Sign-up Date"). */
  businessLabel: string;

  /** Clear explanation of what this column means in business terms. */
  description: string;

  /**
   * Alternative words a user might use when asking about this column.
   * Example: ["sign up date", "registration date", "join date", "when they joined"]
   */
  synonyms: string[];

  /**
   * Example natural language questions that would involve this column.
   * Used to help the LLM understand how users think about this data.
   */
  exampleQuestions: string[];

  /** Technical data type (e.g. "int", "varchar"). */
  dataType: string;

  /** Full column type definition (e.g. "enum('pending','shipped')"). */
  columnType?: string;

  /** Column key type ("PRI", "UNI", "MUL", or ""). */
  columnKey: string;

  /** Sample values collected from data. */
  sampleValues?: string;
}

/**
 * An LLM-enriched description of a single database table.
 * This is the business-friendly version of RawTable, stored in the
 * nlsql_enriched_schema MySQL table between runs.
 */
export interface EnrichedTable {
  /** Original technical table name. */
  tableName: string;

  /** Plain English name for this table (e.g. "Customer Orders"). */
  businessName: string;

  /**
   * A paragraph describing what this table represents in business terms.
   * Written for a non-technical audience.
   */
  description: string;

  /**
   * Example questions a business user might ask that relate to this table.
   * Example: ["How many orders were placed last month?", "Who are my top customers?"]
   */
  useCases: string[];

  /**
   * Alternative names users might use for this table.
   * Example: ["purchases", "transactions", "sales"]
   */
  synonyms: string[];

  /** Enriched descriptions of each column in the table. */
  columns: EnrichedColumn[];

  /** Foreign key relationships defined on this table. */
  foreignKeys: ForeignKeyInfo[];

  /** Primary key column names. */
  primaryKey: string[];

  /** Approximate row count. */
  rowCountApprox: number;

  /** ISO 8601 timestamp of when this enrichment was generated. */
  enrichedAt: string;

  /**
   * Hash of the raw schema at enrichment time.
   * Used to detect when the schema has changed and re-enrichment is needed.
   */
  schemaHash: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// QUERY PIPELINE
// ─────────────────────────────────────────────────────────────────────────────

export interface ConversationTurn {
  question: string;
  sql: string | null;
  resultColumns?: string[];
  rowCount?: number;
  summary?: string;
}

export interface FewShotExample {
  /** A natural language question. */
  question: string;

  /** The correct SQL query that answers that question. */
  sql: string;
}

export type QueryErrorKind = 'unable' | 'rejected' | 'timeout' | 'llm' | 'db' | 'config';

// ─────────────────────────────────────────────────────────────────────────────
// TABLE RETRIEVER (Phase 6)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Result of a table-retrieval call. Tables are ranked best-first.
 * `confidence: 'low'` tells the caller to widen context (more tables, no column pruning).
 */
export interface RetrievalResult {
  /** Ranked table names, best match first. */
  tables: string[];
  /**
   * Optional: per-table column subsets to show the LLM.
   * When present, only these columns (plus PK/FK cols) are included in the schema context.
   */
  columnsByTable?: Record<string, string[]>;
  /** 'low' = fall back to wider context (2× maxTables, no column pruning). */
  confidence: 'high' | 'low';
}

/**
 * Pluggable table retriever injected into NLSQLClient.
 * Throwing or returning empty / unknown names causes a fallback to the
 * built-in lexical ranker — it never surfaces as a user-visible error.
 */
export interface TableRetriever {
  retrieve(opts: {
    question: string;
    maxTables: number;
    /** Last turn's question, used to extend follow-up queries. */
    history?: Array<{ question: string }>;
  }): Promise<RetrievalResult>;
}

export interface QueryResult {
  /** The SQL query that was generated by the LLM and executed (last attempt). */
  sql: string | null;

  /** The rows returned by the SQL query. */
  results: Record<string, unknown>[] | null;

  /** If something went wrong, this describes what happened. */
  error: string | null;

  /** Categorized cause of failure when error is present. */
  errorKind?: QueryErrorKind;

  /** Total number of LLM / validation attempts made. */
  attempts: number;

  /** Whether the results were truncated due to row limits. */
  truncated: boolean;

  /** Number of rows returned. */
  rowCount: number;

  /** Optional natural language summary of the results. */
  summary?: string;

  /** Column names in the result set. */
  columns?: string[];

  /**
   * Phase 6: table names that were included in the LLM context for this query.
   * Useful for logging and evaluation.
   */
  contextTables?: string[];

  /**
   * Phase 6: how the context tables were chosen.
   * - 'retriever'  – the injected TableRetriever was used
   * - 'lexical'    – the built-in word-count ranker was used
   * - 'all'        – all enriched tables were included (≤ minTables threshold)
   * - 'widened'    – a retry forced wider context
   */
  retrievalMode?: 'retriever' | 'lexical' | 'all' | 'widened';

  /** Breakdown of timing in milliseconds. */
  timing: {
    retrievalMs: number;
    generationMs: number;
    validationMs: number;
    executionMs: number;
    summaryMs?: number;
    totalMs: number;
  };
}

export interface QueryOptions {
  fewShotExamples?: FewShotExample[];
  maxRows?: number;
  maxContextTables?: number;
  history?: ConversationTurn[];
  maxRetries?: number;
  summarize?: boolean;
  summaryMaxChars?: number;
  dialect?: string;
  timeoutMs?: number;
  /** ISO date YYYY-MM-DD for resolving relative time expressions like "last month". */
  currentDate?: string;
  /**
   * Optional saved user preferences (e.g. default grouping). Injected into the
   * SQL prompt as a delimited data block; cannot widen allowed tables or change
   * validation. Truncated to a maximum length.
   */
  userContext?: string;
}

/**
 * Options for the enrichment process.
 */
export interface EnrichmentOptions {
  /**
   * If true, re-enrich all tables even if they haven't changed.
   * Useful after updating the LLM or improving the enrichment prompt.
   * Defaults to false.
   */
  forceRefresh?: boolean;

  /**
   * Specific table names to enrich. If omitted, all tables are enriched.
   * Useful for large databases where you only want to expose certain tables.
   */
  tables?: string[];

  /**
   * Number of sample values to collect per column to help the LLM
   * understand the data. Defaults to 5.
   */
  sampleSize?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// VALIDATION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The result of validating a SQL query before execution.
 */
export interface ValidationResult {
  /** True if the query is safe to execute. False if it should be rejected. */
  isValid: boolean;

  /**
   * If isValid is false, this explains why the query was rejected.
   */
  reason: string | null;

  /**
   * Category of failure, used by retry and caller logic.
   */
  kind?: 'unable' | 'syntax' | 'forbidden' | 'empty';

  /**
   * Indicates whether the top-level SQL query already specifies a LIMIT clause.
   */
  hasTopLevelLimit?: boolean;
}
