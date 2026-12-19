import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import type { Unsubscribe } from 'firebase/firestore';
import {
  auth,
  isFirebaseConfigured,
  OperationType,
  recoverFirestoreNetwork,
  signInWithGoogle,
  signOutUser,
} from '../firebase';
import {
  shouldRecoverFirestoreOnResume,
  shouldRecoverOnPageShow,
} from '../utils/appLifecycleLogic';
import { withTimeout } from '../utils/requestResilience';
import type {
  LanguageCode,
  SpeakerGender,
  SpeakerMemory,
  ToneRegister,
  UserSettings,
} from '../types/translator';
import type {
  WalkieMemberSlot,
  WalkieMemberStatus,
  WalkieMessage,
  WalkieRoom,
  WalkieRoomMember,
} from '../types/walkie';
import {
  buildLocalizedPushNotification,
  buildRoomAllowedUids,
  clampString,
  createReverseChronoMessageId,
  formatWalkieActionError,
  generateDeviceId,
  isValidRoomCode,
  mergeWalkieMessages,
  normalizeRoomCode,
  resolveMyWalkieSlot,
  resolveWalkieRecipientLang,
  resolveWalkieTextDirection,
  selectWalkieNotificationText,
} from '../utils/walkieLogic';
import {
  detectPushSupport,
  ensurePushServiceWorkerRegistered,
  showLocalBackgroundNotification,
  subscribeDeviceForPush,
  triggerRemotePushNotification,
} from '../utils/pushNotifications';
import { extractCorrectionPair, recordCorrection } from '../utils/speakerMemoryLogic';
import { translateText } from '../utils/api';
import { getWalkieCopy } from '../utils/walkieLocalization';
import type { useVoiceRecorder } from './useVoiceRecorder';
import {
  MY_LANG_STORAGE_KEY,
  VOICE_AUTOPLAY_STORAGE_KEY,
  detectDeviceUiLocale,
  loadOrCreateDeviceId,
  loadSavedMyLang,
  loadSavedRoomCode,
  loadSavedRoomSlot,
  loadVoiceAutoPlay,
  persistSavedRoomCode,
  persistSavedRoomSlot,
  reportFirestoreError,
} from './walkie/walkieStorage';
import {
  backfillPreJoinMessagePartnerUid,
  clearWalkieRoomMessages,
  createWalkieMessageDoc,
  createWalkieRoomDoc,
  fetchOrCreateWalkieUserProfile,
  joinWalkieRoomTransaction,
  parseWalkieRoomSnap,
  saveWalkieUserProfile,
  subscribeWalkieMemberDoc,
  subscribeWalkieMessages,
  subscribeWalkieRoomDoc,
  updateWalkieMessageCorrection,
  updateWalkieRoomMeta,
  updateWalkieRoomPreview,
  upsertWalkieMemberDoc,
} from './walkie/walkieFirestore';
import {
  useWalkiePush,
  type PushSubscriptionState,
} from './walkie/useWalkiePush';
import { useWalkieVoice } from './walkie/useWalkieVoice';
import { useServerWalkieRoom } from './walkie/useServerWalkieRoom';

const USE_SERVER_WALKIE_BACKEND =
  import.meta.env?.VITE_WALKIE_BACKEND === 'server' || !isFirebaseConfigured;

type VoiceRecorderHandle = ReturnType<typeof useVoiceRecorder>;

export interface UseWalkieRoomOptions {
  active: boolean;
  initialRoomCode: string | null;
  settings: UserSettings;
  speakerMemory: SpeakerMemory;
  recorder: VoiceRecorderHandle;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onUpdateSpeakerMemory: (next: SpeakerMemory) => void;
  onSpeakText: (
    text: string,
    lang: LanguageCode,
    slow?: boolean,
    cachedUrl?: string,
    speakerOrigin?: LanguageCode
  ) => void | Promise<void>;
  onOpenWalkieRoomFromNotification?: (roomCode: string | null) => void;
}

