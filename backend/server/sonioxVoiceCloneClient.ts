import { resampleFloat32 } from './shared/utils/audioCodec.ts';

export const SONIOX_VOICE_API_BASE_URL = 'https://api.soniox.com';
export const SONIOX_VOICE_EU_API_BASE_URL = 'https://api.eu.soniox.com';

export function resolveSonioxVoiceApiBaseUrl(region: 'eu' | 'global'): string {
  return region === 'eu'
    ? SONIOX_VOICE_EU_API_BASE_URL
    : SONIOX_VOICE_API_BASE_URL;
}

export function resolveDefaultSonioxRegion(
  envRegion: string | undefined = process.env.SONIOX_REGION
): 'eu' | 'global' {
  return envRegion?.trim().toLowerCase() === 'global' ? 'global' : 'eu';
}

const DEFAULT_TARGET_MODEL = 'tts-rt-v2';
const DEFAULT_UPLOAD_TIMEOUT_MS = 15_000;
const DEFAULT_STATUS_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 1_200;
const DEFAULT_DELETE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_CLONES = 6;
const CLONE_UPLOAD_SAMPLE_RATE = 16_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
const INITIAL_FAST_POLL_INTERVAL_MS = 300;
const INITIAL_FAST_POLL_ATTEMPTS = 3;
const MAX_VOICE_NAME_LENGTH = 128;
const MAX_ERROR_BODY_CHARS = 2_048;
const FALLBACK_VOICE_NAME = 'ephemeral-voice';

export interface SonioxVoiceModelStatus {
  model?: string;
  status?: string;
  error_type?: string | null;
  error_message?: string | null;
}

export interface SonioxClonedVoiceResponse {
  id: string;
  name: string;
  models?: SonioxVoiceModelStatus[];
}

export interface CreateSonioxClonedVoiceParams {
  apiKey: string;
  name: string;
  wavBuffer: Buffer | Uint8Array;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GetSonioxVoiceStatusParams {
  apiKey: string;
  voiceId: string;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WaitForSonioxVoiceReadyParams {
  apiKey: string;
  voiceId: string;
  targetModel?: string;
  baseUrl?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface DeleteSonioxClonedVoiceParams {
  apiKey: string;
  voiceId: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface SonioxVoiceEnrollCallbacks {
  onReady?: (voiceId: string) => void;
  onFailed?: (reason: string) => void;
}

export interface SonioxEphemeralVoiceManagerOptions {
  apiKey: string;
  sessionTag: string;
  maxClones?: number;
  baseUrl?: string;
  targetModel?: string;
  uploadTimeoutMs?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  deleteTimeoutMs?: number;
  logPrefix?: string;
}

function isConfiguredApiKey(apiKey: string | undefined): boolean {
  if (typeof apiKey !== 'string') return false;
  const trimmed = apiKey.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== 'unused';
}

function resolveBaseUrl(baseUrl?: string): string {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  return (raw || SONIOX_VOICE_API_BASE_URL).replace(/\/+$/, '');
}

function stripAsciiControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i];
    }
  }
  return out;
}

function sanitizeVoiceName(rawName: string): string {
  const cleaned = stripAsciiControlChars(typeof rawName === 'string' ? rawName : '')
    .replace(/[/\\"';:<>|*?]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, MAX_VOICE_NAME_LENGTH)
    .replace(/\.+$/g, '')
    .trim();
  return cleaned || FALLBACK_VOICE_NAME;
}

interface LinkedAbortHandle {
  signal: AbortSignal;
  cleanup: () => void;
}

function createLinkedAbortHandle(
  timeoutMs: number,
  timeoutMessage: string,
  externalSignal?: AbortSignal
): LinkedAbortHandle {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason ?? new Error('Soniox request was aborted.')
    );
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (
    !controller.signal.aborted &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    timer = setTimeout(() => {
      controller.abort(new Error(timeoutMessage));
    }, Math.max(1, Math.floor(timeoutMs)));
    timer.unref?.();
  }

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
  };

  return { signal: controller.signal, cleanup };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(1, Math.floor(ms)));
    timer.unref?.();
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function trimmedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseErrorDetail(rawBody: string, statusText: string): string {
  const trimmed = rawBody.trim().slice(0, MAX_ERROR_BODY_CHARS);
  if (!trimmed) {
    return statusText || 'Request failed';
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errorMessage = trimmedNonEmptyString(parsed.error_message);
    if (errorMessage) return errorMessage;
    const message = trimmedNonEmptyString(parsed.message);
    if (message) return message;
    const detail = trimmedNonEmptyString(parsed.detail);
    if (detail) return detail;
    if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      typeof (parsed.error as Record<string, unknown>).message === 'string'
    ) {
      const nested = trimmedNonEmptyString(
        (parsed.error as Record<string, unknown>).message
      );
      if (nested) return nested;
    }
    const error = trimmedNonEmptyString(parsed.error);
    if (error) return error;
  } catch {
    // Non-JSON error body; fall back to raw snippet
  }
  return trimmed;
}

