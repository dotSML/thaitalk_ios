import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { LanguageCode } from '../../types/translator';
import type { WalkieMemberStatus, WalkieRoom } from '../../types/walkie';
import { buildLocalizedPushNotification } from '../../utils/walkieLogic';
import {
  detectPushSupport,
  subscribeDeviceForPush,
  triggerRemotePushNotification,
  unsubscribeDevicePush,
  type PushSupportStatus,
} from '../../utils/pushNotifications';
import type { getWalkieCopy } from '../../utils/walkieLocalization';

export interface PushSubscriptionState {
  enabled: boolean;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface UseWalkiePushOptions {
  active: boolean;
  roomRef: MutableRefObject<WalkieRoom | null>;
  pushSubRef: MutableRefObject<PushSubscriptionState>;
  uiLocale: LanguageCode;
  myName: string;
  copy: ReturnType<typeof getWalkieCopy>;
  setErrorMessage: (msg: string | null) => void;
  upsertMyMember: (
    targetRoomCode: string,
    statusOverride?: WalkieMemberStatus,
    pushOverride?: PushSubscriptionState
  ) => Promise<boolean>;
}

/**
 * Manages Web Push subscription lifecycle, permission tracking, and test push
 * delivery for 2-Phone Walkie-Talkie rooms.
 */
export function useWalkiePush({
  active,
  roomRef,
  pushSubRef,
  uiLocale,
  myName,
  copy,
  setErrorMessage,
  upsertMyMember,
}: UseWalkiePushOptions) {
  const [isTogglingPush, setIsTogglingPush] = useState(false);
  const [isTestingPush, setIsTestingPush] = useState(false);
  const [pushSupport, setPushSupport] = useState<PushSupportStatus>(() =>
    detectPushSupport()
  );
  const [notificationPermission, setNotificationPermission] =
    useState<NotificationPermission>(() =>
      typeof window !== 'undefined' && 'Notification' in window
        ? Notification.permission
        : 'default'
    );
  const [notifFeedback, setNotifFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const isMountedRef = useRef(true);
  const isTogglingRef = useRef(false);
  const isTestingRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setPushSupport(detectPushSupport());
    if (typeof window !== 'undefined' && 'Notification' in window) {
      setNotificationPermission(Notification.permission);
    }
  }, [active]);

  const dismissNotifFeedback = useCallback(() => {
    setNotifFeedback(null);
  }, []);

