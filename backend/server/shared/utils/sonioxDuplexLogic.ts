import type {
  LanguageCode,
  LiveDirection,
  LivePausePacing,
  PartnerLanguage,
} from '../types/translator.ts';
import { calibrateTokenConfidence } from './confidenceCalibration.ts';
import {
  SonioxAutoTurnCoalescer,
  SonioxLiveTurnAssembler,
  type AutoTurnCoalesceTuning,
  type CompletedSonioxTurn,
  type SonioxStreamMessage,
  type SonioxStreamToken,
} from './sonioxLiveLogic.ts';

/**
 * Full-duplex Auto Live building blocks for the Soniox bridge:
 *
 * - `SonioxLanguageLaneRouter` splits one Soniox token stream into per-language lanes
 *   (Thai vs. partner language) so two people talking over each other in different
 *   languages each get their own captions, turns and translations instead of one
 *   garbled mixed-language turn.
 * - `SpokenOutputEchoTracker` remembers which translations are currently coming out
 *   of the speaker so the microphone can stay open during playback while leaked
 *   loudspeaker echo is recognised and dropped server-side.
 * - `SpokenAudioTurnSequencer` lets several turns translate in parallel while their
 *   spoken audio still plays strictly one-after-another (never overlapping voices).
 */

export type SonioxLaneId = 'th' | 'partner' | 'all';
type SpeechLaneId = Exclude<SonioxLaneId, 'all'>;

/** A lane with finalized text that went quiet while the other lane keeps talking flushes after this. */
export const LANE_IDLE_FLUSH_MS = 1500;
/** A lane with any pending text (including a dangling provisional token) flushes during cross-talk after this. */
export const LANE_STALE_CROSS_TALK_FLUSH_MS = 8_000;
/** An idle Auto Live lane with open pending text expires after this silence gap. */
export const LANE_IDLE_STALE_EXPIRY_MS = 12_000;
/** The other lane counts as "still talking" if it produced tokens this recently. */
export const LANE_OTHER_ACTIVE_WINDOW_MS = 700;
/** Held (echo-risk) captions are released early once this many compact chars clearly differ from playback. */
export const ECHO_RELEASE_MIN_CHARS = 10;
/** Thai chars are full syllables/words: 6 Thai chars is already 2+ words, so release promptly. */
export const ECHO_RELEASE_MIN_CHARS_TH = 6;
export const ECHO_RELEASE_MAX_SCORE = 0.3;
/** A held turn whose text overlaps recent playback at least this much is dropped as speaker echo. */
export const ECHO_DROP_MIN_SCORE = 0.55;
/** Garbled AEC echo inside an echo-risk window scores lower on trigrams and lower on ASR confidence. */
export const ECHO_LOW_CONF_DROP_MIN_SCORE = 0.3;
export const ECHO_LOW_CONF_MAX_CONFIDENCE = 0.62;

const DEFAULT_NETWORK_LEAD_MS = 250;
const ECHO_TAIL_SCALE_BASE_MS = 1800;
const DEFAULT_CONFIRMED_PROVISIONAL_TAIL_MS = 1100;
const DEFAULT_CONFIRMED_FINAL_TAIL_MS = 1550;
const DEFAULT_CANCELLED_TAIL_MS = 350;
const DEFAULT_RETENTION_MS = 20_000;
const DEFAULT_CLIENT_HARDWARE_TAIL_MS = 200;
const MIN_CLIENT_HARDWARE_TAIL_MS = 80;
const MAX_CLIENT_HARDWARE_TAIL_MS = 600;
const ECHO_LOW_CONFIDENCE_MAX = 0.72;
const ECHO_CONTRIBUTING_MIN_SCORE = 0.4;
const ECHO_LOW_CONF_SUFFIX_WINDOW_MS = 400;
const ECHO_QUESTION_REPLY_MIN_DELAY_MS = 500;
const ECHO_QUESTION_INITIAL_MAX_RATIO = 0.85;
const ECHO_QUESTION_MAX_LENGTH_RATIO = 0.55;
const ECHO_NON_EDGE_LENGTH_RATIO = 0.5;
const RETENTION_MAX_ENTRY_COUNT = 32;
const RETENTION_TARGET_ENTRY_COUNT = 24;

const LATIN_LETTER_RE = /[A-Za-zÄÖÜÕäöüõŠŽšž]/;
const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;
const BRIDGE_BLOCKED_QUICK_REPLY_RE =
  /^(?:yes|yeah|yep|yup|no|nope|sure|thanks|sorry|hello|hi|hey|bye|really|wait|what|fine|good|great|nice|ja|jah|jaa|ei|okei|aitäh|tänan|tere|tsau|hea)$/i;
const BRIDGE_BLOCKED_FUNCTION_WORD_RE =
  /^(?:i|you|we|they|he|she|it|the|a|an|is|are|was|were|am|do|does|did|can|will|would|should|have|has|had|let|want|to|for|with|from|this|that|what|where|when|why|how|and|but|or|if|so|not|my|your|our|ma|sa|ta|me|te|nad|on|ei|kas|kui|et|ja|või|aga|see|seda|mul|sul)$/i;
const CROSS_LANE_ECHO_DROP_MIN_SCORE = 0.85;
const SHORT_QUICK_REPLY_RE =
  /^(?:yes|yeah|yep|yup|no|nope|ok|okay|sure|thanks|thank\s+you|sorry|hello|hi|hey|bye|fine|good|great|nice|right|true|wait|really|ใช่|ใช่เลย|ไม่ใช่|ไม่|ได้|ได้เลย|โอเค|โอเคเลย|ขอบคุณ|ขอบคุณนะ|ขอบคุณครับ|ขอบคุณค่ะ|ขอบคุณนะครับ|ขอบคุณนะคะ|ขอโทษ|อร่อย|อร่อยมาก|จริงเหรอ|ครับ|ค่ะ|คะ|จ้า|จ๊ะ|เปล่า|ป่าว|ไม่เป็นไร|ไม่เป็นไรครับ|ไม่เป็นไรค่ะ|แป๊บ|แป๊บนึง|เดี๋ยว|เดี๋ยวนะ|ไปกัน|ไปเลย|มาแล้ว|เอา|ไม่เอา|อันนี้|ตรงนี้|ที่ไหน|อะไร|อะไรนะ|ทำไม|เมื่อไหร่|เท่าไหร่|กี่โมง|หิว|หิวแล้ว|อิ่ม|ร้อน|หนาว|เหนื่อย|ง่วง|รักนะ|คิดถึง|ไม่รู้|รู้แล้ว|เข้าใจ|ดี|ดีมาก|สวย|น่ารัก|เก่ง|เผ็ด|หวาน|เค็ม|เปรี้ยว|จริง|จริงดิ|จริงอ่ะ|เหรอ|ไปไหม|ไปมั้ย|เอาไหม|เอามั้ย|สวัสดี|สวัสดีครับ|สวัสดีค่ะ|ได้ครับ|ได้ค่ะ|เดี๋ยวนะ|ป่ะ|ปะ|ได้ไหม|ถูกต้อง|ja|jah|jaa|ei|okei|aitäh|tänan|hea|väga\s+hea|mis|kus|kes|oota|palun|halba|mhm|noh)[.!?？]*$/i;

const BRIDGE_BLOCKED_THAI_REPLY_OR_CLAUSE_RE =
  /^(?:ใช่|ใช่เลย|ไม่ใช่|ไม่|ได้|ได้เลย|โอเค|ครับ|ค่ะ|คะ|นะครับ|นะคะ|นะ|สวัสดี|ขอบคุณ|ขอบคุณนะ|ขอโทษ|จริงเหรอ|เดี๋ยว|แล้ว|แต่|เพราะ|ถ้า|คือ|ไป|มา|กิน|ข้าว|กัน|ดู|ทำ|เอา|อยู่|มี|เป็น|จะ|ให้|อยาก|ต้อง|ว่า|ที่|ของ|กับ|และ|หรือ|ยัง|กำลัง|ผม|ฉัน|เค้า|เธอ|เรา|เขา|พี่|หนู|คุณ|มัน|นี่|นั่น|อันนี้|วันนี้|พรุ่งนี้|เมื่อวาน)$|(?:ครับ|ค่ะ|คะ|นะครับ|นะคะ|นะ|ไหม|มั้ย|เหรอ|หรือเปล่า|ป่าว|หรือยัง|รึยัง|เลย|จัง|สิ|เถอะ)$/;

const ECHO_OSCILLATION_WINDOW_MS = 8_000;
const ECHO_OSCILLATION_MIN_CONTAINMENT = 0.65;
const ECHO_OSCILLATION_MIN_REVERSE_CONTAINMENT = 0.7;
const ECHO_EXACT_SHORT_OUTPUT_TAIL_MS = 650;
const ECHO_EXACT_SHORT_OSCILLATION_WINDOW_MS = 2_000;

/**
 * Returns true when a Soniox token carries an explicit third-language tag outside
 * the strict two-language allowlist `{ 'th', partnerLang }`. Enforced regardless
 * of token confidence (even when confidence is missing or >= 0.65) so ambient
 * third-language speech can never enter a Thai + EN/ET session. Preserves the
 * documented Estonian `fi`/`en` Latin exemption and never drops Thai Unicode script.
 */
export function isStrayThirdLanguageNoiseToken(
  tok: SonioxStreamToken,
  partnerLang: PartnerLanguage
): boolean {
  const text = typeof tok.text === 'string' ? tok.text : '';
  if (!text || text === '<end>' || text === '<fin>') return false;
  if (tok.translation_status === 'translation') return false;
  // Never drop Thai Unicode script
  if (THAI_CHAR_RE.test(text)) return false;

  const lang = (tok.language || tok.source_language || '')
    .trim()
    .toLowerCase()
    .slice(0, 2);
  if (!lang || lang === 'th' || lang === partnerLang) {
    return false;
  }
  if (partnerLang === 'et') {
    const hasNonLatinLetter = /\p{L}/u.test(
      text.replace(/\p{Script=Latin}+/gu, '')
    );
    // Truly foreign scripts (Cyrillic/Arabic/CJK/etc.) remain stray noise even
    // at high token confidence or if mis-tagged `en`/`fi`.
    if (hasNonLatinLetter) return true;
    // Estonian speakers routinely mix English brands/loanwords (Bolt, Wi-Fi,
    // check-in) and Soniox's low-resource LID often tags Estonian words as
    // Finnish. Keep those Latin-script tokens on the Estonian side.
    if (lang === 'en') return false;
    if (lang === 'fi' && LATIN_LETTER_RE.test(text)) return false;
  }
  return true;
}

/**
 * Detects consecutive-turn echo oscillation (`prevOutputText` -> loudspeaker ->
 * `nextInputText` leaking back into the mic within `8s`) so the server can break
 * self-translation feedback loops and emit an `echo_leak` health event.
 */
export function detectEchoOscillation(
  prevOutputText: string,
  nextInputText: string,
  elapsedMs: number
): boolean {
  if (
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    elapsedMs > ECHO_OSCILLATION_WINDOW_MS
  ) {
    return false;
  }
  const trimmedNext = nextInputText.trim();
  const trimmedPrev = prevOutputText.trim();
  if (!trimmedNext || !trimmedPrev) return false;

  const compactNext = normalizeForEchoCompare(trimmedNext);
  const compactPrev = normalizeForEchoCompare(trimmedPrev);
  if (!compactNext || !compactPrev) return false;

  // Exact normalized match of the entire just-spoken short output is speaker
  // feedback (e.g. "โอเค" -> echo -> "โอเค"), never a protected quick reply —
  // but only inside the tight acoustic feedback window so a genuine human quick
  // reply 2.5-8s later still passes.
  const isShortQuickReply = SHORT_QUICK_REPLY_RE.test(trimmedNext);
  if (compactNext === compactPrev) {
    return (
      !isShortQuickReply ||
      elapsedMs <= ECHO_EXACT_SHORT_OSCILLATION_WINDOW_MS
    );
  }
  if (isShortQuickReply) return false;
  if (compactNext.length < 4 || compactPrev.length < 4) return false;

  const forward = computeEchoContainment(trimmedNext, trimmedPrev);
  if (forward >= ECHO_OSCILLATION_MIN_CONTAINMENT) {
    return true;
  }
  if (compactPrev.length >= 6) {
    const reverse = computeEchoContainment(trimmedPrev, trimmedNext);
    if (reverse >= ECHO_OSCILLATION_MIN_REVERSE_CONTAINMENT) {
      return true;
    }
  }
  return false;
}

export function resolveOutputLane(targetLang: LanguageCode): SpeechLaneId {
  return targetLang === 'th' ? 'th' : 'partner';
}

/**
 * Lane mode is only meaningful in hands-free bidirectional Auto Live, where both
 * partners share one microphone and may speak at the same time.
 */
export function shouldUseLanguageLanes(params: {
  direction: LiveDirection;
  turnMode: 'manual' | 'auto';
}): boolean {
  return params.direction === 'auto' && params.turnMode === 'auto';
}

/**
 * Classifies one Soniox token into the Thai or partner-language lane. Soniox's
 * per-token language tag wins (so a Thai speaker's Latin-script "OK" stays in the Thai
 * lane); script detection is the fallback for untagged or third-language guesses.
 * Returns `null` for language-neutral tokens (spaces, punctuation, digits).
 */
