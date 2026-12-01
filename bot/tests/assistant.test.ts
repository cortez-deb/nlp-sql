import { AssistantAgent } from '../src/assistant';
import { NoopMemoryStore } from '../src/memory';
import type { ChatState } from '../src/state';

function makeState(): ChatState {
  return {
    turns: [],
    lastQuery: null,
    lastSeen: Date.now(),
    queue: Promise.resolve(),
  };
}

describe('AssistantAgent', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('calls list_data_sources and synthesizes a natural answer', async () => {
    const fetchMock = jest
      .fn()
      // Step 1: model requests list_data_sources
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'list_data_sources', args: {} } }],
              },
            },
          ],
        }),
      })
      // Step 2: model returns natural reply using tool output
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: 'You have an *orders* table in your database and a *SOP.pdf* document in your knowledge base.',
                  },
                ],
              },
            },
          ],
        }),
      });

    global.fetch = fetchMock as any;

    const client = {
      getEnrichedSchema: jest.fn().mockResolvedValue([
        {
          tableName: 'orders',
          businessName: 'Customer Orders',
          description: 'All e-commerce orders',
          columns: [{ name: 'order_id' }, { name: 'total_amount' }],
        },
      ]),
      query: jest.fn(),
    } as any;

    const agent = new AssistantAgent({
      config: {
        GEMINI_API_KEY: 'test-key',
        GEMINI_MODEL: 'gemini-2.5-flash',
        MEMORY_ENABLED: false,
      } as any,
      client,
      memoryStore: new NoopMemoryStore(),
      memoryService: {
        extractAndStore: jest.fn(),
        buildMemoryContextText: jest.fn().mockResolvedValue(''),
      },
    });

    const reply = await agent.respond({
      text: 'What kind of data do I have?',
      chatId: '254700000000@c.us',
      ownerId: 'david',
      state: makeState(),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.getEnrichedSchema).toHaveBeenCalledTimes(1);
    expect(reply).toContain('orders');
    expect(reply).toContain('SOP.pdf');
  });

  it('calls query_database and updates state.lastQuery and turns', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'query_database',
                      args: { question: 'How many orders were placed?' },
                    },
                  },
                ],
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'There are *42* orders in total.' }],
              },
            },
          ],
        }),
      });

    global.fetch = fetchMock as any;

    const client = {
      getEnrichedSchema: jest.fn().mockResolvedValue([]),
      query: jest.fn().mockResolvedValue({
        sql: 'SELECT COUNT(*) AS cnt FROM orders',
        results: [{ cnt: 42 }],
        rowCount: 1,
        summary: '42 orders total',
      }),
    } as any;

    const state = makeState();
    const agent = new AssistantAgent({
      config: {
        GEMINI_API_KEY: 'test-key',
        GEMINI_MODEL: 'gemini-2.5-flash',
        MEMORY_ENABLED: false,
      } as any,
      client,
      memoryStore: new NoopMemoryStore(),
      memoryService: {
        extractAndStore: jest.fn(),
        buildMemoryContextText: jest.fn().mockResolvedValue(''),
      },
    });

    const reply = await agent.respond({
      text: 'How many sales do we have?',
      chatId: '254700000000@c.us',
      ownerId: 'david',
      state,
    });

    expect(reply).toBe('There are *42* orders in total.');
    expect(state.lastQuery?.sql).toBe('SELECT COUNT(*) AS cnt FROM orders');
    expect(state.turns).toHaveLength(1);
  });

  it('calls export_csv tool and returns the download link', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'export_csv',
                      args: { question: 'All orders from last month' },
                    },
                  },
                ],
              },
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: 'Here is your CSV report (120 rows): https://example.com/downloads/report.csv',
                  },
                ],
              },
            },
          ],
        }),
      });

    global.fetch = fetchMock as any;

    const client = {
      getEnrichedSchema: jest.fn().mockResolvedValue([]),
      query: jest.fn().mockResolvedValue({
        sql: 'SELECT * FROM orders',
        results: [],
        rowCount: 120,
      }),
    } as any;

    const exportService = {
      export: jest.fn().mockResolvedValue({
        ok: true,
        url: 'https://example.com/downloads/report.csv',
        rowCount: 120,
        columns: ['id', 'total'],
        bytes: 4096,
      }),
    } as any;

    const state = makeState();
    const agent = new AssistantAgent({
      config: {
        GEMINI_API_KEY: 'test-key',
        GEMINI_MODEL: 'gemini-2.5-flash',
        MEMORY_ENABLED: false,
      } as any,
      client,
      memoryStore: new NoopMemoryStore(),
      memoryService: {
        extractAndStore: jest.fn(),
        buildMemoryContextText: jest.fn().mockResolvedValue(''),
      },
      exportService,
      exportConfig: { ttlHours: 24 } as any,
    });

    const reply = await agent.respond({
      text: 'Generate a downloadable spreadsheet of last month orders',
      chatId: '254700000000@c.us',
      ownerId: 'david',
      state,
    });

    expect(exportService.export).toHaveBeenCalledWith({
      ownerId: 'david',
      sql: 'SELECT * FROM orders',
      question: 'All orders from last month',
    });
    expect(state.lastQuery?.sql).toBe('SELECT * FROM orders');
    expect(reply).toContain('https://example.com/downloads/report.csv');
  });
});
