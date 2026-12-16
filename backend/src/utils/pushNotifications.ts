import { getCurrentUserIdToken } from '../firebase';
import type { LanguageCode } from '../types/translator';
import { fetchWithTimeout } from './requestResilience';
import { isIPadDevice } from './viewportLayout';

const VAPID_CACHE_KEY = 'khuu_vapid_public_key_v1';
let pendingSwRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let pendingPushLifecycleQueue: Promise<unknown> = Promise.resolve();

export interface SavedPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushSupportStatus =
  | 'supported'
  | 'ios-needs-homescreen'
  | 'unsupported';

export function detectPushSupport(): PushSupportStatus {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return 'unsupported';
  }
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPhone|iPod/.test(ua) ||
    isIPadDevice({
      userAgent: ua,
      platform: navigator.platform || '',
      maxTouchPoints: navigator.maxTouchPoints || 0,
    });
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;

  if (isIOS && !isStandalone) {
    return 'ios-needs-homescreen';
  }

  if (
    !('Notification' in window) ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window)
  ) {
    return 'unsupported';
  }

  return 'supported';
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return window
    .btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function fetchServerVapidKey(): Promise<{
  publicKey: string;
  persistent: boolean;
} | null> {
  try {
    const res = await fetchWithTimeout(
      '/api/push/vapid-public-key',
      { cache: 'no-store' },
      8_000
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as {
      publicKey?: string;
      persistent?: boolean;
    };
    if (!data.publicKey) return null;
    return {
      publicKey: data.publicKey,
      persistent: Boolean(data.persistent),
    };
  } catch {
    return null;
  }
}

const EXPECTED_SW_PATH = import.meta.env.DEV ? '/push-sw.js' : '/sw.js';

function registrationMatchesExpectedSw(
  reg: ServiceWorkerRegistration,
  expectedPath: string
): boolean {
  const url =
    reg.active?.scriptURL ||
    reg.waiting?.scriptURL ||
    reg.installing?.scriptURL ||
    '';
  if (!url) return false;
  try {
    return new URL(url).pathname === expectedPath;
  } catch {
    return url.endsWith(expectedPath);
  }
}

async function waitForReadyRegistration(
  timeoutMs = 6000
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  let timerId: number | null = null;
  try {
    const readyReg = await Promise.race([
      navigator.serviceWorker.ready.catch(() => null),
      new Promise<null>((resolve) => {
        timerId = window.setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    if (readyReg && registrationMatchesExpectedSw(readyReg, EXPECTED_SW_PATH)) {
      return readyReg;
    }
    return null;
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
  }
}

export async function ensurePushServiceWorkerRegistered(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  if (pendingSwRegistrationPromise) {
    return pendingSwRegistrationPromise;
  }

  const run = (async (): Promise<ServiceWorkerRegistration | null> => {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      const matching = regs.find((r) =>
        registrationMatchesExpectedSw(r, EXPECTED_SW_PATH)
      );
      if (matching?.active && matching.pushManager) {
        return matching;
      }

      const registered = await navigator.serviceWorker.register(EXPECTED_SW_PATH, {
        scope: '/',
      });
      if (registered.active && registered.pushManager) {
        return registered;
      }

      const readyReg = await waitForReadyRegistration();
      if (readyReg?.pushManager) {
        return readyReg;
      }

      return registered.pushManager ? registered : null;
    } catch (err) {
      console.warn('Service Worker registration unavailable:', err);
      return null;
    }
  })();

  pendingSwRegistrationPromise = run;
  try {
    return await run;
  } finally {
    if (pendingSwRegistrationPromise === run) {
      pendingSwRegistrationPromise = null;
    }
  }
}

export type SubscribePushFailureReason =
  | 'ios-needs-homescreen'
  | 'denied'
  | 'unsupported'
  | 'vapid-unavailable'
  | 'sw-unavailable'
  | 'subscribe-failed';

export async function subscribeDeviceForPush(): Promise<{
  permission: NotificationPermission;
  subscription: SavedPushSubscription | null;
  vapidPersistent: boolean;
  reason?: SubscribePushFailureReason;
}> {
  const support = detectPushSupport();
  if (support === 'ios-needs-homescreen') {
    return {
      permission: 'default',
      subscription: null,
      vapidPersistent: false,
      reason: 'ios-needs-homescreen',
    };
  }
  if (support === 'unsupported') {
    return {
      permission: 'denied',
      subscription: null,
      vapidPersistent: false,
      reason: 'unsupported',
    };
  }

  // CRITICAL for iOS Safari / PWA: requestPermission MUST run first inside user gesture before any network awaits!
  let permission: NotificationPermission = 'denied';
  try {
    permission =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
  } catch {
    permission = 'denied';
  }

  if (permission !== 'granted') {
    return {
      permission,
      subscription: null,
      vapidPersistent: false,
      reason: 'denied',
    };
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return {
      permission,
      subscription: null,
      vapidPersistent: false,
      reason: 'unsupported',
    };
  }

  const runSerialized = async () => {
    const [vapidInfo, registration] = await Promise.all([
      fetchServerVapidKey(),
      ensurePushServiceWorkerRegistered(),
    ]);

    if (!vapidInfo?.publicKey) {
      return {
        permission,
        subscription: null,
        vapidPersistent: false,
        reason: 'vapid-unavailable' as SubscribePushFailureReason,
      };
    }

    if (!registration?.pushManager) {
      return {
        permission,
        subscription: null,
        vapidPersistent: vapidInfo.persistent,
        reason: 'sw-unavailable' as SubscribePushFailureReason,
      };
    }

    try {
      let previousVapid: string | null = null;
      try {
        previousVapid = window.localStorage.getItem(VAPID_CACHE_KEY);
      } catch {
        previousVapid = null;
      }
      let existingSub = await registration.pushManager.getSubscription();
      const normalizedServerKey = vapidInfo.publicKey.replace(/=+$/, '');
      const existingAppServerKey = arrayBufferToBase64Url(
        existingSub?.options?.applicationServerKey ?? null
      );

      // Detect VAPID key rotation directly from the browser subscription key (works even after
      // localStorage / ITP clears) as well as the cached VAPID key.
      const keyRotated =
        Boolean(existingSub) &&
        ((existingAppServerKey && existingAppServerKey !== normalizedServerKey) ||
          (Boolean(previousVapid) && previousVapid !== vapidInfo.publicKey));
      if (existingSub && keyRotated) {
        await existingSub.unsubscribe().catch(() => {});
        existingSub = null;
      }

      const sub =
        existingSub ||
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidInfo.publicKey),
        }));

      try {
        window.localStorage.setItem(VAPID_CACHE_KEY, vapidInfo.publicKey);
      } catch {
        // Ignore storage quota/privacy restrictions
      }

      const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
      const auth = arrayBufferToBase64Url(sub.getKey('auth'));
      if (!sub.endpoint || !p256dh || !auth) {
        return {
          permission,
          subscription: null,
          vapidPersistent: vapidInfo.persistent,
          reason: 'subscribe-failed' as SubscribePushFailureReason,
        };
      }

      return {
        permission,
        subscription: {
          endpoint: sub.endpoint,
          p256dh,
          auth,
        },
        vapidPersistent: vapidInfo.persistent,
      };
    } catch (err) {
      console.warn('PushManager subscription unavailable:', err);
      return {
        permission,
        subscription: null,
        vapidPersistent: vapidInfo.persistent,
        reason: 'subscribe-failed' as SubscribePushFailureReason,
      };
    }
  };

  const queued = pendingPushLifecycleQueue.then(runSerialized, runSerialized);
  pendingPushLifecycleQueue = queued.then(
    () => undefined,
    () => undefined
  );
  return queued;
}

