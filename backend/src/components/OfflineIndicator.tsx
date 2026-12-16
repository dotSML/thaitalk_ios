import React from 'react';
import { WifiOff } from 'lucide-react';
import type { LanguageCode } from '../types/translator';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getWalkieCopy } from '../utils/walkieLocalization';
import { useSyncedToast } from './ui';

const OFFLINE_ICON = (
  <WifiOff className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
);

interface OfflineIndicatorProps {
  uiLocale?: LanguageCode;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({
  uiLocale = 'en',
}) => {
  const isOnline = useOnlineStatus();
  const copy = getWalkieCopy(uiLocale);

  useSyncedToast({
    id: 'offline-status',
    message: isOnline ? null : `${copy.offlineTitle} — ${copy.offlineBody}`,
    tone: 'warning',
    icon: OFFLINE_ICON,
    placement: 'bottom',
    persistent: true,
    thaiText: uiLocale === 'th',
  });

  return null;
};
