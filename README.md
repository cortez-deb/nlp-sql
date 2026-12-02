# NLSQL

NLSQL turns natural-language questions into validated, read-only MySQL queries and optional formatted answers. This monorepo contains:

- **`nlsql` library** — the TypeScript/Node.js natural-language-to-SQL engine
- **`nlsql-bot`** — a Fastify WhatsApp webhook service with access control, memory, CSV exports, and hybrid schema retrieval
- **NLSQL Control** — a Next.js control plane for companies, users, WhatsApp numbers, documents, memories, reports, and database configuration

```text
WhatsApp / control plane
          │
          ▼
  nlsql-bot webhook service
          ├── intent routing and conversation memory
          ├── Postgres hybrid catalog retrieval
          └── NLSQL library
                    ├── schema enrichment (Gemini)
                    ├── SQL generation
                    ├── AST validation
                    └── MySQL read-only execution
```

## Requirements

- Node.js 20+
- MySQL for the queried business database
- Google Gemini API key
- Optional PostgreSQL for bot memory and catalog hybrid retrieval
- Optional WhatsApp gateway: `openwa-gateway` or `wa-automate`
- Optional Next.js control plane

## Repository layout

| Path | Purpose |
|---|---|
| `src/` | Public `nlsql` library |
| `tests/unit/` | Library unit tests |
| `bot/` | WhatsApp webhook service |
| `web/` | Next.js control plane |
| `docs/EXPORT_CONTRACT.md` | Contract for authenticated CSV download delivery |
| `shop_sample.sql` | Sample MySQL schema/data |
| `PHASE0_SPEC.md`–`PHASE6_SPEC.md` | Historical implementation specifications |

## Library

### Install

```bash
npm install
npm run build
```

The package requires Node.js 20 or newer. The published entry point is `dist/index.js`, and public exports are declared in `src/index.ts`.

### Environment

Copy `.env.example`, then provide database and Gemini credentials:

```dotenv
DB_HOST=localhost
DB_PORT=3306
DB_USER=nlsql_user
DB_PASSWORD=change-me
DB_NAME=shop
GEMINI_API_KEY=change-me
GEMINI_MODEL=gemini-2.0-flash
```

Use a dedicated MySQL account with only `SELECT` privileges.

### Basic use

```typescript
import { NLSQLClient } from 'nlsql';

const client = new NLSQLClient({
  db: {
    host: process.env.DB_HOST!,
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER!,
    password: process.env.DB_PASSWORD!,
    database: process.env.DB_NAME!,
  },
  llm: {
    provider: 'gemini',
    apiKey: process.env.GEMINI_API_KEY!,
    model: process.env.GEMINI_MODEL ?? 'gemini-2.0-flash',
  },
  storage: { type: 'file', path: './.nlsql/enrichment.json' },
  security: { queryTimeoutMs: 10_000, maxRows: 1_000 },
});

await client.initialise({ forceRefresh: false }, (progress) => {
  console.log(`${progress.tableName}: ${progress.completed}/${progress.total}`);
});

const result = await client.query(
  'Who are our top 5 customers by total spend?',
  { summarize: true, maxRetries: 2, maxRows: 100 },
);

console.log(result.sql);
console.log(result.results);
console.log(result.summary);
await client.close();
```

`initialise()` opens the database pool and optionally enriches the schema. `query()` retrieves relevant schema context, generates SQL, validates it, executes it, retries recoverable errors, and optionally summarizes the preview.

### Public exports

The package exports:

- `NLSQLClient`, `SqlRejectedError`
- `CsvExportService`, `loadExportConfigFromEnv`, `detectExportIntent`, `cleanupExpired`, `startCleanupTimer`
- `FileEnrichmentStore` and MySQL enrichment stores
- `GeminiLLM` and `BaseLLM`
- `extractReferencedTables`
- Shared schema, query, export, validation, and retrieval types

## Schema enrichment

The enrichment pass converts technical table and column metadata into business-friendly names, descriptions, synonyms, and example questions. It is stored by default in `./.nlsql/enrichment.json`.

```typescript
await client.initialise();
await client.enrich({ forceRefresh: false });
```

Use `schema.excludeTables` and `schema.excludeColumns` to prevent sensitive tables or columns from entering enrichment context.

PII-like names matching the library's built-in pattern—including passwords, secrets, tokens, API keys, SSNs, card numbers, CVVs, and IBANs—are excluded from schema sampling and LLM context.

## CSV exports

