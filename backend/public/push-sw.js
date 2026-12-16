/* Zero-cache Web Push Service Worker for dev/preview mode */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function resolveSafeSameOriginPath(rawUrl, fallback) {
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return fallback;
  }
  try {
    const parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin !== self.location.origin) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

function isWebKitPushEngine(userAgent) {
  return (
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (/AppleWebKit/i.test(userAgent) &&
      !/Chrome|CriOS|Chromium|Edg|EdgiOS|OPR|FxiOS|Firefox/i.test(userAgent))
  );
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let payload = {};
      if (event.data) {
        try {
          const parsed = event.data.json();
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            payload = parsed;
          } else if (typeof parsed === 'string') {
            payload = { body: parsed };
          }
        } catch {
          try {
            payload = { body: event.data.text() || '' };
          } catch {
            payload = {};
          }
        }
      }

      const title =
        typeof payload.title === 'string' && payload.title.trim()
          ? payload.title
          : 'Khuu';
      const body =
        typeof payload.body === 'string' && payload.body.trim()
          ? payload.body
          : 'New translated message';
      const roomCode = typeof payload.roomCode === 'string' ? payload.roomCode : '';
      const lang =
        typeof payload.lang === 'string' && payload.lang.trim() ? payload.lang : 'en';
      const tag =
        typeof payload.tag === 'string' && payload.tag.trim()
          ? payload.tag
          : roomCode
          ? `khuu-${roomCode}`
          : 'khuu-msg';
      const forceShow = Boolean(payload.forceShow);
      const defaultUrl = roomCode
        ? `/?mode=walkie&room=${encodeURIComponent(roomCode)}`
        : '/?mode=walkie';
      const targetUrl = resolveSafeSameOriginPath(payload.url, defaultUrl);

      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        client.postMessage({
          type: 'KHUU_PUSH_RECEIVED',
          title,
          body,
          roomCode,
          url: targetUrl,
          lang,
          tag,
        });
      }

      const requiresVisibleNotification = isWebKitPushEngine(
        self.navigator?.userAgent || ''
      );
      const hasFocusedForegroundWindow = windowClients.some(
        (c) => c.visibilityState === 'visible' && c.focused === true
      );

      // On iOS/iPadOS/macOS WebKit, push subscriptions are revoked after 3 pushes if showNotification() is skipped.
      if (!forceShow && !requiresVisibleNotification && hasFocusedForegroundWindow) {
        return;
      }

      await self.registration.showNotification(title, {
        body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag,
        lang,
        data: {
          url: targetUrl,
          roomCode,
        },
      });
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData =
    event.notification.data && typeof event.notification.data === 'object'
      ? event.notification.data
      : {};
  const roomCode = typeof notifData.roomCode === 'string' ? notifData.roomCode : '';
  const defaultUrl = roomCode
    ? `/?mode=walkie&room=${encodeURIComponent(roomCode)}`
    : '/?mode=walkie';
  const targetUrl = resolveSafeSameOriginPath(notifData.url, defaultUrl);

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of allClients) {
        if ('focus' in client) {
          try {
            await client.focus();
            client.postMessage({
              type: 'KHUU_OPEN_ROOM',
              roomCode,
              url: targetUrl,
            });
            return;
          } catch {
            // Try next client or fall back to openWindow
          }
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
