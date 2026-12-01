import { parseToolCommand, runTool } from '../src/tools';
import { searchMemories, formatMemoryReply } from '../src/tools/searchMemories';
import { formatKbReply } from '../src/tools/knowledgeBase';
import { IntentClassifier } from '../src/intent';
import { NoopMemoryStore, type Fact, type Preference, type Episode, type MemoryContext } from '../src/memory';

describe('Bot Tools: search_knowledgebase & search_memories', () => {
  describe('parseToolCommand', () => {
    it('parses /kb, /knowledgebase, and /search commands', () => {
      expect(parseToolCommand('/kb refund policy')).toEqual({
        tool: 'search_knowledgebase',
        query: 'refund policy',
      });
      expect(parseToolCommand('/knowledgebase shipping SLA')).toEqual({
        tool: 'search_knowledgebase',
        query: 'shipping SLA',
      });
      expect(parseToolCommand('/search Q3 revenue')).toEqual({
        tool: 'search_knowledgebase',
        query: 'Q3 revenue',
      });
    });

    it('parses /memories and /memory search commands', () => {
      expect(parseToolCommand('/memories David')).toEqual({
        tool: 'search_memories',
        query: 'David',
      });
      expect(parseToolCommand('/memory search revenue report')).toEqual({
        tool: 'search_memories',
        query: 'revenue report',
      });
    });

    it('returns null for non-tool commands or plain text', () => {
      expect(parseToolCommand('/help')).toBeNull();
      expect(parseToolCommand('/memory')).toBeNull();
      expect(parseToolCommand('search knowledgebase test')).toBeNull();
    });
  });

  describe('IntentClassifier tool intents', () => {
    it('detects search_knowledgebase deterministically', async () => {
      const classifier = new IntentClassifier();
      expect(await classifier.classify('search knowledgebase refund policy')).toBe('search_knowledgebase');
      expect(await classifier.classify('search kb onboarding guide')).toBe('search_knowledgebase');
      expect(await classifier.classify('search documents for SLA')).toBe('search_knowledgebase');
    });

    it('detects search_memories deterministically', async () => {
      const classifier = new IntentClassifier();
      expect(await classifier.classify('search memories for David')).toBe('search_memories');
      expect(await classifier.classify('search my memory for revenue')).toBe('search_memories');
    });
  });

  describe('searchMemories tool', () => {
    class MockMemoryStore extends NoopMemoryStore {
      async listFacts(_ctx: MemoryContext): Promise<Fact[]> {
        return [
          { key: 'preferred_name', value: 'David', updated_at: new Date() },
          { key: 'role', value: 'Analyst', updated_at: new Date() },
        ];
      }
      async listPreferences(_ctx: MemoryContext): Promise<Preference[]> {
        return [{ scope: 'global', value: { currency: 'KES' }, updated_at: new Date() }];
      }
      async searchEpisodes(_ctx: MemoryContext, search: { terms?: string[] }): Promise<Episode[]> {
        if (search.terms?.includes('revenue')) {
          return [
            {
              id: 1,
              ts: new Date('2026-10-01T10:00:00Z'),
              question: 'What was total revenue in September?',
              sql_text: 'SELECT SUM(total) FROM orders',
              topic_summary: 'total query on orders',
            },
          ];
        }
        return [];
      }
    }

    it('searches facts, preferences, and episodes and formats reply', async () => {
      const store = new MockMemoryStore();
      const res = await searchMemories(store, { ownerId: 'david' }, 'revenue');
      expect(res.episodes).toHaveLength(1);
      expect(res.episodes[0].question).toContain('revenue');
      expect(res.facts.length).toBeGreaterThan(0);

      const formatted = formatMemoryReply(res);
      expect(formatted).toContain('Memory search for');
      expect(formatted).toContain('What was total revenue in September?');
    });

    it('returns empty message when nothing matches', async () => {
      const store = new NoopMemoryStore();
      const res = await searchMemories(store, { ownerId: 'david' }, 'nonexistent');
      expect(res.totalMatches).toBe(0);
      expect(formatMemoryReply(res)).toContain('No memories found');
    });
  });

  describe('formatKbReply', () => {
    it('formats hits with document name, page, and table badge', () => {
      const reply = formatKbReply(
        {
          companyId: 'comp-1',
          hits: [
            {
              chunkId: 'c1',
              documentId: 'd1',
              documentName: 'Handbook.pdf',
              chunkIndex: 0,
              content: 'Refunds are processed within 5 business days.',
              score: 0.03,
              pageNumber: 4,
              hasTable: true,
              hasImage: false,
            },
          ],
        },
        'refund policy',
      );
      expect(reply).toContain('Handbook.pdf');
      expect(reply).toContain('p.4');
      expect(reply).toContain('📊');
      expect(reply).toContain('Refunds are processed within 5 business days.');
    });

    it('handles empty hits cleanly', () => {
      const reply = formatKbReply({ companyId: 'comp-1', hits: [] }, 'unknown');
      expect(reply).toContain('No documents found');
    });

    it('runs runTool for search_memories without touching DB', async () => {
      const reply = await runTool(
        { tool: 'search_memories', query: 'anything' },
        {
          chatId: '254700000000@c.us',
          ownerId: 'david',
          memoryStore: new NoopMemoryStore(),
          controlPool: {} as any,
          geminiApiKey: 'test',
        },
      );
      expect(reply).toContain('No memories found');
    });
  });
});
