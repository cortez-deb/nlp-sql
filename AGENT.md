# AGENT.md

Guidance for AI coding agents. Read this first; it should save you from scanning the repo.
Do not read `package-lock.json`, `shop_sample.sql` (39 KB sample data) or `.git` or `node_modules`

## What this is
Two packages in one repo:
- **`nlsql`** (repo root, `src/`): TypeScript library. Natural language → read-only MySQL via Gemini (LangChain). Published API is `src/index.ts`.
- **`nlsql-bot`** (`bot/`): Fastify webhook service that connects a WhatsApp gateway to `nlsql`. Imports the library as `nlsql` (`file:..`), so **the root must be built (`dist/`) before the bot compiles or runs**.

## Pipeline (library)
question → retrieve enriched schema → LLM generates SQL → AST validate (SELECT only) → execute read-only with timeout → optional summary.
Retries on syntax/schema errors. All orchestration is in `src/core/NLSQLClient.ts`.

## Where things live
| Change | Go to |
|---|---|
| Query flow, retries, options | `src/core/NLSQLClient.ts` |
| Prompts, Gemini calls | `src/llm/GeminiLLM.ts`, contract in `src/llm/BaseLLM.ts` |
| SQL safety rules (blocked funcs, statements, catalogs) | `src/validation/SQLValidator.ts` |
| MySQL pool, read-only session, streaming | `src/db/MySQLAdapter.ts` |
| Schema enrichment (business-friendly descriptions) | `src/core/SchemaEnricher.ts` |
| Enrichment persistence | `src/storage/` (`FileEnrichmentStore` default, `EnrichmentStore` = MySQL) |
| CSV export (streaming, caps, sidecar, cleanup, intent) | `src/export/`; web-app contract in `docs/EXPORT_CONTRACT.md` |
| Shared types | `src/types/index.ts` |
| New public export | add to `src/index.ts` |
| Bot message flow | `bot/src/router.ts` (`processMessage`, `handleQuestion`) |
| Slash commands (`/help /tables /sql /csv /reset /refresh /memory /forget`) | `bot/src/commands.ts` |
| Bot env/config (zod) | `bot/src/config.ts` (+ `bot/.env.example`) |
| Sender allowlist | `bot/src/access.ts` |
| WhatsApp gateways, HMAC signature | `bot/src/gateway/` (`openwa.ts`, `waAutomate.ts`, `signature.ts`) |
| WhatsApp reply formatting | `bot/src/format.ts` |
| Per-chat state, history | `bot/src/state.ts` |
| Intent classification (database_question / memory_write / memory_read / chitchat) | `bot/src/intent.ts` |
| Memory (Postgres store, extraction, preferences) | `bot/src/memory.ts`, `bot/src/memoryService.ts` |
| "What did we discuss…" detection | `bot/src/history.ts` (regex only, no LLM) |
| Catalog / hybrid table retrieval (BM25 + vector, sync, eval) | `bot/src/catalog/`, `bot/scripts/syncCatalog.ts`, `bot/eval/`; library hooks: `TableRetriever` in `src/types/index.ts`, `src/core/NLSQLClient.ts`, `extractReferencedTables` |
| HTTP server, `/healthz`, webhook route | `bot/src/server.ts`, entry `bot/src/index.ts` |

Bot router order in `processMessage`: slash commands → export intent → history request (memory on) → intent classifier → `handleQuestion`. Keep this order; classifier failure must fall back to `database_question`.

## Commands
Library (repo root):
```
npm install
npm run build        # tsc -> dist/
npm run lint         # tsc --noEmit
npm test             # jest, tests/unit/** (ignores /bot/)
npx jest tests/unit/SQLValidator.test.ts   # single file
```
Bot (`cd bot`):
```
npm install
npm run build        # builds root library first, then bot
npm run lint
npm test             # jest, bot/tests/**
npm run dev          # tsx watch (needs bot/.env)
npm run register-webhook
```
Run both packages' lint + tests after any change to `src/` (the bot consumes it).

## Hard rules
- **Never weaken SQL safety**: single SELECT only, no mutations, no `information_schema`/`mysql`/`sys`, no locking/INTO/variables/`/*!` comments, no SLEEP/BENCHMARK/LOAD_FILE. Changes to `SQLValidator.ts` need tests in `tests/unit/SQLValidator.test.ts`.
- SQL is **re-validated on export**; keep that.
- PII columns (password, token, api key, card, cvv, iban, ssn…) must never be sampled or sent to the LLM.
- Memory/preferences are passed as `userContext` and must never alter rules, tables, columns or the read-only restriction. Names, facts and episodes are never sent as SQL context; only query-relevant preferences are.
- Every memory read/write is scoped by `ownerId` and parameterized. `/forget` affects that owner only.
- `ownerId` must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`; never use a raw chat id.
- Logs and errors must not contain message content, secrets or PII.
- Extraction and episode writes are fire-and-forget; a memory DB failure must never break a query. `MEMORY_ENABLED` off = behaviour identical to before. `INTENT_ROUTING_ENABLED` defaults true.
- Never commit `.env`, `.nlsql/`, or `.capture/`.

## Conventions
- TypeScript strict, CommonJS, ES2022. `noUnusedLocals` and `noImplicitReturns` are on, so unused variables fail the build.
- Tests: jest + ts-jest. Library tests in `tests/unit/` mirror `src/`; bot tests in `bot/tests/` with gateway fixtures in `bot/tests/fixtures/`. LLMs and DBs are mocked in tests.
- Inject new dependencies optionally (e.g. `MessageRouter` deps) so existing tests construct things unchanged.
- Timezone defaults to `Africa/Nairobi`. Databases: MySQL for queried data, PostgreSQL (`MEMORY_DATABASE_URL`) for bot memory.
- Library changes are rare and deliberate. Prefer changing `bot/` unless the task is about the SQL pipeline itself.

## Spec files
`PHASE0_SPEC.md` … `PHASE5_SPEC.md` are the historical build specs (intent routing → Postgres memory → extraction → preference context → episodes → hardening). Read one only if the task concerns that feature; they describe intent, not current code.

## Known quirks
- `test.ts` at the repo root is empty and unused.
- Exports with duplicate column names lose values (rows are objects); alias columns distinctly.
- Bot README (`bot/README.md`) is the human setup guide (gateway flavors, webhook, capture mode); don't duplicate it here.