import type {
  GatheringSpeakerVoiceStatus,
  LanguageCode,
  UncertainSpan,
} from '../types/translator.ts';

export interface BufferedLiveTurn {
  turnId: number;
  input: string;
  provisionalInput?: string;
  output: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
  updatedAt: number;
}

export type LiveTurnBufferEntry = BufferedLiveTurn;

export interface LiveTurnInputMetadata {
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
}

export interface LiveTurnSnapshot {
  turnId: number;
  input: string;
  provisionalInput?: string;
  output: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
}

export interface CompletedLiveTurnSnapshot {
  input: string;
  output: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  avgConfidence?: number;
  uncertainSpans?: UncertainSpan[];
  speakingRateWpm?: number;
  speakerId?: string;
  speakerLabel?: string;
  speakerColorIndex?: number;
  speakerVoiceStatus?: GatheringSpeakerVoiceStatus;
}

const MAX_BUFFERED_TURNS = 8;

/**
 * Turn-keyed live transcript buffer for `/ws/live-translate` sessions.
 * Prevents interleaved Soniox ASR tokens for Turn N+1 from concatenating onto
 * Turn N while Turn N is still waiting on Gemini translation/TTS, and isolates
 * empty/stale turn cleanups strictly to their own turnId.
 */
export class LiveTurnBuffer {
  private readonly turns = new Map<number, BufferedLiveTurn>();

  private getOrCreate(turnId: number, now: number): BufferedLiveTurn {
    const id = Number.isFinite(turnId) ? turnId : 0;
    let entry = this.turns.get(id);
    if (!entry) {
      entry = { turnId: id, input: '', output: '', updatedAt: now };
      this.turns.set(id, entry);
      while (this.turns.size > MAX_BUFFERED_TURNS) {
        const oldestKey = this.turns.keys().next().value;
        if (oldestKey === undefined) break;
        this.turns.delete(oldestKey);
      }
    }
    entry.updatedAt = now;
    return entry;
  }

  appendInput(
    text: string,
    turnId = 0,
    now = Date.now(),
    langs?: { sourceLang?: LanguageCode; targetLang?: LanguageCode }
  ): BufferedLiveTurn {
    const entry = this.getOrCreate(turnId, now);
    if (text) {
      entry.input += text;
      entry.provisionalInput = undefined;
    }
    if (langs?.sourceLang && langs?.targetLang) {
      entry.sourceLang = langs.sourceLang;
      entry.targetLang = langs.targetLang;
    }
    return entry;
  }

  /**
   * Replaces ONLY the trailing non-final provisional caption for `turnId` without
   * mutating the committed `input` prefix (zero Normalized Erasure on locked text).
   */
  setProvisionalInput(
    turnId = 0,
    text = '',
    direction?: { sourceLang?: LanguageCode; targetLang?: LanguageCode },
    now = Date.now()
  ): BufferedLiveTurn {
    const entry = this.getOrCreate(turnId, now);
    entry.provisionalInput = text ? text : undefined;
    if (direction?.sourceLang && direction?.targetLang) {
      entry.sourceLang = direction.sourceLang;
      entry.targetLang = direction.targetLang;
    }
    return entry;
  }