function normalizeVoiceModels(rawModels: unknown): SonioxVoiceModelStatus[] | undefined {
  if (!Array.isArray(rawModels)) {
    return undefined;
  }
  const normalized: SonioxVoiceModelStatus[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const entry: SonioxVoiceModelStatus = {};
    if (typeof rec.model === 'string') {
      entry.model = rec.model;
    }
    if (typeof rec.status === 'string') {
      entry.status = rec.status;
    }
    if (typeof rec.error_type === 'string' || rec.error_type === null) {
      entry.error_type = rec.error_type;
    }
    if (typeof rec.error_message === 'string' || rec.error_message === null) {
      entry.error_message = rec.error_message;
    }
    normalized.push(entry);
  }
  return normalized;
}

type VoiceReadinessEvaluation =
  | { state: 'ready' }
  | { state: 'pending' }
  | { state: 'failed'; reason: string };

function evaluateVoiceModelsReadiness(
  models: SonioxVoiceModelStatus[] | undefined,
  targetModel: string
): VoiceReadinessEvaluation {
  if (!Array.isArray(models) || models.length === 0) {
    return { state: 'pending' };
  }

  const normalizedTarget = targetModel.trim();
  const matched =
    models.find(
      (entry) =>
        typeof entry.model === 'string' &&
        entry.model.trim() === normalizedTarget
    ) ?? (models.length === 1 ? models[0] : undefined);

  if (!matched) {
    return { state: 'pending' };
  }

  const status =
    typeof matched.status === 'string' ? matched.status.trim().toLowerCase() : '';
  if (status === 'ready') {
    return { state: 'ready' };
  }
  if (status === 'failed' || status === 'error') {
    const detail =
      (typeof matched.error_message === 'string' && matched.error_message.trim()) ||
      (typeof matched.error_type === 'string' && matched.error_type.trim()) ||
      `Voice cloning status is "${status}".`;
    return { state: 'failed', reason: detail };
  }

  return { state: 'pending' };
}

/**
 * Prepends a valid 44-byte mono 16-bit PCM RIFF/WAVE header (even-byte aligned)
 * directly onto raw PCM16LE bytes and returns a single `Buffer`.
 */
export function pcm16BufferToWavBuffer(
  pcm16: Buffer | Uint8Array,
  sampleRate = 16000
): Buffer {
  const safeRate =
    Number.isFinite(sampleRate) && sampleRate > 0
      ? Math.round(sampleRate)
      : 16000;
  const evenByteLength = pcm16.byteLength - (pcm16.byteLength % 2);
  const wav = Buffer.allocUnsafe(44 + evenByteLength);

  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + evenByteLength, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16); // PCM format subchunk size
  wav.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  wav.writeUInt16LE(1, 22); // NumChannels = 1 (mono)
  wav.writeUInt32LE(safeRate, 24); // SampleRate
  wav.writeUInt32LE(safeRate * 2, 28); // ByteRate = SampleRate * 1 * 2
  wav.writeUInt16LE(2, 32); // BlockAlign = 1 * 2
  wav.writeUInt16LE(16, 34); // BitsPerSample = 16
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(evenByteLength, 40);

  if (evenByteLength > 0) {
    const slice =
      evenByteLength === pcm16.byteLength
        ? pcm16
        : pcm16.subarray(0, evenByteLength);
    wav.set(slice, 44);
  }

  return wav;
}

/**
 * Converts raw mono PCM16LE samples into a Soniox voice-clone upload WAV.
 * Streams narrower than 16 kHz (e.g. 8 kHz HFP/CarPlay) are upsampled to
 * 16 kHz so Soniox voice cloning always receives full-band 16 kHz WAV audio.
 */
