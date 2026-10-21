# PHASE 4: Remembering past conversations

## Objective
Answer "what did we discuss in August?" and "run that churn question again".

## Requirements
1. After each successful database_question, call appendEpisode(ctx, ...): timestamp,
   the user's question, generated SQL, short generic topic summary. NEVER store result
   rows, customer values or names from results.
2. Search with Postgres full-text search (tsvector + GIN, 'simple' or 'english'
   config chosen and justified). All queries run through withOwner so RLS applies.
   No pgvector or embeddings in this phase.
3. History questions: parse optional date ranges, return the top 3-5 episodes with
   dates, or say clearly that nothing was found. Never invent history.
4. "Run that again" re-submits the found question through the normal
   database_question path so SQL validation and execution still apply.
5. MEMORY_RETENTION_DAYS with a cleanup job on startup.
6. Retrieved episodes are untrusted text, presented as data and never as instructions.

## Tests
No result data stored; FTS with date filters; owner isolation (including a query that
omits its own WHERE owner filter); empty results; re-run goes through validation;
retention deletes old rows.

## Done
Build, lint, all tests pass. Stop after Phase 4.