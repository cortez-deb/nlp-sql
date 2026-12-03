/**
 * tools/index.ts
 *
 * Unified tool dispatcher for the bot.
 *
 * Tools are invoked when the user sends a message in the form:
 *   /kb <query>           → search knowledgebase
 *   /memories <query>     → search memories
 *
 * Or when the LLM intent classifier returns 'tool_call' with a parsed tool
 * name + argument.
 */

import type { Pool } from 'pg';
import type { MemoryStore, MemoryContext } from '../memory';
import {
  searchKnowledgeBase,
  formatKbReply,
} from './knowledgeBase';
import {
  searchMemories,
  formatMemoryReply,
} from './searchMemories';

export { searchKnowledgeBase, formatKbReply, resolveCompanyId, resolveAllowedSender } from './knowledgeBase';
export { searchMemories, formatMemoryReply } from './searchMemories';

export type ToolName = 'search_knowledgebase' | 'search_memories';

export interface ToolCall {
  tool: ToolName;
  query: string;
}

export interface ToolContext {
  chatId: string;
  ownerId: string;
  memoryStore: MemoryStore;
  controlPool: Pool;
  geminiApiKey: string;
  locale?: string;
}

/**
 * Parses a slash command into a ToolCall, or returns null if not a tool command.
 *
 * Supported:
 *   /kb <query>
 *   /knowledgebase <query>
 *   /search <query>
 *   /memories <query>
 *   /memory search <query>
 */
export function parseToolCommand(text: string): ToolCall | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;

  const kbMatch = trimmed.match(/^\/(?:kb|knowledgebase|search)\s+(.+)/i);
  if (kbMatch) {
    return { tool: 'search_knowledgebase', query: kbMatch[1].trim() };
  }

  const memMatch = trimmed.match(/^\/(?:memories|memory\s+search)\s+(.+)/i);
  if (memMatch) {
    return { tool: 'search_memories', query: memMatch[1].trim() };
  }

  return null;
}

/**
 * Executes a tool call and returns the formatted reply string.
 */
export async function runTool(call: ToolCall, ctx: ToolContext): Promise<string> {
  switch (call.tool) {
    case 'search_knowledgebase': {
      const result = await searchKnowledgeBase(
        ctx.controlPool,
        ctx.chatId,
        call.query,
        ctx.geminiApiKey,
      );
      return formatKbReply(result, call.query);
    }

    case 'search_memories': {
      const memCtx: MemoryContext = { ownerId: ctx.ownerId };
      const result = await searchMemories(ctx.memoryStore, memCtx, call.query);
      return formatMemoryReply(result, ctx.locale);
    }

    default: {
      const _exhaustive: never = call.tool;
      return `Unknown tool: ${_exhaustive}`;
    }
  }
}
