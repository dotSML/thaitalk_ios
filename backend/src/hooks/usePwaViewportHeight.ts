import { useEffect } from 'react';
import {
  isIPadDevice,
  resolveAppViewportHeight,
} from '../utils/viewportLayout';

/**
 * Keeps `--khuu-app-height` anchored to the true visible viewport across
 * iPhone standalone PWAs, iPad Split View, and iOS Safari virtual keyboard
 * transitions regardless of which app mode (Face-to-Face, Walkie-Talkie,
 * or Live Companion) is currently active.
 */
export function usePwaViewportHeight(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;

    let focusOutTimer: number | null = null;

    const syncViewportHeight = () => {
      const root = document.documentElement;
      const ua = window.navigator.userAgent || '';
      const isIOS =
        /iPhone|iPod/i.test(ua) ||
        isIPadDevice({
          userAgent: ua,
          platform: window.navigator.platform || '',
          maxTouchPoints: window.navigator.maxTouchPoints || 0,
        });
      const isStandalone =
        Boolean(window.matchMedia?.('(display-mode: standalone)').matches) ||
        (window.navigator as Navigator & { standalone?: boolean }).standalone ===
          true;
      const safeTopRaw = getComputedStyle(root).getPropertyValue(
        '--khuu-safe-top'
      );
      const safeAreaTop = Number.parseFloat(safeTopRaw) || 0;

      const resolved = resolveAppViewportHeight({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        visualViewportHeight: window.visualViewport?.height ?? null,
        screenWidth: window.screen.width,
        screenHeight: window.screen.height,
        safeAreaTop,
        isIOS,
        isStandalone,
      });

      if (resolved !== null) {
        root.style.setProperty('--khuu-app-height', `${resolved}px`);
      } else {
        root.style.removeProperty('--khuu-app-height');
      }

      if (isIOS && (window.scrollY !== 0 || window.scrollX !== 0)) {
        window.scrollTo(0, 0);
      }
    };

    syncViewportHeight();
    const rafId = window.requestAnimationFrame(syncViewportHeight);
    const settleTimer = window.setTimeout(syncViewportHeight, 180);

    const onFocusOut = () => {
      if (focusOutTimer !== null) {
        window.clearTimeout(focusOutTimer);
      }
      focusOutTimer = window.setTimeout(() => {
        focusOutTimer = null;
        syncViewportHeight();
      }, 60);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncViewportHeight();
      }
    };

    window.addEventListener('resize', syncViewportHeight);
    window.addEventListener('orientationchange', syncViewportHeight);
    window.addEventListener('pageshow', syncViewportHeight);
    window.addEventListener('focusout', onFocusOut);
    window.visualViewport?.addEventListener('resize', syncViewportHeight);
    window.visualViewport?.addEventListener('scroll', syncViewportHeight);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      if (focusOutTimer !== null) {
        window.clearTimeout(focusOutTimer);
      }
      window.removeEventListener('resize', syncViewportHeight);
      window.removeEventListener('orientationchange', syncViewportHeight);
      window.removeEventListener('pageshow', syncViewportHeight);
      window.removeEventListener('focusout', onFocusOut);
      window.visualViewport?.removeEventListener('resize', syncViewportHeight);
      window.visualViewport?.removeEventListener('scroll', syncViewportHeight);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
}
