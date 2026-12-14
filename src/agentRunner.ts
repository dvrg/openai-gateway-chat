import {
  streamChatCompletion,
  type StreamChatOptions,
  type StreamChatResult
} from './gatewayClient.js';
import type { ChatMessage, ToolCall, ToolDefinition } from './types.js';
import { isReadOnlyToolName } from './workspaceHelpers.js';

/**
 * Determine whether a tool call can safely execute concurrently with adjacent
 * read-only tool calls in the same assistant turn.
 */
export function classifyToolParallelSafety(toolCall: ToolCall): boolean {
  const name = toolCall.function.name;
  if (isReadOnlyToolName(name)) {
    return true;
  }

  if (name === 'run_subagent') {
    try {
      const raw = toolCall.function.arguments.trim();
      const parsed = raw ? (JSON.parse(raw) as unknown) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
      const mode = (parsed as Record<string, unknown>).mode;
      if (mode === undefined || mode === null || mode === 'read-only') {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  return false;
}

export interface ExecuteToolBatchOptions {
  maxConcurrency: number;
  signal: AbortSignal;
  isParallelSafe?: (tc: ToolCall) => boolean;
  executeToolCall: (tc: ToolCall, signal: AbortSignal) => Promise<ChatMessage>;
  onToolCompleted?: (tc: ToolCall, result: ChatMessage) => Promise<void> | void;
}

function clampConcurrency(value: number): number {
  if (!Number.isFinite(value) || value < 1) {
    return 1;
  }
  return Math.min(10, Math.floor(value));
}

async function runWithConcurrencyLimit(
  items: Array<{ index: number; toolCall: ToolCall }>,
  maxConcurrency: number,
  signal: AbortSignal,
  executeToolCall: (tc: ToolCall, signal: AbortSignal) => Promise<ChatMessage>,
  results: ChatMessage[],
  onToolCompleted?: (tc: ToolCall, result: ChatMessage) => Promise<void> | void
): Promise<void> {
  const limit = Math.min(clampConcurrency(maxConcurrency), items.length);
  let cursor = 0;

  const batchController = new AbortController();
  if (signal.aborted) {
    batchController.abort();
  }
  const onParentAbort = () => batchController.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });

  let hasError = false;
  let firstError: unknown;

  const worker = async (): Promise<void> => {
    while (true) {
      if (batchController.signal.aborted) {
        throw new Error('Generation stopped.');
      }
      const itemIndex = cursor;
      cursor += 1;
      if (itemIndex >= items.length) {
        return;
      }
      const entry = items[itemIndex];
      try {
        const result = await executeToolCall(
          entry.toolCall,
          batchController.signal
        );
        results[entry.index] = result;
        if (onToolCompleted) {
          await onToolCompleted(entry.toolCall, result);
        }
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
          batchController.abort();
        }
        throw error;
      }
    }
  };

  try {
    const workers = Array.from({ length: limit }, () => worker());
    const settled = await Promise.allSettled(workers);
    if (hasError) {
      throw firstError;
    }
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        throw outcome.reason;
      }
    }
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Execute a list of tool calls, grouping contiguous parallel-safe calls up to
 * maxConcurrency while running non-parallel calls sequentially in order.
 */
export async function executeToolBatch(
  toolCalls: ToolCall[],
  options: ExecuteToolBatchOptions
): Promise<ChatMessage[]> {
  if (toolCalls.length === 0) {
    return [];
  }

  const isParallelSafe = options.isParallelSafe ?? classifyToolParallelSafety;
  const results = new Array<ChatMessage>(toolCalls.length);

  let i = 0;
  while (i < toolCalls.length) {
    if (options.signal.aborted) {
      throw new Error('Generation stopped.');
    }

    const tc = toolCalls[i];
    if (!isParallelSafe(tc)) {
      const result = await options.executeToolCall(tc, options.signal);
      results[i] = result;
      if (options.onToolCompleted) {
        await options.onToolCompleted(tc, result);
      }
      i += 1;
      continue;
    }

    const parallelRun: Array<{ index: number; toolCall: ToolCall }> = [];
    while (i < toolCalls.length && isParallelSafe(toolCalls[i])) {
      parallelRun.push({ index: i, toolCall: toolCalls[i] });
      i += 1;
    }

    if (parallelRun.length === 1) {
      const single = parallelRun[0];
      const result = await options.executeToolCall(single.toolCall, options.signal);
      results[single.index] = result;
      if (options.onToolCompleted) {
        await options.onToolCompleted(single.toolCall, result);
      }
    } else {
      await runWithConcurrencyLimit(
        parallelRun,
        options.maxConcurrency,
        options.signal,
        options.executeToolCall,
        results,
        options.onToolCompleted
      );
    }
  }

  return results;
}