```typescript
import {
  CsvExportService,
  loadExportConfigFromEnv,
  startCleanupTimer,
} from 'nlsql';

const exportConfig = loadExportConfigFromEnv();
const exporter = new CsvExportService(client, exportConfig);
const cleanup = startCleanupTimer(exportConfig);

const query = await client.query('Top 5 customers by spend');
if (!query.error && query.sql) {
  const result = await exporter.export({
    ownerId: '254712345678',
    sql: query.sql,
    question: 'Top 5 customers by spend',
  });
  console.log(result);
}
cleanup.stop();
```

Exports revalidate SQL, stream UTF-8 CSV with a BOM and CRLF rows, guard spreadsheet formulas, write a JSON sidecar after the CSV is complete, and enforce row, byte, time, owner, and retention limits. Owner IDs must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`.

The web application must authenticate and authorize downloads. See `docs/EXPORT_CONTRACT.md` for file layout, headers, sidecars, retention, and path-validation rules.

## Security

- A single AST-validated `SELECT` statement only
- CTEs allowed when read-only
- Mutations, catalog access, locking, `INTO`, variables, comments, and dangerous functions blocked
- `SET SESSION TRANSACTION READ ONLY` before execution
- Query timeouts and configurable row caps
- A dedicated MySQL user with `SELECT` privileges only
- PII names excluded from enrichment and sampling
- SQL re-validation immediately before export
- Owner-scoped bot memories and exports

Logs must not contain message content, secrets, or PII.

## WhatsApp bot

The bot is under `bot/` and is a Fastify HTTP service for a WhatsApp gateway.

```bash
cd bot
cp .env.example .env
npm install
npm run build
npm run dev
```

`npm run dev` watches `src/` and requires `bot/.env`. `npm start` runs the compiled server. `npm run build` in `bot/` also builds the root library first.

Configure gateway connection fields, `WEBHOOK_PATH_TOKEN`, `WEBHOOK_HMAC_SECRET`, `ALLOWED_SENDERS`, MySQL credentials, Gemini credentials, and optional export settings. See `bot/README.md` for gateway capture mode, webhook registration, reverse proxy, and operations guidance.

### Bot commands

- `/help` — show help
- `/tables` — list enriched tables
- `/sql` — show the last generated SQL
- `/csv` — export the last query
- `/kb <query>` — search uploaded knowledge-base documents
- `/memories <query>` — search stored facts, preferences, and history
- `/memory` — show stored memory summary
- `/forget` — delete all memory for the current owner
- `/reset` — clear conversation history
- `/refresh [all]` — refresh schema enrichment

Natural-language exports such as `export all gold customers as csv` are detected automatically.

### Memory

Memory is disabled by default:

```dotenv
MEMORY_ENABLED=1
MEMORY_DATABASE_URL=postgres://user:password@127.0.0.1:5432/nlsqlmemory
MEMORY_RETENTION_DAYS=90
```

Postgres memory stores owner-scoped identities, facts, preferences, and episodes. Memory data is only used as relevant user context and never changes SQL safety rules, schemas, or read-only restrictions.

### Hybrid catalog retrieval

For large databases, configure PostgreSQL BM25 and pgvector retrieval:

```dotenv
CATALOG_ENABLED=1
CATALOG_DATABASE_URL=postgres://user:password@127.0.0.1:5432/nlsqlcatalog
EMBEDDING_MODEL=gemini-embedding-001
EMBEDDING_DIM=768
CATALOG_SYNC_INTERVAL_MINUTES=60
```

Verified dependencies include PostgreSQL `pgvector 0.8.1` and `pg_search 0.24.1`. Catalog retrieval does not relax SQL protections; failures fall back to built-in lexical retrieval.

```bash
cd bot
npm run catalog:sync
npm run catalog:rebuild
npm run catalog:eval
npm run catalog:seed-golden
```

## NLSQL Control web app

The Next.js app under `web/` provides:

- company and user management
- database connection configuration
- allowlisted WhatsApp numbers
- data dictionary operations
- document upload and knowledge-base indexing
- stored memory inspection
- generated report listing and downloads
- audit and admin views

### Run locally

```bash
cd web
npm install
npm run dev
```

The development server runs on `http://localhost:3000`. Production starts on port 4000:

```bash
npm run build
npm start
```

Configure Postgres, session secrets, encryption, public signup, document storage, exports, Gemini, and gateway integration through environment variables. Apply migrations under `web/migrations/` in numeric order before starting the control plane.

## Development

### Library

```bash
npm run build
npm run lint
npm test
npx jest tests/unit/SQLValidator.test.ts
```

### Bot

```bash
cd bot
npm run build
npm run lint
npm test
npm run dev
```

### Web

```bash
cd web
npm run lint
npm run build
```

Library tests are in `tests/unit/`; bot tests are in `bot/tests/` and mock databases and LLM calls. New public library exports must be added to `src/index.ts`.

## License

MIT