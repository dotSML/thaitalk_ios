import { ThinkingLevel } from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  LiveScenePreset,
  LiveThinkingLevel,
  PartnerLanguage,
  PartnerProfile,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UncertainSpan,
} from '../shared/types/translator.ts';
import {
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
} from '../shared/utils/sonioxLiveLogic.ts';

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

/** Formats the partner register/particle/glossary block shared by live system instructions. */
export function formatLivePartnerProfilePromptBlock(
  profile?: PartnerProfile | null
): string {
  if (!profile) return '';
  const lines: string[] = [];
  if (profile.register) {
    lines.push(`Register: ${profile.register}.`);
  }
  if (profile.politeParticle) {
    const particleLabel =
      profile.politeParticle === 'khrap'
        ? 'ครับ'
        : profile.politeParticle === 'kha'
        ? 'ค่ะ'
        : 'none';
    lines.push(`Polite particle: ${particleLabel}.`);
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
  profile?: PartnerProfile | null
): string {
  const block = formatLivePartnerProfilePromptBlock(profile);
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
    params.partnerProfile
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
