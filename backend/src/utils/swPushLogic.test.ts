import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isWebKitPushEngine,
  normalizePushPayload,
  resolveSafeSameOriginPath,
  shouldDisplayPushNotification,
} from './swPushLogic.ts';

test('resolveSafeSameOriginPath permits relative same-origin paths and blocks open redirects', () => {
  const origin = 'https://khuu.example.com';
  const fallback = '/?mode=walkie';

  assert.equal(
    resolveSafeSameOriginPath('/?mode=walkie&room=KH7M4P', fallback, origin),
    '/?mode=walkie&room=KH7M4P'
  );
  assert.equal(
    resolveSafeSameOriginPath('https://evil.example.com/phish', fallback, origin),
    fallback
  );
  assert.equal(
    resolveSafeSameOriginPath('//evil.example.com/phish', fallback, origin),
    fallback
  );
  assert.equal(
    resolveSafeSameOriginPath('/\\evil.example.com/phish', fallback, origin),
    fallback
  );
  assert.equal(resolveSafeSameOriginPath(null, fallback, origin), fallback);
  assert.equal(resolveSafeSameOriginPath('   ', fallback, origin), fallback);
});

test('isWebKitPushEngine detects iOS, iPadOS 13+, and macOS Safari without flagging Chromium or Firefox', () => {
  assert.equal(
    isWebKitPushEngine(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
    ),
    true
  );
  // iPadOS 13+ desktop-class Macintosh UA
  assert.equal(
    isWebKitPushEngine(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'
    ),
    true
  );
  // Desktop Chrome includes AppleWebKit + Chrome
  assert.equal(
    isWebKitPushEngine(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    ),
    false
  );
  // Desktop Firefox
  assert.equal(
    isWebKitPushEngine(
      'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0'
    ),
    false
  );
});

test('normalizePushPayload safely handles null, arrays, strings, and cross-origin URLs', () => {
  const origin = 'https://khuu.example.com';

  const fromNull = normalizePushPayload(null, origin);
  assert.equal(fromNull.title, 'Khuu');
  assert.equal(fromNull.body, 'New translated message');
  assert.equal(fromNull.targetUrl, '/?mode=walkie');

  const fromArray = normalizePushPayload(['unexpected'], origin);
  assert.equal(fromArray.title, 'Khuu');

  const fromString = normalizePushPayload('Plain text push', origin);
  assert.equal(fromString.body, 'Plain text push');

  const fromMalicious = normalizePushPayload(
    {
      title: 'Ploy',
      body: 'หิวหรือยัง',
      roomCode: 'KH7M4P',
      url: '//evil.com/steal',
      lang: 'th',
    },
    origin
  );
  assert.equal(fromMalicious.title, 'Ploy');
  assert.equal(fromMalicious.targetUrl, '/?mode=walkie&room=KH7M4P');
  assert.equal(fromMalicious.tag, 'khuu-KH7M4P');
});

test('shouldDisplayPushNotification always displays on WebKit and when forced, suppressing only focused non-WebKit', () => {
  const chromeUa =
    'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
  const safariUa =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';

  assert.equal(
    shouldDisplayPushNotification({
      forceShow: false,
      userAgent: chromeUa,
      hasFocusedForegroundWindow: true,
    }),
    false
  );
  assert.equal(
    shouldDisplayPushNotification({
      forceShow: true,
      userAgent: chromeUa,
      hasFocusedForegroundWindow: true,
    }),
    true
  );
  assert.equal(
    shouldDisplayPushNotification({
      forceShow: false,
      userAgent: safariUa,
      hasFocusedForegroundWindow: true,
    }),
    true
  );
});
