import type { OpenRouterServiceTier } from './shared/types/translator.ts';

const OPENROUTER_CHAT_COMPLETIONS_URL =
  'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_MAX_TOKENS = 1024;
const MAX_SSE_LINE_BUFFER_BYTES = 256 * 1024;
const MAX_ERROR_BODY_CHARS = 4096;

export interface OpenRouterTextStreamParams {
  model: string;
  systemInstruction: string;
  userPrompt: string;
  maxTokens?: number;
  serviceTier?: OpenRouterServiceTier;
  temperature?: number;
  signal?: AbortSignal;
  apiKey?: string;
  /** Test-only endpoint override for local mock HTTP SSE servers. */
  endpointUrl?: string;
  /** Test-only fetch override. */
  fetchImpl?: typeof fetch;
}

interface OpenRouterErrorPayload {
  error?:
    | {
        code?: unknown;
        message?: unknown;
        type?: unknown;
      }
    | string;
  message?: unknown;
}

interface OpenRouterSsePayload extends OpenRouterErrorPayload {
  choices?: Array<{
    delta?: {
      content?: unknown;
    };
    message?: {
      content?: unknown;
    };
    finish_reason?: unknown;
  }>;
}

/**
 * Returns true when an OpenRouter API key is configured (non-empty trimmed
 * string and not the placeholder `"unused"`). When called with no arguments,
 * reads `process.env.OPENROUTER_API_KEY`.
 */
export function isOpenRouterConfigured(
  ...args: [apiKey?: string | null]
): boolean {
  const raw = args.length === 0 ? process.env.OPENROUTER_API_KEY : args[0];
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'unused';
}

function resolveOpenRouterApiKey(overrideKey?: string): string {
  const raw =
    overrideKey !== undefined ? overrideKey : process.env.OPENROUTER_API_KEY;
  if (!isOpenRouterConfigured(raw)) {
    throw new Error(
      'OPENROUTER_API_KEY is not configured. Please check your Secrets settings.'
    );
  }
  return raw!.trim();
}

function formatOpenRouterError(
  status: number | string,
  message: string,
  code?: unknown
): Error {
  const cleanMessage = message.trim() || 'Request failed';
  const statusLabel = String(status).trim() || 'stream';
  const cleanCode =
    typeof code === 'string' && code.trim() && code.trim() !== statusLabel
      ? code.trim()
      : typeof code === 'number' && String(code) !== statusLabel
      ? String(code)
      : '';
  const label = cleanCode ? `${statusLabel} ${cleanCode}` : statusLabel;
  return new Error(`OpenRouter API (${label}): ${cleanMessage}`);
}

function parseOpenRouterErrorBody(
  status: number,
  rawBody: string,
  statusText: string
): Error {
  const trimmed = rawBody.trim().slice(0, MAX_ERROR_BODY_CHARS);
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as OpenRouterErrorPayload;
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return formatOpenRouterError(status, parsed.error);
      }
      if (parsed.error && typeof parsed.error === 'object') {
        const errMessage =
          typeof parsed.error.message === 'string'
            ? parsed.error.message
            : typeof parsed.message === 'string'
            ? parsed.message
            : trimmed;
        const errCode = parsed.error.code ?? parsed.error.type;
        return formatOpenRouterError(status, errMessage, errCode);
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return formatOpenRouterError(status, parsed.message);
      }
    } catch {
      return formatOpenRouterError(status, trimmed);
    }
  }
  return formatOpenRouterError(status, statusText || 'Request failed');
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (typeof part === 'string') {
      out += part;
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const record = part as { type?: unknown; text?: unknown };
    if (
      typeof record.text === 'string' &&
      (record.type === undefined ||
        record.type === 'text' ||
        record.type === 'output_text')
    ) {
      out += record.text;
    }
  }
  return out;
}

function toStatusCode(value: unknown): number | string {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return 'stream';
}

function throwSsePayloadError(payload: OpenRouterErrorPayload): never {
  const err = payload.error;
  if (typeof err === 'string') {
    throw formatOpenRouterError('stream', err, 'error');
  }
  if (err && typeof err === 'object') {
    const code = err.code ?? err.type;
    const message =
      typeof err.message === 'string'
        ? err.message
        : typeof payload.message === 'string'
        ? payload.message
        : 'Upstream SSE stream error';
    const status = toStatusCode(code);
    throw formatOpenRouterError(
      status,
      message,
      status === 'stream' ? code : undefined
    );
  }
  if (typeof payload.message === 'string' && payload.message.trim()) {
    throw formatOpenRouterError('stream', payload.message, 'error');
  }
  throw formatOpenRouterError('stream', 'Upstream SSE stream error', 'error');
}