export function prepareSonioxCloneUploadWav(
  pcm16: Buffer | Uint8Array,
  sampleRate: number
): Buffer {
  if (
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    sampleRate >= CLONE_UPLOAD_SAMPLE_RATE
  ) {
    return pcm16BufferToWavBuffer(pcm16, sampleRate);
  }

  // Narrowband Bluetooth HFP / CarPlay 8 kHz streams are upsampled to 16 kHz
  // so Soniox voice cloning sees a full-band 16 kHz WAV instead of 8 kHz phone audio.
  const sampleCount = Math.floor(pcm16.byteLength / 2);
  if (sampleCount === 0) {
    return pcm16BufferToWavBuffer(pcm16, sampleRate);
  }
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  const floatSamples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    floatSamples[i] = view.getInt16(i * 2, true) / 32768;
  }
  const upsampled = resampleFloat32(
    floatSamples,
    sampleRate,
    CLONE_UPLOAD_SAMPLE_RATE
  );
  const out = Buffer.allocUnsafe(upsampled.length * 2);
  for (let i = 0; i < upsampled.length; i++) {
    const raw = upsampled[i] ?? 0;
    const finite = Number.isFinite(raw) ? raw : 0;
    const clamped = finite > 1 ? 1 : finite < -1 ? -1 : finite;
    out.writeInt16LE(
      clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff),
      i * 2
    );
  }
  return pcm16BufferToWavBuffer(out, CLONE_UPLOAD_SAMPLE_RATE);
}

const ENROLLMENT_MIN_DURATION_SEC = 2.0;
const ENROLLMENT_MAX_DURATION_SEC = 30.0;
const ENROLLMENT_MIN_SPEECH_RMS = 0.008;
const ENROLLMENT_MIN_SAMPLE_RATE = 4_000;
const ENROLLMENT_MAX_SAMPLE_RATE = 192_000;

interface ParsedPcm16Wav {
  pcm16: Buffer;
  sampleRate: number;
}

function validateEnrollmentSampleRate(
  sampleRate: number,
  errorMessage: string
): { error: string } | null {
  if (
    sampleRate < ENROLLMENT_MIN_SAMPLE_RATE ||
    sampleRate > ENROLLMENT_MAX_SAMPLE_RATE
  ) {
    return { error: errorMessage };
  }
  return null;
}

function parsePcm16WavBuffer(
  input: Buffer
): ParsedPcm16Wav | { error: string } {
  let offset = 12;
  let fmt:
    | {
        audioFormat: number;
        numChannels: number;
        sampleRate: number;
        bitsPerSample: number;
      }
    | null = null;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= input.byteLength) {
    const chunkId = input.toString('ascii', offset, offset + 4);
    const chunkSize = input.readUInt32LE(offset + 4);
    const chunkDataOffset = offset + 8;
    const availableBytes = input.byteLength - chunkDataOffset;

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || chunkDataOffset + 16 > input.byteLength) {
        return { error: 'WAV file is missing a valid format header.' };
      }
      fmt = {
        audioFormat: input.readUInt16LE(chunkDataOffset),
        numChannels: input.readUInt16LE(chunkDataOffset + 2),
        sampleRate: input.readUInt32LE(chunkDataOffset + 4),
        bitsPerSample: input.readUInt16LE(chunkDataOffset + 14),
      };
    } else if (chunkId === 'data' && dataStart < 0) {
      dataStart = chunkDataOffset;
      dataSize = Math.min(chunkSize, Math.max(0, availableBytes));
    }

    const paddedChunkSize = chunkSize + (chunkSize % 2);
    const advance = 8 + paddedChunkSize;
    if (!Number.isFinite(advance) || advance <= 0) break;
    offset += advance;
  }

  if (!fmt) {
    return { error: 'WAV file is missing a valid format header.' };
  }
  if (fmt.audioFormat !== 1) {
    return {
      error: 'Unsupported WAV encoding. Please upload 16-bit uncompressed PCM WAV audio.',
    };
  }
  if (fmt.bitsPerSample !== 16) {
    return {
      error: 'Unsupported WAV bit depth. Please upload 16-bit uncompressed PCM WAV audio.',
    };
  }
  if (!Number.isFinite(fmt.sampleRate) || fmt.sampleRate <= 0) {
    return { error: 'WAV file has an invalid sample rate.' };
  }
  const sampleRateError = validateEnrollmentSampleRate(
    fmt.sampleRate,
    'WAV file has an unsupported sample rate.'
  );
  if (sampleRateError) {
    return sampleRateError;
  }
  if (!Number.isFinite(fmt.numChannels) || fmt.numChannels < 1) {
    return { error: 'WAV file has an invalid channel count.' };
  }
  if (dataStart < 0) {
    return { error: 'WAV file is missing audio data.' };
  }

  const bytesPerFrame = fmt.numChannels * 2;
  const frameCount = Math.floor(dataSize / bytesPerFrame);
  if (frameCount <= 0) {
    return { error: 'No audio was recorded. Please try again.' };
  }

  if (fmt.numChannels === 1) {
    const pcm16 = Buffer.from(
      input.subarray(dataStart, dataStart + frameCount * 2)
    );
    return { pcm16, sampleRate: fmt.sampleRate };
  }

  const mono = Buffer.allocUnsafe(frameCount * 2);
  for (let frame = 0; frame < frameCount; frame++) {
    const frameOffset = dataStart + frame * bytesPerFrame;
    let sum = 0;
    for (let channel = 0; channel < fmt.numChannels; channel++) {
      sum += input.readInt16LE(frameOffset + channel * 2);
    }
    const averaged = Math.round(sum / fmt.numChannels);
    const clamped =
      averaged > 32767 ? 32767 : averaged < -32768 ? -32768 : averaged;
    mono.writeInt16LE(clamped, frame * 2);
  }
  return { pcm16: mono, sampleRate: fmt.sampleRate };
}

