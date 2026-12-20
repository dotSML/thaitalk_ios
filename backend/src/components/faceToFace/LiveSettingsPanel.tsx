import React from 'react';
import {
  AlertTriangle,
  ChevronRight,
  Lock,
  Sparkles,
  Terminal,
  Users,
  VolumeX,
  Waves,
  Zap,
} from 'lucide-react';
import type {
  LanguageCode,
  LiveModelId,
  LivePausePacing,
  LivePresetId,
  LiveSttBackend,
  LiveTtsBackend,
  UserSettings,
} from '../../types/translator';
import type { LiveCapabilities } from '../../utils/api';
import {
  detectMatchingLivePreset,
  getLiveModelSpec,
  getLiveTtsSpec,
  LIVE_MODELS,
  LIVE_PRESETS,
  LIVE_TTS_OPTIONS,
} from '../../utils/liveModels';
import {
  getLiveSttSpec,
  LIVE_STT_OPTIONS,
} from '../../utils/liveSttModels';
import { parseGlossaryTerms } from '../../utils/liveProtocolLogic';
import { parsePausePacing, parseScenePreset } from '../../utils/storage';
import { SegmentedControl } from '../ui';
import { getPaneCopy, SCENE_PRESET_OPTIONS } from './paneCopy';

export interface LiveSettingsPanelProps {
  uiLang: LanguageCode;
  context: 'face-to-face' | 'gathering';
  isLiveActive: boolean;
  settings: UserSettings;
  liveCapabilities: LiveCapabilities | null;
  effectiveLiveModel: LiveModelId;
  isSavedModelUnavailable: boolean;
  isGatheringFallback: boolean;
  modelAvailableMap: ReadonlyMap<LiveModelId, boolean> | null;
  effectiveLiveTts: LiveTtsBackend;
  isCoupledNativeTts: boolean;
  isSavedTtsUnavailable: boolean;
  ttsAvailableMap: ReadonlyMap<LiveTtsBackend, boolean> | null;
  effectiveLiveStt: LiveSttBackend;
  isCoupledNativeStt: boolean;
  isGatheringForcedStt: boolean;
  isSavedSttUnavailable: boolean;
  sttAvailableMap: ReadonlyMap<LiveSttBackend, boolean> | null;
  onApplyLivePreset: (presetId: LivePresetId) => void;
  onChangeLiveModel: (model: LiveModelId) => void;
  onChangeLiveTts: (tts: LiveTtsBackend) => void;
  onChangeLiveStt: (stt: LiveSttBackend) => void;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onToggleGatheringMode?: () => void;
  devModeEnabled?: boolean;
  devHudEnabled?: boolean;
  devModifiedCount?: number;
  onToggleDevMode?: () => void;
  onToggleDevHud?: () => void;
  onOpenDevSettings?: () => void;
  onClose?: () => void;
}

function getModelActiveClasses(modelId: LiveModelId): string {
  switch (modelId) {
    case 'soniox_sts_v6':
    case 'soniox-direct':
      return 'bg-amber-600 text-white border-amber-600 dark:bg-amber-500 dark:text-slate-950 dark:border-amber-500 shadow-xs';
    case 'gemini_live_translate':
      return 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-950 dark:border-white shadow-xs';
    case 'apple_offline':
      return 'bg-emerald-600 text-white border-emerald-600 dark:bg-emerald-500 dark:text-slate-950 dark:border-emerald-500 shadow-xs';
    case 'gemini-4-live':
    case 'gemini-live-1':
    case 'gemini-live-1-full':
    case 'gemini-live-duplex-1':
    case 'soniox_gemini_polish':
    case 'gemini-4-helium':
    case 'gemini-4-neon':
    case 'claude-haiku-5-5':
    case 'gpt-6-luna-fast':
    default:
      return 'bg-violet-600 text-white border-violet-600 dark:bg-violet-500 dark:text-white dark:border-violet-500 shadow-xs';
  }
}

