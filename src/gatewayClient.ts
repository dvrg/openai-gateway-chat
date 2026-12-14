import type {
  ChatMessage,
  GatewayModel,
  ToolCall,
  ToolCallDelta,
  ToolDefinition
} from './types.js';

type PrefixStyle = 'v1' | 'raw';

const preferredPrefixCache = new Map<string, PrefixStyle>();

export function clearPrefixCache(): void {
  preferredPrefixCache.clear();
}

export function normalizeBaseUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, '');
  for (const suffix of ['/chat/completions', '/models']) {
    if (url.toLowerCase().endsWith(suffix)) {
      url = url.slice(0, -suffix.length).replace(/\/+$/, '');
      break;
    }
  }
  return url;
}

export function candidateUrls(
  baseUrl: string,
  path: 'models' | 'chat/completions'
): string[] {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) {
    throw new Error('Gateway Base URL is empty.');
  }

  if (/\/v1$/i.test(normalized)) {
    return [`${normalized}/${path}`];
  }

  return [`${normalized}/v1/${path}`, `${normalized}/${path}`];
}

function orderedCandidateUrls(
  baseUrl: string,
  path: 'models' | 'chat/completions'
): Array<{ url: string; style: PrefixStyle }> {
  const normalized = normalizeBaseUrl(baseUrl);
  const candidates = candidateUrls(normalized, path);

  if (candidates.length === 1) {
    return [{ url: candidates[0], style: 'v1' }];
  }

  const cached = preferredPrefixCache.get(normalized);
  if (cached === 'raw') {
    return [
      { url: candidates[1], style: 'raw' },
      { url: candidates[0], style: 'v1' }
    ];
  }

  return [
    { url: candidates[0], style: 'v1' },
    { url: candidates[1], style: 'raw' }
  ];
}

export function buildHeaders(
  apiKey: string,
  extraHeaders?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json'
  };

  const trimmedKey = apiKey.trim();
  if (trimmedKey) {
    headers['Authorization'] = `Bearer ${trimmedKey}`;
  }

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (key.trim() && typeof value === 'string') {
        headers[key.trim()] = value;
      }
    }
  }

  return headers;
}

async function readErrorExcerpt(response: Response): Promise<string> {
  try {
    const text = await response.text();
    const compact = text.trim().replace(/\s+/g, ' ');
    if (!compact) {
      return response.statusText || 'Unknown error';
    }
    return compact.length > 400 ? `${compact.slice(0, 400)}…` : compact;
  } catch {
    return response.statusText || 'Unknown error';
  }
}

async function fetchWithPrefixFallback(
  baseUrl: string,
  path: 'models' | 'chat/completions',
  init: RequestInit
): Promise<{ response: Response; resolvedUrl: string }> {
  const normalized = normalizeBaseUrl(baseUrl);
  const targets = orderedCandidateUrls(normalized, path);
  let lastError: Error | null = null;

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const isLast = i === targets.length - 1;
    const response = await fetch(target.url, init);

    if (response.ok) {
      preferredPrefixCache.set(normalized, target.style);
      return { response, resolvedUrl: target.url };
    }

    if ((response.status === 404 || response.status === 405) && !isLast) {
      await response.body?.cancel().catch(() => {});
      continue;
    }

    const excerpt = await readErrorExcerpt(response);
    lastError = new Error(
      `Gateway request to ${target.url} failed (HTTP ${response.status}): ${excerpt}`
    );
    break;
  }

  throw lastError ?? new Error('Gateway request failed.');
}

export interface FetchModelsOptions {
  baseUrl: string;
  apiKey: string;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
}

