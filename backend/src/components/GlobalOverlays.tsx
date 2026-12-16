import React from 'react';
import type { LanguageCode } from '../types/translator';
import type { ReleaseInfo } from '../utils/appVersion';
import type { WalkieCopy } from '../utils/walkieLocalization';
import { OfflineIndicator } from './OfflineIndicator';
import { UpdatePromptBanner } from './UpdatePromptBanner';

interface IncomingWalkieAlert {
  senderName: string;
  translatedText: string;
  roomCode?: string;
}

interface GlobalOverlaysProps {
  showIncomingWalkieBanner: boolean;
  incomingAlert: IncomingWalkieAlert | null;
  walkieCopy: Pick<WalkieCopy, 'notifIncomingOpen' | 'closeBtn'>;
  onOpenIncomingWalkie: (roomCode?: string) => void;
  onDismissIncomingWalkie: () => void;
  updateVisible: boolean;
  currentRelease: ReleaseInfo;
  latestRelease: ReleaseInfo | null;
  isApplyingUpdate: boolean;
  onUpdateNow: () => void;
  onDismissUpdate: () => void;
  uiLocale: LanguageCode;
}

/**
 * Single global overlay host for app-wide banners & connectivity observers
 * (incoming 2-Phone alerts, PWA release updates, offline status sync).
 */
export const GlobalOverlays: React.FC<GlobalOverlaysProps> = ({
  showIncomingWalkieBanner,
  incomingAlert,
  walkieCopy,
  onOpenIncomingWalkie,
  onDismissIncomingWalkie,
  updateVisible,
  currentRelease,
  latestRelease,
  isApplyingUpdate,
  onUpdateNow,
  onDismissUpdate,
  uiLocale,
}) => {
  const isThaiUi = uiLocale === 'th';
  const hasThaiAlertText = Boolean(
    incomingAlert?.translatedText && /[\u0E00-\u0E7F]/.test(incomingAlert.translatedText)
  );

  return (
    <>
      {showIncomingWalkieBanner && incomingAlert && (
        <div
          role="status"
          aria-live="polite"
          data-testid="walkie-incoming-banner"
          className="fixed top-[max(0.75rem,calc(env(safe-area-inset-top,0px)+0.5rem))] left-1/2 -translate-x-1/2 z-40 w-[calc(100%-1.5rem)] max-w-md rounded-2xl border border-blue-200 dark:border-blue-800 bg-white dark:bg-[#111923] px-3.5 py-2.5 shadow-xl flex items-center gap-2.5"
        >
          <button
            type="button"
            onClick={() => onOpenIncomingWalkie(incomingAlert.roomCode)}
            className="flex-1 min-w-0 text-left cursor-pointer"
          >
            <p
              className={`text-xs font-bold text-blue-700 dark:text-blue-300 truncate ${
                isThaiUi ? 'thai-text' : ''
              }`}
            >
              {incomingAlert.senderName} · {walkieCopy.notifIncomingOpen}
            </p>
            <p
              className={`text-sm font-medium text-slate-900 dark:text-white line-clamp-2 break-words ${
                hasThaiAlertText || isThaiUi ? 'thai-text' : ''
              }`}
            >
              {incomingAlert.translatedText}
            </p>
          </button>
          <button
            type="button"
            onClick={onDismissIncomingWalkie}
            aria-label={walkieCopy.closeBtn}
            className={`shrink-0 inline-flex items-center justify-center min-h-[36px] min-w-[36px] rounded-lg px-2.5 py-1 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer ${
              isThaiUi ? 'thai-text' : ''
            }`}
          >
            {walkieCopy.closeBtn}
          </button>
        </div>
      )}

      <UpdatePromptBanner
        visible={updateVisible}
        currentRelease={currentRelease}
        latestRelease={latestRelease}
        isApplying={isApplyingUpdate}
        uiLocale={uiLocale}
        onUpdateNow={onUpdateNow}
        onDismiss={onDismissUpdate}
      />

      <OfflineIndicator uiLocale={uiLocale} />
    </>
  );
};
