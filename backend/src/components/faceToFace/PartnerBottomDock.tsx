import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Info,
  Keyboard,
  Loader2,
  Mic,
  MicOff,
  Send,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import type { LanguageCode } from '../../types/translator';
import type { ActiveMicTarget, LiveStreamState } from '../../hooks/useVoiceRecorder';
import {
  shouldCommitManualHoldRelease,
  type HealthBannerDescriptor,
} from '../../utils/faceToFaceLogic';
import { AudioBars } from './AudioBars';
import type { PaneCopy } from './paneCopy';

interface PartnerBottomDockProps {
  paneLang: LanguageCode;
  partnerName: string;
  rotated: boolean;
  isSideBySide: boolean;
  flipClass: string;
  copy: PaneCopy;
  isAutoActive: boolean;
  liveState: LiveStreamState;
  isAudioUnlockNeeded?: boolean;
  healthBanner?: HealthBannerDescriptor | null;
  isAutoSpeakingHere: boolean;
  isAutoReceivingHere: boolean;
  isThisMicActive: boolean;
  isPartnerRecording: boolean;
  isTurnBusyTranslating: boolean;
  isManualLiveSpeaking: boolean;
  isYourTurn: boolean;
  isTranslating: boolean;
  audioLevel: number;
  isVoiceDetected: boolean;
  onSpeakerMicPress: (speaker: ActiveMicTarget) => void;
  onCancelRecording: () => void;
  onToggleLiveMute: () => void;
  onInterruptLive: () => void;
  onCommitLiveTurn: () => void;
  onSwitchToTapToSpeak?: () => void;
  onDismissHealthBanner?: () => void;
  onSendTextTurn: (text: string, speaker: LanguageCode) => Promise<void>;
}