function useFirebaseWalkieRoom({
  active,
  initialRoomCode,
  settings,
  speakerMemory,
  recorder,
  onUpdateSettings,
  onUpdateSpeakerMemory,
  onSpeakText,
  onOpenWalkieRoomFromNotification,
}: UseWalkieRoomOptions) {
  const initialLocale = detectDeviceUiLocale(settings.partnerLanguage);
  const [myDeviceId] = useState<string>(() =>
    typeof window !== 'undefined' ? loadOrCreateDeviceId() : generateDeviceId()
  );
  const [user, setUser] = useState<User | null>(() =>
    isFirebaseConfigured && auth ? auth.currentUser : null
  );
  const [authReady, setAuthReady] = useState(!isFirebaseConfigured);

  const [uiLocale, setUiLocale] = useState<LanguageCode>(() =>
    loadSavedMyLang(initialLocale)
  );
  const [myLang, setMyLang] = useState<LanguageCode>(() =>
    loadSavedMyLang(initialLocale)
  );
  const [myName, setMyName] = useState<string>(() =>
    initialLocale === 'th' ? settings.thSpeakerName : settings.enSpeakerName
  );
  const [voiceAutoPlay, setVoiceAutoPlay] = useState<boolean>(() =>
    loadVoiceAutoPlay()
  );

  const [savedRoomCode, setSavedRoomCode] = useState<string | null>(() =>
    loadSavedRoomCode()
  );
  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(() =>
    initialRoomCode && isValidRoomCode(initialRoomCode)
      ? initialRoomCode
      : loadSavedRoomCode()
  );
  const [pendingInviteCode, setPendingInviteCode] = useState<string | null>(
    initialRoomCode
  );

  const [room, setRoom] = useState<WalkieRoom | null>(null);
  const [mySlot, setMySlot] = useState<WalkieMemberSlot>(() => {
    const seedCode =
      initialRoomCode && isValidRoomCode(initialRoomCode)
        ? initialRoomCode
        : loadSavedRoomCode();
    return (seedCode ? loadSavedRoomSlot(seedCode) : null) ?? 'creator';
  });
  const [partnerMember, setPartnerMember] = useState<WalkieRoomMember | null>(
    null
  );
  const [myMember, setMyMember] = useState<WalkieRoomMember | null>(null);
  const [messages, setMessages] = useState<WalkieMessage[]>([]);

  const [isBusy, setIsBusy] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [incomingAlert, setIncomingAlert] = useState<{
    id: string;
    senderName: string;
    translatedText: string;
    roomCode: string;
  } | null>(null);

  const seenMsgIdsRef = useRef<Set<string>>(new Set());
  const initialMessagesLoadedRef = useRef(false);
  const remoteMessagesRef = useRef<WalkieMessage[]>([]);
  const optimisticMessagesRef = useRef<WalkieMessage[]>([]);
  const backfilledPartnerUidRef = useRef<string>('');
  const myMemberExistsRef = useRef(false);

  const userRef = useRef<User | null>(user);
  const roomRef = useRef<WalkieRoom | null>(room);
  const mySlotRef = useRef<WalkieMemberSlot>(mySlot);
  const partnerMemberRef = useRef<WalkieRoomMember | null>(partnerMember);
  const myMemberRef = useRef<WalkieRoomMember | null>(myMember);
  const speakerMemoryRef = useRef<SpeakerMemory>(speakerMemory);
  const messagesRef = useRef<WalkieMessage[]>(messages);
  const activeRef = useRef(active);
  const voiceAutoPlayRef = useRef(voiceAutoPlay);
  const uiLocaleRef = useRef(uiLocale);
  const myLangRef = useRef(myLang);
  const myNameRef = useRef(myName);
  const activeRoomCodeRef = useRef(activeRoomCode);
  const pendingInviteCodeRef = useRef(pendingInviteCode);
  const settingsPartnerLangRef = useRef(settings.partnerLanguage);
  const onSpeakTextRef = useRef(onSpeakText);
  const onOpenWalkieRoomFromNotificationRef = useRef(
    onOpenWalkieRoomFromNotification
  );
  const recorderRef = useRef<VoiceRecorderHandle>(recorder);
  const isSendingRef = useRef(isSending);
  isSendingRef.current = isSending;
  const pushSubRef = useRef<PushSubscriptionState>({
    enabled: false,
    endpoint: '',
    p256dh: '',
    auth: '',
  });
  const hiddenAtRef = useRef<number>(0);
  const lastNetworkRecoveryAtRef = useRef<number>(0);
  const hadListenerErrorRef = useRef<boolean>(false);
  const [listenerEpoch, setListenerEpoch] = useState(0);

  userRef.current = user;
  roomRef.current = room;
  mySlotRef.current = mySlot;
  partnerMemberRef.current = partnerMember;
  myMemberRef.current = myMember;
  speakerMemoryRef.current = speakerMemory;
  messagesRef.current = messages;
  activeRef.current = active;
  voiceAutoPlayRef.current = voiceAutoPlay;
  uiLocaleRef.current = uiLocale;
  myLangRef.current = myLang;
  myNameRef.current = myName;
  activeRoomCodeRef.current = activeRoomCode;
  pendingInviteCodeRef.current = pendingInviteCode;
  settingsPartnerLangRef.current = settings.partnerLanguage;
  onSpeakTextRef.current = onSpeakText;
  onOpenWalkieRoomFromNotificationRef.current = onOpenWalkieRoomFromNotification;
  recorderRef.current = recorder;

  const copy = useMemo(
    () => getWalkieCopy(uiLocale, settings.partnerLanguage),
    [uiLocale, settings.partnerLanguage]
  );
  const copyRef = useRef(copy);
  copyRef.current = copy;
  const myGender: SpeakerGender =
    myLang === 'th' ? settings.thSpeakerGender : settings.enSpeakerGender;
  const myGenderRef = useRef(myGender);
  myGenderRef.current = myGender;

  useEffect(() => {
    if (active) {
      setIncomingAlert(null);
      if (detectPushSupport() === 'supported') {
        void ensurePushServiceWorkerRegistered();
      }
    }
  }, [active]);

  useEffect(() => {
    try {
      window.localStorage.setItem(MY_LANG_STORAGE_KEY, myLang);
    } catch {
      // Ignore
    }
  }, [myLang]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        VOICE_AUTOPLAY_STORAGE_KEY,
        String(voiceAutoPlay)
      );
    } catch {
      // Ignore
    }
  }, [voiceAutoPlay]);

  // Listen for notification tap deep-link messages & foreground push events from Service Worker
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    const handler = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        roomCode?: string;
        title?: string;
        body?: string;
      } | null;
      if (data?.type === 'KHUU_OPEN_ROOM') {
        const code = data.roomCode ? normalizeRoomCode(data.roomCode) : null;
        if (code && isValidRoomCode(code)) {
          setPendingInviteCode(code);
          setActiveRoomCode(code);
          persistSavedRoomCode(code);
          setSavedRoomCode(code);
        }
        setIncomingAlert(null);
        onOpenWalkieRoomFromNotification?.(code);
      } else if (data?.type === 'KHUU_PUSH_RECEIVED' && !active) {
        const code = data.roomCode ? normalizeRoomCode(data.roomCode) : '';
        if (code && isValidRoomCode(code)) {
          setIncomingAlert({
            id: `push_${Date.now()}`,
            senderName: (data.title || 'Khuu').split(' · ')[0] || 'Khuu',
            translatedText: data.body || '',
            roomCode: code,
          });
        }
      }
    };
    navigator.serviceWorker.addEventListener('message', handler);
    return () => navigator.serviceWorker.removeEventListener('message', handler);
  }, [active, onOpenWalkieRoomFromNotification]);

  // Auth listener + load saved cloud profile & lastRoomId
  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      setUser(null);
      setAuthReady(true);
      return;
    }
    let cancelled = false;
    let authGen = 0;

    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      void (async () => {
        const myGen = ++authGen;
        if (cancelled) return;
        setUser(firebaseUser);
        setAuthReady(true);

        if (!firebaseUser) {
          setRoom(null);
          setPartnerMember(null);
          setMyMember(null);
          setMessages([]);
          remoteMessagesRef.current = [];
          optimisticMessagesRef.current = [];
          return;
        }

      const currentName = myNameRef.current;
      const fallbackDisplay =
        clampString(
          firebaseUser.displayName?.split(' ')[0] || currentName || 'Partner',
          50
        ) || 'Partner';
      if (!currentName.trim() || currentName === 'You' || currentName === 'Partner') {
        setMyName(fallbackDisplay);
      }

      const profilePath = `users/${firebaseUser.uid}`;
      try {
        const data = await fetchOrCreateWalkieUserProfile({
          uid: firebaseUser.uid,
          fallbackDisplayName: fallbackDisplay,
          uiLocale: uiLocaleRef.current,
          preferredLang: myLangRef.current,
          gender: myGenderRef.current,
          lastRoomId: activeRoomCodeRef.current || '',
        });
        if (cancelled || authGen !== myGen || !data) return;

        if (data.lastRoomId && isValidRoomCode(data.lastRoomId)) {
          setSavedRoomCode(data.lastRoomId);
          persistSavedRoomCode(data.lastRoomId);
          if (!pendingInviteCodeRef.current) {
            setActiveRoomCode((prev) => prev || data.lastRoomId || null);
          }
        }
        if (
          data.preferredLang === 'th' ||
          data.preferredLang === 'en' ||
          data.preferredLang === 'et'
        ) {
          setMyLang(data.preferredLang);
        }
        if (
          data.uiLocale === 'th' ||
          data.uiLocale === 'en' ||
          data.uiLocale === 'et'
        ) {
          setUiLocale(data.uiLocale);
        }
        if (typeof data.displayName === 'string' && data.displayName.trim()) {
          setMyName(data.displayName.trim());
        }
      } catch (err) {
        if (!cancelled && authGen === myGen) {
          reportFirestoreError(err, OperationType.GET, profilePath);
        }
      }
      })();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const syncUserProfile = useCallback(
    async (
      patch: Partial<{
        lastRoomId: string;
        preferredLang: LanguageCode;
        uiLocale: LanguageCode;
        displayName: string;
      }>
    ) => {
      const currentUser = userRef.current;
      if (!currentUser) return;
      const path = `users/${currentUser.uid}`;
      try {
        await saveWalkieUserProfile({
          uid: currentUser.uid,
          displayName: patch.displayName ?? myNameRef.current,
          uiLocale: patch.uiLocale ?? uiLocaleRef.current,
          preferredLang: patch.preferredLang ?? myLangRef.current,
          gender: myGenderRef.current,
          lastRoomId: patch.lastRoomId ?? (activeRoomCodeRef.current || ''),
        });
      } catch (err) {
        reportFirestoreError(err, OperationType.WRITE, path);
      }
    },
    []
  );

  // Referentially stable member presence writer (reads live values from refs + explicit overrides)
  // so changing name/language/UI locale never tears down the presence effect or flickers offline.
  const upsertMyMember = useCallback(
    async (
      targetRoomCode: string,
      statusOverride?: WalkieMemberStatus,
      pushOverride?: PushSubscriptionState,
      slotOverride?: WalkieMemberSlot,
      fieldOverrides?: Partial<{
        lang: LanguageCode;
        uiLocale: LanguageCode;
        voiceAutoPlay: boolean;
        displayName: string;
      }>
    ): Promise<boolean> => {
      const currentUser = userRef.current;
      if (!currentUser || !isValidRoomCode(targetRoomCode)) return false;
      const slot = slotOverride ?? mySlotRef.current;
      const memberPath = `rooms/${targetRoomCode}/members/${slot}`;
      const resolvedName = fieldOverrides?.displayName ?? myNameRef.current;
      const cleanName =
        clampString(
          resolvedName || currentUser.displayName?.split(' ')[0] || 'Khuu',
          60
        ) || 'Khuu';

      try {
        const res = await upsertWalkieMemberDoc({
          roomCode: targetRoomCode,
          slot,
          uid: currentUser.uid,
          deviceId: myDeviceId,
          displayName: cleanName,
          lang: fieldOverrides?.lang ?? myLangRef.current,
          uiLocale: fieldOverrides?.uiLocale ?? uiLocaleRef.current,
          gender: myGenderRef.current,
          status:
            statusOverride ?? (activeRef.current ? 'online' : 'offline'),
          voiceAutoPlay:
            fieldOverrides?.voiceAutoPlay ?? voiceAutoPlayRef.current,
          knownExists: myMemberExistsRef.current,
          pushOverride,
          fallbackPush: pushSubRef.current,
        });
        myMemberExistsRef.current = res.exists;
        if (pushOverride) {
          pushSubRef.current = pushOverride;
        } else if (res.resolvedPush) {
          pushSubRef.current = res.resolvedPush;
        }
        return true;
      } catch (err) {
        reportFirestoreError(err, OperationType.WRITE, memberPath);
        return false;
      }
    },
    [myDeviceId]
  );

  // Silent push subscription refresh + 60s heartbeat scoped strictly to room/slot/user
  // (split from `active` tab switches so switching modes never re-subscribes Web Push).
  const currentRoomCode = room?.roomCode;
  useEffect(() => {
    if (!user || !currentRoomCode) return;
    const roomCode = currentRoomCode;
    let cancelled = false;

    const syncMemberAndPush = async () => {
      let refreshedPush: PushSubscriptionState | undefined;
      if (
        detectPushSupport() === 'supported' &&
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        const res = await subscribeDeviceForPush();
        if (!cancelled && res.subscription?.endpoint) {
          refreshedPush = {
            enabled: true,
            endpoint: res.subscription.endpoint,
            p256dh: res.subscription.p256dh,
            auth: res.subscription.auth,
          };
        }
      }
      if (!cancelled && roomRef.current?.roomCode === roomCode) {
        const visibleNow =
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible';
        await upsertMyMember(
          roomCode,
          visibleNow && activeRef.current ? 'online' : 'offline',
          refreshedPush,
          mySlot
        );
      }
    };

    void syncMemberAndPush();

    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === 'visible' && activeRef.current) {
        void upsertMyMember(roomCode, 'online', undefined, mySlot);
      }
    }, 60_000);

    const triggerForegroundSync = (forceOnline = false) => {
      if (cancelled) return;
      const now = Date.now();
      const hiddenDurationMs =
        hiddenAtRef.current > 0 ? Math.max(0, now - hiddenAtRef.current) : 0;
      hiddenAtRef.current = 0;

      const shouldCycleNetwork =
        forceOnline ||
        shouldRecoverFirestoreOnResume({
          hiddenDurationMs,
          lastNetworkRecoveryAtMs: lastNetworkRecoveryAtRef.current,
          nowMs: now,
          hadListenerError: hadListenerErrorRef.current,
        });

      const runSync = async () => {
        if (shouldCycleNetwork) {
          lastNetworkRecoveryAtRef.current = Date.now();
          const neededReattach = hadListenerErrorRef.current;
          hadListenerErrorRef.current = false;
          await recoverFirestoreNetwork();
          if (cancelled) return;
          if (neededReattach) {
            setListenerEpoch((prev) => prev + 1);
          }
        }
        if (!cancelled && roomRef.current?.roomCode === roomCode) {
          const visibleNow =
            typeof document !== 'undefined' &&
            document.visibilityState === 'visible';
          await upsertMyMember(
            roomCode,
            visibleNow && activeRef.current ? 'online' : 'offline',
            undefined,
            mySlot
          );
        }
      };

      void runSync();
    };

    const onBackground = () => {
      if (hiddenAtRef.current === 0) {
        hiddenAtRef.current = Date.now();
      }
      void upsertMyMember(roomCode, 'offline', undefined, mySlot);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        onBackground();
      } else if (document.visibilityState === 'visible') {
        triggerForegroundSync(false);
      }
    };

    const onPageShow = (ev: PageTransitionEvent) => {
      if (shouldRecoverOnPageShow(ev.persisted, hiddenAtRef.current > 0)) {
        triggerForegroundSync(ev.persisted);
      }
    };

    const onResume = () => {
      triggerForegroundSync(false);
    };

    const onOnline = () => {
      triggerForegroundSync(true);
    };

    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('freeze', onBackground);
    document.addEventListener('resume', onResume);
    window.addEventListener('pagehide', onBackground);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(heartbeat);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('freeze', onBackground);
      document.removeEventListener('resume', onResume);
      window.removeEventListener('pagehide', onBackground);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      if (roomRef.current?.roomCode === roomCode) {
        void upsertMyMember(roomCode, 'offline', undefined, mySlot);
      }
    };
  }, [currentRoomCode, mySlot, upsertMyMember, user]);

  // Lightweight presence-only sync when toggling Walkie mode visibility
  useEffect(() => {
    if (!user || !currentRoomCode) return;
    const visibleNow =
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible';
    void upsertMyMember(
      currentRoomCode,
      visibleNow && active ? 'online' : 'offline',
      undefined,
      mySlot
    );
  }, [active, currentRoomCode, mySlot, upsertMyMember, user]);

  // Backfill pre-join messages with partner's UID when partner joins a creator's room
  useEffect(() => {
    if (!user || !room) return;
    const backfillKey = `${room.roomCode}:${room.partnerUid}`;
    if (
      room.creatorUid !== user.uid ||
      !room.partnerUid ||
      room.partnerUid === room.creatorUid ||
      backfilledPartnerUidRef.current === backfillKey
    ) {
      return;
    }

    const needBackfill = remoteMessagesRef.current.filter(
      (m) =>
        m.roomCreatorUid === user.uid &&
        m.roomPartnerUid === '' &&
        !m.allowedUids.includes(room.partnerUid)
    );
    if (needBackfill.length === 0) {
      if (initialMessagesLoadedRef.current) {
        backfilledPartnerUidRef.current = backfillKey;
      }
      return;
    }

    let cancelled = false;
    const nextAllowed = buildRoomAllowedUids(room.creatorUid, room.partnerUid);
    void Promise.all(
      needBackfill.map((m) =>
        backfillPreJoinMessagePartnerUid({
          roomCode: room.roomCode,
          messageId: m.id,
          partnerUid: room.partnerUid,
          allowedUids: nextAllowed,
        })
          .then(() => true)
          .catch((err) => {
            reportFirestoreError(
              err,
              OperationType.UPDATE,
              `rooms/${room.roomCode}/messages/${m.id}`
            );
            return false;
          })
      )
    ).then((results) => {
      if (!cancelled && results.every(Boolean)) {
        backfilledPartnerUidRef.current = backfillKey;
      }
    });
    return () => {
      cancelled = true;
    };
  }, [messages.length, room, user]);

  // Real-time Firestore listeners for active room, creator/partner slots, and messages
  const currentUserUid = user?.uid;
  useEffect(() => {
    if (!currentUserUid || !activeRoomCode || !isValidRoomCode(activeRoomCode)) {
      myMemberExistsRef.current = false;
      setRoom(null);
      setPartnerMember(null);
      setMyMember(null);
      setMessages([]);
      remoteMessagesRef.current = [];
      optimisticMessagesRef.current = [];
      return;
    }

    let effectCancelled = false;
    initialMessagesLoadedRef.current = false;
    myMemberExistsRef.current = false;
    seenMsgIdsRef.current.clear();
    remoteMessagesRef.current = [];
    optimisticMessagesRef.current = [];

    let partnerUnsub: Unsubscribe | null = null;
    let meUnsub: Unsubscribe | null = null;
    let attachedSlot: WalkieMemberSlot | null = null;

    const roomPath = `rooms/${activeRoomCode}`;
    const roomUnsub = subscribeWalkieRoomDoc(
      activeRoomCode,
      (data) => {
        if (effectCancelled) return;
        if (!data) {
          myMemberExistsRef.current = false;
          setRoom(null);
          return;
        }
        const nextRoom = parseWalkieRoomSnap(
          data,
          activeRoomCode,
          copyRef.current.defaultRoomName
        );
        const resolvedSlot = resolveMyWalkieSlot({
          myUid: currentUserUid,
          myDeviceId,
          creatorUid: nextRoom.creatorUid,
          partnerUid: nextRoom.partnerUid,
          creatorDeviceId: nextRoom.creatorDeviceId || '',
          partnerDeviceId: nextRoom.partnerDeviceId || '',
          savedSlotHint: loadSavedRoomSlot(activeRoomCode),
        });

        if (!resolvedSlot) {
          myMemberExistsRef.current = false;
          setRoom(null);
          return;
        }

        mySlotRef.current = resolvedSlot;
        setMySlot(resolvedSlot);
        persistSavedRoomSlot(activeRoomCode, resolvedSlot);
        setRoom(nextRoom);

        if (attachedSlot !== resolvedSlot) {
          attachedSlot = resolvedSlot;
          meUnsub?.();
          partnerUnsub?.();

          const otherSlot: WalkieMemberSlot =
            resolvedSlot === 'creator' ? 'partner' : 'creator';

          const mePath = `rooms/${activeRoomCode}/members/${resolvedSlot}`;
          meUnsub = subscribeWalkieMemberDoc(
            activeRoomCode,
            resolvedSlot,
            (parsed) => {
              if (!parsed) {
                myMemberExistsRef.current = false;
                return;
              }
              myMemberExistsRef.current = true;
              pushSubRef.current = {
                enabled: parsed.pushEnabled,
                endpoint: parsed.pushEndpoint ?? '',
                p256dh: parsed.pushP256dh ?? '',
                auth: parsed.pushAuth ?? '',
              };
              setMyMember(parsed);
            },
            (err) => reportFirestoreError(err, OperationType.GET, mePath)
          );

          const partnerPath = `rooms/${activeRoomCode}/members/${otherSlot}`;
          partnerUnsub = subscribeWalkieMemberDoc(
            activeRoomCode,
            otherSlot,
            (parsed) => setPartnerMember(parsed),
            (err) => reportFirestoreError(err, OperationType.GET, partnerPath)
          );
        }
      },
      (err) => {
        hadListenerErrorRef.current = true;
        reportFirestoreError(
          err,
          OperationType.GET,
          roomPath,
          setErrorMessage,
          copyRef.current.roomNotFoundError
        );
      }
    );

    const messagesPath = `rooms/${activeRoomCode}/messages`;
    const msgsUnsub = subscribeWalkieMessages(
      activeRoomCode,
      currentUserUid,
      (list) => {
        if (effectCancelled) return;
        const newlyAddedRemote: WalkieMessage[] = [];
        list.forEach((msg) => {
          const isFromPartnerDevice = msg.senderSlot !== mySlotRef.current;
          if (
            initialMessagesLoadedRef.current &&
            !seenMsgIdsRef.current.has(msg.id) &&
            isFromPartnerDevice
          ) {
            newlyAddedRemote.push(msg);
          }
          seenMsgIdsRef.current.add(msg.id);
        });

        initialMessagesLoadedRef.current = true;
        remoteMessagesRef.current = list;
        const remoteIds = new Set(list.map((m) => m.id));
        optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
          (m) => !remoteIds.has(m.id)
        );
        setMessages(
          mergeWalkieMessages(
            remoteMessagesRef.current,
            optimisticMessagesRef.current
          )
        );

        // Handle incoming real-time partner messages (auto-speak when visible in room, or notify otherwise)
        if (newlyAddedRemote.length > 0) {
          const sortedNew = [...newlyAddedRemote].sort(
            (a, b) => b.clientCreatedAtMs - a.clientCreatedAtMs
          );
          const latestIncoming = sortedNew[0];
          if (!latestIncoming) return;
          const partnerNonThai =
            roomRef.current?.partnerLanguage ?? settingsPartnerLangRef.current;
          const recipientLang = resolveWalkieRecipientLang({
            partnerLang: myLangRef.current,
            partnerUiLocale: uiLocaleRef.current,
            messageSourceLang: latestIncoming.sourceLang,
            originalText: latestIncoming.originalText,
            roomPartnerLanguage: partnerNonThai,
          });
          const selection = selectWalkieNotificationText({
            originalText: latestIncoming.originalText,
            translatedText: latestIncoming.translatedText,
            sourceLang: latestIncoming.sourceLang,
            targetLang: latestIncoming.targetLang,
            recipientLang,
            partnerNonThaiLang: partnerNonThai,
          });

          const deliverIncoming = async () => {
            let localizedText = selection.text;
            let effectiveTargetLang: LanguageCode =
              selection.text === latestIncoming.originalText
                ? latestIncoming.sourceLang
                : selection.targetLangForTranslation;
            if (selection.needsTranslation && localizedText) {
              try {
                const rescued = await translateText({
                  text: localizedText,
                  sourceLang: selection.sourceLangForTranslation,
                  targetLang: selection.targetLangForTranslation,
                  partnerLanguage: partnerNonThai,
                  tone: roomRef.current?.tone || 'couple',
                  speakerGender: myGenderRef.current,
                  speakerMemory: speakerMemoryRef.current,
                  proMode: false,
                });
                if (rescued.translation.trim()) {
                  localizedText = rescued.translation.trim();
                  effectiveTargetLang = selection.targetLangForTranslation;
                }
              } catch {
                // Fall back to existing text if rescue translation fails offline
              }
            }
            if (
              effectCancelled ||
              roomRef.current?.roomCode !== activeRoomCode
            ) {
              return;
            }

            const isWalkieVisibleNow =
              activeRef.current &&
              typeof document !== 'undefined' &&
              document.visibilityState === 'visible';

            if (voiceAutoPlayRef.current && isWalkieVisibleNow) {
              void onSpeakTextRef.current(
                localizedText,
                effectiveTargetLang,
                false,
                undefined,
                latestIncoming.sourceLang
              );
            } else if (!isWalkieVisibleNow) {
              if (!activeRef.current) {
                setIncomingAlert({
                  id: latestIncoming.id,
                  senderName: latestIncoming.senderName,
                  translatedText: localizedText,
                  roomCode: activeRoomCode,
                });
              }
              const payload = buildLocalizedPushNotification({
                recipientLocale: uiLocaleRef.current,
                senderName: latestIncoming.senderName,
                translatedText: localizedText,
                roomCode: activeRoomCode,
                messageId: latestIncoming.id,
              });
              void showLocalBackgroundNotification({
                ...payload,
                onFocusRoom: (code) => {
                  setIncomingAlert(null);
                  setActiveRoomCode(code);
                  onOpenWalkieRoomFromNotificationRef.current?.(code);
                },
              });
            }
          };

          void deliverIncoming();
        }
      },
      (err) => {
        hadListenerErrorRef.current = true;
        reportFirestoreError(
          err,
          OperationType.LIST,
          messagesPath,
          setErrorMessage,
          uiLocaleRef.current === 'th'
            ? 'ไม่สามารถซิงค์ข้อความในห้องได้ กรุณาลองอีกครั้ง'
            : uiLocaleRef.current === 'et'
            ? 'Ruumi sõnumeid ei õnnestunud sünkroonida. Proovi uuesti.'
            : 'Could not sync room messages. Please try again.'
        );
      }
    );

    return () => {
      effectCancelled = true;
      roomUnsub();
      partnerUnsub?.();
      meUnsub?.();
      msgsUnsub();
    };
  }, [activeRoomCode, currentUserUid, myDeviceId, listenerEpoch]);

  const handleSignIn = useCallback(async () => {
    setErrorMessage(null);
    setIsBusy(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      const rawCode =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      const code = typeof rawCode === 'string' ? rawCode : '';
      console.error('Google sign-in failed:', code || err);

      if (
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request'
      ) {
        setErrorMessage(
          uiLocale === 'th'
            ? 'หน้าต่างเข้าสู่ระบบถูกปิดก่อนเสร็จสิ้น กรุณาลองอีกครั้ง'
            : uiLocale === 'et'
            ? 'Sisselogimisaken suleti enne lõpetamist. Proovi uuesti.'
            : 'Sign-in window was closed before completing. Please try again.'
        );
      } else if (code === 'auth/popup-blocked') {
        setErrorMessage(
          uiLocale === 'th'
            ? 'เบราว์เซอร์บล็อกป๊อปอัป กรุณาอนุญาตป๊อปอัปแล้วลองอีกครั้ง'
            : uiLocale === 'et'
            ? 'Brauser blokeeris hüpikakna. Luba hüpikaknad ja proovi uuesti.'
            : 'Pop-up was blocked by your browser. Please allow pop-ups and try again.'
        );
      } else if (code === 'auth/network-request-failed') {
        setErrorMessage(
          uiLocale === 'th'
            ? 'เชื่อมต่อเครือข่ายไม่ได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองอีกครั้ง'
            : uiLocale === 'et'
            ? 'Võrguviga sisselogimisel. Kontrolli ühendust ja proovi uuesti.'
            : 'Network error during sign-in. Check your connection and try again.'
        );
      } else if (code === 'auth/unauthorized-domain') {
        setErrorMessage(
          uiLocale === 'th'
            ? 'โดเมนนี้ยังไม่ได้รับอนุญาตให้เข้าสู่ระบบด้วย Google'
            : uiLocale === 'et'
            ? 'See domeen ei ole veel Google’iga sisselogimiseks lubatud.'
            : 'This domain is not authorized for Google Sign-In.'
        );
      } else {
        setErrorMessage(copy.signInError);
      }
    } finally {
      setIsBusy(false);
    }
  }, [copy.signInError, uiLocale]);

  const handleSignOut = useCallback(async () => {
    setErrorMessage(null);
    recorderRef.current.stopLiveStream();
    try {
      if (roomRef.current) {
        await upsertMyMember(roomRef.current.roomCode, 'offline');
      }
      await signOutUser();
      myMemberExistsRef.current = false;
      backfilledPartnerUidRef.current = '';
      pushSubRef.current = { enabled: false, endpoint: '', p256dh: '', auth: '' };
      persistSavedRoomCode(null);
      setSavedRoomCode(null);
      setPendingInviteCode(null);
      setActiveRoomCode(null);
      setRoom(null);
      setPartnerMember(null);
      setMyMember(null);
      setIncomingAlert(null);
      setMessages([]);
      remoteMessagesRef.current = [];
      optimisticMessagesRef.current = [];
    } catch (err) {
      setErrorMessage(
        formatWalkieActionError(
          err,
          uiLocaleRef.current === 'th'
            ? 'ออกจากระบบไม่สำเร็จ กรุณาลองอีกครั้ง'
            : uiLocaleRef.current === 'et'
            ? 'Väljalogimine ebaõnnestus. Proovi uuesti.'
            : 'Could not sign out. Please try again.'
        )
      );
    }
  }, [upsertMyMember]);

  const handleCreateRoom = useCallback(async () => {
    const currentUser = userRef.current;
    if (!currentUser) return;
    setErrorMessage(null);
    setIsBusy(true);
    try {
      const code = await createWalkieRoomDoc({
        creatorUid: currentUser.uid,
        creatorDeviceId: myDeviceId,
        defaultRoomName: copy.defaultRoomName,
        tone: settings.defaultTone,
        partnerLanguage: settings.partnerLanguage,
      });

      myMemberExistsRef.current = false;
      backfilledPartnerUidRef.current = '';
      mySlotRef.current = 'creator';
      setMySlot('creator');
      persistSavedRoomSlot(code, 'creator');
      setActiveRoomCode(code);
      setSavedRoomCode(code);
      setPendingInviteCode(null);
      persistSavedRoomCode(code);
      await Promise.all([
        upsertMyMember(code, 'online', undefined, 'creator'),
        syncUserProfile({
          lastRoomId: code,
          preferredLang: myLang,
          uiLocale,
          displayName: myName,
        }),
      ]);
    } catch (err) {
      reportFirestoreError(
        err,
        OperationType.CREATE,
        'rooms',
        setErrorMessage,
        uiLocale === 'th'
          ? 'สร้างห้องไม่สำเร็จ กรุณาลองอีกครั้ง'
          : uiLocale === 'et'
          ? 'Ruumi loomine ebaõnnestus. Proovi uuesti.'
          : 'Could not create room. Please try again.'
      );
    } finally {
      setIsBusy(false);
    }
  }, [
    copy.defaultRoomName,
    myDeviceId,
    myLang,
    myName,
    settings.defaultTone,
    settings.partnerLanguage,
    syncUserProfile,
    uiLocale,
    upsertMyMember,
  ]);

  const handleJoinRoom = useCallback(
    async (rawCode: string) => {
      const currentUser = userRef.current;
      const code = normalizeRoomCode(rawCode);
      if (!currentUser) return;
      if (!isValidRoomCode(code)) {
        setErrorMessage(copy.invalidCodeError);
        return;
      }

      setErrorMessage(null);
      setIsBusy(true);
      const roomPath = `rooms/${code}`;
      try {
        const outcome = await joinWalkieRoomTransaction({
          roomCode: code,
          uid: currentUser.uid,
          deviceId: myDeviceId,
          savedSlotHint: loadSavedRoomSlot(code),
        });

        if (outcome.status === 'not-found') {
          setErrorMessage(copy.roomNotFoundError);
          return;
        }
        if (outcome.status === 'full') {
          setErrorMessage(copy.roomFullError);
          return;
        }

        myMemberExistsRef.current = false;
        backfilledPartnerUidRef.current = '';
        mySlotRef.current = outcome.slot;
        setMySlot(outcome.slot);
        persistSavedRoomSlot(code, outcome.slot);
        setActiveRoomCode(code);
        setSavedRoomCode(code);
        setPendingInviteCode(null);
        persistSavedRoomCode(code);
        await Promise.all([
          upsertMyMember(code, 'online', undefined, outcome.slot),
          syncUserProfile({
            lastRoomId: code,
            preferredLang: myLang,
            uiLocale,
            displayName: myName,
          }),
        ]);
      } catch (err) {
        const rawErrCode =
          typeof err === 'object' && err !== null && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
        const errCode = typeof rawErrCode === 'string' ? rawErrCode : '';
        const fallbackMsg =
          errCode === 'permission-denied'
            ? copy.roomFullError
            : copy.roomNotFoundError;
        reportFirestoreError(
          err,
          OperationType.UPDATE,
          roomPath,
          setErrorMessage,
          fallbackMsg
        );
      } finally {
        setIsBusy(false);
      }
    },
    [
      copy.invalidCodeError,
      copy.roomFullError,
      copy.roomNotFoundError,
      myDeviceId,
      myLang,
      myName,
      syncUserProfile,
      uiLocale,
      upsertMyMember,
    ]
  );

  // Auto-join pending deep-link invite when entering Walkie mode signed in
  useEffect(() => {
    if (!active || !user || room || isBusy) return;
    if (pendingInviteCode && isValidRoomCode(pendingInviteCode)) {
      void handleJoinRoom(pendingInviteCode);
    }
  }, [active, handleJoinRoom, isBusy, pendingInviteCode, room, user]);

  const dispatchLocalizedPushToPartner = useCallback(
    async (params: {
      sourceLang: LanguageCode;
      targetLang: LanguageCode;
      originalText: string;
      translatedText: string;
      roomCode: string;
      messageId: string;
    }) => {
      const partner = partnerMemberRef.current;
      const currentRoom = roomRef.current;
      const partnerEndpoint = partner?.pushEndpoint ?? '';
      const partnerP256dh = partner?.pushP256dh ?? '';
      const partnerAuth = partner?.pushAuth ?? '';
      if (
        !partner ||
        !currentRoom ||
        !partner.pushEnabled ||
        !partnerEndpoint
      ) {
        return;
      }

      const partnerNonThai =
        partner.lang !== 'th' ? partner.lang : currentRoom.partnerLanguage;
      const recipientLang = resolveWalkieRecipientLang({
        partnerLang: partner.lang,
        partnerUiLocale: partner.uiLocale,
        messageSourceLang: params.sourceLang,
        originalText: params.originalText,
        roomPartnerLanguage: currentRoom.partnerLanguage,
      });
      const selection = selectWalkieNotificationText({
        originalText: params.originalText,
        translatedText: params.translatedText,
        sourceLang: params.sourceLang,
        targetLang: params.targetLang,
        recipientLang,
        partnerNonThaiLang: partnerNonThai,
      });

      let pushBodyText = selection.text;
      if (selection.needsTranslation && pushBodyText) {
        try {
          const rescued = await translateText({
            text: pushBodyText,
            sourceLang: selection.sourceLangForTranslation,
            targetLang: selection.targetLangForTranslation,
            partnerLanguage: partnerNonThai,
            tone: currentRoom.tone,
            speakerGender: myGenderRef.current,
            speakerMemory: speakerMemoryRef.current,
            proMode: false,
          });
          if (rescued.translation.trim()) {
            pushBodyText = rescued.translation.trim();
          }
        } catch {
          // Proceed with best available body if rescue translation request fails
        }
      }

      // Always send Web Push to the partner device: iOS suspends JS immediately when locked or
      // swiped away before Firestore 'offline' writes can flush. The receiving phone's Service Worker
      // suppresses duplicate OS notifications if Khuu is actively visible in the foreground.
      const payload = buildLocalizedPushNotification({
        recipientLocale: partner.uiLocale || recipientLang,
        senderName:
          myName || userRef.current?.displayName?.split(' ')[0] || 'Khuu',
        translatedText: pushBodyText,
        roomCode: params.roomCode,
        messageId: params.messageId,
      });

      const pushResult = await triggerRemotePushNotification({
        endpoint: partnerEndpoint,
        p256dh: partnerP256dh,
        auth: partnerAuth,
        title: payload.title,
        body: payload.body,
        roomCode: payload.roomCode,
        lang: payload.lang,
        tag: payload.tag,
      });
      if (!pushResult.ok) {
        console.warn(
          'Remote partner push delivery failed:',
          pushResult.expired ? 'subscription expired' : pushResult.error
        );
      }
    },
    [myName]
  );

  const commitWalkieMessage = useCallback(
    async (params: {
      sourceLang: LanguageCode;
      targetLang: LanguageCode;
      originalText: string;
      translatedText: string;
      phonetic?: string;
      inputMode: 'voice' | 'text';
      expectedRoomCode?: string;
    }) => {
      const currentUser = userRef.current;
      const currentRoom = roomRef.current;
      if (!currentUser || !currentRoom) return;
      if (
        params.expectedRoomCode &&
        currentRoom.roomCode !== params.expectedRoomCode
      ) {
        return;
      }
      const targetRoomCode = currentRoom.roomCode;

      const cleanOriginal = clampString(params.originalText, 2000);
      const cleanTranslated = clampString(params.translatedText, 2000);
      if (!cleanOriginal || !cleanTranslated) return;

      const nowMs = Date.now();
      const messageId = createReverseChronoMessageId(nowMs);
      const senderSlot = mySlotRef.current;
      const senderName =
        clampString(
          myName || currentUser.displayName?.split(' ')[0] || 'Partner',
          60
        ) || 'Partner';
      const allowedUids = buildRoomAllowedUids(
        currentRoom.creatorUid,
        currentRoom.partnerUid
      );

      const optimisticMsg: WalkieMessage = {
        id: messageId,
        senderUid: currentUser.uid,
        senderSlot,
        senderName,
        roomCreatorUid: currentRoom.creatorUid,
        roomPartnerUid: currentRoom.partnerUid,
        allowedUids,
        sourceLang: params.sourceLang,
        targetLang: params.targetLang,
        originalText: cleanOriginal,
        translatedText: cleanTranslated,
        phonetic: clampString(params.phonetic || '', 1000),
        tone: currentRoom.tone,
        inputMode: params.inputMode,
        clientCreatedAtMs: nowMs,
      };

      seenMsgIdsRef.current.add(messageId);
      optimisticMessagesRef.current = [
        ...optimisticMessagesRef.current,
        optimisticMsg,
      ];
      setMessages(
        mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
      );

      const msgPath = `rooms/${targetRoomCode}/messages/${messageId}`;
      try {
        await withTimeout(
          createWalkieMessageDoc(targetRoomCode, optimisticMsg),
          12_000,
          'Message send timed out. Please check your connection and try again.'
        );
        if (roomRef.current?.roomCode !== targetRoomCode) {
          return;
        }

        void Promise.allSettled([
          updateWalkieRoomPreview({
            roomCode: targetRoomCode,
            preview: cleanTranslated,
            senderUid: currentUser.uid,
          }),
          upsertMyMember(targetRoomCode, 'online'),
          dispatchLocalizedPushToPartner({
            sourceLang: params.sourceLang,
            targetLang: params.targetLang,
            originalText: cleanOriginal,
            translatedText: cleanTranslated,
            roomCode: targetRoomCode,
            messageId,
          }),
        ]);
      } catch (err) {
        optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
          (m) => m.id !== messageId
        );
        setMessages(
          mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
        );
        reportFirestoreError(
          err,
          OperationType.CREATE,
          msgPath,
          setErrorMessage,
          uiLocale === 'th'
            ? 'ส่งข้อความไม่สำเร็จ กรุณาลองอีกครั้ง'
            : 'Could not send message. Please try again.'
        );
      }
    },
    [dispatchLocalizedPushToPartner, myName, uiLocale, upsertMyMember]
  );

  const handleSendText = useCallback(
    async (text: string) => {
      if (isSendingRef.current) return;
      recorderRef.current.unlockAudio();
      const currentRoom = roomRef.current;
      const cleanText = text.trim();
      if (!currentRoom || !cleanText) return;
      const targetRoomCode = currentRoom.roomCode;
      const partnerNonThai =
        partnerMemberRef.current && partnerMemberRef.current.lang !== 'th'
          ? partnerMemberRef.current.lang
          : currentRoom.partnerLanguage;
      const { sourceLang, targetLang } = resolveWalkieTextDirection({
        text: cleanText,
        myLang,
        partnerNonThaiLang: partnerNonThai,
      });

      isSendingRef.current = true;
      setIsSending(true);
      setErrorMessage(null);
      try {
        if (targetRoomCode) {
          void upsertMyMember(targetRoomCode, 'translating');
        }
        const contextHistory = messagesRef.current.slice(-6).map((m) => ({
          speaker: m.sourceLang,
          originalText: m.originalText,
          translatedText: m.translatedText,
        }));

        const translated = await translateText({
          text: cleanText,
          sourceLang,
          targetLang,
          partnerLanguage: partnerNonThai,
          tone: currentRoom.tone,
          speakerGender: sourceLang === 'th' ? settings.thSpeakerGender : myGender,
          contextHistory,
          speakerMemory: speakerMemoryRef.current,
          proMode: false,
        });
        if (roomRef.current?.roomCode !== targetRoomCode) {
          return;
        }

        await commitWalkieMessage({
          sourceLang,
          targetLang,
          originalText: cleanText,
          translatedText: translated.translation,
          phonetic: translated.phonetic,
          inputMode: 'text',
          expectedRoomCode: targetRoomCode,
        });
      } catch (err) {
        setErrorMessage(
          formatWalkieActionError(
            err,
            uiLocale === 'th'
              ? 'ส่งข้อความไม่สำเร็จ กรุณาลองอีกครั้ง'
              : uiLocale === 'et'
              ? 'Sõnumi saatmine ebaõnnestus.'
              : 'Could not send message.'
          )
        );
        if (roomRef.current?.roomCode === targetRoomCode) {
          void upsertMyMember(targetRoomCode, 'online');
        }
        throw err;
      } finally {
        isSendingRef.current = false;
        setIsSending(false);
      }
    },
    [
      commitWalkieMessage,
      myGender,
      myLang,
      settings.thSpeakerGender,
      uiLocale,
      upsertMyMember,
    ]
  );

  const voice = useWalkieVoice({
    recorderRef,
    roomRef,
    partnerMemberRef,
    messagesRef,
    speakerMemoryRef,
    settings,
    myLang,
    myName,
    myGender,
    uiLocale,
    isSending,
    setIsSending,
    setErrorMessage,
    commitWalkieMessage,
    upsertMyMember,
  });

  const push = useWalkiePush({
    active,
    roomRef,
    pushSubRef,
    uiLocale,
    myName,
    copy,
    setErrorMessage,
    upsertMyMember,
  });

  const handleCorrectMessage = useCallback(
    async (msg: WalkieMessage, correctedText: string) => {
      const currentRoom = roomRef.current;
      const clean = correctedText.trim();
      if (!currentRoom || !clean || clean === msg.originalText.trim()) return;

      const pair = extractCorrectionPair(msg.originalText, clean);
      let nextMem = speakerMemoryRef.current;
      if (pair) {
        nextMem = recordCorrection(nextMem, {
          heard: pair.heard,
          meant: pair.meant,
          lang: msg.sourceLang,
        });
        onUpdateSpeakerMemory(nextMem);
      }

      const partnerNonThai =
        msg.sourceLang === 'et' || msg.targetLang === 'et'
          ? 'et'
          : currentRoom.partnerLanguage;

      try {
        const res = await translateText({
          text: clean,
          sourceLang: msg.sourceLang,
          targetLang: msg.targetLang,
          partnerLanguage: partnerNonThai,
          tone: msg.tone,
          speakerGender:
            msg.sourceLang === 'th' ? settings.thSpeakerGender : myGender,
          speakerMemory: nextMem,
          proMode: false,
        });

        await updateWalkieMessageCorrection({
          roomCode: currentRoom.roomCode,
          messageId: msg.id,
          originalText: clean,
          translatedText: res.translation,
          phonetic: res.phonetic || '',
        });
      } catch (err) {
        reportFirestoreError(
          err,
          OperationType.UPDATE,
          `rooms/${currentRoom.roomCode}/messages/${msg.id}`,
          setErrorMessage,
          uiLocale === 'th' ? 'แก้ไขข้อความไม่สำเร็จ' : 'Could not update message.'
        );
      }
    },
    [myGender, onUpdateSpeakerMemory, settings.thSpeakerGender, uiLocale]
  );

  const handleCycleRoomTone = useCallback(async () => {
    const currentRoom = roomRef.current;
    if (!currentRoom) return;
    const order: ToneRegister[] = ['couple', 'casual', 'polite'];
    const next = order[(order.indexOf(currentRoom.tone) + 1) % order.length];
    onUpdateSettings({ defaultTone: next });
    try {
      await updateWalkieRoomMeta(currentRoom.roomCode, { tone: next });
    } catch (err) {
      reportFirestoreError(
        err,
        OperationType.UPDATE,
        `rooms/${currentRoom.roomCode}`,
        setErrorMessage,
        uiLocale === 'th'
          ? 'เปลี่ยนโทนภาษาของห้องไม่สำเร็จ'
          : uiLocale === 'et'
          ? 'Ruumi tooni uuendamine ebaõnnestus.'
          : 'Could not update room tone.'
      );
    }
  }, [onUpdateSettings, uiLocale]);

  const handleUpdateRoomName = useCallback(
    async (newName: string) => {
      const currentRoom = roomRef.current;
      if (!currentRoom) return;
      const clean = clampString(newName, 60);
      if (!clean) return;
      try {
        await updateWalkieRoomMeta(currentRoom.roomCode, { name: clean });
      } catch (err) {
        reportFirestoreError(
          err,
          OperationType.UPDATE,
          `rooms/${currentRoom.roomCode}`,
          setErrorMessage,
          uiLocale === 'th'
            ? 'เปลี่ยนชื่อห้องไม่สำเร็จ'
            : uiLocale === 'et'
            ? 'Ruumi nime salvestamine ebaõnnestus.'
            : 'Could not save room name.'
        );
      }
    },
    [uiLocale]
  );

  const handleClearMessages = useCallback(async () => {
    const currentRoom = roomRef.current;
    const currentUser = userRef.current;
    if (!currentRoom || !currentUser) return;
    const colPath = `rooms/${currentRoom.roomCode}/messages`;
    try {
      await clearWalkieRoomMessages(currentRoom.roomCode, currentUser.uid);
      optimisticMessagesRef.current = [];
      remoteMessagesRef.current = [];
      setMessages([]);
    } catch (err) {
      reportFirestoreError(
        err,
        OperationType.DELETE,
        colPath,
        setErrorMessage,
        uiLocale === 'th' ? 'ล้างข้อความไม่สำเร็จ' : 'Could not clear messages.'
      );
    }
  }, [uiLocale]);

  const { cancelWalkieVoice } = voice;
  const handleLeaveRoom = useCallback(async () => {
    cancelWalkieVoice({ skipOnlineStatus: true });
    const currentRoom = roomRef.current;
    if (currentRoom) {
      await upsertMyMember(currentRoom.roomCode, 'offline');
    }
    myMemberExistsRef.current = false;
    backfilledPartnerUidRef.current = '';
    setPendingInviteCode(null);
    setActiveRoomCode(null);
    setRoom(null);
    setPartnerMember(null);
    setMyMember(null);
    setMessages([]);
    remoteMessagesRef.current = [];
    optimisticMessagesRef.current = [];
  }, [cancelWalkieVoice, upsertMyMember]);

  const handleChangeMyLang = useCallback(
    (nextLang: LanguageCode) => {
      setMyLang(nextLang);
      if (roomRef.current) {
        void upsertMyMember(roomRef.current.roomCode, undefined, undefined, undefined, {
          lang: nextLang,
        });
      }
      void syncUserProfile({ preferredLang: nextLang });
    },
    [syncUserProfile, upsertMyMember]
  );

  const handleChangeUiLocale = useCallback(
    (nextLocale: LanguageCode) => {
      setUiLocale(nextLocale);
      if (roomRef.current) {
        void upsertMyMember(roomRef.current.roomCode, undefined, undefined, undefined, {
          uiLocale: nextLocale,
        });
      }
      void syncUserProfile({ uiLocale: nextLocale });
    },
    [syncUserProfile, upsertMyMember]
  );

  const handleSetVoiceAutoPlay = useCallback(
    (enabled: boolean) => {
      if (enabled) {
        recorderRef.current.unlockAudio();
      }
      setVoiceAutoPlay(enabled);
      if (roomRef.current) {
        void upsertMyMember(roomRef.current.roomCode, undefined, undefined, undefined, {
          voiceAutoPlay: enabled,
        });
      }
    },
    [upsertMyMember]
  );

  const dismissError = useCallback(() => setErrorMessage(null), []);
  const dismissIncomingAlert = useCallback(() => setIncomingAlert(null), []);

  return useMemo(
    () => ({
      user,
      authReady,
      mySlot,
      uiLocale,
      myLang,
      myName,
      voiceAutoPlay,
      savedRoomCode,
      pendingInviteCode,
      room,
      partnerMember,
      myMember,
      messages,
      isBusy,
      isSending,
      isWalkieListening: voice.isWalkieListening,
      livePreview: voice.livePreview,
      isTogglingPush: push.isTogglingPush,
      isTestingPush: push.isTestingPush,
      pushSupport: push.pushSupport,
      notificationPermission: push.notificationPermission,
      errorMessage,
      notifFeedback: push.notifFeedback,
      incomingAlert,
      copy,
      audioLevel: recorder.audioLevel,
      isVoiceDetected: recorder.isVoiceDetected,
      setMyName,
      setVoiceAutoPlay: handleSetVoiceAutoPlay,
      dismissError,
      dismissNotifFeedback: push.dismissNotifFeedback,
      dismissIncomingAlert,
      handleChangeMyLang,
      handleChangeUiLocale,
      handleSignIn,
      handleSignOut,
      handleCreateRoom,
      handleJoinRoom,
      startWalkieVoice: voice.startWalkieVoice,
      finishWalkieVoice: voice.finishWalkieVoice,
      cancelWalkieVoice: voice.cancelWalkieVoice,
      handleSendText,
      handleCorrectMessage,
      handleEnablePush: push.handleEnablePush,
      handleDisablePush: push.handleDisablePush,
      handleSendTestPush: push.handleSendTestPush,
      handleCycleRoomTone,
      handleUpdateRoomName,
      handleClearMessages,
      handleLeaveRoom,
    }),
    [
      user,
      authReady,
      mySlot,
      uiLocale,
      myLang,
      myName,
      voiceAutoPlay,
      savedRoomCode,
      pendingInviteCode,
      room,
      partnerMember,
      myMember,
      messages,
      isBusy,
      isSending,
      voice.isWalkieListening,
      voice.livePreview,
      voice.startWalkieVoice,
      voice.finishWalkieVoice,
      voice.cancelWalkieVoice,
      push.isTogglingPush,
      push.isTestingPush,
      push.pushSupport,
      push.notificationPermission,
      push.notifFeedback,
      push.dismissNotifFeedback,
      push.handleEnablePush,
      push.handleDisablePush,
      push.handleSendTestPush,
      errorMessage,
      incomingAlert,
      copy,
      recorder.audioLevel,
      recorder.isVoiceDetected,
      handleSetVoiceAutoPlay,
      dismissError,
      dismissIncomingAlert,
      handleChangeMyLang,
      handleChangeUiLocale,
      handleSignIn,
      handleSignOut,
      handleCreateRoom,
      handleJoinRoom,
      handleSendText,
      handleCorrectMessage,
      handleCycleRoomTone,
      handleUpdateRoomName,
      handleClearMessages,
      handleLeaveRoom,
    ]
  );
}

export const useWalkieRoom = USE_SERVER_WALKIE_BACKEND
  ? useServerWalkieRoom
  : useFirebaseWalkieRoom;
