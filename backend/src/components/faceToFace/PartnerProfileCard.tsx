import React, { useEffect, useRef, useState } from 'react';
import { ModalOverlay, SegmentedControl } from '../ui';
import {
  ArrowLeftRight,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Moon,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  LanguageCode,
  LiveModelId,
  LiveTtsBackend,
  PartnerLanguage,
  SpeakerGender,
  SpeakerMemory,
  UserSettings,
} from '../../types/translator';
import {
  formatLiveSettingsSummary,
  getSpeakerGenderLabel,
} from '../../utils/faceToFaceLogic';
import type { MemoryRemovalTarget } from '../../utils/speakerMemoryLogic';
import { GENDER_OPTIONS, type PaneCopy } from './paneCopy';

export type { MemoryRemovalTarget };

interface PartnerProfileCardProps {
  paneLang: LanguageCode;
  position: 'first' | 'second';
  isSideBySide?: boolean;
  flipClass: string;
  isCompactViewport?: boolean;
  speakerName: string;
  copy: PaneCopy;
  settings: UserSettings;
  nameDraft: string;
  speakerGender: SpeakerGender;
  voiceEnabled: boolean;
  speakerMemory: SpeakerMemory;
  onNameChange: (value: string) => void;
  onNameBlur: () => void;
  onChangePartnerLanguage: (lang: PartnerLanguage) => void;
  effectiveLiveModel: LiveModelId;
  effectiveLiveTts: LiveTtsBackend;
  onOpenLiveSettings: () => void;
  onSetGender: (gender: SpeakerGender) => void;
  onSwapGenders: () => void;
  onSwapSides: () => void;
  onToggleVoiceOutput: () => void;
  onToggleDarkMode: () => void;
  onAddMemoryTerm: (term: string) => void;
  onRemoveMemoryItem: (target: MemoryRemovalTarget) => void;
  onResetSpeakerMemory: () => void;
  onClose: () => void;
}

