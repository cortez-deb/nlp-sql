# PHASE 0: Intent routing in the WhatsApp bot

## Objective
Stop non-database messages from being sent to SQL generation. Add an intent step
to the bot's message processing. Do NOT implement memory, storage or embeddings.

## Inspect first
- bot/src/router.ts (processMessage, handleQuestion, the existing order of
  command handling, export intent, confirmations and follow-ups), bot/src/commands.ts,
  bot/src/state.ts, bot/src/access.ts, bot/src/config.ts, and the existing bot tests.
- Check git status; don't overwrite unrelated changes.

## Requirements
1. Add an `IntentClassifier` module with four intents:
   `database_question`, `memory_write` ("my name is…", "remember that…"),
   `memory_read` ("what's my name?", "what did we discuss…"), `chitchat`.
2. Cheap deterministic rules first. Use one small LLM call only for ambiguous messages,
   with a strict JSON output schema validated with Zod.
3. Fail toward `database_question` on any classifier error, timeout or invalid output,
   so existing behaviour is preserved.
4. Place it AFTER commands, export intent and confirmation handling, and BEFORE
   handleQuestion. Do not change those earlier paths.
5. For now, `memory_write`/`memory_read` return a placeholder reply, and `chitchat`
   gets a short LLM reply. Never run SQL generation for these.
6. Inject the classifier as an optional dependency of MessageRouter so existing tests
   still construct the router unchanged.
7. Config flag `INTENT_ROUTING_ENABLED`, default true.

## Tests
Each intent via rules; ambiguous message via a mocked LLM; classifier failure falls
back to database_question; existing commands/export/confirm flows unchanged; a message
like "my name is David" never reaches client.query.

## Done
Build, lint and the full existing test suite pass. Report files changed and results.
Stop after Phase 0. Do not commit or push.