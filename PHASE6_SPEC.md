# PHASE 6: Hybrid table retrieval (BM25 + vector) over the data dictionary

## Objective
Today the LLM is given either every table (12 or fewer) or the top 5 from a word-count
scorer (`SchemaEnricher.findRelevantTables`). Client databases may have hundreds of
tables, so choosing the right tables must be a real retrieval step.
Build a per-database catalog index in Postgres and a hybrid retriever (BM25 + vector,
fused with reciprocal rank fusion) that picks the tables, and only the relevant columns,
the LLM sees. Add an evaluation harness so the result can be measured, and create the
query-log table that later phases learn from.

Decisions already made (do not revisit):
- No Postgres full-text search (tsvector, ts_rank) anywhere in this feature. The lexical leg
  is true BM25 from the ParadeDB `pg_search` extension (AGPL is accepted). The vector leg is
  `pgvector`.
- Each client has an independent bot deployment, so `database_id` comes from config.
- Retrieval only changes what the LLM sees. It never changes `allowedTables`, validation,
  timeouts or any SELECT-only protection.

## Inspect first
`AGENT.md`, `src/core/NLSQLClient.ts` (Step 1 retrieval and the retry loop),
`src/core/SchemaEnricher.ts` (`findRelevantTables`, `filterSchema`, PII pattern),
`src/llm/BaseLLM.ts` (`buildSchemaContext`), `src/types/index.ts`,
`src/validation/SQLValidator.ts` (uses `parser.tableList`), `src/index.ts`,
`bot/src/config.ts`, `bot/src/index.ts` (how the memory store is built and its startup
purge), `bot/src/memory.ts` (migrations, owner scoping), `bot/src/router.ts`
(`handleQuestion`), `bot/src/commands.ts` (`/forget`, `/memory`),
`bot/config/examples.json`, `bot/scripts/registerWebhook.ts` (script style).

## Library changes (`src/`): small and deliberate
1. **`TableRetriever` interface** in `src/types/index.ts`, exported from `src/index.ts`:
   `retrieve({ question, maxTables, history }) => Promise<RetrievalResult>` where
   `RetrievalResult = { tables: string[] (ranked), columnsByTable?: Record<string,string[]>,
   confidence: 'high' | 'low' }`.