/**
 * Normalizes an enrollment audio upload (RIFF/WAVE 16-bit PCM or raw mono PCM16
 * with `fallbackSampleRate`) into a validated 16 kHz-ready WAV for Soniox cloning.
 */
export function normalizeEnrollmentAudioToWav(
  audioBuffer: Buffer,
  fallbackSampleRate?: number
): { wavBuffer: Buffer; durationSec: number; sampleRate: number } | { error: string } {
  if (!audioBuffer || audioBuffer.byteLength === 0) {
    return { error: 'No audio was recorded. Please try again.' };
  }

  let pcm16: Buffer;
  let sampleRate: number;

  const magic = audioBuffer.toString('ascii', 0, Math.min(4, audioBuffer.byteLength));
  if (magic === 'RIFF') {
    if (audioBuffer.byteLength < 12 || audioBuffer.toString('ascii', 8, 12) !== 'WAVE') {
      return {
        error: 'Unsupported audio file. Please upload a valid PCM WAV recording.',
      };
    }
    const parsed = parsePcm16WavBuffer(audioBuffer);
    if ('error' in parsed) {
      return parsed;
    }
    pcm16 = parsed.pcm16;
    sampleRate = parsed.sampleRate;
  } else if (
    typeof fallbackSampleRate === 'number' &&
    Number.isFinite(fallbackSampleRate) &&
    fallbackSampleRate > 0
  ) {
    const roundedRate = Math.round(fallbackSampleRate);
    const sampleRateError = validateEnrollmentSampleRate(
      roundedRate,
      'Audio has an unsupported sample rate.'
    );
    if (sampleRateError) {
      return sampleRateError;
    }
    const evenBytes = audioBuffer.byteLength - (audioBuffer.byteLength % 2);
    if (evenBytes <= 0) {
      return { error: 'No audio was recorded. Please try again.' };
    }
    pcm16 = Buffer.from(audioBuffer.subarray(0, evenBytes));
    sampleRate = roundedRate;
  } else {
    return {
      error: 'Unsupported audio format. Please upload a valid PCM WAV recording.',
    };
  }

  const sampleCount = Math.floor(pcm16.byteLength / 2);
  if (sampleCount <= 0) {
    return { error: 'No audio was recorded. Please try again.' };
  }

  const durationSec = sampleCount / sampleRate;
  if (durationSec < ENROLLMENT_MIN_DURATION_SEC) {
    return {
      error: 'Audio clip is too short. Please record at least 2 seconds of clear speech.',
    };
  }
  if (durationSec > ENROLLMENT_MAX_DURATION_SEC) {
    return {
      error: 'Audio clip is too long. Please keep the recording under 30 seconds.',
    };
  }

  const view = new DataView(pcm16.buffer, pcm16.byteOffset, sampleCount * 2);
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(i * 2, true) / 32768;
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / sampleCount);
  if (!(rms >= ENROLLMENT_MIN_SPEECH_RMS)) {
    return {
      error:
        'Audio clip is silent or too quiet. Please record again speaking clearly near the microphone.',
    };
  }

  return {
    wavBuffer: prepareSonioxCloneUploadWav(pcm16, sampleRate),
    durationSec,
    sampleRate,
  };
}

