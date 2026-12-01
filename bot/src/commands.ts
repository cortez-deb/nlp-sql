import type { NLSQLClient } from 'nlsql';
import type { Pool } from 'pg';
import type { ChatState } from './state';
import type { GatewayAdapter } from './gateway';
import type { MemoryStore } from './memory';
import type { CatalogLog } from './catalog/queryLog';
import { runTool } from './tools/index';

export interface CommandContext {
  chatId: string;
  ownerId: string;
  commandText: string;
  state: ChatState;
  client: NLSQLClient;
  gateway: GatewayAdapter;
  memoryStore?: MemoryStore;
  catalogLog?: CatalogLog;
  onExportLast: () => Promise<void>;
  /** Control-plane pool for knowledge base search (optional). */
  controlPool?: Pool;
  geminiApiKey?: string;
  locale?: string;
}

let isRefreshing = false;

export async function handleCommand(ctx: CommandContext): Promise<void> {
  const { chatId, ownerId, state, commandText, client, gateway, memoryStore, catalogLog, onExportLast, controlPool, geminiApiKey, locale } = ctx;
  const trimmed = commandText.trim();
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const arg = parts.slice(1).join(' ').toLowerCase();
  const argRaw = parts.slice(1).join(' '); // preserve original casing for queries

  switch (cmd) {
    case '/help': {
      const helpText = [
        '*Database Assistant Help*',
        '',
        'Ask me questions about your database in plain English!',
        '',
        '*Examples:*',
        '• "How many orders were placed last month?"',
        '• "Who are our top 5 customers by revenue?"',
        '',
        '*Commands:*',
        '• */help* - Show this help guide',
        '• */tables* - List available database tables',
        '• */sql* - Show SQL query for the last answer',
        '• */csv* - Export last query results as CSV',
        '• */kb <query>* - Search uploaded documents (knowledge base)',
        '• */memories <query>* - Search your stored facts, preferences & history',
        '• */memory* - Show all stored facts, preferences and history count',
        '• */forget* - Delete all stored facts, preferences and history',
        '• */reset* - Clear conversation history',
        '• */refresh* [all] - Refresh schema enrichment',
      ].join('\n');
      await gateway.sendText(chatId, helpText);
      return;
    }

    case '/tables': {
      try {
        const schema = await client.getEnrichedSchema();
        if (!schema || schema.length === 0) {
          await gateway.sendText(chatId, 'No enriched tables found.');
          return;
        }

        const lines = schema.map((t) => {
          const bName = t.businessName?.trim();
          return bName ? `${bName} (${t.tableName})` : t.tableName;
        });

        const maxLines = 40;
        let responseText = '*Available Tables:*\n';
        if (lines.length <= maxLines) {
          responseText += lines.map((l) => `• ${l}`).join('\n');
        } else {
          const shown = lines.slice(0, maxLines);
          const remaining = lines.length - maxLines;
          responseText += shown.map((l) => `• ${l}`).join('\n');
          responseText += `\n... and ${remaining} more tables.`;
        }

        await gateway.sendText(chatId, responseText);
      } catch (err: any) {
        await gateway.sendText(
          chatId,
          'Failed to retrieve tables: ' + (err instanceof Error ? err.message : String(err))
        );
      }
      return;
    }

    case '/sql': {
      if (state.lastQuery && state.lastQuery.sql) {
        await gateway.sendText(chatId, '```\n' + state.lastQuery.sql + '\n```');
      } else {
        await gateway.sendText(chatId, 'No query yet.');
      }
      return;
    }

    case '/kb':
    case '/knowledgebase':
    case '/search': {
      if (!argRaw) {
        await gateway.sendText(chatId, 'Usage: */kb <query>* — search uploaded documents.');
        return;
      }
      if (!controlPool) {
        await gateway.sendText(chatId, 'Knowledge base search is not configured (missing CONTROL_DATABASE_URL).');
        return;
      }
      const reply = await runTool(
        { tool: 'search_knowledgebase', query: argRaw },
        {
          chatId,
          ownerId,
          memoryStore: memoryStore ?? ({} as MemoryStore),
          controlPool,
          geminiApiKey: geminiApiKey ?? '',
          locale,
        },
      );
      await gateway.sendText(chatId, reply);
      return;
    }

    case '/memories': {
      if (!memoryStore) {
        await gateway.sendText(chatId, 'Memory is disabled.');
        return;
      }
      if (!argRaw) {
        await gateway.sendText(chatId, 'Usage: */memories <query>* — search stored facts, preferences & history.');
        return;
      }
      const reply = await runTool(
        { tool: 'search_memories', query: argRaw },
        {
          chatId,
          ownerId,
          memoryStore,
          controlPool: controlPool as Pool,
          geminiApiKey: geminiApiKey ?? '',
          locale,
        },
      );
      await gateway.sendText(chatId, reply);
      return;
    }

    case '/csv': {
      await onExportLast();
      return;
    }

    case '/memory': {
      if (!memoryStore) {
        await gateway.sendText(chatId, 'Memory is disabled.');
        return;
      }
      try {
        const memCtx = { ownerId };
        const [facts, prefs, episodes] = await Promise.all([
          memoryStore.listFacts(memCtx),
          memoryStore.listPreferences(memCtx),
          memoryStore.listEpisodes(memCtx),
        ]);
        if (facts.length === 0 && prefs.length === 0 && episodes.length === 0) {
          await gateway.sendText(chatId, 'I have nothing stored about you.');
          return;
        }
        const parts: string[] = [];
        if (facts.length > 0) {
          parts.push('*Stored Facts*\n' + facts.map(f => `• ${f.key}: ${JSON.stringify(f.value)}`).join('\n'));
        }
        if (prefs.length > 0) {
          parts.push('*Preferences*\n' + prefs.map(p => `• ${p.scope}: ${JSON.stringify(p.value)}`).join('\n'));
        }
        parts.push(`*History*\n• ${episodes.length} past question(s) saved`);
        await gateway.sendText(chatId, parts.join('\n\n'));
      } catch (err: any) {
        await gateway.sendText(chatId, 'Failed to read memory.');
      }
      return;
    }

    case '/forget': {
      if (!memoryStore) {
        await gateway.sendText(chatId, 'Memory is disabled.');
        return;
      }
      
      if (arg !== 'confirm') {
        await gateway.sendText(chatId, 'Are you sure you want me to forget everything? Reply */forget confirm* to proceed.');
        return;
      }
      
      try {
        await memoryStore.deleteAllForOwner({ ownerId });
        if (catalogLog) await catalogLog.deleteOwner(ownerId);
        await gateway.sendText(chatId, 'I have forgotten all stored facts, preferences and history.');
      } catch (err: any) {
        await gateway.sendText(chatId, 'Failed to clear memory.');
      }
      return;
    }

    case '/reset': {
      state.turns = [];
      state.lastQuery = null;
      await gateway.sendText(chatId, 'Conversation context reset.');
      return;
    }

    case '/refresh': {
      if (isRefreshing) {
        await gateway.sendText(chatId, 'A refresh is already running.');
        return;
      }

      isRefreshing = true;
      const forceRefresh = arg === 'all';
      try {
        await gateway.sendText(
          chatId,
          'Refreshing schema, this can take a few minutes...'
        );

        const summary = await client.enrich({ forceRefresh });
        const summaryText = summary
          ? `Schema refresh complete: ${summary.enriched} enriched, ${summary.skipped} skipped, ${summary.failed.length} failed.`
          : 'Schema refresh complete.';
        await gateway.sendText(chatId, summaryText);
      } catch (err: any) {
        await gateway.sendText(
          chatId,
          'Schema refresh failed: ' + (err instanceof Error ? err.message : String(err))
        );
      } finally {
        isRefreshing = false;
      }
      return;
    }

    default: {
      await gateway.sendText(chatId, 'Unknown command. Send /help.');
      return;
    }
  }
}