2. **`NLSQLClientConfig.retriever?: TableRetriever`** and
   **`retrieval?: { minTables?: number }`** (default 12, today's threshold).
   In `query()` Step 1: if a retriever is set and the enriched table count exceeds
   `minTables`, call it and map names to `EnrichedTable`. If it throws, returns nothing or
   unknown names, fall back to the existing `findRelevantTables` path. No retriever means
   byte-for-byte current behaviour.
3. **Column pruning:** when `columnsByTable` is given, pass only those columns plus primary
   key and foreign key columns. Foreign-key neighbours of selected tables are added to
   `tables` by the retriever, not here.
4. **Retry widening:** if an attempt fails with a retryable error and the context was
   narrowed (not "all tables"), the next attempt uses `maxContextTables * 2` (cap 20) with
   no column pruning. Make `contextTables` mutable inside the loop.
5. **`QueryResult` additions:** `contextTables?: string[]` and
   `retrievalMode?: 'retriever' | 'lexical' | 'all' | 'widened'`, so the bot can log what
   retrieval offered.
6. **`extractReferencedTables(sql): string[]`** exported helper next to `SQLValidator`
   (reuse `parser.tableList`, strip the `select::db::` prefix, drop CTE names by
   intersecting with real table names). Does not change `validate()`.

## Bot changes (`bot/`)
Config (zod, in `config.ts`; `bot/.env.example` does not exist in the repo even though
`AGENT.md` mentions it, so create it with all bot variables and fix that reference): `CATALOG_ENABLED` (default false),
`CATALOG_DATABASE_URL` (defaults to `MEMORY_DATABASE_URL`; required when enabled),
`DATABASE_ID` (optional; default = first 16 hex chars of sha256 of `DB_HOST:DB_PORT/DB_NAME`),
`EMBEDDING_MODEL` (default `gemini-embedding-001`, confirm against current Gemini docs),
`EMBEDDING_DIM` (default 768), `RETRIEVAL_LEG_DEPTH` (30), `RETRIEVAL_RRF_K` (60),
`RETRIEVAL_MIN_SIM` (0.5), `CATALOG_SYNC_INTERVAL_MINUTES` (0 = off).
`CATALOG_ENABLED` off means behaviour identical to before.

New directory `bot/src/catalog/`:

1. **Migrations** (own version table `bot_catalog_schema_version`; do not touch the memory
   migrations). Create extensions `vector` and `pg_search`. If extension creation or the
   BM25 index fails, log a clear message (no secrets), disable the catalog and let the bot
   run with the lexical path. Never crash startup. The BM25 index syntax and any
   `shared_preload_libraries` requirement differ between pg_search versions: read the docs
   for the installed version, pin that version in the bot README, and do not guess syntax.
   Tables:
   - `catalog_meta(database_id PK, embedding_model, embedding_dim, last_sync_at, last_sync_status)`
   - `catalog_items(id, database_id, kind 'table'|'column', table_name, column_name NULL,
     name_text, doc_text, fks_json (table rows only), embedding vector(EMBEDDING_DIM) NULL,
     content_hash, schema_hash, updated_at)`, unique on
     `(database_id, kind, table_name, column_name)`, plus a BM25 index over `name_text` and
     `doc_text`. Every read and write filters by `database_id`.
   - `catalog_query_log(id, database_id, owner_id, ts, question, retrieval_mode,
     retrieved_tables text[], used_tables text[], attempts, outcome, feedback smallint NULL,
     feedback_ts NULL)`. Owner-scoped the same way as the memory tables (same RLS pattern and
     parameterization as `withOwner` in `memory.ts`, which is private today: extract it
     into a shared helper without changing its behaviour). Written fire-and-forget after each
     database question. Cross-owner reads for learning are NOT built in this phase.
2. **Document builder.** From `client.getEnrichedSchema()`: one `table` item (business name,
   split table name, synonyms, description, use cases) and one `column` item per column
   (table business name, column label, split name, synonyms, description, example
   questions, sample values). `name_text` holds identifiers split on underscores, camelCase
   and digits plus the raw name. Columns excluded by the enricher (PII pattern or
   `excludeColumns`) must never reach the catalog, the embedder or the log.
3. **Embedder.** An `Embedder` interface (injected, mocked in tests) with a Gemini
   implementation via the same `@langchain/google-genai` version the library pins. Use the
   document task type for items and the query task type for questions. `embedding_model`
   and `embedding_dim` are stored in `catalog_meta`; a mismatch with config refuses to run
   and tells the user to run `catalog:rebuild`.
4. **Sync** (`bot/scripts/syncCatalog.ts`, `npm run catalog:sync`; also callable from
   in-process timer when `CATALOG_SYNC_INTERVAL_MINUTES` > 0):
   take `pg_try_advisory_lock` keyed on `database_id` (skip if held) → initialise the client
   and enrich (existing freshness logic, so only changed tables hit the LLM) → build items →
   diff by `content_hash` → embed only changed items in batches with backoff and a rate cap
   → upsert in committed batches (resumable, idempotent) → delete items for tables that no
   longer exist → update `catalog_meta`. Also `catalog:rebuild` (re-embed everything) and a
   progress callback for the first run on a large database.
5. **Retriever** (`implements TableRetriever`). Retrieval text is the question, plus the
   previous turn's question when the current one is under 6 words (follow-ups).
   - Lexical leg: BM25 top `RETRIEVAL_LEG_DEPTH` items, scoring `name_text` and `doc_text`
     (if per-field boosts are not supported, query both and weight in code).
   - Vector leg: embed the query, exact cosine search top `RETRIEVAL_LEG_DEPTH` items with
     the `database_id` filter. No HNSW in this phase.
   - Fuse with reciprocal rank fusion (k = `RETRIEVAL_RRF_K`), equal leg weights by default.
   - Roll items up to tables: table score = best item score + 0.25 × second best.
   - Expand: add foreign-key neighbours of the top tables, then bridge tables (a table
     linking two selected tables that are not directly linked), capped at +2 total.
   - `columnsByTable`: matched columns of each selected table, capped at 15 per table.
   - Confidence `low` when no table appears in both legs and the best cosine similarity is
     below `RETRIEVAL_MIN_SIM`, or the result is empty. Low confidence widens to
     `2 × maxTables` (cap 20) without column pruning.
   - Any embedder or Postgres failure resolves to "fall back", never an error to the user.
6. **Wiring.** `bot/src/index.ts` builds the retriever when enabled and passes it to
   `NLSQLClient`. `handleQuestion` logs to `catalog_query_log` after each query using
   `result.contextTables`, `result.retrievalMode` and `extractReferencedTables(result.sql)`.
   `/forget` also deletes the owner's `catalog_query_log` rows. The existing retention
   purge also covers this table.
7. **Evaluation harness** (`bot/eval/`, `npm run catalog:eval`). Input
   `bot/eval/golden.json`: `[{ question, expectedTables: [..] }]`. Seed it from
   `bot/config/examples.json` using `extractReferencedTables`, and document how to add
   entries (including cases that exposed misses). Runs retrieval only (no SQL generation)
   for four configs: the library's lexical baseline, BM25 only, vector only, hybrid. Reports
   recall@3/5/8 (share of expected tables present in the first K returned, macro-averaged),
   MRR, average tables returned and p50/p95 latency. `--min-recall <n>` makes it exit
   non-zero when hybrid recall@5 is below `n`.

## Hard rules
- No changes to `SQLValidator.validate`, `allowedTables`, timeouts or read-only behaviour.
- PII columns never indexed, embedded, logged or sampled.
- Parameterized queries everywhere; every catalog read and write filtered by `database_id`;
  the query log owner-scoped. Logs and errors carry no message content or secrets.
- Catalog writes, embedding calls and log writes never delay or break a reply. Any retrieval
  failure falls back to the existing path.
- Message cost: when enabled, one extra embedding call per database question and no extra
  LLM calls. Document this, and that question text and schema descriptions are sent to Gemini
  for embedding.

## Tests (LLMs, embedder and Postgres mocked unless noted)
Library: no retriever = identical behaviour (existing tests unchanged); retriever result used
above the threshold and ignored below it; retriever error, empty or unknown names fall back;
column pruning keeps PK/FK columns; retry widens context and drops pruning; retrieval cannot
widen `allowedTables`; `extractReferencedTables` handles joins, CTEs, aliases and database
prefixes.
Bot: document builder splits identifiers and excludes PII columns; RRF fusion and table
roll-up with fixed rankings; FK and bridge expansion cap; low-confidence widening; follow-up
query text; sync diff only re-embeds changed items and deletes dropped tables; embedding
model/dim mismatch refuses to run; owner isolation and `/forget` for `catalog_query_log`;
retention; eval metrics (recall@K, MRR) on fixtures. One integration test against a real
Postgres with both extensions, skipped with an explicit reason when they are not installed,
that fails loudly if the BM25 index or query syntax is wrong.

## Docs
Bot README: install and pin `pgvector` and `pg_search` (Postgres major version, preload
settings), env vars, running `catalog:sync` / `catalog:rebuild` / `catalog:eval`, cron
example, what is stored, and the note about question text going to Gemini for embeddings.

## Out of scope (later phases)
Value dictionary beyond existing sample values, 👍/👎 and `/wrong` commands, learned
synonyms, dynamic few-shot examples, cross-owner reads of the query log, HNSW indexes,
scheduled consolidation jobs.

## Done
Build, lint, all tests pass for both packages. Report actual results and mark anything
skipped as skipped. Run `catalog:eval` against the sample database and report the numbers.
Stop after Phase 6. Do not publish or push.