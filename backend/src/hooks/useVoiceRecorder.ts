import { useCallback, useMemo, useRef } from 'react';
import { computeAdaptiveFilterParams } from '../utils/audioFilterLogic';
import type { ClientDevConfig, ServerDevConfig } from '../utils/devSettings';
import { useAudioPlayback } from './audio/useAudioPlayback';
import { useLiveVoiceSession } from './audio/useLiveVoiceSession';

export interface UseVoiceRecorderOptions {
  clientDevConfig?: ClientDevConfig;
  serverDevOverrides?: Partial<ServerDevConfig>;
  showDiagnosticsHud?: boolean;
}

export type {
  ActiveMicTarget,
  GatheringSpeakerUpdateInput,
  LiveMemoryUpdate,
  LiveStartParams,
  LiveStreamState,
  LiveStreamUpdate,
} from './audio/audioUtils';

/**
 * Unified voice capture, Gemini 4 Live / Soniox streaming, and TTS playback facade.
 * Shares ambient noise floor estimation seamlessly across Face-to-Face, Auto Live, and Walkie-Talkie modes.
 */
export function useVoiceRecorder(options?: UseVoiceRecorderOptions) {
  const lastNoiseFloorRef = useRef<number>(0.005);
  const isExternalPlaybackActiveRef = useRef<boolean>(false);
  const externalPlaybackEndedAtRef = useRef<number>(0);

  const playback = useAudioPlayback({
    isPlaybackActiveRef: isExternalPlaybackActiveRef,
    onPlaybackEnd: () => {
      externalPlaybackEndedAtRef.current = Date.now();
    },
  });

  const live = useLiveVoiceSession({
    lastNoiseFloorRef,
    stopAudioPlayback: playback.stopAudioPlayback,
    isExternalPlaybackActiveRef,
    externalPlaybackEndedAtRef,
    clientDevConfig: options?.clientDevConfig,
    serverDevOverrides: options?.serverDevOverrides,
    showDiagnosticsHud: options?.showDiagnosticsHud,
  });

  const getIsAmbientNoisy = useCallback(
    () =>
      computeAdaptiveFilterParams(lastNoiseFloorRef.current).ambientIntensity >=
      0.45,
    []
  );

  return useMemo(
    () => ({
      isRecording: false,
      isStreamingLive: live.isStreamingLive,
      liveState: live.liveState,
      isLiveMuted: live.isLiveMuted,
      isAudioUnlockNeeded: live.isAudioUnlockNeeded,
      liveDiagnostics: live.liveDiagnostics,
      activeSpeaker: live.activeSpeaker,
      audioLevel: live.audioLevel,
      isVoiceDetected: live.isVoiceDetected,
      startLiveStream: live.startLiveStream,
      stopLiveStream: live.stopLiveStream,
      finishLiveTurn: live.finishLiveTurn,
      getCapturedManualInputWavBase64: live.getCapturedManualInputWavBase64,
      toggleLiveMute: live.toggleLiveMute,
      interruptLivePlayback: live.interruptLivePlayback,
      setVoiceOutputMuted: live.setVoiceOutputMuted,
      commitLiveTurn: live.commitLiveTurn,
      updateLiveTone: live.updateLiveTone,
      updateLiveGenders: live.updateLiveGenders,
      updateLiveMemory: live.updateLiveMemory,
      updateGatheringSpeaker: live.updateGatheringSpeaker,
      updateLiveDevConfig: live.updateLiveDevConfig,
      playAudioDataUrl: playback.playAudioDataUrl,
      stopAudioPlayback: playback.stopAudioPlayback,
      unlockAudio: playback.unlockAudio,
      acquireWakeLock: live.acquireWakeLock,
      releaseWakeLock: live.releaseWakeLock,
      getIsAmbientNoisy,
    }),
    [
      getIsAmbientNoisy,
      live.acquireWakeLock,
      live.activeSpeaker,
      live.audioLevel,
      live.commitLiveTurn,
      live.finishLiveTurn,
      live.getCapturedManualInputWavBase64,
      live.interruptLivePlayback,
      live.isAudioUnlockNeeded,
      live.isLiveMuted,
      live.isStreamingLive,
      live.isVoiceDetected,
      live.liveDiagnostics,
      live.liveState,
      live.releaseWakeLock,
      live.setVoiceOutputMuted,
      live.startLiveStream,
      live.stopLiveStream,
      live.toggleLiveMute,
      live.updateGatheringSpeaker,
      live.updateLiveDevConfig,
      live.updateLiveGenders,
      live.updateLiveMemory,
      live.updateLiveTone,
      playback.playAudioDataUrl,
      playback.stopAudioPlayback,
      playback.unlockAudio,
    ]
  );
}
