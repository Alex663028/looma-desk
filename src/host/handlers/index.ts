// The complete channel table.
//
// Import order here is the only ordering that matters, and it does not: each domain
// table owns a disjoint set of channels, and `mergeHandlers` refuses a duplicate so a
// copy-paste mistake fails at startup rather than silently shadowing an arm.
import { appHandlers } from './app.ts';
import { agentsHandlers } from './agents.ts';
import { conversationHandlers } from './conversation.ts';
import { knowledgeHandlers } from './knowledge.ts';
import { modelHandlers } from './models.ts';
import { remoteHandlers } from './remote.ts';
import { worktreesHandlers } from './worktrees.ts';
import { tasksHandlers } from './tasks.ts';
import { triggersHandlers } from './triggers.ts';
import { pluginsHandlers } from './plugins.ts';
import { mcpHandlers } from './mcp.ts';
import { updateHandlers } from './update.ts';
import { desktopHandlers } from './desktop.ts';
import { mergeHandlers, type AnyChannelHandler } from './registry.ts';

let table: Map<string, AnyChannelHandler> | null = null;

/**
 * The handler for every channel, built once.
 *
 * Lazy so importing this module has no side effect, and cached so a dispatch costs a
 * Map lookup rather than rebuilding seven objects per request.
 */
export function channelHandlers(): Map<string, AnyChannelHandler> {
  if (table) return table;
  table = mergeHandlers(
    appHandlers,
    conversationHandlers,
    knowledgeHandlers,
    remoteHandlers,
    modelHandlers,
    agentsHandlers,
    worktreesHandlers,
    tasksHandlers,
    triggersHandlers,
    pluginsHandlers,
    mcpHandlers,
    updateHandlers,
    desktopHandlers,
  );
  return table;
}

export { mergeHandlers, unhandledChannels } from './registry.ts';
export type { AnyChannelHandler, ChannelHandler, HandlerTable } from './registry.ts';
