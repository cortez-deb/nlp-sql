# PHASE 5: Hardening, documentation, verification

## Objective
Review the whole memory feature. Fix issues within it; add no unrelated features.

## Check and fix
- Every query is parameterized; every read/write is scoped by ownerId; /forget removes
  facts, preferences and episodes for that owner only.
- Logs and error messages contain no message content, secrets or file paths with PII.
- Retrieved memory cannot alter system rules or SQL restrictions (add injection tests).
- Memory disabled means identical behaviour to before; intent routing falling back works.
- Extraction and episode writes never delay replies; DB failure never breaks a query.
- Per message cost: document the number of LLM calls on each path.

## Docs
Update the bot README: env vars, enabling memory, what is stored and what is never
stored, /memory and /forget, retention, and a note that question text is sent to
Gemini for classification and extraction.

## Verify
Run npm test, npm run lint, npm run build for both the library and bot. Report actual
results and mark anything skipped as skipped, not passed.

## Deliver
Release-readiness report: functionality, files changed, commands run with results,
known limitations. Do not publish or push.