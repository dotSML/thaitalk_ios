import React, { useRef } from 'react';
import { ArrowUpDown, Check, Loader2, X } from 'lucide-react';
import type {
  ConversationTurn,
  LanguageCode,
  UserSettings,
} from '../../types/translator';
import {
  needsSpaceBetweenCommittedAndProvisional,
  segmentTextWithUncertainSpans,
  type PaneDisplayContent,
} from '../../utils/faceToFaceLogic';
import type { PaneCopy } from './paneCopy';

interface PartnerTurnStageProps {
  paneLang: LanguageCode;
  rotated: boolean;
  isSideBySide: boolean;
  swapped: boolean;
  flipClass: string;
  copy: PaneCopy;
  settings: UserSettings;
  isAutoActive: boolean;
  content: PaneDisplayContent | null;
  viewedTurn: ConversationTurn | null;
  previousText: string | null;
  canFixTurn?: boolean;
  isEditingFix: boolean;
  fixDraft: string;
  isSavingFix: boolean;
  onStartFix?: () => void;
  onFixDraftChange: (value: string) => void;
  onCancelFix: () => void;
  onSubmitFix: (e: React.FormEvent) => void;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedAudioUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void;
  onSwapSides: () => void;
}

export const PartnerTurnStage: React.FC<PartnerTurnStageProps> = ({
  paneLang,
  rotated,
  isSideBySide,
  swapped,
  flipClass,
  copy,
  settings,
  isAutoActive,
  content,
  viewedTurn,
  previousText,
  canFixTurn = false,
  isEditingFix,
  fixDraft,
  isSavingFix,
  onStartFix,
  onFixDraftChange,
  onCancelFix,
  onSubmitFix,
  onSpeakText,
  onSwapSides,
}) => {
  const isThai = paneLang === 'th';
  // Stabilize streaming caption font size monotonically during a live preview so
  // provisional text revisions never cause the font to jump larger mid-stream.
  const maxLiveLenRef = useRef(0);
  const lastLiveRoleRef = useRef<'speaking' | 'receiving' | undefined>(
    undefined
  );

  if (!content || !content.isLivePreview) {
    maxLiveLenRef.current = 0;
    lastLiveRoleRef.current = undefined;
  } else {
    if (lastLiveRoleRef.current !== content.liveRole) {
      maxLiveLenRef.current = 0;
      lastLiveRoleRef.current = content.liveRole;
    }
    const currentLen = content.primaryText.trim().length;
    if (currentLen > maxLiveLenRef.current) {
      maxLiveLenRef.current = currentLen;
    }
  }

  if (content) {
    const primaryLen = content.isLivePreview
      ? maxLiveLenRef.current
      : content.primaryText.trim().length;
    const primarySizeClass = isThai
      ? primaryLen > 95
        ? isSideBySide
          ? 'text-lg sm:text-xl md:text-2xl'
          : 'text-lg sm:text-xl md:text-2xl [@media(max-height:520px)]:text-base'
        : primaryLen > 50
        ? isSideBySide
          ? 'text-xl sm:text-2xl md:text-3xl'
          : 'text-xl sm:text-2xl md:text-3xl [@media(max-height:520px)]:text-base'
        : isSideBySide
        ? 'text-2xl sm:text-3xl md:text-4xl lg:text-5xl'
        : 'text-2xl sm:text-3xl md:text-4xl [@media(max-height:520px)]:text-lg [@media(min-height:960px)]:text-5xl'
      : primaryLen > 125
      ? isSideBySide
        ? 'text-lg sm:text-xl md:text-2xl'
        : 'text-lg sm:text-xl md:text-2xl [@media(max-height:520px)]:text-base'
      : primaryLen > 70
      ? isSideBySide
        ? 'text-xl sm:text-2xl md:text-3xl'
        : 'text-xl sm:text-2xl md:text-3xl [@media(max-height:520px)]:text-base'
      : isSideBySide
      ? 'text-2xl sm:text-3xl md:text-4xl lg:text-5xl'
      : 'text-2xl sm:text-3xl md:text-4xl [@media(max-height:520px)]:text-lg [@media(min-height:960px)]:text-5xl';

    const committedText = content.committedText;
    const provisionalText = content.isLivePreview
      ? content.provisionalText
      : undefined;
    const hasPrimaryText = Boolean(
      committedText || provisionalText || content.primaryText
    );
    const uncertainSpans = content.uncertainSpans;
    const hasUncertainSpans = Boolean(
      uncertainSpans && uncertainSpans.length > 0
    );
    const committedSegments = committedText
      ? segmentTextWithUncertainSpans(committedText, uncertainSpans)
      : [];
    const showProvisionalSpace =
      Boolean(committedText && provisionalText) &&
      needsSpaceBetweenCommittedAndProvisional(
        committedText,
        provisionalText ?? ''
      );
    const canTapUncertainToFix = Boolean(
      canFixTurn && onStartFix && !content.isLivePreview
    );

    return (
      <div
        className={`my-auto shrink-0 w-full max-w-2xl mx-auto text-center px-1 ${
          isThai ? 'space-y-2 sm:space-y-3' : 'space-y-1.5 sm:space-y-2.5'
        } ${flipClass}`}
      >
        {previousText && !content.isLivePreview && !isEditingFix && (
          <p
            className={`text-sm text-slate-400 dark:text-slate-500 truncate max-w-lg mx-auto ${
              isSideBySide
                ? 'hidden md:block'
                : 'hidden [@media(min-height:920px)]:block'
            } ${isThai ? 'thai-text' : ''}`}
          >
            {previousText}
          </p>
        )}

        {isEditingFix && viewedTurn ? (
          <form
            onSubmit={onSubmitFix}
            className="w-full max-w-xl mx-auto flex flex-col sm:flex-row items-stretch sm:items-center gap-2 rounded-2xl bg-white/95 dark:bg-[#111923] border border-slate-200 dark:border-slate-700 p-2 shadow-sm"
          >
            <input
              type="text"
              autoFocus
              maxLength={2000}
              value={fixDraft}
              onChange={(e) => onFixDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing && !isSavingFix) {
                  e.preventDefault();
                  onCancelFix();
                }
              }}
              disabled={isSavingFix}
              placeholder={copy.fixPlaceholder}
              aria-label={copy.fixAria}
              data-testid={`f2f-fix-input-${paneLang}`}
              className={`flex-1 min-w-0 min-h-[40px] sm:min-h-[38px] px-3 rounded-xl bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-base font-medium text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 ${
                isThai ? 'thai-text' : ''
              }`}
            />
            <div className="flex items-center justify-end gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isSavingFix}
                onClick={onCancelFix}
                data-testid={`f2f-fix-cancel-${paneLang}`}
                className="min-h-[36px] px-2.5 rounded-xl text-xs font-medium inline-flex items-center gap-1 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
              >
                <X className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className={isThai ? 'thai-text' : ''}>
                  {copy.cancelFix}
                </span>
              </button>
              <button
                type="submit"
                disabled={isSavingFix || !fixDraft.trim()}
                data-testid={`f2f-fix-save-${paneLang}`}
                className={`min-h-[36px] px-3 rounded-xl text-xs font-semibold text-white inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer ${
                  isThai
                    ? 'bg-teal-700 hover:bg-teal-800 dark:bg-teal-600'
                    : 'bg-blue-700 hover:bg-blue-800 dark:bg-blue-600'
                }`}
              >
                {isSavingFix ? (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className={isThai ? 'thai-text' : ''}>
                  {copy.saveFix}
                </span>
              </button>
            </div>
          </form>
        ) : hasPrimaryText ? (
          <>
            <p
              lang={paneLang}
              aria-live={content.isLivePreview ? 'polite' : undefined}
              className={`font-bold text-slate-900 dark:text-white break-words ${primarySizeClass} ${
                isThai
                  ? 'thai-text thai-display'
                  : 'tracking-tight text-balance leading-snug'
              }`}
            >
              {committedSegments.map((seg, idx) =>
                seg.uncertain ? (
                  canTapUncertainToFix ? (
                    <button
                      key={`u-${idx}`}
                      type="button"
                      onClick={onStartFix}
                      title={copy.noisyAudioTapToEdit}
                      aria-label={copy.fixUncertainAria(seg.text)}
                      data-testid={`f2f-uncertain-span-${paneLang}`}
                      className="inline p-0 m-0 bg-transparent border-0 [font:inherit] [letter-spacing:inherit] [line-height:inherit] text-inherit align-baseline underline decoration-dotted decoration-amber-500/80 underline-offset-4 hover:decoration-amber-600 dark:hover:decoration-amber-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/70 rounded-xs cursor-pointer"
                    >
                      {seg.text}
                    </button>
                  ) : (
                    <span
                      key={`u-${idx}`}
                      data-testid={`f2f-uncertain-span-${paneLang}`}
                      className="underline decoration-dotted decoration-amber-500/80 underline-offset-4"
                    >
                      {seg.text}
                    </span>
                  )
                ) : (
                  <React.Fragment key={`t-${idx}`}>{seg.text}</React.Fragment>
                )
              )}
              {showProvisionalSpace ? ' ' : null}
              {provisionalText && (
                <span
                  data-testid={`f2f-provisional-text-${paneLang}`}
                  className="opacity-60 italic"
                >
                  {provisionalText}
                </span>
              )}
              {content.isLivePreview && (
                <>
                  {' '}
                  <span
                    aria-hidden="true"
                    className={`inline-block align-middle ml-1.5 w-2.5 h-2.5 rounded-full animate-pulse ${
                      content.liveRole === 'receiving'
                        ? 'bg-emerald-500'
                        : isThai
                        ? 'bg-teal-500'
                        : 'bg-blue-500'
                    }`}
                  />
                </>
              )}
            </p>
            {hasUncertainSpans && canTapUncertainToFix && (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={onStartFix}
                  data-testid={`f2f-uncertain-hint-${paneLang}`}
                  className={`inline-flex items-center justify-center px-2.5 py-0.5 rounded-full text-[11px] sm:text-xs font-medium text-amber-800 dark:text-amber-300 bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 hover:bg-amber-100/90 dark:hover:bg-amber-900/50 transition-colors cursor-pointer ${
                    isThai ? 'thai-text' : ''
                  }`}
                >
                  {copy.noisyAudioTapToEdit}
                </button>
              </div>
            )}
          </>
        ) : content.isLivePreview ? (
          <p
            aria-live="polite"
            className={`inline-flex items-center justify-center gap-2 font-semibold text-slate-500 dark:text-slate-400 text-lg sm:text-xl md:text-2xl ${
              isThai ? 'thai-text' : ''
            }`}
          >
            <Loader2
              className="w-5 h-5 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0"
              aria-hidden="true"
            />
            <span>
              {content.liveRole === 'receiving'
                ? copy.translating
                : copy.hearingYou}
            </span>
          </p>
        ) : null}

        {content.phonetic && settings.showPhonetics && (
          <p
            className={`text-sm sm:text-base md:text-lg font-medium text-teal-700 dark:text-teal-400 ${
              !isSideBySide ? '[@media(max-height:520px)]:text-xs' : ''
            }`}
          >
            {content.phonetic}
          </p>
        )}

        {content.secondaryText && (
          <p
            className={`text-xs sm:text-sm md:text-base text-slate-500 dark:text-slate-400 break-words max-w-xl mx-auto ${
              !isSideBySide ? '[@media(max-height:520px)]:hidden' : ''
            } ${!isThai ? 'thai-text' : ''}`}
          >
            {content.secondaryText}
          </p>
        )}

        {content.alternatives.length > 0 && !content.isLivePreview && (
          <div
            className={`hidden sm:flex flex-wrap items-center justify-center gap-1.5 pt-0.5 ${
              !isSideBySide ? '[@media(max-height:560px)]:hidden' : ''
            }`}
          >
            {content.alternatives.map((alt, idx) => (
              <button
                key={`${idx}-${alt}`}
                type="button"
                aria-label={copy.listenAltAria(alt)}
                onClick={() =>
                  onSpeakText(
                    alt,
                    content.speakLang,
                    false,
                    undefined,
                    content.speakerOrigin
                  )
                }
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium bg-white/80 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-700/80 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {alt}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`my-auto shrink-0 w-full max-w-lg mx-auto text-center space-y-2 sm:space-y-3 ${
        !isSideBySide ? '[@media(max-height:520px)]:space-y-0.5' : ''
      } ${flipClass}`}
    >
      <div className="space-y-1">
        <p
          lang={paneLang}
          className={`text-xl sm:text-2xl md:text-3xl font-bold text-slate-800 dark:text-slate-100 ${
            !isSideBySide ? '[@media(max-height:520px)]:text-lg' : ''
          } ${isThai ? 'thai-text thai-display' : 'tracking-tight text-balance'}`}
        >
          {isAutoActive ? copy.autoReadyHeadline : copy.readyHeadline}
        </p>
        <p
          className={`text-xs sm:text-sm md:text-base text-slate-500 dark:text-slate-400 ${
            !isSideBySide ? '[@media(max-height:520px)]:hidden' : ''
          } ${isThai ? 'thai-text' : ''}`}
        >
          {isAutoActive ? copy.autoReadySub : copy.readySub(swapped)}
        </p>
      </div>

      {!rotated && !isSideBySide && (
        <div className="pt-0.5 hidden [@media(min-height:820px)]:block">
          <button
            type="button"
            onClick={onSwapSides}
            data-testid="f2f-seat-helper-btn"
            className="inline-flex items-center justify-center gap-1.5 min-h-[36px] px-3 rounded-xl text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/50 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
          >
            <ArrowUpDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span className={!isThai ? 'thai-text' : ''}>{copy.seatHelper}</span>
          </button>
        </div>
      )}
    </div>
  );
};