export async function fetchModels(
  options: FetchModelsOptions
): Promise<{ models: GatewayModel[]; resolvedUrl: string }> {
  const headers = buildHeaders(options.apiKey, options.extraHeaders);
  const { response, resolvedUrl } = await fetchWithPrefixFallback(
    options.baseUrl,
    'models',
    {
      method: 'GET',
      headers,
      signal: options.signal
    }
  );

  const payload = (await response.json()) as unknown;
  const rawList = extractModelEntries(payload);

  const seen = new Set<string>();
  const models: GatewayModel[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const ownedBy =
      typeof record.owned_by === 'string' && record.owned_by.trim()
        ? record.owned_by.trim()
        : undefined;
    models.push({ id, ownedBy });
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  return { models, resolvedUrl };
}

function extractModelEntries(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      return obj.data;
    }
    if (Array.isArray(obj.models)) {
      return obj.models;
    }
  }
  return [];
}

export interface ParsedToolCallDelta extends ToolCallDelta {
  hasExplicitIndex?: boolean;
  singleInChunk?: boolean;
}

export interface ParsedSseResult {
  contentDeltas: string[];
  reasoningDeltas: string[];
  toolCallDeltas: ParsedToolCallDelta[];
  remainingBuffer: string;
  done: boolean;
}

function extractTextFromChoicePart(part: unknown): string {
  if (typeof part === 'string') {
    return part;
  }
  if (Array.isArray(part)) {
    return part
      .map((entry) => {
        if (typeof entry === 'string') {
          return entry;
        }
        if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          if (typeof obj.text === 'string') {
            return obj.text;
          }
        }
        return '';
      })
      .join('');
  }
  return '';
}

function extractToolCallDeltas(rawToolCalls: unknown): ParsedToolCallDelta[] {
  if (!Array.isArray(rawToolCalls)) {
    return [];
  }

  const singleInChunk = rawToolCalls.length === 1;
  const deltas: ParsedToolCallDelta[] = [];
  for (let fallbackIndex = 0; fallbackIndex < rawToolCalls.length; fallbackIndex += 1) {
    const raw = rawToolCalls[fallbackIndex];
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const item = raw as Record<string, unknown>;
    const hasExplicitIndex =
      typeof item.index === 'number' && Number.isInteger(item.index) && item.index >= 0;
    const index = hasExplicitIndex ? (item.index as number) : fallbackIndex;
    const id = typeof item.id === 'string' && item.id ? item.id : undefined;
    const fn =
      item.function && typeof item.function === 'object'
        ? (item.function as Record<string, unknown>)
        : null;
    const name = fn && typeof fn.name === 'string' ? fn.name : undefined;
    const args = fn && typeof fn.arguments === 'string' ? fn.arguments : undefined;

    deltas.push({ index, hasExplicitIndex, singleInChunk, id, name, arguments: args });
  }
  return deltas;
}

export function parseSseLines(chunkText: string, buffer: string): ParsedSseResult {
  const combined = buffer + chunkText;
  const lines = combined.split(/\r?\n/);
  const remainingBuffer = lines.pop() ?? '';

  const contentDeltas: string[] = [];
  const reasoningDeltas: string[] = [];
  const toolCallDeltas: ParsedToolCallDelta[] = [];
  let done = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) {
      continue;
    }
    if (!line.startsWith('data:')) {
      continue;
    }

    const data = line.slice(5).trim();
    if (!data) {
      continue;
    }
    if (data === '[DONE]') {
      done = true;
      break;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== 'object') {
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    const choices = Array.isArray(obj.choices) ? obj.choices : [];
    const firstChoice = choices[0];
    if (!firstChoice || typeof firstChoice !== 'object') {
      continue;
    }

    const choice = firstChoice as Record<string, unknown>;
    const delta =
      choice.delta && typeof choice.delta === 'object'
        ? (choice.delta as Record<string, unknown>)
        : null;
    const message =
      choice.message && typeof choice.message === 'object'
        ? (choice.message as Record<string, unknown>)
        : null;

    if (delta) {
      const reasoning = extractTextFromChoicePart(
        delta.reasoning_content ?? delta.reasoning
      );
      if (reasoning) {
        reasoningDeltas.push(reasoning);
      }

      const content = extractTextFromChoicePart(delta.content);
      if (content) {
        contentDeltas.push(content);
      }

      const tcDeltas = extractToolCallDeltas(delta.tool_calls);
      if (tcDeltas.length > 0) {
        toolCallDeltas.push(...tcDeltas);
      }
    } else if (message) {
      const reasoning = extractTextFromChoicePart(
        message.reasoning_content ?? message.reasoning
      );
      if (reasoning) {
        reasoningDeltas.push(reasoning);
      }

      const content = extractTextFromChoicePart(message.content);
      if (content) {
        contentDeltas.push(content);
      }

      const tcDeltas = extractToolCallDeltas(message.tool_calls);
      if (tcDeltas.length > 0) {
        toolCallDeltas.push(...tcDeltas);
      }
    }
  }

  return { contentDeltas, reasoningDeltas, toolCallDeltas, remainingBuffer, done };
}

