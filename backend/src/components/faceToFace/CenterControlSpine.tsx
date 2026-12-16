import React from 'react';
import {
  ArrowLeftRight,
  ArrowUpDown,
  Columns2,
  FlipVertical2,
  Heart,
  Loader2,
  MessageCircle,
  Mic,
  MicOff,
  Radio,
  RotateCcw,
  SlidersHorizontal,
  Smartphone,
  UserCheck,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  LiveModelId,
  LiveTtsBackend,
  ToneRegister,
} from '../../types/translator';
import type { ActiveMicTarget, LiveStreamState } from '../../hooks/useVoiceRecorder';
import type { SpineLocalizedLabels } from '../../utils/faceToFaceLogic';
import { AudioBars } from './AudioBars';

type SpineLabels = SpineLocalizedLabels;

interface CenterControlSpineProps {
  spine: SpineLabels;
  tone: ToneRegister;
  effectiveLiveModel: LiveModelId;
  effectiveLiveTts: LiveTtsBackend;
  isMainThai: boolean;
  isSideBySide: boolean;
  hasConversationContent: boolean;
  isLiveActive: boolean;
  isAutoLiveActive: boolean;
  liveState: LiveStreamState;
  isLiveMuted: boolean;
  isAudioUnlockNeeded?: boolean;
  isTranslating: boolean;
  audioLevel: number;
  isVoiceDetected: boolean;
  voiceEnabled: boolean;
  walkieRoomPaired: boolean;
  onCycleTone: () => void;
  onOpenLiveSettings: () => void;
  onClearTurns: () => void;
  onSpeakerMicPress: (speaker: ActiveMicTarget) => void;
  onToggleLiveMute: () => void;
  onToggleVoiceOutput: () => void;
  onToggleLayout: () => void;
  onSwapSides: () => void;
  onOpenWalkieMode: () => void;
  gatheringMode?: boolean;
  onToggleGatheringMode?: () => void;
}

const COMPACT_ICON_BTN =
  'inline-flex items-center justify-center min-h-[40px] w-[30px] min-[390px]:min-h-[42px] min-[390px]:w-[33px] sm:min-h-[44px] sm:w-11 rounded-xl text-xs font-semibold border transition-colors cursor-pointer whitespace-nowrap shrink-0';

