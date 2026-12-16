import React from 'react';
import { Loader2, MicOff, Pencil, Volume2 } from 'lucide-react';
import type { LanguageCode } from '../../types/translator';
import type { LiveStreamState } from '../../hooks/useVoiceRecorder';
import {
  formatRecordingDuration,
  type PaneDisplayContent,
} from '../../utils/faceToFaceLogic';
import type { PaneCopy } from './paneCopy';

interface PartnerStatusActionsProps {
  paneLang: LanguageCode;
  partnerName: string;
  copy: PaneCopy;
  isManualLiveSpeaking: boolean;
  isTurnBusyTranslating: boolean;
  isStreamingLive: boolean;
  liveState: LiveStreamState;
  isAutoActive: boolean;
  isThisMicActive: boolean;
  isPartnerRecording: boolean;
  isVoiceDetected: boolean;
  isAutoSpeakingHere: boolean;
  isAutoReceivingHere: boolean;
  recordingSeconds: number;
  content: PaneDisplayContent | null;
  profileOpen: boolean;
  canFixTurn: boolean;
  isEditingFix: boolean;
  speakingKey: string | null;
  onInterruptLive: () => void;
  onToggleLiveMute: () => void;
  onStartFix: () => void;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedAudioUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void;
}

export const PartnerStatusActions: React.FC<PartnerStatusActionsProps> = ({
  paneLang,
  partnerName,
  copy,
  isManualLiveSpeaking,
  isTurnBusyTranslating,
  isStreamingLive,
  liveState,
  isAutoActive,
  isThisMicActive,
  isPartnerRecording,
  isVoiceDetected,
  isAutoSpeakingHere,
  isAutoReceivingHere,
  recordingSeconds,
  content,
  profileOpen,
  canFixTurn,
  isEditingFix,
  speakingKey,
  onInterruptLive,
  onToggleLiveMute,
  onStartFix,
  onSpeakText,
}) => {
  const isThai = paneLang === 'th';

  if (isManualLiveSpeaking) {
    return (
      <div className="flex items-center gap-1.5">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
          <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className={isThai ? 'thai-text' : ''}>
            {copy.speakingTranslation}
          </span>
        </span>
        <button
          type="button"
          onClick={onInterruptLive}
          className="px-3 min-h-[40px] rounded-xl text-xs font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 hover:bg-amber-200 dark:hover:bg-amber-900/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <span className={isThai ? 'thai-text' : ''}>{copy.stop}</span>
        </button>
      </div>
    );
  }

  if (isTurnBusyTranslating) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
        <span className={isThai ? 'thai-text' : ''}>{copy.translating}</span>
      </span>
    );
  }

  if (
    isStreamingLive &&
    (liveState === 'connecting' || liveState === 'reconnecting') &&
    isAutoActive
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-600 dark:text-amber-400 whitespace-nowrap">
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
        <span className={isThai ? 'thai-text' : ''}>
          {liveState === 'reconnecting' ? copy.reconnecting : copy.connecting}
        </span>
      </span>
    );
  }

  if (isStreamingLive && liveState === 'speaking' && isAutoActive) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span className={isThai ? 'thai-text' : ''}>{copy.speakingTranslation}</span>
      </span>
    );
  }

  if (isStreamingLive && liveState === 'muted' && isAutoActive) {
    return (
      <button
        type="button"
        onClick={onToggleLiveMute}
        className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 rounded-xl text-xs font-semibold text-amber-800 dark:text-amber-300 bg-amber-100/80 dark:bg-amber-950/50 hover:bg-amber-200/80 dark:hover:bg-amber-900/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
      >
        <MicOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span className={isThai ? 'thai-text' : ''}>{copy.pausedResume}</span>
      </button>
    );
  }

  if (isThisMicActive) {
    if (liveState === 'connecting') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-600 dark:text-amber-400 whitespace-nowrap">
          <Loader2
            className="w-3.5 h-3.5 animate-spin shrink-0"
            aria-hidden="true"
          />
          <span className={isThai ? 'thai-text' : ''}>{copy.connecting}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-bold tabular-nums text-rose-700 dark:text-rose-300 whitespace-nowrap">
        <span
          className={`h-2 w-2 rounded-full shrink-0 transition-colors ${
            isVoiceDetected ? 'bg-emerald-500 animate-pulse' : 'bg-rose-600'
          }`}
        />
        <span>{formatRecordingDuration(recordingSeconds)}</span>
        <span aria-hidden="true">·</span>
        <span className={isThai ? 'thai-text' : ''}>
          {isVoiceDetected ? copy.voiceLocked : copy.listeningTimer}
        </span>
      </span>
    );
  }

  if (isPartnerRecording) {
    return (
      <span className="inline-flex items-center gap-1.5 min-w-0 text-xs font-medium text-slate-500 dark:text-slate-400 whitespace-nowrap">
        <span
          className={`max-w-[160px] sm:max-w-[240px] truncate ${
            isThai ? 'thai-text' : ''
          }`}
        >
          {copy.partnerSpeaking(partnerName)}
        </span>
      </span>
    );
  }

  if (isAutoActive) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <span
          className={`h-2 w-2 rounded-full shrink-0 transition-colors ${
            isAutoSpeakingHere || isVoiceDetected
              ? 'bg-emerald-500 animate-pulse'
              : 'bg-emerald-500/65'
          }`}
        />
        <span className={isThai ? 'thai-text' : ''}>
          {isAutoReceivingHere
            ? copy.translating
            : isAutoSpeakingHere || isVoiceDetected
            ? copy.voiceLocked
            : copy.liveLabel}
        </span>
      </span>
    );
  }

  if (!content || content.isLivePreview || profileOpen) {
    return null;
  }

  return (
    <>
      {canFixTurn && !isEditingFix && (
        <button
          type="button"
          onClick={onStartFix}
          aria-label={copy.fixAria}
          data-testid={`f2f-fix-turn-${paneLang}`}
          className="inline-flex items-center gap-1 px-2 sm:px-2.5 min-h-[38px] rounded-xl text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-white/75 dark:hover:bg-slate-800/80 transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Pencil className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className={`hidden sm:inline ${isThai ? 'thai-text' : ''}`}>
            {copy.fixWord}
          </span>
        </button>
      )}

      <button
        type="button"
        onClick={() =>
          onSpeakText(
            content.speakText,
            content.speakLang,
            false,
            content.cachedAudioUrl,
            content.speakerOrigin
          )
        }
        aria-label={copy.listenAria}
        className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 min-h-[40px] rounded-xl text-xs font-semibold bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
      >
        {speakingKey === `${content.speakLang}:normal` ? (
          <Loader2
            className="w-3.5 h-3.5 animate-spin shrink-0"
            aria-hidden="true"
          />
        ) : (
          <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className={isThai ? 'thai-text' : ''}>{copy.listen}</span>
      </button>

      <button
        type="button"
        onClick={() =>
          onSpeakText(
            content.speakText,
            content.speakLang,
            true,
            undefined,
            content.speakerOrigin
          )
        }
        aria-label={copy.slowAria}
        className="hidden sm:inline-flex items-center gap-1 px-2.5 min-h-[40px] rounded-xl text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-white/70 dark:hover:bg-slate-800/80 transition-colors cursor-pointer whitespace-nowrap shrink-0"
      >
        {speakingKey === `${content.speakLang}:slow` && (
          <Loader2
            className="w-3.5 h-3.5 animate-spin shrink-0"
            aria-hidden="true"
          />
        )}
        <span className={isThai ? 'thai-text' : ''}>{copy.slow}</span>
      </button>
    </>
  );
};