let fallbackToolCallSeq = 0;

function nextFallbackToolCallId(slot: number): string {
  fallbackToolCallSeq += 1;
  return `call_${slot}_${Date.now()}_${fallbackToolCallSeq}`;
}

interface ToolCallAccumulator {
  slots: Map<number, ToolCall>;
  idToSlot: Map<string, number>;
  fallbackIds: Set<string>;
  lastSlot: number | undefined;
}

function createToolCallAccumulator(): ToolCallAccumulator {
  return {
    slots: new Map<number, ToolCall>(),
    idToSlot: new Map<string, number>(),
    fallbackIds: new Set<string>(),
    lastSlot: undefined
  };
}

function allocateNextSlot(slots: Map<number, ToolCall>, preferred = 0): number {
  let slot = preferred;
  while (slots.has(slot)) {
    slot += 1;
  }
  return slot;
}

function mergeToolCallDeltas(
  accumulator: ToolCallAccumulator,
  deltas: ParsedToolCallDelta[]
): void {
  for (const delta of deltas) {
    let slot: number;
    if (delta.hasExplicitIndex) {
      slot = delta.index;
    } else if (delta.id) {
      const mapped = accumulator.idToSlot.get(delta.id);
      slot =
        mapped !== undefined
          ? mapped
          : allocateNextSlot(accumulator.slots, delta.index);
    } else if (
      delta.index === 0 &&
      delta.singleInChunk &&
      accumulator.lastSlot !== undefined
    ) {
      slot = accumulator.lastSlot;
    } else {
      slot = delta.index;
    }

    let existing = accumulator.slots.get(slot);
    if (!existing) {
      const fallbackId = delta.id ? undefined : nextFallbackToolCallId(slot);
      existing = {
        id: delta.id || fallbackId!,
        type: 'function',
        function: {
          name: '',
          arguments: ''
        }
      };
      accumulator.slots.set(slot, existing);
      if (fallbackId) {
        accumulator.fallbackIds.add(fallbackId);
      }
    } else if (delta.id) {
      if (
        accumulator.fallbackIds.has(existing.id) ||
        !existing.id.startsWith('call_') ||
        existing.id.startsWith(`call_${slot}_`)
      ) {
        accumulator.fallbackIds.delete(existing.id);
        existing.id = delta.id;
      }
    }

    if (delta.id) {
      accumulator.idToSlot.set(delta.id, slot);
    }
    accumulator.lastSlot = slot;

    if (delta.name) {
      if (!existing.function.name) {
        existing.function.name = delta.name;
      } else if (delta.name !== existing.function.name) {
        existing.function.name += delta.name;
      }
    }

    if (delta.arguments) {
      existing.function.arguments += delta.arguments;
    }
  }
}

function finalizeToolCalls(accumulator: ToolCallAccumulator): ToolCall[] {
  return [...accumulator.slots.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => call)
    .filter((call) => call.function.name.trim().length > 0);
}

