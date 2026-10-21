# PHASE 1: PostgreSQL memory store, scoped by trusted owner identity

## Objective
Add a durable PostgreSQL memory store to the bot. No extraction logic yet.

## Inspect first
bot/src/access.ts (how ownerId is derived from ALLOWED_SENDERS and how several
chatIds, e.g. @c.us and @lid, map to one owner), bot/src/router.ts, bot/src/config.ts,
bot/src/index.ts (startup/shutdown), package.json, existing bot tests. Check git status.

## Identity model (critical)
- The memory key is `owner_id` (text), the verified identifier resolved by access.ts.
  Never a chatId taken directly from a message, never a value from the LLM.
- Store the phone number/chat IDs only as attributes (table bot_memory_identities:
  chat_id PK, owner_id), so several chat IDs resolve to one owner.
- The router builds `ctx = { ownerId }` once per message, after access control passes,
  and passes it into every memory call. Memory functions take ctx as their FIRST
  parameter. No memory function or Zod schema exposed to an LLM may contain an
  owner/user field.

## Connectivity
- Use the `pg` driver with a Pool. Explicit config (MEMORY_DATABASE_URL), separate from
  the business MySQL connection. Never expose memory tables to schema introspection
  or SQL generation. Validate on startup, graceful pool shutdown, errors that never
  print connection strings. Parameterized SQL only, no ORM.

## Migrations
Versioned, repeatable, recorded in a migrations table, prefix `bot_memory_`:
- facts(owner_id, key, value jsonb, source, updated_at)  unique(owner_id, key)
- preferences(owner_id, scope, value jsonb, updated_at)  unique(owner_id, scope)
- episodes(id, owner_id, ts, question, sql_text, topic_summary, search_tsv tsvector)
  [created now, filled in Phase 4; GIN index on search_tsv]
- identities(chat_id PK, owner_id)

## Row Level Security (defence in depth)
- Enable AND force RLS on every table with owner_id.
- Policy: owner_id = current_setting('app.owner_id', true).
- All access goes through one helper `withOwner(ctx, fn)` that opens a transaction and
  runs `SELECT set_config('app.owner_id', $1, true)` before fn. There is no other
  way to reach the tables from application code.
- The app connects as a role that is NOT superuser and NOT the table owner
  (otherwise RLS is bypassed). Document the role/grants setup.

## API (MemoryStore interface + Postgres implementation)
getFact, setFact, listFacts, deleteFact, getPreferences, setPreferences (merge,
don't replace), appendEpisode, listEpisodes, deleteAllForOwner, resolveOwner/ensure
identity, initialise, close. All take ctx first.

## Config and commands
MEMORY_ENABLED (default false), MEMORY_DATABASE_URL. Disabled means behaviour is
identical to today. Add /memory (show stored facts/preferences for this owner) and
/forget (confirmation required, deletes this owner's data) using the existing command
and confirmation patterns. Keep ChatStateStore for short follow-up context.

## Tests (real Postgres when configured; report skipped ones as skipped)
- two chatIds -> one owner share memory; different owners are isolated.
- RLS: a query without app.owner_id set returns zero rows; a query with owner A's id
  cannot read or write owner B's rows, even when the SQL omits its own WHERE filter.
- merge semantics, repeat migrations, /memory, /forget, disabled mode no-op,
  pool shutdown, DB failure doesn't crash message handling.

## Done
Build, lint and the full existing suite pass. Document setup (Postgres version,
role and grants, env vars). Stop after Phase 1. Don't commit or push.