export type CompleteChatFn = (options: StreamChatOptions) => Promise<StreamChatResult>;

export interface AgentLoopOptions {
  messages: ChatMessage[];
  systemPrompt: string;
  tools?: ToolDefinition[];
  model: string;
  baseUrl: string;
  apiKey: string;
  temperature?: number;
  maxTokens?: number;
  extraHeaders?: Record<string, string>;
  maxSteps: number;
  maxConcurrency?: number;
  signal: AbortSignal;
  complete?: CompleteChatFn;
  isParallelSafe?: (tc: ToolCall) => boolean;
  executeToolCall: (tc: ToolCall, signal: AbortSignal) => Promise<ChatMessage>;
  onStep?: (step: number, maxSteps: number) => void;
  onReasoning?: (delta: string) => void;
  onDelta?: (delta: string) => void;
  onMessagesUpdated?: () => Promise<void> | void;
}

export interface AgentLoopResult {
  content: string;
  reasoning: string;
  stepsRun: number;
  limitReached: boolean;
}

/**
 * Run a multi-step tool-calling agent session against an OpenAI-compatible
 * completion backend, mutating `options.messages` only on complete turns.
 */
export async function runAgentSession(
  options: AgentLoopOptions
): Promise<AgentLoopResult> {
  const complete = options.complete ?? streamChatCompletion;
  const maxConcurrency = options.maxConcurrency ?? 3;
  const maxSteps = options.maxSteps;
  let step = 0;
  let accumulatedReasoning = '';
  let lastContent = '';

  while (maxSteps === 0 || step < maxSteps) {
    step += 1;
    if (options.signal.aborted) {
      throw new Error('Generation stopped.');
    }

    options.onStep?.(step, maxSteps);

    const requestMessages: ChatMessage[] = [];
    if (options.systemPrompt) {
      requestMessages.push({ role: 'system', content: options.systemPrompt });
    }
    requestMessages.push(...options.messages);

    const result = await complete({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      model: options.model,
      messages: requestMessages,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      extraHeaders: options.extraHeaders,
      tools: options.tools && options.tools.length > 0 ? options.tools : undefined,
      signal: options.signal,
      onReasoning: (delta) => {
        accumulatedReasoning += delta;
        options.onReasoning?.(delta);
      },
      onDelta: (delta) => {
        options.onDelta?.(delta);
      }
    });

    lastContent = result.content;

    if (!options.tools || options.tools.length === 0 || result.toolCalls.length === 0) {
      options.messages.push({
        role: 'assistant',
        content: result.content
      });
      await options.onMessagesUpdated?.();
      return {
        content: result.content,
        reasoning: accumulatedReasoning,
        stepsRun: step,
        limitReached: false
      };
    }

    const historyLenBeforeTurn = options.messages.length;
    try {
      const toolMessages = await executeToolBatch(result.toolCalls, {
        maxConcurrency,
        signal: options.signal,
        isParallelSafe: options.isParallelSafe,
        executeToolCall: options.executeToolCall
      });

      if (options.signal.aborted) {
        throw new Error('Generation stopped.');
      }

      options.messages.push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: result.toolCalls
      });
      options.messages.push(...toolMessages);
      await options.onMessagesUpdated?.();
    } catch (error) {
      options.messages.length = historyLenBeforeTurn;
      throw error;
    }
  }

  return {
    content: lastContent,
    reasoning: accumulatedReasoning,
    stepsRun: step,
    limitReached: true
  };
}