export async function unsubscribeDevicePush(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const runUnsub = async () => {
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        const sub = await reg.pushManager?.getSubscription();
        if (sub) {
          await sub.unsubscribe().catch(() => {});
        }
      }
    } catch {
      // Ignore unsubscribe errors
    }
  };
  const queued = pendingPushLifecycleQueue.then(runUnsub, runUnsub);
  pendingPushLifecycleQueue = queued.then(
    () => undefined,
    () => undefined
  );
  await queued;
}

export async function triggerRemotePushNotification(params: {
  endpoint: string;
  p256dh: string;
  auth: string;
  title: string;
  body: string;
  roomCode: string;
  lang: LanguageCode;
  tag: string;
  forceShow?: boolean;
  idToken?: string;
}): Promise<{ ok: boolean; expired?: boolean; error?: string }> {
  if (!params.endpoint || !params.p256dh || !params.auth) {
    return { ok: false, error: 'Missing push subscription details.' };
  }
  try {
    const idToken = params.idToken ?? (await getCurrentUserIdToken());
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (idToken) {
      headers.Authorization = `Bearer ${idToken}`;
    }
    const { idToken: _dropToken, ...payload } = params;
    const res = await fetchWithTimeout(
      '/api/push/send',
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      },
      10_000
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      expired?: boolean;
      error?: string;
    };
    return {
      ok: res.ok && Boolean(data.ok),
      expired: Boolean(data.expired),
      error: data.error || (!res.ok ? `Push server returned ${res.status}.` : undefined),
    };
  } catch {
    return { ok: false, error: 'Could not reach push server.' };
  }
}

export async function showLocalBackgroundNotification(params: {
  title: string;
  body: string;
  roomCode: string;
  tag: string;
  lang: LanguageCode;
  onFocusRoom?: (roomCode: string) => void;
}): Promise<boolean> {
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    Notification.permission !== 'granted'
  ) {
    return false;
  }

  const targetUrl = `/?mode=walkie&room=${encodeURIComponent(params.roomCode)}`;
  try {
    if ('serviceWorker' in navigator) {
      const reg = await ensurePushServiceWorkerRegistered();
      if (reg?.active) {
        await reg.showNotification(params.title, {
          body: params.body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag: params.tag,
          lang: params.lang,
          data: { url: targetUrl, roomCode: params.roomCode },
        });
        return true;
      }
    }

    const notif = new Notification(params.title, {
      body: params.body,
      icon: '/pwa-192x192.png',
      tag: params.tag,
      lang: params.lang,
    });
    notif.onclick = () => {
      window.focus();
      params.onFocusRoom?.(params.roomCode);
      notif.close();
    };
    return true;
  } catch {
    return false;
  }
}
