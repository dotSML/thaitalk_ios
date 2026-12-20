import type { AnthropicThinkingMode } from './shared/types/translator.ts';

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_API_VERSION = '2026-10-21';
const DEFAULT_MAX_TOKENS = 1024;
const MAX_SSE_LINE_BUFFER_BYTES = 256 * 1024;
const MAX_ERROR_BODY_CHARS = 4096;

export interface OpenAnthropicTextStreamParams {
  model: string;
  systemInstruction: string;
  userPrompt: string;
  maxTokens?: number;
  thinkingMode?: AnthropicThinkingMode;
  signal?: AbortSignal;
  apiKey?: string;
  /** Test-only endpoint override for local mock HTTP SSE servers. */
  endpointUrl?: string;
  /** Test-only fetch override. */
  fetchImpl?: typeof fetch;
}

interface AnthropicErrorPayload {
  type?: unknown;
  error?: {
    type?: unknown;
    message?: unknown;
  };
  message?: unknown;
}

interface AnthropicSsePayload {
  type?: unknown;
  delta?: {
    type?: unknown;
    text?: unknown;
  };
  error?: {
    type?: unknown;
    message?: unknown;
  };
}

/**
 * Returns true when an Anthropic API key is configured (non-empty trimmed string
 * and not the placeholder `"unused"`). When called with no arguments, reads
 * `process.env.ANTHROPIC_API_KEY`.
 */
export function isAnthropicConfigured(
  ...args: [apiKey?: string | null]
): boolean {
  const raw = args.length === 0 ? process.env.ANTHROPIC_API_KEY : args[0];
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'unused';
}

function resolveAnthropicApiKey(overrideKey?: string): string {
  const raw =
    overrideKey !== undefined ? overrideKey : process.env.ANTHROPIC_API_KEY;
  if (!isAnthropicConfigured(raw)) {
    throw new Error(
      'ANTHROPIC_API_KEY is not configured. Please check your Secrets settings.'
    );
  }
  return raw!.trim();
}

function mapSseErrorTypeToStatus(errorType: string): string {
  switch (errorType) {
    case 'invalid_request_error':
      return '400';
    case 'authentication_error':
      return '401';
    case 'permission_error':
      return '403';
    case 'not_found_error':
      return '404';
    case 'request_too_large':
      return '413';
    case 'rate_limit_error':
      return '429';
    case 'api_error':
      return '500';
    case 'overloaded_error':
      return '529';
    default:
      return 'stream';
  }
}

function formatAnthropicError(
  status: number | string,
  errorType: string,
  message: string
): Error {
  const cleanType = errorType.trim();
  const cleanMessage = message.trim() || 'Request failed';
  const label = cleanType ? `${status} ${cleanType}` : `${status}`;
  return new Error(`Anthropic API (${label}): ${cleanMessage}`);
}

function parseAnthropicErrorBody(
  status: number,
  rawBody: string,
  statusText: string
): Error {
  const trimmed = rawBody.trim().slice(0, MAX_ERROR_BODY_CHARS);
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as AnthropicErrorPayload;
      const errType =
        typeof parsed.error?.type === 'string' ? parsed.error.type : '';
      const errMsg =
        typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
          ? parsed.message
          : trimmed;
      return formatAnthropicError(status, errType, errMsg);
    } catch {
      return formatAnthropicError(status, '', trimmed);
    }
  }
  return formatAnthropicError(status, '', statusText || 'Request failed');
}

function parseSseEventPayload(
  eventName: string,
  dataText: string
): { kind: 'text'; text: string } | { kind: 'stop' } | { kind: 'ignore' } {
  const trimmed = dataText.trim();
  if (!trimmed || trimmed === '[DONE]') {
    return { kind: 'ignore' };
  }

  let parsed: AnthropicSsePayload;
  try {
    parsed = JSON.parse(trimmed) as AnthropicSsePayload;
  } catch {
    if (eventName === 'error') {
      throw formatAnthropicError('stream', 'error', trimmed.slice(0, 300));
    }
    return { kind: 'ignore' };
  }

  const payloadType = typeof parsed.type === 'string' ? parsed.type : '';
  if (eventName === 'error' || payloadType === 'error') {
    const errType =
      typeof parsed.error?.type === 'string' ? parsed.error.type : 'error';
    const errMsg =
      typeof parsed.error?.message === 'string'
        ? parsed.error.message
        : 'Upstream SSE stream error';
    throw formatAnthropicError(
      mapSseErrorTypeToStatus(errType),
      errType,
      errMsg
    );
  }

  if (payloadType === 'message_stop') {
    return { kind: 'stop' };
  }

  if (
    payloadType === 'content_block_delta' &&
    parsed.delta?.type === 'text_delta' &&
    typeof parsed.delta.text === 'string' &&
    parsed.delta.text.length > 0
  ) {
    return { kind: 'text', text: parsed.delta.text };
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
      : 'Anthropic stream was aborted.'
  );
  err.name = 'AbortError';
  return err;
}

async function* iterateAnthropicSseTextDeltas(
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
        throw formatAnthropicError(
          'stream',
          'buffer_overflow',
          'SSE event payload exceeded maximum buffer size.'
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
          throw formatAnthropicError(
            'stream',
            'buffer_overflow',
            'SSE line buffer exceeded maximum size.'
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
        throw formatAnthropicError(
          'stream',
          'buffer_overflow',
          'SSE line buffer exceeded maximum size.'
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
 * Opens an Anthropic Messages SSE text stream using direct Node 24 `fetch`
 * against the `2026-10-21` API contract (Bearer auth, explicit thinking mode,
 * zero `temperature`/`top_p`/`top_k`/`budget_tokens` parameters).
 */
export async function openAnthropicTextStream(
  params: OpenAnthropicTextStreamParams
): Promise<AsyncIterable<string>> {
  const apiKey = resolveAnthropicApiKey(params.apiKey);
  const maxTokens =
    typeof params.maxTokens === 'number' &&
    Number.isFinite(params.maxTokens) &&
    params.maxTokens > 0
      ? Math.floor(params.maxTokens)
      : DEFAULT_MAX_TOKENS;

  const thinkingPayload =
    params.thinkingMode === 'adaptive_low'
      ? { output_config: { effort: 'low' } }
      : { thinking: { type: 'disabled' } };

  const body = {
    model: params.model,
    max_tokens: maxTokens,
    stream: true,
    system: params.systemInstruction,
    messages: [{ role: 'user', content: params.userPrompt }],
    ...thinkingPayload,
  };

  const fetchFn = params.fetchImpl ?? fetch;
  const response = await fetchFn(
    params.endpointUrl ?? ANTHROPIC_MESSAGES_URL,
    {
      method: 'POST',
      headers: {
        'anthropic-version': ANTHROPIC_API_VERSION,
        Authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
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
    throw parseAnthropicErrorBody(
      response.status,
      rawBody,
      response.statusText
    );
  }

  if (!response.body) {
    throw formatAnthropicError(
      response.status,
      'empty_body',
      'Anthropic API returned an empty response body.'
    );
  }

  return iterateAnthropicSseTextDeltas(response.body, params.signal);
}