async function fetchSonioxVoiceJson(params: {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: FormData;
  timeoutMs: number;
  externalSignal?: AbortSignal;
  timeoutMessage: string;
  failurePrefix: string;
  invalidJsonMessage: string;
  unexpectedPayloadMessage: string;
}): Promise<Record<string, unknown>> {
  const abortHandle = createLinkedAbortHandle(
    params.timeoutMs,
    params.timeoutMessage,
    params.externalSignal
  );

  try {
    const response = await fetch(params.url, {
      method: params.method,
      headers: params.headers,
      ...(params.body !== undefined ? { body: params.body } : {}),
      signal: abortHandle.signal,
    });

    if (!response.ok) {
      const rawErrorText = await response.text().catch(() => '');
      const detail = parseErrorDetail(rawErrorText, response.statusText);
      throw new Error(
        `${params.failurePrefix} (HTTP ${response.status}): ${detail}`
      );
    }

    const rawText = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error(params.invalidJsonMessage);
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new Error(params.unexpectedPayloadMessage);
    }

    return parsed as Record<string, unknown>;
  } finally {
    abortHandle.cleanup();
  }
}

/**
 * Uploads a WAV sample to `POST ${baseUrl}/v1/voices` to create an ephemeral
 * Soniox cloned voice.
 */
export async function createSonioxClonedVoice(
  params: CreateSonioxClonedVoiceParams
): Promise<SonioxClonedVoiceResponse> {
  if (!isConfiguredApiKey(params.apiKey)) {
    throw new Error('Soniox API key is required to create a cloned voice.');
  }
  if (!params.wavBuffer || params.wavBuffer.byteLength === 0) {
    throw new Error('Soniox voice clone upload requires a non-empty WAV buffer.');
  }

  const apiKey = params.apiKey.trim();
  const safeName = sanitizeVoiceName(params.name);
  const url = `${resolveBaseUrl(params.baseUrl)}/v1/voices`;
  const timeoutMs = params.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;

  const form = new FormData();
  form.append('name', safeName);
  form.append(
    'file',
    new Blob([new Uint8Array(params.wavBuffer)], { type: 'audio/wav' }),
    `${safeName}.wav`
  );

  const record = await fetchSonioxVoiceJson({
    url,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    timeoutMs,
    externalSignal: params.signal,
    timeoutMessage: `Soniox voice clone upload timed out after ${timeoutMs}ms.`,
    failurePrefix: 'Soniox voice clone upload failed',
    invalidJsonMessage: 'Soniox voice clone upload returned invalid JSON.',
    unexpectedPayloadMessage:
      'Soniox voice clone upload returned an unexpected payload.',
  });

  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (!id) {
    throw new Error('Soniox voice clone response is missing a valid voice id.');
  }

  const name =
    typeof record.name === 'string' && record.name.trim()
      ? record.name.trim()
      : safeName;
  const models = normalizeVoiceModels(record.models);

  return models !== undefined ? { id, name, models } : { id, name };
}

/**
 * Fetches the current voice cloning status from `GET ${baseUrl}/v1/voices/:id`.
 */
export async function getSonioxVoiceStatus(
  params: GetSonioxVoiceStatusParams
): Promise<SonioxClonedVoiceResponse> {
  if (!isConfiguredApiKey(params.apiKey)) {
    throw new Error('Soniox API key is required to check voice status.');
  }
  const voiceId = typeof params.voiceId === 'string' ? params.voiceId.trim() : '';
  if (!voiceId) {
    throw new Error('Soniox voiceId is required to check voice status.');
  }

  const apiKey = params.apiKey.trim();
  const url = `${resolveBaseUrl(params.baseUrl)}/v1/voices/${encodeURIComponent(voiceId)}`;
  const timeoutMs = params.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;

  const record = await fetchSonioxVoiceJson({
    url,
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    timeoutMs,
    externalSignal: params.signal,
    timeoutMessage: `Soniox voice status request timed out after ${timeoutMs}ms.`,
    failurePrefix: 'Soniox voice status check failed',
    invalidJsonMessage: 'Soniox voice status check returned invalid JSON.',
    unexpectedPayloadMessage:
      'Soniox voice status check returned an unexpected payload.',
  });

  const id =
    typeof record.id === 'string' && record.id.trim()
      ? record.id.trim()
      : voiceId;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  const models = normalizeVoiceModels(record.models);

  return models !== undefined ? { id, name, models } : { id, name };
}

/**
 * Polls `GET /v1/voices/:id` until `targetModel` (or the sole model entry) reaches
 * `status === 'ready'`. Always resolves a boolean and never throws unhandled errors.
 */
