/**
 * history.ts — deterministic detection of conversation-history requests
 * ("what did we discuss in August?", "run that churn question again").
 *
 * No LLM is involved: parsing is regex-based so history replies are built only
 * from stored episodes and can never be invented.
 */

export interface DateRange {
  /** Inclusive. */
  from?: Date;
  /** Exclusive. */
  to?: Date;
  /** Human label, e.g. "August 2026". */
  label?: string;
}

export type HistoryRequest =
  | { kind: 'list'; terms: string[]; range: DateRange }
  | { kind: 'rerun'; terms: string[]; range: DateRange };

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
const MONTH_ABBR = MONTHS.map((m) => m.slice(0, 3));

const LIST_RE =
  /\b(what (did|have) (we|i) (discuss(ed)?|talk(ed)? about|ask(ed)?|look(ed)? at)|what were we (talking|discussing)|(our|my) (conversation|chat|question|query) history|history of (our|my) (questions|queries|conversations)|show (me )?(my|our) (past|previous|recent) (questions|queries))\b/i;

const RERUN_RE =
  /^(please\s+)?(can you\s+)?(re-?run|run|repeat|redo|do)\b.*\b(again|once more)\b|^(re-?run|repeat)\b/i;

const STOP_WORDS = new Set([
  'what', 'did', 'have', 'we', 'i', 'you', 'me', 'my', 'our', 'us', 'discuss', 'discussed',
  'talk', 'talked', 'talking', 'about', 'ask', 'asked', 'look', 'looked', 'at', 'were',
  'discussing', 'conversation', 'conversations', 'chat', 'history', 'question', 'questions',
  'query', 'queries', 'run', 'rerun', 're', 'repeat', 'redo', 'do', 'again', 'once', 'more',
  'that', 'this', 'the', 'a', 'an', 'in', 'on', 'during', 'from', 'of', 'for', 'to', 'and',
  'or', 'please', 'can', 'could', 'show', 'past', 'previous', 'recent', 'last', 'week', 'month',
  'year', 'today', 'yesterday', 'days', 'day', 'ago', 'same', 'one', 'it', 'is', 'was', 'with',
  'since', 'between', 'before', 'after', 'any', 'anything', 'there', 'thing', 'things',
  ...MONTHS, ...MONTH_ABBR,
]);

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function addDays(d: Date, n: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

/** Parses an optional date range from free text, relative to `now` (local time). */
export function parseDateRange(text: string, now: Date): DateRange {
  const lower = text.toLowerCase();
  const today = startOfDay(now);

  if (/\btoday\b/.test(lower)) return { from: today, to: addDays(today, 1), label: 'today' };
  if (/\byesterday\b/.test(lower)) return { from: addDays(today, -1), to: today, label: 'yesterday' };

  const lastN = lower.match(/\b(?:last|past)\s+(\d{1,3})\s+days?\b/);
  if (lastN) {
    const n = Math.max(1, parseInt(lastN[1], 10));
    return { from: addDays(today, -n), to: addDays(today, 1), label: `the last ${n} days` };
  }

  if (/\bthis week\b/.test(lower)) {
    const dow = (today.getDay() + 6) % 7; // Monday = 0
    return { from: addDays(today, -dow), to: addDays(today, 1), label: 'this week' };
  }
  if (/\blast week\b/.test(lower)) {
    const dow = (today.getDay() + 6) % 7;
    const thisMon = addDays(today, -dow);
    return { from: addDays(thisMon, -7), to: thisMon, label: 'last week' };
  }
  if (/\bthis month\b/.test(lower)) {
    return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: addDays(today, 1), label: 'this month' };
  }
  if (/\blast month\b/.test(lower)) {
    const from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const to = new Date(today.getFullYear(), today.getMonth(), 1);
    return { from, to, label: 'last month' };
  }

  const monthRe = new RegExp(`\\b(${MONTHS.join('|')}|${MONTH_ABBR.join('|')})\\b(?:\\s+(\\d{4}))?`);
  const m = lower.match(monthRe);
  if (m) {
    const idx = MONTH_ABBR.indexOf(m[1].slice(0, 3));
    let year = m[2] ? parseInt(m[2], 10) : today.getFullYear();
    // Without an explicit year, use the most recent occurrence of that month.
    if (!m[2] && idx > today.getMonth()) year -= 1;
    const from = new Date(year, idx, 1);
    const to = new Date(year, idx + 1, 1);
    return { from, to, label: `${MONTHS[idx][0].toUpperCase()}${MONTHS[idx].slice(1)} ${year}` };
  }

  const y = lower.match(/\b(?:in|during)\s+(20\d{2})\b/);
  if (y) {
    const year = parseInt(y[1], 10);
    return { from: new Date(year, 0, 1), to: new Date(year + 1, 0, 1), label: String(year) };
  }

  return {};
}

/** Extracts topic words (non-stop-words) to use as full-text search terms. */
export function extractTerms(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
}

/** Returns a history request if the message asks about past conversations, else null. */
export function detectHistoryRequest(text: string, now: Date): HistoryRequest | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  if (RERUN_RE.test(trimmed)) {
    return { kind: 'rerun', terms: extractTerms(trimmed), range: parseDateRange(trimmed, now) };
  }
  if (LIST_RE.test(trimmed)) {
    return { kind: 'list', terms: extractTerms(trimmed), range: parseDateRange(trimmed, now) };
  }
  return null;
}
