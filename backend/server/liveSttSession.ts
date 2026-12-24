import type { LiveSttBackend, PartnerLanguage, LiveDirection } from './shared/types/translator.ts';
import type { SonioxLiveStartPayload } from './shared/utils/sonioxLiveLogic.ts';
import type {
  LiveSttSession,
  ConnectUnifiedLiveBridgeOptions,
} from './liveBridgeTypes.ts';
import {
  GeminiTranscribeSttSession,
  type GeminiTranscribeSttSessionOptions,
} from './geminiTranscribeSttSession.ts';
import { SonioxSttSession } from './sonioxSttSession.ts';

export interface ConnectLiveSttSessionParams {
  backend: LiveSttBackend;
  options: ConnectUnifiedLiveBridgeOptions;
  isAborted: () => boolean;
  buildSonioxStartConfig: () => SonioxLiveStartPayload;
  buildGeminiSessionHints: GeminiTranscribeSttSessionOptions['buildSessionHints'];
  getAsrStallTimeoutMs: () => number;
}

const THAI_LANGUAGE_CODE = 'th-TH';

export function resolveGeminiTranscribeLanguageCodes(
  direction: LiveDirection,
  partnerLang: PartnerLanguage
): string[] {
  const partnerCode = partnerLang === 'et' ? 'et-EE' : 'en-US';
  if (direction === 'auto') return [partnerCode, THAI_LANGUAGE_CODE];
  if (direction === 'en-to-th' || direction === 'et-to-th') {
    return [partnerCode];
  }
  return [THAI_LANGUAGE_CODE];
}

export async function connectLiveSttSession(
  params: ConnectLiveSttSessionParams
): Promise<LiveSttSession> {
  const { backend, options, isAborted } = params;

  if (backend === 'gemini-transcribe-live-1') {
    const geminiKey =
      options.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim();
    if (!geminiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Please check your Secrets settings.'
      );
    }
    return GeminiTranscribeSttSession.connect({
      apiKey: geminiKey,
      inputSampleRate: options.params.inputSampleRate === 8000 ? 8000 : 16000,
      turnMode: options.params.turnMode,
      isAborted,
      buildSessionHints: params.buildGeminiSessionHints,
      ...(options.openGeminiTranscribeSession
        ? { openSession: options.openGeminiTranscribeSession }
        : {}),
      ...(options.sttConnectTimeoutMs !== undefined
        ? { connectTimeoutMs: options.sttConnectTimeoutMs }
        : {}),
      ...(options.geminiSttMaxSessionMs !== undefined
        ? { maxSessionMs: options.geminiSttMaxSessionMs }
        : {}),
      ...(options.geminiSttRotationLeadMs !== undefined
        ? { rotationLeadMs: options.geminiSttRotationLeadMs }
        : {}),
      logPrefix: '[UnifiedLiveBridge][GeminiSTT]',
    });
  }

  return SonioxSttSession.connect({
    apiKey: options.apiKey,
    inputSampleRate: options.params.inputSampleRate === 8000 ? 8000 : 16000,
    ambientNoisy: Boolean(options.params.ambientNoisy),
    isAborted,
    buildStartConfig: params.buildSonioxStartConfig,
    candidateUrls: options.sttCandidateUrls,
    regionPreference: options.params.devConfig?.sonioxRegion,
    webSocketFactory: options.webSocketFactory,
    connectTimeoutMs: options.sttConnectTimeoutMs,
    verifyTimeoutMs: options.sttVerifyTimeoutMs,
    hedgeDelayMs: options.sttHedgeDelayMs,
    pingIntervalMs: options.sttPingIntervalMs,
    staleTimeoutMs: options.sttStaleTimeoutMs,
    asrStallTimeoutMs: options.sttAsrStallTimeoutMs,
    getAsrStallTimeoutMs: params.getAsrStallTimeoutMs,
    refreshIdleDelayMs: options.sttRefreshIdleDelayMs,
    ...(options.sttMaxSessionMs !== undefined
      ? { maxSessionMs: options.sttMaxSessionMs }
      : {}),
    maxBufferedBytes: options.maxSonioxWsBufferedBytes,
    logPrefix: '[UnifiedLiveBridge]',
  });
}