  /**
   * Attaches calibrated ASR confidence, uncertain character spans, and speaking rate
   * telemetry onto an in-flight turn without altering transcript text.
   */
  setInputMetadata(
    turnId = 0,
    meta: LiveTurnInputMetadata,
    now = Date.now()
  ): BufferedLiveTurn {
    const entry = this.getOrCreate(turnId, now);
    if (
      typeof meta.avgConfidence === 'number' &&
      Number.isFinite(meta.avgConfidence)
    ) {
      entry.avgConfidence = meta.avgConfidence;
    }
    if (Array.isArray(meta.uncertainSpans)) {
      entry.uncertainSpans =
        meta.uncertainSpans.length > 0 ? meta.uncertainSpans : undefined;
    }
    if (
      typeof meta.speakingRateWpm === 'number' &&
      Number.isFinite(meta.speakingRateWpm)
    ) {
      entry.speakingRateWpm = meta.speakingRateWpm;
    }
    if (typeof meta.speakerId === 'string' && meta.speakerId.trim()) {
      entry.speakerId = meta.speakerId.trim();
    }
    if (typeof meta.speakerLabel === 'string' && meta.speakerLabel.trim()) {
      entry.speakerLabel = meta.speakerLabel.trim();
    }
    if (
      typeof meta.speakerColorIndex === 'number' &&
      Number.isInteger(meta.speakerColorIndex) &&
      meta.speakerColorIndex >= 0
    ) {
      entry.speakerColorIndex = meta.speakerColorIndex;
    }
    if (
      meta.speakerVoiceStatus === 'preset' ||
      meta.speakerVoiceStatus === 'cloning' ||
      meta.speakerVoiceStatus === 'cloned' ||
      meta.speakerVoiceStatus === 'failed'
    ) {
      entry.speakerVoiceStatus = meta.speakerVoiceStatus;
    }
    return entry;
  }

  appendOutput(
    text: string,
    turnId = 0,
    now = Date.now(),
    langs?: { sourceLang?: LanguageCode; targetLang?: LanguageCode }
  ): BufferedLiveTurn {
    const entry = this.getOrCreate(turnId, now);
    entry.output += text;
    if (langs?.sourceLang && langs?.targetLang) {
      entry.sourceLang = langs.sourceLang;
      entry.targetLang = langs.targetLang;
    }
    return entry;
  }

  /** Atomically replaces a turn's output (e.g. Gemini polish replacing direct STT text). */
  replaceOutput(
    text: string,
    turnId = 0,
    now = Date.now(),
    langs?: { sourceLang?: LanguageCode; targetLang?: LanguageCode }
  ): BufferedLiveTurn {
    const entry = this.getOrCreate(turnId, now);
    entry.output = text;
    if (langs?.sourceLang && langs?.targetLang) {
      entry.sourceLang = langs.sourceLang;
      entry.targetLang = langs.targetLang;
    }
    return entry;
  }

  /** Refreshes `updatedAt` for an in-flight turn (e.g. on server `turnProgress`) so retries/queues are not pruned. */
  touchTurn(turnId = 0, now = Date.now()): void {
    const id = Number.isFinite(turnId) ? turnId : 0;
    const entry = this.turns.get(id);
    if (entry) {
      entry.updatedAt = now;
    } else if (id === 0) {
      for (const item of this.turns.values()) {
        item.updatedAt = now;
      }
    }
  }

  getTurn(turnId = 0): BufferedLiveTurn | undefined {
    return this.turns.get(Number.isFinite(turnId) ? turnId : 0);
  }

  hasAnyContent(): boolean {
    for (const entry of this.turns.values()) {
      if (
        entry.input.trim() ||
        entry.provisionalInput?.trim() ||
        entry.output.trim()
      ) {
        return true;
      }
    }
    return false;
  }

  hasPendingInputOnly(turnId?: number): boolean {
    if (typeof turnId === 'number') {
      const id = Number.isFinite(turnId) ? turnId : 0;
      const entry = this.turns.get(id);
      return Boolean(
        entry &&
          (entry.input.trim() || entry.provisionalInput?.trim()) &&
          !entry.output.trim()
      );
    }
    for (const entry of this.turns.values()) {
      if (
        (entry.input.trim() || entry.provisionalInput?.trim()) &&
        !entry.output.trim()
      ) {
        return true;
      }
    }
    return false;
  }

  hasAnyOutput(): boolean {
    for (const entry of this.turns.values()) {
      if (entry.output.trim()) return true;
    }
    return false;
  }

