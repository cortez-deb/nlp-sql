import type { Pool } from 'pg';
import {
  detectExportIntent,
  type NLSQLClient,
  type CsvExportService,
  type ExportConfig,
  type FewShotExample,
} from 'nlsql';
import type { BotConfig } from './config';
import type { GatewayAdapter, InboundMessage } from './gateway';
import { AccessController, maskSenderId } from './access';
import { ChatState, ChatStateStore, RateLimiter, Semaphore } from './state';
import { formatAnswer, friendlyError } from './format';
import { handleCommand } from './commands';
import { IntentClassifier } from './intent';
import { MemoryStore } from './memory';
import { MemoryService, formatHistoryReply } from './memoryService';
import { detectHistoryRequest, type HistoryRequest } from './history';
import type { CatalogLog } from './catalog/queryLog';
import { resolveAllowedSender, resolveCompanyId, runTool } from './tools/index';
import type { AssistantAgent } from './assistant';
import type { ExportQueue } from './exportQueue';

/** Max time to wait for preference lookup before querying without it. */
const USER_CONTEXT_TIMEOUT_MS = 1500;

export interface RouterDependencies {
  config: BotConfig;
  client: NLSQLClient;
  gateway: GatewayAdapter;
  accessController: AccessController;
  stateStore: ChatStateStore;
  rateLimiter: RateLimiter;
  semaphore: Semaphore;
  exportService?: CsvExportService | null;
  exportConfig?: ExportConfig | null;
  exportQueue?: ExportQueue | null;
  fewShotExamples?: FewShotExample[];
  intentClassifier?: IntentClassifier;
  memoryStore: MemoryStore;
  memoryService: MemoryService;
  catalogLog?: CatalogLog;
  controlPool?: Pool;
  assistant?: AssistantAgent;
  logger?: any;
  now?: () => number;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class MessageRouter {
  private config: BotConfig;
  private client: NLSQLClient;
  private gateway: GatewayAdapter;
  private accessController: AccessController;
  private stateStore: ChatStateStore;
  private rateLimiter: RateLimiter;
  private semaphore: Semaphore;
  private exportService?: CsvExportService | null;
  private exportConfig?: ExportConfig | null;
  private exportQueue?: ExportQueue | null;
  private fewShotExamples: FewShotExample[];
  private intentClassifier?: IntentClassifier;
  private memoryStore: MemoryStore;
  private memoryService: MemoryService;
  private catalogLog?: CatalogLog;
  private controlPool?: Pool;
  private assistant?: AssistantAgent;
  private logger?: any;
  private getNow: () => number;

  constructor(deps: RouterDependencies) {
    this.config = deps.config;
    this.client = deps.client;
    this.gateway = deps.gateway;
    this.accessController = deps.accessController;
    this.stateStore = deps.stateStore;
    this.rateLimiter = deps.rateLimiter;
    this.semaphore = deps.semaphore;
    this.exportService = deps.exportService;
    this.exportConfig = deps.exportConfig;
    this.exportQueue = deps.exportQueue;
    this.fewShotExamples = deps.fewShotExamples ?? [];
    this.intentClassifier = deps.intentClassifier;
    this.memoryStore = deps.memoryStore;
    this.memoryService = deps.memoryService;
    this.catalogLog = deps.catalogLog;
    this.controlPool = deps.controlPool;
    this.assistant = deps.assistant;
    this.logger = deps.logger;
    this.getNow = deps.now ?? (() => Date.now());
  }

  async handleInbound(msg: InboundMessage): Promise<void> {
    console.log(msg)
    const now = this.getNow();
    let decision;
    if (this.controlPool) {
      const pool = this.controlPool;
      try {
        decision = await this.accessController.checkDb(
          msg,
          async (m) => {
            let resolvedPhone = m.senderPhone;
            if (!resolvedPhone && this.gateway.resolveContactPhone) {
              const lidId = m.senderId.endsWith('@lid')
                ? m.senderId
                : m.chatId.endsWith('@lid')
                  ? m.chatId
                  : null;
              if (lidId) {
                resolvedPhone = await this.gateway.resolveContactPhone(lidId);
                if (resolvedPhone) {
                  m.senderPhone = resolvedPhone;
                }
              }
            }
            return resolveAllowedSender(pool, m.chatId, m.senderId, resolvedPhone);
          },
          now
        );
      } catch (err) {
        this.logger?.warn(
          { error: err instanceof Error ? err.message : String(err), chatId: maskSenderId(msg.chatId) },
          'Failed to check sender against control plane DB'
        );
        return;
      }
    } else {
      decision = this.accessController.check(msg, now);
    }

    if (!decision.allowed) {
      if (decision.reason === 'unknown_sender') {
        const sender = msg.senderPhone
          ? `${msg.senderPhone}@c.us`
          : msg.senderId || msg.chatId;

        if (!this.accessController.isWarned(sender)) {
          this.accessController.markWarned(sender);
          if (this.config.LOG_LEVEL === 'debug') {
            this.logger?.warn(
              { senderId: sender },
              `ignored unknown sender ${sender}`
            );
          } else {
            this.logger?.warn(
              { senderId: maskSenderId(sender) },
              `ignored unknown sender ${maskSenderId(sender)}`
            );
          }
        }
        return;
      }

      if (decision.reply) {
        try {
          await this.gateway.sendText(msg.chatId, decision.reply);
        } catch {
          // Swallow sendText errors
        }
      }

      return;
    }

    const companyId = decision.companyId
      ?? (this.controlPool
        ? await resolveCompanyId(this.controlPool, msg.chatId).catch(() => null)
        : null);
    const ownerId = companyId ? `${companyId}_${decision.ownerId}` : decision.ownerId;
    const state = this.stateStore.get(msg.chatId);

    // Ensure the identity is recorded in memory if enabled
    if (this.config.MEMORY_ENABLED) {
      await this.memoryStore.ensureIdentity(ownerId, msg.chatId).catch(err => {
        this.logger?.warn(
          { error: err instanceof Error ? err.message : String(err), ownerId, chatId: maskSenderId(msg.chatId) },
          'Failed to record identity mapping'
        );
      });
    }

    // Per-chat sequential queuing
    const prevQueue = state.queue;
    state.queue = (async () => {
      try {
        await prevQueue;
      } catch {
        // Prev task failure should not break queue
      }
      await this.processMessage(msg, ownerId, state, companyId);
    })();

    await state.queue;
  }

  private async processMessage(
    msg: InboundMessage,
    ownerId: string,
    state: ChatState,
    companyId?: string | null,
  ): Promise<void> {
    const release = await this.semaphore.acquire();
    try {
      const text = msg.text.trim();

      if (text.startsWith('/')) {
        await handleCommand({
          chatId: msg.chatId,
          ownerId,
          commandText: text,
          state,
          client: this.client,
          gateway: this.gateway,
          memoryStore: this.config.MEMORY_ENABLED ? this.memoryStore : undefined,
          catalogLog: this.catalogLog,
          controlPool: this.controlPool,
          geminiApiKey: this.config.GEMINI_API_KEY,
          locale: this.config.LOCALE,
          onExportLast: () =>
            this.handleExport({ kind: 'last' }, msg.chatId, ownerId, state),
        });
        return;
      }

      const exportIntent = detectExportIntent(text);
      if (exportIntent) {
        await this.handleExport(exportIntent, msg.chatId, ownerId, state);
        return;
      }

      // Conversation history ("what did we discuss in August?", "run that again").
      // Deterministic, no LLM call; only active when memory is enabled.
      if (this.config.MEMORY_ENABLED) {
        const historyReq = detectHistoryRequest(text, new Date(this.getNow()));
        if (historyReq) {
          await this.handleHistory(historyReq, msg, ownerId, state);
          return;
        }
      }

      if (this.assistant) {
        const now = this.getNow();
        const rl = this.rateLimiter.check(msg.chatId, now);
        if (!rl.allowed) {
          const replyText =
            rl.reason === 'daily'
              ? 'Daily limit reached.'
              : 'Slow down a little, try again in a minute.';
          await this.gateway.sendText(msg.chatId, replyText);
          return;
        }
        this.rateLimiter.record(msg.chatId, now);

        if (this.gateway.sendTyping) {
          this.gateway.sendTyping(msg.chatId, 'typing').catch(() => {});
        }
        try {
          const reply = await this.assistant.respond({
            text,
            chatId: msg.chatId,
            ownerId,
            companyId,
            state,
          });
          await this.gateway.sendText(msg.chatId, reply);
        } finally {
          if (this.gateway.sendTyping) {
            this.gateway.sendTyping(msg.chatId, 'paused').catch(() => {});
          }
        }
        return;
      }

      if (this.config.INTENT_ROUTING_ENABLED && this.intentClassifier) {
        try {
          const intent = await this.intentClassifier.classify(text);
          console.log(intent)
          if (intent === 'chitchat') {
            const memoryCtx = await this.memoryService.buildMemoryContextText({ ownerId });

            // Re-prompt chitchat to include memory
            const reply = await this.intentClassifier.generateChitchatReply(
              text + (memoryCtx ? `\n\nContext about me: ${memoryCtx}` : '')
            );
            await this.gateway.sendText(msg.chatId, reply);

            // Fire-and-forget extraction
            if (this.config.MEMORY_ENABLED) {
              this.memoryService.extractAndStore({ ownerId }, text).catch(e => {
                this.logger?.warn({ error: e instanceof Error ? e.name : 'Error' }, 'Fire-and-forget extraction failed');
              });
            }
            return;

          } else if (intent === 'memory_write') {
            if (!this.config.MEMORY_ENABLED) {
              await this.gateway.sendText(msg.chatId, "Memory is turned off, so I can't remember that.");
              return;
            }
            await this.gateway.sendText(msg.chatId, 'Updating memory');

            this.memoryService.extractAndStore({ ownerId }, text).catch((e) => {
              this.logger?.warn({
                error: e instanceof Error ? e.name : 'Error'
              }, 'Fire-and-forget extraction failed');

              this.gateway.sendText(msg.chatId, `memory update failed,error: ${e.name}`);

            });
            await this.gateway.sendText(msg.chatId, 'memory updated');
            return;

          } else if (intent === 'memory_read') {
            // Rule 6: Direct key lookup first
            const directMatch = text.match(/what(?:'s| is) my (name|language|role|focus)/i);
            if (directMatch && this.config.MEMORY_ENABLED) {
              let key = directMatch[1].toLowerCase();
              if (key === 'name') key = 'preferred_name';
              if (key === 'focus') key = 'current_focus';

              const val = await this.memoryStore.getFact({ ownerId }, key).catch(() => undefined);
              if (val) {
                await this.gateway.sendText(msg.chatId, `Your ${key.replace('_', ' ')} is ${val}.`);
                return;
              }
            }

            // Fallback if not directly matched or not found
            const memoryCtx = await this.memoryService.buildMemoryContextText({ ownerId });
            if (memoryCtx) {
              const reply = await this.intentClassifier.generateChitchatReply(
                `The user asked what you remember about them: "${text}". Here is what you know:\n${memoryCtx}`
              );
              await this.gateway.sendText(msg.chatId, reply);
            } else {
              await this.gateway.sendText(msg.chatId, 'I don\'t remember anything specific yet.');
            }
            return;
          } else if (intent === 'search_knowledgebase') {
            if (!this.controlPool) {
              await this.gateway.sendText(
                msg.chatId,
                'Knowledge base search is not configured (missing CONTROL_DATABASE_URL).'
              );
              return;
            }
            const cleanQuery = text
              .replace(/^(?:search\s+(?:the\s+)?(?:kb|knowledge\s*base|docs|documents?)|look\s*up\s+in\s+(?:kb|knowledge\s*base|documents?))[:\s]*/i, '')
              .trim();
            const reply = await runTool(
              { tool: 'search_knowledgebase', query: cleanQuery },
              {
                chatId: msg.chatId,
                ownerId,
                memoryStore: this.memoryStore,
                controlPool: this.controlPool,
                geminiApiKey: this.config.GEMINI_API_KEY,
                locale: this.config.LOCALE,
              }
            );
            await this.gateway.sendText(msg.chatId, reply);
            return;

          } else if (intent === 'search_memories') {
            if (!this.config.MEMORY_ENABLED) {
              await this.gateway.sendText(msg.chatId, 'Memory is disabled.');
              return;
            }
            const cleanQuery = text
              .replace(/^(?:search\s+(?:my\s+)?memor(?:y|ies)|find\s+in\s+(?:my\s+)?memor(?:y|ies))[:\s]*/i, '')
              .trim() || text;
            const reply = await runTool(
              { tool: 'search_memories', query: cleanQuery },
              {
                chatId: msg.chatId,
                ownerId,
                memoryStore: this.memoryStore,
                controlPool: this.controlPool as Pool,
                geminiApiKey: this.config.GEMINI_API_KEY,
                locale: this.config.LOCALE,
              }
            );
            await this.gateway.sendText(msg.chatId, reply);
            return;

          }
        } catch (err: any) {
          this.logger?.warn(
            { error: err instanceof Error ? err.message : String(err) },
            'Intent classifier failed, falling back to database_question'
          );
          // Fall through to database_question handling
        }
      }

      await this.handleQuestion(text, msg, ownerId, state);
    } catch (err: any) {
      this.logger?.error(
        {
          msgId: msg.id,
          ownerId,
          error: err instanceof Error ? err.message : String(err),
        },
        'Unexpected error processing inbound message'
      );
      try {
        await this.gateway.sendText(
          msg.chatId,
          'Something went wrong. Please try again.'
        );
      } catch {
        // Swallow sendText failure
      }
    } finally {
      release();
    }
  }

  private async handleQuestion(
    text: string,
    msg: InboundMessage,
    ownerId: string,
    state: ChatState
  ): Promise<void> {
    const now = this.getNow();
    const rl = this.rateLimiter.check(msg.chatId, now);

    if (!rl.allowed) {
      const replyText =
        rl.reason === 'daily'
          ? 'Daily limit reached.'
          : 'Slow down a little, try again in a minute.';
      await this.gateway.sendText(msg.chatId, replyText);
      return;
    }

    this.rateLimiter.record(msg.chatId, now);

    if (this.gateway.sendTyping) {
      this.gateway.sendTyping(msg.chatId, 'typing').catch(() => { });
    }

    let ackTimer: NodeJS.Timeout | null = null;

    ackTimer = setTimeout(async () => {
      try {
        await this.gateway.sendText(msg.chatId, 'Working on it...');
      } catch {
        // Ignore ack send failures
      }
    }, 4000);

    try {
      const currentDate = new Date(now).toLocaleDateString('en-CA');
      const userContext = await this.loadUserContext(ownerId, text);
      console.log(JSON.stringify(
        {
          text,
          history: [...state.turns],
          summarize: true,
          summaryMaxChars: 600,
          maxRetries: 2,
          fewShotExamples: this.fewShotExamples,
          currentDate,
          ...(userContext ? { userContext } : {}),
        }
      ))
      console.log("--------------------")
      console.log("[router] Executing query for ownerId:", ownerId, "chatId:", maskSenderId(msg.chatId), "text length:", text.length, "userContext length:", userContext.length)
      const result = await this.client.query(text, {
        history: [...state.turns],
        summarize: true,
        summaryMaxChars: 600,
        maxRetries: this.config.SQL_MAX_RETRIES ?? 12,
        fewShotExamples: this.fewShotExamples,
        currentDate,
        ...(userContext ? { userContext } : {}),
      });
      console.log("[router] Query result for ownerId:", ownerId, "chatId:", maskSenderId(msg.chatId), "rowCount:", result.rowCount, "error:", result.error ? result.errorKind : "none", "timing:", result.timing, "result size:", formatBytes(JSON.stringify(result).length))

      if (ackTimer) clearTimeout(ackTimer);

      // Fire-and-forget catalog log; never delays or breaks the reply.
      this.catalogLog?.record(ownerId, text, result);

      if (result.error) {
        const errReply = friendlyError(result);
        await this.gateway.sendText(msg.chatId, errReply);

        this.logger?.info(
          {
            msgId: msg.id,
            ownerId,
            attempts: result.attempts,
            errorKind: result.errorKind,
            timing: result.timing,
          },
          'Query error'
        );
      } else {
        const formatted = formatAnswer(result, {
          locale: this.config.LOCALE,
          exportEnabled: Boolean(this.exportService),
        });
        await this.gateway.sendText(msg.chatId, formatted);

        const resultColumns =
          result.results && result.results.length > 0
            ? Object.keys(result.results[0])
            : [];

        state.turns.push({
          question: text,
          sql: result.sql!,
          resultColumns,
          rowCount: result.rowCount,
          summary: result.summary ?? '',
        });

        if (state.turns.length > 3) {
          state.turns = state.turns.slice(-3);
        }

        state.lastQuery = {
          question: text,
          sql: result.sql!,
        };

        // Fire-and-forget episode write AFTER the reply is sent. Only the
        // question, SQL and a generic topic are stored, never result rows.
        if (this.config.MEMORY_ENABLED && this.memoryService.recordEpisode && result.sql) {
          this.memoryService
            .recordEpisode({ ownerId }, text, result.sql, new Date(now))
            .catch((e) => {
              this.logger?.warn({ error: e instanceof Error ? e.message : 'Error' }, 'Episode write failed');
            });
        }

        this.logger?.info(
          {
            msgId: msg.id,
            ownerId,
            attempts: result.attempts,
            rowCount: result.rowCount,
            timing: result.timing,
          },
          'Query success'
        );
      }
    } finally {
      if (ackTimer) clearTimeout(ackTimer);
      if (this.gateway.sendTyping) {
        this.gateway.sendTyping(msg.chatId, 'paused').catch(() => { });
      }
    }
  }

  /**
   * Loads query-relevant preferences. Bounded by a timeout and never throws,
   * so a slow or failing memory DB cannot delay or break a query.
   */
  private async loadUserContext(ownerId: string, question: string): Promise<string> {
    if (!this.config.MEMORY_ENABLED || !this.memoryService.buildQueryUserContext) return '';
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(''), USER_CONTEXT_TIMEOUT_MS);
      });
      return await Promise.race([
        this.memoryService.buildQueryUserContext({ ownerId }, question).catch(() => ''),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Answers history questions from stored episodes only (never invented), or
   * re-submits a found question through the normal database_question path so
   * validation and execution still apply.
   */
  private async handleHistory(
    req: HistoryRequest,
    msg: InboundMessage,
    ownerId: string,
    state: ChatState
  ): Promise<void> {
    if (req.kind === 'rerun') {
      let question: string | undefined;
      const hasFilter = req.terms.length > 0 || req.range.from || req.range.to;
      if (!hasFilter && state.lastQuery?.question) {
        question = state.lastQuery.question;
      } else {
        try {
          const found = await this.memoryStore.searchEpisodes(
            { ownerId },
            { terms: req.terms, from: req.range.from, to: req.range.to, limit: 1 }
          );
          question = found[0]?.question;
        } catch (err) {
          this.logger?.warn({ error: err instanceof Error ? err.message : 'Error' }, 'Episode search failed');
          await this.gateway.sendText(msg.chatId, "I couldn't reach my history right now. Please ask the question again.");
          return;
        }
      }
      if (!question) {
        await this.gateway.sendText(msg.chatId, "I couldn't find a matching past question to run again.");
        return;
      }
      await this.gateway.sendText(msg.chatId, `Re-running: "${question.replace(/\s+/g, ' ').slice(0, 200)}"`);
      await this.handleQuestion(question, msg, ownerId, state);
      return;
    }

    try {
      const episodes = await this.memoryStore.searchEpisodes(
        { ownerId },
        { terms: req.terms, from: req.range.from, to: req.range.to, limit: 5 }
      );
      await this.gateway.sendText(msg.chatId, formatHistoryReply(episodes, req.range.label, this.config.LOCALE));
    } catch (err) {
      this.logger?.warn({ error: err instanceof Error ? err.message : 'Error' }, 'Episode search failed');
      await this.gateway.sendText(msg.chatId, "I couldn't reach my history right now.");
    }
  }

  private async handleExport(
    intent: { kind: 'last' } | { kind: 'new'; question: string },
    chatId: string,
    ownerId: string,
    state: ChatState
  ): Promise<void> {
    const now = this.getNow();
    const rl = this.rateLimiter.check(chatId, now);

    if (!rl.allowed) {
      const replyText =
        rl.reason === 'daily'
          ? 'Daily limit reached.'
          : 'Slow down a little, try again in a minute.';
      await this.gateway.sendText(chatId, replyText);
      return;
    }

    this.rateLimiter.record(chatId, now);

    if (!this.exportService) {
      await this.gateway.sendText(chatId, "CSV export isn't set up yet.");
      return;
    }

    let sqlToExport = '';
    let questionText = '';

    if (intent.kind === 'last') {
      if (!state.lastQuery || !state.lastQuery.sql) {
        await this.gateway.sendText(
          chatId,
          'Ask a question first, then reply `csv`.'
        );
        return;
      }
      sqlToExport = state.lastQuery.sql;
      questionText = state.lastQuery.question;
    } else {
      // intent.kind === 'new'
      const currentDate = new Date(now).toLocaleDateString('en-CA');
      const result = await this.client.query(intent.question, {
        history: [...state.turns],
        summarize: false,
        maxRetries: this.config.SQL_MAX_RETRIES ?? 12,
        fewShotExamples: this.fewShotExamples,
        currentDate,
      });

      if (result.error || !result.sql) {
        await this.gateway.sendText(chatId, friendlyError(result));
        return;
      }

      sqlToExport = result.sql;
      questionText = intent.question;
      state.lastQuery = {
        question: questionText,
        sql: sqlToExport,
      };

      // If small table, reply with short answer first
      if (result.rowCount <= 5 && result.results && result.results.length > 0) {
        const formatted = formatAnswer(result, {
          locale: this.config.LOCALE,
          exportEnabled: true,
        });
        await this.gateway.sendText(chatId, formatted);
      }
    }

    if (this.exportQueue) {
      const status = this.exportQueue.enqueue({
        ownerId,
        chatId,
        sql: sqlToExport,
        question: questionText,
      });
      const positionText = status.position > 1
        ? ` It is queued at position ${status.position}.`
        : '';
      await this.gateway.sendText(
        chatId,
        `Export job ${status.id} has been queued.${positionText} I’ll notify you here when it is ready.`,
      );
      return;
    }

    // Compatibility fallback when no queue is configured.
    let ackTimer: NodeJS.Timeout | null = null;
    ackTimer = setTimeout(async () => {
      try {
        await this.gateway.sendText(chatId, 'Preparing your export...');
      } catch {
        // Ignore ack failure
      }
    }, 4000);

    try {
      const exportRes = await this.exportService.export({
        ownerId,
        sql: sqlToExport,
        question: questionText,
      });

      if (ackTimer) clearTimeout(ackTimer);

      if (!exportRes.ok) {
        let msg = 'Export failed. Please try again.';
        if (exportRes.code === 'EMPTY') {
          msg = 'No rows to export.';
        } else if (exportRes.code === 'REJECTED') {
          msg = "I can't export that query.";
        } else if (exportRes.code === 'TIMEOUT') {
          msg = 'The export took too long. Try a narrower question.';
        }
        await this.gateway.sendText(chatId, msg);
        return;
      }

      const ttlHours = this.exportConfig?.ttlHours ?? 24;
      const sizeStr = formatBytes(exportRes.bytes);
      let replyMsg = `Export ready: ${exportRes.rowCount} rows, ${exportRes.columns.length} columns, ${sizeStr}.\n${exportRes.url}\nLink valid for ${ttlHours}h.`;

      if (exportRes.truncatedReason === 'rows') {
        replyMsg += `\nLimited to the first ${this.exportConfig?.maxRows ?? 100000} rows.`;
      } else if (exportRes.truncatedReason === 'bytes') {
        const maxMb = Math.round(
          (this.exportConfig?.maxBytes ?? 50 * 1024 * 1024) / (1024 * 1024)
        );
        replyMsg += `\nLimited to ${maxMb} MB.`;
      }

      await this.gateway.sendText(chatId, replyMsg);
    } catch (err: any) {
      this.logger?.error(
        {
          ownerId,
          error: err instanceof Error ? err.message : String(err),
        },
        'Export execution failed'
      );
      await this.gateway.sendText(chatId, 'Export failed. Please try again.');
    } finally {
      if (ackTimer) clearTimeout(ackTimer);
    }
  }
}