export function classifySonioxTokenLane(
  tok: SonioxStreamToken,
  partnerLang: PartnerLanguage
): SpeechLaneId | null {
  const text = typeof tok.text === 'string' ? tok.text : '';
  const lang = (tok.language || tok.source_language || '')
    .trim()
    .toLowerCase()
    .slice(0, 2);
  const hasThai = THAI_CHAR_RE.test(text);
  const hasLatin = LATIN_LETTER_RE.test(text);
  const hasExplicitLang = lang.length >= 2;
  const partnerLatinExempt =
    partnerLang === 'et' &&
    (lang === 'en' || lang === 'fi') &&
    hasLatin &&
    !hasThai;
  const tagLane: SpeechLaneId | null =
    lang === 'th'
      ? 'th'
      : lang === partnerLang || partnerLatinExempt
      ? 'partner'
      : null;

  // Punctuation/digits: follow an explicit Soniox language tag if present, else stay neutral
  if (!hasThai && !hasLatin) return text.trim() ? tagLane : null;

  // Pure Thai Unicode script is unambiguous even when Soniox streaming LID lags by 1 token
  if (hasThai && !hasLatin) return 'th';
  if (tagLane) return tagLane;
  if (hasThai) return 'th';
  // Explicit third-language tags (vi/id/ms/tl/lo/km/my/etc.) are never coerced into
  // the partner lane; only untagged Latin tokens fall back to `partner`.
  if (hasExplicitLang) return null;
  return 'partner';
}

// ---------------------------------------------------------------------------
// Echo comparison helpers
// ---------------------------------------------------------------------------

export function normalizeForEchoCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/เค้า/g, 'เขา')
    .replace(/มั้ย/g, 'ไหม')
    .replace(/คับ/g, 'ครับ')
    .replace(/อ่ะ/g, 'อะ')
    .replace(/ป่าว/g, 'เปล่า')
    .replace(/รึ/g, 'หรือ')
    .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

function extractNormalizedWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B]/g, "'")
    // Split unspaced Thai <-> Latin/digit boundaries so loanwords like "เรียกGrabนะ" match "Grab"
    .replace(/([\u0E00-\u0E7F])([a-z0-9])/g, '$1 $2')
    .replace(/([a-z0-9])([\u0E00-\u0E7F])/g, '$1 $2')
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, ' ')
    .replace(/(^|\s)'+|'+(\s|$)/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Fraction (0..1) of the incoming transcript's character trigrams that also occur in
 * the reference (what the speaker just played). Works for unspaced Thai and for
 * Latin-script languages, and tolerates small ASR spelling drift on echoed audio.
 * For short single-word Latin inputs (<= 5 chars, e.g. "no", "ok", "yes", "sure"),
 * uses whole-word matching so words like "no" never match inside "know".
 */
export function computeEchoContainment(input: string, reference: string): number {
  const a = normalizeForEchoCompare(input);
  const b = normalizeForEchoCompare(reference);
  if (!a || !b) return 0;
  if (!THAI_CHAR_RE.test(input)) {
    const inWords = extractNormalizedWords(input);
    if (a.length < 3 || (inWords.length === 1 && a.length <= 5)) {
      if (inWords.length === 0) return 0;
      const refWordSet = new Set(extractNormalizedWords(reference));
      const matched = inWords.filter((w) => refWordSet.has(w)).length;
      return matched / inWords.length;
    }
  }
  if (a.length < 3) {
    // 2-code-unit Thai words ("มา", "ดี", "นะ") only match exact outputs or trailing particle echoes,
    // never arbitrary inner substrings like "มา" inside "ขอบคุณมาก" or "ดี" inside "สวัสดี".
    return b === a || b.endsWith(a) ? 1 : 0;
  }
  const refGrams = new Set<string>();
  for (let i = 0; i + 3 <= b.length; i++) {
    refGrams.add(b.slice(i, i + 3));
  }
  let hits = 0;
  let total = 0;
  for (let i = 0; i + 3 <= a.length; i++) {
    total += 1;
    if (refGrams.has(a.slice(i, i + 3))) hits += 1;
  }
  return total > 0 ? hits / total : 0;
}

export interface EchoGuard {
  /** True while translated speech in this lane's language may still be leaking into the mic. */
  isEchoRisk: (
    lane: SonioxLaneId,
    now: number,
    hadProvisionalActivity?: boolean
  ) => boolean;
  /** True while an overlapping voiced output in this lane has not received its output transcript yet. */
  hasUnpopulatedAudio?: (lane: SonioxLaneId, sinceMs: number) => boolean;
  /** Overlap score of `text` against playback in this lane's language heard since `sinceMs`. */
  echoScore: (lane: SonioxLaneId, text: string, sinceMs: number) => number;
  /** Optional refined drop decision accounting for confirmed playback end, confidence, and short question replies. */
  shouldDropAsEcho?: (
    lane: SonioxLaneId,
    text: string,
    sinceMs: number,
    hadProvisionalActivity?: boolean,
    untilMs?: number,
    avgConfidence?: number,
    confidenceIsCalibrated?: boolean
  ) => boolean;
  /** Optional high-precision check for mixed-script loanwords leaking across lanes (e.g. "Starbucks" inside Thai playback). */
  shouldDropCrossLaneEcho?: (
    lane: SonioxLaneId,
    text: string,
    sinceMs: number,
    hadProvisionalActivity?: boolean,
    untilMs?: number
  ) => boolean;
}

interface SpokenOutputEntry {
  turnId: number;
  lane: SpeechLaneId;
  text: string;
  hasAudio: boolean;
  emitOrder: number;
  durationMs: number;
  firstAudioAt: number;
  playbackEndAt: number;
  clientEndedConfirmed: boolean;
  cancelled: boolean;
}

export interface SpokenOutputEchoTrackerOptions {
  now?: () => number;
  partnerLang?: PartnerLanguage;
  /** Estimated network + client jitter-buffer delay before emitted audio is audible. */
  networkLeadMs?: number;
  /** Fallback room reverb + Soniox ASR latency when client end timestamp hasn't arrived yet. */
  tailMs?: number;
  /** Minimum similarity score required to drop a normal-confidence transcript as speaker echo. */
  dropMinScore?: number;
  /** Tighter tail once client confirms speaker ended and provisional onset timing is available. */
  confirmedProvisionalTailMs?: number;
  /** Tail once client confirms speaker ended without prior provisional onset timing. */
  confirmedFinalTailMs?: number;
  /** Brief residual decay window after explicit user Reply Now cancellation. */
  cancelledTailMs?: number;
  retentionMs?: number;
}

const QUESTION_ENDING_RE =
  /(?:[?？]|(?:ไหม|มั้ย|เหรอ|หรือเปล่า|ป่าว|หรือยัง|รึยัง)\s*(?:(?:คะ|ค่ะ|ครับ|คับ|นะ|นะคะ|นะครับ|จ๊ะ|จ้ะ|จ๋า|ล่ะ|หล่ะ|เนอะ|เนาะ)\s*)*[.!?？]*)$/;

const THAI_QUESTION_PARTICLE_END_RE =
  /(?:ไหม|มั้ย|เหรอ|หรือเปล่า|ป่าว|หรือยัง|รึยัง)\s*(?:(?:คะ|ค่ะ|ครับ|คับ|นะ|นะคะ|นะครับ|จ๊ะ|จ้ะ|จ๋า|ล่ะ|หล่ะ|เนอะ|เนาะ)\s*)*[.!?？]*$/;

function isGarbledLowConfidenceEcho(
  calibratedConf: number | undefined,
  score: number,
  compactInputLength: number
): boolean {
  return (
    calibratedConf !== undefined &&
    calibratedConf < ECHO_LOW_CONF_MAX_CONFIDENCE &&
    score >= ECHO_LOW_CONF_DROP_MIN_SCORE &&
    compactInputLength >= 3
  );
}

function isProtectedQuickReply(
  trimmedText: string,
  compactInput: string,
  activeMatched: SpokenOutputEntry[],
  allEndedBeforeSpeech: boolean,
  isLowConfidence: boolean,
  sinceMs: number
): boolean {
  if (!SHORT_QUICK_REPLY_RE.test(trimmedText) || compactInput.length === 0) {
    return false;
  }
  // A quick reply that is an exact normalized copy of the entire just-played
  // short output inside the acoustic tail is speaker feedback, not a listener reply.
  const isExactShortOutputEcho = activeMatched.some((entry) => {
    const compactRef = normalizeForEchoCompare(entry.text.trim());
    return (
      compactRef.length > 0 &&
      compactRef === compactInput &&
      sinceMs <= entry.playbackEndAt + ECHO_EXACT_SHORT_OUTPUT_TAIL_MS
    );
  });
  if (isExactShortOutputEcho) return false;
  if (allEndedBeforeSpeech) {
    const isLowConfImmediateSuffixLeak =
      isLowConfidence &&
      activeMatched.some((entry) => {
        const compactRef = normalizeForEchoCompare(entry.text);
        return (
          Boolean(compactRef) &&
          compactRef.endsWith(compactInput) &&
          sinceMs <= entry.playbackEndAt + ECHO_LOW_CONF_SUFFIX_WINDOW_MS
        );
      });
    if (!isLowConfImmediateSuffixLeak) {
      return true;
    }
  }
  const isNonEdgeInMuchLongerOutput = activeMatched.every((entry) => {
    const compactRef = normalizeForEchoCompare(entry.text);
    if (!compactRef) return true;
    return (
      compactInput.length < compactRef.length * ECHO_NON_EDGE_LENGTH_RATIO &&
      !compactRef.startsWith(compactInput) &&
      !compactRef.endsWith(compactInput)
    );
  });
  return isNonEdgeInMuchLongerOutput;
}

function isProtectedQuestionReply(
  trimmedText: string,
  compactInput: string,
  activeMatched: SpokenOutputEntry[],
  allEndedBeforeSpeech: boolean,
  isLowConfidence: boolean,
  sinceMs: number
): boolean {
  if (!allEndedBeforeSpeech) return false;
  return (
    compactInput.length > 0 &&
    activeMatched.every((entry) => {
      const trimmedRef = entry.text.trim();
      if (!QUESTION_ENDING_RE.test(trimmedRef)) return false;
      const compactRef = normalizeForEchoCompare(trimmedRef);
      if (!compactRef) return false;
      if (
        compactInput.length <
          compactRef.length * ECHO_QUESTION_INITIAL_MAX_RATIO &&
        !compactRef.endsWith(compactInput)
      ) {
        return true;
      }
      // In English/Estonian questions ("Do you want coffee?"), the target noun sits
      // at the end of the sentence (unlike Thai "...ไหม"). A short non-question answer
      // >= 500ms after confirmed playback end with normal confidence is a real reply.
      return (
        /[?？]$/.test(trimmedRef) &&
        !THAI_QUESTION_PARTICLE_END_RE.test(trimmedText) &&
        !isLowConfidence &&
        sinceMs >= entry.playbackEndAt + ECHO_QUESTION_REPLY_MIN_DELAY_MS &&
        compactInput.length < compactRef.length * ECHO_QUESTION_MAX_LENGTH_RATIO
      );
    })
  );
}

/**
 * Tracks translated speech the bridge has sent to the client's speaker, estimating when
 * it is audible (and refining with actual client playback start/end & Reply Now events),
 * so echo of that speech re-entering the open mic can be recognised without swallowing
 * quick real replies.
 */
export class SpokenOutputEchoTracker implements EchoGuard {
  private readonly now: () => number;
  private readonly partnerLang: PartnerLanguage;
  private readonly networkLeadMs: number;
  private tailMs: number;
  private dropMinScore: number;
  private readonly confirmedProvisionalTailMs: number;
  private readonly confirmedFinalTailMs: number;
  private readonly cancelledTailMs: number;
  private readonly retentionMs: number;
  private readonly entries = new Map<number, SpokenOutputEntry>();
  private audioEmitSeq = 0;
  private playbackCursor = 0;
  private clientHardwareTailMs = DEFAULT_CLIENT_HARDWARE_TAIL_MS;

  constructor(options: SpokenOutputEchoTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.partnerLang = options.partnerLang ?? 'en';
    this.networkLeadMs = options.networkLeadMs ?? DEFAULT_NETWORK_LEAD_MS;
    this.tailMs = options.tailMs ?? ECHO_TAIL_SCALE_BASE_MS;
    this.dropMinScore = options.dropMinScore ?? ECHO_DROP_MIN_SCORE;
    this.confirmedProvisionalTailMs =
      options.confirmedProvisionalTailMs ?? DEFAULT_CONFIRMED_PROVISIONAL_TAIL_MS;
    this.confirmedFinalTailMs =
      options.confirmedFinalTailMs ?? DEFAULT_CONFIRMED_FINAL_TAIL_MS;
    this.cancelledTailMs = options.cancelledTailMs ?? DEFAULT_CANCELLED_TAIL_MS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
  }

  updateTuning(tuning: { tailMs?: number; dropMinScore?: number }): void {
    if (
      typeof tuning.tailMs === 'number' &&
      Number.isFinite(tuning.tailMs) &&
      tuning.tailMs >= 0
    ) {
      this.tailMs = Math.round(tuning.tailMs);
    }
    if (
      typeof tuning.dropMinScore === 'number' &&
      Number.isFinite(tuning.dropMinScore) &&
      tuning.dropMinScore >= 0
    ) {
      this.dropMinScore = Math.max(0.05, Math.min(1, tuning.dropMinScore));
    }
  }

  detectEchoOscillation(
    prevOutputText: string,
    nextInputText: string,
    elapsedMs: number
  ): boolean {
    return detectEchoOscillation(prevOutputText, nextInputText, elapsedMs);
  }

  private getOrCreate(turnId: number, lane: SpeechLaneId): SpokenOutputEntry {
    let entry = this.entries.get(turnId);
    if (!entry) {
      entry = {
        turnId,
        lane,
        text: '',
        hasAudio: false,
        emitOrder: 0,
        durationMs: 0,
        firstAudioAt: 0,
        playbackEndAt: 0,
        clientEndedConfirmed: false,
        cancelled: false,
      };
      this.entries.set(turnId, entry);
    }
    entry.lane = lane;
    return entry;
  }

  private effectiveTailMs(
    entry: SpokenOutputEntry,
    hadProvisionalActivity = false
  ): number {
    if (entry.cancelled) {
      return Math.min(this.tailMs, this.cancelledTailMs);
    }
    if (entry.clientEndedConfirmed) {
      const baseConfirmed = hadProvisionalActivity
        ? this.confirmedProvisionalTailMs
        : this.confirmedFinalTailMs;
      if (this.tailMs > ECHO_TAIL_SCALE_BASE_MS) {
        return Math.min(
          this.tailMs,
          Math.round(baseConfirmed * (this.tailMs / ECHO_TAIL_SCALE_BASE_MS))
        );
      }
      return Math.min(this.tailMs, baseConfirmed);
    }
    return this.tailMs;
  }

  noteOutputText(turnId: number, lane: SpeechLaneId, text: string): void {
    if (!text) return;
    this.prune(this.now());
    const entry = this.getOrCreate(turnId, lane);
    entry.text += text;
  }

  replaceOutputText(turnId: number, lane: SpeechLaneId, text: string): void {
    if (!text) return;
    this.prune(this.now());
    const entry = this.getOrCreate(turnId, lane);
    entry.text = text;
  }

  noteAudioEmitted(turnId: number, lane: SpeechLaneId, durationMs: number): void {
    const now = this.now();
    this.prune(now);
    const entry = this.getOrCreate(turnId, lane);
    const leadMs = Math.max(this.networkLeadMs, this.clientHardwareTailMs);
    const startAt = Math.max(this.playbackCursor, now + leadMs);
    const safeDuration = Math.max(0, durationMs);
    if (!entry.hasAudio) {
      entry.hasAudio = true;
      entry.emitOrder = ++this.audioEmitSeq;
      // If an earlier turn is still playing on the speaker, do not mark this queued turn
      // as audible until it is actually scheduled to begin playing (minus lead margin).
      entry.firstAudioAt = Math.max(now, startAt - leadMs);
    }
    entry.durationMs += safeDuration;
    entry.clientEndedConfirmed = false;
    entry.cancelled = false;
    this.playbackCursor = startAt + safeDuration;
    entry.playbackEndAt = this.playbackCursor;
  }

  /**
   * Syncs actual client playback start & device DAC/Bluetooth latency so high-latency
   * Bluetooth speakers extend the echo window accurately.
   */
  noteClientPlaybackStarted(params: {
    turnId?: number;
    remainingMs?: number;
    hardwareTailMs?: number;
    startsInMs?: number;
  }): void {
    const now = this.now();
    if (
      typeof params.hardwareTailMs === 'number' &&
      Number.isFinite(params.hardwareTailMs)
    ) {
      this.clientHardwareTailMs = Math.max(
        MIN_CLIENT_HARDWARE_TAIL_MS,
        Math.min(MAX_CLIENT_HARDWARE_TAIL_MS, Math.round(params.hardwareTailMs))
      );
    }

    let target: SpokenOutputEntry | undefined;
    if (typeof params.turnId === 'number') {
      target = this.entries.get(params.turnId);
    }
    if (!target) {
      for (const entry of this.entries.values()) {
        if (entry.hasAudio && !entry.clientEndedConfirmed && !entry.cancelled) {
          target = entry;
        }
      }
    }
    if (!target || !target.hasAudio) return;

    const startsInMs =
      typeof params.startsInMs === 'number' &&
      Number.isFinite(params.startsInMs) &&
      params.startsInMs > 0
        ? params.startsInMs
        : 0;
    const audibleAt = now + startsInMs;
    target.firstAudioAt =
      target.firstAudioAt > 0
        ? Math.min(target.firstAudioAt, audibleAt)
        : audibleAt;
    target.clientEndedConfirmed = false;
    target.cancelled = false;
    if (
      typeof params.remainingMs === 'number' &&
      Number.isFinite(params.remainingMs) &&
      params.remainingMs > 0
    ) {
      const candidateEnd = now + params.remainingMs + this.clientHardwareTailMs;
      if (candidateEnd > target.playbackEndAt) {
        target.playbackEndAt = candidateEnd;
      }
      if (target.playbackEndAt > this.playbackCursor) {
        this.playbackCursor = target.playbackEndAt;
      }
    }
  }

  /**
   * Syncs actual client playback end (+ OS/Bluetooth hardware drain tail) so the server
   * locks onto exact speaker silence instead of relying solely on a conservative guess.
   */
  noteClientPlaybackEnded(params: {
    turnId?: number;
    hardwareTailMs?: number;
  } = {}): void {
    const now = this.now();
    const hwTail =
      typeof params.hardwareTailMs === 'number' &&
      Number.isFinite(params.hardwareTailMs)
        ? Math.max(
            MIN_CLIENT_HARDWARE_TAIL_MS,
            Math.min(MAX_CLIENT_HARDWARE_TAIL_MS, Math.round(params.hardwareTailMs))
          )
        : this.clientHardwareTailMs;
    this.clientHardwareTailMs = hwTail;
    const actualEndAt = now + hwTail;

    if (typeof params.turnId === 'number') {
      const exact = this.entries.get(params.turnId);
      if (exact?.hasAudio) {
        exact.playbackEndAt = actualEndAt;
        exact.clientEndedConfirmed = true;
        // Confirm strictly earlier audio turns in actual emission order — never by numeric
        // turnId, since out-of-order parallel translations can emit Turn 2 before Turn 1.
        for (const entry of this.entries.values()) {
          if (
            entry.hasAudio &&
            !entry.clientEndedConfirmed &&
            entry.emitOrder > 0 &&
            entry.emitOrder < exact.emitOrder
          ) {
            entry.playbackEndAt = Math.min(entry.playbackEndAt, actualEndAt);
            entry.clientEndedConfirmed = true;
          }
        }
        // Reflow any later queued turns if this turn ended later than originally estimated,
        // so queued turns keep accurate start/end echo windows instead of expiring in the past.
        const laterQueued = Array.from(this.entries.values())
          .filter(
            (entry) =>
              entry.hasAudio &&
              !entry.clientEndedConfirmed &&
              !entry.cancelled &&
              entry.emitOrder > exact.emitOrder
          )
          .sort((a, b) => a.emitOrder - b.emitOrder);
        let reflowCursor = actualEndAt;
        const leadMs = Math.max(this.networkLeadMs, this.clientHardwareTailMs);
        for (const entry of laterQueued) {
          const earliestStart = Math.max(entry.firstAudioAt, reflowCursor - leadMs);
          entry.firstAudioAt = earliestStart;
          const minEnd = reflowCursor + Math.max(0, entry.durationMs);
          if (minEnd > entry.playbackEndAt) {
            entry.playbackEndAt = minEnd;
          }
          reflowCursor = Math.max(reflowCursor, entry.playbackEndAt);
        }
      }
    } else {
      for (const entry of this.entries.values()) {
        if (
          entry.hasAudio &&
          !entry.clientEndedConfirmed &&
          entry.firstAudioAt <= now
        ) {
          entry.playbackEndAt = Math.min(entry.playbackEndAt, actualEndAt);
          entry.clientEndedConfirmed = true;
        }
      }
    }

    let maxRemainingActiveEnd = 0;
    for (const entry of this.entries.values()) {
      if (entry.hasAudio && !entry.clientEndedConfirmed && !entry.cancelled) {
        if (entry.playbackEndAt > maxRemainingActiveEnd) {
          maxRemainingActiveEnd = entry.playbackEndAt;
        }
      }
    }
    this.playbackCursor =
      maxRemainingActiveEnd > 0
        ? Math.max(maxRemainingActiveEnd, actualEndAt)
        : Math.min(this.playbackCursor, actualEndAt);
    this.prune(now);
  }

  /**
   * Immediately collapses active echo windows when the user taps "Reply Now" to
   * cancel speaker playback so their immediate reply is not held or dropped as echo.
   */
  notePlaybackCancelled(): void {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.hasAudio && entry.playbackEndAt + this.tailMs >= now) {
        if (entry.playbackEndAt > now) {
          entry.playbackEndAt = now;
        }
        entry.clientEndedConfirmed = true;
        entry.cancelled = true;
      }
    }
    this.playbackCursor = Math.min(this.playbackCursor, now);
  }

  private matchesLane(entry: SpokenOutputEntry, lane: SonioxLaneId): boolean {
    return lane === 'all' || entry.lane === lane;
  }

  isEchoRisk(
    lane: SonioxLaneId,
    now: number,
    hadProvisionalActivity = false
  ): boolean {
    for (const entry of this.entries.values()) {
      if (
        entry.hasAudio &&
        this.matchesLane(entry, lane) &&
        now >= entry.firstAudioAt &&
        now <= entry.playbackEndAt + this.effectiveTailMs(entry, hadProvisionalActivity)
      ) {
        return true;
      }
    }
    return false;
  }

  hasUnpopulatedAudio(lane: SonioxLaneId, sinceMs: number): boolean {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (
        entry.hasAudio &&
        !entry.text.trim() &&
        this.matchesLane(entry, lane) &&
        entry.firstAudioAt <= now &&
        entry.playbackEndAt + this.effectiveTailMs(entry, false) >= sinceMs
      ) {
        return true;
      }
    }
    return false;
  }

  private getOverlappingEntries(
    lane: SonioxLaneId,
    sinceMs: number,
    hadProvisionalActivity = false,
    untilMs?: number
  ): SpokenOutputEntry[] {
    const upperMs = untilMs ?? this.now();
    const matched: SpokenOutputEntry[] = [];
    for (const entry of this.entries.values()) {
      if (
        entry.hasAudio &&
        entry.text &&
        this.matchesLane(entry, lane) &&
        entry.firstAudioAt <= upperMs &&
        entry.playbackEndAt + this.effectiveTailMs(entry, hadProvisionalActivity) >=
          sinceMs
      ) {
        matched.push(entry);
      }
    }
    return matched;
  }

  echoScore(lane: SonioxLaneId, text: string, sinceMs: number): number {
    const matched = this.getOverlappingEntries(lane, sinceMs, false);
    if (matched.length === 0) return 0;
    return computeEchoContainment(
      text,
      matched.map((entry) => entry.text).join(' ')
    );
  }

  shouldDropAsEcho(
    lane: SonioxLaneId,
    text: string,
    sinceMs: number,
    hadProvisionalActivity = false,
    untilMs?: number,
    avgConfidence?: number,
    confidenceIsCalibrated = false
  ): boolean {
    const matched = this.getOverlappingEntries(
      lane,
      sinceMs,
      hadProvisionalActivity,
      untilMs
    );
    if (matched.length === 0) return false;

    const trimmedText = text.trim();
    const compactInput = normalizeForEchoCompare(trimmedText);
    const combinedRef = matched.map((entry) => entry.text).join(' ');
    const score = computeEchoContainment(text, combinedRef);
    const effectiveLang: LanguageCode =
      lane === 'th' || THAI_CHAR_RE.test(trimmedText) ? 'th' : this.partnerLang;
    const calibratedConf =
      typeof avgConfidence === 'number' && Number.isFinite(avgConfidence)
        ? confidenceIsCalibrated
          ? avgConfidence
          : calibrateTokenConfidence(avgConfidence, effectiveLang)
        : undefined;
    const isGarbledLowConfEcho = isGarbledLowConfidenceEcho(
      calibratedConf,
      score,
      compactInput.length
    );
    if (score < this.dropMinScore && !isGarbledLowConfEcho) return false;

    // Evaluate reply protection strictly against the entry/entries whose text actually
    // overlaps the incoming transcript, so an unrelated earlier statement in the window
    // never poisons question-reply or quick-reply protection.
    const contributingMin = isGarbledLowConfEcho
      ? ECHO_LOW_CONF_DROP_MIN_SCORE
      : Math.min(ECHO_CONTRIBUTING_MIN_SCORE, this.dropMinScore);
    const contributing = matched.filter(
      (entry) => computeEchoContainment(text, entry.text) >= contributingMin
    );
    const activeMatched = contributing.length > 0 ? contributing : matched;

    // Protect real listener replies from false echo drops:
    // 1. Standalone quick replies ("Sure", "OK", "No", "อร่อยมาก", "ใช่") spoken AFTER
    //    confirmed playback end are real human replies even when the speaker's sentence
    //    ended with that word (e.g. "Are you sure?" -> "Sure").
    // 2. Even before confirmed playback end, a standalone quick reply buried mid-sentence
    //    inside a much longer output (not a trailing suffix leak) is not an AEC tail echo.
    // 3. Short noun replies after a just-finished question ("เอากาแฟไหม" -> "เอากาแฟ")
    //    stay protected while suffix AEC leaks ("กาแฟไหม") and full echoes are still dropped.
    const allEndedBeforeSpeech = activeMatched.every(
      (entry) => entry.clientEndedConfirmed && sinceMs >= entry.playbackEndAt
    );
    const isLowConfidence =
      calibratedConf !== undefined && calibratedConf < ECHO_LOW_CONFIDENCE_MAX;

    if (
      isProtectedQuickReply(
        trimmedText,
        compactInput,
        activeMatched,
        allEndedBeforeSpeech,
        isLowConfidence,
        sinceMs
      )
    ) {
      return false;
    }
    if (
      isProtectedQuestionReply(
        trimmedText,
        compactInput,
        activeMatched,
        allEndedBeforeSpeech,
        isLowConfidence,
        sinceMs
      )
    ) {
      return false;
    }

    return true;
  }

  /**
   * Catches mixed-script loanwords from active playback leaking into the opposite lane
   * (e.g., Thai playback saying "ไป Starbucks กันมั้ย" -> Soniox tagging "Starbucks" as 'en').
   * Only checks opposite-lane entries that actually contain characters of the incoming lane's
   * script and requires a high containment threshold so real opposite-language speech is never touched.
   */
  private collectCrossLaneEchoEntries(
    lane: SonioxLaneId,
    text: string,
    sinceMs: number,
    hadProvisionalActivity = false,
    untilMs?: number
  ): SpokenOutputEntry[] {
    if (lane === 'all') return [];
    const compactIn = normalizeForEchoCompare(text);
    if (compactIn.length < 3) return [];
    const upperMs = untilMs ?? this.now();
    const matchedEntries: SpokenOutputEntry[] = [];
    for (const entry of this.entries.values()) {
      if (
        !entry.hasAudio ||
        !entry.text ||
        entry.lane === lane ||
        entry.firstAudioAt > upperMs ||
        entry.playbackEndAt + this.effectiveTailMs(entry, hadProvisionalActivity) <
          sinceMs
      ) {
        continue;
      }
      if (lane === 'partner' && !LATIN_LETTER_RE.test(entry.text)) {
        continue;
      }
      if (lane === 'th' && !THAI_CHAR_RE.test(entry.text)) {
        continue;
      }
      matchedEntries.push(entry);
    }
    return matchedEntries;
  }

  shouldDropCrossLaneEcho(
    lane: SonioxLaneId,
    text: string,
    sinceMs: number,
    hadProvisionalActivity = false,
    untilMs?: number
  ): boolean {
    const matchedEntries = this.collectCrossLaneEchoEntries(
      lane,
      text,
      sinceMs,
      hadProvisionalActivity,
      untilMs
    );
    if (matchedEntries.length === 0) return false;
    const refs = matchedEntries.map((entry) => entry.text);
    if (
      computeEchoContainment(text, refs.join(' ')) < CROSS_LANE_ECHO_DROP_MIN_SCORE
    ) {
      return false;
    }
    const trimmedText = text.trim();
    const contributing = matchedEntries.filter(
      (entry) => computeEchoContainment(text, entry.text) >= ECHO_CONTRIBUTING_MIN_SCORE
    );
    const activeMatched = contributing.length > 0 ? contributing : matchedEntries;
    if (
      SHORT_QUICK_REPLY_RE.test(trimmedText) &&
      activeMatched.every(
        (entry) => entry.clientEndedConfirmed && sinceMs >= entry.playbackEndAt
      )
    ) {
      return false;
    }
    return true;
  }

  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.hasAudio && now - (entry.playbackEndAt + this.tailMs) > this.retentionMs) {
        this.entries.delete(id);
      }
    }
    // Text-only entries (never voiced) can't echo; cap their count defensively
    if (this.entries.size > RETENTION_MAX_ENTRY_COUNT) {
      for (const [id, entry] of this.entries) {
        if (!entry.hasAudio) this.entries.delete(id);
        if (this.entries.size <= RETENTION_TARGET_ENTRY_COUNT) break;
      }
    }
  }

  forget(turnId: number): void {
    const entry = this.entries.get(turnId);
    if (entry && !entry.hasAudio) {
      this.entries.delete(turnId);
    }
  }

  reset(): void {
    this.entries.clear();
    this.audioEmitSeq = 0;
    this.playbackCursor = 0;
  }
}

