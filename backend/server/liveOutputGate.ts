import type {
  ContextMessage,
  LanguageCode,
  PartnerLanguage,
} from './shared/types/translator.ts';
import {
  isInterpreterMetaCommentary,
  isSameLanguageEcho,
} from './shared/utils/liveTranscriptLogic.ts';
import {
  isInvalidLiveTranslationOutput,
  isStaleContextParrotOutput,
  shouldReleaseLiveOpeningBuffer,
} from './shared/utils/sonioxLiveLogic.ts';
import { evaluateTranslationGuardrail } from './shared/utils/translationGuardrail.ts';

/** Maximum time audio may be held waiting for a matching validated transcript. */
export const LIVE_AUDIO_HOLD_BUDGET_MS = 400;

/** Decoded-byte ceiling for buffered upstream audio queues (in addition to frame caps). */
export const MAX_PENDING_BASE64_AUDIO_BYTES = 384_000;

export type LiveOutputGateReason =
  | 'empty_output'
  | 'length_ratio'
  | 'script_purity'
  | 'meta_commentary'
  | 'parenthetical_gloss'
  | 'repetition_loop'
  | 'invalid_live_output'
  | 'echo'
  | 'stale_context_parrot';

export interface LiveOutputGateParams {
  outputText: string;
  sourceText?: string;
  /** Optional override used only for the guardrail's source-length/script comparison. */
  guardrailSourceText?: string;
  targetLang?: LanguageCode;
  sourceLang?: LanguageCode;
  partnerLang?: PartnerLanguage;
  isFinal?: boolean;
  knownTerms?: string[];
  recentContext?: ContextMessage[];
}

export interface LiveOutputGateResult {
  ok: boolean;
  reason?: LiveOutputGateReason;
  detail?: string;
}

/**
 * Shared server-side output validation gate used by every live emitting bridge
 * and `streamLiveTextTranslation`. Runs the deterministic translation guardrail,
 * interpreter meta-commentary detection, same-language echo rejection, stale
 * context parrot rejection, and invalid-live-output checks.
 */
export function evaluateLiveOutputGate(
  params: LiveOutputGateParams
): LiveOutputGateResult {
  const output = params.outputText.trim();
  if (!output) {
    return { ok: false, reason: 'empty_output', detail: 'empty output' };
  }

  if (params.targetLang) {
    const guardrail = evaluateTranslationGuardrail({
      sourceText:
        params.guardrailSourceText ?? params.sourceText ?? '',
      outputText: output,
      targetLang: params.targetLang,
      ...(params.sourceLang ? { sourceLang: params.sourceLang } : {}),
    });
    if (!guardrail.ok) {
      return {
        ok: false,
        reason: guardrail.reason ?? 'meta_commentary',
        ...(guardrail.detail ? { detail: guardrail.detail } : {}),
      };
    }
  }

  const effectivePartnerLang: PartnerLanguage =
    params.partnerLang ?? (params.targetLang === 'et' ? 'et' : 'en');
  const source = params.sourceText ?? '';

  if (isInterpreterMetaCommentary(output, source, effectivePartnerLang)) {
    return {
      ok: false,
      reason: 'meta_commentary',
      detail: 'interpreter meta-commentary',
    };
  }

  if (source.trim() && isSameLanguageEcho(source, output, effectivePartnerLang)) {
    return {
      ok: false,
      reason: 'echo',
      detail: 'same-language echo of source speech',
    };
  }

  if (
    params.recentContext &&
    params.recentContext.length > 0 &&
    isStaleContextParrotOutput({
      outputText: output,
      sourceText: source,
      recentContext: params.recentContext,
    })
  ) {
    return {
      ok: false,
      reason: 'stale_context_parrot',
      detail: 'parroted stale context output',
    };
  }

  if (
    params.targetLang &&
    isInvalidLiveTranslationOutput({
      outputText: output,
      sourceText: source,
      targetLang: params.targetLang,
      partnerLang: effectivePartnerLang,
      isFinal: Boolean(params.isFinal),
      ...(params.knownTerms ? { knownTerms: params.knownTerms } : {}),
    })
  ) {
    return {
      ok: false,
      reason: 'invalid_live_output',
      detail: 'invalid live translation output',
    };
  }

  return { ok: true };
}

/**
 * True when an opening validation buffer has accumulated enough validated
 * target-language text to release buffered transcripts/audio into live output.
 */
export function shouldReleaseLiveOutputBuffer(
  params: LiveOutputGateParams
): boolean {
  const verdict = evaluateLiveOutputGate({ ...params, isFinal: false });
  if (!verdict.ok) return false;
  if (!params.targetLang) return true;
  return shouldReleaseLiveOpeningBuffer({
    outputText: params.outputText,
    sourceText: params.sourceText ?? '',
    targetLang: params.targetLang,
    partnerLang: params.partnerLang,
    recentContext: params.recentContext,
  });
}

/** Estimated decoded byte length of a base64 audio payload (without allocating a Buffer). */
export function decodedBase64ByteLength(base64: string): number {
  if (!base64) return 0;
  let padding = 0;
  if (base64.endsWith('==')) padding = 2;
  else if (base64.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}
