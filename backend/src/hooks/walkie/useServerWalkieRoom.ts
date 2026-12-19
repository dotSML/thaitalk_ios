import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import type {
  LanguageCode,
  SpeakerGender,
  ToneRegister,
} from '../../types/translator';
import type {
  WalkieMemberSlot,
  WalkieMemberStatus,
  WalkieMessage,
  WalkieRoom,
  WalkieRoomMember,
} from '../../types/walkie';
import {
  clampString,
  createReverseChronoMessageId,
  formatWalkieActionError,
  generateDeviceId,
  isValidRoomCode,
  mergeWalkieMessages,
  normalizeRoomCode,
  resolveWalkieTextDirection,
} from '../../utils/walkieLogic';
import {
  detectPushSupport,
  ensurePushServiceWorkerRegistered,
} from '../../utils/pushNotifications';
import { extractCorrectionPair, recordCorrection } from '../../utils/speakerMemoryLogic';
import { translateText } from '../../utils/api';
import { getWalkieCopy } from '../../utils/walkieLocalization';
import type { UseWalkieRoomOptions } from '../useWalkieRoom';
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
} from './walkieStorage';
import { useWalkiePush, type PushSubscriptionState } from './useWalkiePush';
import { useWalkieVoice, type CommitWalkieMessagePayload } from './useWalkieVoice';
import {
  buildWalkieWebSocketUrl,
  clearServerWalkieMessages,
  correctServerWalkieMessage,
  createServerWalkieRoom,
  joinServerWalkieRoom,
  loadWalkieMemberToken,
  persistWalkieMemberToken,
  sendServerWalkieMessage,
  updateServerWalkieMember,
  updateServerWalkieRoom,
  type ServerWalkieEvent,
} from './walkieServerClient';