// ---------------------------------------------------------------------------
// Spoken audio sequencer
// ---------------------------------------------------------------------------

export interface SpokenAudioTurnSequencerCallbacks {
  emitAudio: (turnId: number, chunk: string) => void;
  emitComplete: (turnId: number, empty: boolean | undefined) => void;
}

export interface SpokenAudioTurnSequencerOptions {
  now?: () => number;
  maxCurrentSilentMs?: number;
}

interface QueuedSpokenTurn {
  order: number;
  chunks: string[];
  completed: { empty: boolean | undefined } | null;
}

const MAX_QUEUED_CHUNKS_PER_TURN = 4000;
const MAX_QUEUED_SPOKEN_TURNS = 6;
const MAX_TOTAL_QUEUED_SPOKEN_CHUNKS = 400;
const MAX_COMPLETED_TURN_IDS = 256;
const DEFAULT_MAX_CURRENT_SILENT_MS = 15_000;

/**
 * Lets translations for several turns stream in parallel while guaranteeing their
 * spoken audio reaches the client strictly one turn at a time. The first turn to
 * produce audio owns the speaker; audio from other turns is buffered and released
 * (in first-audio order) as soon as the speaking turn completes. Turns that never
 * produce audio (text-only, empty, failed) settle immediately.
 */
export class SpokenAudioTurnSequencer {
  private readonly callbacks: SpokenAudioTurnSequencerCallbacks;
  private readonly now: () => number;
  private readonly maxCurrentSilentMs: number;
  private current: number | null = null;
  private currentLastAudioAt = 0;
  private readonly queued = new Map<number, QueuedSpokenTurn>();
  private readonly suppressedTurnIds = new Set<number>();
  private readonly completedTurnIds = new Set<number>();
  private staleCurrentTimer: ReturnType<typeof setTimeout> | null = null;
  private queuedChunkCount = 0;
  private orderSeq = 0;
  private advancing = false;

  constructor(
    callbacks: SpokenAudioTurnSequencerCallbacks,
    options: SpokenAudioTurnSequencerOptions = {}
  ) {
    this.callbacks = callbacks;
    this.now = options.now ?? (() => Date.now());
    this.maxCurrentSilentMs =
      typeof options.maxCurrentSilentMs === 'number' &&
      Number.isFinite(options.maxCurrentSilentMs)
        ? options.maxCurrentSilentMs
        : DEFAULT_MAX_CURRENT_SILENT_MS;
  }

  get speakingTurnId(): number | null {
    return this.current;
  }

  hasQueuedAudio(): boolean {
    return this.queued.size > 0;
  }

  private clearStaleCurrentTimer(): void {
    if (this.staleCurrentTimer !== null) {
      clearTimeout(this.staleCurrentTimer);
      this.staleCurrentTimer = null;
    }
  }

  private scheduleStaleCurrentTimer(): void {
    this.clearStaleCurrentTimer();
    if (this.current === null || this.maxCurrentSilentMs <= 0) return;
    const elapsedMs = Math.max(0, this.now() - this.currentLastAudioAt);
    const delayMs = Math.max(1, this.maxCurrentSilentMs - elapsedMs);
    const timer = setTimeout(() => {
      this.staleCurrentTimer = null;
      if (this.current === null) return;
      if (this.evictStaleCurrentIfNeeded()) return;
      this.scheduleStaleCurrentTimer();
    }, delayMs);
    timer.unref?.();
    this.staleCurrentTimer = timer;
  }

  private emitCompleteOnce(
    turnId: number,
    empty: boolean | undefined
  ): void {
    if (this.completedTurnIds.has(turnId)) return;
    this.completedTurnIds.delete(turnId);
    this.completedTurnIds.add(turnId);
    while (this.completedTurnIds.size > MAX_COMPLETED_TURN_IDS) {
      const oldest = this.completedTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.completedTurnIds.delete(oldest);
    }
    this.callbacks.emitComplete(turnId, empty);
  }

  isTurnKnown(turnId: number): boolean {
    return (
      this.current === turnId ||
      this.queued.has(turnId) ||
      this.suppressedTurnIds.has(turnId) ||
      this.completedTurnIds.has(turnId)
    );
  }

  private setCurrent(turnId: number | null): void {
    this.current = turnId;
    if (turnId !== null) {
      this.currentLastAudioAt = this.now();
      this.scheduleStaleCurrentTimer();
    } else {
      this.clearStaleCurrentTimer();
    }
  }

  private trackSuppressedTurn(turnId: number): void {
    this.suppressedTurnIds.add(turnId);
    if (this.suppressedTurnIds.size > 64) {
      const oldestSuppressed = this.suppressedTurnIds.values().next().value;
      if (oldestSuppressed !== undefined) {
        this.suppressedTurnIds.delete(oldestSuppressed);
      }
    }
  }

  private evictStaleCurrentIfNeeded(): boolean {
    if (this.current === null) return false;
    if (
      this.maxCurrentSilentMs <= 0 ||
      this.now() - this.currentLastAudioAt < this.maxCurrentSilentMs
    ) {
      return false;
    }
    this.clearStaleCurrentTimer();
    const staleTurnId = this.current;
    this.current = null;
    this.trackSuppressedTurn(staleTurnId);
    this.emitCompleteOnce(staleTurnId, false);
    this.advance();
    return true;
  }

  pushAudio(turnId: number, chunk: string): void {
    if (
      !chunk ||
      this.suppressedTurnIds.has(turnId) ||
      this.completedTurnIds.has(turnId)
    ) {
      return;
    }
    if (this.current !== null && this.current !== turnId) {
      this.evictStaleCurrentIfNeeded();
    }
    if (this.current === null && !this.queued.has(turnId)) {
      this.setCurrent(turnId);
    }
    if (this.current === turnId) {
      this.currentLastAudioAt = this.now();
      this.callbacks.emitAudio(turnId, chunk);
      return;
    }
    let entry = this.queued.get(turnId);
    if (!entry) {
      entry = { order: ++this.orderSeq, chunks: [], completed: null };
      this.queued.set(turnId, entry);
    }
    if (entry.chunks.length < MAX_QUEUED_CHUNKS_PER_TURN) {
      entry.chunks.push(chunk);
      this.queuedChunkCount += 1;
    }
    this.trimQueuedOverflow();
  }