  private toSnapshot(entry: BufferedLiveTurn): LiveTurnSnapshot {
    return {
      turnId: entry.turnId,
      input: entry.input,
      output: entry.output,
      ...(entry.provisionalInput ? { provisionalInput: entry.provisionalInput } : {}),
      ...(entry.sourceLang && entry.targetLang
        ? { sourceLang: entry.sourceLang, targetLang: entry.targetLang }
        : {}),
      ...(entry.avgConfidence !== undefined
        ? { avgConfidence: entry.avgConfidence }
        : {}),
      ...(entry.uncertainSpans && entry.uncertainSpans.length > 0
        ? { uncertainSpans: entry.uncertainSpans }
        : {}),
      ...(entry.speakingRateWpm !== undefined
        ? { speakingRateWpm: entry.speakingRateWpm }
        : {}),
      ...(entry.speakerId ? { speakerId: entry.speakerId } : {}),
      ...(entry.speakerLabel ? { speakerLabel: entry.speakerLabel } : {}),
      ...(entry.speakerColorIndex !== undefined
        ? { speakerColorIndex: entry.speakerColorIndex }
        : {}),
      ...(entry.speakerVoiceStatus
        ? { speakerVoiceStatus: entry.speakerVoiceStatus }
        : {}),
    };
  }

  completeTurn(turnId = 0): CompletedLiveTurnSnapshot {
    const id = Number.isFinite(turnId) ? turnId : 0;
    const entry = this.turns.get(id);
    if (!entry) {
      return { input: '', output: '' };
    }
    this.turns.delete(id);
    return {
      input: entry.input,
      output: entry.output,
      ...(entry.sourceLang && entry.targetLang
        ? { sourceLang: entry.sourceLang, targetLang: entry.targetLang }
        : {}),
      ...(entry.avgConfidence !== undefined
        ? { avgConfidence: entry.avgConfidence }
        : {}),
      ...(entry.uncertainSpans && entry.uncertainSpans.length > 0
        ? { uncertainSpans: entry.uncertainSpans }
        : {}),
      ...(entry.speakingRateWpm !== undefined
        ? { speakingRateWpm: entry.speakingRateWpm }
        : {}),
      ...(entry.speakerId ? { speakerId: entry.speakerId } : {}),
      ...(entry.speakerLabel ? { speakerLabel: entry.speakerLabel } : {}),
      ...(entry.speakerColorIndex !== undefined
        ? { speakerColorIndex: entry.speakerColorIndex }
        : {}),
      ...(entry.speakerVoiceStatus
        ? { speakerVoiceStatus: entry.speakerVoiceStatus }
        : {}),
    };
  }

  /**
   * Completes the matching turnId when present; if `turnId` was omitted (e.g., synthetic
   * turnComplete from a client stall/close fallback) OR `drainWhenMissing` is enabled
   * (manual single-turn mode), drains all buffered turns so valid speech is never lost
   * due to a turnId mismatch (such as Soniox `turnId: 1` vs fallback default `0`).
   */
  completeTurnOrDrain(
    turnId?: number,
    drainWhenMissing = false
  ): CompletedLiveTurnSnapshot {
    if (typeof turnId === 'number' && Number.isFinite(turnId)) {
      if (this.turns.has(turnId)) {
        return this.completeTurn(turnId);
      }
      if (!drainWhenMissing) {
        return { input: '', output: '' };
      }
    }
    const drained = this.drainAll();
    if (drained.length === 0) {
      return { input: '', output: '' };
    }
    const input = drained
      .map((item) => item.input.trim())
      .filter(Boolean)
      .join(' ');
    const output = drained
      .map((item) => item.output.trim())
      .filter(Boolean)
      .join(' ');
    const singleTurn = drained.length === 1 ? drained[0] : undefined;
    const singleWithLang =
      singleTurn?.sourceLang && singleTurn.targetLang
        ? {
            sourceLang: singleTurn.sourceLang,
            targetLang: singleTurn.targetLang,
          }
        : {};
    const singleMeta = singleTurn
      ? {
          ...(singleTurn.avgConfidence !== undefined
            ? { avgConfidence: singleTurn.avgConfidence }
            : {}),
          ...(singleTurn.uncertainSpans && singleTurn.uncertainSpans.length > 0
            ? { uncertainSpans: singleTurn.uncertainSpans }
            : {}),
          ...(singleTurn.speakingRateWpm !== undefined
            ? { speakingRateWpm: singleTurn.speakingRateWpm }
            : {}),
          ...(singleTurn.speakerId ? { speakerId: singleTurn.speakerId } : {}),
          ...(singleTurn.speakerLabel
            ? { speakerLabel: singleTurn.speakerLabel }
            : {}),
          ...(singleTurn.speakerColorIndex !== undefined
            ? { speakerColorIndex: singleTurn.speakerColorIndex }
            : {}),
          ...(singleTurn.speakerVoiceStatus
            ? { speakerVoiceStatus: singleTurn.speakerVoiceStatus }
            : {}),
        }
      : {};
    return { input, output, ...singleWithLang, ...singleMeta };
  }

