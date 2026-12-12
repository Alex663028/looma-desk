import type { ChatMessage } from '../models/types.ts';
import { estimateTokens } from '../util.ts';
import type { AgentInvocation } from './agent-adapter.ts';

/** Rough per-message framing cost used by the pre-inference estimator. */
const MESSAGE_OVERHEAD_TOKENS = 4;

/**
 * The one place that turns an agent invocation into model messages.
 *
 * Preflight and every adapter use this same construction. Before this was shared,
 * the engine put context in the prompt and the model adapter appended it again,
 * while persona, skills and memories were missing from the budget estimate.
 */
export function buildAgentMessages(request: AgentInvocation, persona = ''): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const systemParts: string[] = [];
  if (persona) systemParts.push(persona);
  if (request.skills.length > 0) {
    systemParts.push(`Skills available to you:\n${request.skills.join('\n---\n')}`);
  }
  if (request.memories.length > 0) {
    systemParts.push(`Things you remember that may be relevant:\n${request.memories.map((m) => `- ${m}`).join('\n')}`);
  }
  if (systemParts.length > 0) messages.push({ role: 'system', content: systemParts.join('\n\n') });
  const context = request.context;
  messages.push({
    role: 'user',
    // When the transcript already opens with this instruction, repeating it above the
    // transcript sends the same sentence twice and charges for both copies.
    content: request.promptInContext && context
      ? context
      : context
        ? `${request.prompt}\n\nConversation so far:\n${context}`
        : request.prompt,
  });
  return messages;
}

/** Estimates the exact messages sent to the model, including system content once. */
export function estimateAgentInputTokens(request: AgentInvocation, persona = ''): number {
  return buildAgentMessages(request, persona).reduce(
    (total, message) => total + MESSAGE_OVERHEAD_TOKENS + estimateTokens(message.content),
    0,
  );
}