export const CenterControlSpine: React.FC<CenterControlSpineProps> = ({
  spine,
  tone,
  effectiveLiveModel,
  effectiveLiveTts,
  isMainThai,
  isSideBySide,
  hasConversationContent,
  isLiveActive,
  isAutoLiveActive,
  liveState,
  isLiveMuted,
  isAudioUnlockNeeded = false,
  isTranslating,
  audioLevel,
  isVoiceDetected,
  voiceEnabled,
  walkieRoomPaired,
  onCycleTone,
  onOpenLiveSettings,
  onClearTurns,
  onSpeakerMicPress,
  onToggleLiveMute,
  onToggleVoiceOutput,
  onToggleLayout,
  onSwapSides,
  onOpenWalkieMode,
  gatheringMode = false,
  onToggleGatheringMode,
}) => {
  const ToneIcon =
    tone === 'couple' ? Heart : tone === 'polite' ? UserCheck : MessageCircle;

  return (
    <div
      role="toolbar"
      aria-label={spine.toolbarAria}
      data-testid="face-to-face-spine"
      className={`shrink-0 z-20 w-full max-w-full bg-white dark:bg-[#111923] border-slate-200 dark:border-slate-800 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 sm:gap-2 py-2 [@media(max-height:500px)]:py-1 pl-[max(0.5rem,env(safe-area-inset-left,0px))] pr-[max(0.5rem,env(safe-area-inset-right,0px))] sm:pl-[max(1rem,env(safe-area-inset-left,0px))] sm:pr-[max(1rem,env(safe-area-inset-right,0px))] ${
        isSideBySide
          ? 'border-y md:border-y-0 md:border-x md:flex md:flex-col md:w-[82px] md:px-2 md:pt-[max(1.5rem,calc(env(safe-area-inset-top,0px)+0.75rem))] md:pb-5 md:justify-between md:overflow-y-auto'
          : 'border-y'
      }`}
    >
      {/* Left / Top Group: Tone Register + Voice Output + Live Settings + Clear */}
      <div
        className={`flex items-center gap-[3px] min-[390px]:gap-1 sm:gap-1.5 min-w-0 justify-self-start ${
          isSideBySide ? 'md:flex-col md:gap-2 md:justify-self-auto' : ''
        }`}
      >
        <button
          type="button"
          onClick={onCycleTone}
          aria-label={spine.toneAria}
          title={spine.toneTitle}
          data-testid="f2f-tone-btn"
          className={`${COMPACT_ICON_BTN} gap-1.5 sm:w-auto sm:px-3 ${
            isSideBySide ? 'md:flex-col md:w-16 md:px-1.5 md:py-2 md:gap-0.5' : ''
          } ${
            tone === 'couple'
              ? 'border-rose-200 dark:border-rose-800/70 bg-rose-50/90 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-rose-950/70'
              : tone === 'polite'
              ? 'border-teal-200 dark:border-teal-800/70 bg-teal-50/90 dark:bg-teal-950/40 text-teal-800 dark:text-teal-200 hover:bg-teal-100 dark:hover:bg-teal-950/70'
              : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          <ToneIcon
            className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0"
            aria-hidden="true"
          />
          <span
            className={`hidden sm:inline ${isMainThai ? 'thai-text' : ''} ${
              isSideBySide
                ? isMainThai
                  ? 'md:text-[10px]'
                  : 'md:text-[10px] md:leading-tight'
                : ''
            }`}
          >
            {spine.tonePrimary}
          </span>
          <span
            className={`text-[11px] opacity-65 ${
              isMainThai ? '' : 'thai-text'
            } ${isSideBySide ? 'hidden' : 'hidden lg:inline'}`}
          >
            · {spine.toneSecondary}
          </span>
        </button>

        <button
          type="button"
          onClick={onToggleVoiceOutput}
          aria-pressed={voiceEnabled}
          aria-label={spine.voiceAria}
          title={spine.voiceTitle}
          data-testid="f2f-voice-toggle"
          className={`${COMPACT_ICON_BTN} gap-1.5 lg:w-auto lg:min-w-[44px] lg:px-2.5 ${
            voiceEnabled
              ? 'border-slate-200/80 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
              : 'border-amber-300 dark:border-amber-700 bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 hover:bg-amber-200/80 dark:hover:bg-amber-900/60'
          }`}
        >
          {voiceEnabled ? (
            <Volume2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          ) : (
            <VolumeX className="w-4 h-4 shrink-0" aria-hidden="true" />
          )}
          <span
            className={`${isMainThai ? 'thai-text' : ''} ${
              isSideBySide ? 'hidden' : 'hidden lg:inline'
            }`}
          >
            {spine.voiceLabel}
          </span>
        </button>

        <button
          type="button"
          onClick={onOpenLiveSettings}
          aria-label={spine.liveSettingsAria}
          title={spine.liveSettingsTitle}
          data-testid="f2f-live-settings-btn"
          data-live-model={effectiveLiveModel}
          data-live-tts={effectiveLiveTts}
          className={`${COMPACT_ICON_BTN} gap-1.5 lg:w-auto lg:min-w-[44px] lg:px-2.5 border-slate-200/80 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 ${
            isSideBySide
              ? 'md:flex-col md:w-16 md:px-1.5 md:py-1.5 md:gap-0.5'
              : ''
          }`}
        >
          <SlidersHorizontal
            className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0 opacity-85"
            aria-hidden="true"
          />
          <span
            className={`${
              isSideBySide
                ? 'hidden md:inline md:text-[10px] md:leading-tight truncate max-w-full'
                : 'hidden xl:inline text-xs font-semibold'
            }`}
          >
            {isSideBySide
              ? spine.liveSettingsModelShort
              : spine.liveSettingsShort}
          </span>
          {!isSideBySide && (
            <span className="hidden lg:inline xl:hidden text-xs font-semibold">
              {spine.liveSettingsModelShort}
            </span>
          )}
        </button>

        {hasConversationContent && !isAutoLiveActive && (
          <button
            type="button"
            onClick={onClearTurns}
            aria-label={spine.clearAria}
            title={spine.clearAria}
            data-testid="f2f-clear-turns"
            className={`${COMPACT_ICON_BTN} gap-1.5 sm:w-auto sm:min-w-[44px] sm:px-2.5 border-slate-200/80 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800`}
          >
            <RotateCcw className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span
              className={`${isMainThai ? 'thai-text' : ''} ${
                isSideBySide ? 'hidden' : 'hidden md:inline'
              }`}
            >
              {spine.clearLabel}
            </span>
          </button>
        )}
      </div>

      {/* Center Hero Action: Dead-Center One-Tap Live Button */}
      <div
        className={`flex items-center gap-1 sm:gap-1.5 shrink-0 justify-self-center ${
          isSideBySide ? 'md:flex-col md:justify-self-auto' : ''
        }`}
      >
        <button
          type="button"
          disabled={(isTranslating && !isAutoLiveActive) || (isLiveActive && !isAutoLiveActive)}
          onClick={() => onSpeakerMicPress('auto')}
          aria-pressed={isAutoLiveActive}
          aria-label={spine.autoLiveAria}
          data-testid="f2f-auto-live-btn"
          className={`relative inline-flex items-center justify-center gap-1.5 sm:gap-2 min-h-[40px] min-[390px]:min-h-[42px] sm:min-h-[44px] px-2.5 min-[390px]:px-3.5 sm:px-5 rounded-xl sm:rounded-2xl text-xs sm:text-sm font-bold transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap shrink-0 ${
            isMainThai ? '' : 'tracking-tight'
          } ${
            isSideBySide
              ? 'md:flex-col md:px-2 md:py-3.5 md:w-16 md:gap-1.5'
              : ''
          } ${
            isAutoLiveActive
              ? 'bg-rose-600 text-white hover:bg-rose-700 ring-4 ring-rose-500/25'
              : 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-100'
          }`}
        >
          {isAutoLiveActive ? (
            liveState === 'connecting' || liveState === 'reconnecting' ? (
              <>
                <Loader2
                  className="w-4 h-4 animate-spin shrink-0"
                  aria-hidden="true"
                />
                <span
                  className={`${isMainThai ? 'thai-text' : ''} ${
                    isSideBySide ? 'md:text-[10px]' : ''
                  }`}
                >
                  {spine.autoLiveConnecting}
                </span>
              </>
            ) : (
              <>
                <AudioBars
                  level={audioLevel}
                  voiceDetected={isVoiceDetected}
                  light
                />
                <span
                  className={`${isMainThai ? 'thai-text' : ''} ${
                    isSideBySide ? 'md:text-[10px]' : ''
                  }`}
                >
                  {spine.autoLiveStop}
                </span>
              </>
            )
          ) : (
            <>
              <Radio className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span
                className={`${isMainThai ? 'thai-text' : ''} ${
                  isSideBySide
                    ? isMainThai
                      ? 'md:text-[10px] md:text-center'
                      : 'md:text-[10px] md:leading-tight md:text-center'
                    : ''
                }`}
              >
                {spine.autoLiveIdle}
              </span>
            </>
          )}
        </button>

        {isAutoLiveActive &&
          liveState !== 'connecting' &&
          liveState !== 'reconnecting' && (
            <button
              type="button"
              onClick={onToggleLiveMute}
              aria-pressed={isLiveMuted}
              aria-label={spine.muteLiveAria}
              title={spine.muteLiveTitle}
              className={`inline-flex items-center justify-center min-h-[40px] w-8 min-[390px]:min-h-[42px] min-[390px]:w-9 sm:min-h-[44px] sm:w-11 rounded-xl border transition-colors cursor-pointer shrink-0 ${
                isAudioUnlockNeeded
                  ? 'bg-amber-600 border-amber-600 text-white hover:bg-amber-700'
                  : isLiveMuted
                  ? 'bg-amber-100 dark:bg-amber-950/60 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-300'
                  : 'bg-slate-50/80 dark:bg-slate-900 border-slate-200/80 dark:border-slate-700/80 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {isAudioUnlockNeeded ? (
                <Volume2 className="w-4 h-4" aria-hidden="true" />
              ) : isLiveMuted ? (
                <MicOff className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Mic className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          )}
      </div>

      {/* Right / Bottom Group: Tablet Layout + Swap Sides + 2-Phone Walkie + Gathering */}
      <div
        className={`flex items-center gap-[3px] min-[390px]:gap-1 sm:gap-1.5 min-w-0 justify-self-end ${
          isSideBySide ? 'md:flex-col md:gap-2 md:justify-self-auto' : ''
        }`}
      >
        <button
          type="button"
          onClick={onToggleLayout}
          aria-label={spine.layoutAria}
          title={spine.layoutAria}
          data-testid="f2f-layout-toggle"
          className="hidden md:inline-flex items-center justify-center gap-1.5 min-h-[44px] min-w-[44px] lg:px-2.5 rounded-xl text-xs font-semibold border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          {isSideBySide ? (
            <FlipVertical2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          ) : (
            <>
              <Columns2 className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span
                className={`hidden lg:inline ${isMainThai ? 'thai-text' : ''}`}
              >
                {spine.layoutSideBySideLabel}
              </span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={onSwapSides}
          aria-label={spine.swapSidesAria}
          title={spine.swapSidesTitle}
          data-testid="f2f-swap-sides"
          className={`${COMPACT_ICON_BTN} border-slate-200/80 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800`}
        >
          {isSideBySide ? (
            <ArrowLeftRight className="w-4 h-4" aria-hidden="true" />
          ) : (
            <ArrowUpDown className="w-4 h-4" aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          onClick={onOpenWalkieMode}
          aria-label={spine.walkieAria}
          title={spine.walkieTitle}
          data-testid="f2f-walkie-btn"
          className={`relative ${COMPACT_ICON_BTN} gap-1.5 md:w-auto md:px-3 ${
            isSideBySide
              ? 'md:flex-col md:w-16 md:px-1.5 md:py-2 md:gap-0.5'
              : ''
          } ${
            walkieRoomPaired
              ? 'border-teal-300 dark:border-teal-700 bg-teal-50/90 dark:bg-teal-950/50 text-teal-800 dark:text-teal-200 hover:bg-teal-100 dark:hover:bg-teal-900/60'
              : 'border-slate-200/80 dark:border-slate-700/80 bg-slate-50/80 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          <Smartphone
            className="w-4 h-4 md:w-3.5 md:h-3.5 shrink-0"
            aria-hidden="true"
          />
          <span
            className={`hidden md:inline ${isMainThai ? 'thai-text' : ''} ${
              isSideBySide
                ? isMainThai
                  ? 'md:text-[10px]'
                  : 'md:text-[10px] md:leading-tight'
                : ''
            }`}
          >
            {spine.walkieLabel}
          </span>
          {walkieRoomPaired && (
            <span
              aria-hidden="true"
              className="absolute top-1.5 right-1.5 md:static h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0"
            />
          )}
        </button>

        {onToggleGatheringMode && (
          <button
            type="button"
            onClick={onToggleGatheringMode}
            aria-pressed={gatheringMode}
            aria-label={spine.gatheringAria}
            title={spine.gatheringTitle}
            data-testid="f2f-gathering-toggle-btn"
            className={`${COMPACT_ICON_BTN} gap-1.5 md:w-auto md:px-3 ${
              gatheringMode
                ? 'border-violet-500 dark:border-violet-500 bg-violet-600 text-white dark:bg-violet-500 hover:bg-violet-700 dark:hover:bg-violet-600 shadow-xs'
                : 'border-violet-200 dark:border-violet-800/80 bg-violet-50/90 dark:bg-violet-950/40 text-violet-800 dark:text-violet-200 hover:bg-violet-100 dark:hover:bg-violet-900/60'
            } ${
              isSideBySide
                ? 'md:flex-col md:w-16 md:px-1.5 md:py-2 md:gap-0.5'
                : ''
            }`}
          >
            <Users
              className="w-4 h-4 md:w-3.5 md:h-3.5 shrink-0"
              aria-hidden="true"
            />
            <span
              className={`hidden md:inline ${isMainThai ? 'thai-text' : ''} ${
                isSideBySide
                  ? isMainThai
                    ? 'md:text-[10px]'
                    : 'md:text-[10px] md:leading-tight'
                  : ''
              }`}
            >
              {spine.gatheringLabel}
            </span>
          </button>
        )}
      </div>
    </div>
  );
};