  discardTurn(turnId = 0): void {
    const id = Number.isFinite(turnId) ? turnId : 0;
    this.turns.delete(id);
  }

  /**
   * Expires a single stale turn ONLY if it still has no translation output,
   * never affecting newer turns that may already be in flight.
   */
  expireStaleInputOnly(turnId: number): boolean {
    if (!Number.isFinite(turnId)) {
      return false;
    }
    const entry = this.turns.get(turnId);
    if (!entry || entry.output.trim()) {
      return false;
    }
    this.turns.delete(turnId);
    return true;
  }

  /**
   * Prunes abandoned input-only entries older than `maxAgeMs` and returns their
   * evicted turn IDs so callers can clean up correlated metadata/audio maps.
   */
  pruneStaleTurnIds(now = Date.now(), maxAgeMs = 25_000): number[] {
    const prunedIds: number[] = [];
    for (const [id, entry] of Array.from(this.turns.entries())) {
      if (!entry.output.trim() && now - entry.updatedAt >= maxAgeMs) {
        this.turns.delete(id);
        prunedIds.push(id);
      }
    }
    return prunedIds;
  }

  /**
   * Prunes abandoned input-only entries older than `maxAgeMs` so an orphaned
   * turnId can never permanently wedge live stall watchdogs or turn resets.
   */
  pruneStaleTurns(now = Date.now(), maxAgeMs = 25_000): number {
    return this.pruneStaleTurnIds(now, maxAgeMs).length;
  }

  interruptTurn(turnId?: number, clearInput = false): void {
    if (typeof turnId === 'number' && !Number.isFinite(turnId)) {
      return;
    }
    const targetId =
      typeof turnId === 'number'
        ? turnId
        : this.turns.keys().next().value;
    if (targetId === undefined) return;
    const entry = this.turns.get(targetId);
    if (!entry) return;
    entry.output = '';
    if (clearInput) {
      entry.input = '';
      entry.provisionalInput = undefined;
    }
    if (!entry.input.trim() && !entry.provisionalInput?.trim() && !entry.output.trim()) {
      this.turns.delete(targetId);
    }
  }

  /**
   * Selects the best turn to show in the live subtitle preview:
   * prefers the oldest turn currently streaming translated output,
   * otherwise shows the newest turn with spoken input (committed or provisional).
   */
  getPreview(): LiveTurnSnapshot | null {
    for (const entry of this.turns.values()) {
      if (entry.output.trim()) {
        return this.toSnapshot(entry);
      }
    }
    let latestWithInput: BufferedLiveTurn | null = null;
    for (const entry of this.turns.values()) {
      if (entry.input.trim() || entry.provisionalInput?.trim()) {
        latestWithInput = entry;
      }
    }
    if (latestWithInput) {
      return this.toSnapshot(latestWithInput);
    }
    return null;
  }

