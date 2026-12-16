import React from 'react';
import { RefreshCw, X } from 'lucide-react';
import type { LanguageCode } from '../types/translator';
import {
  compareSemver,
  formatVersionLabel,
  type ReleaseInfo,
} from '../utils/appVersion';
import { getWalkieCopy } from '../utils/walkieLocalization';

interface UpdatePromptBannerProps {
  visible: boolean;
  currentRelease: ReleaseInfo;
  latestRelease: ReleaseInfo | null;
  isApplying: boolean;
  uiLocale?: LanguageCode;
  onUpdateNow: () => void;
  onDismiss: () => void;
}

export const UpdatePromptBanner: React.FC<UpdatePromptBannerProps> = ({
  visible,
  currentRelease,
  latestRelease,
  isApplying,
  uiLocale = 'en',
  onUpdateNow,
  onDismiss,
}) => {
  if (!visible) return null;

  const copy = getWalkieCopy(uiLocale);
  const isThai = uiLocale === 'th';

  const hasDifferentVersion =
    Boolean(latestRelease?.version) &&
    compareSemver(latestRelease!.version, currentRelease.version) !== 0;

  const versionLabel = hasDifferentVersion && latestRelease
    ? formatVersionLabel(latestRelease.version)
    : '';
  const headline = copy.updateTitle(versionLabel).replace(/\s*·\s*$/, '');

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="app-update-prompt"
      className="fixed bottom-[max(1rem,calc(env(safe-area-inset-bottom,0px)+0.5rem))] md:bottom-6 left-3.5 right-3.5 md:left-auto md:right-6 md:w-96 z-40 rounded-2xl bg-slate-900 dark:bg-[#182330] text-white border border-slate-700/80 dark:border-slate-700 shadow-2xl p-4"
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-teal-500/20 text-teal-300">
          <RefreshCw
            className={`w-4 h-4 ${isApplying ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-start justify-between gap-2">
            <h2
              className={`text-sm font-semibold text-white ${
                isThai ? 'thai-text' : 'tracking-tight'
              }`}
            >
              {headline}
            </h2>
            <button
              type="button"
              onClick={onDismiss}
              disabled={isApplying}
              aria-label={copy.closeBtn}
              className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] -mr-2 -mt-2 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-40"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <p
            className={`mt-0.5 text-xs text-slate-300 ${
              isThai ? 'thai-text' : 'leading-relaxed'
            }`}
          >
            {copy.updateBody}
          </p>

          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={onUpdateNow}
              disabled={isApplying}
              className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-xl text-xs font-semibold bg-teal-500 hover:bg-teal-400 text-slate-950 transition-colors cursor-pointer disabled:opacity-60 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isApplying ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{isApplying ? copy.updating : copy.updateNow}</span>
            </button>

            <button
              type="button"
              onClick={onDismiss}
              disabled={isApplying}
              className={`px-3 py-2 min-h-[38px] rounded-xl text-xs font-medium text-slate-300 hover:text-white hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-40 ${
                isThai ? 'thai-text' : ''
              }`}
            >
              {copy.later}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
