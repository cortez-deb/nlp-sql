/**
 * assistant.ts
 *
 * Conversational, tool-using assistant powered by Gemini function calling.
 * Replaces rigid one-shot intent routing with a multi-step agent loop that can
 * combine knowledge-base documents, user memories, database schema inspection,
 * and SQL queries into natural, helpful WhatsApp replies.
 */

import type { Pool } from 'pg';
import type { NLSQLClient, FewShotExample, CsvExportService, ExportConfig } from 'nlsql';
import type { BotConfig } from './config';
import type { ChatState } from './state';
import type { MemoryStore } from './memory';
import type { MemoryService } from './memoryService';
import type { CatalogLog } from './catalog/queryLog';
import { searchKnowledgeBase, resolveCompanyId } from './tools/knowledgeBase';
import { searchMemories } from './tools/searchMemories';
import type { ExportQueue } from './exportQueue';

const DEFAULT_MAX_TOOL_ITERATIONS = 12;
const GEMINI_TIMEOUT_MS = 25_000;
const USER_CONTEXT_TIMEOUT_MS = 1500;

export interface AssistantDeps {
  config: BotConfig;
  client: NLSQLClient;
  memoryStore: MemoryStore;
  memoryService: MemoryService;
  controlPool?: Pool;
  catalogLog?: CatalogLog;
  fewShotExamples?: FewShotExample[];
  exportService?: CsvExportService | null;
  exportConfig?: ExportConfig | null;
  exportQueue?: ExportQueue | null;
  logger?: any;
  now?: () => number;
}

export interface AssistantInput {
  text: string;
  chatId: string;
  ownerId: string;
  companyId?: string | null;
  state: ChatState;
}

// ─── Gemini REST types ────────────────────────────────────────────────────────

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
  }>;
  error?: { message?: string; code?: number };
}

