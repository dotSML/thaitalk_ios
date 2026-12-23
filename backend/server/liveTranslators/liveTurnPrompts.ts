import { ThinkingLevel } from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  LiveDirection,
  LiveScenePreset,
  LiveThinkingLevel,
  PartnerLanguage,
  PartnerProfile,
  SpeakerGender,
  SpeakerMemory,
  ThaiPoliteParticle,
  ToneRegister,
  UncertainSpan,
} from '../shared/types/translator.ts';
import {
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
} from '../shared/utils/sonioxLiveLogic.ts';
import {
  resolveEffectiveRegister,
  resolveEffectiveThaiPoliteParticle,
} from '../shared/utils/translationPrompts.ts';

export function toGeminiThinkingLevel(level: LiveThinkingLevel): ThinkingLevel {
  switch (level) {
    case 'minimal':
      return ThinkingLevel.MINIMAL;
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    case 'high':
      return ThinkingLevel.HIGH;
  }
}

export interface LiveLlmTurnPromptParams {
  partnerLang: PartnerLanguage;
  tone: ToneRegister;
  enSpeakerGender: SpeakerGender;
  thSpeakerGender: SpeakerGender;
  enSpeakerName: string;
  thSpeakerName: string;
  speakerMemory?: SpeakerMemory;
  scenePreset?: LiveScenePreset;
  directionLock: 'to-th' | 'to-partner';
  gatheringMode?: boolean;
  text: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  speakerGender: SpeakerGender;
  speakerGenderOverride?: SpeakerGender;
  speakerLabel?: string;
  recentContext?: ContextMessage[];
  maxContextTurns?: number;
  uncertainSpans?: UncertainSpan[];
  partnerProfile?: PartnerProfile;
}

export interface LivePartnerProfilePromptContext {
  speakerGender?: SpeakerGender | null;
  targetLang?: LanguageCode;
  directionLock?: 'to-th' | 'to-partner';
  direction?: LiveDirection;
  /** Active user-selected tone so untouched default profiles never downgrade it. */
  tone?: ToneRegister;
}

export type LivePartnerProfileInput = Omit<PartnerProfile, 'politeParticle'> & {
  politeParticle?: ThaiPoliteParticle | 'na';
};

function isThaiTargetForPromptContext(
  context?: LivePartnerProfilePromptContext
): boolean {
  if (!context) return true;
  if (context.targetLang !== undefined) return context.targetLang === 'th';
  if (context.directionLock !== undefined) {
    return context.directionLock === 'to-th';
  }
  if (context.direction !== undefined) {
    return (
      context.direction === 'auto' ||
      context.direction === 'en-to-th' ||
      context.direction === 'et-to-th'
    );
  }
  return true;
}

/**
 * Formats the partner register/particle/glossary block shared by live system
 * instructions. Thai polite particles are only appended when the output target
 * is Thai, and are resolved against the active speaker's gender so a female
 * Thai partner's `kha` preference never forces a male EN/ET speaker to say ค่ะ.
 */