export function useServerWalkieRoom({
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
    const seed =
      initialRoomCode && isValidRoomCode(initialRoomCode)
        ? initialRoomCode
        : loadSavedRoomCode();
    return (seed ? loadSavedRoomSlot(seed) : null) ?? 'creator';
  });
  const [partnerMember, setPartnerMember] = useState<WalkieRoomMember | null>(null);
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

  const memberTokenRef = useRef<string | null>(
    activeRoomCode ? loadWalkieMemberToken(activeRoomCode) : null
  );
  const wsRef = useRef<WebSocket | null>(null);
  const seenMsgIdsRef = useRef<Set<string>>(new Set());
  const remoteMessagesRef = useRef<WalkieMessage[]>([]);
  const optimisticMessagesRef = useRef<WalkieMessage[]>([]);
  const roomRef = useRef<WalkieRoom | null>(room);
  const mySlotRef = useRef<WalkieMemberSlot>(mySlot);
  const partnerMemberRef = useRef<WalkieRoomMember | null>(partnerMember);
  const speakerMemoryRef = useRef(speakerMemory);
  const messagesRef = useRef(messages);
  const activeRef = useRef(active);
  const voiceAutoPlayRef = useRef(voiceAutoPlay);
  const uiLocaleRef = useRef(uiLocale);
  const myLangRef = useRef(myLang);
  const myNameRef = useRef(myName);
  const onSpeakTextRef = useRef(onSpeakText);
  const recorderRef = useRef(recorder);
  const pushSubRef = useRef<PushSubscriptionState>({
    enabled: false,
    endpoint: '',
    p256dh: '',
    auth: '',
  });

  roomRef.current = room;
  mySlotRef.current = mySlot;
  partnerMemberRef.current = partnerMember;
  speakerMemoryRef.current = speakerMemory;
  messagesRef.current = messages;
  activeRef.current = active;
  voiceAutoPlayRef.current = voiceAutoPlay;
  uiLocaleRef.current = uiLocale;
  myLangRef.current = myLang;
  myNameRef.current = myName;
  onSpeakTextRef.current = onSpeakText;
  recorderRef.current = recorder;

  const copy = useMemo(
    () => getWalkieCopy(uiLocale, settings.partnerLanguage),
    [uiLocale, settings.partnerLanguage]
  );
  const myGender: SpeakerGender =
    myLang === 'th' ? settings.thSpeakerGender : settings.enSpeakerGender;
  const myGenderRef = useRef(myGender);
  myGenderRef.current = myGender;

  // Synthetic authenticated identity so pairing UI skips Google OAuth in self-hosted mode
  const user = useMemo(
    () =>
      ({
        uid: myDeviceId,
        displayName: myName,
        emailVerified: true,
      }) as unknown as User,
    [myDeviceId, myName]
  );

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
      // Ignore storage error
    }
  }, [myLang]);

  useEffect(() => {
    try {
      window.localStorage.setItem(VOICE_AUTOPLAY_STORAGE_KEY, String(voiceAutoPlay));
    } catch {
      // Ignore storage error
    }
  }, [voiceAutoPlay]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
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
      }
    };
    navigator.serviceWorker.addEventListener('message', handler);
    return () => navigator.serviceWorker.removeEventListener('message', handler);
  }, [onOpenWalkieRoomFromNotification]);

  const upsertMyMember = useCallback(
    async (
      targetRoomCode: string,
      statusOverride?: WalkieMemberStatus,
      pushOverride?: PushSubscriptionState,
      _slotOverride?: WalkieMemberSlot,
      fieldOverrides?: Partial<{
        lang: LanguageCode;
        uiLocale: LanguageCode;
        voiceAutoPlay: boolean;
        displayName: string;
      }>
    ): Promise<boolean> => {
      const token = memberTokenRef.current || loadWalkieMemberToken(targetRoomCode);
      if (!token) return false;
      try {
        const res = await updateServerWalkieMember(targetRoomCode, token, {
          displayName: fieldOverrides?.displayName ?? myNameRef.current,
          lang: fieldOverrides?.lang ?? myLangRef.current,
          uiLocale: fieldOverrides?.uiLocale ?? uiLocaleRef.current,
          gender: myGenderRef.current,
          status: statusOverride ?? (activeRef.current ? 'online' : 'offline'),
          voiceAutoPlay: fieldOverrides?.voiceAutoPlay ?? voiceAutoPlayRef.current,
          ...(pushOverride
            ? {
                pushEnabled: pushOverride.enabled,
                pushEndpoint: pushOverride.endpoint,
                pushP256dh: pushOverride.p256dh,
                pushAuth: pushOverride.auth,
              }
            : {}),
        });
        setMyMember(res.member);
        if (pushOverride) {
          pushSubRef.current = pushOverride;
        }
        return true;
      } catch {
        return false;
      }
    },
    []
  );

  // Connect WebSocket for live room sync when activeRoomCode + token exist
  useEffect(() => {
    if (!activeRoomCode || !isValidRoomCode(activeRoomCode)) {
      setRoom(null);
      setMyMember(null);
      setPartnerMember(null);
      setMessages([]);
      return;
    }

    const token = memberTokenRef.current || loadWalkieMemberToken(activeRoomCode);
    if (!token) {
      return;
    }
    memberTokenRef.current = token;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempts = 0;

    const connect = () => {
      if (cancelled) return;
      const ws = new WebSocket(buildWalkieWebSocketUrl(activeRoomCode));
      wsRef.current = ws;

      ws.onopen = () => {
        attempts = 0;
        ws.send(
          JSON.stringify({
            type: 'auth',
            roomCode: activeRoomCode,
            memberToken: token,
          })
        );
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25_000);
      };

      ws.onmessage = (ev) => {
        let parsed: ServerWalkieEvent;
        try {
          parsed = JSON.parse(String(ev.data)) as ServerWalkieEvent;
        } catch {
          return;
        }
        if (parsed.type === 'snapshot') {
          setRoom(parsed.room);
          setMySlot(parsed.slot);
          mySlotRef.current = parsed.slot;
          const otherSlot: WalkieMemberSlot =
            parsed.slot === 'creator' ? 'partner' : 'creator';
          const me = parsed.members[parsed.slot] ?? null;
          setMyMember(me);
          if (me) {
            // Push endpoint keys are server-internal and omitted from snapshots.
            // Keep locally known subscription details when present.
            const storedPush = pushSubRef.current;
            pushSubRef.current = {
              enabled: me.pushEnabled,
              endpoint: me.pushEndpoint ?? storedPush.endpoint,
              p256dh: me.pushP256dh ?? storedPush.p256dh,
              auth: me.pushAuth ?? storedPush.auth,
            };
          }
          setPartnerMember(parsed.members[otherSlot] ?? null);
          remoteMessagesRef.current = parsed.messages;
          for (const m of parsed.messages) {
            seenMsgIdsRef.current.add(m.id);
          }
          setMessages(
            mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
          );
        } else if (parsed.type === 'roomUpdated') {
          setRoom(parsed.room);
        } else if (parsed.type === 'memberUpdated') {
          if (parsed.member.slot === mySlotRef.current) {
            setMyMember(parsed.member);
          } else {
            setPartnerMember(parsed.member);
          }
        } else if (parsed.type === 'messageCreated') {
          if (parsed.room) setRoom(parsed.room);
          const msg = parsed.message;
          const isNew = !seenMsgIdsRef.current.has(msg.id);
          seenMsgIdsRef.current.add(msg.id);
          optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
            (m) => m.id !== msg.id
          );
          remoteMessagesRef.current = mergeWalkieMessages(
            remoteMessagesRef.current,
            [msg]
          );
          setMessages(
            mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
          );
          if (isNew && msg.senderSlot !== mySlotRef.current) {
            if (!activeRef.current) {
              setIncomingAlert({
                id: msg.id,
                senderName: msg.senderName,
                translatedText: msg.translatedText,
                roomCode: activeRoomCode,
              });
            } else if (voiceAutoPlayRef.current) {
              void onSpeakTextRef.current(
                msg.translatedText,
                msg.targetLang,
                false,
                undefined,
                msg.sourceLang
              );
            }
          }
        } else if (parsed.type === 'messageUpdated') {
          remoteMessagesRef.current = remoteMessagesRef.current.map((m) =>
            m.id === parsed.message.id ? parsed.message : m
          );
          setMessages(
            mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
          );
        } else if (parsed.type === 'messagesCleared') {
          remoteMessagesRef.current = [];
          optimisticMessagesRef.current = [];
          setMessages([]);
        }
      };

      ws.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (cancelled) return;
        attempts += 1;
        const delay = Math.min(15_000, 1000 * Math.pow(1.6, Math.min(attempts, 6)));
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      try {
        wsRef.current?.close();
      } catch {
        // Ignore close race
      }
      wsRef.current = null;
    };
  }, [activeRoomCode]);

  const commitWalkieMessage = useCallback(
    async (payload: CommitWalkieMessagePayload) => {
      const currentRoom = roomRef.current;
      if (!currentRoom) return;
      if (
        payload.expectedRoomCode &&
        payload.expectedRoomCode !== currentRoom.roomCode
      ) {
        return;
      }
      const token =
        memberTokenRef.current || loadWalkieMemberToken(currentRoom.roomCode);
      if (!token) return;

      const now = Date.now();
      const id = createReverseChronoMessageId(now);
      const optimistic: WalkieMessage = {
        id,
        senderUid: myDeviceId,
        senderSlot: mySlotRef.current,
        senderName: myNameRef.current || 'You',
        roomCreatorUid: currentRoom.creatorUid,
        roomPartnerUid: currentRoom.partnerUid,
        allowedUids: currentRoom.partnerUid
          ? [currentRoom.creatorUid, currentRoom.partnerUid]
          : [currentRoom.creatorUid],
        sourceLang: payload.sourceLang,
        targetLang: payload.targetLang,
        originalText: payload.originalText,
        translatedText: payload.translatedText,
        phonetic: payload.phonetic || '',
        tone: currentRoom.tone,
        inputMode: payload.inputMode,
        clientCreatedAtMs: now,
      };
      seenMsgIdsRef.current.add(id);
      optimisticMessagesRef.current = [...optimisticMessagesRef.current, optimistic];
      setMessages(
        mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
      );

      try {
        const res = await sendServerWalkieMessage(currentRoom.roomCode, token, {
          id,
          senderName: myNameRef.current || 'You',
          sourceLang: payload.sourceLang,
          targetLang: payload.targetLang,
          originalText: payload.originalText,
          translatedText: payload.translatedText,
          phonetic: payload.phonetic || '',
          tone: currentRoom.tone,
          inputMode: payload.inputMode,
          clientCreatedAtMs: now,
        });
        optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
          (m) => m.id !== id
        );
        remoteMessagesRef.current = mergeWalkieMessages(
          remoteMessagesRef.current,
          [res.message]
        );
        setMessages(
          mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
        );
      } catch (err) {
        optimisticMessagesRef.current = optimisticMessagesRef.current.filter(
          (m) => m.id !== id
        );
        setMessages(
          mergeWalkieMessages(remoteMessagesRef.current, optimisticMessagesRef.current)
        );
        throw err;
      }
    },
    [myDeviceId]
  );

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

  const handleSignIn = useCallback(async () => {
    // Self-hosted Walkie does not require Google OAuth
  }, []);

  const handleSignOut = useCallback(async () => {
    setRoom(null);
    setActiveRoomCode(null);
    setMyMember(null);
    setPartnerMember(null);
    setMessages([]);
  }, []);

  const handleCreateRoom = useCallback(async () => {
    setIsBusy(true);
    setErrorMessage(null);
    try {
      const created = await createServerWalkieRoom({
        deviceId: myDeviceId,
        displayName: myNameRef.current || 'You',
        roomName: copy.defaultRoomName,
        lang: myLangRef.current,
        uiLocale: uiLocaleRef.current,
        gender: myGenderRef.current,
        tone: settings.defaultTone,
        partnerLanguage: settings.partnerLanguage,
      });
      memberTokenRef.current = created.memberToken;
      persistWalkieMemberToken(created.room.roomCode, created.memberToken);
      persistSavedRoomCode(created.room.roomCode);
      persistSavedRoomSlot(created.room.roomCode, created.slot);
      setSavedRoomCode(created.room.roomCode);
      setMySlot(created.slot);
      setRoom(created.room);
      setMyMember(created.members.creator ?? null);
      setPartnerMember(created.members.partner ?? null);
      setMessages(created.messages);
      setActiveRoomCode(created.room.roomCode);
    } catch (err) {
      setErrorMessage(formatWalkieActionError(err, 'Could not create room.'));
    } finally {
      setIsBusy(false);
    }
  }, [copy.defaultRoomName, myDeviceId, settings.defaultTone, settings.partnerLanguage]);

  const handleJoinRoom = useCallback(
    async (rawCode: string) => {
      const code = normalizeRoomCode(rawCode);
      if (!isValidRoomCode(code)) {
        setErrorMessage('Enter a valid 6-character room code.');
        return;
      }
      setIsBusy(true);
      setErrorMessage(null);
      try {
        const joined = await joinServerWalkieRoom(code, {
          deviceId: myDeviceId,
          memberToken: loadWalkieMemberToken(code),
          displayName: myNameRef.current || 'Partner',
          lang: myLangRef.current,
          uiLocale: uiLocaleRef.current,
          gender: myGenderRef.current,
        });
        memberTokenRef.current = joined.memberToken;
        persistWalkieMemberToken(code, joined.memberToken);
        persistSavedRoomCode(code);
        persistSavedRoomSlot(code, joined.slot);
        setSavedRoomCode(code);
        setMySlot(joined.slot);
        setRoom(joined.room);
        const otherSlot: WalkieMemberSlot =
          joined.slot === 'creator' ? 'partner' : 'creator';
        setMyMember(joined.members[joined.slot] ?? null);
        setPartnerMember(joined.members[otherSlot] ?? null);
        remoteMessagesRef.current = joined.messages;
        setMessages(joined.messages);
        setActiveRoomCode(code);
      } catch (err) {
        setErrorMessage(formatWalkieActionError(err, 'Could not join room.'));
      } finally {
        setIsBusy(false);
      }
    },
    [myDeviceId]
  );

  const handleSendText = useCallback(
    async (rawText: string) => {
      const currentRoom = roomRef.current;
      const clean = clampString(rawText, 2000);
      if (!currentRoom || !clean) return;
      setIsSending(true);
      setErrorMessage(null);
      try {
        const partnerNonThai = currentRoom.partnerLanguage;
        const { sourceLang, targetLang } = resolveWalkieTextDirection({
          text: clean,
          myLang: myLangRef.current,
          partnerNonThaiLang: partnerNonThai,
        });
        const translated = await translateText({
          text: clean,
          sourceLang,
          targetLang,
          partnerLanguage: partnerNonThai,
          tone: currentRoom.tone,
          speakerGender:
            sourceLang === 'th' ? settings.thSpeakerGender : myGenderRef.current,
          contextHistory: messagesRef.current.slice(-4).map((m) => ({
            speaker: m.sourceLang,
            originalText: m.originalText,
            translatedText: m.translatedText,
          })),
          speakerMemory: speakerMemoryRef.current,
          proMode: false,
        });
        await commitWalkieMessage({
          sourceLang,
          targetLang,
          originalText: clean,
          translatedText: translated.translation,
          phonetic: translated.phonetic,
          inputMode: 'text',
          expectedRoomCode: currentRoom.roomCode,
        });
      } catch (err) {
        setErrorMessage(formatWalkieActionError(err, 'Could not send message.'));
      } finally {
        setIsSending(false);
      }
    },
    [commitWalkieMessage, settings.thSpeakerGender]
  );

  const handleCorrectMessage = useCallback(
    async (msg: WalkieMessage, correctedOriginal: string) => {
      const currentRoom = roomRef.current;
      const clean = clampString(correctedOriginal, 2000);
      if (!currentRoom || !clean) return;
      const token =
        memberTokenRef.current || loadWalkieMemberToken(currentRoom.roomCode);
      if (!token) return;

      const pair = extractCorrectionPair(msg.originalText, clean);
      const nextMem = pair
        ? recordCorrection(speakerMemoryRef.current, {
            heard: pair.heard,
            meant: pair.meant,
            lang: msg.sourceLang,
          })
        : speakerMemoryRef.current;
      if (nextMem !== speakerMemoryRef.current) {
        onUpdateSpeakerMemory(nextMem);
      }

      try {
        const res = await translateText({
          text: clean,
          sourceLang: msg.sourceLang,
          targetLang: msg.targetLang,
          partnerLanguage: currentRoom.partnerLanguage,
          tone: msg.tone,
          speakerGender:
            msg.sourceLang === 'th' ? settings.thSpeakerGender : myGenderRef.current,
          speakerMemory: nextMem,
          proMode: false,
        });
        await correctServerWalkieMessage(currentRoom.roomCode, msg.id, token, {
          originalText: clean,
          translatedText: res.translation,
          phonetic: res.phonetic || '',
        });
      } catch (err) {
        setErrorMessage(formatWalkieActionError(err, 'Could not update message.'));
      }
    },
    [onUpdateSpeakerMemory, settings.thSpeakerGender]
  );

  const handleCycleRoomTone = useCallback(async () => {
    const currentRoom = roomRef.current;
    if (!currentRoom) return;
    const token =
      memberTokenRef.current || loadWalkieMemberToken(currentRoom.roomCode);
    if (!token) return;
    const order: ToneRegister[] = ['couple', 'casual', 'polite'];
    const next = order[(order.indexOf(currentRoom.tone) + 1) % order.length] ?? 'couple';
    onUpdateSettings({ defaultTone: next });
    try {
      const res = await updateServerWalkieRoom(currentRoom.roomCode, token, {
        tone: next,
      });
      setRoom(res.room);
    } catch (err) {
      setErrorMessage(formatWalkieActionError(err, 'Could not update room tone.'));
    }
  }, [onUpdateSettings]);

  const handleUpdateRoomName = useCallback(async (newName: string) => {
    const currentRoom = roomRef.current;
    const clean = clampString(newName, 60);
    if (!currentRoom || !clean) return;
    const token =
      memberTokenRef.current || loadWalkieMemberToken(currentRoom.roomCode);
    if (!token) return;
    try {
      const res = await updateServerWalkieRoom(currentRoom.roomCode, token, {
        name: clean,
      });
      setRoom(res.room);
    } catch (err) {
      setErrorMessage(formatWalkieActionError(err, 'Could not save room name.'));
    }
  }, []);

  const handleClearMessages = useCallback(async () => {
    const currentRoom = roomRef.current;
    if (!currentRoom) return;
    const token =
      memberTokenRef.current || loadWalkieMemberToken(currentRoom.roomCode);
    if (!token) return;
    try {
      await clearServerWalkieMessages(currentRoom.roomCode, token);
      remoteMessagesRef.current = [];
      optimisticMessagesRef.current = [];
      setMessages([]);
    } catch (err) {
      setErrorMessage(formatWalkieActionError(err, 'Could not clear messages.'));
    }
  }, []);

  const { cancelWalkieVoice } = voice;
  const handleLeaveRoom = useCallback(async () => {
    cancelWalkieVoice({ skipOnlineStatus: true });
    const currentRoom = roomRef.current;
    if (currentRoom) {
      await upsertMyMember(currentRoom.roomCode, 'offline');
    }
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
    },
    [upsertMyMember]
  );

  const handleChangeUiLocale = useCallback(
    (nextLocale: LanguageCode) => {
      setUiLocale(nextLocale);
      if (roomRef.current) {
        void upsertMyMember(roomRef.current.roomCode, undefined, undefined, undefined, {
          uiLocale: nextLocale,
        });
      }
    },
    [upsertMyMember]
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
      authReady: true,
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
