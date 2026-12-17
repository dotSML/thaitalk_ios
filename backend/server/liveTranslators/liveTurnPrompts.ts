import { ThinkingLevel } from '@google/genai';
import type {
  ContextMessage,
  LanguageCode,
  LiveScenePreset,
  LiveThinkingLevel,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UncertainSpan,
} from '../../src/types/translator.ts';
import {
  buildSonioxToGeminiLiveSystemInstruction,
  buildSonioxToGeminiLiveTurnPrompt,
} from '../../src/utils/sonioxLiveLogic.ts';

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
}

/**
 * Single source of truth for the cache-stable `systemInstruction` and per-turn
 * `turnPrompt` used by LLM live-turn translators (`gemini-4-hydrogen`,
 * `gemini-4-neon`, `claude-haiku-5-5`, `gpt-6-luna-fast`). Shared by the production translator
 * and the offline evaluation harness so prompt changes stay in lockstep.
 */
export function buildLiveLlmTurnPrompts(params: LiveLlmTurnPromptParams): {
  systemInstruction: string;
  turnPrompt: string;
} {
  const systemInstruction = buildSonioxToGeminiLiveSystemInstruction({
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
    ...(params.gatheringMode ? { gatheringMode: true } : {}),
  });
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