export function formatLivePartnerProfilePromptBlock(
  profile?: LivePartnerProfileInput | null,
  context?: LivePartnerProfilePromptContext
): string {
  if (!profile) return '';
  const lines: string[] = [];
  const effectiveRegister = resolveEffectiveRegister({
    tone: context?.tone,
    partnerProfile: profile,
  });
  if (profile.register) {
    lines.push(`Register: ${effectiveRegister}.`);
  }
  if (
    isThaiTargetForPromptContext(context) &&
    profile.politeParticle !== undefined
  ) {
    const isUntouchedDefaultProfile =
      profile.register === 'casual' &&
      profile.politeParticle === 'none';
    const mandatesPoliteEndings =
      effectiveRegister === 'polite' ||
      effectiveRegister === 'formal' ||
      profile.relationshipPreset === 'elder' ||
      profile.relationshipPreset === 'service';
    let resolvedParticle = resolveEffectiveThaiPoliteParticle({
      speakerGender: context?.speakerGender,
      profile,
    });
    if (resolvedParticle === 'none' && mandatesPoliteEndings) {
      // Elder/service presets and polite/formal registers mandate polite
      // endings: derive the particle from the active speaker's gender instead
      // of emitting "Polite particle: none.".
      resolvedParticle =
        context?.speakerGender === 'male'
          ? 'khrap'
          : context?.speakerGender === 'female'
          ? 'kha'
          : undefined;
    } else if (
      isUntouchedDefaultProfile &&
      resolvedParticle === 'none' &&
      (effectiveRegister === 'couple' ||
        (context?.tone && context.tone !== 'casual'))
    ) {
      // Couple tone from an untouched default profile: omit the profile's
      // default "none" so it does not contradict affectionate couple Thai.
      resolvedParticle = undefined;
    }
    if (resolvedParticle !== undefined) {
      const rawParticle = resolvedParticle as string;
      const particleLabel =
        rawParticle === 'khrap'
          ? 'ครับ'
          : rawParticle === 'kha'
          ? 'ค่ะ'
          : rawParticle === 'na'
          ? 'นะ'
          : 'none';
      lines.push(`Polite particle: ${particleLabel}.`);
    }
  }
  const glossary = Object.entries(profile.customGlossary ?? {})
    .slice(0, 24)
    .map(([source, target]) => {
      const cleanSource = String(source).slice(0, 48);
      const cleanTarget = String(target).slice(0, 48);
      return `"${cleanSource}" -> "${cleanTarget}"`;
    })
    .filter((line) => line.length > 8);
  if (glossary.length > 0) {
    lines.push(`Preferred glossary: ${glossary.join('; ')}.`);
  }
  return lines.join('\n');
}

export function applyPartnerProfileToInstruction(
  instruction: string,
  profile?: LivePartnerProfileInput | null,
  context?: LivePartnerProfilePromptContext
): string {
  const block = formatLivePartnerProfilePromptBlock(profile, context);
  return block ? `${instruction}\n${block}` : instruction;
}

/**
 * Single source of truth for the cache-stable `systemInstruction` and per-turn
 * `turnPrompt` used by LLM live-turn translators (`gemini-4-helium`,
 * `gemini-4-neon`, `claude-haiku-5-5`, `gpt-6-luna-fast`). Shared by the production translator
 * and the offline evaluation harness so prompt changes stay in lockstep.
 */
export function buildLiveLlmTurnPrompts(params: LiveLlmTurnPromptParams): {
  systemInstruction: string;
  turnPrompt: string;
} {
  const systemInstruction = applyPartnerProfileToInstruction(
    buildSonioxToGeminiLiveSystemInstruction({
      partnerLang: params.partnerLang,
      tone: params.tone,
      enSpeakerGender: params.enSpeakerGender,
      thSpeakerGender: params.thSpeakerGender,
      enSpeakerName: params.enSpeakerName,
      thSpeakerName: params.thSpeakerName,
      speakerMemory: params.speakerMemory,
      scenePreset: params.scenePreset,
      outputMode: 'text',
      directionLock: params.directionLock,
      ...(params.partnerProfile?.relationshipPreset
        ? { relationshipPreset: params.partnerProfile.relationshipPreset }
        : {}),
      ...(params.gatheringMode ? { gatheringMode: true } : {}),
    }),
    params.partnerProfile,
    {
      speakerGender: params.speakerGenderOverride ?? params.speakerGender,
      targetLang: params.targetLang,
      directionLock: params.directionLock,
      tone: params.tone,
    }
  );
  const turnPrompt = buildSonioxToGeminiLiveTurnPrompt({
    text: params.text,
    sourceLang: params.sourceLang,
    targetLang: params.targetLang,
    tone: params.tone,
    speakerGender: params.speakerGender,
    ...(params.gatheringMode ? { gatheringMode: true } : {}),
    ...(params.speakerLabel ? { speakerLabel: params.speakerLabel } : {}),
    ...(params.gatheringMode && params.speakerGenderOverride
      ? { speakerGenderOverride: params.speakerGenderOverride }
      : {}),
    recentContext: params.recentContext,
    maxContextTurns: params.maxContextTurns,
    uncertainSpans: params.uncertainSpans,
    partnerLang: params.partnerLang,
  });
  return { systemInstruction, turnPrompt };
}
