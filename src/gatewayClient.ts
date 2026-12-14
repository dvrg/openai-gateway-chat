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

const DEFAULT_FETCH_MODELS_TIMEOUT_MS = 15_000;

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  lowerKeyMap: Map<string, string>,
  rawKey: string,
  value: string
): void {
  const trimmedKey = rawKey.trim();
  if (!trimmedKey) {
    return;
  }
  const lower = trimmedKey.toLowerCase();
  const existingKey = lowerKeyMap.get(lower);
  if (existingKey && existingKey !== trimmedKey) {
    delete headers[existingKey];
  }
  headers[trimmedKey] = value;
  lowerKeyMap.set(lower, trimmedKey);
}

export function buildHeaders(
  apiKey: string,
  extraHeaders?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {};
  const lowerKeyMap = new Map<string, string>();

  setHeaderCaseInsensitive(headers, lowerKeyMap, 'Content-Type', 'application/json');

  const trimmedKey = apiKey.trim();
  if (trimmedKey) {
    setHeaderCaseInsensitive(headers, lowerKeyMap, 'Authorization', `Bearer ${trimmedKey}`);
  }

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (typeof value === 'string') {
        setHeaderCaseInsensitive(headers, lowerKeyMap, key, value);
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
  timeoutMs?: number;
}

export async function fetchModels(
  options: FetchModelsOptions
): Promise<{ models: GatewayModel[]; resolvedUrl: string }> {
  const headers = buildHeaders(options.apiKey, options.extraHeaders);
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_MODELS_TIMEOUT_MS;
  let signal = options.signal;
  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  }

  const { response, resolvedUrl } = await fetchWithPrefixFallback(
    options.baseUrl,
    'models',
    {
      method: 'GET',
      headers,
      signal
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

interface InternalToolCallDelta extends ToolCallDelta {
  explicitIndex: boolean;
}

interface ParsedSseInternalResult {
  contentDeltas: string[];
  reasoningDeltas: string[];
  toolCallDeltas: InternalToolCallDelta[];
  errors: string[];
  sawDataFrame: boolean;
  remainingBuffer: string;
  done: boolean;
}

export interface ParsedSseResult {
  contentDeltas: string[];
  reasoningDeltas: string[];
  toolCallDeltas: ToolCallDelta[];
  errors: string[];
  remainingBuffer: string;
  done: boolean;
}

function extractErrorMessage(errorValue: unknown): string | null {
  if (errorValue === undefined || errorValue === null || errorValue === false) {
    return null;
  }
  if (typeof errorValue === 'string') {
    const trimmed = errorValue.trim();
    return trimmed || null;
  }
  if (typeof errorValue === 'object') {
    const errObj = errorValue as Record<string, unknown>;
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
      return errObj.message.trim();
    }
    try {
      return JSON.stringify(errorValue);
    } catch {
      return String(errorValue);
    }
  }
  return String(errorValue);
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

function extractToolCallDeltas(rawToolCalls: unknown): InternalToolCallDelta[] {
  if (!Array.isArray(rawToolCalls)) {
    return [];
  }

  const deltas: InternalToolCallDelta[] = [];
  for (let fallbackIndex = 0; fallbackIndex < rawToolCalls.length; fallbackIndex += 1) {
    const raw = rawToolCalls[fallbackIndex];
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const item = raw as Record<string, unknown>;
    const explicitIndex =
      typeof item.index === 'number' && Number.isInteger(item.index) && item.index >= 0;
    const index = explicitIndex ? (item.index as number) : fallbackIndex;
    const id = typeof item.id === 'string' && item.id ? item.id : undefined;
    const fn =
      item.function && typeof item.function === 'object'
        ? (item.function as Record<string, unknown>)
        : null;
    const name = fn && typeof fn.name === 'string' ? fn.name : undefined;
    const args = fn && typeof fn.arguments === 'string' ? fn.arguments : undefined;

    deltas.push({ index, explicitIndex, id, name, arguments: args });
  }
  return deltas;
}

function parseSseLinesInternal(chunkText: string, buffer: string): ParsedSseInternalResult {
  const combined = buffer + chunkText;
  const lines = combined.split(/\r?\n/);
  const remainingBuffer = lines.pop() ?? '';

  const contentDeltas: string[] = [];
  const reasoningDeltas: string[] = [];
  const toolCallDeltas: InternalToolCallDelta[] = [];
  const errors: string[] = [];
  let sawDataFrame = false;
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
    sawDataFrame = true;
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
    const errorMsg = extractErrorMessage(obj.error);
    if (errorMsg) {
      errors.push(errorMsg);
      continue;
    }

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

  return {
    contentDeltas,
    reasoningDeltas,
    toolCallDeltas,
    errors,
    sawDataFrame,
    remainingBuffer,
    done
  };
}

export function parseSseLines(chunkText: string, buffer: string): ParsedSseResult {
  const internal = parseSseLinesInternal(chunkText, buffer);
  const idToFallback = new Map<string, number>();
  let nextFallback = 0;

  const toolCallDeltas: ToolCallDelta[] = internal.toolCallDeltas.map((delta) => {
    let resolvedIndex = delta.index;
    if (delta.explicitIndex) {
      if (delta.id) {
        idToFallback.set(delta.id, delta.index);
      }
      nextFallback = Math.max(nextFallback, delta.index + 1);
    } else if (delta.id) {
      const mapped = idToFallback.get(delta.id);
      if (mapped !== undefined) {
        resolvedIndex = mapped;
      } else {
        resolvedIndex = nextFallback;
        nextFallback += 1;
        idToFallback.set(delta.id, resolvedIndex);
      }
    } else {
      resolvedIndex = Math.max(nextFallback - 1, delta.index);
    }
    return {
      index: resolvedIndex,
      id: delta.id,
      name: delta.name,
      arguments: delta.arguments
    };
  });

  return {
    contentDeltas: internal.contentDeltas,
    reasoningDeltas: internal.reasoningDeltas,
    toolCallDeltas,
    errors: internal.errors,
    remainingBuffer: internal.remainingBuffer,
    done: internal.done
  };
}

interface ToolCallAccumulator {
  calls: Map<number, ToolCall>;
  idToIndex: Map<string, number>;
  fallbackIds: Set<string>;
  nextIndex: number;
  lastIndex: number | undefined;
}

function createToolCallAccumulator(): ToolCallAccumulator {
  return {
    calls: new Map<number, ToolCall>(),
    idToIndex: new Map<string, number>(),
    fallbackIds: new Set<string>(),
    nextIndex: 0,
    lastIndex: undefined
  };
}

function resolveToolCallIndex(
  acc: ToolCallAccumulator,
  delta: InternalToolCallDelta
): number {
  if (delta.explicitIndex) {
    if (delta.id) {
      acc.idToIndex.set(delta.id, delta.index);
    }
    acc.nextIndex = Math.max(acc.nextIndex, delta.index + 1);
    acc.lastIndex = delta.index;
    return delta.index;
  }

  if (delta.id) {
    const existingIndex = acc.idToIndex.get(delta.id);
    if (existingIndex !== undefined) {
      acc.lastIndex = existingIndex;
      return existingIndex;
    }
    const assigned = acc.nextIndex;
    acc.nextIndex += 1;
    acc.idToIndex.set(delta.id, assigned);
    acc.lastIndex = assigned;
    return assigned;
  }

  if (acc.lastIndex !== undefined && delta.index === 0) {
    return acc.lastIndex;
  }

  const fallback = Math.max(acc.nextIndex, delta.index);
  acc.nextIndex = fallback + 1;
  acc.lastIndex = fallback;
  return fallback;
}

let fallbackToolCallSeq = 0;

function nextFallbackToolCallId(slot: number): string {
  fallbackToolCallSeq += 1;
  return `call_${slot}_${Date.now()}_${fallbackToolCallSeq}`;
}

function mergeToolCallDeltas(
  acc: ToolCallAccumulator,
  deltas: InternalToolCallDelta[]
): void {
  for (const delta of deltas) {
    const targetIndex = resolveToolCallIndex(acc, delta);
    let existing = acc.calls.get(targetIndex);
    if (!existing) {
      const fallbackId = delta.id ? undefined : nextFallbackToolCallId(targetIndex);
      existing = {
        id: delta.id || fallbackId!,
        type: 'function',
        function: {
          name: '',
          arguments: ''
        }
      };
      acc.calls.set(targetIndex, existing);
      if (fallbackId) {
        acc.fallbackIds.add(fallbackId);
      }
    } else if (delta.id) {
      if (
        acc.fallbackIds.has(existing.id) ||
        !existing.id.startsWith('call_') ||
        existing.id.startsWith(`call_${targetIndex}_`)
      ) {
        acc.fallbackIds.delete(existing.id);
        existing.id = delta.id;
      }
    }

    if (delta.name) {
      if (!existing.function.name) {
        existing.function.name = delta.name;
      } else if (
        existing.function.arguments.length > 0 &&
        delta.name === existing.function.name
      ) {
        // Repeated full name on an argument continuation chunk: ignore.
      } else {
        existing.function.name += delta.name;
      }
    }

    if (delta.arguments) {
      existing.function.arguments += delta.arguments;
    }
  }
}

function finalizeToolCalls(acc: ToolCallAccumulator): ToolCall[] {
  return [...acc.calls.entries()]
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
  const isJson =
    contentType.includes('application/json') ||
    /\bapplication\/[a-z0-9.+-]+\+json\b/.test(contentType);
  const isSse = contentType.includes('text/event-stream');

  if (contentType && !isJson && !isSse) {
    const excerpt = await readErrorExcerpt(response);
    throw new Error(
      `Gateway returned unexpected Content-Type "${contentType}" instead of SSE or JSON: ${excerpt}`
    );
  }

  const toolCallsAcc = createToolCallAccumulator();
  let fullContent = '';
  let fullReasoning = '';

  if (isJson) {
    const json = (await response.json()) as unknown;
    if (!json || typeof json !== 'object') {
      throw new Error('Gateway returned JSON without choices[0].message.content.');
    }
    const record = json as Record<string, unknown>;
    const errorMsg = extractErrorMessage(record.error);
    if (errorMsg) {
      throw new Error(errorMsg);
    }

    const choices = Array.isArray(record.choices) ? record.choices : [];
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
  let sawDataFrame = false;
  let rawTextSample = '';

  const emitParsed = (parsed: ParsedSseInternalResult): boolean => {
    if (parsed.sawDataFrame) {
      sawDataFrame = true;
    }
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
    if (parsed.errors.length > 0) {
      throw new Error(parsed.errors.join('; '));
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
      if (!contentType && rawTextSample.length < 500) {
        rawTextSample += chunkText.slice(0, 500 - rawTextSample.length);
      }
      const finished = emitParsed(parseSseLinesInternal(chunkText, buffer));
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
    if (!contentType && trailing && rawTextSample.length < 500) {
      rawTextSample += trailing.slice(0, 500 - rawTextSample.length);
    }
    if (trailing || buffer.trim()) {
      emitParsed(parseSseLinesInternal(`${trailing}\n`, buffer));
    }

    const toolCalls = finalizeToolCalls(toolCallsAcc);
    if (!contentType && !sawDataFrame && !fullContent && !fullReasoning && toolCalls.length === 0) {
      const compact = rawTextSample.trim().replace(/\s+/g, ' ');
      if (compact) {
        const excerpt = compact.length > 400 ? `${compact.slice(0, 400)}…` : compact;
        throw new Error(`Gateway returned non-SSE response without Content-Type: ${excerpt}`);
      }
    }

    return {
      content: fullContent,
      reasoning: fullReasoning,
      toolCalls
    };
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}