const TOOL_DECLARATIONS = [
  {
    name: 'search_knowledgebase',
    description:
      'Search uploaded company documents (business process docs, policies, manuals, PDFs, CVs, guides). Use this whenever the user asks about company processes, policies, documentation, or anything that might be in uploaded files.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Search query describing the topic or keywords to look up.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_memories',
    description:
      'Search stored personal facts, preferences, and past questions for this user. Use this when the user asks about themselves, their preferences, or past discussions.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Keywords to search across facts, preferences, and past questions.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'save_memory',
    description:
      'Save a durable personal fact or preference the user shared (e.g., their name, role, language, or reporting preference).',
    parameters: {
      type: 'OBJECT',
      properties: {
        statement: {
          type: 'STRING',
          description: 'The user statement containing the fact or preference to remember.',
        },
      },
      required: ['statement'],
    },
  },
  {
    name: 'list_data_sources',
    description:
      'List all available SQL database tables (with their descriptions and columns) and all indexed documents in the knowledge base. Use this when the user asks what data, tables, or documents are available, or before querying if you are unsure what tables exist.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
  {
    name: 'query_database',
    description:
      'Run a natural-language question against the SQL database to get live numbers, counts, totals, lists, or reports. Provide a clear, specific question referencing the relevant business entities/tables.',
    parameters: {
      type: 'OBJECT',
      properties: {
        question: {
          type: 'STRING',
          description: 'Clear natural-language data question to answer with SQL.',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'export_csv',
    description:
      'Generate a downloadable CSV report/spreadsheet from a SQL query or from the most recent query. Use this when the user asks for a CSV, spreadsheet, export, or downloadable report.',
    parameters: {
      type: 'OBJECT',
      properties: {
        question: {
          type: 'STRING',
          description:
            'Optional natural-language data question to query and export as CSV. Omit to export the most recent query.',
        },
      },
    },
  },
];

// ─── AssistantAgent ───────────────────────────────────────────────────────────

export class AssistantAgent {
  private readonly getNow: () => number;

  constructor(private readonly deps: AssistantDeps) {
    this.getNow = deps.now ?? (() => Date.now());
  }

  async respond(input: AssistantInput): Promise<string> {
    const { text, chatId, ownerId, companyId, state } = input;

    const [memoryCtx, userContext] = await Promise.all([
      this.deps.config.MEMORY_ENABLED
        ? this.deps.memoryService.buildMemoryContextText({ ownerId }).catch(() => '')
        : Promise.resolve(''),
      this.loadUserContext(ownerId, text),
    ]);

    const systemInstruction = this.buildSystemPrompt(memoryCtx, state);
    const contents: GeminiContent[] = [];

    // Include recent conversation turns for natural continuity
    for (const turn of state.turns.slice(-3)) {
      contents.push({ role: 'user', parts: [{ text: turn.question }] });
      contents.push({
        role: 'model',
        parts: [{ text: turn.summary || `Ran query: ${turn.sql}` }],
      });
    }

    contents.push({ role: 'user', parts: [{ text }] });

    const maxSteps = Math.max(
      1,
      this.deps.config.ASSISTANT_MAX_STEPS ?? DEFAULT_MAX_TOOL_ITERATIONS,
    );
    for (let step = 0; step < maxSteps; step++) {
      const response = await this.callGemini(systemInstruction, contents);
      const parts = response.candidates?.[0]?.content?.parts ?? [];

      const functionCalls = parts.filter((p) => p.functionCall);
      if (functionCalls.length === 0) {
        const replyText = parts
          .map((p) => p.text ?? '')
          .join('')
          .trim();
        return (
          replyText ||
          "I'm not sure how to help with that yet. Could you share a bit more detail?"
        );
      }

      // Append model turn containing the function call(s)
      contents.push({ role: 'model', parts });

      // Execute all requested tools in parallel
      const responseParts: GeminiPart[] = await Promise.all(
        functionCalls.map(async (fc) => {
          const name = fc.functionCall!.name;
          const args = fc.functionCall!.args ?? {};
          const result = await this.executeTool(name, args, {
            chatId,
            ownerId,
            companyId,
            state,
            userContext,
          });
          return {
            functionResponse: {
              name,
              response: result,
            },
          };
        }),
      );

      contents.push({ role: 'user', parts: responseParts });
    }

    // Final synthesis turn if we hit the tool-iteration cap
    const finalResp = await this.callGemini(systemInstruction, contents, false);
    const finalText = (finalResp.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .join('')
      .trim();

    return (
      finalText ||
      'I gathered the information above, but hit my step limit before finishing. Could you ask a more specific follow-up?'
    );
  }

  private buildSystemPrompt(memoryCtx: string, state: ChatState): string {
    const today = new Date(this.getNow()).toLocaleDateString('en-CA');
    const lines = [
      'You are a helpful, natural, conversational AI assistant on WhatsApp.',
      `Today's date is ${today}.`,
      '',
      'How to behave:',
      '- Talk like a sharp, friendly human colleague — never robotic, never say "Feel free to ask me any database questions" or "I cannot answer that from the available data" as a canned fallback.',
      '- You have tools to search uploaded business process documents (`search_knowledgebase`), search personal memories (`search_memories`), save memories (`save_memory`), inspect available database tables and uploaded files (`list_data_sources`), query live SQL data (`query_database`), and generate downloadable CSV reports (`export_csv`).',
      '- Use tools proactively whenever needed, and combine results from multiple tools to give complete answers (for example, check both `search_knowledgebase` and `search_memories` if someone asks about qualifications, processes, or context).',
      '- When the user asks what data, tables, or documents exist, ALWAYS call `list_data_sources` first.',
      '- If `query_database` fails or you are unsure of table/column names, call `list_data_sources` or `search_knowledgebase` to understand the schema/business terms, then either retry `query_database` with a clearer question or explain plainly what data is available vs. missing.',
      '- Never invent numbers, facts, SQL results, or document contents. Only state what tools returned.',
      '- Format replies cleanly for WhatsApp: concise, clear, using *single asterisks* for bold (avoid `#` headings or `**double asterisks**`).',
    ];

    if (memoryCtx) {
      lines.push('', 'Known context about this user:', memoryCtx);
    }

    if (state.lastQuery) {
      lines.push('', `Last SQL query run: "${state.lastQuery.question}"`);
    }

    return lines.join('\n');
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    ctx: { chatId: string; ownerId: string; companyId?: string | null; state: ChatState; userContext: string },
  ): Promise<Record<string, unknown>> {
    try {
      switch (name) {
        case 'search_knowledgebase': {
          const query = String(args.query ?? '').trim();
          if (!query) return { error: 'query is required' };
          if (!this.deps.controlPool) {
            return { error: 'Knowledge base is not configured (missing CONTROL_DATABASE_URL).' };
          }
          const res = await searchKnowledgeBase(
            this.deps.controlPool,
            ctx.chatId,
            query,
            this.deps.config.GEMINI_API_KEY,
            6,
            ctx.companyId,
          );
          if (res.error && res.hits.length === 0) {
            return { hits: [], note: res.error };
          }
          return {
            hits: res.hits.map((h) => ({
              document: h.documentName,
              page: h.pageNumber,
              hasTable: h.hasTable,
              content: h.content,
            })),
          };
        }

        case 'search_memories': {
          const query = String(args.query ?? '').trim();
          if (!this.deps.config.MEMORY_ENABLED) {
            return { note: 'Memory is disabled.' };
          }
          const res = await searchMemories(
            this.deps.memoryStore,
            { ownerId: ctx.ownerId },
            query,
            5,
          );
          return {
            facts: res.facts,
            preferences: res.preferences,
            episodes: res.episodes,
          };
        }

        case 'save_memory': {
          const statement = String(args.statement ?? '').trim();
          if (!statement) return { saved: false, reason: 'empty statement' };
          if (!this.deps.config.MEMORY_ENABLED) {
            return { saved: false, reason: 'memory is disabled' };
          }
          await this.deps.memoryService.extractAndStore(
            { ownerId: ctx.ownerId },
            statement,
          );
          return { saved: true };
        }

        case 'list_data_sources': {
          const tables = await this.deps.client.getEnrichedSchema().catch(() => []);
          const tableList = tables.slice(0, 40).map((t) => ({
            tableName: t.tableName,
            businessName: t.businessName,
            description: t.description,
            columns: (t.columns ?? []).slice(0, 12).map((c) => c.name),
          }));

          let documents: Array<{ name: string; status: string; detail: string | null }> = [];
          if (this.deps.controlPool) {
            const companyId = ctx.companyId
              ?? (await resolveCompanyId(this.deps.controlPool, ctx.chatId).catch(() => null));
            if (companyId) {
              const docRes = await this.deps.controlPool
                .query<{ name: string; status: string; status_detail: string | null }>(
                  `SELECT name, status, status_detail
                     FROM cp_documents
                    WHERE company_id = $1 AND status != 'removed'
                    ORDER BY created_at DESC
                    LIMIT 25`,
                  [companyId],
                )
                .catch(() => ({ rows: [] }));
              documents = docRes.rows.map((r) => ({
                name: r.name,
                status: r.status,
                detail: r.status_detail,
              }));
            }
          }

          return {
            databaseTables: tableList,
            uploadedDocuments: documents,
          };
        }

        case 'query_database': {
          const question = String(args.question ?? '').trim();
          if (!question) return { error: 'question is required' };

          const now = this.getNow();
          const currentDate = new Date(now).toLocaleDateString('en-CA');
          const result = await this.deps.client.query(question, {
            history: [...ctx.state.turns],
            summarize: true,
            summaryMaxChars: 600,
            maxRetries: this.deps.config.SQL_MAX_RETRIES ?? 12,
            fewShotExamples: this.deps.fewShotExamples ?? [],
            currentDate,
            ...(ctx.userContext ? { userContext: ctx.userContext } : {}),
          });

          this.deps.catalogLog?.record(ctx.ownerId, question, result);
          console.log('[assistant] query_database:', {
            question,
            sql: result.sql ?? null,
            error: result.error ?? null,
            errorKind: result.errorKind ?? null,
            rowCount: result.rowCount ?? 0,
          });

          if (result.error) {
            return {
              ok: false,
              error: result.error,
              errorKind: result.errorKind ?? 'unknown',
            };
          }

          const resultColumns =
            result.results && result.results.length > 0
              ? Object.keys(result.results[0])
              : [];

          ctx.state.turns.push({
            question,
            sql: result.sql!,
            resultColumns,
            rowCount: result.rowCount,
            summary: result.summary ?? '',
          });
          if (ctx.state.turns.length > 3) {
            ctx.state.turns = ctx.state.turns.slice(-3);
          }
          ctx.state.lastQuery = {
            question,
            sql: result.sql!,
          };

          if (
            this.deps.config.MEMORY_ENABLED &&
            this.deps.memoryService.recordEpisode &&
            result.sql
          ) {
            this.deps.memoryService
              .recordEpisode({ ownerId: ctx.ownerId }, question, result.sql, new Date(now))
              .catch(() => undefined);
          }

          return {
            ok: true,
            sql: result.sql,
            rowCount: result.rowCount ?? 0,
            summary: result.summary ?? '',
            rows: (result.results ?? []).slice(0, 15),
          };
        }

        case 'export_csv': {
          if (!this.deps.exportService) {
            return { ok: false, error: 'CSV export is not configured on this server.' };
          }

          const requestedQuestion =
            typeof args.question === 'string' ? args.question.trim() : '';

          let sqlToExport = '';
          let questionText = '';

          if (requestedQuestion) {
            const now = this.getNow();
            const currentDate = new Date(now).toLocaleDateString('en-CA');
            const result = await this.deps.client.query(requestedQuestion, {
              history: [...ctx.state.turns],
              summarize: false,
              maxRetries: this.deps.config.SQL_MAX_RETRIES ?? 12,
              fewShotExamples: this.deps.fewShotExamples ?? [],
              currentDate,
              ...(ctx.userContext ? { userContext: ctx.userContext } : {}),
            });
            if (result.error || !result.sql) {
              console.log('[assistant] export_csv SQL failed:', {
                question: requestedQuestion,
                sql: result.sql ?? null,
                error: result.error ?? null,
                errorKind: result.errorKind ?? null,
              });
              return {
                ok: false,
                error: result.error ?? 'Could not generate SQL for that export.',
                errorKind: result.errorKind ?? 'unknown',
              };
            }
            console.log('[assistant] export_csv SQL:', {
              question: requestedQuestion,
              sql: result.sql,
            });
            sqlToExport = result.sql;
            questionText = requestedQuestion;
            ctx.state.lastQuery = { question: questionText, sql: sqlToExport };
          } else if (ctx.state.lastQuery?.sql) {
            sqlToExport = ctx.state.lastQuery.sql;
            questionText = ctx.state.lastQuery.question;
          } else {
            return {
              ok: false,
              error: 'No recent query found to export. Provide a question to export.',
            };
          }

          if (this.deps.exportQueue) {
            const status = this.deps.exportQueue.enqueue({
              ownerId: ctx.ownerId,
              chatId: ctx.chatId,
              sql: sqlToExport,
              question: questionText,
            });
            const positionText = status.position > 1
              ? ` It is queued at position ${status.position}.`
              : '';
            return {
              ok: true,
              queued: true,
              jobId: status.id,
              message: `Export job ${status.id} has been queued.${positionText} I’ll notify you here when it is ready.`,
            };
          }

          const exportRes = await this.deps.exportService.export({
            ownerId: ctx.ownerId,
            sql: sqlToExport,
            question: questionText,
          });

          if (!exportRes.ok) {
            return {
              ok: false,
              code: exportRes.code,
              error:
                exportRes.code === 'EMPTY'
                  ? 'Query returned no rows to export.'
                  : exportRes.code === 'REJECTED'
                    ? 'Query was rejected for export.'
                    : exportRes.code === 'TIMEOUT'
                      ? 'Export timed out; try a narrower query.'
                      : 'Export failed.',
            };
          }

          return {
            ok: true,
            url: exportRes.url,
            rowCount: exportRes.rowCount,
            columnsCount: exportRes.columns.length,
            bytes: exportRes.bytes,
            ttlHours: this.deps.exportConfig?.ttlHours ?? 24,
            truncatedReason: exportRes.truncatedReason ?? null,
          };
        }

        default:
          return { error: `Unknown tool: ${name}` };
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async callGemini(
    systemInstruction: string,
    contents: GeminiContent[],
    includeTools = true,
  ): Promise<GeminiResponse> {
    const model = encodeURIComponent(this.deps.config.GEMINI_MODEL);
    const key = encodeURIComponent(this.deps.config.GEMINI_API_KEY);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: {
        temperature: 0.3,
      },
    };
    if (includeTools) {
      body.tools = [{ functionDeclarations: TOOL_DECLARATIONS }];
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Gemini API ${res.status}: ${detail.slice(0, 200)}`);
    }

    return (await res.json()) as GeminiResponse;
  }

  private async loadUserContext(ownerId: string, question: string): Promise<string> {
    if (!this.deps.config.MEMORY_ENABLED || !this.deps.memoryService.buildQueryUserContext) {
      return '';
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(''), USER_CONTEXT_TIMEOUT_MS);
      });
      return await Promise.race([
        this.deps.memoryService.buildQueryUserContext({ ownerId }, question).catch(() => ''),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