export const PartnerProfileCard: React.FC<PartnerProfileCardProps> = ({
  paneLang,
  position,
  isSideBySide = false,
  flipClass,
  isCompactViewport = false,
  speakerName,
  copy,
  settings,
  nameDraft,
  speakerGender,
  voiceEnabled,
  speakerMemory,
  onNameChange,
  onNameBlur,
  onChangePartnerLanguage,
  effectiveLiveModel,
  effectiveLiveTts,
  onOpenLiveSettings,
  onSetGender,
  onSwapGenders,
  onSwapSides,
  onToggleVoiceOutput,
  onToggleDarkMode,
  onAddMemoryTerm,
  onRemoveMemoryItem,
  onResetSpeakerMemory,
  onClose,
}) => {
  const isThai = paneLang === 'th';
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [wordDraft, setWordDraft] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const memoryPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!memoryOpen) {
      setConfirmReset(false);
      return;
    }
    memoryPanelRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    });
  }, [memoryOpen]);

  useEffect(() => {
    if (!confirmReset) return;
    const timer = window.setTimeout(() => setConfirmReset(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmReset]);

  const totalMemoryItems =
    speakerMemory.vocabulary.length + speakerMemory.corrections.length;
  const liveSettingsSummary = formatLiveSettingsSummary(
    effectiveLiveModel,
    effectiveLiveTts
  );

  const handleAddWordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = wordDraft.trim();
    if (!cleaned) return;
    onAddMemoryTerm(cleaned);
    setWordDraft('');
  };

  const cardContent = (
    <div
      data-testid={`f2f-profile-card-${paneLang}`}
      className={
        isCompactViewport
          ? 'p-4 space-y-3'
          : `${
              memoryOpen ? 'mt-0.5 mb-auto' : 'my-auto'
            } w-full max-w-xl mx-auto rounded-2xl p-2.5 sm:p-3 space-y-2 shadow-sm bg-white dark:bg-[#111923] border border-slate-200 dark:border-slate-800 ${flipClass}`
      }
    >
      {isCompactViewport && (
        <div className="flex items-center justify-between gap-3 pb-2 border-b border-slate-100 dark:border-slate-800">
          <div className="min-w-0">
            <h2
              className={`text-base font-bold text-slate-900 dark:text-white truncate ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {speakerName}
            </h2>
            <p
              className={`text-xs text-slate-500 dark:text-slate-400 truncate ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {copy.langFull}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            data-testid={`f2f-profile-done-${paneLang}`}
            className={`min-h-[40px] px-4 rounded-xl text-sm font-semibold text-white cursor-pointer whitespace-nowrap shrink-0 ${
              isThai
                ? 'bg-teal-700 hover:bg-teal-800 dark:bg-teal-600'
                : 'bg-blue-700 hover:bg-blue-800 dark:bg-blue-600'
            }`}
          >
            <span className={isThai ? 'thai-text' : ''}>{copy.done}</span>
          </button>
        </div>
      )}

      {/* Row 1: Partner Name + Optional Inline Language Toggle + Done (desktop inline) */}
      <div
        className={`flex flex-wrap ${
          isSideBySide ? '' : 'sm:flex-nowrap'
        } items-end gap-2`}
      >
        <label className="flex-1 min-w-[140px] space-y-1">
          <span
            className={`block text-xs sm:text-[11px] font-medium text-slate-600 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {copy.nameLabel}
          </span>
          <input
            type="text"
            value={nameDraft}
            onChange={(e) => onNameChange(e.target.value)}
            onBlur={onNameBlur}
            placeholder={copy.namePlaceholder}
            aria-label={copy.nameLabel}
            className={`w-full min-h-[42px] sm:min-h-[36px] px-3 rounded-xl bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-base sm:text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 ${
              isThai ? 'thai-text' : ''
            }`}
          />
        </label>

        {!isThai && (
          <div className="space-y-1 shrink-0">
            <span className="block text-xs sm:text-[11px] font-medium text-slate-600 dark:text-slate-400">
              {paneLang === 'et' ? 'Keel' : 'Language'}
            </span>
            <SegmentedControl<PartnerLanguage>
              ariaLabel={paneLang === 'et' ? 'Keel' : 'Language'}
              size="sm"
              variant="borderless"
              defaultActiveClassName="bg-blue-700 text-white dark:bg-blue-600"
              value={settings.partnerLanguage}
              onChange={onChangePartnerLanguage}
              options={[
                {
                  value: 'en',
                  label: 'English (EN)',
                  shortLabel: 'EN',
                  testId: 'f2f-lang-opt-en',
                },
                {
                  value: 'et',
                  label: 'Eesti (ET)',
                  shortLabel: 'ET',
                  testId: 'f2f-lang-opt-et',
                },
              ]}
            />
          </div>
        )}

        {!isCompactViewport && (
          <button
            type="button"
            onClick={onClose}
            data-testid={`f2f-profile-done-${paneLang}`}
            className={`min-h-[36px] px-3.5 rounded-xl text-xs font-semibold text-white cursor-pointer whitespace-nowrap shrink-0 ${
              isThai
                ? 'bg-teal-700 hover:bg-teal-800 dark:bg-teal-600'
                : 'bg-blue-700 hover:bg-blue-800 dark:bg-blue-600'
            }`}
          >
            <span className={isThai ? 'thai-text' : ''}>{copy.done}</span>
          </button>
        )}
      </div>

      {/* Row 2: Settable Gender & Polite Particle + 1-Tap Couple Gender Swap */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`text-xs sm:text-[11px] font-medium text-slate-600 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {copy.genderLabel}
          </span>
          <button
            type="button"
            onClick={onSwapGenders}
            data-testid={`f2f-swap-genders-${paneLang}`}
            className="text-xs sm:text-[11px] font-semibold text-blue-700 dark:text-blue-400 hover:underline cursor-pointer whitespace-nowrap"
          >
            <span className={isThai ? 'thai-text' : ''}>{copy.swapGenders}</span>
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          {GENDER_OPTIONS.map((g) => {
            const active = speakerGender === g;
            const lbl = getSpeakerGenderLabel(g, paneLang);
            return (
              <button
                key={g}
                type="button"
                onClick={() => onSetGender(g)}
                aria-pressed={active}
                data-testid={`f2f-gender-${paneLang}-${g}`}
                className={`min-h-[42px] sm:min-h-[34px] px-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? isThai
                      ? 'bg-teal-700 text-white dark:bg-teal-600'
                      : 'bg-blue-700 text-white dark:bg-blue-600'
                    : 'bg-slate-100 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800'
                }`}
              >
                <span className={isThai ? 'thai-text' : ''}>{lbl.short}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Row 2.5: Compact 1-Line Live Settings Shortcut */}
      <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
        <button
          type="button"
          onClick={() => {
            onClose();
            onOpenLiveSettings();
          }}
          data-testid={`f2f-open-live-settings-${paneLang}`}
          className="w-full min-h-[42px] sm:min-h-[36px] px-2.5 rounded-xl flex items-center justify-between gap-2 text-xs font-semibold bg-slate-50 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-700/80 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 shrink-0">
            <SlidersHorizontal
              className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 shrink-0"
              aria-hidden="true"
            />
            <span className={isThai ? 'thai-text' : ''}>
              {copy.liveSettings.shortcutLabel}
            </span>
          </span>
          <span className="inline-flex items-center justify-end gap-1 min-w-0 text-[11px] font-medium text-slate-500 dark:text-slate-400">
            <span className="truncate">{liveSettingsSummary}</span>
            <ChevronRight
              className="w-3.5 h-3.5 shrink-0 opacity-75"
              aria-hidden="true"
            />
          </span>
        </button>
      </div>

      {/* Row 3: Seat Position + Voice Output (Text-Only) + Theme */}
      <div className="flex items-center gap-1.5 pt-2 border-t border-slate-100 dark:border-slate-800">
        <button
          type="button"
          onClick={() => {
            onSwapSides();
            onClose();
          }}
          data-testid={`f2f-profile-swap-seat-${paneLang}`}
          className="flex-1 min-w-0 min-h-[42px] sm:min-h-[34px] px-2.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 bg-slate-100 dark:bg-slate-800/80 text-slate-800 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
        >
          {isSideBySide ? (
            <ArrowLeftRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <ArrowUpDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
            {isSideBySide
              ? copy.swapSidesHorizontal
              : position === 'first'
              ? copy.moveToBottom
              : copy.swapSides}
          </span>
        </button>

        <button
          type="button"
          onClick={onToggleVoiceOutput}
          aria-pressed={voiceEnabled}
          className={`min-h-[42px] sm:min-h-[34px] px-2.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
            voiceEnabled
              ? 'bg-slate-100 dark:bg-slate-800/80 text-slate-800 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800'
              : 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200'
          }`}
        >
          {voiceEnabled ? (
            <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <VolumeX className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className={isThai ? 'thai-text' : ''}>
            {voiceEnabled ? copy.voiceOn : copy.textOnly}
          </span>
        </button>

        <button
          type="button"
          onClick={onToggleDarkMode}
          aria-label={
            settings.darkMode ? copy.themeToLightAria : copy.themeToDarkAria
          }
          className="min-h-[42px] sm:min-h-[34px] px-2.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 bg-slate-100 dark:bg-slate-800/80 text-slate-800 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
        >
          {settings.darkMode ? (
            <Sun
              className="w-3.5 h-3.5 text-amber-400 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <Moon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className={isThai ? 'thai-text' : ''}>
            {settings.darkMode ? copy.light : copy.dark}
          </span>
        </button>
      </div>

      {/* Row 4: Private On-Device Learned Speaker Memory (subtle & collapsible) */}
      <div className="pt-1.5 border-t border-slate-100 dark:border-slate-800">
        <button
          type="button"
          onClick={() => setMemoryOpen((prev) => !prev)}
          aria-expanded={memoryOpen}
          data-testid={`f2f-memory-toggle-${paneLang}`}
          className="w-full min-h-[40px] sm:min-h-[34px] px-2 rounded-xl flex items-center justify-between gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100/80 dark:hover:bg-slate-800/70 transition-colors cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 shrink-0">
            <Sparkles
              className={`w-3.5 h-3.5 shrink-0 ${
                isThai
                  ? 'text-teal-600 dark:text-teal-400'
                  : 'text-blue-600 dark:text-blue-400'
              }`}
              aria-hidden="true"
            />
            <span className={`font-semibold whitespace-nowrap ${isThai ? 'thai-text' : ''}`}>
              {copy.learnedTitle}
            </span>
          </span>
          <span className="inline-flex items-center justify-end gap-1.5 min-w-0 text-[11px] text-slate-500 dark:text-slate-400">
            <span className={`truncate ${isThai ? 'thai-text' : ''}`}>
              {totalMemoryItems > 0
                ? copy.learnedCount(totalMemoryItems)
                : copy.learnedEmpty}
            </span>
            {memoryOpen ? (
              <ChevronUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            )}
          </span>
        </button>

        {memoryOpen && (
          <div
            ref={memoryPanelRef}
            data-testid={`f2f-memory-panel-${paneLang}`}
            className="mt-1.5 px-1.5 pb-0.5 space-y-2 max-h-40 overflow-y-auto"
          >
            {totalMemoryItems > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {speakerMemory.corrections.map((c) => (
                  <span
                    key={c.id}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-lg text-[11px] font-medium bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 border border-amber-200/70 dark:border-amber-800/50"
                  >
                    <span className="max-w-[160px] truncate">
                      {c.heard} → {c.meant}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onRemoveMemoryItem({ kind: 'correction', id: c.id })
                      }
                      aria-label={copy.removeItemAria(`${c.heard} → ${c.meant}`)}
                      className="p-0.5 rounded hover:bg-amber-200/70 dark:hover:bg-amber-900/60 cursor-pointer"
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}

                {speakerMemory.vocabulary.map((term) => (
                  <span
                    key={term}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-lg text-[11px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200/80 dark:border-slate-700"
                  >
                    <span className="max-w-[140px] truncate">{term}</span>
                    <button
                      type="button"
                      onClick={() =>
                        onRemoveMemoryItem({ kind: 'vocabulary', value: term })
                      }
                      aria-label={copy.removeItemAria(term)}
                      className="p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <form
              onSubmit={handleAddWordSubmit}
              className="flex items-center gap-1.5"
            >
              <input
                type="text"
                value={wordDraft}
                onChange={(e) => setWordDraft(e.target.value.slice(0, 32))}
                placeholder={copy.addWordPlaceholder}
                aria-label={copy.addWordPlaceholder}
                data-testid={`f2f-memory-add-input-${paneLang}`}
                className={`flex-1 min-w-0 min-h-[40px] sm:min-h-[32px] px-2.5 rounded-lg bg-slate-50 dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-base sm:text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500 ${
                  isThai ? 'thai-text' : ''
                }`}
              />
              <button
                type="submit"
                disabled={!wordDraft.trim()}
                data-testid={`f2f-memory-add-btn-${paneLang}`}
                className="min-h-[40px] sm:min-h-[32px] px-3 sm:px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 bg-slate-200/80 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 cursor-pointer shrink-0"
              >
                <Plus className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span className={isThai ? 'thai-text' : ''}>{copy.addWordBtn}</span>
              </button>
              {totalMemoryItems > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (!confirmReset) {
                      setConfirmReset(true);
                      return;
                    }
                    setConfirmReset(false);
                    onResetSpeakerMemory();
                  }}
                  data-testid={`f2f-memory-reset-${paneLang}`}
                  className={`min-h-[40px] sm:min-h-[32px] px-2 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 ${
                    confirmReset
                      ? 'bg-rose-600 text-white hover:bg-rose-700'
                      : 'text-slate-500 dark:text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30'
                  }`}
                >
                  <RotateCcw className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span className={isThai ? 'thai-text' : ''}>
                    {confirmReset ? copy.resetMemoryConfirm : copy.resetMemory}
                  </span>
                </button>
              )}
            </form>
          </div>
        )}
      </div>
    </div>
  );

  if (isCompactViewport) {
    return (
      <ModalOverlay
        open
        portal
        variant="dialog"
        ariaLabel={copy.profileAria}
        onClose={onClose}
      >
        {cardContent}
      </ModalOverlay>
    );
  }

  return cardContent;
};
