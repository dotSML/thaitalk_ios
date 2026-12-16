export interface ViewportMetricsInput {
  innerWidth: number;
  innerHeight: number;
  visualViewportHeight: number | null;
  screenWidth: number;
  screenHeight: number;
  safeAreaTop: number;
  isIOS: boolean;
  isStandalone: boolean;
}

/**
 * Resolves the exact CSS pixel height for the Khuu app shell on iOS devices.
 *
 * Why this exists:
 * - On iPhone Home-Screen PWAs (`display-mode: standalone` + `black-translucent`
 *   + `viewport-fit=cover`), WebKit sizes `position: fixed; inset: 0`, `100%`,
 *   and `window.innerHeight` short by `safe-area-inset-top` (~59–62px) or by
 *   the legacy Safari bottom-bar height (~80–93px), leaving the bottom button
 *   hovering above where Safari's bottom bar would be.
 * - On iOS Safari / PWA when the virtual keyboard opens, `visualViewport.height`
 *   shrinks cleanly while `innerHeight` stays tall.
 * - On desktop and non-iOS browsers, returns `null` so pure CSS `100dvh` handles
 *   window resizes natively without JS overhead.
 */
export function resolveAppViewportHeight(
  input: ViewportMetricsInput
): number | null {
  if (!input.isIOS) {
    return null;
  }

  const innerW = Number.isFinite(input.innerWidth)
    ? Math.max(0, input.innerWidth)
    : 0;
  const innerH = Number.isFinite(input.innerHeight)
    ? Math.max(0, input.innerHeight)
    : 0;
  if (innerW === 0 || innerH === 0) {
    return null;
  }

  const vvH =
    typeof input.visualViewportHeight === 'number' &&
    Number.isFinite(input.visualViewportHeight) &&
    input.visualViewportHeight > 0
      ? input.visualViewportHeight
      : null;

  // Virtual keyboard open: shrink shell to the visible area above the keyboard
  // (allow down to 120px so landscape iPhone keyboards remain supported)
  if (vvH !== null && vvH > 120 && vvH < innerH - 100) {
    return Math.round(vvH);
  }

  if (input.isStandalone) {
    const safeScreenW = Number.isFinite(input.screenWidth)
      ? Math.max(0, input.screenWidth)
      : 0;
    const safeScreenH = Number.isFinite(input.screenHeight)
      ? Math.max(0, input.screenHeight)
      : 0;
    const safeTop = Number.isFinite(input.safeAreaTop)
      ? Math.max(0, input.safeAreaTop)
      : 0;
    const isLandscape = innerW > innerH;
    const physicalScreenW = isLandscape
      ? Math.max(safeScreenW, safeScreenH)
      : Math.min(safeScreenW, safeScreenH);
    const physicalScreenH = isLandscape
      ? Math.min(safeScreenW, safeScreenH)
      : Math.max(safeScreenW, safeScreenH);

    const isFullWidth =
      physicalScreenW > 0 && Math.abs(innerW - physicalScreenW) <= 4;
    const gap = physicalScreenH - innerH;
    const isIPhoneSized =
      Math.min(safeScreenW, safeScreenH) > 0 &&
      Math.min(safeScreenW, safeScreenH) <= 480;

    // WebKit standalone black-translucent negative-offset cutoff (20px–120px gap)
    if (
      isFullWidth &&
      gap > 0 &&
      gap <= 120 &&
      (safeTop > 0 || isIPhoneSized)
    ) {
      return Math.round(physicalScreenH);
    }
  }

  // Normal iOS Safari or properly-sized standalone view: follow live visual/inner height
  return Math.round(vvH !== null ? Math.max(innerH, vvH) : innerH);
}

export interface DevicePlatformInput {
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
}

/**
 * Detects iPadOS browsers & Home-Screen PWAs (both classic "iPad" UA and
 * iPadOS 13–26 desktop-class "Macintosh" / "MacIntel" UA with multi-touch).
 */
export function isIPadDevice(input: DevicePlatformInput): boolean {
  const ua = input.userAgent || '';
  if (/iPhone|iPod/i.test(ua)) {
    return false;
  }
  if (/iPad/i.test(ua)) {
    return true;
  }
  return (
    (input.platform === 'MacIntel' || /Macintosh/i.test(ua)) &&
    input.maxTouchPoints > 1
  );
}

/**
 * Resolves the `<meta name="viewport">` content attribute.
 *
 * Why iPad omits `viewport-fit=cover`:
 * - iPads do not have a Dynamic Island or display notch, yet `viewport-fit=cover`
 *   forces iPadOS 26 WebKit / UIKit into obscured-inset underlap mode where
 *   `UIScrollEdgeEffect` draws a progressive frosted blur across the top of the screen.
 * - iPhones keep `viewport-fit=cover` for edge-to-edge Dynamic Island & Home Indicator layout.
 */
export function resolveViewportMetaContent(isIPad: boolean): string {
  return isIPad
    ? 'width=device-width, initial-scale=1.0'
    : 'width=device-width, initial-scale=1.0, viewport-fit=cover';
}

export interface TopEdgeSurfaceInput {
  appMode: 'face-to-face' | 'walkie';
  firstPaneLang?: 'en' | 'et' | 'th';
  secondPaneLang?: 'en' | 'et' | 'th';
  isSideBySide?: boolean;
  darkMode: boolean;
}

export interface TopEdgeSurfaceColors {
  primaryHex: string;
  secondaryHex: string;
  primaryBgClass: string;
  secondaryBgClass: string;
  isSplit: boolean;
}

function getPaneHex(lang: 'en' | 'et' | 'th', darkMode: boolean): string {
  if (lang === 'th') {
    return darkMode ? '#0D1519' : '#F6FAF9';
  }
  return darkMode ? '#0B1117' : '#F8FAFC';
}

function getPaneBgClass(lang: 'en' | 'et' | 'th'): string {
  return lang === 'th'
    ? 'bg-[#F6FAF9] dark:bg-[#0D1519]'
    : 'bg-[#F8FAFC] dark:bg-[#0B1117]';
}

/**
 * Resolves exact 100%-opaque solid colors and Tailwind background classes at `y = 0`
 * so WebKit `LocalFrameView::fixedContainerEdges` and `<meta name="theme-color">`
 * match the top surface seamlessly without triggering Safari/iPadOS top-edge blur.
 */
export function resolveTopEdgeSurfaceColors(
  input: TopEdgeSurfaceInput
): TopEdgeSurfaceColors {
  if (input.appMode === 'walkie') {
    const hex = input.darkMode ? '#111923' : '#FFFFFF';
    const cls = 'bg-white dark:bg-[#111923]';
    return {
      primaryHex: hex,
      secondaryHex: hex,
      primaryBgClass: cls,
      secondaryBgClass: cls,
      isSplit: false,
    };
  }

  const first = input.firstPaneLang ?? 'th';
  const second = input.secondPaneLang ?? 'en';
  const isSplit = Boolean(input.isSideBySide);

  const primaryHex = getPaneHex(first, input.darkMode);
  const primaryBgClass = getPaneBgClass(first);

  if (!isSplit) {
    return {
      primaryHex,
      secondaryHex: primaryHex,
      primaryBgClass,
      secondaryBgClass: primaryBgClass,
      isSplit: false,
    };
  }

  return {
    primaryHex,
    secondaryHex: getPaneHex(second, input.darkMode),
    primaryBgClass,
    secondaryBgClass: getPaneBgClass(second),
    isSplit: true,
  };
}
