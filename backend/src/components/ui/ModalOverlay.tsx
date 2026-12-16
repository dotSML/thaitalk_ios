import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

export type ModalVariant = 'dialog' | 'sheet' | 'drawer-right';

export interface ModalOverlayProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  variant?: ModalVariant;
  portal?: boolean;
  testId?: string;
  panelTestId?: string;
  panelClassName?: string;
  children: React.ReactNode;
}

const BACKDROP_CLASSES: Record<ModalVariant, string> = {
  dialog:
    'fixed top-0 left-0 right-0 h-[var(--khuu-app-height,100dvh)] z-[60] flex items-center justify-center p-4 bg-slate-950/45',
  sheet:
    'fixed top-0 left-0 right-0 h-[var(--khuu-app-height,100dvh)] z-[60] flex items-end sm:items-center justify-center bg-slate-950/60 p-0 sm:p-4',
  'drawer-right':
    'fixed top-0 left-0 right-0 h-[var(--khuu-app-height,100dvh)] z-[60] flex justify-end bg-slate-950/50 backdrop-blur-xs',
};

const DEFAULT_PANEL_CLASSES: Record<ModalVariant, string> = {
  dialog:
    'w-full max-w-md rounded-3xl bg-white dark:bg-[#111923] border border-slate-200 dark:border-slate-800 shadow-2xl max-h-[calc(var(--khuu-app-height,100dvh)-2rem)] overflow-y-auto outline-none',
  sheet:
    'w-full max-w-md max-h-[calc(var(--khuu-app-height,100dvh)*0.9)] overflow-y-auto rounded-t-3xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111923] shadow-2xl outline-none',
  'drawer-right':
    'w-full max-w-md h-full max-h-full bg-white dark:bg-[#111923] border-l border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden shadow-2xl outline-none',
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Shared modal/sheet/drawer shell with backdrop dismiss, Escape-key close,
 * focus trapping/restoration, and ARIA dialog semantics.
 */
export const ModalOverlay: React.FC<ModalOverlayProps> = ({
  open,
  onClose,
  ariaLabel,
  variant = 'dialog',
  portal = true,
  testId,
  panelTestId,
  panelClassName = '',
  children,
}) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const panel = panelRef.current;
    if (panel) {
      const focusables = panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const firstTarget = focusables[0] ?? panel;
      firstTarget.focus({ preventScroll: true });
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusables.length === 0) {
          event.preventDefault();
          panelRef.current.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !panelRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !panelRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const content = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      data-testid={testId}
      onPointerDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pointerDownOnBackdropRef.current && e.target === e.currentTarget) {
          onClose();
        }
        pointerDownOnBackdropRef.current = false;
      }}
      className={BACKDROP_CLASSES[variant]}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        data-testid={panelTestId}
        onClick={(e) => e.stopPropagation()}
        className={`${DEFAULT_PANEL_CLASSES[variant]} ${panelClassName}`.trim()}
      >
        {children}
      </div>
    </div>
  );

  if (portal && typeof document !== 'undefined') {
    return createPortal(content, document.body);
  }

  return content;
};