export async function waitForSonioxVoiceReady(
  params: WaitForSonioxVoiceReadyParams
): Promise<boolean> {
  try {
    if (
      !isConfiguredApiKey(params.apiKey) ||
      typeof params.voiceId !== 'string' ||
      !params.voiceId.trim() ||
      params.signal?.aborted
    ) {
      return false;
    }

    const targetModel = params.targetModel?.trim() || DEFAULT_TARGET_MODEL;
    const timeoutMs =
      typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
        ? Math.floor(params.timeoutMs)
        : DEFAULT_POLL_TIMEOUT_MS;
    if (timeoutMs <= 0) {
      return false;
    }

    const pollIntervalMs =
      typeof params.pollIntervalMs === 'number' &&
      Number.isFinite(params.pollIntervalMs)
        ? Math.max(1, Math.floor(params.pollIntervalMs))
        : DEFAULT_POLL_INTERVAL_MS;

    const deadline = Date.now() + timeoutMs;
    let consecutiveErrors = 0;
    let pollCount = 0;

    while (true) {
      if (params.signal?.aborted) {
        return false;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return false;
      }

      let status: SonioxClonedVoiceResponse;
      try {
        status = await getSonioxVoiceStatus({
          apiKey: params.apiKey,
          voiceId: params.voiceId,
          baseUrl: params.baseUrl,
          timeoutMs: Math.min(remainingMs, DEFAULT_STATUS_TIMEOUT_MS),
          signal: params.signal,
        });
      } catch {
        if (params.signal?.aborted) {
          return false;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors > MAX_CONSECUTIVE_POLL_ERRORS) {
          return false;
        }
        const retrySleepMs = Math.min(pollIntervalMs, deadline - Date.now());
        if (retrySleepMs <= 0) {
          return false;
        }
        await sleepAbortable(retrySleepMs, params.signal);
        continue;
      }
      consecutiveErrors = 0;

      const evalResult = evaluateVoiceModelsReadiness(status.models, targetModel);
      if (evalResult.state === 'ready') {
        return true;
      }
      if (evalResult.state === 'failed') {
        return false;
      }

      const fastPollActive = pollCount < INITIAL_FAST_POLL_ATTEMPTS;
      pollCount += 1;
      const baseSleepMs = fastPollActive
        ? Math.min(pollIntervalMs, INITIAL_FAST_POLL_INTERVAL_MS)
        : pollIntervalMs;
      const sleepMs = Math.min(baseSleepMs, deadline - Date.now());
      if (sleepMs <= 0) {
        return false;
      }
      await sleepAbortable(sleepMs, params.signal);
    }
  } catch {
    // Resolve false on network, HTTP, timeout, or abort errors without throwing.
    return false;
  }
}

/**
 * Best-effort `DELETE ${baseUrl}/v1/voices/:id`. Returns `true` on 2xx or 404,
 * quietly catching all errors and returning `false` on failure.
 */
export async function deleteSonioxClonedVoice(
  params: DeleteSonioxClonedVoiceParams
): Promise<boolean> {
  if (!isConfiguredApiKey(params.apiKey)) {
    return false;
  }
  const voiceId = typeof params.voiceId === 'string' ? params.voiceId.trim() : '';
  if (!voiceId) {
    return false;
  }

  const apiKey = params.apiKey.trim();
  const url = `${resolveBaseUrl(params.baseUrl)}/v1/voices/${encodeURIComponent(voiceId)}`;
  const timeoutMs = params.timeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;
  const abortHandle = createLinkedAbortHandle(
    timeoutMs,
    `Soniox voice delete timed out after ${timeoutMs}ms.`
  );

  try {
    const response = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: abortHandle.signal,
    });
    void response.body?.cancel().catch(() => {
      // Ignore body cancel errors on cleanup
    });
    return response.ok || response.status === 404;
  } catch {
    // Best-effort cleanup never throws
    return false;
  } finally {
    abortHandle.cleanup();
  }
}

type SpeakerCloneState = 'cloning' | 'ready' | 'failed';

/**
 * Session-scoped manager for ephemeral Soniox cloned voices:
 * - Enforces per-speaker deduplication and a configurable `maxClones` cap.
 * - Tracks every created `voiceId` immediately upon `POST /v1/voices` response so
 *   even mid-flight session closes delete every created voice cleanly.
 * - Auto-deletes failed/timed-out voices and exposes an idempotent `cleanupAll()`.
 */