  private trimQueuedOverflow(): void {
    while (
      this.queued.size > MAX_QUEUED_SPOKEN_TURNS ||
      this.queuedChunkCount > MAX_TOTAL_QUEUED_SPOKEN_CHUNKS
    ) {
      let oldestId: number | null = null;
      let oldestOrder = Infinity;
      for (const [id, entry] of this.queued) {
        if (entry.order < oldestOrder) {
          oldestOrder = entry.order;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      const entry = this.queued.get(oldestId)!;
      this.queued.delete(oldestId);
      this.queuedChunkCount = Math.max(
        0,
        this.queuedChunkCount - entry.chunks.length
      );
      if (entry.completed) {
        // Turn already generated all audio; commit its caption without the stale audio.
        this.emitCompleteOnce(oldestId, entry.completed.empty);
      } else {
        // Still generating: suppress its remaining audio and settle when it completes.
        this.trackSuppressedTurn(oldestId);
      }
    }
  }

  complete(turnId: number, empty: boolean | undefined): void {
    if (this.suppressedTurnIds.delete(turnId)) {
      this.emitCompleteOnce(turnId, empty);
      return;
    }
    if (this.current === turnId) {
      this.clearStaleCurrentTimer();
      this.current = null;
      this.emitCompleteOnce(turnId, empty);
      this.advance();
      return;
    }
    const entry = this.queued.get(turnId);
    if (entry) {
      entry.completed = { empty };
      return;
    }
    this.emitCompleteOnce(turnId, empty);
  }

  /**
   * Cancels only `turnId`'s spoken audio without disturbing other active/queued turns:
   * - If `turnId` is currently speaking, clears `current` and advances so any valid
   *   queued turn on the other lane is not blocked.
   * - If `turnId` is queued, removes only that entry (decrementing `queuedChunkCount`)
   *   while preserving `current` and every other queued turn.
   * Returns `true` when the turn was active or queued and has been cancelled.
   */
  cancelTurn(turnId: number): boolean {
    if (this.current === turnId) {
      this.clearStaleCurrentTimer();
      this.current = null;
      this.advance();
      return true;
    }
    const entry = this.queued.get(turnId);
    if (entry) {
      this.queued.delete(turnId);
      this.queuedChunkCount = Math.max(
        0,
        this.queuedChunkCount - entry.chunks.length
      );
      return true;
    }
    return false;
  }

  private advance(): void {
    if (this.advancing) return;
    this.advancing = true;
    try {
      while (this.current === null && this.queued.size > 0) {
        let nextId: number | null = null;
        let nextOrder = Infinity;
        for (const [id, entry] of this.queued) {
          if (entry.order < nextOrder) {
            nextOrder = entry.order;
            nextId = id;
          }
        }
        if (nextId === null) return;
        const entry = this.queued.get(nextId)!;
        this.queued.delete(nextId);
        this.queuedChunkCount = Math.max(
          0,
          this.queuedChunkCount - entry.chunks.length
        );
        this.setCurrent(nextId);
        for (const chunk of entry.chunks) {
          if (this.current !== nextId) break;
          this.currentLastAudioAt = this.now();
          this.callbacks.emitAudio(nextId, chunk);
        }
        if (entry.completed && this.current === nextId) {
          this.clearStaleCurrentTimer();
          this.current = null;
          this.emitCompleteOnce(nextId, entry.completed.empty);
        }
      }
    } finally {
      this.advancing = false;
    }
  }

  /**
   * Cancels the currently speaking turn and flushes any queued spoken audio turns
   * (settling already-completed queued turns via `emitComplete` so their captions commit
   * cleanly without playing stale audio). Returns every cancelled turn id so the bridge
   * can drop any remaining in-flight audio chunks from upstream.
   */
  cancelAll(): number[] {
    const cancelled: number[] = [];
    this.clearStaleCurrentTimer();
    if (this.current !== null) {
      cancelled.push(this.current);
      this.current = null;
    }
    const pendingQueued = Array.from(this.queued.entries()).sort(
      (a, b) => a[1].order - b[1].order
    );
    this.queued.clear();
    this.queuedChunkCount = 0;
    for (const id of this.suppressedTurnIds) {
      cancelled.push(id);
    }
    this.suppressedTurnIds.clear();
    for (const [id, entry] of pendingQueued) {
      cancelled.push(id);
      if (entry.completed) {
        this.emitCompleteOnce(id, entry.completed.empty);
      }
    }
    return cancelled;
  }

  reset(): void {
    this.clearStaleCurrentTimer();
    this.current = null;
    this.currentLastAudioAt = 0;
    this.queued.clear();
    this.queuedChunkCount = 0;
    this.suppressedTurnIds.clear();
    this.completedTurnIds.clear();
  }
}

// ---------------------------------------------------------------------------
// Language lane router
// ---------------------------------------------------------------------------

export interface SonioxLaneEmptyCompletionMeta {
  dropReason?: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
}

export interface SonioxLaneRouterCallbacks {
  onInputTranscript: (
    text: string,
    turnId: number,
    lane?: SonioxLaneId,
    speakerId?: string
  ) => void;
  onProvisionalTranscript?: (
    text: string,
    turnId: number,
    lane?: SonioxLaneId
  ) => void;
  onDispatchTurn: (
    turn: CompletedSonioxTurn,
    turnId: number,
    lane: SonioxLaneId
  ) => void;
  onEmptyTurnComplete: (
    turnId: number,
    lane?: SonioxLaneId,
    meta?: SonioxLaneEmptyCompletionMeta
  ) => void;
  /** Optional notification when a stale provisional turn expires with metadata. */
  onProvisionalTimeout?: (
    turnId: number,
    lane: SonioxLaneId,
    meta: {
      dropReason: 'provisional_timeout';
      sourceLang?: LanguageCode;
      targetLang?: LanguageCode;
    }
  ) => void;
  /** Called when a coalesced turn is discarded without dispatching or completing. */
  onTurnDiscarded?: (turnId: number, lane: SonioxLaneId) => void;
  /** Called (for logging) when a held turn is silently dropped as speaker echo. */
  onEchoDropped?: (turn: CompletedSonioxTurn, turnId: number, lane: SonioxLaneId) => void;
  /** Optional notification whenever non-control speech tokens arrive for a lane. */
  onTurnActivity?: (lane: SonioxLaneId) => void;
  /** Optional notification when a lane has no pending ASR text or active turn. */
  onLaneIdle?: (lane: SonioxLaneId) => void;
  /** Optional zero-PII counter for explicitly-tagged third-language noise tokens filtered out. */
  onStrayNoiseTokens?: (count: number) => void;
}

export interface SonioxLaneRouterOptions {
  direction: LiveDirection;
  partnerLang: PartnerLanguage;
  turnMode: 'manual' | 'auto';
  pausePacing?: LivePausePacing;
  splitOnSpeakerChange?: boolean;
  splitOnSpeakerChangeAllLanes?: boolean;
  gatheringMode?: boolean;
  coalesceTuning?: AutoTurnCoalesceTuning;
  callbacks: SonioxLaneRouterCallbacks;
  echoGuard?: EchoGuard;
  echoGuardEnabled?: boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  laneIdleFlushMs?: number;
  staleCrossTalkFlushMs?: number;
  idleStaleExpiryMs?: number;
}

function resolvePositiveMsOption(
  value: number | undefined,
  fallback: number
): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : fallback;
}

export type SonioxLanguageLaneRouterOptions = SonioxLaneRouterOptions;

export interface SonioxLaneRouterResult {
  error?: string;
  hadInputDelta: boolean;
  completedTurn: boolean;
  receivedFinalizeAck: boolean;
  finalAudioProcMs?: number;
  totalAudioProcMs?: number;
}

interface LaneState {
  id: SonioxLaneId;
  assembler: SonioxLiveTurnAssembler;
  coalescer: SonioxAutoTurnCoalescer;
  lastTokenAt: number;
  lastProvisionalTokenSignature: string;
  idleTimerHandle: unknown;
  turnFirstActivityAt: number;
  turnSawProvisional: boolean;
  pendingEmptyMeta?: SonioxLaneEmptyCompletionMeta;
}

interface CaptionState {
  laneId: SonioxLaneId;
  held: boolean;
  startedInEchoRisk: boolean;
  buffer: string;
  text: string;
  firstAt: number;
  lastAt: number;
  sawProvisional: boolean;
}

/**
 * Splits a single Soniox token stream into per-language lanes, each with its own
 * assembler + Auto Live coalescer and a shared turn-id space, so overlapping Thai
 * and English/Estonian speech becomes two clean parallel turns. In single-lane mode
 * (manual turns or one-way directions) it behaves exactly like one assembler + coalescer.
 *
 * Optionally holds a lane's live captions while translated speech in that same
 * language is playing (`echoGuard`), releasing them as soon as the words clearly
 * differ from playback, and dropping turns that turn out to be pure speaker echo.
 */
export class SonioxLanguageLaneRouter {
  readonly laneMode: boolean;
  private readonly direction: LiveDirection;
  private readonly partnerLang: PartnerLanguage;
  private readonly turnMode: 'manual' | 'auto';
  private readonly callbacks: SonioxLaneRouterCallbacks;
  private readonly echoGuard: EchoGuard | null;
  private echoGuardEnabled: boolean;
  private readonly gatheringMode: boolean;
  private readonly now: () => number;
  private readonly defaultLaneIdleFlushMs: number;
  private laneIdleFlushMs: number;
  private staleCrossTalkFlushMs: number;
  private readonly idleStaleExpiryMs: number;
  private readonly setTimerFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimerFn: (handle: unknown) => void;
  private lifecycleClosed = false;
  private readonly lanes: LaneState[];
  private readonly captions = new Map<number, CaptionState>();
  private readonly activeSpeakerLane = new Map<string, SpeechLaneId>();
  private turnSeq = 0;
  private lastLane: SpeechLaneId = 'partner';

  constructor(options: SonioxLaneRouterOptions) {
    this.laneMode = shouldUseLanguageLanes({
      direction: options.direction,
      turnMode: options.turnMode,
    });
    this.direction = options.direction;
    this.partnerLang = options.partnerLang;
    this.turnMode = options.turnMode;
    this.callbacks = options.callbacks;
    this.echoGuard = options.echoGuard ?? null;
    this.echoGuardEnabled = options.echoGuardEnabled !== false;
    this.gatheringMode = Boolean(options.gatheringMode);
    this.now = options.now ?? (() => Date.now());
    this.defaultLaneIdleFlushMs = options.laneIdleFlushMs ?? LANE_IDLE_FLUSH_MS;
    this.laneIdleFlushMs = this.defaultLaneIdleFlushMs;
    this.staleCrossTalkFlushMs = resolvePositiveMsOption(
      options.staleCrossTalkFlushMs,
      LANE_STALE_CROSS_TALK_FLUSH_MS
    );
    this.idleStaleExpiryMs = resolvePositiveMsOption(
      options.idleStaleExpiryMs,
      LANE_IDLE_STALE_EXPIRY_MS
    );
    const customSetTimer = options.setTimer;
    this.setTimerFn =
      customSetTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        (handle as { unref?: () => void })?.unref?.();
        return handle;
      });
    this.clearTimerFn =
      options.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