  /**
   * Every in-flight turn with visible content, oldest first. Full-duplex Auto Live can
   * have one turn per partner in flight at once, and each partner pane picks its own.
   */
  getActiveTurns(): LiveTurnSnapshot[] {
    const out: LiveTurnSnapshot[] = [];
    for (const entry of this.turns.values()) {
      if (
        entry.input.trim() ||
        entry.provisionalInput?.trim() ||
        entry.output.trim()
      ) {
        out.push(this.toSnapshot(entry));
      }
    }
    return out;
  }

  drainAll(): BufferedLiveTurn[] {
    const items = Array.from(this.turns.values());
    this.turns.clear();
    return items;
  }

  clear(): void {
    this.turns.clear();
  }
}

const MAX_TURN_AUDIO_CHUNKS = 3600;
// ~50s of 24 kHz mono PCM16, bounding replay-cache memory per live turn.
const MAX_TURN_AUDIO_DECODED_BYTES = 2_400_000;
const turnAudioBytesByMap = new WeakMap<Map<number, string[]>, Map<number, number>>();

function estimateDecodedBase64Bytes(base64: string): number {
  const len = base64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (base64.endsWith('==')) padding = 2;
  else if (base64.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor(len / 4) * 3 - padding);
}

/**
 * Appends a spoken-audio chunk under its own turn id so overlapping full-duplex turns
 * never mix (or wipe) each other's replay audio. Bounded by both chunk count and decoded
 * byte size, keeping the newest tail of very long turns.
 */
export function pushTurnAudioChunk(
  chunksByTurn: Map<number, string[]>,
  turnId: number,
  chunk: string
): void {
  const id = Number.isFinite(turnId) ? turnId : 0;
  let bytesByTurn = turnAudioBytesByMap.get(chunksByTurn);
  if (!bytesByTurn) {
    bytesByTurn = new Map<number, number>();
    turnAudioBytesByMap.set(chunksByTurn, bytesByTurn);
  }
  let chunks = chunksByTurn.get(id);
  if (!chunks) {
    chunks = [];
    chunksByTurn.set(id, chunks);
    bytesByTurn.set(id, 0);
    while (chunksByTurn.size > MAX_BUFFERED_TURNS) {
      const oldestKey = chunksByTurn.keys().next().value;
      if (oldestKey === undefined) break;
      chunksByTurn.delete(oldestKey);
      bytesByTurn.delete(oldestKey);
    }
  }
  const chunkBytes = estimateDecodedBase64Bytes(chunk);
  if (chunkBytes > MAX_TURN_AUDIO_DECODED_BYTES) return;
  chunks.push(chunk);
  let totalBytes = (bytesByTurn.get(id) ?? 0) + chunkBytes;
  bytesByTurn.set(id, totalBytes);
  while (
    (chunks.length > MAX_TURN_AUDIO_CHUNKS ||
      totalBytes > MAX_TURN_AUDIO_DECODED_BYTES) &&
    chunks.length > 1
  ) {
    const removed = chunks.shift()!;
    totalBytes = Math.max(0, totalBytes - estimateDecodedBase64Bytes(removed));
  }
  bytesByTurn.set(id, totalBytes);
}

/**
 * Removes and returns one turn's audio chunks, or every buffered chunk (in arrival
 * order across turns) when no turn id is given.
 */
export function takeTurnAudioChunks(
  chunksByTurn: Map<number, string[]>,
  turnId?: number
): string[] {
  const bytesByTurn = turnAudioBytesByMap.get(chunksByTurn);
  if (typeof turnId === 'number') {
    const id = Number.isFinite(turnId) ? turnId : 0;
    const chunks = chunksByTurn.get(id) ?? [];
    chunksByTurn.delete(id);
    bytesByTurn?.delete(id);
    return chunks;
  }
  const all: string[] = [];
  for (const chunks of chunksByTurn.values()) {
    all.push(...chunks);
  }
  chunksByTurn.clear();
  bytesByTurn?.clear();
  return all.slice(0, MAX_TURN_AUDIO_CHUNKS);
}