export class SonioxEphemeralVoiceManager {
  private readonly apiKey: string;
  private readonly sessionTag: string;
  private readonly maxClones: number;
  private readonly baseUrl?: string;
  private readonly targetModel: string;
  private readonly uploadTimeoutMs: number;
  private readonly pollTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly deleteTimeoutMs: number;
  private readonly logPrefix: string;

  private readonly abortController = new AbortController();
  private readonly speakerStates = new Map<string, SpeakerCloneState>();
  private readonly readyVoiceBySpeaker = new Map<string, string>();
  private readonly trackedVoiceIds = new Set<string>();
  private readonly deletionPromises = new Map<string, Promise<boolean>>();
  private readonly pendingEnrollments = new Set<Promise<void>>();
  private closed = false;
  private cleanupPromise: Promise<void> | null = null;

  constructor(options: SonioxEphemeralVoiceManagerOptions) {
    this.apiKey = isConfiguredApiKey(options.apiKey) ? options.apiKey.trim() : '';
    this.sessionTag = sanitizeVoiceName(options.sessionTag || 'session');
    this.maxClones =
      typeof options.maxClones === 'number' && Number.isFinite(options.maxClones)
        ? Math.max(0, Math.floor(options.maxClones))
        : DEFAULT_MAX_CLONES;
    this.baseUrl = options.baseUrl;
    this.targetModel = options.targetModel?.trim() || DEFAULT_TARGET_MODEL;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.deleteTimeoutMs = options.deleteTimeoutMs ?? DEFAULT_DELETE_TIMEOUT_MS;
    this.logPrefix = options.logPrefix ?? '[SonioxVoiceClone]';
  }

  private getActiveOrReadyCloneCount(): number {
    let count = 0;
    for (const state of this.speakerStates.values()) {
      if (state === 'cloning' || state === 'ready') {
        count += 1;
      }
    }
    return count;
  }

  private deleteVoiceOnce(voiceId: string): Promise<boolean> {
    const existing = this.deletionPromises.get(voiceId);
    if (existing) {
      return existing;
    }
    const deletion = deleteSonioxClonedVoice({
      apiKey: this.apiKey,
      voiceId,
      baseUrl: this.baseUrl,
      timeoutMs: this.deleteTimeoutMs,
    }).finally(() => {
      this.trackedVoiceIds.delete(voiceId);
    });
    this.deletionPromises.set(voiceId, deletion);
    return deletion;
  }

