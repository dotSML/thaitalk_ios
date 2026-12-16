/// <reference lib="webworker" />

import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst, StaleWhileRevalidate } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import {
  normalizePushPayload,
  resolveSafeSameOriginPath,
  shouldDisplayPushNotification,
} from './utils/swPushLogic';

declare let self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null } | string>;
};

// Do NOT call self.skipWaiting() unconditionally at top-level; let the user
// trigger SKIP_WAITING via UpdatePromptBanner so active voice sessions are never interrupted.
clientsClaim();
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// SPA navigation fallback (excluding /api and /ws)
const navHandler = createHandlerBoundToURL('/index.html');
registerRoute(
  new NavigationRoute(navHandler, {
    denylist: [/^\/api\//, /^\/ws\//],
  })
);

// Cache Google Fonts stylesheets (StaleWhileRevalidate avoids locking onto stale CSS URLs)
registerRoute(
  ({ url }) => url.origin === 'https://fonts.googleapis.com',
  new StaleWhileRevalidate({
    cacheName: 'google-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 12,
        maxAgeSeconds: 60 * 60 * 24 * 30,
      }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
);

// Cache Google Fonts binary subsets (enough entries for Thai + Latin + Latin-Ext weights)
registerRoute(
  ({ url }) => url.origin === 'https://fonts.gstatic.com',
  new CacheFirst({
    cacheName: 'gstatic-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 40,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({ statuses: [0, 200] }),
    ],
  })
);

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

// Background Web Push handler (works on iOS 16.4+ Home Screen PWA, iPadOS, Android, and Desktop)
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let rawInput: unknown = {};
      if (event.data) {
        try {
          rawInput = event.data.json();
        } catch {
          try {
            rawInput = event.data.text() || '';
          } catch {
            rawInput = {};
          }
        }
      }

      const { title, body, roomCode, lang, tag, forceShow, targetUrl } =
        normalizePushPayload(rawInput, self.location.origin);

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

      const hasFocusedForegroundWindow = windowClients.some(
        (c) => c.visibilityState === 'visible' && c.focused === true
      );

      if (
        !shouldDisplayPushNotification({
          forceShow,
          userAgent: self.navigator?.userAgent || '',
          hasFocusedForegroundWindow,
        })
      ) {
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

// Tapping a notification opens Khuu straight into the paired Walkie-Talkie room
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData = (
    event.notification.data && typeof event.notification.data === 'object'
      ? event.notification.data
      : {}
  ) as {
    url?: unknown;
    roomCode?: unknown;
  };
  const roomCode = typeof notifData.roomCode === 'string' ? notifData.roomCode : '';
  const defaultUrl = roomCode
    ? `/?mode=walkie&room=${encodeURIComponent(roomCode)}`
    : '/?mode=walkie';
  const targetUrl = resolveSafeSameOriginPath(
    notifData.url,
    defaultUrl,
    self.location.origin
  );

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
            // Try next window client or fall back to openWindow
          }
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