export const PartnerBottomDock: React.FC<PartnerBottomDockProps> = ({
  paneLang,
  partnerName,
  rotated,
  isSideBySide,
  flipClass,
  copy,
  isAutoActive,
  liveState,
  isAudioUnlockNeeded = false,
  healthBanner = null,
  isAutoSpeakingHere,
  isAutoReceivingHere,
  isThisMicActive,
  isPartnerRecording,
  isTurnBusyTranslating,
  isManualLiveSpeaking,
  isYourTurn,
  isTranslating,
  audioLevel,
  isVoiceDetected,
  onSpeakerMicPress,
  onCancelRecording,
  onToggleLiveMute,
  onInterruptLive,
  onCommitLiveTurn,
  onSwitchToTapToSpeak,
  onDismissHealthBanner,
  onSendTextTurn,
}) => {
  const [typingOpen, setTypingOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [readyPulse, setReadyPulse] = useState(false);

  const pointerDownAtRef = useRef<number | null>(null);
  const wasCapturingOnDownRef = useRef(false);
  const lastPointerHandledAtRef = useRef(0);
  const prevLiveStateRef = useRef<LiveStreamState>(liveState);

  const isThai = paneLang === 'th';

  useEffect(() => {
    setDraft('');
    setTypingOpen(false);
  }, [paneLang]);

  useEffect(() => {
    if (isAutoActive || isThisMicActive || isPartnerRecording) {
      setTypingOpen(false);
    }
  }, [isAutoActive, isThisMicActive, isPartnerRecording]);

  useEffect(() => {
    const prev = prevLiveStateRef.current;
    prevLiveStateRef.current = liveState;
    if (
      isAutoActive &&
      liveState === 'listening' &&
      (prev === 'speaking' || prev === 'connecting' || prev === 'reconnecting')
    ) {
      setReadyPulse(true);
      const timer = window.setTimeout(() => setReadyPulse(false), 750);
      return () => window.clearTimeout(timer);
    }
    if (!isAutoActive || liveState !== 'listening') {
      setReadyPulse(false);
    }
    return undefined;
  }, [isAutoActive, liveState]);

  const handleSubmitDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || isTranslating || isPartnerRecording) return;
    try {
      await onSendTextTurn(trimmed, paneLang);
      setDraft('');
      setTypingOpen(false);
    } catch {
      // Preserve draft so the user can retry without re-typing
    }
  };

  const handleMicPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if ((isTurnBusyTranslating && !isManualLiveSpeaking) || isAutoActive) return;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore unsupported/synthetic pointer capture
    }
    wasCapturingOnDownRef.current = isThisMicActive || isPartnerRecording;
    pointerDownAtRef.current = Date.now();
    lastPointerHandledAtRef.current = Date.now();
    onSpeakerMicPress(paneLang);
  };

  const handleMicPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const downAt = pointerDownAtRef.current;
    pointerDownAtRef.current = null;
    if (downAt === null) return;
    lastPointerHandledAtRef.current = Date.now();
    const heldMs = Date.now() - downAt;
    if (
      shouldCommitManualHoldRelease({
        pressDurationMs: heldMs,
        wasAlreadyCapturingOnPress: wasCapturingOnDownRef.current,
        isThisMicActive,
        liveState,
      })
    ) {
      onSpeakerMicPress(paneLang);
    }
  };

  const handleMicClick = () => {
    // Assistive tech (VoiceOver / Switch Control) emits synthetic click without pointer events
    if (Date.now() - lastPointerHandledAtRef.current < 400) return;
    if ((isTurnBusyTranslating && !isManualLiveSpeaking) || isAutoActive) return;
    onSpeakerMicPress(paneLang);
  };

  const handleMicKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.repeat) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      lastPointerHandledAtRef.current = Date.now();
      onSpeakerMicPress(paneLang);
    }
  };

  const primaryBarHeightClass = isSideBySide
    ? 'h-[56px] sm:h-[60px] md:h-[68px]'
    : 'h-[52px] sm:h-[60px] [@media(max-height:500px)]:h-[44px] [@media(min-height:920px)]:h-[68px]';

  const squareActionSizeClass = isSideBySide
    ? 'h-[56px] w-[56px] sm:h-[60px] sm:w-[60px] md:h-[68px] md:w-[68px]'
    : 'h-[52px] w-[52px] sm:h-[60px] sm:w-[60px] [@media(max-height:500px)]:h-[44px] [@media(max-height:500px)]:w-[44px] [@media(min-height:920px)]:h-[68px] [@media(min-height:920px)]:w-[68px]';

  const hideRedundantUnlockPill = Boolean(
    healthBanner?.code === 'tap-to-unlock' &&
      isAutoActive &&
      isAudioUnlockNeeded &&
      liveState !== 'connecting' &&
      liveState !== 'reconnecting'
  );
  const visibleHealthBanner = hideRedundantUnlockPill ? null : healthBanner;

  return (
    <div
      className={`relative z-10 shrink-0 w-full max-w-xl mx-auto pt-1 ${flipClass}`}
    >
      {visibleHealthBanner && !typingOpen && (
        <div
          role="status"
          data-testid="f2f-health-banner"
          data-health-code={visibleHealthBanner.code}
          className={`mb-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] sm:text-xs font-medium flex items-center justify-between gap-2 ${
            visibleHealthBanner.severity === 'warn'
              ? 'bg-amber-50/95 dark:bg-amber-950/60 border-amber-300/90 dark:border-amber-700/80 text-amber-950 dark:text-amber-200'
              : 'bg-slate-100/95 dark:bg-slate-900/90 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
          }`}
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            {visibleHealthBanner.severity === 'warn' ? (
              <AlertTriangle
                className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                aria-hidden="true"
              />
            ) : (
              <Info
                className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400"
                aria-hidden="true"
              />
            )}
            <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
              {copy.healthBanners[visibleHealthBanner.code]}
            </span>
          </span>

          <span className="inline-flex items-center gap-1 shrink-0">
            {visibleHealthBanner.showTapToUnlock && (
              <button
                type="button"
                onClick={onToggleLiveMute}
                data-testid="f2f-health-unlock-audio"
                className={`px-2 py-0.5 rounded-lg text-[11px] font-bold bg-amber-600 hover:bg-amber-700 text-white transition-colors cursor-pointer whitespace-nowrap ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {copy.tapToResumeAudio}
              </button>
            )}
            {visibleHealthBanner.showSwitchToPtt && onSwitchToTapToSpeak && (
              <button
                type="button"
                onClick={onSwitchToTapToSpeak}
                data-testid="f2f-health-switch-ptt"
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold bg-amber-600 hover:bg-amber-700 text-white transition-colors cursor-pointer whitespace-nowrap ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                <Mic className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>{copy.switchToTapToSpeak}</span>
              </button>
            )}
            {!visibleHealthBanner.showTapToUnlock && onDismissHealthBanner && (
              <button
                type="button"
                onClick={onDismissHealthBanner}
                aria-label={copy.dismissHealthAria}
                data-testid="f2f-health-dismiss"
                className="p-0.5 rounded-md opacity-70 hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 transition-opacity cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </span>
        </div>
      )}

      {typingOpen ? (
        <form onSubmit={handleSubmitDraft} className="flex items-center gap-2">
          <input
            type="text"
            autoFocus
            maxLength={2000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={copy.typePlaceholder}
            aria-label={copy.typeAria}
            className={`flex-1 min-w-0 min-h-[48px] md:min-h-[54px] px-4 rounded-2xl bg-white dark:bg-[#0B1117] border border-slate-300 dark:border-slate-700 text-base text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-blue-500 ${
              isThai ? 'thai-text' : ''
            }`}
          />
          <button
            type="submit"
            disabled={!draft.trim() || isTranslating || isPartnerRecording}
            aria-label={copy.sendAria}
            className={`min-h-[48px] md:min-h-[54px] min-w-[48px] md:min-w-[54px] rounded-2xl flex items-center justify-center text-white disabled:opacity-40 transition-colors cursor-pointer shrink-0 ${
              isThai
                ? 'bg-teal-700 hover:bg-teal-800 dark:bg-teal-600'
                : 'bg-blue-700 hover:bg-blue-800 dark:bg-blue-600'
            }`}
          >
            <Send className="w-4 h-4 sm:w-5 sm:h-5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => setTypingOpen(false)}
            aria-label={copy.closeKeyboardAria}
            className="min-h-[48px] md:min-h-[54px] min-w-[48px] rounded-2xl flex items-center justify-center border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </form>
      ) : (
        <div className="flex items-center gap-2.5">
          {isAutoActive ? (
            liveState === 'connecting' || liveState === 'reconnecting' ? (
              <div
                role="status"
                data-testid={`f2f-auto-bar-${paneLang}`}
                className={`flex-1 min-w-0 px-4 rounded-2xl font-semibold text-sm sm:text-base flex items-center justify-center gap-2.5 bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300 whitespace-nowrap ${primaryBarHeightClass}`}
              >
                <Loader2
                  className="w-4 h-4 sm:w-5 sm:h-5 animate-spin shrink-0"
                  aria-hidden="true"
                />
                <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                  {liveState === 'reconnecting'
                    ? copy.reconnecting
                    : copy.connecting}
                </span>
              </div>
            ) : isAudioUnlockNeeded ? (
              <button
                type="button"
                onClick={onToggleLiveMute}
                data-testid={`f2f-auto-bar-${paneLang}`}
                data-audio-unlock="true"
                className={`flex-1 min-w-0 px-4 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-center gap-2.5 bg-amber-600 hover:bg-amber-700 text-white transition-colors cursor-pointer whitespace-nowrap ${
                  rotated ? '' : 'shadow-sm'
                } ${primaryBarHeightClass}`}
              >
                <Volume2
                  className="w-4 h-4 sm:w-5 sm:h-5 shrink-0"
                  aria-hidden="true"
                />
                <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                  {copy.tapToResumeAudio}
                </span>
              </button>
            ) : liveState === 'muted' ? (
              <button
                type="button"
                onClick={onToggleLiveMute}
                data-testid={`f2f-auto-bar-${paneLang}`}
                className={`flex-1 min-w-0 px-4 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-center gap-2.5 bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 hover:bg-amber-200/80 dark:hover:bg-amber-900/60 transition-colors cursor-pointer whitespace-nowrap ${primaryBarHeightClass}`}
              >
                <MicOff
                  className="w-4 h-4 sm:w-5 sm:h-5 shrink-0"
                  aria-hidden="true"
                />
                <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                  {copy.pausedResume}
                </span>
              </button>
            ) : liveState === 'speaking' ? (
              <button
                type="button"
                onClick={onInterruptLive}
                data-testid={`f2f-auto-bar-${paneLang}`}
                className={`flex-1 min-w-0 px-4 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-between gap-3 bg-emerald-600 hover:bg-emerald-700 text-white transition-colors cursor-pointer whitespace-nowrap ${
                  rotated ? '' : 'shadow-sm'
                } ${primaryBarHeightClass}`}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Volume2
                    className="w-4 h-4 sm:w-5 sm:h-5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                    {copy.speakingTranslation}
                  </span>
                </span>
                <span
                  className={`px-2.5 py-1 rounded-xl bg-white/20 text-xs sm:text-sm font-bold shrink-0 ${
                    isThai ? 'thai-text' : ''
                  }`}
                >
                  {copy.replyNow}
                </span>
              </button>
            ) : isAutoReceivingHere ? (
              <div
                role="status"
                data-testid={`f2f-auto-bar-${paneLang}`}
                className={`flex-1 min-w-0 px-4 rounded-2xl font-semibold text-sm sm:text-base flex items-center justify-center gap-2.5 bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-700 text-emerald-800 dark:text-emerald-300 whitespace-nowrap ${primaryBarHeightClass}`}
              >
                <Loader2
                  className="w-4 h-4 sm:w-5 sm:h-5 animate-spin shrink-0"
                  aria-hidden="true"
                />
                <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                  {copy.partnerSpeaking(partnerName)}
                </span>
              </div>
            ) : isAutoSpeakingHere ? (
              <button
                type="button"
                onClick={onCommitLiveTurn}
                data-testid={`f2f-auto-bar-${paneLang}`}
                className={`flex-1 min-w-0 px-4 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-between gap-3 text-white transition-colors cursor-pointer whitespace-nowrap ${
                  rotated ? '' : 'shadow-sm'
                } ${primaryBarHeightClass} ${
                  isThai
                    ? 'bg-teal-700 hover:bg-teal-800 dark:bg-teal-600'
                    : 'bg-blue-700 hover:bg-blue-800 dark:bg-blue-600'
                }`}
              >
                <span className="inline-flex items-center gap-2.5 min-w-0">
                  <AudioBars level={audioLevel} voiceDetected light />
                  <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                    {copy.hearingYou}
                  </span>
                </span>
                <span
                  className={`px-2.5 py-1 rounded-xl bg-white/20 text-xs sm:text-sm font-bold shrink-0 ${
                    isThai ? 'thai-text' : ''
                  }`}
                >
                  {copy.translateNow}
                </span>
              </button>
            ) : (
              <div
                role="status"
                data-testid={`f2f-auto-bar-${paneLang}`}
                className={`flex-1 min-w-0 px-4 rounded-2xl font-semibold text-sm sm:text-base flex items-center justify-center gap-2.5 bg-emerald-50 dark:bg-[#0F241F] border border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200 whitespace-nowrap transition-all duration-300 ${
                  readyPulse
                    ? 'ring-2 ring-emerald-400 dark:ring-emerald-500 bg-emerald-100 dark:bg-[#133029]'
                    : ''
                } ${primaryBarHeightClass}`}
              >
                <AudioBars level={audioLevel} voiceDetected={isVoiceDetected} />
                <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                  {copy.autoListening}
                </span>
              </div>
            )
          ) : (
            <button
              type="button"
              disabled={isTurnBusyTranslating && !isManualLiveSpeaking}
              aria-pressed={isThisMicActive}
              onPointerDown={handleMicPointerDown}
              onPointerUp={handleMicPointerUp}
              onPointerCancel={() => {
                pointerDownAtRef.current = null;
              }}
              onClick={handleMicClick}
              onKeyDown={handleMicKeyDown}
              onContextMenu={(e) => e.preventDefault()}
              data-testid={`f2f-mic-btn-${paneLang}`}
              className={`flex-1 min-w-0 px-3.5 sm:px-5 rounded-2xl font-bold text-base sm:text-lg flex items-center justify-center gap-2.5 sm:gap-3 transition-colors cursor-pointer select-none touch-none disabled:opacity-45 whitespace-nowrap ${
                rotated ? '' : 'shadow-sm'
              } ${primaryBarHeightClass} ${
                isThisMicActive
                  ? 'bg-rose-600 text-white hover:bg-rose-700 ring-2 ring-rose-300 dark:ring-rose-700'
                  : isPartnerRecording
                  ? 'bg-white dark:bg-slate-900 border-2 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
                  : isThai
                  ? isYourTurn || isManualLiveSpeaking
                    ? 'bg-teal-700 text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500 ring-2 ring-teal-300 dark:ring-teal-700'
                    : 'bg-teal-700 text-white hover:bg-teal-800 dark:bg-teal-600 dark:hover:bg-teal-500'
                  : isYourTurn || isManualLiveSpeaking
                  ? 'bg-blue-700 text-white hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 ring-2 ring-blue-300 dark:ring-blue-700'
                  : 'bg-blue-700 text-white hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500'
              }`}
            >
              {isThisMicActive ? (
                liveState === 'connecting' ? (
                  <>
                    <Loader2
                      className="w-4 h-4 sm:w-5 sm:h-5 animate-spin shrink-0"
                      aria-hidden="true"
                    />
                    <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                      {copy.connecting}
                    </span>
                  </>
                ) : (
                  <>
                    <AudioBars
                      level={audioLevel}
                      voiceDetected={isVoiceDetected}
                      light
                    />
                    <Square
                      className="w-4 h-4 fill-current shrink-0"
                      aria-hidden="true"
                    />
                    <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                      {copy.doneTranslate}
                    </span>
                  </>
                )
              ) : isPartnerRecording ? (
                <>
                  <Square
                    className="w-4 h-4 shrink-0 text-rose-600 dark:text-rose-400"
                    aria-hidden="true"
                  />
                  <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                    {copy.finishTranslate}
                  </span>
                </>
              ) : isManualLiveSpeaking ? (
                <>
                  <Mic
                    className="w-5 h-5 sm:w-6 sm:h-6 shrink-0"
                    aria-hidden="true"
                  />
                  <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                    {copy.replyNow}
                  </span>
                </>
              ) : isTurnBusyTranslating ? (
                <>
                  <Loader2
                    className="w-5 h-5 animate-spin shrink-0"
                    aria-hidden="true"
                  />
                  <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                    {copy.translating}
                  </span>
                </>
              ) : (
                <>
                  <Mic
                    className="w-5 h-5 sm:w-6 sm:h-6 shrink-0"
                    aria-hidden="true"
                  />
                  <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
                    {isYourTurn ? copy.yourTurnReply : copy.tapToSpeak}
                  </span>
                </>
              )}
            </button>
          )}

          {isThisMicActive || isTurnBusyTranslating ? (
            <button
              type="button"
              onClick={onCancelRecording}
              aria-label={copy.cancelRecAria}
              title={copy.cancelTitle}
              data-testid={`f2f-cancel-btn-${paneLang}`}
              className={`rounded-2xl flex items-center justify-center border border-rose-200 dark:border-rose-800/80 bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 transition-colors shrink-0 cursor-pointer ${squareActionSizeClass}`}
            >
              <X className="w-5 h-5" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              disabled={isPartnerRecording}
              onClick={() => setTypingOpen(true)}
              aria-label={copy.openKeyboardAria}
              title={copy.openKeyboardAria}
              data-testid={`f2f-keyboard-btn-${paneLang}`}
              className={`rounded-2xl flex items-center justify-center border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${squareActionSizeClass}`}
            >
              <Keyboard className="w-5 h-5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
};
