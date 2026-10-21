# PHASE 2: Fact extraction and memory replies

## Objective
Remember the user's name, stable facts and reusable preferences; answer memory
questions. Builds on Phase 0 intents and the Phase 1 store.

## Requirements
1. Build the memory service as `createMemoryService(store)` returning functions that
   take `ctx` first. Any LLM-facing schema (extraction output) contains ONLY key,
   value and scope. ownerId is injected from ctx, never read from model output.
2. Extraction runs after the reply is sent, fire-and-forget, one LLM call with a
   Zod-validated schema. Failures are logged without message content and swallowed.
3. Extract only from the user's own message, never from DB results or bot replies.
4. Persist only explicit, durable statements. Allowlisted fact keys (preferred_name,
   language, role, current_focus). Preferences are scoped (global, report:<name>).
   No one-off instructions, guesses or inferred traits. Reject credential-like text.
5. A correction replaces the old value for the same key.
6. memory_read: direct key lookup first with no LLM call ("what's my name?").
   memory_write: confirm briefly what was saved.
7. Use the stored name in greetings and chitchat only where it changes the answer.
   Cap injected memory text (~500 tokens).

## Tests
Name saved/recalled; correction overwrites; one-off instruction not persisted;
secrets rejected; a model output containing an "owner_id" field is ignored/rejected;
extraction failure doesn't affect the reply; no extraction from DB result text;
owner A's extraction never writes under owner B.

## Done
Build, lint, all tests pass. Stop after Phase 2.