  const handleEnablePush = useCallback(async () => {
    if (isTogglingRef.current) return;
    isTogglingRef.current = true;
    const targetRoomCode = roomRef.current?.roomCode ?? null;
    const currentSupport = detectPushSupport();
    setPushSupport(currentSupport);
    setIsTogglingPush(true);
    setErrorMessage(null);
    setNotifFeedback(null);

    try {
      if (currentSupport === 'ios-needs-homescreen') {
        setErrorMessage(copy.notifIosTip);
        setNotifFeedback({ kind: 'error', message: copy.notifIosTip });
        return;
      }

      if (currentSupport === 'unsupported') {
        setErrorMessage(copy.notifUnsupported);
        setNotifFeedback({ kind: 'error', message: copy.notifUnsupported });
        return;
      }

      const result = await subscribeDeviceForPush();
      if (!isMountedRef.current) return;
      setNotificationPermission(result.permission);

      if (result.permission !== 'granted') {
        setErrorMessage(copy.notifDeniedHelp);
        setNotifFeedback({ kind: 'error', message: copy.notifDeniedHelp });
        return;
      }

      if (!result.subscription?.endpoint) {
        const msg =
          result.reason === 'ios-needs-homescreen'
            ? copy.notifIosTip
            : result.reason === 'unsupported'
            ? copy.notifUnsupported
            : copy.notifVapidError;
        setErrorMessage(msg);
        setNotifFeedback({ kind: 'error', message: msg });
        return;
      }

      if (targetRoomCode && roomRef.current?.roomCode !== targetRoomCode) {
        return;
      }

      const nextPush: PushSubscriptionState = {
        enabled: true,
        endpoint: result.subscription.endpoint,
        p256dh: result.subscription.p256dh,
        auth: result.subscription.auth,
      };
      if (targetRoomCode) {
        const saved = await upsertMyMember(targetRoomCode, 'online', nextPush);
        if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
          return;
        }
        if (!saved) {
          setErrorMessage(copy.notifVapidError);
          setNotifFeedback({ kind: 'error', message: copy.notifVapidError });
          return;
        }
      } else {
        pushSubRef.current = nextPush;
      }
      setNotifFeedback({ kind: 'success', message: copy.notifEnabledToast });
    } catch {
      if (!isMountedRef.current) return;
      setErrorMessage(copy.notifVapidError);
      setNotifFeedback({ kind: 'error', message: copy.notifVapidError });
    } finally {
      isTogglingRef.current = false;
      if (isMountedRef.current) {
        setIsTogglingPush(false);
      }
    }
  }, [
    copy.notifDeniedHelp,
    copy.notifEnabledToast,
    copy.notifIosTip,
    copy.notifUnsupported,
    copy.notifVapidError,
    pushSubRef,
    roomRef,
    setErrorMessage,
    upsertMyMember,
  ]);

  const handleDisablePush = useCallback(async () => {
    if (isTogglingRef.current) return;
    isTogglingRef.current = true;
    const targetRoomCode = roomRef.current?.roomCode ?? null;
    setIsTogglingPush(true);
    setNotifFeedback(null);
    try {
      await unsubscribeDevicePush();
      if (!isMountedRef.current) return;
      const emptyPush: PushSubscriptionState = {
        enabled: false,
        endpoint: '',
        p256dh: '',
        auth: '',
      };
      pushSubRef.current = emptyPush;
      if (targetRoomCode && roomRef.current?.roomCode === targetRoomCode) {
        const saved = await upsertMyMember(targetRoomCode, 'online', emptyPush);
        if (!isMountedRef.current) return;
        if (!saved) {
          setErrorMessage(copy.notifVapidError);
          setNotifFeedback({ kind: 'error', message: copy.notifVapidError });
        }
      }
    } catch {
      if (!isMountedRef.current) return;
      setErrorMessage(copy.notifVapidError);
      setNotifFeedback({ kind: 'error', message: copy.notifVapidError });
    } finally {
      isTogglingRef.current = false;
      if (isMountedRef.current) {
        setIsTogglingPush(false);
      }
    }
  }, [copy.notifVapidError, pushSubRef, roomRef, setErrorMessage, upsertMyMember]);

  const handleSendTestPush = useCallback(async () => {
    if (isTestingRef.current) return;
    const currentRoom = roomRef.current;
    if (!currentRoom) return;
    const targetRoomCode = currentRoom.roomCode;
    isTestingRef.current = true;
    setIsTestingPush(true);
    setErrorMessage(null);
    setNotifFeedback(null);

    try {
      let activeSub = pushSubRef.current;
      if (!activeSub.enabled || !activeSub.endpoint) {
        const res = await subscribeDeviceForPush();
        if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
          return;
        }
        setNotificationPermission(res.permission);
        if (!res.subscription?.endpoint) {
          const msg =
            res.reason === 'ios-needs-homescreen'
              ? copy.notifIosTip
              : res.reason === 'denied'
              ? copy.notifDeniedHelp
              : copy.notifVapidError;
          setErrorMessage(msg);
          setNotifFeedback({ kind: 'error', message: msg });
          return;
        }
        activeSub = {
          enabled: true,
          ...res.subscription,
        };
        pushSubRef.current = activeSub;
        const saved = await upsertMyMember(targetRoomCode, 'online', activeSub);
        if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
          return;
        }
        if (!saved) {
          setErrorMessage(copy.notifVapidError);
          setNotifFeedback({ kind: 'error', message: copy.notifVapidError });
          return;
        }
      }

      const payload = buildLocalizedPushNotification({
        recipientLocale: uiLocale,
        senderName: myName || 'Khuu',
        translatedText: copy.notifTestSent,
        roomCode: targetRoomCode,
        messageId: `test_${Date.now()}`,
      });

      const sendResult = await triggerRemotePushNotification({
        endpoint: activeSub.endpoint,
        p256dh: activeSub.p256dh,
        auth: activeSub.auth,
        title: payload.title,
        body: payload.body,
        roomCode: payload.roomCode,
        lang: payload.lang,
        tag: `khuu-test-${Date.now()}`,
        forceShow: true,
      });
      if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
        return;
      }

      if (sendResult.ok) {
        setNotifFeedback({ kind: 'success', message: copy.notifTestSent });
        return;
      }

      let lastError = sendResult.error;

      // If expired, try refreshing subscription once
      if (sendResult.expired) {
        await unsubscribeDevicePush();
        const refreshed = await subscribeDeviceForPush();
        if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
          return;
        }
        if (refreshed.subscription?.endpoint) {
          const refreshedSub: PushSubscriptionState = {
            enabled: true,
            ...refreshed.subscription,
          };
          pushSubRef.current = refreshedSub;
          await upsertMyMember(targetRoomCode, 'online', refreshedSub);
          if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
            return;
          }
          const retry = await triggerRemotePushNotification({
            endpoint: refreshedSub.endpoint,
            p256dh: refreshedSub.p256dh,
            auth: refreshedSub.auth,
            title: payload.title,
            body: payload.body,
            roomCode: payload.roomCode,
            lang: payload.lang,
            tag: `khuu-test-${Date.now()}`,
            forceShow: true,
          });
          if (!isMountedRef.current || roomRef.current?.roomCode !== targetRoomCode) {
            return;
          }
          if (retry.ok) {
            setNotifFeedback({ kind: 'success', message: copy.notifTestSent });
            return;
          }
          lastError = retry.error || lastError;
        }
      }

      const errMsg = lastError || copy.notifVapidError;
      setErrorMessage(errMsg);
      setNotifFeedback({ kind: 'error', message: errMsg });
    } catch {
      if (!isMountedRef.current) return;
      setErrorMessage(copy.notifVapidError);
      setNotifFeedback({ kind: 'error', message: copy.notifVapidError });
    } finally {
      isTestingRef.current = false;
      if (isMountedRef.current) {
        setIsTestingPush(false);
      }
    }
  }, [
    copy.notifDeniedHelp,
    copy.notifIosTip,
    copy.notifTestSent,
    copy.notifVapidError,
    myName,
    pushSubRef,
    roomRef,
    setErrorMessage,
    uiLocale,
    upsertMyMember,
  ]);

  return {
    isTogglingPush,
    isTestingPush,
    pushSupport,
    notificationPermission,
    notifFeedback,
    dismissNotifFeedback,
    handleEnablePush,
    handleDisablePush,
    handleSendTestPush,
  };
}
