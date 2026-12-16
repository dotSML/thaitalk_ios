import React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, X } from 'lucide-react';
import type { ToastTone } from '../../utils/toastLogic';

export type AlertTone = ToastTone;

export interface AlertBannerProps {
  message: React.ReactNode;
  tone?: AlertTone;
  compact?: boolean;
  role?: 'alert' | 'status';
  ariaLive?: 'polite' | 'assertive';
  showIcon?: boolean;
  icon?: React.ReactNode;
  dismissLabel?: string;
  dismissAriaLabel?: string;
  onDismiss?: () => void;
  thaiText?: boolean;
  testId?: string;
  className?: string;
}

const TONE_CLASSES: Record<AlertTone, string> = {
  error: 'bg-rose-600 text-white',
  success: 'bg-emerald-700 text-white',
  warning: 'bg-amber-700 text-white',
};

function renderDefaultIcon(tone: AlertTone): React.ReactNode {
  if (tone === 'success') {
    return <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />;
  }
  if (tone === 'warning') {
    return <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />;
  }
  return <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />;
}

/**
 * Single global toast/alert surface rendered by ToastProvider.
 * Expands vertically to show full multi-line messages and scrolls safely if unusually tall.
 */
export const AlertBanner: React.FC<AlertBannerProps> = ({
  message,
  tone = 'error',
  compact = false,
  role,
  ariaLive,
  showIcon = true,
  icon,
  dismissLabel,
  dismissAriaLabel = 'Dismiss alert',
  onDismiss,
  thaiText = false,
  testId,
  className = '',
}) => {
  const effectiveRole = role ?? (tone === 'error' ? 'alert' : 'status');

  return (
    <div
      role={effectiveRole}
      aria-live={ariaLive}
      data-testid={testId}
      className={`w-full max-h-[45vh] overflow-y-auto flex items-start justify-between gap-3 ${
        compact
          ? 'rounded-xl px-4 py-2.5 text-xs shadow-lg'
          : 'rounded-2xl px-4 py-3 text-xs sm:text-sm shadow-xl'
      } font-medium ${TONE_CLASSES[tone]} ${className}`.trim()}
    >
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        {showIcon && (icon ?? renderDefaultIcon(tone))}
        <div
          className={`min-w-0 flex-1 whitespace-normal break-words ${
            thaiText ? 'thai-text' : 'leading-snug'
          }`}
        >
          {message}
        </div>
      </div>

      {onDismiss &&
        (dismissLabel ? (
          <button
            type="button"
            onClick={onDismiss}
            className={`min-h-[36px] -my-1.5 px-2 text-xs font-semibold underline underline-offset-2 shrink-0 self-start cursor-pointer ${
              thaiText ? 'thai-text' : ''
            }`}
          >
            {dismissLabel}
          </button>
        ) : (
          <button
            type="button"
            onClick={onDismiss}
            aria-label={dismissAriaLabel}
            className="shrink-0 inline-flex items-center justify-center min-h-[36px] min-w-[36px] -my-1.5 -mr-1.5 rounded-lg text-white/90 hover:bg-white/20 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        ))}
    </div>
  );
};
