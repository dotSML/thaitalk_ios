import React, { useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  Loader2,
  Mic,
  Send,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { LanguageCode } from '../../types/translator';
import type { WalkieCopy } from '../../utils/walkieLocalization';
import { shouldSendWalkieOnRelease } from '../../utils/walkieLogic';
import { AudioBars } from '../faceToFace/AudioBars';

interface WalkieComposerDockProps {
  myLang: LanguageCode;
  isThaiUi: boolean;
  isSending: boolean;
  isWalkieListening: boolean;
  voiceSeconds: number;
  voiceAutoPlay: boolean;
  audioLevel: number;
  isVoiceDetected: boolean;
  livePreview: { original: string; translated: string } | null;
  copy: WalkieCopy;
  onUnlockAudio?: () => void;
  onStartVoice: () => Promise<void>;
  onFinishVoice: () => void;
  onCancelVoice: () => void;
  onToggleVoiceAutoPlay: (enabled: boolean) => void;
  onSendText: (text: string) => Promise<void>;
}

export const WalkieComposerDock: React.FC<WalkieComposerDockProps> = ({
  myLang,
  isThaiUi,
  isSending,
  isWalkieListening,
  voiceSeconds,
  voiceAutoPlay,
  audioLevel,
  isVoiceDetected,
  livePreview,
  copy,
  onUnlockAudio,
  onStartVoice,
  onFinishVoice,
  onCancelVoice,
  onToggleVoiceAutoPlay,
  onSendText,
}) => {
  const [showKeyboard, setShowKeyboard] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [isPointerHeld, setIsPointerHeld] = useState(false);
  const pressStartAtRef = useRef<number | null>(null);
  const wasRecordingOnPressRef = useRef<boolean>(false);
  const activePointerIdRef = useRef<number | null>(null);
  const lastPointerHandledAtRef = useRef(0);

  useEffect(() => {
    if (isWalkieListening) {
      setShowKeyboard(false);
    } else {
      setIsPointerHeld(false);
    }
  }, [isWalkieListening]);

  const handleMicPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (isSending) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerIdRef.current !== null) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture
    }
    activePointerIdRef.current = e.pointerId;
    onUnlockAudio?.();
    pressStartAtRef.current = Date.now();
    lastPointerHandledAtRef.current = Date.now();
    wasRecordingOnPressRef.current = isWalkieListening;
    setIsPointerHeld(true);
    if (!isWalkieListening) {
      void onStartVoice();
    }
  };

  const handleMicPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (
      activePointerIdRef.current !== null &&
      e.pointerId !== activePointerIdRef.current
    ) {
      return;
    }
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    activePointerIdRef.current = null;
    setIsPointerHeld(false);
    if (pressStartAtRef.current === null) return;
    const heldMs = Date.now() - pressStartAtRef.current;
    const wasRecording = wasRecordingOnPressRef.current;
    pressStartAtRef.current = null;
    wasRecordingOnPressRef.current = false;
    lastPointerHandledAtRef.current = Date.now();

    if (wasRecording) {
      onFinishVoice();
      return;
    }

    if (shouldSendWalkieOnRelease(heldMs, false)) {
      onFinishVoice();
    }
  };

  const handleMicPointerCancel = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (
      activePointerIdRef.current !== null &&
      e.pointerId !== activePointerIdRef.current
    ) {
      return;
    }
    activePointerIdRef.current = null;
    pressStartAtRef.current = null;
    wasRecordingOnPressRef.current = false;
    setIsPointerHeld(false);
    // Keep latched listening active instead of sending truncated audio on OS pointercancel
  };

  const handleMicKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (isSending || e.repeat) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      lastPointerHandledAtRef.current = Date.now();
      onUnlockAudio?.();
      if (isWalkieListening) {
        onFinishVoice();
      } else {
        void onStartVoice();
      }
    }
  };

  const handleMicClick = () => {
    // Assistive tech (VoiceOver / Switch Control) fallback without double-triggering pointer taps
    if (isSending || Date.now() - lastPointerHandledAtRef.current < 400) return;
    onUnlockAudio?.();
    if (isWalkieListening) {
      onFinishVoice();
    } else {
      void onStartVoice();
    }
  };

  const handleSendTextSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = textDraft.trim();
    if (!clean || isSending || isWalkieListening) return;
    onUnlockAudio?.();
    try {
      await onSendText(clean);
      setTextDraft('');
    } catch {
      // Preserve draft when translation or Firestore save fails so user can retry
    }
  };

  return (
    <div className="shrink-0 z-20 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111923] px-3.5 sm:px-5 pt-2.5 pb-[max(0.875rem,calc(env(safe-area-inset-bottom,0px)-0.5rem))]">
      <div className="mx-auto w-full max-w-3xl space-y-2.5">
        {isWalkieListening &&
          livePreview &&
          (livePreview.original || livePreview.translated) && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/80 px-3.5 py-2 text-xs space-y-0.5">
              {livePreview.original && (
                <p
                  className={`text-slate-600 dark:text-slate-300 ${
                    myLang === 'th' ? 'thai-text' : ''
                  }`}
                >
                  {livePreview.original}
                </p>
              )}
              {livePreview.translated && (
                <p
                  className={`font-semibold text-slate-900 dark:text-white ${
                    myLang === 'th' ? '' : 'thai-text'
                  }`}
                >
                  → {livePreview.translated}
                </p>
              )}
            </div>
          )}

        {showKeyboard && !isWalkieListening && (
          <form onSubmit={handleSendTextSubmit} className="flex items-center gap-2">
            <input
              type="text"
              maxLength={2000}
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              placeholder={copy.typePlaceholder}
              aria-label={copy.typePlaceholder}
              autoFocus
              className={`flex-1 min-w-0 min-h-[46px] rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3.5 text-base font-medium text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                myLang === 'th' ? 'thai-text' : ''
              }`}
            />
            <button
              type="submit"
              disabled={!textDraft.trim() || isSending || isWalkieListening}
              aria-label={copy.sendBtn}
              className="inline-flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-2xl bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-45 cursor-pointer"
            >
              <Send className="w-4 h-4" aria-hidden="true" />
            </button>
          </form>
        )}

        <div className="flex items-center gap-2">
          {isWalkieListening ? (
            <button
              type="button"
              onClick={onCancelVoice}
              aria-label={copy.cancelBtn}
              className="inline-flex h-[52px] w-[48px] shrink-0 items-center justify-center rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
            >
              <X className="w-5 h-5" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                onUnlockAudio?.();
                onToggleVoiceAutoPlay(!voiceAutoPlay);
              }}
              aria-pressed={voiceAutoPlay}
              aria-label={voiceAutoPlay ? copy.voiceAutoOn : copy.voiceAutoOff}
              title={voiceAutoPlay ? copy.voiceAutoOn : copy.voiceAutoOff}
              data-testid="walkie-auto-voice-btn"
              className={`inline-flex h-[52px] w-[48px] sm:w-auto sm:px-3.5 shrink-0 items-center justify-center gap-1.5 rounded-2xl border text-xs font-semibold transition-colors cursor-pointer ${
                isThaiUi ? 'thai-text' : ''
              } ${
                voiceAutoPlay
                  ? 'border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-200'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {voiceAutoPlay ? (
                <Volume2 className="w-5 h-5 shrink-0" aria-hidden="true" />
              ) : (
                <VolumeX className="w-5 h-5 shrink-0" aria-hidden="true" />
              )}
              <span className="hidden sm:inline">
                {voiceAutoPlay ? copy.voiceAutoShortOn : copy.voiceAutoShortOff}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={isSending}
            aria-pressed={isWalkieListening}
            onPointerDown={handleMicPointerDown}
            onPointerUp={handleMicPointerUp}
            onPointerCancel={handleMicPointerCancel}
            onKeyDown={handleMicKeyDown}
            onClick={handleMicClick}
            onContextMenu={(e) => e.preventDefault()}
            data-testid="walkie-ptt-btn"
            className={`flex-1 min-h-[52px] inline-flex items-center justify-center gap-2.5 rounded-2xl px-4 text-sm sm:text-base font-bold text-white shadow-sm transition-all select-none touch-none cursor-pointer disabled:opacity-60 ${
              isThaiUi ? 'thai-text' : ''
            } ${
              isWalkieListening
                ? 'bg-rose-600 hover:bg-rose-700 ring-4 ring-rose-500/25'
                : myLang === 'th'
                ? 'bg-[#0D9488] hover:bg-[#0F766E] active:scale-[0.985]'
                : 'bg-[#2563EB] hover:bg-[#1D4ED8] active:scale-[0.985]'
            }`}
          >
            {isSending ? (
              <>
                <Loader2
                  className="w-5 h-5 animate-spin shrink-0"
                  aria-hidden="true"
                />
                <span>{copy.translatingVoice}</span>
              </>
            ) : isWalkieListening ? (
              <>
                <AudioBars
                  level={audioLevel}
                  voiceDetected={isVoiceDetected}
                  light
                />
                <span>
                  {isPointerHeld ? copy.releaseToSend : copy.tapToSend} · {voiceSeconds}s
                </span>
              </>
            ) : (
              <>
                <Mic className="w-5 h-5 shrink-0" aria-hidden="true" />
                <span>{copy.holdOrTapToTalk}</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={isWalkieListening}
            aria-expanded={showKeyboard && !isWalkieListening}
            onClick={() => setShowKeyboard((prev) => !prev)}
            aria-label={
              showKeyboard ? copy.closeKeyboardAria : copy.openKeyboardAria
            }
            data-testid="walkie-keyboard-toggle"
            className={`inline-flex h-[52px] w-[48px] shrink-0 items-center justify-center rounded-2xl border transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
              showKeyboard
                ? 'border-blue-500 bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-300'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Keyboard className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
};
