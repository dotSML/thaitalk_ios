import React from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { ModalOverlay } from '../ui';
import { getPaneCopy } from './paneCopy';
import {
  LiveSettingsPanel,
  type LiveSettingsPanelProps,
} from './LiveSettingsPanel';

export interface LiveSettingsModalProps
  extends Omit<LiveSettingsPanelProps, 'onClose'> {
  open: boolean;
  onClose: () => void;
}

export const LiveSettingsModal: React.FC<LiveSettingsModalProps> = ({
  open,
  onClose,
  uiLang,
  settings,
  ...panelProps
}) => {
  const isThai = uiLang === 'th';
  const copy = getPaneCopy(uiLang, settings.partnerLanguage);
  const ls = copy.liveSettings;

  return (
    <ModalOverlay
      open={open}
      onClose={onClose}
      variant="sheet"
      portal
      ariaLabel={ls.title}
      testId="live-settings-modal"
      panelTestId="live-settings-modal-panel"
    >
      <div lang={uiLang} className="relative">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-100 dark:border-slate-800 bg-white/95 dark:bg-[#111923]/95 backdrop-blur-xs">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              aria-hidden="true"
              className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-violet-100 dark:bg-violet-950/60 text-violet-700 dark:text-violet-300 shrink-0"
            >
              <SlidersHorizontal className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h2
                className={`text-base font-bold text-slate-900 dark:text-white truncate ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {ls.title}
              </h2>
              <p
                className={`text-xs text-slate-500 dark:text-slate-400 truncate ${
                  isThai ? 'thai-text' : ''
                }`}
              >
                {ls.subtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            data-testid="live-settings-close-btn"
            className="min-h-[40px] px-4 rounded-xl text-sm font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-white dark:text-slate-950 dark:hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <span className={isThai ? 'thai-text' : ''}>{copy.done}</span>
          </button>
        </div>

        <div className="px-4 pt-3.5 pb-[max(1.25rem,env(safe-area-inset-bottom,0px))]">
          <LiveSettingsPanel
            uiLang={uiLang}
            settings={settings}
            onClose={onClose}
            {...panelProps}
          />
        </div>
      </div>
    </ModalOverlay>
  );
};
