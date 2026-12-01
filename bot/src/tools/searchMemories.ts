/**
 * tools/searchMemories.ts
 *
 * "Search Memories" tool for the bot.
 *
 * Searches across all three memory layers for a given owner:
 *   1. Facts  (preferred_name, language, role, current_focus)
 *   2. Preferences (global + scoped)
 *   3. Episodes  (past questions — full-text search via Postgres tsvector)
 *
 * Uses the existing MemoryStore interface so it works transparently with
 * PostgresMemoryStore or NoopMemoryStore.
 */

import type { MemoryStore, MemoryContext } from '../memory';

export interface MemorySearchResult {
  facts: Array<{ key: string; value: unknown; source?: string }>;
  preferences: Array<{ scope: string; value: unknown }>;
  episodes: Array<{ ts: Date | string; question: string; topicSummary: string }>;
  query: string;
  totalMatches: number;
}

/**
 * Searches all memory layers for the given owner + text query.
 *
 * Episodes are searched with keyword matching (delegated to MemoryStore.searchEpisodes).
 * Facts and preferences are always returned in full (they're small).
 */
export async function searchMemories(
  store: MemoryStore,
  ctx: MemoryContext,
  query: string,
  maxEpisodes = 5,
): Promise<MemorySearchResult> {
  const terms = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 2);

  const [facts, preferences, episodes] = await Promise.all([
    store.listFacts(ctx).catch(() => [] as Awaited<ReturnType<MemoryStore['listFacts']>>),
    store.listPreferences(ctx).catch(() => [] as Awaited<ReturnType<MemoryStore['listPreferences']>>),
    store.searchEpisodes(ctx, { terms, limit: maxEpisodes }).catch(() => [] as Awaited<ReturnType<MemoryStore['searchEpisodes']>>),
  ]);

  // If the query looks like a keyword filter, also try to match facts/prefs by key/value text
  const queryLower = query.toLowerCase();
  const matchedFacts = facts.filter(f => {
    const v = typeof f.value === 'string' ? f.value : JSON.stringify(f.value ?? '');
    return f.key.toLowerCase().includes(queryLower) || v.toLowerCase().includes(queryLower);
  });

  const matchedPrefs = preferences.filter(p => {
    const v = typeof p.value === 'string' ? p.value : JSON.stringify(p.value ?? '');
    return p.scope.toLowerCase().includes(queryLower) || v.toLowerCase().includes(queryLower);
  });

  // If nothing keyword-matched, fall back to returning all facts + prefs
  const finalFacts = matchedFacts.length > 0 || matchedPrefs.length > 0
    ? matchedFacts
    : facts;
  const finalPrefs = matchedFacts.length > 0 || matchedPrefs.length > 0
    ? matchedPrefs
    : preferences;

  return {
    query,
    facts: finalFacts.map(f => ({ key: f.key, value: f.value, source: f.source })),
    preferences: finalPrefs.map(p => ({ scope: p.scope, value: p.value })),
    episodes: episodes.map(e => ({
      ts: e.ts,
      question: e.question,
      topicSummary: e.topic_summary ?? '',
    })),
    totalMatches: finalFacts.length + finalPrefs.length + episodes.length,
  };
}

// ─── Format reply ─────────────────────────────────────────────────────────────

function oneLine(s: string, max = 180): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

/**
 * Formats a MemorySearchResult into a WhatsApp-friendly reply.
 */
export function formatMemoryReply(result: MemorySearchResult, locale = 'en-US'): string {
  if (result.totalMatches === 0) {
    return `🧠 No memories found for: _"${result.query}"_\n\nTell me things about yourself (e.g. "my name is …") and I'll remember them.`;
  }

  const parts: string[] = [`🧠 *Memory search for:* _"${result.query}"_\n`];

  if (result.facts.length > 0) {
    parts.push('*Facts I know about you:*');
    for (const f of result.facts) {
      const val = typeof f.value === 'string' ? f.value : JSON.stringify(f.value);
      parts.push(`• ${f.key.replace(/_/g, ' ')}: ${val}`);
    }
  }

  if (result.preferences.length > 0) {
    parts.push('\n*Your Preferences:*');
    for (const p of result.preferences) {
      const val = typeof p.value === 'string' ? p.value : JSON.stringify(p.value);
      parts.push(`• ${p.scope}: ${val}`);
    }
  }

  if (result.episodes.length > 0) {
    parts.push('\n*Related past questions:*');
    for (let i = 0; i < result.episodes.length; i++) {
      const ep = result.episodes[i];
      const date = new Date(ep.ts).toLocaleDateString(locale, {
        day: 'numeric', month: 'short', year: 'numeric',
      });
      parts.push(`${i + 1}. ${date} — "${oneLine(ep.question)}"`);
    }
  }

  return parts.join('\n');
}
