import { useCallback, useEffect, useRef, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';
import {
  isUpdateAvailable,
  type ReleaseInfo,
} from '../utils/appVersion';
import { fetchWithTimeout } from '../utils/requestResilience';

const CURRENT_RELEASE: ReleaseInfo = {
  version: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.9.69',
  buildId: typeof __APP_BUILD_ID__ !== 'undefined' ? __APP_BUILD_ID__ : 'dev',
  builtAt: typeof __APP_BUILT_AT__ !== 'undefined' ? __APP_BUILT_AT__ : undefined,
};

const UPDATE_POLL_INTERVAL_MS = 5 * 60 * 1000; // Check every 5 minutes

export interface AppUpdaterState {
  currentRelease: ReleaseInfo;
  latestRelease: ReleaseInfo | null;
  updateAvailable: boolean;
  promptDismissed: boolean;
  isApplyingUpdate: boolean;
  applyUpdate: () => Promise<void>;
  dismissPrompt: () => void;
}

function getReleaseKey(release: ReleaseInfo | null, swReady: boolean): string {
  if (release?.version) {
    return `${release.version}:${release.buildId || ''}`;
  }
  return swReady ? 'sw-waiting' : '';
}

export function useAppUpdater(): AppUpdaterState {
  const [latestRelease, setLatestRelease] = useState<ReleaseInfo | null>(null);
  const [swUpdateReady, setSwUpdateReady] = useState(false);
  const [versionUpdateReady, setVersionUpdateReady] = useState(false);
  const [dismissedReleaseKey, setDismissedReleaseKey] = useState<string | null>(
    null
  );
  const [isApplyingUpdate, setIsApplyingUpdate] = useState(false);

  const updateSWRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(
    null
  );
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const isMountedRef = useRef(true);
  const userInitiatedUpdateRef = useRef(false);

  const fetchLatestRelease = useCallback(async (): Promise<boolean> => {
    if (typeof window === 'undefined' || !navigator.onLine) {
      return false;
    }

    try {
      const response = await fetchWithTimeout(
        `/api/version?t=${Date.now()}`,
        {
          cache: 'no-store',
          headers: {
            'Cache-Control': 'no-cache',
          },
        },
        8_000
      );
      if (!response.ok || !isMountedRef.current) {
        return false;
      }
      const remote = (await response.json()) as ReleaseInfo;
      if (!isMountedRef.current) return false;
      if (remote && typeof remote.version === 'string') {
        setLatestRelease(remote);
        // On the live Vite dev server (where /@vite/client is shimmed without Vite define globals),
        // both client and server are already running live dev code; don't show a false update toast.
        if (import.meta.env.DEV && remote.buildId === 'dev') {
          return false;
        }
        const newer = isUpdateAvailable(CURRENT_RELEASE, remote);
        if (newer) {
          setVersionUpdateReady(true);
          // Also ask the service worker to fetch the new bundle in the background
          registrationRef.current?.update().catch(() => {});
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  // Register PWA service worker in production (and clean up any stale dev SW in development)
  useEffect(() => {
    if (typeof window === 'undefined') return;

    let detachControllerListener: (() => void) | null = null;

    if ('serviceWorker' in navigator) {
      if (import.meta.env.DEV) {
        navigator.serviceWorker
          .getRegistrations()
          .then(async (regs) => {
            const staleWorkboxRegs = regs.filter((r) => {
              const scriptUrl =
                r.active?.scriptURL ||
                r.waiting?.scriptURL ||
                r.installing?.scriptURL ||
                '';
              return !scriptUrl.endsWith('/push-sw.js');
            });
            if (staleWorkboxRegs.length > 0) {
              await Promise.all(staleWorkboxRegs.map((r) => r.unregister()));
              if ('caches' in window) {
                const keys = await caches.keys();
                await Promise.all(
                  keys
                    .filter((k) => !k.includes('fonts'))
                    .map((k) => caches.delete(k))
                );
              }
              let devSwCleared = false;
              try {
                devSwCleared =
                  window.sessionStorage.getItem('khuu_dev_sw_cleared') === '1';
              } catch {
                devSwCleared = true;
              }
              if (
                navigator.serviceWorker.controller &&
                !navigator.serviceWorker.controller.scriptURL.endsWith(
                  '/push-sw.js'
                ) &&
                !devSwCleared
              ) {
                try {
                  window.sessionStorage.setItem('khuu_dev_sw_cleared', '1');
                } catch {
                  // Ignore storage restrictions
                }
                window.location.reload();
                return;
              }
            }

            const pushReg = await navigator.serviceWorker
              .register('/push-sw.js', { scope: '/' })
              .catch(() => null);
            if (pushReg) {
              registrationRef.current = pushReg;
            }
          })
          .catch(() => {});
      } else {
        const hadInitialController = Boolean(
          navigator.serviceWorker.controller
        );
        let refreshing = false;
        const onControllerChange = () => {
          // Only hard-reload when the user explicitly tapped "Update Now" so background SW
          // activations can never tear down an active voice translation or Walkie session.
          if (!hadInitialController || !userInitiatedUpdateRef.current || refreshing) {
            return;
          }
          refreshing = true;
          window.location.reload();
        };
        navigator.serviceWorker.addEventListener(
          'controllerchange',
          onControllerChange
        );
        detachControllerListener = () => {
          navigator.serviceWorker.removeEventListener(
            'controllerchange',
            onControllerChange
          );
        };

        try {
          const updateSW = registerSW({
            immediate: true,
            onNeedRefresh() {
              if (!isMountedRef.current) return;
              setSwUpdateReady(true);
              fetchLatestRelease().catch(() => {});
            },
            onRegisteredSW(_swUrl, registration) {
              if (!registration) return;
              registrationRef.current = registration;
              registration.update().catch(() => {});
              if (registration.waiting && isMountedRef.current) {
                setSwUpdateReady(true);
              }
            },
            onRegisterError(err) {
              console.warn('Service worker registration skipped:', err);
            },
          });
          updateSWRef.current = updateSW;
        } catch {
          // Ignore registration errors in restricted preview contexts
        }
      }
    }

    isMountedRef.current = true;
    // Run an initial server version check right after load
    fetchLatestRelease().catch(() => {});

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        fetchLatestRelease().catch(() => {});
        registrationRef.current?.update().catch(() => {});
      }
    }, UPDATE_POLL_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        fetchLatestRelease().catch(() => {});
        registrationRef.current?.update().catch(() => {});
      }
    };

    const handleOnline = () => {
      fetchLatestRelease().catch(() => {});
      registrationRef.current?.update().catch(() => {});
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('online', handleOnline);

    return () => {
      isMountedRef.current = false;
      detachControllerListener?.();
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('online', handleOnline);
    };
  }, [fetchLatestRelease]);

  const applyUpdate = useCallback(async () => {
    if (isApplyingUpdate) return;
    setIsApplyingUpdate(true);
    userInitiatedUpdateRef.current = true;

    let fallbackTimer: number | null = null;
    try {
      // If a new service worker is waiting, tell it to skipWaiting and reload cleanly
      if (swUpdateReady && updateSWRef.current) {
        // Safety fallback for iOS standalone PWA if controllerchange does not fire promptly
        fallbackTimer = window.setTimeout(() => {
          window.location.reload();
        }, 1800);

        await updateSWRef.current(true);
        return;
      }

      // Otherwise pull latest SW if available and clear app caches before reloading
      if (registrationRef.current) {
        await registrationRef.current.update().catch(() => {});
        if (registrationRef.current.waiting && updateSWRef.current) {
          fallbackTimer = window.setTimeout(() => {
            window.location.reload();
          }, 1800);
          await updateSWRef.current(true);
          return;
        }
      }

      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => !key.includes('fonts'))
            .map((key) => caches.delete(key))
        );
      }

      window.location.reload();
    } catch {
      window.location.reload();
    } finally {
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
      }
    }
  }, [isApplyingUpdate, swUpdateReady]);

  const activeReleaseKey = getReleaseKey(latestRelease, swUpdateReady);
  const promptDismissed =
    dismissedReleaseKey !== null && dismissedReleaseKey === activeReleaseKey;

  const dismissPrompt = useCallback(() => {
    setDismissedReleaseKey(activeReleaseKey || 'dismissed');
  }, [activeReleaseKey]);

  return {
    currentRelease: CURRENT_RELEASE,
    latestRelease,
    updateAvailable: swUpdateReady || versionUpdateReady,
    promptDismissed,
    isApplyingUpdate,
    applyUpdate,
    dismissPrompt,
  };
}
