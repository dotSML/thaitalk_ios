import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isIPadDevice,
  resolveAppViewportHeight,
  resolveTopEdgeSurfaceColors,
  resolveViewportMetaContent,
} from './viewportLayout.ts';

test('iPhone standalone PWA with black-translucent cutoff expands to physical screen height', () => {
  // iPhone 15 Pro (393x852) where WebKit reports innerHeight = 793 (59px Dynamic Island cutoff)
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 393,
      innerHeight: 793,
      visualViewportHeight: 793,
      screenWidth: 393,
      screenHeight: 852,
      safeAreaTop: 59,
      isIOS: true,
      isStandalone: true,
    }),
    852
  );

  // iPhone 16 Pro (402x874) where WebKit reports innerHeight = 791 (83px Safari-bar-sized cutoff)
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 402,
      innerHeight: 791,
      visualViewportHeight: 791,
      screenWidth: 402,
      screenHeight: 874,
      safeAreaTop: 62,
      isIOS: true,
      isStandalone: true,
    }),
    874
  );
});

test('iOS virtual keyboard open shrinks height to visualViewportHeight', () => {
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 393,
      innerHeight: 793,
      visualViewportHeight: 460,
      screenWidth: 393,
      screenHeight: 852,
      safeAreaTop: 59,
      isIOS: true,
      isStandalone: true,
    }),
    460
  );
});

test('iPad Split View standalone window does not expand to full physical screen height', () => {
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 500,
      innerHeight: 760,
      visualViewportHeight: 760,
      screenWidth: 1024,
      screenHeight: 1366,
      safeAreaTop: 24,
      isIOS: true,
      isStandalone: true,
    }),
    760
  );
});

test('iOS Safari non-standalone respects live innerHeight and desktop returns null', () => {
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 393,
      innerHeight: 710,
      visualViewportHeight: 710,
      screenWidth: 393,
      screenHeight: 852,
      safeAreaTop: 59,
      isIOS: true,
      isStandalone: false,
    }),
    710
  );

  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 1440,
      innerHeight: 900,
      visualViewportHeight: 900,
      screenWidth: 1440,
      screenHeight: 900,
      safeAreaTop: 0,
      isIOS: false,
      isStandalone: false,
    }),
    null
  );

  // Landscape iPhone keyboard (vvH ~160px) shrinks cleanly instead of ignoring keyboard
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: 852,
      innerHeight: 393,
      visualViewportHeight: 160,
      screenWidth: 393,
      screenHeight: 852,
      safeAreaTop: 0,
      isIOS: true,
      isStandalone: true,
    }),
    160
  );

  // NaN dimensions return null safely
  assert.equal(
    resolveAppViewportHeight({
      innerWidth: Number.NaN,
      innerHeight: 852,
      visualViewportHeight: null,
      screenWidth: 393,
      screenHeight: 852,
      safeAreaTop: 0,
      isIOS: true,
      isStandalone: true,
    }),
    null
  );
});

test('isIPadDevice distinguishes iPadOS desktop-class UA and classic iPad UA from iPhone and Mac', () => {
  // iPadOS 26 desktop-class Safari / Home-Screen PWA
  assert.equal(
    isIPadDevice({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    }),
    true
  );

  // Classic / mobile-site iPad UA
  assert.equal(
    isIPadDevice({
      userAgent:
        'Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      platform: 'iPad',
      maxTouchPoints: 5,
    }),
    true
  );

  // iPhone keeps viewport-fit=cover
  assert.equal(
    isIPadDevice({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
      maxTouchPoints: 5,
    }),
    false
  );

  // macOS desktop Safari (0 touch points)
  assert.equal(
    isIPadDevice({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    }),
    false
  );

  assert.equal(
    resolveViewportMetaContent(true),
    'width=device-width, initial-scale=1.0'
  );
  assert.equal(
    resolveViewportMetaContent(false),
    'width=device-width, initial-scale=1.0, viewport-fit=cover'
  );
});

test('resolveTopEdgeSurfaceColors returns exact opaque top colors across modes and layouts', () => {
  // Across-the-table default (Thai top pane)
  const acrossLight = resolveTopEdgeSurfaceColors({
    appMode: 'face-to-face',
    firstPaneLang: 'th',
    secondPaneLang: 'en',
    isSideBySide: false,
    darkMode: false,
  });
  assert.equal(acrossLight.primaryHex, '#F6FAF9');
  assert.equal(acrossLight.isSplit, false);

  // Side-by-side dark mode on iPad
  const sideDark = resolveTopEdgeSurfaceColors({
    appMode: 'face-to-face',
    firstPaneLang: 'th',
    secondPaneLang: 'et',
    isSideBySide: true,
    darkMode: true,
  });
  assert.equal(sideDark.primaryHex, '#0D1519');
  assert.equal(sideDark.secondaryHex, '#0B1117');
  assert.equal(sideDark.isSplit, true);

  // Walkie / 2-Phone header
  const walkieLight = resolveTopEdgeSurfaceColors({
    appMode: 'walkie',
    darkMode: false,
  });
  assert.equal(walkieLight.primaryHex, '#FFFFFF');
  assert.equal(walkieLight.isSplit, false);
});