    const laneIds: SonioxLaneId[] = this.laneMode ? ['partner', 'th'] : ['all'];
    this.lanes = laneIds.map((id) => {
      const laneSplitOnSpeakerChange =
        Boolean(options.splitOnSpeakerChange) &&
        (Boolean(options.splitOnSpeakerChangeAllLanes) || id !== 'th');
      const laneMinSpeakerChangeTokens =
        this.gatheringMode && id === 'th' ? 2 : 1;
      const assembler = new SonioxLiveTurnAssembler(
        options.turnMode,
        options.partnerLang,
        {
          splitOnSpeakerChange: laneSplitOnSpeakerChange,
          minSpeakerChangeTokens: laneMinSpeakerChangeTokens,
          gatheringOpenTurnCaps: this.gatheringMode,
        }
      );
      const lane: LaneState = {
        id,
        assembler,
        lastTokenAt: 0,
        lastProvisionalTokenSignature: '',
        idleTimerHandle: null,
        turnFirstActivityAt: 0,
        turnSawProvisional: false,
        coalescer: null as unknown as SonioxAutoTurnCoalescer,
      };
      const laneDirection: LiveDirection =
        id === 'th'
          ? options.partnerLang === 'et'
            ? 'th-to-et'
            : 'th-to-en'
          : id === 'partner'
          ? options.partnerLang === 'et'
            ? 'et-to-th'
            : 'en-to-th'
          : options.direction;
      lane.coalescer = new SonioxAutoTurnCoalescer({
        direction: laneDirection,
        partnerLang: options.partnerLang,
        turnMode: options.turnMode,
        pausePacing: options.pausePacing,
        splitOnSpeakerChange: laneSplitOnSpeakerChange,
        ...(this.gatheringMode ? { maxTotalHoldMs: 2500 } : {}),
        coalesceTuning: options.coalesceTuning,
        now: options.now,
        setTimer: options.setTimer,
        clearTimer: options.clearTimer,
        allocateTurnId: () => ++this.turnSeq,
        callbacks: {
          onInputTranscript: (text, turnId) => this.handleLaneInput(lane, text, turnId),
          onProvisionalTranscript: options.callbacks.onProvisionalTranscript
            ? (text, turnId) => this.handleLaneProvisional(lane, text, turnId)
            : undefined,
          onDispatchTurn: (turn, turnId) => this.handleLaneDispatch(lane, turn, turnId),
          onEmptyTurnComplete: (turnId) => this.handleLaneEmpty(lane, turnId),
          onTurnDiscarded: (turnId) => this.handleLaneDiscarded(lane, turnId),
          flushFinalizedContinuation: () => assembler.flushFinalizedNow(),
          shouldSkipCoalesceHold: (turn, turnId) =>
            this.isEchoTurnBeforeCoalesceHold(lane, turn, turnId),
        },
      });
      return lane;
    });
  }

  private get activeEchoGuard(): EchoGuard | null {
    return this.echoGuardEnabled ? this.echoGuard : null;
  }

  setPausePacing(pacing: LivePausePacing): void {
    for (const lane of this.lanes) {
      lane.coalescer.setPausePacing(pacing);
    }
  }

  updateDevConfig(config: {
    laneIdleFlushMs?: number | null;
    coalesceTuning?: AutoTurnCoalesceTuning;
    echoGuardEnabled?: boolean;
    splitOnSpeakerChange?: boolean;
    splitOnSpeakerChangeAllLanes?: boolean;
  }): void {
    if (config.laneIdleFlushMs !== undefined) {
      this.laneIdleFlushMs =
        typeof config.laneIdleFlushMs === 'number' &&
        Number.isFinite(config.laneIdleFlushMs) &&
        config.laneIdleFlushMs > 0
          ? Math.round(config.laneIdleFlushMs)
          : this.defaultLaneIdleFlushMs;
    }
    if (typeof config.echoGuardEnabled === 'boolean') {
      this.echoGuardEnabled = config.echoGuardEnabled;
    }
    if (config.coalesceTuning !== undefined) {
      for (const lane of this.lanes) {
        lane.coalescer.setCoalesceTuning(config.coalesceTuning);
      }
    }
    if (typeof config.splitOnSpeakerChange === 'boolean') {
      for (const lane of this.lanes) {
        const laneEnabled =
          config.splitOnSpeakerChange &&
          (Boolean(config.splitOnSpeakerChangeAllLanes) || lane.id !== 'th');
        lane.assembler.setSplitOnSpeakerChange(laneEnabled);
        lane.assembler.setMinSpeakerChangeTokens(
          this.gatheringMode && lane.id === 'th' ? 2 : 1
        );
        lane.coalescer.setSplitOnSpeakerChange(laneEnabled);
      }
    }
  }

  // --- caption hold / echo drop -------------------------------------------

  private isEchoTurnBeforeCoalesceHold(
    lane: LaneState,
    turn: CompletedSonioxTurn,
    turnId: number
  ): boolean {
    const echoGuard = this.activeEchoGuard;
    if (!echoGuard) return false;
    const st = this.captions.get(turnId);
    const now = this.now();
    const firstAt =
      st?.firstAt ?? (lane.turnFirstActivityAt > 0 ? lane.turnFirstActivityAt : now);
    const lastAt = st?.lastAt ?? (lane.lastTokenAt > 0 ? lane.lastTokenAt : now);
    const sawProvisional = st?.sawProvisional ?? lane.turnSawProvisional;
    if (
      this.evaluateSameLaneEchoDrop(
        lane.id,
        turn.text,
        firstAt,
        sawProvisional,
        lastAt,
        turn.avgConfidence
      )
    ) {
      return true;
    }
    return Boolean(
      echoGuard.shouldDropCrossLaneEcho?.(
        lane.id,
        turn.text,
        firstAt,
        sawProvisional,
        lastAt
      )
    );
  }

  private evaluateSameLaneEchoDrop(
    laneId: SonioxLaneId,
    text: string,
    firstAt: number,
    sawProvisional: boolean,
    untilMs?: number,
    avgConfidence?: number
  ): boolean {
    const echoGuard = this.activeEchoGuard;
    if (!echoGuard) return false;
    return echoGuard.shouldDropAsEcho
      ? echoGuard.shouldDropAsEcho(
          laneId,
          text,
          firstAt,
          sawProvisional,
          untilMs,
          avgConfidence,
          true
        )
      : echoGuard.echoScore(laneId, text, firstAt) >= ECHO_DROP_MIN_SCORE;
  }

  private handleLaneProvisional(
    lane: LaneState,
    text: string,
    turnId: number
  ): void {
    if (!this.callbacks.onProvisionalTranscript) return;
    const st = this.captions.get(turnId);
    if (st?.held) return;
    if (!text) {
      // Empty provisional text retracts a live caption (explicit `tokens: []` frame).
      if (turnId > 0) {
        this.callbacks.onProvisionalTranscript('', turnId, lane.id);
      }
      return;
    }
    const echoGuard = this.activeEchoGuard;
    if (!st && echoGuard) {
      const now = this.now();
      const firstAt =
        lane.turnFirstActivityAt > 0 ? lane.turnFirstActivityAt : now;
      if (echoGuard.isEchoRisk(lane.id, firstAt, true)) {
        return;
      }
    }
    this.callbacks.onProvisionalTranscript(text, turnId, lane.id);
  }

  private hasUnheldCaptionInLane(laneId: SonioxLaneId): boolean {
    for (const st of this.captions.values()) {
      if (st.laneId === laneId && !st.held && st.text.trim().length > 0) {
        return true;
      }
    }
    return false;
  }

  private handleLaneInput(lane: LaneState, text: string, turnId: number): void {
    if (!text) return;
    const now = this.now();
    const echoGuard = this.activeEchoGuard;
    let st = this.captions.get(turnId);
    if (!st && !text.trim()) return;
    if (!st) {
      const firstAt =
        lane.turnFirstActivityAt > 0 ? lane.turnFirstActivityAt : now;
      const sawProvisional = lane.turnSawProvisional;
      const inEchoRisk = echoGuard
        ? echoGuard.isEchoRisk(lane.id, firstAt, sawProvisional)
        : false;
      st = {
        laneId: lane.id,
        held: inEchoRisk,
        startedInEchoRisk: inEchoRisk,
        buffer: '',
        text: '',
        firstAt,
        lastAt: now,
        sawProvisional,
      };
      this.captions.set(turnId, st);
    }
    st.text += text;
    st.lastAt = now;
    if (!st.held) {
      // Latch echo risk if playback started while this turn was already open mid-sentence
      if (
        !st.startedInEchoRisk &&
        echoGuard &&
        echoGuard.isEchoRisk(lane.id, now, lane.turnSawProvisional)
      ) {
        st.startedInEchoRisk = true;
      }
      this.callbacks.onInputTranscript(
        text,
        turnId,
        lane.id,
        lane.assembler.getActiveSpeaker()
      );
      return;
    }
    st.buffer += text;
    const minReleaseChars =
      lane.id === 'th' ? ECHO_RELEASE_MIN_CHARS_TH : ECHO_RELEASE_MIN_CHARS;
    if (
      !echoGuard ||
      (!echoGuard.hasUnpopulatedAudio?.(lane.id, st.firstAt) &&
        normalizeForEchoCompare(st.text).length >= minReleaseChars &&
        echoGuard.echoScore(lane.id, st.text, st.firstAt) < ECHO_RELEASE_MAX_SCORE)
    ) {
      st.held = false;
      const buffered = st.buffer;
      st.buffer = '';
      this.callbacks.onInputTranscript(
        buffered,
        turnId,
        lane.id,
        lane.assembler.getActiveSpeaker()
      );
    }
  }

  private resolveLaneLanguages(laneId: SonioxLaneId): {
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
  } {
    if (laneId === 'th') {
      return { sourceLang: 'th', targetLang: this.partnerLang };
    }
    if (laneId === 'partner') {
      return { sourceLang: this.partnerLang, targetLang: 'th' };
    }
    if (this.direction === 'en-to-th') {
      return { sourceLang: 'en', targetLang: 'th' };
    }
    if (this.direction === 'th-to-en') {
      return { sourceLang: 'th', targetLang: 'en' };
    }
    if (this.direction === 'et-to-th') {
      return { sourceLang: 'et', targetLang: 'th' };
    }
    if (this.direction === 'th-to-et') {
      return { sourceLang: 'th', targetLang: 'et' };
    }
    return {};
  }

  private handleLaneDispatch(
    lane: LaneState,
    turn: CompletedSonioxTurn,
    turnId: number
  ): void {
    lane.pendingEmptyMeta = undefined;
    const now = this.now();
    const echoGuard = this.activeEchoGuard;
    const st = this.captions.get(turnId);
    this.captions.delete(turnId);
    const firstAt =
      st?.firstAt ?? (lane.turnFirstActivityAt > 0 ? lane.turnFirstActivityAt : now);
    const lastAt = st?.lastAt ?? (lane.lastTokenAt > 0 ? lane.lastTokenAt : now);
    const sawProvisional = st?.sawProvisional ?? lane.turnSawProvisional;
    if (!lane.assembler.hasPendingText()) {
      lane.turnFirstActivityAt = 0;
      lane.turnSawProvisional = false;
      lane.lastProvisionalTokenSignature = '';
      this.clearLaneIdleTimer(lane);
    } else if (lane.turnFirstActivityAt > 0 && lane.turnFirstActivityAt <= firstAt) {
      // Next turn already has provisional tokens in the assembler: advance its onset clock
      // so Turn N+1 never inherits Turn N's stale echo timestamp.
      lane.turnFirstActivityAt = now;
      lane.turnSawProvisional = lane.assembler.hasProvisionalText();
    }

    // Always evaluate same-lane echo when an echoGuard is active: playback may have started
    // mid-turn AFTER `firstAt`, while capping at `lastAt` ensures audio starting AFTER the
    // user finished speaking (during a coalescer hold) cannot falsely drop a completed turn.
    const shouldDropSameLane =
      Boolean(echoGuard) &&
      this.evaluateSameLaneEchoDrop(
        lane.id,
        turn.text,
        firstAt,
        sawProvisional,
        lastAt,
        turn.avgConfidence
      );
    const shouldDropCrossLane =
      !shouldDropSameLane &&
      Boolean(
        echoGuard?.shouldDropCrossLaneEcho?.(
          lane.id,
          turn.text,
          firstAt,
          sawProvisional,
          lastAt
        )
      );

    if (shouldDropSameLane || shouldDropCrossLane) {
      this.callbacks.onEchoDropped?.(turn, turnId, lane.id);
      // If captions were already streamed to the client (e.g. early release or cross-lane),
      // emit an empty turnComplete so the client clears the stale live preview bubble.
      if (!st?.held) {
        this.callbacks.onEmptyTurnComplete(turnId, lane.id);
      }
      return;
    }
    if (st?.held && st.buffer) {
      this.callbacks.onInputTranscript(
        st.buffer,
        turnId,
        lane.id,
        lane.assembler.getActiveSpeaker()
      );
    }
    this.callbacks.onDispatchTurn(turn, turnId, lane.id);
  }

  private handleLaneEmpty(lane: LaneState, turnId: number): void {
    const st = this.captions.get(turnId);
    this.captions.delete(turnId);
    const meta = lane.pendingEmptyMeta;
    lane.pendingEmptyMeta = undefined;
    if (!lane.assembler.hasPendingText()) {
      lane.turnFirstActivityAt = 0;
      lane.turnSawProvisional = false;
      lane.lastProvisionalTokenSignature = '';
      this.clearLaneIdleTimer(lane);
    }
    // The client never saw held captions for this turn -> nothing to settle
    if (st?.held) return;
    this.callbacks.onEmptyTurnComplete(turnId, lane.id, meta);
    if (meta?.dropReason === 'provisional_timeout') {
      this.callbacks.onProvisionalTimeout?.(turnId, lane.id, {
        dropReason: 'provisional_timeout',
        ...(meta.sourceLang ? { sourceLang: meta.sourceLang } : {}),
        ...(meta.targetLang ? { targetLang: meta.targetLang } : {}),
      });
    }
  }

  private notifyLaneIdleIfIdle(lane: LaneState): void {
    if (!lane.assembler.hasPendingText()) {
      this.clearLaneIdleTimer(lane);
    }
    // A retracted provisional token can leave coalescer.currentAsrTurnId set even
    // though the assembler has no pending text and no coalescer hold remains.
    // Mirror the router's idle predicate so that lane can be reported idle.
    if (lane.assembler.hasPendingText() || lane.coalescer.hasPendingHold()) {
      return;
    }
    this.callbacks.onLaneIdle?.(lane.id);
  }

  private handleLaneDiscarded(lane: LaneState, turnId: number): void {
    this.captions.delete(turnId);
    lane.pendingEmptyMeta = undefined;
    if (!lane.assembler.hasPendingText()) {
      lane.turnFirstActivityAt = 0;
      lane.turnSawProvisional = false;
      lane.lastProvisionalTokenSignature = '';
      this.clearLaneIdleTimer(lane);
    }
    this.callbacks.onTurnDiscarded?.(turnId, lane.id);
  }

  private clearLaneIdleTimer(lane: LaneState): void {
    if (lane.idleTimerHandle !== null) {
      this.clearTimerFn(lane.idleTimerHandle);
      lane.idleTimerHandle = null;
    }
  }

  private clearAllLaneIdleTimers(): void {
    for (const lane of this.lanes) {
      this.clearLaneIdleTimer(lane);
    }
  }

  private noteLaneSpeechTokens(
    lane: LaneState,
    speechTokens: SonioxStreamToken[],
    now: number
  ): void {
    if (speechTokens.length === 0) return;
    if (this.turnMode === 'auto') {
      const provisionalTokens = speechTokens.filter((t) => !t.is_final);
      const hasFinalSpeech = provisionalTokens.length < speechTokens.length;
      const provisionalSignature = provisionalTokens
        .map(
          (t) =>
            `${t.language || t.source_language || ''}\u0000${t.text || ''}`
        )
        .join('\u0001');
      const provisionalChanged =
        provisionalSignature !== lane.lastProvisionalTokenSignature;
      if (provisionalChanged) {
        lane.lastProvisionalTokenSignature = provisionalSignature;
      }
      if (hasFinalSpeech || provisionalChanged) {
        lane.lastTokenAt = now;
      }
    }
    if (lane.turnFirstActivityAt === 0) {
      lane.turnFirstActivityAt = now;
    }
    if (speechTokens.some((t) => !t.is_final)) {
      lane.turnSawProvisional = true;
    }
    this.callbacks.onTurnActivity?.(lane.id);
  }

  private settleStaleLane(
    lane: LaneState,
    options: {
      includeProvisional: boolean;
      emitEmptyIfMissing: boolean;
      dropReason?: string;
    }
  ): void {
    this.clearLaneIdleTimer(lane);
    let completed: CompletedSonioxTurn | null = null;
    if (lane.assembler.hasPendingText()) {
      if (options.includeProvisional) {
        completed = lane.assembler.forceFlushNow();
      } else if (lane.assembler.hasFinalizedText()) {
        completed = lane.assembler.flushFinalizedNow();
        lane.assembler.clearProvisional();
      } else {
        lane.assembler.clearProvisional();
      }
    }
    if (completed && completed.text.trim()) {
      lane.pendingEmptyMeta = undefined;
      lane.coalescer.handleCompletedTurn(
        { ...completed, reason: 'endpoint' },
        false
      );
    } else if (lane.coalescer.hasActiveAsrTurn()) {
      const laneLangs = this.resolveLaneLanguages(lane.id);
      lane.pendingEmptyMeta = options.dropReason
        ? {
            dropReason: options.dropReason,
            ...laneLangs,
          }
        : undefined;
      try {
        lane.coalescer.handleCompletedTurn(null, options.emitEmptyIfMissing);
      } finally {
        lane.pendingEmptyMeta = undefined;
      }
    }
    lane.turnFirstActivityAt = 0;
    lane.turnSawProvisional = false;
    lane.lastProvisionalTokenSignature = '';
    this.notifyLaneIdleIfIdle(lane);
  }

  private expireStaleLane(lane: LaneState): void {
    this.settleStaleLane(lane, {
      includeProvisional: false,
      emitEmptyIfMissing: true,
      dropReason: 'provisional_timeout',
    });
    if (lane.coalescer.hasPendingHold()) {
      lane.coalescer.flushPendingNow();
      this.notifyLaneIdleIfIdle(lane);
    }
  }

  private expireStaleLaneBeforeAppend(lane: LaneState, now: number): void {
    if (this.turnMode !== 'auto' || this.lifecycleClosed) return;
    if (lane.lastTokenAt <= 0) return;
    if (now - lane.lastTokenAt < this.idleStaleExpiryMs) return;
    if (
      !lane.assembler.hasPendingText() &&
      !lane.coalescer.hasActiveAsrTurn()
    ) {
      this.clearLaneIdleTimer(lane);
      return;
    }
    this.expireStaleLane(lane);
  }

  private syncLaneIdleTimer(lane: LaneState, now: number): void {
    if (
      this.lifecycleClosed ||
      this.turnMode !== 'auto' ||
      !lane.assembler.hasPendingText() ||
      lane.lastTokenAt <= 0
    ) {
      this.clearLaneIdleTimer(lane);
      return;
    }
    this.clearLaneIdleTimer(lane);
    const delayMs = Math.max(
      0,
      lane.lastTokenAt + this.idleStaleExpiryMs - now
    );
    lane.idleTimerHandle = this.setTimerFn(() => {
      lane.idleTimerHandle = null;
      if (
        this.lifecycleClosed ||
        this.turnMode !== 'auto' ||
        !lane.assembler.hasPendingText()
      ) {
        this.clearLaneIdleTimer(lane);
        return;
      }
      const fireNow = this.now();
      if (
        lane.lastTokenAt <= 0 ||
        fireNow - lane.lastTokenAt < this.idleStaleExpiryMs
      ) {
        this.syncLaneIdleTimer(lane, fireNow);
        return;
      }
      this.expireStaleLane(lane);
    }, delayMs);
  }

  // --- token routing -------------------------------------------------------

  private isIsolatedEmbeddedLoanword(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > 24) return false;
    if (/[?!]/.test(trimmed) || /\s/.test(trimmed)) return false;
    if (!LATIN_LETTER_RE.test(trimmed) || THAI_CHAR_RE.test(trimmed)) return false;
    const bare = trimmed.replace(/^[.,;:"'“”‘’()]+|[.,;:"'“”‘’()]+$/g, '');
    if (bare.length < 2) return false;
    if (/^(?:ok|okay)$/i.test(bare)) return true;
    if (
      BRIDGE_BLOCKED_QUICK_REPLY_RE.test(bare) ||
      BRIDGE_BLOCKED_FUNCTION_WORD_RE.test(bare)
    ) {
      return false;
    }
    return true;
  }

  private isCapitalizedLeadingThe(text: string): boolean {
    return text.trim() === 'The';
  }

  private isIsolatedEmbeddedThaiNoun(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 2 || trimmed.length > 24) return false;
    if (/[?!]/.test(trimmed) || /\s/.test(trimmed)) return false;
    if (!THAI_CHAR_RE.test(trimmed) || LATIN_LETTER_RE.test(trimmed)) return false;
    const bare = trimmed.replace(/^[.,;:"'“”‘’()]+|[.,;:"'“”‘’()]+$/g, '');
    if (bare.length < 2) return false;
    if (BRIDGE_BLOCKED_THAI_REPLY_OR_CLAUSE_RE.test(bare)) {
      return false;
    }
    return true;
  }

  private clearActiveSpeakersForLane(laneId: SonioxLaneId): void {
    for (const [speaker, mappedLane] of this.activeSpeakerLane.entries()) {
      if (mappedLane === laneId) {
        this.activeSpeakerLane.delete(speaker);
      }
    }
  }

  private resolveLeadingUntaggedLane(
    rawLanes: Array<SpeechLaneId | null>,
    filteredTokens: SonioxStreamToken[],
    startIdx: number
  ): SpeechLaneId | null {
    for (let j = startIdx + 1; j < rawLanes.length; j++) {
      const nextText =
        typeof filteredTokens[j]?.text === 'string' ? filteredTokens[j]!.text : '';
      if (nextText === '<end>' || nextText === '<fin>') break;
      const lookahead = rawLanes[j] ?? null;
      if (lookahead !== null) {
        return lookahead;
      }
    }
    return null;
  }

  private shouldBridgeLoanwordToThai(
    rawLanes: Array<SpeechLaneId | null>,
    filteredTokens: SonioxStreamToken[],
    startIdx: number,
    text: string,
    sawThaiInTurn: boolean,
    partnerIdleAtStart: boolean
  ): boolean {
    const startsWithCapitalThe = this.isCapitalizedLeadingThe(text);
    let bridgedRun = 1;
    let sawLoanwordAfterThe = !startsWithCapitalThe;
    let nextClassified: SpeechLaneId | null = null;
    let hitEndBeforeNextClassified = false;
    for (let j = startIdx + 1; j < rawLanes.length; j++) {
      const nextTok = filteredTokens[j];
      const nextText = typeof nextTok?.text === 'string' ? nextTok.text : '';
      if (nextText === '<end>') {
        hitEndBeforeNextClassified = true;
        break;
      }
      if (nextText === '<fin>') {
        break;
      }
      const candidate = rawLanes[j] ?? null;
      if (candidate === null) continue;
      if (
        candidate === 'partner' &&
        bridgedRun < 2 &&
        this.isIsolatedEmbeddedLoanword(nextText)
      ) {
        bridgedRun += 1;
        sawLoanwordAfterThe = true;
        continue;
      }
      nextClassified = candidate;
      break;
    }
    return (
      sawLoanwordAfterThe &&
      (nextClassified === 'th' ||
        (hitEndBeforeNextClassified &&
          nextClassified === null &&
          sawThaiInTurn &&
          partnerIdleAtStart))
    );
  }

  private shouldBridgeThaiNounToPartner(
    rawLanes: Array<SpeechLaneId | null>,
    filteredTokens: SonioxStreamToken[],
    startIdx: number,
    sawPartnerInTurn: boolean,
    thIdleAtStart: boolean
  ): boolean {
    let bridgedRun = 1;
    let nextClassified: SpeechLaneId | null = null;
    let nextClassifiedIdx = -1;
    let hitEndBeforeNextClassified = false;
    for (let j = startIdx + 1; j < rawLanes.length; j++) {
      const nextTok = filteredTokens[j];
      const nextText = typeof nextTok?.text === 'string' ? nextTok.text : '';
      if (nextText === '<end>') {
        hitEndBeforeNextClassified = true;
        break;
      }
      if (nextText === '<fin>') {
        break;
      }
      const candidate = rawLanes[j] ?? null;
      if (candidate === null) continue;
      if (
        candidate === 'th' &&
        bridgedRun < 2 &&
        this.isIsolatedEmbeddedThaiNoun(nextText)
      ) {
        bridgedRun += 1;
        continue;
      }
      nextClassified = candidate;
      nextClassifiedIdx = j;
      break;
    }
    let hasLaterThaiInTurn = false;
    if (nextClassified === 'partner' && nextClassifiedIdx >= 0) {
      for (let k = nextClassifiedIdx + 1; k < rawLanes.length; k++) {
        const laterText =
          typeof filteredTokens[k]?.text === 'string'
            ? filteredTokens[k]!.text
            : '';
        if (laterText === '<end>' || laterText === '<fin>') break;
        if (rawLanes[k] === 'th') {
          hasLaterThaiInTurn = true;
          break;
        }
      }
    }
    return (
      (nextClassified === 'partner' && !hasLaterThaiInTurn) ||
      (hitEndBeforeNextClassified &&
        nextClassified === null &&
        sawPartnerInTurn &&
        thIdleAtStart)
    );
  }

  private splitTokens(tokens: SonioxStreamToken[]): Map<SonioxLaneId, SonioxStreamToken[]> {
    const out = new Map<SonioxLaneId, SonioxStreamToken[]>();
    for (const lane of this.lanes) out.set(lane.id, []);

    const partnerLaneState = this.lanes.find((l) => l.id === 'partner');
    const thLaneState = this.lanes.find((l) => l.id === 'th');
    // Check finalized text only (not provisional), so a loanword arriving provisionally in Frame N
    // does not poison cross-frame loanword bridging when the trailing token arrives in Frame N+1.
    const partnerIdleAtStart =
      !partnerLaneState ||
      (!partnerLaneState.assembler.hasFinalizedText() &&
        !partnerLaneState.coalescer.hasActiveAsrTurn());
    const thIdleAtStart =
      !thLaneState ||
      (!thLaneState.assembler.hasFinalizedText() &&
        !thLaneState.coalescer.hasActiveAsrTurn());

    if (partnerIdleAtStart) this.clearActiveSpeakersForLane('partner');
    if (thIdleAtStart) this.clearActiveSpeakersForLane('th');

    // Gate explicit third-language LID tokens before routing (confidence-independent)
    const filteredTokens = tokens.filter(
      (tok) => !isStrayThirdLanguageNoiseToken(tok, this.partnerLang)
    );
    const strayNoiseCount = tokens.length - filteredTokens.length;
    if (strayNoiseCount > 0) {
      this.callbacks.onStrayNoiseTokens?.(strayNoiseCount);
    }

    // Pre-classify each token so isolated embedded loanwords/nouns flanked by the matrix
    // language stay in the speaker's lane when the opposite lane is completely idle.
    const rawLanes: Array<SpeechLaneId | null> = filteredTokens.map((tok) => {
      const text = typeof tok.text === 'string' ? tok.text : '';
      if (!text || text === '<end>' || text === '<fin>') return null;
      if (tok.translation_status === 'translation') return null;
      return classifySonioxTokenLane(tok, this.partnerLang);
    });

    const cursorLaneState = this.lanes.find((l) => l.id === this.lastLane);
    const cursorLaneIdleAtStart =
      !cursorLaneState ||
      (!cursorLaneState.assembler.hasFinalizedText() &&
        !cursorLaneState.coalescer.hasActiveAsrTurn());
    let sawClassifiedTokenInFrame = false;
    let cursor: SpeechLaneId = this.lastLane;
    let sawPartnerInFrame = !partnerIdleAtStart;
    let sawThaiInFrame = !thIdleAtStart;
    let sawThaiInTurn = Boolean(thLaneState?.assembler.hasFinalizedText());
    let sawPartnerInTurn = Boolean(partnerLaneState?.assembler.hasFinalizedText());
    const frameSpeakerLane = new Map<string, SpeechLaneId>(this.activeSpeakerLane);

    for (let i = 0; i < filteredTokens.length; i++) {
      const tok = filteredTokens[i];
      if (!tok) continue;
      const text = typeof tok.text === 'string' ? tok.text : '';
      if (!text) continue;
      if (text === '<end>' || text === '<fin>') {
        for (const lane of this.lanes) out.get(lane.id)!.push(tok);
        // Reset per-turn framing state after a turn boundary so a new utterance in the
        // same message frame starts with clean lookahead, speaker, & loanword-bridging state.
        sawClassifiedTokenInFrame = false;
        sawPartnerInFrame = false;
        sawThaiInFrame = false;
        sawThaiInTurn = false;
        sawPartnerInTurn = false;
        frameSpeakerLane.clear();
        this.activeSpeakerLane.clear();
        continue;
      }

      let resolvedRawLane: SpeechLaneId | null = rawLanes[i] ?? null;
      if (
        this.laneMode &&
        resolvedRawLane === null &&
        tok.translation_status !== 'translation' &&
        !sawClassifiedTokenInFrame &&
        cursorLaneIdleAtStart
      ) {
        // Leading untagged digits/punctuation (e.g. "500 บาท" after an English turn): look ahead
        // to the first classified token in this frame instead of inheriting the prior speaker's lane.
        resolvedRawLane = this.resolveLeadingUntaggedLane(
          rawLanes,
          filteredTokens,
          i
        );
      }

      const speakerId =
        typeof tok.speaker === 'string' && tok.speaker.trim()
          ? tok.speaker.trim()
          : '';
      const rawHasThai = THAI_CHAR_RE.test(text);
      const rawBoundSpeakerLane =
        this.laneMode && speakerId && tok.translation_status !== 'translation'
          ? frameSpeakerLane.get(speakerId)
          : undefined;
      // Never let activeSpeakerLane pin unambiguous Thai Unicode script into the partner lane
      // if a bilingual guest switches from Estonian/English to Thai (1-2 word bridged Thai
      // dish/place nouns are still preserved by step 2 below).
      const boundSpeakerLane =
        rawBoundSpeakerLane === 'partner' && rawHasThai
          ? undefined
          : rawBoundSpeakerLane;

      let lane: SpeechLaneId =
        tok.translation_status === 'translation'
          ? cursor
          : boundSpeakerLane ?? resolvedRawLane ?? cursor;
      if ((rawLanes[i] ?? null) !== null && tok.translation_status !== 'translation') {
        sawClassifiedTokenInFrame = true;
      }

      // 1. Bridge 1-2 isolated Latin loanwords (or "The <Noun>") inside Thai speech
      const canBridgeLoanwordStart =
        this.laneMode &&
        !boundSpeakerLane &&
        lane === 'partner' &&
        !sawPartnerInFrame &&
        cursor === 'th' &&
        tok.translation_status !== 'translation' &&
        (this.isIsolatedEmbeddedLoanword(text) || this.isCapitalizedLeadingThe(text));

      if (canBridgeLoanwordStart) {
        if (
          this.shouldBridgeLoanwordToThai(
            rawLanes,
            filteredTokens,
            i,
            text,
            sawThaiInTurn,
            partnerIdleAtStart
          )
        ) {
          lane = 'th';
        }
      }

      // 2. Symmetric bridging: 1-2 embedded Thai nouns/dishes/places inside EN/ET speech
      //    (e.g. "Let's eat ส้มตำ tonight", "I want ผัดไทย<end>") when Thai lane is idle,
      //    partner speech has ALREADY started in this turn, and no further Thai tokens appear
      //    later in the frame (preserving overlapping EN+TH cross-talk separation).
      const canBridgeThaiNounStart =
        this.laneMode &&
        !boundSpeakerLane &&
        lane === 'th' &&
        !sawThaiInFrame &&
        sawPartnerInTurn &&
        cursor === 'partner' &&
        tok.translation_status !== 'translation' &&
        this.isIsolatedEmbeddedThaiNoun(text);

      if (
        canBridgeThaiNounStart &&
        this.shouldBridgeThaiNounToPartner(
          rawLanes,
          filteredTokens,
          i,
          sawPartnerInTurn,
          thIdleAtStart
        )
      ) {
        lane = 'partner';
      }

      if (this.laneMode && speakerId && tok.translation_status !== 'translation') {
        if (rawHasThai && lane === 'th') {
          frameSpeakerLane.set(speakerId, 'th');
        } else if (
          !frameSpeakerLane.has(speakerId) &&
          (resolvedRawLane !== null || boundSpeakerLane)
        ) {
          frameSpeakerLane.set(speakerId, lane);
        }
        if (tok.is_final && frameSpeakerLane.has(speakerId)) {
          this.activeSpeakerLane.set(speakerId, frameSpeakerLane.get(speakerId)!);
        }
      }

      if (lane === 'partner' && tok.translation_status !== 'translation') {
        sawPartnerInFrame = true;
        if (LATIN_LETTER_RE.test(text)) {
          sawPartnerInTurn = true;
        }
      } else if (lane === 'th' && tok.translation_status !== 'translation') {
        sawThaiInFrame = true;
        if (THAI_CHAR_RE.test(text)) {
          sawThaiInTurn = true;
        }
      }
      cursor = lane;
      if (tok.is_final && tok.translation_status !== 'translation') {
        this.lastLane = lane;
      }
      out.get(lane)!.push(tok);
    }
    return out;
  }

  pushMessage(msg: SonioxStreamMessage): SonioxLaneRouterResult {
    if (msg.error_message || typeof msg.error_code === 'number') {
      return {
        error:
          msg.error_message || `Soniox stream error (${msg.error_code ?? 'unknown'}).`,
        hadInputDelta: false,
        completedTurn: false,
        receivedFinalizeAck: false,
      };
    }

    const result: SonioxLaneRouterResult = {
      hadInputDelta: false,
      completedTurn: false,
      receivedFinalizeAck: false,
      ...(typeof msg.final_audio_proc_ms === 'number' &&
      Number.isFinite(msg.final_audio_proc_ms)
        ? { finalAudioProcMs: msg.final_audio_proc_ms }
        : {}),
      ...(typeof msg.total_audio_proc_ms === 'number' &&
      Number.isFinite(msg.total_audio_proc_ms)
        ? { totalAudioProcMs: msg.total_audio_proc_ms }
        : {}),
    };

    if (!this.laneMode) {
      const lane = this.lanes[0];
      if (!lane) return result;
      const now = this.now();
      const hasTokensArray = Array.isArray(msg.tokens);
      if (hasTokensArray) {
        this.expireStaleLaneBeforeAppend(lane, now);
      }
      const rawTokens = hasTokensArray ? msg.tokens! : [];
      // Manual & directional streams share the strict third-language allowlist too.
      const filteredTokens = rawTokens.filter(
        (tok) => !isStrayThirdLanguageNoiseToken(tok, this.partnerLang)
      );
      const strayNoiseCount = rawTokens.length - filteredTokens.length;
      if (strayNoiseCount > 0) {
        this.callbacks.onStrayNoiseTokens?.(strayNoiseCount);
      }
      const allTokensStrippedAsStrayNoise =
        rawTokens.length > 0 && filteredTokens.length === 0;
      const speechTokens = filteredTokens.filter(
        (t) =>
          (t.text ?? '').trim() &&
          t.text !== '<end>' &&
          t.text !== '<fin>' &&
          t.translation_status !== 'translation'
      );
      if (speechTokens.length > 0) {
        this.noteLaneSpeechTokens(lane, speechTokens, now);
      }
      // Never synthesize `tokens: []` for metadata-only frames (`msg.tokens === undefined`):
      // the assembler would treat an explicit empty token array as a provisional retraction
      // and wipe live captions. Explicit empty token arrays are forwarded as-is, except
      // frames whose every token was stripped as stray third-language noise.
      const assembled = lane.assembler.pushMessage(
        hasTokensArray
          ? allTokensStrippedAsStrayNoise
            ? { ...msg, tokens: undefined }
            : { ...msg, tokens: filteredTokens }
          : { ...msg }
      );
      result.hadInputDelta = Boolean(assembled.inputDelta);
      result.completedTurn = Boolean(assembled.completedTurn);
      result.receivedFinalizeAck = assembled.receivedFinalizeAck;
      lane.coalescer.handleAssembleResult(assembled);
      if (!lane.assembler.hasPendingText()) {
        lane.lastProvisionalTokenSignature = '';
      }
      if (!lane.assembler.hasPendingText() && !lane.coalescer.hasActiveAsrTurn()) {
        lane.turnFirstActivityAt = 0;
        lane.turnSawProvisional = false;
      }
      this.syncLaneIdleTimer(lane, now);
      this.notifyLaneIdleIfIdle(lane);
      return result;
    }

    const now = this.now();
    if (!Array.isArray(msg.tokens)) {
      return result;
    }
    const tokens = msg.tokens;
    if (tokens.length === 0) {
      if (this.turnMode === 'auto') {
        for (const lane of this.lanes) {
          this.expireStaleLaneBeforeAppend(lane, now);
        }
      }
      // Explicit empty token array: forward to each lane assembler so provisional
      // captions retract cleanly (the assembler distinguishes [] from undefined).
      for (const lane of this.lanes) {
        const assembled = lane.assembler.pushMessage({ ...msg, tokens: [] });
        if (assembled.inputDelta) result.hadInputDelta = true;
        if (assembled.completedTurn) result.completedTurn = true;
        if (assembled.receivedFinalizeAck) result.receivedFinalizeAck = true;
        lane.coalescer.handleAssembleResult(assembled);
        if (!lane.assembler.hasPendingText()) {
          lane.lastProvisionalTokenSignature = '';
        }
        if (!lane.assembler.hasPendingText() && !lane.coalescer.hasActiveAsrTurn()) {
          const preserveEchoOnset =
            lane.turnFirstActivityAt > 0 &&
            Boolean(
              this.activeEchoGuard?.isEchoRisk(
                lane.id,
                now,
                lane.turnSawProvisional
              )
            ) &&
            now - lane.turnFirstActivityAt <= 1500;
          if (!preserveEchoOnset) {
            lane.turnFirstActivityAt = 0;
            lane.turnSawProvisional = false;
          }
        }
        this.syncLaneIdleTimer(lane, now);
        this.notifyLaneIdleIfIdle(lane);
      }
      return result;
    }

    if (this.turnMode === 'auto') {
      for (const lane of this.lanes) {
        this.expireStaleLaneBeforeAppend(lane, now);
      }
    }
    const allTokensStrippedAsStrayNoise = tokens.every((tok) =>
      isStrayThirdLanguageNoiseToken(tok, this.partnerLang)
    );
    const split = this.splitTokens(tokens);
    for (const lane of this.lanes) {
      const laneTokens = split.get(lane.id) ?? [];
      if (laneTokens.length === 0) {
        if (allTokensStrippedAsStrayNoise) {
          // A frame containing only stripped third-language noise must not wipe
          // active provisional captions on either language lane.
          this.syncLaneIdleTimer(lane, now);
          this.notifyLaneIdleIfIdle(lane);
          continue;
        }
        lane.assembler.clearProvisional();
        lane.lastProvisionalTokenSignature = '';
        if (!lane.assembler.hasPendingText() && !lane.coalescer.hasActiveAsrTurn()) {
          // Do not wipe a provisional echo onset timestamp on a single empty-lane frame
          // while playback echo risk is active, or finalizing echo in the next frame gets
          // a fake post-playback timestamp and escapes shouldDropAsEcho.
          const preserveEchoOnset =
            lane.turnFirstActivityAt > 0 &&
            Boolean(
              this.activeEchoGuard?.isEchoRisk(
                lane.id,
                now,
                lane.turnSawProvisional
              )
            ) &&
            now - lane.turnFirstActivityAt <= 1500;
          if (!preserveEchoOnset) {
            lane.turnFirstActivityAt = 0;
            lane.turnSawProvisional = false;
          }
        }
        this.syncLaneIdleTimer(lane, now);
        this.notifyLaneIdleIfIdle(lane);
        continue;
      }
      const speechTokens = laneTokens.filter(
        (t) =>
          (t.text ?? '').trim() &&
          t.text !== '<end>' &&
          t.text !== '<fin>' &&
          t.translation_status !== 'translation'
      );
      if (speechTokens.length > 0) {
        this.noteLaneSpeechTokens(lane, speechTokens, now);
      }
      const assembled = lane.assembler.pushMessage({ tokens: laneTokens });
      if (assembled.inputDelta) result.hadInputDelta = true;
      if (assembled.completedTurn) result.completedTurn = true;
      if (assembled.receivedFinalizeAck) result.receivedFinalizeAck = true;
      lane.coalescer.handleAssembleResult(assembled);
      if (!lane.assembler.hasPendingText()) {
        lane.lastProvisionalTokenSignature = '';
      }
      if (!lane.assembler.hasPendingText() && !lane.coalescer.hasActiveAsrTurn()) {
        lane.turnFirstActivityAt = 0;
        lane.turnSawProvisional = false;
      }
      this.syncLaneIdleTimer(lane, now);
      this.notifyLaneIdleIfIdle(lane);
    }

    if (!allTokensStrippedAsStrayNoise) {
      this.flushIdleLanesDuringCrossTalk(now);
    }
    return result;
  }

  /**
   * Soniox only emits `<end>` once the whole room goes quiet. When one partner has
   * finished a sentence while the other keeps talking, flush the quiet lane's
   * finalized words so its translation starts right away instead of waiting.
   */
  private flushIdleLanesDuringCrossTalk(now: number): void {
    if (!this.laneMode || this.turnMode !== 'auto') return;
    for (const lane of this.lanes) {
      const other = this.lanes.find((l) => l !== lane);
      if (!other) continue;
      const laneQuiet =
        lane.assembler.hasFinalizedText() &&
        !lane.assembler.hasProvisionalText() &&
        lane.lastTokenAt > 0 &&
        now - lane.lastTokenAt >= this.laneIdleFlushMs;
      const laneStale =
        lane.lastTokenAt > 0 &&
        now - lane.lastTokenAt >= this.staleCrossTalkFlushMs &&
        (lane.assembler.hasPendingText() ||
          lane.coalescer.hasActiveAsrTurn());
      if (!laneQuiet && !laneStale) continue;
      // Never let unconfirmed loudspeaker echo leaking into `other` lane prematurely
      // slice a real speaker's mid-sentence pause in `lane`.
      const otherInUnconfirmedEchoRisk =
        Boolean(this.activeEchoGuard) &&
        this.activeEchoGuard!.isEchoRisk(
          other.id,
          now,
          other.turnSawProvisional
        ) &&
        !this.hasUnheldCaptionInLane(other.id);
      if (otherInUnconfirmedEchoRisk) continue;
      const otherActive =
        other.assembler.hasProvisionalText() ||
        (other.lastTokenAt > 0 && now - other.lastTokenAt < LANE_OTHER_ACTIVE_WINDOW_MS);
      if (!otherActive) continue;
      if (laneQuiet) {
        const flushed = lane.assembler.flushFinalizedNow();
        if (flushed) {
          lane.coalescer.handleCompletedTurn(
            { ...flushed, reason: 'endpoint' },
            false
          );
        }
        if (!lane.assembler.hasPendingText()) {
          this.clearLaneIdleTimer(lane);
        }
        continue;
      }
      this.settleStaleLane(lane, {
        includeProvisional: true,
        emitEmptyIfMissing: true,
        dropReason: 'provisional_timeout',
      });
    }
  }

  // --- finalize / lifecycle -----------------------------------------------

  markPendingFlush(): void {
    for (const lane of this.lanes) {
      lane.assembler.markPendingFlush();
      lane.coalescer.resetEmptyGuard();
    }
  }

  hasPendingText(): boolean {
    return this.lanes.some((lane) => lane.assembler.hasPendingText());
  }

  hasPendingHold(): boolean {
    return this.lanes.some((lane) => lane.coalescer.hasPendingHold());
  }

  flushPendingNow(): void {
    for (const lane of this.lanes) lane.coalescer.flushPendingNow();
  }

  /**
   * Flushes any pending turn/coalescer hold immediately before an STT socket
   * swap or rotation. `forceFlush` can re-enter a coalescer hold for ambiguous
   * completed turns and arm a new timer; immediately flushing again guarantees
   * no stale coalescer timer outlives the socket swap and later bursts turns.
   */
  flushBeforeSocketSwap(emitEmptyIfMissing = false): void {
    this.clearAllLaneIdleTimers();
    if (this.hasPendingText() || this.hasPendingHold()) {
      this.forceFlush(emitEmptyIfMissing);
    } else if (emitEmptyIfMissing) {
      this.handleMissingTurn(true);
    }
    this.flushPendingNow();
    this.flushPendingNow();
    this.clearAllLaneIdleTimers();
  }

  /**
   * Settles lanes after a finalize request produced no completed turn. Lanes that
   * streamed captions get their pending/empty settlement; if no lane was active, a
   * single empty completion is emitted (matching single-assembler behaviour).
   */
  handleMissingTurn(emitEmptyIfMissing: boolean): void {
    this.clearAllLaneIdleTimers();
    if (!this.laneMode) {
      this.lanes[0]?.coalescer.handleCompletedTurn(null, emitEmptyIfMissing);
      return;
    }
    let handled = false;
    for (const lane of this.lanes) {
      if (lane.coalescer.hasActiveAsrTurn()) {
        lane.coalescer.handleCompletedTurn(null, emitEmptyIfMissing);
        handled = true;
      }
    }
    if (!handled) {
      this.lanes[0]?.coalescer.handleCompletedTurn(null, emitEmptyIfMissing);
    }
  }

  /** Local fallback when Soniox never acknowledges a finalize request. */
  forceFlush(emitEmptyIfMissing: boolean): void {
    this.clearAllLaneIdleTimers();
    if (!this.laneMode) {
      const lane = this.lanes[0];
      if (!lane) return;
      lane.coalescer.handleCompletedTurn(lane.assembler.forceFlushNow(), emitEmptyIfMissing);
      return;
    }
    let handled = false;
    for (const lane of this.lanes) {
      const forced = lane.assembler.forceFlushNow();
      if (forced) {
        lane.coalescer.handleCompletedTurn(forced, false);
        handled = true;
      } else if (lane.coalescer.hasActiveAsrTurn()) {
        lane.coalescer.handleCompletedTurn(null, emitEmptyIfMissing);
        handled = true;
      }
    }
    if (!handled) {
      this.lanes[0]?.coalescer.handleCompletedTurn(null, emitEmptyIfMissing);
    }
    this.clearAllLaneIdleTimers();
  }

  abortOnClose(): void {
    this.lifecycleClosed = true;
    this.clearAllLaneIdleTimers();
    for (const lane of this.lanes) {
      lane.coalescer.abortOnClose();
      lane.turnFirstActivityAt = 0;
      lane.turnSawProvisional = false;
      lane.lastProvisionalTokenSignature = '';
    }
    this.captions.clear();
    this.activeSpeakerLane.clear();
  }

  dispose(): void {
    this.lifecycleClosed = true;
    this.clearAllLaneIdleTimers();
    for (const lane of this.lanes) {
      lane.coalescer.dispose();
      lane.turnFirstActivityAt = 0;
      lane.turnSawProvisional = false;
      lane.lastProvisionalTokenSignature = '';
    }
    this.captions.clear();
    this.activeSpeakerLane.clear();
  }
}
