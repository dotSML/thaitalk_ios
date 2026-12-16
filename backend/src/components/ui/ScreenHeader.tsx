import React from 'react';
import { ArrowLeft } from 'lucide-react';

export interface ScreenHeaderProps {
  onBack: () => void;
  backAriaLabel: string;
  backLabel?: string;
  backTestId?: string;
  backThaiText?: boolean;
  titleSlot?: React.ReactNode;
  centerSlot?: React.ReactNode;
  rightSlot?: React.ReactNode;
  maxWidthClass?: string;
  className?: string;
}

/**
 * Shared opaque safe-area header for full-screen modes (Walkie Pairing, Walkie Room, Live Companion).
 * Guarantees solid top background and Dynamic Island clearance with consistent back navigation.
 */
export const ScreenHeader: React.FC<ScreenHeaderProps> = ({
  onBack,
  backAriaLabel,
  backLabel,
  backTestId,
  backThaiText = false,
  titleSlot,
  centerSlot,
  rightSlot,
  maxWidthClass = 'max-w-3xl',
  className = '',
}) => {
  return (
    <header
      className={`shrink-0 z-20 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111923] pt-[max(0.75rem,calc(env(safe-area-inset-top,0px)+0.5rem))] pb-2.5 pl-[max(0.875rem,env(safe-area-inset-left,0px))] pr-[max(0.875rem,env(safe-area-inset-right,0px))] sm:pl-[max(1.25rem,env(safe-area-inset-left,0px))] sm:pr-[max(1.25rem,env(safe-area-inset-right,0px))] ${className}`.trim()}
    >
      <div
        className={`mx-auto w-full ${maxWidthClass} flex items-center justify-between gap-2 sm:gap-3`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            aria-label={backLabel ? undefined : backAriaLabel}
            title={backLabel ? backAriaLabel : undefined}
            data-testid={backTestId}
            className={`inline-flex items-center justify-center shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer ${
              backLabel
                ? 'gap-1.5 min-h-[42px] px-3.5 text-xs font-semibold'
                : 'min-h-[40px] min-w-[40px] h-10 w-10'
            }`}
          >
            <ArrowLeft className="w-4 h-4 shrink-0" aria-hidden="true" />
            {backLabel && (
              <span className={backThaiText ? 'thai-text' : ''}>{backLabel}</span>
            )}
          </button>
          {titleSlot}
        </div>

        {centerSlot}

        {rightSlot && (
          <div className="flex items-center gap-1.5 shrink-0">{rightSlot}</div>
        )}
      </div>
    </header>
  );
};
