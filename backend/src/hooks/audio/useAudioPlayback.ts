import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import {
  computeSpeechPlaybackGain,
  shouldResumeAudioContextState,
} from '../../utils/audioPlaybackLogic';
import { shouldRecoverOnPageShow } from '../../utils/appLifecycleLogic';
import {
  createSpeechOutputBus,
  getAudioContextCtor,
  playSilentAudioUnlockProbe,
  resumeAudioContextBounded,
  type SpeechOutputBus,
} from './audioUtils';

interface UseAudioPlaybackOptions {
  isPlaybackActiveRef?: MutableRefObject<boolean>;
  onPlaybackEnd?: () => void;
}

/**
 * Manages WAV/data-URL playback with Web Audio API decoding and HTMLAudio fallback
 * for reliable playback across iOS Safari, standalone PWAs, and desktop browsers.
 */
export function useAudioPlayback(options?: UseAudioPlaybackOptions) {
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeAudioUrlRef = useRef<string | null>(null);
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const playbackBusRef = useRef<SpeechOutputBus | null>(null);
  const playbackSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const playbackGenRef = useRef<number>(0);
  const playbackCtxStaleRef = useRef<boolean>(false);
  const activePlaybackDoneRef = useRef<(() => void) | null>(null);
  const isPlaybackActiveRef = options?.isPlaybackActiveRef;
  const onPlaybackEndRef = useRef(options?.onPlaybackEnd);
  onPlaybackEndRef.current = options?.onPlaybackEnd;

  const markPlaybackStarted = useCallback(() => {
    if (isPlaybackActiveRef) {
      isPlaybackActiveRef.current = true;
    }
  }, [isPlaybackActiveRef]);

  const markPlaybackEnded = useCallback(() => {
    const wasActive = isPlaybackActiveRef ? isPlaybackActiveRef.current : false;
    if (isPlaybackActiveRef) {
      isPlaybackActiveRef.current = false;
    }
    if (wasActive) {
      onPlaybackEndRef.current?.();
    }
    if (activePlaybackDoneRef.current) {
      const done = activePlaybackDoneRef.current;
      activePlaybackDoneRef.current = null;
      done();
    }
  }, [isPlaybackActiveRef]);

  const closePlaybackContextNow = useCallback((bumpGen = true) => {
    if (bumpGen) {
      playbackGenRef.current += 1;
    }
    playbackBusRef.current?.disconnect();
    playbackBusRef.current = null;
    const stale = playbackCtxRef.current;
    playbackCtxRef.current = null;
    if (stale) {
      stale.onstatechange = null;
      if (stale.state !== 'closed') {
        stale.close().catch(() => {});
      }
    }
  }, []);

  const unlockAudio = useCallback(() => {
    try {
      const AudioCtx = getAudioContextCtor();
      if (!AudioCtx) return;
      const curState = playbackCtxRef.current?.state;
      if (
        !playbackCtxRef.current ||
        playbackCtxStaleRef.current ||
        curState === 'closed' ||
        curState === 'interrupted'
      ) {
        closePlaybackContextNow();
        const nextCtx = new AudioCtx();
        playbackCtxRef.current = nextCtx;
        playbackBusRef.current = createSpeechOutputBus(nextCtx, 1.8);
        playbackCtxStaleRef.current = false;
      }
      if (shouldResumeAudioContextState(playbackCtxRef.current.state)) {
        playbackCtxRef.current.resume().catch(() => {});
      }
      playSilentAudioUnlockProbe(playbackCtxRef.current);
    } catch {
      // Ignore if AudioContext cannot be created
    }
  }, [closePlaybackContextNow]);

  const stopAudioPlayback = useCallback(() => {
    playbackGenRef.current += 1;
    if (playbackCtxRef.current) {
      playbackCtxRef.current.onstatechange = null;
    }
    if (playbackSourceRef.current) {
      try {
        playbackSourceRef.current.onended = null;
        playbackSourceRef.current.stop();
        playbackSourceRef.current.disconnect();
      } catch {
        // Ignore already stopped source
      }
      playbackSourceRef.current = null;
    }
    if (activeAudioRef.current) {
      activeAudioRef.current.onended = null;
      activeAudioRef.current.onerror = null;
      activeAudioRef.current.pause();
      activeAudioRef.current = null;
    }
    if (activeAudioUrlRef.current) {
      URL.revokeObjectURL(activeAudioUrlRef.current);
      activeAudioUrlRef.current = null;
    }
    markPlaybackEnded();
  }, [markPlaybackEnded]);

  const playAudioDataUrl = useCallback(
    async (dataUrl: string): Promise<void> => {
      stopAudioPlayback();
      const myGen = playbackGenRef.current;

      const base64Part = dataUrl.includes(',')
        ? (dataUrl.split(',')[1] ?? '')
        : dataUrl;
      const mimeMatch = dataUrl.match(/^data:([^;]+);/);
      const mimeType = mimeMatch ? mimeMatch[1] : 'audio/wav';

      const playHtmlAudio = (src: string, revokeObjectUrl?: string) =>
        new Promise<void>((resolve, reject) => {
          if (playbackGenRef.current !== myGen) {
            if (revokeObjectUrl) URL.revokeObjectURL(revokeObjectUrl);
            resolve();
            return;
          }
          const audio = new Audio(src);
          activeAudioRef.current = audio;
          let settled = false;
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            audio.onended = null;
            audio.onerror = null;
            if (activeAudioRef.current === audio) {
              activeAudioRef.current = null;
            }
            if (revokeObjectUrl && activeAudioUrlRef.current === revokeObjectUrl) {
              URL.revokeObjectURL(revokeObjectUrl);
              activeAudioUrlRef.current = null;
            }
            markPlaybackEnded();
            if (err) reject(err);
            else resolve();
          };
          activePlaybackDoneRef.current = () => finish();
          markPlaybackStarted();
          audio.onended = () => finish();
          audio.onerror = () => finish(new Error('Audio playback failed.'));
          audio.play().catch((playErr) => finish(playErr));
        });

      try {
        const binary = atob(base64Part);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }

        const AudioCtx = getAudioContextCtor();
        if (AudioCtx) {
          const curState = playbackCtxRef.current?.state;
          if (
            !playbackCtxRef.current ||
            playbackCtxStaleRef.current ||
            curState === 'closed' ||
            curState === 'interrupted'
          ) {
            closePlaybackContextNow(false);
            const nextCtx = new AudioCtx();
            playbackCtxRef.current = nextCtx;
            playbackBusRef.current = createSpeechOutputBus(nextCtx, 1.8);
            playbackCtxStaleRef.current = false;
          }
          const initialActiveGen = playbackGenRef.current;
          let ctx = playbackCtxRef.current;
          if (!playbackBusRef.current) {
            playbackBusRef.current = createSpeechOutputBus(ctx, 1.8);
          }
          if (shouldResumeAudioContextState(ctx.state)) {
            const resumed = await resumeAudioContextBounded(ctx, 900);
            if (
              !resumed &&
              playbackGenRef.current === initialActiveGen &&
              playbackCtxRef.current === ctx
            ) {
              // Zombie AudioContext after mobile backgrounding: recreate once before falling back to HTMLAudio
              closePlaybackContextNow(false);
              const freshCtx = new AudioCtx();
              playbackCtxRef.current = freshCtx;
              playbackBusRef.current = createSpeechOutputBus(freshCtx, 1.8);
              playbackCtxStaleRef.current = false;
              ctx = freshCtx;
              await resumeAudioContextBounded(freshCtx, 900);
            }
          }
          const activeGenAfterResume = playbackGenRef.current;
          if (
            playbackGenRef.current !== myGen ||
            playbackCtxRef.current !== ctx ||
            !playbackBusRef.current ||
            ctx.state === 'closed'
          ) {
            return;
          }
          if (ctx.state !== 'running') {
            throw new Error('Playback AudioContext remained suspended after resume.');
          }

          const audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
          const stateAfterDecode = ctx.state as AudioContextState | 'interrupted';
          if (
            playbackGenRef.current !== activeGenAfterResume ||
            playbackCtxRef.current !== ctx ||
            !playbackBusRef.current ||
            stateAfterDecode === 'closed'
          ) {
            return;
          }

          if (shouldResumeAudioContextState(stateAfterDecode)) {
            await resumeAudioContextBounded(ctx, 700);
          }
          const stateAfterResume = ctx.state as AudioContextState | 'interrupted';
          if (
            playbackGenRef.current !== activeGenAfterResume ||
            playbackCtxRef.current !== ctx ||
            !playbackBusRef.current ||
            stateAfterResume === 'closed'
          ) {
            return;
          }
          const myActiveGen = activeGenAfterResume;

          const speechGain =
            audioBuffer.numberOfChannels > 0
              ? computeSpeechPlaybackGain(audioBuffer.getChannelData(0))
              : 1.8;
          const bus = playbackBusRef.current;
          bus.setGain(speechGain);

          await new Promise<void>((resolve) => {
            const source = ctx.createBufferSource();
            source.buffer = audioBuffer;
            source.connect(bus.input);
            playbackSourceRef.current = source;

            let settled = false;
            let watchdogTimer: number | null = null;
            const finish = () => {
              if (settled) return;
              settled = true;
              if (watchdogTimer !== null) {
                window.clearTimeout(watchdogTimer);
                watchdogTimer = null;
              }
              ctx.onstatechange = null;
              source.onended = null;
              try {
                source.disconnect();
              } catch {
                // Ignore disconnect error
              }
              if (playbackSourceRef.current === source) {
                playbackSourceRef.current = null;
              }
              markPlaybackEnded();
              resolve();
            };

            const durationMs = Number.isFinite(audioBuffer.duration)
              ? Math.ceil(audioBuffer.duration * 1000)
              : 0;
            const watchdogMs = Math.max(3000, Math.min(180_000, durationMs + 3000));
            watchdogTimer = window.setTimeout(() => {
              watchdogTimer = null;
              try {
                source.stop();
              } catch {
                // Ignore stop failure
              }
              finish();
            }, watchdogMs);

            activePlaybackDoneRef.current = finish;
            // Auto-recover if iOS momentarily interrupts/suspends the AudioContext mid-utterance
            ctx.onstatechange = () => {
              if (
                playbackGenRef.current === myActiveGen &&
                playbackSourceRef.current === source &&
                shouldResumeAudioContextState(ctx.state)
              ) {
                ctx.resume().catch(() => {});
              }
            };

            markPlaybackStarted();
            source.onended = finish;
            source.start(0);
          });
          return;
        }

        const blob = new Blob([bytes], { type: mimeType });
        const objectUrl = URL.createObjectURL(blob);
        activeAudioUrlRef.current = objectUrl;
        await playHtmlAudio(objectUrl, objectUrl);
      } catch (err) {
        if (playbackGenRef.current !== myGen) return;
        try {
          await playHtmlAudio(dataUrl);
        } catch {
          if (playbackGenRef.current === myGen) {
            throw err instanceof Error ? err : new Error('Unable to play speech right now.');
          }
        }
      }
    },
    [closePlaybackContextNow, markPlaybackEnded, markPlaybackStarted, stopAudioPlayback]
  );

  // Release playback AudioContext & stop active playback on screen lock / app switch / freeze
  // so iOS/Android PWAs never wake up with a stuck speaking state or zombie AudioContext.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const handleBackground = () => {
      playbackCtxStaleRef.current = true;
      stopAudioPlayback();
      closePlaybackContextNow();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        handleBackground();
      }
    };
    const handlePageShow = (ev: PageTransitionEvent) => {
      if (shouldRecoverOnPageShow(ev.persisted, playbackCtxStaleRef.current)) {
        playbackCtxStaleRef.current = true;
        if (!playbackSourceRef.current && !activeAudioRef.current) {
          closePlaybackContextNow();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    document.addEventListener('freeze', handleBackground);
    window.addEventListener('pagehide', handleBackground);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      document.removeEventListener('freeze', handleBackground);
      window.removeEventListener('pagehide', handleBackground);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [closePlaybackContextNow, stopAudioPlayback]);

  useEffect(() => {
    return () => {
      stopAudioPlayback();
      closePlaybackContextNow();
    };
  }, [closePlaybackContextNow, stopAudioPlayback]);

  return {
    unlockAudio,
    stopAudioPlayback,
    playAudioDataUrl,
  };
}
