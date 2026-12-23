// Domain modules re-exported here for ergonomic imports and backwards compatibility
export {
  createSilencePcm16Base64,
  estimatePcm16ChunksDurationMs,
  float32ToInt16Base64,
  pcm24kChunksToWavDataUrl,
  pcmBase64ToFloat32,
  pcmChunksToWavBase64,
  resampleFloat32,
  resolveVoiceNameForGender,
} from './audioCodec.ts';

export {
  cleanLiveTranscript,
  detectPrimaryLanguage,
  isForeignOrNoiseHallucination,
  isInterpreterMetaCommentary,
  isLikelyPlaybackEcho,
  isSameLanguageEcho,
  prepareLiveTurnCommit,
  resolveLiveTurnLanguages,
  sanitizeLivePreviewInput,
} from './liveTranscriptLogic.ts';

export {
  buildLiveInterpreterInstruction,
  buildLiveToneUpdateCue,
  buildNativeTranslationPrompt,
  buildNativeTranslationUserContent,
  escapePromptTranscript,
  parseTranslationResponse,
  resolveEffectiveRegister,
  resolveEffectiveThaiPoliteParticle,
  sanitizePromptContextHistory,
  type EffectiveRegisterProfileInput,
  type EffectiveSpeechRegister,
  type EffectiveThaiPoliteParticleProfile,
  type NativeTranslationPartnerProfileInput,
  type PartnerProfile,
  type ThaiPoliteParticle,
  type ThaiSpeechRegister,
} from './translationPrompts.ts';

export {
  describeGuardrailRejection,
  evaluateTranslationGuardrail,
  type EvaluateTranslationGuardrailParams,
  type TranslationGuardrailReason,
  type TranslationGuardrailResult,
} from './translationGuardrail.ts';
