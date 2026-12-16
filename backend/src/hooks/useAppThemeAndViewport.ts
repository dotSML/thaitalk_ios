import { useEffect, useRef } from 'react';
import type { UserSettings } from '../types/translator';
import { saveUserSettings } from '../utils/storage';
import {
  isIPadDevice,
  resolveTopEdgeSurfaceColors,
  resolveViewportMetaContent,
} from '../utils/viewportLayout';
import { usePwaViewportHeight } from './usePwaViewportHeight';

export type AppMode = 'face-to-face' | 'walkie';

/**
 * Centralizes global browser chrome & lifecycle effects:
 * - iOS standalone PWA & virtual keyboard viewport height (--khuu-app-height)
 * - iPad vs iPhone viewport-fit meta tag
 * - Dark mode class, colorScheme, solid top-edge theme-color, and settings persistence
 */
export function useAppThemeAndViewport(
  settings: UserSettings,
  appMode: AppMode
): void {
  usePwaViewportHeight();
  const didMountSettingsRef = useRef(false);

  // Keep <meta name="viewport"> free of viewport-fit=cover on iPad while preserving iPhone Dynamic Island cover
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isIPad = isIPadDevice({
      userAgent: window.navigator.userAgent || '',
      platform: window.navigator.platform || '',
      maxTouchPoints: window.navigator.maxTouchPoints || 0,
    });
    const vpMeta =
      document.getElementById('viewport-meta') ||
      document.querySelector('meta[name="viewport"]');
    if (vpMeta) {
      vpMeta.setAttribute('content', resolveViewportMetaContent(isIPad));
    }
  }, []);

  // Sync dark mode class and solid top-edge color for non-split screens
  useEffect(() => {
    const root = document.documentElement;
    const body = document.body;
    const isDark = settings.darkMode;
    root.classList.toggle('dark', isDark);
    root.style.colorScheme = isDark ? 'dark' : 'light';
    root.style.backgroundImage = '';
    body.style.backgroundImage = '';

    if (appMode === 'walkie') {
      const solidSurface = resolveTopEdgeSurfaceColors({
        appMode: 'walkie',
        darkMode: isDark,
      });
      root.style.backgroundColor = solidSurface.primaryHex;
      body.style.backgroundColor = solidSurface.primaryHex;
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      if (themeMeta) {
        themeMeta.setAttribute('content', solidSurface.primaryHex);
      }
    }
  }, [settings.darkMode, appMode]);

  // Persist user settings only when settings actually change (skipping initial mount & mode switches)
  useEffect(() => {
    if (!didMountSettingsRef.current) {
      didMountSettingsRef.current = true;
      return;
    }
    saveUserSettings(settings);
  }, [settings]);
}