export interface StreamChatOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  extraHeaders?: Record<string, string>;
  tools?: ToolDefinition[];
  toolChoice?: 'auto' | 'none';
  signal?: AbortSignal;
  onDelta: (text: string) => void;
  onReasoning?: (text: string) => void;
}

export interface StreamChatResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
}

export async function streamChatCompletion(
  options: StreamChatOptions
): Promise<StreamChatResult> {
  const model = options.model.trim();
  if (!model) {
    throw new Error('Select or enter a model ID before sending a message.');
  }

  const body: Record<string, unknown> = {
    model,
    messages: options.messages,
    stream: true
  };

  if (typeof options.temperature === 'number' && !Number.isNaN(options.temperature)) {
    body.temperature = options.temperature;
  }

  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
    body.max_tokens = Math.floor(options.maxTokens);
  }

  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
    body.tool_choice = options.toolChoice ?? 'auto';
  }

  const headers = buildHeaders(options.apiKey, options.extraHeaders);
  const { response } = await fetchWithPrefixFallback(
    options.baseUrl,
    'chat/completions',
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: options.signal
    }
  );

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const toolCallsAcc = createToolCallAccumulator();
  let fullContent = '';
  let fullReasoning = '';

  if (contentType.includes('application/json')) {
    const json = (await response.json()) as Record<string, unknown>;
    const choices = Array.isArray(json.choices) ? json.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const message =
      first?.message && typeof first.message === 'object'
        ? (first.message as Record<string, unknown>)
        : undefined;

    if (message) {
      const reasoning = extractTextFromChoicePart(
        message.reasoning_content ?? message.reasoning
      );
      if (reasoning) {
        fullReasoning = reasoning;
        options.onReasoning?.(reasoning);
      }
      const content = extractTextFromChoicePart(message.content);
      if (content) {
        fullContent = content;
        options.onDelta(content);
      }
      const deltas = extractToolCallDeltas(message.tool_calls);
      mergeToolCallDeltas(toolCallsAcc, deltas);
      const toolCalls = finalizeToolCalls(toolCallsAcc);
      if (!content && !reasoning && toolCalls.length === 0) {
        throw new Error('Gateway returned JSON without choices[0].message content or tool_calls.');
      }
      return { content: fullContent, reasoning: fullReasoning, toolCalls };
    }

    if (typeof first?.text === 'string' && first.text) {
      fullContent = first.text;
      options.onDelta(first.text);
      return { content: fullContent, reasoning: fullReasoning, toolCalls: [] };
    }

    throw new Error('Gateway returned JSON without choices[0].message.content.');
  }

  if (!response.body) {
    throw new Error('Gateway response had no readable body stream.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const emitParsed = (parsed: ParsedSseResult): boolean => {
    for (const r of parsed.reasoningDeltas) {
      fullReasoning += r;
      options.onReasoning?.(r);
    }
    for (const c of parsed.contentDeltas) {
      fullContent += c;
      options.onDelta(c);
    }
    if (parsed.toolCallDeltas.length > 0) {
      mergeToolCallDeltas(toolCallsAcc, parsed.toolCallDeltas);
    }
    buffer = parsed.remainingBuffer;
    return parsed.done;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      const chunkText = decoder.decode(value, { stream: true });
      const finished = emitParsed(parseSseLines(chunkText, buffer));
      if (finished) {
        await reader.cancel().catch(() => {});
        return {
          content: fullContent,
          reasoning: fullReasoning,
          toolCalls: finalizeToolCalls(toolCallsAcc)
        };
      }
    }

    const trailing = decoder.decode();
    if (trailing || buffer.trim()) {
      emitParsed(parseSseLines(`${trailing}\n`, buffer));
    }

    return {
      content: fullContent,
      reasoning: fullReasoning,
      toolCalls: finalizeToolCalls(toolCallsAcc)
    };
  } finally {
    reader.releaseLock();
  }
}