export const LiveSettingsPanel: React.FC<LiveSettingsPanelProps> = ({
  uiLang,
  context,
  isLiveActive,
  settings,
  liveCapabilities,
  effectiveLiveModel,
  isSavedModelUnavailable,
  isGatheringFallback,
  modelAvailableMap,
  effectiveLiveTts,
  isCoupledNativeTts,
  isSavedTtsUnavailable,
  ttsAvailableMap,
  effectiveLiveStt,
  isCoupledNativeStt,
  isGatheringForcedStt,
  isSavedSttUnavailable,
  sttAvailableMap,
  onApplyLivePreset,
  onChangeLiveModel,
  onChangeLiveTts,
  onChangeLiveStt,
  onUpdateSettings,
  onToggleGatheringMode,
  devModeEnabled = false,
  devHudEnabled = false,
  devModifiedCount = 0,
  onToggleDevMode,
  onToggleDevHud,
  onOpenDevSettings,
  onClose,
}) => {
  const isThai = uiLang === 'th';
  const isGatheringContext = context === 'gathering';
  const copy = getPaneCopy(uiLang, settings.partnerLanguage);
  const ls = copy.liveSettings;

  const effectiveModelSpec = getLiveModelSpec(effectiveLiveModel);
  const isSonioxMissing =
    liveCapabilities?.providers.soniox === false &&
    (effectiveModelSpec.provider === 'soniox' ||
      (effectiveModelSpec.supportsSttSelection &&
        effectiveLiveStt === 'soniox-stt-rt-v6') ||
      (effectiveModelSpec.supportsTtsSelection &&
        effectiveLiveTts === 'soniox-tts-rt-v2'));
  const activePreset = detectMatchingLivePreset(
    isGatheringContext ? effectiveLiveModel : settings.liveModel,
    isGatheringContext ? effectiveLiveTts : settings.liveTts
  );
  const activeScenePreset = parseScenePreset(settings.scenePreset);
  const activePausePacing = parsePausePacing(settings.pausePacing);
  const glossaryTermsCount = parseGlossaryTerms(settings.sessionGlossary).length;
  const isSimultaneousSpeechDisabled =
    effectiveModelSpec.provider !== 'soniox' || !settings.autoPlayAudio;
  const simultaneousSpeechDisabledNotice =
    effectiveModelSpec.provider !== 'soniox'
      ? ls.simultaneousSonioxOnlyNotice
      : !settings.autoPlayAudio
      ? ls.voiceMutedNotice
      : null;
  const showSimultaneousDirectStreamNote =
    !isSimultaneousSpeechDisabled &&
    Boolean(settings.simultaneousSpeech) &&
    (effectiveModelSpec.id === 'soniox_gemini_polish' ||
      effectiveLiveTts === 'gemini-3.8-tts');

  const presetOptions = LIVE_PRESETS.map((preset) => {
    const presetModelSpec = getLiveModelSpec(preset.liveModel);
    const modelUnavailable = modelAvailableMap?.get(preset.liveModel) === false;
    const ttsUnavailable =
      preset.liveTts !== undefined &&
      ttsAvailableMap?.get(preset.liveTts) === false;
    const disallowedInGathering =
      isGatheringContext && !presetModelSpec.supportsGathering;
    const disabled =
      isLiveActive ||
      modelUnavailable ||
      ttsUnavailable ||
      disallowedInGathering;
    const Icon =
      preset.id === 'fast'
        ? Zap
        : preset.id === 'regular'
        ? Waves
        : Sparkles;
    const activeClassName =
      preset.id === 'fast'
        ? 'bg-amber-600 text-white dark:bg-amber-500 dark:text-slate-950 shadow-xs'
        : preset.id === 'regular'
        ? 'bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-950 shadow-xs'
        : 'bg-violet-600 text-white dark:bg-violet-500 dark:text-white shadow-xs';
    return {
      value: preset.id,
      disabled,
      activeClassName,
      testId: `live-preset-${preset.id}`,
      title: isLiveActive
        ? ls.midSessionLockNotice
        : modelUnavailable || ttsUnavailable
        ? ls.noKeyAria(presetModelSpec.fullLabel)
        : disallowedInGathering
        ? ls.gatheringTranslatorBadge
        : ls.presets[preset.id],
      label: (
        <span className="inline-flex items-center justify-center gap-1.5">
          <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span className={isThai ? 'thai-text' : ''}>
            {ls.presets[preset.id]}
          </span>
        </span>
      ),
    };
  });

  const handleToggleGathering = () => {
    if (onToggleGatheringMode) {
      onToggleGatheringMode();
    } else {
      onUpdateSettings({ gatheringMode: !settings.gatheringMode });
    }
    onClose?.();
  };

  return (
    <div
      lang={uiLang}
      data-testid="live-settings-panel"
      className="space-y-4 text-slate-900 dark:text-slate-100"
    >
      {/* Server Soniox Missing Warning Banner */}
      {isSonioxMissing && (
        <div
          role="alert"
          data-testid="live-settings-soniox-missing-banner"
          className="flex items-start gap-2.5 rounded-2xl border border-rose-300 dark:border-rose-800/80 bg-rose-50 dark:bg-rose-950/50 px-3 py-2.5 text-xs font-medium text-rose-900 dark:text-rose-200"
        >
          <AlertTriangle
            className="w-4 h-4 shrink-0 mt-0.5 text-rose-600 dark:text-rose-400"
            aria-hidden="true"
          />
          <p className={`leading-snug ${isThai ? 'thai-text' : ''}`}>
            {ls.sonioxMissingBanner}
          </p>
        </div>
      )}

      {/* Mid-session Lock Notice */}
      {isLiveActive && (
        <div
          role="status"
          data-testid="live-settings-mid-session-notice"
          className="flex items-start gap-2 rounded-2xl border border-amber-200 dark:border-amber-800/70 bg-amber-50/90 dark:bg-amber-950/40 px-3 py-2 text-xs font-medium text-amber-950 dark:text-amber-200"
        >
          <Lock
            className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <p className={`leading-snug ${isThai ? 'thai-text' : ''}`}>
            {ls.midSessionLockNotice}
          </p>
        </div>
      )}

      {/* Section 1: Quick Presets (Fast / Regular / Pro + Custom badge) */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`text-xs font-semibold text-slate-700 dark:text-slate-300 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.quickPresetsLabel}
          </span>
          {activePreset === null && (
            <span
              data-testid="live-preset-custom-badge"
              className={`px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200/80 dark:border-slate-700 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {ls.customBadge}
            </span>
          )}
        </div>
        <SegmentedControl<LivePresetId>
          ariaLabel={ls.quickPresetsLabel}
          testId="live-presets-control"
          size="md"
          variant="borderless"
          layout="grid"
          className="w-full [&>button]:min-h-[42px] [&>button]:px-2 [&>button]:inline-flex [&>button]:items-center [&>button]:justify-center"
          value={activePreset}
          onChange={onApplyLivePreset}
          options={presetOptions}
        />
      </section>

      {/* Section 2: Unified Translator Picker (zero-drift + legacy compatibility models) */}
      <section className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800">
        <div className="space-y-0.5">
          <span
            className={`block text-xs font-semibold text-slate-700 dark:text-slate-300 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.translatorLabel}
          </span>
          <p
            data-testid="live-model-active-hint"
            className={`text-[11px] leading-snug text-slate-500 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.modelHints[effectiveLiveModel]}
          </p>
        </div>

        <div
          role="group"
          aria-label={ls.translatorLabel}
          className="grid grid-cols-2 gap-2"
        >
          {LIVE_MODELS.filter((model) => model.id !== 'gemini-4-live').map((model) => {
            const isUnavailable = modelAvailableMap?.get(model.id) === false;
            const isGatheringUnsupported =
              isGatheringContext && !model.supportsGathering;
            const isDisabled =
              isLiveActive || isUnavailable || isGatheringUnsupported;
            const isSaved = settings.liveModel === model.id;
            const isEffective = effectiveLiveModel === model.id;
            const isSelectedActive =
              isSaved && !isUnavailable && !isGatheringUnsupported;
            const isFallbackActive =
              isEffective &&
              !isSelectedActive &&
              !isUnavailable &&
              !isGatheringUnsupported;

            const buttonTitle = isUnavailable
              ? ls.noKeyAria(model.fullLabel)
              : isGatheringUnsupported
              ? `${model.fullLabel} — ${ls.gatheringTranslatorBadge}`
              : isLiveActive
              ? ls.midSessionLockNotice
              : model.fullLabel;

            return (
              <button
                key={model.id}
                type="button"
                disabled={isDisabled}
                onClick={() => onChangeLiveModel(model.id)}
                aria-pressed={isSelectedActive || isFallbackActive}
                aria-label={buttonTitle}
                title={buttonTitle}
                data-testid={`live-model-${model.id}`}
                data-effective={isEffective ? 'true' : undefined}
                className={`min-h-[48px] px-2.5 py-1.5 rounded-xl flex flex-col items-center justify-center text-center border transition-colors ${
                  isSelectedActive
                    ? `${getModelActiveClasses(model.id)} ${
                        isLiveActive
                          ? 'opacity-75 cursor-not-allowed'
                          : 'cursor-pointer'
                      }`
                    : isFallbackActive
                    ? `bg-violet-50/90 dark:bg-violet-950/45 text-violet-950 dark:text-violet-100 border-violet-400 dark:border-violet-500 ${
                        isLiveActive
                          ? 'opacity-75 cursor-not-allowed'
                          : 'cursor-pointer hover:bg-violet-100/80 dark:hover:bg-violet-900/50'
                      }`
                    : isDisabled
                    ? 'opacity-50 cursor-not-allowed bg-slate-50/80 dark:bg-slate-900/40 text-slate-500 dark:text-slate-400 border-slate-200/80 dark:border-slate-800'
                    : 'cursor-pointer bg-white dark:bg-slate-900/70 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800/80'
                }`}
              >
                <span className="text-[10px] leading-tight font-medium opacity-80 truncate max-w-full">
                  {model.providerLabel}
                </span>
                <span className="text-xs leading-tight font-bold truncate max-w-full">
                  {model.shortLabel}
                </span>
                {model.experimental ? (
                  <span
                    className={`mt-0.5 px-1.5 py-px rounded-full text-[9px] leading-tight font-semibold bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-200 truncate max-w-full ${
                      isThai ? 'thai-text' : ''
                    }`}
                  >
                    {ls.experimentalBadge}
                  </span>
                ) : isUnavailable ? (
                  <span
                    className={`mt-0.5 px-1.5 py-px rounded-full text-[9px] leading-tight font-semibold bg-slate-200/90 dark:bg-slate-800 text-slate-600 dark:text-slate-300 truncate max-w-full ${
                      isThai ? 'thai-text' : ''
                    }`}
                  >
                    {ls.noKey}
                  </span>
                ) : isGatheringUnsupported ? (
                  <span
                    className={`mt-0.5 px-1.5 py-px rounded-full text-[9px] leading-tight font-semibold bg-slate-200/90 dark:bg-slate-800 text-slate-600 dark:text-slate-300 truncate max-w-full ${
                      isThai ? 'thai-text' : ''
                    }`}
                  >
                    {ls.gatheringTranslatorBadge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Gathering non-clobbering fallback notice */}
        {isGatheringContext && isGatheringFallback && (
          <p
            role="status"
            data-testid="live-settings-gathering-notice"
            className={`text-[11px] leading-snug font-medium px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.gatheringTranslatorNotice(effectiveModelSpec.fullLabel)}
          </p>
        )}

        {/* Saved model missing-key fallback notice */}
        {isSavedModelUnavailable && (
          <p
            role="status"
            data-testid="live-model-fallback-notice"
            className={`text-[11px] leading-snug font-medium px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {effectiveLiveModel !== settings.liveModel
              ? ls.modelFallbackNotice(
                  getLiveModelSpec(settings.liveModel).fullLabel,
                  effectiveModelSpec.fullLabel
                )
              : ls.modelAllUnavailableNotice(
                  getLiveModelSpec(settings.liveModel).fullLabel
                )}
          </p>
        )}
      </section>

      {/* Section 3: Speech Recognition (STT) */}
      <section
        data-testid="live-stt-section"
        className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800"
      >
        <div className="space-y-0.5">
          <span
            className={`block text-xs font-semibold text-slate-700 dark:text-slate-300 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.sttLabel}
          </span>
          <p
            className={`text-[11px] leading-snug text-slate-500 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {isCoupledNativeStt
              ? ls.sttBuiltInHint
              : ls.sttHints[effectiveLiveStt]}
          </p>
        </div>

        {isCoupledNativeStt ? (
          <div
            data-testid="live-stt-builtin-pill"
            className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50 dark:bg-slate-900/70 flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200"
          >
            <Waves
              className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0"
              aria-hidden="true"
            />
            <span className={isThai ? 'thai-text' : ''}>
              {effectiveModelSpec.provider === 'soniox'
                ? 'Soniox STT'
                : ls.sttBuiltInLabel}
            </span>
          </div>
        ) : (
          <>
            {isGatheringForcedStt && (
              <p
                role="status"
                data-testid="live-stt-gathering-forced-notice"
                className={`text-[11px] leading-snug font-medium px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60 ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {ls.sttGatheringForcedNotice}
              </p>
            )}
            <div
              role="group"
              aria-label={ls.sttLabel}
              className="grid grid-cols-2 gap-2"
            >
              {LIVE_STT_OPTIONS.map((option) => {
                const isUnavailable = sttAvailableMap?.get(option.id) === false;
                const isDisabled = isLiveActive || isUnavailable;
                const isEffective = effectiveLiveStt === option.id;
                const isActive = isEffective && !isUnavailable;
                const title = isUnavailable
                  ? ls.noKeyAria(option.label)
                  : isLiveActive
                  ? ls.midSessionLockNotice
                  : option.label;
                return (
                  <button
                    key={option.id}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => onChangeLiveStt(option.id)}
                    aria-pressed={isEffective}
                    aria-label={title}
                    title={title}
                    data-testid={`live-stt-${option.id}`}
                    data-effective={isEffective ? 'true' : undefined}
                    className={`min-h-[44px] px-3 py-1.5 rounded-xl flex flex-col items-center justify-center text-center border transition-colors min-w-0 ${
                      isActive
                        ? `bg-cyan-700 text-white border-cyan-700 dark:bg-cyan-600 dark:border-cyan-600 shadow-xs ${
                            isLiveActive
                              ? 'opacity-75 cursor-not-allowed'
                              : 'cursor-pointer'
                          }`
                        : isDisabled
                        ? 'opacity-50 cursor-not-allowed bg-slate-50/80 dark:bg-slate-900/40 text-slate-500 dark:text-slate-400 border-slate-200/80 dark:border-slate-800'
                        : 'cursor-pointer bg-white dark:bg-slate-900/70 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800/80'
                    }`}
                  >
                    <span className="text-xs leading-tight font-bold truncate max-w-full">
                      {option.label}
                    </span>
                    {isUnavailable && (
                      <span
                        className={`mt-0.5 px-1.5 py-px rounded-full text-[9px] leading-tight font-semibold bg-slate-200/90 dark:bg-slate-800 text-slate-600 dark:text-slate-300 truncate max-w-full ${
                          isThai ? 'thai-text' : ''
                        }`}
                      >
                        {ls.noKey}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            {isSavedSttUnavailable &&
              effectiveLiveStt !== (settings.liveStt ?? 'soniox-stt-rt-v6') && (
                <p
                  role="status"
                  data-testid="live-stt-fallback-notice"
                  className={`text-[11px] leading-snug font-medium px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60 ${
                    isThai ? 'thai-text' : ''
                  }`}
                >
                  {ls.sttFallbackNotice(
                    getLiveSttSpec(settings.liveStt ?? 'soniox-stt-rt-v6').label,
                    getLiveSttSpec(effectiveLiveStt).label
                  )}
                </p>
              )}
          </>
        )}

        {effectiveLiveModel === 'gemini-live-duplex-1' && (
          <p
            role="status"
            data-testid="live-duplex-beta-notice"
            className={`text-[11px] leading-snug font-medium px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.duplexBetaNotice}
          </p>
        )}
      </section>

      {/* Section 4: Voice Engine (2 options or built-in pill for Gemini voice models) */}

      <section
        data-testid="live-tts-section"
        className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800"
      >
        <div className="space-y-0.5">
          <span
            className={`block text-xs font-semibold text-slate-700 dark:text-slate-300 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {ls.voiceLabel}
          </span>
          <p
            className={`text-[11px] leading-snug text-slate-500 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {isCoupledNativeTts
              ? ls.voiceBuiltInHint
              : ls.voiceHints[effectiveLiveTts]}
          </p>
        </div>

        {isCoupledNativeTts ? (
          <div
            data-testid="live-tts-builtin-pill"
            className="min-h-[44px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50 dark:bg-slate-900/70 flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200"
          >
            <Waves
              className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0"
              aria-hidden="true"
            />
            <span className={isThai ? 'thai-text' : ''}>
              {ls.voiceBuiltInLabel}
            </span>
          </div>
        ) : (
          <div
            role="group"
            aria-label={ls.voiceLabel}
            className="grid grid-cols-2 gap-2"
          >
            {LIVE_TTS_OPTIONS.map((option) => {
              const isUnavailable = ttsAvailableMap?.get(option.id) === false;
              const isDisabled = isLiveActive || isUnavailable;
              const isEffective = effectiveLiveTts === option.id;
              const isActive = isEffective && !isUnavailable;
              const title = isUnavailable
                ? ls.noKeyAria(option.label)
                : isLiveActive
                ? ls.midSessionLockNotice
                : option.label;
              return (
                <button
                  key={option.id}
                  type="button"
                  disabled={isDisabled}
                  onClick={() => onChangeLiveTts(option.id)}
                  aria-pressed={isEffective}
                  aria-label={title}
                  title={title}
                  data-testid={`live-tts-${option.id}`}
                  data-effective={isEffective ? 'true' : undefined}
                  className={`min-h-[44px] px-3 py-1.5 rounded-xl flex flex-col items-center justify-center text-center border transition-colors min-w-0 ${
                    isActive
                      ? `bg-violet-600 text-white border-violet-600 dark:bg-violet-500 dark:border-violet-500 shadow-xs ${
                          isLiveActive
                            ? 'opacity-75 cursor-not-allowed'
                            : 'cursor-pointer'
                        }`
                      : isDisabled
                      ? 'opacity-50 cursor-not-allowed bg-slate-50/80 dark:bg-slate-900/40 text-slate-500 dark:text-slate-400 border-slate-200/80 dark:border-slate-800'
                      : 'cursor-pointer bg-white dark:bg-slate-900/70 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800/80'
                  }`}
                >
                  <span className="text-xs leading-tight font-bold truncate max-w-full">
                    {option.label}
                  </span>
                  {isUnavailable && (
                    <span
                      className={`mt-0.5 px-1.5 py-px rounded-full text-[9px] leading-tight font-semibold bg-slate-200/90 dark:bg-slate-800 text-slate-600 dark:text-slate-300 truncate max-w-full ${
                        isThai ? 'thai-text' : ''
                      }`}
                    >
                      {ls.noKey}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {!isCoupledNativeTts &&
          isSavedTtsUnavailable &&
          effectiveLiveTts !== settings.liveTts && (
            <p
              role="status"
              data-testid="live-tts-fallback-notice"
              className={`text-[11px] leading-snug font-medium px-2.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 border border-amber-200/80 dark:border-amber-800/60 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {ls.voiceFallbackNotice(
                getLiveTtsSpec(settings.liveTts).label,
                getLiveTtsSpec(effectiveLiveTts).label
              )}
            </p>
          )}

        {!settings.autoPlayAudio && (
          <p
            data-testid="live-tts-muted-notice"
            className={`flex items-center gap-1.5 text-[11px] leading-snug text-amber-800 dark:text-amber-300 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            <VolumeX className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{ls.voiceMutedNotice}</span>
          </p>
        )}
      </section>

      {/* Section 4: Context & Pacing (ALWAYS enabled — hot-updates mid-session) */}
      <section
        data-testid="live-settings-context-section"
        className="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/75 dark:bg-slate-900/45 p-3 space-y-3"
      >
        <span
          className={`block text-xs font-semibold text-slate-700 dark:text-slate-300 ${
            isThai ? 'thai-text' : ''
          }`}
        >
          {ls.contextSectionLabel}
        </span>

        {/* Scene Preset pills */}
        <div className="space-y-1.5">
          <span
            className={`block text-[11px] font-medium text-slate-600 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {copy.scenePresetLabel}
          </span>
          <div
            role="group"
            aria-label={copy.scenePresetLabel}
            className="flex flex-wrap gap-1.5"
          >
            {SCENE_PRESET_OPTIONS.map((preset) => {
              const active = activeScenePreset === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onUpdateSettings({ scenePreset: preset })}
                  data-testid={`live-scene-preset-${preset}`}
                  className={`min-h-[38px] px-3 py-1 rounded-xl text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950 shadow-xs'
                      : 'bg-white dark:bg-slate-900/80 text-slate-700 dark:text-slate-200 border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className={isThai ? 'thai-text' : ''}>
                    {copy.scenePresets[preset]}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Session Terms / Glossary input + count badge */}
        <label className="block space-y-1.5">
          <span className="flex items-center justify-between gap-2">
            <span
              className={`text-[11px] font-medium text-slate-600 dark:text-slate-400 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {copy.sessionGlossaryLabel}
            </span>
            {glossaryTermsCount > 0 && (
              <span
                data-testid="live-session-glossary-count"
                className={`px-1.5 py-px rounded-full text-[10px] font-semibold bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {copy.sessionGlossaryCount(glossaryTermsCount)}
              </span>
            )}
          </span>
          <input
            type="text"
            maxLength={400}
            value={settings.sessionGlossary ?? ''}
            onChange={(e) =>
              onUpdateSettings({
                sessionGlossary: e.target.value.slice(0, 400),
              })
            }
            placeholder={copy.sessionGlossaryPlaceholder}
            aria-label={copy.sessionGlossaryLabel}
            data-testid="live-session-glossary"
            className={`w-full min-h-[42px] px-3 rounded-xl bg-white dark:bg-[#0B1117] border border-slate-200 dark:border-slate-700 text-base sm:text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-violet-500 ${
              isThai ? 'thai-text' : ''
            }`}
          />
        </label>

        {/* Pause Pacing toggle */}
        <div className="space-y-1.5">
          <span
            className={`block text-[11px] font-medium text-slate-600 dark:text-slate-400 ${
              isThai ? 'thai-text' : ''
            }`}
          >
            {copy.pausePacingLabel}
          </span>
          <SegmentedControl<LivePausePacing>
            ariaLabel={copy.pausePacingLabel}
            size="sm"
            variant="borderless"
            layout="grid"
            className="w-full [&>button]:min-h-[42px] [&>button]:sm:min-h-[36px] [&>button]:px-2 [&>button]:text-xs"
            defaultActiveClassName="bg-slate-900 text-white dark:bg-white dark:text-slate-950 shadow-xs"
            value={activePausePacing}
            onChange={(nextPacing) =>
              onUpdateSettings({ pausePacing: nextPacing })
            }
            options={[
              {
                value: 'normal',
                label: (
                  <span className={isThai ? 'thai-text' : ''}>
                    {copy.pausePacingNormal}
                  </span>
                ),
                testId: 'live-pause-pacing-normal',
              },
              {
                value: 'relaxed',
                label: (
                  <span className={isThai ? 'thai-text' : ''}>
                    {copy.pausePacingRelaxed}
                  </span>
                ),
                testId: 'live-pause-pacing-relaxed',
              },
            ]}
          />
        </div>

        {/* Simultaneous Speech toggle (hot-updates mid-session) */}
        <div className="space-y-1.5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <span
                className={`block text-[11px] font-medium text-slate-600 dark:text-slate-400 ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {ls.simultaneousSpeechLabel}
              </span>
              <p
                className={`mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400 ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {ls.simultaneousSpeechHint}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(settings.simultaneousSpeech)}
              aria-label={ls.simultaneousSpeechLabel}
              title={
                simultaneousSpeechDisabledNotice ?? ls.simultaneousSpeechLabel
              }
              disabled={isSimultaneousSpeechDisabled}
              onClick={() =>
                onUpdateSettings({
                  simultaneousSpeech: !settings.simultaneousSpeech,
                })
              }
              data-testid="live-simultaneous-speech-toggle"
              className={`min-h-[38px] px-3 rounded-xl text-xs font-bold border transition-colors whitespace-nowrap shrink-0 ${
                isSimultaneousSpeechDisabled
                  ? 'opacity-50 cursor-not-allowed bg-slate-100 dark:bg-slate-900/60 text-slate-500 dark:text-slate-500 border-slate-200 dark:border-slate-800'
                  : settings.simultaneousSpeech
                  ? 'bg-emerald-600 text-white border-emerald-600 dark:bg-emerald-500 dark:border-emerald-500 shadow-xs cursor-pointer'
                  : 'bg-white/90 dark:bg-slate-900/70 text-slate-700 dark:text-slate-200 border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer'
              }`}
            >
              <span className={isThai ? 'thai-text' : ''}>
                {settings.simultaneousSpeech
                  ? copy.gathering.onLabel
                  : copy.gathering.offLabel}
              </span>
            </button>
          </div>
          {simultaneousSpeechDisabledNotice && (
            <p
              role="status"
              data-testid="live-simultaneous-speech-disabled-notice"
              className={`text-[11px] leading-snug text-amber-800 dark:text-amber-300 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {simultaneousSpeechDisabledNotice}
            </p>
          )}
          {showSimultaneousDirectStreamNote && (
            <p
              role="status"
              data-testid="live-simultaneous-speech-direct-note"
              className={`text-[11px] leading-snug text-emerald-800 dark:text-emerald-300 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {ls.simultaneousDirectStreamNotice}
            </p>
          )}
        </div>
      </section>

      {/* Section 5: Gathering & Auto-match Voices */}
      <section
        data-testid="live-settings-gathering-section"
        className="rounded-2xl border border-violet-200/70 dark:border-violet-800/50 bg-violet-50/45 dark:bg-violet-950/20 p-3 space-y-3"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-semibold text-violet-950 dark:text-violet-200 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              <Users className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{copy.gathering.title}</span>
            </span>
            <p
              className={`mt-0.5 text-[11px] leading-snug text-violet-900/75 dark:text-violet-300/80 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {copy.gathering.modeDesc}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(settings.gatheringMode)}
            onClick={handleToggleGathering}
            data-testid="live-gathering-mode-toggle"
            className={`min-h-[38px] px-3 rounded-xl text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              settings.gatheringMode
                ? 'bg-violet-600 text-white border-violet-600 dark:bg-violet-500 dark:border-violet-500 shadow-xs'
                : 'bg-white/90 dark:bg-slate-900/70 text-slate-700 dark:text-slate-200 border-violet-200/80 dark:border-violet-800/50 hover:bg-violet-100/70 dark:hover:bg-violet-900/40'
            }`}
          >
            <span className={isThai ? 'thai-text' : ''}>
              {settings.gatheringMode
                ? copy.gathering.onLabel
                : copy.gathering.offLabel}
            </span>
          </button>
        </div>

        <div className="flex items-start justify-between gap-3 pt-2.5 border-t border-violet-200/60 dark:border-violet-800/40">
          <div className="min-w-0">
            <span
              className={`block text-xs font-semibold text-violet-950 dark:text-violet-200 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {copy.gathering.autoMatchVoices}
            </span>
            <p
              className={`mt-0.5 text-[11px] leading-snug text-violet-900/75 dark:text-violet-300/80 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {copy.gathering.autoMatchVoicesHint}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.gatheringAutoClone !== false}
            onClick={() =>
              onUpdateSettings({
                gatheringAutoClone: settings.gatheringAutoClone === false,
              })
            }
            data-testid="live-gathering-autoclone-toggle"
            className={`min-h-[38px] px-3 rounded-xl text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              settings.gatheringAutoClone !== false
                ? 'bg-teal-600 text-white border-teal-600 dark:bg-teal-500 dark:border-teal-500 shadow-xs'
                : 'bg-white/90 dark:bg-slate-900/70 text-slate-700 dark:text-slate-200 border-violet-200/80 dark:border-violet-800/50 hover:bg-violet-100/70 dark:hover:bg-violet-900/40'
            }`}
          >
            <span className={isThai ? 'thai-text' : ''}>
              {settings.gatheringAutoClone !== false
                ? copy.gathering.onLabel
                : copy.gathering.offLabel}
            </span>
          </button>
        </div>
      </section>

      {/* Footer: Subtle Opt-In Developer Mode */}
      {onToggleDevMode && (
        <section
          data-testid="live-dev-mode-section"
          className="pt-3 border-t border-slate-100 dark:border-slate-800/80 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-3 px-1">
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              <Terminal className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
              <span>{ls.developerModeLabel}</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={devModeEnabled}
              aria-label={ls.developerModeLabel}
              onClick={onToggleDevMode}
              data-testid="live-dev-mode-toggle"
              className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors cursor-pointer shrink-0 ${
                devModeEnabled
                  ? 'bg-slate-800 border-slate-800 dark:bg-emerald-500 dark:border-emerald-500'
                  : 'bg-slate-200 border-slate-300 dark:bg-slate-800 dark:border-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transform transition-transform ${
                  devModeEnabled ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {devModeEnabled && (
            <div className="rounded-2xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/45 p-2.5 space-y-2">
              {onOpenDevSettings && (
                <button
                  type="button"
                  onClick={() => {
                    onClose?.();
                    onOpenDevSettings();
                  }}
                  data-testid="live-open-dev-settings-btn"
                  className="w-full min-h-[40px] px-3 rounded-xl flex items-center justify-between gap-2 text-xs font-semibold bg-white dark:bg-[#111923] border border-slate-200 dark:border-slate-700/80 text-slate-800 dark:text-slate-100 hover:bg-slate-100/80 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
                >
                  <span
                    className={`truncate ${isThai ? 'thai-text' : ''}`}
                  >
                    {ls.openDeveloperSettings}
                  </span>
                  <span className="inline-flex items-center gap-1.5 shrink-0">
                    {devModifiedCount > 0 && (
                      <span
                        data-testid="live-dev-modified-badge"
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold bg-violet-100 dark:bg-violet-950/70 text-violet-800 dark:text-violet-200 ${
                          isThai ? 'thai-text' : ''
                        }`}
                      >
                        {ls.modifiedCount(devModifiedCount)}
                      </span>
                    )}
                    <ChevronRight
                      className="w-3.5 h-3.5 text-slate-400 shrink-0"
                      aria-hidden="true"
                    />
                  </span>
                </button>
              )}

              {onToggleDevHud && (
                <div className="flex items-center justify-between gap-3 px-1 pt-0.5">
                  <span
                    className={`text-xs font-medium text-slate-700 dark:text-slate-300 ${
                      isThai ? 'thai-text' : ''
                    }`}
                  >
                    {ls.liveDiagnosticsHud}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={devHudEnabled}
                    aria-label={ls.liveDiagnosticsHud}
                    onClick={onToggleDevHud}
                    data-testid="live-dev-hud-toggle"
                    className={`relative inline-flex h-6 w-11 items-center rounded-full border transition-colors cursor-pointer shrink-0 ${
                      devHudEnabled
                        ? 'bg-emerald-600 border-emerald-600 dark:bg-emerald-500 dark:border-emerald-500'
                        : 'bg-slate-200 border-slate-300 dark:bg-slate-800 dark:border-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transform transition-transform ${
                        devHudEnabled ? 'translate-x-5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              )}

              {liveCapabilities?.devConfigEnabled === false && (
                <p
                  data-testid="live-dev-server-disabled-note"
                  className={`px-1 text-[11px] leading-snug text-amber-800 dark:text-amber-300 ${
                    isThai ? 'thai-text' : ''
                  }`}
                >
                  {ls.serverDevConfigDisabledNote}
                </p>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
