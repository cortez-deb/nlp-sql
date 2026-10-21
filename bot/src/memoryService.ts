import { z } from 'zod';
import type { MemoryStore, MemoryContext, Episode } from './memory';
import type { LLMProvider } from './intent';

export interface MemoryService {
  extractAndStore(ctx: MemoryContext, message: string): Promise<void>;
  buildMemoryContextText(ctx: MemoryContext): Promise<string>;
  /**
   * Query-relevant saved preferences for SQL generation (global + any report
   * scope named in the question). Never includes facts, names or episodes.
   * Returns '' when there is nothing relevant or on any failure.
   */
  buildQueryUserContext?(ctx: MemoryContext, question: string): Promise<string>;
  /** Stores question + SQL + generic topic. Never stores result rows. */
  recordEpisode?(ctx: MemoryContext, question: string, sql: string, ts?: Date): Promise<void>;
}

/** Max characters of preference text passed as userContext. */
export const MAX_QUERY_CONTEXT_CHARS = 800;

/**
 * Builds a short, generic topic summary from SQL structure only (tables and
 * operation kind). Literal values in the SQL are never copied, so customer
 * names or IDs used in filters do not leak into the summary.
 */
export function summariseTopic(sql: string): string {
  const tables = new Set<string>();
  const re = /\b(?:from|join)\s+[`"]?([a-zA-Z_][\w]*)(?:[`"]?\.[`"]?([a-zA-Z_][\w]*))?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    tables.add((m[2] ?? m[1]).toLowerCase());
  }
  const ops: string[] = [];
  if (/\bcount\s*\(/i.test(sql)) ops.push('count');
  if (/\bsum\s*\(/i.test(sql)) ops.push('total');
  if (/\bavg\s*\(/i.test(sql)) ops.push('average');
  if (/\bgroup\s+by\b/i.test(sql)) ops.push('grouped');
  const tablePart = tables.size > 0 ? Array.from(tables).slice(0, 5).join(', ') : 'data';
  return `${ops.length ? ops.join(' ') + ' ' : ''}query on ${tablePart}`.slice(0, 200);
}

/** Renders a preference value as single lines. */
function prefLines(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value !== 'object') return [String(value)];
  return Object.entries(value as Record<string, unknown>).map(([k, v]) =>
    `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`
  );
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

/**
 * Deterministic reply listing episodes. Episode text is untrusted user data:
 * it is quoted and shown verbatim, never passed to an LLM or treated as
 * instructions.
 */
export function formatHistoryReply(episodes: Episode[], rangeLabel?: string, locale = 'en-US'): string {
  const where = rangeLabel ? ` from ${rangeLabel}` : '';
  if (episodes.length === 0) {
    return `I couldn't find any past questions${where} in my history.`;
  }
  const lines = episodes.map((e, i) => {
    const date = new Date(e.ts).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
    return `${i + 1}. ${date} — "${oneLine(e.question, 200).replace(/"/g, "'")}"`;
  });
  return `Here's what you asked${where}:\n${lines.join('\n')}\n\nSay "run that <topic> question again" to re-run one.`;
}

// Ensure the LLM doesn't see owner_id in the output schema.
// scope is z.string() (not a strict enum) so minor LLM output variations
// like "global " or "Report" are handled gracefully in the code below.
const ExtractionSchema = z.object({
  type: z.enum(['fact', 'preference', 'ignore']),
  key: z.string().optional(),
  value: z.any().optional(),
  scope: z.string().nullable().optional(),
  report_name: z.string().nullable().optional(),
});

// Allowed fact keys — must match Phase 2 spec
const ALLOWED_FACT_KEYS = ['preferred_name', 'language', 'role', 'current_focus'];

// A credential-like regex based on standard patterns (very simple baseline)
const SECRET_REGEX = /(pass(word)?|passwd|secret|token|api[_-]?key|ssn|card[_-]?(no|number)|cvv|iban)/i;

export function createMemoryService(store: MemoryStore, llm?: LLMProvider): MemoryService {
  return {
    async extractAndStore(ctx: MemoryContext, message: string): Promise<void> {
      if (!llm) return;
      if (!message || message.trim().length === 0) return;
      console.log("Starting Extraction")
      console.log("extracted message", message)
      // Rule 4: Refuse to store anything that looks like a credential
      if (SECRET_REGEX.test(message)) {
        console.warn('Extraction rejected: message matched credential pattern');
        return;
      }

      try {
        const prompt = `You are a memory extraction assistant.
Extract any durable, explicit statements of fact or preference from the following user message.
DO NOT extract transient intents, one-off instructions, or guesses.

Rules:
- type "fact": user stating something about themselves (name, language, role, focus).
  Use key one of: preferred_name, language, role, current_focus.
- type "preference": user stating a persistent preference about how they want data/reports.
  Set scope to exactly "global" (applies everywhere) or "report" (applies to a named report).
  If scope is "report", also set report_name to the report or topic name.
  The value should be an object describing the preference, e.g. {"aggregation": "by_date"}.
- type "ignore": nothing durable to store.

Message: "${message}"

Respond with ONLY a valid JSON object. Examples:
{"type": "preference", "scope": "global", "value": {"aggregation": "by_date"}, "report_name": null}
{"type": "fact", "key": "preferred_name", "value": "David"}
{"type": "ignore"}
`;

        const response = await llm.generateText(prompt);
        if (!response) return;
        console.log(response)

        const jsonMatch = response.match(/\{[\s\S]*\}/);
        if (!jsonMatch) return;

        const parsed = JSON.parse(jsonMatch[0]);
        const result = ExtractionSchema.parse(parsed);

        if (result.type === 'fact' && result.key && result.value !== undefined) {
          console.log("Saving a fact", result.key, result.value)
          if (ALLOWED_FACT_KEYS.includes(result.key)) {
            await store.setFact(ctx, result.key, result.value, message);
          }
        } else if (result.type === 'preference' && result.value !== undefined) {
          console.log("Saving a preference", result.scope, result.value, result.report_name)
          // Default missing/null scope to 'global'
          const rawScope = (result.scope ?? 'global').trim().toLowerCase();
          const scopeKey = rawScope.startsWith('report')
            ? `report:${result.report_name?.trim() || 'default'}`
            : 'global';
          await store.setPreferences(ctx, scopeKey, result.value);
        }

      } catch (err: any) {
        // Rule 2: Failures are logged without message content and swallowed.
        // Only the error class is logged: parse/validation errors can echo
        // fragments of the LLM response, which may quote the user's message.
        console.warn('Memory extraction failed:', err?.name ?? 'Error');
      }
    },

    async buildQueryUserContext(ctx: MemoryContext, question: string): Promise<string> {
      try {
        const prefs = await store.listPreferences(ctx);
        const q = question.toLowerCase();
        const lines: string[] = [];
        for (const p of prefs) {
          let label: string | null = null;
          if (p.scope === 'global') {
            label = 'default';
          } else if (p.scope.startsWith('report:')) {
            const name = p.scope.slice('report:'.length).toLowerCase().trim();
            const words = name.split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
            if (words.length > 0 && words.some((w) => q.includes(w))) {
              label = `for ${name} reports`;
            }
          }
          if (!label) continue;
          for (const l of prefLines(p.value)) {
            if (SECRET_REGEX.test(l)) continue;
            lines.push(`- (${label}) ${oneLine(l, 200)}`);
          }
        }
        const text = lines.join('\n');
        return text.length > MAX_QUERY_CONTEXT_CHARS ? text.slice(0, MAX_QUERY_CONTEXT_CHARS) : text;
      } catch {
        // DB failure must never break a query.
        return '';
      }
    },

    async recordEpisode(ctx: MemoryContext, question: string, sql: string, ts: Date = new Date()): Promise<void> {
      if (!question.trim() || !sql.trim()) return;
      if (SECRET_REGEX.test(question)) return;
      await store.appendEpisode(ctx, ts, oneLine(question, 1000), sql, summariseTopic(sql));
    },

    async buildMemoryContextText(ctx: MemoryContext): Promise<string> {
      let memoryText = '';

      try {
        const facts = await store.listFacts(ctx);
        const prefGlobal = await store.getPreferences(ctx, 'global');

        if (facts.length > 0) {
          memoryText += 'Facts about the user:\n';
          for (const f of facts) {
            memoryText += `- ${f.key}: ${JSON.stringify(f.value)}\n`;
          }
        }

        if (Object.keys(prefGlobal).length > 0) {
          memoryText += '\nGlobal Preferences:\n';
          memoryText += JSON.stringify(prefGlobal, null, 2);
        }
      } catch (e) {
        // ignore read failures
      }

      // Rule 8: Cap total injected memory text (e.g. 500 tokens). Let's use characters (~1500 chars) for safety.
      if (memoryText.length > 1500) {
        memoryText = memoryText.substring(0, 1500) + '... (truncated)';
      }

      return memoryText.trim();
    }
  };
}