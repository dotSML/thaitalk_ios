import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  removeToast,
  upsertToast,
  type ToastItem,
  type ToastPlacement,
  type ToastTone,
} from '../../utils/toastLogic';
import { AlertBanner } from './AlertBanner';

interface RenderedToastItem extends ToastItem {
  icon?: React.ReactNode;
}

export interface ToastInput {
  id: string;
  message: string;
  tone?: ToastTone;
  placement?: ToastPlacement;
  dismissLabel?: string;
  dismissAriaLabel?: string;
  showIcon?: boolean;
  icon?: React.ReactNode;
  thaiText?: boolean;
  persistent?: boolean;
  onDismiss?: () => void;
}

interface ToastContextValue {
  showToast: (toast: ToastInput) => void;
  dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [toasts, setToasts] = useState<RenderedToastItem[]>([]);

  const showToast = useCallback((input: ToastInput) => {
    const cleanMessage = input.message.trim();
    if (!cleanMessage) return;

    const item: RenderedToastItem = {
      id: input.id,
      message: cleanMessage,
      tone: input.tone ?? 'error',
      placement: input.placement ?? 'top',
      dismissLabel: input.dismissLabel,
      dismissAriaLabel: input.dismissAriaLabel,
      showIcon: input.showIcon,
      icon: input.icon,
      thaiText: input.thaiText,
      persistent: input.persistent,
      onDismiss: input.onDismiss,
    };

    let evictedCallbacks: Array<() => void> = [];
    setToasts((prev) => {
      const next = upsertToast(prev, item) as RenderedToastItem[];
      const nextIds = new Set(next.map((t) => t.id));
      evictedCallbacks = prev
        .filter((t) => !nextIds.has(t.id) && typeof t.onDismiss === 'function')
        .map((t) => t.onDismiss!);
      return next;
    });
    if (evictedCallbacks.length > 0) {
      queueMicrotask(() => {
        for (const cb of evictedCallbacks) {
          cb();
        }
      });
    }
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => removeToast(prev, id));
  }, []);

  const value = useMemo(
    () => ({ showToast, dismissToast }),
    [showToast, dismissToast]
  );

  const topToasts = toasts.filter((t) => t.placement === 'top');
  const bottomToasts = toasts.filter((t) => t.placement === 'bottom');

  return (
    <ToastContext.Provider value={value}>
      {children}

      {/* Global Top Toast Viewport (kept mounted so assistive tech registers the live region) */}
      <div
        data-testid="global-toast-viewport-top"
        aria-live="polite"
        aria-atomic="false"
        className={`fixed top-[calc(env(safe-area-inset-top,0px)+4.25rem)] left-1/2 -translate-x-1/2 z-[70] w-[calc(100%-2rem)] max-w-md flex flex-col gap-2 pointer-events-none ${
          topToasts.length === 0 ? 'empty:hidden' : ''
        }`}
      >
        {topToasts.map((toast) => (
          <AlertBanner
            key={toast.id}
            tone={toast.tone}
            message={toast.message}
            showIcon={toast.showIcon}
            icon={toast.icon}
            dismissLabel={toast.dismissLabel}
            dismissAriaLabel={toast.dismissAriaLabel}
            thaiText={toast.thaiText}
            testId={`toast-${toast.id}`}
            className="pointer-events-auto"
            onDismiss={
              toast.persistent
                ? undefined
                : () => {
                    dismissToast(toast.id);
                    toast.onDismiss?.();
                  }
            }
          />
        ))}
      </div>

      {/* Global Bottom Status Viewport (e.g. Offline indicator) */}
      <div
        data-testid="global-toast-viewport-bottom"
        aria-live="polite"
        aria-atomic="false"
        className={`fixed bottom-[max(1rem,calc(env(safe-area-inset-bottom,0px)+0.5rem))] left-4 right-4 md:right-auto md:w-full md:max-w-lg z-[70] flex flex-col gap-2 pointer-events-none ${
          bottomToasts.length === 0 ? 'empty:hidden' : ''
        }`}
      >
        {bottomToasts.map((toast) => (
          <AlertBanner
            key={toast.id}
            compact
            tone={toast.tone}
            role={toast.tone === 'error' ? 'alert' : 'status'}
            ariaLive={toast.tone === 'error' ? 'assertive' : 'polite'}
            message={toast.message}
            showIcon={toast.showIcon}
            icon={toast.icon}
            dismissLabel={toast.dismissLabel}
            dismissAriaLabel={toast.dismissAriaLabel}
            thaiText={toast.thaiText}
            testId={`toast-${toast.id}`}
            className="pointer-events-auto"
            onDismiss={
              toast.persistent
                ? undefined
                : () => {
                    dismissToast(toast.id);
                    toast.onDismiss?.();
                  }
            }
          />
        ))}
      </div>
    </ToastContext.Provider>
  );
};

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return ctx;
}

export interface SyncedToastOptions {
  id: string;
  message: string | null | undefined;
  tone?: ToastTone;
  placement?: ToastPlacement;
  dismissLabel?: string;
  dismissAriaLabel?: string;
  showIcon?: boolean;
  icon?: React.ReactNode;
  thaiText?: boolean;
  persistent?: boolean;
  onDismiss?: () => void;
}

/**
 * Declaratively syncs a reactive error/status string into the single global ToastProvider
 * and automatically clears it when the message clears or the calling component unmounts.
 */
export function useSyncedToast({
  id,
  message,
  tone = 'error',
  placement = 'top',
  dismissLabel,
  dismissAriaLabel,
  showIcon,
  icon,
  thaiText,
  persistent,
  onDismiss,
}: SyncedToastOptions): void {
  const { showToast, dismissToast } = useToast();
  const onDismissRef = useRef(onDismiss);
  const iconRef = useRef(icon);
  const dismissedMessageRef = useRef<string | null>(null);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    iconRef.current = icon;
  }, [icon]);

  useEffect(() => {
    const clean = typeof message === 'string' ? message.trim() : '';
    if (!clean) {
      dismissedMessageRef.current = null;
      dismissToast(id);
      return;
    }

    if (dismissedMessageRef.current === clean) {
      return;
    }

    showToast({
      id,
      message: clean,
      tone,
      placement,
      dismissLabel,
      dismissAriaLabel,
      showIcon,
      icon: iconRef.current,
      thaiText,
      persistent,
      onDismiss: () => {
        dismissedMessageRef.current = clean;
        onDismissRef.current?.();
      },
    });
  }, [
    id,
    message,
    tone,
    placement,
    dismissLabel,
    dismissAriaLabel,
    showIcon,
    thaiText,
    persistent,
    showToast,
    dismissToast,
  ]);

  useEffect(() => {
    return () => {
      dismissToast(id);
    };
  }, [id, dismissToast]);
}