  private invokeCallback(
    callbacks: SonioxVoiceEnrollCallbacks | undefined,
    name: 'onReady' | 'onFailed',
    value: string,
    label: string
  ): void {
    if (this.closed) return;
    const callback = callbacks?.[name];
    if (!callback) return;
    try {
      callback(value);
    } catch (err) {
      console.warn(
        `${this.logPrefix} ${label} callback threw:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  private deleteIfClosed(voiceId: string): Promise<boolean> | null {
    if (!this.closed) return null;
    return this.deleteVoiceOnce(voiceId);
  }

  private normalizeSpeakerId(speakerId: string): string {
    return typeof speakerId === 'string' ? speakerId.trim() : '';
  }

  /**
   * Starts a non-blocking ephemeral voice enrollment for `speakerId`.
   * Returns `false` if closed, already cloning/cloned for `speakerId`, missing
   * credentials/audio, or `maxClones` has been reached.
   */
  enrollSpeakerVoice(
    speakerId: string,
    pcm16: Buffer | Uint8Array,
    sampleRate: number,
    callbacks?: SonioxVoiceEnrollCallbacks
  ): boolean {
    const normalizedSpeakerId = this.normalizeSpeakerId(speakerId);
    if (
      this.closed ||
      !this.apiKey ||
      !normalizedSpeakerId ||
      !pcm16 ||
      pcm16.byteLength < 2
    ) {
      return false;
    }

    const existingState = this.speakerStates.get(normalizedSpeakerId);
    if (existingState === 'cloning' || existingState === 'ready') {
      return false;
    }

    if (this.getActiveOrReadyCloneCount() >= this.maxClones) {
      return false;
    }

    this.speakerStates.set(normalizedSpeakerId, 'cloning');
    const wavBuffer = prepareSonioxCloneUploadWav(pcm16, sampleRate);
    const voiceName = sanitizeVoiceName(
      `khuu-${this.sessionTag}-spk-${normalizedSpeakerId}`
    );

    const task: Promise<void> = this.runEnrollment(
      normalizedSpeakerId,
      voiceName,
      wavBuffer,
      callbacks
    ).finally(() => {
      this.pendingEnrollments.delete(task);
    });
    this.pendingEnrollments.add(task);

    return true;
  }

  private async runEnrollment(
    speakerId: string,
    voiceName: string,
    wavBuffer: Buffer,
    callbacks?: SonioxVoiceEnrollCallbacks
  ): Promise<void> {
    let createdVoiceId: string | null = null;
    try {
      const created = await createSonioxClonedVoice({
        apiKey: this.apiKey,
        name: voiceName,
        wavBuffer,
        baseUrl: this.baseUrl,
        timeoutMs: this.uploadTimeoutMs,
        signal: this.abortController.signal,
      });

      createdVoiceId = created.id;
      // Track immediately on POST /v1/voices response so session teardown always cleans it up.
      this.trackedVoiceIds.add(createdVoiceId);

      const closedDeletionAfterCreate = this.deleteIfClosed(createdVoiceId);
      if (closedDeletionAfterCreate) {
        await closedDeletionAfterCreate;
        return;
      }

      const initialEval = evaluateVoiceModelsReadiness(
        created.models,
        this.targetModel
      );

      let isReady = false;
      let failureReason =
        'Soniox cloned voice did not become ready before timeout or failed processing.';

      if (initialEval.state === 'ready') {
        isReady = true;
      } else if (initialEval.state === 'failed') {
        isReady = false;
        failureReason = initialEval.reason;
      } else {
        isReady = await waitForSonioxVoiceReady({
          apiKey: this.apiKey,
          voiceId: createdVoiceId,
          targetModel: this.targetModel,
          baseUrl: this.baseUrl,
          timeoutMs: this.pollTimeoutMs,
          pollIntervalMs: this.pollIntervalMs,
          signal: this.abortController.signal,
        });
      }

      const closedDeletionAfterWait = this.deleteIfClosed(createdVoiceId);
      if (closedDeletionAfterWait) {
        await closedDeletionAfterWait;
        return;
      }

      if (!isReady) {
        this.speakerStates.set(speakerId, 'failed');
        this.readyVoiceBySpeaker.delete(speakerId);
        await this.deleteVoiceOnce(createdVoiceId);
        this.invokeCallback(callbacks, 'onFailed', failureReason, 'onFailed');
        return;
      }

      this.speakerStates.set(speakerId, 'ready');
      this.readyVoiceBySpeaker.set(speakerId, createdVoiceId);
      this.invokeCallback(callbacks, 'onReady', createdVoiceId, 'onReady');
    } catch (err) {
      if (createdVoiceId) {
        await this.deleteVoiceOnce(createdVoiceId);
      }
      if (this.closed) {
        return;
      }
      const reason = err instanceof Error ? err.message : String(err);
      this.speakerStates.set(speakerId, 'failed');
      this.readyVoiceBySpeaker.delete(speakerId);
      console.warn(
        `${this.logPrefix} Speaker "${speakerId}" voice enrollment failed: ${reason}`
      );
      this.invokeCallback(callbacks, 'onFailed', reason, 'onFailed');
    }
  }

  getClonedVoiceId(speakerId: string): string | undefined {
    if (this.closed) return undefined;
    const normalized = this.normalizeSpeakerId(speakerId);
    if (!normalized) return undefined;
    return this.readyVoiceBySpeaker.get(normalized);
  }

  /**
   * Aborts all in-flight enrollment requests and deletes every tracked ephemeral
   * voice ID via `Promise.allSettled`. Safe to call multiple times (idempotent).
   */
  cleanupAll(): Promise<void> {
    if (this.cleanupPromise) {
      return this.cleanupPromise;
    }

    this.closed = true;
    this.abortController.abort(new Error('Soniox ephemeral voice manager closed.'));

    this.cleanupPromise = (async () => {
      const deleteTracked = async () => {
        const ids = Array.from(this.trackedVoiceIds);
        if (ids.length === 0) return;
        await Promise.allSettled(ids.map((id) => this.deleteVoiceOnce(id)));
      };

      // Delete all voices already created so cleanup begins immediately.
      await deleteTracked();

      // Wait for in-flight uploads/polls to observe abort and delete any late-created IDs.
      if (this.pendingEnrollments.size > 0) {
        await Promise.allSettled(Array.from(this.pendingEnrollments));
      }

      // Final sweep for any voice ID registered right as enrollment tasks unwound.
      await deleteTracked();

      this.readyVoiceBySpeaker.clear();
      this.speakerStates.clear();
    })();

    return this.cleanupPromise;
  }
}