function parseSseEventPayload(
  eventName: string,
  dataText: string
): { kind: 'text'; text: string } | { kind: 'stop' } | { kind: 'ignore' } {
  const trimmed = dataText.trim();
  if (!trimmed) {
    return { kind: 'ignore' };
  }
  if (trimmed === '[DONE]') {
    return { kind: 'stop' };
  }

  let parsed: OpenRouterSsePayload;
  try {
    parsed = JSON.parse(trimmed) as OpenRouterSsePayload;
  } catch {
    if (eventName === 'error') {
      throw formatOpenRouterError('stream', trimmed.slice(0, 300), 'error');
    }
    return { kind: 'ignore' };
  }

  if (eventName === 'error' || (parsed.error !== undefined && parsed.error !== null)) {
    throwSsePayloadError(parsed);
  }

  if (Array.isArray(parsed.choices)) {
    let out = '';
    for (const choice of parsed.choices) {
      const deltaText = extractContentText(choice?.delta?.content);
      if (deltaText) out += deltaText;
    }
    if (out) {
      return { kind: 'text', text: out };
    }
  }

  return { kind: 'ignore' };
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(
    typeof reason === 'string' && reason
      ? reason
      : 'OpenRouter stream was aborted.'
  );
  err.name = 'AbortError';
  return err;
}

async function* iterateOpenRouterSseTextDeltas(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let currentEvent = '';
  let dataLines: string[] = [];
  let dataBytes = 0;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = '';
      return { kind: 'ignore' as const };
    }
    const eventName = currentEvent;
    const dataText = dataLines.join('\n');
    currentEvent = '';
    dataLines = [];
    dataBytes = 0;
    return parseSseEventPayload(eventName, dataText);
  };

  const handleLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      return flushEvent();
    }
    if (line.startsWith(':')) {
      return { kind: 'ignore' as const };
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      currentEvent = value.trim();
    } else if (field === 'data') {
      dataBytes += Buffer.byteLength(value, 'utf8') + 1;
      if (dataBytes > MAX_SSE_LINE_BUFFER_BYTES) {
        throw formatOpenRouterError(
          'stream',
          'SSE event payload exceeded maximum buffer size.',
          'buffer_overflow'
        );
      }
      dataLines.push(value);
    }
    return { kind: 'ignore' as const };
  };

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (done) break;
      if (value && value.byteLength > 0) {
        lineBuffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_SSE_LINE_BUFFER_BYTES) {
          throw formatOpenRouterError(
            'stream',
            'SSE line buffer exceeded maximum size.',
            'buffer_overflow'
          );
        }
        let newlineIdx = lineBuffer.indexOf('\n');
        while (newlineIdx !== -1) {
          const rawLine = lineBuffer.slice(0, newlineIdx);
          lineBuffer = lineBuffer.slice(newlineIdx + 1);
          const outcome = handleLine(rawLine);
          if (outcome.kind === 'stop') {
            return;
          }
          if (outcome.kind === 'text') {
            yield outcome.text;
          }
          newlineIdx = lineBuffer.indexOf('\n');
        }
      }
    }

    const trailingDecoded = decoder.decode();
    if (trailingDecoded) {
      lineBuffer += trailingDecoded;
      if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_SSE_LINE_BUFFER_BYTES) {
        throw formatOpenRouterError(
          'stream',
          'SSE line buffer exceeded maximum size.',
          'buffer_overflow'
        );
      }
    }

    if (lineBuffer.length > 0) {
      const remainingLines = lineBuffer.split('\n');
      lineBuffer = '';
      for (const rawLine of remainingLines) {
        const outcome = handleLine(rawLine);
        if (outcome.kind === 'stop') {
          return;
        }
        if (outcome.kind === 'text') {
          yield outcome.text;
        }
      }
    }

    const finalOutcome = flushEvent();
    if (finalOutcome.kind === 'text') {
      yield finalOutcome.text;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel race on already-closed or aborted stream
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release race
    }
  }
}

/**
 * Opens an OpenRouter Chat Completions SSE text stream using direct Node 24
 * `fetch` against `https://openrouter.ai/api/v1/chat/completions`.
 * Supports top-level `service_tier` selection (e.g. `priority`/fast tier for
 * `openai/gpt-6-luna`), explicit `temperature`, and bounded error handling.
 */
export async function openOpenRouterTextStream(
  params: OpenRouterTextStreamParams
): Promise<AsyncIterable<string>> {
  const apiKey = resolveOpenRouterApiKey(params.apiKey);
  const maxTokens =
    typeof params.maxTokens === 'number' &&
    Number.isFinite(params.maxTokens) &&
    params.maxTokens > 0
      ? Math.floor(params.maxTokens)
      : DEFAULT_MAX_TOKENS;

  const body: Record<string, unknown> = {
    model: params.model,
    max_tokens: maxTokens,
    stream: true,
    messages: [
      { role: 'system', content: params.systemInstruction },
      { role: 'user', content: params.userPrompt },
    ],
  };
  if (params.serviceTier) {
    body.service_tier = params.serviceTier;
  }
  if (
    typeof params.temperature === 'number' &&
    Number.isFinite(params.temperature)
  ) {
    body.temperature = Math.max(0, Math.min(2, params.temperature));
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const response = await fetchFn(
    params.endpointUrl ?? OPENROUTER_CHAT_COMPLETIONS_URL,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Title': 'Khuu',
      },
      body: JSON.stringify(body),
      signal: params.signal,
    }
  );

  if (!response.ok) {
    let rawBody = '';
    try {
      rawBody = await response.text();
    } catch {
      // Ignore body read error
    }
    throw parseOpenRouterErrorBody(
      response.status,
      rawBody,
      response.statusText
    );
  }

  if (!response.body) {
    throw formatOpenRouterError(
      response.status,
      'OpenRouter API returned an empty response body.',
      'empty_body'
    );
  }

  return iterateOpenRouterSseTextDeltas(response.body, params.signal);
}
